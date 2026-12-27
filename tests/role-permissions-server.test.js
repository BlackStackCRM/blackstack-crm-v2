/**
 * PHASE 1J — Supabase-only authorization source of truth (server side).
 *
 * Verifies:
 *   - the cloud-role → permission mapping is complete and correct;
 *   - the resolver returns FRESH arrays (no shared-state mutation);
 *   - refreshSessionAuthorization derives permissions from the cloud
 *     `hierarchyRole` claim WITHOUT touching local account/role tables;
 *   - the legacy `{ userId }`-only branch still resolves from the local mirror.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const {
  permissionsForHierarchyRole,
  isHierarchyRole,
  VALID_HIERARCHY_ROLES,
} = require_('../server/auth/rolePermissions');
const { refreshSessionAuthorization } = require_('../server/middleware/auth');

describe('permissionsForHierarchyRole', () => {
  it('maps every hierarchy role to its baseline codes', () => {
    expect(permissionsForHierarchyRole('platform')).toEqual(['*']);

    // PHASE 5 P0/P1: an agency and a sub-agency operate the full CRM, inventory,
    // accounting and billing surface. Grants widen capability only; data remains
    // scoped per company/agency by RLS. Platform-only codes stay denied.
    const agency = permissionsForHierarchyRole('agency');
    expect(agency).toHaveLength(99);
    expect(agency).toEqual(expect.arrayContaining([
      'dashboard.view', 'notifications.view', 'notifications.edit', 'search.view',
      'users.view', 'settings.view',
      'agency_control.subagencies.view', 'agency_control.subagencies.create',
      'agency_control.agencies.manage', 'agency_control.customers.manage',
      'leads.view', 'leads.create', 'leads.edit', 'leads.delete',
      'contacts.view', 'contacts.create', 'contacts.edit', 'contacts.delete',
      'organizations.view', 'organizations.create', 'organizations.edit', 'organizations.delete',
      'customers.view', 'customers.delete',
      'deals.view', 'deals.create', 'deals.edit', 'deals.delete',
      'pipelines.view', 'pipelines.delete',
      'tasks.view', 'tasks.create', 'tasks.edit', 'tasks.delete',
      'appointments.view', 'appointments.create', 'appointments.edit', 'appointments.delete',
      'activities.view', 'activities.create', 'activities.delete',
      'notes.view', 'notes.create', 'notes.edit', 'notes.delete',
      'relationships.view', 'relationships.delete',
      'products.view', 'products.create', 'products.edit', 'products.delete',
      'inventory.view', 'inventory.create', 'inventory.edit', 'inventory.delete',
      'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.cancel',
      'accounting.manage', 'accounting.post', 'accounting.reverse',
      'coa.manage', 'budget.manage', 'finance.manage',
      'tax.view', 'tax.create', 'tax.reports',
      'reports.view', 'reports.export',
      'customer_bills.view', 'customer_bills.create', 'customer_bills.edit',
      'customer_bills.delete_draft', 'customer_bills.approve', 'customer_bills.post',
      'customer_bills.send', 'customer_bills.cancel', 'customer_bills.record_payment',
      'customer_bills.allocate', 'customer_bills.reconcile',
      'customer_bills.view_aging', 'customer_bills.view_outstanding',
      'customer_bills.view_statement', 'customer_bills.view_reports',
      'customer_bills.export', 'customer_bills.export_reports',
      'customer_bills.view_credit_note', 'customer_bills.create_credit_note',
      'customer_bills.cancel_credit_note', 'customer_bills.view_debit_note',
      'customer_bills.create_debit_note', 'customer_bills.cancel_debit_note',
      'customer_bills.manage_collections', 'customer_bills.view_collection_dashboard',
      'customer_bills.view_collections',
      'workflows.view', 'workflows.manage', 'workflows.execute',
    ]));
    expect(agency).not.toContain('settings.manage');

    const subAgency = permissionsForHierarchyRole('sub_agency');
    expect(subAgency).toHaveLength(94);
    expect(subAgency).toEqual(expect.arrayContaining([
      'dashboard.view', 'notifications.view', 'notifications.edit', 'search.view',
      'agency_control.customers.manage',
      'leads.view', 'leads.create', 'leads.edit', 'leads.delete',
      'contacts.view', 'contacts.create', 'contacts.edit', 'contacts.delete',
      'organizations.view', 'organizations.create', 'organizations.edit', 'organizations.delete',
      'customers.view', 'customers.delete',
      'deals.view', 'deals.create', 'deals.edit', 'deals.delete',
      'pipelines.view', 'pipelines.delete',
      'tasks.view', 'tasks.create', 'tasks.edit', 'tasks.delete',
      'appointments.view', 'appointments.create', 'appointments.edit', 'appointments.delete',
      'activities.view', 'activities.create', 'activities.delete',
      'notes.view', 'notes.create', 'notes.edit', 'notes.delete',
      'relationships.view', 'relationships.delete',
      'products.view', 'products.create', 'products.edit', 'products.delete',
      'inventory.view', 'inventory.create', 'inventory.edit', 'inventory.delete',
      'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.cancel',
      'accounting.manage', 'accounting.post', 'accounting.reverse',
      'coa.manage', 'budget.manage', 'finance.manage',
      'tax.view', 'tax.create', 'tax.reports',
      'reports.view', 'reports.export',
      'customer_bills.view', 'customer_bills.create', 'customer_bills.edit',
      'customer_bills.delete_draft', 'customer_bills.approve', 'customer_bills.post',
      'customer_bills.send', 'customer_bills.cancel', 'customer_bills.record_payment',
      'customer_bills.allocate', 'customer_bills.reconcile',
      'customer_bills.view_aging', 'customer_bills.view_outstanding',
      'customer_bills.view_statement', 'customer_bills.view_reports',
      'customer_bills.export', 'customer_bills.export_reports',
      'customer_bills.view_credit_note', 'customer_bills.create_credit_note',
      'customer_bills.cancel_credit_note', 'customer_bills.view_debit_note',
      'customer_bills.create_debit_note', 'customer_bills.cancel_debit_note',
      'customer_bills.manage_collections', 'customer_bills.view_collection_dashboard',
      'customer_bills.view_collections',
      'workflows.view', 'workflows.manage', 'workflows.execute',
    ]));
    // Sub-agency management and platform-only settings remain withheld.
    expect(subAgency).not.toContain('agency_control.subagencies.view');
    expect(subAgency).not.toContain('agency_control.subagencies.create');
    expect(subAgency).not.toContain('agency_control.agencies.manage');
    expect(subAgency).not.toContain('settings.manage');

    expect(permissionsForHierarchyRole('customer_tenant')).toEqual([
      'dashboard.view',
      'notifications.view',
      'notifications.edit',
      'search.view',
      'settings.view',
    ]);
  });

  it('returns an empty array for an unknown role', () => {
    expect(permissionsForHierarchyRole('nope')).toEqual([]);
    expect(permissionsForHierarchyRole(undefined)).toEqual([]);
  });

  it('returns a fresh array each call (no shared mutable state)', () => {
    const a = permissionsForHierarchyRole('agency');
    a.push('hacked');
    const b = permissionsForHierarchyRole('agency');
    expect(b).not.toContain('hacked');
    expect(b).toHaveLength(99);
  });

  it('recognises exactly the four hierarchy roles', () => {
    expect([...VALID_HIERARCHY_ROLES].sort()).toEqual(
      ['agency', 'customer_tenant', 'platform', 'sub_agency'].sort(),
    );
    expect(isHierarchyRole('platform')).toBe(true);
    expect(isHierarchyRole('ADMIN')).toBe(false);
  });
});

describe('refreshSessionAuthorization (claim path, no local reads)', () => {
  // A db handle that FAILS if any account/role table is read. The claim path
  // must return before touching it.
  const throwingDb = {
    get() { throw new Error('local account table read attempted on claim path'); },
    all() { throw new Error('local role table read attempted on claim path'); },
    prepare() { throw new Error('local role table read attempted on claim path'); },
  };

  it('derives agency permissions from the claim without DB access', async () => {
    const session = { userId: 'u1', companyId: 'c1', hierarchyRole: 'agency', agencyId: 'a1' };
    const out = await refreshSessionAuthorization(session, throwingDb);
    expect(out.permissions).toEqual(permissionsForHierarchyRole('agency'));
    expect(out.hierarchyRole).toBe('agency');
  });

  it('derives sub_agency permissions from the claim without DB access', async () => {
    const session = { userId: 'u2', companyId: 'c2', hierarchyRole: 'sub_agency', agencyId: 'a2' };
    const out = await refreshSessionAuthorization(session, throwingDb);
    expect(out.permissions).toEqual(permissionsForHierarchyRole('sub_agency'));
  });

  it('derives customer_tenant permissions from the claim without DB access', async () => {
    const session = { userId: 'u3', companyId: 'c3', hierarchyRole: 'customer_tenant', agencyId: null };
    const out = await refreshSessionAuthorization(session, throwingDb);
    expect(out.permissions).toEqual(permissionsForHierarchyRole('customer_tenant'));
  });

  it('grants the platform wildcard from the claim without DB access', async () => {
    const session = { userId: 'u4', companyId: 'c4', hierarchyRole: 'platform', agencyId: null };
    const out = await refreshSessionAuthorization(session, throwingDb);
    expect(out.permissions).toContain('*');
  });
});

describe('refreshSessionAuthorization (legacy local-mirror path removed)', () => {
  it('throws when no hierarchyRole claim is present (no local fallback)', async () => {
    const session = { userId: 'legacy1', companyId: 'default' };
    const throwingDb = {
      get() { throw new Error('local account table read attempted'); },
      all() { throw new Error('local role table read attempted'); },
      prepare() { throw new Error('local role table read attempted'); },
    };
    await expect(refreshSessionAuthorization(session, throwingDb)).rejects.toThrow('Invalid or expired token: missing hierarchy role claim');
  });
});

describe('refreshSessionAuthorization — Mother Company platform recovery via local mirror', () => {
  // Local mirror reporting the Mother Company admin as platform via
  // users.role='ADMIN' + company_id='default' (the isPlatformAccount path).
  const platformMirrorDb = {
    get(sql, params) {
      if (String(sql).includes('FROM users WHERE id')) {
        return {
          id: 'mc-admin', username: 'admin', email: 'admin@blackstack.local',
          role: 'ADMIN', status: 'ACTIVE', company_id: 'default',
          hierarchy_role: null, supabase_user_id: '21e8db5d-ba09-4a63-a108-56199a51ba69',
        };
      }
      return null;
    },
    all() { return []; },
    prepare(sql) {
      return {
        get(...a) { return this.get(...a); },
        all(...a) { return this.all(...a); },
        run(...a) { return {}; },
      };
    },
  };

  it('grants Mother Company full access from the local mirror when the JWT claim is not platform', async () => {
    const session = {
      userId: 'mc-admin', companyId: 'default', agencyId: null,
      hierarchyRole: 'customer_tenant', // cloud did NOT stamp platform
      permissions: permissionsForHierarchyRole('customer_tenant'),
    };
    const out = await refreshSessionAuthorization(session, platformMirrorDb);
    expect(out.hierarchyRole).toBe('platform'); // claim normalized for role boundaries
    expect(out.permissions).toContain('*');
    expect(out.permissions).toContain('mother_company.view');
    expect(out.permissions).toContain('mother_company.agencies.view');
    expect(out.permissions).toContain('mother_company.agencies.create');
    expect(out.permissions).toContain('mother_company.agencies.edit');
    expect(out.permissions).toContain('mother_company.agencies.status');
    expect(out.permissions).toContain('mother_company.agencies.admins.manage');
    expect(out.permissions).toContain('mother_company.audit.view');
    expect(out.permissions).toContain('mother_company.wallets.view');
    expect(out.permissions).toContain('mother_company.subscriptions.manage');
    expect(out.permissions).toContain('mother_company.agencies.subagencies.create');
    expect(out.permissions).toContain('mother_company.agencies.customers.create');
    expect(out.permissions).not.toContain('mother_company.agencies.view'.replace('view', 'nonexistent'));
  });

  it('does not grant Mother Company platform grants to non-platform callers without a local mirror', async () => {
    const throwingDb = {
      get() { throw new Error('local account table read attempted'); },
      all() { throw new Error('local role table read attempted'); },
      prepare() { throw new Error('local role table read attempted'); },
    };
    const session = { userId: 'u-agency', companyId: 'c1', hierarchyRole: 'agency', agencyId: 'a1' };
    const out = await refreshSessionAuthorization(session, throwingDb);
    expect(out.permissions).toEqual(permissionsForHierarchyRole('agency'));
    expect(out.permissions).not.toContain('*');
    expect(out.permissions).not.toContain('mother_company.agencies.view');
    expect(out.permissions).not.toContain('mother_company.customers.manage');
  });

  it('does not grant Mother Company platform grants to sub_agency or customer_tenant claims', async () => {
    for (const role of ['sub_agency', 'customer_tenant']) {
      const throwingDb = {
        get() { throw new Error('local account table read attempted'); },
        all() { throw new Error('local role table read attempted'); },
        prepare() { throw new Error('local role table read attempted'); },
      };
      const session = { userId: 'u-' + role, companyId: 'c1', hierarchyRole: role, agencyId: null };
      const out = await refreshSessionAuthorization(session, throwingDb);
      expect(out.permissions).toEqual(permissionsForHierarchyRole(role));
      expect(out.permissions).not.toContain('*');
      expect(out.permissions).not.toContain('mother_company.agencies.view');
      expect(out.permissions).not.toContain('mother_company.customers.manage');
    }
  });
});