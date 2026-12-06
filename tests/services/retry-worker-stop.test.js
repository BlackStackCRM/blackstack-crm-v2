/**
 * Focused tests for the retry worker stop path (G5).
 *
 * The `isRetrying` fallback inside `stopRetryWorker()` is only reachable when a
 * pass is running without a registered `inFlightPass`. `runRetryPass()` always
 * sets `inFlightPass` before awaiting, so the fallback is defensive. These tests
 * lock in the observable contract of `stopRetryWorker()`:
 *   - safe to call when the worker was never started (documented behaviour),
 *   - idempotent and non-throwing when called repeatedly,
 *   - returns `undefined` (fire-and-forget graceful shutdown, as before).
 *
 * The worker is loaded against a throwaway SQLite path so no real DB is touched.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const THROWAWAY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-worker-stop-'));
const WORKER_PATH = path.join(__dirname, '..', '..', 'server', 'services', 'retry-worker.js');

let testDbFile;

beforeEach(() => {
  testDbFile = path.join(THROWAWAY_DIR, `test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  process.env.DB_PATH = testDbFile;
  process.env.SYNC_RETRY_INTERVAL_MS = '500';
  delete require_.cache[require_.resolve(WORKER_PATH)];
});

afterEach(() => {
  delete process.env.DB_PATH;
  delete process.env.SYNC_RETRY_INTERVAL_MS;
  try {
    if (fs.existsSync(testDbFile)) fs.unlinkSync(testDbFile);
  } catch {
    /* ignore */
  }
});

describe('retry worker: stopRetryWorker control flow', () => {
  it('is a safe no-op when the worker was never started', () => {
    const { stopRetryWorker } = require_(WORKER_PATH);
    expect(() => stopRetryWorker()).not.toThrow();
    expect(stopRetryWorker()).toBeUndefined();
  });

  it('is idempotent and never throws when called repeatedly', () => {
    const { stopRetryWorker } = require_(WORKER_PATH);
    expect(() => {
      stopRetryWorker();
      stopRetryWorker();
      stopRetryWorker();
    }).not.toThrow();
  });

  it('does not schedule an unhandled rejection after stop (no dangling resolver)', async () => {
    const { stopRetryWorker } = require_(WORKER_PATH);
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      stopRetryWorker();
      await new Promise((r) => setTimeout(r, 60));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});