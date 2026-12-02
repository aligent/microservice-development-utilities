---
aws-wrappers: minor
---

`SecretsManagerService.getJsonSecret` accepts an optional type guard as a second argument. The parsed value is passed to it and returned typed as `T`, or the call throws `Secret '<id>' failed validation` when the guard returns `false`. The error names the secret and never includes any of its value. A guard can wrap any schema library, for example `(v): v is Creds => schema.safeParse(v).success`. Calling `getJsonSecret<T>(secretId)` without a guard is unchanged and still casts the parsed value to `T` unchecked.
