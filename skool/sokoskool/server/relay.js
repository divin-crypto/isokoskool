#!/usr/bin/env node
/* =====================================================================
   SokoSkool — signaling relay.

   A tiny, dependency-free server that does three things:

     1. Serves index.html, so other devices can open the app.
     2. Introduces two browsers to each other over a WebSocket:
        who is online, WebRTC offers/answers/ICE, typing notices,
        delivery / seen receipts, and small inbox messages that wait
        here until the recipient comes online.
     3. Keeps "server copies": a file or a game folder that an owner
        uploaded once, so others can download it later even while the
        owner is offline.

   A direct transfer never passes through this process: those bytes travel
   straight between two browsers over WebRTC. Only copies that someone
   chose to keep on the server are stored, in the data folder.

   Run:   node server/relay.js            (http://localhost:8080)
          node server/relay.js --port 9000
          node server/relay.js --cert cert.pem --key key.pem   (HTTPS/WSS)
          node server/relay.js --data /var/data --max-copy-mb 1024

   Needs Node 18 or newer. No npm install.
   ===================================================================== */
'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

/* ---- options ---- */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port || process.env.PORT || 8080);
const HOST = String(args.host || process.env.HOST || '0.0.0.0');
const QUIET = !!args.quiet;
const ROOT = path.resolve(__dirname, '..');
const INDEX_FILE = path.join(ROOT, 'index.html');

/* ---- limits ---- */
const MAX_MESSAGE = 256 * 1024;        // biggest single WebSocket message (bytes)
const MAX_MAIL = 64 * 1024;            // biggest inbox message (a card, never a file)
const MAX_MAIL_PER_USER = 500;         // queued while the recipient is offline
const MAIL_TTL = 7 * 24 * 3600 * 1000; // undelivered messages expire after 7 days
const RATE_PER_SEC = 150;              // messages per second, per connection
const RATE_BURST = 400;
const PING_EVERY = 20000;
const DEAD_AFTER = 60000;
const MAX_BUFFERED = 4 * 1024 * 1024; // drop a connection that reads too slowly
const ADMIN_ID = 'u_admin';           // the app's permanent admin account
const MAX_RECEIPTS_PER_USER = 2000;

/* ---- server copies ---- */
const MB = 1024 * 1024;
const DATA_DIR = path.resolve(String(args.data || process.env.SOKOSKOOL_DATA || path.join(ROOT, 'data')));
const BLOB_DIR = path.join(DATA_DIR, 'blobs');
const CATALOGUE_FILE = path.join(DATA_DIR, 'catalogue.json');
const MAX_COPY_BYTES = Math.round(Number(args['max-copy-mb'] || process.env.MAX_COPY_MB || 512) * MB);
const MAX_USER_BYTES = Math.round(Number(args['max-user-mb'] || process.env.MAX_USER_MB || 1024) * MB);
const MAX_TOTAL_BYTES = Math.round(Number(args['max-total-mb'] || process.env.MAX_TOTAL_MB || 4096) * MB);
const KEEP_DAYS = Number(args['keep-days'] || process.env.KEEP_DAYS || 14);
const KEEP_MS = KEEP_DAYS * 24 * 3600 * 1000;
const MAX_COPY_FILES = 20000;
const MAX_COPY_PATH = 400;
const PENDING_TTL = 3600 * 1000;     // an upload that was never finished is removed after an hour
const MAX_PENDING_PER_USER = 3;
const CORS_ORIGIN = String(args.cors || process.env.CORS_ORIGIN || '');   // only when the page is hosted elsewhere

/* ---- state ---- */
// userId -> { id, profile, sockets:Set<conn>, mail:Map<id,{msg,at}>, receipts:Map<id,{from,id,kind,at}> }
const users = new Map();
const conns = new Set();
let peakOnline = 0;
// copyId -> { id, kind, ownerId, gameId, name, mime, folder, total, files:[{path,size}], game, owner, state, at, expiresAt, replaces }
const copies = new Map();
let saveTimer = null;

const log = (...a) => { if (!QUIET) console.log(new Date().toLocaleTimeString(), ...a); };
const onlineIds = () => Array.from(users.values()).filter((u) => u.sockets.size).map((u) => u.id);

/* =====================================================================
   WebSocket framing (RFC 6455, text frames only)
   ===================================================================== */
function sendFrame(conn, opcode, payload) {
  if (conn.closed || conn.socket.destroyed) return false;
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.allocUnsafe(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.allocUnsafe(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.allocUnsafe(10); head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
  head[0] = 0x80 | opcode;
  try { conn.socket.write(Buffer.concat([head, payload])); } catch (err) { return false; }
  if (conn.socket.writableLength > MAX_BUFFERED) { closeConn(conn, 1008, 'too slow'); return false; }
  return true;
}
const send = (conn, obj) => sendFrame(conn, 0x1, Buffer.from(JSON.stringify(obj), 'utf8'));

function closeConn(conn, code, reason) {
  if (conn.closed) return;
  conn.closed = true;
  const why = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
  const payload = Buffer.allocUnsafe(2 + why.length);
  payload.writeUInt16BE(code, 0);
  why.copy(payload, 2);
  try { sendFrame(conn, 0x8, payload); conn.socket.end(); } catch (err) { /* already gone */ }
  cleanup(conn);
}

function parseFrames(conn) {
  for (;;) {
    const buf = conn.buf;
    if (buf.length < 2) return;
    if (buf[0] & 0x70) throw new Error('reserved bits');
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    if (!(buf[1] & 0x80)) throw new Error('client frames must be masked');
    let len = buf[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < 4) return;
      len = buf.readUInt16BE(2); off = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      if (buf.readUInt32BE(2) !== 0) throw new Error('frame too large');
      len = buf.readUInt32BE(6); off = 10;
    }
    if (len > MAX_MESSAGE) throw new Error('frame too large');
    if (buf.length < off + 4 + len) return;
    const mask = buf.subarray(off, off + 4);
    off += 4;
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) payload[i] = buf[off + i] ^ mask[i & 3];
    conn.buf = buf.subarray(off + len);
    onFrame(conn, fin, opcode, payload);
    if (conn.closed) return;
  }
}

function onFrame(conn, fin, opcode, payload) {
  switch (opcode) {
    case 0x8: {                                   // close
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      closeConn(conn, code === 1005 || code === 1006 ? 1000 : code, '');
      return;
    }
    case 0x9: sendFrame(conn, 0xA, payload.subarray(0, 125)); return;   // ping -> pong
    case 0xA: return;                             // pong
    case 0x1: case 0x0: break;
    default: throw new Error('binary frames are not used');
  }
  if (opcode === 0x1) {
    if (conn.frag) throw new Error('unexpected text frame');
    conn.frag = [payload];
    conn.fragLen = payload.length;
  } else {
    if (!conn.frag) throw new Error('continuation without start');
    conn.fragLen += payload.length;
    if (conn.fragLen > MAX_MESSAGE) throw new Error('message too large');
    conn.frag.push(payload);
  }
  if (!fin) return;
  const text = Buffer.concat(conn.frag).toString('utf8');
  conn.frag = null;
  conn.fragLen = 0;
  onMessage(conn, text);
}

function onData(conn, chunk) {
  conn.lastSeen = Date.now();
  conn.buf = conn.buf.length ? Buffer.concat([conn.buf, chunk]) : chunk;
  if (conn.buf.length > MAX_MESSAGE + 65536) { closeConn(conn, 1009, 'too large'); return; }
  try { parseFrames(conn); } catch (err) { closeConn(conn, 1002, err.message); }
}

function onUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const url = (req.url || '').split('?')[0];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || url !== '/ws') {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return;
  }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n' +
    'X-Content-Type-Options: nosniff\r\n\r\n'
  );
  socket.setNoDelay(true);
  const conn = {
    socket, buf: Buffer.alloc(0), frag: null, fragLen: 0,
    userId: null, closed: false, lastSeen: Date.now(),
    tokens: RATE_BURST, refilledAt: Date.now(), remote: socket.remoteAddress
  };
  conns.add(conn);
  socket.on('data', (chunk) => onData(conn, chunk));
  socket.on('close', () => cleanup(conn));
  socket.on('error', () => cleanup(conn));
  socket.setTimeout(0);
}

/* =====================================================================
   Application protocol
   ===================================================================== */
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0);
const ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

function cleanProfile(p) {
  if (!p || typeof p !== 'object') return null;
  // "games" is a catalogue only: folder names and sizes, never file content.
  const games = Array.isArray(p.games) ? p.games.slice(0, 20).map((g) => {
    if (!g || typeof g !== 'object' || typeof g.id !== 'string') return null;
    return {
      id: str(g.id, 80), title: str(g.title, 80), folderName: str(g.folderName, 200),
      fileCount: Math.max(1, Math.round(num(g.fileCount))), size: num(g.size), price: num(g.price), desc: str(g.desc, 300)
    };
  }).filter(Boolean) : [];
  return {
    id: str(p.id, 80),
    fullName: str(p.fullName, 60),
    className: str(p.className, 30),
    verified: !!p.verified,
    avatar: typeof p.avatar === 'string' && p.avatar.length < 60000 ? p.avatar : null,
    games
  };
}

// Only the fields an inbox message really has; the sender is always the socket's user.
function cleanMail(m, from, to) {
  if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id || m.id.length > 80) return null;
  const out = {
    id: m.id, from, to,
    type: m.type === 'file' ? 'file' : m.type === 'order' ? 'order' : 'text',
    text: str(m.text, 4000),
    createdAt: num(m.createdAt) || Date.now(),
    updatedAt: num(m.updatedAt) || Date.now(),
    read: false
  };
  if (out.type === 'order') {
    // A game payment. Only the buyer may open one, and only the admin may decide it.
    const o = m.order && typeof m.order === 'object' ? m.order : null;
    if (!o || typeof o.id !== 'string' || !o.id || !o.buyerId) return null;
    const decided = from === ADMIN_ID && (o.status === 'approved' || o.status === 'rejected');
    const g = o.game && typeof o.game === 'object' ? o.game : {};
    out.order = {
      id: str(o.id, 80),
      gameId: str(o.gameId, 80),
      buyerId: from === ADMIN_ID ? str(o.buyerId, 80) : from,
      ownerId: str(o.ownerId, 80),
      status: decided ? o.status : 'pending',
      method: str(o.method, 40),
      reference: str(o.reference, 60),
      note: str(o.note, 160),
      createdAt: num(o.createdAt) || Date.now(),
      decidedAt: decided ? num(o.decidedAt) || Date.now() : 0,
      updatedAt: num(o.updatedAt) || Date.now(),
      game: { title: str(g.title, 80), folderName: str(g.folderName, 200), fileCount: Math.max(1, Math.round(num(g.fileCount))), size: num(g.size), price: num(g.price) }
    };
    return JSON.stringify(out).length <= MAX_MAIL ? out : null;
  }
  if (out.type === 'file') {
    const f = m.file && typeof m.file === 'object' ? m.file : {};
    out.file = { name: str(f.name, 200) || 'file', size: num(f.size), mime: str(f.mime, 100), folder: !!f.folder, count: Math.max(1, Math.round(num(f.count))) };
    out.tid = str(m.tid, 80) || null;
    out.status = str(m.status, 20) || 'offered';
    out.kind = m.kind === 'game' ? 'game' : 'file';
    out.gameId = str(m.gameId, 80) || null;
    out.request = !!m.request;
    if (typeof m.error === 'string') out.error = m.error.slice(0, 300);
    if (typeof m.savedAs === 'string') out.savedAs = m.savedAs.slice(0, 120);
    if (typeof m.duration === 'number') out.duration = num(m.duration);
    // The file itself is not in the card: only the address of its copy on this server.
    if (m.copy && typeof m.copy === 'object' && typeof m.copy.id === 'string' && /^[a-f0-9]{16,64}$/.test(m.copy.id)) {
      out.copy = { id: m.copy.id, expiresAt: num(m.copy.expiresAt) };
    }
  }
  return JSON.stringify(out).length <= MAX_MAIL ? out : null;
}

function spend(conn) {
  const now = Date.now();
  conn.tokens = Math.min(RATE_BURST, conn.tokens + (now - conn.refilledAt) / 1000 * RATE_PER_SEC);
  conn.refilledAt = now;
  if (conn.tokens < 1) { closeConn(conn, 1008, 'too many messages'); return false; }
  conn.tokens -= 1;
  return true;
}

function deliver(user, obj) {
  let sent = 0;
  user.sockets.forEach((c) => { if (send(c, obj)) sent++; });
  return sent;
}

function broadcast(exceptUserId, obj) {
  users.forEach((u) => { if (u.id !== exceptUserId && u.sockets.size) deliver(u, obj); });
}

function detach(conn) {
  const id = conn.userId;
  if (!id) return;
  conn.userId = null;
  const u = users.get(id);
  if (!u) return;
  u.sockets.delete(conn);
  if (!u.sockets.size) {
    broadcast(id, { t: 'presence', userId: id, online: false });
    log('- ' + id + ' left (' + onlineIds().length + ' online)');
  }
}

function cleanup(conn) {
  if (conn.done) return;
  conn.done = true;
  conn.closed = true;
  conns.delete(conn);
  detach(conn);
  try { conn.socket.destroy(); } catch (err) { /* already gone */ }
}

function onMessage(conn, text) {
  if (!spend(conn)) return;
  let m;
  try { m = JSON.parse(text); } catch (err) { return; }
  if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;

  if (m.t === 'hello') {
    const id = typeof m.userId === 'string' && ID_RE.test(m.userId) ? m.userId : null;
    if (!id) { closeConn(conn, 1008, 'bad user id'); return; }
    if (conn.userId) detach(conn);
    let u = users.get(id);
    if (!u) { u = { id, profile: null, sockets: new Set(), mail: new Map(), receipts: new Map() }; users.set(id, u); }
    u.sockets.add(conn);
    conn.userId = id;
    const profile = cleanProfile(m.profile);
    if (profile) { profile.id = id; u.profile = profile; }
    send(conn, {
      t: 'welcome',
      users: Array.from(users.values()).filter((x) => x.id !== id && x.profile).map((x) => x.profile),
      online: onlineIds().filter((x) => x !== id),
      mail: Array.from(u.mail.values()).map((x) => x.msg),
      receipts: Array.from(u.receipts.values()).map((r) => ({ from: r.from, ids: [r.id], kind: r.kind }))
    });
    broadcast(id, { t: 'presence', userId: id, online: true, profile: u.profile });
    const n = onlineIds().length;
    if (n > peakOnline) peakOnline = n;
    log('+ ' + id + ' joined (' + n + ' online, ' + conn.remote + ')');
    return;
  }

  const me = conn.userId;
  if (!me) return;                       // everything else needs a hello first
  const u = users.get(me);

  switch (m.t) {
    case 'signal': {                     // WebRTC offer / answer / ICE / pause / cancel
      const to = typeof m.to === 'string' ? m.to : null;
      if (!to || to === me || !m.data) return;
      const target = users.get(to);
      if (target) deliver(target, { t: 'signal', from: me, data: m.data });
      return;
    }
    case 'mail': {                       // a text message or a file card
      const to = typeof m.to === 'string' ? m.to : null;
      if (!to || to === me) return;
      const msg = cleanMail(m.msg, me, to);
      if (!msg) return;
      let target = users.get(to);
      if (!target && to === ADMIN_ID) {
        // The admin may not have opened the app on this server yet: keep the
        // payment waiting for them instead of losing it.
        target = { id: ADMIN_ID, profile: null, sockets: new Set(), mail: new Map(), receipts: new Map() };
        users.set(ADMIN_ID, target);
      }
      if (!target) { send(conn, { t: 'undeliverable', to }); return; }
      const queued = target.mail.get(msg.id);
      if (!queued) {
        if (target.mail.size >= MAX_MAIL_PER_USER) {
          const oldest = target.mail.keys().next().value;   // Map keeps insertion order
          target.mail.delete(oldest);
        }
        target.mail.set(msg.id, { msg, at: Date.now() });
      } else if ((msg.updatedAt || 0) >= (queued.msg.updatedAt || 0)) {
        target.mail.set(msg.id, { msg, at: Date.now() });   // a newer version of the same card
      }
      if (!deliver(target, { t: 'mail', msg })) send(conn, { t: 'undeliverable', to });
      return;
    }
    case 'mail-ack': {                   // the recipient stored it: stop keeping a copy
      if (u && Array.isArray(m.ids)) m.ids.forEach((id) => { if (typeof id === 'string') u.mail.delete(id); });
      return;
    }
    case 'typing': {                     // "… is typing": live only, never stored
      const to = typeof m.to === 'string' ? m.to : null;
      if (!to || to === me) return;
      const target = users.get(to);
      if (target) deliver(target, { t: 'typing', from: me, on: !!m.on });
      return;
    }
    case 'receipt': {                    // "delivered" / "seen" for messages the other student sent
      const to = typeof m.to === 'string' ? m.to : null;
      if (!to || to === me || !Array.isArray(m.ids)) return;
      const ids = m.ids.filter((id) => typeof id === 'string' && id && id.length <= 80).slice(0, 200);
      if (!ids.length) return;
      const kind = m.kind === 'seen' ? 'seen' : 'delivered';
      const target = users.get(to);
      if (!target) return;               // that account was never seen here: nothing to report to
      if (!target.sockets.size) {
        ids.forEach((id) => {
          const had = target.receipts.get(id);
          if (had && had.kind === 'seen') return;            // "seen" is the last word on a message
          if (!had && target.receipts.size >= MAX_RECEIPTS_PER_USER) target.receipts.delete(target.receipts.keys().next().value);
          target.receipts.set(id, { from: me, id, kind, at: Date.now() });
        });
      }
      deliver(target, { t: 'receipt', from: me, ids, kind });
      return;
    }
    case 'receipt-ack': {                // the sender stored them: stop keeping a copy
      if (u && Array.isArray(m.ids)) m.ids.forEach((id) => { if (typeof id === 'string') u.receipts.delete(id); });
      return;
    }
    case 'profile': {                    // name, class or badge changed
      const profile = cleanProfile(m.profile);
      if (!profile || !u) return;
      profile.id = me;
      u.profile = profile;
      broadcast(me, { t: 'presence', userId: me, online: true, profile });
      return;
    }
    default: return;
  }
}

/* ---- housekeeping ---- */
setInterval(() => {
  const now = Date.now();
  users.forEach((u) => {
    u.mail.forEach((entry, id) => { if (now - entry.at > MAIL_TTL) u.mail.delete(id); });
    u.receipts.forEach((r, id) => { if (now - r.at > MAIL_TTL) u.receipts.delete(id); });
    if (!u.sockets.size && !u.mail.size && !u.receipts.size) users.delete(u.id);
  });
  conns.forEach((c) => {
    if (now - c.lastSeen > DEAD_AFTER) { closeConn(c, 1001, 'timeout'); return; }
    if (now - c.lastSeen > PING_EVERY) sendFrame(c, 0x9, Buffer.alloc(0));
  });
}, PING_EVERY).unref();

/* =====================================================================
   Server copies: a file or a game folder that can be downloaded while
   its owner is offline. Stored as data/blobs/<copyId>/<n>.bin plus one
   small JSON file that lists them.
   ===================================================================== */
const copyDir = (id) => path.join(BLOB_DIR, id);
const blobPath = (id, i) => path.join(copyDir(id), i + '.bin');
const mb = (bytes) => (bytes >= 1024 * MB ? (bytes / (1024 * MB)).toFixed(1) + ' GB' : Math.round(bytes / MB) + ' MB');
const limits = () => ({ maxCopyBytes: MAX_COPY_BYTES, maxUserBytes: MAX_USER_BYTES, maxTotalBytes: MAX_TOTAL_BYTES, keepDays: KEEP_DAYS, maxFiles: MAX_COPY_FILES });
const allBytes = () => { let n = 0; copies.forEach((c) => { n += c.total; }); return n; };
const ownerBytes = (ownerId) => { let n = 0; copies.forEach((c) => { if (c.ownerId === ownerId) n += c.total; }); return n; };
const publicCopy = (c) => ({ id: c.id, kind: c.kind, gameId: c.gameId, ownerId: c.ownerId, owner: c.owner, name: c.name, mime: c.mime, folder: c.folder, total: c.total, files: c.files, game: c.game, at: c.at, expiresAt: c.expiresAt });
const catalogueEntry = (c) => ({ id: c.id, gameId: c.gameId, ownerId: c.ownerId, owner: c.owner, name: c.name, folder: c.folder, total: c.total, at: c.at, expiresAt: c.expiresAt, game: c.game });

function saveCatalogue() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const data = JSON.stringify({ version: 1, copies: Array.from(copies.values()) });
    const tmp = CATALOGUE_FILE + '.tmp';
    fs.mkdir(DATA_DIR, { recursive: true }, () => {
      fs.writeFile(tmp, data, (err) => { if (!err) fs.rename(tmp, CATALOGUE_FILE, () => {}); });
    });
  }, 300);
  if (saveTimer.unref) saveTimer.unref();
}

function dropCopy(id) {
  if (!copies.has(id)) return;
  copies.delete(id);
  fs.rm(copyDir(id), { recursive: true, force: true }, () => {});
  saveCatalogue();
}

function loadCatalogue() {
  let data;
  try { data = JSON.parse(fs.readFileSync(CATALOGUE_FILE, 'utf8')); } catch (err) { return; }
  const list = data && Array.isArray(data.copies) ? data.copies : [];
  const now = Date.now();
  list.forEach((c) => {
    if (!c || typeof c.id !== 'string' || !/^[a-f0-9]{16,64}$/.test(c.id) || !Array.isArray(c.files) || !c.files.length) return;
    // every file has to be there, with the size it was announced with
    for (let i = 0; i < c.files.length; i++) {
      try { if (fs.statSync(blobPath(c.id, i)).size !== c.files[i].size) return; } catch (err) { return; }
    }
    if ((c.state === 'ready' && c.expiresAt <= now) || (c.state !== 'ready' && now - c.at > PENDING_TTL)) return;
    copies.set(c.id, c);
  });
  // files of copies that are no longer listed are removed
  try {
    fs.readdirSync(BLOB_DIR).forEach((name) => { if (!copies.has(name)) fs.rm(path.join(BLOB_DIR, name), { recursive: true, force: true }, () => {}); });
  } catch (err) { /* nothing stored yet */ }
  saveCatalogue();
}

// Turn what a client announced into a copy record (still waiting for its files).
function cleanCopy(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.files) || !body.files.length || body.files.length > MAX_COPY_FILES) return null;
  const ownerId = typeof body.ownerId === 'string' && ID_RE.test(body.ownerId) ? body.ownerId : null;
  if (!ownerId) return null;
  const kind = body.kind === 'game' ? 'game' : 'file';
  const gameId = kind === 'game' && typeof body.gameId === 'string' && ID_RE.test(body.gameId) ? body.gameId : null;
  if (kind === 'game' && !gameId) return null;
  const files = [];
  let total = 0;
  for (const f of body.files) {
    if (!f || typeof f.path !== 'string' || f.path.length > MAX_COPY_PATH) return null;
    const safe = f.path.replace(/\\/g, '/').split('/').filter((seg) => seg && seg !== '.' && seg !== '..').join('/').slice(0, MAX_COPY_PATH);
    const size = Math.round(num(f.size));
    if (!safe || !Number.isSafeInteger(size)) return null;
    total += size;
    if (!Number.isSafeInteger(total)) return null;
    files.push({ path: safe, size });
  }
  const g = body.game && typeof body.game === 'object' ? body.game : {};
  const o = body.owner && typeof body.owner === 'object' ? body.owner : {};
  return {
    id: crypto.randomBytes(16).toString('hex'),
    kind, ownerId, gameId,
    name: str(body.name, 200) || 'file',
    mime: str(body.mime, 100),
    folder: !!body.folder,
    total, files,
    game: kind === 'game' ? { title: str(g.title, 80) || 'Game', folderName: str(g.folderName, 200) || 'game', fileCount: files.length, size: num(g.size) || total, price: num(g.price), desc: str(g.desc, 300) } : null,
    owner: { fullName: str(o.fullName, 60) || 'Student', className: str(o.className, 30), verified: !!o.verified },
    state: 'pending', at: Date.now(), expiresAt: 0, replaces: null
  };
}

function sendJson(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' }, headers));
  res.end(body);
}
const notFound = (res, headers) => sendJson(res, 404, { error: 'Not found.' }, headers);

function readJson(req, limit) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { req.destroy(); resolve(null); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (err) { resolve(null); } });
    req.on('error', () => resolve(null));
    req.on('aborted', () => resolve(null));
  });
}

function cors(req, headers) {
  if (!CORS_ORIGIN) return headers;
  const origin = req.headers.origin;
  if (CORS_ORIGIN !== '*' && origin !== CORS_ORIGIN) return headers;
  headers['Access-Control-Allow-Origin'] = CORS_ORIGIN === '*' ? '*' : origin;
  headers['Access-Control-Allow-Methods'] = 'GET, HEAD, POST, PUT, DELETE, OPTIONS';
  headers['Access-Control-Allow-Headers'] = 'Content-Type, X-User-Id, Range';
  headers['Access-Control-Expose-Headers'] = 'Content-Length, Content-Range, Accept-Ranges';
  headers['Vary'] = 'Origin';
  return headers;
}

const liveCopy = (id) => {
  const c = copies.get(id);
  return c && c.state === 'ready' && c.expiresAt > Date.now() ? c : null;
};

// /api/... — everything the app needs from the server besides the WebSocket.
function handleApi(req, res, parts, headers) {
  const method = req.method;
  headers = cors(req, headers);
  if (method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return; }
  const who = typeof req.headers['x-user-id'] === 'string' && ID_RE.test(req.headers['x-user-id']) ? req.headers['x-user-id'] : null;

  if (parts.length === 1 && parts[0] === 'limits' && (method === 'GET' || method === 'HEAD')) { sendJson(res, 200, limits(), headers); return; }
  if (parts.length === 1 && parts[0] === 'catalogue' && (method === 'GET' || method === 'HEAD')) {
    const list = [];
    copies.forEach((c) => { if (c.state === 'ready' && c.kind === 'game' && c.expiresAt > Date.now()) list.push(catalogueEntry(c)); });
    sendJson(res, 200, { copies: list, limits: limits() }, headers);
    return;
  }
  if (parts[0] !== 'copies') { notFound(res, headers); return; }

  // POST /api/copies — announce a copy and the files it will consist of
  if (parts.length === 1 && method === 'POST') {
    readJson(req, 256 * 1024).then((body) => {
      const c = cleanCopy(body);
      if (!c) { sendJson(res, 400, { error: 'The copy could not be read.' }, headers); return; }
      if (c.ownerId !== who) { sendJson(res, 403, { error: 'This upload does not belong to you.' }, headers); return; }
      if (c.total > MAX_COPY_BYTES) { sendJson(res, 413, { error: 'This is larger than the server keeps for one copy (' + mb(MAX_COPY_BYTES) + ').' }, headers); return; }
      let pending = 0, old = null;
      copies.forEach((x) => {
        if (x.ownerId !== c.ownerId) return;
        if (x.state === 'pending') pending++;
        if (c.kind === 'game' && x.kind === 'game' && x.gameId === c.gameId) old = x;   // re-uploading: the old copy stays until the new one is complete
      });
      if (pending >= MAX_PENDING_PER_USER) { sendJson(res, 429, { error: 'Another upload is still unfinished. Wait a moment and try again.' }, headers); return; }
      const free = old ? old.total : 0;        // the copy being replaced does not count twice
      const mine = ownerBytes(c.ownerId) - free;
      if (mine + c.total > MAX_USER_BYTES) { sendJson(res, 413, { error: 'You already keep ' + mb(mine) + ' on the server (limit ' + mb(MAX_USER_BYTES) + '). Remove a copy first.' }, headers); return; }
      if (allBytes() - free + c.total > MAX_TOTAL_BYTES) { sendJson(res, 413, { error: 'The server storage is full (' + mb(MAX_TOTAL_BYTES) + ').' }, headers); return; }
      if (old && old.state === 'pending') { copies.delete(old.id); fs.rm(copyDir(old.id), { recursive: true, force: true }, () => {}); old = null; }
      c.replaces = old ? old.id : null;
      copies.set(c.id, c);
      fs.mkdir(copyDir(c.id), { recursive: true }, (err) => {
        if (err) { copies.delete(c.id); sendJson(res, 500, { error: 'The server could not make room for this copy.' }, headers); return; }
        saveCatalogue();
        sendJson(res, 201, { id: c.id, expiresAt: 0 }, headers);
      });
    });
    return;
  }

  // PUT /api/copies/<id>/<n> — one file of the copy, streamed straight to disk
  if (parts.length === 3 && method === 'PUT') {
    const c = copies.get(parts[1]);
    const i = Number(parts[2]);
    if (!c || !Number.isInteger(i) || i < 0 || i >= c.files.length) { notFound(res, headers); return; }
    if (c.ownerId !== who) { sendJson(res, 403, { error: 'This upload does not belong to you.' }, headers); return; }
    if (c.state !== 'pending') { sendJson(res, 409, { error: 'This copy was already finished.' }, headers); return; }
    const want = c.files[i].size;
    const tmp = blobPath(c.id, i) + '.part';
    let got = 0, settled = false, out = null;
    // A refusal still has to reach the client: answer first, then let go of the upload.
    const refuse = (code, error) => {
      if (settled) return;
      settled = true;
      if (out) { req.unpipe(out); req.pause(); out.destroy(); }
      fs.rm(tmp, { force: true }, () => {});
      if (res.headersSent) { req.destroy(); return; }
      const body = JSON.stringify({ error });
      res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Connection': 'close' }, headers));
      res.end(body, () => { try { req.destroy(); } catch (err) { /* already gone */ } });
    };
    if (Number(req.headers['content-length']) > want) { refuse(413, 'This file is larger than announced.'); return; }
    out = fs.createWriteStream(tmp);
    req.on('data', (chunk) => { got += chunk.length; if (got > want) refuse(413, 'This file is larger than announced.'); });
    req.on('close', () => { if (!req.complete) refuse(499, 'The upload was interrupted.'); });
    req.on('error', () => refuse(400, 'The upload was interrupted.'));
    out.on('error', () => refuse(500, 'The server could not write this file.'));
    out.on('finish', () => {
      if (settled) return;
      if (got !== want) { refuse(400, 'This file arrived incomplete (' + got + ' of ' + want + ' bytes).'); return; }
      fs.rename(tmp, blobPath(c.id, i), (err) => {
        if (err) { refuse(500, 'The server could not store this file.'); return; }
        settled = true;
        res.writeHead(204, headers); res.end();
      });
    });
    req.pipe(out);
    return;
  }

  // POST /api/copies/<id>/commit — every file is there: the copy becomes visible
  if (parts.length === 3 && parts[2] === 'commit' && method === 'POST') {
    const c = copies.get(parts[1]);
    if (!c) { notFound(res, headers); return; }
    if (c.ownerId !== who) { sendJson(res, 403, { error: 'This copy does not belong to you.' }, headers); return; }
    if (c.state !== 'pending') { sendJson(res, 409, { error: 'This copy was already finished.' }, headers); return; }
    for (let i = 0; i < c.files.length; i++) {
      try { if (fs.statSync(blobPath(c.id, i)).size !== c.files[i].size) throw new Error('size'); }
      catch (err) { sendJson(res, 400, { error: 'File ' + (i + 1) + ' of ' + c.files.length + ' did not finish uploading.' }, headers); return; }
    }
    c.state = 'ready';
    c.at = Date.now();
    c.expiresAt = c.at + KEEP_MS;
    const replaced = c.replaces;
    c.replaces = null;
    saveCatalogue();
    if (replaced) dropCopy(replaced);
    sendJson(res, 200, { id: c.id, expiresAt: c.expiresAt }, headers);
    return;
  }

  // DELETE /api/copies/<id> — the owner removes it
  if (parts.length === 2 && method === 'DELETE') {
    const c = copies.get(parts[1]);
    if (!c) { notFound(res, headers); return; }
    if (c.ownerId !== who) { sendJson(res, 403, { error: 'This copy does not belong to you.' }, headers); return; }
    dropCopy(c.id);
    res.writeHead(204, headers); res.end();
    return;
  }

  // GET /api/copies/<id> — what the copy consists of
  if (parts.length === 2 && (method === 'GET' || method === 'HEAD')) {
    const c = liveCopy(parts[1]);
    if (!c) { notFound(res, headers); return; }
    sendJson(res, 200, publicCopy(c), headers);
    return;
  }

  // GET /api/copies/<id>/<n> — one file; a pause asks for the rest with Range
  if (parts.length === 3 && (method === 'GET' || method === 'HEAD')) {
    const c = liveCopy(parts[1]);
    const i = Number(parts[2]);
    if (!c || !Number.isInteger(i) || i < 0 || i >= c.files.length) { notFound(res, headers); return; }
    const file = blobPath(c.id, i);
    fs.stat(file, (err, st) => {
      if (err || st.size !== c.files[i].size) { notFound(res, headers); return; }
      const head = Object.assign({ 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=60' }, headers);
      if (!st.size) { res.writeHead(200, Object.assign({ 'Content-Length': 0 }, head)); res.end(); return; }
      let start = 0, end = st.size - 1, partial = false;
      const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
      if (range && (range[1] || range[2])) {
        if (range[1]) { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1; }
        else { start = Math.max(0, st.size - Number(range[2])); }
        if (!(start <= end && start < st.size)) { res.writeHead(416, Object.assign({ 'Content-Range': 'bytes */' + st.size }, headers)); res.end(); return; }
        partial = true;
      }
      if (partial) head['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
      res.writeHead(partial ? 206 : 200, Object.assign({ 'Content-Length': end - start + 1 }, head));
      if (method === 'HEAD') { res.end(); return; }
      const stream = fs.createReadStream(file, { start, end });
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });
    return;
  }

  notFound(res, headers);
}

setInterval(() => {
  const now = Date.now();
  Array.from(copies.values()).forEach((c) => {
    if ((c.state === 'ready' && c.expiresAt <= now) || (c.state !== 'ready' && now - c.at > PENDING_TTL)) dropCopy(c.id);
  });
}, 10 * 60 * 1000).unref();

/* =====================================================================
   HTTP: the app itself
   ===================================================================== */
function handler(req, res) {
  const url = (req.url || '').split('?')[0];
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  if (url.indexOf('/api/') === 0) { handleApi(req, res, url.split('/').filter(Boolean).slice(1), headers); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, Object.assign({ Allow: 'GET, HEAD' }, headers)); res.end(); return;
  }
  if (url === '/healthz') {
    let ready = 0;
    copies.forEach((c) => { if (c.state === 'ready') ready++; });
    const body = JSON.stringify({ ok: true, online: onlineIds().length, known: users.size, peakOnline, copies: ready, storedBytes: allBytes() });
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, headers)); res.end(body); return;
  }
  if (url === '/' || url === '/index.html') {
    fs.readFile(INDEX_FILE, (err, data) => {
      if (err) { res.writeHead(500, headers); res.end('index.html is missing next to the server folder.'); return; }
      res.writeHead(200, Object.assign({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': data.length,
        'Cache-Control': 'no-cache'
      }, headers));
      res.end(req.method === 'HEAD' ? undefined : data);
    });
    return;
  }
  res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, headers));
  res.end('Not found');
}

try { fs.mkdirSync(BLOB_DIR, { recursive: true }); } catch (err) { /* copies will say so when one is needed */ }
loadCatalogue();

const secure = !!(args.cert && args.key);
const server = secure
  ? https.createServer({ cert: fs.readFileSync(String(args.cert)), key: fs.readFileSync(String(args.key)) }, handler)
  : http.createServer(handler);
server.on('upgrade', onUpgrade);
server.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) { /* ignore */ } });

server.listen(PORT, HOST, () => {
  const scheme = secure ? 'https' : 'http';
  console.log('SokoSkool relay is running');
  console.log('  this computer : ' + scheme + '://localhost:' + PORT + '/');
  Object.values(os.networkInterfaces()).forEach((list) => {
    (list || []).forEach((i) => {
      if (i.family === 'IPv4' && !i.internal) console.log('  same network  : ' + scheme + '://' + i.address + ':' + PORT + '/');
    });
  });
  console.log('  WebSocket     : ' + (secure ? 'wss' : 'ws') + '://<address>:' + PORT + '/ws');
  console.log('  server copies : ' + DATA_DIR + ' (up to ' + mb(MAX_COPY_BYTES) + ' each, kept ' + KEEP_DAYS + ' days)');
  console.log(secure ? '' : '  Note: phones on plain http cannot write downloads straight to disk. Use --cert/--key for HTTPS.');
  console.log('Direct transfers never pass through this server. Press Ctrl+C to stop.');
});

function shutdown() {
  conns.forEach((c) => closeConn(c, 1001, 'server stopping'));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
