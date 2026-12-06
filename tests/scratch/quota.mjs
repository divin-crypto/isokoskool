// Probe: how much can this sandbox's browser actually hold in its origin-private file system?
// Run: node scratch/quota.mjs
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import http from 'node:http';

const root = path.resolve(import.meta.dirname, '..', '..');
const port = 9700 + Math.floor(Math.random() * 90);
const base = 'http://localhost:' + port + '/';
const relay = spawn(process.execPath, [path.join(root, 'server', 'relay.js'), '--port', String(port), '--quiet'], { stdio: 'ignore' });
for (let i = 0; i < 50; i++) {
  const ok = await new Promise((res) => http.get(base + 'healthz', (r) => { r.resume(); res(r.statusCode === 200); }).on('error', () => res(false)));
  if (ok) break;
  await new Promise((r) => setTimeout(r, 100));
}
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(base + '?debug=1');
await page.waitForSelector('#login-form');
const out = await page.evaluate(async () => {
  const MB = 1024 * 1024;
  const est = await navigator.storage.estimate();
  const res = { quotaMB: Math.round(est.quota / MB), usageMB: Math.round(est.usage / MB) };
  const root = await navigator.storage.getDirectory();
  for await (const [n] of root.entries()) { try { await root.removeEntry(n, { recursive: true }); } catch (err) { /* ignore */ } }
  // One growing file, written the way the transfer worker writes.
  let written = 0;
  let error = null;
  try {
    const fh = await root.getFileHandle('probe.bin', { create: true });
    const w = await fh.createWritable();
    const buf = new Uint8Array(8 * MB);
    for (let i = 0; i < buf.length; i++) buf[i] = i & 255;
    for (let i = 0; i < 400; i++) { await w.write({ type: 'write', position: written, data: buf }); written += buf.length; }
    await w.close();
  } catch (err) { error = String(err && err.message || err); }
  res.writtenMB = Math.round(written / MB);
  res.error = error;
  const after = await navigator.storage.estimate();
  res.usageAfterMB = Math.round(after.usage / MB);
  return res;
});
console.log(JSON.stringify(out));
await browser.close();
relay.kill('SIGTERM');
