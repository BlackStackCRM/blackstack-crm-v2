-- ============================================================================
-- PHASE 2.21 E — SQL-LEVEL RLS HARNESS FOR MIGRATIONS 106/107/108/109
--
-- STATUS: NOT EXECUTED. Requires a Postgres/Supabase SQL Editor session and
-- owner authorization. Run in a DISPOSABLE project, or inside the transaction
-- below (everything is rolled back at the end).
--
-- RUN AS: project owner (postgres) in the Supabase SQL Editor.
-- PRECONDITION: 090, 106, 107, 108, 109 applied.
--
-- FIXTURE NOTE
--   `profiles.user_id` has an FK to `auth.users(id)`. The fixtures use synthetic
--   UUIDs, so FK triggers are disabled for the fixture block only
--   (session_replication_role = replica, owner-only) and restored immediately.
--   The whole block is rolled back; no residue.
--
-- REQUIRED ROLES / CLAIMS
--   authenticated + request.jwt.claims = {"sub":"<uuid>"}  (RLS subject)
--   anon            (no claims)                             (deny-all checks)
--
-- 109 PARITY (Phase 2.23F B1)
--   Under 109 the caller's OWN provider company is visible even with zero agencies,
--   so MC-A now sees 5 companies (was 4). A dedicated zero-agency provider
--   (company_mc_c / uid 66666666-…) is added to assert that behaviour explicitly,
--   and a legacy-bound admin (uid 44444444-… → 'default') asserts the sentinel
--   still grants nothing.
-- ============================================================================

BEGIN;

-- ── Fixtures ────────────────────────────────────────────────────────────────
SET LOCAL session_replication_role = replica;

DO $$
DECLARE
  v_mc_a text := 'company_mc_a';
  v_mc_b text := 'company_mc_b';
  v_mc_c text := 'company_mc_c';
  v_a uuid := 'aaaaaaaa-0000-0000-0000-000000000001';
  v_b uuid := 'bbbbbbbb-0000-0000-0000-000000000002';
  v_sa uuid := 'aaaaaaaa-0000-0000-0000-00000000000a';
  v_sb uuid := 'bbbbbbbb-0000-0000-0000-00000000000b';
  v_uid_a uuid := '11111111-1111-1111-1111-111111111111';
  v_uid_sa uuid := '33333333-3333-3333-3333-333333333333';
  v_uid_b uuid := '22222222-2222-2222-2222-222222222222';
  v_uid_x uuid := '99999999-9999-9999-9999-999999999999';
  v_uid_legacy uuid := '44444444-4444-4444-4444-444444444444';
  v_uid_zero uuid := '66666666-6666-6666-6666-666666666666';
BEGIN
  INSERT INTO companies (id, name, status) VALUES
    (v_mc_a, 'MC A', 'ACTIVE'), (v_mc_b, 'MC B', 'ACTIVE'),
    (v_mc_c, 'MC C (zero agencies)', 'ACTIVE'),
    ('company_agency_a', 'Dist A', 'ACTIVE'), ('company_agency_b', 'Dist B', 'ACTIVE'),
    ('company_sub_a', 'Sub A', 'ACTIVE'), ('company_sub_b', 'Sub B', 'ACTIVE'),
    ('cmp_a1', 'Cust A1', 'ACTIVE'), ('cmp_a2', 'Cust A2', 'ACTIVE'),
    ('cmp_b1', 'Cust B1', 'ACTIVE'), ('cmp_b2', 'Cust B2', 'ACTIVE')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO agencies (id, company_id, provider_company_id, agency_code, name, status, is_active) VALUES
    (v_a, 'company_agency_a', v_mc_a, 'AGY-A', 'Dist A', 'ACTIVE', 1),
    (v_b, 'company_agency_b', v_mc_b, 'AGY-B', 'Dist B', 'ACTIVE', 1),
    (v_sa, 'company_sub_a', v_mc_a, 'SUB-A', 'Sub A', 'ACTIVE', 1),
    (v_sb, 'company_sub_b', v_mc_b, 'SUB-B', 'Sub B', 'ACTIVE', 1)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO agency_parent_relationships (child_agency_id, parent_agency_id) VALUES
    (v_sa, v_a), (v_sb, v_b) ON CONFLICT DO NOTHING;

  INSERT INTO customer_tenant_agencies (company_id, agency_id, provider_company_id) VALUES
    ('cmp_a1', v_a, v_mc_a), ('cmp_a2', v_sa, v_mc_a),
    ('cmp_b1', v_b, v_mc_b), ('cmp_b2', v_sb, v_mc_b)
  ON CONFLICT (company_id) DO NOTHING;

  INSERT INTO mother_company_admins (user_id, provider_company_id, permissions, is_active) VALUES
    (v_uid_a, v_mc_a, ARRAY['*'], true),
    (v_uid_b, v_mc_b, ARRAY['*'], true),
    (v_uid_zero, v_mc_c, ARRAY['*'], true),
    (v_uid_legacy, 'default', ARRAY['*'], true)
  ON CONFLICT (user_id) DO UPDATE SET provider_company_id = EXCLUDED.provider_company_id;

  INSERT INTO profiles (user_id, username, role, agency_id, is_active) VALUES
    (v_uid_a, 'mc-a@test', 'agency', v_a,  true),
    (v_uid_sa, 'sub-a@test', 'sub_agency', v_sa, true),
    (v_uid_b, 'mc-b@test', 'agency', v_b,  true),
    (v_uid_x, 'unknown@test', 'agency', NULL,  true)
  ON CONFLICT (user_id) DO UPDATE SET agency_id = EXCLUDED.agency_id;
END $$;

SET LOCAL session_replication_role = origin;

-- ── 1. MC-A (authenticated, allow-list provider) ───────────────────────────
SET LOCAL request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111"}';
SET LOCAL ROLE authenticated;
SELECT '1 MC-A provider' AS test, current_mc_provider_company_id() AS v;   -- expect company_mc_a
SELECT '1 MC-A agencies' AS test, count(*) AS n
  FROM agencies WHERE id IN (SELECT visible_agency_ids());                 -- expect 2
SELECT '1 MC-A companies' AS test, count(*) AS n
  FROM companies WHERE id IN (SELECT visible_company_ids());               -- expect 5 (109: + own provider)
SELECT '1b MC-A own provider visible' AS test, count(*) AS n
  FROM companies WHERE id = 'company_mc_a'
   AND id IN (SELECT visible_company_ids());                                -- expect 1 (109)
SELECT '1c MC-A cannot see MC-B provider' AS test, count(*) AS n
  FROM companies WHERE id = 'company_mc_b'
   AND id IN (SELECT visible_company_ids());                                -- expect 0
SELECT '1 MC-A customers' AS test, count(*) AS n
  FROM customer_tenant_agencies WHERE agency_id IN (SELECT visible_agency_ids()); -- expect 2
SELECT '1 MC-A cross' AS test, count(*) AS n
  FROM agencies WHERE id = 'bbbbbbbb-0000-0000-0000-000000000002';         -- expect 0
RESET ROLE;

-- ── 2. MC-B (authenticated) ────────────────────────────────────────────────
SET LOCAL request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222"}';
SET LOCAL ROLE authenticated;
SELECT '2 MC-B agencies' AS test, count(*) AS n
  FROM agencies WHERE id IN (SELECT visible_agency_ids());                 -- expect 2
SELECT '2 MC-B cross' AS test, count(*) AS n
  FROM agencies WHERE id = 'aaaaaaaa-0000-0000-0000-000000000001';         -- expect 0
RESET ROLE;

-- ── 3. Distribution A boundary (tenant seed) ───────────────────────────────
SET LOCAL request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111"}';
SET LOCAL ROLE authenticated;
SELECT '3 dist-A agencies' AS test, count(*) AS n FROM agencies;            -- 2 (A + SA)
SELECT '3 dist-A has B' AS test, count(*) AS n
  FROM agencies WHERE id = 'bbbbbbbb-0000-0000-0000-000000000002';         -- 0
RESET ROLE;

-- ── 4. Sub-Agency A boundary (own subtree only) ────────────────────────────
SET LOCAL request.jwt.claims = '{"sub":"33333333-3333-3333-3333-333333333333"}';
SET LOCAL ROLE authenticated;
SELECT '4 sub-A agencies' AS test, count(*) AS n
  FROM agencies WHERE id IN (SELECT visible_agency_ids());                 -- 1 (SA)
SELECT '4 sub-A customers' AS test, count(*) AS n
  FROM customer_tenant_agencies WHERE agency_id IN (SELECT visible_agency_ids()); -- 1 (cmp_a2)
RESET ROLE;

-- ── 5. Invalid / empty identity (no allow-list, no agency) ─────────────────
SET LOCAL request.jwt.claims = '{"sub":"99999999-9999-9999-9999-999999999999"}';
SET LOCAL ROLE authenticated;
SELECT '5 unknown provider' AS test, current_mc_provider_company_id() AS v; -- NULL
SELECT '5 unknown agencies' AS test, count(*) AS n
  FROM agencies WHERE id IN (SELECT visible_agency_ids());                 -- 0
RESET ROLE;

-- ── 6. Anonymous access denied ─────────────────────────────────────────────
SET LOCAL ROLE anon;
SELECT '6 anon agencies' AS test, count(*) AS n FROM agencies;              -- 0
SELECT '6 anon admins' AS test, count(*) AS n FROM agency_administrators;   -- 0
SELECT '6 anon users' AS test, count(*) AS n FROM agency_users;             -- 0
SELECT '6 anon roleassign' AS test, count(*) AS n FROM agency_role_assignments; -- 0
RESET ROLE;

-- ── 7. SECURITY DEFINER cannot be abused by anon ───────────────────────────
SET LOCAL ROLE anon;
SELECT '7 anon visible_agency_ids' AS test, count(*) AS n
  FROM visible_agency_ids();                                                -- 0 or permission denied
RESET ROLE;

-- ── 8. Legacy 'default' grants nothing ───────────────────────────────────────
-- Uses the legacy-bound admin (uid 44444444-…), NOT MC-A: MC-A is bound to a
-- real provider and would legitimately return company_mc_a.
SET LOCAL request.jwt.claims = '{"sub":"44444444-4444-4444-4444-444444444444"}';
SET LOCAL ROLE authenticated;
SELECT '8 legacy provider' AS test, current_mc_provider_company_id() AS v;  -- NULL for default
SELECT '8 legacy companies' AS test, count(*) AS n
  FROM companies WHERE id IN (SELECT visible_company_ids());               -- 0
RESET ROLE;

-- ── 9. Zero-agency provider visibility (109) ─────────────────────────────────
SET LOCAL request.jwt.claims = '{"sub":"66666666-6666-6666-6666-666666666666"}';
SET LOCAL ROLE authenticated;
SELECT '9 zero-agency provider' AS test, current_mc_provider_company_id() AS v; -- company_mc_c
SELECT '9 zero-agency agencies' AS test, count(*) AS n
  FROM agencies WHERE id IN (SELECT visible_agency_ids());                 -- 0
SELECT '9 zero-agency companies' AS test, count(*) AS n
  FROM companies WHERE id IN (SELECT visible_company_ids());               -- 1 (own provider only)
SELECT '9 zero-agency own visible' AS test, count(*) AS n
  FROM companies WHERE id = 'company_mc_c'
   AND id IN (SELECT visible_company_ids());                                -- 1
SELECT '9 zero-agency cross blocked' AS test, count(*) AS n
  FROM companies WHERE id IN ('company_mc_a','company_mc_b')
   AND id IN (SELECT visible_company_ids());                                -- 0
RESET ROLE;

ROLLBACK;

-- ============================================================================
-- EXPECTED
--   1: company_mc_a / 2 / 5 / 2 / 0
--   1b: 1   (109: own provider company visible)
--   1c: 0   (109: cross-provider isolation)
--   2: 2 / 0
--   3: 2 / 0
--   4: 1 / 1
--   5: NULL / 0
--   6: 0 / 0 / 0 / 0
--   7: 0 or permission denied
--   8: NULL / 0
--   9: company_mc_c / 0 / 1 / 1 / 0
-- CLEANUP: ROLLBACK removes every fixture; no residue.
-- ============================================================================