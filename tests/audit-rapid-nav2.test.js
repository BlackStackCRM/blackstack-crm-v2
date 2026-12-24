const { test } = require('@playwright/test');

test('aggressive rapid nav race condition reproduction', async ({ page }) => {
  const errors = [];
  let currentPage = null;
  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text().slice(0, 500);
      if (/innerHTML|Cannot set properties of null|null/.test(txt)) {
        errors.push({ page: currentPage, text: txt });
      }
    }
  });
  page.on('pageerror', (e) => {
    const txt = String(e.message || e).slice(0, 500);
    if (/innerHTML|Cannot set properties of null|null/.test(txt)) {
      errors.push({ page: currentPage, text: 'PAGEERROR: ' + txt });
    }
  });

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

  const nav = await page.evaluate(() => {
    const links = Array.from(document.querySelectorAll('aside a[href^="#"], nav a[href^="#"]'));
    const seen = new Set();
    const items = [];
    for (const a of links) {
      const href = a.getAttribute('href');
      if (!href || href === '#') continue;
      const key = href.split('?')[0].split('/')[0];
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ hash: key });
    }
    return items;
  });

  // Aggressive: 300ms dwell - async likely still in flight when navigating away
  for (const item of nav) {
    currentPage = item.hash;
    try {
      await page.goto('http://127.0.0.1:3100/' + item.hash);
      await page.waitForTimeout(300);
    } catch (e) {
      errors.push({ page: item.hash, text: 'NAV ERROR: ' + e.message.slice(0, 200) });
    }
  }
  // Also do rapid back-and-forth on a few pages
  for (let round = 0; round < 3; round++) {
    for (const item of nav.slice(0, 8)) {
      currentPage = item.hash;
      try {
        await page.goto('http://127.0.0.1:3100/' + item.hash);
        await page.waitForTimeout(200);
        await page.goto('http://127.0.0.1:3100/#dashboard');
        await page.waitForTimeout(200);
      } catch (e) {}
    }
  }
  await page.waitForTimeout(5000);

  console.log('=== INNERHTML NULL ERRORS DURING RAPID NAV ===');
  if (errors.length === 0) console.log('(none)');
  errors.forEach((e, i) => console.log(i + 1, '[' + e.page + ']', e.text));
  console.log('Total innerHTML/null errors:', errors.length);
});
