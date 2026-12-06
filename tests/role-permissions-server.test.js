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
    expect(permissionsForHierarchyRole('agency')).toEqual([
      'dashboard.view',
      'notifications.view',
      'agency_control.subagencies.view',
      'agency_control.subagencies.create',
      'agency_control.agencies.manage',
      'agency_control.customers.manage',
    ]);
    expect(permissionsForHierarchyRole('sub_agency')).toEqual([
      'dashboard.view',
      'notifications.view',
      'agency_control.customers.manage',
    ]);
    expect(permissionsForHierarchyRole('customer_tenant')).toEqual([
      'dashboard.view',
      'notifications.view',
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
    expect(b).toHaveLength(6);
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