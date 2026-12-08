/**
 * Redaction of credentials from the request/response snapshots kept by
 * {@link HttpResponseError} and logged by `logMiddleware`.
 *
 * Every function here fails closed: if redaction itself throws, the value is
 * replaced by {@link REDACTED} rather than returned as-is.
 */

/** The marker that replaces a redacted value. */
export const REDACTED = '[REDACTED]';

/** Options that widen or tighten the default redaction. Names are case-insensitive. */
export interface RedactionOptions {
    /**
     * Request headers whose values may be kept, on top of the built-in
     * allowlist (`content-type`, `accept`, `user-agent`, `x-request-id`, …).
     * Every other request header value is redacted.
     */
    readonly allowHeaders?: readonly string[];
    /**
     * Extra names to redact in query parameters, body keys and response
     * headers, on top of the built-in patterns.
     */
    readonly redactKeys?: readonly string[];
}

/**
 * Request headers whose values are kept. Everything else is redacted.
 *
 * Request headers are allowlisted, not matched by name like response headers,
 * because that's where auth middlewares put credentials, often under custom
 * names no pattern can predict. Response headers stay on the name patterns
 * because callers read them from the error (`retry-after`, `link`, vendor
 * error codes) and they rarely carry credentials. Don't align the two.
 */
const SAFE_REQUEST_HEADERS = [
    'accept',
    'accept-encoding',
    'accept-language',
    'cache-control',
    'content-encoding',
    'content-language',
    'content-length',
    'content-type',
    'user-agent',
    'x-correlation-id',
    'x-request-id',
];

/**
 * Names (after lowercasing and treating `_` as `-`) whose values are redacted
 * in query parameters, body keys and response headers.
 */
const SENSITIVE_NAME =
    /token|secret|passw|pwd|api-?key|access-?key|private-?key|credential|signature|authorization|cookie|^key$|^sig$/;

/** Nesting below this depth is redacted wholesale rather than walked. */
const MAX_DEPTH = 20;

type NameMatcher = (name: string) => boolean;

function lower(names: readonly string[] | undefined): Set<string> {
    return new Set((names ?? []).map(name => name.toLowerCase()));
}

function normaliseName(name: string): string {
    return name.toLowerCase().replace(/_/g, '-');
}

function sensitiveNameMatcher(options: RedactionOptions): NameMatcher {
    const extra = new Set((options.redactKeys ?? []).map(normaliseName));
    return name => {
        const normalised = normaliseName(name);
        return SENSITIVE_NAME.test(normalised) || extra.has(normalised);
    };
}

/**
 * Snapshots request headers, keeping values only for allowlisted names.
 * Header names are always kept so it's visible what was sent.
 */
export function redactRequestHeaders(
    headers: Headers | Record<string, unknown>,
    options: RedactionOptions = {}
): Record<string, string> {
    const allowed = new Set([...SAFE_REQUEST_HEADERS, ...lower(options.allowHeaders)]);
    return snapshotHeaders(headers, name => !allowed.has(name.toLowerCase()));
}

/** Snapshots response headers, redacting values of sensitive names (e.g. `Set-Cookie`). */
export function redactResponseHeaders(
    headers: Headers,
    options: RedactionOptions = {}
): Record<string, string> {
    return snapshotHeaders(headers, sensitiveNameMatcher(options));
}

function snapshotHeaders(
    headers: Headers | Record<string, unknown>,
    shouldRedact: NameMatcher
): Record<string, string> {
    try {
        const entries = headers instanceof Headers ? [...headers] : Object.entries(headers);
        return Object.fromEntries(
            entries.map(([name, value]) => [name, shouldRedact(name) ? REDACTED : String(value)])
        );
    } catch {
        return {};
    }
}

/**
 * Redacts sensitive query parameter values and drops any userinfo
 * (`user:pass@`). A URL with nothing to redact is returned unchanged.
 */
export function redactUrl(url: string, options: RedactionOptions = {}): string {
    // No query and no userinfo: nothing to redact (also covers an empty baseUrl).
    if (!/[?@]/.test(url)) {
        return url;
    }

    try {
        const isSensitive = sensitiveNameMatcher(options);
        const parsed = new URL(url);
        const sensitiveKeys = [...parsed.searchParams.keys()].filter(isSensitive);

        if (sensitiveKeys.length === 0 && !parsed.username && !parsed.password) {
            return url;
        }

        parsed.username = '';
        parsed.password = '';
        for (const key of sensitiveKeys) {
            parsed.searchParams.set(key, REDACTED);
        }
        return parsed.toString();
    } catch {
        return REDACTED;
    }
}

/**
 * Redacts the values of sensitive keys in structured data (parsed JSON,
 * XML already converted by `parseXmlResponse`, query params) at any depth.
 * Under a sensitive key, objects and arrays keep their shape and only their
 * leaf values are redacted, so `{ errors: { password: ['too short'] } }`
 * becomes `{ errors: { password: ['[REDACTED]'] } }`.
 */
export function redactData(value: unknown, options: RedactionOptions = {}): unknown {
    try {
        return walk(value, sensitiveNameMatcher(options), 0);
    } catch {
        return REDACTED;
    }
}

/**
 * Redacts openapi-fetch's `params` (`{ query, header, path, cookie }`):
 * sensitive query keys, non-allowlisted header values, and every cookie value.
 * `path` is left as-is, since the same values appear in the URL path.
 */
export function redactParams(params: unknown, options: RedactionOptions = {}): unknown {
    if (typeof params !== 'object' || params === null) {
        return params;
    }

    try {
        const result: Record<string, unknown> = { ...params };
        const { query, header, cookie } = result;

        if (isRecord(query)) {
            result['query'] = redactData(query, options);
        }
        if (isRecord(header)) {
            result['header'] = redactRequestHeaders(header, options);
        }
        if (isRecord(cookie)) {
            result['cookie'] = Object.fromEntries(Object.keys(cookie).map(key => [key, REDACTED]));
        }

        return result;
    } catch {
        return REDACTED;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Redacts sensitive keys in a body as produced by `parseBody`: structured
 * data, form-encoded text, or text holding JSON. Other text, including raw
 * XML, is returned as-is.
 */
export function redactBody(
    body: unknown,
    contentType: string | null,
    options: RedactionOptions = {}
): unknown {
    try {
        if (typeof body !== 'string') {
            return redactData(body, options);
        }

        const isSensitive = sensitiveNameMatcher(options);

        if (contentType?.toLowerCase().includes('application/x-www-form-urlencoded')) {
            const form = new URLSearchParams(body);
            const sensitiveKeys = [...form.keys()].filter(isSensitive);
            if (sensitiveKeys.length === 0) {
                return body;
            }
            for (const key of sensitiveKeys) {
                form.set(key, REDACTED);
            }
            return form.toString();
        }

        if (/^\s*[[{]/.test(body)) {
            const parsed = parseJson(body);
            if (parsed !== undefined) {
                const redacted = JSON.stringify(walk(parsed, isSensitive, 0));
                return redacted === JSON.stringify(parsed) ? body : redacted;
            }
        }

        return body;
    } catch {
        return REDACTED;
    }
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}

function walk(
    value: unknown,
    isSensitive: NameMatcher,
    depth: number,
    redactLeaves = false
): unknown {
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value !== 'object') {
        return redactLeaves ? REDACTED : value;
    }
    if (depth >= MAX_DEPTH) {
        return REDACTED;
    }
    if (Array.isArray(value)) {
        return value.map(item => walk(item, isSensitive, depth + 1, redactLeaves));
    }
    return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
            key,
            walk(child, isSensitive, depth + 1, redactLeaves || isSensitive(key)),
        ])
    );
}
