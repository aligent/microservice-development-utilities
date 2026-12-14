import { Logger } from '@aws-lambda-powertools/logger';
import type { DeleteObjectsCommandOutput } from '@aws-sdk/client-s3';
import {
    CopyObjectCommand,
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { sdkStreamMixin } from '@smithy/util-stream';
import { mockClient } from 'aws-sdk-client-mock';
import { Readable } from 'stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchOperationError } from '../util/batch-operation-error';
import type { EmptyBucketPageResult } from './s3';
import { S3Service } from './s3';

vi.mock('@aws-sdk/s3-request-presigner', () => ({
    getSignedUrl: vi.fn(),
}));

const s3Mock = mockClient(S3Client);
const Bucket = 'my-bucket';

const bytesStream = (value: Uint8Array) => {
    const stream = new Readable();
    stream.push(Buffer.from(value));
    stream.push(null);
    return sdkStreamMixin(stream);
};

const stringStream = (value: string) => bytesStream(new TextEncoder().encode(value));

describe('S3Service', () => {
    afterEach(() => {
        s3Mock.reset();
    });

    it('constructs with default logger and client when no options supplied', () => {
        expect(() => new S3Service()).not.toThrow();
    });

    describe('put-method log shape', () => {
        const buildLoggedService = () => {
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new S3Service({ client: new S3Client({}), logger });
            return { service, infoSpy };
        };

        it('putObject omits Body from the INFO log', async () => {
            s3Mock.on(PutObjectCommand).resolves({});
            const { service, infoSpy } = buildLoggedService();

            await service.putObject({ Bucket, Key: 'k', Body: 'shh' });

            const [, payload] = infoSpy.mock.calls[0] ?? [];
            const loggedInput = (payload as { input: object }).input;
            expect(loggedInput).not.toHaveProperty('Body');
        });

        it('putJsonObject omits Body from the INFO log', async () => {
            s3Mock.on(PutObjectCommand).resolves({});
            const { service, infoSpy } = buildLoggedService();

            await service.putJsonObject({ Bucket, Key: 'k', Body: { secret: 'shh' } });

            const [, payload] = infoSpy.mock.calls[0] ?? [];
            const loggedInput = (payload as { input: object }).input;
            expect(loggedInput).not.toHaveProperty('Body');
        });
    });

    describe('putJsonObject / getJsonObject', () => {
        it('round-trips a JSON value', async () => {
            const payload = { foo: 'bar', count: 7 };
            s3Mock.on(PutObjectCommand).resolves({});
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'data.json' })
                .resolves({ Body: stringStream(JSON.stringify(payload)) });
            const service = new S3Service({ client: new S3Client({}) });

            await service.putJsonObject({ Bucket, Key: 'data.json', Body: payload });
            const result = await service.getJsonObject<typeof payload>({
                Bucket,
                Key: 'data.json',
            });

            expect(result).toEqual(payload);
            const putCall = s3Mock.commandCalls(PutObjectCommand)[0];
            expect(putCall?.args[0].input.Body).toBe(JSON.stringify(payload));
        });

        it('names the object but never its content when getJsonObject meets malformed JSON', async () => {
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'bad.json' })
                .resolves({ Body: stringStream('{"password": hunter2}') });
            const service = new S3Service({ client: new S3Client({}) });

            const error = await service
                .getJsonObject({ Bucket, Key: 'bad.json' })
                .catch((e: unknown) => e);

            expect(error).toBeInstanceOf(Error);
            const { message, cause } = error as Error;
            expect(message).toContain(`s3://${Bucket}/bad.json`);
            expect(message).not.toContain('hunter2');
            expect(cause).toBeUndefined();
        });

        it('returns undefined from getJsonObject when the response body is empty', async () => {
            s3Mock.on(GetObjectCommand).resolves({});
            const service = new S3Service({ client: new S3Client({}) });

            await expect(
                service.getJsonObject({ Bucket, Key: 'missing.json' })
            ).resolves.toBeUndefined();
        });
    });

    describe('deleteObjects', () => {
        it('chunks the request into batches of 1000 keys', async () => {
            s3Mock.on(DeleteObjectsCommand).resolves({});
            const keys = Array.from({ length: 2501 }, (_, i) => `key-${i}`);
            const service = new S3Service({ client: new S3Client({}) });

            await service.deleteObjects(Bucket, keys);

            const calls = s3Mock.commandCalls(DeleteObjectsCommand);
            const sentBatchSizes = calls.map(c => c.args[0].input.Delete?.Objects?.length);
            expect(sentBatchSizes).toEqual([1000, 1000, 501]);
        });

        it('makes no calls when the key list is empty', async () => {
            const service = new S3Service({ client: new S3Client({}) });

            await service.deleteObjects(Bucket, []);

            expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
        });

        it('logs only bucket and keyCount at INFO level', async () => {
            s3Mock.on(DeleteObjectsCommand).resolves({});
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new S3Service({ client: new S3Client({}), logger });

            await service.deleteObjects(Bucket, ['k1', 'k2', 'k3']);

            const [, payload] = infoSpy.mock.calls[0] ?? [];
            const loggedInput = (payload as { input: object }).input;
            expect(loggedInput).not.toHaveProperty('keys');
            expect(loggedInput).toMatchObject({ bucket: Bucket, keyCount: 3 });
        });

        describe('per-key delete errors', () => {
            const catchBatchError = async (promise: Promise<unknown>) => {
                const error = await promise.then(
                    () => undefined,
                    (thrown: unknown) => thrown
                );
                expect(error).toBeInstanceOf(BatchOperationError);
                return error as BatchOperationError<DeleteObjectsCommandOutput>;
            };

            it('returns the per-chunk outputs untouched when S3 reports an empty Errors list', async () => {
                const output = { Deleted: [{ Key: 'k1' }], Errors: [] };
                s3Mock.on(DeleteObjectsCommand).resolves(output);
                const service = new S3Service({ client: new S3Client({}) });

                await expect(service.deleteObjects(Bucket, ['k1'])).resolves.toEqual([output]);
            });

            it('throws with the failed key, code and message when one key fails in a single chunk', async () => {
                s3Mock.on(DeleteObjectsCommand).resolves({
                    Deleted: [{ Key: 'k1' }],
                    Errors: [{ Key: 'k2', Code: 'AccessDenied', Message: 'Access Denied' }],
                });
                const service = new S3Service({ client: new S3Client({}) });

                const error = await catchBatchError(service.deleteObjects(Bucket, ['k1', 'k2']));

                expect(error.failed).toEqual([
                    { id: 'k2', code: 'AccessDenied', message: 'Access Denied' },
                ]);
                expect(error.results).toEqual([
                    {
                        Deleted: [{ Key: 'k1' }],
                        Errors: [{ Key: 'k2', Code: 'AccessDenied', Message: 'Access Denied' }],
                    },
                ]);
            });

            it('attempts every chunk before throwing when failures land in different chunks', async () => {
                s3Mock
                    .on(DeleteObjectsCommand)
                    .resolvesOnce({ Errors: [{ Key: 'key-3', Code: 'InternalError' }] })
                    .resolvesOnce({})
                    .resolvesOnce({ Errors: [{ Key: 'key-2000', Code: 'AccessDenied' }] });
                const keys = Array.from({ length: 2001 }, (_, i) => `key-${i}`);
                const service = new S3Service({ client: new S3Client({}) });

                const error = await catchBatchError(service.deleteObjects(Bucket, keys));

                expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(3);
                expect(error.results).toHaveLength(3);
                expect(error.failed.map(entry => entry.id)).toEqual(['key-3', 'key-2000']);
            });

            it('reports every key when every key fails', async () => {
                s3Mock.on(DeleteObjectsCommand).resolves({
                    Errors: [
                        { Key: 'k1', Code: 'AccessDenied', Message: 'no' },
                        { Key: 'k2', Code: 'AccessDenied', Message: 'no' },
                    ],
                });
                const service = new S3Service({ client: new S3Client({}) });

                const error = await catchBatchError(service.deleteObjects(Bucket, ['k1', 'k2']));

                expect(error.failed.map(entry => entry.id)).toEqual(['k1', 'k2']);
                expect(error.message).toBe('Batch operation failed for 2 entries (AccessDenied)');
            });

            it('warns with the failure count and codes but no key at INFO level', async () => {
                s3Mock.on(DeleteObjectsCommand).resolves({
                    Errors: [
                        { Key: 'secret/customer-42.pdf', Code: 'AccessDenied', Message: 'no' },
                        { Key: 'secret/customer-43.pdf', Code: 'InternalError', Message: 'oops' },
                    ],
                });
                const logger = new Logger();
                logger.setLogLevel('INFO');
                const warnSpy = vi.spyOn(logger, 'warn');
                const service = new S3Service({ client: new S3Client({}), logger });

                await catchBatchError(
                    service.deleteObjects(Bucket, [
                        'secret/customer-42.pdf',
                        'secret/customer-43.pdf',
                    ])
                );

                expect(warnSpy).toHaveBeenCalledTimes(1);
                const [, payload] = warnSpy.mock.calls[0] ?? [];
                expect(payload).toEqual({
                    failedCount: 2,
                    codes: ['AccessDenied', 'InternalError'],
                });
            });

            it('propagates a request-level SDK exception unchanged and stops at that chunk', async () => {
                const denied = new Error('AccessDenied');
                s3Mock.on(DeleteObjectsCommand).rejects(denied);
                const keys = Array.from({ length: 1001 }, (_, i) => `key-${i}`);
                const service = new S3Service({ client: new S3Client({}) });

                await expect(service.deleteObjects(Bucket, keys)).rejects.toBe(denied);
                expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(1);
            });
        });
    });

    describe('emptyBucket', () => {
        it('streams the listing and deletes each page via deleteObjects', async () => {
            s3Mock
                .on(ListObjectsV2Command)
                .resolvesOnce({
                    Contents: [{ Key: 'a' }, { Key: 'b' }],
                    IsTruncated: true,
                    NextContinuationToken: 'tok',
                })
                .resolves({
                    Contents: [{ Key: 'c' }],
                    IsTruncated: false,
                });
            s3Mock.on(DeleteObjectsCommand).resolves({});
            const service = new S3Service({ client: new S3Client({}) });

            const deletedKeys = await service.emptyBucket(Bucket);

            expect(deletedKeys).toEqual(['a', 'b', 'c']);
            const deletedBatches = s3Mock
                .commandCalls(DeleteObjectsCommand)
                .map(c => c.args[0].input.Delete?.Objects?.map(o => o.Key));
            expect(deletedBatches).toEqual([['a', 'b'], ['c']]);
        });

        it('issues no DeleteObjects call when the bucket is already empty', async () => {
            s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
            const service = new S3Service({ client: new S3Client({}) });

            await expect(service.emptyBucket(Bucket)).resolves.toEqual([]);
            expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
        });

        describe('per-key delete errors', () => {
            const listThreePages = () =>
                s3Mock
                    .on(ListObjectsV2Command)
                    .resolvesOnce({
                        Contents: [{ Key: 'a' }, { Key: 'b' }],
                        IsTruncated: true,
                        NextContinuationToken: 'tok-1',
                    })
                    .resolvesOnce({
                        Contents: [{ Key: 'c' }],
                        IsTruncated: true,
                        NextContinuationToken: 'tok-2',
                    })
                    .resolves({ Contents: [{ Key: 'd' }, { Key: 'e' }], IsTruncated: false });

            const catchBatchError = async (promise: Promise<unknown>) => {
                const error = await promise.then(
                    () => undefined,
                    (thrown: unknown) => thrown
                );
                expect(error).toBeInstanceOf(BatchOperationError);
                return error as BatchOperationError<EmptyBucketPageResult>;
            };

            it('continues through every page and throws one aggregated error when only some pages fail', async () => {
                listThreePages();
                s3Mock
                    .on(DeleteObjectsCommand)
                    .resolvesOnce({ Errors: [{ Key: 'b', Code: 'AccessDenied', Message: 'no' }] })
                    .resolvesOnce({})
                    .resolvesOnce({
                        Errors: [
                            { Key: 'd', Code: 'InternalError', Message: 'oops' },
                            { Key: 'e', Code: 'InternalError', Message: 'oops' },
                        ],
                    });
                const service = new S3Service({ client: new S3Client({}) });

                const error = await catchBatchError(service.emptyBucket(Bucket));

                expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(3);
                expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(3);
                expect(error.failed.map(entry => entry.id)).toEqual(['b', 'd', 'e']);
                expect(error.results.flatMap(page => page.deletedKeys)).toEqual(['a', 'c']);
                expect(error.message).toBe(
                    'Batch operation failed for 3 entries (AccessDenied, InternalError)'
                );
            });

            it('reports no deleted keys when every key fails', async () => {
                s3Mock
                    .on(ListObjectsV2Command)
                    .resolves({ Contents: [{ Key: 'a' }, { Key: 'b' }] });
                s3Mock.on(DeleteObjectsCommand).resolves({
                    Errors: [
                        { Key: 'a', Code: 'AccessDenied' },
                        { Key: 'b', Code: 'AccessDenied' },
                    ],
                });
                const service = new S3Service({ client: new S3Client({}) });

                const error = await catchBatchError(service.emptyBucket(Bucket));

                expect(error.results.flatMap(page => page.deletedKeys)).toEqual([]);
                expect(error.failed.map(entry => entry.id)).toEqual(['a', 'b']);
            });

            it('returns only keys S3 confirmed deleted when no key fails', async () => {
                listThreePages();
                s3Mock.on(DeleteObjectsCommand).resolves({ Errors: [] });
                const service = new S3Service({ client: new S3Client({}) });

                await expect(service.emptyBucket(Bucket)).resolves.toEqual([
                    'a',
                    'b',
                    'c',
                    'd',
                    'e',
                ]);
            });

            it('propagates a request-level SDK exception unchanged', async () => {
                const denied = new Error('AccessDenied');
                listThreePages();
                s3Mock.on(DeleteObjectsCommand).rejects(denied);
                const service = new S3Service({ client: new S3Client({}) });

                await expect(service.emptyBucket(Bucket)).rejects.toBe(denied);
                expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(1);
            });
        });
    });

    describe('pass-through commands', () => {
        it('getObjectBody returns the body string', async () => {
            s3Mock.on(GetObjectCommand).resolves({ Body: stringStream('hello') });
            const service = new S3Service({ client: new S3Client({}) });

            await expect(service.getObjectBody({ Bucket, Key: 'k' })).resolves.toBe('hello');
        });

        it('headObject sends a HeadObjectCommand', async () => {
            s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 1 });
            const service = new S3Service({ client: new S3Client({}) });

            await service.headObject({ Bucket, Key: 'k' });
            expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(1);
        });

        it('copyObject sends a CopyObjectCommand', async () => {
            s3Mock.on(CopyObjectCommand).resolves({});
            const service = new S3Service({ client: new S3Client({}) });

            await service.copyObject({ Bucket, Key: 'dest', CopySource: 'src/k' });
            expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(1);
        });

        it('deleteObject sends a DeleteObjectCommand', async () => {
            s3Mock.on(DeleteObjectCommand).resolves({});
            const service = new S3Service({ client: new S3Client({}) });

            await service.deleteObject({ Bucket, Key: 'k' });
            expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
        });

        it('getAllObjects returns each key with its raw bytes in listing order across pages', async () => {
            s3Mock
                .on(ListObjectsV2Command)
                .resolvesOnce({
                    Contents: [{ Key: 'a' }, { Key: 'b' }],
                    IsTruncated: true,
                    NextContinuationToken: 'tok',
                })
                .resolves({ Contents: [{ Key: 'c' }] });
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'a' })
                .resolves({ Body: stringStream('one') });
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'b' })
                .resolves({ Body: stringStream('two') });
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'c' })
                .resolves({ Body: stringStream('three') });
            const service = new S3Service({ client: new S3Client({}) });

            const objects = await service.getAllObjects(Bucket);

            expect(objects).toEqual([
                { key: 'a', body: new TextEncoder().encode('one') },
                { key: 'b', body: new TextEncoder().encode('two') },
                { key: 'c', body: new TextEncoder().encode('three') },
            ]);
        });

        it('getAllJsonObjects parses each body as JSON across pages', async () => {
            s3Mock
                .on(ListObjectsV2Command)
                .resolvesOnce({
                    Contents: [{ Key: 'a' }, { Key: 'b' }],
                    IsTruncated: true,
                    NextContinuationToken: 'tok',
                })
                .resolves({ Contents: [{ Key: 'c' }] });
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'a' })
                .resolves({ Body: stringStream(JSON.stringify({ id: 1 })) });
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'b' })
                .resolves({ Body: stringStream(JSON.stringify({ id: 2 })) });
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'c' })
                .resolves({ Body: stringStream(JSON.stringify({ id: 3 })) });
            const service = new S3Service({ client: new S3Client({}) });

            const items = await service.getAllJsonObjects<{ id: number }>(Bucket);

            expect(items.map(i => i.id)).toEqual([1, 2, 3]);
        });

        describe('bulk fetching', () => {
            type Opts = { concurrency?: number };
            type FetchKeys = (service: S3Service, opts?: Opts) => Promise<string[]>;

            const keysOf = (count: number) => Array.from({ length: count }, (_, i) => `key-${i}`);

            const mockListing = (keys: string[]) =>
                s3Mock.on(ListObjectsV2Command).resolves({ Contents: keys.map(Key => ({ Key })) });

            const trackInFlightGets = (
                respond: (key: string) => Promise<string | Uint8Array | undefined>
            ) => {
                const tracker = { current: 0, max: 0 };
                s3Mock.on(GetObjectCommand).callsFake(async ({ Key }: { Key: string }) => {
                    tracker.current++;
                    tracker.max = Math.max(tracker.max, tracker.current);
                    try {
                        const body = await respond(Key);
                        if (body === undefined) return { Body: undefined };
                        return {
                            Body: typeof body === 'string' ? stringStream(body) : bytesStream(body),
                        };
                    } finally {
                        tracker.current--;
                    }
                });
                return tracker;
            };

            const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

            const jsonOf = (key: string) => JSON.stringify({ key });

            describe.each<[string, FetchKeys]>([
                [
                    'getAllObjects',
                    async (service, opts) =>
                        (await service.getAllObjects(Bucket, undefined, opts)).map(o => o.key),
                ],
                [
                    'getAllJsonObjects',
                    async (service, opts) =>
                        (
                            await service.getAllJsonObjects<{ key: string }>(
                                Bucket,
                                undefined,
                                opts
                            )
                        ).map(o => o.key),
                ],
            ])('%s', (_name, fetchKeys) => {
                it('fetches up to 10 objects at a time by default', async () => {
                    mockListing(keysOf(25));
                    const tracker = trackInFlightGets(async key => {
                        await delay(5);
                        return jsonOf(key);
                    });
                    const service = new S3Service({ client: new S3Client({}) });

                    const keys = await fetchKeys(service);

                    expect(keys).toHaveLength(25);
                    expect(tracker.max).toBe(10);
                });

                it.each([1, 3, 20])('respects a custom concurrency of %i', async concurrency => {
                    mockListing(keysOf(25));
                    const tracker = trackInFlightGets(async key => {
                        await delay(5);
                        return jsonOf(key);
                    });
                    const service = new S3Service({ client: new S3Client({}) });

                    await fetchKeys(service, { concurrency });

                    expect(tracker.max).toBe(concurrency);
                });

                it('keeps listing order when later objects resolve first', async () => {
                    const expected = keysOf(6);
                    mockListing(expected);
                    trackInFlightGets(async key => {
                        await delay((expected.length - expected.indexOf(key)) * 5);
                        return jsonOf(key);
                    });
                    const service = new S3Service({ client: new S3Client({}) });

                    expect(await fetchKeys(service)).toEqual(expected);
                });

                it('keeps page order then key order across pages with a small concurrency', async () => {
                    s3Mock
                        .on(ListObjectsV2Command)
                        .resolvesOnce({
                            Contents: [{ Key: 'p1-a' }, { Key: 'p1-b' }, { Key: 'p1-c' }],
                            IsTruncated: true,
                            NextContinuationToken: 'tok',
                        })
                        .resolves({ Contents: [{ Key: 'p2-a' }, { Key: 'p2-b' }] });
                    trackInFlightGets(async key => {
                        await delay(key.endsWith('a') ? 10 : 1);
                        return jsonOf(key);
                    });
                    const service = new S3Service({ client: new S3Client({}) });

                    const keys = await fetchKeys(service, { concurrency: 2 });

                    expect(keys).toEqual(['p1-a', 'p1-b', 'p1-c', 'p2-a', 'p2-b']);
                });

                it('rejects when a GET fails', async () => {
                    mockListing(keysOf(4));
                    trackInFlightGets(async key => {
                        if (key === 'key-2') throw new Error('access denied');
                        return jsonOf(key);
                    });
                    const service = new S3Service({ client: new S3Client({}) });

                    await expect(fetchKeys(service)).rejects.toThrow('access denied');
                });

                it.each([0, -1, 1.5, NaN, Infinity])(
                    'throws a RangeError for concurrency %s before any SDK call',
                    async concurrency => {
                        mockListing(keysOf(3));
                        const service = new S3Service({ client: new S3Client({}) });

                        await expect(fetchKeys(service, { concurrency })).rejects.toThrow(
                            RangeError
                        );
                        expect(s3Mock.calls()).toHaveLength(0);
                    }
                );

                it('skips entries without a Key', async () => {
                    s3Mock
                        .on(ListObjectsV2Command)
                        .resolves({ Contents: [{ Key: 'key-0' }, {}, { Key: 'key-1' }] });
                    trackInFlightGets(async key => jsonOf(key));
                    const service = new S3Service({ client: new S3Client({}) });

                    expect(await fetchKeys(service)).toEqual(['key-0', 'key-1']);
                });
            });

            describe('getAllObjects bytes', () => {
                it('returns binary bytes that are not valid UTF-8 unchanged', async () => {
                    const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x0d, 0x0a]);
                    mockListing(['image.bin']);
                    trackInFlightGets(async () => binary);
                    const service = new S3Service({ client: new S3Client({}) });

                    const objects = await service.getAllObjects(Bucket);

                    expect(objects).toEqual([{ key: 'image.bin', body: binary }]);
                });

                it('returns zero-byte objects, including folder markers, with an empty body', async () => {
                    mockListing(['dir/', 'dir/a']);
                    trackInFlightGets(async key => (key === 'dir/' ? '' : 'a'));
                    const service = new S3Service({ client: new S3Client({}) });

                    const objects = await service.getAllObjects(Bucket);

                    expect(objects).toEqual([
                        { key: 'dir/', body: new Uint8Array() },
                        { key: 'dir/a', body: new TextEncoder().encode('a') },
                    ]);
                });

                it('treats a response with no Body as an empty object', async () => {
                    mockListing(['key-0', 'key-1']);
                    trackInFlightGets(async key => (key === 'key-0' ? undefined : 'x'));
                    const service = new S3Service({ client: new S3Client({}) });

                    const objects = await service.getAllObjects(Bucket);

                    expect(objects.map(o => o.body.length)).toEqual([0, 1]);
                    expect(objects[0]?.body).toBeInstanceOf(Uint8Array);
                });
            });

            describe('getAllJsonObjects parsing', () => {
                it('skips empty bodies without disturbing the order of the others', async () => {
                    const keys = keysOf(6);
                    mockListing(keys);
                    trackInFlightGets(async key => {
                        await delay((keys.length - keys.indexOf(key)) * 5);
                        if (key === 'key-1') return undefined;
                        return key === 'key-3' ? '' : jsonOf(key);
                    });
                    const service = new S3Service({ client: new S3Client({}) });

                    const items = await service.getAllJsonObjects<{ key: string }>(Bucket);

                    expect(items.map(i => i.key)).toEqual(['key-0', 'key-2', 'key-4', 'key-5']);
                });

                it('keeps an object whose JSON body is null', async () => {
                    mockListing(keysOf(3));
                    trackInFlightGets(async key => (key === 'key-1' ? 'null' : jsonOf(key)));
                    const service = new S3Service({ client: new S3Client({}) });

                    const items = await service.getAllJsonObjects<{ key: string } | null>(Bucket);

                    expect(items).toEqual([{ key: 'key-0' }, null, { key: 'key-2' }]);
                });

                it('decodes multi-byte UTF-8 without mangling it', async () => {
                    const text = 'café € \u{1F600}';
                    mockListing(['key-0']);
                    trackInFlightGets(async () => JSON.stringify({ text }));
                    const service = new S3Service({ client: new S3Client({}) });

                    const items = await service.getAllJsonObjects<{ text: string }>(Bucket);

                    expect(items).toEqual([{ text }]);
                });
            });
        });

        it('getAllJsonObjects names the failing object but never its content on malformed JSON', async () => {
            s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'ok' }, { Key: 'bad' }] });
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'ok' })
                .resolves({ Body: stringStream(JSON.stringify({ id: 1 })) });
            s3Mock
                .on(GetObjectCommand, { Bucket, Key: 'bad' })
                .resolves({ Body: stringStream('{"password": hunter2}') });
            const service = new S3Service({ client: new S3Client({}) });

            const error = await service.getAllJsonObjects(Bucket).catch((e: unknown) => e);

            expect(error).toBeInstanceOf(Error);
            const { message, cause } = error as Error;
            expect(message).toContain(`s3://${Bucket}/bad`);
            expect(message).not.toContain('hunter2');
            expect(cause).toBeUndefined();
        });
    });

    describe('getPresignedUrl', () => {
        afterEach(() => {
            vi.mocked(getSignedUrl).mockReset();
        });

        it('returns a GET signed URL with attachment Content-Disposition', async () => {
            vi.mocked(getSignedUrl).mockResolvedValueOnce('https://signed/get');
            const service = new S3Service({ client: new S3Client({}) });

            const url = await service.getPresignedUrl({ Bucket, Key: 'k', action: 'get' });

            expect(url).toBe('https://signed/get');
            const [, command, opts] = vi.mocked(getSignedUrl).mock.calls[0] ?? [];
            expect(command).toBeInstanceOf(GetObjectCommand);
            expect((command as GetObjectCommand).input).toEqual({
                Bucket,
                Key: 'k',
                ResponseContentDisposition: 'attachment',
            });
            expect(opts?.expiresIn).toBe(3600);
        });

        it('returns a PUT signed URL without ResponseContentDisposition', async () => {
            vi.mocked(getSignedUrl).mockResolvedValueOnce('https://signed/put');
            const service = new S3Service({ client: new S3Client({}) });

            const url = await service.getPresignedUrl({ Bucket, Key: 'k', action: 'put' });

            expect(url).toBe('https://signed/put');
            const [, command] = vi.mocked(getSignedUrl).mock.calls[0] ?? [];
            expect(command).toBeInstanceOf(PutObjectCommand);
            expect((command as PutObjectCommand).input).toEqual({ Bucket, Key: 'k' });
        });

        it('forwards a custom expiresIn', async () => {
            vi.mocked(getSignedUrl).mockResolvedValueOnce('https://signed/custom');
            const service = new S3Service({ client: new S3Client({}) });

            await service.getPresignedUrl({ Bucket, Key: 'k', action: 'get', expiresIn: 120 });

            const [, , opts] = vi.mocked(getSignedUrl).mock.calls[0] ?? [];
            expect(opts?.expiresIn).toBe(120);
        });
    });

    describe('listObjects', () => {
        it('returns flat key list across pages', async () => {
            s3Mock
                .on(ListObjectsV2Command)
                .resolvesOnce({
                    Contents: [{ Key: 'a' }, { Key: 'b' }],
                    IsTruncated: true,
                    NextContinuationToken: 'tok',
                })
                .resolves({ Contents: [{ Key: 'c' }] });
            const service = new S3Service({ client: new S3Client({}) });

            await expect(service.listObjects(Bucket, 'prefix/')).resolves.toEqual(['a', 'b', 'c']);
        });
    });
});
