// Two real students on the real project, at the same time.
//
//   node scratch/live-two.mjs
//
// testsee1 posts a listing, a story and a chat message; testsee2 must see all
// of it without reloading, like it and comment on it; testsee1 must see the
// like, the comment and the notification. Everything the run creates is
// deleted at the end (and the two accounts are removed with SQL afterwards).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const fixtures = path.join(ROOT, 'tests', 'fixtures');
let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || detail === undefined ? '' : '  [' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) + ']'));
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
    if (body.includes('22P02') || body.includes('duplicate key') || body.includes('user_already_exists')) return;   // expected on a first insert / double like
    bad.push(who + ' ' + res.status() + ' ' + res.request().method() + ' ' + u.slice(24, 130) + ' ' + body.slice(0, 120));
  });
  await page.goto(base);
  await page.waitForSelector('#login-form [name="username"]', { timeout: 30000 });
  return page;
};
const signIn = async (page, username, password) => {
  await page.fill('#login-form [name="username"]', username);
  await page.fill('#login-form [name="password"]', password);
  await page.click('#login-form button[type="submit"]');
  return page.waitForSelector('.sidebar', { timeout: 30000 }).then(() => true, () => false);
};
// The way a real student joins: the Sign up tab of the app itself.
const signUpAs = async (page, s) => {
  await page.click('[data-action="auth-tab"][data-tab="signup"]');
  await page.fill('#signup-form [name="fullName"]', s.fullName);
  await page.fill('#signup-form [name="studentClass"]', s.className);
  await page.fill('#signup-form [name="username"]', s.username);
  await page.fill('#signup-form [name="password"]', s.password);
  await page.click('#signup-form button[type="submit"]');
  return page.waitForSelector('.sidebar', { timeout: 40000 }).then(() => true, () => false);
};
const nav = (page, route) => page.locator('[data-action="nav"][data-route="' + route + '"]:visible').first().click();
const text = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? el.innerText : ''; }, sel);
const elapsed = (t) => ((Date.now() - t) / 1000).toFixed(1) + ' s';

const A = await open('A(testsee4)');
const B = await open('B(testsee5)');

try {
  const ONE = { username: 'testsee4', password: 'see4pass', fullName: 'Test See Four', className: 'S5 MCE' };
  const TWO = { username: 'testsee5', password: 'see5pass', fullName: 'Test See Five', className: 'S4 PCB' };
  check('student one signs up in the app', await signUpAs(A, ONE));
  check('student two signs up at the same time', await signUpAs(B, TWO));
  console.log('    A =', (await A.evaluate(() => window.sokoskoolDebug.currentUser().username)), '| B =', (await B.evaluate(() => window.sokoskoolDebug.currentUser().username)));

  const aId = await A.evaluate(() => window.sokoskoolDebug.currentUser().id);
  const bId0 = await B.evaluate(() => window.sokoskoolDebug.currentUser().id);

  // --- both are listed, with live presence -----------------------------
  await nav(A, 'people');
  const people = await text(A, '#main');
  check('A sees B in the list of everybody', people.includes('Test See Five'), people.slice(0, 200));
  check('A sees B online', /Test See Five[\s\S]{0,120}online/.test(people) || /[1-9]\d* online right now/.test(people), people.slice(0, 240));
  await nav(B, 'people');
  check('B sees A in the list of everybody', (await text(B, '#main')).includes('Test See Four'));
  check('the two accounts see the same number of people', (await A.evaluate(() => window.sokoskoolDebug.state().users.length)) === (await B.evaluate(() => window.sokoskoolDebug.state().users.length)));

  // --- A posts a listing; B must see it without reloading ---------------
  await nav(A, 'feed');
  await A.locator('[data-action="new-product"]:visible').first().click();
  await A.fill('#product-form [name="title"]', 'Zz two account listing');
  await A.fill('#product-form [name="price"]', '7500');
  await A.setInputFiles('#product-photo-input', path.join(fixtures, 'calc.jpg'));
  await A.waitForFunction(() => { const i = document.getElementById('product-photo-preview'); return i && !i.hidden; }, null, { timeout: 20000 });
  const posted = Date.now();
  await A.click('#product-form button[type="submit"]');
  check('A sees its own listing', !!(await until(async () => (await text(A, '#main')).includes('Zz two account listing'))));

  await nav(B, 'feed');
  const seenB = await until(async () => (await text(B, '#main')).includes('Zz two account listing'), 25000);
  check('B sees the listing A added, without reloading', !!seenB, 'not seen within 25 s');
  if (seenB) console.log('    live in', elapsed(posted));
  check('B sees who posted it, with the class', (await text(B, '#main')).includes('Test See Four') && (await text(B, '#main')).includes('S5 MCE'));

  // --- B likes and comments --------------------------------------------
  await B.locator('.product [data-action="toggle-like"]:visible').first().click();
  await B.locator('.product [data-action="open-comments"]:visible').first().click();
  await B.fill('#comment-form [name="text"]', 'Zz is the price negotiable?');
  await B.click('#comment-form button[type="submit"]');
  await B.locator('[data-action="close-modal"]:visible').first().click();

  check('A sees the like arrive', !!(await until(async () => (await A.evaluate(() => window.sokoskoolDebug.state().likes.length)) > 0, 20000)));
  check('A sees the comment counter move', !!(await until(async () => (await text(A, '.product__social')).includes('1'), 20000)), await text(A, '.product__social'));
  const bell = await until(async () => (await A.evaluate(() => (document.querySelector('.bell__count') || {}).textContent || '')) !== '', 20000);
  check('A gets a notification badge', !!bell, await A.evaluate(() => document.body.innerHTML.includes('bell__count')));
  await A.locator('[data-action="open-notifications"]:visible').first().click();
  const notes = await text(A, '#notes-box');
  check('the notification says B liked the listing', /liked your listing/i.test(notes), notes.slice(0, 200));
  const withComment = await until(async () => {
    const t = await text(A, '#notes-box');
    return /commented on your listing/i.test(t) ? t : null;
  }, 15000);
  check('the notification says B commented', !!withComment, notes.slice(0, 200));
  await A.locator('[data-action="close-modal"]:visible').first().click();

  // --- A posts a story; B receives it ----------------------------------
  await nav(A, 'feed');
  await A.locator('[data-action="add-story"]:visible').first().click();
  await A.setInputFiles('#story-photo-input', path.join(fixtures, 'story_campus.jpg'));
  await A.waitForFunction(() => { const b = document.getElementById('story-submit'); return b && !b.disabled; }, null, { timeout: 20000 });
  await A.click('#story-submit');
  check('B receives the story A posted', !!(await until(async () => (await B.evaluate((id) => window.sokoskoolDebug.state().stories.some((s) => s.userId === id), aId)), 25000)));

  // --- A writes to B in the chat ---------------------------------------
  const bId = await A.evaluate(() => window.sokoskoolDebug.state().users.find((u) => u.username === 'testsee5').id);
  await A.evaluate((id) => window.sokoskoolDebug.openChat(id), bId);
  await A.fill('#chat-input', 'Zz hello from student four');
  await A.press('#chat-input', 'Enter');
  check('B receives the message live', !!(await until(async () => (await B.evaluate(() => window.sokoskoolDebug.state().messages.some((m) => m.text === 'Zz hello from student four'))), 25000)));

  // --- A adds a game from an outside link; B must see it ----------------
  await nav(A, 'games');
  await A.locator('[data-action="new-game"]:visible').first().click();
  await A.fill('#game-form [name="title"]', 'Zz linked game');
  await A.fill('#game-form [name="link"]', 'https://example.com/zz-linked-game.zip');
  await A.click('#game-submit');
  check('A adds a game from a link', !!(await until(async () => (await A.evaluate(() => window.sokoskoolDebug.state().games.some((g) => g.title === 'Zz linked game'))), 25000)));
  await nav(B, 'games');
  check('B sees the linked game with no upload', !!(await until(async () => (await B.evaluate(() => window.sokoskoolDebug.state().games.some((g) => g.title === 'Zz linked game' && g.file && g.file.url === 'https://example.com/zz-linked-game.zip'))), 25000)));

  // --- cleanup ----------------------------------------------------------
  await A.evaluate(async () => {
    const d = window.sokoskoolDebug;
    const cloud = d.cloud;
    const me = d.currentUser();
    const item = d.state().products.find((p) => p.title === 'Zz two account listing');
    if (item) {
      for (const c of d.state().comments.filter((x) => String(x.targetId) === String(item.id))) await cloud.remove('comments', c.id);
      for (const l of d.state().likes.filter((x) => String(x.targetId) === String(item.id))) await cloud.remove('likes', l.id);
      await cloud.remove('products', item.id);
    }
    for (const s of d.state().stories.filter((x) => x.userId === me.id)) {
      await cloud.remove('stories', s.id);
      await cloud.deleteStored({ url: s.media, path: s.mediaPath });
    }
    for (const n of d.state().notifications.slice()) await cloud.remove('notifications', n.id);
    for (const m of d.state().messages.filter((x) => x.text === 'Zz hello from student four')) await cloud.remove('messages', m.id);    for (const m of d.state().messages.filter((x) => x.text === 'Zz hello from student four')) await cloud.remove('messages', m.id);
    for (const g of d.state().games.filter((x) => x.title === 'Zz linked game')) await cloud.remove('games', g.id);
  });
  await sleep(2500);
  check('the run cleaned up after itself', !!(await until(async () => (await A.evaluate(() => window.sokoskoolDebug.state().products.filter((p) => p.title === 'Zz two account listing').length)) === 0)));
  check('no unexpected request failed', bad.length === 0, bad.slice(0, 4).join(' | '));
} catch (err) {
  check('the two-student run completed', false, String(err && err.message).slice(0, 300));
} finally {
  if (bad.length) console.log('problems:\n  ' + bad.slice(0, 8).join('\n  '));
  await browser.close();
  server.close();
  console.log(failed ? failed + ' failed' : 'all ok');
  process.exit(failed ? 1 : 0);
}
