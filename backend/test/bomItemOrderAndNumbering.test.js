process.env.NODE_ENV = 'test';
process.env.USE_MOCK_SAP = 'true';
process.env.USE_MOCK_SUPABASE = 'true';
if (!process.env.ENCRYPTION_KEY) {
  process.env.ENCRYPTION_KEY = '01234567890123456789012345678901';
}

import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import {
  compareBomComponents,
  sortBomComponents,
  sortChangeBomComponentsPreserveNew,
  sortMultiLevelBomComponents,
  sortVariantRows,
  computeNextBomItemNumber,
  assignSequentialBomItemNumbers
} from '../../shared/bomItemUtils.js';
import { rfcReadBom, rfcGetBomDisplayData, rfcChangeBom, rfcCreateBom, getActiveMockBoms } from '../services/sapRfcClient.js';
import { parseBomSpreadsheet } from '../services/bomSpreadsheetParser.js';
import { readBomVariants } from '../services/bomVariantService.js';

const mockServer = {
  id: 'srv-order-test',
  name: 'Mock SAP',
  sap_host: 'mock.local',
  sap_sysnr: '00',
  sap_client: '100',
  is_active: true
};

test('shared bomItemUtils: sorts POSNR numerically and breaks ties by STLKN', () => {
  const input = [
    { item: '0150', itemNode: '00000001' },
    { item: '0160', itemNode: '00000002' },
    { item: '0200', itemNode: '00000004' },
    { item: '0250', itemNode: '00000010' },
    { item: '0250', itemNode: '00000005' },
    { item: '0020', itemNode: '00000009' },
    { item: '1000', itemNode: '00000003' }
  ];
  const sorted = sortBomComponents(input);
  assert.deepEqual(
    sorted.map((r) => `${r.item}:${r.itemNode}`),
    [
      '0020:00000009',
      '0150:00000001',
      '0160:00000002',
      '0200:00000004',
      '0250:00000005',
      '0250:00000010',
      '1000:00000003'
    ]
  );
  // Original array must not be mutated
  assert.equal(input[0].item, '0150');
  assert.ok(compareBomComponents({ item: '20' }, { item: '0150' }) < 0);
});

test('shared bomItemUtils: Change BOM preserves unsaved new rows at end in added order', () => {
  const mixed = [
    { item: '0200', itemNode: '00000003', isNew: false },
    { item: '0260', itemNode: null, isNew: true, component: 'NEW-1' },
    { item: '0020', itemNode: '00000001', isNew: false },
    { item: '0270', itemNode: null, isNew: true, component: 'NEW-2' }
  ];
  const ordered = sortChangeBomComponentsPreserveNew(mixed);
  assert.deepEqual(
    ordered.map((r) => r.item),
    ['0020', '0200', '0260', '0270']
  );
});

test('shared bomItemUtils: multi-level sort keeps parent-child grouping with sorted siblings', () => {
  const tree = [
    { level: 1, item: '0030', component: 'LEAF-B' },
    { level: 1, item: '0020', component: 'SUB-1' },
    { level: 2, item: '0040', component: 'SUB-LEAF-2' },
    { level: 2, item: '0010', component: 'SUB-LEAF-1' },
    { level: 1, item: '0010', component: 'LEAF-A' }
  ];
  const sortedTree = sortMultiLevelBomComponents(tree);
  assert.deepEqual(
    sortedTree.map((r) => `L${r.level}:${r.item}:${r.component}`),
    [
      'L1:0010:LEAF-A',
      'L1:0020:SUB-1',
      'L2:0010:SUB-LEAF-1',
      'L2:0040:SUB-LEAF-2',
      'L1:0030:LEAF-B'
    ]
  );
});

test('shared bomItemUtils: sortVariantRows sorts by BOM -> numeric item -> variant', () => {
  const rows = [
    { material: 'MAT-B', alternative: '02', item: '0020', variant: 'V2' },
    { material: 'MAT-A', alternative: '01', item: '0150', variant: 'V1' },
    { material: 'MAT-A', alternative: '01', item: '0020', variant: 'V3' },
    { material: 'MAT-A', alternative: '01', item: '0020', variant: 'V1' },
    { material: 'MAT-A', alternative: '10', item: '0010', variant: 'V1' },
    { material: 'MAT-A', alternative: '02', item: '0010', variant: 'V1' }
  ];
  const sorted = sortVariantRows(rows);
  assert.deepEqual(
    sorted.map((r) => `${r.material}/${r.alternative}/${r.item}/${r.variant}`),
    [
      'MAT-A/01/0020/V1',
      'MAT-A/01/0020/V3',
      'MAT-A/01/0150/V1',
      'MAT-A/02/0010/V1',
      'MAT-A/10/0010/V1',
      'MAT-B/02/0020/V2'
    ]
  );
});

test('shared bomItemUtils: computeNextBomItemNumber and assignSequentialBomItemNumbers follow SAP rules and enforce 9999 cap', () => {
  const emptyRes = computeNextBomItemNumber({ items: [] });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.itemNo, '0010');

  const normalRes = computeNextBomItemNumber({
    items: [{ item: '0150' }, { item: '0250' }, { item: '0020' }]
  });
  assert.equal(normalRes.ok, true);
  assert.equal(normalRes.itemNo, '0260');

  // Custom SAP increment (e.g. 5)
  const customIncRes = computeNextBomItemNumber({
    items: [{ item: '0250' }],
    increment: 5
  });
  assert.equal(customIncRes.ok, true);
  assert.equal(customIncRes.itemNo, '0255');

  // Deleted/on-screen items still counted, new rows already added counted
  const withDeletedAndNew = computeNextBomItemNumber({
    items: [{ item: '0250', isDeleted: true }, { item: '0260', isNew: true }]
  });
  assert.equal(withDeletedAndNew.itemNo, '0270');

  // Overflow > 9999
  const overflowRes = computeNextBomItemNumber({
    items: [{ item: '9990' }]
  });
  assert.equal(overflowRes.ok, false);
  assert.equal(overflowRes.overflow, true);
  assert.match(overflowRes.error, /9999/);

  // Batch assignment: keeps free typed numbers <= 9999, increments consecutively
  const seqOk = assignSequentialBomItemNumbers({
    existingItems: [{ item: '0010' }],
    newItems: [{ itemNo: '0025' }, {}, {}]
  });
  assert.equal(seqOk.ok, true);
  assert.deepEqual(seqOk.items, ['0025', '0035', '0045']);

  // Batch overflow > 9999 fails clearly
  const seqOverflow = assignSequentialBomItemNumbers({
    existingItems: [{ item: '9990' }],
    newItems: [{}]
  });
  assert.equal(seqOverflow.ok, false);
  assert.equal(seqOverflow.overflow, true);
});

test('sapRfcClient rfcReadBom & rfcGetBomDisplayData sort STPO rows by POSNR ascending, ties by STLKN', async () => {
  const customClient = {
    async call(fn, params) {
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'MAST') {
        return {
          FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'WERKS' }, { FIELDNAME: 'STLAN' }, { FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }],
          DATA: [{ WA: 'SORTMAT01|1010|1|00009001|01' }]
        };
      }
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'STKO') {
        return {
          FIELDS: [{ FIELDNAME: 'BMENG' }, { FIELDNAME: 'BMEIN' }],
          DATA: [{ WA: '100|EA' }]
        };
      }
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'STAS') {
        return {
          FIELDS: [{ FIELDNAME: 'STLKN' }],
          DATA: ['00000001', '00000002', '00000003', '00000004', '00000005', '00000006'].map((n) => ({ WA: n }))
        };
      }
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'STPO') {
        return {
          FIELDS: [
            { FIELDNAME: 'STLKN' }, { FIELDNAME: 'POSNR' }, { FIELDNAME: 'POSTP' },
            { FIELDNAME: 'IDNRK' }, { FIELDNAME: 'MENGE' }, { FIELDNAME: 'MEINS' },
            { FIELDNAME: 'POTX1' }, { FIELDNAME: 'DATUV' }
          ],
          DATA: [
            { WA: '00000001|0150|L|COMP150|1|EA|C150|20260101' },
            { WA: '00000006|0250|L|COMP250B|1|EA|C250B|20260101' },
            { WA: '00000002|0160|L|COMP160|1|EA|C160|20260101' },
            { WA: '00000004|0250|L|COMP250A|1|EA|C250A|20260101' },
            { WA: '00000003|0200|L|COMP200|1|EA|C200|20260101' },
            { WA: '00000005|0020|L|COMP020|1|EA|C020|20260101' }
          ]
        };
      }
      return { FIELDS: [], DATA: [] };
    }
  };

  const readRes = await rfcReadBom({
    material: 'SORTMAT01',
    plant: '1010',
    bomUsage: '1',
    alternativeBom: '01',
    client: customClient,
    server: mockServer
  });
  assert.equal(readRes.success, true);
  assert.deepEqual(
    readRes.components.map((c) => `${c.item}:${c.component}`),
    ['0020:COMP020', '0150:COMP150', '0160:COMP160', '0200:COMP200', '0250:COMP250A', '0250:COMP250B']
  );

  const displayRes = await rfcGetBomDisplayData({
    material: 'SORTMAT01',
    plant: '1010',
    bomUsage: '1',
    alternativeBom: '01',
    multiLevel: false,
    client: customClient,
    server: mockServer
  });
  assert.equal(displayRes.success, true);
  assert.deepEqual(
    displayRes.components.map((c) => `${c.item}:${c.rawComponent}`),
    ['0020:COMP020', '0150:COMP150', '0160:COMP160', '0200:COMP200', '0250:COMP250A', '0250:COMP250B']
  );
});

test('rfcChangeBom mock assigns 0260 after 0250, keeps sorted readback, and rejects > 9999', async () => {
  const mocks = getActiveMockBoms();
  const testMat = 'UNORDERED-BOM-TEST';
  const existingIdx = mocks.findIndex((b) => b.material === testMat);
  if (existingIdx >= 0) mocks.splice(existingIdx, 1);

  mocks.push({
    material: testMat,
    plant: '1010',
    bomUsage: '1',
    alternativeBom: '01',
    bomNumber: '00799001',
    baseQty: '1',
    baseUnit: 'EA',
    validFrom: '20260101',
    components: [
      { item: '0150', itemNode: '00000001', component: 'C150', quantity: 1, unit: 'EA', itemCategory: 'L' },
      { item: '0250', itemNode: '00000002', component: 'C250', quantity: 1, unit: 'EA', itemCategory: 'L' },
      { item: '0020', itemNode: '00000003', component: 'C020', quantity: 1, unit: 'EA', itemCategory: 'L' }
    ]
  });

  const changeRes = await rfcChangeBom({
    material: testMat,
    plant: '1010',
    bomUsage: '1',
    alternativeBom: '01',
    items: [{ changeType: 'ADD', component: 'CNEW', quantity: 2, unit: 'EA', itemCategory: 'L' }],
    server: mockServer
  });
  assert.equal(changeRes.success, true);
  assert.deepEqual(
    changeRes.components.map((c) => c.item),
    ['0020', '0150', '0250', '0260']
  );

  // Overflow check (> 9999)
  const highMat = 'MAX-POSNR-BOM-TEST';
  mocks.push({
    material: highMat,
    plant: '1010',
    bomUsage: '1',
    alternativeBom: '01',
    bomNumber: '00799002',
    baseQty: '1',
    baseUnit: 'EA',
    components: [{ item: '9995', itemNode: '00000001', component: 'C9995', quantity: 1, unit: 'EA', itemCategory: 'L' }]
  });
  const overflowRes = await rfcChangeBom({
    material: highMat,
    plant: '1010',
    bomUsage: '1',
    alternativeBom: '01',
    items: [{ changeType: 'ADD', component: 'COVER', quantity: 1, unit: 'EA', itemCategory: 'L' }],
    server: mockServer
  });
  assert.equal(overflowRes.success, false);
  assert.equal(overflowRes.code, 'ITEM_NUMBER_OVERFLOW');
});

test('bomSpreadsheetParser & rfcCreateBom enforce SAP consecutive numbering and > 9999 error', async () => {
  const wb = XLSX.utils.book_new();
  const rows = [
    {
      Material: 'BULKMAT01',
      Plant: '1010',
      Usage: '1',
      Alternative: '01',
      'Valid From': '01.01.2026',
      'Base Quantity': '1',
      'BOM Status': '01',
      'Item No': '0015',
      Component: 'COMP-A',
      Quantity: '1',
      'Storage Location': '0001'
    },
    {
      Material: 'BULKMAT01',
      Plant: '1010',
      Usage: '1',
      Alternative: '01',
      'Valid From': '01.01.2026',
      'Base Quantity': '1',
      'BOM Status': '01',
      'Item No': '',
      Component: 'COMP-B',
      Quantity: '2',
      'Storage Location': '0001'
    }
  ];
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'BOMs');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const parsed = parseBomSpreadsheet(buf);
  assert.equal(parsed.boms.length, 1);
  assert.deepEqual(
    parsed.boms[0].components.map((c) => c.itemNo),
    ['0015', '0025']
  );

  // Overflow in rfcCreateBom
  const createOverflow = await rfcCreateBom({
    material: 'OVERFLOW-CREATE-01',
    plant: '1010',
    bomUsage: '1',
    alternativeBom: '01',
    components: [{ itemNo: '10000', component: 'COMP-X', quantity: '1', unit: 'EA' }],
    server: mockServer
  });
  assert.equal(createOverflow.success, false);
  assert.equal(createOverflow.code, 'ITEM_NUMBER_OVERFLOW');
});

test('readBomVariants fallback sorts variant rows numerically by item then variant', async () => {
  const customClient = {
    async call(fn, params) {
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'TADIR') {
        return { FIELDS: [{ FIELDNAME: 'OBJ_NAME' }], DATA: [] };
      }
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'TRDIR') {
        return { FIELDS: [{ FIELDNAME: 'NAME' }], DATA: [{ WA: 'SAPLFSH' }] };
      }
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'MAST') {
        return { FIELDS: [{ FIELDNAME: 'STLNR' }], DATA: [{ WA: '00005555' }] };
      }
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'STAS') {
        return { FIELDS: [{ FIELDNAME: 'STLKN' }], DATA: [{ WA: '00000001' }, { WA: '00000002' }, { WA: '00000003' }] };
      }
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'STPO') {
        return {
          FIELDS: [{ FIELDNAME: 'STLKN' }, { FIELDNAME: 'POSNR' }],
          DATA: [{ WA: '00000001|0150' }, { WA: '00000002|0020' }, { WA: '00000003|1000' }]
        };
      }
      if (fn === 'RFC_READ_TABLE' && params.QUERY_TABLE === 'FSH_BOM_VD') {
        return {
          FIELDS: [{ FIELDNAME: 'STLKN' }, { FIELDNAME: 'MATNR' }, { FIELDNAME: 'IDNRK' }, { FIELDNAME: 'MENGE' }, { FIELDNAME: 'MEINS' }],
          DATA: [
            { WA: '00000003|V2|COMP3|1|EA' },
            { WA: '00000001|V1|COMP1|1|EA' },
            { WA: '00000002|V2|COMP2|1|EA' },
            { WA: '00000002|V1|COMP2|1|EA' }
          ]
        };
      }
      return { FIELDS: [], DATA: [] };
    }
  };

  const prevMock = process.env.USE_MOCK_SAP;
  process.env.USE_MOCK_SAP = 'false';
  try {
    const res = await readBomVariants({
      server: { ...mockServer, id: 'srv-var-fallback-sort' },
      client: customClient,
      material: 'VARORDERMAT',
      plant: '1010',
      bomUsage: '1',
      alternative: '01'
    });
    assert.deepEqual(
      res.rows.map((r) => `${r.item}:${r.variant}`),
      ['0020:V1', '0020:V2', '0150:V1', '1000:V2']
    );
  } finally {
    process.env.USE_MOCK_SAP = prevMock;
  }
});
