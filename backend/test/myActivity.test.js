import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import app from '../server.js';
import { sanitizeSearchTerm } from '../routes/myActivity.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

console.log('🧪 Starting My Activity (own audit trail) Tests...\n');

// 1. Search term sanitizer strips PostgREST filter syntax
console.log('--- 1. Search sanitizer ---');
assert.strictEqual(sanitizeSearchTerm('FG-100245'), 'FG-100245');
assert.strictEqual(sanitizeSearchTerm('a,user_id.eq.x'), 'a user_id.eq.x');
assert.strictEqual(sanitizeSearchTerm('x),or(user_email.ilike.*'), 'x or user_email.ilike.');
assert.strictEqual(sanitizeSearchTerm('  50% off  '), '50 off');
assert.strictEqual(sanitizeSearchTerm(null), '');
assert.ok(sanitizeSearchTerm('A'.repeat(200)).length <= 80, 'Search term capped at 80 chars');
console.log('  ✓ Commas, parentheses, wildcards and quotes removed; length capped');

// 2. Static guard: the user filter always comes from the session, never the query
console.log('\n--- 2. Static guards ---');
const routeSrc = fs.readFileSync(path.resolve(__dirname, '../routes/myActivity.js'), 'utf8');
assert.match(routeSrc, /userId:\s*req\.user\.id/, 'Own activity must be filtered by the session user id');
assert.doesNotMatch(routeSrc, /req\.query[^\n]*userId|userEmail/, 'Route must not read a user filter from the request');
const columnsMatch = routeSrc.match(/OWN_ACTIVITY_COLUMNS = '([^']+)'/);
assert.ok(columnsMatch, 'Route must select an explicit column list');
for (const hidden of ['ip', 'user_agent', 'request_id', 'details', 'user_email']) {
  assert.ok(!columnsMatch[1].split(/\s*,\s*/).includes(hidden), `Column ${hidden} must stay admin-only`);
}
console.log('  ✓ Session-only user filter and admin-only columns verified');

// 3. HTTP behaviour
console.log('\n--- 3. HTTP ---');
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  const unauth = await fetch(`${baseUrl}/api/me/activity`);
  assert.strictEqual(unauth.status, 401, 'Unauthenticated request must get 401');
  console.log('  ✓ Unauthenticated access rejected with 401');

  const own = await fetch(`${baseUrl}/api/me/activity?pageSize=5&userId=someone-else&userEmail=admin`, {
    headers: { Authorization: 'Bearer user-test-token' }
  });
  assert.strictEqual(own.status, 200, 'Signed-in user must get 200');
  const body = await own.json();
  assert.strictEqual(body.success, true);
  assert.ok(Array.isArray(body.data), 'Response must carry a data array');
  for (const row of body.data) {
    assert.ok(!('ip' in row) && !('user_agent' in row), 'Rows must not expose IP or user agent');
  }
  console.log('  ✓ Signed-in user gets own activity; foreign user filters in the query are ignored');
} finally {
  server.close();
}

console.log('\n🎉 ALL MY ACTIVITY TESTS PASSED SUCCESSFULLY!\n');
