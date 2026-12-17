# BLACKSTACK CRM V1.2.19 — Stable Release Notes

- Version: 1.2.19
- Channel: stable
- Platform: Windows x64 (NSIS, oneClick=false, perMachine=false)
- Installer: `BlackStack-CRM-Setup-1.2.19.exe`
- Installer size: 124,560,173 bytes
- Installer SHA-256: `1450A36F2FB44540FC328149774BC79896E3A2B4C84FB376621906B3312CCB67`
- Build report: `V1.2.19-BUILD-REPORT.md`
- Build log: `V1.2.19-BUILD-LOG.txt`

## Included improvements

- **Users & Profile improvements** — profile route availability, profile/wallet UI
  fixes, and cloud-backed user administration scoping.
- **Agency account isolation** — per-agency data scoping remains enforced server-side
  (RLS and agency scoping), with scope caching that is fail-closed and invalidated on
  deactivation/logout.
- **Wallet ownership improvements** — wallet scope/eligibility corrections so a tenant
  can only act on its own wallet balance, with the atomic subscription RPC as the sole
  writer of activation/paid state.
- **Subscription payment UI fixes** — wallet pay flow recognizes the real unpaid marker
  (`payment_status = PENDING`) instead of relying on subscription status alone, fixing
  hidden pay buttons and spurious 409 responses for mixed ACTIVE/PENDING states.
- **Authentication performance improvements** — parallel account-info loading, longer
  keep-alive timeout, and cloud-backed user listing to reduce sequential round-trips.
- **Admin and accounting query optimizations** — batching/enrichment in the agency service
  and accounting/pipeline query and permission fixes.
- **Updated Agency and Sub-Agency permissions** — agencies and sub-agencies receive the
  full CRM/Inventory/Accounting/Billing capability surface; platform-only codes such as
  `settings.manage` and sub-agency management controls remain withheld. Grants widen
  capability only; data exposure remains governed by RLS/scoping.
- **CRM, Inventory and Accounting navigation access** — sidebar/route visibility aligned
  with the server-granted permissions for agency and sub-agency accounts.
- **Route permission enforcement** — unified route guard and access-denied rendering,
  plus authorizer catalog entries for previously missing verbs (leads/notes/appointments
  create/edit, notifications.edit, search.view).
- **Packaging security improvements** — databases (`*.db`, journal/WAL/SHM) are excluded
  from the packaged app, and a stray test database was removed from the source tree.
  The packaged environment contains only the publishable Supabase URL/anon key and
  non-secret bootstrap identifiers; no service-role key is shipped.
- **Windows installer verification** — NSIS x64 installer built with electron-builder
  26.18.0 / Electron 44.12.2, verified for MZ/NSIS structure, stable SHA-256, silent
  installation, installed-app version, and clean packaged contents.

## Verification summary

- Native tests: 24 pass, 0 fail, 1 documented skip (legacy local-SQLite idempotency
  fixture superseded by the Supabase RPC path).
- First-user setup: 17/17 checks passed.
- Architecture guard: 3/3 passed.
- Targeted Vitest suite: 14/14 files, 117/117 tests passed.
- Installer verification: PASS (MZ, NSIS/Nullsoft, stable SHA-256, size).
- Silent install: exit 0; installed app version 1.2.19; installed binary hash matches
  the unpacked binary; packaged contents contain no databases, `.env` files, or
  service-role key.

## Disclosed limitations

- **Phase 6 positive E2E testing remains incomplete.** Phase 6 is Partial — Credential
  Blocker: 24 PASS, 0 FAIL, 51 BLOCKED (32.0%). No valid Mother Company Supabase admin
  credential/activation was available; the 51 blocked checks were not executed.
- **51 tests remain credential-blocked** and must be completed before Phase 7.
- **Code signing is not included.** This is an unsigned build; Windows SmartScreen/
  unknown-publisher warnings are expected. A signed release requires signing credentials
  and the full release gate.
- **GUI login and data-preservation acceptance testing remain unverified** in this
  build/environment. The data-preservation acceptance test is blocked at Phase A by the
  same Mother Company Supabase `401 — User account is not active` condition; GUI launch
  smoke could not complete in the non-interactive build session.
- **No full production E2E verification is claimed.** This release is published as the
  built V1.2.19 installer, not as a fully E2E-verified production release.

## Rollback / previous release

The previous stable release `v1.2.18` remains available on GitHub with its installer,
blockmap, `stable.yml`, and `SHA256SUMS-v1.2.18.txt`. This release does not modify or
remove V1.2.18 artifacts.