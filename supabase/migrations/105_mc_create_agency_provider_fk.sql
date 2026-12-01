-- ============================================================================
-- MIGRATION 105 — BLOCKER-1 FIX: provider-company FK resolution for agency create
--
-- PROBLEM
--   mc_create_agency (104) inserts agencies.provider_company_id (FK -> companies.id)
--   using the caller's LOCAL provider slug. If that companies row does not exist
--   in the cloud, the INSERT raises a foreign-key violation and the whole
--   transaction rolls back (agency.create -> 502).
--
-- FIX (smallest safe, idempotent, fail-closed)
--   Before inserting the agency, ensure the FK target exists using the SAME id
--   (never a generated/substituted UUID) with ON CONFLICT (id) DO NOTHING, so an
--   existing company's data is preserved. An optional p_provider_company_name
--   supplies the display name; the id is always the caller's exact value.
--   Empty provider id -> fail closed (no insert).
--
-- MIGRATION STRATEGY
--   Forward-only. 104 is left intact (production application status is treated as
--   uncertain). This DROPs the old 14-arg signature and recreates it with the
--   added optional name param, then re-applies service_role-only EXECUTE.
--
-- APPLY: Supabase SQL Editor (project owner). Additive/forward-only; idempotent.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.mc_create_agency(
  text,text,text,text,text,text,text,text,text,text,text,text,text,text
);

CREATE FUNCTION public.mc_create_agency(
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
  -- Fail closed: a provider company id is mandatory (it is the FK target).
  IF p_provider_company_id IS NULL OR length(btrim(p_provider_company_id)) = 0 THEN
    RAISE EXCEPTION 'Provider company is required.' USING ERRCODE = '23502';
  END IF;

  -- Idempotent: return the existing agency for this code (no duplicate write).
  SELECT * INTO v_existing FROM agencies WHERE agency_code = p_agency_code LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('agency', to_jsonb(v_existing), 'created', false);
  END IF;

  -- BLOCKER-1: guarantee the FK target exists, preserving the caller's id and
  -- any existing company data (ON CONFLICT DO NOTHING).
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
END; $$;

REVOKE ALL ON FUNCTION public.mc_create_agency(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mc_create_agency(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text) TO service_role;

COMMIT;