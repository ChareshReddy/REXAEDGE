import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

/** An expired session must never show "invalid JWT..." or "status code 401": sign out with a clear message. */
test('expired session signs the user out with a plain message', async ({ page }) => {
  await setupMocks(page, { authenticated: true });
  await page.goto('/products/bom/display', { waitUntil: 'networkidle' });

  // From now on the server says the session is no longer valid (old raw backend text on purpose).
  // Registered after the mocks so it wins.
  await setupMocks(page, { authenticated: false });
  await page.route('**/api/bom/read', (r) => r.fulfill({
    status: 401, contentType: 'application/json',
    body: JSON.stringify({ error: 'invalid JWT: unable to parse or verify signature, token has invalid claims: token is expired' })
  }));

  await page.fill('#expMaterial, input[name="material"]', 'A1BH0214C');
  await page.fill('#expPlant, input[name="plant"]', '1012');
  await page.locator('form button[type="submit"]').first().click();

  await expect(page.getByText('Your session has expired. Please sign in again.').first()).toBeVisible({ timeout: 10000 });
  await expect(page).toHaveURL(/signin|login/i);
  await expect(page.getByText(/invalid JWT|status code 401/i)).toHaveCount(0);
});
