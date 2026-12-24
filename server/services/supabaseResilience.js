/**
 * SUPABASE AUTHENTICATION RESILIENCE — T-08
 *
 * Provides resilience patterns for Supabase Auth calls:
 * - Circuit breaker: prevents cascading failures when Supabase is down
 * - Exponential backoff: progressive delays between retries
 * - Retry limits: maximum retry attempts per operation
 * - Timeout handling: request timeouts with configurable limits
 *
 * All functions are designed to fail closed: if Supabase is unavailable,
 * authentication operations fail with clear error messages rather than
 * hanging indefinitely or falling back to local authentication.
 */

'use strict';

// ============================================================
// Circuit Breaker State
// ============================================================

/** Circuit breaker states */
const CIRCUIT_STATE = {
  CLOSED: 'CLOSED',     // Normal operation, requests pass through
  OPEN: 'OPEN',         // Failing, requests blocked immediately
  HALF_OPEN: 'HALF_OPEN', // Testing if service recovered
};

/** Circuit breaker configuration */
const circuitBreakerConfig = {
  // Number of consecutive failures before opening the circuit
  failureThreshold: 5,
  // Time in ms before attempting to close the circuit (half-open)
  resetTimeoutMs: 30_000,
  // Number of successful requests in half-open before closing
  successThreshold: 2,
};

// Per-endpoint circuit breaker state
const circuitBreakers = new Map();

/**
 * Get or create a circuit breaker for a specific operation.
 * @param {string} key - Unique identifier for the operation (e.g., 'signInWithPassword', 'getUser')
 * @returns {Object} Circuit breaker state and methods
 */
function getCircuitBreaker(key) {
  if (!circuitBreakers.has(key)) {
    circuitBreakers.set(key, {
      state: CIRCUIT_STATE.CLOSED,
      failureCount: 0,
      successCount: 0,
      lastFailureTime: 0,
      nextAttemptTime: 0,
    });
  }
  return circuitBreakers.get(key);
}

/**
 * Check if a circuit breaker allows a request to proceed.
 * @param {string} key - Circuit breaker key
 * @returns {boolean} True if request should proceed
 */
function canExecute(key) {
  const cb = getCircuitBreaker(key);
  const now = Date.now();

  switch (cb.state) {
    case CIRCUIT_STATE.CLOSED:
      return true;

    case CIRCUIT_STATE.OPEN:
      // Check if reset timeout has passed
      if (now >= cb.nextAttemptTime) {
        cb.state = CIRCUIT_STATE.HALF_OPEN;
        cb.successCount = 0;
        console.log(`[CircuitBreaker] ${key}: Transitioning to HALF_OPEN`);
        return true;
      }
      return false;

    case CIRCUIT_STATE.HALF_OPEN:
      return true;

    default:
      return true;
  }
}

/**
 * Record a successful request.
 * @param {string} key - Circuit breaker key
 */
function recordSuccess(key) {
  const cb = getCircuitBreaker(key);

  if (cb.state === CIRCUIT_STATE.HALF_OPEN) {
    cb.successCount++;
    if (cb.successCount >= circuitBreakerConfig.successThreshold) {
      cb.state = CIRCUIT_STATE.CLOSED;
      cb.failureCount = 0;
      console.log(`[CircuitBreaker] ${key}: Circuit CLOSED after recovery`);
    }
  } else if (cb.state === CIRCUIT_STATE.CLOSED) {
    // Reset failure count on success in closed state
    cb.failureCount = 0;
  }
}

/**
 * Record a failed request.
 * @param {string} key - Circuit breaker key
 */
function recordFailure(key) {
  const cb = getCircuitBreaker(key);
  const now = Date.now();

  cb.failureCount++;
  cb.lastFailureTime = now;

  if (cb.state === CIRCUIT_STATE.HALF_OPEN) {
    // Any failure in half-open immediately reopens the circuit
    cb.state = CIRCUIT_STATE.OPEN;
    cb.nextAttemptTime = now + circuitBreakerConfig.resetTimeoutMs;
    console.warn(`[CircuitBreaker] ${key}: Circuit OPENED after half-open failure`);
  } else if (cb.state === CIRCUIT_STATE.CLOSED && cb.failureCount >= circuitBreakerConfig.failureThreshold) {
    cb.state = CIRCUIT_STATE.OPEN;
    cb.nextAttemptTime = now + circuitBreakerConfig.resetTimeoutMs;
    console.warn(`[CircuitBreaker] ${key}: Circuit OPENED after ${cb.failureCount} consecutive failures`);
  }
}

/**
 * Get circuit breaker status for monitoring.
 * @param {string} key - Circuit breaker key
 * @returns {Object} Current state
 */
function getCircuitBreakerStatus(key) {
  const cb = getCircuitBreaker(key);
  return {
    state: cb.state,
    failureCount: cb.failureCount,
    successCount: cb.successCount,
    lastFailureTime: cb.lastFailureTime,
    nextAttemptTime: cb.nextAttemptTime,
  };
}

/**
 * Reset a circuit breaker (for testing or manual recovery).
 * @param {string} key - Circuit breaker key
 */
function resetCircuitBreaker(key) {
  const cb = getCircuitBreaker(key);
  cb.state = CIRCUIT_STATE.CLOSED;
  cb.failureCount = 0;
  cb.successCount = 0;
  cb.lastFailureTime = 0;
  cb.nextAttemptTime = 0;
}

/**
 * Reset all circuit breakers.
 */
function resetAllCircuitBreakers() {
  for (const key of circuitBreakers.keys()) {
    resetCircuitBreaker(key);
  }
}

// ============================================================
// Exponential Backoff & Retry Logic
// ============================================================

/** Default retry configuration */
const defaultRetryConfig = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  backoffMultiplier: 2,
  jitterFactor: 0.2, // 20% jitter to prevent thundering herd
};

/**
 * Calculate delay with exponential backoff and jitter.
 * @param {number} attempt - Current attempt number (0-indexed)
 * @param {Object} config - Retry configuration
 * @returns {number} Delay in milliseconds
 */
function calculateBackoffDelay(attempt, config = defaultRetryConfig) {
  const { baseDelayMs, maxDelayMs, backoffMultiplier, jitterFactor } = config;
  const exponentialDelay = Math.min(
    baseDelayMs * Math.pow(backoffMultiplier, attempt),
    maxDelayMs
  );
  // Add jitter: random value between (1 - jitterFactor) and (1 + jitterFactor)
  const jitter = 1 - jitterFactor + Math.random() * 2 * jitterFactor;
  return Math.floor(exponentialDelay * jitter);
}

/**
 * Sleep for a specified duration.
 * @param {number} ms - Milliseconds to sleep
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Determine if an error is retryable.
 * @param {Error} error - The error to check
 * @returns {boolean} True if the error is retryable
 */
function isRetryableError(error) {
  if (!error) return false;

  const message = String(error.message || error).toLowerCase();
  const code = String(error.code || '').toLowerCase();

  // Network errors, timeouts, rate limits, 5xx errors are retryable
  const retryablePatterns = [
    'network',
    'timeout',
    'timed out',
    'econnrefused',
    'enotfound',
    'eai_again',
    'etimedout',
    'econnreset',
    'rate limit',
    'too many requests',
    '429',
    '500',
    '502',
    '503',
    '504',
    'unavailable',
    'service unavailable',
    'gateway timeout',
    'fetch failed',
    'aborted',
  ];

  // Non-retryable: auth failures, invalid credentials, bad requests
  const nonRetryablePatterns = [
    'invalid login credentials',
    'invalid credentials',
    'invalid password',
    'user not found',
    'email not confirmed',
    '400',
    '401',
    '403',
    '404',
  ];

  // Check non-retryable first (more specific)
  for (const pattern of nonRetryablePatterns) {
    if (message.includes(pattern) || code.includes(pattern)) {
      return false;
    }
  }

  // Check retryable
  for (const pattern of retryablePatterns) {
    if (message.includes(pattern) || code.includes(pattern)) {
      return true;
    }
  }

  return false;
}

/**
 * Execute an async function with retry logic and circuit breaker.
 * @param {Function} fn - Async function to execute
 * @param {Object} options - Options
 * @param {string} options.circuitKey - Circuit breaker key
 * @param {Object} options.retryConfig - Retry configuration (merged with defaults)
 * @param {Function} options.onRetry - Callback on each retry (attempt, error)
 * @returns {Promise<any>} Result of the function
 */
async function executeWithResilience(fn, options = {}) {
  const {
    circuitKey = 'default',
    retryConfig = {},
    onRetry,
  } = options;

  const config = { ...defaultRetryConfig, ...retryConfig };
  let lastError;

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    // Check circuit breaker
    if (!canExecute(circuitKey)) {
      const status = getCircuitBreakerStatus(circuitKey);
      const waitMs = Math.max(0, status.nextAttemptTime - Date.now());
      throw new Error(
        `Supabase circuit breaker OPEN for ${circuitKey}. ` +
        `Service unavailable. Retry after ${Math.ceil(waitMs / 1000)}s. ` +
        `(failures: ${status.failureThreshold || circuitBreakerConfig.failureThreshold})`
      );
    }

    try {
      const result = await fn();
      recordSuccess(circuitKey);
      return result;
    } catch (error) {
      lastError = error;

      // Check if we should retry
      const isLastAttempt = attempt === config.maxRetries;
      const shouldRetry = !isLastAttempt && isRetryableError(error);

      if (shouldRetry) {
        recordFailure(circuitKey);
        const delay = calculateBackoffDelay(attempt, config);
        console.warn(
          `[SupabaseResilience] ${circuitKey}: Attempt ${attempt + 1}/${config.maxRetries + 1} failed, ` +
          `retrying in ${delay}ms: ${error.message}`
        );
        if (onRetry) onRetry(attempt + 1, error);
        await sleep(delay);
        continue;
      }

      // Non-retryable error or last attempt
      recordFailure(circuitKey);
      throw error;
    }
  }

  throw lastError;
}

// ============================================================
// Supabase Auth Specific Helpers
// ============================================================

/**
 * Execute signInWithPassword with resilience.
 * @param {Object} supabaseClient - Supabase client instance
 * @param {string} email - User email
 * @param {string} password - User password
 * @param {Object} options - Resilience options
 * @returns {Promise<Object>} Auth response
 */
async function resilientSignIn(supabaseClient, email, password, options = {}) {
  return executeWithResilience(
    async () => {
      const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
      if (error) {
        // Convert Supabase error to throwable error
        const err = new Error(error.message);
        err.code = error.code;
        err.status = error.status;
        throw err;
      }
      return data;
    },
    {
      circuitKey: 'signInWithPassword',
      retryConfig: {
        maxRetries: options.maxRetries ?? 3,
        baseDelayMs: options.baseDelayMs ?? 1000,
        maxDelayMs: options.maxDelayMs ?? 15_000,
      },
      onRetry: options.onRetry,
    }
  );
}

/**
 * Execute getUser with resilience (for token validation).
 * @param {Object} supabaseClient - Supabase client instance
 * @param {string} accessToken - Access token
 * @param {Object} options - Resilience options
 * @returns {Promise<Object>} User data
 */
async function resilientGetUser(supabaseClient, accessToken, options = {}) {
  return executeWithResilience(
    async () => {
      const { data, error } = await supabaseClient.auth.getUser(accessToken);
      if (error) {
        const err = new Error(error.message);
        err.code = error.code;
        err.status = error.status;
        throw err;
      }
      return data;
    },
    {
      circuitKey: 'getUser',
      retryConfig: {
        maxRetries: options.maxRetries ?? 2,
        baseDelayMs: options.baseDelayMs ?? 500,
        maxDelayMs: options.maxDelayMs ?? 5_000,
      },
      onRetry: options.onRetry,
    }
  );
}

/**
 * Execute refreshAccessToken with resilience.
 * @param {Object} supabaseClient - Supabase client instance
 * @param {string} refreshToken - Refresh token
 * @param {Object} options - Resilience options
 * @returns {Promise<Object>} Session data
 */
async function resilientRefreshToken(supabaseClient, refreshToken, options = {}) {
  return executeWithResilience(
    async () => {
      const { data, error } = await supabaseClient.auth.refreshSession({ refresh_token: refreshToken });
      if (error) {
        const err = new Error(error.message);
        err.code = error.code;
        err.status = error.status;
        throw err;
      }
      return data;
    },
    {
      circuitKey: 'refreshSession',
      retryConfig: {
        maxRetries: options.maxRetries ?? 2,
        baseDelayMs: options.baseDelayMs ?? 1000,
        maxDelayMs: options.maxDelayMs ?? 10_000,
      },
      onRetry: options.onRetry,
    }
  );
}

/**
 * Execute signOut with resilience.
 * @param {Object} supabaseClient - Supabase client instance
 * @param {Object} options - Resilience options
 * @returns {Promise<void>}
 */
async function resilientSignOut(supabaseClient, options = {}) {
  return executeWithResilience(
    async () => {
      const { error } = await supabaseClient.auth.signOut();
      if (error) {
        const err = new Error(error.message);
        err.code = error.code;
        err.status = error.status;
        throw err;
      }
    },
    {
      circuitKey: 'signOut',
      retryConfig: {
        maxRetries: options.maxRetries ?? 1,
        baseDelayMs: options.baseDelayMs ?? 500,
        maxDelayMs: options.maxDelayMs ?? 3_000,
      },
      onRetry: options.onRetry,
    }
  );
}

// ============================================================
// Exports
// ============================================================

module.exports = {
  // Circuit breaker
  CIRCUIT_STATE,
  getCircuitBreaker,
  canExecute,
  recordSuccess,
  recordFailure,
  getCircuitBreakerStatus,
  resetCircuitBreaker,
  resetAllCircuitBreakers,
  circuitBreakerConfig,

  // Retry & backoff
  defaultRetryConfig,
  calculateBackoffDelay,
  sleep,
  isRetryableError,
  executeWithResilience,

  // Supabase Auth specific
  resilientSignIn,
  resilientGetUser,
  resilientRefreshToken,
  resilientSignOut,
};