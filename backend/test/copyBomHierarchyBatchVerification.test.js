import assert from 'assert';
import {
  verifyCopiedBomHierarchy,
  batchReadBomHierarchy,
  clearHierarchyCache
} from '../services/sapRfcClient.js';

async function runBatchVerificationTests() {
  console.log('\n============================================================');
  console.log('  RUNNING COPY BOM HIERARCHY BATCH VERIFICATION TESTS       ');
  console.log('============================================================\n');

  clearHierarchyCache();

  // ---------------------------------------------------------------------------
  // TEST 1: RFC call count for a hierarchy of 34 BOMs stays <= 5 (fixed small number)
  // ---------------------------------------------------------------------------
  console.log('1. Testing RFC call count for 34 BOMs stays under fixed small number (<= 5):');

  let callCount = 0;
  const callsMade = [];

  // Construct 34 BOM headers and components
  const mockMastRows = [];
  const mockStpoRows = [];
  const mockMaktRows = [];

  // Root BOM: MAT_ROOT_34
  mockMastRows.push({
    WA: 'MAT_ROOT_34|1012|1|STLNR_0001|01'
  });
  mockMaktRows.push({
    WA: 'MAT_ROOT_34|Root Assembly 34'
  });

  // Level 1 has 3 sub-assemblies; each has more, totaling 34 BOMs
  for (let i = 2; i <= 34; i++) {
    const matName = `MAT_SUB_${String(i).padStart(4, '0')}`;
    const stlnr = `STLNR_${String(i).padStart(4, '0')}`;
    mockMastRows.push({
      WA: `${matName}|1012|1|${stlnr}|01`
    });
    mockMaktRows.push({
      WA: `${matName}|Sub Assembly ${i}`
    });
  }

  // Root items: points to SUB_0002, SUB_0003, SUB_0004
  mockStpoRows.push(
    { WA: 'STLNR_0001|0010|L|MAT_SUB_0002|1|EA|Item text 1|20240101' },
    { WA: 'STLNR_0001|0020|L|MAT_SUB_0003|1|EA|Item text 2|20240101' },
    { WA: 'STLNR_0001|0030|L|MAT_SUB_0004|1|EA|Item text 3|20240101' }
  );

  // Distribute other 30 sub-assemblies hierarchically across 5 levels
  let currentParent = 2;
  for (let i = 5; i <= 34; i++) {
    const parentStlnr = `STLNR_${String(currentParent).padStart(4, '0')}`;
    const childMat = `MAT_SUB_${String(i).padStart(4, '0')}`;
    mockStpoRows.push({
      WA: `${parentStlnr}|0010|L|${childMat}|2|EA|Sub Item|20240101`
    });
    mockStpoRows.push({
      WA: `${parentStlnr}|0020|L|RAW_COMP_LEAF|5|KG|Leaf Part|20240101`
    });
    if (i % 2 === 0) currentParent++;
  }

  // Mock client tracking RFC calls
  const mockClient = {
    call: async (funcName, params) => {
      callCount++;
      callsMade.push({ funcName, table: params?.QUERY_TABLE });

      if (funcName === 'RFC_READ_TABLE') {
        const table = params.QUERY_TABLE;
        if (table === 'MAST') {
          return {
            FIELDS: [
              { FIELDNAME: 'MATNR' },
              { FIELDNAME: 'WERKS' },
              { FIELDNAME: 'STLAN' },
              { FIELDNAME: 'STLNR' },
              { FIELDNAME: 'STLAL' }
            ],
            DATA: mockMastRows
          };
        }
        if (table === 'STPO') {
          return {
            FIELDS: [
              { FIELDNAME: 'STLNR' },
              { FIELDNAME: 'POSNR' },
              { FIELDNAME: 'POSTP' },
              { FIELDNAME: 'IDNRK' },
              { FIELDNAME: 'MENGE' },
              { FIELDNAME: 'MEINS' },
              { FIELDNAME: 'POTX1' },
              { FIELDNAME: 'DATUV' }
            ],
            DATA: mockStpoRows
          };
        }
        if (table === 'MAKT') {
          return {
            FIELDS: [
              { FIELDNAME: 'MATNR' },
              { FIELDNAME: 'MAKTX' }
            ],
            DATA: mockMaktRows
          };
        }
      }
      return { DATA: [] };
    }
  };

  const mockServer = { id: 'MOCK_VERIFY_SERVER', is_mock: true };

  const verifyResult = await verifyCopiedBomHierarchy({
    sourceMaterial: 'MAT_ROOT_34',
    sourcePlant: '1012',
    targetMaterial: 'MAT_ROOT_34',
    targetPlant: '1012',
    targetAlternative: '01',
    server: mockServer,
    client: mockClient
  });

  console.log(`   Calls made for 34 BOMs: ${callCount}`);
  callsMade.forEach((c, idx) => console.log(`     ${idx + 1}. ${c.funcName} (${c.table})`));

  // Assert RFC call count stays under fixed small number (<= 5, here exactly 3 for target and source reuse)
  assert.ok(callCount <= 5, `RFC call count for 34 BOMs must be <= 5, actual: ${callCount}`);
  assert.strictEqual(verifyResult.success, true, 'Verification of 34 BOMs succeeds');
  assert.ok(verifyResult.bomsCreated >= 15, `Multiple BOMs created in hierarchy: ${verifyResult.bomsCreated}`);
  assert.ok(verifyResult.totalComponents > 34, `Total components must exceed 34: ${verifyResult.totalComponents}`);
  assert.ok(verifyResult.totalLevels > 1, `Hierarchy must have multiple levels: ${verifyResult.totalLevels}`);
  console.log(`   ✓ 34-BOM hierarchy verified in exactly ${callCount} RFC calls (bound: <= 5). BOMs: ${verifyResult.bomsCreated}, Comps: ${verifyResult.totalComponents}, Levels: ${verifyResult.totalLevels}`);

  // ---------------------------------------------------------------------------
  // TEST 2: Server-isolated read cache prevents redundant RFC calls
  // ---------------------------------------------------------------------------
  console.log('\n2. Testing server-isolated read cache:');
  const countBefore = callCount;
  const cachedVerify = await verifyCopiedBomHierarchy({
    sourceMaterial: 'MAT_ROOT_34',
    sourcePlant: '1012',
    targetMaterial: 'MAT_ROOT_34',
    targetPlant: '1012',
    targetAlternative: '01',
    server: mockServer,
    client: mockClient
  });
  const countAfter = callCount;
  assert.strictEqual(countAfter, countBefore, 'Subsequent verification within TTL must use cache (0 additional RFC calls)');
  assert.strictEqual(cachedVerify.success, true);
  console.log(`   ✓ Cache hit: 0 additional RFC calls (${countBefore} -> ${countAfter})`);

  // ---------------------------------------------------------------------------
  // TEST 3: Cyclic BOM reference detection FAILS CLEARLY
  // ---------------------------------------------------------------------------
  console.log('\n3. Testing cyclic BOM reference guard fails clearly (never silent):');
  clearHierarchyCache();

  const cyclicClient = {
    call: async (funcName, params) => {
      const table = params?.QUERY_TABLE;
      if (table === 'MAST') {
        return {
          FIELDS: [
            { FIELDNAME: 'MATNR' },
            { FIELDNAME: 'WERKS' },
            { FIELDNAME: 'STLAN' },
            { FIELDNAME: 'STLNR' },
            { FIELDNAME: 'STLAL' }
          ],
          DATA: [
            { WA: 'CYCLIC_A|1012|1|STLNR_CYC_A|01' },
            { WA: 'CYCLIC_B|1012|1|STLNR_CYC_B|01' }
          ]
        };
      }
      if (table === 'STPO') {
        return {
          FIELDS: [
            { FIELDNAME: 'STLNR' },
            { FIELDNAME: 'POSNR' },
            { FIELDNAME: 'POSTP' },
            { FIELDNAME: 'IDNRK' },
            { FIELDNAME: 'MENGE' },
            { FIELDNAME: 'MEINS' },
            { FIELDNAME: 'POTX1' },
            { FIELDNAME: 'DATUV' }
          ],
          DATA: [
            // CYCLIC_A includes CYCLIC_B
            { WA: 'STLNR_CYC_A|0010|L|CYCLIC_B|1|EA||20240101' },
            // CYCLIC_B includes CYCLIC_A (Cycle!)
            { WA: 'STLNR_CYC_B|0010|L|CYCLIC_A|1|EA||20240101' }
          ]
        };
      }
      return { DATA: [] };
    }
  };

  const cyclicResult = await verifyCopiedBomHierarchy({
    sourceMaterial: 'CYCLIC_A',
    sourcePlant: '1012',
    targetMaterial: 'CYCLIC_A',
    targetPlant: '1012',
    targetAlternative: '01',
    server: mockServer,
    client: cyclicClient
  });

  assert.strictEqual(cyclicResult.success, false, 'Cyclic BOM must not report success');
  assert.strictEqual(cyclicResult.status, 'FAILED', 'Status must be FAILED');
  assert.ok(cyclicResult.message.includes('Cyclic BOM reference detected'), `Message must identify cycle: ${cyclicResult.message}`);
  console.log(`   ✓ Cyclic BOM caught and failed clearly: "${cyclicResult.message}"`);

  // ---------------------------------------------------------------------------
  // TEST 4: Maximum depth guard FAILS CLEARLY when depth exceeds limit
  // ---------------------------------------------------------------------------
  console.log('\n4. Testing maximum depth guard fails clearly:');
  clearHierarchyCache();

  // Create chain of 5 levels with maxDepth = 3
  const deepMast = [];
  const deepStpo = [];
  for (let d = 1; d <= 6; d++) {
    deepMast.push({ WA: `DEPTH_MAT_${d}|1012|1|STLNR_DEPTH_${d}|01` });
    if (d < 6) {
      deepStpo.push({ WA: `STLNR_DEPTH_${d}|0010|L|DEPTH_MAT_${d + 1}|1|EA||20240101` });
    }
  }

  const deepClient = {
    call: async (funcName, params) => {
      const table = params?.QUERY_TABLE;
      if (table === 'MAST') return { FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'WERKS' }, { FIELDNAME: 'STLAN' }, { FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }], DATA: deepMast };
      if (table === 'STPO') return { FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'POSNR' }, { FIELDNAME: 'POSTP' }, { FIELDNAME: 'IDNRK' }, { FIELDNAME: 'MENGE' }, { FIELDNAME: 'MEINS' }, { FIELDNAME: 'POTX1' }, { FIELDNAME: 'DATUV' }], DATA: deepStpo };
      return { DATA: [] };
    }
  };

  const deepResult = await verifyCopiedBomHierarchy({
    sourceMaterial: 'DEPTH_MAT_1',
    sourcePlant: '1012',
    targetMaterial: 'DEPTH_MAT_1',
    targetPlant: '1012',
    targetAlternative: '01',
    maxDepth: 3,
    server: mockServer,
    client: deepClient
  });

  assert.strictEqual(deepResult.success, false, 'Exceeded depth must fail');
  assert.strictEqual(deepResult.status, 'FAILED', 'Status must be FAILED');
  assert.ok(deepResult.message.includes('maximum hierarchy depth limit'), `Message must mention depth limit: ${deepResult.message}`);
  console.log(`   ✓ Depth limit caught and failed clearly: "${deepResult.message}"`);

  // ---------------------------------------------------------------------------
  // TEST 5: 20 BOMs / 3 levels / 164 components (root alternative 01) verification
  //         + ensures MAKT is filtered by MATNR (never full-table scan)
  //         + ensures STAS disambiguates shared STLNR across alternatives
  // ---------------------------------------------------------------------------
  console.log('\n5. Testing 20 BOMs / 3 levels / 164 components (Alt 01) verification:');
  clearHierarchyCache();

  // Build 20 BOMs across 3 levels:
  // Level 0 root (1 BOM): 5 sub-assemblies (L1) + 9 leaf components = 14 items
  // Level 1 (5 BOMs): each has 3 sub-assemblies (L2, except last has 2 -> 14 L2 BOMs) + 5 leaves => 5 * 8 - 1 = 39 items (actually let's hit exact 164 total)
  // Easier exact math:
  // Root (1 BOM): 4 sub-BOMs + 6 leaves = 10 items
  // Level 1 (4 BOMs): 3 with 4 L2 sub-BOMs + 1 with 3 L2 sub-BOMs (= 15 L2 BOMs) + 5 leaves each => 15 + 20 = 35 items
  // Level 2 (15 BOMs): 14 with 8 leaves + 1 with 7 leaves = 119 items
  // Total BOMs: 1 + 4 + 15 = 20 BOMs. Total components: 10 + 35 + 119 = 164 components!
  const buildPlantDataset = (plantCode) => {
    const mast = [];
    const stpo = [];
    const stas = [];
    const makt = [];
    const stlnrPrefix = plantCode === '1012' ? 'SRC' : 'TGT';

    // Root
    mast.push({ WA: `ROOT_20|${plantCode}|1|${stlnrPrefix}_0001|01` });
    makt.push({ WA: `ROOT_20|Root 20 BOMs` });
    let pos = 10;
    for (let l1 = 1; l1 <= 4; l1++) {
      stpo.push({ WA: `${stlnrPrefix}_0001|${String(pos).padStart(4, '0')}|L|SUB_L1_${l1}|1|EA|Sub L1|20240101|N00${l1}` });
      stas.push({ WA: `${stlnrPrefix}_0001|01|N00${l1}` });
      pos += 10;
    }
    for (let k = 1; k <= 6; k++) {
      stpo.push({ WA: `${stlnrPrefix}_0001|${String(pos).padStart(4, '0')}|L|LEAF_R_${k}|2|EA|Leaf|20240101|NR${k}` });
      stas.push({ WA: `${stlnrPrefix}_0001|01|NR${k}` });
      pos += 10;
    }

    // Level 1 (4 BOMs -> 15 L2 sub-BOMs)
    let l2Global = 0;
    for (let l1 = 1; l1 <= 4; l1++) {
      const l1Stlnr = `${stlnrPrefix}_L1_${l1}`;
      mast.push({ WA: `SUB_L1_${l1}|${plantCode}|1|${l1Stlnr}|01` });
      // Add an Alt 02 sharing the same STLNR in target plant with an extra STPO item filtered by STAS
      if (plantCode === '1001' && l1 === 1) {
        mast.push({ WA: `SUB_L1_${l1}|${plantCode}|1|${l1Stlnr}|02` });
        stpo.push({ WA: `${l1Stlnr}|0990|L|ALT02_ONLY_LEAF|1|EA|Alt 2 item|20240101|N999` });
        stas.push({ WA: `${l1Stlnr}|02|N999` });
      }
      const subCount = l1 < 4 ? 4 : 3;
      let p1 = 10;
      for (let s = 1; s <= subCount; s++) {
        l2Global++;
        const kn = `K1_${l1}_${s}`;
        stpo.push({ WA: `${l1Stlnr}|${String(p1).padStart(4, '0')}|L|SUB_L2_${l2Global}|1|EA|Sub L2|20240101|${kn}` });
        stas.push({ WA: `${l1Stlnr}|01|${kn}` });
        p1 += 10;
      }
      for (let lf = 1; lf <= 5; lf++) {
        const kn = `KL1_${l1}_${lf}`;
        stpo.push({ WA: `${l1Stlnr}|${String(p1).padStart(4, '0')}|L|LEAF_L1_${l1}_${lf}|1|PC|Leaf L1|20240101|${kn}` });
        stas.push({ WA: `${l1Stlnr}|01|${kn}` });
        p1 += 10;
      }
    }

    // Level 2 (15 BOMs -> 119 leaf components)
    for (let l2 = 1; l2 <= 15; l2++) {
      const l2Stlnr = `${stlnrPrefix}_L2_${l2}`;
      mast.push({ WA: `SUB_L2_${l2}|${plantCode}|1|${l2Stlnr}|01` });
      const leafCount = l2 < 15 ? 8 : 7;
      let p2 = 10;
      for (let lf = 1; lf <= leafCount; lf++) {
        const kn = `KL2_${l2}_${lf}`;
        stpo.push({ WA: `${l2Stlnr}|${String(p2).padStart(4, '0')}|L|LEAF_L2_${l2}_${lf}|-0.405|KG|Leaf L2|20240101|${kn}` });
        stas.push({ WA: `${l2Stlnr}|01|${kn}` });
        p2 += 10;
      }
    }

    return { mast, stpo, stas, makt };
  };

  const srcDataset = buildPlantDataset('1012');
  const tgtDataset = buildPlantDataset('1001');
  let sawFullMaktScan = false;

  const client20 = {
    call: async (funcName, params) => {
      if (funcName !== 'RFC_READ_TABLE') return { DATA: [] };
      const table = params.QUERY_TABLE;
      const optSql = (params.OPTIONS || []).map((o) => o.TEXT).join(' ');
      if (table === 'MAKT') {
        if (!optSql.includes('MATNR')) {
          sawFullMaktScan = true;
          throw new Error('Full-table MAKT scan is forbidden!');
        }
        const ds = [...srcDataset.makt, ...tgtDataset.makt];
        return { FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'MAKTX' }], DATA: ds };
      }
      const isSrc = optSql.includes("'1012'") || optSql.includes('SRC_');
      const ds = isSrc ? srcDataset : tgtDataset;
      if (table === 'MAST') {
        return {
          FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'WERKS' }, { FIELDNAME: 'STLAN' }, { FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }],
          DATA: ds.mast
        };
      }
      if (table === 'STAS') {
        const matches = ds.stas.filter((r) => optSql.includes(r.WA.split('|')[0]));
        return {
          FIELDS: [{ FIELDNAME: 'STLNR' }, { FIELDNAME: 'STLAL' }, { FIELDNAME: 'STLKN' }],
          DATA: matches
        };
      }
      if (table === 'STPO') {
        const hasStlkn = (params.FIELDS || []).some((f) => f.FIELDNAME === 'STLKN');
        const matches = ds.stpo.filter((r) => optSql.includes(r.WA.split('|')[0]));
        return {
          FIELDS: [
            { FIELDNAME: 'STLNR' }, { FIELDNAME: 'POSNR' }, { FIELDNAME: 'POSTP' },
            { FIELDNAME: 'IDNRK' }, { FIELDNAME: 'MENGE' }, { FIELDNAME: 'MEINS' },
            { FIELDNAME: 'POTX1' }, { FIELDNAME: 'DATUV' },
            ...(hasStlkn ? [{ FIELDNAME: 'STLKN' }] : [])
          ],
          DATA: matches
        };
      }
      return { DATA: [] };
    }
  };

  const verify20 = await verifyCopiedBomHierarchy({
    sourceMaterial: 'ROOT_20',
    sourcePlant: '1012',
    sourceAlternative: '01',
    targetMaterial: 'ROOT_20',
    targetPlant: '1001',
    targetAlternative: '01',
    server: mockServer,
    client: client20
  });

  assert.strictEqual(sawFullMaktScan, false, 'Must never scan full MAKT table');
  assert.strictEqual(verify20.success, true, `20-BOM 3-level verification must succeed: ${verify20.message}`);
  assert.strictEqual(verify20.status, 'SUCCESS');
  assert.strictEqual(verify20.bomsCreated, 20, 'Must verify all 20 BOMs');
  assert.strictEqual(verify20.totalLevels, 3, 'Must verify 3 levels');
  assert.strictEqual(verify20.totalComponents, 164, 'Must verify all 164 components');
  assert.strictEqual(verify20.rootAlternative, '01');
  console.log('   ✓ Verified 20 BOMs / 3 levels / 164 components (root Alt 01) without full-table MAKT scan.');

  console.log('\n============================================================');
  console.log('  ALL BATCH VERIFICATION TESTS PASSED SUCCESSFULLY!         ');
  console.log('============================================================\n');
}

runBatchVerificationTests().catch((err) => {
  console.error('Test failed with error:', err);
  process.exit(1);
});
