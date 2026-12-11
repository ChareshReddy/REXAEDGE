process.env.NODE_ENV = 'test';
process.env.USE_MOCK_SAP = 'true';
process.env.MOCK_FASHION_VARIANTS = 'true';

import assert from 'node:assert';
import http from 'node:http';
import app from '../server.js';
import {
  setMockGenericVariants,
  setMockVariantCapability,
  clearMockVariantRows,
  getMockVariantRows
} from '../services/bomVariantService.js';
import { setMockBomCreateRaceHook } from '../services/bomCreateEngine.js';
import sapRfcClient, { getActiveMockBoms } from '../services/sapRfcClient.js';
import { bomLockService } from '../services/bomLockService.js';
import { auditLogger } from '../services/auditLog.js';
import { withServerHeaders, ensureMockOwnedServer } from './helpers/testServerHelper.js';

console.log('Testing Single Create BOM optional Alternative BOM (mocks only)...\n');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, p, body, token = 'admin-test-token') {
  const owned = ensureMockOwnedServer();
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...withServerHeaders({ Authorization: `Bearer ${token}` }, owned.id) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json() };
}

function makeBomPayload(material, alternativeBom = '', extra = {}) {
  return {
    sequenceNum: '1',
    material,
    plant: '1012',
    bomUsage: '1',
    alternativeBom,
    validFrom: '19.10.2026',
    baseQty: '1',
    baseUnit: 'EA',
    bomStatus: '01',
    altText: '',
    components: [
      {
        itemNo: '0010',
        component: '11031877',
        quantity: '2',
        itemCategory: 'L',
        storageLocation: '101A',
        referenceNumber: 'OPT-ALT',
        costingRelevancy: 'X',
        engineering: 'X'
      }
    ],
    ...extra
  };
}

try {
  sapRfcClient.loadMockBoms();
  clearMockVariantRows();
  setMockVariantCapability({ isFashion: true, readExists: true, readRemote: true, saveExists: true, saveRemote: true });

  const MAT_NEW = 'MAT_OPT_NEW';
  const MAT_EXIST = 'MAT_OPT_EXIST';
  const MAT_MAX99 = 'MAT_OPT_MAX99';
  const MAT_VAR = 'MAT_OPT_VAR';

  // Ensure clean mock state for custom test materials
  const mockBoms = getActiveMockBoms();
  for (let i = mockBoms.length - 1; i >= 0; i--) {
    if ([MAT_NEW, MAT_EXIST, MAT_MAX99, MAT_VAR].includes(String(mockBoms[i].material).toUpperCase())) {
      mockBoms.splice(i, 1);
    }
  }

  // 1. Empty alternative on material with no existing BOM -> creates 01
  const preNew = await call('POST', '/api/bom/create-preflight', {
    boms: [makeBomPayload(MAT_NEW, '')]
  });
  assert.strictEqual(preNew.status, 200);
  assert.strictEqual(preNew.data.readyCount, 1, 'Empty alt preflight should be Ready');
  assert.strictEqual(preNew.data.boms[0].status, 'Ready');
  assert.strictEqual(preNew.data.boms[0].alternativeBom, '', 'Preflight keeps empty alternative for lock-time resolution');

  const altLookupNew = await call('POST', '/api/bom/alternatives', {
    material: MAT_NEW,
    plant: '1012',
    bomUsage: '1',
    skipCache: true
  });
  assert.strictEqual(altLookupNew.status, 200);
  assert.strictEqual(altLookupNew.data.nextAvailableAlternative, '01');
  assert.strictEqual(altLookupNew.data.noFreeAlternative, false);

  const createNew = await call('POST', '/api/bom/create-single', {
    bom: preNew.data.boms[0]
  });
  assert.strictEqual(createNew.status, 200);
  assert.strictEqual(createNew.data.success, true);
  assert.strictEqual(createNew.data.alternativeBom, '01');
  assert.ok(String(createNew.data.message || '').includes('Alt 01'), 'Result message must include created alternative 01');
  const logEntry1 = auditLogger.logs.filter((e) => e.actionType === 'create' && e.afterValues?.material === MAT_NEW).pop();
  assert.ok(logEntry1 && logEntry1.afterValues?.alternativeBom === '01', 'Audit log must record actual created alternative 01');
  assert.strictEqual(logEntry1.recordId, `${MAT_NEW}/1012/01`);
  console.log('  1. Empty alternative with no existing BOM -> auto-creates 01 + updates audit log.');

  // 2. Existing 01..03 -> /api/bom/alternatives previews 04, preflight passes, create assigns 04
  for (const existingAlt of ['01', '02', '03']) {
    mockBoms.push({
      material: MAT_EXIST,
      plant: '1012',
      bomUsage: '1',
      alternativeBom: existingAlt,
      baseQty: '1',
      baseUnit: 'PAA',
      bomStatus: '01',
      components: []
    });
  }
  const altLookupExist = await call('POST', '/api/bom/alternatives', {
    material: MAT_EXIST,
    plant: '1012',
    bomUsage: '1',
    skipCache: true
  });
  assert.strictEqual(altLookupExist.status, 200);
  assert.strictEqual(altLookupExist.data.nextAvailableAlternative, '04');

  const preExist = await call('POST', '/api/bom/create-preflight', {
    boms: [makeBomPayload(MAT_EXIST, '')]
  });
  assert.strictEqual(preExist.status, 200);
  assert.strictEqual(preExist.data.boms[0].status, 'Ready', 'Empty alt must not fail preflight when 01..03 exist');

  const createExistAuto = await call('POST', '/api/bom/create-single', {
    bom: preExist.data.boms[0]
  });
  assert.strictEqual(createExistAuto.status, 200);
  assert.strictEqual(createExistAuto.data.success, true);
  assert.strictEqual(createExistAuto.data.alternativeBom, '04');
  console.log('  2. Existing 01..03 -> preview 04, preflight Ready, create assigns 04.');

  // 3. Typed free alternative -> creates typed alt; typed existing alternative -> error / skipped
  const preTypedFree = await call('POST', '/api/bom/create-preflight', {
    boms: [makeBomPayload(MAT_EXIST, '07')]
  });
  assert.strictEqual(preTypedFree.data.boms[0].status, 'Ready');
  const createTypedFree = await call('POST', '/api/bom/create-single', {
    bom: preTypedFree.data.boms[0]
  });
  assert.strictEqual(createTypedFree.data.success, true);
  assert.strictEqual(createTypedFree.data.alternativeBom, '07');

  const preTypedDup = await call('POST', '/api/bom/create-preflight', {
    boms: [makeBomPayload(MAT_EXIST, '02')]
  });
  assert.strictEqual(preTypedDup.data.boms[0].status, 'Already exists - skipped');

  const createTypedDupDirect = await call('POST', '/api/bom/create-single', {
    bom: makeBomPayload(MAT_EXIST, '02')
  });
  assert.strictEqual(createTypedDupDirect.data.success, false, 'Direct create with existing typed alternative must fail');
  assert.ok(/already exists/i.test(createTypedDupDirect.data.message));
  console.log('  3. Typed free alternative creates 07; typed existing alternative is rejected.');

  // 4. Concurrent lock collision while AUTO lock is held by another user
  const owned = ensureMockOwnedServer();
  let concurrentBlocked = false;
  await bomLockService.withLock(
    {
      server: owned,
      serverId: owned.id,
      material: MAT_EXIST,
      plant: '1012',
      bomUsage: '1',
      alternative: 'AUTO',
      userId: 'other-user@example.com'
    },
    async () => {
      const busyRes = await call('POST', '/api/bom/create-single', {
        bom: makeBomPayload(MAT_EXIST, '')
      });
      assert.strictEqual(busyRes.status, 409, `Expected 409 BOM lock, got ${busyRes.status}: ${JSON.stringify(busyRes.data)}`);
      assert.strictEqual(busyRes.data.ok === false || busyRes.data.success === false, true, `Expected failure payload: ${JSON.stringify(busyRes.data)}`);
      concurrentBlocked = true;
    }
  );
  assert.strictEqual(concurrentBlocked, true);
  console.log('  4. Concurrent AUTO creation for same material/plant/usage blocked by BOM lock.');

  // 5. Race retry: SAP takes computed alternative right before rfcCreateBom -> recomputes once and retries -> 06
  // Currently MAT_EXIST has 01, 02, 03, 04, 07 -> next free is 05. Simulate external creation of 05 before attempt 1!
  setMockBomCreateRaceHook(({ attempt, material, plant, bomUsage, alternativeBom }) => {
    if (attempt === 1 && material === MAT_EXIST && alternativeBom === '05') {
      mockBoms.push({
        material,
        plant,
        bomUsage,
        alternativeBom: '05',
        baseQty: '1',
        baseUnit: 'PAA',
        bomStatus: '01',
        components: []
      });
    }
  });
  const createRaceRetryOk = await call('POST', '/api/bom/create-single', {
    bom: makeBomPayload(MAT_EXIST, '')
  });
  setMockBomCreateRaceHook(null);
  assert.strictEqual(createRaceRetryOk.status, 200);
  assert.strictEqual(createRaceRetryOk.data.success, true);
  assert.strictEqual(createRaceRetryOk.data.alternativeBom, '06', 'After 05 race, single retry should compute and create 06');

  // If retry ALSO races (external creation takes attempt 1 AND attempt 2), must fail clearly after 1 retry
  // Currently MAT_EXIST has 01..07 -> attempt 1 tries 08 (raced), attempt 2 tries 09 (also raced)
  setMockBomCreateRaceHook(({ attempt, material, plant, bomUsage, alternativeBom }) => {
    if (material === MAT_EXIST && (attempt === 1 || attempt === 2)) {
      mockBoms.push({
        material,
        plant,
        bomUsage,
        alternativeBom,
        baseQty: '1',
        baseUnit: 'PAA',
        bomStatus: '01',
        components: []
      });
    }
  });
  const createRaceFailTwice = await call('POST', '/api/bom/create-single', {
    bom: makeBomPayload(MAT_EXIST, '')
  });
  setMockBomCreateRaceHook(null);
  assert.strictEqual(createRaceFailTwice.status, 200);
  assert.strictEqual(createRaceFailTwice.data.success, false, 'Double race must fail after retrying once');
  assert.ok(/retried|retrying|taken concurrently|already exists/i.test(createRaceFailTwice.data.message));
  console.log('  5. Race retry: recomputes once on conflict (05->06) and fails clearly if retry also conflicts.');

  // 6. Highest alternative is 99 -> clear "no free alternative left" error
  mockBoms.push({
    material: MAT_MAX99,
    plant: '1012',
    bomUsage: '1',
    alternativeBom: '99',
    baseQty: '1',
    baseUnit: 'PAA',
    bomStatus: '01',
    components: []
  });
  const altLookup99 = await call('POST', '/api/bom/alternatives', {
    material: MAT_MAX99,
    plant: '1012',
    bomUsage: '1',
    skipCache: true
  });
  assert.strictEqual(altLookup99.status, 200);
  assert.strictEqual(altLookup99.data.noFreeAlternative, true);

  const pre99 = await call('POST', '/api/bom/create-preflight', {
    boms: [makeBomPayload(MAT_MAX99, '')]
  });
  assert.strictEqual(pre99.data.boms[0].status, 'Invalid');
  assert.ok(/no free alternative/i.test(pre99.data.boms[0].reason || ''));

  const create99 = await call('POST', '/api/bom/create-single', {
    bom: makeBomPayload(MAT_MAX99, '')
  });
  assert.strictEqual(create99.data.success, false);
  assert.ok(/no free alternative/i.test(create99.data.message || ''));
  console.log('  6. Highest alternative 99 -> clear "no free alternative left" error across lookup, preflight & create.');

  // 7. Variant data save & read-back uses actual auto-created alternative (e.g., 02)
  setMockGenericVariants(MAT_VAR, '1012', {
    characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
    variants: [
      { material: `${MAT_VAR}-BLBL-0001`, values: ['BLBL', '0001'] },
      { material: `${MAT_VAR}-BLBL-0002`, values: ['BLBL', '0002'] }
    ]
  });
  setMockGenericVariants('11031877', '1012', null);
  mockBoms.push({
    material: MAT_VAR,
    plant: '1012',
    bomUsage: '1',
    alternativeBom: '01',
    baseQty: '1',
    baseUnit: 'PAA',
    bomStatus: '01',
    components: []
  });

  const createVarAuto = await call('POST', '/api/bom/create-single', {
    bom: makeBomPayload(MAT_VAR, '', {
      variantEdits: [
        {
          rowIndex: 0,
          itemNo: '0010',
          component: '11031877',
          changedRows: [
            { variant_matnr: `${MAT_VAR}-BLBL-0001`, comp_var_matnr: '', dev_menge: '3.500', meins: 'EA' }
          ]
        }
      ]
    })
  });
  assert.strictEqual(createVarAuto.status, 200);
  assert.strictEqual(createVarAuto.data.success, true);
  assert.strictEqual(createVarAuto.data.alternativeBom, '02');
  assert.strictEqual(createVarAuto.data.variantResult?.status, 'saved');
  const savedRows = getMockVariantRows(MAT_VAR, '1012', '1', '02');
  assert.strictEqual(savedRows.length, 1, 'Variant rows must be saved under actual created alternative 02');
  assert.strictEqual(Number(savedRows[0].dev_menge ?? savedRows[0].menge), 3.5);
  const alt1Rows = getMockVariantRows(MAT_VAR, '1012', '1', '01');
  assert.strictEqual(alt1Rows.length, 0, 'Existing alternative 01 must remain untouched');
  console.log('  7. Variant data save & read-back verified under actual created alternative 02.');

  console.log('\nPASS createBomOptionalAlt tests.');
} catch (err) {
  console.error('\nFAIL createBomOptionalAlt tests:', err);
  process.exitCode = 1;
} finally {
  setMockBomCreateRaceHook(null);
  clearMockVariantRows();
  sapRfcClient.loadMockBoms();
  server.closeAllConnections?.();
  server.close();
  process.exit(process.exitCode || 0);
}
