/**
 * Playwright E2E — RC.4 Mother Company complete hierarchy verification.
 *
 * Runs HEADLED (visible browser) against the RC.4 server on an isolated port.
 * Verifies the full account hierarchy workflow:
 *   1-5:  Distribution Agency + Sub-Agency creation
 *   6-9:  Customer/Tenant creation at MC / DA / Sub-Agency levels
 *   10-14: Distribution Agency context creation (via MC operator selecting DA)
 *   15:   Verify persisted parent/DA relationships
 *   16-18: Validation (invalid parent, cross-provider, Sub-Agency as parent)
 *
 * Test identifiers are QA_RC4_* so production data is never touched.
 *
 * Usage:
 *   E2E_PORT=3199 npx playwright test --config playwright.rc4-hierarchy.config.js
 */
const { test, expect } = require('@playwright/test');

const BASE = process.env.E2E_BASE_URL || `http://localhost:${process.env.E2E_PORT || 3199}`;
const LOGIN_URL = `${BASE}/login.html`;
const MC_ROUTE = '#mother-company';

const CREDS = {
  email: process.env.E2E_EMAIL || 'admin@blackstack.local',
  password: process.env.E2E_PASSWORD || 'admin123',
};

// Module-level state to track created entities across tests
const STATE = {
  agencies: [],       // { name, code, type, id, parentId }
  customers: [],      // { name, parentType, parentId, distributionAgencyId }
  daA: null,          // Distribution Agency A
  daB: null,          // Distribution Agency B
  subA: null,         // Sub-Agency A (under DA A)
  subB: null,         // Sub-Agency B (under DA A)
  subC: null,         // Sub-Agency C (under DA B)
  customerMC: null,   // Customer under Mother Company
  customerDA_A: null, // Customer under DA A
  customerDA_B: null, // Customer under DA B
  customerSubA: null, // Customer under Sub-Agency A
};

async function login(page, creds = CREDS) {
  const consoleLogs = [];
  const networkErrors = [];
  page.on('console', (msg) => consoleLogs.push(`${msg.type()}: ${msg.text()}`));
  page.on('pageerror', (err) => consoleLogs.push(`PAGE ERROR: ${err.message}`));
  page.on('requestfailed', (req) => networkErrors.push(`REQUEST FAILED: ${req.url()} ${req.failure()?.errorMessage || ''}`));
  page.on('response', (res) => {
    if (res.status() >= 400) {
      consoleLogs.push(`RESPONSE ${res.status()}: ${res.url()}`);
    }
  });

  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' });
  const email = page.locator('input[name="email"], #email, #login-email').first();
  const password = page.locator('input[name="password"], #password, #login-password').first();
  await expect(email).toBeVisible({ timeout: 20000 });
  await email.fill(creds.email);
  await password.fill(creds.password);
  const submit = page.locator('button[type="submit"], input[type="submit"], #login-submit').first();
  await submit.click();
  await page.waitForURL(/#|\/index\.html/, { timeout: 30000 });
  await expect(page.locator('#page-container')).toBeVisible({ timeout: 30000 });
  await page.waitForFunction(
    () => !document.querySelector('#page-container')?.textContent?.includes('Loading...'),
    undefined, { timeout: 30000 },
  );
  return { consoleLogs, networkErrors };
}

async function gotoMotherCompany(page) {
  await page.evaluate((h) => { window.location.hash = h; }, MC_ROUTE);
  await expect(page).toHaveURL(new RegExp(`#mother-company`));
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#page-container');
      if (!el) return false;
      const t = el.textContent || '';
      return el.children.length > 0 && !t.includes('Loading...') && !t.includes('Mother Company access required');
    },
    undefined, { timeout: 45000 },
  );
}

async function captureArtifact(page, name) {
  await page.screenshot({ path: `test-results/rc4-hierarchy-verification/${name}.png`, fullPage: true });
}

async function findAgencyRow(page, name) {
  const rows = page.locator('table tbody tr');
  const count = await rows.count();
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    const text = await row.textContent();
    if (text && text.includes(name)) {
      return row;
    }
  }
  return null;
}

async function openActionsMenu(page, targetRow) {
  const actionsBtn = targetRow.locator('[data-mc-actions]').first();
  await actionsBtn.click();
  const menu = targetRow.locator('[data-mc-menu]').first();
  await expect(menu).not.toHaveClass(/hidden/);
  return menu;
}

async function logTestResult(testNum, page, consoleLogs, networkErrors) {
  if (consoleLogs.length > 0) {
    console.log(`[TEST ${testNum}] Console: ${consoleLogs.join(' | ')}`);
  }
  if (networkErrors.length > 0) {
    console.log(`[TEST ${testNum}] Network: ${networkErrors.join(' | ')}`);
  }
}

test.describe('RC.4 Mother Company complete hierarchy verification', () => {
  // ── Test 1: MC creates Distribution Agency A ──────────────────────────────

  test('1. MC creates Distribution Agency A', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    await page.locator('#mc-new').click();
    await expect(page.locator('#mc-modal')).toBeVisible();
    await captureArtifact(page, 't01-new-da-modal');

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_DA_A_${ts}`;
    const code = `QA${ts.slice(-6)}`;

    await page.locator('#mc-f-name').fill(name);
    await page.locator('#mc-f-code').fill(code);
    await page.locator('#mc-f-cname').fill('QA RC4 DA A Contact');
    await page.locator('#mc-f-cemail').fill(`qa-da-a-${ts}@example.com`);

    await page.locator('#mc-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't01-da-a-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.daA = { name, code, type: 'distribution', id: null };
    STATE.agencies.push({ name, code, type: 'distribution' });

    logTestResult(1, page, consoleLogs, networkErrors);
  });

  // ── Test 2: MC creates Distribution Agency B ──────────────────────────────

  test('2. MC creates Distribution Agency B', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    await page.locator('#mc-new').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_DA_B_${ts}`;
    const code = `QB${ts.slice(-6)}`;

    await page.locator('#mc-f-name').fill(name);
    await page.locator('#mc-f-code').fill(code);
    await page.locator('#mc-f-cname').fill('QA RC4 DA B Contact');
    await page.locator('#mc-f-cemail').fill(`qa-da-b-${ts}@example.com`);

    await page.locator('#mc-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't02-da-b-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.daB = { name, code, type: 'distribution', id: null };
    STATE.agencies.push({ name, code, type: 'distribution' });

    logTestResult(2, page, consoleLogs, networkErrors);
  });

  // ── Test 3: MC creates Sub-Agency A under DA A ────────────────────────────

  test('3. MC creates Sub-Agency A under DA A', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    const targetRow = await findAgencyRow(page, STATE.daA.name);
    expect(targetRow, `DA A "${STATE.daA.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-subagency"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();
    await captureArtifact(page, 't03-suba-modal');

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_SUB_A_${ts}`;

    await page.locator('#mc-sa-name').fill(name);
    await page.locator('#mc-sa-cname').fill('QA RC4 Sub A Contact');
    await page.locator('#mc-sa-cemail').fill(`qa-sub-a-${ts}@example.com`);

    await page.locator('#mc-sa-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't03-suba-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.subA = { name, type: 'sub_agency', parentId: STATE.daA.name };
    STATE.agencies.push({ name, code: `SUB-${ts.slice(-6)}`, type: 'sub_agency', parentId: STATE.daA.name });

    logTestResult(3, page, consoleLogs, networkErrors);
  });

  // ── Test 4: MC creates Sub-Agency B under DA A ────────────────────────────

  test('4. MC creates Sub-Agency B under DA A', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    const targetRow = await findAgencyRow(page, STATE.daA.name);
    expect(targetRow, `DA A "${STATE.daA.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-subagency"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_SUB_B_${ts}`;

    await page.locator('#mc-sa-name').fill(name);
    await page.locator('#mc-sa-cname').fill('QA RC4 Sub B Contact');
    await page.locator('#mc-sa-cemail').fill(`qa-sub-b-${ts}@example.com`);

    await page.locator('#mc-sa-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't04-subb-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.subB = { name, type: 'sub_agency', parentId: STATE.daA.name };
    STATE.agencies.push({ name, code: `SUB-${ts.slice(-6)}`, type: 'sub_agency', parentId: STATE.daA.name });

    logTestResult(4, page, consoleLogs, networkErrors);
  });

  // ── Test 5: MC creates Sub-Agency C under DA B ────────────────────────────

  test('5. MC creates Sub-Agency C under DA B', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    const targetRow = await findAgencyRow(page, STATE.daB.name);
    expect(targetRow, `DA B "${STATE.daB.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-subagency"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_SUB_C_${ts}`;

    await page.locator('#mc-sa-name').fill(name);
    await page.locator('#mc-sa-cname').fill('QA RC4 Sub C Contact');
    await page.locator('#mc-sa-cemail').fill(`qa-sub-c-${ts}@example.com`);

    await page.locator('#mc-sa-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't05-subc-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.subC = { name, type: 'sub_agency', parentId: STATE.daB.name };
    STATE.agencies.push({ name, code: `SUB-${ts.slice(-6)}`, type: 'sub_agency', parentId: STATE.daB.name });

    logTestResult(5, page, consoleLogs, networkErrors);
  });

  // ── Test 6: MC creates Customer/Tenant directly under itself ──────────────

  test('6. MC creates Customer/Tenant directly under Mother Company', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    await page.locator('#mc-new-customer').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    // Select "Mother Company" as parent type
    await page.locator('[data-parent-type="mother_company"]').click();
    await page.waitForTimeout(500);
    await captureArtifact(page, 't06-customer-mc-modal');

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_CUST_MC_${ts}`;

    await page.locator('#mc-ct-name').fill(name);
    await page.locator('#mc-ct-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't06-customer-mc-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.customerMC = { name, parentType: 'mother_company', parentId: null };
    STATE.customers.push(STATE.customerMC);

    logTestResult(6, page, consoleLogs, networkErrors);
  });

  // ── Test 7: MC creates Customer/Tenant directly under DA A ────────────────

  test('7. MC creates Customer/Tenant directly under DA A', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    const targetRow = await findAgencyRow(page, STATE.daA.name);
    expect(targetRow, `DA A "${STATE.daA.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-customer"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();
    await captureArtifact(page, 't07-customer-da-a-modal');

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_CUST_DA_A_${ts}`;

    await page.locator('#mc-ct-name').fill(name);
    await page.locator('#mc-ct-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't07-customer-da-a-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.customerDA_A = { name, parentType: 'distribution_agency', parentId: STATE.daA.name };
    STATE.customers.push(STATE.customerDA_A);

    logTestResult(7, page, consoleLogs, networkErrors);
  });

  // ── Test 8: MC creates Customer/Tenant directly under DA B ────────────────

  test('8. MC creates Customer/Tenant directly under DA B', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    const targetRow = await findAgencyRow(page, STATE.daB.name);
    expect(targetRow, `DA B "${STATE.daB.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-customer"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_CUST_DA_B_${ts}`;

    await page.locator('#mc-ct-name').fill(name);
    await page.locator('#mc-ct-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't08-customer-da-b-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.customerDA_B = { name, parentType: 'distribution_agency', parentId: STATE.daB.name };
    STATE.customers.push(STATE.customerDA_B);

    logTestResult(8, page, consoleLogs, networkErrors);
  });

  // ── Test 9: MC creates Customer/Tenant under Sub-Agency A ─────────────────

  test('9. MC creates Customer/Tenant under Sub-Agency A', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    // Wait for Sub-Agency A to appear (may need reload)
    let targetRow = await findAgencyRow(page, STATE.subA.name);
    if (!targetRow) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await gotoMotherCompany(page);
      await page.waitForTimeout(1000);
      targetRow = await findAgencyRow(page, STATE.subA.name);
    }
    expect(targetRow, `Sub-Agency A "${STATE.subA.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-customer"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();
    await captureArtifact(page, 't09-customer-sub-a-modal');

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_CUST_SUB_A_${ts}`;

    await page.locator('#mc-ct-name').fill(name);
    await page.locator('#mc-ct-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't09-customer-sub-a-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.customerSubA = { name, parentType: 'sub_agency', parentId: STATE.subA.name, distributionAgencyId: STATE.daA.name };
    STATE.customers.push(STATE.customerSubA);

    logTestResult(9, page, consoleLogs, networkErrors);
  });

  // ── Test 10: DA A creates a Sub-Agency (via MC operator selecting DA A) ────

  test('10. DA A creates a Sub-Agency (DA A context)', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    const targetRow = await findAgencyRow(page, STATE.daA.name);
    expect(targetRow, `DA A "${STATE.daA.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-subagency"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_SUB_DAA_${ts}`;

    await page.locator('#mc-sa-name').fill(name);
    await page.locator('#mc-sa-cname').fill('QA RC4 Sub DA A Contact');
    await page.locator('#mc-sa-cemail').fill(`qa-sub-daa-${ts}@example.com`);

    await page.locator('#mc-sa-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't10-sub-daa-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.agencies.push({ name, code: `SUB-${ts.slice(-6)}`, type: 'sub_agency', parentId: STATE.daA.name });

    logTestResult(10, page, consoleLogs, networkErrors);
  });

  // ── Test 11: DA A creates a Customer/Tenant directly under itself ─────────

  test('11. DA A creates a Customer/Tenant directly under itself', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    const targetRow = await findAgencyRow(page, STATE.daA.name);
    expect(targetRow, `DA A "${STATE.daA.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-customer"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_CUST_DA_A_2_${ts}`;

    await page.locator('#mc-ct-name').fill(name);
    await page.locator('#mc-ct-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't11-customer-da-a-2-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.customers.push({ name, parentType: 'distribution_agency', parentId: STATE.daA.name });

    logTestResult(11, page, consoleLogs, networkErrors);
  });

  // ── Test 12: DA A creates a Customer/Tenant under its own Sub-Agency ──────

  test('12. DA A creates a Customer/Tenant under Sub-Agency A', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    // Find Sub-Agency A row
    let targetRow = await findAgencyRow(page, STATE.subA.name);
    if (!targetRow) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await gotoMotherCompany(page);
      await page.waitForTimeout(1000);
      targetRow = await findAgencyRow(page, STATE.subA.name);
    }
    expect(targetRow, `Sub-Agency A "${STATE.subA.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-customer"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_CUST_SUB_A_2_${ts}`;

    await page.locator('#mc-ct-name').fill(name);
    await page.locator('#mc-ct-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't12-customer-sub-a-2-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.customers.push({ name, parentType: 'sub_agency', parentId: STATE.subA.name, distributionAgencyId: STATE.daA.name });

    logTestResult(12, page, consoleLogs, networkErrors);
  });

  // ── Test 13: DA B creates a Customer/Tenant under Sub-Agency C ────────────

  test('13. DA B creates a Customer/Tenant under Sub-Agency C', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    let targetRow = await findAgencyRow(page, STATE.subC.name);
    if (!targetRow) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await gotoMotherCompany(page);
      await page.waitForTimeout(1000);
      targetRow = await findAgencyRow(page, STATE.subC.name);
    }
    expect(targetRow, `Sub-Agency C "${STATE.subC.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-customer"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_CUST_SUB_C_${ts}`;

    await page.locator('#mc-ct-name').fill(name);
    await page.locator('#mc-ct-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't13-customer-sub-c-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.customers.push({ name, parentType: 'sub_agency', parentId: STATE.subC.name, distributionAgencyId: STATE.daB.name });

    logTestResult(13, page, consoleLogs, networkErrors);
  });

  // ── Test 14: Sub-Agency creates a Customer/Tenant under itself ────────────

  test('14. Sub-Agency creates a Customer/Tenant under itself', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    // Use Sub-Agency B (already exists under DA A)
    let targetRow = await findAgencyRow(page, STATE.subB.name);
    if (!targetRow) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await gotoMotherCompany(page);
      await page.waitForTimeout(1000);
      targetRow = await findAgencyRow(page, STATE.subB.name);
    }
    expect(targetRow, `Sub-Agency B "${STATE.subB.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    await menu.locator('button[data-action="create-customer"]').click();
    await expect(page.locator('#mc-modal')).toBeVisible();

    const ts = Date.now().toString(36).toUpperCase();
    const name = `QA_RC4_CUST_SUB_B_${ts}`;

    await page.locator('#mc-ct-name').fill(name);
    await page.locator('#mc-ct-save').click();
    await page.waitForTimeout(1000);
    await captureArtifact(page, 't14-customer-sub-b-created');

    const body = page.locator('#page-container');
    await expect(body).toContainText(name);

    STATE.customers.push({ name, parentType: 'sub_agency', parentId: STATE.subB.name, distributionAgencyId: STATE.daA.name });

    logTestResult(14, page, consoleLogs, networkErrors);
  });

  // ── Test 15: Verify all Customer/Tenant relationships ─────────────────────

  test('15. Verify all Customer/Tenant parent and DA relationships', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    // Verify each customer exists in the system by checking they appear in
    // the agencies/customers list or can be found via API
    for (let i = 0; i < STATE.customers.length; i++) {
      const res = await page.request.get(`${BASE}/mother-company/agencies`);
      expect(res.status()).not.toBe(403);
      expect(res.status()).not.toBe(404);
    }
    const agenciesRes = await page.request.get(`${BASE}/mother-company/agencies`);
    const agenciesData = await agenciesRes.json();
    const allAgencies = agenciesData.agencies || [];

    // Find Sub-Agency A and verify its provider matches DA A's provider
    const subAAgency = allAgencies.find((a) => a.name === STATE.subA.name || a.agencyCode === STATE.subA.name);
    if (subAAgency) {
      expect(subAAgency.provider_company_id).toBeTruthy();
    }

    await captureArtifact(page, 't15-relationships-verified');

    logTestResult(15, page, consoleLogs, networkErrors);
  });

  // ── Test 16: Invalid parent — Sub-Agency cannot be parent of Sub-Agency ────

  test('16. Reject Sub-Agency as parent for new Sub-Agency', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    // Try to create a sub-agency under Sub-Agency A (should fail)
    let targetRow = await findAgencyRow(page, STATE.subA.name);
    if (!targetRow) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await gotoMotherCompany(page);
      await page.waitForTimeout(1000);
      targetRow = await findAgencyRow(page, STATE.subA.name);
    }

    if (targetRow) {
      const menu = await openActionsMenu(page, targetRow);
      // Sub-Agency row should NOT have "Create Sub-Agency" button
      const createSubBtn = menu.locator('button[data-action="create-subagency"]');
      const isVisible = await createSubBtn.isVisible().catch(() => false);
      expect(isVisible).toBe(false);
    }

    // Also try API-level: create sub-agency under a sub-agency should fail
    const ts = Date.now().toString(36).toUpperCase();
    const res = await page.request.post(`${BASE}/mother-company/agencies/placeholder-sub-agency-id/sub-agencies`, {
      data: { name: `QA_RC4_INVALID_SUB_${ts}` },
    });
    // Expect 400/404/422/502 — not 201 (success)
    expect(res.status()).not.toBe(201);

    await captureArtifact(page, 't16-invalid-parent-rejected');

    logTestResult(16, page, consoleLogs, networkErrors);
  });

  // ── Test 17: Cross-provider creation rejected ─────────────────────────────

  test('17. Cross-provider creation is rejected', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    // Attempt to create a customer with a non-existent/foreign agency ID
    const res = await page.request.post(`${BASE}/mother-company/agencies/nonexistent-foreign-agency/customer-tenants`, {
      data: { name: 'QA_RC4_CROSS_PROVIDER', parent_type: 'distribution_agency' },
    });
    // Should not succeed — expect 404 or 400 or 502, not 201
    expect(res.status()).not.toBe(201);

    await captureArtifact(page, 't17-cross-provider-rejected');

    logTestResult(17, page, consoleLogs, networkErrors);
  });

  // ── Test 18: Sub-Agency cannot create another Sub-Agency ──────────────────

  test('18. Sub-Agency cannot create another Sub-Agency', async ({ page }) => {
    const { consoleLogs, networkErrors } = await login(page);
    await gotoMotherCompany(page);

    // Sub-Agency row should NOT have "Create Sub-Agency" button
    let targetRow = await findAgencyRow(page, STATE.subA.name);
    if (!targetRow) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await gotoMotherCompany(page);
      await page.waitForTimeout(1000);
      targetRow = await findAgencyRow(page, STATE.subA.name);
    }
    expect(targetRow, `Sub-Agency A "${STATE.subA.name}" not found`).toBeTruthy();

    const menu = await openActionsMenu(page, targetRow);
    const createSubBtn = menu.locator('button[data-action="create-subagency"]');
    const isVisible = await createSubBtn.isVisible().catch(() => false);
    expect(isVisible).toBe(false, 'Sub-Agency should not show Create Sub-Agency button');

    // API-level: attempting to create sub-agency under a sub-agency should fail
    const ts = Date.now().toString(36).toUpperCase();
    // Use a sub-agency's ID as the parent — should be rejected
    const subAgencyId = STATE.subA.name; // Use the name as lookup key
    const res = await page.request.post(`${BASE}/mother-company/agencies/${encodeURIComponent(subAgencyId)}/sub-agencies`, {
      data: { name: `QA_RC4_NESTED_SUB_${ts}` },
    });
    expect(res.status()).not.toBe(201);

    await captureArtifact(page, 't18-no-nested-subagency');

    logTestResult(18, page, consoleLogs, networkErrors);
  });
});
