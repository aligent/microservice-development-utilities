import { Logger } from '@aws-lambda-powertools/logger';
import type { LoggerInterface } from '@aws-lambda-powertools/logger/types';
import type {
    CopyObjectCommandInput,
    CopyObjectCommandOutput,
    DeleteObjectCommandInput,
    DeleteObjectCommandOutput,
    DeleteObjectsCommandOutput,
    GetObjectCommandInput,
    GetObjectCommandOutput,
    HeadObjectCommandInput,
    HeadObjectCommandOutput,
    PutObjectCommandInput,
    PutObjectCommandOutput,
} from '@aws-sdk/client-s3';
import {
    CopyObjectCommand,
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    paginateListObjectsV2,
    PutObjectCommand,
    S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import xray from 'aws-xray-sdk-core';
import type { BatchFailedEntry } from '../util/batch-operation-error.js';
import {
    BatchOperationError,
    throwIfAny,
    throwIfAnyDeleteErrors,
} from '../util/batch-operation-error.js';
import { assertPositiveInteger, chunk } from '../util/chunk.js';
import { parseJson } from '../util/json.js';
import { collectItems } from '../util/pagination.js';
import { redactInput } from '../util/redact.js';

const DEFAULT_PRESIGNED_URL_EXPIRES_IN_SECONDS = 3600;

const DELETE_OBJECTS_BATCH_LIMIT = 1000;

const DEFAULT_GET_ALL_OBJECTS_CONCURRENCY = 10;

/**
 * `Key` is `string | undefined` here because the SDK types a required `Key`
 * that way even through `Required<Pick<...>>`.
 */
const parseJsonObject = <T>(body: string, bucket: string | undefined, key: string | undefined): T =>
    parseJson<T>(body, `S3 object s3://${bucket}/${key}`);

/**
 * One page of an `emptyBucket` run, as carried in `BatchOperationError.results`.
 */
export interface EmptyBucketPageResult {
    /** The keys of this page that S3 deleted. */
    deletedKeys: string[];
}

/** Tight wrapper input type for `putObject`. */
type PutObjectInput = Required<Pick<PutObjectCommandInput, 'Bucket' | 'Key' | 'Body'>>;

/** Tight wrapper input type for `putJsonObject`. */
type PutJsonObjectInput<T> = {
    Bucket: string;
    Key: string;
    Body: T;
    Metadata?: Record<string, string>;
};

/**
 * Fields safe to log at INFO for `putObject`. Omits `Body` (object payload).
 */
const PUT_OBJECT_SAFE_FIELDS: ReadonlyArray<keyof PutObjectInput> = ['Bucket', 'Key'];

/**
 * Fields safe to log at INFO for `putJsonObject`. Omits `Body` (the
 * unserialised JSON payload). `Metadata` is included (operational labels).
 */
const PUT_JSON_OBJECT_SAFE_FIELDS: ReadonlyArray<keyof PutJsonObjectInput<unknown>> = [
    'Bucket',
    'Key',
    'Metadata',
];

/**
 * Wrapper around the AWS S3 client providing structured Powertools logging
 * and X-Ray tracing by default.
 *
 * Where a method's input carries payloads, secret material or PII, the INFO
 * log line omits them; the verbose levels (`POWERTOOLS_LOG_LEVEL=DEBUG` or
 * `TRACE`) log full SDK inputs.
 *
 * Input shapes are intentionally tight (Bucket/Key/Body only). Callers
 * needing SDK-level options not exposed here (server-side encryption,
 * tagging, version IDs) should use `S3Client` directly.
 */
export class S3Service {
    private readonly client: S3Client;
    private readonly logger: LoggerInterface;

    /**
     * @param opts.logger - Optional Powertools logger. Defaults to `new Logger()`,
     * which picks up `POWERTOOLS_SERVICE_NAME` from the environment.
     * @param opts.client - Optional pre-configured `S3Client`. When supplied,
     * the wrapper does not apply X-Ray instrumentation.
     */
    constructor(opts?: { logger?: LoggerInterface; client?: S3Client }) {
        this.client = opts?.client ?? xray.captureAWSv3Client(new S3Client());
        this.logger = opts?.logger ?? new Logger();
    }

    /**
     * Put an object into S3.
     *
     * Note: the structured log line only includes `Bucket` and `Key` —
     * `Body` is omitted to avoid spilling large payloads or sensitive
     * content into CloudWatch.
     *
     * @param input - Bucket, Key, and Body of the object to store.
     */
    async putObject(input: PutObjectInput): Promise<PutObjectCommandOutput> {
        this.logger.info('Putting S3 object', {
            input: redactInput(this.logger, input, PUT_OBJECT_SAFE_FIELDS),
        });
        return this.client.send(new PutObjectCommand(input));
    }

    /**
     * Serialise a value to JSON and store it as an S3 object.
     *
     * Note: the structured log line only includes `Bucket` and `Key` —
     * the JSON-encoded body is omitted to avoid spilling potentially
     * large or sensitive content into CloudWatch.
     *
     * @template T - Type of the value being stored.
     */
    async putJsonObject<T>(input: PutJsonObjectInput<T>): Promise<PutObjectCommandOutput> {
        this.logger.info('Putting S3 JSON object', {
            input: redactInput(this.logger, input, PUT_JSON_OBJECT_SAFE_FIELDS),
        });
        return this.client.send(
            new PutObjectCommand({
                Bucket: input.Bucket,
                Key: input.Key,
                Body: JSON.stringify(input.Body),
                Metadata: input.Metadata,
            })
        );
    }

    /**
     * Get an object from S3.
     */
    async getObject(
        input: Required<Pick<GetObjectCommandInput, 'Bucket' | 'Key'>>
    ): Promise<GetObjectCommandOutput> {
        this.logger.info('Getting S3 object', { input });
        return this.client.send(new GetObjectCommand(input));
    }

    /**
     * Get an object from S3 and return its body as a string.
     * @returns The object body as a string, or `undefined` if the response
     * has no body.
     */
    async getObjectBody(
        input: Required<Pick<GetObjectCommandInput, 'Bucket' | 'Key'>>
    ): Promise<string | undefined> {
        this.logger.info('Getting S3 object body', { input });
        const response = await this.client.send(new GetObjectCommand(input));
        return response.Body?.transformToString();
    }

    /**
     * Get an object from S3 and parse it as JSON.
     * @template T - Expected type of the parsed value.
     * @returns The parsed value, or `undefined` if the response has no body.
     * @throws If the body is non-empty and not valid JSON. The error names the
     * object and never includes any of its content, unlike the native
     * `SyntaxError`.
     */
    async getJsonObject<T>(
        input: Required<Pick<GetObjectCommandInput, 'Bucket' | 'Key'>>
    ): Promise<T | undefined> {
        this.logger.info('Getting S3 JSON object', { input });
        const response = await this.client.send(new GetObjectCommand(input));
        const body = await response.Body?.transformToString();
        return body ? parseJsonObject<T>(body, input.Bucket, input.Key) : undefined;
    }

    /**
     * Fetch the metadata for an S3 object without downloading its body.
     */
    async headObject(
        input: Required<Pick<HeadObjectCommandInput, 'Bucket' | 'Key'>>
    ): Promise<HeadObjectCommandOutput> {
        this.logger.info('Fetching S3 object metadata', { input });
        return this.client.send(new HeadObjectCommand(input));
    }

    /**
     * Copy an object within S3.
     */
    async copyObject(
        input: Required<Pick<CopyObjectCommandInput, 'Bucket' | 'Key' | 'CopySource'>>
    ): Promise<CopyObjectCommandOutput> {
        this.logger.info('Copying S3 object', { input });
        return this.client.send(new CopyObjectCommand(input));
    }

    /**
     * List object keys under a bucket and optional prefix, auto-paginating
     * across all pages.
     */
    async listObjects(bucket: string, prefix?: string): Promise<string[]> {
        this.logger.info('Listing S3 objects', { input: { bucket, prefix } });
        const paginator = paginateListObjectsV2(
            { client: this.client },
            { Bucket: bucket, Prefix: prefix }
        );
        const objects = await collectItems(paginator, page => page.Contents);
        return objects.flatMap(object => (object.Key ? [object.Key] : []));
    }

    /**
     * Fetch every object under a bucket and optional prefix and return each
     * one's key with its raw bytes. Auto-paginated. Binary-safe: nothing is
     * decoded, so images, CSV, archives and JSON all come back unchanged. Decode
     * text with `new TextDecoder().decode(body)`; use {@link getAllJsonObjects}
     * for JSON objects.
     *
     * Zero-byte objects are returned with an empty `body`, as are the
     * folder-marker keys (`prefix/`) some tools create; filter on
     * `body.length` to drop them. A response with no `Body` at all is treated
     * the same way: the SDK types `Body` as optional but S3 always sends one
     * for a successful GET, so its absence is read as an empty object rather
     * than an error, matching how `getObjectBody` tolerates it.
     *
     * Within each listed page, objects are fetched `concurrency` at a time. The
     * result keeps listing order (page order, then key order within a page)
     * whatever order the downloads finish in. Every body is held in memory
     * until the call returns, which matters most for large binaries.
     * @param opts.concurrency - Maximum number of objects fetched at once.
     * Must be a positive integer. Defaults to 10.
     * @throws {RangeError} If `concurrency` is not a positive integer; thrown
     * before any request is made.
     * @throws If any GET fails. The first failure rejects the call; objects in
     * the same batch may already have been fetched, later ones are not.
     */
    async getAllObjects(
        bucket: string,
        prefix?: string,
        opts?: { concurrency?: number }
    ): Promise<Array<{ key: string; body: Uint8Array }>> {
        this.logger.info('Getting all S3 objects', { input: { bucket, prefix } });
        return this.mapAllObjects(bucket, prefix, opts, (key, body) => ({ key, body }));
    }

    /**
     * Fetch every object under a bucket and optional prefix, decode it as
     * UTF-8 and parse it as JSON. Auto-paginated. Objects without a body are
     * skipped; an object whose body is the JSON literal `null` is kept.
     *
     * Concurrency, ordering and memory behave as in {@link getAllObjects}.
     * @template T - Expected type of each parsed object.
     * @param opts.concurrency - Maximum number of objects fetched at once.
     * Must be a positive integer. Defaults to 10.
     * @throws {RangeError} If `concurrency` is not a positive integer; thrown
     * before any request is made.
     * @throws If any GET fails or any object is not valid JSON. The JSON error
     * names that object's key and never includes any of its content, unlike
     * the native `SyntaxError`. The first failure rejects the call; objects in
     * the same batch may already have been fetched, later ones are not.
     */
    async getAllJsonObjects<T>(
        bucket: string,
        prefix?: string,
        opts?: { concurrency?: number }
    ): Promise<T[]> {
        this.logger.info('Getting all S3 JSON objects', { input: { bucket, prefix } });
        const decoder = new TextDecoder();
        return this.mapAllObjects(bucket, prefix, opts, (key, body) =>
            body.length === 0 ? undefined : parseJsonObject<T>(decoder.decode(body), bucket, key)
        );
    }

    /**
     * Shared listing and fetching loop behind `getAllObjects` and
     * `getAllJsonObjects`. `toResult` runs as each object arrives, so a caller
     * that parses can drop the raw bytes immediately. Returning `undefined`
     * skips the object; JSON never parses to `undefined`, so a parsed `null`
     * is kept.
     */
    private async mapAllObjects<R>(
        bucket: string,
        prefix: string | undefined,
        opts: { concurrency?: number } | undefined,
        toResult: (key: string, body: Uint8Array) => R | undefined
    ): Promise<R[]> {
        const concurrency = opts?.concurrency ?? DEFAULT_GET_ALL_OBJECTS_CONCURRENCY;
        assertPositiveInteger(concurrency, 'concurrency');
        const paginator = paginateListObjectsV2(
            { client: this.client },
            { Bucket: bucket, Prefix: prefix }
        );
        const results: R[] = [];
        for await (const page of paginator) {
            const keys = (page.Contents ?? []).flatMap(object => (object.Key ? [object.Key] : []));
            for (const group of chunk(keys, concurrency)) {
                const mapped = await Promise.all(
                    group.map(async key => toResult(key, await this.getObjectBytes(bucket, key)))
                );
                for (const result of mapped) {
                    if (result !== undefined) results.push(result);
                }
            }
        }
        return results;
    }

    private async getObjectBytes(bucket: string, key: string): Promise<Uint8Array> {
        const response = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return (await response.Body?.transformToByteArray()) ?? new Uint8Array();
    }

    /**
     * Generate a presigned URL that callers can use to GET or PUT an S3 object
     * directly, without going through the wrapper. The signing happens against
     * the wrapper's `S3Client`, so callers do not need their own client.
     *
     * GET URLs are signed with `ResponseContentDisposition: 'attachment'` so
     * browsers download the object rather than rendering it in-place.
     *
     * The input shape is an inline object (rather than the `Required<Pick<...>>`
     * pattern used by other S3 methods) because this method wraps two SDK
     * commands rather than one, and `action` / `expiresIn` are wrapper-level
     * concerns with no SDK-input equivalent.
     *
     * @param input.Bucket - The S3 bucket name.
     * @param input.Key - The S3 object key.
     * @param input.action - `'get'` to download, `'put'` to upload.
     * @param input.expiresIn - URL lifetime in seconds. Defaults to 3600 (1 hour).
     */
    async getPresignedUrl(input: {
        Bucket: string;
        Key: string;
        action: 'get' | 'put';
        expiresIn?: number;
    }): Promise<string> {
        const expiresIn = input.expiresIn ?? DEFAULT_PRESIGNED_URL_EXPIRES_IN_SECONDS;
        this.logger.info('Generating S3 presigned URL', {
            input: { Bucket: input.Bucket, Key: input.Key, action: input.action, expiresIn },
        });
        const command =
            input.action === 'get'
                ? new GetObjectCommand({
                      Bucket: input.Bucket,
                      Key: input.Key,
                      ResponseContentDisposition: 'attachment',
                  })
                : new PutObjectCommand({ Bucket: input.Bucket, Key: input.Key });
        return getSignedUrl(this.client, command, { expiresIn });
    }

    /**
     * Delete a single object from S3.
     */
    async deleteObject(
        input: Required<Pick<DeleteObjectCommandInput, 'Bucket' | 'Key'>>
    ): Promise<DeleteObjectCommandOutput> {
        this.logger.info('Deleting S3 object', { input });
        return this.client.send(new DeleteObjectCommand(input));
    }

    /**
     * Delete multiple objects from S3, auto-chunking the request into batches
     * of 1000 keys (the S3-enforced DeleteObjects limit). Returns one output
     * per chunk.
     *
     * Every chunk is sent before the outcome is judged. If S3 reported a
     * per-key delete error, a {@link BatchOperationError} is then thrown
     * carrying the per-chunk results and the failed keys. Request-level SDK
     * exceptions (throttling, access denied) propagate unchanged and
     * immediately, so earlier chunks may already have been deleted.
     */
    async deleteObjects(bucket: string, keys: string[]): Promise<DeleteObjectsCommandOutput[]> {
        this.logger.info('Deleting S3 objects', {
            input: redactInput(this.logger, { bucket, keys }, input => ({
                bucket: input.bucket,
                keyCount: input.keys.length,
            })),
        });
        const results: DeleteObjectsCommandOutput[] = [];
        for (const batch of chunk(keys, DELETE_OBJECTS_BATCH_LIMIT)) {
            results.push(
                await this.client.send(
                    new DeleteObjectsCommand({
                        Bucket: bucket,
                        Delete: { Objects: batch.map(Key => ({ Key })) },
                    })
                )
            );
        }
        return throwIfAnyDeleteErrors(this.logger, 'S3 deleteObjects', results);
    }

    /**
     * Delete every object in an **unversioned** bucket. Streams the listing
     * page-by-page and delegates each page's deletion to `deleteObjects`, so no
     * more than one page (~1000 keys) of SDK responses is held at a time. The
     * only thing that grows with the bucket is the list of deleted keys this
     * method returns.
     *
     * A page with per-key delete errors does not stop the run: every page is
     * attempted, then one {@link BatchOperationError} is thrown carrying every
     * failed key in `failed` and, per page, the keys that were deleted in
     * `results`. Request-level SDK exceptions propagate unchanged and
     * immediately, so earlier pages may already have been deleted.
     *
     * **Versioned buckets are out of scope.** This paginates `ListObjectsV2`,
     * which reports only current object versions — never noncurrent versions or
     * delete markers. Against a versioned bucket the call therefore succeeds and
     * the bucket then *looks* empty to `ListObjectsV2`, but the deletes only
     * added delete markers: every object version is still stored, still billed,
     * and `DeleteBucket` will still fail with `BucketNotEmpty`. Emptying a
     * versioned bucket requires `ListObjectVersions` and per-version deletes;
     * use `S3Client` directly for that.
     *
     * @returns The keys that were deleted.
     * @throws {BatchOperationError} If S3 could not delete one or more keys.
     */
    async emptyBucket(bucket: string): Promise<string[]> {
        this.logger.info('Emptying S3 bucket', { input: { bucket } });
        const paginator = paginateListObjectsV2({ client: this.client }, { Bucket: bucket });
        const pages: EmptyBucketPageResult[] = [];
        const failed: BatchFailedEntry[] = [];
        for await (const page of paginator) {
            const keys: string[] = (page.Contents ?? []).flatMap(o => (o.Key ? [o.Key] : []));
            if (keys.length === 0) continue;
            const outcome = await this.deletePage(bucket, keys);
            pages.push({ deletedKeys: outcome.deletedKeys });
            failed.push(...outcome.failed);
        }
        throwIfAny(this.logger, 'S3 emptyBucket', pages, failed);
        return pages.flatMap(page => page.deletedKeys);
    }

    private async deletePage(
        bucket: string,
        keys: string[]
    ): Promise<{ deletedKeys: string[]; failed: BatchFailedEntry[] }> {
        try {
            await this.deleteObjects(bucket, keys);
            return { deletedKeys: keys, failed: [] };
        } catch (error) {
            if (!(error instanceof BatchOperationError)) throw error;
            const failedKeys = new Set(error.failed.map(entry => entry.id));
            return {
                deletedKeys: keys.filter(key => !failedKeys.has(key)),
                failed: error.failed,
            };
        }
    }
}
