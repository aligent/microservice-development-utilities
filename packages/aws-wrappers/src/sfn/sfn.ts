import { Logger } from '@aws-lambda-powertools/logger';
import type { LoggerInterface } from '@aws-lambda-powertools/logger/types';
import type {
    DescribeExecutionCommandInput,
    DescribeExecutionCommandOutput,
    ExecutionListItem,
    ListExecutionsCommandInput,
    StartExecutionCommandInput,
    StartExecutionCommandOutput,
    StopExecutionCommandInput,
    StopExecutionCommandOutput,
} from '@aws-sdk/client-sfn';
import {
    DescribeExecutionCommand,
    ListExecutionsCommand,
    paginateListExecutions,
    SFNClient,
    StartExecutionCommand,
    StopExecutionCommand,
} from '@aws-sdk/client-sfn';
import xray from 'aws-xray-sdk-core';
import { collectItems } from '../util/pagination.js';
import { redactInput } from '../util/redact.js';

/**
 * Fields safe to log at INFO for `startExecution`. Omits `input` — the SFN
 * execution payload, which routinely carries PII (customer IDs, addresses,
 * order contents, etc.).
 */
const START_EXECUTION_SAFE_FIELDS: ReadonlyArray<keyof StartExecutionCommandInput> = [
    'stateMachineArn',
    'name',
    'traceHeader',
];

/**
 * Wrapper around the AWS Step Functions client providing structured
 * Powertools logging and X-Ray tracing by default.
 *
 * Where a method's input carries payloads, secret material or PII, the INFO
 * log line omits them; the verbose levels (`POWERTOOLS_LOG_LEVEL=DEBUG` or
 * `TRACE`) log full SDK inputs.
 */
export class StepFunctionsService {
    private readonly client: SFNClient;
    private readonly logger: LoggerInterface;

    /**
     * @param opts.logger - Optional Powertools logger. Defaults to `new Logger()`,
     * which picks up `POWERTOOLS_SERVICE_NAME` from the environment.
     * @param opts.client - Optional pre-configured `SFNClient`. When supplied,
     * the wrapper does not apply X-Ray instrumentation.
     */
    constructor(opts?: { logger?: LoggerInterface; client?: SFNClient }) {
        this.client = opts?.client ?? xray.captureAWSv3Client(new SFNClient());
        this.logger = opts?.logger ?? new Logger();
    }

    /**
     * List all executions for a state machine, auto-paginating across all
     * pages. Typically bounded by `statusFilter` and state-machine retention,
     * so the flat-array shape is safe in practice.
     */
    async listExecutions(input: ListExecutionsCommandInput): Promise<ExecutionListItem[]> {
        this.logger.info('Listing Step Functions executions', { input });
        const paginator = paginateListExecutions({ client: this.client }, { ...input });
        return collectItems(paginator, page => page.executions);
    }

    /**
     * Check whether a state machine has a `RUNNING` execution, e.g. to stop
     * scheduled runs overlapping.
     *
     * Makes exactly one `ListExecutions` request and never follows `nextToken`,
     * so it stays cheap however many executions the state machine has.
     *
     * @param opts.excluding - Execution ARN to ignore. A caller running inside
     * the state machine passes its own execution ARN so it does not count
     * itself. The request then asks for two results: at most one is the
     * excluded execution, so any other running execution is still returned.
     *
     * The ARNs are not sensitive, so both are logged as given at every level.
     */
    async hasRunningExecution(
        stateMachineArn: string,
        opts?: { excluding?: string }
    ): Promise<boolean> {
        this.logger.info('Checking for running Step Functions executions', {
            stateMachineArn,
            excluding: opts?.excluding,
        });
        const maxResults = opts?.excluding === undefined ? 1 : 2;
        const { executions = [] } = await this.client.send(
            new ListExecutionsCommand({ stateMachineArn, statusFilter: 'RUNNING', maxResults })
        );
        return executions.some(execution => execution.executionArn !== opts?.excluding);
    }

    /**
     * Start a new Step Functions execution.
     */
    async startExecution(input: StartExecutionCommandInput): Promise<StartExecutionCommandOutput> {
        this.logger.info('Starting Step Functions execution', {
            input: redactInput(this.logger, input, START_EXECUTION_SAFE_FIELDS),
        });
        return this.client.send(new StartExecutionCommand(input));
    }

    /**
     * Describe an existing Step Functions execution.
     */
    async describeExecution(
        input: DescribeExecutionCommandInput
    ): Promise<DescribeExecutionCommandOutput> {
        this.logger.info('Describing Step Functions execution', { input });
        return this.client.send(new DescribeExecutionCommand(input));
    }

    /**
     * Stop an in-progress Step Functions execution.
     */
    async stopExecution(input: StopExecutionCommandInput): Promise<StopExecutionCommandOutput> {
        this.logger.info('Stopping Step Functions execution', { input });
        return this.client.send(new StopExecutionCommand(input));
    }
}
