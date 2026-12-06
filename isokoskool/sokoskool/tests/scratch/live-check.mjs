// One live run against the real Supabase project, as the admin account.
//
//   node scratch/live-check.mjs
//
// It reads the shared tables, writes one listing, reloads to prove the
// listing comes back from the database, then deletes it again. Nothing else
// in the project is touched.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const photo = path.join(ROOT, 'tests', 'fixtures', 'geometry.jpg');
let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || detail === undefined ? '' : '  [' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) + ']'));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout) => {
  const end = Date.now() + (timeout || 20000);
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); }
};

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port + '/index.html?debug=1&pickers=input';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const bad = [];
page.on('pageerror', (e) => bad.push('pageerror: ' + e.message));
page.on('response', async (res) => {
  const u = res.url();
  if (!u.includes('supabase.co') || res.status() < 400 || u.includes('grant_type=password')) return;
  // The first insert of each table sends the app's own id, the database answers
  // 22P02 and the app retries without it: that 400 is expected, not a problem.
  let body = '';
  try { body = await res.text(); } catch (err) { /* no body */ }
  if (body.includes('22P02')) return;
  bad.push(res.status() + ' ' + res.request().method() + ' ' + u.slice(0, 120) + ' ' + body.slice(0, 160));
});

try {
  await page.goto(url);
  await page.waitForSelector('#login-form [name="username"]', { timeout: 30000 });
  await page.fill('#login-form [name="username"]', 'ADELTE');
  await page.fill('#login-form [name="password"]', 'MAB.2010');
  await page.click('#login-form button[type="submit"]');
  const logged = await page.waitForSelector('.sidebar', { timeout: 30000 }).then(() => true, () => false);
  check('the admin can sign in to the live project', logged, JSON.stringify(await page.evaluate(() => window.sokoskoolDebug.phase())));
  if (!logged) throw new Error('login failed');

  const users = await page.evaluate(() => window.sokoskoolDebug.state().users.map((u) => u.username + ' · ' + (u.className || '—')));
  check('the profile table lists every account, with its class', users.length >= 3, users.join(' | '));

  await page.locator('[data-action="nav"][data-route="people"]:visible').first().click();
  const people = await page.evaluate(() => document.querySelector('#main').innerText);
  check('the people page lists everyone', users.every((u) => people.includes(u.split(' · ')[0])), people.slice(0, 160));

  await page.locator('[data-action="nav"][data-route="feed"]:visible').first().click();
  await page.click('[data-action="new-product"]');
  await page.fill('#product-form [name="title"]', 'Zz live check listing');
  await page.fill('#product-form [name="price"]', '500');
  await page.setInputFiles('#product-photo-input', photo);
  await page.waitForFunction(() => { const i = document.getElementById('product-photo-preview'); return i && !i.hidden; }, null, { timeout: 20000 });
  await page.click('#product-form button[type="submit"]');
  const shown = await until(async () => (await page.evaluate(() => document.querySelector('#main').innerText)).includes('Zz live check listing'));
  check('a listing is posted', !!shown);
  await sleep(3000);                       // let the insert reach the database

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.sidebar', { timeout: 30000 });
  await sleep(3000);
  const titles = await page.evaluate(() => window.sokoskoolDebug.state().products.map((p) => p.title));
  check('the listing is still there after a reload (it is in the database)', titles.indexOf('Zz live check listing') !== -1, titles.join(' | '));

  // A like and a comment on it work through the new tables.
  await page.click('.product [data-action="toggle-like"]');
  const liked = await until(async () => await page.evaluate(() => window.sokoskoolDebug.state().likes.length > 0));
  check('a like is stored', !!liked);
  await page.click('.product [data-action="open-comments"]');
  await page.fill('#comment-form [name="text"]', 'Zz live comment');
  await page.click('#comment-form button[type="submit"]');
  const commented = await until(async () => await page.evaluate(() => window.sokoskoolDebug.state().comments.some((c) => c.text === 'Zz live comment')));
  check('a comment is stored', !!commented);

  // Clean up everything this run created.
  await page.evaluate(async () => {
    const d = window.sokoskoolDebug;
    const api = d.cloud;
    const item = d.state().products.find((p) => p.title === 'Zz live check listing');
    if (!item) return;
    for (const c of d.state().comments.filter((x) => x.targetId === item.id)) await api.remove('comments', c.id);
    for (const l of d.state().likes.filter((x) => String(x.targetId) === String(item.id))) await api.remove('likes', l.id);
    await api.remove('products', item.id);
  });
  await sleep(2000);
  const left = await page.evaluate(() => window.sokoskoolDebug.state().products.filter((p) => p.title === 'Zz live check listing').length);
  check('the run cleaned up after itself', left === 0);
  check('no unexpected request failed', bad.length === 0, bad.join(' | '));
} catch (err) {
  check('the live run completed', false, String(err && err.message));
} finally {
  console.log('problems: ' + (bad.length ? bad.join('\n  ') : 'none'));
  await browser.close();
  server.close();
  console.log(failed ? failed + ' failed' : 'all ok');
  process.exit(failed ? 1 : 0);
}
