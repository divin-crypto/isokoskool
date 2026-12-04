// Cross-device test: separate browsers (separate storage) talk through the
// signaling relay, then move real files and whole game folders directly
// between them over WebRTC.
// Run: node p2p.mjs
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';

const root = path.resolve(import.meta.dirname, '..');
const port = 8200 + Math.floor(Math.random() * 400);
const base = 'http://localhost:' + port + '/';

let passed = 0, failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}
const section = (t) => console.log('\n== ' + t + ' ==');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const relay = spawn(process.execPath, [path.join(root, 'server', 'relay.js'), '--port', String(port), '--quiet'], { stdio: ['ignore', 'pipe', 'pipe'] });
relay.stderr.on('data', (d) => process.stderr.write('[relay] ' + d));
async function up() {
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise((res) => {
      http.get(base + 'healthz', (r) => { r.resume(); res(r.statusCode === 200); }).on('error', () => res(false));
    });
    if (ok) return true;
    await sleep(100);
  }
  return false;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sokoskool-p2p-'));
const smallFile = path.join(tmp, 'class-notes.zip');
fs.writeFileSync(smallFile, crypto.randomBytes(6 * 1024 * 1024));
const bigFile = path.join(tmp, 'game-demo.bin');
fs.writeFileSync(bigFile, crypto.randomBytes(24 * 1024 * 1024));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const smallHash = sha(fs.readFileSync(smallFile)), bigHash = sha(fs.readFileSync(bigFile));

// Game folders: [path inside the folder, bytes].
// Folders are filled inside the page from a per-file seed (xorshift32), so no big payload
// ever crosses the test channel and the expected hashes can be read back from the source.
const seedOf = (text) => crypto.createHash('sha256').update(text).digest().readUInt32LE(0) || 1;
const makeFolderSpec = (name, parts) => ({
  name,
  files: parts.map(([p, size]) => ({ path: p, size, seed: seedOf(name + '/' + p) }))
});
const freeFolder = makeFolderSpec('free-game', [['readme.txt', 1200], ['bin/game.dat', 3 * 1024 * 1024], ['data/level1.bin', 1024 * 1024], ['data/empty.txt', 0]]);
const paidFolder = makeFolderSpec('paid-game', [['setup.bin', 2 * 1024 * 1024], ['docs/manual.txt', 4096]]);
const fastFolder = makeFolderSpec('fast-game', [['big.bin', 40 * 1024 * 1024], ['small.txt', 2048]]);

const browser = await chromium.launch();
const errors = [];
const warns = [];

async function openDevice(name, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // Test-only shims: Playwright cannot drive the native file/folder dialogs, so the
  // pickers hand out real handles in the origin-private file system instead.
  await ctx.addInitScript((noFolderPicker) => {
    Object.defineProperty(window, 'showOpenFilePicker', { value: undefined, configurable: true });
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: async (o) => {
        const dir = await navigator.storage.getDirectory();
        return dir.getFileHandle('received-' + ((o && o.suggestedName) || 'file'), { create: true });
      }
    });
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      value: noFolderPicker ? undefined : async () => {
        const root = await navigator.storage.getDirectory();
        return root.getDirectoryHandle(window.__pickFolder || 'source', { create: true });
      }
    });
    const wsSend = WebSocket.prototype.send;
    window.__maxWs = 0;
    WebSocket.prototype.send = function (data) { window.__maxWs = Math.max(window.__maxWs, String(data).length); return wsSend.call(this, data); };
  }, !!opts.noFolderPicker);
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(name + ' console.error: ' + m.text());
    else if (m.type() === 'warning' && m.text().startsWith('[p2p]')) warns.push(name + ' ' + m.text());
  });
  page.on('pageerror', (e) => errors.push(name + ' pageerror: ' + e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(base + '?debug=1');
  await page.waitForSelector('#login-form');
  await page.click('[data-tab="signup"]');
  await page.fill('#signup-form [name="fullName"]', name);
  await page.fill('#signup-form [name="studentClass"]', 'S5 MCE');
  await page.fill('#signup-form [name="username"]', name.toLowerCase());
  await page.fill('#signup-form [name="password"]', 'pass1234');
  await page.click('#signup-form button[type="submit"]');
  await page.waitForSelector('.sidebar');
  return { ctx, page };
}

// Write a real folder tree into the page's origin-private file system.
async function makeFolder(page, spec) {
  await page.evaluate(async ({ name, files }) => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(name, { create: true });
    const STEP = 1024 * 1024;
    for (const f of files) {
      const parts = f.path.split('/');
      let d = dir;
      for (let i = 0; i < parts.length - 1; i++) d = await d.getDirectoryHandle(parts[i], { create: true });
      const fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
      const w = await fh.createWritable();
      let x = f.seed >>> 0;
      for (let left = f.size; left > 0; left -= STEP) {
        const u8 = new Uint8Array(Math.min(STEP, left));
        const view = new DataView(u8.buffer);
        for (let i = 0; i < u8.length; i += 4) {
          x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
          view.setUint32(i, x, true);
        }
        await w.write(u8);
      }
      await w.close();
    }
  }, spec);
}
// Every file under a folder of the origin-private file system, with its SHA-256.
const folderHashes = (page, name) => page.evaluate(async (n) => {
  const root = await navigator.storage.getDirectory();
  const out = {};
  const walk = async (d, prefix) => {
    for await (const [entryName, h] of d.entries()) {
      if (h.kind === 'directory') { await walk(h, prefix + entryName + '/'); continue; }
      const f = await h.getFile();
      const digest = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
      out[prefix + entryName] = { size: f.size, hash: Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('') };
    }
  };
  try {
    let dir = root;
    for (const part of n.split('/')) dir = await dir.getDirectoryHandle(part);
    await walk(dir, '');
  } catch (err) { return null; }
  return out;
}, name);
const sameFiles = (got, want) => !!got && Object.keys(want).length === Object.keys(got).length &&
  Object.keys(want).every((k) => got[k] && got[k].size === want[k].size && got[k].hash === want[k].hash);
const describeFiles = (got, want) => JSON.stringify({ got, want }).slice(0, 400);

// Hold back the sender's data channel to about `mbps` MB/s (one chunk always gets through
// per tick, so chunks larger than the tick's budget are not stuck forever).
async function throttleSender(page, mbps) {
  await page.evaluate((rate) => {
    const create = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function (label, opts) {
      const dc = create.call(this, label, opts);
      if (label !== 'file') return dc;
      const realSend = dc.send.bind(dc);
      const queue = [];
      const TICK = 10;
      const flush = () => {
        let budget = rate * 1024 * 1024 * TICK / 1000;
        while (queue.length && dc.readyState === 'open') {
          const b = queue.shift();
          realSend(b);
          budget -= b.byteLength;
          if (budget <= 0) break;
        }
        setTimeout(flush, TICK);
      };
      dc.send = (data) => { queue.push(data); };
      setTimeout(flush, TICK);
      return dc;
    };
  }, mbps);
}

// What does this device think about a game transfer, and what has really been written?
async function dumpGame(page, title) {
  const info = await page.evaluate((t) => {
    const g = Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t));
    const dbg = window.sokoskoolDebug;
    const live = dbg ? dbg.transfers.active().filter((x) => x.name === t || x.gameId) : [];
    const st = g && g.querySelector('.tcard [data-tc-status]');
    return {
      status: st ? st.textContent : '(no status)',
      maxWs: window.__maxWs,
      live: live.map((x) => ({ role: x.role, state: x.state, bytes: x.bytes, size: x.size, sent: x.fileSent, acked: x.fileAcked, written: x.fileWritten, received: x.fileReceived, credit: x.waitingCredit, buffer: x.waitingBuffer, queue: x.queue.length, readerDone: x.readerDone, error: x.error })),
    };
  }, title);
  const onDisk = await folderHashes(page, 'dest');
  console.log('    [' + title + '] ' + JSON.stringify(info));
  console.log('    on disk: ' + JSON.stringify(onDisk).slice(0, 300));
  console.log('    errors: ' + errors.join(' | '));
  console.log('    log:\n      ' + warns.slice(-40).join('\n      '));
}

// Switch a device on through the connection panel, the way a student would.
async function connectDevice(page) {
  await page.click('.sidebar [data-route="inbox"]');
  await page.click('[data-action="signal-settings"]');
  await page.waitForSelector('#connect-toggle');
  await page.check('#connect-toggle');
  await page.waitForSelector('.conn--server', { timeout: 8000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#modal-root .modal'), null, { timeout: 5000 });
}

async function openChat(page, peerName) {
  await page.click('.sidebar [data-route="inbox"]');
  await page.click('[data-action="inbox-new"]');
  await page.fill('#new-chat-search', peerName);
  await page.click('#new-chat-list .user-row__main');
  await page.waitForSelector('#chat-input');
}
const sendText = async (page, text) => { await page.fill('#chat-input', text); await page.press('#chat-input', 'Enter'); };
async function pickFile(page, selector, file) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click(selector)]);
  await chooser.setFiles(file);
}
const cardStatus = (page) => page.locator('.tcard [data-tc-status]').first().innerText();

// A minimal ZIP reader (stored entries) so the test checks the archive independently.
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw new Error('no end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[i] = c >>> 0; }
  const crc32 = (bytes) => { let c = 0xFFFFFFFF; for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const out = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lName = buf.readUInt16LE(offset + 26);
    const lExtra = buf.readUInt16LE(offset + 28);
    const start = offset + 30 + lName + lExtra;
    const data = buf.subarray(start, start + size);
    out[name] = { size, method, crcOk: method === 0 && crc32(data) === crc, hash: sha(data) };
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

try {
  check('Relay server starts', await up());
  const alice = await openDevice('Alice');
  const bob = await openDevice('Bob');
  const A = alice.page, B = bob.page;

  section('A new device is private');
  await A.click('.sidebar [data-route="inbox"]');
  check('The inbox says the device is private', (await A.locator('.conn--private').innerText()).includes('Private'), await A.locator('.inbox__conn').innerText());
  check('It explains that nothing is sent or received', (await A.locator('.inbox__private').innerText()).includes('nothing is sent or received'), await A.locator('.inbox__private').innerText());
  check('No student from another device is known', (await A.evaluate(() => window.sokoskoolDebug.signal.users().length)) === 0);
  check('Nothing was sent to the server', (await A.evaluate(() => window.__maxWs)) === 0);
  await A.click('[data-action="inbox-new"]');
  await A.fill('#new-chat-search', 'Bob');
  check('Bob, who signed up on another device, is not listed', (await A.locator('#new-chat-list .user-row__main').count()) === 0, await A.locator('#new-chat-list').innerText());
  await A.keyboard.press('Escape');
  await A.click('[data-action="inbox-new"]');
  await A.fill('#new-chat-search', 'ADELTE');
  await A.click('#new-chat-list .user-row__main');
  await A.waitForSelector('#chat-input');
  await A.click('.chat__head [data-action="inbox-send-file"]');
  await A.waitForSelector('.modal:has-text("Connect to other students first")', { timeout: 5000 });
  check('Sending a file asks to connect first', (await A.locator('.modal').innerText()).includes('This device is not connected'));
  await A.click('.modal [data-action="signal-settings"]');
  await A.waitForSelector('#connect-toggle');
  check('The connection panel offers the switch, off by default', !(await A.isChecked('#connect-toggle')));
  check('…and says what switching on shares', (await A.locator('.switch').innerText()).includes('students who are online see your name, class, photo'));
  await A.check('#connect-toggle');
  await A.waitForSelector('.conn--server', { timeout: 8000 });
  check('Switching it on connects to the relay', true);
  await A.keyboard.press('Escape');
  await connectDevice(B);

  section('Signaling through the relay');
  await A.click('.sidebar [data-route="inbox"]');
  await B.click('.sidebar [data-route="inbox"]');
  await A.waitForSelector('.conn--server', { timeout: 8000 });
  await B.waitForSelector('.conn--server', { timeout: 8000 });
  check('Both devices report a live server relay', true);
  check('Alice now sees Bob from the other device', (await A.evaluate(() => window.sokoskoolDebug.signal.users().map((u) => u.fullName))).includes('Bob'));

  await B.click('[data-action="inbox-new"]');
  await B.fill('#new-chat-search', 'Alice');
  await B.waitForSelector('#new-chat-list .user-row__main');
  check('Bob sees Alice from the other device', (await B.locator('#new-chat-list .user-row__main').innerText()).toLowerCase().includes('another device'));
  await B.click('#new-chat-list .user-row__main');
  await B.waitForSelector('#chat-input');
  await sendText(B, 'Hi Alice, are you online?');
  await A.waitForSelector('.thread', { timeout: 8000 });
  check('Alice receives the message through the relay', (await A.locator('.thread__preview').first().innerText()).includes('Hi Alice'));
  check('Alice sees Bob as online', await A.locator('.thread .presence.is-online').first().isVisible());
  const bobId = await A.locator('.thread').first().getAttribute('data-id');
  await A.click('.thread[data-id="' + bobId + '"]');
  await A.waitForSelector('#chat-input');
  await sendText(A, 'Yes Bob, send it over.');
  await B.waitForFunction(() => document.querySelector('#chat-body') && document.querySelector('#chat-body').innerText.includes('Yes Bob'), null, { timeout: 8000 });
  check('Bob receives the reply', true);

  section('Direct file transfer (6 MB), straight to disk');
  await pickFile(B, '.chat__head [data-action="inbox-send-file"]', smallFile);
  await A.waitForSelector('.tcard [data-action="transfer-accept"]', { timeout: 10000 });
  check('Alice gets a transfer card with a Download button', (await cardStatus(A)).includes('streams straight from'));
  check('Bob sees "waiting for them to accept"', (await cardStatus(B)).toLowerCase().includes('waiting for alice'));
  await A.click('.tcard [data-action="transfer-accept"]');
  await A.waitForFunction(() => { const s = document.querySelector('.tcard [data-tc-status]'); return s && /Saved to/.test(s.textContent); }, null, { timeout: 60000 });
  check('Alice: file saved straight to disk', true, await cardStatus(A));
  await B.waitForFunction(() => { const s = document.querySelector('.tcard [data-tc-status]'); return s && /Sent/.test(s.textContent); }, null, { timeout: 20000 });
  check('Bob: transfer marked as sent', true);
  check('The card reports the average speed', /\/s/.test(await cardStatus(B)), await cardStatus(B));
  const gotSmall = await A.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    const file = await (await dir.getFileHandle('received-class-notes.zip')).getFile();
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return { size: file.size, hash: Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('') };
  });
  check('Received file has the exact size', gotSmall.size === fs.statSync(smallFile).size, gotSmall.size + ' bytes');
  check('Received file has the exact SHA-256', gotSmall.hash === smallHash);

  section('Progress, pause, resume, cancel (24 MB on a throttled link)');
  // Test-only: slow the sender's data channel down, like a busy network.
  await throttleSender(B, 8);
  await pickFile(B, '.chat__head [data-action="inbox-send-file"]', bigFile);
  await A.waitForSelector('.tcard [data-action="transfer-accept"]', { timeout: 10000 });
  await A.click('.tcard [data-action="transfer-accept"]');
  // The newest card is the one that is running.
  const lastStatus = (page) => page.evaluate(() => { const l = document.querySelectorAll('.tcard [data-tc-status]'); return l.length ? l[l.length - 1].textContent : ''; });
  const lastBar = (page) => page.evaluate(() => { const l = document.querySelectorAll('.tcard [data-tc-bar] i'); return l.length ? parseInt(l[l.length - 1].style.width, 10) : -1; });
  const dump = async () => {
    const info = (page) => page.evaluate(() => (window.sokoskoolDebug ? window.sokoskoolDebug.transfers.active().map((t) => ({ role: t.role, state: t.state, bytes: t.bytes, size: t.size, sent: t.fileSent, acked: t.fileAcked, written: t.fileWritten, received: t.fileReceived, credit: t.waitingCredit, buffer: t.waitingBuffer, queue: t.queue.length, readerDone: t.readerDone, error: t.error })) : 'no debug'));
    console.log('    statuses A: ' + JSON.stringify(await A.locator('.tcard [data-tc-status]').allInnerTexts()));
    console.log('    statuses B: ' + JSON.stringify(await B.locator('.tcard [data-tc-status]').allInnerTexts()));
    console.log('    active A: ' + JSON.stringify(await info(A)));
    console.log('    active B: ' + JSON.stringify(await info(B)));
    console.log('    errors: ' + errors.join(' | '));
  };
  try {
    await A.waitForFunction(() => { const l = document.querySelectorAll('.tcard [data-tc-bar] i'); return l.length > 1 && parseInt(l[l.length - 1].style.width, 10) >= 3; }, null, { timeout: 20000 });
  } catch (err) { await dump(); throw err; }
  const mid = await lastBar(A);
  check('Progress bar advances during the transfer', mid > 0 && mid < 100, mid + '%');
  check('Sender shows the same progress', /%/.test(await lastStatus(B)));
  check('Transfer dock follows the transfer', (await A.locator('#transfer-root .dock').count()) === 1);

  await A.locator('.tcard').last().locator('[data-action="transfer-pause"]').click();
  await A.waitForFunction(() => { const l = document.querySelectorAll('.tcard [data-tc-status]'); return /Paused/.test(l[l.length - 1].textContent); }, null, { timeout: 5000 });
  check('Receiver can pause', true);
  // What is already in flight keeps arriving for a moment; then nothing moves.
  let pausedAt = await lastBar(A);
  let calm = 0;
  for (let i = 0; i < 50 && calm < 3; i++) {
    await sleep(400);
    const now = await lastBar(A);
    calm = now === pausedAt ? calm + 1 : 0;
    pausedAt = now;
  }
  await sleep(1000);
  const stillAt = await lastBar(A);
  check('Nothing moves while paused', stillAt === pausedAt && pausedAt < 100, pausedAt + '% -> ' + stillAt + '%');
  await B.waitForFunction(() => { const l = document.querySelectorAll('.tcard [data-tc-status]'); return /Paused by Alice/.test(l[l.length - 1].textContent); }, null, { timeout: 5000 });
  check('Sender is told the receiver paused', true);

  await A.locator('.tcard').last().locator('[data-action="transfer-resume"]').click();
  try {
    await A.waitForFunction(() => { const l = document.querySelectorAll('.tcard [data-tc-status]'); return /Saved to/.test(l[l.length - 1].textContent); }, null, { timeout: 40000 });
  } catch (err) { await dump(); throw err; }
  check('Transfer resumes and completes', true);
  const gotBig = await A.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    const file = await (await dir.getFileHandle('received-game-demo.bin')).getFile();
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return { size: file.size, hash: Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('') };
  });
  check('Resumed file still matches the source (SHA-256)', gotBig.hash === bigHash, gotBig.size + ' bytes');

  // Cancel: start another throttled transfer and stop it half-way.
  await pickFile(B, '.chat__head [data-action="inbox-send-file"]', bigFile);
  await A.waitForSelector('.tcard [data-action="transfer-accept"]', { timeout: 10000 });
  const cards = A.locator('.tcard');
  await cards.last().locator('[data-action="transfer-accept"]').click();
  await A.waitForFunction(() => { const l = document.querySelectorAll('.tcard [data-tc-bar] i'); return parseInt(l[l.length - 1].style.width, 10) >= 3; }, null, { timeout: 20000 });
  await cards.last().locator('[data-action="transfer-cancel"]').click();
  await A.waitForFunction(() => { const l = document.querySelectorAll('.tcard [data-tc-status]'); return /cancelled/i.test(l[l.length - 1].textContent); }, null, { timeout: 8000 });
  check('Receiver can cancel a running transfer', true);
  await B.waitForFunction(() => { const l = document.querySelectorAll('.tcard [data-tc-status]'); return /cancelled/i.test(l[l.length - 1].textContent); }, null, { timeout: 8000 });
  check('Sender is told the transfer was cancelled', true);
  const left = await A.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    try { return (await (await dir.getFileHandle('received-game-demo.bin')).getFile()).size; } catch (err) { return -1; }
  });
  // Aborting the write rolls the destination back: nothing, or the previous complete file.
  check('A cancelled transfer leaves no half-written file', left === -1 || left === 0 || left === fs.statSync(bigFile).size, left + ' bytes');

  section('Decline and offline handling');
  await pickFile(B, '.chat__head [data-action="inbox-send-file"]', smallFile);
  await A.waitForSelector('.tcard [data-action="transfer-decline"]', { timeout: 10000 });
  const n = await A.locator('.tcard').count();
  await A.locator('.tcard').nth(n - 1).locator('[data-action="transfer-decline"]').click();
  await B.waitForFunction(() => { const s = document.querySelectorAll('.tcard [data-tc-status]'); return /declined/i.test(s[s.length - 1].textContent); }, null, { timeout: 8000 });
  check('A declined file is reported back to the sender', true);

  // Bob closes his tab. Alice must see him go offline.
  await B.close();
  await A.waitForFunction(() => !document.querySelector('.chat__sub .online-label.is-online'), null, { timeout: 10000 });
  check('Alice sees Bob go offline', (await A.locator('.chat__sub').innerText()).includes('offline'));
  await sendText(A, 'I am sending this while you are away.');
  await sleep(300);
  await pickFile(A, '.chat__head [data-action="inbox-send-file"]', smallFile);
  await A.waitForFunction(() => { const s = document.querySelectorAll('.tcard [data-tc-status]'); return /must be online/.test(s[s.length - 1].textContent); }, null, { timeout: 8000 });
  check('File card explains that the recipient must be online', true);

  // Bob comes back: the queued message is delivered and the offer is re-announced.
  const B2 = await bob.ctx.newPage();
  B2.on('pageerror', (e) => errors.push('Bob2 pageerror: ' + e.message));
  await B2.goto(base + '?debug=1');
  await B2.waitForSelector('#login-form, .sidebar');
  if (await B2.locator('#login-form').isVisible()) {       // the session may already be restored
    await B2.fill('#login-form [name="username"]', 'bob');
    await B2.fill('#login-form [name="password"]', 'pass1234');
    await B2.click('#login-form button[type="submit"]');
    await B2.waitForSelector('.sidebar');
  }
  await B2.click('.sidebar [data-route="inbox"]');
  await B2.waitForSelector('.thread', { timeout: 10000 });
  await B2.click('.thread');
  await B2.waitForFunction(() => document.querySelector('#chat-body').innerText.includes('while you are away'), null, { timeout: 10000 });
  check('Message queued on the relay arrives when Bob returns', true);
  await B2.waitForSelector('.tcard [data-action="transfer-accept"]:not([disabled])', { timeout: 15000 });
  check('The pending file offer is re-announced and becomes downloadable', true);

  /* ------------------------------------------------------------------ */
  section('Mail waits on the relay until the device connects');
  const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await adminCtx.addInitScript(() => {
    const wsSend = WebSocket.prototype.send;
    window.__maxWs = 0;
    WebSocket.prototype.send = function (data) { window.__maxWs = Math.max(window.__maxWs, String(data).length); return wsSend.call(this, data); };
  });
  const ADM = await adminCtx.newPage();
  ADM.on('pageerror', (e) => errors.push('Admin pageerror: ' + e.message));
  await ADM.goto(base + '?debug=1');
  await ADM.fill('#login-form [name="username"]', 'ADELTE');
  await ADM.fill('#login-form [name="password"]', 'MAB.2010');
  await ADM.click('#login-form button[type="submit"]');
  await ADM.waitForSelector('.sidebar');
  await ADM.click('.sidebar [data-route="inbox"]');
  check('The admin device starts private too', (await ADM.locator('.conn--private').count()) === 1);
  check('It knows no student from another device', (await ADM.evaluate(() => window.sokoskoolDebug.signal.users().length)) === 0);
  await openChat(B2, 'ADELTE');
  await sendText(B2, 'Hello admin, this must not reach a private device.');
  await sleep(900);
  check('A message sent to the account does not reach the private device', (await ADM.locator('.thread').count()) === 0 && !(await ADM.locator('#thread-list').innerText()).includes('private device'),
    await ADM.locator('#thread-list').innerText());
  check('Still nothing was sent from it', (await ADM.evaluate(() => window.__maxWs)) === 0);
  await connectDevice(ADM);
  await ADM.waitForFunction(() => document.querySelector('#thread-list').textContent.includes('private device'), null, { timeout: 10000 }).catch(() => {});
  check('Once connected, the queued message arrives', (await ADM.locator('#thread-list').innerText()).includes('private device'), await ADM.locator('#thread-list').innerText());
  check('…and so does the list of students', (await ADM.evaluate(() => window.sokoskoolDebug.signal.users().length)) >= 2);

  /* ------------------------------------------------------------------ */
  section('A whole game folder, free: owner sends, buyer saves the tree');
  const addGame = async (page, title, price, spec) => {
    await makeFolder(page, spec);
    await page.click('.sidebar [data-route="games"]');
    await page.click('[data-action="new-game"]');
    await page.waitForSelector('#game-form');
    await page.fill('#game-form [name="title"]', title);
    await page.evaluate((name) => { window.__pickFolder = name; }, spec.name);
    await page.click('#game-folder-btn');
    await page.waitForFunction(() => document.querySelector('#game-folder-btn').classList.contains('is-set'));
    await page.fill('#game-form [name="price"]', String(price));
    await page.click('#game-form button[type="submit"]');
    await page.waitForSelector('.game:has-text("' + title + '")');
    return folderHashes(page, spec.name);
  };
  const gameText = (page, title) => page.evaluate((t) => { const el = Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t)); return el ? el.textContent : ''; }, title);
  const acceptGame = async (page, title, dest) => {
    if (dest) await page.evaluate((d) => { window.__pickFolder = d; }, dest);
    await page.locator('.game:has-text("' + title + '") [data-action="transfer-accept"]').click();
  };
  const savedStatus = async (page, title) => {
    try {
      await page.waitForFunction((t) => {
        const g = Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t));
        const s = g && g.querySelector('.tcard [data-tc-status]');
        return s && /Saved to|failed|cancelled|declined/i.test(s.textContent);
      }, title, { timeout: 90000 });
    } catch (err) { await dumpGame(page, title); throw err; }
    const text = await gameText(page, title);
    if (!/Saved to/.test(text)) { await dumpGame(page, title); throw new Error(title + ' did not finish: ' + text.replace(/\s+/g, ' ').slice(0, 400)); }
    return text;
  };

  const wantFree = await addGame(A, 'Free Game', 0, freeFolder);
  const aliceCard = await gameText(A, 'Free Game');
  check('Alice: the folder is linked to her computer', /Folder linked/.test(aliceCard), aliceCard);
  check('Alice: the card shows the folder name, file count and size', /free-game/.test(aliceCard) && /4 files/.test(aliceCard) && /4\.00 MB/.test(aliceCard), aliceCard);
  await B2.click('.sidebar [data-route="games"]');
  await B2.waitForSelector('.game:has-text("Free Game")', { timeout: 10000 });
  const bobCard = await gameText(B2, 'Free Game');
  check('Bob sees the game folder shared from Alice’s device', /Free/.test(bobCard) && /4 files/.test(bobCard), bobCard);
  await B2.locator('.game:has-text("Free Game") [data-action="game-download"]').click();
  await A.waitForSelector('[data-action="game-send"]', { timeout: 10000 });
  check('Alice gets a prompt to send the folder', (await A.locator('.modal').innerText()).includes('wants to download') && (await A.locator('.modal').innerText()).includes('4 files'));
  await A.click('.modal [data-action="game-send"]');
  await B2.waitForSelector('.game:has-text("Free Game") [data-action="transfer-accept"]', { timeout: 15000 });
  check('Bob: the request turns into a transfer card for the folder', /whole folder/.test(await gameText(B2, 'Free Game')));
  await acceptGame(B2, 'Free Game', 'dest');
  await savedStatus(B2, 'Free Game');
  const gotFree = await folderHashes(B2, 'dest/free-game');
  check('Every file of the folder arrives in the right place, byte for byte', sameFiles(gotFree, wantFree), describeFiles(gotFree, wantFree));
  check('The empty file is there too', !!gotFree && !!gotFree['data/empty.txt'] && gotFree['data/empty.txt'].size === 0 && wantFree['data/empty.txt'].size === 0);
  check('Bob’s card says it was saved to the folder he chose', /“free-game” in the folder you chose/.test(await gameText(B2, 'Free Game')), await gameText(B2, 'Free Game'));

  /* ------------------------------------------------------------------ */
  section('A paid game folder: pay first, then the admin unlocks it');
  const wantPaid = await addGame(A, 'Paid Game', 5000, paidFolder);
  await B2.waitForSelector('.game:has-text("Paid Game")', { timeout: 10000 });
  check('Bob cannot download a paid game yet', (await B2.locator('.game:has-text("Paid Game") [data-action="game-download"]').count()) === 0);
  await B2.locator('.game:has-text("Paid Game") [data-action="game-pay"]').click();
  await B2.waitForSelector('#game-pay-form');
  await B2.fill('#game-pay-form [name="reference"]', 'MP2511.4821.A91340');
  await B2.check('#game-pay-form [name="confirm"]');
  await B2.click('#game-pay-form button[type="submit"]');
  await B2.waitForFunction((t) => /pending admin approval/i.test((Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t)) || {}).textContent || ''), 'Paid Game', { timeout: 8000 });
  check('Bob: payment is waiting for the admin', true);
  check('Bob still cannot download before approval', (await B2.locator('.game:has-text("Paid Game") [data-action="game-download"]').count()) === 0);

  await ADM.click('.sidebar [data-route="admin"]');
  await ADM.waitForSelector('.order-row:has-text("Paid Game")', { timeout: 10000 });
  check('Admin device receives the payment request', (await ADM.locator('.order-row:has-text("Paid Game")').innerText()).includes('MP2511.4821.A91340'));
  await ADM.locator('.order-row:has-text("Paid Game") [data-action="admin-order-approve"]').click();
  await B2.waitForSelector('.game:has-text("Paid Game") [data-action="game-download"]', { timeout: 10000 });
  check('Approval from the admin unlocks the download on Bob’s device', true);
  await B2.locator('.game:has-text("Paid Game") [data-action="game-download"]').click();
  await A.waitForSelector('[data-action="game-send"]', { timeout: 10000 });
  check('Alice is told the payment was approved', (await A.locator('.modal').innerText()).includes('approved their payment'));
  await A.click('.modal [data-action="game-send"]');
  await B2.waitForSelector('.game:has-text("Paid Game") [data-action="transfer-accept"]', { timeout: 15000 });
  await acceptGame(B2, 'Paid Game', 'dest');
  await savedStatus(B2, 'Paid Game');
  const gotPaid = await folderHashes(B2, 'dest/paid-game');
  check('The paid folder arrives intact after approval', sameFiles(gotPaid, wantPaid), describeFiles(gotPaid, wantPaid));
  await A.click('.sidebar [data-route="games"]');
  await A.waitForFunction((t) => /Sent/.test((Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t)) || {}).textContent || ''), 'Paid Game', { timeout: 10000 });
  check('Alice sees both folder transfers as sent', true);
  await adminCtx.close();

  /* ------------------------------------------------------------------ */
  section('Speed: a 40 MB folder on an unthrottled link');
  const wantFast = await addGame(A, 'Fast Game', 0, fastFolder);
  await B2.waitForSelector('.game:has-text("Fast Game")', { timeout: 10000 });
  await B2.locator('.game:has-text("Fast Game") [data-action="game-download"]').click();
  await A.waitForSelector('[data-action="game-send"]', { timeout: 10000 });
  const t0 = Date.now();
  await A.click('.modal [data-action="game-send"]');
  await B2.waitForSelector('.game:has-text("Fast Game") [data-action="transfer-accept"]', { timeout: 15000 });
  await acceptGame(B2, 'Fast Game', 'dest');
  await savedStatus(B2, 'Fast Game');
  const gotFast = await folderHashes(B2, 'dest/fast-game');
  check('The 40 MB folder arrives intact', sameFiles(gotFast, wantFast) && wantFast['big.bin'].size === 40 * 1024 * 1024, describeFiles(gotFast, wantFast));
  const fastCard = await gameText(B2, 'Fast Game');
  const speed = Number((fastCard.match(/\(([\d.]+) (KB|MB|GB)\/s\)/) || [])[1] || 0);
  const unit = (fastCard.match(/\(([\d.]+) (KB|MB|GB)\/s\)/) || [])[2] || 'MB';
  const mbps = speed * (unit === 'GB' ? 1024 : unit === 'KB' ? 1 / 1024 : 1);
  console.log('    40 MB folder: ' + (Date.now() - t0) / 1000 + ' s wall clock; the transfer itself: ' + (fastCard.match(/· [^·]*\/s\)/) || ['?'])[0]);
  check('The transfer itself ran at better than 8 MB/s in this sandbox', mbps > 8, mbps.toFixed(1) + ' MB/s');

  /* ------------------------------------------------------------------ */
  section('A browser without a folder picker gets the game as one ZIP');
  const cara = await openDevice('Cara', { noFolderPicker: true });
  const C = cara.page;
  await connectDevice(C);
  await C.click('.sidebar [data-route="games"]');
  await C.waitForSelector('.game:has-text("Free Game")', { timeout: 10000 });
  await C.locator('.game:has-text("Free Game") [data-action="game-download"]').click();
  await A.waitForSelector('[data-action="game-send"]', { timeout: 10000 });
  await A.click('.modal [data-action="game-send"]');
  await C.waitForSelector('.game:has-text("Free Game") [data-action="transfer-accept"]', { timeout: 15000 });
  // Test-only: make the browser refuse its first answer, as a browser can do while it is still
  // preparing a brand-new connection. The transfer has to recover on its own.
  const breakAnswers = (page, times) => page.evaluate((n) => {
    const real = RTCPeerConnection.prototype.setLocalDescription;
    window.__answers = 0;
    RTCPeerConnection.prototype.setLocalDescription = function (desc) {
      if (desc && desc.type === 'answer') {
        window.__answers++;
        if (window.__answers <= n) return Promise.reject(new DOMException("Failed to set local answer sdp: Failed to apply the description for m= section with mid='0': Fingerprint provided but no identity available.", 'InvalidStateError'));
      }
      return real.call(this, desc);
    };
  }, times);
  await breakAnswers(C, 1);
  const [download] = await Promise.all([
    C.waitForEvent('download', { timeout: 60000 }),
    C.locator('.game:has-text("Free Game") [data-action="transfer-accept"]').click()
  ]);
  await savedStatus(C, 'Free Game');
  const answers = await C.evaluate(() => window.__answers);
  check('A refused first answer is retried on a fresh connection', answers === 2, answers + ' attempts');
  check('The download is named after the folder', download.suggestedFilename() === 'free-game.zip', download.suggestedFilename());
  const zip = readZip(fs.readFileSync(await download.path()));
  const zipOk = Object.keys(wantFree).every((k) => {
    const e = zip[freeFolder.name + '/' + k];
    return e && e.size === wantFree[k].size && e.hash === wantFree[k].hash && e.crcOk;
  }) && Object.keys(zip).length === Object.keys(wantFree).length;
  check('The ZIP holds every file with a correct CRC', zipOk, JSON.stringify(zip).slice(0, 400));
  check('Cara’s card says it was saved as a ZIP', /\.zip/.test(await gameText(C, 'Free Game')), await gameText(C, 'Free Game'));

  // If the connection keeps refusing, the transfer must fail with a clear message, not hang.
  await C.locator('.game:has-text("Fast Game") [data-action="game-download"]').click();
  await A.waitForSelector('[data-action="game-send"]', { timeout: 10000 });
  await A.click('.modal [data-action="game-send"]');
  await C.waitForSelector('.game:has-text("Fast Game") [data-action="transfer-accept"]', { timeout: 15000 });
  await breakAnswers(C, 99);
  await C.locator('.game:has-text("Fast Game") [data-action="transfer-accept"]').click();
  await C.waitForFunction((t) => {
    const g = Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t));
    const s = g && g.querySelector('.tcard [data-tc-status]');
    return s && /could not be negotiated/.test(s.textContent);
  }, 'Fast Game', { timeout: 30000 }).catch(async () => { await dumpGame(C, 'Fast Game'); });
  check('After three refusals the transfer fails with a clear message', /could not be negotiated/.test(await gameText(C, 'Fast Game')), (await gameText(C, 'Fast Game')).replace(/\s+/g, ' ').slice(0, 300));
  check('It gave up after three attempts', (await C.evaluate(() => window.__answers)) === 3, String(await C.evaluate(() => window.__answers)));
  await A.waitForFunction((t) => /cancelled/i.test((Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t)) || {}).textContent || ''), 'Fast Game', { timeout: 10000 }).catch(() => {});
  check('The sender is told, and can send again', /cancelled/i.test(await gameText(A, 'Fast Game')), (await gameText(A, 'Fast Game')).replace(/\s+/g, ' ').slice(0, 300));
  await cara.ctx.close();

  /* ------------------------------------------------------------------ */
  section('A cancelled folder download leaves nothing behind');
  // Throttle Alice so the folder transfer is still running when Bob cancels it.
  await throttleSender(A, 6);
  await B2.locator('.game:has-text("Fast Game") [data-action="game-download"]').click();
  await A.waitForSelector('[data-action="game-send"]', { timeout: 10000 });
  await A.click('.modal [data-action="game-send"]');
  await B2.waitForSelector('.game:has-text("Fast Game") [data-action="transfer-accept"]', { timeout: 15000 });
  await B2.evaluate(() => { window.__pickFolder = 'dest2'; });
  await B2.locator('.game:has-text("Fast Game") [data-action="transfer-accept"]').click();
  await B2.waitForFunction((t) => {
    const g = Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t));
    const bar = g && g.querySelector('.tcard [data-tc-bar] i');
    return bar && parseInt(bar.style.width, 10) >= 5;
  }, 'Fast Game', { timeout: 30000 });
  await B2.locator('.game:has-text("Fast Game") [data-action="transfer-cancel"]').click();
  await B2.waitForFunction((t) => {
    const g = Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t));
    const s = g && g.querySelector('.tcard [data-tc-status]');
    return s && /cancelled/i.test(s.textContent);
  }, 'Fast Game', { timeout: 8000 });
  await sleep(600);
  const leftovers = await folderHashes(B2, 'dest2');
  const stray = await folderHashes(B2, 'dest2/fast-game');
  check('The partly written folder is removed again', leftovers !== null && Object.keys(leftovers).length === 0 && stray === null, JSON.stringify({ leftovers, stray }).slice(0, 300));

  section('The relay never carries file bytes');
  const maxWs = await A.evaluate(() => window.__maxWs);
  check('Largest WebSocket message stayed tiny', maxWs < 16 * 1024, maxWs + ' characters');
  const health = await new Promise((res) => http.get(base + 'healthz', (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(JSON.parse(d))); }));
  check('Relay reports both students online', health.online === 2, JSON.stringify(health));

  check('No console or page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
} catch (err) {
  failed++;
  failures.push('Test run crashed: ' + err.message);
  console.log('  ✗ Test run crashed: ' + err.message);
  if (errors.length) console.log('    page errors: ' + errors.slice(0, 5).join(' | '));
} finally {
  await browser.close();
  relay.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log(failures.map((f) => '  - ' + f).join('\n')); process.exit(1); }
