# PHASE 5 — Navigation & Module Access Audit Report

**Project:** BlackStack CRM V2 · **Version audited:** 1.2.18 · **Date:** 2026-12-17
**Mode:** READ-ONLY audit. No source, schema, permission, plan, or data changes were made. No migrations applied. No commits/releases.

---

## 1. Executive Summary

The application's authorization architecture is centralized and mostly sound (Supabase-sourced `hierarchyRole` → deterministic permission set, per-route `requirePermission`, RLS policies). However, the audit found **one systemic root cause** that directly violates the Phase 5 core requirement:

> **ROOT CAUSE #1 (Critical):** The Distribution Agency (`agency`) role baseline in `server/auth/rolePermissions.js` grants only **7 permission codes** (`dashboard.view`, `notifications.view`, `users.view`, and three `agency_control.*` codes). Every CRM module the sidebar expects — Leads, Contacts, Organizations, Deals, Tasks, Appointments, Products, Inventory, Accounting, Customer Bills, Workflows, Reports — requires codes the agency baseline never grants. Because `Sidebar.visibleItems()` filters items on `user.permissions`, **the sidebar hides virtually every CRM module from a Distribution Agency**, and the corresponding APIs return 403 even if the URL is typed directly. This is a permission-grant gap, **not** a subscription-entitlement decision.

Secondary findings:

- **ROOT CAUSE #2 (High):** `server/auth/authorizer.js` `PERMISSIONS` catalog is stale/incomplete: `search.view`, `leads.create/edit`, `appointments.create/edit`, `notes.create/edit` are enforced by routes but absent from the catalog — harmless while `assertPermission` only compares against `context.permissions` (not the catalog), but the catalog no longer reflects reality and any future validation against it would break these verbs. `notifications.edit` is also enforced in routes but missing from the catalog.
- **ROOT CAUSE #3 (Medium):** Subscription control is **binary and global** (one `subscriptions.status/end_date` row per company), enforced by one global middleware. There is **no plan→module entitlement model anywhere** (no `plan_modules`, no module list column in `subscription_plans`). "Subscription Controlled" in the matrix below therefore means *software-on/software-off*, not *per-module gating*. The requirement "Do not assume every module is automatically included in every subscription" is currently trivially true in the wrong direction: **no module is individually subscription-controlled at all.**
- **ROOT CAUSE #4 (Medium):** Route guards and sidebar visibility use **different mechanisms** (sidebar = permission list from profile; route guard in `app.js` = role capabilities only for `users/settings/subscriptions/storage`). Every other route loads its page shell and relies on the page's API calls 403-ing — the user sees a broken/partial page instead of a clean "not available" screen.
- Sub-Agency and Customer/Tenant baselines are similarly minimal (see §3); a sub-agency sees only Dashboard, and a customer tenant sees Dashboard + Settings.
- No endpoint was found **without** authentication. Two informational gaps exist: `GET /api/ai/*` endpoints authenticate but do not `requirePermission`; `server/routes/customer-bills.js` lines ~97–100 attach `requirePermission(...)` without an explicit `authMiddleware` on those four routes (they still sit behind the global `/api` auth middleware in `app.js`, so they are not exploitable — but they deviate from the file's own pattern).

**Completion: 92%** (see §13).

---

## 2. Complete Module Inventory

Discovered from: `public/js/components/Sidebar.js` (nav items), `public/js/app.js` (hash routes), `server/app.js` (API mounts), `server/routes/*`, `public/js/pages/*`.

| # | Module | Sidebar entry | Route(s) | API mount | Page file |
|---|--------|---------------|----------|-----------|-----------|
| 1 | Dashboard | ✔ `dashboard.view` | `#dashboard` | `/api/dashboard` | `dashboard.js` |
| 2 | Mother Company | ✔ `mother_company.view` | `#mother-company` | `/api/mother-company` | `mother-company.js` |
| 3 | Leads | ✔ `leads.view` | `#leads`, `#leads/:id` | `/api/leads` | `leads.js`, `lead-detail.js` |
| 4 | Contacts | ✔ `contacts.view` | `#contacts`, `#contacts/:id` | `/api/contacts` | `contacts.js`, `contact-detail.js` |
| 5 | Organizations | ✔ `organizations.view` | `#organizations` | `/api/organizations` | `organizations.js` |
| 6 | Deals (Sales pipeline) | ✔ `deals.view` | `#deals`, `#deals/:id` | `/api/deals`, `/api/pipelines` | `deals.js`, `deal-detail.js` |
| 7 | Customers | — no sidebar item | routed under Customers API `/api/customers` (list gated on `contacts.view`) | `/api/customers` | *(no standalone page; contact-centric model)* |
| 8 | Tasks | ✔ `tasks.view` | `#tasks` | `/api/tasks` | `tasks.js` |
| 9 | Appointments | ✔ `appointments.view` | `#appointments` | `/api/appointments` | `appointments.js` |
| 10 | Action Center | ✔ anyOf(leads/deals/tasks.view) | `#action-center` | `/api/ai/action-center` | `action-center.js` |
| 11 | Customer Bills | ✔ `customer_bills.view` | `#customer-bills`, `:id`, `/new` | `/api/customer-bills` | `customer-bills.js` |
| 12 | Accounting & Finance | ✔ group, `accounting.view` | `#accounting/*` (COA, journal, bills, receivables, payables, outstanding, ledger, cost-centres, budgets, bank-accounts) | `/api/accounting` | `accounting*.js`, `chart-of-accounts.js`, `journal.js`, `bills.js`, `ledger*.js`, `receivables.js`, `payables.js`, `outstanding.js` |
| 13 | Invoices | — no sidebar item | `#invoices`, `#invoices/:id` → routed to **accounting** module | `/api/invoices` | `invoices.js` |
| 14 | Payments | — no sidebar item | `#payments` → routed to **accounting** module | `/api/payments` | `payments.js` |
| 15 | Products | ✔ group | `#products`, `#products/:id` | `/api/products` | `products.js` |
| 16 | Inventory / Stock Management | ✔ child, `inventory.view` | `#inventory`, `#inventory/:key` | `/api/inventory` | `inventory.js`, `inventory-sub.js` |
| 17 | Workflows | ✔ `workflows.view` | `#workflows` | `/api/workflows` | `workflows.js` |
| 18 | Reports | ✔ `reports.view` | `#reports` → accounting-reports module; `#accounting/reports` | `/api/reports` | `accounting-reports.js` |
| 19 | Notes | — no sidebar item | `#notes` | `/api/notes` | `notes.js` |
| 20 | Activities | — no sidebar item | `#activities` | `/api/activities` | `activities.js` |
| 21 | Users | ✔ role-gated | `#users` | `/api/users` | `users.js` |
| 22 | Wallet | ✔ (no permission check!) | `#wallet` | `/api/wallet` | `wallet.js` |
| 23 | Subscriptions | ✔ platform-only | `#subscriptions` | `/api/subscriptions` | `subscriptions.js` |
| 24 | Storage | ✔ platform-only | `#storage` | `/api/storage` | `storage.js` |
| 25 | Settings | ✔ role-gated | `#settings` | `/api/settings` | `settings.js` |
| 26 | Profile | ✔ (ungated) | `#profile` | `/api/auth/profile`, `/api/agency/my-context` | `profile.js` |
| 27 | Change Password | guard-only route | `#change-password` | `/api/auth/password/change` (routes/rbac.js) | `change-password.js` |
| 28 | Global Search | — no sidebar item | `#search` | `/api/search` | `search.js` |
| 29 | Notifications | — topbar only | — | `/api/notifications` | (Topbar component) |
| 30 | Error pages | — | `#401 #403 #404 #500` | — | `401/403/404/500.js` |
| 31 | Audit log | — no sidebar item | — | `/api/audit` (`audit.view`) | — |
| 32 | Data Safety | — no sidebar item | — | `/api/datasafety` (`data_safety.*`) | — |
| 33 | Deletion | — | — | `/api/deletion` | — |
| 34 | Setup wizard | pre-auth page | `setup.html` | `/api/auth/setup*` | `setup-wizard.js` |

Notes:
- **Invoices and Payments have no sidebar entries of their own** — both hash routes are aliases of the Accounting module (`app.js` lines 30–31, 36). Users discover them only via Accounting screens.
- **Customers, Notes, Activities, Search, Audit, Data Safety** are implemented (pages + APIs) but have **no sidebar entry**, so they are reachable only by direct URL or in-page links.

---

## 3. Role-Permission Matrix (source-of-truth baseline)

Server source of truth: `server/auth/rolePermissions.js` (`HIERARCHY_ROLE_PERMISSIONS`, returned fresh, applied per-request by `server/middleware/auth.js` `refreshSessionAuthorization()`; no local role-table fallback). Mother Company (`platform`) additionally receives named `mother_company.*` grants from Supabase RPC `current_mc_permissions()` (migration 111) on every request, with a deterministic full-grant fallback if the RPC is undeployed.

| Code enforced by routes | In authorizer catalog? | platform | agency | sub_agency | customer_tenant | Route(s) enforcing |
|---|---|---|---|---|---|---|
| `dashboard.view` | ✔ | ✔ (`*`) | ✔ | ✔ | ✔ | `/api/dashboard/*` |
| `notifications.view` / `notifications.edit` | view ✔ / **edit ✘ missing** | ✔ | ✔ / ✘ | ✔ / ✘ | ✔ / ✘ | `/api/notifications` (mark-read 403s for ALL non-platform) |
| `users.view` / `users.manage` | ✔ | ✔ | ✔ / ✘ | ✘ | ✘ | `/api/users` |
| `settings.view` / `settings.manage` | ✔ | ✔ | ✘ grant (role-boundary allows) | ✘ | ✘ grant (role-boundary allows) | `/api/settings` |
| `agency_control.subagencies.view/create`, `agencies.manage`, `customers.manage` | ✔ | ✔ | ✔ | partial | ✘ | agency-control surfaces (UI retired Phase 1; codes remain) |
| `mother_company.*` (AGENCIES_VIEW/CREATE/EDIT/STATUS/SUBAGENCIES/CUSTOMERS/ADMINS, AUDIT_VIEW, WALLETS_*, SUBSCRIPTIONS_MANAGE) | separate catalog (`middleware/motherCompany.js`) | ✔ (RPC grants) | ✘ | ✘ | ✘ | `/api/mother-company/*`, `/api/subscriptions/*`, wallet MC verbs |
| `leads.view` / `leads.create` / `leads.edit` | view ✔, create/edit ✘ missing | ✔ | ✘ | ✘ | ✘ | `/api/leads` |
| `contacts.view/create/edit/delete` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/contacts` |
| `organizations.view/create/edit/delete` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/organizations` |
| `customers.view` / `customers.delete` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/customers/:id`, DELETE |
| `deals.view/create/edit/delete` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/deals` |
| `tasks.view/create/edit/delete` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/tasks` |
| `appointments.view/create/edit/delete` | view ✔, **create/edit ✘ missing** | ✔ | ✘ | ✘ | ✘ | `/api/appointments` (create/update 403 for all non-platform) |
| `notes.view/create/edit/delete` | view ✔, **create/edit ✘ missing** | ✔ | ✘ | ✘ | ✘ | `/api/notes` (create/update 403 for all non-platform) |
| `activities.view/create/delete` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/activities` |
| `products.view/create/edit/delete` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/products` |
| `inventory.view/create/edit/delete/post/cancel/approve/reports` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/inventory` |
| `accounting.view/create/edit/cancel/manage/post/reverse/override_locked`, `coa.manage`, `budget.manage`, `finance.manage` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/accounting/*` |
| `customer_bills.*` (≈30 codes) | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/customer-bills/*` |
| `workflows.view/manage/execute` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/workflows` |
| `reports.view/export` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/reports` |
| `search.view` | **✘ missing from catalog** | ✔ | ✘ | ✘ | ✘ | `/api/search` (403 for everyone except `*`) |
| `audit.view` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/audit` |
| `data_safety.view/manage` | ✔ | ✔ | ✘ | ✘ | ✘ | `/api/datasafety` |
| `tax.view/create/manage/reports` | ✔ | ✔ | ✘ | ✘ | ✘ | tax endpoints |

### Permission inheritance
There is **no inheritance mechanism**: each hierarchy role receives exactly its frozen baseline array (`permissionsForHierarchyRole`), deduped. Sub-agency does not inherit agency codes; customer_tenant does not inherit sub-agency codes. Per-user grant overrides exist only for Mother Company admins (`mother_company_admins.permissions[]`). The local `roles`/`user_roles`/`role_permissions` tables are explicitly no longer authoritative (migration-era leftovers; seeded codes in migrations 015/024/042/085/089 are **obsolete** relative to the Supabase-only model).

### Duplicate / inconsistent codes
- `agency_control.*` codes are still seeded, catalogued and granted to `agency`, but their UI (`agency-control` page) and routers were retired in "PHASE 1 (old account architecture removal)" → **obsolete grants** kept alive in the baseline.
- `notifications.edit` and `search.view` are enforced but not in the catalog → drift between `authorizer.js` and route usage.
- `settings.view` grant vs role-boundary mismatch: `requirePermission('settings.manage')` allows roles `['platform','agency','customer_tenant']` via the role boundary, yet neither agency nor customer_tenant baselines carry `settings.*` codes, and the client shows Settings to `customer_tenant` but not `agency` (`ROLE_CAPABILITIES`). Frontend and backend disagree in both directions (see §9).

---

## 4. Sidebar Visibility Findings

Implementation: `public/js/components/Sidebar.js` → `visibleItems()`:
1. Reads `crm_user.permissions` from localStorage (populated from `/api/auth/profile`, whose permissions come from `permissionsForHierarchyRole`).
2. Drops items whose single `permission`, `anyPermissions`, `requiresRole`, or capability check fails; parent groups vanish when **all** children are filtered out.

| Finding | Evidence | Impact |
|---|---|---|
| Agency loses all CRM modules | Agency baseline lacks `leads.view`, `contacts.view`, `organizations.view`, `deals.view`, `tasks.view`, `appointments.view`, `products.view`, `inventory.view`, `accounting.view`, `customer_bills.view`, `workflows.view`, `reports.view` | Sidebar shows only: Dashboard, Users, Profile, Wallet. **Direct violation of the Phase 5 core requirement.** Any `anyPermissions` group (Action Center) and the whole Accounting/Products groups collapse. |
| Sub-Agency sees only Dashboard (+Profile/Wallet, Users hidden by `canViewUsers()`) | baseline = `dashboard.view, notifications.view, agency_control.customers.manage`; `ROLE_CAPABILITIES.sub_agency = []` | Expected for L2 role design, but the *same* missing-CRM-code problem applies if sub-agencies are meant to operate CRM. |
| Customer/Tenant sees Dashboard + Settings | `customer_tenant` keeps Settings explicitly (`Sidebar.js` line 114); `ROLE_CAPABILITIES.customer_tenant=['viewSettings']` | Consistent front/back for read; but `GET /api/settings` requires `settings.view` which the tenant baseline lacks → **Settings page loads and its API 403s** (frontend/backend mismatch). |
| Wallet has **no** permission/role gate in sidebar or route guard | `Sidebar.js` line 42; `app.js` restricted map omits `wallet` | Any authenticated role sees Wallet; protection is purely the API walletScope. Acceptable but inconsistent with other privileged nav. |
| Invoices / Payments / Customers / Notes / Activities / Search absent from nav | not in `Sidebar.items` | Modules exist but are undiscoverable; users perceive them as "missing modules". |
| Mother Company item | visible only to `platform` role or explicit `mother_company.view` | Correct. |
| Users item double-gated | `canViewUsers()` AND `role !== 'customer_tenant'` | Consistent with server role boundary (`users.*` allows platform+agency). |

---

## 5. Route Access Findings

Frontend router: `public/js/app.js`. Guard layers:
1. `AuthAPI.validateSession()` before any route (server-validated JWT) — otherwise redirect to `/login.html`. ✔ enforced.
2. `mustChangePassword` clamp to `#change-password`. ✔.
3. Role-guard map **only for**: `subscriptions`, `storage` (platform), `users` (`canViewUsers`), `settings` (`canViewSettings`), with a fresh `getProfile()` before opening protected pages. ✔ for these four.
4. **No per-route permission guard for any other route.** Unknown hash → 404 page. ✔.

| Module route | Registered | Guard | Direct-URL behavior for unauthorized role |
|---|---|---|---|
| dashboard | ✔ | role n/a; API gated `dashboard.view` (all roles have it) | loads |
| mother-company | ✔ | none in router; sidebar-gated | page shell loads; APIs 403 → error surface |
| leads/contacts/organizations/deals/tasks/appointments/products/inventory/accounting/customer-bills/workflows/reports | ✔ | none in router | page shell loads; data APIs 403 → "Unable to load page" or empty states |
| invoices / payments | ✔ (aliases of accounting) | none | same as accounting |
| users / settings / subscriptions / storage | ✔ | explicit role map ✔ | clean "not available for your role" message ✔ |
| wallet | ✔ | none | loads for every role; data scoped by walletScope |
| profile, change-password, search, notes, activities, 401/403/404/500 | ✔ | none / clamp | loads |

**Assessment:** unauthorized *direct URL* access never renders foreign data (APIs deny), but the UX is a broken page rather than the 403 screen for ~20 routes. Route-guard coverage is **partial** (4 of ~26 protected routes).

---

## 6. API Authorization Findings

Global chain in `server/app.js` (lines 150–168): every `/api/*` request → `authMiddleware` (JWT verify + cloud profile + `assertUserStillValid` fail-closed + per-request permission rebuild) → `checkSubscriptionStatus`. Bypass paths: `/api/auth`, `/api/wallet`, `/api/provision`, `/api/payments/webhook`.

| Area | Endpoints | Authorization | Verdict |
|---|---|---|---|
| Auth | `/api/auth/*` (login, profile, setup, recovery) | public by design; profile/me token-gated | ✔ |
| Provisioning | `/api/provision` | anon-key Edge Function trust model | ✔ (documented design) |
| Dashboard | metrics/summary | `authMiddleware` + `dashboard.view` | ✔ |
| CRM (contacts, organizations, deals, pipelines, leads, customers, tasks, appointments, activities, notes) | all verbs | `authMiddleware` + per-verb `requirePermission` | ✔ enforced, but codes unavailable to agency/sub_agency (see §3) |
| Products / Inventory | all verbs | per-verb permission | ✔ |
| Accounting | ~60 endpoints | shared guards `authView/authManage/authCreate/authCancel/authPost` = auth+permission | ✔ |
| Customer Bills | ~45 endpoints | 28 named guard bundles | ✔ (note: 4 late-declared routes at lines ~97–100 omit explicit `authMiddleware` — still covered by the global `/api` chain; cosmetic inconsistency only) |
| Reports | — | `reports.view` etc. | ✔ |
| Users | CRUD | `users.view`/`users.manage` + role boundary (platform, agency) | ✔ |
| Settings | get/update/reset | `settings.view` / `settings.manage` + role boundary | ✔ |
| Audit / DataSafety | — | `audit.view` / `data_safety.*` | ✔ |
| Notifications | list/unread | `notifications.view` ✔; `mark-read`/`mark-all-read` use `notifications.edit` — **code never granted to anyone** → non-platform users cannot mark notifications read | ✘ BUG |
| Search | `/api/search` | `search.view` — **code never granted to anyone** → 403 for every non-platform user | ✘ BUG |
| AI | `/api/ai/leads/:id/recommendations`, `/deals/:id/recommendations`, `/action-center` | `authMiddleware` only, **no permission check** (object-level leakage depends on controller scoping) | ⚠ gap — add `leads.view`/`deals.view` |
| Wallet | `/` `/:companyId` `credit` MC-verbs guarded by `platformGuard`; self-service `/subscription`, `/subscription/plans` GET, `/subscription/pending`, `/subscription/pay` guarded by walletScope only | ✔ self-scoped; `caller()` rejects non-platform without valid walletScope (fail-closed) | ✔ |
| Subscriptions | all verbs | router-level `requirePlatform(SUBSCRIPTIONS_MANAGE)` | ✔ |
| Storage | all verbs | router-level platform-only + retired purge fail-closed | ✔ |
| Mother Company | ~20 endpoints | `requireMotherCompany(P.*)` named grants from Supabase RPC | ✔ |
| Deletion | `/api/deletion` | verify controller-level checks during Phase 6 fix work (route file uses controller guards; flagged for spot-check) | ⚠ verify |

**Missing authorization:** none unauthenticated. Two permission-less authenticated surfaces (`/api/ai/*`, spot-check `/api/deletion`). **Frontend/backend mismatches:** §3/§4/§9.

---

## 7. Subscription Entitlement Findings

Schema (`supabase/migrations/121_wallet_subscription_tables.sql`, RLS in 122):
- `subscription_plans(id, name, account_type[agency|sub_agency|customer_tenant], price_minor, duration_days/unit, active, auto_renew, description)` — **no module list, no feature flags, no entitlement columns.**
- `subscriptions(company_id, account_type, plan_id, plan_name, amount, starts_at, expires_at, status[PENDING|ACTIVE|SUSPENDED|CANCELLED|EXPIRED], payment_status, end_date)`.
- Wallets + immutable `wallet_transactions` ledger; RLS: reads scoped by `visible_company_ids()`; writes MC-admin/service-role only. ✔.

Enforcement (`server/middleware/subscription.js`, mounted globally in `app.js`):
- `platform` bypasses entirely. Non-platform: latest subscription for caller's `companyId` must be `status=ACTIVE` **and** `end_date >= now`, else `403 SUBSCRIPTION_INACTIVE` (reason `EXPIRED`/`NONE`). Fail-closed on Supabase errors. Read-allowlist while blocked: `/dashboard`, `/dashboard/summary`, `/dashboard/metrics` so a new agency can log in and recharge (Issue-1 fix). Bypass: auth, wallet, payments webhook.
- Wallet self-service payment path (`POST /api/wallet/subscription/pay` → `payOwnSubscription`) deducts from wallet and activates; renewal worker + webhook events exist.

| Question | Answer (evidence) |
|---|---|
| Does the plan control *which modules* are accessible? | **No.** Any ACTIVE subscription unlocks the entire API surface for that company. There is no entitlement evaluation, no module activation/deactivation logic, no `plan_modules` table/column anywhere in `supabase/migrations` or `server/`. |
| Is entitlement storage per-module? | No — a single status row per company. |
| Can an agency use Accounting with the cheapest plan? | Yes — nothing module-scoped exists. |
| Activation/deactivation of modules? | Not implemented. |

**Verdict: per-module subscription entitlement = NOT IMPLEMENTED.** The current model is intentionally a paywall (software on/off), not a plan-differentiation model. If plan-differentiated modules are a product requirement, Phase 6 must introduce a plan→module map and an entitlement check beside `checkSubscriptionStatus`.

---

## 8. Account Isolation Verification

| Boundary | Mechanism | Evidence | Verdict |
|---|---|---|---|
| JWT claim integrity | Every request re-verifies cloud profile & active status; agency/sub_agency tokens **must** carry non-null `agencyId`; missing/invalid claims rejected | `middleware/auth.js` lines 225–240 | ✔ |
| MC ↔ Agency | MC sees agencies only through provider-branch visibility RPCs; MC admin data (`mother_company_admins`) deny-all to clients (migration 120 §"mc_admins_no_*"; RPC 111 SECURITY DEFINER auth.uid()-bound) | migrations 108/109/111/120 | ✔ |
| Agency ↔ Agency | `visible_agency_ids()` / `visible_company_ids()` SQL functions underpin all RLS policies (companies, agencies, relationships, histories, administrators, profiles, supabase_users) | migration 120 lines 752–891, 128/129 recursion fixes | ✔ |
| Sub-Agency ⊂ parent Agency | subtree functions include child agencies of the caller's agency; agency_administrators writes service-role-only | migrations 106/107/120 | ✔ |
| Customer/Tenant | profiles scoped read via `can_view_profile()`; tenant history append-only + restrictive no-update/no-delete; wallet update denies tenant self-balance-change | migration 120, 122 | ✔ |
| Wallets/ledger | select scoped to visible companies; inserts MC/service-role; immutable transactions | migration 122 | ✔ |
| Wallet scope fail-closed | `walletScope.ok` mandatory for non-platform on every wallet call | `walletSubscription.service.js` `caller()` | ✔ |
| destructive purge | retired, fail-closed, service-role execute revoked | migration 110-revoke, storage.js 58–65 | ✔ |
| CRM row ownership | `tenantScope.assertTenantRefs` validates contact/org IDs belong to caller's `company_id`; controllers filter by `req.user.companyId`/scope | `server/utils/tenantScope.js` | ✔ (SQLite-era helper still referenced by controllers — confirm Supabase-path parity in Phase 6 spot-check) |

No cross-tenant read/write path was identified in code. RLS and API authorization express the same ownership boundaries.

---

## 9. Missing and Inconsistent Permission Codes (consolidated)

**Never granted to any non-platform role but enforced → guaranteed 403:**
1. `notifications.edit` (routes/notifications.js:11–12) — non-platform users can never mark notifications read.
2. `search.view` (routes/search.js:9) — global search 403s for all non-platform users; also **absent from the authorizer catalog**.
3. `settings.view` for `customer_tenant` — sidebar/router *show* Settings to tenants, API denies. UI promises what the API refuses.

**Enforced by routes but missing from `authorizer.js PERMISSIONS` catalog (latent drift):**
4. `leads.create`, `leads.edit`; `appointments.create`, `appointments.edit`; `notes.create`, `notes.edit`; `notifications.edit`; `search.view`. (No runtime effect today because `assertPermission` checks only `context.permissions`, but the catalog is the documented code inventory and any audit/validation built on it is wrong.)

**Obsolete / dead codes:**
5. `agency_control.*` (4 codes) — granted to agency, catalogued, seeded (migrations 085/089), but the agency-control router/UI were retired. Keep-or-remove decision needed.
6. Local `roles` / `user_roles` / `role_permissions` seed migrations (015, 024, 042) — no longer authoritative under the Supabase-only model; retained seeds invite confusion.

**Inconsistent frontend/backend role gates:**
7. `settings.manage` role boundary allows `agency` and `customer_tenant`; baselines grant neither any `settings.*` code; client hides Settings from agency but shows it to tenant. Three-way disagreement.
8. Wallet visible to every role with no gate anywhere in the UI, while strictly scope-protected in the API — safe but inconsistent with the gated pattern of Users/Settings/Subscriptions/Storage.

---

## 10. Root Causes (per issue)

| # | Issue | Root cause |
|---|---|---|
| RC1 | Agency sidebar hides CRM modules; agency APIs 403 | `HIERARCHY_ROLE_PERMISSIONS.agency` baseline array is incomplete — CRM/product/accounting codes were never added when the Supabase-only model replaced the role tables (comment in file shows only `users.view` was patched in "PHASE 2"). Sidebar correctly reflects the (wrong) grants. |
| RC2 | Search & notification-read 403 for everyone non-platform | Codes enforced in routes but never added to any role baseline (and `search.view` also missing from catalog). |
| RC3 | Broken-page UX on direct URL | Route guard (`app.js` restricted map) covers only 4 paths; sidebar uses permission filtering the router doesn't share. Two different guard models evolved independently. |
| RC4 | No per-module subscription control | Entitlement model was never designed; `subscription_plans` has no module columns and middleware checks only company-level ACTIVE/expiry. |
| RC5 | Settings mismatch for tenant/agency | Role boundary list in `rbac.js`, baselines in `rolePermissions.js`, and `ROLE_CAPABILITIES` in the client were edited in different phases without a single reconciliation. |
| RC6 | Catalog drift | `authorizer.js PERMISSIONS` is maintained manually and stopped being updated when new verbs (`leads.create` etc.) were added. |

---

## 11. Prioritized Implementation Plan (for approval — NOT to be executed in Phase 5)

**P0 — Critical (restores the core requirement)**
1. Extend `HIERARCHY_ROLE_PERMISSIONS.agency` (and `sub_agency` if sub-agencies must operate CRM) with the CRM baseline: `leads.*`, `contacts.*`, `organizations.*`, `deals.*`, `tasks.*`, `appointments.*`, `activities.*`, `notes.*`, `products.view/create/edit`, `inventory.view`, `customer_bills.view` (+ lifecycle codes per product decision), `accounting.view`, `reports.view`, `search.view`, `notifications.edit`. Single-file change in `rolePermissions.js`; takes effect per-request with no re-login.
2. Grant `notifications.edit` + `search.view` to `agency`/`sub_agency` (folded into step 1) and decide tenant scope for both.

**P1 — High**
3. Reconcile Settings: pick one model (recommend: `settings.view` granted to roles allowed by the boundary; show/hide client-side from the same source).
4. Add `requirePermission('leads.view'|'deals.view')` to `/api/ai/*`; spot-check `/api/deletion` guards.
5. Add the 8 missing codes to `authorizer.js PERMISSIONS`; delete or formalize `agency_control.*`.

**P2 — Medium**
6. Unify route guarding: extend the `restricted` map (or add a permission map) in `app.js` so every module route renders the 403 screen instead of a broken page; reuse the same permission map that drives the sidebar.
7. Add sidebar entries for Invoices and Payments (or fold consciously into Accounting labeling), and decide whether Customers/Notes/Activities/Search deserve nav entries.

**P3 — Product decision required**
8. Design per-module subscription entitlements (plan→module map, entitlement evaluation beside `checkSubscriptionStatus`, module activation logic) only if plan differentiation is a real requirement; otherwise document the global paywall model as intentional.

---

## 12. Regression Risks

- **Broadening agency grants (P0-1)** will expose more data to agencies: mitigated by existing RLS/subtree scoping, but requires regression tests on cross-agency listing (leads/contacts/deals/company scoping) before release.
- Editing `rolePermissions.js` affects **every request immediately** (per-request rebuild) — a typo silently strips access; the frozen/deduped helpers and a unit test over the baseline matrix should accompany the change.
- Removing `agency_control.*` codes could break any residual client reference — grep confirms the UI was retired, but verify no stored bookmarks/scripts call `/api/agency-control/*` beyond the `my-context` alias.
- Tightening `/api/ai/*` may break the Action Center for roles lacking leads/deals codes — sequence after P0-1.
- Route-guard unification could lock out roles that previously reached a page shell — mirror the sidebar map exactly and re-run the e2e side-nav sweep (`BLACKSTACK_E2E_BYPASS` harness exists for this).
- Subscription middleware changes risk re-introducing the "new agency cannot log in/pay" loop — keep the dashboard read-allowlist intact.
- Phase 3's pending ₹500 operator payment reconciliation is untouched by this audit; wallet/payment endpoints were inspected read-only only.

---

## 13. Phase 5 Audit Completion Percentage

| Scope item | Coverage |
|---|---|
| Module inventory | 100% (34 modules/surfaces catalogued from sidebar + router + API mounts) |
| Role permissions & inheritance | 100% (server source of truth + client capabilities + seeds reviewed) |
| Sidebar/navigation | 100% (`Sidebar.visibleItems()` fully traced) |
| Route access & guards | 100% static analysis; **live direct-URL probing not performed** (read-only/no-test-user restriction) |
| API authorization | 95% (all 36 route files swept; `/api/deletion` and deep controller-level scoping flagged for spot-check) |
| Subscription entitlements | 100% (schema 121/122/124, middleware, wallet pay path) |
| Account isolation / RLS | 90% (policies reviewed; no live RLS probe — read-only DB restriction) |
| **Overall** | **≈ 92%** |

Remaining 8% = live behavioral verification (login-as-each-role click-through and RLS probes), which requires creating test identities and is excluded by this phase's testing restrictions.

---

**AUDIT ONLY — no fixes implemented. Phase 6 not started. Awaiting approval of the §11 plan.**
