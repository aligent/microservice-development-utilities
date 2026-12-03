/**
 * Build-time helpers for the `stepFunctionExecutionId` option: the virtual entry
 * module that wraps each handler, and the patch appended to the Powertools Logger.
 *
 * Kept apart from `step-function-context.ts`, which is bundled into every Lambda
 * and so must not pull in build-only dependencies such as `magic-string`.
 */
import MagicString, { type SourceMap } from 'magic-string';
import { fileURLToPath } from 'node:url';

/**
 * Handler entries are routed through a virtual module so the exported `handler`
 * can be wrapped without touching the handler source.
 */
const VIRTUAL_ENTRY_PREFIX = 'virtual:handler-entry:';
const RESOLVED_VIRTUAL_ENTRY_PREFIX = `\0${VIRTUAL_ENTRY_PREFIX}`;

/**
 * Quoted import specifier for the runtime module, ready to splice into generated code.
 * Extensionless so it resolves to the .ts source in tests and the emitted .js when published.
 */
const STEP_FUNCTION_CONTEXT_SPECIFIER = JSON.stringify(
    fileURLToPath(new URL('./step-function-context', import.meta.url))
);

/** Only the ESM build is patched — it is what the `import` condition resolves to */
const POWERTOOLS_LOGGER_MODULE =
    /[\\/]@aws-lambda-powertools[\\/]logger[\\/]lib[\\/]esm[\\/]Logger\.js$/;
const POWERTOOLS_LOGGER_EXPORT = 'export { Logger };';

/**
 * Virtual entry ID for a handler.
 *
 * Takes the path relative to the handlers directory: Rolldown prints virtual IDs
 * verbatim in the bundle, so an absolute path would leak the build machine's layout.
 */
export function toVirtualEntryId(bundledPath: string): string {
    return `${VIRTUAL_ENTRY_PREFIX}${bundledPath}`;
}

/**
 * `resolveId` result for a virtual entry ID, or `null` for any other module.
 * The `\0` prefix stops other plugins from trying to resolve it as a file.
 */
export function resolveVirtualEntryId(id: string): string | null {
    return id.startsWith(VIRTUAL_ENTRY_PREFIX) ? `\0${id}` : null;
}

/**
 * Source for the virtual entry module: re-exports everything from the handler
 * file, replacing `handler` with a version that records the Step Functions
 * execution IDs for the duration of each invocation.
 */
function renderVirtualEntry(handlerPath: string): string {
    const handlerModule = JSON.stringify(handlerPath);
    return [
        `import * as __handlerModule from ${handlerModule};`,
        `import { wrapHandler as __wrapHandler } from ${STEP_FUNCTION_CONTEXT_SPECIFIER};`,
        `export * from ${handlerModule};`,
        'export const handler = __wrapHandler(__handlerModule.handler);',
    ].join('\n');
}

/**
 * `load` result for a resolved virtual entry ID, or `null` for any other module.
 *
 * Only serves IDs found in `entries`, so an arbitrary `virtual:handler-entry:<path>`
 * import cannot pull in files outside the discovered handlers (e.g. via `../` or an
 * absolute path).
 *
 * @param entries - Handler path relative to the handlers directory → absolute handler path
 */
export function loadVirtualEntry(
    id: string,
    entries: ReadonlyMap<string, string> | undefined
): string | null {
    if (!id.startsWith(RESOLVED_VIRTUAL_ENTRY_PREFIX)) {
        return null;
    }

    if (entries === undefined) {
        throw new Error(
            `[handler-bundle] Cannot load ${id}: the handlers directory has not been resolved`
        );
    }

    const handlerPath = entries.get(id.slice(RESOLVED_VIRTUAL_ENTRY_PREFIX.length));
    if (handlerPath === undefined) {
        throw new Error(
            `[handler-bundle] Cannot load ${id}: not a handler discovered in the handlers directory`
        );
    }

    return renderVirtualEntry(handlerPath);
}

/**
 * Matches the file that defines `Logger` rather than the package entry, because the
 * appended patch call references the class binding that is only in scope there.
 */
export function isPowertoolsLoggerModule(id: string): boolean {
    return POWERTOOLS_LOGGER_MODULE.test(id);
}

/**
 * Appends a call that patches the Powertools `Logger` class to add the execution IDs.
 *
 * Returns `null` when the module doesn't end with the expected `Logger` export, so a
 * Powertools release that changes its layout is skipped rather than broken.
 */
export function appendLoggerPatch(code: string): { code: string; map: SourceMap } | null {
    if (!code.includes(POWERTOOLS_LOGGER_EXPORT)) {
        return null;
    }

    const ms = new MagicString(code);
    ms.append(
        [
            '',
            `import { patchPowertoolsLogger as __patchPowertoolsLogger } from ${STEP_FUNCTION_CONTEXT_SPECIFIER};`,
            '__patchPowertoolsLogger(Logger);',
            '',
        ].join('\n')
    );
    return { code: ms.toString(), map: ms.generateMap({ hires: true }) };
}
