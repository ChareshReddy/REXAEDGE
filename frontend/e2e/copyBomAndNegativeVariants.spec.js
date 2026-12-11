import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';
import { createSampleBulkCopyFile } from './helpers/sampleFiles.js';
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

test.describe('Negative Variant Quantities & Copy BOM Result Screen Fixes', () => {
  test('Negative variant quantities (-, -0.4, -1.25, -0.405, 0) accepted in Create BOM and Deviation screen', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp || vp.width !== 1366) return;

    await setupMocks(page, { authenticated: true });

    await page.route('**/api/materials/**', async (route) => {
      const upper = route.request().url().toUpperCase();
      if (upper.includes('11031877')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { matnr: '11031877', maktx: 'Plain Adhesive Component', meins: 'KG' } }) });
      }
      if (upper.includes('A1BH0214C')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { matnr: 'A1BH0214C', maktx: 'Fashion Generic Header', meins: 'PAA' } }) });
      }
      return route.fallback();
    });

    await page.route('**/api/bom/alternatives*', async (route) => {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, alternatives: [] }) });
    });

    await page.route('**/api/bom/variant-capability*', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          isFashion: true,
          readFunction: { name: 'ZRFC_BOM_VARIANT_QTY', exists: true, remoteEnabled: true },
          saveFunction: { name: 'ZRFC_BOM_VARIANT_QTY_SAVE', exists: true, remoteEnabled: true },
          canSaveVariants: true,
          canCopyVariants: true
        })
      });
    });

    await page.route('**/api/bom/variants/header-check', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, isFashion: true, supported: true, hasVariants: true })
      });
    });

    await page.route('**/api/bom/variants/matrix', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          isFashion: true,
          canSave: true,
          isPlainComponent: true,
          characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
          headerVariants: [
            { key: 'H-A1BH0214C-BLBL-0006', material: 'A1BH0214C-BLBL-0006', values: ['BLBL', '0006'] },
            { key: 'H-A1BH0214C-BLBL-0007', material: 'A1BH0214C-BLBL-0007', values: ['BLBL', '0007'] },
            { key: 'H-A1BH0214C-BLBL-0008', material: 'A1BH0214C-BLBL-0008', values: ['BLBL', '0008'] }
          ],
          componentVariants: [{ key: 'C-11031877', material: '11031877', values: [] }],
          cells: {},
          defaultQuantity: '1',
          defaultUnit: 'KG'
        })
      });
    });

    await page.route('**/api/boms/preflight', async (route) => {
      const body = route.request().postDataJSON() || {};
      const bom = body.bom || {};
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          boms: [{ ...bom, status: 'Ready', baseUnit: 'PAA', warnings: [], errors: [] }]
        })
      });
    });

    let capturedCreatePayload = null;
    await page.route('**/api/bom/create-single', async (route) => {
      capturedCreatePayload = JSON.parse(route.request().postData() || '{}');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          status: 'SUCCESS',
          alternativeBom: '01',
          bomNumber: '00009999',
          variantResult: {
            status: 'saved',
            totalRowsSaved: 3,
            savedItems: [{ item: '0010', component: '11031877', count: 3 }],
            failedItems: [],
            skippedItems: []
          },
          message: 'Created BOM successfully.'
        })
      });
    });

    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await page.locator('#createBomMaterial').fill('A1BH0214C');
    await page.locator('#createBomMaterial').blur();
    await page.locator('#createBomPlant').fill('1010');
    await page.locator('#createBomPlant').blur();

    await expect(page.locator('.rx-components-table thead th', { hasText: 'Variant data' })).toBeVisible({ timeout: 5000 });

    // Fill component 11031877 + quantity 1 + sloc 0001
    await page.getByLabel('Component 1', { exact: true }).fill('11031877');
    await page.getByLabel('Component 1', { exact: true }).blur();
    await page.getByLabel('Quantity 1', { exact: true }).fill('1');
    await page.getByLabel('Storage location 1', { exact: true }).fill('0001');

    const varBtn = page.getByRole('button', { name: /Variant data for 11031877/i });
    await expect(varBtn).toBeEnabled({ timeout: 5000 });
    await varBtn.click();

    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();

    const cells = screen.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell');
    const c0 = cells.nth(0);
    const c1 = cells.nth(1);
    const c2 = cells.nth(2);

    // 1. Typing leading "-" stays "-", then "-0.4" -> "-0.405" and fits in 9-char cell without clipping
    await c0.fill('-');
    await expect(c0).toHaveValue('-');
    await c0.fill('-0.4');
    await expect(c0).toHaveValue('-0.4');
    await c0.fill('-0.4059');
    await expect(c0).toHaveValue('-0.405');
    await c0.blur();
    await expect(c0).toHaveValue('-0.405');
    const c0Clipped = await c0.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(c0Clipped).toBe(false);

    await c1.fill('-1.25');
    await c1.blur();
    await expect(c1).toHaveValue('-1.25');

    // Zero stays allowed
    await c2.fill('0');
    await c2.blur();
    await expect(c2).toHaveValue('0');

    await screen.getByRole('button', { name: 'Back' }).first().click();

    // Validate & Create -> should accept negative values without rejection
    await page.getByRole('button', { name: 'Validate Master Data' }).click();
    const createBtn = page.getByRole('button', { name: 'Preview & Create BOM' });
    await expect(createBtn).toBeEnabled({ timeout: 10000 });
    await createBtn.click();

    await expect(page.getByTestId('confirm-variant-data-section')).toBeVisible();
    await page.getByRole('button', { name: 'Confirm & Create' }).click();

    await expect(page.getByTestId('create-variant-data-section')).toBeVisible({ timeout: 8000 });
    expect(capturedCreatePayload?.bom?.variantEdits?.[0]?.changedRows?.map((r) => r.dev_menge)).toEqual(['-0.405', '-1.25', '0']);
  });

  test('Single Copy BOM result shows Root Copy, BOMs created table, sorted Variant data with BOM column, error surface & captures after screenshots', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp || (vp.width !== 1366 && vp.width !== 390)) return;
    const suffix = vp.width >= 1024 ? 'desktop' : 'phone';

    await setupMocks(page, { authenticated: true });

    await page.route('**/api/materials/**', async (route) => {
      const upper = route.request().url().toUpperCase();
      if (upper.includes('11031877')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { matnr: '11031877', maktx: 'Plain Adhesive Component', meins: 'KG' } }) });
      }
      if (upper.includes('A1BH0214C')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { matnr: 'A1BH0214C', maktx: 'Fashion Generic Header', meins: 'PAA' } }) });
      }
      return route.fallback();
    });

    await page.route('**/api/bom/copy/preview', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          message: 'Confirm copying BOM for A1BH0214C from plant 1012 to 1001.',
          proposedAction: {
            actionId: 'act_copy_after_shot',
            type: 'copy_bom',
            entityKey: 'bom',
            expiresAt: Date.now() + 300000,
            preview: {
              sourceMaterial: 'A1BH0214C',
              sourcePlant: '1012',
              targetMaterial: 'A1BH0214C',
              targetPlant: '1001',
              targetAlternative: '01',
              totalBoms: 3
            },
            payload: {
              source: { material: 'A1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '01' },
              target: { material: 'A1BH0214C', plant: '1001', bomUsage: '1', alternativeBom: '01' }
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
          totalBoms: 3,
          bomsCreated: 3,
          totalLevels: 3,
          totalComponents: 24,
          alternativeBom: '01',
          source: { material: 'a1bh0214c', plant: '1012', usage: '1', alternative: '01' },
          target: { material: 'a1bh0214c', plant: '1001', usage: '1', alternative: '01' },
          hierarchy: [
            { level: 2, material: 'c1bh0214c', plant: '1001', usage: '1', alternative: '01', componentCount: 8, status: 'COPIED' },
            { level: 0, material: 'a1bh0214c', plant: '1001', usage: '1', alternative: '01', componentCount: 6, status: 'COPIED' },
            { level: 1, material: 'b1bh0214c', plant: '1001', usage: '1', alternative: '01', componentCount: 10, status: 'COPIED' }
          ],
          variantCopy: {
            copiedItems: [
              { material: 'c1bh0214c', alternative: '01', item: '0020', component: 'raw-c2', count: 4 },
              { material: 'a1bh0214c', alternative: '01', item: '0020', component: 'b1bh0214c', count: 5 },
              { material: 'a1bh0214c', alternative: '01', item: '0010', component: '11031877', count: 6 }
            ],
            failedItems: [
              { material: 'b1bh0214c', alternative: '01', item: '0010', component: 'c1bh0214c', reason: 'Negative quantity (-0.405) rejected by SAP ABAP check.' }
            ],
            skippedItems: [],
            totalRowsCopied: 15,
            status: 'partial'
          },
          variantWarning: { code: 'VARIANT_COPY_PARTIAL', message: 'Variant data partially copied.' },
          message: 'Full hierarchy copied.'
        })
      });
    });

    let verifyFailFirst = true;
    await page.route('**/api/bom/verify-copy', async (route) => {
      if (verifyFailFirst) {
        verifyFailFirst = false;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            status: 'FAILED',
            message: 'SAP RFC timeout while verifying sub-assembly.',
            bomsCreated: 0,
            totalComponents: 0,
            totalLevels: 0,
            rootAlternative: '01',
            verification: { verifiedCount: 0, totalCount: 0, status: 'FAILED', differences: [] }
          })
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          status: 'SUCCESS',
          bomsCreated: 3,
          totalComponents: 24,
          totalLevels: 3,
          rootAlternative: '01',
          message: 'All 24 components verified.',
          verification: { verifiedCount: 24, totalCount: 24, status: 'SUCCESS', differences: [] }
        })
      });
    });

    await page.goto('/products/bom/copy/single', { waitUntil: 'networkidle' });
    await page.locator('#sourceMaterial').fill('A1BH0214C');
    await page.locator('#sourcePlant').fill('1012');
    await page.locator('#targetMaterial').fill('A1BH0214C');
    await page.locator('#targetPlant').fill('1001');
    await page.getByRole('button', { name: /proceed/i }).first().click();

    await page.getByRole('button', { name: /confirm copy bom/i }).click();

    // No read-back check after the copy: success is shown straight from the copy's answer
    await expect(page.locator('.rx-copy-result-title')).toHaveText('BOM copied successfully');
    await expect(page.locator('.rx-copy-result-subtitle')).toContainText('A1BH0214C now has alternative 01');
    await expect(page.getByTestId('verify-error-detail')).toHaveCount(0);

    // Root copy summary above counters
    const routeSummary = page.getByTestId('copy-route-summary');
    await expect(routeSummary).toBeVisible();
    await expect(routeSummary).toContainText('A1BH0214C');
    await expect(routeSummary).toContainText('1012');
    await expect(routeSummary).toContainText('1001');

    // BOMs created table: root first (level 0 -> 1 -> 2), uppercase materials
    const bomsTable = page.getByTestId('copy-boms-created-table');
    await expect(bomsTable).toBeVisible();
    const firstBomCells = bomsTable.locator('tbody tr').nth(0).locator('td');
    await expect(firstBomCells.nth(0)).toHaveText('0');
    await expect(firstBomCells.nth(1)).toHaveText('A1BH0214C');
    await expect(firstBomCells.nth(5)).toHaveText('6');
    const secondBomCells = bomsTable.locator('tbody tr').nth(1).locator('td');
    await expect(secondBomCells.nth(0)).toHaveText('1');
    await expect(secondBomCells.nth(1)).toHaveText('B1BH0214C');

    // Variant data table: BOM column present, uppercase materials, sorted by BOM then item
    const varRows = page.locator('[data-testid="copy-variant-table-wrap"] tbody tr');
    await expect(varRows).toHaveCount(4);
    await expect(varRows.nth(0).locator('td').nth(0)).toHaveText('A1BH0214C / 01');
    await expect(varRows.nth(0).locator('td').nth(1)).toHaveText('0010');
    await expect(varRows.nth(1).locator('td').nth(0)).toHaveText('A1BH0214C / 01');
    await expect(varRows.nth(1).locator('td').nth(1)).toHaveText('0020');
    await expect(varRows.nth(2).locator('td').nth(0)).toHaveText('B1BH0214C / 01');
    await expect(varRows.nth(3).locator('td').nth(0)).toHaveText('C1BH0214C / 01');

    // Zero horizontal page overflow at desktop and phone widths
    const hasPageOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(hasPageOverflow).toBe(false);

    const fileName = `after-copy-bom-result-${suffix}.png`;
    const shotPath = path.join(screenshotsDir, fileName);
    await page.screenshot({ path: shotPath, fullPage: true });
    if (fs.existsSync(artifactDir)) {
      fs.copyFileSync(shotPath, path.join(artifactDir, fileName));
    }
  });

  test('Bulk Copy BOM per-row result shows Source->Target, BOMs created table, sorted Variant data with BOM column, and no mobile overflow', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp || (vp.width !== 1366 && vp.width !== 390)) return;

    await setupMocks(page, { authenticated: true });

    await page.route('**/api/materials/**', async (route) => {
      const upper = route.request().url().toUpperCase();
      if (upper.includes('11031877')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { matnr: '11031877', maktx: 'Plain Adhesive Component', meins: 'KG' } }) });
      }
      if (upper.includes('A1BH0214C')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { matnr: 'A1BH0214C', maktx: 'Fashion Generic Header', meins: 'PAA' } }) });
      }
      return route.fallback();
    });

    await page.route('**/api/bom/jobs/start', async (route) => {
      const payload = JSON.parse(route.request().postData() || '{}');
      if (payload.type === 'copy_validate') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, jobId: 'job_cv_per_row', total: 2 })
        });
      }
      if (payload.type === 'copy_bulk') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, jobId: 'job_cb_per_row', total: 2 })
        });
      }
      return route.continue();
    });

    await page.route('**/api/bom/jobs/job_cv_per_row', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          job: {
            id: 'job_cv_per_row',
            jobId: 'job_cv_per_row',
            type: 'copy_validate',
            status: 'COMPLETED',
            progress_percent: 100,
            total: 2,
            results: [
              { id: 1, sourceMaterial: 'A1BH0214C', sourcePlant: '1010', sourceUsage: '1', sourceAltBom: '01', targetMaterial: 'A1BH0214C', targetPlant: '1001', targetUsage: '1', targetAltBom: '02', componentCount: 8, status: 'VALID', message: 'Ready' },
              { id: 2, sourceMaterial: 'B2CH0315D', sourcePlant: '1010', sourceUsage: '1', sourceAltBom: '01', targetMaterial: 'B2CH0315D', targetPlant: '1001', targetUsage: '1', targetAltBom: '02', componentCount: 4, status: 'VALID', message: 'Ready' }
            ]
          }
        })
      });
    });

    await page.route('**/api/bom/jobs/job_cb_per_row', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          job: {
            id: 'job_cb_per_row',
            jobId: 'job_cb_per_row',
            type: 'copy_bulk',
            status: 'COMPLETED',
            progress_percent: 100,
            total: 2,
            successCount: 2,
            failedCount: 0,
            results: [
              {
                id: 1,
                sourceMaterial: 'a1bh0214c',
                sourcePlant: '1010',
                sourceUsage: '1',
                sourceAltBom: '01',
                targetMaterial: 'a1bh0214c',
                targetPlant: '1001',
                targetUsage: '1',
                targetAltBom: '02',
                bomNumber: '00112233',
                componentCount: 8,
                status: 'SUCCESS',
                message: 'Full hierarchy copied.',
                hierarchy: [
                  { level: 1, material: 'sub123', plant: '1001', usage: '1', alternative: '01', componentCount: 5, status: 'COPIED' },
                  { level: 0, material: 'a1bh0214c', plant: '1001', usage: '1', alternative: '02', componentCount: 3, status: 'COPIED' }
                ],
                variantCopy: {
                  copiedItems: [
                    { material: 'sub123', alternative: '01', item: '0020', component: 'comp_z', count: 2 },
                    { material: 'a1bh0214c', alternative: '02', item: '0010', component: 'sub123', count: 3 }
                  ],
                  failedItems: [],
                  skippedItems: [],
                  totalRowsCopied: 5
                }
              },
              {
                id: 2,
                sourceMaterial: 'b2ch0315d',
                sourcePlant: '1010',
                sourceUsage: '1',
                sourceAltBom: '01',
                targetMaterial: 'b2ch0315d',
                targetPlant: '1001',
                targetUsage: '1',
                targetAltBom: '02',
                bomNumber: '00112244',
                componentCount: 4,
                status: 'SUCCESS',
                message: 'BOM copied successfully.'
              }
            ]
          }
        })
      });
    });

    await page.goto('/products/bom/copy/bulk', { waitUntil: 'networkidle' });
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: 'Batch_BOM_Copy.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: createSampleBulkCopyFile()
    });

    const continueBtn = page.getByRole('button', { name: /continue/i });
    if (await continueBtn.isVisible().catch(() => false)) {
      await continueBtn.click();
    }

    const validateBtn = page.locator('button.validate-with-sap-btn');
    await validateBtn.scrollIntoViewIfNeeded();
    await validateBtn.click();
    const copyBomsBtn = page.getByRole('button', { name: /Copy BOMs/i }).first();
    await expect(copyBomsBtn).toBeEnabled({ timeout: 5000 });
    await copyBomsBtn.click();

    const confirmBtn = page.locator('[role="dialog"] button:has-text("Copy"), [role="dialog"] button:has-text("Confirm")').first();
    await expect(confirmBtn).toBeVisible({ timeout: 5000 });
    await confirmBtn.click();

    await expect(page.getByTestId('bulk-execution-results')).toBeVisible({ timeout: 10000 });

    const row0 = page.getByTestId('execution-row-0');
    await expect(row0.getByTestId('bulk-copy-route')).toContainText('A1BH0214C');
    const bomsCreated0 = row0.getByTestId('bulk-boms-created-table');
    await expect(bomsCreated0).toBeVisible();
    // Root first: level 0 A1BH0214C before level 1 SUB123
    await expect(bomsCreated0.locator('tbody tr').nth(0).locator('td').nth(0)).toHaveText('0');
    await expect(bomsCreated0.locator('tbody tr').nth(0).locator('td').nth(1)).toHaveText('A1BH0214C');
    await expect(bomsCreated0.locator('tbody tr').nth(1).locator('td').nth(0)).toHaveText('1');
    await expect(bomsCreated0.locator('tbody tr').nth(1).locator('td').nth(1)).toHaveText('SUB123');

    // Variant data sorted by BOM then Item with uppercase BOM column
    const varRows0 = row0.locator('[data-testid="bulk-variant-table-wrap"] tbody tr');
    await expect(varRows0).toHaveCount(2);
    await expect(varRows0.nth(0).locator('td').nth(0)).toHaveText('A1BH0214C / 02');
    await expect(varRows0.nth(1).locator('td').nth(0)).toHaveText('SUB123 / 01');

    // Zero horizontal page scroll on both desktop & phone
    const hasPageOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(hasPageOverflow).toBe(false);
  });
});
