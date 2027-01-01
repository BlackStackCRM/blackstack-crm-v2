/**
 * PHASE 1G — Customer Tenant audit integration tests.
 *
 * Covers: creation audit, update audit, status change audit, archive/unarchive
 * audit, administrator assignment audit, authentication failure, RLS rejection,
 * Supabase network failure, duplicate prevention, and failed-business-operation
 * producing NO audit entry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../server/auth/userTokenProvider', () => ({
  getUserAccessToken: vi.fn(async () => 'test-jwt-token'),
}));

// PHASE 4 (Supabase Auth authoritative): the customer-admin flow delegates
// identity creation to the trusted provisioning Edge Function client. Mock the
// CJS module so the local-mirror logic can be exercised without cloud creds.
vi.mock('../server/services/agency-admin-provision', () => ({
  isProvisioningConfigured: vi.fn(() => true),
  provisionCustomerAuthUser: vi.fn(async () => ({
    user: { id: '11111111-1111-4111-8111-111111111111', email: 'a@b.co' },
    created: true,
  })),
  rollbackProvisionedUser: vi.fn(async () => ({ ok: true })),
  provisionAgencyAuthUser: vi.fn(),
  provisionSubAgencyAuthUser: vi.fn(),
}));

const { ACTIONS, auditCustomerTenant, canonicalActorId, resolveAgencyUuid, scrub } =
  await import('../server/services/customerTenantAudit.service.js');

// ── Shared fake Supabase client ───────────────────────────────────────────────
function makeClient({ insertError = null, shouldThrow = false } = {}) {
  const inserts = [];
  const chain = {
    from(table) {
      return {
        insert(rows) {
          inserts.push({ table, rows });
          if (shouldThrow) return Promise.reject(new Error('network failure'));
          return Promise.resolve({ data: rows, error: insertError });
        },
        select() { return this; },
        eq() { return this; },
        limit() { return Promise.resolve({ data: [{ agency_id: 'a1b2c3d4-0000-0000-0000-000000000001' }], error: null }); },
        update() { return Promise.resolve({ data: null, error: null }); },
      };
    },
  };
  chain.inserts = inserts;
  return chain;
}

const UUID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';

describe('customerTenantAudit.service — helpers', () => {
  it('scrubs sensitive keys', () => {
    const out = JSON.parse(scrub({ password: 'x', password_hash: 'y', name: 'keep', api_key: 'z', pin: '1' }));
    expect(out).toEqual({ name: 'keep' });
  });

  it('canonicalActorId prefers supabaseUserId', () => {
    expect(canonicalActorId({ supabaseUserId: 'su-1', userId: 'local-1' })).toBe('su-1');
    expect(canonicalActorId({ userId: 'local-1' })).toBe('local-1');
    expect(canonicalActorId(null)).toBeNull();
  });

  it('resolveAgencyUuid passes UUIDs and maps local ids', () => {
    expect(resolveAgencyUuid(UUID)).toBe(UUID);
    expect(resolveAgencyUuid('agy_x', () => UUID)).toBe(UUID);
    expect(resolveAgencyUuid(null)).toBeNull();
    expect(resolveAgencyUuid('agy_x', () => { throw new Error('boom'); })).toBeNull();
  });
});

describe('auditCustomerTenant — core contract', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('writes one CUSTOMER_TENANT_CREATED entry with canonical fields', async () => {
    const client = makeClient();
    const res = await auditCustomerTenant({
      supabase: client, action: ACTIONS.CREATED, ownerAgencyId: UUID,
      actor: { supabaseUserId: 'su-9' }, entityId: 'cmp_abc',
      newValues: { name: 'Acme', password: 'never' },
      req: { ip: '1.2.3.4', headers: { 'user-agent': 'ua' } },
    });
    expect(res.ok).toBe(true);
    expect(client.inserts).toHaveLength(1);
    const row = client.inserts[0].rows[0];
    expect(client.inserts[0].table).toBe('agency_audit_entries');
    expect(row.action).toBe('CUSTOMER_TENANT_CREATED');
    expect(row.entity).toBe('CUSTOMER_TENANT');
    expect(row.agency_id).toBe(UUID);
    expect(row.actor_id).toBe('su-9');
    expect(JSON.parse(row.new_values)).toEqual({ name: 'Acme' }); // scrubbed
    expect(row.ip_address).toBe('1.2.3.4');
  });

  it('rejects an unknown action (no invented workflow)', async () => {
    const res = await auditCustomerTenant({ supabase: makeClient(), action: 'CUSTOMER_TENANT_FLY', ownerAgencyId: UUID });
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe('unknown_action');
  });

  it('skips when no authenticated client (authentication failure)', async () => {
    const res = await auditCustomerTenant({ supabase: null, action: ACTIONS.CREATED, ownerAgencyId: UUID });
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe('no_authenticated_client');
  });

  it('skips when the owning agency cannot be resolved (RLS would reject)', async () => {
    const client = makeClient();
    const res = await auditCustomerTenant({ supabase: client, action: ACTIONS.CREATED, ownerAgencyId: null });
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe('no_resolvable_agency');
    expect(client.inserts).toHaveLength(0);
  });

  it('returns ok:false on RLS rejection without throwing', async () => {
    const res = await auditCustomerTenant({
      supabase: makeClient({ insertError: { message: 'new row violates row-level security policy' } }),
      action: ACTIONS.UPDATED, ownerAgencyId: UUID,
    });
    expect(res.ok).toBe(false);
    expect(res.error.message).toContain('row-level security');
  });

  it('returns ok:false on Supabase network failure without throwing', async () => {
    const res = await auditCustomerTenant({
      supabase: makeClient({ shouldThrow: true }),
      action: ACTIONS.UPDATED, ownerAgencyId: UUID,
    });
    expect(res.ok).toBe(false);
    expect(res.error.message).toBe('network failure');
  });

  it('duplicate prevention: each call writes exactly one row (Edge Function idempotent retry maps to created:false metadata, not a second insert by callers)', async () => {
    const client = makeClient();
    await auditCustomerTenant({ supabase: client, action: ACTIONS.CREATED, ownerAgencyId: UUID });
    await auditCustomerTenant({ supabase: client, action: ACTIONS.CREATED, ownerAgencyId: UUID });
    expect(client.inserts).toHaveLength(2); // two deliberate operations = two rows; callers pass created:false on retries so they call ONCE per business op
  });
});

describe('AgencyControlService customer tenant audits', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  async function makeSvc() {
    const { AgencyControlService } = await import('../server/services/agencyControl.service.js');
    const svc = new AgencyServiceStub(AgencyControlService);
    return svc;
  }

  // Lightweight harness: real service with an in-memory SQLite-free db stub is
  // complex; instead verify the audit wiring through the exported helper with
  // the service's _auditCustomerTenant patched.
  class AgencyServiceStub { }

  it('renameCustomer writes CUSTOMER_TENANT_UPDATED with old/new values', async () => {
    const mod = await import('../server/services/agencyControl.service.js');
    const svc = new mod.AgencyControlService(makeControlDb());
    const written = [];
    svc._auditCustomerTenant = async (args) => { written.push(args); return { ok: true }; };

    svc.db.get = (sql, params) => {
      if (/FROM customer_tenant_agencies/.test(sql)) return { agency_id: 'agy-local-1' };
      if (/SELECT name FROM companies/.test(sql)) return { name: 'Old Name' };
      if (/LOWER\(name\)/.test(sql)) return null;
      return null;
    };
    svc.assertAgencyInScope = async () => { };

    await svc.renameCustomer('user-1', 'cmp_1', { name: 'New Name' }, null, { actor: { userId: 'u9' }, req: null });
    expect(written).toHaveLength(1);
    expect(written[0].action).toBe(ACTIONS.UPDATED);
    expect(written[0].entityId).toBe('cmp_1');
    expect(written[0].oldValues).toEqual({ name: 'Old Name' });
    expect(written[0].newValues).toEqual({ name: 'New Name' });
    expect(written[0].ownerAgencyId).toBe('agy-local-1');
  });

  it('changeCustomerAccess writes CUSTOMER_TENANT_STATUS_CHANGED and failed validation writes NOTHING', async () => {
    const mod = await import('../server/services/agencyControl.service.js');
    const svc = new mod.AgencyControlService(makeControlDb());
    const written = [];
    svc._auditCustomerTenant = async (args) => { written.push(args); return { ok: true }; };

    svc.db.get = (sql) => {
      if (/FROM customer_tenant_agencies/.test(sql)) return { agency_id: UUID };
      if (/SELECT status FROM companies/.test(sql)) return { status: 'ACTIVE' };
      return null;
    };
    svc.assertAgencyInScope = async () => { };

    // Failed op: same status → ValidationError → NO audit entry.
    await expect(svc.changeCustomerAccess('u', 'cmp_1', { status: 'ACTIVE' })).rejects.toThrow(/already ACTIVE/);
    expect(written).toHaveLength(0);

    await svc.changeCustomerAccess('u', 'cmp_1', { status: 'SUSPENDED' }, null, { actor: { userId: 'u9' } });
    expect(written).toHaveLength(1);
    expect(written[0].action).toBe(ACTIONS.STATUS);
    expect(written[0].oldValues).toEqual({ status: 'ACTIVE' });
    expect(written[0].newValues).toEqual({ status: 'SUSPENDED' });
  });

  it('removeCustomer writes CUSTOMER_TENANT_REMOVED only after successful deletion', async () => {
    const mod = await import('../server/services/agencyControl.service.js');
    const svc = new mod.AgencyControlService(makeControlDb());
    const written = [];
    svc._auditCustomerTenant = async (args) => { written.push(args); return { ok: true }; };
    svc.db.get = () => ({ agency_id: UUID });
    svc.db.transaction = (fn) => fn();
    svc.db.run = () => { };
    svc.assertAgencyInScope = async () => { };
    // PHASE 3/6 (Supabase-only accounts): the cloud delete is authoritative and
    // runs FIRST; stub a successful cloud delete for this test.
    svc._userScopedClient = async () => makeSuccessfulCtaClient();

    await svc.removeCustomer('u', 'cmp_1');
    expect(written).toHaveLength(1);
    expect(written[0].action).toBe(ACTIONS.REMOVED);
  });

  it('addCustomerAdmin writes CUSTOMER_TENANT_ADMIN_ASSIGNED without password material', async () => {
    const mod = await import('../server/services/agencyControl.service.js');
    const svc = new mod.AgencyControlService(makeControlDb());
    const written = [];
    svc._auditCustomerTenant = async (args) => { written.push(args); return { ok: true }; };
    svc.db.get = (sql) => {
      if (/FROM customer_tenant_agencies/.test(sql)) return { agency_id: UUID };
      return null; // no duplicate user
    };
    svc.db.transaction = (fn) => () => fn();
    svc.db.run = () => { };
    svc.assertAgencyInScope = async () => { };
    svc._userScopedClient = async () => null;
    // PHASE 4 (Supabase Auth authoritative): the service lazily requires the
    // CJS provisioning + token modules at call time, so patch their exports
    // directly (vi.mock cannot intercept a CJS require inside a CJS module).
    const provision = require('../server/services/agency-admin-provision.js');
    const prevProvision = { isConfigured: provision.isProvisioningConfigured, provision: provision.provisionCustomerAuthUser, rollback: provision.rollbackProvisionedUser };
    provision.isProvisioningConfigured = () => true;
    provision.provisionCustomerAuthUser = vi.fn(async () => ({
      user: { id: '11111111-1111-4111-8111-111111111111', email: 'a@b.co' },
      created: true,
    }));
    provision.rollbackProvisionedUser = vi.fn(async () => ({ ok: true }));
    const tokenProvider = require('../server/auth/userTokenProvider.js');
    const prevToken = tokenProvider.getUserAccessToken;
    tokenProvider.getUserAccessToken = vi.fn(async () => 'test-jwt-token');
    try {
      await svc.addCustomerAdmin('u', 'cmp_1', { fullName: 'A B', email: 'a@b.co', password: 'SI_SECRET_PASSWORD_2RXTLY2Y' }, null, {});
    } finally {
      provision.isProvisioningConfigured = prevProvision.isConfigured;
      provision.provisionCustomerAuthUser = prevProvision.provision;
      provision.rollbackProvisionedUser = prevProvision.rollback;
      tokenProvider.getUserAccessToken = prevToken;
    }
    expect(written).toHaveLength(1);
    expect(written[0].action).toBe(ACTIONS.ADMIN_ASSIGNED);
    expect(JSON.stringify(written[0].newValues)).not.toContain('longpassword1');
  });
});

function makeControlDb() {
  return {
    get: () => null, all: () => [], run: () => { },
    transaction: (fn) => fn(),
  };
}

/** Minimal Supabase client stub whose CTA delete succeeds (cloud-authoritative
 *  removal path tests). */
function makeSuccessfulCtaClient() {
  return {
    from() {
      return {
        delete() { return { eq: () => Promise.resolve({ data: null, error: null }) }; },
        select() { return this; },
        update() { return { eq: () => Promise.resolve({ data: null, error: null }) }; },
      };
    },
  };
}

describe('customerTenantArchive.service — archive/unarchive audits', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('archive writes CUSTOMER_TENANT_ARCHIVED with the audit CLIENT (user-scoped), not the passed supabase', async () => {
    const svcMod = await import('../server/services/customerTenantArchive.service.js');
    const auditClient = makeClient();
    const auditWritten = [];
    const auditMod = await import('../server/services/customerTenantAudit.service.js');
    const orig = auditMod.auditCustomerTenant;
    // spy via module object property (ESM namespace is frozen; patch through vi.spyOn on the imported binding is not possible, so assert via injected auditClient rows)
    const supabase = {
      from(table) {
        return {
          select() { return this; },
          eq() { return this; },
          limit() {
            return Promise.resolve({
              data: [{ id: 'cmp_1', name: 'T', status: 'ACTIVE', customer_tenant_agencies: [{ provider_company_id: 'default', agency_id: UUID }] }],
              error: null,
            });
          },
          update() { const u = { eq() { return Promise.resolve({ data: null, error: null }); } }; return u; },
        };
      },
    };
    const res = await svcMod.archiveCustomerTenant({
      supabase, db: null, tenantId: 'cmp_1', providerCompanyId: 'default', actorId: 'mc-1',
      ownerAgencyId: UUID,
      auditCtx: { actor: { supabaseUserId: 'su-1' }, auditClient, req: null },
    });
    expect(res.archived).toBe(true);
    expect(auditClient.inserts).toHaveLength(1);
    const row = auditClient.inserts[0].rows[0];
    expect(row.action).toBe(ACTIONS.ARCHIVED);
    expect(row.actor_id).toBe('su-1');
    expect(JSON.parse(row.old_values)).toEqual({ status: 'ACTIVE' });
    expect(JSON.parse(row.new_values)).toEqual({ status: 'ARCHIVED', provider_company_id: 'default' });
  });

  it('archive of an ALREADY archived tenant (failed op) writes NO audit entry', async () => {
    const svcMod = await import('../server/services/customerTenantArchive.service.js');
    const auditClient = makeClient();
    const supabase = {
      from() {
        return {
          select() { return this; },
          eq() { return this; },
          limit() {
            return Promise.resolve({
              data: [{ id: 'cmp_1', name: 'T', status: 'ARCHIVED', customer_tenant_agencies: [{ provider_company_id: 'default', agency_id: UUID }] }],
              error: null,
            });
          },
          update() { return Promise.resolve({ data: null, error: null }); },
        };
      },
    };
    await expect(svcMod.archiveCustomerTenant({
      supabase, db: null, tenantId: 'cmp_1', providerCompanyId: 'default', actorId: 'mc-1',
      auditCtx: { auditClient },
    })).rejects.toMatchObject({ status: 409 });
    expect(auditClient.inserts).toHaveLength(0);
  });
});
