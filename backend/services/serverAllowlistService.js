import dns from 'dns';
import net from 'net';

/**
 * Checks if a string is a valid IPv4 or IPv6 address.
 * @param {string} host
 * @returns {boolean}
 */
export function isIpAddress(host) {
  return net.isIP(String(host).trim()) !== 0;
}

/**
 * Resolves a hostname to a list of IPv4 addresses.
 * If already an IP address, returns [ip].
 *
 * @param {string} host
 * @returns {Promise<string[]>}
 */
export async function resolveHostIps(host, timeoutMs = 3000) {
  const cleanHost = String(host || '').trim();
  if (!cleanHost) return [];

  if (isIpAddress(cleanHost)) {
    return [cleanHost];
  }

  const start = Date.now();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`DNS lookup timed out after ${timeoutMs}ms for ${cleanHost}`);
      err.code = 'DNS_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });

  try {
    const lookupPromise = dns.promises.lookup(cleanHost, { all: true, family: 4 });
    const records = await Promise.race([lookupPromise, timeoutPromise]);
    clearTimeout(timer);
    const duration = Date.now() - start;
    if (duration > 2000) {
      console.warn(`[SlowStep] DNS lookup took ${duration}ms`);
    }
    const ips = (records || []).map((r) => r.address).filter(Boolean);
    return ips.length > 0 ? ips : [];
  } catch (err) {
    if (timer) clearTimeout(timer);
    const duration = Date.now() - start;
    if (duration > 2000) {
      console.warn(`[SlowStep] DNS lookup took ${duration}ms (failed: ${err.message})`);
    }
    return [];
  }
}

/**
 * Checks if a host or IP is a sensitive/blocked SSRF target:
 * Loopback (127.0.0.0/8, ::1, localhost, 0.0.0.0), Cloud Metadata (169.254.169.254).
 *
 * @param {string} hostOrIp
 * @returns {boolean}
 */
export function isBlockedSsrfTarget(hostOrIp) {
  if (!hostOrIp) return true;
  const clean = String(hostOrIp).trim().toLowerCase();
  if (clean === 'localhost' || clean === '::1') return true;
  if (clean === '127.0.0.1' || clean.startsWith('127.')) return true;
  if (clean === '169.254.169.254' || clean.startsWith('169.254.')) return true;
  if (clean === '0.0.0.0' || clean === '0') return true;
  return false;
}

/**
 * Extracts and validates all router hops from a SAP router string.
 * Example router string: /H/203.0.113.51/S/3299/H/
 *
 * Enforces:
 * 1. Strict rejection of router passwords (/P/)
 * 2. Strict rejection of SSRF hops (loopback, metadata)
 * (There is no administrator allowlist; any other hop is accepted.)
 *
 * @param {string} routerString
 * @param {Array<object>} allowlist
 * @returns {Promise<{ valid: boolean, code: string, message: string }>}
 */
export async function validateRouterString(routerString, allowlist = []) {
  if (!routerString || !String(routerString).trim()) {
    return { valid: true, code: 'OK', message: 'No router configured' };
  }

  const clean = String(routerString).trim();

  // Reject /P/ (router passwords)
  if (/\/p\//i.test(clean) || /\/p$/i.test(clean)) {
    return {
      valid: false,
      code: 'ROUTER_PASSWORD_NOT_ALLOWED',
      message: 'Router passwords (/P/) are not permitted for security reasons.'
    };
  }

  // Validate router string starts with /H/
  if (!clean.startsWith('/H/') && !clean.startsWith('/h/')) {
    return {
      valid: false,
      code: 'INVALID_ROUTER_FORMAT',
      message: 'Invalid SAP router string format. Router must start with /H/ (e.g. /H/<host>/...).'
    };
  }

  // Parse /H/<host>/ hops
  const hopMatches = [...clean.matchAll(/\/H\/([^/]+)/gi)];
  if (hopMatches.length === 0) {
    return {
      valid: false,
      code: 'INVALID_ROUTER_FORMAT',
      message: 'Invalid SAP router string format. Expected /H/<host>/...'
    };
  }

  for (const match of hopMatches) {
    const hop = match[1].trim();
    if (!hop) continue;

    // Check SSRF on hop
    if (isBlockedSsrfTarget(hop)) {
      return {
        valid: false,
        code: 'ROUTER_HOP_NOT_ALLOWED',
        message: `Router hop "${hop}" is blocked (forbidden internal/loopback address).`
      };
    }

    const resolvedIps = await resolveHostIps(hop);
    if (resolvedIps.length === 0) {
      return {
        valid: false,
        code: 'ROUTER_HOP_NOT_ALLOWED',
        message: `Router hop "${hop}" could not be resolved via DNS.`
      };
    }

    for (const ip of resolvedIps) {
      if (isBlockedSsrfTarget(ip)) {
        return {
          valid: false,
          code: 'ROUTER_HOP_NOT_ALLOWED',
          message: `Router hop "${hop}" resolved to forbidden address (${ip}).`
        };
      }
    }

    // No administrator allowlist: any router hop that is not a loopback or
    // cloud-metadata address is accepted.
  }

  return { valid: true, code: 'OK', message: 'Router verified' };
}

/**
 * Validates a SAP server connection target against:
 * 1. SNC check (SNC is rejected per specification)
 * 2. Message server check (Message server logon is rejected per specification)
 * 3. Router string check (No /P/, no loopback or metadata hops)
 * 4. DNS resolution & rebinding defense (no resolved IP may be loopback or metadata)
 *
 * If multiple IPs resolve, all are checked and the first IPv4 address is used.
 * Never falls back to the hostname.
 *
 * @param {object} server - Server configuration object { ashost, router, snc, snc_mode, ... }
 * @param {Array<object>} [allowlist] - Ignored; kept so existing callers need no change
 * @returns {Promise<{ permitted: boolean, validatedIp: string|null, matchedType: string|null, code: string, message: string }>}
 */
export async function validateServerHost(server, allowlist = [], options = {}) {
  if (!server) {
    return {
      permitted: false,
      validatedIp: null,
      matchedType: null,
      code: 'SERVER_REQUIRED',
      message: 'Server definition is required.'
    };
  }

  // 1. SNC Out of Scope: If server requests SNC, reject immediately
  if (
    server.snc === true ||
    server.snc_mode === '1' ||
    server.snc_mode === 1 ||
    Boolean(server.snc_partnername)
  ) {
    return {
      permitted: false,
      validatedIp: null,
      matchedType: null,
      code: 'SNC_NOT_SUPPORTED',
      message: 'SNC connection is not supported. Please configure a standard RFC connection.'
    };
  }

  // 2. Message Server Logon Out of Scope: If server requests message server logon, reject
  if (server.mshost || server.msserv || server.group || server.r3name) {
    return {
      permitted: false,
      validatedIp: null,
      matchedType: null,
      code: 'MESSAGE_SERVER_NOT_SUPPORTED',
      message: 'Message server logon is not supported. Configure direct application server (ashost).'
    };
  }

  // 3. Router String Validation
  const rawRouter = server.router !== undefined && server.router !== null
    ? server.router
    : (server.saprouter !== undefined && server.saprouter !== null ? server.saprouter : null);
  const cleanRouter = rawRouter ? String(rawRouter).trim() : '';

  if (cleanRouter) {
    const routerCheck = await validateRouterString(cleanRouter, allowlist);
    if (!routerCheck.valid) {
      return {
        permitted: false,
        validatedIp: null,
        matchedType: null,
        code: routerCheck.code,
        message: routerCheck.message
      };
    }
  }

  const rawHost = server.ashost || server.host;
  if (!rawHost || !String(rawHost).trim()) {
    return {
      permitted: false,
      validatedIp: null,
      matchedType: null,
      code: 'HOST_REQUIRED',
      message: 'Server host (ashost) is required.'
    };
  }

  const cleanHost = String(rawHost).trim();

  // Check direct SSRF on raw hostname
  if (isBlockedSsrfTarget(cleanHost)) {
    return {
      permitted: false,
      validatedIp: null,
      matchedType: null,
      code: 'HOST_NOT_ALLOWED',
      message: `Server host "${cleanHost}" is a forbidden internal address (SSRF blocked).`
    };
  }

  const resolvedIps = await resolveHostIps(cleanHost);
  if (resolvedIps.length === 0) {
    return {
      permitted: false,
      validatedIp: null,
      matchedType: null,
      code: 'DNS_RESOLUTION_FAILED',
      message: `Could not resolve IP address for server host "${cleanHost}".`
    };
  }

  // 4. DNS Rebinding Check: If an expected/validated IP was established at check time,
  // ensure the hostname re-resolves to that exact validated IP at connect time.
  const expectedIp = options.expectedIp || server.expectedIp || server.validated_ip || server.validatedIp;
  if (expectedIp && !resolvedIps.includes(expectedIp)) {
    return {
      permitted: false,
      validatedIp: null,
      matchedType: null,
      code: 'DNS_REBINDING_REFUSED',
      message: `DNS rebinding detected: host "${cleanHost}" resolved to [${resolvedIps.join(', ')}] at connect time, which does not match validated IP ${expectedIp}. Connection refused.`
    };
  }

  // Reject immediately if ANY resolved IP points to a blocked SSRF address (dual-homed or rebinding trick)
  for (const ip of resolvedIps) {
    if (isBlockedSsrfTarget(ip)) {
      return {
        permitted: false,
        validatedIp: null,
        matchedType: null,
        code: 'HOST_NOT_ALLOWED',
        message: `Server host "${cleanHost}" resolved to forbidden address (${ip}).`
      };
    }
  }

  // No administrator allowlist: any host that is not a loopback or cloud-metadata
  // address is accepted. Connect by the resolved IP (IPv4 preferred) so the
  // address checked here is the one used.
  const passingIp = resolvedIps.find((ip) => net.isIPv4(ip)) || resolvedIps[0];

  return {
    permitted: true,
    validatedIp: passingIp,
    matchedType: null,
    code: 'ALLOWED',
    message: 'Host verified.'
  };
}
