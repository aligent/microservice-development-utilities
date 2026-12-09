import type { LoggerInterface, LogLevel } from '@aws-lambda-powertools/logger/types';
import type { Middleware } from 'openapi-fetch';
import { parseBody } from './utils/body-parser.js';
import { redactBody, redactParams, redactUrl, type RedactionOptions } from './utils/redact.js';

type LogMethod = Exclude<LogLevel, 'SILENT' | 'silent'>;

/**
 * A copy of Powertools' `LogLevelThreshold`, so this module imports only types
 * from its peer dependency: `index.ts` re-exports it, and a value import would
 * make every consumer of the lib load Powertools, failing at import for one
 * without it. `log.test.ts` pins the copy against Powertools' own.
 */
const LOG_LEVEL_THRESHOLDS: Record<string, number> = {
    TRACE: 6,
    DEBUG: 8,
    INFO: 12,
    WARN: 16,
    ERROR: 20,
    CRITICAL: 24,
    SILENT: 28,
};

/**
 * Whether `logger` would emit a line at `level`. Fails open (returns `true`)
 * for loggers without `getLevelName` or with an unknown level, so they log
 * as before.
 */
function isLevelEnabled(logger: LoggerInterface, level: LogMethod): boolean {
    try {
        const current = LOG_LEVEL_THRESHOLDS[logger.getLevelName()];
        const wanted = LOG_LEVEL_THRESHOLDS[level.toUpperCase()];
        return current === undefined || wanted === undefined || current <= wanted;
    } catch {
        return true;
    }
}

/**
 * Options for {@link logMiddleware}. `allowHeaders` and `redactKeys` adjust
 * the built-in redaction (see {@link logMiddleware}); names are case-insensitive.
 */
interface LogMiddlewareOptions extends RedactionOptions {
    /** Which logger method to call. Defaults to `'INFO'`. */
    logLevel?: LogMethod;
    /** Whether to log request and response bodies. Defaults to `true`. */
    logBody?: boolean;
    /**
     * Maximum length, in characters, of a logged body once serialised.
     * Longer bodies are truncated. Unlimited by default.
     */
    maxBodyLength?: number;
    /**
     * Skip all work, bodies included, when the logger's current level (checked
     * per request) would drop the line. Defaults to `false`. Don't enable it
     * with Powertools log buffering, which keeps those lines.
     */
    skipWhenDisabled?: boolean;
}

/**
 * Creates a logging middleware for openapi-fetch clients.
 *
 * This middleware logs HTTP requests and responses with Content-Type handling.
 * It uses Powertools Logger for structured JSON output.
 *
 * Features:
 * - Automatic Content-Type detection and appropriate parsing
 * - Support for JSON, text, XML, form data, and binary content
 * - Configurable log level (defaults to INFO)
 * - Structured JSON logging via Powertools Logger
 * - Credential redaction (see below)
 *
 * Headers are not logged. Sensitive query parameters and body keys are
 * replaced with `[REDACTED]` using the same rules as `HttpResponseError`; in
 * openapi-fetch `params`, cookie values and header values outside the request
 * header allowlist are redacted too. Add names with `redactKeys`, or allow
 * more header params with `allowHeaders`.
 *
 * Set `skipWhenDisabled` to make lines the logger's level would drop (e.g.
 * `'DEBUG'` on an `INFO` logger) cost nothing.
 *
 * @param clientName - A descriptive name for the API client (used in log messages)
 * @param logger - Logger instance implementing Powertools LoggerInterface
 * @param logLevelOrOptions - Which logger method to call (defaults to 'INFO'),
 *   or a {@link LogMiddlewareOptions} object
 * @returns An openapi-fetch middleware that logs requests and responses
 *
 * @example
 * ```typescript
 * import createClient from 'openapi-fetch';
 * import { Logger } from '@aws-lambda-powertools/logger';
 *
 * const logger = new Logger({ serviceName: 'my-service' });
 * const client = createClient({ baseUrl: 'https://api.example.com' });
 * client.use(logMiddleware('MyAPI', logger));
 * ```
 *
 * @example
 * ```typescript
 * // Log at DEBUG level — only visible when the logger is configured for DEBUG
 * client.use(logMiddleware('MyAPI', logger, 'DEBUG'));
 * ```
 *
 * @example
 * ```typescript
 * // Redact extra field names and cap logged bodies at 2,000 characters
 * client.use(
 *     logMiddleware('MyAPI', logger, {
 *         logLevel: 'DEBUG',
 *         redactKeys: ['pin'],
 *         maxBodyLength: 2_000,
 *     })
 * );
 * ```
 */
function logMiddleware(
    clientName: string,
    logger: LoggerInterface,
    logLevelOrOptions: LogMethod | LogMiddlewareOptions = 'INFO'
): Middleware {
    const options: LogMiddlewareOptions =
        typeof logLevelOrOptions === 'string' ? { logLevel: logLevelOrOptions } : logLevelOrOptions;
    const { logLevel = 'INFO', logBody = true, skipWhenDisabled = false } = options;
    const maxBodyLength =
        options.maxBodyLength === undefined ? undefined : Math.max(0, options.maxBodyLength);

    const method = logLevel.toLowerCase() as Lowercase<LogMethod>;
    const log = logger[method].bind(logger);
    const shouldSkip = () => skipWhenDisabled && !isLevelEnabled(logger, logLevel);

    const readBody = async (source: Request | Response, contentType: string | null) => {
        if (!logBody) {
            return undefined;
        }
        const body = redactBody(await parseBody(source.clone(), contentType), contentType, options);
        return truncateBody(body, maxBodyLength);
    };

    return {
        async onRequest({ options: clientOptions, params, request }) {
            if (shouldSkip()) {
                return;
            }
            const contentType = request.headers.get('Content-Type');
            log(`${request.method} request to ${clientName}`, {
                method: request.method,
                baseUrl: redactUrl(clientOptions.baseUrl, options),
                url: redactUrl(request.url, options),
                params: redactParams(params, options),
                body: await readBody(request, contentType),
            });
        },

        async onResponse({ response }) {
            if (shouldSkip()) {
                return;
            }
            const contentType = response.headers.get('Content-Type');
            log(`Response from ${clientName}`, {
                status: response.status,
                contentType,
                body: await readBody(response, contentType),
            });
        },
    };
}

function truncateBody(body: unknown, maxBodyLength: number | undefined): unknown {
    if (maxBodyLength === undefined || body === null || body === undefined) {
        return body;
    }

    let serialised: string;
    try {
        serialised = typeof body === 'string' ? body : JSON.stringify(body);
    } catch {
        return body;
    }

    if (serialised.length <= maxBodyLength) {
        return body;
    }

    return `${serialised.slice(0, maxBodyLength)}… [truncated ${serialised.length - maxBodyLength} characters]`;
}

export { logMiddleware };
export type { LogMethod, LogMiddlewareOptions };
