const { loadRuntimeEnvironment } = require('./config/runtimeEnvironment');
const serverEnvPath = process.env.BLACKSTACK_ENV_PATH || require('path').resolve(__dirname, '../.env');
loadRuntimeEnvironment({ envPath: serverEnvPath });
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const path = require('path');

const { supabaseRealtime } = require('./services/supabaseRealtimeService');

const { seed } = require('./database/seed');
const { runSafeMigrations } = require('./services/safeMigrationRunner');
const { APP_VERSION } = require('./version');

const authRoutes = require('./routes/auth');
const dashboardRoutes = require('./routes/dashboard');
const contactsRoutes = require('./routes/contacts');
const organizationsRoutes = require('./routes/organizations');
const dealsRoutes = require('./routes/deals');
const pipelinesRoutes = require('./routes/pipelines');
const productsRoutes = require('./routes/products');
const invoicesRoutes = require('./routes/invoices');
const paymentsRoutes = require('./routes/payments');
const accountingRoutes = require('./routes/accounting');
const activitiesRoutes = require('./routes/activities');
const tasksRoutes = require('./routes/tasks');
const workflowsRoutes = require('./routes/workflows');
const reportsRoutes = require('./routes/reports');
const usersRoutes = require('./routes/users');
const settingsRoutes = require('./routes/settings');
const searchRoutes = require('./routes/search');
const auditRoutes = require('./routes/audit');
const leadsRoutes = require('./routes/leads');
const customersRoutes = require('./routes/customers');
const appointmentsRoutes = require('./routes/appointments');
const notificationsRoutes = require('./routes/notifications');
const notesRoutes = require('./routes/notes');
const motherCompanyRoutes = require('./routes/motherCompany');
const syncRoutes = require('./routes/sync');

const app = express();

// --- Request correlation IDs -------------------------------------------------
const crypto = require('crypto');
app.use((req, res, next) => {
  const incoming = req.headers['x-request-id'];
  // Accept only safe, sane client-provided IDs; otherwise mint our own.
  const safe = typeof incoming === 'string' && /^[A-Za-z0-9\-_]{1,64}$/.test(incoming) ? incoming : null;
  req.requestId = safe || crypto.randomUUID();
  res.setHeader('X-Request-ID', req.requestId);
  next();
});

// --- Security headers --------------------------------------------------------
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  if (process.env.ENABLE_HSTS === 'true') {
    // Only enable when the app is actually served over HTTPS.
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// --- CORS: configurable allowed origins -------------------------------------
const allowedOrigins = (process.env.CORS_ORIGIN || (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:3000,http://localhost:5173'))
  .split(',').map(s => s.trim()).filter(Boolean);
const corsOptions = {
  origin(origin, callback) {
    // Allow same-origin/no-origin (curl, health checks) and configured origins.
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(null, false); // reject unexpected origins
  },
  credentials: true
};
app.use(cors(corsOptions));
app.use(express.json({
  limit: '10mb',
  // Payment callbacks are signed over the exact byte sequence sent by the
  // provider. Keep a copy before JSON parsing so the webhook can verify it.
  verify(req, res, buffer) { req.rawBody = Buffer.from(buffer); },
}));
app.use(express.urlencoded({ extended: true }));

const { camelToSnake, snakeToCamel } = require('./utils/caseConverter');
app.use((req, res, next) => {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    req.body = camelToSnake(req.body);
  }
  if (req.query && typeof req.query === 'object' && !Array.isArray(req.query)) {
    const converted = {};
    Object.keys(req.query).forEach(k => {
      const snakeKey = k.replace(/([A-Z])/g, '_$1').toLowerCase();
      converted[snakeKey] = req.query[k];
    });
    req.query = converted;
  }
  const originalJson = res.json.bind(res);
  res.json = (data) => originalJson(snakeToCamel(data));
  next();
});

// Structured request logging (morgan, with request id).
app.use(morgan((tokens, req, res) => JSON.stringify({
  timestamp: new Date().toISOString(),
  level: 'info',
  requestId: req.requestId,
  method: tokens.method(req, res),
  path: tokens.url(req, res),
  status: parseInt(tokens.status(req, res), 10),
  durationMs: parseFloat(tokens['response-time'](req, res))
})));

// Timeouts: never let a request hang indefinitely (server.ts in app.listen below).
const REQUEST_TIMEOUT_MS = parseInt(process.env.REQUEST_TIMEOUT_MS) || 30000;

const limiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 1000,
  message: { success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests.' } },
  skip: process.env.NODE_ENV === 'development' || process.env.DEMO_MODE === 'true'
    ? () => true  // Disable rate limiting in development/demo mode
    : undefined,
});
app.use('/api/', limiter);

app.use(express.static(path.join(__dirname, '../public')));

app.get('/health', (req, res) => {
  // Liveness only — no internal details exposed.
  res.json({ success: true, data: { status: 'ok', timestamp: new Date().toISOString() } });
});

app.get('/ready', (req, res) => {
  try {
    const { getConn } = require('./utils/db');
    getConn().prepare('SELECT 1').get();
    res.json({ success: true, data: { status: 'ready' } });
  } catch {
    res.status(503).json({ success: false, error: { code: 'NOT_READY', message: 'Database not ready.' } });
  }
});

app.get('/db-status', (req, res) => {
  try {
    const { getConnectionStatus } = require('./utils/db');
    const status = getConnectionStatus();
    res.json({ success: true, data: { connections: status } });
  } catch (err) {
    res.status(500).json({ success: false, error: { code: 'INTERNAL', message: err.message } });
  }
});

// --- Retry worker (background cloud sync retry) ---
const { startRetryWorker } = require('./services/retry-worker');

// Auth, wallet and signed payment webhook endpoints must remain reachable
// when an account is blocked. All other API routes are authenticated first,
// then gated before a feature router can run. Feature routers may authenticate
// again; that preserves their standalone authorization contract.
const { authMiddleware } = require('./middleware/auth');
const { checkSubscriptionStatus, isSubscriptionBypassPath } = require('./middleware/subscription');
app.use('/api', (req, res, next) => {
  if (isSubscriptionBypassPath(req.path)) return next();
  // authMiddleware is ASYNC. Express 4 does NOT catch rejected promises from
  // middleware — an auth failure (expired session, Supabase unreachable) used
  // to hang the request FOREVER (spinner forever), which presented to users as
  // the app "being slow". We now forward any rejection to the Express error
  // handler so failures return the standard 401/500 errorResponse immediately.
  Promise.resolve(authMiddleware(req, res, (authError) => {
    if (authError) {
      // authError is always an AppError (401/403). Pass to Express error
      // handler so the standard errorResponse is returned. Do NOT call the
      // subscription check for failed auth — that is already handled.
      return next(authError);
    }
    return Promise.resolve(checkSubscriptionStatus(req, res, next)).catch((err) => next(err));
  })).catch((err) => next(err));
});

// ── Supabase Realtime: register table subscriptions (deferred until a user
//    logs in and supabaseRealtime.enable() is called from auth.service) ──
const REALTIME_TABLES = [
  'agencies',
  'agency_administrators',
  'agency_status_history',
  'customer_tenant_agencies',
  'profiles',
  'subscriptions',
];
for (const table of REALTIME_TABLES) {
  void supabaseRealtime.subscribe(table, {
    eventTypes: ['INSERT', 'UPDATE', 'DELETE'],
  });
}

app.use('/api/auth', authRoutes);
// Mother Company Control Dashboard — Phase 1
app.use('/api/mother-company', motherCompanyRoutes);
// Agency Self-Service Provisioning (DA/SA create sub-agencies & customer tenants)
app.use('/api/agency', require('./routes/agencySelfService'));
// PHASE 1 (old account architecture removal): the Mother Company and
// Agency Control routers have been retired. Wallet and subscription/billing
// routers remain (protected CRM billing surface).
app.use('/api/wallet', require('./routes/wallet'));
app.use('/api/subscriptions', require('./routes/subscriptions'));
app.use('/api/storage', require('./routes/storage'));
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/sync', syncRoutes);
app.use('/api/contacts', contactsRoutes);
app.use('/api/organizations', organizationsRoutes);
app.use('/api/deals', dealsRoutes);
app.use('/api/pipelines', pipelinesRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/invoices', invoicesRoutes);
app.use('/api/payments', paymentsRoutes);
app.use('/api/accounting', accountingRoutes);
app.use('/api/inventory', require('./routes/inventory'));
app.use('/api/customer-bills', require('./routes/customer-bills'));
app.use('/api/activities', activitiesRoutes);
app.use('/api/tasks', tasksRoutes);
app.use('/api/workflows', workflowsRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/leads', leadsRoutes);
app.use('/api/customers', customersRoutes);
app.use('/api/appointments', appointmentsRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/notes', notesRoutes);
app.use('/api/datasafety', require('./routes/dataSafety'));
// PHASE 1 (old account architecture removal): the agency-control and
// account-creation (/api/accounts/create) routers have been retired. The
// password-change endpoint (/api/auth/password/change) is preserved inside
// routes/rbac.js for the protected change-password flow.
app.use('/api', require('./routes/rbac'));
// PHASE 2: agency context for the Profile page (replacement for the retired
// /api/agency-control/my-context — profile.js called the removed router and
// every agency user got a 404).
app.use('/api/agency', require('./routes/agencyContext'));
// FIX (DA sub-agency/customer management): restore the Agency Control router —
// the My Hierarchy page and the agency-control page list/manage sub-agencies
// and customer tenants through it (GET/POST /api/agency-control/sub-agencies,
// /customers, ...). Authorization uses the agency_control.* permission codes
// via requirePermission; tenant scoping happens inside the service.
app.use('/api/agency-control', require('./routes/agencyControl'));
// Compat alias: the frontend still references the old path; serve the new
// handler under it so no stale client breaks. Express router handles the
// request directly with its own auth middleware.
app.use('/api/agency-control', (req, res, next) => {
  if (req.path === '/my-context') {
    req.url = '/my-context';
    return require('./routes/agencyContext')(req, res, next);
  }
  next();
});
app.use('/api/ai', require('./routes/ai'));
app.use('/api/deletion', require('./routes/deletion'));

app.get('/api', (req, res) => {
  res.json({
    success: true,
    data: {
      name: 'BlackStack CRM V2 API',
      version: APP_VERSION,
      endpoints: [
        '/api/auth', '/api/mother-company', '/api/dashboard', '/api/contacts', '/api/organizations',
        '/api/wallet', '/api/subscriptions', '/api/storage',
        '/api/deals', '/api/pipelines', '/api/products', '/api/invoices',
        '/api/payments', '/api/activities', '/api/tasks', '/api/workflows',
        '/api/reports', '/api/users', '/api/settings', '/api/search', '/api/audit',
        '/api/accounting', '/api/customer-bills', '/api/inventory'
      ]
    }
  });
});

function redact404DiagnosticBody(value) {
  if (Array.isArray(value)) return value.map(redact404DiagnosticBody);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    /password|token|secret|authorization|api.?key|credential|email|username|full.?name|phone|address/i.test(key)
      ? '[REDACTED]'
      : redact404DiagnosticBody(item),
  ]));
}

// Temporary diagnostic for the customer administrator 404 investigation.
// This middleware only runs for requests that fell through every registered
// route. Credential-like body fields are redacted before being written.
app.use((req, res, next) => {
  let body = '';
  try {
    body = JSON.stringify(redact404DiagnosticBody(req.body || {}));
    if (body.length > 3000) body = `${body.slice(0, 3000)}…[truncated]`;
  } catch {
    body = '[unavailable]';
  }
  console.error(`[404 CATCH-ALL] Request-ID: ${req.requestId} | Method: ${req.method} | URL: ${req.originalUrl} | Body: ${body}`);
  next();
});

app.use((req, res) => {
  res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'The requested resource was not found.' } });
});

// Global unhandled rejection and uncaught exception handlers — the server must
// never die silently on a 4xx/5xx API error. Any handler here logs the full
// stack and sends a structured error so the root cause is visible.
let _serverShuttingDown = false;

async function initiateServerShutdown(reason, err) {
  if (_serverShuttingDown) return;
  _serverShuttingDown = true;
  console.error('[SERVER FATAL] Initiating graceful shutdown:', reason, err && err.message);

  // Stop accepting new requests
  const httpServer = getHttpServer();
  if (httpServer) {
    httpServer.close(() => {});
  }

  // Stop background workers (await for clean shutdown)
  try {
    const { stopRetryWorkerAndWait } = require('./services/retry-worker');
    await stopRetryWorkerAndWait();
  } catch { /* worker may not have been started */ }
  try {
    const { stopSubscriptionRenewalWorkerAndWait } = require('./services/subscriptionRenewalWorker');
    await stopSubscriptionRenewalWorkerAndWait();
  } catch { /* worker may not have been started */ }

  // Close all SQLite connections
  try {
    const { closeAllConnections } = require('./utils/db');
    await closeAllConnections();
  } catch { /* already closed */ }

  console.log('[SERVER FATAL] All resources released. Exiting.');
  process.exit(1);
}

process.on('unhandledRejection', (reason, promise) => {
  console.error('[UNHANDLED_REJECTION]', {
    reason: reason && reason.message ? reason.message : String(reason),
    stack: reason && reason.stack,
    promise: promise && promise.toString ? promise.toString() : String(promise),
  });
  // Unhandled rejection indicates a bug - initiate graceful shutdown
  initiateServerShutdown('unhandled-rejection', reason instanceof Error ? reason : new Error(String(reason)));
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT_EXCEPTION]', {
    message: err && err.message ? err.message : String(err),
    stack: err && err.stack,
  });
  // Uncaught exception leaves process in undefined state - must shut down
  initiateServerShutdown('uncaught-exception', err);
});
app.use((err, req, res, next) => {
  // PHASE 3 STEP 3C (CRM-05): the constraint mapping now lives in
  // server/utils/errorMapping.js so it can be unit-tested directly.
  //
  // The previous inline version matched FOREIGN KEY | UNIQUE | NOT NULL | CHECK
  // with one pattern and then emitted the SAME "related records reference this
  // data" message for all four. A duplicate key or a bad enum therefore told the
  // user their record was referenced by dependents, which is false and points
  // them at the wrong problem entirely.
  const { classifyError } = require('./utils/errorMapping');
  const mapped = classifyError(err);
  const isSqliteConstraint = mapped.classification !== 'APPLICATION_ERROR'
    && mapped.classification !== 'INTERNAL';
  if (isSqliteConstraint) {
    const { AppError } = require('./utils/errors');
    err = new AppError(mapped.message, mapped.code, mapped.status);
  }
  const status = mapped.status;
  // Structured error log; never log secrets, passwords, or tokens.
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: 'error',
    requestId: req.requestId,
    method: req.method,
    path: req.originalUrl,
    userId: req.user?.userId,
    companyId: req.user?.companyId,
    status,
    error: err.code === 'VALIDATION_ERROR' || err.code === 'NOT_FOUND' ? err.message : String(err.message).slice(0, 200)
  }));
  // Stack traces are exposed ONLY under an explicit `NODE_ENV=development`.
  //
  // Verified by scripts/audit-error-disclosure.js: unset -> not exposed,
  // 'production' -> not exposed, 'development' -> exposed. That is the intended
  // arrangement, and it holds for a packaged build because the electron-builder
  // `files` allowlist is ["electron/**","server/**","public/**","package.json"] —
  // it ships no `.env`, so dotenv (line 1) finds nothing and NODE_ENV stays
  // unset. See scripts/audit-stack-exposure.js for the packaging evidence.
  //
  // Keep the comparison explicit rather than inlining a truthiness check: the
  // distinction between "unset" and "explicitly development" is load-bearing,
  // and a future refactor that treats them the same would either leak internals
  // to shipped users or break local debugging.
  const isDev = process.env.NODE_ENV === 'development';
  // Phase 72 (F71-08): keep the generic mask for genuinely unexpected faults,
  // but surface the CURATED message of a known, safe AppError code so operators
  // see e.g. "Could not verify the Supabase Auth account." instead of a blank
  // "An unexpected internal error occurred." Only AppError-style codes are ever
  // surfaced (SUPABASE_* / AGENCY_SYNC_REQUIRED / IDENTITY_MISMATCH); raw or
  // unknown errors (e.g. SQLite messages that may contain SQL) stay masked. The
  // stack trace remains server-side (dev only). Login (<500) semantics untouched.
  const SAFE_5XX_CODE = /^[A-Z][A-Z0-9_]+$/;
  const canSurface5xx = status >= 500 && !isDev && err && typeof err.code === 'string'
    && SAFE_5XX_CODE.test(err.code) && typeof err.message === 'string' && err.message.length > 0;
  const message = status >= 500 && !isDev
    ? (canSurface5xx ? err.message : 'An unexpected internal error occurred.')
    : (err.message || 'An unexpected internal error occurred.');
  res.status(status).json({
    success: false,
    error: {
      code: err.code || 'INTERNAL_ERROR',
      message,
      // Per-field validation detail, when the error carries it.
      //
      // ValidationError accepts a field map (utils/errors.js) and errorMapping
      // preserves it, but this handler rebuilt the response from `err` alone and
      // dropped it, so a client could never tell WHICH input failed — e.g. an
      // agency creation with a duplicate code returned only "Agency validation
      // failed." Forwarded only for VALIDATION_ERROR, and only a plain
      // string->string map, so no internal object can leak.
      ...(err.code === 'VALIDATION_ERROR' && err.fields
        && typeof err.fields === 'object'
        && Object.values(err.fields).every((v) => typeof v === 'string')
        ? { fields: err.fields }
        : {}),
      ...(isDev && { stack: err.stack })
    },
    requestId: req.requestId
  });
});

const PORT = process.env.PORT || 3000;

// Fallback ports for desktop mode (matching DESKTOP_PORT_FALLBACKS in electron/server-host.js)
const DESKTOP_PORT_FALLBACKS = [34567, 34568, 34569, 34570, 34571, 34572];

// SERVER BINDING (spec §20):
//   The desktop app must never expose the CRM on the LAN.
//   - When BLACKSTACK_DESKTOP=1 (set by electron/main.js), bind to 127.0.0.1
//     ONLY. Never 0.0.0.0.
//   - Dev/launcher mode keeps the historic behavior so existing workflows are
//     unaffected.
const HOST = process.env.BLACKSTACK_DESKTOP === '1' ? '127.0.0.1' : undefined;

let server;

/**
 * Attempts to bind to a port atomically.
 * Returns the bound server on success, or throws on error (including EADDRINUSE).
 * This avoids the check-then-bind race condition.
 */
function tryListenOnce(port, host) {
  return new Promise((resolve, reject) => {
    const srv = host ? app.listen(port, host) : app.listen(port);
    srv.once('error', reject);
    srv.once('listening', () => {
      // Phase D: expose the http.Server instance so the auto-updater can close it
      // gracefully before quitAndInstall() (avoiding file locks).
      setHttpServer(srv);
      resolve(srv);
    });
  });
}

/**
 * Tries to bind to a port, with atomic fallback on EADDRINUSE.
 * Returns the bound server and the actual port used.
 */
async function listenWithFallback(initialPort, host) {
  let port = initialPort;
  let lastError = null;

  // Try the initial port first
  try {
    const srv = await tryListenOnce(port, host);
    return { server: srv, port, fellBack: false };
  } catch (err) {
    lastError = err;
    if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') {
      throw err; // Non-retryable error
    }
  }

  // If desktop mode, try documented fallbacks
  if (process.env.BLACKSTACK_DESKTOP === '1') {
    console.error(`[startup] Port ${port} is already in use (EADDRINUSE) — trying documented fallbacks.`);
    for (const fallbackPort of DESKTOP_PORT_FALLBACKS) {
      if (fallbackPort === initialPort) continue;
      try {
        const srv = await tryListenOnce(fallbackPort, host);
        console.log(`[startup] Fallback selected: port ${fallbackPort}`);
        return { server: srv, port: fallbackPort, fellBack: true };
      } catch (err) {
        lastError = err;
        if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') {
          throw err; // Non-retryable error
        }
      }
    }
  }

  // All ports exhausted
  throw lastError || new Error('No free port available');
}

let currentPort = PORT;

// PHASE 1 DATA-SAFETY STARTUP FLOW:
  //   existing db detected -> verified backup -> idempotent migrations
  //   (tracked in schema_migrations; never resets/recreates the database)
  //   -> integrity check -> start CRM. On failure: restore verified backup.
  //
  // Stale-lock policy (Phase 1 hardening):
  //   - Lock with a LIVE owner: RECOVERY_REQUIRED -> hard exit (safe block).
  //   - Stale lock (owner provably dead): runSafeMigrations recovers it and
  //     proceeds safely — a crashed server must not permanently brick startup.
  runSafeMigrations({ backup: process.env.MIGRATION_BACKUP !== 'false', recoverStaleLock: true }).then((result) => {
    if (result.status !== 'OK') {
      console.error('[startup] Safe migration returned:', result.status, '-', result.message || '');
      if (result.status === 'RECOVERY_REQUIRED' || result.status.startsWith('ABORTED')) {
        // Do NOT start with an unknown database state and do NOT delete anything.
        console.error('[startup] Recovery required. Database left untouched. Restore the latest verified backup via POST /api/datasafety/backups/restore, then restart.');
        // T-04: Throw error instead of process.exit(1) to allow Electron/launcher to handle
        throw new Error('MIGRATION_RECOVERY_REQUIRED: ' + (result.message || 'Unknown migration error'));
      }
      // MIGRATION_FAILED / INTEGRITY_FAILURE without rollback: stop, never continue destructively.
      throw new Error('MIGRATION_FAILED: ' + (result.message || 'Migration failed'));
    }
  // Bootstrap runs AFTER migrations and BEFORE startServer in BOTH demo and
  // production. In production it creates the Mother Company admin mirror row
  // (idempotent, credential-free) so a cloud-verified login resolves locally on
  // a fresh/empty Second-PC database. In demo mode it also seeds master data.
  // A recoverable bootstrap error must NOT abort startup: the database is
  // already migrated and safe, and the login path (cloudToLocalSync) also
  // self-heals the mirror row — so log loudly and still start the server.
  // Start the background retry worker AFTER migrations succeeded and the DB
  // connection is bound (runSafeMigrations completed above).
  startRetryWorker();
  const { startSubscriptionRenewalWorker } = require('./services/subscriptionRenewalWorker');
  startSubscriptionRenewalWorker();
  const startServer = () => {
    listenWithFallback(PORT, HOST)
      .then(({ server: srv, port, fellBack }) => {
        server = srv;
        currentPort = port;
        if (fellBack) {
          process.env.PORT = String(port);
        }
        // PHASE 4 PERF FIX 6 (audit REL-2): keepAliveTimeout must EXCEED the
        // client's request timeout (30 s) so Node does not close a keep-alive
        // socket at exactly the moment the client is still awaiting a response
        // (sporadic aborts at ~30 s). Node recommendation: keepAlive >
        // headersTimeout. The per-request budget REQUEST_TIMEOUT_MS is
        // unchanged — this only governs idle socket reuse.
        server.keepAliveTimeout = REQUEST_TIMEOUT_MS + 35000; // 65 s
        server.headersTimeout = REQUEST_TIMEOUT_MS + 36000;   // 66 s
        console.log(`BlackStack CRM V2 API running on http://${HOST || '0.0.0.0'}:${currentPort} (v${APP_VERSION})`);
        console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
      })
      .catch((err) => {
        console.error('[startup] Failed to start HTTP server:', err && err.message);
        // MASTER MISSION FIX (T-04 completion): the previous `throw` here was
        // INSIDE a promise .catch — it produced an unhandledRejection, which
        // triggered initiateServerShutdown and killed the whole desktop app
        // silently after "Shared SQLite database" (no dialog, no log line).
        // Failure to bind ANY port is terminal for the desktop app: surface it
        // through the uncaughtException channel (which Electron's whenReady
        // catch turns into a visible error dialog and a graceful quit).
        setImmediate(() => { throw new Error('SERVER_START_FAILED: ' + (err && err.message || 'Unknown server error')); });
      });
  };
  seed()
    .then(startServer)
    .catch((err) => {
      console.error('[startup] Bootstrap (seed) failed — continuing to start (migrations already completed):', err && err.message);
      startServer();
    });
}).catch((err) => {
  console.error('Failed to run migrations:', err);
  // T-04: Throw error instead of process.exit(1)
  throw new Error('MIGRATION_RUNNER_FAILED: ' + (err && err.message || 'Unknown error'));
});

// --- Graceful shutdown -------------------------------------------------------
async function shutdown(signal) {
  console.log(`[shutdown] ${signal} received; closing server...`);
  // Stop the background retry worker (clears timer, waits for in-flight pass).
  try {
    const { stopRetryWorkerAndWait } = require('./services/retry-worker');
    await stopRetryWorkerAndWait();
  } catch { /* worker may not have been started */ }
  try {
    const { stopSubscriptionRenewalWorkerAndWait } = require('./services/subscriptionRenewalWorker');
    await stopSubscriptionRenewalWorkerAndWait();
  } catch { /* worker may not have been started */ }
  // Tear down Realtime subscriptions on shutdown.
  try {
    await supabaseRealtime.disable();
  } catch { /* non-fatal */ }
  if (server) {
    server.close(async () => {
      try {
        const { closeAllConnections } = require('./utils/db');
        await closeAllConnections();
      } catch { /* already closed */ }
      console.log('[shutdown] All SQLite connections closed. Exiting.');
      // T-04: Graceful exit without forcing process.exit(1)
      // In Electron context, the main process will handle app.quit()
      process.exit(0);
    });
    // Force-exit if active requests do not drain in time.
    // T-04: Changed from process.exit(1) to process.exit(0) - timeout is not an error condition
    setTimeout(() => { console.error('[shutdown] Timed out; forcing exit.'); process.exit(0); }, 10000).unref();
  } else {
    // Still need to close connections even if no HTTP server
    try {
      const { closeAllConnections } = require('./utils/db');
      await closeAllConnections();
    } catch { /* already closed */ }
    process.exit(0);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Exported for consumers (e.g. electron/server-host.js) that need the raw
// http.Server instance. The graceful shutdown (SIGTERM/SIGINT) is in the
// shutdown() function below.
let _httpServer = null;
function getHttpServer() { return _httpServer; }
function setHttpServer(srv) { _httpServer = srv; }

module.exports = { getHttpServer, setHttpServer };
