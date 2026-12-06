// Makes tests/fixtures/tiny.webm with Chromium itself (no ffmpeg needed).
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage();
const base64 = await page.evaluate(async () => {
  const canvas = document.createElement('canvas');
  canvas.width = 320; canvas.height = 240;
  const ctx = canvas.getContext('2d');
  const stream = canvas.captureStream(30);
  const mime = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise((res) => { rec.onstop = res; });
  let t = 0;
  rec.start(100);
  const timer = setInterval(() => {
    t++;
    ctx.fillStyle = 'hsl(' + (t * 12) + ',70%,45%)';
    ctx.fillRect(0, 0, 320, 240);
    ctx.fillStyle = '#fff';
    ctx.font = '26px sans-serif';
    ctx.fillText('SokoSkool ' + t, 30, 130);
  }, 100);
  await new Promise((r) => setTimeout(r, 2600));
  clearInterval(timer);
  rec.stop();
  await done;
  const blob = new Blob(chunks, { type: 'video/webm' });
  const buffer = await blob.arrayBuffer();
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
});
await browser.close();
const out = path.join(import.meta.dirname, '..', 'fixtures', 'tiny.webm');
fs.writeFileSync(out, Buffer.from(base64, 'base64'));
console.log('wrote', out, fs.statSync(out).size, 'bytes');
