import { formatRfcTableOptions, assertResolvedServer } from './sapRfcClient.js';
import { runSearchRfc } from './searchRfcClient.js';
import { parseRfcRows } from './materialSearchService.js';
import { sanitizeSapLanguage } from './bomUsageService.js';
import { f4CacheService } from './f4CacheService.js';

/**
 * Config-driven SAP DDIC F4 value-help definitions (check table + text table + language key).
 * Verified against SAP DDIC (DD03L / DD08L):
 *  - STKO-STLST -> check table T415S, text table T415T (SPRAS, STTXT)
 *  - STPO-POSTP -> check table T418, text table T418T (SPRAS, PTEXT)
 */
export const VALUE_HELP_CONFIGS = Object.freeze({
  bomStatus: Object.freeze({
    key: 'bomStatus',
    title: 'BOM Status',
    codeTable: 'T415S',
    codeField: 'STLST',
    textTable: 'T415T',
    textField: 'STTXT',
    languageField: 'SPRAS',
    codeLength: 2,
    lookupType: 'bomStatuses'
  }),
  itemCategory: Object.freeze({
    key: 'itemCategory',
    title: 'Item Category',
    codeTable: 'T418',
    codeField: 'POSTP',
    textTable: 'T418T',
    textField: 'PTEXT',
    languageField: 'SPRAS',
    codeLength: 1,
    lookupType: 'itemCategories'
  })
});

let mockValueHelpTables = null;
let mockValueHelpError = null;

/**
 * Test hook (mock mode only): supplies mock SAP table contents keyed by table name
 * (e.g. { T415S: [{ STLST: '01' }], T415T: [{ STLST: '01', SPRAS: 'E', STTXT: 'Active' }] }).
 */
export function setMockValueHelpTables(tables) {
  mockValueHelpTables = tables ? JSON.parse(JSON.stringify(tables)) : null;
}

/**
 * Test hook (mock mode only): injects a simulated SAP RFC error.
 */
export function setMockValueHelpError(err) {
  mockValueHelpError = err || null;
}

export function resetMockValueHelp() {
  mockValueHelpTables = null;
  mockValueHelpError = null;
}

function readFromMockTables(cfg, sapLang) {
  if (mockValueHelpError) {
    throw mockValueHelpError instanceof Error ? mockValueHelpError : new Error(String(mockValueHelpError));
  }
  if (!mockValueHelpTables) {
    return { codeRows: [], textRows: [], hasMockTables: false };
  }
  const codeRows = Array.isArray(mockValueHelpTables[cfg.codeTable])
    ? mockValueHelpTables[cfg.codeTable]
    : [];
  const rawTextRows = Array.isArray(mockValueHelpTables[cfg.textTable])
    ? mockValueHelpTables[cfg.textTable]
    : [];
  const textRows = rawTextRows.filter((r) => {
    const rowLang = r?.[cfg.languageField];
    return !rowLang || String(rowLang).trim().toUpperCase() === sapLang;
  });
  return { codeRows, textRows, hasMockTables: true };
}

function normalizeMergedEntries(cfg, codeRows = [], textRows = []) {
  const textMap = new Map();
  for (const row of textRows) {
    const code = String(row?.[cfg.codeField] ?? '').trim().toUpperCase();
    if (!code) continue;
    const text = String(row?.[cfg.textField] ?? '').trim();
    if (text && !textMap.has(code)) {
      textMap.set(code, text);
    }
  }

  const seen = new Set();
  const entries = [];
  for (const row of codeRows) {
    const code = String(row?.[cfg.codeField] ?? '').trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const description = textMap.get(code) || '';
    entries.push({
      code,
      description,
      [cfg.codeField.toLowerCase()]: code,
      [cfg.textField.toLowerCase()]: description
    });
  }

  // Defensive fallback if check table was empty/unreadable while text table returned entries
  if (entries.length === 0 && textRows.length > 0) {
    for (const row of textRows) {
      const code = String(row?.[cfg.codeField] ?? '').trim().toUpperCase();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      const description = String(row?.[cfg.textField] ?? '').trim();
      entries.push({
        code,
        description,
        [cfg.codeField.toLowerCase()]: code,
        [cfg.textField.toLowerCase()]: description
      });
    }
  }

  entries.sort((a, b) => a.code.localeCompare(b.code));
  return entries;
}

/**
 * Generic SAP value-help lookup driven by VALUE_HELP_CONFIGS[fieldKey].
 * Caches per serverId + SAP language via f4CacheService; never caches errors.
 */
export async function lookupGenericValueHelp({
  fieldKey,
  server,
  lang = 'EN',
  refresh = false,
  signal,
  timeoutMs,
  client = null
} = {}) {
  const cfg = VALUE_HELP_CONFIGS[fieldKey];
  if (!cfg) {
    const err = new Error(`Unknown value-help field key: ${fieldKey}`);
    err.status = 400;
    throw err;
  }

  assertResolvedServer(server, `lookupGenericValueHelp:${fieldKey}`, client);
  const serverId = server?.id || server?.ashost || 'mock_server';
  const sapLang = sanitizeSapLanguage(lang || server?.lang);
  const shouldRefresh = refresh === true || refresh === 'true';

  if (shouldRefresh) {
    f4CacheService.clear(serverId);
  }

  const isMock =
    !client && (
      process.env.USE_MOCK_SAP === 'true' ||
      process.env.NODE_ENV === 'test' ||
      server?.is_mock ||
      server?.system_type === 'MOCK' ||
      !server?.ashost
    );

  let fetchedFresh = false;

  const result = await f4CacheService.fetchWithCache({
    serverId,
    lookupType: cfg.lookupType,
    query: sapLang,
    signal,
    timeoutMs,
    fetchFn: async () => {
      fetchedFresh = true;
      let missingWarning = null;

      if (isMock) {
        const { codeRows, textRows, hasMockTables } = readFromMockTables(cfg, sapLang);
        const entries = normalizeMergedEntries(cfg, codeRows, textRows);
        return {
          success: true,
          fieldKey: cfg.key,
          codeTable: cfg.codeTable,
          textTable: cfg.textTable,
          lang: sapLang,
          data: entries,
          count: entries.length,
          cached: false,
          source: hasMockTables ? 'sap' : 'mock'
        };
      }

      const runWithClient = async (rfcClient) => {
        let codeRows = [];
        let textRows = [];
        let codeErr = null;

        try {
          const codeRes = await rfcClient.call('RFC_READ_TABLE', {
            QUERY_TABLE: cfg.codeTable,
            DELIMITER: '|',
            OPTIONS: [],
            FIELDS: [{ FIELDNAME: cfg.codeField }],
            DATA: [],
            ROWCOUNT: 500
          });
          codeRows = parseRfcRows(codeRes);
        } catch (err) {
          codeErr = err;
        }

        try {
          const textRes = await rfcClient.call('RFC_READ_TABLE', {
            QUERY_TABLE: cfg.textTable,
            DELIMITER: '|',
            OPTIONS: formatRfcTableOptions(`${cfg.languageField} = '${sapLang}'`),
            FIELDS: [
              { FIELDNAME: cfg.codeField },
              { FIELDNAME: cfg.textField }
            ],
            DATA: [],
            ROWCOUNT: 500
          });
          textRows = parseRfcRows(textRes);
        } catch (errTxt) {
          if (codeErr) {
            throw codeErr;
          }
          missingWarning = `Text table ${cfg.textTable} could not be read: ${errTxt.message}`;
        }

        if (codeErr && textRows.length === 0) {
          throw codeErr;
        }

        const entries = normalizeMergedEntries(cfg, codeRows, textRows);
        return {
          success: true,
          fieldKey: cfg.key,
          codeTable: cfg.codeTable,
          textTable: cfg.textTable,
          lang: sapLang,
          data: entries,
          count: entries.length,
          cached: false,
          source: 'sap',
          ...(missingWarning ? { warning: missingWarning } : {})
        };
      };

      if (client) {
        return runWithClient(client);
      }
      return runSearchRfc({ server, signal, timeoutMs }, runWithClient);
    }
  });

  if (!fetchedFresh && result && result.cached === false) {
    return { ...result, cached: true };
  }
  return result;
}

export async function getBomStatuses(options = {}) {
  return lookupGenericValueHelp({ fieldKey: 'bomStatus', ...options });
}

export async function getItemCategories(options = {}) {
  return lookupGenericValueHelp({ fieldKey: 'itemCategory', ...options });
}
