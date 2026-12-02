---
aws-wrappers: minor
---

`DynamoDBService.batchWrite` and `batchGet` now auto-chunk, like the package's other batch methods.

- Writes are sent 25 at a time and keys 100 at a time, counted across all tables, so input beyond DynamoDB's per-call limits no longer fails at the SDK. Chunks are sent sequentially, and each chunk retries its unprocessed entries as before. Input that fits one chunk behaves as it did, and `batchGet` still applies each table's options (`ProjectionExpression`, `ConsistentRead`, …) to every chunk that contains that table.
- `batchGet` returns one output with `Responses` merged per table across chunks. `batchWrite` returns one output with `ConsumedCapacity` and `ItemCollectionMetrics` gathered across chunks. Empty input now sends nothing and returns an empty output.
- Every chunk is attempted before an exhausted retry is reported, and one `BatchOperationError` is then thrown for all of them. This is the one change that can affect existing callers. `failed[].id` (`<table>[<index>]`) is now the position within that table's list as you passed it, rather than the position within the still-unprocessed list, so it no longer indexes into `results[0].UnprocessedKeys[table].Keys` / `UnprocessedItems[table]`, which hold only the pending entries. Use the id against your own input, and retry from `results`. In the unlikely case that DynamoDB reports an entry that matches nothing you sent, it is still retried and counted, with the id `<table>[?]`.
- `results[0]` now aggregates every chunk, with `UnprocessedKeys` / `UnprocessedItems` holding everything still pending, ready to pass back as `RequestItems`. For input that fits a single chunk its shape is unchanged.
