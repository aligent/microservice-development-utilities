import { withNx } from '@nx/rollup/with-nx';

const baseOptions = {
    main: './src/index.ts',
    // Test-only scaffolding, published as the `./testing` subpath so it stays
    // unreachable from the main entry a consumer bundles into a Lambda.
    additionalEntryPoints: ['./src/testing/testing.ts'],
    tsConfig: './tsconfig.lib.json',
    compiler: 'tsc',
    assets: [],
};

// One output module per source file, so with `"sideEffects": false` a consumer's
// bundler drops the services (and their SDK clients) it never imports.
const preserveModulesOutput = { preserveModules: true, preserveModulesRoot: 'src' };

export default [
    withNx(
        { ...baseOptions, outputPath: './dist/esm', format: ['esm'] },
        { output: { ...preserveModulesOutput, entryFileNames: '[name].mjs', chunkFileNames: '[name].mjs' } }
    ),
    withNx(
        { ...baseOptions, outputPath: './dist/cjs', format: ['cjs'] },
        { output: { ...preserveModulesOutput, entryFileNames: '[name].cjs', chunkFileNames: '[name].cjs' } }
    ),
];
