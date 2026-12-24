/**
 * Background retry worker for Supabase cloud sync failures.
 *
 * What this module does:
 *   - Periodically invokes `retryPending(db)` from `server/services/supabase.service.js`
 *     to re-send every PENDING / FAILED cloud sync record to Supabase.
 *   - Uses a dedicated database connection (T-05): separate from HTTP handlers.
 *   - Interval is configurable via `SYNC_RETRY_INTERVAL_MS` (default 30000 ms).
 *   - Serializes retry passes in-process (a single worker at a time).
 *   - Logs retry failures; never crashes the server.
 *   - Stops cleanly on `SIGTERM` / `SIGINT` (graceful shutdown).
 *   - Starts only AFTER migrations have succeeded and the DB connection is bound.
 *
 * T-07 Improvements:
 *   - Crash protection: Uncaught errors in worker passes are caught and logged,
 *     never propagated to crash the main process.
 *   - Duplicate prevention: startRetryWorker() is idempotent and returns the
 *     existing timer without creating a second worker.
 *   - Clean shutdown: stopRetryWorker() waits for in-flight pass with timeout,
 *     returns a promise for callers that need to await completion.
 *   - Structured logging: All logs include worker name, timestamp, and
 *     correlation IDs where applicable.
 *
 * Design notes (verified against real code):
 *   - `retryPending(db)` (server/services/supabase.service.js:200) is SYNCHRONOUS.
 *     It uses `db.all() / db.get() / db.run()` and returns an array of results.
 *   - The retry policy is already enforced inside `retryPending()`:
 *       WHERE status IN ('PENDING','FAILED') ORDER BY (FAILED first) ...
 *     attempts incremented on each failure; records are never re-sent if `SYNCED`.
 *   - `markRetrySuccess` / `markRetryFailure` update `cloud_sync_status`.
 *   - No secrets are used or logged: the service role key is read only inside
 *     `getClient()` (server/services/supabase.service.js:154).
 */
'use strict';

const { getWorkerConnection, closeWorkerConnection } = require('../utils/db');
const { retryPending } = require('../services/supabase.service.js');

/** Interval in milliseconds; configurable via env (default 30000). */
function resolveRetryInterval(raw) {
  const ms = Number(raw);
  if (Number.isInteger(ms) && ms > 0 && ms <= 86_400_000) {
    return ms;
  }
  const fallback = 30_000; // 30 seconds
  console.warn(
    `[retry-worker] Invalid SYNC_RETRY_INTERVAL_MS="${raw}" (must be a positive integer ms <= 86400000). Falling back to ${fallback} ms.`,
  );
  return fallback;
}

const RETRY_INTERVAL_MS = resolveRetryInterval(process.env.SYNC_RETRY_INTERVAL_MS);

// T-07: Shutdown timeout for in-flight pass (ms)
const SHUTDOWN_TIMEOUT_MS = 10_000;

// Guards against overlapping retry passes (synchronous `retryPending` has no
// native overlap; this is an extra safety net if the contract ever becomes async).
let isRetrying = false;
let retryTimer = null;
let workerPaused = false;
let _started = false; // T-07: Track if worker has been started (duplicate prevention)

// Injected provider so tests can point the worker at a stubbed connection without
// touching the real server DB. By default it returns the project's real
// ConnectionAdapter (server/utils/db.js -> DatabaseConnection.connect()).
function getConnectionAdapter() {
  return getWorkerConnection('retry-worker');
}

/**
 * Generate a simple correlation ID for structured logging.
 */
function generateCorrelationId() {
  return Math.random().toString(36).substring(2, 10);
}

/**
 * Structured log helper for retry worker.
 */
function logStructured(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    worker: 'retry-worker',
    correlationId: meta.correlationId || generateCorrelationId(),
    message,
    ...meta,
  };
  console[level === 'error' ? 'error' : 'log'](JSON.stringify(entry));
}

/**
 * Run a single retry pass with crash protection.
 *
 * Safe to call multiple times: `isRetrying` prevents two passes at once.
 * Never throws: a failure is logged and `isRetrying` is cleared in `finally`.
 * T-07: Wrapped in try/catch to prevent worker crashes from taking down the process.
 */
let inFlightPass = null; // Promise of the currently running pass, if any

function runRetryPass() {
  if (workerPaused) return Promise.resolve();
  if (isRetrying) {
    return inFlightPass || Promise.resolve();
  }
  isRetrying = true;
  const correlationId = generateCorrelationId();

  // FIX 2 (audit 2026-11-02): retryPending is now async (it performs a cloud
  // delete for locally-removed agencies before purging their sync row), so it
  // returns a Promise. Await it inside an async wrapper; the try/finally still
  // guarantees isRetrying is cleared, and a rejection is logged, not thrown.
  inFlightPass = (async () => {
    const passStart = Date.now();
    try {
      const db = getConnectionAdapter();
      if (!db) {
        logStructured('warn', 'No database connection available', { correlationId });
        return;
      }
      const results = await retryPending(db);
      const durationMs = Date.now() - passStart;
      if (results && results.length) {
        logStructured('info', 'Retry pass completed', {
          correlationId,
          durationMs,
          recordsProcessed: results.length,
          synced: results.filter(r => r.status === 'SYNCED').length,
          failed: results.filter(r => r.status === 'FAILED').length,
        });
      } else {
        logStructured('debug', 'Retry pass completed - no pending records', {
          correlationId,
          durationMs,
        });
      }
    } catch (err) {
      const durationMs = Date.now() - passStart;
      logStructured('error', 'Retry pass failed', {
        correlationId,
        durationMs,
        error: err && err.message ? err.message : String(err),
        stack: err && err.stack,
      });
    } finally {
      isRetrying = false;
      inFlightPass = null;
    }
  })();

  // T-07: Add crash protection - catch any unhandled rejections from the async wrapper
  inFlightPass.catch((err) => {
    logStructured('error', 'Unhandled error in retry pass wrapper', {
      correlationId,
      error: err && err.message ? err.message : String(err),
      stack: err && err.stack,
    });
    isRetrying = false;
    inFlightPass = null;
  });

  return inFlightPass;
}

/**
 * Start the periodic retry worker.
 *
 * Spawns an immediate first pass, then a repeating timer at `RETRY_INTERVAL_MS`.
 * Returns the interval ID (for use by `stopRetryWorker`).
 * T-07: Idempotent - returns existing timer if already started (duplicate prevention).
 */
function startRetryWorker() {
  if (_started && retryTimer) {
    logStructured('warn', 'Worker already started, returning existing timer');
    return retryTimer;
  }
  if (retryTimer) {
    logStructured('warn', 'Worker timer exists but _started flag is false, resetting');
    clearInterval(retryTimer);
    retryTimer = null;
  }

  _started = true;
  logStructured('info', 'Starting retry worker', { intervalMs: RETRY_INTERVAL_MS });

  // First pass runs immediately on start (no delay).
  runRetryPass();
  retryTimer = setInterval(() => {
    runRetryPass();
  }, RETRY_INTERVAL_MS);

  // T-07: Unref the timer so it doesn't keep the process alive
  if (retryTimer.unref) retryTimer.unref();

  return retryTimer;
}

/**
 * Stop the periodic retry worker with clean shutdown.
 *
 * - Clears the interval timer.
 * - Waits for in-flight pass to complete with timeout (internal, fire-and-forget).
 * - Returns `undefined` for backward compatibility (fire-and-forget graceful shutdown).
 * - Callers that need to await completion should use `stopRetryWorkerAndWait()`.
 * - All timers are `unref()`'d so they cannot keep the process alive.
 *
 * Safe to call when the worker was never started.
 * T-07: Returns undefined for backward compatibility; use stopRetryWorkerAndWait() for awaitable shutdown.
 */
function stopRetryWorker() {
  if (!_started && !retryTimer && !inFlightPass && !isRetrying) {
    logStructured('info', 'Worker not running, nothing to stop');
    return undefined;
  }

  logStructured('info', 'Stopping retry worker');
  _started = false;

  // Clear the interval timer
  if (retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }

  // Fire-and-forget: wait for in-flight pass with timeout
  const waitForPass = async () => {
    if (inFlightPass) {
      logStructured('info', 'Waiting for in-flight retry pass to complete');
      try {
        await Promise.race([
          inFlightPass,
          new Promise((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS).unref()),
        ]);
        logStructured('info', 'In-flight retry pass completed');
      } catch (err) {
        logStructured('warn', 'In-flight retry pass threw during shutdown', {
          error: err && err.message ? err.message : String(err),
        });
      }
      return;
    }
    if (isRetrying) {
      logStructured('info', 'Waiting for retry pass flag to clear');
      await new Promise((resolve) => {
        const check = () => {
          if (!isRetrying) {
            resolve();
          } else {
            setTimeout(check, 20).unref();
          }
        };
        check();
        // Timeout safety net
        setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref();
      });
      logStructured('info', 'Retry pass flag cleared');
    }
  };

  // Start the async wait but don't return it (fire-and-forget for backward compat)
  waitForPass().finally(() => {
    logStructured('info', 'Retry worker stopped');
  });

  return undefined;
}

/**
 * Stop the periodic retry worker and wait for completion.
 *
 * Unlike `stopRetryWorker()`, this function returns a Promise that resolves
 * when the worker has fully stopped (in-flight pass completed or timed out).
 * Use this when you need to ensure shutdown is complete before proceeding.
 *
 * @returns {Promise<void>} Resolves when worker is fully stopped
 */
async function stopRetryWorkerAndWait() {
  if (!_started && !retryTimer && !inFlightPass && !isRetrying) {
    logStructured('info', 'Worker not running, nothing to stop');
    return;
  }

  logStructured('info', 'Stopping retry worker (awaiting)');
  _started = false;

  // Clear the interval timer
  if (retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }

  // Wait for in-flight pass with timeout
  if (inFlightPass) {
    logStructured('info', 'Waiting for in-flight retry pass to complete');
    try {
      await Promise.race([
        inFlightPass,
        new Promise((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS).unref()),
      ]);
      logStructured('info', 'In-flight retry pass completed');
    } catch (err) {
      logStructured('warn', 'In-flight retry pass threw during shutdown', {
        error: err && err.message ? err.message : String(err),
      });
    }
    return;
  }
  if (isRetrying) {
    logStructured('info', 'Waiting for retry pass flag to clear');
    await new Promise((resolve) => {
      const check = () => {
        if (!isRetrying) {
          resolve();
        } else {
          setTimeout(check, 20).unref();
        }
      };
      check();
      // Timeout safety net
      setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref();
    });
    logStructured('info', 'Retry pass flag cleared');
  }

  logStructured('info', 'Retry worker stopped');
}

/** Pause retry scheduling and wait for the current pass before a destructive purge. */
async function pauseRetryWorker() {
  workerPaused = true;
  if (retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
  if (inFlightPass) await inFlightPass;
}

/** Resume periodic retries without triggering an immediate sync pass. */
function resumeRetryWorker() {
  if (!workerPaused) return;
  workerPaused = false;
  if (!retryTimer && _started) {
    retryTimer = setInterval(() => runRetryPass(), RETRY_INTERVAL_MS);
    if (retryTimer.unref) retryTimer.unref();
  }
}

/**
 * Get worker status for monitoring.
 */
function getWorkerStatus() {
  return {
    started: _started,
    paused: workerPaused,
    retrying: isRetrying,
    hasInFlightPass: !!inFlightPass,
    hasTimer: !!retryTimer,
    intervalMs: RETRY_INTERVAL_MS,
  };
}

module.exports = {
  runRetryPass,
  startRetryWorker,
  stopRetryWorker,
  stopRetryWorkerAndWait,
  pauseRetryWorker,
  resumeRetryWorker,
  getWorkerStatus,
  RETRY_INTERVAL_MS,
};
