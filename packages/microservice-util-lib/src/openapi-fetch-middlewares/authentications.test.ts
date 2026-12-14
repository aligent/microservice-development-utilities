import createClient from 'openapi-fetch';
import {
    apiKeyAuthMiddleware,
    basicAuthMiddleware,
    oAuth10aAuthMiddleware,
    oAuth20AuthMiddleware,
} from './authentications';
import * as oauth10aAuth from './oauth10a/oauth10a';
import type { ApiKey, Basic, OAuth10a, OAuth20 } from './types/authentications';

interface paths {
    '/path': { get: object };
}

describe('authentications middlewares', () => {
    let mockFetch: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        mockFetch = vi.fn();
        mockFetch.mockResolvedValue(
            new Response(JSON.stringify({ message: 'success' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            })
        );
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('apiKeyAuthMiddleware should set the API key in the correct header', async () => {
        const config: ApiKey = {
            header: 'x-api-key',
            value: () => new Promise(resolve => resolve('mock-api-key')),
        };

        const client = createClient<paths>({
            baseUrl: 'https://base.url/api',
            fetch: mockFetch as typeof fetch,
        });
        client.use(apiKeyAuthMiddleware(config));

        await client.GET('/path');
        expect(mockFetch).toHaveBeenCalledOnce();

        const request = mockFetch.mock.calls?.[0]?.[0] as Request;
        expect(request.headers.get('x-api-key')).toBe('mock-api-key');
    });

    it('basicAuthMiddleware should set the Authorization header with the correct Basic auth', async () => {
        const config: Basic = {
            credentials: vi.fn().mockResolvedValue({ username: 'user', password: 'pass' }),
        };

        const client = createClient<paths>({
            baseUrl: 'https://base.url/api',
            fetch: mockFetch as typeof fetch,
        });
        client.use(basicAuthMiddleware(config));

        await client.GET('/path');
        expect(mockFetch).toHaveBeenCalledOnce();

        const request = mockFetch.mock.calls?.[0]?.[0] as Request;
        expect(request.headers.get('Authorization')).toBe(
            'Basic ' + Buffer.from('user:pass').toString('base64')
        );
    });

    it('oAuth10aAuthMiddleware should set the Authorization header with the correct OAuth 1.0a params', async () => {
        vi.spyOn(oauth10aAuth, 'generateOauthParams').mockResolvedValue('mock-oauth-params');

        const config: OAuth10a = {
            algorithm: 'HMAC-SHA256',
            credentials: vi.fn().mockResolvedValue({
                consumerKey: 'k',
                consumerSecret: 's',
                token: 't',
                tokenSecret: 'ts',
            }),
        };

        const client = createClient<paths>({
            baseUrl: 'https://base.url/api',
            fetch: mockFetch as typeof fetch,
        });
        client.use(oAuth10aAuthMiddleware(config));

        await client.GET('/path');
        expect(mockFetch).toHaveBeenCalledOnce();

        const request = mockFetch.mock.calls?.[0]?.[0] as Request;
        expect(request.headers.get('Authorization')).toBe(`OAuth mock-oauth-params`);
    });

    it('oAuth20AuthMiddleware should set the Authorization header with the correct OAuth 2.0 token', async () => {
        const config: OAuth20 = {
            token: vi.fn().mockResolvedValue('mock-access-token'),
            tokenType: 'Mock',
        };

        const client = createClient<paths>({
            baseUrl: 'https://base.url/api',
            fetch: mockFetch as typeof fetch,
        });
        client.use(oAuth20AuthMiddleware(config));

        await client.GET('/path');
        expect(mockFetch).toHaveBeenCalledOnce();

        const request = mockFetch.mock.calls?.[0]?.[0] as Request;
        expect(request.headers.get('Authorization')).toBe('Mock mock-access-token');
    });

    it('oAuth20AuthMiddleware should default to Bearer token type if not specified', async () => {
        const config: OAuth20 = {
            token: vi.fn().mockResolvedValue('mock-access-token'),
        };

        const client = createClient<paths>({
            baseUrl: 'https://base.url/api',
            fetch: mockFetch as typeof fetch,
        });
        client.use(oAuth20AuthMiddleware(config));

        await client.GET('/path');
        expect(mockFetch).toHaveBeenCalledOnce();

        const request = mockFetch.mock.calls?.[0]?.[0] as Request;
        expect(request.headers.get('Authorization')).toBe('Bearer mock-access-token');
    });

    describe('static and sync function values', () => {
        it('apiKeyAuthMiddleware should accept a static string value', async () => {
            const config: ApiKey = {
                header: 'x-api-key',
                value: 'static-api-key',
            };

            const client = createClient<paths>({
                baseUrl: 'https://base.url/api',
                fetch: mockFetch as typeof fetch,
            });
            client.use(apiKeyAuthMiddleware(config));

            await client.GET('/path');

            const request = mockFetch.mock.calls?.[0]?.[0] as Request;
            expect(request.headers.get('x-api-key')).toBe('static-api-key');
        });

        it('apiKeyAuthMiddleware should accept a sync function value', async () => {
            const config: ApiKey = {
                header: 'x-api-key',
                value: () => 'sync-api-key',
            };

            const client = createClient<paths>({
                baseUrl: 'https://base.url/api',
                fetch: mockFetch as typeof fetch,
            });
            client.use(apiKeyAuthMiddleware(config));

            await client.GET('/path');

            const request = mockFetch.mock.calls?.[0]?.[0] as Request;
            expect(request.headers.get('x-api-key')).toBe('sync-api-key');
        });

        it('basicAuthMiddleware should accept a static credentials object', async () => {
            const config: Basic = {
                credentials: { username: 'user', password: 'pass' },
            };

            const client = createClient<paths>({
                baseUrl: 'https://base.url/api',
                fetch: mockFetch as typeof fetch,
            });
            client.use(basicAuthMiddleware(config));

            await client.GET('/path');

            const request = mockFetch.mock.calls?.[0]?.[0] as Request;
            expect(request.headers.get('Authorization')).toBe(
                'Basic ' + Buffer.from('user:pass').toString('base64')
            );
        });

        it('basicAuthMiddleware should accept a sync function returning credentials', async () => {
            const config: Basic = {
                credentials: () => ({ username: 'user', password: 'pass' }),
            };

            const client = createClient<paths>({
                baseUrl: 'https://base.url/api',
                fetch: mockFetch as typeof fetch,
            });
            client.use(basicAuthMiddleware(config));

            await client.GET('/path');

            const request = mockFetch.mock.calls?.[0]?.[0] as Request;
            expect(request.headers.get('Authorization')).toBe(
                'Basic ' + Buffer.from('user:pass').toString('base64')
            );
        });

        it('oAuth20AuthMiddleware should accept a static token string', async () => {
            const config: OAuth20 = {
                token: 'static-token',
                tokenType: 'Bearer',
            };

            const client = createClient<paths>({
                baseUrl: 'https://base.url/api',
                fetch: mockFetch as typeof fetch,
            });
            client.use(oAuth20AuthMiddleware(config));

            await client.GET('/path');

            const request = mockFetch.mock.calls?.[0]?.[0] as Request;
            expect(request.headers.get('Authorization')).toBe('Bearer static-token');
        });

        it('oAuth20AuthMiddleware should accept a sync function returning a token', async () => {
            const config: OAuth20 = {
                token: () => 'sync-token',
                tokenType: 'Bearer',
            };

            const client = createClient<paths>({
                baseUrl: 'https://base.url/api',
                fetch: mockFetch as typeof fetch,
            });
            client.use(oAuth20AuthMiddleware(config));

            await client.GET('/path');

            const request = mockFetch.mock.calls?.[0]?.[0] as Request;
            expect(request.headers.get('Authorization')).toBe('Bearer sync-token');
        });

        it('oAuth10aAuthMiddleware should accept a static credentials object', async () => {
            vi.spyOn(oauth10aAuth, 'generateOauthParams').mockResolvedValue('mock-oauth-params');

            const config: OAuth10a = {
                algorithm: 'HMAC-SHA256',
                credentials: {
                    consumerKey: 'k',
                    consumerSecret: 's',
                    token: 't',
                    tokenSecret: 'ts',
                },
            };

            const client = createClient<paths>({
                baseUrl: 'https://base.url/api',
                fetch: mockFetch as typeof fetch,
            });
            client.use(oAuth10aAuthMiddleware(config));

            await client.GET('/path');

            const request = mockFetch.mock.calls?.[0]?.[0] as Request;
            expect(request.headers.get('Authorization')).toBe('OAuth mock-oauth-params');
        });
    });
});
