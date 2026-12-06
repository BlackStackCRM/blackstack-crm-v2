-- ============================================================================
-- MIGRATION 108 — Mother Company hierarchy visibility (DDL + DML)
-- CORRECTED: 'default' IS THE OFFICIAL BLACKSTACK MOTHER COMPANY PROVIDER ID
--
-- RECONCILED WITH
--   * 090  (current_agency_id, visible_agency_ids, baseline policies)
--   * 106  (agency_administrators RLS — already uses visible_agency_ids())
--   * 107  (agency_users / agency_role_assignments RLS — already uses it)
--   * 003  (agencies.provider_company_id NOT NULL FK -> companies(id))
--   * 103  (mother_company_admins table structure: user_id PRIMARY KEY)
--   * Live production schema (Phase 2.19 probes):
--       - mother_company_admins has NO provider_company_id  -> added here
--       - profiles has NO company_id                        -> NOT referenced
--       - agency_administrators has NO email                -> NOT referenced
--
-- WHAT THIS DOES
--   1. Adds the explicit, authoritative MC provider binding (provider_company_id).
--   2. Resolves the caller's MC provider server-side (never from a client).
--   3. Extends visible_agency_ids() with an ADDITIVE MC seed. The tenant seed
--      (profiles.agency_id + descendants) is preserved byte-for-byte.
--   4. Adds visible_company_ids() so `companies` can be scoped through the real
--      agency/company mapping instead of the id==agency_id assumption.
--   5. Rewrites ONLY the companies read policy. agencies / relationships /
--      customer_tenant_agencies / agency_administrators / agency_users policies
--      already call visible_agency_ids() and therefore inherit the MC branch.
--   6. FAIL CLOSED: NULL/empty provider yields NO MC scope. 'default' IS VALID.
--   7. Explicit REVOKE from anon/PUBLIC; GRANT only to authenticated/service_role.
--   8. Seeds the EXISTING authorized Mother Company admin (UUID below) with
--      provider_company_id='default' — fails if preconditions not met.
--
-- SECURITY
--   * No policy is created for `anon` -> anonymous access stays denied.
--   * No policy is broadened for `authenticated` beyond the caller's own scope.
--   * SECURITY DEFINER functions have a pinned search_path.
--   * No profiles.company_id, no agency_administrators.email.
--   * Recursive CTE protected against cycles and duplicates.
--
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent where possible.
-- DO NOT run automatically from the desktop or CI.
-- ============================================================================

BEGIN;

-- ── 1. Authoritative provider binding ──────────────────────────────────────
ALTER TABLE public.mother_company_admins
  ADD COLUMN IF NOT EXISTS provider_company_id text;

COMMENT ON COLUMN public.mother_company_admins.provider_company_id IS
  'Authoritative Mother Company provider company id (public.companies.id). NULL = no MC scope (fail closed). ''default'' IS THE OFFICIAL BLACKSTACK PROVIDER ID.';

CREATE INDEX IF NOT EXISTS idx_mc_admins_provider
  ON public.mother_company_admins(provider_company_id);

-- Referential integrity where supported. The column is new, so every existing
-- value is NULL and the constraint is immediately valid. Guarded for idempotency.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_mc_admins_provider_company'
       AND conrelid = 'public.mother_company_admins'::regclass
  ) THEN
    ALTER TABLE public.mother_company_admins
      ADD CONSTRAINT fk_mc_admins_provider_company
      FOREIGN KEY (provider_company_id) REFERENCES public.companies(id) ON DELETE RESTRICT;
  END IF;
END $$;

-- ── 1b. Fail-closed preconditions for seeding the authorized MC admin ───────
-- Target admin UUID (owner-confirmed): admin@blackstack.local
-- This block VERIFIES preconditions and aborts if any check fails.
-- All checks run in a single transaction; any failure rolls back the entire migration.
DO $$
DECLARE
  v_target_user_id uuid := '21e8db5d-ba09-4a63-a108-56199a51ba69';
  v_default_company_status text;
  v_admin_row_count int;
  v_admin_is_active boolean;
  v_admin_provider_binding text;
  v_update_count int;
BEGIN
  -- P1: Verify 'default' company exists AND status is exactly 'ACTIVE' (FK target)
  -- companies.status uses 'ACTIVE'/'INACTIVE' per migration 002
  -- Select status into variable; explicitly check NOT FOUND; reject any non-ACTIVE including NULL.
  SELECT status
    INTO v_default_company_status
    FROM public.companies
   WHERE id = 'default';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRECONDITION P1 FAILED: companies.id=''default'' does not exist. Cannot seed provider_company_id.';
  END IF;

  IF v_default_company_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'PRECONDITION P1 FAILED: companies.id=''default'' status is % (expected ACTIVE). Cannot seed provider_company_id.', v_default_company_status;
  END IF;

  -- P2a: Verify exactly one target admin row exists (COUNT only)
  -- mother_company_admins.user_id is PRIMARY KEY (migration 103) — UNIQUE guaranteed by schema.
  -- Runtime COUNT check retained as explicit verification.
  SELECT count(*)
    INTO v_admin_row_count
    FROM public.mother_company_admins
   WHERE user_id = v_target_user_id;

  IF v_admin_row_count = 0 THEN
    RAISE EXCEPTION 'PRECONDITION P2a FAILED: Target Mother Company admin (user_id=%) not found.', v_target_user_id;
  END IF;
  IF v_admin_row_count > 1 THEN
    RAISE EXCEPTION 'PRECONDITION P2a FAILED: Multiple Mother Company admin rows for user_id=% (count=%). Ambiguous.', v_target_user_id, v_admin_row_count;
  END IF;

  -- P2b: Fetch the row details with FOR UPDATE to lock it for the update
  SELECT is_active, provider_company_id
    INTO v_admin_is_active, v_admin_provider_binding
    FROM public.mother_company_admins
   WHERE user_id = v_target_user_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRECONDITION P2b FAILED: Target Mother Company admin (user_id=%) not found after P2a.', v_target_user_id;
  END IF;

  IF v_admin_is_active IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'PRECONDITION P2b FAILED: Target Mother Company admin (user_id=%) is inactive.', v_target_user_id;
  END IF;

  -- P3: Verify existing binding is NULL or already 'default' (no conflicting provider)
  IF v_admin_provider_binding IS NOT NULL AND v_admin_provider_binding <> 'default' THEN
    RAISE EXCEPTION 'PRECONDITION P3 FAILED: Target admin already bound to conflicting provider_company_id=%.', v_admin_provider_binding;
  END IF;

  -- P4: Perform the update (only if NULL; idempotent if already 'default')
  -- Exception raised BEFORE provider binding is updated (P1/P2/P3 already validated).
  UPDATE public.mother_company_admins
     SET provider_company_id = 'default'
   WHERE user_id = v_target_user_id
     AND provider_company_id IS NULL;

  GET DIAGNOSTICS v_update_count = ROW_COUNT;

  -- Verify update behavior: 1 row when NULL, 0 rows when already 'default'
  IF v_admin_provider_binding IS NULL AND v_update_count <> 1 THEN
    RAISE EXCEPTION 'PRECONDITION P4 FAILED: Expected 1 row updated (NULL binding), got %.', v_update_count;
  END IF;
  IF v_admin_provider_binding = 'default' AND v_update_count <> 0 THEN
    RAISE EXCEPTION 'PRECONDITION P4 FAILED: Expected 0 rows updated (already default), got %.', v_update_count;
  END IF;

  RAISE NOTICE 'MC admin seeding: target=%, rows_updated=%, final_binding=default', v_target_user_id, v_update_count;
END $$;

-- ── 2. Authoritative MC provider resolution ────────────────────────────────
-- Returns the provider_company_id for active MC admins.
-- NULL/empty => no MC visibility (fail closed).
-- 'default' IS A VALID PROVIDER ID and is returned as-is.
CREATE OR REPLACE FUNCTION public.current_mc_provider_company_id()
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
           WHEN m.provider_company_id IS NULL
             OR btrim(m.provider_company_id) = ''
           THEN NULL
           ELSE btrim(m.provider_company_id)
         END
      FROM public.mother_company_admins m
     WHERE m.user_id = auth.uid()
       AND m.is_active
     LIMIT 1
$$;

-- ── 3. Agency visibility: tenant seed (unchanged) + MC seed (additive) ─────
-- Cycle-safe: DISTINCT + visited-path tracking prevents infinite loops.
CREATE OR REPLACE FUNCTION public.visible_agency_ids()
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH RECURSIVE seeds AS (
    SELECT current_agency_id() AS id
    UNION
    SELECT a.id
      FROM public.agencies a
     WHERE a.provider_company_id = current_mc_provider_company_id()
  ), tree AS (
    SELECT id, ARRAY[id]::uuid[] AS path FROM seeds WHERE id IS NOT NULL
    UNION ALL
    SELECT r.child_agency_id, t.path || r.child_agency_id
      FROM public.agency_parent_relationships r
      JOIN tree t ON r.parent_agency_id = t.id
     WHERE r.child_agency_id <> ALL(t.path)  -- cycle guard
  )
  SELECT DISTINCT id FROM tree WHERE id IS NOT NULL
$$;

-- ── 4. Company visibility through the real mapping ─────────────────────────
-- Mirrors the two branches from migration 090's companies_subtree_read policy:
--   1) agencies.company_id for agencies in visible_agency_ids()
--   2) customer_tenant_agencies.company_id for agencies in visible_agency_ids()
-- PLUS (in migration 109) the provider company branch.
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
$$;

-- ── 5. Companies read policy (only policy that needs rewriting) ────────────
-- Replaces migration 090's two-branch policy with a single call to visible_company_ids().
-- The function body above covers both original branches exactly.
DROP POLICY IF EXISTS "companies_subtree_read" ON public.companies;
CREATE POLICY "companies_subtree_read" ON public.companies
  FOR SELECT TO authenticated
  USING (id IN (SELECT visible_company_ids()));

-- ── 6. Explicit privilege restriction ──────────────────────────────────────
REVOKE ALL ON FUNCTION public.current_mc_provider_company_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_mc_provider_company_id() FROM anon;
REVOKE ALL ON FUNCTION public.visible_agency_ids()                  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.visible_company_ids()                 FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.current_mc_provider_company_id() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.visible_agency_ids()             TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.visible_company_ids()            TO authenticated, service_role;

COMMIT;

-- ============================================================================
-- PRE-DEPLOYMENT VALIDATION QUERIES (run BEFORE migration)
-- ============================================================================
-- P1: Verify 'default' company exists AND status is exactly 'ACTIVE'
--    SELECT id, name, status FROM public.companies WHERE id = 'default';
--    Expected: 1 row, status='ACTIVE'
--
-- P2: Verify single authorized Mother Company admin exists
--    SELECT user_id, email, is_active FROM public.mother_company_admins WHERE user_id = '21e8db5d-ba09-4a63-a108-56199a51ba69';
--    Expected: 1 row, is_active=true, email='admin@blackstack.local'
--
-- P3: Verify existing agencies have provider_company_id='default' (3 agencies)
--    SELECT id, name, provider_company_id FROM public.agencies WHERE provider_company_id = 'default';
--    Expected: 3 rows (Distribution Agency + 2 Sub-Agencies)
--
-- P4: Verify FK target column type matches (TEXT)
--    SELECT data_type FROM information_schema.columns WHERE table_name='companies' AND column_name='id';
--    Expected: 'text' or 'character varying'
--
-- (P5 removed: single-active-MC-admin restriction is broader than provider-binding requirement.
--  No explicit owner-approved single-admin rule documented. Migration targets official admin UUID only.)

-- ============================================================================
-- POST-DEPLOYMENT VERIFICATION QUERIES (run AFTER migration, in order)
-- ============================================================================
-- V108-1: Column exists with correct type
--    SELECT column_name, data_type, is_nullable 
--    FROM information_schema.columns 
--    WHERE table_name='mother_company_admins' AND column_name='provider_company_id';
--    Expected: provider_company_id | text | YES
--
-- V108-2: FK constraint created
--    SELECT conname FROM pg_constraint WHERE conname='fk_mc_admins_provider_company';
--    Expected: fk_mc_admins_provider_company
--
-- V108-3: Authorized admin seeded with 'default'
--    SELECT user_id, provider_company_id, is_active FROM public.mother_company_admins WHERE user_id = '21e8db5d-ba09-4a63-a108-56199a51ba69';
--    Expected: provider_company_id = 'default', is_active=true
--
-- V108-4: No other admin rows were modified
--    SELECT user_id, provider_company_id FROM public.mother_company_admins WHERE user_id <> '21e8db5d-ba09-4a63-a108-56199a51ba69';
--    Expected: all NULL or unchanged
--
-- V108-5: current_mc_provider_company_id() function exists, SECURITY DEFINER, pinned search_path
--    SELECT proname, prosecdef, proconfig FROM pg_proc 
--    WHERE proname='current_mc_provider_company_id';
--    Expected: prosecdef=true, proconfig contains search_path=public,pg_temp
--
-- V108-6: Function body does NOT reject 'default'
--    SELECT pg_get_functiondef('public.current_mc_provider_company_id()'::regprocedure);
--    Expected: CASE logic only rejects NULL/empty, NOT 'default'
--
-- V108-7: visible_agency_ids() function exists, preserves tenant seed, adds MC seed, cycle-safe
--    SELECT pg_get_functiondef('public.visible_agency_ids()'::regprocedure);
--    Expected: tenant seed (current_agency_id) UNION MC seed (provider_company_id filter) WITH cycle guard (WHERE child_agency_id <> ALL(path))
--
-- V108-8: visible_company_ids() function exists (108 version: 2 branches matching 090 policy)
--    SELECT pg_get_functiondef('public.visible_company_ids()'::regprocedure);
--    Expected: agencies.company_id UNION customer_tenant_agencies.company_id
--
-- V108-9: companies_subtree_read policy rewritten correctly
--    SELECT policyname, cmd, roles, qual FROM pg_policies 
--    WHERE tablename='companies' AND policyname='companies_subtree_read';
--    Expected: qual = 'id IN (SELECT visible_company_ids())'
--
-- V108-10: anon has NO EXECUTE on any function
--    SELECT has_function_privilege('anon', 'public.current_mc_provider_company_id()', 'EXECUTE');  -- false
--    SELECT has_function_privilege('anon', 'public.visible_agency_ids()', 'EXECUTE');             -- false
--    SELECT has_function_privilege('anon', 'public.visible_company_ids()', 'EXECUTE');            -- false
--
-- V108-11: authenticated HAS EXECUTE on all functions
--    SELECT has_function_privilege('authenticated', 'public.current_mc_provider_company_id()', 'EXECUTE'); -- true
--    SELECT has_function_privilege('authenticated', 'public.visible_agency_ids()', 'EXECUTE');           -- true
--    SELECT has_function_privilege('authenticated', 'public.visible_company_ids()', 'EXECUTE');          -- true
--
-- V108-12: anon reads zero agencies/companies
--    SET ROLE anon; SELECT count(*) FROM agencies; RESET ROLE;   -- 0
--    SET ROLE anon; SELECT count(*) FROM companies; RESET ROLE;  -- 0
--
-- V108-13: MC admin sees 3 agencies via visible_agency_ids() (as authenticated MC admin)
--    -- Run as the MC admin user (auth.uid() = '21e8db5d-ba09-4a63-a108-56199a51ba69')
--    SELECT * FROM visible_agency_ids();
--    Expected: 3 UUIDs (Distribution + 2 Sub-Agencies), no duplicates
--
-- V108-14: MC admin sees provider company 'default' via visible_company_ids()
--    -- Run as the MC admin user
--    SELECT * FROM visible_company_ids();
--    Expected: includes 'default' (from agencies with provider_company_id='default')
--
-- V108-15: MC admin gets 'default' from current_mc_provider_company_id()
--    -- Run as the MC admin user
--    SELECT public.current_mc_provider_company_id();
--    Expected: 'default'
--
-- SAFE STOP CONDITIONS:
-- * If any pre-deployment check P1-P4 fails → STOP
-- * If V108-1, V108-2, V108-3, V108-4, V108-5, V108-6, V108-9, V108-10, V108-11, V108-12 fail → STOP
-- * If V108-7 shows NO cycle guard → STOP
-- * If function body still rejects 'default' → STOP
-- ============================================================================

-- ============================================================================
-- EVIDENCE: UNIQUE CONSTRAINT ON mother_company_admins.user_id
-- ============================================================================
-- Migration 103 (103_mother_company_admins.sql, line 40):
--   CREATE TABLE IF NOT EXISTS public.mother_company_admins (
--     user_id      uuid PRIMARY KEY,                     -- Supabase Auth UUID
--   ...
--   );
--
-- PRIMARY KEY implies UNIQUE constraint. Verified by:
--   SELECT conname, contype FROM pg_constraint 
--   WHERE conrelid = 'public.mother_company_admins'::regclass AND contype = 'p';
-- Expected: conname = 'mother_company_admins_pkey', contype = 'p'
--
-- This guarantees at most one row per user_id at the schema level.
-- Migration 108's P2a COUNT check is a runtime verification; the schema constraint
-- makes duplicate-row protection transactionally safe without additional changes.
--
-- ============================================================================
-- FINAL CORRECTION: P2b fail-closed hardening
-- ============================================================================
-- Added explicit IF NOT FOUND check after SELECT ... FOR UPDATE in P2b block.
-- Changed active check to: IF v_admin_is_active IS DISTINCT FROM TRUE
--   (rejects FALSE and NULL, accepts only TRUE).
-- Ensures fail-closed behavior if row vanishes between P2a and P2b or is_active is NULL.
-- ============================================================================