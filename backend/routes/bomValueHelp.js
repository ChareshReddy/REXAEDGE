import express from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireModuleAccess, requireAppPermission } from '../middleware/auth.js';
import { requireServerOwner } from '../middleware/serverOwnership.js';
import { MODULE_KEYS } from '../config/modules.js';
import { lookupGenericValueHelp, VALUE_HELP_CONFIGS } from '../services/genericValueHelpService.js';
import { sendFriendlyError } from '../utils/friendlyError.js';

export function createValueHelpRouter(fieldKey) {
  const cfg = VALUE_HELP_CONFIGS[fieldKey];
  if (!cfg) {
    throw new Error(`Unsupported value-help field key: ${fieldKey}`);
  }

  const router = express.Router();
  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: `Too many ${cfg.title} requests. Please slow down.`
    }
  });

  router.use(requireAuth);
  router.use(requireServerOwner);
  router.use(requireModuleAccess(MODULE_KEYS.BOM));
  router.use(requireAppPermission('bom.*'));

  router.get('/', limiter, async (req, res) => {
    const abortController = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    try {
      const { lang, refresh } = req.query || {};
      const result = await lookupGenericValueHelp({
        fieldKey,
        server: req.selectedServer,
        lang: lang || req.headers['accept-language'],
        refresh,
        signal: abortController.signal
      });
      return res.status(200).json(result);
    } catch (err) {
      if (err.name === 'AbortError' || req.destroyed || res.writableEnded) {
        return;
      }
      return sendFriendlyError(res, req, err, { source: 'sap' });
    }
  });

  return router;
}
