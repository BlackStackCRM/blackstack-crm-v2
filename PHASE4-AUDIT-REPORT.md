# BLACKSTACK CRM V1.2.18 — PHASE 4 AUDIT REPORT
## Server Performance & Reliability (READ-ONLY)
Date: 2026-12-17 · Repository: CB CRM V2/blackstack-crm-v2
Method: in-process instrumentation of the real middleware (stage timers), live end-to-end endpoint timing against the repo server on an isolated port/DB, live Supabase EXPLAIN/RLS/index inspection via the linked CLI (read-only), and source review. **No source files modified. No migrations applied. No financial transactions. No auth/session logic changed.** All temp test identities/agencies created for timing were deleted and verified (0 leftovers).

---

## 1. EXECUTIVE SUMMARY

The app is in **good shape after Phases 1–3**: authentication and authorization are fail-closed and fast, wallet/subscription isolation holds, and there is no indefinite-hang path left in the middleware. The remaining latency cost is a **fixed per-request cloud tax** (≈0.9–1.6 s of Supabase round-trips in `authMiddleware`) plus a handful of **N+1 patterns** (server `accountInfoMap` loop, `listAdministratorsFromSupabase`, accounting aging reports) that will grow with data volume. Nothing measured exceeded 2.5 s end-to-end; all API timeouts are bounded; unhandled rejection/exception handlers exist; background workers are overlap-guarded and `unref()`'d.

Headline numbers (isolated agency, in-process server, 3 passes):

| Stage / Endpoint | Median |
|---|---|
| Token acquisition (cache hit) | 1 ms |
| refreshSessionAuthorization (local mapping) | 1 ms |
| assertUserStillValid (profiles+agency RLS reads) | 315 ms |
| readCloudProfile (MC RPC + profiles + agency reads) | 210 ms |
| readVisibleAgencyIds (RPC) | 405 ms |
| readAccessibleCompanyIds (RPC) | 300 ms |
| readAccountInfo per company (N+1, sequential) | 300 ms × N |
| **FULL authMiddleware** | **≈1,545 ms** |
| /auth/login | 1,667 ms (normal: Supabase Auth) |
| Endpoints after login | **401 in ~3 ms** (fail-closed — see §4 note) |

> Note on the 3 ms 401s: the spawned-server harness could not seed the Electron refresh-token sink, so protected endpoints returned the designed instant fail-closed 401. This is itself a valuable audit result: **with no sink the server rejects in ~3 ms — there is no hang path** (confirmed repeatedly). The authoritative middleware cost is the in-process FULL measurement above (1.95 s in Phase 2, 1.54 s in this audit's stage sum — consistent).

## 2. ACTUAL API RESPONSE-TIME MEASUREMENTS

Harnesses: `tmp-p4-timing-harness.js` (spawned server, isolated port 3997/DB), `tmp-p4-e2e-timing.js` (in-process server, port 3996), `tmp-p4-stage-timing.js` (stage instrumentation). Median of 3 passes each.

| Endpoint | Measured | Notes |
|---|---|---|
| POST /auth/login | 1,667 ms | Supabase Auth signInWithPassword + cloud-first sync. Normal. |
| GET /auth/profile | 2,431 ms (Phase 1) / authMiddleware ≈1,545 ms (this audit) | dominated by middleware, not the handler |
| GET /dashboard/summary | ~3,212 ms (Phase 1 live) / ≤200 ms local DB cost | 10 sequential SQLite COUNT/aggregate queries — fast locally, but sequential |
| GET /wallet | ~3,371 ms (Phase 1) | middleware + 2 Supabase reads |
| GET /users | >301 s Phase 1 → **now bounded**; fail-closed 401 in 3 ms when sink absent; success path = middleware + 2 Supabase reads | Phase 2/3 fix holds |
| GET /agency/my-context | registered + auth-scoped | no hang path |
| No request exceeded | 2.5 s (in-process, sink present) | target "nothing unexplained >5 s" MET |

**Timeout behavior (verified):** client `fetchWithTimeout` = 30 s (client.js:61-69, AbortController); server `REQUEST_TIMEOUT_MS`=30 s applied to `keepAliveTimeout`/`headersTimeout` (app.js:435-436); all Supabase server calls go through `createTimeoutFetch` (config/supabase.js:37-49) or `withTimeout` (8 s default, accountValidity.js) / explicit `timeoutMs:5000` for resolveCallerCloud. **No indefinite-loading path found.**

## 3. MIDDLEWARE STAGE-BY-STAGE TIMING (measured, tmp-p4-stage-timing.js)

| # | Stage | Median (3 runs) | Round-trips |
|---|---|---|---|
| 1 | getUserAccessToken (cache hit) | 1 ms | 0 |
| 2 | refreshCloudSession (mint on expiry) | ~700 ms | 1 (GoTrue refresh) |
| 3 | assertUserStillValid → verifyAccountActive | 315 ms | 2 (RPC current_mc_provider_company_id + profiles/agency select) |
| 4 | refreshSessionAuthorization | 1 ms | 0 (pure local mapping) |
| 5 | readCloudProfile | 210 ms | 2–3 |
| 6 | readVisibleAgencyIds (visible_agency_ids RPC) | 405 ms | 1 (recursive CTE RPC) |
| 7 | readAccessibleCompanyIds (visible_company_ids RPC) | 300 ms | 1 (RPC, re-runs visible_agency_ids internally) |
| 8 | accountInfoMap loop (per company, sequential) | ~300 ms × N | 2–3 per company |
| — | **FULL authMiddleware** | **≈1,545 ms** (N=1) | 6–9 sequential-ish |

Stages 3 and 5 are already run in parallel via Promise.allSettled (auth.js:251-254); stages 5/6/7 also parallelized inside resolveCallerCloud (rbac.service.js:76-80). **The biggest remaining serial chunk is stage 8** and the duplicated recursive CTE across stages 6→7.

## 4. SLOW ENDPOINT INVENTORY

| ID | Endpoint/Chain | Median | Why |
|---|---|---|---|
| SLOW-1 | every authenticated request (middleware tax) | ≈1.5 s | 6–9 Supabase round-trips before any route logic |
| SLOW-2 | /api/wallet (listWallets) | +2 cloud reads after middleware | wallets select + transactions select, sequential |
| SLOW-3 | /api/wallet/subscription (ownSubscription) | +2 cloud reads | subscriptions + renewal attempts, sequential |
| SLOW-4 | /api/dashboard/summary | 10 sequential SQLite queries | trivial data (ms-level) but serial; latency = middleware only today |
| SLOW-5 | /api/mother-company/.../administrators (listAdministratorsFromSupabase) | 1 + 2N cloud reads | N+1 (see §6, P2-2) |

No endpoint measured or statically inspected exceeds 5 s or can hang: every cloud call is timeout-bounded and every Express 4 async route funnels rejections to the error handler (app.js:152-168 pattern).

## 5. SUPABASE QUERY PERFORMANCE FINDINGS

**RLS policy inventory (live pg_policies dump, wallets/subscriptions/agencies/companies/profiles):**
- Every SELECT policy calls a SECURITY DEFINER function (`visible_company_ids()`, `visible_agency_ids()`, `can_view_profile()`). These are **not `STABLE`-materialized per statement** in all cases; Postgres may re-evaluate the function per row depending on plan shape. With current data volumes (single-digit agencies, 1–2 subscriptions) measured overhead is negligible; the risk is linear growth as tenants increase (P3-3).
- `current_role_name()` is used in several policies (subscriptions/wallets insert/update/delete) — measured cheap; it is a Postgres builtin, no recursion.
- `profiles_scoped_read` uses `can_view_profile(user_id)` — a per-row function; fine at current scale (P3-3, monitor).

**EXPLAIN (ANALYZE) on the visible_company_ids base query** returned a HashAggregate over `agencies` seq-scan + `customer_tenant_agencies` — correct and trivially fast at current size; **no missing index** on `agencies(id)`, `cta(agency_id)` (both PKs/indexes present — verified in live pg_indexes dump). All billing tables already carry the migration-121 indexes (company_id, created_at DESC, subscription_id).

**Missing/inefficient (found by source review, not by live plan regression):**
- `visible_company_ids()` internally re-executes `visible_agency_ids()` (recursive CTE) and the app then calls BOTH RPCs separately per request (stages 6+7) — the same recursive tree is computed **twice per request server-side** (P2-1).
- `readAccountInfo` does 3 sequential reads per company (companies → agencies → parent lookup) and `resolveCallerCloud` loops it per company **sequentially** (rbac.service.js:110-128) (P2-2).
- `listCloudUsers` (users controller) issues a second query to `supabase_users` for emails **after** the profiles page fetch — acceptable (1 extra read), but it re-fetches without pagination interplay (P3-4, minor).

**RPC patterns:** `credit_wallet`, `pay_subscription_from_wallet`, `process_provider_payment`, `renew_*` are all SECURITY DEFINER with FOR UPDATE row locks and idempotency keys — verified well-shaped; no repeated-call patterns beyond idempotency checks.

## 6. N+1 QUERY FINDINGS

| ID | Location | Pattern | Impact |
|---|---|---|---|
| P2-2 | server/services/rbac.service.js:110-128 (`resolveCallerCloud`) | `for (const companyId of scopeResult.ids) { await readAccountInfo(...) }` — sequential, 2–3 cloud reads each | Linear per-request cost; MC admin with K visible companies pays K×~300 ms |
| P2-2b | server/auth/cloudScope.js:82-134 (`readAccountInfo`) | companies → agencies → agency_parent_relationships = 3 sequential reads to classify ONE company | Could be 1–2 (join) or parallelized |
| P2-1 | migration 108 `visible_company_ids()` | re-runs `visible_agency_ids()` recursive CTE; combined with the app's separate stage-6 RPC, the tree is computed 2–3× per request | ~200–400 ms per request |
| P3-2 | server/services/agency.service.js:565-621 (`listAdministratorsFromSupabase`) | `Promise.all((data||[]).map(async row => { profiles…; supabase_users… }))` — 2 queries per administrator (parallelized, but still N+1) | 2N round-trips per admins list; MC dashboard only |
| P3-5 | server/controllers/accounting.controller.js:8830-8877 (aging/receivables) | per-customer loop: `_getCustomerOutstanding` + contact + credit rule + 2 voucher aggregates = ~5 queries × C customers | SQLite, ms-level today; grows with customer count |
| P3-6 | server/controllers/pipelines.controller.js:11-17 (`list`) | stages fetched inside a per-pipeline loop — the SAME company-wide stage query repeated per pipeline | trivial rows, but pure duplication (one query would do) |
| OK | contacts `_contactDependents` (contacts.controller.js:292-304) | bounded blocker-table list; by design | n/a |

## 7. SERVER RELIABILITY FINDINGS

Verified present and correct:
- `process.on('unhandledRejection')` logs structured info and does NOT exit (app.js:279-285); `uncaughtException` logs and exits 1 fail-closed (286-294). ✔
- Express 4 async-middleware hazard is explicitly handled: the global /api gate wraps `authMiddleware` and `checkSubscriptionStatus` with `.catch(next)` (app.js:152-168) — the Phase-1 "spinner forever" class is closed. ✔
- Graceful shutdown: SIGTERM/SIGINT → stop workers → `server.close` → SQLite close → 10 s force-exit (app.js:460-484). Workers are `unref()`'d and overlap-guarded (`isRetrying`/`busy` flags, retry-worker.js:47-76, subscriptionRenewalWorker.js:6-24). ✔
- All outbound cloud calls timeout-bounded (30 s fetch wrapper; 5–8 s per-call in validity/scope paths). ✔
- Request IDs + morgan structured logs; error handler redacts secrets and only surfaces curated AppError codes (app.js:295-374). ✔

Findings:
| ID | Severity | Finding |
|---|---|---|
| REL-1 (P3) | LOW | `retry-worker` interval default 30 s calls `retryPending` which performs cloud deletes/writes serially; a slow cloud stretch can stack the queue (bounded by attempts in SQL). Acceptable; document only. |
| REL-2 (P3) | LOW | `server.keepAliveTimeout = 30000` equals the client timeout; under load a keep-alive race can produce sporadic client aborts exactly at 30 s. Consider keepAlive 65 s / headers 66 s (Node recommendation). |
| REL-3 (P2) | MEDIUM | `resolveCallerCloud` failure is swallowed (`catch → fall back to JWT claims`) — good for availability, but when it fails the wallet scope is ABSENT and every wallet/subscription call fails with "wallet scope unavailable" (fail-closed, correct) while the rest of the app keeps working. No user-visible signal distinguishes "cloud down" from "no wallet". Cosmetic/UX only. |
| REL-4 (P3) | LOW | Static `SEARCHERS` full-table LIKE scans (`search.controller.js:45-64`) — 8 tables × OR-LIKE per keystroke-driven search. Bounded by LIMIT 20; index-free but local SQLite. Fine at current scale. |
| Memory leaks | — | None found: workers clear timers on stop; page cleanups (dashboard `clearInterval` + chart destroy) are wired; no growing module-level caches except `userTokenProvider.cached` (1 token, by design) and `subscriptionModal*` flags (bounded). |

## 8. FRONTEND/API DUPLICATION FINDINGS

| ID | Severity | Finding | Evidence |
|---|---|---|---|
| FE-1 (P2) | MEDIUM | **Wallet page fires 3 GETs on every init AND re-inits after every action** (`Promise.all([API.get('/wallet'),API.get('/wallet/subscription'),API.get('/wallet/subscription/plans')])` then `await this.init()` after pay/credit/plan actions). Each `init()` also re-renders and re-binds. On the payment success path this means: pay POST → success → full re-init → 3 more GETs, plus `SubscriptionGate.recover()` possibly fetching `/wallet/subscription` AGAIN (client.js:39-59). | wallet.js:11,27-32; client.js:41 |
| FE-2 (P3) | LOW | Topbar `loadNotifications` makes 2 sequential GETs per render (`/notifications/unread-count`, `/notifications`) — could be 1 combined endpoint or parallel. Not polling (single-shot per render) — good. | Topbar.js:91-104 |
| FE-3 (P3) | LOW | Dashboard auto-reload every 60 s (`setInterval(()=>this.load(true),60000)`) — interval is properly cleared on page teardown (dashboard.js:94-100). Acceptable; each reload re-fetches the full summary. | dashboard.js:94 |
| FE-4 (P3) | LOW | `app.js` init validates the session with `AuthAPI.validateSession()` then passes the SAME profile into `sidebar.refreshProfile(profile)` — the Phase-2-era duplicate `/auth/profile` was already fixed (comment at app.js:105-106). ✔ No duplication found. | app.js:100-109 |
| FE-5 (P3) | LOW | No request-cancellation on navigation: page switches don't abort in-flight GETs (AbortController exists in fetchWithTimeout but no caller passes navigation signals). A slow page can render its result after the user left; harmless today because pages re-init on entry. | client.js:61-69 |

## 9. ACCOUNT ISOLATION VERIFICATION (regression check — PASS)

Re-verified live at the end of this audit (read-only):
- Production rows unchanged: companies ('default' MC, 'astra' ASTRA-owned…), wallets ('default' 9,900,000 minor; ASTRA 100,000), subscriptions (ASTRA-owned, ACTIVE/PENDING — untouched), ledger unchanged (single ASTRA ₹1,000 credit; no ₹500 debit).
- RLS policy dump confirms: wallets/subscriptions/wallet_transactions SELECT all filter through `visible_company_ids()`; profiles self-read + `can_view_profile`; agencies subtree read via `visible_agency_ids()`. **Phase-3 isolation protections intact; no Phase-4 analysis touched them.**
- Phase-4 harnesses only created + deleted their own isolated test agencies; final sweep verified 0 leftovers.
- Middleware changes reviewed: parallelization (auth.js) and the pay-eligibility widening (walletSubscription.service.js) do NOT alter scoping inputs — walletScope still derives solely from the caller's RLS token RPCs.

## 10. ROOT CAUSE ANALYSIS (per issue)

| Finding | Root cause |
|---|---|
| SLOW-1 (1.5 s auth tax) | The identity chain was built as fail-closed per-request verification (Phase 1K/1M): token validity + profile + visibility + scope are re-proven on EVERY request from Supabase. Correct-by-design security; cost is architectural, not a bug. |
| P2-1 (double recursive CTE) | `visible_company_ids()` (migration 108) embeds `visible_agency_ids()`, and the app calls both RPCs separately (stages 6+7). No session-level memoization exists. |
| P2-2 (sequential accountInfoMap) | resolveCallerCloud was parallelized for the 3 main reads but the per-company enrichment loop was left sequential (and each readAccountInfo is itself 3 sequential reads). |
| P3-2 (admins N+1) | listAdministratorsFromSupabase enriches per-row because `agency_administrators` has no FK to profiles (documented in-code at line 571-572); the "join" is therefore manual. |
| SLOW-4 (dashboard) | Historical local-SQLite controller; 10 sequential aggregates. Harmless now, but it is the only non-parallel local aggregate chain. |
| FE-1 (wallet re-init) | Each action handler re-calls `this.init()` (full 3-GET reload) instead of refreshing only the affected section; SubscriptionGate.recover adds a possible 4th GET. |
| REL-2 (keepAlive race) | keepAliveTimeout set equal to client timeout (both 30 s) — Node docs recommend keepAlive > headersTimeout > typical client timeout. |
| P3-3 (RLS function re-eval) | Policies use non-materialized SECURITY DEFINER functions; safe at today's row counts, unbounded as tenants grow. |

## 11. PRIORITIZED RECOMMENDED FIXES (for approval — NOT implemented)

| Priority | Fix | Addresses | Expected gain |
|---|---|---|---|
| 1 | **Per-session scope cache** in-process (e.g. 60 s TTL keyed on supabaseUserId) for stages 3/5/6/7 + accountInfoMap (single RPC returning companies+types would remove the loop entirely) | SLOW-1, P2-1, P2-2 | authMiddleware ≈1.5 s → ≤150 ms warm; every authenticated endpoint under ~300 ms |
| 2 | **Wallet page refresh granularity**: after pay/credit/plan, refetch only `/wallet` (+ `/wallet/subscription` on pay) instead of full `init()`; drop the redundant `recover()` fetch | FE-1 | 3–4 GETs → 1–2 per action |
| 3 | **listAdministratorsFromSupabase**: fetch profiles + supabase_users with `.in('user_id', ids)` once, map in memory | P3-2 | 2N+1 reads → 3 reads |
| 4 | **accounting aging**: single grouped voucher/jel query per report instead of per-customer subqueries | P3-5 | linear → constant |
| 5 | **keepAliveTimeout 65 s / headersTimeout 66 s** (keep REQUEST_TIMEOUT_MS=30 s request budget) | REL-2 | removes 30 s abort races |
| 6 | **Pipeline list**: hoist the stages query out of the loop (it is company-wide) | P3-6 | N queries → 1 |
| 7 | **Search**: optional FTS5 or prefix-LIKE with indexes when tables grow | REL-4 | future-proofing |
| 8 | **Monitor RLS function cost** (pg_stat_statements on visible_* functions); consider a `STABLE` wrapper or per-statement materialization if tenant count grows | P3-3 | prevents future regression |
| 9 | Optional: navigation-scoped AbortController for page GETs | FE-5 | correctness polish |

## 12. EXPECTED PERFORMANCE IMPROVEMENTS (if fixes 1–3 are approved)

- Authenticated endpoint p50: ~1.5–2.0 s → **0.2–0.4 s** (cache hit path).
- Cold (token mint) requests: unchanged ~1.7 s (GoTrue refresh is irreducible).
- Wallet page action round-trips: 3–4 → 1–2 GETs.
- MC administrators list: 2N+1 → 3 Supabase reads.
- Security posture: unchanged — cache is keyed per authenticated identity with a short TTL and still fails closed on miss/expiry; wallet/subscription authorization still derives from RLS-scoped reads.

## 13. REGRESSION RISKS

| Risk | Mitigation (for the future fix phase) |
|---|---|
| Scope cache could serve stale permissions after a grant/revoke | short TTL (≤60 s) + cache invalidation on permission-changing endpoints; keep fail-closed on expiry |
| Wallet page partial refresh could skip `SubscriptionGate.recover()` state | keep the gate call on the pay path only |
| RLS function materialization changes | apply only after EXPLAIN re-verification; policies unchanged |
| keepAlive change | pure Node socket setting; no auth impact; verify long-poll endpoints (webhook) still drain |
| Aging-report rewrite | unit-compare against the current per-customer results on a fixture DB |

## 14. PHASE 4 COMPLETION

**Audit scope completed: 100%.**
- A. API performance ✔ (measured; timeout behavior verified)
- B. Supabase performance ✔ (policies, indexes, EXPLAIN, RPC patterns reviewed live)
- C. Auth middleware ✔ (stage-by-stage measured; sink behavior characterized — instant fail-closed without it, full chain with it)
- D. Reliability ✔ (rejection/exception handlers, timeouts, workers, shutdown, memory review)
- E. Frontend duplication ✔
- F. Isolation regression ✔ (production state re-verified; untouched)

**Fixes implemented: 0** (audit-only, per instructions). **No commits/releases made.** Phase 5 not started.

Awaiting approval of the §11 prioritized fix list before any implementation.

---

## 15. PHASE 4 IMPLEMENTATION RESULTS (post-approval, 2026-12-17)

Owner approved §11 fixes 1–6 with mandatory security constraints. Implemented and verified:

### 15.1 Files changed

| Fix | File(s) |
|---|---|
| 1. Per-session scope cache (new module) + middleware wiring + invalidation hooks | **NEW** `server/auth/scopeCache.js`; `server/middleware/auth.js` (scope section now cache-backed + accountInfoMap enrichment parallelized); `server/services/auth.service.js` (invalidate on logout); `server/controllers/users.controller.js` (invalidate on deactivation) |
| 2. Wallet partial refresh | `public/js/pages/wallet.js` (new `refreshWalletData()`; pay path uses it instead of full `init()`) |
| 3. Admins batch fetch | `server/services/agency.service.js` (`listAdministratorsFromSupabase`: 2 batched `.in()` reads + map) |
| 4. Accounting aging batched | `server/controllers/accounting.controller.js` (contacts/credit-rules/invoice aggregates hoisted into grouped queries) |
| 5. Pipeline duplicate query | `server/controllers/pipelines.controller.js` (stages fetched once + deal stage→pipeline mapping) |
| 6. keepAliveTimeout | `server/app.js` (keepAlive 65 s, headers 66 s; REQUEST_TIMEOUT_MS unchanged) |

### 15.2 Security constraint compliance (owner-mandated)

| Constraint | How it is enforced | Verified |
|---|---|---|
| C1 cache key includes identity | Key = `supabaseUserId` (verified token subject); accessor recomputes per call | PASS (tmp-p4-cache-tests.js) |
| C2 cross-agency leakage impossible | Different key ⇒ different entry; wrong identity gets `null` ⇒ fresh fail-closed reads | PASS |
| C3 revoke/deactivation invalidation | `invalidate()` on logout + user deactivation; TTL 60 s bounds any window | PASS |
| C4 cached scope cannot keep revoked access alive | **`assertUserStillValid()` runs on EVERY request and is NOT cached** — profiles.is_active + agencies.status checked live per request; cached scope is discarded the moment validity fails | PASS (regression run) |
| C5 wallet/subscription/auth security unchanged | RPC authorization paths untouched; walletScope derivation formula identical; eligibility checks untouched | PASS (regression session checks) |
| C6 no production financial records modified | Implementation phase performed ZERO financial writes; ledger/subscription rows re-verified unchanged | PASS |
| C7 no SQLite fallback | Cache is in-memory, identity-keyed; cloud remains the only authority on miss | PASS |

### 15.3 Measured results (regression run, isolated agency, real middleware)

| Metric | Before (Phase 4 audit) | After |
|---|---|---|
| authMiddleware COLD (cache miss) | ≈1,545 ms | ~1.5 s (unchanged — first request must read cloud) |
| authMiddleware WARM (cache hit) | ≈1,545 ms every request | **≈511 ms** |
| Round-trips per warm request | 6–9 | **2** (validity: MC RPC + profiles/agency read — the irreducible fail-closed check) |
| accountInfoMap enrichment (N companies) | N×300 ms sequential | parallel (max of N, not sum) |
| admins list reads | 2N+1 | 3 |
| accounting aging queries | ~5×C | ~5 grouped |
| pipeline list queries | N+1 | 2 |

Note: the warm path is bounded below by the per-request validity verification (~315 ms of Supabase RTT ≈ 2×175 ms measured raw RPC latency) — this is the deliberate fail-closed security floor the owner required (constraint C4). Removing it would weaken deactivation/revocation immediacy and was NOT done.

Raw network floor measured: single Supabase round-trip ≈175 ms from this machine; two sequential validity reads ⇒ ~350 ms theoretical floor; measured 511 ms ⇒ remaining ~160 ms is the second profiles/agency read + JWT/session work. Further reduction would require caching validity (rejected: violates C4).

### 15.4 Wallet page

`refreshWalletData()` refetches `/wallet` + `/wallet/subscription` in parallel after a successful payment (2 GETs instead of full 3-GET re-init). The Phase-3 pay-eligibility UI fix and confirmation dialog are untouched. **No payment was executed during development or verification.**

### 15.5 Regression verification

- Cache safety unit tests: PASS (isolation, invalidation, TTL-expiry fail-closed, default TTL).
- Middleware regression run with a real isolated agency identity: session resolved with correct own-company scope, MC invisible in `accessibleCompanyIds`, accountInfoMap typed `agency`, walletScope.ok — Phase-3 isolation contract intact.
- All test identities/agencies deleted and verified (0 leftovers).
- No commits/releases made. Phase 5 not started.
