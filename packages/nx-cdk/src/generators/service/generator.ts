import { formatFiles, generateFiles, Tree, updateJson, writeJson } from '@nx/devkit';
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

const SERVICE_APP_CONFIG_PATH = 'libs/infra/src/service-app-config.ts';
const APP_CONFIG_SEEDS_FOLDER = 'libs/infra/app-config';

function assertWorkspaceHasAppConfig(tree: Tree) {
    if (!tree.exists(SERVICE_APP_CONFIG_PATH)) {
        throw new Error(
            `The appConfig option needs ${SERVICE_APP_CONFIG_PATH}, which the preset generates with its appConfig option.`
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
        seedsFolder: `${APP_CONFIG_SEEDS_FOLDER}/${options.name}`,
        serviceName: nameParts.join(' '),
        constant,
        stack,
        template: '',
    };

    generateFiles(tree, join(__dirname, 'files'), projectRoot, templateVars);

    if (options.example) {
        generateFiles(tree, join(__dirname, 'files-example'), projectRoot, templateVars);
    }

    if (appConfig) {
        generateFiles(
            tree,
            join(__dirname, 'files-app-config-seeds'),
            templateVars.seedsFolder,
            templateVars
        );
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

    await formatFiles(tree);
}

export default serviceGenerator;
