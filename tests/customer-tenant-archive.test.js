import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { archiveCustomerTenant, unarchiveCustomerTenant } from '../server/services/customerTenantArchive.service';

// ── Shared fake Supabase client (plain object; one map shared by builder + setter) ──
const fakeSupabase = vi.hoisted(() => {
  function createClient() {
    const responses = new Map(); // key: "${table}:${op}" -> { data, error }
    const state = { table: null, op: null };
    // Chainable thenable: each builder call returns `chain`; awaiting it resolves
    // with the Supabase-style { data, error } for the current table:op.
    const chain = {
      from(t) { state.table = t; state.op = null; return chain; },
      select() { state.op = 'select'; return chain; },
      eq() { return chain; },
      neq() { return chain; },
      in() { return chain; },
      limit() { return chain; },
      range() { return chain; },
      order() { return chain; },
      or() { return chain; },
      not() { return chain; },
      update() { state.op = 'update'; return chain; },
      insert() { return chain; },
      delete() { return chain; },
      single() { return chain; },
      then(resolve) {
        const key = `${state.table}:${state.op}`;
        const value = responses.get(key);
        resolve({ data: value && value.data !== undefined ? value.data : null, error: (value && value.error) || null });
        return undefined;
      },
    };
    return {
      client: chain,
      responses,
      setResponse(table, op, value) { responses.set(`${table}:${op}`, value); },
      clearResponses() { responses.clear(); },
    };
  }
  return createClient();
});

const TENANT_ID = 'ct-tenant-1';
const PROVIDER = 'default';

function tenantRow(overrides = {}) {
  return {
    id: TENANT_ID,
    name: 'Acme Tenant',
    status: 'ACTIVE',
    customer_tenant_agencies: [{ provider_company_id: PROVIDER, agency_id: 'agency-1' }],
    ...overrides,
  };
}

function makeDb() {
  const calls = [];
  return {
    calls,
    run(sql, params) { calls.push({ sql, params }); return { changes: 1 }; },
  };
}

describe('Customer Tenant archive / unarchive (Mother Company Control)', () => {
  let supabase;
  let db;

  beforeEach(() => {
    fakeSupabase.clearResponses();
    supabase = fakeSupabase.client;
    db = makeDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setLookup(row) {
    fakeSupabase.setResponse('companies', 'select', { data: row ? [row] : [], error: null });
  }
  function setUpdateResult(row) {
    fakeSupabase.setResponse('companies', 'update', { data: row ? [row] : [], error: null });
  }
  function setDbError() {
    fakeSupabase.setResponse('companies', 'update', { data: null, error: new Error('Supabase write failed') });
  }

  it('archives a customer tenant (200, status set to ARCHIVED)', async () => {
    setLookup(tenantRow());
    setUpdateResult({ ...tenantRow(), status: 'ARCHIVED' });

    const res = await archiveCustomerTenant({
      supabase, db, tenantId: TENANT_ID, providerCompanyId: PROVIDER, actorId: 'mc-admin-1',
    });

    expect(res.archived).toBe(true);
    expect(res.customer_tenant_id).toBe(TENANT_ID);
    expect(res.name).toBe('Acme Tenant');
    expect(typeof res.archived_at).toBe('string');
    expect(res.archived_by).toBe('mc-admin-1');
    // Supabase update targeted the tenant with ARCHIVED
    expect(fakeSupabase.responses.get('companies:update').data[0].status).toBe('ARCHIVED');
    // Local mirror best-effort update issued
    expect(db.calls.length).toBe(1);
    expect(db.calls[0].params[0]).toBe('ARCHIVED');
  });

  it('rejects archive with 404 for an invalid tenant ID', async () => {
    setLookup(null);

    await expect(
      archiveCustomerTenant({ supabase, db, tenantId: 'no-such-tenant', providerCompanyId: PROVIDER, actorId: 'mc-admin-1' }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('rejects archive with 409 when already archived', async () => {
    setLookup(tenantRow({ status: 'ARCHIVED' }));

    await expect(
      archiveCustomerTenant({ supabase, db, tenantId: TENANT_ID, providerCompanyId: PROVIDER, actorId: 'mc-admin-1' }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('returns 502 when Supabase archive fails', async () => {
    setLookup(tenantRow());
    setDbError();

    await expect(
      archiveCustomerTenant({ supabase, db, tenantId: TENANT_ID, providerCompanyId: PROVIDER, actorId: 'mc-admin-1' }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('unarchives a customer tenant (200, status restored to ACTIVE)', async () => {
    setLookup(tenantRow({ status: 'ARCHIVED' }));
    setUpdateResult({ ...tenantRow(), status: 'ACTIVE' });

    const res = await unarchiveCustomerTenant({
      supabase, db, tenantId: TENANT_ID, providerCompanyId: PROVIDER, actorId: 'mc-admin-1',
    });

    expect(res.archived).toBe(false);
    expect(res.customer_tenant_id).toBe(TENANT_ID);
    expect(res.name).toBe('Acme Tenant');
    expect(db.calls.length).toBe(1);
    expect(db.calls[0].params[0]).toBe('ACTIVE');
  });

  it('rejects unarchive with 409 when not archived', async () => {
    setLookup(tenantRow({ status: 'ACTIVE' }));

    await expect(
      unarchiveCustomerTenant({ supabase, db, tenantId: TENANT_ID, providerCompanyId: PROVIDER, actorId: 'mc-admin-1' }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('rejects archive when tenant belongs to a different provider company (403)', async () => {
    setLookup(tenantRow({
      customer_tenant_agencies: [{ provider_company_id: 'other-provider', agency_id: 'agency-1' }],
    }));

    await expect(
      archiveCustomerTenant({ supabase, db, tenantId: TENANT_ID, providerCompanyId: PROVIDER, actorId: 'mc-admin-1' }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects unarchive when tenant belongs to a different provider company (403)', async () => {
    setLookup(tenantRow({
      status: 'ARCHIVED',
      customer_tenant_agencies: [{ provider_company_id: 'other-provider', agency_id: 'agency-1' }],
    }));

    await expect(
      unarchiveCustomerTenant({ supabase, db, tenantId: TENANT_ID, providerCompanyId: PROVIDER, actorId: 'mc-admin-1' }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
