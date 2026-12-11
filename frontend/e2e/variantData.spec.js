import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

/**
 * Fashion variant data (read only stage in Display BOM):
 * - Item count check per BOM alternative
 * - Variant data column in components table with matrix icon
 * - Clicking active icon opens VariantDeviationScreen in read-only mode
 * - Back button returns to components table
 * - Column hidden on systems without Fashion / no variants
 */
const colours = ['BLBL', 'RDRD'];
const sizes = ['0009', '0010'];
const headerVariants = colours.flatMap((c) => sizes.map((s) => ({ key: `H-${c}-${s}`, material: `A1BH0214C-${c}-${s}`, values: [c, s] })));
const componentVariants = colours.flatMap((c) => ['0001', ...sizes].map((s) => ({ key: `C-${c}-${s}`, material: `C3DH0416E-${c}-${s}`, values: [c, s] })));
const cells = {};
componentVariants.forEach((cv) => {
  cells[cv.key] = {};
  headerVariants.forEach((hv) => {
    if (cv.values[0] === hv.values[0] && cv.values[1] === hv.values[1]) cells[cv.key][hv.key] = '1.000';
  });
});

async function loadDisplayBom(page) {
  await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
  await page.locator('#expMaterial').fill('A1BH0214C');
  await page.locator('#expPlant').fill('1010');
  await page.getByRole('button', { name: 'Display BOM' }).last().click();
  await expect(page.locator('text=Components List')).toBeVisible({ timeout: 10000 });
}

test.describe('Fashion variant data in Display BOM (read only)', () => {
  test('Display BOM shows Variant data column, opens read-only screen, Back returns', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    await page.route('**/api/bom/variants/item-counts', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        isFashion: true,
        hasVariants: true,
        totalCount: 2,
        itemCounts: { '0010': 2 }
      })
    }));
    await page.route('**/api/bom/variants/matrix', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        isFashion: true,
        canSave: false,
        characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
        headerVariants,
        componentVariants,
        cells
      })
    }));

    await loadDisplayBom(page);

    // Verify column exists before Sub-BOM
    const headers = await page.locator('.sap-table thead th').allTextContents();
    const vIdx = headers.findIndex((h) => h.trim().includes('Variant data'));
    expect(vIdx).toBeGreaterThan(-1);
    expect(headers[vIdx + 1].trim()).toContain('Sub-BOM');

    // First item (0010) has variants and active button; others disabled
    const variantBtns = page.locator('.rx-variant-btn');
    const firstBtn = variantBtns.first();
    await expect(firstBtn).toBeEnabled();

    // Clicking opens VariantDeviationScreen in place of the table
    await firstBtn.click();
    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();
    await expect(page.locator('.sap-table')).toHaveCount(0);

    // Read only indicators: badge, non-editable cells, no Apply, no Save
    await expect(screen.locator('.rx-dev-badge-readonly')).toHaveText('Read only');
    const cellInput = screen.locator('.rx-dev-cell').first();
    await expect(cellInput).toHaveAttribute('readonly', '');
    await expect(screen.getByRole('button', { name: 'Apply', exact: true })).toHaveCount(0);
    await expect(screen.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);

    // Back button returns to components table
    await screen.getByRole('button', { name: 'Back' }).first().click();
    await expect(page.locator('text=Components List')).toBeVisible();
    await expect(page.locator('.sap-table')).toBeVisible();
  });

  test('Display BOM shows no variant column on non-Fashion systems or BOM with no variants', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    await page.route('**/api/bom/variants/item-counts', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        isFashion: false,
        hasVariants: false,
        totalCount: 0,
        itemCounts: {}
      })
    }));

    await loadDisplayBom(page);
    await page.waitForTimeout(500);
    const headers = await page.locator('.sap-table thead th').allTextContents();
    const vIdx = headers.findIndex((h) => h.trim().includes('Variant data'));
    expect(vIdx).toBe(-1);
  });

  test('Display BOM opens plain component (item 0150) read-only with default values & neutral info', async ({ page }) => {
    const all24 = ['BLBL', 'RDRD', 'TBTB'].flatMap((c) =>
      ['0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'].map((s) => ({
        key: `H-A1BH0214C-${c}-${s}`,
        material: `A1BH0214C-${c}-${s}`,
        values: [c, s]
      }))
    );

    await setupMocks(page, { authenticated: true });
    await page.route('**/api/materials/B1BH0214C*', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { matnr: 'B1BH0214C', maktx: 'Sub Assembly Header', mtart: 'FERT' } })
    }));
    await page.route('**/api/bom/read', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        bomExists: true,
        material: 'A1BH0214C',
        plant: '1012',
        bomUsage: '1',
        alternativeBom: '41',
        availableAlternatives: ['41'],
        baseQty: '1',
        baseUnit: 'PR',
        header: { bomNumber: '00001234', alternative: '41', baseQty: '1', baseUnit: 'PR' },
        components: [
          { item: '0140', itemNo: '0140', component: 'C1HL0003C', description: 'Generic component', quantity: '1.000', unit: 'PC', itemCategory: 'L' },
          { item: '0150', itemNo: '0150', component: '11031877', description: 'Plain Adhesive', quantity: '0.018', unit: 'KG', itemCategory: 'L' }
        ]
      })
    }));
    await page.route('**/api/bom/variants/item-counts', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, hasVariants: true, totalCount: 24, itemCounts: { '0140': 24 } })
    }));
    await page.route('**/api/bom/variants/matrix', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        isFashion: true,
        canSave: false,
        isPlainComponent: true,
        componentHasVariants: false,
        hasStoredRows: false,
        defaultQuantity: '0.018',
        defaultUnit: 'KG',
        unit: 'KG',
        characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
        headerVariants: all24,
        componentVariants: [{ key: 'C-11031877', material: '11031877', values: [] }],
        cells: {},
        messages: [
          { type: 'W', code: '001', message: 'No entries in FSH_BOM_VD for STLNR 00001234' },
          { type: 'E', code: '043', message: 'No display authorization (C_STUE_WRK) for plant 1012' }
        ]
      })
    }));

    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('A1BH0214C');
    await page.locator('#expPlant').fill('1012');
    await page.getByRole('button', { name: 'Display BOM' }).last().click();
    await expect(page.locator('text=Components List')).toBeVisible({ timeout: 10000 });

    // Item 0150 button is enabled and clickable
    const item0150Btn = page.locator('.rx-variant-btn').nth(1);
    await expect(item0150Btn).toBeEnabled();
    await item0150Btn.click();

    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();
    await expect(screen.locator('.rx-dev-badge-readonly')).toHaveText('Read only');
    await expect(screen.locator('.rx-dev-toolbar-info')).toContainText('1 component × 24 header variants');
    // Real auth error stays visible while FSH_BOM_VD yellow warning does not appear
    await expect(screen.locator('[role="alert"]')).toContainText('No display authorization (C_STUE_WRK)');
    await expect(screen.locator('text=No entries in FSH_BOM_VD')).toHaveCount(0);
    // Default 0.018 displayed read-only without redundant KG inside cell
    const firstTd = screen.locator('.rx-dev-grid tbody tr').first().locator('td').first();
    await expect(firstTd).toHaveAttribute('data-cell-source', 'default');
    await expect(firstTd.locator('input.rx-dev-cell')).toHaveValue('0.018');
    await expect(firstTd.locator('input.rx-dev-cell')).toHaveAttribute('readonly', '');
    await expect(firstTd.locator('.rx-dev-cell-unit')).toHaveCount(0);
  });

  test('Display BOM handles 24x24 B1BH0214C matrix and shows differing cell unit only', async ({ page }) => {
    const colours = ['BLBL', 'RDRD', 'TBTB'];
    const sizes24 = ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008'];
    const hdr24 = colours.flatMap((c) => sizes24.map((s) => ({ key: `H-B1BH0214C-${c}-${s}`, material: `B1BH0214C-${c}-${s}`, values: [c, s] })));
    const cmp24 = colours.flatMap((c) => sizes24.map((s) => ({ key: `C-SUB0214C-${c}-${s}`, material: `SUB0214C-${c}-${s}`, values: [c, s] })));
    const cells24 = {};
    const cellUnits24 = {};
    cmp24.forEach((cv, ci) => {
      cells24[cv.key] = {};
      cellUnits24[cv.key] = {};
      hdr24.forEach((hv, hi) => {
        if (ci === hi) {
          cells24[cv.key][hv.key] = hi === 0 ? '100.000' : '2.500';
          cellUnits24[cv.key][hv.key] = hi === 1 ? 'G' : 'KG';
        }
      });
    });

    await setupMocks(page, { authenticated: true });
    await page.route('**/api/materials/B1BH0214C*', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { matnr: 'B1BH0214C', maktx: 'Sub Assembly Header', mtart: 'FERT' } })
    }));
    await page.route('**/api/bom/read', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true, bomExists: true, material: 'B1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '41',
        availableAlternatives: ['41'], baseQty: '1', baseUnit: 'PR',
        header: { bomNumber: '00001235', alternative: '41', baseQty: '1', baseUnit: 'PR' },
        components: [{ item: '0010', itemNo: '0010', component: 'SUB0214C', description: 'Sub Assembly', quantity: '1.000', unit: 'KG', itemCategory: 'L' }]
      })
    }));
    await page.route('**/api/bom/variants/item-counts', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, hasVariants: true, totalCount: 24, itemCounts: { '0010': 24 } })
    }));
    await page.route('**/api/bom/variants/matrix', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        success: true, isFashion: true, canSave: false, isPlainComponent: false, componentHasVariants: true, hasStoredRows: true,
        defaultQuantity: '1.000', defaultUnit: 'KG', unit: 'KG',
        characteristics: ['PAIR COLOUR', 'PAIR SIZE'], headerVariants: hdr24, componentVariants: cmp24,
        cells: cells24, cellUnits: cellUnits24, messages: []
      })
    }));

    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('B1BH0214C');
    await page.locator('#expPlant').fill('1012');
    await page.getByRole('button', { name: 'Display BOM' }).last().click();
    await expect(page.locator('text=Components List')).toBeVisible({ timeout: 10000 });
    await page.locator('.rx-variant-btn').first().click();

    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();
    await expect(screen.locator('.rx-dev-toolbar-info')).toContainText('24 component variants × 24 header variants');
    await expect(screen.locator('.rx-dev-grid thead th').nth(1)).toHaveText('BLBL|0001');
    await expect(screen.locator('.rx-dev-grid tbody th.rx-dev-rowhead').first()).toHaveText('BLBL|0001');

    // Trailing zeros stripped ('100.000' -> '100', '2.500' -> '2.5'); matching unit 'KG' hidden, differing unit 'G' shown
    const firstTd = screen.locator('.rx-dev-grid tbody tr').nth(0).locator('td').nth(0);
    await expect(firstTd.locator('input.rx-dev-cell')).toHaveValue('100');
    await expect(firstTd.locator('.rx-dev-cell-unit')).toHaveCount(0);
    const secondTd = screen.locator('.rx-dev-grid tbody tr').nth(1).locator('td').nth(1);
    await expect(secondTd.locator('input.rx-dev-cell')).toHaveValue('2.5');
    await expect(secondTd.locator('.rx-dev-cell-unit')).toHaveText('G');

    const overflowCheck = await page.evaluate(() => ({
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      wrapScrolls: document.querySelector('.rx-dev-grid-wrap').scrollWidth > document.querySelector('.rx-dev-grid-wrap').clientWidth
    }));
    expect(overflowCheck.pageOverflow).toBe(false);
    expect(overflowCheck.wrapScrolls).toBe(true);
  });

  test('Copy review warns that variant data will not be copied', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    await page.route('**/api/bom/copy/preview', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        proposedAction: {
          actionId: 'act-variant',
          type: 'copy_bom',
          entityKey: 'bom',
          expiresAt: Date.now() + 300000,
          preview: {
            sourceMaterial: 'A1BH0214C', sourcePlant: '1010', targetMaterial: 'A1BH0214C', targetPlant: '1001',
            variantWarning: {
              code: 'VARIANT_DATA_NOT_COPIED',
              count: 2,
              message: 'The source BOM has 2 variant (size/colour deviation) rows. Copy BOM does not copy variant data yet.'
            }
          },
          payload: {
            source: { material: 'A1BH0214C', plant: '1010', bomUsage: '1', alternativeBom: '01' },
            target: { material: 'A1BH0214C', plant: '1001', bomUsage: '1', alternativeBom: '02' }
          }
        }
      })
    }));

    await page.goto('/products/bom/copy/single', { waitUntil: 'networkidle' });
    await page.locator('#sourceMaterial').fill('A1BH0214C');
    await page.locator('#sourcePlant').fill('1010');
    await page.locator('#targetMaterial').fill('A1BH0214C');
    await page.locator('#targetPlant').fill('1001');
    await page.getByRole('button', { name: /proceed/i }).first().click();

    const warning = page.getByTestId('variant-data-warning');
    await expect(warning).toBeVisible({ timeout: 5000 });
    await expect(warning).toContainText('Variant data will not be copied');
    await expect(warning).toContainText('2 variant');
  });
});
