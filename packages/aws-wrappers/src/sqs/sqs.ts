import { Logger } from '@aws-lambda-powertools/logger';
import type { LoggerInterface } from '@aws-lambda-powertools/logger/types';
import type {
    DeleteMessageBatchCommandInput,
    DeleteMessageBatchCommandOutput,
    DeleteMessageBatchRequestEntry,
    DeleteMessageCommandInput,
    DeleteMessageCommandOutput,
    Message,
    ReceiveMessageCommandInput,
    SendMessageBatchCommandInput,
    SendMessageBatchCommandOutput,
    SendMessageBatchRequestEntry,
    SendMessageCommandInput,
    SendMessageCommandOutput,
} from '@aws-sdk/client-sqs';
import {
    DeleteMessageBatchCommand,
    DeleteMessageCommand,
    ReceiveMessageCommand,
    SendMessageBatchCommand,
    SendMessageCommand,
    SQSClient,
} from '@aws-sdk/client-sqs';
import xray from 'aws-xray-sdk-core';
import { throwIfAnyFailed } from '../util/batch-operation-error.js';
import { chunk } from '../util/chunk.js';
import { redactInput } from '../util/redact.js';
import { truncateUtf8 } from '../util/truncate.js';

const SQS_BATCH_LIMIT = 10;

/**
 * The SQS maximum message size. A queue's own `MaximumMessageSize` may be set
 * lower, and the wrapper cannot see it, so a queue configured below this still
 * rejects a body truncated to it.
 */
const SQS_MESSAGE_BODY_MAX_BYTES = 1024 * 1024;

/**
 * Fields safe to log at INFO level for `sendMessage`. Omits `MessageBody` and
 * `MessageAttributes` — both carry payload content.
 */
const SEND_MESSAGE_SAFE_FIELDS: ReadonlyArray<keyof SendMessageCommandInput> = [
    'QueueUrl',
    'DelaySeconds',
    'MessageGroupId',
    'MessageDeduplicationId',
];

/**
 * Safe log shape for the batch methods. The entries carry message bodies and
 * receipt handles, so they are reduced to a count.
 */
function summariseEntries(input: SendMessageBatchCommandInput | DeleteMessageBatchCommandInput): {
    QueueUrl: string | undefined;
    entryCount: number;
} {
    return { QueueUrl: input.QueueUrl, entryCount: input.Entries?.length ?? 0 };
}

/**
 * Wrapper around the AWS SQS client providing structured Powertools logging
 * and X-Ray tracing by default.
 *
 * Where a method's input carries payloads, secret material or PII, the INFO
 * log line omits them; the verbose levels (`POWERTOOLS_LOG_LEVEL=DEBUG` or
 * `TRACE`) log full SDK inputs.
 */
export class SQSService {
    private readonly client: SQSClient;
    private readonly logger: LoggerInterface;
    private readonly truncate: boolean;

    /**
     * @param opts.logger - Optional Powertools logger. Defaults to `new Logger()`,
     * which picks up `POWERTOOLS_SERVICE_NAME` from the environment.
     * @param opts.client - Optional pre-configured `SQSClient`. When supplied,
     * the wrapper does not apply X-Ray instrumentation.
     * @param opts.truncate - When `true`, a `MessageBody` above 1 MiB is
     * truncated (byte-safe) before sending instead of failing at the SDK. This
     * is the SQS maximum; a queue configured with a lower `MaximumMessageSize`
     * is not known to the wrapper. Message attributes count toward the limit
     * too and are not truncated.
     * Truncating a structured body such as JSON can leave it invalid. Defaults
     * to `false`. Each `sendMessage` call can override via its own `truncate`
     * option.
     */
    constructor(opts?: { logger?: LoggerInterface; client?: SQSClient; truncate?: boolean }) {
        this.client = opts?.client ?? xray.captureAWSv3Client(new SQSClient());
        this.logger = opts?.logger ?? new Logger();
        this.truncate = opts?.truncate ?? false;
    }

    /**
     * Send a single message to an SQS queue.
     *
     * At INFO level the log line includes only queue routing / FIFO metadata;
     * see `SEND_MESSAGE_SAFE_FIELDS`.
     */
    async sendMessage(
        input: SendMessageCommandInput,
        opts?: { truncate?: boolean }
    ): Promise<SendMessageCommandOutput> {
        const shouldTruncate = opts?.truncate ?? this.truncate;
        const effective = shouldTruncate ? this.applyTruncation(input) : input;
        this.logger.info('Sending SQS message', {
            input: redactInput(this.logger, effective, SEND_MESSAGE_SAFE_FIELDS),
        });
        return this.client.send(new SendMessageCommand(effective));
    }

    /**
     * `truncateUtf8` returns the input unchanged when it already fits, so a
     * `!==` comparison against its result is what decides whether the body was
     * modified. Don't reintroduce a size guard here: that would state the limit
     * twice, encode the string to a `Buffer` twice, and let the two expressions
     * drift into warning without truncating (or the reverse).
     */
    private applyTruncation(input: SendMessageCommandInput): SendMessageCommandInput {
        const truncated: string[] = [];
        const out = { ...input };

        if (out.MessageBody !== undefined) {
            const next = truncateUtf8(out.MessageBody, SQS_MESSAGE_BODY_MAX_BYTES);
            if (next !== out.MessageBody) {
                out.MessageBody = next;
                truncated.push('MessageBody');
            }
        }

        if (truncated.length > 0) {
            this.logger.warn('Truncated SQS sendMessage input', { fields: truncated });
        }
        return out;
    }

    /**
     * Receive messages from an SQS queue. Returns an empty array when no
     * messages are available. No automatic deletion is performed — visibility
     * timeout semantics are the caller's responsibility.
     * @returns The `Messages` array from the response, or `[]` if absent.
     */
    async receiveMessages(input: ReceiveMessageCommandInput): Promise<Message[]> {
        this.logger.info('Receiving SQS messages', { input });
        const response = await this.client.send(new ReceiveMessageCommand(input));
        return response.Messages ?? [];
    }

    /**
     * Delete a single message from an SQS queue.
     */
    async deleteMessage(input: DeleteMessageCommandInput): Promise<DeleteMessageCommandOutput> {
        this.logger.info('Deleting SQS message', { input });
        return this.client.send(new DeleteMessageCommand(input));
    }

    /**
     * Send a batch of messages to an SQS queue. The SQS API caps
     * SendMessageBatch at 10 entries per request, so this method auto-chunks
     * the caller's entries and sends one request per chunk.
     *
     * Every chunk is sent before the outcome is judged. If SQS rejected any
     * entry, a {@link BatchOperationError} is then thrown carrying the
     * per-chunk results and the failed entries. Request-level SDK exceptions
     * (throttling, access denied) propagate unchanged and immediately, so
     * earlier chunks may already have been sent.
     */
    async sendMessageBatch(
        input: SendMessageBatchCommandInput
    ): Promise<SendMessageBatchCommandOutput[]> {
        const entries: SendMessageBatchRequestEntry[] = input.Entries ?? [];
        this.logger.info('Sending SQS message batch', {
            input: redactInput(this.logger, input, summariseEntries),
        });
        const results: SendMessageBatchCommandOutput[] = [];
        for (const batch of chunk(entries, SQS_BATCH_LIMIT)) {
            results.push(
                await this.client.send(new SendMessageBatchCommand({ ...input, Entries: batch }))
            );
        }
        return throwIfAnyFailed(this.logger, 'SQS sendMessageBatch', results);
    }

    /**
     * Delete a batch of messages from an SQS queue. The SQS API caps
     * DeleteMessageBatch at 10 entries per request, so this method auto-chunks
     * the caller's entries and sends one request per chunk.
     *
     * Every chunk is sent before the outcome is judged. If SQS failed to
     * delete any message, a {@link BatchOperationError} is then thrown carrying
     * the per-chunk results and the failed entries; those messages will be
     * redelivered. Request-level SDK exceptions (throttling, access denied)
     * propagate unchanged and immediately, so earlier chunks may already have
     * been deleted.
     */
    async deleteMessageBatch(
        input: DeleteMessageBatchCommandInput
    ): Promise<DeleteMessageBatchCommandOutput[]> {
        const entries: DeleteMessageBatchRequestEntry[] = input.Entries ?? [];
        this.logger.info('Deleting SQS message batch', {
            input: redactInput(this.logger, input, summariseEntries),
        });
        const results: DeleteMessageBatchCommandOutput[] = [];
        for (const batch of chunk(entries, SQS_BATCH_LIMIT)) {
            results.push(
                await this.client.send(new DeleteMessageBatchCommand({ ...input, Entries: batch }))
            );
        }
        return throwIfAnyFailed(this.logger, 'SQS deleteMessageBatch', results);
    }
}
