import { join, relative } from 'node:path';
import { build, type Plugin, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';

/**
 * Bundles handlers against the package source the way a consumer's Lambda
 * build would. Dependencies stay external so the output's `imports` show which
 * SDK clients a retained module dragged in.
 *
 * Bundling from `src/` does not cover the published build layout
 * (`preserveModules` in `rollup.config.mjs`).
 */

const packageRoot = join(import.meta.dirname, '..');
const srcDir = join(packageRoot, 'src');
const ENTRY = 'virtual:handler';
const SSM_HANDLER = `
    import { SSMService } from '${join(srcDir, 'index.ts')}';
    export const handler = () => new SSMService().getParameter('name');
`;
// Loads both published entries without using anything from them, so every
// package module is in the graph and none is needed.
const IMPORT_ONLY_HANDLER = `
    import '${join(srcDir, 'index.ts')}';
    import '${join(srcDir, 'testing', 'testing.ts')}';
    export const handler = () => undefined;
`;

function handlerEntry(code: string): Plugin {
    return {
        name: 'handler-entry',
        resolveId: id => (id === ENTRY ? `\0${ENTRY}` : undefined),
        load: id => (id === `\0${ENTRY}` ? code : undefined),
    };
}

// Vite's resolver tags each package module with the `sideEffects` value from
// its package.json; a transform result overrides that tag per module. Records
// each overridden module, since `chunk.modules` omits those that render nothing.
function ignoreSideEffectsFlag(overridden: string[]): Plugin {
    return {
        name: 'ignore-side-effects-flag',
        enforce: 'post',
        transform: (code, id) => {
            if (!id.startsWith(srcDir)) {
                return undefined;
            }
            overridden.push(relative(srcDir, id));
            return { code, moduleSideEffects: true };
        },
    };
}

async function bundle(
    code: string,
    plugins: Plugin[] = [],
    treeshake: Rolldown.TreeshakingOptions = {}
) {
    const result = await build({
        configFile: false,
        logLevel: 'silent',
        root: packageRoot,
        plugins: [handlerEntry(code), ...plugins],
        build: {
            write: false,
            ssr: true,
            rolldownOptions: {
                input: ENTRY,
                external: id => !id.startsWith('.') && !id.startsWith('/') && !id.startsWith('\0'),
                treeshake,
            },
        },
    });
    if (!Array.isArray(result) && 'output' in result) {
        return entryChunk(result.output);
    }
    throw new Error('Expected a single in-memory build output');
}

function entryChunk(output: Rolldown.RolldownOutput['output']) {
    const chunk = output.find(file => file.type === 'chunk' && file.isEntry);
    if (chunk?.type !== 'chunk') {
        throw new Error('Build produced no entry chunk');
    }
    return chunk;
}

describe('tree shaking', () => {
    it('bundles only the SDK client of the imported service', async () => {
        // Reads the package's `sideEffects` flag as a consumer's bundler would:
        // catches a removed flag and cross-service imports.
        const chunk = await bundle(SSM_HANDLER);

        expect(chunk.imports.filter(id => id.startsWith('@aws-sdk/'))).toEqual([
            '@aws-sdk/client-ssm',
        ]);
    });

    it('keeps the sideEffects flag truthful', async () => {
        // Ignores the flag so the bundler analyses each module itself, with
        // dependencies treated as pure. Nothing is used, so any package module
        // that still renders code does work at import time, which the flag
        // would silently drop from consumers' bundles.
        const analysed: string[] = [];
        const chunk = await bundle(IMPORT_ONLY_HANDLER, [ignoreSideEffectsFlag(analysed)], {
            moduleSideEffects: (_id, external) => !external,
        });

        const rendered = Object.entries(chunk.modules)
            .filter(([id, module]) => id.startsWith(srcDir) && module.renderedLength > 0)
            .map(([id]) => relative(srcDir, id));

        expect(analysed).toEqual(
            expect.arrayContaining([
                join('ssm', 'ssm.ts'),
                join('util', 'json.ts'),
                join('testing', 'testing.ts'),
            ])
        );
        expect(rendered).toEqual([]);
    });
});
