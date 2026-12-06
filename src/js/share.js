/* =====================================================================
   SokoSkool — games shared straight from the owner's device (peer to peer).

   Supabase is used for one thing only here: a few kilobytes of text that
   introduce the two browsers to each other (Realtime "broadcast" messages).
   The game itself never touches a server — it goes from the owner's disk to
   the other student's disk over WebRTC, so its size is limited only by the
   two devices, not by the 1 GB of project storage or by a 50 MB upload.

     owner (online)                          student
     --------------                          -------
     OPFS copy of the game  ──WebRTC──►  disk (File System Access)
                                          or a normal browser download

   * The owner picks a file or a whole folder once. A folder is zipped here
     and the ZIP is kept in the browser's own storage (OPFS), so the owner
     does not have to keep the tab open on that folder afterwards.
   * While the owner's tab is open the game is "shareable"; the card says so
     and the download button asks the owner for the file.
   * The student's copy is written straight to disk in pieces, so a 10 GB
     game does not have to fit in memory.
   * If the owner is offline the app says exactly that instead of pretending.
   ===================================================================== */

const SHARE_STUN = [{ urls: 'stun:stun.l.google.com:19302' }];
const SHARE_CHUNK = 16 * 1024;               // small enough for every browser
const SHARE_HIGH_WATER = 1024 * 1024;        // never push more than this into the channel

const shareRooms = new Map();                // owner id -> { channel, peers: Map }
const shareWaiting = new Map();              // nonce -> { ownerId, gameId, onProgress }
const shareIncoming = new Map();             // nonce -> { pc, sink, received, total }
const shareOutgoing = new Map();             // nonce -> { pc, channel, file, name, size }
let shareStore = null;                       // OPFS 'shared' directory

/* ---------------------------------------------------------------------
 * Where the owner's copy lives: the browser's private file system (OPFS)
 * ------------------------------------------------------------------- */
async function shareStorage() {
  if (shareStore) return shareStore;
  if (!navigator.storage || !navigator.storage.getDirectory) throw new Error('This browser cannot keep a copy of the game. Use Chrome, Edge or a Chromium browser.');
  const root = await navigator.storage.getDirectory();
  shareStore = await root.getDirectoryHandle('shared-games', { create: true });
  return shareStore;
}

async function sharePut(gameId, file, onProgress) {
  const dir = await shareStorage();
  const handle = await dir.getFileHandle(gameId + '.zip', { create: true });
  const writer = await handle.createWritable();
  const reader = file.stream().getReader();
  let done = 0;
  for (;;) {
    const { value, done: finished } = await reader.read();
    if (finished) break;
    await writer.write(value);
    done += value.byteLength;
    if (onProgress) onProgress(done, file.size);
  }
  await writer.close();
  return { name: gameId + '.zip', size: file.size };
}

async function shareGet(gameId) {
  try {
    const dir = await shareStorage();
    const handle = await dir.getFileHandle(gameId + '.zip');
    const file = await handle.getFile();
    return file && file.size ? file : null;
  } catch (err) {
    return null;
  }
}

async function shareRemove(gameId) {
  try {
    const dir = await shareStorage();
    await dir.removeEntry(gameId + '.zip');
    return true;
  } catch (err) { return false; }
}

// Is the copy still on this device? (the games list asks this per card)
const shareHas = (key) => shareGet(key).then((f) => !!f);
const shareHasGame = (game) => !!(game && game.file && game.file.key) && shareGet(game.file.key).then((f) => !!f);

/* ---------------------------------------------------------------------
 * Signaling: Supabase Realtime broadcast, nothing stored
 * ------------------------------------------------------------------- */
function shareConn() {
  try { const live = cloud.client(); if (live) return live; } catch (err) { /* fall through */ }
  return window.supabase && window.SOKOSKOOL_CONFIG
    ? window.supabase.createClient(window.SOKOSKOOL_CONFIG.SUPABASE_URL, window.SOKOSKOOL_CONFIG.SUPABASE_KEY)
    : null;
}

function shareRoom(ownerId) {
  if (shareRooms.has(ownerId)) return shareRooms.get(ownerId);
  const sb = shareConn();
  if (!sb) throw new Error('No connection to the signaling service.');
  const room = { channel: null, peers: new Map(), ownerId };
  const channel = sb.channel('soko-share-' + ownerId, { config: { broadcast: { self: false } } });
  room.channel = channel;
  channel.on('broadcast', { event: 'sdp' }, (msg) => shareOnSdp(ownerId, msg.payload || msg));
  channel.on('broadcast', { event: 'ice' }, (msg) => shareOnIce(ownerId, msg.payload || msg));
  channel.on('broadcast', { event: 'hello' }, (msg) => shareOnHello(ownerId, msg.payload || msg));
  channel.subscribe((status) => shareLog('room ' + ownerId.slice(0, 8) + ' -> ' + status));
  shareRooms.set(ownerId, room);
  return room;
}

const SHARE_DEBUG = /[?&]debug=1\b/.test(location.search);
function shareLog(...args) { if (SHARE_DEBUG) console.log('[share]', ...args); }

const shareSend = (ownerId, event, payload) => {
  const room = shareRoom(ownerId);
  shareLog('send', event, JSON.stringify(payload).slice(0, 90));
  if (room.channel) room.channel.send({ type: 'broadcast', event, payload });
};

/* ---------------------------------------------------------------------
 * Owner side: answer a "hello" and stream the game
 * ------------------------------------------------------------------- */
async function shareOnHello(ownerId, msg) {
  const me = currentUser();
  shareLog('hello in', me && me.id.slice(0, 8), msg && msg.from && msg.from.slice(0, 8), msg && msg.gameId);
  if (!me || me.id !== ownerId) return;              // only the owner answers
  if (!msg || !msg.from || !msg.gameId) return;
  if (msg.from === me.id) return;
  const game = state.games.find((g) => String(g.id) === String(msg.gameId));
  if (!game) return;
  const key = game.file && game.file.key;
  const file = key ? await shareGet(key) : null;
  if (!file) { shareLog('no local copy for', game.title, key); shareSend(ownerId, 'sdp', { type: 'unavailable', to: msg.from, nonce: msg.nonce }); return; }
  const pc = new RTCPeerConnection({ iceServers: SHARE_STUN });
  const dataChannel = pc.createDataChannel('soko-game', { ordered: true });
  dataChannel.binaryType = 'arraybuffer';
  dataChannel.bufferedAmountLowThreshold = SHARE_CHUNK * 4;
  const nonce = msg.nonce;
  shareOutgoing.set(nonce, { pc, channel: dataChannel, file, name: game.file && game.file.name ? game.file.name : game.title + '.zip', size: file.size, to: msg.from });
  dataChannel.onopen = () => toast('Sharing “' + game.title + '” with ' + (msg.fromName || 'a student') + '…', 'success');
  dataChannel.onerror = (e) => shareLog('channel error', e && e.error && e.error.message);
  dataChannel.onclose = () => { shareLog('channel closed, buffered', dataChannel.bufferedAmount); shareOutgoing.delete(nonce); };
  dataChannel.onmessage = (e) => shareOwnerMessage(nonce, e.data, dataChannel);
  pc.onicecandidate = (e) => { if (e.candidate) shareSend(ownerId, 'ice', { to: msg.from, nonce, candidate: e.candidate }); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') shareOutgoing.delete(nonce); };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  shareSend(ownerId, 'sdp', { type: 'offer', to: msg.from, nonce, sdp: pc.localDescription });
}

async function shareOwnerMessage(nonce, data, channel) {
  const entry = shareOutgoing.get(nonce);
  if (!entry) return;
  let msg = null;
  if (typeof data === 'string') { try { msg = JSON.parse(data); } catch (err) { return; } }
  if (!msg || msg.op !== 'want') return;
  const file = entry.file;
  channel.send(JSON.stringify({ op: 'file', name: entry.name, size: file.size }));
  const reader = file.stream().getReader();
  let sent = 0;
  const waitForRoom = () => new Promise((res) => {
    if (channel.bufferedAmount < SHARE_HIGH_WATER) return res();
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(timer); channel.onbufferedamountlow = null; res(); } };
    const timer = setTimeout(finish, 100);
    channel.onbufferedamountlow = finish;
  });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      // Cut every read into small pieces and never outrun the channel.
      for (let offset = 0; offset < value.byteLength; offset += SHARE_CHUNK) {
        if (channel.readyState !== 'open') throw new Error('The connection closed');
        await waitForRoom();
        const piece = value.slice(offset, Math.min(offset + SHARE_CHUNK, value.byteLength));
        channel.send(piece);
        sent += piece.byteLength;
      }
    }
    await waitForRoom();
    channel.send(JSON.stringify({ op: 'done' }));
    shareLog('sent', sent, 'of', file.size);
  } catch (err) {
    shareLog('send failed', err && err.message);
    try { channel.send(JSON.stringify({ op: 'error', message: String(err && err.message || err) })); } catch (e) { /* closed */ }
  }
  shareOutgoing.delete(nonce);
}

/* ---------------------------------------------------------------------
 * Receiver side
 * ------------------------------------------------------------------- */
function shareOnSdp(ownerId, msg) {
  if (!msg || !msg.nonce) return;
  if (msg.type === 'unavailable') {
    shareFinishProgress(msg.nonce, 'The owner is online but the game is no longer on their device.');
    return;
  }
  // The student (who asked) gets the offer and answers it.
  const waiting = shareWaiting.get(msg.nonce);
  if (waiting && msg.type === 'offer' && !shareIncoming.has(msg.nonce)) {
    shareAcceptOffer(ownerId, msg, waiting).catch((err) => shareFinishProgress(msg.nonce, 'The connection could not be made: ' + (err && err.message ? err.message : err)));
    return;
  }
  // The owner gets the answer and can start sending.
  const sending = shareOutgoing.get(msg.nonce);
  if (sending && msg.type === 'answer' && sending.pc) {
    sending.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp))
      .then(() => flushIce(sending))
      .catch(() => {});
    return;
  }
  const entry = shareIncoming.get(msg.nonce);
  if (entry && entry.pc && msg.type === 'answer' && entry.pc.signalingState === 'have-local-offer') {
    entry.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp)).catch(() => {});
  }
}

// Candidates that arrive before the description are kept, then played back.
function flushIce(entry) {
  if (!entry || !entry.pc || !entry.pc.remoteDescription) return;
  (entry.pendingIce || []).forEach((c) => entry.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
  entry.pendingIce = [];
}

function shareOnIce(ownerId, msg) {
  if (!msg || !msg.candidate) return;
  shareLog('ice in');
  const entry = shareIncoming.get(msg.nonce) || shareWaiting.get(msg.nonce) || shareOutgoing.get(msg.nonce);
  if (!entry) { shareLog('ice dropped: unknown nonce'); return; }
  if (!entry.pc) { entry.pendingIce = entry.pendingIce || []; entry.pendingIce.push(msg.candidate); return; }
  if (entry.pc.remoteDescription) entry.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
  else { entry.pendingIce = entry.pendingIce || []; entry.pendingIce.push(msg.candidate); }
}

async function shareAcceptOffer(ownerId, msg, waiting) {
  const pc = new RTCPeerConnection({ iceServers: SHARE_STUN });
  const nonce = msg.nonce;
  const entry = { pc, ownerId, gameId: waiting.gameId, onProgress: waiting.onProgress, sink: waiting.sink || null, received: 0, total: 0, name: '', queue: [] };
  shareIncoming.set(nonce, entry);
  shareWaiting.delete(nonce);
  pc.onicecandidate = (e) => { if (e.candidate) shareSend(ownerId, 'ice', { to: msg.to, nonce, candidate: e.candidate }); };
  pc.ondatachannel = (event) => {
    const channel = event.channel;
    shareLog('data channel received');
    channel.binaryType = 'arraybuffer';
    channel.onmessage = (e) => shareReceiverMessage(nonce, e.data);
    channel.onopen = () => { shareLog('data channel open'); channel.send(JSON.stringify({ op: 'want', gameId: entry.gameId })); };
    channel.onclose = () => shareLog('data channel closed');
  };
  pc.onconnectionstatechange = () => shareLog('connection', pc.connectionState);
  await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
  flushIce(entry);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  shareSend(ownerId, 'sdp', { type: 'answer', to: msg.to, nonce, sdp: pc.localDescription });
}

async function shareReceiverMessage(nonce, data) {
  const entry = shareIncoming.get(nonce);
  if (!entry) return;
  if (typeof data === 'string') {
    let msg = null;
    try { msg = JSON.parse(data); } catch (err) { return; }
    if (msg.op === 'file') {
      entry.total = Number(msg.size) || 0;
      entry.name = msg.name || entry.name || 'game.zip';
      entry.received = 0;
      if (!entry.sink) entry.sink = await shareOpenSink(entry.name, entry.total);
      if (entry.onProgress) entry.onProgress(0, entry.total, entry.name);
    } else if (msg.op === 'done') {
      await shareCloseSink(entry);
      shareFinishProgress(nonce, null);
      toast('“' + entry.name + '” arrived from the owner’s device.', 'success');
      shareIncoming.delete(nonce);
    } else if (msg.op === 'error') {
      shareFinishProgress(nonce, msg.message || 'The transfer stopped.');
    }
    return;
  }
  // Binary piece
  const buffer = data instanceof ArrayBuffer ? data : await new Response(data).arrayBuffer();
  if (!entry.sink) { entry.queue.push(buffer); return; }
  while (entry.queue.length) {
    const waiting = entry.queue.shift();
    if (entry.sink.kind === 'disk') await entry.sink.writable.write(new Uint8Array(waiting));
    else entry.sink.parts.push(new Uint8Array(waiting));
    entry.received += waiting.byteLength;
  }
  if (entry.sink.kind === 'disk') await entry.sink.writable.write(new Uint8Array(buffer));
  else entry.sink.parts.push(new Uint8Array(buffer));
  entry.received += buffer.byteLength;
  if (entry.onProgress) entry.onProgress(entry.received, entry.total, entry.name);
  if (shareProgress) shareProgress(nonce, entry.received, entry.total, entry.name);
}

/* Writing the arriving game straight to disk --------------------------- */
async function shareOpenSink(name, total) {
  const safe = String(name || 'game.zip').replace(/[^\w .()-]+/g, '_');
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: safe,
        types: [{ description: 'Game file', accept: { 'application/zip': ['.zip'] } }]
      });
      const writable = await handle.createWritable();
      return { kind: 'disk', writable, name: safe };
    } catch (err) {
      // No picker, or the browser refused it: the file is collected and
      // handed over as one download when the last piece arrives.
      shareLog('picker unavailable, collecting in memory');
    }
  }
  // No picker: keep the pieces and hand over one download at the end.
  return { kind: 'memory', parts: [], name: safe, total };
}

async function shareCloseSink(entry) {
  const sink = entry.sink;
  if (!sink) return;
  if (sink.kind === 'disk') { try { await sink.writable.close(); } catch (err) { /* already closed */ } }
  else {
    const blob = new Blob(sink.parts, { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    triggerDownload(url, sink.name);
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    sink.parts.length = 0;
  }
  entry.sink = null;
}

/* ---------------------------------------------------------------------
 * Public: ask the owner for a game
 * ------------------------------------------------------------------- */
async function shareDownload(game, onProgress) {
  const me = currentUser();
  if (!me) return false;
  const ownerId = game.ownerId;
  if (ownerId === me.id) { toast('That is your own game — it is on your device.', 'error'); return false; }
  if (!navigator.onLine) { toast('You are offline.', 'error'); return false; }
  const nonce = uid('px');
  // Ask where the file should go before a single byte arrives: on a real
  // browser this opens the save dialog, and waiting here cannot lose data.
  let sink = null;
  try {
    sink = await shareOpenSink(game.file && game.file.name ? game.file.name : game.title + '.zip', game.file ? game.file.size : 0);
  } catch (err) {
    toast('The download was cancelled.', '');
    return false;
  }
  shareWaiting.set(nonce, { ownerId, gameId: game.id, onProgress, sink });
  shareProgress = (id, done, total, name) => {
    if (id !== nonce) return;
    shareProgressUI(done, total, name);
  };
  shareRoom(ownerId);
  shareSend(ownerId, 'hello', { from: me.id, fromName: firstName(me.fullName), gameId: game.id, nonce });
  shareProgressUI(0, 0, game.file && game.file.name ? game.file.name : game.title);
  const timeout = setTimeout(() => {
    if (shareWaiting.has(nonce) || shareIncoming.has(nonce)) {
      shareWaiting.delete(nonce);
      shareFinishProgress(nonce, 'No answer from the owner. They must have SokoSkool open in a tab right now — peek-to-peer only works while both of you are online.');
    }
  }, 25000);
  shareTimeouts.set(nonce, timeout);
  return true;
}

let shareProgress = null;
const shareTimeouts = new Map();

function shareFinishProgress(nonce, error) {
  const t = shareTimeouts.get(nonce);
  if (t) { clearTimeout(t); shareTimeouts.delete(nonce); }
  const entry = shareIncoming.get(nonce);
  if (entry && entry.pc) { try { entry.pc.close(); } catch (err) {} }
  shareIncoming.delete(nonce);
  shareWaiting.delete(nonce);
  if (error) {
    shareProgressUI(0, 0, '');
    toast(error, 'error');
  }
}

function shareProgressUI(done, total, name) {
  const box = document.getElementById('share-progress');
  if (!box) return;
  const pct = total ? Math.round((done / total) * 100) : 0;
  box.hidden = false;
  box.innerHTML = '<span class="small">' + (total
    ? 'Receiving ' + esc(name || 'game') + ' — ' + pct + '% (' + fmtBytes(done) + ' of ' + fmtBytes(total) + ')'
    : 'Asking ' + esc(name || 'the owner') + '…') + '</span>' +
    '<div class="tcard__bar"><i style="width:' + pct + '%"></i></div>';
  if (total && done >= total) setTimeout(() => { box.hidden = true; box.innerHTML = ''; }, 2500);
}

/* Keep the owner's rooms open while the tab lives, for every game id. */
function shareListenAsOwner() {
  const me = currentUser();
  if (!me) return;
  const mine = state.games.filter((g) => g.ownerId === me.id && g.file && g.file.p2p);
  mine.forEach((g) => shareRoom(me.id));
  if (mine.length) window.__sokoskoolSharing = mine.length;
}
