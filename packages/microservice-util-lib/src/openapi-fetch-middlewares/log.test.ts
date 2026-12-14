import { Logger, LogLevelThreshold } from '@aws-lambda-powertools/logger';
import type { LoggerInterface } from '@aws-lambda-powertools/logger/types';
import createClient, { type Middleware } from 'openapi-fetch';
import { type LogMethod, logMiddleware } from './log';
import type * as BodyParser from './utils/body-parser';
import { parseBody } from './utils/body-parser';
import { REDACTED } from './utils/redact';

interface paths {
    '/test/{id}': {
        post: {
            parameters: {
                path: { id: string };
                header?: { 'X-Session'?: string; 'X-Request-Id'?: string };
                cookie?: { sid?: string };
            };
            requestBody: { content: { 'application/json': Record<string, unknown> } };
            responses: { 200: { content: { 'application/json': unknown } } };
        };
    };
}

vi.mock('./utils/body-parser', async importOriginal => {
    const actual = await importOriginal<typeof BodyParser>();
    return { ...actual, parseBody: vi.fn(actual.parseBody) };
});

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

const clientWith = (middleware: Middleware, body: unknown = { message: 'ok' }) => {
    const client = createClient<paths>({
        baseUrl: 'https://api.example.com',
        fetch: vi.fn().mockResolvedValue(
            new Response(JSON.stringify(body), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            })
        ) as typeof fetch,
    });
    client.use(middleware);
    return client;
};

const post = (client: ReturnType<typeof clientWith>, body: Record<string, unknown> = {}) =>
    client.POST('/test/{id}', { params: { path: { id: '1' } }, body });

describe('logMiddleware', () => {
    it('should log the request and response at INFO by default', async () => {
        const logger = createLogger();

        await post(clientWith(logMiddleware('TestApi', logger)), { name: 'n' });

        expect(logger.info).toHaveBeenCalledTimes(2);
        expect(logger.info).toHaveBeenNthCalledWith(1, 'POST request to TestApi', {
            method: 'POST',
            baseUrl: 'https://api.example.com',
            url: 'https://api.example.com/test/1',
            params: { path: { id: '1' } },
            body: { name: 'n' },
        });
        expect(logger.info).toHaveBeenNthCalledWith(2, 'Response from TestApi', {
            status: 200,
            contentType: 'application/json',
            body: { message: 'ok' },
        });
    });

    it('should keep accepting a positional log level', async () => {
        const logger = createLogger();

        await post(clientWith(logMiddleware('TestApi', logger, 'DEBUG')));

        expect(logger.debug).toHaveBeenCalledTimes(2);
        expect(logger.info).not.toHaveBeenCalled();
    });

    it('should accept the log level in an options object', async () => {
        const logger = createLogger();

        await post(clientWith(logMiddleware('TestApi', logger, { logLevel: 'WARN' })));

        expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    it('should omit bodies when logBody is false', async () => {
        const logger = createLogger();

        await post(clientWith(logMiddleware('TestApi', logger, { logBody: false })), {
            name: 'n',
        });

        expect(logger.info.mock.calls[0]?.[1]).toMatchObject({ body: undefined });
        expect(logger.info.mock.calls[1]?.[1]).toMatchObject({ body: undefined });
    });

    it('should truncate bodies longer than maxBodyLength', async () => {
        const logger = createLogger();

        await post(
            clientWith(logMiddleware('TestApi', logger, { maxBodyLength: 10 }), {
                message: 'a'.repeat(100),
            })
        );

        const responseBody = logger.info.mock.calls[1]?.[1].body;
        expect(responseBody).toMatch(/^\{"message"… \[truncated \d+ characters\]$/);
    });

    it('should treat a negative maxBodyLength as 0', async () => {
        const logger = createLogger();

        await post(clientWith(logMiddleware('TestApi', logger, { maxBodyLength: -1 })));

        expect(logger.info.mock.calls[1]?.[1].body).toBe('… [truncated 16 characters]');
    });

    it('should log an empty baseUrl as-is', async () => {
        const logger = createLogger();
        const client = createClient<paths>({
            fetch: vi.fn().mockResolvedValue(new Response(null, { status: 204 })) as typeof fetch,
        });
        client.use(logMiddleware('TestApi', logger));

        await client.POST('https://api.example.com/test/{id}' as '/test/{id}', {
            params: { path: { id: '1' } },
            body: {},
        });

        expect(logger.info.mock.calls[0]?.[1].baseUrl).toBe('');
    });

    it('should redact extra body keys passed in redactKeys', async () => {
        const logger = createLogger();

        await post(clientWith(logMiddleware('TestApi', logger, { redactKeys: ['pin'] })), {
            pin: '1234',
            name: 'n',
        });

        expect(logger.info.mock.calls[0]?.[1].body).toEqual({ pin: REDACTED, name: 'n' });
    });

    it('should redact sensitive header and cookie params', async () => {
        const logger = createLogger();
        const client = clientWith(logMiddleware('TestApi', logger));

        await client.POST('/test/{id}', {
            params: {
                path: { id: '1' },
                header: { 'X-Session': 'session-value', 'X-Request-Id': 'req-1' },
                cookie: { sid: 'cookie-value' },
            },
            body: {},
        });

        expect(logger.info.mock.calls[0]?.[1].params).toEqual({
            path: { id: '1' },
            header: { 'X-Session': REDACTED, 'X-Request-Id': 'req-1' },
            cookie: { sid: REDACTED },
        });
    });

    it('should not log headers', async () => {
        const logger = createLogger();
        const client = clientWith(logMiddleware('TestApi', logger));
        client.use({
            onRequest({ request }) {
                request.headers.set('Authorization', 'Bearer secret-token');
            },
        });

        await post(client);

        expect(JSON.stringify(logger.info.mock.calls)).not.toContain('secret-token');
    });

    describe('with skipWhenDisabled', () => {
        const skipping = (level: LogMethod) =>
            ({ logLevel: level, skipWhenDisabled: true }) as const;

        const leveledLogger = (level: string) =>
            Object.assign(createLogger(), { getLevelName: () => level });

        beforeEach(() => {
            vi.mocked(parseBody).mockClear();
        });

        it('should not read or parse bodies, nor call the logger', async () => {
            const logger = leveledLogger('INFO');

            await post(clientWith(logMiddleware('TestApi', logger, skipping('DEBUG'))), {
                name: 'n',
            });

            expect(parseBody).not.toHaveBeenCalled();
            expect(logger.debug).not.toHaveBeenCalled();
        });

        it('should log the redacted body when the level is enabled', async () => {
            const logger = leveledLogger('DEBUG');

            await post(clientWith(logMiddleware('TestApi', logger, skipping('DEBUG'))), {
                client_secret: 'abc',
            });

            expect(parseBody).toHaveBeenCalled();
            expect(logger.debug.mock.calls[0]?.[1].body).toEqual({ client_secret: REDACTED });
        });

        it('should follow level changes between requests', async () => {
            let level = 'INFO';
            const logger = Object.assign(createLogger(), { getLevelName: () => level });
            const middleware = logMiddleware('TestApi', logger, skipping('DEBUG'));

            await post(clientWith(middleware));
            level = 'DEBUG';
            await post(clientWith(middleware));

            expect(logger.debug).toHaveBeenCalledTimes(2);
        });

        it('should not skip by default, so Powertools log buffering still gets the lines', async () => {
            const logger = leveledLogger('INFO');

            await post(clientWith(logMiddleware('TestApi', logger, 'DEBUG')));

            expect(parseBody).toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledTimes(2);
        });

        it('should log as before for a logger without getLevelName', async () => {
            const logger = createLogger();

            await post(clientWith(logMiddleware('TestApi', logger, skipping('DEBUG'))));

            expect(logger.debug).toHaveBeenCalledTimes(2);
        });
    });

    // Pins log.ts's copy of the thresholds: a real Logger at each level must log
    // exactly when Powertools' `LogLevelThreshold` says so. Only their order matters.
    describe("matches Powertools' level thresholds", () => {
        type Level = keyof typeof LogLevelThreshold;
        const loggerLevels = Object.keys(LogLevelThreshold) as Level[];
        const lineLevels = loggerLevels.filter(
            (level): level is Exclude<Level, 'SILENT'> => level !== 'SILENT'
        );
        const cases = loggerLevels.flatMap(loggerLevel =>
            lineLevels.map(lineLevel => [loggerLevel, lineLevel] as const)
        );

        it.each(cases)('a %s logger with %s lines', async (loggerLevel, lineLevel) => {
            const logger = new Logger({ logLevel: loggerLevel });
            const method = lineLevel.toLowerCase() as Lowercase<typeof lineLevel>;
            // Before the middleware is created, as it binds the logger's method then.
            const spy = vi.spyOn(logger, method).mockImplementation(() => undefined);

            await post(
                clientWith(
                    logMiddleware('TestApi', logger, {
                        logLevel: lineLevel,
                        skipWhenDisabled: true,
                    })
                )
            );

            const enabled = LogLevelThreshold[loggerLevel] <= LogLevelThreshold[lineLevel];
            expect(spy).toHaveBeenCalledTimes(enabled ? 2 : 0);
        });
    });
});
