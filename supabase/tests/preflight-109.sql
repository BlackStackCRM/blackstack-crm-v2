-- ============================================================================
-- PHASE 2.23F B2 — PRODUCTION PREFLIGHT FOR MIGRATION 109 (READ-ONLY)
--
-- STATUS: NOT EXECUTED. Run in the Supabase SQL Editor as project owner.
-- PURPOSE: prove 109 is applied on top of 108, that it changed ONLY
--          visible_company_ids(), and that no privilege or policy widened.
--
-- LINKED FILES
--   supabase/tests/preflight-106-107-108.sql   (prerequisites for 106/107/108)
--   supabase/migrations/109_mc_provider_company_visibility.sql
--   supabase/tests/rls-mc-hierarchy-108.sql    (post-109 RLS harness)
--
-- ALL CHECKS ARE SELECT-ONLY. No DDL, no DML, no role changes.
-- ============================================================================

-- ── 1. 108 must be applied BEFORE 109 ───────────────────────────────────────
-- 109 depends on 108 objects; if the column is missing, 108 was not applied.
SELECT '1 prereq' AS check,
       EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='mother_company_admins'
                  AND column_name='provider_company_id')              AS has_provider_col,
       EXISTS (SELECT 1 FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname='public' AND p.proname='current_mc_provider_company_id') AS has_resolver,
       EXISTS (SELECT 1 FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname='public' AND p.proname='visible_agency_ids') AS has_agency_fn,
       EXISTS (SELECT 1 FROM pg_constraint
                WHERE conname='fk_mc_admins_provider_company')      AS has_fk;

-- ── 2. Provider column + FK definition ──────────────────────────────────────
SELECT column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE table_schema='public' AND table_name='mother_company_admins'
 ORDER BY ordinal_position;

SELECT conname, pg_get_constraintdef(oid) AS def
  FROM pg_constraint
 WHERE conname = 'fk_mc_admins_provider_company';

-- ── 3. visible_company_ids() definition must contain the 109 branch ─────────
--    (pg_get_functiondef is read-only; it returns the full SQL body.)
SELECT pg_get_functiondef('public.visible_company_ids()'::regprocedure) AS def;

-- ── 4. Function security mode + search_path (108/109 must stay pinned) ──────
SELECT p.proname,
       p.prosecdef                AS security_definer,
       p.proconfig                AS search_path_config,
       pg_get_function_identity_arguments(p.oid) AS args,
       pg_get_function_result(p.oid)             AS result
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname='public'
   AND p.proname IN ('current_mc_provider_company_id','visible_agency_ids','visible_company_ids')
 ORDER BY p.proname;

-- ── 5. Privileges: not world-executable; anon must NOT have EXECUTE ─────────
SELECT '5 anon execute'      AS check,
       has_function_privilege('anon','public.visible_company_ids()','EXECUTE')          AS anon_visible_company,
       has_function_privilege('anon','public.visible_agency_ids()','EXECUTE')           AS anon_visible_agency,
       has_function_privilege('anon','public.current_mc_provider_company_id()','EXECUTE') AS anon_resolver;
-- EXPECT: anon_visible_company = false, anon_visible_agency = false, anon_resolver = false

SELECT '5 authenticated execute' AS check,
       has_function_privilege('authenticated','public.visible_company_ids()','EXECUTE') AS auth_visible_company,
       has_function_privilege('authenticated','public.visible_agency_ids()','EXECUTE')  AS auth_visible_agency,
       has_function_privilege('service_role','public.visible_company_ids()','EXECUTE')   AS svc_visible_company;
-- EXPECT: all true

-- ── 6. Policies intact (no policy added/removed by 109) ─────────────────────
SELECT tablename, policyname, cmd, roles, qual
  FROM pg_policies
 WHERE schemaname='public'
   AND tablename IN ('companies','agencies','agency_administrators','agency_users',
                     'agency_role_assignments','agency_parent_relationships',
                     'customer_tenant_agencies','profiles','mother_company_admins')
 ORDER BY tablename, policyname;
-- EXPECT: exactly ONE companies policy (companies_subtree_read, SELECT, {authenticated});
--         no anon policy anywhere.

-- ── 7. RLS enabled flags (106/107 must have closed the gaps) ────────────────
SELECT relname, relrowsecurity, relforcerowsecurity
  FROM pg_class
 WHERE relname IN ('companies','agencies','agency_administrators','agency_users',
                   'agency_role_assignments','agency_parent_relationships',
                   'customer_tenant_agencies','profiles','mother_company_admins')
 ORDER BY relname;

-- ── 8. Sentinel must not be bound as a provider ─────────────────────────────
SELECT '8 sentinel bindings' AS check,
       count(*) FILTER (WHERE lower(btrim(provider_company_id)) = 'default') AS default_bindings,
       count(*) FILTER (WHERE provider_company_id IS NULL)                   AS null_bindings,
       count(*) FILTER (WHERE provider_company_id IS NOT NULL
                          AND lower(btrim(provider_company_id)) <> 'default') AS real_bindings
  FROM public.mother_company_admins;
-- EXPECT: default_bindings = 0 (a 'default' binding can never grant MC scope by design)

-- ── 9. Provider bindings vs agencies (informational) ────────────────────────
SELECT user_id, provider_company_id, is_active
  FROM public.mother_company_admins
 ORDER BY user_id;

SELECT provider_company_id, count(*) AS agencies
  FROM public.agencies
 GROUP BY provider_company_id
 ORDER BY agencies DESC;

-- ── 10. Anon must read nothing (defence in depth) ───────────────────────────
-- Run these with the ANON key (separate connection), not as owner:
--   SELECT count(*) FROM companies;                 -- 0
--   SELECT count(*) FROM agencies;                  -- 0
--   SELECT count(*) FROM mother_company_admins;     -- 0
--   SELECT count(*) FROM visible_company_ids();     -- 0 or permission denied

-- ── 11. Migration-state consistency summary ─────────────────────────────────
SELECT '11 summary' AS check,
       EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                WHERE n.nspname='public' AND p.proname='visible_company_ids') AS has_visible_company_fn,
       (SELECT count(*) FROM pg_policies
         WHERE schemaname='public' AND tablename='companies')                AS companies_policies,
       (SELECT count(*) FROM public.mother_company_admins)                   AS mc_admins,
       (SELECT count(*) FROM public.companies)                               AS companies,
       (SELECT count(*) FROM public.agencies)                                AS agencies;
-- EXPECT: has_visible_company_fn = true, companies_policies = 1