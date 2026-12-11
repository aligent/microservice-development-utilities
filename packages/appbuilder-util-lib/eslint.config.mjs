import nxEslintPlugin from '@nx/eslint-plugin';
import { parseForESLint } from 'jsonc-eslint-parser';
import baseConfig from '../../eslint.config.mjs';

export default [
    ...baseConfig,
    {
        files: ['src/global-types/**/*.d.ts'],
        rules: {
            'import-x/no-extraneous-dependencies': 'off',
            // Module augmentations re-export the third-party types they describe.
            'no-barrel-files/no-barrel-files': 'off',
        },
    },
    {
        // Backs the `PersistentState` namespace export in `src/index.ts`.
        files: ['src/aio-persistent-state/index.ts'],
        rules: { 'no-barrel-files/no-barrel-files': 'off' },
    },
    {
        files: ['./package.json'],
        plugins: { '@nx': nxEslintPlugin },
        rules: {
            '@nx/dependency-checks': ['error', { ignoredFiles: ['{projectRoot}/*.{js,cjs,mjs}'] }],
        },
        languageOptions: { parser: { parseForESLint } },
    },
];
