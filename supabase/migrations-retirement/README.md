# SUPABASE ACCOUNT MANAGEMENT RETIREMENT — PREPARED ONLY (DO NOT APPLY)

Retires the OLD Account Management architecture from the Supabase (Postgres)
project: Mother Company / Distribution Agency / Sub-Agency / Customer-Tenant
tables, RLS policies, and helper/CRUD functions.

## STATUS: PREPARED, NOT EXECUTED

- This directory is a SIBLING of `supabase/migrations/`. It is NOT part of the
  applied migration chain and must NOT be applied automatically.
- No production database operation has been run by Phase 1.
- Application requires explicit authorization, a verified backup, and DBA review.

## IMPORTANT CAVEATS

- The live schema must be introspected before applying: the CREATE statements
  for `agency_users` / `agency_role_assignments` (referenced by migrations
  095/096/107) are not present in the repository (migration 087 is missing).
- `profiles` and `companies` are SHARED with authentication and are PRESERVED.
  Their RLS policies that reference the retired helper functions are dropped
  first, then the functions, then the account tables.
- `auth.users` (Supabase Auth) is NEVER touched.

## FILES

- `111_retire_account_management.up.sql`   — drops policies, functions, tables.
- `111_retire_account_management.down.sql` — recreates the account tables,
  functions, and policies (schema rollback; NOT row data).

## SHARED TABLES PRESERVED

`companies`, `profiles`, `auth.users` (Supabase Auth).