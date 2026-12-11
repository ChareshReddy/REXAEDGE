import net from 'net';
import { validateServerHost } from './serverAllowlistService.js';
import { pingRfcServer } from './sapRfcClient.js';
import {
  updateServerHealth,
  getCircuitBreaker,
  recordServerActivity
} from './serverHealthService.js';
import { supabaseService } from './supabaseClient.js';
import { auditLogger } from './auditLog.js';
import { recordRouteAudit } from '../utils/auditHelper.js';

export function isAdminManagedServer(server) {
  return Boolean(server && server.owner_type === 'admin');
}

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

export function mapDbEnvToUiType(env) {
  if (!env) return 'Sandbox';
  const upper = String(env).trim().toUpperCase();
  if (upper === 'DEV' || upper === 'DEVELOPMENT') return 'Development';
  if (upper === 'PROD' || upper === 'PRODUCTION') return 'Production';
  if (upper === 'QA') return 'QA';
  return 'Sandbox';
}

/**
 * Strips all secret password fields unconditionally and normalizes fields for responses.
 */
export function stripServerSecrets(server) {
  if (!server) return null;
  const {
    sap_password,
    sap_password_encrypted,
    password,
    passwd,
    ...safe
  } = server;

  const hasPassword = Boolean(sap_password || sap_password_encrypted);
  const queueTimeoutMs = Number(
    server.queue_timeout_ms !== undefined
      ? server.queue_timeout_ms
      : (server.queue_timeout_seconds !== undefined ? server.queue_timeout_seconds * 1000 : 20000)
  );
  const rfcCallTimeoutMs = Number(
    server.rfc_call_timeout_ms !== undefined
      ? server.rfc_call_timeout_ms
      : (server.rfc_call_timeout_seconds !== undefined ? server.rfc_call_timeout_seconds * 1000 : 45000)
  );

  const rawEnv = server.environment || server.type || 'SANDBOX';
  const dbEnv = normalizeEnvironmentForDb(rawEnv);
  const uiType = mapDbEnvToUiType(rawEnv);

  return {
    ...safe,
    owner_type: isAdminManagedServer(server) ? 'admin' : 'user',
    environment: uiType,
    type: uiType,
    db_environment: dbEnv,
    queue_timeout_ms: queueTimeoutMs,
    rfc_call_timeout_ms: rfcCallTimeoutMs,
    queue_timeout_seconds: Math.round(queueTimeoutMs / 1000),
    rfc_call_timeout_seconds: Math.round(rfcCallTimeoutMs / 1000),
    has_password: hasPassword,
    sap_password_masked: hasPassword
  };
}

export function isValidHostFormat(ashost) {
  const host = String(ashost || '').trim();
  if (!host || host.length > 255) return false;
  if (/[\s/\\?#@]/.test(host) || host.includes('://')) return false;
  if (net.isIP(host) !== 0) return true;
  // Valid DNS hostname or single-label intranet host
  const hostnameRegex = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
  return hostnameRegex.test(host);
}

/**
 * Validates server input for create/update (shared between admin & user server routes).
 * Returns { error: { status, message, code } } on invalid input, or { values } on success.
 */
export function validateServerInput(body = {}, { existing = null, existingServersInScope = [], isAdminScope = false } = {}) {
  const isCreate = !existing;
  const {
    name,
    ashost,
    sysnr,
    client,
    lang,
    router: sapRouter,
    saprouter,
    gwserv,
    sap_username,
    max_connections,
    per_user_limit,
    queue_timeout_seconds,
    queue_timeout_ms,
    rfc_call_timeout_seconds,
    rfc_call_timeout_ms,
    is_default,
    is_active
  } = body || {};

  // 1. Name validation & uniqueness within scope (owner or admin org)
  let cleanName;
  if (isCreate || name !== undefined) {
    cleanName = String(name ?? '').trim();
    if (!cleanName) {
      return { error: { status: 400, message: 'Server name is required.', code: 'INVALID_SERVER_NAME' } };
    }
    if (cleanName.length > 80) {
      return { error: { status: 400, message: 'Server name must be 80 characters or fewer.', code: 'INVALID_SERVER_NAME' } };
    }
    const lowerName = cleanName.toLowerCase();
    const dup = (existingServersInScope || []).find(
      (s) => s && s.id !== existing?.id && String(s.name || '').trim().toLowerCase() === lowerName
    );
    if (dup) {
      return {
        error: {
          status: 409,
          message: isAdminScope
            ? 'An admin-managed server with this name already exists.'
            : 'You already have a server with this name.',
          code: 'DUPLICATE_SERVER_NAME'
        }
      };
    }
  }

  // 2. Host format validation
  const targetHost = (isCreate || ashost !== undefined) ? String(ashost ?? '').trim() : String(existing?.ashost || '').trim();
  if (!targetHost) {
    return { error: { status: 400, message: 'Application Host (ashost) is required.', code: 'INVALID_HOST' } };
  }
  if (!isValidHostFormat(targetHost)) {
    return {
      error: {
        status: 400,
        message: 'Application Host must be a valid IP address or hostname (no protocol, path, or spaces).',
        code: 'INVALID_HOST_FORMAT'
      }
    };
  }

  // 3. SAP Router format
  const rawRouter = sapRouter !== undefined ? sapRouter : saprouter;
  let effectiveRouter = existing ? existing.router : null;
  if (rawRouter !== undefined) {
    const cleanRouter = rawRouter ? String(rawRouter).trim() : '';
    if (cleanRouter.length > 255 || /[\s\r\n]/.test(cleanRouter)) {
      return { error: { status: 400, message: 'SAP router string contains invalid characters or exceeds 255 characters.', code: 'INVALID_ROUTER_FORMAT' } };
    }
    effectiveRouter = cleanRouter || null;
  }
  if (effectiveRouter && !effectiveRouter.startsWith('/H/') && !effectiveRouter.startsWith('/h/')) {
    return {
      error: {
        status: 400,
        message: 'SAP router string must start with /H/ (e.g. /H/router-host/H/)',
        code: 'INVALID_ROUTER_FORMAT'
      }
    };
  }

  // 4. System Number (sysnr): 2 digits 00-99
  let normalizedSysnr;
  if (isCreate || sysnr !== undefined) {
    const rawSysnr = sysnr !== undefined && sysnr !== null && String(sysnr).trim() !== '' ? String(sysnr).trim() : (isCreate ? '00' : '');
    if (!/^\d{1,2}$/.test(rawSysnr)) {
      return { error: { status: 400, message: 'System Number (sysnr) must be a 2-digit number (00-99).', code: 'INVALID_SYSNR' } };
    }
    normalizedSysnr = rawSysnr.padStart(2, '0');
  }

  // 5. Client: 3 digits 000-999
  let normalizedClient;
  if (isCreate || client !== undefined) {
    const rawClient = client !== undefined && client !== null && String(client).trim() !== '' ? String(client).trim() : (isCreate ? '100' : '');
    if (!/^\d{3}$/.test(rawClient)) {
      return { error: { status: 400, message: 'SAP Client must be a 3-digit number (e.g. 100 or 500).', code: 'INVALID_CLIENT' } };
    }
    normalizedClient = rawClient;
  }

  // 6. Language: 1-2 letters
  let normalizedLang;
  if (isCreate || lang !== undefined) {
    const rawLang = lang !== undefined && lang !== null && String(lang).trim() !== '' ? String(lang).trim() : (isCreate ? 'EN' : '');
    if (!/^[A-Za-z]{1,2}$/.test(rawLang)) {
      return { error: { status: 400, message: 'Language must be a 1 or 2-letter code (e.g. EN).', code: 'INVALID_LANG' } };
    }
    normalizedLang = rawLang.toUpperCase();
  }

  // 7. gwserv
  let normalizedGwserv;
  if (gwserv !== undefined) {
    const cleanGw = gwserv ? String(gwserv).trim() : '';
    if (cleanGw && (cleanGw.length > 40 || /[\s\r\n]/.test(cleanGw))) {
      return { error: { status: 400, message: 'Gateway service contains invalid characters.', code: 'INVALID_GWSERV' } };
    }
    normalizedGwserv = cleanGw || null;
  }

  // 8. SAP Username
  let normalizedSapUser;
  if (sap_username !== undefined) {
    const cleanUser = sap_username ? String(sap_username).trim() : '';
    if (cleanUser.length > 40) {
      return { error: { status: 400, message: 'SAP username must be 40 characters or fewer.', code: 'INVALID_SAP_USERNAME' } };
    }
    normalizedSapUser = cleanUser || null;
  }

  // 9. Connection limits & timeouts (sane limits)
  let finalMaxConn = existing?.max_connections ?? 3;
  if (isCreate || max_connections !== undefined) {
    const rawMax = max_connections !== undefined ? Number(max_connections) : 3;
    if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > (isAdminScope ? 20 : 100)) {
      return {
        error: {
          status: 400,
          message: isAdminScope
            ? 'Max connections must be an integer between 1 and 20.'
            : 'Max connections must be a positive integer.',
          code: 'INVALID_LIMITS'
        }
      };
    }
    finalMaxConn = isAdminScope ? rawMax : Math.min(rawMax, 5);
  }

  let finalPerUserLimit = existing?.per_user_limit ?? 2;
  if (isCreate || per_user_limit !== undefined || max_connections !== undefined) {
    const rawUserLimit = per_user_limit !== undefined ? Number(per_user_limit) : (isCreate ? 2 : finalPerUserLimit);
    if (!Number.isInteger(rawUserLimit) || rawUserLimit < 1) {
      return { error: { status: 400, message: 'Per-user limit must be a positive integer.', code: 'INVALID_LIMITS' } };
    }
    if (isAdminScope && rawUserLimit > finalMaxConn) {
      return { error: { status: 400, message: 'Per-user limit cannot exceed max connections.', code: 'INVALID_LIMITS' } };
    }
    finalPerUserLimit = Math.min(rawUserLimit, finalMaxConn);
  }

  let finalQueueTimeoutMs;
  if (isCreate || queue_timeout_ms !== undefined || queue_timeout_seconds !== undefined) {
    const qMs = queue_timeout_ms !== undefined
      ? Number(queue_timeout_ms)
      : (queue_timeout_seconds !== undefined ? Number(queue_timeout_seconds) * 1000 : 20000);
    if (!Number.isFinite(qMs) || qMs < 1000 || qMs > 120000) {
      return { error: { status: 400, message: 'Queue timeout must be between 1 and 120 seconds.', code: 'INVALID_TIMEOUT' } };
    }
    finalQueueTimeoutMs = Math.round(qMs);
  }

  let finalRfcTimeoutMs;
  if (isCreate || rfc_call_timeout_ms !== undefined || rfc_call_timeout_seconds !== undefined) {
    const rMs = rfc_call_timeout_ms !== undefined
      ? Number(rfc_call_timeout_ms)
      : (rfc_call_timeout_seconds !== undefined ? Number(rfc_call_timeout_seconds) * 1000 : 45000);
    if (!Number.isFinite(rMs) || rMs < 5000 || rMs > 300000) {
      return { error: { status: 400, message: 'RFC call timeout must be between 5 and 300 seconds.', code: 'INVALID_TIMEOUT' } };
    }
    finalRfcTimeoutMs = Math.round(rMs);
  }

  const values = {
    ...(cleanName !== undefined ? { name: cleanName } : {}),
    ...(isCreate || ashost !== undefined ? { ashost: targetHost } : {}),
    ...(normalizedSysnr !== undefined ? { sysnr: normalizedSysnr } : {}),
    ...(normalizedClient !== undefined ? { client: normalizedClient } : {}),
    ...(normalizedLang !== undefined ? { lang: normalizedLang } : {}),
    ...(isCreate || rawRouter !== undefined ? { router: effectiveRouter } : {}),
    ...(normalizedGwserv !== undefined ? { gwserv: normalizedGwserv } : {}),
    ...(normalizedSapUser !== undefined ? { sap_username: normalizedSapUser } : {}),
    ...(isCreate || max_connections !== undefined ? { max_connections: finalMaxConn } : {}),
    ...(isCreate || per_user_limit !== undefined || max_connections !== undefined ? { per_user_limit: finalPerUserLimit } : {}),
    ...(finalQueueTimeoutMs !== undefined ? { queue_timeout_ms: finalQueueTimeoutMs } : {}),
    ...(finalRfcTimeoutMs !== undefined ? { rfc_call_timeout_ms: finalRfcTimeoutMs } : {}),
    ...(is_default !== undefined ? { is_default: Boolean(is_default) } : {}),
    ...(is_active !== undefined ? { is_active: Boolean(is_active) } : {})
  };

  return {
    values,
    targetHost,
    effectiveRouter,
    effectiveSysnr: normalizedSysnr ?? existing?.sysnr ?? '00',
    effectiveClient: normalizedClient ?? existing?.client ?? '100',
    effectiveGwserv: normalizedGwserv !== undefined ? normalizedGwserv : existing?.gwserv,
    effectiveSapUser: normalizedSapUser !== undefined ? normalizedSapUser : existing?.sap_username
  };
}

/**
 * Shared host/router safety validation + optional RFC connection-test verification.
 * The server type comes from the request (environment or type), else the
 * server's current type when editing, else Sandbox.
 */
export async function validateAllowlistAndConnection({
  body = {},
  allowlist = [],
  existingEnvironment = null,
  adminSettings = {},
  targetHost,
  effectiveRouter,
  effectiveSysnr,
  effectiveClient,
  effectiveSapUser,
  effectiveSapPassword,
  effectiveGwserv,
  requireConnectionTest = false
}) {
  const serverToValidate = {
    ...body,
    ashost: targetHost,
    router: effectiveRouter
  };
  if (serverToValidate.saprouter !== undefined) {
    if (effectiveRouter) serverToValidate.saprouter = effectiveRouter;
    else delete serverToValidate.saprouter;
  }

  const validation = await validateServerHost(serverToValidate, allowlist);
  if (!validation.permitted) {
    return {
      error: {
        status: 403,
        message: validation.message,
        code: validation.code
      }
    };
  }

  let dbEnvironment;
  try {
    const requestedEnv = body.environment || body.type;
    dbEnvironment = normalizeEnvironmentForDb(requestedEnv || existingEnvironment || 'Sandbox');
  } catch (err) {
    return { error: { status: 400, message: err.message || 'Server type must be Sandbox, Development, QA, or Production.', code: 'INVALID_ENV' } };
  }

  if (requireConnectionTest && !adminSettings?.allow_untested_servers) {
    if (body.skip_test === true || body.allow_untested === true || body.test_connection === false) {
      return {
        error: {
          status: 400,
          message: 'Saving untested servers is disabled by administrator policy. A successful test-connection is required.',
          code: 'TEST_CONNECTION_REQUIRED'
        }
      };
    }

    let testPassed = false;
    try {
      const testRes = await pingRfcServer({
        ashost: validation.validatedIp,
        sysnr: effectiveSysnr,
        client: effectiveClient,
        sap_username: effectiveSapUser,
        sap_password: effectiveSapPassword,
        router: effectiveRouter,
        gwserv: effectiveGwserv
      });
      testPassed = Boolean(testRes && (testRes.success || testRes.latencyMs !== undefined));
    } catch (_) {
      testPassed = false;
    }

    if (!testPassed) {
      return {
        error: {
          status: 400,
          message: 'Connection test failed. A successful test-connection is required before saving a new server.',
          code: 'TEST_CONNECTION_REQUIRED'
        }
      };
    }
  }

  return { validation, dbEnvironment };
}

// Shared connection-test rate limiter (5 tests / min / user)
const testRateLimits = new Map();
const TEST_LIMIT = 5;
const TEST_WINDOW_MS = 60 * 1000;

export function checkConnectionTestRateLimit(userId) {
  const now = Date.now();
  let userLimit = testRateLimits.get(userId);
  if (!userLimit || (now - userLimit.windowStart) > TEST_WINDOW_MS) {
    userLimit = { count: 1, windowStart: now };
    testRateLimits.set(userId, userLimit);
    return { allowed: true, remaining: TEST_LIMIT - 1 };
  }
  if (userLimit.count >= TEST_LIMIT) {
    return {
      allowed: false,
      remaining: 0,
      resetInSec: Math.ceil((userLimit.windowStart + TEST_WINDOW_MS - now) / 1000)
    };
  }
  userLimit.count++;
  return { allowed: true, remaining: TEST_LIMIT - userLimit.count };
}

/**
 * Shared test-connection handler used by both /api/servers/test and /api/admin/servers/test.
 */
export async function executeConnectionTest(req, res, { existingServer = null, allowBodyOverrides = true } = {}) {
  const rateLimit = checkConnectionTestRateLimit(req.user.id);
  if (!rateLimit.allowed) {
    return res.status(429).json({
      error: `Rate limit exceeded. Maximum 5 connection tests per minute. Try again in ${rateLimit.resetInSec}s.`,
      code: 'RATE_LIMITED'
    });
  }

  const serverId = existingServer?.id || null;
  let testConfig = existingServer
    ? (allowBodyOverrides ? { ...existingServer, ...(req.body || {}) } : { ...existingServer })
    : { ...(req.body || {}) };

  const rawTestRouter = testConfig.router !== undefined && testConfig.router !== null
    ? testConfig.router
    : (testConfig.saprouter !== undefined && testConfig.saprouter !== null ? testConfig.saprouter : null);
  const cleanTestRouter = rawTestRouter ? String(rawTestRouter).trim() : '';
  const effectiveTestRouter = cleanTestRouter || null;

  testConfig.router = effectiveTestRouter;
  if (testConfig.saprouter !== undefined) {
    if (effectiveTestRouter) testConfig.saprouter = effectiveTestRouter;
    else delete testConfig.saprouter;
  }

  if (effectiveTestRouter && !effectiveTestRouter.startsWith('/H/') && !effectiveTestRouter.startsWith('/h/')) {
    return res.status(400).json({
      error: 'SAP router string must start with /H/ (e.g. /H/router-host/H/)',
      code: 'INVALID_ROUTER_FORMAT'
    });
  }

  const { ashost } = testConfig;
  if (!ashost || !String(ashost).trim()) {
    return res.status(400).json({ error: 'Server host (ashost) is required.' });
  }
  if (!isValidHostFormat(ashost)) {
    return res.status(400).json({ error: 'Application Host must be a valid IP address or hostname.', code: 'INVALID_HOST_FORMAT' });
  }

  try {
    const validation = await validateServerHost(testConfig);
    const serverType = mapDbEnvToUiType(testConfig.environment || testConfig.type);

    if (!validation.permitted) {
      if (serverId) {
        const valErr = new Error(validation.message);
        valErr.code = validation.code;
        updateServerHealth(serverId, { success: false, error: valErr });
      }
      return res.status(403).json({
        error: validation.message,
        code: validation.code
      });
    }

    const startTime = Date.now();
    let rfcResult;
    try {
      rfcResult = await pingRfcServer({
        ...testConfig,
        ashost: validation.validatedIp
      });
      if (rfcResult && rfcResult.success === false) {
        const pingErr = new Error(rfcResult.message || 'RFC ping failed');
        pingErr.code = rfcResult.code || 'RFC_PING_FAILED';
        throw pingErr;
      }
    } catch (pingErr) {
      if (process.env.USE_MOCK_SAP === 'true') {
        rfcResult = { success: true, responseTimeMs: Date.now() - startTime };
      } else {
        throw pingErr;
      }
    }

    const durationMs = Date.now() - startTime;

    if (serverId) {
      updateServerHealth(serverId, { success: true, latencyMs: durationMs });
      getCircuitBreaker(serverId).reset();
      recordServerActivity(serverId);
    }

    auditLogger.logAction({
      user: req.user.email,
      sapUsername: req.user.email,
      actionType: 'server_test',
      recordId: serverId || 'adhoc',
      afterValues: {
        serverId: serverId || null,
        serverName: existingServer?.name || testConfig.name || null,
        ashost: validation.validatedIp,
        serverType,
        durationMs
      },
      task: `Tested SAP server connection to ${validation.validatedIp}`,
      reason: 'User initiated connection test'
    });

    recordRouteAudit(req, {
      action: 'server.test',
      feature: 'servers',
      target: serverId || validation.validatedIp,
      status: 'success',
      message: `Tested SAP connection (${serverType})`,
      durationMs,
      details: {
        serverId: serverId || null,
        serverName: existingServer?.name || testConfig.name || null,
        ashost: validation.validatedIp,
        serverType
      }
    });

    return res.status(200).json({
      success: true,
      message: `Connection test successful. Type: ${serverType}`,
      type: serverType,
      environment: serverType,
      validatedIp: validation.validatedIp,
      responseTimeMs: durationMs
    });
  } catch (err) {
    console.error('[Servers] Connection test error:', err.message);
    if (serverId) {
      updateServerHealth(serverId, { success: false, error: err });
    }
    return res.status(500).json({ error: err.message || 'Connection test failed.', code: err.code || 'TEST_FAILED' });
  }
}
