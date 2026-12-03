import { Tree, readJson, readNxJson, visitNotIgnoredFiles } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import { presetGenerator } from './preset';
import { PresetGeneratorSchema } from './schema';

describe('preset generator', () => {
    let tree: Tree;
    const options: PresetGeneratorSchema = { name: 'test', nodeVersion: '24.11.0', example: true };

    beforeEach(() => {
        tree = createTreeWithEmptyWorkspace();
    });

    it('should run successfully', async () => {
        await presetGenerator(tree, options);
        const config = readNxJson(tree);
        expect(config).toBeDefined();
    });

    it('should generate example code when example is true', async () => {
        await presetGenerator(tree, options);

        const infraIndex = tree.read('libs/infra/src/index.ts', 'utf-8');
        expect(infraIndex).toBeDefined();
        expect(infraIndex).toContain('exampleBaseUrl');
        expect(infraIndex).toContain('secretExample');
        expect(infraIndex).toContain('getStageConfig(EXAMPLE_CONFIGURATIONS');

        const infraConfig = tree.read('libs/infra/src/config.ts', 'utf-8');
        expect(infraConfig).toContain('EXAMPLE_CONFIGURATIONS');
        expect(infraConfig).toContain('export function getStageConfig');
    });

    it('should generate without example code when example is false', async () => {
        await presetGenerator(tree, { ...options, example: false });

        const infraIndex = tree.read('libs/infra/src/index.ts', 'utf-8');
        expect(infraIndex).toBeDefined();
        expect(infraIndex).not.toContain('exampleBaseUrl');
        expect(infraIndex).not.toContain('secretExample');

        const infraConfig = tree.read('libs/infra/src/config.ts', 'utf-8');
        expect(infraConfig).toContain('export function getStageConfig');
        expect(infraConfig).not.toContain('EXAMPLE_CONFIGURATIONS');
    });

    it('should generate AppConfig without an explicit example option', async () => {
        await presetGenerator(tree, { name: 'test', nodeVersion: '24.11.0', appConfig: true });

        expect(tree.read('libs/infra/src/index.spec.ts', 'utf-8')).not.toContain('TODO values');
    });

    it('should generate empty shared props when example and appConfig are both off', async () => {
        await presetGenerator(tree, { ...options, example: false, appConfig: false });

        const infraIndex = tree.read('libs/infra/src/index.ts', 'utf-8') ?? '';
        expect(infraIndex).toMatch(/getProps\(\): SharedInfraProps \{\s*return \{\};\s*\}/);
        expect(infraIndex).toMatch(/interface SharedInfraProps \{\s*\/\/ TODO[^\n]*\s*\}/);
    });

    it.each([true, false])(
        'should not use SSM parameters in generated files when example is %s',
        async example => {
            await presetGenerator(tree, { ...options, example });

            const filesUsingSsm: string[] = [];
            visitNotIgnoredFiles(tree, '.', path => {
                if (tree.read(path, 'utf-8')?.includes('aws-ssm')) {
                    filesUsingSsm.push(path);
                }
            });
            expect(filesUsingSsm).toEqual([]);
        }
    );

    it('should not contain inline Lambda bundling code in vite base config', async () => {
        await presetGenerator(tree, options);

        const baseConfig = tree.read('vite.config.base.mjs', 'utf-8');
        expect(baseConfig).toBeDefined();
        expect(baseConfig).not.toContain('defineLambdaEnvironments');
        expect(baseConfig).not.toContain('shimBanner');
        expect(baseConfig).not.toContain('stripUnneededPlugins');
    });

    it('should register the Vite plugin entry that infers test targets', async () => {
        await presetGenerator(tree, options);

        const plugins = readNxJson(tree)?.plugins ?? [];
        const pluginNames = plugins.map(entry =>
            typeof entry === 'string' ? entry : entry.plugin
        );
        expect(pluginNames).toContain('@nx/vite/plugin');
        expect(pluginNames).not.toContain('@nx/vite');
    });

    it('should leave the typecheck target to the TypeScript plugin', async () => {
        await presetGenerator(tree, options);

        const vitePlugin = readNxJson(tree)?.plugins?.find(
            entry => typeof entry !== 'string' && entry.plugin === '@nx/vite/plugin'
        );
        const viteOptions = typeof vitePlugin === 'string' ? {} : vitePlugin?.options;
        expect(viteOptions).toHaveProperty('typecheckTargetName');
        expect(viteOptions).not.toHaveProperty('typecheckTargetName', 'typecheck');
    });

    it('should pass test runs for projects without test files', async () => {
        await presetGenerator(tree, options);

        const baseConfig = tree.read('vite.config.base.mjs', 'utf-8');
        expect(baseConfig).toContain('passWithNoTests: true');
    });

    it('should include @aligent/vite-plugin-handler in generated devDependencies', async () => {
        await presetGenerator(tree, options);

        const packageJson = tree.read('package.json', 'utf-8');
        expect(packageJson).toBeDefined();
        expect(packageJson).toContain('@aligent/vite-plugin-handler');
    });

    describe.each([true, false])(
        'runtime configuration dependencies when example is %s',
        example => {
            it.each([
                '@aws-lambda-powertools/parameters',
                '@aws-sdk/client-appconfigdata',
                '@aws-sdk/client-secrets-manager',
                '@aws-sdk/client-ssm',
            ])('should include %s in generated dependencies', async dependency => {
                await presetGenerator(tree, { ...options, example });

                const { dependencies } = readJson<{ dependencies: Record<string, string> }>(
                    tree,
                    'package.json'
                );
                expect(dependencies[dependency]).toBeTypeOf('string');
            });
        }
    );

    it('should pin every generated Powertools dependency to the same version range', async () => {
        await presetGenerator(tree, options);

        const { dependencies } = readJson<{ dependencies: Record<string, string> }>(
            tree,
            'package.json'
        );
        const powertoolsRanges = Object.entries(dependencies)
            .filter(([name]) => name.startsWith('@aws-lambda-powertools/'))
            .map(([, range]) => range);
        expect(powertoolsRanges).not.toEqual([]);
        expect(new Set(powertoolsRanges).size).toBe(1);
    });

    describe('generated CDK application', () => {
        it('should pass the stage name to MicroserviceChecks', async () => {
            await presetGenerator(tree, options);

            const main = tree.read('application/bin/main.ts', 'utf-8');
            expect(main).toContain('new MicroserviceChecks({ stageName })');
        });

        it('should import type-only symbols with the type modifier', async () => {
            await presetGenerator(tree, options);

            const main = tree.read('application/bin/main.ts', 'utf-8');
            expect(main).toContain('type AspectOptions');
            expect(main).toContain('type IAspect');
        });

        it('should not initialise a variable that every switch branch reassigns', async () => {
            await presetGenerator(tree, options);

            const main = tree.read('application/bin/main.ts', 'utf-8');
            expect(main).toContain("let duration: 'SHORT' | 'MEDIUM' | 'LONG';");
        });

        it('should omit the stage account when CDK_DEFAULT_ACCOUNT is unset', async () => {
            await presetGenerator(tree, options);

            const stacks = tree.read('application/lib/service-stacks.ts', 'utf-8');
            expect(stacks).toContain('...(process.env.CDK_DEFAULT_ACCOUNT && {');
        });
    });

    describe.each([true, false])('AppConfig option when example is %s', example => {
        const APP_CONFIG_FILES = [
            'libs/infra/src/app-config.ts',
            'libs/infra/src/index.spec.ts',
            'libs/infra/src/service-app-config.ts',
            'libs/infra/src/service-app-config.spec.ts',
            'libs/infra/src/handlers/app-config-seed.ts',
            'libs/infra/src/handlers/app-config-seed.spec.ts',
            'libs/infra/src/app-config-seeds.spec.ts',
            'libs/infra/vite.config.mjs',
        ];
        const APP_CONFIG_DEV_DEPENDENCIES = [
            '@aws-sdk/client-appconfig',
            'ajv',
            'ajv-draft-04',
            'aws-sdk-client-mock',
            'esbuild',
        ];

        function readDevDependencies(generated: Tree) {
            return readJson<{ devDependencies: Record<string, string> }>(generated, 'package.json')
                .devDependencies;
        }

        function readAllFiles(generated: Tree) {
            const files: Record<string, string | null> = {};
            visitNotIgnoredFiles(generated, '.', path => {
                files[path] = generated.read(path, 'utf-8');
            });
            return files;
        }

        it('should default to off', async () => {
            const withDefault = createTreeWithEmptyWorkspace();
            await presetGenerator(withDefault, { ...options, example });
            await presetGenerator(tree, { ...options, example, appConfig: false });

            expect(readAllFiles(withDefault)).toEqual(readAllFiles(tree));
        });

        it('should leave AppConfig out of the generated workspace when off', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: false });

            expect(APP_CONFIG_FILES.filter(file => tree.exists(file))).toEqual([]);
            expect(tree.read('libs/infra/src/index.ts', 'utf-8')).not.toContain('appConfig');
            expect(tree.read('libs/infra/package.json', 'utf-8')).not.toContain('app-config');
            expect(tree.read('libs/infra/README.md', 'utf-8')).not.toContain('AppConfig');
            expect(readNxJson(tree)?.generators).toBeUndefined();
        });

        it.each(APP_CONFIG_DEV_DEPENDENCIES)(
            'should leave %s out of generated devDependencies when off',
            async dependency => {
                await presetGenerator(tree, { ...options, example, appConfig: false });

                expect(readDevDependencies(tree)).not.toHaveProperty(dependency);
            }
        );

        it.each(APP_CONFIG_DEV_DEPENDENCIES)(
            'should add %s to generated devDependencies when on',
            async dependency => {
                await presetGenerator(tree, { ...options, example, appConfig: true });

                expect(readDevDependencies(tree)[dependency]).toBeTypeOf('string');
            }
        );

        it('should keep generated devDependencies sorted when on', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            const names = Object.keys(readDevDependencies(tree));
            expect(names).toEqual([...names].sort());
        });

        it('should turn AppConfig on for every new service when on', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            expect(readNxJson(tree)?.generators).toEqual({
                '@aligent/nx-cdk:service': { appConfig: true },
            });
        });

        it('should export ServiceAppConfig from the infra library when on', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            const { exports } = readJson<{ exports: Record<string, Record<string, string>> }>(
                tree,
                'libs/infra/package.json'
            );
            expect(exports['./service-app-config']).toEqual({
                types: './src/service-app-config.ts',
                import: './src/service-app-config.ts',
                default: './src/service-app-config.ts',
            });
        });

        it.each(['libs/infra/src/index.ts', 'libs/infra/README.md'])(
            'should leave no stray blank lines from the AppConfig blocks in %s when off',
            async file => {
                await presetGenerator(tree, { ...options, example, appConfig: false });

                expect(tree.read(file, 'utf-8')).not.toMatch(/\n\s*\n\s*\n/);
            }
        );

        it('should generate the shared AppConfig construct and its tests when on', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            expect(APP_CONFIG_FILES.filter(file => !tree.exists(file))).toEqual([]);
        });

        it('should create the AppConfig application and instant strategy in SharedInfraStack', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            const appConfig = tree.read('libs/infra/src/app-config.ts', 'utf-8');
            expect(appConfig).toContain('new Application(');
            expect(appConfig).toContain('new DeploymentStrategy(');

            const infraIndex = tree.read('libs/infra/src/index.ts', 'utf-8');
            expect(infraIndex).toContain("new SharedAppConfig(this, 'AppConfig')");
        });

        it.each(['appConfigApplicationId', 'appConfigInstantStrategyId'])(
            'should pass %s to service stacks through the shared props',
            async prop => {
                await presetGenerator(tree, { ...options, example, appConfig: true });

                const infraIndex = tree.read('libs/infra/src/index.ts', 'utf-8') ?? '';
                const [, propsInterface] =
                    infraIndex.match(/interface SharedInfraProps \{([^}]*)\}/) ?? [];
                const [, getProps] = infraIndex.match(/getProps\(\)[^{]*\{([^}]*)\}/) ?? [];
                expect(propsInterface).toContain(`${prop}: string`);
                expect(getProps).toContain(`${prop}:`);
            }
        );

        it.each([
            'Runtime Configuration (AppConfig)',
            'Where Values Belong',
            'Do not rename',
            'AppConfig.AllAtOnce',
            'Alarm-driven rollback',
            'Service Environments and Profiles',
            'Changing a Value',
        ])('should document "%s" in the infra README when on', async heading => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            expect(tree.read('libs/infra/README.md', 'utf-8')).toContain(heading);
        });
    });

    it('should only list root config files in the README that were generated', async () => {
        await presetGenerator(tree, options);

        const readme = tree.read('README.md', 'utf-8') ?? '';
        const listedFiles = readme.match(/[\w.-]+\.mjs/g) ?? [];
        expect(listedFiles).not.toEqual([]);

        const missing = listedFiles.filter(file => !tree.exists(file));
        expect(missing).toEqual([]);
    });
});
