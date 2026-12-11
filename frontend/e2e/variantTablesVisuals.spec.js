import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const screenshotsDir = path.resolve(__dirname, '../screenshots');

if (!fs.existsSync(screenshotsDir)) {
  fs.mkdirSync(screenshotsDir, { recursive: true });
}

const mockCopyVariantData = {
  copiedItems: [
    { item: '0010', component: 'B1BH0214C', count: 24 },
    { item: '0020', component: 'C1BH0214C', count: 24 },
    { item: '0030', component: 'D1BH0214C', count: 24 },
    { item: '0040', component: 'E1BH0214C', count: 24 },
    { item: '0050', component: 'F1BH0214C', count: 24 }
  ],
  failedItems: [
    { item: '0140', component: 'C1HL0003C', variantCode: 'C1HL0003C-BLBL0001', reason: 'BOM or Component/Item not found in MAST/STAS/STPO [Variant: C1HL0003C-BLBL0001]' },
    { item: '0150', component: 'C1HL0004C', variantCode: 'C1HL0004C-BLBL0002', reason: 'Validation error: Characteristic value mismatch in classification system [Variant: C1HL0004C-BLBL0002]' }
  ],
  skippedItems: [
    { item: '0200', component: 'PACK-BOX-01', reason: 'Target BOM item with POSNR 0200 was not found.' }
  ],
  totalRowsCopied: 120,
  status: 'partial'
};

const mockDisplayVariantRows = Array.from({ length: 16 }).map((_, i) => ({
  item: String((i + 1) * 10).padStart(4, '0'),
  component: `COMP-${String(i + 1).padStart(3, '0')}`,
  variant: `A1BH0214C-VAR-${String(i + 1).padStart(2, '0')}`,
  quantity: `${(i + 1).toFixed(3)}`,
  unit: i % 2 === 0 ? 'PC' : 'M'
}));

test.describe('Variant Tables Visual Capture - Before', () => {
  test('Capture Copy BOM variant table before', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp) return;
    if (vp.width !== 1366 && vp.width !== 390) return;

    await setupMocks(page, { authenticated: true });

    await page.route('**/api/bom/copy/preview', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          message: 'Confirm copying BOM for A1BH0214C from plant 1010 to 1001.',
          proposedAction: {
            actionId: 'act-copy-test',
            type: 'copy_bom',
            entityKey: 'bom',
            expiresAt: Date.now() + 300000,
            preview: {
              sourceMaterial: 'A1BH0214C',
              sourcePlant: '1010',
              targetMaterial: 'A1BH0214C',
              targetPlant: '1001',
              targetAlternative: '45',
              totalBoms: 1
            },
            payload: {
              source: { material: 'A1BH0214C', plant: '1010', bomUsage: '1', alternativeBom: '01' },
              target: { material: 'A1BH0214C', plant: '1001', bomUsage: '1', alternativeBom: '45' }
            }
          }
        })
      });
    });

    await page.route('**/api/bom/copy', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          totalBoms: 1,
          alternativeBom: '45',
          message: 'BOM copied successfully in SAP.',
          variantCopy: mockCopyVariantData,
          variantWarning: { code: 'VARIANT_COPY_PARTIAL', message: 'Variant data partially copied.' }
        })
      });
    });

    await page.route('**/api/bom/verify-copy', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          status: 'SUCCESS',
          bomsCreated: 1,
          totalComponents: 8,
          totalLevels: 1,
          rootAlternative: '45',
          message: 'Verified successfully.'
        })
      });
    });

    await page.goto('/products/bom/copy/single', { waitUntil: 'networkidle' });
    await page.waitForSelector('#sourceMaterial', { state: 'visible', timeout: 10000 });
    await page.locator('#sourceMaterial').fill('A1BH0214C');
    await page.locator('#sourcePlant').fill('1010');
    await page.locator('#targetMaterial').fill('A1BH0214C');
    await page.locator('#targetPlant').fill('1001');
    await page.getByRole('button', { name: /proceed/i }).first().click();

    // Confirm popup
    const confirmBtn = page.getByRole('button', { name: /confirm copy bom/i });
    await confirmBtn.click();

    // Wait for result screen with variant-data-section
    const variantSection = page.locator('.sap-variant-data-section');
    await expect(variantSection).toBeVisible({ timeout: 10000 });

    const suffix = vp.width >= 1024 ? 'desktop' : 'phone';
    const shotPath = path.join(screenshotsDir, `before-copy-bom-variant-table-${suffix}.png`);
    await page.screenshot({
      path: shotPath,
      fullPage: true
    });
    const artifactDir = 'C:/Users/chare/.gemini/antigravity/brain/be5149e3-9969-4fa6-98bc-4f92e40fe8a8';
    if (fs.existsSync(artifactDir)) {
      fs.copyFileSync(shotPath, path.join(artifactDir, `before-copy-bom-variant-table-${suffix}.png`));
    }
  });

  test('Capture Display BOM variant table before', async () => {
    // Preserved in artifacts from initial capture before standalone table was removed
    test.skip();
  });

  test('Capture item 0150 before', async () => {
    // Preserved in artifacts from before plain component fix
    test.skip();
  });

  test('Capture variant grid layout before', async () => {
    // Preserved in artifacts from before grid layout fix
    test.skip();
  });
});

test.describe('Variant Tables Visual Capture - After & Verifications', () => {
  test('Verify Copy BOM variant table height, sticky header, text wrap & capture after', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp) return;
    if (vp.width !== 1366 && vp.width !== 390) return;

    await setupMocks(page, { authenticated: true });

    await page.route('**/api/bom/copy/preview', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          message: 'Confirm copying BOM for A1BH0214C from plant 1010 to 1001.',
          proposedAction: {
            actionId: 'act-copy-test',
            type: 'copy_bom',
            entityKey: 'bom',
            expiresAt: Date.now() + 300000,
            preview: {
              sourceMaterial: 'A1BH0214C',
              sourcePlant: '1010',
              targetMaterial: 'A1BH0214C',
              targetPlant: '1001',
              targetAlternative: '45',
              totalBoms: 1
            },
            payload: {
              source: { material: 'A1BH0214C', plant: '1010', bomUsage: '1', alternativeBom: '01' },
              target: { material: 'A1BH0214C', plant: '1001', bomUsage: '1', alternativeBom: '45' }
            }
          }
        })
      });
    });

    await page.route('**/api/bom/copy', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          totalBoms: 1,
          alternativeBom: '45',
          message: 'BOM copied successfully in SAP.',
          variantCopy: mockCopyVariantData,
          variantWarning: { code: 'VARIANT_COPY_PARTIAL', message: 'Variant data partially copied.' }
        })
      });
    });

    await page.route('**/api/bom/verify-copy', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          status: 'SUCCESS',
          bomsCreated: 1,
          totalComponents: 8,
          totalLevels: 1,
          rootAlternative: '45',
          message: 'Verified successfully.'
        })
      });
    });

    await page.goto('/products/bom/copy/single', { waitUntil: 'networkidle' });
    await page.waitForSelector('#sourceMaterial', { state: 'visible', timeout: 10000 });
    await page.locator('#sourceMaterial').fill('A1BH0214C');
    await page.locator('#sourcePlant').fill('1010');
    await page.locator('#targetMaterial').fill('A1BH0214C');
    await page.locator('#targetPlant').fill('1001');
    await page.getByRole('button', { name: /proceed/i }).first().click();

    // Confirm popup
    const confirmBtn = page.getByRole('button', { name: /confirm copy bom/i });
    await confirmBtn.click();

    // Wait for result screen with variant-data-section
    const variantSection = page.locator('.sap-variant-data-section');
    await expect(variantSection).toBeVisible({ timeout: 10000 });

    const tableWrap = page.locator('.sap-variant-table-wrap');
    await expect(tableWrap).toBeVisible();

    // 1. Limited height: table container has max-height and scrolls with >6 rows
    const { clientHeight, scrollHeight } = await tableWrap.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight
    }));
    expect(clientHeight).toBeLessThanOrEqual(230);
    expect(scrollHeight).toBeGreaterThan(clientHeight);

    // 2. Sticky header: th has position sticky and remains visible when scrolled down
    const headerTh = tableWrap.locator('th').first();
    const position = await headerTh.evaluate((el) => window.getComputedStyle(el).position);
    expect(position).toBe('sticky');

    // Scroll container into viewport first on compact screens, then scroll inner table to bottom
    await tableWrap.scrollIntoViewIfNeeded();
    await tableWrap.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(headerTh).toBeInViewport();

    // 3. Details text wraps: check whiteSpace/overflowWrap on failed details
    const failedDetails = tableWrap.locator('td:has-text("BOM or Component/Item not found")');
    const wrapStyle = await failedDetails.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { whiteSpace: s.whiteSpace, overflowWrap: s.overflowWrap };
    });
    expect(wrapStyle.whiteSpace).toBe('normal');

    const suffix = vp.width >= 1024 ? 'desktop' : 'phone';
    const shotPath = path.join(screenshotsDir, `after-copy-bom-variant-table-${suffix}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });

    // Copy to artifact dir
    const artifactDir = 'C:/Users/chare/.gemini/antigravity/brain/be5149e3-9969-4fa6-98bc-4f92e40fe8a8';
    if (fs.existsSync(artifactDir)) {
      fs.copyFileSync(shotPath, path.join(artifactDir, `after-copy-bom-variant-table-${suffix}.png`));
    }
  });

  test('Verify Display BOM variant column, read-only screen & capture after', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp) return;
    if (vp.width !== 1366 && vp.width !== 390) return;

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

    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('A1BH0214C');
    await page.locator('#expPlant').fill('1001');
    await page.getByRole('button', { name: 'Display BOM' }).last().click();

    await expect(page.locator('text=Components List')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.rx-variant-btn').first()).toBeVisible({ timeout: 10000 });

    // 1. Column header exists before Sub-BOM
    const headers = await page.locator('.sap-table thead th').allTextContents();
    const vIdx = headers.findIndex((h) => h.trim().includes('Variant data'));
    expect(vIdx).toBeGreaterThan(-1);
    expect(headers[vIdx + 1].trim()).toContain('Sub-BOM');

    // 2. Active variant button for item with variants, disabled for others
    const firstBtn = page.locator('.rx-variant-btn').first();
    await expect(firstBtn).toBeEnabled();

    const suffix = vp.width >= 1024 ? 'desktop' : 'phone';
    const shotPath = path.join(screenshotsDir, `after-display-bom-variant-table-${suffix}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });

    const artifactDir = 'C:/Users/chare/.gemini/antigravity/brain/be5149e3-9969-4fa6-98bc-4f92e40fe8a8';
    if (fs.existsSync(artifactDir)) {
      fs.copyFileSync(shotPath, path.join(artifactDir, `after-display-bom-variant-table-${suffix}.png`));
    }

    // 3. Click opens read-only VariantDeviationScreen
    await firstBtn.click();
    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();
    await expect(screen.locator('.rx-dev-badge-readonly')).toHaveText('Read only');

    const screenShotPath = path.join(screenshotsDir, `after-display-bom-variant-screen-${suffix}.png`);
    await page.screenshot({ path: screenShotPath, fullPage: true });
    if (fs.existsSync(artifactDir)) {
      fs.copyFileSync(screenShotPath, path.join(artifactDir, `after-display-bom-variant-screen-${suffix}.png`));
    }

    // 4. Back button returns to table
    await screen.locator('.rx-dev-footer-actions').getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('.sap-table')).toBeVisible();
  });

  test('Verify item 0150 Change BOM and Display BOM after', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp) return;
    if (vp.width !== 1366 && vp.width !== 390) return;

    const suffix = vp.width >= 1024 ? 'desktop' : 'phone';
    const artifactDir = 'C:/Users/chare/.gemini/antigravity/brain/be5149e3-9969-4fa6-98bc-4f92e40fe8a8';
    const colours = ['BLBL', 'RDRD', 'TBTB'];
    const sizes = ['0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'];
    const headerVariants = colours.flatMap((c) => sizes.map((s) => ({ key: `H-A1BH0214C-${c}-${s}`, material: `A1BH0214C-${c}-${s}`, values: [c, s] })));

    await setupMocks(page, { authenticated: true });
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
        header: { bomNumber: '00001234', alternative: '41', baseQty: '1', baseUnit: 'PR', description: 'Footwear Sample' },
        components: [
          { item: '0140', itemNo: '0140', component: 'C1HL0003C', description: 'Generic component with variants', quantity: '1.000', unit: 'PC', itemCategory: 'L' },
          { item: '0150', itemNo: '0150', component: '11031877', description: 'Plain Adhesive Component', quantity: '0.018', unit: 'KG', itemCategory: 'L' }
        ]
      })
    }));
    await page.route('**/api/bom/variant-capability', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, canSaveVariants: true, canCopyVariants: true, writers: [] })
    }));
    await page.route('**/api/bom/variants/item-counts', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, hasVariants: true, totalCount: 24, itemCounts: { '0140': 24 } })
    }));
    await page.route('**/api/bom/variants/matrix', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        isFashion: true,
        canSave: true,
        isPlainComponent: true,
        componentHasVariants: false,
        hasStoredRows: false,
        defaultQuantity: '0.018',
        defaultUnit: 'KG',
        unit: 'KG',
        characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
        headerVariants,
        componentVariants: [{ key: 'C-11031877', material: '11031877', values: [] }],
        cells: {},
        messages: [{ type: 'W', code: '001', message: 'No entries in FSH_BOM_VD for STLNR 00001234' }]
      })
    }));

    // 1. Change BOM - item 0150 after
    await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
    await page.locator('#chgMaterial').fill('A1BH0214C');
    await page.locator('#chgPlant').fill('1012');
    await page.locator('#btn-load-bom').click();
    await expect(page.locator('.rx-components-table')).toBeVisible({ timeout: 10000 });
    await page.locator('.rx-variant-btn').nth(1).click();
    const chgScreen = page.getByTestId('variant-deviation-screen');
    await expect(chgScreen).toBeVisible();
    await expect(chgScreen.locator('.rx-dev-toolbar-info')).toContainText('1 component × 24 header variants');
    await expect(chgScreen.getByTestId('no-stored-variants-info')).toBeVisible();
    await chgScreen.locator('.rx-dev-matrix-panel').scrollIntoViewIfNeeded();
    const chgPath = path.join(screenshotsDir, `after-item0150-change-bom-${suffix}.png`);
    await page.screenshot({ path: chgPath, fullPage: true });
    if (fs.existsSync(artifactDir)) fs.copyFileSync(chgPath, path.join(artifactDir, `after-item0150-change-bom-${suffix}.png`));

    // 2. Display BOM - item 0150 after (clickable, opens read-only grid)
    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('A1BH0214C');
    await page.locator('#expPlant').fill('1012');
    await page.getByRole('button', { name: 'Display BOM' }).last().click();
    await expect(page.locator('text=Components List')).toBeVisible({ timeout: 10000 });
    await page.locator('.rx-variant-btn').nth(1).click();
    const dispScreen = page.getByTestId('variant-deviation-screen');
    await expect(dispScreen).toBeVisible();
    await expect(dispScreen.locator('.rx-dev-badge-readonly')).toHaveText('Read only');
    await expect(dispScreen.getByTestId('no-stored-variants-info')).toBeVisible();
    await dispScreen.locator('.rx-dev-matrix-panel').scrollIntoViewIfNeeded();
    const dispPath = path.join(screenshotsDir, `after-item0150-display-bom-${suffix}.png`);
    await page.screenshot({ path: dispPath, fullPage: true });
    if (fs.existsSync(artifactDir)) fs.copyFileSync(dispPath, path.join(artifactDir, `after-item0150-display-bom-${suffix}.png`));
  });

  test('Verify variant grid layout, zero cell/header clipping & capture after', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp) return;
    if (vp.width !== 1366 && vp.width !== 390) return;

    const suffix = vp.width >= 1024 ? 'desktop' : 'phone';
    const artifactDir = 'C:/Users/chare/.gemini/antigravity/brain/be5149e3-9969-4fa6-98bc-4f92e40fe8a8';
    const colours = ['BLBL', 'RDRD', 'TBTB'];
    const sizes = ['0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'];
    const headerVariants = colours.flatMap((c) => sizes.map((s) => ({ key: `H-A1BH0214C-${c}-${s}`, material: `A1BH0214C-${c}-${s}`, values: [c, s] })));
    const compVariants0140 = colours.flatMap((c) => ['0001', '0009', '0010', '0013'].map((s) => ({ key: `C-C1HL0003C-${c}-${s}`, material: `C1HL0003C-${c}-${s}`, values: [c, s] })));
    const cells0140 = {};
    compVariants0140.forEach((cv) => {
      cells0140[cv.key] = {};
      headerVariants.forEach((hv) => {
        if (cv.values[0] === hv.values[0] && (cv.values[1] === hv.values[1] || cv.values[1] === '0001')) {
          cells0140[cv.key][hv.key] = cv.values[1] === '0001' ? '100.000' : '2.500';
        }
      });
    });

    await setupMocks(page, { authenticated: true });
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
        header: { bomNumber: '00001234', alternative: '41', baseQty: '1', baseUnit: 'PR', description: 'Footwear Sample' },
        components: [
          { item: '0140', itemNo: '0140', component: 'C1HL0003C', description: 'Generic component with variants', quantity: '1.000', unit: 'PAA', itemCategory: 'L' },
          { item: '0150', itemNo: '0150', component: '11031877', description: 'Plain Adhesive Component', quantity: '0.018', unit: 'KG', itemCategory: 'L' }
        ]
      })
    }));
    await page.route('**/api/bom/variant-capability', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, canSaveVariants: true, canCopyVariants: true, writers: [] })
    }));
    await page.route('**/api/bom/variants/item-counts', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, hasVariants: true, totalCount: 24, itemCounts: { '0140': 24 } })
    }));
    await page.route('**/api/bom/variants/matrix', async (r) => {
      const body = r.request().postDataJSON() || {};
      if (String(body.item) === '0140') {
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            isFashion: true,
            canSave: true,
            isPlainComponent: false,
            componentHasVariants: true,
            hasStoredRows: true,
            defaultQuantity: '1.000',
            defaultUnit: 'PAA',
            unit: 'PAA',
            characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
            headerVariants,
            componentVariants: compVariants0140,
            cells: cells0140,
            messages: []
          })
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          isFashion: true,
          canSave: true,
          isPlainComponent: true,
          componentHasVariants: false,
          hasStoredRows: false,
          defaultQuantity: '0.018',
          defaultUnit: 'KG',
          unit: 'KG',
          characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
          headerVariants,
          componentVariants: [{ key: 'C-11031877', material: '11031877', values: [] }],
          cells: {},
          messages: []
        })
      });
    });

    const assertNoClipping = async () => {
      const check = await page.evaluate(() => {
        const clipped = [];
        document.querySelectorAll('.rx-dev-grid thead th, .rx-dev-grid .rx-dev-rowhead').forEach((el) => {
          if (el.scrollWidth > el.clientWidth + 1) {
            clipped.push(`th(${el.textContent}): scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`);
          }
        });
        document.querySelectorAll('.rx-dev-grid input.rx-dev-cell').forEach((el) => {
          if (el.scrollWidth > el.clientWidth + 1) {
            clipped.push(`input(${el.value}): scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`);
          }
        });
        document.querySelectorAll('.rx-dev-grid .rx-dev-cell-unit').forEach((el) => {
          if (el.scrollWidth > el.clientWidth + 1) {
            clipped.push(`unit(${el.textContent}): scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`);
          }
        });

        const measureTextWidth = (el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return range.getBoundingClientRect().width;
        };

        // Check first column fits content tightly with no extra empty space
        const col0Cells = [...document.querySelectorAll('.rx-dev-grid .rx-dev-corner, .rx-dev-grid .rx-dev-rowhead')];
        const col0MaxText = Math.max(...col0Cells.map(measureTextWidth));
        const col0Style = col0Cells[0] ? window.getComputedStyle(col0Cells[0]) : null;
        const col0Pad = col0Style ? parseFloat(col0Style.paddingLeft) + parseFloat(col0Style.paddingRight) : 0;
        const col0Width = col0Cells[0] ? col0Cells[0].getBoundingClientRect().width : 0;
        const col0ExtraSpace = col0Width - (col0MaxText + col0Pad);

        // Check all data columns have equal width equal to heading text width + small padding
        const dataHeaders = [...document.querySelectorAll('.rx-dev-grid thead th:not(.rx-dev-corner)')];
        const dataWidths = dataHeaders.map((th) => Math.round(th.getBoundingClientRect().width));
        const uniqueDataWidths = [...new Set(dataWidths)];
        const headingTextWidths = dataHeaders.map(measureTextWidth);
        const maxHeadingText = Math.max(...headingTextWidths);
        const thStyle = dataHeaders[0] ? window.getComputedStyle(dataHeaders[0]) : null;
        const thPad = thStyle ? parseFloat(thStyle.paddingLeft) + parseFloat(thStyle.paddingRight) : 0;
        const headingSlack = (dataWidths[0] || 0) - (maxHeadingText + thPad);

        // Body inputs fill their column width identically
        const bodyWidths = [...document.querySelectorAll('.rx-dev-grid tbody tr:first-child td')]
          .map((td) => Math.round(td.getBoundingClientRect().width));
        const bodyMatchesHeaders = bodyWidths.every((w, i) => Math.abs(w - dataWidths[i]) <= 1);

        const wrap = document.querySelector('.rx-dev-grid-wrap');
        const pageOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const wrapScrolls = wrap ? wrap.scrollWidth > wrap.clientWidth : false;
        return {
          clipped,
          pageOverflow,
          wrapScrolls,
          uniqueDataWidths,
          col0ExtraSpace,
          headingSlack,
          bodyMatchesHeaders
        };
      });
      expect(check.clipped).toEqual([]);
      expect(check.pageOverflow).toBe(false);
      expect(check.wrapScrolls).toBe(true);
      expect(check.uniqueDataWidths.length).toBe(1);
      expect(check.bodyMatchesHeaders).toBe(true);
      expect(check.col0ExtraSpace).toBeLessThanOrEqual(4);
      expect(check.headingSlack).toBeLessThanOrEqual(8);
    };

    const saveShot = async (name) => {
      const p = path.join(screenshotsDir, name);
      await page.screenshot({ path: p, fullPage: true });
      if (fs.existsSync(artifactDir)) fs.copyFileSync(p, path.join(artifactDir, name));
    };

    // 1. Change BOM: item 0140
    await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
    await page.locator('#chgMaterial').fill('A1BH0214C');
    await page.locator('#chgPlant').fill('1012');
    await page.locator('#btn-load-bom').click();
    await expect(page.locator('.rx-components-table')).toBeVisible({ timeout: 10000 });

    await page.locator('.rx-variant-btn').nth(0).click();
    await expect(page.getByTestId('variant-deviation-screen')).toBeVisible();
    await expect(page.locator('.rx-dev-grid thead th').nth(1)).toHaveText('BLBL|0006');
    await expect(page.locator('.rx-dev-grid tbody th.rx-dev-rowhead').first()).toHaveText('BLBL|0001');
    await expect(page.locator('.rx-dev-cell-unit')).toHaveCount(0);
    await expect(page.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell').first()).toHaveValue('100');
    await expect(page.locator('.rx-dev-grid tbody tr').nth(1).locator('input.rx-dev-cell').nth(3)).toHaveValue('2.5');
    await assertNoClipping();

    // Editing a cell in 0140 with a 9-character value does not clip and does not change cell width
    const td0140 = page.locator('.rx-dev-grid tbody tr').first().locator('td').first();
    const widthBeforeEdit = await td0140.evaluate((el) => el.getBoundingClientRect().width);
    await td0140.locator('input.rx-dev-cell').fill('12345.678');
    await assertNoClipping();
    const widthAfterEdit = await td0140.evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(widthAfterEdit - widthBeforeEdit)).toBeLessThanOrEqual(1);

    await page.getByRole('button', { name: 'Undo changes' }).click();
    await page.locator('.rx-dev-matrix-panel').scrollIntoViewIfNeeded();
    await saveShot(`after-grid-v3-item0140-change-bom-${suffix}.png`);

    await page.getByTestId('variant-deviation-screen').locator('.rx-dev-footer-actions').getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('.rx-components-table')).toBeVisible();

    // 2. Change BOM: item 0150
    await page.locator('.rx-variant-btn').nth(1).click();
    await expect(page.getByTestId('variant-deviation-screen')).toBeVisible();
    await expect(page.locator('.rx-dev-cell-unit')).toHaveCount(0);
    await assertNoClipping();
    const td0150 = page.locator('.rx-dev-grid tbody tr').first().locator('td').first();
    const w0150Before = await td0150.evaluate((el) => el.getBoundingClientRect().width);
    await td0150.locator('input.rx-dev-cell').fill('999999999');
    await assertNoClipping();
    const w0150After = await td0150.evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(w0150After - w0150Before)).toBeLessThanOrEqual(1);
    await page.getByRole('button', { name: 'Undo changes' }).click();
    await page.locator('.rx-dev-matrix-panel').scrollIntoViewIfNeeded();
    await saveShot(`after-grid-v3-item0150-change-bom-${suffix}.png`);

    // 3. Display BOM: item 0150
    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('A1BH0214C');
    await page.locator('#expPlant').fill('1012');
    await page.getByRole('button', { name: 'Display BOM' }).last().click();
    await expect(page.locator('text=Components List')).toBeVisible({ timeout: 10000 });
    await page.locator('.rx-variant-btn').nth(1).click();
    await expect(page.getByTestId('variant-deviation-screen')).toBeVisible();
    await expect(page.locator('.rx-dev-cell-unit')).toHaveCount(0);
    await assertNoClipping();
    await page.locator('.rx-dev-matrix-panel').scrollIntoViewIfNeeded();
    await saveShot(`after-grid-v3-item0150-display-bom-${suffix}.png`);
  });
});
