import express from 'express';
import XLSX from 'xlsx';
import {
  rfcValidateSourceBom,
  rfcReadBom,
  rfcExplodeBomHierarchy,
  rfcCreateBom,
  rfcCopyBom,
  rfcDeleteBom,
  rfcBatchValidateBoms,
  rfcBatchCopyBoms,
  rfcGetBomAlternatives,
  rfcGetBomDisplayData,
  verifyCopiedBomHierarchy,
  pingRfcServer,
  RFC_PRIORITY
} from '../services/sapRfcClient.js';
import { getServerHealth, HEALTH_STATE, BREAKER_STATE } from '../services/serverHealthService.js';
import { validateSourceBom as validateSourceBomGui } from '../services/sapGuiClient.js';
import { parseBomSpreadsheet } from '../services/bomSpreadsheetParser.js';
import {
  rfcPreflightCreateBoms,
  createBomFromData,
  rfcBatchCreateBoms
} from '../services/bomCreateEngine.js';
import { requireAuth, requireServerAccess, requireModuleAccess, requireAppPermission } from '../middleware/auth.js';
import { supabaseService } from '../services/supabaseClient.js';
import { MODULE_KEYS } from '../config/modules.js';
import { auditLogger } from '../services/auditLog.js';
import { recordRouteAudit } from '../utils/auditHelper.js';
import { sendFriendlyError } from '../utils/friendlyError.js';
import { bomJobManager, MAX_BOMS } from '../services/bomJobManager.js';
import { bomLockService } from '../services/bomLockService.js';
import { requireServerOwner } from '../middleware/serverOwnership.js';
import { buildCopyBomProposal, buildDeleteBomProposal } from '../services/bomProposalService.js';
import { executePlannedBomChanges } from '../services/changeBomRunner.js';
import {
  getVariantCapability,
  checkHeaderMaterialVariants,
  readBomVariants,
  getItemVariantCounts,
  getCopyVariantWarning,
  readVariantMatrix,
  testSaveBomVariants,
  saveBomVariants
} from '../services/bomVariantService.js';
import crypto from 'crypto';

const router = express.Router();

// Route-level JSON parser for bulk jobs: 5MB payload limit with user-friendly 413 error
const jobsStartJsonParser = express.json({ limit: '5mb' });

const parseJobsStartBody = (req, res, next) => {
  jobsStartJsonParser(req, res, (err) => {
    if (err) {
      if (err.status === 413 || err.statusCode === 413 || err.type === 'entity.too.large') {
        return res.status(413).json({
          success: false,
          code: 'PAYLOAD_TOO_LARGE',
          message: 'The uploaded file/payload exceeds the 5 MB limit. Please split your data into smaller batches.'
        });
      }
      return next(err);
    }
    next();
  });
};

// Pre-parse JSON for /jobs/start so req.body is populated when requireServerOwner runs
router.use('/jobs/start', parseJobsStartBody);

// Enforce authentication, server ownership, and BOM module enablement on all BOM routes
router.use(requireAuth);
router.use(requireServerOwner);
router.use(requireModuleAccess(MODULE_KEYS.BOM));

/**
 * GET /api/bom/ping
 * Checks RFC connectivity to SAP on permitted server.
 */
router.get('/ping', requireAppPermission('bom.*'), async (req, res) => {
  try {
    const server = req.selectedServer || {};
    const hasCreds = Boolean(
      server.sap_username &&
      (server.sap_password || server.sap_password_encrypted)
    );
    if (!hasCreds) {
      return res.status(500).json({
        success: false,
        code: 'NO_CREDENTIALS',
        message: `No SAP credentials configured for this server ("${server.name || server.id}"). An administrator must configure SAP credentials in the Admin Servers panel.`
      });
    }

    const serverId = server.id;
    const health = getServerHealth(serverId);
    const isUp = health.status !== HEALTH_STATE.DOWN && health.circuit_breaker !== BREAKER_STATE.OPEN;
    if (!isUp) {
      return res.status(503).json({
        success: false,
        code: 'SERVER_UNAVAILABLE',
        message: health.last_error || 'SAP server is not reachable right now. Please try again shortly.',
        health: health.status,
        circuit_breaker: health.circuit_breaker
      });
    }
    return res.status(200).json({
      success: true,
      mode: 'RFC',
      latencyMs: health.latency_ms || 2,
      health: health.status,
      circuit_breaker: health.circuit_breaker
    });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/validate-source
 * Validates a source / reference BOM in SAP via fast RFC (CSAP_MAT_BOM_READ)
 * or fallback GUI Scripting.
 */
router.post('/validate-source', requireAppPermission(['bom.validate', 'bom.copy']), async (req, res) => {
  try {
    const { material, plant, bomUsage, alternativeBom } = req.body || {};

    if (!material || !String(material).trim()) {
      return res.status(200).json({
        success: false,
        errorCode: 'MATERIAL_NOT_FOUND',
        message: 'Material is required for source BOM validation.'
      });
    }

    if (!plant || !String(plant).trim()) {
      return res.status(200).json({
        success: false,
        errorCode: 'MATERIAL_PLANT_INVALID',
        message: 'Plant is required for source BOM validation.'
      });
    }

    const isMock = process.env.USE_MOCK_SAP === 'true';
    const useRfc = process.env.SAP_BOM_MODE === 'RFC' || (!isMock && process.env.SAP_BOM_MODE !== 'GUI');
    let result;
    if (useRfc) {
      result = await rfcValidateSourceBom({
        material,
        plant,
        bomUsage,
        alternativeBom,
        server: req.selectedServer
      });
    } else {
      result = await validateSourceBomGui({
        material,
        plant,
        bomUsage,
        alternativeBom
      });
    }

    recordRouteAudit(req, {
      action: 'bom.validate',
      feature: 'bom',
      target: `${material}/${plant}`,
      status: result.success ? 'success' : 'failed',
      message: result.message || (result.success ? 'Source BOM validated' : 'Validation failed'),
      details: { material, plant, bomUsage, alternativeBom, errorCode: result.errorCode }
    });

    return res.status(200).json(result);
  } catch (err) {
    if (err.code === 'SERVER_BUSY') {
      return sendFriendlyError(res, req, err, { source: 'sap' });
    }
    console.error('[bom.js] validate-source error:', err.message);
    recordRouteAudit(req, {
      action: 'bom.validate',
      feature: 'bom',
      target: req.body?.material ? `${req.body.material}/${req.body.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message,
      details: { error: err.message }
    });
    return res.status(200).json({
      success: false,
      errorCode: 'SAP_VALIDATION_ERROR',
      message: `Source BOM validation failed: ${err.message}`
    });
  }
});

/**
 * POST /api/bom/alternatives
 * Fast lightweight lookup of BOM alternatives with header data (MAST + STKO, no STAS/STPO).
 */
router.post('/alternatives', requireAppPermission(['bom.display', 'bom.change', 'bom.create']), async (req, res) => {
  try {
    const { material, plant, bomUsage, skipCache } = req.body || {};
    const result = await rfcGetBomAlternatives({
      material,
      plant,
      bomUsage,
      skipCache: Boolean(skipCache),
      server: req.selectedServer
    });

    recordRouteAudit(req, {
      action: 'bom.alternatives',
      feature: 'bom',
      target: `${material}/${plant}`,
      status: result.success ? 'success' : 'failed',
      message: result.success ? 'BOM alternatives retrieved successfully' : (result.message || 'Alternatives lookup failed'),
      details: { material, plant, bomUsage }
    });

    if (!result.success && result.errorCode === 'BOM_NOT_FOUND') {
      return res.status(404).json(result);
    }
    return res.status(200).json(result);
  } catch (err) {
    recordRouteAudit(req, {
      action: 'bom.alternatives',
      feature: 'bom',
      target: req.body?.material ? `${req.body.material}/${req.body.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    if (err.code === 'INVALID_INPUT') {
      return res.status(400).json({
        success: false,
        code: 'INVALID_INPUT',
        message: err.message
      });
    }
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/read
 * Serves Single Level Display BOM for BOM Hierarchy Explorer.
 */
router.post('/read', requireAppPermission('bom.display'), async (req, res) => {
  try {
    const { material, plant, bomUsage, alternativeBom } = req.body || {};
    const result = await rfcGetBomDisplayData({
      material,
      plant,
      bomUsage,
      alternativeBom,
      multiLevel: false,
      server: req.selectedServer
    });

    recordRouteAudit(req, {
      action: 'bom.display',
      feature: 'bom',
      target: `${material}/${plant}`,
      status: result.success ? 'success' : 'failed',
      message: result.success ? 'BOM read successfully' : (result.message || 'BOM read failed'),
      details: { material, plant, bomUsage, alternativeBom, multiLevel: false }
    });

    if (!result.success && result.errorCode === 'BOM_NOT_FOUND') {
      return res.status(404).json(result);
    }
    return res.status(200).json(result);
  } catch (err) {
    recordRouteAudit(req, {
      action: 'bom.display',
      feature: 'bom',
      target: req.body?.material ? `${req.body.material}/${req.body.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/create
 * Creates a Material BOM via CSAP_MAT_BOM_CREATE (Requires read_write permission).
 */
router.post('/create', requireAppPermission('bom.create'), async (req, res) => {
  try {
    const { material, plant, bomUsage = '1', alternativeBom = '01', validFrom, components } = req.body || {};
    const serverId = req.selectedServer?.id || 'default';
    const userId = req.user?.id || req.user?.email || 'anonymous';

    const result = await bomLockService.withLock({
      server: req.selectedServer,
      serverId,
      material,
      plant,
      bomUsage,
      alternative: alternativeBom,
      userId
    }, async () => {
      return await rfcCreateBom({
        material,
        plant,
        bomUsage,
        alternativeBom,
        validFrom,
        components,
        server: req.selectedServer,
        user: req.user
      });
    });

    recordRouteAudit(req, {
      action: 'bom.create',
      feature: 'bom',
      target: `${material}/${plant}`,
      status: result.success ? 'success' : 'failed',
      message: result.message || (result.success ? 'BOM created successfully' : 'BOM creation failed'),
      details: { material, plant, bomUsage, alternativeBom, componentCount: components?.length || 0 }
    });

    if (result.success) {
      auditLogger.logAction({
        user: req.user.email,
        sapUsername: req.user.email,
        system: req.selectedServer?.name || 'SAP-BOM',
        actionType: 'create',
        entityKey: 'bom',
        recordId: `${material}/${plant}`,
        task: `Create BOM ${material} in plant ${plant}`,
        afterValues: { material, plant, bomUsage, alternativeBom, componentCount: components?.length || 0 }
      });
    }

    return res.status(200).json(result);
  } catch (err) {
    recordRouteAudit(req, {
      action: 'bom.create',
      feature: 'bom',
      target: req.body?.material ? `${req.body.material}/${req.body.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/change
 * Changes an existing Material BOM with automatic CS02 multi-step splitting.
 */
router.post('/change', requireAppPermission(['bom.change', 'bom.create']), async (req, res) => {
  try {
    const {
      material,
      plant,
      bomUsage = '1',
      alternativeBom = '1',
      changeNo,
      validFrom,
      header = {},
      items = [],
      retryPlan = null
    } = req.body || {};

    if (!material || !String(material).trim()) {
      return res.status(400).json({ error: 'Material number is required.', code: 'MISSING_FIELD' });
    }
    if (!plant || !String(plant).trim()) {
      return res.status(400).json({ error: 'Plant code is required.', code: 'MISSING_FIELD' });
    }

    const isMockSap = process.env.USE_MOCK_SAP === 'true';
    const hasHeaderChanges = Boolean(
      (header.baseQty !== undefined && header.baseQty !== null && String(header.baseQty).trim() !== '') ||
      (header.bomStatus !== undefined && header.bomStatus !== null && String(header.bomStatus).trim() !== '') ||
      (header.headerText !== undefined && header.headerText !== null && String(header.headerText).trim() !== '')
    );
    const hasItemChanges = Array.isArray(items) && items.length > 0;
    const hasRetryPlan = Boolean(retryPlan && Array.isArray(retryPlan.remainingSteps) && retryPlan.remainingSteps.length > 0);

    if (!hasHeaderChanges && !hasItemChanges && !hasRetryPlan) {
      return res.status(400).json({
        error: 'No changes detected. BOM remains unchanged.',
        code: 'NO_CHANGES'
      });
    }

    // Component validation before write: validate component materials and quantities > 0
    const itemsToValidate = hasRetryPlan
      ? retryPlan.remainingSteps.flatMap((s) => {
          const base = Array.isArray(s.items) ? s.items : [];
          if (s.deferredTarget?.edit) {
            return [...base, {
              changeType: 'CHANGE',
              component: s.deferredTarget.component,
              quantity: s.deferredTarget.edit.quantity
            }];
          }
          return base;
        })
      : (hasItemChanges ? items : []);

    if (itemsToValidate.length > 0) {
      const validationErrors = [];
      for (const itm of itemsToValidate) {
        const type = String(itm.changeType || '').toUpperCase();
        if (type === 'ADD' || type === 'CHANGE') {
          if (!itm.component || !String(itm.component).trim()) {
            validationErrors.push('Component material number is required.');
          }
          if (itm.quantity !== undefined && (isNaN(Number(itm.quantity)) || Number(itm.quantity) <= 0)) {
            validationErrors.push(`Component ${itm.component || ''}: Quantity must be greater than 0.`);
          }
          // Mock data only: these names stand in for unmaintained materials. On a real
          // SAP system, SAP itself reports materials that are not maintained in the plant.
          if (isMockSap && (String(itm.component).toUpperCase().includes('INVALID') || String(itm.component).toUpperCase().includes('NOT_MAINTAINED'))) {
            validationErrors.push(`Material ${itm.component} is not maintained in plant ${plant}.`);
          }
        }
      }
      if (validationErrors.length > 0) {
        return res.status(400).json({
          error: validationErrors.join(' | '),
          code: 'VALIDATION_ERROR',
          errors: validationErrors
        });
      }
    }

    const serverId = req.selectedServer?.id || 'default';
    const userId = req.user?.id || req.user?.email || 'anonymous';

    const result = await bomLockService.withLock({
      server: req.selectedServer,
      serverId,
      material,
      plant,
      bomUsage,
      alternative: alternativeBom,
      userId
    }, async () => {
      return await executePlannedBomChanges({
        material,
        plant,
        bomUsage,
        alternativeBom,
        changeNo,
        validFrom,
        header,
        items,
        retryPlan,
        server: req.selectedServer,
        user: req.user,
        // Test hooks are honoured only against mock SAP data, never on a real system
        ...(isMockSap ? {
          simulateOutcomeUnknown: Boolean(req.body.simulateOutcomeUnknown),
          simulateIncompatibleCall: Boolean(req.body.simulateIncompatibleCall),
          simulateSapBusinessError: req.body.simulateSapBusinessError,
          simulateStepFailureAt: req.body.simulateStepFailureAt
        } : {}),
        req
      });
    });

    const isSuccess = Boolean(result.success);
    const auditSteps = Array.isArray(result.steps)
      ? result.steps.map((s) => ({
          stepNumber: s.stepNumber,
          description: s.description,
          status: s.status,
          code: s.code || null,
          message: s.sapMessage || s.message || null
        }))
      : [];

    recordRouteAudit(req, {
      action: 'bom.change',
      feature: 'bom',
      target: `${material}/${plant}`,
      status: isSuccess ? 'success' : (result.code === 'WRITE_OUTCOME_UNKNOWN' ? 'unknown' : 'failed'),
      message: result.message || (isSuccess ? 'BOM changed successfully' : 'BOM change failed'),
      details: {
        material,
        plant,
        bomUsage,
        alternativeBom,
        partial: Boolean(result.partial),
        totalSteps: result.totalSteps || auditSteps.length,
        completedSteps: result.completedSteps || 0,
        steps: auditSteps,
        summary: result.summary
      }
    });

    if (isSuccess || result.partial) {
      auditLogger.logAction({
        user: req.user.email,
        sapUsername: req.user.email,
        system: req.selectedServer?.name || 'SAP-BOM',
        actionType: 'change',
        entityKey: 'bom',
        recordId: `${material}/${plant}`,
        task: result.partial
          ? `Change BOM ${material} in plant ${plant} (partial: ${result.completedSteps}/${result.totalSteps} steps)`
          : `Change BOM ${material} in plant ${plant}`,
        afterValues: {
          material,
          plant,
          bomUsage,
          alternativeBom,
          partial: Boolean(result.partial),
          steps: auditSteps,
          summary: result.summary
        }
      });
    }

    const statusCode = isSuccess
      ? 200
      : (result.partial
        ? 207
        : (result.code === 'WRITE_OUTCOME_UNKNOWN'
          ? 202
          : (result.code === 'BOM_LOCKED' ? 409 : 400)));
    return res.status(statusCode).json(result);
  } catch (err) {
    if (err.name === 'BomLockError' || err.code === 'BOM_LOCKED') {
      const isSapLock = String(err.message || '').includes('locked in SAP');
      return res.status(409).json({
        success: false,
        code: 'BOM_LOCKED',
        error: err.message,
        message: err.message,
        retryable: !isSapLock
      });
    }
    recordRouteAudit(req, {
      action: 'bom.change',
      feature: 'bom',
      target: req.body?.material ? `${req.body.material}/${req.body.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * GET /api/bom/variant-capability
 * Whether the selected server is a SAP Fashion system and which variant writers exist.
 * Writing variant data is not supported yet (canCopyVariants is always false).
 */
router.get('/variant-capability', requireAppPermission('bom.*'), async (req, res) => {
  try {
    const capability = await getVariantCapability(req.selectedServer, {
      user: req.user,
      refresh: req.query?.refresh === '1'
    });
    return res.status(200).json({ success: true, ...capability });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/variants
 * Read-only: variant (size/colour deviation quantity) rows of one BOM alternative.
 * Returns isFashion=false (and no rows) on systems without SAP Fashion Management.
 */
router.post('/variants', requireAppPermission('bom.display'), async (req, res) => {
  try {
    const { material, plant, bomUsage = '1', alternativeBom = '1' } = req.body || {};
    if (!material || !plant) {
      return res.status(400).json({ success: false, code: 'MISSING_FIELD', message: 'Material and plant are required.' });
    }
    const result = await readBomVariants({
      server: req.selectedServer,
      material,
      plant,
      bomUsage,
      alternative: alternativeBom,
      user: req.user
    });
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/variants/item-counts
 * Cheap count check per BOM alternative returning itemCounts by POSNR.
 */
router.post('/variants/item-counts', requireAppPermission(['bom.change', 'bom.display']), async (req, res) => {
  try {
    const { material, plant, bomUsage = '1', alternativeBom = '1' } = req.body || {};
    if (!material || !plant) {
      return res.status(400).json({ success: false, code: 'MISSING_FIELD', message: 'Material and plant are required.' });
    }
    const result = await getItemVariantCounts({
      server: req.selectedServer,
      material,
      plant,
      bomUsage,
      alternative: alternativeBom,
      user: req.user
    });
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/variants/header-check
 * Checks server variant support (FSH_BOM_VD + read/save functions) and whether header material has variants in SAP.
 */
router.post('/variants/header-check', requireAppPermission(['bom.create', 'bom.change', 'bom.display']), async (req, res) => {
  try {
    const { material, plant = '' } = req.body || {};
    if (!material || !String(material).trim()) {
      return res.status(400).json({ success: false, code: 'MISSING_FIELD', message: 'Material is required.' });
    }
    const result = await checkHeaderMaterialVariants({
      server: req.selectedServer,
      material,
      plant,
      user: req.user
    });
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/variants/matrix
 * Deviation quantity matrix of one BOM item (SAP "Deviation Quantity" screen):
 * component variants × header variants.
 */
router.post('/variants/matrix', requireAppPermission(['bom.create', 'bom.change', 'bom.display']), async (req, res) => {
  try {
    const { material, plant, bomUsage = '1', alternativeBom = '1', item, component, quantity, unit, skipStoredRows = false } = req.body || {};
    if (!material || !plant || !item) {
      return res.status(400).json({ success: false, code: 'MISSING_FIELD', message: 'Material, plant and item are required.' });
    }
    const matrix = await readVariantMatrix({
      server: req.selectedServer,
      material,
      plant,
      bomUsage,
      alternative: alternativeBom,
      item: String(item),
      component,
      quantity,
      unit,
      skipStoredRows: Boolean(skipStoredRows),
      user: req.user
    });
    return res.status(200).json({ success: true, ...matrix });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/variants/validate
 * Run test validation (IV_TEST='X') once per edited item before confirm.
 */
router.post('/variants/validate', requireAppPermission('bom.change'), async (req, res) => {
  try {
    const { material, plant, bomUsage = '1', alternativeBom = '1', items = [] } = req.body || {};
    if (!material || !plant) {
      return res.status(400).json({ success: false, code: 'MISSING_FIELD', message: 'Material and plant are required.' });
    }
    const result = await testSaveBomVariants({
      server: req.selectedServer,
      material,
      plant,
      bomUsage,
      alternative: alternativeBom,
      items,
      user: req.user
    });
    return res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/variants/save
 * Change BOM variant save: lock BOM, save once per edited item, read-back verification, audit log, release lock.
 */
router.post('/variants/save', requireAppPermission('bom.change'), async (req, res) => {
  try {
    const { material, plant, bomUsage = '1', alternativeBom = '1', items = [] } = req.body || {};
    if (!material || !plant || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, code: 'MISSING_FIELD', message: 'Material, plant and edited items are required.' });
    }
    const result = await saveBomVariants({
      server: req.selectedServer,
      material,
      plant,
      bomUsage,
      alternative: alternativeBom,
      items,
      user: req.user,
      req
    });

    recordRouteAudit(req, {
      action: 'bom.change_variants',
      feature: 'bom',
      target: `${material}/${plant}`,
      status: result.success ? (result.allSaved ? 'success' : 'partial') : 'failed',
      message: result.allSaved
        ? `Successfully saved variant deviation quantities for ${result.savedCount} item(s)`
        : `Variant deviation save: ${result.savedCount} saved, ${result.failedCount} failed`,
      details: {
        material,
        plant,
        bomUsage,
        alternativeBom,
        savedCount: result.savedCount,
        failedCount: result.failedCount,
        notAttemptedCount: result.notAttemptedCount
      }
    });

    const statusCode = result.success ? 200 : 400;
    return res.status(statusCode).json(result);
  } catch (err) {
    recordRouteAudit(req, {
      action: 'bom.change_variants',
      feature: 'bom',
      target: req.body?.material ? `${req.body.material}/${req.body.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/hierarchy
 * Serves Multi-Level component tree for BOM Hierarchy Explorer.
 */
router.post('/hierarchy', requireAppPermission('bom.display'), async (req, res) => {
  try {
    const { material, plant, bomUsage, alternativeBom } = req.body || {};
    const result = await rfcGetBomDisplayData({
      material,
      plant,
      bomUsage,
      alternativeBom,
      multiLevel: true,
      server: req.selectedServer
    });

    recordRouteAudit(req, {
      action: 'bom.display',
      feature: 'bom',
      target: `${material}/${plant}`,
      status: result.success ? 'success' : 'failed',
      message: result.success ? 'BOM hierarchy read successfully' : (result.message || 'BOM hierarchy read failed'),
      details: { material, plant, bomUsage, alternativeBom, multiLevel: true }
    });

    if (!result.success && result.errorCode === 'BOM_NOT_FOUND') {
      return res.status(404).json(result);
    }
    return res.status(200).json(result);
  } catch (err) {
    recordRouteAudit(req, {
      action: 'bom.display',
      feature: 'bom',
      target: req.body?.material ? `${req.body.material}/${req.body.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

// Reviewed proposals stay valid on the confirmation card for 5 minutes
const PROPOSAL_TTL_MS = 5 * 60 * 1000;

/**
 * POST /api/bom/copy/preview
 * Validates a single Copy BOM request (multi-level simulation in the target plant) and
 * returns the proposal for the confirmation card. Nothing is written to SAP and nothing
 * is kept on the server: confirming calls POST /api/bom/copy with the returned payload.
 */
router.post('/copy/preview', requireAppPermission('bom.copy'), async (req, res) => {
  try {
    const proposal = await buildCopyBomProposal({ params: req.body || {}, server: req.selectedServer });
    if (!proposal.ok) {
      return res.status(200).json({ success: false, message: proposal.message, code: 'COPY_NOT_POSSIBLE' });
    }
    // Variant data (Fashion deviation quantities) is not copied yet: say so before the user confirms
    if (!proposal.blocked) {
      const source = proposal.payload?.source || {};
      const variantWarning = await getCopyVariantWarning({
        server: req.selectedServer,
        sourceMaterial: source.material,
        sourcePlant: source.plant,
        sourceUsage: source.bomUsage,
        sourceAlternative: source.alternativeBom,
        user: req.user
      });
      if (variantWarning) proposal.preview.variantWarning = variantWarning;
    }
    return res.status(200).json({
      success: true,
      blocked: Boolean(proposal.blocked),
      message: proposal.blocked ? proposal.message : 'Review the copy below and confirm to run it in SAP.',
      proposedAction: {
        actionId: crypto.randomUUID(),
        type: 'copy_bom',
        entityKey: 'bom',
        summary: proposal.summary,
        preview: proposal.preview,
        payload: proposal.payload,
        expiresAt: Date.now() + PROPOSAL_TTL_MS
      }
    });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/delete/preview
 * Checks the BOM exists and returns the delete proposal for the confirmation card.
 * Confirming calls POST /api/bom/delete with the returned payload.
 */
router.post('/delete/preview', requireAppPermission('bom.delete'), async (req, res) => {
  try {
    const proposal = await buildDeleteBomProposal({ params: req.body || {}, server: req.selectedServer });
    if (!proposal.ok) {
      return res.status(200).json({ success: false, message: proposal.message, code: proposal.code || 'DELETE_NOT_POSSIBLE' });
    }
    return res.status(200).json({
      success: true,
      message: 'Please confirm the permanent deletion of this Bill of Materials.',
      proposedAction: {
        actionId: crypto.randomUUID(),
        type: 'delete_bom',
        entityKey: 'bom',
        summary: proposal.summary,
        preview: proposal.preview,
        payload: proposal.payload,
        riskLevel: 3,
        expiresAt: Date.now() + PROPOSAL_TTL_MS
      }
    });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/copy
 * Copies a BOM from source to target (Requires read_write permission).
 */
router.post('/copy', requireAppPermission('bom.copy'), async (req, res) => {
  try {
    const {
      sourceMaterial,
      sourcePlant,
      targetMaterial,
      targetPlant,
      bomUsage = '1',
      alternativeBom,
      sourceAlternative = '1',
      targetAlternative = '01',
      copyHierarchy = true
    } = req.body || {};

    const serverId = req.selectedServer?.id || 'default';
    const userId = req.user?.id || req.user?.email || 'anonymous';
    // Accept "2", "02" or a display value like "02 (next free)"; SAP needs the two-digit number
    const effTargetAlt = String(targetAlternative || alternativeBom || '01').match(/\b(\d{1,2})\b/)?.[1]?.padStart(2, '0') || '01';

    const result = await bomLockService.withLock({
      server: req.selectedServer,
      serverId,
      material: targetMaterial,
      plant: targetPlant,
      bomUsage,
      alternative: effTargetAlt,
      userId
    }, async () => {
      return await rfcCopyBom({
        sourceMaterial,
        sourcePlant,
        targetMaterial,
        targetPlant,
        bomUsage,
        alternativeBom,
        sourceAlternative,
        targetAlternative: effTargetAlt,
        copyHierarchy,
        server: req.selectedServer,
        user: req.user
      });
    });

    recordRouteAudit(req, {
      action: 'bom.copy',
      feature: 'bom',
      target: `${targetMaterial}/${targetPlant}`,
      status: result.success ? 'success' : 'failed',
      message: result.message || (result.success ? `Copied from ${sourceMaterial}(${sourcePlant})` : 'BOM copy failed'),
      details: {
        sourceMaterial,
        sourcePlant,
        targetMaterial,
        targetPlant,
        targetAlternative,
        copyHierarchy,
        ...(result.variantCopy ? { variantCopy: result.variantCopy } : {}),
        ...(result.variantWarning ? { variantWarning: result.variantWarning } : {})
      }
    });

    if (result.success) {
      auditLogger.logAction({
        user: req.user.email,
        sapUsername: req.user.email,
        system: req.selectedServer?.name || 'SAP-BOM',
        actionType: 'copy',
        entityKey: 'bom',
        recordId: `${targetMaterial}/${targetPlant}`,
        task: `Copy BOM from ${sourceMaterial}(${sourcePlant}) to ${targetMaterial}(${targetPlant})`,
        afterValues: {
          sourceMaterial,
          sourcePlant,
          targetMaterial,
          targetPlant,
          targetAlternative,
          ...(result.variantCopy ? { variantCopy: result.variantCopy } : {}),
          ...(result.variantWarning ? { variantWarning: result.variantWarning } : {})
        }
      });
    }

    return res.status(200).json(result);
  } catch (err) {
    recordRouteAudit(req, {
      action: 'bom.copy',
      feature: 'bom',
      target: req.body?.targetMaterial ? `${req.body.targetMaterial}/${req.body.targetPlant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/verify-copy
 * Reads created target hierarchy back from SAP and strictly verifies against source hierarchy.
 */
router.post('/verify-copy', requireAppPermission('bom.copy'), async (req, res) => {
  try {
    const {
      sourceMaterial,
      sourcePlant,
      sourceUsage,
      sourceAlternative,
      targetMaterial,
      targetPlant,
      targetUsage,
      targetAlternative
    } = req.body || {};

    const result = await verifyCopiedBomHierarchy({
      sourceMaterial,
      sourcePlant,
      sourceUsage,
      sourceAlternative,
      targetMaterial,
      targetPlant,
      targetUsage,
      targetAlternative,
      server: req.selectedServer,
      user: req.user,
      useCache: false,
      priority: RFC_PRIORITY.INTERACTIVE,
      timeoutMs: 120000
    });

    if (!result?.success || result?.status === 'FAILED') {
      console.error(`[bom/verify-copy] Verification status=${result?.status || 'FAILED'} for ${targetMaterial}/${targetPlant}/${targetAlternative}: ${result?.message || 'Unknown error'}`);
    }

    auditLogger.logAction({
      user: req.user?.email || 'SYSTEM',
      sapUsername: req.user?.email || 'SYSTEM',
      system: req.selectedServer?.name || 'SAP-BOM',
      actionType: 'verify_copy',
      entityKey: 'bom',
      recordId: `${targetMaterial}/${targetPlant}`,
      task: `Post-copy BOM hierarchy verification for ${targetMaterial} in plant ${targetPlant}`,
      result: result.status || (result.success ? 'SUCCESS' : 'FAILED'),
      afterValues: {
        sourceMaterial,
        sourcePlant,
        targetMaterial,
        targetPlant,
        rootAlternative: result.rootAlternative,
        bomsCreated: result.bomsCreated,
        totalComponents: result.totalComponents,
        verifiedCount: result.verification?.verifiedCount,
        totalCount: result.verification?.totalCount,
        status: result.status,
        message: result.message,
        differences: result.verification?.differences || []
      }
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error(`[bom/verify-copy] SAP verification error for ${req.body?.targetMaterial}/${req.body?.targetPlant}:`, err?.message || err);
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/delete
 * Deletes a BOM via CSAP_MAT_BOM_DELETE (Requires read_write permission).
 */
router.post('/delete', requireAppPermission('bom.delete'), async (req, res) => {
  try {
    const { material, plant, bomUsage = '1', alternativeBom = '1' } = req.body || {};
    const serverId = req.selectedServer?.id || 'default';
    const userId = req.user?.id || req.user?.email || 'anonymous';

    const result = await bomLockService.withLock({
      server: req.selectedServer,
      serverId,
      material,
      plant,
      bomUsage,
      alternative: alternativeBom,
      userId
    }, async () => {
      return await rfcDeleteBom({
        material,
        plant,
        bomUsage,
        alternativeBom,
        server: req.selectedServer,
        user: req.user
      });
    });

    recordRouteAudit(req, {
      action: 'bom.delete',
      feature: 'bom',
      target: `${material}/${plant}`,
      status: result.success ? 'success' : 'failed',
      message: result.message || (result.success ? 'BOM deleted successfully' : 'BOM deletion failed'),
      details: { material, plant, bomUsage, alternativeBom }
    });

    if (result.success) {
      auditLogger.logAction({
        user: req.user.email,
        sapUsername: req.user.email,
        system: req.selectedServer?.name || 'SAP-BOM',
        actionType: 'delete',
        entityKey: 'bom',
        recordId: `${material}/${plant}`,
        task: `Delete BOM ${material} in plant ${plant}`,
        afterValues: { material, plant, bomUsage, alternativeBom }
      });
    }

    return res.status(200).json(result);
  } catch (err) {
    recordRouteAudit(req, {
      action: 'bom.delete',
      feature: 'bom',
      target: req.body?.material ? `${req.body.material}/${req.body.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/batch-validate
 * Validates an array of BOM copy requests against SAP on permitted server.
 */
router.post('/batch-validate', requireAppPermission(['bom.validate', 'bom.copy']), async (req, res) => {
  try {
    const { items = [], copyHierarchy = true } = req.body || {};
    if (items.length > MAX_BOMS) {
      return res.status(400).json({
        success: false,
        code: 'BOM_LIMIT_EXCEEDED',
        message: `Request contains ${items.length} BOM copy rows, which exceeds the maximum limit of ${MAX_BOMS} BOMs. Please split into smaller batches.`
      });
    }
    const result = await rfcBatchValidateBoms(items, { copyHierarchy, server: req.selectedServer });
    return res.status(200).json(result);
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/batch-copy
 * Executes batch BOM copy sequentially (Requires read_write permission).
 */
router.post('/batch-copy', requireAppPermission('bom.copy'), async (req, res) => {
  try {
    const { items = [], skipErrors = true, copyHierarchy = true } = req.body || {};
    if (items.length > MAX_BOMS) {
      return res.status(400).json({
        success: false,
        code: 'BOM_LIMIT_EXCEEDED',
        message: `Request contains ${items.length} BOM copy rows, which exceeds the maximum limit of ${MAX_BOMS} BOMs. Please split into smaller batches.`
      });
    }
    const result = await rfcBatchCopyBoms(items, { skipErrors, copyHierarchy, server: req.selectedServer });

    const failedKeys = (result.results || [])
      .filter(r => !r.success)
      .slice(0, 5)
      .map(r => `${r.targetMaterial || r.sourceMaterial || 'unknown'}/${r.targetPlant || 'unknown'}`);
    recordRouteAudit(req, {
      action: 'bom.copy_bulk',
      feature: 'bom',
      target: `Batch-${items.length}`,
      status: result.success ? 'success' : 'failed',
      message: `Bulk BOM copy: ${result.successfulCount || 0} succeeded, ${result.failedCount || 0} failed`,
      details: {
        rows: items.length,
        succeeded: result.successfulCount || 0,
        failed: result.failedCount || 0,
        firstFailedKeys: failedKeys
      }
    });

    auditLogger.logAction({
      user: req.user.email,
      sapUsername: req.user.email,
      system: req.selectedServer?.name || 'SAP-BOM',
      actionType: 'batch_copy',
      entityKey: 'bom',
      recordId: `Batch-${items.length}`,
      task: `Batch copied ${items.length} BOMs`,
      afterValues: { total: items.length, successful: result.successfulCount || 0 }
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error('[bom.js] batch-copy error:', err.message);
    return res.status(500).json({
      success: false,
      message: `Batch copy failed: ${err.message}`
    });
  }
});

/**
 * GET /api/bom/template
 * Generates and downloads the official Excel template for Bulk BOM Copy.
 */
router.get('/template', requireAppPermission('bom.copy'), (req, res) => {
  try {
    const wb = XLSX.utils.book_new();
    const sampleData = [
      {
        'Source Material': 'A1BH0214C',
        'Source Plant': '1012',
        'Source BOM Usage': '1',
        'Source Alternative': '1',
        'Target Material': 'A1BH0214C',
        'Target Plant': '1001',
        'Target BOM Usage': '1',
        'Target Alternative': '12'
      },
      {
        'Source Material': 'A1BH0214C',
        'Source Plant': '1012',
        'Source BOM Usage': '1',
        'Source Alternative': '2',
        'Target Material': 'A1BH0214C',
        'Target Plant': '1001',
        'Target BOM Usage': '1',
        'Target Alternative': '13'
      }
    ];

    const ws = XLSX.utils.json_to_sheet(sampleData);
    ws['!cols'] = [
      { wch: 18 },
      { wch: 14 },
      { wch: 18 },
      { wch: 18 },
      { wch: 18 },
      { wch: 14 },
      { wch: 18 },
      { wch: 18 }
    ];

    XLSX.utils.book_append_sheet(wb, ws, 'BOM_Copy_Template');

    const instructionsData = [
      {
        'Column Name': 'Source Material',
        'Required / Optional': 'Required',
        'Default Value': 'None',
        'Description': 'Material number of the existing source BOM in SAP'
      },
      {
        'Column Name': 'Source Plant',
        'Required / Optional': 'Required',
        'Default Value': 'None',
        'Description': 'Plant code where the source BOM is located (e.g. 1012)'
      },
      {
        'Column Name': 'Target Plant',
        'Required / Optional': 'Required',
        'Default Value': 'None',
        'Description': 'Plant code where the new BOM will be copied (e.g. 1001)'
      },
      {
        'Column Name': 'Target Alternative',
        'Required / Optional': 'Required',
        'Default Value': 'None',
        'Description': 'Target alternative number (e.g. 02, 12)'
      },
      {
        'Column Name': 'Source BOM Usage',
        'Required / Optional': 'Optional',
        'Default Value': '1',
        'Description': 'Source BOM usage code (defaults to 1 = Production)'
      },
      {
        'Column Name': 'Source Alternative',
        'Required / Optional': 'Optional',
        'Default Value': '1',
        'Description': 'Source alternative number (defaults to 1 or lowest alternative)'
      },
      {
        'Column Name': 'Target Material',
        'Required / Optional': 'Optional',
        'Default Value': 'Source Material',
        'Description': 'Target material number (defaults to Source Material if empty)'
      },
      {
        'Column Name': 'Target BOM Usage',
        'Required / Optional': 'Optional',
        'Default Value': '1',
        'Description': 'Target BOM usage code (defaults to 1 = Production)'
      }
    ];

    const instructionsWs = XLSX.utils.json_to_sheet(instructionsData);
    instructionsWs['!cols'] = [
      { wch: 22 },
      { wch: 22 },
      { wch: 20 },
      { wch: 60 }
    ];
    XLSX.utils.book_append_sheet(wb, instructionsWs, 'Instructions');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', 'attachment; filename="BOM_Copy_Template.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return res.send(buffer);
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: `Failed to generate Excel template: ${err.message}`
    });
  }
});

// Short-lived download ticket map: ticketId -> { userId, serverId, expiresAt }
const downloadTickets = new Map();

/**
 * POST /api/bom/download-ticket
 * Generates a short-lived download ticket (60s) tied to the authenticated user and their selected server.
 */
router.post('/download-ticket', requireServerOwner, (req, res) => {
  const ticketId = crypto.randomUUID();
  downloadTickets.set(ticketId, {
    userId: req.user.id,
    serverId: req.selectedServer.id,
    expiresAt: Date.now() + 60 * 1000
  });
  return res.status(200).json({ success: true, ticket: ticketId });
});

/**
 * GET /api/bom/download/:ticket
 * Consumes a short-lived download ticket tied to user + server without requiring explicit header.
 */
router.get('/download/:ticket', (req, res) => {
  const ticket = downloadTickets.get(req.params.ticket);
  if (!ticket || Date.now() > ticket.expiresAt || (req.user && ticket.userId && req.user.id !== ticket.userId)) {
    if (ticket) downloadTickets.delete(req.params.ticket);
    return res.status(404).json({ error: 'Download ticket expired or invalid.' });
  }
  downloadTickets.delete(req.params.ticket);

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet([{ Sample: 'BOM_Item_Data' }]);
  XLSX.utils.book_append_sheet(wb, ws, 'Download');
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="BOM_Export.xlsx"');
  return res.send(buffer);
});

/**
 * POST /api/bom/template
 * Direct POST file download carrying explicit x-sap-server-id header.
 */
router.post('/template', requireServerOwner, (req, res) => {
  try {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([{ 'Source Material': 'A1BH0214C', 'Source Plant': '1012' }]);
    XLSX.utils.book_append_sheet(wb, ws, 'BOM_Copy_Template');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="BOM_Copy_Template.xlsx"');
    return res.send(buffer);
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});



/**
 * Helper to enforce PROD typing "CONFIRM" and non-empty business reason
 */
function checkProdConfirmation(req, res) {
  const env = String(req.selectedServer?.environment || '').toUpperCase();
  if (env === 'PROD' || env === 'PRODUCTION') {
    const { confirmText, reason } = req.body || {};
    if (confirmText !== 'CONFIRM') {
      res.status(400).json({
        success: false,
        message: 'Production execution requires typing CONFIRM in uppercase.'
      });
      return false;
    }
    if (!reason || !String(reason).trim()) {
      res.status(400).json({
        success: false,
        message: 'Production execution requires a valid business reason.'
      });
      return false;
    }
  }
  return true;
}

/**
 * POST /api/bom/create-preflight
 * Runs pre-flight validation on either uploaded spreadsheet or structured BOM payload.
 */
router.post('/create-preflight', requireAppPermission(['bom.validate', 'bom.create']), async (req, res) => {
  try {
    let bomsToValidate = [];
    let parseInfo = null;

    if (req.body.fileContent) {
      const raw = req.body.fileContent;
      const buffer = raw.startsWith('data:')
        ? Buffer.from(raw.split(',')[1], 'base64')
        : Buffer.from(raw, 'base64');
      parseInfo = parseBomSpreadsheet(buffer);
      if (parseInfo.errors && parseInfo.errors.length > 0 && parseInfo.boms.length === 0) {
        return res.status(400).json({
          success: false,
          message: parseInfo.errors.join(' | ')
        });
      }
      bomsToValidate = parseInfo.boms;
      // Zero-storage guarantee: clear buffer reference immediately
      parseInfo = null;
    } else if (Array.isArray(req.body.boms)) {
      bomsToValidate = req.body.boms;
    } else if (req.body.bom) {
      bomsToValidate = [req.body.bom];
    } else {
      return res.status(400).json({
        success: false,
        message: 'No file or BOM rows were received to validate. Upload the file again.'
      });
    }

    if (bomsToValidate.length > MAX_BOMS) {
      return res.status(400).json({
        success: false,
        code: 'BOM_LIMIT_EXCEEDED',
        message: `Uploaded file contains ${bomsToValidate.length} BOMs, which exceeds the maximum limit of ${MAX_BOMS} BOMs. Please split into smaller batches.`
      });
    }

    const preflightResult = await rfcPreflightCreateBoms({
      boms: bomsToValidate,
      server: req.selectedServer
    });

    return res.status(200).json({
      success: true,
      totalRows: parseInfo ? parseInfo.totalRows : bomsToValidate.reduce((acc, b) => acc + (b.components?.length || 1), 0),
      totalBoms: preflightResult.boms.length,
      readyCount: preflightResult.readyCount,
      skippedCount: preflightResult.skippedCount,
      invalidCount: preflightResult.invalidCount,
      boms: preflightResult.boms
    });
  } catch (err) {
    console.error('[bom.js] create-preflight error:', err.message);
    return res.status(500).json({
      success: false,
      message: `Validation could not be completed: ${err.message}`
    });
  }
});

/**
 * POST /api/bom/create-single
 * Creates a single BOM from user-supplied header and components (Requires read_write permission).
 */
router.post('/create-single', requireAppPermission('bom.create'), async (req, res) => {
  try {
    if (!checkProdConfirmation(req, res)) return;
    const { bom } = req.body || {};
    if (!bom) {
      return res.status(400).json({ success: false, message: 'BOM data is required.' });
    }
    const serverId = req.selectedServer?.id || 'default';
    const userId = req.user?.id || req.user?.email || 'anonymous';

    const rawAlt = String(bom.alternativeBom ?? '').trim();
    const lockAlt = rawAlt ? rawAlt.padStart(2, '0') : 'AUTO';

    const result = await bomLockService.withLock({
      server: req.selectedServer,
      serverId,
      material: bom.material,
      plant: bom.plant,
      bomUsage: bom.bomUsage || '1',
      alternative: lockAlt,
      userId
    }, async () => {
      return await createBomFromData({
        bom,
        server: req.selectedServer,
        user: req.user,
        source: 'single'
      });
    });

    const resolvedAlt = result.alternativeBom || (rawAlt ? rawAlt.padStart(2, '0') : '');
    const target = bom ? (resolvedAlt ? `${bom.material}/${bom.plant}/${resolvedAlt}` : `${bom.material}/${bom.plant}`) : 'unknown';
    recordRouteAudit(req, {
      action: 'bom.create',
      feature: 'bom',
      target,
      status: result.success ? 'success' : 'failed',
      message: result.message || (result.success ? 'BOM created successfully' : 'Failed to create BOM'),
      details: {
        material: bom?.material,
        plant: bom?.plant,
        bomUsage: bom?.bomUsage || '1',
        alternativeBom: resolvedAlt,
        componentCount: bom?.components?.length || 0,
        ...(result.variantResult ? { variantResult: result.variantResult } : {}),
        ...(result.variantWarning ? { variantWarning: result.variantWarning } : {})
      }
    });

    return res.status(200).json(result);
  } catch (err) {
    if (err.name === 'BomLockError' || err.code === 'BOM_LOCKED') {
      const isSapLock = String(err.message || '').includes('locked in SAP');
      return res.status(409).json({
        success: false,
        code: 'BOM_LOCKED',
        error: err.message,
        message: err.message,
        retryable: !isSapLock
      });
    }
    console.error('[bom.js] create-single error:', err.message);
    recordRouteAudit(req, {
      action: 'bom.create',
      feature: 'bom',
      target: req.body?.bom?.material ? `${req.body.bom.material}/${req.body.bom.plant || ''}` : 'unknown',
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * POST /api/bom/create-bulk
 * Executes bulk BOM creation sequentially (Requires read_write permission).
 */
router.post('/create-bulk', requireAppPermission('bom.create'), async (req, res) => {
  try {
    if (!checkProdConfirmation(req, res)) return;
    const { boms = [], fileName = '' } = req.body || {};
    if (!Array.isArray(boms) || boms.length === 0) {
      return res.status(400).json({ success: false, message: 'No BOMs provided for bulk creation.' });
    }
    if (boms.length > MAX_BOMS) {
      return res.status(400).json({
        success: false,
        code: 'BOM_LIMIT_EXCEEDED',
        message: `Request contains ${boms.length} BOMs, which exceeds the maximum limit of ${MAX_BOMS} BOMs. Please split into smaller batches.`
      });
    }
    const result = await rfcBatchCreateBoms({
      boms,
      server: req.selectedServer,
      user: req.user,
      fileName
    });

    const failedKeys = (result.results || [])
      .filter(r => !r.success)
      .slice(0, 5)
      .map(r => `${r.material || 'unknown'}/${r.plant || 'unknown'}`);
    recordRouteAudit(req, {
      action: 'bom.create_bulk',
      feature: 'bom',
      target: `Batch-${boms.length}`,
      status: result.success ? 'success' : 'failed',
      message: `Bulk BOM create: ${result.bomsCreated || 0} created, ${result.failedCount || 0} failed, ${result.skippedCount || 0} skipped`,
      details: {
        rows: boms.length,
        succeeded: result.bomsCreated || 0,
        failed: result.failedCount || 0,
        skipped: result.skippedCount || 0,
        firstFailedKeys: failedKeys
      }
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error('[bom.js] create-bulk error:', err.message);
    recordRouteAudit(req, {
      action: 'bom.create_bulk',
      feature: 'bom',
      target: `Batch-${req.body?.boms?.length || 0}`,
      status: 'failed',
      message: err.message
    });
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * GET /api/bom/create-template
 * Generates and downloads the official template for BOM Creation.
 */
router.get('/create-template', requireAppPermission('bom.create'), (req, res) => {
  try {
    const wb = XLSX.utils.book_new();
    const sampleRows = [
      {
        'Material': 'MAT_SAMPLE_01',
        'Plant': '1010',
        'Component': 'COMP_RAW_01',
        'Quantity': '10',
        'BOM Usage': '1',
        'Alternative BOM': '01',
        'Item Category': 'L',
        'Valid From': '19.10.2026',
        'Base Qty': '1',
        'BOM Status': '01',
        'Storage Location': '101A',
        'Alt Text': 'Production BOM Alternative 01',
        'Reference Number': 'REF-001',
        'Costing Relevancy': 'X',
        'Engineering': 'X',
        'Change No': ''
      },
      {
        'Material': 'MAT_SAMPLE_01',
        'Plant': '1010',
        'Component': 'COMP_RAW_02',
        'Quantity': '5',
        'BOM Usage': '1',
        'Alternative BOM': '01',
        'Item Category': 'L',
        'Valid From': '19.10.2026',
        'Base Qty': '1',
        'BOM Status': '01',
        'Storage Location': '101A',
        'Alt Text': 'Production BOM Alternative 01',
        'Reference Number': 'REF-002',
        'Costing Relevancy': 'X',
        'Engineering': 'X',
        'Change No': ''
      }
    ];

    const ws = XLSX.utils.json_to_sheet(sampleRows);
    ws['!cols'] = [
      { wch: 18 },
      { wch: 10 },
      { wch: 18 },
      { wch: 12 },
      { wch: 14 },
      { wch: 16 },
      { wch: 14 },
      { wch: 14 },
      { wch: 12 },
      { wch: 12 },
      { wch: 16 },
      { wch: 28 },
      { wch: 18 },
      { wch: 18 },
      { wch: 14 },
      { wch: 14 }
    ];

    XLSX.utils.book_append_sheet(wb, ws, 'Create_BOM_Template');

    const instructionsData = [
      {
        'Column Name': 'Material',
        'Required / Optional': 'Required',
        'Default Value': 'None',
        'Description': 'SAP Material Number for the header BOM'
      },
      {
        'Column Name': 'Plant',
        'Required / Optional': 'Required',
        'Default Value': 'None',
        'Description': '4-character SAP Plant code (e.g. 1010)'
      },
      {
        'Column Name': 'Component',
        'Required / Optional': 'Required',
        'Default Value': 'None',
        'Description': 'SAP Component / item material number'
      },
      {
        'Column Name': 'Quantity',
        'Required / Optional': 'Required',
        'Default Value': 'None',
        'Description': 'Component quantity per base unit (numeric, > 0)'
      },
      {
        'Column Name': 'BOM Usage',
        'Required / Optional': 'Optional',
        'Default Value': '1',
        'Description': 'SAP BOM usage code (1 = Production)'
      },
      {
        'Column Name': 'Alternative BOM',
        'Required / Optional': 'Optional',
        'Default Value': '01',
        'Description': '2-digit BOM alternative number (01 to 99)'
      },
      {
        'Column Name': 'Item Category',
        'Required / Optional': 'Optional',
        'Default Value': 'L',
        'Description': 'SAP BOM item category (L = Stock item)'
      },
      {
        'Column Name': 'Valid From',
        'Required / Optional': 'Optional',
        'Default Value': 'Today',
        'Description': 'Valid-from date in DD.MM.YYYY format'
      },
      {
        'Column Name': 'Base Qty',
        'Required / Optional': 'Optional',
        'Default Value': '1',
        'Description': 'Base quantity for the header BOM'
      },
      {
        'Column Name': 'BOM Status',
        'Required / Optional': 'Optional',
        'Default Value': '01',
        'Description': 'BOM header status code (01 = Active)'
      },
      {
        'Column Name': 'Storage Location',
        'Required / Optional': 'Optional',
        'Default Value': 'Empty',
        'Description': 'Issuing storage location (e.g. 101A)'
      },
      {
        'Column Name': 'Alt Text',
        'Required / Optional': 'Optional',
        'Default Value': 'Empty',
        'Description': 'Alternative BOM description text'
      },
      {
        'Column Name': 'Reference Number',
        'Required / Optional': 'Optional',
        'Default Value': 'Empty',
        'Description': 'Item reference note or drawing number (max 40 chars)'
      },
      {
        'Column Name': 'Costing Relevancy',
        'Required / Optional': 'Optional',
        'Default Value': 'Empty',
        'Description': 'Set to "X" if component is relevant for costing'
      },
      {
        'Column Name': 'Engineering',
        'Required / Optional': 'Optional',
        'Default Value': 'Empty',
        'Description': 'Set to "X" for engineering relevancy'
      },
      {
        'Column Name': 'Change No',
        'Required / Optional': 'Optional',
        'Default Value': 'Empty',
        'Description': 'SAP Engineering Change Order (ECO) number'
      }
    ];

    const instructionsWs = XLSX.utils.json_to_sheet(instructionsData);
    instructionsWs['!cols'] = [
      { wch: 20 },
      { wch: 22 },
      { wch: 18 },
      { wch: 55 }
    ];
    XLSX.utils.book_append_sheet(wb, instructionsWs, 'Instructions');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', 'attachment; filename="Create_BOM_Template.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return res.send(buffer);
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: `Failed to generate Excel template: ${err.message}`
    });
  }
});



// =========================================================================
// BACKGROUND JOB ENDPOINTS (Safe Bulk Processing for Hundreds of BOMs)
// =========================================================================

/**
 * POST /api/bom/jobs/start
 * Starts an asynchronous background job for Bulk Create/Copy BOM (Pre-flight, Validation, or Execution).
 * Returns immediately with { jobId } so the client can poll progress.
 */
router.post('/jobs/start', parseJobsStartBody, requireAppPermission((req) => {
  const type = String(req.body?.type || '').toLowerCase();
  if (type.startsWith('copy')) return 'bom.copy';
  if (type.startsWith('create')) return 'bom.create';
  if (type.startsWith('validate')) return 'bom.validate';
  return ['bom.create', 'bom.copy', 'bom.validate'];
}), async (req, res, next) => {
  const { type } = req.body || {};
  const isWriteAction = type === 'create_bulk' || type === 'copy_bulk';

  try {
    if (isWriteAction && !checkProdConfirmation(req, res)) {
      return;
    }

    const {
      items = [],
      boms = [],
      fileName = '',
      copyHierarchy = true,
      skipErrors = true
    } = req.body || {};

    const jobItems = Array.isArray(items) && items.length > 0
      ? items
      : Array.isArray(boms)
      ? boms
      : [];

    if (jobItems.length === 0) {
      return res.status(400).json({
        success: false,
        code: 'EMPTY_PAYLOAD',
        message: 'No BOM items provided. Bulk jobs accept parsed rows only (items or boms array).'
      });
    }

    const startResult = await bomJobManager.startJob({
      type,
      user: req.user,
      server: req.selectedServer,
      items: jobItems,
      fileName,
      options: { copyHierarchy, skipErrors }
    });

    return res.status(202).json(startResult);
  } catch (err) {
    if (err.code === 'ACTIVE_JOB_EXISTS') {
      return res.status(409).json({
        success: false,
        code: 'ACTIVE_JOB_EXISTS',
        message: err.message,
        activeJobId: err.activeJobId
      });
    }
    if (err.code === 'BOM_LIMIT_EXCEEDED') {
      return res.status(400).json({
        success: false,
        code: 'BOM_LIMIT_EXCEEDED',
        message: err.message,
        limit: err.limit,
        actual: err.actual
      });
    }
    if (err.code === 'EMPTY_PAYLOAD' || err.code === 'PARSE_ERROR') {
      return res.status(400).json({
        success: false,
        message: err.message
      });
    }
    console.error('[bom.js] jobs/start error:', err);
    return res.status(500).json({
      success: false,
      message: `Failed to initialize background job: ${err.message}`
    });
  }
});

/**
 * GET /api/bom/jobs/active
 * Checks if the current user has an active job running on the selected server.
 */
router.get('/jobs/active', requireAppPermission(['bom.create', 'bom.copy', 'bom.validate']), (req, res) => {
  try {
    const active = bomJobManager.getActiveJob(req.user?.id || req.user?.email, req.selectedServer);
    return res.status(200).json({
      success: true,
      hasActiveJob: Boolean(active),
      job: active
    });
  } catch (err) {
    return sendFriendlyError(res, req, err, { source: 'sap' });
  }
});

/**
 * GET /api/bom/jobs
 * Lists jobs for the requesting user (or all jobs for admin).
 */
router.get('/jobs', requireAppPermission(['bom.create', 'bom.copy', 'bom.validate']), async (req, res) => {
  try {
    const jobs = await bomJobManager.listJobs(req.user, { serverId: req.selectedServer?.id });

    // ?summary=1 returns a short list without per-row results or input (used by Home).
    if (req.query?.summary === '1') {
      const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 5));
      const summaries = jobs.slice(0, limit).map((j) => ({
        jobId: j.jobId,
        type: j.type,
        status: j.status,
        total: j.total,
        processed: j.processed,
        successCount: j.successCount,
        failedCount: j.failedCount,
        createdAt: j.createdAt,
        completedAt: j.completedAt
      }));
      return res.status(200).json({ success: true, jobs: summaries });
    }

    return res.status(200).json({
      success: true,
      jobs
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
});

/**
 * GET /api/bom/jobs/:jobId
 * Returns the status, progress counters, current BOM, and per-BOM results.
 * Returns 404 for jobs the user may not see or if server access is denied.
 */
router.get('/jobs/:jobId', requireAppPermission(['bom.create', 'bom.copy', 'bom.validate']), async (req, res) => {
  try {
    const job = await bomJobManager.getJob(req.params.jobId, req.user);
    if (!job) {
      return res.status(404).json({
        success: false,
        message: `Job ${req.params.jobId} not found.`
      });
    }

    // Verify job's server matches user's allowed servers (admin bypass)
    if (req.user?.role !== 'admin' && job.serverId) {
      const accessCheck = await supabaseService.checkUserServerAccess(
        req.user.id,
        job.serverId,
        req.user.role
      );
      if (!accessCheck?.permitted) {
        return res.status(404).json({
          success: false,
          message: `Job ${req.params.jobId} not found.`
        });
      }
    }

    return res.status(200).json({
      success: true,
      job
    });
  } catch (err) {
    if (err.code === 'NOT_FOUND' || err.status === 404 || err.code === 'FORBIDDEN') {
      return res.status(404).json({
        success: false,
        message: `Job ${req.params.jobId} not found.`
      });
    }
    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
});

/**
 * POST /api/bom/jobs/:jobId/cancel
 * Requests cancellation of a running background job.
 * Returns 404 for jobs the user may not see or if server access is denied.
 */
router.post('/jobs/:jobId/cancel', requireAppPermission(['bom.create', 'bom.copy', 'bom.validate']), async (req, res) => {
  try {
    const targetJob = await bomJobManager.getJob(req.params.jobId, req.user);
    if (!targetJob) {
      return res.status(404).json({
        success: false,
        message: `Job ${req.params.jobId} not found.`
      });
    }

    // Verify job's server matches user's allowed servers (admin bypass)
    if (req.user?.role !== 'admin' && targetJob.serverId) {
      const accessCheck = await supabaseService.checkUserServerAccess(
        req.user.id,
        targetJob.serverId,
        req.user.role
      );
      if (!accessCheck?.permitted) {
        return res.status(404).json({
          success: false,
          message: `Job ${req.params.jobId} not found.`
        });
      }
    }

    const cancelResult = await bomJobManager.cancelJob(
      req.params.jobId,
      req.user
    );
    if (!cancelResult.success) {
      const status = cancelResult.status || (cancelResult.message?.includes('not found') ? 404 : 400);
      return res.status(status).json(cancelResult);
    }
    return res.status(200).json(cancelResult);
  } catch (err) {
    if (err.code === 'NOT_FOUND' || err.status === 404 || err.code === 'FORBIDDEN') {
      return res.status(404).json({
        success: false,
        message: `Job ${req.params.jobId} not found.`
      });
    }
    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
});

export default router;
