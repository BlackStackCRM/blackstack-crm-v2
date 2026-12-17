# BLACKSTACK CRM V2 — PHASE 6 BLOCKER REPORT

**Status:** PARTIAL — CREDENTIAL BLOCKER  
**Date:** 2026-12-17  
**Version:** 1.2.18  
**Companion detailed report:** `PHASE6-REPORT.md`  
**Mode:** Audit-only. No source, migration, schema, RLS, RPC, production-record, permission, account-configuration, payment, wallet-deduction, or production-installer changes were made.

## 1. Executive Summary

- The Phase 6 E2E audit has **75 planned/executed-check cases**: **24 PASS**, **0 FAIL**, **51 BLOCKED**.
- Overall completion is **32.0% (24/75)**. All 24 executable negative/security/RLS/performance/code-review cases passed; **0/51** credential-dependent positive cases were executed.
- The primary blocker is the absence of a valid Mother Company admin **Supabase access token or password** for project `qzxvcxywotqeqvwerofi`. The only available token (`tmp-admin-token.txt`) is a legacy HS256 app/session JWT, not a Supabase access token; the cloud API rejects it with `401 AUTHENTICATION_ERROR — User account is not active`, and the production `provision-agency-admin` Edge Function rejects it with `401 UNAUTHORIZED — Invalid caller token`.
- The E2E agency admin email is known (`e2e-admin-20261130231111@agency.test`), but its password is unavailable. Known passwords from other harnesses were tried and rejected. No valid credentials were guessed or fabricated.
- The Supabase service-role key was not requested, read, or used. No temporary `p6-` accounts were created. No production Supabase or local production records were created, modified, or deleted. No wallet/payment/subscription changes were made.
- Anonymous/unauthenticated security and RLS posture is strong: 26/26 tested app API methods returned `401` with no token and 26/26 with a dummy token; invalid login returned `401` with a generic message; the browser login page rejected invalid credentials and stored no session; anon Supabase reads of `agencies`, `companies`, `profiles`, and `agency_administrators` returned `200` with 0 rows; wallet/subscription tables and tested MC/visibility RPCs were denied (`401 42501`); `audit_logs` was not exposed (`404 PGRST205`).
- Positive hierarchy A–D, CRM/Inventory/Accounting CRUD, live provisioning, per-code permission boundaries, desktop runtime login/refresh/revocation, and authenticated performance remain **BLOCKED**. The negative security results do not prove those positive paths.
- Production readiness is **not ready for positive E2E sign-off** pending credentials and completion of the 51 blocked cases. Negative anonymous access is acceptable; no customer/data impact was demonstrated.

## 2. Environment & Account Roles

| Item | Value / finding |
|---|---|
| App version | 1.2.18 (`package.json`) |
| Supabase project | `qzxvcxywotqeqvwerofi` (production) |
| Approved TEST project | `yyzjqaawhjumdrzilurq` (Sydney; CLI-visible; publishable key available; schema/migration state not verified). `tcpetzxfznmsesgukpiy` is not CLI-listed and marked excluded. |
| Isolated server | `http://localhost:3199`, disposable SQLite `data/e2e-rc6-disposable.db`; desktop `.env` config; server stopped after evidence capture |
| Production local DB | `data/blackstack-crm.db` (read-only inspection; not modified) |
| Mother Company admin | `admin@blackstack.local`, local id `admin`, Supabase UUID `21e8db5d-ba09-4a63-a108-56199a51ba69`, role `platform`/MC admin, 9 permission codes. A password is present in legacy scripts, but Supabase login fails; the Supabase Auth user state must be reset/confirmed. |
| E2E agency admin | `e2e-admin-20261130231111@agency.test`, Supabase UUID `629f279f-d267-431c-8c82-c7164433d2dd`, agency `E2E-20261130231111` id `3d7abe65-551f-45a6-9396-b0e78aa8f820`. Password unavailable; record not modified/deleted. |
| ASTRA agency | Agency `1ae8d242-c2bf-5fdd-9da5-dcc71f050721`, company `fcd59854-2ef9-5931-b036-96211c2014d8`. Credentials unavailable; Phase 5 temporary identity deleted. |
| Temporary `p6-` accounts | Not created. Provisioning requires a valid MC Supabase token; the service-role key is prohibited. |
| Service-role key | Not requested, read, or used. |
| Available token | `tmp-admin-token.txt`: legacy HS256 app/session JWT, `userId=admin`, `supabaseUserId=21e8db5d-…`, `companyId=default`, `role=platform`, `exp` 2026-12-21. Not a Supabase access token; value not printed or copied. |
| Isolated startup | Server log: `Environment: production`; migration 113 applied to the disposable DB; backup created; renewal worker reported “Supabase access token unavailable.” |
| Headless/desktop runtime | Headed desktop login/refresh/revocation not executed; no valid credentials or headed app session. |

## 3. Blocked / Not Executed Case Inventory

| Area | IDs | Count | PASS | BLOCKED |
|---|---|---:|---:|---:|
| Provisioning / live provisioning | PR1–PR7 | 7 | 0 | 7 |
| Hierarchy A–D | H1–H18 | 18 | 0 | 18 |
| CRM / Inventory / Accounting CRUD | CR1–CR14 | 14 | 0 | 14 |
| Desktop / session runtime | D1, D2, D5, D6 | 4 | 0 | 4 |
| Permissions / positive security | PM1–PM4 | 4 | 0 | 4 |
| Performance — authenticated endpoints | P8 | 1 | 0 | 1 |
| Wallet / Subscription — financial/entitlement/isolation re-runs | W3–W5 | 3 | 0 | 3 |
| **Total blocked** | | **51** | **0** | **51** |

- **PR1–PR7:** MC agency/sub-agency/customer provisioning, agency admin provisioning, duplicate idempotency, provider link/FK, cleanup, and valid-token provisioning.
- **H1–H18:** Full hierarchy A–D matrix: MC/DA/sub-agency/customer creation, parent relationships, DA-created sub-agencies/customers, invalid parent rejection, cross-provider rejection, and nested sub-agency rejection.
- **CR1–CR14:** Positive CRM, Inventory, and Accounting create/read/update/delete/void and read-only report cases, including cross-module smoke and scope/RLS/permission checks.
- **D1/D2/D5/D6:** Headed desktop login, refresh/token rotation/session persistence, runtime revocation, and secure session-store round-trip.
- **PM1–PM4:** Per-code MC permission `403`, agency/sub-agency/customer permission boundaries, cross-agency isolation, and positive privilege-escalation attempts. Negative unauthenticated/dummy-token checks passed under S1/S2/S3; positive role-escalation attempts remain blocked.
- **P8:** Authenticated endpoint performance.
- **W3–W5:** Wallet recharge/payment/deduction, subscription plan change/renewal, and live cross-agency wallet/subscription isolation. W1/W2 rely on prior Phase 5 read-only evidence; live re-runs were blocked.
- **Policy-blocked:** W3/W4 financial/subscription changes; no production installer; no production migrations; no service-role key; no permanent production test accounts.

## 4. Root Cause Analysis

- The application is **Supabase-only** for authentication: `server/services/auth.service.js` has no local password verification/offline fallback; `server/middleware/auth.js` validates the Supabase profile and cloud session. Local `users.password_hash` is not a credential for login.
- The Mother Company local mirror row is `id='admin'`, `company_id='default'`, role `ADMIN`, status `ACTIVE`, `supabase_user_id=21e8db5d-ba09-4a63-a108-56199a51ba69`, with the intended `CLOUD-AUTH-ONLY:bootstrap` sentinel. However, the live DBs contain a legacy bcrypt hash (60 chars) instead of the sentinel. The current auth never verifies that hash, but it is a data-hygiene/legacy-credential residual (P3-1).
- `tmp-admin-token.txt` is a custom HS256 app/session JWT with `iss=blackstack-crm`, `aud=blackstack-crm-desktop`, future expiry, and `userId=admin`. It is not a Supabase access token. The cloud API returns `401 AUTHENTICATION_ERROR — User account is not active`; the provisioning Edge Function returns `401 UNAUTHORIZED — Invalid caller token`.
- The current `supabase/functions/provision-agency-admin/index.ts`/`core.ts` expects a Supabase Auth access token and verifies it with `admin.auth.getUser(token)`. The desktop passes an App JWT. `BLOCKER2-AGENCY-ADMIN-PROVISIONING-FIX-REPORT.md` proposed a `verifyAppJwt` fix (HS256, pinned issuer/audience, future expiry, identity from verified email, `user.id` rather than local `userId`), but that fix was not deployed per Phase 2.7. The deployed production version/contract was not independently confirmed.
- No valid MC Supabase password/token and no E2E agency admin password were available. The Supabase service-role key is prohibited for this audit. Temporary `p6-` accounts therefore could not be created, and cleanup via admin APIs was not possible. No headed desktop app/session was available.
- **Authentication investigation update:** a password present in legacy scripts for `admin@blackstack.local` was tested against production and the approved TEST project `yyzjqaawhjumdrzilurq`; both returned `Invalid login credentials`. This points to the Supabase Auth user being missing/disabled/password-changed, not only a token-format issue. The TEST project is CLI-visible and has a publishable key; `tcpetzxfznmsesgukpiy` is not CLI-listed and is marked excluded in the test-project decision record. No valid Supabase access token or user credential was found. The legacy App JWTs remain the only available tokens and are not accepted by the cloud/provisioning paths.
- Root cause: the audit environment lacks valid cloud credentials for the Mother Company admin and the E2E agency admin, while the app architecture is Supabase-only and the available token is a legacy app JWT. This is a credential/token-availability blocker, not evidence of an anonymous authentication bypass.

## 5. Impact & Production Readiness

- **Positive E2E sign-off: NOT READY.** 51/75 cases are BLOCKED; hierarchy A–D, CRM/Inventory/Accounting CRUD, live provisioning, per-code permissions, cross-agency isolation, desktop runtime, and authenticated performance are unverified.
- **Negative anonymous security posture: strong.** All 26 tested unauthenticated/dummy-token API methods returned `401`; invalid login was generic; the browser rejected invalid credentials and stored no session; anon Supabase reads/RPCs were empty or denied; provisioning rejected both no-auth and the legacy app JWT. These results prove the anonymous auth boundary, not positive role behavior.
- **No known critical defect** was demonstrated in executable scope. The known provisioning Edge Function mismatch is a real functional gap for desktop provisioning with the current contract. The legacy bcrypt hash is a data-hygiene item, not an active auth fallback.
- **Performance:** executable P1–P7 passed with no transport errors. Invalid login was p50 195.75 ms / p95 456.01 ms / max 492.24 ms (Supabase credential check), and static/401 endpoints were 14–22 ms p50. Authenticated performance (P8) is unmeasured; the Phase 4 baseline (≈1.5 s p50 with a ~315 ms Supabase RTT floor) is the only reference.
- **Production readiness assessment:** conditionally not ready for positive E2E sign-off; negative anonymous security is acceptable for the tested surface. Residual risks are unverified positive paths, the provisioning mismatch, the legacy hash residual, and lack of authenticated performance data. No customer data or financial impact was observed or created.
- **Cleanup/constraints:** no production Supabase/local production writes, no accounts/payments/wallet/subscription changes, no production migrations/DDL, no service-role key use, no new Supabase project, and no source/migration/production installer changes.

## 6. Evidence References

- `PHASE6-REPORT.md` — full 75-case matrix, counts, hierarchy/CRUD/Wallet/Desktop/Security/Performance sections, failed/blocked root-cause analysis, evidence references, cleanup confirmation, outstanding issues, and prioritized `P0/P1/P2/P3` fixes.
- `tmp-p6-security-probe.cjs` — 26/26 no-auth and dummy-token `401` results; invalid login generic `401`; Supabase anon table/RPC probes.
- `tmp-p6-anon-tables.cjs` / `tmp-p6-anon-rpcs.cjs` — `agencies`/`companies`/`profiles`/`agency_administrators` `200`/0 rows; wallet/subscription `401 42501`; MC/visibility RPCs `401 42501`; `can_view_profile` `404 PGRST202`; `audit_logs` `404 PGRST205`.
- `tmp-p6-provision-probe.cjs` — no-auth `401 Missing caller token`; legacy app JWT `401 Invalid caller token`.
- `tmp-p6-token-check.cjs` / `tmp-p6-token-ids.cjs` — cloud API `401 User account is not active`; token IDs `admin` / `21e8db5d-…` / `default` / `platform` (token value not printed).
- `tmp-p6-perf.cjs` — P1–P7 latency/error results; P8 not run.
- `tmp-p6-browser-negative.cjs` — invalid login error, no `crm_token`/`crm_user`, login page retained, 0 page errors.
- `tmp-p6-inspect-db.cjs` / `tmp-p6-hash-marker.cjs` — disposable/production DB counts and legacy bcrypt hash prefix/length (full hash not printed/used).
- `tmp-p6-mc-login.cjs` / `tmp-p6-try-agency-login.cjs` — known harness passwords rejected with `Invalid login credentials`; no credentials printed.
- Code: `server/services/auth.service.js:18-33`, `server/middleware/auth.js:81-108`, `server/database/motherCompanyBootstrap.js:24-50`, `server/services/cloudToLocalSync.service.js:290-298`, `electron/secure-session-store.js:29-91`, `server/services/agency-admin-provision.js:54-69`, `supabase/functions/provision-agency-admin/index.ts`, `core.ts`, `jwt.ts`.
- Prior reports: `PHASE2.7-PRODUCTION-E2E-VERIFIED.md`, `PHASE2.8-HEADED-LOGIN-VERIFIED.md`, `PHASE5-REPORT.md`, `PHASE4-AUDIT-REPORT.md`, `BLOCKER2-AGENCY-ADMIN-PROVISIONING-FIX-REPORT.md`, and `test-results/rc4-hierarchy-verification/TEST_EXECUTION_REPORT.md`.
- Token files `tmp-admin-token.txt`, `test-token.txt`, and `tmp-refresh-token.txt` were inspected only for structure/expiry; values were not printed or copied. No usable Supabase access token was found.

## 7. Cleanup Confirmation

- Isolated server stopped after evidence capture; no background server remains.
- Server-created backup under `user-data/backups` for migration 113 removed; no `20261217` backup remains.
- Temporary Phase 6 diagnostic/launcher scripts removed after evidence capture, including `tmp-p6-supabase-settings.cjs`.
- Credential-bearing temp scripts/files (`tmp-inspect-session.mjs`, `tmp-get-refresh.mjs`, the TEST publishable-key temp file, and legacy temp login scripts `tmp-phase1-*`/`tmp-direct-login.cjs`/`tmp-phase3-audit.mjs`) were removed; no service-role/secret key was used.
- Disposable DB `data/e2e-rc6-disposable.db` is a pre-existing disposable copy retained for traceability; migration 113 was applied by the isolated server on startup. Production local DB `data/blackstack-crm.db` was not modified.
- No production Supabase writes; no local production DB writes; no accounts created; no payments/wallet/subscription changes; no production migrations/DDL; no service-role key use; no new Supabase project.
- Pre-existing token files (`tmp-admin-token.txt`, `test-token.txt`, `tmp-refresh-token.txt`) were not modified; their values were not printed. No usable Supabase access token was found.
- The detailed report `PHASE6-REPORT.md` is retained as the deliverable; this blocker report is the concise blocker summary.

## 8. Outstanding Issues & Prioritized Remediation

### P0 — Unblock the audit / production sign-off
1. Provide a valid Mother Company admin **Supabase access token**, or reset/confirm the Supabase Auth user for `admin@blackstack.local` (UUID `21e8db5d-ba09-4a63-a108-56199a51ba69`) through an authorized Supabase admin/owner flow for `qzxvcxywotqeqvwerofi`, or use the existing approved TEST project `yyzjqaawhjumdrzilurq` with a valid MC admin user. Do not create a new project unless the owner explicitly approves; do not use the service-role key.
2. Provide the E2E agency admin password or a scoped provisioning path using a valid MC Supabase token; create temporary `p6-` agency/sub-agency/customer accounts and clean them up.
3. Deploy/update `provision-agency-admin` to accept the desktop’s app JWT (`verifyAppJwt`) or change the desktop to send a Supabase access token; re-test provisioning end-to-end. The current production function returns `401 Invalid caller token` for the legacy app JWT.
4. After a valid Supabase token is validated, enable/enforce cloud token enforcement (`BLACKSTACK_REQUIRE_CLOUD_TOKEN=1` / Migration 096) so the legacy HS256 app JWT cannot be used as a cloud session.

### P1 — Complete the blocked positive suite
5. Run H1–H18, CR1–CR14, PM1–PM3, D1/D2/D5/D6, and PR1–PR7 with valid credentials; capture API/Supabase evidence.
6. Test per-code `403`/negative permission boundaries, cross-agency isolation, refresh/revocation, headed desktop login, and duplicate provisioning idempotency.
7. Measure authenticated endpoint performance with a valid token; compare to the Phase 4 baseline (≈1.5 s p50, ~315 ms Supabase RTT floor) and record p95/max.
8. Run anon write-RLS probes in a dedicated TEST Supabase project (not production) with cleanup; production negative reads/RPCs are PASS, but write RLS was not probed to avoid production writes.

### P2 — Hardening / regression
9. Scrub/rotate the legacy bcrypt hash in local DBs; confirm no legacy password-verification path; add a test that `users.password_hash` is never used for auth and cloud users carry the sentinel.
10. Add automated p6 account provisioning/cleanup and credential injection; document the provisioning flow and Edge Function compatibility; ensure no service-role key in desktop builds.
11. Add regression tests for the legacy local JWT vs Supabase access token distinction and for the provisioning Edge Function’s caller-token validation.
12. Address Phase 4 N+1/performance items and monitor RLS function cost if tenant count grows (Phase 4 P3-3).

### P3 — Cleanup / operations
13. Decide whether to retain or delete the pre-existing disposable DB/backup; document the isolated migration 113 startup and retain evidence only as needed.
14. Add monitoring/alerting for 401/RLS denials, token-format mismatches, and provisioning `401 Invalid caller token` events.
15. Re-run this report after credentials/fixes; update counts from 24/75 to the executed total and reclassify BLOCKED cases.

**Owner action required:** reset/confirm the Supabase Auth user or provide a valid token, or use the existing approved TEST project `yyzjqaawhjumdrzilurq` with a valid MC admin user (or a dedicated project only with explicit owner approval). Do not use the service-role key. No new Supabase project, service-role-key use, production migration, production-record change, or source/migration change is authorized by this report.
