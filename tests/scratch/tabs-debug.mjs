// One-off: why does "Seen" not appear when the other tab opens the conversation?
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import http from 'node:http';
import fs from 'node:fs';

const root = path.resolve(import.meta.dirname, '../..');
const port = 8700 + Math.floor(Math.random() * 100);
const base = 'http://localhost:' + port + '/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const relay = spawn(process.execPath, [path.join(root, 'server', 'relay.js'), '--port', String(port), '--data', fs.mkdtempSync('/tmp/tabs-'), '--quiet'], { stdio: ['ignore', 'pipe', 'pipe'] });
relay.stderr.on('data', (d) => process.stderr.write('[relay] ' + d));
for (let i = 0; i < 50; i++) {
  const ok = await new Promise((res) => http.get(base + 'healthz', (r) => { r.resume(); res(r.statusCode === 200); }).on('error', () => res(false)));
  if (ok) break;
  await sleep(100);
}
const browser = await chromium.launch();
const pc = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await pc.addInitScript(() => {
  const flags = (json) => { try { const st = JSON.parse(json); const m = st.messages.filter((x) => x.type === 'text').slice(-1)[0]; return m ? JSON.stringify({ read: !!m.read, delivered: !!m.delivered, seen: !!m.seen }) : 'none'; } catch (e) { return 'bad'; } };
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) {
    if (k === 'sokoskool_state_v1') {
      const stack = (new Error().stack || '').split('\n').slice(2, 6).map((l) => l.trim().replace(/\(.*\/index\.html/, '(')).join(' | ');
      console.log('[write] ' + (window.__tab || '?') + ' ' + flags(v) + ' :: ' + stack);
    }
    return setItem.call(this, k, v);
  };
  window.addEventListener('storage', (e) => { if (e.key === 'sokoskool_state_v1') console.log('[event] ' + (window.__tab || '?') + ' ' + flags(e.newValue)); });
  const Real = window.WebSocket;
  window.__ws = [];
  window.WebSocket = function (url) {
    const ws = new Real(url);
    const send = ws.send.bind(ws);
    ws.send = (d) => { try { const m = JSON.parse(d); if (m.t === 'receipt' || m.t === 'typing' || m.t === 'receipt-ack') window.__ws.push('> ' + d); } catch (e) { /* ignore */ } return send(d); };
    ws.addEventListener('message', (e) => { try { const m = JSON.parse(e.data); if (m.t === 'receipt' || m.t === 'typing' || m.t === 'mail') window.__ws.push('< ' + e.data); } catch (err) { /* ignore */ } });
    return ws;
  };
  window.WebSocket.prototype = Real.prototype;
});
const signUp = async (pg, fullName, username) => {
  await pg.click('[data-tab="signup"]');
  await pg.fill('#signup-form [name="fullName"]', fullName);
  await pg.fill('#signup-form [name="studentClass"]', 'S5 MCE');
  await pg.fill('#signup-form [name="username"]', username);
  await pg.fill('#signup-form [name="password"]', 'pass1234');
  await pg.click('#signup-form button[type="submit"]');
  await pg.waitForSelector('.sidebar');
};
const connectDevice = async (page) => {
  await page.click('.sidebar [data-route="inbox"]');
  await page.click('[data-action="signal-settings"]');
  await page.waitForSelector('#connect-toggle');
  await page.check('#connect-toggle');
  await page.waitForSelector('.conn--server', { timeout: 8000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#modal-root .modal'), null, { timeout: 5000 });
};
const openChat = async (page, peerName) => {
  await page.click('.sidebar [data-route="inbox"]');
  await page.click('[data-action="inbox-new"]');
  await page.fill('#new-chat-search', peerName);
  await page.click('#new-chat-list .user-row__main');
  await page.waitForSelector('#chat-input');
};
const sendText = async (page, text) => { await page.fill('#chat-input', text); await page.press('#chat-input', 'Enter'); };
const dump = (pg, nm) => pg.evaluate((n) => {
  const st = window.sokoskoolDebug.state();
  const me = window.sokoskoolDebug.currentUser();
  const msgs = st.messages.filter((m) => m.type === 'text').map((m) => ({ id: m.id.slice(-6), from: m.from === me.id ? 'me' : m.from.slice(-6), to: m.to === me.id ? 'me' : m.to.slice(-6), text: m.text, read: m.read, delivered: !!m.delivered, seen: !!m.seen }));
  const rcpts = Array.from(document.querySelectorAll('.msg--mine .rcpt')).map((e) => e.textContent.trim());
  return { n, me: me.id.slice(-6), msgs, rcpts, ws: window.__ws.splice(0) };
}, nm);

const T1 = await pc.newPage();
T1.on('pageerror', (e) => console.log('T1 pageerror', e.message));
T1.on('console', (m) => { if (m.type() === 'error' || m.text().startsWith('[')) console.log('T1', m.text()); });
await T1.addInitScript(() => { window.__tab = 'T1'; });
await T1.goto(base + '?debug=1');
await T1.waitForSelector('#login-form');
await signUp(T1, 'Tab One', 'tabone');
const T2 = await pc.newPage();
T2.on('pageerror', (e) => console.log('T2 pageerror', e.message));
T2.on('console', (m) => { if (m.type() === 'error' || m.text().startsWith('[')) console.log('T2', m.text()); });
await T2.addInitScript(() => { window.__tab = 'T2'; });
await T2.goto(base + '?debug=1');
await T2.waitForSelector('#login-form');
await signUp(T2, 'Tab Two', 'tabtwo');
const id1 = await T1.evaluate(() => window.sokoskoolDebug.currentUser().id);
const id2 = await T2.evaluate(() => window.sokoskoolDebug.currentUser().id);
console.log('ids', id1, id2);
await connectDevice(T1);
await connectDevice(T2);
await openChat(T1, 'Tab Two');
await openChat(T2, 'Tab One');
await openChat(T2, 'ADELTE');
await sendText(T1, 'Did you get this?');
await sleep(1500);
console.log(JSON.stringify(await dump(T1, 'T1 after send'), null, 1));
console.log(JSON.stringify(await dump(T2, 'T2 after send'), null, 1));
await T2.click('.thread[data-id="' + id1 + '"]');
await T2.waitForSelector('#chat-input');
await sleep(1500);
console.log('T1 after open', JSON.stringify((await dump(T1, 'T1 after open')).msgs), (await dump(T1, 'x')).rcpts);
console.log('T2 after open', JSON.stringify((await dump(T2, 'T2 after open')).msgs));
await browser.close();
relay.kill('SIGTERM');
