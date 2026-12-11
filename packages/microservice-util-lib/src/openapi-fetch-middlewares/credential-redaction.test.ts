import type { LoggerInterface } from '@aws-lambda-powertools/logger/types';
import { inspect } from 'node:util';
import createClient, { type Middleware } from 'openapi-fetch';
import {
    apiKeyAuthMiddleware,
    basicAuthMiddleware,
    oAuth10aAuthMiddleware,
    oAuth20AuthMiddleware,
} from './authentications';
import { logMiddleware } from './log';
import { requestTimeout } from './request-timeout';
import { throwOnNotOk } from './throw-on-not-ok';
import type { HttpResponseError } from './utils/http-response-error';
import { isHttpResponseError } from './utils/http-response-error';
import { REDACTED } from './utils/redact';

interface paths {
    '/test': {
        get: { responses: { 200: { content: { 'application/json': unknown } } } };
        post: {
            requestBody: { content: { 'application/json': Record<string, unknown> } };
            responses: { 200: { content: { 'application/json': unknown } } };
        };
    };
}

const failingResponse = (headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ error: 'boom' }), {
        status: 500,
        statusText: 'Internal Server Error',
        headers: { 'Content-Type': 'application/json', ...headers },
    });

const clientWith = (response: Response, ...middleware: Middleware[]) => {
    const client = createClient<paths>({
        baseUrl: 'https://api.example.com',
        fetch: vi.fn().mockResolvedValue(response) as typeof fetch,
    });
    client.use(...middleware);
    return client;
};

const catchHttpError = async (promise: Promise<unknown>): Promise<HttpResponseError> => {
    const error = await promise.then(
        () => undefined,
        (err: unknown) => err
    );
    if (!isHttpResponseError(error)) {
        throw new Error(`Expected an HttpResponseError, got ${String(error)}`);
    }
    return error;
};

/** Every way an error commonly gets serialised into a log. */
const serialisations = (error: HttpResponseError) => [
    JSON.stringify(error.toJson()),
    JSON.stringify(error),
    inspect(error, { depth: null }),
];

const expectNoSecrets = (error: HttpResponseError, secrets: string[]) => {
    for (const output of serialisations(error)) {
        for (const secret of secrets) {
            expect(output).not.toContain(secret);
        }
    }
};

/** Walks every own property reachable from `root`. */
const reachableValues = (root: unknown): unknown[] => {
    const seen = new Set<unknown>();
    const queue: unknown[] = [root];
    while (queue.length > 0) {
        const value = queue.shift();
        if (typeof value !== 'object' || value === null || seen.has(value)) {
            continue;
        }
        seen.add(value);
        for (const key of Reflect.ownKeys(value)) {
            queue.push((value as Record<PropertyKey, unknown>)[key]);
        }
    }
    return [...seen];
};

describe('credential redaction in HttpResponseError', () => {
    it('should not leak Basic auth credentials', async () => {
        const password = 'sup3r-s3cret-pw';
        const encoded = Buffer.from(`user:${password}`).toString('base64');
        const client = clientWith(
            failingResponse(),
            basicAuthMiddleware({ credentials: { username: 'user', password } }),
            throwOnNotOk()
        );

        const error = await catchHttpError(client.GET('/test'));

        expect(error.request.headers['authorization']).toBe(REDACTED);
        expectNoSecrets(error, [password, encoded]);
    });

    it('should not leak an OAuth 2.0 bearer token', async () => {
        const token = 'bearer-token-value-123';
        const client = clientWith(
            failingResponse(),
            oAuth20AuthMiddleware({ token }),
            throwOnNotOk()
        );

        const error = await catchHttpError(client.GET('/test'));

        expect(error.request.headers['authorization']).toBe(REDACTED);
        expectNoSecrets(error, [token]);
    });

    it('should not leak an OAuth 1.0a Authorization header', async () => {
        const client = clientWith(
            failingResponse(),
            oAuth10aAuthMiddleware({
                algorithm: 'HMAC-SHA256',
                credentials: {
                    consumerKey: 'consumer-key-value',
                    consumerSecret: 'consumer-secret-value',
                    token: 'oauth-token-value',
                    tokenSecret: 'token-secret-value',
                },
            }),
            throwOnNotOk()
        );

        const error = await catchHttpError(client.GET('/test'));

        expect(error.request.headers['authorization']).toBe(REDACTED);
        expectNoSecrets(error, ['consumer-key-value', 'oauth-token-value', 'oauth_signature=']);
    });

    it('should redact the custom header set by apiKeyAuthMiddleware with no extra configuration', async () => {
        const key = 'my-custom-api-key-value';
        const client = clientWith(
            failingResponse(),
            apiKeyAuthMiddleware({ header: 'X-My-Key', value: key }),
            requestTimeout(5_000),
            throwOnNotOk()
        );

        const error = await catchHttpError(client.GET('/test'));

        expect(error.request.headers['x-my-key']).toBe(REDACTED);
        expectNoSecrets(error, [key]);
    });

    it('should redact custom credential headers without configuration', async () => {
        const client = clientWith(
            failingResponse(),
            {
                onRequest({ request }) {
                    request.headers.set('X-Erp-Username', 'login-name-value');
                    request.headers.set('X-Erp-Password', 'erp-password-value');
                    request.headers.set('X-Session', 'erp-session-value');
                },
            },
            throwOnNotOk()
        );

        const error = await catchHttpError(client.GET('/test'));

        expect(error.request.headers).toMatchObject({
            'x-erp-username': REDACTED,
            'x-erp-password': REDACTED,
            'x-session': REDACTED,
        });
        expectNoSecrets(error, ['login-name-value', 'erp-password-value', 'erp-session-value']);
    });

    it('should keep request header values listed in allowHeaders', async () => {
        const client = clientWith(
            failingResponse(),
            {
                onRequest({ request }) {
                    request.headers.set('X-Tenant', 'acme');
                },
            },
            throwOnNotOk({ allowHeaders: ['X-Tenant'] })
        );

        const error = await catchHttpError(client.GET('/test'));

        expect(error.request.headers['x-tenant']).toBe('acme');
    });

    it('should redact sensitive query parameters in url and params', async () => {
        const client = clientWith(failingResponse(), throwOnNotOk());

        const error = await catchHttpError(
            client.GET('/test', { params: { query: { api_key: 'abc-key', page: 2 } } })
        );

        expect(Object.fromEntries(new URL(error.request.url).searchParams)).toEqual({
            api_key: REDACTED,
            page: '2',
        });
        expect(error.request.params).toEqual({ api_key: REDACTED, page: '2' });
        expectNoSecrets(error, ['abc-key']);
    });

    it('should leave bodies out when captureBodies is false', async () => {
        const client = clientWith(failingResponse(), throwOnNotOk({ captureBodies: false }));

        const error = await catchHttpError(client.POST('/test', { body: { name: 'widget' } }));

        expect(error.request.body).toBeNull();
        expect(error.response.body).toBeNull();
    });

    it('should redact sensitive JSON request body keys', async () => {
        const client = clientWith(failingResponse(), throwOnNotOk());

        const error = await catchHttpError(
            client.POST('/test', { body: { client_secret: 'abc-secret', client_id: 'id' } })
        );

        expect(error.request.body).toEqual({ client_secret: REDACTED, client_id: 'id' });
        expectNoSecrets(error, ['abc-secret']);
    });

    it('should redact sensitive response headers and body keys', async () => {
        const response = new Response(
            JSON.stringify({ access_token: 'leaked-token', error: 'partial' }),
            {
                status: 502,
                statusText: 'Bad Gateway',
                headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=abc123' },
            }
        );
        const client = clientWith(response, throwOnNotOk());

        const error = await catchHttpError(client.GET('/test'));

        expect(error.response.headers['set-cookie']).toBe(REDACTED);
        expect(error.response.body).toEqual({ access_token: REDACTED, error: 'partial' });
        expectNoSecrets(error, ['leaked-token', 'sid=abc123']);
    });

    it('should leave non-sensitive headers, params and body keys unchanged', async () => {
        const client = clientWith(
            failingResponse({ 'X-Request-Id': 'req-1' }),
            {
                onRequest({ request }) {
                    request.headers.set('X-Correlation-Id', 'corr-1');
                },
            },
            throwOnNotOk()
        );

        const error = await catchHttpError(
            client.POST('/test', {
                params: { query: { page: 2, sort: 'name' } },
                body: { name: 'widget', qty: 3 },
            })
        );

        expect(error.request.url).toBe('https://api.example.com/test?page=2&sort=name');
        expect(error.request.params).toEqual({ page: '2', sort: 'name' });
        expect(error.request.headers).toMatchObject({
            'x-correlation-id': 'corr-1',
            'content-type': 'application/json',
        });
        expect(error.request.body).toEqual({ name: 'widget', qty: 3 });
        expect(error.response.headers['x-request-id']).toBe('req-1');
        expect(error.response.body).toEqual({ error: 'boom' });
    });

    it('should not expose the raw Request or Response through its own properties', async () => {
        const client = clientWith(
            failingResponse(),
            oAuth20AuthMiddleware({ token: 't' }),
            throwOnNotOk()
        );

        const error = await catchHttpError(client.GET('/test'));

        const leaked = reachableValues(error).filter(
            value =>
                value instanceof Request || value instanceof Response || value instanceof Headers
        );
        expect(leaked).toEqual([]);
    });
});

describe('credential redaction in logMiddleware', () => {
    const createLogger = () => {
        const logger = {
            info: vi.fn(),
            debug: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            critical: vi.fn(),
            trace: vi.fn(),
        };
        return logger as typeof logger & LoggerInterface;
    };

    it('should redact the query string and JSON body keys', async () => {
        const logger = createLogger();
        const client = clientWith(
            new Response(JSON.stringify({ access_token: 'issued-token', expires_in: 3600 }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            }),
            logMiddleware('TestApi', logger)
        );

        await client.POST('/test', {
            params: { query: { api_key: 'abc-key', page: 1 } },
            body: { client_secret: 'abc-secret', client_id: 'id' },
        });

        const [requestCall, responseCall] = logger.info.mock.calls;
        expect(requestCall?.[1]).toMatchObject({
            url: `https://api.example.com/test?api_key=${encodeURIComponent(REDACTED)}&page=1`,
            params: { query: { api_key: REDACTED, page: 1 } },
            body: { client_secret: REDACTED, client_id: 'id' },
        });
        expect(responseCall?.[1]).toMatchObject({
            body: { access_token: REDACTED, expires_in: 3600 },
        });

        const logged = JSON.stringify(logger.info.mock.calls);
        expect(logged).not.toContain('abc-key');
        expect(logged).not.toContain('abc-secret');
        expect(logged).not.toContain('issued-token');
    });
});
