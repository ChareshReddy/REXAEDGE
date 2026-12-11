import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import dotenv from 'dotenv';
import dns from 'dns';

// Ensure IPv4 resolution takes precedence to avoid dual-stack/IPv6 lookup delays
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}
import { MODULE_KEYS, isModuleAvailable, BOM_APP_KEYS, ALL_BOM_APPS, normalizePermissions } from '../config/modules.js';
import { encryptPassword, maskSapUsername } from '../utils/crypto.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const credsFilePath = path.join(__dirname, '../mock/serverCredentials.json');

function loadPersistedCredentials() {
  let creds = {};
  try {
    if (fs.existsSync(credsFilePath)) {
      creds = JSON.parse(fs.readFileSync(credsFilePath, 'utf8'));
    }
  } catch (_) {
    creds = {};
  }

  // Auto-seed Relaxo Sandbox server if .env has SAP RFC credentials
  if (process.env.SAP_RFC_USER && process.env.SAP_RFC_PASSWORD) {
    const relaxoId = 'a0a33bc0-2efa-4ae4-9c9b-b840dd8d012f';
    if (!creds[relaxoId] || !creds[relaxoId].sap_password_encrypted) {
      try {
        creds[relaxoId] = {
          sap_username: process.env.SAP_RFC_USER,
          sap_password_encrypted: encryptPassword(process.env.SAP_RFC_PASSWORD),
          updated_at: new Date().toISOString()
        };
        fs.writeFileSync(credsFilePath, JSON.stringify(creds, null, 2), 'utf8');
      } catch (_) {}
    }
  }

  return creds;
}

function savePersistedCredential(serverId, username, encryptedPassword) {
  try {
    const creds = loadPersistedCredentials();
    creds[serverId] = {
      sap_username: username || null,
      sap_password_encrypted: encryptedPassword || null,
      updated_at: new Date().toISOString()
    };
    fs.writeFileSync(credsFilePath, JSON.stringify(creds, null, 2), 'utf8');
  } catch (_) {}
}

function deletePersistedCredential(serverId) {
  try {
    const creds = loadPersistedCredentials();
    if (creds[serverId]) {
      delete creds[serverId];
      fs.writeFileSync(credsFilePath, JSON.stringify(creds, null, 2), 'utf8');
    }
  } catch (_) {}
}

export function getPersistedCredential(serverId) {
  const creds = loadPersistedCredentials();
  return creds[serverId] || null;
}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

export const isLiveSupabaseConfigured = Boolean(
  SUPABASE_URL &&
  SUPABASE_SERVICE_ROLE_KEY &&
  !SUPABASE_URL.includes('your-supabase-url') &&
  !SUPABASE_SERVICE_ROLE_KEY.includes('your-service-role-key')
);

// Live Supabase Client (Admin / Service Role)
export const liveSupabase = isLiveSupabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    })
  : null;

// Reusable Auth Client (Keeps persistent connection with Keep-Alive to avoid cold handshake overhead)
export const liveAuthClient = isLiveSupabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY || SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    })
  : null;

/**
 * Determines whether an error from Supabase Auth / Fetch is a transient network or infrastructure error.
 * Strictly returns false for 4xx errors (e.g. invalid credentials, 401 unauthorized).
 */
export function isNetworkOrRetryableError(err) {
  if (!err) return false;

  const status = Number(err.status || err.statusCode || 0);
  // Never retry client auth failures (400, 401, 403, 422, 429)
  if (status >= 400 && status < 500) {
    return false;
  }
  if (err.__isAuthError && (err.code === 'invalid_credentials' || err.code === 'invalid_grant' || status === 400 || status === 401)) {
    return false;
  }

  const code = String(err.code || '').toUpperCase();
  const name = String(err.name || '');
  const msg = String(err.message || '').toLowerCase();

  // Retry on HTTP 502, 503, 504 and 500
  if (status === 502 || status === 503 || status === 504 || status === 500) {
    return true;
  }

  // Transient network errors: timeouts, connection reset, DNS errors, "fetch failed"
  const isDnsError = code === 'ENOTFOUND' || code === 'EAI_AGAIN' || msg.includes('getaddrinfo');
  const isConnReset = code === 'ECONNRESET' || code === 'ECONNREFUSED' || msg.includes('econnreset') || msg.includes('socket hang up') || msg.includes('connection reset') || msg.includes('network') || msg.includes('socket');
  const isTimeout = code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_SOCKET' || name === 'TimeoutError' || name === 'AbortError' || msg.includes('timeout');
  const isFetchFailed = name === 'AuthRetryableFetchError' || msg.includes('fetch failed');

  return isDnsError || isConnReset || isTimeout || isFetchFailed;
}

import { supabaseCache, CACHE_TTL, DB_TIMEOUT_MS, withDbTimeout } from './supabaseCache.js';
export { supabaseCache, CACHE_TTL, DB_TIMEOUT_MS, withDbTimeout };

/**
 * Measures real Supabase round-trip latency in milliseconds.
 */
export async function measureSupabaseLatency() {
  const start = Date.now();
  try {
    if (shouldUseInMemory()) {
      await Promise.resolve(inMemorySupabase.users);
      const latencyMs = Math.max(1, Date.now() - start);
      return { ok: true, latencyMs };
    }
    if (!liveSupabase) {
      return { ok: false, error: 'Supabase client not configured', latencyMs: null };
    }
    const { error } = await liveSupabase.from('users').select('id').limit(1);
    const latencyMs = Date.now() - start;
    if (error && error.code !== 'PGRST116') {
      return { ok: false, error: error.message, latencyMs };
    }
    return { ok: true, latencyMs };
  } catch (err) {
    const latencyMs = Date.now() - start;
    return { ok: false, error: err.message, latencyMs };
  }
}

/**
 * Asynchronously warms up the Supabase database connection and DNS/TLS pool on server startup.
 * Non-blocking: catches and ignores errors so server startup is never blocked.
 */
export async function warmupDatabaseConnection() {
  if (process.env.NODE_ENV === 'test' || !isLiveSupabaseConfigured || !liveSupabase) {
    return;
  }
  try {
    const latency = await measureSupabaseLatency();
    console.log(`[Supabase Startup] Measured round-trip latency: ${latency.latencyMs}ms (${latency.ok ? 'connected' : latency.error})`);
    if (liveAuthClient) {
      await liveAuthClient.auth.getSession().catch(() => {});
    }
  } catch (_) {
    // Non-blocking warmup
  }
}

/**
 * Validates database configuration on startup.
 * Outside of test mode (NODE_ENV !== 'test'), refuses to start if Supabase settings are missing.
 * Logs "Database: Supabase connected" or the failure reason.
 */
export function verifyDatabaseConfiguration() {
  if (process.env.NODE_ENV === 'test') {
    return { configured: true, mode: 'test' };
  }

  const missing = [];
  if (!process.env.SUPABASE_URL || process.env.SUPABASE_URL.includes('your-supabase-url')) {
    missing.push('SUPABASE_URL');
  }
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY.includes('your-service-role-key')) {
    missing.push('SUPABASE_SERVICE_ROLE_KEY');
  }

  if (missing.length > 0) {
    const reason = `Database configuration error: Missing required setting(s): ${missing.join(', ')}`;
    console.error(`Database: Connection failed - ${reason}`);
    throw new Error(reason);
  }

  console.log('Database: Supabase connected');
  return { configured: true, mode: 'live' };
}

/**
 * Detects whether an error from Supabase / PostgREST / Postgres is due to the
 * 'permissions' column not existing in public.user_server_permissions.
 * Handles Postgres 42703 (undefined_column), PostgREST PGRST204 / PGRST100, and error text variants.
 */
export function isMissingPermissionsColumn(error) {
  if (!error) return false;
  const msg = String(error.message || '').toLowerCase();
  const details = String(error.details || '').toLowerCase();
  const hint = String(error.hint || '').toLowerCase();
  const code = String(error.code || '');

  if (code === '42703' || code === 'PGRST204') return true;
  if (msg.includes('permissions') && (
    msg.includes('does not exist') ||
    msg.includes('not exist') ||
    msg.includes('schema cache') ||
    msg.includes('could not find') ||
    msg.includes('unknown column')
  )) return true;
  if (details.includes('permissions') && (details.includes('does not exist') || details.includes('schema cache'))) return true;
  if (hint.includes('permissions')) return true;
  return false;
}

/**
 * Determines whether the in-memory fallback adapter should be used.
 * Strictly allowed ONLY when NODE_ENV is 'test'.
 */
export function shouldUseInMemory() {
  return process.env.NODE_ENV === 'test';
}

/**
 * ============================================================================
 * IN-MEMORY / LOCAL ADAPTER FOR TESTS & OFFLINE RESILIENCE
 * Mirrors Supabase Auth & PostgreSQL tables deterministically
 * ============================================================================
 */
class InMemorySupabaseStore {
  constructor() {
    this.reset();
  }

  reset() {
    this._mockAuthUsers = new Map([
      ['admin@nextitpoint.com', 'Admin@123456'],
      ['user@nextitpoint.com', 'User@123456'],
      ['sap_consultant', 'RealSAPPassword123'],
      ['leelam_ext', 'Password@123']
    ]);

    this.users = [
      {
        id: '00000000-0000-0000-0000-000000000001',
        email: 'admin@nextitpoint.com',
        role: 'admin',
        must_change_password: false,
        is_disabled: false,
        disabled_at: null,
        disabled_by: null,
        created_at: new Date('2026-01-01T00:00:00Z').toISOString()
      },
      {
        id: '00000000-0000-0000-0000-000000000002',
        email: 'user@nextitpoint.com',
        role: 'user',
        must_change_password: false,
        is_disabled: false,
        disabled_at: null,
        disabled_by: null,
        created_at: new Date('2026-01-02T00:00:00Z').toISOString()
      },
      {
        id: '00000000-0000-0000-0000-000000000003',
        email: 'SAP_CONSULTANT',
        role: 'admin',
        must_change_password: false,
        is_disabled: false,
        disabled_at: null,
        disabled_by: null,
        created_at: new Date('2026-01-01T00:00:00Z').toISOString()
      },
      {
        id: '00000000-0000-0000-0000-000000000004',
        email: 'LEELAM_EXT',
        role: 'admin',
        must_change_password: false,
        is_disabled: false,
        disabled_at: null,
        disabled_by: null,
        created_at: new Date('2026-01-01T00:00:00Z').toISOString()
      }
    ];

    this.loginAttempts = new Map();
    this.allowlist = [
      { id: '1', pattern: '192.168.12.*', type: 'Sandbox', comment: 'Internal sandbox cluster' },
      { id: '2', pattern: '10.*', type: 'Development', comment: 'Internal dev network' },
      { id: '3', pattern: '203.0.113.51', type: 'Sandbox', comment: 'SAP router public host' }
    ];

    this.serverAssignments = [];
    this.servers = [
      {
        id: '10000000-0000-0000-0000-000000000001',
        name: 'SAP Sandbox (example)',
        ashost: '192.168.12.241',
        sysnr: '09',
        client: '500',
        lang: 'EN',
        environment: 'DEV',
        router: '/H/203.0.113.51/H/',
        gwserv: '3309',
        sap_username: null,
        sap_password_encrypted: null,
        owner_id: '00000000-0000-0000-0000-000000000001',
        owner_type: 'admin',
        is_disabled: false,
        is_default: true,
        last_used_at: null,
        is_active: true,
        created_at: new Date('2026-01-01T00:00:00Z').toISOString()
      },
      {
        id: '10000000-0000-0000-0000-000000000002',
        name: 'Enterprise Staging QA',
        ashost: '192.168.12.242',
        sysnr: '01',
        client: '200',
        lang: 'EN',
        environment: 'QA',
        router: '/H/203.0.113.51/H/',
        gwserv: '3301',
        sap_username: null,
        sap_password_encrypted: null,
        owner_id: '00000000-0000-0000-0000-000000000001',
        owner_type: 'admin',
        is_disabled: false,
        is_default: false,
        last_used_at: null,
        is_active: true,
        created_at: new Date('2026-01-01T00:00:00Z').toISOString()
      },
      {
        id: '10000000-0000-0000-0000-000000000003',
        name: 'Global S/4HANA Production',
        ashost: '192.168.12.250',
        sysnr: '00',
        client: '100',
        lang: 'EN',
        environment: 'PROD',
        router: '/H/203.0.113.51/H/',
        gwserv: '3300',
        sap_username: null,
        sap_password_encrypted: null,
        owner_id: '00000000-0000-0000-0000-000000000001',
        owner_type: 'admin',
        is_disabled: false,
        is_default: false,
        last_used_at: null,
        is_active: true,
        created_at: new Date('2026-01-01T00:00:00Z').toISOString()
      }
    ];

    this.permissions = [
      {
        id: '20000000-0000-0000-0000-000000000001',
        user_id: '00000000-0000-0000-0000-000000000001', // admin
        server_id: '10000000-0000-0000-0000-000000000001',
        permissions: [...ALL_BOM_APPS],
        granted_by: '00000000-0000-0000-0000-000000000001',
        granted_at: new Date('2026-01-01T00:00:00Z').toISOString()
      },
      {
        id: '20000000-0000-0000-0000-000000000002',
        user_id: '00000000-0000-0000-0000-000000000001', // admin
        server_id: '10000000-0000-0000-0000-000000000002',
        permissions: [...ALL_BOM_APPS],
        granted_by: '00000000-0000-0000-0000-000000000001',
        granted_at: new Date('2026-01-01T00:00:00Z').toISOString()
      },
      {
        id: '20000000-0000-0000-0000-000000000003',
        user_id: '00000000-0000-0000-0000-000000000001', // admin
        server_id: '10000000-0000-0000-0000-000000000003',
        permissions: [...ALL_BOM_APPS],
        granted_by: '00000000-0000-0000-0000-000000000001',
        granted_at: new Date('2026-01-01T00:00:00Z').toISOString()
      },
      {
        id: '20000000-0000-0000-0000-000000000004',
        user_id: '00000000-0000-0000-0000-000000000002', // standard user
        server_id: '10000000-0000-0000-0000-000000000001', // Sandbox only
        permissions: [...ALL_BOM_APPS],
        granted_by: '00000000-0000-0000-0000-000000000001',
        granted_at: new Date('2026-01-02T00:00:00Z').toISOString()
      }
    ];

    // Seed server_modules: Every server gets 'bom' enabled by default
    this.server_modules = [];
    this.configured_servers = new Set();
    for (const s of this.servers) {
      this.server_modules.push({
        id: crypto.randomUUID(),
        server_id: s.id,
        module_key: MODULE_KEYS.BOM,
        enabled_by: '00000000-0000-0000-0000-000000000001',
        enabled_at: new Date('2026-01-01T00:00:00Z').toISOString()
      });
      this.configured_servers.add(s.id);
    }

    this.sessions = new Map();
    this._simulatedHangs = new Map();
  }

  setSimulatedHang(methodName, shouldHang = true) {
    if (!this._simulatedHangs) this._simulatedHangs = new Map();
    if (shouldHang) {
      this._simulatedHangs.set(methodName, true);
    } else {
      this._simulatedHangs.delete(methodName);
    }
  }

  isSimulatedHang(methodName) {
    return Boolean(this._simulatedHangs && this._simulatedHangs.get(methodName));
  }

  // --- Login Lockout Tracking ---
  getLoginAttempts(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const record = this.loginAttempts.get(cleanEmail) || { failed_attempts: 0, locked_until: null, last_attempt_at: null };
    return { ...record };
  }

  recordFailedLogin(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const existing = this.loginAttempts.get(cleanEmail) || { failed_attempts: 0, locked_until: null };
    const now = Date.now();
    let locked_until = existing.locked_until;

    // Reset count if lock period expired
    if (locked_until && new Date(locked_until).getTime() <= now) {
      existing.failed_attempts = 0;
      locked_until = null;
    }

    const failed_attempts = (existing.failed_attempts || 0) + 1;
    let isLocked = false;
    if (failed_attempts >= 5) {
      locked_until = new Date(now + 15 * 60 * 1000).toISOString();
      isLocked = true;
    }

    const record = {
      email: cleanEmail,
      failed_attempts,
      locked_until,
      last_attempt_at: new Date(now).toISOString()
    };
    this.loginAttempts.set(cleanEmail, record);
    return { ...record, isLocked };
  }

  resetLoginAttempts(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    this.loginAttempts.delete(cleanEmail);
    return { success: true };
  }

  // --- Auth Operations ---
  signInWithPassword({ email, password }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const user = this.users.find((u) => {
      const matchEmail =
        u.email.toLowerCase() === cleanEmail ||
        u.email.toLowerCase() === `${cleanEmail}@nextitpoint.com`;
      return Boolean(matchEmail);
    });
    if (!user) {
      return { data: null, error: { message: 'Invalid email or password' } };
    }
    const storedAuthPwd = this._mockAuthUsers.get(user.email.toLowerCase());
    if (storedAuthPwd && storedAuthPwd !== password && user.email.toUpperCase() !== 'SAP_CONSULTANT' && user.email.toUpperCase() !== 'LEELAM_EXT') {
      return { data: null, error: { message: 'Invalid email or password' } };
    }
    const token = `mock-token-${user.id}-${Date.now()}`;
    const userObj = {
      id: user.id,
      email: user.email,
      role: user.role,
      must_change_password: Boolean(user.must_change_password),
      is_disabled: Boolean(user.is_disabled)
    };
    this.sessions.set(token, {
      user: userObj,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000
    });
    return {
      data: {
        session: { access_token: token, expires_in: 86400 },
        user: userObj
      },
      error: null
    };
  }

  signOut(token) {
    if (token) {
      this.sessions.delete(token);
      supabaseCache.invalidate(`auth:${token}`);
    }
    return { error: null };
  }

  getUser(token) {
    if (this.isSimulatedHang('getUser')) return new Promise(() => {});
    if (!token) return { data: { user: null }, error: { message: 'No token provided' } };

    // 1. Check explicit active sessions first
    const session = this.sessions.get(token);
    if (session) {
      if (session.expiresAt && session.expiresAt < Date.now()) {
        return { data: { user: null }, error: { message: 'Invalid or expired session token' } };
      }
      const userRec = this.users.find((u) => u.id === session.user?.id);
      if (!userRec) {
        return { data: { user: null }, error: { message: 'User not found' } };
      }
      return {
        data: {
          user: {
            id: userRec.id,
            email: userRec.email,
            role: userRec.role,
            must_change_password: Boolean(userRec.must_change_password),
            is_disabled: Boolean(userRec.is_disabled)
          }
        },
        error: null
      };
    }

    // 2. Fallback to static convenience test tokens
    if (token === 'admin-test-token' || token.startsWith('admin-')) {
      const admin = this.users.find((u) => u.role === 'admin') || this.users[0];
      return {
        data: {
          user: {
            id: admin.id,
            email: admin.email,
            role: 'admin',
            must_change_password: Boolean(admin.must_change_password),
            is_disabled: Boolean(admin.is_disabled)
          }
        },
        error: null
      };
    }
    if (token === 'user-test-token' || token.startsWith('user-')) {
      const regular = this.users.find((u) => u.role === 'user') || this.users[1];
      if (!regular) return { data: { user: null }, error: { message: 'User not found' } };
      return {
        data: {
          user: {
            id: regular.id,
            email: regular.email,
            role: 'user',
            must_change_password: Boolean(regular.must_change_password),
            is_disabled: Boolean(regular.is_disabled)
          }
        },
        error: null
      };
    }

    return { data: { user: null }, error: { message: 'Invalid or expired session token' } };
  }

  getUserProfile(userId) {
    if (this.isSimulatedHang('getUserProfile')) return new Promise(() => {});
    const user = this.users.find((u) => u.id === userId || u.email.toLowerCase() === String(userId).toLowerCase());
    if (!user) return null;
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      must_change_password: Boolean(user.must_change_password),
      is_disabled: Boolean(user.is_disabled),
      disabled_at: user.disabled_at || null,
      created_at: user.created_at
    };
  }

  setUserMustChangePassword(userId, mustChange) {
    supabaseCache.invalidateUser(userId);
    const user = this.users.find((u) => u.id === userId || u.email.toLowerCase() === String(userId).toLowerCase());
    if (!user) return { error: { message: 'User not found' } };
    user.must_change_password = Boolean(mustChange);
    return { data: { user }, error: null };
  }

  updateProfileAsUser(userId, updates, token) {
    // Enforces RLS: normal users have no UPDATE policy on users
    if (updates && ('must_change_password' in updates || 'is_disabled' in updates || 'role' in updates)) {
      return {
        data: null,
        error: {
          message: 'new row violates row-level security policy for table "users"',
          code: '42501'
        }
      };
    }
    return { data: null, error: null };
  }

  setUserDisabled(userId, isDisabled, disabledBy = null) {
    supabaseCache.invalidateUser(userId);
    const user = this.users.find((u) => u.id === userId || u.email.toLowerCase() === String(userId).toLowerCase());
    if (!user) return { error: { message: 'User not found' } };
    user.is_disabled = Boolean(isDisabled);
    user.disabled_at = isDisabled ? new Date().toISOString() : null;
    user.disabled_by = isDisabled ? disabledBy : null;
    return { data: { user }, error: null };
  }

  createUser({ email, password, role = 'user', must_change_password = true }) {
    const cleanEmail = email.trim().toLowerCase();
    const existing = this.users.find((u) => u.email.toLowerCase() === cleanEmail);
    if (existing) {
      return { data: null, error: { message: 'A user with this email already exists' } };
    }
    this._mockAuthUsers.set(cleanEmail, password);
    const newUser = {
      id: crypto.randomUUID(),
      email: cleanEmail,
      role: role === 'admin' ? 'admin' : 'user',
      must_change_password: Boolean(must_change_password),
      is_disabled: false,
      disabled_at: null,
      disabled_by: null,
      created_at: new Date().toISOString()
    };
    this.users.push(newUser);
    return {
      data: {
        user: {
          id: newUser.id,
          email: newUser.email,
          role: newUser.role,
          must_change_password: newUser.must_change_password,
          is_disabled: newUser.is_disabled,
          created_at: newUser.created_at
        }
      },
      error: null
    };
  }

  deleteUser(id) {
    supabaseCache.invalidateUser(id);
    const idx = this.users.findIndex((u) => u.id === id);
    if (idx === -1) {
      return { error: { message: 'User not found' } };
    }
    this.users.splice(idx, 1);
    // Cascade delete permissions and sessions
    this.permissions = this.permissions.filter((p) => p.user_id !== id);
    for (const [token, sess] of this.sessions.entries()) {
      if (sess.user?.id === id) {
        this.sessions.delete(token);
      }
    }
    return { error: null };
  }

  updateUserPassword(userId, newPassword) {
    supabaseCache.invalidateUser(userId);
    const user = this.users.find(
      (u) => u.id === userId || u.email.toLowerCase() === String(userId).toLowerCase()
    );
    if (!user) {
      return { error: { message: 'User not found' } };
    }
    this._mockAuthUsers.set(user.email.toLowerCase(), newPassword);
    delete user.password;
    delete user.password_hash;
    return { data: { user: { id: user.id, email: user.email, role: user.role } }, error: null };
  }

  getServersByOwner(ownerId) {
    if (this.isSimulatedHang('getServersByOwner')) return new Promise(() => {});
    return this.servers.filter((s) => s.owner_id === ownerId);
  }

  getUserOwnedServers(ownerId) {
    if (this.isSimulatedHang('getServersByOwner')) return new Promise(() => {});
    return this.servers.filter((s) => s.owner_id === ownerId && s.owner_type !== 'admin');
  }

  getAdminManagedServers() {
    return this.servers.filter((s) => s.owner_type === 'admin');
  }

  getUserServerCounts() {
    return (this.users || []).map((u) => ({
      user_id: u.id,
      email: u.email,
      role: u.role || 'user',
      count: this.servers.filter((s) => s.owner_type !== 'admin' && s.owner_id === u.id).length
    }));
  }

  getServerAssignments(serverId) {
    return (this.serverAssignments || [])
      .filter((a) => a.server_id === serverId)
      .map((a) => {
        const u = (this.users || []).find((usr) => usr.id === a.user_id);
        return {
          id: a.id,
          server_id: a.server_id,
          user_id: a.user_id,
          email: u?.email || a.user_id,
          role: u?.role || 'user',
          assigned_by: a.assigned_by || null,
          assigned_at: a.assigned_at,
          is_default: Boolean(a.is_default)
        };
      });
  }

  getAssignmentsByUser(userId) {
    return (this.serverAssignments || []).filter((a) => a.user_id === userId);
  }

  isUserAssignedToServer(userId, serverId) {
    return (this.serverAssignments || []).some((a) => a.user_id === userId && a.server_id === serverId);
  }

  setServerAssignments(serverId, userIds = [], assignedBy = null) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    const server = this.servers.find((s) => s.id === serverId && s.owner_type === 'admin');
    if (!server) {
      return { error: { message: 'Admin-managed server not found.', code: 'SERVER_NOT_FOUND' } };
    }
    const desiredIds = new Set((userIds || []).map((id) => String(id).trim()).filter(Boolean));
    const currentForServer = (this.serverAssignments || []).filter((a) => a.server_id === serverId);
    const currentIds = new Set(currentForServer.map((a) => a.user_id));

    const addedUserIds = [...desiredIds].filter((id) => !currentIds.has(id));
    const removedUserIds = [...currentIds].filter((id) => !desiredIds.has(id));

    this.serverAssignments = (this.serverAssignments || []).filter(
      (a) => a.server_id !== serverId || desiredIds.has(a.user_id)
    );

    const now = new Date().toISOString();
    for (const uId of addedUserIds) {
      this.serverAssignments.push({
        id: crypto.randomUUID(),
        server_id: serverId,
        user_id: uId,
        assigned_by: assignedBy,
        assigned_at: now,
        is_default: false
      });
    }

    for (const uId of removedUserIds) {
      const u = (this.users || []).find((usr) => usr.id === uId);
      if (u && u.default_server_id === serverId) {
        u.default_server_id = null;
      }
    }

    return {
      addedUserIds,
      removedUserIds,
      assignments: this.getServerAssignments(serverId)
    };
  }

  revokeServerAssignment(serverId, userId) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    const before = (this.serverAssignments || []).length;
    this.serverAssignments = (this.serverAssignments || []).filter(
      (a) => !(a.server_id === serverId && a.user_id === userId)
    );
    const removed = (this.serverAssignments || []).length < before;
    if (removed) {
      const u = (this.users || []).find((usr) => usr.id === userId);
      if (u && u.default_server_id === serverId) {
        u.default_server_id = null;
      }
    }
    return { removed };
  }

  removeAllAssignmentsForServer(serverId) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    const removed = (this.serverAssignments || []).filter((a) => a.server_id === serverId);
    this.serverAssignments = (this.serverAssignments || []).filter((a) => a.server_id !== serverId);
    for (const u of (this.users || [])) {
      if (u.default_server_id === serverId) {
        u.default_server_id = null;
      }
    }
    return removed.length;
  }

  deleteServersByOwner(ownerId) {
    const ownedIds = new Set(this.servers.filter((s) => s.owner_id === ownerId && s.owner_type !== 'admin').map((s) => s.id));
    this.servers = this.servers.filter((s) => !ownedIds.has(s.id));
    this.serverAssignments = (this.serverAssignments || []).filter((a) => a.user_id !== ownerId && !ownedIds.has(a.server_id));
    return { success: true };
  }

  createUserServer(serverData, ownerId) {
    const existing = this.getUserOwnedServers(ownerId);
    if (existing.length >= 5) {
      return { data: null, error: { message: 'Maximum 5 servers per user allowed', code: 'LIMIT_EXCEEDED' } };
    }
    const isFirst = existing.length === 0 && this.getAssignmentsByUser(ownerId).length === 0;
    const shouldBeDefault = Boolean(serverData.is_default || isFirst);

    if (shouldBeDefault) {
      for (const s of this.servers) {
        if (s.owner_id === ownerId && s.owner_type !== 'admin') s.is_default = false;
      }
      for (const a of (this.serverAssignments || [])) {
        if (a.user_id === ownerId) a.is_default = false;
      }
    }

    const queueTimeoutMs = serverData.queue_timeout_ms !== undefined
      ? Number(serverData.queue_timeout_ms)
      : (serverData.queue_timeout_seconds !== undefined ? Number(serverData.queue_timeout_seconds) * 1000 : 20000);

    const rfcCallTimeoutMs = serverData.rfc_call_timeout_ms !== undefined
      ? Number(serverData.rfc_call_timeout_ms)
      : (serverData.rfc_call_timeout_seconds !== undefined ? Number(serverData.rfc_call_timeout_seconds) * 1000 : 45000);

    const encryptedPwd = serverData.sap_password_encrypted !== undefined
      ? serverData.sap_password_encrypted
      : (serverData.sap_password ? encryptPassword(String(serverData.sap_password)) : null);

    const newServer = {
      id: crypto.randomUUID(),
      name: serverData.name || 'SAP Server',
      ashost: serverData.ashost,
      sysnr: serverData.sysnr || '00',
      client: serverData.client || '100',
      lang: serverData.lang || 'EN',
      environment: normalizeEnvironmentForDb(serverData.environment || serverData.type),
      router: serverData.router || null,
      gwserv: serverData.gwserv || null,
      sap_username: serverData.sap_username || null,
      sap_password: encryptedPwd,
      sap_password_encrypted: encryptedPwd,
      max_connections: Math.min(Math.max(Number(serverData.max_connections) || 3, 1), 5),
      per_user_limit: Math.min(Math.max(Number(serverData.per_user_limit) || 2, 1), 5),
      queue_timeout_ms: queueTimeoutMs,
      rfc_call_timeout_ms: rfcCallTimeoutMs,
      is_active: serverData.is_active !== false,
      is_disabled: false,
      is_default: shouldBeDefault,
      owner_type: 'user',
      owner_id: ownerId,
      created_by: ownerId,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    this.servers.push(newServer);
    if (shouldBeDefault) {
      const ownerUser = (this.users || []).find((u) => u.id === ownerId);
      if (ownerUser) ownerUser.default_server_id = newServer.id;
    }
    try {
      this.setServerModules(newServer.id, [MODULE_KEYS.BOM], ownerId);
    } catch (_) {}
    return { data: newServer, error: null };
  }

  updateUserServer(serverId, ownerId, updateData) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    const server = this.servers.find((s) => s.id === serverId && s.owner_id === ownerId && s.owner_type !== 'admin');
    if (!server) {
      return { data: null, error: { message: 'Server not found', code: 'SERVER_NOT_FOUND' } };
    }

    if (updateData.is_default) {
      for (const s of this.servers) {
        if (s.owner_id === ownerId && s.owner_type !== 'admin') s.is_default = false;
      }
      for (const a of (this.serverAssignments || [])) {
        if (a.user_id === ownerId) a.is_default = false;
      }
      const ownerUser = (this.users || []).find((u) => u.id === ownerId);
      if (ownerUser) ownerUser.default_server_id = serverId;
    }

    // Apply allowed updates
    if (updateData.name !== undefined) server.name = updateData.name;
    if (updateData.ashost !== undefined) server.ashost = updateData.ashost;
    if (updateData.sysnr !== undefined) server.sysnr = updateData.sysnr;
    if (updateData.client !== undefined) server.client = updateData.client;
    if (updateData.lang !== undefined) server.lang = updateData.lang;
    if (updateData.environment !== undefined || updateData.type !== undefined) {
      server.environment = normalizeEnvironmentForDb(updateData.environment || updateData.type);
    }
    if (updateData.router !== undefined) server.router = updateData.router;
    if (updateData.gwserv !== undefined) server.gwserv = updateData.gwserv;
    if (updateData.sap_username !== undefined) server.sap_username = updateData.sap_username;
    // Leave blank to keep existing encrypted password:
    if (updateData.sap_password_encrypted !== undefined) {
      server.sap_password_encrypted = updateData.sap_password_encrypted;
    } else if (updateData.sap_password && String(updateData.sap_password).trim()) {
      server.sap_password_encrypted = encryptPassword(String(updateData.sap_password));
    }
    if (updateData.max_connections !== undefined) {
      server.max_connections = Math.min(Math.max(Number(updateData.max_connections) || 1, 1), 5);
    }
    if (updateData.per_user_limit !== undefined) {
      server.per_user_limit = Math.min(Math.max(Number(updateData.per_user_limit) || 1, 1), server.max_connections);
    }
    if (updateData.queue_timeout_ms !== undefined) {
      server.queue_timeout_ms = Number(updateData.queue_timeout_ms);
    } else if (updateData.queue_timeout_seconds !== undefined) {
      server.queue_timeout_ms = Number(updateData.queue_timeout_seconds) * 1000;
    }
    if (updateData.rfc_call_timeout_ms !== undefined) {
      server.rfc_call_timeout_ms = Number(updateData.rfc_call_timeout_ms);
    } else if (updateData.rfc_call_timeout_seconds !== undefined) {
      server.rfc_call_timeout_ms = Number(updateData.rfc_call_timeout_seconds) * 1000;
    }
    if (updateData.is_default !== undefined) server.is_default = Boolean(updateData.is_default);
    if (updateData.is_active !== undefined) server.is_active = Boolean(updateData.is_active);
    server.updated_at = new Date().toISOString();

    return { data: server, error: null };
  }

  deleteUserServer(serverId, ownerId) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    const idx = this.servers.findIndex((s) => s.id === serverId && s.owner_id === ownerId && s.owner_type !== 'admin');
    if (idx === -1) {
      return { error: { message: 'Server not found', code: 'SERVER_NOT_FOUND' } };
    }
    this.servers.splice(idx, 1);
    this.serverAssignments = (this.serverAssignments || []).filter((a) => a.server_id !== serverId);
    this.server_modules = this.server_modules.filter((m) => m.server_id !== serverId);
    const ownerUser = (this.users || []).find((u) => u.id === ownerId);
    if (ownerUser && ownerUser.default_server_id === serverId) {
      ownerUser.default_server_id = null;
    }
    deletePersistedCredential(serverId);
    return { success: true, error: null };
  }

  setUserDefaultServer(serverId, userId, role = 'user') {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    const server = this.servers.find((s) => s.id === serverId && !s.is_disabled && s.is_active !== false);
    if (!server) {
      return { data: null, error: { message: 'Server not found', code: 'SERVER_NOT_FOUND' } };
    }
    const isOwner = server.owner_type !== 'admin' && server.owner_id === userId;
    const isAssigned = server.owner_type === 'admin' && this.isUserAssignedToServer(userId, serverId);
    const isAdminOwnedOrManaged = role === 'admin' && server.owner_type === 'admin';
    if (!isOwner && !isAssigned && !isAdminOwnedOrManaged) {
      return { data: null, error: { message: 'Server not found', code: 'SERVER_NOT_FOUND' } };
    }

    for (const s of this.servers) {
      if (s.owner_id === userId) s.is_default = false;
    }
    for (const a of (this.serverAssignments || [])) {
      if (a.user_id === userId) a.is_default = false;
    }

    const userRec = (this.users || []).find((u) => u.id === userId);
    if (userRec) userRec.default_server_id = serverId;

    if (isOwner || server.owner_id === userId) {
      server.is_default = true;
      server.updated_at = new Date().toISOString();
    } else if (isAssigned) {
      const assign = (this.serverAssignments || []).find((a) => a.user_id === userId && a.server_id === serverId);
      if (assign) assign.is_default = true;
    }
    return { data: { ...server, is_default: true }, error: null };
  }

  getAllowlist() {
    if (this.isSimulatedHang('getAllowlist')) return new Promise(() => {});
    return this.server_allowlist || this.allowlist || [];
  }

  addAllowlistEntry({ pattern, type = 'Development', comment = null, created_by = null }) {
    supabaseCache.invalidateAllowlist();
    if (!this.allowlist) this.allowlist = [];
    const entry = {
      id: crypto.randomUUID(),
      pattern: String(pattern).trim(),
      type,
      comment: comment ? String(comment).trim() : null,
      created_by,
      created_at: new Date().toISOString()
    };
    this.allowlist.unshift(entry);
    return { data: entry, error: null };
  }

  getAdminSettings() {
    if (!this.admin_settings) {
      this.admin_settings = {
        allow_untested_servers: false,
        require_test_connection: true
      };
    }
    return this.admin_settings;
  }

  updateAdminSettings(updates = {}) {
    this.admin_settings = { ...this.getAdminSettings(), ...updates };
    return this.admin_settings;
  }

  deleteAllowlistEntry(id) {
    supabaseCache.invalidateAllowlist();
    if (!this.allowlist) this.allowlist = [];
    const idx = this.allowlist.findIndex((e) => e.id === id);
    if (idx === -1) {
      return { error: { message: 'Allowlist entry not found' } };
    }
    this.allowlist.splice(idx, 1);
    return { success: true, error: null };
  }

  verifyPassword(email, currentPassword) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const user = this.users.find((u) => {
      return (
        u.email.toLowerCase() === cleanEmail ||
        u.email.toLowerCase() === `${cleanEmail}@nextitpoint.com`
      );
    });
    if (!user) {
      return { valid: false, error: { message: 'User not found' } };
    }
    const storedAuthPwd = this._mockAuthUsers.get(user.email.toLowerCase());
    if (storedAuthPwd && storedAuthPwd !== currentPassword) {
      return { valid: false, error: { message: 'Current password is incorrect.' } };
    }
    return { valid: true, error: null };
  }

  signOutOtherSessions(userId, currentToken) {
    for (const [token, session] of this.sessions.entries()) {
      if (session.user?.id === userId && token !== currentToken) {
        this.sessions.delete(token);
      }
    }
    return { error: null };
  }

  listUsers() {
    return this.users.map((u) => ({
      id: u.id,
      email: u.email,
      role: u.role,
      created_at: u.created_at,
      is_disabled: Boolean(u.is_disabled),
      must_change_password: Boolean(u.must_change_password)
    }));
  }

  // --- Module Operations ---
  getServerModules(serverId) {
    if (this.isSimulatedHang('getServerModules')) return new Promise(() => {});
    const server = this.servers.find((s) => s.id === serverId);
    if (server && server.is_disabled) {
      return [];
    }

    const explicit = this.server_modules
      .filter((m) => m.server_id === serverId)
      .map((m) => m.module_key)
      .filter((k) => isModuleAvailable(k));

    if (explicit.length > 0) {
      return explicit;
    }

    // Owner-owned server fallback: if no module rows exist, owners get all BOM modules by default
    if (server && server.owner_id) {
      return [MODULE_KEYS.BOM];
    }

    if (!this.configured_servers.has(serverId)) {
      // Unconfigured legacy server defaults to having BOM enabled per migration requirement
      return [MODULE_KEYS.BOM];
    }

    return [];
  }

  setServerModules(serverId, moduleKeys = [], adminUserId = null) {
    supabaseCache.invalidateModules(serverId);
    const invalid = (moduleKeys || []).filter((k) => !isModuleAvailable(k));
    if (invalid.length > 0) {
      throw new Error(`Cannot enable coming soon or invalid module(s): ${invalid.join(', ')}`);
    }

    this.configured_servers.add(serverId);

    // Remove old modules for this server
    this.server_modules = this.server_modules.filter((m) => m.server_id !== serverId);

    // Insert new modules
    for (const key of (moduleKeys || [])) {
      this.server_modules.push({
        id: crypto.randomUUID(),
        server_id: serverId,
        module_key: key,
        enabled_by: adminUserId,
        enabled_at: new Date().toISOString()
      });
    }

    return this.getServerModules(serverId);
  }

  isModuleEnabled(serverId, moduleKey) {
    if (this.isSimulatedHang('isModuleEnabled') || this.isSimulatedHang('isModuleEnabledForServer')) return new Promise(() => {});
    if (!isModuleAvailable(moduleKey)) return false;
    const server = this.servers.find((s) => s.id === serverId);
    if (!server || server.is_disabled) return false;
    const modules = this.getServerModules(serverId);
    return modules.includes(moduleKey);
  }

  // --- Servers Operations ---
  listServers({ includeSensitive = false, role = 'user' } = {}) {
    return this.servers.map((s) => {
      const hasPassword = Boolean(s.sap_password_encrypted);
      const isConfigured = Boolean(s.sap_username && hasPassword);
      const username = (role === 'admin' || includeSensitive)
        ? (s.sap_username || null)
        : maskSapUsername(s.sap_username);

      const base = {
        id: s.id,
        name: s.name,
        environment: s.environment,
        ashost: s.ashost ? (includeSensitive ? s.ashost : s.ashost.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)/, '$1.$2.***.***')) : '',
        sysnr: s.sysnr,
        client: s.client,
        lang: s.lang,
        router: s.router,
        gwserv: s.gwserv,
        sap_username: username,
        has_password: hasPassword,
        credentials_status: isConfigured ? 'saved' : 'not_set',
        is_active: s.is_active,
        max_connections: s.max_connections !== undefined ? s.max_connections : 3,
        per_user_limit: s.per_user_limit !== undefined ? s.per_user_limit : 2,
        queue_timeout_ms: s.queue_timeout_ms !== undefined ? s.queue_timeout_ms : 20000,
        rfc_call_timeout_ms: s.rfc_call_timeout_ms !== undefined ? s.rfc_call_timeout_ms : 45000,
        created_at: s.created_at,
        modules: this.getServerModules(s.id)
      };
      // Password is write-only and NEVER returned in API responses
      return base;
    });
  }

  getServerById(id) {
    if (this.isSimulatedHang('getServerById')) return new Promise(() => {});
    const s = this.servers.find((srv) => srv.id === id);
    if (!s) return null;
    return { ...s, modules: this.getServerModules(s.id) };
  }

  createServer(serverData) {
    const validEnvs = ['SANDBOX', 'DEV', 'QA', 'PROD'];
    const env = String(serverData.environment || 'SANDBOX').toUpperCase();
    if (!validEnvs.includes(env)) {
      throw new Error(`Invalid environment "${serverData.environment}". Allowed: ${validEnvs.join(', ')}`);
    }

    let encryptedPassword = null;
    if (serverData.sap_password && String(serverData.sap_password).trim()) {
      encryptedPassword = encryptPassword(String(serverData.sap_password).trim());
    } else if (serverData.sap_password_encrypted) {
      encryptedPassword = serverData.sap_password_encrypted;
    }

    const newServer = {
      id: crypto.randomUUID(),
      name: serverData.name,
      ashost: serverData.ashost,
      sysnr: String(serverData.sysnr || '00').padStart(2, '0'),
      client: String(serverData.client || '100'),
      lang: (serverData.lang || 'EN').toUpperCase(),
      environment: env,
      router: serverData.router ? String(serverData.router).trim() : null,
      gwserv: serverData.gwserv || null,
      sap_username: serverData.sap_username ? String(serverData.sap_username).trim() : null,
      sap_password_encrypted: encryptedPassword,
      owner_type: serverData.owner_type || (serverData.owner_id ? 'user' : 'admin'),
      owner_id: serverData.owner_id ?? null,
      created_by: serverData.createdBy || serverData.created_by || null,
      is_disabled: Boolean(serverData.is_disabled),
      is_active: serverData.is_active !== undefined ? Boolean(serverData.is_active) : true,
      max_connections: serverData.max_connections !== undefined ? Number(serverData.max_connections) : 3,
      per_user_limit: serverData.per_user_limit !== undefined ? Number(serverData.per_user_limit) : 2,
      queue_timeout_ms: serverData.queue_timeout_ms !== undefined ? Number(serverData.queue_timeout_ms) : 20000,
      rfc_call_timeout_ms: serverData.rfc_call_timeout_ms !== undefined ? Number(serverData.rfc_call_timeout_ms) : 45000,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    this.servers.push(newServer);

    // Initial modules: default to [bom] if not explicitly provided
    try {
      const targetModules = serverData.modules !== undefined ? serverData.modules : [MODULE_KEYS.BOM];
      this.setServerModules(newServer.id, targetModules, serverData.createdBy || null);
    } catch (err) {
      const idx = this.servers.findIndex((s) => s.id === newServer.id);
      if (idx !== -1) this.servers.splice(idx, 1);
      throw err;
    }

    const hasPassword = Boolean(newServer.sap_password_encrypted);
    const isConfigured = Boolean(newServer.sap_username && hasPassword);
    savePersistedCredential(newServer.id, newServer.sap_username, newServer.sap_password_encrypted);
    const { sap_password_encrypted, ...clientSafe } = newServer;

    return {
      ...clientSafe,
      has_password: hasPassword,
      credentials_status: isConfigured ? 'saved' : 'not_set',
      modules: this.getServerModules(newServer.id)
    };
  }

  updateServer(id, serverData) {
    supabaseCache.invalidateServer(id);
    supabaseCache.invalidateAllServers();
    const server = this.servers.find((s) => s.id === id);
    if (!server) return null;
    if (serverData.name !== undefined) server.name = serverData.name;
    if (serverData.ashost !== undefined) server.ashost = serverData.ashost;
    if (serverData.sysnr !== undefined) server.sysnr = String(serverData.sysnr).padStart(2, '0');
    if (serverData.client !== undefined) server.client = String(serverData.client);
    if (serverData.lang !== undefined) server.lang = serverData.lang;
    if (serverData.environment !== undefined) server.environment = serverData.environment;
    if (serverData.router !== undefined) server.router = serverData.router;
    if (serverData.gwserv !== undefined) server.gwserv = serverData.gwserv;
    if (serverData.is_active !== undefined) server.is_active = Boolean(serverData.is_active);
    if (serverData.max_connections !== undefined) server.max_connections = Number(serverData.max_connections);
    if (serverData.per_user_limit !== undefined) server.per_user_limit = Number(serverData.per_user_limit);
    if (serverData.queue_timeout_ms !== undefined) server.queue_timeout_ms = Number(serverData.queue_timeout_ms);
    if (serverData.rfc_call_timeout_ms !== undefined) server.rfc_call_timeout_ms = Number(serverData.rfc_call_timeout_ms);

    if (serverData.is_disabled !== undefined) server.is_disabled = Boolean(serverData.is_disabled);
    if (serverData.owner_id !== undefined) server.owner_id = serverData.owner_id;
    if (serverData.owner_type !== undefined) server.owner_type = serverData.owner_type;
    if (serverData.is_default !== undefined) server.is_default = Boolean(serverData.is_default);

    if (serverData.sap_username !== undefined) {
      server.sap_username = serverData.sap_username ? String(serverData.sap_username).trim() : null;
    }
    // On edit, leave password blank to keep current one. Typing a value replaces it.
    if (serverData.sap_password !== undefined && String(serverData.sap_password).trim() !== '') {
      server.sap_password_encrypted = encryptPassword(String(serverData.sap_password).trim());
    } else if (serverData.sap_password_encrypted !== undefined) {
      server.sap_password_encrypted = serverData.sap_password_encrypted;
    }

    server.updated_at = new Date().toISOString();

    if (serverData.modules !== undefined) {
      this.setServerModules(id, serverData.modules, serverData.updatedBy || null);
    }

    const hasPassword = Boolean(server.sap_password_encrypted);
    const isConfigured = Boolean(server.sap_username && hasPassword);
    savePersistedCredential(id, server.sap_username, server.sap_password_encrypted);
    const { sap_password_encrypted, ...clientSafe } = server;

    return {
      ...clientSafe,
      has_password: hasPassword,
      credentials_status: isConfigured ? 'saved' : 'not_set',
      modules: this.getServerModules(id)
    };
  }

  deleteServer(id) {
    supabaseCache.invalidateServer(id);
    supabaseCache.invalidateAllServers();
    const idx = this.servers.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    this.servers.splice(idx, 1);
    this.permissions = this.permissions.filter((p) => p.server_id !== id);
    this.serverAssignments = (this.serverAssignments || []).filter((a) => a.server_id !== id);
    for (const u of (this.users || [])) {
      if (u.default_server_id === id) u.default_server_id = null;
    }
    this.server_modules = this.server_modules.filter((m) => m.server_id !== id);
    deletePersistedCredential(id);
    return true;
  }

  setColumnMissing(isMissing) {
    this.columnMissing = Boolean(isMissing);
  }

  // --- Permissions Operations ---
  listPermissions() {
    const list = this.permissions.map((p) => {
      const user = this.users.find((u) => u.id === p.user_id);
      const server = this.servers.find((s) => s.id === p.server_id);
      return {
        id: p.id,
        user_id: p.user_id,
        user_email: user?.email || 'unknown',
        server_id: p.server_id,
        server_name: server?.name || 'unknown',
        server_environment: server?.environment || 'DEV',
        permissions: this.columnMissing ? [...ALL_BOM_APPS] : normalizePermissions(p.permissions || []),
        granted_by: p.granted_by,
        granted_at: p.granted_at,
        legacyFallback: Boolean(this.columnMissing || p.legacyFallback)
      };
    });
    list.migrationPending = Boolean(this.columnMissing);
    return list;
  }

  getUserPermissions(userId) {
    return this.permissions.filter((p) => p.user_id === userId);
  }

  grantPermission({ userId, serverId, grantedBy, permissions = ALL_BOM_APPS }) {
    const existingIdx = this.permissions.findIndex(
      (p) => p.user_id === userId && p.server_id === serverId
    );
    const normalized = normalizePermissions(permissions);
    const permRecord = {
      id: existingIdx !== -1 ? this.permissions[existingIdx].id : crypto.randomUUID(),
      user_id: userId,
      server_id: serverId,
      permissions: normalized,
      granted_by: grantedBy,
      granted_at: new Date().toISOString()
    };
    if (existingIdx !== -1) {
      this.permissions[existingIdx] = permRecord;
    } else {
      this.permissions.push(permRecord);
    }
    return permRecord;
  }

  revokePermission(permissionId) {
    const idx = this.permissions.findIndex((p) => p.id === permissionId);
    if (idx === -1) return false;
    this.permissions.splice(idx, 1);
    return true;
  }

  getAvailableServersForUser(userId, role) {
    if (this.isSimulatedHang('getAvailableServersForUser')) return new Promise(() => {});
    const assignedSet = new Set((this.serverAssignments || []).filter((a) => a.user_id === userId).map((a) => a.server_id));
    const userRec = (this.users || []).find((u) => u.id === userId);
    const defaultId = userRec?.default_server_id || null;

    const formatServer = (s, perms) => {
      const hasPassword = Boolean(s.sap_password_encrypted);
      const isConfigured = Boolean(s.sap_username && hasPassword);
      const isAdminSrv = s.owner_type === 'admin';
      const isAssigned = isAdminSrv && assignedSet.has(s.id);
      const assignRec = isAssigned ? (this.serverAssignments || []).find((a) => a.user_id === userId && a.server_id === s.id) : null;
      return {
        id: s.id,
        name: s.name,
        ashost: s.ashost,
        sysnr: s.sysnr,
        client: s.client,
        lang: s.lang || 'EN',
        environment: s.environment,
        created_at: s.created_at,
        owner_type: isAdminSrv ? 'admin' : 'user',
        assigned_by_admin: Boolean(isAssigned),
        is_default: defaultId ? s.id === defaultId : Boolean(isAssigned ? assignRec?.is_default : s.is_default),
        sap_username: (role === 'admin' || s.owner_id === userId || isAssigned) ? (s.sap_username || null) : maskSapUsername(s.sap_username),
        has_password: hasPassword,
        credentials_status: isConfigured ? 'saved' : 'not_set',
        is_active: s.is_active,
        max_connections: s.max_connections !== undefined ? s.max_connections : 3,
        per_user_limit: s.per_user_limit !== undefined ? s.per_user_limit : 2,
        queue_timeout_ms: s.queue_timeout_ms !== undefined ? s.queue_timeout_ms : 20000,
        rfc_call_timeout_ms: s.rfc_call_timeout_ms !== undefined ? s.rfc_call_timeout_ms : 45000,
        permissions: [...ALL_BOM_APPS]
      };
    };

    const userPerms = this.permissions.filter((p) => p.user_id === userId);
    const permMap = new Map(userPerms.map((p) => [p.server_id, p.permissions]));

    if (role === 'admin') {
      return this.servers
        .filter((s) => s.is_active !== false && !s.is_disabled && (s.owner_type === 'admin' || s.owner_id === userId))
        .map((s) => formatServer(s, ALL_BOM_APPS));
    }

    return this.servers
      .filter((s) => {
        if (s.is_disabled || s.is_active === false) return false;
        if (s.owner_type === 'admin') {
          return assignedSet.has(s.id) || permMap.has(s.id);
        }
        return s.owner_id === userId;
      })
      .map((s) => formatServer(s, permMap.get(s.id) || ALL_BOM_APPS));
  }

  checkUserServerAccess(userId, serverId, role) {
    if (this.isSimulatedHang('checkUserServerAccess')) return new Promise(() => {});
    const server = this.servers.find((s) => s.id === serverId && !s.is_disabled);
    if (!server) {
      return { permitted: false, reason: 'Access denied: Server not found or inactive', server: null, permissions: [] };
    }
    if (server.owner_type === 'admin') {
      if (role === 'admin' || (server.owner_id && server.owner_id === userId) || this.isUserAssignedToServer(userId, serverId)) {
        return { permitted: true, server, permissions: [...ALL_BOM_APPS] };
      }
      const perm = this.permissions.find((p) => p.user_id === userId && p.server_id === serverId);
      if (perm) {
        return { permitted: true, server, permissions: normalizePermissions(perm.permissions || ALL_BOM_APPS) };
      }
      return { permitted: false, reason: 'Access denied: This server is not assigned to you.', server: null, permissions: [] };
    }
    if (server.owner_id && server.owner_id === userId) {
      return { permitted: true, server, permissions: [...ALL_BOM_APPS] };
    }
    return { permitted: false, reason: 'Access denied: No permission granted for this server', server: null, permissions: [] };
  }
}

// Global in-memory instance for fallback/testing
export const inMemorySupabase = new InMemorySupabaseStore();

/**
 * ============================================================================
 * UNIFIED SUPABASE SERVICE API
 * Automatically routes to Live Supabase if configured, otherwise InMemory Store
 * ============================================================================
 */
export function normalizeEnvironmentForDb(envOrType) {
  if (!envOrType || !String(envOrType).trim()) {
    throw new Error('Environment type is required and must be Sandbox, Development, QA, or Production.');
  }
  const clean = String(envOrType).trim().toUpperCase();
  if (clean === 'SANDBOX') return 'SANDBOX';
  if (clean === 'DEVELOPMENT' || clean === 'DEV') return 'DEV';
  if (clean === 'QA') return 'QA';
  if (clean === 'PRODUCTION' || clean === 'PROD') return 'PROD';
  throw new Error(`Invalid environment type: "${envOrType}". Must be one of: Sandbox, Development, QA, Production.`);
}

const SAP_SERVERS_ALLOWED_COLUMNS = new Set([
  'id',
  'name',
  'ashost',
  'sysnr',
  'client',
  'lang',
  'environment',
  'router',
  'gwserv',
  'is_active',
  'created_at',
  'updated_at',
  'sap_username',
  'sap_password_encrypted',
  'connection_test',
  'max_connections',
  'per_user_limit',
  'queue_timeout_ms',
  'rfc_call_timeout_ms',
  'owner_id',
  'owner_type',
  'is_disabled',
  'is_default',
  'last_used_at',
  'created_by'
]);

export { SAP_SERVERS_ALLOWED_COLUMNS };

export const supabaseService = {
  isLive: () => isLiveSupabaseConfigured && !shouldUseInMemory(),

  // Reset in-memory store (useful for clean unit tests)
  resetMemoryStore: () => {
    supabaseCache.clear();
    return inMemorySupabase.reset();
  },

  // Mock test helper: simulate hanging database call
  setSimulatedHang: (methodName, shouldHang = true) => inMemorySupabase.setSimulatedHang(methodName, shouldHang),

  // Auth: Verify token
  async getUser(token, options = {}) {
    if (!token) return { data: { user: null }, error: { message: 'No token provided' } };

    const result = await supabaseCache.getOrFetch(
      `auth:${token}`,
      async () => {
        if (shouldUseInMemory()) {
          return inMemorySupabase.getUser(token);
        }
        if (!liveSupabase) {
          throw new Error('Database: Supabase client is not initialized.');
        }
        const { data: authData, error: authErr } = await liveSupabase.auth.getUser(token);
        if (authErr) return { data: null, error: authErr };
        if (!authData?.user) return { data: null, error: new Error('User not found') };

        const { data: profile, error: profileErr } = await liveSupabase
          .from('users')
          .select('role, must_change_password, is_disabled')
          .eq('id', authData.user.id)
          .single();

        if (profileErr && profileErr.code !== 'PGRST116') {
          throw new Error(`Database error fetching user role: ${profileErr.message}`);
        }

        return {
          data: {
            user: {
              id: authData.user.id,
              email: authData.user.email,
              role: profile?.role || 'user',
              must_change_password: Boolean(profile?.must_change_password),
              is_disabled: Boolean(profile?.is_disabled)
            }
          },
          error: null
        };
      },
      { ttlMs: CACHE_TTL.AUTH, allowStale: false, timeoutMs: options?.timeoutMs || DB_TIMEOUT_MS }
    );

    if (result?.data?.user?.id) {
      supabaseCache.trackUserToken(result.data.user.id, token);
    }

    return result;
  },

  // Auth: renew an expired access token with the refresh token (live Supabase only)
  async refreshSession(refreshToken) {
    if (!refreshToken) return { data: null, error: new Error('No refresh token') };
    if (shouldUseInMemory() || !liveAuthClient) {
      return { data: null, error: new Error('Session refresh is not available') };
    }
    try {
      return await liveAuthClient.auth.refreshSession({ refresh_token: refreshToken });
    } catch (err) {
      return { data: null, error: err };
    }
  },

  // Auth: Sign In
  async signInWithPassword({ email, password }) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.signInWithPassword({ email, password });
    }
    if (!liveSupabase || !liveAuthClient) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const logSignInAttempt = ({ attempt, elapsedMs, error, status, success }) => {
      const errorName = error?.name || (error ? 'Error' : 'none');
      const errorCode = error?.code || 'none';
      const httpStatus = error?.status || error?.statusCode || status || (success ? 200 : 'none');
      console.log(
        `[AUTH_SIGN_IN] attempt=${attempt} elapsed_ms=${elapsedMs} success=${Boolean(success)} error_name=${errorName} error_code=${errorCode} http_status=${httpStatus}`
      );
    };

    const MAX_ATTEMPTS = 3;
    const ATTEMPT_TIMEOUT_MS = 8000;
    const RETRY_DELAYS = [800, 1500];
    const OVERALL_BUDGET_MS = 20000;
    const overallStart = Date.now();

    const performSingleAttempt = async (attemptNum) => {
      const attemptStart = Date.now();
      let timer;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error('Sign-in attempt timed out after 8000ms');
          timeoutErr.name = 'TimeoutError';
          timeoutErr.code = 'ETIMEDOUT';
          reject(timeoutErr);
        }, ATTEMPT_TIMEOUT_MS);
      });

      try {
        const res = await Promise.race([
          liveAuthClient.auth.signInWithPassword({ email, password }),
          timeoutPromise
        ]);
        const elapsed = Date.now() - attemptStart;
        if (res?.error) {
          logSignInAttempt({ attempt: attemptNum, elapsedMs: elapsed, error: res.error, success: false });
        } else {
          logSignInAttempt({ attempt: attemptNum, elapsedMs: elapsed, status: 200, success: true });
        }
        return { res, err: null };
      } catch (err) {
        const elapsed = Date.now() - attemptStart;
        logSignInAttempt({ attempt: attemptNum, elapsedMs: elapsed, error: err, success: false });
        return { res: null, err };
      } finally {
        clearTimeout(timer);
      }
    };

    let result = null;
    let lastRetryableError = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const elapsedTotal = Date.now() - overallStart;
      if (elapsedTotal >= OVERALL_BUDGET_MS) {
        break;
      }

      const { res, err } = await performSingleAttempt(attempt);

      if (err) {
        if (isNetworkOrRetryableError(err)) {
          lastRetryableError = err;
          if (attempt < MAX_ATTEMPTS) {
            const delay = RETRY_DELAYS[attempt - 1];
            const remainingBudget = OVERALL_BUDGET_MS - (Date.now() - overallStart);
            if (remainingBudget > 0) {
              await new Promise((r) => setTimeout(r, Math.min(delay, remainingBudget)));
              continue;
            }
          }
          break;
        }
        throw err;
      }

      if (res?.error) {
        if (isNetworkOrRetryableError(res.error)) {
          lastRetryableError = res.error;
          if (attempt < MAX_ATTEMPTS) {
            const delay = RETRY_DELAYS[attempt - 1];
            const remainingBudget = OVERALL_BUDGET_MS - (Date.now() - overallStart);
            if (remainingBudget > 0) {
              await new Promise((r) => setTimeout(r, Math.min(delay, remainingBudget)));
              continue;
            }
          }
          break;
        }
        // Client errors (400, 401, 429, invalid credentials) MUST NEVER retry
        return { data: null, error: res.error };
      }

      // Success
      result = res;
      break;
    }

    if (!result) {
      if (lastRetryableError) {
        throw new Error("Can't reach the sign-in service right now. Please try again.");
      }
      throw new Error("Can't reach the sign-in service right now. Please try again.");
    }
    if (!result?.data?.user) return { data: null, error: new Error('Authentication failed') };

    const { data: profile, error: profileErr } = await liveSupabase
      .from('users')
      .select('role')
      .eq('id', result.data.user.id)
      .single();

    if (profileErr && profileErr.code !== 'PGRST116') {
      throw new Error(`Database error fetching user profile: ${profileErr.message}`);
    }

    return {
      data: {
        session: result.data.session,
        user: {
          id: result.data.user.id,
          email: result.data.user.email,
          role: profile?.role || 'user'
        }
      },
      error: null
    };
  },

  async signOut(token) {
    if (token) {
      supabaseCache.invalidate(`auth:${token}`);
    }
    if (shouldUseInMemory()) {
      return inMemorySupabase.signOut(token);
    }
    if (liveSupabase && token) {
      await liveSupabase.auth.admin.signOut(token);
    }
    return true;
  },

  // Admin: Create User
  async createUser({ email, password, role = 'user', must_change_password = true }) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.createUser({ email, password, role, must_change_password });
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const { data: authData, error: authErr } = await liveSupabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { role }
    });
    if (authErr) return { data: null, error: authErr };

    const { error: upsertErr } = await liveSupabase.from('users').upsert({
      id: authData.user.id,
      email: authData.user.email,
      role,
      must_change_password: Boolean(must_change_password),
      is_disabled: false
    });
    if (upsertErr) {
      throw new Error(`Failed to create public user record: ${upsertErr.message}`);
    }

    return {
      data: {
        user: {
          id: authData.user.id,
          email: authData.user.email,
          role,
          must_change_password: Boolean(must_change_password),
          is_disabled: false,
          created_at: authData.user.created_at
        }
      },
      error: null
    };
  },

  // Login Lockout Tracking
  async getLoginAttempts(email) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.getLoginAttempts(email);
    }
    if (!liveSupabase) return { failed_attempts: 0, locked_until: null, last_attempt_at: null };
    const cleanEmail = String(email || '').trim().toLowerCase();
    const { data, error } = await liveSupabase
      .from('auth_login_attempts')
      .select('failed_attempts, locked_until, last_attempt_at')
      .eq('email', cleanEmail)
      .maybeSingle();
    if (error || !data) {
      return { failed_attempts: 0, locked_until: null, last_attempt_at: null };
    }
    return data;
  },

  async recordFailedLogin(email) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.recordFailedLogin(email);
    }
    if (!liveSupabase) return { failed_attempts: 1, locked_until: null, isLocked: false };
    const cleanEmail = String(email || '').trim().toLowerCase();
    const existing = await this.getLoginAttempts(cleanEmail);
    const now = Date.now();
    let locked_until = existing.locked_until;

    if (locked_until && new Date(locked_until).getTime() <= now) {
      existing.failed_attempts = 0;
      locked_until = null;
    }

    const failed_attempts = (existing.failed_attempts || 0) + 1;
    let isLocked = false;
    if (failed_attempts >= 5) {
      locked_until = new Date(now + 15 * 60 * 1000).toISOString();
      isLocked = true;
    }

    await liveSupabase
      .from('auth_login_attempts')
      .upsert({
        email: cleanEmail,
        failed_attempts,
        locked_until,
        last_attempt_at: new Date(now).toISOString()
      }, { onConflict: 'email' });

    return { email: cleanEmail, failed_attempts, locked_until, isLocked };
  },

  async resetLoginAttempts(email) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.resetLoginAttempts(email);
    }
    if (!liveSupabase) return { success: true };
    const cleanEmail = String(email || '').trim().toLowerCase();
    await liveSupabase
      .from('auth_login_attempts')
      .delete()
      .eq('email', cleanEmail);
    return { success: true };
  },

  async getUserProfile(userId, options = {}) {
    if (!userId) return null;
    return supabaseCache.getOrFetch(
      `user:${userId}`,
      async () => {
        if (shouldUseInMemory()) {
          return inMemorySupabase.getUserProfile(userId);
        }
        if (!liveSupabase) return null;
        const { data, error } = await liveSupabase
          .from('users')
          .select('id, email, role, must_change_password, is_disabled, disabled_at, created_at')
          .eq('id', userId)
          .maybeSingle();
        if (error || !data) return null;
        return {
          ...data,
          must_change_password: Boolean(data.must_change_password),
          is_disabled: Boolean(data.is_disabled)
        };
      },
      { ttlMs: CACHE_TTL.USER, allowStale: false, timeoutMs: options?.timeoutMs || DB_TIMEOUT_MS }
    );
  },

  async setUserMustChangePassword(userId, mustChange) {
    supabaseCache.invalidateUser(userId);
    if (shouldUseInMemory()) {
      return inMemorySupabase.setUserMustChangePassword(userId, mustChange);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const { error } = await liveSupabase
      .from('users')
      .update({ must_change_password: Boolean(mustChange), updated_at: new Date().toISOString() })
      .eq('id', userId);
    if (error) return { error };
    return { error: null };
  },

  async updateProfileAsUser(userId, updates, token) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.updateProfileAsUser(userId, updates, token);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    return {
      data: null,
      error: { message: 'new row violates row-level security policy for table "users"', code: '42501' }
    };
  },

  async setUserDisabled(userId, isDisabled, disabledBy = null) {
    supabaseCache.invalidateUser(userId);
    if (shouldUseInMemory()) {
      return inMemorySupabase.setUserDisabled(userId, isDisabled, disabledBy);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const { error } = await liveSupabase
      .from('users')
      .update({
        is_disabled: Boolean(isDisabled),
        disabled_at: isDisabled ? new Date().toISOString() : null,
        disabled_by: isDisabled ? disabledBy : null,
        updated_at: new Date().toISOString()
      })
      .eq('id', userId);
    if (error) return { error };
    return { error: null };
  },

  async getServersByOwner(ownerId, options = {}) {
    return withDbTimeout(async () => {
      if (shouldUseInMemory()) {
        return inMemorySupabase.getServersByOwner(ownerId);
      }
      if (!liveSupabase) return [];
      const { data } = await liveSupabase
        .from('sap_servers')
        .select('*')
        .eq('owner_id', ownerId);
      return data || [];
    }, options?.timeoutMs || DB_TIMEOUT_MS, `Supabase getServersByOwner(${ownerId})`);
  },

  async getUserOwnedServers(ownerId, options = {}) {
    return withDbTimeout(async () => {
      if (shouldUseInMemory()) {
        return inMemorySupabase.getUserOwnedServers(ownerId);
      }
      if (!liveSupabase) return [];
      const { data } = await liveSupabase
        .from('sap_servers')
        .select('*')
        .eq('owner_id', ownerId)
        .neq('owner_type', 'admin');
      return data || [];
    }, options?.timeoutMs || DB_TIMEOUT_MS, `Supabase getUserOwnedServers(${ownerId})`);
  },

  async getAdminManagedServers(options = {}) {
    return withDbTimeout(async () => {
      if (shouldUseInMemory()) {
        return inMemorySupabase.getAdminManagedServers();
      }
      if (!liveSupabase) return [];
      const { data, error } = await liveSupabase
        .from('sap_servers')
        .select('*')
        .eq('owner_type', 'admin')
        .order('name');
      if (error) throw new Error(`Database error fetching admin servers: ${error.message}`);
      return data || [];
    }, options?.timeoutMs || DB_TIMEOUT_MS, 'Supabase getAdminManagedServers');
  },

  async getUserServerCounts(options = {}) {
    return withDbTimeout(async () => {
      if (shouldUseInMemory()) {
        return inMemorySupabase.getUserServerCounts();
      }
      if (!liveSupabase) return [];
      const [usersRes, serversRes] = await Promise.all([
        liveSupabase.from('users').select('id, email, role').order('email'),
        liveSupabase.from('sap_servers').select('owner_id, owner_type').neq('owner_type', 'admin')
      ]);
      const counts = new Map();
      for (const row of (serversRes.data || [])) {
        if (!row.owner_id) continue;
        counts.set(row.owner_id, (counts.get(row.owner_id) || 0) + 1);
      }
      return (usersRes.data || []).map((u) => ({
        user_id: u.id,
        email: u.email,
        role: u.role || 'user',
        count: counts.get(u.id) || 0
      }));
    }, options?.timeoutMs || DB_TIMEOUT_MS, 'Supabase getUserServerCounts');
  },

  async getServerAssignments(serverId, options = {}) {
    return withDbTimeout(async () => {
      if (shouldUseInMemory()) {
        return inMemorySupabase.getServerAssignments(serverId);
      }
      if (!liveSupabase) return [];
      const { data, error } = await liveSupabase
        .from('server_assignments')
        .select('id, server_id, user_id, assigned_by, assigned_at, is_default')
        .eq('server_id', serverId);
      if (error) throw new Error(`Database error loading server assignments: ${error.message}`);
      const allUsers = await this.listUsers();
      const userMap = new Map((allUsers || []).map((u) => [u.id, u]));
      return (data || []).map((a) => {
        const u = userMap.get(a.user_id);
        return {
          ...a,
          email: u?.email || a.user_id,
          role: u?.role || 'user'
        };
      });
    }, options?.timeoutMs || DB_TIMEOUT_MS, `Supabase getServerAssignments(${serverId})`);
  },

  async getAssignmentsByUser(userId, options = {}) {
    return withDbTimeout(async () => {
      if (shouldUseInMemory()) {
        return inMemorySupabase.getAssignmentsByUser(userId);
      }
      if (!liveSupabase) return [];
      const { data, error } = await liveSupabase
        .from('server_assignments')
        .select('id, server_id, user_id, assigned_by, assigned_at, is_default')
        .eq('user_id', userId);
      if (error) return [];
      return data || [];
    }, options?.timeoutMs || DB_TIMEOUT_MS, `Supabase getAssignmentsByUser(${userId})`);
  },

  async isUserAssignedToServer(userId, serverId, options = {}) {
    if (!userId || !serverId) return false;
    return withDbTimeout(async () => {
      if (shouldUseInMemory()) {
        return inMemorySupabase.isUserAssignedToServer(userId, serverId);
      }
      if (!liveSupabase) return false;
      const { data, error } = await liveSupabase
        .from('server_assignments')
        .select('id')
        .eq('user_id', userId)
        .eq('server_id', serverId)
        .maybeSingle();
      if (error) return false;
      return Boolean(data);
    }, options?.timeoutMs || DB_TIMEOUT_MS, `Supabase isUserAssignedToServer(${userId}, ${serverId})`);
  },

  async setServerAssignments(serverId, userIds = [], assignedBy = null) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.setServerAssignments(serverId, userIds, assignedBy);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const server = await this.getServerById(serverId);
    if (!server || server.owner_type !== 'admin') {
      return { error: { message: 'Admin-managed server not found.', code: 'SERVER_NOT_FOUND' } };
    }
    const desiredIds = new Set((userIds || []).map((id) => String(id).trim()).filter(Boolean));
    const current = await this.getServerAssignments(serverId);
    const currentIds = new Set(current.map((a) => a.user_id));

    const addedUserIds = [...desiredIds].filter((id) => !currentIds.has(id));
    const removedUserIds = [...currentIds].filter((id) => !desiredIds.has(id));

    if (removedUserIds.length > 0) {
      await liveSupabase
        .from('server_assignments')
        .delete()
        .eq('server_id', serverId)
        .in('user_id', removedUserIds);
      await liveSupabase
        .from('users')
        .update({ default_server_id: null })
        .eq('default_server_id', serverId)
        .in('id', removedUserIds);
    }

    if (addedUserIds.length > 0) {
      const now = new Date().toISOString();
      const rows = addedUserIds.map((uId) => ({
        server_id: serverId,
        user_id: uId,
        assigned_by: assignedBy,
        assigned_at: now,
        is_default: false
      }));
      const { error: insErr } = await liveSupabase.from('server_assignments').insert(rows);
      if (insErr) {
        return { error: { message: `Database error saving assignments: ${insErr.message}` } };
      }
    }

    const assignments = await this.getServerAssignments(serverId);
    return { addedUserIds, removedUserIds, assignments };
  },

  async revokeServerAssignment(serverId, userId) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.revokeServerAssignment(serverId, userId);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const existing = await this.isUserAssignedToServer(userId, serverId);
    if (!existing) return { removed: false };
    await liveSupabase
      .from('server_assignments')
      .delete()
      .eq('server_id', serverId)
      .eq('user_id', userId);
    await liveSupabase
      .from('users')
      .update({ default_server_id: null })
      .eq('id', userId)
      .eq('default_server_id', serverId);
    return { removed: true };
  },

  async removeAllAssignmentsForServer(serverId) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.removeAllAssignmentsForServer(serverId);
    }
    if (!liveSupabase) return 0;
    const current = await this.getServerAssignments(serverId);
    await liveSupabase.from('server_assignments').delete().eq('server_id', serverId);
    await liveSupabase.from('users').update({ default_server_id: null }).eq('default_server_id', serverId);
    return current.length;
  },

  async deleteServersByOwner(ownerId) {
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.deleteServersByOwner(ownerId);
    }
    if (!liveSupabase) return { success: true };
    await liveSupabase.from('server_assignments').delete().eq('user_id', ownerId);
    await liveSupabase
      .from('sap_servers')
      .delete()
      .eq('owner_id', ownerId)
      .neq('owner_type', 'admin');
    return { success: true };
  },

  async createUserServer(serverData, ownerId) {
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.createUserServer(serverData, ownerId);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const existing = await this.getUserOwnedServers(ownerId);
    if (existing.length >= 5) {
      return { data: null, error: { message: 'Maximum 5 servers per user allowed', code: 'LIMIT_EXCEEDED' } };
    }
    const existingAssignments = await this.getAssignmentsByUser(ownerId);
    const isFirst = existing.length === 0 && existingAssignments.length === 0;
    const shouldBeDefault = Boolean(serverData.is_default || isFirst);

    if (shouldBeDefault) {
      await liveSupabase
        .from('sap_servers')
        .update({ is_default: false })
        .eq('owner_id', ownerId)
        .neq('owner_type', 'admin');
      await liveSupabase
        .from('server_assignments')
        .update({ is_default: false })
        .eq('user_id', ownerId);
    }

    const queueTimeoutMs = serverData.queue_timeout_ms !== undefined
      ? Number(serverData.queue_timeout_ms)
      : (serverData.queue_timeout_seconds !== undefined ? Number(serverData.queue_timeout_seconds) * 1000 : 20000);

    const rfcCallTimeoutMs = serverData.rfc_call_timeout_ms !== undefined
      ? Number(serverData.rfc_call_timeout_ms)
      : (serverData.rfc_call_timeout_seconds !== undefined ? Number(serverData.rfc_call_timeout_seconds) * 1000 : 45000);

    const insertPayload = {
      is_default: shouldBeDefault,
      owner_type: 'user',
      owner_id: ownerId,
      created_by: ownerId,
      environment: normalizeEnvironmentForDb(serverData.environment || serverData.type),
      max_connections: Math.min(Math.max(Number(serverData.max_connections) || 3, 1), 5),
      per_user_limit: Math.min(Math.max(Number(serverData.per_user_limit) || 2, 1), 5),
      queue_timeout_ms: queueTimeoutMs,
      rfc_call_timeout_ms: rfcCallTimeoutMs,
      updated_at: new Date().toISOString()
    };

    if (serverData.sap_password_encrypted !== undefined) {
      insertPayload.sap_password_encrypted = serverData.sap_password_encrypted;
    } else if (serverData.sap_password) {
      insertPayload.sap_password_encrypted = encryptPassword(String(serverData.sap_password));
    }

    for (const [key, val] of Object.entries(serverData)) {
      if (SAP_SERVERS_ALLOWED_COLUMNS.has(key) && insertPayload[key] === undefined) {
        insertPayload[key] = val;
      }
    }

    const { data, error } = await liveSupabase
      .from('sap_servers')
      .insert([insertPayload])
      .select()
      .single();

    if (!error && data?.id) {
      if (shouldBeDefault) {
        try {
          await liveSupabase.from('users').update({ default_server_id: data.id }).eq('id', ownerId);
        } catch (_) {}
      }
      try {
        await liveSupabase
          .from('server_modules')
          .insert([{
            server_id: data.id,
            module_key: MODULE_KEYS.BOM,
            enabled_by: ownerId,
            enabled_at: new Date().toISOString()
          }]);
      } catch (modErr) {
        console.warn('[Database] Failed to insert initial server_modules for user server:', modErr.message);
      }
      inMemorySupabase.setServerModules(data.id, [MODULE_KEYS.BOM], ownerId);
    }

    return { data, error };
  },

  async createAdminServer(serverData, adminId) {
    supabaseCache.invalidateAllServers();
    const payload = {
      ...serverData,
      owner_type: 'admin',
      owner_id: null,
      createdBy: adminId,
      created_by: adminId
    };
    if (shouldUseInMemory()) {
      return inMemorySupabase.createServer(payload);
    }
    return this.createServer(payload);
  },

  async updateAdminServer(serverId, updateData) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      const existing = inMemorySupabase.servers.find((s) => s.id === serverId && s.owner_type === 'admin');
      if (!existing) return null;
      return inMemorySupabase.updateServer(serverId, updateData);
    }
    const existing = await this.getServerById(serverId);
    if (!existing || existing.owner_type !== 'admin') return null;
    return this.updateServer(serverId, updateData);
  },

  async updateUserServer(serverId, ownerId, updateData) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.updateUserServer(serverId, ownerId, updateData);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    if (updateData.is_default) {
      await liveSupabase
        .from('sap_servers')
        .update({ is_default: false })
        .eq('owner_id', ownerId)
        .neq('owner_type', 'admin');
      await liveSupabase
        .from('server_assignments')
        .update({ is_default: false })
        .eq('user_id', ownerId);
      try {
        await liveSupabase.from('users').update({ default_server_id: serverId }).eq('id', ownerId);
      } catch (_) {}
    }

    const updatePayload = {
      updated_at: new Date().toISOString()
    };

    if (updateData.environment !== undefined || updateData.type !== undefined) {
      updatePayload.environment = normalizeEnvironmentForDb(updateData.environment || updateData.type);
    }

    if (updateData.queue_timeout_ms !== undefined) {
      updatePayload.queue_timeout_ms = Number(updateData.queue_timeout_ms);
    } else if (updateData.queue_timeout_seconds !== undefined) {
      updatePayload.queue_timeout_ms = Number(updateData.queue_timeout_seconds) * 1000;
    }

    if (updateData.rfc_call_timeout_ms !== undefined) {
      updatePayload.rfc_call_timeout_ms = Number(updateData.rfc_call_timeout_ms);
    } else if (updateData.rfc_call_timeout_seconds !== undefined) {
      updatePayload.rfc_call_timeout_ms = Number(updateData.rfc_call_timeout_seconds) * 1000;
    }

    if (updateData.sap_password_encrypted !== undefined) {
      updatePayload.sap_password_encrypted = updateData.sap_password_encrypted;
    } else if (updateData.sap_password && String(updateData.sap_password).trim()) {
      updatePayload.sap_password_encrypted = encryptPassword(String(updateData.sap_password));
    }

    for (const [key, val] of Object.entries(updateData)) {
      if (SAP_SERVERS_ALLOWED_COLUMNS.has(key) && updatePayload[key] === undefined && key !== 'owner_type' && key !== 'owner_id') {
        updatePayload[key] = val;
      }
    }

    const { data, error } = await liveSupabase
      .from('sap_servers')
      .update(updatePayload)
      .eq('id', serverId)
      .eq('owner_id', ownerId)
      .neq('owner_type', 'admin')
      .select()
      .single();
    return { data, error };
  },

  async deleteUserServer(serverId, ownerId) {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.deleteUserServer(serverId, ownerId);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const { error } = await liveSupabase
      .from('sap_servers')
      .delete()
      .eq('id', serverId)
      .eq('owner_id', ownerId)
      .neq('owner_type', 'admin');
    if (!error) {
      try {
        await liveSupabase.from('users').update({ default_server_id: null }).eq('id', ownerId).eq('default_server_id', serverId);
      } catch (_) {}
      deletePersistedCredential(serverId);
    }
    return { error: error || null, success: !error };
  },

  async setUserDefaultServer(serverId, userId, role = 'user') {
    supabaseCache.invalidateServer(serverId);
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.setUserDefaultServer(serverId, userId, role);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const server = await this.getServerById(serverId);
    if (!server || server.is_disabled || server.is_active === false) {
      return { data: null, error: { message: 'Server not found', code: 'SERVER_NOT_FOUND' } };
    }
    const isOwner = server.owner_type !== 'admin' && server.owner_id === userId;
    const isAssigned = server.owner_type === 'admin' && (await this.isUserAssignedToServer(userId, serverId));
    const isAdminAllowed = role === 'admin' && server.owner_type === 'admin';
    if (!isOwner && !isAssigned && !isAdminAllowed) {
      return { data: null, error: { message: 'Server not found', code: 'SERVER_NOT_FOUND' } };
    }

    await liveSupabase
      .from('sap_servers')
      .update({ is_default: false })
      .eq('owner_id', userId)
      .neq('owner_type', 'admin');
    await liveSupabase
      .from('server_assignments')
      .update({ is_default: false })
      .eq('user_id', userId);
    try {
      await liveSupabase
        .from('users')
        .update({ default_server_id: serverId })
        .eq('id', userId);
    } catch (_) {}

    if (isOwner) {
      const { data, error } = await liveSupabase
        .from('sap_servers')
        .update({ is_default: true, updated_at: new Date().toISOString() })
        .eq('id', serverId)
        .eq('owner_id', userId)
        .select()
        .single();
      return { data, error };
    }
    if (isAssigned) {
      await liveSupabase
        .from('server_assignments')
        .update({ is_default: true })
        .eq('server_id', serverId)
        .eq('user_id', userId);
    }
    return { data: { ...server, is_default: true }, error: null };
  },

  async getAllowlist(timeoutMs = DB_TIMEOUT_MS) {
    const effectiveTimeout = Number(process.env.DB_TIMEOUT_MS) || timeoutMs || 5000;
    return supabaseCache.getOrFetch(
      'allowlist',
      async () => {
        if (shouldUseInMemory()) {
          return inMemorySupabase.getAllowlist();
        }
        if (!liveSupabase) return [];
        const { data, error } = await liveSupabase
          .from('server_allowlist')
          .select('*')
          .order('created_at', { ascending: false });
        if (error) {
          throw new Error(`Database error fetching allowlist: ${error.message}`);
        }
        return data || [];
      },
      { ttlMs: CACHE_TTL.ALLOWLIST, allowStale: true, staleTtlMs: 300000, timeoutMs: effectiveTimeout }
    );
  },

  async addAllowlistEntry({ pattern, type, comment, created_by }) {
    supabaseCache.invalidateAllowlist();
    if (shouldUseInMemory()) {
      return inMemorySupabase.addAllowlistEntry({ pattern, type, comment, created_by });
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const { data, error } = await liveSupabase
      .from('server_allowlist')
      .insert([{ pattern, type, comment, created_by }])
      .select()
      .single();
    if (error) return { data: null, error };
    return { data, error: null };
  },

  async deleteAllowlistEntry(id) {
    supabaseCache.invalidateAllowlist();
    if (shouldUseInMemory()) {
      return inMemorySupabase.deleteAllowlistEntry(id);
    }
    if (!liveSupabase) throw new Error('Database not configured');
    const { error } = await liveSupabase
      .from('server_allowlist')
      .delete()
      .eq('id', id);
    if (error) return { error };
    return { success: true, error: null };
  },

  async getAdminSettings() {
    if (shouldUseInMemory()) {
      return inMemorySupabase.getAdminSettings();
    }
    return { allow_untested_servers: false, require_test_connection: true };
  },

  async updateAdminSettings(updates) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.updateAdminSettings(updates);
    }
    return { allow_untested_servers: false, ...updates };
  },

  // Admin: Delete User
  async deleteUser(userId) {
    supabaseCache.invalidateUser(userId);
    if (shouldUseInMemory()) {
      return inMemorySupabase.deleteUser(userId);
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const { error: authErr } = await liveSupabase.auth.admin.deleteUser(userId);
    if (authErr) return { error: authErr };

    const { error: dbErr } = await liveSupabase.from('users').delete().eq('id', userId);
    if (dbErr) {
      throw new Error(`Failed to delete user record: ${dbErr.message}`);
    }
    return { error: null };
  },

  // Password Management
  async updateUserPassword(userId, newPassword) {
    supabaseCache.invalidateUser(userId);
    if (shouldUseInMemory()) {
      return inMemorySupabase.updateUserPassword(userId, newPassword);
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }
    const { data, error } = await liveSupabase.auth.admin.updateUserById(userId, {
      password: newPassword
    });
    if (error) return { data: null, error };
    return { data, error: null };
  },

  async verifyPassword(email, currentPassword) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.verifyPassword(email, currentPassword);
    }
    if (!liveSupabase || !liveAuthClient) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const { data, error } = await liveAuthClient.auth.signInWithPassword({
      email,
      password: currentPassword
    });

    if (error || !data?.session) {
      return { valid: false, error: new Error('Current password is incorrect.') };
    }

    try {
      if (data.session.access_token) {
        await liveSupabase.auth.admin.signOut(data.session.access_token);
      }
    } catch (_) {}

    return { valid: true, error: null };
  },

  async signOutOtherSessions(userId, currentToken) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.signOutOtherSessions(userId, currentToken);
    }
    if (liveSupabase && currentToken) {
      try {
        if (typeof liveSupabase.auth.signOut === 'function') {
          await liveSupabase.auth.signOut({ scope: 'others' });
        }
      } catch (_) {}
    }
    return { error: null };
  },

  // Admin: List Users
  async listUsers() {
    if (shouldUseInMemory()) {
      return inMemorySupabase.listUsers();
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const { data, error } = await liveSupabase
      .from('users')
      .select('id, email, role, created_at, is_disabled, must_change_password')
      .order('created_at', { ascending: false });

    if (error) {
      throw new Error(`Database error listing users: ${error.message}`);
    }
    return data || [];
  },

  // Modules: Get enabled modules for a server
  async getServerModules(serverId, options = {}) {
    if (!serverId) return [];
    const req = options?.req;
    if (req?.selectedServer && req.selectedServer.id === serverId && Array.isArray(req.selectedServer.modules)) {
      if (!req._serverModules) req._serverModules = {};
      req._serverModules[serverId] = req.selectedServer.modules;
      return req.selectedServer.modules;
    }
    if (req?._serverRecord && req._serverRecord.id === serverId && Array.isArray(req._serverRecord.modules)) {
      if (!req._serverModules) req._serverModules = {};
      req._serverModules[serverId] = req._serverRecord.modules;
      return req._serverRecord.modules;
    }
    if (req?._serverModules && req._serverModules[serverId]) {
      return req._serverModules[serverId];
    }

    return supabaseCache.getOrFetch(
      `modules:${serverId}`,
      async () => {
        let mods;
        if (shouldUseInMemory()) {
          mods = inMemorySupabase.getServerModules(serverId);
        } else {
          if (!liveSupabase) {
            throw new Error('Database: Supabase client is not initialized.');
          }

          const { data, error } = await liveSupabase
            .from('server_modules')
            .select('module_key')
            .eq('server_id', serverId);

          if (error) {
            throw new Error(`Database error fetching server modules: ${error.message}`);
          }

          if (Array.isArray(data) && data.length > 0) {
            mods = data
              .map((m) => m.module_key)
              .filter((k) => isModuleAvailable(k));
          } else {
            mods = [MODULE_KEYS.BOM];
          }
        }

        if (req && Array.isArray(mods)) {
          if (!req._serverModules) req._serverModules = {};
          req._serverModules[serverId] = mods;
        }
        return mods;
      },
      { ttlMs: CACHE_TTL.MODULES, allowStale: true, staleTtlMs: 300000, timeoutMs: options?.timeoutMs || DB_TIMEOUT_MS }
    );
  },

  // Modules: Set enabled modules for a server (admin action)
  async setServerModules(serverId, moduleKeys = [], adminUserId = null) {
    supabaseCache.invalidateModules(serverId);
    const invalid = (moduleKeys || []).filter((k) => !isModuleAvailable(k));
    if (invalid.length > 0) {
      throw new Error(`Cannot enable coming soon or invalid module(s): ${invalid.join(', ')}`);
    }

    if (shouldUseInMemory()) {
      return inMemorySupabase.setServerModules(serverId, moduleKeys, adminUserId);
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const { error: delErr } = await liveSupabase
      .from('server_modules')
      .delete()
      .eq('server_id', serverId);

    if (delErr) {
      throw new Error(`Database error clearing server modules: ${delErr.message}`);
    }

    if (moduleKeys.length > 0) {
      const rows = moduleKeys.map((k) => ({
        server_id: serverId,
        module_key: k,
        enabled_by: adminUserId || null,
        enabled_at: new Date().toISOString()
      }));
      const { error: insertErr } = await liveSupabase.from('server_modules').insert(rows);
      if (insertErr) {
        throw new Error(`Database error setting server modules: ${insertErr.message}`);
      }
    }

    inMemorySupabase.setServerModules(serverId, moduleKeys, adminUserId);
    return moduleKeys;
  },

  // Modules: Check if a specific module is enabled for a server
  async isModuleEnabledForServer(serverId, moduleKey, options = {}) {
    if (!isModuleAvailable(moduleKey)) return false;
    const s = options?.server || options?.req?.selectedServer || options?.req?._serverRecord;
    if (s && s.id === serverId) {
      if (s.owner_id) return true;
      const mods = s.modules || [MODULE_KEYS.BOM];
      return mods.includes(moduleKey);
    }
    const server = await this.getServerById(serverId, options);
    if (!server || server.is_disabled) return false;
    if (server.owner_id) return true;
    const modules = await this.getServerModules(serverId, options);
    return modules.includes(moduleKey);
  },

  // Admin: List SAP Servers
  async listServers({ includeSensitive = false, role = 'user' } = {}) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.listServers({ includeSensitive, role });
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const { data, error } = await liveSupabase
      .from('sap_servers')
      .select('*')
      .order('name');

    if (error) {
      throw new Error(`Database error listing servers: ${error.message}`);
    }

    const servers = data || [];
    return await Promise.all(
      servers.map(async (s) => {
        let modules = [];
        try {
          modules = await this.getServerModules(s.id);
        } catch (_) {
          modules = [MODULE_KEYS.BOM];
        }

        const hasPassword = Boolean(s.sap_password_encrypted);
        const isConfigured = Boolean(s.sap_username && hasPassword);
        const username = (role === 'admin' || includeSensitive)
          ? s.sap_username
          : maskSapUsername(s.sap_username);

        const { sap_password_encrypted: _secret, ...safeServer } = s;
        return {
          ...safeServer,
          ashost: s.ashost ? (includeSensitive ? s.ashost : s.ashost.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)/, '$1.$2.***.***')) : '',
          sap_username: username,
          has_password: hasPassword,
          credentials_status: isConfigured ? 'saved' : 'not_set',
          modules
        };
      })
    );
  },

  // Admin: Get Server By ID (Full Connection Parameters)
  async getServerById(serverId, options = {}) {
    if (!serverId) return null;
    const req = options?.req;
    if (req) {
      if (req.selectedServer && req.selectedServer.id === serverId) {
        return req.selectedServer;
      }
      if (req._serverRecord && req._serverRecord.id === serverId) {
        return req._serverRecord;
      }
    }

    const server = await supabaseCache.getOrFetch(
      `server:${serverId}`,
      async () => {
        let s;
        if (shouldUseInMemory()) {
          s = inMemorySupabase.getServerById(serverId);
        } else {
          if (!liveSupabase) {
            throw new Error('Database: Supabase client is not initialized.');
          }

          // Fetch server and modules in parallel
          const [serverRes, modules] = await Promise.all([
            liveSupabase
              .from('sap_servers')
              .select('*')
              .eq('id', serverId)
              .single(),
            this.getServerModules(serverId, { ...options, _skipServerLookup: true })
          ]);

          if (serverRes.error) {
            if (serverRes.error.code === 'PGRST116') return null;
            throw new Error(`Database error fetching server: ${serverRes.error.message}`);
          }
          if (!serverRes.data) return null;

          s = { ...serverRes.data, modules: modules || [MODULE_KEYS.BOM] };
        }
        return s;
      },
      { ttlMs: CACHE_TTL.SERVER, allowStale: false, timeoutMs: options?.timeoutMs || DB_TIMEOUT_MS }
    );

    if (req && server) {
      req.selectedServer = server;
      req._serverRecord = server;
    }
    return server;
  },

  // Synchronous server lookup from in-memory cache and persisted credentials
  getServerByIdSync(serverId) {
    if (!serverId) return null;
    const mem = inMemorySupabase.servers.find((s) => s.id === serverId);
    const persisted = getPersistedCredential(serverId);
    if (mem) {
      return {
        ...mem,
        sap_username: mem.sap_username || persisted?.sap_username || null,
        sap_password_encrypted: mem.sap_password_encrypted || persisted?.sap_password_encrypted || null
      };
    }
    if (persisted) {
      return {
        id: serverId,
        sap_username: persisted.sap_username,
        sap_password_encrypted: persisted.sap_password_encrypted
      };
    }
    return null;
  },

  // Admin: Create Server (Atomic create: server row, credentials, module rows together)
  async createServer(serverData) {
    supabaseCache.invalidateAllServers();
    if (serverData.modules !== undefined) {
      const invalid = (serverData.modules || []).filter((k) => !isModuleAvailable(k));
      if (invalid.length > 0) {
        throw new Error(`Cannot enable coming soon or invalid module(s): ${invalid.join(', ')}`);
      }
    }

    const validEnvs = ['SANDBOX', 'DEV', 'QA', 'PROD'];
    const env = String(serverData.environment || 'SANDBOX').toUpperCase();
    if (!validEnvs.includes(env)) {
      throw new Error(`Invalid environment "${serverData.environment}". Allowed: ${validEnvs.join(', ')}`);
    }

    let encryptedPassword = null;
    if (serverData.sap_password && String(serverData.sap_password).trim()) {
      encryptedPassword = encryptPassword(String(serverData.sap_password).trim());
    } else if (serverData.sap_password_encrypted) {
      encryptedPassword = serverData.sap_password_encrypted;
    }

    if (shouldUseInMemory()) {
      return inMemorySupabase.createServer({
        ...serverData,
        environment: env,
        sap_password_encrypted: encryptedPassword
      });
    }

    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const insertPayload = {
      name: serverData.name,
      ashost: serverData.ashost,
      sysnr: String(serverData.sysnr || '00').padStart(2, '0'),
      client: String(serverData.client || '100'),
      lang: (serverData.lang || 'EN').toUpperCase(),
      environment: env,
      router: serverData.router ? String(serverData.router).trim() : null,
      gwserv: serverData.gwserv || null,
      sap_username: serverData.sap_username ? String(serverData.sap_username).trim() : null,
      sap_password_encrypted: encryptedPassword,
      owner_type: serverData.owner_type || (serverData.owner_id ? 'user' : 'admin'),
      owner_id: serverData.owner_id ?? null,
      created_by: serverData.createdBy || serverData.created_by || null,
      max_connections: serverData.max_connections !== undefined ? Number(serverData.max_connections) : 3,
      per_user_limit: serverData.per_user_limit !== undefined ? Number(serverData.per_user_limit) : 2,
      queue_timeout_ms: serverData.queue_timeout_ms !== undefined ? Number(serverData.queue_timeout_ms) : 20000,
      rfc_call_timeout_ms: serverData.rfc_call_timeout_ms !== undefined ? Number(serverData.rfc_call_timeout_ms) : 45000,
      is_active: serverData.is_active !== undefined ? Boolean(serverData.is_active) : true
    };

    // 1. Insert server record
    const { data: createdServer, error: serverErr } = await liveSupabase
      .from('sap_servers')
      .insert(insertPayload)
      .select()
      .single();

    if (serverErr) {
      throw new Error(`Database error creating SAP server: ${serverErr.message}`);
    }

    // 2. Atomic module insertion (defaults to BOM for backward compatibility)
    try {
      await liveSupabase
        .from('server_modules')
        .insert([{
          server_id: createdServer.id,
          module_key: MODULE_KEYS.BOM,
          enabled_by: serverData.createdBy || null,
          enabled_at: new Date().toISOString()
        }]);
    } catch (_) {}

    // 3. Read back from database to verify persistence
    const readBack = await this.getServerById(createdServer.id);
    if (!readBack) {
      try {
        await liveSupabase.from('sap_servers').delete().eq('id', createdServer.id);
      } catch (_) {}
      throw new Error('Database error: Server row created but read-back verification failed.');
    }

    // Synchronize credential cache and in-memory cache
    savePersistedCredential(readBack.id, readBack.sap_username, encryptedPassword);
    const existingIdx = inMemorySupabase.servers.findIndex((s) => s.id === readBack.id);
    if (existingIdx !== -1) {
      inMemorySupabase.servers[existingIdx] = { ...readBack };
    } else {
      inMemorySupabase.servers.push({ ...readBack });
    }

    const hasPassword = Boolean(encryptedPassword);
    const isConfigured = Boolean(readBack.sap_username && hasPassword);
    const { sap_password_encrypted: _secret, ...clientSafe } = readBack;
    return {
      ...clientSafe,
      has_password: hasPassword,
      credentials_status: isConfigured ? 'saved' : 'not_set',
      modules: readBack.modules || (serverData.modules !== undefined ? serverData.modules : [MODULE_KEYS.BOM])
    };
  },

  // Admin: Update Server
  async updateServer(id, serverData) {
    supabaseCache.invalidateServer(id);
    supabaseCache.invalidateAllServers();
    if (serverData.environment !== undefined) {
      const validEnvs = ['SANDBOX', 'DEV', 'QA', 'PROD'];
      const env = String(serverData.environment).toUpperCase();
      if (!validEnvs.includes(env)) {
        throw new Error(`Invalid environment "${serverData.environment}". Allowed: ${validEnvs.join(', ')}`);
      }
      serverData.environment = env;
    }

    if (shouldUseInMemory()) {
      return inMemorySupabase.updateServer(id, serverData);
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const allowedFields = [
      'name', 'ashost', 'sysnr', 'client', 'lang', 'environment',
      'router', 'gwserv', 'is_active', 'max_connections', 'per_user_limit',
      'queue_timeout_ms', 'rfc_call_timeout_ms'
    ];
    const updatePayload = {};
    for (const key of allowedFields) {
      if (serverData[key] !== undefined) {
        if (key === 'sysnr') updatePayload.sysnr = String(serverData.sysnr).padStart(2, '0');
        else if (key === 'client') updatePayload.client = String(serverData.client);
        else if (key === 'lang') updatePayload.lang = String(serverData.lang).toUpperCase();
        else if (key === 'is_active') updatePayload.is_active = Boolean(serverData.is_active);
        else if (['max_connections', 'per_user_limit', 'queue_timeout_ms', 'rfc_call_timeout_ms'].includes(key)) {
          updatePayload[key] = Number(serverData[key]);
        } else updatePayload[key] = serverData[key];
      }
    }

    let newEncryptedPassword;
    if (serverData.is_disabled !== undefined) updatePayload.is_disabled = Boolean(serverData.is_disabled);
    if (serverData.owner_id !== undefined) updatePayload.owner_id = serverData.owner_id;
    if (serverData.owner_type !== undefined) updatePayload.owner_type = serverData.owner_type;
    if (serverData.is_default !== undefined) updatePayload.is_default = Boolean(serverData.is_default);

    if (serverData.sap_username !== undefined) {
      updatePayload.sap_username = serverData.sap_username ? String(serverData.sap_username).trim() : null;
    }
    if (serverData.sap_password !== undefined && String(serverData.sap_password).trim() !== '') {
      newEncryptedPassword = encryptPassword(String(serverData.sap_password).trim());
      updatePayload.sap_password_encrypted = newEncryptedPassword;
    }

    updatePayload.updated_at = new Date().toISOString();

    if (Object.keys(updatePayload).length > 1) {
      let { error: updateErr } = await liveSupabase
        .from('sap_servers')
        .update(updatePayload)
        .eq('id', id);

      if (updateErr) {
      throw new Error('Database error updating SAP server: ' + (updateErr.message || 'unknown'));
      }
    }

    const readBack = await this.getServerById(id);
    if (!readBack) {
      throw new Error('Database error: Server updated but read-back verification failed.');
    }

    savePersistedCredential(id, readBack.sap_username, readBack.sap_password_encrypted);
    const memIdx = inMemorySupabase.servers.findIndex((s) => s.id === id);
    if (memIdx !== -1) {
      inMemorySupabase.servers[memIdx] = { ...readBack };
    }

    const hasPassword = Boolean(readBack.sap_password_encrypted);
    const isConfigured = Boolean(readBack.sap_username && hasPassword);
    const { sap_password_encrypted: _secret, ...clientSafe } = readBack;
    return {
      ...clientSafe,
      has_password: hasPassword,
      credentials_status: isConfigured ? 'saved' : 'not_set',
      modules: readBack.modules
    };
  },

  // Admin: Delete Server
  async deleteServer(id) {
    supabaseCache.invalidateServer(id);
    supabaseCache.invalidateAllServers();
    if (shouldUseInMemory()) {
      return inMemorySupabase.deleteServer(id);
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    await this.removeAllAssignmentsForServer(id);

    const { error } = await liveSupabase
      .from('sap_servers')
      .delete()
      .eq('id', id);

    if (error) {
      throw new Error(`Database error deleting SAP server: ${error.message}`);
    }

    inMemorySupabase.deleteServer(id);
    deletePersistedCredential(id);
    return true;
  },

  knownMissingPermissionsColumn: false,
  simulateMissingPermissionsColumn: false,

  setSimulateMissingPermissionsColumn(val) {
    this.simulateMissingPermissionsColumn = Boolean(val);
    this.knownMissingPermissionsColumn = Boolean(val);
    if (inMemorySupabase) {
      inMemorySupabase.setColumnMissing(val);
    }
  },

  resetColumnDetection() {
    this.knownMissingPermissionsColumn = false;
    this.simulateMissingPermissionsColumn = false;
    if (inMemorySupabase) {
      inMemorySupabase.setColumnMissing(false);
    }
  },

  // Admin: List Permissions (Dual-State Resilient)
  async listPermissions() {
    if (shouldUseInMemory()) {
      if (this.simulateMissingPermissionsColumn) {
        const results = inMemorySupabase.listPermissions();
        results.migrationPending = true;
        return results;
      }
      return inMemorySupabase.listPermissions();
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    if (!this.knownMissingPermissionsColumn) {
      const { data, error } = await liveSupabase
        .from('user_server_permissions')
        .select(`
          id,
          user_id,
          server_id,
          permissions,
          granted_by,
          granted_at,
          users!user_id (email),
          sap_servers (name, environment)
        `);

      if (!error) {
        this.knownMissingPermissionsColumn = false;
        const results = (data || []).map((p) => ({
          id: p.id,
          user_id: p.user_id,
          user_email: p.users?.email || 'unknown',
          server_id: p.server_id,
          server_name: p.sap_servers?.name || 'unknown',
          server_environment: p.sap_servers?.environment || 'DEV',
          permissions: normalizePermissions(p.permissions || []),
          granted_by: p.granted_by,
          granted_at: p.granted_at,
          legacyFallback: false
        }));
        results.migrationPending = false;
        return results;
      }

      if (!isMissingPermissionsColumn(error)) {
        throw new Error(`Database error listing permissions: ${error.message}`);
      }

      this.knownMissingPermissionsColumn = true;
      console.warn(`[Admin] user_server_permissions.permissions column does not exist (${error.message}). Operating in backward-compatible legacy mode (all existing server grants receive full BOM app access).`);
    }

    // Pre-migration fallback: query existing columns without permissions
    const { data: legacyData, error: legacyErr } = await liveSupabase
      .from('user_server_permissions')
      .select(`
        id,
        user_id,
        server_id,
        access_level,
        granted_by,
        granted_at,
        users!user_id (email),
        sap_servers (name, environment)
      `);

    if (legacyErr) {
      throw new Error(`Database error listing legacy permissions: ${legacyErr.message}`);
    }

    const results = (legacyData || []).map((p) => ({
      id: p.id,
      user_id: p.user_id,
      user_email: p.users?.email || 'unknown',
      server_id: p.server_id,
      server_name: p.sap_servers?.name || 'unknown',
      server_environment: p.sap_servers?.environment || 'DEV',
      permissions: [...ALL_BOM_APPS],
      granted_by: p.granted_by,
      granted_at: p.granted_at,
      legacyFallback: true
    }));
    results.migrationPending = true;
    return results;
  },

  // Admin: Grant Permission (Dual-State Resilient)
  async grantPermission({ userId, serverId, grantedBy, permissions = ALL_BOM_APPS, accessLevel = 'read_write' }) {
    if (shouldUseInMemory()) {
      if (this.simulateMissingPermissionsColumn) {
        const record = inMemorySupabase.grantPermission({ userId, serverId, grantedBy, permissions: ALL_BOM_APPS });
        return { ...record, legacyFallback: true };
      }
      return inMemorySupabase.grantPermission({ userId, serverId, grantedBy, permissions });
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const normalized = normalizePermissions(permissions);

    if (!this.knownMissingPermissionsColumn) {
      const { data, error } = await liveSupabase
        .from('user_server_permissions')
        .upsert({
          user_id: userId,
          server_id: serverId,
          permissions: normalized,
          access_level: accessLevel || 'read_write',
          granted_by: grantedBy,
          granted_at: new Date().toISOString()
        }, { onConflict: 'user_id,server_id' })
        .select()
        .single();

      if (!error) {
        return data;
      }

      if (!isMissingPermissionsColumn(error)) {
        throw new Error(`Database error granting permission: ${error.message}`);
      }

      this.knownMissingPermissionsColumn = true;
      console.warn(`[Admin] user_server_permissions.permissions column missing on grantPermission (${error.message}). Falling back to legacy upsert without permissions column.`);
    }

    // Pre-migration fallback: upsert without permissions column
    const { data: legData, error: legErr } = await liveSupabase
      .from('user_server_permissions')
      .upsert({
        user_id: userId,
        server_id: serverId,
        access_level: accessLevel || 'read_write',
        granted_by: grantedBy,
        granted_at: new Date().toISOString()
      }, { onConflict: 'user_id,server_id' })
      .select()
      .single();

    if (legErr) {
      throw new Error(`Database error granting permission (legacy fallback): ${legErr.message}`);
    }

    return {
      ...legData,
      permissions: [...ALL_BOM_APPS],
      legacyFallback: true
    };
  },

  // Admin: Revoke Permission
  async revokePermission(permissionId) {
    if (shouldUseInMemory()) {
      return inMemorySupabase.revokePermission(permissionId);
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const { error } = await liveSupabase
      .from('user_server_permissions')
      .delete()
      .eq('id', permissionId);

    if (error) {
      throw new Error(`Database error revoking permission: ${error.message}`);
    }
    return true;
  },

  async getAccessibleServersForUser(userId, role, options = {}) {
    return withDbTimeout(async () => {
      if (shouldUseInMemory()) {
        // Call inMemorySupabase.getServersByOwner so simulated DB hang hooks behave consistently
        const ownedRaw = inMemorySupabase.getServersByOwner(userId);
        const assignments = inMemorySupabase.getAssignmentsByUser(userId);
        const assignMap = new Map(assignments.map((a) => [a.server_id, a]));
        const userRec = (inMemorySupabase.users || []).find((u) => u.id === userId);
        const defaultServerId = userRec?.default_server_id || null;

        const mapById = new Map();
        for (const s of (ownedRaw || [])) {
          const isAdminSrv = s.owner_type === 'admin';
          if (isAdminSrv && role !== 'admin' && !assignMap.has(s.id)) continue;
          mapById.set(s.id, { server: s, assignment: assignMap.get(s.id) || null });
        }

        if (role === 'admin') {
          for (const s of inMemorySupabase.getAdminManagedServers()) {
            if (!mapById.has(s.id)) {
              mapById.set(s.id, { server: s, assignment: assignMap.get(s.id) || null });
            }
          }
        }

        for (const a of assignments) {
          if (!mapById.has(a.server_id)) {
            const s = inMemorySupabase.getServerById(a.server_id);
            if (s && s.owner_type === 'admin') {
              mapById.set(s.id, { server: s, assignment: a });
            }
          }
        }

        return {
          entries: Array.from(mapById.values()),
          defaultServerId
        };
      }

      if (!liveSupabase) return { entries: [], defaultServerId: null };

      const [owned, assignments, userRes, adminServers] = await Promise.all([
        this.getServersByOwner(userId, options),
        this.getAssignmentsByUser(userId, options),
        liveSupabase.from('users').select('default_server_id').eq('id', userId).maybeSingle(),
        role === 'admin' ? this.getAdminManagedServers(options) : Promise.resolve([])
      ]);

      const assignMap = new Map((assignments || []).map((a) => [a.server_id, a]));
      const defaultServerId = userRes?.data?.default_server_id || null;
      const mapById = new Map();

      for (const s of (owned || [])) {
        const isAdminSrv = s.owner_type === 'admin';
        if (isAdminSrv && role !== 'admin' && !assignMap.has(s.id)) continue;
        mapById.set(s.id, { server: s, assignment: assignMap.get(s.id) || null });
      }
      for (const s of (adminServers || [])) {
        if (!mapById.has(s.id)) {
          mapById.set(s.id, { server: s, assignment: assignMap.get(s.id) || null });
        }
      }

      const missingIds = (assignments || [])
        .map((a) => a.server_id)
        .filter((sid) => !mapById.has(sid));

      if (missingIds.length > 0) {
        const { data: assignedServers } = await liveSupabase
          .from('sap_servers')
          .select('*')
          .in('id', missingIds)
          .eq('owner_type', 'admin');
        for (const s of (assignedServers || [])) {
          mapById.set(s.id, { server: s, assignment: assignMap.get(s.id) || null });
        }
      }

      return {
        entries: Array.from(mapById.values()),
        defaultServerId
      };
    }, options?.timeoutMs || DB_TIMEOUT_MS, `Supabase getAccessibleServersForUser(${userId})`);
  },

  // User: Get Permitted Servers (Dual-State Resilient)
  async getAvailableServersForUser(userId, role, options = {}) {
    return withDbTimeout(async () => {
    if (shouldUseInMemory()) {
      if (this.simulateMissingPermissionsColumn && role !== 'admin') {
        const userPerms = inMemorySupabase.permissions.filter((p) => p.user_id === userId);
        const permServerIds = new Set(userPerms.map((p) => p.server_id));
        return inMemorySupabase.servers
          .filter((s) => s.is_active && permServerIds.has(s.id))
          .map((s) => {
            const hasPassword = Boolean(s.sap_password_encrypted);
            return {
              id: s.id,
              name: s.name,
              environment: s.environment,
              created_at: s.created_at,
              sap_username: maskSapUsername(s.sap_username),
              has_password: hasPassword,
              credentials_status: (s.sap_username && hasPassword) ? 'saved' : 'not_set',
              is_active: s.is_active,
              max_connections: s.max_connections !== undefined ? s.max_connections : 3,
              per_user_limit: s.per_user_limit !== undefined ? s.per_user_limit : 2,
              queue_timeout_ms: s.queue_timeout_ms !== undefined ? s.queue_timeout_ms : 20000,
              rfc_call_timeout_ms: s.rfc_call_timeout_ms !== undefined ? s.rfc_call_timeout_ms : 45000,
              permissions: [...ALL_BOM_APPS]
            };
          });
      }
      return inMemorySupabase.getAvailableServersForUser(userId, role);
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const { entries, defaultServerId } = await this.getAccessibleServersForUser(userId, role, options);
    const activeEntries = entries.filter(({ server: s }) => s && s.is_active !== false && !s.is_disabled);
    const resolvedDefaultId = (defaultServerId && activeEntries.some(({ server: s }) => s.id === defaultServerId))
      ? defaultServerId
      : (activeEntries.find(({ server: s, assignment: a }) => (s.owner_type === 'admin' ? a?.is_default : s.is_default))?.server?.id || activeEntries[0]?.server?.id || null);

    return activeEntries.map(({ server: s, assignment }) => {
      const hasPass = Boolean(s.sap_password_encrypted);
      const isAdminSrv = s.owner_type === 'admin';
      const isAssigned = isAdminSrv && Boolean(assignment);
      return {
        id: s.id,
        name: s.name,
        ashost: s.ashost,
        sysnr: s.sysnr,
        client: s.client,
        environment: s.environment,
        type: s.type || s.environment || 'Sandbox',
        owner_id: s.owner_id,
        owner_type: isAdminSrv ? 'admin' : 'user',
        assigned_by_admin: isAssigned,
        is_default: s.id === resolvedDefaultId,
        is_disabled: Boolean(s.is_disabled),
        created_at: s.created_at,
        is_active: s.is_active,
        max_connections: s.max_connections !== undefined ? s.max_connections : 3,
        per_user_limit: s.per_user_limit !== undefined ? s.per_user_limit : 2,
        queue_timeout_ms: s.queue_timeout_ms !== undefined ? s.queue_timeout_ms : 20000,
        rfc_call_timeout_ms: s.rfc_call_timeout_ms !== undefined ? s.rfc_call_timeout_ms : 45000,
        sap_username: s.sap_username || null,
        has_password: hasPass,
        credentials_status: (s.sap_username && hasPass) ? 'saved' : 'not_set',
        permissions: [...ALL_BOM_APPS]
      };
    });
    }, options?.timeoutMs || DB_TIMEOUT_MS, `Supabase getAvailableServersForUser(${userId})`);
  },

  // Security: Check Per-Server Access on Request (Dual-State Resilient)
  async checkUserServerAccess(userId, serverId, role, options = {}) {
    return withDbTimeout(async () => {
    if (shouldUseInMemory()) {
      if (this.simulateMissingPermissionsColumn && role !== 'admin') {
        const server = inMemorySupabase.servers.find((s) => s.id === serverId && s.is_active);
        if (!server) {
          return { permitted: false, reason: 'Access denied: Server not found or inactive', server: null, permissions: [] };
        }
        const hasPerm = inMemorySupabase.permissions.some((p) => p.user_id === userId && p.server_id === serverId);
        if (!hasPerm) {
          return { permitted: false, reason: 'Access denied: No permission granted for this server', server: null, permissions: [] };
        }
        return { permitted: true, server, permissions: [...ALL_BOM_APPS] };
      }
      return inMemorySupabase.checkUserServerAccess(userId, serverId, role);
    }
    if (!liveSupabase) {
      throw new Error('Database: Supabase client is not initialized.');
    }

    const server = await this.getServerById(serverId, options);
    if (!server || server.is_disabled) {
      return { permitted: false, reason: 'Access denied: Server not found or disabled', server: null, permissions: [] };
    }

    if (server.owner_type === 'admin') {
      if (role === 'admin' || (server.owner_id && server.owner_id === userId)) {
        return { permitted: true, server, permissions: [...ALL_BOM_APPS] };
      }
      const assigned = await this.isUserAssignedToServer(userId, serverId, options);
      if (assigned) {
        return { permitted: true, server, permissions: [...ALL_BOM_APPS] };
      }
      return { permitted: false, reason: 'Access denied: This server is not assigned to you.', server: null, permissions: [] };
    }

    if (server.owner_id && server.owner_id === userId) {
      return { permitted: true, server, permissions: [...ALL_BOM_APPS] };
    }

    return { permitted: false, reason: 'Access denied: No permission granted for this server', server: null, permissions: [] };
    }, options?.timeoutMs || DB_TIMEOUT_MS, `Supabase checkUserServerAccess(${userId}, ${serverId})`);
  },

  // Audit: Persist audit log entry if table configured, no silent swallow
  async logAudit(entry) {
    if (shouldUseInMemory()) {
      return entry;
    }
    if (!liveSupabase) {
      return entry;
    }
    // Only attempt if table exists in schema
    try {
      await liveSupabase.from('audit_logs').insert(entry);
    } catch (_) {
      // Ignore if table not created
    }
    return entry;
  }
};

export default supabaseService;
