-- ============================================================================
-- 103_retire_account_management.up.sql  (SQLite)  — PREPARED ONLY, NOT EXECUTED
-- ============================================================================
-- Retires the OLD Account Management architecture tables.
--
-- DO NOT RUN AUTOMATICALLY. This file lives in `migrations-retirement/`, which
-- `migrate.js` does not scan. Execution requires explicit authorization and a
-- verified backup. See README.md in this directory.
--
-- Drops are ordered child-first so restrictive FKs are never violated.
-- Shared tables (companies, users, roles, permissions, role_permissions,
-- user_roles, contacts, organizations, leads, deals, tasks, appointments,
-- audit_logs, subscriptions, wallets, auth_sessions, accounting/inventory)
-- are NOT touched.
-- ============================================================================

-- Child / dependent account tables first.
DROP TABLE IF EXISTS admin_identity_cleanup_queue;
DROP TABLE IF EXISTS cloud_sync_log;
DROP TABLE IF EXISTS cloud_sync_status;
DROP TABLE IF EXISTS customer_tenant_agency_history;
DROP TABLE IF EXISTS customer_tenant_agencies;
DROP TABLE IF EXISTS agency_parent_relationships;
DROP TABLE IF EXISTS agency_status_history;
DROP TABLE IF EXISTS agency_administrators;
DROP TABLE IF EXISTS admin_secure_setup;
DROP TABLE IF EXISTS password_reset_token;
DROP TABLE IF EXISTS mother_company_providers;

-- Parent account table last.
DROP TABLE IF EXISTS agencies;

-- Remove the Mother Company RBAC grants/role (data cleanup, reversible via down).
DELETE FROM role_permissions
 WHERE role_id = 'role_mother_company'
    OR permission_id IN (SELECT id FROM permissions WHERE module = 'mother_company');
DELETE FROM permissions WHERE module = 'mother_company';
DELETE FROM roles WHERE id = 'role_mother_company' AND code = 'MOTHER_COMPANY';