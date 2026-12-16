-- supabase/migrations/124_wallet_subscription_data_migration.sql
-- Data migration from local SQLite to Supabase
-- Phase 4 of 100% Supabase migration
-- Idempotent: uses ON CONFLICT DO NOTHING

-- ============================================================
-- 1. WALLETS (5 records)
-- ============================================================
INSERT INTO wallets (company_id, balance_minor, currency, created_at, updated_at)
VALUES
  ('default', 10000000, 'INR', '2026-11-11T15:41:32Z', '2026-11-11T18:55:46Z'),
  ('cmp_01M75R6WD7289EBZ5WE4FMD8M2', 1000000, 'INR', '2026-11-11T16:50:38Z', '2026-11-11T16:51:08Z'),
  ('cmp_01M75P5BHZNB1BHK11VDV8D2Z2', 0, 'INR', '2026-11-11T16:50:47Z', '2026-11-11T16:50:47Z'),
  ('cmp_01M75R1YN86N4CW8V8K15HNK85', 0, 'INR', '2026-11-11T16:50:47Z', '2026-11-11T16:50:47Z'),
  ('company_agy_01M75MZ3386KKZ5D3AV59DP21J', 0, 'INR', '2026-11-11T16:50:47Z', '2026-11-11T16:50:47Z')
ON CONFLICT (company_id) DO NOTHING;

-- ============================================================
-- 2. WALLET TRANSACTIONS (2 records)
-- ============================================================
INSERT INTO wallet_transactions (
  id, idempotency_key, request_hash, sender_company_id, receiver_company_id,
  sender_account_type, receiver_account_type, amount_minor,
  transaction_type, sender_previous_minor, sender_updated_minor,
  receiver_previous_minor, receiver_updated_minor, description, status,
  subscription_id, created_by, created_at
) VALUES
  ('wtx_7244eaaf-13a1-4158-9b20-ab07e794601a',
   '90d07e49-60c5-4a32-b28e-69b5fb836fcf',
   '583d1bf6a4563b7425ba1d2d5b15122ccbd15e1a0ee0a62839e0d15c91ac0fca',
   'default', 'cmp_01M75R6WD7289EBZ5WE4FMD8M2',
   'platform_treasury', 'customer_tenant', 1000000,
   'CREDIT', 0, 0, 0, 1000000, NULL, 'COMPLETED',
   NULL, 'admin', '2026-11-11T16:51:08Z'),
  ('wtx_82d21bef-74d9-496d-9a38-85e03ca365d8',
   '9008f85c-d717-4622-8a08-25d1976bb1e0',
   '63f95a8f56973f8fd2a9b142227021b1af05f300db11f171a665eadf98b1304a',
   'default', 'default',
   'platform_treasury', 'customer_tenant', 10000000,
   'CREDIT', 0, 0, 0, 10000000, NULL, 'COMPLETED',
   NULL, 'admin', '2026-11-11T18:55:46Z')
ON CONFLICT (id) DO NOTHING;

-- ============================================================
-- 3. SUBSCRIPTION PLANS (2 records)
-- ============================================================
INSERT INTO subscription_plans (
  id, name, account_type, price_minor, duration_days, active, auto_renew,
  description, created_by, created_at, updated_at, duration_unit, duration_value
) VALUES
  ('plan_dfdba265-3546-4cf2-9fe2-51ac9f69577f',
   'basic', 'agency', 1000000, 30, true, true,
   NULL, 'admin', '2026-11-11T11:55:56Z', '2026-11-11T11:55:56Z', 'month', 1),
  ('plan_08cc22b0-c56c-4a36-b4e3-986ace361666',
   'basic', 'customer_tenant', 100000, 30, true, true,
   NULL, 'admin', '2026-11-11T16:52:20Z', '2026-11-11T16:52:20Z', 'day', 30)
ON CONFLICT (id) DO NOTHING;

-- ============================================================
-- 4. SUBSCRIPTIONS (2 records)
-- ============================================================
INSERT INTO subscriptions (
  id, company_id, account_type, plan_id, plan_name, amount_minor, duration_days,
  starts_at, expires_at, status, payment_status, auto_renew, assigned_by,
  created_at, updated_at, duration_unit, duration_value, end_date
) VALUES
  ('sub_828c1070-3950-48e1-b33e-472830bc441a',
   'cmp_01M75R6WD7289EBZ5WE4FMD8M2', 'customer_tenant',
   'plan_08cc22b0-c56c-4a36-b4e3-986ace361666', 'basic', 100000, 30,
   '2026-11-11T16:52:00Z', '2026-12-11T16:52:00Z', 'EXPIRED', 'PAID', false, 'admin',
   '2026-11-11T16:53:15Z', '2026-12-14T13:27:15Z', 'day', 30, '2026-12-11T23:59:59.999Z'),
  ('sub_qa_default',
   'default', 'customer_tenant',
   'plan_08cc22b0-c56c-4a36-b4e3-986ace361666', 'basic', 0, 30,
   '2026-11-14T09:25:02.812Z', '2036-11-14T18:29:59Z', 'ACTIVE', 'PAID', true, NULL,
   '2026-11-14T09:25:02Z', '2026-11-14T09:25:02Z', 'day', 30, '2036-11-14T18:29:59Z')
ON CONFLICT (id) DO NOTHING;
