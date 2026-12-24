const { test } = require('@playwright/test');

test('confirm affected pages: call load() after unmount (full log)', async ({ page }) => {
  const results = [];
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
      items.push(key);
    }
    return items;
  });

  for (const hash of nav) {
    const mod = hash.replace('#', '');
    try {
      await page.goto('http://127.0.0.1:3100/' + hash);
      await page.waitForTimeout(2500);
      await page.goto('http://127.0.0.1:3100/#dashboard');
      await page.waitForTimeout(1000);
      const res = await page.evaluate((m) => {
        const modObj = window.PageModules && window.PageModules[m];
        if (!modObj || typeof modObj.load !== 'function') return 'NO-LOAD-FN';
        try {
          modObj.load();
          return 'OK (no sync throw)';
        } catch (e) {
          return 'SYNC THREW: ' + String(e).slice(0, 180);
        }
      }, mod);
      results.push({ hash, mod, result: res });
    } catch (e) {
      results.push({ hash, mod, result: 'NAV ERROR: ' + e.message.slice(0, 150) });
    }
  }
  console.log('=== ALL MODULES load() AFTER UNMOUNT ===');
  results.forEach(r => console.log(r.hash.padEnd(18), '->', r.result));
  const threw = results.filter(r => /SYNC THREW/.test(r.result));
  console.log('=== THREW COUNT:', threw.length, '===');
  threw.forEach(r => console.log(' ', r.hash, '->', r.result));
});
