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
  // PHASE 5 P0 (module access fix): a Distribution Agency must be able to use
  // every normal CRM module its role permits. The baseline below grants the
  // full CRM operating surface; data visibility remains scoped per-company and
  // per-agency by RLS (visible_agency_ids / visible_company_ids), so the grant
  // widens CAPABILITY, never DATA exposure.
  agency: Object.freeze([
    'dashboard.view',
    'notifications.view',
    // PHASE 5 P1 (RC2 fix): these were enforced by routes but granted to
    // nobody — non-platform users could never use global search or mark
    // notifications read.
    'notifications.edit',
    'search.view',
    // PHASE 2 (Users page fix): the Sidebar and ROLE_CAPABILITIES on the client
    // already expose Users/Settings to agency accounts, but this baseline never
    // carried users.view — so GET /api/users was 403 for the very role the UI
    // invited to open it. Users management is scoped server-side to the
    // caller's own agency subtree (RLS), so the grant cannot leak other tents.
    'users.view',
    // PHASE 5 P1 (RC5 fix): the client's ROLE_CAPABILITIES already show
    // Settings to agency accounts; grant the read code so GET /api/settings
    // no longer 403s. settings.manage stays platform-only.
    'settings.view',
    'agency_control.subagencies.view',
    'agency_control.subagencies.create',
    'agency_control.agencies.manage',
    'agency_control.customers.manage',
    // PHASE 5 P0: CRM modules (Leads, Contacts, Organizations, Deals, Tasks,
    // Appointments, Activities, Notes, Action Center).
    'leads.view', 'leads.create', 'leads.edit', 'leads.delete',
    'contacts.view', 'contacts.create', 'contacts.edit', 'contacts.delete',
    'organizations.view', 'organizations.create', 'organizations.edit', 'organizations.delete',
    'customers.view', 'customers.delete',
    'deals.view', 'deals.create', 'deals.edit', 'deals.delete',
    'pipelines.view', 'pipelines.delete',
    'tasks.view', 'tasks.create', 'tasks.edit', 'tasks.delete',
    'appointments.view', 'appointments.create', 'appointments.edit', 'appointments.delete',
    'activities.view', 'activities.create', 'activities.delete',
    'notes.view', 'notes.create', 'notes.edit', 'notes.delete',
    'relationships.view', 'relationships.delete',
    // PHASE 5 P0: Products, Inventory / Stock Management.
    'products.view', 'products.create', 'products.edit', 'products.delete',
    'inventory.view', 'inventory.create', 'inventory.edit', 'inventory.delete',
    // PHASE 5 P0: Accounting & Finance, Invoices, Payments, Reports.
    'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.cancel',
    'accounting.manage', 'accounting.post', 'accounting.reverse',
    'coa.manage', 'budget.manage', 'finance.manage',
    'tax.view', 'tax.create', 'tax.reports',
    'reports.view', 'reports.export',
    // PHASE 5 P0: Customer Bills (billing lifecycle). Record-payment/credit/
    // debit/collections codes are included; MC-only financial overrides
    // (wallet credit, subscription manage) stay platform-only.
    'customer_bills.view', 'customer_bills.create', 'customer_bills.edit',
    'customer_bills.delete_draft', 'customer_bills.approve', 'customer_bills.post',
    'customer_bills.send', 'customer_bills.cancel', 'customer_bills.record_payment',
    'customer_bills.allocate', 'customer_bills.reconcile',
    'customer_bills.view_aging', 'customer_bills.view_outstanding',
    'customer_bills.view_statement', 'customer_bills.view_reports',
    'customer_bills.export', 'customer_bills.export_reports',
    'customer_bills.view_credit_note', 'customer_bills.create_credit_note',
    'customer_bills.cancel_credit_note', 'customer_bills.view_debit_note',
    'customer_bills.create_debit_note', 'customer_bills.cancel_debit_note',
    'customer_bills.manage_collections', 'customer_bills.view_collection_dashboard',
    'customer_bills.view_collections',
    // PHASE 5 P0: Workflows.
    'workflows.view', 'workflows.manage', 'workflows.execute',
  ]),
  // PHASE 5 P0: a Sub-Agency (L2) operates the same CRM surface as its parent
  // Agency; every data path is constrained to the sub-agency's own subtree by
  // RLS. Management of sub-agencies and the wallet subscription lifecycle
  // remain Agency-level (not granted here).
  sub_agency: Object.freeze([
    'dashboard.view',
    'notifications.view',
    'notifications.edit',
    'search.view',
    'agency_control.customers.manage',
    'leads.view', 'leads.create', 'leads.edit', 'leads.delete',
    'contacts.view', 'contacts.create', 'contacts.edit', 'contacts.delete',
    'organizations.view', 'organizations.create', 'organizations.edit', 'organizations.delete',
    'customers.view', 'customers.delete',
    'deals.view', 'deals.create', 'deals.edit', 'deals.delete',
    'pipelines.view', 'pipelines.delete',
    'tasks.view', 'tasks.create', 'tasks.edit', 'tasks.delete',
    'appointments.view', 'appointments.create', 'appointments.edit', 'appointments.delete',
    'activities.view', 'activities.create', 'activities.delete',
    'notes.view', 'notes.create', 'notes.edit', 'notes.delete',
    'relationships.view', 'relationships.delete',
    'products.view', 'products.create', 'products.edit', 'products.delete',
    'inventory.view', 'inventory.create', 'inventory.edit', 'inventory.delete',
    'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.cancel',
    'accounting.manage', 'accounting.post', 'accounting.reverse',
    'coa.manage', 'budget.manage', 'finance.manage',
    'tax.view', 'tax.create', 'tax.reports',
    'reports.view', 'reports.export',
    'customer_bills.view', 'customer_bills.create', 'customer_bills.edit',
    'customer_bills.delete_draft', 'customer_bills.approve', 'customer_bills.post',
    'customer_bills.send', 'customer_bills.cancel', 'customer_bills.record_payment',
    'customer_bills.allocate', 'customer_bills.reconcile',
    'customer_bills.view_aging', 'customer_bills.view_outstanding',
    'customer_bills.view_statement', 'customer_bills.view_reports',
    'customer_bills.export', 'customer_bills.export_reports',
    'customer_bills.view_credit_note', 'customer_bills.create_credit_note',
    'customer_bills.cancel_credit_note', 'customer_bills.view_debit_note',
    'customer_bills.create_debit_note', 'customer_bills.cancel_debit_note',
    'customer_bills.manage_collections', 'customer_bills.view_collection_dashboard',
    'customer_bills.view_collections',
    'workflows.view', 'workflows.manage', 'workflows.execute',
  ]),
  customer_tenant: Object.freeze([
    'dashboard.view',
    'notifications.view',
    'notifications.edit',
    'search.view',
    // PHASE 5 P1 (RC5 fix): the sidebar and route guard show Settings to
    // customer tenants; grant the read code so GET /api/settings no longer
    // 403s. Write access (settings.manage) stays denied by both the baseline
    // and the role boundary.
    'settings.view',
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