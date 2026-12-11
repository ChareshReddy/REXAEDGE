import axios from 'axios';
import { readableMessage } from '../utils/readableMessage.js';

// Create Axios client with credentials included for HttpOnly cookie persistence
const apiClient = axios.create({
  baseURL: '/api',
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache'
  }
});

// Interceptor to listen for SAP_UNREACHABLE errors and broadcast server status
apiClient.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;
    const data = error.response?.data;
    const url = String(error.config?.url || '');
    const isAuthCall = /\/auth\/(login|logout|me)\b/.test(url);

    // Session ended and could not be renewed: let the app sign out with a clear message
    const sessionEnded = status === 401 && !isAuthCall && (
      ['SESSION_EXPIRED', 'AUTH_REQUIRED'].includes(data?.code) ||
      /authentication required|session (expired|has expired)|invalid jwt|jwt expired|token is expired/i.test(String(data?.error || data?.message || ''))
    );
    if (sessionEnded && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('auth:session-expired'));
    }

    // Screens often show error.message directly: make it a sentence a user can act on,
    // never "Request failed with status code 401" or a raw token error.
    // (Only when the server answered: network/timeout checks elsewhere read the raw message.)
    if (error.response) {
      const serverText = data && typeof data === 'object' ? (data.message || (typeof data.error === 'string' ? data.error : '')) : '';
      error.message = readableMessage(serverText || error.message);
    }

    if (status === 404 && data?.code === 'SERVER_NOT_FOUND' && !isAuthCall && !url.includes('/servers')) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('sap:server-access-lost', {
          detail: { serverId: error.config?.headers?.['x-sap-server-id'] || null }
        }));
      }
    }

    if (error.response?.data?.code === 'SAP_UNREACHABLE') {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('sap:server-status', {
            detail: { connected: false, status: 'UNREACHABLE', reason: 'SAP server not reachable' }
          })
        );
      }
    }
    return Promise.reject(error);
  }
);

/**
 * Updates Authorization Bearer header and synchronizes with localStorage
 */
export function setAuthToken(token) {
  if (token) {
    try { localStorage.setItem('sb_token', token); } catch (_) {}
    apiClient.defaults.headers.common['Authorization'] = `Bearer ${token}`;
  } else {
    try { localStorage.removeItem('sb_token'); } catch (_) {}
    delete apiClient.defaults.headers.common['Authorization'];
  }
}

let activePlantPrefetch = null;
let lastPrefetchedServerId = null;
const globalPlantCache = new Map(); // serverId -> { list, error }

/**
 * Initiates non-blocking background prefetch of plant catalog from T001W for the selected SAP server.
 */
export function prefetchPlants(serverId) {
  const targetServerId =
    serverId ||
    (typeof localStorage !== 'undefined' ? localStorage.getItem('selected_server_id') : null) ||
    'default';

  if (!targetServerId) return Promise.resolve([]);

  // If already cached successfully, return cached list
  const existing = globalPlantCache.get(targetServerId);
  if (existing && !existing.error && existing.list?.length > 0) {
    return Promise.resolve(existing.list);
  }

  // If already actively prefetching this server, return in-flight promise
  if (activePlantPrefetch && lastPrefetchedServerId === targetServerId) {
    return activePlantPrefetch;
  }

  lastPrefetchedServerId = targetServerId;
  activePlantPrefetch = getPlants()
    .then((res) => {
      const list = res?.data || [];
      globalPlantCache.set(targetServerId, { list, error: null });
      return list;
    })
    .catch((err) => {
      console.warn('[prefetchPlants] Background prefetch failed:', err.message);
      globalPlantCache.set(targetServerId, {
        list: [],
        error: err.response?.data?.error || err.message || 'Could not verify plant'
      });
      return [];
    })
    .finally(() => {
      activePlantPrefetch = null;
    });

  return activePlantPrefetch;
}

export function getPrefetchedPlants(serverId) {
  const targetServerId =
    serverId ||
    (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('selected_server_id') : null) ||
    'default';
  return globalPlantCache.get(targetServerId) || null;
}

export function getActivePlantPrefetchPromise(serverId) {
  const targetServerId =
    serverId ||
    (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('selected_server_id') : null) ||
    'default';
  if (lastPrefetchedServerId === targetServerId && activePlantPrefetch) {
    return activePlantPrefetch;
  }
  return null;
}

/**
 * Updates x-sap-server-id header and synchronizes with per-tab sessionStorage
 */
export function setSelectedServerHeader(serverId) {
  if (serverId) {
    try { sessionStorage.setItem('selected_server_id', serverId); } catch (_) {}
    apiClient.defaults.headers.common['x-sap-server-id'] = serverId;
  } else {
    try { sessionStorage.removeItem('selected_server_id'); } catch (_) {}
    delete apiClient.defaults.headers.common['x-sap-server-id'];
  }

  // Trigger non-blocking background prefetch for the newly selected server
  if (serverId) {
    prefetchPlants(serverId);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('sap-server-changed', { detail: { serverId } }));
  }
}

// Restore saved session token and per-tab server ID on startup
try {
  const savedToken = localStorage.getItem('sb_token');
  if (savedToken) {
    apiClient.defaults.headers.common['Authorization'] = `Bearer ${savedToken}`;
  }
  const savedServerId = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('selected_server_id') : null;
  if (savedServerId) {
    apiClient.defaults.headers.common['x-sap-server-id'] = savedServerId;
  }
} catch (_) {}

// Request interceptor to ensure current tab's sessionStorage serverId is always sent
apiClient.interceptors.request.use((config) => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const tabServerId = sessionStorage.getItem('selected_server_id');
      if (tabServerId) {
        config.headers['x-sap-server-id'] = tabServerId;
      }
    }
  } catch (_) {}
  return config;
});

/**
 * Evaluates whether a login failure is safely retryable (infrastructure/network failure).
 * Strictly excludes 4xx client errors, invalid credentials (401), forbidden (403), and rate limit (429).
 */
export function isLoginRetryableError(error) {
  if (!error) return false;

  // Network errors: connection dropped, DNS failure, ECONNRESET, timeout
  if (!error.response) return true;

  const status = error.response.status;

  // 4xx client errors (400 Bad Request, 401 Unauthorized / bad credentials, 403 Forbidden, 429 Rate Limit) must NEVER retry
  if (status >= 400 && status < 500) {
    return false;
  }

  // 502 Bad Gateway, 503 Service Unavailable, 504 Gateway Timeout must retry
  if ([502, 503, 504].includes(status)) {
    return true;
  }

  // 500 Internal Server Error with text/plain (proxy crash / socket hangup from stale connection)
  if (status === 500) {
    const contentType = error.response.headers?.['content-type'] || '';
    if (typeof error.response.data === 'string' || contentType.includes('text/plain')) {
      return true;
    }
  }

  return false;
}

/**
 * Sends a fire-and-forget request to the auth warm-up endpoint to pre-warm connections.
 */
export function warmupAuth() {
  return apiClient.get('/auth/warmup', { timeout: 10000 }).catch(() => {});
}

/**
 * Validates credentials via authentication endpoint.
 * Implements a safe, single retry for infrastructure failures (502/503/504, network errors, 500 text/plain).
 * Never retries on credential or client errors (400/401/403/429).
 * Client-side timeout is configured to at least 25s (26s) to allow backend retry budget.
 */
export async function loginUser(email, password, { retryDelay = 300 } = {}) {
  const performLogin = () =>
    apiClient.post('/auth/login', { email, username: email, password }, { timeout: 26000 });

  let response;
  try {
    response = await performLogin();
  } catch (err) {
    if (isLoginRetryableError(err)) {
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
      try {
        response = await performLogin();
      } catch (retryErr) {
        // Only after the retry also failed: normalize 500 text/plain error
        if (
          retryErr.response?.status === 500 &&
          (typeof retryErr.response?.data === 'string' ||
           retryErr.response?.headers?.['content-type']?.includes('text/plain'))
        ) {
          retryErr.isProxyPlainTextError = true;
          if (typeof retryErr.response.data !== 'object' || retryErr.response.data === null) {
            retryErr.response.data = {
              error: "Can't reach the sign-in service. Please try again."
            };
          }
        }
        throw retryErr;
      }
    } else {
      throw err;
    }
  }

  if (response.data?.token) {
    setAuthToken(response.data.token);
  }
  return response.data;
}

/**
 * Logs out user, invalidating session in backend and clearing tokens.
 */
export async function logoutUser() {
  const response = await apiClient.post('/auth/logout');
  setAuthToken(null);
  setSelectedServerHeader(null);
  return response.data;
}

/**
 * Checks if current session is active and valid.
 */
export async function checkSession() {
  const response = await apiClient.get('/auth/me');
  return response.data;
}

/**
 * Retrieves authentication configuration (Ex. skipGatewayAuth, bypassUser, mockMode).
 */
export async function getAuthConfig() {
  const response = await apiClient.get('/auth/config');
  return response.data;
}

/**
 * Fetches available SAP entities from registry.
 */
export async function getEntities() {
  const response = await apiClient.get('/entities');
  return response.data?.entities || [];
}

/**
 * Fetches records for a specific SAP entity with pagination and filtering.
 * @param {string} entityKey
 * @param {object} options
 */
export async function getEntityRecords(entityKey, { from, to, top = 50, skip = 0, systemKey } = {}) {
  const params = {};
  if (from) params.from = from;
  if (to) params.to = to;
  if (top !== undefined) params.top = top;
  if (skip !== undefined) params.skip = skip;
  if (systemKey) params.systemKey = systemKey;

  const response = await apiClient.get(`/entities/${entityKey}`, { params });
  return response.data;
}

/**
 * Legacy helper: Fetches SAP Business Partners with optional ID range filter and pagination.
 * @param {object} options { from, to, top, skip }
 */
export async function getBusinessPartners(options = {}) {
  return getEntityRecords('businessPartner', options);
}

/**
 * Fetches available SAP system environments (DEV, QA, PROD).
 */
export async function getSystems() {
  const response = await apiClient.get('/systems');
  return response.data;
}

/**
 * Fetches the Error Knowledge Base catalogue with occurrence metrics.
 */
export async function getKnowledgeBase() {
  const response = await apiClient.get('/knowledge-base');
  return response.data;
}

/**
 * Creates a new Error Knowledge Base rule.
 */
export async function createKnowledgeBaseRule(rule) {
  const response = await apiClient.post('/knowledge-base', rule);
  return response.data;
}

/**
 * Updates an existing Error Knowledge Base rule.
 */
export async function updateKnowledgeBaseRule(id, updates) {
  const response = await apiClient.put(`/knowledge-base/${id}`, updates);
  return response.data;
}

/**
 * Deletes an Error Knowledge Base rule.
 */
export async function deleteKnowledgeBaseRule(id) {
  const response = await apiClient.delete(`/knowledge-base/${id}`);
  return response.data;
}

/**
 * Validates a Source / Reference BOM against SAP GUI (CS03) or mock data.
 * @param {object} params { material, plant, bomUsage, alternativeBom }
 * @returns {Promise<{ success: boolean, materialExists?: boolean, plantValid?: boolean, bomExists?: boolean, alternativeValid?: boolean, availableAlternatives?: string[], componentCount?: number, message: string, errorCode?: string }>}
 */
export async function validateSourceBom(params, config = {}) {
  const response = await apiClient.post('/bom/validate-source', params, config);
  return response.data;
}

/**
 * Validates a batch of BOM items against SAP via high-speed RFC.
 * @param {Array<object>} items
 * @returns {Promise<{ success: boolean, totalItems: number, validCount: number, warningCount: number, errorCount: number, results: Array<object> }>}
 */
export async function batchValidateBoms(items) {
  const response = await apiClient.post('/bom/batch-validate', { items });
  return response.data;
}

/**
 * Executes batch BOM copy sequentially via SAP RFC.
 * @param {Array<object>} items
 * @param {object} [options={ skipErrors: true }]
 * @returns {Promise<{ success: boolean, totalProcessed: number, successCount: number, failedCount: number, results: Array<object> }>}
 */
export async function batchCopyBoms(items, options = { skipErrors: true }) {
  const response = await apiClient.post('/bom/batch-copy', { items, ...options });
  return response.data;
}

/**
 * Downloads the official Excel template for Bulk BOM Copy.
 */
export async function downloadBomTemplate() {
  const response = await apiClient.get('/bom/template', {
    responseType: 'blob'
  });
  const url = window.URL.createObjectURL(new Blob([response.data]));
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', 'BOM_Copy_Template.xlsx');
  document.body.appendChild(link);
  link.click();
  link.parentNode.removeChild(link);
  window.URL.revokeObjectURL(url);
}

/**
 * Pre-flight validation for BOM Creation (Single or Bulk).
 * @param {object} payload { fileContent?: string, boms?: Array, bom?: object }
 */
export async function preflightCreateBoms(payload) {
  const response = await apiClient.post('/bom/create-preflight', payload);
  return response.data;
}

/**
 * Creates a single BOM in SAP with full header and component parameters.
 * @param {object} payload { bom: object, confirmText?: string, reason?: string }
 */
export async function createSingleBom(payload) {
  const response = await apiClient.post('/bom/create-single', payload);
  return response.data;
}

/**
 * Changes an existing BOM in SAP via CSAP_MAT_BOM_MAINTAIN.
 * @param {object} payload { material, plant, bomUsage, alternativeBom, changeNo, validFrom, header, items }
 */
export async function changeBom(payload) {
  const response = await apiClient.post('/bom/change', payload);
  return response.data;
}

/**
 * Executes sequential bulk creation of BOMs in SAP.
 * @param {object} payload { boms: Array, fileName?: string, confirmText?: string, reason?: string }
 */
export async function createBulkBoms(payload) {
  const response = await apiClient.post('/bom/create-bulk', payload);
  return response.data;
}

/**
 * Starts an asynchronous background job for BOM pre-flight, validation, or execution.
 * @param {object} payload { type, items, boms, fileContent, fileName, copyHierarchy, skipErrors, confirmText, reason }
 */
export async function startBomJob(payload, config = {}) {
  const response = await apiClient.post('/bom/jobs/start', payload, config);
  return response.data;
}

/**
 * Polls the current progress, status, and results of a background job.
 * @param {string} jobId
 */
export async function getBomJob(jobId) {
  const response = await apiClient.get(`/bom/jobs/${jobId}`);
  return response.data;
}

/**
 * Requests cancellation of an in-flight background job.
 * @param {string} jobId
 */
export async function cancelBomJob(jobId) {
  const response = await apiClient.post(`/bom/jobs/${jobId}/cancel`);
  return response.data;
}

/**
 * Checks if there is an active job running on the server for the current user.
 * @param {string} [serverId]
 */
export async function getActiveBomJob(serverId) {
  const params = serverId ? { server: serverId } : {};
  const response = await apiClient.get('/bom/jobs/active', { params });
  return response.data;
}

/**
 * Short list of the user's recent bulk BOM jobs on the selected server (no per-row results).
 */
export async function getRecentBomJobs(limit = 5, config = {}) {
  const response = await apiClient.get('/bom/jobs', { params: { summary: '1', limit }, ...config });
  return response.data?.jobs || [];
}

/**
 * The signed-in user's own activity trail (audit log), newest first.
 * @param {{ page?: number, pageSize?: number, status?: string, feature?: string, q?: string, startDate?: string, endDate?: string }} params
 */
export async function getMyActivity(params = {}, config = {}) {
  const response = await apiClient.get('/me/activity', { params, ...config });
  return response.data;
}

/**
 * Downloads the official Excel template for Create BOM (Bulk).
 */
export async function downloadCreateBomTemplate() {
  const response = await apiClient.get('/bom/create-template', {
    responseType: 'blob'
  });
  const url = window.URL.createObjectURL(new Blob([response.data]));
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', 'Create_BOM_Template.xlsx');
  document.body.appendChild(link);
  link.click();
  link.parentNode.removeChild(link);
  window.URL.revokeObjectURL(url);
}

/**
 * Fetches current SAP GUI or RFC session health and connectivity status.
 * @param {string} [serverId]
 * @returns {Promise<{ connected: boolean, status: string, system?: string, client?: string, user?: string, message?: string, code?: string, selectedSessionId?: string, sessions?: Array<object> }>}
 */
export async function getSapSessionStatus(serverId) {
  const sid = serverId || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('selected_server_id') : null);
  const config = sid ? { params: { serverId: sid }, headers: { 'x-sap-server-id': sid } } : {};
  const response = await apiClient.get('/sap/session-status', config);
  return response.data;
}

/**
 * Fetches all available SAP GUI sessions and active selection.
 * @param {string} [serverId]
 * @returns {Promise<{ success: boolean, selectedSessionId: string|null, selectedUser: string|null, sessions: Array<object>, status?: string, connected?: boolean }>}
 */
export async function getSapSessions(serverId) {
  const sid = serverId || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('selected_server_id') : null);
  const config = sid ? { params: { serverId: sid }, headers: { 'x-sap-server-id': sid } } : {};
  const response = await apiClient.get('/sap/sessions', config);
  return response.data;
}

/**
 * Selects an active SAP GUI session for all future SAP operations.
 * @param {string} sessionId
 * @returns {Promise<{ success: boolean, selectedSessionId: string, selectedUser: string, message: string, session?: object }>}
 */
export async function selectSapSession(sessionId) {
  const response = await apiClient.post('/sap/sessions/select', { sessionId });
  return response.data;
}

/**
 * Fast lightweight lookup of BOM alternatives via MAST + STKO (no component reads).
 * @param {object} params { material, plant, bomUsage }
 * @returns {Promise<{ success: boolean, bomExists?: boolean, material: string, plant: string, bomUsage: string, alternatives: Array, availableAlternatives: string[] }>}
 */
export async function getBomAlternatives(params) {
  const response = await apiClient.post('/bom/alternatives', params);
  return response.data;
}

/**
 * Validates a single Copy BOM (multi-level simulation) and returns the proposal for review.
 * Nothing is written to SAP. @param {object} formData Copy BOM form values
 */
export async function previewCopyBom(formData, config = {}) {
  const response = await apiClient.post('/bom/copy/preview', formData, config);
  return response.data;
}

/**
 * Runs a reviewed Copy BOM. Takes the BOM lock and is recorded in the activity log.
 * @param {object} payload { sourceMaterial, sourcePlant, targetMaterial, targetPlant, bomUsage, sourceAlternative, targetAlternative }
 */
export async function copyBom(payload, config = {}) {
  const response = await apiClient.post('/bom/copy', payload, config);
  return response.data;
}

/**
 * Read-only Fashion variant (size/colour deviation) rows of one BOM alternative.
 * @param {object} params { material, plant, bomUsage, alternativeBom }
 * @returns {Promise<{ isFashion: boolean|null, count: number, rows: Array<object> }>}
 */
export async function getBomVariants(params, config = {}) {
  const response = await apiClient.post('/bom/variants', params, config);
  return response.data;
}

/**
 * Cheap check returning variant item counts per POSNR for a BOM alternative.
 * @param {object} params { material, plant, bomUsage, alternativeBom }
 * @returns {Promise<{ isFashion: boolean, hasVariants: boolean, totalCount: number, itemCounts: object }>}
 */
export async function getItemVariantCounts(params, config = {}) {
  const response = await apiClient.post('/bom/variants/item-counts', params, config);
  return response.data;
}

/**
 * Whether the selected server is a SAP Fashion system (has variant data).
 * @returns {Promise<{ isFashion: boolean|null, canCopyVariants: boolean, reason: string }>}
 */
export async function getVariantCapability(config = {}) {
  const response = await apiClient.get('/bom/variant-capability', config);
  return response.data;
}

/**
 * Check whether the server supports variants and the header material has variants in SAP.
 * @param {object} params { material, plant }
 */
export async function checkHeaderVariants(params, config = {}) {
  const response = await apiClient.post('/bom/variants/header-check', params, config);
  return response.data;
}

/**
 * Deviation quantity matrix of one BOM item (component variants × header variants).
 * @param {object} params { material, plant, bomUsage, alternativeBom, item, component }
 */
export async function getVariantMatrix(params, config = {}) {
  const response = await apiClient.post('/bom/variants/matrix', params, config);
  return response.data;
}

/**
 * Test validation of variant deviation edits (IV_TEST='X' per item).
 * @param {object} params { material, plant, bomUsage, alternativeBom, items }
 */
export async function validateBomVariants(params, config = {}) {
  const response = await apiClient.post('/bom/variants/validate', params, config);
  return response.data;
}

/**
 * Save variant deviation quantities to SAP.
 * @param {object} params { material, plant, bomUsage, alternativeBom, items }
 */
export async function saveBomVariants(params, config = {}) {
  const response = await apiClient.post('/bom/variants/save', params, config);
  return response.data;
}

/**
 * Checks the BOM exists and returns the delete proposal for review.
 * @param {object} params { material, plant, bomUsage, alternativeBom }
 */
export async function previewDeleteBom(params, config = {}) {
  const response = await apiClient.post('/bom/delete/preview', params, config);
  return response.data;
}

/**
 * Deletes a reviewed BOM in SAP. Takes the BOM lock and is recorded in the activity log.
 * @param {object} params { material, plant, bomUsage, alternativeBom }
 */
export async function deleteBom(params, config = {}) {
  const response = await apiClient.post('/bom/delete', params, config);
  return response.data;
}

/**
 * Reads a BOM header and components via SAP RFC CSAP_MAT_BOM_READ.
 * @param {object} params { material, plant, bomUsage, alternativeBom }
 */
export async function readBom(params) {
  const response = await apiClient.post('/bom/read', params);
  return response.data;
}

/**
 * Explodes and returns full multi-level BOM hierarchy.
 * @param {object} params { material, plant, bomUsage, alternativeBom }
 */
export async function explodeBomHierarchy(params) {
  const response = await apiClient.post('/bom/hierarchy', params);
  return response.data;
}

/**
 * Reads back and strictly verifies the copied BOM hierarchy from SAP database.
 * @param {object} params
 */
export async function verifyCopiedBom(params) {
  const response = await apiClient.post('/bom/verify-copy', params);
  return response.data;
}

/**
 * Retrieves list of active SAP servers for the logged-in user.
 */
export async function getAvailableServers() {
  const response = await apiClient.get('/servers');
  const userServers = response.data?.servers ?? response.data;
  if (Array.isArray(userServers)) {
    return userServers;
  }
  return [];
}

/**
 * Retrieves list of enabled modules for a specific SAP server.
 */
export async function getServerModules(serverId) {
  if (!serverId) return [];
  const response = await apiClient.get(`/servers/${serverId}/modules`);
  return response.data?.modules || [];
}

/**
 * Retrieves global module list (admin gets all modules; non-admin gets permitted modules).
 */
export async function getAllModules() {
  const response = await apiClient.get('/modules');
  return response.data?.modules || [];
}

/**
 * ============================================================================
 * ADMIN MANAGEMENT API METHODS (Role: admin required)
 * ============================================================================
 */

export async function getAdminUsers() {
  const response = await apiClient.get('/admin/users');
  return response.data?.users || [];
}

export async function createAdminUser(userData) {
  const response = await apiClient.post('/admin/users', userData);
  return response.data;
}

export async function deleteAdminUser(id) {
  const response = await apiClient.delete(`/admin/users/${id}`);
  return response.data;
}

export async function getAdminServers() {
  const response = await apiClient.get('/admin/servers');
  return response.data?.servers || [];
}

export async function getAdminServersOverview() {
  const response = await apiClient.get('/admin/servers');
  return {
    servers: response.data?.servers || [],
    userServerCounts: response.data?.user_server_counts || []
  };
}

export async function createAdminServer(serverData) {
  const response = await apiClient.post('/admin/servers', serverData);
  return response.data?.server || response.data;
}

export async function updateAdminServer(id, serverData) {
  const response = await apiClient.put(`/admin/servers/${id}`, serverData);
  return response.data?.server || response.data;
}

export async function testAdminServerConnection(serverConfig, id = null) {
  const url = id ? `/admin/servers/${id}/test` : '/admin/servers/test-connection';
  const response = await apiClient.post(url, serverConfig);
  return response.data;
}

export async function getAdminServerAssignments(serverId) {
  const response = await apiClient.get(`/admin/servers/${serverId}/assignments`);
  return response.data?.assigned_users || [];
}

export async function saveAdminServerAssignments(serverId, userIds) {
  const response = await apiClient.put(`/admin/servers/${serverId}/assignments`, { user_ids: userIds });
  return response.data;
}

export async function revokeAdminServerAssignment(serverId, userId) {
  const response = await apiClient.delete(`/admin/servers/${serverId}/assignments/${userId}`);
  return response.data;
}

export async function clearAdminF4Cache(serverId = null) {
  const response = await apiClient.post('/admin/cache/clear', { serverId });
  return response.data;
}

export async function getAdminPoolStats() {
  const response = await apiClient.get('/admin/pool-stats');
  return response.data || {};
}

export async function deleteAdminServer(id) {
  const response = await apiClient.delete(`/admin/servers/${id}`);
  return response.data;
}

export async function adminUpdateServerStatus(id, is_disabled) {
  const response = await apiClient.patch(`/admin/servers/${id}/status`, { is_disabled });
  return response.data;
}

export async function adminAssignServerOwner(id, owner_id) {
  const response = await apiClient.patch(`/admin/servers/${id}/owner`, { owner_id });
  return response.data;
}

export async function getAdminPermissions() {
  const response = await apiClient.get('/admin/permissions');
  const perms = response.data?.permissions || [];
  perms.migrationPending = Boolean(response.data?.migrationPending);
  return perms;
}

export async function grantAdminPermission(permissionData) {
  const response = await apiClient.post('/admin/permissions', permissionData);
  return response.data;
}

export async function revokeAdminPermission(id) {
  const response = await apiClient.delete(`/admin/permissions/${id}`);
  return response.data;
}

/**
 * Changes password for currently authenticated user.
 */
export async function changeUserPassword(currentPassword, newPassword, confirmPassword) {
  const response = await apiClient.post('/auth/change-password', {
    currentPassword,
    newPassword,
    confirmPassword
  });
  return response.data;
}

/**
 * Sets new password for a user (Admin only).
 */
export async function adminSetUserPassword(userId, password, confirmPassword) {
  const response = await apiClient.post(`/admin/users/${userId}/password`, {
    password,
    confirmPassword
  });
  return response.data;
}

/**
 * Resets a user's password, sets must_change_password=true, and returns temporary password.
 */
export async function adminResetUserPassword(userId) {
  const response = await apiClient.post(`/admin/users/${userId}/reset-password`, {});
  return response.data;
}

/**
 * Disables or enables a user account (Admin only).
 */
export async function adminUpdateUserStatus(userId, isDisabled) {
  const response = await apiClient.patch(`/admin/users/${userId}/status`, { isDisabled });
  return response.data;
}

/**
 * Retrieves the global server allowlist rules (Admin only).
 */
export async function adminGetAllowlist() {
  const response = await apiClient.get('/admin/allowlist');
  const raw = response.data?.allowlist ?? response.data;
  return Array.isArray(raw) ? raw : [];
}

/**
 * Adds a new server allowlist rule (Admin only).
 */
export async function adminAddAllowlist(entry) {
  const response = await apiClient.post('/admin/allowlist', entry);
  return response.data?.entry ?? response.data;
}

/**
 * Deletes a server allowlist rule (Admin only).
 */
export async function adminDeleteAllowlist(id) {
  const response = await apiClient.delete(`/admin/allowlist/${id}`);
  return response.data;
}

/**
 * Searches SAP materials by description or number with optional plant, type and BOM checks.
 */
export async function searchMaterials(
  { query = '', plant, limit = 100, mtart, checkBom = false, bomUsage = '1', mode },
  options = {}
) {
  const params = { q: query, limit };
  if (plant) params.plant = plant;
  if (mtart) params.mtart = mtart;
  if (checkBom) params.checkBom = checkBom;
  if (bomUsage) params.bomUsage = bomUsage;
  if (mode) params.mode = mode;
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/materials/search', config);
  return response.data;
}

/**
 * Fetches full master detail and plant extension status for a single material.
 */
export async function getMaterialDetail(matnr, { plant, bomUsage = '1' } = {}, options = {}) {
  const params = {};
  if (plant) params.plant = plant;
  if (bomUsage) params.bomUsage = bomUsage;
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get(`/materials/${encodeURIComponent(matnr)}`, config);
  return response.data;
}

/**
 * Fetches SAP plant definitions from T001W with optional filtering, material extension check, and manual refresh.
 */
export async function getPlants({ q, material, refresh } = {}, options = {}) {
  const params = {};
  if (q) params.q = q;
  if (material) params.material = material;
  if (refresh) params.refresh = refresh;
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/plants', config);
  return response.data;
}

/**
 * Fetches SAP storage location definitions from T001L with optional plant and text query filtering.
 */
export async function getStorageLocations({ plant, q, refresh } = {}, options = {}) {
  const params = {};
  if (plant) params.plant = plant;
  if (q) params.q = q;
  if (refresh) params.refresh = refresh;
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/storage-locations', config);
  return response.data;
}

/**
 * Fetches SAP BOM Usage definitions from T416/T416T with relevancy indicators and texts.
 */
export async function getBomUsages({ lang, refresh } = {}, options = {}) {
  const params = {};
  if (lang) params.lang = lang;
  if (refresh) params.refresh = refresh;
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/bom-usages', config);
  return response.data;
}

/**
 * Fetch BOM statuses (T415S / T415T) with caching and language support.
 */
export async function getBomStatuses({ lang, refresh } = {}, options = {}) {
  const params = {};
  if (lang) params.lang = lang;
  if (refresh) params.refresh = refresh;
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/bom-statuses', config);
  return response.data;
}

/**
 * Fetch BOM item categories (T418 / T418T) with caching and language support.
 */
export async function getBomItemCategories({ lang, refresh } = {}, options = {}) {
  const params = {};
  if (lang) params.lang = lang;
  if (refresh) params.refresh = refresh;
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/bom-item-categories', config);
  return response.data;
}

/**
 * Searches SAP materials using a specific Restrict Value Range option (tab).
 */
export async function searchMaterialsByOption(
  { tab, fields = {}, maxRows = 500, noRestriction = false },
  options = {}
) {
  const config = {};
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.post(
    '/materials/search-by-option',
    { tab, fields, maxRows, noRestriction },
    config
  );
  return response.data;
}

/**
 * Fetches the ordered list of 34 SAP search help options with field metadata.
 */
export async function getSearchHelpOptions(options = {}) {
  const config = {};
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/materials/search-options', config);
  return response.data;
}

/**
 * ============================================================================
 * ADMIN ACTIVITY LOGS & ERROR REPORTING
 * ============================================================================
 */

/**
 * Fetches paginated audit logs for administrators.
 */
export async function getAuditLogs(params = {}, options = {}) {
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/admin/logs/audit', config);
  return response.data;
}

/**
 * Fetches paginated error logs for administrators.
 */
export async function getErrorLogs(params = {}, options = {}) {
  const config = { params };
  if (options?.signal) config.signal = options.signal;
  const response = await apiClient.get('/admin/logs/errors', config);
  return response.data;
}

/**
 * Fetches single audit or error log entry details by ID.
 */
export async function getLogDetail(type, id) {
  const response = await apiClient.get(`/admin/logs/${type}/${id}`);
  return response.data;
}

/**
 * Exports audit or error logs as a CSV Blob.
 */
export async function exportLogsCsv(type, params = {}) {
  const response = await apiClient.get(`/admin/logs/${type}/export`, {
    params,
    responseType: 'blob'
  });
  return response.data;
}

/**
 * Reports uncaught client-side or React errors to the server.
 */
export async function reportClientError(errorData = {}) {
  try {
    const response = await apiClient.post('/logs/client-error', errorData);
    return response.data;
  } catch (err) {
    console.warn('[reportClientError] Failed to report error to server:', err.message);
    return null;
  }
}

// ============================================================================
// My SAP Servers (Owner-Scoped)
// ============================================================================

export async function getMyServers() {
  const response = await apiClient.get('/servers');
  return response.data?.servers || [];
}

export async function createMyServer(serverData) {
  const response = await apiClient.post('/servers', serverData);
  return response.data?.server;
}

export async function updateMyServer(id, serverData) {
  const response = await apiClient.put(`/servers/${id}`, serverData);
  return response.data?.server;
}

export async function deleteMyServer(id) {
  const response = await apiClient.delete(`/servers/${id}`);
  return response.data;
}

export async function setMyDefaultServer(id) {
  const response = await apiClient.post(`/servers/${id}/default`);
  return response.data?.server;
}

export async function testServerConnection(serverConfig, id = null) {
  const url = id ? `/servers/${id}/test` : '/servers/test-connection';
  const response = await apiClient.post(url, serverConfig);
  return response.data;
}

export default apiClient;



