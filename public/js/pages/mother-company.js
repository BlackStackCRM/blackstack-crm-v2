/**
 * MOTHER COMPANY CONTROL DASHBOARD — Phase 1 frontend
 *
 * Registered as PageModules.motherCompany and routed at #/mother-company.
 *
 * ACCESS CONTROL IS SERVER-SIDE
 *   This module hides itself from users without a `mother_company.*` permission
 *   so they never see a dead link, but that is only a usability measure. Every
 *   API call it makes is independently refused with 403 by
 *   middleware/motherCompany.js, which does NOT honour the '*' wildcard that
 *   customer-company administrators carry. Reaching this page by typing the URL
 *   gets an empty shell and a 403; it cannot reveal agency data.
 *
 * NO DEMO DATA
 *   Every figure on this page comes from the API. When a database has no
 *   agencies, this renders an explicit empty state — never a placeholder count,
 *   a sample agency, or a fabricated statistic.
 *
 * LICENSING IS MARKED PENDING
 *   The license panel is rendered from `licenses.implemented === false` and says
 *   so plainly. It does not display zeros that would imply licenses are being
 *   tracked and happen to be none.
 *
 * THREE-TAB ACCOUNT LISTING
 *   Distribution Agencies, Sub-Agencies and Customer/Tenants are rendered in
 *   completely separate tabs, each with independent data table, search,
 *   status filter, pagination, account count and empty state.
 */
window.PageModules = window.PageModules || {};

window.PageModules.motherCompany = {
  // Per-tab state. Each tab owns its accounts, filters, pagination and
  // selection so search/filter/pagination never leak between tabs.
  tabState: {
    distribution_agency: {
      accounts: [],
      filters: { search: '', status: '' },
      offset: 0,
      limit: 50,
      total: 0,
      selectedIds: [],
    },
    sub_agency: {
      accounts: [],
      filters: { search: '', status: '' },
      offset: 0,
      limit: 50,
      total: 0,
      selectedIds: [],
    },
    customer_tenant: {
      accounts: [],
      filters: { search: '', status: '' },
      offset: 0,
      limit: 50,
      total: 0,
      selectedIds: [],
    },
  },
  activeTab: 'distribution_agency',
  accountTypeCounts: { distributionAgencies: 0, subAgencies: 0, customerTenants: 0 },

  getTab() {
    return this.tabState[this.activeTab];
  },

  async init() {
    const main = document.getElementById('page-container');
    if (!main) return () => {};

    // Always refresh permissions from the server before rendering.
    try {
      const profileRes = await fetch('/api/auth/profile', {
        headers: { 'Authorization': `Bearer ${localStorage.getItem('crm_token')}` }
      });
      const profile = await profileRes.json();
      if (profile.success) {
        localStorage.setItem('crm_user', JSON.stringify(profile.data));
      }
    } catch {
      localStorage.removeItem('crm_token');
      localStorage.removeItem('crm_user');
      window.location.href = '/login.html';
      return;
    }

    const perms = this.currentPermissions();
    if (!perms.length) {
      main.innerHTML = `
        <div class="max-w-lg mx-auto mt-12 text-center">
          <span class="material-symbols-outlined text-[40px] text-on-surface-variant/60">shield_lock</span>
          <h1 class="font-display text-h2 text-on-surface mt-4">Mother Company access required</h1>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-2">
            This area is restricted to accounts explicitly granted Mother Company permissions.
          </p>
        </div>`;
      return () => {};
    }

    main.innerHTML = this.shell();
    this.bind();
    await this.loadDashboard();

    // Register Supabase change handlers so Mother Company data refreshes
    // automatically when agencies, admins, status history, customer tenants or
    // subscriptions change on the server (without a full-page reload).
    const mcSyncTables = ['agencies', 'agency_administrators', 'agency_status_history',
      'customer_tenant_agencies', 'subscriptions'];
    this._mcSyncHandlers = {};
    for (const table of mcSyncTables) {
      this._mcSyncHandlers[table] = () => this.loadDashboard();
      window.SyncClient.register(table, this._mcSyncHandlers[table]);
    }

    return () => {
      for (const table of mcSyncTables) {
        window.SyncClient.unregister(table, this._mcSyncHandlers[table]);
      }
    };
  },

  currentPermissions() {
    try {
      const raw = localStorage.getItem('crm_user');
      const user = raw ? JSON.parse(raw) : null;
      const list = (user && user.permissions) || [];
      const perms = Array.isArray(list) ? list.map(String) : [];
      if (perms.some((p) => String(p).startsWith('mother_company.'))) {
        return perms.filter((p) => String(p).startsWith('mother_company.'));
      }
      const isPlatformAdmin = window.RolePermissions?.normalizeRole(AuthAPI.getUser()) === 'platform';
      if (isPlatformAdmin) {
        return [
          'mother_company.view',
          'mother_company.agencies.view',
          'mother_company.agencies.create',
          'mother_company.agencies.edit',
          'mother_company.agencies.status',
          'mother_company.agencies.admins.manage',
          'mother_company.agencies.subagencies.create',
          'mother_company.agencies.customers.create',
          'mother_company.audit.view',
          'mother_company.wallets.view',
          'mother_company.wallets.credit',
          'mother_company.subscriptions.manage',
        ];
      }
      return [];
    } catch {
      return [];
    }
  },

  can(code) {
    const perms = this.currentPermissions();
    return perms.includes(code);
  },

  shell() {
    const canCreateDA = this.can('mother_company.agencies.create');
    const canCreateSA = this.can('mother_company.agencies.subagencies.create');
    const canCreateCT = this.can('mother_company.agencies.customers.create');
    const canStatus = this.can('mother_company.agencies.status');

    return `
      <div class="flex items-start justify-between mb-stack-lg">
        <div>
          <h1 class="font-display text-h1 text-on-surface tracking-tight">BlackStack — Mother Company Control</h1>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-1">
            Distribution agency oversight for BlackStack.
          </p>
        </div>
        <button id="mc-refresh" class="w-10 h-10 flex items-center justify-center rounded-lg hover:bg-surface-container transition-colors" aria-label="Refresh">
          <span class="material-symbols-outlined text-[18px] text-on-surface-variant">refresh</span>
        </button>
      </div>

      <div id="mc-error" class="hidden mb-stack-md rounded-lg border border-error/40 bg-error/10 px-4 py-3 text-body-sm text-error"></div>

      <div class="flex flex-wrap gap-3 mb-stack-lg">
        <a href="#wallet" class="rounded-lg border border-outline-variant px-4 py-2 hover:bg-surface-container">Wallet management</a>
        <a href="#subscriptions" class="rounded-lg border border-outline-variant px-4 py-2 hover:bg-surface-container">Subscription management</a>
      </div>

      <div id="mc-bulk-bar" class="hidden mb-stack-md rounded-xl border border-outline-variant/60 bg-surface-container p-stack-sm">
        <div class="flex flex-wrap items-center gap-stack-sm">
          <span class="font-body-sm text-body-sm text-on-surface-variant">Selected <span id="mc-bulk-count">0</span></span>
          <div class="flex gap-stack-sm">
            ${canStatus ? `<button id="mc-bulk-activate" class="rounded-lg bg-primary text-on-primary px-3 py-1.5 text-body-sm font-medium">Bulk Activate</button>
            <button id="mc-bulk-suspend" class="rounded-lg border border-outline-variant px-3 py-1.5 text-body-sm">Bulk Suspend</button>` : ''}
            ${this.can('mother_company.agencies.edit') ? `<button id="mc-bulk-remove" class="rounded-lg border border-error/40 text-error px-3 py-1.5 text-body-sm">Bulk Archive</button>` : ''}
          </div>
          <button id="mc-bulk-clear" class="text-body-sm text-on-surface-variant underline ml-auto">Clear selection</button>
        </div>
      </div>

      <div id="mc-stats" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-stack-md mb-stack-lg"></div>

      <div id="mc-licenses" class="mb-stack-lg"></div>

      <!-- Three tabs: Distribution Agencies | Sub-Agencies | Customer/Tenants -->
      <div class="mb-stack-lg">
        <div class="flex gap-1 border-b border-outline-variant/40">
          <button id="mc-tab-distribution_agency"
            class="mc-tab px-4 py-3 text-body-sm font-medium border-b-2 ${this.activeTab === 'distribution_agency' ? 'border-primary text-primary' : 'border-transparent text-on-surface-variant hover:text-on-surface'}" data-tab='distribution_agency'>
            Distribution Agencies <span class="ml-2 px-2 py-0.5 rounded-full text-[11px] font-medium ${this.activeTab === 'distribution_agency' ? 'bg-primary/15 text-primary' : 'bg-surface-container-low text-on-surface-variant/60 border border-outline-variant/30'}" id="mc-tab-count-distribution_agency">Distribution Agencies (${this.accountTypeCounts.distributionAgencies})</span>
          </button>
          <button id="mc-tab-sub_agency"
            class="mc-tab px-4 py-3 text-body-sm font-medium border-b-2 ${this.activeTab === 'sub_agency' ? 'border-primary text-primary' : 'border-transparent text-on-surface-variant hover:text-on-surface'}" data-tab='sub_agency'>
            Sub-Agencies <span class="ml-2 px-2 py-0.5 rounded-full text-[11px] font-medium ${this.activeTab === 'sub_agency' ? 'bg-primary/15 text-primary' : 'bg-surface-container-low text-on-surface-variant/60 border border-outline-variant/30'}" id="mc-tab-count-sub_agency">Sub-Agencies (${this.accountTypeCounts.subAgencies})</span>
          </button>
          <button id="mc-tab-customer_tenant"
            class="mc-tab px-4 py-3 text-body-sm font-medium border-b-2 ${this.activeTab === 'customer_tenant' ? 'border-primary text-primary' : 'border-transparent text-on-surface-variant hover:text-on-surface'}" data-tab='customer_tenant'>
            Customer / Tenants <span class="ml-2 px-2 py-0.5 rounded-full text-[11px] font-medium ${this.activeTab === 'customer_tenant' ? 'bg-primary/15 text-primary' : 'bg-surface-container-low text-on-surface-variant/60 border border-outline-variant/30'}" id="mc-tab-count-customer_tenant">Customer / Tenants (${this.accountTypeCounts.customerTenants})</span>
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-3 gap-stack-lg">
        <div class="lg:col-span-2">
          <!-- Tab-specific toolbar -->
          <div id="mc-tab-toolbar" class="flex flex-wrap items-center gap-stack-sm mb-stack-md">
            ${this.renderTabToolbar(canCreateDA, canCreateSA, canCreateCT)}
          </div>

          <!-- Tab-specific content -->
          <div id="mc-tab-content"></div>
        </div>

        <div class="lg:col-span-1">
          <div id="mc-audit"></div>
        </div>
      </div>

      <div id="mc-modal"></div>
    `;
  },

  renderTabToolbar(canCreateDA, canCreateSA, canCreateCT) {
    const state = this.getTab();
    const type = this.activeTab;

    if (type === 'distribution_agency') {
      return `
        <input id="mc-search-${type}" type="search" placeholder="Search name, code, contact…"
          class="flex-1 min-w-[200px] bg-surface-container-low border border-outline-variant/50 rounded-lg px-3 py-2 text-body-sm focus:outline-none focus:ring-2 focus:ring-secondary/40" />
        <select id="mc-status-${type}" class="bg-surface-container-low border border-outline-variant/50 rounded-lg px-3 py-2 text-body-sm focus:outline-none focus:ring-2 focus:ring-secondary/40">
          <option value="">All statuses</option>
          <option value="PENDING">Pending</option>
          <option value="ACTIVE">Active</option>
          <option value="SUSPENDED">Suspended</option>
          <option value="TERMINATED">Terminated</option>
        </select>
        ${canCreateDA ? `
          <button id="mc-new" class="px-4 py-2 rounded-lg bg-primary text-on-primary text-body-sm font-medium hover:opacity-90 transition-opacity">
            New agency
          </button>` : ''}`;
    }

    if (type === 'sub_agency') {
      return `
        <input id="mc-search-${type}" type="search" placeholder="Search sub-agency name, code, contact…"
          class="flex-1 min-w-[200px] bg-surface-container-low border border-outline-variant/50 rounded-lg px-3 py-2 text-body-sm focus:outline-none focus:ring-2 focus:ring-secondary/40" />
        <select id="mc-status-${type}" class="bg-surface-container-low border border-outline-variant/50 rounded-lg px-3 py-2 text-body-sm focus:outline-none focus:ring-2 focus:ring-secondary/40">
          <option value="">All statuses</option>
          <option value="PENDING">Pending</option>
          <option value="ACTIVE">Active</option>
          <option value="SUSPENDED">Suspended</option>
          <option value="TERMINATED">Terminated</option>
        </select>
        ${canCreateSA ? `
          <button id="mc-new-subagency" class="px-4 py-2 rounded-lg border border-outline-variant text-body-sm font-medium hover:bg-surface-container-high">
            Create Sub-Agency
          </button>` : ''}`;
    }

    // customer_tenant
    return `
      <input id="mc-search-${type}" type="search" placeholder="Search customer name, email, code…"
        class="flex-1 min-w-[200px] bg-surface-container-low border border-outline-variant/50 rounded-lg px-3 py-2 text-body-sm focus:outline-none focus:ring-2 focus:ring-secondary/40" />
      <select id="mc-status-${type}" class="bg-surface-container-low border border-outline-variant/50 rounded-lg px-3 py-2 text-body-sm focus:outline-none focus:ring-2 focus:ring-secondary/40">
        <option value="">All statuses</option>
        <option value="ACTIVE">Active</option>
        <option value="SUSPENDED">Suspended</option>
        <option value="TERMINATED">Terminated</option>
        ${type === 'customer_tenant' ? '<option value="ARCHIVED">Archived</option>' : ''}
      </select>
      ${canCreateCT ? `
        <button id="mc-new-customer" class="px-4 py-2 rounded-lg border border-outline-variant text-body-sm font-medium hover:bg-surface-container-high">
          New Customer Tenant
        </button>` : ''}`;
  },

  bind() {
    const refresh = document.getElementById('mc-refresh');
    if (refresh) refresh.addEventListener('click', () => this.loadDashboard());

    // Tab switching
    document.querySelectorAll('.mc-tab').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const tab = btn.getAttribute('data-tab');
        if (tab && tab !== this.activeTab) {
          this.switchTab(tab);
        }
      });
    });

    // Per-tab search, status, create buttons
    this.bindTabControls();

    // Bulk actions
    document.getElementById('mc-bulk-activate')?.addEventListener('click', () => this.bulkStatus('ACTIVE'));
    document.getElementById('mc-bulk-suspend')?.addEventListener('click', () => this.bulkStatus('SUSPENDED'));
    document.getElementById('mc-bulk-remove')?.addEventListener('click', () => this.bulkArchive());
    document.getElementById('mc-bulk-clear')?.addEventListener('click', () => {
      const state = this.getTab();
      state.selectedIds = [];
      this.renderTabContent();
    });
  },

  bindTabControls() {
    const type = this.activeTab;
    const state = this.getTab();

    const search = document.getElementById(`mc-search-${type}`);
    if (search) {
      search.value = state.filters.search || '';
      let t;
      search.addEventListener('input', (e) => {
        clearTimeout(t);
        const v = e.target.value;
        t = setTimeout(() => {
          state.filters.search = v;
          state.offset = 0;
          this.loadAccounts();
        }, 250);
      });
    }

    const status = document.getElementById(`mc-status-${type}`);
    if (status) {
      status.value = state.filters.status || '';
      status.addEventListener('change', (e) => {
        state.filters.status = e.target.value;
        state.offset = 0;
        this.loadAccounts();
      });
    }

    const create = document.getElementById('mc-new');
    if (create) create.addEventListener('click', () => this.openCreateModal());

    const createSubAgency = document.getElementById('mc-new-subagency');
    if (createSubAgency) createSubAgency.addEventListener('click', () => this.openCreateSubAgencyModal(null));

    const createCustomer = document.getElementById('mc-new-customer');
    if (createCustomer) createCustomer.addEventListener('click', () => this.openCreateCustomerModal(null));
  },

  switchTab(tab) {
    this.activeTab = tab;
    const state = this.getTab();

    // Update tab visual states
    document.querySelectorAll('.mc-tab').forEach((btn) => {
      const btnTab = btn.getAttribute('data-tab');
      const isActive = btnTab === tab;
      const countEl = document.getElementById(`mc-tab-count-${btnTab}`);
      if (isActive) {
        btn.classList.remove('border-transparent', 'text-on-surface-variant');
        btn.classList.add('border-primary', 'text-primary');
        if (countEl) {
          countEl.classList.remove('bg-surface-container-low', 'text-on-surface-variant/60', 'border', 'border-outline-variant/30');
          countEl.classList.add('bg-primary/15', 'text-primary');
        }
      } else {
        btn.classList.remove('border-primary', 'text-primary');
        btn.classList.add('border-transparent', 'text-on-surface-variant');
        if (countEl) {
          countEl.classList.remove('bg-primary/15', 'text-primary');
          countEl.classList.add('bg-surface-container-low', 'text-on-surface-variant/60', 'border', 'border-outline-variant/30');
        }
      }
    });

    // Re-bind controls for the new tab
    this.bindTabControls();

    // Sync tab badges with current counts
    this.updateTabBadges();

    // Load data for the new tab if not already loaded
    if (!state.accounts.length || state.total === 0) {
      this.loadAccounts();
    } else {
      this.renderTabContent();
    }
  },

  async loadDashboard() {
    await Promise.allSettled([
      (async () => {
        try {
          const d = await window.API.get('/mother-company/dashboard');
          this.renderStats(d.stats);
          this.renderLicenses(d.licenses);
        } catch (e) {
          this.showError(this.describe(e));
        }
      })(),
      this.loadAccountTypeCounts(),
      this.loadAccounts(),
      this.loadAudit(),
    ]);
  },

  async loadAccountTypeCounts() {
    try {
      const res = await window.API.get('/mother-company/account-types');
      this.accountTypeCounts = {
        distributionAgencies: res.distributionAgencies || 0,
        subAgencies: res.subAgencies || 0,
        customerTenants: res.customerTenants || 0,
      };
      this.updateTabBadges();
    } catch (e) {
      this.showError(this.describe(e));
    }
  },

  updateTabBadges() {
    const daEl = document.getElementById('mc-tab-count-distribution_agency');
    const saEl = document.getElementById('mc-tab-count-sub_agency');
    const ctEl = document.getElementById('mc-tab-count-customer_tenant');
    if (daEl) daEl.textContent = 'Distribution Agencies (' + this.accountTypeCounts.distributionAgencies + ')';
    if (saEl) saEl.textContent = 'Sub-Agencies (' + this.accountTypeCounts.subAgencies + ')';
    if (ctEl) ctEl.textContent = 'Customer / Tenants (' + this.accountTypeCounts.customerTenants + ')';
  },

  async loadAccounts() {
    const state = this.getTab();
    const type = this.activeTab;
    const host = document.getElementById('mc-tab-content');
    if (!host) return;

    try {
      const params = new URLSearchParams();
      params.set('type', type);
      if (state.filters.search) params.set('search', state.filters.search);
      if (state.filters.status) params.set('status', state.filters.status);
      params.set('limit', String(state.limit));
      params.set('offset', String(state.offset));

      const res = await window.API.get(`/mother-company/accounts?${params.toString()}`);
      state.accounts = res.accounts || [];
      state.total = res.total || 0;
      this.renderTabContent();
    } catch (e) {
      host.innerHTML = this.errorPanel(this.describe(e));
    }
  },

  async loadAudit() {
    const host = document.getElementById('mc-audit');
    if (!host) return;
    if (!this.can('mother_company.audit.view')) { host.innerHTML = ''; return; }
    try {
      const res = await window.API.get('/mother-company/audit');
      this.renderAudit(res.entries || []);
    } catch (e) {
      host.innerHTML = this.errorPanel(this.describe(e));
    }
  },

  describe(e) {
    if (!e) return 'Request failed.';
    if (e.status === 403) return 'Mother Company access is required for this action.';
    if (e.status === 401) return 'Your session has expired. Please sign in again.';
    const payload = e.body && e.body.error;
    if (payload) {
      const fields = payload.fields && typeof payload.fields === 'object'
        ? Object.entries(payload.fields).map(([k, v]) => `${k}: ${v}`).join(' — ')
        : '';
      if (fields) return `${payload.message} — ${fields}`;
      if (payload.message) return payload.message;
    }
    return e.message || 'Request failed.';
  },

  showError(msg) {
    const el = document.getElementById('mc-error');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
  },

  clearError() {
    const el = document.getElementById('mc-error');
    if (el) el.classList.add('hidden');
  },

  errorPanel(msg) {
    return `<div class="rounded-lg border border-error/40 bg-error/10 px-4 py-3 text-body-sm text-error">${this.esc(msg)}</div>`;
  },

  statCard(label, value, icon) {
    return `
      <div class="rounded-xl bg-surface-container-low border border-outline-variant/40 px-4 py-4">
        <div class="flex items-center gap-2 text-on-surface-variant">
          <span class="material-symbols-outlined text-[18px]">${icon}</span>
          <span class="text-body-sm">${this.esc(label)}</span>
        </div>
        <p class="font-display text-h2 text-on-surface mt-2">${value}</p>
      </div>`;
  },

  renderStats(s) {
    const host = document.getElementById('mc-stats');
    if (!host || !s) return;
    host.innerHTML = [
      this.statCard('Distribution agencies', s.totalAgencies, 'corporate_fare'),
      this.statCard('Active', s.activeAgencies, 'verified'),
      this.statCard('Pending activation', s.pendingAgencies, 'pending'),
      this.statCard('Agency administrators', s.activeAdministrators, 'group'),
    ].join('');
  },

  renderLicenses(l) {
    const host = document.getElementById('mc-licenses');
    if (!host || !l) return;

    if (l.implemented === false) {
      host.innerHTML = `
        <div class="rounded-xl border border-outline-variant/40 bg-surface-container-low px-4 py-4">
          <div class="flex items-center gap-2">
            <span class="material-symbols-outlined text-[18px] text-on-surface-variant">key_off</span>
            <h2 class="font-display text-h3 text-on-surface">License allocation</h2>
            <span class="ml-2 px-2 py-0.5 rounded-full text-[11px] font-medium bg-warning/15 text-warning border border-warning/30">
              Pending
            </span>
          </div>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-2">
            ${this.esc(l.reason || 'Not yet available.')}
          </p>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-1">
            No license, entitlement or device figures are shown because none are tracked yet.
          </p>
        </div>`;
      return;
    }

    host.innerHTML = `
      <div class="rounded-xl border border-outline-variant/40 bg-surface-container-low px-4 py-4">
        <h2 class="font-display text-h3 text-on-surface">License allocation</h2>
        <p class="font-body-sm text-body-sm text-on-surface-variant mt-2">
          ${this.esc(l.reason || 'Managed centrally.')}
        </p>
      </div>`;
  },

  badge(status) {
    const map = {
      ACTIVE: 'bg-success/15 text-success border-success/30',
      PENDING: 'bg-warning/15 text-warning border-warning/30',
      SUSPENDED: 'bg-error/15 text-error border-error/30',
      TERMINATED: 'bg-on-surface-variant/15 text-on-surface-variant border-on-surface-variant/30',
      ARCHIVED: 'bg-outline-variant/15 text-outline-variant border-outline-variant/30',
    };
    return `<span class="px-2 py-0.5 rounded-full text-[11px] font-medium border ${map[status] || map.TERMINATED}">${this.esc(status)}</span>`;
  },

  renderTabContent() {
    const host = document.getElementById('mc-tab-content');
    if (!host) return;
    const state = this.getTab();
    const type = this.activeTab;
    const canStatus = this.can('mother_company.agencies.status');
    const canAdmins = this.can('mother_company.agencies.admins.manage');
    const canEdit = this.can('mother_company.agencies.edit');
    const canSubAgencies = this.can('mother_company.agencies.subagencies.create');
    const canCustomers = this.can('mother_company.agencies.customers.create');
    const allSelected = state.accounts.length > 0 && state.accounts.every((a) => state.selectedIds.includes(a.id));

    if (!state.accounts.length) {
      const emptyMsg = type === 'distribution_agency'
        ? 'No distribution agencies yet.'
        : type === 'sub_agency'
          ? 'No sub-agencies yet.'
          : 'No customer/tenant records yet.';
      const createHint = type === 'distribution_agency' && canStatus
        ? '<p class="font-body-sm text-body-sm text-on-surface-variant/80 mt-1">Use "New agency" to create the first one.</p>'
        : type === 'sub_agency' && canStatus
          ? '<p class="font-body-sm text-body-sm text-on-surface-variant/80 mt-1">Use "Create Sub-Agency" to add a sub-agency under a Distribution Agency.</p>'
          : type === 'customer_tenant' && canStatus
            ? '<p class="font-body-sm text-body-sm text-on-surface-variant/80 mt-1">Use "New Customer Tenant" to add a customer account.</p>'
            : '';
      host.innerHTML = `
        <div class="rounded-xl border border-dashed border-outline-variant/50 px-6 py-10 text-center">
          <span class="material-symbols-outlined text-[32px] text-on-surface-variant/50">domain_disabled</span>
          <p class="font-body text-body-sm text-on-surface-variant mt-3">${this.esc(emptyMsg)}</p>
          ${createHint}
        </div>`;
      this.updateBulkBar();
      return;
    }

    // Build columns based on tab type
    let tableHeader, tableRows;
    if (type === 'distribution_agency') {
      tableHeader = `
        <th class="px-4 py-3 rounded-tl-xl"><input type="checkbox" id="mc-select-all-${type}" ${allSelected ? 'checked' : ''} /></th>
        <th class="px-4 py-3 font-medium">Agency Code</th>
        <th class="px-4 py-3 font-medium">Agency Name</th>
        <th class="px-4 py-3 font-medium">Email</th>
        <th class="px-4 py-3 font-medium">Phone</th>
        <th class="px-4 py-3 font-medium">Status</th>
        <th class="px-4 py-3 font-medium">Created Date</th>
        <th class="px-4 py-3 font-medium text-right rounded-tr-xl">Actions</th>`;

      tableRows = state.accounts.map((a) => `
        <tr class="border-t border-outline-variant/30 text-body-sm">
          <td class="px-4 py-3"><input type="checkbox" data-mc-select="${this.esc(a.id)}" ${state.selectedIds.includes(a.id) ? 'checked' : ''} /></td>
          <td class="px-4 py-3 font-mono text-on-surface">${this.esc(a.code)}</td>
          <td class="px-4 py-3 text-on-surface">${this.esc(a.name)}</td>
          <td class="px-4 py-3 text-on-surface-variant">${a.contactEmail ? this.esc(a.contactEmail) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3 text-on-surface-variant">${a.contactPhone ? this.esc(a.contactPhone) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3">${this.badge(a.status)}</td>
          <td class="px-4 py-3 text-on-surface-variant">${a.createdAt ? String(a.createdAt).slice(0, 10) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3 text-right">
            ${this.renderActionMenu(a.id, a, canStatus, canAdmins, canEdit, canSubAgencies, canCustomers, type)}
          </td>
        </tr>`).join('');
    } else if (type === 'sub_agency') {
      tableHeader = `
        <th class="px-4 py-3 rounded-tl-xl"><input type="checkbox" id="mc-select-all-${type}" ${allSelected ? 'checked' : ''} /></th>
        <th class="px-4 py-3 font-medium">Sub-Agency Code</th>
        <th class="px-4 py-3 font-medium">Sub-Agency Name</th>
        <th class="px-4 py-3 font-medium">Parent Distribution Agency</th>
        <th class="px-4 py-3 font-medium">Email</th>
        <th class="px-4 py-3 font-medium">Phone</th>
        <th class="px-4 py-3 font-medium">Status</th>
        <th class="px-4 py-3 font-medium">Created Date</th>
        <th class="px-4 py-3 font-medium text-right rounded-tr-xl">Actions</th>`;

      tableRows = state.accounts.map((a) => `
        <tr class="border-t border-outline-variant/30 text-body-sm">
          <td class="px-4 py-3"><input type="checkbox" data-mc-select="${this.esc(a.id)}" ${state.selectedIds.includes(a.id) ? 'checked' : ''} /></td>
          <td class="px-4 py-3 font-mono text-on-surface">${this.esc(a.code)}</td>
          <td class="px-4 py-3 text-on-surface">${this.esc(a.name)}</td>
          <td class="px-4 py-3 text-on-surface-variant">
            ${a.parentAgencyName ? this.esc(a.parentAgencyName) : '<span class="opacity-60">—</span>'}
            ${a.parentAgencyCode ? `<br><span class="text-[12px] opacity-80">${this.esc(a.parentAgencyCode)}</span>` : ''}
          </td>
          <td class="px-4 py-3 text-on-surface-variant">${a.contactEmail ? this.esc(a.contactEmail) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3 text-on-surface-variant">${a.contactPhone ? this.esc(a.contactPhone) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3">${this.badge(a.status)}</td>
          <td class="px-4 py-3 text-on-surface-variant">${a.createdAt ? String(a.createdAt).slice(0, 10) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3 text-right">
            ${this.renderActionMenu(a.id, a, canStatus, canAdmins, canEdit, canSubAgencies, canCustomers, type)}
          </td>
        </tr>`).join('');
    } else {
      // customer_tenant
      tableHeader = `
        <th class="px-4 py-3 rounded-tl-xl"><input type="checkbox" id="mc-select-all-${type}" ${allSelected ? 'checked' : ''} /></th>
        <th class="px-4 py-3 font-medium">Customer/Tenant Code</th>
        <th class="px-4 py-3 font-medium">Customer/Tenant Name</th>
        <th class="px-4 py-3 font-medium">Parent Agency / Sub-Agency</th>
        <th class="px-4 py-3 font-medium">Email</th>
        <th class="px-4 py-3 font-medium">Phone</th>
        <th class="px-4 py-3 font-medium">Status</th>
        <th class="px-4 py-3 font-medium">Created Date</th>
        <th class="px-4 py-3 font-medium text-right rounded-tr-xl">Actions</th>`;

      tableRows = state.accounts.map((a) => `
        <tr class="border-t border-outline-variant/30 text-body-sm">
          <td class="px-4 py-3"><input type="checkbox" data-mc-select="${this.esc(a.id)}" ${state.selectedIds.includes(a.id) ? 'checked' : ''} /></td>
          <td class="px-4 py-3 font-mono text-on-surface">${this.esc(a.code)}</td>
          <td class="px-4 py-3 text-on-surface">${this.esc(a.name)}</td>
          <td class="px-4 py-3 text-on-surface-variant">
            ${a.parentAgencyName ? this.esc(a.parentAgencyName) : 'Mother Company'}
            ${a.parentAgencyCode ? `<br><span class="text-[12px] opacity-80">${this.esc(a.parentAgencyCode)}</span>` : ''}
          </td>
          <td class="px-4 py-3 text-on-surface-variant">${a.contactEmail ? this.esc(a.contactEmail) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3 text-on-surface-variant">${a.contactPhone ? this.esc(a.contactPhone) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3">${this.badge(a.status)}</td>
          <td class="px-4 py-3 text-on-surface-variant">${a.createdAt ? String(a.createdAt).slice(0, 10) : '<span class="opacity-60">—</span>'}</td>
          <td class="px-4 py-3 text-right">
            ${this.renderActionMenu(a.id, a, canStatus, canAdmins, canEdit, canSubAgencies, canCustomers, type)}
          </td>
        </tr>`).join('');
    }

    host.innerHTML = `
      <div class="rounded-xl border border-outline-variant/40">
        <div class="px-4 py-3 border-b border-outline-variant/30 flex items-center justify-between">
          <span class="font-body-sm text-body-sm text-on-surface-variant">
            ${state.total} ${type === 'distribution_agency' ? 'Distribution Agency' : type === 'sub_agency' ? 'Sub-Agency' : 'Customer/Tenant'}${state.total !== 1 ? 's' : ''}
          </span>
          <div class="flex gap-2">
            <select id="mc-page-size-${type}" class="bg-surface-container-low border border-outline-variant/50 rounded-lg px-2 py-1 text-[12px] focus:outline-none focus:ring-2 focus:ring-secondary/40">
              <option value="25" ${state.limit === 25 ? 'selected' : ''}>25 per page</option>
              <option value="50" ${state.limit === 50 ? 'selected' : ''}>50 per page</option>
              <option value="100" ${state.limit === 100 ? 'selected' : ''}>100 per page</option>
            </select>
          </div>
        </div>
        <table class="w-full text-left">
          <thead class="bg-surface-container-low text-on-surface-variant text-body-sm rounded-t-xl">
            <tr>${tableHeader}</tr>
          </thead>
          <tbody>
            ${tableRows}
          </tbody>
        </table>
        ${this.renderPagination(type, state)}
      </div>`;

    this.updateBulkBar();
    this.attachTabActions(type, canStatus, canAdmins, canEdit, canSubAgencies, canCustomers);
  },

  renderActionMenu(id, account, canStatus, canAdmins, canEdit, canSubAgencies, canCustomers, type) {
    return `
      <div class="relative inline-block text-left">
        <button data-mc-actions="${this.esc(id)}" class="rounded border border-outline-variant px-2 py-1 text-body-sm">Actions</button>
        <div data-mc-menu="${this.esc(id)}" class="hidden absolute right-0 mt-2 w-48 rounded-lg border border-outline-variant/40 bg-surface-container shadow-lg z-50">
<button data-action="view" data-id="${this.esc(id)}" class="block w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high">View Details</button>
          ${canEdit ? `<button data-action="edit" data-id="${this.esc(id)}" class="block w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high">Edit</button>` : ''}
          ${canAdmins ? `<button data-action="add-admin" data-id="${this.esc(id)}" class="block w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high">Add Admin</button>` : ''}
          ${canAdmins ? `<button data-action="reset-password" data-id="${this.esc(id)}" class="block w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high">Reset Admin Password</button>` : ''}
          ${canStatus && account.status !== 'ACTIVE' && account.status !== 'TERMINATED' ? `<button data-action="activate" data-id="${this.esc(id)}" class="block w-full text-left px-3 py-2 text-body-sm text-success hover:bg-surface-container-high">Activate</button>` : ''}
          ${canStatus && account.status === 'ACTIVE' ? `<button data-action="suspend" data-id="${this.esc(id)}" class="block w-full text-left px-3 py-2 text-body-sm text-error hover:bg-surface-container-high">Suspend</button>` : ''}
          ${type === 'customer_tenant' && account.status === 'ARCHIVED'
            ? `<button data-action="unarchive" data-id="${this.esc(id)}" class="block w-full text-left px-3 py-2 text-body-sm text-success hover:bg-surface-container-high">Unarchive</button>`
            : canEdit
              ? `<button data-action="archive" data-id="${this.esc(id)}" class="block w-full text-left px-3 py-2 text-body-sm text-error hover:bg-surface-container-high">Archive</button>`
              : ''}
        </div>
      </div>`;
  },

  renderPagination(type, state) {
    const totalPages = Math.ceil(state.total / state.limit);
    const currentPage = Math.floor(state.offset / state.limit) + 1;
    if (totalPages <= 1) return '';

    const start = Math.max(1, currentPage - 1);
    const end = Math.min(totalPages, currentPage + 1);

    let pages = '';
    for (let p = start; p <= end; p++) {
      const isActive = p === currentPage;
      pages += `<button data-mc-page="${(p - 1) * state.limit}" class="px-3 py-1.5 rounded ${isActive ? 'bg-primary text-on-primary' : 'text-on-surface-variant hover:bg-surface-container-high'} text-body-sm">${p}</button>`;
    }

    const prevDisabled = currentPage === 1;
    const nextDisabled = currentPage >= totalPages;

    return `
      <div class="px-4 py-3 border-t border-outline-variant/30 flex items-center justify-between">
        <span class="text-[12px] text-on-surface-variant">Page ${currentPage} of ${totalPages}</span>
        <div class="flex items-center gap-1">
          <button data-mc-page="prev" class="px-3 py-1.5 rounded ${prevDisabled ? 'opacity-40 pointer-events-none' : 'text-body-sm hover:bg-surface-container-high'}" ${prevDisabled ? 'disabled' : ''}>
            <span class="material-symbols-outlined text-[14px]">chevron_left</span>
          </button>
          ${pages}
          <button data-mc-page="next" class="px-3 py-1.5 rounded ${nextDisabled ? 'opacity-40 pointer-events-none' : 'text-body-sm hover:bg-surface-container-high'}" ${nextDisabled ? 'disabled' : ''}>
            <span class="material-symbols-outlined text-[14px]">chevron_right</span>
          </button>
        </div>
      </div>`;
  },

  updateBulkBar() {
    const bar = document.getElementById('mc-bulk-bar');
    const countEl = document.getElementById('mc-bulk-count');
    if (!bar || !countEl) return;
    const state = this.getTab();
    const count = state.selectedIds.length;
    countEl.textContent = String(count);
    bar.classList.toggle('hidden', count === 0);
  },

  attachTabActions(type, canStatus, canAdmins, canEdit, canSubAgencies, canCustomers) {
    const host = document.getElementById('mc-tab-content');
    if (!host) return;
    const state = this.getTab();

    host.querySelectorAll('[data-mc-actions]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-mc-actions');
        const menu = host.querySelector(`[data-mc-menu="${id}"]`);
        if (!menu) return;
        const isOpen = !menu.classList.contains('hidden');
        host.querySelectorAll('[data-mc-menu]').forEach((m) => m.classList.add('hidden'));
        if (!isOpen) {
          const rect = btn.getBoundingClientRect();
          const menuH = 220;
          if (rect.bottom + menuH > window.innerHeight - 8) {
            menu.classList.remove('mt-2');
            menu.classList.add('bottom-full', 'mb-2');
          } else {
            menu.classList.add('mt-2');
            menu.classList.remove('bottom-full', 'mb-2');
          }
          menu.classList.remove('hidden');
        }
      });
    });
    host.querySelectorAll('[data-action]').forEach((item) => {
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        const action = item.getAttribute('data-action');
        const id = item.getAttribute('data-id');
        host.querySelectorAll('[data-mc-menu]').forEach((m) => m.classList.add('hidden'));
        if (action === 'view') {
          if (type === 'customer_tenant') this.openCustomerDetail(id);
          else this.openDetail(id, type);
        }
        else if (action === 'edit') this.openEditModal(id);
        else if (action === 'add-admin') this.openAdminModal(id);
        else if (action === 'reset-password') this.openResetPasswordModal(id);
        else if (action === 'activate') this.changeStatus(id, 'ACTIVE');
        else if (action === 'suspend') this.changeStatus(id, 'SUSPENDED');
        else if (action === 'archive') {
          if (type === 'customer_tenant') this.archiveCustomerTenant(id);
          else this.archiveAgency(id);
        }
        else if (action === 'unarchive') this.unarchiveCustomerTenant(id);
      });
    });
    host.querySelectorAll('[data-mc-select]').forEach((box) => {
      box.addEventListener('change', () => {
        const id = box.getAttribute('data-mc-select');
        if (!id) return;
        const state = this.getTab();
        if (box.checked) {
          if (!state.selectedIds.includes(id)) state.selectedIds.push(id);
        } else {
          state.selectedIds = state.selectedIds.filter((x) => x !== id);
        }
        this.updateBulkBar();
      });
    });
    document.getElementById(`mc-select-all-${type}`)?.addEventListener('change', (e) => {
      const state = this.getTab();
      state.selectedIds = e.target.checked ? state.accounts.map((a) => a.id) : [];
      this.renderTabContent();
    });
    document.getElementById(`mc-page-size-${type}`)?.addEventListener('change', (e) => {
      const state = this.getTab();
      state.limit = Number(e.target.value);
      state.offset = 0;
      this.loadAccounts();
    });
    document.addEventListener('click', () => {
      host.querySelectorAll('[data-mc-menu]').forEach((m) => m.classList.add('hidden'));
    });
  },

  async bulkStatus(status) {
    const state = this.getTab();
    const ids = state.selectedIds.slice();
    if (!ids.length) return;
    let reason;
    if (status === 'SUSPENDED') {
      reason = window.prompt('Reason for suspension (applies to all selected, required):');
      if (!reason || !reason.trim()) return;
    }
    let ok = 0;
    for (const id of ids) {
      try {
        await window.API.post(`/mother-company/agencies/${id}/status`, { status, reason: reason || 'Bulk action by Mother Company operator' });
        ok += 1;
      } catch (e) { /* keep going; report the count */ }
    }
    state.selectedIds = [];
    this.showToast(`${ok} of ${ids.length} accounts set to ${status}.`);
    await this.loadAccounts();
  },

  async bulkArchive() {
    const state = this.getTab();
    const ids = state.selectedIds.slice();
    if (!ids.length) return;
    if (!window.confirm(`WARNING: This will archive ${ids.length} selected accounts. Archived accounts are hidden from the dashboard but all history is retained. This action can be reversed via Unarchive. Continue?`)) return;
    try {
      const res = await window.API.patch('/mother-company/agencies/archive', { ids });
      const ok = (res && res.archived && res.archived.length) || 0;
      const skipped = (res && res.skipped && res.skipped.length) || 0;
      const failed = (res && res.errors && res.errors.length) || 0;
      state.selectedIds = [];
      this.showToast(`${ok} archived${skipped ? `, ${skipped} skipped` : ''}${failed ? `, ${failed} failed` : ''}.`);
      await this.loadAccounts();
    } catch (e) {
      const msg = this.describe(e);
      this.showError(msg);
    }
  },

  showToast(message) {
    const el = document.createElement('div');
    el.className = 'fixed bottom-4 right-4 z-50 rounded-lg border border-outline-variant/60 bg-surface-container px-4 py-2 text-body-sm shadow';
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
  },

  async archiveCustomerTenant(id) {
    if (!window.confirm('WARNING: This will archive the customer/tenant. Archived accounts are hidden from the dashboard but all history is retained. This can be reversed via Unarchive. Are you sure?')) return;
    try {
      await window.API.patch(`/mother-company/customer-tenants/${id}/archive`);
      const state = this.getTab();
      state.selectedIds = state.selectedIds.filter((x) => x !== id);
      this.showToast('Customer/tenant archived.');
      await this.loadAccounts();
    } catch (e) {
      const msg = this.describe(e);
      this.showError(msg);
    }
  },

  async unarchiveCustomerTenant(id) {
    if (!window.confirm('WARNING: This will restore the archived customer/tenant to the active list. Are you sure?')) return;
    try {
      await window.API.patch(`/mother-company/customer-tenants/${id}/unarchive`);
      const state = this.getTab();
      state.selectedIds = state.selectedIds.filter((x) => x !== id);
      this.showToast('Customer/tenant restored.');
      await this.loadAccounts();
    } catch (e) {
      const msg = this.describe(e);
      this.showError(msg);
    }
  },

  async archiveAgency(id) {
    if (!window.confirm('WARNING: This will archive the account. Archived accounts are hidden from the dashboard but all history is retained. This can be reversed via Unarchive. Are you sure?')) return;
    try {
      await window.API.patch(`/mother-company/agencies/${id}/archive`);
      const state = this.getTab();
      state.selectedIds = state.selectedIds.filter((x) => x !== id);
      this.showToast('Account archived.');
      await this.loadAccounts();
    } catch (e) {
      const msg = this.describe(e);
      this.showError(msg);
    }
  },

  // ── edit / reset-password modals (parity with agency-control page) ────────

  openEditModal(agencyId) {
    const state = this.getTab();
    const agency = state.accounts.find((a) => a.id === agencyId) || null;
    const host = document.getElementById('mc-modal');
    if (!host) return;
    host.innerHTML = `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-2xl rounded-xl bg-surface-container p-6 border border-outline-variant/40">
          <h2 class="font-display text-h3 text-on-surface">Edit account</h2>
          <div id="mc-edit-error" class="hidden mt-3 text-body-sm text-error"></div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
            ${this.field('mc-e-name', 'Account name', agency ? agency.name : '', true)}
            ${this.field('mc-e-legalname', 'Legal name', agency ? (agency.legalName || '') : '')}
            ${this.field('mc-e-cname', 'Contact name', agency ? (agency.contactName || '') : '')}
            ${this.field('mc-e-cemail', 'Contact email', agency ? (agency.contactEmail || '') : '')}
            ${this.field('mc-e-phone', 'Contact phone', agency ? (agency.contactPhone || '') : '')}
            ${this.field('mc-e-address', 'Address', agency ? (agency.address || '') : '')}
            ${this.field('mc-e-city', 'City', agency ? (agency.city || '') : '')}
            ${this.field('mc-e-state', 'State', agency ? (agency.state || '') : '')}
            ${this.field('mc-e-pincode', 'Pincode', agency ? (agency.pincode || '') : '')}
          </div>
          <div class="mt-3">
            ${this.textarea('mc-e-notes', 'Notes', agency ? (agency.notes || '') : '')}
          </div>
          <div class="flex justify-end gap-2 mt-6">
            <button id="mc-e-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
            <button id="mc-e-save" class="px-4 py-2 rounded-lg bg-primary text-on-primary text-body-sm font-medium">Save</button>
          </div>
        </div>
      </div>`;
    const close = () => { host.innerHTML = ''; };
    document.getElementById('mc-e-cancel').addEventListener('click', close);
    document.getElementById('mc-e-save').addEventListener('click', async () => {
      const errEl = document.getElementById('mc-edit-error');
      const val = (id) => (document.getElementById(id) || {}).value || '';
      const payload = {
        name: val('mc-e-name').trim(),
        legal_name: val('mc-e-legalname').trim(),
        contact_name: val('mc-e-cname').trim(),
        contact_email: val('mc-e-cemail').trim(),
        contact_phone: val('mc-e-phone').trim(),
        address: val('mc-e-address').trim(),
        city: val('mc-e-city').trim(),
        state: val('mc-e-state').trim(),
        pincode: val('mc-e-pincode').trim(),
        notes: val('mc-e-notes').trim(),
      };
      try {
        await window.API.patch(`/mother-company/agencies/${encodeURIComponent(agencyId)}`, payload);
        close();
        this.showToast('Account updated successfully.');
        await this.loadAccounts();
      } catch (e) {
        if (errEl) { errEl.textContent = this.describe(e); errEl.classList.remove('hidden'); }
      }
    });
  },

  async openResetPasswordModal(agencyId) {
    const host = document.getElementById('mc-modal');
    if (!host) return;
    host.innerHTML = `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-lg rounded-xl bg-surface-container p-6 border border-outline-variant/40">
          <h2 class="font-display text-h3 text-on-surface">Reset user password</h2>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-1">Choose an active account administrator and set a temporary password. They will be asked to change it at next login.</p>
          <div id="mc-reset-error" class="hidden mt-3 text-body-sm text-error"></div>
          <div class="grid grid-cols-1 gap-3 mt-4">
            <div><label for="mc-r-admin" class="block text-label-md text-on-surface-variant mb-1">User account</label><select id="mc-r-admin" class="w-full rounded-lg border border-outline-variant/50 bg-surface-container-low px-3 py-2 text-body-md"><option value="">Loading active users…</option></select></div>
            ${this.field('mc-r-pass', 'New temporary password', 'Min 10 characters', true)}
          </div>
          <div class="flex justify-end gap-2 mt-6">
            <button id="mc-r-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
            <button id="mc-r-save" class="px-4 py-2 rounded-lg bg-primary text-on-primary text-body-sm font-medium">Reset</button>
          </div>
        </div>
      </div>`;
    const close = () => { host.innerHTML = ''; };
    document.getElementById('mc-r-cancel').addEventListener('click', close);
    const errEl = document.getElementById('mc-reset-error');
    const adminSelect = document.getElementById('mc-r-admin');
    try {
      const adminsRes = await window.API.get(`/mother-company/agencies/${encodeURIComponent(agencyId)}/administrators`);
      const activeAdmins = ((adminsRes && adminsRes.administrators) || []).filter((admin) =>
        String(admin.status || '').toUpperCase() === 'ACTIVE'
        && String(admin.userStatus || 'ACTIVE').toUpperCase() === 'ACTIVE');
      adminSelect.innerHTML = activeAdmins.length
        ? `<option value="">Select a user</option>${activeAdmins.map((admin) => `<option value="${this.esc(admin.id)}">${this.esc(admin.fullName || admin.email || admin.username || 'Administrator')}${admin.email ? ` — ${this.esc(admin.email)}` : ''}</option>`).join('')}`
        : '<option value="">No active users available</option>';
    } catch (error) {
      adminSelect.innerHTML = '<option value="">Could not load users</option>';
      errEl.textContent = this.describe(error);
      errEl.classList.remove('hidden');
    }
    document.getElementById('mc-r-save').addEventListener('click', async () => {
      const password = (document.getElementById('mc-r-pass') || {}).value || '';
      const adminId = adminSelect.value;
      if (!adminId) {
        errEl.textContent = 'Select an active user account.';
        errEl.classList.remove('hidden');
        return;
      }
      try {
        await window.API.post(`/mother-company/agencies/${encodeURIComponent(agencyId)}/administrators/${encodeURIComponent(adminId)}/reset-password`, { password });
        close();
        this.showToast('User password reset. They must change it at next login.');
      } catch (e) {
        if (errEl) { errEl.textContent = this.describe(e); errEl.classList.remove('hidden'); }
      }
    });
  },

  renderAudit(entries) {
    const host = document.getElementById('mc-audit');
    if (!host) return;
    if (!entries.length) {
      host.innerHTML = `
        <div class="rounded-xl border border-outline-variant/40 bg-surface-container-low px-4 py-4">
          <h2 class="font-display text-h3 text-on-surface">Action history</h2>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-2">No privileged actions recorded yet.</p>
        </div>`;
      return;
    }
    host.innerHTML = `
      <div class="rounded-xl border border-outline-variant/40 bg-surface-container-low px-4 py-4">
        <h2 class="font-display text-h3 text-on-surface mb-3">Action history</h2>
        <ul class="space-y-2">
          ${entries.slice(0, 25).map((e) => `
            <li class="text-[12px] text-on-surface-variant border-b border-outline-variant/20 pb-2 last:border-0">
              <span class="font-medium text-on-surface">${this.esc(e.action)}</span>
              <span class="opacity-70">${this.esc(String(e.createdAt || '').slice(0, 19))}</span>
            </li>`).join('')}
        </ul>
      </div>`;
  },

  // ── modals ─────────────────────────────────────────────────────────────────

  openCreateModal() {
    const host = document.getElementById('mc-modal');
    if (!host) return;
    host.innerHTML = `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-lg rounded-xl bg-surface-container p-6 border border-outline-variant/40">
          <h2 class="font-display text-h3 text-on-surface">New distribution agency</h2>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-1">
            The agency gets its own company record and starts in PENDING status.
          </p>
          <div id="mc-form-error" class="hidden mt-3 text-body-sm text-error"></div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
            ${this.field('mc-f-code', 'Agency code', '', false, 'Auto-generated if left blank')}
            ${this.field('mc-f-name', 'Company name', '', true, 'Required')}
            ${this.field('mc-f-legalname', 'Legal name', '', false, 'Optional')}
            ${this.field('mc-f-cname', 'Contact name', '', false, 'Optional')}
            ${this.field('mc-f-cemail', 'Contact email', '', false, 'name@agency.com')}
            ${this.field('mc-f-phone', 'Contact phone', '', false, '+91 …')}
            ${this.field('mc-f-city', 'City', '', false, 'Optional')}
            ${this.field('mc-f-address', 'Address', '', false, 'Optional')}
            ${this.field('mc-f-state', 'State', '', false, 'Optional')}
            ${this.field('mc-f-pincode', 'Pincode', '', false, 'Optional')}
          </div>
          <div class="mt-3">
            ${this.textarea('mc-f-notes', 'Notes', 'Optional')}
          </div>
          <div class="flex justify-end gap-2 mt-6">
            <button id="mc-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
            <button id="mc-save" class="px-4 py-2 rounded-lg bg-primary text-on-primary text-body-sm font-medium">Create agency</button>
          </div>
        </div>
      </div>`;

    const close = () => { host.innerHTML = ''; };
    document.getElementById('mc-cancel').addEventListener('click', close);
    document.getElementById('mc-save').addEventListener('click', () => this.submitCreate(close));
  },

  field(id, label, value, required, placeholder = '') {
    return `
      <label class="block">
        <span class="font-body-sm text-body-sm text-on-surface-variant">${this.esc(label)}${required ? ' *' : ''}</span>
        <input id="${id}" type="text" value="${this.esc(value ?? '')}" placeholder="${this.esc(placeholder)}"
          class="mt-1 w-full bg-surface-container-low border border-outline-variant/50 rounded-lg px-3 py-2 text-body-sm focus:outline-none focus:ring-2 focus:ring-secondary/40" />
      </label>`;
  },

  textarea(id, label, value, required, placeholder = '') {
    return `
      <label class="block">
        <span class="font-body-sm text-body-sm text-on-surface-variant">${this.esc(label)}${required ? ' *' : ''}</span>
        <textarea id="${id}" placeholder="${this.esc(placeholder)}" rows="3"
          class="mt-1 w-full bg-surface-container-low border border-outline-variant/50 rounded-lg px-3 py-2 text-body-sm focus:outline-none focus:ring-2 focus:ring-secondary/40">${this.esc(value ?? '')}</textarea>
      </label>`;
  },

  async submitCreate(close) {
    const errEl = document.getElementById('mc-form-error');
    const val = (id) => (document.getElementById(id) || {}).value || '';
    const payload = {
      agency_code: val('mc-f-code').trim() || ('AGY-' + Date.now().toString(36).toUpperCase()),
      name: val('mc-f-name').trim(),
      legal_name: val('mc-f-legalname').trim(),
      contact_name: val('mc-f-cname').trim(),
      contact_email: val('mc-f-cemail').trim(),
      contact_phone: val('mc-f-phone').trim(),
      address: val('mc-f-address').trim(),
      city: val('mc-f-city').trim(),
      state: val('mc-f-state').trim(),
      pincode: val('mc-f-pincode').trim(),
      notes: val('mc-f-notes').trim(),
    };

    try {
      await window.API.post('/mother-company/agencies', payload);
      close();
      this.clearError();
      await this.loadDashboard();
    } catch (e) {
      const fields = (e && e.body && e.body.error && e.body.error.fields) || (e && e.fields) || null;
      const msg = fields
        ? Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join(' · ')
        : this.describe(e);
      if (errEl) {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
      }
    }
  },

  async openCreateSubAgencyModal(parentId) {
    const host = document.getElementById('mc-modal');
    if (!host) return;

    if (!parentId) {
      try {
        const res = await window.API.get('/mother-company/accounts?type=distribution_agency&limit=100');
        const distributionAgencies = (res && res.accounts || []).filter((a) => !a.parentAgencyId);
        host.innerHTML = `
          <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
            <div class="w-full max-w-lg rounded-xl bg-surface-container p-6 border border-outline-variant/40">
              <h2 class="font-display text-h3 text-on-surface">Create Sub-Agency</h2>
              <p class="font-body-sm text-body-sm text-on-surface-variant mt-1 mb-4">
                Select the parent Distribution Agency. The sub-agency will inherit its provider.
              </p>
              <div id="mc-sa-parent-error" class="hidden mt-3 text-body-sm text-error"></div>
              <div class="grid grid-cols-1 gap-2 mt-4 max-h-60 overflow-y-auto">
                ${distributionAgencies.length
                  ? distributionAgencies.map((a) => `
                    <button type="button" data-parent-id="${this.esc(a.id)}" class="w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high border border-outline-variant/30 rounded-lg">
                      ${this.esc(a.name)} <span class="text-[12px] opacity-60">(${this.esc(a.code)})</span>
                    </button>`).join('')
                  : '<p class="text-body-sm text-on-surface-variant">No eligible Distribution Agencies found.</p>'}
              </div>
              <div class="flex justify-end gap-2 mt-6">
                <button id="mc-sa-parent-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
              </div>
            </div>
          </div>`;
        document.getElementById('mc-sa-parent-cancel').addEventListener('click', () => { host.innerHTML = ''; });
        host.querySelectorAll('[data-parent-id]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            const pid = btn.getAttribute('data-parent-id');
            host.innerHTML = '';
            this.openCreateSubAgencyModal(pid);
          });
        });
      } catch (e) {
        host.innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div class="rounded-xl bg-surface-container p-6 border border-error/40">
            <h2 class="font-display text-h3 text-on-surface">Error</h2>
            <p class="text-body-sm text-error mt-2">${this.esc(e.message || 'Failed to load agencies')}</p>
            <button class="px-4 py-2 rounded-lg bg-primary text-on-primary" onclick="this.closest('.fixed').remove()">OK</button>
          </div></div>`;
      }
      return;
    }

    const selectedAgency = this.getTab().accounts.find((a) => a.id === parentId) || null;
    host.innerHTML = `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-lg rounded-xl bg-surface-container p-6 border border-outline-variant/40">
          <h2 class="font-display text-h3 text-on-surface">New sub-agency</h2>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-1">
            Creates a sub-agency under <span class="font-medium">${this.esc(selectedAgency ? selectedAgency.name : 'selected agency')}</span>. Inherits the parent's provider.
          </p>
          <div id="mc-sa-error" class="hidden mt-3 text-body-sm text-error"></div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
            ${this.field('mc-sa-name', 'Company name', '', true, 'Required')}
            ${this.field('mc-sa-legalname', 'Legal name', '', false, 'Optional')}
            ${this.field('mc-sa-address', 'Address', '', false, 'Optional')}
            ${this.field('mc-sa-cname', 'Contact name', '', false, 'Optional')}
            ${this.field('mc-sa-cemail', 'Contact email', '', false, 'name@agency.com')}
            ${this.field('mc-sa-phone', 'Contact phone', '', false, '+91 …')}
            ${this.field('mc-sa-city', 'City', '', false, 'Optional')}
            ${this.field('mc-sa-state', 'State', '', false, 'Optional')}
            ${this.field('mc-sa-pincode', 'Pincode', '', false, 'Optional')}
          </div>
          <div class="mt-3">
            ${this.textarea('mc-sa-notes', 'Notes', 'Optional')}
          </div>
          <div class="flex justify-end gap-2 mt-6">
            <button id="mc-sa-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
            <button id="mc-sa-save" class="px-4 py-2 rounded-lg bg-primary text-on-primary text-body-sm font-medium">Create sub-agency</button>
          </div>
        </div>
      </div>`;

    const close = () => { host.innerHTML = ''; };
    document.getElementById('mc-sa-cancel').addEventListener('click', close);
    document.getElementById('mc-sa-save').addEventListener('click', async () => {
      const errEl = document.getElementById('mc-sa-error');
      const val = (id) => (document.getElementById(id) || {}).value || '';
      const payload = {
        name: val('mc-sa-name').trim(),
        legal_name: val('mc-sa-legalname').trim(),
        address: val('mc-sa-address').trim(),
        contact_name: val('mc-sa-cname').trim(),
        contact_email: val('mc-sa-cemail').trim(),
        contact_phone: val('mc-sa-phone').trim(),
        city: val('mc-sa-city').trim(),
        state: val('mc-sa-state').trim(),
        pincode: val('mc-sa-pincode').trim(),
        notes: val('mc-sa-notes').trim(),
      };
      try {
        await window.API.post(`/mother-company/agencies/${encodeURIComponent(parentId)}/sub-agencies`, payload);
        close();
        this.clearError();
        await this.loadDashboard();
      } catch (e) {
        const fields = (e && e.body && e.body.error && e.body.error.fields) || (e && e.fields) || null;
        const msg = fields
          ? Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join(' · ')
          : this.describe(e);
        if (errEl) {
          errEl.textContent = msg;
          errEl.classList.remove('hidden');
        }
      }
    });
  },

  async openCreateCustomerModal(agencyId) {
    const host = document.getElementById('mc-modal');
    if (!host) return;

    if (!agencyId) {
      host.innerHTML = `
        <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div class="w-full max-w-lg rounded-xl bg-surface-container p-6 border border-outline-variant/40">
            <h2 class="font-display text-h3 text-on-surface">Create Customer / Tenant</h2>
            <p class="font-body-sm text-body-sm text-on-surface-variant mt-1 mb-4">
              Select the parent type for this customer/tenant.
            </p>
            <div id="mc-ct-type-error" class="hidden mt-3 text-body-sm text-error"></div>
            <div class="grid grid-cols-1 gap-3 mt-4">
              <button type="button" data-parent-type="mother_company" class="w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high border border-outline-variant/30 rounded-lg">
                <span class="font-medium">Mother Company</span>
                <span class="text-[12px] opacity-60 block">Customer directly under the Mother Company provider</span>
              </button>
              <button type="button" data-parent-type="distribution_agency" class="w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high border border-outline-variant/30 rounded-lg">
                <span class="font-medium">Distribution Agency</span>
                <span class="text-[12px] opacity-60 block">Customer under a specific Distribution Agency</span>
              </button>
              <button type="button" data-parent-type="sub_agency" class="w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high border border-outline-variant/30 rounded-lg">
                <span class="font-medium">Sub-Agency</span>
                <span class="text-[12px] opacity-60 block">Customer under a Sub-Agency (linked to its owning Distribution Agency)</span>
              </button>
            </div>
            <div class="flex justify-end gap-2 mt-6">
              <button id="mc-ct-type-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
            </div>
          </div>
        </div>`;
      document.getElementById('mc-ct-type-cancel').addEventListener('click', () => { host.innerHTML = ''; });
      host.querySelectorAll('[data-parent-type]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          const type = btn.getAttribute('data-parent-type');
          host.innerHTML = '';
          if (type === 'mother_company') {
            this.openCreateCustomerForm(null, 'mother_company');
          } else if (type === 'distribution_agency') {
            await this.openCustomerParentAgencySelector('distribution_agency');
          } else if (type === 'sub_agency') {
            await this.openCustomerParentAgencySelector('sub_agency');
          }
        });
      });
      return;
    }

    const selectedAgency = this.getTab().accounts.find((a) => a.id === agencyId) || null;
    const isSubAgency = !!(selectedAgency && selectedAgency.type === 'sub_agency');
    const parentType = isSubAgency ? 'sub_agency' : 'distribution_agency';
    this.openCreateCustomerForm(agencyId, parentType, selectedAgency ? selectedAgency.name : null);
  },

  async openCreateCustomerForm(agencyId, parentType, parentName) {
    const host = document.getElementById('mc-modal');
    if (!host) return;
    host.innerHTML = `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-lg rounded-xl bg-surface-container p-6 border border-outline-variant/40">
          <h2 class="font-display text-h3 text-on-surface">New customer / tenant</h2>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-1">
            ${parentType === 'mother_company'
              ? 'Creates a customer/tenant directly under the Mother Company provider. No Distribution Agency relationship is created.'
              : `Assigns a customer company to <span class="font-medium">${this.esc(parentName || 'selected agency')}</span>.${parentType === 'sub_agency' ? ' The customer will also be linked to the sub-agency\u2019s owning Distribution Agency.' : ''}`}
          </p>
          <div id="mc-ct-error" class="hidden mt-3 text-body-sm text-error"></div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
            ${this.field('mc-ct-name', 'Customer name', '', true, 'Required')}
            ${this.field('mc-ct-legalname', 'Legal name', '', false, 'Optional')}
            ${this.field('mc-ct-address', 'Address', '', false, 'Optional')}
            ${this.field('mc-ct-city', 'City', '', false, 'Optional')}
            ${this.field('mc-ct-state', 'State', '', false, 'Optional')}
            ${this.field('mc-ct-pincode', 'Pincode', '', false, 'Optional')}
          </div>
          <div class="flex justify-end gap-2 mt-6">
            <button id="mc-ct-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
            <button id="mc-ct-save" class="px-4 py-2 rounded-lg bg-primary text-on-primary text-body-sm font-medium">Create customer</button>
          </div>
        </div>
      </div>`;

    const close = () => { host.innerHTML = ''; };
    document.getElementById('mc-ct-cancel').addEventListener('click', close);
    document.getElementById('mc-ct-save').addEventListener('click', async () => {
      const errEl = document.getElementById('mc-ct-error');
      const val = (id) => (document.getElementById(id) || {}).value || '';
      const payload = {
        name: val('mc-ct-name').trim(),
        legal_name: val('mc-ct-legalname').trim(),
        address: val('mc-ct-address').trim(),
        city: val('mc-ct-city').trim(),
        state: val('mc-ct-state').trim(),
        country: 'India',
        pincode: val('mc-ct-pincode').trim(),
        parent_type: parentType,
      };
      try {
        if (parentType === 'mother_company') {
          await window.API.post('/mother-company/customer-tenants', payload);
        } else {
          await window.API.post(`/mother-company/agencies/${encodeURIComponent(agencyId)}/customer-tenants`, { ...payload, parent_type: parentType });
        }
        close();
        this.clearError();
        await this.loadDashboard();
      } catch (e) {
        const fields = (e && e.body && e.body.error && e.body.error.fields) || (e && e.fields) || null;
        const msg = fields
          ? Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join(' · ')
          : this.describe(e);
        if (errEl) {
          errEl.textContent = msg;
          errEl.classList.remove('hidden');
        }
      }
    });
  },

  async openCustomerParentAgencySelector(parentType) {
    const host = document.getElementById('mc-modal');
    if (!host) return;
    try {
      const typeFilter = parentType === 'distribution_agency' ? 'distribution_agency' : 'sub_agency';
      const res = await window.API.get(`/mother-company/accounts?type=${typeFilter}&limit=100`);
      const agencies = res && res.accounts || [];
      let options;
      if (parentType === 'distribution_agency') {
        options = agencies.filter((a) => !a.parentAgencyId);
      } else {
        options = agencies.filter((a) => a.parentAgencyId);
      }
      host.innerHTML = `
        <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div class="w-full max-w-lg rounded-xl bg-surface-container p-6 border border-outline-variant/40">
            <h2 class="font-display text-h3 text-on-surface">Select ${parentType === 'distribution_agency' ? 'Distribution Agency' : 'Sub-Agency'}</h2>
            <p class="font-body-sm text-body-sm text-on-surface-variant mt-1 mb-4">
              Select the parent ${parentType} for this customer/tenant.
            </p>
            <div id="mc-ct-parent-error" class="hidden mt-3 text-body-sm text-error"></div>
            <div class="grid grid-cols-1 gap-2 mt-4 max-h-60 overflow-y-auto">
              ${options.length
                ? options.map((a) => {
                    const parentInfo = parentType === 'sub_agency'
                      ? ` <span class="text-[12px] opacity-60 block">Owning DA: ${this.esc(a.parentAgencyName || '—')}</span>`
                      : '';
                    return `
                      <button type="button" data-parent-id="${this.esc(a.id)}" class="w-full text-left px-3 py-2 text-body-sm hover:bg-surface-container-high border border-outline-variant/30 rounded-lg">
                        ${this.esc(a.name)} <span class="text-[12px] opacity-60">(${this.esc(a.code)})</span>${parentInfo}
                      </button>`;
                  }).join('')
                : `<p class="text-body-sm text-on-surface-variant">No eligible ${parentType.replace(/_/g, ' ')}s found.</p>`}
            </div>
            <div class="flex justify-end gap-2 mt-6">
              <button id="mc-ct-parent-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
            </div>
          </div>
        </div>`;
      document.getElementById('mc-ct-parent-cancel').addEventListener('click', () => { host.innerHTML = ''; });
      host.querySelectorAll('[data-parent-id]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          const pid = btn.getAttribute('data-parent-id');
          host.innerHTML = '';
          this.openCreateCustomerForm(pid, parentType);
        });
      });
    } catch (e) {
      host.innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div class="rounded-xl bg-surface-container p-6 border border-error/40">
          <h2 class="font-display text-h3 text-on-surface">Error</h2>
          <p class="text-body-sm text-error mt-2">${this.esc(e.message || 'Failed to load agencies')}</p>
          <button class="px-4 py-2 rounded-lg bg-primary text-on-primary" onclick="this.closest('.fixed').remove()">OK</button>
        </div></div>`;
    }
  },

  async changeStatus(id, status) {
    let reason;
    if (status === 'SUSPENDED') {
      reason = window.prompt('Reason for suspension (required):');
      if (!reason || !reason.trim()) return;
    }
    try {
      await window.API.post(`/mother-company/agencies/${id}/status`, { status, reason });
      this.clearError();
      await this.loadAccounts();
    } catch (e) {
      this.showError(this.describe(e));
    }
  },

  async openDetail(id, type = 'agency') {
    const host = document.getElementById('mc-modal');
    if (!host) return;
    if (type === 'customer_tenant') {
      this.showError('Customer/Tenant details are shown in the table row. Use the Actions menu for agency-specific operations only.');
      return;
    }
    try {
      const d = await window.API.get(`/mother-company/agencies/${id}`);
      const a = d.agency;
      host.innerHTML = `
        <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div class="w-full max-w-2xl rounded-xl bg-surface-container p-6 border border-outline-variant/40 max-h-[85vh] overflow-y-auto">
            <div class="flex items-start justify-between">
              <div>
                <h2 class="font-display text-h3 text-on-surface">${this.esc(a.name)}</h2>
                <p class="font-mono text-body-sm text-on-surface-variant mt-1">${this.esc(a.agencyCode || a.code)} ${this.badge(a.status)}</p>
              </div>
              <button id="mc-d-close" class="material-symbols-outlined text-on-surface-variant hover:text-on-surface">close</button>
            </div>

            <dl class="grid grid-cols-2 gap-3 mt-5 text-body-sm">
              ${this.row('Company ID', a.companyId || a.company_id)}
              ${this.row('Parent Agency', d.parentAgency ? `${this.esc(d.parentAgency.name || d.parentAgency.agencyCode || d.parentAgency.id)} (${this.esc(d.parentAgency.agencyCode || '')})` : (a.parentAgencyId || a.parent_agency_id ? `Sub-agency (Parent ID: ${this.esc(a.parentAgencyId || a.parent_agency_id)})` : 'Root (Distribution Agency)'))}
              ${this.row('Contact', a.contactName)}${this.row('Email', a.contactEmail)}
              ${this.row('Phone', a.contactPhone)}${this.row('City', a.city)}
              ${this.row('Created', String(a.createdAt || a.created_at || '').slice(0, 19))}${this.row('Activated', String(a.activatedAt || a.activated_at || '').slice(0, 19))}
            </dl>

            <h3 class="font-display text-h3 text-on-surface mt-6">Administrators</h3>
            ${(d.administrators || []).length
              ? `<ul class="mt-2 space-y-1 text-body-sm text-on-surface-variant">
                   ${d.administrators.map((x) => `<li>${this.esc(x.fullName || '')} — ${this.esc(x.email || '')} ${x.roleCode ? `<span class="opacity-70">(${this.esc(x.roleCode)})</span>` : ''} ${x.email ? '✓ Auth-linked' : '⚠ No auth account'} ${this.badge(x.status)}</li>`).join('')}
                 </ul>`
              : '<p class="mt-2 text-body-sm text-on-surface-variant">No administrators assigned yet.</p>'}

            <h3 class="font-display text-h3 text-on-surface mt-6">Status history</h3>
            <ul class="mt-2 space-y-1 text-body-sm text-on-surface-variant">
              ${(d.statusHistory || []).map((h) => `
                <li>${this.esc(h.fromStatus || 'CREATED')} → ${this.esc(h.toStatus)} <span class="opacity-70">${this.esc(String(h.changedAt || '').slice(0, 19))}</span></li>`).join('')
                || '<li class="opacity-70">No transitions recorded.</li>'}
            </ul>

            <div class="flex justify-end mt-6">
              <button id="mc-d-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Close</button>
            </div>
          </div>
        </div>`;
      const close = () => { host.innerHTML = ''; };
      document.getElementById('mc-d-close').addEventListener('click', close);
      document.getElementById('mc-d-cancel').addEventListener('click', close);
    } catch (e) {
      this.showError(this.describe(e));
    }
  },

  async openCustomerDetail(id) {
    const host = document.getElementById('mc-modal');
    if (!host) return;
    try {
      const d = await window.API.get(`/mother-company/customer-tenants/${id}`);
      const c = d.customer;
      host.innerHTML = `
        <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div class="w-full max-w-2xl rounded-xl bg-surface-container p-6 border border-outline-variant/40 max-h-[85vh] overflow-y-auto">
            <div class="flex items-start justify-between">
              <div>
                <h2 class="font-display text-h3 text-on-surface">${this.esc(c.name)}</h2>
                <p class="font-mono text-body-sm text-on-surface-variant mt-1">${this.esc(c.code)} ${this.badge(c.status)}</p>
              </div>
              <button id="mc-d-close" class="material-symbols-outlined text-on-surface-variant hover:text-on-surface">close</button>
            </div>

            <dl class="grid grid-cols-2 gap-3 mt-5 text-body-sm">
              ${this.row('Type', c.parentType === 'mother_company' ? 'Customer/Tenant (Mother Company)' : 'Customer/Tenant (Agency)')}
              ${this.row('Parent', c.parentAgencyName || 'Mother Company')}
              ${c.parentAgencyCode ? this.row('Parent Code', c.parentAgencyCode) : ''}
              ${this.row('Status', c.status)}
              ${this.row('Created', String(c.createdAt || '').slice(0, 19))}
              ${this.row('Updated', String(c.updatedAt || '').slice(0, 19))}
            </dl>

            <div class="flex justify-end mt-6">
              <button id="mc-d-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Close</button>
            </div>
          </div>
        </div>`;
      const close = () => { host.innerHTML = ''; };
      document.getElementById('mc-d-close').addEventListener('click', close);
      document.getElementById('mc-d-cancel').addEventListener('click', close);
    } catch (e) {
      this.showError(this.describe(e));
    }
  },

  row(label, value) {
    return `
      <div>
        <dt class="text-on-surface-variant">${this.esc(label)}</dt>
        <dd class="text-on-surface">${value ? this.esc(String(value)) : '<span class="opacity-50">—</span>'}</dd>
      </div>`;
  },

  openAdminModal(agencyId) {
    const host = document.getElementById('mc-modal');
    if (!host) return;
    host.innerHTML = `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-lg rounded-xl bg-surface-container p-6 border border-outline-variant/40">
          <h2 class="font-display text-h3 text-on-surface">Assign account administrator</h2>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-1">
            Creates a login in the account's own company. The password is never displayed after saving.
          </p>
          <div id="mc-admin-error" class="hidden mt-3 text-body-sm text-error"></div>
          <div class="grid grid-cols-1 gap-3 mt-4">
            ${this.field('mc-a-name', 'Full name', '', true, 'Required')}
            ${this.field('mc-a-email', 'Email', '', true, 'admin@agency.com')}
            ${this.field('mc-a-pass', 'Temporary password', '', true, 'Min 10 characters')}
          </div>
          <div class="flex justify-end gap-2 mt-6">
            <button id="mc-a-cancel" class="px-4 py-2 rounded-lg text-body-sm text-on-surface-variant hover:bg-surface-container">Cancel</button>
            <button id="mc-a-save" class="px-4 py-2 rounded-lg bg-primary text-on-primary text-body-sm font-medium">Assign</button>
          </div>
        </div>
      </div>`;

    const close = () => { host.innerHTML = ''; };
    document.getElementById('mc-a-cancel').addEventListener('click', close);
    document.getElementById('mc-a-save').addEventListener('click', async () => {
      const errEl = document.getElementById('mc-admin-error');
      const val = (id) => (document.getElementById(id) || {}).value || '';
      try {
        await window.API.post(`/mother-company/agencies/${agencyId}/administrators`, {
          full_name: val('mc-a-name').trim(),
          email: val('mc-a-email').trim(),
          password: val('mc-a-pass'),
        });
        close();
        await this.loadAccounts();
      } catch (e) {
        const raw = (e && e.body && e.body.error && e.body.error.message) || (e && e.message) || '';
        let friendly;
        if (e && e.status === 409) {
          friendly = 'This email is already registered to another agency. Please use a different email or contact support.';
        } else if (/already an administrator/i.test(raw)) {
          friendly = 'This user is already an administrator for this agency.';
        } else if (/already exists/i.test(raw) && /email/i.test(raw)) {
          friendly = 'This email is already registered to another agency. Please use a different email or contact support.';
        } else {
          friendly = this.describe(e);
        }
        if (errEl) {
          errEl.textContent = friendly;
          errEl.classList.remove('hidden');
        }
      }
    });
  },

  esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },
};
