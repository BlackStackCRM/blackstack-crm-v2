import { describe, it, expect, vi, beforeEach } from 'vitest';

// Offline unit tests for the Supabase-first identity flow. No network, no DB.
process.env.JWT_SECRET = 'test-secret-0123456789-0123456789-0123456789';
process.env.NODE_ENV = 'test';

vi.mock('../server/auth/userTokenProvider', () => ({
  getUserAccessToken: vi.fn(async () => null),
}));
vi.mock('../server/config/supabase', () => ({
  getSupabaseUrl: () => 'https://example.supabase.co',
  getAnonKey: () => 'anon-key',
  supabaseCreateClient: vi.fn(() => ({
    rpc: vi.fn(async () => ({ error: { message: 'not deployed' }, data: null })),
  })),
}));
vi.mock('../server/utils/db', () => ({ getConn: () => ({}) }));
vi.mock('../server/services/rbac.service', () => ({ resolveCallerCloud: vi.fn() }));

import { SessionManager } from '../server/auth/session';
import {
  refreshSessionAuthorization,
  refreshMotherCompanyPermissions,
} from '../server/middleware/auth';
import { ALL_MOTHER_COMPANY_PERMISSIONS } from '../server/middleware/motherCompany';

describe('Supabase-first session identity', () => {
  it('createSession carries the Supabase UUID as userId and supabaseUserId', () => {
    const s = SessionManager.createSession(
      { id: '21e8db5d-ba09-4a63-a108-56199a51ba69', email: 'admin@blackstack.local', full_name: 'Admin', role: 'platform' },
      {
        companyId: 'default',
        hierarchyRole: 'platform',
        agencyId: null,
        supabaseUserId: '21e8db5d-ba09-4a63-a108-56199a51ba69',
        permissions: ['*'],
      },
    );
    expect(s.userId).toBe('21e8db5d-ba09-4a63-a108-56199a51ba69');
    expect(s.supabaseUserId).toBe('21e8db5d-ba09-4a63-a108-56199a51ba69');
    const verified = SessionManager.verifyToken(s.token);
    expect(verified.supabaseUserId).toBe('21e8db5d-ba09-4a63-a108-56199a51ba69');
  });

  it('MC permission refresh falls back to the deterministic platform set when the RPC is unavailable', async () => {
    const session = { hierarchyRole: 'platform', permissions: ['*'] };
    await refreshMotherCompanyPermissions(session);
    for (const code of ALL_MOTHER_COMPANY_PERMISSIONS) {
      expect(session.permissions).toContain(code);
    }
  });

  it('platform authorization refresh yields named mother_company.* grants (requirePlatform satisfiable)', async () => {
    const session = { hierarchyRole: 'platform', permissions: [] };
    await refreshSessionAuthorization(session, {});
    expect(session.permissions).toContain('mother_company.view');
    expect(session.permissions).toContain('mother_company.subscriptions.manage');
  });

  it('non-platform sessions never receive mother_company.* grants', async () => {
    const session = { hierarchyRole: 'agency', permissions: [] };
    await refreshSessionAuthorization(session, {});
    expect(session.permissions.some((p) => p.startsWith('mother_company.'))).toBe(false);
    expect(session.permissions).toContain('agency_control.customers.manage');
  });

  it('a session without hierarchyRole is rejected (fail closed)', async () => {
    await expect(refreshSessionAuthorization({ permissions: [] }, {})).rejects.toThrow();
  });
});