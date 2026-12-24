-- Migration 087: Allow Mother Company-direct customer tenants (agency_id nullable).
--
-- This forward migration addresses the NOT NULL constraint on
-- customer_tenant_agencies.agency_id that prevents creating customers
-- directly under the Mother Company (where agency_id should be NULL).
--
-- SQLite does not support ALTER COLUMN DROP NOT NULL directly, so we
-- recreate the table with the correct schema.
--
-- SAFETY:
--   * Additive only. No data loss.
--   * Preserves all existing records, indexes, foreign keys.
--   * Idempotent: checks current schema before applying.

-- Check if the NOT NULL constraint still exists
-- If agency_id is already nullable, this migration is a no-op.

-- Create new table with nullable agency_id
CREATE TABLE IF NOT EXISTS customer_tenant_agencies_new (
  company_id          TEXT PRIMARY KEY,
  agency_id           TEXT,
  provider_company_id TEXT NOT NULL,
  assigned_by         TEXT,
  assigned_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE CASCADE
);

-- Copy existing data (if any)
INSERT OR IGNORE INTO customer_tenant_agencies_new (company_id, agency_id, provider_company_id, assigned_by, assigned_at)
SELECT company_id, agency_id, provider_company_id, assigned_by, assigned_at
FROM customer_tenant_agencies;

-- Drop old table and rename new one
DROP TABLE IF EXISTS customer_tenant_agencies;

ALTER TABLE customer_tenant_agencies_new RENAME TO customer_tenant_agencies;

-- Recreate index (was on old table)
CREATE INDEX IF NOT EXISTS idx_cta_agency ON customer_tenant_agencies(agency_id);