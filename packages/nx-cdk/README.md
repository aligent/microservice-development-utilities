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

| Option        | Type    | Required | Default   | Description                                                                             |
| ------------- | ------- | -------- | --------- | --------------------------------------------------------------------------------------- |
| `name`        | string  | Yes      | -         | The name of the project/application (alphanumeric and dashes only)                      |
| `nodeVersion` | string  | No       | `24.11.0` | The target Node.js version for the project (must be valid semver, e.g., 22.10.0)        |
| `example`     | boolean | No       | `false`   | Generate example code with sample resources                                             |
| `appConfig`   | boolean | No       | `false`   | Generate a shared AWS AppConfig Application for runtime configuration and feature flags |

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
  - `vite.config.base.mjs` - Base Vite configuration, with the Vitest settings each service extends
  - `vitest.global.setup.mjs` - Global Vitest setup
  - `tsconfig.json` - Root TypeScript configuration (solution file: `files: []` plus project references)
  - `nx.json` - Nx workspace configuration. Its `typecheck` target default runs `tsc --build --emitDeclarationOnly`, so each project's `tsconfig.json` (including its test files) is checked. Without it, Nx 24 infers `tsc --noEmit` against `tsconfig.lib.json`, which leaves the tests out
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
    - `SharedInfraStack` also creates the stage's AWS AppConfig Application (prefixed by the resource prefix aspect) and passes its ID to service stacks as `appConfigApplicationId`. CDK creates no profiles, versions or deployments; values are added in the console or CLI
    - `src/app-config.ts` (imported as `@libs/infra/app-config`) - `ServiceAppConfig`, which adds a service's AppConfig Environment, named after the service, to the shared Application and exposes its `environmentId`. Its `addReader(fn)` gives a function the AppConfig Lambda extension layer (x86, resolved on every deploy from AWS's public `latest` SSM parameter, the one SSM read in the workspace), the Application and Environment IDs as environment variables, and read permissions scoped to the service's Environment
    - `src/index.spec.ts`, `src/app-config.spec.ts` and `vite.config.mjs` - CDK template assertions for `SharedInfraStack` and `ServiceAppConfig`, run by the workspace's `yarn test`. They fail if the Application's logical ID changes, since renaming its construct id would replace it
    - `nx.json` defaults the service generator's `appConfig` option to `true`, so every new service gets its Environment
    - The README also covers which values belong in `src/config.ts`, AppConfig or Secrets Manager; how to add profiles, versions and deployments in the console or CLI (propagation timing, deployments blocking an Environment during the bake, validators, what's left behind when a service is removed); and how to read values with Powertools `getConfig` (fallbacks, testing without the extension, cold-start cost, extension updates under the `prd` versioning aspect, and what not to do)

### Service Generator

The service generator creates a new CDK service within the `services/` folder of your existing CDK project. Each service is configured as a separate package with its own build configuration and testing setup.

#### Usage

```bash
yarn nx g @aligent/nx-cdk:service <service-name>

# Or simply (since the generator name is unique):
yarn nx g service <service-name>
```

#### Options

| Option      | Type    | Required | Default | Description                                                                                                                                                                    |
| ----------- | ------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`      | string  | Yes      | -       | The name of the service: lowercase kebab-case starting with a letter (e.g. `user-management`, `my-2fa`), and cannot contain 'Stack' or 'Service'                               |
| `example`   | boolean | No       | `false` | Generate example code with sample resources                                                                                                                                    |
| `appConfig` | boolean | No       | `false` | Give the service an AWS AppConfig Environment in the stage's shared Application. Workspaces generated with the preset's `appConfig` option default this to `true` in `nx.json` |

#### What it creates

The service generator creates a new service in `services/<service-name>/` with:

- **Service files**:
  - `src/index.ts` - Service entry point
  - `package.json` - Service-specific dependencies
  - `README.md` - Service documentation
  - `eslint.config.mjs` - ESLint configuration
  - `vite.config.mjs` - Lambda handler bundling (via `@aligent/vite-plugin-handler`) and Vitest configuration
  - TypeScript configurations (`tsconfig.json`, `tsconfig.lib.json`, `tsconfig.spec.json`)
  - With `appConfig`, `src/index.ts` adds the service's AppConfig Environment with `ServiceAppConfig` from `@libs/infra/app-config`, with a comment showing how to give a function read access with `addReader`. The generator fails if the workspace has no `libs/infra/src/app-config.ts` (generated by the preset's `appConfig` option)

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

#### Step Functions execution IDs in logs

Generated services bundle their handlers with the `stepFunctionExecutionId` option of `@aligent/vite-plugin-handler` enabled. When a Step Function passes its execution ID to a Lambda through the Lambda `ClientContext`, every Powertools Logger line the Lambda writes during that invocation gets `stepFunctionExecutionId` and `rootStepFunctionExecutionId` fields, with no handler code changes. Query a single execution's logs with Logs Insights:

```
filter stepFunctionExecutionId = "<execution ARN>"
```

Each Lambda Task in a state machine definition has to send the ID. In JSONata:

```yaml
Arguments:
  FunctionName: ${MyLambda}
  Payload: '{% $states.input %}'
  ClientContext: '{% $base64encode($string({"custom": {"stepFunctionExecutionId": $states.context.Execution.Id}})) %}'
```

- `rootStepFunctionExecutionId` defaults to `stepFunctionExecutionId`.
- For work that runs in a child execution (Distributed Map items, nested `StartExecution`), pass the parent's ID down in the child's input and add it to the `custom` object as `rootStepFunctionExecutionId` so the child's logs group under the top-level execution. See the `@aligent/vite-plugin-handler` README for details.
- The `--example` service includes a working state machine and a handler that logs with a plain `new Logger()`.

##### Adding it to an existing service

Services generated before `@aligent/nx-cdk` 0.11.0 don't have this enabled. To add it:

1. **Upgrade the plugin.** In the workspace root `package.json`, set `"@aligent/vite-plugin-handler": "^0.6.0"` and run `yarn install`. Older versions ignore the option without any warning.

2. **Turn on the option** in `services/<service-name>/vite.config.mjs`:

   ```diff
   - plugins: [handlerBundle('src/runtime/handlers')],
   + plugins: [handlerBundle('src/runtime/handlers', { stepFunctionExecutionId: true })],
   ```

   Services that still have a `rolldown.config.mjs` were generated before the switch to Vite and don't use this plugin. Move them to the `vite.config.mjs` setup first.

3. **Log with Powertools.**
   - Only lines from `Logger` in `@aws-lambda-powertools/logger` get the fields. That includes child loggers and the loggers `@aligent/aws-wrappers` creates. `console.*` output doesn't. Handler code doesn't otherwise change.
   - Workspaces generated before 0.11.0 don't list the logger as a dependency. Add `"@aws-lambda-powertools/logger": "^2.36.0"` to the root `dependencies` if it's missing.

4. **Send the ID from each Lambda Task** in the state machine definition. The Task has to use the `lambda:invoke` integration:

   ```yaml
   MyStep:
     Type: Task
     Resource: arn:aws:states:::lambda:invoke
     Arguments:
       FunctionName: ${MyLambda}
       Payload: '{% $states.input %}'
       ClientContext: '{% $base64encode($string({"custom": {"stepFunctionExecutionId": $states.context.Execution.Id}})) %}'
     Output: '{% $states.result.Payload %}'
   ```

   - If the Task uses the function ARN directly (`Resource: ${MyLambda}`), it can't send a `ClientContext`. Change it to the form above. `lambda:invoke` wraps the response in `{ Payload, StatusCode, ... }`, so keep the `Output` line or the next state receives a different shape.
   - `${MyLambda}` is filled in by `StepFunctionFromFile` when the function is passed in `lambdaFunctions`. That prop also grants the state machine permission to invoke it:

     ```ts
     new StepFunctionFromFile(this, 'MyStepFunction', {
         baseDir: import.meta.dirname,
         filepath: 'infra/stepfunctions/my-step-function.yml',
         lambdaFunctions: [myLambda],
     });
     ```

   - For JSONPath definitions (no `QueryLanguage: JSONata`), build the JSON with `States.Format` and use `OutputPath: $.Payload`:

     ```yaml
     Parameters:
       FunctionName: ${MyLambda}
       Payload.$: $
       ClientContext.$: "States.Base64Encode(States.Format('\\{\"custom\":\\{\"stepFunctionExecutionId\":\"{}\"\\}\\}', $$.Execution.Id))"
     OutputPath: $.Payload
     ```

5. **Deploy and check.** Start an execution, then run this in Logs Insights on the Lambda's log group:

   ```
   fields @timestamp, message, stepFunctionExecutionId, rootStepFunctionExecutionId
   | filter stepFunctionExecutionId = "<execution ARN>"
   ```

   If the fields are missing, check that `dist/<handler>/index.mjs` contains `patchPowertoolsLogger`. If it doesn't, the installed plugin is older than 0.6.0 or the option isn't set. Also check that the build didn't print `Unrecognised Powertools Logger module`.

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
  - Deletes the entire `services/<service-name>/` directory, including the stack code that declares its AppConfig Environment. Deleting the deployed stack deletes the Environment; the service's AppConfig profiles belong to the shared Application and are left behind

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
