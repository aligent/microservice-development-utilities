import { Logger } from '@aws-lambda-powertools/logger';
import type { LoggerInterface } from '@aws-lambda-powertools/logger/types';
import type { ItemCollectionMetrics } from '@aws-sdk/client-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type {
    BatchGetCommandInput,
    BatchGetCommandOutput,
    BatchWriteCommandInput,
    BatchWriteCommandOutput,
    DeleteCommandInput,
    DeleteCommandOutput,
    GetCommandInput,
    PutCommandInput,
    PutCommandOutput,
    QueryCommandInput,
    QueryCommandOutput,
    ScanCommandInput,
    ScanCommandOutput,
    UpdateCommandInput,
    UpdateCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import {
    BatchGetCommand,
    BatchWriteCommand,
    DeleteCommand,
    DynamoDBDocumentClient,
    GetCommand,
    paginateQuery,
    paginateScan,
    PutCommand,
    QueryCommand,
    ScanCommand,
    UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import xray from 'aws-xray-sdk-core';
import { isDeepStrictEqual } from 'node:util';
import type { BatchFailedEntry } from '../util/batch-operation-error.js';
import { throwBatchFailure } from '../util/batch-operation-error.js';
import { chunk } from '../util/chunk.js';
import { redactInput } from '../util/redact.js';

const BATCH_WRITE_LIMIT = 25;
const BATCH_GET_LIMIT = 100;
const BATCH_WRITE_RETRY = { maxAttempts: 5, baseDelayMs: 200 };
const BATCH_GET_RETRY = { maxAttempts: 5, baseDelayMs: 200 };

type WriteRequest = NonNullable<BatchWriteCommandInput['RequestItems']>[string][number];
type GetKey = NonNullable<
    NonNullable<BatchGetCommandInput['RequestItems']>[string]['Keys']
>[number];
type GetItem = NonNullable<BatchGetCommandOutput['Responses']>[string][number];

/**
 * Safe log shape for the batch methods. `RequestItems` is keyed by table name
 * with the payload (`Keys`, `Item`) nested inside each value, so it can't be
 * an allowlisted field and is reduced to the table names instead.
 */
function summariseTables(input: BatchGetCommandInput | BatchWriteCommandInput): {
    tables: string[];
} {
    return { tables: Object.keys(input.RequestItems ?? {}) };
}

/**
 * A request or key tagged with the table it belongs to and its position in
 * that table's original list, so a failure can be reported by the position the
 * caller knows.
 */
interface TableEntry<T> {
    table: string;
    index: number | undefined;
    value: T;
}

function flattenByTable<T>(byTable: Record<string, T[]>): Array<TableEntry<T>> {
    return Object.entries(byTable).flatMap(([table, values]) =>
        values.map((value, index) => ({ table, index, value }))
    );
}

function groupByTable<T>(entries: ReadonlyArray<TableEntry<T>>): Record<string, T[]> {
    const grouped: Record<string, T[]> = {};
    for (const { table, value } of entries) {
        grouped[table] = [...(grouped[table] ?? []), value];
    }
    return grouped;
}

function withoutUndefined(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutUndefined);
    if (value === null || typeof value !== 'object' || value.constructor !== Object) return value;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([, member]) => member !== undefined)
            .map(([key, member]) => [key, withoutUndefined(member)])
    );
}

/**
 * The document client drops `undefined` members when marshalling, so the value
 * DynamoDB hands back as unprocessed lacks members the caller's original had.
 */
const sameValue = (a: unknown, b: unknown) =>
    isDeepStrictEqual(withoutUndefined(a), withoutUndefined(b));

/**
 * Turns what DynamoDB reports as still unprocessed into the entries to retry.
 * The reported values are authoritative and are what gets resent; matching
 * against `remaining` only recovers each one's original index, for the failure
 * ids. A batch cannot hold two identical keys or writes, so equality identifies
 * the entry. A value that matches nothing is never paired with an entry by
 * guesswork: a wrong guess would point the caller at an item that may have been
 * written. It is kept with no index and reported as `<table>[?]`. Matched
 * entries keep the order of `remaining`, and unmatched ones follow.
 */
function claimUnprocessed<T>(
    remaining: ReadonlyArray<TableEntry<T>>,
    unprocessed: Record<string, T[]>
): Array<TableEntry<T>> {
    const unclaimed = [...remaining];
    const found: Array<{ position: number; entry: TableEntry<T> }> = [];
    for (const [table, values] of Object.entries(unprocessed)) {
        for (const value of values) {
            const match = unclaimed.find(
                entry => entry.table === table && sameValue(entry.value, value)
            );
            if (match === undefined) {
                found.push({ position: Infinity, entry: { table, index: undefined, value } });
                continue;
            }
            unclaimed.splice(unclaimed.indexOf(match), 1);
            found.push({ position: remaining.indexOf(match), entry: { ...match, value } });
        }
    }
    return found.sort((a, b) => a.position - b.position).map(({ entry }) => entry);
}

/**
 * One failed entry per request still unprocessed after the final attempt. The
 * `id` is the table name plus the position within that table's list as the
 * caller passed it, whichever chunk the request travelled in — deliberately not
 * the key or item, which is caller data and must not reach the error message or
 * the warning.
 */
function unprocessedEntries(
    unprocessed: ReadonlyArray<TableEntry<unknown>>,
    code: 'UnprocessedKeys' | 'UnprocessedItems',
    attempts: number
): BatchFailedEntry[] {
    return unprocessed.map(({ table, index }) => ({
        id: `${table}[${index ?? '?'}]`,
        code,
        message: `Still unprocessed after ${attempts} attempts`,
    }));
}

interface AttemptOutcome<TOutput, TValue> {
    output: TOutput;
    unprocessed: Array<TableEntry<TValue>>;
}

/**
 * Every attempt's output is kept, not just the last, because each attempt
 * consumed capacity and may report collection metrics of its own.
 */
interface ChunkOutcome<TOutput, TValue> {
    outputs: TOutput[];
    unprocessed: Array<TableEntry<TValue>>;
}

interface RetryPolicy {
    maxAttempts: number;
    baseDelayMs: number;
}

function mergeByTable<T>(target: Record<string, T[]>, source: Record<string, T[]> | undefined) {
    for (const [table, values] of Object.entries(source ?? {})) {
        target[table] = [...(target[table] ?? []), ...values];
    }
}

/**
 * Collapses every attempt's output, across all chunks, into the single output
 * the caller gets. The last output is the base, so a single attempt comes back
 * unchanged; capacity and collection metrics, which every attempt reports for
 * itself, are gathered across attempts and chunks.
 */
function mergeWriteOutputs(outputs: readonly BatchWriteCommandOutput[]): BatchWriteCommandOutput {
    const last = outputs.at(-1);
    if (last === undefined) return { $metadata: {}, UnprocessedItems: {} };

    const merged = { ...last };
    const capacity = outputs.flatMap(output => output.ConsumedCapacity ?? []);
    if (capacity.length > 0) merged.ConsumedCapacity = capacity;
    const metrics: Record<string, ItemCollectionMetrics[]> = {};
    for (const output of outputs) mergeByTable(metrics, output.ItemCollectionMetrics);
    if (Object.keys(metrics).length > 0) merged.ItemCollectionMetrics = metrics;
    return merged;
}

function keysByTable(
    requestItems: NonNullable<BatchGetCommandInput['RequestItems']>
): Record<string, GetKey[]> {
    return Object.fromEntries(
        Object.entries(requestItems).map(([table, { Keys }]) => [table, Keys ?? []])
    );
}

/**
 * Rebuilds a `RequestItems` for `entries` from the caller's own, so each table
 * keeps its options on every chunk that contains it.
 */
function requestItemsFor(
    original: NonNullable<BatchGetCommandInput['RequestItems']>,
    entries: ReadonlyArray<TableEntry<GetKey>>
): NonNullable<BatchGetCommandInput['RequestItems']> {
    return Object.fromEntries(
        Object.entries(groupByTable(entries)).map(([table, Keys]) => [
            table,
            { ...original[table], Keys },
        ])
    );
}

/**
 * Same contract as {@link mergeWriteOutputs}: `Responses` are merged per table
 * and consumed capacity is gathered across attempts and chunks, on top of the
 * last output.
 */
function mergeGetOutputs(outputs: readonly BatchGetCommandOutput[]): BatchGetCommandOutput {
    const last = outputs.at(-1);
    if (last === undefined) return { $metadata: {}, Responses: {}, UnprocessedKeys: {} };

    const responses: Record<string, GetItem[]> = {};
    for (const output of outputs) mergeByTable(responses, output.Responses);
    const merged = { ...last, Responses: responses };
    const capacity = outputs.flatMap(output => output.ConsumedCapacity ?? []);
    if (capacity.length > 0) merged.ConsumedCapacity = capacity;
    return merged;
}

/**
 * Fields safe to log at INFO. Omits `Key` (may carry customer IDs / tenant IDs).
 */
const GET_ITEM_SAFE_FIELDS: ReadonlyArray<keyof GetCommandInput> = [
    'TableName',
    'ConsistentRead',
    'ProjectionExpression',
    'ReturnConsumedCapacity',
    'ExpressionAttributeNames',
];

/**
 * Fields safe to log at INFO. Omits `Item` (the payload itself) and
 * `ExpressionAttributeValues` (values bound to ConditionExpression, often PII).
 */
const PUT_ITEM_SAFE_FIELDS: ReadonlyArray<keyof PutCommandInput> = [
    'TableName',
    'ConditionExpression',
    'ExpressionAttributeNames',
    'ReturnValues',
    'ReturnConsumedCapacity',
    'ReturnItemCollectionMetrics',
    'ReturnValuesOnConditionCheckFailure',
];

/**
 * Fields safe to log at INFO. Omits `Key` and `ExpressionAttributeValues`.
 */
const UPDATE_ITEM_SAFE_FIELDS: ReadonlyArray<keyof UpdateCommandInput> = [
    'TableName',
    'UpdateExpression',
    'ConditionExpression',
    'ExpressionAttributeNames',
    'ReturnValues',
    'ReturnConsumedCapacity',
    'ReturnItemCollectionMetrics',
    'ReturnValuesOnConditionCheckFailure',
];

/**
 * Fields safe to log at INFO. Omits `Key` and `ExpressionAttributeValues`
 * (the latter binds to ConditionExpression and may carry PII).
 */
const DELETE_ITEM_SAFE_FIELDS: ReadonlyArray<keyof DeleteCommandInput> = [
    'TableName',
    'ConditionExpression',
    'ExpressionAttributeNames',
    'ReturnValues',
    'ReturnConsumedCapacity',
    'ReturnItemCollectionMetrics',
    'ReturnValuesOnConditionCheckFailure',
];

/**
 * Fields safe to log at INFO for `query` and `paginateItems`. Omits
 * `ExpressionAttributeValues` (values often carry PII) and `ExclusiveStartKey`
 * (pagination cursor includes Key shape).
 */
const QUERY_SAFE_FIELDS: ReadonlyArray<keyof QueryCommandInput> = [
    'TableName',
    'IndexName',
    'KeyConditionExpression',
    'FilterExpression',
    'ProjectionExpression',
    'ExpressionAttributeNames',
    'ConsistentRead',
    'ScanIndexForward',
    'Select',
    'Limit',
    'ReturnConsumedCapacity',
];

/**
 * Fields safe to log at INFO for `scan` and `paginateScan`. Omits
 * `ExpressionAttributeValues` and `ExclusiveStartKey`.
 */
const SCAN_SAFE_FIELDS: ReadonlyArray<keyof ScanCommandInput> = [
    'TableName',
    'IndexName',
    'FilterExpression',
    'ProjectionExpression',
    'ExpressionAttributeNames',
    'ConsistentRead',
    'Select',
    'Limit',
    'Segment',
    'TotalSegments',
    'ReturnConsumedCapacity',
];

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const backoffDelay = (attempt: number, baseDelayMs: number) => {
    const exp = baseDelayMs * 2 ** attempt;
    return exp + Math.random() * exp;
};

/**
 * DynamoDB command input with a typed `Key`. Used to thread a caller-defined
 * key shape through the SDK input shape while preserving every other field.
 */
type WithTypedKey<TInput, K extends Record<string, unknown>> = Omit<TInput, 'Key'> & {
    Key: K;
};

/**
 * Wrapper around the AWS DynamoDB Document client providing structured
 * Powertools logging and X-Ray tracing by default.
 *
 * Where a method's input carries payloads, secret material or PII, the INFO
 * log line omits them; the verbose levels (`POWERTOOLS_LOG_LEVEL=DEBUG` or
 * `TRACE`) log full SDK inputs.
 *
 * Items are automatically marshalled / unmarshalled via the document client —
 * callers work with plain TypeScript objects in both directions.
 */
export class DynamoDBService {
    private readonly client: DynamoDBDocumentClient;
    private readonly logger: LoggerInterface;

    /**
     * @param opts.logger - Optional Powertools logger. Defaults to `new Logger()`,
     * which picks up `POWERTOOLS_SERVICE_NAME` from the environment.
     * @param opts.client - Optional pre-configured `DynamoDBDocumentClient`.
     * When supplied, the wrapper does not apply X-Ray instrumentation. When
     * omitted, a default `DynamoDBClient` is wrapped with `captureAWSv3Client`
     * *before* being passed to `DynamoDBDocumentClient.from`, so X-Ray
     * tracing captures every DynamoDB call.
     */
    constructor(opts?: { logger?: LoggerInterface; client?: DynamoDBDocumentClient }) {
        this.client =
            opts?.client ??
            DynamoDBDocumentClient.from(xray.captureAWSv3Client(new DynamoDBClient({})), {
                marshallOptions: { removeUndefinedValues: true },
            });
        this.logger = opts?.logger ?? new Logger();
    }

    /**
     * Get an item from DynamoDB.
     * @template K - Shape of the partition / sort key.
     * @template R - Expected unmarshalled item shape.
     * @returns The item, or `undefined` if not found.
     */
    async getItem<
        K extends Record<string, unknown> = Record<string, unknown>,
        R extends Record<string, unknown> = Record<string, unknown>,
    >(input: WithTypedKey<GetCommandInput, K>): Promise<R | undefined> {
        this.logger.info('Getting DynamoDB item', {
            input: redactInput(this.logger, input as GetCommandInput, GET_ITEM_SAFE_FIELDS),
        });
        const response = await this.client.send(new GetCommand(input as GetCommandInput));
        return response.Item as R | undefined;
    }

    /**
     * Put an item into DynamoDB. The caller's `Item` is typed as `T`, which
     * the document client marshalls automatically.
     * @template T - Type of the item being stored.
     */
    async putItem<T>(
        input: Omit<PutCommandInput, 'Item'> & { Item: T }
    ): Promise<PutCommandOutput> {
        this.logger.info('Putting DynamoDB item', {
            input: redactInput(this.logger, input as PutCommandInput, PUT_ITEM_SAFE_FIELDS),
        });
        return this.client.send(new PutCommand(input as PutCommandInput));
    }

    /**
     * Update an item in DynamoDB. The `Attributes` field on the response is
     * typed as `R` — the caller should choose `R` to match their
     * `ReturnValues` setting:
     * - `NONE` (default): no `Attributes` returned.
     * - `ALL_OLD` / `ALL_NEW`: full item.
     * - `UPDATED_OLD` / `UPDATED_NEW`: only updated attributes (partial).
     * @template K - Shape of the partition / sort key.
     * @template R - Expected shape of the returned `Attributes`.
     */
    async updateItem<
        K extends Record<string, unknown> = Record<string, unknown>,
        R extends Record<string, unknown> = Record<string, unknown>,
    >(
        input: WithTypedKey<UpdateCommandInput, K>
    ): Promise<Omit<UpdateCommandOutput, 'Attributes'> & { Attributes?: R }> {
        this.logger.info('Updating DynamoDB item', {
            input: redactInput(this.logger, input as UpdateCommandInput, UPDATE_ITEM_SAFE_FIELDS),
        });
        const response = await this.client.send(new UpdateCommand(input as UpdateCommandInput));
        return response as Omit<UpdateCommandOutput, 'Attributes'> & { Attributes?: R };
    }

    /**
     * Delete an item from DynamoDB. The `Attributes` field on the response is
     * typed as `R` — relevant when `ReturnValues: 'ALL_OLD'` is set.
     * @template K - Shape of the partition / sort key.
     * @template R - Expected shape of the returned `Attributes`.
     */
    async deleteItem<
        K extends Record<string, unknown> = Record<string, unknown>,
        R extends Record<string, unknown> = Record<string, unknown>,
    >(
        input: WithTypedKey<DeleteCommandInput, K>
    ): Promise<Omit<DeleteCommandOutput, 'Attributes'> & { Attributes?: R }> {
        this.logger.info('Deleting DynamoDB item', {
            input: redactInput(this.logger, input as DeleteCommandInput, DELETE_ITEM_SAFE_FIELDS),
        });
        const response = await this.client.send(new DeleteCommand(input as DeleteCommandInput));
        return response as Omit<DeleteCommandOutput, 'Attributes'> & { Attributes?: R };
    }

    /**
     * Execute a DynamoDB Query. The full `QueryCommandOutput` is returned with
     * `Items` typed as `T[]` so callers retain pagination metadata
     * (`LastEvaluatedKey`, `Count`, etc.).
     * @template T - Expected shape of each unmarshalled item.
     */
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
        input: QueryCommandInput
    ): Promise<Omit<QueryCommandOutput, 'Items'> & { Items?: T[] }> {
        this.logger.info('Querying DynamoDB', {
            input: redactInput(this.logger, input, QUERY_SAFE_FIELDS),
        });
        const response = await this.client.send(new QueryCommand(input));
        return response as Omit<QueryCommandOutput, 'Items'> & { Items?: T[] };
    }

    /**
     * Scan a DynamoDB table. The full `ScanCommandOutput` is returned with
     * `Items` typed as `T[]` so callers retain pagination metadata.
     *
     * Scan reads every item in the table, so cost and latency grow linearly
     * with table size; it is rarely the right tool in a runtime service.
     * Prefer, in order:
     *
     *   1. `query` with the table's partition key.
     *   2. `query` against a GSI or LSI whose key matches your access pattern.
     *   3. A sparse GSI populated only for the items you need to enumerate.
     *   4. A denormalised lookup item or table maintained on write.
     *
     * Legitimate scan use cases are mostly one-off admin work (export,
     * migration, audit). For those, prefer the AWS CLI or Console rather than
     * embedding a scan in a Lambda.
     *
     * @template T - Expected shape of each unmarshalled item.
     */
    async scan<T extends Record<string, unknown> = Record<string, unknown>>(
        input: ScanCommandInput
    ): Promise<Omit<ScanCommandOutput, 'Items'> & { Items?: T[] }> {
        this.logger.info('Scanning DynamoDB', {
            input: redactInput(this.logger, input, SCAN_SAFE_FIELDS),
        });
        const response = await this.client.send(new ScanCommand(input));
        return response as Omit<ScanCommandOutput, 'Items'> & { Items?: T[] };
    }

    /**
     * Batch-get items from one or more DynamoDB tables. DynamoDB caps
     * BatchGetItem at 100 keys per request, counted across all tables, so this
     * method auto-chunks the caller's keys and sends one request per chunk,
     * sequentially. Each table's options (`ProjectionExpression`,
     * `ConsistentRead`, …) are sent with every chunk that contains that table.
     * Empty input sends nothing and returns empty `Responses`.
     *
     * Each chunk retries its `UnprocessedKeys` with jittered exponential backoff,
     * up to 5 attempts (200ms base delay). `Responses` are merged per table,
     * and `ConsumedCapacity` concatenated, across attempts and chunks into the
     * single output returned.
     *
     * Note: this method is intentionally **not** generic. `BatchGet`'s
     * `Responses` field is a multi-table `Record<string, item[]>` whose item
     * shapes can differ per table — no single `T` can soundly describe it.
     * Callers should narrow the result type at the call site.
     *
     * @throws {@link BatchOperationError} once every chunk has been attempted, if
     * keys remain unprocessed after a chunk's final attempt. `results` holds one
     * output aggregated over all chunks: the merged `Responses` retrieved so far
     * and the `ConsumedCapacity` of every attempt, plus every still-pending key
     * under `UnprocessedKeys` (table options included, in the caller's order),
     * ready to pass as `RequestItems` to retry.
     * `failed` has one entry per pending key with `code: 'UnprocessedKeys'` and
     * an `id` of `<table>[<index>]`, the key's position in that table's `Keys`
     * as the caller passed it. That index does **not** point into `results`:
     * `results[0].UnprocessedKeys[<table>].Keys` holds only the pending keys, so
     * use the id against your own input and `results` to retry. If DynamoDB
     * reports a key that matches none sent, it is still retried and counted, and
     * its id is `<table>[?]`. The `failed` list never carries key values;
     * `results` does, as it is data the caller requested, so don't log the error
     * object itself (see {@link BatchOperationError}). Request-level SDK
     * exceptions propagate unchanged and immediately, so earlier chunks may
     * already have been read.
     */
    async batchGet(input: BatchGetCommandInput): Promise<BatchGetCommandOutput> {
        this.logger.info('Batch getting DynamoDB items', {
            input: redactInput(this.logger, input, summariseTables),
        });

        const tables = input.RequestItems ?? {};
        const outcomes: Array<ChunkOutcome<BatchGetCommandOutput, GetKey>> = [];
        for (const entries of chunk(flattenByTable(keysByTable(tables)), BATCH_GET_LIMIT)) {
            outcomes.push(await this.getChunk(input, entries));
        }

        const merged = mergeGetOutputs(outcomes.flatMap(({ outputs }) => outputs));
        const unprocessed = outcomes.flatMap(outcome => outcome.unprocessed);
        if (unprocessed.length === 0) return merged;
        return throwBatchFailure(
            this.logger,
            'DynamoDB batchGet',
            [{ ...merged, UnprocessedKeys: requestItemsFor(tables, unprocessed) }],
            unprocessedEntries(unprocessed, 'UnprocessedKeys', BATCH_GET_RETRY.maxAttempts)
        );
    }

    /**
     * One chunk of keys, with every table's options (`ProjectionExpression`,
     * `ConsistentRead`, …) carried onto it.
     */
    private async getChunk(
        input: BatchGetCommandInput,
        entries: Array<TableEntry<GetKey>>
    ): Promise<ChunkOutcome<BatchGetCommandOutput, GetKey>> {
        return this.sendWithRetry(entries, BATCH_GET_RETRY, async remaining => {
            const output = await this.client.send(
                new BatchGetCommand({
                    ...input,
                    RequestItems: requestItemsFor(input.RequestItems ?? {}, remaining),
                })
            );
            const unprocessed = claimUnprocessed(
                remaining,
                keysByTable(output.UnprocessedKeys ?? {})
            );
            return { output, unprocessed };
        });
    }

    /**
     * Batch-write items to DynamoDB. DynamoDB caps BatchWriteItem at 25 write
     * requests per call, counted across all tables, so this method auto-chunks
     * the caller's requests and sends one request per chunk, sequentially. Empty
     * input sends nothing.
     *
     * Each chunk retries its `UnprocessedItems` with jittered exponential
     * backoff, up to 5 attempts (200ms base delay). The returned output
     * concatenates `ConsumedCapacity` and `ItemCollectionMetrics` (per table)
     * across attempts and chunks; its `UnprocessedItems` has nothing pending.
     *
     * @throws {@link BatchOperationError} once every chunk has been attempted, if
     * items remain unprocessed after a chunk's final attempt. `results` holds one
     * output aggregated over all chunks, with the `ConsumedCapacity` and
     * `ItemCollectionMetrics` of every attempt. Its `UnprocessedItems` are every
     * write still to retry, in the caller's order, ready to pass as
     * `RequestItems`. `failed` has one entry per pending write with
     * `code: 'UnprocessedItems'` and an `id` of `<table>[<index>]`, the write's
     * position in that table's list as the caller passed it. That index does
     * **not** point into `results`: `results[0].UnprocessedItems[<table>]` holds
     * only the pending writes, so use the id against your own input and
     * `results` to retry. If DynamoDB reports a write that matches none sent, it
     * is still retried and counted, and its id is `<table>[?]`. The `failed`
     * list never carries item data; `results` does, as it is data the caller
     * supplied, so don't log the error object itself (see
     * {@link BatchOperationError}). Request-level SDK exceptions propagate
     * unchanged and immediately, so earlier chunks may already have been
     * written.
     */
    async batchWrite(input: BatchWriteCommandInput): Promise<BatchWriteCommandOutput> {
        this.logger.info('Batch writing DynamoDB items', {
            input: redactInput(this.logger, input, summariseTables),
        });
        const outcomes: Array<ChunkOutcome<BatchWriteCommandOutput, WriteRequest>> = [];
        for (const entries of chunk(flattenByTable(input.RequestItems ?? {}), BATCH_WRITE_LIMIT)) {
            outcomes.push(
                await this.sendWithRetry(entries, BATCH_WRITE_RETRY, async remaining => {
                    const output = await this.client.send(
                        new BatchWriteCommand({ ...input, RequestItems: groupByTable(remaining) })
                    );
                    const unprocessed = claimUnprocessed(remaining, output.UnprocessedItems ?? {});
                    return { output, unprocessed };
                })
            );
        }

        const merged = mergeWriteOutputs(outcomes.flatMap(({ outputs }) => outputs));
        const unprocessed = outcomes.flatMap(outcome => outcome.unprocessed);
        if (unprocessed.length === 0) return merged;
        return throwBatchFailure(
            this.logger,
            'DynamoDB batchWrite',
            [{ ...merged, UnprocessedItems: groupByTable(unprocessed) }],
            unprocessedEntries(unprocessed, 'UnprocessedItems', BATCH_WRITE_RETRY.maxAttempts)
        );
    }

    /**
     * Sends one chunk, resending whatever `attempt` reports as unprocessed with
     * jittered exponential backoff. After the final attempt the outcome is
     * returned with its unprocessed entries rather than thrown, so the caller can
     * still send the remaining chunks.
     */
    private async sendWithRetry<TOutput, TValue>(
        entries: Array<TableEntry<TValue>>,
        { maxAttempts, baseDelayMs }: RetryPolicy,
        attempt: (remaining: Array<TableEntry<TValue>>) => Promise<AttemptOutcome<TOutput, TValue>>
    ): Promise<ChunkOutcome<TOutput, TValue>> {
        const outputs: TOutput[] = [];
        let remaining = entries;
        for (let attemptNumber = 1; ; attemptNumber++) {
            const { output, unprocessed } = await attempt(remaining);
            outputs.push(output);
            if (unprocessed.length === 0 || attemptNumber === maxAttempts) {
                return { outputs, unprocessed };
            }
            this.logger.warn('Retrying unprocessed DynamoDB items', {
                attempt: attemptNumber,
                tables: [...new Set(unprocessed.map(({ table }) => table))],
            });
            await sleep(backoffDelay(attemptNumber - 1, baseDelayMs));
            remaining = unprocessed;
        }
    }

    /**
     * Paginate over Query results, yielding one unmarshalled item at a time.
     *
     * **`Limit` is a page size, not a total cap.** DynamoDB applies it per
     * request, and this method walks every page until `LastEvaluatedKey` is
     * exhausted — so `paginateItems({ Limit: 10 })` yields *every* matching
     * item, in pages of 10, not the first 10 items.
     *
     * To bound the number of items, `break` out of the loop. This is an
     * `AsyncGenerator`, so `break` calls its `return()`, which unwinds the
     * pagination and issues no further requests:
     *
     * ```ts
     * const firstTen: Item[] = [];
     * for await (const item of ddb.paginateItems<Item>(input)) {
     *     firstTen.push(item);
     *     if (firstTen.length === 10) break;
     * }
     * ```
     *
     * `Limit` remains the right knob for tuning per-request consumed capacity
     * and page memory — set it deliberately, just don't expect it to stop the
     * walk.
     *
     * @template T - Expected shape of each yielded item.
     */
    async *paginateItems<T extends Record<string, unknown> = Record<string, unknown>>(
        input: QueryCommandInput
    ): AsyncGenerator<T> {
        this.logger.info('Paginating DynamoDB query', {
            input: redactInput(this.logger, input, QUERY_SAFE_FIELDS),
        });
        const paginator = paginateQuery({ client: this.client }, input);
        for await (const page of paginator) {
            if (!page.Items) continue;
            for (const item of page.Items) yield item as T;
        }
    }

    /**
     * Paginate over Scan results, yielding one unmarshalled item at a time.
     *
     * **`Limit` is a page size, not a total cap** — see `paginateItems` for the
     * detail. `break` out of the loop to bound the number of items; `Limit`
     * stays the right knob for per-request consumed capacity and page memory.
     *
     * @template T - Expected shape of each yielded item.
     */
    async *paginateScan<T extends Record<string, unknown> = Record<string, unknown>>(
        input: ScanCommandInput
    ): AsyncGenerator<T> {
        this.logger.info('Paginating DynamoDB scan', {
            input: redactInput(this.logger, input, SCAN_SAFE_FIELDS),
        });
        const paginator = paginateScan({ client: this.client }, input);
        for await (const page of paginator) {
            if (!page.Items) continue;
            for (const item of page.Items) yield item as T;
        }
    }
}
