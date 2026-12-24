const { test } = require('@playwright/test');

test('wallet/subscription with rapid navigation and error capture', async ({ page }) => {
  const consoleErrors = [];
  const pageErrors = [];

  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text().slice(0, 500);
      consoleErrors.push(txt);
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

  // Rapid navigation between wallet and subscriptions
  console.log('=== RAPID NAVIGATION TEST ===');
  for (let round = 0; round < 5; round++) {
    await page.goto('http://127.0.0.1:3100/#wallet');
    await page.waitForTimeout(1000);
    await page.goto('http://127.0.0.1:3100/#subscriptions');
    await page.waitForTimeout(1000);
  }

  // Final check on wallet
  await page.goto('http://127.0.0.1:3100/#wallet');
  await page.waitForTimeout(5000);
  const walletState = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    return {
      hasError: /Unable to load page/i.test(bodyText),
      hasWalletError: /Supabase wallet scope unavailable/i.test(bodyText),
      bodyChars: bodyText.length,
      tables: document.querySelectorAll('table').length,
    };
  });
  console.log('Wallet after rapid nav:', JSON.stringify(walletState));

  // Final check on subscriptions
  await page.goto('http://127.0.0.1:3100/#subscriptions');
  await page.waitForTimeout(5000);
  const subState = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    return {
      hasError: /Unable to load page/i.test(bodyText),
      hasWalletError: /Supabase wallet scope unavailable/i.test(bodyText),
      bodyChars: bodyText.length,
      tables: document.querySelectorAll('table').length,
      forms: document.querySelectorAll('form').length,
    };
  });
  console.log('Subscriptions after rapid nav:', JSON.stringify(subState));

  console.log('\n=== CONSOLE ERRORS ===');
  consoleErrors.slice(0, 20).forEach((e, i) => console.log(i + 1, e));
  console.log('Total console errors:', consoleErrors.length);

  console.log('\n=== PAGE ERRORS ===');
  pageErrors.slice(0, 20).forEach((e, i) => console.log(i + 1, e));
  console.log('Total page errors:', pageErrors.length);
});
