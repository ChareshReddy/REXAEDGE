import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { supabaseService } from '../services/supabaseClient.js';
import { encryptPassword } from '../utils/crypto.js';
import { removePool } from '../services/sapConnectionPool.js';
import { auditLogger } from '../services/auditLog.js';
import { recordRouteAudit } from '../utils/auditHelper.js';
import { getServerHealth } from '../services/serverHealthService.js';
import { bomJobManager } from '../services/bomJobManager.js';
import {
  isAdminManagedServer,
  normalizeEnvironmentForDb,
  mapDbEnvToUiType,
  stripServerSecrets,
  validateServerInput,
  validateAllowlistAndConnection,
  executeConnectionTest
} from '../services/serverValidation.js';

export { normalizeEnvironmentForDb, mapDbEnvToUiType };

const router = express.Router();

async function findAccessibleServer(user, serverId) {
  const server = await supabaseService.getServerById(String(serverId));
  if (!server) return { server: null, isOwner: false, isAssigned: false };
  const isAdminSrv = isAdminManagedServer(server);
  if (!isAdminSrv) {
    if (server.owner_id && server.owner_id === user.id) {
      return { server, isOwner: true, isAssigned: false };
    }
    return { server: null, isOwner: false, isAssigned: false };
  }
  if (user.role === 'admin') {
    const isAssigned = await supabaseService.isUserAssignedToServer(user.id, server.id);
    return { server, isOwner: false, isAssigned };
  }
  const isAssigned = await supabaseService.isUserAssignedToServer(user.id, server.id);
  if (isAssigned) {
    return { server, isOwner: false, isAssigned: true };
  }
  return { server: null, isOwner: false, isAssigned: false };
}

function formatAccessibleServer(s, { isOwner, isAssigned, isDefault, role }) {
  const base = stripServerSecrets(s);
  const health = getServerHealth(s.id);
  const isAdminSrv = isAdminManagedServer(s);
  return {
    ...base,
    owner_type: isAdminSrv ? 'admin' : 'user',
    assigned_by_admin: Boolean(isAdminSrv && isAssigned),
    access_role: isOwner ? 'owner' : (isAssigned ? 'assigned' : (role === 'admin' ? 'admin' : 'none')),
    can_edit: Boolean(isOwner),
    can_delete: Boolean(isOwner),
    runs_as_sap_user: base.sap_username || null,
    is_default: Boolean(isDefault),
    health_status: s.is_disabled ? 'disabled' : health.status,
    circuit_breaker: health.circuit_breaker,
    last_checked: health.last_checked,
    last_error: s.is_disabled ? 'This SAP server is disabled.' : health.last_error,
    last_code: s.is_disabled ? 'SERVER_DISABLED' : (health.last_code || null)
  };
}

/**
 * GET /api/servers
 * Lists all SAP servers accessible to the user (own + admin-assigned).
 */
router.get('/', requireAuth, async (req, res) => {
  try {
    const { entries, defaultServerId } = await supabaseService.getAccessibleServersForUser(req.user.id, req.user.role);
    const activeEntries = (entries || []).filter(({ server: s }) => s && !s.is_disabled && s.is_active !== false);
    const resolvedDefaultId =
      (defaultServerId && activeEntries.some(({ server: s }) => s.id === defaultServerId))
        ? defaultServerId
        : (
            activeEntries.find(({ server: s, assignment: a }) => (isAdminManagedServer(s) ? a?.is_default : s.is_default))?.server?.id ||
            activeEntries[0]?.server?.id ||
            null
          );

    const sanitized = (entries || []).map(({ server: s, assignment }) => {
      const isAdminSrv = isAdminManagedServer(s);
      const isOwner = !isAdminSrv && s.owner_id === req.user.id;
      const isAssigned = isAdminSrv && Boolean(assignment);
      return formatAccessibleServer(s, {
        isOwner,
        isAssigned,
        isDefault: Boolean(resolvedDefaultId && s.id === resolvedDefaultId),
        role: req.user.role
      });
    });

    return res.status(200).json({ success: true, servers: sanitized });
  } catch (err) {
    if (err.code === 'DB_TIMEOUT') {
      return res.status(504).json({ error: 'The database is slow right now. Please try again.', code: 'DB_TIMEOUT' });
    }
    console.error('[Servers] Error listing servers:', err.message);
    return res.status(500).json({ error: 'Failed to retrieve servers.' });
  }
});

/**
 * POST /api/servers
 * Creates a new user-owned SAP server.
 */
router.post('/', requireAuth, async (req, res) => {
  try {
    const existingOwned = await supabaseService.getUserOwnedServers(req.user.id);
    if ((existingOwned || []).length >= 5) {
      return res.status(400).json({
        error: 'Maximum 5 servers per user allowed.',
        code: 'LIMIT_EXCEEDED'
      });
    }

    const parsed = validateServerInput(req.body, {
      existing: null,
      existingServersInScope: existingOwned,
      isAdminScope: false
    });
    if (parsed.error) {
      return res.status(parsed.error.status).json({ error: parsed.error.message, code: parsed.error.code });
    }

    const [allowlist, adminSettings] = await Promise.all([
      supabaseService.getAllowlist(),
      supabaseService.getAdminSettings()
    ]);

    const envCheck = await validateAllowlistAndConnection({
      body: req.body,
      allowlist,
      adminSettings,
      targetHost: parsed.targetHost,
      effectiveRouter: parsed.effectiveRouter,
      effectiveSysnr: parsed.effectiveSysnr,
      effectiveClient: parsed.effectiveClient,
      effectiveSapUser: parsed.effectiveSapUser,
      effectiveSapPassword: req.body?.sap_password,
      effectiveGwserv: parsed.effectiveGwserv,
      requireConnectionTest: true
    });
    if (envCheck.error) {
      return res.status(envCheck.error.status).json({ error: envCheck.error.message, code: envCheck.error.code });
    }

    const sapPassword = req.body?.sap_password;
    let encryptedPassword = null;
    if (sapPassword && String(sapPassword).trim()) {
      encryptedPassword = encryptPassword(String(sapPassword));
    }

    const newServerData = {
      ...parsed.values,
      environment: envCheck.dbEnvironment,
      sap_password_encrypted: encryptedPassword,
      owner_type: 'user',
      owner_id: req.user.id,
      created_by: req.user.id
    };

    const { data: created, error } = await supabaseService.createUserServer(newServerData, req.user.id);
    if (error) {
      return res.status(400).json({ error: error.message || 'Failed to create server.' });
    }

    auditLogger.logAction({
      user: req.user.email,
      sapUsername: req.user.email,
      actionType: 'server_add',
      recordId: created.id,
      afterValues: {
        id: created.id,
        name: created.name,
        ashost: created.ashost,
        environment: created.environment,
        owner_type: 'user'
      },
      task: `Created SAP server ${created.name}`,
      reason: 'User created server'
    });

    recordRouteAudit(req, {
      action: 'server.add',
      feature: 'servers',
      target: created.id,
      status: 'success',
      message: `User created SAP server ${created.name}`,
      details: {
        serverId: created.id,
        serverName: created.name,
        ownerId: req.user.id,
        ownerEmail: req.user.email,
        ownerType: 'user'
      }
    });

    return res.status(201).json({
      success: true,
      server: formatAccessibleServer(created, {
        isOwner: true,
        isAssigned: false,
        isDefault: Boolean(created.is_default),
        role: req.user.role
      })
    });
  } catch (err) {
    console.error('[Servers] Error creating server:', err.message);
    return res.status(500).json({ error: 'Failed to create server.' });
  }
});

/**
 * GET /api/servers/:id
 * Retrieves server details accessible to user (own or assigned).
 */
router.get('/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const access = await findAccessibleServer(req.user, id);
    if (!access.server) {
      return res.status(404).json({ error: 'Server not found.', code: 'SERVER_NOT_FOUND' });
    }
    return res.status(200).json({
      success: true,
      server: formatAccessibleServer(access.server, {
        isOwner: access.isOwner,
        isAssigned: access.isAssigned,
        isDefault: Boolean(access.server.is_default),
        role: req.user.role
      })
    });
  } catch (err) {
    console.error('[Servers] Error getting server:', err.message);
    return res.status(500).json({ error: 'Failed to get server details.' });
  }
});

/**
 * PUT /api/servers/:id
 * Edits a user-owned SAP server ONLY. Assigned users get 403. Foreign users get 404.
 */
router.put('/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const access = await findAccessibleServer(req.user, id);
    if (!access.server) {
      return res.status(404).json({ error: 'Server not found.', code: 'SERVER_NOT_FOUND' });
    }
    if (!access.isOwner) {
      return res.status(403).json({
        error: 'Assigned servers are read-only. Only administrators can modify admin-managed servers.',
        code: 'ASSIGNED_SERVER_READ_ONLY'
      });
    }

    const existingOwned = await supabaseService.getUserOwnedServers(req.user.id);
    const parsed = validateServerInput(req.body, {
      existing: access.server,
      existingServersInScope: existingOwned,
      isAdminScope: false
    });
    if (parsed.error) {
      return res.status(parsed.error.status).json({ error: parsed.error.message, code: parsed.error.code });
    }

    const allowlist = await supabaseService.getAllowlist();
    const envCheck = await validateAllowlistAndConnection({
      body: req.body,
      allowlist,
      targetHost: parsed.targetHost,
      effectiveRouter: parsed.effectiveRouter,
      effectiveSysnr: parsed.effectiveSysnr,
      effectiveClient: parsed.effectiveClient,
      effectiveSapUser: parsed.effectiveSapUser,
      effectiveGwserv: parsed.effectiveGwserv,
      requireConnectionTest: false
    });
    if (envCheck.error) {
      return res.status(envCheck.error.status).json({ error: envCheck.error.message, code: envCheck.error.code });
    }

    const updatePayload = {
      ...parsed.values,
      environment: envCheck.dbEnvironment
    };

    const sapPassword = req.body?.sap_password;
    if (sapPassword && String(sapPassword).trim()) {
      updatePayload.sap_password_encrypted = encryptPassword(String(sapPassword));
    }

    const { data: updated, error } = await supabaseService.updateUserServer(id, req.user.id, updatePayload);
    if (error) {
      return res.status(400).json({ error: error.message || 'Failed to update server.' });
    }

    await removePool(id);

    auditLogger.logAction({
      user: req.user.email,
      sapUsername: req.user.email,
      actionType: 'server_edit',
      recordId: id,
      afterValues: {
        id,
        name: updated.name,
        ashost: updated.ashost,
        environment: updated.environment
      },
      task: `Updated SAP server ${updated.name}`,
      reason: 'User updated server'
    });

    recordRouteAudit(req, {
      action: 'server.edit',
      feature: 'servers',
      target: id,
      status: 'success',
      message: `User updated SAP server ${updated.name}`,
      details: {
        serverId: id,
        serverName: updated.name,
        ownerId: req.user.id,
        ownerEmail: req.user.email
      }
    });

    return res.status(200).json({
      success: true,
      server: formatAccessibleServer(updated, {
        isOwner: true,
        isAssigned: false,
        isDefault: Boolean(updated.is_default),
        role: req.user.role
      })
    });
  } catch (err) {
    console.error('[Servers] Error updating server:', err.message);
    return res.status(500).json({ error: 'Failed to update server.' });
  }
});

/**
 * DELETE /api/servers/:id
 * Deletes a user-owned SAP server ONLY (blocked if running background jobs exist).
 */
router.delete('/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const access = await findAccessibleServer(req.user, id);
    if (!access.server) {
      return res.status(404).json({ error: 'Server not found.', code: 'SERVER_NOT_FOUND' });
    }
    if (!access.isOwner) {
      return res.status(403).json({
        error: 'Assigned servers cannot be deleted by users.',
        code: 'ASSIGNED_SERVER_READ_ONLY'
      });
    }

    const activeJobs = await bomJobManager.getActiveJobsForServer(id);
    if (activeJobs.length > 0) {
      return res.status(409).json({
        error: `Cannot delete server "${access.server.name}" while ${activeJobs.length} background job(s) are running or queued.`,
        code: 'SERVER_HAS_RUNNING_JOBS',
        runningJobsCount: activeJobs.length
      });
    }

    await removePool(id);

    const { error } = await supabaseService.deleteUserServer(id, req.user.id);
    if (error) {
      return res.status(400).json({ error: error.message || 'Failed to delete server.' });
    }

    auditLogger.logAction({
      user: req.user.email,
      sapUsername: req.user.email,
      actionType: 'server_delete',
      recordId: id,
      task: `Deleted SAP server ${access.server.name}`,
      reason: 'User deleted server'
    });

    recordRouteAudit(req, {
      action: 'server.delete',
      feature: 'servers',
      target: id,
      status: 'success',
      message: `User deleted SAP server ${access.server.name}`,
      details: {
        serverId: id,
        serverName: access.server.name,
        ownerId: req.user.id,
        ownerEmail: req.user.email
      }
    });

    return res.status(200).json({ success: true, message: 'Server deleted successfully.' });
  } catch (err) {
    console.error('[Servers] Error deleting server:', err.message);
    return res.status(500).json({ error: 'Failed to delete server.' });
  }
});

/**
 * POST /api/servers/:id/default
 * Sets an accessible server (owned or assigned) as the user's personal default.
 */
router.post('/:id/default', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const { data: updated, error } = await supabaseService.setUserDefaultServer(id, req.user.id, req.user.role);
    if (error) {
      return res.status(404).json({ error: error.message || 'Server not found.', code: 'SERVER_NOT_FOUND' });
    }

    auditLogger.logAction({
      user: req.user.email,
      sapUsername: req.user.email,
      actionType: 'server_set_default',
      recordId: id,
      task: `Set default SAP server ${updated.name}`,
      reason: 'User set default server'
    });

    return res.status(200).json({
      success: true,
      server: formatAccessibleServer(updated, {
        isOwner: !isAdminManagedServer(updated) && updated.owner_id === req.user.id,
        isAssigned: isAdminManagedServer(updated),
        isDefault: true,
        role: req.user.role
      })
    });
  } catch (err) {
    console.error('[Servers] Error setting default server:', err.message);
    return res.status(500).json({ error: 'Failed to set default server.' });
  }
});

/**
 * POST /api/servers/test (and /test-connection, /:id/test)
 */
async function handleUserTestConnection(req, res) {
  const { id } = req.params;
  if (id) {
    const access = await findAccessibleServer(req.user, id);
    if (!access.server) {
      return res.status(404).json({ error: 'Server not found.', code: 'SERVER_NOT_FOUND' });
    }
    const overrideFields = ['ashost', 'host', 'sysnr', 'client', 'router', 'saprouter', 'gwserv', 'sap_username', 'sap_password', 'lang'];
    const hasOverrideAttempt = req.body && typeof req.body === 'object' &&
      overrideFields.some((k) => req.body[k] !== undefined && String(req.body[k]).trim() !== '');
    if (!access.isOwner && hasOverrideAttempt) {
      return res.status(403).json({
        error: 'Assigned servers cannot be tested with custom connection overrides.',
        code: 'ASSIGNED_SERVER_READ_ONLY'
      });
    }
    return executeConnectionTest(req, res, {
      existingServer: access.server,
      allowBodyOverrides: access.isOwner
    });
  }
  return executeConnectionTest(req, res, { existingServer: null, allowBodyOverrides: true });
}

router.post('/test', requireAuth, handleUserTestConnection);
router.post('/test-connection', requireAuth, handleUserTestConnection);
router.post('/:id/test', requireAuth, handleUserTestConnection);

export default router;
