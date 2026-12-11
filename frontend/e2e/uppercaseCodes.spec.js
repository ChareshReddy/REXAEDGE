import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

/** SAP keys are capitals: typing small letters must store capitals (e.g. plant "rfst" -> "RFST"). */
test('material, plant, usage and component fields convert to capitals while typing', async ({ page }) => {
  await setupMocks(page, { authenticated: true });

  await page.goto('/products/bom/copy/single', { waitUntil: 'networkidle' });
  await page.locator('#sourceMaterial').pressSequentially('a1psb001c');
  await page.locator('#sourcePlant').pressSequentially('rfst');
  await expect(page.locator('#sourceMaterial')).toHaveValue('A1PSB001C');
  await expect(page.locator('#sourcePlant')).toHaveValue('RFST');

  await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
  await page.locator('#createBomPlant').pressSequentially('rfdc');
  await expect(page.locator('#createBomPlant')).toHaveValue('RFDC');
  const compInput = page.locator('table.sap-table tbody tr').first().locator('.rx-value-help-container input').first();
  await compInput.pressSequentially('c3dh0416e');
  await expect(compInput).toHaveValue('C3DH0416E');

  await page.goto('/products/bom/validate', { waitUntil: 'networkidle' });
  await page.locator('#valMaterial').fill('a1bh0214c');
  await expect(page.locator('#valMaterial')).toHaveValue('A1BH0214C');
});
