-- ============================================================================
-- PHASE 2.21 B — PRODUCTION PREFLIGHT (READ-ONLY)
--
-- STATUS: NOT EXECUTED. Run in the Supabase SQL Editor as project owner.
-- Cloud has NO migration-history table: every fact below is established by
-- introspection, never by the presence of a local migration file.
-- ============================================================================

-- ── 1. Schema: required columns ─────────────────────────────────────────────
SELECT table_name, column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND (table_name, column_name) IN (
     ('agency_administrators','agency_id'),
     ('agency_administrators','user_id'),
     ('agency_users','agency_id'),
     ('agency_users','user_id'),
     ('agency_role_assignments','agency_id'),
     ('agency_role_assignments','role_id'),
     ('agencies','id'), ('agencies','provider_company_id'), ('agencies','company_id'),
     ('companies','id'),
     ('agency_parent_relationships','parent_agency_id'),
     ('agency_parent_relationships','child_agency_id'),
     ('mother_company_admins','user_id'),
     ('mother_company_admins','permissions'),
     ('mother_company_admins','is_active'),
     ('mother_company_admins','provider_company_id'),
     ('customer_tenant_agencies','company_id'),
     ('customer_tenant_agencies','agency_id'),
     ('profiles','user_id'), ('profiles','agency_id'), ('profiles','is_active')
   )
 ORDER BY table_name, column_name;

-- ── 2. Existing policies ────────────────────────────────────────────────────
SELECT schemaname, tablename, policyname, cmd, roles, qual, with_check
  FROM pg_policies
 WHERE schemaname = 'public'
   AND tablename IN ('agencies','companies','agency_administrators','agency_users',
                     'agency_role_assignments','agency_parent_relationships',
                     'customer_tenant_agencies','profiles','mother_company_admins')
 ORDER BY tablename, policyname;

-- ── 3. Existing functions (SECURITY DEFINER + search_path) ──────────────────
SELECT p.proname, p.prosecdef, p.proconfig, pg_get_function_identity_arguments(p.oid) AS args
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.proname IN ('current_agency_id','visible_agency_ids','visible_company_ids',
                     'current_mc_provider_company_id','in_my_subtree')
 ORDER BY p.proname;

-- ── 4. Existing indexes ─────────────────────────────────────────────────────
SELECT tablename, indexname, indexdef
  FROM pg_indexes
 WHERE schemaname = 'public'
   AND tablename IN ('agencies','agency_parent_relationships','customer_tenant_agencies',
                     'agency_administrators','agency_users','agency_role_assignments',
                     'mother_company_admins')
 ORDER BY tablename, indexname;

-- ── 5. RLS enabled flags ────────────────────────────────────────────────────
SELECT relname, relrowsecurity, relforcerowsecurity
  FROM pg_class
 WHERE relname IN ('agencies','companies','agency_administrators','agency_users',
                   'agency_role_assignments','agency_parent_relationships',
                   'customer_tenant_agencies','profiles','mother_company_admins')
 ORDER BY relname;

-- ── 6. Administrator records + provider binding ─────────────────────────────
SELECT user_id, provider_company_id, permissions, is_active
  FROM public.mother_company_admins
 ORDER BY user_id;

-- ── 7. Provider company records ─────────────────────────────────────────────
SELECT id, name, status FROM public.companies ORDER BY id;

-- ── 8. Hierarchy relationships ──────────────────────────────────────────────
SELECT child_agency_id, parent_agency_id FROM public.agency_parent_relationships;

-- ── 9. Existing provider assignments (agencies) ─────────────────────────────
SELECT provider_company_id, count(*) AS agencies
  FROM public.agencies
 GROUP BY provider_company_id
 ORDER BY agencies DESC;

-- ── 10. Prerequisite summary ────────────────────────────────────────────────
-- 106 requires: agencies + agency_administrators + visible_agency_ids()
-- 107 requires: agency_users + agency_role_assignments + visible_agency_ids()
-- 108 requires: mother_company_admins + companies + agencies +
--               agency_parent_relationships + customer_tenant_agencies
SELECT 'prereq' AS check,
       EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_schema='public' AND table_name='mother_company_admins') AS has_mc_admins,
       EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_schema='public' AND table_name='agency_parent_relationships') AS has_rels,
       EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_schema='public' AND table_name='customer_tenant_agencies') AS has_cta;