import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

test.describe('Top-bar Default Server Selection E2E (1366x768)', () => {
  test('on load, selects newest active accessible server; if newest disabled or no access, selects next newest', async ({ page }, testInfo) => {
    const vp = testInfo.project.name;
    if (vp !== '1366x768') {
      test.skip();
      return;
    }

    const serverOld = {
      id: 'srv-old',
      name: 'SAP Old Server',
      environment: 'DEV',
      is_active: true,
      is_disabled: false,
      is_default: false,
      created_at: '2026-01-10T00:00:00Z'
    };

    const serverMid = {
      id: 'srv-mid',
      name: 'SAP Mid Server',
      environment: 'SANDBOX',
      is_active: true,
      is_disabled: false,
      is_default: false,
      created_at: '2026-02-20T00:00:00Z'
    };

    const serverNewest = {
      id: 'srv-newest',
      name: 'SAP Newest Server',
      environment: 'PROD',
      is_active: true,
      is_disabled: false,
      is_default: true,
      created_at: '2026-03-15T00:00:00Z'
    };

    // 1. On load, selects the active default server (srv-newest)
    await setupMocks(page, { authenticated: true, servers: [serverOld, serverNewest, serverMid] });
    await page.route('**/api/servers', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, servers: [serverOld, serverNewest, serverMid] })
        });
        return;
      }
      await route.fallback();
    });

    await page.goto('/products/bom/display', { waitUntil: 'networkidle' });
    const serverSelect = page.locator('.sap-system-select');
    await expect(serverSelect).toBeVisible();
    await expect(serverSelect).toHaveValue('srv-newest');

    // 2. If default server is disabled (is_active: false, is_disabled: true), selects next active server (srv-mid)
    const disabledNewest = { ...serverNewest, is_active: false, is_disabled: true };
    await page.route('**/api/servers', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, servers: [disabledNewest, serverMid, serverOld] })
        });
        return;
      }
      await route.fallback();
    });

    await page.reload({ waitUntil: 'networkidle' });
    await expect(serverSelect).toHaveValue('srv-mid');

    // 3. If user loses access to srv-newest (omitted from /api/servers), selects remaining active server (srv-mid)
    await page.route('**/api/servers', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, servers: [serverMid, serverOld] })
        });
        return;
      }
      await route.fallback();
    });

    await page.reload({ waitUntil: 'networkidle' });
    await expect(serverSelect).toHaveValue('srv-mid');
  });
});
