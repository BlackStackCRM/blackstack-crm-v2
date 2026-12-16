-- supabase/migrations/123_wallet_subscription_rpcs.sql
-- Atomic RPC functions for Wallet & Subscription Management
-- Phase 3 of 100% Supabase migration

-- ============================================================
-- 1. CREDIT WALLET
-- Atomic: sender balance check + sender debit + recipient credit + ledger insert
-- ============================================================
CREATE OR REPLACE FUNCTION credit_wallet(
  p_sender_company_id TEXT,
  p_target_company_id TEXT,
  p_amount_minor BIGINT,
  p_idempotency_key TEXT,
  p_request_hash TEXT,
  p_description TEXT DEFAULT NULL,
  p_sender_account_type TEXT DEFAULT 'platform',
  p_receiver_account_type TEXT DEFAULT 'platform',
  p_created_by TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sender_balance BIGINT;
  v_recipient_balance BIGINT;
  v_sender_after BIGINT;
  v_recipient_after BIGINT;
  v_existing_idempotency TEXT;
  v_existing_hash TEXT;
  v_tx_id TEXT;
BEGIN
  -- Check idempotency
  SELECT idempotency_key, request_hash INTO v_existing_idempotency, v_existing_hash
  FROM wallet_transactions
  WHERE idempotency_key = p_idempotency_key;

  IF v_existing_idempotency IS NOT NULL THEN
    IF v_existing_hash != p_request_hash THEN
      RETURN jsonb_build_object('error', 'IDEMPOTENCY_CONFLICT', 'message', 'Idempotency key reused with different payload');
    END IF;
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'message', 'Duplicate request');
  END IF;

  -- Validate amount
  IF p_amount_minor <= 0 THEN
    RETURN jsonb_build_object('error', 'INVALID_AMOUNT', 'message', 'Amount must be positive');
  END IF;

  -- Lock sender wallet (if sender exists)
  IF p_sender_company_id IS NOT NULL THEN
    SELECT balance_minor INTO v_sender_balance
    FROM wallets
    WHERE company_id = p_sender_company_id
    FOR UPDATE;

    IF v_sender_balance IS NULL THEN
      RETURN jsonb_build_object('error', 'SENDER_WALLET_NOT_FOUND', 'message', 'Sender wallet not found');
    END IF;

    IF v_sender_balance < p_amount_minor THEN
      RETURN jsonb_build_object('error', 'INSUFFICIENT_BALANCE', 'message', 'Insufficient wallet balance');
    END IF;

    v_sender_after := v_sender_balance - p_amount_minor;

    UPDATE wallets
    SET balance_minor = v_sender_after,
        updated_at = NOW()
    WHERE company_id = p_sender_company_id
      AND balance_minor = v_sender_balance;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('error', 'CONCURRENT_MODIFICATION', 'message', 'Balance changed concurrently');
    END IF;
  END IF;

  -- Lock and update recipient wallet
  SELECT balance_minor INTO v_recipient_balance
  FROM wallets
  WHERE company_id = p_target_company_id
  FOR UPDATE;

  IF v_recipient_balance IS NULL THEN
    -- Create wallet if not exists
    INSERT INTO wallets (company_id, balance_minor, currency)
    VALUES (p_target_company_id, 0, 'INR')
    ON CONFLICT (company_id) DO NOTHING;
    v_recipient_balance := 0;
  END IF;

  v_recipient_after := v_recipient_balance + p_amount_minor;

  UPDATE wallets
  SET balance_minor = v_recipient_after,
      updated_at = NOW()
  WHERE company_id = p_target_company_id;

  -- Insert ledger entry
  v_tx_id := 'wtx_' || gen_random_uuid()::TEXT;

  INSERT INTO wallet_transactions (
    id, idempotency_key, request_hash, sender_company_id, receiver_company_id,
    sender_account_type, receiver_account_type, amount_minor,
    transaction_type, sender_previous_minor, sender_updated_minor,
    receiver_previous_minor, receiver_updated_minor, description, status, created_by
  ) VALUES (
    v_tx_id, p_idempotency_key, p_request_hash,
    p_sender_company_id, p_target_company_id,
    p_sender_account_type, p_receiver_account_type, p_amount_minor,
    'CREDIT',
    CASE WHEN p_sender_company_id IS NOT NULL THEN v_sender_balance ELSE NULL END,
    CASE WHEN p_sender_company_id IS NOT NULL THEN v_sender_after ELSE NULL END,
    v_recipient_balance, v_recipient_after,
    p_description, 'COMPLETED', p_created_by
  );

  RETURN jsonb_build_object(
    'ok', true,
    'transaction_id', v_tx_id,
    'sender_balance', CASE WHEN p_sender_company_id IS NOT NULL THEN v_sender_after ELSE NULL END,
    'recipient_balance', v_recipient_after
  );
END;
$$;

-- ============================================================
-- 2. PAY SUBSCRIPTION FROM WALLET
-- Atomic: wallet debit + subscription activation + ledger insert
-- ============================================================
CREATE OR REPLACE FUNCTION pay_subscription_from_wallet(
  p_company_id TEXT,
  p_subscription_id TEXT,
  p_amount_minor BIGINT,
  p_idempotency_key TEXT,
  p_request_hash TEXT,
  p_created_by TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet_balance BIGINT;
  v_wallet_after BIGINT;
  v_sub RECORD;
  v_existing_idempotency TEXT;
  v_existing_hash TEXT;
  v_tx_id TEXT;
  v_new_end_date TIMESTAMPTZ;
BEGIN
  -- Check idempotency
  SELECT idempotency_key, request_hash INTO v_existing_idempotency, v_existing_hash
  FROM wallet_transactions
  WHERE idempotency_key = p_idempotency_key;

  IF v_existing_idempotency IS NOT NULL THEN
    IF v_existing_hash != p_request_hash THEN
      RETURN jsonb_build_object('error', 'IDEMPOTENCY_CONFLICT');
    END IF;
    RETURN jsonb_build_object('ok', true, 'duplicate', true);
  END IF;

  -- Lock wallet
  SELECT balance_minor INTO v_wallet_balance
  FROM wallets
  WHERE company_id = p_company_id
  FOR UPDATE;

  IF v_wallet_balance IS NULL THEN
    RETURN jsonb_build_object('error', 'WALLET_NOT_FOUND');
  END IF;

  IF v_wallet_balance < p_amount_minor THEN
    RETURN jsonb_build_object('error', 'INSUFFICIENT_BALANCE');
  END IF;

  v_wallet_after := v_wallet_balance - p_amount_minor;

  -- Lock subscription
  SELECT * INTO v_sub
  FROM subscriptions
  WHERE id = p_subscription_id
  FOR UPDATE;

  IF v_sub IS NULL THEN
    RETURN jsonb_build_object('error', 'SUBSCRIPTION_NOT_FOUND');
  END IF;

  IF v_sub.company_id != p_company_id THEN
    RETURN jsonb_build_object('error', 'SUBSCRIPTION_MISMATCH');
  END IF;

  -- Calculate new end date
  v_new_end_date := COALESCE(v_sub.end_date, v_sub.expires_at) + (v_sub.duration_days || ' days')::INTERVAL;

  -- Update wallet
  UPDATE wallets
  SET balance_minor = v_wallet_after,
      updated_at = NOW()
  WHERE company_id = p_company_id
    AND balance_minor = v_wallet_balance;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'CONCURRENT_MODIFICATION');
  END IF;

  -- Update subscription
  UPDATE subscriptions
  SET status = 'ACTIVE',
      payment_status = 'PAID',
      starts_at = COALESCE(starts_at, NOW()),
      expires_at = v_new_end_date,
      end_date = v_new_end_date,
      updated_at = NOW()
  WHERE id = p_subscription_id;

  -- Insert ledger entry
  v_tx_id := 'wtx_' || gen_random_uuid()::TEXT;

  INSERT INTO wallet_transactions (
    id, idempotency_key, request_hash, sender_company_id, receiver_company_id,
    sender_account_type, receiver_account_type, amount_minor,
    transaction_type, sender_previous_minor, sender_updated_minor,
    receiver_previous_minor, receiver_updated_minor, description, status,
    subscription_id, created_by
  ) VALUES (
    v_tx_id, p_idempotency_key, p_request_hash,
    p_company_id, p_company_id,  -- sender == receiver (subscription deduction)
    'platform', 'platform', p_amount_minor,
    'SUBSCRIPTION_DEDUCTION',
    v_wallet_balance, v_wallet_after,
    v_wallet_balance, v_wallet_after,
    'Subscription payment', 'COMPLETED',
    p_subscription_id, p_created_by
  );

  RETURN jsonb_build_object(
    'ok', true,
    'transaction_id', v_tx_id,
    'wallet_balance', v_wallet_after,
    'subscription_end_date', v_new_end_date
  );
END;
$$;

-- ============================================================
-- 3. PROCESS PROVIDER PAYMENT
-- Atomic: wallet credit + subscription activation + webhook record
-- ============================================================
CREATE OR REPLACE FUNCTION process_provider_payment(
  p_provider_payment_id TEXT,
  p_company_id TEXT,
  p_subscription_id TEXT,
  p_amount_minor BIGINT,
  p_currency TEXT,
  p_subscription_end_date TIMESTAMPTZ,
  p_created_by TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_payment TEXT;
  v_wallet_balance BIGINT;
  v_wallet_after BIGINT;
  v_tx_id TEXT;
  v_webhook_id TEXT;
BEGIN
  -- Check for duplicate provider payment
  SELECT id INTO v_existing_payment
  FROM payment_webhook_events
  WHERE provider_payment_id = p_provider_payment_id;

  IF v_existing_payment IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'message', 'Payment already processed');
  END IF;

  -- Validate currency
  IF p_currency != 'INR' THEN
    RETURN jsonb_build_object('error', 'INVALID_CURRENCY', 'message', 'Only INR currency supported');
  END IF;

  -- Lock wallet
  SELECT balance_minor INTO v_wallet_balance
  FROM wallets
  WHERE company_id = p_company_id
  FOR UPDATE;

  IF v_wallet_balance IS NULL THEN
    INSERT INTO wallets (company_id, balance_minor, currency)
    VALUES (p_company_id, 0, 'INR')
    ON CONFLICT (company_id) DO NOTHING;
    v_wallet_balance := 0;
  END IF;

  v_wallet_after := v_wallet_balance + p_amount_minor;

  -- Update wallet
  UPDATE wallets
  SET balance_minor = v_wallet_after,
      updated_at = NOW()
  WHERE company_id = p_company_id;

  -- Insert ledger entry (sender = NULL for provider payment)
  v_tx_id := 'wtx_' || gen_random_uuid()::TEXT;

  INSERT INTO wallet_transactions (
    id, idempotency_key, request_hash, sender_company_id, receiver_company_id,
    sender_account_type, receiver_account_type, amount_minor,
    transaction_type, sender_previous_minor, sender_updated_minor,
    receiver_previous_minor, receiver_updated_minor, description, status,
    subscription_id, created_by
  ) VALUES (
    v_tx_id,
    'provider:' || p_provider_payment_id,
    md5(p_provider_payment_id || p_company_id || p_amount_minor::TEXT),
    NULL, p_company_id,
    'payment_provider', 'platform', p_amount_minor,
    'CREDIT', NULL, NULL,
    v_wallet_balance, v_wallet_after,
    'Provider payment', 'COMPLETED',
    p_subscription_id, p_created_by
  );

  -- Activate subscription
  UPDATE subscriptions
  SET status = 'ACTIVE',
      payment_status = 'PAID',
      starts_at = COALESCE(starts_at, NOW()),
      expires_at = p_subscription_end_date,
      end_date = p_subscription_end_date,
      updated_at = NOW()
  WHERE id = p_subscription_id;

  -- Insert webhook event
  v_webhook_id := 'pwe_' || gen_random_uuid()::TEXT;

  INSERT INTO payment_webhook_events (
    id, provider_payment_id, company_id, subscription_id,
    amount_minor, currency, subscription_end_date
  ) VALUES (
    v_webhook_id, p_provider_payment_id, p_company_id, p_subscription_id,
    p_amount_minor, p_currency, p_subscription_end_date
  );

  RETURN jsonb_build_object(
    'ok', true,
    'transaction_id', v_tx_id,
    'webhook_id', v_webhook_id,
    'wallet_balance', v_wallet_after
  );
END;
$$;

-- ============================================================
-- 4. PROCESS PROVIDER REFUND
-- Atomic: wallet debit + subscription cancel + webhook stamp
-- ============================================================
CREATE OR REPLACE FUNCTION process_provider_refund(
  p_provider_payment_id TEXT,
  p_company_id TEXT,
  p_subscription_id TEXT,
  p_amount_minor BIGINT,
  p_created_by TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet_balance BIGINT;
  v_wallet_after BIGINT;
  v_webhook_id TEXT;
  v_webhook_end_date TIMESTAMPTZ;
  v_tx_id TEXT;
BEGIN
  -- Find the webhook event
  SELECT id, subscription_end_date INTO v_webhook_id, v_webhook_end_date
  FROM payment_webhook_events
  WHERE provider_payment_id = p_provider_payment_id;

  IF v_webhook_id IS NULL THEN
    RETURN jsonb_build_object('error', 'PAYMENT_NOT_FOUND');
  END IF;

  -- Check if already refunded
  SELECT refund_processed_at INTO v_webhook_end_date
  FROM payment_webhook_events
  WHERE id = v_webhook_id;

  IF v_webhook_end_date IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'message', 'Refund already processed');
  END IF;

  -- Lock wallet
  SELECT balance_minor INTO v_wallet_balance
  FROM wallets
  WHERE company_id = p_company_id
  FOR UPDATE;

  IF v_wallet_balance IS NULL THEN
    RETURN jsonb_build_object('error', 'WALLET_NOT_FOUND');
  END IF;

  IF v_wallet_balance < p_amount_minor THEN
    RETURN jsonb_build_object('error', 'INSUFFICIENT_BALANCE');
  END IF;

  v_wallet_after := v_wallet_balance - p_amount_minor;

  -- Update wallet
  UPDATE wallets
  SET balance_minor = v_wallet_after,
      updated_at = NOW()
  WHERE company_id = p_company_id
    AND balance_minor = v_wallet_balance;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'CONCURRENT_MODIFICATION');
  END IF;

  -- Insert ledger entry
  v_tx_id := 'wtx_' || gen_random_uuid()::TEXT;

  INSERT INTO wallet_transactions (
    id, idempotency_key, request_hash, sender_company_id, receiver_company_id,
    sender_account_type, receiver_account_type, amount_minor,
    transaction_type, sender_previous_minor, sender_updated_minor,
    receiver_previous_minor, receiver_updated_minor, description, status,
    subscription_id, created_by
  ) VALUES (
    v_tx_id,
    'refund:' || p_provider_payment_id,
    md5('refund:' || p_provider_payment_id),
    p_company_id, p_company_id,
    'platform', 'platform', p_amount_minor,
    'REFUND',
    v_wallet_balance, v_wallet_after,
    v_wallet_balance, v_wallet_after,
    'Provider refund', 'COMPLETED',
    p_subscription_id, p_created_by
  );

  -- Stamp refund_processed_at
  UPDATE payment_webhook_events
  SET refund_processed_at = NOW()
  WHERE id = v_webhook_id;

  -- Conditionally cancel subscription (only if end_date matches)
  UPDATE subscriptions
  SET status = 'CANCELLED',
      updated_at = NOW()
  WHERE id = p_subscription_id
    AND end_date = v_webhook_end_date;

  RETURN jsonb_build_object(
    'ok', true,
    'transaction_id', v_tx_id,
    'wallet_balance', v_wallet_after
  );
END;
$$;

-- ============================================================
-- 5. RENEW SUBSCRIPTION
-- Atomic: wallet debit + subscription extension + renewal attempt
-- ============================================================
CREATE OR REPLACE FUNCTION renew_subscription(
  p_subscription_id TEXT,
  p_company_id TEXT,
  p_amount_minor BIGINT,
  p_idempotency_key TEXT,
  p_created_by TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub RECORD;
  v_wallet_balance BIGINT;
  v_wallet_after BIGINT;
  v_new_end_date TIMESTAMPTZ;
  v_existing_attempt TEXT;
  v_tx_id TEXT;
  v_attempt_id TEXT;
BEGIN
  -- Check idempotency
  SELECT id INTO v_existing_attempt
  FROM subscription_renewal_attempts
  WHERE idempotency_key = p_idempotency_key;

  IF v_existing_attempt IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true);
  END IF;

  -- Lock subscription
  SELECT * INTO v_sub
  FROM subscriptions
  WHERE id = p_subscription_id
  FOR UPDATE;

  IF v_sub IS NULL THEN
    RETURN jsonb_build_object('error', 'SUBSCRIPTION_NOT_FOUND');
  END IF;

  IF v_sub.company_id != p_company_id THEN
    RETURN jsonb_build_object('error', 'SUBSCRIPTION_MISMATCH');
  END IF;

  -- Lock wallet
  SELECT balance_minor INTO v_wallet_balance
  FROM wallets
  WHERE company_id = p_company_id
  FOR UPDATE;

  IF v_wallet_balance IS NULL THEN
    RETURN jsonb_build_object('error', 'WALLET_NOT_FOUND');
  END IF;

  IF v_wallet_balance < p_amount_minor THEN
    -- Record failed renewal attempt
    v_attempt_id := 'sra_' || gen_random_uuid()::TEXT;
    INSERT INTO subscription_renewal_attempts (id, idempotency_key, subscription_id, company_id, amount_minor, status, message)
    VALUES (v_attempt_id, p_idempotency_key, p_subscription_id, p_company_id, p_amount_minor, 'PENDING', 'Insufficient wallet balance');
    RETURN jsonb_build_object('error', 'INSUFFICIENT_BALANCE', 'attempt_id', v_attempt_id);
  END IF;

  v_wallet_after := v_wallet_balance - p_amount_minor;

  -- Calculate new end date
  v_new_end_date := COALESCE(v_sub.end_date, v_sub.expires_at) + (v_sub.duration_days || ' days')::INTERVAL;

  -- Update wallet
  UPDATE wallets
  SET balance_minor = v_wallet_after,
      updated_at = NOW()
  WHERE company_id = p_company_id
    AND balance_minor = v_wallet_balance;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'CONCURRENT_MODIFICATION');
  END IF;

  -- Update subscription
  UPDATE subscriptions
  SET expires_at = v_new_end_date,
      end_date = v_new_end_date,
      updated_at = NOW()
  WHERE id = p_subscription_id;

  -- Insert ledger entry
  v_tx_id := 'wtx_' || gen_random_uuid()::TEXT;

  INSERT INTO wallet_transactions (
    id, idempotency_key, request_hash, sender_company_id, receiver_company_id,
    sender_account_type, receiver_account_type, amount_minor,
    transaction_type, sender_previous_minor, sender_updated_minor,
    receiver_previous_minor, receiver_updated_minor, description, status,
    subscription_id, created_by
  ) VALUES (
    v_tx_id,
    'renewal:' || p_idempotency_key,
    md5('renewal:' || p_idempotency_key),
    p_company_id, p_company_id,
    'platform', 'platform', p_amount_minor,
    'SUBSCRIPTION_DEDUCTION',
    v_wallet_balance, v_wallet_after,
    v_wallet_balance, v_wallet_after,
    'Subscription renewal', 'COMPLETED',
    p_subscription_id, p_created_by
  );

  -- Record successful renewal attempt
  v_attempt_id := 'sra_' || gen_random_uuid()::TEXT;
  INSERT INTO subscription_renewal_attempts (id, idempotency_key, subscription_id, company_id, amount_minor, status, message)
  VALUES (v_attempt_id, p_idempotency_key, p_subscription_id, p_company_id, p_amount_minor, 'PAID', 'Renewal successful');

  RETURN jsonb_build_object(
    'ok', true,
    'transaction_id', v_tx_id,
    'attempt_id', v_attempt_id,
    'wallet_balance', v_wallet_after,
    'new_end_date', v_new_end_date
  );
END;
$$;

-- ============================================================
-- 6. EXPIRE DUE SUBSCRIPTIONS (batch)
-- ============================================================
CREATE OR REPLACE FUNCTION expire_due_subscriptions()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expired_count INTEGER;
BEGIN
  UPDATE subscriptions
  SET status = 'EXPIRED',
      updated_at = NOW()
  WHERE status = 'ACTIVE'
    AND auto_renew = false
    AND COALESCE(end_date, expires_at) < NOW();

  GET DIAGNOSTICS v_expired_count = ROW_COUNT;

  RETURN jsonb_build_object('ok', true, 'expired_count', v_expired_count);
END;
$$;

-- ============================================================
-- 7. RENEW DUE SUBSCRIPTIONS (batch — calls renew_subscription per row)
-- ============================================================
CREATE OR REPLACE FUNCTION renew_due_subscriptions()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub RECORD;
  v_result JSONB;
  v_renewed INTEGER := 0;
  v_failed INTEGER := 0;
  v_skipped INTEGER := 0;
BEGIN
  FOR v_sub IN
    SELECT s.id, s.company_id, s.amount_minor
    FROM subscriptions s
    WHERE s.status = 'ACTIVE'
      AND s.auto_renew = true
      AND COALESCE(s.end_date, s.expires_at) < NOW()
    ORDER BY s.created_at
  LOOP
    BEGIN
      v_result := renew_subscription(
        v_sub.id,
        v_sub.company_id,
        v_sub.amount_minor,
        'auto-renew:' || v_sub.id || ':' || NOW()::DATE::TEXT
      );
      IF v_result->>'ok' = 'true' THEN
        v_renewed := v_renewed + 1;
      ELSE
        v_failed := v_failed + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'renewed', v_renewed,
    'failed', v_failed,
    'skipped', v_skipped
  );
END;
$$;
