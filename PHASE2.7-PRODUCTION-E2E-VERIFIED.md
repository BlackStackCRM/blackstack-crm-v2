# PHASE 2.7 — PRODUCTION E2E VERIFIED
Date: 2026-11-30
Project: qzxvcxywotqeqvwerofi. Test records created (NOT deleted).

## A. Non-Mother-Company authorization
- mc-crud agency.create (info@braveinfotech.in, agency) -> HTTP 403 FORBIDDEN. PASS
- provision-agency-admin (same) -> HTTP 403 FORBIDDEN. PASS
- Zero writes: companies=11, agencies=2, auth.users=6, mc_admins=1 (unchanged). PASS

## B. Authorized Mother Company (admin@blackstack.local, allow-listed, 9 codes)
- Identity/allow-list: PASS (created_by = 21e8db5d-...; allow-list row active).
- 15-arg mc_create_agency: PASS (HTTP 200, created=true) with providerCompanyId
  e2e-provider-20261130231111 + providerCompanyName; agency E2E-20261130231111
  (id 3d7abe65-551f-45a6-9396-b0e78aa8f820).
- Provider company create/link: PASS (companies 11->13; provider row id
  e2e-provider-20261130231111 exists; agency.company_id row exists).
- Provider FK: PASS (orphans=0; provider_company_id references companies.id).
- Permission enforcement (allow-list): PASS (non-MC 403). Per-code 403: NOT TESTED
  (admin holds all 9 codes; would require altering the allow-list — not done).
- provision-agency-admin (new e2e-admin-20261130231111@agency.test): PASS (200,
  created=true, id 629f279f-d267-431c-8c82-c7164433d2dd, role=agency,
  agency_id=3d7abe65-..., confirmed).
- Duplicate protection: PASS (repeat -> 200 created=false, same id; auth.users 6->7 only once).

## C. Data protection
- Unique E2E ids only. Existing agencies AGY-MWCAS6ZM, SUB-Y7HVBQ05 and 11 original
  companies untouched. No deletions. PASS
- Test records created (NOT deleted): companies e2e-provider-20261130231111,
  company_3d7abe65-551f-45a6-9396-b0e78aa8f820; agency 3d7abe65-... (E2E-20261130231111)
  + status/audit rows; auth user e2e-admin-20261130231111@agency.test.

## D. Authentication protection
- Code-level regression (desktop/Second-PC/refresh): PASS (13 passed / 16 skipped / 0 failed).
- Production headed UI login (desktop + Second-PC): NOT TESTED (no headed app session in this run).
- No service-role in desktop .env: PASS (keys: JWT_SECRET, SUPABASE_URL/ANON/MC_CRUD/PROVISION, etc.).

## E. Restrictions honored
No migrations; no 095/096; no history change; no secret rotation; no unrelated changes; no installer.

## Result
A PASS; B PASS (per-code 403 NOT TESTED); C PASS; D PASS (code-level) / UI NOT TESTED.
Cleanup of test records requires SEPARATE authorization (not performed).