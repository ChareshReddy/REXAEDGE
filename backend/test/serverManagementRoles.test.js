process.env.NODE_ENV = 'test';
process.env.USE_MOCK_SAP = 'true';
process.env.USE_MOCK_SUPABASE = 'true';
process.env.SKIP_GATEWAY_AUTH = 'false';
if (!process.env.ENCRYPTION_KEY) {
  process.env.ENCRYPTION_KEY = '01234567890123456789012345678901';
}

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { inMemorySupabase } from '../services/supabaseClient.js';
import { auditLogger } from '../services/auditLog.js';
import { bomJobManager } from '../services/bomJobManager.js';
import { resetAllPools } from '../services/sapConnectionPool.js';
import { bomLockService } from '../services/bomLockService.js';

const { default: app } = await import('../server.js');

let server;
let baseUrl;

function makeRequest(method, path, body = null, tokenOrHeaders = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (typeof tokenOrHeaders === 'string') {
      headers['Authorization'] = `Bearer ${tokenOrHeaders}`;
    } else if (tokenOrHeaders && typeof tokenOrHeaders === 'object') {
      Object.assign(headers, tokenOrHeaders);
    }

    const req = http.request(url, { method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch (_) {
          parsed = data;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });

    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function assertNoPasswordKeysOrValues(payload, forbiddenSecret = null) {
  const visited = new Set();
  const forbiddenKeys = new Set(['sap_password', 'sap_password_encrypted', 'password', 'passwd']);
  function walk(node) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (forbiddenSecret) {
        assert.equal(node.includes(forbiddenSecret), false, 'Response JSON must never leak plaintext SAP password');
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
      assert.equal(forbiddenKeys.has(k), false, `Response JSON must never contain password key "${k}"`);
      if (k === 'sap_password_masked') {
        assert.equal(typeof v, 'boolean', 'sap_password_masked must only be a boolean indicator');
      }
      walk(v);
    }
  }
  walk(payload);
}

const adminToken = 'mock-admin-roles-token';
const userAToken = 'mock-usera-roles-token';
const userBToken = 'mock-userb-roles-token';

const adminUser = { id: 'admin-r1', email: 'admin-roles@rexaedge.com', role: 'admin', is_disabled: false };
const userA = { id: 'user-ra', email: 'alice@rexaedge.com', role: 'user', is_disabled: false };
const userB = { id: 'user-rb', email: 'bob@rexaedge.com', role: 'user', is_disabled: false };

function resetFixtureState() {
  inMemorySupabase.users = [adminUser, userA, userB];
  inMemorySupabase.sessions.set(adminToken, { user: adminUser });
  inMemorySupabase.sessions.set(userAToken, { user: userA });
  inMemorySupabase.sessions.set(userBToken, { user: userB });
  inMemorySupabase.server_allowlist = [
    { id: 'al-sbx', pattern: '203.0.113.51', type: 'Sandbox', comment: 'Sandbox Host' },
    { id: 'al-dev', pattern: '192.168.*', type: 'Development', comment: 'Dev Wildcard' },
    { id: 'al-qa', pattern: '10.*', type: 'QA', comment: 'QA Wildcard' }
  ];
  inMemorySupabase.allowlist = inMemorySupabase.server_allowlist;
  inMemorySupabase.servers = [];
  inMemorySupabase.serverAssignments = [];
  inMemorySupabase.permissions = [];
}

test.before(async () => {
  resetFixtureState();
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await resetAllPools();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Server Management Roles: Permission matrix, CRUD, assignments, isolation, audit & job delete block', async () => {
  resetFixtureState();
  const capturedAudit = [];
  const origLogAction = auditLogger.logAction;
  auditLogger.logAction = (entry) => {
    capturedAudit.push(entry);
    return origLogAction.call(auditLogger, entry);
  };

  try {
    // 1. Validation rules for admin server creation
    const badHost = await makeRequest('POST', '/api/admin/servers', {
      name: 'BAD_HOST',
      ashost: 'bad host with spaces',
      sysnr: '00',
      client: '100',
      sap_username: 'SAP_SVC',
      sap_password: 'SecretPassword!1'
    }, adminToken);
    assert.equal(badHost.status, 400);

    const badClient = await makeRequest('POST', '/api/admin/servers', {
      name: 'BAD_CLIENT',
      ashost: '203.0.113.51',
      sysnr: '00',
      client: '10',
      sap_username: 'SAP_SVC',
      sap_password: 'SecretPassword!1'
    }, adminToken);
    assert.equal(badClient.status, 400);

    // 2. Non-admin cannot access admin server endpoints (403)
    const nonAdminCreate = await makeRequest('POST', '/api/admin/servers', {
      name: 'UNAUTH_SRV',
      ashost: '203.0.113.51',
      sysnr: '00',
      client: '100',
      sap_username: 'SAP_SVC',
      sap_password: 'SecretPassword!1'
    }, userAToken);
    assert.equal(nonAdminCreate.status, 403);

    // 3. Admin tests connection and creates an admin-managed server
    const adminSecret = 'SharedAdminSapPass!99';
    const testConn = await makeRequest('POST', '/api/admin/servers/test-connection', {
      name: 'CORP_SBX',
      ashost: '203.0.113.51',
      sysnr: '00',
      client: '100',
      sap_username: 'SHARED_SAP_BOT',
      sap_password: adminSecret
    }, adminToken);
    assert.equal(testConn.status, 200);
    assert.equal(testConn.body.success, true);

    const createAdminRes = await makeRequest('POST', '/api/admin/servers', {
      name: 'CORP_SBX',
      ashost: '203.0.113.51',
      sysnr: '00',
      client: '100',
      sap_username: 'SHARED_SAP_BOT',
      sap_password: adminSecret
    }, adminToken);
    assert.equal(createAdminRes.status, 201);
    const adminServerId = createAdminRes.body.server.id;
    assert.equal(createAdminRes.body.server.owner_type, 'admin');
    assertNoPasswordKeysOrValues(createAdminRes.body, adminSecret);

    // Duplicate org-wide admin server name blocked with 409
    const dupAdminRes = await makeRequest('POST', '/api/admin/servers', {
      name: 'corp_sbx',
      ashost: '203.0.113.51',
      sysnr: '00',
      client: '100',
      sap_username: 'SHARED_SAP_BOT',
      sap_password: adminSecret
    }, adminToken);
    assert.equal(dupAdminRes.status, 409);

    // Verify encrypted password stored in DB, never plaintext
    const storedAdminSrv = inMemorySupabase.servers.find((s) => s.id === adminServerId);
    assert.ok(storedAdminSrv);
    assert.equal(storedAdminSrv.sap_password_encrypted.split(':').length, 3);
    assert.equal(storedAdminSrv.sap_password_encrypted.includes(adminSecret), false);

    // 4. Before assignment, User A cannot see or use the admin-managed server (404)
    const listBefore = await makeRequest('GET', '/api/servers', null, userAToken);
    assert.equal(listBefore.status, 200);
    assert.equal(listBefore.body.servers.length, 0);

    const unassignedUse = await makeRequest('POST', `/api/servers/${adminServerId}/test`, {}, userAToken);
    assert.equal(unassignedUse.status, 404);

    // 5. User A & User B create their own private servers
    const userASecret = 'AlicePrivatePass!77';
    const createUserARes = await makeRequest('POST', '/api/servers', {
      name: 'ALICE_DEV',
      ashost: '192.168.10.20',
      sysnr: '01',
      client: '200',
      sap_username: 'ALICE_SAP',
      sap_password: userASecret
    }, userAToken);
    assert.equal(createUserARes.status, 201);
    const userAServerId = createUserARes.body.server.id;
    assert.equal(createUserARes.body.server.owner_type, 'user');
    assertNoPasswordKeysOrValues(createUserARes.body, userASecret);

    // Duplicate name for same user returns 409, but User B can use the same server name
    const dupUserA = await makeRequest('POST', '/api/servers', {
      name: 'ALICE_DEV',
      ashost: '192.168.10.21',
      sysnr: '02',
      client: '210',
      sap_username: 'ALICE2',
      sap_password: userASecret
    }, userAToken);
    assert.equal(dupUserA.status, 409);

    const createUserBRes = await makeRequest('POST', '/api/servers', {
      name: 'ALICE_DEV',
      ashost: '10.1.2.3',
      sysnr: '00',
      client: '300',
      sap_username: 'BOB_SAP',
      sap_password: 'BobPassword!88'
    }, userBToken);
    assert.equal(createUserBRes.status, 201);
    const userBServerId = createUserBRes.body.server.id;

    // 6. Strict cross-user isolation + Admin CANNOT view/edit/use User A's private server!
    const userBReadsUserA = await makeRequest('PUT', `/api/servers/${userAServerId}`, { name: 'HACK' }, userBToken);
    assert.equal(userBReadsUserA.status, 404);

    const adminReadsOverview = await makeRequest('GET', '/api/admin/servers', null, adminToken);
    assert.equal(adminReadsOverview.status, 200);
    assert.equal(adminReadsOverview.body.servers.some((s) => s.id === userAServerId), false, 'Admin servers list must exclude user-owned servers');
    assertNoPasswordKeysOrValues(adminReadsOverview.body, userASecret);
    assertNoPasswordKeysOrValues(adminReadsOverview.body, adminSecret);
    const counts = adminReadsOverview.body.user_server_counts || [];
    const aliceCount = counts.find((c) => c.user_id === userA.id);
    assert.equal(aliceCount?.count, 1);

    const adminTouchesPrivate = await makeRequest('PUT', `/api/servers/${userAServerId}`, { name: 'NOPE' }, adminToken);
    assert.equal(adminTouchesPrivate.status, 404);
    const adminUsesPrivateSap = await makeRequest('GET', '/api/plants', null, {
      Authorization: `Bearer ${adminToken}`,
      'x-sap-server-id': userAServerId
    });
    assert.equal(adminUsesPrivateSap.status, 404);

    // 7. Admin assigns CORP_SBX to User A
    const assignRes = await makeRequest('PUT', `/api/admin/servers/${adminServerId}/assignments`, {
      user_ids: [userA.id]
    }, adminToken);
    assert.equal(assignRes.status, 200);
    assert.deepEqual(assignRes.body.assigned_users.map((a) => a.user_id), [userA.id]);

    // User A sees both own server and assigned admin server (no passwords, proper badges & runs_as_sap_user)
    const userAList = await makeRequest('GET', '/api/servers', null, userAToken);
    assert.equal(userAList.status, 200);
    assertNoPasswordKeysOrValues(userAList.body, adminSecret);
    assertNoPasswordKeysOrValues(userAList.body, userASecret);
    const assignedEntry = userAList.body.servers.find((s) => s.id === adminServerId);
    assert.ok(assignedEntry);
    assert.equal(assignedEntry.assigned_by_admin, true);
    assert.equal(assignedEntry.can_edit, false);
    assert.equal(assignedEntry.can_delete, false);
    assert.equal(assignedEntry.runs_as_sap_user, 'SHARED_SAP_BOT');

    // User A can use, set default, and test (without overrides), but CANNOT edit or delete or override host/creds
    const setDefaultRes = await makeRequest('POST', `/api/servers/${adminServerId}/default`, {}, userAToken);
    assert.equal(setDefaultRes.status, 200);

    const listAfterDefault = await makeRequest('GET', '/api/servers', null, userAToken);
    const defaultSrv = listAfterDefault.body.servers.find((s) => s.id === adminServerId);
    assert.equal(defaultSrv.is_default, true);

    const assignedTestNoOverride = await makeRequest('POST', `/api/servers/${adminServerId}/test`, {}, userAToken);
    assert.equal(assignedTestNoOverride.status, 200);

    const assignedTestOverrideBlocked = await makeRequest('POST', `/api/servers/${adminServerId}/test`, { host: '10.9.9.9' }, userAToken);
    assert.equal(assignedTestOverrideBlocked.status, 403);

    const assignedEditBlocked = await makeRequest('PUT', `/api/servers/${adminServerId}`, { name: 'RENAMED' }, userAToken);
    assert.equal(assignedEditBlocked.status, 403);

    const assignedDeleteBlocked = await makeRequest('DELETE', `/api/servers/${adminServerId}`, null, userAToken);
    assert.equal(assignedDeleteBlocked.status, 403);

    // User A can run SAP read on assigned server; lock isolation still works on shared server
    const plantsOnAssigned = await makeRequest('GET', '/api/plants', null, {
      Authorization: `Bearer ${userAToken}`,
      'x-sap-server-id': adminServerId
    });
    assert.equal(plantsOnAssigned.status, 200);

    // Lock isolation check across users on the shared admin server
    const adminLock = bomLockService.acquireLock({
      server: storedAdminSrv,
      serverId: adminServerId,
      material: 'LOCKMAT1',
      plant: '1010',
      bomUsage: '1',
      alternative: '01',
      userId: adminUser.id
    });
    assert.throws(
      () => bomLockService.acquireLock({
        server: storedAdminSrv,
        serverId: adminServerId,
        material: 'LOCKMAT1',
        plant: '1010',
        bomUsage: '1',
        alternative: '01',
        userId: userA.id
      }),
      (err) => err.code === 'BOM_LOCKED' && err.statusCode === 409
    );
    adminLock.release();

    // User B still blocked from User A's assigned admin server (404)
    const userBOnUnassignedAdmin = await makeRequest('GET', '/api/plants', null, {
      Authorization: `Bearer ${userBToken}`,
      'x-sap-server-id': adminServerId
    });
    assert.equal(userBOnUnassignedAdmin.status, 404);

    // 8. Revoke User A's assignment -> removed immediately & default falls back cleanly
    const revokeRes = await makeRequest('DELETE', `/api/admin/servers/${adminServerId}/assignments/${userA.id}`, null, adminToken);
    assert.equal(revokeRes.status, 200);

    const listAfterRevoke = await makeRequest('GET', '/api/servers', null, userAToken);
    assert.equal(listAfterRevoke.status, 200);
    assert.equal(listAfterRevoke.body.servers.some((s) => s.id === adminServerId), false);
    const fallbackSrv = listAfterRevoke.body.servers.find((s) => s.id === userAServerId);
    assert.equal(fallbackSrv?.is_default, true, 'Default should fall back to remaining accessible server after revocation');

    const userAUseAfterRevoke = await makeRequest('GET', '/api/plants', null, {
      Authorization: `Bearer ${userAToken}`,
      'x-sap-server-id': adminServerId
    });
    assert.equal(userAUseAfterRevoke.status, 404);

    // 9. Re-assign User A and verify delete blocked while background job is RUNNING (409), succeeds once completed and unassigns
    await makeRequest('PUT', `/api/admin/servers/${adminServerId}/assignments`, { user_ids: [userA.id] }, adminToken);

    const jobId = `job_roles_block_${Date.now()}`;
    const fakeJob = {
      jobId,
      id: jobId,
      type: 'create_bulk',
      userId: userA.id,
      userEmail: userA.email,
      serverId: adminServerId,
      serverName: 'CORP_SBX',
      status: 'RUNNING',
      total: 3,
      processed: 1,
      createdAt: new Date().toISOString()
    };
    bomJobManager.jobs.set(jobId, fakeJob);

    const delDuringJob = await makeRequest('DELETE', `/api/admin/servers/${adminServerId}`, null, adminToken);
    assert.equal(delDuringJob.status, 409);
    assert.equal(delDuringJob.body.code, 'SERVER_HAS_RUNNING_JOBS');

    fakeJob.status = 'COMPLETED';
    try {
      const delAfterJob = await makeRequest('DELETE', `/api/admin/servers/${adminServerId}`, null, adminToken);
      assert.equal(delAfterJob.status, 200);
      assert.equal(inMemorySupabase.serverAssignments.some((a) => a.server_id === adminServerId), false, 'All assignments cleared on delete');
    } finally {
      bomJobManager.jobs.delete(jobId);
    }

    // Also test user deleting own server succeeds and removes it from list
    const userADelOwn = await makeRequest('DELETE', `/api/servers/${userAServerId}`, null, userAToken);
    assert.equal(userADelOwn.status, 200);
    const userAFinalList = await makeRequest('GET', '/api/servers', null, userAToken);
    assert.equal(userAFinalList.body.servers.length, 0);

    // 10. Verify audit logs recorded add, assign, revoke, delete without any secret values
    const actionTypes = capturedAudit.map((a) => String(a.actionType || '').toLowerCase());
    assert.ok(actionTypes.includes('admin_add_server'), `Audit should record admin server creation; got: ${actionTypes.join(', ')}`);
    assert.ok(actionTypes.includes('server_add'), 'Audit should record user server creation');
    assert.ok(actionTypes.includes('admin_assign_server'), 'Audit should record assignment');
    assert.ok(actionTypes.includes('admin_revoke_server'), 'Audit should record revocation');
    assert.ok(actionTypes.includes('admin_delete_server'), 'Audit should record admin server delete');
    assert.ok(actionTypes.includes('server_delete'), 'Audit should record user server delete');
    assertNoPasswordKeysOrValues(capturedAudit, adminSecret);
    assertNoPasswordKeysOrValues(capturedAudit, userASecret);
  } finally {
    auditLogger.logAction = origLogAction;
  }
});
