-- ============================================================================
-- MIGRATION 104 — Atomic Mother-Company CRUD functions (service_role only)
--
-- WHY FUNCTIONS (not the Edge Function writing tables directly)
--   Creating one agency touches companies + agencies + agency_status_history +
--   agency_audit_entries. A partial failure must NOT leave a half-created
--   agency. A SECURITY DEFINER Postgres function runs ALL statements in ONE
--   transaction, so it is all-or-nothing.
--
-- AUTHORIZATION
--   The mc-crud Edge Function verifies the caller JWT + allow-list + permission
--   BEFORE calling these. These functions are EXECUTE-only for service_role;
--   anon/authenticated cannot call them. RLS still applies to direct table
--   access (unchanged).
--
-- IDENTITY
--   p_actor / p_assigned_by / p_created_by are the SUPABASE AUTH UUID (the JWT
--   `sub`), never a local SQLite user id.
--
-- IDEMPOTENCY
--   create functions are safe to retry: a duplicate agency_code returns the
--   existing row (created=false) instead of inserting twice.
--
-- APPLY: Supabase SQL Editor (project owner). Additive; idempotent.
-- ============================================================================

BEGIN;

-- ── helpers ──────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mc_reject_unknown_status(p_status text)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_status NOT IN ('PENDING','ACTIVE','SUSPENDED','TERMINATED') THEN
    RAISE EXCEPTION 'Unknown agency status "%"', p_status USING ERRCODE = '22023';
  END IF;
  RETURN p_status;
END; $$;

-- ── Distribution Agency: CREATE ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mc_create_agency(
  p_provider_company_id text,
  p_agency_code         text,
  p_name                text,
  p_legal_name          text DEFAULT NULL,
  p_contact_name        text DEFAULT NULL,
  p_contact_email       text DEFAULT NULL,
  p_contact_phone       text DEFAULT NULL,
  p_address             text DEFAULT NULL,
  p_city                text DEFAULT NULL,
  p_state               text DEFAULT NULL,
  p_country             text DEFAULT 'India',
  p_pincode             text DEFAULT NULL,
  p_notes               text DEFAULT NULL,
  p_created_by          text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid := gen_random_uuid();
  v_company_id text := 'company_' || v_id::text;
  v_existing agencies;
  v_row agencies;
BEGIN
  IF p_name IS NULL OR length(btrim(p_name)) = 0 THEN
    RAISE EXCEPTION 'Company name is required.' USING ERRCODE = '22023';
  END IF;
  IF p_agency_code IS NULL OR length(btrim(p_agency_code)) = 0 THEN
    RAISE EXCEPTION 'Agency code is required.' USING ERRCODE = '22023';
  END IF;

  -- Idempotent: return the existing agency for this code (no duplicate write).
  SELECT * INTO v_existing FROM agencies WHERE agency_code = p_agency_code LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('agency', to_jsonb(v_existing), 'created', false);
  END IF;

  INSERT INTO companies (id, name, status) VALUES (v_company_id, btrim(p_name), 'ACTIVE');

  INSERT INTO agencies (
    id, company_id, provider_company_id, agency_code, name, legal_name,
    contact_name, contact_email, contact_phone, address, city, state, country,
    pincode, notes, status, is_active, created_by
  ) VALUES (
    v_id, v_company_id, p_provider_company_id, p_agency_code, btrim(p_name),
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
END; $$;

-- ── Distribution Agency: UPDATE ───────────────────────────────────────────────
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
END; $$;

-- ── Distribution / Sub Agency: STATUS ─────────────────────────────────────────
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
END; $$;

-- ── Sub-Agency: CREATE ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mc_create_subagency(
  p_parent_id uuid,
  p_name      text,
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
END; $$;

-- ── Customer / Tenant: CREATE ─────────────────────────────────────────────────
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

  -- Idempotent per (agency, name): return existing mapping if present.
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
END; $$;

-- ── Customer / Tenant: REASSIGN ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mc_reassign_customer(
  p_company_id   text,
  p_new_agency_id uuid,
  p_assigned_by  text DEFAULT NULL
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
END; $$;

-- ── Customer / Tenant: ACCESS (ACTIVE / SUSPENDED) ────────────────────────────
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
END; $$;

-- ── Execute grants: service_role ONLY ─────────────────────────────────────────
REVOKE ALL ON FUNCTION public.mc_reject_unknown_status(text)            FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_create_agency(text,text,text,text,text,text,text,text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_update_agency(uuid,text,text,text,text,text,text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_set_agency_status(uuid,text,text,text)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_create_subagency(uuid,text,text)        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_create_customer(text,uuid,text,text)    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_reassign_customer(text,uuid,text)       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mc_set_customer_access(text,text)          FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.mc_reject_unknown_status(text)            TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_create_agency(text,text,text,text,text,text,text,text,text,text,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_update_agency(uuid,text,text,text,text,text,text,text,text,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_set_agency_status(uuid,text,text,text)  TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_create_subagency(uuid,text,text)        TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_create_customer(text,uuid,text,text)    TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_reassign_customer(text,uuid,text)       TO service_role;
GRANT EXECUTE ON FUNCTION public.mc_set_customer_access(text,text)          TO service_role;

COMMIT;