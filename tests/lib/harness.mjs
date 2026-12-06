// Shared helpers for the Supabase tests: a stand-in backend (see
// mock-supabase.mjs), a browser with the SDK served from disk, and a check
// counter. No test touches the real Supabase project.
import { chromium } from 'playwright';
import { startBackend, CDN_URL, SDK_FILE } from './mock-supabase.mjs';

export { ROOT } from './mock-supabase.mjs';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sleepUntil = async (fn, timeout = 8000, step = 100) => {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
};

export function makeChecker() {
  const result = { passed: 0, failed: 0, failures: [] };
  const check = (name, ok, detail) => {
    ok = !!ok;
    if (ok) result.passed++;
    else { result.failed++; result.failures.push(name + (detail ? ' — ' + detail : '')); }
    console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !detail ? '' : '  [' + detail + ']'));
    return ok;
  };
  const section = (title) => console.log('\n' + title);
  const done = () => {
    console.log('\n' + result.passed + ' passed, ' + result.failed + ' failed');
    if (result.failures.length) console.log('Failures:\n  - ' + result.failures.join('\n  - '));
    return result.failed ? 1 : 0;
  };
  return { check, section, done, result };
}

// Start the stand-in backend and a browser. `open(name)` opens a tab and
// records every page error and failed request of that tab in `errors`.
export async function startApp(options = {}) {
  const backend = await startBackend(options);
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, acceptDownloads: true });
  // The page asks for the SDK on jsDelivr; the tests serve the copy from node_modules.
  await context.route(CDN_URL, (route) => route.fulfill({ path: SDK_FILE, contentType: 'application/javascript' }));
  const errors = [];
  const open = async (name, ctx = context) => {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(name + ' pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(name + ' console: ' + m.text()); });
    page.on('response', (r) => { if (r.status() >= 500) errors.push(name + ' http ' + r.status() + ' ' + r.request().method() + ' ' + r.url()); });
    await page.goto(backend.page());
    return page;
  };
  return {
    backend, browser, context, errors, open,
    newContext: () => browser.newContext({ viewport: { width: 1100, height: 760 } }),
    close: async () => { await browser.close(); await backend.close(); }
  };
}

export const debug = (page) => page.evaluate(() => {
  const d = window.sokoskoolDebug;
  if (!d) return null;
  const me = d.currentUser();
  return {
    phase: d.phase(), me: me ? { id: me.id, username: me.username, fullName: me.fullName, isAdmin: me.isAdmin, following: me.following, className: me.className } : null,
    users: d.state().users.map((u) => u.username), games: d.state().games.length, messages: d.state().messages.length,
    live: d.cloud.live()
  };
});
