-- Phase 1H: Legal Name + Address support for customer tenants (W3/W5/W6)
-- =====================================================================
-- Customer tenants are `companies` rows linked via customer_tenant_agencies.
-- The `companies` table previously stored only `id, name, status`. This
-- migration adds the legal-name + structured-address fields so tenants carry
-- the same approved account fields as agencies (W1/W2/W4), keeping W1-W6
-- consistent. All new columns are nullable (additive, non-breaking).
-- =====================================================================
-- NOT APPLIED TO PRODUCTION: apply only after explicit operator approval
-- and genuine production identities are available. Down migration drops the
-- added columns (reversible).
-- =====================================================================

ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS legal_name text,
  ADD COLUMN IF NOT EXISTS address text,
  ADD COLUMN IF NOT EXISTS city text,
  ADD COLUMN IF NOT EXISTS state text,
  ADD COLUMN IF NOT EXISTS country text DEFAULT 'India',
  ADD COLUMN IF NOT EXISTS pincode text;

-- ---------------------------------------------------------------------------
-- mc_create_customer: persist legal_name + address (backward compatible: the
-- original 4-arg call still works because the new trailing params have
-- defaults). Service-role RPC; grant/revoke mirrors migration 120.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.mc_create_customer(
  p_name                text,
  p_agency_id           uuid,
  p_provider_company_id text,
  p_assigned_by         text DEFAULT NULL,
  p_legal_name          text DEFAULT NULL,
  p_address             text DEFAULT NULL,
  p_city                text DEFAULT NULL,
  p_state               text DEFAULT NULL,
  p_country             text DEFAULT 'India',
  p_pincode             text DEFAULT NULL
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

  INSERT INTO companies (
    id, name, legal_name, address, city, state, country, pincode, status
  ) VALUES (
    v_company_id, btrim(p_name),
    nullif(btrim(coalesce(p_legal_name,'')),''),
    nullif(btrim(coalesce(p_address,'')),''),
    nullif(btrim(coalesce(p_city,'')),''),
    nullif(btrim(coalesce(p_state,'')),''),
    coalesce(nullif(btrim(coalesce(p_country,'')),''),'India'),
    nullif(btrim(coalesce(p_pincode,'')),''),
    'ACTIVE'
  );

  INSERT INTO customer_tenant_agencies (company_id, agency_id, provider_company_id, assigned_by)
    VALUES (v_company_id, p_agency_id, p_provider_company_id, p_assigned_by);

  INSERT INTO customer_tenant_agency_history (id, company_id, old_agency_id, new_agency_id, changed_by)
    VALUES (gen_random_uuid()::text, v_company_id, NULL, p_agency_id, p_assigned_by);

  RETURN jsonb_build_object('customer', jsonb_build_object(
    'id', v_company_id, 'name', btrim(p_name),
    'legal_name', nullif(btrim(coalesce(p_legal_name,'')),''),
    'address', nullif(btrim(coalesce(p_address,'')),''),
    'city', nullif(btrim(coalesce(p_city,'')),''),
    'state', nullif(btrim(coalesce(p_state,'')),''),
    'country', coalesce(nullif(btrim(coalesce(p_country,'')),''),'India'),
    'pincode', nullif(btrim(coalesce(p_pincode,'')),''),
    'agencyId', p_agency_id, 'status', 'ACTIVE'), 'created', true);
END $$;

REVOKE ALL ON FUNCTION public.mc_create_customer(text,uuid,text,text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mc_create_customer(text,uuid,text,text,text,text,text,text,text,text) TO service_role;
