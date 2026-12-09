import type { Tree } from '@nx/devkit';
import { logger, readJson, readNxJson, updateNxJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { serviceGenerator } from './generator';
import type { ServiceGeneratorSchema } from './schema';

const application = {
    name: 'application',
    type: 'module',
    main: './bin/main.ts',
    types: './bin/main.ts',
    bundleDependencies: ['@libs/infra'],
    nx: { tags: ['scope:application'] },
};

describe('service generator', () => {
    let tree: Tree;
    beforeEach(() => {
        tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
        tree.write(
            'tsconfig.json',
            `{
                "extends": "./tsconfig.base.json",
                "compileOnSave": false,
                "files": [],
                "references": []
            }`
        );
        tree.write('application/package.json', JSON.stringify(application));
        tree.write(
            'package.json',
            JSON.stringify({ name: '@test/integrations', devDependencies: { nx: '24.1.0' } })
        );
    });

    it('should run successfully', async () => {
        const options: ServiceGeneratorSchema = { name: 'test' };
        // Awaited directly: the generator resolves to an install callback, and
        // `resolves.not.toThrow()` would invoke it.
        await serviceGenerator(tree, options);
    });

    it('should add the project reference to tsconfig.json', async () => {
        const options: ServiceGeneratorSchema = { name: 'test' };

        await serviceGenerator(tree, options);

        const tsconfig = tree.read('tsconfig.json', 'utf-8');

        assert.isNotNull(tsconfig);

        const references = JSON.parse(tsconfig).references;

        expect(references).toEqual([{ path: './services/test' }]);
    });

    it('should throw when a duplicate reference path already exists', async () => {
        const options: ServiceGeneratorSchema = { name: 'test' };

        await serviceGenerator(tree, options);

        await expect(serviceGenerator(tree, options)).rejects.toThrow(
            'You already have a library using the import path'
        );
    });

    it('should reject a name that attempts to traverse outside the services directory', async () => {
        const options: ServiceGeneratorSchema = { name: '../../outside-workspace' };

        await expect(serviceGenerator(tree, options)).rejects.toThrow(/Invalid service name/);
    });

    it('should add the service to application bundleDependencies', async () => {
        const options: ServiceGeneratorSchema = { name: 'test' };

        await serviceGenerator(tree, options);

        const packageJson = JSON.parse(tree.read('application/package.json', 'utf-8') ?? '{}');

        expect(packageJson.bundleDependencies).toContain('@services/test');
        expect(packageJson.bundleDependencies).toContain('@libs/infra');
    });

    it('should not recreate the services folder if it already exists', async () => {
        tree.write('services/.gitkeep', '');

        const options: ServiceGeneratorSchema = { name: 'test' };
        await serviceGenerator(tree, options);

        expect(tree.exists('services/.gitkeep')).toBe(true);
    });

    describe('service stacks registration', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('should warn through the Nx logger when service-stacks.ts does not exist', async () => {
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

            await serviceGenerator(tree, { name: 'test' });

            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('application/lib/service-stacks.ts')
            );
            expect(consoleLog).not.toHaveBeenCalled();
        });

        it('should throw a clear error naming the file when ApplicationStage is missing', async () => {
            tree.write('application/lib/service-stacks.ts', 'export const unrelated = 1;');

            await expect(serviceGenerator(tree, { name: 'test' })).rejects.toThrow(
                'Unable to find ApplicationStage in application/lib/service-stacks.ts'
            );
        });
    });

    describe('generated tsconfigs', () => {
        it('should not type-check the generated vite config', async () => {
            await serviceGenerator(tree, { name: 'test' });

            const tsConfigSpec = JSON.parse(
                tree.read('services/test/tsconfig.spec.json', 'utf-8') ?? '{}'
            );

            // The base tsconfig enables checkJs, and the config imports a file outside the service rootDir
            expect(tsConfigSpec.include).not.toContain('vite.config.mjs');
        });

        it('should only reference config files that were generated', async () => {
            await serviceGenerator(tree, { name: 'test' });

            const referenced = ['tsconfig.lib.json', 'tsconfig.spec.json']
                .flatMap(file => {
                    const config = JSON.parse(tree.read(`services/test/${file}`, 'utf-8') ?? '{}');
                    return [...(config.include ?? []), ...(config.exclude ?? [])];
                })
                .filter((entry: string) => /^[\w.-]+\.config\.m?[jt]s$/.test(entry));

            const missing = referenced.filter(file => !tree.exists(`services/test/${file}`));
            expect(missing).toEqual([]);
        });
    });

    it('should enable step function execution IDs in the handler bundle', async () => {
        await serviceGenerator(tree, { name: 'test' });

        const viteConfig = tree.read('services/test/vite.config.mjs', 'utf-8');
        expect(viteConfig).toContain(
            "handlerBundle('src/runtime/handlers', { stepFunctionExecutionId: true })"
        );
    });

    it('should pass the execution ID from the example step function to its lambda', async () => {
        await serviceGenerator(tree, { name: 'test', example: true });

        const definition = tree.read('services/test/src/infra/stepfunctions/example.yml', 'utf-8');
        expect(definition).toContain('FunctionName: ${ExampleLambda}');
        expect(definition).toContain('"stepFunctionExecutionId": $states.context.Execution.Id');

        const stack = tree.read('services/test/src/index.ts', 'utf-8');
        expect(stack).toContain('lambdaFunctions: [exampleLambda]');
    });

    it('should log with the Powertools Logger in the example handler', async () => {
        await serviceGenerator(tree, { name: 'test', example: true });

        const handler = tree.read('services/test/src/runtime/handlers/example.ts', 'utf-8');
        expect(handler).toContain("import { Logger } from '@aws-lambda-powertools/logger';");
        expect(handler).toContain('new Logger()');
        expect(handler).toContain('logger.info(');
    });

    describe('@nx/vitest plugin', () => {
        function vitestPluginEntries() {
            return (readNxJson(tree)?.plugins ?? []).filter(
                p => (typeof p === 'string' ? p : p.plugin) === '@nx/vitest'
            );
        }

        it('should register @nx/vitest and install it at the workspace nx version when missing', async () => {
            const installTask = await serviceGenerator(tree, { name: 'test' });

            expect(vitestPluginEntries()).toHaveLength(1);
            const pkg = readJson(tree, 'package.json');
            expect(pkg.devDependencies['@nx/vitest']).toBe('24.1.0');
            expect(installTask).toBeTypeOf('function');
        });

        it('should default test to passWithNoTests when registering @nx/vitest', async () => {
            updateNxJson(tree, {
                ...readNxJson(tree),
                targetDefaults: {
                    test: { cache: true, configurations: { coverage: { coverage: true } } },
                },
            });

            await serviceGenerator(tree, { name: 'test' });

            expect(readNxJson(tree)?.targetDefaults?.['test']).toEqual({
                cache: true,
                configurations: { coverage: { coverage: true } },
                options: { passWithNoTests: true },
            });
        });

        it('should keep an existing passWithNoTests setting', async () => {
            updateNxJson(tree, {
                ...readNxJson(tree),
                targetDefaults: { test: { options: { passWithNoTests: false } } },
            });

            await serviceGenerator(tree, { name: 'test' });

            expect(readNxJson(tree)?.targetDefaults?.['test']).toEqual({
                options: { passWithNoTests: false },
            });
        });

        it('should warn and leave filtered test target defaults unchanged', async () => {
            const filtered = [{ filter: { projects: ['@services/*'] }, cache: true }];
            updateNxJson(tree, { ...readNxJson(tree), targetDefaults: { test: filtered } });
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

            await serviceGenerator(tree, { name: 'test' });

            expect(readNxJson(tree)?.targetDefaults?.['test']).toEqual(filtered);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('passWithNoTests'));
            warn.mockRestore();
        });

        it.each([['@nx/vitest'], [{ plugin: '@nx/vitest', options: {} }]])(
            'should leave nx.json alone when @nx/vitest is already registered as %j',
            async plugin => {
                updateNxJson(tree, { ...readNxJson(tree), plugins: [plugin] });

                const installTask = await serviceGenerator(tree, { name: 'test' });

                expect(vitestPluginEntries()).toHaveLength(1);
                expect(
                    readJson(tree, 'package.json').devDependencies['@nx/vitest']
                ).toBeUndefined();
                expect(installTask).toBeUndefined();
            }
        );

        it('should throw when the root package.json has no nx dependency', async () => {
            tree.write('package.json', JSON.stringify({ name: '@test/integrations' }));

            await expect(serviceGenerator(tree, { name: 'test' })).rejects.toThrow(
                'the root package.json has no "nx" dependency'
            );
        });
    });
});
