---
aws-wrappers: minor
---

MI-331: `S3Service.getAllObjects` fetches objects concurrently.

- New optional third argument `{ concurrency }` sets how many objects are fetched at once. It defaults to 10 and must be a positive integer; anything else throws a `RangeError` before any request is made.
- Behaviour change: objects were previously downloaded one at a time. Within each listed page they are now fetched in batches of `concurrency`, so large prefixes load much faster but open more simultaneous connections. Pass `{ concurrency: 1 }` to restore sequential fetching.
- Results keep listing order (page order, then key order) whatever order the downloads finish in, and objects with an empty body are still skipped.
- A failed GET or invalid JSON still rejects the whole call, but objects in the same batch may already have been fetched when it does.
- All parsed objects are still held in memory until the call returns.
