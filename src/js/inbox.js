/* =====================================================================
   SokoSkool — inbox: direct messages and file attachments.

   Messages are rows in the `messages` table, so a conversation is the
   same on every phone and computer and updates arrive live. A file message
   is a card: the file itself is uploaded to the `files` bucket, and the
   card keeps its public link, name and size. The recipient downloads it
   with one click, whenever they want — the sender does not have to be
   online.

   While a chat is open the two students also see two live notices:
   "… is typing" (the `typing_status` table) and the Sent → Seen status of
   each message.
   ===================================================================== */
let typingPeers = new Map();       // student id -> time until which "… is typing" stays visible
const fileUploads = new Map();     // message id -> { bytes, total } while this tab uploads

/* ---------------------------------------------------------------------
 * Data helpers
 * ------------------------------------------------------------------- */
function messagePreview(msg) {
  if (!msg) return '';
  if (msg.type === 'file') return 'File: ' + ((msg.file && msg.file.name) || 'file');
  return msg.text || '';
}

function threadMessages(peerId) {
  const me = currentUser();
  if (!me) return [];
  return state.messages
    .filter((m) => (m.from === me.id && m.to === peerId) || (m.from === peerId && m.to === me.id))
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

function threads() {
  const me = currentUser();
  const map = new Map();
  if (!me) return [];
  state.messages.forEach((m) => {
    if (m.from !== me.id && m.to !== me.id) return;
    const peerId = m.from === me.id ? m.to : m.from;
    const peer = person(peerId);
    if (!peer) return;
    let th = map.get(peerId);
    if (!th) { th = { peerId, peer, messages: [], unread: 0, last: null }; map.set(peerId, th); }
    th.messages.push(m);
    if (m.to === me.id && !m.read) th.unread++;
    if (!th.last || m.createdAt >= th.last.createdAt) th.last = m;
  });
  return Array.from(map.values()).sort((a, b) => b.last.createdAt - a.last.createdAt);
}

function unreadCount() {
  const me = currentUser();
  if (!me) return 0;
  return state.messages.filter((m) => m.to === me.id && !m.read).length;
}

function updateNavBadges() {
  // The bell: unread notifications of this student.
  const notes = (state.notifications || []).filter((x) => !x.read).length;
  const noteText = notes ? String(notes > 99 ? '99+' : notes) : '';
  $$('[data-note-count]').forEach((slot) => {
    slot.textContent = noteText;
    slot.hidden = !noteText;
  });
  const bell = $('.bell');
  if (bell) {
    let badge = bell.querySelector('.bell__count');
    if (!noteText) { if (badge) badge.remove(); }
    else {
      if (!badge) { badge = document.createElement('span'); badge.className = 'bell__count'; bell.appendChild(badge); }
      if (badge.textContent !== noteText) badge.textContent = noteText;
    }
  }
  const n = unreadCount();
  const text = n ? String(n > 99 ? '99+' : n) : '';
  $$('[data-unread-slot]').forEach((slot) => {
    let b = slot.firstChild;
    if (!text) { if (b) slot.removeChild(b); return; }
    if (!b) {
      b = document.createElement('span');
      b.className = slot.classList.contains('nav__slot') ? 'nav__count' : 'bottomnav__badge';
      slot.appendChild(b);
    }
    if (b.textContent !== text) b.textContent = text;
  });
}

function chatNearBottom() {
  const body = $('#chat-body');
  return !body || body.scrollHeight - body.scrollTop - body.clientHeight < 160;
}

// The cloud delivered a new list of this student's messages.
function onMessagesChanged(list, before) {
  const me = currentUser();
  if (!me) return;
  const known = new Set(before.map((m) => m.id));
  const openPeer = ui.route === 'inbox' ? ui.inboxPeerId : null;
  let arrived = false;
  list.forEach((m) => {
    if (known.has(m.id) || m.to !== me.id) return;
    arrived = true;
    if (openPeer !== m.from && Date.now() - m.createdAt < 300000) {
      const from = getUser(m.from);
      toast((from ? firstName(from.fullName) : 'Someone') + ': ' + messagePreview(m).slice(0, 80), 'success');
    }
  });
  if (arrived && openPeer) ui.inboxScrollBottom = chatNearBottom();
  if (openPeer) markThreadRead();
  scheduleRender();
}

/* ---------------------------------------------------------------------
 * File cards
 * ------------------------------------------------------------------- */
function fileCardParts(msg, me) {
  const f = msg.file || { name: 'file', size: 0, type: '' };
  const mine = msg.from === me.id;
  const up = fileUploads.get(msg.id);
  let status = '', tone = '', actions = '', showBar = false, pct = 0;
  const btn = (action, label, cls, iconName) =>
    '<button type="button" class="btn ' + cls + ' btn-sm" data-action="' + action + '" data-id="' + esc(msg.id) + '">' + icon(iconName) + label + '</button>';
  if (msg.status === 'uploading') {
    showBar = true;
    pct = up && up.total ? Math.min(100, Math.floor(up.bytes / up.total * 100)) : 0;
    status = 'Uploading to the cloud… <b>' + pct + '%</b>' + (up ? ' · ' + fmtBytes(up.bytes) + ' of ' + fmtBytes(up.total) : '');
    if (mine) actions = '<button type="button" class="btn btn-ghost btn-sm" data-action="file-cancel" data-id="' + esc(msg.id) + '">Cancel upload</button>';
  } else if (msg.status === 'failed') {
    status = 'The upload failed' + (msg.error ? ': ' + esc(msg.error) : '.');
    tone = 'warn';
    if (mine) actions = btn('file-retry', 'Try again', 'btn-outline', 'upload');
  } else if (msg.status === 'cancelled') {
    status = 'The upload was cancelled.';
    tone = 'muted';
    if (mine) actions = btn('file-retry', 'Send again', 'btn-outline', 'upload');
  } else if (!f.url && !(Array.isArray(f.parts) && f.parts.length)) {
    status = 'This file is not available any more.';
    tone = 'muted';
  } else {
    const inPieces = Array.isArray(f.parts) && f.parts.length;
    status = icon('cloud') + ' Stored in the cloud' + (inPieces ? ' in ' + f.parts.length + ' pieces' : '') +
      ' — downloads any time, even while ' + (mine ? 'they are' : 'the sender is') + ' offline.';
    tone = 'ok';
    actions = '<button type="button" class="btn btn-primary btn-sm" data-action="file-download" data-id="' + esc(msg.id) + '">' + icon('download') + 'Download</button>';
  }
  return { status, tone, actions, showBar, pct };
}

function fileCardHTML(msg, me) {
  const f = msg.file || { name: 'file', size: 0, type: '' };
  const p = fileCardParts(msg, me);
  return '<div class="tcard" data-file-card data-msg-id="' + esc(msg.id) + '">' +
    '<div class="tcard__head"><span class="tcard__icon">' + icon('file') + '</span>' +
      '<span class="tcard__meta"><span class="tcard__name truncate">' + esc(f.name) + '</span>' +
      '<span class="tcard__size">' + fmtBytes(f.size) + (f.type ? ' · ' + esc(f.type) : '') + '</span></span></div>' +
    '<div class="tcard__bar"' + (p.showBar ? '' : ' hidden') + ' data-tc-bar><i style="width:' + p.pct + '%"></i></div>' +
    '<div class="tcard__status' + (p.tone ? ' tcard__status--' + p.tone : '') + '" data-tc-status>' + p.status + '</div>' +
    '<div class="tcard__actions"' + (p.actions ? '' : ' hidden') + ' data-tc-actions>' + p.actions + '</div>' +
  '</div>';
}

// Refresh only the parts that changed, so buttons are not replaced mid-click.
function updateFileCards() {
  const me = currentUser();
  if (!me) return;
  $$('[data-file-card]').forEach((el) => {
    const msg = state.messages.find((m) => m.id === el.dataset.msgId);
    if (!msg || msg.status !== 'uploading') return;
    const p = fileCardParts(msg, me);
    const bar = $('[data-tc-bar]', el);
    const status = $('[data-tc-status]', el);
    if (bar) { const fill = $('i', bar); if (fill) fill.style.width = p.pct + '%'; }
    if (status) status.innerHTML = p.status;
  });
}

/* ---------------------------------------------------------------------
 * Inbox screens
 * ------------------------------------------------------------------- */
function cloudPillHTML() {
  if (navigator.onLine === false) return '<span class="conn conn--off">' + icon('alert') + 'Offline — reconnecting</span>';
  if (!cloud.live()) return '<span class="conn conn--off">' + icon('alert') + 'Connecting to the cloud…</span>';
  return '<span class="conn conn--server">' + icon('wifi') + 'Live · cloud</span>';
}

function threadRowHTML(th, me, active) {
  const p = th.peer;
  const last = th.last;
  const online = isOnline(th.peerId);
  const preview = (last.from === me.id ? 'You: ' : '') + messagePreview(last);
  return '<li><button type="button" class="thread' + (active ? ' is-active' : '') + '" data-action="inbox-open" data-id="' + esc(th.peerId) + '">' +
    '<span class="thread__avatar">' + avatarHTML(p, 48) + '<i class="presence' + (online ? ' is-online' : '') + '" data-presence-for="' + esc(th.peerId) + '"></i></span>' +
    '<span class="thread__body">' +
      '<span class="thread__top"><span class="thread__name"><span class="truncate">' + esc(p.fullName) + '</span>' + (p.verified ? badge(14) : '') + '</span>' +
        '<span class="thread__time">' + timeAgo(last.createdAt) + '</span></span>' +
      '<span class="thread__bottom"><span class="thread__preview">' + esc(preview) + '</span>' +
        '<span class="thread__typing" data-typing-for="' + esc(th.peerId) + '">typing…</span>' +
        (th.unread ? '<span class="thread__unread">' + th.unread + '</span>' : '') + '</span>' +
    '</span></button></li>';
}

function threadListHTML(me, activePeerId) {
  const q = ui.inboxSearch.trim().toLowerCase();
  const list = threads().filter((th) => !q || th.peer.fullName.toLowerCase().indexOf(q) !== -1 || th.peer.className.toLowerCase().indexOf(q) !== -1);
  if (!list.length) {
    return '<li class="threads__empty">' + (q ? 'No conversations match your search.' :
      'No conversations yet. Start one with a classmate — messages and files reach them right away.') + '</li>';
  }
  return list.map((th) => threadRowHTML(th, me, th.peerId === activePeerId)).join('');
}

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const yesterday = new Date(today.getTime() - 86400000);
  if (sameDay(d, today)) return 'Today';
  if (sameDay(d, yesterday)) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

function messagesHTML(me, msgs) {
  if (!msgs.length) {
    return '<div class="chat__empty"><div class="empty__icon">' + icon('mail') + '</div>' +
      '<h3>Say hello</h3><p>Messages stay between the two of you. Use the paperclip to send a file: it is stored in the cloud, so they can download it at any time.</p></div>';
  }
  let html = '';
  let lastDay = '';
  msgs.forEach((m) => {
    const day = dayLabel(m.createdAt);
    if (day !== lastDay) { html += '<div class="chat__day"><span>' + day + '</span></div>'; lastDay = day; }
    const mine = m.from === me.id;
    html += '<div class="msg' + (mine ? ' msg--mine' : '') + (m.type === 'file' ? ' msg--file' : '') + '" data-msg-id="' + esc(m.id) + '">' +
      (m.type === 'file' ? fileCardHTML(m, me) : '<div class="bubble">' + esc(m.text) + '</div>') +
      '<span class="msg__time">' + timeAgo(m.createdAt) + (mine ? receiptHTML(m) : '') + '</span></div>';
  });
  return html;
}

function chatHTML(me, th) {
  const p = th.peer;
  const online = isOnline(p.id);
  return '<div class="chat">' +
    '<header class="chat__head">' +
      '<button type="button" class="icon-btn chat__back" data-action="inbox-back" aria-label="Back to conversations">' + icon('arrowLeft') + '</button>' +
      '<button type="button" class="chat__user" data-action="chat-user" data-id="' + esc(p.id) + '">' +
        '<span class="chat__avatar">' + avatarHTML(p, 40) + '<i class="presence' + (online ? ' is-online' : '') + '" data-presence-for="' + esc(p.id) + '"></i></span>' +
        '<span class="chat__who"><span class="chat__name"><span class="truncate">' + esc(p.fullName) + '</span>' + (p.verified ? badge(15) : '') + '</span>' +
        '<span class="chat__sub">' + esc(p.className) + ' · <b class="online-label' + (online ? ' is-online' : '') + '" data-presence-label="' + esc(p.id) + '">' + (online ? 'online' : 'offline') + '</b>' +
        '<b class="typing-label" data-typing-for="' + esc(p.id) + '">typing…</b></span></span></button>' +
      '<button type="button" class="btn btn-outline btn-sm chat__file" data-action="inbox-send-file">' + icon('clip') + '<span>Send file</span></button>' +
    '</header>' +
    '<div class="chat__body" id="chat-body">' + messagesHTML(me, th.messages) + '</div>' +
    '<form class="chat__composer" id="chat-form" data-id="' + esc(p.id) + '" novalidate>' +
      '<button type="button" class="icon-btn" data-action="inbox-send-file" aria-label="Send a file" title="Send a file">' + icon('clip') + '</button>' +
      '<input class="input" name="text" id="chat-input" maxlength="' + MAX_MESSAGE_TEXT + '" placeholder="Message ' + esc(firstName(p.fullName)) + '…" autocomplete="off" aria-label="Message">' +
      '<button type="submit" class="chat__send" aria-label="Send message">' + icon('send') + '</button>' +
    '</form>' +
  '</div>';
}

function inboxHTML(me) {
  const all = threads();
  const peer = ui.inboxPeerId ? person(ui.inboxPeerId) : null;
  const th = peer ? all.find((x) => x.peerId === peer.id) || { peerId: peer.id, peer, messages: [], unread: 0, last: null } : null;
  return '<section class="inbox' + (th ? ' is-open' : '') + '">' +
    '<div class="card inbox__list">' +
      '<header class="inbox__head"><h1>Inbox</h1><div class="inbox__head-actions">' +
        '<button type="button" class="icon-btn" data-action="inbox-new" aria-label="New message" title="New message">' + icon('edit') + '</button></div></header>' +
      '<div class="inbox__conn">' + cloudPillHTML() + '<span class="muted small">Messages and files sync live</span></div>' +
      '<div class="search inbox__search">' + icon('search') +
        '<input id="inbox-search" type="search" placeholder="Search conversations…" value="' + esc(ui.inboxSearch) + '" autocomplete="off" aria-label="Search conversations"></div>' +
      '<ul class="threads" id="thread-list">' + threadListHTML(me, th ? th.peerId : null) + '</ul>' +
    '</div>' +
    '<div class="card inbox__chat">' + (th ? chatHTML(me, th) : inboxPlaceholderHTML()) + '</div>' +
  '</section>';
}

function inboxPlaceholderHTML() {
  return '<div class="inbox__placeholder">' +
    '<div class="empty__icon">' + icon('mail') + '</div>' +
    '<h3>Pick a conversation</h3>' +
    '<p>Send a message or a file to another student. Everything is stored in the cloud, so it reaches them at once and files can be downloaded at any time.</p>' +
    '<div class="inbox__placeholder-actions">' +
      '<button type="button" class="btn btn-primary btn-sm" data-action="inbox-new">' + icon('edit') + 'New message</button>' +
    '</div></div>';
}

// The chat with this student is open and this tab is visible: everything in it
// has been seen. The cloud database is updated, so the sender sees "Seen" at once.
function markThreadRead() {
  const me = currentUser();
  const peerId = ui.inboxPeerId;
  if (!me || !peerId || ui.route !== 'inbox' || document.visibilityState !== 'visible') return;
  const ids = state.messages.filter((m) => m.to === me.id && m.from === peerId && !m.seen).map((m) => m.id);
  if (ids.length) cloud.markSeen(ids);
}

function inboxMount() {
  markThreadRead();
  refreshTyping();
  updateNavBadges();
  const body = $('#chat-body');
  if (body && (ui.inboxScrollBottom || body.scrollHeight - body.scrollTop - body.clientHeight < 160)) {
    body.scrollTop = body.scrollHeight;
  }
  ui.inboxScrollBottom = false;
}

function openChat(peerId) {
  if (!person(peerId)) return;
  if (peerId !== ui.inboxPeerId) stopTyping();
  ui.inboxPeerId = peerId;
  ui.inboxScrollBottom = true;
  if (ui.route === 'inbox') { closeModal(); render(); } else navigate('inbox');
}

function openNewChatModal() {
  const me = currentUser();
  if (!me) return;
  ui.newChatSearch = '';
  const people = () => {
    const q = ui.newChatSearch.trim().toLowerCase();
    return state.users
      .filter((u) => u.id !== me.id && (!q || u.fullName.toLowerCase().indexOf(q) !== -1 || u.className.toLowerCase().indexOf(q) !== -1))
      .sort((a, b) => Number(isOnline(b.id)) - Number(isOnline(a.id)) || a.fullName.localeCompare(b.fullName));
  };
  const body = () => {
    const list = people();
    if (!list.length) return '<p class="muted center" style="padding:18px 0">No students found.</p>';
    return '<ul class="user-list">' + list.map((u) =>
      '<li class="user-row"><button type="button" class="user-row__main" data-action="inbox-open" data-id="' + esc(u.id) + '">' + avatarHTML(u, 44) +
      '<span class="user-row__info"><span class="user-row__name"><span class="truncate">' + esc(u.fullName) + '</span>' + (u.verified ? badge(15) : '') + '</span>' +
      '<span class="user-row__sub">' + esc(u.className) + (isOnline(u.id) ? ' · <b class="online-label is-online">online</b>' : '') + '</span></span></button></li>').join('') + '</ul>';
  };
  openModal({
    title: 'New message',
    body: '<div class="search" style="margin-bottom:8px">' + icon('search') +
      '<input id="new-chat-search" type="search" placeholder="Search students by name or class…" autocomplete="off" aria-label="Search students"></div>' +
      '<div id="new-chat-list">' + body() + '</div>',
    onMount(root) {
      const input = $('#new-chat-search', root);
      if (input) input.addEventListener('input', () => {
        ui.newChatSearch = input.value;
        const list = $('#new-chat-list', root);
        if (list) list.innerHTML = body();
      });
    }
  });
}

/* ---------------------------------------------------------------------
 * Sending
 * ------------------------------------------------------------------- */
function handleChatSubmit(form) {
  const me = currentUser();
  const peerId = form.dataset.id || ui.inboxPeerId;
  const input = form.elements.namedItem('text');
  const text = input ? input.value.trim() : '';
  if (!me || !peerId || !text) return;
  const now = Date.now();
  const msg = { id: uid('m'), from: me.id, to: peerId, type: 'text', text: text.slice(0, MAX_MESSAGE_TEXT), createdAt: now, updatedAt: now, read: false, seen: false };
  cloud.put('messages', msg).catch(() => {});       // shown at once here, and in the other student's tab as soon as it is stored
  stopTyping();
  input.value = '';
  ui.inboxScrollBottom = true;
  render();
}

// Pick a file, upload it to cloud storage and turn its card into a download.
async function sendFileToPeer(messageId) {
  const me = currentUser();
  const peerId = ui.inboxPeerId;
  if (!me || !peerId) return;
  if (!person(peerId)) return;
  const picked = await pickLocalFile();
  if (!picked) return;
  const file = picked.file;
  if (!file.size) { toast('That file is empty.', 'error'); return; }
  if (file.size > MAX_FILE_BYTES) { toast('That file is bigger than one tab can send (' + fmtBytes(MAX_FILE_BYTES) + ').', 'error'); return; }
  const now = Date.now();
  const meta = { name: file.name, size: file.size, type: file.type || 'application/octet-stream', url: null, path: null };
  const old = messageId ? state.messages.find((m) => m.id === messageId && m.from === me.id && m.to === peerId) : null;
  // "Try again" on a card that failed: the same card gets the new file.
  const msg = old || {
    id: uid('m'), from: me.id, to: peerId, type: 'file', text: '', file: meta,
    status: 'uploading', createdAt: now, updatedAt: now, read: false, seen: false
  };
  const stored = old
    ? cloud.patch('messages', old.id, { status: 'uploading', error: null, file: meta, updatedAt: now })
    : cloud.put('messages', msg);
  ui.inboxScrollBottom = true;
  render();
  try { await stored; }
  catch (err) { toast('The file could not be sent. ' + cloud.describe(err), 'error'); return; }
  fileUploads.set(msg.id, { bytes: 0, total: file.size });
  await uploadAttachment(msg.id, file);
}

async function uploadAttachment(messageId, file) {
  const me = currentUser();
  const msg = me ? state.messages.find((m) => m.id === messageId && m.from === me.id) : null;
  if (!msg) { fileUploads.delete(messageId); return; }
  try {
    const res = await cloud.upload('chat/' + me.id + '/' + msg.id + '_' + storageSafe(file.name), file, {
      name: file.name, type: file.type || 'application/octet-stream', key: msg.id,
      progress(loaded, total) {
        const up = fileUploads.get(msg.id);
        if (up) { up.bytes = loaded; up.total = total; }
        updateFileCards();
      }
    });
    // Only the card's own fields change: the recipient may have marked it seen meanwhile.
    cloud.patch('messages', msg.id, {
      status: 'ready', error: null, updatedAt: Date.now(),
      file: { name: res.name, size: res.size, type: res.type, url: res.url, path: res.path, parts: res.parts || null }
    });
    const peer = person(msg.to);
    toast('File sent to ' + (peer ? firstName(peer.fullName) : 'the other student') + '.', 'success');
  } catch (err) {
    const cancelled = /canceled/.test(String(err && err.code));
    cloud.patch('messages', msg.id, { status: cancelled ? 'cancelled' : 'failed', error: cancelled ? null : cloud.describe(err), updatedAt: Date.now() });
    if (!cancelled) toast('The upload failed. ' + cloud.describe(err), 'error');
  } finally {
    fileUploads.delete(messageId);
    updateFileCards();
    scheduleRender();
  }
}

// Save a chat attachment: one object, or the pieces it was uploaded in.
async function downloadAttachment(messageId) {
  const msg = state.messages.find((m) => m.id === messageId);
  if (!msg || !msg.file) return;
  try {
    await cloud.saveFile(msg.file);
  } catch (err) {
    toast(err && err.message ? err.message : cloud.describe(err), 'error');
  }
}

/* ---------------------------------------------------------------------
 * Typing notices and the Sent → Seen status
 * ------------------------------------------------------------------- */
// What the other student sees under a message this student sent.
function receiptHTML(m) {
  const state = m.seen ? 'seen' : 'sent';
  const label = m.seen ? 'Seen' : 'Sent';
  return '<span class="rcpt rcpt--' + state + '" data-rcpt>' + icon('check') + (m.seen ? icon('check') : '') + label + '</span>';
}

function refreshTyping() {
  const now = Date.now();
  typingPeers.forEach((until, id) => { if (until < now) typingPeers.delete(id); });
  $$('[data-typing-for]').forEach((el) => {
    const id = el.dataset.typingFor;
    const on = typingPeers.has(id);
    el.classList.toggle('is-on', on);
    if (on) { const u = getUser(id); el.textContent = (u ? firstName(u.fullName) : 'Someone') + ' is typing…'; }
  });
  $$('.chat__sub').forEach((el) => el.classList.toggle('is-typing', !!$('.typing-label.is-on', el)));
  clearTimeout(typingExpireTimer);
  if (typingPeers.size) typingExpireTimer = setTimeout(refreshTyping, 1000);
}
let typingExpireTimer = null;

let typingPeer = null, typingLast = 0, typingTimer = null;
// While something is written in the chat box: isTyping = true in the conversation
// document. It goes back to false 2 s after the last key, or as soon as a message is sent.
function noteTyping() {
  const input = $('#chat-input');
  const peerId = ui.inboxPeerId;
  if (!input || !peerId || !currentUser()) return;
  if (!input.value.length) { stopTyping(); return; }
  if (typingPeer !== peerId) { typingPeer = peerId; typingLast = 0; }
  const now = Date.now();
  if (now - typingLast > 4000) { typingLast = now; cloud.setTyping(peerId, true); }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, 2000);
}
function stopTyping() {
  clearTimeout(typingTimer);
  if (typingPeer) { cloud.setTyping(typingPeer, false); typingPeer = null; }
}

/* ---------------------------------------------------------------------
 * Presence dots and "online" labels, without re-rendering the page
 * ------------------------------------------------------------------- */
let presenceTimer = null;
function refreshPresence() {
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => {
    $$('[data-presence-for]').forEach((el) => el.classList.toggle('is-online', isOnline(el.dataset.presenceFor)));
    $$('[data-presence-label]').forEach((el) => {
      const on = isOnline(el.dataset.presenceLabel);
      el.textContent = on ? 'online' : 'offline';
      el.classList.toggle('is-online', on);
    });
  }, 150);
}

/* ---------------------------------------------------------------------
 * Actions & forms
 * ------------------------------------------------------------------- */
Object.assign(actions, {
  'file-download': (el) => downloadAttachment(el.dataset.id),
  'open-chat': (el) => navigate('inbox', el.dataset.id),
  'inbox-open': (el) => openChat(el.dataset.id),
  'inbox-back': () => { ui.inboxPeerId = null; stopTyping(); render(); },
  'inbox-new': () => openNewChatModal(),
  'inbox-send-file': () => sendFileToPeer(),
  'chat-user': (el) => navigate('profile', el.dataset.id),
  'file-cancel': (el) => cloud.cancelUpload(el.dataset.id),
  'file-retry': (el) => sendFileToPeer(el.dataset.id)
});
Object.assign(forms, {
  'chat-form': handleChatSubmit
});
