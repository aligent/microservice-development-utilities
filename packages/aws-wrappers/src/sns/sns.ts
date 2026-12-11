import { Logger } from '@aws-lambda-powertools/logger';
import type { LoggerInterface } from '@aws-lambda-powertools/logger/types';
import type {
    PublishBatchCommandInput,
    PublishBatchCommandOutput,
    PublishBatchRequestEntry,
    PublishCommandInput,
    PublishCommandOutput,
} from '@aws-sdk/client-sns';
import { PublishBatchCommand, PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import xray from 'aws-xray-sdk-core';
import { throwIfAnyFailed } from '../util/batch-operation-error.js';
import { chunk } from '../util/chunk.js';
import { redactInput } from '../util/redact.js';
import { truncateCodepoints, truncateUtf8 } from '../util/truncate.js';

const PUBLISH_BATCH_LIMIT = 10;

/**
 * The default `MaximumMessageSize` of an SNS topic. Topics can be raised to
 * 1 MiB, but the wrapper does not know a topic's setting, so it cuts at the
 * size every topic accepts. Message attributes count toward the topic limit
 * too and are not truncated, so a message at this size plus attributes can
 * still be rejected.
 */
const SNS_MESSAGE_MAX_BYTES = 256 * 1024;

/** SNS requires a subject of *less than* 100 characters, so 99 is the maximum. */
const SNS_SUBJECT_MAX_CHARS = 99;

/**
 * Fields safe to log at INFO level for `publish`. Omits `Message`, `Subject`,
 * `MessageAttributes`, and `PhoneNumber` — payloads, user-visible content
 * (subjects often carry order numbers / customer names), and PII recipient
 * identifiers.
 */
const PUBLISH_SAFE_FIELDS: ReadonlyArray<keyof PublishCommandInput> = [
    'TopicArn',
    'TargetArn',
    'MessageStructure',
    'MessageGroupId',
    'MessageDeduplicationId',
];

/**
 * Wrapper around the AWS SNS client providing structured Powertools logging
 * and X-Ray tracing by default.
 *
 * Where a method's input carries payloads, secret material or PII, the INFO
 * log line omits them; the verbose levels (`POWERTOOLS_LOG_LEVEL=DEBUG` or
 * `TRACE`) log full SDK inputs.
 */
export class SNSService {
    private readonly client: SNSClient;
    private readonly logger: LoggerInterface;
    private readonly truncate: boolean;

    /**
     * @param opts.logger - Optional Powertools logger. Defaults to `new Logger()`,
     * which picks up `POWERTOOLS_SERVICE_NAME` from the environment.
     * @param opts.client - Optional pre-configured `SNSClient`. When supplied,
     * the wrapper does not apply X-Ray instrumentation.
     * @param opts.truncate - When `true`, an oversized `Message` (above 256 KiB,
     * the default topic limit — raising a topic's `MaximumMessageSize` does not
     * raise this cut-off) or `Subject` (above 99 characters) is truncated
     * (byte-safe / codepoint-safe) before sending instead of failing at the
     * SDK. Truncating a structured `Message` such as JSON can leave it invalid.
     * Defaults to `false` — the SDK throws on oversize, which is usually the
     * right failure mode. Each `publish` call can override via its own
     * `truncate` option.
     */
    constructor(opts?: { logger?: LoggerInterface; client?: SNSClient; truncate?: boolean }) {
        this.client = opts?.client ?? xray.captureAWSv3Client(new SNSClient());
        this.logger = opts?.logger ?? new Logger();
        this.truncate = opts?.truncate ?? false;
    }

    /**
     * Publish a single message to an SNS topic.
     *
     * At INFO level the log line includes only routing / dedup metadata; see
     * `PUBLISH_SAFE_FIELDS` for the list.
     *
     * @param input - PublishCommandInput including TopicArn and Message.
     */
    async publish(
        input: PublishCommandInput,
        opts?: { truncate?: boolean }
    ): Promise<PublishCommandOutput> {
        const shouldTruncate = opts?.truncate ?? this.truncate;
        const effective = shouldTruncate ? this.applyTruncation(input) : input;
        this.logger.info('Publishing SNS message', {
            input: redactInput(this.logger, effective, PUBLISH_SAFE_FIELDS),
        });
        return this.client.send(new PublishCommand(effective));
    }

    /**
     * The truncation helpers return the input unchanged when it already fits, so
     * a `!==` comparison against their result is what decides whether a field
     * was modified. Don't reintroduce a size guard here: that would state each
     * limit twice, encode the string to a `Buffer` twice, and let the two
     * expressions drift into warning without truncating (or the reverse).
     */
    private applyTruncation(input: PublishCommandInput): PublishCommandInput {
        const truncated: string[] = [];
        const out = { ...input };

        if (out.Message !== undefined) {
            const next = truncateUtf8(out.Message, SNS_MESSAGE_MAX_BYTES);
            if (next !== out.Message) {
                out.Message = next;
                truncated.push('Message');
            }
        }

        if (out.Subject !== undefined) {
            const next = truncateCodepoints(out.Subject, SNS_SUBJECT_MAX_CHARS);
            if (next !== out.Subject) {
                out.Subject = next;
                truncated.push('Subject');
            }
        }

        if (truncated.length > 0) {
            this.logger.warn('Truncated SNS publish input', { fields: truncated });
        }
        return out;
    }

    /**
     * Publish a batch of messages to an SNS topic. The SNS API caps
     * PublishBatch at 10 entries per request, so this method auto-chunks
     * the caller's `PublishBatchRequestEntries` and sends one request per
     * chunk, returning the array of outputs.
     *
     * Every chunk is sent before the outcome is judged. If SNS rejected any
     * entry, a {@link BatchOperationError} is then thrown carrying the
     * per-chunk results and the failed entries. Request-level SDK exceptions
     * (throttling, access denied) propagate unchanged and immediately, so
     * earlier chunks may already have been published.
     *
     * @param input - PublishBatchCommandInput including TopicArn and entries.
     */
    async publishBatch(input: PublishBatchCommandInput): Promise<PublishBatchCommandOutput[]> {
        const entries: PublishBatchRequestEntry[] = input.PublishBatchRequestEntries ?? [];
        this.logger.info('Publishing SNS message batch', {
            input: redactInput(this.logger, input, ({ TopicArn }) => ({
                TopicArn,
                entryCount: entries.length,
            })),
        });
        const results: PublishBatchCommandOutput[] = [];
        for (const batch of chunk(entries, PUBLISH_BATCH_LIMIT)) {
            results.push(
                await this.client.send(
                    new PublishBatchCommand({
                        ...input,
                        PublishBatchRequestEntries: batch,
                    })
                )
            );
        }
        return throwIfAnyFailed(this.logger, 'SNS publishBatch', results);
    }
}
