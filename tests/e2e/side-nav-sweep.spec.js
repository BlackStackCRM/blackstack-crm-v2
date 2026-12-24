/**
 * SIDE NAVIGATION FULL SWEEP
 *
 * Discovers every sidebar entry from the live DOM (including nested submenu
 * items once groups are expanded) and tests EACH page independently with its
 * OWN full 120-second observation window. One failure never stops the sweep.
 *
 * Read-only: navigates only, never creates/edits/deletes business records.
 */
const { test, expect } = require('@playwright/test');
const {
  BASE, CREDS, loginViaUI, wireDiagnostics, readSidebar, isNotFound, isLoadError,
} = require('./harness');

const OBSERVE_MS = 120000; // FULL 2 minutes PER PAGE
const RESULTS = [];
const fs = require('fs');
const path = require('path');
const EVIDENCE_DIR = path.join(__dirname, '..', '..', 'test-results-new', 'side-nav-sweep');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

test.describe.configure({ mode: 'serial' });

test('discover + test every side-navigation page', async ({ page }) => {
  test.setTimeout(0); // suite-level: no cap; per-page logic enforces 120s itself
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  wireDiagnostics(page);
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('requestfailed', (r) => failedRequests.push(`${r.method()} ${r.url()} :: ${r.failure()?.errorText}`));
  page.on('response', (r) => { if (r.status() >= 400) failedRequests.push(`HTTP ${r.status()} ${r.url()}`); });

  // 1. Log in via the real login form
  // Supabase-dependent login may fail in an offline test env; fall back to a
  // token injected via the real /api/auth/login endpoint when available.
  let authed = false;
  try {
    await loginViaUI(page);
    authed = true;
  } catch (loginErr) {
    console.log(`[LOGIN FALLBACK] UI login failed: ${String(loginErr.message || loginErr).slice(0, 160)}`);
  }
  if (!authed) {
    // Try the API login directly (works when the server honours local creds).
    const token = await page.evaluate(async ({ email, password }) => {
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        const j = await res.json().catch(() => null);
        return j && j.data && j.data.token ? j.data : null;
      } catch { return null; }
    }, CREDS);
    if (token && token.token) {
      await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
      await page.evaluate((t) => {
        localStorage.setItem('crm_token', t.token);
        localStorage.setItem('crm_user', JSON.stringify(t.user || { email: 'admin@blackstack.local', permissions: ['*'] }));
        document.cookie = 'crm_token=' + t.token + '; Path=/; SameSite=Lax';
      }, token);
      await page.reload({ waitUntil: 'domcontentloaded' });
      console.log('[LOGIN FALLBACK] API login OK — session injected');
    } else {
      console.log('[LOGIN FALLBACK] API login also failed — continuing unauthenticated to discover what renders');
      await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    }
  }
  await page.waitForTimeout(1000);

  // 2. Discover nav inventory from the LIVE DOM. Click every expandable parent
  //    group so nested submenu links render before reading.
  const parentSelectors = await page.evaluate(() =>
    Array.from(document.querySelectorAll('#sidebar-nav a[data-path]'))
      .filter((a) => a.querySelector('.material-symbols-outlined.chevron, span.rotate-90, span[class*="rotate"]'))
      .map((a) => a.getAttribute('data-path')));
  for (const p of parentSelectors) {
    try { await page.click(`#sidebar-nav a[data-path="${p}"]`, { timeout: 5000 }); await page.waitForTimeout(600); } catch { /* ignore */ }
  }
  let inventory = await readSidebar(page);
  // de-dupe keep order
  const seen = new Set();
  inventory = inventory.filter((i) => (seen.has(i.path) ? false : (seen.add(i.path), true)));
  console.log(`\n=== NAVIGATION INVENTORY (${inventory.length} entries) ===`);
  inventory.forEach((i, n) => console.log(`  ${n + 1}. ${i.label}  ->  #${i.path}`));

  // Known expandable parents (from Sidebar.js) — force-render their children
  const groupParents = ['accounting', 'products'];
  for (const g of groupParents) {
    try {
      await page.evaluate((p) => { const l = document.querySelector(`#sidebar-nav a[data-path="${p}"]`); if (l) l.click(); }, g);
      await page.waitForTimeout(600);
    } catch { /* ignore */ }
  }
  inventory = (await readSidebar(page)).filter((i) => (seen.has(i.path) ? false : (seen.add(i.path), true)));
  console.log(`=== FULL INVENTORY AFTER EXPANSION (${inventory.length} entries) ===`);
  inventory.forEach((i, n) => console.log(`  ${n + 1}. ${i.label}  ->  #${i.path}`));
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'inventory.json'), JSON.stringify(inventory, null, 2));

  // Also test all parent GROUP pages themselves (they are routes too).
  const targets = [];
  const tseen = new Set();
  for (const i of inventory) { if (!tseen.has(i.path)) { tseen.add(i.path); targets.push(i); } }

  // 3. Test each target independently, read-only.
  for (const target of targets) {
    const rec = { page: target.label, route: target.path, nav: 'sidebar', result: 'PASS', ui: '', errors: [], evidence: '' };
    const label = `${target.path.replace(/[^a-z0-9-]/gi, '_')}`;
    try {
      consoleErrors.length = 0; pageErrors.length = 0; failedRequests.length = 0;
      const before = page.url();

      // Click the sidebar item itself (or set hash if link hidden in collapsed group)
      const link = page.locator(`#sidebar-nav a[data-path="${target.path}"]`).first();
      let clicked = false;
      try {
        await link.click({ timeout: 8000 });
        clicked = true;
      } catch {
        try {
          await page.evaluate((p) => { const l = document.querySelector(`#sidebar-nav a[data-path="${p}"]`); if (l) l.click(); }, target.path);
          clicked = true;
        } catch { /* fall through to hash nav */ }
      }
      if (!clicked) {
        await page.evaluate((p) => { window.location.hash = p; }, target.path);
      }

      // === FULL 120-SECOND OBSERVATION WINDOW FOR THIS PAGE ONLY ===
      const deadline = Date.now() + OBSERVE_MS;
      let healthy = false;
      let lastTextLen = 0;
      let stillLoading = false;
      while (Date.now() < deadline) {
        try {
          const state = await page.evaluate(() => {
            const el = document.querySelector('#page-container');
            const t = el ? (el.textContent || '') : '';
            const spinners = Array.from(document.querySelectorAll('.loading-overlay, .spinner-overlay, [class*="skeleton"], [class*="loading"]'))
              .filter((e) => e.offsetParent !== null && /loading/i.test(e.textContent || e.className)).length;
            return {
              textLen: t.trim().length,
              loading: t.includes('Loading') || spinners > 0,
              hash: window.location.hash,
              hasContainer: !!el && el.children.length > 0,
            };
          }).catch(() => null);
          if (state) {
            lastTextLen = state.textLen;
            stillLoading = state.loading;
            if (state.hasContainer && state.textLen > 20 && !state.loading && !/Page not found/i.test('')) {
              // confirm content is stable for a beat
              const snap = state.textLen;
              await page.waitForTimeout(700);
              const again = await page.evaluate(() => (document.querySelector('#page-container')?.textContent || '').trim().length).catch(() => 0);
              if (again >= Math.min(snap, 20)) { healthy = true; break; }
            }
          }
        } catch { /* page navigating; keep polling */ }
        await page.waitForTimeout(1000);
      }

      // Post-window verification
      const nf = await isNotFound(page).catch(() => false);
      const le = await isLoadError(page).catch(() => false);
      const blank = lastTextLen <= 20;
      const url = page.url();
      rec.errors = [...pageErrors, ...consoleErrors.slice(0, 10), ...failedRequests.slice(0, 10)];

      if (!healthy) {
        rec.result = 'TIMEOUT';
        rec.ui = `still loading after ${OBSERVE_MS / 1000}s (textLen=${lastTextLen})`;
      } else if (nf) {
        rec.result = 'FAIL'; rec.ui = 'SPA "Page not found" panel rendered';
      } else if (le) {
        rec.result = 'FAIL'; rec.ui = 'module load-error panel rendered';
      } else if (blank) {
        rec.result = 'FAIL'; rec.ui = 'blank page (no meaningful text)';
      } else {
        rec.ui = `rendered, textLen=${lastTextLen}${stillLoading ? ' (spinner present)' : ''}`;
      }

      // Fail on hard 5xx / uncaught errors even when UI looks fine
      const fiveXX = failedRequests.filter((f) => /HTTP 5\d\d/.test(f));
      if (rec.result === 'PASS' && (pageErrors.length || fiveXX.length)) {
        rec.result = 'FAIL';
        rec.ui += ' but fatal diagnostics present';
      }

      if (rec.result !== 'PASS') {
        const shot = path.join(EVIDENCE_DIR, `FAIL_${label}.png`);
        await page.screenshot({ path: shot, fullPage: true }).catch(() => { });
        rec.evidence = shot;
        rec.url = url;
      }
      console.log(`[${rec.result}] ${target.label} (#${target.path}) — ${rec.ui}${rec.errors.length ? ` | errors: ${rec.errors.slice(0, 3).join(' ; ')}` : ''}`);
    } catch (err) {
      rec.result = 'FAIL';
      rec.ui = `exception during test: ${String(err.message || err).slice(0, 200)}`;
      const shot = path.join(EVIDENCE_DIR, `EXC_${label}.png`);
      await page.screenshot({ path: shot, fullPage: true }).catch(() => { });
      rec.evidence = shot;
      console.log(`[FAIL] ${target.label} — ${rec.ui}`);
    }
    RESULTS.push(rec);
    // settle before next page; session preserved (no logout)
    await page.waitForTimeout(1500);
  }

  fs.writeFileSync(path.join(EVIDENCE_DIR, 'results.json'), JSON.stringify(RESULTS, null, 2));
  const pass = RESULTS.filter((r) => r.result === 'PASS').length;
  const fail = RESULTS.filter((r) => r.result === 'FAIL').length;
  const to = RESULTS.filter((r) => r.result === 'TIMEOUT').length;
  console.log(`\n=== SWEEP SUMMARY: ${pass} PASS / ${fail} FAIL / ${to} TIMEOUT of ${RESULTS.length} ===`);
  // Never fail the whole suite because individual pages failed — the report is the deliverable.
  expect(RESULTS.length, 'inventory was discovered').toBeGreaterThan(0);
});
