-- ============================================================================
-- MIGRATION 106 — agency_administrators RLS closure (SECURITY REMEDIATION)
--
-- WHY (Phase 2.17 B1, CRITICAL)
--   `agency_administrators` (004) is the ONLY agency table with RLS DISABLED.
--   The desktop ships the ANON key, so any anon client could read EVERY row of
--   EVERY Mother Company: agency_id, company_id, user_id, role_code, status.
--   That is a cross-Mother-Company leak and a reconnaissance primitive.
--
-- WHAT THIS DOES (minimum safe closure)
--   * ENABLE RLS.
--   * ONE read policy, TO authenticated, scoped to the caller's agency subtree
--     (visible_agency_ids(), i.e. 090 semantics; the MC branch is additive and
--     only active once the hierarchy migration is applied).
--   * DENY INSERT / UPDATE / DELETE to authenticated.
--   * anon gets NO policy -> deny-all (no anonymous administrator reads).
--   * service_role bypasses RLS -> the Node server and Edge Functions keep
--     working through their normal authorized paths.
--
-- COMPATIBILITY (verified in Phase 2.18)
--   * The only anon read of this table was
--     server/services/cloudToLocalSync.service.js:150, which filters on an
--     `email` column that does NOT exist in the cloud schema (004) and was
--     already a no-op. That block is removed in this phase; the login path
--     resolves the tenant from `profiles` (RLS self-row) instead.
--   * No renderer code queries this table directly (verified: no
--     `from('agency_administrators')` in public/).
--
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent.
-- DO NOT run automatically from the desktop or CI.
-- ============================================================================

BEGIN;

ALTER TABLE public.agency_administrators ENABLE ROW LEVEL SECURITY;

-- Read: only rows inside the caller's own agency subtree (or MC subtree once the
-- hierarchy migration is applied). No self-row exception is possible: the cloud
-- `user_id` column holds the LOCAL SQLite user id, not the Supabase Auth UUID.
DROP POLICY IF EXISTS "agency_admins_subtree_read" ON public.agency_administrators;
CREATE POLICY "agency_admins_subtree_read" ON public.agency_administrators
  FOR SELECT TO authenticated
  USING (agency_id IN (SELECT visible_agency_ids()));

-- Writes: server-side only (service_role bypasses RLS).
DROP POLICY IF EXISTS "agency_admins_no_client_insert" ON public.agency_administrators;
CREATE POLICY "agency_admins_no_client_insert" ON public.agency_administrators
  FOR INSERT TO authenticated WITH CHECK (false);

DROP POLICY IF EXISTS "agency_admins_no_client_update" ON public.agency_administrators;
CREATE POLICY "agency_admins_no_client_update" ON public.agency_administrators
  FOR UPDATE TO authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "agency_admins_no_client_delete" ON public.agency_administrators;
CREATE POLICY "agency_admins_no_client_delete" ON public.agency_administrators
  FOR DELETE TO authenticated USING (false);

COMMIT;

-- ============================================================================
-- VERIFICATION (run afterwards in the SQL Editor)
--   SELECT relname, relrowsecurity FROM pg_class
--    WHERE relname = 'agency_administrators';                 -- must be true
--   SELECT policyname, cmd, roles FROM pg_policies
--    WHERE tablename = 'agency_administrators' ORDER BY 1;    -- 4 policies
--   -- anon must see zero rows:
--   SET ROLE anon; SELECT count(*) FROM agency_administrators;  -- 0
--
-- ROLLBACK (metadata only; NOT recommended — re-opens the leak)
--   DROP POLICY IF EXISTS "agency_admins_subtree_read"      ON public.agency_administrators;
--   DROP POLICY IF EXISTS "agency_admins_no_client_insert"  ON public.agency_administrators;
--   DROP POLICY IF EXISTS "agency_admins_no_client_update"  ON public.agency_administrators;
--   DROP POLICY IF EXISTS "agency_admins_no_client_delete"  ON public.agency_administrators;
--   ALTER TABLE public.agency_administrators DISABLE ROW LEVEL SECURITY;
-- ============================================================================