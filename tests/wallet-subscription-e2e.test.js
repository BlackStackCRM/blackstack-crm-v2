const { test, expect } = require('@playwright/test');

test('wallet and subscription pages load without errors', async ({ page }) => {
  const consoleErrors = [];
  const pageErrors = [];

  page.on('console', (m) => {
    if (m.type() === 'error') {
      consoleErrors.push(m.text().slice(0, 500));
    }
  });
  page.on('pageerror', (e) => {
    pageErrors.push(String(e.message || e).slice(0, 500));
  });

  // Login
  await page.goto('http://127.0.0.1:3100/index.html');
  await page.waitForTimeout(2000);
  if (/login\.html/.test(page.url())) {
    await page.evaluate(() => {
      const email = document.querySelector('#login-email, input[type="email"]');
      const pw = document.querySelector('#login-password, input[type="password"]');
      const form = document.querySelector('#login-form, form');
      if (email) { email.value = 'admin@blackstack.local'; email.dispatchEvent(new Event('input', { bubbles: true })); }
      if (pw) { pw.value = 'astra1998'; pw.dispatchEvent(new Event('input', { bubbles: true })); }
      if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    for (let i = 0; i < 40; i++) {
      if (!/login\.html/.test(page.url())) break;
      await page.waitForTimeout(1000);
    }
  }
  await page.waitForTimeout(2000);

  // Test Wallet page
  console.log('\n=== TESTING WALLET PAGE ===');
  await page.goto('http://127.0.0.1:3100/#wallet');
  await page.waitForTimeout(5000);
  const walletState = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    const hasError = /Unable to load page/i.test(bodyText);
    const hasWalletError = /Supabase wallet scope unavailable/i.test(bodyText);
    const hasWalletContent = /wallet/i.test(bodyText.toLowerCase()) && !hasError;
    return { hasError, hasWalletError, hasWalletContent, bodyChars: bodyText.length };
  });
  console.log('Wallet state:', JSON.stringify(walletState));

  // Wait for async rendering
  await page.waitForTimeout(5000);
  const walletState2 = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    const hasError = /Unable to load page/i.test(bodyText);
    const hasWalletError = /Supabase wallet scope unavailable/i.test(bodyText);
    const tables = document.querySelectorAll('table').length;
    return { hasError, hasWalletError, bodyChars: bodyText.length, tables };
  });
  console.log('Wallet state (after async):', JSON.stringify(walletState2));

  // Test Subscription Management page
  console.log('\n=== TESTING SUBSCRIPTIONS PAGE ===');
  await page.goto('http://127.0.0.1:3100/#subscriptions');
  await page.waitForTimeout(5000);
  const subState = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    const hasError = /Unable to load page/i.test(bodyText);
    const hasWalletError = /Supabase wallet scope unavailable/i.test(bodyText);
    const hasSubContent = /subscription/i.test(bodyText.toLowerCase()) && !hasError;
    return { hasError, hasWalletError, hasSubContent, bodyChars: bodyText.length };
  });
  console.log('Subscriptions state:', JSON.stringify(subState));

  // Wait for async rendering
  await page.waitForTimeout(5000);
  const subState2 = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    const hasError = /Unable to load page/i.test(bodyText);
    const hasWalletError = /Supabase wallet scope unavailable/i.test(bodyText);
    const tables = document.querySelectorAll('table').length;
    const forms = document.querySelectorAll('form').length;
    return { hasError, hasWalletError, bodyChars: bodyText.length, tables, forms };
  });
  console.log('Subscriptions state (after async):', JSON.stringify(subState2));

  console.log('\n=== CONSOLE ERRORS ===');
  consoleErrors.forEach((e, i) => console.log(i + 1, e));
  console.log('Total console errors:', consoleErrors.length);

  console.log('\n=== PAGE ERRORS ===');
  pageErrors.forEach((e, i) => console.log(i + 1, e));
  console.log('Total page errors:', pageErrors.length);

  // Assertions
  expect(walletState2.hasError).toBe(false);
  expect(walletState2.hasWalletError).toBe(false);
  expect(subState2.hasError).toBe(false);
  expect(subState2.hasWalletError).toBe(false);
});
