#!/usr/bin/env node
/* =====================================================================
   SokoSkool — signaling relay.

   A tiny, dependency-free server that does two things and nothing else:

     1. Serves index.html, so other devices can open the app.
     2. Introduces two browsers to each other over a WebSocket:
        who is online, WebRTC offers/answers/ICE, and small inbox
        messages that wait here until the recipient comes online.

   File bytes NEVER pass through this process. Files travel directly
   between two browsers over WebRTC; this server only carries a few
   kilobytes of JSON per transfer. Nothing is written to disk.

   Run:   node server/relay.js            (http://localhost:8080)
          node server/relay.js --port 9000
          node server/relay.js --cert cert.pem --key key.pem   (HTTPS/WSS)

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

/* ---- state ---- */
// userId -> { id, profile, sockets:Set<conn>, mail:Map<id,{msg,at}> }
const users = new Map();
const conns = new Set();
let peakOnline = 0;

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
    if (!u) { u = { id, profile: null, sockets: new Set(), mail: new Map() }; users.set(id, u); }
    u.sockets.add(conn);
    conn.userId = id;
    const profile = cleanProfile(m.profile);
    if (profile) { profile.id = id; u.profile = profile; }
    send(conn, {
      t: 'welcome',
      users: Array.from(users.values()).filter((x) => x.id !== id && x.profile).map((x) => x.profile),
      online: onlineIds().filter((x) => x !== id),
      mail: Array.from(u.mail.values()).map((x) => x.msg)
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
        target = { id: ADMIN_ID, profile: null, sockets: new Set(), mail: new Map() };
        users.set(ADMIN_ID, target);
      }
      if (!target) { send(conn, { t: 'undeliverable', to }); return; }
      if (!target.mail.has(msg.id)) {
        if (target.mail.size >= MAX_MAIL_PER_USER) {
          const oldest = target.mail.keys().next().value;   // Map keeps insertion order
          target.mail.delete(oldest);
        }
        target.mail.set(msg.id, { msg, at: Date.now() });
      }
      if (!deliver(target, { t: 'mail', msg })) send(conn, { t: 'undeliverable', to });
      return;
    }
    case 'mail-ack': {                   // the recipient stored it: stop keeping a copy
      if (u && Array.isArray(m.ids)) m.ids.forEach((id) => { if (typeof id === 'string') u.mail.delete(id); });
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
    if (!u.sockets.size && !u.mail.size) users.delete(u.id);
  });
  conns.forEach((c) => {
    if (now - c.lastSeen > DEAD_AFTER) { closeConn(c, 1001, 'timeout'); return; }
    if (now - c.lastSeen > PING_EVERY) sendFrame(c, 0x9, Buffer.alloc(0));
  });
}, PING_EVERY).unref();

/* =====================================================================
   HTTP: the app itself
   ===================================================================== */
function handler(req, res) {
  const url = (req.url || '').split('?')[0];
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, Object.assign({ Allow: 'GET, HEAD' }, headers)); res.end(); return;
  }
  if (url === '/healthz') {
    const body = JSON.stringify({ ok: true, online: onlineIds().length, known: users.size, peakOnline });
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
  console.log(secure ? '' : '  Note: phones on plain http cannot write downloads straight to disk. Use --cert/--key for HTTPS.');
  console.log('File bytes never pass through this server. Press Ctrl+C to stop.');
});

function shutdown() {
  conns.forEach((c) => closeConn(c, 1001, 'server stopping'));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
