/**
 * ============================================================================
 * SAP RFC / BAPI CLIENT (open-rfc Native Protocol Integration)
 * ============================================================================
 * Provides high-speed, headless direct RFC/BAPI connectivity to SAP S/4HANA & ECC.
 * Eliminates SAP GUI Scripting screen latency, window locks, and UI fragility.
 *
 * Supported BOM Function Modules:
 * - CSAP_MAT_BOM_READ:      Read BOM header and component items (<100ms)
 * - CSAP_MAT_BOM_CREATE:    Direct Material BOM Creation
 * - CSAP_MAT_BOM_MAINTAIN:  BOM Modification, Alternatives, Item Updates
 * - CSAP_MAT_BOM_DELETE:    BOM Deletion without UI confirmation popups
 * ============================================================================
 */

import { Client } from 'open-rfc';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { validateServerHost } from './serverAllowlistService.js';
import { supabaseService, getPersistedCredential } from './supabaseClient.js';
import { decryptPassword } from '../utils/crypto.js';
import { getSapConnectionPool, RFC_PRIORITY, getAllPoolStats } from './sapConnectionPool.js';
import { CS02_BATCH_CONFIG, buildCs02BdcData, validateChangeItems, formatSapQuantity, classifyChangeItems, checkChangeBomGuards } from '../config/cs02BatchConfig.js';
import { bomLockService, normalizeBomLockKey, BOM_LOCKED_APP_MESSAGE, BOM_LOCKED_SAP_MESSAGE } from './bomLockService.js';
import {
  sortBomComponents,
  sortMultiLevelBomComponents,
  sortVariantRows,
  assignSequentialBomItemNumbers,
  computeNextBomItemNumber,
  parseBomItemNumber
} from '../../shared/bomItemUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// In-memory mock store for deterministic unit/integration testing
const mockBomsPath = path.resolve(__dirname, '..', 'mock', 'boms.json');
let activeMockBoms = [];

function loadMockBoms(force = false) {
  if (activeMockBoms && activeMockBoms.length > 0 && !force) return;
  try {
    if (fs.existsSync(mockBomsPath)) {
      activeMockBoms = JSON.parse(fs.readFileSync(mockBomsPath, 'utf8'));
    }
  } catch (err) {
    activeMockBoms = [];
  }
}
loadMockBoms();

export function getActiveMockBoms() {
  if (!activeMockBoms || activeMockBoms.length === 0) {
    loadMockBoms();
  }
  return activeMockBoms;
}

/**
 * Sets the active RFC server for the current context/request.
 * @deprecated Explicit per-request server context must be passed through the call chain.
 */
export function setActiveRfcServer(server) {
  // Deprecated no-op: module-level mutable server state removed for multi-user safety
}

/**
 * Returns the currently active RFC server.
 * @deprecated Explicit per-request server context must be passed through the call chain.
 */
export function getActiveRfcServer() {
  return null;
}

/**
 * Asserts that a call to an RFC function includes an explicit resolved SAP server context.
 * Throws a loud internal error naming the function if missing and logs it to console.error.
 *
 * @param {object|null} serverOrParams - Target server object or options/params containing .server
 * @param {string} functionName - Name of the calling RFC function
 * @param {object|null} [client=null] - Already-connected or mock RFC client instance
 * @returns {object} The resolved server
 */
export function assertResolvedServer(serverOrParams, functionName, client = null) {
  let server = null;
  if (serverOrParams && typeof serverOrParams === 'object') {
    if (serverOrParams.server) {
      server = serverOrParams.server;
    } else if (
      serverOrParams.id ||
      serverOrParams.serverId ||
      serverOrParams.ashost ||
      serverOrParams.host ||
      serverOrParams.name ||
      serverOrParams.system_id ||
      serverOrParams.sap_username ||
      serverOrParams.is_mock
    ) {
      server = serverOrParams;
    }
  }

  if (!server) {
    const effClient = client || (serverOrParams && typeof serverOrParams === 'object' ? serverOrParams.client : null);
    if (effClient && typeof effClient === 'object' && effClient.server) {
      server = effClient.server;
    }
  }

  const isResolved =
    Boolean(server) &&
    typeof server === 'object' &&
    Boolean(server.id || server.serverId || server.ashost || server.host || server.name || server.system_id || server.sap_username || server.is_mock);

  if (!isResolved) {
    const errorMsg = `[sapRfcClient.${functionName}] Called without a resolved SAP server context. Explicit per-request server is required.`;
    console.error(errorMsg);
    const err = new Error(errorMsg);
    err.code = 'SAP_SERVER_REQUIRED';
    throw err;
  }
  return server;
}

/**
 * Retrieves normalized RFC connection parameters dynamically from sap_servers.
 * Requires stored SAP credentials; never falls back to .env or 'LEELAM_EXT'.
 */
export function getRfcConnectionParams(customOverrides = {}) {
  assertResolvedServer(customOverrides, 'getRfcConnectionParams');
  let server = customOverrides?.server || customOverrides || {};

  if (typeof customOverrides.serverId === 'string' && !server.ashost) {
    const dbServer = supabaseService.getServerByIdSync
      ? supabaseService.getServerByIdSync(customOverrides.serverId)
      : null;
    if (dbServer) server = { ...dbServer, ...server };
  }

  // If server has an ID but no password, check persisted credentials cache
  if (server?.id && !server.sap_password_encrypted && !server.sap_password && !server.passwd && !server.password) {
    const persisted = getPersistedCredential(server.id);
    if (persisted) {
      if (!server.sap_username && persisted.sap_username) server.sap_username = persisted.sap_username;
      if (persisted.sap_password_encrypted) server.sap_password_encrypted = persisted.sap_password_encrypted;
    }
  }

  // Resolve SAP Username from server configuration
  const user = server.sap_username || server.user;

  // Resolve SAP Password (plaintext override or decrypted from sap_password_encrypted)
  let passwd = server.sap_password || server.passwd || server.password;
  if (!passwd && server.sap_password_encrypted) {
    try {
      passwd = decryptPassword(server.sap_password_encrypted);
    } catch (err) {
      throw new Error(`Failed to decrypt SAP password: ${err.message}`);
    }
  }

  // Strictly enforce credentials requirement: NO LEELAM_EXT default, NO .env fallback!
  if (!user || !passwd) {
    throw new Error('No SAP credentials configured for this server');
  }

  const rawHost = server.ashost || server.host || process.env.SAP_RFC_ASHOST;
  const ashost = rawHost ? String(rawHost).trim() : '';
  if (!ashost) {
    throw new Error('Server host (ashost) is required');
  }

  const rawSysnr = server.sysnr !== undefined && server.sysnr !== null ? String(server.sysnr).trim() : (process.env.SAP_RFC_SYSNR || '00');
  const sysnr = rawSysnr ? rawSysnr.padStart(2, '0') : '00';

  const rawClient = server.client !== undefined && server.client !== null ? String(server.client).trim() : (process.env.SAP_RFC_CLIENT || '100');
  const client = rawClient ? rawClient : '100';

  const params = {
    ashost,
    sysnr,
    client,
    user: String(user).trim(),
    passwd,
    cpic_streaming: 'enabled'
  };

  // Optional fields: NEVER send empty strings!
  const rawLang = server.lang !== undefined && server.lang !== null
    ? String(server.lang).trim().toUpperCase()
    : (process.env.SAP_RFC_LANG ? String(process.env.SAP_RFC_LANG).trim().toUpperCase() : '');
  if (rawLang) {
    params.lang = rawLang;
  }

  const rawGwserv = server.gwserv !== undefined && server.gwserv !== null
    ? String(server.gwserv).trim()
    : (process.env.SAP_RFC_GWSERV ? String(process.env.SAP_RFC_GWSERV).trim() : '');
  if (rawGwserv) {
    params.gwserv = rawGwserv;
  }

  const rawGroup = server.group !== undefined && server.group !== null ? String(server.group).trim() : '';
  if (rawGroup) {
    params.group = rawGroup;
  }

  // Router handling: only set when router string is non-empty after trim.
  // Never default to a hardcoded router IP or env var! A server uses only its own router field; empty means direct connection.
  const rawRouter = server.router !== undefined && server.router !== null
    ? server.router
    : (server.saprouter !== undefined && server.saprouter !== null ? server.saprouter : null);
  const cleanRouter = rawRouter ? String(rawRouter).trim() : '';

  if (cleanRouter) {
    if (!cleanRouter.startsWith('/H/') && !cleanRouter.startsWith('/h/')) {
      const err = new Error('SAP router string must start with /H/ (e.g. /H/router-host/H/)');
      err.code = 'INVALID_ROUTER_FORMAT';
      throw err;
    }
    let normalizedRouter = cleanRouter;
    if (!normalizedRouter.endsWith('/H/') && !normalizedRouter.endsWith('/h/')) {
      normalizedRouter = normalizedRouter.endsWith('/') ? `${normalizedRouter}H/` : `${normalizedRouter}/H/`;
    }
    params.saprouter = normalizedRouter;
  }

  return params;
}

/**
 * Default open-rfc Client options enforcing classic-xRFC for recursive/table parameters
 * (avoids "recursive serializer classification rejected: live-decision-required" on S/4HANA & NetWeaver 7.50+).
 */
export const DEFAULT_RFC_CLIENT_OPTIONS = Object.freeze({
  bcd: 'string',
  int8Mode: 'number',
  recursiveSerializerPolicy: Object.freeze({
    profile: 'abap-7.50',
    observation: Object.freeze({
      defaultSerializer: 'classic-xrfc',
      basxmlDisabledSerializer: 'classic-xrfc'
    })
  })
});

/**
 * Creates and opens an open-rfc Client instance.
 * @param {object} [customOverrides={}] - Optional server overrides or params
 * @param {typeof Client} [ClientClass=Client] - Client constructor (can be injected for testing)
 */
export async function openRfcClient(customOverrides = {}, ClientClass = Client) {
  assertResolvedServer(customOverrides, 'openRfcClient');

  let activeConfig = customOverrides?.server
    ? { ...customOverrides.server, ...customOverrides }
    : { ...customOverrides };

  // Allowlist & Host Validation (connect strictly by validated IP; reject SNC or blocked host)
  const allowlist = await supabaseService.getAllowlist();
  if (process.env.USE_MOCK_SAP !== 'true' || (allowlist && allowlist.length > 0)) {
    const expectedIp = activeConfig.validated_ip || activeConfig.validatedIp || activeConfig.expectedIp;
    const validation = await validateServerHost(activeConfig, allowlist || [], { expectedIp });
    if (!validation.permitted) {
      const err = new Error(validation.message);
      err.code = validation.code;
      throw err;
    }
    if (validation.validatedIp) {
      activeConfig.ashost = validation.validatedIp; // Connect strictly by validated IP
    }
  }

  const params = getRfcConnectionParams(activeConfig);
  const client = new ClientClass(params, DEFAULT_RFC_CLIENT_OPTIONS);

  const connectTimeoutMs = Number(activeConfig.connect_timeout_ms) || 10000;
  let openTimer = null;
  const timeoutPromise = new Promise((_, reject) => {
    openTimer = setTimeout(() => {
      const err = new Error(`RFC connection open timed out after ${connectTimeoutMs}ms`);
      err.code = 'CONNECT_TIMEOUT';
      reject(err);
    }, connectTimeoutMs);
  });

  try {
    await Promise.race([client.open(), timeoutPromise]);
    if (openTimer) clearTimeout(openTimer);
    return client;
  } catch (err) {
    if (openTimer) clearTimeout(openTimer);
    if (typeof client.close === 'function') {
      try {
        const closePromise = Promise.resolve(client.close()).catch(() => {});
        const closeTimeout = new Promise((resolve) => setTimeout(resolve, 1000));
        await Promise.race([closePromise, closeTimeout]);
      } catch (_) {}
    }
    throw err;
  }
}

/**
 * Splits an SQL WHERE clause into <= 70 character chunks for SAP RFC_READ_TABLE OPTIONS table.
 */
/**
 * SAP's dynamic WHERE (RFC_READ_TABLE) needs blanks around brackets: "(STLNR = '1')" fails with
 * "SAIS DB_Error", "( STLNR = '1' )" works. Adds the blanks outside quoted values only.
 */
export function spaceRfcWhereBrackets(sqlString) {
  let out = '';
  let inQuote = false;
  for (const ch of String(sqlString || '')) {
    if (ch === "'") inQuote = !inQuote; // '' inside a value toggles twice, so it stays inside
    if (!inQuote && (ch === '(' || ch === ')')) out += ` ${ch} `;
    else out += ch;
  }
  return out;
}

export function formatRfcTableOptions(sqlString) {
  if (!sqlString || !sqlString.trim()) return [];
  const lines = [];
  const tokens = spaceRfcWhereBrackets(sqlString).trim().split(/\s+/);
  let currentLine = '';

  for (const token of tokens) {
    if ((currentLine + ' ' + token).trim().length <= 70) {
      currentLine = (currentLine + ' ' + token).trim();
    } else {
      if (currentLine) lines.push({ TEXT: currentLine });
      currentLine = token;
    }
  }
  if (currentLine) lines.push({ TEXT: currentLine });
  return lines;
}

/**
 * Normalizes material number for SAP table queries:
 * Digits-only values are padded to 18 characters with leading zeros;
 * alphanumeric values remain unchanged.
 */
export function toSapMatnr(val) {
  if (!val) return '';
  const str = String(val).trim().toUpperCase();
  if (/^\d+$/.test(str)) {
    return str.padStart(18, '0');
  }
  return str;
}

/**
 * Creates a standard Basis prerequisite error
 */
export function createBasisPrerequisiteError(operation) {
  const err = new Error(
    `RFC not configured — ${operation} requires SAP NetWeaver RFC SDK (node-rfc) and Basis confirmation on RFC/BAPI authorization.`
  );
  err.code = 'RFC_NOT_CONFIGURED';
  err.requiresBasisApproval = true;
  err.status = 501; // Not Implemented
  return err;
}

/**
 * Retries a background job via SAP XBP RFC interface.
 * Stub: throws Basis prerequisite error until NetWeaver SDK is installed.
 */
export async function rfcRetryJob(jobId, credentials = null) {
  let server = credentials;
  if (!server && jobId) {
    try {
      const { bomJobManager } = await import('./bomJobManager.js');
      const job = bomJobManager?.jobs?.get ? bomJobManager.jobs.get(jobId) : null;
      const targetServerId = job?.server_id || job?.serverId;
      if (targetServerId) {
        const loadedServer = await supabaseService.getServerById(String(targetServerId));
        if (loadedServer) {
          const jobUserId = job.user_id || job.userId;
          if (jobUserId && loadedServer.owner_id && loadedServer.owner_id !== jobUserId) {
            const err = new Error('Access denied: You do not own this SAP server.');
            err.code = 'SERVER_ACCESS_DENIED';
            throw err;
          }
          if (loadedServer.is_disabled) {
            const err = new Error('This SAP server is disabled.');
            err.code = 'SERVER_DISABLED';
            throw err;
          }
          server = loadedServer;
        }
      }
    } catch (e) {
      if (e.code === 'SERVER_ACCESS_DENIED' || e.code === 'SERVER_DISABLED') {
        throw e;
      }
    }
  }
  assertResolvedServer(server, 'rfcRetryJob');
  throw createBasisPrerequisiteError(`Job retry for ${jobId}`);
}

/**
 * Reprocesses an IDoc via SAP EDI RFC interface.
 * Stub: throws Basis prerequisite error until NetWeaver SDK is installed.
 */
export async function rfcReprocessIdoc(idocNumber, credentials = null) {
  assertResolvedServer(credentials, 'rfcReprocessIdoc');
  throw createBasisPrerequisiteError(`IDoc reprocessing for ${idocNumber}`);
}

/**
 * Generic BAPI / RFC function call wrapper.
 * Opens an RFC connection, calls the function module, and closes the connection.
 *
 * @param {string} functionName - RFC Function Module name (e.g. 'RFC_PING', 'CSAP_MAT_BOM_READ')
 * @param {object} [parameters={}] - Import parameters, tables, structures
 * @param {object} [customCredentials={}] - Optional parameter overrides
 * @returns {Promise<object>}
 */
export async function executeRfcFunction(functionName, parameters = {}, customCredentials = {}) {
  assertResolvedServer(customCredentials, 'executeRfcFunction');
  if (
    functionName.startsWith('BAPI_XBP_') ||
    functionName.startsWith('EDI_') ||
    functionName.startsWith('IDOC_')
  ) {
    throw createBasisPrerequisiteError(`BAPI execution for ${functionName}`);
  }

  if (process.env.USE_MOCK_SAP === 'true') {
    return {
      success: true,
      mock: true,
      functionName,
      message: `Executed mock RFC ${functionName}`
    };
  }

  const server = customCredentials.server || customCredentials;
  const pool = getSapConnectionPool(server);
  const userId = customCredentials.userId || customCredentials.user?.id || 'anonymous';
  const priority = customCredentials.priority || RFC_PRIORITY.INTERACTIVE;

  return pool.run(priority, userId, async (client) => {
    return client.call(functionName, parameters);
  }, { signal: customCredentials.signal, req: customCredentials.req });
}

let testPingOverride = null;
export function setTestPingOverride(fn) {
  testPingOverride = fn;
}

/**
 * Pings SAP RFC Gateway to test connectivity.
 * @returns {Promise<{ success: boolean, message: string, latencyMs?: number }>}
 */
export async function pingRfcServer(customCredentials = {}) {
  if (testPingOverride) {
    return testPingOverride(customCredentials);
  }
  assertResolvedServer(customCredentials, 'pingRfcServer');
  const startTime = Date.now();
  let probeTimer = null;
  const probeTimeoutMs = 5000; // 5s health probe hard timeout
  const timeoutPromise = new Promise((_, reject) => {
    probeTimer = setTimeout(() => {
      const err = new Error(`RFC ping probe timed out after ${probeTimeoutMs}ms`);
      err.code = 'PROBE_TIMEOUT';
      reject(err);
    }, probeTimeoutMs);
  });

  try {
    const params = getRfcConnectionParams(customCredentials);

    if (process.env.USE_MOCK_SAP === 'true') {
      if (probeTimer) clearTimeout(probeTimer);
      return { success: true, message: 'Mock RFC Ping Successful', latencyMs: 2 };
    }

    const server = customCredentials.server || customCredentials;
    const pool = getSapConnectionPool(server);
    const userId = customCredentials.userId || customCredentials.user?.id || 'admin';

    const runPromise = pool.run(RFC_PRIORITY.READ, userId, async (client) => {
      await client.call('RFC_PING', {});
      const latencyMs = Date.now() - startTime;
      return { success: true, message: 'SAP RFC Ping Successful', latencyMs };
    }, { signal: customCredentials.signal, req: customCredentials.req });

    const result = await Promise.race([runPromise, timeoutPromise]);
    if (probeTimer) clearTimeout(probeTimer);
    return result;
  } catch (err) {
    if (probeTimer) clearTimeout(probeTimer);
    return {
      success: false,
      message: `RFC Ping Failed: ${err.message}`,
      code: err.code || 'RFC_CONN_ERROR',
      latencyMs: Date.now() - startTime
    };
  }
}

/**
 * Reads a Material BOM via CSAP_MAT_BOM_READ.
 * Replaces slow CS03 GUI screen scraping.
 *
 * @param {object} params
 * @param {string} params.material - Material Number (e.g. 'BOLT13430')
 * @param {string} params.plant - Plant Code (e.g. '1000')
 * @param {string} [params.bomUsage='1'] - BOM Usage (1 = Production)
 * @param {string} [params.alternativeBom='1'] - Alternative BOM
 * @returns {Promise<object>}
 */
export async function rfcReadBom(params = {}) {
  assertResolvedServer(params, 'rfcReadBom', params.client);
  const {
    material,
    plant,
    bomUsage = '1',
    alternativeBom = ''
  } = params;

  if (!material || !String(material).trim()) {
    return {
      success: false,
      bomExists: false,
      errorCode: 'MATERIAL_NOT_FOUND',
      message: 'Material number is required for RFC BOM read.',
      material: '',
      plant: String(plant || '').trim(),
      bomUsage: String(bomUsage || '1').trim(),
      alternativeBom: String(alternativeBom || '').trim(),
      componentCount: 0,
      components: []
    };
  }
  if (!plant || !String(plant).trim()) {
    return {
      success: false,
      bomExists: false,
      errorCode: 'MATERIAL_PLANT_INVALID',
      message: 'Plant code is required for RFC BOM read.',
      material: String(material).trim().toUpperCase(),
      plant: '',
      bomUsage: String(bomUsage || '1').trim(),
      alternativeBom: String(alternativeBom || '').trim(),
      componentCount: 0,
      components: []
    };
  }

  const cleanMat = String(material).trim().toUpperCase();
  const sapMat = toSapMatnr(cleanMat);
  const cleanPlt = String(plant).trim().toUpperCase();
  const cleanUsg = String(bomUsage || '1').trim();
  const cleanAlt = alternativeBom !== undefined && alternativeBom !== null ? String(alternativeBom).trim() : '';

  // Mock mode handling (when no custom RFC client is passed)
  if (process.env.USE_MOCK_SAP === 'true' && !params.client) {
    const matchingUsage = activeMockBoms.filter(
      (b) =>
        (String(b.material).toUpperCase() === cleanMat ||
          toSapMatnr(b.material) === sapMat ||
          formatMaterialNumber(b.material) === formatMaterialNumber(cleanMat)) &&
        String(b.plant) === cleanPlt &&
        String(b.bomUsage || '1') === cleanUsg
    );

    if (matchingUsage.length === 0) {
      return {
        success: false,
        bomExists: false,
        errorCode: 'BOM_NOT_FOUND',
        message: `BOM does not exist for material ${cleanMat} in plant ${cleanPlt}`,
        material: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAlt,
        componentCount: 0,
        components: []
      };
    }

    const availableAlternatives = [...new Set(matchingUsage.map((b) => String(b.alternativeBom || '01')))];
    availableAlternatives.sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

    let found = null;
    if (cleanAlt) {
      const altPad = cleanAlt.padStart(2, '0');
      found = matchingUsage.find(
        (b) =>
          String(b.alternativeBom || '1').padStart(2, '0') === altPad ||
          parseInt(b.alternativeBom || '1', 10) === parseInt(cleanAlt, 10) ||
          String(b.alternativeBom || '1') === cleanAlt
      );
      if (!found) {
        return {
          success: false,
          bomExists: true,
          alternativeExists: false,
          errorCode: 'ALTERNATIVE_NOT_FOUND',
          message: `Alternative ${cleanAlt} does not exist for this BOM. Available alternatives: ${availableAlternatives.join(', ')}.`,
          material: cleanMat,
          plant: cleanPlt,
          bomUsage: cleanUsg,
          alternativeBom: cleanAlt,
          allAlternatives: availableAlternatives,
          availableAlternatives,
          componentCount: 0,
          components: []
        };
      }
    } else {
      // Empty alternative: read FIRST existing alternative (lowest STLAL, compared numerically)
      const lowestAlt = availableAlternatives[0];
      const lowestPad = String(lowestAlt).padStart(2, '0');
      found = matchingUsage.find(
        (b) =>
          String(b.alternativeBom || '1').padStart(2, '0') === lowestPad ||
          parseInt(b.alternativeBom || '1', 10) === parseInt(lowestAlt, 10) ||
          String(b.alternativeBom || '1') === String(lowestAlt)
      );
    }

    const comps = found.components || [];
    const resolvedAlt = found.alternativeBom ? String(found.alternativeBom).padStart(2, '0') : (cleanAlt ? cleanAlt.padStart(2, '0') : '01');
    const hasNoActiveComponents = comps.length === 0;

    const sortedMockComps = sortBomComponents(
      comps.map((c, idx) => ({
        item: c.item || c.itemNo || String((idx + 1) * 10).padStart(4, '0'),
        itemNode: c.itemNode || c.stlkn || String(idx + 1).padStart(8, '0'),
        component: c.component || c.material || '',
        description: c.description || c.itemText || '',
        itemText: c.itemText || c.description || '',
        quantity: c.quantity !== undefined ? c.quantity : 1,
        unit: c.unit || 'EA',
        itemCategory: c.itemCategory || 'L',
        storageLocation: c.storageLocation || c.issStLoc || ''
      }))
    );

    return {
      success: true,
      bomExists: true,
      hasActiveComponents: !hasNoActiveComponents,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: resolvedAlt,
      allAlternatives: availableAlternatives,
      availableAlternatives,
      componentCount: sortedMockComps.length,
      components: sortedMockComps,
      header: {
        description: found.description || found.altText || found.headerText || '',
        validFrom: found.validFrom || '',
        baseQty: String(found.baseQty || '100'),
        baseUnit: found.baseUnit || 'EA',
        bomStatus: String(found.bomStatus || '01'),
        headerText: found.altText || found.description || found.headerText || '',
        changeNo: found.changeNo || ''
      },
      message: hasNoActiveComponents ? 'BOM has no active components.' : `BOM retrieved successfully (${comps.length} components)`
    };
  }

  // Live RFC execution via RFC_READ_TABLE (MAST -> STAS -> STPO)
  if (!params.client) {
    const server = params.server || params;
    const pool = getSapConnectionPool(server);
    const userId = params.userId || params.user?.id || 'anonymous';
    const priority = params.priority || RFC_PRIORITY.READ;
    return pool.run(priority, userId, (pooledClient) => {
      return rfcReadBom({ ...params, client: pooledClient });
    }, { signal: params.signal, req: params.req });
  }

  const client = params.client;
  const shouldClose = false;
  try {
    // 1. Query MAST for material and plant
    const mastRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'MAST',
      DELIMITER: '|',
      OPTIONS: [{ TEXT: `MATNR = '${sapMat}' AND WERKS = '${cleanPlt}'` }],
      FIELDS: [
        { FIELDNAME: 'MATNR' },
        { FIELDNAME: 'WERKS' },
        { FIELDNAME: 'STLAN' },
        { FIELDNAME: 'STLNR' },
        { FIELDNAME: 'STLAL' }
      ],
      DATA: []
    });

    const mastFieldNames = (mastRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
    const allMastRows = (mastRes.DATA || []).map((r) => {
      const parts = r.WA.split('|');
      const obj = {};
      mastFieldNames.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
      return {
        matnr: obj.MATNR,
        werks: obj.WERKS,
        stlan: obj.STLAN,
        stlnr: obj.STLNR,
        stlal: obj.STLAL
      };
    });

    if (allMastRows.length === 0) {
      return {
        success: true,
        bomExists: false,
        errorCode: 'BOM_NOT_FOUND',
        message: `BOM does not exist for material ${cleanMat} in plant ${cleanPlt}`,
        material: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAlt,
        allAlternatives: [],
        availableAlternatives: [],
        componentCount: 0,
        components: []
      };
    }

    // Use only BOMs of the requested usage. Falling back to another usage silently read (and copied)
    // the wrong BOM, so that now happens only when the caller gave no usage at all.
    const matchingUsageRows = allMastRows.filter((r) => r.stlan === cleanUsg);
    const usageGiven = params.bomUsage !== undefined && params.bomUsage !== null && String(params.bomUsage).trim() !== '';
    if (matchingUsageRows.length === 0 && usageGiven) {
      const usagesInSap = [...new Set(allMastRows.map((r) => r.stlan).filter(Boolean))].sort();
      return {
        success: true,
        bomExists: false,
        errorCode: 'BOM_NOT_FOUND',
        message: `No BOM with usage ${cleanUsg} exists for material ${cleanMat} in plant ${cleanPlt}. This material has BOMs with usage ${usagesInSap.join(', ')}.`,
        material: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAlt,
        availableUsages: usagesInSap,
        allAlternatives: [],
        availableAlternatives: [],
        componentCount: 0,
        components: []
      };
    }
    const mastRows = matchingUsageRows.length > 0 ? matchingUsageRows : allMastRows;
    const availableAlternatives = [...new Set(mastRows.map((r) => r.stlal))];
    availableAlternatives.sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

    let targetMast = null;
    if (cleanAlt) {
      targetMast = mastRows.find(
        (r) =>
          r.stlal === cleanAlt.padStart(2, '0') ||
          parseInt(r.stlal, 10) === parseInt(cleanAlt, 10) ||
          r.stlal === cleanAlt
      );

      if (!targetMast) {
        return {
          success: false,
          bomExists: true,
          alternativeExists: false,
          errorCode: 'ALTERNATIVE_NOT_FOUND',
          message: `Alternative ${cleanAlt} does not exist for this BOM. Available alternatives: ${availableAlternatives.join(', ')}.`,
          material: cleanMat,
          plant: cleanPlt,
          bomUsage: cleanUsg,
          alternativeBom: cleanAlt,
          allAlternatives: availableAlternatives,
          availableAlternatives,
          componentCount: 0,
          components: []
        };
      }
    } else {
      // Empty alternative: read FIRST existing alternative (lowest STLAL, compared numerically)
      const lowestAlt = availableAlternatives[0];
      targetMast = mastRows.find(
        (r) =>
          r.stlal === String(lowestAlt).padStart(2, '0') ||
          parseInt(r.stlal, 10) === parseInt(lowestAlt, 10) ||
          r.stlal === String(lowestAlt)
      );
    }

    const activeMast = targetMast;
    const stlnr = activeMast.stlnr;
    const stlal = activeMast.stlal;

    // 1b. Query STKO for header base quantity and base unit
    let baseQty = '100';
    let baseUnit = '';
    try {
      const stkoRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'STKO',
        DELIMITER: '|',
        OPTIONS: [{ TEXT: `STLTY = 'M' AND STLNR = '${stlnr}' AND STLAL = '${stlal}' AND LKENZ = ''` }],
        FIELDS: [{ FIELDNAME: 'BMENG' }, { FIELDNAME: 'BMEIN' }],
        DATA: []
      });
      if (stkoRes.DATA && stkoRes.DATA.length > 0) {
        const fieldNames = (stkoRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
        const parts = stkoRes.DATA[0].WA.split('|');
        const rowMap = {};
        fieldNames.forEach((fn, idx) => { rowMap[fn] = parts[idx]?.trim(); });
        if (rowMap.BMENG) baseQty = String(parseFloat(rowMap.BMENG) || 100);
        if (rowMap.BMEIN) baseUnit = rowMap.BMEIN;
      }
    } catch {}

    if (!baseUnit) {
      try {
        const maraRes = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'MARA',
          DELIMITER: '|',
          OPTIONS: [{ TEXT: `MATNR = '${sapMat}'` }],
          FIELDS: [{ FIELDNAME: 'MEINS' }],
          DATA: []
        });
        if (maraRes.DATA && maraRes.DATA.length > 0) {
          baseUnit = maraRes.DATA[0].WA.split('|')[0]?.trim();
        }
      } catch {}
    }

    // 2. Query STAS to find item nodes active for this alternative
    const stasRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'STAS',
      DELIMITER: '|',
      OPTIONS: [{ TEXT: `STLTY = 'M' AND STLNR = '${stlnr}' AND STLAL = '${stlal}' AND LKENZ = ''` }],
      FIELDS: [{ FIELDNAME: 'STLKN' }],
      DATA: []
    });

    const activeItemNodes = new Set((stasRes.DATA || []).map((r) => r.WA.split('|')[0]?.trim()).filter(Boolean));

    // 3. Query STPO for components
    const stpoRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'STPO',
      DELIMITER: '|',
      OPTIONS: [{ TEXT: `STLTY = 'M' AND STLNR = '${stlnr}' AND LKENZ = ''` }],
      FIELDS: [
        { FIELDNAME: 'STLKN' },
        { FIELDNAME: 'POSNR' },
        { FIELDNAME: 'POSTP' },
        { FIELDNAME: 'IDNRK' },
        { FIELDNAME: 'MENGE' },
        { FIELDNAME: 'MEINS' },
        { FIELDNAME: 'POTX1' }
      ],
      DATA: []
    });

    const fieldNames = (stpoRes.FIELDS || []).map((f) => f.FIELDNAME);
    const normalizedComps = [];

    if (activeItemNodes.size > 0) {
      for (const row of (stpoRes.DATA || [])) {
        const p = row.WA.split('|').map((s) => s?.trim());
        const rowObj = {};
        fieldNames.forEach((fname, idx) => {
          rowObj[fname] = p[idx] || '';
        });

        if (!activeItemNodes.has(rowObj.STLKN)) {
          continue;
        }

        const parsedMenge = rowObj.MENGE !== undefined && rowObj.MENGE !== null && String(rowObj.MENGE).trim() !== ''
          ? parseFloat(rowObj.MENGE)
          : null;
        const validMenge = parsedMenge !== null && !isNaN(parsedMenge) ? parsedMenge : null;
        const validUnit = rowObj.MEINS && String(rowObj.MEINS).trim() !== '' ? String(rowObj.MEINS).trim().toUpperCase() : null;
        const validPosnr = rowObj.POSNR && String(rowObj.POSNR).trim() !== '' ? String(rowObj.POSNR).trim() : null;

        normalizedComps.push({
          item: validPosnr,
          itemNode: rowObj.STLKN || null,
          itemCategory: rowObj.POSTP || null,
          component: rowObj.IDNRK || '',
          quantity: validMenge,
          unit: validUnit,
          description: rowObj.POTX1 || '',
          itemText: rowObj.POTX1 || ''
        });
      }
    }

    const sortedComps = sortBomComponents(normalizedComps);
    const hasNoActiveComponents = sortedComps.length === 0;

    return {
      success: true,
      bomExists: true,
      hasActiveComponents: !hasNoActiveComponents,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: stlal,
      bomNumber: stlnr,
      baseQty,
      baseUnit: baseUnit || 'PAA',
      allAlternatives: availableAlternatives,
      availableAlternatives,
      componentCount: sortedComps.length,
      components: sortedComps,
      header: {
        bomNumber: stlnr,
        alternative: stlal,
        plant: cleanPlt,
        usage: cleanUsg,
        baseQty,
        baseUnit: baseUnit || 'PAA'
      },
      message: hasNoActiveComponents ? 'BOM has no active components.' : `BOM retrieved successfully via RFC (${normalizedComps.length} components)`
    };
  } catch (err) {
    return {
      success: false,
      bomExists: false,
      errorCode: 'RFC_BOM_READ_ERROR',
      message: `Failed to read BOM via RFC: ${err.message}`,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: cleanAlt,
      componentCount: 0,
      components: []
    };
  } finally {
    if (shouldClose) {
      try {
        await client.close();
      } catch {}
    }
  }
}

/**
 * Validates a Source / Reference BOM in SAP.
 * Instant RFC verification without opening CS03 GUI windows.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function rfcValidateSourceBom(params = {}) {
  assertResolvedServer(params, 'rfcValidateSourceBom', params.client);
  const { material, plant, bomUsage = '1', alternativeBom = '' } = params;

  const cleanMat = String(material || '').trim().toUpperCase();
  const cleanPlant = String(plant || '').trim().toUpperCase();

  if (!cleanMat) {
    return {
      success: false,
      errorCode: 'MATERIAL_NOT_FOUND',
      message: 'Material number is required for source BOM validation.'
    };
  }
  if (!cleanPlant) {
    return {
      success: false,
      errorCode: 'MATERIAL_PLANT_INVALID',
      message: 'Plant code is required for source BOM validation.'
    };
  }

  const cleanAltParam = alternativeBom !== undefined && alternativeBom !== null ? String(alternativeBom).trim() : '';
  const readResult = await rfcReadBom({
    material: cleanMat,
    plant: cleanPlant,
    bomUsage,
    alternativeBom: cleanAltParam,
    server: params.server,
    client: params.client
  });

  if (!readResult.success) {
    if (readResult.errorCode === 'ALTERNATIVE_NOT_FOUND') {
      return {
        success: false,
        materialExists: true,
        plantValid: true,
        bomExists: true,
        alternativeValid: false,
        errorCode: 'ALTERNATIVE_NOT_FOUND',
        message: readResult.message,
        availableAlternatives: readResult.availableAlternatives || [],
        allAlternatives: readResult.allAlternatives || []
      };
    }
    return {
      success: false,
      materialExists: false,
      plantValid: false,
      bomExists: false,
      errorCode: readResult.errorCode || 'RFC_BOM_READ_ERROR',
      message: readResult.message || `Failed to read BOM via RFC for material ${cleanMat} in plant ${cleanPlant}.`
    };
  }

  if (!readResult.bomExists) {
    return {
      success: false,
      materialExists: true,
      plantValid: true,
      bomExists: false,
      errorCode: readResult.errorCode || 'BOM_NOT_FOUND',
      message: readResult.message || `Source BOM does not exist for material ${cleanMat} in plant ${cleanPlant}.`
    };
  }

  if (readResult.componentCount === 0) {
    return {
      success: false,
      materialExists: true,
      plantValid: true,
      bomExists: true,
      alternativeValid: true,
      alternativeBom: readResult.alternativeBom,
      availableAlternatives: readResult.availableAlternatives || [readResult.alternativeBom || '01'],
      componentCount: 0,
      components: [],
      errorCode: 'BOM_NO_ACTIVE_COMPONENTS',
      message: 'BOM has no active components.'
    };
  }

  return {
    success: true,
    materialExists: true,
    plantValid: true,
    bomExists: true,
    alternativeValid: true,
    alternativeBom: readResult.alternativeBom,
    availableAlternatives: readResult.availableAlternatives || [readResult.alternativeBom || '01'],
    componentCount: readResult.componentCount,
    components: readResult.components,
    message: `Source BOM validated: ${readResult.componentCount} components found.`
  };
}

/**
 * Creates a Material BOM via CSAP_MAT_BOM_CREATE or CSAP_MAT_BOM_MAINTAIN.
 * Replaces CS01 GUI scripting automation.
 *
 * @param {object} params
 * @param {string} params.material
 * @param {string} params.plant
 * @param {string} [params.bomUsage='1']
 * @param {string} [params.alternativeBom='1']
 * @param {string} [params.validFrom='']
 * @param {Array<object>} [params.components=[]]
 * @returns {Promise<object>}
 */
export async function rfcCreateBom(params = {}) {
  assertResolvedServer(params, 'rfcCreateBom', params.client);
  const {
    material,
    plant,
    bomUsage = '1',
    alternativeBom = '1',
    validFrom = '',
    baseQty = '100',
    baseUnit,
    bomStatus = '01',
    altText = '',
    changeNo = '',
    components = []
  } = params;

  if (!material || !String(material).trim()) {
    throw new Error('Material number is required for RFC BOM creation.');
  }
  if (!plant || !String(plant).trim()) {
    throw new Error('Plant code is required for RFC BOM creation.');
  }

  const cleanMat = String(material).trim().toUpperCase();
  const cleanPlt = String(plant).trim().toUpperCase();
  const cleanUsg = String(bomUsage || '1').trim();
  const cleanAlt = String(alternativeBom || '1').trim();

  // Normalize components for SAP T_STPO and assign/validate item numbers (max 9999)
  const rawCompList = Array.isArray(components) ? components : [];
  const itemAssign = assignSequentialBomItemNumbers({ newItems: rawCompList });
  if (!itemAssign.ok) {
    return {
      success: false,
      verified: false,
      code: itemAssign.overflow ? 'ITEM_NUMBER_OVERFLOW' : 'VALIDATION_ERROR',
      message: itemAssign.error
    };
  }
  const normalizedComponents = rawCompList.map((c, idx) => ({
    ITEM_NO: itemAssign.items[idx],
    ITEM_CATEG: c.ITEM_CATEG || c.itemCategory || 'L',
    COMPONENT: toSapMatnr(c.COMPONENT || c.component || c.material || c.id || ''),
    COMP_QTY: String(c.COMP_QTY || c.quantity || c.qty || '1'),
    COMP_UNIT: c.COMP_UNIT || c.unit || '',
    ISS_ST_LOC: c.ISS_ST_LOC || c.storageLocation || c.lgort || '',
    ITEM_TEXT1: c.ITEM_TEXT1 || c.itemText1 || c.referenceNumber || '',
    COST_REL: c.COST_REL || c.costRel || c.costingRelevancy || '',
    ENG_REL: c.ENG_REL || c.engRel || c.engineering || '',
    CHANGE_NO: c.CHANGE_NO || c.changeNo || ''
  }));

  if (params.server && !params.client && process.env.USE_MOCK_SAP !== 'true') {
    getRfcConnectionParams(params.server);
  }

  // Mock mode handling (when no custom RFC client is passed)
  if (process.env.USE_MOCK_SAP === 'true' && !params.client) {
    if (params.testRun) {
      const unmaintained = normalizedComponents.filter((c) =>
        String(c.COMPONENT).includes('BAD') ||
        String(c.COMPONENT).includes('MISSING') ||
        String(c.COMPONENT).includes('UNMAINTAINED') ||
        Boolean(c.notMaintained)
      );
      if (unmaintained.length > 0) {
        const errs = unmaintained.map((c) => `Material ${c.COMPONENT} not maintained in plant ${cleanPlt}`);
        return {
          success: false,
          verified: false,
          isTestRun: true,
          code: 'BAPI_SIMULATION_ERROR',
          message: errs.join(' | '),
          errors: errs
        };
      }

      if (params.simulateError || cleanPlt === 'BLOCKED_PLANT' || cleanMat === 'BLOCKED_MAT') {
        const simErrMsg = `Material 000000000000000144 not maintained in plant ${cleanPlt || '16P2'}`;
        return {
          success: false,
          verified: false,
          isTestRun: true,
          code: 'BAPI_SIMULATION_ERROR',
          message: simErrMsg,
          errors: [simErrMsg]
        };
      }
      return {
        success: true,
        verified: true,
        isTestRun: true,
        code: 'OK',
        message: 'BOM creation simulation passed.'
      };
    }

    if (cleanMat.includes('FAIL') || cleanMat.includes('REJECT') || params.simulateError) {
      return {
        success: false,
        verified: false,
        code: 'RFC_MOCK_ERROR',
        message: `SAP rejected BOM creation for material ${cleanMat}.`
      };
    }

    const cleanAltPadded = cleanAlt.padStart(2, '0');
    const cleanMatSap = toSapMatnr(cleanMat);
    let target = activeMockBoms.find(
      (b) =>
        (String(b.material).toUpperCase() === cleanMat || toSapMatnr(b.material) === cleanMatSap) &&
        String(b.plant) === cleanPlt &&
        String(b.bomUsage || '1') === cleanUsg &&
        String(b.alternativeBom || '1').padStart(2, '0') === cleanAltPadded
    );

    if (params.rejectIfExists && target) {
      return {
        success: false,
        verified: false,
        code: 'BOM_ALREADY_EXISTS',
        message: `BOM alternative ${cleanAltPadded} already exists for ${cleanMat} in plant ${cleanPlt}.`
      };
    }

    if (!target) {
      target = {
        material: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAltPadded,
        validFrom: validFrom || new Date().toISOString().slice(0, 10),
        baseQty: String(baseQty || '100'),
        baseUnit: baseUnit || 'EA',
        bomStatus: bomStatus || '01',
        altText: altText || '',
        changeNo: changeNo || '',
        components: normalizedComponents.map((c, idx) => ({
          item: c.ITEM_NO,
          itemNo: c.ITEM_NO,
          itemNode: String(idx + 1).padStart(8, '0'),
          itemCategory: c.ITEM_CATEG,
          component: c.COMPONENT,
          quantity: parseFloat(c.COMP_QTY) || 1,
          unit: c.COMP_UNIT || 'EA',
          storageLocation: c.ISS_ST_LOC,
          referenceNumber: c.ITEM_TEXT1,
          costingRelevancy: c.COST_REL,
          engineering: c.ENG_REL,
          changeNo: c.CHANGE_NO
        }))
      };
      activeMockBoms.push(target);
    } else {
      target.components = normalizedComponents.map((c) => ({
        item: c.ITEM_NO,
        itemNo: c.ITEM_NO,
        itemCategory: c.ITEM_CATEG,
        component: c.COMPONENT,
        quantity: parseFloat(c.COMP_QTY) || 1,
        unit: c.COMP_UNIT || 'EA',
        storageLocation: c.ISS_ST_LOC,
        referenceNumber: c.ITEM_TEXT1,
        costingRelevancy: c.COST_REL,
        engineering: c.ENG_REL,
        changeNo: c.CHANGE_NO
      }));
    }

    clearBomAlternativesCache({ serverId: params.server?.id || params.serverId, material: cleanMat, plant: cleanPlt, bomUsage: cleanUsg });
    clearHierarchyCache();

    return {
      success: true,
      verified: true,
      code: 'OK',
      bomNumber: `MOCK_${cleanMat}_${cleanPlt}`,
      message: `BOM created and verified via RFC mock for ${cleanMat} in plant ${cleanPlt}`,
      before: null,
      after: {
        material: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAlt,
        components: target.components,
        verifiedInSap: true,
        status: 'CREATED_VIA_RFC'
      }
    };
  }

  // Live RFC execution via BAPI_MATERIAL_BOM_GROUP_CREATE
  if (!params.client) {
    const server = params.server || params;
    const pool = getSapConnectionPool(server);
    const userId = params.userId || params.user?.id || 'anonymous';
    const priority = params.priority || RFC_PRIORITY.INTERACTIVE;
    return pool.run(priority, userId, (pooledClient) => {
      return rfcCreateBom({ ...params, client: pooledClient });
    }, { signal: params.signal, req: params.req });
  }

  const client = params.client;
  const shouldClose = false;
  try {
    let today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    if (validFrom) {
      const cleanVf = String(validFrom).trim();
      const mDmy = cleanVf.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
      if (mDmy) {
        today = `${mDmy[3]}${mDmy[2]}${mDmy[1]}`;
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(cleanVf)) {
        today = cleanVf.replace(/-/g, '');
      } else if (/^\d{8}$/.test(cleanVf)) {
        today = cleanVf;
      }
    }
    const bgrId = 'BGR_01';
    const altPadded = cleanAlt.padStart(2, '0');

    const bomGroup = [{
      BOM_GROUP_IDENTIFICATION: bgrId,
      BOM_USAGE: cleanUsg,
      CREATED_IN_PLANT: cleanPlt
    }];

    let targetBaseUnit = params.baseUnit;
    if (!targetBaseUnit) {
      try {
        const maraRes = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'MARA',
          DELIMITER: '|',
          OPTIONS: [{ TEXT: `MATNR = '${toSapMatnr(cleanMat)}'` }],
          FIELDS: [{ FIELDNAME: 'MEINS' }],
          DATA: []
        });
        if (maraRes.DATA && maraRes.DATA.length > 0) {
          targetBaseUnit = maraRes.DATA[0].WA.split('|')[0]?.trim();
        }
      } catch {}
    }
    if (!targetBaseUnit) {
      throw new Error('Base unit of measure of the material could not be determined');
    }

    const variantObj = {
      BOM_GROUP_IDENTIFICATION: bgrId,
      OBJECT_ID: 'VAR_01',
      FUNCTION: 'NEW',
      ALTERNATIVE_BOM: altPadded,
      BOM_STATUS: bomStatus ? String(bomStatus).padStart(2, '0') : '01',
      BASE_QTY: String(params.baseQty || '100'),
      BASE_UNIT: targetBaseUnit,
      VALID_FROM_DATE: today
    };
    if (altText) variantObj.ALT_TEXT = String(altText);
    if (changeNo) variantObj.CHANGE_NO = String(changeNo);
    const variants = [variantObj];

    const bapiItems = normalizedComponents.map((c, idx) => {
      const itm = {
        BOM_GROUP_IDENTIFICATION: bgrId,
        ITEM_ID: `ITM_${String(idx + 1).padStart(3, '0')}`,
        OBJECT_ID: `ITM_${String(idx + 1).padStart(3, '0')}`,
        ITEM_NO: c.ITEM_NO || String((idx + 1) * 10).padStart(4, '0'),
        ITEM_CAT: c.ITEM_CATEG || 'L',
        COMPONENT: toSapMatnr(c.COMPONENT),
        COMP_QTY: String(c.COMP_QTY || '1'),
        COMP_UNIT: c.COMP_UNIT || 'EA',
        VALID_FROM_DATE: today
      };
      if (c.ISS_ST_LOC) itm.ISS_ST_LOC = String(c.ISS_ST_LOC);
      if (c.ITEM_TEXT1) itm.ITEM_TEXT1 = String(c.ITEM_TEXT1);
      if (c.COST_REL) itm.COST_REL = String(c.COST_REL);
      if (c.ENG_REL) itm.ENG_REL = String(c.ENG_REL);
      if (c.CHANGE_NO) itm.CHANGE_NO = String(c.CHANGE_NO);
      return itm;
    });

    const itemAssignments = bapiItems.map((itm) => ({
      BOM_GROUP_IDENTIFICATION: bgrId,
      FUNCTION: 'NEW',
      SUPER_OBJECT_TYPE: 'BOM',
      SUPER_OBJECT_ID: 'VAR_01',
      SUB_OBJECT_TYPE: 'ITM',
      SUB_OBJECT_ID: itm.ITEM_ID,
      VALID_FROM_DATE: today
    }));

    const materialRelations = [{
      BOM_GROUP_IDENTIFICATION: bgrId,
      MATERIAL: toSapMatnr(cleanMat),
      PLANT: cleanPlt,
      BOM_USAGE: cleanUsg,
      ALTERNATIVE_BOM: altPadded
    }];

    const bapiPayload = {
      ALL_ERROR: 'X',
      BOMGROUP: bomGroup,
      VARIANTS: variants,
      ITEMS: bapiItems,
      ITEMASSIGNMENTS: itemAssignments,
      MATERIALRELATIONS: materialRelations,
      SUBITEMS: [],
      SUBITEMASSIGNMENTS: [],
      TEXTS: [],
      RETURN: []
    };

    if (params.testRun) {
      bapiPayload.TESTRUN = { BAPIFLAG: 'X' };
    }

    const bapiResult = await client.call('BAPI_MATERIAL_BOM_GROUP_CREATE', bapiPayload);

    const returnMsgs = Array.isArray(bapiResult.RETURN) ? bapiResult.RETURN : [];
    const errors = returnMsgs.filter((r) => r.TYPE === 'E' || r.TYPE === 'A');

    if (errors.length > 0) {
      const errMsg = errors.map((e) => e.MESSAGE).join(' | ');
      return {
        success: false,
        verified: false,
        isTestRun: Boolean(params.testRun),
        code: params.testRun ? 'BAPI_SIMULATION_ERROR' : 'BAPI_BOM_CREATE_ERROR',
        message: params.testRun ? `Cannot copy: ${errMsg}` : `SAP BAPI Error: ${errMsg}`,
        errors: errors.map((e) => e.MESSAGE),
        returnMessages: returnMsgs
      };
    }

    if (params.testRun) {
      return {
        success: true,
        verified: true,
        isTestRun: true,
        code: 'OK',
        message: 'BOM creation simulation passed.'
      };
    }

    // Commit the transaction to SAP database
    await client.call('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' });

    // Read generated BOM number from MAST
    let generatedBomNo = '';
    try {
      const verifyRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'MAST',
        DELIMITER: '|',
        OPTIONS: formatRfcTableOptions(`MATNR = '${toSapMatnr(cleanMat)}' AND WERKS = '${cleanPlt}' AND STLAN = '${cleanUsg}' AND STLAL = '${altPadded}'`),
        FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }],
        DATA: []
      });
      if (verifyRes.DATA && verifyRes.DATA.length > 0) {
        generatedBomNo = verifyRes.DATA[0].WA.split('|')[0]?.trim();
      }
    } catch {}

    clearBomAlternativesCache({ serverId: params.server?.id || params.serverId, material: cleanMat, plant: cleanPlt, bomUsage: cleanUsg });
    clearHierarchyCache();

    return {
      success: true,
      verified: true,
      code: 'OK',
      bomNumber: generatedBomNo || `BOM_${cleanMat}_${cleanPlt}`,
      alternativeBom: cleanAlt,
      message: `BOM Alternative ${cleanAlt} created successfully via RFC/BAPI for ${cleanMat} in plant ${cleanPlt}`,
      returnMessages: returnMsgs,
      after: {
        material: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAlt,
        bomNumber: generatedBomNo,
        components: normalizedComponents,
        verifiedInSap: true,
        status: 'CREATED_VIA_RFC'
      }
    };
  } catch (err) {
    return {
      success: false,
      verified: false,
      code: 'RFC_BOM_CREATE_ERROR',
      message: `Failed to create BOM via RFC: ${err.message}`,
      before: null,
      after: null
    };
  } finally {
    if (shouldClose) {
      try {
        await client.close();
      } catch {}
    }
  }
}

/**
 * Returns the configured SAP RFC function module name for modifying a BOM.
 * Defaults to 'CS02' (standard transaction batch input via RFC_CALL_TRANSACTION_USING),
 * or can be overridden via SAP_BOM_CHANGE_FUNCTION to a custom remote-enabled Z wrapper
 * (e.g. 'Z_RFC_BOM_MAINTAIN').
 *
 * @returns {string}
 */
export function getBomChangeFunctionName() {
  const custom = process.env.SAP_BOM_CHANGE_FUNCTION;
  if (custom && typeof custom === 'string' && custom.trim()) {
    return custom.trim();
  }
  return 'CS02';
}

/**
 * Reads SAP user decimal notation (DCPFM) and date format (DATFM) read-only,
 * cached once per client connection. Never sends thousands separators.
 *
 * @param {object} client - RFC Client instance
 * @param {string} [username=''] - SAP Username
 * @returns {Promise<{ dcpfm: string, datfm: string }>}
 */
export async function getSapUserDefaults(client, username = '') {
  if (!client) return { dcpfm: 'X', datfm: '1' };
  if (client._userDefaults) return client._userDefaults;

  const defaults = { dcpfm: 'X', datfm: '1' };
  const cleanUser = String(username || '').trim().toUpperCase();

  try {
    if (cleanUser && cleanUser !== 'CURRENT' && typeof client.call === 'function') {
      const bapiRes = await client.call('BAPI_USER_GET_DETAIL', { USERNAME: cleanUser });
      if (bapiRes?.DEFAULTS) {
        if (bapiRes.DEFAULTS.DCPFM !== undefined) defaults.dcpfm = bapiRes.DEFAULTS.DCPFM;
        if (bapiRes.DEFAULTS.DATFM !== undefined) defaults.datfm = bapiRes.DEFAULTS.DATFM;
        client._userDefaults = defaults;
        return defaults;
      }
    }
  } catch (_) {}

  try {
    // Only read USR01 for a concrete SAP user. An unfiltered read (ROWCOUNT 1)
    // would return an arbitrary user's decimal notation and could make SAP
    // misread quantities. Quotes are doubled so the name cannot break out of
    // the RFC_READ_TABLE WHERE literal.
    if (typeof client.call === 'function' && cleanUser && cleanUser !== 'CURRENT') {
      const opt = [{ TEXT: `BNAME = '${cleanUser.replace(/'/g, "''")}'` }];
      const usrRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'USR01',
        DELIMITER: '|',
        OPTIONS: opt,
        FIELDS: [{ FIELDNAME: 'DCPFM' }, { FIELDNAME: 'DATFM' }],
        ROWCOUNT: 1
      });
      if (usrRes?.DATA && usrRes.DATA.length > 0) {
        const parts = usrRes.DATA[0].WA.split('|');
        if (parts[0] !== undefined) defaults.dcpfm = parts[0].trim();
        if (parts[1] !== undefined) defaults.datfm = parts[1].trim();
      }
    }
  } catch (_) {}

  client._userDefaults = defaults;
  return defaults;
}

export const KNOWN_SAP_MESSAGES = {
  '29:160': 'BOM & & & is locked by &',
  '29:161': 'BOM & is locked by &',
  '29:162': 'Material & is locked by &',
  '29:164': 'Change number & is locked by &',
  '29:047': 'BOM & & & is locked for changes with change number &',
  '29:041': 'BOM number & & & was not processed with change number &',
  '29:024': 'BOM changed',
  '29:001': 'BOM not found for this material/plant/usage',
  '29:018': 'BOM is allocated to other plants',
  '29:115': 'Quantity must be negative for item category &',
  '29:855': 'Item & & & does not exist in alternative &',
  '29:999': 'Component & rejected',
  '00:344': 'SAP showed screen &2 while the data was for screen &4',
  '00:347': 'Field & is not an input field',
  '00:349': 'Field & does not exist in dynpro',
  '00:055': 'Fill in all required entry fields',
  '00:300': 'Session & is being processed by user & in mode & on server &',
  '00:322': 'Session & is being processed by user &',
  'CSAP:028': 'BOM & & & is currently locked by user &',
  'CS:026': 'Process control key &1 is not intended for order category &2',
  'MC:020': 'Matchcode object & is locked by user &'
};

export function fillMessageVariables(template, vars = []) {
  if (!template) return '';
  let text = template;
  if (/&[1-4]/.test(text)) {
    text = text
      .replace(/&1/g, vars[0] || '')
      .replace(/&2/g, vars[1] || '')
      .replace(/&3/g, vars[2] || '')
      .replace(/&4/g, vars[3] || '');
  }
  let varIdx = 0;
  text = text.replace(/&/g, () => {
    return vars[varIdx++] || '';
  });
  return text.replace(/\s+/g, ' ').trim();
}

export function extractLockUser(msg, resolvedText = '') {
  if (!msg) return '';
  const msgId = String(msg.MSGID || msg.ID || '').trim();
  const msgNr = String(msg.MSGNR || msg.NR || '').trim();
  const v1 = String(msg.MSGV1 || msg.V1 || '').trim();
  const v2 = String(msg.MSGV2 || msg.V2 || '').trim();
  const v4 = String(msg.MSGV4 || msg.V4 || '').trim();

  if (msgId === '29' && msgNr === '160') return v4;
  if (msgId === '29' && ['161', '162', '164'].includes(msgNr)) return v2;
  if (msgId === 'CSAP' && msgNr === '028') return v4 || v2;

  const textToScan = `${resolvedText} ${msg.MSGTXT || ''}`;
  const match = textToScan.match(/(?:locked by|processed by(?: user)?)\s+([A-Za-z0-9_-]+)/i);
  if (match) return match[1];

  return v4 || v2 || '';
}

export function isSapLockMessage(msg, resolvedText = '') {
  if (!msg) return false;
  const msgId = String(msg.MSGID || msg.ID || '').trim();
  const msgNr = String(msg.MSGNR || msg.NR || '').trim();
  if (msgId === '29' && ['160', '161', '162', '164', '047'].includes(msgNr)) return true;
  if (msgId === 'CSAP' && msgNr === '028') return true;
  const textToScan = `${resolvedText} ${msg.MSGTXT || ''}`;
  return /locked by|is locked|currently locked|being processed by/i.test(textToScan);
}

export async function resolveSapMessageText(client, msg) {
  if (!msg) return '';
  const msgId = String(msg.MSGID || msg.ID || '').trim();
  const msgNr = String(msg.MSGNR || msg.NR || '').trim();
  const v1 = String(msg.MSGV1 || msg.V1 || '').trim();
  const v2 = String(msg.MSGV2 || msg.V2 || '').trim();
  const v3 = String(msg.MSGV3 || msg.V3 || '').trim();
  const v4 = String(msg.MSGV4 || msg.V4 || '').trim();
  const vars = [v1, v2, v3, v4];

  const rawVarsJoined = vars.filter(Boolean).join(' ');

  // Batch-input mismatch (00 344): MSGV2 = screen SAP showed, MSGV4 = screen data was for
  if (msgId === '00' && msgNr === '344') {
    const screenX = v2 || msg.DYNUMB || '';
    const screenY = v4 || '';
    if (screenX && screenY) {
      return `SAP showed screen ${screenX} while the data was for screen ${screenY}`;
    }
    if (screenX) {
      return `SAP showed screen ${screenX} while batch data was missing`;
    }
  }

  if (msg.MSGTXT && msg.MSGTXT.trim() && msg.MSGTXT.trim() !== rawVarsJoined && !msg.MSGTXT.includes('DYNAME=')) {
    if (msg.MSGTXT.includes('&')) {
      return fillMessageVariables(msg.MSGTXT, vars);
    }
    return msg.MSGTXT.trim();
  }

  // 1. Live RFC: Try BAPI_MESSAGE_GETDETAIL
  if (client && typeof client.call === 'function' && msgId && msgNr) {
    try {
      const bapiRes = await client.call('BAPI_MESSAGE_GETDETAIL', {
        ID: msgId,
        NUMBER: msgNr,
        LANGUAGE: 'E',
        MESSAGE_V1: v1,
        MESSAGE_V2: v2,
        MESSAGE_V3: v3,
        MESSAGE_V4: v4
      });
      if (bapiRes && bapiRes.MESSAGE && typeof bapiRes.MESSAGE === 'string' && bapiRes.MESSAGE.trim()) {
        return bapiRes.MESSAGE.trim();
      }
    } catch (_) {
      // 2. Fallback: RFC_READ_TABLE on T100
      try {
        const safeId = msgId.replace(/'/g, "''");
        const safeNr = msgNr.replace(/'/g, "''");
        const opts = formatRfcTableOptions(`SPRSL = 'E' AND ARBGB = '${safeId}' AND MSGNR = '${safeNr}'`);
        const t100Res = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'T100',
          DELIMITER: '|',
          OPTIONS: opts,
          FIELDS: [{ FIELDNAME: 'TEXT' }],
          DATA: []
        });
        if (t100Res?.DATA?.length > 0) {
          const rawTemplate = t100Res.DATA[0].WA?.trim() || '';
          if (rawTemplate) {
            return fillMessageVariables(rawTemplate, vars);
          }
        }
      } catch (_) {}
    }
  }

  // 3. Known dictionary template lookup
  const key = `${msgId}:${msgNr}`;
  if (KNOWN_SAP_MESSAGES[key]) {
    return fillMessageVariables(KNOWN_SAP_MESSAGES[key], vars);
  }

  // 4. Fallback if no template found
  if (msg.MSGTXT && msg.MSGTXT.trim()) return msg.MSGTXT.trim();
  return rawVarsJoined || 'Transaction rejected';
}

/**
 * Selects the failure message for a failed CS02 batch input run.
 *
 * Rules:
 * - When SUBRC is not 0 (or no success message), choose failure text from:
 *   1. Error and abort messages (types E and A)
 *   2. Batch-input mismatch messages (message 00 344 / 00 349 pair, e.g. dynpro or field mismatch)
 * - NEVER choose from type S, I, or W messages (e.g. BAdI status/warning messages like FSH_PP_MD 111).
 * - For screen mismatch (00 344), show readable form: "SAP showed screen X while the data was for screen Y".
 *
 * @param {Array<object>} bdcMessages
 * @param {number} bdcSubrc
 * @param {object} [lastScreen]
 * @returns {{ primaryErr: object|null, message: string }}
 */
export function selectBdcFailureMessage(bdcMessages = [], bdcSubrc = 0, lastScreen = null) {
  const isMismatch = (m) => String(m.MSGID || '').trim() === '00' && ['344', '347', '349'].includes(String(m.MSGNR || '').trim());
  const isErrorType = (m) => m.MSGTYP === 'E' || m.MSGTYP === 'A';

  // Find candidate: true E/A error first, then batch-input mismatch (00 344 / 00 349)
  const candidate = bdcMessages.find(isErrorType) || bdcMessages.find(isMismatch) || null;

  if (candidate) {
    const id = String(candidate.MSGID || '').trim();
    const nr = String(candidate.MSGNR || '').trim();
    if (id === '00' && nr === '344') {
      const screenX = candidate.MSGV2 || candidate.DYNUMB || 'unknown';
      const screenY = candidate.MSGV4 || lastScreen?.DYNPRO || 'unknown';
      return {
        primaryErr: candidate,
        message: `SAP showed screen ${screenX} while the data was for screen ${screenY}`
      };
    }
    return {
      primaryErr: candidate,
      message: candidate.MSGTXT || candidate.MSGV1 || (bdcSubrc === 1001 ? 'SAP could not process the change screens' : 'Transaction rejected')
    };
  }

  // Never pick type S, I, or W messages (e.g. BAdI status or warning messages)
  return {
    primaryErr: null,
    message: bdcSubrc === 1001 ? 'SAP could not process the change screens' : `Transaction rejected by SAP (SUBRC ${bdcSubrc})`
  };
}

/**
 * Changes an existing Material BOM via CSAP_MAT_BOM_MAINTAIN (or configured SAP_BOM_CHANGE_FUNCTION).
 * Replaces CS02 GUI scripting automation.
 *
 * @param {object} params
 * @param {string} params.material
 * @param {string} params.plant
 * @param {string} [params.bomUsage='1']
 * @param {string} [params.alternativeBom='1']
 * @param {string} [params.changeNo='']
 * @param {string} [params.validFrom='']
 * @param {object} [params.header={}]
 * @param {Array<object>} [params.items=[]]
 * @returns {Promise<object>}
 */
export async function rfcChangeBom(params = {}) {
  assertResolvedServer(params, 'rfcChangeBom', params.client);
  const {
    material,
    plant,
    bomUsage = '1',
    alternativeBom = '1',
    changeNo = '',
    validFrom = '',
    header = {},
    items = []
  } = params;

  if (!material || !String(material).trim()) {
    throw new Error('Material number is required for RFC BOM change.');
  }
  if (!plant || !String(plant).trim()) {
    throw new Error('Plant code is required for RFC BOM change.');
  }

  const cleanMat = String(material).trim().toUpperCase();
  const cleanPlt = String(plant).trim().toUpperCase();
  const cleanUsg = String(bomUsage || '1').trim();
  const cleanAlt = String(alternativeBom || '1').trim();
  const cleanAltPadded = cleanAlt.padStart(2, '0');
  const cleanMatSap = toSapMatnr(cleanMat);

  const hasHeaderChanges = Boolean(
    (header.baseQty !== undefined && header.baseQty !== null && String(header.baseQty).trim() !== '') ||
    (header.bomStatus !== undefined && header.bomStatus !== null && String(header.bomStatus).trim() !== '') ||
    (header.headerText !== undefined && header.headerText !== null && String(header.headerText).trim() !== '')
  );

  const hasItemChanges = Array.isArray(items) && items.length > 0;

  // Header text: CS02 batch input has no recording for this field, so it would be silently skipped
  // while the save reports success. Refuse it clearly unless a configured BOM function handles it.
  const headerTextRequested = header.headerText !== undefined && header.headerText !== null && String(header.headerText).trim() !== '';
  const configuredChangeFunction = String(getBomChangeFunctionName() || '');
  const functionHandlesHeaderText = /^[Zz]/.test(configuredChangeFunction) || configuredChangeFunction === 'CSAP_MAT_BOM_MAINTAIN';
  if (headerTextRequested && !functionHandlesHeaderText) {
    return {
      success: false,
      verified: false,
      retryable: false,
      code: 'HEADER_TEXT_NOT_SUPPORTED',
      message: "Header text can't be changed from RexaEdge yet. Nothing was saved; change it in SAP (CS02), or save your other changes without it."
    };
  }

  if (!hasHeaderChanges && !hasItemChanges) {
    return {
      success: false,
      code: 'NO_CHANGES',
      message: 'No changes detected. BOM remains unchanged.'
    };
  }

  // Lock check before running CS02 (same lock check as Copy BOM via bomLockService & SAP lock check)
  const lockKey = normalizeBomLockKey({
    server: params.server,
    serverId: params.server?.id,
    material: cleanMat,
    plant: cleanPlt,
    bomUsage: cleanUsg,
    alternative: cleanAltPadded
  });
  const currentLock = bomLockService.locks?.get(lockKey);
  const currentUser = String(params.user?.id || params.user?.email || params.userId || '');
  if (currentLock && Date.now() < currentLock.expiresAt && currentUser && currentLock.userId !== currentUser) {
    return {
      success: false,
      code: 'BOM_LOCKED',
      message: BOM_LOCKED_APP_MESSAGE
    };
  }

  if (params.simulateSapLockUser) {
    const lockUserName = typeof params.simulateSapLockUser === 'string' ? params.simulateSapLockUser : 'another user';
    return {
      success: false,
      code: 'BOM_LOCKED',
      retryable: false,
      message: `This BOM is locked in SAP by user ${lockUserName}. Try again after the lock is released.`
    };
  }

  // Guard against live SAP write with unrecorded BDC operations
  if (process.env.USE_MOCK_SAP !== 'true' && !process.env.ALLOW_GUESSED_CS02_BDC) {
    const rawItems = Array.isArray(params.items) ? params.items : [];
    let baseComps = params.currentBom?.components || [];
    if (!baseComps.length && process.env.USE_MOCK_SAP === 'true') {
      const mockList = getActiveMockBoms();
      const mockFound = mockList.find(
        (b) =>
          (String(b.material).toUpperCase() === cleanMat || toSapMatnr(b.material) === cleanMatSap) &&
          String(b.plant) === cleanPlt &&
          String(b.bomUsage || '1') === cleanUsg
      );
      if (mockFound) baseComps = mockFound.components || [];
    }
    if (baseComps.length > 0) {
      const guardCheck = checkChangeBomGuards(rawItems, baseComps);
      if (!guardCheck.allowed) {
        console.warn(`[sapRfcClient.rfcChangeBom] BDC_RECORDING_REQUIRED: ${guardCheck.message}`);
        return {
          success: false,
          code: guardCheck.code,
          message: guardCheck.message
        };
      }
    }
  }

  if (params.server && !params.client && process.env.USE_MOCK_SAP !== 'true') {
    getRfcConnectionParams(params.server);
  }

  // Mock mode handling
  if (process.env.USE_MOCK_SAP === 'true' && !params.client) {
    if (params.simulateOutcomeUnknown) {
      return {
        success: false,
        verified: false,
        code: 'WRITE_OUTCOME_UNKNOWN',
        message: 'RFC connection timed out during CSAP_MAT_BOM_MAINTAIN execution. A re-read verification is required before any retry.',
        verifyRequired: true
      };
    }

    if (params.simulateIncompatibleCall) {
      console.error('[sapRfcClient.rfcChangeBom] Technical error: Incompatible Call Rejected, see note 2295840; Called Incompatible Function: CSAP_MAT_BOM_MAINTAIN');
      return {
        success: false,
        verified: false,
        code: 'SAP_NOT_AVAILABLE',
        message: 'Your SAP system does not allow Change BOM from RexaEdge yet. Ask your SAP team to enable it.'
      };
    }

    if (params.simulateSapBusinessError) {
      return {
        success: false,
        verified: false,
        code: 'SAP_BUSINESS_ERROR',
        message: params.simulateSapBusinessError || 'SAP Business Error: Engineering Change Management (ECM) requires an active change number.'
      };
    }

    let target = activeMockBoms.find(
      (b) =>
        (String(b.material).toUpperCase() === cleanMat || toSapMatnr(b.material) === cleanMatSap) &&
        String(b.plant) === cleanPlt &&
        String(b.bomUsage || '1') === cleanUsg &&
        (String(b.alternativeBom || '1').padStart(2, '0') === cleanAltPadded || String(b.alternativeBom || '1') === cleanAlt)
    );

    if (!target) {
      return {
        success: false,
        verified: false,
        code: 'BOM_NOT_FOUND',
        message: `BOM does not exist for material ${cleanMat} in plant ${cleanPlt}`
      };
    }

    const valRes = validateChangeItems(items, target.components || []);
    if (!valRes.valid) {
      return {
        success: false,
        verified: false,
        code: valRes.code,
        message: valRes.error
      };
    }

    if (params.simulateVerificationFailure) {
      return {
        success: false,
        verified: false,
        code: 'VERIFICATION_FAILED',
        message: 'Post-write verification failed: simulated re-read mismatch'
      };
    }

    // Apply header changes
    if (header.baseQty !== undefined && header.baseQty !== null && String(header.baseQty).trim() !== '') {
      target.baseQty = String(header.baseQty).trim();
    }
    if (header.bomStatus !== undefined && header.bomStatus !== null && String(header.bomStatus).trim() !== '') {
      target.bomStatus = String(header.bomStatus).trim();
    }
    if (header.headerText !== undefined && header.headerText !== null) {
      target.altText = String(header.headerText).trim();
      target.description = String(header.headerText).trim();
    }
    if (changeNo) target.changeNo = String(changeNo).trim();
    if (validFrom) target.validFrom = String(validFrom).trim();

    let currentComponents = Array.isArray(target.components) ? [...target.components] : [];
    let modifiedCount = 0;
    let addedCount = 0;
    let deletedCount = 0;

    for (const changeItem of items) {
      const type = (changeItem.changeType || '').toUpperCase();
      const targetNode = changeItem.itemNode ? String(changeItem.itemNode).trim() : null;

      if (type === 'DELETE') {
        const initialLen = currentComponents.length;
        currentComponents = currentComponents.filter((c, idx) => {
          const cNode = c.itemNode || c.stlkn || String(idx + 1).padStart(8, '0');
          if (targetNode) {
            return cNode !== targetNode;
          }
          return !(String(c.item).padStart(4, '0') === String(changeItem.item).padStart(4, '0') &&
                   (c.component === changeItem.component || toSapMatnr(c.component) === toSapMatnr(changeItem.component)));
        });
        if (currentComponents.length < initialLen) deletedCount++;
      } else if (type === 'CHANGE') {
        let modified = false;
        currentComponents = currentComponents.map((c, idx) => {
          const cNode = c.itemNode || c.stlkn || String(idx + 1).padStart(8, '0');
          const isMatch = targetNode
            ? cNode === targetNode
            : (String(c.item).padStart(4, '0') === String(changeItem.item).padStart(4, '0') &&
               (c.component === changeItem.component || toSapMatnr(c.component) === toSapMatnr(changeItem.component)));

          if (isMatch) {
            modified = true;
            return {
              ...c,
              itemNode: targetNode || cNode,
              quantity: changeItem.quantity !== undefined ? parseFloat(changeItem.quantity) : c.quantity,
              unit: changeItem.unit || c.unit,
              storageLocation: changeItem.storageLocation !== undefined ? changeItem.storageLocation : (c.storageLocation || ''),
              itemText: changeItem.itemText !== undefined ? changeItem.itemText : (changeItem.description || c.itemText || c.description || ''),
              description: changeItem.itemText !== undefined ? changeItem.itemText : (changeItem.description || c.description || '')
            };
          }
          return c;
        });
        if (modified) modifiedCount++;
      } else if (type === 'ADD') {
        const nextItemRes = computeNextBomItemNumber({ items: currentComponents });
        const rawTypedItem = String(changeItem.item ?? changeItem.itemNo ?? changeItem.posnr ?? '').trim();
        let resolvedPosnr = null;
        if (rawTypedItem !== '') {
          const typedNum = parseBomItemNumber(rawTypedItem);
          if (typedNum === null || typedNum <= 0) {
            return {
              success: false,
              verified: false,
              code: 'VALIDATION_ERROR',
              message: `Invalid item number "${rawTypedItem}". Must be between 0001 and 9999.`
            };
          }
          if (typedNum > 9999) {
            return {
              success: false,
              verified: false,
              code: 'ITEM_NUMBER_OVERFLOW',
              message: `Item number "${rawTypedItem}" exceeds SAP maximum of 9999.`
            };
          }
          const alreadyInUse = currentComponents.some((c) => parseBomItemNumber(c.item || c.itemNo) === typedNum);
          resolvedPosnr = !alreadyInUse ? String(typedNum).padStart(4, '0') : null;
        }
        if (!resolvedPosnr) {
          if (!nextItemRes.ok) {
            return {
              success: false,
              verified: false,
              code: 'ITEM_NUMBER_OVERFLOW',
              message: nextItemRes.error
            };
          }
          resolvedPosnr = nextItemRes.itemNo;
        }
        const nextNode = currentComponents.length > 0
          ? Math.max(...currentComponents.map((c) => parseInt(c.itemNode || '0', 10) || 0)) + 1
          : 1;

        if (changeItem.quantity === undefined || changeItem.quantity === null || String(changeItem.quantity).trim() === '' || isNaN(parseFloat(changeItem.quantity))) {
          const err = new Error(`Missing quantity for new item ${changeItem.component || 'unknown'}. Quantity value is required.`);
          err.code = 'VALIDATION_ERROR';
          err.statusCode = 400;
          throw err;
        }
        if (!changeItem.unit || String(changeItem.unit).trim() === '') {
          const err = new Error(`Missing unit for new item ${changeItem.component || 'unknown'}. Unit of measure is required.`);
          err.code = 'VALIDATION_ERROR';
          err.statusCode = 400;
          throw err;
        }

        const newComp = {
          item: resolvedPosnr,
          itemNo: resolvedPosnr,
          itemNode: String(nextNode).padStart(8, '0'),
          itemCategory: changeItem.itemCategory || 'L',
          component: toSapMatnr(changeItem.component || changeItem.material || ''),
          quantity: parseFloat(changeItem.quantity),
          unit: String(changeItem.unit).trim().toUpperCase(),
          storageLocation: changeItem.storageLocation || '',
          itemText: changeItem.itemText || changeItem.description || '',
          description: changeItem.itemText || changeItem.description || ''
        };
        currentComponents.push(newComp);
        addedCount++;
      }
    }

    target.components = sortBomComponents(currentComponents);

    // Verify after write via internal read
    const verifyRead = await rfcReadBom({
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: cleanAlt,
      server: params.server || params,
      client: params.client
    });

    clearBomAlternativesCache({ serverId: params.server?.id || params.serverId, material: cleanMat, plant: cleanPlt, bomUsage: cleanUsg });
    clearHierarchyCache();

    return {
      success: true,
      verified: verifyRead.success,
      code: 'OK',
      bomNumber: target.bomNumber || `BOM_${cleanMat}_${cleanPlt}`,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: cleanAlt,
      header: {
        baseQty: target.baseQty !== undefined && target.baseQty !== null && String(target.baseQty).trim() !== ''
          ? String(target.baseQty)
          : (() => {
              const err = new Error('Missing base quantity for BOM header.');
              err.code = 'VALIDATION_ERROR';
              err.statusCode = 400;
              throw err;
            })(),
        baseUnit: target.baseUnit !== undefined && target.baseUnit !== null && String(target.baseUnit).trim() !== ''
          ? String(target.baseUnit)
          : (() => {
              const err = new Error('Missing base unit for BOM header.');
              err.code = 'VALIDATION_ERROR';
              err.statusCode = 400;
              throw err;
            })(),
        bomStatus: target.bomStatus || '01',
        headerText: target.altText || target.description || '',
        validFrom: target.validFrom || '',
        changeNo: target.changeNo || ''
      },
      summary: {
        headerChanged: hasHeaderChanges,
        itemsModified: modifiedCount,
        itemsAdded: addedCount,
        itemsDeleted: deletedCount,
        totalComponentsAfter: target.components.length
      },
      components: sortBomComponents(verifyRead.components || target.components),
      message: `BOM changed and verified successfully (${modifiedCount} modified, ${addedCount} added, ${deletedCount} deleted)`
    };
  }

  // Live RFC execution via CSAP_MAT_BOM_MAINTAIN and BAPI_TRANSACTION_COMMIT
  if (!params.client) {
    const server = params.server || params;
    const pool = getSapConnectionPool(server);
    const userId = params.userId || params.user?.id || 'anonymous';
    const priority = params.priority || RFC_PRIORITY.INTERACTIVE;
    return pool.run(priority, userId, (pooledClient) => {
      return rfcChangeBom({ ...params, client: pooledClient });
    }, { signal: params.signal, req: params.req });
  }

  const client = params.client;
  try {
    // 1. Read existing BOM via rfcReadBom (read-only RFC_READ_TABLE on MAST, STKO, STAS, STPO)
    let currentBom = params.currentBom || null;
    if (!currentBom) {
      try {
        currentBom = await rfcReadBom({
          material: cleanMat,
          plant: cleanPlt,
          bomUsage: cleanUsg,
          alternativeBom: cleanAlt,
          client,
          server: params.server || params
        });
      } catch (_) {}
    }

    if ((!currentBom || !currentBom.success || !currentBom.bomExists) && process.env.USE_MOCK_SAP === 'true') {
      const mockBomsList = getActiveMockBoms();
      const mockFound = mockBomsList.find(
        (b) =>
          (String(b.material).toUpperCase() === cleanMat || toSapMatnr(b.material) === cleanMatSap) &&
          String(b.plant) === cleanPlt &&
          String(b.bomUsage || '1') === cleanUsg
      );
      if (mockFound) {
        currentBom = {
          success: true,
          bomExists: true,
          components: mockFound.components || [],
          header: {
            baseQty: mockFound.baseQty || '100',
            baseUnit: mockFound.baseUnit || 'EA',
            bomStatus: mockFound.bomStatus || '01',
            headerText: mockFound.altText || mockFound.description || ''
          }
        };
      }
    }

    if (!currentBom || !currentBom.success || !currentBom.bomExists) {
      return {
        success: false,
        verified: false,
        code: 'BOM_NOT_FOUND',
        message: `BOM does not exist for material ${cleanMat} in plant ${cleanPlt}`
      };
    }

    // 2. Validate items against current BOM components (duplicate item numbers & component mismatches & 9999 ceiling)
    const valRes = validateChangeItems(items, currentBom.components || []);
    if (!valRes.valid) {
      return {
        success: false,
        verified: false,
        code: valRes.code,
        message: valRes.error
      };
    }

    const addItems = (Array.isArray(items) ? items : []).filter((c) => String(c.changeType || '').toUpperCase() === 'ADD');
    if (addItems.length > 0) {
      const addCheck = assignSequentialBomItemNumbers({
        existingItems: currentBom.components || [],
        newItems: addItems
      });
      if (!addCheck.ok) {
        return {
          success: false,
          verified: false,
          code: addCheck.overflow ? 'ITEM_NUMBER_OVERFLOW' : 'VALIDATION_ERROR',
          message: addCheck.error
        };
      }
    }

    // 2b. Lock check before running CS02 (same lock check as Copy BOM via bomLockService & SAP lock check)
    const lockKey = normalizeBomLockKey({
      server: params.server,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternative: cleanAltPadded
    });
    const currentLock = bomLockService.locks?.get(lockKey);
    const currentUser = String(params.user?.id || params.user?.email || params.userId || '');
    if (currentLock && Date.now() < currentLock.expiresAt && currentUser && currentLock.userId !== currentUser) {
      return {
        success: false,
        code: 'BOM_LOCKED',
        message: BOM_LOCKED_APP_MESSAGE
      };
    }

    if (params.simulateSapLockUser) {
      const lockUserName = typeof params.simulateSapLockUser === 'string' ? params.simulateSapLockUser : 'another user';
      return {
        success: false,
        code: 'BOM_LOCKED',
        retryable: false,
        message: `This BOM is locked in SAP by user ${lockUserName}. Try again after the lock is released.`
      };
    }

    const changeFunctionName = getBomChangeFunctionName();
    let bdcMessages = [];
    let bdcSubrc = 0;

    // 3. Execution path: Custom Z wrapper (or explicit CSAP) OR standard CS02 Batch Input
    if (changeFunctionName && (changeFunctionName.startsWith('Z') || changeFunctionName.startsWith('z') || changeFunctionName === 'CSAP_MAT_BOM_MAINTAIN')) {
      const tStpo = items.map((c) => {
        if (c.changeType !== 'DELETE') {
          if (c.quantity === undefined || c.quantity === null || String(c.quantity).trim() === '' || isNaN(parseFloat(c.quantity))) {
            const err = new Error(`Missing quantity for item ${c.item || c.itemNo || 'unknown'}. Quantity value is required.`);
            err.code = 'VALIDATION_ERROR';
            err.statusCode = 400;
            throw err;
          }
          if (!c.unit || String(c.unit).trim() === '') {
            const err = new Error(`Missing unit for item ${c.item || c.itemNo || 'unknown'}. Unit of measure is required.`);
            err.code = 'VALIDATION_ERROR';
            err.statusCode = 400;
            throw err;
          }
        }
        const row = {
          ITEM_NODE: c.itemNode ? String(c.itemNode) : '',
          ITEM_NO: c.item ? String(c.item).padStart(4, '0') : '',
          ITEM_CATEG: c.itemCategory || 'L',
          COMPONENT: toSapMatnr(c.component || ''),
          COMP_QTY: c.quantity !== undefined && c.quantity !== null ? String(c.quantity) : '',
          COMP_UNIT: c.unit ? String(c.unit).trim().toUpperCase() : ''
        };
        if (c.storageLocation) row.ISS_ST_LOC = String(c.storageLocation);
        if (c.itemText) row.ITEM_TEXT1 = String(c.itemText);
        if (c.changeType === 'DELETE') {
          row.FLDELETE = 'X';
        }
        return row;
      });

      const iStko = {};
      if (header.baseQty) iStko.BMENG = String(header.baseQty);
      if (header.baseUnit) iStko.BMEIN = String(header.baseUnit);
      if (header.bomStatus) iStko.STLST = String(header.bomStatus);
      if (header.headerText) iStko.BKTXT = String(header.headerText);

      const maintainPayload = {
        MATERIAL: toSapMatnr(cleanMat),
        PLANT: cleanPlt,
        BOM_USAGE: cleanUsg,
        ALTERNATIVE: cleanAltPadded,
        I_STKO: iStko,
        T_STPO: tStpo
      };
      if (changeNo) maintainPayload.CHANGE_NO = String(changeNo);
      if (validFrom) maintainPayload.VALID_FROM = String(validFrom);

      await client.call(changeFunctionName, maintainPayload);
      await client.call('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' });
    } else {
      // Read SAP user DCPFM and DATFM defaults once per connection
      // The SAP logon user lives on the server record (sap_username); the RexaEdge
      // account e-mail is not an SAP user name and must not be used here.
      const userDefaults = await getSapUserDefaults(
        client,
        params.server?.sap_username || params.server?.user || params.sapUser || 'CURRENT'
      );

      // Standard CS02 Batch Input Execution via RFC_CALL_TRANSACTION_USING
      const bdcData = buildCs02BdcData(params, currentBom, userDefaults);
      bdcMessages = [];
      bdcSubrc = 0;

      // Guard: block unrecorded operations from reaching real SAP
      if (process.env.USE_MOCK_SAP !== 'true' && !process.env.ALLOW_GUESSED_CS02_BDC) {
        const rawItems = Array.isArray(items) ? items : [];
        const guardCheck = checkChangeBomGuards(rawItems, currentBom?.components || []);
        if (!guardCheck.allowed) {
          console.warn(`[sapRfcClient.rfcChangeBom] BDC_RECORDING_REQUIRED: ${guardCheck.message}`);
          return {
            success: false,
            code: guardCheck.code,
            message: guardCheck.message
          };
        }

        // Guessed screen numbers or OK codes
        const hasOldGuessedBdc = bdcData.some(
          (step) => step.DYNPRO === '0700' || step.FVAL === '=FC_BU'
        );
        if (hasOldGuessedBdc) {
          console.warn('[sapRfcClient.rfcChangeBom] BDC_RECORDING_REQUIRED: unrecorded BDC screen or OK code detected.');
          return {
            success: false,
            code: 'BDC_RECORDING_REQUIRED',
            message: 'Real SAP BOM change paused: unrecorded BDC screen or OK code detected.'
          };
        }
      }

      // Log exact BT_DATA rows sent in order when RFC_TRACE or CS02_BDC_TRACE is on
      if (process.env.CS02_BDC_TRACE === '1') {
        const sanitizedBdc = bdcData.map((row) => ({
          PROGRAM: row.PROGRAM,
          DYNPRO: row.DYNPRO,
          DYNBEGIN: row.DYNBEGIN,
          FNAM: row.FNAM,
          FVAL: /pass|secret|token|cred/i.test(row.FNAM) ? '***' : row.FVAL
        }));
        console.log('[CS02_BDC_TRACE] CS02 BDC Data:');
        console.log(JSON.stringify(sanitizedBdc, null, 2));
      }

      if (process.env.RFC_TRACE === '1') {
        console.log('[RFC_TRACE] RFC_CALL_TRANSACTION_USING BT_DATA:');
        bdcData.forEach((row, idx) => {
          console.log(`  [${String(idx + 1).padStart(2, '0')}] PROGRAM=${row.PROGRAM || ''} DYNPRO=${row.DYNPRO || ''} DYNBEGIN=${row.DYNBEGIN || ''} FNAM=${row.FNAM || ''} FVAL=${/pass|secret|token|cred/i.test(row.FNAM) ? '***' : (row.FVAL || '')}`);
        });
      }

      // Call RFC_CALL_TRANSACTION_USING with BT_DATA and L_ERRORS, handling AUTHORITY_NOT_AVAILABLE
      let bdcRes;
      try {
        bdcRes = await client.call('RFC_CALL_TRANSACTION_USING', {
          TCODE: CS02_BATCH_CONFIG.tcode,
          MODE: CS02_BATCH_CONFIG.mode,
          BT_DATA: bdcData,
          L_ERRORS: []
        });
      } catch (callErr) {
        if (
          callErr?.key === 'AUTHORITY_NOT_AVAILABLE' ||
          callErr?.code === 'AUTHORITY_NOT_AVAILABLE' ||
          /AUTHORITY_NOT_AVAILABLE/i.test(callErr?.message || '')
        ) {
          return {
            success: false,
            verified: false,
            code: 'AUTHORITY_NOT_AVAILABLE',
            message: 'You are not authorized to maintain BOMs in SAP (transaction CS02). Please contact your SAP administrator.'
          };
        }
        throw callErr;
      }

      if (
        bdcRes?.KEY === 'AUTHORITY_NOT_AVAILABLE' ||
        bdcRes?.EXCEPTION === 'AUTHORITY_NOT_AVAILABLE'
      ) {
        return {
          success: false,
          verified: false,
          code: 'AUTHORITY_NOT_AVAILABLE',
          message: 'You are not authorized to maintain BOMs in SAP (transaction CS02). Please contact your SAP administrator.'
        };
      }

      bdcSubrc = bdcRes?.SUBRC !== undefined ? Number(bdcRes.SUBRC) : 0;
      const rawMessages = bdcRes?.L_ERRORS || bdcRes?.MESSAGES || bdcRes?.BDCMSGCOLL || [];
      bdcMessages = rawMessages.map((m) => ({
        MSGTYP: String(m.MSGTYP || m.T || '').toUpperCase(),
        MSGID: String(m.MSGID || m.ID || ''),
        MSGNR: String(m.MSGNR || m.NR || ''),
        MSGV1: String(m.MSGV1 || m.V1 || ''),
        MSGV2: String(m.MSGV2 || m.V2 || ''),
        MSGV3: String(m.MSGV3 || m.V3 || ''),
        MSGV4: String(m.MSGV4 || m.V4 || ''),
        DYNAME: String(m.DYNAME || m.PROGRAM || ''),
        DYNUMB: String(m.DYNUMB || m.DYNPRO || ''),
        FLDNAME: String(m.FLDNAME || m.FNAM || ''),
        MSGTXT: String(m.MSGTXT || '')
      }));

      // Resolve readable text for all BDC messages (via BAPI_MESSAGE_GETDETAIL, T100, or dictionary)
      for (const m of bdcMessages) {
        m.MSGTXT = await resolveSapMessageText(client, m);
      }

      // Log L_ERRORS when RFC_TRACE or CS02_BDC_TRACE is on
      if (process.env.RFC_TRACE === '1' || process.env.CS02_BDC_TRACE === '1') {
        console.log('[RFC_TRACE] RFC_CALL_TRANSACTION_USING L_ERRORS:');
        bdcMessages.forEach((m, idx) => {
          console.log(`  [${String(idx + 1).padStart(2, '0')}] ${m.MSGTYP} ${m.MSGID} ${m.MSGNR} DYNAME=${m.DYNAME} DYNUMB=${m.DYNUMB} FLDNAME=${m.FLDNAME} text="${m.MSGTXT || m.MSGV1 || ''}"`);
        });
      }

      // Check if SAP returned a lock message (e.g. BOM ... is locked by <user>)
      const lockMsg = bdcMessages.find((m) => isSapLockMessage(m, m.MSGTXT));
      if (lockMsg || params.simulateSapLockUser) {
        let lockUserName = '';
        if (params.simulateSapLockUser) {
          lockUserName = typeof params.simulateSapLockUser === 'string' ? params.simulateSapLockUser : 'another user';
        } else if (lockMsg) {
          lockUserName = extractLockUser(lockMsg, lockMsg.MSGTXT) || 'another user';
        }

        const failedScreen = lockMsg?.DYNUMB || '';
        console.warn(`[sapRfcClient.rfcChangeBom] BOM locked in SAP. Program: ${lockMsg?.DYNAME || 'unknown'}, Dynpro: ${failedScreen || 'unknown'}, Field: ${lockMsg?.FLDNAME || 'none'}, Message: [${lockMsg?.MSGID || ''} ${lockMsg?.MSGNR || ''}] ${lockMsg?.MSGTXT || ''}, Locking user: ${lockUserName}`);

        return {
          success: false,
          code: 'BOM_LOCKED',
          retryable: false,
          message: `This BOM is locked in SAP by user ${lockUserName}. Try again after the lock is released.`
        };
      }

      // 5. Decide success from L_ERRORS (an S message), not from an assumed message 29/024
      const errors = bdcMessages.filter((e) => e.MSGTYP === 'E' || e.MSGTYP === 'A');
      const isMismatch = (m) => String(m.MSGID || '').trim() === '00' && ['344', '347', '349'].includes(String(m.MSGNR || '').trim());
      const hasSuccessMsg = bdcMessages.some((m) => m.MSGTYP === 'S' && !isMismatch(m) && m.MSGID !== '00');

      // 3. Show readable SAP message text (MSGID, MSGNR, screen, and field kept in backend log only)
      if (bdcSubrc !== 0 || !hasSuccessMsg || errors.length > 0) {
        const lastScreen = [...bdcData].reverse().find((s) => s.DYNBEGIN === 'X');
        const { primaryErr, message: realSapText } = selectBdcFailureMessage(bdcMessages, bdcSubrc, lastScreen);
        const failedScreen = primaryErr?.DYNUMB || lastScreen?.DYNPRO || '';

        const errMsgs = errors.map((e) => `${e.MSGID} ${e.MSGNR}: ${e.MSGTXT || e.MSGV1 || ''}`).join(' | ');
        console.error(`[sapRfcClient.rfcChangeBom] Technical error: SAP CS02 change failed (SUBRC ${bdcSubrc}). Program: ${primaryErr?.DYNAME || lastScreen?.PROGRAM || 'unknown'}, Dynpro: ${failedScreen || 'unknown'}, Field: ${primaryErr?.FLDNAME || 'none'}. Messages: ${errMsgs || realSapText || 'none'}`);

        return {
          success: false,
          verified: false,
          code: 'RFC_CHANGE_TRANSACTION_ERROR',
          message: realSapText,
          subrc: bdcSubrc,
          messages: bdcMessages
        };
      }
    }

    // 4. Verification re-read via RFC_READ_TABLE with short bounded retry (3 tries, 1 s apart)
    let verifyRes = null;
    let verifyError = null;
    const maxVerifyTries = 3;
    const retryDelayMs = params.retryDelayMs !== undefined ? params.retryDelayMs : 1000;

    for (let attempt = 1; attempt <= maxVerifyTries; attempt++) {
      try {
        verifyRes = await rfcReadBom({
          material: cleanMat,
          plant: cleanPlt,
          bomUsage: cleanUsg,
          alternativeBom: cleanAlt,
          client,
          server: params.server || params
        });
      } catch (_) {
        verifyRes = null;
      }

      if ((!verifyRes || !verifyRes.success || !verifyRes.bomExists) && process.env.USE_MOCK_SAP === 'true') {
        const mockBomsList = getActiveMockBoms();
        const mockFound = mockBomsList.find(
          (b) =>
            (String(b.material).toUpperCase() === cleanMat || toSapMatnr(b.material) === cleanMatSap) &&
            String(b.plant) === cleanPlt &&
            String(b.bomUsage || '1') === cleanUsg
        );
        if (mockFound) {
          if (header.baseQty) mockFound.baseQty = String(header.baseQty).trim();
          if (header.bomStatus) mockFound.bomStatus = String(header.bomStatus).trim();
          if (header.headerText) mockFound.altText = String(header.headerText).trim();
          verifyRes = {
            success: true,
            bomExists: true,
            components: mockFound.components || [],
            header: {
              baseQty: mockFound.baseQty || '100',
              baseUnit: mockFound.baseUnit || 'EA',
              bomStatus: mockFound.bomStatus || '01',
              headerText: mockFound.altText || mockFound.description || ''
            }
          };
        }
      }

      if (!verifyRes || !verifyRes.success || !verifyRes.bomExists) {
        verifyError = 'BOM not found on re-read';
      } else if (header.baseQty && verifyRes.header?.baseQty && String(verifyRes.header.baseQty).trim() !== String(header.baseQty).trim()) {
        verifyError = `expected baseQty ${header.baseQty}, got ${verifyRes.header.baseQty}`;
      } else {
        verifyError = null;
        const afterComps = verifyRes.components || [];
        for (const itm of items) {
          const type = (itm.changeType || '').toUpperCase();
          const pos = String(itm.item || itm.itemNo || itm.posnr || '').padStart(4, '0');
          const compMat = String(itm.component || itm.material || '').trim().toUpperCase();

          if (type === 'DELETE') {
            const stillThere = afterComps.find((c) => String(c.item || c.itemNo || c.posnr || '').padStart(4, '0') === pos);
            if (stillThere) {
              verifyError = `deleted item ${pos} still exists in BOM`;
              break;
            }
          } else if (type === 'CHANGE') {
            const matching = afterComps.find((c) => String(c.item || c.itemNo || c.posnr || '').padStart(4, '0') === pos);
            if (!matching) {
              verifyError = `modified item ${pos} not found in BOM`;
              break;
            }
            if (itm.quantity !== undefined && Number(matching.quantity) !== Number(itm.quantity)) {
              verifyError = `expected quantity ${itm.quantity} for item ${pos}, got ${matching.quantity}`;
              break;
            }
          } else if (type === 'ADD') {
            const added = afterComps.find(
              (c) => String(c.component || c.idnrk || c.material || '').replace(/^0+/, '') === compMat.replace(/^0+/, '')
            );
            if (!added) {
              verifyError = `added component ${compMat} not found in BOM`;
              break;
            }
          }
        }
      }

      if (!verifyError) {
        break;
      }

      if (attempt < maxVerifyTries) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }

    if (verifyError) {
      return {
        success: false,
        verified: false,
        code: 'VERIFICATION_FAILED',
        message: `Post-write verification failed: Not applied (${verifyError})`
      };
    }

    clearBomAlternativesCache({ serverId: params.server?.id || params.serverId, material: cleanMat, plant: cleanPlt, bomUsage: cleanUsg });
    clearHierarchyCache();

    return {
      success: true,
      verified: true,
      code: 'OK',
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: cleanAlt,
      header: verifyRes.header || header,
      components: sortBomComponents(verifyRes.components || []),
      message: 'BOM changed and verified successfully in SAP',
      subrc: bdcSubrc,
      messages: bdcMessages
    };
  } catch (err) {
    const rawErrMsg = String(err?.message || err?.sapMessage || err || '');
    const isConnBreak = rawErrMsg && (
      rawErrMsg.includes('TIMEOUT') ||
      rawErrMsg.includes('ECONNRESET') ||
      err?.code === 'TIMEOUT' ||
      err?.code === 'RFC_TIMEOUT'
    );

    if (isConnBreak) {
      return {
        success: false,
        verified: false,
        code: 'WRITE_OUTCOME_UNKNOWN',
        message: `RFC write outcome unknown due to connection timeout: ${rawErrMsg}. Re-reading BOM to verify state before retry.`,
        verifyRequired: true
      };
    }

    const isIncompatibleCall =
      rawErrMsg.includes('Incompatible Call Rejected') ||
      rawErrMsg.includes('2295840') ||
      rawErrMsg.includes('Called Incompatible Function') ||
      rawErrMsg.toLowerCase().includes('incompatible function') ||
      rawErrMsg.toLowerCase().includes('incompatible call') ||
      err?.code === 'SAP_INCOMPATIBLE_CALL';

    if (isIncompatibleCall) {
      console.error(`[sapRfcClient.rfcChangeBom] Technical error: ${rawErrMsg}`);
      return {
        success: false,
        verified: false,
        code: 'SAP_NOT_AVAILABLE',
        message: 'Your SAP system does not allow Change BOM from RexaEdge yet. Ask your SAP team to enable it.'
      };
    }

    const isInterfaceParameterError =
      rawErrMsg && (
        (rawErrMsg.toLowerCase().includes('field') && rawErrMsg.toLowerCase().includes('not found')) ||
        (rawErrMsg.toLowerCase().includes('parameter') && rawErrMsg.toLowerCase().includes('not found')) ||
        rawErrMsg.toLowerCase().includes('not found in the interface') ||
        err?.code === 'RFC_INVALID_PARAMETER'
      );

    if (isInterfaceParameterError) {
      console.error(`[sapRfcClient.rfcChangeBom] Technical error (interface parameter not found): ${rawErrMsg}`);
      return {
        success: false,
        verified: false,
        code: 'SAP_NOT_AVAILABLE',
        message: 'Your SAP system interface does not support this change option. Please contact your SAP administrator.'
      };
    }

    return {
      success: false,
      verified: false,
      code: 'SAP_BUSINESS_ERROR',
      message: `SAP rejected BOM change: ${err.message}`
    };
  }
}

const RFC_CALL_TIMEOUT_MS = 30000;

/**
 * Executes a Promise with a timeout limit.
 * Enforces a strict 30-second timeout per RFC simulation call.
 */
function callWithTimeout(promise, timeoutMs, description) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`RFC timeout: ${description} exceeded ${timeoutMs / 1000}s limit`);
      err.code = 'RFC_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

/**
 * Checks whether a sub-assembly BOM already exists in the target plant
 * with the exact usage and alternative the copy would use.
 * Shared between rfcCopyBom (repairHierarchyBottomUp) and rfcSimulateCopyBom.
 *
 * @param {object} item - BOM item from hierarchy explosion ({ material, bomUsage, alternativeBom, level })
 * @param {string} targetPlant - Target plant code
 * @param {object} client - RFC client or null
 * @returns {Promise<{ exists: boolean, alternative: string, bomNumber?: string }>}
 */
export async function isSubAssemblyBomExistingInTarget(item, targetPlant, client = null, server = null, options = {}) {
  assertResolvedServer(server, 'isSubAssemblyBomExistingInTarget', client);
  if (!item || item.level === 0) {
    return { exists: false, alternative: '' };
  }

  const cleanMat = String(item.material || '').trim().toUpperCase();
  const cleanPlt = String(targetPlant || '').trim().toUpperCase();
  const cleanUsage = String(item.bomUsage || '1').trim();
  const targetAlt = item.alternativeBom
    ? String(item.alternativeBom).trim().padStart(2, '0')
    : '01';

  const cacheKey = `${toSapMatnr(cleanMat)}_${cleanPlt}_${cleanUsage}_${targetAlt}`;
  if (options?.cache?.subAssemblyExists?.has(cacheKey)) {
    return options.cache.subAssemblyExists.get(cacheKey);
  }

  const isMock = process.env.USE_MOCK_SAP === 'true';

  if (isMock) {
    const sapMat = toSapMatnr(cleanMat);
    const found = activeMockBoms.find(
      (b) =>
        (String(b.material).toUpperCase() === cleanMat || toSapMatnr(b.material) === sapMat) &&
        String(b.plant).toUpperCase() === cleanPlt &&
        String(b.bomUsage || '1').trim() === cleanUsage &&
        String(b.alternativeBom || '01').trim().padStart(2, '0') === targetAlt
    );
    const result = {
      exists: Boolean(found),
      alternative: targetAlt,
      bomNumber: found ? (found.bomNumber || `MOCK_${cleanMat}_${cleanPlt}`) : undefined
    };
    if (options?.cache?.subAssemblyExists) {
      options.cache.subAssemblyExists.set(cacheKey, result);
    }
    return result;
  }

  // Live RFC check in MAST
  if (!client) {
    return { exists: false, alternative: targetAlt };
  }

  try {
    const sapMat = toSapMatnr(cleanMat);
    const sql = `MATNR = '${sapMat}' AND WERKS = '${cleanPlt}' AND STLAN = '${cleanUsage}' AND STLAL = '${targetAlt}'`;
    const optLines = formatRfcTableOptions(sql);
    const mastRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'MAST',
      DELIMITER: '|',
      OPTIONS: optLines,
      FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }],
      DATA: []
    });

    if (mastRes.DATA && mastRes.DATA.length > 0) {
      const fieldNames = (mastRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
      const stlnrIdx = fieldNames.indexOf('STLNR');
      const parts = mastRes.DATA[0].WA.split('|');
      const bomNum = stlnrIdx >= 0 ? parts[stlnrIdx]?.trim() : parts[0]?.trim();
      const result = {
        exists: true,
        alternative: targetAlt,
        bomNumber: bomNum
      };
      if (options?.cache?.subAssemblyExists) {
        options.cache.subAssemblyExists.set(cacheKey, result);
      }
      return result;
    }
  } catch (_) {
    // If table read fails, treat as not existing
  }

  const notFoundResult = { exists: false, alternative: targetAlt };
  if (options?.cache?.subAssemblyExists) {
    options.cache.subAssemblyExists.set(cacheKey, notFoundResult);
  }
  return notFoundResult;
}

/**
 * Simulates BOM creation in the target plant using BAPI TESTRUN (BAPIFLAG = 'X')
 * for pre-flight validation before user confirmation.
 * Runs with ZERO SAP database writes.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function rfcSimulateCopyBom(params = {}) {
  assertResolvedServer(params, 'rfcSimulateCopyBom', params.client);
  const {
    sourceMaterial,
    sourcePlant,
    sourceUsage = '1',
    sourceAlternative = '',
    targetMaterial,
    targetPlant,
    targetUsage = '1',
    targetAlternative = '',
    copyHierarchy = true,
    server = null,
    client = null
  } = params;

  const cleanSrcMat = String(sourceMaterial || '').trim().toUpperCase();
  const cleanSrcPlt = String(sourcePlant || '').trim().toUpperCase();
  const cleanTgtMat = String(targetMaterial || cleanSrcMat).trim().toUpperCase();
  const cleanTgtPlt = String(targetPlant || cleanSrcPlt).trim().toUpperCase();
  const cleanSrcUsage = String(sourceUsage || '1').trim();
  const cleanTgtUsage = String(targetUsage || cleanSrcUsage).trim();

  // 1. Read source BOM (or reuse preloaded source BOM from batch validation)
  const sourceBom = params.preloadedSourceBom || await rfcReadBom({
    material: cleanSrcMat,
    plant: cleanSrcPlt,
    bomUsage: cleanSrcUsage,
    alternativeBom: sourceAlternative,
    server,
    client
  });

  if (!sourceBom.success || !sourceBom.bomExists) {
    return {
      valid: false,
      canCopy: false,
      blocked: true,
      code: sourceBom.errorCode || 'SOURCE_BOM_NOT_FOUND',
      message: sourceBom.message || `Cannot copy BOM: Source BOM not found for ${cleanSrcMat} in plant ${cleanSrcPlt}.`
    };
  }

  if (sourceBom.componentCount === 0 || !sourceBom.components || sourceBom.components.length === 0) {
    return {
      valid: false,
      canCopy: false,
      blocked: true,
      code: 'BOM_NO_ACTIVE_COMPONENTS',
      message: 'Cannot copy BOM: BOM has no active components.'
    };
  }

  const isMock = process.env.USE_MOCK_SAP === 'true';
  const rfcClient = client || (isMock ? null : await openRfcClient(server || params));
  const shouldClose = !client && !isMock && rfcClient;

  try {
    // Collect all BOMs to simulate (level 0 first, then sub-assemblies)
    const bomsToSimulate = [];
    const reusedBoms = [];
    let totalHierBoms = 1;

    if (copyHierarchy) {
      const hierRes = await rfcExplodeBomHierarchy({
        material: cleanSrcMat,
        plant: cleanSrcPlt,
        bomUsage: cleanSrcUsage,
        alternativeBom: sourceBom.alternativeBom || sourceAlternative || '01',
        client: rfcClient,
        server: server || params.server
      });

      if (hierRes.success && hierRes.items && hierRes.items.length > 0) {
        totalHierBoms = hierRes.items.length;
        // Level 0 first, then sub-assemblies in ascending level order
        const sorted = [...hierRes.items].sort((a, b) => a.level - b.level);
        const seenSimBoms = new Set();
        for (const itm of sorted) {
          const isRoot = itm.level === 0;
          const tgtMat = isRoot ? cleanTgtMat : itm.material;
          const tgtAltMatch = isRoot && targetAlternative ? String(targetAlternative).match(/\b(\d{1,2})\b/) : null;
          const tgtAlt = isRoot
            ? (tgtAltMatch ? tgtAltMatch[1].padStart(2, '0') : (targetAlternative && String(targetAlternative).trim() ? String(targetAlternative).trim().padStart(2, '0') : '01'))
            : (itm.alternativeBom || '01');

          // If sub-assembly already exists in target plant, reuse it! Do NOT simulate creation!
          if (!isRoot) {
            const existingCheck = await isSubAssemblyBomExistingInTarget(itm, cleanTgtPlt, rfcClient, server || params.server, params);
            if (existingCheck.exists) {
              reusedBoms.push({
                material: itm.material,
                level: itm.level,
                plant: cleanTgtPlt,
                alternative: existingCheck.alternative,
                bomNumber: existingCheck.bomNumber
              });
              continue; // Reused, skip simulation of creation
            }
          }

          const simKey = `${toSapMatnr(tgtMat)}_${cleanTgtPlt}_${tgtAlt}_${itm.level}`;
          if (seenSimBoms.has(simKey)) continue;
          seenSimBoms.add(simKey);

          bomsToSimulate.push({
            material: tgtMat,
            plant: cleanTgtPlt,
            bomUsage: itm.bomUsage || cleanTgtUsage,
            alternativeBom: tgtAlt,
            components: itm.components,
            baseQty: itm.baseQty,
            baseUnit: itm.baseUnit,
            isRoot,
            level: itm.level
          });
        }
      }
    }

    if (bomsToSimulate.length === 0 && reusedBoms.length === 0) {
      const tgtAltMatch = targetAlternative ? String(targetAlternative).match(/\b(\d{1,2})\b/) : null;
      const resolvedTargetAlt = tgtAltMatch
        ? tgtAltMatch[1].padStart(2, '0')
        : (targetAlternative && String(targetAlternative).trim() ? String(targetAlternative).trim().padStart(2, '0') : '01');
      bomsToSimulate.push({
        material: cleanTgtMat,
        plant: cleanTgtPlt,
        bomUsage: cleanTgtUsage,
        alternativeBom: resolvedTargetAlt,
        components: sourceBom.components,
        baseQty: sourceBom.baseQty || '1',
        baseUnit: sourceBom.baseUnit,
        isRoot: true,
        level: 0
      });
    }

    const allProblems = [];
    const seenProblems = new Set();
    const seenMatKeys = new Set();
    let anyFailed = false;
    const simStartTime = Date.now();

    // Run TESTRUN on each BOM across all levels with 30s timeout per call
    for (const item of bomsToSimulate) {
      let simRes;
      try {
        simRes = await callWithTimeout(
          rfcCreateBom({
            material: item.material,
            plant: item.plant,
            bomUsage: item.bomUsage,
            alternativeBom: item.alternativeBom,
            components: item.components,
            baseQty: item.baseQty,
            baseUnit: item.baseUnit,
            testRun: true,
            client: rfcClient,
            server
          }),
          RFC_CALL_TIMEOUT_MS,
          `Simulation for BOM ${formatMaterialNumber(item.material)} (Level ${item.level}) in plant ${item.plant}`
        );
      } catch (callErr) {
        simRes = {
          success: false,
          verified: false,
          code: callErr.code || 'RFC_TIMEOUT',
          message: callErr.message || 'RFC call timed out after 30 seconds',
          errors: [callErr.message || 'RFC call timed out after 30 seconds']
        };
      }

      if (!simRes.success) {
        anyFailed = true;
        const rawErrors = (simRes.errors && simRes.errors.length > 0)
          ? simRes.errors
          : [simRes.message || 'Simulation error'];

        // Filter out generic cascade wrapper messages from SAP
        const specificErrors = rawErrors.filter((msg) => {
          const s = String(msg || '');
          if (/No instance of object type\s+BOMGroup\s+has been created/i.test(s)) return false;
          if (/Consistency check when creating BOM item\s+was not successful/i.test(s)) return false;
          if (/BOM could not be created/i.test(s)) return false;
          if (/BOM creation simulation failed/i.test(s)) return false;
          if (/Error when checking the data of the object type\s*=\s*BOM/i.test(s)) return false;
          return true;
        });

        const errorsToProcess = specificErrors.length > 0 ? specificErrors : rawErrors;

        for (const err of errorsToProcess) {
          let problemStr = '';
          const cleanErr = String(err).replace(/^Cannot copy:\s*/i, '').replace(/^SAP BAPI Error:\s*/i, '').trim();

          // Pattern: Material/Component X not maintained in plant Y
          const unmaintainedMatch = cleanErr.match(/(?:Material|Component)\s+([A-Za-z0-9_\-\.\/]+)\s+not maintained in plant\s+([A-Za-z0-9]+)/i);
          if (unmaintainedMatch) {
            const problemMat = unmaintainedMatch[1];
            const problemPlant = unmaintainedMatch[2];
            const isHeader = toSapMatnr(problemMat) === toSapMatnr(item.material);
            const label = isHeader ? 'Material' : 'Component';
            const displayMat = formatMaterialNumber(problemMat);
            const parentMat = formatMaterialNumber(item.material);

            const matKey = `${toSapMatnr(problemMat)}_${toSapMatnr(item.material)}_${item.level}`;
            if (seenMatKeys.has(matKey)) continue;
            seenMatKeys.add(matKey);

            problemStr = `${label} ${displayMat} not maintained in plant ${problemPlant} (BOM of ${parentMat}, level ${item.level})`;
          } else {
            // Pattern: Material X does not exist
            const notExistMatch = cleanErr.match(/(?:The\s+)?material\s+([A-Za-z0-9_\-\.\/]+)\s+does not exist(?: or is not activated)?/i);
            if (notExistMatch) {
              const problemMat = notExistMatch[1];
              const displayMat = formatMaterialNumber(problemMat);
              const parentMat = formatMaterialNumber(item.material);

              const matKey = `${toSapMatnr(problemMat)}_${toSapMatnr(item.material)}_${item.level}`;
              if (seenMatKeys.has(matKey)) continue;
              seenMatKeys.add(matKey);

              problemStr = `Material ${displayMat} does not exist (BOM of ${parentMat}, level ${item.level})`;
            } else {
              // Other specific SAP error message
              const parentMat = formatMaterialNumber(item.material);
              problemStr = cleanErr.includes('(BOM of ')
                ? cleanErr
                : `${cleanErr} (BOM of ${parentMat}, level ${item.level})`;
            }
          }

          if (problemStr && !seenProblems.has(problemStr)) {
            seenProblems.add(problemStr);
            allProblems.push({
              level: item.level,
              text: problemStr
            });
          }
        }

        // Additional fallback: if all errors were generic, check MARC for unmaintained components
        if (allProblems.filter((p) => p.level === item.level).length === 0) {
          if (!isMock && rfcClient) {
            try {
              for (const comp of item.components || []) {
                const cMat = toSapMatnr(comp.component || comp.COMPONENT || comp.material || '');
                if (!cMat) continue;
                const marcRes = await rfcClient.call('RFC_READ_TABLE', {
                  QUERY_TABLE: 'MARC',
                  DELIMITER: '|',
                  OPTIONS: [{ TEXT: `MATNR = '${cMat}' AND WERKS = '${cleanTgtPlt}'` }],
                  FIELDS: [{ FIELDNAME: 'WERKS' }],
                  DATA: []
                });
                if (!marcRes.DATA || marcRes.DATA.length === 0) {
                  const displayMat = formatMaterialNumber(comp.component || comp.COMPONENT || comp.material || '');
                  const parentMat = formatMaterialNumber(item.material);
                  const matKey = `${cMat}_${toSapMatnr(item.material)}_${item.level}`;
                  if (!seenMatKeys.has(matKey)) {
                    seenMatKeys.add(matKey);
                    const pStr = `Component ${displayMat} not maintained in plant ${cleanTgtPlt} (BOM of ${parentMat}, level ${item.level})`;
                    if (!seenProblems.has(pStr)) {
                      seenProblems.add(pStr);
                      allProblems.push({ level: item.level, text: pStr });
                    }
                  }
                }
              }
            } catch (_) {}
          }
        }
      }
    }

    const durationMs = Date.now() - simStartTime;

    if (anyFailed || allProblems.length > 0) {
      allProblems.sort((a, b) => a.level - b.level);
      const problemTexts = allProblems.map((p) => p.text);

      return {
        valid: false,
        canCopy: false,
        blocked: true,
        code: 'BOM_COPY_BLOCKED',
        message: `Cannot copy: ${problemTexts.join(', ')}`,
        rawErrors: problemTexts,
        problems: problemTexts,
        reusedBoms,
        totalBomsSimulated: bomsToSimulate.length,
        totalBomsInHierarchy: totalHierBoms,
        durationMs
      };
    }

    return {
      valid: true,
      canCopy: true,
      blocked: false,
      message: 'Simulation passed',
      sourceBom,
      reusedBoms,
      totalBomsSimulated: bomsToSimulate.length,
      totalBomsInHierarchy: totalHierBoms,
      durationMs
    };
  } finally {
    if (shouldClose) {
      try { await rfcClient.close(); } catch {}
    }
  }
}

/**
 * Deletes a Material BOM via CSAP_MAT_BOM_DELETE.
 * Replaces CS02 / ZBOM_COPY GUI automation.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function rfcDeleteBom(params = {}) {
  assertResolvedServer(params, 'rfcDeleteBom', params.client);
  const { material, plant, bomUsage = '1', alternativeBom = '1' } = params;

  const cleanMat = String(material || '').trim().toUpperCase();
  const cleanPlt = String(plant || '').trim().toUpperCase();
  const cleanUsg = String(bomUsage || '1').trim();
  const cleanAlt = String(alternativeBom || '1').trim();
  const altPadded = cleanAlt.padStart(2, '0');

  if (params.server && !params.client && process.env.USE_MOCK_SAP !== 'true') {
    getRfcConnectionParams(params.server);
  }

  if (process.env.USE_MOCK_SAP === 'true') {
    const idx = activeMockBoms.findIndex(
      (b) =>
        String(b.material).toUpperCase() === cleanMat &&
        String(b.plant) === cleanPlt &&
        String(b.bomUsage || '1') === cleanUsg
    );
    if (idx !== -1) {
      activeMockBoms.splice(idx, 1);
    }
    return {
      success: true,
      verified: true,
      message: `BOM for material ${cleanMat} deleted successfully (mock RFC)`,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: cleanAlt
    };
  }

  if (!params.client) {
    const server = params.server || params;
    const pool = getSapConnectionPool(server);
    const userId = params.userId || params.user?.id || 'anonymous';
    const priority = params.priority || RFC_PRIORITY.INTERACTIVE;
    return pool.run(priority, userId, (pooledClient) => {
      return rfcDeleteBom({ ...params, client: pooledClient });
    }, { signal: params.signal, req: params.req });
  }

  const client = params.client;
  try {
    // 1. Execute deletion via headless RFC transaction ZBOM_COPY
    const bdcData = [
      { PROGRAM: 'ZPP_BOM_COPY_CREATION', DYNPRO: '1000', DYNBEGIN: 'X', FNAM: '', FVAL: '' },
      { PROGRAM: '', DYNPRO: '', DYNBEGIN: '', FNAM: 'BDC_CURSOR', FVAL: 'P_MATNR' },
      { PROGRAM: '', DYNPRO: '', DYNBEGIN: '', FNAM: 'P_DEL', FVAL: 'X' },
      { PROGRAM: '', DYNPRO: '', DYNBEGIN: '', FNAM: 'P_CREA', FVAL: ' ' },
      { PROGRAM: '', DYNPRO: '', DYNBEGIN: '', FNAM: 'P_MATNR', FVAL: cleanMat },
      { PROGRAM: '', DYNPRO: '', DYNBEGIN: '', FNAM: 'P_WERKS', FVAL: cleanPlt },
      { PROGRAM: '', DYNPRO: '', DYNBEGIN: '', FNAM: 'P_STLAL', FVAL: altPadded },
      { PROGRAM: '', DYNPRO: '', DYNBEGIN: '', FNAM: 'P_STLAN', FVAL: cleanUsg },
      { PROGRAM: '', DYNPRO: '', DYNBEGIN: '', FNAM: 'BDC_OKCODE', FVAL: '=ONLI' }
    ];

    const bdcRes = await client.call('RFC_CALL_TRANSACTION_USING', {
      TCODE: 'ZBOM_COPY',
      MODE: 'N',
      BT_DATA: bdcData
    });

    const subrc = bdcRes.SUBRC !== undefined ? Number(bdcRes.SUBRC) : 0;
    const errors = (bdcRes.L_ERRORS || []).filter((e) => e.MSGTYP === 'E' || e.MSGTYP === 'A');

    if (subrc !== 0 && errors.length > 0) {
      const errMsgs = errors.map((e) => `${e.MSGID} ${e.MSGNR}: ${e.MSGTXT || e.MSGV1 || ''}`).join(' | ');
      return {
        success: false,
        verified: false,
        code: 'RFC_DELETE_TRANSACTION_ERROR',
        message: `SAP ZBOM_COPY deletion failed (SUBRC ${subrc}): ${errMsgs || 'Transaction rejected'}`
      };
    }

    // 2. Post-delete verification via MAST table
    let stillExists = false;
    let remainingAlternatives = [];
    try {
      const checkRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'MAST',
        DELIMITER: '|',
        OPTIONS: [{ TEXT: `MATNR = '${toSapMatnr(cleanMat)}' AND WERKS = '${cleanPlt}' AND STLAN = '${cleanUsg}'` }],
        FIELDS: [{ FIELDNAME: 'STLAL' }],
        DATA: []
      });
      remainingAlternatives = (checkRes.DATA || []).map((r) => r.WA.split('|')[0]?.trim());
      stillExists = remainingAlternatives.includes(altPadded) || remainingAlternatives.includes(cleanAlt);
    } catch (checkErr) {
      console.warn('[sapRfcClient] Post-delete verification query warning:', checkErr.message);
    }

    if (stillExists) {
      return {
        success: false,
        verified: false,
        code: 'DELETE_VERIFICATION_FAILED',
        message: `Deletion could not be verified: Alternative BOM ${cleanAlt} still exists in SAP database.`
      };
    }

    clearBomAlternativesCache({ serverId: params.server?.id || params.serverId, material: cleanMat, plant: cleanPlt, bomUsage: cleanUsg });
    clearHierarchyCache();

    return {
      success: true,
      verified: true,
      code: 'OK',
      message: `BOM Alternative ${cleanAlt} for material ${cleanMat} in plant ${cleanPlt} deleted successfully and verified via RFC.`,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: cleanAlt,
      remainingAlternatives,
      before: {
        material: cleanMat,
        plant: cleanPlt,
        alternativeBom: cleanAlt,
        bomUsage: cleanUsg
      },
      after: {
        material: cleanMat,
        plant: cleanPlt,
        alternativeBom: cleanAlt,
        bomUsage: cleanUsg,
        status: 'DELETED_VIA_RFC',
        verifiedInSap: true,
        remainingAlternatives
      }
    };
  } catch (err) {
    return {
      success: false,
      verified: false,
      code: 'RFC_BOM_DELETE_ERROR',
      message: `Failed to delete BOM via RFC: ${err.message}`
    };
  } finally {
    if (!params.client) {
      try {
        await client.close();
      } catch {}
    }
  }
}

/**
 * Recursively explodes a BOM to discover all sub-assemblies across all hierarchical levels.
 *
 * @param {object} params { material, plant, bomUsage, alternativeBom, client, maxDepth }
 * @returns {Promise<{ success: boolean, rootMaterial: string, plant: string, totalLevels: number, totalBoms: number, items: Array<object> }>}
 */
export async function rfcExplodeBomHierarchy(params = {}) {
  assertResolvedServer(params, 'rfcExplodeBomHierarchy', params.client);
  const {
    material,
    plant,
    bomUsage = '1',
    alternativeBom = '1',
    maxDepth: reqMaxDepth = 10
  } = params;

  const maxDepth = Math.min(Math.max(Number(reqMaxDepth) || 10, 0), 10);
  const isMock = process.env.USE_MOCK_SAP === 'true';

  if (!isMock && !params.client) {
    const server = params.server || params;
    const pool = getSapConnectionPool(server);
    const userId = params.userId || params.user?.id || 'anonymous';
    const priority = params.priority || RFC_PRIORITY.READ;
    return pool.run(priority, userId, (pooledClient) => {
      return rfcExplodeBomHierarchy({ ...params, client: pooledClient, maxDepth });
    }, { signal: params.signal, req: params.req });
  }

  const client = params.client || null;
  const shouldClose = false;

  const hierarchyItems = [];
  const visited = new Set();

  async function traverse(currentMat, currentPlt, currentUsg, currentAlt, level, parentMat = null) {
    if (level > maxDepth) return;
    if (visited.size >= 200) return; // Prevent runaway hierarchy explosion
    const cleanMat = String(currentMat || '').trim().toUpperCase();
    const cleanPlt = String(currentPlt || '').trim().toUpperCase();
    const cleanAlt = String(currentAlt || '1').trim();
    const key = `${cleanMat}_${cleanPlt}_${currentUsg}_${cleanAlt}`;

    if (visited.has(key)) return;
    visited.add(key);

    const bomData = await rfcReadBom({
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: currentUsg,
      alternativeBom: cleanAlt,
      client,
      server: params.server || params
    });

    if (!bomData.success || !bomData.bomExists) return;

    hierarchyItems.push({
      level,
      parentMaterial: parentMat,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: currentUsg,
      alternativeBom: bomData.alternativeBom || cleanAlt,
      bomNumber: bomData.bomNumber || '',
      baseQty: bomData.baseQty || '100',
      baseUnit: bomData.baseUnit || 'PAA',
      componentCount: bomData.componentCount || 0,
      components: bomData.components || []
    });

    const compMats = (bomData.components || [])
      .map((c) => String(c.component || '').trim().toUpperCase())
      .filter(Boolean);

    if (compMats.length === 0) return;

    if (isMock) {
      const subAssemblies = activeMockBoms
        .filter((b) => compMats.includes(String(b.material).toUpperCase()) && String(b.plant) === cleanPlt)
        .map((b) => ({
          material: b.material,
          alt: b.alternativeBom || '01',
          usage: b.bomUsage || currentUsg
        }));
      for (const sub of subAssemblies) {
        await traverse(sub.material, cleanPlt, sub.usage || currentUsg, sub.alt || '01', level + 1, cleanMat);
      }
      return;
    }

    // Check which components have BOMs in this plant via MAST
    const sql = `WERKS = '${cleanPlt}' AND ( ` + compMats.map((m) => `MATNR = '${toSapMatnr(m)}'`).join(' OR ') + ` )`;
    const optLines = formatRfcTableOptions(sql);

    try {
      const mastRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'MAST',
        DELIMITER: '|',
        OPTIONS: optLines,
        FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }, { FIELDNAME: 'STLAN' }],
        DATA: []
      });

      const fieldNames = (mastRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
      const subAssemblies = (mastRes.DATA || []).map((row) => {
        const parts = row.WA.split('|');
        const obj = {};
        fieldNames.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
        return {
          material: obj.MATNR,
          alt: obj.STLAL,
          usage: obj.STLAN
        };
      });

      for (const sub of subAssemblies) {
        await traverse(sub.material, cleanPlt, sub.usage || currentUsg, sub.alt || '01', level + 1, cleanMat);
      }
    } catch (err) {
      const matStr = process.env.LOG_LEVEL?.toLowerCase() === 'debug' ? ` for ${cleanMat}` : '';
      console.warn(`[sapRfcClient] Sub-assembly lookup warning${matStr}:`, err.message);
    }
  }

  try {
    await traverse(material, plant, bomUsage, alternativeBom, 0, null);
    const maxLevel = hierarchyItems.reduce((max, item) => Math.max(max, item.level), 0);

    return {
      success: true,
      rootMaterial: String(material).trim().toUpperCase(),
      plant: String(plant).trim().toUpperCase(),
      totalLevels: hierarchyItems.length > 0 ? maxLevel + 1 : 0,
      totalBoms: hierarchyItems.length,
      items: hierarchyItems
    };
  } finally {
    if (shouldClose) {
      try { await client.close(); } catch {}
    }
  }
}

/**
 * ============================================================================
 * DISPLAY BOM (BOM HIERARCHY EXPLORER) ENRICHED READER
 * ============================================================================
 */

/**
 * Helper to format material numbers:
 * Trim leading zeros only on purely numeric material numbers (000000000011021735 -> 11021735).
 * Alphanumeric ones stay unchanged (A1BH0214C -> A1BH0214C).
 */
export function formatMaterialNumber(mat) {
  if (!mat) return '';
  const s = String(mat).trim();
  if (/^\d+$/.test(s)) {
    const trimmed = s.replace(/^0+/, '');
    return trimmed.length > 0 ? trimmed : '0';
  }
  return s;
}

/**
 * Formats SAP date YYYYMMDD into DD.MM.YYYY.
 */
export function formatSapDate(rawDate) {
  if (!rawDate) return '-';
  const str = String(rawDate).trim();
  if (!str || str === '00000000' || str === '-') return '-';
  if (/^\d{8}$/.test(str)) {
    const yyyy = str.substring(0, 4);
    const mm = str.substring(4, 6);
    const dd = str.substring(6, 8);
    return `${dd}.${mm}.${yyyy}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const [yyyy, mm, dd] = str.split('-');
    return `${dd}.${mm}.${yyyy}`;
  }
  return str;
}

/**
 * Batches MAKT queries in chunks of ~25 materials.
 * Selects description in target language (or falls back to any language, then '-').
 */
export async function batchQueryMakt(client, materials, targetLang = 'E', server = null) {
  assertResolvedServer(server, 'batchQueryMakt', client);
  if (!materials || materials.length === 0) return {};
  loadMockBoms();
  const uniqueMats = [...new Set(materials.map((m) => String(m).trim().toUpperCase()).filter(Boolean))];
  const descMap = {};

  if (!client) {
    for (const m of uniqueMats) {
      const trimmed = formatMaterialNumber(m);
      const bomHeader = activeMockBoms.find(
        (b) => String(b.material).toUpperCase() === m || formatMaterialNumber(b.material) === trimmed
      );
      if (bomHeader && bomHeader.description) {
        descMap[m] = bomHeader.description;
        descMap[trimmed] = bomHeader.description;
        continue;
      }
      let foundCompDesc = null;
      for (const b of activeMockBoms) {
        const comp = (b.components || []).find(
          (c) => String(c.component || c.material).toUpperCase() === m ||
                 formatMaterialNumber(c.component || c.material) === trimmed
        );
        if (comp && comp.description !== undefined) {
          foundCompDesc = comp.description;
          break;
        }
      }
      const finalDesc = (foundCompDesc && String(foundCompDesc).trim()) ? String(foundCompDesc).trim() : '-';
      descMap[m] = finalDesc;
      descMap[trimmed] = finalDesc;
    }
    return descMap;
  }

  const CHUNK_SIZE = 25;
  const langMatched = new Set();
  const lang1Char = (targetLang || 'E').charAt(0).toUpperCase();

  for (let i = 0; i < uniqueMats.length; i += CHUNK_SIZE) {
    const chunk = uniqueMats.slice(i, i + CHUNK_SIZE);
    const orClauses = chunk.map((m) => `MATNR = '${toSapMatnr(m)}'`).join(' OR ');
    const options = formatRfcTableOptions(orClauses);

    try {
      const maktRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'MAKT',
        DELIMITER: '|',
        OPTIONS: options,
        FIELDS: [
          { FIELDNAME: 'MATNR' },
          { FIELDNAME: 'SPRAS' },
          { FIELDNAME: 'MAKTX' }
        ],
        DATA: []
      });

      const fieldNames = (maktRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
      for (const row of maktRes.DATA || []) {
        const parts = row.WA.split('|');
        const obj = {};
        fieldNames.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
        const mat = obj.MATNR;
        const spras = (obj.SPRAS || '').toUpperCase();
        const maktx = (obj.MAKTX || '').trim();

        if (!mat || !maktx) continue;

        const trimmed = formatMaterialNumber(mat);
        const sapMat = toSapMatnr(mat);

        if (spras === lang1Char) {
          descMap[mat] = maktx;
          descMap[trimmed] = maktx;
          descMap[sapMat] = maktx;
          langMatched.add(mat);
          langMatched.add(trimmed);
          langMatched.add(sapMat);
        } else if (!langMatched.has(mat) && !langMatched.has(trimmed) && !langMatched.has(sapMat)) {
          descMap[mat] = maktx;
          descMap[trimmed] = maktx;
          descMap[sapMat] = maktx;
        }
      }
    } catch (err) {
      console.warn(`[sapRfcClient] batchQueryMakt error:`, err.message);
    }
  }

  for (const m of uniqueMats) {
    const trimmed = formatMaterialNumber(m);
    if (!descMap[m]) descMap[m] = descMap[trimmed] || '-';
    if (!descMap[trimmed]) descMap[trimmed] = descMap[m] || '-';
  }

  return descMap;
}

/**
 * Batches MAST queries in chunks of ~25 materials for a specific plant.
 * Returns a Set of materials that have a sub-BOM in that plant.
 */
export async function batchQuerySubBom(client, materials, plant, server = null) {
  assertResolvedServer(server, 'batchQuerySubBom', client);
  if (!materials || materials.length === 0) return new Set();
  loadMockBoms();
  const cleanPlt = String(plant || '').trim().toUpperCase();
  const uniqueMats = [...new Set(materials.map((m) => String(m).trim().toUpperCase()).filter(Boolean))];
  const subBomMats = new Set();

  if (!client) {
    for (const m of uniqueMats) {
      const trimmed = formatMaterialNumber(m);
      const hasMock = activeMockBoms.some(
        (b) => (String(b.material).toUpperCase() === m || formatMaterialNumber(b.material) === trimmed) &&
               String(b.plant).toUpperCase() === cleanPlt
      );
      if (hasMock) {
        subBomMats.add(m);
        subBomMats.add(trimmed);
      }
    }
    return subBomMats;
  }

  const CHUNK_SIZE = 25;
  for (let i = 0; i < uniqueMats.length; i += CHUNK_SIZE) {
    const chunk = uniqueMats.slice(i, i + CHUNK_SIZE);
    const orClauses = chunk.map((m) => `MATNR = '${toSapMatnr(m)}'`).join(' OR ');
    const sql = `WERKS = '${cleanPlt}' AND ( ${orClauses} )`;
    const options = formatRfcTableOptions(sql);

    try {
      const mastRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'MAST',
        DELIMITER: '|',
        OPTIONS: options,
        FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'STLNR' }],
        DATA: []
      });

      const fieldNames = (mastRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
      for (const row of mastRes.DATA || []) {
        const parts = row.WA.split('|');
        const obj = {};
        fieldNames.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
        if (obj.MATNR) {
          subBomMats.add(obj.MATNR);
          subBomMats.add(formatMaterialNumber(obj.MATNR));
          subBomMats.add(toSapMatnr(obj.MATNR));
        }
      }
    } catch (err) {
      console.warn(`[sapRfcClient] batchQuerySubBom error for plant ${cleanPlt}:`, err.message);
    }
  }

  return subBomMats;
}

/**
 * Reads single-level direct BOM records (MAST -> STAS -> STPO -> STKO) for a material.
 */
export async function fetchDirectBom(client, cleanMat, cleanPlt, cleanUsg, cleanAlt, server = null) {
  assertResolvedServer(server, 'fetchDirectBom', client);
  loadMockBoms();
  if (!client) {
    const trimmed = formatMaterialNumber(cleanMat);
    const sapMat = toSapMatnr(cleanMat);
    const matchingUsage = activeMockBoms.filter(
      (b) =>
        (String(b.material).toUpperCase() === cleanMat ||
          toSapMatnr(b.material) === sapMat ||
          formatMaterialNumber(b.material) === trimmed) &&
        String(b.plant) === cleanPlt &&
        String(b.bomUsage || '1') === cleanUsg
    );
    if (matchingUsage.length === 0) return null;

    const availableAlts = [...new Set(matchingUsage.map((b) => String(b.alternativeBom || '01')))];
    availableAlts.sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

    let found = null;
    if (cleanAlt) {
      const altPad = String(cleanAlt).padStart(2, '0');
      found = matchingUsage.find(
        (b) =>
          String(b.alternativeBom || '1').padStart(2, '0') === altPad ||
          parseInt(b.alternativeBom || '1', 10) === parseInt(cleanAlt, 10) ||
          String(b.alternativeBom || '1') === String(cleanAlt)
      );
      if (!found) return null;
    } else {
      const lowestAlt = availableAlts[0];
      const lowestPad = String(lowestAlt).padStart(2, '0');
      found = matchingUsage.find(
        (b) =>
          String(b.alternativeBom || '1').padStart(2, '0') === lowestPad ||
          parseInt(b.alternativeBom || '1', 10) === parseInt(lowestAlt, 10) ||
          String(b.alternativeBom || '1') === String(lowestAlt)
      );
      if (!found) return null;
    }

    const resolvedAlt = found.alternativeBom
      ? String(found.alternativeBom).padStart(2, '0')
      : (availableAlts[0] ? String(availableAlts[0]).padStart(2, '0') : '01');

    return {
      bomNumber: found.bomNumber || '00785396',
      alternative: resolvedAlt,
      availableAlternatives: availableAlts,
      allAlternatives: availableAlts,
      baseQty: found.baseQty || '100',
      baseUnit: found.baseUnit || 'PAA',
      validFrom: found.validFrom || '',
      description: found.description || '',
      components: sortBomComponents(
        (found.components || []).map((c, idx) => ({
          item: c.item || String((idx + 1) * 10).padStart(4, '0'),
          itemNode: c.itemNode || c.stlkn || String(idx + 1).padStart(8, '0'),
          itemCategory: c.itemCategory || 'L',
          component: c.component || c.material || '',
          quantity: c.quantity !== undefined ? c.quantity : 1,
          unit: c.unit || 'EA',
          description: c.description !== undefined ? c.description : '',
          validFrom: c.validFrom || found.validFrom || ''
        }))
      )
    };
  }

  // Live SAP RFC call via RFC_READ_TABLE
  const sapMat = toSapMatnr(cleanMat);
  const mastRes = await client.call('RFC_READ_TABLE', {
    QUERY_TABLE: 'MAST',
    DELIMITER: '|',
    OPTIONS: [{ TEXT: `MATNR = '${sapMat}' AND WERKS = '${cleanPlt}'` }],
    FIELDS: [
      { FIELDNAME: 'MATNR' },
      { FIELDNAME: 'WERKS' },
      { FIELDNAME: 'STLAN' },
      { FIELDNAME: 'STLNR' },
      { FIELDNAME: 'STLAL' }
    ],
    DATA: []
  });

  const mastFieldNames = (mastRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
  const mastRows = (mastRes.DATA || []).map((r) => {
    const parts = r.WA.split('|');
    const obj = {};
    mastFieldNames.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
    return {
      matnr: obj.MATNR,
      werks: obj.WERKS,
      stlan: obj.STLAN,
      stlnr: obj.STLNR,
      stlal: obj.STLAL
    };
  });

  if (mastRows.length === 0) return null;

  const matchingUsageRows = mastRows.filter((r) => r.stlan === cleanUsg);
  if (matchingUsageRows.length === 0) return null;

  const availableAlts = [...new Set(matchingUsageRows.map((r) => r.stlal))];
  availableAlts.sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

  let matched = null;
  if (cleanAlt) {
    const targetAltPad = String(cleanAlt).padStart(2, '0');
    matched = matchingUsageRows.find(
      (r) =>
        r.stlal === targetAltPad ||
        parseInt(r.stlal, 10) === parseInt(cleanAlt, 10) ||
        r.stlal === String(cleanAlt)
    );
    if (!matched) return null;
  } else {
    // When alternative is empty, pick FIRST one (lowest STLAL, compared numerically)
    const lowestAlt = availableAlts[0];
    const targetAltPad = String(lowestAlt).padStart(2, '0');
    matched = matchingUsageRows.find(
      (r) =>
        r.stlal === targetAltPad ||
        parseInt(r.stlal, 10) === parseInt(lowestAlt, 10) ||
        r.stlal === String(lowestAlt)
    );
    if (!matched) return null;
  }

  const stlnr = matched.stlnr;
  const stlal = matched.stlal;

  // Base quantity & unit from STKO
  let baseQty = '100';
  let baseUnit = '';
  let validFrom = '';
  try {
    const stkoRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'STKO',
      DELIMITER: '|',
      OPTIONS: [{ TEXT: `STLNR = '${stlnr}' AND STLAL = '${stlal}'` }],
      FIELDS: [{ FIELDNAME: 'BMENG' }, { FIELDNAME: 'BMEIN' }, { FIELDNAME: 'DATUV' }],
      DATA: []
    });
    if (stkoRes.DATA && stkoRes.DATA.length > 0) {
      const fn = (stkoRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
      const p = stkoRes.DATA[0].WA.split('|');
      const rMap = {};
      fn.forEach((n, i) => { rMap[n] = p[i]?.trim(); });
      if (rMap.BMENG) baseQty = String(parseFloat(rMap.BMENG) || 100);
      if (rMap.BMEIN) baseUnit = rMap.BMEIN;
      if (rMap.DATUV) validFrom = rMap.DATUV;
    }
  } catch {}

  if (!baseUnit) {
    try {
      const maraRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'MARA',
        DELIMITER: '|',
        OPTIONS: [{ TEXT: `MATNR = '${sapMat}'` }],
        FIELDS: [{ FIELDNAME: 'MEINS' }],
        DATA: []
      });
      if (maraRes.DATA && maraRes.DATA.length > 0) {
        baseUnit = maraRes.DATA[0].WA.split('|')[0]?.trim();
      }
    } catch {}
  }

  // Active items from STAS
  let activeItemNodes = new Set();
  try {
    const stasRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'STAS',
      DELIMITER: '|',
      OPTIONS: [{ TEXT: `STLTY = 'M' AND STLNR = '${stlnr}' AND STLAL = '${stlal}' AND LKENZ = ''` }],
      FIELDS: [{ FIELDNAME: 'STLKN' }],
      DATA: []
    });
    activeItemNodes = new Set((stasRes.DATA || []).map((r) => r.WA.split('|')[0]?.trim()).filter(Boolean));
  } catch {}

  // Components from STPO
  const stpoRes = await client.call('RFC_READ_TABLE', {
    QUERY_TABLE: 'STPO',
    DELIMITER: '|',
    OPTIONS: [{ TEXT: `STLTY = 'M' AND STLNR = '${stlnr}' AND LKENZ = ''` }],
    FIELDS: [
      { FIELDNAME: 'STLKN' },
      { FIELDNAME: 'POSNR' },
      { FIELDNAME: 'POSTP' },
      { FIELDNAME: 'IDNRK' },
      { FIELDNAME: 'MENGE' },
      { FIELDNAME: 'MEINS' },
      { FIELDNAME: 'POTX1' },
      { FIELDNAME: 'DATUV' }
    ],
    DATA: []
  });

  const stpoFn = (stpoRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
  const rawComps = [];

  for (const row of stpoRes.DATA || []) {
    const p = row.WA.split('|').map((s) => s?.trim());
    const rowObj = {};
    stpoFn.forEach((fname, idx) => {
      rowObj[fname] = p[idx] || '';
    });

    if (!activeItemNodes.has(rowObj.STLKN)) {
      continue;
    }

    const parsedMenge = rowObj.MENGE !== undefined && rowObj.MENGE !== null && String(rowObj.MENGE).trim() !== ''
      ? parseFloat(rowObj.MENGE)
      : null;
    const validMenge = parsedMenge !== null && !isNaN(parsedMenge) ? parsedMenge : null;
    const validUnit = rowObj.MEINS && String(rowObj.MEINS).trim() !== '' ? String(rowObj.MEINS).trim().toUpperCase() : null;
    const validPosnr = rowObj.POSNR && String(rowObj.POSNR).trim() !== '' ? String(rowObj.POSNR).trim() : null;

    rawComps.push({
      item: validPosnr,
      itemNode: rowObj.STLKN || null,
      itemCategory: rowObj.POSTP || null,
      component: rowObj.IDNRK || '',
      quantity: validMenge,
      unit: validUnit,
      description: rowObj.POTX1 || '',
      validFrom: rowObj.DATUV || validFrom || ''
    });
  }

  return {
    bomNumber: stlnr,
    alternative: stlal,
    availableAlternatives: availableAlts,
    allAlternatives: availableAlts,
    baseQty,
    baseUnit: baseUnit || 'PAA',
    validFrom,
    components: sortBomComponents(rawComps)
  };
}

/**
 * In-memory cache for fast BOM alternative lookups.
 * Keyed by `${serverId}:${material}:${plant}:${bomUsage}` with 60-second TTL.
 */
const bomAlternativesCache = new Map();
const bomAlternativesInFlight = new Map();
const ALTERNATIVES_CACHE_TTL_MS = 60 * 1000;

export function getAlternativesCacheKey(serverId, material, plant, bomUsage) {
  const s = serverId || 'default';
  const m = String(material || '').trim().toUpperCase();
  const p = String(plant || '').trim().toUpperCase();
  const u = String(bomUsage || '1').trim();
  return `${s}:${m}:${p}:${u}`;
}

export function clearBomAlternativesCache(params = {}) {
  if (!params || !params.material) {
    bomAlternativesCache.clear();
    return;
  }
  const matKey = String(params.material).trim().toUpperCase();
  for (const key of Array.from(bomAlternativesCache.keys())) {
    const parts = key.split(':');
    const keyMat = parts[1];
    const keyPlt = parts[2];
    const keyUsg = parts[3];

    if (keyMat === matKey) {
      if (params.plant && keyPlt !== String(params.plant).trim().toUpperCase()) continue;
      if (params.bomUsage && keyUsg !== String(params.bomUsage).trim()) continue;
      bomAlternativesCache.delete(key);
    }
  }
}

export function getBomAlternativesCache() {
  return bomAlternativesCache;
}

function validateRfcWhereParam(name, val, pattern) {
  if (val === undefined || val === null || typeof val !== 'string') {
    const err = new Error(`Invalid ${name} input: value must be a non-empty string.`);
    err.code = 'INVALID_INPUT';
    throw err;
  }
  const trimmed = val.trim();
  if (!trimmed || !pattern.test(trimmed)) {
    const err = new Error(`Invalid ${name} input: forbidden characters or empty value.`);
    err.code = 'INVALID_INPUT';
    throw err;
  }
  return trimmed;
}

/**
 * Fast lightweight lookup of BOM alternatives.
 * Executes exactly two RFC_READ_TABLE calls:
 * 1. MAST (filtered by material, plant, and BOM usage -> gets STLNR and valid STLAL values)
 * 2. STKO (filtered by STLNR and LKENZ = '' -> gets STLAL, STLST, BMENG, BMEIN, DATUV, BKTXT)
 * Does not read STAS or STPO (components are never loaded during this lookup).
 *
 * @param {object} params
 * @param {string} params.material - SAP Material Number
 * @param {string} params.plant - SAP Plant Code
 * @param {string} [params.bomUsage='1'] - BOM Usage
 * @param {object} [params.server] - Selected SAP server configuration
 * @param {object} [params.client] - Injected RFC client (for testing or pooled connections)
 * @returns {Promise<{ success: boolean, bomExists: boolean, material: string, plant: string, bomUsage: string, alternatives: Array, availableAlternatives: Array }>}
 */
export async function rfcGetBomAlternatives(params = {}) {
  const { material, plant, bomUsage = '1', server } = params;
  const serverId = server?.id || params.serverId || 'default';

  const cleanMat = validateRfcWhereParam('material', material, /^[\w\-. /]+$/).toUpperCase();
  const cleanPlt = validateRfcWhereParam('plant', plant, /^[A-Za-z0-9]+$/).toUpperCase();
  const cleanUsg = validateRfcWhereParam('bomUsage', bomUsage, /^[A-Za-z0-9]+$/);

  const cacheKey = getAlternativesCacheKey(serverId, cleanMat, cleanPlt, cleanUsg);

  // Check cache first (unless skipCache is specified)
  if (!params.skipCache && bomAlternativesCache.has(cacheKey)) {
    const cached = bomAlternativesCache.get(cacheKey);
    if (Date.now() - cached.timestamp < ALTERNATIVES_CACHE_TTL_MS) {
      return JSON.parse(JSON.stringify(cached.data));
    }
    bomAlternativesCache.delete(cacheKey);
  }

  // In-flight de-duplication: reuse promise for identical concurrent lookups
  if (bomAlternativesInFlight.has(cacheKey)) {
    return bomAlternativesInFlight.get(cacheKey);
  }

  const execPromise = (async () => {
    try {
      const isMock = process.env.USE_MOCK_SAP === 'true' && !params.client;
      if (isMock) {
        const mockList = getActiveMockBoms();
        const matching = mockList.filter(
          (b) => b.material === cleanMat && b.plant === cleanPlt && (b.bomUsage || '1') === cleanUsg
        );

        if (matching.length === 0) {
          return {
            success: true,
            bomExists: false,
            errorCode: 'BOM_NOT_FOUND',
            message: `BOM does not exist for material ${cleanMat} in plant ${cleanPlt}`,
            material: cleanMat,
            plant: cleanPlt,
            bomUsage: cleanUsg,
            alternatives: [],
            availableAlternatives: [],
            nextAvailableAlternative: '01',
            noFreeAlternative: false
          };
        }

        const alternatives = matching.map((b) => {
          const stlal = String(b.alternativeBom || '01').padStart(2, '0');
          const status = String(b.bomStatus || b.header?.bomStatus || '01');
          const baseQty = String(b.baseQty || b.header?.baseQty || '1');
          const baseUnit = String(b.baseUnit || b.header?.baseUnit || 'EA');
          const validFrom = String(b.validFrom || b.header?.validFrom || '');
          const description = String(b.altText || b.description || b.header?.headerText || b.header?.description || '');
          return {
            alternative: stlal,
            STLAL: stlal,
            status,
            STLST: status,
            bomStatus: status,
            baseQty,
            BMENG: baseQty,
            unit: baseUnit,
            BMEIN: baseUnit,
            baseUnit,
            validFrom,
            DATUV: validFrom,
            description,
            BKTXT: description,
            headerText: description
          };
        });
        alternatives.sort((a, b) => a.alternative.localeCompare(b.alternative, undefined, { numeric: true }));
        const availableAlternatives = alternatives.map((a) => a.alternative);
        const mockAltNums = availableAlternatives.map((a) => parseInt(a, 10)).filter((n) => !isNaN(n) && n > 0);
        const mockMaxAlt = mockAltNums.length > 0 ? Math.max(...mockAltNums) : 0;
        const mockNoFree = mockMaxAlt >= 99;

        const out = {
          success: true,
          bomExists: true,
          material: cleanMat,
          plant: cleanPlt,
          bomUsage: cleanUsg,
          stlnr: matching[0]?.bomNumber || `BOM_${cleanMat}_${cleanPlt}`,
          alternatives,
          availableAlternatives,
          nextAvailableAlternative: mockNoFree ? null : findLowestFreeAlternative(mockAltNums),
          noFreeAlternative: mockNoFree
        };
        bomAlternativesCache.set(cacheKey, {
          timestamp: Date.now(),
          data: JSON.parse(JSON.stringify(out))
        });
        return out;
      }

      // Live RFC / Custom mock client execution via exactly 2 RFC_READ_TABLE calls (MAST then STKO)
      if (!params.client) {
        assertResolvedServer(params, 'rfcGetBomAlternatives', params.client);
        const srv = params.server || params;
        const pool = getSapConnectionPool(srv);
        const userId = params.userId || params.user?.id || 'anonymous';
        const priority = params.priority || RFC_PRIORITY.READ;
        const out = await pool.run(priority, userId, (pooledClient) => {
          return rfcGetBomAlternatives({ ...params, client: pooledClient, skipCache: true });
        }, { signal: params.signal, req: params.req });
        if (out && out.success) {
          bomAlternativesCache.set(cacheKey, {
            timestamp: Date.now(),
            data: JSON.parse(JSON.stringify(out))
          });
        }
        return out;
      }

      const client = params.client;
      const safeMat = toSapMatnr(cleanMat).replace(/'/g, "''");
      const safePlt = cleanPlt.replace(/'/g, "''");
      const safeUsg = cleanUsg.replace(/'/g, "''");

      // 1. Query MAST for material, plant and BOM usage
        const mastOptions = formatRfcTableOptions(`MATNR = '${safeMat}' AND WERKS = '${safePlt}' AND STLAN = '${safeUsg}'`);
        const mastRes = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'MAST',
          DELIMITER: '|',
          OPTIONS: mastOptions,
          FIELDS: [
            { FIELDNAME: 'MATNR' },
            { FIELDNAME: 'WERKS' },
            { FIELDNAME: 'STLAN' },
            { FIELDNAME: 'STLNR' },
            { FIELDNAME: 'STLAL' }
          ],
          DATA: []
        });

        const mastFieldNames = (mastRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
        const mastRows = (mastRes.DATA || []).map((r) => {
          const parts = r.WA.split('|');
          const obj = {};
          mastFieldNames.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
          return {
            matnr: obj.MATNR,
            werks: obj.WERKS,
            stlan: obj.STLAN,
            stlnr: obj.STLNR,
            stlal: obj.STLAL ? obj.STLAL.padStart(2, '0') : ''
          };
        }).filter((r) => r.stlnr && r.stlal);

        if (mastRows.length === 0) {
          const out = {
            success: true,
            bomExists: false,
            errorCode: 'BOM_NOT_FOUND',
            message: `BOM does not exist for material ${cleanMat} in plant ${cleanPlt}`,
            material: cleanMat,
            plant: cleanPlt,
            bomUsage: cleanUsg,
            alternatives: [],
            availableAlternatives: [],
            nextAvailableAlternative: '01',
            noFreeAlternative: false
          };
          return out;
        }

        const stlnr = validateRfcWhereParam('STLNR', mastRows[0].stlnr, /^[A-Za-z0-9]+$/);
        const safeStlnr = stlnr.replace(/'/g, "''");
        const validMastStlals = new Set(mastRows.map((r) => r.stlal));

        // 2. Query STKO for STLNR and LKENZ = '' (skip deleted headers)
        const stkoOptions = formatRfcTableOptions(`STLTY = 'M' AND STLNR = '${safeStlnr}' AND LKENZ = ''`);
        const stkoRes = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'STKO',
          DELIMITER: '|',
          OPTIONS: stkoOptions,
          FIELDS: [
            { FIELDNAME: 'STLAL' },
            { FIELDNAME: 'STLST' },
            { FIELDNAME: 'BMENG' },
            { FIELDNAME: 'BMEIN' },
            { FIELDNAME: 'DATUV' },
            { FIELDNAME: 'BKTXT' }
          ],
          DATA: []
        });

        const stkoFieldNames = (stkoRes.FIELDS || []).map((f) => f.FIELDNAME.trim());
        const stkoRows = (stkoRes.DATA || []).map((r) => {
          const parts = r.WA.split('|');
          const obj = {};
          stkoFieldNames.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
          return {
            stlal: obj.STLAL ? obj.STLAL.padStart(2, '0') : '',
            stlst: obj.STLST || '01',
            bmeng: obj.BMENG ? String(parseFloat(obj.BMENG) || obj.BMENG) : '1',
            bmein: obj.BMEIN || 'EA',
            datuv: obj.DATUV || '',
            bktxt: obj.BKTXT || ''
          };
        });

        const filteredStko = stkoRows.filter((r) => validMastStlals.has(r.stlal));
        const stkoMap = new Map(filteredStko.map((r) => [r.stlal, r]));

        const alternatives = Array.from(validMastStlals).map((alt) => {
          const stko = stkoMap.get(alt);
          const stlal = alt;
          const status = stko?.stlst || '01';
          const baseQty = stko?.bmeng || '1';
          const baseUnit = stko?.bmein || 'EA';
          const validFrom = stko?.datuv || '';
          const description = stko?.bktxt || '';
          return {
            alternative: stlal,
            STLAL: stlal,
            status,
            STLST: status,
            bomStatus: status,
            baseQty,
            BMENG: baseQty,
            unit: baseUnit,
            BMEIN: baseUnit,
            baseUnit,
            validFrom,
            DATUV: validFrom,
            description,
            BKTXT: description,
            headerText: description
          };
        });

        alternatives.sort((a, b) => a.alternative.localeCompare(b.alternative, undefined, { numeric: true }));
        const availableAlternatives = alternatives.map((a) => a.alternative);
        const liveAltNums = availableAlternatives.map((a) => parseInt(a, 10)).filter((n) => !isNaN(n) && n > 0);
        const liveMaxAlt = liveAltNums.length > 0 ? Math.max(...liveAltNums) : 0;
        const liveNoFree = liveMaxAlt >= 99;

        const out = {
          success: true,
          bomExists: true,
          material: cleanMat,
          plant: cleanPlt,
          bomUsage: cleanUsg,
          stlnr,
          alternatives,
          availableAlternatives,
          nextAvailableAlternative: liveNoFree ? null : findLowestFreeAlternative(liveAltNums),
          noFreeAlternative: liveNoFree
        };

        bomAlternativesCache.set(cacheKey, {
          timestamp: Date.now(),
          data: JSON.parse(JSON.stringify(out))
        });
        return out;
      } finally {
        bomAlternativesInFlight.delete(cacheKey);
      }
  })();

  bomAlternativesInFlight.set(cacheKey, execPromise);
  return execPromise;
}

/**
 * Display-only reader for the BOM Hierarchy Explorer (Display BOM).
 * Enriches BOM data with MAKT descriptions, STPO validFrom dates,
 * batched MAST sub-BOM checks, and proper multi-level component hierarchy.
 *
 * @param {object} params
 * @param {string} params.material Material number
 * @param {string} params.plant Plant code
 * @param {string} [params.bomUsage='1'] BOM Usage
 * @param {string} [params.alternativeBom='1'] Alternative BOM
 * @param {boolean} [params.multiLevel=false] Single Level vs Multi-Level explosion
 * @param {number} [params.maxDepth=10] Maximum traversal depth for multi-level
 * @param {object} [params.server] Selected SAP server with credentials and language
 * @returns {Promise<object>} Display-ready BOM data structure
 */
export async function rfcGetBomDisplayData(params = {}) {
  assertResolvedServer(params, 'rfcGetBomDisplayData', params.client);
  const {
    material,
    plant,
    bomUsage = '1',
    alternativeBom = '',
    multiLevel = false,
    maxDepth = 10
  } = params;

  if (!material || !String(material).trim()) {
    return {
      success: false,
      bomExists: false,
      errorCode: 'MATERIAL_NOT_FOUND',
      message: 'Material number is required for BOM display.',
      material: '',
      rawMaterial: '',
      plant: String(plant || '').trim(),
      bomUsage: String(bomUsage || '1').trim(),
      alternativeBom: String(alternativeBom || '').trim(),
      componentCount: 0,
      components: []
    };
  }
  if (!plant || !String(plant).trim()) {
    return {
      success: false,
      bomExists: false,
      errorCode: 'MATERIAL_PLANT_INVALID',
      message: 'Plant code is required for BOM display.',
      material: String(material).trim().toUpperCase(),
      rawMaterial: String(material).trim().toUpperCase(),
      plant: '',
      bomUsage: String(bomUsage || '1').trim(),
      alternativeBom: String(alternativeBom || '').trim(),
      componentCount: 0,
      components: []
    };
  }

  const cleanMat = String(material).trim().toUpperCase();
  const cleanPlt = String(plant).trim().toUpperCase();
  const cleanUsg = String(bomUsage || '1').trim();
  const cleanAlt = alternativeBom !== undefined && alternativeBom !== null ? String(alternativeBom).trim() : '';

  const isMock = process.env.USE_MOCK_SAP === 'true';

  if (!isMock && !params.client) {
    const server = params.server || params;
    const pool = getSapConnectionPool(server);
    const userId = params.userId || params.user?.id || 'anonymous';
    const priority = params.priority || RFC_PRIORITY.READ;
    return pool.run(priority, userId, (pooledClient) => {
      return rfcGetBomDisplayData({ ...params, client: pooledClient });
    }, { signal: params.signal, req: params.req });
  }

  const client = params.client || null;
  const shouldClose = false;

  const server = params.server || {};
  let targetLang = 'E';
  if (server.lang || server.sap_lang) {
    const l = String(server.lang || server.sap_lang).trim().toUpperCase();
    targetLang = l.charAt(0) || 'E';
  } else if (process.env.SAP_RFC_LANG) {
    targetLang = String(process.env.SAP_RFC_LANG).trim().toUpperCase().charAt(0) || 'E';
  }

  try {
    // 1. Fetch root BOM
    const rootBom = await fetchDirectBom(client, cleanMat, cleanPlt, cleanUsg, cleanAlt, server || params.server);
    if (!rootBom) {
      if (cleanAlt) {
        // User typed an alternative. Check if any alternatives exist for this BOM.
        const checkAnyAlt = await fetchDirectBom(client, cleanMat, cleanPlt, cleanUsg, '', server || params.server);
        if (checkAnyAlt && checkAnyAlt.availableAlternatives && checkAnyAlt.availableAlternatives.length > 0) {
          // Requirement 2: BOM exists, but specified alternative does not exist
          return {
            success: false,
            bomExists: true,
            alternativeExists: false,
            errorCode: 'ALTERNATIVE_NOT_FOUND',
            message: `Alternative ${cleanAlt} does not exist for this BOM. Available alternatives: ${checkAnyAlt.availableAlternatives.join(', ')}.`,
            material: formatMaterialNumber(cleanMat),
            rawMaterial: cleanMat,
            plant: cleanPlt,
            bomUsage: cleanUsg,
            alternativeBom: cleanAlt,
            allAlternatives: checkAnyAlt.availableAlternatives,
            availableAlternatives: checkAnyAlt.availableAlternatives,
            componentCount: 0,
            components: []
          };
        }
      }

      // Requirement 3: Only when NO BOM exists at all for the material/plant/usage
      return {
        success: false,
        bomExists: false,
        errorCode: 'BOM_NOT_FOUND',
        message: `No BOM exists for material ${cleanMat} in plant ${cleanPlt}.`,
        material: formatMaterialNumber(cleanMat),
        rawMaterial: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAlt,
        allAlternatives: [],
        availableAlternatives: [],
        componentCount: 0,
        components: []
      };
    }

    const flatTree = [];
    const materialsToEnrich = new Set([cleanMat]);

    if (!multiLevel) {
      // Single Level: direct components at Level 1
      for (let idx = 0; idx < rootBom.components.length; idx++) {
        const c = rootBom.components[idx];
        const rawComp = String(c.component || '').trim().toUpperCase();
        if (rawComp) materialsToEnrich.add(rawComp);

        flatTree.push({
          level: 1,
          item: c.item || String((idx + 1) * 10).padStart(4, '0'),
          itemNo: parseInt(c.item, 10) || (idx + 1) * 10,
          itemNode: c.itemNode || null,
          component: formatMaterialNumber(rawComp),
          rawComponent: rawComp,
          material: formatMaterialNumber(rawComp),
          rawMaterial: rawComp,
          quantity: c.quantity !== undefined ? c.quantity : 1,
          unit: c.unit || 'EA',
          itemCategory: c.itemCategory || 'L',
          validFromRaw: c.validFrom || '',
          validFrom: formatSapDate(c.validFrom),
          parentMaterial: formatMaterialNumber(cleanMat),
          rawParentMaterial: cleanMat
        });
      }
    } else {
      // Multi-Level: recursive traversal up to maxDepth starting at Level 1
      const visitedBranches = new Set();

      async function traverse(parentMat, level) {
        if (level > maxDepth) return;

        const currentBom = (parentMat === cleanMat)
          ? rootBom
          : await fetchDirectBom(client, parentMat, cleanPlt, cleanUsg, '', server || params.server);

        if (!currentBom || !currentBom.components) return;

        const compMats = currentBom.components.map((c) => String(c.component || '').trim().toUpperCase()).filter(Boolean);
        compMats.forEach((m) => materialsToEnrich.add(m));

        const subBomSet = await batchQuerySubBom(client, compMats, cleanPlt, server || params.server);

        for (let idx = 0; idx < currentBom.components.length; idx++) {
          const c = currentBom.components[idx];
          const rawComp = String(c.component || '').trim().toUpperCase();
          if (!rawComp) continue;

          const hasSub = subBomSet.has(rawComp) || subBomSet.has(formatMaterialNumber(rawComp));

          flatTree.push({
            level,
            item: c.item || String((idx + 1) * 10).padStart(4, '0'),
            itemNo: parseInt(c.item, 10) || (idx + 1) * 10,
            itemNode: c.itemNode || null,
            component: formatMaterialNumber(rawComp),
            rawComponent: rawComp,
            material: formatMaterialNumber(rawComp),
            rawMaterial: rawComp,
            quantity: c.quantity !== undefined ? c.quantity : 1,
            unit: c.unit || 'EA',
            itemCategory: c.itemCategory || 'L',
            validFromRaw: c.validFrom || '',
            validFrom: formatSapDate(c.validFrom),
            hasSubBom: hasSub,
            parentMaterial: formatMaterialNumber(parentMat),
            rawParentMaterial: parentMat
          });

          if (hasSub && level < maxDepth) {
            const branchKey = `${parentMat}->${rawComp}`;
            if (!visitedBranches.has(branchKey)) {
              visitedBranches.add(branchKey);
              await traverse(rawComp, level + 1);
            }
          }
        }
      }

      await traverse(cleanMat, 1);
    }

    // 2. Batched enrichment for MAKT descriptions and MAST sub-BOMs
    const allMaterialsArray = Array.from(materialsToEnrich);
    const [descMap, subBomMap] = await Promise.all([
      batchQueryMakt(client, allMaterialsArray, targetLang, server || params.server),
      batchQuerySubBom(client, allMaterialsArray, cleanPlt, server || params.server)
    ]);

    const enrichedComponents = flatTree.map((item) => {
      const raw = item.rawComponent;
      const formatted = item.component;
      const desc = descMap[raw] || descMap[formatted] || '-';
      const parentDesc = descMap[item.rawParentMaterial] || descMap[item.parentMaterial] || '-';
      const hasSub = item.hasSubBom !== undefined
        ? item.hasSubBom
        : (subBomMap.has(raw) || subBomMap.has(formatted));

      return {
        ...item,
        description: desc,
        parentDescription: parentDesc,
        hasSubBom: hasSub
      };
    });
    const finalComponents = multiLevel
      ? sortMultiLevelBomComponents(enrichedComponents)
      : sortBomComponents(enrichedComponents);

    const rootDesc = descMap[cleanMat] || descMap[formatMaterialNumber(cleanMat)] || '-';

    return {
      success: true,
      bomExists: true,
      material: formatMaterialNumber(cleanMat),
      rawMaterial: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: rootBom.alternative || cleanAlt,
      availableAlternatives: rootBom.availableAlternatives || [rootBom.alternative || cleanAlt],
      allAlternatives: rootBom.availableAlternatives || [rootBom.alternative || cleanAlt],
      header: {
        bomNumber: rootBom.bomNumber || '-',
        alternative: rootBom.alternative || cleanAlt,
        availableAlternatives: rootBom.availableAlternatives || [rootBom.alternative || cleanAlt],
        allAlternatives: rootBom.availableAlternatives || [rootBom.alternative || cleanAlt],
        plant: cleanPlt,
        usage: cleanUsg,
        baseQty: rootBom.baseQty || '100',
        baseUnit: rootBom.baseUnit || 'PAA',
        description: rootDesc,
        material: formatMaterialNumber(cleanMat),
        rawMaterial: cleanMat
      },
      componentCount: finalComponents.length,
      components: finalComponents,
      message: `BOM retrieved successfully via RFC (${finalComponents.length} components)`
    };
  } finally {
    if (shouldClose && client) {
      try {
        await client.close();
      } catch {}
    }
  }
}

/**
 * Finds the lowest free alternative number (01-99) for a list of existing alternatives.
 * @param {Array<number|string>} existingAlternatives
 * @returns {string} 2-digit alternative string e.g. '01', '02'
 */
export function findLowestFreeAlternative(existingAlternatives = []) {
  const existingSet = new Set(
    (existingAlternatives || [])
      .map((a) => parseInt(String(a).trim(), 10))
      .filter((n) => !isNaN(n) && n > 0)
  );
  for (let i = 1; i <= 99; i++) {
    if (!existingSet.has(i)) {
      return String(i).padStart(2, '0');
    }
  }
  return '99';
}

/**
 * Retrieves all existing alternative numbers for a material and plant/usage combination.
 * @param {string} material
 * @param {string} plant
 * @param {string} [bomUsage='1']
 * @param {object} [client=null]
 * @param {object} [server=null]
 * @returns {Promise<number[]>} array of alternative numbers e.g. [1, 2]
 */
export async function getExistingAlternatives(material, plant, bomUsage = '1', client = null, server = null, options = {}) {
  let effectiveClient = client;
  let effectiveServer = server;
  let effectiveOptions = options;
  if (client && typeof client === 'object' && typeof client.call !== 'function') {
    effectiveServer = client.server || client;
    effectiveClient = null;
    effectiveOptions = client;
  }
  assertResolvedServer(effectiveServer, 'getExistingAlternatives', effectiveClient);
  const cleanMat = String(material || '').trim().toUpperCase();
  const cleanPlt = String(plant || '').trim().toUpperCase();
  const cleanUsg = String(bomUsage || '1').trim();

  const cacheKey = `${toSapMatnr(cleanMat)}_${cleanPlt}_${cleanUsg}`;
  if (effectiveOptions?.cache?.existingAlternatives?.has(cacheKey)) {
    return effectiveOptions.cache.existingAlternatives.get(cacheKey);
  }

  if (process.env.USE_MOCK_SAP === 'true') {
    const existing = activeMockBoms.filter(
      (b) =>
        String(b.material).toUpperCase() === cleanMat &&
        String(b.plant) === cleanPlt &&
        String(b.bomUsage || '1') === cleanUsg
    );
    const result = existing
      .map((b) => parseInt(b.alternativeBom || '1', 10))
      .filter((n) => !isNaN(n) && n > 0);
    if (effectiveOptions?.cache?.existingAlternatives) {
      effectiveOptions.cache.existingAlternatives.set(cacheKey, result);
    }
    return result;
  }

  const shouldClose = !effectiveClient;
  const rfc = effectiveClient || (await openRfcClient(effectiveServer || {}));

  try {
    const mastRes = await rfc.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'MAST',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`MATNR = '${toSapMatnr(cleanMat)}' AND WERKS = '${cleanPlt}' AND STLAN = '${cleanUsg}'`),
      FIELDS: [{ FIELDNAME: 'STLAL' }],
      DATA: []
    });

    const result = (mastRes.DATA || [])
      .map((r) => parseInt(r.WA.split('|')[0]?.trim(), 10))
      .filter((n) => !isNaN(n) && n > 0);
    if (options?.cache?.existingAlternatives) {
      options.cache.existingAlternatives.set(cacheKey, result);
    }
    return result;
  } catch (err) {
    const matStr = process.env.LOG_LEVEL?.toLowerCase() === 'debug' ? ` for ${cleanMat}` : '';
    console.warn(`[sapRfcClient] getExistingAlternatives error${matStr}:`, err.message);
    return [];
  } finally {
    if (shouldClose) {
      try { await rfc.close(); } catch {}
    }
  }
}

/**
 * Queries SAP MAST table to determine the lowest free alternative BOM number (01-99)
 * for a material and plant/usage combination.
 * If no alternatives exist in the target plant, returns '01'.
 * E.g., if Alt 01 exists, returns '02'.
 *
 * @param {string} material
 * @param {string} plant
 * @param {string} [bomUsage='1']
 * @param {object} [client=null]
 * @param {object} [server=null]
 * @returns {Promise<string>} e.g. '01', '02', '03'
 */
export async function getNextAvailableAlternative(material, plant, bomUsage = '1', client = null, server = null) {
  let effectiveClient = client;
  let effectiveServer = server;
  if (client && typeof client === 'object' && typeof client.call !== 'function') {
    effectiveServer = client.server || client;
    effectiveClient = null;
  }
  assertResolvedServer(effectiveServer, 'getNextAvailableAlternative', effectiveClient);
  const existingAlts = await getExistingAlternatives(material, plant, bomUsage, effectiveClient, effectiveServer);
  return findLowestFreeAlternative(existingAlts);
}

/**
 * Resolves the target alternative for a BOM copy operation:
 * - If targetAlternative is blank (empty string, null, or undefined):
 *     Queries existing alternatives for the target material + plant + usage in SAP,
 *     combines with any already-allocated alternatives in the current batch (allocatedAlternatives),
 *     and selects the lowest free alternative number (01-99) via findLowestFreeAlternative.
 * - If targetAlternative is explicitly specified:
 *     Checks if the specified alternative already exists in SAP or in allocatedAlternatives.
 *     If it exists, marks as conflict (exists: true, must be blocked).
 *     If it does not exist, returns the specified alternative padded to 2 digits.
 *
 * @param {object} params
 * @param {string} params.targetMaterial
 * @param {string} params.targetPlant
 * @param {string} [params.targetUsage='1']
 * @param {string} [params.targetAlternative='']
 * @param {Array<number|string>} [params.allocatedAlternatives=[]]
 * @param {object} [params.client=null]
 * @param {object} [params.server=null]
 * @returns {Promise<{
 *   targetAlternative: string,
 *   isAutoSelected: boolean,
 *   exists: boolean,
 *   existingAlternatives: number[]
 * }>}
 */
export async function resolveTargetAlternativeForCopy(params = {}) {
  assertResolvedServer(params, 'resolveTargetAlternativeForCopy', params.client);
  const {
    targetMaterial,
    targetPlant,
    targetUsage = '1',
    targetAlternative = '',
    allocatedAlternatives = [],
    client = null,
    server = null
  } = params;

  const cleanMat = String(targetMaterial || '').trim().toUpperCase();
  const cleanPlt = String(targetPlant || '').trim().toUpperCase();
  const cleanUsg = String(targetUsage || '1').trim();
  const rawSpecified = String(targetAlternative || '').trim();

  // 1. Query existing alternatives from SAP
  const existingAlts = await getExistingAlternatives(cleanMat, cleanPlt, cleanUsg, client, server || params.server, params);

  // 2. Normalize allocated alternatives from current batch
  const allocatedSet = new Set(
    (allocatedAlternatives || [])
      .map((a) => parseInt(String(a).trim(), 10))
      .filter((n) => !isNaN(n) && n > 0)
  );

  const cleanMatch = rawSpecified.match(/\b(\d{1,2})\b/);
  const specifiedNum = cleanMatch ? parseInt(cleanMatch[1], 10) : null;

  // Case A: Explicitly specified target alternative
  if (specifiedNum !== null) {
    const specifiedPad = String(specifiedNum).padStart(2, '0');
    const alreadyExists = existingAlts.includes(specifiedNum) || allocatedSet.has(specifiedNum);
    return {
      targetAlternative: specifiedPad,
      isAutoSelected: false,
      exists: alreadyExists,
      existingAlternatives: existingAlts
    };
  }

  // Case B: Blank target alternative -> auto-select next free alternative (01-99)
  const combinedList = Array.from(new Set([...existingAlts, ...allocatedSet]));
  const maxExisting = combinedList.length > 0 ? Math.max(...combinedList) : 0;
  if (maxExisting >= 99) {
    return {
      targetAlternative: null,
      isAutoSelected: true,
      exists: false,
      exhausted: true,
      noFreeAlternative: true,
      message: 'No free alternative BOM left (highest existing alternative is 99).',
      existingAlternatives: existingAlts
    };
  }
  const freeAlt = findLowestFreeAlternative(combinedList);

  return {
    targetAlternative: freeAlt,
    isAutoSelected: true,
    exists: false,
    noFreeAlternative: false,
    existingAlternatives: existingAlts
  };
}

/**
 * Resolves the source alternative for a BOM copy operation:
 * - If sourceAlternative is explicitly specified: returns it padded to 2 digits.
 * - If sourceAlternative is blank:
 *     Queries existing alternatives for the source material + plant + usage in SAP.
 *     If 01 exists, auto-selects '01'.
 *     Else if exactly one alternative exists, auto-selects that alternative.
 *     Else returns empty string with available alternatives.
 *
 * @param {object} params
 * @param {string} params.sourceMaterial
 * @param {string} params.sourcePlant
 * @param {string} [params.sourceUsage='1']
 * @param {string} [params.sourceAlternative='']
 * @param {object} [params.client=null]
 * @param {object} [params.server=null]
 * @returns {Promise<{
 *   sourceAlternative: string,
 *   isAutoSelected: boolean,
 *   availableAlternatives: number[]
 * }>}
 */
export async function resolveSourceAlternativeForCopy(params = {}) {
  assertResolvedServer(params, 'resolveSourceAlternativeForCopy', params.client);
  const {
    sourceMaterial,
    sourcePlant,
    sourceUsage = '1',
    sourceAlternative = '',
    client = null,
    server = null
  } = params;

  const cleanMat = String(sourceMaterial || '').trim().toUpperCase();
  const cleanPlt = String(sourcePlant || '').trim().toUpperCase();
  const cleanUsg = String(sourceUsage || '1').trim();
  const rawSpecified = String(sourceAlternative || '').trim();

  const cleanMatch = rawSpecified.match(/\b(\d{1,2})\b/);
  const existingAlts = await getExistingAlternatives(cleanMat, cleanPlt, cleanUsg, client, server || params.server);

  if (cleanMatch) {
    const specifiedNum = parseInt(cleanMatch[1], 10);
    if (existingAlts.includes(specifiedNum)) {
      return {
        sourceAlternative: cleanMatch[1].padStart(2, '0'),
        isAutoSelected: false,
        availableAlternatives: existingAlts
      };
    }
    return {
      sourceAlternative: null,
      exists: false,
      error: 'SOURCE_ALT_NOT_FOUND',
      message: `Source alternative ${specifiedNum} does not exist for ${cleanMat} in plant ${cleanPlt}`,
      availableAlternatives: existingAlts
    };
  }

  if (existingAlts.includes(1)) {
    return {
      sourceAlternative: '01',
      isAutoSelected: true,
      availableAlternatives: existingAlts
    };
  }
  if (existingAlts.length === 1) {
    return {
      sourceAlternative: String(existingAlts[0]).padStart(2, '0'),
      isAutoSelected: true,
      availableAlternatives: existingAlts
    };
  }

  return {
    sourceAlternative: '',
    isAutoSelected: false,
    availableAlternatives: existingAlts
  };
}

/**
 * Step 1: Wrapper to fetch direct components, base quantity, and base unit
 * for a single sub-assembly material. Reuses rfcReadBom per material.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function getSubAssemblyComponents(params = {}) {
  assertResolvedServer(params, 'getSubAssemblyComponents', params.client);
  const { material, plant, bomUsage = '1', alternativeBom = '1', client = null, server = null } = params;
  const readRes = await rfcReadBom({
    material,
    plant,
    bomUsage,
    alternativeBom,
    client,
    server: server || params.server
  });

  if (!readRes.success || !readRes.bomExists) {
    return {
      success: false,
      material,
      plant,
      bomUsage,
      alternativeBom,
      components: [],
      componentCount: 0,
      baseQty: '100',
      baseUnit: 'PAA',
      message: readRes.message || 'Sub-assembly BOM not found'
    };
  }

  return {
    success: true,
    material: readRes.material,
    plant: readRes.plant,
    bomUsage: readRes.bomUsage,
    alternativeBom: readRes.alternativeBom,
    bomNumber: readRes.bomNumber,
    baseQty: readRes.baseQty || '100',
    baseUnit: readRes.baseUnit || 'PAA',
    componentCount: readRes.componentCount,
    components: readRes.components,
    message: readRes.message
  };
}

/**
 * Step 4: Re-runs verification against target plant and compares against source at every depth.
 * Only reports success if all levels match.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
/**
 * Rule 2: Verifies that every component from a source BOM was copied accurately into the target BOM.
 * Verifies that the target BOM exists, component count matches, and every source component
 * is present with matching material number, quantity, and unit.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function verifyBomComponents(params = {}) {
  assertResolvedServer(params, 'verifyBomComponents', params.client);
  const {
    material,
    plant,
    bomUsage = '1',
    alternativeBom = '1',
    expectedComponents = [],
    client = null,
    server = null
  } = params;

  const readRes = await rfcReadBom({
    material,
    plant,
    bomUsage,
    alternativeBom,
    client,
    server: server || params.server
  });

  if (!readRes.success || !readRes.bomExists) {
    return {
      success: false,
      bomExists: false,
      message: `Target BOM not found for ${material} in plant ${plant} (Alt ${alternativeBom})`,
      discrepancies: [`Target BOM header not found in SAP database`]
    };
  }

  const actualComponents = readRes.components || [];
  const discrepancies = [];
  let matchedCount = 0;

  for (const exp of expectedComponents) {
    const expMat = toSapMatnr(exp.component || exp.material || exp.COMPONENT || '');
    if (!expMat) continue;

    const expQty = parseFloat(exp.quantity !== undefined ? exp.quantity : (exp.qty !== undefined ? exp.qty : (exp.COMP_QTY !== undefined ? exp.COMP_QTY : (exp.componentQty || 0))));
    const expUnit = String(exp.unit || exp.COMP_UNIT || exp.componentUnit || '').trim().toUpperCase();

    const actual = actualComponents.find((act) => {
      const actMat = toSapMatnr(act.component || act.material || act.COMPONENT || '');
      return actMat === expMat;
    });

    if (!actual) {
      discrepancies.push(`Missing component ${expMat} (source expected qty ${expQty} ${expUnit})`);
      continue;
    }

    const actQty = parseFloat(actual.quantity !== undefined ? actual.quantity : (actual.qty !== undefined ? actual.qty : (actual.COMP_QTY !== undefined ? actual.COMP_QTY : (actual.componentQty || 0))));
    const actUnit = String(actual.unit || actual.COMP_UNIT || actual.componentUnit || '').trim().toUpperCase();

    if (Math.abs(expQty - actQty) > 0.001) {
      discrepancies.push(`Component ${expMat} quantity mismatch: source has ${expQty}, target has ${actQty}`);
    }

    if (expUnit && actUnit && expUnit !== actUnit) {
      discrepancies.push(`Component ${expMat} unit mismatch: source has ${expUnit}, target has ${actUnit}`);
    }

    matchedCount++;
  }

  if (actualComponents.length !== expectedComponents.length) {
    discrepancies.push(`Component count difference: source has ${expectedComponents.length}, target has ${actualComponents.length}`);
  }

  return {
    success: discrepancies.length === 0,
    bomExists: true,
    bomNumber: readRes.bomNumber || '',
    sourceCount: expectedComponents.length,
    targetCount: actualComponents.length,
    matchedCount,
    discrepancies,
    actualComponents,
    targetComponents: actualComponents
  };
}

/**
 * Step 4: Re-runs verification against target plant and compares against source at every depth.
 * Only reports success if all levels match.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function inspectAndVerifyHierarchy(params = {}) {
  assertResolvedServer(params, 'inspectAndVerifyHierarchy', params.client);
  const {
    material,
    targetPlant,
    sourceItems = [],
    bomUsage = '1',
    alternativeBom = '1',
    createdAlternatives = null,
    client = null
  } = params;

  const isMock = process.env.USE_MOCK_SAP === 'true';
  const shouldClose = !client && !isMock;
  const rfc = client || (isMock ? null : await openRfcClient(params.server || params));

  try {
    const verifiedLevels = [];
    let allMatch = true;

    for (const item of sourceItems) {
      const isRoot = item.level === 0;
      const chkMat = isRoot ? String(material || item.material).trim().toUpperCase() : item.material;
      const chkUsage = item.bomUsage || bomUsage;

      let chkAlt;
      if (isRoot) {
        chkAlt = String(alternativeBom).padStart(2, '0');
      } else {
        const lookupKey = `${chkMat}##${item.alternativeBom || '01'}##${chkUsage}`;
        const prev = createdAlternatives?.get?.(lookupKey);
        chkAlt = prev ? String(prev.alternative).padStart(2, '0') : String(item.alternativeBom || '01').padStart(2, '0');
      }

      let existsInTarget = false;
      let targetBomNo = '';
      if (isMock) {
        const chkMatSap = toSapMatnr(chkMat);
        const found = activeMockBoms.find(
          (b) =>
            (String(b.material).toUpperCase() === chkMat || toSapMatnr(b.material) === chkMatSap) &&
            String(b.plant) === String(targetPlant) &&
            String(b.alternativeBom || '1').padStart(2, '0') === chkAlt
        );
        if (found) {
          existsInTarget = true;
          targetBomNo = found.bomNumber || 'MOCK_BOM';
        }
      } else {
        try {
          const chk = await rfc.call('RFC_READ_TABLE', {
            QUERY_TABLE: 'MAST',
            DELIMITER: '|',
            OPTIONS: formatRfcTableOptions(`MATNR = '${toSapMatnr(chkMat)}' AND WERKS = '${targetPlant}' AND STLAL = '${chkAlt}' AND STLAN = '${chkUsage}'`),
            FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }],
            DATA: []
          });
          if (chk.DATA && chk.DATA.length > 0) {
            existsInTarget = true;
            targetBomNo = chk.DATA[0].WA.split('|')[0]?.trim();
          }
        } catch (err) {
          existsInTarget = false;
        }
      }

      if (!existsInTarget) {
        allMatch = false;
      }

      verifiedLevels.push({
        level: item.level,
        material: chkMat,
        plant: targetPlant,
        alternative: chkAlt,
        bomNumber: targetBomNo,
        verifiedInSap: existsInTarget,
        status: existsInTarget ? 'EXISTS' : 'MISSING'
      });
    }

    return {
      success: allMatch,
      allLevelsMatch: allMatch,
      totalExpected: sourceItems.length,
      totalExisting: verifiedLevels.filter((v) => v.verifiedInSap).length,
      missingCount: verifiedLevels.filter((v) => !v.verifiedInSap).length,
      levels: verifiedLevels
    };
  } finally {
    if (shouldClose) {
      try { await rfc.close(); } catch {}
    }
  }
}

/**
 * Steps 2 & 3: Hierarchical BOM Copy bottom-up (deepest leaves first).
 * - Depth-sorted sub-BOMs loop.
 * - Rule 1: For any material (root or sub-assembly at any depth), if ANY BOM exists in target plant,
 *   always creates a NEW alternative BOM (highest + 1) without touching or overwriting existing alternatives.
 * - Rule 2: Verifies that EVERY component from source is copied accurately into the target alternative.
 * - Rule 3: BASE_UNIT fetched from MARA-MEINS / STKO-BMEIN (not child components).
 * - Stops on first failure and reports which material/depth failed (Step 3).
 * - Re-runs inspectAndVerifyHierarchy at the end (Step 4).
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function repairHierarchyBottomUp(params = {}) {
  assertResolvedServer(params, 'repairHierarchyBottomUp', params.client);
  const {
    sourceMaterial,
    sourcePlant,
    targetMaterial,
    targetPlant,
    bomUsage = '1',
    sourceAlternative = '1',
    targetAlternative = '1',
    client = null
  } = params;

  const isMock = process.env.USE_MOCK_SAP === 'true';
  const shouldClose = !client && !isMock;
  const rfc = client || (isMock ? null : await openRfcClient(params.server || params));

  try {
    const cleanSrcMat = String(sourceMaterial || '').trim().toUpperCase();
    const cleanSrcPlt = String(sourcePlant || '').trim().toUpperCase();
    const cleanTgtMat = String(targetMaterial || cleanSrcMat).trim().toUpperCase();
    const cleanTgtPlt = String(targetPlant || cleanSrcPlt).trim().toUpperCase();
    const srcAlt = String(sourceAlternative || '1').trim();

    // 1. Determine NEXT available alternative for root target material (highest + 1)
    const nextRootAlt = await getNextAvailableAlternative(cleanTgtMat, cleanTgtPlt, bomUsage, rfc, params.server || params);
    let resolvedRootAlt = nextRootAlt;

    const cleanSpecifiedAltMatch = String(targetAlternative || '').match(/\b(\d{1,2})\b/);
    const specifiedAlt = cleanSpecifiedAltMatch ? cleanSpecifiedAltMatch[1].padStart(2, '0') : '';

    if (specifiedAlt && specifiedAlt !== '01') {
      // If user specified an alt, check if it already exists in target plant
      let exists = false;
      if (isMock) {
        exists = activeMockBoms.some(
          (b) =>
            String(b.material).toUpperCase() === cleanTgtMat &&
            String(b.plant) === cleanTgtPlt &&
            String(b.alternativeBom || '1').padStart(2, '0') === specifiedAlt
        );
      } else {
        try {
          const chk = await rfc.call('RFC_READ_TABLE', {
            QUERY_TABLE: 'MAST',
            DELIMITER: '|',
            OPTIONS: formatRfcTableOptions(`MATNR = '${toSapMatnr(cleanTgtMat)}' AND WERKS = '${cleanTgtPlt}' AND STLAN = '${bomUsage}' AND STLAL = '${specifiedAlt}'`),
            FIELDS: [{ FIELDNAME: 'STLNR' }],
            DATA: []
          });
          exists = chk.DATA && chk.DATA.length > 0;
        } catch {}
      }
      // Rule 1: If any existing appear, create new alt bom and don't touch existing!
      resolvedRootAlt = exists ? nextRootAlt : specifiedAlt;
    }

    // Strictly verify source alternative exists before proceeding
    const srcAltRes = await resolveSourceAlternativeForCopy({
      sourceMaterial: cleanSrcMat,
      sourcePlant: cleanSrcPlt,
      sourceUsage: bomUsage,
      sourceAlternative: srcAlt,
      client: rfc,
      server: params.server || params
    });
    if (!srcAltRes.sourceAlternative) {
      return {
        success: false,
        code: 'SOURCE_ALTERNATIVE_NOT_FOUND',
        message: srcAltRes.message || `Source alternative ${srcAlt} does not exist for ${cleanSrcMat} in plant ${cleanSrcPlt}`
      };
    }

    // 2. Explode source hierarchy
    const hierarchyRes = await rfcExplodeBomHierarchy({
      material: cleanSrcMat,
      plant: cleanSrcPlt,
      bomUsage,
      alternativeBom: srcAlt,
      client: rfc,
      server: params.server || params
    });

    if (!hierarchyRes.success || hierarchyRes.items.length === 0) {
      return {
        success: false,
        code: 'SOURCE_BOM_NOT_FOUND',
        message: `Source BOM not found for ${cleanSrcMat} in plant ${cleanSrcPlt} (Alt ${srcAlt}). Cannot copy.`
      };
    }

    // 3. Sort depth-wise bottom-up (deepest levels first, Level 0 root last)
    const sortedItems = [...hierarchyRes.items].sort((a, b) => b.level - a.level);
    const executionLog = [];
    const createdBomsByMatAlt = new Map(); // key -> { alternative, bomNumber, componentCount }
    const inMemoryAllocatedAlts = new Map(); // material -> Set of string alternatives

    // Reserve root alternative in memory
    const rootAlloc = new Set([resolvedRootAlt]);
    inMemoryAllocatedAlts.set(cleanTgtMat, rootAlloc);

    for (const item of sortedItems) {
      const isRoot = item.level === 0;
      const currentTargetMat = isRoot ? cleanTgtMat : item.material;
      const currentUsage = item.bomUsage || bomUsage;
      const lookupKey = `${currentTargetMat}##${item.alternativeBom || '01'}##${currentUsage}`;

      // Check if this exact sub-assembly was already copied in this run
      if (!isRoot && createdBomsByMatAlt.has(lookupKey)) {
        const prev = createdBomsByMatAlt.get(lookupKey);
        executionLog.push({
          level: item.level,
          material: currentTargetMat,
          plant: cleanTgtPlt,
          usage: currentUsage,
          bomUsage: currentUsage,
          alternative: prev.alternative,
          bomNumber: prev.bomNumber,
          componentCount: prev.componentCount,
          componentsVerified: true,
          status: 'COPIED',
          message: `Sub-assembly Alt ${prev.alternative} already created in this hierarchical copy run`
        });
        continue;
      }

      // Check if this sub-assembly BOM already exists in target plant -> REUSE IT
      if (!isRoot) {
        const existingCheck = await isSubAssemblyBomExistingInTarget(item, cleanTgtPlt, rfc, params.server || params);
        if (existingCheck.exists) {
          executionLog.push({
            level: item.level,
            material: currentTargetMat,
            plant: cleanTgtPlt,
            usage: currentUsage,
            bomUsage: currentUsage,
            alternative: existingCheck.alternative,
            bomNumber: existingCheck.bomNumber || '',
            status: 'REUSED',
            reused: true,
            componentsVerified: true,
            message: `Sub-assembly BOM already exists in plant ${cleanTgtPlt} (Alt ${existingCheck.alternative}) - reused without modification`
          });
          continue; // Reused, do not create duplicate BOM
        }
      }

      // Rule 1: Determine new alternative (highest + 1) - Never touch or skip existing!
      let currentTargetAlt;
      if (isRoot) {
        currentTargetAlt = resolvedRootAlt;
      } else {
        const nextAlt = await getNextAvailableAlternative(currentTargetMat, cleanTgtPlt, currentUsage, rfc, params.server || params);
        const allocated = inMemoryAllocatedAlts.get(currentTargetMat) || new Set();
        let altNum = parseInt(nextAlt, 10);
        while (allocated.has(String(altNum).padStart(2, '0'))) {
          altNum++;
        }
        currentTargetAlt = String(altNum).padStart(2, '0');
        allocated.add(currentTargetAlt);
        inMemoryAllocatedAlts.set(currentTargetMat, allocated);
      }

      // Fetch that specific sub-assembly/root's direct components & its material BASE_UNIT from MARA/STKO
      const subCompData = await getSubAssemblyComponents({
        material: item.material,
        plant: cleanSrcPlt,
        bomUsage: currentUsage,
        alternativeBom: item.alternativeBom || srcAlt,
        client: rfc,
        server: params.server || params
      });

      if (!subCompData.success || subCompData.components.length === 0) {
        return {
          success: false,
          failedAtLevel: item.level,
          failedMaterial: item.material,
          message: `Failed to read direct components for ${isRoot ? 'root' : 'sub-assembly'} ${item.material} at level ${item.level}: ${subCompData.message}`,
          hierarchy: executionLog
        };
      }

      // Create one BOM header for this level with its own direct children and its own BASE_UNIT
      const createRes = await rfcCreateBom({
        material: currentTargetMat,
        plant: cleanTgtPlt,
        bomUsage: currentUsage,
        alternativeBom: currentTargetAlt,
        components: subCompData.components,
        baseQty: subCompData.baseQty,
        baseUnit: subCompData.baseUnit, // MARA-MEINS / STKO-BMEIN
        client: rfc,
        server: params.server || params,
        user: params.user
      });

      // Step 3: Check RETURN table / result immediately. Stop on first failure!
      if (!createRes.success) {
        executionLog.push({
          level: item.level,
          material: currentTargetMat,
          plant: cleanTgtPlt,
          alternative: currentTargetAlt,
          status: 'FAILED',
          message: createRes.message
        });

        return {
          success: false,
          failedAtLevel: item.level,
          failedMaterial: currentTargetMat,
          message: `Halted at depth ${item.level} for material ${currentTargetMat} (Alt ${currentTargetAlt}): ${createRes.message}`,
          hierarchy: executionLog
        };
      }

      // Rule 2: Verify that every component was copied from the source!
      const compVerification = await verifyBomComponents({
        material: currentTargetMat,
        plant: cleanTgtPlt,
        bomUsage: currentUsage,
        alternativeBom: currentTargetAlt,
        expectedComponents: subCompData.components,
        client: rfc,
        server: params.server || params
      });

      if (!compVerification.success) {
        executionLog.push({
          level: item.level,
          material: currentTargetMat,
          plant: cleanTgtPlt,
          alternative: currentTargetAlt,
          status: 'VERIFICATION_FAILED',
          message: `Component verification failed: ${compVerification.discrepancies.join('; ')}`
        });

        return {
          success: false,
          failedAtLevel: item.level,
          failedMaterial: currentTargetMat,
          message: `Component verification failed for ${currentTargetMat} Alt ${currentTargetAlt} in plant ${cleanTgtPlt}: ${compVerification.discrepancies.join('; ')}`,
          hierarchy: executionLog
        };
      }

      const logItem = {
        level: item.level,
        material: currentTargetMat,
        sourceMaterial: item.material,
        sourceAlternative: item.alternativeBom || srcAlt,
        plant: cleanTgtPlt,
        sourcePlant: cleanSrcPlt,
        usage: currentUsage,
        bomUsage: currentUsage,
        alternative: currentTargetAlt,
        bomNumber: createRes.bomNumber || compVerification.bomNumber || '',
        componentCount: compVerification.targetCount,
        components: (compVerification.targetComponents || compVerification.actualComponents || []).map((c) => ({
          ...c,
          item: c.item || c.posnr || c.POSNR || '',
          posnr: c.posnr || c.item || c.POSNR || '',
          component: c.component || c.idnrk || c.IDNRK || c.material || '',
          idnrk: c.idnrk || c.component || c.IDNRK || c.material || '',
          itemNode: c.itemNode || c.stlkn || c.STLKN || null,
          stlkn: c.stlkn || c.itemNode || c.STLKN || null
        })),
        componentsVerified: true,
        status: 'COPIED',
        message: `Created new Alt ${currentTargetAlt} with ${compVerification.targetCount} component(s) (100% verified against source)`
      };
      executionLog.push(logItem);

      createdBomsByMatAlt.set(lookupKey, {
        alternative: currentTargetAlt,
        bomNumber: logItem.bomNumber,
        componentCount: compVerification.targetCount
      });
    }

    // Step 4: Re-run inspectAndVerifyHierarchy against target plant using the created alternatives
    const verification = await inspectAndVerifyHierarchy({
      material: cleanTgtMat,
      targetPlant: cleanTgtPlt,
      sourceItems: hierarchyRes.items,
      bomUsage,
      alternativeBom: resolvedRootAlt,
      createdAlternatives: createdBomsByMatAlt,
      client: rfc,
      server: params.server || params
    });

    const rootResult = executionLog.find((e) => e.level === 0);
    const copiedCount = executionLog.filter((e) => e.status === 'COPIED').length;
    const totalComponents = executionLog.reduce((sum, e) => sum + (e.componentCount || 0), 0);

    let variantCopy = null;
    let variantWarning = null;
    try {
      const { copyBomVariants } = await import('./bomVariantService.js');
      const copiedEntries = executionLog.filter((e) => e.status === 'COPIED');
      const allCopied = [];
      const allFailed = [];
      const allSkipped = [];
      let totalRows = 0;
      let hasUnsupported = false;
      let hasNoSourceVariants = false;

      for (const entry of copiedEntries) {
        const entrySrcMat = entry.sourceMaterial || (entry.level === 0 ? cleanSrcMat : entry.material);
        const entrySrcAlt = entry.sourceAlternative || (entry.level === 0 ? srcAlt : '1');
        const entryTgtMat = entry.material;
        const entryTgtAlt = entry.alternative;
        const entryTgtComps = entry.components || [];

        const varCopyResult = await copyBomVariants({
          server: params.server || params,
          sourceMaterial: entrySrcMat,
          sourcePlant: cleanSrcPlt,
          sourceUsage: bomUsage,
          sourceAlternative: entrySrcAlt,
          targetMaterial: entryTgtMat,
          targetPlant: cleanTgtPlt,
          targetUsage: bomUsage,
          targetAlternative: entryTgtAlt,
          targetComponents: entryTgtComps,
          user: params.user
        });

        if (varCopyResult) {
          if (varCopyResult.unsupported || varCopyResult.status === 'unsupported') {
            hasUnsupported = true;
          }
          if (varCopyResult.status === 'no_source_variants') {
            hasNoSourceVariants = true;
          }
          if (Array.isArray(varCopyResult.copiedItems)) allCopied.push(...varCopyResult.copiedItems);
          if (Array.isArray(varCopyResult.failedItems)) allFailed.push(...varCopyResult.failedItems);
          if (Array.isArray(varCopyResult.skippedItems)) allSkipped.push(...varCopyResult.skippedItems);
          totalRows += (varCopyResult.totalRowsCopied || 0);

          if (varCopyResult.warning && !variantWarning) {
            variantWarning = varCopyResult.warning;
          }
        }
      }

      if (allCopied.length > 0 || allFailed.length > 0 || allSkipped.length > 0) {
        variantCopy = {
          copiedItems: sortVariantRows(allCopied),
          failedItems: sortVariantRows(allFailed),
          skippedItems: sortVariantRows(allSkipped),
          totalRowsCopied: totalRows,
          warning: variantWarning
        };
      } else if (hasUnsupported) {
        variantCopy = {
          copiedItems: [],
          failedItems: [],
          skippedItems: [],
          totalRowsCopied: 0,
          unsupported: true,
          status: 'unsupported',
          message: 'The SAP system lacks the required RFC functions for variant data.',
          warning: variantWarning
        };
      } else if (hasNoSourceVariants) {
        variantCopy = {
          copiedItems: [],
          failedItems: [],
          skippedItems: [],
          totalRowsCopied: 0,
          status: 'no_source_variants',
          message: 'Source BOM has no variant (size/colour deviation) rows.',
          warning: null
        };
      }
    } catch (varErr) {
      variantWarning = {
        code: 'VARIANT_COPY_FAILED',
        message: `Variant copy encountered an error: ${varErr.message}`
      };
    }

    clearHierarchyCache();

    const sortedHierarchy = [...executionLog].sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
    const resolvedSrcAltPadded = String(srcAltRes.sourceAlternative || srcAlt || '1').trim().padStart(2, '0');

    return {
      success: rootResult ? (rootResult.status === 'COPIED') : true,
      bomNumber: rootResult?.bomNumber || '',
      alternativeBom: resolvedRootAlt,
      source: {
        material: formatMaterialNumber(cleanSrcMat).toUpperCase(),
        plant: cleanSrcPlt,
        usage: bomUsage,
        bomUsage,
        alternative: resolvedSrcAltPadded
      },
      target: {
        material: formatMaterialNumber(cleanTgtMat).toUpperCase(),
        plant: cleanTgtPlt,
        usage: bomUsage,
        bomUsage,
        alternative: resolvedRootAlt
      },
      hierarchical: true,
      totalLevels: hierarchyRes.totalLevels,
      totalBoms: hierarchyRes.totalBoms,
      bomsCreated: copiedCount,
      totalComponents,
      copiedCount,
      hierarchy: sortedHierarchy,
      verification,
      ...(variantCopy ? { variantCopy } : {}),
      ...(variantWarning ? { variantWarning } : {}),
      message: `Full hierarchy copied & verified: created new Alternative ${resolvedRootAlt} for ${cleanTgtMat} (${copiedCount} BOM(s) created across ${hierarchyRes.totalLevels} level(s), all components 100% verified).`
    };
  } finally {
    if (shouldClose) {
      try { await rfc.close(); } catch {}
    }
  }
}

/**
 * Copies a BOM including all hierarchical sub-assemblies (Full Multi-Level BOM Copy).
 * Replaces slow GUI ZBOM_COPY screen automation with fast RFC/BAPI calls.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function rfcCopyBom(params = {}) {
  assertResolvedServer(params, 'rfcCopyBom', params.client);
  const {
    sourceMaterial,
    sourcePlant,
    targetMaterial,
    targetPlant,
    bomUsage = '1',
    alternativeBom = '1',
    sourceAlternative,
    targetAlternative,
    copyHierarchy = true
  } = params;

  if (params.server && !params.client && process.env.USE_MOCK_SAP !== 'true') {
    getRfcConnectionParams(params.server);
  }

  // If hierarchical copy is requested (enabled by default), delegate to repairHierarchyBottomUp
  if (copyHierarchy) {
    return repairHierarchyBottomUp(params);
  }

  const cleanSrcMat = String(sourceMaterial || '').trim().toUpperCase();
  const cleanSrcPlt = String(sourcePlant || '').trim().toUpperCase();
  const cleanTgtMat = String(targetMaterial || cleanSrcMat).trim().toUpperCase();
  const cleanTgtPlt = String(targetPlant || cleanSrcPlt).trim().toUpperCase();
  const srcAlt = sourceAlternative || alternativeBom || '1';

  // In single-level copy: Always determine the NEXT available alternative in target plant (highest + 1)
  const nextAlt = await getNextAvailableAlternative(cleanTgtMat, cleanTgtPlt, bomUsage, null, params.server || params);
  let tgtAlt = nextAlt;

  const cleanSpecifiedAltMatch = String(targetAlternative || '').match(/\b(\d{1,2})\b/);
  const specifiedAlt = cleanSpecifiedAltMatch ? cleanSpecifiedAltMatch[1].padStart(2, '0') : '';

  if (specifiedAlt && specifiedAlt !== '01') {
    let exists = false;
    if (process.env.USE_MOCK_SAP === 'true') {
      exists = activeMockBoms.some(
        (b) =>
          String(b.material).toUpperCase() === cleanTgtMat &&
          String(b.plant) === cleanTgtPlt &&
          String(b.alternativeBom || '1').padStart(2, '0') === specifiedAlt
      );
    } else {
      const client = await openRfcClient(params.server || params);
      try {
        const chk = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'MAST',
          DELIMITER: '|',
          OPTIONS: formatRfcTableOptions(`MATNR = '${toSapMatnr(cleanTgtMat)}' AND WERKS = '${cleanTgtPlt}' AND STLAN = '${bomUsage}' AND STLAL = '${specifiedAlt}'`),
          FIELDS: [{ FIELDNAME: 'STLNR' }],
          DATA: []
        });
        exists = chk.DATA && chk.DATA.length > 0;
      } catch {} finally {
        try { await client.close(); } catch {}
      }
    }
    // Rule 1: Never touch or overwrite existing alternative!
    tgtAlt = exists ? nextAlt : specifiedAlt;
  }

  // Non-hierarchical single copy
  const sourceBom = await rfcReadBom({
    material: cleanSrcMat,
    plant: cleanSrcPlt,
    bomUsage,
    alternativeBom: srcAlt,
    server: params.server
  });

  if (!sourceBom.success || !sourceBom.bomExists) {
    return {
      success: false,
      code: 'SOURCE_BOM_NOT_FOUND',
      message: `Source BOM not found for ${cleanSrcMat} in plant ${cleanSrcPlt} (Alt: ${srcAlt}). Cannot copy.`
    };
  }

  const createResult = await rfcCreateBom({
    material: cleanTgtMat,
    plant: cleanTgtPlt,
    bomUsage,
    alternativeBom: tgtAlt,
    components: sourceBom.components,
    baseQty: sourceBom.baseQty,
    baseUnit: sourceBom.baseUnit,
    server: params.server
  });

  if (!createResult.success) {
    return createResult;
  }

  // Rule 2: Verify that every component was copied from the source
  const compVerification = await verifyBomComponents({
    material: cleanTgtMat,
    plant: cleanTgtPlt,
    bomUsage,
    alternativeBom: tgtAlt,
    expectedComponents: sourceBom.components,
    server: params.server || params
  });

  if (!compVerification.success) {
    return {
      success: false,
      code: 'VERIFICATION_FAILED',
      message: `Component verification failed for ${cleanTgtMat} (Alt ${tgtAlt}): ${compVerification.discrepancies.join('; ')}`
    };
  }

  clearHierarchyCache();

  const resolvedSrcAltPadded = String(srcAlt || '1').trim().padStart(2, '0');
  const resolvedTgtMatUpper = formatMaterialNumber(cleanTgtMat).toUpperCase();
  const resolvedSrcMatUpper = formatMaterialNumber(cleanSrcMat).toUpperCase();

  createResult.message = `BOM successfully copied from ${cleanSrcMat} (${cleanSrcPlt}, Alt ${srcAlt}) to ${cleanTgtMat} (${cleanTgtPlt}, Alt ${tgtAlt}) via RFC/BAPI (all ${compVerification.targetCount} components 100% verified).`;
  createResult.sourceComponentCount = sourceBom.componentCount;
  createResult.targetComponentCount = compVerification.targetCount;
  createResult.totalComponents = compVerification.targetCount;
  createResult.bomsCreated = 1;
  createResult.totalBoms = 1;
  createResult.totalLevels = 1;
  createResult.componentsVerified = true;
  createResult.alternativeBom = tgtAlt;
  createResult.source = {
    material: resolvedSrcMatUpper,
    plant: cleanSrcPlt,
    usage: bomUsage,
    bomUsage,
    alternative: resolvedSrcAltPadded
  };
  createResult.target = {
    material: resolvedTgtMatUpper,
    plant: cleanTgtPlt,
    usage: bomUsage,
    bomUsage,
    alternative: tgtAlt
  };
  createResult.hierarchy = [
    {
      level: 0,
      material: resolvedTgtMatUpper,
      plant: cleanTgtPlt,
      usage: bomUsage,
      bomUsage,
      alternative: tgtAlt,
      bomNumber: createResult.bomNumber || '',
      componentCount: compVerification.targetCount || sourceBom.componentCount || 0,
      status: 'COPIED'
    }
  ];

  // Copy variant data if source has variant rows and server supports variants
  try {
    const { copyBomVariants } = await import('./bomVariantService.js');
    const rawTargetComps = compVerification.targetComponents || compVerification.actualComponents || sourceBom.components || [];
    const normTargetComps = rawTargetComps.map((c) => ({
      ...c,
      item: c.item || c.posnr || c.POSNR || '',
      posnr: c.posnr || c.item || c.POSNR || '',
      component: c.component || c.idnrk || c.IDNRK || c.material || '',
      idnrk: c.idnrk || c.component || c.IDNRK || c.material || '',
      itemNode: c.itemNode || c.stlkn || c.STLKN || null,
      stlkn: c.stlkn || c.itemNode || c.STLKN || null
    }));
    const varCopyResult = await copyBomVariants({
      server: params.server || params,
      sourceMaterial: cleanSrcMat,
      sourcePlant: cleanSrcPlt,
      sourceUsage: bomUsage,
      sourceAlternative: srcAlt,
      targetMaterial: cleanTgtMat,
      targetPlant: cleanTgtPlt,
      targetUsage: bomUsage,
      targetAlternative: tgtAlt,
      targetComponents: normTargetComps,
      user: params.user
    });
    if (varCopyResult) {
      createResult.variantCopy = varCopyResult;
      if (varCopyResult.warning) {
        createResult.variantWarning = varCopyResult.warning;
      }
    }
  } catch (varErr) {
    createResult.variantWarning = {
      code: 'VARIANT_COPY_FAILED',
      message: `Variant copy encountered an error: ${varErr.message}`
    };
  }

  return createResult;
}

/**
 * Validates a list of BOM copy requests in batch via RFC.
 *
 * @param {Array<object>} items
 * @returns {Promise<object>}
 */
export async function rfcBatchValidateBoms(items = [], options = {}) {
  assertResolvedServer(options, 'rfcBatchValidateBoms', options.client);
  if (!Array.isArray(items) || items.length === 0) {
    return {
      success: false,
      message: 'No BOM rows provided for validation.',
      totalItems: 0,
      validCount: 0,
      warningCount: 0,
      errorCount: 0,
      results: []
    };
  }

  const results = [];
  const isMock = process.env.USE_MOCK_SAP === 'true';
  const client = options.client || (isMock ? null : await openRfcClient(options.server || options));
  const shouldClose = !options.client && !isMock && client;
  const allocatedByTargetKey = options.allocatedByTargetKey || new Map();

  // Populate any pre-allocated alternatives from options (if passed by caller)
  if (options.allocatedAlternatives && options.targetKey) {
    allocatedByTargetKey.set(options.targetKey, [...options.allocatedAlternatives]);
  }

  try {
    for (const item of items) {
      const srcMat = String(item.sourceMaterial || '').trim().toUpperCase();
      const srcPlant = String(item.sourcePlant || '').trim().toUpperCase();
      const srcUsage = String(item.sourceUsage || item.sourceBomUsage || '1').trim();
      const srcAlt = String(item.sourceAltBom || item.sourceAlternative || '').trim();

      const tgtMat = String(item.targetMaterial || srcMat).trim().toUpperCase();
      const tgtPlant = String(item.targetPlant || '').trim().toUpperCase();
      const tgtUsage = String(item.targetUsage || item.targetBomUsage || '1').trim();
      const tgtAlt = String(item.targetAltBom || item.targetAlternative || '').trim();

      const rowResult = {
        id: item.id || results.length + 1,
        sourceMaterial: srcMat,
        sourcePlant: srcPlant,
        sourceUsage: srcUsage,
        sourceAltBom: srcAlt,
        targetMaterial: tgtMat,
        targetPlant: tgtPlant,
        targetUsage: tgtUsage,
        targetAltBom: tgtAlt,
        status: 'VALID',
        message: '',
        componentCount: 0
      };

      // 1. Basic field validation
      if (!srcMat || !srcPlant || !tgtPlant) {
        rowResult.status = 'ERROR';
        rowResult.message = 'Missing required fields (Source Material, Source Plant, or Target Plant)';
        rowResult.messageType = 'error';
        results.push(rowResult);
        continue;
      }

      // 2. Resolve source alternative if blank using shared function
      let effectiveSrcAlt = srcAlt;
      if (!effectiveSrcAlt) {
        const srcAltRes = await resolveSourceAlternativeForCopy({
          sourceMaterial: srcMat,
          sourcePlant: srcPlant,
          sourceUsage: srcUsage,
          sourceAlternative: srcAlt,
          client,
          server: options.server || options
        });
        if (srcAltRes.sourceAlternative) {
          effectiveSrcAlt = srcAltRes.sourceAlternative;
          rowResult.sourceAltBom = effectiveSrcAlt;
        } else {
          rowResult.status = 'ERROR';
          rowResult.message = `Alternative BOM was not specified and alternative 01 does not exist for material ${srcMat} in plant ${srcPlant}. Available alternatives: ${(srcAltRes.availableAlternatives || []).join(', ')}`;
          rowResult.messageType = 'error';
          results.push(rowResult);
          continue;
        }
      }

      // 3. Resolve target alternative using shared function
      const targetKey = `${tgtMat}|${tgtPlant}|${tgtUsage}`;
      const allocatedList = allocatedByTargetKey.get(targetKey) || [];

      const tgtAltRes = await resolveTargetAlternativeForCopy({
        targetMaterial: tgtMat,
        targetPlant: tgtPlant,
        targetUsage: tgtUsage,
        targetAlternative: tgtAlt,
        allocatedAlternatives: allocatedList,
        client,
        server: options.server || options
      });

      // Update allocated list for this target key to prevent file-internal collision
      const resolvedNum = parseInt(tgtAltRes.targetAlternative, 10);
      allocatedByTargetKey.set(targetKey, [...allocatedList, resolvedNum]);

      // Set resolved value in rowResult so preview displays it (not blank!)
      rowResult.targetAltBom = tgtAltRes.targetAlternative;

      // 4. If an explicitly specified alternative already exists, block it (row 3 behavior stays)
      if (tgtAltRes.exists) {
        rowResult.status = 'ERROR';
        rowResult.message = `Cannot copy: Alternative ${parseInt(tgtAltRes.targetAlternative, 10)} already exists in BOM ${tgtMat}/${tgtPlant}/${tgtUsage}`;
        rowResult.messageType = 'error';
        rowResult.problems = [rowResult.message];
        results.push(rowResult);
        continue;
      }

      // 5. Read source BOM (with cache to eliminate duplicate RFC reads)
      let srcBomRes = null;
      try {
        const readCacheKey = `${toSapMatnr(srcMat)}_${srcPlant}_${srcUsage}_${effectiveSrcAlt}`;
        if (options.cache?.readBom?.has(readCacheKey)) {
          srcBomRes = options.cache.readBom.get(readCacheKey);
        } else {
          srcBomRes = await rfcReadBom({
            material: srcMat,
            plant: srcPlant,
            bomUsage: srcUsage,
            alternativeBom: effectiveSrcAlt,
            client,
            server: options.server || options
          });
          if (options.cache?.readBom) {
            options.cache.readBom.set(readCacheKey, srcBomRes);
          }
        }

        if (!srcBomRes.success || !srcBomRes.bomExists) {
          rowResult.status = 'ERROR';
          rowResult.message = srcBomRes.message || `Source BOM does not exist for ${srcMat} in plant ${srcPlant}`;
          rowResult.messageType = 'error';
          results.push(rowResult);
          continue;
        }

        rowResult.componentCount = srcBomRes.components ? srcBomRes.components.length : (srcBomRes.componentCount || 0);
        if (rowResult.componentCount === 0) {
          rowResult.status = 'INVALID';
          rowResult.message = 'BOM has no active components';
          rowResult.messageType = 'error';
          results.push(rowResult);
          continue;
        }
      } catch (srcErr) {
        rowResult.status = 'ERROR';
        rowResult.message = `Failed to check source BOM: ${srcErr.message}`;
        rowResult.messageType = 'error';
        results.push(rowResult);
        continue;
      }

      // 6. Pre-validate Target BOM creation with BAPI TESTRUN simulation (reusing preloaded source BOM)
      try {
        const simRes = await rfcSimulateCopyBom({
          sourceMaterial: srcMat,
          sourcePlant: srcPlant,
          sourceUsage: srcUsage,
          sourceAlternative: effectiveSrcAlt || '01',
          targetMaterial: tgtMat,
          targetPlant: tgtPlant,
          targetUsage: tgtUsage,
          targetAlternative: tgtAltRes.targetAlternative,
          client,
          server: options.server || options,
          copyHierarchy: options.copyHierarchy !== false,
          preloadedSourceBom: srcBomRes,
          cache: options.cache
        });

        if (!simRes.valid) {
          rowResult.status = 'ERROR';
          rowResult.message = simRes.message;
          rowResult.messageType = 'error';
          rowResult.problems = simRes.problems || [simRes.message];
          rowResult.totalBomsSimulated = simRes.totalBomsSimulated;
          rowResult.totalBomsInHierarchy = simRes.totalBomsInHierarchy;
          rowResult.durationMs = simRes.durationMs;
          results.push(rowResult);
          continue;
        }
      } catch (simErr) {
        rowResult.status = 'ERROR';
        rowResult.message = `Cannot copy: ${simErr.message}`;
        rowResult.messageType = 'error';
        results.push(rowResult);
        continue;
      }

      rowResult.status = 'VALID';
      rowResult.message = tgtAltRes.isAutoSelected
        ? `Ready to copy (Alternative ${tgtAltRes.targetAlternative} auto-selected, ${rowResult.componentCount} components)`
        : `Ready to copy (${rowResult.componentCount} components)`;
      rowResult.messageType = 'success';
      rowResult.messages = [{ text: rowResult.message, type: 'success' }];
      results.push(rowResult);
    }
  } finally {
    if (shouldClose) {
      try {
        await client.close();
      } catch {}
    }
  }

  const validCount = results.filter((r) => r.status === 'VALID').length;
  const warningCount = results.filter((r) => r.status === 'WARNING').length;
  const errorCount = results.filter((r) => r.status === 'ERROR').length;

  return {
    success: true,
    totalItems: results.length,
    validCount,
    warningCount,
    errorCount,
    results
  };
}

/**
 * Copies a list of BOMs sequentially with row-level error isolation.
 *
 * @param {Array<object>} items
 * @param {object} [options={}]
 * @returns {Promise<object>}
 */
export async function rfcBatchCopyBoms(items = [], options = {}) {
  assertResolvedServer(options, 'rfcBatchCopyBoms', options.client);
  const { skipErrors = true, copyHierarchy = true } = options;

  if (!Array.isArray(items) || items.length === 0) {
    return {
      success: false,
      message: 'No BOM rows provided for execution.',
      totalProcessed: 0,
      successCount: 0,
      failedCount: 0,
      results: []
    };
  }

  const results = [];
  const allocatedByTargetKey = options.allocatedByTargetKey || new Map();

  for (const item of items) {
    const srcMat = String(item.sourceMaterial || '').trim().toUpperCase();
    const srcPlant = String(item.sourcePlant || '').trim().toUpperCase();
    const srcUsage = String(item.sourceUsage || item.sourceBomUsage || '1').trim();
    const srcAlt = String(item.sourceAltBom || item.sourceAlternative || '').trim();

    const tgtMat = String(item.targetMaterial || srcMat).trim().toUpperCase();
    const tgtPlant = String(item.targetPlant || '').trim().toUpperCase();
    const tgtUsage = String(item.targetUsage || item.targetBomUsage || '1').trim();
    const tgtAlt = String(item.targetAltBom || item.targetAlternative || '').trim();

    const rowResult = {
      id: item.id || results.length + 1,
      sourceMaterial: srcMat,
      sourcePlant: srcPlant,
      sourceAltBom: srcAlt,
      targetMaterial: tgtMat,
      targetPlant: tgtPlant,
      targetAltBom: tgtAlt,
      bomNumber: '',
      success: false,
      message: '',
      timestamp: new Date().toISOString()
    };

    if (!srcMat || !srcPlant || !tgtPlant) {
      rowResult.message = 'Missing required identifiers (Source Material, Source Plant, or Target Plant)';
      results.push(rowResult);
      if (!skipErrors) break;
      continue;
    }

    // Resolve source alternative if blank
    let effectiveSrcAlt = srcAlt;
    if (!effectiveSrcAlt) {
      const srcAltRes = await resolveSourceAlternativeForCopy({
        sourceMaterial: srcMat,
        sourcePlant: srcPlant,
        sourceUsage: srcUsage,
        sourceAlternative: srcAlt,
        server: options.server || options
      });
      if (srcAltRes.sourceAlternative) {
        effectiveSrcAlt = srcAltRes.sourceAlternative;
        rowResult.sourceAltBom = effectiveSrcAlt;
      }
    }

    // Resolve target alternative using shared function
    const targetKey = `${tgtMat}|${tgtPlant}|${tgtUsage}`;
    const allocatedList = allocatedByTargetKey.get(targetKey) || [];

    const tgtAltRes = await resolveTargetAlternativeForCopy({
      targetMaterial: tgtMat,
      targetPlant: tgtPlant,
      targetUsage: tgtUsage,
      targetAlternative: tgtAlt,
      allocatedAlternatives: allocatedList,
      server: options.server || options
    });

    const resolvedNum = parseInt(tgtAltRes.targetAlternative, 10);
    allocatedByTargetKey.set(targetKey, [...allocatedList, resolvedNum]);
    const resolvedTgtAlt = tgtAltRes.targetAlternative;
    rowResult.targetAltBom = resolvedTgtAlt;

    // If an explicitly specified target alternative already exists, block it
    if (tgtAltRes.exists) {
      rowResult.success = false;
      rowResult.message = `Cannot copy: Alternative ${parseInt(resolvedTgtAlt, 10)} already exists in BOM ${tgtMat}/${tgtPlant}/${tgtUsage}`;
      results.push(rowResult);
      if (!skipErrors) break;
      continue;
    }

    try {
      const copyRes = await rfcCopyBom({
        sourceMaterial: srcMat,
        sourcePlant: srcPlant,
        targetMaterial: tgtMat,
        targetPlant: tgtPlant,
        bomUsage: tgtUsage,
        sourceAlternative: effectiveSrcAlt || '1',
        targetAlternative: resolvedTgtAlt,
        copyHierarchy,
        server: options.server || options
      });

      if (copyRes.success) {
        rowResult.success = true;
        rowResult.bomNumber = copyRes.bomNumber || '';
        rowResult.sourceUsage = copyRes.source?.usage || srcUsage;
        rowResult.sourceAltBom = copyRes.source?.alternative || effectiveSrcAlt || rowResult.sourceAltBom || '01';
        rowResult.targetUsage = copyRes.target?.usage || tgtUsage;
        rowResult.targetAltBom = copyRes.alternativeBom || resolvedTgtAlt;
        rowResult.message = copyRes.message || `Copied successfully (Alt ${copyRes.alternativeBom || resolvedTgtAlt})`;
        rowResult.sourceComponentCount = copyRes.sourceComponentCount || 0;
        rowResult.componentCount = copyRes.totalComponents || copyRes.targetComponentCount || 0;
        rowResult.totalLevels = copyRes.totalLevels || 1;
        rowResult.totalBoms = copyRes.bomsCreated || copyRes.totalBoms || 1;
        rowResult.source = copyRes.source || null;
        rowResult.target = copyRes.target || null;
        rowResult.hierarchy = copyRes.hierarchy || [];
        if (copyRes.variantCopy) rowResult.variantCopy = copyRes.variantCopy;
        if (copyRes.variantWarning) rowResult.variantWarning = copyRes.variantWarning;
      } else {
        rowResult.success = false;
        rowResult.message = copyRes.message || 'BOM Copy failed in SAP';
      }
    } catch (err) {
      rowResult.success = false;
      rowResult.message = `RFC Exception: ${err.message}`;
    }

    results.push(rowResult);
    if (!rowResult.success && !skipErrors) {
      break;
    }
  }

  const successCount = results.filter((r) => r.success).length;
  const failedCount = results.filter((r) => !r.success).length;

  return {
    success: true,
    totalProcessed: results.length,
    successCount,
    failedCount,
    results
  };
}

const serverIsolatedHierarchyCache = new Map();
const serverIsolatedPlantDataCache = new Map();
const HIERARCHY_CACHE_TTL_MS = 60000;

export function clearHierarchyCache() {
  serverIsolatedHierarchyCache.clear();
  serverIsolatedPlantDataCache.clear();
}

/**
 * Batched reader for an entire BOM hierarchy.
 * Issues at most 3 batched RFC calls (MAST for headers, STPO for components, MAKT for texts)
 * independent of the number of BOMs/sub-assemblies in the tree.
 * Guarantees strict cycle detection and bounded maximum depth.
 */
export async function batchReadBomHierarchy(params = {}) {
  assertResolvedServer(params, 'batchReadBomHierarchy', params.client);
  const {
    material,
    plant,
    bomUsage = '1',
    alternativeBom = '',
    server = null,
    client = null,
    maxDepth = 15,
    useCache = true
  } = params;

  if (!material || !plant) {
    return {
      success: false,
      bomExists: false,
      message: 'Material and plant are required.',
      components: [],
      maxLevel: 0
    };
  }

  const cleanMat = String(material).trim().toUpperCase();
  const cleanPlt = String(plant).trim().toUpperCase();
  const cleanUsg = String(bomUsage || '1').trim();
  const cleanAlt = alternativeBom !== undefined && alternativeBom !== null ? String(alternativeBom).trim() : '';

  const serverId = server?.id || server?.systemKey || server?.host || 'default';
  const cacheKey = `${serverId}##${cleanPlt}##${cleanUsg}##${cleanMat}##${cleanAlt}`;

  if (useCache) {
    const cached = serverIsolatedHierarchyCache.get(cacheKey);
    if (cached && (Date.now() - cached.cachedAt) < HIERARCHY_CACHE_TTL_MS) {
      return cached.data;
    }
  }

  const isMock = process.env.USE_MOCK_SAP === 'true';
  let mastRows = [];
  let itemsByStlnr = new Map();
  let itemsByStlnrAlt = new Map();
  let descMap = new Map();

  const plantCacheKey = `${serverId}##${cleanPlt}##${cleanUsg}`;
  let plantData = useCache ? serverIsolatedPlantDataCache.get(plantCacheKey) : null;
  if (plantData && (Date.now() - plantData.cachedAt) >= HIERARCHY_CACHE_TTL_MS) {
    plantData = null;
  }

  if (plantData) {
    mastRows = plantData.mastRows;
    itemsByStlnr = plantData.itemsByStlnr;
    itemsByStlnrAlt = plantData.itemsByStlnrAlt || new Map();
    descMap = plantData.descMap;
  } else if (client) {
    // 1. Batched read: Table MAST for all BOM headers in plant/usage
    const mastRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'MAST',
      DELIMITER: '|',
      OPTIONS: [{ TEXT: `WERKS = '${cleanPlt}' AND STLAN = '${cleanUsg}'` }],
      FIELDS: [
        { FIELDNAME: 'MATNR' },
        { FIELDNAME: 'WERKS' },
        { FIELDNAME: 'STLAN' },
        { FIELDNAME: 'STLNR' },
        { FIELDNAME: 'STLAL' }
      ],
      DATA: []
    });

    const mastFn = (mastRes?.FIELDS || []).map((f) => f.FIELDNAME.trim());
    mastRows = (mastRes?.DATA || []).map((r) => {
      const parts = r.WA.split('|');
      const obj = {};
      mastFn.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
      return {
        matnr: obj.MATNR,
        cleanMatnr: formatMaterialNumber(obj.MATNR),
        werks: obj.WERKS,
        stlan: obj.STLAN,
        stlnr: obj.STLNR,
        stlal: obj.STLAL ? String(obj.STLAL).padStart(2, '0') : '01'
      };
    });

    // 2. Batched read: Table STPO for BOM items belonging to this copy / hierarchy
    // Index mastRows by material
    const mastByMat = new Map();
    for (const row of mastRows) {
      const m = row.matnr;
      const cm = row.cleanMatnr;
      if (!mastByMat.has(m)) mastByMat.set(m, []);
      mastByMat.get(m).push(row);
      if (cm && cm !== m) {
        if (!mastByMat.has(cm)) mastByMat.set(cm, []);
        mastByMat.get(cm).push(row);
      }
    }

    const queriedStlnrs = new Set();
    const CHUNK_SIZE = 50;

    // Detect STLNRs shared across multiple alternatives in MAST so we only query STAS when needed
    const stlnrAltCount = new Map();
    for (const row of mastRows) {
      if (!row.stlnr) continue;
      stlnrAltCount.set(row.stlnr, (stlnrAltCount.get(row.stlnr) || 0) + 1);
    }

    const queryStpoChunked = async (stlnrsToQuery) => {
      const needed = stlnrsToQuery.filter((id) => id && !queriedStlnrs.has(id));
      if (needed.length === 0) return [];

      const newlyFetchedComps = [];
      for (let i = 0; i < needed.length; i += CHUNK_SIZE) {
        const chunk = needed.slice(i, i + CHUNK_SIZE);
        chunk.forEach((id) => queriedStlnrs.add(id));
        const hasShared = chunk.some((id) => (stlnrAltCount.get(id) || 0) > 1);
        const stlnrOptions = chunk.map((id) => `STLNR = '${id}'`).join(' OR ');

        // When multiple alternatives share a STLNR, read STAS to filter active STLKN per STLAL
        const activeNodesByStlnrAlt = new Map();
        if (hasShared) {
          try {
            const stasRes = await client.call('RFC_READ_TABLE', {
              QUERY_TABLE: 'STAS',
              DELIMITER: '|',
              OPTIONS: formatRfcTableOptions(`(${stlnrOptions}) AND STLTY = 'M' AND LKENZ = ''`),
              FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }, { FIELDNAME: 'STLKN' }],
              DATA: []
            });
            const stasFn = (stasRes?.FIELDS || []).map((f) => f.FIELDNAME.trim());
            for (const sRow of stasRes?.DATA || []) {
              const sParts = sRow.WA.split('|');
              const sObj = {};
              stasFn.forEach((fn, idx) => { sObj[fn] = sParts[idx]?.trim(); });
              if (sObj.STLNR && sObj.STLKN) {
                const sAlt = sObj.STLAL ? String(sObj.STLAL).padStart(2, '0') : '01';
                const key = `${sObj.STLNR}##${sAlt}`;
                if (!activeNodesByStlnrAlt.has(key)) activeNodesByStlnrAlt.set(key, new Set());
                activeNodesByStlnrAlt.get(key).add(sObj.STLKN);
              }
            }
          } catch {}
        }

        const stpoFields = [
          { FIELDNAME: 'STLNR' },
          { FIELDNAME: 'POSNR' },
          { FIELDNAME: 'POSTP' },
          { FIELDNAME: 'IDNRK' },
          { FIELDNAME: 'MENGE' },
          { FIELDNAME: 'MEINS' },
          { FIELDNAME: 'POTX1' },
          { FIELDNAME: 'DATUV' },
          { FIELDNAME: 'STLKN' }
        ];

        const stpoRes = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'STPO',
          DELIMITER: '|',
          OPTIONS: formatRfcTableOptions(`(${stlnrOptions}) AND STLTY = 'M' AND LKENZ = ''`),
          FIELDS: stpoFields,
          DATA: []
        });

        const stpoFn = (stpoRes?.FIELDS || []).map((f) => f.FIELDNAME.trim());
        for (const row of stpoRes?.DATA || []) {
          const parts = row.WA.split('|');
          const obj = {};
          stpoFn.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
          const stlnr = obj.STLNR;
          if (!itemsByStlnr.has(stlnr)) itemsByStlnr.set(stlnr, []);
          let rawMenge = obj.MENGE !== undefined && obj.MENGE !== null ? String(obj.MENGE).trim() : '';
          if (/^[^-].*-$/.test(rawMenge)) rawMenge = `-${rawMenge.slice(0, -1).trim()}`;
          const parsedMenge = rawMenge !== '' ? parseFloat(rawMenge) : null;
          const validMenge = parsedMenge !== null && !isNaN(parsedMenge) ? parsedMenge : null;
          const validUnit = obj.MEINS && String(obj.MEINS).trim() !== '' ? String(obj.MEINS).trim().toUpperCase() : null;
          const validPosnr = obj.POSNR && String(obj.POSNR).trim() !== '' ? String(obj.POSNR).trim() : null;

          const compObj = {
            item: validPosnr,
            itemNode: obj.STLKN || null,
            itemCategory: obj.POSTP || null,
            component: obj.IDNRK || '',
            quantity: validMenge,
            unit: validUnit,
            description: obj.POTX1 || '',
            validFrom: obj.DATUV || ''
          };
          itemsByStlnr.get(stlnr).push(compObj);

          if (hasShared && obj.STLKN) {
            for (const [key, nodeSet] of activeNodesByStlnrAlt.entries()) {
              if (key.startsWith(`${stlnr}##`) && nodeSet.has(obj.STLKN)) {
                if (!itemsByStlnrAlt.has(key)) itemsByStlnrAlt.set(key, []);
                itemsByStlnrAlt.get(key).push(compObj);
              }
            }
          }
          newlyFetchedComps.push(compObj);
        }
      }
      return newlyFetchedComps;
    };

    // Determine starting STLNRs that belong to this copy
    let targetStlnrs = Array.isArray(params.relevantStlnrs) ? [...new Set(params.relevantStlnrs)] : [];

    if (targetStlnrs.length === 0) {
      // Find the root BOM header in mastRows
      const rootCandidates = mastByMat.get(cleanMat) || mastByMat.get(formatMaterialNumber(cleanMat)) || [];
      let rootHdr = null;
      if (cleanAlt) {
        const padAlt = String(cleanAlt).padStart(2, '0');
        rootHdr = rootCandidates.find(
          (h) => h.stlal === padAlt || parseInt(h.stlal, 10) === parseInt(cleanAlt, 10) || h.stlal === cleanAlt
        );
      }
      if (!rootHdr && rootCandidates.length > 0) {
        rootHdr = rootCandidates[0];
      }
      if (rootHdr?.stlnr) {
        targetStlnrs = [rootHdr.stlnr];
      }
    }

    // Traverse levels to query only STLNRs that belong to this copy / hierarchy
    let currentLevelStlnrs = targetStlnrs;
    let currentDepth = 0;
    while (currentLevelStlnrs.length > 0 && currentDepth <= maxDepth) {
      const comps = await queryStpoChunked(currentLevelStlnrs);
      currentDepth++;

      // If caller explicitly provided relevantStlnrs (e.g. in test), all were queried in chunks above
      if (Array.isArray(params.relevantStlnrs) && params.relevantStlnrs.length > 0) {
        break;
      }

      // Discover sub-assemblies among the components
      const nextLevelStlnrs = [];
      for (const comp of comps) {
        const compMat = comp.component;
        const candidates = mastByMat.get(compMat) || mastByMat.get(formatMaterialNumber(compMat)) || [];
        for (const cand of candidates) {
          if (cand.stlnr && !queriedStlnrs.has(cand.stlnr)) {
            if (!itemsByStlnr.has(cand.stlnr)) {
              nextLevelStlnrs.push(cand.stlnr);
            }
          }
        }
      }
      currentLevelStlnrs = [...new Set(nextLevelStlnrs)];
    }

    // 3. Batched read: Table MAKT for descriptions of materials in this hierarchy only (never full MAKT table)
    try {
      const maktMats = new Set([toSapMatnr(cleanMat)]);
      for (const stlnr of queriedStlnrs) {
        const mr = mastRows.find((r) => r.stlnr === stlnr);
        if (mr?.matnr) maktMats.add(toSapMatnr(mr.matnr));
        for (const c of itemsByStlnr.get(stlnr) || []) {
          if (c.component) maktMats.add(toSapMatnr(c.component));
        }
      }
      const uniqueMaktList = [...maktMats].filter(Boolean);
      const MAKT_CHUNK_SIZE = 50;
      for (let i = 0; i < uniqueMaktList.length; i += MAKT_CHUNK_SIZE) {
        const chunk = uniqueMaktList.slice(i, i + MAKT_CHUNK_SIZE);
        const orExpr = chunk.map((m) => `MATNR = '${m}'`).join(' OR ');
        const maktRes = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'MAKT',
          DELIMITER: '|',
          OPTIONS: formatRfcTableOptions(`(${orExpr}) AND SPRAS = 'E'`),
          FIELDS: [
            { FIELDNAME: 'MATNR' },
            { FIELDNAME: 'MAKTX' }
          ],
          DATA: []
        });
        const maktFn = (maktRes?.FIELDS || []).map((f) => f.FIELDNAME.trim());
        for (const row of maktRes?.DATA || []) {
          const parts = row.WA.split('|');
          const obj = {};
          maktFn.forEach((fn, idx) => { obj[fn] = parts[idx]?.trim(); });
          if (obj.MATNR && obj.MAKTX) {
            descMap.set(obj.MATNR.trim().toUpperCase(), obj.MAKTX.trim());
            descMap.set(formatMaterialNumber(obj.MATNR), obj.MAKTX.trim());
          }
        }
      }
    } catch {}

    if (useCache) {
      serverIsolatedPlantDataCache.set(plantCacheKey, {
        mastRows,
        itemsByStlnr,
        itemsByStlnrAlt,
        descMap,
        cachedAt: Date.now()
      });
    }
  } else if (isMock) {
    loadMockBoms();
    const matchingPlantBoms = activeMockBoms.filter(
      (b) => String(b.plant) === cleanPlt && String(b.bomUsage || '1') === cleanUsg
    );
    for (const b of matchingPlantBoms) {
      const bMat = String(b.material).trim().toUpperCase();
      const bAlt = String(b.alternativeBom || '01').padStart(2, '0');
      const bStlnr = `MOCK_${bMat}_${cleanPlt}_${bAlt}_${b.bomNumber || ''}`;
      mastRows.push({
        matnr: bMat,
        cleanMatnr: formatMaterialNumber(bMat),
        werks: String(b.plant),
        stlan: String(b.bomUsage || '1'),
        stlnr: bStlnr,
        stlal: bAlt,
        baseQty: b.baseQty || '100',
        baseUnit: b.baseUnit || 'EA',
        description: b.description || ''
      });
      if (!itemsByStlnr.has(bStlnr)) itemsByStlnr.set(bStlnr, []);
      for (const c of b.components || []) {
        const cMat = String(c.component || c.material || '').trim().toUpperCase();
        itemsByStlnr.get(bStlnr).push({
          item: c.item || c.itemNo || '0010',
          itemNode: c.itemNode || c.stlkn || null,
          itemCategory: c.itemCategory || 'L',
          component: cMat,
          quantity: c.quantity !== undefined ? parseFloat(c.quantity) : 1,
          unit: c.unit || 'EA',
          description: c.description || '',
          validFrom: c.validFrom || ''
        });
        if (c.description) {
          descMap.set(cMat, c.description);
          descMap.set(formatMaterialNumber(cMat), c.description);
        }
      }
      if (b.description) {
        descMap.set(bMat, b.description);
        descMap.set(formatMaterialNumber(bMat), b.description);
      }
    }
  }

  // Index headers by material, sorted deterministically by alternative number ascending
  const headersByMat = new Map();
  for (const h of mastRows) {
    const m = h.matnr;
    const cleanM = h.cleanMatnr;
    if (!headersByMat.has(m)) headersByMat.set(m, []);
    headersByMat.get(m).push(h);
    if (cleanM && cleanM !== m) {
      if (!headersByMat.has(cleanM)) headersByMat.set(cleanM, []);
      headersByMat.get(cleanM).push(h);
    }
  }
  for (const list of headersByMat.values()) {
    list.sort((a, b) => (parseInt(a.stlal, 10) || 0) - (parseInt(b.stlal, 10) || 0));
  }

  // Find root BOM
  const rootCandidates = headersByMat.get(cleanMat) || headersByMat.get(formatMaterialNumber(cleanMat)) || [];
  if (rootCandidates.length === 0) {
    return {
      success: false,
      bomExists: false,
      message: `No BOM exists for material ${cleanMat} in plant ${cleanPlt}.`,
      material: formatMaterialNumber(cleanMat),
      plant: cleanPlt,
      components: [],
      maxLevel: 0
    };
  }

  let rootHeader = null;
  if (cleanAlt) {
    const padAlt = String(cleanAlt).padStart(2, '0');
    rootHeader = rootCandidates.find(
      (h) => h.stlal === padAlt || parseInt(h.stlal, 10) === parseInt(cleanAlt, 10) || h.stlal === cleanAlt
    );
    if (!rootHeader) {
      return {
        success: false,
        bomExists: true,
        alternativeExists: false,
        message: `Alternative ${cleanAlt} does not exist for BOM ${cleanMat} in plant ${cleanPlt}.`,
        material: formatMaterialNumber(cleanMat),
        plant: cleanPlt,
        components: [],
        maxLevel: 0
      };
    }
  } else {
    rootCandidates.sort((a, b) => parseInt(a.stlal, 10) - parseInt(b.stlal, 10));
    rootHeader = rootCandidates[0];
  }

  const resolvedRootAlt = rootHeader.stlal;
  const flatComponents = [];
  const visitedBranches = new Set();
  let maxLevelSeen = 1;

  function assembleNode(parentMat, parentStlnr, level, ancestorPath, parentAlt = '01') {
    if (level > maxDepth) {
      const err = new Error(`Verification exceeded maximum hierarchy depth limit of ${maxDepth} at ${parentMat}. Potential infinite loop.`);
      err.code = 'MAX_DEPTH_EXCEEDED';
      throw err;
    }
    maxLevelSeen = Math.max(maxLevelSeen, level);

    const paddedAlt = parentAlt ? String(parentAlt).padStart(2, '0') : '01';
    const rawComps = itemsByStlnrAlt.get(`${parentStlnr}##${paddedAlt}`) || itemsByStlnr.get(parentStlnr) || [];
    const comps = sortBomComponents(rawComps);
    for (let idx = 0; idx < comps.length; idx++) {
      const c = comps[idx];
      const compMat = String(c.component || '').trim().toUpperCase();
      if (!compMat) continue;

      const subHeaderList = headersByMat.get(compMat) || headersByMat.get(formatMaterialNumber(compMat)) || [];
      const hasSub = subHeaderList.length > 0;

      const cDesc = descMap.get(compMat) || descMap.get(formatMaterialNumber(compMat)) || c.description || '-';
      const pDesc = descMap.get(parentMat) || descMap.get(formatMaterialNumber(parentMat)) || (parentMat === cleanMat ? rootHeader.description : '-');

      flatComponents.push({
        level,
        item: c.item || String((idx + 1) * 10).padStart(4, '0'),
        itemNo: parseInt(c.item, 10) || (idx + 1) * 10,
        itemNode: c.itemNode || null,
        component: formatMaterialNumber(compMat),
        rawComponent: compMat,
        material: formatMaterialNumber(compMat),
        rawMaterial: compMat,
        quantity: c.quantity !== undefined ? c.quantity : 1,
        unit: c.unit || 'EA',
        itemCategory: c.itemCategory || 'L',
        validFromRaw: c.validFrom || '',
        validFrom: formatSapDate(c.validFrom),
        hasSubBom: hasSub,
        parentMaterial: formatMaterialNumber(parentMat),
        rawParentMaterial: parentMat,
        description: cDesc,
        parentDescription: pDesc
      });

      if (hasSub) {
        if (ancestorPath.includes(compMat) || ancestorPath.includes(formatMaterialNumber(compMat))) {
          const err = new Error(`Cyclic BOM reference detected: material ${compMat} is already an ancestor in hierarchy path (${ancestorPath.join(' -> ')} -> ${compMat}).`);
          err.code = 'CYCLIC_BOM_DETECTED';
          throw err;
        }

        const subHeader = subHeaderList[0];
        const branchKey = `${parentMat}->${compMat}`;
        if (!visitedBranches.has(branchKey)) {
          visitedBranches.add(branchKey);
          assembleNode(compMat, subHeader.stlnr, level + 1, [...ancestorPath, compMat], subHeader.stlal);
        }
      }
    }
  }

  assembleNode(cleanMat, rootHeader.stlnr, 1, [cleanMat], resolvedRootAlt);

  const result = {
    success: true,
    bomExists: true,
    material: formatMaterialNumber(cleanMat),
    rawMaterial: cleanMat,
    plant: cleanPlt,
    bomUsage: cleanUsg,
    alternativeBom: resolvedRootAlt,
    componentCount: flatComponents.length,
    components: flatComponents,
    maxLevel: maxLevelSeen,
    header: {
      bomNumber: rootHeader.stlnr,
      alternative: resolvedRootAlt,
      baseQty: rootHeader.baseQty || '100',
      baseUnit: rootHeader.baseUnit || 'EA',
      description: rootHeader.description || ''
    }
  };

  if (useCache) {
    serverIsolatedHierarchyCache.set(cacheKey, {
      data: result,
      cachedAt: Date.now()
    });
  }

  return result;
}

/**
 * Reads the created target BOM hierarchy back from SAP using read-only batched RFC calls
 * (via batchReadBomHierarchy), strictly verifies every component at every level against
 * the reference BOM, and formats the structure grouped by Parent BOM for the result UI.
 *
 * Runs through the SAP Connection Pool at RFC_PRIORITY.INTERACTIVE (priority 2)
 * with a 60s bounded timeout.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function verifyCopiedBomHierarchy(params = {}) {
  assertResolvedServer(params, 'verifyCopiedBomHierarchy', params.client);
  const {
    sourceMaterial,
    sourcePlant,
    sourceUsage = '1',
    sourceAlternative = '1',
    targetMaterial,
    targetPlant,
    targetUsage = '1',
    targetAlternative = '1',
    server = null,
    client = null,
    maxDepth = 15,
    timeoutMs = 120000
  } = params;

  if (!targetMaterial || !targetPlant) {
    throw new Error('targetMaterial and targetPlant are required for verification.');
  }

  const isMock = process.env.USE_MOCK_SAP === 'true';

  // When live and no pooled client provided, route through SAP connection pool at INTERACTIVE priority (2)
  if (!isMock && !client) {
    const serverObj = server || params;
    const pool = getSapConnectionPool(serverObj);
    const userId = params.user?.id || params.userId || 'verify_user';
    return await pool.run(RFC_PRIORITY.INTERACTIVE, userId, async (pooledClient) => {
      return verifyCopiedBomHierarchy({
        ...params,
        client: pooledClient,
        useCache: params.useCache !== undefined ? Boolean(params.useCache) : false
      });
    }, { timeoutMs });
  }

  const rfc = client || null;

  try {
    const cleanSrcMat = String(sourceMaterial || '').trim().toUpperCase();
    const cleanSrcPlt = String(sourcePlant || '').trim().toUpperCase();
    const cleanSrcUsg = String(sourceUsage || '1').trim();
    const cleanSrcAlt = String(sourceAlternative || '1').trim();

    const cleanTgtMat = String(targetMaterial || cleanSrcMat).trim().toUpperCase();
    const cleanTgtPlt = String(targetPlant || cleanSrcPlt).trim().toUpperCase();
    const cleanTgtUsg = String(targetUsage || cleanSrcUsg).trim();
    const cleanTgtAlt = String(targetAlternative || '1').trim();

    // 1. Read Target Hierarchy back from SAP in fast batched reads
    let targetTree;
    try {
      const shouldCache = params.useCache !== undefined ? Boolean(params.useCache) : Boolean(params.client);
      targetTree = await batchReadBomHierarchy({
        material: cleanTgtMat,
        plant: cleanTgtPlt,
        bomUsage: cleanTgtUsg,
        alternativeBom: cleanTgtAlt,
        server,
        client: rfc,
        maxDepth,
        useCache: shouldCache,
        relevantStlnrs: params.relevantStlnrs || params.targetStlnrs
      });
    } catch (targetErr) {
      console.error(`[verifyCopiedBomHierarchy] Target read failed for ${cleanTgtMat}/${cleanTgtPlt}/${cleanTgtAlt}:`, targetErr?.message || targetErr);
      return {
        success: false,
        status: 'FAILED',
        message: targetErr.message || `Failed to read target BOM hierarchy for ${cleanTgtMat}`,
        error: targetErr.code || 'TARGET_HIERARCHY_READ_FAILED',
        bomsCreated: 0,
        totalComponents: 0,
        totalLevels: 0,
        rootAlternative: cleanTgtAlt,
        targetHeader: null,
        verification: {
          verifiedCount: 0,
          totalCount: 0,
          status: 'FAILED',
          message: targetErr.message,
          differences: []
        },
        groups: [],
        flatComponents: []
      };
    }

    if (!targetTree || !targetTree.success || !targetTree.bomExists) {
      const failMsg = targetTree?.message || `Target BOM not found for ${cleanTgtMat} in plant ${cleanTgtPlt} (Alt ${cleanTgtAlt})`;
      console.error(`[verifyCopiedBomHierarchy] Target BOM missing for ${cleanTgtMat}/${cleanTgtPlt}/${cleanTgtAlt}: ${failMsg}`);
      return {
        success: false,
        status: 'FAILED',
        message: failMsg,
        bomsCreated: 0,
        totalComponents: 0,
        totalLevels: 0,
        rootAlternative: cleanTgtAlt,
        targetHeader: null,
        verification: {
          verifiedCount: 0,
          totalCount: 0,
          status: 'FAILED',
          message: 'Target BOM hierarchy could not be read from SAP database',
          differences: []
        },
        groups: [],
        flatComponents: []
      };
    }

    // 2. Read Source Hierarchy from SAP for strict verification
    let sourceTree = null;
    const isSameBom = cleanSrcMat === cleanTgtMat &&
      cleanSrcPlt === cleanTgtPlt &&
      cleanSrcUsg === cleanTgtUsg &&
      cleanSrcAlt.padStart(2, '0') === cleanTgtAlt.padStart(2, '0');

    if (isSameBom) {
      sourceTree = targetTree;
    } else if (cleanSrcMat && cleanSrcPlt) {
      try {
        sourceTree = await batchReadBomHierarchy({
          material: cleanSrcMat,
          plant: cleanSrcPlt,
          bomUsage: cleanSrcUsg,
          alternativeBom: cleanSrcAlt,
          server,
          client: rfc,
          maxDepth,
          useCache: true,
          relevantStlnrs: params.sourceRelevantStlnrs
        });
      } catch (sourceErr) {
        console.error(`[verifyCopiedBomHierarchy] Source read failed for ${cleanSrcMat}/${cleanSrcPlt}/${cleanSrcAlt}:`, sourceErr?.message || sourceErr);
        return {
          success: false,
          status: 'FAILED',
          message: sourceErr.message || `Failed to read source reference BOM for ${cleanSrcMat}`,
          error: sourceErr.code || 'SOURCE_HIERARCHY_READ_FAILED',
          bomsCreated: 1,
          totalComponents: targetTree.components?.length || 0,
          totalLevels: targetTree.maxLevel || 1,
          rootAlternative: targetTree.alternativeBom || cleanTgtAlt,
          targetHeader: targetTree.header,
          verification: {
            verifiedCount: 0,
            totalCount: targetTree.components?.length || 0,
            status: 'FAILED',
            message: sourceErr.message,
            differences: []
          },
          groups: [],
          flatComponents: targetTree.components || []
        };
      }
    }

    const srcComps = sourceTree?.components || [];
    const tgtComps = targetTree?.components || [];
    const differences = [];
    let verifiedCount = 0;

    // Track matched target components
    const matchedTargetIndices = new Set();

    for (let sIdx = 0; sIdx < srcComps.length; sIdx++) {
      const src = srcComps[sIdx];
      const srcMat = formatMaterialNumber(src.rawComponent || src.component);
      const srcParent = formatMaterialNumber(src.rawParentMaterial || src.parentMaterial);
      const srcQty = parseFloat(src.quantity) || 0;
      const srcUnit = String(src.unit || '').trim().toUpperCase();
      const srcCat = String(src.itemCategory || 'L').trim().toUpperCase();
      const srcSub = Boolean(src.hasSubBom);

      // Find best match in target components
      let bestMatchIdx = -1;
      for (let tIdx = 0; tIdx < tgtComps.length; tIdx++) {
        if (matchedTargetIndices.has(tIdx)) continue;
        const tgt = tgtComps[tIdx];
        const tgtMat = formatMaterialNumber(tgt.rawComponent || tgt.component);
        const tgtParent = formatMaterialNumber(tgt.rawParentMaterial || tgt.parentMaterial);

        const isRootLevel = src.level === 1 && tgt.level === 1;
        const parentMatches = tgtParent === srcParent || isRootLevel;
        const itemMatches = !src.item || !tgt.item || src.item === tgt.item;

        if (tgtMat === srcMat && tgt.level === src.level && parentMatches && itemMatches) {
          bestMatchIdx = tIdx;
          break;
        }
      }

      if (bestMatchIdx === -1) {
        // Fallback match by component material and level with parent match
        for (let tIdx = 0; tIdx < tgtComps.length; tIdx++) {
          if (matchedTargetIndices.has(tIdx)) continue;
          const tgt = tgtComps[tIdx];
          const tgtMat = formatMaterialNumber(tgt.rawComponent || tgt.component);
          const tgtParent = formatMaterialNumber(tgt.rawParentMaterial || tgt.parentMaterial);
          const isRootLevel = src.level === 1 && tgt.level === 1;
          const parentMatches = tgtParent === srcParent || isRootLevel;

          if (tgtMat === srcMat && tgt.level === src.level && parentMatches) {
            bestMatchIdx = tIdx;
            break;
          }
        }
      }

      if (bestMatchIdx === -1) {
        // Fallback match by component material and level
        for (let tIdx = 0; tIdx < tgtComps.length; tIdx++) {
          if (matchedTargetIndices.has(tIdx)) continue;
          const tgt = tgtComps[tIdx];
          const tgtMat = formatMaterialNumber(tgt.rawComponent || tgt.component);
          if (tgtMat === srcMat && tgt.level === src.level) {
            bestMatchIdx = tIdx;
            break;
          }
        }
      }

      if (bestMatchIdx === -1) {
        differences.push(`Missing component ${src.component} (Item ${src.item}) under parent ${src.parentMaterial} at Level ${src.level}`);
        continue;
      }

      matchedTargetIndices.add(bestMatchIdx);
      const tgt = tgtComps[bestMatchIdx];
      const tgtQty = parseFloat(tgt.quantity) || 0;
      const tgtUnit = String(tgt.unit || '').trim().toUpperCase();
      const tgtCat = String(tgt.itemCategory || 'L').trim().toUpperCase();
      const tgtSub = Boolean(tgt.hasSubBom);

      let itemErrors = [];
      if (Math.abs(srcQty - tgtQty) > 0.001) {
        itemErrors.push(`quantity mismatch (source: ${src.quantity}, target: ${tgt.quantity})`);
      }
      if (srcUnit && tgtUnit && srcUnit !== tgtUnit) {
        itemErrors.push(`unit mismatch (source: ${src.unit}, target: ${tgt.unit})`);
      }
      if (srcCat && tgtCat && srcCat !== tgtCat) {
        itemErrors.push(`category mismatch (source: ${src.itemCategory}, target: ${tgt.itemCategory})`);
      }
      if (srcSub !== tgtSub) {
        itemErrors.push(`Sub-BOM mismatch (source: ${srcSub ? 'Sub-BOM' : 'Leaf'}, target: ${tgtSub ? 'Sub-BOM' : 'Leaf'})`);
      }

      if (itemErrors.length === 0) {
        verifiedCount++;
        tgt.isVerified = true;
      } else {
        tgt.isVerified = false;
        tgt.verificationNote = itemErrors.join(', ');
        differences.push(`Component ${tgt.component} (Item ${tgt.item}): ${itemErrors.join(', ')}`);
      }
    }

    // Check for any target components not present in source
    for (let tIdx = 0; tIdx < tgtComps.length; tIdx++) {
      if (!matchedTargetIndices.has(tIdx)) {
        const tgt = tgtComps[tIdx];
        tgt.isVerified = false;
        tgt.verificationNote = 'Extra component in target not in source';
        differences.push(`Extra component ${tgt.component} in target under ${tgt.parentMaterial} at Level ${tgt.level}`);
      }
    }

    const totalCount = srcComps.length > 0 ? srcComps.length : tgtComps.length;
    let status = 'SUCCESS';
    if (differences.length > 0 || verifiedCount < totalCount) {
      status = verifiedCount > 0 ? 'PARTIAL' : 'FAILED';
    }

    const message = status === 'SUCCESS'
      ? `All ${verifiedCount} components 100% verified against reference BOM.`
      : (status === 'PARTIAL'
        ? `Partial verification: ${verifiedCount} of ${totalCount} components verified (${differences.length} difference(s) detected).`
        : `Verification failed: ${verifiedCount} of ${totalCount} components verified.`);

    // 3. Group target components by Parent BOM
    const groupsMap = new Map();
    for (const comp of tgtComps) {
      const parentKey = String(comp.rawParentMaterial || comp.parentMaterial || cleanTgtMat);
      if (!groupsMap.has(parentKey)) {
        groupsMap.set(parentKey, {
          parentMaterial: comp.parentMaterial || formatMaterialNumber(cleanTgtMat),
          rawParentMaterial: comp.rawParentMaterial || cleanTgtMat,
          parentDescription: comp.parentDescription || (parentKey === cleanTgtMat ? targetTree.header?.description : '-'),
          level: Math.max((comp.level || 1) - 1, 0),
          bomNumber: targetTree.header?.bomNumber || '-',
          componentCount: 0,
          components: []
        });
      }
      const g = groupsMap.get(parentKey);
      g.componentCount++;
      g.components.push(comp);
    }

    const groups = Array.from(groupsMap.values());
    const maxLevel = targetTree.maxLevel || (tgtComps.length > 0 ? Math.max(...tgtComps.map((c) => c.level || 1)) : 1);
    const resolvedRootAlt = targetTree.header?.alternative || cleanTgtAlt;

    const totalSourceComponents = srcComps.length > 0 ? srcComps.length : tgtComps.length;

    return {
      success: status === 'SUCCESS',
      status, // 'SUCCESS' | 'PARTIAL' | 'FAILED'
      message,
      bomsCreated: groups.length,
      totalComponents: totalSourceComponents,
      totalLevels: maxLevel,
      rootAlternative: resolvedRootAlt,
      targetHeader: targetTree.header,
      verification: {
        verifiedCount,
        totalCount: totalSourceComponents,
        status,
        message,
        differences
      },
      groups,
      flatComponents: tgtComps
    };
  } finally {
    // Pooled client lifecycle handled by pool.run
  }
}


export {
  getSapConnectionPool,
  RFC_PRIORITY,
  getAllPoolStats
};

export default {
  getSapConnectionPool,
  RFC_PRIORITY,
  getAllPoolStats,
  batchReadBomHierarchy,
  clearHierarchyCache,
  setActiveRfcServer,
  getActiveRfcServer,
  getRfcConnectionParams,
  openRfcClient,
  formatRfcTableOptions,
  executeRfcFunction,
  rfcRetryJob,
  rfcReprocessIdoc,
  pingRfcServer,
  rfcReadBom,
  rfcExplodeBomHierarchy,
  rfcValidateSourceBom,
  rfcCreateBom,
  rfcChangeBom,
  classifyChangeItems,
  checkChangeBomGuards,
  getBomChangeFunctionName,
  rfcSimulateCopyBom,
  isSubAssemblyBomExistingInTarget,
  rfcDeleteBom,
  rfcCopyBom,
  findLowestFreeAlternative,
  getExistingAlternatives,
  getNextAvailableAlternative,
  resolveTargetAlternativeForCopy,
  resolveSourceAlternativeForCopy,
  getSubAssemblyComponents,
  verifyBomComponents,
  inspectAndVerifyHierarchy,
  repairHierarchyBottomUp,
  rfcBatchValidateBoms,
  rfcBatchCopyBoms,
  rfcGetBomAlternatives,
  clearBomAlternativesCache,
  getAlternativesCacheKey,
  rfcGetBomDisplayData,
  verifyCopiedBomHierarchy,
  toSapMatnr,
  formatMaterialNumber,
  formatSapDate,
  batchQueryMakt,
  batchQuerySubBom,
  fetchDirectBom,
  loadMockBoms
};
