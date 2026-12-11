import path from 'path';
import fs from 'fs';
import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

const shotsDir = path.resolve(process.cwd(), 'screenshots');

async function assertNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  expect(overflow).toBe(false);
}

test.describe('Create Single BOM: BOM Status & Item Category F4 Value Help', () => {
  test('F4 search icons, popups, selection, invalid value errors, row height & screenshots', async ({ page }, testInfo) => {
    const vpTag = testInfo.project.name === '390x844' ? 'phone' : (testInfo.project.name === '1024x768' ? 'tablet' : 'desktop');
    const saveShots = testInfo.project.name === '1366x768' || testInfo.project.name === '390x844';
    fs.mkdirSync(shotsDir, { recursive: true });

    await setupMocks(page, { authenticated: true });
    await page.route('**/api/bom/variant-capability**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, isFashion: false, canSaveVariants: false })
      })
    );

    const f4Calls = { statuses: 0, itemCats: 0 };
    await page.route('**/api/bom-statuses**', (route) => {
      f4Calls.statuses += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          fieldKey: 'bomStatus',
          codeTable: 'T415S',
          textTable: 'T415T',
          data: [
            { code: '01', description: 'Active', stlst: '01', sttxt: 'Active' },
            { code: '02', description: 'Inactive', stlst: '02', sttxt: 'Inactive' }
          ],
          count: 2
        })
      });
    });

    await page.route('**/api/bom-item-categories**', (route) => {
      f4Calls.itemCats += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          fieldKey: 'itemCategory',
          codeTable: 'T418',
          textTable: 'T418T',
          data: [
            { code: 'L', description: 'Stock item', postp: 'L', ptext: 'Stock item' },
            { code: 'N', description: 'Non-stock item', postp: 'N', ptext: 'Non-stock item' },
            { code: 'T', description: 'Text item', postp: 'T', ptext: 'Text item' }
          ],
          count: 3
        })
      });
    });

    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await expect(page.locator('#createBomStatus')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    // 1. Default values preserved and F4 search icon present on BOTH fields
    await expect(page.locator('#createBomStatus')).toHaveValue('01');
    const statusWrapper = page.locator('#createBomStatus').locator('..');
    await expect(statusWrapper.locator('button[aria-label="Search help"]')).toBeVisible();

    const firstRow = page.locator('.rx-components-table tbody tr').first();
    const itemCatInput = firstRow.getByLabel('Item Category 1', { exact: true });
    await expect(itemCatInput).toHaveValue('L');
    const itemCatWrapper = itemCatInput.locator('..');
    await expect(itemCatWrapper.locator('button[aria-label="Search help"]')).toBeVisible();

    // Verify Item Category F4 input matches existing table inputs so component row height does not grow
    const slocWrapper = firstRow.getByLabel('Storage location 1', { exact: true }).locator('..');
    const qtyInput = firstRow.getByLabel('Quantity 1', { exact: true });
    const itemCatBox = await itemCatWrapper.boundingBox();
    const slocBox = await slocWrapper.boundingBox();
    const qtyBox = await qtyInput.boundingBox();
    const rowBox = await firstRow.boundingBox();
    expect(Math.abs(itemCatBox.height - slocBox.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(itemCatBox.height - qtyBox.height)).toBeLessThanOrEqual(2);
    expect(rowBox.height).toBeLessThanOrEqual(testInfo.project.name === '1366x768' ? 50 : 64);

    // Capture AFTER screenshots at desktop and phone widths
    if (saveShots) {
      const headerSection = page.locator('.rx-card').nth(0);
      await headerSection.scrollIntoViewIfNeeded();
      await headerSection.screenshot({ path: path.join(shotsDir, `after-create-bom-header-${vpTag}.png`) });

      if (vpTag === 'phone') {
        await firstRow.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
        await page.locator('.rx-components-table-container').evaluate((el) => { el.scrollLeft = 180; });
        const box = await firstRow.boundingBox();
        await page.screenshot({
          path: path.join(shotsDir, `after-create-bom-row-${vpTag}.png`),
          clip: { x: Math.max(0, box.x), y: Math.max(0, box.y), width: Math.min(390, box.width), height: box.height }
        });
      } else {
        await firstRow.screenshot({ path: path.join(shotsDir, `after-create-bom-row-${vpTag}.png`) });
      }
    }

    // 2. Open BOM Status F4 popup, filter, verify backdrop doesn't close, select row via Select button
    await statusWrapper.locator('button[aria-label="Search help"]').click();
    const statusDialog = page.getByRole('dialog', { name: /BOM Status/i });
    await expect(statusDialog).toBeVisible();
    await expect(statusDialog).toContainText('01');
    await expect(statusDialog).toContainText('Active');
    await expect(statusDialog).toContainText('02');
    await expect(statusDialog).toContainText('Inactive');

    // Clicking outside does NOT close F4 popup
    await page.mouse.click(4, 4);
    await expect(statusDialog).toBeVisible();

    // Filter search box works
    await statusDialog.locator('input[placeholder*="Filter"]').fill('Inact');
    await expect(statusDialog).toContainText('BOM Status 1 Entries');
    await statusDialog.getByRole('button', { name: 'Select', exact: true }).click();
    await expect(statusDialog).toBeHidden();
    await expect(page.locator('#createBomStatus')).toHaveValue('02');

    // 3. Open Item Category F4 popup, verify L = Stock item, select N by double-click
    await itemCatWrapper.locator('button[aria-label="Search help"]').click();
    const catDialog = page.getByRole('dialog', { name: /Item Category/i });
    await expect(catDialog).toBeVisible();
    await expect(catDialog).toContainText('L');
    await expect(catDialog).toContainText('Stock item');
    await expect(catDialog).toContainText('Non-stock item');
    await assertNoHorizontalOverflow(page);

    await catDialog.locator('tbody tr', { hasText: 'Non-stock item' }).dblclick();
    await expect(catDialog).toBeHidden();
    await expect(itemCatInput).toHaveValue('N');

    // 4. Typing unknown BOM Status or Item Category shows field validation error before creation
    await page.locator('#createBomStatus').fill('99');
    await page.locator('#createBomStatus').blur();
    const statusFieldWrapper = page.locator('.rx-field-wrapper', { hasText: 'BOM Status' }).first();
    await expect(statusFieldWrapper.locator('.rx-field-error')).toContainText('BOM status not valid');

    await itemCatInput.fill('Z');
    await itemCatInput.blur();
    await expect(firstRow.locator('[role="alert"]')).toContainText('Item category not valid');

    // Fix required header/component fields except unknown status/category, click Validate Master Data -> blocked
    await page.locator('#createBomMaterial').fill('A1BH0214C');
    await page.locator('#createBomPlant').fill('1010');
    await firstRow.getByLabel('Component 1', { exact: true }).fill('C3DH0416E');
    await firstRow.getByLabel('Quantity 1', { exact: true }).fill('1');
    await firstRow.getByLabel('Storage location 1', { exact: true }).fill('0001');
    await page.getByRole('button', { name: 'Validate Master Data' }).click();
    await expect(page.getByRole('button', { name: 'Preview & Create BOM' })).toBeDisabled();
    await assertNoHorizontalOverflow(page);

    // Fix to valid codes and validate cleanly
    await page.locator('#createBomStatus').fill('01');
    await itemCatInput.fill('L');
    await page.getByRole('button', { name: 'Validate Master Data' }).click();
    await expect(page.getByRole('button', { name: 'Preview & Create BOM' })).toBeEnabled({ timeout: 8000 });
    expect(f4Calls.statuses).toBeGreaterThanOrEqual(1);
    expect(f4Calls.itemCats).toBeGreaterThanOrEqual(1);
  });
});
