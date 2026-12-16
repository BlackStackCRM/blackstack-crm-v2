-- supabase/migrations/121_wallet_subscription_tables.sql
-- Wallet & Subscription Management — Supabase tables, indexes, triggers
-- Phase 1 of 100% Supabase migration

-- ============================================================
-- 1. WALLETS
-- ============================================================
CREATE TABLE IF NOT EXISTS wallets (
  company_id   TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
  balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  currency     TEXT NOT NULL DEFAULT 'INR',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallets_company
  ON wallets(company_id);

-- ============================================================
-- 2. SUBSCRIPTION PLANS
-- ============================================================
CREATE TABLE IF NOT EXISTS subscription_plans (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  account_type  TEXT NOT NULL CHECK (account_type IN ('agency','sub_agency','customer_tenant')),
  price_minor   BIGINT NOT NULL CHECK (price_minor >= 0),
  duration_days INTEGER NOT NULL CHECK (duration_days > 0),
  active        BOOLEAN NOT NULL DEFAULT true,
  auto_renew    BOOLEAN NOT NULL DEFAULT true,
  description   TEXT,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  duration_unit TEXT NOT NULL DEFAULT 'day' CHECK (duration_unit IN ('day','month','year')),
  duration_value INTEGER NOT NULL DEFAULT 1 CHECK (duration_value > 0)
);

CREATE INDEX IF NOT EXISTS idx_subscription_plans_active_type
  ON subscription_plans(active, account_type);

-- ============================================================
-- 3. SUBSCRIPTIONS
-- ============================================================
CREATE TABLE IF NOT EXISTS subscriptions (
  id            TEXT PRIMARY KEY,
  company_id    TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  account_type  TEXT NOT NULL CHECK (account_type IN ('agency','sub_agency','customer_tenant')),
  plan_id       TEXT REFERENCES subscription_plans(id) ON DELETE SET NULL,
  plan_name     TEXT NOT NULL,
  amount_minor  BIGINT NOT NULL CHECK (amount_minor >= 0),
  duration_days INTEGER NOT NULL CHECK (duration_days > 0),
  starts_at     TIMESTAMPTZ NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  status        TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','CANCELLED','EXPIRED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PAID','PENDING')),
  auto_renew    BOOLEAN NOT NULL DEFAULT true,
  assigned_by   TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  duration_unit TEXT NOT NULL DEFAULT 'day' CHECK (duration_unit IN ('day','month','year')),
  duration_value INTEGER NOT NULL DEFAULT 1 CHECK (duration_value > 0),
  end_date      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_company
  ON subscriptions(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_subscriptions_due
  ON subscriptions(status, auto_renew, end_date);
CREATE INDEX IF NOT EXISTS idx_subscriptions_plan
  ON subscriptions(plan_id);

-- ============================================================
-- 4. WALLET TRANSACTIONS (immutable ledger)
-- ============================================================
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id                     TEXT PRIMARY KEY,
  idempotency_key        TEXT NOT NULL UNIQUE,
  request_hash           TEXT NOT NULL,
  sender_company_id      TEXT,  -- nullable (provider payments insert NULL)
  receiver_company_id    TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  sender_account_type    TEXT NOT NULL,
  receiver_account_type  TEXT NOT NULL,
  amount_minor           BIGINT NOT NULL CHECK (amount_minor > 0),
  transaction_type       TEXT NOT NULL CHECK (transaction_type IN ('CREDIT','SUBSCRIPTION_DEDUCTION','REFUND')),
  sender_previous_minor  BIGINT,
  sender_updated_minor   BIGINT,
  receiver_previous_minor BIGINT NOT NULL,
  receiver_updated_minor  BIGINT NOT NULL,
  description            TEXT,
  status                 TEXT NOT NULL DEFAULT 'COMPLETED'
                           CHECK (status IN ('COMPLETED','PENDING','FAILED')),
  subscription_id        TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  created_by             TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_receiver
  ON wallet_transactions(receiver_company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_sender
  ON wallet_transactions(sender_company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_subscription
  ON wallet_transactions(subscription_id);

-- ============================================================
-- 5. SUBSCRIPTION RENEWAL ATTEMPTS
-- ============================================================
CREATE TABLE IF NOT EXISTS subscription_renewal_attempts (
  id              TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  amount_minor    BIGINT NOT NULL CHECK (amount_minor >= 0),
  status          TEXT NOT NULL CHECK (status IN ('PAID','PENDING')),
  message         TEXT,
  attempted_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_renewal_attempts_company
  ON subscription_renewal_attempts(company_id, attempted_at DESC);

-- ============================================================
-- 6. PAYMENT WEBHOOK EVENTS
-- ============================================================
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id                    TEXT PRIMARY KEY,
  provider_payment_id   TEXT NOT NULL UNIQUE,
  company_id            TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  subscription_id       TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  amount_minor          BIGINT NOT NULL CHECK (amount_minor > 0),
  currency              TEXT NOT NULL DEFAULT 'INR',
  subscription_end_date TIMESTAMPTZ NOT NULL,
  processed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  refund_processed_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_payment_webhook_company
  ON payment_webhook_events(company_id);
CREATE INDEX IF NOT EXISTS idx_payment_webhook_subscription
  ON payment_webhook_events(subscription_id);

-- ============================================================
-- 7. IMMUTABLE LEDGER TRIGGERS
-- ============================================================
CREATE OR REPLACE FUNCTION prevent_wallet_transaction_update()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'wallet transaction ledger is immutable';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION prevent_wallet_transaction_delete()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'wallet transaction ledger is immutable';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS wallet_transactions_no_update ON wallet_transactions;
CREATE TRIGGER wallet_transactions_no_update
  BEFORE UPDATE ON wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION prevent_wallet_transaction_update();

DROP TRIGGER IF EXISTS wallet_transactions_no_delete ON wallet_transactions;
CREATE TRIGGER wallet_transactions_no_delete
  BEFORE DELETE ON wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION prevent_wallet_transaction_delete();

-- ============================================================
-- 8. UPDATED_AT TRIGGER (auto-maintain updated_at)
-- ============================================================
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS wallets_updated_at ON wallets;
CREATE TRIGGER wallets_updated_at
  BEFORE UPDATE ON wallets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS subscription_plans_updated_at ON subscription_plans;
CREATE TRIGGER subscription_plans_updated_at
  BEFORE UPDATE ON subscription_plans
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS subscriptions_updated_at ON subscriptions;
CREATE TRIGGER subscriptions_updated_at
  BEFORE UPDATE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
