import { describe, it, expect, beforeEach, vi } from 'vitest';

// Deterministic Supabase/DB-free tests for the four-level hierarchy and the
// Customer Tenant mapping. No network or production credentials are used.

import * as rbacService from '../server/services/rbac.service';
import { permissionsForHierarchyRole } from '../server/auth/rolePermissions';
import { filterAgenciesForList } from '../server/utils/agencyListFilter';
import { AgencyControlService } from '../server/services/agencyControl.service';
import { classifyError } from '../server/utils/errorMapping';

const { CREATION_MATRIX, assertCanCreate } = rbacService;

function expectForbidden(fn) {
  expect(fn).toThrowError(/cannot create|outside your scope/);
}

describe('creation matrix (Phase 4)', () => {
  it('enforces the documented permission matrix', () => {
    expect(CREATION_MATRIX.platform).toEqual(['agency', 'sub_agency', 'customer_tenant']);
    expect(CREATION_MATRIX.agency).toEqual(['sub_agency', 'customer_tenant']);
    expect(CREATION_MATRIX.sub_agency).toEqual(['customer_tenant']);
    expect(CREATION_MATRIX.customer_tenant).toEqual([]);
  });

  it('allows a Distribution Agency to create a sub-agency or a customer', () => {
    const caller = { role: 'agency', localAgencyId: 'da-1' };
    expect(() => assertCanCreate(caller, { role: 'sub_agency' })).not.toThrow();
    expect(() => assertCanCreate(caller, { role: 'customer_tenant' })).not.toThrow();
  });

  it('allows a Sub-Agency to create only a customer under itself', () => {
    const caller = { role: 'sub_agency', localAgencyId: 'sa-1' };
    expect(() => assertCanCreate(caller, { role: 'customer_tenant' })).not.toThrow();
    expectForbidden(() => assertCanCreate(caller, { role: 'sub_agency' }));
    expectForbidden(() => assertCanCreate(caller, { role: 'agency' }));
  });

  it('forbids a Customer/Tenant from creating anything', () => {
    const caller = { role: 'customer_tenant', localAgencyId: 'cmp-1' };
    expectForbidden(() => assertCanCreate(caller, { role: 'customer_tenant' }));
    expectForbidden(() => assertCanCreate(caller, { role: 'sub_agency' }));
  });

  it('rejects a parent outside the caller scope (privilege escalation)', () => {
    const caller = { role: 'agency', localAgencyId: 'da-1' };
    expectForbidden(() => assertCanCreate(caller, { role: 'sub_agency', parentAgencyId: 'da-other' }));
    expectForbidden(() => assertCanCreate(caller, { role: 'customer_tenant', parentAgencyId: 'da-other' }));
  });

  it('allows the Mother Company to pass an explicit parent', () => {
    const caller = { role: 'platform', localAgencyId: null };
    expect(() => assertCanCreate(caller, { role: 'sub_agency', parentAgencyId: 'da-1' })).not.toThrow();
  });

  it('grants sub-agency creation only to agency/platform, never sub_agency/customer', () => {
    const perms = {
      agency: permissionsForHierarchyRole('agency'),
      sub_agency: permissionsForHierarchyRole('sub_agency'),
      customer_tenant: permissionsForHierarchyRole('customer_tenant'),
    };
    expect(perms.agency).toContain('agency_control.subagencies.create');
    expect(perms.agency).toContain('agency_control.customers.manage');
    expect(perms.sub_agency).toContain('agency_control.customers.manage');
    expect(perms.sub_agency).not.toContain('agency_control.subagencies.create');
    expect(perms.customer_tenant).not.toContain('agency_control.customers.manage');
    expect(perms.customer_tenant).not.toContain('agency_control.subagencies.create');
  });
});

describe('hierarchy list filtering (Phase 2/3)', () => {
  it('filterAgenciesForList uses parent_agency_id, never the code prefix', () => {
    const rows = [
      { id: 'da-1', parent_agency_id: null },
      { id: 'sa-1', parent_agency_id: 'da-1' },
      { id: 'odd-1', parent_agency_id: 'da-1' }, // legacy/non-SUB code, still a child
    ];
    expect(filterAgenciesForList(rows, false).map((r) => r.id)).toEqual(['da-1']);
    expect(filterAgenciesForList(rows, true).map((r) => r.id).sort()).toEqual(['da-1', 'odd-1', 'sa-1']);
  });
});

function fakeDb(rows) {
  return {
    all(sql, params) {
      const s = String(sql);
      if (s.includes('FROM agency_parent_relationships') && s.includes('WHERE parent_agency_id')) {
        return rows.relationships.filter((r) => r.parent_agency_id === params[0]).map((r) => ({ id: r.child_agency_id }));
      }
      if (s.includes('FROM agencies a') && s.includes('LEFT JOIN agency_parent_relationships')) {
        return rows.agencies
          .filter((a) => a.status !== 'TERMINATED')
          .filter((a) => params.some((p) => a.id === p))
          .map((a) => ({ ...a, parent_agency_id: a.parent_agency_id || null }));
      }
      if (s.includes('FROM agencies a') && !s.includes('LEFT JOIN') && !s.includes('EXISTS')) {
        return rows.agencies
          .filter((a) => a.status !== 'TERMINATED')
          .map((a) => ({ ...a, parent_agency_id: a.parent_agency_id || null }));
      }
      if (s.includes('EXISTS (SELECT 1 FROM agency_parent_relationships')) {
        return rows.agencies
          .filter((a) => a.status !== 'TERMINATED')
          .filter((a) => rows.relationships.some((r) => r.child_agency_id === a.id))
          .map((a) => ({ ...a, parent_agency_id: a.parent_agency_id || null, parent_agency_name: null, parent_agency_code: null }));
      }
      if (s.includes('FROM customer_tenant_agencies') && s.includes('JOIN companies')) {
        const scope = params;
        return rows.customers
          .filter((c) => c.id !== 'default' && scope.includes(c.agency_id))
          .map((c) => ({ id: c.id, name: c.name, status: c.status, agencyId: c.agency_id, agencyName: c.agencyName || null }));
      }
      return [];
    },
    get() {
      return null;
    },
  };
}

describe('error surfacing (Phase 6)', () => {
  it('surfaces curated 502 provisioning/persistence messages instead of the generic text', () => {
    const mapped = classifyError(Object.assign(
      new Error('Could not persist the account record.'),
      { status: 502, code: 'ACCOUNT_WRITE_FAILED' },
    ));
    expect(mapped.status).toBe(502);
    expect(mapped.code).toBe('ACCOUNT_WRITE_FAILED');
    expect(mapped.message).toBe('Could not persist the account record.');
  });

  it('still masks genuinely unknown internal errors', () => {
    const mapped = classifyError(new Error('no such column: parent_agency_id'));
    expect(mapped.status).toBe(500);
    expect(mapped.message).toBe('An unexpected internal error occurred.');
  });

  it('preserves 4xx validation/permission/hierarchy errors with field maps', () => {
    const err = Object.assign(new Error('You do not have permission to create this account level.'), {
      status: 403, code: 'HIERARCHY_FORBIDDEN',
    });
    const mapped = classifyError(err);
    expect(mapped.status).toBe(403);
    expect(mapped.code).toBe('HIERARCHY_FORBIDDEN');
  });
});

describe('createCustomer provider isolation (Phase 3/5)', () => {
  it('writes the CTA provider from the caller provider_company_id, not the agency company', async () => {
    const svc = new AgencyControlService({
      get(sql) {
        if (String(sql).includes('FROM agency_parent_relationships')) return null;
        return null;
      },
      all() { return []; },
      run() { return {}; },
      transaction(fn) { return () => fn(); },
    });
    svc.assertAgencyInScope = async () => {};
    svc.callerAgency = async () => ({ id: 'da-1', company_id: 'c-da', provider_company_id: 'prov-1' });
    svc.resolveAgencyId = async (_u, id) => id;
    // PHASE 3 (Supabase-only accounts): the canonical implementation performs
    // the provider write; this test verifies the AUTHORIZATION layer passes the
    // caller's provider (not the agency's own company) to it.
    let captured = null;
    svc._supabaseFirstCreateCustomer = async (args) => {
      captured = args;
      return { id: 'cmp-new', name: 'Acme Tenant', agencyId: 'da-1', parentType: 'distribution_agency', status: 'ACTIVE' };
    };

    const result = await svc.createCustomer('user-1', { name: 'Acme Tenant', agencyId: 'da-1' });

    expect(captured).toBeTruthy();
    expect(captured.providerCompanyId).toBe('prov-1'); // provider, not c-da
    expect(captured.providerCompanyId).not.toBe('c-da');
    expect(captured.parentType).toBe('distribution_agency');
    expect(result.id).toBe('cmp-new');
  });

  it('files a tenant under a sub-agency parent as parentType sub_agency (canonical hierarchy source)', async () => {
    const svc = new AgencyControlService({
      get(sql) {
        if (String(sql).includes('FROM agency_parent_relationships WHERE child_agency_id')) {
          return { parent_agency_id: 'da-1' };
        }
        return null;
      },
      all() { return []; },
      run() { return {}; },
      transaction(fn) { return () => fn(); },
    });
    svc.assertAgencyInScope = async () => {};
    svc.callerAgency = async () => ({ id: 'sa-1', company_id: 'c-sa', provider_company_id: 'prov-1' });
    svc.resolveAgencyId = async (_u, id) => id;
    let captured = null;
    svc._supabaseFirstCreateCustomer = async (args) => {
      captured = args;
      return { id: 'cmp-new', parentType: 'sub_agency', distributionAgencyId: 'da-1' };
    };

    await svc.createCustomer('user-1', { name: 'Sub Tenant', agencyId: 'sa-1' });

    expect(captured.parentType).toBe('sub_agency');
    expect(captured.agencyId).toBe('sa-1');
  });
});

describe('AgencyControlService hierarchy reads (Phase 2/3)', () => {
  let svc;
  beforeEach(() => {
    svc = new AgencyControlService(fakeDb({
      relationships: [
        { child_agency_id: 'sa-1', parent_agency_id: 'da-1' },
        { child_agency_id: 'sa-2', parent_agency_id: 'da-1' },
        { child_agency_id: 'root-1', parent_agency_id: 'mc-1' },
      ],
      agencies: [
        { id: 'da-1', agency_code: 'AGY-DA1', name: 'DA One', status: 'ACTIVE', company_id: 'c-da', parent_agency_id: null, parent_agency_name: null, parent_agency_code: null },
        { id: 'sa-1', agency_code: 'LEGACY-CODE', name: 'Legacy Sub', status: 'ACTIVE', company_id: 'c-sa1', parent_agency_id: 'da-1', parent_agency_name: 'DA One', parent_agency_code: 'AGY-DA1' },
        { id: 'sa-2', agency_code: 'SUB-0002', name: 'Normal Sub', status: 'ACTIVE', company_id: 'c-sa2', parent_agency_id: 'da-1', parent_agency_name: 'DA One', parent_agency_code: 'AGY-DA1' },
        { id: 'root-1', agency_code: 'AGY-ROOT', name: 'Root', status: 'ACTIVE', company_id: 'c-root', parent_agency_id: 'mc-1', parent_agency_name: 'MC', parent_agency_code: 'MC' },
      ],
      customers: [
        { id: 'cmp-1', name: 'Customer One', status: 'ACTIVE', agency_id: 'da-1', agencyName: 'DA One' },
        { id: 'cmp-2', name: 'Customer Two', status: 'SUSPENDED', agency_id: 'sa-1', agencyName: 'Legacy Sub' },
        { id: 'default', name: 'Mother Company', status: 'ACTIVE', agency_id: null, agencyName: null },
        { id: 'cmp-3', name: 'Other Tenant', status: 'ACTIVE', agency_id: 'da-other', agencyName: 'Other DA' },
      ],
    }));
    svc.callerAgency = async () => ({ id: 'da-1', agency_code: 'AGY-DA1', name: 'DA One', status: 'ACTIVE', company_id: 'default' });
    svc.scopedAgencyIds = async () => ['da-1', 'sa-1', 'sa-2'];
  });

  it('lists sub-agencies by relationship, including non-SUB codes, and excludes roots', async () => {
    const { parentAgency, agencies } = await svc.listSubAgencies('user-1', { role: 'agency' });
    expect(parentAgency.id).toBe('da-1');
    expect(agencies.map((a) => a.id).sort()).toEqual(['sa-1', 'sa-2']);
    expect(agencies.find((a) => a.id === 'sa-1').parentAgencyId).toBe('da-1');
    expect(agencies.find((a) => a.id === 'sa-1').parentAgencyName).toBe('DA One');
  });

  it('lists only children for a Sub-Agency (no sub-agency creation scope)', async () => {
    svc.callerAgency = async () => ({ id: 'sa-1', agency_code: 'LEGACY-CODE', name: 'Legacy Sub', status: 'ACTIVE', company_id: 'default' });
    svc.scopedAgencyIds = async () => ['sa-1'];
    const { agencies } = await svc.listSubAgencies('user-2', { role: 'sub_agency' });
    expect(agencies).toEqual([]);
  });

  it('lists customers scoped to the agency subtree and excludes the Mother Company/foreign tenants', async () => {
    const { customers } = await svc.listCustomers('user-1');
    const ids = customers.map((c) => c.id).sort();
    expect(ids).toEqual(['cmp-1', 'cmp-2']);
    expect(customers.find((c) => c.id === 'cmp-2').agencyName).toBe('Legacy Sub');
  });

  it('mother-company fallback lists every agency under its provider company (roots + children) for customer-tenant parent selection', async () => {
    svc.callerAgency = async () => null;
    const { agencies } = await svc.listSubAgencies('mc-user', { role: 'platform', permissions: ['*'] });
    expect(agencies.map((a) => a.id).sort()).toEqual(['da-1', 'root-1', 'sa-1', 'sa-2']);
  });

  describe('createSubAgency scope validation (Part B fix)', () => {
    let createSvc;
    beforeEach(() => {
      createSvc = new AgencyControlService({
        get(sql, params) {
          const s = String(sql);
          if (s.includes('FROM agencies WHERE id = ?')) {
            // Return parent row with provider_company_id matching caller
            if (params[0] === 'da-1') {
              return { id: 'da-1', name: 'DA One', status: 'ACTIVE', agency_code: 'AGY-DA1', provider_company_id: 'prov-1' };
            }
            if (params[0] === 'da-other') {
              return { id: 'da-other', name: 'DA Other', status: 'ACTIVE', agency_code: 'AGY-DA2', provider_company_id: 'prov-other' };
            }
            if (params[0] === 'da-default') {
              return { id: 'da-default', name: 'DA Default', status: 'ACTIVE', agency_code: 'AGY-DADEF', provider_company_id: 'default' };
            }
            return null;
          }
          if (s.includes('SELECT child_agency_id FROM agency_parent_relationships WHERE child_agency_id')) {
            return null; // parent is not itself a sub-agency
          }
          return null;
        },
        all() { return []; },
        run(sql, vals) { /* track writes */ },
        transaction(fn) { return () => fn(); },
      });
      createSvc.callerAgency = async () => null; // Mother Company: no administered agency
      createSvc._userScopedClient = async () => null; // no cloud client
      // PHASE 3 (Supabase-only accounts): the legacy local-first implementation
      // was replaced by the canonical Supabase-first one. These authorization
      // tests only verify scope validation, so delegate creation to a stub that
      // records the resolved parent — the canonical implementation's own cloud
      // behaviour is covered by its dedicated tests.
      createSvc._supabaseFirstCreate = async ({ parentId }) => ({ id: 'new-sub', parentId });
    });

    it('allows Mother Company to create sub-agency under same-provider Distribution Agency', async () => {
      await expect(
        createSvc.createSubAgency(
          { role: 'platform', permissions: ['*'], companyId: 'prov-1' },
          { name: 'Nexora', parentAgencyId: 'da-1' }
        )
      ).resolves.toBeDefined();
    });

    it('rejects Mother Company creating sub-agency under different-provider parent', async () => {
      await expect(
        createSvc.createSubAgency(
          { role: 'platform', permissions: ['*'], companyId: 'prov-1' },
          { name: 'Nexora', parentAgencyId: 'da-other' }
        )
      ).rejects.toThrow(/outside your scope/);
    });

    it('allows Distribution Agency to create sub-agency under itself', async () => {
      createSvc.callerAgency = async () => ({ id: 'da-1', agency_code: 'AGY-DA1', name: 'DA One', status: 'ACTIVE', provider_company_id: 'prov-1' });
      createSvc.scopedAgencyIds = async () => ['da-1', 'sa-1', 'sa-2'];
      createSvc._supabaseFirstCreate = async ({ parentId }) => ({ id: 'new-sub', parentId });
      await expect(
        createSvc.createSubAgency(
          { role: 'agency', companyId: 'prov-1', localAgencyId: 'da-1' },
          { name: 'Sub', parentAgencyId: 'da-1' }
        )
      ).resolves.toMatchObject({ parentAgencyId: 'da-1' });
    });

    it('rejects Distribution Agency creating sub-agency under different parent', async () => {
      createSvc.callerAgency = async () => ({ id: 'da-1', agency_code: 'AGY-DA1', name: 'DA One', status: 'ACTIVE', provider_company_id: 'prov-1' });
      createSvc.scopedAgencyIds = async () => ['da-1', 'sa-1', 'sa-2'];
      await expect(
        createSvc.createSubAgency(
          { role: 'agency', companyId: 'prov-1', localAgencyId: 'da-1' },
          { name: 'Sub', parentAgencyId: 'da-other' }
        )
      ).rejects.toThrow(/outside your scope/);
    });

    it('allows Mother Company cloud profile (UUID companyId) under a parent with the local default provider sentinel', async () => {
      await expect(
        createSvc.createSubAgency(
          { role: 'platform', permissions: ['*'], companyId: 'prov-cloud-uuid' },
          { name: 'Nexora', parentAgencyId: 'da-default' }
        )
      ).resolves.toBeDefined();
    });

    it('recognizes a Mother Company platform principal that lacks the * permission code', async () => {
      await expect(
        createSvc.createSubAgency(
          { role: 'platform', permissions: ['agency_control.subagencies.create'], companyId: 'prov-cloud-uuid' },
          { name: 'Nexora', parentAgencyId: 'da-default' }
        )
      ).resolves.toBeDefined();
    });

    it('still rejects Mother Company under a genuinely different provider (not the default sentinel)', async () => {
      await expect(
        createSvc.createSubAgency(
          { role: 'platform', permissions: ['*'], companyId: 'prov-cloud-uuid' },
          { name: 'Nexora', parentAgencyId: 'da-other' }
        )
      ).rejects.toThrow(/outside your scope/);
    });
  });
});

describe('authorizeSubAgencyParent ID-format resolution (legacy agy_* / cloud UUID)', () => {
  // Regression: Agency Control sends the parent agency id from the dropdown.
  // The id may be a local SQLite id, a legacy agy_* id, or a canonical cloud
  // UUID. The parent must be resolvable before the scope/hierarchy check.
  function makeSvcWithAgencies(agencyRows, callerRow) {
    const svc = new AgencyControlService({
      get(sql, params) {
        const s = String(sql);
        if (s.includes('FROM agencies WHERE id = ?') && !s.includes('agency_code')) {
          return agencyRows.find((a) => a.id === params[0]) || null;
        }
        if (s.includes('FROM agencies WHERE agency_code = ?')) {
          return agencyRows.find((a) => a.agency_code === params[0]) || null;
        }
        if (s.includes('FROM agency_parent_relationships WHERE child_agency_id')) return null;
        return null;
      },
      all() { return []; },
      run() { return {}; },
      transaction(fn) { return () => fn(); },
    });
    svc.callerAgency = async () => callerRow;
    svc.scopedAgencyIds = async () => agencyRows.map((a) => a.id);
    return svc;
  }

  it('accepts a local agency id as the parent (regression: no false "does not exist")', async () => {
    const svc = makeSvcWithAgencies(
      [{ id: 'da-1', agency_code: 'AGY-DA1', name: 'DA One', status: 'ACTIVE', provider_company_id: 'prov-1' }],
      { id: 'da-1', agency_code: 'AGY-DA1', name: 'DA One', status: 'ACTIVE', provider_company_id: 'prov-1' }
    );
    const resolved = await svc.authorizeSubAgencyParent({ role: 'agency', companyId: 'prov-1' }, 'da-1');
    expect(resolved).toBe('da-1');
  });

  it('accepts a legacy agy_* local id that exists in the agencies table', async () => {
    const svc = makeSvcWithAgencies(
      [{ id: 'agy_01MB4J4TQD144XEX4H04PGE90M', agency_code: 'AGY-BRAVE', name: 'Brave Info Tech', status: 'ACTIVE', provider_company_id: 'prov-1' }],
      { id: 'agy_01MB4J4TQD144XEX4H04PGE90M', agency_code: 'AGY-BRAVE', name: 'Brave Info Tech', status: 'ACTIVE', provider_company_id: 'prov-1' }
    );
    const resolved = await svc.authorizeSubAgencyParent({ role: 'agency', companyId: 'prov-1' }, 'agy_01MB4J4TQD144XEX4H04PGE90M');
    expect(resolved).toBe('agy_01MB4J4TQD144XEX4H04PGE90M');
  });

  it('still rejects a genuinely non-existent parent id', async () => {
    const svc = makeSvcWithAgencies(
      [{ id: 'da-1', agency_code: 'AGY-DA1', name: 'DA One', status: 'ACTIVE', provider_company_id: 'prov-1' }],
      { id: 'da-1', agency_code: 'AGY-DA1', name: 'DA One', status: 'ACTIVE', provider_company_id: 'prov-1' }
    );
    await expect(
      svc.authorizeSubAgencyParent({ role: 'agency', companyId: 'prov-1' }, 'agy_01STALENOTREAL0000000000000')
    ).rejects.toThrow(/Sub-agency validation failed/);
  });
});

describe('createSubAgency provider inheritance (Issue B)', () => {
  function makeSvc(providers) {
    const svc = new AgencyControlService({
      get(sql, params) {
        const s = String(sql);
        if (s.includes('FROM agencies WHERE id = ?')) {
          const row = providers[params[0]];
          return row ? { id: params[0], provider_company_id: row } : null;
        }
        if (s.includes('FROM agency_parent_relationships WHERE child_agency_id')) return null;
        return null;
      },
      all() { return []; },
      run() { return {}; },
      transaction(fn) { return () => fn(); },
    });
    svc.callerAgency = async () => null; // Mother Company: no administered agency
    return svc;
  }

  it('passes the PARENT provider (not the MC caller cloud UUID) to the create', async () => {
    const svc = makeSvc({ 'da-default': 'default', 'da-1': 'prov-1' });
    let captured = null;
    svc._supabaseFirstCreate = async (args) => { captured = args; return { id: 'new-sub', parentId: args.parentId }; };
    const result = await svc.createSubAgency(
      { role: 'platform', permissions: ['*'], companyId: 'prov-cloud-uuid' },
      { name: 'Nexora', parentAgencyId: 'da-default' }
    );
    expect(result.parentAgencyId).toBe('da-default');
    expect(captured).toBeTruthy();
    expect(captured.providerCompanyId).toBe('default');
    expect(captured.providerCompanyId).not.toBe('prov-cloud-uuid');
  });

  it('still passes the caller provider when creating under its own agency', async () => {
    const svc = makeSvc({ 'da-1': 'prov-1' });
    svc.callerAgency = async () => ({ id: 'da-1', provider_company_id: 'prov-1' });
    svc.scopedAgencyIds = async () => ['da-1'];
    let captured = null;
    svc._supabaseFirstCreate = async (args) => { captured = args; return { id: 'new-sub', parentId: args.parentId }; };
    await svc.createSubAgency(
      { role: 'agency', companyId: 'prov-1', localAgencyId: 'da-1' },
      { name: 'Sub', parentAgencyId: 'da-1' }
    );
    expect(captured.providerCompanyId).toBe('prov-1');
  });
});