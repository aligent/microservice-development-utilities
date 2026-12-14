import type { Tree } from '@nx/devkit';
import { readJson, readNxJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NX_JSON } from './nx-json';
import presetGenerator from './preset';

describe('preset generator', () => {
    let tree: Tree;

    beforeEach(() => {
        // create-nx-workspace runs presets under NX_SKIP_FORMAT and formats the
        // installed workspace afterwards with its own prettier config. Mirror
        // that here, otherwise Nx 24 formats on prettier's defaults (the
        // preset's prettier.config.mjs only exists in the virtual tree).
        vi.stubEnv('NX_SKIP_FORMAT', 'true');
        tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    describe('package.json', () => {
        it('writes a workspace package.json with @aligent/<name> as the name', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');

            expect(pkg.name).toBe('@aligent/acme-apps');
            expect(pkg.private).toBe(true);
            expect(pkg.author).toBe('Aligent Consulting');
        });

        it('enables Parcel packageExports at the workspace root', async () => {
            // Parcel reads plugin config from the project root (the nearest
            // lockfile), not from the app's package.json — without this an admin
            // UI app's web build can't resolve `#app.commerce.config`.
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');

            expect(pkg['@parcel/resolver-default']).toEqual({ packageExports: true });
        });

        it('declares @aligent/nx-appbuilder in devDependencies at the generator version', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');

            expect(pkg.devDependencies).toHaveProperty('@aligent/nx-appbuilder');
            expect(pkg.devDependencies['@aligent/nx-appbuilder']).toMatch(/^\d+\.\d+\.\d+/);
        });

        it('declares Nx at or above 24.0.7, the first release off the vulnerable minimatch', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');

            for (const name of ['nx', '@nx/eslint', '@nx/js', '@nx/vitest']) {
                const spec = String(pkg.devDependencies[name]);
                const [major = 0, minor = 0, patch = 0] = spec
                    .replace(/^[\^~]/, '')
                    .split('.')
                    .map(Number);
                expect(major * 1e6 + minor * 1e3 + patch, `${name}@${spec}`).toBeGreaterThanOrEqual(
                    24_000_007
                );
            }
        });

        it('declares @aligent/ts-code-standards so the workspace tsconfig extends resolve', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');

            expect(pkg.devDependencies['@aligent/ts-code-standards']).toBeDefined();
        });

        it('declares the @nx plugin packages required by nx.json', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');

            expect(pkg.devDependencies['@nx/eslint']).toBeDefined();
            expect(pkg.devDependencies['@nx/js']).toBeDefined();
            expect(pkg.devDependencies['@nx/vitest']).toBeDefined();
        });

        it('declares eslint and prettier so workspace-level lint scripts resolve', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');

            expect(pkg.devDependencies.eslint).toBeDefined();
            expect(pkg.devDependencies.prettier).toBeDefined();
        });

        it('sorts devDependencies alphabetically', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');
            const keys = Object.keys(pkg.devDependencies);

            expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b)));
        });

        it('emits the canonical workspace scripts', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const pkg = readJson(tree, 'package.json');

            expect(Object.keys(pkg.scripts)).toEqual([
                'lint',
                'lint:all',
                'check-types',
                'check-types:all',
                'test',
                'test:all',
                'build',
                'build:all',
            ]);
        });
    });

    describe('nx.json', () => {
        it('writes nx.json matching the typed NX_JSON constant', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const config = readNxJson(tree);

            expect(config).toBeDefined();
            expect(config?.defaultBase).toBe(NX_JSON.defaultBase);
            expect(config?.namedInputs).toEqual(NX_JSON.namedInputs);
            expect(config?.targetDefaults).toEqual(NX_JSON.targetDefaults);
        });

        it('pins the Nx self-installer to the same version as the workspace nx dependency', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const config = readNxJson(tree);
            const pkg = readJson(tree, 'package.json');

            expect(config?.installation?.version).toMatch(/^\d+\.\d+\.\d+$/);
            expect(String(pkg.devDependencies.nx).replace(/^[\^~]/, '')).toBe(
                config?.installation?.version
            );
        });

        it('declares the inference plugins so generated apps get lint/test for free', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const config = readNxJson(tree);

            const pluginNames = (config?.plugins ?? []).map(p =>
                typeof p === 'string' ? p : p.plugin
            );
            expect(pluginNames).toContain('@nx/eslint/plugin');
            expect(pluginNames).toContain('@nx/js/typescript');
            expect(pluginNames).toContain('@nx/vitest');
        });

        it('disables the @nx/js/typescript plugin inferred targets we override ourselves', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const config = readNxJson(tree);

            const tsPlugin = (config?.plugins ?? []).find(
                p => typeof p !== 'string' && p.plugin === '@nx/js/typescript'
            );
            expect(tsPlugin).toBeDefined();
            if (typeof tsPlugin === 'string' || tsPlugin === undefined) return;
            expect(tsPlugin.options).toMatchObject({ build: false, typecheck: false });
        });
    });

    describe('nodeVersion', () => {
        it('writes .nvmrc and engines.node from the default 24.0.1', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const nvmrc = tree.read('.nvmrc', 'utf-8');
            const pkg = readJson(tree, 'package.json');

            expect(nvmrc?.trim()).toBe('v24.0.1');
            expect(pkg.engines).toEqual({ node: '>=24' });
        });

        it('honours an explicit nodeVersion option', async () => {
            await presetGenerator(tree, { name: 'acme-apps', nodeVersion: '22.18.0' });
            const nvmrc = tree.read('.nvmrc', 'utf-8');
            const pkg = readJson(tree, 'package.json');

            expect(nvmrc?.trim()).toBe('v22.18.0');
            expect(pkg.engines).toEqual({ node: '>=22' });
        });
    });

    describe('templated files', () => {
        it('writes the dotted template files at their unsuffixed destinations', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });

            expect(tree.exists('.gitignore')).toBe(true);
            expect(tree.exists('.npmrc')).toBe(true);
            expect(tree.exists('.nvmrc')).toBe(true);
            expect(tree.exists('README.md')).toBe(true);
            expect(tree.exists('.gitignore.template')).toBe(false);
            expect(tree.exists('.npmrc.template')).toBe(false);
        });

        it('writes a workspace tsconfig.json that extends @aligent/ts-code-standards', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });

            expect(tree.exists('tsconfig.json')).toBe(true);
            const ts = readJson(tree, 'tsconfig.json');
            expect(ts.extends).toBe('@aligent/ts-code-standards/tsconfigs-extend');
            expect(ts.files).toEqual([]);
            expect(ts.references).toEqual([]);
        });

        it('writes a workspace prettier config with explicit tabWidth/printWidth', async () => {
            // Load-bearing for the `app` generator: Nx's formatFiles() resolves
            // Prettier config from the workspace root on disk, and would otherwise
            // fall back to 2-space/80-col — which then fails the generated app's
            // own lint, since eslint-plugin-prettier honours its .editorconfig
            // (indent_size = 4, max_line_length = 100).
            await presetGenerator(tree, { name: 'acme-apps' });

            expect(tree.exists('prettier.config.mjs')).toBe(true);
            const config = tree.read('prettier.config.mjs', 'utf-8');
            expect(config).toContain('tabWidth: 4');
            expect(config).toContain('printWidth: 100');
        });

        it('substitutes the workspace name into the README', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const readme = tree.read('README.md', 'utf-8');

            expect(readme).toContain('acme-apps');
        });

        it('points the .npmrc at the Aligent corp registry', async () => {
            await presetGenerator(tree, { name: 'acme-apps' });
            const npmrc = tree.read('.npmrc', 'utf-8');

            expect(npmrc).toContain('@aligent:registry=https://npm.corp.aligent.consulting/');
            expect(npmrc).toContain('NPM_TOKEN');
        });
    });
});
