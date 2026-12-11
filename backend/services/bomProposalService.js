/**
 * ============================================================================
 * BOM PROPOSAL SERVICE
 * Builds the reviewed proposals for single Copy BOM and Delete BOM: validation,
 * multi-level simulation, alternative resolution and the preview shown on the
 * confirmation card. Used by POST /api/bom/copy/preview and /api/bom/delete/preview.
 * Nothing here writes to SAP.
 * ============================================================================
 */
import {
  verifyBomInCs03,
  formatHierarchyTree,
  ensureSapSession
} from './sapGuiClient.js';
import {
  rfcReadBom,
  rfcSimulateCopyBom,
  findLowestFreeAlternative,
  resolveTargetAlternativeForCopy
} from './sapRfcClient.js';
import { sortBomComponents } from '../../shared/bomItemUtils.js';

export async function validateCopyBomParameters({
  sourceMaterial,
  sourcePlant,
  sourceUsage = '1',
  sourceAltBom = '',
  targetMaterial,
  targetPlant,
  targetUsage = '1',
  targetAltBom = '',
  server
}) {
  const cleanSrcMat = String(sourceMaterial || '').trim().toUpperCase();
  const cleanSrcPlant = String(sourcePlant || '').trim().toUpperCase();
  const cleanSrcUsage = String(sourceUsage || '1').trim();
  const cleanSrcAlt = String(sourceAltBom || '').trim();

  const cleanTgtMat = String(targetMaterial || '').trim().toUpperCase();
  const cleanTgtPlant = String(targetPlant || '').trim().toUpperCase();
  const cleanTgtUsage = String(targetUsage || '1').trim();
  const cleanTgtAlt = String(targetAltBom || '').trim();

  if (!cleanSrcMat || !cleanSrcPlant || !cleanTgtMat || !cleanTgtPlant) {
    return {
      valid: false,
      code: 'MISSING_FIELDS',
      message: 'To propose copying a BOM, please provide the source material, source plant, target material, and target plant.'
    };
  }

  // Rule 7: Prevent copying when source and target refer to the same BOM
  const sameMat = cleanSrcMat.toUpperCase() === cleanTgtMat.toUpperCase();
  const samePlant = cleanSrcPlant === cleanTgtPlant;
  const sameUsage = cleanSrcUsage === cleanTgtUsage;
  const sameAlt = (!cleanSrcAlt && !cleanTgtAlt) || (cleanSrcAlt === cleanTgtAlt);

  if (sameMat && samePlant && sameUsage && sameAlt) {
    return {
      valid: false,
      code: 'SAME_SOURCE_TARGET',
      message: 'Source and target BOM are the same. A BOM cannot be copied onto itself.'
    };
  }

  const useRfc = process.env.SAP_BOM_MODE !== 'GUI' && process.env.USE_MOCK_SAP !== 'true';

  // Preflight check for SAP session availability (only required for GUI scripting)
  if (!useRfc) {
    const preflight = await ensureSapSession();
    if (!preflight.ok) {
      return {
        valid: false,
        code: preflight.status === 'SERVER_UNAVAILABLE' ? 'SAP_SERVER_UNAVAILABLE' : (preflight.code || 'SAP_SESSION_NOT_FOUND'),
        message: preflight.message
      };
    }
  }

  // Rule 1, 2, 3: Pre-validate SOURCE BOM existence via RFC or CS03
  let sourceCheck;
  try {
    sourceCheck = useRfc
      ? await rfcReadBom({
          material: cleanSrcMat,
          plant: cleanSrcPlant,
          bomUsage: cleanSrcUsage,
          alternativeBom: cleanSrcAlt,
          server
        })
      : await verifyBomInCs03({
          material: cleanSrcMat,
          plant: cleanSrcPlant,
          bomUsage: cleanSrcUsage,
          alternativeBom: cleanSrcAlt
        });
  } catch (err) {
    return {
      valid: false,
      code: 'SOURCE_LOOKUP_UNAVAILABLE',
      message: `Cannot verify source BOM: ${err.message || 'Operation failed'}. Workflow stopped.`
    };
  }

  if (!sourceCheck.success) {
    return {
      valid: false,
      code: sourceCheck.code || 'SOURCE_LOOKUP_UNAVAILABLE',
      message: sourceCheck.message || 'Cannot verify source BOM: lookup failed. Workflow stopped.'
    };
  }

  const bomExists = sourceCheck.bomExists ?? sourceCheck.exists;
  if (!bomExists) {
    return {
      valid: false,
      code: 'SOURCE_BOM_NOT_FOUND',
      message: sourceCheck.message && sourceCheck.message.includes('Alternative')
        ? `Cannot copy BOM: ${sourceCheck.message}`
        : `Cannot copy BOM: No BOM exists for material ${cleanSrcMat} in plant ${cleanSrcPlant} with BOM usage ${cleanSrcUsage}.`
    };
  }

  if (sourceCheck.componentCount === 0 || !sourceCheck.components || sourceCheck.components.length === 0) {
    return {
      valid: false,
      canCopy: false,
      code: 'BOM_NO_ACTIVE_COMPONENTS',
      message: 'Cannot copy BOM: BOM has no active components.'
    };
  }

  // Target BOM existence check: when the target BOM already exists, don't block.
  // When running via GUI mode (or CS03 mock), check CS03 for existing target alternatives.
  let extraTargetAlts = [];
  if (!useRfc) {
    try {
      const tgtCheck = await verifyBomInCs03({
        material: cleanTgtMat,
        plant: cleanTgtPlant,
        bomUsage: cleanTgtUsage
      });
      if (tgtCheck?.success && tgtCheck?.exists) {
        extraTargetAlts = (tgtCheck.availableAlternatives || ['1'])
          .map((a) => parseInt(String(a).trim(), 10))
          .filter((n) => !isNaN(n) && n > 0);
      }
    } catch (_) {}
  }

  // Resolve target alternative using shared function resolveTargetAlternativeForCopy
  const targetAltRes = await resolveTargetAlternativeForCopy({
    targetMaterial: cleanTgtMat,
    targetPlant: cleanTgtPlant,
    targetUsage: cleanTgtUsage,
    targetAlternative: cleanTgtAlt,
    allocatedAlternatives: extraTargetAlts,
    server
  });

  let resolvedTgtAltNum = targetAltRes.targetAlternative;
  let resolvedTgtAltDisplay = targetAltRes.isAutoSelected
    ? `Alternative ${targetAltRes.targetAlternative} (auto-selected)`
    : cleanTgtAlt || `Alternative ${targetAltRes.targetAlternative}`;
  let targetAlts = Array.from(new Set([...(targetAltRes.existingAlternatives || []), ...extraTargetAlts]));

  // Pre-validate Target BOM with BAPI TESTRUN simulation (simulation only, BAPIFLAG = 'X')
  if (useRfc) {
    let simResult = await rfcSimulateCopyBom({
      sourceMaterial: cleanSrcMat,
      sourcePlant: cleanSrcPlant,
      sourceUsage: cleanSrcUsage,
      sourceAlternative: cleanSrcAlt,
      targetMaterial: cleanTgtMat,
      targetPlant: cleanTgtPlant,
      targetUsage: cleanTgtUsage,
      targetAlternative: resolvedTgtAltNum,
      copyHierarchy: true,
      server
    });

    if (!simResult.valid && /Alternative\s+(\d+)\s+already exists/i.test(simResult.message || '')) {
      const match = (simResult.message || '').match(/Alternative\s+(\d+)\s+already exists/i);
      const takenAlt = match ? parseInt(match[1], 10) : parseInt(resolvedTgtAltNum, 10);
      if (!targetAlts.includes(takenAlt)) {
        targetAlts.push(takenAlt);
      }
      const retryAlt = findLowestFreeAlternative(targetAlts);
      resolvedTgtAltNum = retryAlt;
      resolvedTgtAltDisplay = `Alternative ${retryAlt} (auto-selected)`;

      simResult = await rfcSimulateCopyBom({
        sourceMaterial: cleanSrcMat,
        sourcePlant: cleanSrcPlant,
        sourceUsage: cleanSrcUsage,
        sourceAlternative: cleanSrcAlt,
        targetMaterial: cleanTgtMat,
        targetPlant: cleanTgtPlant,
        targetUsage: cleanTgtUsage,
        targetAlternative: resolvedTgtAltNum,
        copyHierarchy: true,
        server
      });
    }

    if (!simResult.valid) {
      return {
        valid: false,
        canCopy: false,
        blocked: true,
        code: simResult.code || 'BOM_COPY_BLOCKED',
        message: simResult.message,
        problems: simResult.problems || [simResult.message],
        rawErrors: simResult.rawErrors || [simResult.message],
        totalBomsSimulated: simResult.totalBomsSimulated,
        totalBoms: simResult.totalBomsInHierarchy || simResult.totalBomsSimulated,
        reusedBoms: simResult.reusedBoms || [],
        durationMs: simResult.durationMs,
        cleanParams: {
          sourceMaterial: cleanSrcMat,
          sourcePlant: cleanSrcPlant,
          sourceUsage: cleanSrcUsage,
          sourceAltBom: cleanSrcAlt,
          targetMaterial: cleanTgtMat,
          targetPlant: cleanTgtPlant,
          targetUsage: cleanTgtUsage,
          targetAltBom: resolvedTgtAltNum,
          targetAltBomDisplay: resolvedTgtAltDisplay,
          sourceComponents: sortBomComponents(sourceCheck.components || [])
        }
      };
    }
  }

  const targetExists = (targetAltRes.existingAlternatives?.length > 0) || false;

  // Target BOM simulation passed successfully
  return {
    valid: true,
    targetAlreadyExists: targetExists,
    cleanParams: {
      sourceMaterial: cleanSrcMat,
      sourcePlant: cleanSrcPlant,
      sourceUsage: cleanSrcUsage,
      sourceAltBom: cleanSrcAlt,
      targetMaterial: cleanTgtMat,
      targetPlant: cleanTgtPlant,
      targetUsage: cleanTgtUsage,
      targetAltBom: resolvedTgtAltNum,
      targetAltBomDisplay: resolvedTgtAltDisplay,
      sourceComponents: sourceCheck.components || []
    },
    availableAlternatives: targetAlts.map(String),
    hierarchy: null,
    copyOrder: [],
    subBomDependencies: {
      mainBom: {
        material: cleanTgtMat,
        sourcePlant: cleanSrcPlant,
        targetPlant: cleanTgtPlant,
        bomUsage: cleanTgtUsage,
        alternativeBom: resolvedTgtAltNum,
        componentCount: sourceCheck.componentCount || 0
      },
      missingSubBoms: [],
      existingSubBoms: [],
      unextendedMaterials: [],
      totalBomsMainOnly: 1,
      totalBomsWithSub: 1
    }
  };
}

/**
 * Builds the reviewed proposal for a single Copy BOM (preview shown on the confirmation
 * card, plus the payload to execute). Shared by the chat shortcut and POST /api/bom/copy/preview.
 * Returns { ok: false, message } when the request cannot be proposed at all.
 */
export async function buildCopyBomProposal({ params = {}, server } = {}) {
  const sourceMaterial = String(params.sourceMaterial || '').trim().toUpperCase();
  const sourcePlant = String(params.sourcePlant || '').trim().toUpperCase();
  const sourceUsage = String(params.sourceUsage || '1').trim();
  const sourceAltBom = String(params.sourceAltBom || '').trim();
  const targetMaterial = String(params.targetMaterial || '').trim().toUpperCase();
  const targetPlant = String(params.targetPlant || '').trim().toUpperCase();
  const targetUsage = String(params.targetUsage || '1').trim();
  const targetAltBom = String(params.targetAltBom || '').trim();
  const validFrom = String(params.validFrom || '').trim();

  const validation = await validateCopyBomParameters({
    sourceMaterial,
    sourcePlant,
    sourceUsage,
    sourceAltBom,
    targetMaterial,
    targetPlant,
    targetUsage,
    targetAltBom,
    server
  });

  if (!validation.valid) {
    if (!validation.blocked) {
      return { ok: false, message: validation.message };
    }
    const clean = validation.cleanParams || {
      sourceMaterial,
      sourcePlant,
      sourceUsage,
      sourceAltBom,
      targetMaterial,
      targetPlant,
      targetUsage,
      targetAltBom
    };
    const summary = `Copy BOM: ${clean.sourceMaterial} (${clean.sourcePlant}) → ${clean.targetMaterial} (${clean.targetPlant})`;
    const preview = {
      entityKey: 'bom',
      entityLabel: 'Bill of Materials',
      summary,
      blocked: true,
      canCopy: false,
      blockReason: validation.message,
      message: validation.message,
      problems: validation.problems || [validation.message],
      totalBomsSimulated: validation.totalBomsSimulated,
      totalBoms: validation.totalBoms || validation.totalBomsSimulated,
      sourceMaterial: clean.sourceMaterial,
      sourcePlant: clean.sourcePlant,
      sourceUsage: clean.sourceUsage,
      sourceAltBom: clean.sourceAltBom,
      targetMaterial: clean.targetMaterial,
      targetPlant: clean.targetPlant,
      targetUsage: clean.targetUsage,
      targetAltBom: clean.targetAltBom,
      validFrom,
      fields: {
        'Target Material': clean.targetMaterial,
        'Target Plant': clean.targetPlant,
        'Target Usage': clean.targetUsage,
        'Target Alternative BOM': clean.targetAltBom || 'Default',
        'Source Material': clean.sourceMaterial,
        'Source Plant': clean.sourcePlant,
        'Source Usage': clean.sourceUsage,
        'Source Alternative BOM': clean.sourceAltBom || 'Default'
      }
    };
    return {
      ok: true,
      blocked: true,
      message: validation.message,
      summary,
      preview,
      payload: { source: clean, target: clean }
    };
  }

  const clean = validation.cleanParams;
  const hier = validation.hierarchy;
  const summary = hier?.metrics?.totalBomsToCreate > 1
    ? `Copy BOM Hierarchy (${hier.metrics.totalBomsToCreate} BOMs): ${clean.sourceMaterial} (${clean.sourcePlant}) → ${clean.targetMaterial} (${clean.targetPlant}, Alt ${clean.targetAltBom})`
    : `Copy BOM from Material ${clean.sourceMaterial} Plant ${clean.sourcePlant} Usage ${clean.sourceUsage} → to Material ${clean.targetMaterial} Plant ${clean.targetPlant} Usage ${clean.targetUsage}`;

  const preview = {
    entityKey: 'bom',
    entityLabel: 'Bill of Materials',
    summary,
    sourceMaterial: clean.sourceMaterial,
    sourcePlant: clean.sourcePlant,
    sourceUsage: clean.sourceUsage,
    sourceAltBom: clean.sourceAltBom,
    targetMaterial: clean.targetMaterial,
    targetPlant: clean.targetPlant,
    targetUsage: clean.targetUsage,
    targetAltBom: clean.targetAltBomDisplay || clean.targetAltBom,
    validFrom,
    hierarchy: hier,
    copyOrder: hier?.copyOrder || validation.copyOrder || [],
    hierarchyMetrics: hier?.metrics,
    formattedTree: hier?.tree ? formatHierarchyTree(hier.tree) : '',
    fields: {
      'Target Material': clean.targetMaterial,
      'Target Plant': clean.targetPlant,
      'Target Usage': clean.targetUsage,
      'Target Alternative BOM': clean.targetAltBomDisplay || clean.targetAltBom || 'Default',
      'Source Material': clean.sourceMaterial,
      'Source Plant': clean.sourcePlant,
      'Source Usage': clean.sourceUsage,
      'Source Alternative BOM': clean.sourceAltBom || 'Default',
      ...(validFrom ? { 'Valid From': validFrom } : {})
    },
    subBomDependencies: validation.subBomDependencies
  };

  const payload = {
    source: {
      material: clean.sourceMaterial,
      plant: clean.sourcePlant,
      bomUsage: clean.sourceUsage,
      alternativeBom: clean.sourceAltBom
    },
    target: {
      material: clean.targetMaterial,
      plant: clean.targetPlant,
      bomUsage: clean.targetUsage,
      alternativeBom: clean.targetAltBom,
      validFrom
    },
    sourceComponents: clean.sourceComponents || [],
    availableAlternatives: validation.availableAlternatives || [],
    hierarchy: hier,
    copyOrder: hier?.copyOrder || validation.copyOrder || [],
    subBomDependencies: validation.subBomDependencies
  };

  return { ok: true, blocked: false, summary, preview, payload };
}

/**
 * Builds the reviewed proposal for a single Delete BOM after checking the BOM exists.
 * Shared by the chat shortcut and POST /api/bom/delete/preview.
 * Returns { ok: false, message, code, status } when the BOM cannot be deleted.
 */
export async function buildDeleteBomProposal({ params = {}, server } = {}) {
  const material = String(params.material || '').trim().toUpperCase();
  const plant = String(params.plant || '').trim().toUpperCase();
  const alternativeBom = String(params.alternativeBom || '1').trim();
  const bomUsage = String(params.bomUsage || '1').trim();

  if (!material || !plant) {
    return { ok: false, message: 'Material and Plant are required to propose deleting a Bill of Materials.', code: 'MISSING_FIELD' };
  }

  const useRfc = process.env.SAP_BOM_MODE !== 'GUI' && process.env.USE_MOCK_SAP !== 'true';

  if (!useRfc) {
    const preflight = await ensureSapSession();
    if (!preflight.ok) {
      return {
        ok: false,
        message: `This BOM cannot be deleted: ${preflight.message}`,
        code: preflight.status === 'SERVER_UNAVAILABLE' ? 'SAP_SERVER_UNAVAILABLE' : (preflight.code || 'SAP_SESSION_NOT_FOUND'),
        status: preflight.status
      };
    }
  }

  const bomCheck = useRfc
    ? await rfcReadBom({ material, plant, bomUsage, alternativeBom, server })
    : await verifyBomInCs03({ material, plant, bomUsage, alternativeBom });

  if (!bomCheck.success) {
    return {
      ok: false,
      message: `Cannot verify BOM before deletion: ${bomCheck.message || 'SAP connection error.'} Workflow stopped.`,
      code: bomCheck.code || 'SAP_SESSION_NOT_FOUND',
      status: bomCheck.status
    };
  }

  const bomExists = bomCheck.bomExists ?? bomCheck.exists;
  if (!bomExists) {
    const alts = bomCheck.availableAlternatives || [];
    const isAltNotFound = alts.length > 0 && !alts.includes(alternativeBom.padStart(2, '0')) && !alts.includes(alternativeBom);
    const failMsg = isAltNotFound
      ? `Alternative BOM ${alternativeBom} does not exist for material ${material} in plant ${plant}. Available alternatives: ${alts.join(', ')}.`
      : (bomCheck.message || `No BOM found for material ${material} in plant ${plant} with usage ${bomUsage}.`);
    return {
      ok: false,
      message: `Cannot delete BOM: ${failMsg}`,
      code: isAltNotFound ? 'ALTERNATIVE_NOT_FOUND' : 'BOM_NOT_FOUND'
    };
  }

  const summary = `Delete BOM: Material ${material} in Plant ${plant}, Alternative BOM ${alternativeBom}, Usage ${bomUsage}`;
  const preview = {
    entityKey: 'bom',
    entityLabel: 'Bill of Materials',
    summary,
    material,
    plant,
    alternativeBom,
    bomUsage,
    danger: true,
    requiresReason: false,
    riskLevel: 3,
    fields: {
      'Material': material,
      'Plant': plant,
      'Alternative BOM': alternativeBom,
      'BOM Usage': bomUsage
    }
  };

  return {
    ok: true,
    useRfc,
    summary,
    preview,
    payload: { material, plant, alternativeBom, bomUsage }
  };
}
