/* =====================================================================
   SokoSkool — direct P2P file and folder transfer.

   Files never touch a server. Two browsers are introduced through a
   lightweight signaling relay, then an RTCDataChannel streams the bytes
   straight from one computer to the other:

     sender                         receiver
     ------                         --------
     File.slice()  ── worker ──►  dc.send(chunk)  ══WebRTC══►  dc.onmessage
                                                                   │
                                                              worker ──► disk

   * One file, or a whole folder (a game): the folder's file list travels
     first, then its files one after another, each straight to disk.
   * Big chunks (up to 256 KB, as large as both devices accept) on an
     unordered channel, so a lost packet never holds back the chunks
     behind it. Every chunk carries a sequence number and the receiver
     puts them back in order before writing.
   * Backpressure: the sender stops while the data channel's
     bufferedAmount is above HIGH_WATER and resumes on "bufferedamountlow";
     it also stops while more than WINDOW bytes are unacknowledged, which
     bounds memory on the receiver no matter how slow its disk is.
   * Direct-to-disk: the receiver writes through showSaveFilePicker() /
     showDirectoryPicker(), or the origin-private file system, or (last
     resort) memory — a folder then arrives as one ZIP download.
   * Signaling is pluggable: a WebSocket relay when one is reachable,
     otherwise BroadcastChannel between tabs of the same browser.
   ===================================================================== */

/* ---------------------------------------------------------------------
 * 1. Worker host: a real Web Worker, or the same code on the main thread
 * ------------------------------------------------------------------- */
const p2pHost = (() => {
  let worker = null;
  let fallback = null;
  let mode = 'pending';              // 'pending' | 'worker' | 'main'
  let ready = null;
  const listeners = new Map();       // transfer id -> callback

  function startFallback() {
    const channel = new MessageChannel();
    const scope = {
      onmessage: null,
      postMessage: (msg, transfer) => channel.port2.postMessage(msg, transfer || [])
    };
    channel.port1.onmessage = (e) => { if (scope.onmessage) scope.onmessage({ data: e.data }); };
    p2pWorkerMain(scope);
    fallback = scope;
    mode = 'main';
  }

  function build() {
    if (ready) return ready;
    ready = new Promise((resolve) => {
      try {
        const source = '(' + p2pWorkerMain.toString() + ')(self);';
        worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
      } catch (err) {
        worker = null;
        startFallback();
        resolve(mode);
        return;
      }
      let settled = false;
      const useFallback = () => {
        if (settled) return;
        settled = true;
        try { worker.terminate(); } catch (err) { /* ignore */ }
        worker = null;
        startFallback();
        resolve(mode);
      };
      worker.onmessage = (e) => {
        const data = e.data;
        if (!settled && data && data.ev === 'pong') { settled = true; mode = 'worker'; resolve(mode); }
        dispatch(data);
      };
      worker.onerror = (e) => {
        if (e && e.preventDefault) e.preventDefault();
        if (!settled) useFallback();
      };
      worker.postMessage({ cmd: 'ping' });
      setTimeout(() => { if (!settled) useFallback(); }, 1500);
    });
    return ready;
  }

  function dispatch(msg) {
    const fn = msg && msg.id != null ? listeners.get(msg.id) : null;
    if (fn) fn(msg);
  }
  function send(msg, transfer) {
    build().then(() => {
      if (worker) worker.postMessage(msg, transfer || []);
      else fallback.postMessage(msg, transfer || []);
    });
  }
  function on(id, fn) { listeners.set(id, fn); }
  function off(id) { listeners.delete(id); }

  return {
    send, on, off,
    build,
    get mode() { return mode; }
  };
})();

/* ---------------------------------------------------------------------
 * 2. Signaling: who is online and how to reach them. No file data ever
 *    passes through here — only small JSON control messages.
 * ------------------------------------------------------------------- */
const signal = (() => {
  const DEFAULT_ICE = ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'];
  const listeners = { message: [], presence: [], mail: [], status: [], undeliverable: [], typing: [], receipt: [] };
  const st = {
    me: null,
    mode: 'off',                 // 'server' | 'local' | 'off'
    connected: false,
    ws: null, bc: null, timer: null, retryTimer: null,
    online: new Map(),           // userId -> last seen (ms)
    directory: new Map(),        // userId -> { id, fullName, className, verified, avatar }
    failures: 0,
    useLocal: false
  };

  const emit = (name, ...args) => {
    listeners[name].forEach((fn) => { try { fn(...args); } catch (err) { console.error(err); } });
  };
  const myId = () => (st.me ? st.me.id : null);

  // What other devices may know about a student: name, class, badge and the
  // games they share (title, folder name, file count and size only — never the files themselves).
  function profileOf(user) {
    if (!user) return null;
    const games = (state && Array.isArray(state.games) ? state.games : [])
      .filter((g) => g.ownerId === user.id)
      .slice(0, 20)
      .map((g) => ({ id: g.id, title: g.title, folderName: g.folderName, fileCount: g.fileCount, size: g.size, price: g.price, desc: g.desc }));
    return {
      id: user.id,
      fullName: String(user.fullName || '').slice(0, 60),
      className: String(user.className || '').slice(0, 30),
      verified: !!user.verified,
      avatar: typeof user.avatar === 'string' && user.avatar.length < 60000 ? user.avatar : null,
      games
    };
  }

  // Students met on other devices are remembered in localStorage, so their
  // conversations do not disappear when they go offline.
  const DIR_KEY = 'sokoskool_directory_v1';
  const known = new Map();
  try {
    const raw = JSON.parse(localStorage.getItem(DIR_KEY) || '[]');
    if (Array.isArray(raw)) raw.forEach((p) => { if (p && typeof p.id === 'string') known.set(p.id, p); });
  } catch (err) { /* no saved directory */ }
  let dirTimer = null;
  function remember(p) {
    if (!p || !p.id || p.id === myId()) return;
    st.directory.set(p.id, p);
    known.set(p.id, Object.assign({}, p, { avatar: null }));      // photos are not kept in the cache
    if (known.size > 300) known.delete(known.keys().next().value);
    clearTimeout(dirTimer);
    dirTimer = setTimeout(() => {
      try { localStorage.setItem(DIR_KEY, JSON.stringify(Array.from(known.values()))); } catch (err) { /* storage full: keep it in memory */ }
    }, 400);
  }

  function serverUrl() {
    const custom = String((state.settings && state.settings.signalUrl) || '').trim();
    if (custom) return custom;
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
    }
    return '';
  }

  // 'stun:host:port' or 'turn:user:pass@host:port', one per line.
  function iceServers() {
    const raw = String((state.settings && state.settings.iceServers) || '').trim();
    if (!raw) return DEFAULT_ICE.map((urls) => ({ urls }));
    return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const m = line.match(/^(stun|stuns|turn|turns):(?:([^:@]+):([^@]+)@)?(.+)$/i);
      if (!m) return { urls: line };
      const entry = { urls: m[1] + ':' + m[4] };
      if (m[2]) { entry.username = m[2]; entry.credential = m[3]; }
      return entry;
    });
  }

  function rawSend(obj) {
    if (st.ws && st.ws.readyState === 1) {
      try { st.ws.send(JSON.stringify(obj)); return true; } catch (err) { return false; }
    }
    if (st.bc) {
      try { st.bc.postMessage(obj); return true; } catch (err) { return false; }
    }
    return false;
  }

  /* ---- WebSocket relay ---- */
  function startSocket(url) {
    let ws;
    try { ws = new WebSocket(url); } catch (err) { socketFailed(); return; }
    st.ws = ws;
    const guard = setTimeout(() => {
      if (st.ws === ws && ws.readyState !== 1) { try { ws.close(); } catch (err) { /* ignore */ } }
    }, 5000);
    ws.onopen = () => {
      if (st.ws !== ws) return;
      clearTimeout(guard);
      st.connected = true;
      st.mode = 'server';
      st.failures = 0;
      rawSend({ t: 'hello', userId: myId(), profile: profileOf(st.me) });
      emit('status');
    };
    ws.onmessage = (e) => {
      if (st.ws !== ws) return;
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      onServer(m);
    };
    ws.onclose = () => {
      if (st.ws !== ws) return;
      clearTimeout(guard);
      st.ws = null;
      const was = st.connected;
      st.connected = false;
      st.mode = 'off';
      if (was) { st.online.clear(); emit('presence', null, false); }
      emit('status');
      socketFailed();
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  function socketFailed() {
    st.failures++;
    const custom = !!String((state.settings && state.settings.signalUrl) || '').trim();
    if (!custom && st.failures >= 2) {
      // The page is served by something that is not the relay: stay local.
      st.useLocal = true;
      startLocal();
      return;
    }
    clearTimeout(st.retryTimer);
    st.retryTimer = setTimeout(() => {
      if (st.me && !st.ws && !st.bc) startSocket(serverUrl());
    }, Math.min(15000, 1500 * st.failures));
  }

  function onServer(m) {
    if (!m || !st.me) return;
    switch (m.t) {
      case 'welcome':
        (m.users || []).forEach(remember);
        st.online.clear();
        (m.online || []).forEach((id) => { if (id !== myId()) st.online.set(id, Date.now()); });
        (m.mail || []).forEach((msg) => emit('mail', msg));
        (m.receipts || []).forEach((r) => emit('receipt', r.from, Array.isArray(r.ids) ? r.ids : [], r.kind === 'seen' ? 'seen' : 'delivered'));
        emit('presence', null, false);
        emit('status');
        break;
      case 'presence':
        if (!m.userId || m.userId === myId()) break;
        if (m.profile) remember(m.profile);
        if (m.online) st.online.set(m.userId, Date.now()); else st.online.delete(m.userId);
        emit('presence', m.userId, !!m.online);
        break;
      case 'signal': emit('message', m.from, m.data); break;
      case 'mail': emit('mail', m.msg); break;
      case 'undeliverable': emit('undeliverable', m.to); break;
      case 'typing': emit('typing', m.from, !!m.on); break;
      case 'receipt': emit('receipt', m.from, Array.isArray(m.ids) ? m.ids : [], m.kind === 'seen' ? 'seen' : 'delivered'); break;
      default: break;
    }
  }

  /* ---- BroadcastChannel: other tabs of this browser ---- */
  function startLocal() {
    if (typeof BroadcastChannel === 'undefined') { st.mode = 'off'; st.connected = false; emit('status'); return; }
    let bc;
    try { bc = new BroadcastChannel('sokoskool_signal_v1'); } catch (err) { st.mode = 'off'; emit('status'); return; }
    st.bc = bc;
    st.mode = 'local';
    st.connected = true;
    bc.onmessage = (e) => onLocal(e.data);
    beat();
    st.timer = setInterval(beat, 2500);
    emit('status');
  }

  function beat() {
    if (!st.bc || !st.me) return;
    rawSend({ t: 'hb', from: myId(), profile: profileOf(st.me) });
    const now = Date.now();
    st.online.forEach((seen, id) => {
      if (now - seen > 8000) { st.online.delete(id); emit('presence', id, false); }
    });
  }

  function onLocal(m) {
    if (!m || !st.me || m.from === myId()) return;
    if (m.t === 'hb') {
      const isNew = !st.online.has(m.from);
      st.online.set(m.from, Date.now());
      if (m.profile) remember(m.profile);
      if (isNew) {
        emit('presence', m.from, true);
        rawSend({ t: 'hb', from: myId(), profile: profileOf(st.me) });   // answer so both sides know each other
      }
    } else if (m.t === 'bye') {
      if (st.online.delete(m.from)) emit('presence', m.from, false);
    } else if (m.t === 'msg' && m.to === myId()) {
      emit('message', m.from, m.data);
    } else if (m.t === 'mail' && m.to === myId()) {
      emit('mail', m.msg);
    } else if (m.t === 'typing' && m.to === myId()) {
      emit('typing', m.from, !!m.on);
    } else if (m.t === 'receipt' && m.to === myId()) {
      emit('receipt', m.from, Array.isArray(m.ids) ? m.ids : [], m.kind === 'seen' ? 'seen' : 'delivered');
    }
  }

  /* ---- public API ---- */
  function disconnect() {
    if (st.ws) { const ws = st.ws; st.ws = null; try { ws.onclose = null; ws.close(); } catch (err) { /* ignore */ } }
    if (st.bc) {
      try { rawSend({ t: 'bye', from: myId() }); st.bc.close(); } catch (err) { /* ignore */ }
      st.bc = null;
    }
    clearInterval(st.timer); st.timer = null;
    clearTimeout(st.retryTimer); st.retryTimer = null;
    st.connected = false;
    st.mode = 'off';
    st.online.clear();
    st.directory.clear();
    st.failures = 0;
    emit('status');
  }

  function connect(user) {
    disconnect();
    st.useLocal = false;
    if (!user || !sharingOn()) return;      // nothing leaves or enters this device until it is switched on
    st.me = user;
    const url = serverUrl();
    if (url) startSocket(url); else startLocal();
  }

  return {
    connect,
    disconnect,
    // Point-to-point control message (offer/answer/ICE, pause, cancel …).
    send(to, data) {
      if (!st.me || !to || to === myId()) return false;
      if (st.mode === 'server') return rawSend({ t: 'signal', to, data });
      if (st.mode === 'local') return rawSend({ t: 'msg', from: myId(), to, data });
      return false;
    },
    // Small inbox message (text or a file card): delivered live, or queued on
    // the relay until the recipient comes online. Never carries file bytes.
    mail(to, msg) {
      if (!st.me || !to || to === myId()) return false;
      if (st.mode === 'server') return rawSend({ t: 'mail', to, msg });
      if (st.mode === 'local') return rawSend({ t: 'mail', from: myId(), to, msg });
      return false;
    },
    ackMail(ids) {
      if (st.mode === 'server' && ids && ids.length) rawSend({ t: 'mail-ack', ids });
    },
    // "… is typing": shown live, never stored anywhere.
    typing(to, on) {
      if (!st.me || !to || to === myId()) return false;
      if (st.mode === 'server') return rawSend({ t: 'typing', to, on: !!on });
      if (st.mode === 'local') return rawSend({ t: 'typing', from: myId(), to, on: !!on });
      return false;
    },
    // "Delivered" / "Seen" for messages this student sent. The relay keeps them
    // until the sender comes back online.
    receipt(to, ids, kind) {
      if (!st.me || !to || to === myId() || !Array.isArray(ids) || !ids.length) return false;
      const msg = { t: 'receipt', to, ids: ids.slice(0, 200), kind: kind === 'seen' ? 'seen' : 'delivered' };
      if (st.mode === 'server') return rawSend(msg);
      if (st.mode === 'local') return rawSend(Object.assign({ from: myId() }, msg));
      return false;
    },
    ackReceipt(ids) {
      if (st.mode === 'server' && ids && ids.length) rawSend({ t: 'receipt-ack', ids: ids.slice(0, 200) });
    },
    publish() {
      st.me = currentUser() || st.me;
      if (!st.me) return;
      if (st.mode === 'server') rawSend({ t: 'profile', profile: profileOf(st.me) });
      else if (st.mode === 'local') rawSend({ t: 'hb', from: myId(), profile: profileOf(st.me) });
    },
    isOnline(id) { return !!id && id !== myId() && st.online.has(id); },
    profile(id) {
      if (!sharingOn()) return null;
      const p = (id && (st.directory.get(id) || known.get(id))) || null;
      return p ? Object.assign({ isRemote: true, isAdmin: false, username: '' }, p) : null;
    },
    // Everyone met so far: online students first, then those seen earlier.
    users() {
      if (!sharingOn()) return [];
      const all = new Map(known);
      st.directory.forEach((p, id) => all.set(id, p));
      all.delete(myId());
      return Array.from(all.values()).sort((a, b) => Number(st.online.has(b.id)) - Number(st.online.has(a.id)));
    },
    status() { return { mode: st.mode, connected: st.connected, enabled: sharingOn(), url: st.mode === 'server' ? serverUrl() : '' }; },
    iceServers,
    on(name, fn) { if (listeners[name]) listeners[name].push(fn); }
  };
})();

/* ---------------------------------------------------------------------
 * 3. Transfer manager
 * ------------------------------------------------------------------- */
const transfers = (() => {
  const MAX_CHUNK = 256 * 1024 - 8;       // biggest payload per message (plus an 8-byte header = 256 KB)
  const FALLBACK_CHUNK = 64 * 1024 - 8;   // when the browser does not report its SCTP limit
  const HEADER = 8;                       // every chunk is [seq uint32][len uint32][payload]
  const HIGH_WATER = 4 * 1024 * 1024;     // stop sending while this much is queued in the channel
  const LOW_WATER = 512 * 1024;           // …and resume when it has drained to here
  const WINDOW = 16 * 1024 * 1024;        // max bytes sent but not yet written to the receiver's disk
  const ACK_BYTES = 1024 * 1024;
  const ACK_MS = 100;
  const MANIFEST_BYTES = 48 * 1024;       // the file list of a folder goes out in parts of this size
  const CONNECT_TIMEOUT = 30000;
  const RESPOND_TIMEOUT = 15000;
  const STALL_TIMEOUT = 60000;
  const MEMORY_LIMIT = 256 * 1024 * 1024; // last-resort fallback: keep the bytes in RAM
  const ZIP_LIMIT = 3.5 * 1024 * 1024 * 1024;   // a classic ZIP cannot hold more than 4 GB
  const MAX_FILES = 20000;
  const MAX_PATH = 400;

  const map = new Map();                   // transfer id -> transfer
  const listeners = [];
  let ticker = null;
  let sendSignal = (to, data) => signal.send(to, data);   // replaced by the loopback self-test

  const isActive = (t) => !!t && (t.state === 'offered' || t.state === 'connecting' || t.state === 'transferring' || t.state === 'paused');
  const errText = (err) => String((err && err.message) || err);
  const sctpMax = (pc) => { const n = pc && pc.sctp ? Number(pc.sctp.maxMessageSize) : 0; return n > 0 ? n : 0; };

  // A relative path that is safe to create on another computer.
  function cleanPath(p) {
    const out = [];
    String(p || '').replace(/\\/g, '/').split('/').forEach((seg) => {
      const s = seg.replace(/[\u0000-\u001f<>:"|?*]/g, '_').slice(0, 255);
      if (s && s !== '.' && s !== '..') out.push(s);
    });
    const joined = out.join('/');
    return joined.length > MAX_PATH ? '' : joined;
  }

  // One safe folder name for the top folder of a download.
  function safeFolderName(name) {
    const seg = String(name || '').replace(/[\\/]+/g, '-').replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim().replace(/^\.+/, '').slice(0, 120);
    return seg || 'folder';
  }

  function tempName(ext) {
    return 'sokoskool-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7) + ext;
  }

  function notify(t) {
    listeners.forEach((fn) => { try { fn(t); } catch (err) { console.error(err); } });
  }

  // One 100 ms timer for all running transfers: speed, progress, stall checks.
  function ensureTicker() {
    if (ticker) return;
    ticker = setInterval(() => {
      let any = false;
      map.forEach((t) => {
        if (t.state !== 'transferring' && t.state !== 'paused') return;
        any = true;
        const now = performance.now();
        const dt = (now - t.lastTick) / 1000;
        if (dt > 0) {
          const instant = (t.bytes - t.lastBytes) / dt;
          t.speed = t.speed ? t.speed * 0.6 + instant * 0.4 : instant;
          t.lastBytes = t.bytes;
          t.lastTick = now;
        }
        if (t.bytes !== t.lastProgressBytes) { t.lastProgressBytes = t.bytes; t.lastProgressAt = now; }
        if (t.state === 'transferring') {
          if (t.role === 'sender' && (t.waitingCredit || t.waitingBuffer)) pump(t);   // recover from a missed event
          if (now - t.lastProgressAt > STALL_TIMEOUT) fail(t, 'The transfer stalled. Check the connection and try again.');
        }
        notify(t);
      });
      if (!any) { clearInterval(ticker); ticker = null; }
    }, 100);
  }

  function sendCtrl(t, msg) {
    if (t.server) return false;            // a server copy has no other student to talk to
    if (t.ctrl && t.ctrl.readyState === 'open') {
      try { t.ctrl.send(JSON.stringify(msg)); return true; } catch (err) { return false; }
    }
    return sendSignal(t.peerId, Object.assign({ tid: t.id }, msg));
  }

  // A download that was cancelled or failed must not leave anything behind.
  function discardSink(t) {
    const sink = t.sink;
    if (!sink) return;
    if (sink.mode === 'opfs' && sink.tempName) {
      navigator.storage.getDirectory().then((root) => root.removeEntry(sink.tempName, sink.folder ? { recursive: true } : undefined)).catch(() => {});
    } else if (sink.mode === 'dir') {
      // Only what this download created: its files first, then the folders that are now empty.
      (async () => {
        for (const f of t.createdFiles.slice().reverse()) { try { await f.dir.removeEntry(f.name); } catch (err) { /* gone already */ } }
        for (const d of t.createdDirs.slice().reverse()) { try { await d.parent.removeEntry(d.name); } catch (err) { /* not empty: keep it */ } }
        if (sink.topCreated) { try { await sink.parent.removeEntry(sink.top, { recursive: true }); } catch (err) { /* keep it */ } }
      })();
    }
  }

  function teardown(t, state, error) {
    if (!isActive(t)) return;
    clearTimeout(t.connectTimer);
    clearTimeout(t.respondTimer);
    if (t.abort) { try { t.abort.abort(); } catch (err) { /* already stopped */ } t.abort = null; }
    if (t.waitingDisk) { const wake = t.waitingDisk; t.waitingDisk = null; wake(); }
    t.state = state;
    t.error = error || null;
    t.finishedAt = Date.now();
    t.speed = 0;
    let waitingForWorker = false;
    if (t.role === 'sender') {
      p2pHost.send({ cmd: 'read-stop', id: t.id });
    } else if (state !== 'done') {
      if (!t.sinkClosed && t.writerOpen) {
        // The worker has to let go of the file before the folder can be tidied up.
        waitingForWorker = true;
        let finished = false;
        const finish = () => { if (finished) return; finished = true; p2pHost.off(t.id); discardSink(t); };
        p2pHost.on(t.id, (m) => { if (m.ev === 'write-cancelled' || m.ev === 'write-closed' || m.ev === 'write-error') finish(); });
        p2pHost.send({ cmd: 'write-cancel', id: t.id });
        setTimeout(finish, 3000);
      } else {
        if (!t.sinkClosed) p2pHost.send({ cmd: 'write-cancel', id: t.id });
        discardSink(t);
      }
    }
    if (!waitingForWorker) p2pHost.off(t.id);
    try { if (t.dc) t.dc.close(); } catch (err) { /* ignore */ }
    try { if (t.ctrl) t.ctrl.close(); } catch (err) { /* ignore */ }
    try { if (t.pc) t.pc.close(); } catch (err) { /* ignore */ }
    t.dc = null; t.ctrl = null; t.pc = null;
    t.queue = []; t.head = null; t.reorder = new Map(); t.files = [];
    if (state === 'done') t.bytes = t.size;
    onTransferEnd(t);
    notify(t);
    // Keep the finished transfer around briefly so the UI can show its result.
    setTimeout(() => { if (map.get(t.id) === t) map.delete(t.id); }, 60000);
  }

  function fail(t, message) {
    if (!isActive(t)) return;
    sendCtrl(t, { k: 'cancel' });
    teardown(t, 'error', message);
  }

  /* ---- offers ---- */
  function announce(t) {
    return sendSignal(t.peerId, {
      k: 'offer', tid: t.id, name: t.name, size: t.size, mime: t.mime, kind: t.kind, folder: t.folder,
      count: t.fileCount, gameId: t.gameId, ref: t.ref
    });
  }

  function baseTransfer(id, role, peerId, name, size, mime) {
    return {
      id, role, peerId, name, size, mime, kind: 'file', folder: false, fileCount: 1, gameId: null, ref: null, messageId: null,
      state: 'offered', bytes: 0, speed: 0, error: null, savedAs: null, declined: false,
      createdAt: Date.now(), startedAt: 0, finishedAt: 0,
      localPaused: false, remotePaused: false,
      pc: null, peer: null, dc: null, ctrl: null, pendingIce: [], tries: 0, gen: 1, remoteGen: 1, answered: false,
      sink: null, sinkClosed: false, finishing: false, saved: [], curHandle: null, createdFiles: [], createdDirs: [],
      files: [], manifest: null, chunk: MAX_CHUNK, nextFile: 0, fileIndex: -1, fileSize: 0,
      fileSent: 0, fileAcked: 0, fileReceived: 0, fileOff: 0, fileWritten: 0, baseBytes: 0,
      fileEnded: false, fileOpen: false, fileClosing: false, writerOpen: false, endSent: false,
      nextSeq: 0, reorder: new Map(),
      queue: [], head: null, readerDone: false, pumping: false,
      server: false, copyId: null, abort: null, waitingDisk: null,
      lastAckBytes: 0, lastAckAt: 0, waitingCredit: false, waitingBuffer: false,
      lastTick: 0, lastBytes: 0, lastProgressBytes: -1, lastProgressAt: 0,
      connectTimer: null, respondTimer: null
    };
  }

  // Sender: offer a local file (or a whole folder) to another student.
  function offer(opts) {
    const me = currentUser();
    if (!me || !opts || !opts.to) return null;
    let files;
    if (Array.isArray(opts.files)) {
      files = opts.files
        .map((f) => ({ path: cleanPath(f.path), size: Math.max(0, Number(f.size) || 0), file: f.file || null, handle: f.handle || null }))
        .filter((f) => f.path && (f.file || f.handle))
        .slice(0, MAX_FILES);
      if (!files.length) return null;
    } else if (opts.file) {
      files = [{ path: String(opts.file.name || 'file'), size: opts.file.size, file: opts.file, handle: null }];
    } else return null;
    const size = files.reduce((sum, f) => sum + f.size, 0);
    const folder = !!opts.folder;
    const name = String(opts.name || (folder ? 'folder' : files[0].path)).slice(0, 200);
    const t = baseTransfer(uid('t'), 'sender', opts.to, name, size, folder ? '' : (opts.mime || (files[0].file && files[0].file.type) || ''));
    t.files = files;
    t.folder = folder;
    t.fileCount = files.length;
    t.messageId = opts.messageId || null;
    t.kind = opts.kind === 'game' ? 'game' : 'file';
    t.gameId = opts.gameId || null;
    t.ref = opts.ref || null;
    map.set(t.id, t);
    announce(t);
    notify(t);
    return t;
  }

  // Receiver: the sender's offer arrived.
  function receiveOffer(from, data) {
    if (map.has(data.tid)) return;
    const folder = !!data.folder;
    const t = baseTransfer(data.tid, 'receiver', from, String(data.name || 'file').slice(0, 200), Math.max(0, Number(data.size) || 0), String(data.mime || ''));
    t.folder = folder;
    t.fileCount = Math.max(1, Number(data.count) || 1);
    t.kind = data.kind === 'game' ? 'game' : 'file';
    t.gameId = data.gameId || null;
    t.ref = data.ref || null;
    map.set(t.id, t);
    onIncomingOffer(t, from, data);
    notify(t);
  }

  function onSignal(from, data) {
    if (!data || !data.k) return;
    const me = currentUser();
    if (!me || from === me.id) return;
    if (data.k === 'offer') { receiveOffer(from, data); return; }
    const t = map.get(data.tid);
    if (!t || t.peerId !== from) return;
    handleFor(t, from, data);
  }

  function handleFor(t, from, data) {
    switch (data.k) {
      case 'accept':
        if (t.role === 'sender' && t.state === 'offered') startSenderConnection(t);
        break;
      case 'decline':
        if (t.role === 'sender' && t.state === 'offered') { t.declined = true; teardown(t, 'cancelled'); }
        break;
      case 'sdp':
        if (Number(data.gen) > t.remoteGen) t.remoteGen = Number(data.gen);
        onDescription(t, data.sdp);
        break;
      case 'ice': onCandidate(t, data.candidate, data.gen); break;
      case 'cancel': teardown(t, 'cancelled'); break;
      case 'pause': t.remotePaused = true; syncPause(t); break;
      case 'resume': t.remotePaused = false; syncPause(t); break;
      default: break;
    }
  }

  /* ---- WebRTC connection ---- */
  // The certificate is made first and handed to the connection. A browser that makes it in the
  // background can otherwise refuse the very first answer ("no identity available").
  let canMakeCertificates = typeof RTCPeerConnection !== 'undefined' && typeof RTCPeerConnection.generateCertificate === 'function';
  function makeCertificate() {
    if (!canMakeCertificates) return Promise.resolve(null);
    return RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' })
      .catch(() => { canMakeCertificates = false; return null; });
  }

  function newPeer(t) {
    return makeCertificate().then((cert) => {
      if (!isActive(t)) return null;
      let pc;
      const config = { iceServers: signal.iceServers() };
      if (cert) config.certificates = [cert];
      try { pc = new RTCPeerConnection(config); }
      catch (err) { fail(t, 'This browser could not start a direct connection.'); return null; }
      t.pc = pc;
      clearTimeout(t.respondTimer);
      t.connectTimer = setTimeout(() => {
        if (t.state === 'connecting') fail(t, 'Could not reach the other student. Both devices must be able to connect directly — a strict firewall or mobile network can block that.');
      }, CONNECT_TIMEOUT);
      pc.onicecandidate = (e) => {
        if (e.candidate) sendSignal(t.peerId, { k: 'ice', tid: t.id, gen: t.gen, candidate: e.candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => {
        const s = pc.connectionState;
        if ((s === 'failed' || s === 'closed') && isActive(t)) fail(t, 'The direct connection was lost.');
      };
      return pc;
    });
  }

  function newReceiverPeer(t) {
    return newPeer(t).then((pc) => {
      if (!pc) return null;
      pc.ondatachannel = (e) => {
        if (e.channel.label === 'file') bindFileChannel(t, e.channel);
        else if (e.channel.label === 'ctrl') bindCtrlChannel(t, e.channel);
      };
      return pc;
    });
  }

  function describe(pc) {
    return { type: pc.localDescription.type, sdp: pc.localDescription.sdp };
  }

  function startSenderConnection(t) {
    if (t.peer) return;
    t.state = 'connecting';
    notify(t);
    t.peer = newPeer(t).then((pc) => {
      if (!pc || !isActive(t)) return null;
      // Unordered on purpose: one lost packet must not hold back the chunks behind it.
      bindFileChannel(t, pc.createDataChannel('file', { ordered: false }));
      bindCtrlChannel(t, pc.createDataChannel('ctrl', { ordered: true }));
      return pc.createOffer()
        .then((desc) => pc.setLocalDescription(desc))
        .then(() => { sendSignal(t.peerId, { k: 'sdp', tid: t.id, gen: t.gen, sdp: describe(pc) }); return pc; });
    }).catch((err) => { fail(t, 'The transfer could not be started: ' + errText(err)); return null; });
  }

  function onDescription(t, sdp) {
    if (!sdp || (sdp.type !== 'offer' && sdp.type !== 'answer')) return;
    if (!t.peer) {
      if (t.role !== 'receiver' || sdp.type !== 'offer') return;
      t.peer = newReceiverPeer(t);
    }
    const attempt = (t.tries = (t.tries || 0) + 1);
    t.peer.then((pc) => {
      if (!pc || !isActive(t)) return null;
      return pc.setRemoteDescription(sdp)
        .then(() => {
          flushIce(t);
          return sdp.type === 'offer' ? pc.createAnswer().then((desc) => pc.setLocalDescription(desc)) : null;
        })
        .then(() => {
          if (sdp.type !== 'offer') return;
          t.answered = true;
          sendSignal(t.peerId, { k: 'sdp', tid: t.id, gen: t.gen, sdp: describe(pc) });
        })
        .catch((err) => {
          // A brand-new connection sometimes refuses its first answer while the browser is still
          // preparing it. Nothing has been sent yet, so start over with a fresh connection.
          if (sdp.type !== 'offer' || attempt >= 3 || t.answered || !isActive(t)) throw err;
          const old = t.pc;
          t.pc = null;
          t.gen += 1;
          try { if (old) old.close(); } catch (e) { /* ignore */ }
          t.peer = newReceiverPeer(t);
          return onDescription(t, sdp);
        });
    }).catch((err) => fail(t, 'The connection could not be negotiated: ' + errText(err)));
  }

  function onCandidate(t, candidate, gen) {
    if (!candidate) return;
    const item = { candidate, gen: Number(gen) || 1 };
    if (item.gen < t.remoteGen) return;
    if (!t.pc || !t.pc.remoteDescription) { t.pendingIce.push(item); return; }
    t.pc.addIceCandidate(item.candidate).catch(() => {});
  }
  function flushIce(t) {
    const list = t.pendingIce;
    t.pendingIce = [];
    list.forEach((item) => {
      if (t.pc && item.gen >= t.remoteGen) t.pc.addIceCandidate(item.candidate).catch(() => {});
    });
  }

  function bindFileChannel(t, dc) {
    t.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.onopen = () => channelOpen(t);
    dc.onclose = () => { if (isActive(t) && t.state !== 'offered') fail(t, 'The other student closed the transfer.'); };
    dc.onbufferedamountlow = () => { t.waitingBuffer = false; pump(t); };
    if (t.role === 'receiver') dc.onmessage = (e) => onData(t, e.data);
  }

  function bindCtrlChannel(t, ctrl) {
    t.ctrl = ctrl;
    ctrl.onopen = () => channelOpen(t);
    ctrl.onmessage = (e) => onCtrl(t, e.data);
  }

  function channelOpen(t) {
    if (!t.dc || !t.ctrl || t.dc.readyState !== 'open' || t.ctrl.readyState !== 'open') return;
    clearTimeout(t.connectTimer);
    if (t.role !== 'receiver' || t.state !== 'connecting') return;
    t.state = 'transferring';
    t.startedAt = Date.now();
    t.lastTick = performance.now();
    t.lastProgressAt = t.lastTick;
    sendCtrl(t, { k: 'ready', max: sctpMax(t.pc) });   // tells the sender how big a message this device accepts
    ensureTicker();
    notify(t);
  }

  function onCtrl(t, raw) {
    let m;
    try { m = JSON.parse(raw); } catch (err) { return; }
    if (!m || !m.k) return;
    switch (m.k) {
      case 'ready':
        if (t.role === 'sender' && t.state === 'connecting') beginSend(t, Number(m.max) || 0);
        break;
      case 'files':
        if (t.role === 'receiver') onManifestPart(t, m);
        break;
      case 'file':
        if (t.role === 'receiver' && t.state === 'transferring') openNextFile(t, Number(m.i));
        break;
      case 'open':
        if (t.role === 'sender' && t.state === 'transferring' && Number(m.i) === t.nextFile) startFileSend(t, t.nextFile);
        break;
      case 'file-end':
        if (t.role === 'receiver' && Number(m.i) === t.fileIndex) { t.fileEnded = true; maybeFinishFile(t); }
        break;
      case 'file-done':
        if (t.role === 'sender' && t.state === 'transferring' && Number(m.i) === t.fileIndex) {
          t.baseBytes += t.fileSize;
          t.bytes = t.baseBytes;
          if (t.fileIndex + 1 < t.files.length) { t.nextFile = t.fileIndex + 1; sendCtrl(t, { k: 'file', i: t.nextFile }); }
        }
        break;
      case 'ack':
        if (t.role === 'sender' && Number(m.i) === t.fileIndex) {
          t.fileAcked = Math.max(t.fileAcked, Number(m.bytes) || 0);
          if (t.waitingCredit && t.fileSent - t.fileAcked <= WINDOW / 2) { t.waitingCredit = false; pump(t); }
        }
        break;
      case 'pause': t.remotePaused = true; syncPause(t); break;
      case 'resume': t.remotePaused = false; syncPause(t); break;
      case 'cancel': teardown(t, 'cancelled'); break;
      case 'complete': if (t.role === 'sender') teardown(t, 'done'); break;
      default: break;
    }
  }

  /* ---- sender: read chunks in the worker, feed the channel with backpressure ---- */
  function beginSend(t, peerMax) {
    const own = sctpMax(t.pc);
    t.chunk = Math.max(4096, Math.min(MAX_CHUNK, (own || FALLBACK_CHUNK + HEADER) - HEADER, (peerMax || FALLBACK_CHUNK + HEADER) - HEADER));
    t.state = 'transferring';
    t.startedAt = Date.now();
    t.lastTick = performance.now();
    t.lastProgressAt = t.lastTick;
    p2pHost.on(t.id, (m) => {
      if (!isActive(t)) return;
      if (m.ev === 'chunk') {
        t.queue.push(m);
        if (!t.head) { t.head = t.queue.shift(); pump(t); }
      } else if (m.ev === 'read-done') {
        t.readerDone = true;
        if (t.fileIndex >= 0 && !t.endSent) { t.endSent = true; sendCtrl(t, { k: 'file-end', i: t.fileIndex }); }
      } else if (m.ev === 'read-error') {
        fail(t, 'The file could not be read from this computer: ' + m.message);
      }
    });
    sendManifest(t);
    t.nextFile = 0;
    sendCtrl(t, { k: 'file', i: 0 });
    ensureTicker();
    notify(t);
  }

  // The list of files (paths and sizes) goes out in parts small enough for one message.
  function sendManifest(t) {
    const parts = [];
    let cur = [];
    let bytes = 2;
    t.files.forEach((f) => {
      const entry = [f.path, f.size];
      const add = JSON.stringify(entry).length + 1;
      if (cur.length && bytes + add > MANIFEST_BYTES) { parts.push(cur); cur = []; bytes = 2; }
      cur.push(entry);
      bytes += add;
    });
    if (cur.length || !parts.length) parts.push(cur);
    parts.forEach((list, i) => sendCtrl(t, { k: 'files', i, n: parts.length, list }));
  }

  function startFileSend(t, i) {
    const f = t.files[i];
    if (!f) { fail(t, 'The file list changed during the transfer.'); return; }
    t.fileIndex = i;
    t.nextFile = i + 1;
    t.fileSize = f.size;
    t.fileSent = 0;
    t.fileAcked = 0;
    t.queue = [];
    t.head = null;
    t.readerDone = false;
    t.endSent = false;
    t.waitingCredit = false;
    t.waitingBuffer = false;
    const begin = (file) => {
      if (!isActive(t) || t.fileIndex !== i) return;
      p2pHost.send({ cmd: 'read-start', id: t.id, file, chunkSize: t.chunk });
    };
    if (f.file) { begin(f.file); return; }
    Promise.resolve().then(() => f.handle.getFile()).then(begin)
      .catch((err) => fail(t, 'The file “' + f.path + '” could not be read from this computer: ' + errText(err)));
  }

  function pump(t) {
    if (t.role !== 'sender' || t.pumping) return;
    t.pumping = true;
    try {
      while (t.state === 'transferring' && t.dc && t.dc.readyState === 'open') {
        if (!t.head) {
          if (!t.queue.length) break;
          t.head = t.queue.shift();
        }
        // Backpressure 1: bytes the receiver has not yet written to its disk.
        if (t.fileSent - t.fileAcked >= WINDOW) { t.waitingCredit = true; break; }
        // Backpressure 2: bytes still queued inside the data channel.
        if (t.dc.bufferedAmount >= HIGH_WATER) { t.waitingBuffer = true; break; }
        const buffer = t.head.buffer;
        try { t.dc.send(buffer); }
        catch (err) { fail(t, 'Sending failed: ' + errText(err)); return; }
        t.fileSent += buffer.byteLength - HEADER;
        t.bytes = t.baseBytes + t.fileSent;
        t.head = null;
        p2pHost.send({ cmd: 'read-ack', id: t.id, n: 1 });
      }
    } finally {
      t.pumping = false;
    }
  }

  /* ---- receiver: put the chunks back in order, then hand them to the worker ---- */
  function onManifestPart(t, m) {
    if (!Array.isArray(m.list) || !(m.n > 0)) return;
    if (!t.manifest) t.manifest = { parts: new Array(m.n), got: 0 };
    if (m.i < 0 || m.i >= m.n || t.manifest.parts[m.i]) return;
    t.manifest.parts[m.i] = m.list;
    if (++t.manifest.got < m.n) return;
    const files = [];
    t.manifest.parts.forEach((part) => (part || []).forEach((e) => {
      if (Array.isArray(e) && files.length < MAX_FILES) files.push({ path: cleanPath(e[0]), size: Math.max(0, Number(e[1]) || 0) });
    }));
    t.files = files.filter((f) => f.path);
    if (!t.files.length) { fail(t, 'The sender announced an empty folder.'); return; }
    t.size = t.files.reduce((sum, f) => sum + f.size, 0);
  }

  // Create (or reuse) the file a folder entry names, remembering what this download created.
  async function folderFileHandle(t, path) {
    const segs = path.split('/');
    let dir = t.sink.handle;
    for (let i = 0; i < segs.length - 1; i++) {
      let next;
      try { next = await dir.getDirectoryHandle(segs[i]); }
      catch (err) { next = await dir.getDirectoryHandle(segs[i], { create: true }); t.createdDirs.push({ parent: dir, name: segs[i] }); }
      dir = next;
    }
    const name = segs[segs.length - 1];
    let created = false;
    try { await dir.getFileHandle(name); } catch (err) { created = true; }
    const handle = await dir.getFileHandle(name, { create: true });
    if (created) t.createdFiles.push({ dir, name });
    t.curHandle = handle;
    return handle;
  }

  function openNextFile(t, i) {
    const f = t.files[i];
    if (!f) { fail(t, 'The sender announced a file that is not in its list.'); return; }
    t.fileIndex = i;
    t.fileSize = f.size;
    t.fileReceived = 0;
    t.fileOff = 0;
    t.fileWritten = 0;
    t.fileEnded = false;
    t.fileOpen = false;
    t.fileClosing = false;
    t.nextSeq = 0;
    t.reorder = new Map();
    t.curHandle = null;
    t.lastAckBytes = 0;
    t.lastAckAt = 0;
    const open = (handle, crc) => {
      t.writerOpen = true;
      p2pHost.send({
        cmd: 'write-open', id: t.id, mode: t.sink.mode === 'memory' ? 'memory' : 'disk',
        handle: handle || null, mime: t.folder ? '' : t.mime, crc
      });
    };
    if (t.sink.mode === 'memory') { open(null, t.folder); return; }
    if (!t.folder) { open(t.sink.handle, false); return; }
    folderFileHandle(t, f.path)
      .then((handle) => { if (isActive(t) && t.fileIndex === i) open(handle, t.sink.mode === 'opfs'); })
      .catch((err) => fail(t, 'The file “' + f.path + '” could not be created: ' + errText(err)));
  }

  function onData(t, data) {
    if (!(data instanceof ArrayBuffer) || data.byteLength < HEADER) return;
    if (t.state !== 'transferring' && t.state !== 'paused') return;
    if (!t.fileOpen) return;
    const head = new DataView(data);
    const seq = head.getUint32(0);
    const len = head.getUint32(4);
    if (len !== data.byteLength - HEADER) { fail(t, 'A damaged chunk arrived.'); return; }
    t.fileReceived += len;
    if (t.fileReceived > t.fileSize) { fail(t, 'More data arrived than the sender announced.'); return; }
    if (seq < t.nextSeq) return;                        // a duplicate: already written
    t.reorder.set(seq, { data, len });
    drainReorder(t);
  }

  function drainReorder(t) {
    let n = 0;
    while (t.reorder.has(t.nextSeq) && n < 64) {
      const c = t.reorder.get(t.nextSeq);
      t.reorder.delete(t.nextSeq);
      const off = t.fileOff;
      t.fileOff += c.len;
      t.nextSeq++;
      n++;
      p2pHost.send({ cmd: 'write', id: t.id, off, buffer: c.data, start: HEADER, len: c.len }, [c.data]);
    }
    if (n === 64 && t.reorder.size) setTimeout(() => { if (isActive(t)) drainReorder(t); }, 0);
  }

  function ack(t) {
    const now = Date.now();
    if (t.fileWritten - t.lastAckBytes < ACK_BYTES && now - t.lastAckAt < ACK_MS) return;
    t.lastAckBytes = t.fileWritten;
    t.lastAckAt = now;
    sendCtrl(t, { k: 'ack', i: t.fileIndex, bytes: t.fileWritten });
  }

  // The sender says this file is complete and every byte of it is on disk.
  function maybeFinishFile(t) {
    if (!t.fileEnded || !t.fileOpen || t.fileClosing || t.fileWritten < t.fileSize) return;
    t.fileClosing = true;
    p2pHost.send({ cmd: 'write-close', id: t.id });
  }

  // A classic ZIP (stored, no compression) of everything that was received, with every
  // entry inside one folder of its own so that unpacking never scatters the files.
  async function buildZip(entries, prefix) {
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
    const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
    const parts = [];
    const central = [];
    let offset = 0;
    for (const e of entries) {
      const name = enc.encode(prefix ? prefix + '/' + e.path : e.path);
      const data = e.blob || await e.handle.getFile();
      const head = new DataView(new ArrayBuffer(30));
      head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true); head.setUint16(8, 0, true);
      head.setUint16(10, dosTime, true); head.setUint16(12, dosDate, true);
      head.setUint32(14, e.crc >>> 0, true); head.setUint32(18, e.size, true); head.setUint32(22, e.size, true);
      head.setUint16(26, name.length, true); head.setUint16(28, 0, true);
      parts.push(head.buffer, name, data);
      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true); cen.setUint16(10, 0, true);
      cen.setUint16(12, dosTime, true); cen.setUint16(14, dosDate, true);
      cen.setUint32(16, e.crc >>> 0, true); cen.setUint32(20, e.size, true); cen.setUint32(24, e.size, true);
      cen.setUint16(28, name.length, true); cen.setUint16(30, 0, true); cen.setUint16(32, 0, true); cen.setUint16(34, 0, true); cen.setUint16(36, 0, true);
      cen.setUint32(38, 0, true); cen.setUint32(42, offset, true);
      central.push(cen.buffer, name);
      offset += 30 + name.length + e.size;
    }
    let centralSize = 0;
    central.forEach((p) => { centralSize += p.byteLength; });
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(4, 0, true); end.setUint16(6, 0, true);
    end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, centralSize, true); end.setUint32(16, offset, true); end.setUint16(20, 0, true);
    return new Blob(parts.concat(central, [end.buffer]), { type: 'application/zip' });
  }

  async function finalizeReceive(t, m) {
    t.sinkClosed = true;
    let savedAs = 'the file you chose';
    try {
      if (!t.folder) {
        if (t.sink.mode === 'opfs') {
          const file = await t.sink.handle.getFile();
          if (!t.sink.noDownload) triggerDownload(URL.createObjectURL(file), t.name);
          scheduleTempCleanup(t.sink);
          savedAs = 'your Downloads folder';
        } else if (t.sink.mode === 'memory') {
          if (!t.sink.noDownload) triggerDownload(URL.createObjectURL(m.blob), t.name);
          savedAs = 'your Downloads folder';
        }
      } else if (t.sink.mode === 'dir') {
        savedAs = '“' + t.sink.top + '” in the folder you chose';
      } else {
        const blob = await buildZip(t.saved, safeFolderName(t.name));
        if (!t.sink.noDownload) triggerDownload(URL.createObjectURL(blob), t.name + '.zip');
        if (t.sink.mode === 'opfs') scheduleTempCleanup(t.sink);
        savedAs = 'your Downloads folder as ' + t.name + '.zip';
      }
    } catch (err) { /* the data is already on disk; the download prompt is only a convenience */ }
    t.savedAs = savedAs;
    if (!t.server) sendCtrl(t, { k: 'complete' });
    teardown(t, 'done');
  }

  // Receiver: the user picked where to save; tell the sender to start.
  function accept(id, sink) {
    const t = map.get(id);
    if (!t || t.role !== 'receiver' || t.state !== 'offered' || !sink) return false;
    t.sink = sink;
    t.state = 'connecting';
    t.respondTimer = setTimeout(() => {
      if (t.state === 'connecting' && !t.pc) fail(t, 'The sender did not respond. Ask them to send the file again.');
    }, RESPOND_TIMEOUT);
    p2pHost.on(t.id, (m) => {
      if (!isActive(t)) return;
      if (m.ev === 'write-open-ok') {
        t.fileOpen = true;
        sendCtrl(t, { k: 'open', i: t.fileIndex });
      } else if (m.ev === 'written') {
        t.fileWritten = m.bytes;
        t.bytes = t.baseBytes + t.fileWritten;
        ack(t);
        maybeFinishFile(t);
      } else if (m.ev === 'write-closed') {
        const i = t.fileIndex;
        t.writerOpen = false;
        if (t.folder) t.saved.push({ path: t.files[i].path, size: t.fileSize, crc: m.crc, blob: m.blob || null, handle: t.curHandle });
        t.curHandle = null;
        t.baseBytes += t.fileSize;
        t.bytes = t.baseBytes;
        sendCtrl(t, { k: 'file-done', i });
        if (i + 1 >= t.files.length) finalizeReceive(t, m);
      } else if (m.ev === 'write-error') {
        t.writerOpen = false;
        fail(t, m.message);
      }
    });
    sendSignal(t.peerId, { k: 'accept', tid: t.id });
    notify(t);
    return true;
  }

  function decline(id) {
    const t = map.get(id);
    if (!t || t.role !== 'receiver' || t.state !== 'offered') return;
    t.declined = true;
    sendSignal(t.peerId, { k: 'decline', tid: t.id });
    teardown(t, 'cancelled');
  }

  /* ---- pause / resume / cancel ---- */
  function syncPause(t) {
    if (t.state !== 'transferring' && t.state !== 'paused') return;
    const paused = t.localPaused || t.remotePaused;
    if (paused && t.state === 'transferring') {
      t.state = 'paused';
      t.speed = 0;
      if (t.role === 'sender') p2pHost.send({ cmd: 'read-pause', id: t.id });
      else if (t.server && t.abort) { try { t.abort.abort(); } catch (err) { /* already stopped */ } }
      if (t.waitingDisk) { const wake = t.waitingDisk; t.waitingDisk = null; wake(); }
      notify(t);
    } else if (!paused && t.state === 'paused') {
      t.state = 'transferring';
      t.lastTick = performance.now();
      t.lastProgressAt = t.lastTick;
      t.lastBytes = t.bytes;
      if (t.role === 'sender') { p2pHost.send({ cmd: 'read-resume', id: t.id }); pump(t); }
      else if (t.server && t.fileOpen && !t.fileClosing && !t.fileEnded) fetchServerFile(t);
      ensureTicker();
      notify(t);
    }
  }
  function pause(id) {
    const t = map.get(id);
    if (!t || t.state !== 'transferring') return;
    t.localPaused = true;
    sendCtrl(t, { k: 'pause' });
    syncPause(t);
  }
  function resume(id) {
    const t = map.get(id);
    if (!t || t.state !== 'paused') return;
    t.localPaused = false;
    sendCtrl(t, { k: 'resume' });
    syncPause(t);
  }
  function cancel(id) {
    const t = map.get(id);
    if (!isActive(t)) return;
    sendCtrl(t, { k: 'cancel' });
    teardown(t, 'cancelled');
  }

  /* ---- where the receiver's bytes go ---- */
  // A single file:
  //   1) File System Access API: the user chooses the file, chunks go straight to it.
  //   2) Origin-private file system: written to disk by the browser, then handed
  //      to the download manager (Firefox / Safari).
  //   3) In-memory Blob, only for small files when neither is available.
  // A folder:
  //   1) showDirectoryPicker(): the user chooses a folder and the tree is written into a
  //      folder of its own inside it, named after the folder that was sent.
  //   2) Origin-private file system, then handed over as one ZIP download.
  //   3) In-memory ZIP, only for small folders.
  async function chooseSink(name, size, folder) {
    if (folder) {
      if (typeof window.showDirectoryPicker === 'function') {
        try {
          const parent = await window.showDirectoryPicker({ mode: 'readwrite' });
          const top = safeFolderName(name);
          let topCreated = false;
          try { await parent.getDirectoryHandle(top); } catch (err) { topCreated = true; }
          const handle = await parent.getDirectoryHandle(top, { create: true });
          return { mode: 'dir', handle, parent, top, topCreated };
        } catch (err) {
          if (err && err.name === 'AbortError') return null;     // the user closed the dialog
          // Not allowed here (for example an insecure page): try the next option.
        }
      }
      if (size > ZIP_LIMIT) {
        return { mode: 'none', reason: 'This browser cannot save a ' + fmtBytes(size) + ' folder straight to disk. Open the app in Chrome or Edge to choose where to save it.' };
      }
    } else if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: name });
        return { mode: 'fsa', handle };
      } catch (err) {
        if (err && err.name === 'AbortError') return null;     // the user closed the dialog
        // Not allowed here (for example an insecure page): try the next option.
      }
    }
    if (navigator.storage && typeof navigator.storage.getDirectory === 'function') {
      try {
        if (typeof navigator.storage.estimate === 'function') {
          const est = await navigator.storage.estimate();
          if (est && est.quota != null && est.usage != null && est.quota - est.usage < size * 1.05) {
            return { mode: 'none', reason: 'This browser does not have enough free storage for ' + fmtBytes(size) + '. Open the app in Chrome or Edge to choose where to save it.' };
          }
        }
        const root = await navigator.storage.getDirectory();
        const temp = tempName(folder ? '.dir' : '.part');
        if (folder) {
          const handle = await root.getDirectoryHandle(temp, { create: true });
          return { mode: 'opfs', folder: true, handle, tempName: temp };
        }
        const handle = await root.getFileHandle(temp, { create: true });
        return { mode: 'opfs', handle, tempName: temp };
      } catch (err) { /* not available on this origin: try the next option */ }
    }
    if (size > MEMORY_LIMIT) {
      return { mode: 'none', reason: 'This browser cannot save ' + fmtBytes(size) + ' straight to disk. Open the app in Chrome or Edge, which can.' };
    }
    return { mode: 'memory', folder: !!folder };
  }

  function triggerDownload(url, name) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 10 * 60 * 1000);
  }

  function scheduleTempCleanup(sink) {
    setTimeout(() => {
      navigator.storage.getDirectory()
        .then((root) => root.removeEntry(sink.tempName, sink.folder ? { recursive: true } : undefined))
        .catch(() => { /* already removed */ });
    }, 10 * 60 * 1000);
  }

  // Remove leftover temporary downloads from an earlier session.
  async function cleanupTempFiles() {
    try {
      if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') return;
      const root = await navigator.storage.getDirectory();
      const cutoff = Date.now() - 2 * 3600 * 1000;
      for await (const [name, handle] of root.entries()) {
        if (name.indexOf('sokoskool-') !== 0) continue;
        const ext = name.slice(-5);
        if (ext !== '.part' && ext !== '.dir') continue;
        const born = parseInt(name.slice(10).split('-')[0], 36);
        if (born && born < cutoff) {
          try { await root.removeEntry(name, ext === '.dir' ? { recursive: true } : undefined); } catch (err) { /* still in use */ }
        } else if (ext === '.part' && handle.kind === 'file') {
          try { const file = await handle.getFile(); if (file.lastModified < cutoff) await root.removeEntry(name); } catch (err) { /* still in use */ }
        }
      }
    } catch (err) { /* no origin-private storage here */ }
  }

  /* ---- a copy kept on the server: the same receiver, fed over HTTPS ---- */
  // The card for a copy that can be downloaded while its owner is offline.
  function serverDownload(opts) {
    const me = currentUser();
    if (!me || !opts || !opts.copyId) return null;
    const folder = !!opts.folder;
    const t = baseTransfer(uid('t'), 'receiver', opts.peerId || null, String(opts.name || 'file').slice(0, 200), Math.max(0, Number(opts.size) || 0), String(opts.mime || ''));
    t.server = true;
    t.copyId = opts.copyId;
    t.folder = folder;
    t.fileCount = Math.max(1, Number(opts.count) || 1);
    t.kind = opts.kind === 'game' ? 'game' : 'file';
    t.gameId = opts.gameId || null;
    t.messageId = opts.messageId || null;
    map.set(t.id, t);
    notify(t);
    return t;
  }

  // Receiver: the place to save was chosen; pull the file list, then every file.
  function startServer(id, sink) {
    const t = map.get(id);
    if (!t || !t.server || t.state !== 'offered' || !sink) return false;
    t.sink = sink;
    t.state = 'connecting';
    p2pHost.on(t.id, (m) => {
      if (!isActive(t)) return;
      if (m.ev === 'write-open-ok') {
        t.fileOpen = true;
        if (t.state === 'connecting') {
          t.state = 'transferring';
          t.startedAt = Date.now();
          t.lastTick = performance.now();
          t.lastProgressAt = t.lastTick;
          ensureTicker();
          notify(t);
        }
        fetchServerFile(t);
      } else if (m.ev === 'written') {
        t.fileWritten = m.bytes;
        t.bytes = t.baseBytes + t.fileWritten;
        if (t.waitingDisk) { const wake = t.waitingDisk; t.waitingDisk = null; wake(); }
        maybeFinishFile(t);
      } else if (m.ev === 'write-closed') {
        const i = t.fileIndex;
        t.writerOpen = false;
        if (t.folder) t.saved.push({ path: t.files[i].path, size: t.fileSize, crc: m.crc, blob: m.blob || null, handle: t.curHandle });
        t.curHandle = null;
        t.baseBytes += t.fileSize;
        t.bytes = t.baseBytes;
        if (i + 1 >= t.files.length) finalizeReceive(t, m); else openNextFile(t, i + 1);
      } else if (m.ev === 'write-error') {
        t.writerOpen = false;
        fail(t, m.message);
      }
    });
    notify(t);
    cloud.manifest(t.copyId).then((man) => {
      if (!isActive(t)) return;
      t.files = (man.files || []).map((f) => ({ path: cleanPath(f.path), size: Math.max(0, Number(f.size) || 0) })).filter((f) => f.path);
      if (!t.files.length) { fail(t, 'This copy on the server is empty.'); return; }
      t.size = t.files.reduce((sum, f) => sum + f.size, 0);
      t.fileCount = t.files.length;
      openNextFile(t, 0);
    }).catch((err) => fail(t, errText(err) || 'This copy is no longer on the server.'));
    return true;
  }

  // One file of the copy: stream it from the server into the writer. A pause stops the
  // request and a resume asks for the rest (Range), so nothing is downloaded twice.
  async function fetchServerFile(t) {
    const i = t.fileIndex;
    const from = t.fileOff;
    const ctrl = new AbortController();
    t.abort = ctrl;
    let res;
    try {
      res = await fetch(cloud.fileUrl(t.copyId, i), {
        headers: from > 0 ? { Range: 'bytes=' + from + '-' } : undefined,
        signal: ctrl.signal,
        cache: 'no-store'
      });
    } catch (err) {
      if (t.localPaused || !isActive(t)) return;
      fail(t, 'The download from the server was interrupted. Check the connection and try again.');
      return;
    }
    if (!isActive(t) || t.fileIndex !== i) return;
    if (res.status !== 200 && res.status !== 206) {
      fail(t, res.status === 404 || res.status === 410 ? 'This copy is no longer on the server. Ask for it again.' : 'The server refused the download (' + res.status + ').');
      return;
    }
    if (!res.body || typeof res.body.getReader !== 'function') { fail(t, 'This browser cannot stream a download from the server.'); return; }
    const reader = res.body.getReader();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (!isActive(t) || t.fileIndex !== i || t.localPaused) { try { reader.cancel(); } catch (err) { /* stop */ } return; }
        const chunk = next.value;
        if (!chunk || !chunk.byteLength) continue;
        if (t.fileReceived + chunk.byteLength > t.fileSize) { fail(t, 'The server sent more data than it announced.'); return; }
        const buffer = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength ? chunk.buffer : chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
        const off = t.fileOff;
        t.fileOff += buffer.byteLength;
        t.fileReceived += buffer.byteLength;
        p2pHost.send({ cmd: 'write', id: t.id, off, buffer }, [buffer]);
        // Never read far ahead of the disk: at most WINDOW bytes wait in memory.
        while (isActive(t) && !t.localPaused && t.fileReceived - t.fileWritten > WINDOW) {
          await new Promise((resolve) => { t.waitingDisk = resolve; });
        }
      }
    } catch (err) {
      if (t.localPaused || !isActive(t)) return;
      fail(t, 'The download from the server was interrupted. Check the connection and try again.');
      return;
    }
    if (!isActive(t) || t.fileIndex !== i || t.localPaused) return;
    if (t.fileOff !== t.fileSize) { fail(t, 'The download from the server ended early.'); return; }
    t.fileEnded = true;
    maybeFinishFile(t);
  }

  /* ---- loopback self-test: a real WebRTC transfer between two endpoints in this page ---- */
  async function selfTest(sizeMB) {
    const size = clamp(Math.round(Number(sizeMB) || 8), 1, 64) * 1024 * 1024;
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(size, i + 65536)));
    const file = new File([bytes], 'loopback-test.bin', { type: 'application/octet-stream' });
    const a = uid('loop_a');
    const b = uid('loop_b');
    const sender = baseTransfer(uid('t'), 'sender', b, file.name, size, file.type);
    const receiver = baseTransfer(uid('t'), 'receiver', a, file.name, size, file.type);
    sender.files = [{ path: file.name, size, file, handle: null }];
    map.set(sender.id, sender);
    map.set(receiver.id, receiver);
    const previous = sendSignal;
    sendSignal = (to, data) => {
      const target = to === b ? receiver : sender;
      setTimeout(() => { if (map.get(target.id) === target) handleFor(target, target === receiver ? a : b, data); }, 0);
      return true;
    };
    let result;
    let started = 0;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The test timed out.')), 180000);
        const watch = () => {
          if (sender.state === 'done' && receiver.state === 'done') { clearTimeout(timer); resolve(); }
          else if (sender.state === 'error' || receiver.state === 'error') { clearTimeout(timer); reject(new Error(sender.error || receiver.error || 'The test failed.')); }
          else setTimeout(watch, 100);
        };
        started = performance.now();          // the transfer itself, not building the test file
        accept(receiver.id, { mode: 'memory', noDownload: true });
        watch();
      });
      result = { ok: true, bytes: receiver.bytes, ms: performance.now() - started, worker: p2pHost.mode };
    } catch (err) {
      result = { ok: false, error: (err && err.message) || 'The test failed.' };
    }
    sendSignal = previous;
    [sender, receiver].forEach((t) => {
      clearTimeout(t.connectTimer); clearTimeout(t.respondTimer);
      try { if (t.dc) t.dc.close(); } catch (err) { /* ignore */ }
      try { if (t.ctrl) t.ctrl.close(); } catch (err) { /* ignore */ }
      try { if (t.pc) t.pc.close(); } catch (err) { /* ignore */ }
      p2pHost.off(t.id);
      map.delete(t.id);
    });
    return result;
  }

  // Re-offer files whose recipient was offline when the offer was first made.
  signal.on('presence', (userId, online) => {
    if (!online || !userId) return;
    map.forEach((t) => { if (t.role === 'sender' && t.state === 'offered' && t.peerId === userId) announce(t); });
  });
  signal.on('status', () => {
    if (!signal.status().connected) return;
    map.forEach((t) => { if (t.role === 'sender' && t.state === 'offered') announce(t); });
  });

  return {
    onSignal,                     // control messages that arrive through the signaling channel
    offer, accept, decline, pause, resume, cancel,
    serverDownload, startServer,  // a copy kept on the server, for when the owner is offline
    chooseSink, selfTest, cleanupTempFiles,
    isActive,
    get: (id) => map.get(id) || null,
    active: () => Array.from(map.values()).filter(isActive),
    on(fn) { listeners.push(fn); }
  };
})();

/* ---------------------------------------------------------------------
 * 4. Local pickers for sending (a FileSystemFileHandle / directory handle is
 *    kept when the browser offers one, so a game stays linked across reloads)
 * ------------------------------------------------------------------- */
const MAX_FOLDER_FILES = 20000;

function ensureFileInput() {
  let input = $('#p2p-file-input');
  if (!input) {
    input = document.createElement('input');
    input.type = 'file';
    input.id = 'p2p-file-input';
    input.className = 'sr-only';
    input.setAttribute('tabindex', '-1');
    document.body.appendChild(input);
  }
  return input;
}

function pickLocalFile() {
  return new Promise((resolve) => {
    const input = ensureFileInput();
    const useInput = () => {
      input.value = '';
      const finish = (value) => { input.onchange = null; input.oncancel = null; resolve(value); };
      input.onchange = () => {
        const file = input.files && input.files[0];
        finish(file ? { file, handle: null } : null);
      };
      input.oncancel = () => finish(null);       // the dialog was closed without choosing
      input.click();
    };
    if (typeof window.showOpenFilePicker === 'function') {
      window.showOpenFilePicker()
        .then((handles) => {
          if (!handles || !handles[0]) { resolve(null); return null; }
          return handles[0].getFile().then((file) => resolve({ file, handle: handles[0] }));
        })
        .catch((err) => {
          if (err && err.name === 'AbortError') resolve(null); else useInput();
        });
      return;
    }
    useInput();
  });
}

function ensureFolderInput() {
  let input = $('#p2p-folder-input');
  if (!input) {
    input = document.createElement('input');
    input.type = 'file';
    input.id = 'p2p-folder-input';
    input.className = 'sr-only';
    input.setAttribute('tabindex', '-1');
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.multiple = true;
    document.body.appendChild(input);
  }
  return input;
}

// List every file under a directory handle: [{ path, size, file, handle }].
async function walkDirectory(dir) {
  const files = [];
  const walk = async (d, prefix, depth) => {
    if (depth > 32) return;
    for await (const entry of d.entries()) {
      if (files.length >= MAX_FOLDER_FILES) return;
      const name = entry[0];
      const handle = entry[1];
      if (handle.kind === 'directory') { await walk(handle, prefix + name + '/', depth + 1); continue; }
      const file = await handle.getFile();
      files.push({ path: prefix + name, size: file.size, file, handle });
    }
  };
  await walk(dir, '', 0);
  return { name: dir.name, handle: dir, files, total: files.reduce((sum, f) => sum + f.size, 0) };
}

// Pick a whole folder on this computer. The bytes are never copied: only
// handles (or File objects for the session) are kept.
function pickLocalFolder() {
  const viaInput = () => new Promise((resolve) => {
    const input = ensureFolderInput();
    input.value = '';
    const finish = (value) => { input.onchange = null; input.oncancel = null; resolve(value); };
    input.onchange = () => {
      const list = Array.from(input.files || []);
      if (!list.length) { finish(null); return; }
      const top = String(list[0].webkitRelativePath || '').split('/')[0] || 'folder';
      const files = list.slice(0, MAX_FOLDER_FILES).map((f) => ({
        path: f.webkitRelativePath || top + '/' + f.name, size: f.size, file: f, handle: null
      }));
      finish({ name: top, handle: null, files, total: files.reduce((sum, f) => sum + f.size, 0) });
    };
    input.oncancel = () => finish(null);
    input.click();
  });
  if (typeof window.showDirectoryPicker !== 'function') return viaInput();
  return window.showDirectoryPicker({ mode: 'read' })
    .then((dir) => walkDirectory(dir))
    .catch((err) => { if (err && err.name === 'AbortError') return null; return viaInput(); });
}
