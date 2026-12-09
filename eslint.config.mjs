import { eslintConfigs } from '@aligent/ts-code-standards';
import nxEslintPlugin from '@nx/eslint-plugin';
import { importX } from 'eslint-plugin-import-x';
import { parseForESLint } from 'jsonc-eslint-parser';

const eslintBaseConfig = [
    ...eslintConfigs.base,
    { ignores: ['**/*.{js,mjs}', '**/coverage', '**/dist', '**/out-tsc'] },
    {
        files: ['**/*.ts'],
        plugins: {
            '@nx': nxEslintPlugin,
            'import-x': importX,
        },
        rules: {
            '@nx/enforce-module-boundaries': [
                'error',
                {
                    enforceBuildableLibDependency: true,
                    allow: [],
                    depConstraints: [
                        {
                            sourceTag: '*',
                            onlyDependOnLibsWithTags: ['*'],
                        },
                    ],
                },
            ],
            'import-x/no-extraneous-dependencies': [
                'warn',
                {
                    optionalDependencies: false,
                    peerDependencies: false,
                    bundledDependencies: false,
                    packageDir: ['.', '../..'],
                },
            ],
        },
    },
    {
        // Published entry points and ambient module declarations re-export by design.
        // `aio-persistent-state/index.ts` backs the `PersistentState` namespace export.
        // Globs start with `**/` because package configs extend this one from their own root.
        files: ['**/src/index.ts', '**/*.d.ts', '**/src/aio-persistent-state/index.ts'],
        rules: { 'no-barrel-files/no-barrel-files': 'off' },
    },
    {
        files: ['**/*.json'],
        languageOptions: { parser: { parseForESLint } },
    },
];

export default eslintBaseConfig;
