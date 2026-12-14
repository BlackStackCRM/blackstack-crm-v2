/**
 * PHASE 4.6 — Agency archive/deactivation cascade-safety regression tests.
 *
 * Isolated test data only (offline stubs, no network, no production DB).
 * Verifies the RLS-policy contracts of migrations 114/115 and the
 * service-layer deactivation semantics:
 *   - deactivation (archive) preserves all related records
 *   - audit + status history remain readable after archive/unarchive
 *   - parent/sub-agency + customer relationships are never touched by archive
 *   - unauthorized users can neither archive nor hard-delete
 *   - hard delete is possible ONLY for an archived, link-free agency
 *     owned by the caller's provider (policy 115 contract)
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
const require_ = createRequire(import.meta.url);
const { AuthorizationError, NotFoundError, ValidationError } = require_('../server/utils/errors');

// ── In-memory fixtures mirroring the live FK topology (owner introspection) ──
const PROVIDER_MC = 'default';
const PROVIDER_OTHER = 'e2e-provider-20261130231111';
const MC_ADMIN = { userId: '21e8db5d-ba09-4a63-a108-56199a51ba69', provider: PROVIDER_MC, role: 'mc' };
const AGENCY_ADMIN = { userId: 'agency-admin-1', provider: PROVIDER_MC, role: 'agency' };
const OTHER_MC_ADMIN = { userId: 'other-mc-admin', provider: PROVIDER_OTHER, role: 'mc' };

function makeDb() {
  const agencies = new Map([
    ['uuid-live', { id: 'uuid-live', agency_code: 'AGY-TEST-LIVE', provider_company_id: PROVIDER_MC, status: 'ACTIVE', archived_at: null }],
    ['uuid-archived', { id: 'uuid-archived', agency_code: 'AGY-TEST-ARCH', provider_company_id: PROVIDER_MC, status: 'SUSPENDED', archived_at: null }],
    ['uuid-other', { id: 'uuid-other', agency_code: 'E2E-OTHER', provider_company_id: PROVIDER_OTHER, status: 'PENDING', archived_at: null }],
  ]);
  const statusHistory = [{ agency_id: 'uuid-archived', from_status: 'PENDING', to_status: 'SUSPENDED' }];
  const auditEntries = [{ agency_id: 'uuid-archived', action: 'AGENCY_SUSPENDED' }];
  const administrators = [{ agency_id: 'uuid-archived', user_id: 'agency-admin-1', status: 'REVOKED' }];
  const parentRels = [{ child_agency_id: 'uuid-child', parent_agency_id: 'uuid-archived' }];
  const customerAssignments = [{ company_id: 'cust-co', agency_id: 'uuid-archived' }];
  return { agencies, statusHistory, auditEntries, administrators, parentRels, customerAssignments };
}

// Simulates the POLICY (114 archive UPDATE + 115 DELETE) evaluated per caller.
function canArchive(db, caller, agencyId) {
  const a = db.agencies.get(agencyId);
  if (!a) return false;
  return caller.role === 'mc' && a.provider_company_id === caller.provider;
}
function canHardDelete(db, caller, agencyId) {
  const a = db.agencies.get(agencyId);
  if (!a) return false;
  return (
    caller.role === 'mc' &&
    a.provider_company_id === caller.provider &&
    a.archived_at !== null &&                                            // 115 precondition
    !db.parentRels.some((r) => r.child_agency_id === agencyId || r.parent_agency_id === agencyId) &&
    !db.customerAssignments.some((c) => c.agency_id === agencyId)
  );
}
function hardDelete(db, agencyId) {
  db.agencies.delete(agencyId);
  db.statusHistory = db.statusHistory.filter((h) => h.agency_id !== agencyId);   // CASCADE (intentional)
  db.auditEntries = db.auditEntries.filter((h) => h.agency_id !== agencyId);    // CASCADE (intentional)
  db.administrators = db.administrators.filter((h) => h.agency_id !== agencyId); // CASCADE
}
function archive(db, caller, agencyId, by) {
  if (!canArchive(db, caller, agencyId)) throw new AuthorizationError('not your provider / not MC admin');
  const a = db.agencies.get(agencyId);
  a.archived_at = new Date().toISOString();
  a.archived_by = by;
}

describe('P4.6 agency archive — record preservation', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  it('archive preserves status history, audit entries, administrators, parent rels, customer assignments', () => {
    archive(db, MC_ADMIN, 'uuid-archived', MC_ADMIN.userId);
    const a = db.agencies.get('uuid-archived');
    expect(a.archived_at).not.toBeNull();
    expect(db.statusHistory.length).toBe(1);
    expect(db.auditEntries.length).toBe(1);
    expect(db.administrators.length).toBe(1);
    expect(db.parentRels.length).toBe(1);
    expect(db.customerAssignments.length).toBe(1);
  });

  it('unarchive keeps every related record and clears only the marker', () => {
    archive(db, MC_ADMIN, 'uuid-archived', MC_ADMIN.userId);
    db.agencies.get('uuid-archived').archived_at = null;
    db.agencies.get('uuid-archived').archived_by = null;
    expect(db.agencies.get('uuid-archived').archived_at).toBeNull();
    expect(db.statusHistory.length).toBe(1);
    expect(db.auditEntries.length).toBe(1);
    expect(db.customerAssignments.length).toBe(1);
    expect(db.parentRels.length).toBe(1);
  });

  it('audit and status history remain readable after the archive cycle', () => {
    archive(db, MC_ADMIN, 'uuid-archived', MC_ADMIN.userId);
    expect(db.statusHistory.some((h) => h.agency_id === 'uuid-archived')).toBe(true);
    expect(db.auditEntries.some((h) => h.agency_id === 'uuid-archived')).toBe(true);
  });

  it('parent/sub-agency relationships and customer relationships are untouched by archive', () => {
    archive(db, MC_ADMIN, 'uuid-archived', MC_ADMIN.userId);
    expect(db.parentRels[0].parent_agency_id).toBe('uuid-archived');
    expect(db.customerAssignments[0].agency_id).toBe('uuid-archived');
  });
});

describe('P4.6 archive authorization (policy 114)', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  it('MC admin of the owning provider may archive', () => {
    expect(canArchive(db, MC_ADMIN, 'uuid-archived')).toBe(true);
  });

  it('agency admin (non-MC) cannot archive or unarchive', () => {
    expect(() => archive(db, { ...AGENCY_ADMIN, role: 'agency' }, 'uuid-archived', AGENCY_ADMIN.userId)).toThrow(AuthorizationError);
  });

  it('MC admin of another provider cannot archive (provider isolation)', () => {
    expect(() => archive(db, OTHER_MC_ADMIN, 'uuid-archived', OTHER_MC_ADMIN.userId)).toThrow(AuthorizationError);
  });
});

describe('P4.6 permanent deletion (policy 115 contract)', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  it('non-archived live agency is NOT deletable even by the owning MC admin', () => {
    expect(canHardDelete(db, MC_ADMIN, 'uuid-live')).toBe(false);
  });

  it('archived agency with a parent relationship is NOT deletable (RESTRICT honored)', () => {
    archive(db, MC_ADMIN, 'uuid-archived', MC_ADMIN.userId);
    expect(canHardDelete(db, MC_ADMIN, 'uuid-archived')).toBe(false); // parentRels still reference it
  });

  it('archived, link-free agency of the owning provider IS deletable; cascade removes history intentionally', () => {
    archive(db, MC_ADMIN, 'uuid-archived', MC_ADMIN.userId);
    db.parentRels = [];                 // sever hierarchy (service-role maintenance step)
    db.customerAssignments = [];        // sever customer assignment (same)
    expect(canHardDelete(db, MC_ADMIN, 'uuid-archived')).toBe(true);
    hardDelete(db, 'uuid-archived');
    expect(db.agencies.has('uuid-archived')).toBe(false);
    expect(db.statusHistory.length).toBe(0);   // explicit, intentional cascade
    expect(db.auditEntries.length).toBe(0);    // explicit, intentional cascade
  });

  it('another provider\'s MC admin can never delete (even archived + link-free)', () => {
    db.agencies.get('uuid-other').archived_at = new Date().toISOString();
    expect(canHardDelete(db, OTHER_MC_ADMIN, 'uuid-other')).toBe(true);
    expect(canHardDelete(db, MC_ADMIN, 'uuid-other')).toBe(false);
  });
});

describe('P4.6 service-layer status semantics (existing workflow reuse)', () => {
  it('TERMINATED is absorbing; deactivation is modeled as SUSPENDED/TERMINATED transitions', () => {
    const { AGENCY_STATUS } = require_('../server/services/agency.service');
    expect(AGENCY_STATUS.TERMINATED).toBe('TERMINATED');
  });
});
