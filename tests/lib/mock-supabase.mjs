// A small stand-in for Supabase, for the automated tests.
//
// It answers the parts of the API that SokoSkool uses, with the same shapes
// and error codes as the real service:
//   * Auth      /auth/v1/...          sign-up, sign-in, refresh, user, logout
//   * Database  /rest/v1/<table>      PostgREST-style select / insert / update / delete / upsert
//   * Storage   /storage/v1/...       upload, remove, list, public download
//   * Realtime  /realtime/v1/websocket  Phoenix channels: join, broadcast, postgres_changes
//
// Nothing here talks to the network, and no test ever touches the real project.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
export const SDK_FILE = path.resolve(HERE, '..', 'node_modules', '@supabase', 'supabase-js', 'dist', 'umd', 'supabase.js');
export const CDN_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
export const TEST_KEY = 'sb_publishable_test_key';
export const BUCKET = 'files';

const uuid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pgError(code, message, extra) {
  const err = new Error(message);
  err.status = 400;
  err.body = Object.assign({ code, message, details: null, hint: null }, extra || {});
  return err;
}

function makeSchema(options) {
  const id = options.idType === 'bigint'
    ? { type: 'bigint', default: () => nextBigInt() }
    : options.idType === 'text' ? { type: 'text', default: uuid } : { type: 'uuid', default: uuid };
  const ts = options.tsType === 'bigint' ? { type: 'bigint', default: () => Date.now() } : { type: 'timestamptz', default: nowIso };
  const text = { type: 'text' };
  const nullable = { type: 'text', nullable: true };
  const bigint = { type: 'bigint', nullable: true };
  const count = { type: 'bigint', default: () => 0 };
  const jsonb = { type: 'jsonb', nullable: true };
  const jsonList = { type: 'jsonb', default: () => [] };
  const uuidNull = { type: 'uuid', nullable: true };
  const boolOff = { type: 'bool', default: () => false };
  return {
    profiles: {
      pk: ['id'],
      columns: {
        id, username: text, full_name: text, avatar_url: nullable,
        class_name: { type: 'text', default: () => '' },
        verified: boolOff,
        following: jsonList,
        verification: { type: 'jsonb', default: () => ({}) },
        is_online: { type: 'bool', default: () => false },
        last_seen: { type: 'timestamptz', nullable: true }, created_at: ts
      }
    },
    games: {
      pk: ['id'],
      columns: {
        id, title: text, description: nullable, author_name: text, file_url: nullable, file_name: nullable,
        file_size: bigint, file_parts: jsonb, price: count, cover: nullable, folder_name: nullable, file_count: bigint,
        p2p: boolOff, peer_key: nullable,
        created_at: ts
      }
    },
    messages: {
      pk: ['id'],
      columns: {
        id, room_id: text, sender_name: text, receiver_name: text, content: nullable, file_url: nullable,
        file_name: nullable, file_size: bigint, file_parts: jsonb, seed_id: nullable,
        seen: { type: 'bool', default: () => false }, created_at: ts
      }
    },
    typing_status: { pk: ['room_id', 'username'], columns: { room_id: text, username: text, is_typing: { type: 'bool', default: () => false }, updated_at: { type: 'timestamptz', nullable: true } } },
    // Everything a student posts is a row, so every other student sees it.
    products: {
      pk: ['id'],
      columns: { id, seller_id: uuidNull, seller_name: text, title: text, price: count, discount: count, photo: nullable, photo_path: nullable, created_at: ts }
    },
    stories: {
      pk: ['id'],
      columns: { id, user_id: uuidNull, author_name: text, media: text, media_path: nullable, kind: { type: 'text', default: () => 'image' }, viewed_by: jsonList, created_at: ts }
    },
    shorts: {
      pk: ['id'],
      columns: { id, user_id: uuidNull, author_name: text, media: text, media_path: nullable, poster: nullable, caption: nullable, created_at: ts }
    },
    ratings: {
      pk: ['id'],
      columns: { id, seller_id: uuidNull, seller_name: nullable, rater_id: uuidNull, rater_name: text, stars: count, created_at: ts }
    },
    game_orders: {
      pk: ['id'],
      columns: {
        id, game_id: uuidNull, buyer_id: uuidNull, buyer_name: text, owner_id: uuidNull, owner_name: nullable,
        status: { type: 'text', default: () => 'pending' }, method: nullable, reference: nullable, note: nullable,
        game: { type: 'jsonb', default: () => ({}) }, decided_at: { type: 'timestamptz', nullable: true },
        updated_at: ts, created_at: ts
      }
    },
    likes: {
      pk: ['id'],
      columns: { id, target_type: text, target_id: { type: 'uuid', nullable: true }, user_id: uuidNull, user_name: text, created_at: ts }
    },
    comments: {
      pk: ['id'],
      columns: { id, target_type: text, target_id: { type: 'uuid', nullable: true }, user_id: uuidNull, user_name: text, text: text, created_at: ts }
    },
    notifications: {
      pk: ['id'],
      columns: {
        id, recipient_id: uuidNull, recipient_name: text, actor_name: nullable, type: { type: 'text', default: () => 'info' },
        text: text, target_type: nullable, target_id: uuidNull, read: boolOff, created_at: ts
      }
    },
    settings: { pk: ['key'], columns: { key: text, value: { type: 'jsonb', default: () => ({}) }, updated_at: ts } }
  };
}
let bigIntCounter = 1000;
function nextBigInt() { bigIntCounter += 1; return bigIntCounter; }

function checkType(def, value, col, table) {
  if (value === null || value === undefined) {
    if (def.nullable || def.default !== undefined) return null;
    throw pgError('23502', `null value in column "${col}" of relation "${table}" violates not-null constraint`);
  }
  switch (def.type) {
    case 'uuid':
      if (!UUID_RE.test(String(value))) throw pgError('22P02', `invalid input syntax for type uuid: "${value}"`);
      return String(value);
    case 'bigint':
      if (!/^-?\d+$/.test(String(value))) throw pgError('22P02', `invalid input syntax for type bigint: "${value}"`);
      return Number(value);
    case 'bool':
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === 'false') return value === 'true';
      throw pgError('22P02', `invalid input syntax for type boolean: "${value}"`);
    case 'timestamptz': {
      if (typeof value === 'number') return value;
      const n = Date.parse(String(value));
      if (!Number.isFinite(n)) throw pgError('22P02', `invalid input syntax for type timestamp with time zone: "${value}"`);
      return new Date(n).toISOString();
    }
    case 'jsonb':
      return value;                       // PostgREST returns jsonb as real JSON
    default:
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
}

/* ---------------------------------------------------------------------
 * Filters
 * ------------------------------------------------------------------- */
function splitTop(value) {
  const out = [];
  let depth = 0, quoted = false, cur = '';
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '(') depth++;
    if (!quoted && ch === ')') depth--;
    if (!quoted && depth === 0 && ch === ',') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur !== '') out.push(cur);
  return out;
}
const unquote = (v) => (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"' ? v.slice(1, -1).replace(/""/g, '"') : v);
function parseOne(expr) {
  const m = /^([a-zA-Z0-9_]+)\.(eq|neq|gt|gte|lt|lte|ilike|like|in|is)\.([\s\S]*)$/.exec(expr);
  if (!m) return null;
  let value = m[3];
  if (m[2] === 'in') value = splitTop(value.replace(/^\(|\)$/g, '')).map(unquote);
  else value = unquote(value);
  return { col: m[1], op: m[2], value };
}
function parseFilters(params) {
  const filters = [];
  for (const [key, value] of params.entries()) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    if (key === 'or' || key === 'and') { filters.push({ group: key, list: splitTop(value.replace(/^\(|\)$/g, '')).map(parseOne).filter(Boolean) }); continue; }
    const one = parseOne(key + '.' + value);
    filters.push(one || { col: key, op: 'eq', value });
  }
  return filters;
}
const likeToRegExp = (pattern, flags) => new RegExp('^' + String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', flags);
function matchOne(row, f) {
  const actual = row[f.col];
  switch (f.op) {
    case 'eq': return typeof actual === 'boolean' ? String(actual) === String(f.value) : String(actual) === String(f.value);
    case 'neq': return String(actual) !== String(f.value);
    case 'gt': return actual > f.value;
    case 'gte': return actual >= f.value;
    case 'lt': return actual < f.value;
    case 'lte': return actual <= f.value;
    case 'ilike': return likeToRegExp(f.value, 'i').test(String(actual == null ? '' : actual));
    case 'like': return likeToRegExp(f.value, '').test(String(actual == null ? '' : actual));
    case 'in': return f.value.some((v) => String(actual) === String(v));
    case 'is': return f.value === 'null' ? actual == null : String(actual) === String(f.value);
    default: return true;
  }
}
function matches(row, f) {
  if (f.group === 'or') return f.list.some((x) => matchOne(row, x));
  if (f.group === 'and') return f.list.every((x) => matchOne(row, x));
  return matchOne(row, f);
}
function parseOrder(value) {
  if (!value) return null;
  const [col, dir] = value.split('.');
  return (a, b) => {
    const x = a[col], y = b[col];
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x == null ? '' : x).localeCompare(String(y == null ? '' : y));
    return dir === 'desc' ? -c : c;
  };
}
function parseRange(header, params) {
  if (params.get('limit') != null) {
    const limit = Number(params.get('limit'));
    const offset = Number(params.get('offset') || 0);
    return [offset, offset + limit - 1];
  }
  if (!header) return null;
  const m = /^(?:bytes=)?(\d+)-(\d+)$/.exec(String(header).trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/* ---------------------------------------------------------------------
 * Server
 * ------------------------------------------------------------------- */
export async function startBackend(options = {}) {
  const schema = makeSchema(options);
  const tables = new Map(Object.keys(schema).map((t) => [t, []]));
  const users = new Map();                 // id -> user
  const sessions = new Map();              // access token -> user id
  const refreshTokens = new Map();         // refresh token -> user id
  const objects = new Map();               // path -> { body, type, created_at }
  const otps = new Map();                  // email -> code
  const links = new Map();                 // email -> the sign-in link in the message
  const connections = new Set();
  const log = [];
  const wsLog = [];
  const settings = { confirmEmail: !!options.confirmEmail, disableSignup: !!options.disableSignup };
  const allOps = ['select', 'insert', 'update', 'delete'];
  const SHARED = ['profiles', 'games', 'messages', 'typing_status', 'products', 'stories', 'shorts',
    'ratings', 'game_orders', 'likes', 'comments', 'notifications', 'settings'];
  const grants = { anon: { storage: [] }, authenticated: { storage: ['select', 'insert', 'update', 'delete'] } };
  SHARED.forEach((name) => { grants.anon[name] = []; grants.authenticated[name] = allOps.slice(); });
  if (options.grants) {
    for (const role of Object.keys(options.grants)) {
      for (const [name, ops] of Object.entries(options.grants[role])) grants[role][name] = ops.slice();
    }
  }
  const policy = options.policy || (() => true);       // ({ table, op, row, user }) -> boolean

  const userForToken = (token) => {
    const id = token ? sessions.get(token) : null;
    return id ? users.get(id) || null : null;
  };
  const publicUser = (u) => ({
    id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, email_confirmed_at: u.confirmed_at, phone: '',
    confirmed_at: u.confirmed_at, last_sign_in_at: u.last_sign_in_at, app_metadata: u.app_metadata || { provider: 'email', providers: ['email'] },
    user_metadata: u.user_metadata, identities: [], created_at: u.created_at, updated_at: u.updated_at, is_anonymous: false
  });
  const newUser = (email, password, meta, provider) => {
    const u = {
      id: uuid(), email, password: password == null ? null : String(password), confirmed_at: nowIso(),
      user_metadata: meta || {}, app_metadata: { provider: provider || 'email', providers: [provider || 'email'] },
      created_at: nowIso(), updated_at: nowIso(), last_sign_in_at: null
    };
    users.set(u.id, u);
    return u;
  };
  const newSession = (u) => {
    const access = 'at_' + crypto.randomBytes(18).toString('hex');
    const refresh = 'rt_' + crypto.randomBytes(18).toString('hex');
    sessions.set(access, u.id);
    refreshTokens.set(refresh, u.id);
    u.last_sign_in_at = nowIso();
    return { access_token: access, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: refresh, user: publicUser(u) };
  };
  const tokenFrom = (req) => {
    const auth = String(req.headers.authorization || '');
    return auth.startsWith('Bearer ') ? auth.slice(7) : '';
  };
  const roleOf = (req) => (userForToken(tokenFrom(req)) ? 'authenticated' : 'anon');
  const allowed = (table, op, row, user) => policy({ table, op, row, user });

  const send = (res, status, body, headers) => {
    const payload = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }, headers || {}));
    res.end(payload);
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
  const readJson = async (req) => {
    const raw = (await readBody(req)).toString('utf8');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (err) { throw pgError('22P02', 'invalid input syntax for type json'); }
  };
  const note = (req, status) => { log.push({ method: req.method, url: req.url, status }); if (log.length > 800) log.shift(); };

  /* ---------------- realtime ---------------- */
  const notify = (table, type, record, oldRecord) => {
    if (options.replication === false) return;        // the table is not in the realtime publication
    for (const conn of connections) {
      for (const [topic, join] of conn.joins) {
        const ids = [];
        (join.config.postgres_changes || []).forEach((b, i) => {
          const id = b.id != null ? b.id : i + 1;
          if (b.schema !== 'public' || b.table !== table) return;
          if (b.event && b.event !== '*' && b.event !== type) return;
          if (b.filter) {
            const m = /^([a-zA-Z0-9_]+)=eq\.(.*)$/.exec(b.filter);
            if (m && String((record || oldRecord || {})[m[1]]) !== m[2]) return;
          }
          const row = type === 'DELETE' ? oldRecord : record;
          if (!allowed(table, 'select', row, userForToken(join.token))) return;
          ids.push(id);
        });
        if (ids.length) {
          conn.send(null, null, topic, 'postgres_changes', {
            ids,
            data: { schema: 'public', table, commit_timestamp: nowIso(), type, record: type === 'DELETE' ? {} : record, old_record: oldRecord || {}, columns: [], errors: null }
          });
        }
      }
    }
  };

  // supabase-js sends user broadcasts as binary frames (kind 3):
  // kind, joinRef length, ref length, topic length, event length, meta length,
  // encoding (1 = JSON), then joinRef, ref, topic, event, meta and the payload.
  function decodeUserBroadcastPush(raw) {
    const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (b[0] !== 3) return null;
    const lens = [b[1], b[2], b[3], b[4], b[5]];
    let o = 7;
    const text = (n) => { const v = b.slice(o, o + n).toString('utf8'); o += n; return v; };
    const joinRef = text(lens[0]), ref = text(lens[1]), topic = text(lens[2]), userEvent = text(lens[3]);
    const meta = lens[4] ? JSON.parse(text(lens[4])) : null;
    const payload = b[6] === 1 ? JSON.parse(b.slice(o).toString('utf8')) : b.slice(o);
    return { join_ref: joinRef, ref, topic, event: 'broadcast', payload: { type: 'broadcast', event: userEvent, payload, meta } };
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

  /* ---------------- database ---------------- */
  const sendRows = (res, status, rows, wantsRows, single, range) => {
    if (!wantsRows) { res.writeHead(status === 200 ? 204 : status, { 'access-control-allow-origin': '*' }); res.end(); return; }
    if (single) {
      if (rows.length !== 1) return send(res, 406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: `The result contains ${rows.length} rows`, hint: null });
      return send(res, status, rows[0]);
    }
    const headers = {};
    if (range) headers['content-range'] = rows.length ? `${range[0]}-${range[0] + rows.length - 1}/${range[2]}` : `*/${range[2]}`;
    return send(res, status, rows, headers);
  };
  const rowFromInput = (table, input) => {
    const row = {};
    for (const [col, value] of Object.entries(input || {})) {
      const def = schema[table].columns[col];
      if (!def) throw pgError('PGRST204', `Could not find the '${col}' column of '${table}' in the schema cache`);
      row[col] = checkType(def, value, col, table);
    }
    return row;
  };
  const withDefaults = (table, row) => {
    for (const [col, def] of Object.entries(schema[table].columns)) {
      if (!(col in row) && def.default !== undefined) row[col] = typeof def.default === 'function' ? def.default() : def.default;
    }
    return row;
  };

  async function handleRest(req, res, url) {
    const table = decodeURIComponent(url.pathname.replace(/^\/rest\/v1\//, '')).replace(/\/$/, '');
    const def = schema[table];
    if (!def) return send(res, 404, { code: '42P01', message: `relation "public.${table}" does not exist`, details: null, hint: null });
    const user = userForToken(tokenFrom(req));
    const role = user ? 'authenticated' : 'anon';
    const op = { GET: 'select', HEAD: 'select', POST: 'insert', PATCH: 'update', DELETE: 'delete' }[req.method];
    if (!op) return send(res, 405, { message: 'Method not allowed' });
    if (!grants[role][table] || !grants[role][table].includes(op)) {
      return send(res, 401, { code: '42501', message: `permission denied for table ${table}`, details: null, hint: `Grant the required privileges to the current role with: GRANT ${op.toUpperCase()} ON public.${table} TO ${role};` });
    }
    const prefer = String(req.headers.prefer || '');
    const wantsRows = /return=representation/.test(prefer);
    const single = /vnd\.pgrst\.object\+json/.test(String(req.headers.accept || ''));
    const params = url.searchParams;
    const filters = parseFilters(params);
    const range = parseRange(req.headers.range, params);
    const order = parseOrder(params.get('order'));
    const rows = tables.get(table);

    if (op === 'select') {
      let out = rows.filter((r) => filters.every((f) => matches(r, f)) && allowed(table, 'select', r, user));
      if (order) out = out.slice().sort(order);
      const total = out.length;
      const from = range ? range[0] : 0;
      const to = range ? Math.min(range[1], total - 1) : total - 1;
      out = from <= to ? out.slice(from, to + 1) : [];
      if (req.method === 'HEAD') { res.writeHead(200, { 'content-range': `*/${total}` }); res.end(); return; }
      return sendRows(res, 200, out, true, single, [from, to, total]);
    }
    if (op === 'insert') {
      const items = Array.isArray(req._json) ? req._json : [req._json];
      const upsert = /resolution=merge-duplicates/.test(prefer);
      const onConflict = (params.get('on_conflict') || '').split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      for (const item of items) {
        const row = withDefaults(table, rowFromInput(table, item));
        if (!allowed(table, 'insert', row, user)) throw pgError('42501', `new row violates row-level security policy for table "${table}"`);
        if (upsert) {
          const key = onConflict.length ? onConflict : def.pk;
          if (!key.every((k) => def.pk.includes(k))) throw pgError('42P10', 'there is no unique or exclusion constraint matching the ON CONFLICT specification');
          const i = rows.findIndex((r) => key.every((k) => String(r[k]) === String(row[k])));
          if (i === -1) { rows.push(row); out.push(row); notify(table, 'INSERT', row); }
          else { Object.assign(rows[i], row); out.push(rows[i]); notify(table, 'UPDATE', rows[i]); }
        } else {
          if (def.pk.every((k) => row[k] != null) && rows.some((r) => def.pk.every((k) => String(r[k]) === String(row[k])))) {
            throw pgError('23505', `duplicate key value violates unique constraint "${table}_pkey"`);
          }
          rows.push(row); out.push(row); notify(table, 'INSERT', row);
        }
      }
      return sendRows(res, 201, out, wantsRows, single);
    }
    if (op === 'update') {
      if (!filters.length) throw pgError('21000', 'UPDATE requires a WHERE clause');
      const patch = rowFromInput(table, req._json);
      const out = [];
      for (const r of rows.slice()) {
        if (!filters.every((f) => matches(r, f))) continue;
        if (!allowed(table, 'update', r, user)) throw pgError('42501', `new row violates row-level security policy for table "${table}"`);
        Object.assign(r, patch);
        out.push(r);
        notify(table, 'UPDATE', r);
      }
      return sendRows(res, 200, out, wantsRows, single);
    }
    // delete
    const out = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (!filters.every((f) => matches(r, f))) continue;
      if (!allowed(table, 'delete', r, user)) throw pgError('42501', `new row violates row-level security policy for table "${table}"`);
      rows.splice(i, 1);
      out.push(r);
      const old = {};
      def.pk.forEach((k) => { old[k] = r[k]; });
      notify(table, 'DELETE', null, old);
    }
    return sendRows(res, 200, out.reverse(), wantsRows, single);
  }

  /* ---------------- auth ---------------- */
  async function handleAuth(req, res, url) {
    const route = url.pathname.replace(/^\/auth\/v1\//, '');
    const authError = (status, code, msg) => send(res, status, { code, error_code: code, msg, message: msg, error_description: msg });
    if (route === 'settings') return send(res, 200, { external: { email: true, google: options.google !== false, anonymous_users: false }, disable_signup: settings.disableSignup, mailer_autoconfirm: !settings.confirmEmail });
    // Google: the browser is sent to the provider and comes back with the tokens in the address.
    if (route === 'authorize' && req.method === 'GET') {
      const provider = url.searchParams.get('provider');
      if (provider !== 'google' || options.google === false) return authError(400, 'validation_failed', 'Unsupported provider: ' + provider);
      const redirectTo = url.searchParams.get('redirect_to') || '';
      if (String(req.headers['x-skip-browser-redirect'] || '') === 'true') {
        // The SDK first asks for the address to go to, then sends the browser there.
        const target = new URL('/auth/v1/authorize', 'http://127.0.0.1:' + server.address().port);
        target.searchParams.set('provider', provider);
        target.searchParams.set('redirect_to', redirectTo);
        if (url.searchParams.get('login_hint')) target.searchParams.set('login_hint', url.searchParams.get('login_hint'));
        return send(res, 200, { url: target.toString() });
      }
      const email = String(url.searchParams.get('login_hint') || options.googleEmail || 'google.student@gmail.com').toLowerCase();
      const u = [...users.values()].find((x) => x.email === email) ||
        newUser(email, null, { full_name: 'Google Student', avatar_url: null, email, email_verified: true }, 'google');
      const session = newSession(u);
      const hash = 'access_token=' + session.access_token + '&refresh_token=' + session.refresh_token + '&expires_in=3600&expires_at=' + session.expires_at + '&token_type=bearer';
      res.writeHead(302, { location: redirectTo + '#' + hash, 'access-control-allow-origin': '*' });
      res.end();
      return;
    }
    // A code by email: it is "sent" by storing it, and the link in the message is kept too.
    if (route === 'otp' && req.method === 'POST') {
      const body = req._json || {};
      const email = String(body.email || '').toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return authError(422, 'validation_failed', 'Unable to validate email address: invalid format');
      if (settings.disableSignup) return authError(422, 'signup_disabled', 'Signups not allowed for this instance');
      const u = [...users.values()].find((x) => x.email === email) || newUser(email, null, (body.data && typeof body.data === 'object') ? body.data : {}, 'email');
      const code = String(Math.floor(10000000 + Math.random() * 90000000));
      otps.set(email, code);
      const session = newSession(u);
      const hash = 'access_token=' + session.access_token + '&refresh_token=' + session.refresh_token + '&expires_in=3600&expires_at=' + session.expires_at + '&token_type=bearer';
      links.set(email, String(url.searchParams.get('redirect_to') || '') + '#' + hash);
      return send(res, 200, {});
    }
    if (route === 'verify' && req.method === 'POST') {
      const body = req._json || {};
      const email = String(body.email || '').toLowerCase();
      const token = String(body.token || '');
      if (!otps.has(email) || otps.get(email) !== token) return authError(403, 'otp_expired', 'Token has expired or is invalid');
      otps.delete(email);
      const u = [...users.values()].find((x) => x.email === email);
      if (!u) return authError(403, 'otp_expired', 'Token has expired or is invalid');
      return send(res, 200, newSession(u));
    }
    if (route === 'signup' && req.method === 'POST') {
      if (settings.disableSignup) return authError(422, 'signup_disabled', 'Signups not allowed for this instance');
      const body = req._json || {};
      const email = String(body.email || '').toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return authError(422, 'validation_failed', 'Unable to validate email address: invalid format');
      if (String(body.password || '').length < 6) return authError(422, 'weak_password', 'Password should be at least 6 characters.');
      if ([...users.values()].some((u) => u.email === email)) return authError(422, 'user_already_exists', 'User already registered');
      const u = newUser(email, body.password, (body.data && typeof body.data === 'object') ? body.data : {}, 'email');
      if (settings.confirmEmail) { u.confirmed_at = null; return send(res, 200, { user: publicUser(u), session: null }); }
      return send(res, 200, newSession(u));
    }
    if (route === 'token' && req.method === 'POST') {
      const grant = url.searchParams.get('grant_type');
      const body = req._json || {};
      if (grant === 'password') {
        const email = String(body.email || '').toLowerCase();
        const u = [...users.values()].find((x) => x.email === email);
        if (!u || u.password !== String(body.password || '')) return authError(400, 'invalid_credentials', 'Invalid login credentials');
        if (!u.confirmed_at) return authError(400, 'email_not_confirmed', 'Email not confirmed');
        return send(res, 200, newSession(u));
      }
      if (grant === 'refresh_token') {
        const id = refreshTokens.get(String(body.refresh_token || ''));
        const u = id ? users.get(id) : null;
        if (!u) return authError(400, 'invalid_grant', 'Invalid Refresh Token: Refresh Token Not Found');
        refreshTokens.delete(String(body.refresh_token));
        sessions.forEach((uid2, tok) => { if (uid2 === u.id && tok.startsWith('at_')) { /* keep other sessions */ } });
        return send(res, 200, newSession(u));
      }
      return authError(400, 'unsupported_grant_type', 'unsupported_grant_type');
    }
    if (route === 'user') {
      const u = userForToken(tokenFrom(req));
      if (!u) return authError(401, 'no_authorization', 'This endpoint requires a valid Bearer token');
      if (req.method === 'GET') return send(res, 200, publicUser(u));
      if (req.method === 'PUT') {
        const body = req._json || {};
        if (body.password != null) {
          if (String(body.password).length < 6) return authError(422, 'weak_password', 'Password should be at least 6 characters.');
          if (String(body.password) === u.password) return authError(422, 'same_password', 'New password should be different from the old password.');
          u.password = String(body.password);
        }
        if (body.data && typeof body.data === 'object') u.user_metadata = Object.assign({}, u.user_metadata, body.data);
        if (body.email && String(body.email).toLowerCase() !== u.email) u.email = String(body.email).toLowerCase();
        u.updated_at = nowIso();
        return send(res, 200, { user: publicUser(u) });
      }
    }
    if (route === 'logout' && req.method === 'POST') {
      const tok = tokenFrom(req);
      sessions.delete(tok);
      res.writeHead(204, { 'access-control-allow-origin': '*' });
      res.end();
      return;
    }
    return authError(404, 'not_found', 'Not found');
  }

  /* ---------------- storage ---------------- */
  const storageDenied = (res) => send(res, 403, { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy', code: '403' });
  async function handleStorage(req, res, url) {
    const rest = url.pathname.replace(/^\/storage\/v1\//, '');
    const role = roleOf(req);
    const can = (op) => (grants[role].storage || []).includes(op);
    const notFound = () => send(res, 400, { statusCode: '404', error: 'not_found', message: 'Object not found', code: 'NoSuchKey' });
    if (rest.startsWith('object/public/') || rest.startsWith('object/authenticated/')) {
      const m = /^object\/(public|authenticated)\/([^/]+)\/(.+)$/.exec(rest);
      if (!m || m[2] !== BUCKET) return send(res, 400, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found', code: 'NoSuchBucket' });
      const obj = objects.get(decodeURIComponent(m[3]));
      if (!obj) return notFound();
      const headers = { 'content-type': obj.type, 'content-length': String(obj.body.length), 'access-control-allow-origin': '*', 'cache-control': 'max-age=3600', 'etag': '"' + obj.etag + '"' };
      const dl = url.searchParams.get('download');
      if (dl != null) headers['content-disposition'] = 'attachment; filename="' + String(dl).replace(/["\\\r\n]/g, '_') + '"';
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : obj.body);
      return;
    }
    if (rest.startsWith('object/list/')) {
      if (!can('select')) return storageDenied(res);
      const bucket = rest.slice('object/list/'.length);
      if (bucket !== BUCKET) return send(res, 400, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found', code: 'NoSuchBucket' });
      const body = req._json || {};
      const prefix = String(body.prefix || '').replace(/^\/+|\/+$/g, '');
      const limit = Number(body.limit || 100);
      const names = new Map();
      for (const [p, obj] of objects) {
        if (prefix && !p.startsWith(prefix + '/')) continue;
        const tail = prefix ? p.slice(prefix.length + 1) : p;
        const slash = tail.indexOf('/');
        if (slash === -1) names.set(tail, { name: tail, id: obj.id, updated_at: obj.created_at, created_at: obj.created_at, last_accessed_at: obj.created_at, metadata: { eTag: obj.etag, size: obj.body.length, mimetype: obj.type, cacheControl: '3600' } });
        else names.set(tail.slice(0, slash), { name: tail.slice(0, slash), id: null, updated_at: obj.created_at, created_at: obj.created_at, last_accessed_at: obj.created_at, metadata: null });
      }
      return send(res, 200, [...names.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit));
    }
    if (rest.startsWith('object/')) {
      const m = /^object\/([^/]+)(?:\/(.+))?$/.exec(rest);
      if (!m || m[1] !== BUCKET) return send(res, 400, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found', code: 'NoSuchBucket' });
      const objectPath = m[2] ? decodeURIComponent(m[2]) : '';
      if (req.method === 'POST' || req.method === 'PUT') {
        if (!objectPath) return send(res, 400, { statusCode: '400', error: 'InvalidRequest', message: 'Missing object path' });
        const exists = objects.has(objectPath);
        if (!can(exists ? 'update' : 'insert')) return storageDenied(res);
        if (exists && String(req.headers['x-upsert'] || 'false') !== 'true') return send(res, 400, { statusCode: '400', error: 'Duplicate', message: 'The resource already exists', code: '409' });
        let body = req._raw, type = String(req.headers['content-type'] || 'application/octet-stream');
        if (/^multipart\/form-data/i.test(type)) {
          const form = await new Response(req._raw, { headers: { 'content-type': type } }).formData();
          let file = null;
          for (const [k, v] of form.entries()) { if (typeof v !== 'string') { file = v; break; } }
          if (!file) return send(res, 400, { statusCode: '400', error: 'InvalidRequest', message: 'No file in the upload' });
          body = Buffer.from(await file.arrayBuffer());
          type = file.type || 'application/octet-stream';
        }
        const obj = { id: uuid(), body, type, created_at: nowIso(), etag: crypto.createHash('md5').update(body).digest('hex') };
        objects.set(objectPath, obj);
        return send(res, 200, { Id: obj.id, Key: BUCKET + '/' + objectPath });
      }
      if (req.method === 'DELETE') {
        if (!can('delete')) return storageDenied(res);
        const prefixes = (req._json && req._json.prefixes) || [];
        const out = [];
        for (const p of prefixes) { if (objects.delete(String(p))) out.push({ name: String(p) }); }
        return send(res, 200, out);
      }
    }
    if (rest === 'bucket' && req.method === 'GET') return send(res, 200, [{ id: BUCKET, name: BUCKET, public: true, created_at: nowIso(), updated_at: nowIso() }]);
    return send(res, 404, { statusCode: '404', error: 'not_found', message: 'Not found' });
  }

  /* ---------------- http ---------------- */
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }); res.end(); return; }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
          .replace(/window\.SOKOSKOOL_CONFIG = \{[\s\S]*?\};/, 'window.SOKOSKOOL_CONFIG = ' + JSON.stringify({ SUPABASE_URL: 'http://127.0.0.1:' + server.address().port, SUPABASE_KEY: TEST_KEY }) + ';');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        note(req, 200);
        return;
      }
      const isPublicFile = /^\/storage\/v1\/object\/public\//.test(url.pathname) || url.pathname === '/auth/v1/authorize';
      if (!req.headers.apikey && !isPublicFile) { send(res, 401, { message: 'No API key found in request' }); note(req, 401); return; }
      req._raw = await readBody(req);
      const ct = String(req.headers['content-type'] || '');
      req._json = ct.includes('application/json') && req._raw.length ? JSON.parse(req._raw.toString('utf8')) : null;
      if (url.pathname.startsWith('/auth/v1/')) await handleAuth(req, res, url);
      else if (url.pathname.startsWith('/rest/v1/')) await handleRest(req, res, url);
      else if (url.pathname.startsWith('/storage/v1/')) await handleStorage(req, res, url);
      else send(res, 404, { message: 'Not found' });
      note(req, res.statusCode);
    } catch (err) {
      const status = err.status || 500;
      send(res, status, err.body || { message: String(err && err.message) });
      note(req, status);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/realtime/v1/websocket' || !url.searchParams.get('apikey')) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const vsn = url.searchParams.get('vsn') || '1.0.0';
      const conn = {
        ws, vsn, joins: new Map(),
        send(joinRef, ref, topic, event, payload) {
          if (ws.readyState !== 1) return;
          if (event === 'postgres_changes' || event === 'broadcast') wsLog.push('out ' + event + ' ' + topic + ' ' + JSON.stringify(payload).slice(0, 220));
          const msg = vsn === '2.0.0' ? [joinRef, ref, topic, event, payload] : { join_ref: joinRef, ref, topic, event, payload };
          ws.send(JSON.stringify(msg));
        }
      };
      connections.add(conn);
      ws.on('message', (raw, isBinary) => {
        let m;
        try { m = isBinary ? decodeUserBroadcastPush(raw) : JSON.parse(String(raw)); } catch (err) { return; }
        if (!m) return;
        const [joinRef, ref, topic, event, payload] = Array.isArray(m) ? m : [m.join_ref, m.ref, m.topic, m.event, m.payload];
        wsLog.push('in ' + String(event) + ' ' + topic + ' ' + JSON.stringify(payload).slice(0, 200));
        const p = payload || {};
        if (event === 'phx_join') {
          const config = p.config || {};
          conn.joins.set(topic, { joinRef, config, token: p.access_token || '' });
          const changes = (config.postgres_changes || []).map((b, i) => ({ id: b.id != null ? b.id : i + 1, event: b.event, schema: b.schema, table: b.table, filter: b.filter }));
          conn.send(joinRef, ref, topic, 'phx_reply', { status: 'ok', response: { postgres_changes: changes } });
        } else if (event === 'heartbeat') {
          conn.send(null, ref, topic, 'phx_reply', { status: 'ok', response: {} });
        } else if (event === 'access_token') {
          const join = conn.joins.get(topic);
          if (join) join.token = p.access_token || '';
          conn.send(joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} });
        } else if (event === 'broadcast') {
          wsLog.push('recv ' + topic + ' ' + (p && p.event) + ' ' + JSON.stringify(p && p.payload));
          const join = conn.joins.get(topic);
          const self = !!(join && join.config.broadcast && join.config.broadcast.self);
          for (const other of connections) {
            if (other === conn && !self) continue;
            if (!other.joins.has(topic)) continue;
            other.send(null, null, topic, 'broadcast', p);
          }
          conn.send(joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} });
        } else if (event === 'phx_leave') {
          conn.joins.delete(topic);
          conn.send(joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} });
        }
      });
      ws.on('close', () => connections.delete(conn));
      ws.on('error', () => connections.delete(conn));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  return {
    url: 'http://127.0.0.1:' + port,
    page: (query = '?debug=1&pickers=input') => 'http://127.0.0.1:' + port + '/index.html' + query,
    tables, users, sessions, objects, otps, links, log, wsLog, settings, grants,
    table: (name) => tables.get(name),
    reset() {
      tables.forEach((rows) => { rows.length = 0; });
      users.clear(); sessions.clear(); refreshTokens.clear(); objects.clear(); otps.clear(); links.clear(); log.length = 0;
    },
    close: () => new Promise((resolve) => {
      connections.forEach((c) => { try { c.ws.close(); } catch (err) { /* gone */ } });
      wss.close(() => server.close(() => resolve()));
    })
  };
}
