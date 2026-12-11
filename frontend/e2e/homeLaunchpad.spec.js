import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

/**
 * Home is a module launchpad: it lists modules only (never module actions),
 * plus the user's own background jobs and recent activity.
 */
test.describe('Home module launchpad', () => {
  test.beforeEach(async ({ page }) => {
    await setupMocks(page, { authenticated: true, role: 'admin' });
    await page.goto('/home', { waitUntil: 'networkidle' });
    await page.waitForSelector('.rexa-home-page', { state: 'visible' });
  });

  test('shows greeting, server card, modules and coming soon without BOM operations', async ({ page }) => {
    await expect(page.locator('.rx-home-title')).toContainText('Welcome back, Admin');
    await expect(page.locator('.rx-home-server-card')).toContainText('Connected');

    // No old hero band or category chips
    await expect(page.locator('.rx-home-hero')).toHaveCount(0);
    await expect(page.locator('.rx-category-chips')).toHaveCount(0);

    // One available module, opened as a real button
    const moduleCards = page.locator('button.rx-home-module-card');
    await expect(moduleCards).toHaveCount(1);
    await expect(moduleCards.first()).toContainText('Bill of Materials');

    // Coming soon modules are listed and not clickable
    await expect(page.locator('.rx-home-soon-card')).toHaveCount(4);

    // Home never lists BOM operations
    for (const op of ['Create BOM', 'Copy BOM', 'Change BOM', 'Delete BOM']) {
      await expect(page.locator('.rexa-home-page')).not.toContainText(op);
    }

    // No horizontal overflow
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
  });

  test('shows the user\'s jobs and recent activity, and links to My activity', async ({ page }) => {
    const jobs = page.locator('.rx-home-panel-jobs');
    await expect(jobs).toContainText('Bulk copy · 120 BOMs');
    await expect(jobs).toContainText('Running');

    const activity = page.locator('.rx-home-panel-activity');
    await expect(activity.locator('tbody tr')).toHaveCount(3);
    await expect(activity).toContainText('FG-100245/1000');
    await expect(activity).toContainText('Failed');

    await activity.getByRole('button', { name: 'View all' }).click();
    await page.waitForURL('**/my-activity');
    await expect(page.locator('h1')).toContainText('My activity');
    await expect(page.locator('.rx-activity .rx-table-row')).toHaveCount(3);
  });

  test('BOM module page groups operations by intent with Single and Bulk buttons', async ({ page }) => {
    await (page.locator('button.rx-home-module-card, .rx-card-available, [aria-label*="Bill of Materials"]').first()).click();
    await page.waitForURL('**/products/bom');

    await expect(page.locator('.rx-hub-card-title', { hasText: 'Build and change' })).toBeVisible();
    await expect(page.locator('.rx-hub-card-title', { hasText: 'Look up' })).toBeVisible();
    await expect(page.locator('.rx-hub-card-title', { hasText: 'Remove' })).toBeVisible();
    await expect(page.locator('.rx-hub-op-card')).toHaveCount(6);

    await page.getByRole('button', { name: 'Copy Bulk BOM' }).click();
    await page.waitForURL('**/products/bom/copy/bulk');
  });
});
