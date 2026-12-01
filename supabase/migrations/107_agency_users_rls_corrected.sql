-- ============================================================================
-- MIGRATION 107 — agency_users / agency_role_assignments RLS (095 CORRECTION)
--
-- WHY A CORRECTION (Phase 2.18 C)
--   * 095 is NOT applied. Both tables therefore have RLS DISABLED and the anon
--     key can enumerate every agency user mapping (Phase 2.17 B5).
--   * 095's read policy is NOT subtree-aware: it allows only
--     `agency_id = current_agency_id()` (the caller's OWN agency) plus the
--     caller's own row. A distribution administrator could not read its
--     sub-agencies' users, and a Mother Company operator (no profiles row)
--     would read nothing.
--   * 096 (rev 2) fixes this for `agency_users` only and does NOT cover
--     `agency_role_assignments`. 096 is also NOT applied.
--
-- WHAT THIS DOES
--   * ENABLE RLS on both tables.
--   * ONE subtree-aware read policy per table using visible_agency_ids()
--     (090 helper; the MC branch is additive and only active once the
--     hierarchy migration is applied). `agency_users` also keeps the
--     self-row exception so a user always sees their own mapping.
--   * DENY INSERT / UPDATE / DELETE to authenticated.
--   * anon gets NO policy -> deny-all.
--   * service_role bypasses RLS -> the Node server keeps working.
--
-- TYPE NOTE
--   The 087 schema uses TEXT keys (agency_id, user_id) while
--   current_agency_id()/visible_agency_ids() return uuid. Every comparison
--   therefore casts the uuid side with ::text ("text = uuid" does not exist).
--
-- DEPENDENCIES
--   * 090 (current_agency_id, visible_agency_ids, profiles) — already applied.
--   * 106 is NOT required. When the hierarchy migration is later applied, the
--     MC branch of visible_agency_ids() extends this policy automatically.
--   * No new functions, no new grants, no new tables.
--
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent.
-- ============================================================================

BEGIN;

-- Guard: 090 defines these; recreate only as an idempotency guard.
CREATE OR REPLACE FUNCTION current_agency_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT agency_id FROM profiles WHERE user_id = auth.uid() AND is_active
$$;

-- ── agency_users ────────────────────────────────────────────────────────────
ALTER TABLE public.agency_users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "agency_users_subtree_read" ON public.agency_users;
CREATE POLICY "agency_users_subtree_read" ON public.agency_users
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()::text
    OR agency_id IN (SELECT visible_agency_ids()::text)
  );

DROP POLICY IF EXISTS "agency_users_no_client_insert" ON public.agency_users;
CREATE POLICY "agency_users_no_client_insert" ON public.agency_users
  FOR INSERT TO authenticated WITH CHECK (false);

DROP POLICY IF EXISTS "agency_users_no_client_update" ON public.agency_users;
CREATE POLICY "agency_users_no_client_update" ON public.agency_users
  FOR UPDATE TO authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "agency_users_no_client_delete" ON public.agency_users;
CREATE POLICY "agency_users_no_client_delete" ON public.agency_users
  FOR DELETE TO authenticated USING (false);

-- ── agency_role_assignments ─────────────────────────────────────────────────
ALTER TABLE public.agency_role_assignments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "agency_role_assignments_subtree_read" ON public.agency_role_assignments;
CREATE POLICY "agency_role_assignments_subtree_read" ON public.agency_role_assignments
  FOR SELECT TO authenticated
  USING (agency_id IN (SELECT visible_agency_ids()::text));

DROP POLICY IF EXISTS "agency_role_assignments_no_client_insert" ON public.agency_role_assignments;
CREATE POLICY "agency_role_assignments_no_client_insert" ON public.agency_role_assignments
  FOR INSERT TO authenticated WITH CHECK (false);

DROP POLICY IF EXISTS "agency_role_assignments_no_client_update" ON public.agency_role_assignments;
CREATE POLICY "agency_role_assignments_no_client_update" ON public.agency_role_assignments
  FOR UPDATE TO authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "agency_role_assignments_no_client_delete" ON public.agency_role_assignments;
CREATE POLICY "agency_role_assignments_no_client_delete" ON public.agency_role_assignments
  FOR DELETE TO authenticated USING (false);

COMMIT;

-- ============================================================================
-- VERIFICATION
--   SELECT relname, relrowsecurity FROM pg_class
--    WHERE relname IN ('agency_users','agency_role_assignments');   -- both true
--   SELECT tablename, policyname, cmd FROM pg_policies
--    WHERE tablename IN ('agency_users','agency_role_assignments')
--    ORDER BY 1,2;
--   SET ROLE anon; SELECT count(*) FROM agency_users;               -- 0
--
-- ROLLBACK (NOT recommended — re-opens the enumeration leak)
--   DROP POLICY IF EXISTS "agency_users_subtree_read" ... (and the 6 write policies)
--   ALTER TABLE public.agency_users DISABLE ROW LEVEL SECURITY;
--   ALTER TABLE public.agency_role_assignments DISABLE ROW LEVEL SECURITY;
-- ============================================================================