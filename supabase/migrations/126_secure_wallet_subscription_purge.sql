-- supabase/migrations/126_secure_wallet_subscription_purge.sql
-- Secure factory reset purge for Wallet & Subscription Management tables
-- Replaces unsafe global purge (migration 125) with company-scoped, authorized operation

-- ============================================================
-- 1. SECURE PURGE FUNCTION
-- ============================================================
CREATE OR REPLACE FUNCTION purge_wallet_subscription_data(p_target_company_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
SET statement_timeout = '60s'
AS $$
DECLARE
  v_caller_role TEXT;
  v_is_platform BOOLEAN;
  v_company_exists BOOLEAN;
  v_deleted_wallets BIGINT := 0;
  v_deleted_subscriptions BIGINT := 0;
  v_deleted_renewals BIGINT := 0;
  v_deleted_webhooks BIGINT := 0;
  v_wallet_balance BIGINT;
BEGIN
  -- Validate input
  IF p_target_company_id IS NULL OR p_target_company_id = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_COMPANY_ID', 'message', 'Target company ID is required');
  END IF;

  -- Prevent purging the default/platform company
  IF p_target_company_id = 'default' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'FORBIDDEN_COMPANY', 'message', 'Cannot purge the default platform company');
  END IF;

  -- Verify target company exists
  SELECT EXISTS (SELECT 1 FROM public.companies WHERE id = p_target_company_id) INTO v_company_exists;
  IF NOT v_company_exists THEN
    RETURN jsonb_build_object('ok', false, 'error', 'COMPANY_NOT_FOUND', 'message', 'Target company does not exist');
  END IF;

  -- Authorization: only platform role or service_role can execute
  -- SECURITY DEFINER function runs with owner privileges; we check the JWT role
  SELECT COALESCE(current_role_name(), 'unknown') INTO v_caller_role;
  v_is_platform := (v_caller_role = 'platform');

  -- Allow service_role (which bypasses RLS and has no profile) to execute
  -- The backend must validate authorization before invoking this RPC
  IF NOT v_is_platform THEN
    -- Check if running as service_role (no auth.uid())
    IF auth.uid() IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'UNAUTHORIZED', 'message', 'Only platform administrators can purge wallet/subscription data');
    END IF;
  END IF;

  -- Delete in FK dependency order (children first)
  -- 1. payment_webhook_events (references subscription_id, company_id)
  DELETE FROM payment_webhook_events
  WHERE company_id = p_target_company_id;
  GET DIAGNOSTICS v_deleted_webhooks = ROW_COUNT;

  -- 2. subscription_renewal_attempts (references subscription_id, company_id)
  DELETE FROM subscription_renewal_attempts
  WHERE company_id = p_target_company_id;
  GET DIAGNOSTICS v_deleted_renewals = ROW_COUNT;

  -- 3. subscriptions (references plan_id, company_id)
  DELETE FROM subscriptions
  WHERE company_id = p_target_company_id;
  GET DIAGNOSTICS v_deleted_subscriptions = ROW_COUNT;

  -- 4. wallets (company_id is PK)
  -- Get balance for reporting before deletion
  SELECT balance_minor INTO v_wallet_balance
  FROM wallets
  WHERE company_id = p_target_company_id;

  DELETE FROM wallets
  WHERE company_id = p_target_company_id;
  GET DIAGNOSTICS v_deleted_wallets = ROW_COUNT;

  -- NOTE: wallet_transactions is NOT deleted - immutable financial ledger
  -- NOTE: subscription_plans is NOT deleted - shared plans may be used by other companies

  RETURN jsonb_build_object(
    'ok', true,
    'target_company_id', p_target_company_id,
    'wallet_balance_before_purge', COALESCE(v_wallet_balance, 0),
    'deleted', jsonb_build_object(
      'wallets', v_deleted_wallets,
      'subscriptions', v_deleted_subscriptions,
      'renewal_attempts', v_deleted_renewals,
      'payment_webhook_events', v_deleted_webhooks
    ),
    'preserved', jsonb_build_object(
      'wallet_transactions', 'immutable ledger retained',
      'subscription_plans', 'shared plans retained'
    )
  );
EXCEPTION WHEN OTHERS THEN
  -- Let the exception propagate; PostgreSQL will roll back the transaction
  RAISE;
END;
$$;

-- ============================================================
-- 2. EXECUTE PERMISSIONS
-- ============================================================
-- Revoke default PUBLIC execution
REVOKE ALL ON FUNCTION purge_wallet_subscription_data(TEXT) FROM PUBLIC, anon, authenticated;
-- Grant only to service_role (trusted server-side caller)
GRANT EXECUTE ON FUNCTION purge_wallet_subscription_data(TEXT) TO service_role;

-- ============================================================
-- 3. DROP UNSAFE LEGACY FUNCTION
-- ============================================================
-- The unsafe global purge function (migration 125) is removed
DROP FUNCTION IF EXISTS purge_wallet_subscription_data();