const { WalletSubscriptionService } = require('./walletSubscription.service');
const { getWorkerConnection, closeWorkerConnection } = require('../utils/db');

let timer = null;
let busy = false;
let _started = false; // T-07: Track if worker has been started (duplicate prevention)

/** T-07: Shutdown timeout for in-flight pass (ms) */
const SHUTDOWN_TIMEOUT_MS = 10_000;

/** T-07: Generate a simple correlation ID for structured logging. */
function generateCorrelationId() {
  return Math.random().toString(36).substring(2, 10);
}

/** T-07: Structured log helper for subscription worker. */
function logStructured(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    worker: 'subscription-worker',
    correlationId: meta.correlationId || generateCorrelationId(),
    message,
    ...meta,
  };
  console[level === 'error' ? 'error' : 'log'](JSON.stringify(entry));
}

function startSubscriptionRenewalWorker() {
  if (_started && timer) {
    logStructured('warn', 'Worker already started, returning existing timer');
    return;
  }
  if (timer) {
    logStructured('warn', 'Worker timer exists but _started flag is false, resetting');
    clearInterval(timer);
    timer = null;
  }

  _started = true;
  logStructured('info', 'Starting subscription renewal worker', { intervalMs: 5 * 60 * 1000 });

  const run = async () => {
    if (busy) {
      logStructured('debug', 'Worker busy, skipping this pass');
      return;
    }
    const correlationId = generateCorrelationId();
    const passStart = Date.now();
    busy = true;
    // T-05: Use dedicated connection for subscription worker
    const db = getWorkerConnection('subscription-worker');
    try {
      const service = new WalletSubscriptionService(db);
      await service.renewDue();
      await service.expireDue();
      logStructured('info', 'Subscription renewal pass completed', {
        correlationId,
        durationMs: Date.now() - passStart,
      });
    }
    catch (err) {
      logStructured('error', 'Renewal worker pass failed', {
        correlationId,
        durationMs: Date.now() - passStart,
        error: err && err.message ? err.message : String(err),
        stack: err && err.stack,
      });
    }
    finally {
      busy = false;
    }
  };

  // Run once on boot and then every five minutes. The due-time query and
  // idempotency key make overlapping/restarted worker passes safe.
  run();
  timer = setInterval(run, 5 * 60 * 1000);
  if (timer.unref) timer.unref();
}

/** T-07: Stop the subscription renewal worker with clean shutdown. Returns undefined for backward compat. */
function stopSubscriptionRenewalWorker() {
  if (!_started && !timer && !busy) {
    logStructured('info', 'Worker not running, nothing to stop');
    return undefined;
  }

  logStructured('info', 'Stopping subscription renewal worker');
  _started = false;

  // Clear the interval timer
  if (timer) {
    clearInterval(timer);
    timer = null;
  }

  // Fire-and-forget: wait for in-flight pass with timeout
  const waitForPass = async () => {
    if (busy) {
      logStructured('info', 'Waiting for in-flight subscription pass to complete');
      await new Promise((resolve) => {
        const check = () => {
          if (!busy) {
            resolve();
          } else {
            setTimeout(check, 20).unref();
          }
        };
        check();
        // Timeout safety net
        setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref();
      });
      logStructured('info', 'In-flight subscription pass completed');
    }
  };

  // Start the async wait but don't return it (fire-and-forget for backward compat)
  waitForPass().finally(() => {
    // T-05: Close the worker's dedicated connection
    closeWorkerConnection('subscription-worker');
    logStructured('info', 'Subscription renewal worker stopped');
  });

  return undefined;
}

/** T-07: Stop the subscription renewal worker and wait for completion. */
async function stopSubscriptionRenewalWorkerAndWait() {
  if (!_started && !timer && !busy) {
    logStructured('info', 'Worker not running, nothing to stop');
    return;
  }

  logStructured('info', 'Stopping subscription renewal worker (awaiting)');
  _started = false;

  // Clear the interval timer
  if (timer) {
    clearInterval(timer);
    timer = null;
  }

  // Wait for in-flight pass with timeout
  if (busy) {
    logStructured('info', 'Waiting for in-flight subscription pass to complete');
    await new Promise((resolve) => {
      const check = () => {
        if (!busy) {
          resolve();
        } else {
          setTimeout(check, 20).unref();
        }
      };
      check();
      // Timeout safety net
      setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref();
    });
    logStructured('info', 'In-flight subscription pass completed');
  }

  // T-05: Close the worker's dedicated connection
  closeWorkerConnection('subscription-worker');
  logStructured('info', 'Subscription renewal worker stopped');
}

/** T-07: Get worker status for monitoring. */
function getWorkerStatus() {
  return {
    started: _started,
    busy,
    hasTimer: !!timer,
    intervalMs: 5 * 60 * 1000,
  };
}

module.exports = { startSubscriptionRenewalWorker, stopSubscriptionRenewalWorker, stopSubscriptionRenewalWorkerAndWait, getWorkerStatus };
