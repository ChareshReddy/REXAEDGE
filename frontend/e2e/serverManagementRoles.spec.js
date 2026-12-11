import { test, expect } from '@playwright/test';
import { setupMocks, mockAdminUser, mockNormalUser } from './helpers/mockApi.js';

function assertJsonHasNoSecrets(jsonText, plaintextSecret) {
  const parsed = JSON.parse(jsonText);
  const visited = new Set();
  const forbiddenKeys = new Set(['sap_password', 'sap_password_encrypted', 'password', 'passwd']);
  function walk(node) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (plaintextSecret) {
        expect(node.includes(plaintextSecret)).toBe(false);
      }
      return;
    }
    if (typeof node !== 'object' || visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      expect(forbiddenKeys.has(k)).toBe(false);
      walk(v);
    }
  }
  walk(parsed);
}

test.describe('Server Management Roles E2E', () => {
  test('Admin adds & assigns server, user sees Assigned by admin & Runs as SAP user, revokes & mobile layout fits', async ({ page }, testInfo) => {
    const isPhone = testInfo.project.name === '390x844';
    const capturedServerPayloads = [];
    const adminSecret = 'CorpSharedPass!99';
    const userSecret = 'PersonalUserPass!77';

    // Desktop suite + phone responsive check (desktop runs full E2E flow; phone verifies 390x844 layout)
    if (!isPhone && testInfo.project.name !== '1366x768') {
      test.skip();
      return;
    }

    const adminUsersList = [
      { id: mockAdminUser.id, email: mockAdminUser.email, role: 'admin', is_disabled: false },
      { id: mockNormalUser.id, email: mockNormalUser.email, role: 'user', is_disabled: false }
    ];

    let adminServers = [
      {
        id: 'srv-admin-1',
        name: 'CORP_SBX',
        ashost: '203.0.113.51',
        sysnr: '00',
        client: '100',
        environment: 'SANDBOX',
        type: 'Sandbox',
        sap_username: 'SHARED_SAP_BOT',
        owner_type: 'admin',
        is_active: true,
        is_disabled: false,
        assigned_users: [],
        assigned_count: 0,
        running_jobs_count: 0
      }
    ];

    await setupMocks(page, { authenticated: true, user: mockAdminUser, servers: adminServers });

    // Stateful override for Admin server CRUD + assignments
    await page.route('**/api/admin/users**', async (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data: adminUsersList, users: adminUsersList })
        });
      }
      return route.fallback();
    });

    await page.route('**/api/admin/servers**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();

      if (url.includes('/test-connection') || url.endsWith('/test')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, message: 'Connection test successful.', environment: 'Sandbox', responseTimeMs: 28 })
        });
      }

      const assignMatch = url.match(/\/api\/admin\/servers\/([^/]+)\/assignments(?:\/([^/?]+))?/);
      if (assignMatch) {
        const srvId = assignMatch[1];
        const revokeUserId = assignMatch[2];
        const srv = adminServers.find((s) => s.id === srvId);
        if (!srv) {
          return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found' }) });
        }
        if (method === 'GET') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, assigned_users: srv.assigned_users })
          });
        }
        if (method === 'PUT' || method === 'POST') {
          const body = req.postDataJSON() || {};
          const ids = Array.isArray(body.user_ids) ? body.user_ids : [];
          srv.assigned_users = ids.map((uid) => {
            const u = adminUsersList.find((x) => x.id === uid);
            return { user_id: uid, email: u?.email || uid, role: u?.role || 'user' };
          });
          srv.assigned_count = srv.assigned_users.length;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, assigned_users: srv.assigned_users })
          });
        }
        if (method === 'DELETE' && revokeUserId) {
          srv.assigned_users = srv.assigned_users.filter((u) => u.user_id !== revokeUserId);
          srv.assigned_count = srv.assigned_users.length;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, assigned_users: srv.assigned_users })
          });
        }
      }

      if (method === 'POST') {
        const body = req.postDataJSON() || {};
        const created = {
          id: 'srv-admin-new',
          name: body.name,
          ashost: body.ashost,
          sysnr: body.sysnr || '00',
          client: body.client || '100',
          environment: 'DEV',
          type: 'Development',
          sap_username: body.sap_username,
          owner_type: 'admin',
          is_active: true,
          is_disabled: false,
          has_password: true,
          sap_password_masked: true,
          assigned_users: [],
          assigned_count: 0,
          running_jobs_count: 0
        };
        adminServers = [...adminServers, created];
        const json = JSON.stringify({ success: true, server: created });
        capturedServerPayloads.push(json);
        return route.fulfill({ status: 201, contentType: 'application/json', body: json });
      }

      if (method === 'GET') {
        const json = JSON.stringify({
          success: true,
          servers: adminServers,
          user_server_counts: [
            { user_id: mockNormalUser.id, email: mockNormalUser.email, role: 'user', count: 1 }
          ]
        });
        capturedServerPayloads.push(json);
        return route.fulfill({ status: 200, contentType: 'application/json', body: json });
      }

      return route.fallback();
    });

    await page.goto('/admin/servers', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('admin-add-server-btn')).toBeVisible();
    await expect(page.getByTestId('user-owned-server-counts')).toBeVisible();
    await expect(page.getByTestId('user-owned-server-counts')).toContainText('1 personal total');

    if (isPhone) {
      // Check horizontal fit on 390x844 in Admin > Servers
      const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      expect(hasOverflow).toBe(false);
    }

    // Admin adds a new admin-managed server using the shared form + Test Connection
    await page.getByTestId('admin-add-server-btn').click();
    await expect(page.getByText(/using this stored SAP user/i)).toBeVisible();
    await page.locator('#server-name').fill('ADMIN_DEV_SHARED');
    await page.locator('#server-ashost').fill('192.168.12.241');
    await page.locator('#server-sysnr').fill('01');
    await page.locator('#server-client').fill('200');
    await page.locator('#server-username').fill('SHARED_DEV_USER');
    await page.locator('#server-password').fill(adminSecret);
    await page.getByRole('button', { name: /Test Connection/i }).click();
    await expect(page.getByText(/Connection successful/i)).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Add Server', exact: true }).click();

    await expect(page.getByTestId('admin-server-row-srv-admin-new')).toBeVisible();
    await expect(page.getByTestId('admin-server-row-srv-admin-new')).toContainText('Runs as SAP user SHARED_DEV_USER');

    // Open "Assign to users" dialog, search, check user@rexaedge.com, Save
    await page.getByRole('button', { name: 'Assign users to ADMIN_DEV_SHARED' }).click();
    await page.getByPlaceholder('Search users by email...').fill('user@rexaedge.com');
    await page.getByLabel('Assign user@rexaedge.com').check();
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(page.getByTestId('assigned-count-srv-admin-new')).toContainText('1 user');
    await expect(page.getByTestId('admin-server-row-srv-admin-new')).toContainText('user@rexaedge.com');

    // Revoke directly from the chip and verify count returns to 0 users
    await page.getByRole('button', { name: 'Revoke user@rexaedge.com from ADMIN_DEV_SHARED' }).click();
    await expect(page.getByTestId('assigned-count-srv-admin-new')).toContainText('0 users');

    // Switch to normal user session on My Servers to verify Assigned by admin + own server CRUD + instant revoke fallback
    let userServersState = [
      {
        id: 'srv-admin-shared',
        name: 'CORP_SHARED_QA',
        ashost: '10.10.0.50',
        sysnr: '00',
        client: '100',
        environment: 'QA',
        type: 'QA',
        sap_username: 'SHARED_QA_BOT',
        runs_as_sap_user: 'SHARED_QA_BOT',
        owner_type: 'admin',
        assigned_by_admin: true,
        can_edit: false,
        can_delete: false,
        is_default: true,
        is_active: true,
        is_disabled: false
      }
    ];

    const userPage = await page.context().newPage();
    if (isPhone) {
      await userPage.setViewportSize({ width: 390, height: 844 });
    } else {
      await userPage.setViewportSize({ width: 1366, height: 768 });
    }
    await setupMocks(userPage, { authenticated: true, user: mockNormalUser, servers: userServersState });

    await userPage.route('**/api/servers**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();
      if (url.includes('/modules')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ modules: ['bom'] }) });
      }
      if (url.includes('/test')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, message: 'Connection test successful.', responseTimeMs: 22 }) });
      }
      if (method === 'POST' && !url.includes('/default')) {
        const body = req.postDataJSON() || {};
        const created = {
          id: 'srv-own-1',
          name: body.name,
          ashost: body.ashost,
          sysnr: body.sysnr || '00',
          client: body.client || '100',
          environment: 'Sandbox',
          type: 'Sandbox',
          sap_username: body.sap_username,
          runs_as_sap_user: body.sap_username,
          owner_type: 'user',
          assigned_by_admin: false,
          can_edit: true,
          can_delete: true,
          is_default: false,
          is_active: true,
          is_disabled: false
        };
        userServersState = [...userServersState, created];
        const json = JSON.stringify({ success: true, server: created });
        capturedServerPayloads.push(json);
        return route.fulfill({ status: 201, contentType: 'application/json', body: json });
      }
      if (method === 'GET') {
        const json = JSON.stringify({ success: true, servers: userServersState });
        capturedServerPayloads.push(json);
        return route.fulfill({ status: 200, contentType: 'application/json', body: json });
      }
      return route.fallback();
    });

    await userPage.goto('/my-servers', { waitUntil: 'networkidle' });
    await expect(userPage.getByTestId('assigned-badge-srv-admin-shared')).toContainText('Assigned by admin');
    await expect(userPage.getByText('Runs as SAP user SHARED_QA_BOT').first()).toBeVisible();
    // Assigned server cannot be edited or deleted by user
    await expect(userPage.getByRole('button', { name: 'Edit CORP_SHARED_QA' })).toHaveCount(0);
    await expect(userPage.getByRole('button', { name: 'Delete CORP_SHARED_QA' })).toHaveCount(0);

    // User adds their own personal server
    await userPage.getByRole('button', { name: /Add Server/i }).first().click();
    await userPage.locator('#server-name').fill('MY_PERSONAL_SBX');
    await userPage.locator('#server-ashost').fill('192.168.12.241');
    await userPage.locator('#server-sysnr').fill('09');
    await userPage.locator('#server-client').fill('500');
    await userPage.locator('#server-username').fill('MY_SAP_USER');
    await userPage.locator('#server-password').fill(userSecret);
    await userPage.getByRole('button', { name: /Test Connection/i }).click();
    await expect(userPage.getByText(/Connection successful/i)).toBeVisible();
    await userPage.getByRole('dialog').getByRole('button', { name: 'Add Server', exact: true }).click();

    await expect(userPage.getByRole('button', { name: 'Edit MY_PERSONAL_SBX' })).toBeVisible();
    await expect(userPage.getByRole('button', { name: 'Delete MY_PERSONAL_SBX' })).toBeVisible();

    if (isPhone) {
      const userPhoneOverflow = await userPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      expect(userPhoneOverflow).toBe(false);
    }

    // Revoke admin-assigned server -> dispatch access-lost event -> top-bar selector falls back to MY_PERSONAL_SBX
    userServersState = userServersState.filter((s) => s.id !== 'srv-admin-shared');
    await userPage.evaluate(() => {
      window.dispatchEvent(new CustomEvent('sap:server-access-lost', { detail: { code: 'SERVER_NOT_FOUND' } }));
    });
    await expect(userPage.locator('.sap-system-static-name, .sap-system-select')).toContainText('MY_PERSONAL_SBX');

    // Assert zero passwords leaked in any captured API response
    for (const jsonText of capturedServerPayloads) {
      assertJsonHasNoSecrets(jsonText, adminSecret);
      assertJsonHasNoSecrets(jsonText, userSecret);
    }
    await userPage.close();
  });
});
