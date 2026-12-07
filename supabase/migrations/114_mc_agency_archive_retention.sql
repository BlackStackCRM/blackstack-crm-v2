-- ============================================================================
-- MIGRATION 114 (CORRECTED — PHASE 4.8) — Agency archive + history table RLS
--
-- CONTEXT (Phase 4.7 findings)
--   * 005/006 create agency_status_history and agency_audit_entries with ON
--     DELETE CASCADE from agencies and NEVER enable RLS. An RLS-disabled table
--     is wide open to any client that holds table privileges.
--   * The earlier 114 proposal enabled RLS on the two history tables and added
--     DELETE-deny policies but added NO SELECT policy. With RLS enabled and no
--     SELECT policy, ALL authenticated reads are denied by default — breaking
--     the Mother Company history UI (statusHistoryFromSupabase reads via the
--     user-scoped Supabase client).
--   * The earlier proposal also added NO INSERT policy, so authorized
--     application writers cannot insert history rows through a client path.
--   * Permissive/hazard: a permissive USING(false) deny policy is bypassed by
--     ANY other permissive DELETE/UPDATE policy on the same table
--     (permissive policies OR-combine). Deny policies must be AS RESTRICTIVE.
--
-- WHAT THIS DOES (minimum safe, additive; no FK changes)
--   1. Soft-delete markers on agencies: archived_at, archived_by (unchanged
--      from the earlier 114 proposal). Hard DELETE is NOT the normal workflow;
--      "remove" means archive/TERMINATED, retaining all history.
--   2. Partial unique index keeps agency_code reusable after archive.
--   3. mc_visible_agency_ids() excludes archived agencies from MC-facing reads.
--   4. Archive UPDATE policy: only an active MC admin of the owning provider
--      may set/clear archived_at/archived_by (column-restricted grant).
--   5. ENABLE ROW LEVEL SECURITY on both history tables (mandatory before any
--      policy has effect).
--   6. SELECT: one permissive, provider/agency-scoped read policy per table:
--          agency_id IN (SELECT visible_agency_ids())
--      Mother Company admins inherit the provider branch through migration 108's
--      visible_agency_ids() (current_mc_provider_company_id(), server-side).
--      Agency admins see their own subtree. anon gets NO policy (deny-all).
--   7. INSERT: one scoped insert policy per table for authenticated application
--      writers (WITH CHECK on the same scope). Privileged server-side writers
--      (mc-crud RPCs, sync worker) run as service_role and bypass RLS.
--   8. UPDATE/DELETE on history tables: AS RESTRICTIVE USING(false) —
--      append-only history can never be changed or deleted through a client
--      path; RESTRICTIVE cannot be OR-bypassed by a future permissive policy.
--
-- POLICY COMPOSITION NOTES (PostgreSQL)
--   * Permissive policies of one command+role OR-combine; one row passing any
--     permissive policy passes the command. Restrictive policies AND-combine
--     with the OR-result. USING(false) AS PERMISSIVE is therefore NOT a real
--     deny when any other permissive policy exists — this migration uses
--     AS RESTRICTIVE for history UPDATE and DELETE.
--   * UPDATE needs BOTH USING (old row) and WITH CHECK (new row); both are
--     false here.
--   * RLS must be ENABLED before these policies mean anything. The ALTER TABLE
--     ENABLE statements are therefore first and mandatory.
--   * SELECT/INSERT are separate commands from UPDATE/DELETE: a broad SELECT
--     policy does not broaden INSERT/UPDATE/DELETE. Do not add future
--     permissive INSERT/UPDATE/DELETE policies to the history tables.
--
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent.
-- DO NOT run automatically from the desktop or CI.
-- ============================================================================

BEGIN;

-- ── 0. Guard: helpers from migrations 090/108 must exist ─────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'visible_agency_ids'
  ) THEN
    RAISE EXCEPTION 'MIGRATION 114 GUARD FAILED: public.visible_agency_ids() is missing. Apply migration 090/108 first.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'current_mc_provider_company_id'
  ) THEN
    RAISE EXCEPTION 'MIGRATION 114 GUARD FAILED: public.current_mc_provider_company_id() is missing. Apply migration 108 first.';
  END IF;
END $$;

-- ── 1. Archive markers on agencies ──────────────────────────────────────────
ALTER TABLE public.agencies ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
ALTER TABLE public.agencies ADD COLUMN IF NOT EXISTS archived_by UUID;

COMMENT ON COLUMN public.agencies.archived_at IS
  'Non-null = agency archived (soft-deleted). History rows retained. Set only by an active MC admin of the owning provider.';

COMMENT ON COLUMN public.agencies.archived_by IS
  'Supabase Auth UUID of the MC admin who archived the agency (server-derived).';

-- Keep agency_code reusable after archive without deleting the row.
DROP INDEX IF EXISTS idx_agencies_code_reusable;
CREATE UNIQUE INDEX IF NOT EXISTS idx_agencies_code_reusable
  ON public.agencies (agency_code) WHERE archived_at IS NULL;
-- NOTE: the original 003 unique index (idx_agencies_code) is intentionally
-- LEFT IN PLACE until the owner confirms no archived code needs re-issue.

-- ── 2. Archived agencies are invisible to MC-facing reads ───────────────────
CREATE OR REPLACE FUNCTION public.agency_is_archived(a public.agencies)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT a.archived_at IS NOT NULL
$$;

-- MC provider scope: exclude archived agencies from the MC admin's own list.
-- visible_agency_ids() itself is NOT changed: agency admins and customer
-- tenants are unaffected by archiving — only the Mother Company dashboard
-- hides the agency.
CREATE OR REPLACE FUNCTION public.mc_visible_agency_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.id
    FROM public.agencies a
   WHERE a.provider_company_id = public.current_mc_provider_company_id()
     AND a.archived_at IS NULL
$$;

-- ── 3. Archive authorization (RLS on agencies) ──────────────────────────────
-- Column-level grant: authenticated may update ONLY the two archive markers.
REVOKE UPDATE ON public.agencies FROM authenticated;
GRANT UPDATE (archived_at, archived_by) ON public.agencies TO authenticated;

DROP POLICY IF EXISTS agencies_mc_admin_archive ON public.agencies;
CREATE POLICY agencies_mc_admin_archive
  ON public.agencies
  FOR UPDATE
  TO authenticated
  USING (
    provider_company_id = public.current_mc_provider_company_id()
  )
  WITH CHECK (
    provider_company_id = public.current_mc_provider_company_id()
  );

-- ── 4. History table RLS ────────────────────────────────────────────────────
ALTER TABLE public.agency_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agency_audit_entries ENABLE ROW LEVEL SECURITY;

-- 4a. SELECT — provider/agency-scoped readers only
DROP POLICY IF EXISTS agency_status_history_subtree_read ON public.agency_status_history;
CREATE POLICY agency_status_history_subtree_read
  ON public.agency_status_history
  FOR SELECT
  TO authenticated
  USING (agency_id IN (SELECT visible_agency_ids()));

DROP POLICY IF EXISTS agency_audit_entries_subtree_read ON public.agency_audit_entries;
CREATE POLICY agency_audit_entries_subtree_read
  ON public.agency_audit_entries
  FOR SELECT
  TO authenticated
  USING (agency_id IN (SELECT visible_agency_ids()));

-- 4b. INSERT — authorized application writers only (scoped WITH CHECK)
DROP POLICY IF EXISTS agency_status_history_app_insert ON public.agency_status_history;
CREATE POLICY agency_status_history_app_insert
  ON public.agency_status_history
  FOR INSERT
  TO authenticated
  WITH CHECK (agency_id IN (SELECT visible_agency_ids()));

DROP POLICY IF EXISTS agency_audit_entries_app_insert ON public.agency_audit_entries;
CREATE POLICY agency_audit_entries_app_insert
  ON public.agency_audit_entries
  FOR INSERT
  TO authenticated
  WITH CHECK (agency_id IN (SELECT visible_agency_ids()));

-- 4c. UPDATE — deny (append-only history), AS RESTRICTIVE (composition-safe)
DROP POLICY IF EXISTS agency_status_history_no_update ON public.agency_status_history;
CREATE POLICY agency_status_history_no_update
  ON public.agency_status_history
  FOR UPDATE
  TO authenticated
  AS RESTRICTIVE
  USING (false)
  WITH CHECK (false);

DROP POLICY IF EXISTS agency_audit_entries_no_update ON public.agency_audit_entries;
CREATE POLICY agency_audit_entries_no_update
  ON public.agency_audit_entries
  FOR UPDATE
  TO authenticated
  AS RESTRICTIVE
  USING (false)
  WITH CHECK (false);

-- 4d. DELETE — deny, AS RESTRICTIVE (composition-safe)
DROP POLICY IF EXISTS agency_status_history_no_delete ON public.agency_status_history;
CREATE POLICY agency_status_history_no_delete
  ON public.agency_status_history
  FOR DELETE
  TO authenticated
  AS RESTRICTIVE
  USING (false);

DROP POLICY IF EXISTS agency_audit_entries_no_delete ON public.agency_audit_entries;
CREATE POLICY agency_audit_entries_no_delete
  ON public.agency_audit_entries
  FOR DELETE
  TO authenticated
  AS RESTRICTIVE
  USING (false);

-- ── 5. Explicit privilege restriction ───────────────────────────────────────
REVOKE ALL ON FUNCTION public.visible_agency_ids() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.current_mc_provider_company_id() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mc_visible_agency_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.visible_agency_ids() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.current_mc_provider_company_id() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mc_visible_agency_ids() TO authenticated, service_role;

-- ── 5b. Revoke non-RLS-mediated table privileges on history tables ──────────
-- RLS mediates SELECT/INSERT/UPDATE/DELETE but NOT TRUNCATE, REFERENCES, or
-- TRIGGER. Those are controlled solely by table-level grants. anon and
-- authenticated currently retain TRUNCATE/REFERENCES/TRIGGER (production
-- evidence B.2/B.3), which RLS cannot block. Revoke them so only RLS policies
-- govern client access. service_role retains TRIGGER (used by server RPCs/sync)
-- and is NOT revoked here.
REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.agency_status_history FROM anon, authenticated;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.agency_audit_entries FROM anon, authenticated;

COMMIT;

-- ============================================================================
-- POST-DEPLOYMENT VERIFICATION (owner, Supabase SQL Editor)
--   V114-1: Archive columns exist
--     SELECT column_name FROM information_schema.columns
--      WHERE table_name='agencies' AND column_name IN ('archived_at','archived_by');
--   V114-2: RLS enabled on both history tables
--     SELECT relname, relrowsecurity FROM pg_class
--      WHERE relname IN ('agency_status_history','agency_audit_entries');
--     -> true x 2
--   V114-3: Policies present
--     SELECT tablename, policyname, cmd FROM pg_policies
--      WHERE tablename IN ('agency_status_history','agency_audit_entries','agencies')
--        AND (
--          policyname LIKE '%_subtree_read' OR policyname LIKE '%_app_insert'
--          OR policyname LIKE '%_no_update' OR policyname LIKE '%_no_delete'
--          OR policyname = 'agencies_mc_admin_archive'
--        );
--   V114-4: Deny policies are RESTRICTIVE
--     SELECT polname, polcmd, polpermissive FROM pg_policy
--      WHERE polrelid IN ('agency_status_history'::regclass,'agency_audit_entries'::regclass)
--        AND polcmd IN ('w','d');
--     -> polpermissive = false
--   V114-5: MC admin JWT reads own-provider history (real JWT required;
--     anon SQL Editor scope is NULL -> 0 rows expected)
--   V114-6: anon reads/writes nothing on history tables
--   V114-7: UPDATE/DELETE on any history row as authenticated -> denied.
-- ============================================================================

-- ROLLBACK (metadata only; lossless):
--   DROP POLICY IF EXISTS agencies_mc_admin_archive ON public.agencies;
--   DROP POLICY IF EXISTS agency_status_history_subtree_read   ON public.agency_status_history;
--   DROP POLICY IF EXISTS agency_status_history_app_insert     ON public.agency_status_history;
--   DROP POLICY IF EXISTS agency_status_history_no_update      ON public.agency_status_history;
--   DROP POLICY IF EXISTS agency_status_history_no_delete      ON public.agency_status_history;
--   DROP POLICY IF EXISTS agency_audit_entries_subtree_read    ON public.agency_audit_entries;
--   DROP POLICY IF EXISTS agency_audit_entries_app_insert      ON public.agency_audit_entries;
--   DROP POLICY IF EXISTS agency_audit_entries_no_update       ON public.agency_audit_entries;
--   DROP POLICY IF EXISTS agency_audit_entries_no_delete       ON public.agency_audit_entries;
--   DROP FUNCTION IF EXISTS public.mc_visible_agency_ids();
--   DROP FUNCTION IF EXISTS public.agency_is_archived(a public.agencies);
--   DROP INDEX IF EXISTS idx_agencies_code_reusable;
--   ALTER TABLE public.agencies DROP COLUMN IF EXISTS archived_by;
--   ALTER TABLE public.agencies DROP COLUMN IF EXISTS archived_at;
--   ALTER TABLE public.agency_status_history DISABLE ROW LEVEL SECURITY;
--   ALTER TABLE public.agency_audit_entries DISABLE ROW LEVEL SECURITY;
--   (Archived rows lose their marker but the rows themselves remain; no data
--    is destroyed. Re-applying 114 after rollback re-adds empty columns.)
-- ============================================================================
