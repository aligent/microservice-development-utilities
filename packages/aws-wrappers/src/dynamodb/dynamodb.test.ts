import { Logger } from '@aws-lambda-powertools/logger';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { BatchGetCommandOutput, BatchWriteCommandOutput } from '@aws-sdk/lib-dynamodb';
import {
    BatchGetCommand,
    BatchWriteCommand,
    DeleteCommand,
    DynamoDBDocumentClient,
    GetCommand,
    PutCommand,
    QueryCommand,
    ScanCommand,
    UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchOperationError } from '../util/batch-operation-error';
import { DynamoDBService } from './dynamodb';

const ddbMock = mockClient(DynamoDBDocumentClient);
const TableName = 'my-table';
const UNPROCESSED_MESSAGE = 'Still unprocessed after 5 attempts';

/**
 * Runs the fake-timer backoff to completion and returns what the call threw,
 * so the rejection is always handled before the timers advance.
 */
async function settle(promise: Promise<unknown>): Promise<unknown> {
    const outcome = promise.then(
        () => undefined,
        (thrown: unknown) => thrown
    );
    await vi.runAllTimersAsync();
    return outcome;
}

const putRequests = (count: number, prefix = 'item') =>
    Array.from({ length: count }, (_, i) => ({ PutRequest: { Item: { pk: `${prefix}-${i}` } } }));

const keys = (count: number, prefix = 'key') =>
    Array.from({ length: count }, (_, i) => ({ pk: `${prefix}-${i}` }));

const buildService = () =>
    new DynamoDBService({ client: DynamoDBDocumentClient.from(new DynamoDBClient({})) });

describe('DynamoDBService', () => {
    afterEach(() => {
        ddbMock.reset();
    });

    it('constructs with default logger and client when no options supplied', () => {
        expect(() => new DynamoDBService()).not.toThrow();
    });

    describe('batchWrite', () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('returns immediately when there are no UnprocessedItems', async () => {
            ddbMock.on(BatchWriteCommand).resolves({});
            const service = buildService();

            const result = await service.batchWrite({
                RequestItems: { [TableName]: [{ PutRequest: { Item: { pk: 'a' } } }] },
            });

            expect(result.UnprocessedItems).toBeUndefined();
            expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
        });

        it('sends exactly 25 writes in a single call', async () => {
            ddbMock.on(BatchWriteCommand).resolves({});
            const service = buildService();

            await service.batchWrite({ RequestItems: { [TableName]: putRequests(25) } });

            expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
        });

        it('splits 26 writes into a chunk of 25 and a chunk of 1, in order', async () => {
            ddbMock.on(BatchWriteCommand).resolves({});
            const service = buildService();

            await service.batchWrite({ RequestItems: { [TableName]: putRequests(26) } });

            const calls = ddbMock.commandCalls(BatchWriteCommand);
            expect(calls).toHaveLength(2);
            expect(calls[0]?.args[0].input.RequestItems?.[TableName]).toEqual(putRequests(25));
            expect(calls[1]?.args[0].input.RequestItems?.[TableName]).toEqual([
                { PutRequest: { Item: { pk: 'item-25' } } },
            ]);
        });

        it('counts the 25-write limit across all tables and regroups each chunk by table', async () => {
            ddbMock.on(BatchWriteCommand).resolves({});
            const service = buildService();

            await service.batchWrite({
                RequestItems: { a: putRequests(20, 'a'), b: putRequests(10, 'b') },
            });

            const calls = ddbMock.commandCalls(BatchWriteCommand);
            expect(calls).toHaveLength(2);
            expect(calls[0]?.args[0].input.RequestItems).toEqual({
                a: putRequests(20, 'a'),
                b: putRequests(5, 'b'),
            });
            expect(calls[1]?.args[0].input.RequestItems).toEqual({
                b: putRequests(10, 'b').slice(5),
            });
        });

        it('retries unprocessed writes within their own chunk only', async () => {
            const stuck = putRequests(26).filter((_, i) => i === 3 || i === 7);
            ddbMock
                .on(BatchWriteCommand)
                .resolvesOnce({ UnprocessedItems: { [TableName]: stuck } })
                .resolves({});
            const service = buildService();

            const promise = service.batchWrite({ RequestItems: { [TableName]: putRequests(26) } });
            await vi.runAllTimersAsync();
            await promise;

            const calls = ddbMock.commandCalls(BatchWriteCommand);
            expect(calls.map(call => call.args[0].input.RequestItems?.[TableName])).toEqual([
                putRequests(25),
                stuck,
                putRequests(26).slice(25),
            ]);
        });

        it('attempts every chunk, then throws one BatchOperationError naming original positions', async () => {
            const writes = putRequests(30);
            const stuck = [writes[3], writes[7]];
            ddbMock
                .on(BatchWriteCommand)
                .callsFake((input: { RequestItems: Record<string, unknown[]> }) =>
                    input.RequestItems[TableName]?.includes(writes[3])
                        ? { UnprocessedItems: { [TableName]: stuck } }
                        : {}
                );
            const service = buildService();

            const error = await settle(
                service.batchWrite({ RequestItems: { [TableName]: writes } })
            );

            expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(6);
            expect(error).toBeInstanceOf(BatchOperationError);
            const { failed, results } = error as BatchOperationError<BatchWriteCommandOutput>;
            expect(failed).toEqual([
                { id: `${TableName}[3]`, code: 'UnprocessedItems', message: UNPROCESSED_MESSAGE },
                { id: `${TableName}[7]`, code: 'UnprocessedItems', message: UNPROCESSED_MESSAGE },
            ]);
            expect(results).toHaveLength(1);
        });

        it('carries every still-unprocessed write across chunks in the single result', async () => {
            const writes = putRequests(30);
            const stuck = [writes[3], writes[27]];
            ddbMock
                .on(BatchWriteCommand)
                .callsFake((input: { RequestItems: Record<string, unknown[]> }) => {
                    const sent = input.RequestItems[TableName] ?? [];
                    return {
                        UnprocessedItems: { [TableName]: stuck.filter(w => sent.includes(w)) },
                    };
                });
            const service = buildService();

            const error = await settle(
                service.batchWrite({ RequestItems: { [TableName]: writes } })
            );

            const { failed, results } = error as BatchOperationError<BatchWriteCommandOutput>;
            expect(failed.map(({ id }) => id)).toEqual([`${TableName}[3]`, `${TableName}[27]`]);
            expect(results).toHaveLength(1);
            expect(results[0]?.UnprocessedItems).toEqual({ [TableName]: stuck });
        });

        it('merges consumed capacity and collection metrics across chunks', async () => {
            ddbMock
                .on(BatchWriteCommand)
                .resolvesOnce({
                    ConsumedCapacity: [{ TableName: 'a', CapacityUnits: 25 }],
                    ItemCollectionMetrics: { a: [{ SizeEstimateRangeGB: [0, 1] }] },
                })
                .resolves({
                    ConsumedCapacity: [{ TableName: 'b', CapacityUnits: 5 }],
                    ItemCollectionMetrics: {
                        a: [{ SizeEstimateRangeGB: [1, 2] }],
                        b: [{ SizeEstimateRangeGB: [0, 1] }],
                    },
                });
            const service = buildService();

            const result = await service.batchWrite({
                RequestItems: { a: putRequests(25, 'a'), b: putRequests(5, 'b') },
            });

            expect(result.ConsumedCapacity).toEqual([
                { TableName: 'a', CapacityUnits: 25 },
                { TableName: 'b', CapacityUnits: 5 },
            ]);
            expect(result.ItemCollectionMetrics).toEqual({
                a: [{ SizeEstimateRangeGB: [0, 1] }, { SizeEstimateRangeGB: [1, 2] }],
                b: [{ SizeEstimateRangeGB: [0, 1] }],
            });
            expect(result.UnprocessedItems).toBeUndefined();
        });

        describe('when a chunk is retried', () => {
            const writes = putRequests(2);

            beforeEach(() => {
                ddbMock
                    .on(BatchWriteCommand)
                    .resolvesOnce({
                        UnprocessedItems: { [TableName]: writes.slice(1) },
                        ConsumedCapacity: [{ TableName, CapacityUnits: 10 }],
                        ItemCollectionMetrics: { [TableName]: [{ SizeEstimateRangeGB: [0, 1] }] },
                    })
                    .resolves({
                        ConsumedCapacity: [{ TableName, CapacityUnits: 3 }],
                        ItemCollectionMetrics: { [TableName]: [{ SizeEstimateRangeGB: [1, 2] }] },
                    });
            });

            const retriedWrite = async () => {
                const promise = buildService().batchWrite({
                    RequestItems: { [TableName]: writes },
                    ReturnConsumedCapacity: 'TOTAL',
                    ReturnItemCollectionMetrics: 'SIZE',
                });
                await vi.runAllTimersAsync();
                return promise;
            };

            it('returns the consumed capacity of every attempt, in order', async () => {
                const result = await retriedWrite();

                expect(result.ConsumedCapacity).toEqual([
                    { TableName, CapacityUnits: 10 },
                    { TableName, CapacityUnits: 3 },
                ]);
            });

            it('merges the collection metrics of every attempt per table, in order', async () => {
                const result = await retriedWrite();

                expect(result.ItemCollectionMetrics).toEqual({
                    [TableName]: [{ SizeEstimateRangeGB: [0, 1] }, { SizeEstimateRangeGB: [1, 2] }],
                });
            });
        });

        it('carries the capacity and collection metrics of every attempt on the error', async () => {
            const unprocessed = putRequests(2);
            let attempt = 0;
            ddbMock.on(BatchWriteCommand).callsFake(() => {
                attempt += 1;
                return {
                    UnprocessedItems: { [TableName]: unprocessed },
                    ConsumedCapacity: [{ TableName, CapacityUnits: attempt }],
                    ItemCollectionMetrics: {
                        [TableName]: [{ SizeEstimateRangeGB: [attempt - 1, attempt] }],
                    },
                };
            });
            const service = buildService();

            const error = await settle(
                service.batchWrite({
                    RequestItems: { [TableName]: unprocessed },
                    ReturnConsumedCapacity: 'TOTAL',
                    ReturnItemCollectionMetrics: 'SIZE',
                })
            );

            const { results } = error as BatchOperationError<BatchWriteCommandOutput>;
            expect(results[0]?.ConsumedCapacity).toEqual([
                { TableName, CapacityUnits: 1 },
                { TableName, CapacityUnits: 2 },
                { TableName, CapacityUnits: 3 },
                { TableName, CapacityUnits: 4 },
                { TableName, CapacityUnits: 5 },
            ]);
            expect(results[0]?.ItemCollectionMetrics).toEqual({
                [TableName]: [
                    { SizeEstimateRangeGB: [0, 1] },
                    { SizeEstimateRangeGB: [1, 2] },
                    { SizeEstimateRangeGB: [2, 3] },
                    { SizeEstimateRangeGB: [3, 4] },
                    { SizeEstimateRangeGB: [4, 5] },
                ],
            });
        });

        it('makes no SDK call and returns an empty output for empty input', async () => {
            const service = buildService();

            const result = await service.batchWrite({ RequestItems: { [TableName]: [] } });

            expect(result).toEqual({ $metadata: {}, UnprocessedItems: {} });
            expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
        });

        it('propagates a request-level error immediately without sending later chunks', async () => {
            const failure = new Error('ThrottlingException');
            ddbMock.on(BatchWriteCommand).rejectsOnce(failure).resolves({});
            const service = buildService();

            await expect(
                service.batchWrite({ RequestItems: { [TableName]: putRequests(30) } })
            ).rejects.toBe(failure);

            expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
        });

        it('reports failures by position in each table as passed, even when members were undefined', async () => {
            const aWrites = [
                { PutRequest: { Item: { pk: 'a-0' } } },
                { PutRequest: { Item: { pk: 'a-1', note: undefined } } },
            ];
            const bWrites = [{ DeleteRequest: { Key: { pk: 'b-0' } } }];
            ddbMock.on(BatchWriteCommand).resolves({
                UnprocessedItems: {
                    b: bWrites,
                    a: [{ PutRequest: { Item: { pk: 'a-1' } } }],
                },
            });
            const service = buildService();

            const error = await settle(
                service.batchWrite({ RequestItems: { a: aWrites, b: bWrites } })
            );

            const { failed } = error as BatchOperationError;
            expect(failed.map(({ id }) => id)).toEqual(['a[1]', 'b[0]']);
        });

        it('retries an unprocessed write that matches nothing sent exactly as returned', async () => {
            const sent = [
                { PutRequest: { Item: { pk: 'a-0' } } },
                { PutRequest: { Item: { pk: 'a-1' } } },
            ];
            const returned = { PutRequest: { Item: { pk: 'a-1', reshaped: true } } };
            ddbMock
                .on(BatchWriteCommand)
                .resolvesOnce({ UnprocessedItems: { [TableName]: [returned] } })
                .resolves({});
            const service = buildService();

            const promise = service.batchWrite({ RequestItems: { [TableName]: sent } });
            await vi.runAllTimersAsync();
            await promise;

            const calls = ddbMock.commandCalls(BatchWriteCommand);
            expect(calls.map(call => call.args[0].input.RequestItems?.[TableName])).toEqual([
                sent,
                [returned],
            ]);
        });

        it('counts an unmatched unprocessed write as a failure with an unknown position', async () => {
            const sent = [
                { PutRequest: { Item: { pk: 'a-0' } } },
                { PutRequest: { Item: { pk: 'a-1' } } },
            ];
            const returned = { PutRequest: { Item: { pk: 'a-1', reshaped: true } } };
            ddbMock
                .on(BatchWriteCommand)
                .resolves({ UnprocessedItems: { [TableName]: [returned] } });
            const service = buildService();

            const error = await settle(service.batchWrite({ RequestItems: { [TableName]: sent } }));

            const { failed, results } = error as BatchOperationError<BatchWriteCommandOutput>;
            expect(failed).toEqual([
                { id: `${TableName}[?]`, code: 'UnprocessedItems', message: UNPROCESSED_MESSAGE },
            ]);
            expect(results[0]?.UnprocessedItems).toEqual({ [TableName]: [returned] });
            const sentRequests = ddbMock
                .commandCalls(BatchWriteCommand)
                .flatMap(call => call.args[0].input.RequestItems?.[TableName] ?? []);
            expect(
                sentRequests.filter(request => request.PutRequest?.Item?.['pk'] === 'a-0')
            ).toHaveLength(1);
        });

        it('treats an unprocessed table with no writes left as done', async () => {
            ddbMock.on(BatchWriteCommand).resolves({ UnprocessedItems: { [TableName]: [] } });
            const service = buildService();

            await service.batchWrite({
                RequestItems: { [TableName]: [{ PutRequest: { Item: { pk: 'a' } } }] },
            });

            expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
        });

        it('retries UnprocessedItems and succeeds when they clear', async () => {
            ddbMock
                .on(BatchWriteCommand)
                .resolvesOnce({
                    UnprocessedItems: {
                        [TableName]: [{ PutRequest: { Item: { pk: 'b' } } }],
                    },
                })
                .resolves({});
            const service = buildService();

            const promise = service.batchWrite({
                RequestItems: { [TableName]: [{ PutRequest: { Item: { pk: 'b' } } }] },
            });

            await vi.runAllTimersAsync();
            await expect(promise).resolves.toBeDefined();

            const calls = ddbMock.commandCalls(BatchWriteCommand);
            expect(calls).toHaveLength(2);
            const retryItems = calls[1]?.args[0].input.RequestItems?.[TableName];
            expect(retryItems).toEqual([{ PutRequest: { Item: { pk: 'b' } } }]);
        });

        it('throws a BatchOperationError after MAX_ATTEMPTS when UnprocessedItems never clear', async () => {
            const unprocessed = [
                { PutRequest: { Item: { pk: 'secret-1' } } },
                { PutRequest: { Item: { pk: 'secret-2' } } },
            ];
            ddbMock
                .on(BatchWriteCommand)
                .resolves({ UnprocessedItems: { [TableName]: unprocessed } });
            const service = buildService();

            const error = await settle(
                service.batchWrite({ RequestItems: { [TableName]: unprocessed } })
            );

            expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(5);
            expect(error).toBeInstanceOf(BatchOperationError);
            const { failed, results } = error as BatchOperationError<BatchWriteCommandOutput>;
            expect(failed).toEqual([
                { id: `${TableName}[0]`, code: 'UnprocessedItems', message: UNPROCESSED_MESSAGE },
                { id: `${TableName}[1]`, code: 'UnprocessedItems', message: UNPROCESSED_MESSAGE },
            ]);
            expect(results).toHaveLength(1);
            expect(results[0]?.UnprocessedItems).toEqual({ [TableName]: unprocessed });
        });

        it('backs off between attempts but not after the final one', async () => {
            const unprocessed = [{ PutRequest: { Item: { pk: 'c' } } }];
            ddbMock
                .on(BatchWriteCommand)
                .resolves({ UnprocessedItems: { [TableName]: unprocessed } });
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
            const service = buildService();

            await settle(service.batchWrite({ RequestItems: { [TableName]: unprocessed } }));

            expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(5);
            expect(setTimeoutSpy).toHaveBeenCalledTimes(4);
        });

        it('keeps item data out of the error message and failed entries', async () => {
            const unprocessed = [{ PutRequest: { Item: { pk: 'secret-1' } } }];
            ddbMock
                .on(BatchWriteCommand)
                .resolves({ UnprocessedItems: { [TableName]: unprocessed } });
            const service = buildService();

            const error = await settle(
                service.batchWrite({ RequestItems: { [TableName]: unprocessed } })
            );

            const { message, failed } = error as BatchOperationError;
            expect(message).not.toContain('secret-1');
            expect(JSON.stringify(failed)).not.toContain('secret-1');
        });

        it('warns about a retry only when one will follow, and once more on exhaustion', async () => {
            const unprocessed = [{ PutRequest: { Item: { pk: 'c' } } }];
            ddbMock
                .on(BatchWriteCommand)
                .resolves({ UnprocessedItems: { [TableName]: unprocessed } });
            const logger = new Logger();
            const warnSpy = vi.spyOn(logger, 'warn');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            await settle(service.batchWrite({ RequestItems: { [TableName]: unprocessed } }));

            const retryAttempts = warnSpy.mock.calls
                .filter(([message]) => message === 'Retrying unprocessed DynamoDB items')
                .map(([, context]) => (context as { attempt: number }).attempt);
            expect(retryAttempts).toEqual([1, 2, 3, 4]);
            expect(warnSpy).toHaveBeenLastCalledWith('DynamoDB batchWrite had rejected entries', {
                failedCount: 1,
                codes: ['UnprocessedItems'],
            });
        });

        it('names only the tables that still have writes in the retry warning', async () => {
            ddbMock
                .on(BatchWriteCommand)
                .resolvesOnce({
                    UnprocessedItems: {
                        drained: [],
                        [TableName]: [{ PutRequest: { Item: { pk: 'e' } } }],
                    },
                })
                .resolves({});
            const logger = new Logger();
            const warnSpy = vi.spyOn(logger, 'warn');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            const promise = service.batchWrite({
                RequestItems: { [TableName]: [{ PutRequest: { Item: { pk: 'e' } } }] },
            });
            await vi.runAllTimersAsync();
            await promise;

            expect(warnSpy).toHaveBeenCalledWith('Retrying unprocessed DynamoDB items', {
                attempt: 1,
                tables: [TableName],
            });
        });
    });

    describe('batchGet', () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('returns immediately when there are no UnprocessedKeys', async () => {
            ddbMock.on(BatchGetCommand).resolves({ Responses: { [TableName]: [{ pk: 'a' }] } });
            const service = buildService();

            const result = await service.batchGet({
                RequestItems: { [TableName]: { Keys: [{ pk: 'a' }] } },
            });

            expect(result.Responses).toEqual({ [TableName]: [{ pk: 'a' }] });
            expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(1);
        });

        it('sends exactly 100 keys in a single call', async () => {
            ddbMock.on(BatchGetCommand).resolves({});
            const service = buildService();

            await service.batchGet({ RequestItems: { [TableName]: { Keys: keys(100) } } });

            expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(1);
        });

        it('splits 101 keys into a chunk of 100 and a chunk of 1, in order', async () => {
            ddbMock.on(BatchGetCommand).resolves({});
            const service = buildService();

            await service.batchGet({ RequestItems: { [TableName]: { Keys: keys(101) } } });

            const calls = ddbMock.commandCalls(BatchGetCommand);
            expect(calls).toHaveLength(2);
            expect(calls[0]?.args[0].input.RequestItems).toEqual({
                [TableName]: { Keys: keys(100) },
            });
            expect(calls[1]?.args[0].input.RequestItems).toEqual({
                [TableName]: { Keys: [{ pk: 'key-100' }] },
            });
        });

        it('counts the 100-key limit across all tables', async () => {
            ddbMock.on(BatchGetCommand).resolves({});
            const service = buildService();

            await service.batchGet({
                RequestItems: { a: { Keys: keys(60, 'a') }, b: { Keys: keys(60, 'b') } },
            });

            const calls = ddbMock.commandCalls(BatchGetCommand);
            expect(calls).toHaveLength(2);
            expect(calls[0]?.args[0].input.RequestItems).toEqual({
                a: { Keys: keys(60, 'a') },
                b: { Keys: keys(40, 'b') },
            });
            expect(calls[1]?.args[0].input.RequestItems).toEqual({
                b: { Keys: keys(60, 'b').slice(40) },
            });
        });

        it('preserves each table options on every chunk that contains it', async () => {
            ddbMock.on(BatchGetCommand).resolves({});
            const service = buildService();
            const options = {
                ProjectionExpression: '#n',
                ExpressionAttributeNames: { '#n': 'name' },
                ConsistentRead: true,
            };

            await service.batchGet({
                RequestItems: {
                    a: { Keys: keys(80, 'a'), ...options },
                    b: { Keys: keys(40, 'b'), ConsistentRead: false },
                },
            });

            const [first, second] = ddbMock.commandCalls(BatchGetCommand);
            expect(first?.args[0].input.RequestItems).toEqual({
                a: { Keys: keys(80, 'a'), ...options },
                b: { Keys: keys(20, 'b'), ConsistentRead: false },
            });
            expect(second?.args[0].input.RequestItems).toEqual({
                b: { Keys: keys(40, 'b').slice(20), ConsistentRead: false },
            });
        });

        it('retries unprocessed keys within their own chunk only', async () => {
            const stuck = keys(101).filter((_, i) => i === 3);
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({ UnprocessedKeys: { [TableName]: { Keys: stuck } } })
                .resolves({});
            const service = buildService();

            const promise = service.batchGet({
                RequestItems: { [TableName]: { Keys: keys(101) } },
            });
            await vi.runAllTimersAsync();
            await promise;

            const calls = ddbMock.commandCalls(BatchGetCommand);
            expect(calls.map(call => call.args[0].input.RequestItems?.[TableName]?.Keys)).toEqual([
                keys(100),
                stuck,
                keys(101).slice(100),
            ]);
        });

        it('merges Responses and consumed capacity across chunks', async () => {
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({
                    Responses: { a: [{ pk: 'a-0' }] },
                    ConsumedCapacity: [{ TableName: 'a', CapacityUnits: 50 }],
                })
                .resolves({
                    Responses: { a: [{ pk: 'a-1' }], b: [{ pk: 'b-0' }] },
                    ConsumedCapacity: [{ TableName: 'b', CapacityUnits: 1 }],
                });
            const service = buildService();

            const result = await service.batchGet({
                RequestItems: { a: { Keys: keys(100, 'a') }, b: { Keys: keys(1, 'b') } },
            });

            expect(result.Responses).toEqual({
                a: [{ pk: 'a-0' }, { pk: 'a-1' }],
                b: [{ pk: 'b-0' }],
            });
            expect(result.ConsumedCapacity).toEqual([
                { TableName: 'a', CapacityUnits: 50 },
                { TableName: 'b', CapacityUnits: 1 },
            ]);
        });

        it('returns the consumed capacity of every attempt when a chunk is retried', async () => {
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({
                    Responses: { [TableName]: [{ pk: 'a' }] },
                    UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'b' }] } },
                    ConsumedCapacity: [{ TableName, CapacityUnits: 10 }],
                })
                .resolves({
                    Responses: { [TableName]: [{ pk: 'b' }] },
                    ConsumedCapacity: [{ TableName, CapacityUnits: 3 }],
                });
            const service = buildService();

            const promise = service.batchGet({
                RequestItems: { [TableName]: { Keys: [{ pk: 'a' }, { pk: 'b' }] } },
                ReturnConsumedCapacity: 'TOTAL',
            });
            await vi.runAllTimersAsync();
            const result = await promise;

            expect(result.ConsumedCapacity).toEqual([
                { TableName, CapacityUnits: 10 },
                { TableName, CapacityUnits: 3 },
            ]);
        });

        it('carries the consumed capacity of every attempt on the error', async () => {
            let attempt = 0;
            ddbMock.on(BatchGetCommand).callsFake(() => {
                attempt += 1;
                return {
                    UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'a' }] } },
                    ConsumedCapacity: [{ TableName, CapacityUnits: attempt }],
                };
            });
            const service = buildService();

            const error = await settle(
                service.batchGet({
                    RequestItems: { [TableName]: { Keys: [{ pk: 'a' }] } },
                    ReturnConsumedCapacity: 'TOTAL',
                })
            );

            const { results } = error as BatchOperationError<BatchGetCommandOutput>;
            expect(results[0]?.ConsumedCapacity).toEqual([
                { TableName, CapacityUnits: 1 },
                { TableName, CapacityUnits: 2 },
                { TableName, CapacityUnits: 3 },
                { TableName, CapacityUnits: 4 },
                { TableName, CapacityUnits: 5 },
            ]);
        });

        it('attempts every chunk, then throws one BatchOperationError with a single aggregated result', async () => {
            const allKeys = keys(150);
            const stuck = [allKeys[3], allKeys[120]];
            ddbMock
                .on(BatchGetCommand)
                .callsFake((input: { RequestItems: Record<string, { Keys: unknown[] }> }) => {
                    const sent = input.RequestItems[TableName]?.Keys ?? [];
                    const pending: unknown[] = stuck.filter(key => sent.includes(key));
                    return {
                        Responses: {
                            [TableName]: sent.filter(key => !pending.includes(key)),
                        },
                        UnprocessedKeys: { [TableName]: { Keys: pending } },
                    };
                });
            const service = buildService();

            const error = await settle(
                service.batchGet({
                    RequestItems: { [TableName]: { Keys: allKeys, ConsistentRead: true } },
                })
            );

            expect(error).toBeInstanceOf(BatchOperationError);
            const { failed, results } = error as BatchOperationError<BatchGetCommandOutput>;
            expect(failed.map(({ id }) => id)).toEqual([`${TableName}[3]`, `${TableName}[120]`]);
            expect(results).toHaveLength(1);
            expect(results[0]?.Responses?.[TableName]).toHaveLength(148);
            expect(results[0]?.UnprocessedKeys).toEqual({
                [TableName]: { Keys: stuck, ConsistentRead: true },
            });
        });

        it('makes no SDK call and returns an empty output for empty input', async () => {
            const service = buildService();

            const result = await service.batchGet({ RequestItems: { [TableName]: { Keys: [] } } });

            expect(result).toEqual({ $metadata: {}, Responses: {}, UnprocessedKeys: {} });
            expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
        });

        it('propagates a request-level error immediately without sending later chunks', async () => {
            const failure = new Error('ThrottlingException');
            ddbMock.on(BatchGetCommand).rejectsOnce(failure).resolves({});
            const service = buildService();

            await expect(
                service.batchGet({ RequestItems: { [TableName]: { Keys: keys(150) } } })
            ).rejects.toBe(failure);

            expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(1);
        });

        it('retries an unprocessed key that matches nothing sent exactly as returned', async () => {
            const sent = [{ pk: 'k-0' }, { pk: 'k-1' }];
            const returned = { pk: 'k-1', reshaped: true };
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({
                    Responses: { [TableName]: [{ pk: 'k-0' }] },
                    UnprocessedKeys: { [TableName]: { Keys: [returned] } },
                })
                .resolves({ Responses: { [TableName]: [{ pk: 'k-1' }] } });
            const service = buildService();

            const promise = service.batchGet({
                RequestItems: { [TableName]: { Keys: sent, ConsistentRead: true } },
            });
            await vi.runAllTimersAsync();
            const result = await promise;

            const calls = ddbMock.commandCalls(BatchGetCommand);
            expect(calls.map(call => call.args[0].input.RequestItems)).toEqual([
                { [TableName]: { Keys: sent, ConsistentRead: true } },
                { [TableName]: { Keys: [returned], ConsistentRead: true } },
            ]);
            expect(result.Responses).toEqual({ [TableName]: [{ pk: 'k-0' }, { pk: 'k-1' }] });
        });

        it('counts an unmatched unprocessed key as a failure with an unknown position', async () => {
            const returned = { pk: 'k-1', reshaped: true };
            ddbMock.on(BatchGetCommand).resolves({
                UnprocessedKeys: { [TableName]: { Keys: [returned] } },
            });
            const service = buildService();

            const error = await settle(
                service.batchGet({
                    RequestItems: { [TableName]: { Keys: [{ pk: 'k-0' }, { pk: 'k-1' }] } },
                })
            );

            const { failed, results } = error as BatchOperationError<BatchGetCommandOutput>;
            expect(failed).toEqual([
                { id: `${TableName}[?]`, code: 'UnprocessedKeys', message: UNPROCESSED_MESSAGE },
            ]);
            expect(results[0]?.UnprocessedKeys).toEqual({ [TableName]: { Keys: [returned] } });
        });

        it('treats an unprocessed table with no keys left as done', async () => {
            ddbMock.on(BatchGetCommand).resolves({
                Responses: { [TableName]: [{ pk: 'a' }] },
                UnprocessedKeys: { [TableName]: { Keys: [] } },
            });
            const service = buildService();

            const result = await service.batchGet({
                RequestItems: { [TableName]: { Keys: [{ pk: 'a' }] } },
            });

            expect(result.Responses).toEqual({ [TableName]: [{ pk: 'a' }] });
            expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(1);
        });

        it('retries UnprocessedKeys and merges Responses across attempts', async () => {
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({
                    Responses: { [TableName]: [{ pk: 'a' }] },
                    UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'b' }] } },
                })
                .resolves({ Responses: { [TableName]: [{ pk: 'b' }] } });
            const service = buildService();

            const promise = service.batchGet({
                RequestItems: { [TableName]: { Keys: [{ pk: 'a' }, { pk: 'b' }] } },
            });

            await vi.runAllTimersAsync();
            const result = await promise;

            expect(result.Responses).toEqual({ [TableName]: [{ pk: 'a' }, { pk: 'b' }] });
            const calls = ddbMock.commandCalls(BatchGetCommand);
            expect(calls).toHaveLength(2);
            expect(calls[1]?.args[0].input.RequestItems).toEqual({
                [TableName]: { Keys: [{ pk: 'b' }] },
            });
        });

        it('throws a BatchOperationError after MAX_ATTEMPTS when UnprocessedKeys never clear', async () => {
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({
                    Responses: { [TableName]: [{ pk: 'a' }] },
                    UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'b' }, { pk: 'c' }] } },
                })
                .resolves({
                    Responses: { [TableName]: [{ pk: 'b' }] },
                    UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'c' }] } },
                });
            const service = buildService();

            const error = await settle(
                service.batchGet({
                    RequestItems: {
                        [TableName]: { Keys: [{ pk: 'a' }, { pk: 'b' }, { pk: 'c' }] },
                    },
                })
            );

            expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(5);
            expect(error).toBeInstanceOf(BatchOperationError);
            const { failed, results } = error as BatchOperationError<BatchGetCommandOutput>;
            expect(failed).toEqual([
                { id: `${TableName}[2]`, code: 'UnprocessedKeys', message: UNPROCESSED_MESSAGE },
            ]);
            expect(results).toHaveLength(1);
            expect(results[0]?.UnprocessedKeys).toEqual({ [TableName]: { Keys: [{ pk: 'c' }] } });
        });

        it('carries the Responses merged so far on the error so retrieved items are not lost', async () => {
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({
                    Responses: { [TableName]: [{ pk: 'a' }] },
                    UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'b' }, { pk: 'c' }] } },
                })
                .resolvesOnce({
                    Responses: { [TableName]: [{ pk: 'b' }] },
                    UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'c' }] } },
                })
                .resolves({ UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'c' }] } } });
            const service = buildService();

            const error = await settle(
                service.batchGet({
                    RequestItems: {
                        [TableName]: { Keys: [{ pk: 'a' }, { pk: 'b' }, { pk: 'c' }] },
                    },
                })
            );

            const { results } = error as BatchOperationError<BatchGetCommandOutput>;
            expect(results[0]?.Responses).toEqual({ [TableName]: [{ pk: 'a' }, { pk: 'b' }] });
        });

        it('backs off between attempts but not after the final one', async () => {
            ddbMock.on(BatchGetCommand).resolves({
                UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'c' }] } },
            });
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
            const service = buildService();

            await settle(
                service.batchGet({ RequestItems: { [TableName]: { Keys: [{ pk: 'c' }] } } })
            );

            expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(5);
            expect(setTimeoutSpy).toHaveBeenCalledTimes(4);
        });

        it('keeps key data out of the error message and failed entries', async () => {
            ddbMock.on(BatchGetCommand).resolves({
                UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'secret-1' }] } },
            });
            const service = buildService();

            const error = await settle(
                service.batchGet({ RequestItems: { [TableName]: { Keys: [{ pk: 'secret-1' }] } } })
            );

            const { message, failed } = error as BatchOperationError;
            expect(message).not.toContain('secret-1');
            expect(JSON.stringify(failed)).not.toContain('secret-1');
        });

        it('warns about a retry only when one will follow, and once more on exhaustion', async () => {
            ddbMock.on(BatchGetCommand).resolves({
                UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'c' }] } },
            });
            const logger = new Logger();
            const warnSpy = vi.spyOn(logger, 'warn');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            await settle(
                service.batchGet({ RequestItems: { [TableName]: { Keys: [{ pk: 'c' }] } } })
            );

            const retryAttempts = warnSpy.mock.calls
                .filter(([message]) => message === 'Retrying unprocessed DynamoDB items')
                .map(([, context]) => (context as { attempt: number }).attempt);
            expect(retryAttempts).toEqual([1, 2, 3, 4]);
            expect(warnSpy).toHaveBeenLastCalledWith('DynamoDB batchGet had rejected entries', {
                failedCount: 1,
                codes: ['UnprocessedKeys'],
            });
        });

        it('names only the tables that still have keys in the retry warning', async () => {
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({
                    UnprocessedKeys: {
                        drained: { Keys: [] },
                        [TableName]: { Keys: [{ pk: 'e' }] },
                    },
                })
                .resolves({});
            const logger = new Logger();
            const warnSpy = vi.spyOn(logger, 'warn');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            const promise = service.batchGet({
                RequestItems: { [TableName]: { Keys: [{ pk: 'e' }] } },
            });
            await vi.runAllTimersAsync();
            await promise;

            expect(warnSpy).toHaveBeenCalledWith('Retrying unprocessed DynamoDB items', {
                attempt: 1,
                tables: [TableName],
            });
        });

        it('emits a logger.warn line with the retried table names', async () => {
            ddbMock
                .on(BatchGetCommand)
                .resolvesOnce({
                    UnprocessedKeys: { [TableName]: { Keys: [{ pk: 'd' }] } },
                })
                .resolves({ Responses: { [TableName]: [{ pk: 'd' }] } });
            const logger = new Logger();
            const warnSpy = vi.spyOn(logger, 'warn');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            const promise = service.batchGet({
                RequestItems: { [TableName]: { Keys: [{ pk: 'd' }] } },
            });
            await vi.runAllTimersAsync();
            await promise;

            expect(warnSpy).toHaveBeenCalledWith('Retrying unprocessed DynamoDB items', {
                attempt: 1,
                tables: [TableName],
            });
        });
    });

    describe('pass-through commands', () => {
        it('getItem returns the unmarshalled Item', async () => {
            ddbMock.on(GetCommand).resolves({ Item: { pk: 'a', value: 1 } });

            await expect(
                buildService().getItem<{ pk: string }, { pk: string; value: number }>({
                    TableName,
                    Key: { pk: 'a' },
                })
            ).resolves.toEqual({ pk: 'a', value: 1 });
        });

        it('getItem returns undefined when Item is absent', async () => {
            ddbMock.on(GetCommand).resolves({});
            await expect(
                buildService().getItem({ TableName, Key: { pk: 'x' } })
            ).resolves.toBeUndefined();
        });

        it('putItem sends a PutCommand', async () => {
            ddbMock.on(PutCommand).resolves({});
            await buildService().putItem({ TableName, Item: { pk: 'a' } });
            expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
        });

        it('updateItem returns the typed Attributes', async () => {
            ddbMock.on(UpdateCommand).resolves({ Attributes: { value: 99 } });
            const result = await buildService().updateItem<{ pk: string }, { value: number }>({
                TableName,
                Key: { pk: 'a' },
            });
            expect(result.Attributes).toEqual({ value: 99 });
        });

        it('deleteItem returns the typed Attributes', async () => {
            ddbMock.on(DeleteCommand).resolves({ Attributes: { pk: 'a' } });
            const result = await buildService().deleteItem<{ pk: string }, { pk: string }>({
                TableName,
                Key: { pk: 'a' },
            });
            expect(result.Attributes).toEqual({ pk: 'a' });
        });

        it('query returns Items typed as T[]', async () => {
            ddbMock.on(QueryCommand).resolves({ Items: [{ pk: 'a' }] });
            const result = await buildService().query<{ pk: string }>({
                TableName,
                KeyConditionExpression: 'pk = :p',
                ExpressionAttributeValues: { ':p': 'a' },
            });
            expect(result.Items).toEqual([{ pk: 'a' }]);
        });

        it('scan returns Items typed as T[]', async () => {
            ddbMock.on(ScanCommand).resolves({ Items: [{ pk: 'a' }] });
            const result = await buildService().scan<{ pk: string }>({ TableName });
            expect(result.Items).toEqual([{ pk: 'a' }]);
        });

        it('batchGet sends a BatchGetCommand', async () => {
            ddbMock.on(BatchGetCommand).resolves({});
            await buildService().batchGet({
                RequestItems: { [TableName]: { Keys: [{ pk: 'a' }] } },
            });
            expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(1);
        });

        it('batchGet logs only the table names at INFO level', async () => {
            ddbMock.on(BatchGetCommand).resolves({});
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            await service.batchGet({
                RequestItems: { [TableName]: { Keys: [{ pk: 'customer-123' }] } },
            });

            const [, payload] = infoSpy.mock.calls[0] ?? [];
            const loggedInput = (payload as { input: object }).input;
            expect(loggedInput).not.toHaveProperty('RequestItems');
            expect(loggedInput).toEqual({ tables: [TableName] });
        });

        it('batchWrite logs only the table names at INFO level', async () => {
            ddbMock.on(BatchWriteCommand).resolves({});
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            await service.batchWrite({
                RequestItems: {
                    [TableName]: [{ PutRequest: { Item: { pk: 'a', email: 'pii@example.com' } } }],
                },
            });

            const [, payload] = infoSpy.mock.calls[0] ?? [];
            const loggedInput = (payload as { input: object }).input;
            expect(loggedInput).not.toHaveProperty('RequestItems');
            expect(loggedInput).toEqual({ tables: [TableName] });
        });
    });

    describe('single-item log shape', () => {
        const buildLoggedService = () => {
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });
            return { service, infoSpy };
        };

        const loggedInputFrom = (spy: ReturnType<typeof vi.spyOn>) => {
            const [, payload] = spy.mock.calls[0] ?? [];
            return (payload as { input: object }).input;
        };

        it('getItem omits Key from the INFO log', async () => {
            ddbMock.on(GetCommand).resolves({});
            const { service, infoSpy } = buildLoggedService();

            await service.getItem({ TableName, Key: { pk: 'customer-123' } });

            expect(loggedInputFrom(infoSpy)).not.toHaveProperty('Key');
        });

        it('putItem omits Item and ExpressionAttributeValues from the INFO log', async () => {
            ddbMock.on(PutCommand).resolves({});
            const { service, infoSpy } = buildLoggedService();

            await service.putItem({
                TableName,
                Item: { pk: 'a', email: 'pii@example.com' },
                ConditionExpression: 'attribute_not_exists(pk) AND email <> :forbidden',
                ExpressionAttributeValues: { ':forbidden': 'banned@example.com' },
            });

            const logged = loggedInputFrom(infoSpy);
            expect(logged).not.toHaveProperty('Item');
            expect(logged).not.toHaveProperty('ExpressionAttributeValues');
        });

        it('updateItem omits Key and ExpressionAttributeValues from the INFO log', async () => {
            ddbMock.on(UpdateCommand).resolves({});
            const { service, infoSpy } = buildLoggedService();

            await service.updateItem({
                TableName,
                Key: { pk: 'a' },
                UpdateExpression: 'SET email = :e',
                ExpressionAttributeValues: { ':e': 'pii@example.com' },
            });

            const logged = loggedInputFrom(infoSpy);
            expect(logged).not.toHaveProperty('Key');
            expect(logged).not.toHaveProperty('ExpressionAttributeValues');
        });

        it('deleteItem omits Key and ExpressionAttributeValues from the INFO log', async () => {
            ddbMock.on(DeleteCommand).resolves({});
            const { service, infoSpy } = buildLoggedService();

            await service.deleteItem({
                TableName,
                Key: { pk: 'a' },
                ConditionExpression: 'email = :e',
                ExpressionAttributeValues: { ':e': 'pii@example.com' },
            });

            const logged = loggedInputFrom(infoSpy);
            expect(logged).not.toHaveProperty('Key');
            expect(logged).not.toHaveProperty('ExpressionAttributeValues');
        });

        it('query omits ExpressionAttributeValues from the INFO log', async () => {
            ddbMock.on(QueryCommand).resolves({});
            const { service, infoSpy } = buildLoggedService();

            await service.query({
                TableName,
                KeyConditionExpression: 'pk = :p',
                ExpressionAttributeValues: { ':p': 'customer-123' },
            });

            expect(loggedInputFrom(infoSpy)).not.toHaveProperty('ExpressionAttributeValues');
        });

        it('scan omits ExpressionAttributeValues from the INFO log', async () => {
            ddbMock.on(ScanCommand).resolves({});
            const { service, infoSpy } = buildLoggedService();

            await service.scan({
                TableName,
                FilterExpression: 'email = :e',
                ExpressionAttributeValues: { ':e': 'pii@example.com' },
            });

            expect(loggedInputFrom(infoSpy)).not.toHaveProperty('ExpressionAttributeValues');
        });
    });

    describe('paginateItems', () => {
        it('omits ExpressionAttributeValues from the INFO log', async () => {
            ddbMock.on(QueryCommand).resolves({});
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            const iterator = service.paginateItems({
                TableName,
                KeyConditionExpression: 'pk = :p',
                ExpressionAttributeValues: { ':p': 'pii-value' },
            });
            // Drain the generator so the log fires.
            // Drain the generator so the log fires.
            const items = [];
            for await (const item of iterator) items.push(item);

            const [, payload] = infoSpy.mock.calls[0] ?? [];
            expect((payload as { input: object }).input).not.toHaveProperty(
                'ExpressionAttributeValues'
            );
        });

        it('yields each item across pages', async () => {
            ddbMock
                .on(QueryCommand)
                .resolvesOnce({
                    Items: [{ pk: '1' }, { pk: '2' }],
                    LastEvaluatedKey: { pk: '2' },
                })
                .resolves({ Items: [{ pk: '3' }] });
            const service = buildService();

            const items: Array<{ pk: string }> = [];
            for await (const item of service.paginateItems<{ pk: string }>({
                TableName,
                KeyConditionExpression: 'pk = :pk',
                ExpressionAttributeValues: { ':pk': 'x' },
            })) {
                items.push(item);
            }

            expect(items.map(i => i.pk)).toEqual(['1', '2', '3']);
        });

        // `break` is the documented way to bound a read — `Limit` is a page
        // size, not a total cap. Lock in that breaking really does stop the
        // walk rather than draining the remaining pages in the background.
        it('stops requesting pages when the caller breaks out of the loop', async () => {
            ddbMock
                .on(QueryCommand)
                .resolvesOnce({
                    Items: [{ pk: '1' }, { pk: '2' }],
                    LastEvaluatedKey: { pk: '2' },
                })
                .resolves({ Items: [{ pk: '3' }] });
            const service = buildService();

            const items: Array<{ pk: string }> = [];
            for await (const item of service.paginateItems<{ pk: string }>({
                TableName,
                KeyConditionExpression: 'pk = :pk',
                ExpressionAttributeValues: { ':pk': 'x' },
            })) {
                items.push(item);
                break;
            }

            expect(items.map(i => i.pk)).toEqual(['1']);
            expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(1);
        });
    });

    describe('paginateScan', () => {
        it('omits ExpressionAttributeValues from the INFO log', async () => {
            ddbMock.on(ScanCommand).resolves({});
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new DynamoDBService({
                client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
                logger,
            });

            const iterator = service.paginateScan({
                TableName,
                FilterExpression: 'email = :e',
                ExpressionAttributeValues: { ':e': 'pii@example.com' },
            });
            // Drain the generator so the log fires.
            const items = [];
            for await (const item of iterator) items.push(item);

            const [, payload] = infoSpy.mock.calls[0] ?? [];
            expect((payload as { input: object }).input).not.toHaveProperty(
                'ExpressionAttributeValues'
            );
        });

        it('yields each item across pages', async () => {
            ddbMock
                .on(ScanCommand)
                .resolvesOnce({
                    Items: [{ pk: 'a' }],
                    LastEvaluatedKey: { pk: 'a' },
                })
                .resolves({ Items: [{ pk: 'b' }, { pk: 'c' }] });
            const service = buildService();

            const items: Array<{ pk: string }> = [];
            for await (const item of service.paginateScan<{ pk: string }>({ TableName })) {
                items.push(item);
            }

            expect(items.map(i => i.pk)).toEqual(['a', 'b', 'c']);
        });
    });
});
