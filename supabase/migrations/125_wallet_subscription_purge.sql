-- supabase/migrations/125_wallet_subscription_purge.sql
-- Factory reset purge for Wallet & Subscription Management tables
-- Handles immutable ledger trigger by disabling it during reset

CREATE OR REPLACE FUNCTION purge_wallet_subscription_data()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted_wallets INTEGER;
  v_deleted_transactions INTEGER;
  v_deleted_plans INTEGER;
  v_deleted_subscriptions INTEGER;
  v_deleted_renewals INTEGER;
  v_deleted_webhooks INTEGER;
BEGIN
  -- Disable immutable ledger triggers temporarily
  ALTER TABLE wallet_transactions DISABLE TRIGGER wallet_transactions_no_update;
  ALTER TABLE wallet_transactions DISABLE TRIGGER wallet_transactions_no_delete;

  -- Delete in dependency order (children first)
  DELETE FROM payment_webhook_events;
  GET DIAGNOSTICS v_deleted_webhooks = ROW_COUNT;

  DELETE FROM subscription_renewal_attempts;
  GET DIAGNOSTICS v_deleted_renewals = ROW_COUNT;

  DELETE FROM wallet_transactions;
  GET DIAGNOSTICS v_deleted_transactions = ROW_COUNT;

  DELETE FROM subscriptions;
  GET DIAGNOSTICS v_deleted_subscriptions = ROW_COUNT;

  DELETE FROM subscription_plans;
  GET DIAGNOSTICS v_deleted_plans = ROW_COUNT;

  DELETE FROM wallets;
  GET DIAGNOSTICS v_deleted_wallets = ROW_COUNT;

  -- Re-enable immutable ledger triggers
  ALTER TABLE wallet_transactions ENABLE TRIGGER wallet_transactions_no_update;
  ALTER TABLE wallet_transactions ENABLE TRIGGER wallet_transactions_no_delete;

  RETURN jsonb_build_object(
    'ok', true,
    'deleted', jsonb_build_object(
      'wallets', v_deleted_wallets,
      'wallet_transactions', v_deleted_transactions,
      'subscription_plans', v_deleted_plans,
      'subscriptions', v_deleted_subscriptions,
      'renewal_attempts', v_deleted_renewals,
      'payment_webhook_events', v_deleted_webhooks
    )
  );
EXCEPTION WHEN OTHERS THEN
  -- Re-enable triggers on failure
  ALTER TABLE wallet_transactions ENABLE TRIGGER wallet_transactions_no_update;
  ALTER TABLE wallet_transactions ENABLE TRIGGER wallet_transactions_no_delete;
  RAISE;
END;
$$;
