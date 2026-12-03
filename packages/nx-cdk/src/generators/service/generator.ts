import {
    addDependenciesToPackageJson,
    formatFiles,
    generateFiles,
    GeneratorCallback,
    logger,
    readJson,
    readNxJson,
    Tree,
    updateJson,
    updateNxJson,
    writeJson,
} from '@nx/devkit';
import { join } from 'path';
import { MAIN_APPLICATION_NAME, SERVICES_FOLDER } from '../constants';
import {
    addBundleDependency,
    addServiceStackToMainApplication,
    assertValidServiceName,
    constructProjectTsConfigFiles,
    splitInputName,
} from '../helpers/utilities';
import { ServiceGeneratorSchema } from './schema';

function addTsConfigReference(tree: Tree, referencePath: string) {
    updateJson(tree, 'tsconfig.json', json => {
        json.references ??= [];

        if (json.references.some((r: { path: string }) => r.path === referencePath)) {
            throw new Error(
                `You already have a library using the import path "${referencePath}". Make sure to specify a unique one.`
            );
        }

        json.references.push({ path: referencePath });

        return json;
    });
}

/**
 * Workspaces scaffolded before the nx-cdk preset registered `@nx/vitest` have
 * no inferred `test` target for their services (`@nx/vite` doesn't infer one).
 * Register the plugin when it's missing, installing `@nx/vitest` at the
 * workspace's own `nx` version because the `@nx/*` packages must match.
 *
 * Also defaults `test` to `passWithNoTests`, as the preset does: once `test`
 * is inferred, services without tests yet would otherwise fail
 * `nx affected -t test`.
 */
function ensureVitestPlugin(tree: Tree): GeneratorCallback | undefined {
    const nxJson = readNxJson(tree);
    if (nxJson === null) {
        throw new Error('Failed to read nx.json');
    }

    const plugins = nxJson.plugins ?? [];
    const isRegistered = plugins.some(p => (typeof p === 'string' ? p : p.plugin) === '@nx/vitest');
    if (isRegistered) {
        return undefined;
    }

    const targetDefaults = { ...nxJson.targetDefaults };
    const testDefaults = targetDefaults['test'];
    if (Array.isArray(testDefaults)) {
        logger.warn(
            'nx.json targetDefaults.test uses filtered entries, so it was left unchanged. Add `passWithNoTests: true` to its options so services without tests pass.'
        );
    } else {
        targetDefaults['test'] = {
            ...testDefaults,
            options: { passWithNoTests: true, ...testDefaults?.options },
        };
    }

    updateNxJson(tree, {
        ...nxJson,
        plugins: [...plugins, { plugin: '@nx/vitest', options: {} }],
        targetDefaults,
    });

    const { dependencies, devDependencies } = readJson<{
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
    }>(tree, 'package.json');
    const nxVersion = devDependencies?.['nx'] ?? dependencies?.['nx'];
    if (nxVersion === undefined) {
        throw new Error('Cannot add @nx/vitest: the root package.json has no "nx" dependency');
    }

    return addDependenciesToPackageJson(tree, {}, { '@nx/vitest': nxVersion });
}

const APP_CONFIG_API_PATH = 'libs/infra/src/app-config.ts';

function assertWorkspaceHasAppConfig(tree: Tree) {
    if (!tree.exists(APP_CONFIG_API_PATH)) {
        throw new Error(
            `The appConfig option needs ${APP_CONFIG_API_PATH}, which the preset generates with its appConfig option.`
        );
    }
}

export async function serviceGenerator(tree: Tree, options: ServiceGeneratorSchema) {
    assertValidServiceName(options.name);

    const appConfig = options.appConfig ?? false;
    if (appConfig) {
        assertWorkspaceHasAppConfig(tree);
    }

    const projectRoot = `${SERVICES_FOLDER}/${options.name}`;
    const nameParts = splitInputName(options.name);

    const constant = nameParts.map(name => name.toUpperCase()).join('_');
    const stack = `${nameParts.join('')}Stack`;

    if (!tree.exists(SERVICES_FOLDER)) {
        tree.write(`${SERVICES_FOLDER}/.gitkeep`, '');
    }

    const templateVars = {
        ...options,
        appConfig,
        serviceName: nameParts.join(' '),
        constant,
        stack,
        template: '',
    };

    generateFiles(tree, join(__dirname, 'files'), projectRoot, templateVars);

    if (options.example) {
        generateFiles(tree, join(__dirname, 'files-example'), projectRoot, templateVars);
    }

    // Generate service's tsconfigs
    const { tsConfig, tsConfigLib, tsConfigSpec } = constructProjectTsConfigFiles('service');
    writeJson(tree, `${projectRoot}/tsconfig.json`, tsConfig);
    writeJson(tree, `${projectRoot}/tsconfig.lib.json`, tsConfigLib);
    writeJson(tree, `${projectRoot}/tsconfig.spec.json`, tsConfigSpec);

    // Integrate the new service with the root application
    addTsConfigReference(tree, `./${projectRoot}`);
    addServiceStackToMainApplication(
        tree,
        { name: options.name, constant, stack },
        MAIN_APPLICATION_NAME
    );
    addBundleDependency(tree, options.name, MAIN_APPLICATION_NAME);

    const installTask = ensureVitestPlugin(tree);

    await formatFiles(tree);

    return installTask;
}

export default serviceGenerator;
