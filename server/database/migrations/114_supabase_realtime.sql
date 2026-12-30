-- Migration 114: Enable Supabase Realtime publication on CRM tables.
-- SUPABASE-ONLY MIGRATION — DO NOT RUN AGAINST SQLITE
--
-- SCOPE
--   Adds the core CRM tables to the `supabase_realtime` publication so that
--   Postgres Changes (Realtime) emits INSERT/UPDATE/DELETE events for them.
--   This SQL is executed against the SUPABASE Postgres project (via the
--   Supabase SQL Editor or a migration runner), NOT against the local SQLite
--   database. The local SQLite database remains the authority; Realtime events
--   trigger cache invalidation and authoritative refetch, never blind writes.
--
-- DATA SAFETY
--   * Additive only. No DROP, DELETE, or UPDATE of existing rows.
--   * IF NOT EXISTS / DO NOTHING semantics where supported so re-running is
--     idempotent.
--   * Does not modify any table schema, constraints, or RLS policies.
--
-- TABLES COVERED
--   agencies, agency_administrators, agency_status_history,
--   customer_tenant_agencies, profiles, subscriptions
--
-- NOT COVERED (out of scope for cross-instance sync)
--   audit_logs, accounting journal lines, deals, invoices, payments,
--   products, contacts, organizations.

-- ── Ensure the replication publication exists ─────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime'
  ) THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
END $$;

-- ── Add tables to the publication (idempotent) ──────────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'agencies'
  ) THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.agencies;
    EXCEPTION WHEN duplicate_object THEN NULL END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'agency_administrators'
  ) THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.agency_administrators;
    EXCEPTION WHEN duplicate_object THEN NULL END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'agency_status_history'
  ) THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.agency_status_history;
    EXCEPTION WHEN duplicate_object THEN NULL END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'customer_tenant_agencies'
  ) THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.customer_tenant_agencies;
    EXCEPTION WHEN duplicate_object THEN NULL END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'profiles'
  ) THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.profiles;
    EXCEPTION WHEN duplicate_object THEN NULL END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
  ) THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.subscriptions;
    EXCEPTION WHEN duplicate_object THEN NULL END;
  END IF;
END $$;

-- ── Confirm membership ──────────────────────────────────────────────────
SELECT
  c.relname AS table_name,
  p.pubname AS publication
FROM pg_publication p
JOIN pg_publication_rel pr ON pr.prpubid = p.oid
JOIN pg_class c ON c.oid = pr.prrelid
WHERE p.pubname = 'supabase_realtime'
  AND c.relnamespace = 'public'::regnamespace
ORDER BY c.relname;
