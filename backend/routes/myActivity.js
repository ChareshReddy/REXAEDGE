import express from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import { queryAuditLogs } from '../services/logService.js';

const router = express.Router();

const myActivityRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many activity requests. Please slow down.'
  }
});

// Only the columns a user needs to read their own trail. IP, user agent,
// request id and raw details stay admin-only.
const OWN_ACTIVITY_COLUMNS = 'id, created_at, action, feature, server_id, server_name, target, status, message, duration_ms';

const ALLOWED_STATUSES = new Set(['success', 'failed']);

// Strip characters that carry meaning in PostgREST filter syntax before the
// value is placed inside an or() expression.
export function sanitizeSearchTerm(value) {
  return String(value || '')
    .replace(/[,()*%\\:"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

router.use(requireAuth);
router.use(myActivityRateLimiter);

/**
 * GET /api/me/activity
 * Paginated audit trail of the signed-in user's own actions.
 * The user filter always comes from the session, never from the query string.
 */
router.get('/', async (req, res) => {
  try {
    const { page = 1, pageSize = 25, status, feature, serverId, startDate, endDate, q } = req.query || {};

    const result = await queryAuditLogs({
      page,
      pageSize,
      minPageSize: 5,
      userId: req.user.id,
      status: ALLOWED_STATUSES.has(status) ? status : undefined,
      feature: feature ? String(feature).slice(0, 40) : undefined,
      serverId: serverId ? String(serverId).slice(0, 64) : undefined,
      startDate,
      endDate,
      q: sanitizeSearchTerm(q) || undefined,
      columns: OWN_ACTIVITY_COLUMNS
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error('[MyActivity] Error querying own activity:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Could not load your activity. Please try again.'
    });
  }
});

export default router;
