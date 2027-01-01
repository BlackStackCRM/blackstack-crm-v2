# M13 Production Migration Review — READ-ONLY REPORT

## 1. Specialist Agents
`.kilo/agent/` directory does not exist (checked in both `D:\Work\Projects\blackstack\.kilo` and `D:\Work\Projects\blackstack\CB CRM V2\blackstack-crm-v2\.kilo`). No specialist agent instruction files are installed. Review performed directly against source/migration evidence. No agents claimed to have executed.

## 2. Migration file & checksum
- File: `supabase/migrations/20261231123400_phase1h_customer_legal_address.sql`
- SHA256: `9972A4663EDACACE93B55FE1330326FEADA01909DB214FEE00F502FD89423786`
- Size: 91 lines. No down-migration file present (comment claims reversibility but no drop-column script exists).

## 3. Exact SQL changes proposed
1. `ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS legal_name text, address text, city text, state text, country text DEFAULT 'India', pincode text;` — additive, nullable, non-breaking. `DEFAULT 'India'` on `country` only applies to new rows; existing rows receive `NULL` (Postgres default does not backfill). Note: `country` is nullable despite DEFAULT, so existing rows = NULL. This is acceptable but means read-back must coalesce (backend already does `coalesce(nullif(btrim(...),''),'India')`).

2. `CREATE OR REPLACE FUNCTION public.mc_create_customer(...)` with 6 new trailing params (p_legal_name, p_address, p_city, p_state, p_country, p_pincode), all with DEFAULT NULL (p_country DEFAULT 'India'). Backward compatible with original 4-arg calls. Inserts into the new columns via `nullif(btrim(coalesce(...,'')),'')`. Returns extended JSONB including legal_name/address/city/state/country/pincode.

3. `REVOKE ALL ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;` — mirrors migration 120 privilege pattern.

## 4. Production compatibility
- Additive columns: no existing rows affected; no constraint violations; no data migration required.
- Original 4-arg `mc_create_customer` signature superseded by 10-arg signature with defaults — backward compatible for any caller still using 4 args. However, production callers using `mc_create_customer(text,uuid,text,text)` will resolve to the new 10-arg function (Postgres picks by arity/default). Verified: migration 120 had 4-arg; Phase 1H has 10-arg with defaults — CREATE OR REPLACE will succeed because signature differs in arity but defaults allow overload resolution. No conflict.
- `companies` table currently has only `id, name, status, created_at, updated_at` (migration 120). New columns are nullable → no NOT NULL backfill needed.
- Existing `companies_subtree_read/update/insert` RLS policies are column-agnostic (use `visible_company_ids()`); new columns inherit visibility automatically. No policy change required.
- `mc_set_customer_access` updates only `status` — unaffected.
- `mc_reassign_customer` unaffected.
- Edge Function `provision-agency-admin/core.ts` conditionally includes legal/address in customer-tenant upsert — compatible with new columns (no breakage if migration not yet applied, since fields are only included when provided and columns may not exist; note: if Edge runs before migration applied, upsert of unknown columns would fail — deploy Edge only after migration).

## 5. Security review
- RLS: new columns on `companies` are governed by existing `companies_subtree_read` (SELECT via `visible_company_ids()`). No new policy needed; no exposure beyond existing tenant scope.
- Function privileges: REVOKE from PUBLIC/anon/authenticated, GRANT to service_role only — consistent with migration 120. No escalation.
- `mc_create_customer` remains SECURITY DEFINER with `search_path = public, pg_temp` — safe.
- Duplicate identity handling: existing duplicate-name check (23505) retained; no change to Auth.
- No cross-account isolation regression: new columns are just data fields; access control unchanged.
- `country` DEFAULT 'India' is a display default, not a security boundary.

## 6. Existing-data preservation
- ALTER ADD COLUMN is additive; no row modification, no deletion.
- `default` company ("BlackStack Mother Company") and Brave Info Tech company row unaffected.
- `agencies`, `agency_parent_relationships`, `customer_tenant_agencies`, `customer_tenant_agency_history` untouched.
- No UPDATE/DELETE in migration.

## 7. Testing
Executed (this session):
- Vitest: 940 passed / 254 skipped / 0 failed (includes 17 new Phase 1H contract tests).
- Electron E2E: 8 passed / 3 skipped (DA/SA/CT credentials absent) / 0 failed.
Static analysis only:
- Migration SQL reviewed manually (no live DB execution — read-only constraint; no TEST project available).
- RLS policy review via migration 120 source (no live RLS test execution against production).
- No migration dry-run executed (production DDL forbidden by safety restrictions).

## 8. Risks and required corrections
1. No down-migration file exists despite comment claiming reversibility. Recommend adding `20261231123400_phase1h_customer_legal_address_down.sql` with `ALTER TABLE ... DROP COLUMN` for rollback safety.
2. `country` DEFAULT 'India' does not backfill existing rows (NULL). Backend coalesces to 'India' on read/write, so functionally fine, but direct DB queries see NULL for legacy rows. Document or backfill with `UPDATE companies SET country='India' WHERE country IS NULL` if desired (optional, not required).
3. Edge Function must be deployed AFTER migration is applied (upsert of new columns against pre-migration schema would fail). Sequence: migration → Edge deploy → backend deploy.
4. `mc_create_customer` 10-arg signature: verify no other overload conflicts in production (migration 104 had 4-arg; CREATE OR REPLACE replaces). Confirm no stale 4-arg callers in deployed Edge/backend.
5. No live RLS test executed — recommend running RLS tests in a TEST project before production apply.

## 9. Final recommendation
**APPROVE WITH CONDITIONS**

Conditions:
1. Add a down-migration file (drop columns) before production apply.
2. Apply migration in a TEST project first and run RLS + integration tests.
3. Deploy sequence: migration → Edge Function → backend → frontend.
4. Obtain explicit operator authorization before any production DDL.
5. Do not apply until genuine production identities are available (Mission 13 gate).

No production writes, DDL, or data changes were performed during this review.
