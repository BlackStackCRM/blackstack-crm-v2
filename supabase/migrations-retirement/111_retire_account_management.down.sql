-- ============================================================================
-- 111_retire_account_management.down.sql  (Supabase/Postgres) — PREPARED ONLY
-- ============================================================================
-- Schema rollback for the account retirement.
--
-- AUTHORITATIVE ROLLBACK: re-apply the ORIGINAL account migrations from the
-- repository (they are intact and were never removed):
--   002_companies.sql, 003_agencies.sql, 004_agency_administrators.sql,
--   005_agency_status_history.sql, 006_agency_audit_entries.sql,
--   007_agency_control_tables.sql, 090_role_based_access.sql,
--   103_mother_company_admins.sql, 104_mc_crud_functions.sql,
--   105_mc_create_agency_provider_fk.sql, 106_agency_administrators_rls.sql,
--   107_agency_users_rls_corrected.sql, 108_mc_hierarchy_visibility.sql,
--   109_mc_provider_company_visibility.sql, 110_revoke_purge_service_role_execute.sql
-- (095/096 add RLS on agency_users / profiles.)
--
-- The DDL below is a best-effort, self-contained recreation of the account
-- TABLES only. Functions and policies must be restored by re-running the
-- original migrations above (their exact bodies live there, not duplicated
-- here to avoid drift). Row data is NOT restored — recover from backup.
--
-- NOTE: `agency_users` / `agency_role_assignments` original CREATE statements
-- are missing from the repository (migration 087). Reconcile against the live
-- schema before recreating them.
-- ============================================================================

CREATE TABLE IF NOT EXISTS agencies (
  id UUID PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  provider_company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  agency_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  legal_name TEXT,
  contact_name TEXT,
  contact_email TEXT,
  contact_phone TEXT,
  address TEXT,
  city TEXT,
  state TEXT,
  country TEXT DEFAULT 'India',
  pincode TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','TERMINATED')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  activated_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ,
  suspended_reason TEXT,
  notes TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agency_administrators (
  id UUID PRIMARY KEY,
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  role_code TEXT NOT NULL DEFAULT 'AGENCY_ADMIN',
  assigned_by TEXT,
  assigned_at TIMESTAMPTZ DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVOKED')),
  UNIQUE (user_id)
);

CREATE TABLE IF NOT EXISTS agency_status_history (
  id UUID PRIMARY KEY,
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  reason TEXT,
  changed_by TEXT,
  changed_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agency_audit_entries (
  id UUID PRIMARY KEY,
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  actor_id TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  old_values JSONB,
  new_values JSONB,
  ip_address TEXT,
  user_agent TEXT,
  session_id TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agency_parent_relationships (
  child_agency_id UUID PRIMARY KEY REFERENCES agencies(id) ON DELETE RESTRICT,
  parent_agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT no_self_parent CHECK (child_agency_id <> parent_agency_id)
);

CREATE TABLE IF NOT EXISTS customer_tenant_agencies (
  company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
  agency_id UUID NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  provider_company_id TEXT,
  assigned_by TEXT,
  assigned_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_tenant_agency_history (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  old_agency_id UUID,
  new_agency_id UUID REFERENCES agencies(id),
  changed_by TEXT,
  changed_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mother_company_admins (
  user_id UUID PRIMARY KEY,
  permissions TEXT[],
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Restore functions and policies by re-running the original migrations listed
-- in the header (090, 103, 104, 105, 106, 107, 108, 109, 110, 095, 096).