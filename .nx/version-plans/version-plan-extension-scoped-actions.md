---
nx-appbuilder: minor
---

Declare the actions `app.commerce.config.ts` references in the extension that uses them. From `@adobe/aio-commerce-lib-app` 2.3, `pre-app-build` fails unless each `webhooks` / `eventing` `runtimeAction` is declared in the `commerce/extensibility/1` manifest, so the scaffold's webhook and event samples were failing their first build.

- Generated apps get `src/commerce-extensibility-1/custom-actions.yaml`, included under `runtimeManifest.packages` in the lib-owned `ext.config.yaml` and holding the app's referenced actions in a package of their own (`<app>Extensibility`). REST and cron actions stay in `app.config.yaml`.
- `hasEvents` now implies the commerce lib, since event handlers are always bound through `eventing`.
- The action-URL registry script loads `app.config.yaml` with `@adobe/aio-cli-lib-app-config` (replacing `js-yaml`), so `$include` merges match the build, and it no longer drops actions when a package is declared in more than one extension.
- The `ext.config.yaml` seeds match what lib-app 2.3 generates (`include-ims-credentials` instead of the `AIO_COMMERCE_AUTH_IMS_*` inputs), and `@adobe/aio-commerce-lib-app` is pinned to `^2.3.0`.
- An omitted or blank `description` now defaults to `<displayName> (Adobe App Builder app)` instead of an empty string, which lib-app rejects in both `metadata.description` and `adminUi.menu.description`; a description over lib-app's 255-character limit is rejected at generation time.
- `displayName` gets the same treatment: blank counts as omitted, and a value over lib-app's 50-character limit (including one derived from a long app name), or one using characters outside the Adobe I/O Events label pattern that lib-app applies to the event provider labels built from it, is rejected at generation time.
