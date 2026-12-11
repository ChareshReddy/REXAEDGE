import assert from 'node:assert';
import { requireAuth } from '../middleware/auth.js';
import { supabaseService } from '../services/supabaseClient.js';

/**
 * Expired access token: renew it with the refresh cookie; if that is impossible, answer with a
 * plain "session expired" message, never the raw token error.
 */
console.log('🧪 Session: refresh expired token, plain message when it ends...\n');

const realGetUser = supabaseService.getUser;
const realRefresh = supabaseService.refreshSession;

function fakeRes() {
  const res = { statusCode: 200, body: null, cookies: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.cookie = (name, value) => { res.cookies[name] = value; return res; };
  return res;
}

try {
  // 1. Expired token, no refresh cookie -> plain message, code SESSION_EXPIRED
  supabaseService.getUser = async () => ({ data: null, error: new Error('invalid JWT: unable to parse or verify signature, token has invalid claims: token is expired') });
  let res = fakeRes();
  let nextCalled = false;
  await requireAuth({ headers: {}, cookies: { sb_access_token: 'old' } }, res, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body.code, 'SESSION_EXPIRED');
  assert.strictEqual(res.body.error, 'Your session has expired. Please sign in again.');
  assert.ok(!JSON.stringify(res.body).includes('JWT'), 'Raw token error must not reach the user');
  console.log('  ✓ Expired session without refresh: plain message, no raw token error');

  // 2. Expired token with refresh cookie -> renewed, new cookies set, user lookup retried with new token
  const seenTokens = [];
  supabaseService.getUser = async (token) => {
    seenTokens.push(token);
    return token === 'new-access'
      ? { data: { user: { id: '00000000-0000-0000-0000-000000000001', email: 'admin@rexaedge.com' } }, error: null }
      : { data: null, error: new Error('token is expired') };
  };
  supabaseService.refreshSession = async (rt) => (rt === 'refresh-1'
    ? { data: { session: { access_token: 'new-access', refresh_token: 'refresh-2' } }, error: null }
    : { data: null, error: new Error('bad refresh') });
  res = fakeRes();
  await requireAuth({ headers: {}, cookies: { sb_access_token: 'old', sb_refresh_token: 'refresh-1' } }, res, () => {});
  assert.deepStrictEqual(seenTokens.slice(0, 2), ['old', 'new-access']);
  assert.strictEqual(res.cookies.sb_access_token, 'new-access');
  assert.strictEqual(res.cookies.sb_refresh_token, 'refresh-2');
  assert.notStrictEqual(res.body?.code, 'SESSION_EXPIRED');
  console.log('  ✓ Expired session with refresh cookie: renewed silently, new cookies set');

  // 3. Bearer header sessions are never refreshed from cookies
  seenTokens.length = 0;
  res = fakeRes();
  await requireAuth({ headers: { authorization: 'Bearer old' }, cookies: { sb_refresh_token: 'refresh-1' } }, res, () => {});
  assert.strictEqual(res.body.code, 'SESSION_EXPIRED');
  assert.deepStrictEqual(res.cookies, {});
  console.log('  ✓ Bearer-token requests are not refreshed from cookies');
} finally {
  supabaseService.getUser = realGetUser;
  supabaseService.refreshSession = realRefresh;
}

console.log('\n🎉 ALL SESSION TESTS PASSED!\n');
process.exit(0);
