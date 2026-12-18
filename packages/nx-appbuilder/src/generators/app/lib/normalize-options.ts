import type { Tree } from '@nx/devkit';
import type { AppGeneratorSchema, NormalizedSchema, ParentMenu } from '../schema';

const SEMVER = /^v?(\d+\.\d+\.\d+)\s*$/m;
const DEFAULT_NODE_VERSION = '24.0.1';

export function normalizeOptions(tree: Tree, options: AppGeneratorSchema): NormalizedSchema {
    // Name shape (kebab-case) is enforced by the schema's `pattern` field,
    // which Nx validates before this function runs.
    if (tree.exists(options.name)) {
        throw new Error(`Path "${options.name}" already exists in the workspace.`);
    }

    const hasAdminUI = options.hasAdminUI ?? false;
    const hasBusinessConfig = options.hasBusinessConfig ?? false;
    const hasCommerceWebhooks = options.hasCommerceWebhooks ?? false;
    const hasCustomInstallSteps = options.hasCustomInstallSteps ?? false;
    const hasEvents = options.hasEvents ?? false;
    const parentMenu: ParentMenu = hasAdminUI ? (options.parentMenu ?? 'none') : 'none';

    // Event subscriptions are declared under `eventing` in app.commerce.config.ts
    // and provisioned by the lib at install time, and custom install steps are
    // run by the lib's installation action, so both imply the commerce lib even
    // when no other commerce flag is set.
    const usesCommerceLib =
        hasAdminUI ||
        hasBusinessConfig ||
        hasCommerceWebhooks ||
        hasEvents ||
        hasCustomInstallSteps;

    const displayName = normalizeDisplayName(options.displayName, options.name);
    const camel = toCamelCase(options.name);
    const description = normalizeDescription(options.description, displayName);

    return {
        name: options.name,
        description,
        displayName,
        hasAdminUI,
        parentMenu,
        hasBusinessConfig,
        hasCommerceWebhooks,
        hasEvents,
        hasRestActions: options.hasRestActions ?? false,
        hasScheduledActions: options.hasScheduledActions ?? false,
        hasCustomInstallSteps,
        usesCommerceLib,
        appRoot: options.name,
        packageName: `@aligent/${options.name}`,
        runtimePackageName: camel,
        extensibilityPackageName: `${camel}Extensibility`,
        appSlug: options.name.replace(/-/g, '_'),
        nodeVersion: readNodeVersion(tree),
    };
}

/**
 * `@adobe/aio-commerce-lib-app` rejects a `metadata.displayName` that is empty or
 * longer than 50 characters, failing the first `pre-app-build`. A blank value
 * counts as omitted and falls back to the title-cased app name, which a long
 * app name can push over the limit too, so the check applies to both.
 */
const MAX_DISPLAY_NAME_LENGTH = 50;

/**
 * The display name also feeds the event provider labels
 * (`<displayName> Commerce Events`), which lib-app checks against the Adobe I/O
 * Events text pattern. Enforced for every app rather than only with `hasEvents`,
 * so adding events later can't break the build. The set leaves out
 * `& ' " < >`, which EJS's `<%= %>` would otherwise HTML-escape into the
 * generated TypeScript. A name derived from the kebab-case app name always
 * passes.
 */
const DISPLAY_NAME_PATTERN = /^[a-zA-Z0-9 _.:()\-,@/]+$/u;

function normalizeDisplayName(displayName: string | undefined, name: string): string {
    const trimmed = displayName?.trim() ?? '';
    const result = trimmed === '' ? toTitleCase(name) : trimmed;
    if (!DISPLAY_NAME_PATTERN.test(result)) {
        const invalid = [...new Set(result.replace(/[a-zA-Z0-9 _.:()\-,@/]/gu, ''))].join(' ');
        throw new Error(
            `The display name "${result}" contains characters @adobe/aio-commerce-lib-app rejects in event provider labels: ${invalid}. Use only letters, digits, spaces and _ . : ( ) - , @ /`
        );
    }
    if (result.length > MAX_DISPLAY_NAME_LENGTH) {
        const source =
            trimmed === '' ? `The display name derived from "${name}"` : 'The display name';
        const hint = trimmed === '' ? ' Pass a shorter --displayName.' : '';
        throw new Error(
            `${source} must be at most ${MAX_DISPLAY_NAME_LENGTH} characters (got ${result.length}): @adobe/aio-commerce-lib-app rejects a longer one.${hint}`
        );
    }
    return result;
}

/**
 * `@adobe/aio-commerce-lib-app` rejects an empty `metadata.description` or
 * `adminUi.menu.description` (both written from this value) and caps the
 * metadata one at 255 characters, failing the first `pre-app-build`. A skipped
 * prompt or omitted flag therefore falls back to a description built from the
 * display name, and an over-long one is rejected here rather than at build time.
 */
const MAX_DESCRIPTION_LENGTH = 255;

function normalizeDescription(description: string | undefined, displayName: string): string {
    const trimmed = description?.trim() ?? '';
    const result = trimmed === '' ? `${displayName} (Adobe App Builder app)` : trimmed;
    if (result.length > MAX_DESCRIPTION_LENGTH) {
        throw new Error(
            `The description must be at most ${MAX_DESCRIPTION_LENGTH} characters (got ${result.length}): @adobe/aio-commerce-lib-app rejects a longer one.`
        );
    }
    return result;
}

/**
 * Reads the workspace's `.nvmrc` and extracts the Node version. Falls back to
 * a sensible default if the file is missing or doesn't contain a parseable
 * semver — keeping the .nvmrc as the single source of truth without making
 * the app generator brittle to non-AppBuilder workspaces.
 */
function readNodeVersion(tree: Tree): string {
    const raw = tree.read('.nvmrc', 'utf-8');
    if (raw === null) return DEFAULT_NODE_VERSION;
    const match = SEMVER.exec(raw);
    return match?.[1] ?? DEFAULT_NODE_VERSION;
}

function toCamelCase(input: string): string {
    return input.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function toTitleCase(input: string): string {
    return input
        .split('-')
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}
