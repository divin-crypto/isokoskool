/* =====================================================================
   SokoSkool — cloud backend: Supabase (Auth, Postgres, Storage, Realtime).

   * The login belongs to the tab: the Supabase Auth session is kept in
     sessionStorage (with an in-memory fallback when the browser blocks it),
     so a new tab or an Incognito window always starts on the login screen,
     two tabs can be two different students, and Logout only ends the
     session of the tab it was clicked in. localStorage is never used.
   * Profiles, games and chat messages live in the Postgres tables
     `profiles`, `games` and `messages`; `typing_status` carries the
     "… is typing" notices. Photos, videos, chat attachments and game ZIPs
     live in the public storage bucket `files`.
   * supabase.channel(...) keeps every open tab up to date in real time:
     table changes arrive through postgres_changes, and every write is also
     announced on the channel, so updates arrive even when the tables are
     not switched on for replication.
   * Everything else — marketplace listings, stories, Shorts, ratings,
     verification, paid-game orders, notifications, payment instructions —
     is kept in the memory of the open tab only.
   ===================================================================== */
const cloud = (() => {
  const CFG = window.SOKOSKOOL_CONFIG || {};
  const BASE = String(CFG.SUPABASE_URL || '').replace(/\/+$/, '');
  const KEY = String(CFG.SUPABASE_KEY || '');
  const BUCKET = String(CFG.SUPABASE_BUCKET || 'files');
  const LIVE_TOPIC = 'sokoskool-live';
  const TYPING_TTL = 6000;                        // a typing notice is stale after 6 s
  const PRESENCE_TTL = 7 * 60 * 1000;             // "online" lasts 7 min after the last heartbeat
  const PRESENCE_MIN_GAP = 15000;                 // never write presence more often than this
  const PAGE = 1000;                              // rows per database page
  const MAX_PAGES = 20;
  const STALE_UPLOAD_MS = 10 * 60 * 1000;         // a file card without a link counts as failed after this
  const CHUNK = 12 * 1024 * 1024;                 // the free bucket refuses a single object over 50 MB
  const MAX_PARTS = 4000;                         // 4,000 × 12 MB in one file
  const TIME_FIELDS = ['created_at', 'last_seen', 'updated_at'];

  // Callbacks the app fills in (see core.js / inbox.js).
  const hooks = {
    auth: null,            // (user | null)
    usersReady: null,      // (list) — the first directory of a session
    collection: null,      // (key, list)
    messages: null,        // (list, previousList)
    typing: null,          // (Map peerId -> until)
    notifications: null,   // (list, isFirst)
    settings: null,        // ()
    status: null,          // (channel status)
    adminProfile: null,    // (uid) -> the admin's profile
    error: null            // (err, where)
  };

  const TABLES = {
    users: 'profiles', games: 'games', messages: 'messages',
    products: 'products', stories: 'stories', shorts: 'shorts', ratings: 'ratings',
    gameOrders: 'game_orders', likes: 'likes', comments: 'comments', notifications: 'notifications'
  };
  const baseline = {};                              // key -> Map(id -> JSON of the stored row)
  Object.keys(TABLES).forEach((k) => { baseline[k] = new Map(); });
  const dbMode = {};                  // table -> { id: 'app' | 'db', ts: 'iso' | 'ms' }, learned while writing
  const uploads = new Map();          // key -> { cancelled, path }
  const typingRows = new Map();       // username -> { on, at } from the typing_status table
  const typingLive = new Map();       // username -> { on, at } from the live channel
  let sb = null, channel = null;
  let sessionUser = null, started = false, live = false, firstUsers = true;
  let lastPresence = 0, metaClass = null, pollTimer = null;
  let usersOk = false, lastError = null, firstNotes = true;

  const configured = /^https?:\/\//.test(BASE) && !!KEY && !/^PASTE_/i.test(KEY);

  /* -------------------------------------------------------------------
   * Small helpers
   * ------------------------------------------------------------------- */
  const lower = (v) => String(v == null ? '' : v).toLowerCase();
  const findById = (list, id) => (list || []).find((x) => x && x.id === id) || null;
  const byCreated = (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id < b.id ? -1 : 1);
  const report = (where, err) => { if (hooks.error) hooks.error(err, where); };
  const toMs = (v) => {
    if (v == null) return 0;
    if (typeof v === 'number') return v;
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : (Number(v) || 0);
  };
  const toTime = (table, ms) => {
    const m = dbMode[table];
    const n = Number(ms) || Date.now();
    return m && m.ts === 'ms' ? n : new Date(n).toISOString();
  };
  const newId = (prefix) => prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  // Accounts that do not sign in with a SokoSkool username: Google, or a real
  // email address that received a code.
  const isExternal = (u) => !!u && !!u.email && lower(String(u.email).split('@')[1]) !== AUTH_DOMAIN;
  // My username. A SokoSkool account carries it in its email address; any other
  // account keeps the name the student chose in the user's metadata, and has
  // none until then.
  const myName = () => {
    if (!sessionUser) return '';
    const meta = sessionUser.user_metadata || {};
    if (meta.username) return lower(meta.username);
    return isExternal(sessionUser) ? '' : lower(String(sessionUser.email || '').split('@')[0]);
  };
  // My profile id: the row that carries my username, once it has loaded.
  const myId = () => { const u = userByName(myName()); return u ? u.id : (state.currentUserId || (sessionUser ? sessionUser.id : null)); };
  const myProfile = () => findById(state.users, myId());
  const userByName = (name) => (state.users || []).find((u) => lower(u.username) === lower(name)) || null;
  const nameOf = (id) => { const u = findById(state.users, id); return u ? lower(u.username) : ''; };
  const roomOf = (a, b) => [a, b].sort().join('~');

  const MIME = {
    zip: 'application/zip', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', pdf: 'application/pdf',
    txt: 'text/plain', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    apk: 'application/vnd.android.package-archive'
  };
  const guessType = (name) => MIME[lower(String(name || '').split('.').pop())] || 'application/octet-stream';
  const safeName = (name) => String(name || 'file').replace(/["\\\r\n]/g, '_').slice(0, 180);

  /* -------------------------------------------------------------------
   * Errors: the codes the screens already understand
   * ------------------------------------------------------------------- */
  const AUTH_CODES = {
    invalid_credentials: 'auth/invalid-credential',
    user_not_found: 'auth/user-not-found',
    email_not_confirmed: 'auth/email-not-confirmed',
    user_already_exists: 'auth/email-already-in-use',
    email_exists: 'auth/email-already-in-use',
    weak_password: 'auth/weak-password',
    same_password: 'auth/same-password',
    over_request_rate_limit: 'auth/too-many-requests',
    over_email_send_rate_limit: 'auth/too-many-requests',
    otp_expired: 'auth/otp-expired',
    reauthentication_needed: 'auth/requires-recent-login',
    session_not_found: 'auth/requires-recent-login'
  };
  const OFFLINE = /failed to fetch|networkerror|load failed|network request failed|fetch failed/i;
  function authError(err) {
    const code = String((err && err.code) || '');
    const text = String((err && err.message) || '');
    let mapped = AUTH_CODES[code] || '';
    if (!mapped) {
      if (/invalid login credentials|invalid_credentials/i.test(text)) mapped = 'auth/invalid-credential';
      else if (/email not confirmed/i.test(text)) mapped = 'auth/email-not-confirmed';
      else if (/already registered|already been registered/i.test(text)) mapped = 'auth/email-already-in-use';
      else if (/password should be at least/i.test(text)) mapped = 'auth/weak-password';
      else if (/new password should be different/i.test(text)) mapped = 'auth/same-password';
      else if (/rate limit|too many requests/i.test(text)) mapped = 'auth/too-many-requests';
      else if (OFFLINE.test(text)) mapped = 'auth/network-request-failed';
    }
    const e = new Error(text || 'Authentication failed.');
    e.code = mapped || ('auth/' + (code || 'unknown'));
    e.cause = err;
    return e;
  }
  function storageError(err) {
    const text = String((err && (err.message || err.error)) || '');
    const e = new Error(text || 'The upload failed.');
    e.cause = err;
    e.code = /cancel/i.test(text) ? 'storage/canceled'
      : /row-level security|unauthorized|permission|policy/i.test(text) ? 'storage/unauthorized'
      : OFFLINE.test(text) ? 'storage/network-request-failed'
      : 'storage/' + ((err && (err.statusCode || err.status)) || 'error');
    return e;
  }
  const isTypeError = (err) => /22P02|42804|42883|23502/.test(String((err && err.code) || '')) ||
    /invalid input syntax|datatype mismatch|null value in column/i.test(String((err && err.message) || ''));

  function describe(err) {
    const code = String((err && err.code) || '');
    const text = String((err && err.message) || '');
    const all = code + ' ' + text;
    if (/^auth\/(invalid-credential|wrong-password|user-not-found)/.test(code)) return 'Invalid username or password.';
    if (/^auth\/email-already-in-use/.test(code)) return 'That username is already taken.';
    if (/^auth\/weak-password/.test(code)) return 'Use at least 6 characters for the password.';
    if (/^auth\/same-password/.test(code)) return 'Choose a new password that you have not used here before.';
    if (/^auth\/email-not-confirmed/.test(code)) return text;
    if (/^auth\/otp-expired/.test(code)) return 'That code is wrong or has expired. Ask for a new one.';
    if (/^auth\/too-many-requests/.test(code)) return 'Too many attempts. Wait a minute and try again.';
    if (/^auth\/requires-recent-login/.test(code)) return 'Please log in again before changing your password.';
    if (/^auth\/network-request-failed|^storage\/network-request-failed/.test(code)) return 'You appear to be offline. Check your internet connection and try again.';
    if (/^storage\/canceled/.test(code)) return 'The upload was cancelled.';
    if (/^storage\/unauthorized/.test(code)) return 'Cloud storage refused the upload. Check the policies of the "' + BUCKET + '" bucket.';
    if (/permission denied for table|42501|row-level security|violates row-level/i.test(all)) return 'The database refused that change. The Supabase table privileges or security policies are missing (see the setup notes).';
    if (/23505|duplicate key/.test(all)) return 'That record already exists.';
    if (/Bucket not found|NoSuchBucket/i.test(all)) return 'The storage bucket "' + BUCKET + '" was not found.';
    if (OFFLINE.test(text)) return 'You appear to be offline. Check your internet connection and try again.';
    return text || 'Something went wrong.';
  }

  /* -------------------------------------------------------------------
   * Start-up: one Supabase client for this tab
   * ------------------------------------------------------------------- */
  // The session lives in sessionStorage, so it belongs to this tab alone.
  // When the browser blocks sessionStorage (sandboxed frames, some private
  // windows) the same values are kept in this tab's memory instead.
  function tabStorage() {
    const mem = new Map();
    let usable = true;
    try { sessionStorage.setItem('sokoskool-probe', '1'); sessionStorage.removeItem('sokoskool-probe'); }
    catch (err) { usable = false; }
    return {
      getItem(key) {
        if (usable) {
          try { const v = sessionStorage.getItem(key); if (v !== null) return v; }
          catch (err) { usable = false; }
        }
        return mem.has(key) ? mem.get(key) : null;
      },
      setItem(key, value) {
        const v = String(value);
        mem.set(key, v);
        if (usable) { try { sessionStorage.setItem(key, v); } catch (err) { usable = false; } }
      },
      removeItem(key) {
        mem.delete(key);
        if (usable) { try { sessionStorage.removeItem(key); } catch (err) { /* already gone */ } }
      }
    };
  }

  const store = tabStorage();

  // Every tab has its own id and its own session key. (The SDK shares a login
  // between tabs that use the same key, which would put two students in one
  // account.) A duplicated tab inherits the id of the tab it was copied from;
  // the Web Locks API tells the copy that the id is taken, so it starts over
  // on the login screen like any other new tab.
  const TAB_KEY = 'sokoskool-tab', AUTH_PREFIX = 'sokoskool-auth-', LOCK_PREFIX = 'sokoskool-tab-';
  function holdId(id) {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
    if (!locks || typeof locks.request !== 'function') return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => { if (!settled) { settled = true; resolve(ok); } };
      setTimeout(() => finish(true), 2000);          // never wait forever for an answer
      try {
        locks.request(LOCK_PREFIX + id, { ifAvailable: true }, (lock) => {
          finish(!!lock);
          return lock ? new Promise(() => {}) : undefined;      // keep the id for as long as this tab lives
        }).catch(() => finish(true));
      } catch (err) { finish(true); }
    });
  }
  async function claimTabId() {
    let id = store.getItem(TAB_KEY);
    if (id && !(await holdId(id))) {
      store.removeItem(AUTH_PREFIX + id);             // that session belongs to the other tab
      id = '';
    }
    if (!id) {
      id = newId('t');
      store.setItem(TAB_KEY, id);
      await holdId(id);
    }
    return id;
  }

  async function init() {
    const lib = window.supabase;
    if (!lib || typeof lib.createClient !== 'function') throw new Error('The Supabase SDK did not load. Check your internet connection and reload the page.');
    const tabId = await claimTabId();
    sb = lib.createClient(BASE, KEY, {
      auth: { storage: store, storageKey: AUTH_PREFIX + tabId, persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
      global: { headers: { 'X-Client-Info': 'sokoskool' } }
    });
  }

  // The admin account (ADELTE) is permanent. It is created the first time
  // somebody tries to log in as ADELTE, so opening the page never signs in to
  // anything. A second, throw-away client does it, so this tab's own login is
  // never touched.
  async function ensureAdmin() {
    const lib = window.supabase;
    if (!sb || !lib) return;
    const admin = lib.createClient(BASE, KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'sokoskool-admin' },
      global: { headers: { 'X-Client-Info': 'sokoskool-admin' } }
    });
    try {
      let res = await admin.auth.signInWithPassword({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
      if (res.error) {
        const text = String(res.error.code) + ' ' + String(res.error.message);
        if (/not confirmed/i.test(text)) return new Error('The admin account exists but its email is not confirmed. In Supabase, switch off "Confirm email" (Authentication → Sign In / Providers → Email) and try again.');
        if (!/invalid|not found|wrong|credentials/i.test(text)) return;
        res = await admin.auth.signUp({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD, options: { data: { username: ADMIN_USERNAME, full_name: ADMIN_USERNAME, class_name: 'Administrator' } } });
        if (res.error || !res.data || !res.data.session) {
          // Sign-ups are closed, the mail limit is reached, or an email confirmation is required.
          return new Error('The admin account could not be created yet. ' + (res.error ? describe(authError(res.error)) + ' ' : '') + 'In Supabase, switch off "Confirm email" (Authentication → Sign In / Providers → Email) and try again.');
        }
      }
      const u = res.data.user;
      if (!u) return;
      const shape = hooks.adminProfile ? hooks.adminProfile(u.id) : { username: ADMIN_USERNAME, fullName: ADMIN_USERNAME, avatar: null };
      const row = { username: String(shape.username || ADMIN_USERNAME), full_name: String(shape.fullName || ADMIN_USERNAME), avatar_url: shape.avatar || null, is_online: false, last_seen: new Date().toISOString() };
      let found = await admin.from('profiles').select('id').eq('id', u.id).limit(1);
      if (found.error || !found.data || !found.data.length) found = await admin.from('profiles').select('id').ilike('username', ADMIN_USERNAME).limit(1);
      if (!found.error && found.data && found.data.length) return;
      let ins = await admin.from('profiles').insert(Object.assign({ id: u.id }, row));
      if (ins.error && isTypeError(ins.error)) ins = await admin.from('profiles').insert(row);
      if (ins.error) throw ins.error;
    } finally {
      try { await admin.auth.signOut({ scope: 'local' }); } catch (err) { /* nothing to end */ }
    }
  }

  /* -------------------------------------------------------------------
   * Authentication (per tab)
   * ------------------------------------------------------------------- */
  const authEmail = (username) => String(username || '').trim().toLowerCase() + '@' + AUTH_DOMAIN;
  const user = () => sessionUser;
  const uid = () => (sessionUser ? sessionUser.id : null);
  const liveNow = () => live;

  let authSettled = null;
  const authSettledPromise = new Promise((resolve) => { authSettled = resolve; });
  function watchAuth() {
    return sb.auth.onAuthStateChange((event, session) => {
      const u = session && session.user ? session.user : null;
      const before = sessionUser ? sessionUser.id : null;
      sessionUser = u;
      if (authSettled) { authSettled(); authSettled = null; }               // the stored session of this tab is known
      if (event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') return;     // the same login
      if (hooks.auth && before !== (u ? u.id : null)) hooks.auth(u);
    }).data.subscription;
  }
  // Resolves once this tab's session has been restored (or is known to be empty).
  const authReady = () => Promise.race([authSettledPromise, new Promise((resolve) => setTimeout(resolve, 5000))]);
  async function signIn(username, password) {
    const { data, error } = await sb.auth.signInWithPassword({ email: authEmail(username), password });
    if (error) throw authError(error);
    return data.user;
  }
  async function signUp(username, password, meta) {
    // The class is not a column of `profiles`: it is kept with the login.
    const info = { username: String(username || '').trim() };
    if (meta && meta.fullName) info.full_name = String(meta.fullName);
    if (meta && meta.className) info.class_name = String(meta.className);
    const { data, error } = await sb.auth.signUp({ email: authEmail(username), password, options: { data: info } });
    if (error) throw authError(error);
    if (!data.session) {
      const e = new Error('This account still has to confirm an email. In Supabase, switch off "Confirm email" (Authentication → Sign In / Providers → Email) and try again.');
      e.code = 'auth/email-not-confirmed';
      throw e;
    }
    return data.user;
  }
  // Only this tab: the other tabs keep their own sessions.
  async function signOut() {
    stop();
    try { await sb.auth.signOut({ scope: 'local' }); }
    catch (err) { /* the tab is cleared anyway */ }
  }
  // Google and email links send the student back to the page they started from.
  function returnUrl() {
    if (!/^https?:$/.test(location.protocol)) {
      throw authError({ code: 'validation_failed', message: 'This way of signing in only works when the app is opened from a web link, not from a file on this computer.' });
    }
    return location.origin + location.pathname;            // no query string: the address is easy to allow in Supabase
  }
  // Is a sign-in provider switched on in the project? true, false, or null when it cannot be told.
  let authSettings = null;
  async function providerEnabled(name) {
    if (!authSettings) {
      try {
        const res = await fetch(BASE + '/auth/v1/settings', { headers: { apikey: KEY } });
        authSettings = res.ok ? await res.json() : {};
      } catch (err) { return null; }
    }
    const ext = authSettings && authSettings.external;
    return !!(ext && ext[name]);
  }
  async function signInWithGoogle() {
    const { data, error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: returnUrl() } });
    if (error) throw authError(error);
    return data;                                    // the browser leaves for Google and comes back by itself
  }
  // A code by email: the student types it, or opens the link in the message.
  async function sendEmailCode(email) {
    const address = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw authError({ code: 'validation_failed', message: 'Enter a valid email address.' });
    if (address.split('@')[1] === AUTH_DOMAIN) {
      throw authError({ code: 'validation_failed', message: 'A SokoSkool account signs in with a username and a password. Enter your own email address to get a code.' });
    }
    const { data, error } = await sb.auth.signInWithOtp({ email: address, options: { emailRedirectTo: returnUrl() } });
    if (error) throw authError(error);
    return data;
  }
  async function verifyEmailCode(email, code) {
    const token = String(code || '').replace(/\s+/g, '');
    if (!token) throw authError({ code: 'validation_failed', message: 'Enter the code shown in the email, or open the link in the email.' });
    const { data, error } = await sb.auth.verifyOtp({ email: String(email || '').trim().toLowerCase(), token, type: 'email' });
    if (error) throw authError(error);
    return data.user;
  }
  // The username an outside account chose: remembered with the login.
  async function saveIdentity(username, fullName, className) {
    const { data, error } = await sb.auth.updateUser({ data: { username: String(username || '').trim(), full_name: String(fullName || '').trim(), class_name: String(className || '').trim() } });
    if (error) throw authError(error);
    return data.user;
  }
  async function changePassword(current, next) {
    const email = sessionUser && sessionUser.email;
    if (!email) throw authError({ code: 'session_not_found', message: 'Please log in again.' });
    const check = await sb.auth.signInWithPassword({ email, password: current });     // checks the old password, refreshes the session
    if (check.error) throw authError(check.error);
    const res = await sb.auth.updateUser({ password: next });
    if (res.error) throw authError(res.error);
  }

  /* -------------------------------------------------------------------
   * Rows <-> app objects
   * ------------------------------------------------------------------- */
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const uuidOrNull = (v) => (uuidRe.test(String(v || '')) ? String(v) : null);
  function userRow(u) {
    return {
      username: String(u.username || ''),
      full_name: String(u.fullName || ''),
      avatar_url: u.avatar || null,
      class_name: String(u.className || ''),
      verified: !!u.verified,
      following: Array.isArray(u.following) ? u.following.map(String) : [],
      verification: u.verification && typeof u.verification === 'object' ? u.verification : { status: 'none' }
    };
  }
  function fullUserRow(u) {
    return Object.assign({ id: u.id }, userRow(u), {
      is_online: !!(u.presence && u.presence.state === 'online'),
      last_seen: new Date((u.presence && u.presence.at) || Date.now()).toISOString(),
      created_at: new Date(u.createdAt || Date.now()).toISOString()
    });
  }
  function userFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const username = row.username != null && row.username !== '' ? String(row.username) : (prev ? prev.username : 'student');
    const isAdmin = lower(username) === lower(ADMIN_USERNAME);
    const u = prev || { id, className: '', isAdmin: false, verified: false, following: [], verification: { status: 'none' } };
    u.id = id;
    u.username = username;
    u.fullName = row.full_name || (prev && prev.fullName) || username;
    u.avatar = row.avatar_url || null;
    u.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    u.presence = { state: row.is_online ? 'online' : 'offline', at: toMs(row.last_seen) };
    if (isAdmin) {
      u.isAdmin = true; u.verified = true; u.className = 'Administrator';
      if (!u.verification || u.verification.status !== 'approved') u.verification = { status: 'approved' };
    } else {
      // The class, the badge and the follow list are stored with the profile, so
      // every student sees them — not only the tab that typed them.
      const meta = id === myId() ? (sessionUser && sessionUser.user_metadata) : null;
      const fromMeta = meta ? (meta.class_name || meta.className) : '';
      u.className = String(fromMeta || row.class_name || (prev && prev.className) || '');
      u.following = Array.isArray(row.following) ? row.following.map(String) : ((prev && prev.following) || []);
      u.verified = !!row.verified;
      u.verification = row.verification && typeof row.verification === 'object' && Object.keys(row.verification).length
        ? row.verification
        : ((prev && prev.verification) || { status: 'none' });
    }
    return u;
  }

  function gameRow(g) {
    const file = g.file || {};
    const size = Number(file.size);
    return {
      title: String(g.title || '').slice(0, 200),
      description: String(g.desc || '').slice(0, 1000),
      author_name: nameOf(g.ownerId) || myName(),
      file_url: file.url || null,
      file_name: file.name || null,
      file_size: Number.isFinite(size) ? size : null,
      file_parts: Array.isArray(file.parts) && file.parts.length ? file.parts : null,
      p2p: !!file.p2p,
      peer_key: file.key || null,
      price: Math.max(0, Math.round(Number(g.price) || 0)),
      cover: g.cover || null,
      folder_name: String(g.folderName || '').slice(0, 200) || null,
      file_count: Math.max(1, Math.round(Number(g.fileCount) || 1)),
      created_at: toTime('games', g.createdAt)
    };
  }
  function gameFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const url = row.file_url || null;
    const fileName = row.file_name || (prev && prev.file ? prev.file.name : '') || 'game.zip';
    const g = prev || { id, price: 0, cover: null, folderName: '', fileCount: 1, size: 0 };
    g.id = id;
    g.ownerId = (userByName(row.author_name) || {}).id || ('name:' + lower(row.author_name));
    g.title = row.title || (prev && prev.title) || 'Game';
    g.desc = row.description || '';
    g.file = {
      name: fileName,
      size: Number(row.file_size) || 0,
      type: (prev && prev.file && prev.file.type) || guessType(fileName),
      url,
      path: url ? pathOf(url) : null,
      p2p: row.p2p === true,
      key: row.peer_key || null
    };
    g.file.parts = Array.isArray(row.file_parts) && row.file_parts.length ? row.file_parts.map(String) : ((prev && prev.file && prev.file.parts) || null);
    g.price = Number(row.price) || 0;
    g.cover = row.cover || (prev && prev.cover) || null;
    g.folderName = row.folder_name || (prev && prev.folderName) || fileName.replace(/\.zip$/i, '');
    g.fileCount = Number(row.file_count) || (prev && prev.fileCount) || 1;
    g.size = g.file.size;
    g.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    return g;
  }

  // Who is who in a message: names in the table, ids in the app.
  function namesFor(m) {
    const mine = myId();
    const from = m.from === mine ? myName() : nameOf(m.from);
    const to = m.to === mine ? myName() : nameOf(m.to);
    return { from, to, room: from && to ? roomOf(from, to) : '' };
  }
  function messageRow(m) {
    const names = namesFor(m);
    if (!names.room) return null;
    const isFile = m.type === 'file';
    const file = m.file || {};
    const size = Number(file.size);
    return {
      file_parts: isFile && Array.isArray(file.parts) && file.parts.length ? file.parts : null,
      room_id: names.room,
      sender_name: names.from,
      receiver_name: names.to,
      content: String(m.text || '').slice(0, 4000),
      file_url: isFile ? (file.url || null) : null,
      file_name: isFile ? (file.name || null) : null,
      file_size: isFile && Number.isFinite(size) ? size : null,
      seen: !!m.seen,
      created_at: toTime('messages', m.createdAt)
    };
  }
  function messageFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const mine = myName();
    const from = lower(row.sender_name) === mine ? myId() : (userByName(row.sender_name) || {}).id;
    const to = lower(row.receiver_name) === mine ? myId() : (userByName(row.receiver_name) || {}).id;
    if (!from || !to) return null;                       // somebody who is not in the directory
    const id = String(row.id);
    const isFile = !!(row.file_name || row.file_url || (Array.isArray(row.file_parts) && row.file_parts.length));
    const createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    // A notice that is older than what this tab already knows must not undo it:
    // keep the link of a finished upload, and "seen" never goes back to unread.
    const url = row.file_url || (prev && prev.file && prev.file.url) || null;
    const m = prev || { id, error: null, updatedAt: createdAt };
    m.id = id;
    m.from = from;
    m.to = to;
    m.type = isFile ? 'file' : 'text';
    m.text = row.content || '';
    m.file = isFile ? {
      name: row.file_name || 'file',
      size: Number(row.file_size) || 0,
      type: (prev && prev.file && prev.file.type) || guessType(row.file_name),
      url,
      path: url ? pathOf(url) : null,
      parts: Array.isArray(row.file_parts) && row.file_parts.length ? row.file_parts.map(String) : ((prev && prev.file && prev.file.parts) || null)
    } : null;
    m.createdAt = createdAt;
    m.seen = !!row.seen || !!(prev && prev.seen);
    m.read = m.seen;
    m.status = !isFile || url || (m.file && m.file.parts && m.file.parts.length) ? 'ready' : (Date.now() - createdAt < STALE_UPLOAD_MS ? 'uploading' : 'failed');
    return m;
  }
  /* --- the shared collections ---------------------------------------
   * Listings, stories, Shorts, ratings, game orders, likes, comments and
   * notifications are rows of their own tables, so every student sees what
   * somebody else posted — at once, and again tomorrow.
   * ----------------------------------------------------------------- */
  const userOfName = (name) => (state.users || []).find((u) => lower(u.username) === lower(name)) || null;
  const nameOr = (id, name) => nameOf(id) || String(name || '') || myName() || 'student';
  const refId = (id, name) => uuidOrNull(id) || (userOfName(name) || {}).id || ('name:' + lower(name));

  function productRow(p) {
    return {
      seller_id: uuidOrNull(p.sellerId),
      seller_name: nameOr(p.sellerId, p.sellerName),
      title: String(p.title || '').slice(0, 120),
      price: Math.max(0, Math.round(Number(p.price) || 0)),
      discount: Math.min(100, Math.max(0, Math.round(Number(p.discount) || 0))),
      photo: p.photo || null,
      photo_path: p.photoPath || null,
      created_at: toTime('products', p.createdAt)
    };
  }
  function productFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const p = prev || { id, discount: 0, photo: null, photoPath: null };
    p.id = id;
    p.sellerId = refId(row.seller_id, row.seller_name);
    p.sellerName = String(row.seller_name || '');
    p.title = String(row.title || '');
    p.price = Number(row.price) || 0;
    p.discount = Number(row.discount) || 0;
    p.photo = row.photo || null;
    p.photoPath = row.photo_path || (prev && prev.photoPath) || null;
    p.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    return p;
  }

  function storyRow(s) {
    return {
      user_id: uuidOrNull(s.userId),
      author_name: nameOr(s.userId, s.authorName),
      media: String(s.media || ''),
      media_path: s.mediaPath || null,
      kind: s.kind === 'video' ? 'video' : 'image',
      viewed_by: Array.isArray(s.viewedBy) ? s.viewedBy.map(String) : [],
      created_at: toTime('stories', s.createdAt)
    };
  }
  function storyFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const s = prev || { id, viewedBy: [] };
    s.id = id;
    s.userId = refId(row.user_id, row.author_name);
    s.media = String(row.media || '');
    s.mediaPath = row.media_path || (prev && prev.mediaPath) || null;
    s.kind = row.kind === 'video' ? 'video' : 'image';
    s.viewedBy = Array.isArray(row.viewed_by) ? row.viewed_by.map(String) : [];
    s.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    return s;
  }

  function shortRow(sh) {
    return {
      user_id: uuidOrNull(sh.userId),
      author_name: nameOr(sh.userId, sh.authorName),
      media: String(sh.media || ''),
      media_path: sh.mediaPath || null,
      poster: sh.poster || null,
      caption: String(sh.caption || '').slice(0, 160),
      created_at: toTime('shorts', sh.createdAt)
    };
  }
  function shortFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const sh = prev || { id };
    sh.id = id;
    sh.userId = refId(row.user_id, row.author_name);
    sh.media = String(row.media || '');
    sh.mediaPath = row.media_path || (prev && prev.mediaPath) || null;
    sh.poster = row.poster || null;
    sh.caption = String(row.caption || '');
    sh.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    return sh;
  }

  function ratingRow(r) {
    return {
      seller_id: uuidOrNull(r.sellerId),
      seller_name: nameOr(r.sellerId, r.sellerName),
      rater_id: uuidOrNull(r.raterId),
      rater_name: nameOr(r.raterId, r.raterName),
      stars: Math.min(5, Math.max(1, Math.round(Number(r.stars) || 5))),
      created_at: toTime('ratings', r.createdAt)
    };
  }
  function ratingFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const r = prev || { id };
    r.id = id;
    r.sellerId = refId(row.seller_id, row.seller_name);
    r.raterId = refId(row.rater_id, row.rater_name);
    r.stars = Number(row.stars) || 0;
    r.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    return r;
  }

  function orderRow(o) {
    const game = o.game && typeof o.game === 'object' ? o.game : {};
    return {
      game_id: uuidOrNull(o.gameId),
      buyer_id: uuidOrNull(o.buyerId),
      buyer_name: nameOr(o.buyerId, o.buyerName),
      owner_id: uuidOrNull(o.ownerId),
      owner_name: o.ownerId ? nameOr(o.ownerId, o.ownerName) : (o.ownerName || null),
      status: ['pending', 'approved', 'rejected'].indexOf(o.status) !== -1 ? o.status : 'pending',
      method: o.method || null,
      reference: o.reference || null,
      note: o.note || null,
      game,
      created_at: toTime('game_orders', o.createdAt),
      decided_at: o.decidedAt ? toTime('game_orders', o.decidedAt) : null,
      updated_at: toTime('game_orders', o.updatedAt || Date.now())
    };
  }
  function orderFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const o = prev || { id };
    o.id = id;
    o.gameId = row.game_id ? String(row.game_id) : ((prev && prev.gameId) || '');
    o.buyerId = refId(row.buyer_id, row.buyer_name);
    o.buyerName = String(row.buyer_name || (prev && prev.buyerName) || '');
    o.ownerId = row.owner_id ? String(row.owner_id) : ((prev && prev.ownerId) || '');
    o.ownerName = row.owner_name || ((prev && prev.ownerName) || '');
    o.status = ['pending', 'approved', 'rejected'].indexOf(row.status) !== -1 ? row.status : 'pending';
    o.method = row.method || '';
    o.reference = row.reference || '';
    o.note = row.note || '';
    o.game = row.game && typeof row.game === 'object' ? row.game : ((prev && prev.game) || {});
    o.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    o.decidedAt = toMs(row.decided_at) || (prev && prev.decidedAt) || 0;
    o.updatedAt = toMs(row.updated_at) || (prev && prev.updatedAt) || o.createdAt;
    return o;
  }

  function likeRow(l) {
    return {
      target_type: String(l.targetType || '').slice(0, 20),
      target_id: uuidOrNull(l.targetId),
      user_id: uuidOrNull(l.userId),
      user_name: nameOr(l.userId, l.userName),
      created_at: toTime('likes', l.createdAt)
    };
  }
  function likeFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const l = prev || { id };
    l.id = id;
    l.targetType = String(row.target_type || '');
    l.targetId = String(row.target_id || '');
    l.userId = refId(row.user_id, row.user_name);
    l.userName = lower(row.user_name || '');
    l.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    return l;
  }

  function commentRow(c) {
    return {
      target_type: String(c.targetType || '').slice(0, 20),
      target_id: uuidOrNull(c.targetId),
      user_id: uuidOrNull(c.userId),
      user_name: nameOr(c.userId, c.userName),
      text: String(c.text || '').slice(0, 500),
      created_at: toTime('comments', c.createdAt)
    };
  }
  function commentFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const c = prev || { id };
    c.id = id;
    c.targetType = String(row.target_type || '');
    c.targetId = String(row.target_id || '');
    c.userId = refId(row.user_id, row.user_name);
    c.userName = lower(row.user_name || '');
    c.text = String(row.text || '');
    c.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    return c;
  }

  function notificationRow(n) {
    return {
      recipient_id: uuidOrNull(n.recipientId),
      recipient_name: String(n.recipientName || nameOf(n.recipientId) || '').toLowerCase(),
      actor_name: n.actorName || myName() || null,
      type: String(n.type || 'info').slice(0, 20),
      text: String(n.text || '').slice(0, 200),
      target_type: n.targetType || null,
      target_id: uuidOrNull(n.targetId),
      read: !!n.read,
      created_at: toTime('notifications', n.createdAt)
    };
  }
  function notificationFromRow(row, prev) {
    if (!row || row.id == null) return null;
    const id = String(row.id);
    const n = prev || { id };
    n.id = id;
    n.recipientId = refId(row.recipient_id, row.recipient_name);
    n.recipientName = lower(row.recipient_name || '');
    n.actorName = row.actor_name || '';
    n.type = String(row.type || 'info');
    n.text = String(row.text || '');
    n.targetType = row.target_type || null;
    n.targetId = row.target_id ? String(row.target_id) : null;
    n.read = !!row.read;
    n.createdAt = toMs(row.created_at) || (prev && prev.createdAt) || Date.now();
    return n;
  }

  const MAKERS = {
    products: { row: productRow, from: productFromRow },
    stories: { row: storyRow, from: storyFromRow },
    shorts: { row: shortRow, from: shortFromRow },
    ratings: { row: ratingRow, from: ratingFromRow },
    gameOrders: { row: orderRow, from: orderFromRow },
    likes: { row: likeRow, from: likeFromRow },
    comments: { row: commentRow, from: commentFromRow },
    notifications: { row: notificationRow, from: notificationFromRow }
  };
  const TABLE_TO_KEY = {};
  Object.keys(MAKERS).forEach((k) => { TABLE_TO_KEY[TABLES[k]] = k; });

  const rowOf = (key, item) => key === 'users' ? userRow(item)
    : key === 'games' ? gameRow(item)
    : key === 'messages' ? messageRow(item)
    : (MAKERS[key] ? MAKERS[key].row(item) : null);

  /* -------------------------------------------------------------------
   * Reading
   * ------------------------------------------------------------------- */
  async function fetchAll(table, build) {
    const out = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error } = await build(sb.from(table).select('*')).range(page * PAGE, page * PAGE + PAGE - 1);
      if (error) return { rows: out, error };
      out.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }
    return { rows: out, error: null };
  }

  // Replace the list with what the table holds, keeping what only this tab knows.
  function mergeList(key, rows, fromRow) {
    const prev = state[key] || [];
    const byId = new Map(prev.map((x) => [x.id, x]));
    const known = baseline[key];
    const next = [];
    const seen = new Set();
    rows.forEach((r) => {
      const id = String(r.id);
      seen.add(id);
      const item = fromRow(r, byId.get(id) || null);
      if (item) next.push(item);
    });
    prev.forEach((x) => { if (!seen.has(x.id) && !known.has(x.id)) next.push(x); });     // not stored (yet)
    next.sort(byCreated);
    state[key] = next;
    Array.from(known.keys()).forEach((id) => { if (!seen.has(id)) known.delete(id); });
    next.forEach((x) => { if (seen.has(x.id)) known.set(x.id, JSON.stringify(rowOf(key, x))); });
    return next;
  }

  async function loadProfiles() {
    const { rows, error } = await fetchAll('profiles', (q) => q.order('created_at', { ascending: true }));
    if (error) { lastError = error; report('profiles', error); if (firstUsers) { firstUsers = false; if (hooks.usersReady) hooks.usersReady(state.users); } return; }
    usersOk = true;
    const list = mergeList('users', rows, userFromRow);
    const me = myProfile();
    if (me && metaClass === null) metaClass = me.className;
    if (hooks.collection) hooks.collection('users', list);
    if (firstUsers) { firstUsers = false; if (hooks.usersReady) hooks.usersReady(list); }
  }
  async function loadGames() {
    const { rows, error } = await fetchAll('games', (q) => q.order('created_at', { ascending: false }));
    if (error) { report('games', error); return; }
    const list = mergeList('games', rows, gameFromRow);
    if (hooks.collection) hooks.collection('games', list);
  }
  async function loadMessages() {
    const me = myName();
    if (!me) return;
    const { rows, error } = await fetchAll('messages', (q) => q.or('sender_name.eq.' + me + ',receiver_name.eq.' + me).order('created_at', { ascending: true }));
    if (error) { report('messages', error); return; }
    const before = state.messages;
    const list = mergeList('messages', rows, messageFromRow);
    if (hooks.messages) hooks.messages(list, before);
  }
  async function loadTyping() {
    const { data, error } = await sb.from('typing_status').select('*').limit(PAGE);
    if (error) return;                                    // the live channel still carries the notices
    typingRows.clear();
    (data || []).forEach((r) => {
      const room = String(r.room_id || '').split('~');
      if (room.indexOf(myName()) === -1) return;
      typingRows.set(lower(r.username), { on: !!r.is_typing, at: toMs(r.updated_at) || Date.now() });
    });
    pushTyping();
  }
  // One reader for every shared collection.
  async function loadCollection(key) {
    const maker = MAKERS[key];
    if (!maker) return;
    const me = myName();
    const build = (q) => {
      let query = q.order('created_at', { ascending: true });
      if (key === 'notifications') query = query.eq('recipient_name', lower(me));
      return query;
    };
    const { rows, error } = await fetchAll(TABLES[key], build);
    if (error) { report(TABLES[key], error); return; }
    const list = mergeList(key, key === 'notifications' ? rows.filter((r) => lower(r.recipient_name) === lower(me)) : rows, maker.from);
    if (key === 'notifications' && hooks.notifications) { hooks.notifications(list, firstNotes); firstNotes = false; }
    if (hooks.collection) hooks.collection(key, list);
  }
  async function loadSettings() {
    const { data, error } = await sb.from('settings').select('*').eq('key', 'app').limit(1);
    if (error || !data || !data.length) return;
    const value = data[0].value;
    if (value && typeof value === 'object') {
      state.settings = Object.assign({}, state.settings || {}, value);
      if (hooks.settings) hooks.settings(state.settings);
    }
  }
  async function load() {
    await loadProfiles();
    await Promise.all([loadGames(), loadMessages(), loadTyping(), loadSettings()]);
    await Promise.all(Object.keys(MAKERS).map((k) => loadCollection(k)));
    if (hooks.settings) hooks.settings(state.settings);
  }
  function refresh() {
    if (!started) return Promise.resolve();
    return load().catch((err) => report('refresh', err));
  }

  /* -------------------------------------------------------------------
   * Realtime: one channel for the whole app
   * ------------------------------------------------------------------- */
  function broadcast(table, type, record, old) {
    if (!channel || !live) return;
    try {
      channel.send({ type: 'broadcast', event: 'db', payload: { table, type, record: record || null, old: old || null } }).catch(() => {});
    } catch (err) { /* the channel went away */ }
  }

  function removeById(key, id) {
    const list = state[key];
    const i = (list || []).findIndex((x) => x.id === id);
    if (i === -1) return;
    const before = key === 'messages' ? list.slice() : null;
    list.splice(i, 1);
    baseline[key].delete(id);
    if (key === 'messages') { if (hooks.messages) hooks.messages(list, before); }
    else if (hooks.collection) hooks.collection(key, list);
  }

  // A row changed (through the database stream or through the channel).
  function applyChange(table, type, record, old) {
    if (!started) return;
    if (table === 'typing_status') {                    // this table has no id: the key is room + username
      const name = lower((record && record.username) || (old && old.username) || '');
      if (!name) return;
      if (type === 'DELETE') typingRows.delete(name);
      else typingRows.set(name, { on: !!record.is_typing, at: toMs(record.updated_at) || Date.now() });
      pushTyping();
      return;
    }
    const id = String(record && record.id != null ? record.id : (old && old.id != null ? old.id : ''));
    if (!id) return;
    if (table === 'profiles') {
      if (type === 'DELETE') { removeById('users', id); return; }
      const item = userFromRow(record, findById(state.users, id));
      if (!item) return;
      baseline.users.set(id, JSON.stringify(userRow(item)));
      if (!findById(state.users, id)) { state.users.push(item); state.users.sort(byCreated); }
      if (hooks.collection) hooks.collection('users', state.users);
    } else if (table === 'games') {
      if (type === 'DELETE') { removeById('games', id); return; }
      const item = gameFromRow(record, findById(state.games, id));
      if (!item) return;
      baseline.games.set(id, JSON.stringify(gameRow(item)));
      if (!findById(state.games, id)) { state.games.push(item); state.games.sort(byCreated); }
      if (hooks.collection) hooks.collection('games', state.games);
    } else if (table === 'messages') {
      if (type === 'DELETE') { removeById('messages', id); return; }
      const mine = myName();
      if (lower(record.sender_name) !== mine && lower(record.receiver_name) !== mine) return;
      const existing = findById(state.messages, id);
      const item = messageFromRow(record, existing);
      if (!item) return;
      baseline.messages.set(id, JSON.stringify(messageRow(item)));
      let before = state.messages;
      if (!existing) { before = state.messages.slice(); state.messages.push(item); state.messages.sort(byCreated); }
      if (hooks.messages) hooks.messages(state.messages, before);
    } else if (TABLE_TO_KEY[table]) {
      const key = TABLE_TO_KEY[table];
      if (type === 'DELETE') { removeById(key, id); return; }
      if (key === 'notifications' && lower(record.recipient_name) !== myName()) return;
      const existing = findById(state[key], id);
      const item = MAKERS[key].from(record, existing);
      if (!item) return;
      baseline[key].set(id, JSON.stringify(MAKERS[key].row(item)));
      if (!existing) { state[key].push(item); state[key].sort(byCreated); }
      if (key === 'notifications' && hooks.notifications) hooks.notifications(state[key].slice().sort(byCreated), false);
      if (hooks.collection) hooks.collection(key, state[key]);
    }
  }

  function connect() {
    const change = (table) => (p) => applyChange(table, p.type || p.eventType, p.record || p.new, p.old_record || p.old);
    channel = sb.channel(LIVE_TOPIC);
    Object.keys(TABLES).forEach((key) => {
      channel = channel.on('postgres_changes', { event: '*', schema: 'public', table: TABLES[key] }, change(TABLES[key]));
    });
    channel = channel.on('postgres_changes', { event: '*', schema: 'public', table: 'typing_status' }, change('typing_status'))
      .on('broadcast', { event: 'db' }, (p) => { const d = p.payload || {}; applyChange(d.table, d.type, d.record, d.old); })
      .on('broadcast', { event: 'typing' }, (p) => { const d = p.payload || {}; typingLive.set(lower(d.username), { on: !!d.is_typing, at: Date.now() }); pushTyping(); })
      .subscribe((status) => {
        const on = status === 'SUBSCRIBED';
        if (on && !live) { live = true; refresh(); }           // catch up on whatever was missed
        if (!on) live = false;
        if (hooks.status) hooks.status(status);
        schedulePoll();
      });
  }

  // Without a live channel the tables are polled, so nothing stays stale for long.
  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!started || live) return;
    pollTimer = setTimeout(() => {
      if (!started || live) return;
      refresh();
      schedulePoll();
    }, 15000);
  }

  function start() {
    stop();
    started = true;
    firstUsers = true;
    firstNotes = true;
    usersOk = false;
    lastError = null;
    lastPresence = 0;
    metaClass = null;
    load().catch((err) => report('start', err));
    connect();
  }
  function stop() {
    started = false;
    live = false;
    clearTimeout(pollTimer);
    if (channel && sb) { try { sb.removeChannel(channel); } catch (err) { /* already gone */ } }
    channel = null;
    uploads.forEach((u) => { u.cancelled = true; });
    uploads.clear();
    typingRows.clear();
    typingLive.clear();
    Object.keys(baseline).forEach((k) => baseline[k].clear());
    lastPresence = 0;
  }

  /* -------------------------------------------------------------------
   * Writing: only what changed
   * ------------------------------------------------------------------- */
  // The database may generate the id and may keep time as a number: find out once.
  async function insertRow(table, id, row) {
    const mode = dbMode[table] || (dbMode[table] = { id: null, ts: null });
    const combos = [[true, 'iso'], [false, 'iso'], [true, 'ms'], [false, 'ms']];
    const wanted = (useId, ts) => mode.id !== null && useId === (mode.id === 'app') && ts === mode.ts;
    const order = combos.filter((c) => wanted(c[0], c[1])).concat(combos.filter((c) => !wanted(c[0], c[1])));
    let first = null;
    for (const [useId, ts] of order) {
      const data = Object.assign({}, row);
      if (useId) data.id = id;
      if (ts === 'ms') TIME_FIELDS.forEach((f) => { if (f in data) data[f] = toMs(data[f]); });
      const res = await sb.from(table).insert(data).select().single();
      if (!res.error) { mode.id = useId ? 'app' : 'db'; mode.ts = ts; return res.data; }
      if (!first) first = res.error;
      if (!isTypeError(res.error)) break;                     // a real refusal: do not try other shapes
    }
    throw first;
  }
  function updateRow(key, id, row) {
    const table = TABLES[key];
    return sb.from(table).update(row).eq('id', id).then((res) => {
      if (res.error) { report(table, res.error); return false; }
      const item = findById(state[key], id);
      if (item) broadcast(table, 'UPDATE', key === 'users' ? fullUserRow(item) : Object.assign({ id }, row));
      return true;
    });
  }
  function deleteRow(key, id) {
    const table = TABLES[key];
    return sb.from(table).delete().eq('id', id).then((res) => {
      if (res.error) { report(table, res.error); return false; }
      broadcast(table, 'DELETE', null, { id });
      return true;
    });
  }
  // A new row gets the id the database gives it.
  function adoptId(key, item, id) {
    const list = state[key];
    const old = item.id;
    if (old !== id) {
      if (list.indexOf(item) === -1) list.push(item);
      item.id = id;
      const dup = list.filter((x) => x.id === id && x !== item);
      if (dup.length) state[key] = list.filter((x) => dup.indexOf(x) === -1);
    } else if (list.indexOf(item) === -1) list.push(item);
    state[key].sort(byCreated);
    if (key === 'messages') { if (hooks.messages) hooks.messages(state.messages, state.messages); }
    else if (hooks.collection) hooks.collection(key, state[key]);
  }
  async function putRow(key, item) {
    const table = TABLES[key];
    const row = rowOf(key, item);
    if (!row) throw new Error('The other student could not be found.');
    const list = state[key];
    const added = list.indexOf(item) === -1;
    if (added) { list.push(item); list.sort(byCreated); }
    if (hooks.collection && key !== 'messages') hooks.collection(key, list);
    try {
      const saved = await insertRow(table, item.id, row);
      const id = String(saved.id);
      adoptId(key, item, id);
      baseline[key].set(id, JSON.stringify(rowOf(key, item)));
      broadcast(table, 'INSERT', Object.assign({ id: saved.id }, rowOf(key, item)));
      return item;
    } catch (err) {
      if (added) { const i = state[key].indexOf(item); if (i !== -1) state[key].splice(i, 1); }
      if (key === 'messages') { if (hooks.messages) hooks.messages(state.messages, state.messages); }
      else if (hooks.collection) hooks.collection(key, state[key]);
      report(table, err);
      throw err;
    }
  }

  // Compare the in-memory lists with what the tables hold and write the difference.
  function syncCollection(key) {
    const list = Array.isArray(state[key]) ? state[key] : [];
    const known = baseline[key];
    if (!known) return;
    const mine = myId();
    const admin = !!(myProfile() && myProfile().isAdmin);
    // A student never rewrites somebody else's profile; the admin does, because
    // approving a payment is a change to that student's row.
    const owned = (id) => (key === 'users' ? id === mine || admin : true);
    const present = new Set();
    list.forEach((x) => {
      if (!x || typeof x.id !== 'string' || !known.has(x.id)) return;      // new rows are created with put()
      if (!owned(x.id)) return;
      present.add(x.id);
      const row = rowOf(key, x);
      if (!row) return;
      const json = JSON.stringify(row);
      if (known.get(x.id) === json) return;
      known.set(x.id, json);
      updateRow(key, x.id, row);
    });
    known.forEach((_, id) => { if (!present.has(id) && owned(id)) { known.delete(id); deleteRow(key, id); } });
  }
  function save() {
    if (!started) return false;
    const me = myProfile();
    if (me && !me.isAdmin && me.className !== metaClass) {
      metaClass = me.className;
      sb.auth.updateUser({ data: { class_name: String(me.className || '') } }).then(() => {}, () => {});
    }
    Object.keys(TABLES).forEach((key) => syncCollection(key));
    return true;
  }

  // Add or replace one whole record.
  function put(key, item) {
    if (!TABLES[key]) return putAny(key, item);       // a list with no table of its own
    return putRow(key, item);
  }
  // A list that has no table of its own still stays in this tab.
  function putAny(key, item) {
    const list = Array.isArray(state[key]) ? state[key] : (state[key] = []);
    const i = list.findIndex((x) => x.id === item.id);
    if (i === -1) list.push(item); else list[i] = item;
    if (hooks.collection) hooks.collection(key, list);
    return Promise.resolve(item);
  }
  // Remove one record from the table and from the screen.
  async function remove(key, id) {
    removeById(key, id);
    if (!TABLES[key]) return true;
    baseline[key].delete(id);
    return deleteRow(key, id);
  }

  // Change a few fields of one record.
  function patch(key, id, fields) {
    const item = findById(state[key], id);
    if (item) Object.assign(item, fields);
    if (!TABLES[key] || !item) return Promise.resolve();
    const known = baseline[key];
    if (key === 'messages' && (fields.status === 'failed' || fields.status === 'cancelled')) {
      // The file never arrived: drop the row so the other student is not left with a stuck card.
      if (!known.has(id)) return Promise.resolve();
      known.delete(id);
      return deleteRow(key, id);
    }
    const row = rowOf(key, item);
    if (!row) return Promise.resolve();
    const json = JSON.stringify(row);
    if (!known.has(id)) return putRow(key, item);          // "try again" on a card that failed
    if (known.get(id) === json) return Promise.resolve();
    known.set(id, json);
    return updateRow(key, id, row);
  }

  // Add to / remove from a list field of a record (stories keep who watched them).
  function atomic(key, id, field, mode, value) {
    const item = findById(state[key], id);
    if (!item) return Promise.resolve();
    const list = Array.isArray(item[field]) ? item[field] : [];
    const same = (v) => JSON.stringify(v) === JSON.stringify(value);
    item[field] = mode === 'union' ? list.concat(list.some(same) ? [] : [value]) : list.filter((v) => !same(v));
    if (!TABLES[key]) return Promise.resolve();
    return patch(key, id, {});
  }

  // The recipient opened the chat: every message in it counts as read and seen.
  function markSeen(ids) {
    if (!ids.length || !started) return Promise.resolve();
    const known = baseline.messages;
    const rows = [];
    ids.forEach((id) => {
      const m = findById(state.messages, id);
      if (!m) return;
      m.read = true;
      m.seen = true;
      const row = messageRow(m);
      if (!row) return;
      known.set(id, JSON.stringify(row));
      rows.push(Object.assign({ id }, row));
    });
    return sb.from('messages').update({ seen: true }).in('id', ids).then((res) => {
      if (res.error) { report('messages', res.error); return; }
      rows.forEach((r) => broadcast('messages', 'UPDATE', r));
    });
  }

  async function findAdminId() {
    const local = (state.users || []).find((u) => u.isAdmin);
    if (local) return local.id;
    const { data, error } = await sb.from('profiles').select('id').ilike('username', ADMIN_USERNAME).limit(1);
    if (error || !data || !data.length) return null;
    return String(data[0].id);
  }
  const startOrders = () => {};                            // paid-game orders live in this tab only

  /* -------------------------------------------------------------------
   * Typing, presence, notifications
   * ------------------------------------------------------------------- */
  function pushTyping() {
    if (!hooks.typing) return;
    const mine = myName(), now = Date.now();
    const map = new Map();
    new Set([...typingRows.keys(), ...typingLive.keys()]).forEach((name) => {
      if (name === mine) return;
      const a = typingRows.get(name), b = typingLive.get(name);
      const pick = a && b ? (b.at >= a.at ? b : a) : (a || b);
      if (!pick || !pick.on || now - pick.at >= TYPING_TTL) return;
      const u = userByName(name);
      if (u) map.set(u.id, pick.at + TYPING_TTL);
    });
    hooks.typing(map);
  }
  async function writeTyping(room, username, on) {
    const row = { room_id: room, username, is_typing: on, updated_at: toTime('typing_status', Date.now()) };
    let res = await sb.from('typing_status').upsert(row, { onConflict: 'room_id,username' });
    if (!res.error) return;
    if (!/42P10|no unique or exclusion constraint|on conflict/i.test(String(res.error.code) + ' ' + String(res.error.message))) {
      if (on) report('typing_status', res.error);
      return;
    }
    // The table has no (room_id, username) key: change the row, or add it.
    const upd = await sb.from('typing_status').update({ is_typing: on, updated_at: row.updated_at }).eq('room_id', room).eq('username', username).select();
    if (upd.error) { if (on) report('typing_status', upd.error); return; }
    if (!upd.data || !upd.data.length) {
      const ins = await sb.from('typing_status').insert(row);
      if (ins.error && on) report('typing_status', ins.error);
    }
  }
  function setTyping(peerId, on) {
    const me = myName(), peer = nameOf(peerId);
    if (!started || !me || !peer) return;
    const room = roomOf(me, peer);
    if (channel && live) {
      try { channel.send({ type: 'broadcast', event: 'typing', payload: { room, username: me, is_typing: !!on } }).catch(() => {}); }
      catch (err) { /* the channel went away */ }
    }
    writeTyping(room, me, !!on);
  }

  function setPresence(online, force) {
    const me = myProfile();
    if (!started || !me) return;
    const now = Date.now();
    if (!force && now - lastPresence < PRESENCE_MIN_GAP) return;
    lastPresence = now;
    me.presence = { state: online ? 'online' : 'offline', at: now };
    sb.from('profiles').update({ is_online: !!online, last_seen: toTime('profiles', now) }).eq('id', me.id).then((res) => {
      if (res.error) { report('profiles', res.error); return; }
      broadcast('profiles', 'UPDATE', fullUserRow(me));
    });
  }
  const isOnline = (userDoc) => !!(userDoc && userDoc.presence && userDoc.presence.state === 'online' &&
    Date.now() - (Number(userDoc.presence.at) || 0) < PRESENCE_TTL);

  function notify(userId, type, text, extra) {
    const to = nameOf(userId);
    if (!started || !to || to === myName()) return Promise.resolve(null);
    const n = {
      id: newId('n'),
      recipientId: uuidOrNull(userId),
      recipientName: to,
      actorName: myName(),
      type: String(type || 'info'),
      text: String(text || '').slice(0, 200),
      targetType: (extra && extra.targetType) || null,
      targetId: uuidOrNull(extra && extra.targetId),
      read: false,
      createdAt: Date.now()
    };
    return putRow('notifications', n).catch(() => null);
  }
  function markNotificationsRead(list) {
    const ids = [];
    (list || []).forEach((n) => {
      if (n.read) return;
      n.read = true;
      if (uuidOrNull(n.id)) ids.push(n.id);
    });
    if (!ids.length || !started) return Promise.resolve();
    return sb.from('notifications').update({ read: true }).in('id', ids).then(() => {}, () => {});
  }
  // The admin's payment instructions are shared, so everybody reads the same text.
  function saveSettings(fields) {
    state.settings = Object.assign({}, state.settings || {}, fields);
    if (!started) return Promise.resolve();
    return sb.from('settings').upsert({ key: 'app', value: state.settings, updated_at: new Date().toISOString() }, { onConflict: 'key' })
      .then((res) => { if (res.error) report('settings', res.error); }, () => {});
  }
  function unreadNotifications() {
    return (state.notifications || []).filter((n) => !n.read);
  }

  /* -------------------------------------------------------------------
   * Cloud storage
   * ------------------------------------------------------------------- */
  const publicUrl = (path) => sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
  // The storage path behind a public link (or the path itself).
  function pathOf(target) {
    const s = String(target || '');
    const m = /\/storage\/v1\/object\/public\/[^/]+\/(.+)$/.exec(s);
    const raw = m ? m[1] : s;
    const cut = raw.split('?')[0];
    if (!m) return cut;
    try { return decodeURIComponent(cut); } catch (err) { return cut; }
  }
  // A link that saves the file with its own name instead of opening it.
  function downloadUrl(url, name) {
    if (!url) return url;
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'download=' + encodeURIComponent(name || 'download');
  }

  // Upload a File/Blob and resolve with its public link and metadata.
  //
  // The storage bucket of the free plan refuses a single object bigger than
  // 50 MB, so anything larger is cut into 12 MB pieces and each piece is
  // uploaded on its own. The pieces are listed in the row (`parts`), which lets
  // the app re-send only the pieces that failed and put the file back together
  // on the other student's device. Nothing in the app caps the size any more:
  // the only wall left is the storage space of the project itself.
  function upload(path, blob, opts) {
    opts = opts || {};
    const type = opts.type || blob.type || 'application/octet-stream';
    const name = safeName(opts.name || blob.name || 'file');
    const entry = { cancelled: false, path };
    if (opts.key) uploads.set(opts.key, entry);
    const finish = () => { if (opts.key) uploads.delete(opts.key); };
    if (blob.size > CHUNK) return uploadParts(path, blob, type, name, entry, finish, opts);
    return sb.storage.from(BUCKET).upload(path, blob, { upsert: true, contentType: type, cacheControl: '3600' }).then((res) => {
      if (res.error) { finish(); throw storageError(res.error); }
      if (entry.cancelled) {
        return sb.storage.from(BUCKET).remove([path]).then(() => { finish(); throw storageError({ message: 'The upload was cancelled.' }); });
      }
      const url = publicUrl(path);
      if (opts.progress) { try { opts.progress(blob.size, blob.size); } catch (err) { /* display only */ } }
      finish();
      return { url, path, name, size: blob.size, type, parts: null };
    }, (err) => { finish(); throw storageError(err); });
  }

  async function uploadParts(path, blob, type, name, entry, finish, opts) {
    const total = Math.ceil(blob.size / CHUNK);
    if (total > MAX_PARTS) {
      finish();
      throw storageError({ message: 'That file is bigger than the storage of the project can ever hold (' + fmtSize(MAX_PARTS * CHUNK) + ').' });
    }
    const cut = path.lastIndexOf('/');
    const dir = cut === -1 ? '' : path.slice(0, cut + 1);
    const base = cut === -1 ? path : path.slice(cut + 1);
    const parts = [];
    const uploaded = [];
    for (let i = 0; i < total; i++) {
      if (entry.cancelled) {
        if (uploaded.length) await sb.storage.from(BUCKET).remove(uploaded).catch(() => {});
        finish();
        throw storageError({ message: 'The upload was cancelled.' });
      }
      const start = i * CHUNK;
      const piece = blob.slice(start, Math.min(blob.size, start + CHUNK));
      const partPath = dir + base + '.part' + String(i + 1).padStart(4, '0');
      const res = await sb.storage.from(BUCKET).upload(partPath, piece, {
        upsert: true, contentType: 'application/octet-stream', cacheControl: '3600'
      });
      if (res.error) {
        if (uploaded.length) await sb.storage.from(BUCKET).remove(uploaded).catch(() => {});
        finish();
        throw storageError(res.error);
      }
      parts.push(partPath);
      uploaded.push(partPath);
      if (opts.progress) {
        try { opts.progress(Math.min(blob.size, start + piece.size), blob.size); } catch (err) { /* display only */ }
      }
    }
    finish();
    return { url: null, path, name, size: blob.size, type, parts };
  }

  // Save a stored file to the student's device. A file that was sent in pieces
  // is fetched piece by piece, so memory stays small and the download resumes
  // from the piece that failed.
  async function saveFile(file, onProgress) {
    if (!file) return false;
    const parts = Array.isArray(file.parts) ? file.parts : null;
    if (file.url && !parts) { triggerDownload(downloadUrl(file.url, file.name), file.name); return true; }
    if (!parts || !parts.length) throw new Error('That file is no longer stored.');
    const pieces = [];
    let done = 0;
    for (let i = 0; i < parts.length; i++) {
      const res = await fetch(publicUrl(parts[i]), { cache: 'no-store' });
      if (!res.ok) throw new Error('Piece ' + (i + 1) + ' of ' + parts.length + ' could not be downloaded. Try again.');
      const piece = await res.blob();
      pieces.push(piece);
      done += piece.size;
      if (onProgress) { try { onProgress(done, file.size || done, i + 1, parts.length); } catch (err) { /* display only */ } }
    }
    const blob = new Blob(pieces, { type: file.type || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    triggerDownload(url, safeName(file.name || 'download'));
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return true;
  }

  // Remove a stored file, whether it is one object or a set of pieces.
  function deleteStored(file) {
    if (!file) return Promise.resolve();
    const paths = Array.isArray(file.parts) && file.parts.length ? file.parts.slice() : null;
    if (paths) return sb.storage.from(BUCKET).remove(paths).then(() => {}, () => {});
    if (!file.path) return Promise.resolve();     // an outside link owns its file
    return deleteFile(file.path);
  }

  const fmtSize = (n) => {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = Number(n) || 0, i = 0;
    while (v >= 1024 && i < units.length - 1) { v = v / 1024; i++; }
    return (i === 0 ? v : v.toFixed(v < 10 ? 1 : 0)) + ' ' + units[i];
  };
  function cancelUpload(key) { const e = uploads.get(key); if (e) e.cancelled = true; }
  function uploading(key) { return uploads.has(key); }
  function deleteFile(target) {
    const path = pathOf(target);
    if (!path || !sb) return Promise.resolve();
    return sb.storage.from(BUCKET).remove([path]).then(() => {}, () => {});
  }

  /* -------------------------------------------------------------------
   * Admin: wipe the cloud (the admin account itself stays)
   * ------------------------------------------------------------------- */
  async function deleteEvery(table, keep) {
    for (let page = 0; page < MAX_PAGES; page++) {
      let q = sb.from(table).select('*').range(page * PAGE, page * PAGE + PAGE - 1);
      if (keep) q = q.neq('id', keep);
      const { data, error } = await q;
      if (error) throw error;
      if (!data || !data.length) return;
      if (table === 'typing_status') {
        for (const r of data) await sb.from(table).delete().eq('room_id', r.room_id).eq('username', r.username);
      } else {
        const { error: del } = await sb.from(table).delete().in('id', data.map((r) => r.id));
        if (del) throw del;
      }
      if (data.length < PAGE) return;
    }
  }
  async function removeFolder(root) {
    const paths = [];
    const walk = async (dir, depth) => {
      if (depth > 8) return;
      const { data, error } = await sb.storage.from(BUCKET).list(dir, { limit: PAGE });
      if (error || !data) return;
      for (const entry of data) {
        const p = dir + '/' + entry.name;
        if (entry.id === null || entry.id === undefined) await walk(p, depth + 1);
        else paths.push(p);
      }
    };
    await walk(root, 0);
    for (let i = 0; i < paths.length; i += 100) await sb.storage.from(BUCKET).remove(paths.slice(i, i + 100));
  }
  async function resetEverything() {
    if (!started) return;
    await deleteEvery('games');
    await deleteEvery('messages');
    await deleteEvery('typing_status');
    await deleteEvery('profiles', myId());
    for (const root of ['media', 'chat', 'games']) await removeFolder(root);
    await refresh();
  }

  return {
    configured, hooks, init, ensureAdmin,
    authEmail, user, uid, live: liveNow, watchAuth, authReady, signIn, signUp, signOut, changePassword,
    isExternal, myName, providerEnabled, signInWithGoogle, sendEmailCode, verifyEmailCode, saveIdentity,
    directoryReady: () => usersOk, lastError: () => lastError,
    start, startOrders, stop, refresh,
    save, put, patch, atomic, markSeen, findAdminId, remove,
    setTyping, setPresence, isOnline, notify, markNotificationsRead, unreadNotifications, saveSettings,
    saveFile, deleteStored,
    upload, cancelUpload, uploading, deleteFile, downloadUrl, resetEverything, describe,
    client: () => sb                    // the same Supabase client, for Realtime broadcast
  };
})();
