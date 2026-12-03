import MagicString from 'magic-string';
import { globSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { extname, resolve } from 'node:path';
import {
    createLogger,
    type BuildEnvironment,
    type EnvironmentOptions,
    type Logger,
    type LogOptions,
    type Plugin,
    type ViteBuilder,
} from 'vite';
import { resolveShims, type ConditionalShim } from './shim.js';
import {
    appendLoggerPatch,
    isPowertoolsLoggerModule,
    loadVirtualEntry,
    resolveVirtualEntryId,
    toVirtualEntryId,
} from './step-function-entry.js';

export interface HandlerBundleOptions {
    /** Max concurrent environment builds (default: Infinity) */
    concurrency?: number;
    /** Controls conditional shims (default: true).
     *  Pass false to disable all shims, or a ConditionalShim array to replace the built-ins. */
    shims?: boolean | ConditionalShim[];
    /** Additional modules to exclude from the bundle, appended to Node.js built-ins (default: []) */
    external?: Array<string | RegExp>;
    /** Extra Rolldown module type overrides (default: {}) */
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    moduleTypes?: {};
    /** Suppress noisy per-module/per-chunk build output for handler environments,
     *  keeping only the build-start, build-summary, and size/gzip lines (default: true) */
    quiet?: boolean;
    /** Add `stepFunctionExecutionId` and `rootStepFunctionExecutionId` from the Lambda
     *  ClientContext to every Powertools Logger line written during an invocation (default: false) */
    stepFunctionExecutionId?: boolean;
}

const ENV_PREFIX = 'handler';

// Native .node addons (e.g. cpu-features, sharp) cannot be bundled
const NATIVE_NODE_ADDONS = /\.node$/;

// Info-level lines to keep for handler environments; everything else (Rolldown's
// per-module/per-chunk progress output) is dropped to reduce noise with many handlers.
const KEEP_LOG_PATTERNS = [/^vite v[\d.]+ building /, /✓ built in /, /gzip:/];

/**
 * Wraps a Vite logger so `info` messages tagged with a handler environment are
 * filtered down to the build-start, build-summary, and size/gzip lines.
 */
function createQuietLogger(base: Logger): Logger {
    return {
        ...base,
        info(msg: string, options?: LogOptions) {
            if (
                options?.environment?.startsWith(`${ENV_PREFIX}_`) &&
                !KEEP_LOG_PATTERNS.some(pattern => pattern.test(msg))
            ) {
                return;
            }
            base.info(msg, options);
        },
    };
}

interface HandlerEnvironments {
    environments: Record<string, EnvironmentOptions>;
    /** Handler path relative to the handlers directory → absolute handler path.
     *  The allowlist of IDs the virtual entry module will load. */
    entries: Map<string, string>;
}

/**
 * Creates a Vite environment configuration for each handler file, producing
 * an ESM bundle per handler under `dist/<entryName>/index.mjs`.
 */
function buildHandlerEnvironments(
    handlersDir: string,
    options: HandlerBundleOptions
): HandlerEnvironments | undefined {
    const handlers = globSync(`${handlersDir}/**/*.ts`);
    if (!handlers.length) {
        return undefined;
    }

    const external: Array<string | RegExp> = [
        NATIVE_NODE_ADDONS,
        ...builtinModules,
        ...builtinModules.map(m => `node:${m}`),
        ...(options.external ?? []),
    ];

    const environments: Record<string, EnvironmentOptions> = {};
    const entries = new Map<string, string>();
    for (const handler of handlers) {
        const bundledPath = handler.replace(`${handlersDir}/`, '');
        entries.set(bundledPath, handler);
        const entryName = bundledPath.replace(extname(bundledPath), '');
        const envName = `${ENV_PREFIX}_${entryName.replace(/[^a-zA-Z0-9$_]/g, '_')}`;

        environments[envName] = {
            resolve: { noExternal: true },
            build: {
                license: false,
                outDir: `dist/${entryName}`,
                minify: false,
                // Use NODE_ENV rather than Vite's mode so sourcemaps are
                // controlled by the deploy-time environment, not the Vite
                // CLI --mode flag (Lambda builds always use `vite build`).
                sourcemap: process.env['NODE_ENV'] !== 'production',
                rolldownOptions: {
                    input: {
                        index: options.stepFunctionExecutionId
                            ? toVirtualEntryId(bundledPath)
                            : handler,
                    },
                    moduleTypes: { ...options.moduleTypes },
                    checks: { pluginTimings: false },
                    external,
                    output: {
                        entryFileNames: 'index.mjs',
                        format: 'esm',
                        comments: { legal: false },
                        codeSplitting: false,
                    },
                },
            },
        };
    }

    return { environments, entries };
}

/**
 * Builds all handler environments in batches, limiting the number of
 * concurrent builds to the given concurrency value.
 */
async function buildHandlersConcurrently(builder: ViteBuilder, concurrency: number): Promise<void> {
    const handlerEnvs = Object.entries(builder.environments)
        .filter(([name]) => name.startsWith(`${ENV_PREFIX}_`))
        .map(([, env]) => env as unknown as BuildEnvironment);

    const chunkSize = isFinite(concurrency) ? concurrency : handlerEnvs.length;
    const length = chunkSize > 0 ? Math.ceil(handlerEnvs.length / chunkSize) : 0;
    const chunks = Array.from({ length }, (_, i) =>
        handlerEnvs.slice(i * chunkSize, i * chunkSize + chunkSize)
    );
    for (const chunk of chunks) {
        await Promise.all(chunk.map(env => builder.build(env)));
    }
}

/**
 * Vite plugin that creates one build environment per handler file found under
 * the given subpath. Each handler is bundled as an ESM Node.js entry point.
 *
 * @param handlersPath - Path to the handler directory, resolved relative to Vite's `config.root` (falling back to `process.cwd()`).
 * @param options - Optional configuration for concurrency, shims, module types, and log verbosity.
 *
 * @example
 * ```ts
 * // vite.config.ts
 * import { defineConfig } from 'vite';
 * import { handlerBundle } from '@aligent/vite-plugin-handler';
 *
 * export default defineConfig({
 *   plugins: [handlerBundle('src/handlers', { concurrency: 4, quiet: false })],
 * });
 * ```
 */
export function handlerBundle(handlersPath: string, options: HandlerBundleOptions = {}): Plugin {
    const activeShims = resolveShims(options.shims);
    /** Shared across hooks because `config` discovers the handlers but `load` must check virtual entry IDs against them */
    let handlerEntries: Map<string, string> | undefined;

    return {
        name: 'handler-bundle',
        config(config) {
            // When running vitest, skip handler environments entirely
            if (process.env['VITEST'] === 'true') {
                return null;
            }

            if (handlersPath.includes('..')) {
                throw new Error('Invalid handler path: path traversal ("..") is not allowed');
            }

            const { customLogger, logLevel, root } = config;
            const { concurrency = Infinity, quiet = true } = options;

            const handlersDir = resolve(root || process.cwd(), handlersPath);
            const handlerEnvironments = buildHandlerEnvironments(handlersDir, options);

            if (!handlerEnvironments) {
                console.warn(`[handler-bundle] No handler files found in: ${handlersDir}`);
                return;
            }

            const { environments, entries } = handlerEnvironments;
            handlerEntries = entries;

            const quietLogger = createQuietLogger(customLogger ?? createLogger(logLevel));

            return {
                environments,
                ...(quiet ? { customLogger: quietLogger } : {}),
                builder: {
                    buildApp: (builder: ViteBuilder) =>
                        buildHandlersConcurrently(builder, concurrency),
                },
            };
        },
        resolveId(id) {
            return options.stepFunctionExecutionId ? resolveVirtualEntryId(id) : null;
        },
        load(id) {
            return loadVirtualEntry(id, handlerEntries);
        },
        transform(code, id) {
            if (!options.stepFunctionExecutionId || !isPowertoolsLoggerModule(id)) {
                return null;
            }

            const patched = appendLoggerPatch(code);
            if (patched === null) {
                this.warn(
                    `[handler-bundle] Unrecognised Powertools Logger module, step function execution IDs will not be logged: ${id}`
                );
            }
            return patched;
        },
        renderChunk(code) {
            const matched = activeShims.filter(s => s.needles.some(n => code.includes(n)));
            if (matched.length === 0) return null;

            const prefix = matched.map(s => s.statement).join('\n') + '\n';
            const ms = new MagicString(code);
            ms.prepend(prefix);
            return { code: ms.toString(), map: ms.generateMap({ hires: true }) };
        },
    };
}
