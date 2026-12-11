import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

/**
 * Clicking Validate must always react, even when SAP does not answer the material/plant lookups
 * (they used to block silently, and a stuck lookup kept the button dead until a page reload).
 */
async function hangLookups(page) {
  // Material and plant lookups never answer
  await page.route(/\/api\/materials\/[^/?]+(\?.*)?$/, () => {});
  await page.route(/\/api\/plants(\?.*)?$/, () => {});
}

test.describe('Validate never looks dead', () => {
  test.setTimeout(60000);

  test('Validate BOM page: shows progress at once and finishes even if lookups hang', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    await hangLookups(page);
    await page.goto('/products/bom/validate', { waitUntil: 'domcontentloaded' });
    await page.locator('#valMaterial').fill('A1BH0214C');
    await page.locator('#valPlant').fill('1010');
    await page.getByRole('button', { name: /validate in sap/i }).click();

    // Immediate feedback
    await expect(page.getByText('Validating in SAP...')).toBeVisible({ timeout: 1500 });
    // The hung lookups give up and the SAP validation still runs to a result
    await expect(page.getByText('Validating in SAP...')).toBeHidden({ timeout: 20000 });
    await expect(page.getByRole('button', { name: /validate in sap/i })).toBeEnabled();
  });

  test('Validate BOM page: a wrong alternative shows an error on the page with the real alternatives', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    await page.route('**/api/bom/validate-source', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ success: false, errorCode: 'ALTERNATIVE_NOT_FOUND', message: 'Alternative 60 does not exist for this BOM. Available alternatives: 01, 02.', availableAlternatives: ['01', '02'] })
    }));
    await page.goto('/products/bom/validate', { waitUntil: 'networkidle' });
    await page.locator('#valMaterial').fill('A1BH0214C');
    await page.locator('#valPlant').fill('1001');
    await page.locator('#valAlternativeBom, input[name="alternativeBom"]').first().fill('60');
    await page.getByRole('button', { name: /validate in sap/i }).click();

    const error = page.getByTestId('validate-error');
    await expect(error).toBeVisible({ timeout: 20000 });
    await expect(error).toContainText('This alternative does not exist');
    // Clicking an existing alternative fills it in
    await error.getByRole('button', { name: '02' }).click();
    await expect(page.locator('#valAlternativeBom, input[name="alternativeBom"]').first()).toHaveValue('02');
  });

  test('Copy BOM Validate button: shows progress at once and finishes even if lookups hang', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    await hangLookups(page);
    await page.goto('/products/bom/copy/single', { waitUntil: 'domcontentloaded' });
    await page.locator('#sourceMaterial').fill('A1BH0214C');
    await page.locator('#sourcePlant').fill('1010');
    await page.locator('#validateSourceBomBtn').click();

    await expect(page.getByText('Validating BOM in SAP...')).toBeVisible({ timeout: 1500 });
    await expect(page.getByText('Validating BOM in SAP...')).toBeHidden({ timeout: 20000 });
    await expect(page.locator('#validateSourceBomBtn')).toBeEnabled();
  });
});
