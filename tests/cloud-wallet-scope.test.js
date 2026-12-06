/**
 * PHASE 1N-A — Supabase-backed Wallet scope (fail-closed, no local fallback).
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const { readWalletScope } = require_('../server/auth/cloudWalletScope');

const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';

function makeClient(handlers, capture) {
  return () => ({
    from(table) {
      return {
        select(cols) {
          const resolve = () => {
            const h = handlers[table];
            if (!h) return Promise.resolve({ data: null, error: null });
            return typeof h === 'function' ? h() : Promise.resolve(h);
          };
          const result = resolve();
          const eqFn = (col, val) => {
            if (capture) capture[table] = { cols, col, val };
            return { limit() { return result; }, then: result.then.bind(result), catch: result.catch.bind(result) };
          };
          const inFn = (col, vals) => {
            if (capture) capture[table + '_in'] = { cols, col, vals };
            return { then: result.then.bind(result), catch: result.catch.bind(result) };
          };
          return { eq: eqFn, in: inFn, then: result.then.bind(result), catch: result.catch.bind(result) };
        },
      };
    },
    rpc(fn) {
      if (capture) capture.rpc = fn;
      const h = handlers.rpc && handlers.rpc[fn];
      if (!h) {
        // single rpc handler fallback
        const single = handlers.rpcSingle;
        if (single) return typeof single === 'function' ? single() : Promise.resolve(single);
        return Promise.resolve({ data: null, error: null });
      }
      return typeof h === 'function' ? h() : Promise.resolve(h);
    },
  });
}

function deps(handlers, capture, over = {}) {
  return {
    claimRole: 'agency',
    getUserAccessToken: async () => 'tok',
    createAuthedClient: makeClient(handlers, capture),
    decodeToken: () => ({ payload: { sub: SUB } }),
    log: { warn() {} },
    ...over,
  };
}

const AGENCY_PROFILE = { profiles: { data: [{ user_id: SUB, role: 'agency', agency_id: 'ag1', is_active: true }], error: null } };

describe('readWalletScope', () => {
  it('Distribution: returns visible agencies and their companies', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: ['ag1', 'ag2'], error: null } },
      profiles: AGENCY_PROFILE.profiles,
      agencies: { data: [{ id: 'ag1', company_id: 'co1' }, { id: 'ag2', company_id: 'co2' }], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [{ id: 'co1', name: 'C1', status: 'ACTIVE' }, { id: 'co2', name: 'C2', status: 'ACTIVE' }], error: null },
      agency_parent_relationships: { data: [], error: null },
    }));
    expect(r.ok).toBe(true);
    expect(r.role).toBe('agency');
    expect(r.accessibleCompanyIds).toEqual(expect.arrayContaining(['co1', 'co2']));
    expect(r.visibleAgencyIds).toEqual(['ag1', 'ag2']);
  });

  it('Sub-Agency: scoped to its subtree', async () => {
    const r = await readWalletScope(deps({
      claimRole: 'sub_agency',
      rpc: { visible_agency_ids: { data: ['ag2'], error: null } },
      profiles: { profiles: { data: [{ user_id: SUB, role: 'sub_agency', agency_id: 'ag2', is_active: true }], error: null } }.profiles,
      agencies: { data: [{ id: 'ag2', company_id: 'co2' }], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [{ id: 'co2', name: 'C2', status: 'ACTIVE' }], error: null },
      agency_parent_relationships: { data: [{ parent_agency_id: 'ag1' }], error: null },
    }));
    expect(r.ok).toBe(true);
    expect(r.role).toBe('sub_agency');
    expect(r.accessibleCompanyIds).toEqual(['co2']);
  });

  it('Customer/Tenant: scoped to own company only', async () => {
    const r = await readWalletScope(deps({
      claimRole: 'customer_tenant',
      rpc: { visible_agency_ids: { data: ['ag3'], error: null } },
      profiles: { profiles: { data: [{ user_id: SUB, role: 'customer_tenant', agency_id: 'ag3', is_active: true }], error: null } }.profiles,
      agencies: { data: [], error: null },
      customer_tenant_agencies: { data: [{ agency_id: 'ag3', company_id: 'co3' }], error: null },
      companies: { data: [{ id: 'co3', name: 'C3', status: 'ACTIVE' }], error: null },
      agency_parent_relationships: { data: [], error: null },
    }));
    expect(r.ok).toBe(true);
    expect(r.role).toBe('customer_tenant');
    expect(r.accessibleCompanyIds).toEqual(['co3']);
  });

  it('cross-company denial: unauthorized company not in accessible list', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: ['ag1'], error: null } },
      profiles: AGENCY_PROFILE.profiles,
      agencies: { data: [{ id: 'ag1', company_id: 'co1' }], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [{ id: 'co1', name: 'C1', status: 'ACTIVE' }], error: null },
      agency_parent_relationships: { data: [], error: null },
    }));
    expect(r.accessibleCompanyIds).not.toContain('co-evil');
  });

  it('unauthorized tenant denial: cta outside visible agencies excluded (RLS returns only visible)', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: ['ag1'], error: null } },
      profiles: AGENCY_PROFILE.profiles,
      agencies: { data: [{ id: 'ag1', company_id: 'co1' }], error: null },
      customer_tenant_agencies: { data: [], error: null }, // unauthorized cta not returned by RLS
      companies: { data: [{ id: 'co1', name: 'C1', status: 'ACTIVE' }], error: null },
      agency_parent_relationships: { data: [], error: null },
    }));
    expect(r.accessibleCompanyIds).toEqual(['co1']);
  });

  it('missing agency relationship: inactive profile rejected', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: ['ag1'], error: null } },
      profiles: { data: [{ user_id: SUB, role: 'agency', agency_id: 'ag1', is_active: false }], error: null },
      agencies: { data: [], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [], error: null },
      agency_parent_relationships: { data: [], error: null },
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('INACTIVE');
  });

  it('invalid token rejected', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: ['ag1'], error: null } },
      profiles: AGENCY_PROFILE.profiles,
      agencies: { data: [], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [], error: null },
      agency_parent_relationships: { data: [], error: null },
    }, null, { decodeToken: () => ({ payload: {} }) }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('INVALID_TOKEN');
  });

  it('Supabase timeout fails closed', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: () => new Promise(() => {}) },
      profiles: AGENCY_PROFILE.profiles,
      agencies: { data: [], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [], error: null },
      agency_parent_relationships: { data: [], error: null },
    }, null, { timeoutMs: 40 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('Supabase query error fails closed', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: null, error: { message: 'boom' } } },
      profiles: AGENCY_PROFILE.profiles,
      agencies: { data: [], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [], error: null },
      agency_parent_relationships: { data: [], error: null },
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('DB_ERROR');
  });

  it('never falls back to local data when Supabase is unavailable', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: ['ag1'], error: null } },
      profiles: AGENCY_PROFILE.profiles,
      agencies: { data: [], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [], error: null },
      agency_parent_relationships: { data: [], error: null },
    }, null, { getUserAccessToken: async () => { throw new Error('offline'); } }));
    expect(r.ok).toBe(false);
  });

  it('Mother Company fails closed when provider binding/RPC unavailable', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: [], error: null } },
      profiles: { data: [], error: null },
      agencies: { data: [], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [], error: null },
      agency_parent_relationships: { data: [], error: null },
    }, null, { claimRole: 'platform' }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('PLATFORM_UNAVAILABLE');
  });

  it('resolves account info for an agency company', async () => {
    const r = await readWalletScope(deps({
      rpc: { visible_agency_ids: { data: ['ag1'], error: null } },
      profiles: AGENCY_PROFILE.profiles,
      agencies: { data: [{ id: 'ag1', company_id: 'co1' }], error: null },
      customer_tenant_agencies: { data: [], error: null },
      companies: { data: [{ id: 'co1', name: 'C1', status: 'ACTIVE' }], error: null },
      agency_parent_relationships: { data: [], error: null },
    }));
    expect(r.ok).toBe(true);
    const info = r.accountInfoMap.get('co1');
    expect(info).toMatchObject({ id: 'co1', type: 'agency', agencyId: 'ag1' });
  });
});