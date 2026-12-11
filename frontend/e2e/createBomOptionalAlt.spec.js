import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

async function assertNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  expect(overflow).toBe(false);
}

async function setupOptionalAltMocks(page, initialOptions = {}) {
  const opts = {
    nextAlt: '04',
    createdAlt: '04',
    noFreeAlternative: false,
    rejectTypedExisting: false,
    ...initialOptions
  };

  await setupMocks(page, { authenticated: true });

  await page.route('**/api/bom/variant-capability**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: false, canSaveVariants: false, canCopyVariants: false })
    })
  );

  await page.route('**/api/materials/**', async (route) => {
    const url = route.request().url().toUpperCase();
    if (url.includes('SEARCH')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: [{ matnr: 'A1PSB001B', maktx: 'School Shoes', meins: 'EA' }] })
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { matnr: 'A1PSB001B', maktx: 'School Shoes', meins: 'EA' } })
    });
  });

  await page.route('**/api/plants**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: [{ werks: '1010', name1: 'Plant 1010' }] })
    })
  );

  const requests = { preflightBodies: [], altLookups: [], createBodies: [] };

  await page.route('**/api/bom/alternatives', async (route) => {
    const body = route.request().postDataJSON() || {};
    requests.altLookups.push(body);
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        bomExists: !opts.noFreeAlternative && opts.nextAlt !== '01',
        material: body.material || 'A1PSB001B',
        plant: body.plant || '1010',
        bomUsage: body.bomUsage || '1',
        alternatives: [],
        availableAlternatives: opts.noFreeAlternative ? ['99'] : [],
        nextAvailableAlternative: opts.noFreeAlternative ? null : opts.nextAlt,
        noFreeAlternative: opts.noFreeAlternative
      })
    });
  });

  await page.route('**/api/bom/create-preflight', async (route) => {
    const body = route.request().postDataJSON() || {};
    const bom = body.bom || (body.boms || [])[0] || {};
    requests.preflightBodies.push(bom);

    if (opts.rejectTypedExisting && bom.alternativeBom) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          readyCount: 0,
          skippedCount: 1,
          invalidCount: 0,
          boms: [
            {
              ...bom,
              status: 'Already exists - skipped',
              reason: `BOM Alternative ${bom.alternativeBom} already exists in plant ${bom.plant || '1010'} (STLAN=${bom.bomUsage || '1'}) — skipped (strict no-overwrite)`,
              errors: [],
              warnings: []
            }
          ]
        })
      });
    }

    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        readyCount: 1,
        skippedCount: 0,
        invalidCount: 0,
        boms: [
          {
            ...bom,
            baseUnit: 'EA',
            status: 'Ready',
            errors: [],
            warnings: []
          }
        ]
      })
    });
  });

  await page.route('**/api/bom/create-single', async (route) => {
    const body = route.request().postDataJSON() || {};
    const bom = body.bom || {};
    requests.createBodies.push(bom);
    const actualAlt = String(bom.alternativeBom || '').trim() || opts.createdAlt;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        verified: true,
        status: 'SUCCESS',
        bomNumber: '00001999',
        alternativeBom: actualAlt,
        material: bom.material || 'A1PSB001B',
        plant: bom.plant || '1010',
        message: `BOM ${bom.material || 'A1PSB001B'} (Alt ${actualAlt}) created and 100% verified.`,
        discrepancies: []
      })
    });
  });

  return { requests, opts };
}

test.describe('Create BOM Optional Alternative BOM', () => {
  test('creates BOM without typing Alternative BOM (auto preview & result)', async ({ page }) => {
    const { requests } = await setupOptionalAltMocks(page, { nextAlt: '04', createdAlt: '04' });

    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    const altInput = page.locator('#createBomAlt');
    await expect(altInput).toBeVisible();

    // 1. Starts empty with "Auto (next free)" placeholder and NO required asterisk
    await expect(altInput).toHaveValue('');
    await expect(altInput).toHaveAttribute('placeholder', 'Auto (next free)');
    const labelText = await page.locator('label[for="createBomAlt"]').innerText();
    expect(labelText.includes('*')).toBe(false);
    await expect(page.locator('label[for="createBomAlt"] .rx-field-required')).toHaveCount(0);

    // Fill required fields ONLY (leave Alternative BOM empty)
    await page.locator('#createBomMaterial').fill('A1PSB001B');
    await page.locator('#createBomPlant').fill('1010');
    await page.locator('#createBomBaseQty').fill('10');
    const firstRow = page.locator('.rx-components-table tbody tr').first();
    await firstRow.getByLabel('Component 1', { exact: true }).fill('D4PSB001B');
    await firstRow.getByLabel('Quantity 1', { exact: true }).fill('2');
    await firstRow.getByLabel('Storage location 1', { exact: true }).fill('0001');

    await assertNoHorizontalOverflow(page);

    // 2. Validate Master Data passes cleanly with empty alternative
    await page.getByRole('button', { name: 'Validate Master Data' }).click();
    const previewBtn = page.getByRole('button', { name: 'Preview & Create BOM' });
    await expect(previewBtn).toBeEnabled({ timeout: 8000 });
    expect(requests.preflightBodies[0].alternativeBom).toBe('');

    // 3. Review popup fetches fresh alternatives lookup and shows preview + note
    await previewBtn.click();
    const modal = page.locator('.confirm-bom-creation-modal-card, [role="dialog"]').first();
    await expect(modal).toBeVisible();
    expect(requests.altLookups.length).toBeGreaterThanOrEqual(1);
    expect(requests.altLookups[requests.altLookups.length - 1].skipCache).toBe(true);
    await expect(page.getByTestId('confirm-detail-alternative')).toHaveText('Auto (next free: 04)');
    await expect(page.getByTestId('confirm-auto-alt-note')).toContainText('Alternative BOM: Auto (next free: 04)');
    await expect(page.getByTestId('confirm-auto-alt-note')).toContainText('The final number is assigned when the BOM is created');
    await assertNoHorizontalOverflow(page);

    // Clicking outside Review popup must NOT close it
    await page.mouse.click(5, 5);
    await expect(modal).toBeVisible();

    // Submit and check Result screen shows actually assigned alternative 04
    await page.getByRole('button', { name: 'Confirm & Create' }).click();
    await expect(page.getByTestId('create-result-alternative')).toHaveText('04');
    await expect(page.locator('text=Created Alternative 04 for A1PSB001B')).toBeVisible();
    expect(requests.createBodies[0].alternativeBom).toBe('');
    await assertNoHorizontalOverflow(page);
  });

  test('typed alternative keeps existing behavior & 99 limit blocks Confirm in review popup', async ({ page }) => {
    const { requests, opts } = await setupOptionalAltMocks(page, { rejectTypedExisting: true });

    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await page.locator('#createBomMaterial').fill('A1PSB001B');
    await page.locator('#createBomPlant').fill('1010');
    await page.locator('#createBomAlt').fill('02');
    await page.locator('#createBomBaseQty').fill('10');
    const firstRow = page.locator('.rx-components-table tbody tr').first();
    await firstRow.getByLabel('Component 1', { exact: true }).fill('D4PSB001B');
    await firstRow.getByLabel('Quantity 1', { exact: true }).fill('2');
    await firstRow.getByLabel('Storage location 1', { exact: true }).fill('0001');

    // Typed existing alternative -> skipped in preflight (Preview & Create stays disabled)
    await page.getByRole('button', { name: 'Validate Master Data' }).click();
    await expect(page.locator('text=/already exists/i').first()).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole('button', { name: 'Preview & Create BOM' })).toBeDisabled();
    expect(requests.preflightBodies[0].alternativeBom).toBe('02');

    // Now test 99 limit in Review popup when field is empty
    await page.locator('#createBomAlt').fill('');
    opts.rejectTypedExisting = false;
    opts.noFreeAlternative = true;
    await page.getByRole('button', { name: 'Validate Master Data' }).click();
    const previewBtn = page.getByRole('button', { name: 'Preview & Create BOM' });
    await expect(previewBtn).toBeEnabled({ timeout: 8000 });
    await previewBtn.click();

    await expect(page.getByTestId('confirm-auto-alt-note')).toContainText(/no free alternative/i);
    await expect(page.getByRole('button', { name: 'Confirm & Create' })).toBeDisabled();
  });
});
