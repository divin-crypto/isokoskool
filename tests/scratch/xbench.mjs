// Cross-page benchmark of the app's own transfer path: one device sends a 40 MB file to
// another through the relay's signaling, straight to disk on both ends.
// Run: node scratch/xbench.mjs            (current build)
//      VARIANT=ordered node scratch/xbench.mjs   (a patched copy of the build, see below)
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';

const root = path.resolve(import.meta.dirname, '..', '..');
const appFile = path.join(root, 'index.html');
const port = 9300 + Math.floor(Math.random() * 300);
const base = 'http://localhost:' + port + '/';
const relay = spawn(process.execPath, [path.join(root, 'server', 'relay.js'), '--port', String(port), '--quiet'], { stdio: 'ignore' });
for (let i = 0; i < 50; i++) {
  const ok = await new Promise((res) => http.get(base + 'healthz', (r) => { r.resume(); res(r.statusCode === 200); }).on('error', () => res(false)));
  if (ok) break;
  await new Promise((r) => setTimeout(r, 100));
}

const VARIANTS = {
  ordered: [["pc.createDataChannel('file', { ordered: false })", "pc.createDataChannel('file', { ordered: true })"]],
  ahead32: [["const MAX_AHEAD = 8;", "const MAX_AHEAD = 32;"]],
  chunk64: [["const MAX_CHUNK = 256 * 1024 - 8;", "const MAX_CHUNK = 64 * 1024 - 8;"]],
  water: [
    ["const HIGH_WATER = 4 * 1024 * 1024;", "const HIGH_WATER = 16 * 1024 * 1024;"],
    ["const LOW_WATER = 512 * 1024;", "const LOW_WATER = 2 * 1024 * 1024;"],
    ["const WINDOW = 16 * 1024 * 1024;", "const WINDOW = 64 * 1024 * 1024;"]
  ],
  batch8: [["const BATCH_BYTES = 2 * 1024 * 1024;", "const BATCH_BYTES = 8 * 1024 * 1024;"]],
  batch4: [["const BATCH_BYTES = 2 * 1024 * 1024;", "const BATCH_BYTES = 4 * 1024 * 1024;"]],
  water8: [
    ["const HIGH_WATER = 4 * 1024 * 1024;", "const HIGH_WATER = 8 * 1024 * 1024;"],
    ["const LOW_WATER = 512 * 1024;", "const LOW_WATER = 1 * 1024 * 1024;"],
    ["const WINDOW = 16 * 1024 * 1024;", "const WINDOW = 32 * 1024 * 1024;"]
  ],
  batch512: [["const BATCH_BYTES = 2 * 1024 * 1024;", "const BATCH_BYTES = 512 * 1024;"]],
  flush2: [["const FLUSH_MS = 20;", "const FLUSH_MS = 2;"]]
};
const variant = process.env.VARIANT || '';
let restore = null;
if (variant) {
  const src = fs.readFileSync(appFile, 'utf8');
  let out = src;
  for (const [a, b] of VARIANTS[variant] || []) {
    if (out.split(a).length !== 2) { console.log('variant ' + variant + ': pattern not found: ' + a); process.exit(2); }
    out = out.replace(a, b);
  }
  restore = () => fs.writeFileSync(appFile, src);
  fs.writeFileSync(appFile, out);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xbench-'));
const file = path.join(tmp, 'payload.bin');
const SIZE = Number(process.env.MB || 40) * 1024 * 1024;
fs.writeFileSync(file, crypto.randomBytes(SIZE));

const browser = await chromium.launch();
async function open(name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((memory) => {
    if (memory) Object.defineProperty(navigator, 'storage', { value: undefined, configurable: true });
    Object.defineProperty(window, 'showOpenFilePicker', { value: undefined, configurable: true });
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: async (o) => {
        const dir = await navigator.storage.getDirectory();
        return dir.getFileHandle('received-' + ((o && o.suggestedName) || 'file'), { create: true });
      }
    });
  }, process.env.SINK === 'memory');
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  await page.goto(base + '?debug=1');
  await page.waitForSelector('#login-form');
  await page.click('[data-tab="signup"]');
  await page.fill('#signup-form [name="fullName"]', name);
  await page.fill('#signup-form [name="studentClass"]', 'S5 MCE');
  await page.fill('#signup-form [name="username"]', name.toLowerCase());
  await page.fill('#signup-form [name="password"]', 'pass1234');
  await page.click('#signup-form button[type="submit"]');
  await page.waitForSelector('.sidebar');
  await page.click('.sidebar [data-route="inbox"]');
  await page.waitForSelector('.conn--server', { timeout: 8000 });
  return page;
}

try {
  const A = await open('Alice');
  const B = await open('Bob');
  await B.click('[data-action="inbox-new"]');
  await B.fill('#new-chat-search', 'Alice');
  await B.waitForSelector('#new-chat-list .user-row__main');
  await B.click('#new-chat-list .user-row__main');
  await B.waitForSelector('#chat-input');
  await B.fill('#chat-input', 'hello');
  await B.press('#chat-input', 'Enter');
  await A.waitForSelector('.thread', { timeout: 10000 });
  await A.click('.thread');
  await A.waitForSelector('#chat-input');

  const runs = [];
  for (let i = 0; i < Number(process.env.RUNS || 3); i++) {
    const [chooser] = await Promise.all([A.waitForEvent('filechooser'), A.click('.chat__head [data-action="inbox-send-file"]')]);
    await chooser.setFiles(file);
    await B.waitForSelector('.tcard [data-action="transfer-accept"]', { timeout: 15000 });
    const t0 = Date.now();
    await B.locator('.tcard').last().locator('[data-action="transfer-accept"]').click();
    await B.waitForFunction(() => {
      const l = document.querySelectorAll('.tcard [data-tc-status]');
      const s = l.length ? l[l.length - 1].textContent : '';
      return /Saved to|failed|cancelled/i.test(s);
    }, null, { timeout: 120000 });
    const wall = (Date.now() - t0) / 1000;
    const status = await B.evaluate(() => { const l = document.querySelectorAll('.tcard [data-tc-status]'); return l[l.length - 1].textContent; });
    runs.push({ wall, status });
    console.log(`run ${i + 1}: ${(SIZE / 1048576 / wall).toFixed(1)} MB/s wall (${wall.toFixed(2)} s) — ${status.replace(/\s+/g, ' ')}`);
    await A.waitForFunction(() => { const l = document.querySelectorAll('.tcard [data-tc-status]'); return /Sent|failed|cancelled/i.test(l[l.length - 1].textContent); }, null, { timeout: 20000 });
  }
  const best = Math.max(...runs.map((r) => SIZE / 1048576 / r.wall));
  console.log((variant || 'base') + ': best ' + best.toFixed(1) + ' MB/s');
} catch (err) {
  console.log('FAILED ' + err.message);
} finally {
  await browser.close();
  relay.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
  if (restore) restore();
}
