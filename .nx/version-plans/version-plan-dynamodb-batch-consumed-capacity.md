---
aws-wrappers: patch
---

DynamoDB `batchGet` and `batchWrite` now report the `ConsumedCapacity` (and, for `batchWrite`, the `ItemCollectionMetrics`) of every retry attempt, not just each chunk's last attempt. This applies to the returned output and to `BatchOperationError.results`, so callers that set `ReturnConsumedCapacity` or `ReturnItemCollectionMetrics` no longer under-report when DynamoDB leaves items unprocessed.
