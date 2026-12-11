import assert from 'node:assert';
import { rfcPreflightCreateBoms, clearMaterialUnitsCache } from '../services/bomCreateEngine.js';

/**
 * Create BOM validation must stop a BOM whose header or component is not maintained in the plant
 * (SAP rejects it at create time otherwise), like Copy BOM already does.
 * Runs the real-SAP validation path against a fake SAP client: no SAP connection.
 */
console.log('🧪 Create BOM validation: header and components must be maintained in the plant...\n');

// Fake SAP: what exists in MARA (client-wide) and in MARC (per plant)
const MARA = { A1PSB001C: 'PAA', COMPOK: 'PC', COMPNOPLANT: 'PC', COMPMARCERR: 'PC' };
const MARC = new Set(['RFST|A1PSB001C', 'RFST|COMPOK']);

function fakeClient() {
  const calls = [];
  return {
    calls,
    async call(fn, args) {
      calls.push(args);
      const where = (args.OPTIONS || []).map((o) => o.TEXT).join(' ');
      const rows = (list) => ({ FIELDS: args.FIELDS, DATA: list.map((wa) => ({ WA: wa })) });
      switch (args.QUERY_TABLE) {
        case 'MARA':
          return rows(Object.entries(MARA).filter(([m]) => where.includes(`'${m}'`)).map(([m, u]) => `${m}|${u}`));
        case 'MARC': {
          const werks = /WERKS = '([^']*)'/.exec(where)?.[1];
          const matnr = /MATNR = '([^']*)'/.exec(where)?.[1];
          if (matnr === 'COMPMARCERR') throw new Error('RFC communication failure');
          return rows(MARC.has(`${werks}|${matnr}`) ? [`${matnr}|${werks}`] : []);
        }
        case 'T415S':
          return rows(['01']);
        default:
          return rows([]);
      }
    }
  };
}

async function validate(components, plant = 'RFST') {
  clearMaterialUnitsCache();
  const client = fakeClient();
  const res = await rfcPreflightCreateBoms({
    server: { id: 'test-server', ashost: 'sandbox' },
    client,
    boms: [{ material: 'A1PSB001C', plant, bomUsage: '1', alternativeBom: '', bomStatus: '01', components }]
  });
  return { bom: res.boms[0], client };
}

const comp = (component) => ({ component, quantity: '1', itemCategory: 'L' });

// 1. All maintained in the plant -> Ready
let { bom } = await validate([comp('COMPOK')]);
assert.strictEqual(bom.status, 'Ready', `expected Ready, got ${bom.status}: ${bom.reason}`);
console.log('  ✓ Header and components maintained in plant RFST: Ready');

// 2. Component exists in SAP but not in the plant -> Invalid at validation (Create stays blocked)
({ bom } = await validate([comp('COMPOK'), comp('COMPNOPLANT')]));
assert.strictEqual(bom.status, 'Invalid');
assert.ok(bom.errors.some((e) => e.includes('COMPNOPLANT') && e.includes('not maintained in plant RFST')), bom.errors.join(' | '));
// The screens treat "extended to plant"/"MARC" text as an info note, so the error must not use it
assert.ok(bom.errors.every((e) => !/not extended to plant|marc\b/i.test(e)), 'Error must not look like an info note');
console.log('  ✓ Component not maintained in the plant: blocked at validation with a clear error');

// 3. Plant typed in small letters still finds the plant data
({ bom } = await validate([comp('COMPOK')], 'rfst'));
assert.strictEqual(bom.status, 'Ready', `lowercase plant should work: ${bom.reason}`);
assert.strictEqual(bom.plant, 'RFST');
console.log('  ✓ Plant typed as "rfst" is checked as RFST');

// 4. The plant lookup itself fails -> warning only, never a false block
({ bom } = await validate([comp('COMPOK'), comp('COMPMARCERR')]));
assert.strictEqual(bom.status, 'Ready', `lookup failure must not block: ${bom.reason}`);
assert.ok(bom.warnings.some((w) => String(w.text || w).includes('Could not check') && String(w.text || w).includes('COMPMARCERR')));
console.log('  ✓ If SAP cannot be asked, validation warns instead of blocking');

// 5. Header not maintained in the plant -> Invalid
({ bom } = await validate([comp('COMPOK')], '1010'));
assert.strictEqual(bom.status, 'Invalid');
assert.ok(bom.errors.some((e) => e.includes('Header material "A1PSB001C" is not maintained in plant 1010')), bom.errors.join(' | '));
console.log('  ✓ Header material not maintained in the plant: blocked at validation');

console.log('\n🎉 ALL CREATE BOM PLANT CHECK TESTS PASSED!\n');
