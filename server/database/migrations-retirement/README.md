# ACCOUNT MANAGEMENT RETIREMENT MIGRATIONS — PREPARED ONLY (DO NOT AUTO-APPLY)

These scripts retire the OLD Account Management architecture (Mother Company /
Distribution Agency / Sub-Agency / Customer-Tenant hierarchy) from the local
SQLite database.

## STATUS: PREPARED, NOT EXECUTED

- This directory is intentionally a SIBLING of `server/database/migrations/`.
  `server/database/migrate.js` only reads `server/database/migrations/*.sql`, so
  these files are NEVER auto-applied on startup.
- No destructive database operation has been run by Phase 1.
- Execution requires separate, explicit authorization AND a verified backup.

## WHY NOT EXECUTED NOW

The local SQLite account tables are still read by authentication/authorization
compatibility code that Phase 1 intentionally preserved so login keeps working:

- `server/services/rbac.service.js` (`resolveCaller`, `resolveHierarchyRole`,
  `getVisibleAgencyIds`) queries `agencies`, `agency_administrators`,
  `agency_parent_relationships`.
- `server/services/cloudToLocalSync.service.js` mirrors `agencies`/`companies`
  at login.
- `server/services/storage.service.js` (protected data-safety) reads
  `cloud_sync_status`, `cloud_sync_log`, `agencies`, `customer_tenant_agencies`.

Dropping these tables now WOULD break authentication and the protected storage
module. They must only be dropped after the future Supabase-only authentication
and storage refactor removes those reads.

## FILES

- `103_retire_account_management.up.sql`   — drops the account tables.
- `103_retire_account_management.down.sql` — recreates the account tables
  (schema rollback; does NOT restore row data — restore from backup for data).

## SHARED TABLES PRESERVED (never dropped)

`companies`, `users` (including `hierarchy_role`, `parent_user_id`,
`must_change_password`, `supabase_user_id` columns), `roles`, `permissions`,
`role_permissions`, `user_roles`, `contacts`, `organizations`, `leads`, `deals`,
`tasks`, `appointments`, `audit_logs`, `subscriptions`, `subscription_plans`,
`wallets`, `wallet_transactions`, `auth_sessions`, and all accounting/inventory
tables.