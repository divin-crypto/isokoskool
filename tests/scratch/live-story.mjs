// Does a story I post really show up — on my own screen and on the other
// student's screen — and does a product I post really show in the feed?
//
//   node scratch/live-story.mjs
//
// Two fresh accounts on the real project. Prints what the screen holds at each
// step, not just what the state holds, so a broken story bar or a broken feed
// cannot hide behind a green tick.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const fixtures = path.join(ROOT, 'tests', 'fixtures');
let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || detail === undefined ? '' : '  [' + (typeof detail === 'string' ? detail.slice(0, 300) : JSON.stringify(detail).slice(0, 300)) + ']'));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout) => {
  const end = Date.now() + (timeout || 20000);
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(250); }
};

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/index.html?debug=1&pickers=input';

const browser = await chromium.launch();
const bad = [];
const open = async (who) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => bad.push(who + ' pageerror: ' + e.message.slice(0, 160)));
  page.on('response', async (res) => {
    const u = res.url();
    if (!u.includes('supabase.co') || res.status() < 400 || u.includes('grant_type=password')) return;
    let body = '';
    try { body = await res.text(); } catch (err) { /* no body */ }
    if (body.includes('22P02') || body.includes('duplicate key') || body.includes('user_already_exists')) return;
    bad.push(who + ' ' + res.status() + ' ' + res.request().method() + ' ' + u.slice(24, 130) + ' ' + body.slice(0, 120));
  });
  await page.goto(base);
  await page.waitForSelector('#login-form [name="username"]', { timeout: 30000 });
  return page;
};
const signUpAs = async (page, s) => {
  await page.click('[data-action="auth-tab"][data-tab="signup"]');
  await page.fill('#signup-form [name="fullName"]', s.fullName);
  await page.fill('#signup-form [name="studentClass"]', s.className);
  await page.fill('#signup-form [name="username"]', s.username);
  await page.fill('#signup-form [name="password"]', s.password);
  await page.click('#signup-form button[type="submit"]');
  const okSignup = await page.waitForSelector('.sidebar', { timeout: 40000 }).then(() => true, () => false);
  if (okSignup) return true;
  // The account may be left over from an earlier run: sign in instead.
  await page.reload();
  await page.waitForSelector('#login-form [name="username"]', { timeout: 20000 });
  await page.fill('#login-form [name="username"]', s.username);
  await page.fill('#login-form [name="password"]', s.password);
  await page.click('#login-form button[type="submit"]');
  return page.waitForSelector('.sidebar', { timeout: 40000 }).then(() => true, () => false);
};
const nav = (page, route) => page.locator('[data-action="nav"][data-route="' + route + '"]:visible').first().click();

const A = await open('A(testst1)');
const B = await open('B(testst2)');

try {
  check('student one signs up', await signUpAs(A, { fullName: 'Story One', className: 'S5 MCE', username: 'testst1', password: 'testst1pass' }));
  check('student two signs up', await signUpAs(B, { fullName: 'Story Two', className: 'S4 PCB', username: 'testst2', password: 'testst2pass' }));

  // --- a product -------------------------------------------------------
  await nav(A, 'feed');
  await A.click('[data-action="new-product"]');
  await A.fill('#product-form [name="title"]', 'Zz story test book');
  await A.fill('#product-form [name="price"]', '1500');
  await A.setInputFiles('#product-photo-input', path.join(fixtures, 'books.jpg'));
  await A.waitForFunction(() => { const img = document.getElementById('product-photo-preview'); return img && !img.hidden; }, null, { timeout: 25000 });
  await A.click('#product-form button[type="submit"]');
  const ownCard = await until(async () => A.evaluate(() => Array.from(document.querySelectorAll('.product__title, .pcard__title, h3')).some((e) => (e.textContent || '').includes('Zz story test book'))), 15000);
  check('the listing shows on the seller screen', !!ownCard, await A.evaluate(() => document.body.innerText.slice(0, 400)));
  const otherCard = await until(async () => B.evaluate(() => Array.from(document.querySelectorAll('h3')).some((e) => (e.textContent || '').includes('Zz story test book'))), 20000);
  check('the listing shows on the other student screen', !!otherCard, await B.evaluate(() => document.body.innerText.slice(0, 400)));
  check('the photo of the listing loads', !!(await until(async () => B.evaluate(() => Array.from(document.images).some((i) => /supabase|blob:/.test(i.currentSrc) && i.naturalWidth > 0)), 15000)));

  // --- a story ---------------------------------------------------------
  await nav(A, 'feed');
  const before = await A.evaluate(() => ({ items: document.querySelectorAll('.story-item').length, stories: window.sokoskoolDebug.state().stories.length }));
  await A.locator('[data-action="add-story"]:visible').first().click();
  await A.setInputFiles('#story-photo-input', path.join(fixtures, 'story_campus.jpg'));
  await A.waitForFunction(() => { const b = document.getElementById('story-submit'); return b && !b.disabled; }, null, { timeout: 25000 });
  await A.click('#story-submit');
  const ownBar = await until(async () => A.evaluate(() => {
    const el = document.querySelector('.story-item--me .story-item__btn');
    return !!el && el.getAttribute('data-action') === 'open-story';
  }), 20000);
  check('my own story appears in the story bar', !!ownBar, JSON.stringify(before));
  const otherBar = await until(async () => B.evaluate(() => document.querySelectorAll('.story-item').length >= 2), 25000);
  check('the other student sees my story in the story bar', !!otherBar);
  // open the story on the other screen and see the photo paint
  await B.locator('.story-item:not(.story-item--me) .story-item__btn').first().click();
  const painted = await until(async () => B.evaluate(() => {
    const img = document.querySelector('.story-viewer .story-img');
    return !!img && img.complete && img.naturalWidth > 0 ? img.currentSrc : null;
  }), 20000);
  check('the story opens and its photo really loads', !!painted, painted || await B.evaluate(() => document.querySelector('#story-root') ? document.querySelector('#story-root').innerText.slice(0, 200) : 'no story root'));
  await B.keyboard.press('Escape');

  // --- after a reload --------------------------------------------------
  await A.reload();
  await A.waitForSelector('.sidebar', { timeout: 30000 });
  const stillListed = await until(async () => A.evaluate(() => Array.from(document.querySelectorAll('h3')).some((e) => (e.textContent || '').includes('Zz story test book'))), 25000);
  const stillStory = await until(async () => A.evaluate(() => { const el = document.querySelector('.story-item--me .story-item__btn'); return !!el && el.getAttribute('data-action') === 'open-story'; }), 25000);
  check('the listing is still there after a reload', !!stillListed);
  check('the story is still there after a reload', !!stillStory);

  // --- cleanup ---------------------------------------------------------
  await A.evaluate(async () => {
    const d = window.sokoskoolDebug;
    const c = d.cloud;
    const me = d.currentUser();
    for (const p of d.state().products.filter((x) => x.title === 'Zz story test book')) {
      await c.remove('products', p.id);
      if (p.photoPath) await c.deleteFile(p.photoPath);
    }
    for (const s of d.state().stories.filter((x) => x.userId === me.id)) {
      await c.remove('stories', s.id);
      await c.deleteStored({ url: s.media, path: s.mediaPath });
    }
    for (const n of d.state().notifications.slice()) await c.remove('notifications', n.id);
  });
  await sleep(2000);
  check('the run cleaned up after itself', !!(await until(async () => (await A.evaluate(() => window.sokoskoolDebug.state().products.filter((p) => p.title === 'Zz story test book').length)) === 0)));
  check('no unexpected request failed', bad.length === 0, bad.slice(0, 4).join(' | '));
} catch (err) {
  check('the story run completed', false, String(err && err.message));
} finally {
  if (bad.length) console.log('problems:\n  ' + bad.slice(0, 8).join('\n  '));
  await browser.close();
  server.close();
  console.log(failed ? failed + ' failed' : 'all ok');
  process.exit(failed ? 1 : 0);
}
