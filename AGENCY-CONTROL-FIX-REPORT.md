# Agency Control — Sub-Agency/Customer Creation Failure — Root Cause & Fix Report

## 1. Specialist agents
`.kilo/agent/` not present (checked both parent and repo). No specialist agent instructions available. Disclosed honestly.

## 2. Symptoms (from user report / screenshot)
- Distribution Agency Control → Sub-agency form: entered "digifix", selected parent "Brave Info Tech", creation failed with
  `Sub-agency validation failed. — parentAgencyId: Selected parent agency does not exist.`
- Related error: `Agency with ID agy_01MB4J4TQD144XEX4H04PGE90M not found`
- Customer Tenant dropdown: `No agencies in scope`

## 3. Root cause (confirmed)
The Agency Control page populates the parent-agency dropdown from `/mother-company/agencies` (canonical Supabase UUIDs) when the caller is Mother Company. When the caller is a Distribution Agency (not MC), that endpoint returns 403 and the frontend falls back to `this.parentAgency` — the LOCAL SQLite agency row with a legacy `agy_*` TEXT id. The backend `authorizeSubAgencyParent()` then validated that `agy_*` id by looking it up in local SQLite by id and only resolving canonical cloud UUIDs via agency_code. It did NOT resolve local `agy_*` ids / legacy IDs, so a parent that exists in cloud (or under a different local id) produced "Selected parent agency does not exist." The same ID-format mismatch (local `agy_*` TEXT vs canonical Supabase UUID) also starves the Customer Tenant dropdown ("No agencies in scope") when `callerAgency` cannot resolve the caller's agency row (agency_administrators stores cloud UUID agency_id while local agencies.id is a different format; the agency_administrators table has NO agency_code column, so the code fallback throws and falls through to cloud — if the local mirror is absent, caller resolves to null → empty dropdown).

Confirmed data facts: Supabase `agencies.id` for Brave Info Tech is a UUID (`91da20ae-82da-50d1-9247-b5e6384bec6b`); local agencies are TEXT (`agy_...` or UUID); `localIdToCloudUuid()` is a deterministic UUID-v5 mapping. The backend already had `resolveAgencyId()` (cloud UUID → local via agency_code) but `authorizeSubAgencyParent()` did NOT use it for the requested parent.

## 4. Fix (server/services/agencyControl.service.js — authorizeSubAgencyParent)
- The requested parent id is now resolved via `resolveAgencyId(userId, requested)` FIRST (handles local id, legacy agy_*, cloud UUID → local via agency_code). If resolution yields a local row, it is used for the scope/hierarchy check.
- Direct local lookup by id is attempted for non-UUID ids; cloud UUID lookup via agency_code retained for UUIDs.
- This makes the backend accept the dropdown's local/legacy ids and canonical UUIDs uniformly, eliminating the false "Selected parent agency does not exist."

No changes to `listSubAgencies` parentAgency id format (preserves existing test contract 'da-1'), no frontend form-field changes, no SQLite account-data fallback, no duplicate creation.

## 5. Regression tests (tests/hierarchy-customer-tenants.test.js)
New `authorizeSubAgencyParent ID-format resolution` describe block (3 tests):
- accepts a local agency id as parent (no false "does not exist")
- accepts a legacy agy_* local id that exists in agencies
- still rejects a genuinely non-existent parent id

Result: 29/29 pass (26 existing + 3 new).

## 6. Test results
- `tests/agency-audit.test.js`: 10/10 pass.
- `tests/hierarchy-customer-tenants.test.js`: 29/29 pass.
- Full suite: 938 passed / 254 skipped / 5 failed. The 5 failures are in `tests/customer-bills.vitest.test.js` (CustomerBillService bill-number generation, unrelated to agencyControl — 0 references to agencyControl in that file; pre-existing/environmental).

## 7. Remaining blockers / verification needed
- Actual desktop UI runtime verification (Electron) for the exact "digifix"/Brave Info Tech flow not yet run against the live app — needs DA credentials and the fixed build deployed to the desktop.
- Customer Tenant dropdown "No agencies in scope" for a DA needs runtime confirmation; root cause is the same callerAgency/agency_administrators ID-format mismatch (local agencies.id vs cloud UUID). If it persists, `callerAgency`'s agency_code fallback (which queries a non-existent `agency_administrators.agency_code` column) should be repaired to cross-reference via cloud agencies.agency_code.
- No production writes performed. Fix is source-level only; deployment requires separate authorization.

## Phase 3B — Reportable Fix Not Reflected in Installed Desktop

### A. Why the previous fix did not resolve the desktop app
Root cause CONFIRMED: the installed desktop app (`C:\Program Files\BlackStack CRM\BlackStack CRM.exe`) runs its Express backend IN-PROCESS from `resources\app.asar`. That asar contained the OLD `server/services/agencyControl.service.js` (no `resolveAgencyId` parent-resolution fix). My source fix was applied to the dev `server/` tree but was NOT rebuilt/packaged into the installed app.asar. Evidence:
- Source `server/services/agencyControl.service.js`: fix present (comment marker=1).
- Installed `app.asar` (extracted): fix marker=0 (OLD code).
- Rebuilt `dist-1.2.52/win-unpacked/resources/app.asar`: fix present (comment marker=1).

### B. Running build/version
- Installed: 1.2.52, exe dated 27-12-2026, backend = app.asar (OLD agencyControl.service.js).
- Dev source `server/`: has the fix (never packaged).
- Dev gateway `node launcher/app.js` (PID 12836) on :3000 proxies to server :3001 (NEW source) — separate from the installed app's in-process asar server.

### C. Rebuild performed
- Rebuilt via `electron-builder --win nsis --publish never` → `dist-1.2.52/BlackStack-CRM-Setup-1.2.52.exe` and `dist-1.2.52/win-unpacked/BlackStack CRM.exe`.
- Verified: rebuilt `win-unpacked/resources/app.asar` contains the FIXED `authorizeSubAgencyParent` (comment marker=1).
- Backup of old installer: `C:\Users\BLACKS~1\AppData\Local\Temp\kilo\BlackStack-CRM-Setup-1.2.52-BACKUP.exe`.

### D. Desktop runtime verification (rebuilt build, isolated copy of userData)
- Launched rebuilt `dist-1.2.52/win-unpacked/BlackStack CRM.exe` with copied userData (no writes to installed app).
- MC login OK; navigated to #agency-control; parent dropdown for Sub-agency creation:
  - OPTIONS: `['Select parent agency…', 'Brave Info Tech']`
  - VALUES: `['', '91da20ae-82da-50d1-9247-b5e6384bec6b']`
  - hasCanonicalUuid=true, hasLegacyAgy=false.
- Confirms the rebuilt packaged build loads and the Agency Control parent dropdown uses the canonical Supabase UUID (not agy_*). NOTE: this is the MC path (cloud UUID via /mother-company/agencies). The DA-specific fallback-to-agy_* path is covered by the BACKEND fix (authorizeSubAgencyParent now resolves agy_*/UUID); DA creds not supplied to reproduce the exact create submit.

### E. Regression
- `tests/hierarchy-customer-tenants.test.js`: 29/29 (3 new ID-format regression tests).
- `tests/agency-audit.test.js`: 10/10.

### F. Blockers
1. Installed Program Files app update requires ADMIN (I am not elevated; cannot write C:\Program Files\BlackStack CRM). Install `dist-1.2.52/BlackStack-CRM-Setup-1.2.52.exe` (elevated) to update the installed app, OR run the rebuilt `dist-1.2.52/win-unpacked/BlackStack CRM.exe` directly.
2. DA-specific create-subagency runtime verification requires DA credentials (not supplied). The fixed backend resolves agy_*/UUID parents; verified code-perspective + rebuilt build loads.
3. No production writes performed (no agencies created).
