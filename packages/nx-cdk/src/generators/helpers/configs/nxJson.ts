import type { NxJsonConfiguration } from '@nx/devkit';
import { SERVICES_SCOPE } from '../../constants';

export const NX_JSON: NxJsonConfiguration = {
    $schema: './node_modules/nx/schemas/nx-schema.json',
    neverConnectToCloud: true,
    analytics: false,
    defaultBase: 'origin/staging',
    sync: { applyChanges: true },
    plugins: [
        { plugin: '@nx/eslint/plugin', options: {} },
        { plugin: '@nx/js/typescript', options: { build: false } },
        { plugin: '@nx/vite', options: {} },
        { plugin: '@nx/vitest', options: {} },
    ],
    namedInputs: {
        default: ['{projectRoot}/**/*', 'sharedGlobals'],
        production: [
            'default',
            '!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)',
            '!{projectRoot}/tests/*',
            '!{projectRoot}/tsconfig.spec.json',
            '!{projectRoot}/vite.config.m[jt]s',
        ],
        sharedGlobals: [],
    },
    targetDefaults: {
        build: {
            cache: true,
            dependsOn: ['^build'],
            inputs: ['production', '^production'],
            outputs: ['{projectRoot}/dist'], // FIXME: It seems that this doesn't cache correctly. Investigate this.
        },
        lint: { cache: true, inputs: ['default', '^production'] },
        test: {
            cache: true,
            inputs: ['default', '^production'],
            outputs: ['{projectRoot}/coverage'],
            dependsOn: ['^build'], // Stack tests may require lambda handlers to be built first
            options: { passWithNoTests: true }, // A new service has no tests yet
            configurations: { coverage: { coverage: true } },
        },
        typecheck: {
            cache: true,
            dependsOn: ['^typecheck'],
            // Nx 24 infers `tsc --noEmit` against tsconfig.lib.json here, which skips test files
            options: { command: 'tsc --build --emitDeclarationOnly' },
            inputs: ['default', '^production'],
            outputs: ['{projectRoot}/out-tsc'],
        },
        cdk: {
            dependsOn: [{ target: 'build', params: 'ignore', projects: `${SERVICES_SCOPE}/*` }],
        },
    },
} as const;
