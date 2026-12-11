import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

/**
 * Change BOM > Variant data: SAP-style "Deviation Quantity" screen shown in place of the
 * components table (not a popup), with Back. Edits are kept; Save waits for the SAP function.
 */
const colours = ['BLBL', 'RDRD'];
const sizes = ['0009', '0010', '0011'];
const headerVariants = colours.flatMap((c) => sizes.map((s) => ({ key: `H-${c}-${s}`, material: `A1BH0214C-${c}-${s}`, values: [c, s] })));
const componentVariants = colours.flatMap((c) => ['0001', ...sizes].map((s) => ({ key: `C-${c}-${s}`, material: `C3DH0416E-${c}-${s}`, values: [c, s] })));
const cells = {};
componentVariants.forEach((cv) => {
  cells[cv.key] = {};
  headerVariants.forEach((hv) => {
    if (cv.values[0] === hv.values[0] && cv.values[1] === hv.values[1]) cells[cv.key][hv.key] = '1.000';
  });
});

async function openChangeBom(page) {
  await setupMocks(page, { authenticated: true });
  await page.route('**/api/bom/variant-capability', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ success: true, isFashion: true, canCopyVariants: false, writers: [] })
  }));
  await page.route('**/api/bom/variants/matrix', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      success: true, isFashion: true, canSave: false,
      saveMessage: 'Saving deviation quantities needs the SAP function your team is preparing.',
      characteristics: ['PAIR COLOUR', 'PAIR SIZE'], headerVariants, componentVariants, cells
    })
  }));
  await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
  await page.locator('#chgMaterial').fill('A1BH0214C');
  await page.locator('#chgPlant').fill('1010');
  await page.locator('#btn-load-bom').click();
  await expect(page.locator('text=BOM Components').first()).toBeVisible({ timeout: 10000 });
}

test.describe('Change BOM: Variant data (Deviation Quantity screen)', () => {
  test('column, screen, filter, edits kept on Back, save waits for SAP function', async ({ page }) => {
    await openChangeBom(page);

    // New column before Action, with a variant button per existing row
    const headers = await page.locator('.rx-components-table thead th').allTextContents();
    const vIdx = headers.findIndex((h) => h.trim() === 'Variant data');
    expect(vIdx).toBeGreaterThan(-1);
    expect(headers[vIdx + 1].trim()).toBe('Action');
    const firstVariantBtn = page.locator('.rx-variant-btn').first();
    await expect(firstVariantBtn).toBeEnabled();

    // Opens as a screen (no dialog), with Back
    await firstVariantBtn.click();
    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);
    await expect(page.locator('.rx-components-table')).toHaveCount(0);
    await expect(screen.getByRole('heading', { name: 'Deviation Quantity' })).toBeVisible();
    await expect(screen.getByRole('heading', { name: 'Component Details' })).toBeVisible();
    await expect(screen.getByRole('heading', { name: 'Filter On Characteristics' })).toBeVisible();
    // Fields read like SAP: item without leading zeros, quantity with 3 decimals, header material in capitals
    await expect(screen.locator('#rx-dev-item')).toHaveValue(/^[1-9]\d*$/);
    await expect(screen.locator('#rx-dev-qty')).toHaveValue(/\.\d{3}$/);
    await expect(screen.locator('#rx-dev-hdr-mat')).toHaveValue('A1BH0214C');
    await expect(screen.locator('.rx-dev-grid thead th').nth(1)).toHaveText('BLBL|0009');
    await expect(screen.locator('.rx-dev-grid tbody th.rx-dev-rowhead').first()).toHaveText('BLBL|0001');
    await expect(screen.locator('.rx-dev-grid thead th')).toHaveCount(1 + headerVariants.length);
    await expect(screen.locator('.rx-dev-grid tbody tr')).toHaveCount(componentVariants.length);

    // Filter on a characteristic, then delete the filter
    await screen.locator('#rx-dev-hf-0').fill('RDRD');
    await screen.getByRole('button', { name: 'Apply Filter' }).click();
    await expect(screen.locator('.rx-dev-grid thead th')).toHaveCount(1 + sizes.length);
    await screen.getByRole('button', { name: 'Delete Filter' }).click();
    await expect(screen.locator('.rx-dev-grid thead th')).toHaveCount(1 + headerVariants.length);

    // Stored '1.000' renders as '1' (no trailing zeros); typing '1.00' is numerically equal (not marked changed)
    const cell = screen.locator('.rx-dev-grid tbody tr').first().locator('input.rx-dev-cell').first();
    const secondCell = screen.locator('.rx-dev-grid tbody tr').nth(1).locator('input.rx-dev-cell').first();
    await expect(secondCell).toHaveValue('1');
    await secondCell.fill('1.00');
    await expect(screen.locator('td.rx-dev-cell-changed')).toHaveCount(0);

    // Limit typing to 3 decimals, strip trailing zeros on blur, and highlight real numeric change
    await cell.fill('2.500');
    await expect(screen.locator('td.rx-dev-cell-changed')).toHaveCount(1);
    await cell.blur();
    await expect(cell).toHaveValue('2.5');
    await expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    // Back returns to the table; the edit is remembered for that item
    await screen.getByRole('button', { name: 'Back' }).first().click();
    await expect(page.locator('.rx-components-table')).toBeVisible();
    await expect(page.locator('.rx-variant-btn').first()).toHaveAttribute('data-has-edits', 'true');
    await page.locator('.rx-variant-btn').first().click();
    await expect(page.locator('td.rx-dev-cell-changed')).toHaveCount(1);

    // Esc also goes back
    await page.keyboard.press('Escape');
    await expect(page.locator('.rx-components-table')).toBeVisible();
  });

  test('no Variant data column on systems without Fashion', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
    await page.locator('#chgMaterial').fill('A1BH0214C');
    await page.locator('#chgPlant').fill('1010');
    await page.locator('#btn-load-bom').click();
    await expect(page.locator('text=BOM Components').first()).toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(400);
    await expect(page.locator('.rx-components-table thead th', { hasText: 'Variant data' })).toHaveCount(0);
  });

  test('plain component (item 0150) defaults, filter, undo, and review save payload with empty comp_var_matnr', async ({ page }) => {
    const all24 = ['BLBL', 'RDRD', 'TBTB'].flatMap((c) =>
      ['0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'].map((s) => ({
        key: `H-A1BH0214C-${c}-${s}`,
        material: `A1BH0214C-${c}-${s}`,
        values: [c, s]
      }))
    );

    let validatePayload = null;
    let savePayload = null;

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
        header: { bomNumber: '00001234', alternative: '41', baseQty: '1', baseUnit: 'PR' },
        components: [
          { item: '0150', itemNo: '0150', component: '11031877', description: 'Plain Adhesive Component', quantity: '0.018', unit: 'KG', itemCategory: 'L' }
        ]
      })
    }));
    await page.route('**/api/bom/variant-capability', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, canSaveVariants: true, canCopyVariants: true, writers: [] })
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
        headerVariants: all24,
        componentVariants: [{ key: 'C-11031877', material: '11031877', values: [] }],
        cells: {},
        messages: [{ type: 'W', code: '001', message: 'No entries in FSH_BOM_VD for STLNR 00001234' }]
      })
    }));
    await page.route('**/api/bom/variants/validate', async (r) => {
      validatePayload = r.request().postDataJSON();
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, results: [{ item: '0150', component: '11031877', status: 'VALID', message: 'Validation successful' }] })
      });
    });
    await page.route('**/api/bom/variants/save', async (r) => {
      savePayload = r.request().postDataJSON();
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, allSaved: true, savedCount: 1, failedCount: 0, results: [{ item: '0150', component: '11031877', status: 'SAVED', message: 'Saved' }] })
      });
    });

    await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
    await page.locator('#chgMaterial').fill('A1BH0214C');
    await page.locator('#chgPlant').fill('1012');
    await page.locator('#btn-load-bom').click();
    await expect(page.locator('.rx-components-table')).toBeVisible({ timeout: 10000 });

    await page.locator('.rx-variant-btn').first().click();
    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();

    // 1. Grid: 1 component × 24 header variants, neutral info replaces yellow FSH_BOM_VD warning
    await expect(screen.locator('.rx-dev-toolbar-info')).toContainText('1 component × 24 header variants');
    await expect(screen.getByTestId('no-stored-variants-info')).toContainText('No variant quantities stored for this item; default quantities apply');
    await expect(screen.locator('text=No entries in FSH_BOM_VD')).toHaveCount(0);
    await expect(screen.locator('text=has no variants')).toHaveCount(0);
    await expect(screen.locator('.rx-dev-grid tbody tr')).toHaveCount(1);
    await expect(screen.locator('.rx-dev-grid thead th')).toHaveCount(25);

    // 2. Default values (0.018) with no unit text inside cells (matches item unit KG), none marked changed
    const firstTd = screen.locator('.rx-dev-grid tbody tr').first().locator('td').first();
    await expect(firstTd).toHaveAttribute('data-cell-source', 'default');
    await expect(firstTd.locator('input.rx-dev-cell')).toHaveValue('0.018');
    await expect(firstTd.locator('.rx-dev-cell-unit')).toHaveCount(0);
    await expect(screen.locator('td.rx-dev-cell-changed')).toHaveCount(0);

    // Check 3-decimal typing cap and 9-character value fits without clipping
    const firstInput = firstTd.locator('input.rx-dev-cell');
    await firstInput.fill('12345.6789');
    await expect(firstInput).toHaveValue('12345.678');
    const clipped9Char = await firstInput.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(clipped9Char).toBe(false);
    await screen.getByRole('button', { name: 'Undo changes' }).click();

    // Check identical computed font properties across default, hover, focused, and changed states
    const defaultFont = await firstInput.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { family: s.fontFamily, size: s.fontSize, weight: s.fontWeight, style: s.fontStyle, variant: s.fontVariantNumeric };
    });
    expect(defaultFont.style).toBe('normal');
    await firstInput.hover();
    const hoverFont = await firstInput.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { family: s.fontFamily, size: s.fontSize, weight: s.fontWeight, style: s.fontStyle, variant: s.fontVariantNumeric };
    });
    await firstInput.focus();
    const focusFont = await firstInput.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { family: s.fontFamily, size: s.fontSize, weight: s.fontWeight, style: s.fontStyle, variant: s.fontVariantNumeric };
    });
    await firstInput.fill('0.025');
    await firstInput.blur();
    const changedFont = await firstInput.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { family: s.fontFamily, size: s.fontSize, weight: s.fontWeight, style: s.fontStyle, variant: s.fontVariantNumeric };
    });
    expect(hoverFont).toEqual(defaultFont);
    expect(focusFont).toEqual(defaultFont);
    expect(changedFont).toEqual(defaultFont);
    await screen.getByRole('button', { name: 'Undo changes' }).click();

    // Check no text clipping in cells or headers
    const clippedCount = await page.evaluate(() => {
      const els = [...document.querySelectorAll('.rx-dev-grid thead th, .rx-dev-grid .rx-dev-rowhead, .rx-dev-grid input.rx-dev-cell, .rx-dev-grid .rx-dev-cell-unit')];
      return els.filter((el) => el.scrollWidth > el.clientWidth + 1).length;
    });
    expect(clippedCount).toBe(0);

    // 3. Apply Filter (PAIR COLOUR = BLBL) & Delete Filter
    await screen.locator('#rx-dev-hf-0').fill('BLBL');
    await screen.getByRole('button', { name: 'Apply Filter' }).click();
    await expect(screen.locator('.rx-dev-grid thead th')).toHaveCount(9);
    await screen.getByRole('button', { name: 'Delete Filter' }).click();
    await expect(screen.locator('.rx-dev-grid thead th')).toHaveCount(25);

    // 4. Edit one cell then Undo changes
    const firstCellInput = firstTd.locator('input.rx-dev-cell');
    await firstCellInput.fill('0.025');
    await expect(screen.locator('td.rx-dev-cell-changed')).toHaveCount(1);
    await screen.getByRole('button', { name: 'Undo changes' }).click();
    await expect(screen.locator('td.rx-dev-cell-changed')).toHaveCount(0);
    await expect(firstCellInput).toHaveValue('0.018');

    // 5. Re-edit one cell, open Review (IV_TEST runs), confirm Save with comp_var_matnr empty
    await firstCellInput.fill('0.025');
    await screen.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('[role="dialog"]')).toBeVisible({ timeout: 5000 });
    await expect.poll(() => validatePayload).not.toBeNull();
    expect(validatePayload.items[0].changedRows).toEqual([
      { variant_matnr: 'A1BH0214C-BLBL-0006', comp_var_matnr: '', dev_menge: '0.025', meins: 'KG' }
    ]);

    await page.getByRole('button', { name: /confirm/i }).first().click();
    await expect.poll(() => savePayload).not.toBeNull();
    expect(savePayload.items[0].changedRows).toEqual([
      { variant_matnr: 'A1BH0214C-BLBL-0006', comp_var_matnr: '', dev_menge: '0.025', meins: 'KG' }
    ]);
  });

  test('shows header has no variants message only when header has no variants', async ({ page }) => {
    await setupMocks(page, { authenticated: true });
    await page.route('**/api/bom/variant-capability', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, canSaveVariants: false, writers: [] })
    }));
    await page.route('**/api/bom/variants/matrix', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        success: true, isFashion: true, canSave: false, isPlainComponent: true,
        characteristics: [], headerVariants: [], componentVariants: [], cells: {}
      })
    }));
    await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
    await page.locator('#chgMaterial').fill('PLAINHDR');
    await page.locator('#chgPlant').fill('1012');
    await page.locator('#btn-load-bom').click();
    await expect(page.locator('.rx-components-table')).toBeVisible({ timeout: 10000 });
    await page.locator('.rx-variant-btn').first().click();
    const screen = page.getByTestId('variant-deviation-screen');
    await expect(screen).toBeVisible();
    await expect(screen).toContainText('The header material has no variants in SAP.');
  });
});
