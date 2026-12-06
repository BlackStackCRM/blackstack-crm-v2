/**
 * PHASE 1K — Supabase-backed account validity (fail-closed).
 *
 * Exercises verifyAccountActive() with an injected token client covering:
 * active, inactive, missing, invalid token, no token, unavailable/timeout,
 * query error, thrown DB error, correct identity scoping, and the guarantee
 * that no local database fallback can authorize.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const { verifyAccountActive } = require_('../server/auth/accountValidity');

const SUB = '11111111-2222-3333-4444-555555555555';
const decode = (sub = SUB) => () => (sub ? { payload: { sub } } : { payload: {} });

/** Build a fake authed client whose profiles query resolves to `behavior`. */
function clientReturning(behavior, capture) {
  return () => ({
    from(table) {
      return {
        select(cols) {
          return {
            eq(col, val) {
              if (capture) capture.table = table, capture.cols = cols, capture.col = col, capture.val = val;
              return {
                limit() {
                  return typeof behavior === 'function' ? behavior() : Promise.resolve(behavior);
                },
              };
            },
          };
        },
      };
    },
  });
}

function baseDeps(over = {}) {
  return {
    getUserAccessToken: async () => 'access-token',
    createAuthedClient: clientReturning({ data: [{ user_id: SUB, is_active: true }], error: null }),
    decodeToken: decode(),
    log: { warn() {} },
    ...over,
  };
}

describe('verifyAccountActive', () => {
  it('allows an active profile', async () => {
    const r = await verifyAccountActive(baseDeps());
    expect(r).toEqual({ ok: true, userId: SUB });
  });

  it('rejects an inactive profile', async () => {
    const r = await verifyAccountActive(baseDeps({
      createAuthedClient: clientReturning({ data: [{ user_id: SUB, is_active: false }], error: null }),
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('INACTIVE');
  });

  it('rejects a missing profile', async () => {
    const r = await verifyAccountActive(baseDeps({
      createAuthedClient: clientReturning({ data: [], error: null }),
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('NO_PROFILE');
  });

  it('rejects an invalid token (no subject)', async () => {
    const r = await verifyAccountActive(baseDeps({ decodeToken: decode(null) }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('INVALID_TOKEN');
  });

  it('rejects when no access token can be obtained', async () => {
    const r = await verifyAccountActive(baseDeps({ getUserAccessToken: async () => null }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('NO_TOKEN');
  });

  it('fails closed when Supabase is unavailable (token acquisition throws)', async () => {
    const r = await verifyAccountActive(baseDeps({
      getUserAccessToken: async () => { throw new Error('ECONNREFUSED'); },
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('fails closed on token-acquisition timeout', async () => {
    const r = await verifyAccountActive(baseDeps({
      getUserAccessToken: () => new Promise(() => {}),
      timeoutMs: 40,
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('fails closed on profile-query timeout', async () => {
    const r = await verifyAccountActive(baseDeps({
      createAuthedClient: clientReturning(() => new Promise(() => {})),
      timeoutMs: 40,
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('rejects on a Supabase query error', async () => {
    const r = await verifyAccountActive(baseDeps({
      createAuthedClient: clientReturning({ data: null, error: { message: 'boom' } }),
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('DB_ERROR');
  });

  it('rejects safely on an unexpected thrown DB error', async () => {
    const r = await verifyAccountActive(baseDeps({
      createAuthedClient: clientReturning(() => { throw new Error('unexpected'); }),
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('DB_ERROR');
  });

  it('scopes the profile query to the authenticated user identity', async () => {
    const capture = {};
    await verifyAccountActive(baseDeps({ createAuthedClient: clientReturning(
      { data: [{ user_id: SUB, is_active: true }], error: null }, capture,
    ) }));
    expect(capture.table).toBe('profiles');
    expect(capture.col).toBe('user_id');
    expect(capture.val).toBe(SUB);
  });

  it('never authorizes from a local fallback when Supabase cannot confirm', async () => {
    // No db handle is even accepted by verifyAccountActive: the only path to
    // ok:true is a Supabase profile row with is_active !== false.
    const r = await verifyAccountActive(baseDeps({
      getUserAccessToken: async () => { throw new Error('offline'); },
    }));
    expect(r.ok).toBe(false);
  });
});