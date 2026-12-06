// End-to-end tests for the newer SokoSkool features in one browser:
// always-follow admin, video stories, Shorts, the games library and the inbox.
// (Cross-device P2P transfer is covered by p2p.mjs.)
// Run: node features.mjs
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const fileUrl = 'file://' + path.join(root, 'index.html') + '?debug=1';
const fixture = (name) => path.join(root, 'tests', 'fixtures', name);
const KEY = 'sokoskool_state_v1';

let passed = 0, failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}
const section = (t) => console.log('\n== ' + t + ' ==');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
// Test-only: Playwright cannot drive the native File System Access dialogs, so let the app
// use its <input type="file"> fallbacks for choosing a game folder and for sending files.
await context.addInitScript(() => {
  Object.defineProperty(window, 'showOpenFilePicker', { value: undefined, configurable: true });
  Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true });
});
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('dialog', (d) => d.accept());

const getState = () => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), KEY);
const text = (sel) => page.locator(sel).first().innerText();
const count = (sel) => page.locator(sel).count();
const gone = (sel) => page.waitForFunction((s) => !document.querySelector(s), sel, { timeout: 5000 });
const me = async (username) => (await getState()).users.find((u) => u.username.toLowerCase() === username.toLowerCase());

async function signup(fullName, cls, username, password) {
  await page.click('[data-tab="signup"]');
  await page.fill('#signup-form [name="fullName"]', fullName);
  await page.fill('#signup-form [name="studentClass"]', cls);
  await page.fill('#signup-form [name="username"]', username);
  await page.fill('#signup-form [name="password"]', password);
  await page.click('#signup-form button[type="submit"]');
  await page.waitForSelector('.sidebar');
}
async function login(username, password) {
  await page.fill('#login-form [name="username"]', username);
  await page.fill('#login-form [name="password"]', password);
  await page.click('#login-form button[type="submit"]');
  await page.waitForSelector('.sidebar');
}
async function logout() {
  await page.click('.sidebar [data-action="logout"]');
  await page.waitForSelector('#login-form');
}
async function reload() {
  await page.reload();
  await page.waitForSelector('.sidebar');
}
// The connection switch belongs to the tab: every student who signs in here has to switch it on again.
async function connect() {
  await page.click('.sidebar [data-route="inbox"]');
  await page.click('[data-action="signal-settings"]');
  await page.waitForSelector('#connect-toggle');
  await page.check('#connect-toggle');
  await page.waitForSelector('.conn--local', { timeout: 8000 });
  await page.keyboard.press('Escape');
}

// A real WebM clip, recorded in the browser from an animated canvas.
async function makeVideo(opts) {
  const b64 = await page.evaluate(async ({ color, text, seconds, w, h }) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    const rec = new MediaRecorder(c.captureStream(30), { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 500000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise((res) => { rec.onstop = res; });
    rec.start();
    const t0 = performance.now();
    await new Promise((res) => {
      const draw = () => {
        const t = (performance.now() - t0) / 1000;
        g.fillStyle = color; g.fillRect(0, 0, w, h);
        g.fillStyle = '#ffffff'; g.font = 'bold 54px sans-serif'; g.textAlign = 'center';
        g.fillText(text, w / 2, h / 2 + Math.sin(t * 5) * 70);
        if (t < seconds) requestAnimationFrame(draw); else res();
      };
      draw();
    });
    rec.stop();
    await stopped;
    const buf = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 8192) s += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
    return btoa(s);
  }, { w: 360, h: 640, seconds: 1.6, ...opts });
  return Buffer.from(b64, 'base64');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sokoskool-features-'));
// A game is a folder: a few files in it, one of them in a sub-folder.
const gameDir = path.join(tmp, 'math-quiz');
fs.mkdirSync(path.join(gameDir, 'data'), { recursive: true });
fs.writeFileSync(path.join(gameDir, 'readme.txt'), 'Math Quiz — offline quiz for S5.\n');
fs.writeFileSync(path.join(gameDir, 'game.bin'), crypto.randomBytes(2 * 1024 * 1024));
fs.writeFileSync(path.join(gameDir, 'data', 'questions.json'), JSON.stringify({ questions: [] }));
const gameBytes = ['readme.txt', 'game.bin', 'data/questions.json'].reduce((sum, f) => sum + fs.statSync(path.join(gameDir, f)).size, 0);

try {
  await page.goto(fileUrl);
  await page.waitForSelector('#login-form');

  /* ------------------------------------------------------------------ */
  section('Nothing is shared until the device is connected');
  await signup('Marie Uwase', 'S5 MCE', 'marie', 'pass1234');
  await page.click('.sidebar [data-route="inbox"]');
  check('The inbox says this device is private', norm(await text('.inbox__conn')).includes('Private'), await text('.inbox__conn'));
  check('No other student is known', (await page.evaluate(() => window.sokoskoolDebug.signal.users().length)) === 0);
  await page.click('[data-action="signal-settings"]');
  await page.waitForSelector('#connect-toggle');
  check('The connection switch starts off', !(await page.isChecked('#connect-toggle')));
  await page.check('#connect-toggle');
  await page.waitForSelector('.conn--local', { timeout: 8000 });
  check('Switching it on connects (this browser only, as no server is set)', norm(await text('.inbox__conn')).includes('Local'), await text('.inbox__conn'));
  await page.keyboard.press('Escape');

  /* ------------------------------------------------------------------ */
  section('Every student always follows the admin');
  check('New student follows ADELTE', (await me('marie')).following.includes('u_admin'));
  check('The admin counts the new student as a follower', (await getState()).users.filter((u) => u.following.includes('u_admin')).length >= 1);
  await page.click('.sidebar [data-route="profile"]');
  await page.click('.profile__stats [data-action="open-following"]');
  await page.waitForSelector('#follow-list-wrap');
  await page.click('#follow-list-wrap [data-action="open-profile"][data-id="u_admin"]');
  await page.waitForFunction(() => /ADELTE/.test(document.querySelector('.profile').textContent));
  check('Admin profile shows a locked “Following” chip', await page.locator('.profile .follow-lock').isVisible());
  check('There is no unfollow button for the admin', (await count('.profile [data-action="toggle-follow"][data-id="u_admin"]')) === 0);
  await page.click('.profile .follow-lock');
  check('Clicking the chip does not unfollow', (await me('marie')).following.includes('u_admin'));
  // Even a hand-made button cannot unfollow the admin.
  await page.evaluate(() => {
    const b = document.createElement('button');
    b.dataset.action = 'toggle-follow'; b.dataset.id = 'u_admin'; b.id = 'fake-unfollow';
    document.body.appendChild(b); b.click(); b.remove();
  });
  check('The follow action refuses to unfollow the admin', (await me('marie')).following.includes('u_admin'));
  check('A toast explains the rule', (await page.locator('.toast').allInnerTexts()).some((t) => /always follow/i.test(t)));

  // The admin posts an item: its card shows the lock for other students.
  await logout();
  check('Logging out makes the tab private again', !(await page.evaluate(() => window.sokoskoolDebug.state().settings.connect)));
  await login('ADELTE', 'MAB.2010');
  await page.click('.sell-btn');
  await page.waitForSelector('#product-form');
  await page.fill('#product-form [name="title"]', 'Admin Notice Board');
  await page.fill('#product-form [name="price"]', '1500');
  await page.setInputFiles('#product-photo-input', fixture('books.jpg'));
  await page.waitForFunction(() => !document.querySelector('#product-photo-preview').hidden);
  await page.click('#product-form button[type="submit"]');
  await gone('#product-form');
  await logout();
  // A second student with a listing, so that following from a product card can be tested.
  await signup('Diane Mukamana', 'Senior 2', 'diane', 'pass1234');
  await page.click('.sell-btn');
  await page.waitForSelector('#product-form');
  await page.fill('#product-form [name="title"]', 'Scientific Calculator (FX-991)');
  await page.fill('#product-form [name="price"]', '12000');
  await page.fill('#product-form [name="discount"]', '20');
  await page.setInputFiles('#product-photo-input', fixture('calc.jpg'));
  await page.waitForFunction(() => !document.querySelector('#product-photo-preview').hidden);
  await page.click('#product-form button[type="submit"]');
  await gone('#product-form');
  await logout();
  await login('marie', 'pass1234');
  const adminCard = page.locator('.product', { hasText: 'Admin Notice Board' });
  check('Admin’s product card shows the locked chip', await adminCard.locator('.follow-lock').isVisible());
  check('Admin’s product card has no Follow/Unfollow button', (await adminCard.locator('[data-action="toggle-follow"]').count()) === 0);
  const otherCard = page.locator('.product', { hasText: 'Scientific Calculator' }).first();
  check('Other sellers can still be followed from their cards', (await otherCard.locator('[data-action="toggle-follow"]').count()) === 1);

  /* ------------------------------------------------------------------ */
  section('Video story');
  const storyClip = await makeVideo({ color: '#6c4df6', text: 'STORY' });
  check('Recorded a real video clip in the browser', storyClip.length > 2000, storyClip.length + ' bytes');
  await page.click('.story-add');
  await page.waitForSelector('#story-form');
  await page.setInputFiles('#story-photo-input', { name: 'story.webm', mimeType: 'video/webm', buffer: storyClip });
  await page.waitForFunction(() => !document.querySelector('#story-submit').disabled);
  check('Video preview is shown before sharing', await page.locator('#story-video-preview').isVisible());
  await page.click('#story-submit');
  await gone('#story-form');
  const marieId = (await me('marie')).id;
  const myStory = (await getState()).stories.find((s) => s.userId === marieId);
  check('Story is stored as a video', myStory && myStory.kind === 'video' && /^id:/.test(myStory.media));
  check('The stories bar marks it as a video', (await count('.story-item .ring__video')) >= 1);
  await page.click('.story-item__btn[data-id="' + marieId + '"]');
  await page.waitForSelector('.story-viewer video.story-video');
  await page.waitForFunction(() => { const v = document.querySelector('.story-video'); return v && v.readyState >= 2 && !v.paused; }, null, { timeout: 8000 });
  check('The story video plays full screen', true);
  await page.waitForFunction(() => { const v = document.querySelector('.story-video'); return v && v.currentTime > 0.2; }, null, { timeout: 8000 });
  check('Playback position advances', true);
  check('Poster name and class are shown', norm(await text('.story-user')).includes('Marie Uwase') && norm(await text('.story-user')).includes('S5 MCE'));
  await page.keyboard.press('Escape');
  await gone('.story-viewer');
  await reload();
  await page.click('.story-item__btn[data-id="' + marieId + '"]');
  await page.waitForSelector('.story-viewer video.story-video');
  await page.waitForFunction(() => { const v = document.querySelector('.story-video'); return v && v.readyState >= 2 && !v.paused; }, null, { timeout: 8000 });
  check('The video story survives a reload and still plays', true);
  await page.keyboard.press('Escape');

  /* ------------------------------------------------------------------ */
  section('Shorts');
  const clipA = await makeVideo({ color: '#ec4899', text: 'A' });
  const clipB = await makeVideo({ color: '#0ea5e9', text: 'B', seconds: 2.2 });
  await page.click('.sidebar [data-route="shorts"]');
  check('Shorts opens empty', (await count('.short')) === 0 && norm(await text('.shorts')).includes('No shorts yet'), norm(await text('.shorts')));
  const uploadShort = async (buffer, caption) => {
    await page.click('[data-action="new-short"]');
    await page.waitForSelector('#short-form');
    await page.setInputFiles('#short-video-input', { name: 'short.webm', mimeType: 'video/webm', buffer });
    await page.waitForFunction(() => !document.querySelector('#short-submit').disabled, null, { timeout: 10000 });
    await page.fill('#short-form [name="caption"]', caption);
    await page.click('#short-submit');
    await gone('#short-form');
  };
  await uploadShort(clipA, 'First short');
  await page.waitForSelector('.short');
  check('The uploaded short joins the feed', (await count('.short')) === 1);
  check('Its caption is shown', norm(await text('.short__caption')).includes('First short'));
  await page.waitForFunction(() => { const v = document.querySelector('.short.is-active .short__video'); return v && v.readyState >= 2 && !v.paused && v.currentTime > 0.1; }, null, { timeout: 8000 });
  check('The first short plays automatically', true);
  check('A poster frame was captured', await page.locator('.short.is-active .short__video').evaluate((v) => /^data:image\/jpeg/.test(v.poster)));
  await uploadShort(clipB, 'Second short');
  await page.waitForFunction(() => document.querySelectorAll('.short').length === 2);
  check('The newest short is first and playing', norm(await text('.short.is-active .short__caption')).includes('Second short'));
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => { const a = document.querySelector('.short.is-active'); const v = a && a.querySelector('.short__video'); return a && a.dataset.index === '1' && v && !v.paused; }, null, { timeout: 8000 });
  check('Scrolling down plays the next short', true);
  check('…and pauses the previous one', await page.locator('.short[data-index="0"] .short__video').evaluate((v) => v.paused));

  await page.click('.short.is-active [data-action="short-like"]');
  check('Like count goes to 1', (await text('.short.is-active [data-action="short-like"] span')) === '1');
  check('Like is saved', (await getState()).shorts.some((s) => s.likes.length === 1));
  await page.click('.short.is-active [data-action="short-comments"]');
  await page.waitForSelector('#short-comment-form');
  check('Comments start empty', norm(await text('#short-comments')).includes('No comments yet'));
  await page.fill('#short-comment-form [name="text"]', 'Nice clip!');
  await page.press('#short-comment-form [name="text"]', 'Enter');
  check('A comment can be posted', norm(await text('#short-comments')).includes('Nice clip!'));
  await page.keyboard.press('Escape');
  check('Comment count is shown on the short', (await text('.short.is-active [data-action="short-comments"] span')) === '1');
  const mutedBefore = await page.locator('.short.is-active .short__video').evaluate((v) => v.muted);
  await page.click('.short.is-active [data-action="short-mute"]');
  const mutedAfter = await page.locator('.short.is-active .short__video').evaluate((v) => v.muted);
  check('Sound can be switched off and on', mutedBefore !== mutedAfter);
  await page.click('.short.is-active [data-action="short-to-story"]');
  await page.waitForFunction((id) => JSON.parse(localStorage.getItem('sokoskool_state_v1')).stories.filter((s) => s.userId === id && s.kind === 'video').length === 2, marieId);
  check('A short can be added to the story', true);
  await page.click('.sidebar [data-route="profile"]');
  check('Profile shows a Shorts strip', (await count('.strip__short')) === 2);
  await page.click('.strip__short');
  await page.waitForSelector('.short.is-active');
  check('Tapping a profile short opens it in the feed', norm(await text('.short.is-active .short__caption')).includes('Second short'));

  await reload();
  await page.click('.sidebar [data-route="shorts"]');
  await page.waitForFunction(() => document.querySelectorAll('.short').length === 2);
  await page.waitForFunction(() => { const v = document.querySelector('.short.is-active .short__video'); return v && v.readyState >= 2 && !v.paused; }, null, { timeout: 8000 });
  check('Shorts survive a reload and play from the browser store', true);
  await page.click('.short.is-active [data-action="short-delete"]');
  await page.waitForSelector('#confirm-ok');
  await page.click('#confirm-ok');
  await page.waitForFunction(() => document.querySelectorAll('.short').length === 1);
  check('A short can be deleted', true);

  /* ------------------------------------------------------------------ */
  section('Games library (same browser)');
  await page.click('.sidebar [data-route="games"]');
  check('Games page starts empty', norm(await text('.games')).includes('No games yet'));
  await page.click('[data-action="new-game"]');
  await page.waitForSelector('#game-form');
  await page.click('#game-form button[type="submit"]');
  check('A game needs a title and a folder', (await text('#game-form [data-error-for="title"]')).length > 0 && (await text('#game-folder-error')).length > 0,
    (await text('#game-form [data-error-for="title"]')) + ' / ' + (await text('#game-folder-error')));
  await page.fill('#game-form [name="title"]', 'Math Quiz');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#game-folder-btn')]);
  await chooser.setFiles(gameDir);
  await page.waitForFunction(() => document.querySelector('#game-folder-btn').classList.contains('is-set'));
  check('The whole folder is picked, with its file count and size', /math-quiz/.test(await text('#game-folder-text')) && /3 files/.test(await text('#game-folder-text')) && /2\.00 MB/.test(await text('#game-folder-text')), await text('#game-folder-text'));
  await page.fill('#game-form [name="price"]', '2000');
  await page.fill('#game-form [name="desc"]', 'Offline quiz for S5.');
  await page.setInputFiles('#game-cover-input', fixture('calc.jpg'));
  await page.waitForFunction(() => !document.querySelector('#game-cover-preview').hidden);
  await page.click('#game-form button[type="submit"]');
  await gone('#game-form');
  const gameCard = page.locator('.game', { hasText: 'Math Quiz' });
  const cardText = norm(await gameCard.innerText());
  check('The game appears with its folder, file count, size and price', cardText.includes('2,000 FRW') && /2\.00 MB/.test(cardText) && /3 files/.test(cardText) && cardText.includes('math-quiz'), cardText);
  check('The folder is linked to this computer', cardText.includes('Folder linked to this computer'), cardText);
  check('The cover image is shown', await gameCard.locator('.game__cover img').isVisible());
  const stored = (await getState()).games[0];
  check('Only the details are stored, never the files', stored.size === gameBytes && stored.folderName === 'math-quiz' && stored.fileCount === 3 &&
    !('file' in stored) && !('files' in stored) && !('blob' in stored) && !('handle' in stored), Object.keys(stored).join(','));
  await reload();
  await page.click('.sidebar [data-route="games"]');
  check('The listing survives a reload', (await count('.game')) === 1);
  check('…but the folder has to be linked again in a new tab', norm(await page.locator('.game').innerText()).includes('Folder not linked'), norm(await page.locator('.game').innerText()));
  const [relink] = await Promise.all([page.waitForEvent('filechooser'), page.click('.game [data-action="game-relink"]')]);
  await relink.setFiles(gameDir);
  await page.waitForFunction(() => /Folder linked to this computer/.test(document.querySelector('.game').textContent), null, { timeout: 8000 }).catch(() => {});
  check('Linking the folder again works', norm(await page.locator('.game').innerText()).includes('Folder linked to this computer'), norm(await page.locator('.game').innerText()));

  // Another student must pay first.
  await logout();
  await signup('Eric Ndayisaba', 'Senior 3', 'eric2', 'pass1234');
  await connect();
  await page.click('.sidebar [data-route="games"]');
  check('Another student sees the paid game', (await count('.game')) === 1);
  check('…and cannot download it before paying', (await count('.game [data-action="game-download"]')) === 0);
  await page.click('.game [data-action="game-pay"]');
  await page.waitForSelector('#game-pay-form');
  await page.click('#game-pay-form button[type="submit"]');
  check('A payment reference is required', (await text('#game-pay-form [data-error-for="reference"]')).length > 0);
  await page.fill('#game-pay-form [name="reference"]', 'MP2511.4821.A91340');
  await page.click('#game-pay-form button[type="submit"]');
  check('The payment must be confirmed', await page.locator('#game-pay-error').isVisible());
  await page.check('#game-pay-form [name="confirm"]');
  await page.click('#game-pay-form button[type="submit"]');
  await gone('#game-pay-form');
  check('Payment is waiting for the admin', norm(await page.locator('.game').innerText()).includes('pending admin approval'));
  check('The order is stored as pending', (await getState()).gameOrders.length === 1 && (await getState()).gameOrders[0].status === 'pending');

  await logout();
  await login('ADELTE', 'MAB.2010');
  await page.click('.sidebar [data-route="admin"]');
  const orderRow = page.locator('.order-row', { hasText: 'Math Quiz' });
  check('The admin sees the game payment', norm(await orderRow.innerText()).includes('MP2511.4821.A91340') && norm(await orderRow.innerText()).includes('Eric Ndayisaba'));
  check('The admin panel counts it', /game payments pending\s*1/i.test(norm(await text('.admin .stats'))), norm(await text('.admin .stats')));
  await orderRow.locator('[data-action="admin-order-approve"]').click();
  check('The admin can approve it', norm(await orderRow.innerText()).includes('Approved'));
  await logout();
  await login('eric2', 'pass1234');
  await page.click('.sidebar [data-route="games"]');
  check('After approval the download is unlocked', (await count('.game [data-action="game-download"]')) === 1);
  await logout();
  await login('marie', 'pass1234');
  await page.click('.sidebar [data-route="games"]');
  await page.click('.game [data-action="game-delete"]');
  await page.waitForSelector('#confirm-ok');
  await page.click('#confirm-ok');
  check('The owner can remove the game', (await count('.game')) === 0);
  check('Its orders go with it', (await getState()).gameOrders.length === 0);

  /* ------------------------------------------------------------------ */
  section('Inbox and connection check');
  await connect();
  await page.click('.sidebar [data-route="inbox"]');
  check('Inbox shows the local connection state', norm(await text('.inbox__conn')).includes('Local'));
  await page.click('[data-action="inbox-new"]');
  await page.fill('#new-chat-search', 'Diane');
  await page.click('#new-chat-list .user-row__main');
  await page.waitForSelector('#chat-input');
  await page.fill('#chat-input', 'Hello Diane!');
  await page.press('#chat-input', 'Enter');
  check('A text message is saved in the conversation', norm(await text('#chat-body')).includes('Hello Diane!'));
  check('The conversation is listed', norm(await text('.thread')).includes('Hello Diane!'));
  await page.click('[data-action="signal-settings"]');
  await page.waitForSelector('#signal-form');
  await page.click('#selftest-btn');
  await page.waitForFunction(() => /Works|failed|timed out/.test(document.querySelector('#selftest-result').textContent), null, { timeout: 90000 });
  check('The built-in WebRTC self-test passes', /Works/.test(await text('#selftest-result')), await text('#selftest-result'));
  await page.keyboard.press('Escape');
  await reload();
  await page.click('.sidebar [data-route="inbox"]');
  check('The conversation survives a reload', norm(await text('.thread')).includes('Hello Diane!'));

  check('No console or page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
} catch (err) {
  failed++;
  failures.push('Test run crashed: ' + err.message);
  console.log('  ✗ Test run crashed: ' + err.message);
  if (errors.length) console.log('    page errors: ' + errors.slice(0, 5).join(' | '));
} finally {
  await browser.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log(failures.map((f) => '  - ' + f).join('\n')); process.exit(1); }
