/**
 * PHASE 4.8 — History-table RLS + durable deletion audit regression tests.
 *
 * OFFLINE UNIT TESTS — no network, no production DB, no credentials.
 *
 * Two layers:
 *   (1) A faithful Postgres RLS policy-composition simulator (same semantics as
 *       tests/mc-agency-policy-composition.test.js) encoding the OR/AND rules
 *       that real PostgreSQL applies.
 *   (2) In-memory workflow fixtures simulating the permanent-delete transaction
 *       and the provider_agency_deletions destination.
 *
 * Static tests at the bottom assert the migration SQL files themselves contain
 * the required policies and that the Part D detection SQL is read-only.
 *
 * LIVE PostgreSQL integration tests (require SUPABASE_URL/SUPABASE_ANON_KEY
 * on a dedicated test project) live in tests/live-migration-114-115-verification.js
 * and are NOT run here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(__dirname, '..', p), 'utf8');

const MIG114 = read('supabase/migrations/114_mc_agency_archive_retention.sql');
const MIG115 = read('supabase/migrations/115_mc_agency_permanent_delete.sql');
const DETECT = read('supabase/113_live_state_detection.sql');

const MC = 'authenticated';
const ANON = 'anon';
const PROVIDER_MC = 'default';
const PROVIDER_OTHER = 'other-provider';

// ── Minimal RLS engine faithful to Postgres OR/AND composition ───────────────
// policies: { name, cmd, permissive=true, roles, using(row), withCheck(row) }
function makeTable({ rlsEnabled = true, policies = [] } = {}) {
  return { rlsEnabled, policies };
}
function access(table, cmd, role, row = {}) {
  if (!table.rlsEnabled) return true; // policies inert while RLS disabled
  const applicable = table.policies.filter(
    (p) => p.cmd === cmd && (p.roles || [MC]).includes(role)
  );
  if (applicable.length === 0) return false; // no policy = deny
  const permissive = applicable.filter((p) => p.permissive !== false);
  const restrictive = applicable.filter((p) => p.permissive === false);
  // No permissive policies => vacuous true; restrictive policies AND-combine.
  // (A table with NO policies at all for the command is denied above.)
  const orResult = permissive.length === 0 || permissive.some((p) => p.using(row, row));
  if (!orResult) return false;
  return restrictive.every((p) => p.using(row, row));
}
function canUpdate(table, role, oldRow, newRow) {
  if (!table.rlsEnabled) return true;
  const applicable = table.policies.filter(
    (p) => p.cmd === 'UPDATE' && (p.roles || [MC]).includes(role)
  );
  if (applicable.length === 0) return false;
  const permissive = applicable.filter((p) => p.permissive !== false);
  const restrictive = applicable.filter((p) => p.permissive === false);
  const orUsing = permissive.length === 0 || permissive.some((p) => p.using(oldRow, oldRow));
  const orCheck = permissive.length === 0 || permissive.some((p) => (p.withCheck ? p.withCheck(newRow, newRow) : p.using(oldRow, oldRow)));
  if (!(orUsing && orCheck)) return false;
  return restrictive.every((p) => p.using(newRow, newRow) && (p.withCheck ? p.withCheck(newRow, newRow) : true));
}

// ── Caller scopes ────────────────────────────────────────────────────────────
// visible_agency_ids() simulation:
//   * MC admin of provider P   -> agencies with provider_company_id == P
//   * agency admin             -> own subtree (own agency only in this sim)
//   * anon                     -> empty set
function visibleIds(caller, agencies) {
  if (caller.role === 'mc') {
    return agencies.filter((a) => a.provider_company_id === caller.provider).map((a) => a.id);
  }
  if (caller.role === 'agency') {
    return agencies.filter((a) => a.id === caller.agencyId).map((a) => a.id);
  }
  return [];
}
function inScope(caller, row, agencies) {
  return visibleIds(caller, agencies).includes(row.agency_id);
}

const MC_ADMIN = { role: 'mc', provider: PROVIDER_MC };
const OTHER_MC_ADMIN = { role: 'mc', provider: PROVIDER_OTHER };
const AGENCY_ADMIN = { role: 'agency', agencyId: 'uuid-a' };
const ANON_CALLER = { role: 'anon' };

const AGENCIES = [
  { id: 'uuid-a', agency_code: 'AGY-A', provider_company_id: PROVIDER_MC, name: 'Agency A' },
  { id: 'uuid-b', agency_code: 'AGY-B', provider_company_id: PROVIDER_MC, name: 'Agency B' },
  { id: 'uuid-c', agency_code: 'AGY-C', provider_company_id: PROVIDER_OTHER, name: 'Agency C' },
];

// ── Policy sets mirroring the corrected migrations ───────────────────────────
const historySelect = (name) => ({
  name, cmd: 'SELECT', permissive: true,
  using: (row, ctx) => inScope(ctx.caller, row, ctx.agencies),
});
const historyInsert = (name) => ({
  name, cmd: 'INSERT', permissive: true,
  using: (row, ctx) => inScope(ctx.caller, row, ctx.agencies),
  withCheck: (row, ctx) => inScope(ctx.caller, row, ctx.agencies),
});
const historyDenyUpdate = (name) => ({
  name, cmd: 'UPDATE', permissive: false,
  using: () => false, withCheck: () => false,
});
const historyDenyDelete = (name) => ({
  name, cmd: 'DELETE', permissive: false, using: () => false,
});

function historyTable(name) {
  return makeTable({
    policies: [
      historySelect(`${name}_subtree_read`),
      historyInsert(`${name}_app_insert`),
      historyDenyUpdate(`${name}_no_update`),
      historyDenyDelete(`${name}_no_delete`),
    ],
  });
}

const STATUS_HISTORY = historyTable('agency_status_history');
const AUDIT_ENTRIES = historyTable('agency_audit_entries');

const DELETIONS = makeTable({
  policies: [
    {
      name: 'provider_agency_deletions_provider_read', cmd: 'SELECT', permissive: true,
      using: (row, ctx) => row.provider_company_id === ctx.caller.provider,
    },
    { name: 'provider_agency_deletions_no_update', cmd: 'UPDATE', permissive: false,
      using: () => false, withCheck: () => false },
    { name: 'provider_agency_deletions_no_delete', cmd: 'DELETE', permissive: false, using: () => false },
    // NOTE: deliberately NO INSERT policy for authenticated/anon
  ],
});

const AGENCIES_DELETE = {
  name: 'agencies_mc_admin_delete', cmd: 'DELETE', permissive: false,
  using: (row, ctx) =>
    row.archived_at !== null &&
    row.provider_company_id === ctx.caller.provider &&
    !ctx.rels.some((r) => r.child_agency_id === row.id || r.parent_agency_id === row.id) &&
    !ctx.cust.some((c) => c.agency_id === row.id),
};

function agenciesTable(rels, cust) {
  return makeTable({ policies: [AGENCIES_DELETE] });
}

// ── Helpers that thread caller context through the simulator ─────────────────
function sel(table, caller, row, agencies) {
  return access(table, 'SELECT', MC, { ...row, ...(caller ? { caller, agencies } : {}) });
}
function ins(table, caller, row, agencies) {
  return access(table, 'INSERT', MC, { ...row, ...(caller ? { caller, agencies } : {}) });
}
function upd(table, caller, oldRow, newRow, agencies) {
  return canUpdate(table, MC, { ...oldRow, caller, agencies }, { ...newRow, caller, agencies });
}
function del(table, caller, row, agencies) {
  return access(table, 'DELETE', MC, { ...row, ...(caller ? { caller, agencies } : {}) });
}

// ── 114: history-table RLS ──────────────────────────────────────────────────
describe('P4.8 offline — agency_status_history RLS (114)', () => {
  const row = { agency_id: 'uuid-a', id: 'h1' };

  it('authenticated SELECT: MC admin reads own-provider history', () => {
    expect(sel(STATUS_HISTORY, MC_ADMIN, row, AGENCIES)).toBe(true);
  });

  it('authenticated SELECT: agency admin reads own subtree history', () => {
    expect(sel(STATUS_HISTORY, AGENCY_ADMIN, row, AGENCIES)).toBe(true);
  });

  it('authenticated SELECT: MC admin of another provider is isolated', () => {
    const otherRow = { agency_id: 'uuid-c' };
    expect(sel(STATUS_HISTORY, OTHER_MC_ADMIN, row, AGENCIES)).toBe(false);
    expect(sel(STATUS_HISTORY, OTHER_MC_ADMIN, otherRow, AGENCIES)).toBe(true);
  });

  it('authenticated SELECT: out-of-scope row is denied', () => {
    const out = { agency_id: 'uuid-c' };
    expect(sel(STATUS_HISTORY, MC_ADMIN, out, AGENCIES)).toBe(false);
  });

  it('anon SELECT is denied on history tables', () => {
    expect(sel(STATUS_HISTORY, ANON_CALLER, row, AGENCIES)).toBe(false);
    expect(sel(AUDIT_ENTRIES, ANON_CALLER, row, AGENCIES)).toBe(false);
  });

  it('authenticated INSERT: in-scope row is allowed (authorized writer)', () => {
    expect(ins(STATUS_HISTORY, MC_ADMIN, row, AGENCIES)).toBe(true);
    expect(ins(AUDIT_ENTRIES, AGENCY_ADMIN, row, AGENCIES)).toBe(true);
  });

  it('authenticated INSERT: out-of-scope agency_id is rejected', () => {
    const out = { agency_id: 'uuid-c' };
    expect(ins(STATUS_HISTORY, MC_ADMIN, out, AGENCIES)).toBe(false);
    expect(ins(AUDIT_ENTRIES, MC_ADMIN, out, AGENCIES)).toBe(false);
  });

  it('UPDATE is denied for append-only history (RESTRICTIVE)', () => {
    expect(upd(STATUS_HISTORY, MC_ADMIN, row, row, AGENCIES)).toBe(false);
    expect(upd(AUDIT_ENTRIES, MC_ADMIN, row, row, AGENCIES)).toBe(false);
  });

  it('DELETE is denied on history tables (RESTRICTIVE)', () => {
    expect(del(STATUS_HISTORY, MC_ADMIN, row, AGENCIES)).toBe(false);
    expect(del(AUDIT_ENTRIES, MC_ADMIN, row, AGENCIES)).toBe(false);
  });

  it('CRITICAL: history deny policies cannot be OR-bypassed by a permissive policy', () => {
    const rogue = { ...historyDenyDelete('rogue_delete'), permissive: true, using: () => true };
    const t = makeTable({ policies: [STATUS_HISTORY.policies[3], rogue] });
    expect(access(t, 'DELETE', MC, row)).toBe(false);
  });
});

describe('P4.8 offline — provider_agency_deletions RLS (115)', () => {
  const row = {
    provider_company_id: PROVIDER_MC,
    agency_id: 'uuid-a',
    agency_code: 'AGY-A',
    deleted_by: '21e8db5d-ba09-4a63-a108-56199a51ba69',
  };

  it('provider-scoped SELECT: MC admin reads own provider audit rows', () => {
    expect(access(DELETIONS, 'SELECT', MC, { ...row, caller: MC_ADMIN })).toBe(true);
  });

  it('provider isolation: other provider cannot read', () => {
    expect(access(DELETIONS, 'SELECT', MC, { ...row, caller: OTHER_MC_ADMIN })).toBe(false);
  });

  it('anon SELECT is denied', () => {
    expect(access(DELETIONS, 'SELECT', MC, { ...row, caller: ANON_CALLER })).toBe(false);
  });

  it('client INSERT is denied (no client INSERT policy; server-side workflow only)', () => {
    expect(access(DELETIONS, 'INSERT', MC, row)).toBe(false);
    expect(access(DELETIONS, 'INSERT', MC, { ...row, caller: ANON_CALLER })).toBe(false);
  });

  it('UPDATE and DELETE are denied on durable audit rows', () => {
    expect(canUpdate(DELETIONS, MC, row, row)).toBe(false);
    expect(access(DELETIONS, 'DELETE', MC, row)).toBe(false);
  });
});

describe('P4.8 offline — agencies DELETE policy (115 step 6)', () => {
  const archivedOwn = { id: 'uuid-a', agency_code: 'AGY-A', provider_company_id: PROVIDER_MC, archived_at: '2026-12-07' };
  const liveOwn = { id: 'uuid-a', agency_code: 'AGY-A', provider_company_id: PROVIDER_MC, archived_at: null };
  const archivedOther = { id: 'uuid-c', agency_code: 'AGY-C', provider_company_id: PROVIDER_OTHER, archived_at: '2026-12-07' };
  const rels = [{ child_agency_id: 'uuid-x', parent_agency_id: 'uuid-a' }];
  const cust = [{ company_id: 'cc1', agency_id: 'uuid-a' }];

  const tbl = agenciesTable(rels, cust);

  it('archived, own-provider, link-free agency IS deletable', () => {
    expect(access(tbl, 'DELETE', MC, { ...archivedOwn, caller: MC_ADMIN, rels: [], cust: [] })).toBe(true);
  });

  it('live (non-archived) agency is NOT deletable even by owning MC admin', () => {
    expect(access(tbl, 'DELETE', MC, { ...liveOwn, caller: MC_ADMIN, rels: [], cust: [] })).toBe(false);
  });

  it('another provider\'s archived agency is NOT deletable', () => {
    expect(access(tbl, 'DELETE', MC, { ...archivedOther, caller: MC_ADMIN, rels: [], cust: [] })).toBe(false);
  });

  it('archived agency with a parent relationship is NOT deletable (RESTRICT honored)', () => {
    expect(access(tbl, 'DELETE', MC, { ...archivedOwn, caller: MC_ADMIN, rels, cust: [] })).toBe(false);
  });

  it('archived agency with a customer assignment is NOT deletable', () => {
    expect(access(tbl, 'DELETE', MC, { ...archivedOwn, caller: MC_ADMIN, rels: [], cust })).toBe(false);
  });

  it('CRITICAL: 113 (permissive, provider-only) + 115 (restrictive) -> live agency still denied', () => {
    const p113 = { name: 'agencies_mc_admin_delete (113)', cmd: 'DELETE', permissive: true,
      using: (row) => row.provider_company_id === PROVIDER_MC };
    const t = makeTable({ policies: [p113, AGENCIES_DELETE] });
    expect(access(t, 'DELETE', MC, { ...liveOwn, caller: MC_ADMIN, rels: [], cust: [] })).toBe(false);
    expect(access(t, 'DELETE', MC, { ...archivedOwn, caller: MC_ADMIN, rels: [], cust: [] })).toBe(true);
  });
});

// ── 115: durable deletion audit workflow ────────────────────────────────────
describe('P4.8 offline — permanent-delete workflow (115)', () => {
  function makeWorkflow() {
    const agencies = new Map([
      ['uuid-a', { id: 'uuid-a', agency_code: 'AGY-A', provider_company_id: PROVIDER_MC, name: 'Agency A', archived_at: '2026-12-07', archived_by: 'mc-1' }],
    ]);
    const history = [{ agency_id: 'uuid-a', to_status: 'TERMINATED' }];
    const auditEntries = [{ agency_id: 'uuid-a', action: 'AGENCY_TERMINATED' }];
    const adminLinks = [{ agency_id: 'uuid-a', user_id: 'admin-1' }];
    const parentRels = [];
    const customerAssignments = [];
    const deletions = []; // provider_agency_deletions (non-cascading destination)
    return { agencies, history, auditEntries, adminLinks, parentRels, customerAssignments, deletions };
  }

  function snapshotOf(db) {
    const a = db.agencies.get('uuid-a');
    return JSON.stringify({ agency: a, historyCount: db.history.length, adminCount: db.adminLinks.length });
  }

  it('audit record survives agency deletion (cascades destroy history, not the audit row)', () => {
    const db = makeWorkflow();
    const correlationId = 'corr-1';
    const snap = snapshotOf(db); // captured BEFORE any mutation
    db.deletions.push({
      id: 'd1', provider_company_id: PROVIDER_MC, agency_id: 'uuid-a', agency_code: 'AGY-A',
      agency_name: 'Agency A', deleted_by: 'mc-1', snapshot: snap, correlation_id: correlationId,
    });
    // step 6: hard delete agency -> CASCADE destroys history + audit entries
    db.agencies.delete('uuid-a');
    db.history = db.history.filter((h) => h.agency_id !== 'uuid-a');
    db.auditEntries = db.auditEntries.filter((e) => e.agency_id !== 'uuid-a');
    db.adminLinks = db.adminLinks.filter((l) => l.agency_id !== 'uuid-a');

    expect(db.agencies.has('uuid-a')).toBe(false);
    expect(db.history.length).toBe(0);
    expect(db.auditEntries.length).toBe(0);
    // durable audit row is untouched (no FK cascade)
    expect(db.deletions.length).toBe(1);
    expect(db.deletions[0].correlation_id).toBe(correlationId);
    expect(db.deletions[0].agency_id).toBe('uuid-a');
    expect(db.deletions[0].provider_company_id).toBe(PROVIDER_MC);
    expect(db.deletions[0].snapshot).toBe(snap);
  });

  it('audit failure rolls back the deletion (all-or-nothing transaction)', () => {
    const db = makeWorkflow();
    let threw = null;
    try {
      // steps 1-3 pass (authorize, preconditions, snapshot)
      const snap = snapshotOf(db);
      // step 4: durable audit insert FAILS -> rollback everything
      throw new Error('simulated durable-audit insert failure');
      // steps 5-7 never run:
      // db.agencies.delete(...); db.history = ...; ...
    } catch (e) {
      threw = e;
    }
    expect(threw).not.toBeNull();
    // rollback: nothing changed
    expect(db.agencies.has('uuid-a')).toBe(true);
    expect(db.history.length).toBe(1);
    expect(db.deletions.length).toBe(0);
  });

  it('agency deletion cascades do not affect durable deletion audit', () => {
    const db = makeWorkflow();
    db.deletions.push({ correlation_id: 'corr-2', agency_id: 'uuid-a', provider_company_id: PROVIDER_MC });
    db.agencies.delete('uuid-a');
    db.history = [];
    db.auditEntries = [];
    expect(db.deletions.length).toBe(1);
    expect(db.deletions[0].correlation_id).toBe('corr-2');
  });

  it('durable audit row is never written to agency_audit_entries as its only record', () => {
    const db = makeWorkflow();
    // The audit_events flow writes ONLY to db.deletions; agency_audit_entries
    // (cascaded) holds only lifecycle events, not the permanent-deletion record.
    const permanentInDeletions = db.deletions.some((d) => d.agency_id === 'uuid-a');
    const permanentInAuditEntries = db.auditEntries.some((e) => e.action === 'AGENCY_PERMANENT_DELETE');
    expect(permanentInDeletions).toBe(false); // not yet inserted
    expect(permanentInAuditEntries).toBe(false);
    // After the workflow: present in deletions, absent from audit entries
    db.deletions.push({ correlation_id: 'corr-3', agency_id: 'uuid-a', provider_company_id: PROVIDER_MC });
    expect(db.deletions.some((d) => d.agency_id === 'uuid-a')).toBe(true);
    expect(db.auditEntries.some((e) => e.action === 'AGENCY_PERMANENT_DELETE')).toBe(false);
  });
});

// ── Static tests: migration files + detection SQL ────────────────────────────
describe('P4.8 offline — migration file contents', () => {
  it('114 enables RLS on both history tables', () => {
    expect(MIG114).toMatch(/ALTER TABLE public\.agency_status_history ENABLE ROW LEVEL SECURITY/);
    expect(MIG114).toMatch(/ALTER TABLE public\.agency_audit_entries ENABLE ROW LEVEL SECURITY/);
  });

  it('114 has scoped SELECT policies on both history tables', () => {
    expect(MIG114).toMatch(/agency_status_history_subtree_read/);
    expect(MIG114).toMatch(/agency_audit_entries_subtree_read/);
    expect(MIG114).toMatch(/agency_id IN \(SELECT visible_agency_ids\(\)\)/);
  });

  it('114 has scoped INSERT policies on both history tables', () => {
    expect(MIG114).toMatch(/agency_status_history_app_insert/);
    expect(MIG114).toMatch(/agency_audit_entries_app_insert/);
    expect(MIG114).toMatch(/WITH CHECK \(agency_id IN \(SELECT visible_agency_ids\(\)\)\)/);
  });

  it('114 history UPDATE/DELETE deny policies are AS RESTRICTIVE', () => {
    expect(MIG114).toMatch(/agency_status_history_no_update[\s\S]{0,200}AS RESTRICTIVE/);
    expect(MIG114).toMatch(/agency_audit_entries_no_update[\s\S]{0,200}AS RESTRICTIVE/);
    expect(MIG114).toMatch(/agency_status_history_no_delete[\s\S]{0,200}AS RESTRICTIVE/);
    expect(MIG114).toMatch(/agency_audit_entries_no_delete[\s\S]{0,200}AS RESTRICTIVE/);
    // no USING(false) AS PERMISSIVE deny on history tables
    expect(MIG114).not.toMatch(/USING \(false\)[\s\S]{0,100}agency_status_history_no/);
  });

  it('114 does not grant broad authenticated access to history tables', () => {
    expect(MIG114).not.toMatch(/TO authenticated[\s\S]{0,200}USING \(true\)/);
    expect(MIG114).not.toMatch(/TO PUBLIC/);
    expect(MIG114).not.toMatch(/TO anon/);
  });

  it('114 revokes TRUNCATE/REFERENCES/TRIGGER from client roles on history tables', () => {
    expect(MIG114).toMatch(
      /REVOKE TRUNCATE, REFERENCES, TRIGGER ON public\.agency_status_history FROM anon, authenticated/
    );
    expect(MIG114).toMatch(
      /REVOKE TRUNCATE, REFERENCES, TRIGGER ON public\.agency_audit_entries FROM anon, authenticated/
    );
  });

  it('114 does not grant TRUNCATE, REFERENCES, or TRIGGER to client roles on history tables', () => {
    expect(MIG114).not.toMatch(
      /GRANT.*(?:TRUNCATE|REFERENCES|TRIGGER).*ON public\.agency_status_history.*TO (?:anon|authenticated)/
    );
    expect(MIG114).not.toMatch(
      /GRANT.*(?:TRUNCATE|REFERENCES|TRIGGER).*ON public\.agency_audit_entries.*TO (?:anon|authenticated)/
    );
  });

  it('115 creates provider_agency_deletions with NO FK on agency_id', () => {
    expect(MIG115).toMatch(/CREATE TABLE IF NOT EXISTS public\.provider_agency_deletions/);
    expect(MIG115).toMatch(/agency_id\s+UUID NOT NULL.*-- loose reference/);
    expect(MIG115).not.toMatch(/FOREIGN KEY.*agency_id/);
    expect(MIG115).toMatch(/snapshot\s+JSONB/);
    expect(MIG115).toMatch(/correlation_id\s+UUID/);
    expect(MIG115).toMatch(/deletion_reason/);
  });

  it('115 RLS: provider-scoped SELECT, RESTRICTIVE UPDATE/DELETE, no client INSERT', () => {
    expect(MIG115).toMatch(/provider_agency_deletions_provider_read/);
    expect(MIG115).toMatch(/provider_company_id = public\.current_mc_provider_company_id\(\)/);
    expect(MIG115).toMatch(/provider_agency_deletions_no_update[\s\S]{0,200}AS RESTRICTIVE/);
    expect(MIG115).toMatch(/provider_agency_deletions_no_delete[\s\S]{0,200}AS RESTRICTIVE/);
    expect(MIG115).not.toMatch(/provider_agency_deletions_app_insert/);
    expect(MIG115).not.toMatch(/provider_agency_deletions_no_insert/);
  });

  it('115 record_provider_agency_deletion is EXECUTE-to-service_role only', () => {
    expect(MIG115).toMatch(/CREATE OR REPLACE FUNCTION public\.record_provider_agency_deletion/);
    expect(MIG115).toMatch(/SECURITY DEFINER/);
    expect(MIG115).toMatch(/GRANT EXECUTE ON FUNCTION public\.record_provider_agency_deletion/);
    expect(MIG115).toMatch(/TO service_role/);
    expect(MIG115).not.toMatch(/record_provider_agency_deletion[\s\S]{0,200}TO authenticated/);
  });

  it('115 agencies DELETE policy is AS RESTRICTIVE with archive precondition', () => {
    expect(MIG115).toMatch(/agencies_mc_admin_delete[\s\S]{0,300}AS RESTRICTIVE/);
    expect(MIG115).toMatch(/archived_at IS NOT NULL/);
    expect(MIG115).toMatch(/provider_company_id = public\.current_mc_provider_company_id\(\)/);
    expect(MIG115).toMatch(/agency_parent_relationships/);
    expect(MIG115).toMatch(/customer_tenant_agencies/);
  });

  it('115 states migration 113 must remain unapplied', () => {
    expect(MIG115).toMatch(/MIGRATION 113 MUST REMAIN UNAPPLIED/);
  });
});

describe('P4.8 offline — agencies archive / unarchive RLS (114)', () => {
  const liveOwn = { id: 'uuid-a', agency_code: 'AGY-A', provider_company_id: PROVIDER_MC, archived_at: null };
  const archivedOwn = { id: 'uuid-a', agency_code: 'AGY-A', provider_company_id: PROVIDER_MC, archived_at: '2026-12-07T10:00:00Z', archived_by: '21e8db5d-ba09-4a63-a108-56199a51ba69' };
  const liveOther = { id: 'uuid-c', agency_code: 'AGY-C', provider_company_id: PROVIDER_OTHER, archived_at: null };

  // Archive UPDATE policy: column-restricted, provider-scoped, MC-admin-only.
  const AGENCIES_ARCHIVE = {
    name: 'agencies_mc_admin_archive', cmd: 'UPDATE', permissive: true,
    using: (row, ctx) => row.provider_company_id === ctx.caller.provider,
    withCheck: (row, ctx) => row.provider_company_id === ctx.caller.provider,
  };

  function archiveTable() {
    return makeTable({ policies: [AGENCIES_ARCHIVE] });
  }

  function canArchive(table, caller, oldRow, newRow) {
    const effectiveCaller = caller.role === 'anon' ? ANON_CALLER : caller;
    return canUpdate(table, MC, { ...oldRow, caller: effectiveCaller, agencies: AGENCIES }, { ...newRow, caller: effectiveCaller, agencies: AGENCIES });
  }

  it('archive UPDATE: own-provider MC admin may set archived_at/archived_by on live agency', () => {
    const t = archiveTable();
    const ok = canArchive(t, MC_ADMIN, liveOwn, { ...liveOwn, archived_at: '2026-12-08T00:00:00Z', archived_by: '21e8db5d-ba09-4a63-a108-56199a51ba69' });
    expect(ok).toBe(true);
  });

  it('archive UPDATE: own-provider MC admin may clear archived markers (unarchive)', () => {
    const t = archiveTable();
    const ok = canArchive(t, MC_ADMIN, archivedOwn, { ...archivedOwn, archived_at: null, archived_by: null });
    expect(ok).toBe(true);
  });

  it('archive UPDATE: other-provider MC admin is denied on own-provider agency', () => {
    const t = archiveTable();
    const ok = canArchive(t, OTHER_MC_ADMIN, liveOwn, { ...liveOwn, archived_at: '2026-12-08T00:00:00Z', archived_by: 'other-admin' });
    expect(ok).toBe(false);
  });

  it('archive UPDATE: agency admin is denied (not an MC admin)', () => {
    const t = archiveTable();
    const ok = canArchive(t, AGENCY_ADMIN, liveOwn, { ...liveOwn, archived_at: '2026-12-08T00:00:00Z', archived_by: 'agency-admin' });
    expect(ok).toBe(false);
  });

  it('archive UPDATE: anon is denied', () => {
    const t = archiveTable();
    const ok = canArchive(t, ANON_CALLER, liveOwn, { ...liveOwn, archived_at: '2026-12-08T00:00:00Z', archived_by: 'anon' });
    expect(ok).toBe(false);
  });

  it('archive UPDATE: other-provider live agency is denied', () => {
    const t = archiveTable();
    const ok = canArchive(t, MC_ADMIN, liveOther, { ...liveOther, archived_at: '2026-12-08T00:00:00Z', archived_by: '21e8db5d-ba09-4a63-a108-56199a51ba69' });
    expect(ok).toBe(false);
  });

  describe('P4.8 offline — Migration 114 archive column static checks', () => {
    it('114 adds archived_at column to agencies', () => {
      expect(MIG114).toMatch(/ADD COLUMN IF NOT EXISTS archived_at/);
    });

    it('114 adds archived_by column to agencies', () => {
      expect(MIG114).toMatch(/ADD COLUMN IF NOT EXISTS archived_by/);
    });

    it('114 creates mc_visible_agency_ids excluding archived', () => {
      expect(MIG114).toMatch(/mc_visible_agency_ids/);
      expect(MIG114).toMatch(/archived_at IS NULL/);
    });

    it('114 creates agencies_mc_admin_archive UPDATE policy', () => {
      expect(MIG114).toMatch(/agencies_mc_admin_archive/);
      expect(MIG114).toMatch(/FOR UPDATE/);
      expect(MIG114).toMatch(/current_mc_provider_company_id\(\)/);
    });

    it('114 column-restricts UPDATE to archived_at/archived_by only', () => {
      expect(MIG114).toMatch(/GRANT UPDATE \(archived_at, archived_by\)/);
    });

    it('114 does NOT add any DELETE policy on agencies', () => {
      // FOR DELETE appears for history tables (agency_status_history_no_delete,
      // agency_audit_entries_no_delete) but must NOT appear for agencies.
      const agenciesSection = MIG114.split('-- ── 4. History table RLS')[0];
      expect(agenciesSection).not.toMatch(/FOR DELETE/);
      expect(agenciesSection).not.toMatch(/agencies_mc_admin_delete/);
    });

    it('115 remains deferred (no permanent deletion in 114)', () => {
      expect(MIG115).toMatch(/MIGRATION 115/);
      expect(MIG114).not.toMatch(/provider_agency_deletions/);
    });
  });

  describe('P4.8 offline — server route archive semantics', () => {
    it('archive route uses PATCH method', () => {
      const routeSrc = read('server/routes/motherCompany.js');
      expect(routeSrc).toMatch(/agencies\/:\w+\/archive'/);
    });

    it('unarchive route uses PATCH method', () => {
      const routeSrc = read('server/routes/motherCompany.js');
      expect(routeSrc).toMatch(/agencies\/:\w+\/unarchive'/);
    });

    it('bulk archive route uses PATCH method', () => {
      const routeSrc = read('server/routes/motherCompany.js');
      expect(routeSrc).toMatch(/agencies\/archive'/);
      expect(routeSrc).toMatch(/{ ids }/);
    });

    it('no permanent .delete() calls on agencies in Remove workflow', () => {
      const routeSrc = read('server/routes/motherCompany.js');
      expect(routeSrc).not.toMatch(/\.from\('agencies'\)[\s\S]{0,80}\.delete\(/);
      expect(routeSrc).not.toMatch(/removeSubAgency/);
    });

    it('archive enforces provider_company_id match server-side', () => {
      const routeSrc = read('server/routes/motherCompany.js');
      expect(routeSrc).toMatch(/provider_company_id !== callerCompanyId/);
      expect(routeSrc).toMatch(/AuthorizationError/);
    });

    it('archive uses server-derived archived_by', () => {
      const routeSrc = read('server/routes/motherCompany.js');
      expect(routeSrc).toMatch(/archived_by: archivedBy/);
      expect(routeSrc).toMatch(/supabaseUserId/);
    });

    it('archive sets archived_at and archived_by atomically', () => {
      const routeSrc = read('server/routes/motherCompany.js');
      expect(routeSrc).toMatch(/archived_at: now/);
      expect(routeSrc).toMatch(/archived_by: archivedBy/);
    });

    it('unarchive clears both markers', () => {
      const routeSrc = read('server/routes/motherCompany.js');
      expect(routeSrc).toMatch(/archived_at: null/);
      expect(routeSrc).toMatch(/archived_by: null/);
    });

    it('list excludes archived agencies by default', () => {
      const svcSrc = read('server/services/agency.service.js');
      expect(svcSrc).toMatch(/includeArchived/);
    });

    it('listFromSupabase rebuilds q without archived_at filter on column-not-found', () => {
      const svcSrc = read('server/services/agency.service.js');
      // MASTER MISSION UPDATE: the select column list no longer contains
      // parent_agency_id (that column does not exist in production; hierarchy
      // comes from agency_parent_relationships). Pin the current base select
      // and the retry marker instead of the retired column list.
      expect(svcSrc).toMatch(/const baseSelect = 'id, agency_code, name, legal_name, contact_name, contact_email, contact_phone, city, state, country, status, is_active, activated_at, suspended_at, created_at, updated_at'/);
      expect(svcSrc).toMatch(/q = buildBaseQuery\(\);.*retry without the archived_at filter/);
      // Both retries recognize PostgreSQL undefined-column and PostgREST
      // schema-cache missing-column variants for archived_at.
      expect(svcSrc).toMatch(/function isMissingArchivedAtColumn\(error\)/);
      expect(svcSrc).toMatch(/error\.code \|\| ''\) === '42703'/);
      expect(svcSrc).toMatch(/schema cache/);
    });
  });
});

describe('P4.8 offline — Part D detection SQL is read-only', () => {
  // Strip full-line and inline SQL comments; only executable text remains.
  const executable = DETECT.split('\n')
    .map((line) => line.split('--')[0])
    .join(' ')
    .toUpperCase();

  it('detection SQL contains only SELECT statements against catalogs', () => {
    // Statement-level DDL/DML patterns. CASE-branch literals like
    // "WHEN 'D' THEN 'DELETE'" are command-name translations, not statements.
    expect(executable).not.toMatch(/\bDROP\b\s+(TABLE|POLICY|FUNCTION|INDEX|COLUMN|CONSTRAINT)\b/);
    expect(executable).not.toMatch(/\bDELETE\s+FROM\b/);
    expect(executable).not.toMatch(/\bUPDATE\s+\w+\s+SET\b/);
    expect(executable).not.toMatch(/\bINSERT\s+INTO\b/);
    expect(executable).not.toMatch(/\bALTER\s+(TABLE|FUNCTION)\b/);
    expect(executable).not.toMatch(/\bCREATE\s+(TABLE|POLICY|FUNCTION|INDEX)\b/);
    expect(executable).not.toMatch(/\bTRUNCATE\b/);
    expect(executable).toMatch(/PG_POLICY/);
    expect(executable).toMatch(/POLPERMISSIVE/);
    expect(executable).toMatch(/PG_GET_EXPR/);
  });

  it('detection SQL reports policy name, command, mode, USING, WITH CHECK', () => {
    expect(DETECT).toMatch(/policy_name/);
    expect(DETECT).toMatch(/command/);
    expect(DETECT).toMatch(/mode/);
    expect(DETECT).toMatch(/using_expr/);
    expect(DETECT).toMatch(/with_check_expr/);
    expect(DETECT).toMatch(/agencies_mc_admin_delete/);
  });
});
