---
aws-wrappers: minor
---

**Breaking:** `S3Service.getAllObjects` now returns raw bytes; `getAllJsonObjects` replaces its old JSON behaviour. Both fetch objects concurrently.

- **Breaking:** `getAllObjects(bucket, prefix?, opts?)` has no type parameter any more and returns `{ key: string; body: Uint8Array }[]`. It no longer decodes or parses anything, so it works for images, CSV and other non-JSON objects. It also no longer skips empty bodies: zero-byte objects, including `prefix/` folder-marker keys, are returned with an empty `body`.
- New `getAllJsonObjects<T>(bucket, prefix?, opts?)` keeps the previous `getAllObjects<T>` behaviour: each body is decoded as UTF-8 and parsed as JSON, objects with an empty body are skipped, and a malformed object rejects with an error that names `s3://bucket/key` without carrying its content.
- New optional `{ concurrency }` argument on both methods sets how many objects are fetched at once. It defaults to 10 and must be a positive integer; anything else throws a `RangeError` before any request is made.
- Behaviour change: objects were previously downloaded one at a time. Within each listed page they are now fetched in batches of `concurrency`, so large prefixes load much faster but open more simultaneous connections. Pass `{ concurrency: 1 }` to restore sequential fetching. Results keep listing order (page order, then key order) whatever order the downloads finish in.
- A failed GET (or, for `getAllJsonObjects`, invalid JSON) still rejects the whole call, but objects in the same batch may already have been fetched when it does.
- All objects are still held in memory until the call returns, which matters most for large binaries.

Migration:

```ts
// Before
const items = await s3.getAllObjects<MyType>('my-bucket', 'prefix/');

// After: same behaviour as before
const items = await s3.getAllJsonObjects<MyType>('my-bucket', 'prefix/');

// After: raw bytes, any content type
const objects = await s3.getAllObjects('my-bucket', 'prefix/');
const text = new TextDecoder().decode(objects[0].body);
```
