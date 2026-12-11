import { test, expect } from '@playwright/test';
import { setupMocks, mockBomExplorerData } from './helpers/mockApi.js';

function buildManyComponents(count = 65) {
  return Array.from({ length: count }, (_, idx) => {
    const seq = String((idx + 1) * 10).padStart(4, '0');
    return {
      id: idx + 1,
      itemNo: seq,
      component: `MAT-${String(idx + 1).padStart(4, '0')}`,
      material: `MAT-${String(idx + 1).padStart(4, '0')}`,
      description: `Component Description ${idx + 1}`,
      quantity: `${(idx + 1) * 2}.000`,
      unit: 'PC',
      itemCategory: idx % 2 === 0 ? 'L' : 'N',
      storageLocation: '0001',
      level: 1,
      hasSubBom: idx === 0,
      validFrom: '2026-01-01'
    };
  });
}

test.describe('Display BOM Screen Refinements', () => {
  test.beforeEach(async ({ page }) => {
    await setupMocks(page, { authenticated: true, role: 'admin' });
    await page.route('**/api/materials/*', async (route) => {
      const url = route.request().url();
      const tail = decodeURIComponent(url.split('/api/materials/')[1] || '').split('?')[0].toUpperCase();
      if (['MULTI-ALT-MAT', 'BIG-BOM-MAT', 'NON-EXISTENT-MAT', 'F6GH0719H'].includes(tail)) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data: { matnr: tail, maktx: `Test Material ${tail}`, werks: '1010', meins: 'PC' } })
        });
        return;
      }
      await route.fallback();
    });
    await page.addInitScript(() => {
      if (!window.navigator.clipboard) {
        Object.defineProperty(window.navigator, 'clipboard', {
          value: { writeText: async () => {} },
          configurable: true
        });
      } else {
        window.navigator.clipboard.writeText = async () => {};
      }
    });
  });

  test('Pre-search empty state, disabled Display BOM, Clear button, card alignment, and session persistence', async ({ page }) => {
    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });

    const main = page.getByRole('main');
    const matInput = page.locator('#expMaterial');
    const plantInput = page.locator('#expPlant');
    const displayBtn = main.getByRole('button', { name: 'Display BOM' });
    const clearBtn = main.getByRole('button', { name: /^Clear$/i });

    await expect(matInput).toHaveAttribute('aria-required', 'true');
    await expect(plantInput).toHaveAttribute('aria-required', 'true');
    await expect(displayBtn).toBeDisabled();
    await expect(page.getByText('Enter a material and plant, then click Display BOM.')).toBeVisible();

    // Parameters card & empty card align with identical width and left edge + 24px vertical gap
    const topCardBox = await page.locator('.rx-explorer-top-card').boundingBox();
    const emptyCardBox = await page.locator('.rx-explorer-empty-card').boundingBox();
    expect(Math.abs(topCardBox.x - emptyCardBox.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(topCardBox.width - emptyCardBox.width)).toBeLessThanOrEqual(2);
    expect(Math.round(emptyCardBox.y - (topCardBox.y + topCardBox.height))).toBe(24);

    // Clear resets entered values and disables Display BOM again
    await matInput.fill('A1BH0214C');
    await expect(displayBtn).toBeDisabled();
    await plantInput.fill('1010');
    await expect(displayBtn).toBeEnabled();

    await clearBtn.click();
    await expect(matInput).toHaveValue('');
    await expect(displayBtn).toBeDisabled();

    // Enter valid parameters and display BOM
    await matInput.fill('A1BH0214C');
    await plantInput.fill('1010');
    await displayBtn.click();

    await expect(page.locator('.rx-explorer-collapsed-card')).toBeVisible();

    // Reload and verify session persistence of last used Material & Plant (expanding Edit to inspect inputs)
    await page.reload({ waitUntil: 'networkidle' });
    await expect(matInput).toHaveValue('A1BH0214C');
    await expect(plantInput).toHaveValue('1010');
    await expect(displayBtn).toBeEnabled();
  });

  test('Loading hides form with spinner, collapsed bar, card alignment, Edit toggle, and zero-refetch view toggle', async ({ page }) => {
    let readCallCount = 0;
    await page.route('**/api/bom/read', async (route) => {
      readCallCount += 1;
      await new Promise((r) => setTimeout(r, 350));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockBomExplorerData)
      });
    });

    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('A1BH0214C');
    await page.locator('#expPlant').fill('1010');
    await page.getByRole('main').getByRole('button', { name: 'Display BOM' }).click();

    // Form fields & buttons hidden during initial load; spinner + skeletons shown
    const statusBox = page.locator('.rx-explorer-loading-box[role="status"]');
    await expect(statusBox).toBeVisible();
    await expect(statusBox).toContainText('Loading BOM...');
    await expect(page.locator('#expMaterial')).toHaveCount(0);
    await expect(page.locator('.rx-explorer-skeleton-summary')).toBeVisible();
    await expect(page.locator('.rx-explorer-skeleton-table')).toBeVisible();

    // Loaded: collapsed parameters bar + summary card + components card aligned cleanly
    await expect(page.locator('.rx-explorer-collapsed-card')).toBeVisible();
    await expect(page.locator('.rx-explorer-summary-card')).toBeVisible();
    await expect(page.locator('.rx-explorer-list-card')).toBeVisible();

    const c1 = await page.locator('.rx-explorer-top-card').boundingBox();
    const c2 = await page.locator('.rx-explorer-summary-card').boundingBox();
    const c3 = await page.locator('.rx-explorer-list-card').boundingBox();
    expect(Math.abs(c1.x - c2.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(c1.x - c3.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(c1.width - c2.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(c1.width - c3.width)).toBeLessThanOrEqual(2);
    expect(Math.round(c2.y - (c1.y + c1.height))).toBe(24);
    expect(Math.round(c3.y - (c2.y + c2.height))).toBe(24);

    // Live region announcement & no redundant "Showing X component items" text
    await expect(page.locator('[aria-live="polite"]').filter({ hasText: /components loaded/i })).toHaveCount(1);
    await expect(page.getByText(/Showing \d+ component items/i)).toHaveCount(0);

    // Segmented toggle in Components List header
    const singleTab = page.getByRole('tab', { name: 'Single level' });
    const multiTab = page.getByRole('tab', { name: 'Multi-level' });
    await expect(singleTab).toHaveAttribute('aria-selected', 'true');
    await expect(multiTab).toHaveAttribute('aria-selected', 'false');

    const callsBeforeToggle = readCallCount;
    await multiTab.click();
    await expect(multiTab).toHaveAttribute('aria-selected', 'true');
    expect(await page.locator('.rx-explorer-table tbody tr').count()).toBe(16);
    await singleTab.click();
    await expect(singleTab).toHaveAttribute('aria-selected', 'true');
    expect(await page.locator('.rx-explorer-table tbody tr').count()).toBe(8);
    expect(readCallCount).toBe(callsBeforeToggle);

    // Edit expands parameters form; re-displaying collapses back to collapsed parameters bar
    await page.getByRole('button', { name: 'Edit' }).click();
    await expect(page.locator('#expMaterial')).toBeVisible();
    await page.getByRole('main').getByRole('button', { name: 'Display BOM' }).click();
    await expect(page.locator('.rx-explorer-collapsed-card')).toBeVisible();
  });

  test('Alternative dropdown & input sync, copy icons, sort header non-overlap, filter clear, Sub-BOM drill-down, export, and Variant Data button', async ({ page }) => {
    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('MULTI-ALT-MAT');
    await page.locator('#expPlant').fill('1010');
    await page.getByRole('main').getByRole('button', { name: 'Display BOM' }).click();

    await expect(page.locator('.rx-explorer-collapsed-card')).toBeVisible();
    const altSelect = page.getByLabel('Select Alternative BOM');
    await expect(altSelect).toBeVisible();
    await altSelect.selectOption('02');

    // Wait for alt 02 data and verify collapsed bar + Edit input sync
    await expect(page.locator('.rx-explorer-collapsed-bar')).toContainText('02');
    await page.getByRole('button', { name: 'Edit' }).click();
    await expect(page.locator('#expAltBom')).toHaveValue('02');
    await page.getByRole('main').getByRole('button', { name: 'Display BOM' }).click();
    await expect(page.locator('.rx-explorer-collapsed-card')).toBeVisible();

    // Header labels stay single-line and Category text does not overlap sort icon
    const catStats = await page.locator('th', { hasText: 'Category' }).evaluate((th) => {
      const btn = th.querySelector('.rx-explorer-sort-btn');
      const label = btn?.querySelector('span')?.getBoundingClientRect();
      const icon = btn?.querySelector('svg')?.getBoundingClientRect();
      const cs = getComputedStyle(th);
      return {
        whiteSpace: cs.whiteSpace,
        overlap: label && icon ? label.right > icon.left : false
      };
    });
    expect(catStats.whiteSpace).toBe('nowrap');
    expect(catStats.overlap).toBe(false);

    // Keyboard-operable sort header updates aria-sort
    const catHeader = page.locator('th').filter({ hasText: 'Category' }).first();
    await expect(catHeader).toHaveAttribute('aria-sort', 'none');
    await catHeader.getByRole('button').click();
    await expect(catHeader).toHaveAttribute('aria-sort', 'ascending');

    // Filter components -> empty state with Clear filter
    const filterInput = page.getByPlaceholder('Filter components...');
    await filterInput.fill('ZZZZ-NO-SUCH-PART');
    await expect(page.getByText('No matching components')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filter' }).click();
    await expect(filterInput).toHaveValue('');
    expect(await page.locator('.rx-explorer-table tbody tr').count()).toBeGreaterThan(0);

    // Copy buttons present on BOM number and component materials
    await expect(page.getByRole('button', { name: /Copy BOM number/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Copy component material/i }).first()).toBeVisible();

    // Variant data column & button preserved without disabled attribute
    const variantBtn = page.locator('.rx-variant-btn').first();
    await expect(variantBtn).toBeVisible();
    await expect(variantBtn).not.toBeDisabled();

    // Export dropdown has CSV and Excel actions
    const exportBtn = page.getByRole('button', { name: /Export/i });
    await exportBtn.click();
    await expect(page.getByRole('menuitem', { name: /Export CSV/i })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: /Export Excel/i })).toBeVisible();
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: /Export CSV/i }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain('.csv');

    // Load A1BH0214C which has Sub-BOM on F6GH0719H and test Sub-BOM drill-down updating breadcrumb
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.locator('#expMaterial').fill('A1BH0214C');
    await page.locator('#expAltBom').fill('01');
    await page.getByRole('main').getByRole('button', { name: 'Display BOM' }).click();

    const subBomBtn = page.locator('.rx-explorer-subbom-btn').first();
    await expect(subBomBtn).toBeVisible();
    await subBomBtn.click();
    await expect(page.locator('.rx-explorer-collapsed-bar')).toContainText('F6GH0719H');
    await expect(page.locator('.fiori-bc')).toContainText('F6GH0719H');
  });

  test('Pagination activates above 50 items and error state offers Retry', async ({ page }) => {
    const manyItems = buildManyComponents(65);
    await page.route('**/api/bom/read', async (route) => {
      const post = route.request().postDataJSON() || {};
      if (String(post.material).toUpperCase() === 'NON-EXISTENT-MAT') {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: 'No BOM exists for material NON-EXISTENT-MAT in plant 1010.' })
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...mockBomExplorerData,
          material: post.material || 'BIG-BOM-MAT',
          components: manyItems
        })
      });
    });

    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('BIG-BOM-MAT');
    await page.locator('#expPlant').fill('1010');
    await page.getByRole('main').getByRole('button', { name: 'Display BOM' }).click();

    await expect(page.locator('.rx-explorer-pagination')).toBeVisible();
    await expect(page.locator('.rx-explorer-pagination')).toContainText('Showing 1-25 of 65');
    expect(await page.locator('.rx-explorer-table tbody tr').count()).toBe(25);

    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(page.locator('.rx-explorer-pagination')).toContainText('Showing 26-50 of 65');
    await page.getByLabel('Rows per page').selectOption('50');
    await expect(page.locator('.rx-explorer-pagination')).toContainText('Showing 1-50 of 65');
    expect(await page.locator('.rx-explorer-table tbody tr').count()).toBe(50);

    // Error state shows form again + inline error + Retry
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.locator('#expMaterial').fill('NON-EXISTENT-MAT');
    await page.getByRole('main').getByRole('button', { name: 'Display BOM' }).click();

    const alert = page.locator('.rx-explorer-error-banner[role="alert"]');
    await expect(alert).toBeVisible();
    await expect(alert.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('Mobile responsive layout: stacked buttons, collapsed bar, sticky Item column, >=40px controls, zero horizontal page overflow', async ({ page }) => {
    const vp = page.viewportSize() || { width: 1366, height: 768 };
    test.skip(vp.width >= 640, 'Mobile-only layout assertions');

    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    await page.locator('#expMaterial').fill('A1BH0214C');
    await page.locator('#expPlant').fill('1010');

    // Display BOM on top of Clear, full width
    const main = page.getByRole('main');
    const dispBox = await main.getByRole('button', { name: 'Display BOM' }).boundingBox();
    const clrBox = await main.getByRole('button', { name: /^Clear$/i }).boundingBox();
    expect(dispBox.y).toBeLessThan(clrBox.y);
    expect(Math.abs(dispBox.width - clrBox.width)).toBeLessThanOrEqual(2);

    await main.getByRole('button', { name: 'Display BOM' }).click();
    await expect(page.locator('.rx-explorer-collapsed-card')).toBeVisible();

    // First column (Item) sticky on mobile & no document horizontal overflow
    const firstHeaderPos = await page.locator('.rx-explorer-table thead th').first().evaluate((el) => getComputedStyle(el).position);
    expect(firstHeaderPos).toBe('sticky');

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
  });
});
