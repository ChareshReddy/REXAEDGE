import {
  planChangeBomSteps,
  resolveNewlyAddedItemFromBom
} from '../../shared/bomChangePlanner.js';
import {
  rfcReadBom,
  rfcChangeBom,
  clearBomAlternativesCache,
  clearHierarchyCache
} from './sapRfcClient.js';
import { sortBomComponents } from '../../shared/bomItemUtils.js';

const UNSAFE_RETRY_CODES = new Set([
  'WRITE_OUTCOME_UNKNOWN',
  'BOM_LOCKED',
  'SAP_NOT_AVAILABLE',
  'AUTHORITY_NOT_AVAILABLE',
  'BDC_RECORDING_REQUIRED',
  'VERIFICATION_FAILED',
  'BOM_NOT_FOUND',
  'ITEM_NUMBER_OVERFLOW'
]);

function sanitizeStepItemsForRfc(items = []) {
  return (Array.isArray(items) ? items : []).map((itm) => {
    const { _addIndex, _detailLabels, clientId, original, orig, ...clean } = itm;
    return clean;
  });
}

function buildResolvedChangeItemFromTarget(deferredTarget, resolvedAdd) {
  const edit = deferredTarget?.edit || {};
  const item = {
    changeType: 'CHANGE',
    item: resolvedAdd.item,
    itemNode: resolvedAdd.itemNode,
    component: resolvedAdd.component || deferredTarget.component || '',
    quantity: edit.quantity !== undefined && edit.quantity !== null && String(edit.quantity).trim() !== ''
      ? edit.quantity
      : resolvedAdd.quantity,
    unit: edit.unit || resolvedAdd.unit || ''
  };
  if (edit.storageLocation !== undefined && String(edit.storageLocation).trim() !== '') {
    item.storageLocation = String(edit.storageLocation).trim();
  }
  if (edit.itemText !== undefined && String(edit.itemText).trim() !== '') {
    item.itemText = String(edit.itemText).trim();
  }
  if (edit.fixedQuantity !== undefined) item.fixedQuantity = edit.fixedQuantity;
  if (edit.componentScrap !== undefined) item.componentScrap = edit.componentScrap;
  return item;
}

function isStepRetrySafe(failedResult, failedStep) {
  if (!failedResult) return false;
  const code = String(failedResult.code || '').toUpperCase();
  if (UNSAFE_RETRY_CODES.has(code)) return false;
  if (failedResult.retryable === false) return false;
  // Adding items is less safe to auto-retry if any partial ambiguity existed; require retryable !== false and explicit atomic fail
  if (failedStep?.adds?.length > 0 && failedResult.subrc === 0) return false;
  return true;
}

function formatPartialBannerMessage(completedCount, failedStepNumber) {
  if (completedCount === 1) {
    return `Step 1 is saved in SAP, step ${failedStepNumber} failed`;
  }
  return `Steps 1-${completedCount} are saved in SAP, step ${failedStepNumber} failed`;
}

/**
 * Executes a planned multi-step Change BOM run strictly sequentially.
 * Stops at the first failed step, keeps BOM lock continuity via caller's withLock,
 * resolves newly added POSNR/STLKN from SAP re-reads, clears BOM cache, and re-reads BOM.
 */
export async function executePlannedBomChanges(params = {}, deps = {}) {
  const readBomFn = deps.readBomFn || rfcReadBom;
  const changeBomFn = deps.changeBomFn || rfcChangeBom;
  const clearCacheFn = deps.clearCacheFn || (({ serverId, material, plant, bomUsage }) => {
    clearBomAlternativesCache({ serverId, material, plant, bomUsage });
    clearHierarchyCache();
  });

  const {
    material,
    plant,
    bomUsage = '1',
    alternativeBom = '1',
    changeNo,
    validFrom,
    header = {},
    items = [],
    retryPlan = null,
    server,
    client,
    user,
    req
  } = params;

  const cleanMat = String(material || '').trim().toUpperCase();
  const cleanPlt = String(plant || '').trim().toUpperCase();
  const cleanUsg = String(bomUsage || '1').trim();
  const cleanAlt = String(alternativeBom || '1').trim();
  const cleanAltPadded = cleanAlt.padStart(2, '0');
  const serverId = server?.id || params.serverId || 'default';
  const isMockSap = process.env.USE_MOCK_SAP === 'true';

  // 1. Read baseline BOM from SAP (or caller-provided snapshot)
  let latestBom = params.currentBom || null;
  if (!latestBom) {
    try {
      latestBom = await readBomFn({
        material: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAlt,
        server: server || params,
        client
      });
    } catch (_) {
      latestBom = null;
    }
  }

  // Fallback for mock direct calls where rfcReadBom hasn't seeded BOM yet: let rfcChangeBom handle BOM_NOT_FOUND
  const baselineComponents = Array.isArray(latestBom?.components) ? latestBom.components : [];

  // 2. Determine steps (fresh plan vs safe retry of failed + not-run steps)
  let stepsToRun = [];
  let priorSteps = [];
  let aggregateSummary = {
    headerChanged: false,
    itemsModified: 0,
    itemsAdded: 0,
    itemsDeleted: 0,
    totalComponentsAfter: baselineComponents.length
  };
  const resolvedAddMap = new Map();
  const consumedKeys = new Set();

  if (retryPlan && Array.isArray(retryPlan.remainingSteps) && retryPlan.remainingSteps.length > 0) {
    stepsToRun = retryPlan.remainingSteps;
    priorSteps = Array.isArray(retryPlan.priorSteps) ? [...retryPlan.priorSteps] : [];
    if (retryPlan.priorSummary) {
      aggregateSummary = {
        ...aggregateSummary,
        ...retryPlan.priorSummary
      };
    }
    if (Array.isArray(retryPlan.resolvedAdds)) {
      for (const entry of retryPlan.resolvedAdds) {
        if (Array.isArray(entry) && entry.length === 2 && entry[1]) {
          resolvedAddMap.set(entry[0], entry[1]);
        }
      }
    }
  } else {
    const plan = planChangeBomSteps({ header, items, baselineComponents });
    if (!plan.hasChanges || plan.steps.length === 0) {
      return {
        success: false,
        verified: false,
        code: 'NO_CHANGES',
        message: 'No changes detected. BOM remains unchanged.',
        steps: [],
        totalSteps: 0,
        completedSteps: 0
      };
    }
    stepsToRun = plan.steps;
  }

  // Initialize status list for the steps we are about to run
  const runStepResults = stepsToRun.map((s) => ({
    stepNumber: s.stepNumber,
    description: s.description,
    status: 'not_run',
    code: null,
    message: null,
    sapMessage: null,
    summary: null
  }));

  let completedInRun = 0;
  let failedStepIdx = -1;
  let failedResult = null;
  let lastSuccessRes = null;

  for (let idx = 0; idx < stepsToRun.length; idx++) {
    const step = stepsToRun[idx];
    const beforeComps = Array.isArray(latestBom?.components) ? latestBom.components : [];

    // Resolve deferred new-item edits against real SAP POSNR/STLKN discovered after ADD
    let concreteItems;
    if (step.deferredTarget) {
      const resolved = resolvedAddMap.get(step.deferredTarget.addIndex);
      if (!resolved || !resolved.item) {
        failedStepIdx = idx;
        failedResult = {
          success: false,
          verified: false,
          retryable: false,
          code: 'NEW_ITEM_RESOLUTION_FAILED',
          message: `Could not resolve SAP item number for newly added component ${step.deferredTarget.component || 'unknown'}.`
        };
        runStepResults[idx] = {
          ...runStepResults[idx],
          status: 'failed',
          code: failedResult.code,
          message: failedResult.message,
          sapMessage: failedResult.message
        };
        break;
      }
      concreteItems = [buildResolvedChangeItemFromTarget(step.deferredTarget, resolved)];
    } else {
      concreteItems = sanitizeStepItemsForRfc(step.items);
    }

    // Optional mock-SAP step failure hook (never honored on real SAP)
    let stepRes;
    const simFail = isMockSap ? params.simulateStepFailureAt : null;
    const shouldSimulateFail = simFail && (
      (typeof simFail === 'number' && simFail === step.stepNumber) ||
      (typeof simFail === 'object' && Number(simFail.stepNumber) === step.stepNumber)
    );

    if (shouldSimulateFail) {
      const simMsg = typeof simFail === 'object' && simFail.message
        ? String(simFail.message)
        : `Simulated SAP failure at step ${step.stepNumber}`;
      const simCode = typeof simFail === 'object' && simFail.code
        ? String(simFail.code)
        : 'RFC_CHANGE_TRANSACTION_ERROR';
      stepRes = {
        success: false,
        verified: false,
        code: simCode,
        retryable: typeof simFail === 'object' && simFail.retryable !== undefined ? Boolean(simFail.retryable) : true,
        message: simMsg
      };
    } else {
      stepRes = await changeBomFn({
        material: cleanMat,
        plant: cleanPlt,
        bomUsage: cleanUsg,
        alternativeBom: cleanAlt,
        changeNo,
        validFrom,
        header: step.header || {},
        items: concreteItems,
        currentBom: latestBom,
        server,
        client,
        user,
        req,
        ...(isMockSap ? {
          simulateOutcomeUnknown: Boolean(params.simulateOutcomeUnknown),
          simulateIncompatibleCall: Boolean(params.simulateIncompatibleCall),
          simulateSapBusinessError: params.simulateSapBusinessError,
          simulateSapLockUser: params.simulateSapLockUser,
          simulateVerificationFailure: Boolean(params.simulateVerificationFailure),
          retryDelayMs: params.retryDelayMs
        } : {})
      });
    }

    if (!stepRes || !stepRes.success) {
      failedStepIdx = idx;
      failedResult = stepRes || {
        success: false,
        verified: false,
        code: 'RFC_CHANGE_TRANSACTION_ERROR',
        message: 'BOM change step failed in SAP.'
      };
      runStepResults[idx] = {
        ...runStepResults[idx],
        status: 'failed',
        code: failedResult.code || 'SAP_ERROR',
        message: failedResult.message || 'BOM change step failed.',
        sapMessage: failedResult.message || 'BOM change step failed.'
      };
      break;
    }

    // Step succeeded
    completedInRun++;
    lastSuccessRes = stepRes;
    runStepResults[idx] = {
      ...runStepResults[idx],
      status: 'saved',
      code: stepRes.code || 'OK',
      message: stepRes.message || `Step ${step.stepNumber} saved`,
      sapMessage: stepRes.message || `Step ${step.stepNumber} saved`,
      summary: stepRes.summary || null
    };

    if (stepRes.summary) {
      aggregateSummary.headerChanged = aggregateSummary.headerChanged || Boolean(stepRes.summary.headerChanged);
      aggregateSummary.itemsModified += Number(stepRes.summary.itemsModified || 0);
      aggregateSummary.itemsAdded += Number(stepRes.summary.itemsAdded || 0);
      aggregateSummary.itemsDeleted += Number(stepRes.summary.itemsDeleted || 0);
      if (stepRes.summary.totalComponentsAfter !== undefined) {
        aggregateSummary.totalComponentsAfter = stepRes.summary.totalComponentsAfter;
      }
    }

    // Rule 4: If this step added items, read the BOM from SAP again (do not guess) and resolve each new item's real POSNR/STLKN
    if (Array.isArray(step.adds) && step.adds.length > 0) {
      let postAddRead = null;
      try {
        postAddRead = await readBomFn({
          material: cleanMat,
          plant: cleanPlt,
          bomUsage: cleanUsg,
          alternativeBom: cleanAlt,
          server: server || params,
          client
        });
      } catch (_) {
        postAddRead = null;
      }
      const afterComps = (postAddRead?.success && Array.isArray(postAddRead.components))
        ? postAddRead.components
        : (Array.isArray(stepRes.components) ? stepRes.components : []);

      for (const addSpec of step.adds) {
        const resolved = resolveNewlyAddedItemFromBom({
          addSpec,
          beforeComponents: beforeComps,
          afterComponents: afterComps,
          consumedKeys
        });
        if (resolved) {
          resolvedAddMap.set(addSpec._addIndex, resolved);
        }
      }

      if (postAddRead?.success) {
        latestBom = postAddRead;
      } else if (Array.isArray(stepRes.components)) {
        latestBom = { ...(latestBom || {}), components: stepRes.components, header: stepRes.header || latestBom?.header };
      }
    } else if (Array.isArray(stepRes.components)) {
      latestBom = {
        ...(latestBom || {}),
        success: true,
        bomExists: true,
        components: stepRes.components,
        header: stepRes.header || latestBom?.header
      };
    }
  }

  // Always clear BOM cache and re-read BOM after final step or failure
  try {
    clearCacheFn({ serverId, material: cleanMat, plant: cleanPlt, bomUsage: cleanUsg });
  } catch (_) {}

  let finalRead = null;
  try {
    finalRead = await readBomFn({
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: cleanAlt,
      server: server || params,
      client
    });
  } catch (_) {
    finalRead = null;
  }

  const finalComponents = (finalRead?.success && Array.isArray(finalRead.components))
    ? sortBomComponents(finalRead.components)
    : sortBomComponents(latestBom?.components || lastSuccessRes?.components || []);
  const finalHeader = finalRead?.header || latestBom?.header || lastSuccessRes?.header || header;
  aggregateSummary.totalComponentsAfter = finalComponents.length;

  const combinedSteps = [...priorSteps, ...runStepResults];
  const totalCompletedCount = combinedSteps.filter((s) => s.status === 'saved').length;

  if (!failedResult) {
    return {
      success: true,
      verified: true,
      partial: false,
      code: 'OK',
      bomNumber: lastSuccessRes?.bomNumber || `BOM_${cleanMat}_${cleanPlt}`,
      material: cleanMat,
      plant: cleanPlt,
      bomUsage: cleanUsg,
      alternativeBom: cleanAlt,
      header: finalHeader,
      summary: aggregateSummary,
      components: finalComponents,
      steps: combinedSteps,
      totalSteps: combinedSteps.length,
      completedSteps: totalCompletedCount,
      message: combinedSteps.length > 1
        ? `BOM changed and verified successfully across ${combinedSteps.length} steps (${aggregateSummary.itemsModified} modified, ${aggregateSummary.itemsAdded} added, ${aggregateSummary.itemsDeleted} deleted)`
        : (lastSuccessRes?.message || 'BOM changed and verified successfully in SAP')
    };
  }

  const failedStepObj = stepsToRun[failedStepIdx];
  const failedStepNumber = failedStepObj?.stepNumber || (priorSteps.length + failedStepIdx + 1);
  const isPartial = totalCompletedCount > 0;
  const canRetryRemaining = isPartial && isStepRetrySafe(failedResult, failedStepObj);
  const partialSummaryMessage = isPartial
    ? formatPartialBannerMessage(totalCompletedCount, failedStepNumber)
    : (failedResult.message || 'BOM change failed.');

  const remainingSteps = stepsToRun.slice(failedStepIdx);
  const retryPayload = canRetryRemaining
    ? {
        remainingSteps,
        resolvedAdds: [...resolvedAddMap.entries()],
        priorSteps: [...priorSteps, ...runStepResults.slice(0, failedStepIdx)],
        priorSummary: aggregateSummary
      }
    : null;

  return {
    success: false,
    verified: false,
    partial: isPartial,
    code: failedResult.code || 'RFC_CHANGE_TRANSACTION_ERROR',
    retryable: failedResult.retryable !== false,
    ...(failedResult.verifyRequired !== undefined ? { verifyRequired: Boolean(failedResult.verifyRequired) } : {}),
    canRetryRemaining,
    retryPlan: retryPayload,
    failedStepNumber,
    totalSteps: combinedSteps.length,
    completedSteps: totalCompletedCount,
    steps: combinedSteps,
    material: cleanMat,
    plant: cleanPlt,
    bomUsage: cleanUsg,
    alternativeBom: cleanAlt,
    header: finalHeader,
    summary: aggregateSummary,
    components: finalComponents,
    sapMessage: failedResult.message || 'BOM change failed in SAP.',
    message: partialSummaryMessage
  };
}
