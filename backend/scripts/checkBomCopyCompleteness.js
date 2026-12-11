/**
 * checkBomCopyCompleteness.js
 *
 * Standalone Read-Only Verification Script for BOM Copy Operations.
 * Compares all standard (MAST, STKO, STAS, STPO, STPU) and Fashion (FSH_BOM_VD, FSH_BOM_STPO)
 * tables between a Source BOM and a Target BOM.
 *
 * SAFETY GUARDS:
 * 1. Read-only: executes only RFC_READ_TABLE. Never writes to SAP.
 * 2. Sandbox only: strictly verifies ashost === SAP_SANDBOX_HOST (environment variable) and aborts on any other host.
 * 3. Never prints passwords or encryption keys.
 * 4. Runs only upon explicit user execution from CLI with --serverId <id>.
 * 5. Closes RFC connection cleanly on success and error to avoid async.c assertion.
 *
 * USAGE:
 *   node backend/scripts/checkBomCopyCompleteness.js --serverId <id> --srcMat A1BH0214C --srcPlt 1012 --srcUsg 1 --srcAlt 30 --tgtMat A1BH0214C --tgtPlt 1012 --tgtUsg 1 --tgtAlt 31
 */

import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { getSapConnectionPool, RFC_PRIORITY } from '../services/sapConnectionPool.js';
import { formatRfcTableOptions, toSapMatnr } from '../services/sapRfcClient.js';
import { decryptPassword } from '../utils/crypto.js';

// Load .env by absolute path relative to this script file
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const envPath = path.resolve(__dirname, '../.env');
dotenv.config({ path: envPath });

// Technical fields to ignore during comparison
export const IGNORED_FIELDS = new Set([
  'MANDT', 'STLNR', 'STLKN', 'STPOZ', 'ANDAT', 'ANNAM', 'AEDAT', 'AENAM',
  'VGKNT', 'VGPOS', 'GUID', 'STTYP', 'STLTY'
]);

/**
 * Pure comparison logic between Source BOM data and Target BOM data.
 * Can be unit tested with mocks without any SAP connection.
 */
export function compareBoms(sourceData, targetData) {
  const report = {
    tables: {},
    itemDifferences: [],
    summary: {
      totalItems: 0,
      fullyCopiedItems: 0,
      itemsWithDiffs: 0,
      missingTables: [],
      orphanVdRows: 0
    }
  };

  const srcItems = sourceData.STPO || [];
  const tgtItems = targetData.STPO || [];

  // Filter FSH_BOM_VD to only rows whose STLKN belongs to an active item of the alternative being checked
  const srcVdActive = filterVdByActiveItems(sourceData.FSH_BOM_VD || [], srcItems);
  const tgtVdActive = filterVdByActiveItems(targetData.FSH_BOM_VD || [], tgtItems);

  // Compute orphan rows (nodes not linked to any active STAS/STPO item)
  const allActiveStlkns = new Set([
    ...srcItems.map(i => String(i.STLKN || '').trim()),
    ...tgtItems.map(i => String(i.STLKN || '').trim()),
    ...(sourceData.STAS || []).map(i => String(i.STLKN || '').trim()),
    ...(targetData.STAS || []).map(i => String(i.STLKN || '').trim()),
    ...(sourceData._allActiveStlkns || []),
    ...(targetData._allActiveStlkns || [])
  ].filter(Boolean));

  if (sourceData.orphanFshBomVdCount !== undefined) {
    report.summary.orphanVdRows = sourceData.orphanFshBomVdCount;
  } else {
    const rawVd = [...(sourceData._rawFshBomVd || sourceData.FSH_BOM_VD || [])];
    const seenOrphans = new Set();
    for (const r of rawVd) {
      const stlkn = String(r.STLKN || '').trim();
      if (stlkn && !allActiveStlkns.has(stlkn)) {
        const k = `${r.STLNR || ''}|${stlkn}|${r.STPOZ || ''}|${r.MATNR || ''}|${r.IDNRK || ''}`;
        seenOrphans.add(k);
      }
    }
    report.summary.orphanVdRows = seenOrphans.size;
  }

  // 1. Table row count comparison
  const allTables = new Set([...Object.keys(sourceData || {}), ...Object.keys(targetData || {})]);
  for (const table of allTables) {
    if (table.startsWith('_') || table === 'orphanFshBomVdCount') continue;
    let srcRows = sourceData[table] || [];
    let tgtRows = targetData[table] || [];
    if (table === 'FSH_BOM_VD') {
      srcRows = srcVdActive;
      tgtRows = tgtVdActive;
    }
    const status = srcRows.length === tgtRows.length
      ? 'OK'
      : (tgtRows.length === 0 && srcRows.length > 0 ? 'MISSING IN TARGET' : 'DIFFERENT VALUE');
    report.tables[table] = {
      sourceCount: srcRows.length,
      targetCount: tgtRows.length,
      status
    };
    if (status !== 'OK') {
      report.summary.missingTables.push(table);
    }
  }

  // 2. Map source items to target items by item number (POSNR)
  const tgtItemMap = new Map();
  for (const itm of tgtItems) {
    const pos = String(itm.POSNR || itm.posnr || '').padStart(4, '0');
    if (pos) tgtItemMap.set(pos, itm);
  }

  // Build item-level maps for Fashion deviation (FSH_BOM_VD) and item controls (FSH_BOM_STPO)
  const srcVdByItem = groupVdByItem(srcVdActive, srcItems);
  const tgtVdByItem = groupVdByItem(tgtVdActive, tgtItems);
  const srcFshStpoByItem = groupFshStpoByItem(sourceData.FSH_BOM_STPO || [], srcItems);
  const tgtFshStpoByItem = groupFshStpoByItem(targetData.FSH_BOM_STPO || [], tgtItems);

  report.summary.totalItems = srcItems.length;


  for (const srcItm of srcItems) {
    const pos = String(srcItm.POSNR || srcItm.posnr || '').padStart(4, '0');
    const comp = String(srcItm.IDNRK || srcItm.idnrk || srcItm.component || '').trim();
    const tgtItm = tgtItemMap.get(pos);

    const diffs = [];

    if (!tgtItm) {
      diffs.push({
        field: 'ITEM',
        sourceVal: `${pos} (${comp})`,
        targetVal: 'NOT FOUND',
        status: 'MISSING IN TARGET'
      });
    } else {
      // Compare business fields of STPO
      const allFields = new Set([...Object.keys(srcItm), ...Object.keys(tgtItm)]);
      for (const f of allFields) {
        const upperF = f.toUpperCase();
        if (IGNORED_FIELDS.has(upperF)) continue;

        let sVal = String(srcItm[f] !== undefined ? srcItm[f] : '').trim();
        let tVal = String(tgtItm[f] !== undefined ? tgtItm[f] : '').trim();

        // Normalize numeric quantities (e.g. "100.000" vs "100")
        if (upperF === 'MENGE' || upperF === 'COMP_QTY' || upperF === 'BMENG') {
          const numS = parseFloat(sVal);
          const numT = parseFloat(tVal);
          if (!isNaN(numS) && !isNaN(numT) && Math.abs(numS - numT) < 0.0001) {
            continue;
          }
        }

        if (sVal !== tVal) {
          diffs.push({
            field: upperF,
            sourceVal: sVal,
            targetVal: tVal,
            status: tVal === '' ? 'MISSING IN TARGET' : 'DIFFERENT VALUE'
          });
        }
      }

      // Compare Fashion variant deviation quantities (FSH_BOM_VD) per item
      // Key: item number + variant material MATNR + component IDNRK
      const sVdList = srcVdByItem.get(pos) || [];
      const tVdList = tgtVdByItem.get(pos) || [];

      if (sVdList.length > 0 || tVdList.length > 0) {
        const makeKey = (r) => `${pos}|${String(r.MATNR || '').trim().toUpperCase()}|${String(r.IDNRK || '').trim().toUpperCase()}`;
        const tVdMap = new Map();
        for (const r of tVdList) {
          tVdMap.set(makeKey(r), r);
        }

        let missingInTgtCount = 0;
        let diffQtyCount = 0;

        for (const sRow of sVdList) {
          const k = makeKey(sRow);
          const tRow = tVdMap.get(k);
          if (!tRow) {
            missingInTgtCount++;
          } else {
            const sMenge = parseFloat(sRow.MENGE || 0);
            const tMenge = parseFloat(tRow.MENGE || 0);
            const sMeins = String(sRow.MEINS || '').trim().toUpperCase();
            const tMeins = String(tRow.MEINS || '').trim().toUpperCase();
            if (Math.abs(sMenge - tMenge) > 0.0001 || (sMeins && tMeins && sMeins !== tMeins)) {
              diffQtyCount++;
            }
          }
        }

        if (missingInTgtCount > 0 || diffQtyCount > 0 || sVdList.length !== tVdList.length) {
          const status = (missingInTgtCount > 0 || (sVdList.length > 0 && tVdList.length === 0))
            ? 'MISSING IN TARGET'
            : 'DIFFERENT VALUE';
          diffs.push({
            field: 'FSH_BOM_VD',
            sourceVal: `${sVdList.length} rows`,
            targetVal: `${tVdList.length} rows`,
            details: {
              sourceRows: sVdList.length,
              targetRows: tVdList.length,
              missingRows: missingInTgtCount,
              differentQtyOrUnit: diffQtyCount
            },
            status
          });
        }
      }

      // Compare Fashion BOM item parameters (FSH_BOM_STPO)
      const sFshStpo = srcFshStpoByItem.get(pos) || [];
      const tFshStpo = tgtFshStpoByItem.get(pos) || [];
      if (sFshStpo.length > 0 || tFshStpo.length > 0) {
        if (sFshStpo.length > 0 && tFshStpo.length === 0) {
          diffs.push({
            field: 'FSH_BOM_STPO',
            sourceVal: `${sFshStpo.length} rows`,
            targetVal: '0 rows',
            status: 'MISSING IN TARGET'
          });
        } else if (sFshStpo.length !== tFshStpo.length) {
          diffs.push({
            field: 'FSH_BOM_STPO',
            sourceVal: `${sFshStpo.length} rows`,
            targetVal: `${tFshStpo.length} rows`,
            status: 'DIFFERENT VALUE'
          });
        }
      }
    }

    if (diffs.length === 0) {
      report.summary.fullyCopiedItems++;
      report.itemDifferences.push({
        item: pos,
        component: comp,
        status: 'OK',
        diffs: []
      });
    } else {
      report.summary.itemsWithDiffs++;
      report.itemDifferences.push({
        item: pos,
        component: comp,
        status: diffs.some(d => d.status === 'MISSING IN TARGET') ? 'MISSING IN TARGET' : 'DIFFERENT VALUE',
        diffs
      });
    }
  }

  return report;
}

export function filterVdByActiveItems(vdRows, stpoItems) {
  const activeStlkns = new Set(stpoItems.map(i => String(i.STLKN || '').trim()).filter(Boolean));
  if (activeStlkns.size === 0) {
    return vdRows;
  }
  return vdRows.filter(r => {
    const stlkn = String(r.STLKN || '').trim();
    if (stlkn) return activeStlkns.has(stlkn);
    const pos = String(r.POSNR || r.posnr || '').padStart(4, '0');
    return stpoItems.some(i => String(i.POSNR || i.posnr || '').padStart(4, '0') === pos);
  });
}

export function groupVdByItem(vdRows, stpoItems) {
  const map = new Map();
  const stlknToPos = new Map();
  for (const itm of stpoItems) {
    const pos = String(itm.POSNR || itm.posnr || '').padStart(4, '0');
    if (itm.STLKN && pos) {
      stlknToPos.set(String(itm.STLKN).trim(), pos);
    }
  }

  for (const row of vdRows) {
    let pos = row.POSNR || row.posnr ? String(row.POSNR || row.posnr).padStart(4, '0') : '';
    if (!pos && row.STLKN) {
      pos = stlknToPos.get(String(row.STLKN).trim()) || '';
    }

    if (pos && pos !== '0000') {
      if (!map.has(pos)) map.set(pos, []);
      map.get(pos).push(row);
    }
  }
  return map;
}


export function groupFshStpoByItem(fshStpoRows, stpoItems) {
  const map = new Map();
  for (const row of fshStpoRows) {
    let pos = row.POSNR || row.posnr ? String(row.POSNR || row.posnr).padStart(4, '0') : '';
    if (!pos && row.FSH_BOM_COMP) {
      const comp = String(row.FSH_BOM_COMP).trim();
      const matched = stpoItems.find(i => {
        const itemComp = String(i.IDNRK || i.idnrk || i.component || '').trim();
        return comp === itemComp || comp.replace(/^0+/, '') === itemComp.replace(/^0+/, '');
      });
      if (matched) {
        pos = String(matched.POSNR || matched.posnr || '').padStart(4, '0');
      }
    }
    if (pos && pos !== '0000') {
      if (!map.has(pos)) map.set(pos, []);
      map.get(pos).push(row);
    }
  }
  return map;
}


// Read BOM tables via RFC_READ_TABLE
async function readBomData(client, { material, plant, bomUsage = '1', alternative = '01' }) {
  const cleanMat = String(material).trim().toUpperCase();
  const cleanPlt = String(plant).trim();
  const cleanUsg = String(bomUsage).trim();
  const cleanAlt = String(alternative).padStart(2, '0');

  const data = {
    MAST: [],
    STKO: [],
    STAS: [],
    STPO: [],
    STPU: [],
    FSH_BOM_VD: [],
    FSH_BOM_STPO: []
  };

  // 1. MAST
  const mastRes = await client.call('RFC_READ_TABLE', {
    QUERY_TABLE: 'MAST',
    DELIMITER: '|',
    OPTIONS: formatRfcTableOptions(`MATNR = '${toSapMatnr(cleanMat)}' AND WERKS = '${cleanPlt}' AND STLAN = '${cleanUsg}' AND STLAL = '${cleanAlt}'`),
    FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'WERKS' }, { FIELDNAME: 'STLAN' }, { FIELDNAME: 'STLAL' }, { FIELDNAME: 'STLNR' }],
    DATA: []
  });
  data.MAST = parseTableRows(mastRes);
  if (data.MAST.length === 0) return data;
  const stlnr = data.MAST[0].STLNR;

  // 2. STKO
  const stkoRes = await client.call('RFC_READ_TABLE', {
    QUERY_TABLE: 'STKO',
    DELIMITER: '|',
    OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}' AND STLAL = '${cleanAlt}'`),
    FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }, { FIELDNAME: 'BMENG' }, { FIELDNAME: 'BMEIN' }, { FIELDNAME: 'STLST' }, { FIELDNAME: 'DATUV' }],
    DATA: []
  });
  data.STKO = parseTableRows(stkoRes);

  // 3. STAS
  const stasRes = await client.call('RFC_READ_TABLE', {
    QUERY_TABLE: 'STAS',
    DELIMITER: '|',
    OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}' AND LKENZ = ''`),
    FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }, { FIELDNAME: 'STLKN' }, { FIELDNAME: 'STPOZ' }],
    DATA: []
  });
  const allStas = parseTableRows(stasRes);
  data.STAS = allStas.filter(d => String(d.STLAL).padStart(2, '0') === cleanAlt);
  const activeStlkns = data.STAS.map(d => String(d.STLKN).trim());
  const otherAltStlkns = new Set(
    allStas.filter(d => String(d.STLAL).padStart(2, '0') !== cleanAlt).map(d => String(d.STLKN).trim())
  );

  // 4. STPO
  for (const stlkn of activeStlkns) {
    const stpoRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'STPO',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}' AND STLKN = '${stlkn}'`),
      FIELDS: [
        { FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLKN' }, { FIELDNAME: 'STPOZ' },
        { FIELDNAME: 'POSNR' }, { FIELDNAME: 'IDNRK' }, { FIELDNAME: 'POSTP' },
        { FIELDNAME: 'MENGE' }, { FIELDNAME: 'MEINS' }, { FIELDNAME: 'LGORT' },
        { FIELDNAME: 'POTX1' }, { FIELDNAME: 'SANKA' }, { FIELDNAME: 'SANKO' }
      ],
      DATA: []
    });
    const parsed = parseTableRows(stpoRes);
    if (parsed.length > 0) data.STPO.push(parsed[0]);
  }

  // 5. STPU (Sub-items)
  for (const stlkn of activeStlkns) {
    try {
      const stpuRes = await client.call('RFC_READ_TABLE', {
        QUERY_TABLE: 'STPU',
        DELIMITER: '|',
        OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}' AND STLKN = '${stlkn}'`),
        FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLKN' }, { FIELDNAME: 'UPOSZ' }, { FIELDNAME: 'UPMNG' }, { FIELDNAME: 'UPMEI' }, { FIELDNAME: 'EBORT' }],
        DATA: []
      });
      data.STPU.push(...parseTableRows(stpuRes));
    } catch {}
  }

  // 6. FSH_BOM_VD (Fashion Deviation Quantities)
  try {
    const vdRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'FSH_BOM_VD',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`STLNR = '${stlnr}'`),
      FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLKN' }, { FIELDNAME: 'STPOZ' }, { FIELDNAME: 'MATNR' }, { FIELDNAME: 'IDNRK' }, { FIELDNAME: 'MENGE' }, { FIELDNAME: 'MEINS' }],
      DATA: []
    });
    const rawVd = parseTableRows(vdRes);
    const activeSet = new Set(activeStlkns);
    const allStasActiveSet = new Set(allStas.map(d => String(d.STLKN).trim()));

    // Count only rows whose STLKN belongs to an active item of the alternative being checked
    data.FSH_BOM_VD = rawVd.filter(row => activeSet.has(String(row.STLKN || '').trim()));
    data._rawFshBomVd = rawVd;
    data._allActiveStlkns = Array.from(allStasActiveSet);
    data.orphanFshBomVdCount = rawVd.filter(row => !allStasActiveSet.has(String(row.STLKN || '').trim())).length;
  } catch {}


  // 7. FSH_BOM_STPO
  try {
    const fshStpoRes = await client.call('RFC_READ_TABLE', {
      QUERY_TABLE: 'FSH_BOM_STPO',
      DELIMITER: '|',
      OPTIONS: formatRfcTableOptions(`WERKS = '${cleanPlt}'`),
      FIELDS: [{ FIELDNAME: 'WERKS' }, { FIELDNAME: 'FSH_BOM_COMP' }, { FIELDNAME: 'FSH_BOM_OVWR' }],
      DATA: []
    });
    const compSet = new Set(data.STPO.map(i => String(i.IDNRK || '').trim().replace(/^0+/, '')));
    data.FSH_BOM_STPO = parseTableRows(fshStpoRes).filter(row => {
      const c = String(row.FSH_BOM_COMP || '').trim().replace(/^0+/, '');
      return compSet.has(c);
    });
  } catch {}


  return data;
}

function parseTableRows(res) {
  if (!res || !res.DATA || !res.FIELDS) return [];
  const fields = res.FIELDS.map(f => f.FIELDNAME);
  return res.DATA.map(d => {
    const parts = d.WA.split('|');
    const row = {};
    fields.forEach((f, idx) => {
      row[f] = parts[idx] ? parts[idx].trim() : '';
    });
    return row;
  });
}

// CLI Execution Runner
async function main() {
  const args = process.argv.slice(2);

  const getArg = (key) => {
    const idx = args.indexOf(key);
    return idx >= 0 && args[idx + 1] ? args[idx + 1].trim() : '';
  };

  const serverId = getArg('--serverId');
  if (!serverId) {
    console.log('Pass --serverId <id>');
    process.exitCode = 1;
    return;
  }

  // Parse BOM arguments
  let srcMat = getArg('--srcMat');
  let srcPlt = getArg('--srcPlt');
  let srcUsg = getArg('--srcUsg') || '1';
  let srcAlt = getArg('--srcAlt') || '01';
  let tgtMat = getArg('--tgtMat');
  let tgtPlt = getArg('--tgtPlt');
  let tgtUsg = getArg('--tgtUsg') || '1';
  let tgtAlt = getArg('--tgtAlt') || '01';

  // Support positional parameters after --serverId <id>
  const nonFlagArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      i++; // skip flag value
    } else {
      nonFlagArgs.push(args[i]);
    }
  }
  if (!srcMat && nonFlagArgs.length >= 8) {
    [srcMat, srcPlt, srcUsg, srcAlt, tgtMat, tgtPlt, tgtUsg, tgtAlt] = nonFlagArgs;
  }

  if (!srcMat || !srcPlt || !tgtMat || !tgtPlt) {
    console.log('Usage: node backend/scripts/checkBomCopyCompleteness.js --serverId <id> --srcMat <m> --srcPlt <p> --srcUsg <u> --srcAlt <a> --tgtMat <m> --tgtPlt <p> --tgtUsg <u> --tgtAlt <a>');
    process.exitCode = 1;
    return;
  }

  // Load server from Supabase
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Missing Supabase configuration in environment.');
    process.exitCode = 1;
    return;
  }

  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const { data: server, error } = await sb.from('sap_servers').select('*').eq('id', serverId).single();
  if (error || !server) {
    console.error(`Server with id "${serverId}" not found.`);
    process.exitCode = 1;
    return;
  }

  // Sandbox-only check
  const cleanHost = String(server.ashost || server.host || '').trim();
  const sandboxHost = String(process.env.SAP_SANDBOX_HOST || '').trim();
  if (!sandboxHost || cleanHost !== sandboxHost) {
    console.error(`SECURITY ABORT: Host "${cleanHost}" is not the sandbox host (SAP_SANDBOX_HOST). Execution blocked.`);
    process.exitCode = 1;
    return;
  }

  // Decrypt password using ENCRYPTION_KEY (never print password or key)
  if (!server.sap_password && server.sap_password_encrypted) {
    try {
      server.sap_password = decryptPassword(server.sap_password_encrypted);
    } catch (err) {
      console.error('Failed to decrypt SAP password.');
      process.exitCode = 1;
      return;
    }
  }

  console.log('========================================================================');
  console.log(' BOM COPY COMPLETENESS VERIFICATION REPORT (READ-ONLY)                  ');
  console.log('========================================================================');
  console.log(`Server: ${server.name} (Client: ${server.client}, User: ${server.sap_username})`);
  console.log(`Host:   ${cleanHost} (SANDBOX VERIFIED - READ ONLY)`);
  console.log(`Source: Material=${srcMat}, Plant=${srcPlt}, Usage=${srcUsg}, Alt=${srcAlt}`);
  console.log(`Target: Material=${tgtMat}, Plant=${tgtPlt}, Usage=${tgtUsg}, Alt=${tgtAlt}\n`);

  let pool = null;
  try {
    server.rfc_call_timeout_ms = 120000;
    pool = getSapConnectionPool(server);

    const srcData = await pool.run(RFC_PRIORITY.HIGH, 'verify_src', async (client) => {
      return readBomData(client, { material: srcMat, plant: srcPlt, bomUsage: srcUsg, alternative: srcAlt });
    });

    const tgtData = await pool.run(RFC_PRIORITY.HIGH, 'verify_tgt', async (client) => {
      return readBomData(client, { material: tgtMat, plant: tgtPlt, bomUsage: tgtUsg, alternative: tgtAlt });
    });

    const report = compareBoms(srcData, tgtData);


      // 1. Table Row Counts
      console.log('--- TABLE ROW COUNTS ---');
      console.log('TABLE           | SOURCE ROWS | TARGET ROWS | STATUS');
      console.log('----------------+-------------+-------------+-------------------');
      for (const [tbl, info] of Object.entries(report.tables)) {
        console.log(`${tbl.padEnd(15)} | ${String(info.sourceCount).padStart(11)} | ${String(info.targetCount).padStart(11)} | ${info.status}`);
      }

      // 2. Item-Level Differences
      console.log('\n--- ITEM-LEVEL DIFFERENCES (Mapped by POSNR) ---');
      for (const itm of report.itemDifferences) {
        if (itm.status === 'OK') {
          console.log(`Item ${itm.item} (${itm.component}): OK`);
        } else {
          console.log(`Item ${itm.item} (${itm.component}): [${itm.status}]`);
          for (const d of itm.diffs) {
            if (d.field === 'FSH_BOM_VD' && d.details) {
              console.log(`   - FSH_BOM_VD: Source=${d.details.sourceRows}, Target=${d.details.targetRows}, Missing in Target=${d.details.missingRows}, Different Qty/Unit=${d.details.differentQtyOrUnit} -> ${d.status}`);
            } else {
              console.log(`   - ${d.field}: Source="${d.sourceVal}" vs Target="${d.targetVal}" -> ${d.status}`);
            }
          }

        }
      }

      // 3. Final Summary
      console.log('\n========================================================================');
      console.log(' FINAL VERIFICATION SUMMARY');
      console.log('========================================================================');
      console.log(`Total Source Items:                 ${report.summary.totalItems}`);
      console.log(`Items Fully Copied (All Data OK):   ${report.summary.fullyCopiedItems}`);
      console.log(`Items with Missing/Different Data:  ${report.summary.itemsWithDiffs}`);
      console.log(`Tables with Missing Data in Target: ${report.summary.missingTables.length > 0 ? report.summary.missingTables.join(', ') : 'None'}`);
      console.log(`Orphan FSH_BOM_VD rows (no active item): ${report.summary.orphanVdRows || 0}`);
      console.log('========================================================================\n');

    process.exitCode = 0;
  } catch (err) {

    console.error('Error during verification:', err.message);
    process.exitCode = 1;
  } finally {
    if (pool) {
      try {
        await pool.closeAll();
      } catch {}
    }
  }
}

if (process.argv[1]?.endsWith('checkBomCopyCompleteness.js')) {
  main().catch((err) => {
    console.error('Unexpected failure:', err.message);
    process.exitCode = 1;
  });
}
