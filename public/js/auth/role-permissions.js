// Central role and capability checks for role-based UI rendering.
// The server remains authoritative; these helpers only shape the interface.
//
// PHASE 1 (old account architecture removal): the account-management
// capabilities (createAgency / createSubAgency / createCustomer /
// manageSubAgencies / manageCustomers / viewMotherCompany / viewAgencyControl /
// viewCustomerTenants) and their helper methods have been retired together with
// the Mother Company / Agency / Sub-Agency / Customer hierarchy. Only the CRM
// capabilities (viewUsers / viewSettings) and role normalization remain.
(function () {
  'use strict';

  const ROLE_CAPABILITIES = {
    platform: ['viewUsers', 'viewSettings'],
    agency: ['viewUsers', 'viewSettings'],
    sub_agency: [],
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
    canViewUsers() { return this.can('viewUsers'); },
    canViewSettings() { return this.can('viewSettings'); },
  };

  window.RolePermissions = RolePermissions;
})();