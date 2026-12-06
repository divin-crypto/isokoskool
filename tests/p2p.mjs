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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sokoskool-p2p-'));
const relay = spawn(process.execPath, [path.join(root, 'server', 'relay.js'), '--port', String(port), '--data', path.join(tmp, 'data'), '--quiet'], { stdio: ['ignore', 'pipe', 'pipe'] });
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
  // The recipient is offline: the sender is offered a copy on the server, or a plain card.
  await A.waitForSelector('#copy-server', { timeout: 8000 });
  check('Sending a file to an offline student offers a copy on the server', (await A.locator('.modal').innerText()).includes('is offline') && (await A.locator('#copy-server').innerText()).includes('Keep a copy on the server'));
  check('…and says that nothing is uploaded unless it is chosen', (await A.locator('.modal').innerText()).includes('Nothing is uploaded unless you choose'));
  await A.click('#copy-card');
  await A.waitForFunction(() => { const s = document.querySelectorAll('.tcard [data-tc-status]'); return /must be online/.test(s[s.length - 1].textContent); }, null, { timeout: 8000 });
  check('File card explains that the recipient must be online', true);
  check('Nothing was stored on the server', (await new Promise((res) => http.get(base + 'healthz', (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(JSON.parse(d))); }))).copies === 0);

  // Bob comes back: the queued message is delivered and the offer is re-announced.
  const B2 = await bob.ctx.newPage();
  B2.on('pageerror', (e) => errors.push('Bob2 pageerror: ' + e.message));
  await B2.goto(base + '?debug=1');
  await B2.waitForSelector('#login-form, .sidebar');
  const fresh = await B2.locator('#login-form').isVisible();
  check('A new tab of the same browser starts signed out', fresh && (await B2.locator('.sidebar').count()) === 0);
  if (fresh) {
    await B2.fill('#login-form [name="username"]', 'bob');
    await B2.fill('#login-form [name="password"]', 'pass1234');
    await B2.click('#login-form button[type="submit"]');
    await B2.waitForSelector('.sidebar');
  }
  await B2.click('.sidebar [data-route="inbox"]');
  check('…and it starts private until it is switched on', (await B2.locator('.conn--private').count()) === 1);
  await connectDevice(B2);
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

  /* ------------------------------------------------------------------ */
  section('Two tabs on one PC are two students');
  const pc = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const watch = (pg, nm) => {
    pg.on('pageerror', (e) => errors.push(nm + ' pageerror: ' + e.message));
    pg.on('console', (m) => { if (m.type() === 'error') errors.push(nm + ' console.error: ' + m.text()); });
    pg.on('dialog', (d) => d.accept());
  };
  const signUp = async (pg, fullName, username) => {
    await pg.click('[data-tab="signup"]');
    await pg.fill('#signup-form [name="fullName"]', fullName);
    await pg.fill('#signup-form [name="studentClass"]', 'S5 MCE');
    await pg.fill('#signup-form [name="username"]', username);
    await pg.fill('#signup-form [name="password"]', 'pass1234');
    await pg.click('#signup-form button[type="submit"]');
    await pg.waitForSelector('.sidebar');
  };
  const signIn = async (pg, username) => {
    await pg.fill('#login-form [name="username"]', username);
    await pg.fill('#login-form [name="password"]', 'pass1234');
    await pg.click('#login-form button[type="submit"]');
    await pg.waitForSelector('.sidebar');
  };
  const myId = (pg) => pg.evaluate(() => window.sokoskoolDebug.currentUser().id);
  const lastReceipt = (pg) => pg.locator('.msg--mine').last().locator('.rcpt').innerText();
  const waitReceipt = (pg, text) => pg.waitForFunction((t) => {
    const l = document.querySelectorAll('.msg--mine .rcpt');
    return l.length && l[l.length - 1].textContent.trim() === t;
  }, text, { timeout: 8000 });
  const typingOn = (pg) => pg.waitForFunction(() => !!document.querySelector('.typing-label.is-on'), null, { timeout: 6000 });
  const typingOff = (pg) => pg.waitForFunction(() => !document.querySelector('.typing-label.is-on'), null, { timeout: 8000 });

  const T1 = await pc.newPage(); watch(T1, 'Tab1');
  await T1.goto(base + '?debug=1');
  await T1.waitForSelector('#login-form');
  await signUp(T1, 'Tab One', 'tabone');
  const T2 = await pc.newPage(); watch(T2, 'Tab2');
  await T2.goto(base + '?debug=1');
  await T2.waitForSelector('#login-form, .sidebar');
  check('A second tab does not show the student signed in next to it', (await T2.locator('#login-form').isVisible()) && (await T2.locator('.sidebar').count()) === 0);
  await signUp(T2, 'Tab Two', 'tabtwo');
  const id1 = await myId(T1), id2 = await myId(T2);
  check('The two tabs are two different students',
    id1 !== id2 && (await T1.locator('.sidebar__me .name').innerText()).includes('Tab One') && (await T2.locator('.sidebar__me .name').innerText()).includes('Tab Two'));
  await connectDevice(T1);
  await connectDevice(T2);
  await openChat(T1, 'Tab Two');
  await openChat(T2, 'Tab One');
  check('Each tab sees the other student online', (await T1.locator('.chat__sub .online-label').innerText()).includes('online') && (await T2.locator('.chat__sub .online-label').innerText()).includes('online'));

  // "Sent": nobody is signed in as the admin in this browser, so nothing can confirm the message.
  await openChat(T1, 'ADELTE');
  await sendText(T1, 'Hello admin');
  await sleep(600);
  check('A message to an offline student shows "Sent"', (await lastReceipt(T1)).trim() === 'Sent', await lastReceipt(T1));

  // "Delivered": the other tab has the message, but the conversation is closed there.
  await openChat(T1, 'Tab Two');
  await openChat(T2, 'ADELTE');                       // Tab Two is looking at another conversation
  await sendText(T1, 'Did you get this?');
  await waitReceipt(T1, 'Delivered');
  check('A message that reached the other tab shows "Delivered"', true);
  await sleep(1200);
  check('…but not "Seen" while the conversation is closed there', (await lastReceipt(T1)).trim() === 'Delivered', await lastReceipt(T1));
  await T2.click('.thread[data-id="' + id1 + '"]');
  await T2.waitForSelector('#chat-input');
  await waitReceipt(T1, 'Seen');
  check('Opening the conversation there turns it into "Seen"', true);
  check('The receipt is a label under the message, not a new message', (await T1.locator('.msg--mine').last().locator('.rcpt--seen').count()) === 1);

  // Typing: the other tab sees it in the chat header and in the conversation list.
  await T1.fill('#chat-input', 'I am typing');
  await typingOn(T2);
  check('The other tab shows "typing…" in the chat header', await T2.locator('.chat__sub.is-typing .typing-label').isVisible());
  check('…and in the conversation list', await T2.locator('.thread__typing.is-on').isVisible());
  check('…while the online label steps aside', !(await T2.locator('.chat__sub .online-label').isVisible()));
  await T1.fill('#chat-input', '');
  await typingOff(T2);
  check('Clearing the box stops the typing notice', true);
  await T1.fill('#chat-input', 'still typing');
  await typingOn(T2);
  await typingOff(T2);
  check('The notice goes away by itself when typing stops', true);
  await T1.fill('#chat-input', 'sent now');
  await typingOn(T2);
  await T1.press('#chat-input', 'Enter');
  await typingOff(T2);
  check('Sending the message stops the typing notice', true);
  check('The sent message shows up in the other tab', (await T2.locator('#chat-body').innerText()).includes('sent now'));

  // The receipt waits on the relay for a sender who is offline.
  await T2.close();
  await T1.waitForFunction(() => !document.querySelector('.chat__sub .online-label.is-online'), null, { timeout: 10000 });
  await sendText(T1, 'You went offline again.');
  await sleep(700);
  check('A message to an offline tab stays "Sent"', (await lastReceipt(T1)).trim() === 'Sent', await lastReceipt(T1));
  await T1.close();
  const T2b = await pc.newPage(); watch(T2b, 'Tab2b');
  await T2b.goto(base + '?debug=1');
  await T2b.waitForSelector('#login-form');
  await signIn(T2b, 'tabtwo');
  await connectDevice(T2b);
  await T2b.click('.sidebar [data-route="inbox"]');
  await T2b.click('.thread[data-id="' + id1 + '"]');
  await T2b.waitForSelector('#chat-input');
  await sleep(600);
  const T1b = await pc.newPage(); watch(T1b, 'Tab1b');
  await T1b.goto(base + '?debug=1');
  await T1b.waitForSelector('#login-form');
  await signIn(T1b, 'tabone');
  await connectDevice(T1b);
  await T1b.click('.sidebar [data-route="inbox"]');
  await T1b.click('.thread[data-id="' + id2 + '"]');
  await T1b.waitForSelector('#chat-input');
  await waitReceipt(T1b, 'Seen');
  check('"Seen" waited on the relay until the sender came back', true);
  await pc.close();

  /* ------------------------------------------------------------------ */
  section('A file for an offline student: the copy on the server');
  const offlineFile = path.join(tmp, 'offline-notes.zip');
  fs.writeFileSync(offlineFile, crypto.randomBytes(8 * 1024 * 1024));
  const offlineHash = sha(fs.readFileSync(offlineFile));
  const relayHealth = () => new Promise((res) => http.get(base + 'healthz', (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(JSON.parse(d))); }));
  const reopen = async (ctx, username, nm) => {
    const pg = await ctx.newPage();
    watch(pg, nm);
    await pg.goto(base + '?debug=1');
    await pg.waitForSelector('#login-form');
    await signIn(pg, username);
    await connectDevice(pg);
    return pg;
  };
  const aliceId = await myId(A);
  await B2.close();                                    // Bob is offline
  await A.click('.sidebar [data-route="inbox"]');
  await A.click('.thread[data-id="' + bobId + '"]');
  await A.waitForSelector('#chat-input');
  await A.waitForFunction(() => !document.querySelector('.chat__sub .online-label.is-online'), null, { timeout: 10000 });
  await pickFile(A, '.chat__head [data-action="inbox-send-file"]', offlineFile);
  await A.waitForSelector('#copy-server', { timeout: 8000 });
  await A.click('#copy-server');
  await A.waitForFunction(() => { const s = document.querySelectorAll('.tcard [data-tc-status]'); return /On the server/.test(s[s.length - 1].textContent); }, null, { timeout: 60000 });
  check('Alice: the card says the copy is on the server', true);
  check('Alice: she can remove the copy again', (await A.locator('.tcard').last().locator('[data-action="copy-remove"]').count()) === 1);
  const h1 = await relayHealth();
  check('The relay holds exactly this one file', h1.copies === 1 && h1.storedBytes === fs.statSync(offlineFile).size, JSON.stringify(h1));
  await A.close();                                     // Alice is offline as well

  const B3 = await reopen(bob.ctx, 'bob', 'Bob3');
  await B3.click('.sidebar [data-route="inbox"]');
  await B3.click('.thread[data-id="' + aliceId + '"]');
  await B3.waitForSelector('#chat-input');
  await B3.waitForSelector('.tcard [data-action="transfer-server"]', { timeout: 15000 });
  const bobCopyCard = B3.locator('.tcard').filter({ has: B3.locator('[data-action="transfer-server"]') }).last();
  const bobCopyText = await bobCopyCard.innerText();
  check('Bob: the card offers the download although Alice is offline', /On the server/.test(bobCopyText) && /Download from server/.test(bobCopyText), bobCopyText);
  check('Bob: Alice is shown as offline', (await B3.locator('.chat__sub .online-label').innerText()).includes('offline'));
  await bobCopyCard.locator('[data-action="transfer-server"]').click();
  await B3.waitForFunction(() => { const s = document.querySelectorAll('.tcard [data-tc-status]'); return /Saved to/.test(s[s.length - 1].textContent); }, null, { timeout: 60000 });
  check('Bob: the file is saved from the server', true);
  const gotOffline = await B3.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    const file = await (await dir.getFileHandle('received-offline-notes.zip')).getFile();
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return { size: file.size, hash: Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('') };
  });
  check('The file from the server is byte-for-byte the same', gotOffline.hash === offlineHash && gotOffline.size === fs.statSync(offlineFile).size, gotOffline.size + ' bytes');

  // Alice comes back and removes the copy: Bob's card follows, his saved file stays.
  const A2 = await reopen(alice.ctx, 'alice', 'Alice2');
  await A2.click('.sidebar [data-route="inbox"]');
  await A2.click('.thread[data-id="' + bobId + '"]');
  await A2.waitForSelector('.tcard [data-action="copy-remove"]', { timeout: 15000 });
  await A2.locator('.tcard [data-action="copy-remove"]').last().click();
  await A2.waitForFunction(() => { const s = document.querySelectorAll('.tcard [data-tc-status]'); return /removed from the server/.test(s[s.length - 1].textContent); }, null, { timeout: 8000 });
  check('Alice: the copy is gone from the relay', (await relayHealth()).copies === 0);
  await B3.waitForFunction(() => { const s = document.querySelectorAll('.tcard [data-tc-status]'); return /removed the copy from the server/.test(s[s.length - 1].textContent); }, null, { timeout: 8000 });
  check('Bob: his saved file stays, and there is nothing left to download again', /Saved to/.test(await B3.locator('.tcard').last().innerText()) && (await B3.locator('.tcard [data-action="transfer-server"]').count()) === 0);

  /* ------------------------------------------------------------------ */
  section('A game folder kept on the server: download while the owner is offline');
  const copyFolder = makeFolderSpec('server-game', [['readme.txt', 900], ['bin/data.bin', 5 * 1024 * 1024], ['levels/one.bin', 512 * 1024]]);
  const paidCopyFolder = makeFolderSpec('server-paid-game', [['setup.bin', 1024 * 1024], ['docs/manual.txt', 2048]]);
  const copyReady = (pg, title) => pg.waitForFunction((t) => /Server copy ready/.test((Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t)) || {}).textContent || ''), title, { timeout: 60000 });
  const wantCopy = await addGame(A2, 'Server Game', 0, copyFolder);
  await A2.locator('.game:has-text("Server Game") [data-action="game-copy-upload"]').click();
  await copyReady(A2, 'Server Game');
  check('Alice: the game card says the server copy is ready', (await A2.locator('.game:has-text("Server Game") [data-action="game-copy-remove"]').count()) === 1);
  const wantPaidCopy = await addGame(A2, 'Server Paid Game', 3000, paidCopyFolder);
  await A2.locator('.game:has-text("Server Paid Game") [data-action="game-copy-upload"]').click();
  await copyReady(A2, 'Server Paid Game');
  const h2 = await relayHealth();
  check('The relay holds both game folders', h2.copies === 2, JSON.stringify(h2));
  await A2.close();                                    // the owner is offline

  await B3.click('.sidebar [data-route="inbox"]');
  await B3.click('.sidebar [data-route="games"]');
  await B3.waitForSelector('.game:has-text("Server Game")', { timeout: 10000 });
  const copyCardText = await gameText(B3, 'Server Game');
  check('Bob: the game is still listed although Alice is offline', /Owner offline/.test(copyCardText) && /Download from server/.test(copyCardText), copyCardText);
  check('Bob: there is no direct download while the owner is offline', (await B3.locator('.game:has-text("Server Game") [data-action="game-download"]').count()) === 0);
  const tCopy = Date.now();
  await B3.evaluate(() => { window.__pickFolder = 'dest3'; });
  await B3.locator('.game:has-text("Server Game") [data-action="game-copy-download"]').click();
  await savedStatus(B3, 'Server Game');
  const gotCopy = await folderHashes(B3, 'dest3/server-game');
  check('The folder from the server arrives intact', sameFiles(gotCopy, wantCopy), describeFiles(gotCopy, wantCopy));
  const copyDone = await gameText(B3, 'Server Game');
  const copySpeed = Number((copyDone.match(/\(([\d.]+) (KB|MB|GB)\/s\)/) || [])[1] || 0);
  const copyUnit = (copyDone.match(/\(([\d.]+) (KB|MB|GB)\/s\)/) || [])[2] || 'MB';
  const copyMbps = copySpeed * (copyUnit === 'GB' ? 1024 : copyUnit === 'KB' ? 1 / 1024 : 1);
  console.log('    server copy: ' + (Date.now() - tCopy) / 1000 + ' s wall clock; the download itself: ' + (copyDone.match(/· [^·]*\/s\)/) || ['?'])[0]);
  check('The download from the server ran at better than 8 MB/s in this sandbox', copyMbps > 8, copyMbps.toFixed(1) + ' MB/s');
  const paidCopyText = await gameText(B3, 'Server Paid Game');
  check('Bob: a paid game with a server copy still has to be paid for',
    /Pay/.test(paidCopyText) && (await B3.locator('.game:has-text("Server Paid Game") [data-action="game-copy-download"]').count()) === 0, paidCopyText);

  // The owner removes the copy: the game leaves the server list.
  const A3 = await reopen(alice.ctx, 'alice', 'Alice3');
  await A3.click('.sidebar [data-route="games"]');
  await A3.waitForSelector('.game:has-text("Server Game") [data-action="game-copy-remove"]', { timeout: 10000 });
  await A3.locator('.game:has-text("Server Game") [data-action="game-copy-remove"]').click();
  await A3.waitForFunction((t) => !/Server copy ready/.test((Array.from(document.querySelectorAll('.game')).find((x) => x.textContent.includes(t)) || {}).textContent || ''), 'Server Game', { timeout: 10000 });
  check('Alice: the server copy is removed', (await relayHealth()).copies === 1);
  await A3.close();

  section('The relay never carries file bytes');
  const aliceTab = [A, A2, A3].find((pg) => !pg.isClosed());
  const maxWs = await aliceTab.evaluate(() => window.__maxWs);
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
