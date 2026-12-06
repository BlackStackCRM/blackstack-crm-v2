-- ============================================================================
-- MIGRATION 109 — Mother Company provider company visibility (DDL)
-- CORRECTED: 'default' IS THE OFFICIAL BLACKSTACK MOTHER COMPANY PROVIDER ID
--
-- RECONCILED WITH
--   * 108  (provider binding, current_mc_provider_company_id, visible_agency_ids,
--           visible_company_ids, companies_subtree_read)
--   * 106  (agency_administrators RLS — uses visible_agency_ids())
--   * 107  (agency_users / agency_role_assignments RLS — uses visible_agency_ids())
--   * 090  (current_agency_id, baseline visible_agency_ids tenant seed)
--   * Live production schema (Phase 2.19/2.23 probes):
--       - companies has ONLY (id, name, status, created_at)
--       - mother_company_admins.provider_company_id exists only after 108
--
-- THE GAP (Phase 2.23C §3.3)
--   visible_company_ids() (108) derives companies from the AGENCY mapping only:
--       agencies.company_id            for agencies in visible_agency_ids()
--       customer_tenant_agencies.company_id  for the same agencies
--   A Mother Company provider company that has NO agencies yet is therefore in
--   NEITHER branch and is invisible to its own authorized MC admin through
--   companies_subtree_read. The binding exists (108) but the company row cannot be
--   read back by the MC admin until the first agency is bound.
--
-- WHAT THIS DOES (smallest safe change)
--   1. Replaces ONLY public.visible_company_ids() with a version that adds a
--      THIRD, ADDITIVE branch: the caller's own authoritative provider company id
--      resolved by public.current_mc_provider_company_id() (108).
--   2. 'default' IS A VALID PROVIDER ID and is included in the provider branch.
--   3. Adds NOTHING else. No new table, no new column, no new policy, no new
--      function, no change to agencies / relationships / customer_tenant_agencies /
--      agency_administrators / agency_users policies (they already call
--      visible_agency_ids(), which is unchanged).
--   4. Re-applies the 108 grants/revokes because CREATE OR REPLACE must not leave
--      the function world-executable.
--
-- SECURITY
--   * The added branch is derived SERVER-SIDE from mother_company_admins for
--     auth.uid() ONLY. A client cannot supply a provider id.
--   * Non-MC / anonymous callers resolve NULL from current_mc_provider_company_id()
--     -> the branch contributes nothing (NULL is filtered out).
--   * Cross-provider isolation is preserved: each MC admin sees exactly ONE extra
--     company — its own provider row.
--   * 'default' IS VALID and included (owner confirmed).
--   * No policy is created for `anon`; anonymous access stays denied.
--   * SECURITY DEFINER + pinned search_path (inherited from 108's definition).
--
-- DEPENDENCY: REQUIRES successful migration 108 deployment.
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent.
-- DO NOT run automatically from the desktop or CI.
-- ============================================================================

BEGIN;

-- ── 1. Provider company visibility (additive third branch) ──────────────────
CREATE OR REPLACE FUNCTION public.visible_company_ids()
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.company_id::text
    FROM public.agencies a
   WHERE a.id IN (SELECT visible_agency_ids())
  UNION
  SELECT cta.company_id::text
    FROM public.customer_tenant_agencies cta
   WHERE cta.agency_id IN (SELECT visible_agency_ids())
  UNION
  -- ADDITIVE (109): the caller's own provider company, even with zero agencies.
  -- NULL (no binding / inactive) contributes no row.
  -- 'default' IS VALID and included.
  SELECT p
    FROM public.current_mc_provider_company_id() AS p
   WHERE p IS NOT NULL
     AND btrim(p) <> ''
$$;

COMMENT ON FUNCTION public.visible_company_ids() IS
  'Companies visible to the caller: agency-mapped companies (108) UNION customer tenant companies UNION the caller''s own Mother Company provider company (109). Provider branch is server-side only and NULL for non-MC callers. ''default'' is a valid provider id.';

-- ── 2. Re-apply 108 privileges (CREATE OR REPLACE must not widen access) ────
-- Explicit revokes from PUBLIC, anon, authenticated before granting.
REVOKE ALL ON FUNCTION public.visible_company_ids() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.visible_company_ids() FROM anon;
REVOKE ALL ON FUNCTION public.visible_company_ids() FROM authenticated;
REVOKE ALL ON FUNCTION public.visible_agency_ids()  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.current_mc_provider_company_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_mc_provider_company_id() FROM anon;

GRANT EXECUTE ON FUNCTION public.visible_company_ids()         TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.visible_agency_ids()          TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.current_mc_provider_company_id() TO authenticated, service_role;

-- ── 3. No policy change is required ────────────────────────────────────────
-- companies_subtree_read (108) is:
--     FOR SELECT TO authenticated USING (id IN (SELECT visible_company_ids()));
-- It calls the function, so it inherits the 109 branch automatically. The policy
-- is intentionally NOT recreated here (no-op) to keep the change minimal.

COMMIT;

-- ============================================================================
-- POST-DEPLOYMENT VERIFICATION QUERIES (run AFTER migration 109, in order)
-- ============================================================================
-- V109-1: visible_company_ids() function body contains THREE branches
--    SELECT pg_get_functiondef('public.visible_company_ids()'::regprocedure);
--    Expected: agencies.company_id UNION customer_tenant_agencies.company_id UNION current_mc_provider_company_id()
--    Verify: NO 'default' filter in the third branch (only NULL/empty check)
--
-- V109-2: Function owner correct
--    SELECT p.proname, r.rolname
--      FROM pg_proc p
--      JOIN pg_roles r ON r.oid = p.proowner
--     WHERE p.proname = 'visible_company_ids';
--    Expected: owner = postgres (or supabase_admin)
--
-- V109-3: anon has NO EXECUTE on visible_company_ids()
--    SELECT has_function_privilege('anon', 'public.visible_company_ids()', 'EXECUTE');  -- false
--
-- V109-4: authenticated HAS EXECUTE on visible_company_ids()
--    SELECT has_function_privilege('authenticated', 'public.visible_company_ids()', 'EXECUTE'); -- true
--
-- V109-5: companies_subtree_read policy unchanged from post-108
--    SELECT policyname, cmd, roles, qual FROM pg_policies 
--    WHERE tablename='companies' AND policyname='companies_subtree_read';
--    Expected: identical to V108-9
--
-- V109-6: anon reads zero companies
--    SET ROLE anon; SELECT count(*) FROM companies; RESET ROLE;  -- 0
--
-- V109-7: MC admin sees provider company 'default' via visible_company_ids()
--    -- Run as the MC admin user (auth.uid() = '21e8db5d-ba09-4a63-a108-56199a51ba69')
--    SELECT * FROM visible_company_ids();
--    Expected: includes 'default' (from 109 third branch)
--
-- V109-8: MC admin sees 'default' via current_mc_provider_company_id()
--    -- Run as the MC admin user
--    SELECT public.current_mc_provider_company_id();
--    Expected: 'default'
--
-- SAFE STOP CONDITIONS:
-- * If V109-1 does not show three branches → STOP
-- * If V109-1 shows 'default' filter in third branch → STOP
-- * If V109-3 or V109-4 fail → STOP
-- * If V109-5 policy differs from post-108 → STOP
-- * If V109-6 fails → STOP
-- * If V109-7 or V109-8 do not return 'default' for MC admin → STOP
-- * If any V108 verification query now fails → STOP (109 must not break 108)
-- ============================================================================