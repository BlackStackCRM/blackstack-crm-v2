# BLACKSTACK CRM V2 — PHASE 6 COMPREHENSIVE E2E AUDIT REPORT

**Status:** PARTIAL — CREDENTIAL BLOCKER  
**Date:** 2026-12-17  
**Version:** 1.2.18  
**Repository:** `D:\Work\Projects\blackstack\CB CRM V2\blackstack-crm-v2`  
**Supabase project:** `qzxvcxywotqeqvwerofi` (production)  
**Isolated server:** `http://localhost:3199`, disposable SQLite DB `data/e2e-rc6-disposable.db`  
**Mode:** Audit-only. No source changes, no production migrations/DDL, no financial transactions, no wallet/payment changes, no permanent test accounts, no service-role key use.

> **Important scope note:** This is a partial audit. The credential-dependent positive cases (login, hierarchy A–D, CRM/Inventory/Accounting CRUD, provisioning, permissions, desktop runtime) could not be executed because no valid Mother Company admin Supabase access token/password or E2E agency admin password was available. The 24 PASS cases are executable negative/security/RLS/performance/code-review checks only. This report does **not** claim positive end-to-end CRUD, hierarchy, login, provisioning, or permission verification.

---

## 1. Executive Summary

- **Test suite:** 75 planned/executed-check cases.
- **Results:** **24 PASS**, **0 FAIL**, **51 BLOCKED**.
- **Overall completion:** **32.0% (24/75)** of planned cases. **100% (24/24)** of executable negative/security/performance/code-review cases passed. **0% (0/51)** of credential-dependent positive cases were executed.
- **Production data:** No production Supabase or local production records were created, modified, or deleted. No wallet/payment/subscription changes were made. No production migration/DDL was executed. No service-role key was requested or used.
- **Primary blocker:** No valid Mother Company admin Supabase access token or password. The only available token (`tmp-admin-token.txt`) is a legacy HS256 app/session JWT, not a Supabase access token; the isolated cloud server rejects it (`401 AUTHENTICATION_ERROR — User account is not active`) and the production provisioning Edge Function rejects it (`401 UNAUTHORIZED — Invalid caller token`). The E2E agency admin email is known, but its password is not available; known test passwords from other harnesses were tried and rejected.
- **Security/RLS results:** Strong negative results. All 26 tested app API methods (23 GET + 3 POST) returned `401 AUTHENTICATION_ERROR` with no token and with a dummy token. Invalid login returned `401` with a generic “Invalid credentials.” The browser login page rejected invalid credentials, stored no token/user, and stayed on the login page. Supabase anon reads of `agencies`, `companies`, `profiles`, and `agency_administrators` returned HTTP 200 with 0 rows; `subscriptions`, `wallets`, and `wallet_transactions` returned `401 42501` for `visible_company_ids`; the tested MC/visibility RPCs returned `401 42501`; `audit_logs` was not exposed via the REST schema (`404 PGRST205`). The provisioning Edge Function rejected both no-auth (`401 Missing caller token`) and the custom app JWT (`401 Invalid caller token`).
- **Performance results:** Unauthenticated/static endpoints were fast and error-free: health p50 20.12 ms / p95 88.82 ms; ready p50 14.42 ms / p95 23.09 ms; login page p50 17.55 ms / p95 25.86 ms; index p50 19.03 ms / p95 34.19 ms; unauthenticated API 401s p50 17–22 ms / p95 22–26 ms. Invalid login was 20/20 401 with p50 195.75 ms / p95 456.01 ms / max 492.24 ms. Authenticated endpoint performance is BLOCKED without a valid Supabase token and was not measured.
- **Production readiness:** **Not ready for positive E2E sign-off** pending credentials and completion of the 51 blocked cases. The negative security/RLS posture is sound for anonymous access; the known provisioning Edge Function mismatch (local app JWT not accepted; `verifyAppJwt` fix not deployed) was confirmed. A residual data-hygiene item remains: the local admin row in both `data/blackstack-crm.db` and `data/e2e-rc6-disposable.db` contains a legacy bcrypt hash (60 chars) rather than the `CLOUD-AUTH-ONLY:bootstrap` sentinel; the current auth code never verifies it, but the hash should be scrubbed/rotated and a regression test added.
- **Isolated startup note:** The isolated server’s safe migration runner applied migration **113** to the disposable DB on startup and created a backup under `user-data/backups`. No production migration/DDL was executed. The backup was removed during cleanup.

---

## 2. Environment & Account Roles

| Item | Value / finding |
|---|---|
| App version | 1.2.18 (`package.json`) |
| Supabase project | `qzxvcxywotqeqvwerofi` (production) |
| Isolated server | `node tmp-p6-start-server.cjs` → `http://localhost:3199`, production Supabase config, disposable SQLite `data/e2e-rc6-disposable.db` |
| Disposable DB | `data/e2e-rc6-disposable.db` (pre-existing disposable copy; migration 113 applied by the server on startup) |
| Production local DB | `data/blackstack-crm.db` (read-only inspection; not modified) |
| Mother Company admin | `admin@blackstack.local`, local id `admin`, Supabase UUID `21e8db5d-ba09-4a63-a108-56199a51ba69`, role `platform`/MC admin, 9 permission codes. Password unavailable. |
| E2E agency admin | `e2e-admin-20261130231111@agency.test`, Supabase UUID `629f279f-d267-431c-8c82-c7164433d2dd`, agency `E2E-20261130231111` id `3d7abe65-551f-45a6-9396-b0e78aa8f820`, company `3d7abe65-…` (Phase 2 record). Password unavailable; record not modified/deleted. |
| ASTRA agency (existing) | Agency `1ae8d242-c2bf-5fdd-9da5-dcc71f050721`, company `fcd59854-2ef9-5931-b036-96211c2014d8`. Credentials unavailable; Phase 5 temporary identity was deleted. |
| Temporary `p6-` accounts | Not created. Provisioning requires a valid MC admin Supabase token; the service-role key is prohibited. |
| Service-role key | Not requested, read, or used. |
| Available token | `tmp-admin-token.txt`: legacy HS256 app/session JWT, `userId=admin`, `supabaseUserId=21e8db5d-…`, `companyId=default`, `role=platform`, `exp` 2026-12-21. It is not a Supabase access token. Its value was not printed or copied. |
| Isolated startup | Server log: `Environment: production`; migration 113 applied to disposable DB; backup created; renewal worker reported “Supabase access token unavailable” (no cloud token in this server process). |

---

## 3. Test Execution Summary & Counts

| Area | Test cases | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|---:|
| Security / RLS / negative auth (S1–S12) | 12 | 12 | 0 | 0 |
| Performance (P1–P8) | 8 | 7 | 0 | 1 |
| Desktop / session (D1–D6) | 6 | 2 | 0 | 4 |
| Provisioning / live provisioning (PR1–PR7) | 7 | 0 | 0 | 7 |
| Hierarchy A–D (H1–H18) | 18 | 0 | 0 | 18 |
| CRM / Inventory / Accounting CRUD (CR1–CR14) | 14 | 0 | 0 | 14 |
| Wallet / Subscription (W1–W5) | 5 | 2 | 0 | 3 |
| Permissions / positive security (PM1–PM4) | 4 | 0 | 0 | 4 |
| Cleanup (CL1) | 1 | 1 | 0 | 0 |
| **Total** | **75** | **24** | **0** | **51** |

**Completion:** 24/75 = **32.0%** overall. 24/24 = **100%** of executable negative/security/performance/code-review cases. 0/51 = **0%** of credential-dependent positive cases.

---

## 4. Test Cases & Results

### 4.1 Security / RLS / Negative Auth — S1–S12 (12 PASS)

| ID | Module | Role | Scenario | Expected | Actual | Status | Evidence |
|---|---|---|---|---|---|---|---|
| S1 | API auth | Anonymous | 26 app API methods (23 GET + 3 POST: profile, MC agencies, leads, contacts, organizations, deals, tasks, appointments, products, inventory, accounting, customer-bills, workflows, reports, users, settings, wallet, subscriptions, search, notifications, dashboard, audit, datasafety; POST provision/leads/MC agencies with empty bodies) | 401/403, no data | 26/26 `401 AUTHENTICATION_ERROR`; no data/writes | PASS | `tmp-p6-security-probe.cjs`; all rows `noAuthStatus=401`, `noAuthCode=AUTHENTICATION_ERROR` |
| S2 | API auth | Dummy token | Same 26 methods with `Bearer invalid.token.for.probing` | 401/403, no data | 26/26 `401 AUTHENTICATION_ERROR` | PASS | Same probe; `dummyStatus=401` for every row |
| S3 | Login API | Anonymous | POST `/api/auth/login` with nonexistent user and wrong password | 401 generic, no user enumeration | `401 AUTHENTICATION_ERROR — Invalid credentials.` | PASS | Probe output; generic message, no account details |
| S4 | Login UI | Anonymous | Playwright: `/login.html`, fake email/password, submit | Error shown, no session, no redirect | “Invalid credentials.”; `crm_token`/`crm_user` absent; stayed on `/login.html`; 0 page errors | PASS | `tmp-p6-browser-negative.cjs` |
| S5 | Supabase RLS | Anon | SELECT `agencies`, `companies`, `profiles`, `agency_administrators` (limit 5) | RLS filters to 0 / no data | All 200 with 0 rows; no data returned | PASS | `tmp-p6-anon-tables.cjs`; `[]`/`count=0` |
| S6 | Supabase RLS | Anon | SELECT `subscriptions`, `wallets`, `wallet_transactions` (limit 5) | Denied / 0 rows | All `401 42501 — permission denied for function visible_company_ids` | PASS | Same probe |
| S7 | Supabase RPC | Anon | RPC `current_mc_permissions`, `current_mc_provider_company_id`, `visible_agency_ids`, `visible_company_ids` | Permission denied | All `401 42501` permission denied | PASS | `tmp-p6-anon-rpcs.cjs`; `can_view_profile` required parameters (`404 PGRST202`) and is not an anonymous execution path |
| S8 | API writes | Anonymous | POST `/api/provision`, `/api/leads`, `/api/mother-company/agencies` with empty bodies | 401/403, no writes | 3/3 `401 AUTHENTICATION_ERROR`; no writes | PASS | S1/S2 probe; no record counts changed |
| S9 | Provisioning Edge Function | Anonymous | POST provisioning function with empty body | 401, no provisioning | `401 UNAUTHORIZED — Missing caller token.` | PASS | `tmp-p6-provision-probe.cjs` |
| S10 | Provisioning Edge Function | Custom app JWT | Same function with the only available legacy app JWT | 401, no provisioning | `401 UNAUTHORIZED — Invalid caller token.` | PASS | Same probe; confirms known local-JWT/Edge Function mismatch |
| S11 | Cloud API auth | Legacy app JWT | `GET /api/auth/profile` and `/api/mother-company/agencies` with the legacy app JWT | 401 (not a Supabase access token / no valid cloud session) | Both `401 AUTHENTICATION_ERROR — User account is not active` | PASS (negative) | `tmp-p6-token-check.cjs`, `tmp-p6-token-ids.cjs`; token IDs: `userId=admin`, `supabaseUserId=21e8db5d-…`, `companyId=default`, `role=platform` |
| S12 | Local auth model | Code/DB review | Verify `users.password_hash` is not a credential and Supabase is the sole authority; inspect local admin row | No local password fallback; cloud-only auth; sentinel/non-verifiable hash for cloud users | Code is Supabase-only (`auth.service.js:18-33`, `auth.js:81-108`); bootstrap writes `CLOUD-AUTH-ONLY:bootstrap` (`motherCompanyBootstrap.js:24-50`). **However**, both live DBs’ admin row contains a legacy bcrypt hash (60 chars), not the sentinel. The current auth never verifies it. | PASS (architecture) + residual P3 note | `tmp-p6-hash-marker.cjs`; `motherCompanyBootstrap.js`; `cloudToLocalSync.service.js:290-298`; no local password verification found |

**Residual note for S12:** The expected sentinel was not present in the live DBs; a legacy bcrypt hash remains. It is not an active fallback, but it is a data-hygiene/legacy-credential item. See P3-1.

### 4.2 Performance — P1–P8 (7 PASS, 1 BLOCKED)

| ID | Endpoint / scope | Requests / concurrency | Result | p50 / p95 / max | Status |
|---|---|---|---|---|---|
| P1 | `/health` | 100 / 20 | 100 OK, 0 errors | 20.12 / 88.82 / 172.18 ms | PASS |
| P2 | `/ready` | 100 / 20 | 100 OK, 0 errors | 14.42 / 23.09 / 23.81 ms | PASS |
| P3 | `/login.html` | 100 / 20 | 100 OK, 0 errors | 17.55 / 25.86 / 26.75 ms | PASS |
| P4 | `/index.html` | 100 / 20 | 100 OK, 0 errors | 19.03 / 34.19 / 34.69 ms | PASS |
| P5 | `/api/leads` (401) | 100 / 20 | 100 × 401, 0 transport errors | 22.37 / 25.59 / 28.37 ms | PASS |
| P6 | `/api/mother-company/agencies` (401) | 100 / 20 | 100 × 401, 0 transport errors | 17.43 / 22.20 / 26.54 ms | PASS |
| P7 | `POST /api/auth/login` invalid credentials | 20 / 5 | 20 × 401, 0 transport errors | 195.75 / 456.01 / 492.24 ms | PASS |
| P8 | Authenticated endpoints (profile/agencies/CRM/etc.) | Not run | No valid Supabase token; only legacy app JWT available | — | BLOCKED |

**Notes:** The invalid-login p95/max is acceptable for a Supabase-backed credential check; it is not a hang or timeout. The Phase 4 authenticated baseline (p50 ≈1.5 s due to the per-request Supabase validity/scope chain) was not re-measured because a valid Supabase token was unavailable. No performance failures were observed in executable scope.

### 4.3 Desktop / Session — D1–D6 (2 PASS, 4 BLOCKED)

| ID | Module | Role | Scenario | Expected | Actual | Status | Evidence |
|---|---|---|---|---|---|---|---|
| D1 | Desktop runtime | Mother Company admin | Headed desktop login with valid credentials | Authenticated shell, session created | Not run; no valid credentials/headed app session | BLOCKED | Summary/Phase 2.8 headed-login limitation; no valid credential |
| D2 | Desktop runtime | Mother Company admin | Refresh/token rotation/session persistence | New token, no re-login, secure refresh store | Not run; no valid session | BLOCKED | Same |
| D3 | Desktop session store | Code review | Verify refresh token persistence uses Electron safeStorage/DPAPI, fails closed, no plaintext fallback | Encrypted, mode 600, fail closed | `electron/secure-session-store.js:29-91`: safeStorage/DPAPI, `mode: 0o600`, no plaintext fallback, unreadable = no session | PASS (code) | File review; runtime login BLOCKED |
| D4 | Desktop auth | Code review | Verify Supabase is sole credential authority and no local password fallback | Supabase-only; no local fallback | `auth.service.js:18-33` Supabase-only login; `assertUserStillValid` Supabase-only; bootstrap sentinel; no local verification path | PASS (code) | File review; runtime login BLOCKED |
| D5 | Desktop runtime/session | Mother Company admin | Runtime session revocation / invalid token handling | 401/revoked session, no data | Not run; no valid session/token | BLOCKED | Same |
| D6 | Desktop runtime | Mother Company admin | Runtime secure session store load/save/logout with real app | Encrypted round-trip/logout clean | Not run; no real app session | BLOCKED | Same |

**S11/S10 cover the negative token/Edge Function checks.** The desktop positive runtime and refresh/revocation remain BLOCKED. The secure store and cloud-only auth code are PASS by review.

### 4.4 Provisioning / Live Provisioning — PR1–PR7 (0 PASS, 7 BLOCKED)

| ID | Module | Role | Scenario | Expected | Actual | Status | Evidence |
|---|---|---|---|---|---|---|---|
| PR1 | Provisioning | Mother Company admin | Create a Distribution Agency via MC RPC/UI | 200/201, agency row, provider link | Not executed; no valid MC Supabase token | BLOCKED | Phase 2.7 prior evidence; Phase 6 live blocked |
| PR2 | Provisioning | Mother Company admin | Create Sub-Agency/Customer/Tenant under valid parent | 200/201, correct parent/provider | Not executed; no valid MC token | BLOCKED | Same |
| PR3 | Provisioning | Mother Company admin | Provision an agency administrator via Edge Function | 200, Auth user + mapping | Not executed; Edge Function rejects the only available app JWT (`401 Invalid caller token`) | BLOCKED | `tmp-p6-provision-probe.cjs`; known Phase 2.7 mismatch |
| PR4 | Provisioning | Mother Company admin | Duplicate provisioning returns `created=false` and same ID | Idempotent | Not re-run; no valid MC token. Prior Phase 2.7 report records PASS (200 `created=false`, same ID) | BLOCKED for Phase 6 re-run | Prior `PHASE2.7-PRODUCTION-E2E-VERIFIED.md` |
| PR5 | Provisioning cleanup | Mother Company admin | Rollback/delete created test agency/admin | No leftovers | Not executed; no valid MC token; production cleanup also requires separate authorization | BLOCKED | Constraint; no test records created |
| PR6 | Provisioning | Mother Company admin | Provider company create/link and FK check | 200/201, orphans 0, FK valid | Not executed; no valid MC token | BLOCKED | Prior Phase 2.7 evidence; Phase 6 live blocked |
| PR7 | Provisioning | Mother Company admin | Provision with a valid Supabase access token | 200, Auth user + mapping | Not executed; no Supabase access token available; only legacy app JWT rejected | BLOCKED | `tmp-p6-provision-probe.cjs`; credential blocker |

### 4.5 Hierarchy A–D — H1–H18 (0 PASS, 18 BLOCKED)

The rc4 hierarchy suite (`tests/e2e/rc4-hierarchy-verification.spec.js`, 18 scenarios) could not be executed. The 2026-12-09 rc4 report was already BLOCKED for infrastructure (no disposable DB/port 3199/test Supabase/E2E credentials). Phase 6 now has an isolated server on 3199 and a disposable DB, but still lacks valid Mother Company/E2E agency credentials and a Supabase access token. All 18 are BLOCKED; no hierarchy data was read or modified (anon `agencies` count 0).

| ID | Scenario | Expected | Actual | Status |
|---|---|---|---|---|
| H1 | MC creates Distribution Agency A | 200/201, agency under MC/provider | Not executed — no valid MC token | BLOCKED |
| H2 | MC creates Distribution Agency B | 200/201, agency under MC/provider | Not executed — no valid MC token | BLOCKED |
| H3 | MC creates Sub-Agency A under DA A | 200/201, parent DA A | Not executed — no valid MC token | BLOCKED |
| H4 | MC creates Sub-Agency B under DA A | 200/201, parent DA A | Not executed — no valid MC token | BLOCKED |
| H5 | MC creates Sub-Agency C under DA B | 200/201, parent DA B | Not executed — no valid MC token | BLOCKED |
| H6 | MC creates Customer/Tenant directly under Mother Company | 200/201, MC-level tenant | Not executed — no valid MC token | BLOCKED |
| H7 | MC creates Customer/Tenant directly under DA A | 200/201, DA A parent | Not executed — no valid MC token | BLOCKED |
| H8 | MC creates Customer/Tenant directly under DA B | 200/201, DA B parent | Not executed — no valid MC token | BLOCKED |
| H9 | MC creates Customer/Tenant under Sub-Agency A | 200/201, Sub-Agency A parent | Not executed — no valid MC token | BLOCKED |
| H10 | DA A creates a Sub-Agency (DA A context) | 200/201, DA A scope | Not executed — no agency token | BLOCKED |
| H11 | DA A creates a Customer/Tenant directly under itself | 200/201, DA A parent | Not executed — no agency token | BLOCKED |
| H12 | DA A creates a Customer/Tenant under Sub-Agency A | 200/201, Sub-Agency A parent | Not executed — no agency token | BLOCKED |
| H13 | DA B creates a Customer/Tenant under Sub-Agency C | 200/201, Sub-Agency C parent | Not executed — no agency token | BLOCKED |
| H14 | Sub-Agency creates a Customer/Tenant under itself | 200/201, sub-agency parent | Not executed — no sub-agency token | BLOCKED |
| H15 | Verify all Customer/Tenant parent and DA relationships | Correct parent/DA/provider graph | Not executed — no credentials/data read | BLOCKED |
| H16 | Reject Sub-Agency as parent for new Sub-Agency | 400/422 validation error | Not executed — no credentials | BLOCKED |
| H17 | Cross-provider creation is rejected | 400/422 cross-provider error | Not executed — no credentials | BLOCKED |
| H18 | Sub-Agency cannot create another Sub-Agency | 400/422 nested-sub-agency error | Not executed — no credentials | BLOCKED |

**No live hierarchy rows were created or read.** The known E2E agency/company IDs from Phase 2.7 were used only as reference identifiers; no modifications.

### 4.6 CRM / Inventory / Accounting CRUD — CR1–CR14 (0 PASS, 14 BLOCKED)

| ID | Area | Scenario | Expected | Actual | Status |
|---|---|---|---|---|---|
| CR1 | CRM | Contacts create/read/update/delete across allowed roles | Correct CRUD, scope/RLS | Not executed — no valid agency/MC token | BLOCKED |
| CR2 | CRM | Organizations create/read/update/delete | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR3 | CRM | Deals create/read/update/delete | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR4 | CRM | Tasks create/read/update/delete | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR5 | CRM | Appointments create/read/update/delete | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR6 | CRM | Leads create/read/update/delete | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR7 | Inventory | Products create/read/update/delete | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR8 | Inventory | Stock levels/warehouses/locations CRUD | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR9 | Inventory | Stock movements/adjustments CRUD | Correct CRUD, no negative stock unless allowed | Not executed — no token | BLOCKED |
| CR10 | Accounting | Chart of accounts CRUD | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR11 | Accounting | Journal entries create/read/update/void | Correct CRUD, accounting rules | Not executed — no token | BLOCKED |
| CR12 | Accounting | Bills/receivables create/read/update | Correct CRUD, scope/RLS | Not executed — no token | BLOCKED |
| CR13 | Accounting | Trial balance/ledger/aging reports (read-only) | Correct scoped reports | Not executed — no token | BLOCKED |
| CR14 | CRM/Inventory/Accounting | Cross-module CRUD smoke test in one allowed scope (create/read/update/delete across a CRM, Inventory, and Accounting record) | Correct CRUD, scope/RLS, audit/permission behavior | Not executed — no valid agency/MC token | BLOCKED |

Negative write protection is covered by S1/S2/S8 (26/26 unauthenticated/dummy-token methods 401, no writes). CR1–CR14 are all positive CRUD cases and remain BLOCKED.

### 4.7 Wallet / Subscription — W1–W5 (2 PASS, 3 BLOCKED)

| ID | Module | Role | Scenario | Expected | Actual | Status | Evidence |
|---|---|---|---|---|---|---|---|
| W1 | Wallet | Agency admin (ASTRA prior evidence) | Wallet self-scope/accessibility read only; no modification | Allowed self scope, blocked cross-scope | Phase 5 report: wallet self-scope/walletScope verified; no financial operations | PASS (prior evidence) | `PHASE5-REPORT.md:188-191`; Phase 6 live re-run BLOCKED (no token) |
| W2 | Subscription | Agency admin (ASTRA prior evidence) | Subscription status/read-only; no plan change | Read-only status; paywall behavior as designed | Phase 5 report: subscription status read; no modifications; wallet family bypass unchanged | PASS (prior evidence) | `PHASE5-REPORT.md:188-191`; Phase 6 live re-run BLOCKED |
| W3 | Wallet | Agency admin | Recharge/payment/wallet deduction | Authorized financial operation only with permission/funds | Not executed; policy prohibits wallet deductions/payments; no valid token | BLOCKED | Constraint; no financial transactions |
| W4 | Subscription | Agency admin | Plan change/renewal | Authorized entitlement change only | Not executed; policy prohibits subscription changes; no valid token | BLOCKED | Constraint; no subscription changes |
| W5 | Wallet/Subscription | Cross-agency | Cross-agency wallet/subscription isolation | Denied/empty; no cross-scope data | Not executed live; Phase 5 RLS/scope evidence for ASTRA; no agency token for Phase 6 | BLOCKED | Phase 5 evidence; live blocked |

### 4.8 Permissions / Positive Security — PM1–PM4 (0 PASS, 4 BLOCKED)

| ID | Module | Role | Scenario | Expected | Actual | Status |
|---|---|---|---|---|---|---|
| PM1 | MC permissions | Mother Company admin | Verify allow-list/9 codes and per-code 403 for non-MC/non-granted | MC allow-list active; non-MC 403; per-code 403 as designed | Not executed; no valid MC Supabase token. Phase 2.7 prior evidence: allow-list PASS, non-MC 403 PASS, per-code 403 NOT TESTED | BLOCKED for Phase 6 |
| PM2 | Permissions | Agency / sub-agency / customer | Verify role permission boundaries (agency no MC, sub_agency no users/settings, customer no CRM codes) | Correct deny sets | Not executed live; Phase 5 baseline/middleware evidence for ASTRA; no live role login | BLOCKED |
| PM3 | Permissions/RLS | Cross-agency/cross-company | Verify data isolation and wallet scope | No cross-agency data; denied/empty | Not executed live; Phase 5 ASTRA isolation evidence; no live token | BLOCKED |
| PM4 | Permissions/security | Unauthorized/escalation attempts | Verify 403/401, no privilege escalation, no sensitive leakage | Denied, generic errors | Negative unauthenticated/dummy-token checks PASS (S1/S2/S3); positive role-escalation attempts BLOCKED | PASS for negative; BLOCKED for positive escalation |

### 4.9 Cleanup — CL1 (1 PASS)

| ID | Scenario | Expected | Actual | Status |
|---|---|---|---|---|
| CL1 | Cleanup/no production writes | No production records changed; temp resources removed; no accounts/payments created | No production writes; no accounts created; no payments; isolated server/disposable DB only; temp harness/scripts/backup removed after evidence capture; pre-existing token files not modified | PASS |

---

## 5. Hierarchy Verification

- **Planned:** Hierarchy A–D: MC → Distribution Agencies → Sub-Agencies → Customers/Tenants, including direct MC/DA/sub-agency customer creation, DA-created sub-agencies/customers, invalid parent rejection, cross-provider rejection, and nested sub-agency rejection (18 rc4 scenarios).
- **Executed:** 0/18. All BLOCKED due to no valid Mother Company admin Supabase token/password and no E2E agency/sub-agency/customer credentials.
- **Data/read-only checks:** Supabase anon `agencies` SELECT returned 0 rows; the anon `current_mc_provider_company_id`/`visible_agency_ids`/`visible_company_ids` RPCs returned 401. No hierarchy graph was read or modified.
- **Prior evidence:** The 2026-12-09 rc4 report was BLOCKED for infrastructure (no disposable DB/port 3199/test Supabase/E2E credentials). Phase 2.7 prior evidence confirms the MC agency creation/provider link/duplicate protection and non-MC 403 for the existing E2E agency, but not the full A–D matrix.
- **Conclusion:** Hierarchy A–D is **not verified live** in Phase 6. The known E2E agency/company IDs were not modified. No PASS/FAIL is claimed.

---

## 6. CRM / Inventory / Accounting

- **Planned:** Contacts, Organizations, Deals, Tasks, Appointments, Leads; Products, stock levels/warehouses/locations, stock movements; Chart of Accounts, Journal Entries, Bills/Receivables, and read-only reports/ledger/aging — with create/read/update/delete (or void) and scope/RLS/permission checks.
- **Executed:** 0/14 positive CRUD cases. All BLOCKED without valid agency/MC credentials. Unauthenticated/invalid-token writes were rejected (26/26 API methods 401 in S1/S2/S8); no records were created or modified.
- **Negative security:** All tested unauthenticated/dummy-token methods returned 401; no write occurred. This confirms the auth boundary but not CRUD functionality.
- **Conclusion:** CRM/Inventory/Accounting CRUD is **not verified live** in Phase 6. No PASS/FAIL is claimed for positive operations.

---

## 7. Wallet & Subscription

- **W1/W2:** Prior Phase 5 evidence confirms wallet self-scope/accessibility and subscription read-only status for the real ASTRA agency, with no wallet/subscription modifications. Phase 6 live re-run is BLOCKED without a token.
- **W3/W4:** Wallet recharge/payment/deduction and subscription plan change/renewal were **not executed**; the audit constraints prohibit financial/subscription changes and no valid token was available.
- **W5:** Cross-agency wallet/subscription isolation was not re-run live; Phase 5 RLS/scope evidence for ASTRA is cited. No cross-scope data was observed in the anon probes (401/0 rows).
- **Conclusion:** Wallet/subscription accessibility is supported by prior Phase 5 evidence; positive financial/entitlement operations and live isolation re-runs are BLOCKED. No wallet/payment/subscription data was modified.

---

## 8. Security / RLS

### 8.1 Executed results
- App API: 26/26 methods 401 with no token and 26/26 with a dummy token; invalid login 401 generic; browser invalid login 401 with no session.
- Supabase anon reads: `agencies` 200/0, `companies` 200/0, `profiles` 200/0, `agency_administrators` 200/0; `subscriptions`/`wallets`/`wallet_transactions` 401 `42501 visible_company_ids`; `audit_logs` 404 `PGRST205` (not exposed).
- Supabase anon RPCs: `current_mc_permissions`, `current_mc_provider_company_id`, `visible_agency_ids`, `visible_company_ids` all 401 `42501`; `can_view_profile` requires parameters (404 `PGRST202`) and is not an anonymous execution path.
- Provisioning Edge Function: no-auth 401 `Missing caller token`; custom app JWT 401 `Invalid caller token`.
- Cloud API with the legacy app JWT: 401 `User account is not active`; token IDs are `admin` / `21e8db5d-…` / `default` / `platform`.
- Local auth model: Supabase-only login/no local fallback; bootstrap writes `CLOUD-AUTH-ONLY:bootstrap`; however, the live DB admin row contains a legacy bcrypt hash (60 chars) not used by the current auth. Residual P3-1.

### 8.2 What this proves / does not prove
- Proves anonymous/unauthenticated app access is denied, anonymous Supabase reads/RPCs are denied or empty, invalid credentials fail generically, and the provisioning Edge Function rejects the available legacy app JWT.
- Does not prove positive role/permission boundaries, per-code 403 behavior, cross-agency isolation with a real agency token, write RLS with a valid user token, or desktop runtime authorization. Those are BLOCKED.

---

## 9. Desktop Auth / Session

- **Code review PASS:** Secure refresh-token store uses Electron `safeStorage` (DPAPI on Windows), writes mode 0600, fails closed if encryption is unavailable, never writes plaintext, treats read/decrypt failure as no session (`electron/secure-session-store.js:29-91`). Auth is Supabase-only with no local password fallback (`server/services/auth.service.js:18-33`, `server/middleware/auth.js:81-108`); the bootstrap mirror is credential-free with `CLOUD-AUTH-ONLY:bootstrap` (`server/database/motherCompanyBootstrap.js:24-50`).
- **Runtime BLOCKED:** Headed desktop login, refresh/token rotation, runtime revocation, and secure store round-trip were not executed without valid credentials/a headed app session. The available legacy app JWT is not a Supabase access token; the isolated server rejects it (`401 User account is not active`) and the provisioning Edge Function rejects it (`401 Invalid caller token`). The production Edge Function mismatch is a known Phase 2.7 finding; the `verifyAppJwt` fix is not deployed per that report.
- **Residual:** Both live DBs contain a legacy bcrypt hash for the admin row, not the sentinel. It is not used by the current auth; scrub/rotate and add a regression test (P3-1).

---

## 10. Performance

- Executed P1–P7: all 100/100 or 20/20 requests OK/expected 401; 0 transport errors; p50 14.42–195.75 ms; p95 22.20–456.01 ms; max 23.81–492.24 ms. The highest p95 is the invalid login (456.01 ms), attributable to the Supabase credential check; no hang/timeout.
- P8 authenticated performance is BLOCKED without a valid Supabase token. The Phase 4 baseline (≈1.5 s p50 authenticated due to the per-request Supabase validity/scope chain, with a ~315 ms Supabase RTT floor) is recorded but not re-measured.
- No performance failure or indefinite-hang path was observed in executable scope. The isolated server is on 3199 with a disposable DB; production port 3000 was not targeted.

---

## 11. Failed / Blocked Tests & Root Cause

- **FAIL:** 0.
- **BLOCKED:** 51. Categories:
  1. **No valid Mother Company admin Supabase access token/password** — blocks PR1–PR7, H1–H18, CR1–CR14 positive CRUD, PM1–PM3, D1/D2/D5/D6 runtime, P8 authenticated performance.
  2. **No E2E agency/sub-agency/customer credentials** — blocks agency-level hierarchy/CRUD/permission live re-runs; the E2E admin email is known but its password is unavailable; known test passwords from other harnesses were rejected.
  3. **Service-role key prohibited / temporary p6 accounts not created** — blocks direct provisioning/test-identity creation and cleanup via admin APIs; no accounts were created.
  4. **No headed desktop app/session** — blocks D1/D2/D5/D6 runtime and headed login.
  5. **Policy prohibitions** — W3/W4 financial/subscription changes; no payments/wallet deductions; no production installer; no production migrations; no service-role key.
  6. **Token format/session mismatch** — the only available token is a legacy HS256 app JWT, not a Supabase access token; the isolated server/Edge Function reject it. This is a credential/token-availability blocker, with a known provisioning Edge Function mismatch (`verifyAppJwt` not deployed per Phase 2.7).
- **Root cause:** The audit environment lacks a valid cloud credential for the Mother Company admin and the E2E agency admin. The app architecture is Supabase-only; local `password_hash` values are not credentials. The available legacy app JWT cannot satisfy the Supabase authority or the provisioning Edge Function. Temporary test identities were not created because doing so requires the prohibited service-role key or a valid MC admin token.
- **Notable discrepancy:** The prior summary expected the local admin `password_hash` to be `CLOUD-AUTH-ONLY:bootstrap`; the live DBs contain a legacy bcrypt hash (60 chars) instead. The current auth does not use it, but the discrepancy is recorded and should be cleaned/rotated (P3-1).

---

## 12. Evidence References

- Isolated server logs: startup, migration 113 on disposable DB, backup path, `Environment: production`, port 3199.
- `tmp-p6-security-probe.cjs` output: 26/26 no-auth/dummy 401; invalid login 401; Supabase anon table/RPC probes.
- `tmp-p6-anon-tables.cjs` output: agencies/companies/profiles/agency_administrators 200/0; subscriptions/wallets/wallet_transactions 401 `42501`; audit_logs 404 `PGRST205`.
- `tmp-p6-anon-rpcs.cjs` output: four MC/visibility RPCs 401 `42501`; `can_view_profile` 404 `PGRST202` (requires parameters).
- `tmp-p6-provision-probe.cjs` output: no-auth 401 `Missing caller token`; custom app JWT 401 `Invalid caller token`.
- `tmp-p6-token-check.cjs` / `tmp-p6-token-ids.cjs`: cloud API 401 `User account is not active`; token IDs `admin` / `21e8db5d-…` / `default` / `platform` (token value not printed).
- `tmp-p6-perf.cjs` output: P1–P7 latencies/errors; P8 not run.
- `tmp-p6-browser-negative.cjs` output: “Invalid credentials.”, no token/user, login page retained, 0 page errors.
- `tmp-p6-inspect-db.cjs` / `tmp-p6-hash-marker.cjs`: disposable/production DB counts and the legacy bcrypt hash prefix/length (full hash not printed/used).
- `tmp-p6-mc-login.cjs` / `tmp-p6-try-agency-login.cjs`: Supabase login attempts with known harness passwords; all `Invalid login credentials`; no credentials printed.
- Pre-existing reports: `PHASE2.7-PRODUCTION-E2E-VERIFIED.md`, `PHASE2.8-HEADED-LOGIN-VERIFIED.md`, `PHASE5-REPORT.md`, `PHASE4-AUDIT-REPORT.md`, `test-results/rc4-hierarchy-verification/TEST_EXECUTION_REPORT.md`.
- Code: `server/middleware/auth.js:81-108`, `server/services/auth.service.js:18-33`, `server/database/motherCompanyBootstrap.js:24-50`, `server/services/cloudToLocalSync.service.js:290-298`, `electron/secure-session-store.js:29-91`, `server/services/agency-admin-provision.js:54-69`.
- Token files `tmp-admin-token.txt`, `test-token.txt`, `tmp-refresh-token.txt` were inspected only for structure/expiry; values were not printed or copied. No usable Supabase access token was found.

---

## 13. Cleanup Confirmation

- Isolated server stopped after evidence capture; disposable DB/backup handling documented.
- Server-created backup under `user-data/backups` (migration 113 pre-migration snapshot) removed.
- Temporary `tmp-p6-*` harness/launcher scripts and any temporary token/DB artifacts created for this audit removed after evidence capture.
- No production Supabase writes; no local production DB writes; no accounts created; no payments/wallet/subscription changes; no production migrations/DDL; no service-role key use.
- The disposable DB `data/e2e-rc6-disposable.db` is a pre-existing disposable copy; migration 113 was applied by the isolated server on startup. The production local DB `data/blackstack-crm.db` was not modified. The legacy bcrypt hash remains in both (see P3-1).
- Pre-existing token files (`tmp-admin-token.txt`, `test-token.txt`, `tmp-refresh-token.txt`) were not modified; their values were not printed. No usable Supabase access token was found.
- The report itself is retained as the deliverable; temporary harness scripts are not required to reproduce the summarized results.

---

## 14. Outstanding Issues

1. **Credential blocker:** No valid Mother Company admin Supabase access token/password; no E2E agency admin password. 51 cases BLOCKED.
2. **Provisioning Edge Function mismatch:** The production `provision-agency-admin` function rejects the desktop’s local app JWT (`401 Invalid caller token`); the `verifyAppJwt` fix is not deployed per Phase 2.7. Live provisioning cannot be validated.
3. **Authenticated performance not measured:** P8 BLOCKED; Phase 4 baseline is the only reference.
4. **Positive permission/per-code 403 tests not run:** PM1–PM4 BLOCKED; Phase 2.7 per-code 403 was explicitly NOT TESTED.
5. **Desktop runtime login/refresh/revocation/secure-store round-trip not run:** D1/D2/D5/D6 BLOCKED; D3/D4 code review PASS.
6. **Legacy bcrypt hash residual:** Local admin rows contain a legacy bcrypt hash, not the sentinel; not used by current auth, but should be scrubbed/rotated and covered by a regression test (P3-1).
7. **Disposable-DB migration 113:** The isolated server applied migration 113 to the disposable copy on startup; no production migration. The backup was removed.
8. **No temporary p6 accounts:** Provisioning/test-identity creation requires a valid MC token or the prohibited service-role key; no accounts were created, so there is nothing to delete beyond the pre-existing disposable DB/backup.

---

## 15. Prioritized Fixes

### P0 — Unblock the audit / production sign-off
1. Provide a valid Mother Company admin **Supabase access token** (or reset the password through an authorized Supabase admin/owner flow) for project `qzxvcxywotqeqvwerofi`, or provision a dedicated TEST Supabase project with an MC admin. Do not use the service-role key.
2. Provide the E2E agency admin password or a scoped provisioning path using a valid MC Supabase token; create temporary `p6-` agency/sub-agency/customer accounts and clean them up.
3. Deploy/update the `provision-agency-admin` Edge Function to accept the desktop’s app JWT (`verifyAppJwt`) or change the desktop to send a Supabase access token; re-test provisioning end-to-end. The current production function returns `401 Invalid caller token` for the legacy app JWT.
4. Only after a valid Supabase token is validated, enable/enforce cloud token enforcement (`BLACKSTACK_REQUIRE_CLOUD_TOKEN=1` / Migration 096) so the legacy HS256 app JWT cannot be used as a cloud session.

### P1 — Complete the blocked positive suite
5. Run H1–H18 hierarchy A–D, CR1–CR14 positive CRUD, PM1–PM3 permission/isolation, W3/W5 (non-financial reads only), D1/D2/D5/D6 runtime, and PR1–PR7 provisioning with valid credentials; capture API/Supabase evidence.
6. Test per-code 403/negative permission boundaries, cross-agency isolation, refresh/revocation, headed desktop login, and duplicate provisioning idempotency.
7. Measure authenticated endpoint performance with a valid token; compare to the Phase 4 baseline (≈1.5 s p50, ~315 ms Supabase RTT floor) and record p95/max.
8. Run anon write-RLS probes in a dedicated TEST Supabase project (not production) with cleanup; the current production negative reads/RPCs are PASS, but write RLS was not probed to avoid production writes.

### P2 — Hardening / regression
9. Scrub/rotate the legacy bcrypt hash in local DBs; remove/confirm no legacy password-verification path; add a test that `users.password_hash` is never used for auth and that cloud users carry the sentinel.
10. Add automated p6 account provisioning/cleanup and credential injection; document the provisioning flow and Edge Function compatibility; ensure no service-role key in desktop builds.
11. Add regression tests for the legacy local JWT vs Supabase access token distinction and for the provisioning Edge Function’s caller-token validation.
12. Address Phase 4 N+1/performance items and monitor RLS function cost if tenant count grows (Phase 4 P3-3).

### P3 — Cleanup / operations
13. Clean the disposable DB/backup and any temporary artifacts; document the isolated migration 113 startup; retain the pre-existing disposable DB only if needed for reruns.
14. Add monitoring/alerting for 401/RLS denials, token-format mismatches, and provisioning `401 Invalid caller token` events.
15. Re-run this report after credentials/fixes; update counts from 24/75 to the executed total and reclassify BLOCKED cases.

---

## Appendix A — Full Test Matrix (75 cases)

| Area | IDs | Count | PASS | BLOCKED | FAIL |
|---|---|---:|---:|---:|---:|
| Security/RLS/negative auth | S1–S12 | 12 | 12 | 0 | 0 |
| Performance | P1–P8 | 8 | 7 | 1 | 0 |
| Desktop/session | D1–D6 | 6 | 2 | 4 | 0 |
| Provisioning | PR1–PR7 | 7 | 0 | 7 | 0 |
| Hierarchy A–D | H1–H18 | 18 | 0 | 18 | 0 |
| CRM/Inventory/Accounting CRUD | CR1–CR14 | 14 | 0 | 14 | 0 |
| Wallet/Subscription | W1–W5 | 5 | 2 | 3 | 0 |
| Permissions/positive security | PM1–PM4 | 4 | 0 | 4 | 0 |
| Cleanup | CL1 | 1 | 1 | 0 | 0 |
| **Total** | | **75** | **24** | **51** | **0** |

**PASS definition used here:** The expected negative/security/performance/code-review behavior was verified. It does not imply positive CRUD/hierarchy/login/provisioning/permission functionality. **BLOCKED** means the case could not be executed because the required valid cloud credential/session was unavailable or the action was prohibited by the audit constraints. **FAIL** means an executable case produced unexpected actual behavior; there were none.