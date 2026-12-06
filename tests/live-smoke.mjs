// Real-network smoke check of the built page: the SDK comes from jsDelivr and
// one refused login goes to the real Supabase Auth. Nothing is created or changed.
//   node live-smoke.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port + '/index.html?debug=1';
const browser = await chromium.launch();
const page = await browser.newPage();
const problems = [];
const requests = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push('console: ' + m.text()); });
page.on('request', (r) => { if (!r.url().startsWith('http://127.0.0.1')) requests.push(r.method() + ' ' + r.url().slice(0, 110)); });
page.on('response', (r) => { if (r.status() >= 400 && !r.url().startsWith('http://127.0.0.1')) problems.push('http ' + r.status() + ' ' + r.request().method() + ' ' + r.url().slice(0, 110)); });
try {
  await page.goto(url);
  await page.waitForSelector('#login-form', { timeout: 30000 });
  console.log('login screen: ok');
  console.log('sdk loaded:', await page.evaluate(() => typeof window.supabase === 'object' && typeof window.supabase.createClient === 'function'));
  await page.fill('#login-form [name="username"]', 'probe-not-a-real-user');
  await page.fill('#login-form [name="password"]', 'not-a-real-password');
  await page.click('#login-form button[type="submit"]');
  await page.waitForFunction(() => { const e = document.getElementById('login-error'); return e && !e.hidden && e.innerText.trim(); }, null, { timeout: 15000 }).catch(() => {});
  console.log('login error shown:', JSON.stringify(await page.evaluate(() => { const e = document.getElementById('login-error'); return e ? e.innerText.trim() : ''; })));
  console.log('phase:', await page.evaluate(() => window.sokoskoolDebug.phase()));
  console.log('localStorage keys:', await page.evaluate(() => Object.keys(localStorage)));
  console.log('sessionStorage keys:', await page.evaluate(() => Object.keys(sessionStorage)));
  console.log('external requests:', requests);
  console.log('problems:', problems);
} finally {
  await browser.close();
  server.close();
}
