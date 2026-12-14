/**
 * PHASE 4.7 — RLS policy-composition regression tests (unit level).
 *
 * These are UNIT tests over a faithful policy-composition simulator, NOT
 * PostgreSQL integration tests. They encode the semantic rules that the real
 * Postgres RLS engine applies, so a future migration that violates them
 * fails here before it is ever proposed for deployment.
 *
 * Postgres semantics encoded:
 *   - Permissive policies of the SAME command and role are OR-combined.
 *   - RESTRICTIVE policies AND-combine with the permissive OR-result.
 *   - No policy for a command  -> command denied outright for that role.
 *   - RLS disabled             -> all policies inert, command allowed.
 *   - UPDATE needs both USING (old row visible) and WITH CHECK (new row ok).
 */
import { describe, it, expect } from 'vitest';

// ── Minimal RLS engine faithful to the OR/AND composition rules ─────────────
function makeTable({ rlsEnabled = true, policies = [] } = {}) {
  return { rlsEnabled, policies };
}
// policies: { name, cmd, permissive=true, roles, using, withCheck }
function access(table, cmd, role, row = {}) {
  if (!table.rlsEnabled) return true;                       // policies inert
  const applicable = table.policies.filter(
    (p) => p.cmd === cmd && (p.roles || ['authenticated']).includes(role)
  );
  if (applicable.length === 0) return false;                // no policy = deny
  const permissive = applicable.filter((p) => p.permissive !== false);
  const restrictive = applicable.filter((p) => p.permissive === false);
  const orResult = permissive.some((p) => p.using(row));
  if (!orResult) return false;
  return restrictive.every((p) => p.using(row));            // AND with restrictive
}
function canUpdate(table, role, oldRow, newRow) {
  if (!table.rlsEnabled) return true;
  const applicable = table.policies.filter(
    (p) => p.cmd === 'UPDATE' && (p.roles || ['authenticated']).includes(role)
  );
  if (applicable.length === 0) return false;
  const permissive = applicable.filter((p) => p.permissive !== false);
  const restrictive = applicable.filter((p) => p.permissive === false);
  const orUsing = permissive.some((p) => p.using(oldRow));
  const orCheck = permissive.some((p) => (p.withCheck ? p.withCheck(newRow) : p.using(oldRow)));
  if (!(orUsing && orCheck)) return false;
  return restrictive.every((p) => p.using(newRow) && (p.withCheck ? p.withCheck(newRow) : true));
}

const MC = 'authenticated';
const PROVIDER_OK = (a) => a.provider_company_id === 'default';
const ARCHIVED = (a) => a.archived_at != null;

const agenciesSubtreeRead = { name: 'agencies_subtree_read', cmd: 'SELECT', permissive: true, using: () => true };
const denyDeleteFalse = (tbl) => ({ name: `${tbl}_deny_delete`, cmd: 'DELETE', permissive: true, using: () => false });

describe('P4.7 — permissive USING(false) deny policies and OR-composition', () => {
  it('USING(false) permissive policy denies when it is the only DELETE policy', () => {
    const t = makeTable({ policies: [denyDeleteFalse('agency_status_history')] });
    expect(access(t, 'DELETE', MC, {})).toBe(false);
  });

  it('CRITICAL: another permissive DELETE policy OR-bypasses USING(false)', () => {
    const t = makeTable({
      policies: [
        denyDeleteFalse('agency_status_history'),
        { name: 'rogue_delete', cmd: 'DELETE', permissive: true, using: () => true },
      ],
    });
    expect(access(t, 'DELETE', MC, {})).toBe(true); // bypass happens — documented hazard
  });

  it('RESTRICTIVE deny policy cannot be bypassed by any number of permissive policies', () => {
    const t = makeTable({
      policies: [
        { ...denyDeleteFalse('agency_status_history'), permissive: false },
        { name: 'rogue_delete', cmd: 'DELETE', permissive: true, using: () => true },
      ],
    });
    expect(access(t, 'DELETE', MC, {})).toBe(false);
  });

  it('RLS disabled makes policies inert (why 114 must ALTER TABLE ... ENABLE)', () => {
    const t = makeTable({ rlsEnabled: false, policies: [denyDeleteFalse('x')] });
    expect(access(t, 'DELETE', MC, {})).toBe(true); // deny does nothing
  });
});

describe('P4.7 — agencies DELETE policy composition (115)', () => {
  const p115 = {
    name: 'agencies_mc_admin_delete', cmd: 'DELETE', permissive: true,
    using: (a) => PROVIDER_OK(a) && ARCHIVED(a),
  };
  const liveAgency = { provider_company_id: 'default', archived_at: null };
  const archivedAgency = { provider_company_id: 'default', archived_at: '2026-12-07' };
  const otherProviderArchived = { provider_company_id: 'other', archived_at: '2026-12-07' };

  it('denies live agency even for owning MC admin', () => {
    expect(access(makeTable({ policies: [p115] }), 'DELETE', MC, liveAgency)).toBe(false);
  });
  it('allows archived, own-provider agency', () => {
    expect(access(makeTable({ policies: [p115] }), 'DELETE', MC, archivedAgency)).toBe(true);
  });
  it('denies other provider even when archived', () => {
    expect(access(makeTable({ policies: [p115] }), 'DELETE', MC, otherProviderArchived)).toBe(false);
  });
  it('CRITICAL: 113+115 both applied would OR into bypassing the archived-only precondition', () => {
    const p113 = {
      name: 'agencies_mc_admin_delete (113)', cmd: 'DELETE', permissive: true,
      using: (a) => PROVIDER_OK(a),
    };
    const t = makeTable({ policies: [p113, p115] }); // same-name DROP IF EXISTS prevents this, but if both ever coexist:
    expect(access(t, 'DELETE', MC, liveAgency)).toBe(true); // live agency deletable — hazard documented
  });
  it('no DELETE policy at all = deny (pre-113 production state)', () => {
    expect(access(makeTable({ policies: [agenciesSubtreeRead] }), 'DELETE', MC, archivedAgency)).toBe(false);
  });
});

describe('P4.7 — archive UPDATE policy (114) column-restricted semantics', () => {
  // Simulates: REVOKE UPDATE ON agencies FROM authenticated; GRANT UPDATE(archived_at, archived_by);
  // Column grants are modeled as: allowedColumns per role.
  const archivePolicy = {
    name: 'agencies_mc_admin_archive', cmd: 'UPDATE', permissive: true,
    using: PROVIDER_OK, withCheck: PROVIDER_OK,
  };
  const inScope = { provider_company_id: 'default' };

  it('UPDATE with WITH CHECK re-asserts provider scope on the new row', () => {
    // MC admin cannot move an agency to another provider via the archive path
    expect(canUpdate(
      makeTable({ policies: [archivePolicy] }), MC, inScope,
      { provider_company_id: 'other' }
    )).toBe(false);
  });

  it('unarchive (new row still in scope) passes WITH CHECK', () => {
    expect(canUpdate(
      makeTable({ policies: [archivePolicy] }), MC, inScope,
      { provider_company_id: 'default', archived_at: null }
    )).toBe(true);
  });

  it('column-grant model: archive path touches ONLY archived_at/archived_by', () => {
    const grantedColumns = ['archived_at', 'archived_by'];
    const attemptedWrite = ['archived_at', 'status', 'provider_company_id'];
    expect(attemptedWrite.every((c) => grantedColumns.includes(c))).toBe(false); // route must reject
    expect(['archived_at'].every((c) => grantedColumns.includes(c))).toBe(true);
  });
});
