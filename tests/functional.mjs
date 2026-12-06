// End-to-end functional tests for SokoSkool (single-file build at ../index.html).
// Run: node functional.mjs
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { buildSeed } from './fixtures/seed.mjs';

const root = path.resolve(import.meta.dirname, '..');
const fileUrl = 'file://' + path.join(root, 'index.html');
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

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors = [];
const dialogs = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('dialog', async (d) => { dialogs.push(d.message()); await d.dismiss(); });

const getState = () => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), KEY);
// The login belongs to the tab (sessionStorage), never to the saved data.
const tabUser = (pg = page) => pg.evaluate(() => { try { return JSON.parse(sessionStorage.getItem('sokoskool_tab_v1') || '{}').userId || null; } catch (err) { return null; } });
const text = (sel) => page.locator(sel).first().innerText();
const count = (sel) => page.locator(sel).count();
const gone = (sel) => page.waitForFunction((s) => !document.querySelector(s), sel, { timeout: 5000 });

async function signup(fullName, cls, username, password, avatarFile) {
  await page.click('[data-tab="signup"]');
  await page.fill('#signup-form [name="fullName"]', fullName);
  await page.fill('#signup-form [name="studentClass"]', cls);
  await page.fill('#signup-form [name="username"]', username);
  await page.fill('#signup-form [name="password"]', password);
  if (avatarFile) {
    await page.setInputFiles('#signup-avatar-input', avatarFile);
    await page.waitForFunction(() => document.querySelector('#signup-avatar-preview').src.startsWith('data:image/jpeg'));
  }
  await page.click('#signup-form button[type="submit"]');
  await page.waitForSelector('.sidebar');
}
async function login(username, password) {
  await page.fill('#login-form [name="username"]', username);
  await page.fill('#login-form [name="password"]', password);
  await page.click('#login-form button[type="submit"]');
}
async function logout() {
  await page.click('.sidebar [data-action="logout"]');
  await page.waitForSelector('#login-form');
}

/* ------------------------------------------------------------------ */
section('First load & authentication');
await page.goto(fileUrl);
await page.waitForSelector('#login-form');
check('Login form is shown on first load', await page.locator('#login-form').isVisible());

let s = await getState();
check('A new installation holds only the admin account', s.users.length === 1 && s.users[0].username === 'ADELTE' && s.users[0].isAdmin,
  JSON.stringify(s.users.map((u) => u.username)));
check('A new installation has no listings, stories, Shorts, ratings, games or messages',
  s.products.length === 0 && s.stories.length === 0 && s.shorts.length === 0 && s.ratings.length === 0 && s.games.length === 0 && s.messages.length === 0,
  JSON.stringify({ products: s.products.length, stories: s.stories.length, shorts: s.shorts.length, ratings: s.ratings.length, games: s.games.length, messages: s.messages.length }));
check('The saved state is the current version', s.version === 2);

// The checks below need a populated world: load the test fixture (never part of the app).
await page.evaluate(([k, seed]) => localStorage.setItem(k, JSON.stringify(seed)), [KEY, buildSeed()]);
await page.reload();
await page.waitForSelector('#login-form');
s = await getState();
check('The test fixture loads', s.users.length === 7 && s.products.length === 7 && s.stories.length === 3 && s.shorts.length === 0,
  `users=${s.users.length} products=${s.products.length} stories=${s.stories.length} shorts=${s.shorts.length}`);
check('Sign-up tab switches to the sign-up form', await (async () => { await page.click('[data-tab="signup"]'); return page.locator('#signup-form').isVisible(); })());

await page.click('[data-tab="login"]');
await login('ADELTE', 'wrong-password');
check('Wrong password shows an error', await page.locator('#login-error').isVisible());
check('Wrong password does not log in', (await tabUser()) === null);

await page.click('[data-tab="signup"]');
await page.click('#signup-form button[type="submit"]');
const errs = (await page.locator('#signup-form .field__error').allInnerTexts()).filter(Boolean);
check('Empty sign-up shows field errors', errs.length >= 3, JSON.stringify(errs));

await page.fill('#signup-form [name="fullName"]', 'Marie Claire');
await page.fill('#signup-form [name="studentClass"]', 'S5 MCE');
await page.fill('#signup-form [name="username"]', 'aline');
await page.fill('#signup-form [name="password"]', 'pass1234');
await page.click('#signup-form button[type="submit"]');
check('Duplicate username is rejected', (await text('#signup-form [data-error-for="username"]')).includes('taken'));

await page.fill('#signup-form [name="username"]', 'marie');
await page.setInputFiles('#signup-avatar-input', fixture('backpack.jpg'));
await page.waitForFunction(() => document.querySelector('#signup-avatar-preview').src.startsWith('data:image/jpeg'));
await page.click('#signup-form button[type="submit"]');
await page.waitForSelector('.sidebar');
check('Sign-up logs the student in', (await tabUser()) !== null);
check('Welcome toast mentions the automatic follow', (await text('.toast')).includes('You now follow ADELTE'), await text('.toast').catch(() => ''));

s = await getState();
const marie = s.users.find((u) => u.username === 'marie');
check('Account stores full name and class', !!marie && marie.fullName === 'Marie Claire' && marie.className === 'S5 MCE');
check('AUTO-FOLLOW: new student follows ADELTE', !!marie && marie.following.includes('u_admin'));
check('New student is not admin and not verified', !!marie && !marie.isAdmin && !marie.verified);
check('Profile picture stored as a data URL', !!marie && typeof marie.avatar === 'string' && marie.avatar.startsWith('data:image/jpeg'));
check('Password is not stored in plain text', !JSON.stringify(marie).includes('pass1234'));
check('Admin account exists with the right username', s.users.some((u) => u.username === 'ADELTE' && u.isAdmin));

/* ------------------------------------------------------------------ */
section('One tab, one student');
check('This tab keeps its own login', (await tabUser()) === marie.id);
check('The saved data never holds the login', !('currentUserId' in (await getState())));
check('The saved data never holds the connection switch', !('connect' in (await getState()).settings));
const tab2 = await context.newPage();
tab2.on('pageerror', (e) => errors.push('tab2 pageerror: ' + e.message));
await tab2.goto(fileUrl);
await tab2.waitForSelector('#login-form');
check('A new tab starts signed out', (await tab2.locator('#login-form').isVisible()) && (await tab2.locator('.sidebar').count()) === 0);
check('…and shows no trace of the student signed in next to it', (await tab2.locator('.sidebar__me').count()) === 0 && (await tab2.content()).indexOf('Marie Claire') === -1);
await tab2.fill('#login-form [name="username"]', 'ADELTE');
await tab2.fill('#login-form [name="password"]', 'MAB.2010');
await tab2.click('#login-form button[type="submit"]');
await tab2.waitForSelector('.sidebar');
check('The second tab can be a different student', (await tab2.locator('.sidebar__me .name').innerText()).includes('ADELTE'));
check('The first tab is still Marie', (await page.locator('.sidebar__me .name').innerText()).includes('Marie Claire'));
await page.reload();
await page.waitForSelector('.sidebar');
check('Reloading one tab leaves the other student alone', (await page.locator('.sidebar__me .name').innerText()).includes('Marie Claire') && (await tab2.locator('.sidebar__me .name').innerText()).includes('ADELTE'));
await tab2.click('.sidebar [data-action="logout"]');
await tab2.waitForSelector('#login-form');
check('Logging out of one tab does not log out the other', (await page.locator('.sidebar__me .name').innerText()).includes('Marie Claire'));
await tab2.close();
check('No page errors in the second tab', !errors.some((e) => e.startsWith('tab2')));

/* ------------------------------------------------------------------ */
section('Profile & follower counts');
await page.click('.sidebar [data-route="profile"]');
check('Profile shows full name', (await text('.profile__name')).includes('Marie Claire'));
check('Profile shows class', (await text('.profile__sub')).includes('S5 MCE'));
check('Profile shows the uploaded picture', await page.locator('.profile__avatar img').evaluate((el) => el.src.startsWith('data:image/jpeg')));
const stat = (i) => page.locator('.profile__stats .stat b').nth(i).innerText();
check('Followers count is 0', (await stat(1)) === '0');
check('Following count is 1 (the admin)', (await stat(2)) === '1');
await page.click('.profile__stats [data-action="open-following"]');
await page.waitForSelector('#follow-list-wrap');
check('Following list contains ADELTE', (await text('#follow-list-wrap')).includes('ADELTE'));
await page.keyboard.press('Escape');
check('Escape closes a modal', (await count('#modal-root .modal')) === 0);

/* ------------------------------------------------------------------ */
section('Stories');
await page.click('.sidebar [data-route="feed"]');
check('Stories bar is at the top of the feed', await page.locator('.main > .stories').isVisible());
const storiesBefore = (await getState()).stories.length;
await page.click('.story-add');
await page.waitForSelector('#story-form');
await page.setInputFiles('#story-photo-input', fixture('story_study.jpg'));
await page.waitForFunction(() => !document.querySelector('#story-submit').disabled);
await page.click('#story-submit');
await gone('#story-form');
s = await getState();
check('Photo story uploaded', s.stories.length === storiesBefore + 1 && s.stories.some((x) => x.userId === marie.id));
check('Own story ring appears in the bar', await page.locator('.story-item--me .ring:not(.ring--add)').count() === 1);

await page.click('.story-item__btn[data-id="u_aline"]');
await page.waitForSelector('.story-viewer');
check('Story viewer shows the poster name', (await text('.story-user__name')).includes('Aline Uwase'));
check('Story viewer shows the poster class', (await text('.story-user__sub')).includes('S5 MCE'));
check('Story image is displayed full screen', await page.locator('.story-img').evaluate((el) => el.naturalWidth > 0 && el.getBoundingClientRect().height > 400));
await page.keyboard.press('Escape');
check('Escape closes the story viewer', (await count('.story-viewer')) === 0);
check('Viewed story is marked as seen', (await getState()).stories.find((x) => x.id === 's_campus').viewedBy.includes(marie.id));

await page.click('.story-item__btn[data-id="u_eric"]');
await page.waitForSelector('.story-viewer');
await page.waitForFunction(() => (document.querySelector('.story-user__name') || {}).textContent?.includes('Grace'), null, { timeout: 9000 }).catch(() => {});
check('Story auto-advances to the next student after 5s', (await text('.story-user__name')).includes('Grace Ingabire'));
await page.keyboard.press('Escape');

await page.click('.story-item--me .story-item__btn');
await page.waitForSelector('.story-viewer');
check('Own story shows a delete button', await page.locator('[data-action="story-delete"]').isVisible());
await page.click('[data-action="story-delete"]');
check('Own story deleted', !(await getState()).stories.some((x) => x.userId === marie.id));
await page.keyboard.press('Escape');

/* ------------------------------------------------------------------ */
section('Marketplace: post a product & discounts');
await page.click('.sell-btn');
await page.waitForSelector('#product-form');
await page.fill('#product-form [name="title"]', 'Graph Paper Pack');
await page.fill('#product-form [name="price"]', '2000');
await page.fill('#product-form [name="discount"]', '10');
await page.click('#product-form button[type="submit"]');
check('Posting without a photo shows an error', (await text('#product-photo-error')).length > 0);
await page.setInputFiles('#product-photo-input', fixture('geometry.jpg'));
await page.waitForFunction(() => !document.querySelector('#product-photo-preview').hidden);
check('Live preview shows the discounted price', (await text('#price-preview')).includes('1,800 FRW'));
await page.click('#product-form button[type="submit"]');
await gone('#product-form');

const myCard = () => page.locator('.product').first();
check('New listing appears in the feed', (await myCard().locator('.product__title').innerText()) === 'Graph Paper Pack');
check('Discounted price is shown', (await myCard().locator('.price-now').innerText()) === '1,800 FRW');
check('Original price is shown crossed out', (await myCard().locator('.price-was').innerText()) === '2,000 FRW' &&
  await myCard().locator('.price-was').evaluate((el) => getComputedStyle(el).textDecorationLine.includes('line-through')));
check('Discount badge is shown', (await myCard().locator('.product__badge').innerText()) === '-10%');
check('Product photo is displayed', await myCard().locator('.product__media img').evaluate((el) => el.naturalWidth > 0));

await myCard().locator('[data-action="edit-discount"]').click();
await page.waitForSelector('#discount-form');
await page.fill('#discount-number', '25');
check('Discount preview recalculates live', (await text('#discount-preview')).includes('1,500 FRW'));
await page.click('#discount-form button[type="submit"]');
await gone('#discount-form');
check('Discount update recalculates the price', (await myCard().locator('.price-now').innerText()) === '1,500 FRW');
check('Original price remains visible', (await myCard().locator('.price-was').innerText()) === '2,000 FRW');

await myCard().locator('[data-action="edit-discount"]').click();
await page.waitForSelector('#discount-form');
await page.fill('#discount-number', '0');
await page.click('#discount-form button[type="submit"]');
await gone('#discount-form');
check('0% discount hides the crossed-out price', (await myCard().locator('.price-was').count()) === 0 && (await myCard().locator('.price-now').innerText()) === '2,000 FRW');

await myCard().locator('[data-action="product-menu"]').click();
await page.waitForSelector('.sheet-list');
await page.click('.sheet-item[data-action="edit-product"]');
await page.waitForSelector('#product-form');
await page.fill('#product-form [name="price"]', '2500');
await page.fill('#product-form [name="discount"]', '20');
await page.click('#product-form button[type="submit"]');
await gone('#product-form');
check('Editing the listing updates price and discount', (await myCard().locator('.price-now').innerText()) === '2,000 FRW' && (await myCard().locator('.product__badge').innerText()) === '-20%');

/* ------------------------------------------------------------------ */
section('Privacy rule on product cards');
const alineCard = page.locator('.product', { hasText: 'Scientific Calculator' });
const sellerText = norm(await alineCard.locator('.seller-meta').innerText());
check('Card shows only the seller full name and class', sellerText === 'Aline Uwase S5 MCE', sellerText);
const cardText = await alineCard.innerText();
check('Card does not show the seller username', !cardText.includes('@aline') && !cardText.includes('aline'));
check('Card has no phone numbers or emails', !/@/.test(cardText) && !/\+?\d[\d\s-]{6,}/.test(cardText), cardText.replace(/\n/g, ' | '));
check('Own card shows name and class only', norm(await myCard().locator('.seller-meta').innerText()) === 'Marie Claire S5 MCE');

/* ------------------------------------------------------------------ */
section('Follow / unfollow from product cards');
await alineCard.locator('[data-action="toggle-follow"]').click();
check('Follow button changes to Following', (await alineCard.locator('[data-action="toggle-follow"]').innerText()) === 'Following');
check('Follow is persisted', (await getState()).users.find((u) => u.id === marie.id).following.includes('u_aline'));
await alineCard.locator('.seller-name').click();
await page.waitForSelector('.profile');
check('Seller profile shows one more follower', (await page.locator('.profile__stats .stat b').nth(1).innerText()) === '4', await page.locator('.profile__stats .stat b').nth(1).innerText());
check('Seller profile shows a Follow/Following button', (await page.locator('.profile__actions [data-action="toggle-follow"]').innerText()) === 'Following');
await page.click('.profile__actions [data-action="toggle-follow"]');
check('Unfollow from profile works', (await page.locator('.profile__stats .stat b').nth(1).innerText()) === '3', await page.locator('.profile__stats .stat b').nth(1).innerText());
await page.click('.sidebar [data-route="feed"]');
check('Unfollow reflected on the product card', (await alineCard.locator('[data-action="toggle-follow"]').innerText()) === 'Follow');

/* ------------------------------------------------------------------ */
section('Seller ratings');
const ratingBefore = norm(await alineCard.locator('.product__rating').innerText());
await alineCard.locator('[data-action="rate-seller"]').click();
await page.waitForSelector('#rate-stars');
await page.click('.rate__star[data-star="5"]');
await page.click('#rate-save');
await gone('#rate-stars');
s = await getState();
const alineRatings = s.ratings.filter((r) => r.sellerId === 'u_aline');
check('Rating is saved', alineRatings.length === 4 && alineRatings.some((r) => r.raterId === marie.id && r.stars === 5));
check('Average and review count update on the card', norm(await alineCard.locator('.product__rating').innerText()).includes('4.8 (4 reviews)'),
  norm(await alineCard.locator('.product__rating').innerText()) + ' (before: ' + ratingBefore + ')');
await alineCard.locator('[data-action="rate-seller"]').click();
await page.waitForSelector('#rate-stars');
await page.click('.rate__star[data-star="3"]');
await page.click('#rate-save');
await gone('#rate-stars');
check('Changing a rating updates the average, not the count', norm(await alineCard.locator('.product__rating').innerText()).includes('4.3 (4 reviews)'),
  norm(await alineCard.locator('.product__rating').innerText()));
await alineCard.locator('[data-action="rate-seller"]').click();
await page.waitForSelector('#rate-stars');
await page.click('#rate-remove');
await gone('#rate-stars');
check('Removing a rating restores the average', norm(await alineCard.locator('.product__rating').innerText()).includes('4.7 (3 reviews)'),
  norm(await alineCard.locator('.product__rating').innerText()));

/* ------------------------------------------------------------------ */
section('Search, filters & sorting');
await page.fill('#search-input', 'calc');
check('Search filters the grid', (await count('#feed-grid .product')) === 1);
await page.fill('#search-input', 'S5 MCE');
check('Search matches seller class', (await count('#feed-grid .product')) >= 1);
await page.fill('#search-input', '');
await page.click('[data-chip="discount"]');
check('“On discount” chip filters', (await count('#feed-grid .product')) === 5, String(await count('#feed-grid .product')));
await page.click('[data-chip="verified"]');
check('“Verified sellers” chip filters', (await count('#feed-grid .product')) === 1);
await page.click('[data-chip="all"]');
await page.selectOption('#sort-select', 'price_asc');
check('Sort by price (low to high)', (await myCard().locator('.price-now').innerText()) === '2,000 FRW');
await page.selectOption('#sort-select', 'newest');

/* ------------------------------------------------------------------ */
section('1,000 FRW verification request (regular student)');
check('Regular user sees “Get Verified (1,000 FRW)”', norm(await page.locator('.topbar .pill--verify').innerText()) === 'Get Verified (1,000 FRW)');
check('Admin panel is not available to regular users', (await count('[data-route="admin"]')) === 0);
check('Sidebar offers verification to regular users', (await count('.sidebar [data-route="verify"]')) === 1);
await page.click('.rail__verify [data-action="open-verify"]');
await page.waitForSelector('#verify-form');
check('Verification modal shows the 1,000 FRW fee', (await text('.verify-amount')).includes('1,000 FRW'));
await page.click('#verify-form button[type="submit"]');
check('Reference is required', (await text('#verify-form [data-error-for="reference"]')).length > 0);
await page.fill('#verify-form [name="reference"]', 'MP2512.9999.M00001');
await page.click('#verify-form button[type="submit"]');
check('Payment confirmation checkbox is required', await page.locator('#verify-error').isVisible());
await page.check('#verify-form [name="confirm"]');
await page.click('#verify-form button[type="submit"]');
await gone('#verify-form');
s = await getState();
check('Request is stored as pending', s.users.find((u) => u.id === marie.id).verification.status === 'pending');
check('Button changes to Pending', (await count('.topbar .pill--pending')) === 1);

/* ------------------------------------------------------------------ */
section('Admin login & verification panel');
await logout();
await login('adelte', 'MAB.2010');
await page.waitForSelector('.sidebar');
check('Admin can log in (username is case-insensitive)', (await tabUser()) === 'u_admin');
check('Admin Panel nav is visible only to the admin', await page.locator('.sidebar [data-route="admin"]').isVisible());
check('Admin does not see the Get Verified button', (await count('.pill--verify')) === 0);
await page.click('.sidebar [data-route="admin"]');
await page.waitForSelector('.admin');
check('Admin panel lists all registered students', (await count('.student-row[data-id]')) === 7, String(await count('.student-row[data-id]')));
check('Admin account is not listed as a student', (await count('.student-row[data-id="u_admin"]')) === 0);
const row = (id) => page.locator('.student-row[data-id="' + id + '"]');
check('Student class is listed', (await row(marie.id).locator('.student-row__class').innerText()) === 'S5 MCE');
check('Payment status is listed (pending)', (await row(marie.id).locator('.status').innerText()) === 'Pending review');
check('Payment details are listed', (await row(marie.id).locator('.student-row__req').innerText()).includes('MP2512.9999.M00001'));
check('Unpaid student is listed as Not paid', (await row('u_aline').locator('.status').innerText()) === 'Not paid');
check('Verified student is listed as Paid · Verified', (await row('u_grace').locator('.status').innerText()) === 'Paid · Verified');

await row(marie.id).locator('[data-action="admin-approve"]').click();
check('Approve grants the verified badge', (await row(marie.id).locator('.status').innerText()) === 'Paid · Verified' && (await row(marie.id).locator('.vbadge').count()) === 1);
await row('u_eric').locator('[data-action="admin-grant"]').click();
check('Admin can grant the badge directly', (await row('u_eric').locator('.status').innerText()) === 'Paid · Verified');
await row('u_grace').locator('[data-action="admin-remove"]').click();
await page.waitForSelector('#confirm-ok');
await page.click('#confirm-ok');
check('Admin can remove the badge', (await row('u_grace').locator('.status').innerText()) === 'Badge removed' && (await row('u_grace').locator('.vbadge').count()) === 0);
await row('u_kevin').locator('[data-action="admin-reject"]').click();
await page.waitForSelector('#reject-reason');
await page.fill('#reject-reason', 'Reference not found');
await page.click('#reject-ok');
await gone('#reject-reason');
check('Admin can reject a payment request', (await row('u_kevin').locator('.status').innerText()) === 'Rejected');
check('Totals update', norm(await page.locator('.stat-card').nth(3).innerText()).includes('2,000 FRW'));

await page.fill('#admin-search', 'marie');
check('Admin search filters students', (await count('.student-row[data-id]')) === 1);
await page.fill('#admin-search', '');
await page.click('[data-action="set-admin-filter"][data-chip="pending"]');
check('Pending filter shows an empty state', (await count('.student-row[data-id]')) === 0 && (await count('#admin-rows .empty')) === 1);
await page.click('[data-action="set-admin-filter"][data-chip="all"]');

await page.click('[data-action="admin-instructions"]');
await page.waitForSelector('#instructions-form');
await page.fill('#instructions-form [name="instructions"]', 'Send 1,000 FRW via MoMo, then enter your reference.');
await page.click('#instructions-form button[type="submit"]');
await gone('#instructions-form');
check('Payment instructions can be edited', (await getState()).settings.paymentInstructions.startsWith('Send 1,000 FRW'));

/* ------------------------------------------------------------------ */
section('Badge shows across stories, profiles & listings');
await page.click('.sidebar [data-route="feed"]');
check('Badge appears on a verified seller listing', (await page.locator('.product', { hasText: 'Sports Sneakers' }).locator('.seller-name .vbadge').count()) === 1);
check('Badge is gone from the un-verified seller listing', (await page.locator('.product', { hasText: 'S4 PCB Textbooks' }).locator('.seller-name .vbadge').count()) === 0);
check('Badge appears in the stories bar', (await page.locator('.story-item__btn[data-id="u_eric"] .vbadge').count()) === 1);
await page.click('.story-item__btn[data-id="u_eric"]');
await page.waitForSelector('.story-viewer');
check('Badge appears in the story viewer', (await count('.story-user__name .vbadge')) === 1);
await page.keyboard.press('Escape');
await page.locator('.product', { hasText: 'Sports Sneakers' }).locator('.seller-name').click();
await page.waitForSelector('.profile');
check('Badge appears on the profile', (await count('.profile__name .vbadge')) === 1);

/* ------------------------------------------------------------------ */
section('Persistence & permanent admin account');
await page.reload();
await page.waitForSelector('.sidebar');
check('Session persists after reload', (await tabUser()) === 'u_admin');
s = await getState();
check('Verified status persists', s.users.find((u) => u.id === marie.id).verified === true);
check('Listings persist', s.products.some((p) => p.title === 'Graph Paper Pack'));
check('Ratings persist', s.ratings.filter((r) => r.sellerId === 'u_aline').length === 3);

await page.evaluate((k) => {
  const st = JSON.parse(localStorage.getItem(k));
  st.users = st.users.filter((u) => u.username !== 'ADELTE');
  st.users[0].isAdmin = true;
  st.users[0].passwordHash = 'h$deadbeef';
  localStorage.setItem(k, JSON.stringify(st));
}, KEY);
await page.reload();
await page.waitForSelector('.sidebar');
s = await getState();
const admin = s.users.find((u) => u.username === 'ADELTE');
check('Deleted admin account is recreated', !!admin && admin.isAdmin && admin.id === 'u_admin');
check('Tampered admin password is restored', !!admin && admin.passwordHash !== 'h$deadbeef');
check('No other account keeps admin rights', s.users.filter((u) => u.isAdmin).length === 1);
check('Admin session survives the restore', (await tabUser()) === 'u_admin');

await logout();
await login('ADELTE', 'MAB.2010');
await page.waitForSelector('.sidebar');
check('Restored admin can log in with MAB.2010', (await tabUser()) === 'u_admin');
await logout();
await page.click('[data-tab="signup"]');
await page.fill('#signup-form [name="fullName"]', 'Impostor');
await page.fill('#signup-form [name="studentClass"]', 'S1');
await page.fill('#signup-form [name="username"]', 'AdElTe');
await page.fill('#signup-form [name="password"]', 'x1234');
await page.click('#signup-form button[type="submit"]');
check('Nobody can register the admin username', (await text('#signup-form [data-error-for="username"]')).length > 0);

/* ------------------------------------------------------------------ */
section('Second student: auto-follow, profile picture, password');
await signup('Jean Paul', 'Senior 3', 'jean', 'secret1');
s = await getState();
const jean = s.users.find((u) => u.username === 'jean');
check('AUTO-FOLLOW applies to every new account', !!jean && jean.following.includes('u_admin'));
await page.click('.sidebar [data-route="profile"]');
await page.click('[data-action="change-photo"]');
await page.waitForSelector('#profile-form');
await page.setInputFiles('#profile-avatar-input', fixture('headphones.jpg'));
await page.waitForFunction(() => document.querySelector('#profile-avatar-preview').src.startsWith('data:image/jpeg'));
await page.fill('#profile-form [name="fullName"]', 'Jean Paul N.');
await page.click('#profile-form button[type="submit"]');
await gone('#profile-form');
s = await getState();
check('Profile picture can be changed later', s.users.find((u) => u.id === jean.id).avatar.startsWith('data:image/jpeg'));
check('Name can be edited', s.users.find((u) => u.id === jean.id).fullName === 'Jean Paul N.');

await page.click('[data-action="edit-profile"]');
await page.waitForSelector('#profile-form');
await page.click('#profile-form summary');
await page.fill('#profile-form [name="currentPassword"]', 'secret1');
await page.fill('#profile-form [name="newPassword"]', 'newpass');
await page.click('#profile-form button[type="submit"]');
await gone('#profile-form');
await logout();
await login('jean', 'secret1');
check('Old password no longer works', (await count('#login-error')) === 1 && (await tabUser()) === null);
await login('jean', 'newpass');
await page.waitForSelector('.sidebar');
check('New password works', (await tabUser()) === jean.id);

await page.click('.sidebar [data-route="following"]');
await page.waitForSelector('.feed-title');
check('Following tab shows only followed sellers', (await count('#feed-grid .product')) === 0 || !(await page.locator('#feed-grid').innerText()).includes('Scientific Calculator'));

/* ------------------------------------------------------------------ */
section('Admin data management');
await logout();
await login('ADELTE', 'MAB.2010');
await page.waitForSelector('.sidebar');
await page.click('.sidebar [data-route="admin"]');
await page.waitForSelector('.admin');
check('There is no demo-data control in the admin panel', (await count('[data-action="admin-clear-demo"]')) === 0);
check('The admin panel offers “Reset everything”', (await count('[data-action="admin-reset"]')) === 1);
await page.click('[data-action="admin-reset"]');
await page.waitForSelector('#confirm-ok');
check('The reset warns what it deletes and says the admin stays', norm(await text('.modal')).includes('The admin account stays'), norm(await text('.modal')));
await page.click('#confirm-ok');
await gone('#confirm-ok');
s = await getState();
check('Reset leaves an empty installation',
  s.users.length === 1 && s.products.length === 0 && s.stories.length === 0 && s.shorts.length === 0 && s.ratings.length === 0 && s.games.length === 0 && s.messages.length === 0,
  `users=${s.users.length} products=${s.products.length} stories=${s.stories.length} shorts=${s.shorts.length} ratings=${s.ratings.length}`);
check('Only the admin account remains', s.users[0].username === 'ADELTE' && s.users[0].isAdmin);
check('Admin is still logged in', (await tabUser()) === 'u_admin');
await page.click('.sidebar [data-route="feed"]');
await page.waitForSelector('#feed-grid');
check('The feed shows its empty state', norm(await text('#feed-grid')).includes('No items for sale yet'), norm(await text('#feed-grid')));
await page.click('.sidebar [data-route="admin"]');
await page.waitForSelector('.admin');
check('The admin panel lists no students after the reset', (await count('.student-row[data-id]')) === 0);

/* ------------------------------------------------------------------ */
section('Mobile layout (390×844)');
const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
const mp = await mobile.newPage();
mp.on('console', (m) => { if (m.type() === 'error') errors.push('[mobile] console.error: ' + m.text()); });
mp.on('pageerror', (e) => errors.push('[mobile] pageerror: ' + e.message));
await mp.goto(fileUrl);
await mp.waitForSelector('#login-form');
await mp.evaluate(([k, seed]) => localStorage.setItem(k, JSON.stringify(seed)), [KEY, buildSeed()]);
await mp.reload();
await mp.waitForSelector('#login-form');
await mp.tap('[data-tab="signup"]');
await mp.fill('#signup-form [name="fullName"]', 'Mobile User');
await mp.fill('#signup-form [name="studentClass"]', 'S2');
await mp.fill('#signup-form [name="username"]', 'mobile');
await mp.fill('#signup-form [name="password"]', 'mob1234');
await mp.tap('#signup-form button[type="submit"]');
await mp.waitForSelector('.topbar');
const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
check('No horizontal overflow on mobile', overflow <= 0, String(overflow));
check('Bottom navigation is visible on mobile', await mp.locator('.bottomnav').isVisible());
check('Desktop sidebar is hidden on mobile', !(await mp.locator('.sidebar').isVisible()));
const pillBox = await mp.locator('.topbar .pill--verify').boundingBox();
check('Get Verified button fits on a phone screen', pillBox && pillBox.x >= 0 && pillBox.x + pillBox.width <= 390, JSON.stringify(pillBox));
await mp.tap('.bottomnav__sell');
await mp.waitForSelector('#product-form');
await mp.waitForTimeout(450);   // let the slide-up animation finish
const modalBox = await mp.locator('.modal').boundingBox();
check('Sell modal fits the phone screen', modalBox && modalBox.x >= 0 && modalBox.x + modalBox.width <= 390 && modalBox.y + modalBox.height <= 844, JSON.stringify(modalBox));
await mp.tap('[data-action="close-modal"]');
await mp.tap('.story-item__btn[data-id="u_aline"]');
await mp.waitForSelector('.story-viewer');
check('Story viewer fills the phone screen', await mp.locator('.story-stage').evaluate((el) => el.getBoundingClientRect().width >= window.innerWidth - 1));
await mp.tap('[data-action="story-close"]');
await mp.tap('.bottomnav [data-route="profile"]');
await mp.waitForSelector('.profile');
check('Mobile profile renders', (await mp.locator('.profile__name').innerText()).includes('Mobile User'));
await mobile.close();

/* ------------------------------------------------------------------ */
section('Sandboxed iframe (no localStorage) & http origin');
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/__sandbox.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!DOCTYPE html><html><body style="margin:0"><iframe id="f" sandbox="allow-scripts" src="/index.html" style="width:390px;height:844px;border:0"></iframe></body></html>');
    return;
  }
  const filePath = path.join(root, urlPath === '/' ? 'index.html' : urlPath);
  if (!filePath.startsWith(root) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
  const types = { '.html': 'text/html', '.jpg': 'image/jpeg', '.png': 'image/png' };
  res.writeHead(200, { 'Content-Type': types[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const sb = await context.newPage();
sb.on('pageerror', (e) => errors.push('[sandbox] pageerror: ' + e.message));
await sb.goto(base + '/__sandbox.html');
await sb.waitForTimeout(1200);
const frame = sb.frames().find((f) => f.url().includes('/index.html'));
check('App renders inside a sandboxed iframe', !!frame && await frame.locator('#login-form').isVisible());
check('Storage notice is shown when localStorage is blocked', !!frame && await frame.locator('.storage-note').isVisible());
await frame.click('[data-tab="signup"]');
await frame.fill('#signup-form [name="fullName"]', 'Sandbox User');
await frame.fill('#signup-form [name="studentClass"]', 'S1');
await frame.fill('#signup-form [name="username"]', 'sandbox');
await frame.fill('#signup-form [name="password"]', 'sb1234');
await frame.click('#signup-form button[type="submit"]');
await frame.waitForSelector('.topbar');
check('Sign-up still works without localStorage', await frame.locator('.stories').isVisible());
await sb.close();

const hp = await context.newPage();
hp.on('pageerror', (e) => errors.push('[http] pageerror: ' + e.message));
await hp.goto(base + '/index.html');
await hp.waitForSelector('#login-form');
await hp.fill('#login-form [name="username"]', 'ADELTE');
await hp.fill('#login-form [name="password"]', 'MAB.2010');
await hp.click('#login-form button[type="submit"]');
await hp.waitForSelector('.sidebar');
await hp.reload();
await hp.waitForSelector('.sidebar');
check('Data persists across reloads over http', await hp.locator('.sidebar').isVisible());
await hp.close();
server.close();

/* ------------------------------------------------------------------ */
section('Global checks');
check('No JavaScript errors were logged', errors.length === 0, errors.join(' | '));
check('No native alert/confirm dialogs were used', dialogs.length === 0, dialogs.join(' | '));

await browser.close();
console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log('Failures:\n - ' + failures.join('\n - ')); process.exit(1); }
