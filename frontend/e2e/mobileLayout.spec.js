import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';
import { createSampleBulkCreateFile } from './helpers/sampleFiles.js';

/**
 * Phone layout guard (runs on the 390x844 and 360x740 projects).
 * Nothing may stick out past the screen edge unless it sits inside a sideways-scrolling box
 * (wide tables scroll; root "overflow-x: hidden" would only hide the problem, so it doesn't count).
 */
const PHONE = ['390x844', '360x740'];

async function stickingOut(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const inScroller = (el) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (/(auto|scroll)/.test(getComputedStyle(p).overflowX) && p.getBoundingClientRect().right <= vw + 1) return true;
      }
      return false;
    };
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      if (el.closest('.rx-sidebar:not(.rx-sidebar-mobile-open)')) continue;
      // Text deliberately shortened with "…" inside a clipping box is fine
      if (el.closest('[style*="ellipsis"], .truncate') && !inScroller(el)) continue;
      if ((r.right > vw + 1 || r.left < -1) && !inScroller(el)) {
        out.push(`${el.tagName.toLowerCase()}.${String(el.className || '').trim().split(/\s+/).slice(0, 2).join('.')} [${Math.round(r.left)}..${Math.round(r.right)}]`);
      }
    }
    return out.slice(0, 8);
  });
}

test.describe('Phone layout', () => {
  test.beforeEach(async ({ page }, info) => {
    test.skip(!PHONE.includes(info.project.name), 'Phone widths only');
    page.setDefaultTimeout(10000);
    await setupMocks(page, { authenticated: true, role: 'admin' });
  });

  test('every page fits the screen; header shows logo, search, avatar and server', async ({ page }) => {
    test.setTimeout(120000);
    const pages = [
      '/home', '/products/bom', '/products/bom/create/single', '/products/bom/create/bulk',
      '/products/bom/copy/single', '/products/bom/copy/bulk', '/products/bom/change/single',
      '/products/bom/display', '/products/bom/validate', '/products/bom/delete',
      '/my-servers', '/my-activity', '/admin/users', '/admin/servers', '/admin/allowlist', '/admin/logs/audit'
    ];
    for (const url of pages) {
      await page.goto(url, { waitUntil: 'networkidle' });
      expect(await stickingOut(page), `${url} sticks out`).toEqual([]);
    }

    // Header: two rows; the logo keeps its width (it was squeezed to 0 and slid under the search button)
    const logo = await page.locator('.sap-brand-logo-img').boundingBox();
    const search = await page.locator('.rx-topbar-search-btn').boundingBox();
    expect(logo.width).toBeGreaterThan(80);
    expect(logo.x + logo.width).toBeLessThanOrEqual(search.x);
    const server = await page.locator('.sap-system-select-wrapper').boundingBox();
    expect(server.y).toBeGreaterThan(logo.y + logo.height - 1);
  });

  test('My Servers default radio stays round', async ({ page }) => {
    await page.goto('/my-servers', { waitUntil: 'networkidle' });
    const box = await page.locator('button.rx-default-radio').first().boundingBox();
    expect(Math.abs(box.width - box.height)).toBeLessThanOrEqual(1);
  });

  test('Restrict Value Range popup fits; fields full width under their labels', async ({ page }) => {
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await page.locator('#createBomMaterial').locator('..').locator('button.rx-value-help-btn, button[aria-label="Search help"]').first().click();
    const dialog = page.locator('.sap-restrict-modal-dialog, .sap-restrict-dialog').first();
    await expect(dialog).toBeVisible();
    expect(await stickingOut(page)).toEqual([]);
    const label = await page.locator('.sap-restrict-field-label').first().boundingBox();
    const input = await page.locator('.sap-restrict-input').first().boundingBox();
    expect(input.y).toBeGreaterThan(label.y + label.height - 1);
    await expect(page.locator('.sap-restrict-checkbox')).toBeInViewport();
  });

  test('Create BOM: Add Component sits inside its header; short table has no empty block', async ({ page }) => {
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    const btn = page.getByRole('button', { name: /Add Component/ });
    const header = page.locator('[data-testid="rx-card-header"]', { has: btn });
    const b = await btn.boundingBox();
    const h = await header.boundingBox();
    expect(b.y + b.height).toBeLessThanOrEqual(h.y + h.height + 1);
    const box = await page.locator('.rx-components-table-container').boundingBox();
    const table = await page.locator('.rx-components-table-container table').boundingBox();
    expect(box.height - table.height).toBeLessThanOrEqual(4);
  });

  test('Bulk preview table scrolls sideways with full values', async ({ page }) => {
    await page.goto('/products/bom/create/bulk', { waitUntil: 'networkidle' });
    await page.locator('input[type="file"]').first().setInputFiles({ name: 'Batch_BOM_Create.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: createSampleBulkCreateFile() });
    await page.locator('button:has-text("Continue")').first().click();
    const table = page.locator('.preflight-preview-table');
    await expect(table).toBeVisible();
    const widths = await table.evaluate((t) => ({ table: t.scrollWidth, box: t.parentElement.clientWidth }));
    expect(widths.table).toBeGreaterThan(widths.box);
    // No cell is cut short with "…"
    const clipped = await table.locator('tbody td').evaluateAll((tds) => tds.filter((td) => td.scrollWidth > td.clientWidth + 1).length);
    expect(clipped).toBe(0);
  });

  test('Copy result and Validate error panel fit the screen', async ({ page }) => {
    await page.goto('/products/bom/copy/single', { waitUntil: 'networkidle' });
    await page.fill('#sourceMaterial', 'A1BH0214C');
    await page.fill('#sourcePlant', '1010');
    await page.fill('#targetMaterial', 'A1BH0214C');
    await page.fill('#targetPlant', '1001');
    await page.getByRole('button', { name: /proceed/i }).first().click();
    await page.getByRole('button', { name: /confirm copy bom/i }).click();
    await expect(page.locator('.rx-copy-result')).toBeVisible();
    await expect(page.locator('.rx-copy-result-title')).not.toContainText('Checking', { timeout: 15000 });
    expect(await stickingOut(page), 'Copy result').toEqual([]);

    await page.route('**/api/bom/validate-source', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ success: false, errorCode: 'ALTERNATIVE_NOT_FOUND', message: 'Alternative 60 does not exist for this BOM. Available alternatives: 01, 02, 03.', availableAlternatives: ['01', '02', '03'] })
    }));
    await page.goto('/products/bom/validate', { waitUntil: 'networkidle' });
    await page.fill('#valMaterial', 'A1BH0214C');
    await page.fill('#valPlant', '1010');
    await page.fill('#valAlternativeBom', '60');
    await page.getByRole('button', { name: /validate in sap/i }).click();
    await expect(page.getByTestId('validate-error')).toBeVisible({ timeout: 20000 });
    expect(await stickingOut(page), 'Validate error panel').toEqual([]);
  });

  test('Delete review and Deviation Quantity screen fit the screen', async ({ page }) => {
    await page.goto('/products/bom/delete', { waitUntil: 'networkidle' });
    await page.fill('#delMaterial', 'A1BH0214C');
    if (await page.locator('#delPlant').isVisible()) await page.fill('#delPlant', '1010');
    if (await page.locator('#delAlternativeBom').isVisible()) await page.fill('#delAlternativeBom', '01');
    await page.getByRole('button', { name: /proceed/i }).first().click();
    await expect(page.locator('.sap-confirm-card')).toBeVisible();
    expect(await stickingOut(page)).toEqual([]);

    await page.route('**/api/bom/variant-capability', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, isFashion: true, canCopyVariants: false, writers: [] }) }));
    await page.route('**/api/bom/variants/matrix', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ success: true, isFashion: true, canSave: false, characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
        headerVariants: [{ key: 'H-1', material: 'A1BH0214C-BLBL0009', values: ['BLBL', '0009'] }],
        componentVariants: [{ key: 'C-1', material: 'C3DH0416E-BLBL0009', values: ['BLBL', '0009'] }], cells: {} })
    }));
    await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
    await page.fill('#chgMaterial', 'A1BH0214C');
    await page.fill('#chgPlant', '1010');
    await page.locator('#btn-load-bom').click();
    await expect(page.locator('.rx-components-table')).toBeVisible();
    expect(await stickingOut(page), 'Change BOM summary bar').toEqual([]);
    await page.locator('.rx-variant-btn').first().click();
    await expect(page.getByTestId('variant-deviation-screen')).toBeVisible();
    expect(await stickingOut(page), 'Deviation Quantity screen').toEqual([]);
  });
});
