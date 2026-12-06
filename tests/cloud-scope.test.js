/**
 * PHASE 1M — Supabase-backed billing/wallet/storage scope (prepared, fail-closed).
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const { readAccessibleCompanyIds, readAccountInfo } = require_('../server/auth/cloudScope');

const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';

function makeClient(handlers, capture) {
  return () => ({
    from(table) {
      return {
        select(cols) {
          return {
            eq(col, val) {
              if (capture) capture[table] = { cols, col, val };
              return {
                limit() {
                  const h = handlers[table];
                  if (!h) return Promise.resolve({ data: null, error: null });
                  return typeof h === 'function' ? h() : Promise.resolve(h);
                },
              };
            },
          };
        },
      };
    },
    rpc(fn) {
      if (capture) capture.rpc = fn;
      const h = handlers.rpc;
      if (!h) return Promise.resolve({ data: null, error: null });
      return typeof h === 'function' ? h() : Promise.resolve(h);
    },
  });
}

function deps(handlers, capture, over = {}) {
  return {
    getUserAccessToken: async () => 'tok',
    createAuthedClient: makeClient(handlers, capture),
    decodeToken: () => ({ payload: { sub: SUB } }),
    log: { warn() {} },
    ...over,
  };
}

describe('readAccessibleCompanyIds', () => {
  it('returns the RLS-scoped company ids from visible_company_ids()', async () => {
    const capture = {};
    const r = await readAccessibleCompanyIds(deps({ rpc: { data: ['co1', 'co2'], error: null } }, capture));
    expect(r.ok).toBe(true);
    expect(r.ids).toEqual(['co1', 'co2']);
    expect(capture.rpc).toBe('visible_company_ids');
  });

  it('returns an empty list when the caller has no visible companies', async () => {
    const r = await readAccessibleCompanyIds(deps({ rpc: { data: [], error: null } }));
    expect(r.ok).toBe(true);
    expect(r.ids).toEqual([]);
  });

  it('fails closed on an RPC error', async () => {
    const r = await readAccessibleCompanyIds(deps({ rpc: { data: null, error: { message: 'missing function' } } }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('DB_ERROR');
  });

  it('fails closed on timeout', async () => {
    const r = await readAccessibleCompanyIds(deps({ rpc: () => new Promise(() => {}) }, null, { timeoutMs: 40 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('never falls back to local data when Supabase is unavailable', async () => {
    const r = await readAccessibleCompanyIds(deps({ rpc: { data: ['co1'], error: null } }, null, {
      getUserAccessToken: async () => { throw new Error('offline'); },
    }));
    expect(r.ok).toBe(false);
  });
});

describe('readAccountInfo', () => {
  const COMPANY = { companies: { data: [{ id: 'co1', name: 'Co', status: 'ACTIVE' }], error: null } };

  it('resolves an agency-owned company', async () => {
    const r = await readAccountInfo(deps({
      ...COMPANY,
      agencies: { data: [{ id: 'ag1', name: 'Ag', company_id: 'co1' }], error: null },
      agency_parent_relationships: { data: [], error: null },
    }), 'co1');
    expect(r.ok).toBe(true);
    expect(r.account).toMatchObject({ id: 'co1', type: 'agency', agencyId: 'ag1' });
  });

  it('resolves a sub-agency-owned company via a parent relationship', async () => {
    const r = await readAccountInfo(deps({
      ...COMPANY,
      agencies: { data: [{ id: 'ag2', name: 'Sub', company_id: 'co1' }], error: null },
      agency_parent_relationships: { data: [{ parent_agency_id: 'ag1' }], error: null },
    }), 'co1');
    expect(r.account.type).toBe('sub_agency');
    expect(r.account.agencyId).toBe('ag2');
  });

  it('resolves a customer tenant company via customer_tenant_agencies', async () => {
    const r = await readAccountInfo(deps({
      ...COMPANY,
      agencies: { data: [], error: null },
      customer_tenant_agencies: { data: [{ agency_id: 'ag9' }], error: null },
    }), 'co1');
    expect(r.account.type).toBe('customer_tenant');
    expect(r.account.agencyId).toBe('ag9');
  });

  it('rejects a missing company', async () => {
    const r = await readAccountInfo(deps({ ...COMPANY, companies: { data: [], error: null } }), 'nope');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('NO_ACCOUNT');
  });

  it('fails closed on a company query error', async () => {
    const r = await readAccountInfo(deps({ ...COMPANY, companies: { data: null, error: { message: 'boom' } } }), 'co1');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('DB_ERROR');
  });

  it('fails closed on timeout', async () => {
    const r = await readAccountInfo(deps({ ...COMPANY, companies: () => new Promise(() => {}) }, null, { timeoutMs: 40 }), 'co1');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('never falls back to local data when Supabase is unavailable', async () => {
    const r = await readAccountInfo(deps(COMPANY, null, { getUserAccessToken: async () => { throw new Error('offline'); } }), 'co1');
    expect(r.ok).toBe(false);
  });
});