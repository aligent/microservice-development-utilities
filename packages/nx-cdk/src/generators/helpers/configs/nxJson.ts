import { NxJsonConfiguration } from '@nx/devkit';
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
        // The package root exports no createNodes, so `@nx/vite` alone infers no test targets.
        // Vite's typecheck skips spec files, so `typecheck` stays with the TypeScript plugin.
        { plugin: '@nx/vite/plugin', options: { typecheckTargetName: 'vite:typecheck' } },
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
            configurations: { coverage: { coverage: true } },
        },
        typecheck: {
            cache: true,
            inputs: ['default', '^production'],
            outputs: ['{projectRoot}/out-tsc'],
        },
        cdk: {
            dependsOn: [{ target: 'build', params: 'ignore', projects: `${SERVICES_SCOPE}/*` }],
        },
    },
} as const;
