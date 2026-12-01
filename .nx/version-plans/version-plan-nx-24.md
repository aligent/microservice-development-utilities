---
nx-cdk: minor
nx-appbuilder: minor
nx-openapi: minor
create-workspace: minor
appbuilder-util-lib: patch
---

Upgrade to Nx 24. Nx 24.0.7 is the first release that moves off minimatch 10.x, which is affected by CVE-2026-118764 (GHSA-g3hv-75wg-m249, a denial of service via globparts amplification fixed only in minimatch 11.0.1).

**The plugins now support Nx 23 to 25 and drop Nx 22.** `@nx/devkit` changes from an exact `23.2.0` pin (which supports Nx 22 to 24) to `^24.1.0` (which supports Nx 23 to 25). The range lets the package manager share the workspace's own devkit instead of installing a second copy, which previously kept the vulnerable minimatch in downstream lockfiles even after the workspace upgraded Nx. The CVE is fixed only once the workspace itself is on Nx 24.0.7 or later: run `nx migrate 24.1.0` to get there.

- **nx-cdk:** the preset scaffolds Nx 24.1.0, and adds a root `tsconfig.base.json` that the root `tsconfig.json` extends. Without it, Nx 24 doesn't treat the workspace as a TypeScript solution setup and infers `typecheck` as `tsc --noEmit`, which fails on project references. Existing workspaces can add the same file: extend `@aligent/ts-code-standards/tsconfigs-extend` and set `composite: true` and `declaration: true`.
- **nx-cdk:** services now get a `test` target. The preset registers the `@nx/vitest` plugin (which infers `test` from each service's `vite.config.mjs`; `@nx/vite` doesn't) and defaults `test` to `passWithNoTests`, so a new service without tests doesn't fail `nx affected -t test`. In existing workspaces the `service` generator registers the plugin, installs `@nx/vitest` at the workspace's `nx` version and sets the same default the next time it runs. Services with failing tests will now fail CI.
- **nx-appbuilder:** the preset scaffolds Nx `^24.1.0` instead of `^22.4.5`. `nx.json`'s `installation.version` is now taken from that pin's floor (`24.1.0`) instead of being hard-coded.
- **create-workspace:** bootstraps new workspaces with `create-nx-workspace` 24.1.0.
- **nx-openapi:** dependency change only; no change to generated output. Released as a minor so existing `^2.x` pins, including the one nx-cdk scaffolds, pick it up.
- **appbuilder-util-lib:** internal lint config only (`eslint-plugin-import` → `eslint-plugin-import-x` for ESLint 10); no change to the published package.
