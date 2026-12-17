# CLAUDE.md — @aligent/aws-wrappers

Guidance for Claude Code when working in this package. Read alongside the repo-root `CLAUDE.md`.

## Purpose

Each `*Service` class wraps a single AWS SDK client. The wrapper bundles:

- a Powertools `Logger` (one `logger.info` line at the start of every public method),
- X-Ray tracing via `xray.captureAWSv3Client`,
- ergonomic helpers that smooth over recurring SDK quirks (auto-pagination, auto-chunking, JSON helpers, retry-on-`UnprocessedItems`, etc.).

Callers who need raw SDK access drop down to the SDK client directly — the wrappers do not try to be a full SDK replacement.

## Layout

```
packages/aws-wrappers/src/
├── <service>/
│   ├── <service>.ts        # the *Service class
│   └── <service>.test.ts   # co-located tests
├── testing/                # test-only helpers, published as the `./testing` subpath
├── util/                   # internal helpers; only `BatchOperationError` (and its `BatchFailedEntry` type) and `LambdaFunctionError` are public
└── index.ts                # named exports of every *Service class, `BatchOperationError` and `LambdaFunctionError`
```

One folder per service, lowercase. `testing/` is the one non-service folder: it backs the `./testing` subpath export and is deliberately **not** re-exported from `index.ts` — see "The `createMockService` helper" below. No barrel files inside service folders — `index.ts` imports the class directly from `<service>/<service>.js` (note the explicit `.js` extension — see "Build layout" below).

## Build layout

The package is **dual-published** as both CommonJS and ES modules via `@nx/rollup`. `rollup.config.mjs` invokes `withNx` twice — once per format — and emits two parallel trees under `dist/`:

```
dist/
├── cjs/                # CommonJS build (format: 'cjs', entryFileNames: '[name].cjs')
│   ├── index.cjs       # main entry: re-exports from the per-module files below
│   ├── testing.cjs     # `./testing` subpath entry
│   ├── <service>/<service>.cjs
│   ├── util/*.cjs
│   └── src/            # per-module .d.ts tree
├── esm/                # ES modules build (format: 'esm', entryFileNames: '[name].mjs')
│   ├── index.mjs
│   ├── testing.mjs
│   ├── <service>/<service>.mjs
│   ├── util/*.mjs
│   └── src/
├── package.json        # publishable manifest, `exports` map routes consumers
├── README.md
└── docs/
```

### Tree shaking

Both builds set `preserveModules` (with `preserveModulesRoot: 'src'`), so every source file is its own output module, and `package.json` declares `"sideEffects": false`. Together they let a consumer's bundler drop every service the handler doesn't import, along with its SDK client. Neither works alone:

- A single bundled `index.mjs` is one module, so the flag has nothing to skip. Unused classes inside it are dropped, but their SDK imports stay wherever the SDK package doesn't declare itself side-effect free. `@aws-sdk/lib-dynamodb` doesn't, so a single-file build makes every bundled Lambda carry the DynamoDB client (about 110 KiB minified), whichever service it uses.
- Per-module output without the flag leaves the bundler assuming each module has side effects, so it keeps all of them.

The flag is only true while no module does work at import time: keep source modules to declarations (no top-level calls, no module-level `new`). A bundler trusting the flag drops such code silently, so consumers' Lambdas would skip it with no error.

`src/tree-shaking.test.ts` bundles two handlers from source:

- **An SSM-only handler, trusting the flag** as a consumer's bundler does. It fails if any other service's SDK client comes along, which catches a removed flag or a cross-service import. It cannot see import-time code, because the flag tells the bundler to drop it.
- **A handler that imports both entries (`index.ts`, `testing/testing.ts`) and uses nothing, ignoring the flag** with dependencies treated as pure, so the bundler analyses each module itself. Since nothing is used, it fails if any package module still renders code, which catches import-time code anywhere in `src/` that would make the flag a lie. Vite's resolver tags each module with the `package.json` `sideEffects` value, and that tag beats `treeshake.moduleSideEffects`, so the test overrides it per module from a `transform` hook. `chunk.modules` omits modules that render nothing, so the hook also records what it analysed, and the test asserts that list is populated before trusting an empty result.

Both bundle from `src/`, not `dist/`, so neither catches a build that stops preserving modules; don't remove `preserveModules` from `rollup.config.mjs`.

The `package-dist` target (see `project.json`) copies the source `package.json`, `README.md`, and `docs/` into `dist/` so `nx-release-publish` has a complete publishable manifest at `{projectRoot}/dist`. `build` `dependsOn` `package-dist` so the copy runs before rollup.

`package.json` `exports` routes ESM consumers (`import`) to `dist/esm/` and CJS consumers (`require`) to `dist/cjs/`, each with its own `.d.ts`. **This sidesteps the dual-package hazard** — ESM and CJS consumers each resolve their own build of any `#private`-bearing dependency type (e.g. Powertools' `Logger` class), so the nominal-distinctness trap doesn't fire.

### Rules that fall out of dual-publishing

- **Relative imports must include the `.js` extension** (e.g. `from './util/redact.js'`, not `'./util/redact'`). Emitted into the published `.d.ts` and required for ESM consumer resolution under Node16/NodeNext; harmless for CJS.
- **No named imports from CJS-only dependencies.** Some deps (`aws-xray-sdk-core` is the current example) publish only CJS with no `exports` map. Node ESM uses `cjs-module-lexer` to surface named exports from CJS, and it doesn't reliably pick up every name — `import { foo } from 'cjs-only-pkg'` will throw `SyntaxError: does not provide an export named 'foo'` at runtime in ESM consumers, even though it compiles and runs under CJS. **Use default import + property access instead**:
  ```ts
  // Bad — breaks in Node ESM consumers
  import { captureAWSv3Client } from 'aws-xray-sdk-core';
  captureAWSv3Client(client);

  // Good — works in both
  import xray from 'aws-xray-sdk-core';
  xray.captureAWSv3Client(client);
  ```
  When adding a new dependency, check its published format (`main` only, no `exports`, no `"type":"module"` → CJS-only) and prefer default import for those.
- **No `__dirname` / `require` / `module.exports`** in source — those don't survive the ESM build.
- **`tsconfig.lib.json` overrides `target: ES2022` / `checkJs: false`** from the `@aligent/ts-code-standards` base. `module`/`moduleResolution` need no override — `tsconfigs-extend` already sets `ESNext`/`bundler`, which is exactly what `@rollup/plugin-typescript` needs since rollup *is* the bundler. `target` is pinned because `package.json` declares `engines.node: >=20` (the floor of the pinned `@aws-sdk/*` clients), and the inherited `target: "ESNext"` floats forward as TypeScript adds syntax — `ES2022` is the compatibility guarantee, and it keeps class emission as real `class` syntax rather than ES5 IIFEs a bundler can't tree-shake. `tsconfig.spec.json` mirrors the `target` override so the in-repo typecheck doesn't diverge on `useDefineForClassFields`.

### Dependencies

The `@aws-sdk/*` packages and `@aws-lambda-powertools/logger` are **required `peerDependencies`**, each also listed under `devDependencies` at the same range so this repo installs them. As peers they resolve to the consumer's own copies: a bundle carries one SDK, and the `client` / `logger` constructor options are typed against the same copy the consumer constructs. A consumer whose version falls outside the range gets a peer conflict from their package manager rather than a silent second copy.

Peers are required, not optional, because the main entry imports every service: an unbundled consumer (a Vitest run, CommonJS `require`) needs every client present to load the entry at all. Making them optional would only be sound with per-service subpath exports.

`aws-xray-sdk-core` stays a regular dependency. It is internal: no public type references it, so the consumer gains nothing from supplying it.

`@nx/rollup` keeps peer dependencies external, as it does regular ones; the built modules import the SDK packages rather than inlining them.

### Prefer Rollup for new dual-published packages in this monorepo

This setup is the recommended template for any new package in this monorepo that needs to be dual-published as CJS + ESM. Copy the pattern from `rollup.config.mjs`, `project.json` (`build` + `package-dist` targets), `tsconfig.lib.json`, and `tsconfig.spec.json`. The reasons it's preferred over a hand-rolled `tsc -p` `nx:run-commands` chain:

- Single source `tsconfig.lib.json` instead of one per format.
- Idiomatic Nx — `@nx/rollup/plugin` infers the build target so `project.json` stays small.
- Rollup handles the per-format output naming, externals and the `.d.ts` tree from one config. Use `preserveModules` plus `"sideEffects": false` (see "Tree shaking" above) when consumers import only part of the package.

## Locked-in conventions

These are non-negotiable across every service in the package — change them only with explicit user sign-off.

### Constructor

```ts
constructor(opts?: { logger?: LoggerInterface; client?: <ServiceClient> })
```

- `logger` is typed as `LoggerInterface` (from `@aws-lambda-powertools/logger/types`), **not** the concrete `Logger` class. `LoggerInterface` is a structural type alias and is the more permissive public type. The dual-publish build (see "Build layout") is the load-bearing fix for the dual-package hazard — `LoggerInterface` widening alone is not sufficient because `LoggerInterface.createChild` transitively references `LogFormatter` (a class with `#private`). The wrapper still defaults to `new Logger()` internally; only the public type widens.
- `logger` defaults to `new Logger()`, which picks up `POWERTOOLS_SERVICE_NAME` from the environment. Do **not** pass `serviceName` in the default — env-driven service naming is the Powertools convention.
- `client` defaults to `xray.captureAWSv3Client(new <ServiceClient>())`. When the caller supplies a client, the wrapper does **not** apply X-Ray instrumentation — that's the caller's call.
- No `clientConfig` / `region` / `endpoint` options. Callers needing those construct their own client and pass it via `client`.

### Logging

Every public method emits exactly one `logger.info('<verb> <noun>', { input })` line at the start. The shape of `input` is **level-driven** — see the "Log redaction" section of the package `README.md` for the consumer-facing statement of which levels unlock.

- At the **verbose** levels (`TRACE` and `DEBUG`), the full SDK input is logged. Operators have explicitly opted into seeing payloads, secret material, and PII.
- At any other level, only a per-method **safe-fields allowlist** is logged.

`redactInput(logger, input, project)` in `src/util/redact.ts` is **the only place in the package that reads the log level** — never compare `logger.getLevelName()` yourself. The level predicate behind it is private to that module, so a service cannot make the decision itself. Powertools orders `TRACE` (threshold 6) as *more* verbose than `DEBUG` (8), so the obvious `getLevelName() === 'DEBUG'` check silently redacts at the most verbose level available. That was a real bug (MI-332); routing every decision through one function means it can only be fixed once. Its TSDoc carries the rule for anyone reading the source without this file.

`project` is either an allowlist of top-level keys (`SAFE_FIELDS`) or a function from the input to a safe shape. `redactInput` is an internal-only helper, not exported from `src/index.ts`, and it does not log: call sites keep their single `this.logger.info(message, { input: redactInput(...) })` line.

Each service file states the unlock rule **once**, in its class-level TSDoc. Per-method and per-`SAFE_FIELDS` docs describe only *what* is omitted and *why* — don't restate the mechanism, or the next level-semantics change has to touch two dozen comments again.

#### Conventions for the allowlist

- **Module-level constant per method**, typed as `ReadonlyArray<keyof CommandInput>`, named `<METHOD>_SAFE_FIELDS`. TSDoc explains what's omitted and why.
- **Targeted application** — only methods where there's an actual omission use the helper. Methods whose input is already a tight `Required<Pick<...>>` or contains no sensitive fields (e.g. `S3.getObject`, `SFN.listExecutions`) keep their current `{ input }` shape.
- **Maximal safe set** — include every field *except* known payload, secret, or PII carriers. The level-based design provides the safety valve; the INFO log should still be operationally useful.
- **Allowlists first, projection functions for computed shapes** — prefer the key list: it is safe by default, since a new SDK field is not logged until someone allowlists it. Pass a projection function only where the safe shape is computed (e.g. `entryCount`, `keyCount`, `tables`, or the Scheduler's `Target.Input` strip), and keep it small.

#### Currently redacted

- **S3** — `putObject` / `putJsonObject` omit `Body`. Batch methods (`deleteObjects`, `emptyBucket`) log `{ bucket, keyCount }`.
- **SNS** — `publish` omits `Message`, `Subject`, `MessageAttributes`, `PhoneNumber`. `publishBatch` logs `{ TopicArn, entryCount }`.
- **SQS** — `sendMessage` omits `MessageBody`, `MessageAttributes`. Batch methods log `{ QueueUrl, entryCount }`.
- **DynamoDB** — `getItem` / `deleteItem` omit `Key`. `putItem` omits `Item`. `updateItem` omits `Key` and `ExpressionAttributeValues`. `query` / `scan` / `paginateItems` / `paginateScan` omit `ExpressionAttributeValues`. `batchGet` / `batchWrite` log `{ tables: Object.keys(RequestItems) }` only.
- **EventBridge** — `putEvents` logs `{ EndpointId, entryCount }` (`Detail`, `Resources` and the entries are payload carriers).
- **Lambda** — `invoke` omits `Payload` and `ClientContext`; responses are never logged.
- **SecretsManager** — write methods omit `SecretString` / `SecretBinary`.
- **SES** — `SESService` wraps SES v2 (`@aws-sdk/client-sesv2`), not the legacy v1 API, and bakes in no defaults. `sendEmail` logs routing metadata (`FromEmailAddressIdentityArn`, `ConfigurationSetName`, `EmailTags`, `EndpointId`, `TenantName`), `templateName` and `recipientCount` (To + Cc + Bcc); `sendBulkEmail` logs the same metadata, `templateName` and `entryCount`. Addresses (sender, reply-to, recipients), subject, body, raw MIME and template data are never logged at INFO. Both use projection functions because the counts and template name are computed; the template name is kept as it is operational metadata, not PII.
- **SSM** — `putParameter` omits `Value`.
- **SFN** — `startExecution` omits the execution `input` (often carries PII).

Adding a new redacted method: define a `<METHOD>_SAFE_FIELDS` constant near the top of the service file with TSDoc describing *what* is omitted and *why* (not the unlock mechanism — that's stated once in the class TSDoc), and wire `redactInput(this.logger, input, FIELDS)` into the `logger.info` call.

Lock the redaction with `expect(loggedInput).not.toHaveProperty('<sensitive>')` (or the summary shape) against an INFO-level logger. That single test is enough for every method, whichever projection form it uses — the unlock direction is covered centrally by `redact.test.ts`, so a per-method TRACE test would only re-prove `redactInput`.

### Patterns

- **Auto-pagination, flat array**: `S3.listObjects` / `getAllObjects` / `getAllJsonObjects` / `emptyBucket`, `SSM.getParametersByPath`, `SFN.listExecutions`. Used when the result set is bounded in practice.
- **Generator pagination, yield items**: `DynamoDB.paginateItems` / `paginateScan`. Used when the result set is potentially unbounded — peak memory stays bounded by one page.
- **Single-request existence check**: `SFN.hasRunningExecution` sends one `ListExecutions` call (`statusFilter: 'RUNNING'`, `maxResults` 1, or 2 when `excluding` is set) directly through the client — not through the paginating `listExecutions` — and never follows `nextToken`. `maxResults` is 2 with `excluding` because at most one returned execution can be the excluded one, so any other running execution still appears. It logs `{ stateMachineArn, excluding }` unredacted: both are ARNs, not payload.
- **Auto-chunking**: `S3.deleteObjects` / `emptyBucket` (1000), `SQS.sendMessageBatch` / `deleteMessageBatch` (10), `SNS.publishBatch` (10), `SES.sendBulkEmail` (50), `EventBridge.putEvents` (10), `SSM.getParameters` (10), `DynamoDB.batchWrite` (25 writes) / `batchGet` (100 keys), both counted across all tables. Mirrors the SDK-enforced per-request cap so callers don't have to.
- **Throw-after-all-chunks on rejected entries**: `SQS.sendMessageBatch` / `deleteMessageBatch`, `SNS.publishBatch`, `S3.deleteObjects`, `SES.sendBulkEmail` and `EventBridge.putEvents` send every chunk, then throw one `BatchOperationError` (`src/util/batch-operation-error.ts`, exported from the main entry only) if any `Failed` (S3: `Errors`; for `putEvents`, any result entry carrying an `ErrorCode`) entry came back. The collect-warn-throw step is the internal `throwIfAnyFailed` (SQS/SNS) / `throwIfAnyDeleteErrors` (S3) in the same file, both thin wrappers over `throwIfAny` — call them rather than re-implementing it. A service whose rejected entries come in another shape extracts them into `{ id, code, message }` itself and calls `throwIfAny(logger, operation, results, failed)` directly (`EventBridge.putEvents` and `SES.sendBulkEmail` do, setting `id` to the entry's original index across chunks as a string, since their entries carry no identifier; `sendBulkEmail` walks the entries it sent rather than the results that came back, so an entry with a missing `Status` or no result at all counts as failed, with `message` falling back to the status and then to a fixed string). The original-index maths lives in `originalIndex` (`src/util/chunk.ts`), shared by `SES.sendBulkEmail` and `EventBridge.putEvents`. The error carries the per-chunk `results` and a `failed` list of `{ id, code, message }` (S3: `id` is the object key); the helpers copy those three fields explicitly and never spread the SDK entry, so a payload can't leak into the error or the warning. Request-level SDK exceptions are deliberately **not** wrapped; each method's TSDoc says so. In tests of methods that return their per-chunk outputs, take the thrown error with `batchFailure` from `src/util/batch-operation-error.test-helpers.ts` rather than redefining it (it infers the error's result type from the method's return type, so it doesn't fit `emptyBucket`, which returns keys — assert that one with `rejects.toMatchObject`); `*.test-helpers.ts` files are excluded from the lib build.
- **Chunked retry on DynamoDB batches**: `DynamoDB.batchGet` / `batchWrite` flatten the caller's `(table, key)` / `(table, request)` pairs across all tables, `chunk` them (100 / 25 — the limits are totals across tables), regroup each chunk by table and send the chunks sequentially. `batchGet` rebuilds each table's entry from the caller's own so its options (`ProjectionExpression`, `ConsistentRead`, …) travel with every chunk containing it. Each chunk (`sendWithRetry`) retries its `UnprocessedKeys` / `UnprocessedItems` with jittered backoff; a chunk that still has entries after the final attempt does not stop the loop. Every chunk is attempted, then one `BatchOperationError` is thrown via `throwBatchFailure` (the `never`-returning warn-and-throw half of `throwIfAny`) with one failed entry per pending key or item (`code` `UnprocessedKeys` / `UnprocessedItems`, a fixed `message`). Neither the key nor the item may reach `failed`, the error message or the warning, so `id` is `<table>[<index>]` — the position within that table's list **as the caller passed it**, whichever chunk it travelled in. The id's index does **not** index into `results[0].UnprocessedKeys[table].Keys` / `UnprocessedItems[table]`, which hold only the pending entries; it indexes the caller's own input. The response carries values, not positions, so `claimUnprocessed` matches each reported value back to the entry that was sent, only to recover that index (deep equality ignoring `undefined` members, which the document client strips). The values DynamoDB reports are authoritative and are what each retry resends and what `results` holds, never the caller's original entry. A reported value that matches nothing sent is **not** paired with an entry by guesswork: pairing it with, say, the table's earliest unclaimed entry looks harmless but would point the caller at an item that may well have been written. It is kept as its own entry, still retried and counted as a failure, with id `<table>[?]` (no index exists to give). Nothing in the real API should produce this; it is a safety net, and resending the original there once silently dropped an unprocessed write. `results` stays a **single** output even when several chunks failed, aggregated over all of them (`batchGet`: `Responses` merged across attempts and chunks, `ConsumedCapacity` concatenated, and `UnprocessedKeys` holding every pending key with its table's options; `batchWrite`: the merged output with `UnprocessedItems` holding every pending write), in the caller's order, so it can be passed straight back as `RequestItems` to retry and what was retrieved is not lost. A per-chunk `results` list was rejected: the caller would have to reassemble the pending set and the retrieved items themselves, and a single chunk's shape would differ from today's. A successful call returns the same merged output (the last chunk's output as the base, `ConsumedCapacity` concatenated, `ItemCollectionMetrics` / `Responses` merged per table); empty input sends nothing and returns `{ $metadata: {}, UnprocessedItems: {} }` / `{ $metadata: {}, Responses: {}, UnprocessedKeys: {} }`. The results hold caller data (unlike the SQS results, which hold message ids), and because `results` is an enumerable property the Powertools logger serialises it whenever it is handed the error object. That is the accepted cost of keeping `results`: the README and the `BatchOperationError` TSDoc tell callers to log `name`, `message` and `failed` instead. Making `results` non-enumerable would protect every service but changes how consumers see the error, so it is a separate decision, not something to do inside a DynamoDB change. The `Retrying unprocessed DynamoDB items` warning is only logged when another attempt follows; the final attempt logs `throwBatchFailure`'s own warning instead.
- **Function error on a successful response**: `Lambda.invoke` is the non-batch counterpart. Lambda answers HTTP 200 when the invoked function threw, flagging it with `FunctionError`, so `invoke` warns (function name and function error value only) and throws `LambdaFunctionError` (`src/util/lambda-function-error.ts`, exported from the main entry only; its `name` is fixed so dual-build consumers can match on it instead of `instanceof`). It carries the function name, the SDK's function error value, and the error type and message parsed from the payload when it has the usual JSON shape (otherwise undefined). It deliberately excludes the raw SDK output and the stack trace, because either can hold the caller's payload or PII. The check is unconditional because the marker only appears on synchronous responses; async and dry-run responses return without throwing, and failures of async invocations are not observable by the wrapper (the TSDoc says so).
- **`SSM.getParameters` throws only on opt-in**: with `{ required: true }` it sends every chunk, collects the paths SSM reports under `InvalidParameters`, and throws one `BatchOperationError` via `throwIfAny` with `results: []` and one failed entry per alias (`id` is the path, `code` is `ParameterNotFound`, `message` names the alias). Without the option a missing parameter stays `undefined` — the default is unchanged because existing callers rely on it.
- **`SSM.getParameters` matches the response back by what the caller typed**: SSM answers with the plain `Name` and reports the ARN and the `name:version` / `name:label` selector in separate fields, so `requestKeys` indexes each returned parameter under its `Name`, its `ARN`, and — when a `Selector` is present — only the selector forms (`Name + Selector`, `ARN + Selector`), so a pinned version can't shadow the unversioned request. Checked against real SSM (ap-southeast-2): the response carries the plain `Name` for ARN, `name:1`, `name:label` and `ARN:1` requests, `Selector` is `":1"` / `":label"` (null when none was requested), and `InvalidParameters` echoes the requested string verbatim, ARNs and selectors included. `Selector` carries its leading colon, so the key is the identifier followed by the selector as returned, with no normalisation.
- **Parse JSON through `parseJson` (`src/util/json.ts`), never bare `JSON.parse`, for anything a caller or secret supplied**: V8's `SyntaxError` message quotes a snippet of the input, which would put secret or object content into the caller's logs. `parseJson(text, context)` throws a fresh `Error` naming `context` (the secret id; `s3://bucket/key`) and attaches no `cause`, because loggers serialise `cause` and its message carries the snippet. Internal-only, not exported from `src/index.ts`.
- **`SecretsManager.getJsonSecret` takes an optional type guard**: the one-argument form casts unchecked; with `isT` it throws `Secret '<id>' failed validation` when the guard returns false. That message, like the parse error, carries the secret id only — never the value, never a `cause`. A guard's own errors propagate unchanged. The package takes no schema-library dependency; callers wrap theirs in a predicate.
- **`S3.emptyBucket` aggregates across pages**: it catches the per-page `BatchOperationError` from `deleteObjects`, keeps listing, and throws one aggregated error at the end via `throwIfAny`. Its `results` are per-page `EmptyBucketPageResult` (`{ deletedKeys }`), not raw SDK output — keeping every page's `DeleteObjects` output (which lists every deleted key again, plus S3's own envelope) would roughly double what the returned key list already costs. The return value is the keys actually deleted.

Flat-array pagination goes through `collectItems` / `collectPages` (`src/util/pagination.ts`) and chunking through `chunk` (`src/util/chunk.ts`) — don't hand-roll either loop in a service. Both are internal-only and not exported from `src/index.ts`. `S3.emptyBucket`, `S3.getAllObjects` and `S3.getAllJsonObjects` are the deliberate exceptions to `collectItems`: they iterate the paginator directly because they act on each page as it arrives (`emptyBucket` deletes page by page so the listing stays bounded by one page — its returned key list still grows with the bucket; the two getters fetch each object body).

`getAllObjects` returns `{ key, body: Uint8Array }[]` and never decodes, so it is binary-safe. Zero-byte objects are returned with an empty `body`, and a response with no `Body` is treated as an empty object rather than an error. `getAllJsonObjects<T>` decodes each body as UTF-8, skips empty bodies, keeps a `null` body, and parses through `parseJson` so errors name the object.

Both are thin mappers over the private `mapAllObjects`, which owns the listing loop and the concurrency. It fetches `opts.concurrency` objects at a time (default 10) by chunking each page's keys with `chunk` and awaiting `Promise.all` per group, so results keep listing order. The per-object mapper runs as each body arrives, so the JSON variant drops the raw bytes straight after parsing; keep new bulk getters on this core rather than copying the loop. `chunk` and `mapAllObjects` both validate through `assertPositiveInteger` (`src/util/chunk.ts`), which throws a `RangeError` for anything but a positive integer, `Infinity` included. `mapAllObjects` checks `concurrency` before listing, so a bad value fails before any SDK call rather than inside the first `chunk`.

### Opt-in payload truncation

`SNS.publish` and `SQS.sendMessage` expose an opt-in truncation knob for callers who prefer data loss over SDK-level failure on oversize (e.g. notification flows where dropped detail beats a thrown error). The default is **off** — fail-fast at the SDK is the right behaviour for most code paths.

- Constructor option `truncate?: boolean` sets the per-instance default.
- Per-call option `{ truncate?: boolean }` overrides the instance default.
- When enabled, the wrapper uses `truncateUtf8` for byte-bounded fields (256 KiB for SNS `Message`, 1 MiB for SQS `MessageBody`) and `truncateCodepoints` for char-bounded fields (99 chars for SNS `Subject` — SNS requires *fewer than* 100). Both helpers live in `src/util/truncate.ts` and respect codepoint boundaries (no half-emoji, no malformed UTF-8).
- The limits are constants taken from the SDK's own docs, so re-check them against the `client-sns` / `client-sqs` models when bumping the SDK: the SQS constant is the service maximum (1 MiB), and SNS's limit is per topic (`MaximumMessageSize`, default 256 KiB, up to 1 MiB). Both are per-resource settings the wrapper cannot see: the SNS constant is the topic *default*, so raising the topic limit does not raise the cut-off, and the SQS constant is the maximum, so a queue configured with a lower `MaximumMessageSize` still rejects a body truncated to it. Message attributes count toward both services' limits and are never truncated.
- Truncating a structured body (JSON, XML) can leave it syntactically invalid; the opt-in is for flows that tolerate that.
- Each truncating call emits a single `logger.warn('Truncated <service> <op> input', { fields: [...] })` line listing what was modified.

If you find yourself adding truncation to a third method, raise it with the user first — opt-out flags are the more conservative default.

### DynamoDB specifics

- Backed by `DynamoDBDocumentClient`. Always wrap the base `DynamoDBClient` with `captureAWSv3Client` **before** passing it to `DynamoDBDocumentClient.from(...)`, so X-Ray captures every command.
- `marshallOptions: { removeUndefinedValues: true }`.
- All commands and paginators come from `@aws-sdk/lib-dynamodb`. Never import marshaling helpers from `@aws-sdk/util-dynamodb` — that's what the doc client is for.
- Generic typing convention:
  - Methods that return a single item or yield items (`paginateItems`, `paginateScan`): `AsyncGenerator<T>`.
  - Methods that return the full command output (`query`, `scan`): preserve the output and generically type only the data-bearing field (`Items?: T[]`).
  - Key-bearing methods (`getItem`, `updateItem`, `deleteItem`) take two generics — `K extends Record<string, unknown>` for the partition / sort key shape, `R extends Record<string, unknown>` for the return type. The input is threaded through `WithTypedKey<TInput, K>` so the SDK input is preserved with the typed `Key` substituted.
  - `batchGet` is intentionally **not** generic — multi-table `Responses` can't be soundly described by a single `T`. Document this in TSDoc whenever the method is touched. It also auto-chunks at 100 keys and retries each chunk's `UnprocessedKeys` with jittered exponential backoff (mirroring `batchWrite`'s `UnprocessedItems` retry), merging `Responses` across attempts and chunks and throwing one `BatchOperationError` after every chunk has been attempted if keys remain unprocessed (see "Chunked retry on DynamoDB batches" under Patterns).
  - All generics default to `Record<string, unknown>` so callers can omit them.

## Adding a new service

Walk through these in order. Each step is small; nothing is automatable enough to be worth a generator.

1. **Confirm scope with the user.** Run the questions in the next section before writing code. Don't infer the answers from the SDK.
2. **Install the SDK client** as both a peer and a dev dependency of the package (see "Dependencies" above), with the same range as the other clients:
   ```sh
   yarn workspace @aligent/aws-wrappers add -P @aws-sdk/client-<service>@<range>
   yarn workspace @aligent/aws-wrappers add -D @aws-sdk/client-<service>@<range>
   ```
   Never hand-edit `package.json`. ESLint's `@nx/dependency-checks` rule will flag unused deps via `--fix` if you install too early — install per-service as you implement. Add the client to the `yarn add` command under "Installation" in the package `README.md`.
3. **Create the folder**: `packages/aws-wrappers/src/<service>/`, with `<service>.ts` and `<service>.test.ts`.
4. **Implement the class** following the locked-in conventions above. Mirror the structure of an existing service of similar shape — `SecretsManagerService` is the simplest skeleton; `DynamoDBService` is the most complex.
5. **Add tests with `aws-sdk-client-mock`**. Default-construction test (`expect(() => new XService()).not.toThrow()`) plus targeted coverage on non-trivial methods. For any method that uses an SDK paginator (`paginate*`), pass a real client instance via the constructor — see "Testing notes" below.
6. **Add a named export to `src/index.ts`** in alphabetical order.
7. **Run** `yarn nx run aws-wrappers:lint --fix`, `:typecheck`, `:test --coverage`, `:typedoc`. The 80% workspace coverage threshold is enforced.
8. **Update the package `README.md`** with a worked example under a new `## <Service Name>` section.
9. **Commit** with the active ticket prefix.
10. **Ask the user whether to run the `code-reviewer` sub-agent** over the change before opening the PR. The reviewer catches drift from the locked-in conventions (logging shape, generics, pagination/chunking patterns) and the kinds of defensive-coverage gaps the workspace gate doesn't enforce. Surface its punch list to the user — don't auto-apply fixes.

## Questions to ask the user

### When adding a new service

Don't write code until each of these is answered. Defaults in **bold**.

- **Method coverage**: which SDK operations should the wrapper expose? Default: only the ones with concrete near-term callers — every method is API surface area to maintain.
- **Pagination**: for each `List*` / `Get*ByPath` / etc. operation:
  - Auto-paginate and return a flat array? (**default** when result set is bounded by filters / retention)
  - Expose as an `AsyncGenerator` that yields items? (**default** when result set is potentially unbounded)
  - Pass-through, leave pagination to caller? (only when the caller usually wants pagination metadata)
- **Chunking**: any operation with a per-request entry/key cap (e.g. SNS `PublishBatch` at 10) — auto-chunk to the cap (**default**) or pass-through?
- **Generic typing**:
  - For methods that return a single data-bearing item — return generic `T | undefined` (**default**).
  - For methods that return command output with metadata — preserve the output, generic on the data-bearing field (`Items?: T[]`, `Attributes?: T`).
  - For multi-shape responses (cf. DynamoDB `batchGet`) — **not generic**, document why in TSDoc.
  - Default the generic to `T extends Record<string, unknown> = Record<string, unknown>` so callers can omit it.
- **Logging shape**: does the input contain anything sensitive (credentials, large payloads, message bodies)? If yes, follow the documented exception pattern (`{ Bucket, Key }`, `{ entryCount, ... }`). Default to `{ input }`.
- **Error semantics**: any operations where the wrapper should retry, swallow, or surface differently than the SDK? Capture the rationale in TSDoc. Examples already in this package: `batchWrite` (retry `UnprocessedItems`), `getSecret` (throw on missing `SecretString`).
- **Input shape**: pass-through SDK input (**default**) or a tight `Required<Pick<...>>` projection (the S3 pattern)? Tight shape is appropriate when the SDK has many rarely-used optional fields and exposing them noises up TS errors.
- **Defaults bakedin**: e.g. `SSM` bakes in `WithDecryption: true` with no opt-out. Capture every such "no opt-out" decision in the class-level TSDoc.

### When changing an existing service

- Is this change additive (new method) or modifying an existing public method?
- If modifying: is the package already published? If yes, this is a breaking change — flag it before implementing. While the package is on `0.x`, its version plan uses `minor` (e.g. `0.5.x` → `0.6.0`), not `major`, which would publish `1.0.0`.
- Does it touch any of the locked-in conventions above? If yes, surface to the user first.
- Will any of the existing tests need to change? If yes, that's a load-bearing signal — verify whether the existing test behaviour was load-bearing for a downstream caller.

Once the change is in and tests pass, ask the user whether to run the `code-reviewer` sub-agent over the diff before opening the PR — same rationale as step 10 of the new-service flow.

## Testing notes

- `aws-sdk-client-mock` patches the prototype `send` method of all instances of the SDK client class. The mock object itself is **not** a usable client — for paginators it fails `instanceof` checks. **For any method that uses an SDK paginator, pass a real client instance via the constructor:**

  ```ts
  const mock = mockClient(SSMClient);          // global intercept
  const service = new SSMService({ client: new SSMClient({}) });  // real instance
  ```

  The mock still intercepts every `.send` call. The bare cast `mock as unknown as SSMClient` works for non-paginator methods but is brittle — prefer the real-instance pattern uniformly.

- Error assertions: `await expect(fn()).rejects.toThrow(...)`. Do **not** use the `try / catch + // eslint-disable-next-line no-empty` pattern that exists in older `microservice-util-lib` tests.

- Coverage gate is 80% workspace-global on lines / branches / functions / statements. For thin pass-through methods, a one-shot "verify the SDK command was sent" test is enough — these are visually verifiable but still need to keep the gate green.

## The `createMockService` helper (`src/testing/`)

`createMockService` is published from the `./testing` subpath for **consumers** to stub a `*Service` in their own unit tests. This package's own tests do **not** use it and must not be migrated to it: they test wrapper logic — chunking, pagination, JSON round-tripping, log redaction — against a mocked SDK client, which is precisely the layer this helper stubs past. Adopting it internally would delete real coverage.

The decisions below are locked in. Each one looks like something worth tidying up and isn't.

### It must stay off the main entry, and the module must stay import-free

Consumers bundle this package into AWS Lambda handlers; testing happens only locally and in CI. So:

- **Never re-export `createMockService` from `src/index.ts`.** A convenience re-export puts test scaffolding into every consumer's Lambda bundle.
- **`src/testing/` must import nothing** — no service, no AWS SDK, no test framework, not even for a type. It is what keeps the two rollup entries chunk-disjoint; a single import from a service creates a shared chunk that the main entry and the testing entry both pull in, which is the same leak by another route.

`rollup.config.mjs` carries the testing module as a second entry in the shared base options (not a third `withNx` invocation), and `package.json` `exports` has a `./testing` block mirroring the `.` block's per-format `types` / `default` pairs. That block is the highest-risk part of the setup: a subtly wrong entry fails only for consumers on `Node16` / `NodeNext` resolution and not in this repo's own typecheck, so read it against the `.` block rather than trusting a green local build.

### The internal cast is unavoidable

The helper returns its Proxy through a single `as unknown as`. Every service declares `private readonly client` / `private readonly logger`; `private` fields are **nominal** in TypeScript, so no structurally-constructed value is assignable to the class type, however complete it is. Concentrating that one cast in reviewed library code is the entire point of the helper — consumer test suites then contain none.

Removing the cast requires changing what consumers depend on, not how the helper is written. The known-correct alternative is to extract and export a public `*ServiceInterface` per service and have consumers type their dependencies against the interface rather than the class. It was deliberately deferred: it changes consumer *code* rather than only consumer *tests*, and it doubles the package's exported type surface. Widening or dropping the `private` modifiers to suit a test helper is not an option — it weakens the production API to serve tests.

### Throwing on property access, not on call

The Proxy's `get` trap throws `<ClassName>.<method> was accessed but not mocked` as soon as an unmocked method is *read*, before any call. This fails at the earliest possible point, and — more importantly — the `undefined` fallback for keys that are *not* methods of the class is what keeps probe properties safe. `then` (so `await`-ing the mock does not throw), `Symbol.toStringTag`, `toJSON`, inspection symbols, and whatever a test framework's error serialiser reaches for all resolve harmlessly. An allowlist of such keys was rejected: it is guaranteed to be incomplete, and every gap surfaces as a mystery failure unrelated to the test under way.

Related, and equally deliberate:

- Method discovery inspects property **descriptors** rather than reading properties, so a prototype getter is never invoked — reading one would execute consumer code with `this` bound to the Proxy. Accessor properties are therefore neither mockable nor throwable.
- Discovery walks the prototype chain up to but excluding `Object.prototype`, so inheritance in a consumer's own class works even though the services don't use it.
- `constructor` is excluded from the throwable set; TypeScript `private` methods are left in it — they're real prototype properties at runtime, and "not mocked" is a reasonable message for a consumer who reached one.
- A `has` trap exists so `in` answers against the class surface rather than the raw overrides object. There is deliberately **no** `ownKeys` / `getOwnPropertyDescriptor` pair: advertising the class methods as enumerable own properties made anything that enumerates-then-reads (`{ ...mock }`, `JSON.stringify`, a Vitest deep-equal on an object holding the mock) throw `was accessed but not mocked` instead of doing its job — the same mystery-failure trap the `undefined` fallback exists to avoid, reintroduced via enumeration. Only the overrides enumerate; `Object.keys` reporting just those is the accepted cost.
- The `get` trap checks `Object.hasOwn(target, key)`, not `Reflect.has`. `Reflect.has` walks the overrides object's prototype chain, so a class method shadowing one of `Object.prototype`'s (`toString`, `valueOf`, `hasOwnProperty`, …) was served silently from the prototype instead of throwing — a wrong value and a green test. The probe-key fallback still routes through `Reflect.get`, so unshadowed `toString` / `valueOf` resolve as usual.
- A plain `Error` is thrown, not an exported error class. It is a diagnostic for a broken test, not a control-flow signal.

### Signature

```ts
createMockService<T extends object, O extends Partial<T>>(service: { prototype: T }, overrides: O): T & O
```

The class is passed as a **runtime value** and that is load-bearing for the *types*, not for ergonomics. TypeScript has no partial type-argument inference, so a `createMockService<S3Service>({ ... })` form would fix `T` explicitly and thereby suppress inference of `O` — losing the caller's spy typing (and `.mock` access) on overridden keys, which cannot be recovered any other way in a framework-agnostic helper. Anyone "simplifying" this to a type-only generic should re-derive that first. The token is typed `{ prototype: T }` rather than a construct signature because the helper never constructs the class; stating only the capability consumed also accepts abstract classes and classes with required constructor arguments.

The return type is the plain intersection `T & O`, and it has to be. The tidier-looking `Omit<T, keyof O> & O` — which would type an overridden key as *only* the caller's mock rather than as both the mock and the real method — cannot work here: `Omit` is a mapped type, mapped types drop `private` members, so the result loses `client` / `logger` and is no longer assignable to the service class. That defeats the helper's main purpose. The cost is two-armed hover text on an overridden key; the caller's spy type is still first in the intersection, so `.mock` resolves.

The helper never imports a test framework — callers supply their own spies. Auto-stubbing unmocked methods with no-op spies was rejected: it needs a runner as a peer dependency, and it turns "I forgot to mock this" into a test that passes for the wrong reason.

### Tests

`src/testing/testing.test.ts` covers observable behaviour only — what the returned value does when accessed, called, inspected or enumerated — never the traps or the discovery mechanism. Negative **type** cases (typo'd override key, wrong-shaped override) are `// @ts-expect-error` assertions in the same file, verified by the `typecheck` target via `tsconfig.spec.json`. That type checking is half the helper's value, so keep those assertions when refactoring. A `*.test-d.ts` file was rejected because it would require enabling `test.typecheck` in the repo-wide base Vitest config to serve one file.

## Out of scope

These came up during the initial design and were explicitly deferred:

- Moving the existing AWS utilities (`S3Dao`, `fetchSsmParams`, `get-aws-id-from-arn`) out of `microservice-util-lib` into this package.
- Deprecating those existing utilities or adding `@deprecated` tags.
- Migration guide from the legacy utilities to the new wrappers.
- Integration tests against LocalStack or real AWS.
- CDK constructs in `nx-cdk` corresponding to these wrappers.
- Wrappers for additional AWS services (Kinesis, etc.) — add them as separate tickets following the "Adding a new service" flow.
