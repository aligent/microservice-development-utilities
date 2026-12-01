import type { NxJsonConfiguration } from '@nx/devkit';

/**
 * Static nx.json content. `installation.version` is added by the preset from
 * the `nx` pin in `template-package/package.json`, so a new workspace's
 * self-installer starts on the same Nx version as the declared dependency
 * rather than a hard-coded one. It is the range's floor, so a later install
 * can still resolve a newer Nx locally.
 */
export const NX_JSON: NxJsonConfiguration & { $schema: string } = {
    $schema: './node_modules/nx/schemas/nx-schema.json',
    defaultBase: 'origin/main',
    plugins: [
        { plugin: '@nx/eslint/plugin', options: {} },
        // App Builder apps drive their own multi-tsconfig type-checking via a
        // `check-types` script (one tsc invocation per actions/web/tests
        // subtree). The plugin's inferred `typecheck` target only runs against
        // a single root tsconfig, so it's disabled here to avoid surfacing a
        // useless target alongside our custom one.
        { plugin: '@nx/js/typescript', options: { build: false, typecheck: false } },
        { plugin: '@nx/vitest', options: {} },
    ],
    namedInputs: {
        default: ['{projectRoot}/**/*', 'sharedGlobals'],
        sharedGlobals: [],
        production: [
            'default',
            '!{projectRoot}/**/*.spec.ts',
            '!{projectRoot}/**/*.test.ts',
            '!{projectRoot}/tests/**/*',
        ],
    },
    targetDefaults: {
        lint: { inputs: ['default'], cache: true },
        'check-types': { inputs: ['default'], cache: true },
        test: { inputs: ['default'], cache: true },
        build: { inputs: ['production'], cache: true, dependsOn: ['^build'] },
    },
};
