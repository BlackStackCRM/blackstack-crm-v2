const { test, expect } = require('../fixtures');
const { loginViaUI, gotoRoute, apiAsAdmin } = require('./harness');

test('Storage purge is retired: UI action absent and endpoint denies with PURGE_RETIRED', async ({ page }) => {
  await loginViaUI(page);
  await gotoRoute(page, 'storage');

  // The danger-zone purge action must no longer exist in the UI.
  await expect(page.locator('#storage-purge-all')).toHaveCount(0);
  await expect(page.locator('#storage-danger-zone')).toHaveCount(0);

  const before = await apiAsAdmin(page, 'GET', '/api/storage/sqlite');
  expect(before.status).toBe(200);
  expect(before.json.data.rowCounts.users).toBeGreaterThan(0);
  expect(before.json.data.rowCounts.companies).toBeGreaterThan(1);

  // A direct API request must be denied before any service-role RPC is reached.
  const denied = await apiAsAdmin(page, 'POST', '/api/storage/purge-all-data', {
    confirm: 'DELETE ALL DATA',
    alsoPurgeSupabase: true,
  });

  expect(denied.status).toBe(403);
  expect(denied.json.error.code).toBe('PURGE_RETIRED');

  // Nothing was deleted locally.
  const after = await apiAsAdmin(page, 'GET', '/api/storage/sqlite');
  expect(after.json.data.rowCounts.users).toBe(before.json.data.rowCounts.users);
  expect(after.json.data.rowCounts.companies).toBe(before.json.data.rowCounts.companies);
  expect(after.json.data.rowCounts.agencies).toBe(before.json.data.rowCounts.agencies);

  // Unrelated storage functionality is still rendered.
  await expect(page.locator('#storage-refresh')).toBeVisible();
  await expect(page.locator('#cloud-verify')).toBeVisible();
  await expect(page.locator('#storage-vacuum')).toBeVisible();
});