process.env.NODE_ENV = 'test';
process.env.USE_MOCK_SAP = 'true';
process.env.USE_MOCK_SUPABASE = 'true';
process.env.SKIP_GATEWAY_AUTH = 'false';
if (!process.env.ENCRYPTION_KEY) {
  process.env.ENCRYPTION_KEY = '01234567890123456789012345678901';
}

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { planChangeBomSteps, resolveNewlyAddedItemFromBom } from '../../shared/bomChangePlanner.js';
import { checkChangeBomGuards } from '../config/cs02BatchConfig.js';
import { executePlannedBomChanges } from '../services/changeBomRunner.js';
import { inMemorySupabase } from '../services/supabaseClient.js';
import { bomLockService } from '../services/bomLockService.js';
import { rfcCreateBom, rfcReadBom } from '../services/sapRfcClient.js';
import { auditLogger } from '../services/auditLog.js';

const { default: app } = await import('../server.js');

const baseline = [
  { item: '0010', itemNode: '00000001', component: 'COMP-A', quantity: 10, unit: 'EA', storageLocation: '0001', itemText: 'A' },
  { item: '0020', itemNode: '00000002', component: 'COMP-B', quantity: 20, unit: 'KG', storageLocation: '0001', itemText: 'B' },
  { item: '0030', itemNode: '00000003', component: 'COMP-C', quantity: 30, unit: 'EA', storageLocation: '0001', itemText: 'C' },
  { item: '0040', itemNode: '00000004', component: 'COMP-D', quantity: 40, unit: 'EA', storageLocation: '0001', itemText: 'D' },
  { item: '0050', itemNode: '00000005', component: 'COMP-E', quantity: 50, unit: 'EA', storageLocation: '0001', itemText: 'E' },
  { item: '0060', itemNode: '00000006', component: 'COMP-F', quantity: 60, unit: 'EA', storageLocation: '0001', itemText: 'F' }
];

function assertEveryStepPassesGuard(plan, startingBaseline) {
  let simulatedBaseline = [...startingBaseline];
  let nextPos = 70;
  for (const step of plan.steps) {
    if (step.deferredTarget) {
      // Simulate SAP having created the item in the earlier ADD step
      const fakeExisting = {
        item: String(nextPos).padStart(4, '0'),
        itemNode: String(nextPos).padStart(8, '0'),
        component: step.deferredTarget.component,
        quantity: 1,
        unit: 'EA',
        storageLocation: '',
        itemText: ''
      };
      simulatedBaseline.push(fakeExisting);
      const edit = step.deferredTarget.edit;
      const concrete = [{
        changeType: 'CHANGE',
        item: fakeExisting.item,
        itemNode: fakeExisting.itemNode,
        component: fakeExisting.component,
        quantity: edit.quantity ?? fakeExisting.quantity,
        unit: edit.unit || fakeExisting.unit,
        storageLocation: edit.storageLocation,
        itemText: edit.itemText
      }];
      const g = checkChangeBomGuards(concrete, simulatedBaseline);
      assert.equal(g.allowed, true, `Deferred step ${step.stepNumber} must pass CS02 guard: ${g.message}`);
      nextPos += 10;
    } else {
      const g = checkChangeBomGuards(step.items, simulatedBaseline);
      assert.equal(g.allowed, true, `Step ${step.stepNumber} must pass CS02 guard: ${g.message}`);
      for (const a of (step.adds || [])) {
        simulatedBaseline.push({
          item: String(nextPos).padStart(4, '0'),
          itemNode: String(nextPos).padStart(8, '0'),
          component: a.component,
          quantity: a.quantity,
          unit: a.unit,
          storageLocation: '',
          itemText: ''
        });
        nextPos += 10;
      }
    }
  }
}

test('Planner unit tests: 1 of each, 3 adds, 2 detail edits, detail on new item, 2 deletes, mixed, no changes', () => {
  // 1. No changes
  const emptyPlan = planChangeBomSteps({ header: {}, items: [], baselineComponents: baseline });
  assert.equal(emptyPlan.hasChanges, false);
  assert.equal(emptyPlan.stepCount, 0);
  assert.deepEqual(emptyPlan.steps, []);

  // 2. 1 of each (header + 1 qty + 1 delete + 1 plain add + 1 existing detail edit) -> 1 step
  const oneEach = planChangeBomSteps({
    header: { baseQty: '120' },
    items: [
      { changeType: 'CHANGE', item: '0010', itemNode: '00000001', component: 'COMP-A', quantity: 15, unit: 'EA', storageLocation: '0001', itemText: 'A' },
      { changeType: 'DELETE', item: '0020', itemNode: '00000002', component: 'COMP-B' },
      { changeType: 'ADD', component: 'NEW-1', quantity: 5, unit: 'EA', itemCategory: 'L' },
      { changeType: 'CHANGE', item: '0030', itemNode: '00000003', component: 'COMP-C', quantity: 30, unit: 'EA', storageLocation: '0002', itemText: 'C' }
    ],
    baselineComponents: baseline
  });
  assert.equal(oneEach.hasChanges, true);
  assert.equal(oneEach.stepCount, 1);
  assert.equal(oneEach.steps[0].adds.length, 1);
  assert.ok(oneEach.steps[0].detailChange, 'Step 1 should carry the 1 existing detail edit');
  assert.equal(oneEach.steps[0].items[oneEach.steps[0].items.length - 1].item, '0030', 'Detail edit must be last item before save');
  assertEveryStepPassesGuard(oneEach, baseline);

  // 3. 3 adds -> 2 steps (2 adds + 1 add)
  const threeAdds = planChangeBomSteps({
    items: [
      { changeType: 'ADD', component: 'ADD-1', quantity: 1, unit: 'EA' },
      { changeType: 'ADD', component: 'ADD-2', quantity: 2, unit: 'EA' },
      { changeType: 'ADD', component: 'ADD-3', quantity: 3, unit: 'EA' }
    ],
    baselineComponents: baseline
  });
  assert.equal(threeAdds.stepCount, 2);
  assert.equal(threeAdds.steps[0].adds.length, 2);
  assert.equal(threeAdds.steps[1].adds.length, 1);
  assertEveryStepPassesGuard(threeAdds, baseline);

  // 4. 2 detail edits on existing items -> 2 steps (1 detail edit per step)
  const twoDetails = planChangeBomSteps({
    items: [
      { changeType: 'CHANGE', item: '0010', itemNode: '00000001', component: 'COMP-A', quantity: 10, unit: 'PC' },
      { changeType: 'CHANGE', item: '0020', itemNode: '00000002', component: 'COMP-B', quantity: 20, unit: 'KG', itemText: 'Changed B text' }
    ],
    baselineComponents: baseline
  });
  assert.equal(twoDetails.stepCount, 2);
  assert.ok(twoDetails.steps[0].detailChange);
  assert.ok(twoDetails.steps[1].detailChange);
  assert.equal(twoDetails.steps[1].adds.length, 0);
  assertEveryStepPassesGuard(twoDetails, baseline);

  // 5. Detail edit on a new item -> 2 steps (add first, then detail edit after resolving real item number)
  const detailOnNew = planChangeBomSteps({
    items: [
      { changeType: 'ADD', component: 'ADD-DETAIL-1', quantity: 7, unit: 'EA', storageLocation: '0009', itemText: 'New note' }
    ],
    baselineComponents: baseline
  });
  assert.equal(detailOnNew.stepCount, 2);
  assert.equal(detailOnNew.steps[0].adds.length, 1);
  assert.equal(detailOnNew.steps[0].deferredTarget, null);
  assert.equal(detailOnNew.steps[0].items[0].storageLocation, undefined, 'Detail fields must NOT be sent in ADD step');
  assert.equal(detailOnNew.steps[0].items[0].itemText, undefined);
  assert.ok(detailOnNew.steps[1].deferredTarget);
  assert.equal(detailOnNew.steps[1].deferredTarget.edit.storageLocation, '0009');
  assert.equal(detailOnNew.steps[1].deferredTarget.edit.itemText, 'New note');
  assertEveryStepPassesGuard(detailOnNew, baseline);

  // Also test explicit ADD + follow-up CHANGE on same new item
  const addPlusFollowUpChange = planChangeBomSteps({
    items: [
      { changeType: 'ADD', item: '0070', component: 'ADD-FOLLOW', quantity: 4, unit: 'EA' },
      { changeType: 'CHANGE', item: '0070', component: 'ADD-FOLLOW', quantity: 9, unit: 'KG', itemText: 'Follow up' }
    ],
    baselineComponents: baseline
  });
  assert.equal(addPlusFollowUpChange.stepCount, 2);
  assert.equal(addPlusFollowUpChange.steps[0].items.length, 1);
  assert.ok(addPlusFollowUpChange.steps[1].deferredTarget);
  assert.equal(addPlusFollowUpChange.steps[1].deferredTarget.edit.quantity, 9);
  assert.equal(addPlusFollowUpChange.steps[1].deferredTarget.edit.unit, 'KG');

  // 6. 2 deletes -> 1 step
  const twoDeletes = planChangeBomSteps({
    items: [
      { changeType: 'DELETE', item: '0010', itemNode: '00000001', component: 'COMP-A' },
      { changeType: 'DELETE', item: '0020', itemNode: '00000002', component: 'COMP-B' }
    ],
    baselineComponents: baseline
  });
  assert.equal(twoDeletes.stepCount, 1);
  assert.equal(twoDeletes.steps[0].deletions.length, 2);
  assertEveryStepPassesGuard(twoDeletes, baseline);

  // 7. Mixed example: 4 modified (3 qty + 1 unit on existing), 1 added with text, 2 deleted -> 2 steps
  const mixedPlan = planChangeBomSteps({
    items: [
      { changeType: 'CHANGE', item: '0010', itemNode: '00000001', component: 'COMP-A', quantity: 11, unit: 'EA', storageLocation: '0001', itemText: 'A' },
      { changeType: 'CHANGE', item: '0020', itemNode: '00000002', component: 'COMP-B', quantity: 22, unit: 'KG', storageLocation: '0001', itemText: 'B' },
      { changeType: 'CHANGE', item: '0030', itemNode: '00000003', component: 'COMP-C', quantity: 33, unit: 'EA', storageLocation: '0001', itemText: 'C' },
      { changeType: 'CHANGE', item: '0040', itemNode: '00000004', component: 'COMP-D', quantity: 40, unit: 'PC', storageLocation: '0001', itemText: 'D' },
      { changeType: 'DELETE', item: '0050', itemNode: '00000005', component: 'COMP-E' },
      { changeType: 'DELETE', item: '0060', itemNode: '00000006', component: 'COMP-F' },
      { changeType: 'ADD', component: 'NEW-MIX', quantity: 5, unit: 'EA', itemText: 'Text on new item' }
    ],
    baselineComponents: baseline
  });
  assert.equal(mixedPlan.stepCount, 2);
  assert.equal(mixedPlan.steps[0].quantityChanges.length, 3);
  assert.equal(mixedPlan.steps[0].deletions.length, 2);
  assert.equal(mixedPlan.steps[0].adds.length, 1);
  assert.equal(mixedPlan.steps[0].detailChange.item, '0040');
  assert.equal(mixedPlan.steps[0].items[mixedPlan.steps[0].items.length - 1].item, '0040', 'Existing detail change must be last in Step 1');
  assert.ok(mixedPlan.steps[1].deferredTarget);
  assert.equal(mixedPlan.steps[1].deferredTarget.edit.itemText, 'Text on new item');
  assertEveryStepPassesGuard(mixedPlan, baseline);
});

test('Runner resolves SAP-assigned item number from re-read, stops at step 2 failure, clears cache, re-reads, and holds/releases lock', async () => {
  // Verify resolveNewlyAddedItemFromBom uses SAP's returned POSNR (0090), never guessing
  const resolved = resolveNewlyAddedItemFromBom({
    addSpec: { component: 'NEW-X', quantity: 5, unit: 'EA' },
    beforeComponents: baseline,
    afterComponents: [
      ...baseline,
      { item: '0090', itemNode: '00000099', component: 'NEW-X', quantity: 5, unit: 'EA' }
    ],
    consumedKeys: new Set()
  });
  assert.equal(resolved.item, '0090');
  assert.equal(resolved.itemNode, '00000099');

  // Inject custom changeBomFn that saves step 1, fails at step 2, and assert step 3 NEVER runs
  let callCount = 0;
  let cacheCleared = false;
  let finalRereadCount = 0;
  let sapState = [...baseline];

  const runnerRes = await executePlannedBomChanges({
    material: 'MAT-RUNNER-1',
    plant: '1000',
    bomUsage: '1',
    alternativeBom: '01',
    items: [
      { changeType: 'ADD', component: 'NEW-1', quantity: 1, unit: 'EA' },
      { changeType: 'ADD', component: 'NEW-2', quantity: 2, unit: 'EA' },
      { changeType: 'ADD', component: 'NEW-3', quantity: 3, unit: 'EA', itemText: 'Will be step 3' }
    ],
    server: { id: 'srv-run-1', ashost: '203.0.113.51', sysnr: '00', client: '100' },
    user: { id: 'u1', email: 'u1@rexaedge.com' }
  }, {
    readBomFn: async () => {
      finalRereadCount++;
      return { success: true, bomExists: true, header: { baseQty: '100', baseUnit: 'EA' }, components: [...sapState] };
    },
    changeBomFn: async (stepParams) => {
      callCount++;
      if (callCount === 1) {
        sapState = [
          ...sapState,
          { item: '0070', itemNode: '00000007', component: 'NEW-1', quantity: 1, unit: 'EA' },
          { item: '0080', itemNode: '00000008', component: 'NEW-2', quantity: 2, unit: 'EA' }
        ];
        return {
          success: true,
          verified: true,
          code: 'OK',
          summary: { headerChanged: false, itemsModified: 0, itemsAdded: 2, itemsDeleted: 0, totalComponentsAfter: sapState.length },
          components: [...sapState],
          message: 'Step 1 saved'
        };
      }
      if (callCount === 2) {
        return {
          success: false,
          verified: false,
          code: 'RFC_CHANGE_TRANSACTION_ERROR',
          retryable: true,
          message: 'Simulated SAP error on step 2: Material NEW-3 blocked'
        };
      }
      throw new Error('Step 3 must NOT execute after Step 2 failed');
    },
    clearCacheFn: () => {
      cacheCleared = true;
    }
  });

  assert.equal(callCount, 2, 'Step 3 must not run after Step 2 failed');
  assert.equal(runnerRes.success, false);
  assert.equal(runnerRes.partial, true);
  assert.equal(runnerRes.totalSteps, 3);
  assert.equal(runnerRes.completedSteps, 1);
  assert.equal(runnerRes.message, 'Step 1 is saved in SAP, step 2 failed');
  assert.equal(runnerRes.steps[0].status, 'saved');
  assert.equal(runnerRes.steps[1].status, 'failed');
  assert.ok(runnerRes.steps[1].sapMessage.includes('Material NEW-3 blocked'));
  assert.equal(runnerRes.steps[2].status, 'not_run');
  assert.equal(cacheCleared, true, 'BOM cache must be cleared after partial failure');
  assert.ok(finalRereadCount >= 2, 'BOM must be re-read after ADD step and on failure');
  assert.equal(runnerRes.canRetryRemaining, true);
});

test('HTTP POST /api/bom/change multi-step integration: stops at step 2, releases BOM lock, writes 1 audit entry, and supports safe retry', async () => {
  const userToken = 'token-autosplit-user';
  const userObj = { id: 'u-split-1', email: 'splitter@rexaedge.com', role: 'user', is_active: true };
  const otherUser = { id: 'u-split-2', email: 'other@rexaedge.com', role: 'user', is_active: true };
  const srv = {
    id: 'srv-split-1',
    name: 'SAP Split Server',
    ashost: '203.0.113.51',
    sysnr: '00',
    client: '100',
    environment: 'DEV',
    owner_id: userObj.id,
    owner_type: 'user',
    is_active: true,
    is_disabled: false,
    is_default: true,
    modules: ['bom']
  };

  inMemorySupabase.users = [userObj, otherUser];
  inMemorySupabase.sessions.set(userToken, { user: userObj });
  inMemorySupabase.servers = [srv];
  inMemorySupabase.allowlist = [{ id: 'al-split', pattern: '203.0.113.51', type: 'Development' }];

  const httpServer = http.createServer(app);
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const capturedAudit = [];
  const origLog = auditLogger.logAction;
  auditLogger.logAction = (entry) => {
    capturedAudit.push(entry);
    return origLog.call(auditLogger, entry);
  };

  try {
    const mat = 'MAT-SPLIT-900';
    await rfcCreateBom({
      material: mat,
      plant: '1000',
      bomUsage: '1',
      alternativeBom: '01',
      baseQty: '100',
      baseUnit: 'EA',
      bomStatus: '01',
      components: [
        { itemNo: '0010', component: 'RAW-S1', quantity: 10, unit: 'EA', itemCategory: 'L', storageLocation: '0001', itemText: 'S1' },
        { itemNo: '0020', component: 'RAW-S2', quantity: 20, unit: 'EA', itemCategory: 'L', storageLocation: '0001', itemText: 'S2' },
        { itemNo: '0030', component: 'RAW-S3', quantity: 30, unit: 'EA', itemCategory: 'L', storageLocation: '0001', itemText: 'S3' },
        { itemNo: '0040', component: 'RAW-S4', quantity: 40, unit: 'EA', itemCategory: 'L', storageLocation: '0001', itemText: 'S4' }
      ],
      server: srv
    });
    const initRead = await rfcReadBom({ material: mat, plant: '1000', bomUsage: '1', alternativeBom: '01', server: srv });
    const comps = initRead.components;

    // Post mixed change set that spans 3 steps:
    // Step 1: 1 detail edit (unit on 0010) + 1 add (NEW-A)
    // Step 2: 2nd existing detail edit (storageLocation on 0020) -- simulated failure at step 2!
    // Step 3: deferred itemText on newly added NEW-A -- must stay not_run!
    const failResp = await fetch(new URL('/api/bom/change', baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
        'x-sap-server-id': srv.id
      },
      body: JSON.stringify({
        material: mat,
        plant: '1000',
        bomUsage: '1',
        alternativeBom: '01',
        simulateStepFailureAt: { stepNumber: 2, message: 'SAP simulated error on item 0020', code: 'RFC_CHANGE_TRANSACTION_ERROR', retryable: true },
        items: [
          { changeType: 'CHANGE', item: comps[0].item, itemNode: comps[0].itemNode, component: comps[0].component, quantity: 10, unit: 'PC', storageLocation: '0001', itemText: 'S1' },
          { changeType: 'CHANGE', item: comps[1].item, itemNode: comps[1].itemNode, component: comps[1].component, quantity: 20, unit: 'EA', storageLocation: '0009', itemText: 'S2' },
          { changeType: 'ADD', component: 'NEW-A', quantity: 5, unit: 'EA', itemCategory: 'L', itemText: 'Deferred note on NEW-A' }
        ]
      })
    });

    assert.equal(failResp.status, 207);
    const failBody = await failResp.json();
    assert.equal(failBody.success, false);
    assert.equal(failBody.partial, true);
    assert.equal(failBody.totalSteps, 3);
    assert.equal(failBody.completedSteps, 1);
    assert.equal(failBody.steps[0].status, 'saved');
    assert.equal(failBody.steps[1].status, 'failed');
    assert.equal(failBody.steps[2].status, 'not_run');
    assert.equal(failBody.canRetryRemaining, true);

    // BOM lock MUST have been released after failure so another user can acquire it cleanly
    const lockTest = bomLockService.acquireLock({
      server: srv,
      serverId: srv.id,
      material: mat,
      plant: '1000',
      bomUsage: '1',
      alternative: '01',
      userId: otherUser.id
    });
    lockTest.release();

    // Verify 1 audit entry recorded for the partial run with all 3 step results and zero passwords
    assert.equal(capturedAudit.length, 1);
    assert.equal(capturedAudit[0].afterValues.steps.length, 3);
    assert.equal(JSON.stringify(capturedAudit).includes('password'), false);

    // Retry only the remaining failed + not-run steps (Steps 2 & 3)
    const retryResp = await fetch(new URL('/api/bom/change', baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
        'x-sap-server-id': srv.id
      },
      body: JSON.stringify({
        material: mat,
        plant: '1000',
        bomUsage: '1',
        alternativeBom: '01',
        retryPlan: failBody.retryPlan
      })
    });
    assert.equal(retryResp.status, 200);
    const retryBody = await retryResp.json();
    assert.equal(retryBody.success, true);
    assert.equal(retryBody.steps.length, 3);
    assert.ok(retryBody.steps.every((s) => s.status === 'saved'));

    // Verify re-read BOM has unit='PC' on 0010, storageLocation='0009' on 0020, and NEW-A with itemText='Deferred note on NEW-A'
    const finalRead = await rfcReadBom({ material: mat, plant: '1000', bomUsage: '1', alternativeBom: '01', server: srv });
    assert.equal(finalRead.components.find((c) => c.item === '0010')?.unit, 'PC');
    assert.equal(finalRead.components.find((c) => c.item === '0020')?.storageLocation, '0009');
    const newItemRow = finalRead.components.find((c) => c.component === 'NEW-A');
    assert.ok(newItemRow, 'Newly added NEW-A must exist');
    assert.equal(newItemRow.itemText, 'Deferred note on NEW-A');
  } finally {
    auditLogger.logAction = origLog;
    await new Promise((r) => httpServer.close(r));
  }
});
