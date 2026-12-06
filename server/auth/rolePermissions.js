/**
 * CLOUD-ROLE → PERMISSIONS  (Supabase-only authorization source of truth)
 *
 * The authoritative identity of every account is the Supabase `profiles.role`
 * (mirrored into the signed JWT `hierarchyRole` claim at login). Fine-grained
 * permission CODES are therefore a deterministic, server-side function of that
 * cloud role — NOT a row in the local `roles` / `user_roles` / `role_permissions`
 * tables. This module is the single place that mapping lives, so login, the
 * /profile endpoint and the per-request authorization refresh can no longer
 * drift apart and the local role tables are no longer authoritative for the
 * four hierarchy levels.
 *
 * Roles:
 *   platform         — Mother Company root operator (ADMIN). Full access ('*').
 *   agency           — Distribution Agency (L1).
 *   sub_agency       — Sub-Agency (L2).
 *   customer_tenant  — Customer / Tenant (L3).
 *
 * The arrays are returned as FRESH copies (deduped) so a caller mutating the
 * result can never corrupt the shared source of truth.
 */

'use strict';

const HIERARCHY_ROLE_PERMISSIONS = Object.freeze({
  platform: Object.freeze(['*']),
  agency: Object.freeze([
    'dashboard.view',
    'notifications.view',
    'agency_control.subagencies.view',
    'agency_control.subagencies.create',
    'agency_control.agencies.manage',
    'agency_control.customers.manage',
  ]),
  sub_agency: Object.freeze([
    'dashboard.view',
    'notifications.view',
    'agency_control.customers.manage',
  ]),
  customer_tenant: Object.freeze([
    'dashboard.view',
    'notifications.view',
  ]),
});

const VALID_HIERARCHY_ROLES = Object.freeze(Object.keys(HIERARCHY_ROLE_PERMISSIONS));

/**
 * Baseline permission codes for a cloud hierarchy role.
 * @param {string} role  platform | agency | sub_agency | customer_tenant
 * @returns {string[]} fresh, deduped array (empty for an unknown role)
 */
function permissionsForHierarchyRole(role) {
  const base = HIERARCHY_ROLE_PERMISSIONS[role];
  if (!base) return [];
  return Array.from(new Set(base));
}

/** True when the role is a known hierarchy role. */
function isHierarchyRole(role) {
  return VALID_HIERARCHY_ROLES.includes(role);
}

module.exports = {
  HIERARCHY_ROLE_PERMISSIONS,
  VALID_HIERARCHY_ROLES,
  permissionsForHierarchyRole,
  isHierarchyRole,
};