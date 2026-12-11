import { Logger } from '@aws-lambda-powertools/logger';
import type { LoggerInterface } from '@aws-lambda-powertools/logger/types';
import type {
    CreateSecretCommandInput,
    CreateSecretCommandOutput,
    DeleteSecretCommandInput,
    DeleteSecretCommandOutput,
    PutSecretValueCommandInput,
    PutSecretValueCommandOutput,
    UpdateSecretCommandInput,
    UpdateSecretCommandOutput,
} from '@aws-sdk/client-secrets-manager';
import {
    CreateSecretCommand,
    DeleteSecretCommand,
    GetSecretValueCommand,
    PutSecretValueCommand,
    SecretsManagerClient,
    UpdateSecretCommand,
} from '@aws-sdk/client-secrets-manager';
import xray from 'aws-xray-sdk-core';
import { parseJson } from '../util/json.js';
import { redactInput } from '../util/redact.js';

/**
 * Fields safe to log at INFO level. Omits `SecretString` and `SecretBinary` —
 * the secret material itself.
 */
const CREATE_SECRET_SAFE_FIELDS: ReadonlyArray<keyof CreateSecretCommandInput> = [
    'Name',
    'Description',
    'KmsKeyId',
    'Tags',
    'ClientRequestToken',
    'AddReplicaRegions',
    'ForceOverwriteReplicaSecret',
];

const UPDATE_SECRET_SAFE_FIELDS: ReadonlyArray<keyof UpdateSecretCommandInput> = [
    'SecretId',
    'Description',
    'KmsKeyId',
    'ClientRequestToken',
];

const PUT_SECRET_VALUE_SAFE_FIELDS: ReadonlyArray<keyof PutSecretValueCommandInput> = [
    'SecretId',
    'VersionStages',
    'ClientRequestToken',
];

/**
 * `DeleteSecretCommandInput` carries no secret material today, but the
 * explicit allowlist keeps the log shape consistent with the other write
 * methods and protects against future field additions.
 */
const DELETE_SECRET_SAFE_FIELDS: ReadonlyArray<keyof DeleteSecretCommandInput> = [
    'SecretId',
    'RecoveryWindowInDays',
    'ForceDeleteWithoutRecovery',
];

/**
 * Wrapper around the AWS Secrets Manager client providing structured
 * Powertools logging and X-Ray tracing by default.
 *
 * Where a method's input carries payloads, secret material or PII, the INFO
 * log line omits them; the verbose levels (`POWERTOOLS_LOG_LEVEL=DEBUG` or
 * `TRACE`) log full SDK inputs.
 *
 * Write operations (`createSecret`, `updateSecret`, `putSecretValue`,
 * `deleteSecret`) are exposed for convenience but should be used with care:
 * secret lifecycle is usually managed by IaC (CDK / Terraform). Prefer IaC
 * for anything that exists at deploy time; reserve runtime writes for
 * dynamically-issued credentials, rotation flows, or other genuinely
 * mutable values.
 */
export class SecretsManagerService {
    private readonly client: SecretsManagerClient;
    private readonly logger: LoggerInterface;

    /**
     * @param opts.logger - Optional Powertools logger. Defaults to `new Logger()`,
     * which picks up `POWERTOOLS_SERVICE_NAME` from the environment.
     * @param opts.client - Optional pre-configured `SecretsManagerClient`. When
     * supplied, the wrapper does not apply X-Ray instrumentation — the caller
     * owns that decision.
     */
    constructor(opts?: { logger?: LoggerInterface; client?: SecretsManagerClient }) {
        this.client = opts?.client ?? xray.captureAWSv3Client(new SecretsManagerClient());
        this.logger = opts?.logger ?? new Logger();
    }

    /**
     * Fetch a secret's string value from Secrets Manager.
     * @param secretId - The ARN or friendly name of the secret.
     * @returns The secret's `SecretString` value.
     * @throws If the response does not contain a `SecretString` (e.g. the secret
     * stores binary data).
     */
    async getSecret(secretId: string): Promise<string> {
        this.logger.info('Fetching secret', { input: { secretId } });
        return this.fetchSecretString(secretId);
    }

    /**
     * Fetch a secret and parse it as JSON.
     *
     * Without `isT` the parsed value is cast to `T` unchecked. Pass a type
     * guard to verify the shape at runtime; any schema library can be wrapped
     * in one, e.g. `(v): v is Creds => schema.safeParse(v).success`.
     *
     * @param secretId - The ARN or friendly name of the secret.
     * @param isT - Optional type guard, called with the parsed value.
     * @template T - Expected shape of the parsed secret.
     * @returns The parsed secret value.
     * @throws If the secret has no `SecretString`, or the value is not valid
     * JSON, or `isT` returns `false`. The last two errors name the secret and
     * never include any of its value, unlike the native `SyntaxError`. An
     * error thrown by `isT` itself propagates unchanged, so a guard must not
     * put the value into its own error message.
     */
    async getJsonSecret<T>(secretId: string): Promise<T>;
    async getJsonSecret<T>(secretId: string, isT: (value: unknown) => value is T): Promise<T>;
    async getJsonSecret<T>(secretId: string, isT?: (value: unknown) => value is T): Promise<T> {
        this.logger.info('Fetching JSON secret', { input: { secretId } });
        const secretString = await this.fetchSecretString(secretId);
        const value = parseJson<unknown>(secretString, `Secret '${secretId}'`);

        if (isT === undefined) {
            return value as T;
        }
        if (!isT(value)) {
            throw new Error(`Secret '${secretId}' failed validation`);
        }
        return value;
    }

    /**
     * Create a new secret. At INFO level the log line includes only identity
     * and non-secret metadata.
     *
     * Prefer IaC (CDK / Terraform) for secret lifecycle — use this for
     * dynamically-issued credentials only.
     */
    async createSecret(input: CreateSecretCommandInput): Promise<CreateSecretCommandOutput> {
        this.logger.info('Creating secret', {
            input: redactInput(this.logger, input, CREATE_SECRET_SAFE_FIELDS),
        });
        return this.client.send(new CreateSecretCommand(input));
    }

    /**
     * Update an existing secret's metadata or value. At INFO level the log
     * line omits `SecretString` / `SecretBinary`.
     *
     * Prefer IaC (CDK / Terraform) for secret lifecycle — use this for
     * runtime metadata updates only.
     */
    async updateSecret(input: UpdateSecretCommandInput): Promise<UpdateSecretCommandOutput> {
        this.logger.info('Updating secret', {
            input: redactInput(this.logger, input, UPDATE_SECRET_SAFE_FIELDS),
        });
        return this.client.send(new UpdateSecretCommand(input));
    }

    /**
     * Store a new version of a secret's value. At INFO level the log line
     * omits `SecretString` / `SecretBinary`.
     *
     * Typically used by rotation flows.
     */
    async putSecretValue(input: PutSecretValueCommandInput): Promise<PutSecretValueCommandOutput> {
        this.logger.info('Putting secret value', {
            input: redactInput(this.logger, input, PUT_SECRET_VALUE_SAFE_FIELDS),
        });
        return this.client.send(new PutSecretValueCommand(input));
    }

    /**
     * Delete a secret. Pass `ForceDeleteWithoutRecovery: true` to bypass the
     * default 7-30 day recovery window (irreversible).
     *
     * Prefer IaC (CDK / Terraform) for secret lifecycle.
     */
    async deleteSecret(input: DeleteSecretCommandInput): Promise<DeleteSecretCommandOutput> {
        this.logger.info('Deleting secret', {
            input: redactInput(this.logger, input, DELETE_SECRET_SAFE_FIELDS),
        });
        return this.client.send(new DeleteSecretCommand(input));
    }

    private async fetchSecretString(secretId: string): Promise<string> {
        const response = await this.client.send(new GetSecretValueCommand({ SecretId: secretId }));

        if (response.SecretString === undefined) {
            throw new Error(`Secret '${secretId}' does not contain a string value`);
        }

        return response.SecretString;
    }
}
