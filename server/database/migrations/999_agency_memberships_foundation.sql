-- Migration: agency_memberships foundation (READ-ONLY PREPARED, not executed)
CREATE TABLE IF NOT EXISTS agency_memberships (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agency_id TEXT NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  role_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, agency_id)
);
CREATE INDEX IF NOT EXISTS idx_agency_memberships_user ON agency_memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_agency_memberships_agency ON agency_memberships(agency_id);