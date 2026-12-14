-- Remove foreign key constraint from wallets.company_id to allow
-- Supabase-only accounts (not present in local SQLite companies table)
-- to have wallet records. Wallet listing uses Supabase as the
-- authoritative account source; local wallets table only stores balances.
-- All existing wallet data is preserved; no records are deleted.
CREATE TABLE IF NOT EXISTS wallets_new (
  company_id TEXT PRIMARY KEY,
  balance_minor INTEGER NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO wallets_new SELECT company_id, balance_minor, currency, created_at, updated_at FROM wallets;
DROP TABLE wallets;
ALTER TABLE wallets_new RENAME TO wallets;
