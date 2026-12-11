import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

test.describe('BOM Management Hub Card Layout', () => {
  test.beforeEach(async ({ page }) => {
    await setupMocks(page, { authenticated: true, role: 'admin' });
    await page.goto('/products/bom', { waitUntil: 'networkidle' });
    await page.waitForSelector('.rx-hub', { state: 'visible' });
  });

  test('renders page header and aside panels', async ({ page }) => {
    // Header
    await expect(page.locator('.fiori-ph-title, h1').first()).toContainText('Bill of Materials');

    // Right-hand aside panels
    const aside = page.locator('.rx-hub-aside');
    await expect(aside).toBeVisible();
    await expect(aside).toContainText('Your recent BOMs');
    await expect(aside).toContainText('Spreadsheet templates');
    await expect(aside).toContainText('Good to know');
  });

  test('cards exist for all six operations grouped under three headings', async ({ page }) => {
    // 3 Headings
    const buildGroup = page.locator('.rx-hub-group', { hasText: 'Build and change' });
    const lookupGroup = page.locator('.rx-hub-group', { hasText: 'Look up' });
    const removeGroup = page.locator('.rx-hub-group', { hasText: 'Remove' });

    await expect(buildGroup).toBeVisible();
    await expect(buildGroup.locator('.rx-hub-group-hint')).toContainText('Writes to SAP');

    await expect(lookupGroup).toBeVisible();
    await expect(lookupGroup.locator('.rx-hub-group-hint')).toContainText('Read only');

    await expect(removeGroup).toBeVisible();
    await expect(removeGroup.locator('.rx-hub-group-hint')).toContainText('Cannot be undone');

    // Six operation cards
    const allCards = page.locator('.rx-hub-op-card');
    await expect(allCards).toHaveCount(6);

    // Build and change: Create BOM, Copy BOM, Change BOM
    const buildCards = buildGroup.locator('.rx-hub-op-card');
    await expect(buildCards).toHaveCount(3);
    await expect(buildCards.nth(0).locator('.rx-hub-op-title')).toHaveText('Create BOM');
    await expect(buildCards.nth(0).getByRole('button', { name: /single/i })).toBeVisible();
    await expect(buildCards.nth(0).getByRole('button', { name: /bulk/i })).toBeVisible();

    await expect(buildCards.nth(1).locator('.rx-hub-op-title')).toHaveText('Copy BOM');
    await expect(buildCards.nth(1).getByRole('button', { name: /single/i })).toBeVisible();
    await expect(buildCards.nth(1).getByRole('button', { name: /bulk/i })).toBeVisible();

    await expect(buildCards.nth(2).locator('.rx-hub-op-title')).toHaveText('Change BOM');
    await expect(buildCards.nth(2).getByRole('button', { name: /open/i })).toBeVisible();

    // Look up: Display BOM, Validate BOM
    const lookupCards = lookupGroup.locator('.rx-hub-op-card');
    await expect(lookupCards).toHaveCount(2);
    await expect(lookupCards.nth(0).locator('.rx-hub-op-title')).toHaveText('Display BOM');
    await expect(lookupCards.nth(0).getByRole('button', { name: /open/i })).toBeVisible();

    await expect(lookupCards.nth(1).locator('.rx-hub-op-title')).toHaveText('Validate BOM');
    await expect(lookupCards.nth(1).getByRole('button', { name: /open/i })).toBeVisible();

    // Remove: Delete BOM with destructive indicator
    const removeCards = removeGroup.locator('.rx-hub-op-card');
    await expect(removeCards).toHaveCount(1);
    await expect(removeCards.first().locator('.rx-hub-op-title')).toHaveText('Delete BOM');
    await expect(removeCards.first().locator('.rx-hub-destructive-badge')).toContainText('Destructive');
    await expect(removeCards.first().getByRole('button', { name: /open/i })).toBeVisible();
  });

  test('responsive layout: grid on desktop and single column on phone without horizontal scroll', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp) return;

    // Verify no horizontal scrollbar
    const hasHorizontalOverflow = await page.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth;
    });
    expect(hasHorizontalOverflow).toBe(false);

    const buildCards = page.locator('.rx-hub-group', { hasText: 'Build and change' }).locator('.rx-hub-op-card');
    const box0 = await buildCards.nth(0).boundingBox();
    const box1 = await buildCards.nth(1).boundingBox();

    if (vp.width >= 1025) {
      // Desktop: grid layout (cards in row sit side-by-side horizontally)
      expect(box0).not.toBeNull();
      expect(box1).not.toBeNull();
      expect(box1.x).toBeGreaterThan(box0.x);
      expect(Math.abs(box0.y - box1.y)).toBeLessThan(10);
    } else if (vp.width <= 640) {
      // Phone: single column (cards stack vertically)
      expect(box0).not.toBeNull();
      expect(box1).not.toBeNull();
      expect(box1.y).toBeGreaterThan(box0.y);
      expect(Math.abs(box0.x - box1.x)).toBeLessThan(10);
    }
  });
});
