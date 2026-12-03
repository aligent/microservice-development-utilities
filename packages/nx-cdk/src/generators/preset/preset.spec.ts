import { Tree, readJson, readNxJson, visitNotIgnoredFiles } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { execFileSync } from 'node:child_process';

import { presetGenerator } from './preset';
import { PresetGeneratorSchema } from './schema';

describe('preset generator', () => {
    let tree: Tree;
    const options: PresetGeneratorSchema = { name: 'test', nodeVersion: '24.11.0', example: true };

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

    it('should run successfully', async () => {
        await presetGenerator(tree, options);
        const config = readNxJson(tree);
        expect(config).toBeDefined();
    });

    it('should register @nx/vitest so services get an inferred test target', async () => {
        // @nx/vite infers build/serve targets only.
        await presetGenerator(tree, options);

        const plugins = (readNxJson(tree)?.plugins ?? []).map(p =>
            typeof p === 'string' ? p : p.plugin
        );
        expect(plugins).toContain('@nx/vitest');

        const pkg = JSON.parse(tree.read('package.json', 'utf-8') ?? '{}');
        expect(pkg.devDependencies['@nx/vitest']).toBe(pkg.devDependencies.nx);
    });

    it('should type-check with tsc --build so test files are included', async () => {
        // Outside a TS solution setup, Nx 24 infers `tsc --noEmit` against
        // tsconfig.lib.json, which leaves out the service's tests.
        await presetGenerator(tree, options);

        const typecheck = readNxJson(tree)?.targetDefaults?.['typecheck'];
        expect(typecheck).toMatchObject({
            dependsOn: ['^typecheck'],
            options: { command: 'tsc --build --emitDeclarationOnly' },
        });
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

    // Only the AppConfig extension layer lookup, see "Stage Config Instead of SSM" in the infra README
    const ALLOWED_SSM_USE: Record<string, RegExp[]> = {
        'libs/infra/src/app-config.ts': [
            /^import \{ StringParameter \} from 'aws-cdk-lib\/aws-ssm';$/m,
            /StringParameter\.valueForStringParameter\(this, EXTENSION_LAYER_PARAMETER\)/,
        ],
    };

    it.each([
        { example: true, appConfig: false },
        { example: false, appConfig: false },
        { example: true, appConfig: true },
        { example: false, appConfig: true },
    ])(
        'should not use SSM parameters in generated files when example is $example and appConfig is $appConfig',
        async ({ example, appConfig }) => {
            await presetGenerator(tree, { ...options, example, appConfig });

            const filesUsingSsm: string[] = [];
            visitNotIgnoredFiles(tree, '.', path => {
                const allowed = ALLOWED_SSM_USE[path] ?? [];
                const content = allowed.reduce(
                    (remaining, use) => remaining.replace(use, ''),
                    tree.read(path, 'utf-8') ?? ''
                );
                if (/aws-ssm|StringParameter/.test(content)) {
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

    it('should include @aligent/vite-plugin-handler in generated devDependencies', async () => {
        await presetGenerator(tree, options);

        const packageJson = tree.read('package.json', 'utf-8');
        expect(packageJson).toBeDefined();
        expect(packageJson).toContain('@aligent/vite-plugin-handler');
    });

    describe.each([true, false])('runtime dependencies when example is %s', example => {
        it.each([
            '@aws-lambda-powertools/logger',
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
    });

    it('should keep every generated Powertools dependency on the same version range', async () => {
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

    describe('generated pre-commit hook', () => {
        function evaluateCommands(hook: string) {
            const commandsLine = hook.match(/^commands=\(.*\)$/m)?.[0];
            if (!commandsLine) {
                throw new Error('commands array not found in pre-commit hook');
            }

            const script = `AFFECTED_COMMAND=nx\n${commandsLine}\nprintf '%s\\n' "\${commands[@]}"`;
            return execFileSync('bash', ['-c', script], { encoding: 'utf-8' })
                .split('\n')
                .filter(Boolean);
        }

        it('should separate commands with whitespace rather than commas', async () => {
            await presetGenerator(tree, options);

            const hook = tree.read('.git-hooks/pre-commit', 'utf-8') ?? '';

            expect(evaluateCommands(hook)).toEqual([
                'nx -t lint typecheck --parallel=3',
                'nx -t test --configuration coverage',
            ]);
        });
    });

    describe.each([true, false])('appConfig option when example is %s', example => {
        const APP_CONFIG_FILES = [
            'libs/infra/src/app-config.ts',
            'libs/infra/src/app-config.spec.ts',
            'libs/infra/src/index.spec.ts',
            'libs/infra/vite.config.mjs',
        ];

        function readAllFiles(generated: Tree) {
            const files: Record<string, string | null> = {};
            visitNotIgnoredFiles(generated, '.', path => {
                files[path] = generated.read(path, 'utf-8');
            });
            return files;
        }

        function readSharedInfraProps(infraIndex: string) {
            const [, propsInterface = ''] =
                infraIndex.match(/interface SharedInfraProps \{([^}]*)\}/) ?? [];
            const [, getProps = ''] = infraIndex.match(/getProps\(\)[^{]*\{([^}]*)\}/) ?? [];
            return { propsInterface, getProps };
        }

        it('should default to off', async () => {
            const withDefault = createTreeWithEmptyWorkspace({ formatter: 'none' });
            await presetGenerator(withDefault, { ...options, example });
            await presetGenerator(tree, { ...options, example, appConfig: false });

            expect(readAllFiles(withDefault)).toEqual(readAllFiles(tree));
        });

        it('should leave AppConfig out of the workspace when off', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: false });

            expect(APP_CONFIG_FILES.filter(file => tree.exists(file))).toEqual([]);
            expect(tree.read('libs/infra/src/index.ts', 'utf-8')).not.toMatch(/appconfig/i);
            expect(tree.read('libs/infra/package.json', 'utf-8')).not.toContain('app-config');
            expect(tree.read('libs/infra/README.md', 'utf-8')).not.toContain('AppConfig');
        });

        it.each(['libs/infra/src/index.ts', 'libs/infra/README.md'])(
            'should leave no stray blank lines in %s when off',
            async file => {
                await presetGenerator(tree, { ...options, example, appConfig: false });

                expect(tree.read(file, 'utf-8')).not.toMatch(/\n\s*\n\s*\n/);
            }
        );

        it('should generate template-assertion tests for the shared infra when on', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            expect(APP_CONFIG_FILES.filter(file => !tree.exists(file))).toEqual([]);
            expect(tree.read('libs/infra/src/index.spec.ts', 'utf-8')).toContain(
                "'AWS::AppConfig::Application'"
            );
        });

        it('should create the Application in SharedInfraStack', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            expect(tree.read('libs/infra/src/index.ts', 'utf-8')).toContain(
                "new Application(this, 'AppConfigApplication'"
            );
        });

        it('should pass the Application ID to service stacks through the shared props', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            const { propsInterface, getProps } = readSharedInfraProps(
                tree.read('libs/infra/src/index.ts', 'utf-8') ?? ''
            );
            expect(propsInterface).toContain('appConfigApplicationId: string');
            expect(getProps).toContain('appConfigApplicationId:');
        });

        it('should give generated services an AppConfig Environment by default when on', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            expect(readNxJson(tree)?.generators).toEqual({
                '@aligent/nx-cdk:service': { appConfig: true },
            });
        });

        it('should leave the service generator defaults alone when off', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: false });

            expect(readNxJson(tree)?.generators).toBeUndefined();
        });

        it('should export the Environment API from the infra library when on', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            expect(readJson(tree, 'libs/infra/package.json').exports['./app-config']).toEqual({
                types: './src/app-config.ts',
                import: './src/app-config.ts',
                default: './src/app-config.ts',
            });
            expect(tree.read('libs/infra/src/app-config.spec.ts', 'utf-8')).toContain(
                "'AWS::AppConfig::Environment'"
            );
        });

        it.each([
            'Runtime Configuration (AppConfig)',
            'Where Values Belong',
            'Do Not Rename',
            'Service Environments',
            'Adding Values',
            'When a Change Takes Effect',
            'A Deployment Blocks the Environment',
            'Validators Run at Deployment',
            'Reading Values',
            'Testing Without the Extension',
            'Extension Updates in prd',
            'What Not to Do',
            'Removing a Service',
        ])('should document "%s" in the infra README when on', async heading => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            expect(tree.read('libs/infra/README.md', 'utf-8')).toContain(heading);
        });

        it('should explain the extension layer exception to "Stage Config Instead of SSM" when on', async () => {
            await presetGenerator(tree, { ...options, example, appConfig: true });

            const readme = tree.read('libs/infra/README.md', 'utf-8') ?? '';
            const [, ssmSection = ''] =
                readme.match(/### Stage Config Instead of SSM\n([\s\S]*?)\n### /) ?? [];
            expect(ssmSection).toContain('/aws/service/aws-appconfig/lambda-extension/x86/latest');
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
