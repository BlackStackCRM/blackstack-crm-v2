-- ============================================================================
-- MIGRATION 110 — Notifications (Supabase-backed, trusted writes only)
-- ----------------------------------------------------------------------------
-- PURPOSE
--   Move renewal (and future) notification delivery onto Supabase so the
--   trusted renewal-notify Edge Function can create notifications that the
--   desktop reads under RLS. Local SQLite notifications remain as an offline
--   cache; this table is the authoritative store.
--
-- SECURITY
--   * RLS enabled. Authenticated users may SELECT only their own rows
--     (user_id = auth.uid()). NO INSERT/UPDATE/DELETE policy for authenticated
--     -> direct client writes are denied. Trusted writes happen via service_role
--     (the Edge Function), which bypasses RLS.
--   * idempotency_key is UNIQUE so repeated Edge Function calls (retries) cannot
--     create duplicate notifications. NULL keys are allowed (multiple) for
--     non-idempotent notifications.
--
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent.
-- DO NOT run automatically from the desktop or CI.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.notifications (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      text        NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  user_id         uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  type            text        NOT NULL,
  title           text        NOT NULL,
  message         text,
  entity_type     text,
  entity_id       text,
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  read_at         timestamptz
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON public.notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_company
  ON public.notifications (company_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_notifications_idempotency
  ON public.notifications (idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "notifications_self_read" ON public.notifications;
CREATE POLICY "notifications_self_read" ON public.notifications
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- No INSERT/UPDATE/DELETE policy for authenticated -> direct client writes denied.
-- service_role bypasses RLS for trusted Edge Function writes.

COMMIT;

-- ============================================================================
-- ROLLBACK (owner, manual)
--   DROP TABLE IF EXISTS public.notifications CASCADE;
-- ============================================================================

-- ============================================================================
-- VERIFICATION (run afterwards in the SQL Editor)
--   SELECT column_name FROM information_schema.columns WHERE table_name='notifications';
--   SELECT indexname FROM pg_indexes WHERE tablename='notifications';
--   SELECT policyname, cmd, roles FROM pg_policies WHERE tablename='notifications';
--   SET ROLE anon; SELECT count(*) FROM notifications;  -- 0
--   RESET ROLE;
-- ============================================================================