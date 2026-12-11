import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import app from '../server.js';
import { asUuid } from '../services/bomJobRepository.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');

console.log('🧪 Critical fixes: route guards, encryption key, test hooks, job ids, chat BOM locks...\n');

// 1. Encryption key: no key may ship with the code
const serverSrc = read('../server.js');
assert.doesNotMatch(serverSrc, /ENCRYPTION_KEY\s*=\s*'[0-9a-f]{64}'/i, 'server.js must not hard-code an encryption key');
console.log('  ✓ server.js has no built-in encryption key');

// 2. Change BOM test hooks only against mock SAP
const bomSrc = read('../routes/bom.js');
assert.match(bomSrc, /isMockSap && \(String\(itm\.component\)/, 'INVALID/NOT_MAINTAINED check must be mock-only');
assert.match(bomSrc, /\.\.\.\(isMockSap \? \{\s*simulateOutcomeUnknown/, 'simulate* hooks must be mock-only');
console.log('  ✓ Change BOM test hooks are limited to mock SAP');

// 3. Job ids and UUID columns
assert.strictEqual(asUuid('3f1c2a9e-8b7d-4c6e-9a1b-2c3d4e5f6a7b'), '3f1c2a9e-8b7d-4c6e-9a1b-2c3d4e5f6a7b');
assert.strictEqual(asUuid('job_copy_bulk_1795_abc'), null);
assert.strictEqual(asUuid('someone@example.com'), null);
assert.match(read('../services/bomJobManager.js'), /const jobId = crypto\.randomUUID\(\);/, 'Job ids must be UUIDs');
console.log('  ✓ Bulk job ids are UUIDs and non-UUID owner ids are stored as null');

// 4. The AI chat route is gone; single Copy/Delete only run through /api/bom (lock + audit)
assert.ok(!fs.existsSync(path.resolve(__dirname, '../routes/chat.js')), 'routes/chat.js must be removed');
assert.doesNotMatch(read('../server.js'), /\/api\/chat/, 'server.js must not mount /api/chat');
const bomRoutesSrc = read('../routes/bom.js');
for (const route of ["router.post('/copy'", "router.post('/delete'"]) {
  const at = bomRoutesSrc.indexOf(route);
  assert.ok(at >= 0, `${route} must exist`);
  const body = bomRoutesSrc.slice(at, at + 2500);
  assert.match(body, /bomLockService\.withLock\(/, `${route} must take the BOM lock`);
  assert.match(body, /recordRouteAudit\(/, `${route} must write an audit entry`);
}
console.log('  ✓ No chat route; Copy/Delete take the BOM lock and write audit_logs entries');

// 5. HTTP guards
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const get = (p, token) => fetch(`${base}${p}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});

try {
  assert.strictEqual((await get('/api/knowledge-base')).status, 401, 'Knowledge base needs login');
  assert.strictEqual((await get('/api/knowledge-base', 'user-test-token')).status, 403, 'Knowledge base is admin-only');
  assert.strictEqual((await get('/api/knowledge-base', 'admin-test-token')).status, 200, 'Admin can read the knowledge base');

  const del = await fetch(`${base}/api/knowledge-base/any-id`, { method: 'DELETE' });
  assert.strictEqual(del.status, 401, 'Anonymous delete of a runbook rule must be refused');

  assert.strictEqual((await get('/api/debug/schema-check?mock=true')).status, 401, 'Debug needs login');
  assert.strictEqual((await get('/api/debug/schema-check?mock=true', 'user-test-token')).status, 403, 'Debug is admin-only');

  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    // Production enforces HTTPS, so send the header a TLS-terminating proxy would add
    const prodRes = await fetch(`${base}/api/debug/schema-check?mock=true`, {
      headers: { Authorization: 'Bearer admin-test-token', 'X-Forwarded-Proto': 'https' }
    });
    assert.strictEqual(prodRes.status, 404, 'Debug is off in production');
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
  console.log('  ✓ Knowledge base and debug routes require an admin; debug is off in production');
} finally {
  server.close();
}

console.log('\n🎉 ALL CRITICAL FIX TESTS PASSED!\n');
