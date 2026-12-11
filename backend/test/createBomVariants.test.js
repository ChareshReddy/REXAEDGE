process.env.NODE_ENV = 'test';
process.env.USE_MOCK_SAP = 'true';
process.env.MOCK_FASHION_VARIANTS = 'true';

import assert from 'node:assert';
import http from 'node:http';
import app from '../server.js';
import {
  setMockGenericVariants,
  setMockVariantRows,
  getMockVariantRows,
  clearMockVariantRows,
  setMockVariantCapability,
  setMockVariantError,
  setMockVariantReadBackMismatch,
  mapVariantItemsToSapBomItems,
  validateVariantEditsPayload,
  copyBomVariants
} from '../services/bomVariantService.js';
import { createBomFromData } from '../services/bomCreateEngine.js';
import sapRfcClient from '../services/sapRfcClient.js';
import { auditLogger } from '../services/auditLog.js';
import { withServerHeaders, ensureMockOwnedServer } from './helpers/testServerHelper.js';

console.log('Testing Single Create BOM variant support (mocks only)...\n');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, p, body) {
  const owned = ensureMockOwnedServer();
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...withServerHeaders({ Authorization: 'Bearer admin-test-token' }, owned.id) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json() };
}

const hdr24 = {
  characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
  variants: ['BLBL', 'RDRD', 'TBTB'].flatMap((c) =>
    ['0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'].map((s) => ({
      material: `A1BH0214C-${c}-${s}`,
      values: [c, s]
    }))
  )
};

try {
  sapRfcClient.loadMockBoms();
  clearMockVariantRows();

  // 1. Support detection: full read+save capability vs missing read/save vs non-Fashion
  setMockVariantCapability({ isFashion: true, readExists: true, readRemote: true, saveExists: true, saveRemote: true });
  setMockGenericVariants('A1BH0214C', '1012', hdr24);
  setMockGenericVariants('PLAINHDR', '1012', null);
  setMockGenericVariants('11031877', '1012', null);
  setMockGenericVariants('C1HL0003C', '1012', {
    characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
    variants: [
      { material: 'C1HL0003C-BLBL0001', values: ['BLBL', '0001'] },
      { material: 'C1HL0003C-BLBL0002', values: ['BLBL', '0002'] }
    ]
  });

  const hcGeneric = await call('POST', '/api/bom/variants/header-check', { material: 'A1BH0214C', plant: '1012' });
  assert.strictEqual(hcGeneric.status, 200);
  assert.strictEqual(hcGeneric.data.supported, true);
  assert.strictEqual(hcGeneric.data.hasVariants, true);
  assert.strictEqual(hcGeneric.data.variantCount, 24);

  const hcPlain = await call('POST', '/api/bom/variants/header-check', { material: 'PLAINHDR', plant: '1012' });
  assert.strictEqual(hcPlain.status, 200);
  assert.strictEqual(hcPlain.data.supported, true);
  assert.strictEqual(hcPlain.data.hasVariants, false);

  setMockVariantCapability({ isFashion: true, readExists: false, readRemote: false, saveExists: true, saveRemote: true });
  const hcNoRead = await call('POST', '/api/bom/variants/header-check', { material: 'A1BH0214C', plant: '1012' });
  assert.strictEqual(hcNoRead.status, 200);
  assert.strictEqual(hcNoRead.data.supported, false);
  assert.strictEqual(hcNoRead.data.hasVariants, false);

  setMockVariantCapability({ isFashion: false });
  const hcNonFashion = await call('POST', '/api/bom/variants/header-check', { material: 'A1BH0214C', plant: '1012' });
  assert.strictEqual(hcNonFashion.status, 200);
  assert.strictEqual(hcNonFashion.data.supported, false);
  assert.strictEqual(hcNonFashion.data.hasVariants, false);
  console.log('  1. Support detection (read+save functions, generic vs plain header) verified.');

  // Restore full capability
  setMockVariantCapability({ isFashion: true, readExists: true, readRemote: true, saveExists: true, saveRemote: true });

  // 2. Matrix with skipStoredRows=true loads from material variants, ignoring any stored FSH_BOM_VD rows
  setMockVariantRows('A1BH0214C', '1012', '1', '45', [
    { item: '0010', component: '11031877', comp_var_matnr: '11031877', variant: hdr24.variants[0].material, quantity: '9.999', unit: 'KG' }
  ]);
  const matPlain = await call('POST', '/api/bom/variants/matrix', {
    material: 'A1BH0214C',
    plant: '1012',
    bomUsage: '1',
    alternativeBom: '45',
    item: '0010',
    component: '11031877',
    quantity: '0.018',
    unit: 'KG',
    skipStoredRows: true
  });
  assert.strictEqual(matPlain.status, 200);
  assert.strictEqual(matPlain.data.isPlainComponent, true);
  assert.strictEqual(matPlain.data.hasStoredRows, false);
  assert.deepStrictEqual(matPlain.data.cells, {});
  assert.strictEqual(matPlain.data.headerVariants.length, 24);
  assert.strictEqual(matPlain.data.componentVariants.length, 1);

  const matVarComp = await call('POST', '/api/bom/variants/matrix', {
    material: 'A1BH0214C',
    plant: '1012',
    bomUsage: '1',
    alternativeBom: '45',
    item: '0020',
    component: 'C1HL0003C',
    quantity: '1',
    unit: 'PC',
    skipStoredRows: true
  });
  assert.strictEqual(matVarComp.status, 200);
  assert.strictEqual(matVarComp.data.isPlainComponent, false);
  assert.strictEqual(matVarComp.data.hasStoredRows, false);
  assert.strictEqual(matVarComp.data.componentVariants.length, 2);
  console.log('  2. Material-variant matrix (plain and variant components, no stored rows) verified.');

  // 3. Item-to-POSNR mapping (exact, SAP-assigned by order+component, duplicate-ambiguous skipped)
  const sapReassigned = mapVariantItemsToSapBomItems({
    variantEdits: [
      { rowIndex: 0, itemNo: '0010', component: '11031877', changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '0.025', meins: 'KG' }] },
      { rowIndex: 1, itemNo: '0020', component: 'C1HL0003C', changedRows: [{ variant_matnr: hdr24.variants[1].material, comp_var_matnr: 'C1HL0003C-BLBL0001', dev_menge: '2.5', meins: 'PC' }] }
    ],
    expectedComponents: [
      { itemNo: '0010', component: '11031877' },
      { itemNo: '0020', component: 'C1HL0003C' }
    ],
    sapComponents: [
      { itemNo: '0001', component: '11031877', unit: 'KG' },
      { itemNo: '0002', component: 'C1HL0003C', unit: 'PC' }
    ]
  });
  assert.strictEqual(sapReassigned.skipped.length, 0);
  assert.strictEqual(sapReassigned.mapped[0].sapPosnr, '0001');
  assert.strictEqual(sapReassigned.mapped[1].sapPosnr, '0002');

  const ambiguousDup = mapVariantItemsToSapBomItems({
    variantEdits: [
      { rowIndex: 0, itemNo: '0010', component: '11031877', changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '0.025', meins: 'KG' }] }
    ],
    expectedComponents: [
      { itemNo: '0010', component: '11031877' },
      { itemNo: '0020', component: '11031877' }
    ],
    sapComponents: [
      { itemNo: '0001', component: '11031877' },
      { itemNo: '0002', component: '11031877' }
    ]
  });
  assert.strictEqual(ambiguousDup.mapped.length, 0);
  assert.strictEqual(ambiguousDup.skipped.length, 1);
  assert.ok(ambiguousDup.skipped[0].reason.toLowerCase().includes('ambiguous'));
  console.log('  3. Item-to-POSNR mapping (reassigned order+component & duplicate-ambiguous skip) verified.');

  // 4. Reject invalid variant input (>3 decimals) BEFORE BOM creation (negative & 0 are allowed)
  const invalidQtyRes = await call('POST', '/api/bom/create-single', {
    bom: {
      material: 'A1BH0214C',
      plant: '1012',
      bomUsage: '1',
      alternativeBom: '46',
      validFrom: '01.12.2026',
      baseQty: '1',
      baseUnit: 'EA',
      bomStatus: '01',
      status: 'Ready',
      components: [{ itemNo: '0010', component: '11031877', quantity: '0.018', unit: 'KG', itemCategory: 'L', storageLocation: '0001' }],
      variantEdits: [
        { rowIndex: 0, itemNo: '0010', component: '11031877', changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '1.2345', meins: 'KG' }] }
      ]
    }
  });
  assert.strictEqual(invalidQtyRes.data.success, false);
  assert.strictEqual(invalidQtyRes.data.status, 'FAILED');
  assert.ok(invalidQtyRes.data.message.includes('3 decimal'));
  console.log('  4. Invalid variant quantity (>3 decimals) rejected before BOM creation.');

  // 5. End-to-end single Create BOM with plain component + variant component, verified & audited
  clearMockVariantRows();
  setMockVariantCapability({ isFashion: true, readExists: true, readRemote: true, saveExists: true, saveRemote: true });
  setMockGenericVariants('A1BH0214C', '1012', hdr24);
  setMockGenericVariants('11031877', '1012', null);
  setMockGenericVariants('C1HL0003C', '1012', {
    characteristics: ['PAIR COLOUR', 'PAIR SIZE'],
    variants: [
      { material: 'C1HL0003C-BLBL0001', values: ['BLBL', '0001'] },
      { material: 'C1HL0003C-BLBL0002', values: ['BLBL', '0002'] }
    ]
  });

  const createOk = await call('POST', '/api/bom/create-single', {
    bom: {
      material: 'A1BH0214C',
      plant: '1012',
      bomUsage: '1',
      alternativeBom: '46',
      validFrom: '01.12.2026',
      baseQty: '1',
      baseUnit: 'EA',
      bomStatus: '01',
      status: 'Ready',
      components: [
        { itemNo: '0010', component: '11031877', quantity: '0.018', unit: 'KG', itemCategory: 'L', storageLocation: '0001' },
        { itemNo: '0020', component: 'C1HL0003C', quantity: '1', unit: 'PC', itemCategory: 'L', storageLocation: '0001' }
      ],
      variantEdits: [
        {
          rowIndex: 0,
          itemNo: '0010',
          component: '11031877',
          changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '0.025', meins: 'KG' }]
        },
        {
          rowIndex: 1,
          itemNo: '0020',
          component: 'C1HL0003C',
          changedRows: [{ variant_matnr: hdr24.variants[1].material, comp_var_matnr: 'C1HL0003C-BLBL0001', dev_menge: '2.5', meins: 'PC' }]
        }
      ]
    }
  });
  assert.strictEqual(createOk.status, 200);
  assert.strictEqual(createOk.data.success, true);
  assert.strictEqual(createOk.data.variantResult.status, 'saved');
  assert.strictEqual(createOk.data.variantResult.savedItems.length, 2);
  assert.strictEqual(createOk.data.variantResult.failedItems.length, 0);
  assert.strictEqual(createOk.data.variantResult.totalRowsSaved, 2);
  const stored46 = getMockVariantRows('A1BH0214C', '1012', '1', '46');
  assert.strictEqual(stored46.length, 2);
  assert.strictEqual(stored46[0].comp_var_matnr, '11031877');
  assert.strictEqual(stored46[1].comp_var_matnr, 'C1HL0003C-BLBL0001');
  const lastAudit = auditLogger.logs.filter((l) => l.actionType === 'create').pop();
  assert.strictEqual(lastAudit.afterValues.variantResult.status, 'saved');
  assert.strictEqual(lastAudit.afterValues.variantResult.totalRowsSaved, 2);
  console.log('  5. Create BOM saved plain + variant components, verified read-back, and recorded audit log.');

  // 6. Partial failure keeps BOM creation successful and reports failed item
  setMockVariantError({ item: '0020', message: 'BOM or Component/Item not found in MAST/STAS/STPO', type: 'E' });
  const createPartial = await call('POST', '/api/bom/create-single', {
    bom: {
      material: 'A1BH0214C',
      plant: '1012',
      bomUsage: '1',
      alternativeBom: '47',
      validFrom: '01.12.2026',
      baseQty: '1',
      baseUnit: 'EA',
      bomStatus: '01',
      status: 'Ready',
      components: [
        { itemNo: '0010', component: '11031877', quantity: '0.018', unit: 'KG', itemCategory: 'L', storageLocation: '0001' },
        { itemNo: '0020', component: 'C1HL0003C', quantity: '1', unit: 'PC', itemCategory: 'L', storageLocation: '0001' }
      ],
      variantEdits: [
        { rowIndex: 0, itemNo: '0010', component: '11031877', changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '0.030', meins: 'KG' }] },
        { rowIndex: 1, itemNo: '0020', component: 'C1HL0003C', changedRows: [{ variant_matnr: hdr24.variants[1].material, comp_var_matnr: 'C1HL0003C-BLBL0001', dev_menge: '3.0', meins: 'PC' }] }
      ]
    }
  });
  assert.strictEqual(createPartial.status, 200);
  assert.strictEqual(createPartial.data.success, true);
  assert.strictEqual(createPartial.data.variantResult.status, 'partial');
  assert.strictEqual(createPartial.data.variantResult.savedItems.length, 1);
  assert.strictEqual(createPartial.data.variantResult.failedItems.length, 1);
  assert.strictEqual(createPartial.data.variantResult.failedItems[0].component, 'C1HL0003C');
  assert.strictEqual(createPartial.data.variantWarning.code, 'VARIANT_SAVE_PARTIAL');
  console.log('  6. Partial failure preserved BOM creation success and reported partial warning.');

  // 7. Read-back mismatch caught and reported cleanly
  clearMockVariantRows();
  setMockVariantCapability({ isFashion: true, readExists: true, readRemote: true, saveExists: true, saveRemote: true });
  setMockVariantReadBackMismatch({ item: '0010', mismatch: true });
  const createMismatch = await call('POST', '/api/bom/create-single', {
    bom: {
      material: 'A1BH0214C',
      plant: '1012',
      bomUsage: '1',
      alternativeBom: '48',
      validFrom: '01.12.2026',
      baseQty: '1',
      baseUnit: 'EA',
      bomStatus: '01',
      status: 'Ready',
      components: [
        { itemNo: '0010', component: '11031877', quantity: '0.018', unit: 'KG', itemCategory: 'L', storageLocation: '0001' }
      ],
      variantEdits: [
        { rowIndex: 0, itemNo: '0010', component: '11031877', changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '0.045', meins: 'KG' }] }
      ]
    }
  });
  assert.strictEqual(createMismatch.status, 200);
  assert.strictEqual(createMismatch.data.success, true);
  assert.strictEqual(createMismatch.data.variantResult.status, 'failed');
  assert.strictEqual(createMismatch.data.variantResult.failedItems.length, 1);
  assert.ok(createMismatch.data.variantResult.failedItems[0].reason.includes('Read-back'));
  console.log('  7. Read-back mismatch caught without failing BOM creation.');

  // 8. Bulk source does NOT run variant save
  clearMockVariantRows();
  const owned = ensureMockOwnedServer();
  const bulkRes = await createBomFromData({
    bom: {
      material: 'A1BH0214C',
      plant: '1012',
      bomUsage: '1',
      alternativeBom: '49',
      validFrom: '01.12.2026',
      baseQty: '1',
      baseUnit: 'EA',
      bomStatus: '01',
      status: 'Ready',
      components: [{ itemNo: '0010', component: '11031877', quantity: '0.018', unit: 'KG', itemCategory: 'L', storageLocation: '0001' }],
      variantEdits: [{ rowIndex: 0, itemNo: '0010', component: '11031877', changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '0.050', meins: 'KG' }] }]
    },
    server: owned,
    user: { email: 'test@example.com' },
    source: 'bulk'
  });
  assert.strictEqual(bulkRes.success, true);
  assert.strictEqual(bulkRes.variantResult, undefined);
  assert.strictEqual(getMockVariantRows('A1BH0214C', '1012', '1', '49').length, 0);
  console.log('  8. Bulk source skips variant step cleanly.');

  // 9. Negative and zero variant quantities (-0.405, -1.25, 0) accepted across Create, Change, and Copy
  const negValRes = validateVariantEditsPayload([
    {
      itemNo: '0010',
      component: '11031877',
      changedRows: [
        { variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '-0.405', meins: 'KG' },
        { variant_matnr: hdr24.variants[1].material, comp_var_matnr: '', dev_menge: '-1.250', meins: 'KG' },
        { variant_matnr: hdr24.variants[2].material, comp_var_matnr: '', dev_menge: '0', meins: 'KG' }
      ]
    }
  ]);
  assert.strictEqual(negValRes.valid, true, `Negative variant payload must validate: ${negValRes.errors.join('; ')}`);

  clearMockVariantRows();
  setMockVariantCapability({ isFashion: true, readExists: true, readRemote: true, saveExists: true, saveRemote: true });
  setMockGenericVariants('A1BH0214C', '1012', hdr24);
  const createNeg = await call('POST', '/api/bom/create-single', {
    bom: {
      material: 'A1BH0214C',
      plant: '1012',
      bomUsage: '1',
      alternativeBom: '50',
      validFrom: '01.12.2026',
      baseQty: '1',
      baseUnit: 'EA',
      bomStatus: '01',
      status: 'Ready',
      components: [
        { itemNo: '0010', component: '11031877', quantity: '1', unit: 'KG', itemCategory: 'L', storageLocation: '0001' }
      ],
      variantEdits: [
        {
          rowIndex: 0,
          itemNo: '0010',
          component: '11031877',
          changedRows: [
            { variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '-0.405', meins: 'KG' },
            { variant_matnr: hdr24.variants[1].material, comp_var_matnr: '', dev_menge: '-1.250', meins: 'KG' },
            { variant_matnr: hdr24.variants[2].material, comp_var_matnr: '', dev_menge: '0', meins: 'KG' }
          ]
        }
      ]
    }
  });
  assert.strictEqual(createNeg.status, 200);
  assert.strictEqual(createNeg.data.success, true);
  assert.strictEqual(createNeg.data.variantResult.status, 'saved');
  assert.strictEqual(createNeg.data.variantResult.totalRowsSaved, 3);
  const storedNegRows = getMockVariantRows('A1BH0214C', '1012', '1', '50');
  assert.strictEqual(storedNegRows.find((r) => r.variant === hdr24.variants[0].material)?.quantity, '-0.405');
  assert.strictEqual(storedNegRows.find((r) => r.variant === hdr24.variants[1].material)?.quantity, '-1.250');
  assert.strictEqual(storedNegRows.find((r) => r.variant === hdr24.variants[2].material)?.quantity, '0');

  // Change BOM test validation & save accept negative quantities and pass SAP warnings verbatim
  const changeValidateNeg = await call('POST', '/api/bom/variants/validate', {
    material: 'A1BH0214C',
    plant: '1012',
    bomUsage: '1',
    alternativeBom: '50',
    items: [
      {
        item: '0010',
        component: '11031877',
        changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '-0.405', meins: 'KG' }]
      }
    ]
  });
  assert.strictEqual(changeValidateNeg.status, 200);
  assert.strictEqual(changeValidateNeg.data.results[0].status, 'VALID');

  const changeSaveNeg = await call('POST', '/api/bom/variants/save', {
    material: 'A1BH0214C',
    plant: '1012',
    bomUsage: '1',
    alternativeBom: '50',
    items: [
      {
        item: '0010',
        component: '11031877',
        changedRows: [{ variant_matnr: hdr24.variants[0].material, comp_var_matnr: '', dev_menge: '-1.250', meins: 'KG' }]
      }
    ]
  });
  assert.strictEqual(changeSaveNeg.status, 200);
  assert.strictEqual(changeSaveNeg.data.allSaved, true);

  // Copy BOM copies negative variant rows and tags material & alternative on copiedItems
  const copyNegRes = await copyBomVariants({
    server: ensureMockOwnedServer(),
    sourceMaterial: 'A1BH0214C',
    sourcePlant: '1012',
    sourceUsage: '1',
    sourceAlternative: '50',
    targetMaterial: 'A1BH0214C',
    targetPlant: '1001',
    targetUsage: '1',
    targetAlternative: '02',
    targetComponents: [{ item: '0010', component: '11031877', unit: 'KG' }]
  });
  assert.strictEqual(copyNegRes.totalRowsCopied, 3);
  assert.strictEqual(copyNegRes.copiedItems[0].material, 'A1BH0214C');
  assert.strictEqual(copyNegRes.copiedItems[0].alternative, '02');
  console.log('  9. Negative (-0.405, -1.250) and 0 variant quantities accepted in Create, Change, and Copy.');

  console.log('\nALL SINGLE CREATE BOM VARIANT TESTS PASSED!');
} finally {
  delete process.env.MOCK_FASHION_VARIANTS;
  clearMockVariantRows();
  sapRfcClient.loadMockBoms();
  server.close();
}
