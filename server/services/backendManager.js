/**
 * BACKEND MANAGER — T-09: Backend Auto-Restart & Recovery
 *
 * Manages the in-process Express server lifecycle with health monitoring,
 * crash detection, and controlled restart capabilities.
 *
 * Architecture:
 * - The backend runs in-process within the Electron main process
 * - This module encapsulates server startup, health checks, and restart logic
 * - Uses existing graceful shutdown mechanisms from app.js
 * - Clears require cache to re-initialize server modules on restart
 */

'use strict';

const http = require('http');
const path = require('path');
const { closeAllConnections } = require('../utils/db');
const { stopRetryWorkerAndWait } = require('./retry-worker');
const { stopSubscriptionRenewalWorkerAndWait } = require('./subscriptionRenewalWorker');
const { resetConnectionManager } = require('../database/connectionManager');
const { getHttpServer, setHttpServer } = require('../app');

// ============================================================
// Configuration
// ============================================================

const DEFAULT_CONFIG = {
  // Health check settings
  healthCheckIntervalMs: 30000,      // Check health every 30 seconds
  healthCheckTimeoutMs: 5000,        // Timeout for individual health check
  healthCheckEndpoint: '/health',    // Health check endpoint
  readyCheckEndpoint: '/ready',      // Readiness check endpoint

  // Restart policy
  maxRestartAttempts: 5,             // Max restart attempts before giving up
  restartCooldownMs: 10000,          // Initial cooldown between restarts (10s)
  maxRestartCooldownMs: 300000,      // Max cooldown (5 minutes)
  restartBackoffMultiplier: 2,       // Exponential backoff multiplier
  restartWindowMs: 60000,            // Time window for counting restart attempts (1 minute)

  // Startup verification
  startupTimeoutMs: 60000,           // Max time to wait for server to become ready
  startupPollIntervalMs: 1000,       // Poll interval during startup

  // Crash detection
  crashDetectionEnabled: true,       // Enable crash detection via health checks
};

// Merge with environment overrides
function loadConfig() {
  const config = { ...DEFAULT_CONFIG };

  // Allow environment variable overrides
  if (process.env.BACKEND_HEALTH_CHECK_INTERVAL_MS) {
    config.healthCheckIntervalMs = parseInt(process.env.BACKEND_HEALTH_CHECK_INTERVAL_MS, 10);
  }
  if (process.env.BACKEND_MAX_RESTART_ATTEMPTS) {
    config.maxRestartAttempts = parseInt(process.env.BACKEND_MAX_RESTART_ATTEMPTS, 10);
  }
  if (process.env.BACKEND_RESTART_COOLDOWN_MS) {
    config.restartCooldownMs = parseInt(process.env.BACKEND_RESTART_COOLDOWN_MS, 10);
  }
  if (process.env.BACKEND_MAX_RESTART_COOLDOWN_MS) {
    config.maxRestartCooldownMs = parseInt(process.env.BACKEND_MAX_RESTART_COOLDOWN_MS, 10);
  }
  if (process.env.BACKEND_RESTART_BACKOFF_MULTIPLIER) {
    config.restartBackoffMultiplier = parseFloat(process.env.BACKEND_RESTART_BACKOFF_MULTIPLIER);
  }
  if (process.env.BACKEND_STARTUP_TIMEOUT_MS) {
    config.startupTimeoutMs = parseInt(process.env.BACKEND_STARTUP_TIMEOUT_MS, 10);
  }
  if (process.env.BACKEND_CRASH_DETECTION_ENABLED === 'false') {
    config.crashDetectionEnabled = false;
  }

  return config;
}

const config = loadConfig();

// ============================================================
// State Management
// ============================================================

const state = {
  // Server state
  serverHandle: null,           // Current server handle from server-host.js
  serverPort: null,             // Current server port
  serverUrl: null,              // Full server URL (e.g., http://127.0.0.1:34567)

  // Health monitoring
  healthCheckTimer: null,       // Timer for periodic health checks
  lastHealthCheck: null,        // Timestamp of last health check
  lastHealthyCheck: null,       // Timestamp of last successful health check
  consecutiveFailures: 0,       // Consecutive health check failures

  // Restart tracking
  restartAttempts: [],          // Timestamps of recent restart attempts
  restartInProgress: false,     // Prevent concurrent restarts
  currentCooldownMs: config.restartCooldownMs,  // Current cooldown (with backoff)

  // Shutdown state
  gracefulShutdownInProgress: false,  // True during graceful shutdown
  fatalErrorOccurred: false,          // True after unrecoverable fatal error

  // Startup state
  startupInProgress: false,     // True during startup
  startupPromise: null,         // Promise that resolves when startup completes

  // Callbacks
  onStateChange: null,          // Optional callback for state changes
  onRestart: null,              // Optional callback when restart is triggered
  onMaxRetriesExceeded: null,   // Optional callback when max retries exceeded
};

// ============================================================
// Utility Functions
// ============================================================

function log(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    component: 'backend-manager',
    message,
    ...meta,
  };
  console[level === 'error' ? 'error' : 'log'](JSON.stringify(entry));
}

function notifyStateChange() {
  if (state.onStateChange) {
    try {
      state.onStateChange(getStatus());
    } catch (e) {
      log('warn', 'State change callback failed', { error: e.message });
    }
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================
// Require Cache Management
// ============================================================

/**
 * Clear require cache for server modules to allow re-initialization.
 * This is necessary because Node.js caches modules, and we need fresh
 * module instances on restart.
 */
function clearServerModuleCache() {
  const modulesToClear = [
    '../server/app',
    '../server/utils/db',
    '../server/database/connectionManager',
    '../server/database/connection',
    '../server/services/retry-worker',
    '../server/services/subscriptionRenewalWorker',
    '../server/services/supabaseResilience',
    '../server/services/auth.service',
    '../server/config/supabase',
    '../server/config/runtimeEnvironment',
  ];

  const cleared = [];
  for (const modulePath of modulesToClear) {
    const resolved = require.resolve(modulePath);
    if (require.cache[resolved]) {
      delete require.cache[resolved];
      cleared.push(modulePath);
    }
  }

  // Also clear any modules that might have required the above
  for (const [key, mod] of Object.entries(require.cache)) {
    if (key.includes('server') && !key.includes('node_modules')) {
      // Be careful not to clear electron modules
      if (!key.includes('electron')) {
        delete require.cache[key];
      }
    }
  }

  log('info', 'Server module cache cleared', { cleared });
}

// ============================================================
// Health Checks
// ============================================================

/**
 * Perform a single health check against the running server.
 * Returns { healthy: boolean, ready: boolean, error?: string }
 */
async function performHealthCheck() {
  if (!state.serverUrl) {
    return { healthy: false, ready: false, error: 'Server URL not set' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.healthCheckTimeoutMs);

  try {
    // Check /health endpoint (liveness)
    const healthUrl = `${state.serverUrl}${config.healthCheckEndpoint}`;
    const healthRes = await fetch(healthUrl, { signal: controller.signal });
    const healthy = healthRes.ok;

    // Check /ready endpoint (readiness)
    const readyUrl = `${state.serverUrl}${config.readyCheckEndpoint}`;
    const readyRes = await fetch(readyUrl, { signal: controller.signal });
    const ready = readyRes.ok;

    clearTimeout(timeout);
    return { healthy, ready, error: null };
  } catch (err) {
    clearTimeout(timeout);
    const error = err.name === 'AbortError' ? 'Health check timeout' : err.message;
    return { healthy: false, ready: false, error };
  }
}

/**
 * Periodic health check loop.
 */
async function runHealthCheck() {
  if (state.gracefulShutdownInProgress || state.fatalErrorOccurred || state.restartInProgress) {
    return; // Skip during shutdown/restart
  }

  const result = await performHealthCheck();
  state.lastHealthCheck = Date.now();

  if (result.healthy && result.ready) {
    state.consecutiveFailures = 0;
    state.lastHealthyCheck = Date.now();
    log('debug', 'Health check passed', { healthy: result.healthy, ready: result.ready });
  } else {
    state.consecutiveFailures++;
    log('warn', 'Health check failed', {
      healthy: result.healthy,
      ready: result.ready,
      error: result.error,
      consecutiveFailures: state.consecutiveFailures,
    });

    // If we have multiple consecutive failures, consider it a crash
    if (state.consecutiveFailures >= 3 && config.crashDetectionEnabled) {
      log('error', 'Multiple consecutive health check failures - treating as crash', {
        consecutiveFailures: state.consecutiveFailures,
      });
      await triggerRestart('health-check-failure');
    }
  }

  notifyStateChange();
}

/**
 * Start the periodic health check timer.
 */
function startHealthCheckTimer() {
  if (state.healthCheckTimer) {
    clearInterval(state.healthCheckTimer);
  }

  state.healthCheckTimer = setInterval(runHealthCheck, config.healthCheckIntervalMs);
  state.healthCheckTimer.unref(); // Don't keep process alive
  log('info', 'Health check timer started', { intervalMs: config.healthCheckIntervalMs });
}

/**
 * Stop the health check timer.
 */
function stopHealthCheckTimer() {
  if (state.healthCheckTimer) {
    clearInterval(state.healthCheckTimer);
    state.healthCheckTimer = null;
    log('info', 'Health check timer stopped');
  }
}

// ============================================================
// Restart Logic
// ============================================================

/**
 * Check if we're within the restart attempt window and haven't exceeded max attempts.
 */
function canAttemptRestart() {
  const now = Date.now();
  const windowStart = now - config.restartWindowMs;

  // Count attempts within the window
  const recentAttempts = state.restartAttempts.filter(ts => ts > windowStart);

  if (recentAttempts.length >= config.maxRestartAttempts) {
    return { allowed: false, reason: 'max-attempts-exceeded', recentAttempts: recentAttempts.length };
  }

  // Check if we're in cooldown
  const lastAttempt = state.restartAttempts[state.restartAttempts.length - 1];
  if (lastAttempt && (now - lastAttempt) < state.currentCooldownMs) {
    return { allowed: false, reason: 'cooldown-active', remainingMs: state.currentCooldownMs - (now - lastAttempt) };
  }

  return { allowed: true };
}

/**
 * Calculate next cooldown with exponential backoff.
 */
function calculateNextCooldown() {
  const nextCooldown = Math.min(
    state.currentCooldownMs * config.restartBackoffMultiplier,
    config.maxRestartCooldownMs
  );
  state.currentCooldownMs = nextCooldown;
  log('info', 'Restart cooldown updated', { cooldownMs: state.currentCooldownMs });
}

/**
 * Record a restart attempt.
 */
function recordRestartAttempt() {
  state.restartAttempts.push(Date.now());
  // Keep only attempts within the window
  const windowStart = Date.now() - config.restartWindowMs;
  state.restartAttempts = state.restartAttempts.filter(ts => ts > windowStart);
}

/**
 * Reset restart tracking (e.g., after successful stable period).
 */
function resetRestartTracking() {
  state.restartAttempts = [];
  state.currentCooldownMs = config.restartCooldownMs;
}

/**
 * Trigger a backend restart.
 * @param {string} reason - Reason for restart
 */
async function triggerRestart(reason) {
  if (state.restartInProgress) {
    log('warn', 'Restart already in progress, skipping', { reason });
    return { success: false, reason: 'restart-in-progress' };
  }

  if (state.gracefulShutdownInProgress) {
    log('warn', 'Graceful shutdown in progress, not restarting', { reason });
    return { success: false, reason: 'shutdown-in-progress' };
  }

  if (state.fatalErrorOccurred) {
    log('warn', 'Fatal error already occurred, not restarting', { reason });
    return { success: false, reason: 'fatal-error' };
  }

  const canRestart = canAttemptRestart();
  if (!canRestart.allowed) {
    log('error', 'Restart not allowed', { reason, ...canRestart });
    if (canRestart.reason === 'max-attempts-exceeded' && state.onMaxRetriesExceeded) {
      try {
        state.onMaxRetriesExceeded(getStatus());
      } catch (e) {
        log('warn', 'Max retries exceeded callback failed', { error: e.message });
      }
    }
    return { success: false, reason: canRestart.reason, details: canRestart };
  }

  state.restartInProgress = true;
  log('info', 'Triggering backend restart', { reason, attemptNumber: state.restartAttempts.length + 1 });

  try {
    // Notify before restart
    if (state.onRestart) {
      try {
        state.onRestart(reason, getStatus());
      } catch (e) {
        log('warn', 'Restart callback failed', { error: e.message });
      }
    }

    // Perform the restart
    await performRestart();

    recordRestartAttempt();
    calculateNextCooldown();

    log('info', 'Backend restart completed successfully', { reason });
    return { success: true };
  } catch (err) {
    log('error', 'Backend restart failed', { reason, error: err.message, stack: err.stack });
    return { success: false, reason: 'restart-failed', error: err.message };
  } finally {
    state.restartInProgress = false;
    notifyStateChange();
  }
}

/**
 * Perform the actual restart sequence:
 * 1. Graceful shutdown of current server
 * 2. Clear require cache
 * 3. Re-initialize server
 * 4. Verify startup
 */
async function performRestart() {
  const startTime = Date.now();

  // Phase 1: Graceful shutdown of current backend
  log('info', 'Phase 1: Graceful shutdown of current backend');
  await gracefulShutdownBackend();

  // Phase 2: Clear module cache
  log('info', 'Phase 2: Clearing server module cache');
  clearServerModuleCache();

  // Phase 3: Re-initialize server
  log('info', 'Phase 3: Re-initializing server');
  const serverHandle = await initializeServer();

  // Phase 4: Verify startup
  log('info', 'Phase 4: Verifying server startup');
  await verifyServerStartup(serverHandle);

  // Update state
  state.serverHandle = serverHandle;
  state.serverPort = serverHandle.port;
  state.serverUrl = `http://127.0.0.1:${state.serverPort}`;

  // Reset health tracking
  state.consecutiveFailures = 0;
  state.lastHealthyCheck = Date.now();

  // Reset connection manager state (it will be re-created on first use)
  resetConnectionManager();

  // Restart health check timer
  startHealthCheckTimer();

  const duration = Date.now() - startTime;
  log('info', 'Backend restart completed', { durationMs: duration, port: state.serverPort });

  // If we've been stable for a while, reset restart tracking
  if (state.restartAttempts.length > 0) {
    const oldestAttempt = state.restartAttempts[0];
    if (Date.now() - oldestAttempt > config.restartWindowMs * 2) {
      resetRestartTracking();
    }
  }
}

/**
 * Gracefully shutdown the current backend server.
 */
async function gracefulShutdownBackend() {
  log('info', 'Starting graceful shutdown of backend');

  // Stop health checks first
  stopHealthCheckTimer();

  // Stop background workers
  try {
    await stopRetryWorkerAndWait();
    log('info', 'Retry worker stopped');
  } catch (e) {
    log('warn', 'Error stopping retry worker', { error: e.message });
  }

  try {
    await stopSubscriptionRenewalWorkerAndWait();
    log('info', 'Subscription worker stopped');
  } catch (e) {
    log('warn', 'Error stopping subscription worker', { error: e.message });
  }

  // Close HTTP server
  const httpServer = getHttpServer();
  if (httpServer) {
    try {
      await new Promise((resolve, reject) => {
        httpServer.close(err => {
          if (err) reject(err);
          else resolve();
        });
        // Force close after 5 seconds
        setTimeout(() => {
          try { httpServer.close(() => {}); } catch {}
          resolve();
        }, 5000).unref();
      });
      log('info', 'HTTP server closed');
    } catch (e) {
      log('warn', 'Error closing HTTP server', { error: e.message });
    }
  }

  // Close all SQLite connections
  try {
    await closeAllConnections();
    log('info', 'All SQLite connections closed');
  } catch (e) {
    log('warn', 'Error closing SQLite connections', { error: e.message });
  }

  // Clear the HTTP server reference
  setHttpServer(null);

  log('info', 'Graceful shutdown of backend completed');
}

/**
 * Initialize the server by requiring server/app.js which starts the async chain.
 * Returns the server handle from server-host.js.
 */
async function initializeServer() {
  state.startupInProgress = true;
  state.startupPromise = null;

  // Load server-host and start the server
  // Note: We need to use the same startServer function that main.js uses
  const { startServer } = require(path.join(__dirname, '../../electron/server-host'));

  const logFn = (msg) => log('info', msg);

  const serverHandle = await startServer({ log: logFn });

  if (!serverHandle || typeof serverHandle.stop !== 'function') {
    throw new Error('Server handle missing stop() method');
  }

  state.serverHandle = serverHandle;
  state.serverPort = serverHandle.port;
  state.serverUrl = `http://127.0.0.1:${state.serverPort}`;

  log('info', 'Server initialized', { port: state.serverPort });

  state.startupInProgress = false;
  return serverHandle;
}

/**
 * Verify server startup by polling /health and /ready endpoints.
 */
async function verifyServerStartup(serverHandle) {
  const startTime = Date.now();
  const timeout = config.startupTimeoutMs;

  while (Date.now() - startTime < timeout) {
    // Check if server is listening
    const httpServer = getHttpServer();
    if (httpServer && httpServer.listening) {
      // Poll health endpoint
      const result = await performHealthCheck();
      if (result.healthy && result.ready) {
        log('info', 'Server startup verified', { healthy: true, ready: true, durationMs: Date.now() - startTime });
        return;
      }
    }

    // Wait before next poll
    await sleep(config.startupPollIntervalMs);
  }

  throw new Error(`Server startup verification timed out after ${timeout}ms`);
}

// ============================================================
// Public API
// ============================================================

/**
 * Start the backend manager and initialize the server.
 * @param {Object} options - Options
 * @param {Function} options.log - Logging function
 * @returns {Promise<Object>} Server handle
 */
async function startBackendManager(options = {}) {
  const { log: logFn = console.log } = options;

  log('info', 'Starting backend manager');

  // Initialize server
  const serverHandle = await initializeServer();

  // Start health monitoring
  startHealthCheckTimer();

  // Perform initial health check
  await runHealthCheck();

  log('info', 'Backend manager started', { port: state.serverPort });
  notifyStateChange();

  return serverHandle;
}

/**
 * Stop the backend manager gracefully.
 */
async function stopBackendManager() {
  log('info', 'Stopping backend manager');

  state.gracefulShutdownInProgress = true;
  stopHealthCheckTimer();

  await gracefulShutdownBackend();

  log('info', 'Backend manager stopped');
  notifyStateChange();
}

/**
 * Get current backend status.
 */
function getStatus() {
  return {
    // Server info
    serverPort: state.serverPort,
    serverUrl: state.serverUrl,
    serverRunning: !!state.serverHandle,
    serverListening: getHttpServer()?.listening ?? false,

    // Health
    lastHealthCheck: state.lastHealthCheck,
    lastHealthyCheck: state.lastHealthyCheck,
    consecutiveFailures: state.consecutiveFailures,

    // Restart tracking
    restartAttempts: state.restartAttempts.length,
    maxRestartAttempts: config.maxRestartAttempts,
    restartInProgress: state.restartInProgress,
    currentCooldownMs: state.currentCooldownMs,
    recentAttempts: state.restartAttempts.map(ts => new Date(ts).toISOString()),

    // State flags
    gracefulShutdownInProgress: state.gracefulShutdownInProgress,
    fatalErrorOccurred: state.fatalErrorOccurred,
    startupInProgress: state.startupInProgress,

    // Config
    config,
  };
}

/**
 * Force a restart (for testing or manual trigger).
 */
async function forceRestart(reason = 'manual') {
  return triggerRestart(reason);
}

/**
 * Set callback for state changes.
 */
function onStateChange(callback) {
  state.onStateChange = callback;
}

/**
 * Set callback for restart events.
 */
function onRestart(callback) {
  state.onRestart = callback;
}

/**
 * Set callback for max retries exceeded.
 */
function onMaxRetriesExceeded(callback) {
  state.onMaxRetriesExceeded = callback;
}

/**
 * Mark fatal error - no more restarts allowed.
 */
function markFatalError() {
  state.fatalErrorOccurred = true;
  log('error', 'Fatal error marked - no further restarts will be attempted');
  notifyStateChange();
}

/**
 * Reset fatal error flag (for testing).
 */
function clearFatalError() {
  state.fatalErrorOccurred = false;
  notifyStateChange();
}

module.exports = {
  startBackendManager,
  stopBackendManager,
  getStatus,
  forceRestart,
  onStateChange,
  onRestart,
  onMaxRetriesExceeded,
  markFatalError,
  clearFatalError,
  config,
  // Internal for testing
  _state: state,
  _performHealthCheck: performHealthCheck,
  _gracefulShutdownBackend: gracefulShutdownBackend,
  _clearServerModuleCache: clearServerModuleCache,
};