// Loopback throughput of the transfer engine + SCTP limits in this Chromium.
import { chromium } from 'playwright';
import path from 'node:path';
const url = 'file://' + path.resolve(process.env.APP || path.join('..', 'index.html')) + '?debug=1';
const b = await chromium.launch();
const p = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
await p.goto(url);
await p.waitForSelector('#login-form');
await p.click('[data-tab="signup"]');
await p.fill('#signup-form [name="fullName"]', 'Bench User');
await p.fill('#signup-form [name="studentClass"]', 'S5');
await p.fill('#signup-form [name="username"]', 'bench');
await p.fill('#signup-form [name="password"]', 'pass1234');
await p.click('#signup-form button[type="submit"]');
await p.waitForSelector('.sidebar');
const limits = await p.evaluate(async () => {
  const a = new RTCPeerConnection(), c = new RTCPeerConnection();
  const dc = a.createDataChannel('x');
  const opened = new Promise((r) => { c.ondatachannel = (e) => { e.channel.onopen = r; }; });
  const ice = (pc, other) => { pc.onicecandidate = (e) => { if (e.candidate) other.addIceCandidate(e.candidate); }; };
  ice(a, c); ice(c, a);
  await a.setLocalDescription(await a.createOffer());
  await c.setRemoteDescription(a.localDescription);
  await c.setLocalDescription(await c.createAnswer());
  await a.setRemoteDescription(c.localDescription);
  await opened;
  return { maxA: a.sctp && a.sctp.maxMessageSize, maxC: c.sctp && c.sctp.maxMessageSize, ua: navigator.userAgent };
});
console.log('sctp', JSON.stringify(limits));
for (const mb of [8, 64, 64]) {
  const r = await p.evaluate((n) => window.sokoskoolDebug.transfers.selfTest(n), mb);
  if (r.ok) console.log(`selfTest ${mb} MB: ${Math.round(r.ms)} ms -> ${(r.bytes / 1048576 / (r.ms / 1000)).toFixed(1)} MB/s (${r.worker})`);
  else console.log('FAILED', r.error);
}
await b.close();
