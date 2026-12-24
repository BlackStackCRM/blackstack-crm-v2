const { test } = require('@playwright/test');

test('rapid navigation race condition audit', async ({ page }) => {
  const errors = [];
  let currentPage = null;
  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text().slice(0, 400);
      errors.push({ page: currentPage, text: txt });
    }
  });
  page.on('pageerror', (e) => {
    errors.push({ page: currentPage, text: 'PAGEERROR: ' + (e.message || String(e)).slice(0, 400) });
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
      items.push({ hash: key, label: (a.innerText || '').trim().split('\n')[0] || a.textContent.trim().slice(0, 30) });
    }
    return items;
  });

  // Rapid navigation: go to each page, wait only 1.5s (shell renders, async in flight), then next
  for (const item of nav) {
    currentPage = item.hash;
    try {
      await page.goto('http://127.0.0.1:3100/' + item.hash);
      await page.waitForTimeout(1500);
    } catch (e) {
      errors.push({ page: item.hash, text: 'NAV ERROR: ' + e.message.slice(0, 200) });
    }
  }
  // Let all in-flight async settle
  await page.waitForTimeout(6000);

  // Now slowly revisit each page and confirm it loads
  const final = [];
  for (const item of nav) {
    currentPage = item.hash;
    try {
      await page.goto('http://127.0.0.1:3100/' + item.hash);
      await page.waitForTimeout(4000);
      const state = await page.evaluate(() => ({
        crashed: /Unable to load page/i.test(document.body.innerText),
        notfound: /Page not found/i.test(document.body.innerText),
        bodyChars: (document.body.innerText || '').length,
      }));
      final.push({ hash: item.hash, label: item.label, ...state });
    } catch (e) {
      final.push({ hash: item.hash, label: item.label, error: e.message.slice(0, 200) });
    }
  }

  console.log('=== RACE CONDITION ERRORS (during rapid nav) ===');
  errors.forEach((e, i) => console.log(i + 1, '[' + e.page + ']', e.text));
  console.log('=== FINAL REVISIT STATE ===');
  console.log(JSON.stringify(final, null, 2));
  console.log('Total errors during rapid nav:', errors.length);
});
