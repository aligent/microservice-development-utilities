---
appbuilder-util-lib: patch
aws-wrappers: patch
create-workspace: patch
nx-appbuilder: patch
nx-cdk: patch
nx-openapi: patch
vite-plugin-handler: patch
---

Update dependencies to their latest minor and patch versions.

Raises the minimum versions of runtime dependencies: `tslib` to `^2.9.1` in every package, `mongodb` to `^7.9.1` in `appbuilder-util-lib`, `@aws-lambda-powertools/logger` to `^2.37.0` and the AWS SDK v3 clients to `^3.1180.0` in `aws-wrappers`, and `@redocly/openapi-core` to `^2.84.0` in `nx-openapi`. No API changes.

The `mongodb` floor picks up the driver's fixes for CVE-2026-126835, CVE-2026-129929 and CVE-2026-129930. `@redocly/openapi-core` 2.81 adds the `spec-example-values` rule at `error`, so `nx-openapi` schema validation can now reject an example that conflicts with `externalValue` where it previously passed.
