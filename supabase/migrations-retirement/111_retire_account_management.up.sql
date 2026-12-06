-- ============================================================================
-- 111_retire_account_management.up.sql  (Supabase/Postgres) — PREPARED ONLY
-- ============================================================================
-- Retires the OLD Account Management architecture: RLS policies, helper/CRUD
-- functions, and account tables. SHARED tables (companies, profiles, auth.users)
-- are preserved.
--
-- DO NOT APPLY AUTOMATICALLY. Requires explicit authorization, a verified
-- backup, and live-schema introspection (migration 087 is missing from the
-- repository). See README.md in this directory.
-- ============================================================================

-- ── 1. Drop RLS policies on SHARED tables that reference retired functions ──
DROP POLICY IF EXISTS companies_subtree_read ON companies;
DROP POLICY IF EXISTS profiles_self_read ON profiles;
DROP POLICY IF EXISTS profiles_self_update ON profiles;

-- ── 2. Drop account tables' policies (child-first) ──────────────────────────
DROP POLICY IF EXISTS agency_admins_subtree_read ON agency_administrators;
DROP POLICY IF EXISTS rel_subtree_read ON agency_parent_relationships;
DROP POLICY IF EXISTS cta_subtree_read ON customer_tenant_agencies;
DROP POLICY IF EXISTS agency_users_subtree_read ON agency_users;
DROP POLICY IF EXISTS agency_role_assignments_subtree_read ON agency_role_assignments;
DROP POLICY IF EXISTS agencies_subtree_read ON agencies;

-- ── 3. Drop retired helper / CRUD functions ─────────────────────────────────
DROP FUNCTION IF EXISTS mc_reject_unknown_status(text);
DROP FUNCTION IF EXISTS mc_create_agency(text, text, text, text, text, text, text, text, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS mc_update_agency(uuid, text, text, text, text, text, text, text, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS mc_set_agency_status(uuid, text, text, uuid);
DROP FUNCTION IF EXISTS mc_create_subagency(uuid, text, text, text, uuid);
DROP FUNCTION IF EXISTS mc_create_customer(uuid, text, text, uuid);
DROP FUNCTION IF EXISTS mc_reassign_customer(text, uuid, uuid);
DROP FUNCTION IF EXISTS mc_set_customer_access(text, text, uuid);
DROP FUNCTION IF EXISTS current_role_name();
DROP FUNCTION IF EXISTS current_agency_id();
DROP FUNCTION IF EXISTS visible_agency_ids();
DROP FUNCTION IF EXISTS in_my_subtree(uuid);
DROP FUNCTION IF EXISTS current_mc_provider_company_id();
DROP FUNCTION IF EXISTS visible_company_ids();
DROP FUNCTION IF EXISTS purge_all_tenant_data();

-- ── 4. Drop account tables (child-first) ────────────────────────────────────
DROP TABLE IF EXISTS agency_role_assignments;
DROP TABLE IF EXISTS agency_users;
DROP TABLE IF EXISTS mother_company_admins;
DROP TABLE IF EXISTS customer_tenant_agency_history;
DROP TABLE IF EXISTS customer_tenant_agencies;
DROP TABLE IF EXISTS agency_parent_relationships;
DROP TABLE IF EXISTS agency_audit_entries;
DROP TABLE IF EXISTS agency_status_history;
DROP TABLE IF EXISTS agency_administrators;
DROP TABLE IF EXISTS agencies;

-- PRESERVED: companies, profiles, auth.users (Supabase Auth).