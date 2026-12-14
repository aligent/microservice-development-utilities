# @aligent/aws-wrappers

Opinionated AWS SDK wrappers with Powertools logging and X-Ray tracing baked in. Each `*Service` class instantiates and instruments its underlying SDK client by default and emits a structured `logger.info` line on every operation, so consumers get a consistent, observable starting point without rewriting the same boilerplate per service.

## Installation

```sh
npm install @aligent/aws-wrappers
```

The AWS SDK v3 clients and the Powertools logger are peer dependencies. The wrappers use your project's own copies, so a bundle carries one SDK, and a client or logger you pass to a constructor is the same type the wrapper expects. npm (7+) and pnpm install peers automatically; Yarn doesn't, so add them yourself:

```sh
yarn add @aligent/aws-wrappers @aws-lambda-powertools/logger @aws-sdk/client-api-gateway @aws-sdk/client-apigatewayv2 @aws-sdk/client-dynamodb @aws-sdk/client-eventbridge @aws-sdk/client-lambda @aws-sdk/client-s3 @aws-sdk/client-scheduler @aws-sdk/client-secrets-manager @aws-sdk/client-sesv2 @aws-sdk/client-sfn @aws-sdk/client-sns @aws-sdk/client-sqs @aws-sdk/client-ssm @aws-sdk/lib-dynamodb @aws-sdk/s3-request-presigner
```

Install every peer, including clients for services you don't use. The main entry imports all of them, so an unbundled import (a Vitest run, or `require` under CommonJS) fails to load if one is missing. A bundled Lambda still includes only the clients of the services it imports. See `peerDependencies` in `package.json` for the supported version ranges.

Requires **Node 20 or later**, the minimum the underlying `@aws-sdk/*` v3 clients support. The package is compiled to ES2022 and ships native `class` declarations, so older runtimes fail at import time with a syntax error rather than degrading gracefully.

Import services from the main entry (`@aligent/aws-wrappers`). Each service is published as its own side-effect-free module, so a bundled Lambda includes only the services it imports and their SDK clients.

## Conventions

Every wrapper takes the same optional constructor options:

```ts
new XService({ logger?, client? })
```

- `logger` — a Powertools `Logger`. Defaults to `new Logger()`, which picks up `POWERTOOLS_SERVICE_NAME` from the environment (recommended) and otherwise falls back to Powertools' own default.
- `client` — a pre-configured SDK client. When omitted, the wrapper instantiates the SDK client itself and wraps it with `captureAWSv3Client` for X-Ray tracing. When supplied, the wrapper passes it through unchanged — the caller is responsible for X-Ray instrumentation.

### Log redaction

Every wrapper emits one `logger.info` line per SDK call with a per-method safe-field allowlist (omitting payloads, secret material, and PII recipient identifiers). Set `POWERTOOLS_LOG_LEVEL` to either `DEBUG` or `TRACE` to unlock the full SDK input in those log lines — useful for local development and incident triage. Both levels unlock because Powertools orders `TRACE` as more verbose than `DEBUG`; every level from `INFO` upwards redacts. See `packages/aws-wrappers/CLAUDE.md` for the per-method allowlists currently in force.

### Batch semantics

Batch methods split your entries into chunks of the size the AWS API allows and send one request per chunk. AWS reports rejected entries inside an otherwise successful response, so a resolved request does not mean every entry was accepted. Currently covered: `SQSService.sendMessageBatch`, `SQSService.deleteMessageBatch`, `SNSService.publishBatch`, `SESService.sendBulkEmail`, `EventBridgeService.putEvents`, `S3Service.deleteObjects`, `S3Service.emptyBucket`, `DynamoDBService.batchGet`, `DynamoDBService.batchWrite` and, when `required` is set, `SSMService.getParameters`.

Every chunk is sent first. If any entry was rejected, the method then throws a single `BatchOperationError`. A call where nothing was rejected returns exactly what it did before.

```ts
import { BatchOperationError } from '@aligent/aws-wrappers';

try {
    await sqs.sendMessageBatch({ QueueUrl, Entries: entries });
} catch (error) {
    if (error instanceof BatchOperationError) {
        // error.results — the raw SDK output of every chunk, including what succeeded
        //                 (empty for SSM, per-page deleted keys for S3 emptyBucket,
        //                 a single output aggregated over every chunk for DynamoDB)
        // error.failed  — [{ id, code, message }] for every rejected entry
        const failedIds = new Set(error.failed.map(entry => entry.id));
        await retry(entries.filter(entry => failedIds.has(entry.Id)));
        return;
    }
    throw error;
}
```

- `failed` carries only the entry identifier, error code and message — never message bodies, attributes or any other payload. For S3 the identifier is the object key; for SSM it is the parameter path.
- `EventBridgeService.putEvents` and `SESService.sendBulkEmail` entries have no identifier of their own, so for those methods `id` is the entry's index in the `Entries` / `BulkEmailEntries` list you passed in, as a string.
- DynamoDB batch entries have no identifier either, and the key or item is caller data that must stay out of `failed`, so `id` is `<table>[<index>]`, the position within that table's list as you passed it, whichever chunk it travelled in (not a position in `results`) — see the DynamoDB section.
- The error has a stable `name` of `'BatchOperationError'`. If both the CJS and ESM builds of this package can be loaded in one process, check `error.name` instead of `instanceof`.
- A warning is logged with the failure count and error codes, and no payload, at every log level.
- **Don't log the error object itself.** `results` is an enumerable property, and the Powertools logger serialises every enumerable property of an error it is given, so `logger.error('…', error)` (or `{ error }`) writes `results` to the log. For the DynamoDB batch methods that holds your keys, items and the items you fetched. Log `error.name`, `error.message` and `error.failed` instead, and read `error.results` only to retry or recover.
- Request-level SDK exceptions (throttling, access denied, network errors) are **not** wrapped. They propagate unchanged and immediately, so earlier chunks may already have been sent and the caller cannot tell which. Treat those as "outcome unknown" and make the operation safe to repeat.

### X-Ray outside Lambda

X-Ray's middleware throws by default when no active segment exists, which is the case for CLI scripts and local development. Set the environment variable to silence the noise:

```sh
AWS_XRAY_CONTEXT_MISSING=IGNORE_ERROR
```

## S3

```ts
import { S3Service } from '@aligent/aws-wrappers';

const s3 = new S3Service();

await s3.putObject({ Bucket: 'my-bucket', Key: 'file.txt', Body: 'hello' });

await s3.putJsonObject({ Bucket: 'my-bucket', Key: 'data.json', Body: { foo: 'bar' } });
const data = await s3.getJsonObject<MyType>({ Bucket: 'my-bucket', Key: 'data.json' });

// getObject returns the raw GetObjectCommandOutput when you need metadata
// (LastModified, ContentLength, …) alongside the body.
const raw = await s3.getObject({ Bucket: 'my-bucket', Key: 'file.txt' });
const body = await s3.getObjectBody({ Bucket: 'my-bucket', Key: 'file.txt' });

const { LastModified } = await s3.headObject({ Bucket: 'my-bucket', Key: 'file.txt' });

const keys = await s3.listObjects('my-bucket', 'prefix/');

// Every object under a prefix as raw bytes — works for any content type.
const objects = await s3.getAllObjects('my-bucket', 'prefix/'); // { key: string; body: Uint8Array }[]
const csvText = new TextDecoder().decode(objects[0].body);

// Every object under a prefix, decoded as UTF-8 and parsed as JSON.
const items = await s3.getAllJsonObjects<MyType>('my-bucket', 'prefix/');
const fastItems = await s3.getAllJsonObjects<MyType>('my-bucket', 'prefix/', { concurrency: 25 }); // default 10

await s3.copyObject({ Bucket: 'dest', Key: 'dest-key', CopySource: 'src/src-key' });

// Presigned URLs for direct browser-side download / upload.
// expiresIn defaults to 3600 seconds.
const downloadUrl = await s3.getPresignedUrl({
    Bucket: 'my-bucket',
    Key: 'file.txt',
    action: 'get',
});
const uploadUrl = await s3.getPresignedUrl({
    Bucket: 'my-bucket',
    Key: 'file.txt',
    action: 'put',
    expiresIn: 600,
});

await s3.deleteObject({ Bucket: 'my-bucket', Key: 'file.txt' });
await s3.deleteObjects('my-bucket', ['key1', 'key2']); // auto-chunked to 1000 keys per request
await s3.emptyBucket('my-bucket');                     // unversioned buckets only — see below
```

`getJsonObject` and `getAllJsonObjects` throw when an object body is not valid JSON. The error names the object (`s3://bucket/key`) and deliberately carries none of its content, unlike the native `SyntaxError`, which quotes a snippet of the input.

`getAllObjects` and `getAllJsonObjects` fetch up to `concurrency` objects at a time (default 10; a positive integer, otherwise they throw a `RangeError` before making any request), one batch after another within each listed page. The first failed request or invalid JSON body rejects the call. Results keep listing order — page order, then key order — regardless of which download finishes first. Higher concurrency means more simultaneous connections and open response bodies, so raise it with care in memory-constrained Lambdas.

`getAllObjects` does not decode anything, so it is safe for images, archives, CSV and JSON alike. Zero-byte objects, including the `prefix/` folder-marker keys some tools create, are returned with an empty `body`; filter on `body.length` if you do not want them. A response with no body at all is treated the same way. `getAllJsonObjects` instead skips objects with an empty body, and keeps one whose body is the JSON literal `null`.

Both methods hold every object in memory until the call returns, which matters most for large binaries, so use them for prefixes that fit comfortably in memory. A streaming variant is a possible follow-up.

`deleteObjects` and `emptyBucket` throw a `BatchOperationError` when S3 reports that it could not delete one or more keys — see "Batch semantics". `failed[].id` is the object key.

`emptyBucket` returns only the keys that were actually deleted. A page with failures does not stop the run: every page is attempted, then one aggregated `BatchOperationError` is thrown. Its `results` hold one `{ deletedKeys }` per page, so the caller can tell which keys were deleted and which failed:

```ts
try {
    const deleted = await s3.emptyBucket('my-bucket');
} catch (error) {
    if (error instanceof BatchOperationError) {
        const deleted = error.results.flatMap(page => page.deletedKeys);
        const stuck = error.failed.map(entry => entry.id); // [{ id: key, code, message }]
    }
    throw error;
}
```

Input shapes are intentionally tight (`Bucket`, `Key`, `Body` and similar). Callers needing SDK-specific options like server-side encryption or tagging should use `S3Client` directly.

`emptyBucket` streams the listing page-by-page and delegates each page to `deleteObjects`, so only one page of SDK responses is held at a time; the list of deleted keys it returns is the one thing that grows with the bucket. It empties **unversioned buckets only**: it paginates `ListObjectsV2`, which reports current object versions and never noncurrent versions or delete markers. Against a versioned bucket the call succeeds and the bucket then *looks* empty to `ListObjectsV2` — but the deletes only added delete markers, so every object version is still stored. You will still be billed for that storage, and `DeleteBucket` will fail with `BucketNotEmpty`. Emptying a versioned bucket needs `ListObjectVersions` plus per-version deletes — use `S3Client` directly.

## DynamoDB

```ts
import { DynamoDBService } from '@aligent/aws-wrappers';

const ddb = new DynamoDBService();

// Backed by DynamoDBDocumentClient — items are plain TS objects in both directions.
await ddb.putItem({ TableName: 'my-table', Item: { pk: 'abc', value: 42 } });

// Key-bearing methods take two generics: <K, R> for the key shape and the
// return / Attributes shape. Both default to Record<string, unknown> so callers
// can omit one or both when they don't care.
type MyKey = { pk: string };
type MyItem = { pk: string; value: number };

const item = await ddb.getItem<MyKey, MyItem>({
    TableName: 'my-table',
    Key: { pk: 'abc' },
});

const { Items } = await ddb.query<MyItem>({
    TableName: 'my-table',
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': 'abc' },
});

// scan returns the same shape as query — full output with Items typed as T[].
const { Items: all } = await ddb.scan<{ pk: string }>({ TableName: 'my-table' });

// updateItem / deleteItem mirror getItem's <K, R> generics.
const { Attributes } = await ddb.updateItem<MyKey, { value: number }>({
    TableName: 'my-table',
    Key: { pk: 'abc' },
    UpdateExpression: 'SET #v = :v',
    ExpressionAttributeNames: { '#v': 'value' },
    ExpressionAttributeValues: { ':v': 99 },
    ReturnValues: 'ALL_NEW',
});

await ddb.deleteItem({ TableName: 'my-table', Key: { pk: 'abc' } });

// batchWrite / batchGet auto-chunk at DynamoDB's 25 writes / 100 keys per call
// (counted across all tables), so you can pass any number. Each chunk retries
// its unprocessed entries with jittered exponential backoff (5 attempts, 200ms
// base); if any remain after every chunk has been tried, a BatchOperationError
// is thrown — see below.
await ddb.batchWrite({
    RequestItems: {
        'my-table': [{ PutRequest: { Item: { pk: 'abc' } } }],
    },
});

// paginateItems / paginateScan yield each item — use for potentially unbounded result sets.
for await (const item of ddb.paginateItems<{ pk: string }>({
    TableName: 'my-table',
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': 'abc' },
})) {
    console.log(item.pk);
}

for await (const item of ddb.paginateScan<{ pk: string }>({ TableName: 'my-table' })) {
    console.log(item.pk);
}

// `Limit` is a PAGE SIZE, not a total cap — this walks the whole result set
// in pages of 10, it does not stop after 10 items. `break` to bound the read.
const firstTen: Array<{ pk: string }> = [];
for await (const item of ddb.paginateItems<{ pk: string }>({
    TableName: 'my-table',
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': 'abc' },
    Limit: 10,
})) {
    firstTen.push(item);
    if (firstTen.length === 10) break; // stops immediately — no further requests
}
```

`Limit` on `paginateItems` / `paginateScan` is applied by DynamoDB per request, and both methods walk every page until `LastEvaluatedKey` is exhausted. Passing `Limit: 10` therefore yields *every* matching item in pages of 10, not the first 10. Because both return an `AsyncGenerator`, `break` calls its `return()`, which unwinds the pagination and issues no further requests — that is how you bound the number of items. `Limit` is still the right knob for tuning per-request consumed capacity and page memory; it just doesn't stop the walk.

`batchGet` is **not** generic — its `Responses` field is a multi-table record whose item shapes can differ per table, so no single generic can soundly describe it. Callers should narrow the result type at the call site. Both methods split your entries into chunks of at most 25 writes (`batchWrite`) or 100 keys (`batchGet`), counted across all tables, and send them one chunk at a time. Each chunk retries its non-empty `UnprocessedItems` / `UnprocessedKeys` with jittered exponential backoff (5 attempts, 200ms base). `batchGet` sends each table's options (`ProjectionExpression`, `ConsistentRead`, …) with every chunk containing that table, and returns one output with `Responses` merged per table across attempts and chunks. `batchWrite` returns one output with `ConsumedCapacity` and `ItemCollectionMetrics` gathered across chunks. Input that fits one chunk behaves exactly as before; empty input sends nothing and returns an empty output.

When items or keys are still unprocessed after a chunk's final attempt, the remaining chunks are still sent, and then `batchGet` and `batchWrite` throw one `BatchOperationError` (see "Batch semantics") rather than a plain `Error`, so a caller that caught `Error` and matched the old `batchGet failed after 5 attempts` message must match on the error `name` instead. Nothing is lost: `error.results` holds one output aggregated over every chunk, and its `UnprocessedKeys` / `UnprocessedItems` are exactly what is left to retry across all of them. For `batchGet` that output also carries the `Responses` merged across every attempt and chunk, so the items already retrieved are still available:

```ts
try {
    return await ddb.batchGet({ RequestItems: { 'my-table': { Keys: keys } } });
} catch (error) {
    if (error instanceof BatchOperationError) {
        const [partial] = error.results; // { Responses, UnprocessedKeys, ... }
        // retry partial.UnprocessedKeys later, keep partial.Responses
    }
    throw error;
}
```

`failed` has one entry per pending key or item, with `code` `UnprocessedKeys` or `UnprocessedItems`. Because the key or item is your data and must stay out of the error message and logs, `failed[].id` is `<table>[<index>]`, the position of the key or write within that table's list as you passed it, whichever chunk it travelled in. Use it to find the failed entries in your own input. **Do not use it to index into `results`**: `results[0].UnprocessedKeys[table].Keys` and `results[0].UnprocessedItems[table]` hold only the entries still pending, so their positions differ from the ids whenever anything else was processed. Those pending entries are in your order and ready to pass back as `RequestItems`, so retry from `results` and use the ids to find which of your inputs failed. In the rare case that DynamoDB reports an entry that matches nothing you sent, it is still retried and counted, and its id is `<table>[?]`; it is present in `results`. `results` does carry that data, as it is what you asked for or sent, so don't log `results` or the error object itself: the Powertools logger serialises an error's enumerable properties, `results` included (see [Batch semantics](#batch-semantics)).

## Secrets Manager

```ts
import { SecretsManagerService } from '@aligent/aws-wrappers';

const secrets = new SecretsManagerService();

const raw = await secrets.getSecret('my-secret-name');
const config = await secrets.getJsonSecret<MySecretShape>('my-secret-name');
```

`getSecret` throws when the response has no `SecretString` (e.g. a binary-only secret). `getJsonSecret` additionally throws if the secret value is not valid JSON; that error names the secret and deliberately carries none of its value, unlike the native `SyntaxError`, which quotes a snippet of the input.

`getJsonSecret<T>(secretId)` casts the parsed value to `T` without checking it. Pass a type guard as the second argument to verify the shape at runtime. The guard receives the parsed value, and the result is typed as the guarded shape. When it returns `false` the call throws `Secret '<id>' failed validation`, which names the secret and never includes any of its value. An error thrown by the guard itself propagates unchanged, so keep the value out of its message. A guard can wrap any schema library without this package depending on it:

```ts
interface Credentials {
    user: string;
    password: string;
}

const isCredentials = (value: unknown): value is Credentials =>
    typeof value === 'object' &&
    value !== null &&
    'user' in value &&
    typeof value.user === 'string' &&
    'password' in value &&
    typeof value.password === 'string';

const creds = await secrets.getJsonSecret('my-secret-name', isCredentials);

// With a schema library such as zod
const fromSchema = await secrets.getJsonSecret(
    'my-secret-name',
    (v): v is Credentials => credentialsSchema.safeParse(v).success
);
```

`VersionId` / `VersionStage` aren't exposed — use `SecretsManagerClient` directly if you need version pinning.

```ts
// Write operations. Prefer IaC (CDK / Terraform) for secret lifecycle;
// reserve these for rotation flows or dynamically-issued credentials.
await secrets.createSecret({ Name: 'my-secret', SecretString: 'shh' });
await secrets.updateSecret({ SecretId: 'my-secret', Description: 'updated' });
await secrets.putSecretValue({ SecretId: 'my-secret', SecretString: 'new-shh' });
await secrets.deleteSecret({ SecretId: 'my-secret', RecoveryWindowInDays: 7 });
```

## Step Functions

```ts
import { StepFunctionsService } from '@aligent/aws-wrappers';

const sfn = new StepFunctionsService();

// Auto-paginated — returns every execution across all pages.
const executions = await sfn.listExecutions({
    stateMachineArn: 'arn:aws:states:us-east-1:0:stateMachine:my-sfn',
    statusFilter: 'RUNNING',
});

// Cheap overlap guard — a single request, no pagination.
const isRunning = await sfn.hasRunningExecution('arn:aws:states:us-east-1:0:stateMachine:my-sfn');

// Inside the state machine, exclude your own execution so it doesn't count
// itself. Pass the ARN in from the state machine (`$$.Execution.Id`).
const isAnotherRunning = await sfn.hasRunningExecution(
    'arn:aws:states:us-east-1:0:stateMachine:my-sfn',
    { excluding: event.executionArn }
);

const { executionArn } = await sfn.startExecution({
    stateMachineArn: 'arn:aws:states:us-east-1:0:stateMachine:my-sfn',
    input: JSON.stringify({ foo: 'bar' }),
});

const description = await sfn.describeExecution({ executionArn });

await sfn.stopExecution({ executionArn });
```

## EventBridge Scheduler

```ts
import { SchedulerService } from '@aligent/aws-wrappers';

const scheduler = new SchedulerService();

// FlexibleTimeWindow is required — pass { Mode: 'OFF' } for a fixed-time
// schedule. The wrapper bakes in no default.
await scheduler.createSchedule({
    Name: 'nightly-sync',
    GroupName: 'default',
    ScheduleExpression: 'rate(1 day)',
    FlexibleTimeWindow: { Mode: 'OFF' },
    Target: {
        Arn: 'arn:aws:lambda:us-east-1:0:function:my-fn',
        RoleArn: 'arn:aws:iam::0:role/scheduler-invoke',
        Input: JSON.stringify({ job: 'sync' }),
    },
});

const schedule = await scheduler.getSchedule({ Name: 'nightly-sync' });

// UpdateSchedule is a FULL REPLACEMENT, not a patch. Any omitted field is
// reset to its default, so resend the complete configuration and override
// only what changes. GetSchedule types every field as optional, so the
// required fields (Name, ScheduleExpression, FlexibleTimeWindow, Target) must
// be re-asserted after the spread.
await scheduler.updateSchedule({
    ...schedule,
    Name: 'nightly-sync',
    ScheduleExpression: 'rate(12 hours)', // the change
    FlexibleTimeWindow: schedule.FlexibleTimeWindow ?? { Mode: 'OFF' },
    Target: schedule.Target ?? {
        Arn: 'arn:aws:lambda:us-east-1:0:function:my-fn',
        RoleArn: 'arn:aws:iam::0:role/scheduler-invoke',
    },
});

// Auto-paginated — returns every summary across all pages.
const schedules = await scheduler.listSchedules({ GroupName: 'default' });

await scheduler.deleteSchedule({ Name: 'nightly-sync' });
```

`Target.Input` is the payload handed to the target and is omitted from INFO logs (it routinely carries PII). See [Log redaction](#log-redaction) for how to unlock it.

```ts
// Schedule groups. Groups have no update operation — only create, get,
// delete, and list. Deleting a group deletes every schedule it contains.
await scheduler.createScheduleGroup({ Name: 'integrations' });
const group = await scheduler.getScheduleGroup({ Name: 'integrations' });
const groups = await scheduler.listScheduleGroups();
await scheduler.deleteScheduleGroup({ Name: 'integrations' });
```

## EventBridge

Publishes events to an event bus. `putEvents` takes the SDK input unchanged — `Detail` stays a JSON string you serialise yourself.

```ts
import { BatchOperationError, EventBridgeService } from '@aligent/aws-wrappers';

const eventBridge = new EventBridgeService();

// Auto-chunks Entries to the EventBridge-enforced 10-entry limit and throws a
// BatchOperationError if EventBridge rejects any entry — see "Batch semantics".
// Chunking is by count only: a chunk over the 256 KB request limit fails at the
// SDK as a request-level error.
try {
    await eventBridge.putEvents({
        Entries: orders.map(order => ({
            Source: 'orders.service',
            DetailType: 'OrderCreated',
            Detail: JSON.stringify(order),
        })),
    });
} catch (error) {
    if (error instanceof BatchOperationError) {
        // failed[].id is the index in the Entries list you passed in, as a string.
        const failedIndexes = new Set(error.failed.map(entry => Number(entry.id)));
        await retry(orders.filter((_, index) => failedIndexes.has(index)));
        return;
    }
    throw error;
}
```

The wrapper does not retry. At INFO the log line shows only the endpoint id and the entry count, because `Detail` and `Resources` carry payloads.

## Lambda

Invokes another Lambda function. `invoke` takes the SDK input unchanged and returns the SDK output unchanged — `Payload` stays a `Uint8Array` you serialise and decode yourself. Choose sync, async or dry-run with `InvocationType`; omitting it means a synchronous call.

```ts
import { LambdaFunctionError, LambdaService } from '@aligent/aws-wrappers';

const lambda = new LambdaService();

// Lambda answers HTTP 200 even when the invoked function threw, flagging it with
// FunctionError on the response. invoke() turns that marker into a thrown
// LambdaFunctionError so a failed invocation can't be mistaken for a success.
try {
    const { Payload } = await lambda.invoke({
        FunctionName: 'pricing-service',
        Payload: new TextEncoder().encode(JSON.stringify({ sku: 'ABC-123' })),
    });
    const price = JSON.parse(Payload?.transformToString() ?? 'null');
} catch (error) {
    if (error instanceof LambdaFunctionError) {
        // functionError is 'Handled' or 'Unhandled'; errorType and errorMessage are
        // parsed from the function's error payload, or undefined if it isn't the usual shape.
        console.error(error.functionName, error.functionError, error.errorType, error.errorMessage);
    }
    throw error;
}

// Fire-and-forget: the response only confirms the request was accepted.
await lambda.invoke({
    FunctionName: 'audit-writer',
    InvocationType: 'Event',
    Payload: new TextEncoder().encode(JSON.stringify(auditRecord)),
});
```

- `LambdaFunctionError` carries the function name, the SDK's function error value, and the error type and message parsed from the payload. It deliberately excludes the raw SDK output and the stack trace, because either can contain your payload or PII. A warning with only the function name and function error value is logged.
- The error has a stable `name` of `'LambdaFunctionError'`. If both the CJS and ESM builds of this package can be loaded in one process, check `error.name` instead of `instanceof`.
- The function error marker only appears on synchronous responses, so async (`Event`) and `DryRun` calls return without throwing. **Failures of asynchronous invocations are not observable by the wrapper** — configure a dead-letter queue or destination on the invoked function.
- Request-level SDK exceptions (throttling, access denied, network errors) are not wrapped and propagate unchanged.
- At INFO the log line shows only the function name, invocation type, qualifier, log type and tenant id. `Payload` and `ClientContext` are omitted, and responses are never logged.

## SSM Parameter Store

```ts
import { SSMService } from '@aligent/aws-wrappers';

const ssm = new SSMService();

const apiKey = await ssm.getParameter('/myapp/api-key');

// Supply an alias-to-path map — the result is keyed by the aliases so the
// SSM path is only mentioned at the call site. Auto-chunks past 10 aliases
// (the SDK's per-request cap on GetParameters). A value may also be a
// parameter ARN or a `name:version` / `name:label` selector.
const { host, port } = await ssm.getParameters({
    host: '/myapp/host',
    port: '/myapp/port',
});

// Auto-paginated, returns full Parameter[] (includes Version, LastModifiedDate).
// Recursive defaults to true.
const params = await ssm.getParametersByPath('/myapp/');
const shallow = await ssm.getParametersByPath('/myapp/', { recursive: false });
```

`getParameter` throws when the parameter does not exist, but `getParameters` returns `undefined` for a missing one, so a typo'd path only surfaces later as an undefined value. Pass `required: true` to make `getParameters` fail fast instead. Every chunk is still sent, then a single `BatchOperationError` is thrown (see "Batch semantics") naming every missing parameter: `failed[].id` is the path, `failed[].code` is `ParameterNotFound` and `failed[].message` names the alias. `results` is empty, since there is nothing useful in the SDK output of a failed lookup.

```ts
const { host, port } = await ssm.getParameters(
    { host: '/myapp/host', port: '/myapp/port' },
    { required: true }
);
```

All read operations enable `WithDecryption` automatically — there's no opt-out. Callers needing plaintext should use `SSMClient` directly.

```ts
// Write operations. Prefer IaC (CDK / Terraform) for parameter lifecycle;
// reserve these for values that genuinely mutate at runtime.
await ssm.putParameter({
    Name: '/myapp/feature-flag',
    Value: 'enabled',
    Type: 'String',
    Overwrite: true,
});

await ssm.deleteParameter('/myapp/feature-flag');
```

## SQS

```ts
import { SQSService } from '@aligent/aws-wrappers';

const sqs = new SQSService();

await sqs.sendMessage({ QueueUrl, MessageBody: 'hello' });

// Returns Message[] — empty array when nothing's available.
const messages = await sqs.receiveMessages({ QueueUrl, WaitTimeSeconds: 20 });

for (const message of messages) {
    if (message.ReceiptHandle) {
        await sqs.deleteMessage({ QueueUrl, ReceiptHandle: message.ReceiptHandle });
    }
}

// Batch methods auto-chunk Entries to the SQS-enforced 10-entry limit and throw
// a BatchOperationError if SQS rejects any entry — see "Batch semantics".
await sqs.sendMessageBatch({ QueueUrl, Entries: bigEntryList });
await sqs.deleteMessageBatch({ QueueUrl, Entries: receiptEntries });
```

`receiveMessages` does **not** auto-delete — visibility-timeout semantics are the caller's responsibility.

```ts
// Opt-in truncation for oversized payloads. Defaults to off (SDK throws on
// oversize). Useful for fire-and-forget flows where dropped detail beats a
// thrown error.
const sqs = new SQSService({ truncate: true });            // per-instance default
await sqs.sendMessage({ QueueUrl, MessageBody: huge });
await sqs.sendMessage({ QueueUrl, MessageBody: huge }, { truncate: false }); // per-call override
```

With truncation on, a `MessageBody` above 1 MiB (the SQS maximum) is cut at a UTF-8 codepoint boundary and a warning is logged. A queue can be configured with a lower `MaximumMessageSize`, but the wrapper does not know a queue's setting, so lowering it does not lower this cut-off. Message attributes count toward the SQS limit as well and are never truncated, so a body cut to 1 MiB that also carries attributes can still be rejected. Truncating a structured body such as JSON can leave it invalid, so only enable it where the consumer tolerates that.

## SNS

```ts
import { SNSService } from '@aligent/aws-wrappers';

const sns = new SNSService();

await sns.publish({ TopicArn, Message: 'hello' });

// publishBatch auto-chunks PublishBatchRequestEntries to the SNS-enforced 10-entry limit
// and throws a BatchOperationError if SNS rejects any entry — see "Batch semantics".
await sns.publishBatch({ TopicArn, PublishBatchRequestEntries: bigEntryList });

// Opt-in truncation — same shape as SQS. Truncates Message (256 KiB byte-safe)
// and Subject (99 chars codepoint-safe) when enabled.
const truncSns = new SNSService({ truncate: true });
await truncSns.publish({ TopicArn, Message: huge, Subject: long });
await truncSns.publish({ TopicArn, Message: huge }, { truncate: false });
```

With truncation on, a `Message` above 256 KiB is cut at a UTF-8 codepoint boundary and a `Subject` above 99 characters is cut to 99 (SNS requires fewer than 100), each with a warning. 256 KiB is the default `MaximumMessageSize` of a topic. A topic can be raised to 1 MiB, but the wrapper does not know a topic's setting, so raising it does not raise this cut-off. Message attributes count toward the topic limit as well and are never truncated, so a message cut to 256 KiB that also carries attributes can still be rejected. Truncating a structured `Message` such as JSON can leave it invalid, so only enable it where the subscribers tolerate that.

## SES

Wraps the SES v2 API (`@aws-sdk/client-sesv2`), not the legacy v1 API. Inputs and outputs are the SDK's own types, and no defaults are baked in: `FromEmailAddress`, `ConfigurationSetName` and the rest come from you on every call. Template, identity and suppression-list management is not wrapped — use the SDK client directly or infrastructure as code.

```ts
import { SESService } from '@aligent/aws-wrappers';

const ses = new SESService();

// Simple, Raw or Template content — pass whichever `Content` shape SES accepts.
const { MessageId } = await ses.sendEmail({
    FromEmailAddress: 'orders@example.com',
    Destination: { ToAddresses: [customerEmail] },
    Content: {
        Template: {
            TemplateName: 'order-confirmation',
            TemplateData: JSON.stringify({ orderNumber }),
        },
    },
});

// sendBulkEmail auto-chunks BulkEmailEntries to the SES-enforced 50-entry limit and
// throws a BatchOperationError if SES rejects any entry — see "Batch semantics".
await ses.sendBulkEmail({
    FromEmailAddress: 'orders@example.com',
    DefaultContent: { Template: { TemplateName: 'order-confirmation', TemplateData: '{}' } },
    BulkEmailEntries: customers.map(({ email, data }) => ({
        Destination: { ToAddresses: [email] },
        ReplacementEmailContent: {
            ReplacementTemplate: { ReplacementTemplateData: JSON.stringify(data) },
        },
    })),
});
```

- SES answers HTTP 200 for a bulk send even when individual entries fail, so `sendBulkEmail` checks every entry's `Status` after all chunks are sent. Anything other than `SUCCESS` (including an entry SES returned no result for) ends up in `BatchOperationError.failed`, with `id` set to the entry's index in `BulkEmailEntries`, `code` set to the SES status and `message` set to the SES error text. `error.results` holds each chunk's output, so you can retry just the failed indexes.
- Sending is not idempotent: retrying the whole `sendBulkEmail` call after a `BatchOperationError` re-sends the entries that already succeeded.
- `sendEmail` is a pure pass-through. SDK exceptions such as `MessageRejected` or `SendingPausedException` propagate unchanged, and so do request-level failures from `sendBulkEmail`.
- At INFO the log line shows only routing metadata (`FromEmailAddressIdentityArn`, `ConfigurationSetName`, tags, `EndpointId`, `TenantName`), the template name, and a recipient or entry count. Sender, recipient and reply-to addresses, subjects, bodies and template data are omitted.
- There is no `truncate` option: a silently truncated email is worse than the SDK rejecting an oversized one.

## API Gateway

Read-only lookups against the control plane. `APIGatewayService` wraps REST APIs (v1); `APIGatewayV2Service` wraps HTTP and WebSocket APIs (v2). List methods are auto-paginated and return flat arrays.

```ts
import { APIGatewayService, APIGatewayV2Service } from '@aligent/aws-wrappers';

const apiGateway = new APIGatewayService();

const restApis = await apiGateway.getRestApis();
// REST APIs expose their routes as resources; embed methods to see the verbs.
const resources = await apiGateway.getResources({ restApiId, embed: ['methods'] });

// API key values are always returned (includeValue(s) is baked in, no opt-out).
const keys = await apiGateway.getApiKeys({ nameQuery: 'partner' });
const key = await apiGateway.getApiKey({ apiKey: keyId }); // throws NotFoundException if missing

const apiGatewayV2 = new APIGatewayV2Service();

const apis = await apiGatewayV2.getApis();
const routes = await apiGatewayV2.getRoutes({ ApiId });
const route = await apiGatewayV2.getRoute({ ApiId, RouteId }); // throws NotFoundException if missing
```

API key values only ever appear in method output, which the wrappers never log.

## Testing

When you unit-test code that takes a wrapper as a dependency, you usually want to assert that *your* code called the right method with the right arguments — not to exercise the wrapper's chunking, pagination or JSON round-tripping, which this package already covers with its own tests against a mocked SDK client.

`createMockService` builds a stand-in for a service class from an object of method overrides. It ships from the `@aligent/aws-wrappers/testing` subpath — it is deliberately not exported from the package root, so test scaffolding can never be reached from the module your Lambda bundles.

```ts
// report-handler.ts
import type { S3Service } from '@aligent/aws-wrappers';

export async function reportHandler({ s3 }: { s3: S3Service }) {
    const report = await s3.getJsonObject<{ total: number }>({
        Bucket: 'reports',
        Key: 'daily.json',
    });

    return { statusCode: 200, body: `Total: ${report?.total ?? 0}` };
}
```

```ts
// report-handler.test.ts
import { S3Service } from '@aligent/aws-wrappers';
import { createMockService } from '@aligent/aws-wrappers/testing';
import { expect, it, vi } from 'vitest';
import { reportHandler } from './report-handler.js';

it('reads the daily report from S3', async () => {
    const getJsonObject = vi.fn().mockResolvedValue({ total: 42 });
    const s3 = createMockService(S3Service, { getJsonObject });

    const result = await reportHandler({ s3 });

    expect(getJsonObject).toHaveBeenCalledWith({ Bucket: 'reports', Key: 'daily.json' });
    expect(result.body).toBe('Total: 42');
});
```

- **No cast at the call site.** The returned value is accepted wherever the real class is expected.
- **Override keys are type-checked** against the class's public surface, so a misspelled key is a compile error rather than a green test that exercised nothing. For a non-generic method you can type the spy — `vi.fn<SQSService['sendMessage']>()` — to have its shape checked against the real method too.
- **Only mock what the code under test calls.** Accessing any other method of the class throws `S3Service.headObject was accessed but not mocked`, naming both the service and the method, instead of failing later as `is not a function`.
- **Bring your own spies.** The helper imports no test framework — `vi.fn()`, `jest.fn()` or a hand-rolled closure all work, and overridden keys keep your spy's type, so `s3.getJsonObject.mock.calls` typechecks through the returned object.

### Overriding a generic method

Several methods are generic in their return type — `S3Service.getJsonObject` / `putJsonObject` / `getAllJsonObjects`, `DynamoDBService.putItem` / `query` / `scan`, `SecretsManagerService.getJsonSecret` and `SSMService.getParameters`. An override has to satisfy the generic signature, so a plain non-generic function is rejected:

```ts
// Error: '{ total: number }' is not assignable to 'T'
const getJsonObject = async () => ({ total: 42 });
```

An untyped `vi.fn()` is the easy path and is what the example above uses — `Mock`'s call signature is loose enough to satisfy the constraint. Otherwise make the override generic:

```ts
const getJsonObject = async <T>() => ({ total: 42 }) as T;
```

Note that the typed-spy form does **not** work here: `vi.fn<S3Service['getJsonObject']>()` produces a `Mock` that erases the type parameter and is no longer assignable to the generic signature. Reach for a typed spy on non-generic methods only.

The helper is generic over any class, so it works for all wrappers and for your own service classes too.

## Build / test

```sh
yarn build       # affected only
yarn test
yarn lint
```
