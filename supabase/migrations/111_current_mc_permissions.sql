-- ============================================================================
-- MIGRATION 111 (Supabase) — current_mc_permissions()
--
-- Authoritative Mother Company permission resolution for the Supabase-first
-- desktop. Returns the caller's OWN named permission codes from
-- public.mother_company_admins, enforcing is_active. Never returns another
-- admin's grants (auth.uid() bound). Fail-closed: empty array when the caller
-- is not an active Mother Company admin.
--
-- Mirrors the proven current_mc_provider_company_id() pattern (migration 108).
-- SECURITY DEFINER + pinned search_path is required to read the RLS-deny-all
-- table. EXECUTE is granted only to authenticated/service_role; anon cannot
-- call it.
--
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent.
-- DO NOT run automatically from the desktop or CI.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.current_mc_permissions()
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    (SELECT m.permissions
       FROM public.mother_company_admins m
      WHERE m.user_id = auth.uid()
        AND m.is_active
      LIMIT 1),
    ARRAY[]::text[]
  )
$$;

COMMENT ON FUNCTION public.current_mc_permissions() IS
  'Active Mother Company admin permission codes for auth.uid(). Empty array = not an active MC admin (fail closed).';

REVOKE ALL ON FUNCTION public.current_mc_permissions() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_mc_permissions() FROM anon;
GRANT EXECUTE ON FUNCTION public.current_mc_permissions() TO authenticated, service_role;

COMMIT;

-- ============================================================================
-- POST-DEPLOYMENT VERIFICATION
--   SELECT proname, prosecdef, proconfig FROM pg_proc
--    WHERE proname='current_mc_permissions';
--     Expected: prosecdef=true, proconfig contains search_path=public,pg_temp
--   SELECT has_function_privilege('anon','public.current_mc_permissions()','EXECUTE');          -- false
--   SELECT has_function_privilege('authenticated','public.current_mc_permissions()','EXECUTE'); -- true
--   -- As an active MC admin (auth.uid()=21e8db5d-...): returns the granted codes
--   -- As a non-admin: returns '{}'
-- ============================================================================