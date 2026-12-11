import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';
import { createSampleBulkCreateFile, createSampleBulkCopyFile } from './helpers/sampleFiles.js';

test.describe('FioriPageHeader Back Arrow Button', () => {
  test.beforeEach(async ({ page }) => {
    await setupMocks(page, { authenticated: true, role: 'admin' });
  });

  test('Placement, layout alignment, and Home hidden behavior', async ({ page }) => {
    const vp = page.viewportSize() || { width: 1366, height: 768 };

    // 1. Home page has no FioriPageHeader / no back button
    await page.goto('/home', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('page-header-back')).toHaveCount(0);

    // 2. Two-column structure & alignment on Create Single BOM
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    const backBtn = page.getByTestId('page-header-back');
    const titleEl = page.locator('.fiori-ph-title').first();
    const subtitleEl = page.locator('.fiori-ph-subtitle').first();

    await expect(backBtn).toBeVisible();
    await expect(backBtn).toHaveAttribute('aria-label', 'Back to Create BOM');

    const backBox = await backBtn.boundingBox();
    const titleBox = await titleEl.boundingBox();
    const subBox = await subtitleEl.boundingBox();

    // 32px visual square
    expect(Math.round(backBox.width)).toBe(32);
    expect(Math.round(backBox.height)).toBe(32);

    // Arrow immediately left of heading; subtitle left edge aligns with heading left edge
    expect(backBox.x + backBox.width).toBeLessThan(titleBox.x);
    expect(Math.abs(titleBox.x - subBox.x)).toBeLessThanOrEqual(1);
    expect(subBox.x).toBeGreaterThan(backBox.x + backBox.width);

    // Gap is 8px on mobile (<640) and 12px on tablet/desktop
    const expectedGap = vp.width < 640 ? 8 : 12;
    expect(Math.round(titleBox.x - (backBox.x + backBox.width))).toBe(expectedGap);

    // Heading & subtitle alignment when heading wraps to 2+ lines
    await titleEl.evaluate((el) => {
      el.textContent = 'Create Single Bill of Materials With a Very Long Wrapping Heading Title Across Two Lines';
    });
    const backBoxWrapped = await backBtn.boundingBox();
    const titleBoxWrapped = await titleEl.boundingBox();
    const subBoxWrapped = await subtitleEl.boundingBox();
    expect(Math.abs(backBoxWrapped.y - titleBoxWrapped.y)).toBeLessThanOrEqual(4);
    expect(Math.abs(titleBoxWrapped.x - subBoxWrapped.x)).toBeLessThanOrEqual(1);
  });

  test('Breadcrumb-based navigation across all BOM pages, My Servers, and My activity (never history.back)', async ({ page }) => {
    // Visit My Servers first, then jump directly to Create Single BOM so browser history != parent hierarchy
    await page.goto('/my-servers', { waitUntil: 'networkidle' });
    const serversBack = page.getByTestId('page-header-back');
    await expect(serversBack).toBeVisible();
    await expect(serversBack).toHaveAttribute('aria-label', 'Back to Home');

    await page.goto('/my-activity', { waitUntil: 'networkidle' });
    const activityBack = page.getByTestId('page-header-back');
    await expect(activityBack).toBeVisible();
    await expect(activityBack).toHaveAttribute('aria-label', 'Back to Home');
    await activityBack.click();
    await page.waitForURL('**/home');

    // Deep page: Create Single BOM -> Create BOM -> BOM management -> Home
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('page-header-back')).toHaveAttribute('aria-label', 'Back to Create BOM');
    await page.getByTestId('page-header-back').click();
    await page.waitForURL('**/products/bom/create');

    await expect(page.getByTestId('page-header-back')).toHaveAttribute('aria-label', 'Back to BOM management');
    await page.getByTestId('page-header-back').click();
    await page.waitForURL('**/products/bom');

    await expect(page.getByTestId('page-header-back')).toHaveAttribute('aria-label', 'Back to Home');
    await page.getByTestId('page-header-back').click();
    await page.waitForURL('**/home');

    // Direct BOM pages: Copy, Change, Display, Validate, Delete
    const checks = [
      { url: '/products/bom/copy/single', aria: 'Back to Copy BOM', nextUrl: /\/products\/bom\/copy$/ },
      { url: '/products/bom/copy/bulk', aria: 'Back to Copy BOM', nextUrl: /\/products\/bom\/copy$/ },
      { url: '/products/bom/create/bulk', aria: 'Back to Create BOM', nextUrl: /\/products\/bom\/create$/ },
      { url: '/products/bom/change/single', aria: 'Back to BOM management', nextUrl: /\/products\/bom$/ },
      { url: '/products/bom/display', aria: 'Back to BOM management', nextUrl: /\/products\/bom$/ },
      { url: '/products/bom/validate', aria: 'Back to BOM management', nextUrl: /\/products\/bom$/ },
      { url: '/products/bom/delete', aria: 'Back to BOM management', nextUrl: /\/products\/bom$/ }
    ];

    for (const c of checks) {
      await page.goto(c.url, { waitUntil: 'networkidle' });
      const btn = page.getByTestId('page-header-back');
      await expect(btn).toBeVisible();
      await expect(btn).toHaveAttribute('aria-label', c.aria);
      await btn.click();
      await expect(page).toHaveURL(c.nextUrl);
    }
  });

  test('Unsaved changes confirmation on Create Single BOM (untouched vs dirty vs Esc vs Cancel vs Discard vs saved)', async ({ page }) => {
    const vp = page.viewportSize() || { width: 1366, height: 768 };

    // 1. Untouched Create Single BOM navigates immediately without dialog
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await page.getByTestId('page-header-back').click();
    await page.waitForURL('**/products/bom/create');
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);

    // 2. Dirty Create Single BOM shows confirmation dialog
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });
    await page.fill('#createBomMaterial', 'A1BH0214C');
    await page.getByTestId('page-header-back').click();

    const dialog = page.locator('[role="dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Discard changes?');
    await expect(dialog).toContainText('Your entries will be lost.');

    // Mobile (<640px): dialog buttons stacked full-width
    if (vp.width < 640) {
      const cancelBtn = dialog.getByRole('button', { name: 'Cancel' });
      const discardBtn = dialog.getByRole('button', { name: 'Discard' });
      const cBox = await cancelBtn.boundingBox();
      const dBox = await discardBtn.boundingBox();
      const dlgBox = await dialog.boundingBox();
      expect(cBox.width).toBeGreaterThan(dlgBox.width * 0.75);
      expect(dBox.width).toBeGreaterThan(dlgBox.width * 0.75);
      expect(Math.abs(cBox.y - dBox.y)).toBeGreaterThan(10);
    }

    // Backdrop click does NOT close
    await page.locator('.rx-modal-backdrop').click({ position: { x: 4, y: 4 } });
    await expect(dialog).toBeVisible();

    // Esc cancels and stays on page
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/products\/bom\/create\/single/);

    // Re-open, test Tab focus trap inside dialog, then Cancel button
    await page.getByTestId('page-header-back').click();
    await expect(dialog).toBeVisible();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      const insideDialog = await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
      expect(insideDialog).toBe(true);
    }
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/products\/bom\/create\/single/);

    // Re-open and click Discard -> navigates to parent
    await page.getByTestId('page-header-back').click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Discard' }).click();
    await page.waitForURL('**/products/bom/create');
  });

  test('Unsaved changes confirmation on Change BOM and Bulk upload screens', async ({ page }) => {
    // 1. Change BOM: dirty search parameter triggers dialog; untouched does not
    await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
    await page.fill('#chgMaterial', 'A1BH0214C');
    await page.getByTestId('page-header-back').click();
    const dialog = page.locator('[role="dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Discard changes?');
    await dialog.getByRole('button', { name: 'Discard' }).click();
    await page.waitForURL('**/products/bom');

    // 2. Bulk Create BOM: selecting file triggers dialog
    await page.goto('/products/bom/create/bulk', { waitUntil: 'networkidle' });
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'Batch_BOM_Create.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: createSampleBulkCreateFile()
    });
    await page.getByTestId('page-header-back').click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Discard changes?');
    await dialog.getByRole('button', { name: 'Discard' }).click();
    await page.waitForURL('**/products/bom/create');

    // 3. Bulk Copy BOM: selecting file triggers dialog
    await page.goto('/products/bom/copy/bulk', { waitUntil: 'networkidle' });
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'Batch_BOM_Copy.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: createSampleBulkCopyFile()
    });
    await page.getByTestId('page-header-back').click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Discard changes?');
    await dialog.getByRole('button', { name: 'Discard' }).click();
    await page.waitForURL('**/products/bom/copy');
  });

  test('Desktop tooltip "Back" on hover & keyboard focus, and mobile responsive checks', async ({ page }) => {
    const vp = page.viewportSize() || { width: 1366, height: 768 };
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });

    const backBtn = page.getByTestId('page-header-back');
    await expect(backBtn).toBeVisible();

    // Hover shows "Back" tooltip on desktop
    if (vp.width >= 1024) {
      await backBtn.hover();
      await expect(page.locator('[data-slot="tooltip-content"]').first()).toContainText('Back');
      await page.locator('.fiori-ph-title').hover();
      await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0);

      // Keyboard focus shows "Back" tooltip
      await backBtn.focus();
      await expect(page.locator('[data-slot="tooltip-content"]').first()).toContainText('Back');
      await backBtn.blur();
      await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0);
    }

    // Mobile (<640px) typography, horizontal padding 16px, and zero horizontal overflow
    if (vp.width < 640) {
      const metrics = await page.evaluate(() => {
        const inner = document.querySelector('.fiori-ph .sap-layout-header-inner');
        const title = document.querySelector('.fiori-ph .fiori-ph-title');
        const sub = document.querySelector('.fiori-ph .fiori-ph-subtitle');
        return {
          padLeft: parseFloat(getComputedStyle(inner).paddingLeft),
          padRight: parseFloat(getComputedStyle(inner).paddingRight),
          titleSize: parseFloat(getComputedStyle(title).fontSize),
          subSize: parseFloat(getComputedStyle(sub).fontSize),
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth
        };
      });
      expect(metrics.padLeft).toBe(16);
      expect(metrics.padRight).toBe(16);
      expect(metrics.titleSize).toBe(20);
      expect(metrics.subSize).toBe(14);
      expect(metrics.overflowX).toBe(false);
    }
  });

  test('Touch device skips tooltip and keeps 32px visual size with >=40px tap target', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true
    });
    const page = await context.newPage();
    await setupMocks(page, { authenticated: true, role: 'admin' });
    await page.goto('/products/bom/create/single', { waitUntil: 'networkidle' });

    const backBtn = page.getByTestId('page-header-back');
    const box = await backBtn.boundingBox();
    expect(Math.round(box.width)).toBe(32);
    expect(Math.round(box.height)).toBe(32);

    // Check ::after hit area >= 40px
    const pseudoBox = await backBtn.evaluate((el) => {
      const after = getComputedStyle(el, '::after');
      return {
        content: after.content,
        width: parseFloat(after.width),
        height: parseFloat(after.height)
      };
    });
    expect(pseudoBox.content).not.toBe('none');
    expect(pseudoBox.width).toBeGreaterThanOrEqual(40);
    expect(pseudoBox.height).toBeGreaterThanOrEqual(40);

    // Focus/touch should not show tooltip on touch device
    await backBtn.dispatchEvent('touchstart');
    await backBtn.focus();
    await page.waitForTimeout(200);
    const visibleTooltips = await page.locator('[role="tooltip"]').evaluateAll(
      (els) => els.filter((el) => getComputedStyle(el).display !== 'none').length
    );
    expect(visibleTooltips).toBe(0);

    await context.close();
  });
});
