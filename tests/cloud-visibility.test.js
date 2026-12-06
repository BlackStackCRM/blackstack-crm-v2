/**
 * PHASE 1L — Supabase-backed agency visibility (RLS-governed, fail-closed).
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const { readVisibleAgencyIds } = require_('../server/auth/cloudVisibility');

const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';

function makeClient(rpcHandler, capture) {
  return () => ({
    rpc(fn) {
      if (capture) capture.rpc = fn;
      return typeof rpcHandler === 'function' ? rpcHandler() : Promise.resolve(rpcHandler);
    },
    from() { throw new Error('local table read attempted'); },
  });
}

function deps(rpcHandler, capture, over = {}) {
  return {
    getUserAccessToken: async () => 'tok',
    createAuthedClient: makeClient(rpcHandler, capture),
    decodeToken: () => ({ payload: { sub: SUB } }),
    log: { warn() {} },
    ...over,
  };
}

describe('readVisibleAgencyIds', () => {
  it('returns the platform (MC) subtree from the RPC', async () => {
    const r = await readVisibleAgencyIds(deps({ data: ['a1', 'a2', 'a3'], error: null }));
    expect(r.ok).toBe(true);
    expect(r.ids).toEqual(['a1', 'a2', 'a3']);
  });

  it('returns a distribution agency subtree', async () => {
    const r = await readVisibleAgencyIds(deps({ data: ['a1', 'a2'], error: null }));
    expect(r.ids).toEqual(['a1', 'a2']);
  });

  it('returns a sub-agency subtree', async () => {
    const r = await readVisibleAgencyIds(deps({ data: ['a2', 'a3'], error: null }));
    expect(r.ids).toEqual(['a2', 'a3']);
  });

  it('returns only the customer tenant own agency', async () => {
    const r = await readVisibleAgencyIds(deps({ data: ['a3'], error: null }));
    expect(r.ids).toEqual(['a3']);
  });

  it('handles parent-child (transitive) results as returned by the RPC', async () => {
    const r = await readVisibleAgencyIds(deps({ data: ['a1', 'a2', 'a4'], error: null }));
    expect(r.ids).toEqual(['a1', 'a2', 'a4']);
  });

  it('excludes unauthorized agencies (returns exactly the RLS-scoped RPC result)', async () => {
    const r = await readVisibleAgencyIds(deps({ data: ['a1'], error: null }));
    expect(r.ids).toEqual(['a1']);
    expect(r.ids).not.toContain('zzz');
  });

  it('returns an empty list for an empty result', async () => {
    const r = await readVisibleAgencyIds(deps({ data: [], error: null }));
    expect(r.ok).toBe(true);
    expect(r.ids).toEqual([]);
  });

  it('rejects on an RLS/query failure', async () => {
    const r = await readVisibleAgencyIds(deps({ data: null, error: { message: 'denied' } }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('DB_ERROR');
  });

  it('fails closed on Supabase timeout', async () => {
    const r = await readVisibleAgencyIds(deps(() => new Promise(() => {}), null, { timeoutMs: 40 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('calls the visible_agency_ids RPC', async () => {
    const capture = {};
    await readVisibleAgencyIds(deps({ data: ['a1'], error: null }, capture));
    expect(capture.rpc).toBe('visible_agency_ids');
  });

  it('never falls back to a local database when Supabase is unavailable', async () => {
    const r = await readVisibleAgencyIds(deps({ data: ['a1'], error: null }, null, {
      getUserAccessToken: async () => { throw new Error('offline'); },
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });
});