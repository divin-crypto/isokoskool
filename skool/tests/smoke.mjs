// Smoke test: load the built app, report console/page errors, capture screenshots.
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(import.meta.dirname, '..');
const fileUrl = 'file://' + path.join(root, 'index.html');
const outDir = path.join(import.meta.dirname, 'out');   // screenshots land in tests/out
fs.mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const errors = [];

async function shot(name, viewport, extra) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${name}] console.${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[${name}] pageerror: ${e.message}`));
  await page.goto(fileUrl);
  await page.waitForTimeout(400);
  if (extra) await extra(page);
  await page.screenshot({ path: path.join(outDir, name + '.png'), fullPage: !!extra?.fullPage });
  await context.close();
}

await shot('auth-desktop', { width: 1440, height: 900 });
await shot('auth-mobile', { width: 390, height: 844 }, async (page) => {
  await page.click('[data-tab="signup"]');
  await page.waitForTimeout(200);
});
await shot('feed-desktop', { width: 1440, height: 1000 }, async (page) => {
  await page.fill('#login-form input[name="username"]', 'ADELTE');
  await page.fill('#login-form input[name="password"]', 'MAB.2010');
  await page.click('#login-form button[type="submit"]');
  await page.waitForTimeout(600);
});
await shot('feed-mobile', { width: 390, height: 844 }, async (page) => {
  await page.fill('#login-form input[name="username"]', 'ADELTE');
  await page.fill('#login-form input[name="password"]', 'MAB.2010');
  await page.click('#login-form button[type="submit"]');
  await page.waitForTimeout(600);
});

await browser.close();
if (errors.length) {
  console.log('ERRORS:\n' + errors.join('\n'));
  process.exit(1);
}
console.log('smoke OK — no console or page errors');
