-- ============================================================================
-- MIGRATION 103 — Mother Company admin allow-list (server-side identity)
--
-- PURPOSE
--   The anon-only desktop cannot be trusted to assert "I am a Mother Company
--   admin". The mc-crud Edge Function verifies the caller's app JWT, then checks
--   THIS table (service_role only) before performing any privileged write.
--
-- IDENTITY CONTRACT (mandatory)
--   user_id IS THE SUPABASE AUTH UUID (auth.users.id). It is NEVER the local
--   SQLite users.id, and the local user id and the Supabase UUID must never be
--   interchanged.
--   NOTE: the desktop's local app JWT (server/auth/session.js) carries `email`
--   but NO `sub` claim. The mc-crud Edge Function therefore resolves the Supabase
--   Auth UUID server-side from that verified email, then matches it against this
--   table's user_id.
--
-- PERMISSION CODES
--   `permissions` stores the EXISTING codes already used by the app (no new
--   codes are invented here):
--     mother_company.agencies.view / .create / .edit / .status
--     mother_company.agencies.admins.manage
--     agency_control.subagencies.view / .create
--     agency_control.agencies.manage
--     agency_control.customers.manage
--   A platform operator may be granted '*' to mean "all of the above".
--
-- SECURITY
--   RLS enabled with deny-all for anon/authenticated. service_role bypasses RLS
--   and is the ONLY client the Edge Function uses. No client path can read or
--   write this table.
--
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent.
-- DO NOT run automatically from the desktop or CI.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.mother_company_admins (
  user_id      uuid PRIMARY KEY,                     -- Supabase Auth UUID
  permissions  text[] NOT NULL DEFAULT '{}',          -- existing permission codes
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.mother_company_admins IS
  'Server-side Mother Company admin allow-list. user_id = Supabase Auth UUID.';

ALTER TABLE public.mother_company_admins ENABLE ROW LEVEL SECURITY;

-- Deny-all for client roles; service_role bypasses RLS.
DROP POLICY IF EXISTS mc_admins_no_client_read   ON public.mother_company_admins;
DROP POLICY IF EXISTS mc_admins_no_client_insert ON public.mother_company_admins;
DROP POLICY IF EXISTS mc_admins_no_client_update ON public.mother_company_admins;
DROP POLICY IF EXISTS mc_admins_no_client_delete ON public.mother_company_admins;

CREATE POLICY mc_admins_no_client_read   ON public.mother_company_admins FOR SELECT TO authenticated USING (false);
CREATE POLICY mc_admins_no_client_insert ON public.mother_company_admins FOR INSERT TO authenticated WITH CHECK (false);
CREATE POLICY mc_admins_no_client_update ON public.mother_company_admins FOR UPDATE TO authenticated USING (false);
CREATE POLICY mc_admins_no_client_delete ON public.mother_company_admins FOR DELETE TO authenticated USING (false);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.mother_company_admins TO service_role;

COMMIT;

-- ============================================================================
-- BOOTSTRAP (run ONCE, manually, as project owner — NOT auto-applied):
--   Insert the existing Mother Company operator's SUPABASE AUTH UUID and copy
--   the permission codes its local role already holds. Example (replace UUID):
--
--   INSERT INTO public.mother_company_admins (user_id, permissions)
--   VALUES ('<supabase-auth-uuid>', ARRAY[
--     'mother_company.agencies.view','mother_company.agencies.create',
--     'mother_company.agencies.edit','mother_company.agencies.status',
--     'mother_company.agencies.admins.manage','agency_control.subagencies.view',
--     'agency_control.subagencies.create','agency_control.agencies.manage',
--     'agency_control.customers.manage'])
--   ON CONFLICT (user_id) DO UPDATE SET permissions = EXCLUDED.permissions,
--     is_active = true, updated_at = now();
-- ============================================================================