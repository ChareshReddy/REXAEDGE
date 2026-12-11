process.env.NODE_ENV = 'test';
process.env.USE_MOCK_SAP = 'true';
process.env.MOCK_FASHION_VARIANTS = 'true';

import assert from 'node:assert';
import http from 'node:http';
import app from '../server.js';
import {
  setMockVariantRows,
  getMockVariantRows,
  setMockGenericVariants,
  clearMockVariantRows,
  setMockVariantCapability,
  resetMockVariantCapability,
  setMockVariantError,
  setMockVariantWarning,
  setMockVariantReadError,
  setMockVariantReadBackMismatch,
  getVariantWrapperName,
  buildVariantMatrix,
  parseRows,
  testSaveBomVariants,
  saveBomVariants,
  copyBomVariants
} from '../services/bomVariantService.js';
import { bomJobManager } from '../services/bomJobManager.js';
import { rfcCopyBom, batchReadBomHierarchy, clearHierarchyCache } from '../services/sapRfcClient.js';
import { auditLogger } from '../services/auditLog.js';
import { withServerHeaders, ensureMockOwnedServer } from './helpers/testServerHelper.js';

console.log('🧪 Fashion variant data: capability, read mapping, IV_TEST, save, copy, bulk...\n');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, p, body) {
  ensureMockOwnedServer();
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...withServerHeaders({ Authorization: 'Bearer admin-test-token' }) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json() };
}

const sampleRows = [
  { item: '0010', component: 'C3DH0416E', variant: 'A1BH0214C-RED-42', quantity: '2.000', unit: 'PC' },
  { item: '0010', component: 'C3DH0416E', variant: 'A1BH0214C-RED-44', quantity: '3.000', unit: 'PC' }
];

try {
  process.env.MOCK_FASHION_VARIANTS = 'true';
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', sampleRows);

  // ---------------- 1. Capability found and missing ----------------
  // Capability Found:
  setMockVariantCapability({
    isFashion: true,
    readExists: true,
    readRemote: true,
    saveExists: true,
    saveRemote: true
  });
  const capFound = await call('GET', '/api/bom/variant-capability');
  assert.strictEqual(capFound.status, 200);
  assert.strictEqual(capFound.data.isFashion, true);
  assert.strictEqual(capFound.data.canSaveVariants, true);
  assert.strictEqual(capFound.data.canCopyVariants, true);
  assert.strictEqual(capFound.data.readFunction.remoteEnabled, true);
  assert.strictEqual(capFound.data.saveFunction.remoteEnabled, true);
  console.log('  ✓ 1a. Capability found: isFashion=true, canSaveVariants=true, canCopyVariants=true');

  // Capability Missing:
  setMockVariantCapability({
    isFashion: true,
    readExists: false,
    readRemote: false,
    saveExists: false,
    saveRemote: false
  });
  const capMissing = await call('GET', '/api/bom/variant-capability?refresh=1');
  assert.strictEqual(capMissing.status, 200);
  assert.strictEqual(capMissing.data.canSaveVariants, false);
  assert.strictEqual(capMissing.data.canCopyVariants, false);
  console.log('  ✓ 1b. Capability missing: canSaveVariants=false, canCopyVariants=false');

  // Reset to full capability for following tests
  setMockVariantCapability({
    isFashion: true,
    readExists: true,
    readRemote: true,
    saveExists: true,
    saveRemote: true
  });

  // ---------------- 2. Read mapping & ET_RETURN messages ----------------
  const rowsRes = await call('POST', '/api/bom/variants', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '01'
  });
  assert.strictEqual(rowsRes.status, 200);
  assert.strictEqual(rowsRes.data.isFashion, true);
  assert.strictEqual(rowsRes.data.count, 2);
  assert.strictEqual(rowsRes.data.rows[0].item, '0010');
  assert.strictEqual(rowsRes.data.rows[0].component, 'C3DH0416E');
  assert.strictEqual(rowsRes.data.rows[0].quantity, '2.000');
  assert.strictEqual(rowsRes.data.rows[0].unit, 'PC');
  console.log('  ✓ 2a. Read mapping: quantity and unit mapped correctly to DEV_MENGE and MEINS');

  // Read with warning in ET_RETURN:
  setMockVariantWarning({ message: 'Deviation quantity exceeds standard range' });
  const rowsWarn = await call('POST', '/api/bom/variants', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '01'
  });
  assert.strictEqual(rowsWarn.status, 200);
  assert.ok(rowsWarn.data.messages.some((m) => m.type === 'W' && m.message.includes('exceeds standard range')));
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', sampleRows);
  console.log('  ✓ 2b. Read ET_RETURN messages: Warnings returned clearly');

  // ---------------- 3. IV_TEST error blocks confirm ----------------
  // Item 0010 valid, Item 0020 has IV_TEST error
  setMockVariantError({ item: '0020', message: 'Deviation quantity not allowed for size 44', type: 'E', testOnly: true });

  const validateRes = await call('POST', '/api/bom/variants/validate', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '01',
    items: [
      {
        item: '0010',
        component: 'C3DH0416E',
        changedRows: [{ variant_matnr: 'A1BH0214C-RED-42', dev_menge: '5.000', meins: 'PC' }]
      },
      {
        item: '0020',
        component: 'C3DH0416E',
        changedRows: [{ variant_matnr: 'A1BH0214C-RED-44', dev_menge: '9.000', meins: 'PC' }]
      }
    ]
  });

  assert.strictEqual(validateRes.status, 400);
  assert.strictEqual(validateRes.data.success, false);
  const itm10Val = validateRes.data.results.find((r) => r.item === '0010');
  const itm20Val = validateRes.data.results.find((r) => r.item === '0020');
  assert.strictEqual(itm10Val.status, 'VALID');
  assert.strictEqual(itm20Val.status, 'ERROR');
  assert.ok(itm20Val.message.includes('not allowed'));
  console.log('  ✓ 3. IV_TEST pre-flight validation error on item 0020 blocks confirm (success=false, status=ERROR)');

  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', sampleRows);

  // ---------------- 4. Change save success ----------------
  const saveSuccessRes = await call('POST', '/api/bom/variants/save', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '01',
    items: [
      {
        item: '0010',
        component: 'C3DH0416E',
        changedRows: [
          { variant_matnr: 'A1BH0214C-RED-42', dev_menge: '5.000', meins: 'PC' },
          { variant_matnr: 'A1BH0214C-RED-44', dev_menge: '6.000', meins: 'PC' }
        ]
      }
    ]
  });

  assert.strictEqual(saveSuccessRes.status, 200);
  assert.strictEqual(saveSuccessRes.data.success, true);
  assert.strictEqual(saveSuccessRes.data.allSaved, true);
  assert.strictEqual(saveSuccessRes.data.savedCount, 1);
  assert.strictEqual(saveSuccessRes.data.results[0].status, 'SAVED');

  // Verify saved value in mock
  const rowsAfter = getMockVariantRows('A1BH0214C', '1001', '1', '1');
  const r42 = rowsAfter.find((r) => r.variant === 'A1BH0214C-RED-42');
  assert.strictEqual(r42.quantity, '5.000');
  console.log('  ✓ 4. Change save success: item saved, verified by read-back, updated in storage');

  // ---------------- 5. E message failure ----------------
  setMockVariantError({ item: '0010', message: 'No authorization (C_STUE_WRK) for plant 1001', type: 'E' });
  const saveErrorRes = await call('POST', '/api/bom/variants/save', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '01',
    items: [
      {
        item: '0010',
        component: 'C3DH0416E',
        changedRows: [{ variant_matnr: 'A1BH0214C-RED-42', dev_menge: '7.000', meins: 'PC' }]
      }
    ]
  });

  assert.strictEqual(saveErrorRes.status, 400);
  assert.strictEqual(saveErrorRes.data.success, false);
  assert.strictEqual(saveErrorRes.data.results[0].status, 'FAILED');
  assert.ok(saveErrorRes.data.results[0].message.includes('C_STUE_WRK'));
  console.log('  ✓ 5. E message failure: Type E message treated as failure, reports authorization rejection');

  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', [
    { item: '0010', component: 'C3DH0416E', variant: 'A1BH0214C-RED-42', quantity: '2.000', unit: 'PC' },
    { item: '0020', component: 'C3DH0416E', variant: 'A1BH0214C-RED-42', quantity: '2.000', unit: 'PC' },
    { item: '0030', component: 'C3DH0416E', variant: 'A1BH0214C-RED-42', quantity: '2.000', unit: 'PC' }
  ]);

  // ---------------- 6. Partial success across items ----------------
  // Item 0010 succeeds, Item 0020 fails, Item 0030 is NOT_ATTEMPTED
  setMockVariantError({ item: '0020', message: 'Plant lock error on item 0020', type: 'E' });

  const partialRes = await call('POST', '/api/bom/variants/save', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '01',
    items: [
      {
        item: '0010',
        component: 'C3DH0416E',
        changedRows: [{ variant_matnr: 'A1BH0214C-RED-42', dev_menge: '3.000', meins: 'PC' }]
      },
      {
        item: '0020',
        component: 'C3DH0416E',
        changedRows: [{ variant_matnr: 'A1BH0214C-RED-42', dev_menge: '4.000', meins: 'PC' }]
      },
      {
        item: '0030',
        component: 'C3DH0416E',
        changedRows: [{ variant_matnr: 'A1BH0214C-RED-42', dev_menge: '5.000', meins: 'PC' }]
      }
    ]
  });

  assert.strictEqual(partialRes.status, 200); // Overall response 200 because some items were saved
  assert.strictEqual(partialRes.data.success, true);
  assert.strictEqual(partialRes.data.allSaved, false);
  assert.strictEqual(partialRes.data.savedCount, 1);
  assert.strictEqual(partialRes.data.failedCount, 1);
  assert.strictEqual(partialRes.data.notAttemptedCount, 1);
  assert.strictEqual(partialRes.data.results[0].status, 'SAVED');
  assert.strictEqual(partialRes.data.results[1].status, 'FAILED');
  assert.strictEqual(partialRes.data.results[2].status, 'NOT_ATTEMPTED');
  console.log('  ✓ 6. Partial success: Item 0010 SAVED, Item 0020 FAILED, Item 0030 NOT_ATTEMPTED; saved item not hidden');

  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', sampleRows);

  // ---------------- 7. Read-back mismatch ----------------
  setMockVariantReadBackMismatch({ item: '0010', mismatch: true });
  const mismatchRes = await call('POST', '/api/bom/variants/save', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '01',
    items: [
      {
        item: '0010',
        component: 'C3DH0416E',
        changedRows: [{ variant_matnr: 'A1BH0214C-RED-42', dev_menge: '8.000', meins: 'PC' }]
      }
    ]
  });

  assert.strictEqual(mismatchRes.status, 400);
  assert.strictEqual(mismatchRes.data.success, false);
  assert.strictEqual(mismatchRes.data.results[0].status, 'FAILED');
  assert.match(mismatchRes.data.results[0].message, /Read-back verification mismatch/);
  console.log('  ✓ 7. Read-back mismatch: caught and reported as failure');

  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', sampleRows);

  // ---------------- 8. Copy success ----------------
  const copyRes = await copyBomVariants({
    sourceMaterial: 'A1BH0214C',
    sourcePlant: '1001',
    sourceUsage: '1',
    sourceAlternative: '01',
    targetMaterial: 'A1BH0214C',
    targetPlant: '1012',
    targetUsage: '1',
    targetAlternative: '01',
    targetComponents: [{ item: '0010', component: 'C3DH0416E' }]
  });

  assert.ok(copyRes);
  assert.strictEqual(copyRes.copiedItems.length, 1);
  assert.strictEqual(copyRes.failedItems.length, 0);
  assert.strictEqual(copyRes.totalRowsCopied, 2);
  assert.strictEqual(copyRes.warning, null);

  // Verify target rows
  const tgtRows = getMockVariantRows('A1BH0214C', '1012', '1', '1');
  assert.strictEqual(tgtRows.length, 2);
  console.log('  ✓ 8. Copy success: variant rows copied to target BOM, read-back count matches');

  // ---------------- 9. Copy with partial failure ----------------
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', [
    { item: '0010', component: 'C3DH0416E', variant: 'A1BH0214C-RED-42', quantity: '2.000', unit: 'PC' },
    { item: '0020', component: 'C3DH0416E', variant: 'A1BH0214C-RED-44', quantity: '3.000', unit: 'PC' }
  ]);
  // Make target item 0020 fail during save
  setMockVariantError({ item: '0020', message: 'Item 0020 copy rejected' });

  const partialCopyRes = await copyBomVariants({
    sourceMaterial: 'A1BH0214C',
    sourcePlant: '1001',
    sourceUsage: '1',
    sourceAlternative: '01',
    targetMaterial: 'A1BH0214C',
    targetPlant: '1012',
    targetUsage: '1',
    targetAlternative: '02',
    targetComponents: [
      { item: '0010', component: 'C3DH0416E' },
      { item: '0020', component: 'C3DH0416E' }
    ]
  });

  assert.ok(partialCopyRes);
  assert.strictEqual(partialCopyRes.copiedItems.length, 1);
  assert.strictEqual(partialCopyRes.failedItems.length, 1);
  assert.ok(partialCopyRes.warning);
  assert.strictEqual(partialCopyRes.warning.code, 'VARIANT_COPY_PARTIAL');
  assert.strictEqual(partialCopyRes.warning.copiedItems[0].item, '0010');
  assert.strictEqual(partialCopyRes.warning.failedItems[0].item, '0020');
  console.log('  ✓ 9. Copy with partial failure: Item 0010 copied, Item 0020 failed; warning lists both');

  // ---------------- 10. Bulk copy ----------------
  clearMockVariantRows();
  // Set up source variant rows for two distinct BOMs
  setMockVariantRows('BOM1', '1001', '1', '1', [
    { item: '0010', component: 'COMP1', variant: 'BOM1-V1', quantity: '1.000', unit: 'PC' }
  ]);
  setMockVariantRows('BOM2', '1001', '1', '1', [
    { item: '0010', component: 'COMP2', variant: 'BOM2-V1', quantity: '2.000', unit: 'PC' }
  ]);

  const bulkRes1 = await copyBomVariants({
    sourceMaterial: 'BOM1',
    sourcePlant: '1001',
    sourceUsage: '1',
    sourceAlternative: '1',
    targetMaterial: 'BOM1',
    targetPlant: '1012',
    targetUsage: '1',
    targetAlternative: '1',
    targetComponents: [{ item: '0010', component: 'COMP1' }]
  });
  const bulkRes2 = await copyBomVariants({
    sourceMaterial: 'BOM2',
    sourcePlant: '1001',
    sourceUsage: '1',
    sourceAlternative: '1',
    targetMaterial: 'BOM2',
    targetPlant: '1012',
    targetUsage: '1',
    targetAlternative: '1',
    targetComponents: [{ item: '0010', component: 'COMP2' }]
  });

  assert.strictEqual(bulkRes1.copiedItems.length, 1);
  assert.strictEqual(bulkRes2.copiedItems.length, 1);
  assert.strictEqual(getMockVariantRows('BOM1', '1012', '1', '1').length, 1);
  assert.strictEqual(getMockVariantRows('BOM2', '1012', '1', '1').length, 1);
  console.log('  ✓ 10. Bulk copy: sequential variant execution per BOM, target variants verified');

  // ---------------- 11. Variant copy receives target components from new BOM ----------------
  clearMockVariantRows();
  setMockVariantRows('MAT-BOM-100', '1000', '1', '1', [
    { item: '0010', component: 'COMP-MOTOR-01', variant: 'MAT-BOM-100-V1', quantity: '1.500', unit: 'EA' }
  ]);
  const copyWithCompsRes = await rfcCopyBom({
    sourceMaterial: 'MAT-BOM-100',
    sourcePlant: '1000',
    targetMaterial: 'MAT-BOM-100',
    targetPlant: '1000',
    bomUsage: '1',
    sourceAlternative: '1',
    copyHierarchy: false,
    server: { id: 'MOCK_DEV', is_mock: true }
  });
  assert.strictEqual(copyWithCompsRes.success, true);
  assert.ok(copyWithCompsRes.variantCopy, 'Variant copy result should be present');
  assert.strictEqual(copyWithCompsRes.variantCopy.copiedItems.length, 1);
  assert.strictEqual(copyWithCompsRes.variantCopy.copiedItems[0].item, '0010');
  console.log('  ✓ 11. Fix 1: Variant copy receives target items from verifyBomComponents and copies successfully');

  // ---------------- 12. Partial failure: result & warning in copy response & audit log ----------------
  clearMockVariantRows();
  setMockVariantRows('MAT-BOM-100', '1000', '1', '1', [
    { item: '0010', component: 'COMP-MOTOR-01', variant: 'MAT-BOM-100-V1', quantity: '1.000', unit: 'EA' },
    { item: '0020', component: 'COMP-STATOR-02', variant: 'MAT-BOM-100-V2', quantity: '2.000', unit: 'EA' }
  ]);
  setMockVariantError({ item: '0020', message: 'Item 0020 variant save rejected' });

  const partialCopyApiRes = await call('POST', '/api/bom/copy', {
    sourceMaterial: 'MAT-BOM-100',
    sourcePlant: '1000',
    targetMaterial: 'MAT-BOM-100',
    targetPlant: '1000',
    bomUsage: '1',
    sourceAlternative: '1',
    targetAlternative: '99',
    copyHierarchy: false
  });

  assert.strictEqual(partialCopyApiRes.status, 200);
  assert.strictEqual(partialCopyApiRes.data.success, true, 'Copy itself must stay marked successful when variant step fails');
  assert.ok(partialCopyApiRes.data.variantCopy, 'variantCopy must be in response');
  assert.strictEqual(partialCopyApiRes.data.variantCopy.copiedItems.length, 1);
  assert.strictEqual(partialCopyApiRes.data.variantCopy.failedItems.length, 1);
  assert.ok(partialCopyApiRes.data.variantWarning, 'variantWarning must be in response');
  assert.strictEqual(partialCopyApiRes.data.variantWarning.code, 'VARIANT_COPY_PARTIAL');

  // Check audit log
  const lastCopyAudit = auditLogger.logs.filter((l) => l.actionType === 'copy').pop();
  assert.ok(lastCopyAudit, 'Audit log must contain a copy entry');
  assert.ok(lastCopyAudit.afterValues.variantCopy, 'Audit log afterValues must include variantCopy');
  assert.ok(lastCopyAudit.afterValues.variantWarning, 'Audit log afterValues must include variantWarning');
  console.log('  ✓ 12. Fix 2: Partial failure preserves copy success; variantCopy and warning in response and audit log');

  // ---------------- 13. Chunked verification with more than 200 STLNR ----------------
  clearHierarchyCache();
  const totalTestStlnrs = 210;
  const mockMastRows210 = [];
  const mockStpoRows210 = [];
  const stlnrList210 = [];

  mockMastRows210.push({ WA: 'MAT_ROOT_210|1012|1|STLNR_0001|01' });

  for (let i = 1; i <= totalTestStlnrs; i++) {
    const stlnr = `STLNR_${String(i).padStart(4, '0')}`;
    stlnrList210.push(stlnr);
    mockStpoRows210.push({
      WA: `${stlnr}|0010|L|COMP_${String(i).padStart(4, '0')}|1|EA|Part ${i}|20240101`
    });
  }

  const chunkSizesObserved = [];
  let stpoCallCount = 0;
  const mockClient210 = {
    call: async (funcName, params) => {
      if (funcName === 'RFC_READ_TABLE') {
        if (params.QUERY_TABLE === 'MAST') {
          return {
            FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'WERKS' }, { FIELDNAME: 'STLAN' }, { FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }],
            DATA: mockMastRows210
          };
        }
        if (params.QUERY_TABLE === 'STPO') {
          stpoCallCount++;
          const optStr = (params.OPTIONS || []).map((o) => o.TEXT).join(' ');
          const matches = optStr.match(/STLNR = '([^']+)'/g) || [];
          chunkSizesObserved.push(matches.length);
          const queriedIds = new Set(matches.map((m) => m.match(/'([^']+)'/)[1]));
          const matchedRows = mockStpoRows210.filter((r) => queriedIds.has(r.WA.split('|')[0]));
          return {
            FIELDS: [
              { FIELDNAME: 'STLNR' }, { FIELDNAME: 'POSNR' }, { FIELDNAME: 'POSTP' },
              { FIELDNAME: 'IDNRK' }, { FIELDNAME: 'MENGE' }, { FIELDNAME: 'MEINS' },
              { FIELDNAME: 'POTX1' }, { FIELDNAME: 'DATUV' }
            ],
            DATA: matchedRows
          };
        }
        if (params.QUERY_TABLE === 'MAKT') {
          return { FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'MAKTX' }], DATA: [] };
        }
      }
      return { DATA: [] };
    }
  };

  const chunkedResult = await batchReadBomHierarchy({
    material: 'MAT_ROOT_210',
    plant: '1012',
    bomUsage: '1',
    alternativeBom: '01',
    server: { id: 'MOCK_SERVER_210' },
    client: mockClient210,
    relevantStlnrs: stlnrList210,
    useCache: false
  });

  assert.strictEqual(chunkedResult.success, true);
  assert.strictEqual(stpoCallCount, 5, `Expected exactly 5 chunked STPO calls for 210 STLNRs, got ${stpoCallCount}`);
  assert.ok(chunkSizesObserved.every((sz) => sz <= 50), `Every chunk must have <= 50 STLNRs: observed ${chunkSizesObserved.join(', ')}`);
  assert.deepStrictEqual(chunkSizesObserved, [50, 50, 50, 50, 10], 'Chunks must be [50, 50, 50, 50, 10]');
  console.log(`  ✓ 13. Fix 3: Chunked verification with 210 STLNRs executed in ${stpoCallCount} chunks: [${chunkSizesObserved.join(', ')}], all <= 50`);

  // ---------------- Guard test: item added in same session ----------------
  const newGuardRes = await call('POST', '/api/bom/variants/validate', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '01',
    items: [
      {
        item: '0030',
        component: 'C3DH0416E',
        isNew: true,
        changedRows: [{ variant_matnr: 'A1BH0214C-RED-42', dev_menge: '1.000', meins: 'PC' }]
      }
    ]
  });
  assert.strictEqual(newGuardRes.status, 400);
  assert.match(newGuardRes.data.results[0].message, /must be saved to SAP first/);
  console.log('  ✓ Guard: items added in same session blocked from variant save');

  // ---------------- 14. Items with comp_var_matnr different from BOM component ----------------
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', [
    { item: '0140', component: 'C1HL0003C', idnrk: 'C1HL0003C', comp_var_matnr: 'C1HL0003C-BLBL0001', variant: 'A1BH0214C-0001', quantity: '1.000', unit: 'PC' },
    { item: '0140', component: 'C1HL0003C', idnrk: 'C1HL0003C', comp_var_matnr: 'C1HL0003C-BLBL0002', variant: 'A1BH0214C-0002', quantity: '2.000', unit: 'PC' }
  ]);

  const diffCompCopyRes = await copyBomVariants({
    sourceMaterial: 'A1BH0214C',
    sourcePlant: '1001',
    sourceUsage: '1',
    sourceAlternative: '01',
    targetMaterial: 'A1BH0214C',
    targetPlant: '1012',
    targetUsage: '1',
    targetAlternative: '45',
    targetComponents: [{ item: '0140', component: 'C1HL0003C' }]
  });

  assert.strictEqual(diffCompCopyRes.copiedItems.length, 1);
  assert.strictEqual(diffCompCopyRes.copiedItems[0].component, 'C1HL0003C', 'Component in copiedItems must be the real BOM component, not variant code');
  assert.strictEqual(diffCompCopyRes.totalRowsCopied, 2);
  const tgtDiffRows = getMockVariantRows('A1BH0214C', '1012', '1', '45');
  assert.strictEqual(tgtDiffRows.length, 2);
  assert.strictEqual(tgtDiffRows[0].idnrk, 'C1HL0003C');
  assert.strictEqual(tgtDiffRows[0].comp_var_matnr, 'C1HL0003C-BLBL0001');
  console.log('  ✓ 14. Different component variants: IV_IDNRK uses real component, comp_var_matnr preserved in rows, read-back succeeds');

  // ---------------- 15. Items where comp_var_matnr is equal to BOM component ----------------
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', [
    { item: '0010', component: 'B1BH0214C', idnrk: 'B1BH0214C', comp_var_matnr: 'B1BH0214C', variant: 'A1BH0214C-0001', quantity: '1.000', unit: 'PC' }
  ]);

  const eqCompCopyRes = await copyBomVariants({
    sourceMaterial: 'A1BH0214C',
    sourcePlant: '1001',
    sourceUsage: '1',
    sourceAlternative: '01',
    targetMaterial: 'A1BH0214C',
    targetPlant: '1012',
    targetUsage: '1',
    targetAlternative: '45',
    targetComponents: [{ item: '0010', component: 'B1BH0214C' }]
  });

  assert.strictEqual(eqCompCopyRes.copiedItems.length, 1);
  assert.strictEqual(eqCompCopyRes.copiedItems[0].component, 'B1BH0214C');
  console.log('  ✓ 15. Equal component variants: copies with real component and read-back count matches');

  // ---------------- 16. Mixed items in one BOM with read-back comparison and partial failure reporting ----------------
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', [
    { item: '0010', component: 'B1BH0214C', idnrk: 'B1BH0214C', comp_var_matnr: 'B1BH0214C', variant: 'A1BH0214C-0001', quantity: '1.000', unit: 'PC' },
    { item: '0020', component: 'C1BH0214C', idnrk: 'C1BH0214C', comp_var_matnr: 'C1BH0214C', variant: 'A1BH0214C-0001', quantity: '2.000', unit: 'PC' },
    { item: '0140', component: 'C1HL0003C', idnrk: 'C1HL0003C', comp_var_matnr: 'C1HL0003C-BLBL0001', variant: 'A1BH0214C-0001', quantity: '3.000', unit: 'PC' }
  ]);

  const mixedTargetComps = [
    { item: '0010', component: 'B1BH0214C' },
    { item: '0020', component: 'C1BH0214C' },
    { item: '0140', component: 'C1HL0003C' }
  ];

  // Success on all mixed items
  const mixedCopySuccess = await copyBomVariants({
    sourceMaterial: 'A1BH0214C',
    sourcePlant: '1001',
    sourceUsage: '1',
    sourceAlternative: '01',
    targetMaterial: 'A1BH0214C',
    targetPlant: '1012',
    targetUsage: '1',
    targetAlternative: '45',
    targetComponents: mixedTargetComps
  });

  assert.strictEqual(mixedCopySuccess.copiedItems.length, 3);
  assert.strictEqual(mixedCopySuccess.copiedItems[0].component, 'B1BH0214C');
  assert.strictEqual(mixedCopySuccess.copiedItems[1].component, 'C1BH0214C');
  assert.strictEqual(mixedCopySuccess.copiedItems[2].component, 'C1HL0003C');
  assert.strictEqual(mixedCopySuccess.failedItems.length, 0);

  // Partial failure: Item 0140 fails
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', [
    { item: '0010', component: 'B1BH0214C', idnrk: 'B1BH0214C', comp_var_matnr: 'B1BH0214C', variant: 'A1BH0214C-0001', quantity: '1.000', unit: 'PC' },
    { item: '0020', component: 'C1BH0214C', idnrk: 'C1BH0214C', comp_var_matnr: 'C1BH0214C', variant: 'A1BH0214C-0001', quantity: '2.000', unit: 'PC' },
    { item: '0140', component: 'C1HL0003C', idnrk: 'C1HL0003C', comp_var_matnr: 'C1HL0003C-BLBL0001', variant: 'A1BH0214C-0001', quantity: '3.000', unit: 'PC' }
  ]);
  setMockVariantError({ item: '0140', message: 'BOM or Component/Item not found in MAST/STAS/STPO' });

  const mixedCopyFail = await copyBomVariants({
    sourceMaterial: 'A1BH0214C',
    sourcePlant: '1001',
    sourceUsage: '1',
    sourceAlternative: '01',
    targetMaterial: 'A1BH0214C',
    targetPlant: '1012',
    targetUsage: '1',
    targetAlternative: '46',
    targetComponents: mixedTargetComps
  });

  assert.strictEqual(mixedCopyFail.copiedItems.length, 2);
  assert.strictEqual(mixedCopyFail.failedItems.length, 1);
  assert.strictEqual(mixedCopyFail.failedItems[0].item, '0140');
  assert.strictEqual(mixedCopyFail.failedItems[0].component, 'C1HL0003C', 'Failed item must show real component');
  assert.strictEqual(mixedCopyFail.failedItems[0].variantCode, 'C1HL0003C-BLBL0001', 'Failed item must have variantCode');
  assert.match(mixedCopyFail.failedItems[0].reason, /C1HL0003C-BLBL0001/, 'Details reason text must contain the variant code');
  console.log('  ✓ 16. Mixed items: all copied when valid; failed items report real component with variant code in Details');

  // ---------------- 17. Change BOM save and read-back for generic component variants ----------------
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', []);

  const changeSaveRes = await saveBomVariants({
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternative: '01',
    items: [
      {
        item: '0140',
        component: 'C1HL0003C',
        changedRows: [
          { variant_matnr: 'A1BH0214C-0001', comp_var_matnr: 'C1HL0003C-BLBL0001', dev_menge: '4.500', meins: 'PC' }
        ]
      }
    ]
  });

  assert.strictEqual(changeSaveRes.success, true);
  assert.strictEqual(changeSaveRes.results[0].status, 'SAVED');
  assert.strictEqual(changeSaveRes.results[0].component, 'C1HL0003C');

  // Verify read-back comparison mismatch on variant row
  setMockVariantReadBackMismatch({ item: '0140', mismatch: true });
  const changeMismatchRes = await saveBomVariants({
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternative: '01',
    items: [
      {
        item: '0140',
        component: 'C1HL0003C',
        changedRows: [
          { variant_matnr: 'A1BH0214C-0001', comp_var_matnr: 'C1HL0003C-BLBL0001', dev_menge: '9.000', meins: 'PC' }
        ]
      }
    ]
  });
  assert.strictEqual(changeMismatchRes.success, false);
  assert.strictEqual(changeMismatchRes.results[0].status, 'FAILED');
  assert.match(changeMismatchRes.results[0].message, /Read-back verification mismatch/);
  console.log('  ✓ 17. Change BOM: save & read-back comparison correctly handles comp_var_matnr distinct from BOM component');

  // ---------------- 18. Cheap variant item counts check ----------------
  clearMockVariantRows();
  setMockVariantRows('A1BH0214C', '1001', '1', '1', [
    { item: '0010', component: 'B1BH0214C', variant: 'A1BH0214C-0001', quantity: '1.000', unit: 'PC' },
    { item: '0010', component: 'B1BH0214C', variant: 'A1BH0214C-0002', quantity: '2.000', unit: 'PC' },
    { item: '0030', component: 'D1BH0214C', variant: 'A1BH0214C-0001', quantity: '3.000', unit: 'PC' }
  ]);
  const countsRes = await call('POST', '/api/bom/variants/item-counts', {
    material: 'A1BH0214C',
    plant: '1001',
    bomUsage: '1',
    alternativeBom: '1'
  });
  assert.strictEqual(countsRes.status, 200);
  assert.strictEqual(countsRes.data.isFashion, true);
  assert.strictEqual(countsRes.data.hasVariants, true);
  assert.strictEqual(countsRes.data.totalCount, 3);
  assert.strictEqual(countsRes.data.itemCounts['0010'], 2);
  assert.strictEqual(countsRes.data.itemCounts['0030'], 1);
  assert.strictEqual(countsRes.data.itemCounts['0020'] || 0, 0);
  console.log('  ✓ 18. Cheap variant item counts: returns isFashion=true, hasVariants=true, per-item counts');

  // ---------------- 19. Plain components vs variant components & header with no variants ----------------
  clearMockVariantRows();
  setMockVariantCapability({ isFashion: true, readExists: true, readRemote: true, saveExists: true, saveRemote: true });
  const hdr24 = {
    characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
    variants: ['BLBL', 'RDRD', 'TBTB'].flatMap((c) =>
      ['0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'].map((s) => ({
        material: `A1BH0214C-${c}-${s}`,
        values: [c, s]
      }))
    )
  };
  setMockGenericVariants('A1BH0214C', '1012', hdr24);
  setMockGenericVariants('11031877', '1012', null); // plain component (no generic variants)
  setMockGenericVariants('C1HL0003C', '1012', {
    characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
    variants: [
      { material: 'C1HL0003C-BLBL0001', values: ['BLBL', '0001'] },
      { material: 'C1HL0003C-BLBL0002', values: ['BLBL', '0002'] }
    ]
  });

  // 19a. Plain component with NO stored rows
  setMockVariantRows('A1BH0214C', '1012', '1', '41', []);
  const plainEmptyRes = await call('POST', '/api/bom/variants/matrix', {
    material: 'A1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '41',
    item: '0150', component: '11031877', quantity: '0.018', unit: 'KG'
  });
  assert.strictEqual(plainEmptyRes.status, 200);
  assert.strictEqual(plainEmptyRes.data.isPlainComponent, true);
  assert.strictEqual(plainEmptyRes.data.hasStoredRows, false);
  assert.strictEqual(plainEmptyRes.data.headerVariants.length, 24);
  assert.strictEqual(plainEmptyRes.data.componentVariants.length, 1);
  assert.strictEqual(plainEmptyRes.data.componentVariants[0].material, '11031877');
  assert.strictEqual(plainEmptyRes.data.defaultQuantity, '0.018');
  assert.strictEqual(plainEmptyRes.data.defaultUnit, 'KG');
  assert.deepStrictEqual(plainEmptyRes.data.cells, {});
  console.log('  ✓ 19a. Plain component with no stored rows: 1 component × 24 header variants, defaultQuantity=0.018 KG');

  // 19b. Plain component with full stored rows (e.g. item 0270)
  const storedAll24 = hdr24.variants.map((v) => ({
    item: '0270', component: '11031877', comp_var_matnr: '11031877',
    variant: v.material, quantity: '0.022', unit: 'KG'
  }));
  setMockVariantRows('A1BH0214C', '1012', '1', '41', storedAll24);
  const plainFullRes = await call('POST', '/api/bom/variants/matrix', {
    material: 'A1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '41',
    item: '0270', component: '11031877', quantity: '0.018', unit: 'KG'
  });
  assert.strictEqual(plainFullRes.data.isPlainComponent, true);
  assert.strictEqual(plainFullRes.data.hasStoredRows, true);
  assert.strictEqual(plainFullRes.data.componentVariants.length, 1);
  assert.strictEqual(Object.keys(plainFullRes.data.cells['C-11031877']).length, 24);
  assert.strictEqual(plainFullRes.data.cells['C-11031877'][`H-${hdr24.variants[0].material}`], '0.022');
  console.log('  ✓ 19b. Plain component with stored rows: shows all 24 stored quantities for component');

  // 19c. Plain component with partly stored rows (2 of 24 stored, 22 use default)
  setMockVariantRows('A1BH0214C', '1012', '1', '41', [
    { item: '0150', component: '11031877', comp_var_matnr: '11031877', variant: hdr24.variants[0].material, quantity: '0.025', unit: 'KG' },
    { item: '0150', component: '11031877', comp_var_matnr: '11031877', variant: hdr24.variants[1].material, quantity: '0.030', unit: 'KG' }
  ]);
  const plainPartialRes = await call('POST', '/api/bom/variants/matrix', {
    material: 'A1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '41',
    item: '0150', component: '11031877', quantity: '0.018', unit: 'KG'
  });
  assert.strictEqual(plainPartialRes.data.isPlainComponent, true);
  assert.strictEqual(plainPartialRes.data.hasStoredRows, true);
  assert.strictEqual(plainPartialRes.data.headerVariants.length, 24);
  assert.strictEqual(Object.keys(plainPartialRes.data.cells['C-11031877']).length, 2);
  assert.strictEqual(plainPartialRes.data.cells['C-11031877'][`H-${hdr24.variants[0].material}`], '0.025');
  assert.strictEqual(plainPartialRes.data.cells['C-11031877'][`H-${hdr24.variants[2].material}`], undefined);
  console.log('  ✓ 19c. Plain component with partly stored rows: 2 stored, 22 missing fall back to default');

  // 19d. Component with its own variants (0140 with C1HL0003C): behaviour preserved
  setMockVariantRows('A1BH0214C', '1012', '1', '41', [
    { item: '0140', component: 'C1HL0003C', comp_var_matnr: 'C1HL0003C-BLBL0001', variant: hdr24.variants[0].material, quantity: '2.000', unit: 'PC' }
  ]);
  const varCompRes = await call('POST', '/api/bom/variants/matrix', {
    material: 'A1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '41',
    item: '0140', component: 'C1HL0003C', quantity: '1.000', unit: 'PC'
  });
  assert.strictEqual(varCompRes.data.isPlainComponent, false);
  assert.strictEqual(varCompRes.data.componentHasVariants, true);
  assert.strictEqual(varCompRes.data.componentVariants.length, 2);
  assert.strictEqual(varCompRes.data.cells['C-C1HL0003C-BLBL0001'][`H-${hdr24.variants[0].material}`], '2.000');
  assert.strictEqual(varCompRes.data.cells['C-C1HL0003C-BLBL0002'], undefined);
  console.log('  ✓ 19d. Component with its own variants: matrix structure unchanged');

  // 19e. Header material with no variants
  setMockGenericVariants('PLAINHDR', '1012', null);
  setMockVariantRows('PLAINHDR', '1012', '1', '01', []);
  const noHdrRes = await call('POST', '/api/bom/variants/matrix', {
    material: 'PLAINHDR', plant: '1012', bomUsage: '1', alternativeBom: '01',
    item: '0010', component: '11031877', quantity: '1.000', unit: 'PC'
  });
  assert.strictEqual(noHdrRes.data.headerVariants.length, 0);
  assert.strictEqual(noHdrRes.data.componentVariants.length, 0);
  console.log('  ✓ 19e. Header with no variants: returns empty headerVariants and componentVariants');

  // 19f. Changed-cell payload with comp_var_matnr empty uses component itself
  setMockVariantRows('A1BH0214C', '1012', '1', '41', []);
  const plainValRes = await call('POST', '/api/bom/variants/validate', {
    material: 'A1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '41',
    items: [
      {
        item: '0150',
        component: '11031877',
        changedRows: [{ variant_matnr: 'A1BH0214C-BLBL-0009', comp_var_matnr: '', dev_menge: '0.025', meins: 'KG' }]
      }
    ]
  });
  assert.strictEqual(plainValRes.status, 200);
  assert.strictEqual(plainValRes.data.success, true);

  const plainSaveRes = await call('POST', '/api/bom/variants/save', {
    material: 'A1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '41',
    items: [
      {
        item: '0150',
        component: '11031877',
        changedRows: [{ variant_matnr: 'A1BH0214C-BLBL-0009', comp_var_matnr: '', dev_menge: '0.025', meins: 'KG' }]
      }
    ]
  });
  assert.strictEqual(plainSaveRes.status, 200);
  assert.strictEqual(plainSaveRes.data.success, true);
  assert.strictEqual(plainSaveRes.data.results[0].status, 'SAVED');
  const savedPlainRows = getMockVariantRows('A1BH0214C', '1012', '1', '41');
  assert.strictEqual(savedPlainRows.length, 1);
  assert.strictEqual(savedPlainRows[0].comp_var_matnr, '11031877');
  assert.strictEqual(savedPlainRows[0].quantity, '0.025');
  assert.strictEqual(savedPlainRows[0].unit, 'KG');
  console.log('  ✓ 19f. Save payload with empty comp_var_matnr uses component itself (11031877) and verifies');

} finally {
  delete process.env.MOCK_FASHION_VARIANTS;
  clearMockVariantRows();
  server.close();
}

console.log('\n🎉 ALL 19 MOCK SAP VARIANT TEST SUITES PASSED!\n');
