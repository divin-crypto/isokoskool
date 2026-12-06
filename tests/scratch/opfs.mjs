// Probe: how fast can this sandbox write to and read from the origin-private file system
// the way the transfer worker does? Sets the ceiling for disk-to-disk transfers here.
// Run: node scratch/opfs.mjs
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import http from 'node:http';

const root = path.resolve(import.meta.dirname, '..', '..');
const port = 8600 + Math.floor(Math.random() * 300);
const base = 'http://localhost:' + port + '/';
const relay = spawn(process.execPath, [path.join(root, 'server', 'relay.js'), '--port', String(port), '--quiet'], { stdio: 'ignore' });
const up = async () => {
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise((res) => http.get(base + 'healthz', (r) => { r.resume(); res(r.statusCode === 200); }).on('error', () => res(false)));
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
await up();

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(base + '?debug=1');
await page.waitForSelector('#login-form');

const out = await page.evaluate(async () => {
  const MB = 1024 * 1024, SIZE = 24 * MB;
  const src = new Uint8Array(2 * MB);
  for (let i = 0; i < src.length; i++) src[i] = (i * 31) & 255;
  const workerCode = `
    addEventListener('unhandledrejection', (e) => postMessage({ error: String(e.reason && e.reason.message || e.reason) }));
    onmessage = async (e) => {
      const { cmd, name, size, batch } = e.data;
      const root = await navigator.storage.getDirectory();
      if (cmd === 'write') {
        const fh = await root.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        const buf = new Uint8Array(batch);
        for (let i = 0; i < buf.length; i++) buf[i] = (i * 31) & 255;
        let t0 = performance.now();
        for (let off = 0; off < size; off += batch) {
          await w.write({ type: 'write', position: off, data: buf.slice(0, Math.min(batch, size - off)) });
        }
        const tWrite = performance.now() - t0;
        t0 = performance.now();
        await w.close();
        postMessage({ tWrite, tClose: performance.now() - t0 });
      } else {
        const fh = await root.getFileHandle(name);
        const file = await fh.getFile();
        let t0 = performance.now();
        for (let off = 0; off < size; off += batch) await file.slice(off, Math.min(size, off + batch)).arrayBuffer();
        postMessage({ tRead: performance.now() - t0 });
      }
    };`;
  const url = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
  const run = (msg) => new Promise((res, rej) => {
    const w = new Worker(url);
    w.onmessage = (e) => { if (e.data && e.data.error) rej(new Error(e.data.error)); else res(e.data); w.terminate(); };
    w.onerror = (e) => rej(new Error(e.message));
    w.postMessage(msg);
  });
  const res = {};
  const est = await navigator.storage.estimate();
  res.quota = Math.round(est.quota / MB) + ' MB, used ' + Math.round(est.usage / MB) + ' MB';
  const root = await navigator.storage.getDirectory();
  for await (const [n] of root.entries()) { try { await root.removeEntry(n, { recursive: true }); } catch (err) { /* ignore */ } }
  const BATCH = 2 * MB;
  const w = await run({ cmd: 'write', name: 'probe.bin', size: SIZE, batch: BATCH });
  res.writeBatch2MB = (SIZE / MB / (w.tWrite / 1000)).toFixed(1) + ' MB/s, commit ' + (w.tClose / 1000).toFixed(2) + ' s';
  const r = await run({ cmd: 'read', name: 'probe.bin', size: SIZE, batch: 256 * 1024 });
  res.readSlice256KB = (SIZE / MB / (r.tRead / 1000)).toFixed(1) + ' MB/s';
  const w4 = await run({ cmd: 'write', name: 'probe4.bin', size: SIZE, batch: 8 * MB });
  res.writeBatch8MB = (SIZE / MB / (w4.tWrite / 1000)).toFixed(1) + ' MB/s, commit ' + (w4.tClose / 1000).toFixed(2) + ' s';
  res.writeTotal2MB = (SIZE / MB / ((w.tWrite + w.tClose) / 1000)).toFixed(1) + ' MB/s including commit';
  return res;
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
relay.kill('SIGTERM');
