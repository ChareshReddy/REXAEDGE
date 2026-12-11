import assert from 'node:assert';
import { buildCs02BdcData } from '../config/cs02BatchConfig.js';

/**
 * Sandbox finding 2026-12-09: when a detail change follows other changes in the same CS02 session,
 * SAP shows the component read-only on screen 2130 ("Field RC29P-IDNRK. is not an input field").
 * The batch input must not re-enter it then; a detail change alone keeps the recorded rows.
 */
console.log('🧪 CS02: component field on detail screen 2130...\n');

const currentBom = {
  components: [
    { item: '0010', component: 'B1BH0214C', quantity: 100, unit: 'PAA' },
    { item: '0070', component: '11021732', quantity: 0.003, unit: 'KG' }
  ]
};
const base = { material: 'A1BH0214C', plant: '1012', bomUsage: '1', alternativeBom: '45', validFrom: '09.12.2026' };
const detail = { changeType: 'CHANGE', item: '0070', component: '11021732', quantity: '0.003', unit: 'KG', itemText: 'RX ALLTYPES TEST' };

const on2130 = (bdc) => {
  const rows = [];
  let in2130 = false;
  for (const r of bdc) {
    if (r.DYNBEGIN === 'X') in2130 = r.DYNPRO === '2130';
    else if (in2130) rows.push(r);
  }
  return rows;
};

// All types together (the sandbox case): no component on 2130
const combined = buildCs02BdcData({
  ...base,
  header: { baseQty: '102' },
  items: [
    { changeType: 'CHANGE', item: '0010', component: 'B1BH0214C', quantity: '101', unit: 'PAA' },
    { changeType: 'ADD', component: '11021737', quantity: '0.5', unit: 'KG', itemCategory: 'L' },
    detail
  ]
}, currentBom);
const rowsCombined = on2130(combined);
assert.ok(rowsCombined.length > 0, 'Detail screen 2130 is reached');
assert.ok(!rowsCombined.some((r) => r.FNAM === 'RC29P-IDNRK'), 'Component must not be re-entered after other changes');
assert.ok(!rowsCombined.some((r) => r.FNAM === 'BDC_CURSOR' && r.FVAL === 'RC29P-IDNRK'), 'Cursor must not sit on the read-only component');
assert.ok(rowsCombined.some((r) => r.FNAM === 'RC29P-POTX1' && r.FVAL === 'RX ALLTYPES TEST'), 'Item text still written');
console.log('  ✓ After other changes: component not re-entered on 2130, item text still written');

// Detail change alone: exactly as recorded (component re-entered)
const alone = buildCs02BdcData({ ...base, items: [detail] }, currentBom);
assert.ok(on2130(alone).some((r) => r.FNAM === 'RC29P-IDNRK' && r.FVAL === '11021732'), 'Recorded route keeps the component');
console.log('  ✓ Detail change alone: unchanged, matches the TEST_DET_ONE recording');

console.log('\n🎉 ALL CS02 DETAIL SCREEN TESTS PASSED!\n');
