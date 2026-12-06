// Peer-to-peer game sharing, on the real project.
//
//   node scratch/live-p2p.mjs
//
// Student A shares a game folder "from my device" (nothing is uploaded).
// Student B asks for it and must receive the whole ZIP over WebRTC, straight
// from A's browser. The two students are two real accounts on the real
// Supabase project; only the few kilobytes of WebRTC hand-shake go through
// Supabase Realtime.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || detail === undefined ? '' : '  [' + (typeof detail === 'string' ? detail.slice(0, 400) : JSON.stringify(detail).slice(0, 400)) + ']'));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout) => {
  const end = Date.now() + (timeout || 20000);
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(300); }
};

// A small game folder, 3 files, with a marker so the received ZIP can be checked.
const gameDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soko-p2p-'));
fs.writeFileSync(path.join(gameDir, 'readme.txt'), 'SokoSkool peer-to-peer transfer');
fs.writeFileSync(path.join(gameDir, 'level1.dat'), Buffer.alloc(300 * 1024, 7));
fs.mkdirSync(path.join(gameDir, 'data'));
fs.writeFileSync(path.join(gameDir, 'data', 'tiles.bin'), Buffer.alloc(700 * 1024, 3));

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/index.html?debug=1&pickers=input';

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream'] });
const bad = [];
const open = async (who) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => bad.push(who + ' pageerror: ' + e.message.slice(0, 200)));
  page.on('console', (m) => { const t = m.text(); if (process.env.P2P_DEBUG && /\[share\]|WebRTC|ICE/i.test(t)) console.log('    ' + who + '> ' + t.slice(0, 160)); });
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
  await page.reload();
  await page.waitForSelector('#login-form [name="username"]', { timeout: 20000 });
  await page.fill('#login-form [name="username"]', s.username);
  await page.fill('#login-form [name="password"]', s.password);
  await page.click('#login-form button[type="submit"]');
  return page.waitForSelector('.sidebar', { timeout: 40000 }).then(() => true, () => false);
};
const nav = (page, route) => page.locator('[data-action="nav"][data-route="' + route + '"]:visible').first().click();

const TITLE = 'Zz peer game ' + Date.now();
const A = await open('A(testpp1)');
const B = await open('B(testpp2)');

try {
  check('student one signs up', await signUpAs(A, { fullName: 'Peer One', className: 'S6 MPC', username: 'testpp1', password: 'testpp1pass' }));
  check('student two signs up', await signUpAs(B, { fullName: 'Peer Two', className: 'S6 MCE', username: 'testpp2', password: 'testpp2pass' }));

  await A.evaluate((t) => { window.__zz = t; }, TITLE);
  await B.evaluate((t) => { window.__zz = t; }, TITLE);

  // --- A shares a folder from the device ------------------------------
  await nav(A, 'games');
  await A.click('[data-action="new-game"]');
  await A.fill('#game-form [name="title"]', TITLE);
  const [folder] = await Promise.all([A.waitForEvent('filechooser'), A.click('#game-share-btn')]);
  await folder.setFiles(gameDir);
  const prepared = await until(async () => A.evaluate(() => document.querySelector('#game-share-btn.is-set') !== null), 40000);
  check('the folder is prepared for sharing', !!prepared, await A.evaluate(() => (document.getElementById('game-share-text') || {}).innerText || ''));
  await A.click('#game-submit');
  const shared = await until(async () => A.evaluate(() => {
    const g = window.sokoskoolDebug.state().games.find((x) => x.title === window.__zz);
    return g && g.file && g.file.p2p ? { size: g.size, url: g.file.url || null } : null;
  }), 40000);
  check('the game is listed as peer-to-peer', !!shared, JSON.stringify(shared));
  check('nothing was uploaded to storage', !!shared && !shared.url, shared ? String(shared.url) : 'no game');
  const kept = await until(async () => A.evaluate(async () => {
    const g = window.sokoskoolDebug.state().games.find((x) => x.title === window.__zz);
    return window.sokoskoolDebug.share.hasGame(g).then((yes) => yes);
  }), 20000);
  check('a copy is kept on the owner’s device', !!kept);

  // --- B asks A for it ------------------------------------------------
  await nav(B, 'games');
  const card = await until(async () => B.evaluate(() => {
    const el = Array.from(document.querySelectorAll('.game__title')).find((e) => e.textContent.includes(window.__zz));
    return !!el;
  }), 25000);
  check('the other student sees the game', !!card);
  const downloadPromise = B.waitForEvent('download', { timeout: 90000 }).catch(() => null);
  await B.click('[data-action="game-download"]');
  const download = await downloadPromise;
  check('the download starts without any upload', !!download, download ? download.suggestedFilename() : 'no download event');
  let received = null;
  if (download) {
    const target = path.join(os.tmpdir(), 'soko-received-' + Date.now() + '.zip');
    await download.saveAs(target);
    const bytes = fs.readFileSync(target);
    received = bytes;
    check('the whole file arrived', bytes.length > 1000 * 1024, String(bytes.length));
    check('it is a real ZIP', bytes.slice(0, 2).toString('latin1') === 'PK');
    check('the files inside survived the transfer', bytes.includes(Buffer.from('SokoSkool peer-to-peer transfer')));
  }

  // --- cleanup ---------------------------------------------------------
  await A.evaluate(async () => {
    const d = window.sokoskoolDebug;
    for (const g of d.state().games.filter((x) => x.title === window.__zz)) await d.cloud.remove('games', g.id);
  });
  await sleep(1500);
  check('the run cleaned up after itself', !!(await until(async () => (await A.evaluate(() => window.sokoskoolDebug.state().games.filter((x) => x.title === window.__zz).length)) === 0)));
  check('no unexpected request failed', bad.length === 0, bad.slice(0, 5).join(' | '));
} catch (err) {
  check('the peer-to-peer run completed', false, String(err && err.message));
} finally {
  if (bad.length) console.log('problems:\n  ' + bad.slice(0, 8).join('\n  '));
  await browser.close();
  server.close();
  console.log(failed ? failed + ' failed' : 'all ok');
  process.exit(failed ? 1 : 0);
}
