import { Tree, visitNotIgnoredFiles } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { serviceGenerator } from './generator';
import { ServiceGeneratorSchema } from './schema';

const application = {
    name: 'application',
    type: 'module',
    main: './bin/main.ts',
    types: './bin/main.ts',
    bundleDependencies: ['@libs/infra'],
    nx: { tags: ['scope:application'] },
};

function createServiceWorkspace() {
    const workspace = createTreeWithEmptyWorkspace();
    workspace.write(
        'tsconfig.json',
        `{
            "extends": "./tsconfig.base.json",
            "compileOnSave": false,
            "files": [],
            "references": []
        }`
    );
    workspace.write('application/package.json', JSON.stringify(application));
    workspace.write('libs/infra/src/service-app-config.ts', 'export class ServiceAppConfig {}');
    return workspace;
}

describe('service generator', () => {
    let tree: Tree;
    beforeEach(() => {
        tree = createServiceWorkspace();
    });

    it('should run successfully', async () => {
        const options: ServiceGeneratorSchema = { name: 'test' };
        await expect(serviceGenerator(tree, options)).resolves.not.toThrow();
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

    describe.each([true, false])('AppConfig option when example is %s', example => {
        const SEED_FILES = [
            'libs/infra/app-config/test/settings.json',
            'libs/infra/app-config/test/settings.schema.json',
        ];

        function readAllFiles(generated: Tree) {
            const files: Record<string, string | null> = {};
            visitNotIgnoredFiles(generated, '.', path => {
                files[path] = generated.read(path, 'utf-8');
            });
            return files;
        }

        it('should default to off', async () => {
            const withDefault = createServiceWorkspace();

            await serviceGenerator(withDefault, { name: 'test', example });
            await serviceGenerator(tree, { name: 'test', example, appConfig: false });

            expect(readAllFiles(withDefault)).toEqual(readAllFiles(tree));
        });

        it('should leave AppConfig out of the service when off', async () => {
            await serviceGenerator(tree, { name: 'test', example, appConfig: false });

            expect(SEED_FILES.filter(file => tree.exists(file))).toEqual([]);
            expect(tree.read('services/test/src/index.ts', 'utf-8')).not.toContain('AppConfig');
            expect(tree.read('services/test/README.md', 'utf-8')).not.toContain('AppConfig');
        });

        it('should create the service Environment and freeform profile when on', async () => {
            await serviceGenerator(tree, { name: 'test', example, appConfig: true });

            const index = tree.read('services/test/src/index.ts', 'utf-8');
            expect(index).toContain(
                "import { ServiceAppConfig } from '@libs/infra/service-app-config';"
            );
            expect(index).toContain("new ServiceAppConfig(this, 'AppConfig', {");
            expect(index).toContain('serviceName: TEST.NAME,');
            expect(index).toContain('applicationId: props.appConfigApplicationId,');
            expect(index).toContain('instantStrategyId: props.appConfigInstantStrategyId,');
            expect(index).toContain("addFreeformProfile('Settings', 'settings')");
        });

        it('should generate a JSON seed and schema in the infra library when on', async () => {
            await serviceGenerator(tree, { name: 'test', example, appConfig: true });

            SEED_FILES.forEach(file => {
                expect(() => JSON.parse(tree.read(file, 'utf-8') ?? '')).not.toThrow();
            });
        });

        it('should document the service runtime configuration when on', async () => {
            await serviceGenerator(tree, { name: 'test', example, appConfig: true });

            const readme = tree.read('services/test/README.md', 'utf-8');
            expect(readme).toContain('Runtime configuration (AppConfig)');
            expect(readme).toContain('libs/infra/app-config/test/settings.json');
        });

        it('should refuse to generate AppConfig into a workspace without it', async () => {
            tree.delete('libs/infra/src/service-app-config.ts');

            await expect(
                serviceGenerator(tree, { name: 'test', example, appConfig: true })
            ).rejects.toThrow('libs/infra/src/service-app-config.ts');
        });
    });
});
