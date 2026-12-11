import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const screenshotsDir = path.resolve(__dirname, '../screenshots');
const artifactDir = 'C:/Users/chare/.gemini/antigravity/brain/be5149e3-9969-4fa6-98bc-4f92e40fe8a8';

if (!fs.existsSync(screenshotsDir)) {
  fs.mkdirSync(screenshotsDir, { recursive: true });
}

function saveDualScreenshot(buffer, filename) {
  fs.writeFileSync(path.join(screenshotsDir, filename), buffer);
  if (fs.existsSync(artifactDir)) {
    fs.writeFileSync(path.join(artifactDir, filename), buffer);
  }
}

const UNORDERED_CHANGE_COMPONENTS = [
  { item: '0150', itemNode: '00000001', component: '11021735', description: 'Sole Compound', quantity: 1, unit: 'KG', itemCategory: 'L', storageLocation: '0001', itemText: 'A' },
  { item: '0160', itemNode: '00000002', component: '11021733', description: 'Upper Shell', quantity: 2, unit: 'KG', itemCategory: 'L', storageLocation: '0001', itemText: 'B' },
  { item: '0200', itemNode: '00000003', component: '11021734', description: 'Adhesive', quantity: 3, unit: 'KG', itemCategory: 'L', storageLocation: '0001', itemText: 'C' },
  { item: '0250', itemNode: '00000004', component: '11021736', description: 'Insole Insert', quantity: 4, unit: 'ST', itemCategory: 'L', storageLocation: '0001', itemText: 'D' },
  { item: '0020', itemNode: '00000005', component: '11021739', description: 'Base Plate', quantity: 5, unit: 'EA', itemCategory: 'L', storageLocation: '0001', itemText: 'E' }
];

test.describe('BOM Component Order & New Item Numbering', () => {
  test('Change BOM loads sorted (0020..0250), appends new row 0260, does not re-increment on failed save, and places 0260 in order after save', async ({ page }) => {
    const vp = page.viewportSize();
    const isDesktop = vp && vp.width === 1366;
    const isPhone = vp && vp.width === 390;

    await setupMocks(page, { authenticated: true });

    let savedBomComponents = [...UNORDERED_CHANGE_COMPONENTS];
    let failFirstSave = true;

    await page.route('**/api/bom/alternatives*', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          bomExists: true,
          alternatives: [{ alternative: '01', bomStatus: '01', baseQty: '100', baseUnit: 'PAA' }]
        })
      });
    });

    await page.route('**/api/bom/read*', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          bomExists: true,
          material: 'A1BH0214C',
          plant: '1010',
          bomUsage: '1',
          alternativeBom: '01',
          baseQty: '100',
          baseUnit: 'PAA',
          bomStatus: '01',
          header: { bomNumber: '00785396', alternative: '01', baseQty: '100', baseUnit: 'PAA', bomStatus: '01' },
          components: savedBomComponents
        })
      });
    });

    await page.route('**/api/bom/change*', async (route) => {
      if (failFirstSave) {
        failFirstSave = false;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            code: 'RFC_MOCK_ERROR',
            message: 'Simulated save failure for item number preservation check'
          })
        });
      }
      const post = route.request().postDataJSON() || {};
      const additions = (post.items || []).filter((i) => i.changeType === 'ADD');
      for (const a of additions) {
        savedBomComponents.push({
          item: a.item || '0260',
          itemNode: '00000009',
          component: a.component,
          description: 'Added Component',
          quantity: a.quantity,
          unit: a.unit || 'EA',
          itemCategory: 'L',
          storageLocation: a.storageLocation || '0001',
          itemText: a.itemText || ''
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          verified: true,
          code: 'OK',
          material: 'A1BH0214C',
          plant: '1010',
          bomUsage: '1',
          alternativeBom: '01',
          summary: { headerChanged: false, itemsModified: 0, itemsAdded: additions.length, itemsDeleted: 0, totalComponentsAfter: savedBomComponents.length },
          components: savedBomComponents,
          message: 'BOM changed and verified successfully'
        })
      });
    });

    await page.goto('/products/bom/change', { waitUntil: 'networkidle' });
    await page.locator('#chgMaterial').fill('A1BH0214C');
    await page.locator('#chgPlant').fill('1010');
    await page.locator('#chgAlt').fill('01');
    await page.locator('#btn-load-bom').click();

    const rows = page.locator('tr[data-component-row]');
    await expect(rows).toHaveCount(5);

    const loadedOrder = await rows.evaluateAll((els) =>
      els.map((tr) => tr.querySelector('td')?.textContent?.trim())
    );
    expect(loadedOrder).toEqual(['0020', '0150', '0160', '0200', '0250']);

    // Click Add Component -> appends 0260 at the end
    await page.getByRole('button', { name: /Add Component/i }).click();
    await expect(rows).toHaveCount(6);

    const withNewRowOrder = await rows.evaluateAll((els) =>
      els.map((tr) => tr.querySelector('td')?.textContent?.trim())
    );
    expect(withNewRowOrder).toEqual(['0020', '0150', '0160', '0200', '0250', '0260']);

    if (isDesktop) {
      const tableWrap = rows.first().locator('xpath=ancestor::div[1]');
      await tableWrap.scrollIntoViewIfNeeded().catch(() => {});
      saveDualScreenshot(await page.screenshot({ fullPage: false }), 'after-change-bom-new-row-desktop.png');
    } else if (isPhone) {
      await rows.last().scrollIntoViewIfNeeded().catch(() => {});
      saveDualScreenshot(await page.screenshot({ fullPage: false }), 'after-change-bom-new-row-phone.png');
    }

    // Only run full save retry/reload assertions on desktop to avoid redundant runs
    if (!isDesktop) return;

    // Add a second new row -> consecutive 0270; then fill only first new row & remove second, OR fill both
    await page.getByRole('button', { name: /Add Component/i }).click();
    await expect(rows).toHaveCount(7);
    expect(
      await rows.evaluateAll((els) => els.map((tr) => tr.querySelector('td')?.textContent?.trim()))
    ).toEqual(['0020', '0150', '0160', '0200', '0250', '0260', '0270']);

    // Fill both new rows and open Review popup
    await page.locator('tr[data-component-row]').nth(5).locator('input').first().fill('11021799');
    await page.locator('tr[data-component-row]').nth(6).locator('input').first().fill('11021798');
    await page.locator('#btn-review-changes').click();
    await expect(page.locator('#btn-confirm-save-bom')).toBeVisible();

    // First save fails -> item numbers must stay 0260 and 0270 (no re-increment)
    await page.locator('#btn-confirm-save-bom').click();
    await expect(page.locator('#btn-confirm-save-bom')).not.toBeVisible();
    expect(
      await rows.evaluateAll((els) => els.map((tr) => tr.querySelector('td')?.textContent?.trim()))
    ).toEqual(['0020', '0150', '0160', '0200', '0250', '0260', '0270']);

    // Second save succeeds -> result table shows sorted order including 0260, 0270
    await page.locator('#btn-review-changes').click();
    await page.locator('#btn-confirm-save-bom').click();
    await expect(page.getByText('Verified BOM Components')).toBeVisible();
    const verifiedItems = await page.locator('table.sap-table tbody tr td:first-child').evaluateAll((tds) =>
      tds.map((td) => td.textContent?.trim())
    );
    expect(verifiedItems).toEqual(['0020', '0150', '0160', '0200', '0250', '0260', '0270']);
  });

  test('Change BOM shows error and blocks Add Component when item number exceeds 9999', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp || vp.width !== 1366) return;

    await setupMocks(page, { authenticated: true });

    await page.route('**/api/bom/read*', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          bomExists: true,
          material: 'A1BH0214C',
          plant: '1010',
          bomUsage: '1',
          alternativeBom: '01',
          baseQty: '100',
          baseUnit: 'PAA',
          components: [
            { item: '9995', itemNode: '00000001', component: '11021735', description: 'High POSNR', quantity: 1, unit: 'EA', itemCategory: 'L' }
          ]
        })
      });
    });

    await page.goto('/products/bom/change', { waitUntil: 'networkidle' });
    await page.locator('#chgMaterial').fill('A1BH0214C');
    await page.locator('#chgPlant').fill('1010');
    await page.locator('#chgAlt').fill('01');
    await page.locator('#btn-load-bom').click();

    await expect(page.locator('tr[data-component-row]')).toHaveCount(1);
    await page.getByRole('button', { name: /Add Component/i }).click();
    await expect(page.locator('tr[data-component-row]')).toHaveCount(1);
    await expect(page.getByText(/exceeds SAP maximum of 9999/i)).toBeVisible();
  });

  test('Display BOM sorts unordered SAP components numerically in single-level and multi-level views', async ({ page }) => {
    const vp = page.viewportSize();
    const isDesktop = vp && vp.width === 1366;
    const isPhone = vp && vp.width === 390;

    await setupMocks(page, { authenticated: true });

    await page.route('**/api/bom/read*', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          bomExists: true,
          material: 'A1BH0214C',
          plant: '1010',
          bomUsage: '1',
          alternativeBom: '01',
          header: { bomNumber: '00785396', alternative: '01', availableAlternatives: ['01'], baseQty: '100', baseUnit: 'PAA' },
          components: [
            { itemNo: '0150', item: '0150', itemNode: '00000001', component: '11021735', description: 'Comp 150', quantity: '1', unit: 'KG', itemCategory: 'L', validFrom: '01.01.2026' },
            { itemNo: '0160', item: '0160', itemNode: '00000002', component: '11021733', description: 'Comp 160', quantity: '2', unit: 'KG', itemCategory: 'L', validFrom: '01.01.2026' },
            { itemNo: '0200', item: '0200', itemNode: '00000003', component: '11021734', description: 'Comp 200', quantity: '3', unit: 'KG', itemCategory: 'L', validFrom: '01.01.2026' },
            { itemNo: '0250', item: '0250', itemNode: '00000004', component: '11021736', description: 'Comp 250', quantity: '4', unit: 'ST', itemCategory: 'L', hasSubBom: true, validFrom: '01.01.2026' },
            { itemNo: '0020', item: '0020', itemNode: '00000005', component: '11021739', description: 'Comp 020', quantity: '5', unit: 'EA', itemCategory: 'L', validFrom: '01.01.2026' }
          ]
        })
      });
    });

    await page.route('**/api/bom/hierarchy*', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          bomExists: true,
          material: 'A1BH0214C',
          plant: '1010',
          bomUsage: '1',
          alternativeBom: '01',
          header: { bomNumber: '00785396', alternative: '01', availableAlternatives: ['01'], baseQty: '100', baseUnit: 'PAA' },
          components: [
            { level: 1, itemNo: '0040', component: '11021736', description: 'Sub-Assembly', quantity: '1', unit: 'ST', hasSubBom: true, validFrom: '01.01.2026' },
            { level: 2, itemNo: '0020', component: '11022154', description: 'Child 20', quantity: '0.1', unit: 'L', validFrom: '01.01.2026' },
            { level: 2, itemNo: '0010', component: '11022139', description: 'Child 10', quantity: '0.01', unit: 'KG', validFrom: '01.01.2026' },
            { level: 1, itemNo: '0010', component: '11021735', description: 'Leaf 10', quantity: '0.5', unit: 'KG', validFrom: '01.01.2026' }
          ]
        })
      });
    });

    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('A1BH0214C');
    await page.locator('#expPlant').fill('1010');
    await page.getByRole('main').getByRole('button', { name: /Display BOM/i }).click();

    const itemCells = page.locator('.rx-explorer-table tbody tr td.rx-col-sticky-item');
    await expect(itemCells).toHaveCount(5);
    expect(
      await itemCells.evaluateAll((els) => els.map((el) => el.textContent?.trim()))
    ).toEqual(['0020', '0150', '0160', '0200', '0250']);

    if (isDesktop) {
      saveDualScreenshot(await page.screenshot({ fullPage: false }), 'after-display-bom-desktop.png');
    } else if (isPhone) {
      await itemCells.first().scrollIntoViewIfNeeded().catch(() => {});
      saveDualScreenshot(await page.screenshot({ fullPage: false }), 'after-display-bom-phone.png');
    }

    if (!isDesktop) return;

    // Multi-level keeps parent->child tree order with siblings sorted by POSNR
    await page.getByRole('tab', { name: /Multi-level/i }).click();
    await expect(itemCells).toHaveCount(4);
    expect(
      await itemCells.evaluateAll((els) => els.map((el) => el.textContent?.trim()))
    ).toEqual(['0010', '0040', '0010', '0020']);
  });

  test('Create Single BOM increments item numbers (0010 -> 0020 -> 0030) and preserves existing numbers when deleting middle row', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp || vp.width !== 1366) return;

    await setupMocks(page, { authenticated: true });
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });

    const getRowItemNumbers = () =>
      page.locator('table tbody tr td:first-child span').evaluateAll((els) => els.map((e) => e.textContent?.trim()));

    expect(await getRowItemNumbers()).toEqual(['0010']);
    await page.getByRole('button', { name: /Add Component/i }).click();
    await page.getByRole('button', { name: /Add Component/i }).click();
    expect(await getRowItemNumbers()).toEqual(['0010', '0020', '0030']);

    // Delete middle row (0020): 0030 stays 0030, next added row gets 0040
    await page.getByLabel('Delete component 2', { exact: true }).click();
    expect(await getRowItemNumbers()).toEqual(['0010', '0030']);
    await page.getByRole('button', { name: /Add Component/i }).click();
    expect(await getRowItemNumbers()).toEqual(['0010', '0030', '0040']);
  });
});
