-- ============================================================================
-- 103_retire_account_management.down.sql  (SQLite)  — PREPARED ONLY, NOT EXECUTED
-- ============================================================================
-- Schema rollback: recreates the account tables exactly as originally defined
-- in migrations 085 / 086 / 088 / 094, plus the Mother Company RBAC grants.
--
-- IMPORTANT: this restores SCHEMA only. Row data is NOT restored — recover data
-- from the verified backup taken before the up migration was applied.
--
-- Requires the shared `companies` and `users` tables to exist (they are never
-- dropped by the up migration).
-- ============================================================================

-- ── Mother Company permissions + role (from 085) ───────────────────────────
INSERT OR IGNORE INTO permissions (id, company_id, code, module, name, description)
VALUES
  ('perm_mc_view',        'default', 'mother_company.view',          'mother_company', 'View Mother Company dashboard',      'Read-only access to Mother Company dashboard and agency list'),
  ('perm_mc_agencies',    'default', 'mother_company.agencies.view',  'mother_company', 'View distribution agencies',        'List, search and inspect distribution agencies'),
  ('perm_mc_agencies_create', 'default', 'mother_company.agencies.create', 'mother_company', 'Create distribution agency',    'Create a new distribution agency and assign its code'),
  ('perm_mc_agencies_edit',   'default', 'mother_company.agencies.edit',   'mother_company', 'Edit distribution agency',      'Update agency contact details and metadata'),
  ('perm_mc_agencies_status', 'default', 'mother_company.agencies.status', 'mother_company', 'Activate or suspend agency',     'Change the operational status of an agency'),
  ('perm_mc_agencies_admins', 'default', 'mother_company.agencies.admins.manage', 'mother_company', 'Assign agency administrators', 'Create and assign administrator accounts for an agency'),
  ('perm_mc_audit',        'default', 'mother_company.audit.view',      'mother_company', 'View Mother Company audit history', 'Read the Mother Company action log');

INSERT OR IGNORE INTO roles (id, company_id, name, code, description, is_system)
VALUES ('role_mother_company', 'default', 'Mother Company', 'MOTHER_COMPANY',
        'BlackStack Mother Company — distribution agency control', 1);

INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
SELECT 'role_mother_company', id FROM permissions WHERE module = 'mother_company';

-- ── agencies (from 085) ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS agencies (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  provider_company_id TEXT NOT NULL,
  agency_code       TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  legal_name        TEXT,
  contact_name      TEXT,
  contact_email     TEXT,
  contact_phone     TEXT,
  address           TEXT,
  city              TEXT,
  state             TEXT,
  country           TEXT DEFAULT 'India',
  pincode           TEXT,
  status            TEXT NOT NULL DEFAULT 'PENDING'
                      CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','TERMINATED')),
  is_active         INTEGER NOT NULL DEFAULT 0,
  activated_at      DATETIME,
  suspended_at      DATETIME,
  suspended_reason  TEXT,
  notes             TEXT,
  created_by        TEXT,
  created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS admin_secure_setup (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  token         TEXT NOT NULL,
  agency_id     TEXT NOT NULL,
  provider_company_id TEXT NOT NULL,
  created_by    TEXT,
  expires_at    DATETIME NOT NULL,
  used          INTEGER NOT NULL DEFAULT 0,
  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE CASCADE,
  FOREIGN KEY (provider_company_id) REFERENCES companies(id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_setup_token ON admin_secure_setup(token);
CREATE INDEX IF NOT EXISTS idx_admin_setup_agency ON admin_secure_setup(agency_id, used);

CREATE TABLE IF NOT EXISTS password_reset_token (
  token         TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  expires_at    DATETIME NOT NULL,
  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_token(user_id);

CREATE TABLE IF NOT EXISTS agency_administrators (
  id                TEXT PRIMARY KEY,
  agency_id         TEXT NOT NULL,
  user_id           TEXT NOT NULL,
  company_id        TEXT NOT NULL,
  role_code         TEXT NOT NULL DEFAULT 'AGENCY_ADMIN',
  assigned_by       TEXT,
  assigned_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
  revoked_at        DATETIME,
  revoked_by        TEXT,
  status            TEXT NOT NULL DEFAULT 'ACTIVE'
                      CHECK (status IN ('ACTIVE','REVOKED')),
  UNIQUE (user_id),
  FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE CASCADE,
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_agency_admins_agency ON agency_administrators(agency_id);
CREATE INDEX IF NOT EXISTS idx_agency_admins_user   ON agency_administrators(user_id);

CREATE TABLE IF NOT EXISTS mother_company_providers (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL UNIQUE,
  display_name      TEXT NOT NULL,
  legal_name        TEXT,
  contact_email     TEXT,
  is_active         INTEGER NOT NULL DEFAULT 1,
  created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at        DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS agency_status_history (
  id                TEXT PRIMARY KEY,
  agency_id         TEXT NOT NULL,
  from_status       TEXT,
  to_status         TEXT NOT NULL,
  reason            TEXT,
  changed_by        TEXT,
  changed_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agency_status_history ON agency_status_history(agency_id, changed_at);

-- ── hierarchy + customers (from 086) ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS agency_parent_relationships (
  child_agency_id  TEXT PRIMARY KEY,
  parent_agency_id TEXT NOT NULL,
  created_by       TEXT,
  created_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (child_agency_id) REFERENCES agencies(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_agency_id) REFERENCES agencies(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agency_parent_parent ON agency_parent_relationships(parent_agency_id);

CREATE TABLE IF NOT EXISTS customer_tenant_agencies (
  company_id          TEXT PRIMARY KEY,
  agency_id           TEXT NOT NULL,
  provider_company_id TEXT NOT NULL,
  assigned_by         TEXT,
  assigned_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_cta_agency ON customer_tenant_agencies(agency_id);

CREATE TABLE IF NOT EXISTS customer_tenant_agency_history (
  id                  TEXT PRIMARY KEY,
  company_id          TEXT NOT NULL,
  old_agency_id       TEXT,
  new_agency_id       TEXT NOT NULL,
  changed_by          TEXT,
  changed_at          DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ctah_customer ON customer_tenant_agency_history(company_id);

-- ── cloud sync (from 088) ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cloud_sync_status (
  id            TEXT PRIMARY KEY,
  agency_id     TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','SYNCED','FAILED')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  started_at    DATETIME,
  finished_at   DATETIME,
  error_message TEXT,
  updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_cloud_sync_status_agency ON cloud_sync_status(agency_id);

CREATE TABLE IF NOT EXISTS cloud_sync_log (
  id            TEXT PRIMARY KEY,
  agency_id     TEXT NOT NULL,
  event         TEXT NOT NULL
                  CHECK (event IN ('CREATED','UPDATED','SYNCED','FAILED')),
  payload       TEXT,
  status        TEXT NOT NULL
                  CHECK (status IN ('PENDING','SYNCED','FAILED')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  started_at    DATETIME,
  finished_at   DATETIME,
  error_message TEXT,
  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_cloud_sync_log_agency ON cloud_sync_log(agency_id, created_at);

-- ── admin identity cleanup queue (from 094) ────────────────────────────────
CREATE TABLE IF NOT EXISTS admin_identity_cleanup_queue (
  id TEXT PRIMARY KEY,
  agency_admin_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  supabase_user_id TEXT,
  phase TEXT NOT NULL CHECK (phase IN ('PENDING_AUTH', 'AUTH_DELETED', 'CLOUD_MIRROR_DELETED', 'COMPLETE')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_admin_identity_cleanup_pending
  ON admin_identity_cleanup_queue(phase, updated_at);