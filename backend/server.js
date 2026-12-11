import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import authRoutes from './routes/auth.js';
import businessPartnerRoutes from './routes/businessPartners.js';
import entitiesRoutes from './routes/entities.js';
import debugRoutes from './routes/debug.js';
import knowledgeBaseRoutes from './routes/knowledgeBase.js';
import bomRoutes from './routes/bom.js';
import sapRoutes from './routes/sap.js';
import materialsRoutes from './routes/materials.js';
import plantRoutes from './routes/plants.js';
import storageLocationRoutes from './routes/storageLocations.js';
import bomUsagesRoutes from './routes/bomUsages.js';
import { createValueHelpRouter } from './routes/bomValueHelp.js';
import serverRoutes from './routes/servers.js';
import adminRoutes from './routes/admin.js';
import adminLogsRoutes from './routes/adminLogs.js';
import clientLogsRoutes from './routes/clientLogs.js';
import myActivityRoutes from './routes/myActivity.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { recordRouteError } from './utils/auditHelper.js';
import { sendFriendlyError } from './utils/friendlyError.js';
import { requireAuth } from './middleware/auth.js';
import { requireServerOwner } from './middleware/serverOwnership.js';
import { supabaseService, verifyDatabaseConfiguration, warmupDatabaseConnection, measureSupabaseLatency } from './services/supabaseClient.js';
import { bomJobManager } from './services/bomJobManager.js';
import dns from 'dns';
import crypto from 'crypto';

// Ensure IPv4 resolution takes precedence to avoid dual-stack/IPv6 lookup delays
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}
import { enforceHttps, safeLogger } from './middleware/security.js';
import { listSystems, DEFAULT_SYSTEM, getSystemConfig } from './config/systemRegistry.js';
import { validateEncryptionKey } from './utils/crypto.js';
import { MODULE_REGISTRY, ALL_BOM_APPS } from './config/modules.js';

// Load environment configuration
const __serverDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__serverDir, '.env') });
// Never fall back to a key that ships with the code: saved SAP passwords would be
// readable by anyone with the source. Automated tests get a throwaway random key;
// every other environment must set ENCRYPTION_KEY or startup stops below.
if (!process.env.ENCRYPTION_KEY && process.env.NODE_ENV === 'test') {
  process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
}

// Security startup check: Validate AES-256-GCM encryption key is configured
validateEncryptionKey(true);

// Database startup check: Verify Supabase configuration outside of test mode
try {
  verifyDatabaseConfiguration();
} catch (err) {
  console.error('Fatal database startup error:', err.message);
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 5000;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost';

// Trust proxy for secure cookies and rate-limiting when behind reverse proxy
app.set('trust proxy', 1);

// Middleware
app.use(requestIdMiddleware);
app.use(enforceHttps);
app.use(safeLogger);

// Global express.json parser leaves default 100kb limit unchanged;
// /api/bom/jobs/start is handled exclusively by its route-level 5mb parser.
const defaultJsonParser = express.json();
app.use((req, res, next) => {
  if (req.originalUrl?.startsWith('/api/bom/jobs/start') || req.path === '/api/bom/jobs/start') {
    return next();
  }
  defaultJsonParser(req, res, next);
});

app.use(cookieParser());

// Allowed CORS origins (supporting default HTTP port 80 where port is omitted by browsers)
const allowedOrigins = Array.from(new Set([
  FRONTEND_URL,
  'http://localhost',
  'http://127.0.0.1',
  'http://localhost:80',
  'http://127.0.0.1:80'
])).filter(Boolean);

// CORS configuration supporting credentials (cookies)
app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'x-sap-server-id', 'X-SAP-Server-Id', 'x-request-id', 'X-Request-Id']
}));

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/admin/logs', adminLogsRoutes);
app.use('/api/logs', clientLogsRoutes);
app.use('/api/me/activity', myActivityRoutes);
app.use('/api/business-partners', businessPartnerRoutes);
app.use('/api/entities', entitiesRoutes);
app.use('/api/debug', debugRoutes);
app.use('/api/knowledge-base', knowledgeBaseRoutes);
app.use('/api/bom', bomRoutes);
app.use('/api/sap', sapRoutes);
app.use('/api/materials', materialsRoutes);
app.use('/api/plants', plantRoutes);
app.use('/api/storage-locations', storageLocationRoutes);
app.use('/api/bom-usages', bomUsagesRoutes);
app.use('/api/bom-statuses', createValueHelpRouter('bomStatus'));
app.use('/api/bom-item-categories', createValueHelpRouter('itemCategory'));
app.use('/api/servers', serverRoutes);

// Module listing endpoint: Returns all registered modules for admin; only permitted modules for non-admins
app.get('/api/modules', requireAuth, async (req, res) => {
  try {
    if (req.user.role === 'admin') {
      return res.status(200).json({
        success: true,
        modules: MODULE_REGISTRY.map((m) => m.key),
        registry: MODULE_REGISTRY
      });
    }

    // Non-admin: return only modules enabled on their permitted servers
    const availableServers = await supabaseService.getAvailableServersForUser(
      req.user.id,
      req.user.role
    );
    const permittedModuleSet = new Set();
    for (const s of availableServers) {
      const serverMods = await supabaseService.getServerModules(s.id);
      serverMods.forEach((m) => permittedModuleSet.add(m));
    }
    return res.status(200).json({
      success: true,
        modules: Array.from(permittedModuleSet)
    });
  } catch (err) {
    console.error('Error fetching modules:', err.message);
    return res.status(500).json({ error: 'Failed to retrieve modules' });
  }
});

// Server Modules endpoint: Returns enabled modules for a server the user owns
app.get('/api/servers/:id/modules', requireAuth, requireServerOwner, async (req, res) => {
  const { id } = req.params;
  try {
    const modules = await supabaseService.getServerModules(id);
    return res.status(200).json({
      success: true,
      serverId: id,
      modules,
      permissions: [...ALL_BOM_APPS]
    });
  } catch (err) {
    console.error('Error fetching server modules:', err.message);
    return res.status(500).json({ error: 'Failed to retrieve server modules' });
  }
});

// Multi-system discovery endpoint
app.get('/api/systems', (req, res) => {
  res.status(200).json({
    defaultSystem: DEFAULT_SYSTEM,
    systems: listSystems()
  });
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    mockMode: process.env.USE_MOCK_SAP !== 'false'
  });
});

// Readiness probe measuring Supabase round-trip latency
app.get('/api/health/ready', async (req, res) => {
  const result = await measureSupabaseLatency();
  console.log(`[/api/health/ready] Supabase round-trip time: ${result.latencyMs}ms (${result.ok ? 'connected' : result.error})`);
  if (!result.ok) {
    return res.status(503).json({
      status: 'not_ready',
      database: 'error',
      latencyMs: result.latencyMs,
      error: result.error
    });
  }
  return res.status(200).json({
    status: 'ready',
    database: 'connected',
    latencyMs: result.latencyMs,
    timestamp: new Date().toISOString()
  });
});

// 404 Handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Global Error Handler (never leak stack trace or credentials in response)
app.use((err, req, res, next) => {
  if (err.status === 413 || err.statusCode === 413 || err.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'The request payload is too large. Body exceeds allowed size limit.'
    });
  }
  sendFriendlyError(res, req, err);
});

// Clean up background timers on server shutdown
process.on('SIGTERM', () => {
  bomJobManager.stopCleanupTimer();
});
process.on('SIGINT', () => {
  bomJobManager.stopCleanupTimer();
});

// HTTP keep-alive resilience configuration
// Node.js default keepAliveTimeout is 5000ms (5 seconds), which causes reverse proxies
// (Vite dev proxy, IIS ARR, Nginx) to encounter ECONNRESET / socket hang up when reusing idle sockets.
// Setting keepAliveTimeout to 65000ms ensures backend keeps idle sockets open longer than proxies,
// and headersTimeout is set strictly higher (66000ms) per Node.js recommendations.
export const SERVER_KEEP_ALIVE_TIMEOUT = 65000;
export const SERVER_HEADERS_TIMEOUT = 66000;

export function configureServerTimeouts(server) {
  if (server) {
    server.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT;
    server.headersTimeout = SERVER_HEADERS_TIMEOUT;
  }
  return server;
}

// Start server only when executed directly (not when imported in tests)
const isMainModule = process.argv[1] && (
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
  path.basename(process.argv[1]) === 'server.js'
);
if (isMainModule) {
  const HOST = process.env.HOST || '127.0.0.1';
  const server = app.listen(PORT, HOST, () => {
    console.log(`=============================================`);
    console.log(`SAP Application Backend Service Running`);
    console.log(`Port: ${PORT}`);
    console.log(`Host: ${HOST}`);
    console.log(`Mode: ${process.env.USE_MOCK_SAP !== 'false' ? 'Mock Data Layer' : 'Real SAP Gateway'}`);
    const activeBaseUrl = getSystemConfig(DEFAULT_SYSTEM)?.baseUrl || '(not configured)';
    console.log(`SAP Base URL (${DEFAULT_SYSTEM}): ${activeBaseUrl}`);
    console.log(`Frontend URL: ${FRONTEND_URL}`);
    console.log(`Keep-Alive Timeout: ${server.keepAliveTimeout}ms`);
    console.log(`Headers Timeout: ${server.headersTimeout}ms`);
    console.log(`=============================================`);

    // Non-blocking background warmup for Supabase connection pool
    warmupDatabaseConnection();
  });

  configureServerTimeouts(server);
}

export default app;
