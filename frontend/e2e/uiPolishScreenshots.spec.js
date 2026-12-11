import { test, expect } from '@playwright/test';
import { setupMocks, mockAdminUser, mockServers } from './helpers/mockApi.js';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\chare\\.gemini\\antigravity\\brain\\6fce99f3-5f59-4200-af87-677b5d74db10\\screenshots';

test.describe('UI Fixes & Polish Verification', () => {
  test.beforeEach(async ({ page }) => {
    await setupMocks(page, {
      authenticated: true,
      user: mockAdminUser,
      servers: mockServers
    });

    await page.addInitScript(() => {
      localStorage.setItem('sb_user', JSON.stringify({
        id: 'admin-1',
        email: 'admin@rexaedge.com',
        role: 'admin'
      }));
      localStorage.setItem('sb_user_email', 'admin@rexaedge.com');
      localStorage.setItem('sb_user_id', 'admin-1');
      localStorage.setItem('sb_user_role', 'admin');
      localStorage.setItem('sb_token', 'mock-admin-token');
      localStorage.setItem('rexa_selected_server_id', 'srv-1');
      localStorage.setItem('rexa_sidebar_expanded_groups', JSON.stringify({ bom: true, admin: true }));
    });
  });

  test('1. Admin > All servers table (/admin/servers)', async ({ page }, testInfo) => {
    const vp = `${testInfo.project.use.viewport.width}x${testInfo.project.use.viewport.height}`;
    await page.goto('/admin/servers', { waitUntil: 'networkidle' });

    await expect(page.locator('table')).toBeVisible();

    // Verify Delete button (Trash2) is visible in the actions column
    const deleteBtn = page.locator('button[title="Delete Server (Kill Switch)"]').first();
    await expect(deleteBtn).toBeVisible();

    // On desktop, verify no horizontal scrollbar on the table container
    if (testInfo.project.use.viewport.width >= 1024) {
      const scrollable = await page.evaluate(() => {
        const el = document.querySelector('.sap-admin-table-scroll');
        if (!el) return false;
        return el.scrollWidth > el.clientWidth;
      });
      expect(scrollable).toBe(false);
    }

    const shotPath = path.join(ARTIFACT_DIR, `fix1-admin-servers-${vp}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });
  });

  test('2. Admin > Settings page (/admin/settings) has no allowlist', async ({ page }, testInfo) => {
    const vp = `${testInfo.project.use.viewport.width}x${testInfo.project.use.viewport.height}`;
    await page.goto('/admin/settings', { waitUntil: 'networkidle' });

    await expect(page.locator('text=Platform Connection Limits').first()).toBeVisible();
    await expect(page.locator('input[placeholder="Filter allowlist patterns..."]')).toHaveCount(0);

    // Old bookmarks to /admin/allowlist land on the Settings page
    await page.goto('/admin/allowlist', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/\/admin\/settings$/);

    const shotPath = path.join(ARTIFACT_DIR, `fix2-admin-settings-${vp}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });
  });

  test('3. Standard Popup Header (Add SAP Server, with Server Type field)', async ({ page }, testInfo) => {
    const vp = `${testInfo.project.use.viewport.width}x${testInfo.project.use.viewport.height}`;
    await page.goto('/admin/servers', { waitUntil: 'networkidle' });

    await page.locator('[data-testid="admin-add-server-btn"]').click();

    await expect(page.locator('text=Add SAP Server').first()).toBeVisible();
    await expect(page.locator('#server-type')).toBeVisible();
    await expect(page.locator('#server-type')).toHaveValue('Sandbox');
    await expect(page.locator('text=Must match an approved corporate allowlist pattern.')).toHaveCount(0);

    const header = page.locator('.sap-modal-header, .rx-modal-header').first();
    await expect(header).toBeVisible();

    const headerHeight = await header.evaluate((el) => el.clientHeight);
    expect(headerHeight).toBeGreaterThanOrEqual(56);
    expect(headerHeight).toBeLessThanOrEqual(64);

    const shotPath = path.join(ARTIFACT_DIR, `fix3-popup-header-${vp}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });
  });

  test('4. My SAP Servers page (/my-servers)', async ({ page }, testInfo) => {
    const vp = `${testInfo.project.use.viewport.width}x${testInfo.project.use.viewport.height}`;
    await page.goto('/my-servers', { waitUntil: 'networkidle' });

    // Verify breadcrumbs
    await expect(page.locator('nav.fiori-bc')).toBeVisible();
    await expect(page.locator('nav.fiori-bc .fiori-bc-current')).toHaveText('My Servers');

    // Verify subtitle text
    await expect(page.locator('text=Add and manage your own SAP servers. Your SAP passwords are encrypted and never shown in the app.')).toBeVisible();

    // Verify Type column header (not Type (Allowlist))
    const typeHeader = page.locator('th:has-text("Type")');
    await expect(typeHeader).toBeVisible();
    const typeText = await typeHeader.textContent();
    expect(typeText.trim()).toBe('Type');

    // Verify radio button in Default column
    const radioBtn = page.locator('button[role="radio"]').first();
    await expect(radioBtn).toBeVisible();
    expect(await radioBtn.getAttribute('title')).toBe('Set as default');

    const shotPath = path.join(ARTIFACT_DIR, `fix4-my-servers-${vp}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });
  });
});
