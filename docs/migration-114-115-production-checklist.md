# MIGRATIONS 114 & 115 — PHASE 4.8 PRODUCTION EXECUTION CHECKLIST

**Target files:**
- `supabase/migrations/114_mc_agency_archive_retention.sql` (corrected, Phase 4.8)
- `supabase/migrations/115_mc_agency_permanent_delete.sql` (corrected, Phase 4.8)
- Detection SQL: `supabase/113_live_state_detection.sql` (read-only)
- Regression tests: `tests/mc-history-rls-and-deletion-audit.test.js` (offline, 37 tests)

> **AUTHORIZATION GATE**: do not run any step below without the project
> owner's explicit go-ahead. Record who authorized, when, and in which
> environment (production vs staging) at the bottom of this document.
>
> STRICT SAFETY (Phase 4.8):
> - No production SQL execution without owner approval.
> - No migration deployment without owner approval.
> - No actual agency deletion.
> - No FK modifications.
> - No SQLite changes.
> - No release/tag/push. Preserve v1.2.13.
> - No service-role credential exposure to Electron/Desktop.

---

## STEP 0 — Pre-flight (read-only, ~10 min)

Run each query in the **Supabase SQL Editor** connected to the target project.
Every step states the expected result. STOP and investigate if any check fails.

### 0.1 Confirm you are on the intended project
```sql
SELECT current_database(), version();
```
Expected: the intended Supabase Postgres (staging first; production only after
staging success), version ≥ 15.

### 0.2 Inspect live RLS state (public.agencies + history tables)
```sql
SELECT relname, relrowsecurity, relforcerowsecurity
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public'
   AND relname IN ('agencies','agency_status_history','agency_audit_entries');
```
**Actual production evidence (B.1):** `relrowsecurity = true`, `relforcerowsecurity = false` for all three tables (`agencies`, `agency_audit_entries`, `agency_status_history`).
**Note:** RLS is already enabled on both history tables — `ENABLE ROW LEVEL SECURITY` in migration 114 is idempotent and safe.

### 0.3 Inspect the live grants on history tables
```sql
SELECT grantee, privilege_type
  FROM information_schema.role_table_grants
 WHERE table_schema = 'public'
   AND table_name IN ('agency_status_history','agency_audit_entries')
 ORDER BY table_name, grantee, privilege_type;
```
**Actual production evidence (B.2/B.3):** `anon`, `authenticated`, and `service_role` each hold `SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER` on both history tables. `TRUNCATE`, `REFERENCES`, and `TRIGGER` are NOT mediated by RLS — migration 114 revokes `TRUNCATE, REFERENCES, TRIGGER` from `anon` and `authenticated` (see section 5b). `service_role` retains TRIGGER and is NOT revoked. Neither role has `CREATE` privilege on `public` schema. No existing triggers found on either history table.

### 0.3b Inspect live policies on history tables
```sql
SELECT tablename, policyname, cmd, roles,
       pg_get_expr(polqual, polrelid) AS using_expr,
       pg_get_expr(polwithcheck, polrelid) AS with_check_expr
  FROM pg_policy
  JOIN pg_class  ON pg_class.oid  = polrelid
  JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
 WHERE pg_namespace.nspname = 'public'
   AND pg_class.relname IN ('agency_status_history','agency_audit_entries')
 ORDER BY tablename, policyname, cmd;
```
**Actual production evidence (B.3):** ZERO policies on both history tables. Migration 114 will add `_subtree_read` (SELECT), `_app_insert` (INSERT), `_no_update` (UPDATE), `_no_delete` (DELETE) per table.

### 0.4 Verify migration 113 is absent (live-state detection, Part D)
Run `supabase/113_live_state_detection.sql` (read-only — it only queries catalogs; it drops/modifies nothing).

**Actual production evidence (B.4):** ZERO rows for `agencies_mc_admin_delete` on `public.agencies`. Migration 113 is NOT applied.

### 0.5 Map history-table readers/writers (application code)
Confirm the current access paths (no code change in this phase):
- Readers of `agency_status_history` / `agency_audit_entries` via Supabase:
  - `statusHistoryFromSupabase()` (agency.service.js:489) — user-scoped client
    or service-role client passed by the MC route (motherCompany.js:135).
  - `mc_set_agency_status` / `mc_create_agency` RPCs (migration 104/105) —
    service_role, bypass RLS.
- Writers via client path: `changeStatusSupabaseFirst()` inserts history via
  `getSupabaseClient()` (best-effort; warn-only on failure today).
- Cloud-to-local sync worker (`supabase.service.js:getClient()`) — service_role,
  bypasses RLS.
No broad authenticated access should be introduced.

### 0.6 Re-introspect FK relationships (read-only)
```sql
SELECT conname, confdeltype, confrelid::regclass AS fk_table
  FROM pg_constraint
 WHERE conrelid = 'public.agencies'::regclass
    OR confrelid = 'public.agencies'::regclass;
```
**Actual production evidence (B.5):** `agency_status_history`, `agency_audit_entries`, `agency_administrators` → `ON DELETE CASCADE`; `agency_parent_relationships`, `customer_tenant_agencies` → `ON DELETE RESTRICT`; additional `profiles_agency_id_fkey` references `agencies` with `NO ACTION`. **Do not modify any FK.**

### 0.6b Check archive columns, indexes, and functions (read-only)
```sql
-- Archive columns
SELECT column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND table_name = 'agencies'
   AND column_name IN ('archived_at','archived_by');

-- Archive-related indexes
SELECT indexname, indexdef
  FROM pg_indexes
 WHERE schemaname = 'public'
   AND tablename = 'agencies'
   AND indexdef LIKE '%archived%';

-- Archive-related functions
SELECT proname, pg_get_function_identity_arguments(oid) AS args
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND proname IN ('agency_is_archived','mc_visible_agency_ids');
```
**Actual production evidence (B.6):** ZERO archive columns, ZERO archive-related indexes, ZERO archive functions (`agency_is_archived`, `mc_visible_agency_ids`) present. Migration 114 will create them.

### 0.6c Verify guard-function dependencies exist (read-only)
```sql
SELECT proname, pg_get_function_result(oid) AS result_type,
       pg_get_function_identity_arguments(oid) AS args,
       pg_get_functiondef(oid) AS definition
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND proname IN ('visible_agency_ids','current_mc_provider_company_id');
```
**Actual production evidence:** Both functions exist. `visible_agency_ids()` returns `SETOF uuid`; `current_mc_provider_company_id()` returns `text`. Both are `SECURITY DEFINER`, owned by `postgres`, with `EXECUTE` granted to `authenticated` and `service_role` (not `anon`).
**Residual risk:** `search_path` setting and full function body not yet reviewed for both functions — record as residual risk, not a blocker for migration 114 apply (guard only checks existence).


### 0.8 Confirm migration source files are the reviewed versions
Verify file hashes match the reviewed copies in the repo:
- `supabase/migrations/114_mc_agency_archive_retention.sql`
- `supabase/migrations/115_mc_agency_permanent_delete.sql`
Do not execute any file whose content differs from the reviewed version.

---

## STEP 1 — Backup point

Capture a logical snapshot of the tables 114/115 touch:
```sql
CREATE TABLE IF NOT EXISTS _backup_2026_12_07_agency_status_history AS
  SELECT * FROM agency_status_history;
CREATE TABLE IF NOT EXISTS _backup_2026_12_07_agency_audit_entries AS
  SELECT * FROM agency_audit_entries;
CREATE TABLE IF NOT EXISTS _backup_2026_12_07_agencies AS
  SELECT * FROM agencies;
```
(If the project forbids creating tables in production, export CSV via the
Supabase dashboard Table editor instead.)

---

## STEP 2 — Apply corrected migration 114 (EXPLICIT APPROVAL REQUIRED)

> **APPROVAL GATE G1**: Migration 114 may only be applied after the project
> owner explicitly approves, in writing, applying 114 to this environment.
> Record the approval below.

Paste the ENTIRE contents of
`supabase/migrations/114_mc_agency_archive_retention.sql`
(`BEGIN; … COMMIT;` block) into the SQL Editor and run.

- The script is idempotent and transactional: on any error everything rolls back.
- It enables RLS on both history tables and adds SELECT / INSERT policies plus
  AS RESTRICTIVE UPDATE/DELETE deny policies.
- No FK, column, or archive semantics are changed beyond what the earlier 114
  proposal already defined (archived_at/archived_by markers retained).

---

## STEP 3 — Post-apply verification for 114 (run ALL of these)

### 3.1 RLS enabled
```sql
SELECT relname, relrowsecurity FROM pg_class
 WHERE relname IN ('agency_status_history','agency_audit_entries');
```
Expected: `true` × 2.

### 3.2 Policies present and composition-safe
```sql
SELECT tablename, policyname, cmd FROM pg_policies
 WHERE tablename IN ('agency_status_history','agency_audit_entries')
 ORDER BY 1, 2;
```
Expected per table: `_subtree_read` (SELECT), `_app_insert` (INSERT),
`_no_update` (UPDATE), `_no_delete` (DELETE).

```sql
SELECT polname, polcmd, polpermissive FROM pg_policy
 WHERE polrelid IN ('agency_status_history'::regclass,'agency_audit_entries'::regclass)
   AND polcmd IN ('w','d');
```
Expected: `polpermissive = false` (AS RESTRICTIVE) for all UPDATE/DELETE policies.

### 3.3 History UI/API still works
- As the Mother Company admin (real JWT via the app), open an agency detail
  page and confirm the status-history tab loads rows for that agency.
- Confirm an agency admin can read history for their own agency and cannot
  read another provider's agency history (provider isolation).
- Confirm the agency list and status-change routes still return 200 (the v1.2.13
  listing fix uses the resolved client; RLS must not break reads).

### 3.4 Client write denial smoke test (authenticated JWT)
- INSERT into agency_status_history for an out-of-scope agency_id → rejected.
- UPDATE/DELETE on any history row → rejected.
- anon → 0 rows / denied on both tables.

---

## STEP 4 — Migration 115: DEFERRED

> **APPROVAL GATE G2**: Migration 115 is DEFERRED until permanent deletion is
> genuinely needed. Do NOT apply 115 at this time. Revisit only when the owner
> approves a permanent-deletion workflow.

When 115 is eventually needed, it creates `public.provider_agency_deletions`
(NO FK to agencies — survives agency deletion), provider-scoped SELECT, AS
RESTRICTIVE UPDATE/DELETE deny, no client INSERT policy, and the
`record_provider_agency_deletion()` function (EXECUTE to service_role only).

---

## STEP 5 — Durable audit survival verification (isolated scratch data)

When 115 is applied (future), verify on isolated scratch data only:
1. Insert a `provider_agency_deletions` row for a scratch agency via the
   server-side workflow (service_role).
2. Delete the scratch agency (server-side, permanent-delete transaction).
3. Confirm the `provider_agency_deletions` row still exists after the agency
   is gone (no FK cascade).
4. Confirm `agency_status_history` / `agency_audit_entries` rows for that
   agency were cascade-destroyed (intentional — they are not the permanent record).
5. Confirm the audit row is readable by the MC admin of that provider and
   invisible to other providers.

Never run this against production agency data.

---

## STEP 6 — Rollback plan

- 114 rollback: restore the pre-114 state by running the ROLLBACK block at the
  bottom of the 114 migration (drops the new policies, disables RLS on the two
  history tables, drops archive columns/functions). Data is untouched.
- 115 rollback: drop the `provider_agency_deletions` table, function, policies,
  and the agencies DELETE policy. Rows already deleted before rollback are NOT
  recoverable from the migration — the STEP 1 backup is the only recovery.
- No rollback restores a deleted agency; backups are the only recovery.

---

## EXECUTION LOG (fill in at run time)

| Field | Value |
|---|---|
| Environment (staging/production) | |
| Authorized by (G1 for 114) | |
| G1 approval date / time | |
| Executed by / when | |
| STEP 0 checks all PASS? Y/N | |
| Backup timestamp / location | |
| STEP 2 result (114 applied?) | |
| STEP 3.1–3.4 results | |
| 115 applied? (should be NO — deferred) | |
| STEP 5 scratch-data verification result | |
| Backup tables removed | |

---

## OWNER APPROVAL GATES (summary)

| Gate | Decision point | Required before |
|---|---|---|
| G1 | Apply corrected migration 114 to this environment | STEP 2 |
| G2 | Apply migration 115 (permanent deletion) | Never at this phase; deferred |
| — | Any actual agency deletion | Never in this phase |
| — | Any production SQL / migration deployment | Owner explicit approval |

**STOP before any production change.** This phase is review, implementation in
the working tree, and testing only. No production deployment.
