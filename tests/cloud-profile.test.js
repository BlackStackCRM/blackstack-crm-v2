/**
 * PHASE 1L — Supabase-backed profile read (fail-closed, identity-isolated).
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const { readCloudProfile } = require_('../server/auth/cloudProfile');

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
    decodeToken: () => ({ payload: { sub: SUB, email: 'e@x.local' } }),
    log: { warn() {} },
    ...over,
  };
}

const ACTIVE_AGENCY = {
  profiles: { data: [{ user_id: SUB, username: 'u', role: 'agency', agency_id: 'ag1', parent_user_id: null, must_change_password: false, is_active: true }], error: null },
  rpc: { data: null, error: null },
  agencies: { data: [{ company_id: 'co1', status: 'ACTIVE' }], error: null },
};

describe('readCloudProfile', () => {
  it('returns an active agency profile with company + agency', async () => {
    const r = await readCloudProfile(deps(ACTIVE_AGENCY));
    expect(r.ok).toBe(true);
    expect(r.profile).toMatchObject({ userId: SUB, role: 'agency', agencyId: 'ag1', companyId: 'co1', email: 'e@x.local' });
  });

  it('rejects an inactive profile', async () => {
    const r = await readCloudProfile(deps({ ...ACTIVE_AGENCY, profiles: { data: [{ user_id: SUB, role: 'agency', agency_id: 'ag1', is_active: false }], error: null } }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('INACTIVE');
  });

  it('rejects a missing profile', async () => {
    const r = await readCloudProfile(deps({ ...ACTIVE_AGENCY, profiles: { data: [], error: null } }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('NO_PROFILE');
  });

  it('rejects an invalid token (no subject)', async () => {
    const r = await readCloudProfile(deps(ACTIVE_AGENCY, null, { decodeToken: () => ({ payload: {} }) }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('INVALID_TOKEN');
  });

  it('rejects when no access token is available', async () => {
    const r = await readCloudProfile(deps(ACTIVE_AGENCY, null, { getUserAccessToken: async () => null }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('NO_TOKEN');
  });

  it('fails closed when Supabase is unavailable (token throws)', async () => {
    const r = await readCloudProfile(deps(ACTIVE_AGENCY, null, { getUserAccessToken: async () => { throw new Error('offline'); } }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('fails closed on token timeout', async () => {
    const r = await readCloudProfile(deps(ACTIVE_AGENCY, null, { getUserAccessToken: () => new Promise(() => {}), timeoutMs: 40 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('UNAVAILABLE');
  });

  it('rejects on a profile query error', async () => {
    const r = await readCloudProfile(deps({ ...ACTIVE_AGENCY, profiles: { data: null, error: { message: 'boom' } } }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('DB_ERROR');
  });

  it('scopes the profile query to the authenticated identity', async () => {
    const capture = {};
    await readCloudProfile(deps(ACTIVE_AGENCY, capture));
    expect(capture.profiles.col).toBe('user_id');
    expect(capture.profiles.val).toBe(SUB);
  });

  it('detects platform via the MC provider RPC and nulls agency scope', async () => {
    const r = await readCloudProfile(deps({ ...ACTIVE_AGENCY, rpc: { data: 'prov-co', error: null } }));
    expect(r.ok).toBe(true);
    expect(r.profile.role).toBe('platform');
    expect(r.profile.agencyId).toBeNull();
    expect(r.profile.companyId).toBe('prov-co');
  });

  it('resolves a customer tenant company via customer_tenant_agencies', async () => {
    const r = await readCloudProfile(deps({
      profiles: { data: [{ user_id: SUB, username: 'c', role: 'customer_tenant', agency_id: 'ag9', parent_user_id: null, must_change_password: false, is_active: true }], error: null },
      rpc: { data: null, error: null },
      agencies: { data: [{ company_id: null, status: 'ACTIVE' }], error: null },
      customer_tenant_agencies: { data: [{ company_id: 'co2' }], error: null },
    }));
    expect(r.ok).toBe(true);
    expect(r.profile.companyId).toBe('co2');
    expect(r.profile.role).toBe('customer_tenant');
  });

  it('rejects login when the linked agency is not ACTIVE', async () => {
    const r = await readCloudProfile(deps({
      profiles: { data: [{ user_id: SUB, username: 'u', role: 'sub_agency', agency_id: 'ag1', parent_user_id: null, must_change_password: false, is_active: true }], error: null },
      rpc: { data: null, error: null },
      agencies: { data: [{ company_id: 'co1', status: 'SUSPENDED' }], error: null },
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('AGENCY_NOT_ACTIVE');
  });

  it('never authorizes from a local fallback when Supabase cannot confirm', async () => {
    const r = await readCloudProfile(deps(ACTIVE_AGENCY, null, { getUserAccessToken: async () => { throw new Error('offline'); } }));
    expect(r.ok).toBe(false);
  });

  it('Mother Company Admin: returns platform profile WITHOUT querying profiles table', async () => {
    const capture = {};
    const r = await readCloudProfile(deps({
      rpc: { data: 'default', error: null },
      profiles: { data: [], error: null }, // empty - should NOT be queried
    }, capture));
    expect(r.ok).toBe(true);
    expect(r.profile).toMatchObject({
      userId: SUB,
      role: 'platform',
      agencyId: null,
      companyId: 'default',
      email: 'e@x.local',
    });
    // profiles table should NOT have been queried for MC Admin
    expect(capture.profiles).toBeUndefined();
  });

  it('Mother Company Admin: uses token username fallback when user_metadata missing', async () => {
    const r = await readCloudProfile(deps({
      rpc: { data: 'default', error: null },
      profiles: { data: [], error: null },
    }, null, {
      decodeToken: () => ({ payload: { sub: SUB, email: 'admin@blackstack.local' } }),
    }));
    expect(r.ok).toBe(true);
    expect(r.profile.username).toBe('admin'); // email prefix fallback
  });
});