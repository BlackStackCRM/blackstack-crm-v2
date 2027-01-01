-- Phase 1H DOWN migration: revert legal_name + address support for customer tenants
-- =========================================================================
-- Reverses supabase/migrations/20261231123400_phase1h_customer_legal_address.sql
-- WARNING: DROPS columns legal_name, address, city, state, country, pincode from
-- public.companies. Any data stored in those columns will be LOST. Run only
-- after confirming no production data depends on them, or after exporting.
-- =========================================================================
-- NOT APPLIED TO PRODUCTION: apply only after explicit operator approval.
-- =========================================================================

-- Restore mc_create_customer to its original 4-arg signature (migration 120).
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

REVOKE ALL ON FUNCTION public.mc_create_customer(text,uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mc_create_customer(text,uuid,text,text) TO service_role;

-- Drop the Phase 1H columns from companies (DATA LOSS for legal_name/address/city/state/country/pincode).
ALTER TABLE public.companies
  DROP COLUMN IF EXISTS legal_name,
  DROP COLUMN IF EXISTS address,
  DROP COLUMN IF EXISTS city,
  DROP COLUMN IF EXISTS state,
  DROP COLUMN IF EXISTS country,
  DROP COLUMN IF EXISTS pincode;
