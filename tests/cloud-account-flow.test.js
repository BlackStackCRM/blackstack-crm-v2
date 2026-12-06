import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.JWT_SECRET = 'test-secret-0123456789-0123456789-0123456789';
process.env.NODE_ENV = 'test';

const supabaseState = vi.hoisted(() => ({
  profileUpdate: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
  signIn: vi.fn(async () => ({ data: { session: { access_token: 'tok' }, user: { id: 'u' } }, error: null })),
  updateUser: vi.fn(async () => ({ error: null })),
}));

vi.mock('../server/config/supabase', () => ({
  isConfigured: () => true,
  getSupabaseUrl: () => 'https://example.supabase.co',
  getAnonKey: () => 'anon-key',
  getServiceRoleKey: () => null,
  supabaseCreateClient: vi.fn(() => ({ from: vi.fn(() => ({ update: supabaseState.profileUpdate })) })),
  getSupabaseClient: vi.fn(() => ({ auth: { signInWithPassword: supabaseState.signIn, updateUser: supabaseState.updateUser } })),
}));
vi.mock('../server/auth/userTokenProvider', () => ({ getUserAccessToken: vi.fn(async () => 'tok') }));

import { resolveIdentity } from '../server/utils/identity';
import { AuditRepository } from '../server/repositories/audit.repository';
import { AuthService } from '../server/services/auth.service';
import { AccountProvisioningService } from '../server/services/accountProvisioning.service';

function fakeConn() {
  const captured = {};
  return {
    captured,
    get: (sql, params) => {
      if (sql.includes('supabase_user_id = ?')) return null; // cloud uid not linked locally
      if (sql.includes('SELECT supabase_user_id FROM users')) return { supabase_user_id: null };
      return null;
    },
    run: (sql, vals) => { captured.sql = sql; captured.vals = vals; },
    prepare: () => ({ run: () => ({}) }),
  };
}

describe('identity resolution', () => {
  it('maps a Supabase UUID to supabase_user_id with NULL local user_id', () => {
    const r = resolveIdentity(fakeConn(), '21e8db5d-ba09-4a63-a108-56199a51ba69');
    expect(r).toEqual({ userId: null, supabaseUserId: '21e8db5d-ba09-4a63-a108-56199a51ba69' });
  });
  it('maps a legacy local id to user_id', () => {
    const r = resolveIdentity(fakeConn(), 'usr_local');
    expect(r).toEqual({ userId: 'usr_local', supabaseUserId: null });
  });
});

describe('audit log for cloud identities', () => {
  it('stores NULL user_id and the Supabase UUID without a local anchor', () => {
    const conn = fakeConn();
    new AuditRepository(conn).log({ company_id: 'default', user_id: '21e8db5d-ba09-4a63-a108-56199a51ba69', action: 'X' });
    expect(conn.captured.vals[2]).toBeNull();
    expect(conn.captured.vals[3]).toBe('21e8db5d-ba09-4a63-a108-56199a51ba69');
  });
});

describe('anchor-less profile update and password change', () => {
  const cloudUser = { userId: '21e8db5d-ba09-4a63-a108-56199a51ba69', supabaseUserId: '21e8db5d-ba09-4a63-a108-56199a51ba69', email: 'a@b.local', companyId: 'default' };

  it('updateProfileCloud updates the cloud profile and never touches a local row', async () => {
    const svc = new AuthService(fakeConn());
    const res = await svc.updateProfileCloud(cloudUser, { username: 'newname' }, {
      getUserAccessToken: async () => 'tok',
      config: { getSupabaseUrl: () => '', getAnonKey: () => 'anon', supabaseCreateClient: () => ({ from: () => ({ update: supabaseState.profileUpdate }) }) },
    });
    expect(res.cloudSynced).toBe(true);
    expect(supabaseState.profileUpdate).toHaveBeenCalled();
  });

  it('changePasswordCloud verifies + updates in Supabase Auth', async () => {
    const svc = new AuthService(fakeConn());
    const res = await svc.changePasswordCloud(cloudUser, 'oldpass123', 'newpass123', {
      config: { isConfigured: () => true, getSupabaseClient: () => ({ auth: { signInWithPassword: supabaseState.signIn, updateUser: supabaseState.updateUser } }) },
    });
    expect(res.cloudSynced).toBe(true);
    expect(supabaseState.signIn).toHaveBeenCalled();
    expect(supabaseState.updateUser).toHaveBeenCalled();
  });
});

describe('trusted provisioning client', () => {
  beforeEach(() => { process.env.SUPABASE_PROVISION_URL = 'https://fn.example/provision'; });

  it('creates a distribution agency via the Edge Function', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ user: { id: 'sub', email: 'x@y.z' }, account: { role: 'agency' } }) }));
    const svc = new AccountProvisioningService({ getToken: async () => 'tok' });
    const out = await svc.createAgency('apptoken', { email: 'x@y.z', password: 'password123' });
    expect(out.account.role).toBe('agency');
    expect(global.fetch).toHaveBeenCalled();
  });

  it('surfaces Edge Function authorization failures', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({ error: { code: 'HIERARCHY_FORBIDDEN', message: 'nope' } }) }));
    const svc = new AccountProvisioningService({ getToken: async () => 'tok' });
    await expect(svc.createCustomer('apptoken', {})).rejects.toThrow('nope');
  });
});