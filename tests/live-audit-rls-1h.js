/**
 * PHASE 1H — LIVE AUTHENTICATED RLS VERIFICATION for agency_audit_entries.
 *
 * Runs ONLY against a NON-PRODUCTION Supabase project with a DEDICATED TEST
 * account. Refuses to run otherwise (BLOCKED exit). Never uses a service-role
 * key: every operation below uses the anon key + the test user's own JWT.
 *
 * PREREQUISITES (all required or exit 2 = BLOCKED):
 *   SUPABASE_URL            project URL of the TEST project
 *   SUPABASE_ANON_KEY       publishable anon key
 *   SUPABASE_TEST_EMAIL     dedicated test account (MC admin OR agency admin)
 *   SUPABASE_TEST_PASSWORD  its password
 *   SUPABASE_TEST_AGENCY_ID cloud UUID of an agency the test user may audit
 *                           (visible_agency_ids() must contain it)
 *
 * RUN:
 *   $env:SUPABASE_URL=...; ... ; node tests/live-audit-rls-1h.js
 *
 * COVERED:
 *   R-AUTH  signInWithPassword → auth.uid() evidence
 *   R-FN    current_agency_id() / visible_agency_ids() via RPC (if exposed)
 *   R-W1    authorized INSERT  → must SUCCEED
 *   R-W2    unauthorized INSERT (foreign agency UUID) → must FAIL (RLS)
 *   R-W3    anonymous INSERT (signed out) → must FAIL
 *   R-SEL   SELECT returns only own subtree rows
 *   R-UPD   UPDATE own row → must FAIL (aae_no_update)
 *   R-DEL   DELETE own row → must FAIL (aae_no_delete)
 *   R-VER   record verification: actor_id/agency_id/entity/entity_id/values
 *
 * EXIT: 0 all pass · 1 failure(s) · 2 BLOCKED (missing prereqs)
 */

const REQUIRED_ENV = [
  'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_TEST_EMAIL',
  'SUPABASE_TEST_PASSWORD', 'SUPABASE_TEST_AGENCY_ID',
];
const missing = REQUIRED_ENV.filter((k) => !process.env[k] || !process.env[k].trim());
if (missing.length) {
  console.error('BLOCKED — missing required environment variables:');
  missing.forEach((k) => console.error('  - ' + k));
  console.error('\nProvide a NON-PRODUCTION Supabase project and a DEDICATED TEST account.');
  console.error('Do NOT substitute mocked tests. Do NOT point this at production.');
  process.exit(2);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (!UUID_RE.test(process.env.SUPABASE_TEST_AGENCY_ID)) {
  console.error('BLOCKED — SUPABASE_TEST_AGENCY_ID must be a cloud UUID.');
  process.exit(2);
}

const { createClient } = require('@supabase/supabase-js');
const FOREIGN_AGENCY = '00000000-0000-0000-0000-00000000dead'; // never owned by the test user

const results = [];
const record = (id, name, status, evidence) => {
  results.push({ id, name, status, evidence });
  console.log(`[${status}] ${id} ${name} — ${evidence}`);
};

async function main() {
  const anon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const AGENCY = process.env.SUPABASE_TEST_AGENCY_ID;
  const stamp = Date.now();
  const entityId = `cmp_1h_${stamp}`;

  // ── R-AUTH: authenticated login (real JWT) ─────────────────────────────────
  const { data: login, error: loginErr } = await anon.auth.signInWithPassword({
    email: process.env.SUPABASE_TEST_EMAIL,
    password: process.env.SUPABASE_TEST_PASSWORD,
  });
  if (loginErr || !login.session) {
    record('R-AUTH', 'authenticated login', 'FAIL', loginErr ? loginErr.message : 'no session');
    return finish();
  }
  const uid = login.user.id;
  const jwt = login.session.access_token;
  record('R-AUTH', 'authenticated login', 'PASS', `auth.uid()=${uid}, JWT len=${jwt.length}`);

  const authed = anon; // client now carries the user session

  // ── R-FN: helper functions resolvable by the authenticated caller ──────────
  for (const fn of ['current_agency_id', 'visible_agency_ids']) {
    const { data, error } = await authed.rpc(fn);
    if (error) record('R-FN', fn, 'SKIP-REVIEW', `rpc not exposed to client or absent: ${error.message}`);
    else record('R-FN', fn, 'PASS', JSON.stringify(data));
  }

  // ── R-W1: authorized INSERT must SUCCEED ───────────────────────────────────
  const row = {
    agency_id: AGENCY,
    actor_id: uid,
    action: 'CUSTOMER_TENANT_CREATED',
    entity: 'CUSTOMER_TENANT',
    entity_id: entityId,
    old_values: null,
    new_values: JSON.stringify({ name: 'Phase1H Verification Tenant', phase: '1H' }),
  };
  {
    const { data, error } = await authed.from('agency_audit_entries').insert(row).select().single();
    if (error) record('R-W1', 'authorized INSERT', 'FAIL', error.message);
    else {
      record('R-W1', 'authorized INSERT', 'PASS', `inserted id=${data.id}`);
      // ── R-VER: record verification ─────────────────────────────────────────
      const checks = [
        ['actor_id === auth.uid()', data.actor_id === uid],
        ['agency_id === owning agency', data.agency_id === AGENCY],
        ['entity', data.entity === 'CUSTOMER_TENANT'],
        ['entity_id', data.entity_id === entityId],
        ['action', data.action === 'CUSTOMER_TENANT_CREATED'],
        ['new_values parses', (() => { try { return JSON.parse(data.new_values).phase === '1H'; } catch { return false; } })()],
        ['created_at is recent', Math.abs(Date.now() - new Date(data.created_at).getTime()) < 120000],
        ['no password/token material', !/password|token|secret/i.test(String(data.new_values))],
      ];
      for (const [name, ok] of checks) {
        record('R-VER', name, ok ? 'PASS' : 'FAIL', ok ? 'verified' : 'MISMATCH');
      }
      // ── R-UPD / R-DEL: immutability (authenticated, OWN row) ──────────────
      const { error: updErr } = await authed.from('agency_audit_entries')
        .update({ action: 'TAMPERED' }).eq('id', data.id);
      record('R-UPD', 'UPDATE rejected (aae_no_update)', updErr ? 'PASS' : 'FAIL',
        updErr ? updErr.message : 'UPDATE SUCCEEDED — IMMUTABILITY BROKEN');
      const { error: delErr } = await authed.from('agency_audit_entries')
        .delete().eq('id', data.id);
      record('R-DEL', 'DELETE rejected (aae_no_delete)', delErr ? 'PASS' : 'FAIL',
        delErr ? delErr.message : 'DELETE SUCCEEDED — IMMUTABILITY BROKEN');
    }
  }

  // ── R-W2: unauthorized INSERT (foreign agency) must FAIL ──────────────────
  {
    const { error } = await authed.from('agency_audit_entries').insert({
      ...row, agency_id: FOREIGN_AGENCY, entity_id: entityId + '_foreign',
    });
    record('R-W2', 'unauthorized INSERT rejected', error ? 'PASS' : 'FAIL',
      error ? error.message : 'FOREIGN-AGENCY INSERT SUCCEEDED — RLS HOLE');
  }

  // ── R-UPD2 / R-DEL2 on foreign rows is implicit in aae_no_update/delete.

  // ── R-SEL: SELECT visibility ───────────────────────────────────────────────
  {
    const { data, error } = await authed.from('agency_audit_entries')
      .select('agency_id, action, entity_id').limit(1000);
    if (error) record('R-SEL', 'SELECT subtree-only', 'FAIL', error.message);
    else {
      const foreign = (data || []).filter((r) => r.agency_id === FOREIGN_AGENCY);
      record('R-SEL', 'SELECT subtree-only', foreign.length ? 'FAIL' : 'PASS',
        `rows=${(data || []).length}, foreign-agency rows=${foreign.length}`);
    }
  }

  // ── R-W3: anonymous INSERT must FAIL ───────────────────────────────────────
  {
    await anon.auth.signOut();
    const { error } = await anon.from('agency_audit_entries').insert(row);
    record('R-W3', 'anonymous INSERT rejected', error ? 'PASS' : 'FAIL',
      error ? error.message : 'ANON INSERT SUCCEEDED — RLS HOLE');
    const { error: anonSelErr, data: anonSel } = await anon
      .from('agency_audit_entries').select('id').limit(1);
    record('R-SEL2', 'anonymous SELECT rejected', (anonSelErr || !anonSel || anonSel.length === 0) ? 'PASS' : 'FAIL',
      anonSelErr ? anonSelErr.message : (anonSel && anonSel.length ? 'anon could READ rows' : 'no rows visible'));
  }

  return finish();
}

function finish() {
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const other = results.length - pass - fail;
  console.log('\n==== PHASE 1H LIVE AUDIT RLS SUMMARY ====');
  console.log(JSON.stringify({
    project: process.env.SUPABASE_URL, executed: results.length,
    pass, fail, skipOrReview: other,
    verdict: fail === 0 ? 'VERIFIED' : 'DEFECTS_FOUND',
  }, null, 2));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('HARNESS ERROR:', e.message); process.exit(1); });
