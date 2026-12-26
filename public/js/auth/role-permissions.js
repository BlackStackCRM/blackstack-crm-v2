// Central role and capability checks for role-based UI rendering.
// The server remains authoritative; these helpers only shape the interface.
//
// FIX (DA dashboard options missing): the account-management capability helpers
// (canCreateAgency / canCreateSubAgency / canCreateCustomer / canManageSubAgencies
// / canManageCustomers) were deleted in the PHASE 1 retirement while hierarchy.js
// and agency-control.js still call them — the calls threw TypeError, which the
// page rendered as missing Create Sub-Agency / Create Customer buttons. They are
// restored as PERMISSION-CODE checks against the server-granted permission list
// (baseline agency_control.* codes arrive deterministically from the cloud role
// via auth/rolePermissions). 'platform' keeps full agency-management capability.
(function () {
  'use strict';

  const ROLE_CAPABILITIES = {
    platform: ['viewUsers', 'viewSettings'],
    agency: ['viewUsers', 'viewSettings'],
    sub_agency: ['viewSettings'],
    customer_tenant: ['viewSettings'],
  };

  function normalizeRole(user) {
    if (!user) return null;
    const explicit = String(user.hierarchyRole || user.hierarchy_role || '').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ROLE_CAPABILITIES, explicit)) return explicit;
    const legacy = String(user.role || '').toLowerCase();
    if (legacy === 'admin' || legacy === 'platform') return 'platform';
    if (legacy === 'agency') return 'agency';
    if (legacy === 'agency_admin' || legacy === 'sub_agency') return 'sub_agency';
    if (legacy === 'customer_admin' || legacy === 'customer_tenant') return 'customer_tenant';
    return null;
  }

  function currentUser() {
    try {
      if (window.AuthAPI && typeof window.AuthAPI.getUser === 'function') {
        const user = window.AuthAPI.getUser();
        if (user) return user;
      }
      return JSON.parse(localStorage.getItem('crm_user') || 'null');
    } catch { return null; }
  }

  const RolePermissions = {
    normalizeRole,
    hasRole(...roles) {
      return roles.flat().includes(normalizeRole(currentUser()));
    },
    role() { return normalizeRole(currentUser()); },
    can(capability) {
      return (ROLE_CAPABILITIES[normalizeRole(currentUser())] || []).includes(capability);
    },
    hasPermission(permission) {
      const user = currentUser();
      const permissions = Array.isArray(user && user.permissions) ? user.permissions : [];
      return permissions.includes('*') || permissions.includes(permission);
    },
    /** Mother Company operator: create a new top-level Distribution Agency. */
    canCreateAgency() {
      return this.hasPermission('mother_company.agencies.create') || this.role() === 'platform';
    },
    /** Distribution Agency (or MC): create a Sub-Agency under its own agency. */
    canCreateSubAgency() {
      const role = this.role();
      if (role === 'platform') return true;
      return role === 'agency' && this.hasPermission('agency_control.subagencies.create');
    },
    /** DA / Sub-Agency (or MC): create a Customer/Tenant in its own scope. */
    canCreateCustomer() {
      const role = this.role();
      if (role === 'platform') return true;
      return ['agency', 'sub_agency'].includes(role) && this.hasPermission('agency_control.customers.manage');
    },
    canManageSubAgencies() {
      const role = this.role();
      if (role === 'platform') return true;
      return role === 'agency' && this.hasPermission('agency_control.subagencies.view');
    },
    canManageCustomers() {
      const role = this.role();
      if (role === 'platform') return true;
      return ['agency', 'sub_agency'].includes(role) && this.hasPermission('agency_control.customers.manage');
    },
    canViewUsers() { return this.can('viewUsers'); },
    canViewSettings() { return this.can('viewSettings'); },
  };

  window.RolePermissions = RolePermissions;
})();