# CLAUDE.md

## Project Overview

Aligent's TypeScript monorepo for microservice development utilities.

## Packages

| Package                          | Purpose                                                       |
| -------------------------------- | ------------------------------------------------------------- |
| `packages/appbuilder-util-lib`   | Adobe App Builder utilities (logging, DB, files, state, auth) |
| `packages/aws-wrappers`          | Opinionated AWS SDK wrappers with Powertools logging + X-Ray  |
| `packages/create-workspace`      | CLI scaffolding tool for new Nx workspaces                    |
| `packages/lambda-test-utils`     | Test utilities for API Gateway-attached Lambda handlers       |
| `packages/microservice-util-lib` | Core utilities (AWS SDK, OAuth, OpenAPI clients)              |
| `packages/nx-appbuilder`         | Nx plugin with generators for Adobe App Builder apps          |
| `packages/nx-cdk`                | Nx plugin with generators for AWS CDK projects                |
| `packages/nx-openapi`            | Nx plugin with generators for OpenAPI client generation       |
| `packages/vite-plugin-handler`   | Vite plugin for bundling Lambda handlers as ESM               |

## Commands

Run all checks at the repo root — never per-project nx run variants:

```bash

# Lint / Type-check / Test — affected packages only
yarn lint
yarn check-types
yarn test

# Generate a new package
yarn nx g @tools/generators:package
```

### Build tooling

- **Prefer `@nx/rollup` for new packages that need to be dual-published as CJS + ESM.** See `packages/aws-wrappers` for the reference setup (`rollup.config.mjs`, `project.json` with `build` + `package-dist` targets, single `tsconfig.lib.json` overriding `module: ESNext` / `moduleResolution: Bundler`). The pattern is documented in detail in `packages/aws-wrappers/CLAUDE.md` under "Build layout". Avoid hand-rolling a dual-`tsc` chain via `nx:run-commands` — it works but doesn't compose cleanly with Nx's plugin model and duplicates the tsconfig per format.

### Nx generators

- **Generator specs create their tree with `createTreeWithEmptyWorkspace({ formatter: 'none' })`.** From Nx 24 the fixture defaults to oxfmt (writing a `.oxfmtrc.json`), which isn't installed here, so `formatFiles` logs an error and skips. Preset specs also stub `NX_SKIP_FORMAT=true`, because `create-nx-workspace` runs presets under it and formats the installed workspace afterwards.
- **This repo keeps a root `tsconfig.base.json`; generator scaffolds don't.** Nx only treats a workspace as a TS solution setup when the root `tsconfig.json` extends `./tsconfig.base.json` that sets `composite` literally (it doesn't follow `extends`). Without it, Nx 24+ infers `typecheck` as `tsc --noEmit` and drops it entirely for projects whose build type-checks (`@nx/js:tsc`, rollup), so this repo needs it. Don't add one to scaffolds: nx-cdk sets the `typecheck` command (`tsc --build --emitDeclarationOnly`) in its `nx.json` target defaults instead, and the nx-appbuilder preset disables `typecheck` inference and runs its own per-subtree `check-types`.

### TypeScript

- **Match the surrounding style for literals.** Don't pull one value out into a named constant when its siblings are written inline (e.g. one entry in the `plugins` array of an `nx.json` config). Add one entry the same way the others are written.

- **Only package entry points re-export.** `@aligent/ts-code-standards` enables `no-barrel-files`. The root `eslint.config.mjs` exempts package entry points, and the few package-specific exceptions are turned off in that package's own `eslint.config.mjs`. Everywhere else, import a symbol from the module that defines it rather than re-exporting it. File globs in the root config must start with `**/`, because each package's `eslint.config.mjs` extends it and ESLint resolves them from the package directory.

- **Never use the non-null assertion operator (`!`)**. Use explicit runtime checks instead so errors surface with a clear message rather than a runtime crash.

  ```ts
  // Bad
  const content = tree.read(path, 'utf-8')!;

  // Good
  const content = tree.read(path, 'utf-8');
  if (content === null) {
    throw new Error(`Failed to read file: ${path}`);
  }
  ```

### Generated Lambda handler code

- **Don't pass `serviceName` (or other env-driven settings) to Powertools constructors in scaffolds.** Powertools reads them from env vars such as `POWERTOOLS_SERVICE_NAME`, so a sample handler uses a bare `new Logger()`. Hardcoding the value in a template duplicates config and drifts from what the deployment sets.

### Adobe App Builder action code

- **Never import the umbrella `@adobe/aio-sdk`.** It re-exports every sub-SDK (Files, State, Events, Target, Analytics, …) so the action bundle inflates with code it doesn't use. Import the targeted lib instead:

  ```ts
  // Bad — drags every sub-SDK into the bundle
  import { Core } from '@adobe/aio-sdk';
  const logger = Core.Logger('action');

  // Good — only the lib you actually use
  import Logger from '@adobe/aio-lib-core-logging';
  const logger = Logger('action');
  ```

  Common mappings: `Core.Logger` → `@adobe/aio-lib-core-logging`, `Core.Config` → `@adobe/aio-lib-core-config`, `Events` → `@adobe/aio-lib-events`, `State` → `@adobe/aio-lib-state`, `Files` → `@adobe/aio-lib-files`. The generated app's `eslint.config.mjs` ships a `no-restricted-imports` rule that enforces this.

- **Don't read `process.env` inside action handlers.** App Builder routes runtime configuration through OpenWhisk `params` (declared as `inputs:` in `app.config.yaml`); `process.env` is not reliably propagated between activations. The generated app's eslint config flags `process.env.*` reads under `src/**/actions/**`.

- **App Builder apps are ESM (`"type": "module"`).** `@adobe/aio-commerce-lib-app` emits ESM into each extension's `.generated/` directory (including JSON import attributes), which cannot load under CommonJS. Custom installation-step scripts must therefore use `export default`, not `module.exports`.

- **Sample actions use the Adobe lib helpers, not hand-rolled wire formats.** A scaffolded webhook handler replies with `ok(successOperation())` / `exceptionOperation(...)` from `@adobe/aio-commerce-lib-webhooks/responses` rather than returning a literal `{ op: 'success' }`; the same goes for the other `@adobe/aio-commerce-lib-*` request/response helpers (admin UI grid columns, mass actions, order view buttons). Declare the lib as a dependency of the generated app when a sample imports it.

- **`@adobe/aio-commerce-lib-app` rejects empty `businessConfig.schema` and `webhooks` arrays.** A scaffold that emits either as `[]` fails `pre-app-build` validation on the first build, so generated samples must contain at least one real entry (and a webhook entry must point at an action that exists).

- **Actions referenced from `app.commerce.config.ts` are declared in the extension that uses them, not `app.config.yaml`.** From `@adobe/aio-commerce-lib-app` 2.3, `pre-app-build` fails unless every `runtimeAction` / `runtimeActions` value resolves as `<package>/<action>` in the right extension's `runtimeManifest`: `commerce/extensibility/1` for `webhooks` and `eventing`, `commerce/backend-ui/2` for `adminUi`. The scaffold keeps them in `src/commerce-extensibility-1/custom-actions.yaml`, `$include`d directly under `runtimeManifest.packages` in the lib-owned `ext.config.yaml`. Placed any higher, the include is overridden, because aio merges `$include` shallowly and sibling keys win. Give them their own package (`extensibilityPackageName`), never `app-management`, since a package declared in both files is silently dropped from the included one. Paths in the included file are relative to it. Only actions nothing references (REST, cron) stay under `application`.

- **Event handlers are always bound through `eventing` in `app.commerce.config.ts`.** There is no standalone event handler, so `hasEvents` implies the commerce lib like the other commerce flags.

- **Custom install steps come in two flavours, and scaffolds must show both.** `defineCustomInstallationStep` from `@adobe/aio-commerce-lib-app/management` accepts either a plain function (runs on install only) or an object with `install` and `uninstall` handlers. A sample step that presents only one form hides the other from whoever is scaffolding, so document the alternative alongside whichever is active. Steps may be TypeScript (lib ≥ 1.10) but then the extensibility extension needs its own `webpack-config.cjs` with a TS loader.

- **Admin UI is `commerce/backend-ui/2`, driven by `adminUi`.** `@adobe/aio-commerce-lib-app` 1.8.0 removed `commerce/backend-ui/1` and the `adminUiSdk` config key. Declare menu items, grid columns, mass actions and order view buttons under `adminUi` in `app.commerce.config.ts`; the lib generates `src/commerce-backend-ui-2/ext.config.yaml` and the registration action from it during `pre-app-build`. Don't hand-write either. (The public Admin UI SDK docs still describe `backend-ui/1` — that's the pre-SDK path.)

- **A `.d.ts` that augments a package must import it first.** Without a top-level `import`/`export` the file is a global script, so `declare module 'pkg'` declares an _ambient_ module that replaces the package's real types instead of merging with them — e.g. `Logger('name')` then fails with "This expression is not callable".

  ```ts
  // Good — a module augmentation
  import '@adobe/aio-lib-core-logging';

  declare module '@adobe/aio-lib-core-logging' {
    export type LogLevel = 'error' | 'warn' | 'info';
  }
  ```

## Workflow

- Whenever the user says "No" or corrects an approach, update this file with the relevant rule so the same mistake is not repeated.
- **Never reference client apps or client repositories** (by name, path or ticket) in anything that lands in this repo: version plans, commit messages, PR descriptions, READMEs, code comments. This is a public package; describe the change on its own terms.
- After completing a task, search for and update any related documentation (READMEs, docs/ files, CLAUDE.md) that references the modified code before offering to commit. For larger features, treat this as an implicit final step.
- Always run `/review` before creating a Pull Request.
- Every PR that changes files under `packages/*` needs a version plan in `.nx/version-plans`, including internal refactors with no consumer-visible change (use `patch` for those). Create one with `yarn release-plan` if the branch doesn't already have one. PRs that only touch root or CI files (`.gitignore`, workflows, `nx.json`, root `package.json` / `yarn.lock`, docs outside `packages/`) don't need one: `nx release plan:check` only requires plans for release projects the changed files belong to. The release workflow fails a `release-pr/*` branch holding more than one version plan (plans merged to `main` from several PRs must be combined there first), so keep at most one per branch; for work split across several tickets or commits, create the plan in the final one, not per ticket.
- **A version plan's bump is applied literally, even on `0.x` packages.** `nx.json` turns off Nx's `adjustSemverBumpsForZeroMajorVersion`, so `minor` on `0.5.11` gives `0.6.0` (not `0.5.12`) and `major` gives `1.0.0`. Pick the keyword for the version you want to publish; never write `major` on a `0.x` package unless the release should be `1.0.0`.
- Always create Pull Request using provided `pull_request_template.md`.
- **Keep commit messages concise, with no `Co-Authored-By` line.** A short subject plus at most a line or two of why; the version plan carries the details of what changed.
