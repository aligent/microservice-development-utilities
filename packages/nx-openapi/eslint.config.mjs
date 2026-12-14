import nxEslintPlugin from '@nx/eslint-plugin';
import { parseForESLint } from 'jsonc-eslint-parser';
import baseConfig from '../../eslint.config.mjs';

export default [
    ...baseConfig,
    {
        // Declares `openapi-typescript`'s own `astToString` export, not a re-export.
        files: ['src/types/openapi-typescript.d.ts'],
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
    {
        files: ['./package.json', './generators.json'],
        plugins: { '@nx': nxEslintPlugin },
        rules: { '@nx/nx-plugin-checks': 'error' },
        languageOptions: { parser: { parseForESLint } },
    },
];
