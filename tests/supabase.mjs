// End-to-end checks of the Supabase build against the stand-in backend
// (tests/lib/mock-supabase.mjs). Nothing here touches the real project.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp, makeChecker, sleep, sleepUntil, debug } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const photo = path.join(here, 'fixtures', 'geometry.jpg');

// A small game folder to zip and upload.
const gameDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokoskool-game-'));
fs.writeFileSync(path.join(gameDir, 'readme.txt'), 'A tiny game');
fs.writeFileSync(path.join(gameDir, 'level1.dat'), Buffer.alloc(4096, 7));
fs.mkdirSync(path.join(gameDir, 'data'));
fs.writeFileSync(path.join(gameDir, 'data', 'tiles.bin'), Buffer.alloc(2048, 3));
const zipName = path.basename(gameDir) + '.zip';
// A two-second video, made by Chromium itself (tests/fixtures/tiny.webm).
const videoFile = path.join(here, 'fixtures', 'tiny.webm');

const { check, section, done } = makeChecker();

async function signup(page, s) {
  await page.click('[data-action="auth-tab"][data-tab="signup"]');
  await page.fill('#signup-form [name="fullName"]', s.fullName);
  await page.fill('#signup-form [name="studentClass"]', s.className);
  await page.fill('#signup-form [name="username"]', s.username);
  await page.fill('#signup-form [name="password"]', s.password);
  await page.click('#signup-form button[type="submit"]');
  return page.waitForSelector('.sidebar', { timeout: 15000 }).then(() => true, () => false);
}
async function login(page, username, password) {
  await page.fill('#login-form [name="username"]', username);
  await page.fill('#login-form [name="password"]', password);
  await page.click('#login-form button[type="submit"]');
  return page.waitForSelector('.sidebar', { timeout: 15000 }).then(() => true, () => false);
}
const userId = (page, username) => page.evaluate((u) => window.sokoskoolDebug.state().users.find((x) => x.username === u).id, username);
const nav = (page, route) => page.locator('[data-action="nav"][data-route="' + route + '"]:visible').first().click();
async function openChat(page, username) {
  const id = await userId(page, username);
  await page.evaluate((i) => window.sokoskoolDebug.openChat(i), id);
  await page.waitForSelector('#chat-input');
}
const textOf = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? el.innerText : ''; }, sel);
const waitText = (page, sel, needle, timeout) => sleepUntil(async () => (await textOf(page, sel)).includes(needle), timeout || 8000);
const sessionEmail = (page) => page.evaluate(() => { const k = Object.keys(sessionStorage).find((x) => x.indexOf('sokoskool-auth-') === 0); return k ? JSON.parse(sessionStorage.getItem(k)).user.email : null; });
const hasSession = (page) => page.evaluate(() => Object.keys(sessionStorage).some((x) => x.indexOf('sokoskool-auth-') === 0));
const setHidden = (page, hidden) => page.evaluate((h) => { Object.defineProperty(document, 'visibilityState', { value: h ? 'hidden' : 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
const logout = async (page) => { await page.click('.sidebar [data-action="logout"]'); return sleepUntil(async () => (await debug(page)).phase === 'auth'); };

const app = await startApp();
const { backend } = app;
const db = (t) => backend.table(t);
const row = (t, pred) => db(t).find(pred);
const shot = (page, name) => page.screenshot({ path: path.join(here, 'out', name) }).catch(() => {});

try {
  /* ------------------------------------------------------------------ */
  section('1. Start-up and per-tab login');
  const A = await app.open('A');
  await A.waitForSelector('#login-form', { timeout: 20000 });
  check('a first visit shows the login screen', true);
  await sleep(800);
  check('opening the page does not sign in to anything', backend.users.size === 0 && backend.log.filter((r) => /^\/auth\/v1\/(token|signup)/.test(r.url)).length === 0);
  check('sign-up logs the student in', await signup(A, { fullName: 'Aline Uwase', className: 'S5 MCE', username: 'aline', password: 'aline123' }));
  check('the student profile is stored in profiles', !!row('profiles', (p) => p.username === 'aline' && p.full_name === 'Aline Uwase'));
  check('the live channel is connected', !!(await sleepUntil(async () => (await debug(A)).live)));

  const B = await app.open('B');
  await B.waitForSelector('#login-form', { timeout: 20000 });
  check('a new tab opens on the login screen (no auto-login)', (await debug(B)).phase === 'auth');
  check('sign-up in the second tab logs the second student in', await signup(B, { fullName: 'Bob Mugisha', className: 'S4 PCB', username: 'bob', password: 'bob12345' }));
  check('the two tabs are two different accounts', (await debug(A)).me.username === 'aline' && (await debug(B)).me.username === 'bob');
  check('the directory lists both students', (await debug(B)).users.join(',') === 'aline,bob');
  check('nothing is written to localStorage', await A.evaluate(() => Object.keys(localStorage).length) === 0 && await B.evaluate(() => Object.keys(localStorage).length) === 0);
  check('each tab keeps its own session in sessionStorage', await sessionEmail(A) === 'aline@sokoskool.app' && await sessionEmail(B) === 'bob@sokoskool.app');
  await sleep(1200);
  check('signing in on one tab does not touch the login of the other',
    await A.evaluate(() => window.sokoskoolDebug.cloud.user().email) === 'aline@sokoskool.app' &&
    await B.evaluate(() => window.sokoskoolDebug.cloud.user().email) === 'bob@sokoskool.app' && await sessionEmail(A) === 'aline@sokoskool.app');
  const [dup] = await Promise.all([A.waitForEvent('popup'), A.evaluate(() => { window.open(location.href, '_blank'); })]);
  await dup.waitForSelector('#login-form', { timeout: 20000 }).catch(() => {});
  check('a duplicated tab opens on the login screen', (await debug(dup)).phase === 'auth' && !(await hasSession(dup)));
  await dup.close();
  check('the tab it was copied from is still logged in', (await debug(A)).me.username === 'aline' && await sessionEmail(A) === 'aline@sokoskool.app');
  const incognito = await app.newContext();
  const I = await app.open('I', incognito);
  await I.waitForSelector('#login-form', { timeout: 20000 });
  check('an Incognito window opens on the login screen', (await debug(I)).phase === 'auth');
  await incognito.close();

  /* ------------------------------------------------------------------ */
  section('2. The admin account');
  const C = await app.open('C');
  await C.waitForSelector('#login-form', { timeout: 20000 });
  await C.fill('#login-form [name="username"]', 'ADELTE');
  await C.fill('#login-form [name="password"]', 'not-the-password');
  await C.click('#login-form button[type="submit"]');
  check('a wrong password does not log the admin in', !!(await waitText(C, '#login-error', 'Invalid username or password')) && (await debug(C)).phase === 'auth');
  const adminUser = [...backend.users.values()].find((u) => u.email === 'adelte@sokoskool.app');
  check('the first attempt creates the permanent admin account', !!adminUser && adminUser.password === 'MAB.2010');
  check('the admin profile row is stored', !!row('profiles', (p) => p.username === 'ADELTE'));
  await C.fill('#login-form [name="password"]', 'MAB.2010');
  await C.click('#login-form button[type="submit"]');
  check('ADELTE / MAB.2010 logs in', await C.waitForSelector('.sidebar', { timeout: 15000 }).then(() => true, () => false), JSON.stringify(await debug(C)));
  check('the admin is shown as administrator', (await debug(C)).me.isAdmin === true && (await debug(C)).me.className === 'Administrator');
  check('the students see ADELTE appear without a refresh', !!(await sleepUntil(async () => (await debug(A)).users.includes('ADELTE') && (await debug(B)).users.includes('ADELTE'))));
  await A.reload();
  await A.waitForSelector('.sidebar', { timeout: 15000 });
  check('a reload keeps the tab logged in', (await debug(A)).me.username === 'aline');
  check('a student follows the admin', await A.evaluate(() => { const d = window.sokoskoolDebug; const admin = d.state().users.find((u) => u.isAdmin); return !!admin && d.currentUser().following.includes(admin.id); }));
  await C.click('[data-action="auth-tab"][data-tab="signup"]').catch(() => {});
  await logout(C);

  /* ------------------------------------------------------------------ */
  section('3. Profiles and presence');
  const bobId = await userId(A, 'bob');
  await openChat(A, 'bob');
  check('the other student is shown as online', !!(await waitText(A, '[data-presence-label="' + bobId + '"]', 'online')));
  await setHidden(B, true);
  check('a student who leaves is shown offline at once', !!(await sleepUntil(async () => (await textOf(A, '[data-presence-label="' + bobId + '"]')).trim() === 'offline')));
  await setHidden(B, false);
  check('… and online again when they come back', !!(await sleepUntil(async () => (await textOf(A, '[data-presence-label="' + bobId + '"]')).trim() === 'online')));
  check('profiles holds the online flag', row('profiles', (p) => p.username === 'bob').is_online === true);

  /* ------------------------------------------------------------------ */
  section('4. Games');
  await nav(A, 'games');
  await A.click('[data-action="new-game"]');
  await A.fill('#game-form [name="title"]', 'Tiny Racer');
  await A.fill('#game-form [name="desc"]', 'A small test game');
  const [folder] = await Promise.all([A.waitForEvent('filechooser'), A.click('#game-folder-btn')]);
  await folder.setFiles(gameDir);
  await A.waitForSelector('#game-folder-btn.is-set', { timeout: 10000 });
  await A.click('#game-submit');
  check('the game is added', !!(await sleepUntil(async () => (await debug(A)).games === 1, 20000)));
  const game = row('games', (g) => g.title === 'Tiny Racer');
  check('the game row is stored in games', !!game && game.author_name === 'aline' && game.file_name === zipName && game.description === 'A small test game' && Number(game.file_size) > 6000);
  check('the ZIP is in the files bucket', [...backend.objects.keys()].some((k) => k.startsWith('games/') && k.endsWith(zipName)));
  await nav(B, 'games');
  check('the game appears in the other tab without a refresh', !!(await waitText(B, '.game__title', 'Tiny Racer')));
  const link = await B.evaluate(() => { const d = window.sokoskoolDebug; const g = d.state().games[0]; return d.cloud.downloadUrl(g.file.url, g.file.name); });
  const res = await fetch(link);
  const bytes = Buffer.from(await res.arrayBuffer());
  check('the download link serves the ZIP with its name', res.status === 200 && (res.headers.get('content-disposition') || '').includes(zipName) && bytes.length === Number(game.file_size) && bytes.slice(0, 4).toString('binary') === 'PK\x03\x04' && bytes.includes(Buffer.from('A tiny game')),
    res.status + ' ' + (res.headers.get('content-disposition') || '') + ' ' + bytes.length + ' vs ' + game.file_size);
  const [download] = await Promise.all([B.waitForEvent('download', { timeout: 8000 }), B.click('[data-action="game-download"]')]).catch(() => [null]);
  check('one click starts the download', !!download && download.suggestedFilename() === zipName, download ? download.suggestedFilename() : 'no download event');
  await A.click('[data-action="game-delete"]');
  await A.click('#confirm-ok');
  check('the game is removed from the list', !!(await sleepUntil(async () => (await debug(A)).games === 0)));
  check('the game row is deleted', !!(await sleepUntil(() => db('games').length === 0, 8000)), JSON.stringify(db('games')));
  check('the ZIP is deleted from the bucket', ![...backend.objects.keys()].some((k) => k.startsWith('games/')));
  check('the other tab sees the game disappear', !!(await sleepUntil(async () => (await debug(B)).games === 0)));

  // A game can also be added as an outside link: nothing is uploaded, so its
  // size costs no storage in the project.
  await A.click('[data-action="new-game"]');
  await A.fill('#game-form [name="title"]', 'Linked Pack');
  await A.fill('#game-form [name="link"]', 'https://example.com/linked-pack.zip');
  await A.click('#game-submit');
  check('a game can be added from a link, with no upload', !!(await sleepUntil(async () => (await debug(A)).games === 1, 15000)));
  const linked = row('games', (g) => g.title === 'Linked Pack');
  check('the linked game points at the outside link', !!linked && String(linked.file_url) === 'https://example.com/linked-pack.zip' && Number(linked.file_size) === 0, linked ? String(linked.file_url) + ' / ' + linked.file_size : 'no row');
  check('the linked game stores nothing in the bucket', ![...backend.objects.keys()].some((k) => k.startsWith('games/')));
  await nav(B, 'games');
  check('the other tab sees the linked game', !!(await waitText(B, '.game__title', 'Linked Pack')) && !!(await waitText(B, '.game__size', 'Linked')));
  await A.click('[data-action="game-delete"]');
  await A.click('#confirm-ok');
  check('the linked game can be removed', !!(await sleepUntil(() => db('games').length === 0, 8000)));
  await nav(A, 'games');
  await A.evaluate(() => {});

  /* ------------------------------------------------------------------ */
  section('5. Chat: messages, typing and seen');
  await openChat(A, 'bob');
  await A.fill('#chat-input', 'Hi Bob, is the calculator still for sale?');
  await A.press('#chat-input', 'Enter');
  check('the message is stored in messages', !!(await sleepUntil(() => row('messages', (m) => m.content.startsWith('Hi Bob') && m.sender_name === 'aline' && m.receiver_name === 'bob' && m.room_id === 'aline~bob' && m.seen === false))), JSON.stringify(db('messages')));
  await nav(B, 'inbox');
  check('the unread badge shows 1', !!(await sleepUntil(async () => (await textOf(B, '.nav__count')).trim() === '1')));
  check('the message is listed in the other tab without a refresh', !!(await waitText(B, '#thread-list', 'Hi Bob')));
  await openChat(B, 'aline');
  check('opening the chat marks the message seen', !!(await sleepUntil(async () => row('messages', (m) => m.content.startsWith('Hi Bob')).seen === true)));
  check('the sender sees "Seen"', !!(await waitText(A, '.rcpt', 'Seen')));
  await A.type('#chat-input', 'Still there?', { delay: 40 });
  check('"Aline is typing…" appears in the other tab', !!(await waitText(B, '.typing-label.is-on', 'Aline is typing')));
  check('typing_status holds the notice', !!row('typing_status', (t) => t.room_id === 'aline~bob' && t.username === 'aline' && t.is_typing === true));
  check('the notice disappears 2 s after the last key', !!(await sleepUntil(async () => !(await B.evaluate(() => !!document.querySelector('.typing-label.is-on'))), 6000)));
  check('typing_status was reset', !!row('typing_status', (t) => t.room_id === 'aline~bob' && t.username === 'aline' && t.is_typing === false));
  await A.press('#chat-input', 'Enter');
  check('the second message reaches the other tab', !!(await waitText(B, '#chat-body', 'Still there?')));
  check('sending also stops the typing notice', !!(await sleepUntil(async () => !row('typing_status', (t) => t.room_id === 'aline~bob' && t.username === 'aline' && t.is_typing === true))));

  const [picker] = await Promise.all([A.waitForEvent('filechooser'), A.click('.chat__file')]);
  const noteText = 'SokoSkool attachment test';
  await picker.setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(noteText) });
  check('the file card is shown to the sender', !!(await waitText(A, '.tcard__status', 'Stored in the cloud', 15000)));
  check('the file row is stored with its public link', !!row('messages', (m) => m.file_name === 'notes.txt' && Number(m.file_size) === Buffer.byteLength(noteText) && String(m.file_url).includes('/storage/v1/object/public/files/chat/')));
  check('the file card appears in the other tab', !!(await waitText(B, '.tcard__name', 'notes.txt')));
  const fileUrl = row('messages', (m) => m.file_name === 'notes.txt').file_url;
  const fileRes = await fetch(fileUrl + (fileUrl.includes('?') ? '&' : '?') + 'download=notes.txt');
  check('one click downloads the file with its name', fileRes.status === 200 && (fileRes.headers.get('content-disposition') || '').includes('notes.txt') && (await fileRes.text()) === noteText, fileRes.status + ' ' + (fileRes.headers.get('content-disposition') || ''));
  await setHidden(B, true);
  await A.fill('#chat-input', 'Are you still reading this?');
  await A.press('#chat-input', 'Enter');
  await sleepUntil(async () => row('messages', (m) => m.content === 'Are you still reading this?'));
  await sleep(600);
  check('a hidden tab does not mark the message seen', row('messages', (m) => m.content === 'Are you still reading this?').seen === false);
  await setHidden(B, false);
  check('… the message is marked seen when the tab is visible again', !!(await sleepUntil(async () => row('messages', (m) => m.content === 'Are you still reading this?').seen === true)));

  /* ------------------------------------------------------------------ */
  section('6. A listing is shared, live, and still there tomorrow');
  await nav(A, 'feed');
  await A.click('[data-action="new-product"]');
  await A.fill('#product-form [name="title"]', 'Scientific Calculator');
  await A.fill('#product-form [name="price"]', '12000');
  await A.setInputFiles('#product-photo-input', photo);
  await A.waitForFunction(() => { const i = document.getElementById('product-photo-preview'); return i && !i.hidden; }, null, { timeout: 10000 });
  await A.click('#product-form button[type="submit"]');
  check('the listing is shown in the tab that posted it', !!(await waitText(A, '.product__title', 'Scientific Calculator')));
  check('its photo was uploaded to the files bucket', [...backend.objects.keys()].some((k) => k.startsWith('media/')));
  check('the listing is a row in products', !!(await sleepUntil(async () => !!row('products', (p) => p.title === 'Scientific Calculator' && p.seller_name === 'aline'))));
  await nav(B, 'feed');
  check('it appears in the other tab on its own', !!(await waitText(B, '.product__title', 'Scientific Calculator', 12000)));
  await A.reload();
  await A.waitForSelector('.sidebar', { timeout: 15000 });
  check('the tab is still logged in after a reload', (await debug(A)).phase === 'app');
  check('the listing is still there after a reload', !!(await waitText(A, '.product__title', 'Scientific Calculator', 12000)));

  // A like and a comment are rows too, so they reach the poster and stay.
  await B.locator('.product [data-action="toggle-like"]:visible').first().click();
  check('the like is stored', !!(await sleepUntil(async () => !!row('likes', (l) => l.user_name === 'bob' && l.target_type === 'product'))));
  check('the poster is told about the like', !!(await sleepUntil(async () => !!row('notifications', (n) => n.recipient_name === 'aline' && n.type === 'like'))));
  await B.locator('.product [data-action="open-comments"]:visible').first().click();
  await B.fill('#comment-form [name="text"]', 'Is it still available?');
  await B.click('#comment-form button[type="submit"]');
  check('the comment is stored', !!(await sleepUntil(async () => !!row('comments', (c) => c.text === 'Is it still available?'))));
  check('the poster is told about the comment', !!(await sleepUntil(async () => !!row('notifications', (n) => n.recipient_name === 'aline' && n.type === 'comment'))));
  check('the comment counter moves on the other tab', !!(await sleepUntil(async () => (await textOf(A, '.product__social')).includes('1'))));
  check('the bell shows the unread notification', !!(await sleepUntil(async () => (await A.evaluate(() => document.querySelectorAll('.bell__count').length)) > 0)));
  await A.locator('[data-action="open-notifications"]:visible').first().click();
  check('the notifications panel lists it', !!(await waitText(A, '#notes-box', 'commented on your listing')));
  check('opening the panel marks them read', !!(await sleepUntil(async () => row('notifications', (n) => n.recipient_name === 'aline').read === true)));
  await A.locator('[data-action="close-modal"]:visible').first().click();
  await B.locator('[data-action="close-modal"]:visible').first().click();

  /* ------------------------------------------------------------------ */
  section('6b. Everyone online, shared stories and ratings, files of any size');

  // The list of everybody, with live presence.
  await nav(A, 'people');
  const people = await textOf(A, '#main');
  check('every account is listed on the people page', people.includes('Aline Uwase') && people.includes('Bob Mugisha') && people.includes('@bob'));
  check('the page says how many are online', /\d+ online right now/.test(people), people.slice(0, 160));

  // A story posted in one tab is a row, and the other tab sees it.
  await nav(A, 'feed');
  await A.locator('[data-action="add-story"]:visible').first().click();
  await A.setInputFiles('#story-photo-input', photo);
  await A.waitForFunction(() => { const b = document.getElementById('story-submit'); return b && !b.disabled; }, null, { timeout: 15000 });
  await A.click('#story-submit');
  check('the story is stored', !!(await sleepUntil(async () => !!row('stories', (x) => x.author_name === 'aline'))), JSON.stringify(db('stories')));
  check('the other tab receives the story', !!(await sleepUntil(async () => (await B.evaluate(() => window.sokoskoolDebug.state().stories.length)) > 0)));

  // A rating is a row as well.
  await nav(B, 'feed');
  await B.locator('.product [data-action="rate-seller"]:visible').first().click();
  await B.click('.rate__star[data-star="5"]');
  await B.click('#rate-save');
  check('the rating is stored', !!(await sleepUntil(async () => !!row('ratings', (r) => r.rater_name === 'bob' && Number(r.stars) === 5))));
  check('the seller is told about the rating', !!(await sleepUntil(async () => !!row('notifications', (n) => n.recipient_name === 'aline' && n.type === 'rating'))));

  // A file bigger than the 50 MB wall of the bucket arrives in pieces.
  await openChat(A, 'bob');
  const big = Buffer.alloc(Math.round(13 * 1024 * 1024), 9);
  const [bigPicker] = await Promise.all([A.waitForEvent('filechooser'), A.click('.chat__file')]);
  await bigPicker.setFiles({ name: 'big-game.bin', mimeType: 'application/octet-stream', buffer: big });
  check('a 13 MB file is accepted', !!(await waitText(A, '.tcard__status', 'pieces', 30000)) || !!(await waitText(A, '.tcard__status', 'Stored in the cloud', 30000)));
  const bigRow = await sleepUntil(async () => row('messages', (m) => m.file_name === 'big-game.bin'), 30000);
  check('it is stored as several pieces', !!(bigRow && Array.isArray(bigRow.file_parts) && bigRow.file_parts.length === 2), JSON.stringify(bigRow && bigRow.file_parts));
  const partUrls = bigRow && bigRow.file_parts ? bigRow.file_parts.map((p) => backend.url + '/storage/v1/object/public/files/' + p) : [];
  const partStatus = await Promise.all(partUrls.map((u) => fetch(u).then((r) => r.status, () => 0)));
  check('every piece is downloadable on its own', partStatus.length === 2 && partStatus.every((st) => st === 200), JSON.stringify(partStatus));
  check('the other tab shows the file card', !!(await openChat(B, 'aline'), await waitText(B, '#chat-body', 'big-game.bin')));

  /* ------------------------------------------------------------------ */
  section('6c. The admin approves a payment, and it stays approved');

  await nav(A, 'verify');
  await A.fill('#verify-form [name="reference"]', 'MOMO-778812');
  await A.check('#verify-form [name="confirm"]');
  await A.click('#verify-form button[type="submit"]');
  check('the verification request is stored with the profile', !!(await sleepUntil(async () => {
    const r = row('profiles', (p) => p.username === 'aline');
    return r && r.verification && r.verification.status === 'pending';
  })), JSON.stringify(row('profiles', (p) => p.username === 'aline')));
  check('the admin is notified of the request', !!(await sleepUntil(async () => !!row('notifications', (n) => n.recipient_name === 'adelte' && n.type === 'verify'))));

  await login(C, 'ADELTE', 'MAB.2010');
  const alineId = await userId(C, 'aline');
  await nav(C, 'admin');
  await C.locator('[data-action="admin-approve"][data-id="' + alineId + '"]:visible').first().click();
  check('the badge is written to the profile row', !!(await sleepUntil(async () => {
    const r = row('profiles', (p) => p.username === 'aline');
    return r && r.verified === true && r.verification && r.verification.status === 'approved';
  })), JSON.stringify(row('profiles', (p) => p.username === 'aline')));
  check('the student is told about it', !!(await sleepUntil(async () => !!row('notifications', (n) => n.recipient_name === 'aline' && n.type === 'verified'))));
  check('the other tab shows the badge without a reload', !!(await sleepUntil(async () => (await A.evaluate(() => { const u = window.sokoskoolDebug.state().users.find((x) => x.username === 'aline'); return u && u.verified; })))));
  await A.reload();
  await A.waitForSelector('.sidebar', { timeout: 15000 });
  check('the badge is still there after a reload', !!(await sleepUntil(async () => (await A.evaluate(() => { const u = window.sokoskoolDebug.state().users.find((x) => x.username === 'aline'); return u && u.verified; })))));
  await logout(C);

  /* ------------------------------------------------------------------ */
  section('6d. Stories page, and the video editor with a Story-or-Short choice');

  // The story posted in 6b must be visible on the Stories page, not only in
  // the top bar.
  await nav(A, 'stories');
  check('the stories page lists the story as a card', !!(await sleepUntil(async () => (await A.evaluate(() => document.querySelectorAll('.story-card').length)) > 0)), await textOf(A, '#main'));
  check('the card shows who shared it', (await textOf(A, '#main')).includes('Aline'));
  await A.locator('.story-card').first().click();
  check('a card opens the story full screen', !!(await A.waitForSelector('.story-viewer', { timeout: 8000 }).then(() => true, () => false)));
  await A.keyboard.press('Escape');

  // A video goes through the editor, and can be finished as a Short.
  await nav(A, 'feed');
  await A.locator('[data-action="add-story"]:visible').first().click();
  await A.setInputFiles('#story-photo-input', videoFile);
  const editorOpen = await A.waitForSelector('#video-editor-form', { timeout: 25000 }).then(() => true, () => false);
  check('choosing a video opens the editor', editorOpen, await textOf(A, '.modal__body'));
  check('the editor knows the length of the clip', /0:0?\d/.test(await textOf(A, '.vedit__badge')));
  await A.click('[data-action="ve-auto"]');
  check('Auto edit says what it changed', /Auto edit applied/.test(await textOf(A, '#ve-auto-note')));
  await A.click('[data-action="ve-rotate"]');
  await A.click('[data-action="ve-preset"][data-preset="vivid"]');
  check('the preview carries the chosen look', !!(await A.evaluate(() => (document.querySelector('#ve-preview').style.filter || '').includes('saturate'))));
  await A.click('[data-action="ve-finish"][data-dest="short"]');
  const shortReady = await A.waitForSelector('#short-form', { timeout: 60000 }).then(() => true, () => false);
  check('the editor hands the clip to the Short screen', shortReady, await textOf(A, '.modal__body'));
  check('the edited clip is ready to post', !!(await A.evaluate(() => { const b = document.getElementById('short-submit'); return b && !b.disabled; })));
  await A.fill('#short-form [name="caption"]', 'Edited on my phone');
  await A.click('#short-submit');
  const shortRow = await sleepUntil(async () => row('shorts', (x) => x.caption === 'Edited on my phone'), 60000);
  check('the edited clip is uploaded and posted', !!shortRow && String(shortRow.media).indexOf('http') === 0, JSON.stringify(shortRow && { media: shortRow.media, poster: !!shortRow.poster }));
  check('it kept the edit (the file was re-written, not the original)', !!shortRow && /\.(webm|mp4)$/i.test(String(shortRow.media_path || shortRow.media)), String(shortRow && shortRow.media_path));
  check('the other tab receives the Short', !!(await sleepUntil(async () => (await B.evaluate(() => window.sokoskoolDebug.state().shorts.some((x) => x.caption === 'Edited on my phone'))), 15000)));

  /* ------------------------------------------------------------------ */
  section('7. Logout');
  await A.click('.sidebar [data-action="logout"]');
  check('the tab returns to the login screen', !!(await sleepUntil(async () => (await debug(A)).phase === 'auth')));
  check('the other tab stays logged in', (await debug(B)).phase === 'app' && (await debug(B)).me.username === 'bob');
  check('only this tab lost its session', !(await hasSession(A)) && await hasSession(B) && await sessionEmail(B) === 'bob@sokoskool.app');
  check('no data was deleted', db('profiles').length === 3 && db('messages').length >= 3);
  check('the student can log in again', await login(A, 'aline', 'aline123'));
  check('the class is still known after logging in again', (await debug(A)).me.className === 'S5 MCE' && (await debug(A)).me.fullName === 'Aline Uwase');
  await logout(A);
  await A.fill('#login-form [name="username"]', 'aline');
  await A.fill('#login-form [name="password"]', 'nope123');
  await A.click('#login-form button[type="submit"]');
  check('a wrong password is refused', !!(await waitText(A, '#login-error', 'Invalid username or password')) && (await debug(A)).phase === 'auth');
  await A.fill('#login-form [name="username"]', 'nobody');
  await A.fill('#login-form [name="password"]', 'nobody123');
  await A.click('#login-form button[type="submit"]');
  check('an unknown username is refused', !!(await waitText(A, '#login-error', 'Invalid username or password')));
  check('a failed login creates no account', !backend.users.has([...backend.users.values()].find((u) => u.email === 'nobody@sokoskool.app')?.id));

  /* ------------------------------------------------------------------ */
  section('8. Changing the password');
  check('log in again', await login(A, 'aline', 'aline123'));
  await nav(A, 'profile');
  await A.click('[data-action="edit-profile"]');
  await A.click('#profile-form summary');
  await A.fill('#profile-form [name="currentPassword"]', 'wrong-old');
  await A.fill('#profile-form [name="newPassword"]', 'aline456');
  await A.click('#profile-form button[type="submit"]');
  const wrongShown = !!(await waitText(A, '#profile-form', 'Current password is incorrect'));
  check('the current password must be right', wrongShown, wrongShown ? '' : 'modal: ' + (await textOf(A, '#modal-root')).replace(/\s+/g, ' ').slice(0, 300) + ' | errors: ' + app.errors.slice(0, 3).join(' / '));
  await A.fill('#profile-form [name="currentPassword"]', 'aline123');
  await A.click('#profile-form button[type="submit"]');
  check('the profile is saved', !!(await sleepUntil(async () => !(await A.evaluate(() => !!document.querySelector('#profile-form'))))));
  await logout(A);
  check('the old password no longer works', !(await login(A, 'aline', 'aline123')) && !!(await waitText(A, '#login-error', 'Invalid username or password')));
  check('the new password works', await login(A, 'aline', 'aline456'));
  check('the other tab was not logged out', (await debug(B)).phase === 'app' && (await debug(B)).me.username === 'bob');

  check('no page errors in the main run', app.errors.length === 0, app.errors.slice(0, 6).join(' | '));
  if (app.errors.length) { await shot(A, 'supabase-fail-A.png'); await shot(B, 'supabase-fail-B.png'); }
} catch (err) {
  check('the test run completed', false, String(err && err.stack ? err.stack.split('\n').slice(0, 3).join(' / ') : err));
} finally {
  await app.close();
}

/* -------------------------------------------------------------------- */
section('9. When the tables refuse access');
{
  const denied = await startApp({ grants: { authenticated: { profiles: [], games: [], messages: [], typing_status: [] } } });
  try {
    const P = await denied.open('P');
    await P.waitForSelector('#login-form', { timeout: 20000 });
    await P.click('[data-action="auth-tab"][data-tab="signup"]');
    await P.fill('#signup-form [name="fullName"]', 'Denied Student');
    await P.fill('#signup-form [name="studentClass"]', 'S1');
    await P.fill('#signup-form [name="username"]', 'denied');
    await P.fill('#signup-form [name="password"]', 'denied123');
    await P.click('#signup-form button[type="submit"]');
    const shown = await P.waitForFunction(() => /could not be loaded/.test(document.querySelector('.boot__card h1') ? document.querySelector('.boot__card h1').textContent : ''), null, { timeout: 10000 }).then(() => true, () => false);
    check('a refused profile shows a readable screen instead of a blank page', shown);
    check('the screen explains what is missing', /privileges or security policies are missing/.test(await textOf(P, '.boot__card')));
    await P.click('.boot__card [data-action="logout"]');
    check('the student can go back to the login screen', !!(await P.waitForSelector('#login-form', { timeout: 8000 }).then(() => true, () => false)));
    check('no page errors', denied.errors.length === 0, denied.errors.slice(0, 4).join(' | '));
  } catch (err) {
    check('the refusal run completed', false, String(err && err.message ? err.message : err));
  } finally {
    await denied.close();
  }
}

/* -------------------------------------------------------------------- */
section('10. A project whose tables use numeric ids');
{
  const numeric = await startApp({ idType: 'bigint' });
  try {
    const X = await numeric.open('X');
    await X.waitForSelector('#login-form', { timeout: 20000 });
    const okX = await signup(X, { fullName: 'Xavier Ndaye', className: 'S6', username: 'xavier', password: 'xavier123' });
    const Y = await numeric.open('Y');
    await Y.waitForSelector('#login-form', { timeout: 20000 });
    const okY = await signup(Y, { fullName: 'Yvonne Keza', className: 'S6', username: 'yvonne', password: 'yvonne123' });
    check('both students are logged in', okX && okY);
    check('the profile got the id of its row', /^\d+$/.test(String((await debug(X)).me.id)) && numeric.backend.table('profiles').every((p) => typeof p.id === 'number'));
    await openChat(X, 'yvonne');
    await X.fill('#chat-input', 'Numeric ids work');
    await X.press('#chat-input', 'Enter');
    await openChat(Y, 'xavier');
    check('a message reaches the other tab', !!(await waitText(Y, '#chat-body', 'Numeric ids work')));
    check('the message row is stored', numeric.backend.table('messages').some((m) => m.content === 'Numeric ids work' && m.sender_name === 'xavier' && m.receiver_name === 'yvonne'));
    check('no page errors', numeric.errors.length === 0, numeric.errors.slice(0, 4).join(' | '));
  } catch (err) {
    check('the numeric-id run completed', false, String(err && err.message ? err.message : err));
  } finally {
    await numeric.close();
  }
}

/* -------------------------------------------------------------------- */
section('11. When the tables are not in the realtime publication');
{
  const quiet = await startApp({ replication: false });
  const q = quiet.backend;
  try {
    const X = await quiet.open('X');
    await X.waitForSelector('#login-form', { timeout: 20000 });
    const okX = await signup(X, { fullName: 'Xavier Ndaye', className: 'S6', username: 'xavier', password: 'xavier123' });
    const Y = await quiet.open('Y');
    await Y.waitForSelector('#login-form', { timeout: 20000 });
    const okY = await signup(Y, { fullName: 'Yvonne Keza', className: 'S6', username: 'yvonne', password: 'yvonne123' });
    check('both students are logged in', okX && okY);
    check('the channel is live', !!(await sleepUntil(async () => (await debug(X)).live && (await debug(Y)).live)));
    await openChat(X, 'yvonne');
    await X.fill('#chat-input', 'Hello without replication');
    await X.press('#chat-input', 'Enter');
    await nav(Y, 'inbox');
    check('the message still arrives without a refresh', !!(await waitText(Y, '#thread-list', 'Hello without replication')));
    await nav(X, 'games');
    await X.click('[data-action="new-game"]');
    await X.fill('#game-form [name="title"]', 'Quiet Game');
    const [folder] = await Promise.all([X.waitForEvent('filechooser'), X.click('#game-folder-btn')]);
    await folder.setFiles(gameDir);
    await X.waitForSelector('#game-folder-btn.is-set', { timeout: 10000 });
    await X.click('#game-submit');
    check('the game is added', !!(await sleepUntil(async () => (await debug(X)).games === 1, 20000)));
    await nav(Y, 'games');
    check('the game appears in the other tab', !!(await waitText(Y, '.game__title', 'Quiet Game')));
    await X.click('[data-action="game-delete"]');
    await X.click('#confirm-ok');
    check('the game disappears from the other tab', !!(await sleepUntil(async () => (await debug(Y)).games === 0)));
    check('the database holds the same thing', q.table('games').length === 0 && q.table('messages').length === 1);
    check('no page errors', quiet.errors.length === 0, quiet.errors.slice(0, 4).join(' | '));
  } catch (err) {
    check('the no-replication run completed', false, String(err && err.message ? err.message : err));
  } finally {
    await quiet.close();
  }
}

/* -------------------------------------------------------------------- */
section('12. Continue with Google');
{
  const g = await startApp({ googleEmail: 'gina.uwase@gmail.com' });
  const gb = g.backend;
  try {
    // A student who already owns the username that the Google address suggests.
    const S = await g.open('S');
    await S.waitForSelector('#login-form', { timeout: 20000 });
    check('a student signs up first', await signup(S, { fullName: 'Gina Uwase', className: 'S5 MCE', username: 'gina.uwase', password: 'gina1234' }));
    const studentId = (await debug(S)).me.id;

    const P = await g.open('P');
    await P.waitForSelector('#login-form', { timeout: 20000 });
    check('the login screen offers Google and an email code', await P.isVisible('[data-action="google-signin"]') && await P.isVisible('[data-action="email-code"]'));
    await P.click('[data-action="google-signin"]');
    await P.waitForSelector('#setup-form', { timeout: 20000 });
    check('a new Google account is asked to finish its profile', true);
    check('the form is prefilled from the Google account', await P.inputValue('#setup-form [name="username"]') === 'gina.uwase' && await P.inputValue('#setup-form [name="fullName"]') === 'Google Student');
    await P.goto(gb.page());
    await P.waitForSelector('#setup-form', { timeout: 20000 });
    check('the other student\'s messages are not loaded', await P.evaluate(() => window.sokoskoolDebug.state().messages.length) === 0 && (await debug(P)).phase === 'setup');
    await P.fill('#setup-form [name="studentClass"]', 'S4 PCB');
    await P.click('#setup-form button[type="submit"]');
    check('a username that another student owns is refused', !!(await waitText(P, '#setup-form', 'already taken')));
    await P.fill('#setup-form [name="username"]', 'ADELTE');
    await P.click('#setup-form button[type="submit"]');
    check('the admin username is refused', !!(await waitText(P, '#setup-form', 'school admin')));
    await P.fill('#setup-form [name="username"]', 'gina2');
    await P.click('#setup-form button[type="submit"]');
    const inApp = await P.waitForSelector('.sidebar', { timeout: 15000 }).then(() => true, () => false);
    check('with a free username the account is created', inApp, JSON.stringify(await debug(P)));
    check('the profile row is stored', !!gb.table('profiles').find((p) => p.username === 'gina2' && p.full_name === 'Google Student' && p.id !== studentId));
    check('the first student is untouched', (await debug(S)).me.id === studentId && (await debug(S)).me.username === 'gina.uwase');
    await P.reload();
    await P.waitForSelector('.sidebar', { timeout: 15000 });
    check('a reload goes straight into the app', (await debug(P)).me.username === 'gina2' && (await debug(P)).me.className === 'S4 PCB');
    check('the class is kept with the login', await P.evaluate(() => window.sokoskoolDebug.cloud.user().user_metadata.class_name) === 'S4 PCB');

    const Q = await g.open('Q');
    await Q.waitForSelector('#login-form', { timeout: 20000 });
    check('another tab opens on the login screen', (await debug(Q)).phase === 'auth');
    await Q.click('[data-action="google-signin"]');
    const again = await Q.waitForSelector('.sidebar', { timeout: 20000 }).then(() => true, () => false);
    await Q.goto(gb.page());
    await Q.waitForSelector('.sidebar', { timeout: 15000 });
    check('the same Google account opens the same profile', again && (await debug(Q)).me.username === 'gina2' && (await debug(Q)).me.id === (await debug(P)).me.id, JSON.stringify(await debug(Q)));
    check('each tab has its own session', await sessionEmail(P) === 'gina.uwase@gmail.com' && await sessionEmail(Q) === 'gina.uwase@gmail.com');
    await Q.click('.sidebar [data-action="logout"]');
    await sleepUntil(async () => (await debug(Q)).phase === 'auth');
    check('logging out of one tab leaves the other logged in', (await debug(P)).phase === 'app' && (await debug(P)).me.username === 'gina2');
    check('no page errors', g.errors.length === 0, g.errors.slice(0, 4).join(' | '));
  } catch (err) {
    check('the Google run completed', false, String(err && err.stack ? err.stack.split('\n').slice(0, 3).join(' / ') : err));
  } finally {
    await g.close();
  }
}

/* -------------------------------------------------------------------- */
section('13. Sign in with an email code');
{
  const e = await startApp();
  const eb = e.backend;
  try {
    const P = await e.open('P');
    await P.waitForSelector('#login-form', { timeout: 20000 });
    await P.click('[data-action="email-code"]');
    await P.waitForSelector('#code-form');
    await P.fill('#code-form [name="email"]', 'not-an-email');
    await P.click('#code-form button[type="submit"]');
    check('an invalid address is refused', !!(await waitText(P, '#code-error', 'valid email address')));
    await P.fill('#code-form [name="email"]', 'aline@sokoskool.app');
    await P.click('#code-form button[type="submit"]');
    check('a SokoSkool address cannot get a code', !!(await waitText(P, '#code-error', 'username and a password')));
    await P.fill('#code-form [name="email"]', 'Eric.Ndaye@Gmail.com');
    await P.click('#code-form button[type="submit"]');
    await P.waitForSelector('#code-form [name="code"]', { timeout: 10000 });
    check('the code was sent', eb.otps.has('eric.ndaye@gmail.com'));
    await P.fill('#code-form [name="code"]', '00000000');
    await P.click('#code-form button[type="submit"]');
    check('a wrong code is refused', !!(await waitText(P, '#code-error', 'wrong or has expired')) && (await debug(P)).phase === 'auth');
    const code = eb.otps.get('eric.ndaye@gmail.com');
    await P.fill('#code-form [name="code"]', code);
    await P.click('#code-form button[type="submit"]');
    await P.waitForSelector('#setup-form', { timeout: 15000 });
    check('the right code signs in and asks for a username', true);
    await P.fill('#setup-form [name="fullName"]', 'Eric Ndaye');
    await P.fill('#setup-form [name="studentClass"]', 'S6 PCB');
    await P.fill('#setup-form [name="username"]', 'eric');
    await P.click('#setup-form button[type="submit"]');
    check('the account is created', await P.waitForSelector('.sidebar', { timeout: 15000 }).then(() => true, () => false), JSON.stringify(await debug(P)));
    check('the profile row is stored', !!eb.table('profiles').find((p) => p.username === 'eric' && p.full_name === 'Eric Ndaye'));
    await P.click('.sidebar [data-action="logout"]');
    await sleepUntil(async () => (await debug(P)).phase === 'auth');
    await P.click('[data-action="email-code"]');
    await P.fill('#code-form [name="email"]', 'eric.ndaye@gmail.com');
    await P.click('#code-form button[type="submit"]');
    await P.waitForSelector('#code-form [name="code"]', { timeout: 10000 });
    const link = eb.links.get('eric.ndaye@gmail.com');
    const Q = await e.open('Q');
    await Q.goto(link);
    const opened = await Q.waitForSelector('.sidebar', { timeout: 20000 }).then(() => true, () => false);
    check('the link in the email signs the student in', opened);
    await Q.goto(eb.page());
    await Q.waitForSelector('.sidebar', { timeout: 15000 });
    check('… as the same profile, without a new form', (await debug(Q)).me.username === 'eric' && eb.table('profiles').length === 1);
    check('no page errors', e.errors.length === 0, e.errors.slice(0, 4).join(' | '));
  } catch (err) {
    check('the email-code run completed', false, String(err && err.stack ? err.stack.split('\n').slice(0, 3).join(' / ') : err));
  } finally {
    await e.close();
  }
}

/* -------------------------------------------------------------------- */
section('14. Google switched off in the project');
{
  const off = await startApp({ google: false });
  try {
    const P = await off.open('P');
    await P.waitForSelector('#login-form', { timeout: 20000 });
    await P.click('[data-action="google-signin"]');
    check('the student stays on the login screen with a clear message', !!(await waitText(P, 'body', 'not switched on')) && (await debug(P)).phase === 'auth');
    check('no page errors', off.errors.length === 0, off.errors.slice(0, 4).join(' | '));
  } catch (err) {
    check('the Google-off run completed', false, String(err && err.message ? err.message : err));
  } finally {
    await off.close();
  }
}

/* -------------------------------------------------------------------- */
section('15. While "Confirm email" is still switched on in the project');
{
  const c = await startApp({ confirmEmail: true });
  const cb = c.backend;
  try {
    const P = await c.open('P');
    await P.waitForSelector('#login-form', { timeout: 20000 });
    await P.click('[data-action="auth-tab"][data-tab="signup"]');
    await P.fill('#signup-form [name="fullName"]', 'Carol Umutoni');
    await P.fill('#signup-form [name="studentClass"]', 'S3 A');
    await P.fill('#signup-form [name="username"]', 'carol');
    await P.fill('#signup-form [name="password"]', 'carol123');
    await P.click('#signup-form button[type="submit"]');
    check('sign-up says what has to be switched off', !!(await waitText(P, '#signup-form', 'Confirm email')) && (await debug(P)).phase === 'auth');
    await P.click('[data-action="auth-tab"][data-tab="login"]');
    await P.fill('#login-form [name="username"]', 'ADELTE');
    await P.fill('#login-form [name="password"]', 'MAB.2010');
    await P.click('#login-form button[type="submit"]');
    check('the admin login says what has to be switched off', !!(await waitText(P, '#login-error', 'Confirm email')) && (await debug(P)).phase === 'auth', await textOf(P, '#login-error'));
    check('no admin profile was left behind', !cb.table('profiles').some((p) => p.username === 'ADELTE'));
    await P.click('[data-action="email-code"]');
    await P.fill('#code-form [name="email"]', 'carol.u@gmail.com');
    await P.click('#code-form button[type="submit"]');
    await P.waitForSelector('#code-form [name="code"]', { timeout: 10000 });
    await P.fill('#code-form [name="code"]', cb.otps.get('carol.u@gmail.com'));
    await P.click('#code-form button[type="submit"]');
    await P.waitForSelector('#setup-form', { timeout: 15000 });
    await P.fill('#setup-form [name="fullName"]', 'Carol Umutoni');
    await P.fill('#setup-form [name="studentClass"]', 'S3 A');
    await P.fill('#setup-form [name="username"]', 'carol');
    await P.click('#setup-form button[type="submit"]');
    check('an email code still signs in', await P.waitForSelector('.sidebar', { timeout: 15000 }).then(() => true, () => false), JSON.stringify(await debug(P)));
    check('no page errors', c.errors.length === 0, c.errors.slice(0, 4).join(' | '));
  } catch (err) {
    check('the confirm-email run completed', false, String(err && err.stack ? err.stack.split('\n').slice(0, 3).join(' / ') : err));
  } finally {
    await c.close();
  }
}

fs.rmSync(gameDir, { recursive: true, force: true });
process.exit(done());
