// Screenshots of the new screens, taken against the stand-in backend.
import fs from 'node:fs';
import path from 'node:path';
import { startApp, sleep, sleepUntil } from '../lib/harness.mjs';

const OUT = path.join(import.meta.dirname, '..', 'out');
fs.mkdirSync(OUT, { recursive: true });
const app = await startApp();
const A = await app.open('A');
await A.waitForSelector('#login-form', { timeout: 20000 });
await A.click('[data-action="auth-tab"][data-tab="signup"]');
await A.fill('#signup-form [name="fullName"]', 'Aline Uwase');
await A.fill('#signup-form [name="studentClass"]', 'S5 MCE');
await A.fill('#signup-form [name="username"]', 'aline');
await A.fill('#signup-form [name="password"]', 'aline123');
await A.click('#signup-form button[type="submit"]');
await A.waitForSelector('.sidebar', { timeout: 30000 });

// a listing, so the feed is not empty
await A.click('[data-action="new-product"]');
await A.fill('#product-form [name="title"]', 'Scientific calculator');
await A.fill('#product-form [name="price"]', '12000');
await A.setInputFiles('#product-photo-input', path.join(import.meta.dirname, '..', 'fixtures', 'calc.jpg'));
await A.waitForFunction(() => { const i = document.getElementById('product-photo-preview'); return i && !i.hidden; }, null, { timeout: 15000 });
await A.click('#product-form button[type="submit"]');
await sleep(1200);

// a story, so the Stories page has a card
await A.locator('[data-action="add-story"]:visible').first().click();
await A.setInputFiles('#story-photo-input', path.join(import.meta.dirname, '..', 'fixtures', 'story_campus.jpg'));
await A.waitForFunction(() => { const b = document.getElementById('story-submit'); return b && !b.disabled; }, null, { timeout: 15000 });
await A.click('#story-submit');
await sleep(1500);

await A.locator('[data-action="nav"][data-route="stories"]:visible').first().click();
await sleep(800);
await A.screenshot({ path: path.join(OUT, 'ui-stories.png'), fullPage: false });

// the video editor
await A.locator('[data-action="nav"][data-route="feed"]:visible').first().click();
await sleep(500);
await A.locator('[data-action="add-story"]:visible').first().click();
await A.setInputFiles('#story-photo-input', path.join(import.meta.dirname, '..', 'fixtures', 'tiny.webm'));
await A.waitForSelector('#video-editor-form', { timeout: 30000 });
await A.click('[data-action="ve-auto"]');
await sleep(900);
await A.screenshot({ path: path.join(OUT, 'ui-editor.png'), fullPage: false });

// the games page with the peer-to-peer option in the window
await A.keyboard.press('Escape');
await A.locator('[data-action="nav"][data-route="games"]:visible').first().click();
await sleep(500);
await A.click('[data-action="new-game"]');
await sleep(700);
await A.screenshot({ path: path.join(OUT, 'ui-games-p2p.png'), fullPage: false });

await app.close();
console.log('shots written to', OUT);
