const { test } = require('@playwright/test');

test('confirm affected pages: call load() after unmount', async ({ page }) => {
  const affected = [];
  page.on('pageerror', (e) => {
    const txt = String(e.message || e);
    if (/Cannot set properties of null|innerHTML/.test(txt)) {
      affected.push({ page: currentPage, text: txt.slice(0, 300) });
    }
  });
  // capture uncaught errors too
  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text().slice(0, 300);
      if (/Cannot set properties of null|innerHTML/.test(txt)) {
        affected.push({ page: currentPage, text: txt });
      }
    }
  });

  let currentPage = null;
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

  // For each page: mount it (navigate + wait), then unmount (navigate to dashboard),
  // then directly invoke its PageModules[X].load() to see if it throws innerHTML-null.
  for (const hash of nav) {
    currentPage = hash;
    const moduleName = hash.replace('#', '');
    try {
      await page.goto('http://127.0.0.1:3100/' + hash);
      await page.waitForTimeout(3000); // mount & complete load
      // Unmount by navigating to dashboard
      await page.goto('http://127.0.0.1:3100/#dashboard');
      await page.waitForTimeout(1000);
      // Now call the unmounted page's load() directly
      const threw = await page.evaluate((mod) => {
        try {
          const m = window.PageModules && window.PageModules[mod];
          if (m && typeof m.load === 'function') {
            m.load(); // fire-and-forget; may throw synchronously
          }
          return 'no-throw';
        } catch (e) {
          return 'THREW: ' + String(e).slice(0, 200);
        }
      }, moduleName);
      if (threw !== 'no-throw') {
        affected.push({ page: hash, text: threw });
      }
    } catch (e) {
      affected.push({ page: hash, text: 'NAV/LOAD ERROR: ' + e.message.slice(0, 200) });
    }
  }

  console.log('=== AFFECTED (load() throws innerHTML-null after unmount) ===');
  if (affected.length === 0) console.log('(none)');
  affected.forEach((a, i) => console.log(i + 1, '[' + a.page + ']', a.text));
  console.log('Total affected:', affected.length);
});
