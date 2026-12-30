const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPermissions(role, hierarchyRole, grants = ['*']) {
  const values = new Map([['crm_user', JSON.stringify({ role, hierarchyRole, permissions: grants })]]);
  const context = {
    window: { AuthAPI: { getUser: () => JSON.parse(values.get('crm_user')) } },
    localStorage: { getItem: (key) => values.get(key) || null },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/auth/role-permissions.js'), 'utf8'), context);
  return { permissions: context.window.RolePermissions, values };
}

describe('client capability model', () => {
  it('resolves hierarchy roles and the retained UI capabilities', () => {
    const agency = loadPermissions('AGENCY', 'agency').permissions;
    expect(agency.role()).toBe('agency');
    expect(agency.canViewUsers()).toBe(true);
    expect(agency.canViewSettings()).toBe(true);

    const sub = loadPermissions('AGENCY_ADMIN', 'sub_agency').permissions;
    expect(sub.role()).toBe('sub_agency');
    expect(sub.canViewUsers()).toBe(false);
    // D-1H-1 fix: sub_agency grants include settings.view (server baseline,
    // server/auth/rolePermissions.js) so GET /api/settings works; the sidebar
    // Settings visibility now matches the server authority.
    expect(sub.canViewSettings()).toBe(true);

    const customer = loadPermissions('USER', 'customer_tenant').permissions;
    expect(customer.role()).toBe('customer_tenant');
    expect(customer.canViewUsers()).toBe(false);
    expect(customer.canViewSettings()).toBe(true);
  });

  it('checks server-granted permissions, including the wildcard', () => {
    const granted = loadPermissions('agency', 'agency', ['leads.view', 'settings.view']).permissions;
    expect(granted.hasPermission('leads.view')).toBe(true);
    expect(granted.hasPermission('contacts.view')).toBe(false);
    expect(granted.hasPermission('settings.view')).toBe(true);

    const wildcard = loadPermissions('agency', 'agency', ['*']).permissions;
    expect(wildcard.hasPermission('anything.at.all')).toBe(true);
  });
});

describe('sidebar role restrictions', () => {
  // The grants below are the REAL sets (read from the seeded roles and
  // migrations, and mirrored by server/auth/rolePermissions.js). The sidebar
  // must show every route the server granted and no platform-only route.
  const HIERARCHY_GRANTS = {
    agency: [
      'dashboard.view', 'notifications.view',
      'leads.view', 'contacts.view', 'organizations.view', 'deals.view', 'tasks.view',
      'appointments.view', 'customer_bills.view', 'accounting.view', 'reports.view',
      'products.view', 'inventory.view', 'workflows.view', 'settings.view', 'users.view',
    ],
    sub_agency: [
      'dashboard.view', 'notifications.view',
      'leads.view', 'contacts.view', 'organizations.view', 'deals.view', 'tasks.view',
      'appointments.view', 'customer_bills.view', 'accounting.view', 'reports.view',
      'products.view', 'inventory.view', 'workflows.view',
    ],
    customer_tenant: [
      'dashboard.view', 'notifications.view',
      'leads.view', 'contacts.view', 'organizations.view', 'deals.view', 'tasks.view',
      'appointments.view', 'customer_bills.view', 'accounting.view', 'reports.view',
      'products.view', 'inventory.view', 'workflows.view', 'settings.view',
    ],
  };

  it.each(['agency', 'sub_agency', 'customer_tenant'])(
    '%s sees exactly the CRM routes its server-granted permissions allow',
    (role) => {
      const user = { hierarchyRole: role, role, permissions: HIERARCHY_GRANTS[role] };
      const context = {
        window: { location: { hash: '' }, RolePermissions: null },
        document: { getElementById: () => null },
        localStorage: {
          getItem: (key) => key === 'crm_user' ? JSON.stringify(user) : null,
          setItem() {}, removeItem() {},
        },
        AuthAPI: { getUser: () => user, getProfile: async () => user },
        CustomEvent: function CustomEvent() {},
      };
      context.window.AuthAPI = context.AuthAPI;
      context.window.RolePermissions = loadPermissions(role, role, HIERARCHY_GRANTS[role]).permissions;
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/components/Sidebar.js'), 'utf8'), context);
      const visible = new context.window.Sidebar('sidebar').visibleItems().map((item) => item.path);

      // Routes the server granted for this role must all be present.
      expect(visible).toContain('dashboard');
      expect(visible).toContain('profile');
      expect(visible).toContain('wallet');
      expect(visible).not.toContain('mother-company');
      expect(visible).not.toContain('subscriptions');
      expect(visible).not.toContain('storage');

      if (role === 'agency') {
        for (const path of ['leads', 'contacts', 'organizations', 'deals', 'tasks', 'appointments',
          'action-center', 'customer-bills', 'accounting', 'products', 'workflows', 'reports',
          'users', 'settings']) {
          expect(visible, `agency should retain ${path}`).toContain(path);
        }
      } else if (role === 'sub_agency') {
        // A sub-agency operates the same CRM surface as its parent but is not
        // granted users management or any platform-only route. Settings IS
        // visible: the server baseline grants settings.view to sub_agency.
        expect(visible).toEqual([
          'dashboard', 'leads', 'contacts', 'organizations', 'deals', 'tasks',
          'appointments', 'action-center', 'customer-bills', 'accounting', 'products',
          'workflows', 'reports', 'settings', 'profile', 'wallet',
        ]);
      } else {
        for (const path of ['leads', 'contacts', 'organizations', 'deals', 'tasks', 'appointments',
          'action-center', 'customer-bills', 'accounting', 'products', 'workflows', 'reports',
          'settings']) {
          expect(visible, `customer_tenant should retain ${path}`).toContain(path);
        }
        expect(visible).not.toContain('users');
      }
    },
  );
});