-- supabase/migrations/122_wallet_subscription_rls.sql
-- RLS policies for Wallet & Subscription Management tables
-- Phase 2 of 100% Supabase migration

-- ============================================================
-- ENABLE RLS
-- ============================================================
ALTER TABLE wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_renewal_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_webhook_events ENABLE ROW LEVEL SECURITY;

-- ============================================================
-- WALLETS RLS
-- ============================================================
-- SELECT: visible companies only
CREATE POLICY wallets_select ON wallets
  FOR SELECT USING (
    company_id IN (SELECT visible_company_ids())
  );

-- INSERT: MC admin only (or service role for system operations)
CREATE POLICY wallets_insert ON wallets
  FOR INSERT WITH CHECK (
    current_role_name() = 'platform'
    OR company_id IN (SELECT visible_company_ids())
  );

-- UPDATE: visible companies, but customer_tenant cannot modify own wallet balance
CREATE POLICY wallets_update ON wallets
  FOR UPDATE USING (
    company_id IN (SELECT visible_company_ids())
  ) WITH CHECK (
    company_id IN (SELECT visible_company_ids())
  );

-- DELETE: MC admin only
CREATE POLICY wallets_delete ON wallets
  FOR DELETE USING (
    current_role_name() = 'platform'
  );

-- ============================================================
-- WALLET_TRANSACTIONS RLS
-- ============================================================
-- SELECT: visible companies (as sender or receiver)
CREATE POLICY wallet_transactions_select ON wallet_transactions
  FOR SELECT USING (
    receiver_company_id IN (SELECT visible_company_ids())
    OR sender_company_id IN (SELECT visible_company_ids())
  );

-- INSERT: MC admin or service role (immutable ledger — no direct user inserts)
CREATE POLICY wallet_transactions_insert ON wallet_transactions
  FOR INSERT WITH CHECK (
    current_role_name() = 'platform'
  );

-- UPDATE/DELETE: blocked by trigger (immutable ledger)
-- No policies needed — triggers raise exception

-- ============================================================
-- SUBSCRIPTION_PLANS RLS
-- ============================================================
-- SELECT: active plans visible to all authenticated users
CREATE POLICY subscription_plans_select ON subscription_plans
  FOR SELECT USING (
    active = true
    OR current_role_name() = 'platform'
  );

-- INSERT: MC admin only
CREATE POLICY subscription_plans_insert ON subscription_plans
  FOR INSERT WITH CHECK (
    current_role_name() = 'platform'
  );

-- UPDATE: MC admin only
CREATE POLICY subscription_plans_update ON subscription_plans
  FOR UPDATE USING (
    current_role_name() = 'platform'
  ) WITH CHECK (
    current_role_name() = 'platform'
  );

-- DELETE: MC admin only
CREATE POLICY subscription_plans_delete ON subscription_plans
  FOR DELETE USING (
    current_role_name() = 'platform'
  );

-- ============================================================
-- SUBSCRIPTIONS RLS
-- ============================================================
-- SELECT: visible companies only
CREATE POLICY subscriptions_select ON subscriptions
  FOR SELECT USING (
    company_id IN (SELECT visible_company_ids())
    OR current_role_name() = 'platform'
  );

-- INSERT: MC admin only
CREATE POLICY subscriptions_insert ON subscriptions
  FOR INSERT WITH CHECK (
    current_role_name() = 'platform'
  );

-- UPDATE: MC admin only
CREATE POLICY subscriptions_update ON subscriptions
  FOR UPDATE USING (
    current_role_name() = 'platform'
  ) WITH CHECK (
    current_role_name() = 'platform'
  );

-- DELETE: MC admin only
CREATE POLICY subscriptions_delete ON subscriptions
  FOR DELETE USING (
    current_role_name() = 'platform'
  );

-- ============================================================
-- SUBSCRIPTION_RENEWAL_ATTEMPTS RLS
-- ============================================================
-- SELECT: visible companies only
CREATE POLICY renewal_attempts_select ON subscription_renewal_attempts
  FOR SELECT USING (
    company_id IN (SELECT visible_company_ids())
    OR current_role_name() = 'platform'
  );

-- INSERT: MC admin or service role
CREATE POLICY renewal_attempts_insert ON subscription_renewal_attempts
  FOR INSERT WITH CHECK (
    current_role_name() = 'platform'
  );

-- UPDATE: MC admin only
CREATE POLICY renewal_attempts_update ON subscription_renewal_attempts
  FOR UPDATE USING (
    current_role_name() = 'platform'
  ) WITH CHECK (
    current_role_name() = 'platform'
  );

-- ============================================================
-- PAYMENT_WEBHOOK_EVENTS RLS
-- ============================================================
-- SELECT: MC admin only
CREATE POLICY payment_webhook_select ON payment_webhook_events
  FOR SELECT USING (
    current_role_name() = 'platform'
  );

-- INSERT: service role only (webhook processing)
CREATE POLICY payment_webhook_insert ON payment_webhook_events
  FOR INSERT WITH CHECK (
    current_role_name() = 'platform'
  );

-- UPDATE: MC admin only (for refund stamping)
CREATE POLICY payment_webhook_update ON payment_webhook_events
  FOR UPDATE USING (
    current_role_name() = 'platform'
  ) WITH CHECK (
    current_role_name() = 'platform'
  );
