import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

/**
 * Leaving a running Copy BOM must not lose it: a tray at the bottom-right shows it is running /
 * finished, and "Open" brings the user back to the same run (its result, not a blank form).
 */
test.describe('Running operations survive navigation', () => {
  // Uses the desktop sidebar; on phones the sidebar is a hidden menu (layout covered by mobileLayout.spec)
  test.beforeEach(async ({}, info) => {
    test.skip(['390x844', '360x740'].includes(info.project.name), 'Desktop sidebar navigation');
  });

  test('Copy BOM: tray while away, Open returns to the result', async ({ page }) => {
    await setupMocks(page, { authenticated: true });

    let releaseCopy;
    const copyHeld = new Promise((resolve) => { releaseCopy = resolve; });
    await page.route('**/api/bom/copy', async (route) => {
      await copyHeld;
      await route.fallback();
    });

    await page.goto('/products/bom/copy/single', { waitUntil: 'networkidle' });
    await page.locator('#sourceMaterial').fill('A1BH0214C');
    await page.locator('#sourcePlant').fill('1010');
    await page.locator('#targetMaterial').fill('A1BH0214C');
    await page.locator('#targetPlant').fill('1001');
    await page.getByRole('button', { name: /proceed/i }).first().click();
    await page.getByRole('button', { name: /confirm copy bom/i }).click();

    // Leave while the copy runs
    await page.locator('.rx-sidebar').getByText('Home', { exact: true }).first().click();
    await expect(page).toHaveURL(/\/home$/);
    const tray = page.getByTestId('operation-tray');
    await expect(tray).toContainText('Copy BOM is running');

    // It finishes while the user is away
    releaseCopy();
    await expect(tray).toContainText('Copy BOM has finished', { timeout: 10000 });
    await expect(page.getByText('Open it from the menu')).toHaveCount(0);

    // Open -> back on the same run with its result; tray gone
    await tray.getByRole('button', { name: /copy bom has finished/i }).click();
    await expect(page).toHaveURL(/copy\/single/);
    await expect(page.locator('.rx-copy-result')).toBeVisible();
    await expect(page.locator('.rx-copy-result-title')).toContainText('BOM copied');
    await expect(tray).toHaveCount(0);

    await page.getByRole('button', { name: /copy another bom/i }).click();
    await expect(page.locator('#sourceMaterial')).toBeVisible();
  });

  test('No tray or notice when you just open and leave a page', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    for (const url of ['/products/bom/create/single', '/products/bom/copy/single', '/products/bom/change/single', '/products/bom/delete']) {
      await page.goto(url, { waitUntil: 'networkidle' });
      await page.locator('.rx-sidebar').getByText('Home', { exact: true }).first().click();
      await expect(page).toHaveURL(/\/home$/);
      await expect(page.getByTestId('operation-tray')).toHaveCount(0);
      await expect(page.getByText(/has finished/)).toHaveCount(0);
    }
  });
});
