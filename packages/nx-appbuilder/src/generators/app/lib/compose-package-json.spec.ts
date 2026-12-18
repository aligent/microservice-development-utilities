import type { Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedSchema } from '../schema';
import { writePackageJson } from './compose-package-json';

function makeOptions(overrides: Partial<NormalizedSchema> = {}): NormalizedSchema {
    const base: NormalizedSchema = {
        name: 'my-app',
        description: 'Test app',
        displayName: 'My App',
        hasAdminUI: false,
        parentMenu: 'none',
        hasBusinessConfig: false,
        hasCommerceWebhooks: false,
        hasEvents: false,
        hasRestActions: false,
        hasScheduledActions: false,
        hasCustomInstallSteps: false,
        usesCommerceLib: false,
        appRoot: 'my-app',
        packageName: '@aligent/my-app',
        runtimePackageName: 'myApp',
        extensibilityPackageName: 'myAppExtensibility',
        appSlug: 'my_app',
        nodeVersion: '24.0.1',
        ...overrides,
    };
    // Mirror normalizeOptions: derived unless the test pins it explicitly.
    base.usesCommerceLib =
        overrides.usesCommerceLib ??
        (base.hasAdminUI ||
            base.hasBusinessConfig ||
            base.hasCommerceWebhooks ||
            base.hasEvents ||
            base.hasCustomInstallSteps);
    return base;
}

function readPackageJson(tree: Tree): {
    name: string;
    description: string;
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    [key: string]: unknown;
} {
    const raw = tree.read('my-app/package.json', 'utf-8');
    if (raw === null) throw new Error('package.json was not written');
    return JSON.parse(raw);
}

describe('writePackageJson', () => {
    let tree: Tree;

    beforeEach(() => {
        tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
    });

    describe('always-on shape', () => {
        it('writes a valid package.json at the app root', () => {
            writePackageJson(tree, makeOptions());
            expect(tree.exists('my-app/package.json')).toBe(true);
        });

        it('uses the scoped packageName and pinned shape', () => {
            writePackageJson(tree, makeOptions({ description: 'hello' }));
            const pkg = readPackageJson(tree);

            expect(pkg.name).toBe('@aligent/my-app');
            expect(pkg.description).toBe('hello');
            expect(pkg['version']).toBe('0.0.1');
            expect(pkg['private']).toBe(true);
            // ESM: aio-commerce-lib-app emits ESM into each extension's
            // `.generated/`, which cannot parse under "commonjs".
            expect(pkg['type']).toBe('module');
            expect(pkg['engines']).toEqual({ node: '>=24' });
        });

        it('always includes the base @adobe deps and dev tooling', () => {
            writePackageJson(tree, makeOptions());
            const pkg = readPackageJson(tree);

            // The targeted logging lib replaces the `@adobe/aio-sdk` umbrella so
            // actions don't drag every sub-SDK into their bundle; the lint rule
            // in `eslint.config.mjs.template` enforces the same constraint.
            expect(pkg.dependencies).toMatchObject({
                '@adobe/aio-lib-core-logging': expect.any(String),
                '@adobe/aio-lib-telemetry': expect.any(String),
            });
            expect(pkg.dependencies['@adobe/aio-sdk']).toBeUndefined();
            expect(pkg.devDependencies).toMatchObject({
                '@aligent/ts-code-standards': expect.any(String),
                typescript: expect.any(String),
                vitest: expect.any(String),
            });
        });

        it('declares eslint and prettier so the app-level lint script resolves them', () => {
            writePackageJson(tree, makeOptions());
            const pkg = readPackageJson(tree);

            expect(pkg.devDependencies.eslint).toBeDefined();
            expect(pkg.devDependencies.prettier).toBeDefined();
        });
    });

    describe('script ordering', () => {
        it('orders the standard scripts in the canonical sequence', () => {
            writePackageJson(tree, makeOptions());
            const keys = Object.keys(readPackageJson(tree).scripts);

            expect(keys).toEqual([
                'lint',
                'lint:fix',
                'check-types',
                'check-types:app',
                'check-types:actions',
                'check-types:tests',
                'test',
            ]);
        });

        it('inserts check-types:web and the registry script when hasAdminUI', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: true }));
            const keys = Object.keys(readPackageJson(tree).scripts);

            expect(keys).toEqual([
                'lint',
                'lint:fix',
                'check-types',
                'check-types:app',
                'check-types:actions',
                'check-types:web',
                'check-types:tests',
                'test',
                'generate:action-registry',
                'postinstall',
            ]);
        });

        it('chains check-types steps as direct tsc invocations (no npm run)', () => {
            const optsBare = makeOptions();
            writePackageJson(tree, optsBare);
            expect(readPackageJson(tree).scripts['check-types']).toBe(
                'tsc --noEmit --project tsconfig.json && tsc --noEmit --project src/actions/tsconfig.json && tsc --noEmit --project tests/tsconfig.json'
            );

            const treeUI = createTreeWithEmptyWorkspace({ formatter: 'none' });
            writePackageJson(treeUI, makeOptions({ hasAdminUI: true }));
            const raw = treeUI.read('my-app/package.json', 'utf-8');
            const json = JSON.parse(raw ?? '{}');
            expect(json.scripts['check-types']).toBe(
                'tsc --noEmit --project tsconfig.json && tsc --noEmit --project src/actions/tsconfig.json && tsc --noEmit --project src/commerce-backend-ui-2/web-src/tsconfig.json && tsc --noEmit --project tests/tsconfig.json'
            );
        });

        it('adds the SDK postinstall hook, guarded on .env, only for commerce apps', () => {
            // `aio-commerce-lib-app init` writes this itself, but nothing else in
            // the lib does — and this generator never goes through `init`.
            writePackageJson(tree, makeOptions({ hasBusinessConfig: true }));
            expect(readPackageJson(tree).scripts['postinstall']).toBe(
                '[ -f .env ] && npx aio-commerce-lib-app hooks postinstall || true'
            );

            const treeBare = createTreeWithEmptyWorkspace({ formatter: 'none' });
            writePackageJson(treeBare, makeOptions({ hasRestActions: true }));
            const json = JSON.parse(treeBare.read('my-app/package.json', 'utf-8') ?? '{}');
            expect(json.scripts['postinstall']).toBeUndefined();
        });

        it('uses direct binaries (eslint, tsc, vitest) so scripts are package-manager agnostic', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: true }));
            const scripts = readPackageJson(tree).scripts;

            for (const [name, command] of Object.entries(scripts)) {
                expect(command, `${name} should not use npm run`).not.toMatch(/\bnpm run\b/);
            }
            expect(scripts['lint:fix']).toBe('eslint . --fix');
        });
    });

    describe('dependency composition', () => {
        it('adds commerce-lib deps when hasAdminUI', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: true }));
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies['@adobe/aio-commerce-lib-app']).toBeDefined();
            expect(pkg.dependencies['@adobe/aio-commerce-lib-config']).toBeDefined();
        });

        it('adds commerce-lib deps when hasBusinessConfig', () => {
            writePackageJson(tree, makeOptions({ hasBusinessConfig: true }));
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies['@adobe/aio-commerce-lib-app']).toBeDefined();
        });

        it('adds commerce-lib deps when hasCommerceWebhooks', () => {
            writePackageJson(tree, makeOptions({ hasCommerceWebhooks: true }));
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies['@adobe/aio-commerce-lib-app']).toBeDefined();
        });

        it('does NOT add commerce-lib deps when no commerce flag is set', () => {
            writePackageJson(
                tree,
                makeOptions({ hasRestActions: true, hasScheduledActions: true })
            );
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies['@adobe/aio-commerce-lib-app']).toBeUndefined();
        });

        it('adds commerce-lib deps for events, since they bind through `eventing`', () => {
            writePackageJson(tree, makeOptions({ hasEvents: true }));
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies['@adobe/aio-commerce-lib-app']).toBeDefined();
        });

        it('adds @adobe/aio-lib-events when hasEvents', () => {
            writePackageJson(tree, makeOptions({ hasEvents: true }));
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies['@adobe/aio-lib-events']).toBeDefined();
        });

        it('does NOT add @adobe/aio-lib-events when hasEvents is false', () => {
            writePackageJson(tree, makeOptions({ hasEvents: false }));
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies['@adobe/aio-lib-events']).toBeUndefined();
        });

        it('adds @adobe/aio-commerce-lib-webhooks only when hasCommerceWebhooks', () => {
            // The sample webhook action imports its response helpers.
            writePackageJson(tree, makeOptions({ hasCommerceWebhooks: true }));
            expect(
                readPackageJson(tree).dependencies['@adobe/aio-commerce-lib-webhooks']
            ).toBeDefined();

            const bare = createTreeWithEmptyWorkspace({ formatter: 'none' });
            writePackageJson(bare, makeOptions({ hasAdminUI: true, hasBusinessConfig: true }));
            const json = JSON.parse(bare.read('my-app/package.json', 'utf-8') ?? '{}');
            expect(json.dependencies['@adobe/aio-commerce-lib-webhooks']).toBeUndefined();
        });

        it('adds React + admin-UI runtime deps when hasAdminUI', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: true }));
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies).toMatchObject({
                react: expect.any(String),
                'react-dom': expect.any(String),
                '@react-spectrum/s2': expect.any(String),
                '@adobe/aio-commerce-lib-admin-ui': expect.any(String),
            });
            expect(pkg.devDependencies).toMatchObject({
                '@types/react': expect.any(String),
                '@types/react-dom': expect.any(String),
            });
        });

        it('adds the admin-UI build tooling (Babel preset, aio config loader) as dev deps when hasAdminUI', () => {
            // aio-commerce-lib-app 2.0 writes `.babelrc` and installs the preset
            // mid-build if either is missing; the registry script loads
            // app.config.yaml with the same loader `aio` uses.
            writePackageJson(tree, makeOptions({ hasAdminUI: true }));
            const pkg = readPackageJson(tree);
            expect(pkg.devDependencies).toMatchObject({
                '@adobe/aio-cli-lib-app-config': expect.any(String),
                '@babel/core': expect.any(String),
                '@babel/preset-react': expect.any(String),
            });
        });

        it('does NOT add React deps when hasAdminUI is false', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: false }));
            const pkg = readPackageJson(tree);
            expect(pkg.dependencies['react']).toBeUndefined();
            expect(pkg.devDependencies['@types/react']).toBeUndefined();
            expect(pkg.devDependencies['@babel/preset-react']).toBeUndefined();
            expect(pkg.devDependencies['@adobe/aio-cli-lib-app-config']).toBeUndefined();
        });
    });

    describe('admin-UI web-src package fields', () => {
        // aio-commerce-lib-app normally writes these while scaffolding web-src,
        // but that step short-circuits because we ship our own index.html.
        it('declares the #web/* subpath alias and Parcel config when hasAdminUI', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: true }));
            const pkg = readPackageJson(tree);

            expect(pkg['imports']).toEqual({
                '#web/*': './src/commerce-backend-ui-2/web-src/src/*',
            });
            expect(pkg['@parcel/resolver-default']).toEqual({ packageExports: true });
            expect(pkg['@parcel/bundler-default']).toEqual({
                manualSharedBundles: [
                    {
                        name: 's2-styles',
                        assets: [
                            '**/@react-spectrum/s2/**',
                            'src/commerce-backend-ui-2/web-src/*.{js,jsx,ts,tsx}',
                        ],
                        types: ['css'],
                    },
                ],
            });
        });

        it('omits them when hasAdminUI is false', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: false }));
            const pkg = readPackageJson(tree);

            expect(pkg['imports']).toBeUndefined();
            expect(pkg['@parcel/bundler-default']).toBeUndefined();
            expect(pkg['@parcel/resolver-default']).toBeUndefined();
        });
    });

    describe('nx targets block', () => {
        it('declares check-types and deploy under nx.targets without npm run', () => {
            writePackageJson(tree, makeOptions());
            const pkg = readPackageJson(tree);
            const nx = pkg['nx'] as {
                targets: {
                    'check-types': { options: { command: string } };
                    deploy: unknown;
                };
            };

            expect(nx.targets['check-types'].options.command).toBe(
                'tsc --noEmit --project tsconfig.json && tsc --noEmit --project src/actions/tsconfig.json && tsc --noEmit --project tests/tsconfig.json'
            );
            expect(nx.targets.deploy).toEqual({
                executor: 'nx:run-commands',
                options: { command: 'aio app deploy', cwd: '{projectRoot}' },
            });
        });

        it('keeps the nx targets identical regardless of feature flags', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: true, hasEvents: true }));
            const pkg = readPackageJson(tree);
            const nx = pkg['nx'] as { targets: Record<string, unknown> };

            expect(Object.keys(nx.targets).sort()).toEqual(['check-types', 'deploy']);
        });
    });

    describe('alphabetical sort', () => {
        it('sorts dependencies alphabetically', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: true }));
            const pkg = readPackageJson(tree);
            const depKeys = Object.keys(pkg.dependencies);
            expect(depKeys).toEqual([...depKeys].sort((a, b) => a.localeCompare(b)));
        });

        it('sorts devDependencies alphabetically', () => {
            writePackageJson(tree, makeOptions({ hasAdminUI: true }));
            const pkg = readPackageJson(tree);
            const devKeys = Object.keys(pkg.devDependencies);
            expect(devKeys).toEqual([...devKeys].sort((a, b) => a.localeCompare(b)));
        });
    });
});
