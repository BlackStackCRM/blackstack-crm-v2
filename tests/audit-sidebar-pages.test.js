const { test } = require('@playwright/test');

test('audit all sidebar pages for innerHTML null errors', async ({ page }) => {
  const results = { navItems: [], pageResults: [], startedAt: new Date().toISOString() };
  let currentEntry = null;
  const globalConsoleErrors = [];

  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text().slice(0, 300);
      globalConsoleErrors.push(txt);
      if (currentEntry) currentEntry.consoleErrors.push(txt);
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
      items.push({ hash: key, label: (a.innerText || '').trim().split('\n')[0] || a.textContent.trim().slice(0, 30) });
    }
    return items;
  });
  results.navItems = nav;

  const DWELL = 8000;
  for (const item of nav) {
    currentEntry = { hash: item.hash, label: item.label, consoleErrors: [] };
    results.pageResults.push(currentEntry);
    const t0 = Date.now();
    try {
      await page.goto('http://127.0.0.1:3100/' + item.hash);
      await page.waitForTimeout(3000);
      const state = await page.evaluate(() => ({
        crashed: /Unable to load page/i.test(document.body.innerText),
        notfound: /Page not found/i.test(document.body.innerText),
        heading: (document.body.innerText.match(/^[^\n]{0,80}/) || [''])[0],
        bodyChars: (document.body.innerText || '').length,
      }));
      await page.waitForTimeout(DWELL);
      const state2 = await page.evaluate(() => ({
        crashed: /Unable to load page/i.test(document.body.innerText),
        bodyChars: (document.body.innerText || '').length,
        tables: document.querySelectorAll('table').length,
        forms: document.querySelectorAll('form').length,
      }));
      currentEntry.state = state;
      currentEntry.finalState = state2;
      currentEntry.status = (state2.crashed || state.crashed) ? 'FAIL' : 'PASS';
    } catch (e) {
      currentEntry.error = e.message.slice(0, 200);
      currentEntry.status = 'ERROR';
    }
    currentEntry.observedMs = Date.now() - t0;
    currentEntry = null;
    await page.screenshot({ path: `d:/Work/Projects/blackstack/tmp-electron-app/audit-${item.hash.replace(/[#\/?]/g, '_') || 'root'}.png` }).catch(() => {});
  }
  results.globalConsoleErrors = globalConsoleErrors.slice(0, 50);
  results.finishedAt = new Date().toISOString();
  console.log('=== AUDIT RESULTS ===');
  console.log(JSON.stringify(results, null, 2));
  console.log('=== GLOBAL CONSOLE ERRORS ===');
  globalConsoleErrors.slice(0, 50).forEach((e, i) => console.log(i + 1, e));
});
