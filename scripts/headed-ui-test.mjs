/**
 * HEADED (visible-browser) UI test against the REAL production backend at
 * 127.0.0.1:3000. The browser is visible (headless:false) so every step can be
 * watched. Login uses REAL Mother Company credentials from env.
 */
import fs from 'node:fs';
import path from 'node:path';
const skill = 'C:/Users/BLACK STACK/.codegpt/skills/browser-automation';
const RUNID = '20261130-103500';
const RUNDIR = path.resolve('d:/Work/Projects/blackstack/CB CRM V2/blackstack-crm-v2/test-results', `blackstack-production-ui-test-${RUNID}`);
const AG_NAME = `E2E TEST DISTRIBUTION ${RUNID}`;
const ADMIN_EMAIL = `e2e-admin-${RUNID}@example.com`;
const ADMIN_PASSWORD = Buffer.from(Array.from({length:14},(_,i)=>'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random()*62)]).join('')) + '!aA1';
fs.mkdirSync(RUNDIR, { recursive: true });

export default async function run(page, ui) {
  const log = [];
  const logStep = (m) => { log.push(m); console.log('[step]', m); };
  const shot = async (name) => { try { await page.screenshot({ path: path.join(RUNDIR, name + '.png') }); logStep(`screenshot:${name}`); } catch (e) { logStep(`shot-fail ${name}: ${e.message}`); } };
  page.on('response', async (r) => {
    if (/\/api\//.test(r.url())) {
      let body = '';
      try { body = (await r.text()).replace(/"(password|token|access_token|refresh_token)":"[^"]+"/g, '"$1":"***"').slice(0, 300); } catch {}
      logStep(`api ${r.request().method()} ${r.url()} -> ${r.status()} ${body}`);
    }
  });
  page.on('pageerror', (e) => logStep('pageerror ' + String(e).slice(0, 200)));

  await shot('01-initial');

  // Login with REAL credentials (provided via env)
  const email = process.env.E2E_MC_EMAIL, password = process.env.E2E_MC_PASSWORD;
  if (!email || !password) { logStep('FATAL: E2E_MC_EMAIL / E2E_MC_PASSWORD env not set'); return { status: 'BLOCKED_NO_CREDENTIALS', log }; }

  // Find login form
  let snap = await ui.snapshot();
  logStep('snapshot initial');
  if (/textbox|email/i.test(snap) && /sign in|log in|password/i.test(snap)) {
    // already at login screen — proceed
  }
  const emailRef = (snap.match(/@e\d+ textbox[^\n]*/gi) || []).find(Boolean);
  logStep('snap: ' + snap.slice(0, 600));

  // Try filling by common selectors; the snapshot will tell us if missing
  try {
    const ebox = page.locator('input[type="email"], input[name="email"], input[autocomplete="email"]').first();
    await ebox.waitFor({ state: 'visible', timeout: 15000 });
    await ebox.fill(email);
    await page.locator('input[type="password"]').first().fill(password);
    await shot('02-login-filled');
    await page.locator('button[type="submit"], button:has-text("Sign in"), button:has-text("Log in")').first().click();
    logStep('submit login');
    await page.waitForTimeout(6000);
    await shot('03-after-login');
  } catch (e) {
    logStep('login form not found / already logged in: ' + e.message.slice(0, 150));
  }

  // Navigate to Mother Company page
  const mcNav = page.locator('a[href*="mother-company"], [data-page="mother-company"], a:has-text("Mother Company")').first();
  if (await mcNav.isVisible().catch(() => false)) { await mcNav.click(); logStep('nav mother-company'); await page.waitForTimeout(4000); }
  else { await page.goto('http://127.0.0.1:3000/#/mother-company').catch(async () => { await page.goto('http://127.0.0.1:3000/mother-company'); }); logStep('goto mother-company'); await page.waitForTimeout(4000); }
  await shot('04-mother-company');

  // Create agency
  const createBtn = page.locator('button:has-text("Create Distribution Agency"), button:has-text("New Agency"), button:has-text("Create agency"), button:has-text("Add Agency")').first();
  await createBtn.waitFor({ state: 'visible', timeout: 20000 });
  await createBtn.click(); logStep('open create form');
  await page.waitForTimeout(1500);
  await shot('05-create-form-empty');

  const fields = [
    ['input[name="name"], #agency-name, input[placeholder*="agency name" i]', AG_NAME],
    ['input[name="contact_name"], input[placeholder*="contact name" i]', 'E2E Synthetic Contact'],
    ['input[name="contact_email"], input[type="email"]', ADMIN_EMAIL],
    ['input[name="contact_phone"], input[placeholder*="phone" i]', '9999999999'],
    ['input[name="city"], input[placeholder*="city" i]', 'E2E City'],
    ['input[name="country"], input[placeholder*="country" i]', 'E2E Country'],
  ];
  for (const [sel, val] of fields) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) { await loc.fill(val); logStep(`filled ${sel}`); }
    else logStep(`field missing: ${sel}`);
  }
  await shot('06-create-form-filled');
  await page.locator('button:has-text("Create"), button:has-text("Save"), button[type="submit"]').last().click();
  logStep('submit create');
  await page.waitForTimeout(8000);
  await shot('07-after-create-submit');

  // Reload and confirm visible
  await page.reload(); await page.waitForTimeout(5000);
  await shot('08-after-reload');
  let agencyRow = null;
  try { agencyRow = await page.locator(`text=${AG_NAME}`).first().textContent({ timeout: 20000 }); logStep('agency visible after reload: ' + agencyRow); }
  catch { logStep('AGENCY NOT VISIBLE after reload'); await shot('09-agency-missing'); }

  // Open details & assign administrator
  try {
    await page.locator(`text=${AG_NAME}`).first().click();
    await page.waitForTimeout(3000);
    await shot('10-agency-details');
    const assignBtn = page.locator('button:has-text("Assign"), button:has-text("Administrator"), button:has-text("Add Admin")').first();
    await assignBtn.click({ timeout: 15000 }); logStep('open admin form');
    await page.waitForTimeout(1500);
    await shot('11-admin-form-empty');
    const n = page.locator('input[type="email"]');
    await page.locator('input[type="email"]').first().fill(ADMIN_EMAIL);
    await page.locator('input[name="full_name"], input[name="fullName"], input[placeholder*="name" i]').first().fill('E2E Synthetic Admin');
    const pws = page.locator('input[type="password"]');
    const cnt = await pws.count(); for (let i = 0; i < cnt; i++) await pws.nth(i).fill(ADMIN_PASSWORD);
    await shot('12-admin-form-filled');
    await page.locator('button:has-text("Assign"), button:has-text("Save"), button:has-text("Create"), button[type="submit"]').last().click();
    logStep('submit admin assign');
    await page.waitForTimeout(12000);
    await shot('13-after-admin-submit');
  } catch (e) {
    logStep('admin assign flow error: ' + e.message.slice(0, 250));
    await shot('14-admin-flow-error');
  }

  fs.writeFileSync(path.join(RUNDIR, 'ui-steps.log'), log.join('\n'));
  return { status: 'UI_RUN_COMPLETE', agencyVisible: Boolean(agencyRow), adminEmail: ADMIN_EMAIL, log: log.slice(-40) };
}
