import { describe, it, expect, beforeEach, vi } from 'vitest';

import { AgencyControlService } from '../server/services/agencyControl.service';

// ── Helpers ─────────────────────────────────────────────────────────────────

const UUID_DIGIFIX = '72dae329-ff8d-420b-8f0e-060fb62e7b93';
const UUID_OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UUID_DA = '11111111-2222-4333-8444-555555555555';

function makeSupabaseClient(ctaRows, agencyRows, companyRows) {
  const companyById = {};
  (companyRows || []).forEach((c) => { companyById[c.id] = c; });
  const enrichedCta = (ctaRows || []).map((r) => ({
    ...r,
    companies: companyById[r.company_id] || null,
  }));
  return {
    from: vi.fn((table) => {
      let rows = [];
      if (table === 'customer_tenant_agencies') rows = enrichedCta;
      if (table === 'agencies') rows = agencyRows || [];
      if (table === 'companies') rows = companyRows || [];
      return {
        select: vi.fn(() => ({
          in: vi.fn((col, vals) => {
            const filtered = vals ? rows.filter((r) => vals.includes(r[col])) : rows;
            return { data: filtered, error: null };
          }),
          eq: vi.fn((col, val) => {
            const filtered = val !== undefined ? rows.filter((r) => r[col] === val) : rows;
            return { data: filtered, error: null };
          }),
          single: vi.fn(() => ({ data: rows[0] || null, error: null })),
        })),
        upsert: vi.fn(() => ({ error: null })),
        update: vi.fn(() => ({ error: null })),
      };
    }),
  };
}

function makeDb() {
  return {
    all() { return []; },
    get() { return null; },
  };
}

function scopedClient(ctaRows, agencyRows, companyRows) {
  return makeSupabaseClient(ctaRows, agencyRows, companyRows);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('AgencyControlService._cloudCustomers() regression', () => {
  let svc;

  beforeEach(() => {
    vi.resetAllMocks();
    svc = new AgencyControlService(makeDb());
  });

  // ── Test 1: User-scoped client path (refresh token available) ─────────
  it('Digi Fix can see Grand Computers via user-scoped client', async () => {
    svc._userScopedClient = async () => scopedClient(
      [{ company_id: 'cmp-grand', agency_id: UUID_DIGIFIX, provider_company_id: 'default', assigned_by: 'user-1' }],
      [{ id: UUID_DIGIFIX, name: 'Digi Fix' }],
      [{ id: 'cmp-grand', name: 'Grand Computers', status: 'ACTIVE' }],
    );
    svc.scopedAgencyIds = async () => [UUID_DIGIFIX];

    const result = await svc._cloudCustomers([UUID_DIGIFIX]);
    expect(result.length).toBe(1);
    expect(result[0].name).toBe('Grand Computers');
    expect(result[0].agencyId).toBe(UUID_DIGIFIX);
  });

  // ── Test 2: Missing refresh token — no fallback client → null (listCustomers converts to []) ─
  it('missing refresh token and no server-side client returns null', async () => {
    svc._userScopedClient = async () => null;

    const result = await svc._cloudCustomers([UUID_DIGIFIX]);
    expect(result).toBeNull();
  });

  // ── Test 3: Empty scope returns null (converted to [] by listCustomers) ──
  it('empty scope returns null', async () => {
    const result = await svc._cloudCustomers([]);
    expect(result).toBeNull();
  });

  // ── Test 4: Scope filtering via user-scoped client ──────────────────────
  it('Digi Fix cannot see another Sub-Agency Customer Tenants', async () => {
    svc._userScopedClient = async () => scopedClient(
      [
        { company_id: 'cmp-grand', agency_id: UUID_DIGIFIX, provider_company_id: 'default', assigned_by: 'user-1' },
        { company_id: 'cmp-other', agency_id: UUID_OTHER, provider_company_id: 'default', assigned_by: 'user-2' },
      ],
      [
        { id: UUID_DIGIFIX, name: 'Digi Fix' },
        { id: UUID_OTHER, name: 'Other Sub-Agency' },
      ],
      [
        { id: 'cmp-grand', name: 'Grand Computers', status: 'ACTIVE' },
        { id: 'cmp-other', name: 'Other Tenant', status: 'ACTIVE' },
      ],
    );
    svc.scopedAgencyIds = async () => [UUID_DIGIFIX];

    const result = await svc._cloudCustomers([UUID_DIGIFIX]);
    const names = result.map((c) => c.name);
    expect(names).toContain('Grand Computers');
    expect(names).not.toContain('Other Tenant');
  });

  // ── Test 5: Local + cloud IDs both in scope — cloud UUID used for query ─
  it('handles mixed local and cloud IDs in scope', async () => {
    svc._userScopedClient = async () => scopedClient(
      [{ company_id: 'cmp-grand', agency_id: UUID_DIGIFIX, provider_company_id: 'default', assigned_by: 'user-1' }],
      [{ id: UUID_DIGIFIX, name: 'Digi Fix' }],
      [{ id: 'cmp-grand', name: 'Grand Computers', status: 'ACTIVE' }],
    );
    svc.scopedAgencyIds = async () => ['sa-digifix', UUID_DIGIFIX];

    const result = await svc._cloudCustomers(['sa-digifix', UUID_DIGIFIX]);
    expect(result.length).toBe(1);
    expect(result[0].name).toBe('Grand Computers');
  });

  // ── Test 6: Distribution Agency sees only its authorized scope ──────────
  it('Distribution Agency sees only its authorized Customer Tenants', async () => {
    svc._userScopedClient = async () => scopedClient(
      [
        { company_id: 'cmp-da', agency_id: UUID_DA, provider_company_id: 'default', assigned_by: 'user-da' },
        { company_id: 'cmp-grand', agency_id: UUID_DIGIFIX, provider_company_id: 'default', assigned_by: 'user-1' },
      ],
      [
        { id: UUID_DA, name: 'Distribution Agency' },
        { id: UUID_DIGIFIX, name: 'Digi Fix' },
      ],
      [
        { id: 'cmp-da', name: 'DA Customer', status: 'ACTIVE' },
        { id: 'cmp-grand', name: 'Grand Computers', status: 'ACTIVE' },
      ],
    );
    svc.scopedAgencyIds = async () => [UUID_DA];

    const result = await svc._cloudCustomers([UUID_DA]);
    const names = result.map((c) => c.name);
    expect(names).toContain('DA Customer');
    expect(names).not.toContain('Grand Computers');
  });

  // ── Test 7: Mother Company sees all agencies in hierarchy ──────────────
  it('Mother Company sees all agencies in hierarchy', async () => {
    svc._userScopedClient = async () => scopedClient(
      [
        { company_id: 'cmp-grand', agency_id: UUID_DIGIFIX, provider_company_id: 'default', assigned_by: 'user-1' },
        { company_id: 'cmp-da', agency_id: UUID_DA, provider_company_id: 'default', assigned_by: 'user-da' },
      ],
      [
        { id: UUID_DIGIFIX, name: 'Digi Fix' },
        { id: UUID_DA, name: 'Distribution Agency' },
      ],
      [
        { id: 'cmp-grand', name: 'Grand Computers', status: 'ACTIVE' },
        { id: 'cmp-da', name: 'DA Customer', status: 'ACTIVE' },
      ],
    );
    svc.scopedAgencyIds = async () => [UUID_DIGIFIX, UUID_DA];

    const result = await svc._cloudCustomers([UUID_DIGIFIX, UUID_DA]);
    const names = result.map((c) => c.name);
    expect(names).toContain('Grand Computers');
    expect(names).toContain('DA Customer');
  });

  // ── Test 8: listCustomers converts null cloud result to empty array ─────
  it('listCustomers converts null cloud result to empty array', async () => {
    svc._userScopedClient = async () => null;
    svc.scopedAgencyIds = async () => [UUID_DIGIFIX];

    const result = await svc.listCustomers('user-1');
    expect(result.customers).toEqual([]);
  });

  // ── Test 9: listCustomers returns cloud customers when local is empty ─
  it('listCustomers returns cloud customers via fallback', async () => {
    svc._userScopedClient = async () => scopedClient(
      [{ company_id: 'cmp-grand', agency_id: UUID_DIGIFIX, provider_company_id: 'default', assigned_by: 'user-1' }],
      [{ id: UUID_DIGIFIX, name: 'Digi Fix' }],
      [{ id: 'cmp-grand', name: 'Grand Computers', status: 'ACTIVE' }],
    );
    svc.scopedAgencyIds = async () => [UUID_DIGIFIX];

    const result = await svc.listCustomers('user-1');
    expect(result.customers.length).toBe(1);
    expect(result.customers[0].name).toBe('Grand Computers');
  });
});

// ── Negative authorization tests for createCustomer ───────────────────────

describe('AgencyControlService.createCustomer() authorization', () => {
  const UUID_DIGIFIX = '72dae329-ff8d-420b-8f0e-060fb62e7b93';
  const UUID_OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const UUID_FORGED = 'deadbeef-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  function makeDbWithAgencies(agencies = [], companies = []) {
    return {
      all() { return []; },
      get(sql, ...args) {
        // Support both get(sql, a, b) and get(sql, [a, b]) call styles
        let params = args;
        if (args.length === 1 && Array.isArray(args[0])) params = args[0];
        if (sql.includes('agencies') && sql.includes('WHERE id = ?')) {
          return agencies.find((a) => a.id === params[0]) || null;
        }
        if (sql.includes('companies') && sql.includes('LOWER(name)')) {
          return companies.find((c) => c.name.toLowerCase() === params[0].toLowerCase()) || null;
        }
        return null;
      },
      run() { return {}; },
      transaction(fn) { return (...args) => fn(...args); },
    };
  }

  beforeEach(() => {
    vi.resetAllMocks();
  });

  // ── Negative 1: Digi Fix cannot create under another Sub-Agency ─────────
  it('Digi Fix cannot create a customer under another Sub-Agency', async () => {
    const svc = new AgencyControlService(makeDbWithAgencies());
    svc.callerAgency = async () => null; // cloud-only, no local mirror
    svc.scopedAgencyIds = async (uid, callerAgencyId) => [callerAgencyId]; // only own agency
    svc.assertAgencyInScope = async (uid, aid, callerId) => {
      if (callerId !== aid) throw new Error('Agency scope violation'); // enforce caller's own agency only
    };
    svc.resolveAgencyId = async () => null;

    await expect(
      svc.createCustomer(UUID_DIGIFIX, { name: 'Evil Corp', agencyId: UUID_OTHER }, UUID_DIGIFIX)
    ).rejects.toThrow(/scope/);
  });

  // ── Negative 2: Caller cannot submit another agency's UUID to bypass ────
  it('caller cannot submit another agency UUID to bypass authorization', async () => {
    const svc = new AgencyControlService(makeDbWithAgencies());
    svc.callerAgency = async () => null;
    svc.scopedAgencyIds = async (uid, callerAgencyId) => [callerAgencyId];
    svc.assertAgencyInScope = async (uid, aid, callerId) => {
      if (callerId !== aid) throw new Error('Agency scope violation');
    };
    svc.resolveAgencyId = async () => null;

    await expect(
      svc.createCustomer(UUID_DIGIFIX, { name: 'Forged Corp', agencyId: UUID_FORGED }, UUID_DIGIFIX)
    ).rejects.toThrow(/scope/);
  });

  // ── Negative 3: Missing caller identity does not grant broad access ─────
  it('missing caller identity does not grant broad access', async () => {
    const svc = new AgencyControlService(makeDbWithAgencies());
    svc.callerAgency = async () => null;
    svc.scopedAgencyIds = async () => []; // no scope at all
    svc.assertAgencyInScope = async () => {
      throw new Error('No caller identity');
    };
    svc.resolveAgencyId = async () => null;

    await expect(
      svc.createCustomer(UUID_DIGIFIX, { name: 'No Identity Corp', agencyId: UUID_DIGIFIX }, null)
    ).rejects.toThrow();
  });

  // ── Negative 4: Invalid/forged agency IDs are rejected ──────────────────
  it('invalid or forged agency IDs are rejected', async () => {
    const svc = new AgencyControlService(makeDbWithAgencies());
    svc.callerAgency = async () => null;
    svc.scopedAgencyIds = async (uid, callerAgencyId) => [callerAgencyId];
    svc.assertAgencyInScope = async (uid, aid, callerId) => {
      if (callerId !== aid) throw new Error('Agency scope violation');
      if (!aid) throw new Error('Invalid agency ID');
    };
    svc.resolveAgencyId = async () => null;

    await expect(
      svc.createCustomer(UUID_DIGIFIX, { name: 'Bad Corp', agencyId: '' }, UUID_DIGIFIX)
    ).rejects.toThrow();

    await expect(
      svc.createCustomer(UUID_DIGIFIX, { name: 'Bad Corp 2', agencyId: 'not-a-uuid-not-local' }, UUID_DIGIFIX)
    ).rejects.toThrow(/scope/);
  });

  // ── Positive: Valid Digi Fix customer creation still works ──────────────
  it('valid Digi Fix customer creation still works under own agency', async () => {
    const svc = new AgencyControlService(makeDbWithAgencies(
      [{ id: UUID_DIGIFIX, agency_code: 'DIGIFIX', name: 'Digi Fix', status: 'ACTIVE', provider_company_id: 'default', company_id: 'default' }],
      [{ id: 'cmp-default', name: 'Default Company', status: 'ACTIVE' }]
    ));
    svc.callerAgency = async () => null;
    svc.scopedAgencyIds = async (uid, callerAgencyId) => [callerAgencyId];
    svc.assertAgencyInScope = async () => {}; // passes: Digi Fix creates under Digi Fix
    svc.resolveAgencyId = async () => UUID_DIGIFIX; // resolves to local agency
    // PHASE 3 (Supabase-only accounts): creation is delegated to the canonical
    // Supabase-first implementation; stub it here (no cloud credentials in
    // tests) and verify the authorization layer routes the request through it.
    svc._supabaseFirstCreateCustomer = async (args) => ({
      id: 'cmp-cloud-grand',
      name: args.payload.name,
      agencyId: args.agencyId,
      parentType: args.parentType,
      status: 'ACTIVE',
    });

    const result = await svc.createCustomer(
      UUID_DIGIFIX,
      { name: 'Grand Computers', agencyId: UUID_DIGIFIX },
      UUID_DIGIFIX
    );

    expect(result.name).toBe('Grand Computers');
    expect(result.agencyId).toBe(UUID_DIGIFIX);
    expect(result.status).toBe('ACTIVE');
  });
});
