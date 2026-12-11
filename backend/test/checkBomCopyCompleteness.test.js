import test from 'node:test';
import assert from 'node:assert/strict';
import { compareBoms } from '../scripts/checkBomCopyCompleteness.js';

test('checkBomCopyCompleteness comparison logic (pure mock, no SAP)', async (t) => {
  await t.test('1. Completely identical source and target returns all OK and 0 missing tables', () => {
    const sourceData = {
      MAST: [{ MATNR: 'MAT-A', WERKS: '1012', STLAN: '1', STLAL: '01', STLNR: '111' }],
      STKO: [{ STLNR: '111', STLAL: '01', BMENG: '100', BMEIN: 'PAA', STLST: '01', DATUV: '20261121' }],
      STAS: [{ STLNR: '111', STLAL: '01', STLKN: '0001', STPOZ: '0001' }],
      STPO: [{
        STLNR: '111', STLKN: '0001', STPOZ: '0001', POSNR: '0010', IDNRK: 'RAW-01',
        POSTP: 'L', MENGE: '100.000', MEINS: 'KG', LGORT: '1000', POTX1: 'Text 1'
      }],
      FSH_BOM_VD: [{ STLNR: '111', STLKN: '0001', MATNR: 'MAT-A-BL01', IDNRK: 'RAW-01', MENGE: '100.000', MEINS: 'KG' }]
    };

    const targetData = {
      MAST: [{ MATNR: 'MAT-A', WERKS: '1012', STLAN: '1', STLAL: '02', STLNR: '222' }], // different STLNR
      STKO: [{ STLNR: '222', STLAL: '02', BMENG: '100', BMEIN: 'PAA', STLST: '01', DATUV: '20261123' }],
      STAS: [{ STLNR: '222', STLAL: '02', STLKN: '9999', STPOZ: '8888' }], // different internal keys
      STPO: [{
        STLNR: '222', STLKN: '9999', STPOZ: '8888', POSNR: '0010', IDNRK: 'RAW-01',
        POSTP: 'L', MENGE: '100', MEINS: 'KG', LGORT: '1000', POTX1: 'Text 1' // '100' vs '100.000'
      }],
      FSH_BOM_VD: [{ STLNR: '222', STLKN: '9999', MATNR: 'MAT-A-BL01', IDNRK: 'RAW-01', MENGE: '100.000', MEINS: 'KG' }]
    };

    const report = compareBoms(sourceData, targetData);
    assert.equal(report.summary.totalItems, 1);
    assert.equal(report.summary.fullyCopiedItems, 1);
    assert.equal(report.summary.itemsWithDiffs, 0);
    assert.equal(report.summary.missingTables.length, 0);
    assert.equal(report.itemDifferences[0].status, 'OK');
  });

  await t.test('2. Missing item in target is flagged MISSING IN TARGET', () => {
    const sourceData = {
      STPO: [
        { POSNR: '0010', IDNRK: 'RAW-01', MENGE: '10' },
        { POSNR: '0020', IDNRK: 'RAW-02', MENGE: '20' }
      ]
    };
    const targetData = {
      STPO: [
        { POSNR: '0010', IDNRK: 'RAW-01', MENGE: '10' }
      ]
    };

    const report = compareBoms(sourceData, targetData);
    assert.equal(report.summary.totalItems, 2);
    assert.equal(report.summary.fullyCopiedItems, 1);
    assert.equal(report.summary.itemsWithDiffs, 1);
    const diffItem = report.itemDifferences.find(i => i.item === '0020');
    assert.ok(diffItem);
    assert.equal(diffItem.status, 'MISSING IN TARGET');
  });

  await t.test('3. Different business values (storage location, quantity) flagged DIFFERENT VALUE', () => {
    const sourceData = {
      STPO: [
        { POSNR: '0010', IDNRK: 'RAW-01', MENGE: '10', LGORT: '0001' }
      ]
    };
    const targetData = {
      STPO: [
        { POSNR: '0010', IDNRK: 'RAW-01', MENGE: '15', LGORT: '0002' }
      ]
    };

    const report = compareBoms(sourceData, targetData);
    assert.equal(report.summary.fullyCopiedItems, 0);
    assert.equal(report.summary.itemsWithDiffs, 1);
    const diff = report.itemDifferences[0];
    assert.equal(diff.status, 'DIFFERENT VALUE');
    assert.equal(diff.diffs.length, 2);
    assert.ok(diff.diffs.some(d => d.field === 'MENGE' && d.status === 'DIFFERENT VALUE'));
    assert.ok(diff.diffs.some(d => d.field === 'LGORT' && d.status === 'DIFFERENT VALUE'));
  });

  await t.test('4. Fashion deviation quantities missing in target flagged MISSING IN TARGET and listed in missingTables', () => {
    const sourceData = {
      STPO: [{ POSNR: '0010', IDNRK: 'RAW-01', STLKN: '0001', MENGE: '10' }],
      FSH_BOM_VD: [
        { STLKN: '0001', MATNR: 'MAT-A-BL01', IDNRK: 'RAW-01', MENGE: '10' },
        { STLKN: '0001', MATNR: 'MAT-A-BL02', IDNRK: 'RAW-01', MENGE: '15' }
      ]
    };
    const targetData = {
      STPO: [{ POSNR: '0010', IDNRK: 'RAW-01', STLKN: '0002', MENGE: '10' }],
      FSH_BOM_VD: [] // target is missing FSH_BOM_VD entirely
    };

    const report = compareBoms(sourceData, targetData);
    assert.equal(report.summary.fullyCopiedItems, 0);
    assert.equal(report.summary.itemsWithDiffs, 1);
    assert.ok(report.summary.missingTables.includes('FSH_BOM_VD'));
    const itemDiff = report.itemDifferences[0];
    assert.ok(itemDiff.diffs.some(d => d.field.includes('FSH_BOM_VD') && d.status === 'MISSING IN TARGET'));
  });

  await t.test('5. Items equal in STPO but FSH_BOM_VD rows missing or different per item', () => {
    const sourceData = {
      STPO: [
        { POSNR: '0010', IDNRK: 'COMP-A', STLKN: '0100', MENGE: '100' },
        { POSNR: '0020', IDNRK: 'COMP-B', STLKN: '0200', MENGE: '200' }
      ],
      FSH_BOM_VD: [
        { STLKN: '0100', MATNR: 'MAT-VAR-1', IDNRK: 'COMP-A', MENGE: '10', MEINS: 'KG' },
        { STLKN: '0100', MATNR: 'MAT-VAR-2', IDNRK: 'COMP-A', MENGE: '20', MEINS: 'KG' },
        { STLKN: '0200', MATNR: 'MAT-VAR-1', IDNRK: 'COMP-B', MENGE: '30', MEINS: 'M' }
      ]
    };

    const targetData = {
      STPO: [
        { POSNR: '0010', IDNRK: 'COMP-A', STLKN: '9100', MENGE: '100' }, // equal STPO
        { POSNR: '0020', IDNRK: 'COMP-B', STLKN: '9200', MENGE: '200' }  // equal STPO
      ],
      FSH_BOM_VD: [
        // Item 0010 only gets 1 row and with different quantity, 1 row missing
        { STLKN: '9100', MATNR: 'MAT-VAR-1', IDNRK: 'COMP-A', MENGE: '99', MEINS: 'KG' }
        // Item 0020 gets 0 rows
      ]
    };

    const report = compareBoms(sourceData, targetData);
    assert.equal(report.summary.totalItems, 2);
    assert.equal(report.summary.fullyCopiedItems, 0);
    assert.equal(report.summary.itemsWithDiffs, 2);
    assert.ok(report.summary.missingTables.includes('FSH_BOM_VD'));

    // Check item 0010
    const itm10 = report.itemDifferences.find(i => i.item === '0010');
    assert.ok(itm10);
    const vdDiff10 = itm10.diffs.find(d => d.field === 'FSH_BOM_VD');
    assert.ok(vdDiff10);
    assert.equal(vdDiff10.details.sourceRows, 2);
    assert.equal(vdDiff10.details.targetRows, 1);
    assert.equal(vdDiff10.details.missingRows, 1);
    assert.equal(vdDiff10.details.differentQtyOrUnit, 1);

    // Check item 0020
    const itm20 = report.itemDifferences.find(i => i.item === '0020');
    assert.ok(itm20);
    const vdDiff20 = itm20.diffs.find(d => d.field === 'FSH_BOM_VD');
    assert.ok(vdDiff20);
    assert.equal(vdDiff20.details.sourceRows, 1);
    assert.equal(vdDiff20.details.targetRows, 0);
    assert.equal(vdDiff20.details.missingRows, 1);
    assert.equal(vdDiff20.status, 'MISSING IN TARGET');
  });

  await t.test('6. Two alternatives sharing one STLNR plus orphan rows: only active items counted, orphans reported separately', () => {
    const rawSharedVd = [
      // Active row for source alternative (STLKN 0289)
      { STLNR: '00783595', STLKN: '0289', STPOZ: '0001', MATNR: 'VAR-1', IDNRK: 'COMP-A', MENGE: '10', MEINS: 'KG' },
      // Active row for target alternative (STLKN 0465)
      { STLNR: '00783595', STLKN: '0465', STPOZ: '0002', MATNR: 'VAR-1', IDNRK: 'COMP-A', MENGE: '10', MEINS: 'KG' },
      // Orphan rows (legacy STLKN 0001 not linked to any active STAS/STPO item)
      { STLNR: '00783595', STLKN: '0001', STPOZ: '0001', MATNR: 'VAR-1', IDNRK: 'COMP-A', MENGE: '10', MEINS: 'KG' },
      { STLNR: '00783595', STLKN: '0001', STPOZ: '0002', MATNR: 'VAR-2', IDNRK: 'COMP-A', MENGE: '20', MEINS: 'KG' }
    ];

    const sourceData = {
      STAS: [{ STLNR: '00783595', STLAL: '01', STLKN: '0289' }],
      STPO: [{ POSNR: '0010', IDNRK: 'COMP-A', STLKN: '0289', MENGE: '10' }],
      FSH_BOM_VD: rawSharedVd
    };

    const targetData = {
      STAS: [{ STLNR: '00783595', STLAL: '38', STLKN: '0465' }],
      STPO: [{ POSNR: '0010', IDNRK: 'COMP-A', STLKN: '0465', MENGE: '10' }],
      FSH_BOM_VD: rawSharedVd
    };

    const report = compareBoms(sourceData, targetData);

    // Only active items counted: 1 source row vs 1 target row
    assert.equal(report.tables.FSH_BOM_VD.sourceCount, 1);
    assert.equal(report.tables.FSH_BOM_VD.targetCount, 1);
    assert.equal(report.tables.FSH_BOM_VD.status, 'OK');

    // Orphan rows tracked for information, not in totals
    assert.equal(report.summary.orphanVdRows, 2);
    assert.equal(report.summary.totalItems, 1);
    assert.equal(report.summary.fullyCopiedItems, 1);
    assert.equal(report.summary.itemsWithDiffs, 0);
    assert.equal(report.summary.missingTables.length, 0);
  });
});


