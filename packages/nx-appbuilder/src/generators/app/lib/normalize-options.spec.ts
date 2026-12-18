import type { Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { normalizeOptions } from './normalize-options';

describe('normalizeOptions', () => {
    let tree: Tree;

    beforeEach(() => {
        tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
    });

    describe('name validation', () => {
        it('throws when the path already exists in the tree', () => {
            tree.write('my-app/.gitkeep', '');
            expect(() => normalizeOptions(tree, { name: 'my-app' })).toThrow(/already exists/);
        });
    });

    describe('derived fields', () => {
        it('derives packageName, runtimePackageName, appSlug', () => {
            const result = normalizeOptions(tree, { name: 'my-cool-app' });

            expect(result.packageName).toBe('@aligent/my-cool-app');
            expect(result.runtimePackageName).toBe('myCoolApp');
            // adminUi.menu.id rejects hyphens, so the slug underscores them.
            expect(result.appSlug).toBe('my_cool_app');
            expect(result.appRoot).toBe('my-cool-app');
        });

        it('defaults displayName to title-cased name', () => {
            const result = normalizeOptions(tree, { name: 'my-cool-app' });
            expect(result.displayName).toBe('My Cool App');
        });

        it('preserves an explicit displayName', () => {
            const result = normalizeOptions(tree, {
                name: 'my-app',
                displayName: 'Custom Display',
            });
            expect(result.displayName).toBe('Custom Display');
        });

        it('treats a blank displayName as omitted and trims a provided one', () => {
            expect(normalizeOptions(tree, { name: 'my-app', displayName: '  ' }).displayName).toBe(
                'My App'
            );
            expect(
                normalizeOptions(tree, { name: 'my-app', displayName: '  Custom  ' }).displayName
            ).toBe('Custom');
        });

        it('rejects displayName characters lib-app rejects in event provider labels', () => {
            // Checked for every app, not only with hasEvents.
            expect(() =>
                normalizeOptions(tree, { name: 'my-app', displayName: "Bob's Shop & Co!" })
            ).toThrow(/contains characters .*: ' & !\. Use only letters/);
        });

        it('accepts every character the I/O Events text pattern allows', () => {
            const displayName = 'Shop_1.0: Sync (AU) - Orders, @HQ/West';
            expect(normalizeOptions(tree, { name: 'my-app', displayName }).displayName).toBe(
                displayName
            );
        });

        it('rejects a displayName longer than lib-app allows', () => {
            expect(() =>
                normalizeOptions(tree, { name: 'my-app', displayName: 'x'.repeat(51) })
            ).toThrow(/^The display name must be at most 50 characters \(got 51\)/);
            expect(
                normalizeOptions(tree, { name: 'my-app', displayName: 'x'.repeat(50) }).displayName
            ).toHaveLength(50);
        });

        it('rejects a too-long derived displayName and points at --displayName', () => {
            // 26 two-letter segments title-case to 26 * 3 - 1 = 77 characters.
            const name = Array.from({ length: 26 }, () => 'ab').join('-');
            expect(() => normalizeOptions(tree, { name })).toThrow(
                /derived from ".*" must be at most 50 characters.*Pass a shorter --displayName/
            );
            expect(normalizeOptions(tree, { name, displayName: 'Short' }).displayName).toBe(
                'Short'
            );
        });

        it('defaults description from the display name, since lib-app rejects an empty one', () => {
            const result = normalizeOptions(tree, { name: 'my-app' });
            expect(result.description).toBe('My App (Adobe App Builder app)');
        });

        it('treats a blank description (a skipped prompt) as omitted', () => {
            const result = normalizeOptions(tree, {
                name: 'my-app',
                displayName: 'Custom Display',
                description: '   ',
            });
            expect(result.description).toBe('Custom Display (Adobe App Builder app)');
        });

        it('trims a provided description', () => {
            const result = normalizeOptions(tree, { name: 'my-app', description: '  An app  ' });
            expect(result.description).toBe('An app');
        });

        it('rejects a description longer than lib-app allows', () => {
            expect(() =>
                normalizeOptions(tree, { name: 'my-app', description: 'x'.repeat(256) })
            ).toThrow(/at most 255 characters/);
            expect(
                normalizeOptions(tree, { name: 'my-app', description: 'x'.repeat(255) }).description
            ).toHaveLength(255);
        });
    });

    describe('parentMenu handling', () => {
        it('forces parentMenu to "none" when hasAdminUI is false', () => {
            const result = normalizeOptions(tree, {
                name: 'my-app',
                hasAdminUI: false,
                parentMenu: 'sales',
            });
            expect(result.parentMenu).toBe('none');
        });

        it('preserves parentMenu when hasAdminUI is true', () => {
            const result = normalizeOptions(tree, {
                name: 'my-app',
                hasAdminUI: true,
                parentMenu: 'sales',
            });
            expect(result.parentMenu).toBe('sales');
        });

        it('defaults parentMenu to "none" when hasAdminUI is true but unset', () => {
            const result = normalizeOptions(tree, {
                name: 'my-app',
                hasAdminUI: true,
            });
            expect(result.parentMenu).toBe('none');
        });

        it.each([
            'sales',
            'catalog',
            'customers',
            'marketing',
            'content',
            'reports',
            'stores',
            'system',
        ] as const)('passes the Commerce parent menu %s through untouched', parentMenu => {
            const result = normalizeOptions(tree, {
                name: 'my-app',
                hasAdminUI: true,
                parentMenu,
            });
            expect(result.parentMenu).toBe(parentMenu);
        });
    });

    describe('nodeVersion', () => {
        it('reads the workspace .nvmrc and strips the leading v', () => {
            tree.write('.nvmrc', 'v24.0.1\n');
            const result = normalizeOptions(tree, { name: 'my-app' });
            expect(result.nodeVersion).toBe('24.0.1');
        });

        it('falls back to 24.0.1 when .nvmrc is missing', () => {
            const result = normalizeOptions(tree, { name: 'my-app' });
            expect(result.nodeVersion).toBe('24.0.1');
        });

        it('falls back to 24.0.1 when .nvmrc content is unparseable', () => {
            tree.write('.nvmrc', 'lts/iron\n');
            const result = normalizeOptions(tree, { name: 'my-app' });
            expect(result.nodeVersion).toBe('24.0.1');
        });
    });

    describe('feature flag defaults', () => {
        it('defaults all feature flags to false when omitted', () => {
            const result = normalizeOptions(tree, { name: 'my-app' });
            expect(result.hasAdminUI).toBe(false);
            expect(result.hasBusinessConfig).toBe(false);
            expect(result.hasCommerceWebhooks).toBe(false);
            expect(result.hasEvents).toBe(false);
            expect(result.hasRestActions).toBe(false);
            expect(result.hasScheduledActions).toBe(false);
            expect(result.hasCustomInstallSteps).toBe(false);
        });

        it('preserves all feature flags when provided', () => {
            const result = normalizeOptions(tree, {
                name: 'my-app',
                hasAdminUI: true,
                hasBusinessConfig: true,
                hasCommerceWebhooks: true,
                hasEvents: true,
                hasRestActions: true,
                hasScheduledActions: true,
                hasCustomInstallSteps: true,
            });
            expect(result.hasAdminUI).toBe(true);
            expect(result.hasBusinessConfig).toBe(true);
            expect(result.hasCommerceWebhooks).toBe(true);
            expect(result.hasEvents).toBe(true);
            expect(result.hasRestActions).toBe(true);
            expect(result.hasScheduledActions).toBe(true);
            expect(result.hasCustomInstallSteps).toBe(true);
        });

        it('turns on the commerce lib for events alone, since they bind through `eventing`', () => {
            const result = normalizeOptions(tree, { name: 'my-app', hasEvents: true });
            expect(result.usesCommerceLib).toBe(true);
        });
    });
});
