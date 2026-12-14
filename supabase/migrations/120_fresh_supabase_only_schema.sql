-- ============================================================================
-- MIGRATION 120 — Fresh Supabase-only schema (test project ONLY)
--
-- PURPOSE
--   Single consolidated schema for a FRESH, EMPTY Supabase project
--   (test project yyzjqaawhjumdrzilurq, cleared `public` schema).
--   Replaces the historical chain 001-115 with the FINAL merged forms of:
--     002 companies            003 agencies            004 agency_administrators
--     005 agency_status_history 006 agency_audit_entries 007 control tables
--     090 profiles + helpers   103 mother_company_admins
--     104/105 mc_* RPCs        108 MC provider binding + visibility
--     109 visible_company_ids  111 current_mc_permissions
--     113 agency DELETE policy 114 archive markers + history RLS
--
-- CONTRACT CORRECTIONS vs the historical chain (found by code audit):
--   * companies.updated_at            — app inserts it (002 lacked it).
--   * agencies.parent_agency_id       — provision-agency-admin upserts it (003 lacked it).
--   * agencies.archived_at/archived_by — archive flow (114).
--   * agencies.agency_code UNIQUE only where archived_at IS NULL (114 reusable code).
--   * customer_tenant_agencies.agency_id NULLABLE + surrogate PK + UNIQUE NULLS NOT
--     DISTINCT (company_id, agency_id) — app inserts NULL (MC-direct customer) and
--     TWO rows per company (sub-agency customer); 007 PK/NOT NULL forbade both.
--   * customer_tenant_agency_history.new_agency_id NULLABLE — app inserts NULL.
--   * agency_administrators: full_name/email/username columns (route writer sends
--     them) and company_id NULLABLE without FK (two writers disagree on its value;
--     a FK would reject the sync writer). user_id stays TEXT (writers disagree:
--     Auth UUID vs local id).
--   * agency_status_history: status/previous_status alias columns + mirroring
--     trigger — the sync worker writes those names, readers select from/to_status.
--   * supabase_users: trigger-maintained mirror of auth.users(id,email) with
--     subtree-scoped RLS (was referenced by code but never defined).
--   * mother_company_admins.provider_company_id from the start (108) + FK.
--
-- INTENTIONALLY EXCLUDED (no live code path in server/public/Edge):
--   * 091-094 purge_all_tenant_data / storage_search_* (092) — destructive/global
--     search RPCs; re-add deliberately if ever required.
--   * 095/096/107 agency_users / agency_role_assignments tables — no cloud reader
--     or writer exists; their RLS-only migrations referenced tables never created.
--   * 110 notifications — no code path.
--   * 115 provider_agency_deletions — no caller of record_provider_agency_deletion.
--
-- APPLY: Supabase SQL Editor of the TEST project only, as project owner.
--        Plain CREATE (no IF NOT EXISTS): on a non-empty schema this fails loudly
--        inside the transaction and rolls back — by design.
-- DO NOT run against production (qzxvcxywotqeqvwerofi) or E2E (tcpetzxfznmsesgukpiy).
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  -- Refuse to run where the Supabase Auth schema is absent (not a Supabase DB).
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'auth') THEN
    RAISE EXCEPTION 'Migration 120 aborted: auth schema not found. This is not a Supabase project database.';
  END IF;
  RAISE NOTICE 'Migration 120 applying to database %', current_database();
END $$;

-- ── 1. companies ─────────────────────────────────────────────────────────────
CREATE TABLE public.companies (
  id         text PRIMARY KEY,
  name       text NOT NULL,
  status     text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.companies (id, name, status)
VALUES ('default', 'BlackStack Mother Company', 'ACTIVE')
ON CONFLICT (id) DO NOTHING;

-- ── 2. agencies ──────────────────────────────────────────────────────────────
CREATE TABLE public.agencies (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          text NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  provider_company_id text NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  parent_agency_id    uuid REFERENCES public.agencies(id) ON DELETE RESTRICT,
  agency_code         text NOT NULL,
  name                text NOT NULL,
  legal_name          text,
  contact_name        text,
  contact_email       text,
  contact_phone       text,
  address             text,
  city                text,
  state               text,
  country             text DEFAULT 'India',
  pincode             text,
  status              text NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','TERMINATED')),
  is_active           integer NOT NULL DEFAULT 0,
  activated_at        timestamptz,
  suspended_at        timestamptz,
  suspended_reason    text,
  notes               text,
  created_by          text,
  archived_at         timestamptz,
  archived_by         uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX idx_agencies_code_active
  ON public.agencies(agency_code) WHERE archived_at IS NULL;
CREATE INDEX idx_agencies_company  ON public.agencies(company_id);
CREATE INDEX idx_agencies_provider ON public.agencies(provider_company_id);
CREATE INDEX idx_agencies_parent   ON public.agencies(parent_agency_id);
CREATE INDEX idx_agencies_status   ON public.agencies(status);

-- ── 3. agency_parent_relationships ───────────────────────────────────────────
CREATE TABLE public.agency_parent_relationships (
  child_agency_id  uuid PRIMARY KEY REFERENCES public.agencies(id) ON DELETE RESTRICT,
  parent_agency_id uuid NOT NULL REFERENCES public.agencies(id) ON DELETE RESTRICT,
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_no_self_parent CHECK (child_agency_id <> parent_agency_id)
);
CREATE INDEX idx_apr_parent ON public.agency_parent_relationships(parent_agency_id);

-- ── 4. customer_tenant_agencies ──────────────────────────────────────────────
CREATE TABLE public.customer_tenant_agencies (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          text NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  agency_id           uuid REFERENCES public.agencies(id) ON DELETE RESTRICT,
  provider_company_id text NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  assigned_by         text,
  assigned_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_cta_company_agency UNIQUE NULLS NOT DISTINCT (company_id, agency_id)
);
CREATE INDEX idx_cta_agency   ON public.customer_tenant_agencies(agency_id);
CREATE INDEX idx_cta_provider ON public.customer_tenant_agencies(provider_company_id);

-- ── 5. customer_tenant_agency_history ────────────────────────────────────────
CREATE TABLE public.customer_tenant_agency_history (
  id            text PRIMARY KEY,
  company_id    text NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  old_agency_id uuid,
  new_agency_id uuid,
  changed_by    text,
  changed_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_ctah_company ON public.customer_tenant_agency_history(company_id);

-- ── 6. agency_status_history (+ status/previous_status alias mirror) ─────────
CREATE TABLE public.agency_status_history (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id       uuid NOT NULL REFERENCES public.agencies(id) ON DELETE CASCADE,
  from_status     text,
  to_status       text,
  status          text,
  previous_status text,
  reason          text,
  changed_by      text,
  changed_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_ash_agency ON public.agency_status_history(agency_id);

CREATE OR REPLACE FUNCTION public.agency_status_history_mirror()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.to_status IS NULL AND NEW.status IS NOT NULL THEN
    NEW.to_status := NEW.status;
  END IF;
  IF NEW.status IS NULL AND NEW.to_status IS NOT NULL THEN
    NEW.status := NEW.to_status;
  END IF;
  IF NEW.from_status IS NULL AND NEW.previous_status IS NOT NULL THEN
    NEW.from_status := NEW.previous_status;
  END IF;
  IF NEW.previous_status IS NULL AND NEW.from_status IS NOT NULL THEN
    NEW.previous_status := NEW.from_status;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_ash_mirror
  BEFORE INSERT OR UPDATE ON public.agency_status_history
  FOR EACH ROW EXECUTE FUNCTION public.agency_status_history_mirror();

-- ── 7. agency_audit_entries ──────────────────────────────────────────────────
CREATE TABLE public.agency_audit_entries (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id  uuid NOT NULL REFERENCES public.agencies(id) ON DELETE CASCADE,
  actor_id   text,
  action     text NOT NULL,
  entity     text NOT NULL,
  entity_id  text,
  old_values text,
  new_values text,
  ip_address text,
  user_agent text,
  session_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_aae_agency ON public.agency_audit_entries(agency_id);

-- ── 8. agency_administrators ─────────────────────────────────────────────────
CREATE TABLE public.agency_administrators (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES public.agencies(id) ON DELETE CASCADE,
  company_id  text,
  user_id     text NOT NULL,
  role_code   text NOT NULL DEFAULT 'AGENCY_ADMIN',
  full_name   text,
  email       text,
  username    text,
  assigned_by text,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz,
  revoked_by  text,
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVOKED'))
);
CREATE INDEX idx_agency_administrators_agency ON public.agency_administrators(agency_id);
CREATE INDEX idx_agency_administrators_user   ON public.agency_administrators(user_id);

-- ── 9. profiles ──────────────────────────────────────────────────────────────
CREATE TABLE public.profiles (
  user_id              uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  username             text UNIQUE NOT NULL,
  role                 text NOT NULL CHECK (role IN ('agency','sub_agency','customer_tenant')),
  agency_id            uuid REFERENCES public.agencies(id) ON DELETE RESTRICT,
  parent_user_id       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  must_change_password boolean NOT NULL DEFAULT true,
  is_active            boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_profiles_agency ON public.profiles(agency_id);
CREATE INDEX idx_profiles_parent ON public.profiles(parent_user_id);

-- ── 10. mother_company_admins ────────────────────────────────────────────────
CREATE TABLE public.mother_company_admins (
  user_id              uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  permissions          text[] NOT NULL DEFAULT '{}',
  provider_company_id  text REFERENCES public.companies(id) ON DELETE RESTRICT,
  is_active            boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_mc_admins_provider ON public.mother_company_admins(provider_company_id);

-- ── 11. supabase_users (trigger-maintained auth mirror: id + email only) ─────
CREATE TABLE public.supabase_users (
  id    uuid PRIMARY KEY,
  email text
);

CREATE OR REPLACE FUNCTION public.sync_supabase_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM public.supabase_users WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  INSERT INTO public.supabase_users (id, email) VALUES (NEW.id, NEW.email)
  ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_sync_supabase_user
  AFTER INSERT OR UPDATE OF email ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.sync_supabase_user();
CREATE TRIGGER trg_delete_supabase_user
  AFTER DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.sync_supabase_user();

INSERT INTO public.supabase_users (id, email)
SELECT id, email FROM auth.users
ON CONFLICT (id) DO NOTHING;

-- ── 12. Resolver helpers (SECURITY DEFINER, pinned search_path) ──────────────
CREATE OR REPLACE FUNCTION public.current_role_name() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT role FROM public.profiles WHERE user_id = auth.uid()
$$;

CREATE OR REPLACE FUNCTION public.current_agency_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT agency_id FROM public.profiles WHERE user_id = auth.uid() AND is_active
$$;

CREATE OR REPLACE FUNCTION public.current_agency_provider_company_id() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.provider_company_id FROM public.agencies a
   WHERE a.id = public.current_agency_id()
$$;

CREATE OR REPLACE FUNCTION public.current_mc_provider_company_id() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
           WHEN m.provider_company_id IS NULL OR btrim(m.provider_company_id) = ''
           THEN NULL ELSE btrim(m.provider_company_id)
         END
    FROM public.mother_company_admins m
   WHERE m.user_id = auth.uid() AND m.is_active
   LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.current_mc_permissions() RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(
    (SELECT m.permissions FROM public.mother_company_admins m
      WHERE m.user_id = auth.uid() AND m.is_active LIMIT 1),
    ARRAY[]::text[])
$$;

CREATE OR REPLACE FUNCTION public.visible_agency_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH RECURSIVE seeds AS (
    SELECT public.current_agency_id() AS id
    UNION
    SELECT a.id FROM public.agencies a
     WHERE a.provider_company_id = public.current_mc_provider_company_id()
  ), tree AS (
    SELECT id, ARRAY[id]::uuid[] AS path FROM seeds WHERE id IS NOT NULL
    UNION ALL
    SELECT r.child_agency_id, t.path || r.child_agency_id
      FROM public.agency_parent_relationships r
      JOIN tree t ON r.parent_agency_id = t.id
     WHERE r.child_agency_id <> ALL(t.path)
  )
  SELECT DISTINCT id FROM tree WHERE id IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public.visible_company_ids() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.company_id::text FROM public.agencies a
   WHERE a.id IN (SELECT public.visible_agency_ids())
  UNION
  SELECT cta.company_id::text FROM public.customer_tenant_agencies cta
   WHERE cta.agency_id IN (SELECT public.visible_agency_ids())
  UNION
  SELECT p FROM public.current_mc_provider_company_id() AS p
   WHERE p IS NOT NULL AND btrim(p) <> ''
$$;

CREATE OR REPLACE FUNCTION public.in_my_subtree(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT target IN (SELECT public.visible_agency_ids())
$$;

CREATE OR REPLACE FUNCTION public.agency_is_archived(a public.agencies)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT a.archived_at IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public.mc_visible_agency_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.id FROM public.agencies a
   WHERE a.provider_company_id = public.current_mc_provider_company_id()
     AND a.archived_at IS NULL
$$;

-- Customer-company visibility incl. MC-direct (agency_id NULL) mappings.
CREATE OR REPLACE FUNCTION public.customer_company_visible(p_company_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p_company_id IN (SELECT public.visible_company_ids())
      OR EXISTS (
        SELECT 1 FROM public.customer_tenant_agencies cta
         WHERE cta.company_id = p_company_id
           AND (cta.agency_id IN (SELECT public.visible_agency_ids())
             OR (cta.agency_id IS NULL
                 AND cta.provider_company_id = public.current_mc_provider_company_id())))
$$;

-- Profile read scope: self, subtree administrator, or MC provider administrator.
CREATE OR REPLACE FUNCTION public.can_view_profile(p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p_user_id = auth.uid()
      OR EXISTS (
        SELECT 1
          FROM public.profiles pr
          JOIN public.agency_administrators aa ON aa.user_id = pr.user_id::text
          JOIN public.agencies a ON a.id = aa.agency_id
         WHERE pr.user_id = p_user_id
           AND (a.id IN (SELECT public.visible_agency_ids())
             OR a.provider_company_id = public.current_mc_provider_company_id()))
$$;

-- ── 13. mc_* CRUD RPCs (service_role only; from 104 + 105 fix) ───────────────
CREATE OR REPLACE FUNCTION public.mc_reject_unknown_status(p_status text)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_status NOT IN ('PENDING','ACTIVE','SUSPENDED','TERMINATED') THEN
    RAISE EXCEPTION 'Unknown agency status "%"', p_status USING ERRCODE = '22023';
  END IF;
  RETURN p_status;
END $$;

CREATE OR REPLACE FUNCTION public.mc_create_agency(
  p_provider_company_id   text,
  p_agency_code           text,
  p_name                  text,
  p_legal_name            text DEFAULT NULL,
  p_contact_name          text DEFAULT NULL,
  p_contact_email         text DEFAULT NULL,
  p_contact_phone         text DEFAULT NULL,
  p_address               text DEFAULT NULL,
  p_city                  text DEFAULT NULL,
  p_state                 text DEFAULT NULL,
  p_country               text DEFAULT 'India',
  p_pincode               text DEFAULT NULL,
  p_notes                 text DEFAULT NULL,
  p_created_by            text DEFAULT NULL,
  p_provider_company_name text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid := gen_random_uuid();
  v_company_id text := 'company_' || v_id::text;
  v_existing agencies;
  v_row agencies;
  v_provider_name text;
BEGIN
  IF p_name IS NULL OR length(btrim(p_name)) = 0 THEN
    RAISE EXCEPTION 'Company name is required.' USING ERRCODE = '22023';
  END IF;
  IF p_agency_code IS NULL OR length(btrim(p_agency_code)) = 0 THEN
    RAISE EXCEPTION 'Agency code is required.' USING ERRCODE = '22023';
  END IF;
  IF p_provider_company_id IS NULL OR length(btrim(p_provider_company_id)) = 0 THEN
    RAISE EXCEPTION 'Provider company is required.' USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_existing FROM agencies WHERE agency_code = p_agency_code LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('agency', to_jsonb(v_existing), 'created', false);
  END IF;

  v_provider_name := coalesce(nullif(btrim(p_provider_company_name), ''), 'Mother Company');
  INSERT INTO companies (id, name, status)
  VALUES (btrim(p_provider_company_id), v_provider_name, 'ACTIVE')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO companies (id, name, status) VALUES (v_company_id, btrim(p_name), 'ACTIVE');

  INSERT INTO agencies (
    id, company_id, provider_company_id, agency_code, name, legal_name,
    contact_name, contact_email, contact_phone, address, city, state, country,
    pincode, notes, status, is_active, created_by
  ) VALUES (
    v_id, v_company_id, btrim(p_provider_company_id), p_agency_code, btrim(p_name),
    nullif(btrim(coalesce(p_legal_name,'')),''), nullif(btrim(coalesce(p_contact_name,'')),''), 
    nullif(btrim(coalesce(p_contact_email,'')),''), nullif(btrim(coalesce(p_contact_phone,'')),''), 
    nullif(btrim(coalesce(p_address,'')),''), nullif(btrim(coalesce(p_city,'')),''), 
    nullif(btrim(coalesce(p_state,'')),''), coalesce(nullif(btrim(coalesce(p_country,'')),''),'India'), 
    nullif(btrim(coalesce(p_pincode,'')),''), nullif(btrim(coalesce(p_notes,'')),''), 
    'PENDING', 0, p_created_by
  ) RETURNING * INTO v_row;

  INSERT INTO agency_status_history (agency_id, from_status, to_status, reason, changed_by)
    VALUES (v_id, NULL, 'PENDING', 'Agency created', p_created_by);

  INSERT INTO agency_audit_entries (agency_id, actor_id, action, entity, entity_id, new_values)
    VALUES (v_id, p_created_by, 'AGENCY_CREATED', 'AGENCY', v_id::text,
      jsonb_build_object('agency_code', p_agency_code, 'name', btrim(p_name), 'status', 'PENDING'));

  RETURN jsonb_build_object('agency', to_jsonb(v_row), 'created', true);
END $$;

CREATE OR REPLACE FUNCTION public.mc_update_agency(
  p_id            uuid,
  p_name          text DEFAULT NULL,
  p_legal_name    text DEFAULT NULL,
  p_contact_name  text DEFAULT NULL,
  p_contact_email text DEFAULT NULL,
  p_contact_phone text DEFAULT NULL,
  p_address       text DEFAULT NULL,
  p_city          text DEFAULT NULL,
  p_state         text DEFAULT NULL,
  p_country       text DEFAULT NULL,
  p_pincode       text DEFAULT NULL,
  p_notes         text DEFAULT NULL,
  p_actor         text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_row agencies;
BEGIN
  UPDATE agencies SET
    name         = coalesce(nullif(btrim(p_name),''), name),
    legal_name   = coalesce(nullif(btrim(p_legal_name),''), legal_name),
    contact_name = coalesce(nullif(btrim(p_contact_name),''), contact_name),
    contact_email= coalesce(nullif(btrim(p_contact_email),''), contact_email),
    contact_phone= coalesce(nullif(btrim(p_contact_phone),''), contact_phone),
    address      = coalesce(nullif(btrim(p_address),''), address),
    city         = coalesce(nullif(btrim(p_city),''), city),
    state        = coalesce(nullif(btrim(p_state),''), state),
    country      = coalesce(nullif(btrim(p_country),''), country),
    pincode      = coalesce(nullif(btrim(p_pincode),''), pincode),
    notes        = coalesce(nullif(btrim(p_notes),''), notes),
    updated_at   = now()
  WHERE id = p_id
  RETURNING * INTO v_row;

  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'Agency not found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO agency_audit_entries (agency_id, actor_id, action, entity, entity_id)
    VALUES (p_id, p_actor, 'AGENCY_UPDATED', 'AGENCY', p_id::text);

  RETURN jsonb_build_object('agency', to_jsonb(v_row));
END $$;

CREATE OR REPLACE FUNCTION public.mc_set_agency_status(
  p_id     uuid,
  p_status text,
  p_reason text DEFAULT NULL,
  p_actor  text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_cur agencies;
  v_row agencies;
BEGIN
  PERFORM mc_reject_unknown_status(p_status);

  SELECT * INTO v_cur FROM agencies WHERE id = p_id FOR UPDATE;
  IF v_cur.id IS NULL THEN
    RAISE EXCEPTION 'Agency not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_cur.status = p_status THEN
    RETURN jsonb_build_object('agency', to_jsonb(v_cur), 'changed', false);
  END IF;
  IF NOT (
    (v_cur.status = 'PENDING'   AND p_status IN ('ACTIVE','SUSPENDED','TERMINATED')) OR
    (v_cur.status = 'ACTIVE'    AND p_status IN ('SUSPENDED','TERMINATED')) OR
    (v_cur.status = 'SUSPENDED' AND p_status IN ('ACTIVE','TERMINATED'))
  ) THEN
    RAISE EXCEPTION 'Invalid status transition % -> %', v_cur.status, p_status USING ERRCODE = '22023';
  END IF;
  IF p_status = 'SUSPENDED' AND (p_reason IS NULL OR length(btrim(p_reason)) = 0) THEN
    RAISE EXCEPTION 'A reason is required to suspend an agency.' USING ERRCODE = '22023';
  END IF;

  UPDATE agencies SET
    status = p_status,
    is_active = CASE WHEN p_status = 'ACTIVE' THEN 1 ELSE 0 END,
    activated_at = CASE WHEN p_status = 'ACTIVE' THEN now() ELSE activated_at END,
    suspended_at = CASE WHEN p_status IN ('SUSPENDED','TERMINATED') THEN now() ELSE suspended_at END,
    suspended_reason = CASE WHEN p_status = 'SUSPENDED' THEN nullif(btrim(coalesce(p_reason,'')),'') ELSE suspended_reason END,
    updated_at = now()
  WHERE id = p_id
  RETURNING * INTO v_row;

  INSERT INTO agency_status_history (agency_id, from_status, to_status, reason, changed_by)
    VALUES (p_id, v_cur.status, p_status, nullif(btrim(coalesce(p_reason,'')),''), p_actor);

  INSERT INTO agency_audit_entries (agency_id, actor_id, action, entity, entity_id, old_values, new_values)
    VALUES (p_id, p_actor, 'AGENCY_' || p_status, 'AGENCY', p_id::text,
      jsonb_build_object('status', v_cur.status, 'is_active', v_cur.is_active),
      jsonb_build_object('status', p_status, 'reason', p_reason));

  RETURN jsonb_build_object('agency', to_jsonb(v_row), 'changed', true);
END $$;

CREATE OR REPLACE FUNCTION public.mc_create_subagency(
  p_parent_id  uuid,
  p_name       text,
  p_created_by text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_parent agencies;
  v_id uuid := gen_random_uuid();
  v_company_id text := 'company_' || v_id::text;
  v_code text := 'SUB-' || upper(substr(v_id::text,1,8));
  v_row agencies;
BEGIN
  IF p_name IS NULL OR length(btrim(p_name)) = 0 THEN
    RAISE EXCEPTION 'Name is required.' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_parent FROM agencies WHERE id = p_parent_id;
  IF v_parent.id IS NULL THEN
    RAISE EXCEPTION 'Parent agency not found' USING ERRCODE = 'P0002';
  END IF;
  IF upper(v_parent.agency_code) LIKE 'SUB-%' THEN
    RAISE EXCEPTION 'A sub-agency cannot be a parent agency.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO companies (id, name, status) VALUES (v_company_id, btrim(p_name), 'ACTIVE');
  INSERT INTO agencies (id, company_id, provider_company_id, agency_code, name, status, is_active, created_by)
    VALUES (v_id, v_company_id, v_parent.provider_company_id, v_code, btrim(p_name), 'PENDING', 0, p_created_by)
    RETURNING * INTO v_row;

  INSERT INTO agency_parent_relationships (child_agency_id, parent_agency_id, created_by)
    VALUES (v_id, p_parent_id, p_created_by);

  INSERT INTO agency_status_history (agency_id, from_status, to_status, reason, changed_by)
    VALUES (v_id, NULL, 'PENDING', 'Sub-agency created', p_created_by);

  RETURN jsonb_build_object('agency', to_jsonb(v_row), 'created', true);
END $$;

CREATE OR REPLACE FUNCTION public.mc_create_customer(
  p_name                text,
  p_agency_id           uuid,
  p_provider_company_id text,
  p_assigned_by         text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_agency agencies;
  v_company_id text := 'cmp_' || replace(gen_random_uuid()::text,'-','');
BEGIN
  IF p_name IS NULL OR length(btrim(p_name)) = 0 THEN
    RAISE EXCEPTION 'Name is required (max 200 characters).' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_agency FROM agencies WHERE id = p_agency_id;
  IF v_agency.id IS NULL THEN
    RAISE EXCEPTION 'Agency not found' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1 FROM customer_tenant_agencies cta
    JOIN companies c ON c.id = cta.company_id
    WHERE cta.agency_id = p_agency_id AND lower(c.name) = lower(btrim(p_name))
  ) THEN
    RAISE EXCEPTION 'A customer named "%" already exists in this agency.', btrim(p_name)
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO companies (id, name, status) VALUES (v_company_id, btrim(p_name), 'ACTIVE');
  INSERT INTO customer_tenant_agencies (company_id, agency_id, provider_company_id, assigned_by)
    VALUES (v_company_id, p_agency_id, p_provider_company_id, p_assigned_by);
  INSERT INTO customer_tenant_agency_history (id, company_id, old_agency_id, new_agency_id, changed_by)
    VALUES (gen_random_uuid()::text, v_company_id, NULL, p_agency_id, p_assigned_by);

  RETURN jsonb_build_object('customer', jsonb_build_object(
    'id', v_company_id, 'name', btrim(p_name), 'agencyId', p_agency_id, 'status', 'ACTIVE'), 'created', true);
END $$;

CREATE OR REPLACE FUNCTION public.mc_reassign_customer(
  p_company_id    text,
  p_new_agency_id uuid,
  p_assigned_by   text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_old uuid;
BEGIN
  SELECT agency_id INTO v_old FROM customer_tenant_agencies WHERE company_id = p_company_id FOR UPDATE;
  IF v_old IS NULL THEN
    RAISE EXCEPTION 'Customer not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM agencies WHERE id = p_new_agency_id) THEN
    RAISE EXCEPTION 'Agency not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_old = p_new_agency_id THEN
    RAISE EXCEPTION 'Customer is already assigned to that agency.' USING ERRCODE = '22023';
  END IF;

  UPDATE customer_tenant_agencies
    SET agency_id = p_new_agency_id, assigned_by = p_assigned_by, assigned_at = now()
    WHERE company_id = p_company_id;
  INSERT INTO customer_tenant_agency_history (id, company_id, old_agency_id, new_agency_id, changed_by)
    VALUES (gen_random_uuid()::text, p_company_id, v_old, p_new_agency_id, p_assigned_by);

  RETURN jsonb_build_object('customer', jsonb_build_object('id', p_company_id, 'agencyId', p_new_agency_id));
END $$;

CREATE OR REPLACE FUNCTION public.mc_set_customer_access(
  p_company_id text,
  p_status     text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_status NOT IN ('ACTIVE','SUSPENDED') THEN
    RAISE EXCEPTION 'Access must be ACTIVE or SUSPENDED.' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM companies WHERE id = p_company_id) THEN
    RAISE EXCEPTION 'Customer not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE companies SET status = p_status WHERE id = p_company_id;
  RETURN jsonb_build_object('customer', jsonb_build_object('id', p_company_id, 'status', p_status));
END $$;

-- ── 14. Function privileges ──────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.current_role_name()                      FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_agency_id()                      FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_agency_provider_company_id()     FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_mc_provider_company_id()         FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_mc_permissions()                 FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.visible_agency_ids()                     FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.visible_company_ids()                    FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.in_my_subtree(uuid)                      FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.agency_is_archived(public.agencies)      FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mc_visible_agency_ids()                  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.customer_company_visible(text)           FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_view_profile(uuid)                   FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.agency_status_history_mirror()           FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_supabase_user()                     FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_reject_unknown_status(text)           FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_create_agency(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_update_agency(uuid,text,text,text,text,text,text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_set_agency_status(uuid,text,text,text)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_create_subagency(uuid,text,text)        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_create_customer(text,uuid,text,text)    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_reassign_customer(text,uuid,text)       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_set_customer_access(text,text)          FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.current_role_name()              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.current_agency_id()              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.current_agency_provider_company_id() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.current_mc_provider_company_id() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.current_mc_permissions()         TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.visible_agency_ids()             TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.visible_company_ids()            TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.in_my_subtree(uuid)              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.agency_is_archived(public.agencies) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mc_visible_agency_ids()          TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.customer_company_visible(text)   TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_view_profile(uuid)           TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mc_create_agency(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_update_agency(uuid,text,text,text,text,text,text,text,text,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_set_agency_status(uuid,text,text,text)  TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_create_subagency(uuid,text,text)        TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_create_customer(text,uuid,text,text)    TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_reassign_customer(text,uuid,text)       TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_set_customer_access(text,text)          TO service_role;

-- ── 15. Table privileges ─────────────────────────────────────────────────────
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.companies, public.agencies, public.agency_parent_relationships,
  public.customer_tenant_agencies, public.customer_tenant_agency_history,
  public.agency_status_history, public.agency_audit_entries,
  public.agency_administrators, public.profiles, public.mother_company_admins,
  public.supabase_users
TO authenticated;

GRANT ALL ON
  public.companies, public.agencies, public.agency_parent_relationships,
  public.customer_tenant_agencies, public.customer_tenant_agency_history,
  public.agency_status_history, public.agency_audit_entries,
  public.agency_administrators, public.profiles, public.mother_company_admins,
  public.supabase_users
TO service_role;

-- ── 16. RLS enable + policies ────────────────────────────────────────────────
ALTER TABLE public.companies                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agencies                      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agency_parent_relationships   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_tenant_agencies      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_tenant_agency_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agency_status_history         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agency_audit_entries          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agency_administrators         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles                      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mother_company_admins         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supabase_users                ENABLE ROW LEVEL SECURITY;

-- companies: subtree/MC-provider reads; creates by MC admin or active tenant admin.
CREATE POLICY companies_subtree_read ON public.companies
  FOR SELECT TO authenticated
  USING (id IN (SELECT public.visible_company_ids()));
CREATE POLICY companies_app_insert ON public.companies
  FOR INSERT TO authenticated
  WITH CHECK (public.current_mc_provider_company_id() IS NOT NULL
           OR public.current_agency_id() IS NOT NULL);
CREATE POLICY companies_subtree_update ON public.companies
  FOR UPDATE TO authenticated
  USING (id IN (SELECT public.visible_company_ids()))
  WITH CHECK (id IN (SELECT public.visible_company_ids()));

-- agencies: reads via subtree (MC inherits provider branch); writes scoped.
CREATE POLICY agencies_subtree_read ON public.agencies
  FOR SELECT TO authenticated
  USING (id IN (SELECT public.visible_agency_ids()));
CREATE POLICY agencies_app_insert ON public.agencies
  FOR INSERT TO authenticated
  WITH CHECK (
    provider_company_id = public.current_mc_provider_company_id()
    OR provider_company_id = public.current_agency_provider_company_id())
  ;
CREATE POLICY agencies_subtree_update ON public.agencies
  FOR UPDATE TO authenticated
  USING (id IN (SELECT public.visible_agency_ids()))
  WITH CHECK (id IN (SELECT public.visible_agency_ids()));
CREATE POLICY agencies_mc_admin_delete ON public.agencies
  FOR DELETE TO authenticated
  USING (provider_company_id = public.current_mc_provider_company_id());

-- agency_parent_relationships
CREATE POLICY rel_subtree_read ON public.agency_parent_relationships
  FOR SELECT TO authenticated
  USING (parent_agency_id IN (SELECT public.visible_agency_ids())
      OR child_agency_id IN (SELECT public.visible_agency_ids()));
CREATE POLICY rel_app_insert ON public.agency_parent_relationships
  FOR INSERT TO authenticated
  WITH CHECK (parent_agency_id = public.current_agency_id()
           OR parent_agency_id IN (SELECT public.visible_agency_ids()));

-- customer_tenant_agencies (agency_id NULL = MC-direct customer)
CREATE POLICY cta_subtree_read ON public.customer_tenant_agencies
  FOR SELECT TO authenticated
  USING (agency_id IN (SELECT public.visible_agency_ids())
      OR (agency_id IS NULL
          AND provider_company_id = public.current_mc_provider_company_id()));
CREATE POLICY cta_app_insert ON public.customer_tenant_agencies
  FOR INSERT TO authenticated
  WITH CHECK (
    (agency_id IS NULL AND provider_company_id = public.current_mc_provider_company_id())
    OR agency_id = public.current_agency_id()
    OR agency_id IN (SELECT public.visible_agency_ids()));
CREATE POLICY cta_subtree_update ON public.customer_tenant_agencies
  FOR UPDATE TO authenticated
  USING (agency_id IN (SELECT public.visible_agency_ids())
      OR (agency_id IS NULL
          AND provider_company_id = public.current_mc_provider_company_id()))
  WITH CHECK (
    (agency_id IS NULL AND provider_company_id = public.current_mc_provider_company_id())
    OR agency_id = public.current_agency_id()
    OR agency_id IN (SELECT public.visible_agency_ids()));

-- customer_tenant_agency_history: append-only for clients.
CREATE POLICY ctah_read ON public.customer_tenant_agency_history
  FOR SELECT TO authenticated
  USING (public.customer_company_visible(company_id));
CREATE POLICY ctah_app_insert ON public.customer_tenant_agency_history
  FOR INSERT TO authenticated
  WITH CHECK (public.customer_company_visible(company_id));
CREATE POLICY ctah_no_update ON public.customer_tenant_agency_history
  AS RESTRICTIVE FOR UPDATE TO authenticated USING (false) WITH CHECK (false);
CREATE POLICY ctah_no_delete ON public.customer_tenant_agency_history
  AS RESTRICTIVE FOR DELETE TO authenticated USING (false);

-- agency_status_history: append-only for clients (114).
CREATE POLICY ash_subtree_read ON public.agency_status_history
  FOR SELECT TO authenticated
  USING (agency_id IN (SELECT public.visible_agency_ids()));
CREATE POLICY ash_app_insert ON public.agency_status_history
  FOR INSERT TO authenticated
  WITH CHECK (agency_id IN (SELECT public.visible_agency_ids()));
CREATE POLICY ash_no_update ON public.agency_status_history
  AS RESTRICTIVE FOR UPDATE TO authenticated USING (false) WITH CHECK (false);
CREATE POLICY ash_no_delete ON public.agency_status_history
  AS RESTRICTIVE FOR DELETE TO authenticated USING (false);

-- agency_audit_entries: append-only for clients (114).
CREATE POLICY aae_subtree_read ON public.agency_audit_entries
  FOR SELECT TO authenticated
  USING (agency_id IN (SELECT public.visible_agency_ids()));
CREATE POLICY aae_app_insert ON public.agency_audit_entries
  FOR INSERT TO authenticated
  WITH CHECK (agency_id IN (SELECT public.visible_agency_ids()));
CREATE POLICY aae_no_update ON public.agency_audit_entries
  AS RESTRICTIVE FOR UPDATE TO authenticated USING (false) WITH CHECK (false);
CREATE POLICY aae_no_delete ON public.agency_audit_entries
  AS RESTRICTIVE FOR DELETE TO authenticated USING (false);

-- agency_administrators: subtree read; writes service_role only (106).
CREATE POLICY agency_admins_subtree_read ON public.agency_administrators
  FOR SELECT TO authenticated
  USING (agency_id IN (SELECT public.visible_agency_ids()));
CREATE POLICY agency_admins_no_insert ON public.agency_administrators
  FOR INSERT TO authenticated WITH CHECK (false);
CREATE POLICY agency_admins_no_update ON public.agency_administrators
  FOR UPDATE TO authenticated USING (false) WITH CHECK (false);
CREATE POLICY agency_admins_no_delete ON public.agency_administrators
  FOR DELETE TO authenticated USING (false);

-- profiles: scoped read (self / subtree admin / MC provider admin); writes service_role only.
CREATE POLICY profiles_scoped_read ON public.profiles
  FOR SELECT TO authenticated
  USING (public.can_view_profile(user_id));
CREATE POLICY profiles_no_insert ON public.profiles
  FOR INSERT TO authenticated WITH CHECK (false);
CREATE POLICY profiles_no_update ON public.profiles
  FOR UPDATE TO authenticated USING (false) WITH CHECK (false);
CREATE POLICY profiles_no_delete ON public.profiles
  FOR DELETE TO authenticated USING (false);

-- mother_company_admins: deny-all for clients (103); resolvers are SECURITY DEFINER.
CREATE POLICY mc_admins_no_read   ON public.mother_company_admins FOR SELECT   TO authenticated USING (false);
CREATE POLICY mc_admins_no_insert ON public.mother_company_admins FOR INSERT   TO authenticated WITH CHECK (false);
CREATE POLICY mc_admins_no_update ON public.mother_company_admins FOR UPDATE   TO authenticated USING (false) WITH CHECK (false);
CREATE POLICY mc_admins_no_delete ON public.mother_company_admins FOR DELETE   TO authenticated USING (false);

-- supabase_users: email visible only for administrators in the caller's scope.
CREATE POLICY supabase_users_scoped_read ON public.supabase_users
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.agency_administrators aa
     WHERE aa.user_id = supabase_users.id::text
       AND aa.agency_id IN (SELECT public.visible_agency_ids())));
CREATE POLICY supabase_users_no_write ON public.supabase_users
  FOR INSERT TO authenticated WITH CHECK (false);
CREATE POLICY supabase_users_no_update ON public.supabase_users
  FOR UPDATE TO authenticated USING (false) WITH CHECK (false);
CREATE POLICY supabase_users_no_delete ON public.supabase_users
  FOR DELETE TO authenticated USING (false);

COMMIT;

-- ============================================================================
-- BOOTSTRAP (run ONCE manually in the TEST project SQL Editor, after creating
-- the first Mother Company Auth user in Dashboard → Authentication → Users):
--
--   INSERT INTO public.mother_company_admins (user_id, permissions, provider_company_id, is_active)
--   VALUES ('<test-mc-auth-uuid>', ARRAY[
--     'mother_company.agencies.view','mother_company.agencies.create',
--     'mother_company.agencies.edit','mother_company.agencies.status',
--     'mother_company.agencies.admins.manage','agency_control.subagencies.view',
--     'agency_control.subagencies.create','agency_control.agencies.manage',
--     'agency_control.customers.manage'], 'default', true)
--   ON CONFLICT (user_id) DO UPDATE SET permissions = EXCLUDED.permissions,
--     provider_company_id = EXCLUDED.provider_company_id,
--     is_active = true, updated_at = now();
--
-- VERIFY (test project, SQL Editor):
--   SELECT table_name FROM information_schema.tables
--    WHERE table_schema='public' ORDER BY 1;              -- 11 tables listed above
--   SELECT id, name, status FROM public.companies;        -- 'default' ACTIVE
--   SELECT tablename, rowsecurity FROM pg_tables
--    WHERE schemaname='public' ORDER BY 1;                -- all rowsecurity = true
--   SELECT has_function_privilege('anon','public.current_mc_permissions()','EXECUTE');        -- false
--   SELECT has_function_privilege('anon','public.mc_create_agency(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text)','EXECUTE'); -- false
-- ============================================================================
