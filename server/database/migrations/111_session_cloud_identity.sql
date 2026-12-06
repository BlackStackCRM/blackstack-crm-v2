-- Migration 111: Supabase-first session identity.
--
-- Allows a session to be anchored on the Supabase Auth UUID WITHOUT a local
-- users row. Legacy rows (identity_version=1) keep their local user_id and the
-- existing FK. New cloud sessions (identity_version=2) store supabase_user_id
-- with a NULL user_id, so no local account anchor is required to authenticate.
--
-- This rebuilds the CHILD table auth_sessions only; it is safe under
-- PRAGMA foreign_keys=ON because no parent table is dropped or renamed and no
-- other table references auth_sessions. The migration runner owns the
-- transaction (BEGIN/COMMIT) and the PRAGMA foreign_keys handling; this file
-- contains DDL/DML only.
--
-- Additive and reversible: rollback restores user_id NOT NULL and drops the two
-- new columns without deleting any session row.

CREATE TABLE IF NOT EXISTS auth_sessions_new (
  session_id       TEXT PRIMARY KEY,
  user_id          TEXT REFERENCES users(id) ON DELETE CASCADE,
  supabase_user_id TEXT,
  identity_version INTEGER NOT NULL DEFAULT 1,
  company_id       TEXT NOT NULL,
  issued_at        DATETIME NOT NULL,
  expires_at       DATETIME NOT NULL,
  last_seen_at     DATETIME,
  revoked_at       DATETIME,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO auth_sessions_new
  (session_id, user_id, supabase_user_id, identity_version, company_id, issued_at, expires_at, last_seen_at, revoked_at, created_at)
SELECT
  session_id, user_id, NULL, 1, company_id, issued_at, expires_at, last_seen_at, revoked_at, created_at
FROM auth_sessions;

DROP TABLE auth_sessions;

ALTER TABLE auth_sessions_new RENAME TO auth_sessions;

CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user   ON auth_sessions(user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_sbuser ON auth_sessions(supabase_user_id, expires_at);