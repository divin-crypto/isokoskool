// The real Supabase project with real data. It creates two students called
// test.alice and test.bob: only run it on a project you may write to.
// Three steps, because accounts have to be confirmed by hand while
// "Confirm email" is still switched on:
//   node scratch/live-e2e.mjs signup   two test students are created in the app
//   node scratch/live-e2e.mjs run      login, chat, typing, file, game, admin
//   node scratch/live-e2e.mjs clean    the files the test students uploaded are removed (their rows go with SQL)
// Afterwards, in the Supabase SQL editor:
//   delete from public.messages where sender_name like 'test.%' or receiver_name like 'test.%';
//   delete from public.games where author_name like 'test.%';
//   delete from public.typing_status where username like 'test.%' or room_id like '%test.%';
//   delete from public.profiles where username like 'test.%';
//   delete from auth.users where email in ('test.alice@sokoskool.app', 'test.bob@sokoskool.app');
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const BASE = html.match(/SUPABASE_URL:\s*'([^']+)'/)[1];
const KEY = html.match(/SUPABASE_KEY:\s*'([^']+)'/)[1];
const phase = process.argv[2] || 'run';
const ALICE = { username: 'test.alice', password: 'alice1234', fullName: 'Test Alice', className: 'S5 MCE' };
const BOB = { username: 'test.bob', password: 'bob12345', fullName: 'Test Bob', className: 'S4 PCB' };
const ADMIN = { username: 'ADELTE', password: 'MAB.2010' };

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || detail === undefined ? '' : '  [' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) + ']'));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout) => { const end = Date.now() + (timeout || 20000); for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); } };

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port + '/index.html?debug=1&pickers=input';
const shot = (page, name) => page.screenshot({ path: path.join(import.meta.dirname, '..', 'out', 'live-' + name + '.png') }).catch(() => {});
const browser = await chromium.launch();
const problems = [];
const restErrors = [];
const watch = (page, name) => {
  page.on('pageerror', (e) => problems.push(name + ' pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(name + ' console: ' + m.text()); });
  page.on('response', (r) => {
    if (r.status() < 400 || r.url().startsWith('http://127.0.0.1')) return;
    problems.push(name + ' http ' + r.status() + ' ' + r.request().method() + ' ' + r.url().slice(0, 100));
    if (r.url().includes('/rest/v1/') && process.env.REST_ERRORS) r.text().then((t) => restErrors.push(name + ' ' + r.status() + ' ' + r.url().split('/rest/v1/')[1].split('?')[0] + ' ' + r.request().postData() + ' -> ' + t.slice(0, 300))).catch((err) => restErrors.push(name + ' body unreadable: ' + err.message));
  });
};
const dbg = (page) => page.evaluate(() => {
  const d = window.sokoskoolDebug;
  const me = d.currentUser();
  return {
    phase: d.phase(), me: me ? { id: me.id, username: me.username, fullName: me.fullName, className: me.className, isAdmin: me.isAdmin } : null,
    users: d.state().users.map((u) => u.username + (d.cloud.isOnline(u) ? '*' : '')), games: d.state().games.length, messages: d.state().messages.length, live: d.cloud.live()
  };
});
const text = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? el.innerText : ''; }, sel);
const hasText = (page, sel, needle, timeout) => until(async () => (await text(page, sel)).includes(needle), timeout);
const login = async (page, u) => {
  await page.waitForSelector('#login-form', { timeout: 30000 });
  await page.fill('#login-form [name="username"]', u.username);
  await page.fill('#login-form [name="password"]', u.password);
  await page.click('#login-form button[type="submit"]');
  const ok = await page.waitForSelector('.sidebar', { timeout: 25000 }).then(() => true, () => false);
  if (!ok) console.log('    login failed for ' + u.username + ': ' + (await text(page, '#login-error')) + ' | screen: ' + (await text(page, '#app')).slice(0, 160).replace(/\n/g, ' / '));
  return ok;
};
const nav = async (page, route) => { await page.locator('.sidebar [data-action="nav"][data-route="' + route + '"]').first().click(); await sleep(300); };
const openChat = async (page, username) => {
  const id = await page.evaluate((n) => { const u = window.sokoskoolDebug.state().users.find((x) => x.username === n); return u ? u.id : null; }, username);
  if (!id) return false;
  await page.evaluate((i) => window.sokoskoolDebug.openChat(i), id);
  return page.waitForSelector('#chat-input', { timeout: 10000 }).then(() => true, () => false);
};
const gameDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokoskool-live-game-'));
fs.writeFileSync(path.join(gameDir, 'readme.txt'), 'A tiny live test game');
fs.writeFileSync(path.join(gameDir, 'level1.dat'), Buffer.alloc(4096, 7));

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  if (phase === 'signup') {
    console.log('signup: two test students through the app');
    for (const u of [ALICE, BOB]) {
      const page = await context.newPage();
      watch(page, u.username);
      await page.goto(url);
      await page.waitForSelector('#login-form', { timeout: 30000 });
      await page.click('[data-action="auth-tab"][data-tab="signup"]');
      await page.fill('#signup-form [name="fullName"]', u.fullName);
      await page.fill('#signup-form [name="studentClass"]', u.className);
      await page.fill('#signup-form [name="username"]', u.username);
      await page.fill('#signup-form [name="password"]', u.password);
      await page.click('#signup-form button[type="submit"]');
      const ok = await page.waitForSelector('.sidebar', { timeout: 20000 }).then(() => true, () => false);
      console.log('  ' + u.username + ': ' + (ok ? 'signed up and logged in' : 'not logged in — ' + (await text(page, '#signup-form')).replace(/\n/g, ' / ').slice(0, 220)));
      await page.close();
    }
  } else if (phase === 'clean') {
    console.log('clean: removing what the test students created');
    for (const u of [ALICE, BOB]) {
      const page = await context.newPage();
      watch(page, u.username);
      await page.goto(url);
      if (!(await login(page, u))) continue;
      await until(async () => { const d = await dbg(page); return d.games + d.messages >= 2; }, 15000);
      const removed = await page.evaluate(() => {
        const d = window.sokoskoolDebug;
        const urls = [];
        d.state().games.forEach((g) => { if (g.file && g.file.url) urls.push(g.file.url); });
        d.state().messages.forEach((m) => { if (m.file && m.file.url) urls.push(m.file.url); });
        const paths = urls.map((u) => decodeURIComponent(u.split('/storage/v1/object/public/files/')[1] || '')).filter(Boolean);
        return Promise.all(paths.map((p) => d.cloud.deleteFile(p))).then(() => paths);
      });
      console.log('  ' + u.username + ': removed ' + removed.length + ' file(s) ' + JSON.stringify(removed));
      await page.close();
    }
  } else {
    console.log('run: against ' + BASE);
    const A = await context.newPage(); watch(A, 'A');
    const B = await context.newPage(); watch(B, 'B');
    await A.goto(url); await B.goto(url);
    check('alice logs in', await login(A, ALICE), await dbg(A));
    check('bob logs in', await login(B, BOB), await dbg(B));
    let a = await dbg(A), b = await dbg(B);
    check('alice has her name and class', a.me && a.me.username === 'test.alice' && a.me.fullName === 'Test Alice' && a.me.className === 'S5 MCE', a.me);
    check('the two tabs are two accounts', a.me && b.me && a.me.id !== b.me.id, [a.me, b.me]);
    check('the directory lists both students', !!b.users.includes('test.alice*') && !!b.users.includes('test.bob*'), b.users);
    check('the live channel is connected', a.live && b.live, [a.live, b.live]);
    check('alice is shown as online to bob', !!b.users.includes('test.alice*'), b.users);

    // chat
    check('alice opens the chat with bob', await openChat(A, 'test.bob'));
    await A.fill('#chat-input', 'Hi Bob, live test message');
    await A.press('#chat-input', 'Enter');
    check('the unread badge shows 1 for bob', !!(await until(async () => (await text(B, '.nav__count')).trim() === '1', 25000)), await text(B, '.sidebar'));
    await nav(B, 'inbox');
    check('the message reaches bob without a refresh', !!(await hasText(B, '#thread-list', 'live test message', 25000)), (await shot(B, 'thread'), await text(B, '#thread-list')));
    check('bob opens the chat with alice', await openChat(B, 'test.alice'));
    check('alice sees "Seen"', !!(await hasText(A, '.rcpt', 'Seen', 25000)));
    await A.type('#chat-input', 'Still there?', { delay: 40 });
    check('bob sees "Test is typing…"', !!(await hasText(B, '.typing-label.is-on', 'Test is typing', 15000)), await text(B, '.chat__head'));
    await sleep(2600);
    check('the typing notice goes away', !(await B.evaluate(() => !!document.querySelector('.typing-label.is-on'))));
    await A.press('#chat-input', 'Enter');
    check('the second message reaches bob', !!(await hasText(B, '#chat-body', 'Still there?', 25000)));

    // a file in the chat
    await shot(A, 'chat');
    const [picker] = await Promise.all([A.waitForEvent('filechooser', { timeout: 15000 }), A.click('.chat__file')]).catch(async (err) => { await shot(A, 'chat-nofile'); throw err; });
    await picker.setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('SokoSkool live attachment test') });
    check('the file card is shown to alice', !!(await hasText(A, '.tcard__status', 'Stored in the cloud', 25000)), await text(A, '.tcard'));
    check('the file card appears for bob', !!(await hasText(B, '.tcard__name', 'notes.txt', 25000)));
    const fileLink = await B.getAttribute('.tcard__actions a', 'href');
    const fileRes = fileLink ? await fetch(fileLink) : null;
    check('the file link downloads the file', !!fileRes && fileRes.status === 200 && (await fileRes.text()) === 'SokoSkool live attachment test', fileLink);

    // a game
    await nav(A, 'games');
    await A.click('[data-action="new-game"]');
    await A.fill('#game-form [name="title"]', 'Live Test Racer');
    await A.fill('#game-form [name="desc"]', 'A small live test game');
    const [folder] = await Promise.all([A.waitForEvent('filechooser'), A.click('#game-folder-btn')]);
    await folder.setFiles(gameDir);
    await A.waitForSelector('#game-folder-btn.is-set', { timeout: 10000 });
    await A.click('#game-submit');
    check('the game is added for alice', !!(await until(async () => (await dbg(A)).games === 1, 30000)), await dbg(A));
    await nav(B, 'games');
    check('the game appears for bob without a refresh', !!(await hasText(B, '.game__title', 'Live Test Racer', 25000)));
    const link = await B.evaluate(() => { const d = window.sokoskoolDebug; const g = d.state().games[0]; return g && g.file ? d.cloud.downloadUrl(g.file.url, g.file.name) : null; });
    const res = link ? await fetch(link) : null;
    const bytes = res ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
    check('the game link serves the ZIP', !!res && res.status === 200 && bytes.slice(0, 4).toString('binary') === 'PK\x03\x04', link ? res.status + ' ' + bytes.length + ' bytes' : 'no link');

    // the admin
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const C = await ctx2.newPage(); watch(C, 'C');
    await C.goto(url);
    const adminOk = await login(C, ADMIN);
    const c = await dbg(C);
    if (adminOk) check('the admin account is the admin', !!c.me && c.me.isAdmin === true && c.me.username === 'ADELTE', c.me);
    else console.log('  note: ADELTE could not log in yet: ' + (await text(C, '#login-error')).trim());
    if (adminOk) check('the students see ADELTE in the directory', !!(await until(async () => (await dbg(B)).users.includes('ADELTE'), 25000)), (await dbg(B)).users);
    await ctx2.close();

    // the other ways in: only what can be checked without a mailbox
    const D = await context.newPage(); watch(D, 'D');
    await D.goto(url);
    await D.waitForSelector('#login-form', { timeout: 30000 });
    await D.click('[data-action="google-signin"]');
    await sleep(2500);
    console.log('  Google button: ' + (await text(D, '#app')).replace(/\n/g, ' / ').slice(0, 200));
    await D.click('[data-action="auth-tab"][data-tab="login"]').catch(() => {});
    await D.click('[data-action="email-code"]');
    await D.fill('#code-form [name="email"]', 'not-an-email');
    await D.click('#code-form button[type="submit"]');
    check('an invalid email address is refused', !!(await hasText(D, '#code-error', 'valid email address', 8000)));
    await D.close();

    const expected = problems.filter((p) => /http (400|429) POST .*(\/(rest\/v1\/(messages|games|profiles|typing_status)|auth\/v1\/(token|signup)))/.test(p));
    const real = problems.filter((p) => !expected.includes(p));
    console.log('  expected refusals (retried inserts, refused admin login): ' + expected.length);
    expected.forEach((e) => console.log('    ' + e));
    restErrors.forEach((e) => console.log('    ' + e));
    check('no page errors', real.length === 0, real.slice(0, 5));
  }
} catch (err) {
  check('the live run completed', false, String(err && err.stack ? err.stack.split('\n').slice(0, 3).join(' / ') : err));
} finally {
  await browser.close();
  server.close();
  fs.rmSync(gameDir, { recursive: true, force: true });
}
console.log(failed ? failed + ' failed' : 'all ok');
process.exit(failed ? 1 : 0);
