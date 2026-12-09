import {
    REDACTED,
    redactBody,
    redactData,
    redactParams,
    redactRequestHeaders,
    redactResponseHeaders,
    redactUrl,
} from './redact';

const ENCODED_REDACTED = encodeURIComponent(REDACTED);

describe('redactRequestHeaders', () => {
    it('should keep allowlisted values and redact every other value, keeping names', () => {
        const headers = new Headers({
            Authorization: 'Basic dXNlcjpwYXNz',
            'X-My-Key': 'key',
            'X-Session': 'session',
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Request-Id': 'req-1',
        });

        expect(redactRequestHeaders(headers)).toEqual({
            authorization: REDACTED,
            'x-my-key': REDACTED,
            'x-session': REDACTED,
            'content-type': 'application/json',
            accept: 'application/json',
            'x-request-id': 'req-1',
        });
    });

    it('should keep values for extra allowed headers, case-insensitively', () => {
        const headers = new Headers({ 'x-tenant': 'acme', 'x-session': 'secret' });

        expect(redactRequestHeaders(headers, { allowHeaders: ['X-Tenant'] })).toEqual({
            'x-tenant': 'acme',
            'x-session': REDACTED,
        });
    });

    it('should accept a plain object', () => {
        expect(redactRequestHeaders({ 'X-Api-Key': 'k', Accept: '*/*' })).toEqual({
            'X-Api-Key': REDACTED,
            Accept: '*/*',
        });
    });
});

describe('redactResponseHeaders', () => {
    it('should redact sensitive names only', () => {
        const headers = new Headers({
            'Content-Type': 'application/json',
            'Retry-After': '30',
            'X-Auth-Token': 'issued',
        });
        headers.append('Set-Cookie', 'sid=abc; HttpOnly');

        expect(redactResponseHeaders(headers)).toEqual({
            'content-type': 'application/json',
            'retry-after': '30',
            'x-auth-token': REDACTED,
            'set-cookie': REDACTED,
        });
    });

    it('should redact extra names from redactKeys', () => {
        const headers = new Headers({ 'x-session': 'abc' });

        expect(redactResponseHeaders(headers, { redactKeys: ['X-Session'] })).toEqual({
            'x-session': REDACTED,
        });
    });
});

describe('redactUrl', () => {
    it('should redact sensitive query values and keep the rest', () => {
        const redacted = new URL(
            redactUrl(
                'https://api.example.com/x?api_key=a&page=2&access_token=b&client_secret=c&password=d&token=e&oauth_signature=f&apiKey=g'
            )
        );

        expect(Object.fromEntries(redacted.searchParams)).toEqual({
            api_key: REDACTED,
            page: '2',
            access_token: REDACTED,
            client_secret: REDACTED,
            password: REDACTED,
            token: REDACTED,
            oauth_signature: REDACTED,
            apiKey: REDACTED,
        });
    });

    it('should redact extra keys', () => {
        expect(redactUrl('https://a.test/?pin=1234&id=1', { redactKeys: ['PIN'] })).toBe(
            `https://a.test/?pin=${ENCODED_REDACTED}&id=1`
        );
    });

    it('should drop userinfo', () => {
        expect(redactUrl('https://user:pass@a.test/path')).toBe('https://a.test/path');
    });

    it('should return a URL with nothing to redact unchanged', () => {
        expect(redactUrl('https://a.test')).toBe('https://a.test');
        expect(redactUrl('https://a.test/p?q=a%20b')).toBe('https://a.test/p?q=a%20b');
    });

    it('should return an empty or relative URL without a query unchanged', () => {
        expect(redactUrl('')).toBe('');
        expect(redactUrl('/relative/path')).toBe('/relative/path');
    });

    it('should fail closed on an unparseable URL', () => {
        expect(redactUrl('not a url?token=abc')).toBe(REDACTED);
    });
});

describe('redactData', () => {
    it('should redact sensitive keys at any depth and in arrays', () => {
        const data = {
            client_secret: 'abc',
            name: 'n',
            nested: { password: 'p', keep: 1 },
            list: [{ accessToken: 't', id: 1 }],
        };

        expect(redactData(data)).toEqual({
            client_secret: REDACTED,
            name: 'n',
            nested: { password: REDACTED, keep: 1 },
            list: [{ accessToken: REDACTED, id: 1 }],
        });
        expect(data.client_secret).toBe('abc');
    });

    it('should redact extra keys, treating _ and - alike', () => {
        expect(
            redactData({ pin: '1234', session_id: 's' }, { redactKeys: ['pin', 'session-id'] })
        ).toEqual({ pin: REDACTED, session_id: REDACTED });
    });

    it('should keep the shape of objects and arrays under a sensitive key', () => {
        expect(
            redactData({
                errors: { password: ['too short', 'needs a digit'] },
                credentials: { user: 'u', pass: 'p', expires: null },
            })
        ).toEqual({
            errors: { password: [REDACTED, REDACTED] },
            credentials: { user: REDACTED, pass: REDACTED, expires: null },
        });
    });

    it('should redact other common credential names', () => {
        expect(
            redactData({ key: 'k', sig: 's', pwd: 'p', aws_access_key_id: 'a', private_key: 'x' })
        ).toEqual({
            key: REDACTED,
            sig: REDACTED,
            pwd: REDACTED,
            aws_access_key_id: REDACTED,
            private_key: REDACTED,
        });
        expect(redactData({ keyword: 'k', design: 'd' })).toEqual({ keyword: 'k', design: 'd' });
    });

    it('should fail closed when walking throws', () => {
        const hostile = new Proxy(
            {},
            {
                ownKeys() {
                    throw new Error('nope');
                },
            }
        );

        expect(redactData(hostile)).toBe(REDACTED);
        expect(redactBody(hostile, 'application/json')).toBe(REDACTED);
        expect(redactRequestHeaders(hostile)).toEqual({});
    });
});

describe('redactBody', () => {
    it('should redact form-encoded bodies', () => {
        const redacted = redactBody(
            'grant_type=client_credentials&client_id=id&client_secret=abc',
            'application/x-www-form-urlencoded'
        );

        expect(Object.fromEntries(new URLSearchParams(redacted as string))).toEqual({
            grant_type: 'client_credentials',
            client_id: 'id',
            client_secret: REDACTED,
        });
    });

    it('should leave a form body with nothing to redact unchanged', () => {
        expect(redactBody('a=1+2&b=x', 'application/x-www-form-urlencoded')).toBe('a=1+2&b=x');
    });

    it('should redact JSON held in a string body', () => {
        expect(redactBody('{"client_secret":"abc","id":1}', 'text/plain')).toBe(
            `{"client_secret":"${REDACTED}","id":1}`
        );
    });

    it('should leave other strings and primitives unchanged', () => {
        expect(redactBody('plain text', 'text/plain')).toBe('plain text');
        expect(redactBody('{ "id": 1 }', 'text/plain')).toBe('{ "id": 1 }');
        expect(redactBody('{ not json', null)).toBe('{ not json');
        expect(redactBody(null, null)).toBeNull();
        expect(redactBody(42, null)).toBe(42);
    });
});

describe('redactParams', () => {
    it('should redact query keys, non-allowlisted headers and all cookies, keeping path', () => {
        expect(
            redactParams({
                path: { id: '1' },
                query: { access_token: 't', page: 2 },
                header: { 'X-Session': 's', 'X-Request-Id': 'r' },
                cookie: { sid: 'c' },
            })
        ).toEqual({
            path: { id: '1' },
            query: { access_token: REDACTED, page: 2 },
            header: { 'X-Session': REDACTED, 'X-Request-Id': 'r' },
            cookie: { sid: REDACTED },
        });
    });

    it('should pass through non-object params', () => {
        expect(redactParams(undefined)).toBeUndefined();
    });
});
