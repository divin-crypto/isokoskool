// Raw Chromium data-channel throughput on loopback (no app logic).
import { chromium } from 'playwright';
const b = await chromium.launch();
const p = await (await b.newContext()).newPage();
await p.goto('about:blank');
const run = (opts) => p.evaluate(async ({ lanes, chunk, ordered, total }) => {
  const a = new RTCPeerConnection(), c = new RTCPeerConnection();
  const ice = (pc, other) => { pc.onicecandidate = (e) => { if (e.candidate) other.addIceCandidate(e.candidate); }; };
  ice(a, c); ice(c, a);
  const recv = [];
  let got = 0;
  const all = new Promise((r) => { c.ondatachannel = (e) => { e.channel.binaryType = 'arraybuffer'; e.channel.onmessage = (m) => { got += m.data.byteLength; if (got >= total) r(); }; }; });
  const dcs = [];
  for (let i = 0; i < lanes; i++) dcs.push(a.createDataChannel('f' + i, { ordered }));
  await a.setLocalDescription(await a.createOffer());
  await c.setRemoteDescription(a.localDescription);
  await c.setLocalDescription(await c.createAnswer());
  await a.setRemoteDescription(c.localDescription);
  await new Promise((r) => { const t = setInterval(() => { if (dcs.every((d) => d.readyState === 'open')) { clearInterval(t); r(); } }, 5); });
  const buf = new Uint8Array(chunk); for (let i = 0; i < chunk; i += 4096) crypto.getRandomValues(buf.subarray(i, Math.min(chunk, i + 4096)));
  const t0 = performance.now();
  let sent = 0, next = 0;
  await new Promise((resolve) => {
    const feed = () => {
      while (sent < total) {
        const dc = dcs[next++ % lanes];
        if (dc.bufferedAmount > 8 * 1024 * 1024) { setTimeout(feed, 1); return; }
        dc.send(buf); sent += chunk;
      }
      resolve();
    };
    feed();
  });
  await all;
  const ms = performance.now() - t0;
  a.close(); c.close();
  return Math.round(ms) + ' ms -> ' + (total / 1048576 / (ms / 1000)).toFixed(1) + ' MB/s';
}, opts);
const total = 64 * 1024 * 1024;
console.log('1 lane,  60 KB, ordered   :', await run({ lanes: 1, chunk: 60 * 1024, ordered: true, total }));
console.log('1 lane, 256 KB, ordered   :', await run({ lanes: 1, chunk: 256 * 1024, ordered: true, total }));
console.log('1 lane, 256 KB, unordered :', await run({ lanes: 1, chunk: 256 * 1024, ordered: false, total }));
console.log('4 lanes, 256 KB, unordered:', await run({ lanes: 4, chunk: 256 * 1024, ordered: false, total }));
console.log('8 lanes, 256 KB, unordered:', await run({ lanes: 8, chunk: 256 * 1024, ordered: false, total }));
console.log('4 lanes,  64 KB, unordered:', await run({ lanes: 4, chunk: 64 * 1024, ordered: false, total }));
await b.close();
