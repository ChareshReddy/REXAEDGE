import path from 'path';
import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

const screenshotsDir = path.resolve(process.cwd(), 'screenshots');

const colours = ['BLBL', 'RDRD', 'TBTB'];
const sizes = ['0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'];
const headerVariants = colours.flatMap((c) =>
  sizes.map((s) => ({
    key: `H-A1BH0214C-${c}-${s}`,
    material: `A1BH0214C-${c}-${s}`,
    values: [c, s]
  }))
);

const compVariantsC1HL = [
  { key: 'C-C1HL0003C-BLBL0001', material: 'C1HL0003C-BLBL0001', values: ['BLBL', '0001'] },
  { key: 'C-C1HL0003C-BLBL0002', material: 'C1HL0003C-BLBL0002', values: ['BLBL', '0002'] }
];

async function assertNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  expect(overflow).toBe(false);
}

async function setupCreateVariantRoutes(page, { serverSupported = true, hasHeaderVariants = true } = {}) {
  await setupMocks(page, { authenticated: true });

  await page.route('**/api/materials/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/api/materials/search')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: [
            { matnr: 'A1BH0214C', maktx: 'Fashion Generic Header', meins: 'PAA' },
            { matnr: '11031877', maktx: 'Plain Adhesive Component', meins: 'KG' },
            { matnr: 'C1HL0003C', maktx: 'Generic Sole Component', meins: 'PC' },
            { matnr: 'PLAINHDR', maktx: 'Plain Header Material', meins: 'EA' }
          ]
        })
      });
    }
    const upper = url.toUpperCase();
    const detailMap = {
      A1BH0214C: { matnr: 'A1BH0214C', maktx: 'Fashion Generic Header', meins: 'PAA' },
      '11031877': { matnr: '11031877', maktx: 'Plain Adhesive Component', meins: 'KG' },
      C1HL0003C: { matnr: 'C1HL0003C', maktx: 'Generic Sole Component', meins: 'PC' },
      PLAINHDR: { matnr: 'PLAINHDR', maktx: 'Plain Header Material', meins: 'EA' }
    };
    const matchKey = Object.keys(detailMap).find((k) => upper.includes(k));
    if (matchKey) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: detailMap[matchKey] })
      });
    }
    return route.fallback();
  });

  await page.route('**/api/bom/variant-capability**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        isFashion: serverSupported,
        readFunction: { name: 'ZRFC_BOM_VARIANT_QTY', exists: serverSupported, remoteEnabled: serverSupported },
        saveFunction: { name: 'ZRFC_BOM_VARIANT_QTY_SAVE', exists: serverSupported, remoteEnabled: serverSupported },
        canSaveVariants: serverSupported,
        canCopyVariants: serverSupported
      })
    })
  );

  await page.route('**/api/bom/variants/header-check', async (route) => {
    let body = {};
    try { body = route.request().postDataJSON() || {}; } catch { /* ignore */ }
    const mat = String(body.material || '').trim().toUpperCase();
    const matHasVars = serverSupported && hasHeaderVariants && mat !== 'PLAINHDR';
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        isFashion: serverSupported,
        supported: serverSupported,
        hasVariants: matHasVars,
        variantCount: matHasVars ? headerVariants.length : 0,
        headerDescription: matHasVars ? 'Fashion Generic Header' : 'Plain Header Material'
      })
    });
  });

  await page.route('**/api/bom/variants/matrix', async (route) => {
    let body = {};
    try { body = route.request().postDataJSON() || {}; } catch { /* ignore */ }
    const comp = String(body.component || '').trim().toUpperCase();
    const isPlain = comp === '11031877';
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        isFashion: true,
        canSave: true,
        characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
        headerVariants,
        componentVariants: isPlain
          ? [{ key: 'C-11031877', material: '11031877', values: [] }]
          : compVariantsC1HL,
        cells: {},
        cellUnits: {},
        defaultQuantity: String(body.quantity || ''),
        defaultUnit: isPlain ? 'KG' : 'PC',
        unit: isPlain ? 'KG' : 'PC',
        isPlainComponent: isPlain,
        componentHasVariants: !isPlain,
        hasStoredRows: false,
        componentDescription: isPlain ? 'Plain Adhesive Component' : 'Generic Sole Component',
        headerDescription: 'Fashion Generic Header',
        messages: []
      })
    });
  });

  await page.route('**/api/boms/preflight', async (route) => {
    let body = {};
    try { body = route.request().postDataJSON() || {}; } catch { /* ignore */ }
    const bom = body.bom || {};
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        boms: [
          {
            ...bom,
            status: 'Ready',
            baseUnit: 'PAA',
            warnings: [],
            errors: []
          }
        ]
      })
    });
  });
}

test.describe('Create Single BOM: Variant data (Deviation Quantity)', () => {
  test('column hidden without server support or when header has no variants', async ({ page }) => {
    // 1. Non-Fashion server -> column stays hidden even for generic material
    await setupCreateVariantRoutes(page, { serverSupported: false, hasHeaderVariants: false });
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await page.locator('#createBomMaterial').fill('A1BH0214C');
    await page.locator('#createBomMaterial').blur();
    await page.waitForTimeout(350);
    await expect(page.locator('.rx-components-table thead th', { hasText: 'Variant data' })).toHaveCount(0);

    // 2. Fashion server + plain header material -> column stays hidden
    await setupCreateVariantRoutes(page, { serverSupported: true, hasHeaderVariants: true });
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await page.locator('#createBomMaterial').fill('PLAINHDR');
    await page.locator('#createBomMaterial').blur();
    await page.waitForTimeout(350);
    await expect(page.locator('.rx-components-table thead th', { hasText: 'Variant data' })).toHaveCount(0);

    // 3. Switch to generic header A1BH0214C -> Variant data column appears before Action; icon disabled until comp + qty
    await page.locator('#createBomMaterial').fill('A1BH0214C');
    await page.locator('#createBomMaterial').blur();
    await expect(page.locator('.rx-components-table thead th', { hasText: 'Variant data' })).toBeVisible();
    const headers = await page.locator('.rx-components-table thead th').allTextContents();
    const vIdx = headers.findIndex((h) => h.trim() === 'Variant data');
    expect(vIdx).toBeGreaterThan(-1);
    expect(headers[vIdx + 1].trim()).toBe('Action');

    const variantBtn = page.locator('.rx-components-table .rx-variant-btn').first();
    await expect(variantBtn).toBeDisabled();

    await page.getByLabel('Component 1', { exact: true }).fill('11031877');
    await expect(variantBtn).toBeEnabled();
    await page.getByLabel('Quantity 1', { exact: true }).fill('');
    await expect(variantBtn).toBeDisabled();
    await page.getByLabel('Quantity 1', { exact: true }).fill('0.018');
    await expect(variantBtn).toBeEnabled();
  });

  test('form column, Deviation Quantity screen, edit lifecycle, review popup, result screen & screenshots', async ({ page }, testInfo) => {
    const vpTag = testInfo.project.name.includes('390') ? 'phone' : 'desktop';
    const captureTag = testInfo.project.name === '1366x768' || testInfo.project.name === '390x844';
    let capturedCreatePayload = null;

    await setupCreateVariantRoutes(page, { serverSupported: true, hasHeaderVariants: true });
    await page.route('**/api/bom/create-single', async (route) => {
      capturedCreatePayload = route.request().postDataJSON();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          verified: true,
          status: 'SUCCESS',
          bomNumber: '00004120',
          alternativeBom: '01',
          material: 'A1BH0214C',
          plant: '1010',
          variantResult: {
            supported: true,
            status: 'partial',
            savedItems: [
              { item: '0010', component: '11031877', count: 1 }
            ],
            failedItems: [
              {
                item: '0020',
                component: 'C1HL0003C',
                variantCode: 'C1HL0003C-BLBL0001',
                reason: 'BOM or Component/Item not found in MAST/STAS/STPO [Variant: C1HL0003C-BLBL0001]'
              }
            ],
            skippedItems: [],
            totalRowsSaved: 1,
            warning: {
              code: 'VARIANT_SAVE_PARTIAL',
              message: 'Variant data partially saved: 1 item(s) saved, 1 item(s) failed.'
            }
          },
          variantWarning: {
            code: 'VARIANT_SAVE_PARTIAL',
            message: 'Variant data partially saved: 1 item(s) saved, 1 item(s) failed.'
          }
        })
      });
    });

    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await page.locator('#createBomMaterial').fill('A1BH0214C');
    await page.locator('#createBomMaterial').blur();
    await page.locator('#createBomPlant').fill('1010');
    await page.locator('#createBomPlant').blur();

    await expect(page.locator('.rx-components-table thead th', { hasText: 'Variant data' })).toBeVisible();

    // Row 1: plain component 11031877
    await page.getByLabel('Component 1', { exact: true }).fill('11031877');
    await page.getByLabel('Component 1', { exact: true }).blur();
    await page.getByLabel('Quantity 1', { exact: true }).fill('0.018');
    await page.getByLabel('Storage location 1', { exact: true }).fill('0001');

    // Add Row 2: component with its own variants C1HL0003C
    await page.locator('.rx-btn-add-component').click();
    await page.getByLabel('Component 2', { exact: true }).fill('C1HL0003C');
    await page.getByLabel('Component 2', { exact: true }).blur();
    await page.getByLabel('Quantity 2', { exact: true }).fill('1');
    await page.getByLabel('Storage location 2', { exact: true }).fill('0001');

    // Add temporary Row 3 to verify clearing edits on component change & deleting on row remove
    await page.locator('.rx-btn-add-component').click();
    await page.getByLabel('Component 3', { exact: true }).fill('C1HL0003C');
    await page.getByLabel('Quantity 3', { exact: true }).fill('1');
    await page.locator('.rx-components-table .rx-variant-btn').nth(2).click();
    await expect(page.getByTestId('variant-deviation-screen')).toBeVisible();
    await page.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell').first().fill('4');
    await page.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell').first().blur();
    await page.getByTestId('variant-deviation-screen').locator('.rx-dev-footer-actions').getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('[data-testid^="variant-edit-count-"]')).toHaveCount(1);

    // Changing component on Row 3 clears its variant edits without prompting
    await page.getByLabel('Component 3', { exact: true }).fill('11031877');
    await expect(page.locator('[data-testid^="variant-edit-count-"]')).toHaveCount(0);
    await page.getByLabel('Delete component 3', { exact: true }).click();

    // Open Row 1 (plain component 11031877) and edit one cell
    await page.locator('.rx-components-table .rx-variant-btn').nth(0).click();
    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();
    await expect(screen.locator('.rx-dev-grid tbody tr')).toHaveCount(1);
    const plainCell0 = screen.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell').nth(0);
    await expect(plainCell0).toHaveValue('0.018');
    await plainCell0.fill('0.025');
    await plainCell0.blur();
    await expect(screen.locator('td.rx-dev-cell-changed')).toHaveCount(1);
    await screen.locator('.rx-dev-footer-actions').getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('[data-testid^="variant-edit-count-"]').first()).toHaveText('1');

    // Changing ONLY quantity on Row 1 keeps edits and defaults follow new quantity
    await page.getByLabel('Quantity 1', { exact: true }).fill('0.02');
    await page.locator('.rx-components-table .rx-variant-btn').nth(0).click();
    await expect(page.getByTestId('variant-deviation-screen')).toBeVisible();
    await expect(page.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell').nth(0)).toHaveValue('0.025');
    await expect(page.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell').nth(1)).toHaveValue('0.02');
    await page.getByTestId('variant-deviation-screen').locator('.rx-dev-footer-actions').getByRole('button', { name: 'Back' }).click();
    await page.getByLabel('Quantity 1', { exact: true }).fill('0.018');

    // Open Row 2 (variant component C1HL0003C), edit cell, capture Deviation Quantity screenshot
    await page.locator('.rx-components-table .rx-variant-btn').nth(1).click();
    await expect(page.getByTestId('variant-deviation-screen')).toBeVisible();
    await expect(page.locator('.rx-dev-grid tbody tr')).toHaveCount(2);
    const varCell0 = page.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell').first();
    await varCell0.fill('2.5');
    await varCell0.blur();
    await expect(page.locator('td.rx-dev-cell-changed')).toHaveCount(1);
    await assertNoHorizontalOverflow(page);
    if (captureTag) {
      await page.screenshot({ path: path.join(screenshotsDir, `create-bom-variant-screen-${vpTag}.png`) });
    }

    await page.getByTestId('variant-deviation-screen').locator('.rx-dev-footer-actions').getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('.rx-components-table')).toBeVisible();
    await expect(page.locator('[data-testid^="variant-edit-count-"]')).toHaveCount(2);
    await assertNoHorizontalOverflow(page);
    if (captureTag) {
      if (vpTag === 'phone') {
        await page.locator('.rx-components-table .rx-variant-btn').first().scrollIntoViewIfNeeded();
      }
      await page.screenshot({ path: path.join(screenshotsDir, `create-bom-variant-form-${vpTag}.png`) });
    }

    // Validate -> Open Review Popup
    await page.getByRole('button', { name: 'Validate Master Data' }).click();
    await expect(page.getByRole('button', { name: 'Preview & Create BOM' })).toBeEnabled({ timeout: 10000 });
    await page.getByRole('button', { name: 'Preview & Create BOM' }).click();

    const reviewVariantSection = page.getByTestId('confirm-variant-data-section');
    await expect(reviewVariantSection).toBeVisible();
    await expect(page.getByTestId('confirm-variant-item-0010')).toContainText('11031877');
    await expect(page.getByTestId('confirm-variant-item-0010')).toContainText('1 cell to save');
    await expect(page.getByTestId('confirm-variant-item-0020')).toContainText('C1HL0003C');
    await expect(page.getByTestId('confirm-variant-item-0020')).toContainText('1 cell to save');
    await assertNoHorizontalOverflow(page);
    if (captureTag) {
      await page.screenshot({ path: path.join(screenshotsDir, `create-bom-variant-review-${vpTag}.png`) });
    }

    // Execute Create -> Verify payload & Result screen Variant data section
    await page.getByRole('button', { name: 'Confirm & Create' }).click();
    const resultVariantSection = page.getByTestId('create-variant-data-section');
    await expect(resultVariantSection).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('heading', { name: 'BOM Created Successfully' })).toBeVisible();
    await expect(resultVariantSection).toContainText('1 saved (1 rows)');
    await expect(resultVariantSection).toContainText('1 failed');
    await expect(resultVariantSection).toContainText('C1HL0003C');
    await expect(resultVariantSection).toContainText('Change BOM');

    expect(capturedCreatePayload).toBeTruthy();
    expect(capturedCreatePayload.bom.variantEdits).toHaveLength(2);
    expect(capturedCreatePayload.bom.variantEdits[0].changedRows[0].comp_var_matnr).toBe('');
    expect(capturedCreatePayload.bom.variantEdits[1].changedRows[0].comp_var_matnr).toBe('C1HL0003C-BLBL0001');

    await assertNoHorizontalOverflow(page);
    if (captureTag) {
      if (vpTag === 'phone') {
        await resultVariantSection.scrollIntoViewIfNeeded();
      }
      await page.screenshot({ path: path.join(screenshotsDir, `create-bom-variant-result-${vpTag}.png`) });
    }
  });
});
