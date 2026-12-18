# Nx App Builder

The `@aligent/nx-appbuilder` package provides Nx generators for Adobe App Builder development. It scaffolds a workspace shell and individual App Builder apps inside an Nx monorepo, wired up against Aligent's `@adobe/aio-sdk` / `@adobe/aio-commerce-lib-*` conventions.

## Generators

### Preset Generator

The preset generator initialises a new App Builder monorepo. It is invoked indirectly via either `@aligent/create-workspace` (the Aligent-flavoured wrapper) or vanilla `create-nx-workspace`, and produces the workspace shell only — apps are added afterwards with the `app` generator.

#### Usage

```bash
# Recommended: the Aligent wrapper. Requires corepack to be enabled.
npx @aligent/create-workspace@latest --preset=@aligent/nx-appbuilder

# Or directly via create-nx-workspace (will prompt for nodeVersion if omitted):
npx create-nx-workspace@latest --preset=@aligent/nx-appbuilder
```

> The `@aligent/create-workspace` wrapper calls `create-nx-workspace` under the hood, prompts for the preset's options (workspace name, target Node.js version), and removes the npm-bootstrap artefacts (`package-lock.json`, `node_modules`, `.nx`) afterwards so the workspace is ready for `yarn install`.

#### Options

| Option | Type   | Required | Default | Description                                                                                                   |
|--------|--------|----------|---------|---------------------------------------------------------------------------------------------------------------|
| `name` | string | Yes      | -       | Workspace name (kebab-case). Used as the `@aligent/<name>` npm package name and the workspace directory name. |

#### Post-generation setup

After running the preset generator, configure the npm registry token before the first `npm install`:

- **`NPM_TOKEN`** — the generated `.npmrc` points `@aligent` at `https://npm.corp.aligent.consulting/` and reads `${NPM_TOKEN}` for auth. Generate a token by signing in to the registry with your GitHub account, then export it in your shell:

  ```bash
  export NPM_TOKEN=<your-token>
  ```

#### What it creates

The preset generator scaffolds:

- **Root configuration files**:
  - `package.json` - Workspace manifest with `lint` / `check-types` / `test` / `build` scripts (affected + run-many variants), plus `@parcel/resolver-default.packageExports: true`. Parcel reads plugin config from the project root (the nearest lockfile), so the same block in an app's own `package.json` is ignored inside a workspace — and without it an admin UI app's web build can't resolve `#app.commerce.config`.
  - `nx.json` - Nx workspace configuration with cached `lint` / `check-types` / `test` / `build` target defaults. `installation.version` is the floor of the `nx` pin in the preset's `template-package/package.json`, so the Nx self-installer starts on the version the workspace declares
  - `.npmrc` - Aligent private registry configuration
  - `.nvmrc` - Pinned Node.js version (v22)
  - `.gitignore` - Standard ignores for Node, Nx, Parcel and Adobe AppBuilder
  - `prettier.config.mjs` - Workspace formatting defaults. Load-bearing for the `app` generator: Nx's `formatFiles()` resolves Prettier config from the workspace root on disk, so without this every generated app would be written at Prettier's 2-space/80-column defaults and then fail its own `npm run lint`.
  - `README.md` - Workspace-level usage guide

The preset does **not** scaffold any apps — see the `app` generator below.

### App Generator

The app generator creates a new Adobe App Builder app inside an existing workspace. The generator drives a series of prompts (or accepts CLI flags) that toggle which feature subtrees are rendered into the new app's directory.

#### Usage

```bash
npx nx g @aligent/nx-appbuilder:app <app-name>
```

Pass any of the feature flags below to skip the corresponding prompt, e.g.:

```bash
npx nx g @aligent/nx-appbuilder:app my-app \
    --hasAdminUI=true \
    --parentMenu=sales \
    --hasCommerceWebhooks=true
```

#### Options

| Option                  | Type    | Required | Default            | Description                                                                                                                                                 |
|-------------------------|---------|----------|--------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `name`                  | string  | Yes      | -                  | App name (kebab-case). Used as the directory name and the suffix of the `@aligent/<name>` package name.                                                     |
| `description`           | string  | No       | `<displayName> (Adobe App Builder app)` | Short description of the app (at most 255 characters), used in `package.json`, the generated README and `app.commerce.config.ts`. Blank counts as omitted, since `@adobe/aio-commerce-lib-app` rejects an empty description. |
| `displayName`           | string  | No       | Title-cased `name` | Human-readable display name used in `app.commerce.config.ts` and the generated README: at most 50 characters, using only letters, digits, spaces and `_ . : ( ) - , @ /` (the Adobe I/O Events label pattern, since it also names the event providers). Blank counts as omitted; anything else `@adobe/aio-commerce-lib-app` would reject, given or derived from a long `name`, fails generation instead of the build. |
| `hasAdminUI`            | boolean | No       | `false`            | Generates the Commerce backend UI extension (`commerce/backend-ui/2`) — a custom admin page and menu item, declared via `adminUi` in `app.commerce.config.ts`. |
| `parentMenu`            | enum    | No       | `none`             | Commerce admin menu the app's menu item sits under. One of `sales`, `catalog`, `customers`, `marketing`, `content`, `reports`, `stores`, `system`, `none` (top-level). Only used when `hasAdminUI=true`; prompted if omitted. |
| `hasBusinessConfig`     | boolean | No       | `false`            | Generates the Commerce configuration extension (`commerce/configuration/1`) — merchant-facing fields under Stores → Configuration.                          |
| `hasCommerceWebhooks`   | boolean | No       | `false`            | Adds a `webhooks` section to `app.commerce.config.ts` for binding Commerce extensibility hooks to runtime actions.                                          |
| `hasEvents`             | boolean | No       | `false`            | Generates a sample event handler under `src/actions/` and an `eventing` block in `app.commerce.config.ts` for Commerce + external event subscriptions. Implies the commerce lib. |
| `hasRestActions`        | boolean | No       | `false`            | Generates a sample REST action under `src/actions/` and registers it in the runtime manifest.                                                               |
| `hasScheduledActions`   | boolean | No       | `false`            | Generates a sample cron-triggered action under `src/actions/` along with the `triggers` and `rules` entries that fire it.                                   |
| `hasCustomInstallSteps` | boolean | No       | `false`            | Generates an `installation` block in `app.commerce.config.ts`, a TypeScript sample step under `scripts/install/`, and the extensibility extension's webpack config that compiles it. |

> Setting `hasAdminUI`, `hasBusinessConfig`, `hasCommerceWebhooks`, `hasEvents` or `hasCustomInstallSteps` automatically pulls in the `commerce-extensibility` subtree and the `@adobe/aio-commerce-lib-*` dependencies (event subscriptions and install steps are declared in `app.commerce.config.ts` and provisioned or run by the lib, so they imply it).

#### What it creates

The app generator always renders a **base** subtree into `<app-name>/`:

- **App-level files**:
  - `app.config.yaml` - App Builder manifest with the runtime package, action declarations, triggers and rules (composed from the selected flags)
  - `package.json` - Pinned dependencies and `lint` / `lint:fix` / `check-types` / `test` scripts (per-target variants for actions, web and tests). Apps are ESM (`"type": "module"`) — `@adobe/aio-commerce-lib-app` emits ESM into each extension's `.generated/`, which cannot load under CommonJS, so custom install-step scripts must be ESM too.
  - `package.json` `nx.targets` block - declares the custom `check-types` and `deploy` targets; `lint` and `test` are inferred by the `@nx/eslint/plugin` and `@nx/vitest` plugins from `eslint.config.mjs` and `vitest.config.ts`
  - `tsconfig.json` / `tsconfig.base.json` - TypeScript project config. The base overrides the preset's `Node16` resolution with `module: ESNext` / `moduleResolution: Bundler`, since every scope is bundled (webpack/esbuild for actions, Parcel for web-src) and `Node16` would demand explicit extensions on every relative import. The root project is the catch-all for everything the per-area projects miss — `global-types`, `vitest.config.ts`, shared code under `src/lib/`, `app.commerce.config.ts` when a commerce flag is set, and `scripts/install/*.ts` when `hasCustomInstallSteps` is set. `app.commerce.config.ts` matters most: `adminUi` there drives the whole backend-ui/2 extension, so it needs to fail `check-types` rather than the build.
  - `package.json` `postinstall` (commerce apps only) - `[ -f .env ] && npx aio-commerce-lib-app hooks postinstall || true`, which regenerates `.generated/` right after install so a fresh clone is buildable without waiting for the first deploy. `aio-commerce-lib-app init` writes this script itself, but nothing else in the lib does, and this generator scaffolds `app.commerce.config.ts` directly rather than going through `init`. The `.env` guard keeps `npm install` working in CI, where no workspace is selected.
  - `eslint.config.mjs` / `prettier.config.mjs` - Lint and formatter config (`@aligent/ts-code-standards`). The eslint preset is `react` when `hasAdminUI=true` and `base` otherwise, so action-only apps don't load the React/JSX/a11y rules. The prettier config restates `tabWidth` / `printWidth` explicitly to match `.editorconfig`: `eslint-plugin-prettier` resolves config with `editorconfig: true` and Nx's `formatFiles()` does not, so leaving them implicit makes a freshly generated app fail its own `npm run lint`.
  - `vitest.config.ts` - Vitest config
  - `webpack-config.cjs` - App-root fallback webpack config that sets `experiments.typescript: false`. webpack ≥ 5.109 defaults that experiment to `"auto"`, which activates built-in TypeScript on Node ≥ 22.6 for any scope with no TS loader registered — and built-in TS then fails to resolve the `tsconfig` that some plain-JS transitive dependencies ship, breaking the SDK-generated `commerce/*` extension builds. `src/actions/webpack-config.cjs` still wins for the `application` scope.
  - `.editorconfig`, `.nvmrc`, `.gitignore`, `README.md`. The `.gitignore` covers `src/*/.generated/` (everything `@adobe/aio-commerce-lib-app` writes during `pre-app-build`) and the generated action-URL registry.

- **Action and test scaffolding**:
  - `src/actions/tsconfig.json` - TypeScript config for the App Builder actions
  - `src/actions/webpack-config.cjs` - Webpack config used by the `aio` CLI to compile actions via `esbuild-loader` (targets the workspace's Node major)
  - `tests/tsconfig.json` - TypeScript config for the test suite
  - `hooks/check-action-types.sh` - Wired as the application-level `pre-app-build` hook in `app.config.yaml` so the action TypeScript is type-checked before every deploy. Custom (non-Adobe) actions also live under `application.runtimeManifest` in `app.config.yaml`; the scaffolded `ext.config.yaml` files are left for Adobe-generated content only. Every `hooks/*.sh` is written with the executable bit set — `generateFiles` doesn't carry a template's mode, and `aio` invokes these as `./hooks/foo.sh`.
  - `global-types/@adobe/<pkg>/index.d.ts` - Local module augmentations for the targeted Adobe libs. Currently augments `@adobe/aio-lib-core-logging` with a strict `LogLevel` string-literal union; the layout mirrors `node_modules/` so additional augmentations can be dropped in alongside. Each file must open with an `import` of the package it augments — without a top-level import/export the file is a global script and `declare module` becomes an *ambient* declaration that replaces the package's real types instead of merging with them. (An ambient declaration is the right tool when the module genuinely doesn't exist yet — see `#app.commerce.config` below.)

- **Root updates**:
  - Adds `<app-name>` to the root `package.json` workspaces array
  - When `hasAdminUI=true`, merges `@parcel/resolver-default.packageExports: true` into the root `package.json` if it isn't already set (see the preset notes above — workspaces created before the preset wrote it need this for the web build to resolve `#app.commerce.config`)

Additional subtrees are layered on top depending on the selected flags:

| Flag                                                            | Subtree rendered                          | Notable additions                                                                                                                                                                                                                                                        |
|-----------------------------------------------------------------|-------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| any commerce-lib flag                                           | `commerce-extensibility/`                 | `app.commerce.config.ts`, `install.yaml`, `commerce/extensibility/1` extension config and its `custom-actions.yaml` (see [Where actions are declared](#where-actions-are-declared)); pulls in `@adobe/aio-commerce-lib-app` / `-config`. |
| `hasAdminUI`                                                    | `commerce-backend-ui/`                    | React 19 + Spectrum S2 admin UI under `src/commerce-backend-ui-2/`. See [Admin UI](#admin-ui-commercebackend-ui2) below.                                                                                                                                                 |
| `hasBusinessConfig`                                             | `commerce-config/`                        | `commerce/configuration/1` extension config wired into `app.commerce.config.ts`; adds a `businessConfig.schema` block to `app.commerce.config.ts` with one placeholder field, since the lib rejects an empty schema.                                                      |
| `hasCommerceWebhooks`                                           | `commerce-webhooks/`                      | `src/actions/webhook-sample.ts` (replying via `ok(successOperation())` from `@adobe/aio-commerce-lib-webhooks/responses`, which is added as a dependency) declared in `src/commerce-extensibility-1/custom-actions.yaml`, plus a `webhooks` section in `app.commerce.config.ts` bound to it. The lib rejects an empty `webhooks` list, so the sample is live — replace it, or switch it to an external `url`. |
| `hasRestActions`                                                | `rest-actions/`                           | `src/actions/rest-sample.ts` registered as a web action in `app.config.yaml`.                                                                                                                                                                                            |
| `hasEvents`                                                     | `events/`                                 | `src/actions/handle-sample-event.ts` declared in `src/commerce-extensibility-1/custom-actions.yaml`, sample Commerce + external event subscriptions bound to it; pulls `@adobe/aio-lib-events` into the app's dependencies.                                                                                                                         |
| `hasScheduledActions`                                           | `scheduled/`                              | `src/actions/cron-sample.ts` plus the `triggers`/`rules` entries that fire it on a cron schedule.                                                                                                                                                                        |
| `hasCustomInstallSteps`                                         | `install-steps/`                          | `scripts/install/sample-step.ts` (via `defineCustomInstallationStep`, documenting both the plain-function and `install`/`uninstall` object forms), an `installation.customInstallationSteps` entry in `app.commerce.config.ts`, and `src/commerce-extensibility-1/webpack-config.cjs`, which registers the TS loader that compiles the step into the generated installation action. |

#### Example

```bash
# Standalone backend integration with REST actions and scheduled jobs
npx nx g @aligent/nx-appbuilder:app order-sync \
    --hasRestActions=true \
    --hasScheduledActions=true

# Commerce admin UI with business configuration and webhook bindings
npx nx g @aligent/nx-appbuilder:app loyalty-rules \
    --hasAdminUI=true \
    --parentMenu=customers \
    --hasBusinessConfig=true \
    --hasCommerceWebhooks=true
```

### Where actions are declared

`@adobe/aio-commerce-lib-app` 2.3+ checks every action reference in `app.commerce.config.ts` during `pre-app-build`, and only accepts it if the action is declared in the extension that uses it. Each reference must be `<package>/<action>` in that extension's `runtimeManifest`, and its `function` file must exist. Webhook actions must also be web actions. Actions under `application` in `app.config.yaml` don't count, so the generated app splits its actions like this:

| Referenced by                                                  | Declared in                                                            |
|----------------------------------------------------------------|------------------------------------------------------------------------|
| `webhooks[].runtimeAction`, `eventing.*.events[].runtimeActions` | `src/commerce-extensibility-1/custom-actions.yaml`, package `extensibilityPackageName` (e.g. `myAppExtensibility`) |
| `adminUi` (grid columns, mass actions, view buttons)           | `commerce/backend-ui/2` — not scaffolded; the seeded `ext.config.yaml` explains how to add its own `custom-actions.yaml` |
| nothing (REST endpoints, cron jobs)                            | `application` in `app.config.yaml`, package `runtimePackageName`       |

`custom-actions.yaml` is pulled into the extension's `ext.config.yaml` with `$include: ./custom-actions.yaml` directly under `runtimeManifest.packages`. Because the lib edits `ext.config.yaml` in place, and only touches its own `app-management` package, the include survives regeneration. The rest of the file is still the lib's. Some constraints follow from how the aio config loader merges an `$include`: shallowly, with the keys beside it taking precedence.

- **The include has to sit at `packages` level.** Placed higher, the file's own `runtimeManifest` key would replace the included one.
- **A package can't be split across both files.** A package declared in both is not merged: the `ext.config.yaml` copy wins and the included one is dropped silently. That's why the app's own actions get a package of their own rather than joining `app-management`.
- **Each package owns its `inputs`.** Nothing is inherited from the `application` package.
- **`function` paths are relative to `custom-actions.yaml`** (`../actions/<name>.ts`). The webpack config is still found by walking up from the action's own folder, so these actions build with `src/actions/webpack-config.cjs` like the rest.

When no action is referenced yet, `custom-actions.yaml` holds `{}`: `$include` rejects a file that doesn't load as an object, which a comment-only file doesn't.

### Admin UI (`commerce/backend-ui/2`)

`@adobe/aio-commerce-lib-app` 1.8.0 removed `commerce/backend-ui/1` support and the `adminUiSdk` config key outright. Admin UI now lives at **`commerce/backend-ui/2`** under `src/commerce-backend-ui-2/`, and the extension itself — `ext.config.yaml`, the registration action, any worker-process declarations — is generated by the lib's `pre-app-build` hook from the **`adminUi`** key in `app.commerce.config.ts`. The generator seeds `ext.config.yaml` (because `app.config.yaml`'s `$include` is resolved before any hook runs) and otherwise leaves that file to the lib.

Beyond `adminUi.menu`, the section also accepts `order`, `product` and `customer` keys for grid columns, mass actions and order view buttons, and (lib 2.0+) an `acl` key for custom ACL resources — see the [lib's usage guide](https://github.com/adobe/aio-commerce-sdk/blob/main/packages/aio-commerce-lib-app/docs/usage.md). The generated menu item sets `aclProtected: true`, so Commerce creates a per-app ACL resource and admins can grant or deny the page per role.

**Why the generator ships a `web-src`.** The lib will scaffold `web-src` itself, but only when `web-src/index.html` is absent — and that same code path writes `web-src/tsconfig.json` unconditionally, which would overwrite ours. Shipping `index.html` makes `generateWebSrc()` return early, so the `@aligent/ts-code-standards` config and the helpers below survive. The trade-off is that the generator also has to declare what the lib's `prepareWebSourcePackage()` would have added: the web dependencies (`react`, `react-dom`, `@react-spectrum/s2`, `@adobe/aio-commerce-lib-admin-ui`), the `#web/*` subpath alias, and the Parcel `manualSharedBundles` / `packageExports` blocks. All of those live in `compose-package-json.ts`.

What lands under `src/commerce-backend-ui-2/web-src/`:

- `src/app.tsx` - The whole bootstrap. `createExtensionApp()` from `@adobe/aio-commerce-lib-admin-ui/web` handles UIX registration, shared-context attach, routing and the Spectrum provider, replacing the hand-rolled `ExtensionRegistration` / `AdobeRuntimeContextProvider` / `PageContextProvider` components the generator used to ship. Read IMS credentials with `useIms()`.
- `src/pages/main-page.tsx` - The page opened from the admin menu item.
- `src/lib/callAction.ts`, `src/hooks/useAppBuilderAction.ts`, `src/hooks/useLazyAppBuilderAction.ts`, `src/types/ActionName.ts` - Typed action invocation. `useAppBuilderAction` injects the host's IMS credentials from `useIms()` and holds the request until they arrive, so actions annotated `require-adobe-auth: true` don't get an unauthenticated first call.
- `tsconfig.json` - Extends `@aligent/ts-code-standards/tsconfigs-react` with `module: Preserve` / `moduleResolution: Bundler`. Bundler resolution is what lets TypeScript resolve the `#web/*` and `#app.commerce.config` package.json import aliases, so there is no `paths` mapping.
- `src/web-env.d.ts`, `src/action-urls.generated.json.d.ts` - Ambient declarations for imports that only exist after a build (`.generated/` and the action registry are both gitignored), so `check-types` passes on a fresh clone.

**The `#app.commerce.config` alias.** `aio-commerce-lib-app` adds this to `package.json` on every `pre-app-build`, pointing at `src/commerce-extensibility-1/.generated/app.commerce.config.js`. The path is the same whichever branch runs — a bundled module for dynamic schemas or named exports, a re-export of the static manifest otherwise. It exists for the actions the lib itself generates, and both reference apps confirm it: nothing hand-written imports it.

If app code does import it, the fix is an ambient declaration under `global-types/`, **not** a hand-added `package.json` entry. The alias target is gitignored, so before the first build TypeScript resolves it to a missing file and reports `Cannot find module` regardless of what `imports` says. `web-src/src/web-env.d.ts` does exactly this for the admin UI shell; the generated app README shows the equivalent for actions.

**Action URL registry.** `aio app build` writes a `config.json` per extension containing only *that* extension's action URLs — and a `backend-ui/2` extension has no web actions of its own, so actions declared under `application.runtimeManifest` are invisible to the UI. `scripts/generate-action-registry.mjs` (wired in as a `pre-app-build` hook) instead derives each web action's URL from `app.config.yaml` plus the runtime namespace that `aio app use` writes to `.env`, and writes the map to `web-src/src/action-urls.generated.json` for `callAction` to read. It deliberately does not shell out to `aio app get-url --json`: that command throws for any app whose backend-ui extension declares no actions, which is exactly the shape of a `backend-ui/2` extension. The script loads the config with `coalesce` from `@adobe/aio-cli-lib-app-config` — the loader `aio` and the lib use — so `$include`s merge exactly as at build time, then walks every action in the application scope and every extension's `runtimeManifest` (action by action, since a package such as `app-management` can be declared in several extensions), honours `AIO_runtime_apihost` for non-default runtimes, includes only actions declared `web: 'yes'` / `'raw'`, and fails loudly rather than writing an empty registry if no workspace is selected. Its behaviour is pinned by `src/generators/app/lib/generate-action-registry.spec.ts`, which runs the template against a throwaway app directory.

**Web-src support files.** `@adobe/aio-commerce-lib-app` 2.0 treats `web-src/.babelrc` (an environment-aware `@babel/preset-react` config) as a required support file and will write it — and install `@babel/core` / `@babel/preset-react` — during `pre-app-build` if they're missing. The generator ships both up front so a deploy never mutates `package.json`. The seeded `ext.config.yaml` also carries the `pre-app-dev` / `pre-app-run` hooks the lib generates, which reset `NODE_ENV` in `.env` so `aio app dev` / `run` build in development mode.

**Hooks.** `useLazyAppBuilderAction` reads the host's IMS credentials with `useIms()` and attaches them to every call, exposes `isReady` so callers can gate on the credentials having arrived, keeps `invoke` referentially stable across renders, and surfaces a clear error if the host never provides credentials. `useAppBuilderAction` layers auto-invoke-on-mount over it.

### App Builder guardrails

The generated `eslint.config.mjs` ships four rules on top of `@aligent/ts-code-standards`. Each was added to head off a pattern that has repeatedly bitten App Builder apps:

| Rule                                           | Scope               | Why                                                                                                                                                                                                                                                                  |
|------------------------------------------------|---------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `no-restricted-imports` on `@adobe/aio-sdk`    | `src/**/*.{ts,tsx}` | The umbrella `@adobe/aio-sdk` re-exports every sub-SDK (Files, State, Events, Target, Analytics, ...). Import the targeted lib instead — `@adobe/aio-lib-core-logging` for Logger, `@adobe/aio-lib-core-config` for Config, `@adobe/aio-lib-events` for Events, etc. |
| `@typescript-eslint/no-non-null-assertion`     | `src/**/*.{ts,tsx}` | `x!` silently swallows runtime null/undefined, which surfaces as opaque action 500s. Aligns with the workspace's `CLAUDE.md` rule.                                                                                                                                   |
| `@typescript-eslint/prefer-nullish-coalescing` | `src/**/*.{ts,tsx}` | `params.MAX_RETRIES \|\| 3` treats a valid `0` as missing and forces the fallback; `??` only triggers on null/undefined, preserving legitimate falsy values (`0`, `false`, `''`).                                                                                    |
| `no-restricted-syntax` (`process.env`)         | `src/**/actions/**` | App Builder routes runtime configuration through OpenWhisk `params`; `process.env` is not reliably propagated between activations. Read from `params` (declared under `inputs:` in `app.config.yaml`) instead.                                                       |

To loosen any rule for a specific case, override it in the same `eslint.config.mjs` (later config blocks win); to disable globally, remove the entry from the block.

Because the umbrella import is banned, the generator no longer ships `@adobe/aio-sdk` as a dep. Instead it pins `@adobe/aio-lib-core-logging` unconditionally (used by every sample action) and `@adobe/aio-lib-events` only when `--hasEvents=true`. Add additional targeted libs (`@adobe/aio-lib-state`, `@adobe/aio-lib-files`, `@adobe/aio-lib-core-config`, ...) to your generated app's `package.json` as the action code that uses them is added.

## Project Structure

After running the preset generator and adding one or more apps, your workspace will look like:

```
my-workspace/
├── my-app/
│   ├── src/
│   │   ├── actions/
│   │   │   ├── tsconfig.json
│   │   │   └── ...               # rest / event / cron action samples (per flag)
│   │   ├── commerce-backend-ui-2/  # only if hasAdminUI
│   │   ├── commerce-configuration-1/  # only if hasBusinessConfig
│   │   └── commerce-extensibility-1/  # only if any commerce-lib flag (ext.config.yaml + custom-actions.yaml)
│   ├── tests/
│   ├── hooks/
│   ├── global-types/
│   ├── scripts/install/          # only if hasCustomInstallSteps
│   ├── app.config.yaml
│   ├── app.commerce.config.ts    # only if any commerce-lib flag
│   ├── install.yaml              # only if any commerce-lib flag
│   ├── webpack-config.cjs
│   ├── package.json              # includes nx.targets for check-types and deploy
│   └── ...
├── nx.json
├── package.json
├── prettier.config.mjs
├── .npmrc
└── .nvmrc
```

## Development

### Building

```bash
yarn nx build nx-appbuilder
```

The `@nx/js:tsc` build executor compiles `src/**/*.ts` to `dist/src/` and copies the templates under `src/generators/<gen>/files/` verbatim. Template files use the `.template` suffix (e.g. `app.commerce.config.ts.template`) so they aren't picked up by lint or `tsc`; `@nx/devkit`'s `generateFiles` strips the suffix at generation time.

#### Dependency version pins

Each generator reads the npm version specs it injects into generated files from a real `package.json` at `src/generators/<gen>/template-package/package.json`:

- `preset/template-package/package.json` pins the workspace-level devDeps (`nx`, `@nx/*` plugins, `eslint`, `prettier`, `typescript`, `vitest`, `@aligent/ts-code-standards`).
- `app/template-package/package.json` pins the per-app deps (`@adobe/aio-*`, React + Spectrum, lint/test tooling, etc.).

Both files are tracked by Dependabot (see `.github/dependabot.yml`) so version bumps land via PR. To add a new pin, add it to the relevant template-package and reference it from `pickVersions()` in `preset.ts` / `compose-package-json.ts`. The shared helper at `src/generators/helpers/template-package.ts` enforces that every requested key exists in the template file, so missing pins fail loudly at runtime.

Three pins are coupled and should move together:

- **`eslint` must match across both files**, since npm workspaces hoists a single copy. The ceiling is set by `@aligent/ts-code-standards`, whose bundled `eslint-plugin-react@7` calls the `context.getFilename()` API that ESLint 10 removed. `ts-code-standards@5.0.1` wraps the plugin in `fixupPluginRules` from `@eslint/compat`, which is what makes ESLint 10 viable — on 5.0.0 or earlier, any app using the `react` preset (i.e. `hasAdminUI`) dies with `contextOrFilename.getFilename is not a function`.
- **`typescript` is floored by `@adobe/aio-commerce-lib-app`**, which since 1.10.0 optionally peers `typescript ^6.0.3`; pairing it with a `^5` pin fails `npm install` with `ERESOLVE`. It's also ceilinged by `typescript-eslint@8` (`>=4.8.4 <6.1.0`), so TypeScript 7 is not yet reachable even though it has shipped.
- **`baseUrl` must stay out of the generated tsconfigs.** TypeScript 6 reports it as deprecated (TS5101) and 7 drops it, so `paths` entries carry their prefix explicitly and resolve relative to the config that declares them.

### Running tests / lint / type-check

```bash
yarn nx test nx-appbuilder
yarn nx lint nx-appbuilder
yarn nx typecheck nx-appbuilder
```

### Local testing

To try the generator locally against a sibling workspace without publishing:

```bash
# In the consumer workspace:
npm install --save-dev /absolute/path/to/packages/nx-appbuilder
npx nx g @aligent/nx-appbuilder:app my-app
```

Or use the local Verdaccio registry — see the root `README.md` for the `nx local-registry` workflow.

## License

MIT
