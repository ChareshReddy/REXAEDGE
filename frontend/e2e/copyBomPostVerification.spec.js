import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

/**
 * Copy BOM: no read-back check after the copy (SAP often rejected that large read although the
 * copy had worked). The result is shown straight from the copy's own answer.
 */
test.describe('Copy BOM result without post-copy check', () => {
  test('shows success at once from the copy answer and never calls the verification', async ({ page }) => {
    await setupMocks(page, { authenticated: true });

    let verifyCalls = 0;
    await page.route('**/api/bom/verify-copy', (route) => {
      verifyCalls += 1;
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ success: false, message: 'CPIC RFC response is malformed' }) });
    });

    await page.goto('/products/bom/copy/single', { waitUntil: 'networkidle' });
    await page.locator('#sourceMaterial').fill('A1BH0214C');
    await page.locator('#sourcePlant').fill('1010');
    await page.locator('#targetMaterial').fill('A1BH0214C');
    await page.locator('#targetPlant').fill('1001');
    await page.getByRole('button', { name: /proceed/i }).first().click();
    await page.getByRole('button', { name: /confirm copy bom/i }).click();

    await expect(page.locator('.rx-copy-result-title')).toHaveText('BOM copied successfully', { timeout: 10000 });
    await expect(page.locator('.rx-copy-result-subtitle')).toContainText('A1BH0214C now has alternative');
    await expect(page.getByTestId('success-icon')).toBeVisible();
    await expect(page.getByText(/Checking it in SAP|couldn't check|Check again|CPIC/)).toHaveCount(0);

    await page.waitForTimeout(1000);
    expect(verifyCalls).toBe(0);

    // Copy another BOM still works
    await page.getByRole('button', { name: /copy another bom/i }).click();
    await expect(page.locator('#sourceMaterial')).toBeVisible();
  });
});
