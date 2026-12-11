import { getMaterialDetail, getPlants, getBomStatuses, getBomItemCategories } from './api';
import { validateField } from '@shared/fieldRules.js';

// In-memory cache for existence checks:
// Key: `${serverId}:${kind}:${cleanValue}` -> { valid: boolean, error: string | null, neutralHint?: string }
const validationCache = new Map();

// In-flight promises to avoid duplicate requests (coalescing)
const inFlightRequests = new Map();

// Catalog promise caches per server (and per language for DDIC text-joined lists)
const plantsPromiseCache = new Map();
const bomStatusPromiseCache = new Map();
const itemCategoryPromiseCache = new Map();

function getDefaultUiLang() {
  if (typeof navigator !== 'undefined' && navigator.language) {
    return String(navigator.language).slice(0, 2).toUpperCase() || 'EN';
  }
  return 'EN';
}

export function getActiveServerId() {
  if (typeof localStorage !== 'undefined') {
    return localStorage.getItem('selected_server_id') || null;
  }
  return null;
}

/**
 * Clears cached validation results for a specific server or all servers.
 */
export function clearValidationCache(serverId) {
  if (!serverId) {
    validationCache.clear();
    inFlightRequests.clear();
    plantsPromiseCache.clear();
    bomStatusPromiseCache.clear();
    itemCategoryPromiseCache.clear();
    return;
  }
  for (const key of validationCache.keys()) {
    if (key.startsWith(`${serverId}:`)) {
      validationCache.delete(key);
    }
  }
  for (const key of inFlightRequests.keys()) {
    if (key.startsWith(`${serverId}:`)) {
      inFlightRequests.delete(key);
    }
  }
  plantsPromiseCache.delete(serverId);
  for (const key of bomStatusPromiseCache.keys()) {
    if (key.startsWith(`${serverId}:`)) bomStatusPromiseCache.delete(key);
  }
  for (const key of itemCategoryPromiseCache.keys()) {
    if (key.startsWith(`${serverId}:`)) itemCategoryPromiseCache.delete(key);
  }
}

// Automatically clear validation cache when the SAP server is changed
if (typeof window !== 'undefined') {
  window.addEventListener('sap-server-changed', (e) => {
    const sid = e.detail?.serverId;
    clearValidationCache(sid);
  });
}

/**
 * Determines if an error from SAP is transient/busy/unavailable/timeout.
 * In these cases, we must NOT show "not valid".
 */
export function isSapBusyOrUnavailable(err) {
  if (!err) return false;
  const status = err.response?.status;
  const code = err.response?.data?.code || err.code;
  const msg = (err.response?.data?.message || err.message || '').toLowerCase();

  if (status === 503 || status === 504) return true;
  if ([
    'SERVER_BUSY',
    'SERVER_UNAVAILABLE',
    'TIMEOUT',
    'SAP_UNREACHABLE',
    'SAP_COMMUNICATION_FAILURE'
  ].includes(code)) {
    return true;
  }
  if (
    msg.includes('busy') ||
    msg.includes('timeout') ||
    msg.includes('unreachable') ||
    msg.includes('circuit breaker')
  ) {
    return true;
  }
  if (err.code === 'ECONNABORTED' || msg.includes('network error')) {
    return true;
  }
  return false;
}

/**
 * Instant format validation check using shared fieldRules.js.
 * Returns { valid: boolean, error: string | null }
 */
export function validateFieldFormat(fieldKey, value, isRequired = false) {
  return validateField(fieldKey, value, isRequired);
}

/**
 * Asynchronously checks existence against SAP read-only lookups.
 * Safe against server busy / timeout, incorporates coalescing and per-server caching.
 *
 * @param {object} params
 * @param {'material'|'component'|'plant'} params.kind
 * @param {string} params.value
 * @param {string} [params.plant]
 * @param {string} [params.serverId]
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{ valid: boolean, error: string | null, neutralHint?: string }>}
 */
// An existence check is only a helpful early hint. It must never hold up the action the user clicked:
// a request that does not answer within this time is dropped and treated as "could not verify now".
const EXISTENCE_CHECK_TIMEOUT_MS = 12000;

function withCheckTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Existence check timed out');
      err.code = 'CHECK_TIMEOUT';
      reject(err);
    }, EXISTENCE_CHECK_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const isCheckTimeout = (err) => err?.code === 'CHECK_TIMEOUT';

export async function checkFieldExistence({ kind, value, plant, lang, serverId, signal }) {
  const cleanVal = String(value || '').trim().toUpperCase();
  if (!cleanVal) {
    return { valid: true, error: null };
  }

  const effectiveLang = String(lang || getDefaultUiLang()).trim().toUpperCase() || 'EN';
  const currentServerId = serverId || getActiveServerId();
  const cacheKey = (kind === 'bomStatus' || kind === 'itemCategory')
    ? `${currentServerId}:${kind}:${effectiveLang}:${cleanVal}`
    : `${currentServerId}:${kind}:${cleanVal}`;

  if (validationCache.has(cacheKey)) {
    return validationCache.get(cacheKey);
  }

  if (inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey);
  }

  const checkPromise = (async () => {
    try {
      if (kind === 'material' || kind === 'component') {
        try {
          const detail = await withCheckTimeout(getMaterialDetail(
            cleanVal,
            { plant: plant ? String(plant).trim().toUpperCase() : undefined },
            { signal }
          ));
          const matData = detail?.data || detail;
          const meins = matData?.meins || matData?.MEINS || matData?.baseUnit || '';
          const res = { valid: true, error: null, detail: matData, meins };
          validationCache.set(cacheKey, res);
          return res;
        } catch (err) {
          if (signal?.aborted) return { valid: true, error: null, meins: '' };
          if (isCheckTimeout(err) || isSapBusyOrUnavailable(err)) {
            // Safety: If SAP is busy/unreachable/timeout, do NOT show "not valid"
            return { valid: true, error: null, neutralHint: 'Could not verify now', meins: '' };
          }
          if (
            err.response?.status === 404 ||
            err.response?.data?.code === 'NOT_FOUND' ||
            err.message?.toLowerCase().includes('not found')
          ) {
            const res = { valid: false, error: 'Material not valid', meins: '' };
            validationCache.set(cacheKey, res);
            return res;
          }
          // Any other failure (server error, network) says nothing about the material:
          // never mark it "not valid", and do not remember the result, so the next try asks again.
          return { valid: true, error: null, neutralHint: 'Could not verify now', meins: '' };
        }
      } else if (kind === 'plant') {
        try {
          let plants = [];
          if (!plantsPromiseCache.has(currentServerId)) {
            const pPromise = getPlants({}, { signal })
              .then((res) => res?.data || [])
              .catch((e) => {
                plantsPromiseCache.delete(currentServerId);
                throw e;
              });
            plantsPromiseCache.set(currentServerId, pPromise);
          }
          plants = await withCheckTimeout(plantsPromiseCache.get(currentServerId));

          const found = Array.isArray(plants) && plants.some(
            (p) => String(p.werks || '').trim().toUpperCase() === cleanVal
          );
          if (found) {
            const res = { valid: true, error: null };
            validationCache.set(cacheKey, res);
            return res;
          } else {
            const res = { valid: false, error: 'Plant not valid' };
            validationCache.set(cacheKey, res);
            return res;
          }
        } catch (err) {
          if (signal?.aborted) return { valid: true, error: null };
          if (isCheckTimeout(err)) {
            // Drop the stuck plant-list request so the next attempt starts a fresh one
            plantsPromiseCache.delete(currentServerId);
            return { valid: true, error: null, neutralHint: 'Could not verify now' };
          }
          // A failed plant-list request says nothing about the plant: do not mark it "not valid"
          // and do not remember the result (the list request was already dropped from its cache).
          return { valid: true, error: null, neutralHint: 'Could not verify now' };
        }
      } else if (kind === 'bomStatus' || kind === 'itemCategory') {
        const isStatus = kind === 'bomStatus';
        const listCache = isStatus ? bomStatusPromiseCache : itemCategoryPromiseCache;
        const fetchCatalog = isStatus ? getBomStatuses : getBomItemCategories;
        const invalidMsg = isStatus ? 'BOM status not valid' : 'Item category not valid';
        const listCacheKey = `${currentServerId}:${effectiveLang}`;

        try {
          if (!listCache.has(listCacheKey)) {
            const cPromise = fetchCatalog({ lang: effectiveLang }, { signal })
              .then((res) => res?.data || [])
              .catch((e) => {
                listCache.delete(listCacheKey);
                throw e;
              });
            listCache.set(listCacheKey, cPromise);
          }
          const entries = await withCheckTimeout(listCache.get(listCacheKey));
          const found = Array.isArray(entries) && entries.some((item) => {
            const rawCode = String(item?.code ?? item?.stlst ?? item?.postp ?? '').trim().toUpperCase();
            return rawCode === cleanVal;
          });
          const res = found ? { valid: true, error: null } : { valid: false, error: invalidMsg };
          validationCache.set(cacheKey, res);
          return res;
        } catch (err) {
          if (signal?.aborted) return { valid: true, error: null };
          if (isCheckTimeout(err)) listCache.delete(listCacheKey);
          return { valid: true, error: null, neutralHint: 'Could not verify now' };
        }
      }

      return { valid: true, error: null };
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  })();

  inFlightRequests.set(cacheKey, checkPromise);
  return checkPromise;
}
