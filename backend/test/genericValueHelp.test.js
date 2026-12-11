process.env.NODE_ENV = 'test';
process.env.USE_MOCK_SAP = 'true';

import assert from 'node:assert';
import http from 'node:http';
import app from '../server.js';
import {
  VALUE_HELP_CONFIGS,
  lookupGenericValueHelp,
  getBomStatuses,
  getItemCategories,
  setMockValueHelpTables,
  setMockValueHelpError,
  resetMockValueHelp
} from '../services/genericValueHelpService.js';
import { f4CacheService } from '../services/f4CacheService.js';
import { withServerHeaders, ensureMockOwnedServer } from './helpers/testServerHelper.js';

console.log('Testing generic DDIC value-help lookups & caching (mocks only)...\n');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function callGet(path, serverId) {
  const res = await fetch(`${base}${path}`, {
    headers: { ...withServerHeaders({ Authorization: 'Bearer admin-test-token' }, serverId) }
  });
  return { status: res.status, data: await res.json() };
}

try {
  // 1. Verify DDIC config entries
  assert.strictEqual(VALUE_HELP_CONFIGS.bomStatus.codeTable, 'T415S');
  assert.strictEqual(VALUE_HELP_CONFIGS.bomStatus.codeField, 'STLST');
  assert.strictEqual(VALUE_HELP_CONFIGS.bomStatus.textTable, 'T415T');
  assert.strictEqual(VALUE_HELP_CONFIGS.bomStatus.textField, 'STTXT');
  assert.strictEqual(VALUE_HELP_CONFIGS.bomStatus.languageField, 'SPRAS');

  assert.strictEqual(VALUE_HELP_CONFIGS.itemCategory.codeTable, 'T418');
  assert.strictEqual(VALUE_HELP_CONFIGS.itemCategory.codeField, 'POSTP');
  assert.strictEqual(VALUE_HELP_CONFIGS.itemCategory.textTable, 'T418T');
  assert.strictEqual(VALUE_HELP_CONFIGS.itemCategory.textField, 'PTEXT');
  assert.strictEqual(VALUE_HELP_CONFIGS.itemCategory.languageField, 'SPRAS');
  console.log('  1. DDIC config entries verified (T415S/T415T and T418/T418T).');

  // 2. No hard-coded list: empty mock tables return empty array
  f4CacheService.clear();
  resetMockValueHelp();
  const owned = ensureMockOwnedServer();
  const emptyStatus = await getBomStatuses({ server: owned, lang: 'EN' });
  const emptyCat = await getItemCategories({ server: owned, lang: 'EN' });
  assert.strictEqual(emptyStatus.success, true);
  assert.deepStrictEqual(emptyStatus.data, []);
  assert.strictEqual(emptyCat.success, true);
  assert.deepStrictEqual(emptyCat.data, []);
  console.log('  2. Empty SAP result returns [] cleanly (no hard-coded values).');

  // 3. Result with descriptions joined from text tables + RFC client path
  f4CacheService.clear();
  let rfcCallCount = 0;
  const mockRfcClient = {
    async call(fn, params) {
      rfcCallCount++;
      assert.strictEqual(fn, 'RFC_READ_TABLE');
      if (params.QUERY_TABLE === 'T415S') {
        return { FIELDS: [{ FIELDNAME: 'STLST' }], DATA: [{ WA: '01' }, { WA: '02' }] };
      }
      if (params.QUERY_TABLE === 'T415T') {
        const opt = (params.OPTIONS || []).map((o) => o.TEXT).join(' ');
        if (opt.includes("'D'")) {
          return { FIELDS: [{ FIELDNAME: 'STLST' }, { FIELDNAME: 'STTXT' }], DATA: [{ WA: '01|Aktiv' }, { WA: '02|Inaktiv' }] };
        }
        return { FIELDS: [{ FIELDNAME: 'STLST' }, { FIELDNAME: 'STTXT' }], DATA: [{ WA: '01|Active' }, { WA: '02|Inactive' }] };
      }
      if (params.QUERY_TABLE === 'T418') {
        return { FIELDS: [{ FIELDNAME: 'POSTP' }], DATA: [{ WA: 'L' }, { WA: 'N' }] };
      }
      if (params.QUERY_TABLE === 'T418T') {
        return { FIELDS: [{ FIELDNAME: 'POSTP' }, { FIELDNAME: 'PTEXT' }], DATA: [{ WA: 'L|Stock item' }, { WA: 'N|Non-stock item' }] };
      }
      throw new Error(`Unexpected table ${params.QUERY_TABLE}`);
    }
  };

  const liveShapeStatusesEn = await getBomStatuses({ server: { id: 'srv-a', name: 'A' }, lang: 'EN', client: mockRfcClient });
  assert.strictEqual(liveShapeStatusesEn.cached, false);
  assert.deepStrictEqual(liveShapeStatusesEn.data.map((r) => [r.code, r.description]), [
    ['01', 'Active'],
    ['02', 'Inactive']
  ]);

  // Cached hit for same server + language (does NOT invoke RFC again)
  const callsAfterFirst = rfcCallCount;
  const cachedEn = await getBomStatuses({ server: { id: 'srv-a', name: 'A' }, lang: 'EN', client: mockRfcClient });
  assert.strictEqual(cachedEn.cached, true);
  assert.strictEqual(rfcCallCount, callsAfterFirst, 'Same server+lang must hit cache');

  // Different language bypasses EN cache and caches per language
  const liveShapeStatusesDe = await getBomStatuses({ server: { id: 'srv-a', name: 'A' }, lang: 'DE', client: mockRfcClient });
  assert.strictEqual(liveShapeStatusesDe.cached, false);
  assert.strictEqual(liveShapeStatusesDe.data[0].description, 'Aktiv');

  // Different server bypasses srv-a cache
  const liveShapeStatusesSrvB = await getBomStatuses({ server: { id: 'srv-b', name: 'B' }, lang: 'EN', client: mockRfcClient });
  assert.strictEqual(liveShapeStatusesSrvB.cached, false);

  // Item categories via RFC mock client
  const cats = await getItemCategories({ server: { id: 'srv-a', name: 'A' }, lang: 'EN', client: mockRfcClient });
  assert.deepStrictEqual(cats.data.map((r) => [r.code, r.description]), [
    ['L', 'Stock item'],
    ['N', 'Non-stock item']
  ]);
  console.log('  3. Code+text merge, per-server and per-language caching verified.');

  // 4. Error from SAP is NOT cached and surfaces error status on HTTP endpoint
  f4CacheService.clear();
  setMockValueHelpError(new Error('RFC authorization failure reading T415S'));
  const errRes = await callGet('/api/bom-statuses?lang=EN', owned.id);
  assert.ok(errRes.status >= 400, `Expected error HTTP status, got ${errRes.status}`);
  assert.strictEqual(errRes.data.success, false);

  // Recover on next request with valid mock tables -> must NOT serve cached error
  resetMockValueHelp();
  setMockValueHelpTables({
    T415S: [{ STLST: '01' }, { STLST: '02' }],
    T415T: [
      { STLST: '01', SPRAS: 'E', STTXT: 'Active' },
      { STLST: '02', SPRAS: 'E', STTXT: 'Inactive' }
    ],
    T418: [{ POSTP: 'L' }, { POSTP: 'T' }],
    T418T: [
      { POSTP: 'L', SPRAS: 'E', PTEXT: 'Stock item' },
      { POSTP: 'T', SPRAS: 'E', PTEXT: 'Text item' }
    ]
  });

  const httpStatusRes = await callGet('/api/bom-statuses?lang=EN', owned.id);
  assert.strictEqual(httpStatusRes.status, 200);
  assert.strictEqual(httpStatusRes.data.data.length, 2);
  assert.strictEqual(httpStatusRes.data.data[0].code, '01');
  assert.strictEqual(httpStatusRes.data.data[0].description, 'Active');

  const httpCatRes = await callGet('/api/bom-item-categories?lang=EN', owned.id);
  assert.strictEqual(httpCatRes.status, 200);
  assert.strictEqual(httpCatRes.data.data.length, 2);
  assert.strictEqual(httpCatRes.data.data[0].code, 'L');
  assert.strictEqual(httpCatRes.data.data[0].description, 'Stock item');
  console.log('  4. SAP error handling (uncached) and HTTP routes verified.');

  // 5. Unknown fieldKey rejects cleanly with 400
  let unknownRejected = false;
  try {
    await lookupGenericValueHelp({ fieldKey: 'invalidField', server: owned });
  } catch (e) {
    unknownRejected = e.status === 400;
  }
  assert.strictEqual(unknownRejected, true);
  console.log('  5. Unknown value-help config key rejected with 400.');

  console.log('\nPASS genericValueHelp tests.');
} finally {
  resetMockValueHelp();
  f4CacheService.clear();
  server.closeAllConnections?.();
  server.close();
}
