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

| Option        | Type    | Required | Default   | Description                                                                       |
| ------------- | ------- | -------- | --------- | --------------------------------------------------------------------------------- |
| `name`        | string  | Yes      | -         | The name of the project/application (alphanumeric and dashes only)                |
| `nodeVersion` | string  | No       | `24.11.0` | The target Node.js version for the project (must be valid semver, e.g., 22.10.0)  |
| `example`     | boolean | No       | `false`   | Generate example code with sample resources                                       |
| `appConfig`   | boolean | No       | `false`   | Generate an AWS AppConfig Application for runtime configuration and feature flags |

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
  - `tsconfig.json` - Root TypeScript configuration
  - `nx.json` - Nx workspace configuration
  - `package.json` - Project dependencies and scripts. Includes [`@aws-lambda-powertools/parameters`](https://docs.aws.amazon.com/powertools/typescript/latest/features/parameters/) by default, with the AWS SDK clients its providers need, so services can read SSM Parameter Store, Secrets Manager and AppConfig values at runtime without adding a package first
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
  - With `appConfig`:
    - `src/app-config.ts` - `SharedAppConfig`, which creates the stage's AppConfig Application and one instant (no bake) deployment strategy. `SharedInfraProps` passes their IDs to service stacks as `appConfigApplicationId` and `appConfigInstantStrategyId`
    - `src/service-app-config.ts` - `ServiceAppConfig`, which gives a service its own Environment and hosted freeform JSON profiles, each seeded once from `app-config/<service>/<profile>.json` and validated by the JSON Schema beside it. A create-only custom resource (`src/handlers/app-config-seed.ts`, bundled by CDK's `NodejsFunction`) publishes and deploys the seed with the instant strategy and never overwrites a value changed in the console
    - `src/index.spec.ts`, `src/service-app-config.spec.ts`, `src/handlers/app-config-seed.spec.ts`, `src/app-config-seeds.spec.ts` and `vite.config.mjs` - CDK template assertions, seed handler tests and a check of every seed file against its schema, run by the workspace's `yarn test`
    - The README also covers deployment strategies, how operators change a value and which values belong in `src/config.ts`, AppConfig or Secrets Manager
    - `nx.json` turns the service generator's `appConfig` option on by default, and `package.json` adds the dev dependencies the AppConfig code and tests need (`@aws-sdk/client-appconfig`, `esbuild`, `ajv`, `ajv-draft-04`, `aws-sdk-client-mock`)

### Service Generator

The service generator creates a new CDK service within the `services/` folder of your existing CDK project. Each service is configured as a separate package with its own build configuration and testing setup.

#### Usage

```bash
yarn nx g @aligent/nx-cdk:service <service-name>

# Or simply (since the generator name is unique):
yarn nx g service <service-name>
```

#### Options

| Option      | Type    | Required | Default | Description                                                                                                                                       |
| ----------- | ------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`      | string  | Yes      | -       | The name of the service (cannot contain 'Stack' or 'Service' in the name)                                                                         |
| `example`   | boolean | No       | `false` | Generate example code with sample resources                                                                                                       |
| `appConfig` | boolean | No       | `false` | Give the service an AppConfig Environment and a seeded freeform profile. Defaults to `true` in workspaces generated with the preset's `appConfig` |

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

- **With `appConfig`**:
  - `src/index.ts` creates a `ServiceAppConfig` with a `<service>-settings` freeform profile
  - `libs/infra/app-config/<service>/settings.json` and `settings.schema.json` - the profile's seed and its JSON Schema validator
  - The service README describes the profile and how to change its value

- **Application updates**:
  - Adds the stack to the main CDK application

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

| Option        | Type    | Required | Default | Description                                     |
| ------------- | ------- | -------- | ------- | ----------------------------------------------- |
| `name`        | string  | Yes      | -       | The name of the service to remove               |
| `forceRemove` | boolean | No       | `false` | Skip dependency check when removing the project |

#### Dependency check

Before removing anything, the generator refuses to continue if another project (for example another service importing this one) depends on the service, and names those projects in the error. The main `application` is not counted, because the generator removes its references to the service itself. Pass `--forceRemove` only when you know the remaining dependents are safe to break or you will fix them by hand.

#### What it does

The remove generator performs the following cleanup:

- **Application updates**:
  - Removes the service's import declaration from `application/lib/service-stacks.ts`
  - Removes the stack instantiation from the `ApplicationStage` constructor
  - Removes the service from `application/package.json` `bundleDependencies`

- **Root updates**:
  - Removes the service from the root `tsconfig.json` references
  - Removes the service from the root `package.json` workspaces (if present)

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
