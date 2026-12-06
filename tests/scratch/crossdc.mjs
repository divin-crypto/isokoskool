// Probe: raw data-channel throughput between two pages (two renderer processes) with no app
// logic in the way, to see what the cross-page ceiling of this sandbox is.
// Run: node scratch/crossdc.mjs
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import http from 'node:http';

const root = path.resolve(import.meta.dirname, '..', '..');
const port = 8900 + Math.floor(Math.random() * 90);
const base = 'http://localhost:' + port + '/';
const relay = spawn(process.execPath, [path.join(root, 'server', 'relay.js'), '--port', String(port), '--quiet'], { stdio: 'ignore' });
for (let i = 0; i < 50; i++) {
  const ok = await new Promise((res) => http.get(base + 'healthz', (r) => { r.resume(); res(r.statusCode === 200); }).on('error', () => res(false)));
  if (ok) break;
  await new Promise((r) => setTimeout(r, 100));
}

const browser = await chromium.launch();
const ctx = await browser.newContext();
const pages = {};
await ctx.exposeBinding('__toNode', async (_source, msg) => {
  const target = pages[msg.to];
  if (target) await target.evaluate((m) => window.__fromNode(m), msg);
});
const boot = async (name) => {
  const page = await ctx.newPage();
  pages[name] = page;
  await page.goto(base + '?debug=1');
  await page.waitForSelector('#login-form');
  await page.evaluate((who) => {
    window.__who = who;
    window.__fromNode = (m) => window.__onSignal && window.__onSignal(m);
    window.__send = (data) => window.__toNode({ from: who, to: who === 'a' ? 'b' : 'a', data });
  }, name);
  return page;
};
const A = await boot('a');
const B = await boot('b');

async function run({ sizeMB, chunkKB, ordered, lanes }) {
  const size = sizeMB * 1024 * 1024;
  const [sender, receiver] = ordered ? [A, B] : [A, B];
  const result = await Promise.all([
    receiver.evaluate(async ({ lanes, size }) => {
      window.__want = size;
      window.__onSignal = null;
      const pcs = [];
      const pending = [];
      let bytes = 0;
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      for (let i = 0; i < lanes; i++) {
        const pc = new RTCPeerConnection();
        pcs.push(pc);
        pc.onicecandidate = (e) => { if (e.candidate) window.__send({ k: 'ice', lane: i, c: e.candidate.toJSON() }); };
        pc.ondatachannel = (e) => {
          e.channel.binaryType = 'arraybuffer';
          e.channel.onmessage = (m) => { bytes += m.data.byteLength; if (bytes >= window.__want) resolveDone(); };
        };
        window.__onSignal = async (m) => {
          const d = m.data;
          if (d.k === 'sdp') { await pc.setRemoteDescription(d.sdp); if (d.sdp.type === 'offer') { const a = await pc.createAnswer(); await pc.setLocalDescription(a); window.__send({ k: 'sdp', lane: i, sdp: pc.localDescription.toJSON() }); } }
          else if (d.k === 'ice') await pc.addIceCandidate(d.c).catch(() => {});
        };
      }
      await window.__send({ k: 'ready', lanes });
      await done;
      pcs.forEach((p) => p.close());
      return bytes;
    }, { lanes, size }),
    sender.evaluate(async ({ size, chunkKB, ordered, lanes }) => {
      const chunk = chunkKB * 1024;
      const pcs = [];
      const dcs = [];
      const pending = [];
      window.__onSignal = async (m) => {
        const d = m.data;
        if (d.k === 'ready') {
          for (let i = 0; i < lanes; i++) {
            const pc = new RTCPeerConnection();
            pcs.push(pc);
            pc.onicecandidate = (e) => { if (e.candidate) window.__send({ k: 'ice', lane: i, c: e.candidate.toJSON() }); };
            const dc = pc.createDataChannel('f' + i, { ordered });
            dcs.push(dc);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            window.__send({ k: 'sdp', lane: i, sdp: pc.localDescription.toJSON() });
          }
        } else if (d.k === 'sdp') { await pcs[d.lane].setRemoteDescription(d.sdp); pending[d.lane](); }
        else if (d.k === 'ice') await pcs[d.lane].addIceCandidate(d.c).catch(() => {});
      };
      const opened = dcs.map((_, i) => new Promise((r) => { pending[i] = r; }));
      const ready = new Promise((r) => { const prev = window.__onSignal; window.__onSignal = async (m) => { await prev(m); if (m.data.k === 'ready') r(); }; });
      await ready;
      await Promise.all(opened);
      await Promise.all(dcs.map((dc) => new Promise((r) => { if (dc.readyState === 'open') r(); else dc.onopen = r; })));
      const buf = new Uint8Array(chunk);
      const t0 = performance.now();
      let lane = 0;
      for (let off = 0; off < size; off += chunk) {
        const dc = dcs[lane++ % lanes];
        while (dc.bufferedAmount > 4 * 1024 * 1024) await new Promise((r) => setTimeout(r, 1));
        dc.send(buf);
      }
      await Promise.all(dcs.map((dc) => new Promise((r) => { const t = setInterval(() => { if (dc.bufferedAmount === 0) { clearInterval(t); r(); } }, 5); })));
      const ms = performance.now() - t0;
      pcs.forEach((p) => p.close());
      return ms;
    }, { size, chunkKB, ordered, lanes })
  ]);
  return result;
}

const cases = [
  { sizeMB: 64, chunkKB: 256, ordered: true, lanes: 1 },
  { sizeMB: 64, chunkKB: 256, ordered: false, lanes: 1 },
  { sizeMB: 64, chunkKB: 256, ordered: false, lanes: 4 },
  { sizeMB: 64, chunkKB: 64, ordered: false, lanes: 1 }
];
for (const c of cases) {
  const [bytes, ms] = await run(c);
  console.log(`${c.sizeMB} MB, ${c.chunkKB} KB chunks, ${c.ordered ? 'ordered' : 'unordered'}, ${c.lanes} lane(s): ${(bytes / 1024 / 1024 / (ms / 1000)).toFixed(1)} MB/s (${ms.toFixed(0)} ms, ${bytes} bytes)`);
}
await browser.close();
relay.kill('SIGTERM');
