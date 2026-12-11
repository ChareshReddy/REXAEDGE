/**
 * ============================================================================
 * BOM VARIANT (FASHION DEVIATION QUANTITY) SERVICE
 *
 * SAP Fashion Management keeps size/colour deviation quantities of a BOM in
 * FSH_BOM_VD (keyed by BOM number STLNR + item node STLKN).
 *
 * Two custom remote-enabled RFC functions manage variant data:
 *  - SAP_BOM_VARIANT_READ_FUNCTION (default ZRFC_BOM_VARIANT_QTY)
 *  - SAP_BOM_VARIANT_SAVE_FUNCTION (default ZRFC_BOM_VARIANT_QTY_SAVE)
 * ============================================================================
 */
import {
  getSapConnectionPool,
  RFC_PRIORITY,
  registerRfcInterface,
  registerMockRfcInterceptor
} from './sapConnectionPool.js';
import { formatRfcTableOptions, toSapMatnr } from './sapRfcClient.js';
import { bomLockService } from './bomLockService.js';
import { auditLogger } from './auditLog.js';
import { sortVariantRows } from '../../shared/bomItemUtils.js';

const CAPABILITY_TTL_MS = 30 * 60 * 1000;
const UNKNOWN_TTL_MS = 2 * 60 * 1000;
const STANDARD_WRITER = 'FSH_MAINTAIN_BOM';

const capabilityCache = new Map(); // serverKey -> { value, expiresAt }

export function getVariantReadFunctionName() {
  const name = String(process.env.SAP_BOM_VARIANT_READ_FUNCTION || 'ZRFC_BOM_VARIANT_QTY').trim().toUpperCase();
  return /^[YZ][A-Z0-9_/]{1,29}$/.test(name) ? name : 'ZRFC_BOM_VARIANT_QTY';
}

export function getVariantSaveFunctionName() {
  const name = String(process.env.SAP_BOM_VARIANT_SAVE_FUNCTION || 'ZRFC_BOM_VARIANT_QTY_SAVE').trim().toUpperCase();
  return /^[YZ][A-Z0-9_/]{1,29}$/.test(name) ? name : 'ZRFC_BOM_VARIANT_QTY_SAVE';
}

/**
 * Normalize SAP quantity string (supports both leading "-" and SAP trailing "-" like "0.405-").
 */
export function normalizeVariantQtyStr(val) {
  let s = String(val ?? '').trim().replace(/,/g, '.');
  if (!s) return '';
  if (/^[^-].*-$/.test(s)) {
    s = `-${s.slice(0, -1).trim()}`;
  }
  return s;
}

/**
 * Parse a variant quantity string (leading or SAP trailing minus) into a finite number (or NaN).
 */
export function parseVariantQty(val) {
  const s = normalizeVariantQtyStr(val);
  if (!s) return NaN;
  return parseFloat(s);
}

export function getVariantWrapperName() {
  const name = String(process.env.SAP_BOM_VARIANT_FUNCTION || '').trim().toUpperCase();
  return /^[YZ][A-Z0-9_/]{1,29}$/.test(name) ? name : null;
}

// ---------------------------------------------------------------------------
// Mock support (USE_MOCK_SAP=true) & Test Hooks
// ---------------------------------------------------------------------------
const mockVariantRows = new Map(); // "MAT|PLANT|USAGE|ALT" -> rows
const mockGenericVariants = new Map(); // "MAT|PLANT" -> { characteristics, variants } | null
let mockCapabilityConfig = null;
const mockTestHooks = {
  saveErrors: new Map(), // posnr -> { type, message, testOnly }
  readBackMismatches: new Map(), // posnr -> true
  readError: null, // { type, message }
  readWarning: null // { message }
};

function mockKey(material, plant, bomUsage, alternative) {
  return [
    String(material || '').trim().toUpperCase(),
    String(plant || '').trim().toUpperCase(),
    String(bomUsage || '1').trim(),
    String(alternative || '1').trim().replace(/^0+(?=\d)/, '')
  ].join('|');
}

/** Test helper: define the variant rows a mock BOM alternative has. */
export function setMockVariantRows(material, plant, bomUsage, alternative, rows = []) {
  mockVariantRows.set(mockKey(material, plant, bomUsage, alternative), JSON.parse(JSON.stringify(rows)));
}

export function getMockVariantRows(material, plant, bomUsage, alternative) {
  return mockVariantRows.get(mockKey(material, plant, bomUsage, alternative)) || [];
}

export function setMockVariantCapability(config) {
  mockCapabilityConfig = config ? { ...config } : null;
  capabilityCache.clear();
}

export function resetMockVariantCapability() {
  mockCapabilityConfig = null;
  capabilityCache.clear();
}

export function setMockVariantError({ item, message = 'Variant save failed', type = 'E', testOnly = false } = {}) {
  const key = item ? String(item).trim().replace(/^0+(?=\d)/, '') : '*';
  mockTestHooks.saveErrors.set(key, { type, message, testOnly });
}

export function setMockVariantReadBackMismatch({ item, mismatch = true } = {}) {
  const key = item ? String(item).trim().replace(/^0+(?=\d)/, '') : '*';
  if (mismatch) {
    mockTestHooks.readBackMismatches.set(key, true);
  } else {
    mockTestHooks.readBackMismatches.delete(key);
  }
}

export function setMockVariantReadError({ message = 'Read error', type = 'E' } = {}) {
  mockTestHooks.readError = { message, type };
}

export function setMockVariantWarning({ message = 'Variant warning' } = {}) {
  mockTestHooks.readWarning = { message };
}

/** Test helper: configure generic variants (or null for plain material) for a material in mock mode. */
export function setMockGenericVariants(material, plant = '*', data = null) {
  const k = `${String(material || '').trim().toUpperCase().replace(/^0+(?=\d)/, '')}|${String(plant || '*').trim().toUpperCase()}`;
  mockGenericVariants.set(k, data === null ? null : JSON.parse(JSON.stringify(data)));
}

export function clearMockVariantRows() {
  mockVariantRows.clear();
  mockGenericVariants.clear();
  capabilityCache.clear();
  mockCapabilityConfig = null;
  mockTestHooks.saveErrors.clear();
  mockTestHooks.readBackMismatches.clear();
  mockTestHooks.readError = null;
  mockTestHooks.readWarning = null;
}

export function handleMockRfcRead(args = {}) {
  if (mockTestHooks.readError) {
    return {
      ET_VAR_QTY: [],
      ET_RETURN: [
        {
          TYPE: mockTestHooks.readError.type || 'E',
          ID: '29',
          NUMBER: '043',
          MESSAGE: mockTestHooks.readError.message || 'No display authorization (C_STUE_WRK)'
        }
      ]
    };
  }

  const matnr = String(args.IV_MATNR || '').trim().toUpperCase();
  const werks = String(args.IV_WERKS || '').trim().toUpperCase();
  const stlan = String(args.IV_STLAN || '1').trim();
  const stlal = String(args.IV_STLAL || '1').trim().replace(/^0+(?=\d)/, '');
  const posnr = String(args.IV_POSNR || '').trim().replace(/^0+(?=\d)/, '');
  const idnrk = String(args.IV_IDNRK || '').trim().toUpperCase().replace(/^0+(?=\d)/, '');

  const key = mockKey(matnr, werks, stlan, stlal);
  const rows = mockVariantRows.get(key) || [];

  const filtered = rows.filter((r) => {
    const itemNum = String(r.item || r.posnr || '').replace(/^0+(?=\d)/, '');
    const compNum = String(r.idnrk || r.component || '').toUpperCase().replace(/^0+(?=\d)/, '');
    const compVarNum = String(r.comp_var_matnr || r.compVariant || '').toUpperCase().replace(/^0+(?=\d)/, '');
    const itemMatch = !posnr || itemNum === posnr;
    const compMatch = !idnrk || compNum === idnrk || compVarNum === idnrk || compNum.startsWith(idnrk);
    return itemMatch && compMatch;
  });

  const etVarQty = filtered.map((r) => {
    const realComp = String(r.idnrk || r.component || idnrk).replace(/^0+(?=\d)/, '');
    const compVar = String(r.comp_var_matnr || r.compVariant || r.component || realComp).replace(/^0+(?=\d)/, '');
    return {
      MATNR: matnr,
      VARIANT_MATNR: r.variant || r.variant_matnr || `${matnr}-VAR`,
      POSNR: String(r.item || r.posnr || posnr).padStart(4, '0'),
      IDNRK: realComp,
      COMP_VAR_MATNR: compVar,
      BASE_MENGE: r.baseMenge || r.base_menge || '1.000',
      DEV_MENGE: r.quantity !== undefined ? String(r.quantity) : (r.dev_menge !== undefined ? String(r.dev_menge) : '1.000'),
      MEINS: r.unit || r.meins || 'PC',
      CHAR_VALUES: r.charValues || r.char_values || '',
      COMP_CHAR_VALUES: r.compCharValues || r.comp_char_values || ''
    };
  });

  const etReturn = [];
  if (mockTestHooks.readWarning) {
    etReturn.push({
      TYPE: 'W',
      ID: '29',
      NUMBER: '001',
      MESSAGE: mockTestHooks.readWarning.message || 'Variant warning'
    });
  }

  return { ET_VAR_QTY: etVarQty, ET_RETURN: etReturn };
}

export function handleMockRfcSave(args = {}) {
  const isTest = String(args.IV_TEST || '').toUpperCase() === 'X';
  const posnr = String(args.IV_POSNR || '').trim();
  const cleanPosnr = posnr.replace(/^0+(?=\d)/, '');
  const idnrk = String(args.IV_IDNRK || '').trim();
  const matnr = String(args.IV_MATNR || '').trim().toUpperCase();
  const werks = String(args.IV_WERKS || '').trim().toUpperCase();
  const stlan = String(args.IV_STLAN || '1').trim();
  const stlal = String(args.IV_STLAL || '1').trim().replace(/^0+(?=\d)/, '');

  const itemErr = mockTestHooks.saveErrors.get(cleanPosnr) || mockTestHooks.saveErrors.get('*');
  if (itemErr) {
    if (!itemErr.testOnly || isTest) {
      return {
        ET_RETURN: [
          {
            TYPE: itemErr.type || 'E',
            ID: 'ZVAR',
            NUMBER: '001',
            MESSAGE: itemErr.message || `Validation error for item ${posnr}`
          }
        ]
      };
    }
  }

  if (isTest) {
    return {
      ET_RETURN: [
        { TYPE: 'S', ID: 'ZVAR', NUMBER: '000', MESSAGE: `Validation successful for item ${posnr}.` }
      ]
    };
  }

  const key = mockKey(matnr, werks, stlan, stlal);
  const rows = mockVariantRows.get(key) || [];
  const itVarQty = args.IT_VAR_QTY || [];

  if (mockTestHooks.readBackMismatches.has(cleanPosnr) || mockTestHooks.readBackMismatches.has('*')) {
    return {
      ET_RETURN: [
        { TYPE: 'S', ID: 'ZVAR', NUMBER: '000', MESSAGE: `Saved item ${posnr}` }
      ]
    };
  }

  for (const newRow of itVarQty) {
    const vMatnr = newRow.VARIANT_MATNR || newRow.variant_matnr || newRow.variant;
    const cvMatnr = newRow.COMP_VAR_MATNR || newRow.comp_var_matnr || newRow.compVariant || newRow.idnrk || idnrk;
    const realIdnrk = String(newRow.IDNRK || idnrk).replace(/^0+(?=\d)/, '');
    const qty = newRow.DEV_MENGE ?? newRow.dev_menge ?? newRow.quantity;
    const unit = newRow.MEINS ?? newRow.meins ?? newRow.unit ?? 'PC';

    const existingIdx = rows.findIndex((r) =>
      String(r.item || r.posnr).replace(/^0+(?=\d)/, '') === cleanPosnr &&
      (r.variant === vMatnr || r.variant_matnr === vMatnr) &&
      (String(r.comp_var_matnr || r.compVariant || r.component).replace(/^0+(?=\d)/, '') === String(cvMatnr).replace(/^0+(?=\d)/, ''))
    );

    if (existingIdx >= 0) {
      rows[existingIdx].quantity = String(qty);
      rows[existingIdx].dev_menge = String(qty);
      rows[existingIdx].unit = unit;
      rows[existingIdx].meins = unit;
      rows[existingIdx].component = realIdnrk;
      rows[existingIdx].idnrk = realIdnrk;
      rows[existingIdx].comp_var_matnr = cvMatnr;
    } else {
      rows.push({
        item: posnr,
        posnr,
        component: realIdnrk,
        idnrk: realIdnrk,
        comp_var_matnr: cvMatnr,
        variant: vMatnr,
        variant_matnr: vMatnr,
        quantity: String(qty),
        dev_menge: String(qty),
        unit,
        meins: unit
      });
    }
  }

  mockVariantRows.set(key, rows);

  return {
    ET_RETURN: [
      { TYPE: 'S', ID: 'ZVAR', NUMBER: '000', MESSAGE: `Saved item ${posnr}` }
    ]
  };
}

// Register interfaces and mock handlers
export function setupVariantRfcInterfaces() {
  const readFn = getVariantReadFunctionName();
  const saveFn = getVariantSaveFunctionName();

  registerRfcInterface(readFn, {
    importParams: ['IV_MATNR', 'IV_WERKS', 'IV_STLAN', 'IV_STLAL', 'IV_IDNRK', 'IV_POSNR', 'IV_STLKN'],
    tableParams: ['ET_VAR_QTY', 'ET_RETURN']
  });

  registerRfcInterface(saveFn, {
    importParams: ['IV_MATNR', 'IV_WERKS', 'IV_STLAN', 'IV_STLAL', 'IV_IDNRK', 'IV_POSNR', 'IV_STLKN', 'IT_VAR_QTY', 'IV_TEST'],
    tableParams: ['ET_RETURN']
  });

  registerMockRfcInterceptor(readFn, handleMockRfcRead);
  registerMockRfcInterceptor(saveFn, handleMockRfcSave);
}

setupVariantRfcInterfaces();

const isMock = () => process.env.USE_MOCK_SAP === 'true';

function serverKey(server = {}) {
  return String(server.id || server.name || server.ashost || 'default');
}

/**
 * Rows of an RFC_READ_TABLE result as arrays in the order of `order` (field names).
 */
export function parseRows(res, order) {
  const names = (res?.FIELDS || []).map((f) => String(f.FIELDNAME || '').trim());
  const wanted = (order || []).map((f) => (typeof f === 'string' ? f : f.FIELDNAME));
  const idx = wanted.length > 0 && names.length > 0 ? wanted.map((n) => names.indexOf(n)) : null;
  const useIdx = idx && idx.every((i) => i >= 0);
  return (res?.DATA || []).map((d) => {
    const parts = String(d.WA || '').split('|').map((p) => p.trim());
    return useIdx ? idx.map((i) => parts[i] ?? '') : parts;
  });
}

function isTableMissing(err) {
  const text = `${err?.key || ''} ${err?.code || ''} ${err?.message || ''}`.toUpperCase();
  return text.includes('TABLE_NOT_AVAILABLE');
}

async function withClient(server, params, fn) {
  if (params.client) return fn(params.client);
  const pool = getSapConnectionPool(server);
  const userId = params.userId || params.user?.id || 'variant_check';
  return pool.run(RFC_PRIORITY.READ, userId, fn, { signal: params.signal });
}

/**
 * Capability check per server (cached with existing health/circuit breaker pattern).
 * Checks both functions exist and are remote-enabled, and table FSH_BOM_VD exists.
 */
export async function getVariantCapability(server, params = {}) {
  const key = serverKey(server);
  const cached = capabilityCache.get(key);
  if (cached && cached.expiresAt > Date.now() && !params.refresh) return cached.value;

  const readFn = getVariantReadFunctionName();
  const saveFn = getVariantSaveFunctionName();
  const wrapper = getVariantWrapperName();
  let value;

  if (isMock()) {
    if (mockCapabilityConfig) {
      const isFashion = mockCapabilityConfig.isFashion ?? true;
      const readExists = mockCapabilityConfig.readExists ?? true;
      const readRemote = mockCapabilityConfig.readRemote ?? true;
      const saveExists = mockCapabilityConfig.saveExists ?? true;
      const saveRemote = mockCapabilityConfig.saveRemote ?? true;
      const tableExists = mockCapabilityConfig.tableExists ?? isFashion;

      value = {
        isFashion,
        tableExists,
        readFunction: { name: readFn, exists: readExists, remoteEnabled: readRemote },
        saveFunction: { name: saveFn, exists: saveExists, remoteEnabled: saveRemote },
        canSaveVariants: Boolean(isFashion && saveExists && saveRemote),
        canCopyVariants: Boolean(isFashion && readExists && readRemote && saveExists && saveRemote),
        writers: [{ name: saveFn, exists: saveExists, remoteEnabled: saveRemote }],
        reason: isFashion
          ? (saveRemote ? 'Fashion variant functions available.' : 'Save function missing or not remote-enabled.')
          : 'This SAP system is not a Fashion Management system.',
        checkedAt: new Date().toISOString()
      };
    } else {
      const isFashion = process.env.MOCK_FASHION_VARIANTS === 'true';
      const functionsMissing = process.env.MOCK_VARIANT_FUNCTIONS_MISSING === 'true';
      const readExists = isFashion && !functionsMissing;
      const readRemote = isFashion && !functionsMissing;
      const saveExists = isFashion && !functionsMissing;
      const saveRemote = isFashion && !functionsMissing;

      value = {
        isFashion,
        tableExists: isFashion,
        readFunction: { name: readFn, exists: readExists, remoteEnabled: readRemote },
        saveFunction: { name: saveFn, exists: saveExists, remoteEnabled: saveRemote },
        canSaveVariants: Boolean(isFashion && saveRemote),
        canCopyVariants: Boolean(isFashion && readRemote && saveRemote),
        writers: [{ name: saveFn, exists: saveExists, remoteEnabled: saveRemote }],
        reason: isFashion
          ? (saveRemote ? 'Fashion variant functions available.' : 'Save function missing or not remote-enabled.')
          : 'This SAP system is not a Fashion Management system; BOMs have no variant data.',
        checkedAt: new Date().toISOString()
      };
    }
  } else {
    try {
      value = await withClient(server, params, async (client) => {
        let isFashion;
        let tableExists = false;
        try {
          await client.call('RFC_READ_TABLE', {
            QUERY_TABLE: 'FSH_BOM_VD',
            DELIMITER: '|',
            ROWCOUNT: 1,
            FIELDS: [{ FIELDNAME: 'STLNR' }],
            DATA: []
          });
          isFashion = true;
          tableExists = true;
        } catch (err) {
          if (isTableMissing(err)) {
            isFashion = false;
            tableExists = false;
          } else {
            throw err;
          }
        }

        const queryNames = [...new Set([readFn, saveFn, STANDARD_WRITER, wrapper].filter(Boolean))];
        const tfdir = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'TFDIR',
          DELIMITER: '|',
          OPTIONS: formatRfcTableOptions(queryNames.map((n) => `FUNCNAME = '${n}'`).join(' OR ')),
          FIELDS: [{ FIELDNAME: 'FUNCNAME' }, { FIELDNAME: 'FMODE' }],
          DATA: []
        });
        const found = new Map(parseRows(tfdir, ['FUNCNAME', 'FMODE']).map(([name, mode]) => [name, mode]));

        const readInfo = {
          name: readFn,
          exists: found.has(readFn),
          remoteEnabled: found.get(readFn) === 'R'
        };
        const saveInfo = {
          name: saveFn,
          exists: found.has(saveFn),
          remoteEnabled: found.get(saveFn) === 'R'
        };

        const canSaveVariants = Boolean(isFashion && saveInfo.remoteEnabled);
        const canCopyVariants = Boolean(isFashion && readInfo.remoteEnabled && saveInfo.remoteEnabled);

        const writers = queryNames.map((name) => ({
          name,
          exists: found.has(name),
          remoteEnabled: found.get(name) === 'R'
        }));

        let reason = 'Fashion variant functions available.';
        if (!isFashion) {
          reason = 'This SAP system is not a Fashion Management system; BOMs have no variant data.';
        } else if (!saveInfo.remoteEnabled) {
          reason = `Variant save function (${saveFn}) is not remote-enabled or not found.`;
        }

        return {
          isFashion,
          tableExists,
          readFunction: readInfo,
          saveFunction: saveInfo,
          canSaveVariants,
          canCopyVariants,
          writers,
          reason,
          checkedAt: new Date().toISOString()
        };
      });
    } catch (err) {
      value = {
        isFashion: null,
        tableExists: null,
        readFunction: { name: readFn, exists: false, remoteEnabled: false },
        saveFunction: { name: saveFn, exists: false, remoteEnabled: false },
        canSaveVariants: false,
        canCopyVariants: false,
        writers: [],
        reason: `Variant support could not be checked: ${err?.message || 'SAP error'}`,
        checkedAt: new Date().toISOString()
      };
      capabilityCache.set(key, { value, expiresAt: Date.now() + UNKNOWN_TTL_MS });
      return value;
    }
  }

  capabilityCache.set(key, { value, expiresAt: Date.now() + CAPABILITY_TTL_MS });
  return value;
}

/**
 * Read variant rows for a BOM alternative, passing item POSNR to the read function.
 * Falls back to RFC_READ_TABLE (FSH_BOM_VD) if read function is missing.
 */
export async function readBomVariants({ server, material, plant, bomUsage = '1', alternative = '1', items, ...params } = {}) {
  const capability = await getVariantCapability(server, params);
  if (!capability.isFashion) return { isFashion: capability.isFashion, count: 0, rows: [], messages: [] };

  const readFn = capability.readFunction?.name || getVariantReadFunctionName();
  const werks = String(plant || '').trim().toUpperCase();
  const stlan = String(bomUsage || '1').trim();
  const stlal = String(alternative || '1').trim().padStart(2, '0');
  const matnr = toSapMatnr(String(material || '').trim().toUpperCase());

  // If read function exists and is remote-enabled: Call once per item passing POSNR
  if (capability.readFunction?.remoteEnabled) {
    if (isMock()) {
      setupVariantRfcInterfaces();
      const mockRows = mockVariantRows.get(mockKey(material, plant, bomUsage, alternative)) || [];
      const distinctItems = items && items.length > 0
        ? items
        : [...new Set(mockRows.map((r) => r.item || r.posnr))].map((posnr) => ({
            item: posnr,
            component: mockRows.find((r) => (r.item || r.posnr) === posnr)?.component || ''
          }));

      const allRows = [];
      const messages = [];

      if (mockTestHooks.readError) {
        messages.push({
          type: mockTestHooks.readError.type || 'E',
          message: mockTestHooks.readError.message || 'No display authorization (C_STUE_WRK)'
        });
        return { isFashion: true, count: 0, rows: [], messages, usedFunction: true };
      }

      for (const itm of distinctItems) {
        const posnr = String(itm.item || itm.posnr || '').padStart(4, '0');
        const comp = String(itm.component || itm.idnrk || '').replace(/^0+(?=\d)/, '');
        const res = handleMockRfcRead({
          IV_MATNR: material,
          IV_WERKS: werks,
          IV_STLAN: stlan,
          IV_STLAL: stlal,
          IV_IDNRK: comp,
          IV_POSNR: posnr
        });

        for (const msg of res.ET_RETURN || []) {
          if (msg.TYPE === 'E' || msg.TYPE === 'W') {
            messages.push({ type: msg.TYPE, message: msg.MESSAGE || `Message ${msg.NUMBER}` });
          }
        }

        for (const r of res.ET_VAR_QTY || []) {
          const realComp = String(r.IDNRK || comp || '').replace(/^0+(?=\d)/, '');
          const compVar = String(r.COMP_VAR_MATNR || r.comp_var_matnr || realComp).replace(/^0+(?=\d)/, '');
          allRows.push({
            item: String(r.POSNR || posnr),
            rawItem: String(r.POSNR || posnr),
            component: realComp,
            idnrk: realComp,
            comp_var_matnr: compVar,
            compVariant: compVar,
            variant: String(r.VARIANT_MATNR || r.MATNR || '').replace(/^0+(?=\d)/, ''),
            quantity: normalizeVariantQtyStr(r.DEV_MENGE ?? r.MENGE ?? ''),
            unit: String(r.MEINS ?? '')
          });
        }
      }

      return {
        isFashion: true,
        count: allRows.length,
        rows: sortVariantRows(allRows),
        messages,
        usedFunction: true
      };
    }

    // Real SAP call with read function
    return withClient(server, params, async (client) => {
      // Determine items if not supplied
      let activeItems = items;
      if (!activeItems || activeItems.length === 0) {
        const mast = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'MAST',
          DELIMITER: '|',
          OPTIONS: formatRfcTableOptions(`MATNR = '${matnr}' AND WERKS = '${werks}' AND STLAN = '${stlan}' AND STLAL = '${stlal}'`),
          FIELDS: [{ FIELDNAME: 'STLNR' }],
          DATA: []
        });
        const stlnr = parseRows(mast, ['STLNR'])[0]?.[0];
        if (!stlnr) return { isFashion: true, count: 0, rows: [], messages: [], usedFunction: true };

        const stas = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'STAS',
          DELIMITER: '|',
          OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}' AND STLAL = '${stlal}' AND LKENZ = ''`),
          FIELDS: [{ FIELDNAME: 'STLKN' }],
          DATA: []
        });
        const activeNodes = new Set(parseRows(stas, ['STLKN']).map(([stlkn]) => stlkn));
        if (activeNodes.size === 0) return { isFashion: true, count: 0, rows: [], messages: [], usedFunction: true };

        const stpo = await client.call('RFC_READ_TABLE', {
          QUERY_TABLE: 'STPO',
          DELIMITER: '|',
          OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}'`),
          FIELDS: [{ FIELDNAME: 'STLKN' }, { FIELDNAME: 'POSNR' }, { FIELDNAME: 'IDNRK' }],
          DATA: []
        });
        activeItems = parseRows(stpo, ['STLKN', 'POSNR', 'IDNRK'])
          .filter(([stlkn]) => activeNodes.has(stlkn))
          .map(([, posnr, idnrk]) => ({ item: posnr, component: idnrk }));
      }

      const allRows = [];
      const messages = [];

      for (const itm of activeItems) {
        const posnr = String(itm.item || itm.posnr || '').padStart(4, '0');
        const comp = String(itm.component || itm.idnrk || '').replace(/^0+(?=\d)/, '');
        try {
          const res = await client.call(readFn, {
            IV_MATNR: String(material || '').trim().toUpperCase(),
            IV_WERKS: werks,
            IV_STLAN: stlan,
            IV_STLAL: stlal,
            IV_IDNRK: comp,
            IV_POSNR: posnr
          });

          for (const msg of res?.ET_RETURN || []) {
            if (msg.TYPE === 'E' || msg.TYPE === 'W') {
              messages.push({
                type: msg.TYPE,
                code: msg.NUMBER,
                message: msg.MESSAGE || `Message ${msg.NUMBER}`
              });
            }
          }

          for (const r of res?.ET_VAR_QTY || []) {
            const realComp = String(r.IDNRK ?? r.idnrk ?? comp).replace(/^0+(?=\d)/, '');
            const compVar = String(r.COMP_VAR_MATNR ?? r.comp_var_matnr ?? realComp).replace(/^0+(?=\d)/, '');
            allRows.push({
              item: String(r.POSNR ?? r.posnr ?? posnr),
              rawItem: String(r.POSNR ?? r.posnr ?? posnr),
              component: realComp,
              idnrk: realComp,
              comp_var_matnr: compVar,
              compVariant: compVar,
              variant: String(r.VARIANT_MATNR ?? r.variant_matnr ?? r.MATNR ?? r.matnr ?? '').replace(/^0+(?=\d)/, ''),
              quantity: normalizeVariantQtyStr(r.DEV_MENGE ?? r.dev_menge ?? r.MENGE ?? r.menge ?? ''),
              unit: String(r.MEINS ?? r.meins ?? '')
            });
          }
        } catch (err) {
          messages.push({ type: 'E', message: err.message || `Failed to read variant rows for item ${posnr}` });
        }
      }

      return {
        isFashion: true,
        count: allRows.length,
        rows: sortVariantRows(allRows),
        messages,
        usedFunction: true
      };
    });
  }

  // Fallback: Current read route using RFC_READ_TABLE on FSH_BOM_VD
  if (isMock()) {
    const rows = sortVariantRows(mockVariantRows.get(mockKey(material, plant, bomUsage, alternative)) || []);
    return { isFashion: true, count: rows.length, rows, messages: [], usedFunction: false };
  }

  return withClient(server, params, async (client) => {
    const mast = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'MAST',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`MATNR = '${matnr}' AND WERKS = '${werks}' AND STLAN = '${stlan}' AND STLAL = '${stlal}'`),
      FIELDS: [{ FIELDNAME: 'STLNR' }],
      DATA: []
    });
    const stlnr = parseRows(mast, ['STLNR'])[0]?.[0];
    if (!stlnr) return { isFashion: true, count: 0, rows: [], messages: [], usedFunction: false };

    const stas = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'STAS',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}' AND STLAL = '${stlal}' AND LKENZ = ''`),
      FIELDS: [{ FIELDNAME: 'STLKN' }],
      DATA: []
    });
    const activeNodes = new Set(parseRows(stas, ['STLKN']).map(([stlkn]) => stlkn));
    if (activeNodes.size === 0) return { isFashion: true, count: 0, rows: [], messages: [], usedFunction: false };

    const stpo = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'STPO',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}'`),
      FIELDS: [{ FIELDNAME: 'STLKN' }, { FIELDNAME: 'POSNR' }],
      DATA: []
    });
    const itemNumberByNode = new Map(parseRows(stpo, ['STLKN', 'POSNR']).map(([stlkn, posnr]) => [stlkn, posnr]));

    const vd = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'FSH_BOM_VD',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}'`),
      FIELDS: [{ FIELDNAME: 'STLKN' }, { FIELDNAME: 'MATNR' }, { FIELDNAME: 'IDNRK' }, { FIELDNAME: 'MENGE' }, { FIELDNAME: 'MEINS' }],
      DATA: []
    });
    const rows = sortVariantRows(
      parseRows(vd, ['STLKN', 'MATNR', 'IDNRK', 'MENGE', 'MEINS'])
        .filter(([stlkn]) => activeNodes.has(stlkn))
        .map(([stlkn, variant, component, quantity, unit]) => ({
          item: itemNumberByNode.get(stlkn) || '',
          itemNode: stlkn,
          component: String(component || '').replace(/^0+(?=\d)/, ''),
          variant: String(variant || '').replace(/^0+(?=\d)/, ''),
          quantity,
          unit
        }))
    );
    return { isFashion: true, count: rows.length, rows, messages: [], usedFunction: false };
  });
}

/**
 * Single cheap call: count variant rows per item for one BOM alternative.
 * Returns { isFashion, hasVariants, totalCount, itemCounts: { [posnr]: count } }.
 */
export async function getItemVariantCounts({ server, material, plant, bomUsage = '1', alternative = '1', ...params } = {}) {
  const capability = await getVariantCapability(server, params);
  if (!capability.isFashion) {
    return { isFashion: false, hasVariants: false, totalCount: 0, itemCounts: {} };
  }

  const werks = String(plant || '').trim().toUpperCase();
  const stlan = String(bomUsage || '1').trim();
  const stlal = String(alternative || '1').trim().padStart(2, '0');
  const matnr = toSapMatnr(String(material || '').trim().toUpperCase());

  if (isMock()) {
    const rows = mockVariantRows.get(mockKey(material, plant, bomUsage, alternative)) || [];
    const itemCounts = {};
    for (const r of rows) {
      const itm = String(r.item || r.posnr || '').padStart(4, '0');
      if (itm) {
        itemCounts[itm] = (itemCounts[itm] || 0) + 1;
      }
    }
    const totalCount = rows.length;
    return {
      isFashion: true,
      hasVariants: totalCount > 0,
      totalCount,
      itemCounts
    };
  }

  return withClient(server, params, async (client) => {
    try {
      const mast = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'MAST',
        DELIMITER: '|',
        OPTIONS: formatRfcTableOptions(`MATNR = '${matnr}' AND WERKS = '${werks}' AND STLAN = '${stlan}' AND STLAL = '${stlal}'`),
        FIELDS: [{ FIELDNAME: 'STLNR' }],
        DATA: []
      });
      const stlnr = parseRows(mast, ['STLNR'])[0]?.[0];
      if (!stlnr) return { isFashion: true, hasVariants: false, totalCount: 0, itemCounts: {} };

      const stas = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'STAS',
        DELIMITER: '|',
        OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}' AND STLAL = '${stlal}' AND LKENZ = ''`),
        FIELDS: [{ FIELDNAME: 'STLKN' }],
        DATA: []
      });
      const activeNodes = new Set(parseRows(stas, ['STLKN']).map(([stlkn]) => stlkn));
      if (activeNodes.size === 0) return { isFashion: true, hasVariants: false, totalCount: 0, itemCounts: {} };

      const stpo = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'STPO',
        DELIMITER: '|',
        OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}'`),
        FIELDS: [{ FIELDNAME: 'STLKN' }, { FIELDNAME: 'POSNR' }],
        DATA: []
      });
      const itemNumberByNode = new Map(parseRows(stpo, ['STLKN', 'POSNR']).map(([stlkn, posnr]) => [stlkn, String(posnr || '').padStart(4, '0')]));

      const vd = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'FSH_BOM_VD',
        DELIMITER: '|',
        OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}'`),
        FIELDS: [{ FIELDNAME: 'STLKN' }],
        DATA: []
      });

      const itemCounts = {};
      let totalCount = 0;
      for (const [stlkn] of parseRows(vd, ['STLKN'])) {
        if (activeNodes.has(stlkn)) {
          const posnr = itemNumberByNode.get(stlkn);
          if (posnr) {
            itemCounts[posnr] = (itemCounts[posnr] || 0) + 1;
            totalCount++;
          }
        }
      }

      return {
        isFashion: true,
        hasVariants: totalCount > 0,
        totalCount,
        itemCounts
      };
    } catch (err) {
      return {
        isFashion: true,
        hasVariants: false,
        totalCount: 0,
        itemCounts: {},
        error: err.message
      };
    }
  });
}

/** Mock matrix in the shape SAP shows it: component variants (rows) × header variants (columns). */
function buildMockMatrix({ item, component }) {
  const colours = ['BLBL', 'RDRD', 'TBTB'];
  const sizes = ['0009', '0010', '0011', '0012', '0013'];
  const headerVariants = [];
  colours.forEach((c) => sizes.forEach((s) => headerVariants.push({ key: `H-${c}-${s}`, material: `${component}-${c}-${s}`, values: [c, s] })));
  const componentVariants = [];
  colours.forEach((c) => ['0001', ...sizes].forEach((s) => componentVariants.push({ key: `C-${c}-${s}`, material: `${component}-${c}-${s}`, values: [c, s] })));
  const cells = {};
  componentVariants.forEach((cv) => {
    cells[cv.key] = {};
    headerVariants.forEach((hv) => {
      if (cv.values[0] === hv.values[0] && cv.values[1] === hv.values[1]) cells[cv.key][hv.key] = '1.000';
    });
  });
  return {
    item,
    characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
    headerVariants,
    componentVariants,
    cells
  };
}

const QUOTE_SAFE = /^[^']*$/;

async function readByValues(client, table, field, values, fields, extraWhere = '') {
  const out = [];
  const list = [...new Set(values.filter((v) => v && QUOTE_SAFE.test(v)))];
  for (let i = 0; i < list.length; i += 20) {
    const ors = list.slice(i, i + 20).map((v) => `${field} = '${v}'`).join(' OR ');
    const res = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: table,
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(extraWhere ? `( ${ors} ) AND ${extraWhere}` : ors),
      FIELDS: fields.map((f) => ({ FIELDNAME: f })),
      DATA: []
    });
    out.push(...parseRows(res, fields));
  }
  return out;
}

async function readMaterialText(client, matnr) {
  try {
    const rows = parseRows(await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'MAKT',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`MATNR = '${matnr}'`),
      FIELDS: [{ FIELDNAME: 'SPRAS' }, { FIELDNAME: 'MAKTX' }],
      DATA: []
    }), ['SPRAS', 'MAKTX']);
    return (rows.find(([spras]) => spras === 'E') || rows[0])?.[1] || '';
  } catch {
    return '';
  }
}

async function readGenericVariants(client, generic, plant) {
  if (!generic || !QUOTE_SAFE.test(generic)) return null;
  const mara = parseRows(await client.call('RFC_READ_TABLE', {
    QUERY_TABLE: 'MARA',
    DELIMITER: '|',
    OPTIONS: formatRfcTableOptions(`SATNR = '${generic}'`),
    FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'CUOBF' }],
    DATA: []
  }), ['MATNR', 'CUOBF']);
  if (mara.length === 0) return null;

  let variants = mara.map(([matnr, cuobf]) => ({ matnr, cuobf }));
  if (plant && QUOTE_SAFE.test(plant)) {
    try {
      const marc = await readByValues(client, 'MARC', 'MATNR', variants.map((v) => v.matnr), ['MATNR'], `WERKS = '${plant}'`);
      const inPlant = new Set(marc.map(([m]) => m));
      if (inPlant.size > 0) variants = variants.filter((v) => inPlant.has(v.matnr));
    } catch { /* keep all variants */ }
  }

  let charOrder = [];
  const charNames = new Map();
  try {
    const inob = parseRows(await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'INOB',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`OBJEK = '${generic}' AND OBTAB = 'MARA' AND KLART = '300'`),
      FIELDS: [{ FIELDNAME: 'CUOBJ' }],
      DATA: []
    }), ['CUOBJ']);
    const kssk = await readByValues(client, 'KSSK', 'OBJEK', inob.map(([c]) => c), ['CLINT'], `KLART = '300'`);
    const ksml = await readByValues(client, 'KSML', 'CLINT', kssk.map(([c]) => c), ['IMERK', 'POSNR']);
    charOrder = [...new Set(ksml.sort((a, b) => a[1].localeCompare(b[1])).map(([imerk]) => imerk))];
    const cabnt = await readByValues(client, 'CABNT', 'ATINN', charOrder, ['ATINN', 'ATBEZ', 'SPRAS']);
    for (const [atinn, atbez, spras] of cabnt) {
      if (!charNames.has(atinn) || spras === 'E') charNames.set(atinn, atbez);
    }
  } catch { /* fallback to matnr */ }

  const valuesByMatnr = new Map();
  try {
    const withConfig = variants.filter((v) => v.cuobf && !/^0*$/.test(v.cuobf));
    const ibin = await readByValues(client, 'IBIN', 'INSTANCE', withConfig.map((v) => v.cuobf), ['INSTANCE', 'IN_RECNO']);
    const recnoToInstance = new Map(ibin.map(([instance, recno]) => [recno, instance]));
    const ibinValues = await readByValues(client, 'IBINVALUES', 'IN_RECNO', [...recnoToInstance.keys()], ['IN_RECNO', 'SYMBOL_ID']);
    const symbols = await readByValues(client, 'IBSYMBOL', 'SYMBOL_ID', ibinValues.map(([, s]) => s), ['SYMBOL_ID', 'ATINN', 'ATWRT']);
    const symbolById = new Map(symbols.map(([id, atinn, atwrt]) => [id, { atinn, atwrt }]));
    const byInstance = new Map();
    for (const [recno, symbolId] of ibinValues) {
      const instance = recnoToInstance.get(recno);
      const sym = symbolById.get(symbolId);
      if (!instance || !sym) continue;
      if (!byInstance.has(instance)) byInstance.set(instance, new Map());
      byInstance.get(instance).set(sym.atinn, sym.atwrt);
    }
    if (charOrder.length === 0) {
      charOrder = [...new Set([...byInstance.values()].flatMap((m) => [...m.keys()]))].sort();
    }
    for (const v of withConfig) {
      const vals = byInstance.get(v.cuobf);
      if (vals) valuesByMatnr.set(v.matnr, charOrder.map((a) => vals.get(a) || ''));
    }
  } catch { /* values stay empty */ }

  const list = variants
    .map((v) => ({ material: v.matnr.replace(/^0+(?=\d)/, ''), values: valuesByMatnr.get(v.matnr) || [] }))
    .sort((a, b) => a.values.join('|').localeCompare(b.values.join('|')) || a.material.localeCompare(b.material));
  return {
    characteristics: valuesByMatnr.size > 0 ? charOrder.map((a) => charNames.get(a) || a) : [],
    variants: list
  };
}

const normalizeMatrixMat = (v) => String(v || '').trim().toUpperCase().replace(/^0+(?=\d)/, '');

function buildDefaultMockHeader(material) {
  const colours = ['BLBL', 'RDRD', 'TBTB'];
  const sizes = ['0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'];
  const mat = normalizeMatrixMat(material || 'HEADER');
  const variants = [];
  colours.forEach((c) => sizes.forEach((s) => variants.push({ material: `${mat}-${c}-${s}`, values: [c, s] })));
  return { characteristics: ['PAIR COLOUR', 'PAIR SIZE'], variants };
}

export function buildVariantMatrix({
  header = null,
  component = null,
  rows = [],
  componentMaterial = '',
  defaultQuantity = '',
  defaultUnit = ''
} = {}) {
  const headerVariants = [];
  const componentVariants = [];
  const seenH = new Set();
  const seenC = new Set();
  const cleanCompMat = normalizeMatrixMat(componentMaterial || rows[0]?.component || rows[0]?.idnrk || '');

  const addH = (material, values = []) => {
    const clean = normalizeMatrixMat(material);
    const key = `H-${clean}`;
    if (!seenH.has(key)) { seenH.add(key); headerVariants.push({ key, material: clean, values }); }
    return key;
  };
  const addC = (material, values = []) => {
    const clean = normalizeMatrixMat(material);
    const key = `C-${clean}`;
    if (!seenC.has(key)) { seenC.add(key); componentVariants.push({ key, material: clean, values }); }
    return key;
  };

  (header?.variants || []).forEach((v) => addH(v.material, v.values));
  (component?.variants || []).forEach((v) => addC(v.material, v.values));

  const hasDistinctRowCompVar = rows.some((r) => {
    const cv = normalizeMatrixMat(r.comp_var_matnr || r.compVariant);
    return cv && cleanCompMat && cv !== cleanCompMat;
  });
  const componentHasVariants = Boolean(component?.variants?.length) || hasDistinctRowCompVar;
  const isPlainComponent = !componentHasVariants;

  const cells = {};
  const cellUnits = {};
  for (const r of rows) {
    const hKey = addH(r.variant);
    const cMat = normalizeMatrixMat(r.comp_var_matnr || r.compVariant || r.component || cleanCompMat);
    const cKey = addC(cMat);
    cells[cKey] = cells[cKey] || {};
    cells[cKey][hKey] = r.quantity;
    if (r.unit) {
      cellUnits[cKey] = cellUnits[cKey] || {};
      cellUnits[cKey][hKey] = r.unit;
    }
  }

  // Plain component (no generic variants of its own): always include a single row for the component itself
  // as long as the header material has variants.
  if (isPlainComponent && headerVariants.length > 0 && componentVariants.length === 0 && cleanCompMat) {
    addC(cleanCompMat, []);
  }

  const characteristics = header?.characteristics?.length ? header.characteristics : (component?.characteristics || []);
  const resolvedDefaultQty = defaultQuantity !== undefined && defaultQuantity !== null && String(defaultQuantity).trim() !== ''
    ? String(defaultQuantity)
    : '';
  const resolvedUnit = rows[0]?.unit || defaultUnit || '';

  return {
    characteristics,
    headerVariants,
    componentVariants,
    cells,
    cellUnits,
    unit: resolvedUnit,
    defaultQuantity: resolvedDefaultQty,
    defaultUnit: defaultUnit || rows[0]?.unit || '',
    isPlainComponent,
    componentHasVariants,
    hasStoredRows: rows.length > 0
  };
}

const sameItem = (a, b) => String(a || '').replace(/^0+/, '') === String(b || '').replace(/^0+/, '');

function lookupMockGeneric(material, plant) {
  const mat = normalizeMatrixMat(material);
  const plt = String(plant || '').trim().toUpperCase();
  const specificKey = `${mat}|${plt}`;
  if (mockGenericVariants.has(specificKey)) return { found: true, value: mockGenericVariants.get(specificKey) };
  const wildKey = `${mat}|*`;
  if (mockGenericVariants.has(wildKey)) return { found: true, value: mockGenericVariants.get(wildKey) };
  return { found: false, value: null };
}

async function readMaterialUnit(client, matnr) {
  try {
    const rows = parseRows(await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'MARA',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`MATNR = '${matnr}'`),
      FIELDS: [{ FIELDNAME: 'MEINS' }],
      DATA: []
    }), ['MEINS']);
    return rows[0]?.[0] || '';
  } catch {
    return '';
  }
}

const DEFAULT_MOCK_FASHION_HEADERS = new Set(['A1BH0214C', 'B1BH0214C']);

/**
 * Check whether the selected SAP server supports variants (FSH_BOM_VD + remote-enabled
 * read and save functions) and whether the given header material has variants in SAP.
 */
export async function checkHeaderMaterialVariants({ server, material, plant, ...params } = {}) {
  const capability = await getVariantCapability(server, params);
  const supported = Boolean(
    capability.isFashion &&
    capability.readFunction?.remoteEnabled &&
    capability.saveFunction?.remoteEnabled
  );

  const cleanMat = String(material || '').trim().toUpperCase();
  if (!supported || !cleanMat) {
    return {
      isFashion: capability.isFashion,
      supported,
      hasVariants: false,
      variantCount: 0,
      headerDescription: ''
    };
  }

  if (isMock()) {
    const hdrMock = lookupMockGeneric(cleanMat, plant);
    if (hdrMock.found) {
      const count = hdrMock.value?.variants?.length || 0;
      return {
        isFashion: true,
        supported: true,
        hasVariants: count > 0,
        variantCount: count,
        headerDescription: ''
      };
    }
    const norm = normalizeMatrixMat(cleanMat);
    const hasMockRows = [...mockVariantRows.keys()].some((k) => k.startsWith(`${norm}|`));
    const hasDefaultMock = DEFAULT_MOCK_FASHION_HEADERS.has(norm) || hasMockRows;
    return {
      isFashion: true,
      supported: true,
      hasVariants: hasDefaultMock,
      variantCount: hasDefaultMock ? 24 : 0,
      headerDescription: ''
    };
  }

  const headerGeneric = toSapMatnr(cleanMat);
  const werks = String(plant || '').trim().toUpperCase();
  const { header, headerDescription } = await withClient(server, params, async (client) => ({
    header: await readGenericVariants(client, headerGeneric, werks),
    headerDescription: await readMaterialText(client, headerGeneric)
  }));
  const count = header?.variants?.length || 0;
  return {
    isFashion: true,
    supported: true,
    hasVariants: count > 0,
    variantCount: count,
    headerDescription
  };
}

/**
 * Deviation quantity matrix of one BOM item.
 */
export async function readVariantMatrix({ server, material, plant, bomUsage = '1', alternative = '1', item, component, quantity, unit, skipStoredRows = false, ...params } = {}) {
  const capability = await getVariantCapability(server, params);
  const base = {
    isFashion: capability.isFashion,
    canSave: capability.canSaveVariants,
    saveMessage: capability.canSaveVariants
      ? 'Deviation quantities can be saved.'
      : 'Saving deviation quantities needs the SAP function your team is preparing. Your edits stay on this screen until then.',
    messages: []
  };

  if (!capability.isFashion) {
    return { ...base, item, characteristics: [], headerVariants: [], componentVariants: [], cells: {} };
  }

  let itemRows = [];
  let messages = [];
  if (!skipStoredRows) {
    const result = await readBomVariants({
      server,
      material,
      plant,
      bomUsage,
      alternative,
      items: [{ item, component }],
      ...params
    });
    itemRows = (result.rows || []).filter((r) => sameItem(r.item, item));
    messages = result.messages || [];
  }

  const defaultQty = quantity !== undefined && quantity !== null ? String(quantity) : (itemRows[0]?.baseMenge || '');
  let defaultUnitVal = unit !== undefined && unit !== null && String(unit).trim() !== '' ? String(unit).trim() : (itemRows[0]?.unit || '');

  if (isMock()) {
    const rows = skipStoredRows ? null : mockVariantRows.get(mockKey(material, plant, bomUsage, alternative));
    const hdrMock = lookupMockGeneric(material, plant);
    const compMock = lookupMockGeneric(component, plant);

    if (!skipStoredRows && !rows && !hdrMock.found && !compMock.found) {
      return {
        ...base,
        ...buildMockMatrix({ item, component: String(component || 'COMP').toUpperCase() }),
        defaultQuantity: defaultQty,
        defaultUnit: defaultUnitVal,
        isPlainComponent: false,
        componentHasVariants: true,
        hasStoredRows: false,
        messages
      };
    }

    const headerObj = hdrMock.found ? hdrMock.value : buildDefaultMockHeader(material);
    const compObj = compMock.found ? compMock.value : null;

    return {
      ...base,
      ...buildVariantMatrix({
        header: headerObj,
        component: compObj,
        rows: itemRows,
        componentMaterial: component,
        defaultQuantity: defaultQty,
        defaultUnit: defaultUnitVal
      }),
      item,
      messages
    };
  }

  const headerGeneric = toSapMatnr(String(material || '').trim().toUpperCase());
  const componentGeneric = toSapMatnr(String(component || '').trim().toUpperCase());
  const werks = String(plant || '').trim().toUpperCase();

  const lists = await withClient(server, params, async (client) => ({
    header: await readGenericVariants(client, headerGeneric, werks),
    component: await readGenericVariants(client, componentGeneric, werks),
    headerDescription: await readMaterialText(client, headerGeneric),
    componentDescription: await readMaterialText(client, componentGeneric),
    componentUnit: !defaultUnitVal ? await readMaterialUnit(client, componentGeneric) : ''
  }));

  if (!defaultUnitVal && lists.componentUnit) {
    defaultUnitVal = lists.componentUnit;
  }

  return {
    ...base,
    ...buildVariantMatrix({
      header: lists.header,
      component: lists.component,
      rows: itemRows,
      componentMaterial: component,
      defaultQuantity: defaultQty,
      defaultUnit: defaultUnitVal
    }),
    item,
    headerDescription: lists.headerDescription,
    componentDescription: lists.componentDescription,
    messages
  };
}

/**
 * Run preflight test validation for variant save: IV_TEST = 'X' once per edited item.
 */
export async function testSaveBomVariants({ server, material, plant, bomUsage = '1', alternative = '1', items = [], ...params } = {}) {
  const capability = await getVariantCapability(server, params);
  if (!capability.canSaveVariants) {
    return {
      success: false,
      code: 'VARIANT_SAVE_NOT_SUPPORTED',
      message: 'Variant save function is not available on this server.',
      results: []
    };
  }

  const saveFn = capability.saveFunction?.name || getVariantSaveFunctionName();
  const werks = String(plant || '').trim().toUpperCase();
  const stlan = String(bomUsage || '1').trim();
  const stlal = String(alternative || '1').trim().padStart(2, '0');
  const matnr = String(material || '').trim().toUpperCase();

  const results = [];
  let allValid = true;

  for (const itm of items) {
    const posnr = String(itm.item || itm.posnr || '').padStart(4, '0');
    const comp = String(itm.component || itm.idnrk || '').replace(/^0+(?=\d)/, '');

    // Guard: block variant save for items added in the same session
    if (itm.isNew) {
      allValid = false;
      results.push({
        item: posnr,
        component: comp,
        status: 'ERROR',
        message: 'Items added in the same session must be saved to SAP first before maintaining variant data.',
        messages: [{ type: 'E', message: 'Items added in the same session must be saved to SAP first.' }]
      });
      continue;
    }

    const changedRows = itm.changedRows || [];
    const itVarQty = changedRows.map((r) => ({
      MATNR: matnr,
      VARIANT_MATNR: r.variant_matnr || r.variant,
      POSNR: posnr,
      IDNRK: comp,
      COMP_VAR_MATNR: r.comp_var_matnr || r.componentVariant || comp,
      DEV_MENGE: String(r.dev_menge ?? r.quantity ?? '0.000'),
      MEINS: String(r.meins || r.unit || itm.unit || '').trim().toUpperCase()
    }));

    // Never guess a unit: SAP would store the deviation in the wrong unit
    if (itVarQty.some((row) => !row.MEINS)) {
      allValid = false;
      results.push({
        item: posnr,
        component: comp,
        status: 'ERROR',
        message: 'The unit of this item is missing, so its variant quantities cannot be checked. Reload the BOM and try again.',
        messages: [{ type: 'E', message: 'Unit missing for this item.' }]
      });
      continue;
    }

    if (isMock()) {
      setupVariantRfcInterfaces();
      const res = handleMockRfcSave({
        IV_MATNR: matnr,
        IV_WERKS: werks,
        IV_STLAN: stlan,
        IV_STLAL: stlal,
        IV_IDNRK: comp,
        IV_POSNR: posnr,
        IT_VAR_QTY: itVarQty,
        IV_TEST: 'X'
      });

      const returnMsgs = res.ET_RETURN || [];
      const hasError = returnMsgs.some((m) => m.TYPE === 'E');
      const hasWarning = returnMsgs.some((m) => m.TYPE === 'W');

      if (hasError) allValid = false;

      results.push({
        item: posnr,
        component: comp,
        status: hasError ? 'ERROR' : (hasWarning ? 'WARNING' : 'VALID'),
        message: returnMsgs[0]?.MESSAGE || (hasError ? 'Validation error' : 'Valid'),
        messages: returnMsgs.map((m) => ({ type: m.TYPE, message: m.MESSAGE }))
      });
      continue;
    }

    // Real SAP call with IV_TEST='X'
    try {
      const res = await withClient(server, params, async (client) => {
        return client.call(saveFn, {
          IV_MATNR: matnr,
          IV_WERKS: werks,
          IV_STLAN: stlan,
          IV_STLAL: stlal,
          IV_IDNRK: comp,
          IV_POSNR: posnr,
          IT_VAR_QTY: itVarQty,
          IV_TEST: 'X'
        });
      });

      const returnMsgs = res?.ET_RETURN || [];
      const hasError = returnMsgs.some((m) => m.TYPE === 'E');
      const hasWarning = returnMsgs.some((m) => m.TYPE === 'W');

      if (hasError) allValid = false;

      results.push({
        item: posnr,
        component: comp,
        status: hasError ? 'ERROR' : (hasWarning ? 'WARNING' : 'VALID'),
        message: returnMsgs[0]?.MESSAGE || (hasError ? 'Validation failed' : 'Valid'),
        messages: returnMsgs.map((m) => ({ type: m.TYPE, message: m.MESSAGE }))
      });
    } catch (err) {
      allValid = false;
      results.push({
        item: posnr,
        component: comp,
        status: 'ERROR',
        message: err.message || 'Validation error',
        messages: [{ type: 'E', message: err.message }]
      });
    }
  }

  return {
    success: allValid,
    results
  };
}

/**
 * Execute Change BOM variant save:
 *  - Locks BOM with app lock
 *  - Calls save function once per edited item with only that item's changed cells
 *  - Treats any TYPE E message as failure
 *  - Reads back through read function and compares every changed cell
 *  - Reports per item: SAVED, FAILED, NOT_ATTEMPTED
 *  - Writes audit log
 *  - Releases lock
 */
export async function saveBomVariants({ server, material, plant, bomUsage = '1', alternative = '1', items = [], user = {}, req = null, ...params } = {}) {
  const capability = await getVariantCapability(server, params);
  if (!capability.canSaveVariants) {
    return {
      success: false,
      code: 'VARIANT_SAVE_NOT_SUPPORTED',
      message: 'Variant save function is not available on this server.',
      results: []
    };
  }

  const saveFn = capability.saveFunction?.name || getVariantSaveFunctionName();
  const readFn = capability.readFunction?.name || getVariantReadFunctionName();
  const werks = String(plant || '').trim().toUpperCase();
  const stlan = String(bomUsage || '1').trim();
  const stlal = String(alternative || '1').trim().padStart(2, '0');
  const matnr = String(material || '').trim().toUpperCase();
  const serverId = server?.id || 'default';
  const userId = user?.id || user?.email || 'anonymous';

  return bomLockService.withLock({
    server,
    serverId,
    material: matnr,
    plant: werks,
    bomUsage: stlan,
    alternative: stlal,
    userId
  }, async () => {
    const results = [];
    let hasFailed = false;

    for (const itm of items) {
      const posnr = String(itm.item || itm.posnr || '').padStart(4, '0');
      const comp = String(itm.component || itm.idnrk || '').replace(/^0+(?=\d)/, '');

      if (hasFailed) {
        results.push({
          item: posnr,
          component: comp,
          status: 'NOT_ATTEMPTED',
          message: 'Not attempted due to previous item failure.'
        });
        continue;
      }

      // Guard: block variant save for items added in the same session
      if (itm.isNew) {
        hasFailed = true;
        results.push({
          item: posnr,
          component: comp,
          status: 'FAILED',
          message: 'Items added in the same session must be saved to SAP first before maintaining variant data.'
        });
        continue;
      }

      const changedRows = itm.changedRows || [];
      const itVarQty = changedRows.map((r) => ({
        MATNR: matnr,
        VARIANT_MATNR: r.variant_matnr || r.variant,
        POSNR: posnr,
        IDNRK: comp,
        COMP_VAR_MATNR: r.comp_var_matnr || r.componentVariant || comp,
        DEV_MENGE: String(r.dev_menge ?? r.quantity ?? '0.000'),
        MEINS: String(r.meins || r.unit || itm.unit || '').trim().toUpperCase()
      }));

      // Never guess a unit: SAP would store the deviation in the wrong unit
      if (itVarQty.some((row) => !row.MEINS)) {
        hasFailed = true;
        results.push({
          item: posnr,
          component: comp,
          status: 'FAILED',
          message: 'The unit of this item is missing, so its variant quantities were not saved. Reload the BOM and try again.'
        });
        continue;
      }

      let saveReturnMsgs = [];

      if (isMock()) {
        setupVariantRfcInterfaces();
        const saveRes = handleMockRfcSave({
          IV_MATNR: matnr,
          IV_WERKS: werks,
          IV_STLAN: stlan,
          IV_STLAL: stlal,
          IV_IDNRK: comp,
          IV_POSNR: posnr,
          IT_VAR_QTY: itVarQty,
          IV_TEST: ''
        });
        saveReturnMsgs = saveRes.ET_RETURN || [];
      } else {
        try {
          const res = await withClient(server, params, async (client) => {
            return client.call(saveFn, {
              IV_MATNR: matnr,
              IV_WERKS: werks,
              IV_STLAN: stlan,
              IV_STLAL: stlal,
              IV_IDNRK: comp,
              IV_POSNR: posnr,
              IT_VAR_QTY: itVarQty,
              IV_TEST: ''
            });
          });
          saveReturnMsgs = res?.ET_RETURN || [];
        } catch (err) {
          hasFailed = true;
          results.push({
            item: posnr,
            component: comp,
            status: 'FAILED',
            message: err.message || 'RFC call to save variant data failed.'
          });
          continue;
        }
      }

      const errMessage = saveReturnMsgs.find((m) => m.TYPE === 'E');
      if (errMessage) {
        hasFailed = true;
        results.push({
          item: posnr,
          component: comp,
          status: 'FAILED',
          message: errMessage.MESSAGE || 'Save rejected with error in ET_RETURN.',
          messages: saveReturnMsgs.map((m) => ({ type: m.TYPE, message: m.MESSAGE }))
        });
        continue;
      }

      // Read back through the read function and compare every changed cell
      let readBackRows = [];
      if (isMock()) {
        const readRes = handleMockRfcRead({
          IV_MATNR: matnr,
          IV_WERKS: werks,
          IV_STLAN: stlan,
          IV_STLAL: stlal,
          IV_IDNRK: comp,
          IV_POSNR: posnr
        });
        readBackRows = readRes.ET_VAR_QTY || [];
      } else {
        try {
          const readRes = await withClient(server, params, async (client) => {
            return client.call(readFn, {
              IV_MATNR: matnr,
              IV_WERKS: werks,
              IV_STLAN: stlan,
              IV_STLAL: stlal,
              IV_IDNRK: comp,
              IV_POSNR: posnr
            });
          });
          readBackRows = readRes?.ET_VAR_QTY || [];
        } catch (readErr) {
          hasFailed = true;
          results.push({
            item: posnr,
            component: comp,
            status: 'FAILED',
            message: `Read-back verification failed: ${readErr.message}`
          });
          continue;
        }
      }

      // Compare every changed cell
      let mismatch = false;
      let mismatchDetail = '';

      for (const expected of changedRows) {
        const expVar = String(expected.variant_matnr || expected.variant || '').replace(/^0+(?=\d)/, '');
        const expCompVar = String(expected.comp_var_matnr || expected.componentVariant || comp).replace(/^0+(?=\d)/, '');
        const expQty = parseVariantQty(expected.dev_menge ?? expected.quantity ?? '0');

        const match = readBackRows.find((r) => {
          const rVar = String(r.VARIANT_MATNR || r.variant_matnr || r.MATNR || '').replace(/^0+(?=\d)/, '');
          const rCompVar = String(r.COMP_VAR_MATNR || r.comp_var_matnr || r.IDNRK || '').replace(/^0+(?=\d)/, '');
          return rVar === expVar && (rCompVar === expCompVar || !expCompVar);
        });

        if (!match) {
          // A cleared cell (quantity 0) may be stored as 0 or removed by SAP: no row is also correct
          if (Math.abs(expQty) < 0.0001) continue;
          mismatch = true;
          mismatchDetail = `Cell for variant ${expVar} was not returned in read-back.`;
          break;
        }

        const actualQty = parseVariantQty(match.DEV_MENGE ?? match.dev_menge ?? match.MENGE ?? '0');
        if (Math.abs(actualQty - expQty) > 0.0001) {
          mismatch = true;
          mismatchDetail = `Cell ${expVar} quantity mismatch: expected ${expQty}, read back ${actualQty}.`;
          break;
        }
      }

      if (mismatch) {
        hasFailed = true;
        results.push({
          item: posnr,
          component: comp,
          status: 'FAILED',
          message: `Read-back verification mismatch: ${mismatchDetail}`
        });
      } else {
        results.push({
          item: posnr,
          component: comp,
          status: 'SAVED',
          message: 'Saved successfully in SAP and verified.',
          changedCellsCount: changedRows.length
        });
      }
    }

    const savedCount = results.filter((r) => r.status === 'SAVED').length;
    const failedCount = results.filter((r) => r.status === 'FAILED').length;
    const notAttemptedCount = results.filter((r) => r.status === 'NOT_ATTEMPTED').length;

    // Audit log
    if (savedCount > 0) {
      auditLogger.logAction({
        user: user.email || 'system',
        sapUsername: user.email || 'system',
        system: server?.name || 'SAP-BOM',
        actionType: 'change_variant_qty',
        entityKey: 'bom_variants',
        recordId: `${matnr}/${werks}/${stlan}/${stlal}`,
        task: `Save Fashion variant deviation quantities for BOM ${matnr} in plant ${werks}`,
        afterValues: {
          material: matnr,
          plant: werks,
          bomUsage: stlan,
          alternative: stlal,
          savedCount,
          failedCount,
          notAttemptedCount,
          results
        }
      });
    }

    return {
      success: savedCount > 0,
      allSaved: !hasFailed,
      savedCount,
      failedCount,
      notAttemptedCount,
      results
    };
  });
}

/**
 * Copy variant rows after a successful BOM copy:
 *  - For each source item with variant rows, read through read function (source POSNR)
 *  - Map to target item by POSNR and component
 *  - Write through save function (target POSNR)
 *  - Read back and compare row counts
 *  - Copy itself stays successful if variant step fails; returns warning listing what was/was not copied.
 */
export async function copyBomVariants({
  server,
  sourceMaterial,
  sourcePlant,
  sourceUsage = '1',
  sourceAlternative = '1',
  targetMaterial,
  targetPlant,
  targetUsage = '1',
  targetAlternative = '1',
  targetComponents = [],
  user = {},
  ...params
} = {}) {
  const capability = await getVariantCapability(server, params);

  // If server has no functions, return the existing 'variant data will not be copied' warning
  if (!capability.canCopyVariants) {
    const srcResult = await readBomVariants({
      server,
      material: sourceMaterial,
      plant: sourcePlant,
      bomUsage: sourceUsage,
      alternative: sourceAlternative,
      ...params
    });

    if (srcResult.count > 0) {
      return {
        copiedItems: [],
        failedItems: [],
        skippedItems: [],
        totalRowsCopied: 0,
        unsupported: true,
        status: 'unsupported',
        warning: {
          code: 'VARIANT_DATA_NOT_COPIED',
          count: srcResult.count,
          message: `The source BOM has ${srcResult.count} variant (size/colour deviation) row${srcResult.count === 1 ? '' : 's'}. Variant data will not be copied because the SAP system lacks the required RFC functions.`
        }
      };
    }
    return {
      copiedItems: [],
      failedItems: [],
      skippedItems: [],
      totalRowsCopied: 0,
      unsupported: true,
      status: 'unsupported',
      message: 'The SAP system lacks the required RFC functions for variant data.',
      warning: null
    };
  }

  // Read all variant rows from source BOM
  const srcResult = await readBomVariants({
    server,
    material: sourceMaterial,
    plant: sourcePlant,
    bomUsage: sourceUsage,
    alternative: sourceAlternative,
    ...params
  });

  if (srcResult.count === 0 || !srcResult.rows || srcResult.rows.length === 0) {
    return {
      copiedItems: [],
      failedItems: [],
      skippedItems: [],
      totalRowsCopied: 0,
      status: 'no_source_variants',
      message: 'Source BOM has no variant (size/colour deviation) rows.',
      warning: null
    };
  }

  const saveFn = capability.saveFunction?.name || getVariantSaveFunctionName();
  const readFn = capability.readFunction?.name || getVariantReadFunctionName();
  const tgtMat = String(targetMaterial || sourceMaterial).trim().toUpperCase();
  const tgtPlt = String(targetPlant || sourcePlant).trim().toUpperCase();
  const tgtUsg = String(targetUsage || sourceUsage || '1').trim();
  const tgtAlt = String(targetAlternative || '1').trim().padStart(2, '0');

  // Group source rows by source POSNR
  const rowsByItem = new Map();
  for (const r of srcResult.rows) {
    const itm = String(r.item || r.posnr || '').padStart(4, '0');
    if (!rowsByItem.has(itm)) rowsByItem.set(itm, []);
    rowsByItem.get(itm).push(r);
  }

  const copiedItems = [];
  const failedItems = [];
  const skippedItems = [];
  let totalRowsCopied = 0;

  for (const [srcPosnr, srcRows] of rowsByItem.entries()) {
    // The source item's real BOM component
    const srcRealComp = String(srcRows[0].component || srcRows[0].idnrk || '').replace(/^0+(?=\d)/, '');

    // Map to target item by POSNR and the item's real component
    const tgtItem = targetComponents.find((tc) => {
      const posMatch = String(tc.item || tc.posnr || '').padStart(4, '0') === srcPosnr;
      const tcComp = String(tc.component || tc.idnrk || '').replace(/^0+(?=\d)/, '');
      const compMatch = tcComp === srcRealComp;
      return posMatch && compMatch;
    }) || targetComponents.find((tc) => {
      return String(tc.item || tc.posnr || '').padStart(4, '0') === srcPosnr;
    });

    if (!tgtItem) {
      skippedItems.push({
        material: tgtMat,
        alternative: tgtAlt,
        item: srcPosnr,
        component: srcRealComp,
        reason: `Target BOM item with POSNR ${srcPosnr} (${srcRealComp}) was not found.`
      });
      continue;
    }

    const tgtPosnr = String(tgtItem.item || tgtItem.posnr || srcPosnr).padStart(4, '0');
    // Real component must ALWAYS be the BOM item's own component (STPO-IDNRK at the target POSNR, from the target components list)
    const realTgtComp = String(tgtItem.component || tgtItem.idnrk || srcRealComp).replace(/^0+(?=\d)/, '');

    // Keep comp_var_matnr only inside the rows (IT_VAR_QTY)
    const itVarQty = srcRows.map((r) => {
      const compVar = String(r.comp_var_matnr || r.compVariant || r.component || realTgtComp).replace(/^0+(?=\d)/, '');
      return {
        MATNR: tgtMat,
        VARIANT_MATNR: String(r.variant_matnr || r.variant || '').replace(/^0+(?=\d)/, ''),
        POSNR: tgtPosnr,
        IDNRK: realTgtComp,
        COMP_VAR_MATNR: compVar,
        DEV_MENGE: String(r.dev_menge ?? r.quantity ?? '0.000'),
        MEINS: String(r.meins || r.unit || '')
      };
    });

    // Variant codes different from the real BOM component
    const variantCodes = [...new Set(itVarQty.map((r) => r.COMP_VAR_MATNR).filter((v) => v && v !== realTgtComp))];
    const variantDetail = variantCodes.length > 0 ? ` [Variant: ${variantCodes.join(', ')}]` : '';

    // Write with save function (target POSNR and real BOM component as IV_IDNRK)
    let saveFailed = false;
    let saveErrMsg = '';

    if (isMock()) {
      setupVariantRfcInterfaces();
      const saveRes = handleMockRfcSave({
        IV_MATNR: tgtMat,
        IV_WERKS: tgtPlt,
        IV_STLAN: tgtUsg,
        IV_STLAL: tgtAlt,
        IV_IDNRK: realTgtComp,
        IV_POSNR: tgtPosnr,
        IT_VAR_QTY: itVarQty,
        IV_TEST: ''
      });
      const err = (saveRes.ET_RETURN || []).find((m) => m.TYPE === 'E');
      if (err) {
        saveFailed = true;
        saveErrMsg = err.MESSAGE || 'Error during mock save.';
      }
    } else {
      try {
        const res = await withClient(server, params, async (client) => {
          return client.call(saveFn, {
            IV_MATNR: tgtMat,
            IV_WERKS: tgtPlt,
            IV_STLAN: tgtUsg,
            IV_STLAL: tgtAlt,
            IV_IDNRK: realTgtComp,
            IV_POSNR: tgtPosnr,
            IT_VAR_QTY: itVarQty,
            IV_TEST: ''
          });
        });
        const err = (res?.ET_RETURN || []).find((m) => m.TYPE === 'E');
        if (err) {
          saveFailed = true;
          saveErrMsg = err.MESSAGE || 'Error in ET_RETURN.';
        }
      } catch (err) {
        saveFailed = true;
        saveErrMsg = err.message || 'RFC error during variant save.';
      }
    }

    if (saveFailed) {
      failedItems.push({
        material: tgtMat,
        alternative: tgtAlt,
        item: tgtPosnr,
        component: realTgtComp,
        variantCode: variantCodes.join(', '),
        variantCodes,
        reason: `${saveErrMsg}${variantDetail}`
      });
      continue;
    }

    // Read back and compare row counts (passing real BOM component as IV_IDNRK)
    let readBackCount = 0;
    if (isMock()) {
      const readRes = handleMockRfcRead({
        IV_MATNR: tgtMat,
        IV_WERKS: tgtPlt,
        IV_STLAN: tgtUsg,
        IV_STLAL: tgtAlt,
        IV_IDNRK: realTgtComp,
        IV_POSNR: tgtPosnr
      });
      readBackCount = (readRes.ET_VAR_QTY || []).length;
    } else {
      try {
        const readRes = await withClient(server, params, async (client) => {
          return client.call(readFn, {
            IV_MATNR: tgtMat,
            IV_WERKS: tgtPlt,
            IV_STLAN: tgtUsg,
            IV_STLAL: tgtAlt,
            IV_IDNRK: realTgtComp,
            IV_POSNR: tgtPosnr
          });
        });
        readBackCount = (readRes?.ET_VAR_QTY || []).length;
      } catch (rErr) {
        failedItems.push({
          material: tgtMat,
          alternative: tgtAlt,
          item: tgtPosnr,
          component: realTgtComp,
          variantCode: variantCodes.join(', '),
          variantCodes,
          reason: `Read-back check failed: ${rErr.message}${variantDetail}`
        });
        continue;
      }
    }

    if (readBackCount !== srcRows.length) {
      failedItems.push({
        material: tgtMat,
        alternative: tgtAlt,
        item: tgtPosnr,
        component: realTgtComp,
        variantCode: variantCodes.join(', '),
        variantCodes,
        reason: `Read-back count mismatch: source had ${srcRows.length} rows, target has ${readBackCount}.${variantDetail}`
      });
    } else {
      copiedItems.push({ material: tgtMat, alternative: tgtAlt, item: tgtPosnr, component: realTgtComp, count: srcRows.length });
      totalRowsCopied += srcRows.length;
    }
  }

  const sortedCopied = sortVariantRows(copiedItems);
  const sortedFailed = sortVariantRows(failedItems);
  const sortedSkipped = sortVariantRows(skippedItems);

  let warning = null;
  if (sortedFailed.length > 0 || sortedSkipped.length > 0) {
    const isPartial = sortedCopied.length > 0;
    const parts = [];
    if (sortedCopied.length > 0) parts.push(`${sortedCopied.length} item(s) copied`);
    if (sortedSkipped.length > 0) parts.push(`${sortedSkipped.length} item(s) skipped`);
    if (sortedFailed.length > 0) parts.push(`${sortedFailed.length} item(s) failed`);

    warning = {
      code: isPartial ? 'VARIANT_COPY_PARTIAL' : (sortedFailed.length > 0 ? 'VARIANT_COPY_FAILED' : 'VARIANT_COPY_PARTIAL'),
      message: `Variant data ${isPartial ? 'partially copied' : 'copy failed'}: ${parts.join(', ')}.`,
      copiedItems: sortedCopied,
      failedItems: sortedFailed,
      skippedItems: sortedSkipped
    };
  }

  return {
    copiedItems: sortedCopied,
    failedItems: sortedFailed,
    skippedItems: sortedSkipped,
    totalRowsCopied,
    warning
  };
}

/**
 * Warning for a copy that would drop variant data, or null when nothing would be lost.
 */
export async function getCopyVariantWarning({ server, sourceMaterial, sourcePlant, sourceUsage = '1', sourceAlternative = '1', ...params } = {}) {
  try {
    const capability = await getVariantCapability(server, params);
    if (!capability.isFashion) return null;

    const result = await readBomVariants({
      server,
      material: sourceMaterial,
      plant: sourcePlant,
      bomUsage: sourceUsage,
      alternative: sourceAlternative || '1',
      ...params
    });

    if (result.count === 0) return null;

    if (!capability.canCopyVariants) {
      return {
        code: 'VARIANT_DATA_NOT_COPIED',
        count: result.count,
        message: `The source BOM has ${result.count} variant (size/colour deviation) row${result.count === 1 ? '' : 's'}. ` +
          'Copy BOM does not copy variant data on this server because required RFC functions are missing. Maintain them in SAP after the copy.'
      };
    }

    return null;
  } catch {
    return null;
  }
}

const VALID_VARIANT_QTY_RE = /^-?\d+(?:\.\d{1,3})?$/;

/**
 * Validate variant deviation edits submitted from single Create BOM
 * (finite numbers with at most 3 decimal places; negative and zero allowed).
 */
export function validateVariantEditsPayload(variantEdits = []) {
  const errors = [];
  if (!Array.isArray(variantEdits)) {
    return { valid: true, errors: [] };
  }

  for (const itm of variantEdits) {
    const itemLabel = String(itm.itemNo || itm.item || itm.posnr || '').trim() || 'item';
    const compLabel = normalizeMatrixMat(itm.component || itm.idnrk || '');
    const changedRows = Array.isArray(itm.changedRows) ? itm.changedRows : [];

    for (const row of changedRows) {
      const varCode = String(row.variant_matnr || row.variant || '').trim();
      const rawQty = normalizeVariantQtyStr(row.dev_menge ?? row.quantity ?? '');
      if (!varCode) {
        errors.push(`Item ${itemLabel} (${compLabel}): header variant code is missing.`);
        continue;
      }
      if (!rawQty) {
        errors.push(`Item ${itemLabel} (${compLabel}, ${varCode}): empty deviation quantity is not allowed.`);
        continue;
      }
      if (!VALID_VARIANT_QTY_RE.test(rawQty)) {
        errors.push(`Item ${itemLabel} (${compLabel}, ${varCode}): quantity "${rawQty}" must be a number with up to 3 decimal places.`);
        continue;
      }
      const num = Number(rawQty);
      if (!Number.isFinite(num)) {
        errors.push(`Item ${itemLabel} (${compLabel}, ${varCode}): quantity "${rawQty}" is not a valid number.`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Map edited Create BOM items to the real SAP BOM items read back after creation.
 * Strategy:
 *  1. Unique exact match on (POSNR, component).
 *  2. Multiple SAP rows sharing (POSNR, component) -> ambiguous duplicate, skip.
 *  3. When SAP assigns item numbers that differ from user numbers:
 *     - Skip if component is missing or duplicated in expected/SAP items (ambiguous).
 *     - Map and verify by order + component when unique.
 */
export function mapVariantItemsToSapBomItems({ variantEdits = [], expectedComponents = [], sapComponents = [] } = {}) {
  const mapped = [];
  const skipped = [];
  const usedSapIndices = new Set();

  const normPos = (v) => String(v || '').trim().padStart(4, '0');
  const getSapComp = (s) => normalizeMatrixMat(s.component || s.rawComponent || s.idnrk || s.IDNRK || '');
  const getSapPos = (s) => normPos(s.itemNo || s.item || s.posnr || s.POSNR || '');

  for (const edit of variantEdits) {
    const reqPosnr = normPos(edit.itemNo || edit.item || edit.posnr || '');
    const reqComp = normalizeMatrixMat(edit.component || edit.idnrk || '');
    const changedRows = Array.isArray(edit.changedRows) ? edit.changedRows : [];
    if (changedRows.length === 0) continue;

    // Locate expected index
    const expIdx = Number.isInteger(edit.rowIndex) && expectedComponents[edit.rowIndex]
      ? edit.rowIndex
      : expectedComponents.findIndex((c) => normPos(c.itemNo || c.item || '') === reqPosnr && normalizeMatrixMat(c.component || c.idnrk || '') === reqComp);

    // 1. Exact (POSNR, component) match
    const exactIndices = [];
    sapComponents.forEach((s, idx) => {
      if (getSapPos(s) === reqPosnr && getSapComp(s) === reqComp) {
        exactIndices.push(idx);
      }
    });

    if (exactIndices.length > 1) {
      skipped.push({
        item: reqPosnr,
        component: reqComp,
        reason: `Ambiguous mapping: ${exactIndices.length} SAP BOM items share item ${reqPosnr} and component ${reqComp}.`
      });
      continue;
    }

    if (exactIndices.length === 1) {
      const idx = exactIndices[0];
      if (usedSapIndices.has(idx)) {
        skipped.push({
          item: reqPosnr,
          component: reqComp,
          reason: `Ambiguous mapping: duplicate variant edits targeted SAP item ${reqPosnr} (${reqComp}).`
        });
        continue;
      }
      usedSapIndices.add(idx);
      mapped.push({ edit, sapItem: sapComponents[idx], sapPosnr: getSapPos(sapComponents[idx]), realComp: getSapComp(sapComponents[idx]) });
      continue;
    }

    // 2. SAP may have assigned its own POSNR -> match by order + component and verify ambiguity
    const sapByCompIndices = [];
    sapComponents.forEach((s, idx) => {
      if (getSapComp(s) === reqComp) sapByCompIndices.push(idx);
    });
    const expByCompCount = expectedComponents.filter((c) => normalizeMatrixMat(c.component || c.idnrk || '') === reqComp).length;

    if (sapByCompIndices.length === 0) {
      skipped.push({
        item: reqPosnr,
        component: reqComp,
        reason: `Created SAP BOM has no item with component ${reqComp} (requested item ${reqPosnr}).`
      });
      continue;
    }

    if (sapByCompIndices.length > 1 || expByCompCount > 1) {
      skipped.push({
        item: reqPosnr,
        component: reqComp,
        reason: `Ambiguous mapping for item ${reqPosnr} (${reqComp}): component ${reqComp} appears ${Math.max(sapByCompIndices.length, expByCompCount)} times and SAP item number did not match ${reqPosnr}.`
      });
      continue;
    }

    // Check order position first
    let chosenIdx = -1;
    if (expIdx >= 0 && sapComponents[expIdx] && getSapComp(sapComponents[expIdx]) === reqComp) {
      chosenIdx = expIdx;
    } else if (sapByCompIndices.length === 1) {
      chosenIdx = sapByCompIndices[0];
    }

    if (chosenIdx < 0 || usedSapIndices.has(chosenIdx)) {
      skipped.push({
        item: reqPosnr,
        component: reqComp,
        reason: `Could not unambiguously map item ${reqPosnr} (${reqComp}) to a created SAP BOM item.`
      });
      continue;
    }

    usedSapIndices.add(chosenIdx);
    const chosenSap = sapComponents[chosenIdx];
    mapped.push({ edit, sapItem: chosenSap, sapPosnr: getSapPos(chosenSap), realComp: getSapComp(chosenSap) });
  }

  return { mapped, skipped };
}

/**
 * After a single Create BOM succeeds in SAP, save variant cells item-by-item,
 * read them back via the read function and verify values. Never throws.
 */
export async function saveCreatedBomVariants({
  server,
  client,
  material,
  plant,
  bomUsage = '1',
  alternative = '1',
  variantEdits = [],
  expectedComponents = [],
  sapComponents = [],
  user = {}
} = {}) {
  if (!Array.isArray(variantEdits) || variantEdits.length === 0) {
    return null;
  }

  const capability = await getVariantCapability(server, { client, user });
  const supported = Boolean(
    capability.isFashion &&
    capability.readFunction?.remoteEnabled &&
    capability.saveFunction?.remoteEnabled
  );

  if (!supported) {
    return {
      supported: false,
      unsupported: true,
      status: 'unsupported',
      savedItems: [],
      failedItems: [],
      skippedItems: [],
      totalRowsSaved: 0,
      warning: {
        code: 'VARIANT_SAVE_NOT_SUPPORTED',
        message: capability.reason || 'The SAP system lacks the required RFC functions for variant data.'
      }
    };
  }

  const { mapped, skipped: skippedItems } = mapVariantItemsToSapBomItems({
    variantEdits,
    expectedComponents,
    sapComponents
  });

  const saveFn = capability.saveFunction?.name || getVariantSaveFunctionName();
  const readFn = capability.readFunction?.name || getVariantReadFunctionName();
  const matnr = String(material || '').trim().toUpperCase();
  const werks = String(plant || '').trim().toUpperCase();
  const stlan = String(bomUsage || '1').trim();
  const stlal = String(alternative || '1').trim().padStart(2, '0');

  const savedItems = [];
  const failedItems = [];
  let totalRowsSaved = 0;

  for (const entry of mapped) {
    const { edit, sapPosnr, realComp } = entry;
    const changedRows = edit.changedRows || [];
    const itVarQty = changedRows.map((r) => {
      const rawCompVar = String(r.comp_var_matnr || r.componentVariant || '').trim();
      const compVar = rawCompVar ? normalizeMatrixMat(rawCompVar) : realComp;
      return {
        MATNR: matnr,
        VARIANT_MATNR: normalizeMatrixMat(r.variant_matnr || r.variant || ''),
        POSNR: sapPosnr,
        IDNRK: realComp,
        COMP_VAR_MATNR: compVar,
        DEV_MENGE: String(r.dev_menge ?? r.quantity ?? '0.000'),
        MEINS: String(r.meins || r.unit || entry.sapItem?.unit || '').trim().toUpperCase()
      };
    });

    const variantCodes = [...new Set(itVarQty.map((r) => r.COMP_VAR_MATNR).filter((v) => v && v !== realComp))];
    const variantDetail = variantCodes.length > 0 ? ` [Variant: ${variantCodes.join(', ')}]` : '';

    let saveReturnMsgs = [];
    let saveErrorMsg = '';

    if (isMock() && !client) {
      setupVariantRfcInterfaces();
      const saveRes = handleMockRfcSave({
        IV_MATNR: matnr,
        IV_WERKS: werks,
        IV_STLAN: stlan,
        IV_STLAL: stlal,
        IV_IDNRK: realComp,
        IV_POSNR: sapPosnr,
        IT_VAR_QTY: itVarQty,
        IV_TEST: ''
      });
      saveReturnMsgs = saveRes.ET_RETURN || [];
    } else {
      try {
        const res = await withClient(server, { client, user }, async (activeClient) => (
          activeClient.call(saveFn, {
            IV_MATNR: matnr,
            IV_WERKS: werks,
            IV_STLAN: stlan,
            IV_STLAL: stlal,
            IV_IDNRK: realComp,
            IV_POSNR: sapPosnr,
            IT_VAR_QTY: itVarQty,
            IV_TEST: ''
          })
        ));
        saveReturnMsgs = res?.ET_RETURN || [];
      } catch (err) {
        saveErrorMsg = err.message || 'RFC call to save variant data failed.';
      }
    }

    const errMessage = saveReturnMsgs.find((m) => m.TYPE === 'E');
    if (saveErrorMsg || errMessage) {
      failedItems.push({
        item: sapPosnr,
        component: realComp,
        variantCode: variantCodes.join(', '),
        variantCodes,
        reason: `${saveErrorMsg || errMessage.MESSAGE || 'Save rejected with error in ET_RETURN.'}${variantDetail}`
      });
      continue;
    }

    // Read back and compare every changed cell
    let readBackRows = [];
    let readErrMsg = '';
    if (isMock() && !client) {
      const readRes = handleMockRfcRead({
        IV_MATNR: matnr,
        IV_WERKS: werks,
        IV_STLAN: stlan,
        IV_STLAL: stlal,
        IV_IDNRK: realComp,
        IV_POSNR: sapPosnr
      });
      readBackRows = readRes.ET_VAR_QTY || [];
    } else {
      try {
        const readRes = await withClient(server, { client, user }, async (activeClient) => (
          activeClient.call(readFn, {
            IV_MATNR: matnr,
            IV_WERKS: werks,
            IV_STLAN: stlan,
            IV_STLAL: stlal,
            IV_IDNRK: realComp,
            IV_POSNR: sapPosnr
          })
        ));
        readBackRows = readRes?.ET_VAR_QTY || [];
      } catch (rErr) {
        readErrMsg = rErr.message || 'RFC error during variant read-back.';
      }
    }

    if (readErrMsg) {
      failedItems.push({
        item: sapPosnr,
        component: realComp,
        variantCode: variantCodes.join(', '),
        variantCodes,
        reason: `Read-back verification failed: ${readErrMsg}${variantDetail}`
      });
      continue;
    }

    let mismatchDetail = '';
    for (const expected of itVarQty) {
      const expVar = normalizeMatrixMat(expected.VARIANT_MATNR);
      const expCompVar = normalizeMatrixMat(expected.COMP_VAR_MATNR || realComp);
      const expQty = parseVariantQty(expected.DEV_MENGE ?? '0');

      const match = readBackRows.find((r) => {
        const rVar = normalizeMatrixMat(r.VARIANT_MATNR || r.variant_matnr || r.MATNR || '');
        const rCompVar = normalizeMatrixMat(r.COMP_VAR_MATNR || r.comp_var_matnr || r.IDNRK || '');
        return rVar === expVar && (rCompVar === expCompVar || !expCompVar);
      });

      if (!match) {
        mismatchDetail = `Cell for variant ${expVar} was not returned in read-back.`;
        break;
      }

      const actualQty = parseVariantQty(match.DEV_MENGE ?? match.dev_menge ?? match.MENGE ?? '0');
      if (Math.abs(actualQty - expQty) > 0.0001) {
        mismatchDetail = `Cell ${expVar} quantity mismatch: expected ${expQty}, read back ${actualQty}.`;
        break;
      }
    }

    if (mismatchDetail) {
      failedItems.push({
        item: sapPosnr,
        component: realComp,
        variantCode: variantCodes.join(', '),
        variantCodes,
        reason: `Read-back verification mismatch: ${mismatchDetail}${variantDetail}`
      });
    } else {
      savedItems.push({ item: sapPosnr, component: realComp, count: changedRows.length });
      totalRowsSaved += changedRows.length;
    }
  }

  const sortedSaved = sortVariantRows(savedItems);
  const sortedFailed = sortVariantRows(failedItems);
  const sortedSkipped = sortVariantRows(skippedItems);

  let warning = null;
  if (sortedFailed.length > 0 || sortedSkipped.length > 0) {
    const isPartial = sortedSaved.length > 0;
    const parts = [];
    if (sortedSaved.length > 0) parts.push(`${sortedSaved.length} item(s) saved`);
    if (sortedSkipped.length > 0) parts.push(`${sortedSkipped.length} item(s) skipped`);
    if (sortedFailed.length > 0) parts.push(`${sortedFailed.length} item(s) failed`);
    warning = {
      code: isPartial ? 'VARIANT_SAVE_PARTIAL' : 'VARIANT_SAVE_FAILED',
      message: `Variant data ${isPartial ? 'partially saved' : 'save failed'}: ${parts.join(', ')}.`,
      savedItems: sortedSaved,
      failedItems: sortedFailed,
      skippedItems: sortedSkipped
    };
  }

  const status = sortedFailed.length === 0 && sortedSkipped.length === 0
    ? 'saved'
    : (sortedSaved.length > 0 ? 'partial' : (sortedFailed.length > 0 ? 'failed' : 'skipped'));

  return {
    supported: true,
    status,
    savedItems: sortedSaved,
    failedItems: sortedFailed,
    skippedItems: sortedSkipped,
    totalRowsSaved,
    warning
  };
}
