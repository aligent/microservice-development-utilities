# Nx Cloud Development Kit

The `@aligent/nx-cdk` package provides Nx generators for AWS CDK development. It helps you scaffold new CDK projects and services within an Nx monorepo structure.

## Generators

### Preset Generator

The preset generator initializes a new CDK project with a complete workspace structure, including configuration files, build tools, and an application scaffold. It is invoked indirectly via either `@aligent/create-workspace` (the Aligent-flavoured wrapper) or vanilla `create-nx-workspace`.

#### Usage

```bash
# Recommended: the Aligent wrapper. Requires corepack to be enabled.
npx @aligent/create-workspace@latest --preset=@aligent/nx-cdk

# Or directly via create-nx-workspace (will prompt for nodeVersion if omitted):
npx create-nx-workspace@latest --preset=@aligent/nx-cdk
```

> The `@aligent/create-workspace` wrapper calls `create-nx-workspace` under the hood, prompts for the preset's options (workspace name, target Node.js version), and removes the npm-bootstrap artefacts (`package-lock.json`, `node_modules`, `.nx`) afterwards so the workspace is ready for `yarn install`.

#### Options

| Option        | Type   | Required | Default   | Description                                                                      |
| ------------- | ------ | -------- | --------- | -------------------------------------------------------------------------------- |
| `name`        | string | Yes      | -         | The name of the project/application (alphanumeric and dashes only)               |
| `nodeVersion` | string | No       | `24.11.0` | The target Node.js version for the project (must be valid semver, e.g., 22.10.0) |

#### Post-generation setup

After running the preset generator, review these defaults before committing:

- **AWS profile** — The `pg:synth`, `pg:deploy`, `pg:diff`, and `pg:destroy` scripts in `package.json` use `--profile playground`. This assumes a profile named `playground` exists in your `~/.aws/config`. Update the profile name in the `pg:*` scripts if yours differs.
- **`.github/CODEOWNERS`** — The generated file references Aligent's GitHub teams (`@aligent/microservices`, `@aligent/devops`). Replace these with your organisation's team handles.
- **`libs/infra/src/config.ts`** — Add each external system's non-secret values for every stage you deploy. Any value left as `TODO` fails synth for that stage, so placeholders can't be deployed.

#### What it creates

The preset generator scaffolds:

- **Root configuration files**:
  - `eslint.config.mjs` - ESLint configuration
  - `prettier.config.mjs` - Prettier configuration
  - `vite.config.base.mjs` - Base Vitest configuration
  - `vitest.global.setup.mjs` - Global Vitest setup
  - `tsconfig.json` - Root TypeScript configuration (solution file: `files: []` plus project references)
  - `tsconfig.base.json` - Extends `@aligent/ts-code-standards` and restates `composite`/`declaration`. Nx (24+) only treats the workspace as a TypeScript solution setup — and so infers `typecheck` as `tsc --build` — when the root `tsconfig.json` extends `./tsconfig.base.json` with those options set literally; otherwise it falls back to `tsc --noEmit`, which can't build project references
  - `nx.json` - Nx workspace configuration
  - `package.json` - Project dependencies and scripts
  - `cdk-config.yml` - CDK configuration
  - `LICENSE` - Project license

- **Application folder** (`application/`):
  - `cdk.json` - CDK app configuration
  - `cdk.context.json` - CDK context
  - `bin/main.ts` - CDK app entry point
  - `lib/service-stacks.ts` - Service stacks definition
  - TypeScript configurations (`tsconfig.json`, `tsconfig.spec.json`)

- **Shared infrastructure library** (`libs/infra/`, imported as `@libs/infra`):
  - `src/index.ts` - `SharedInfraStack`, which creates resources shared by every service and passes them to service stacks through `SharedInfraProps`
  - `src/config.ts` - Non-secret, per-stage configuration (plain strings instead of SSM parameters) and the `getStageConfig` helper, which fails synth if a stage is missing or a value is still `TODO`
  - `README.md` - How to add stage config and secrets

### Service Generator

The service generator creates a new CDK service within the `services/` folder of your existing CDK project. Each service is configured as a separate package with its own build configuration and testing setup.

#### Usage

```bash
yarn nx g @aligent/nx-cdk:service <service-name>

# Or simply (since the generator name is unique):
yarn nx g service <service-name>
```

#### Options

| Option    | Type    | Required | Default | Description                                                                                                                                      |
| --------- | ------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`    | string  | Yes      | -       | The name of the service: lowercase kebab-case starting with a letter (e.g. `user-management`, `my-2fa`), and cannot contain 'Stack' or 'Service' |
| `example` | boolean | No       | `false` | Generate example code with sample resources                                                                                                      |

#### What it creates

The service generator creates a new service in `services/<service-name>/` with:

- **Service files**:
  - `src/index.ts` - Service entry point
  - `package.json` - Service-specific dependencies
  - `README.md` - Service documentation
  - `eslint.config.mjs` - ESLint configuration
  - `vite.config.mjs` - Vite configuration (Lambda bundling and Vitest)
  - TypeScript configurations (`tsconfig.json`, `tsconfig.lib.json`, `tsconfig.spec.json`)

- **Root updates**:
  - Adds the service to the root `tsconfig.json` references for proper TypeScript project references
  - Registers the `@nx/vitest` plugin in `nx.json` if the workspace doesn't have it yet, adds `@nx/vitest` at the workspace's `nx` version, and defaults the `test` target to `passWithNoTests`. The plugin infers each service's `test` target from the `test` block in its `vite.config.mjs`; `@nx/vite` doesn't infer one, so workspaces scaffolded before this change had no `test` targets for their services. New workspaces get the plugin from the preset

- **Application updates**:
  - Adds the stack to the main CDK application. If `application/lib/service-stacks.ts` does not exist the generator logs a warning and skips this step, so register the stack manually.

#### Example

```bash
# Create a new service named "user-management" (short form)
yarn nx g service user-management

# Or with the full plugin prefix
yarn nx g @aligent/nx-cdk:service user-management
```

### Remove Service Generator

The remove-service generator cleanly removes a service and all of its references from the project. It reverses the changes made by the service generator, ensuring no dangling imports or references are left behind.

#### Usage

```bash
yarn nx g @aligent/nx-cdk:remove-service <service-name>

# Or simply (since the generator name is unique):
yarn nx g remove-service <service-name>
```

#### Options

| Option        | Type    | Required | Default | Description                                                           |
| ------------- | ------- | -------- | ------- | --------------------------------------------------------------------- |
| `name`        | string  | Yes      | -       | The name of the service to remove (lowercase alphanumeric and dashes) |
| `forceRemove` | boolean | No       | `false` | Skip dependency check when removing the project                       |

#### Dependency check

Before removing anything, the generator refuses to continue if another project (for example another service importing this one) depends on the service, and names those projects in the error. The main `application` is not counted, because the generator removes its references to the service itself. Pass `--forceRemove` only when you know the remaining dependents are safe to break or you will fix them by hand.

#### What it does

The remove generator performs the following cleanup:

- **Application updates**:
  - Removes the service's import declaration from `application/lib/service-stacks.ts`
  - Removes the stack instantiation from the `ApplicationStage` constructor
  - Removes the service from `application/package.json` `bundleDependencies`
  - This step is best-effort: if `application/lib/service-stacks.ts` does not exist, or has no `ApplicationStage` class, the generator logs a warning and carries on, so remove the stack registration by hand. Any import it can still find is removed either way.

- **Root updates**:
  - Removes the service from the root `tsconfig.json` references

- **Service files**:
  - Deletes the entire `services/<service-name>/` directory

#### Example

```bash
# Remove the "user-management" service (short form)
yarn nx g remove-service user-management

# Or with the full plugin prefix
yarn nx g @aligent/nx-cdk:remove-service user-management
```

## Project Structure

After using both generators, your project structure will look like:

```
my-cdk-app/
├── application/
│   ├── bin/
│   │   └── main.ts
│   ├── lib/
│   │   └── service-stacks.ts
│   ├── _internal/
│   │   ├── version-functions-aspect.ts
│   │   ├── nodejs-function-defaults-injector.ts
│   │   ├── step-function-defaults-injector.ts
│   │   ├── log-group-defaults-injector.ts
│   │   └── microservice-checks.ts
│   ├── cdk.json
│   ├── cdk.context.json
│   └── package.json
├── libs/
│   └── infra/
│       ├── src/
│       │   ├── config.ts
│       │   └── index.ts
│       └── package.json
├── services/
│   ├── user-management/
│   │   ├── src/
│   │   │   └── index.ts
│   │   ├── package.json
│   │   └── ...
│   └── payment-processing/
│       ├── src/
│       │   └── index.ts
│       ├── package.json
│       └── ...
├── nx.json
├── package.json
└── tsconfig.json
```

## License

MIT
