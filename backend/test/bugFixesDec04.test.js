import assert from 'node:assert';
import { rfcReadBom } from '../services/sapRfcClient.js';
import { saveBomVariants, testSaveBomVariants, setMockVariantCapability, resetMockVariantCapability } from '../services/bomVariantService.js';

/**
 * 1. A BOM of another usage must never be read in place of the requested usage.
 * 2. Variant save never guesses a unit.
 * Real-SAP code paths run against a fake client; variant save runs in mock mode.
 */
console.log('🧪 Bug fixes: BOM usage, variant unit...\n');

// Fake SAP: material A1BH0214C in plant RFST has only a usage-3 BOM
function fakeClient() {
  return {
    async call(fn, args) {
      const rows = (list) => ({ FIELDS: args.FIELDS, DATA: list.map((wa) => ({ WA: wa })) });
      if (args.QUERY_TABLE === 'MAST') return rows(['A1BH0214C|RFST|3|00001234|01']);
      return rows([]);
    }
  };
}

const server = { id: 'test-server', ashost: 'sandbox' };

let res = await rfcReadBom({ material: 'A1BH0214C', plant: 'rfst', bomUsage: '1', alternativeBom: '', server, client: fakeClient() });
assert.strictEqual(res.bomExists, false, 'Usage 1 must not fall back to the usage-3 BOM');
assert.strictEqual(res.errorCode, 'BOM_NOT_FOUND');
assert.deepStrictEqual(res.availableUsages, ['3']);
assert.match(res.message, /usage 1 .*usage 3/);
console.log('  ✓ Asking for usage 1 does not read the usage-3 BOM; the message names the usages that exist');

// Variant save: an item without unit is stopped, nothing is guessed
process.env.MOCK_FASHION_VARIANTS = 'true';
setMockVariantCapability({ isFashion: true });
const items = [{ item: '0010', component: 'C3DH0416E', changedRows: [{ variant_matnr: 'A1BH0214C-RED-42', comp_var_matnr: 'C3DH0416E-RED-42', dev_menge: '2' }] }];
const tested = await testSaveBomVariants({ server, material: 'A1BH0214C', plant: '1010', items });
assert.strictEqual(tested.success, false);
assert.match(tested.results[0].message, /unit of this item is missing/);
const saved = await saveBomVariants({ server, material: 'A1BH0214C', plant: '1010', items, user: { id: 'u1' } });
assert.strictEqual(saved.results[0].status, 'FAILED');
assert.match(saved.results[0].message, /unit of this item is missing/);
console.log('  ✓ Variant check and save stop with a clear message when the unit is missing (no "PC" guess)');

// With the item unit, the same save goes through
const withUnit = [{ ...items[0], unit: 'pc' }];
const saved2 = await saveBomVariants({ server, material: 'A1BH0214C', plant: '1010', items: withUnit, user: { id: 'u1' } });
assert.notStrictEqual(saved2.results[0].message, saved.results[0].message);
console.log('  ✓ With the item unit the save is attempted normally');

resetMockVariantCapability();
delete process.env.MOCK_FASHION_VARIANTS;
console.log('\n🎉 ALL BUG FIX TESTS PASSED!\n');
process.exit(0);
