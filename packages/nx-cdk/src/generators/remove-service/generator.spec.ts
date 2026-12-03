import * as devkit from '@nx/devkit';
import { Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { serviceGenerator } from '../service/generator';
import { removeGenerator } from './generator';

const serviceStacksContent = `import { SharedInfraStack } from '@libs/infra';
import { Stage, type StageProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

export class ApplicationStage extends Stage {
    constructor(scope: Construct, id: string, props?: StageProps) {
        super(scope, id, props);

        const sharedInfra = new SharedInfraStack(this, 'shared-infra', props);

        // Service stacks initialization
    }
}
`;

const application = {
    name: 'application',
    type: 'module',
    main: './bin/main.ts',
    types: './bin/main.ts',
    bundleDependencies: ['@libs/infra'],
    nx: { tags: ['scope:application'] },
};

const rootPackageJson = {
    name: '@test/integrations',
    workspaces: ['application', 'libs/*'],
    devDependencies: { nx: '24.1.0' },
};

function setupTree() {
    const tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
    tree.write(
        'tsconfig.json',
        JSON.stringify({
            extends: './tsconfig.base.json',
            compileOnSave: false,
            files: [],
            references: [],
        })
    );
    tree.write('application/package.json', JSON.stringify(application));
    tree.write('application/lib/service-stacks.ts', serviceStacksContent);
    tree.write('package.json', JSON.stringify(rootPackageJson));
    return tree;
}

describe('remove generator', () => {
    let tree: Tree;

    beforeEach(() => {
        tree = setupTree();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('should remove the service directory', async () => {
        await serviceGenerator(tree, { name: 'companies' });
        expect(tree.exists('services/companies')).toBe(true);

        await removeGenerator(tree, { name: 'companies', forceRemove: true });
        expect(tree.exists('services/companies')).toBe(false);
    });

    it('should remove the tsconfig reference', async () => {
        await serviceGenerator(tree, { name: 'companies' });

        const tsconfigBefore = JSON.parse(tree.read('tsconfig.json', 'utf-8') ?? '{}');
        expect(tsconfigBefore.references).toContainEqual({ path: './services/companies' });

        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        const tsconfigAfter = JSON.parse(tree.read('tsconfig.json', 'utf-8') ?? '{}');
        expect(tsconfigAfter.references).not.toContainEqual({ path: './services/companies' });
    });

    it('should remove the import from service-stacks.ts', async () => {
        await serviceGenerator(tree, { name: 'companies' });

        const stacksBefore = tree.read('application/lib/service-stacks.ts', 'utf-8');
        expect(stacksBefore).toContain('@services/companies');

        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        const stacksAfter = tree.read('application/lib/service-stacks.ts', 'utf-8');
        expect(stacksAfter).not.toContain('@services/companies');
    });

    it('should remove the stack instantiation from service-stacks.ts', async () => {
        await serviceGenerator(tree, { name: 'companies' });

        const stacksBefore = tree.read('application/lib/service-stacks.ts', 'utf-8');
        expect(stacksBefore).toContain('new CompaniesStack(');

        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        const stacksAfter = tree.read('application/lib/service-stacks.ts', 'utf-8');
        expect(stacksAfter).not.toContain('new CompaniesStack(');
    });

    it('should remove the service from application bundleDependencies', async () => {
        await serviceGenerator(tree, { name: 'companies' });

        const pkgBefore = JSON.parse(tree.read('application/package.json', 'utf-8') ?? '{}');
        expect(pkgBefore.bundleDependencies).toContain('@services/companies');

        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        const pkgAfter = JSON.parse(tree.read('application/package.json', 'utf-8') ?? '{}');
        expect(pkgAfter.bundleDependencies).not.toContain('@services/companies');
        expect(pkgAfter.bundleDependencies).toContain('@libs/infra');
    });

    it('should only remove the targeted service when multiple services exist', async () => {
        await serviceGenerator(tree, { name: 'companies' });
        await serviceGenerator(tree, { name: 'orders' });

        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        // Companies should be removed
        expect(tree.exists('services/companies')).toBe(false);
        const stacks = tree.read('application/lib/service-stacks.ts', 'utf-8');
        expect(stacks).not.toContain('@services/companies');
        expect(stacks).not.toContain('new CompaniesStack(');

        // Orders should remain
        expect(tree.exists('services/orders')).toBe(true);
        expect(stacks).toContain('@services/orders');
        expect(stacks).toContain('new OrdersStack(');

        const tsconfig = JSON.parse(tree.read('tsconfig.json', 'utf-8') ?? '{}');
        expect(tsconfig.references).not.toContainEqual({ path: './services/companies' });
        expect(tsconfig.references).toContainEqual({ path: './services/orders' });
    });

    it("should leave no reference to the service's AppConfig Environment", async () => {
        tree.write('libs/infra/src/app-config.ts', 'export class ServiceAppConfig {}');
        await serviceGenerator(tree, { name: 'companies', appConfig: true });
        await serviceGenerator(tree, { name: 'orders', appConfig: true });

        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        const filesReferencingService: string[] = [];
        devkit.visitNotIgnoredFiles(tree, '.', path => {
            const content = tree.read(path, 'utf-8') ?? '';
            if (/companies/i.test(content)) {
                filesReferencingService.push(path);
            }
        });
        expect(filesReferencingService).toEqual([]);
        expect(tree.read('services/orders/src/index.ts', 'utf-8')).toContain(
            'new ServiceAppConfig('
        );
    });

    it('should handle removal when service-stacks.ts does not exist', async () => {
        tree.delete('application/lib/service-stacks.ts');
        tree.write('services/companies/package.json', '{}');
        tree.write(
            'tsconfig.json',
            JSON.stringify({
                references: [{ path: './services/companies' }],
            })
        );

        const warn = vi.spyOn(devkit.logger, 'warn').mockImplementation(() => undefined);
        const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

        await expect(
            removeGenerator(tree, { name: 'companies', forceRemove: true })
        ).resolves.not.toThrow();
        expect(tree.exists('services/companies')).toBe(false);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('application/lib/service-stacks.ts')
        );
        expect(consoleLog).not.toHaveBeenCalled();
    });

    it('should leave the root package.json workspace globs untouched', async () => {
        const workspaces = ['application', 'libs/*', 'services/*'];
        tree.write('package.json', JSON.stringify({ ...rootPackageJson, workspaces }));

        await serviceGenerator(tree, { name: 'companies' });
        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        const pkg = JSON.parse(tree.read('package.json', 'utf-8') ?? '{}');
        expect(pkg.workspaces).toEqual(workspaces);
    });

    it('should throw when a project other than the application depends on the service', async () => {
        vi.spyOn(devkit, 'createProjectGraphAsync').mockResolvedValue({
            nodes: {},
            dependencies: {
                application: [
                    { source: 'application', target: '@services/companies', type: 'static' },
                ],
                '@services/orders': [
                    { source: '@services/orders', target: '@services/companies', type: 'static' },
                ],
            },
        });

        await serviceGenerator(tree, { name: 'companies' });

        const removal = removeGenerator(tree, { name: 'companies' });
        await expect(removal).rejects.toThrow(
            'Cannot remove "companies": it is depended on by @services/orders. '
        );

        expect(tree.exists('services/companies')).toBe(true);
        expect(tree.read('application/lib/service-stacks.ts', 'utf-8')).toContain(
            '@services/companies'
        );
    });

    it('should not consult the project graph when forceRemove is true', async () => {
        const graphSpy = vi.spyOn(devkit, 'createProjectGraphAsync');

        await serviceGenerator(tree, { name: 'companies' });
        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        expect(graphSpy).not.toHaveBeenCalled();
        expect(tree.exists('services/companies')).toBe(false);
    });

    it('should throw when the service does not exist', async () => {
        await expect(
            removeGenerator(tree, { name: 'non-existent', forceRemove: true })
        ).rejects.toThrow(/Service "non-existent" does not exist/);
    });

    it('should reject a name that attempts to traverse outside the services directory', async () => {
        await expect(
            removeGenerator(tree, { name: '../../outside-workspace', forceRemove: true })
        ).rejects.toThrow(/Invalid service name/);
    });

    it.each(['../x', 'a/b', 'A', ''])('should reject the unsafe name "%s"', async name => {
        await expect(removeGenerator(tree, { name, forceRemove: true })).rejects.toThrow(
            /Invalid service name/
        );
    });

    it.each(['a-', 'a--b', '2fa'])(
        'should remove an existing service whose name is not a valid identifier: "%s"',
        async name => {
            tree.write(`services/${name}/package.json`, '{}');

            await removeGenerator(tree, { name, forceRemove: true });

            expect(tree.exists(`services/${name}`)).toBe(false);
        }
    );

    it('should warn when ApplicationStage is missing from service-stacks.ts', async () => {
        tree.write('application/lib/service-stacks.ts', 'export const unrelated = 1;');
        tree.write('services/companies/package.json', '{}');
        const warn = vi.spyOn(devkit.logger, 'warn').mockImplementation(() => undefined);

        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        expect(tree.exists('services/companies')).toBe(false);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(
                'ApplicationStage not found in application/lib/service-stacks.ts'
            )
        );
    });

    it('should still remove the service import when ApplicationStage is missing', async () => {
        tree.write(
            'application/lib/service-stacks.ts',
            "import { COMPANIES, CompaniesStack } from '@services/companies';\nexport const unrelated = 1;\n"
        );
        tree.write('services/companies/package.json', '{}');
        vi.spyOn(devkit.logger, 'warn').mockImplementation(() => undefined);

        await removeGenerator(tree, { name: 'companies', forceRemove: true });

        const stacks = tree.read('application/lib/service-stacks.ts', 'utf-8') ?? '';
        expect(stacks).not.toContain('@services/companies');
        expect(stacks).toContain('unrelated');
    });

    it('should proceed when only the application depends on the service', async () => {
        vi.spyOn(devkit, 'createProjectGraphAsync').mockResolvedValue({
            nodes: {},
            dependencies: {
                application: [
                    { source: 'application', target: '@services/companies', type: 'static' },
                ],
                '@services/companies': [],
            },
        });

        await serviceGenerator(tree, { name: 'companies' });
        await removeGenerator(tree, { name: 'companies' });

        expect(tree.exists('services/companies')).toBe(false);
        expect(tree.read('application/lib/service-stacks.ts', 'utf-8')).not.toContain(
            '@services/companies'
        );
        const pkg = JSON.parse(tree.read('application/package.json', 'utf-8') ?? '{}');
        expect(pkg.bundleDependencies).not.toContain('@services/companies');
    });
});
