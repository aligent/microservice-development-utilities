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
        files: ['**/*.json'],
        languageOptions: { parser: { parseForESLint } },
    },
];

export default eslintBaseConfig;
