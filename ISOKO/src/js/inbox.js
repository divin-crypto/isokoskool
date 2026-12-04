/* =====================================================================
   SokoSkool — inbox: direct messages and P2P file-transfer cards.

   A file "message" is only a card (name, size, transfer id). The bytes
   themselves travel over WebRTC while both students are online, so nothing
   large is ever written to localStorage or to the signaling relay.
   ===================================================================== */

/* ---------------------------------------------------------------------
 * Data helpers
 * ------------------------------------------------------------------- */
function messagePreview(msg) {
  if (!msg) return '';
  if (msg.type === 'file') {
    const f = msg.file || {};
    return (msg.request ? 'Game download request: ' : 'File: ') + (f.name || 'file');
  }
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

const deliverMail = (msg) => signal.mail(msg.to, msg);

function chatNearBottom() {
  const body = $('#chat-body');
  return !body || body.scrollHeight - body.scrollTop - body.clientHeight < 160;
}

// A message (or a newer copy of one) arrived through the relay.
function receiveMail(msg) {
  if (!msg || !msg.id) return;
  if (msg.type === 'order') {                 // a game payment record, not a chat message
    if (msg.to === (currentUser() || {}).id) upsertGameOrder(msg.order, msg.from);
    signal.ackMail([msg.id]);
    return;
  }
  const me = currentUser();
  const i = state.messages.findIndex((m) => m.id === msg.id);
  if (i !== -1) {
    const local = state.messages[i];
    const settled = msg.tid && local.tid === msg.tid && !transfers.isActive(transfers.get(msg.tid));
    if (!settled && (msg.updatedAt || 0) > (local.updatedAt || 0)) {
      // The same transfer, already finished on this side: our own result wins.
      state.messages[i] = Object.assign({}, local, msg);
      save();
      render();
    }
  } else {
    if (!me || (msg.to !== me.id && msg.from !== me.id)) return;
    // A file card can arrive twice: the offer itself already created a card for
    // this transfer, and the sender's own copy of the message follows. Keep one.
    const twin = msg.type === 'file' && msg.tid
      ? state.messages.find((m) => m.tid === msg.tid && m.from === msg.from && m.to === msg.to)
      : null;
    if (twin) { signal.ackMail([msg.id]); return; }
    ui.inboxScrollBottom = chatNearBottom();
    state.messages.push(msg);
    save();
    const open = ui.route === 'inbox' && ui.inboxPeerId === msg.from;
    if (msg.to === me.id && !open) {
      const from = person(msg.from);
      toast((from ? firstName(from.fullName) : 'Someone') + ': ' + messagePreview(msg).slice(0, 80), 'success');
    }
    render();
    if (msg.request && msg.gameId) onGameRequest(msg);
  }
  signal.ackMail([msg.id]);
}

// The transfer engine received a file offer from another student.
function onIncomingOffer(t, from, data) {
  const me = currentUser();
  if (!me) return;
  const now = Date.now();
  let msg = data.ref ? state.messages.find((m) => m.id === data.ref && m.from === me.id && m.to === from) : null;
  if (!msg) msg = state.messages.find((m) => m.tid === t.id && m.from === from && m.to === me.id) || null;   // the card arrived by mail first
  if (msg) {
    // The owner accepted a game download request: the request card becomes the transfer card.
    msg.tid = t.id; msg.request = false; msg.status = 'offered'; msg.error = null;
    msg.file = { name: t.name, size: t.size, mime: t.mime, folder: t.folder, count: t.fileCount };
    msg.updatedAt = now;
  } else {
    msg = {
      // Use the sender's id for the card, so their later updates land on it.
      id: typeof data.ref === 'string' && data.ref ? data.ref : uid('m'),
      from, to: me.id, type: 'file', text: '',
      file: { name: t.name, size: t.size, mime: t.mime, folder: t.folder, count: t.fileCount },
      tid: t.id, status: 'offered', kind: t.kind, gameId: t.gameId, request: false,
      createdAt: now, updatedAt: now, read: false
    };
    state.messages.push(msg);
  }
  t.messageId = msg.id;
  save();
  const sender = person(from);
  toast((sender ? firstName(sender.fullName) : 'Someone') + (t.folder ? ' sent you a folder: ' : ' sent you a file: ') + t.name + ' (' + fmtBytes(t.size) + ')', 'success');
  render();
}

// A transfer finished, was cancelled or failed: remember the outcome on the card.
function onTransferEnd(t) {
  const me = currentUser();
  if (!me || !t.messageId) return;
  const msg = state.messages.find((m) => m.id === t.messageId);
  if (!msg) return;
  msg.status = t.state === 'done' ? (t.role === 'sender' ? 'sent' : 'received') : t.state;
  if (t.declined) msg.status = 'declined';
  if (t.savedAs) msg.savedAs = t.savedAs;
  if (t.error) msg.error = t.error;
  if (t.state === 'done' && t.startedAt && t.finishedAt) msg.duration = t.finishedAt - t.startedAt;
  msg.updatedAt = Date.now();
  save();
  if (t.role === 'sender' && t.state !== 'done') deliverMail(msg);
  if (t.state === 'done') toast((t.role === 'sender' ? 'Sent: ' : 'Saved: ') + t.name, 'success');
  else if (t.state === 'error') toast(t.error || 'The transfer failed.', 'error');
  render();
}

/* ---------------------------------------------------------------------
 * Transfer cards (shared by the inbox and the games page)
 * ------------------------------------------------------------------- */
function transferParts(msg, me) {
  const f = msg.file || { name: 'file', size: 0 };
  const t = msg.tid ? transfers.get(msg.tid) : null;
  const live = t && transfers.isActive(t) ? t : null;
  // For a game, the buyer sends the request but receives the file: follow the transfer's roles.
  const mine = live ? live.role === 'sender' : msg.from === me.id;
  const peer = person(live ? live.peerId : (msg.from === me.id ? msg.to : msg.from));
  const peerName = esc(peer ? firstName(peer.fullName) : 'the other student');
  const online = signal.isOnline(peer ? peer.id : (msg.from === me.id ? msg.to : msg.from));
  const btn = (action, label, cls, iconName, disabled) =>
    '<button type="button" class="btn ' + cls + ' btn-sm" data-action="' + action + '" data-id="' + esc(live ? live.id : msg.id) + '"' + (disabled ? ' disabled' : '') + '>' +
    (iconName ? icon(iconName) : '') + label + '</button>';
  let status = '', tone = '', actions = '', showBar = false, pct = 0;

  if (msg.request && !msg.tid) {
    // Game download request: the owner has not sent the file yet.
    if (mine) {
      status = online ? 'Waiting for ' + peerName + ' to send this game folder…' : 'The owner must be online for direct P2P transfer.';
      tone = online ? '' : 'warn';
    } else {
      status = peerName + ' wants to download this game folder from your PC.';
      actions = btn('game-send', 'Send folder', 'btn-primary', 'upload') + btn('game-decline', 'Decline', 'btn-outline');
    }
  } else if (live) {
    const s = live.state;
    pct = live.size ? Math.min(100, Math.floor(live.bytes / live.size * 100)) : (s === 'transferring' ? 100 : 0);
    if (s === 'offered') {
      if (mine) {
        if (online) status = 'Waiting for ' + peerName + ' to accept…';
        else { status = 'Recipient must be online for direct P2P transfer.'; tone = 'warn'; }
        actions = btn('transfer-cancel', 'Cancel', 'btn-ghost');
      } else if (online) {
        status = (f.folder ? 'Ready — the whole folder streams straight from ' : 'Ready — it streams straight from ') + peerName + '’s computer.';
        actions = btn('transfer-accept', f.folder ? 'Choose folder & download' : 'Download to PC', 'btn-primary', 'download') + btn('transfer-decline', 'Decline', 'btn-ghost');
      } else {
        status = peerName + ' is offline. They must be online for direct P2P transfer.';
        tone = 'warn';
        actions = btn('transfer-accept', f.folder ? 'Choose folder & download' : 'Download to PC', 'btn-primary', 'download', true);
      }
    } else if (s === 'connecting') {
      status = 'Connecting directly to ' + peerName + '…';
      actions = btn('transfer-cancel', 'Cancel', 'btn-ghost');
    } else {
      showBar = true;
      if (s === 'paused') {
        status = (live.localPaused ? 'Paused' : 'Paused by ' + peerName) + ' · ' + pct + '%';
        actions = btn('transfer-resume', 'Resume', 'btn-outline', 'play') + btn('transfer-cancel', 'Cancel', 'btn-ghost');
      } else {
        status = '<b>' + pct + '%</b> · ' + fmtSpeed(live.speed) + ' · ' + fmtBytes(live.bytes) + ' of ' + fmtBytes(live.size);
        actions = btn('transfer-pause', 'Pause', 'btn-outline', 'pause') + btn('transfer-cancel', 'Cancel', 'btn-ghost');
      }
    }
  } else {
    switch (msg.status) {
      case 'sent':
        status = icon('check') + ' Sent' + (msg.duration ? ' in ' + fmtDuration(msg.duration) + avgSpeed(f.size, msg.duration) : '');
        tone = 'ok';
        break;
      case 'received':
        status = icon('check') + ' Saved to ' + esc(msg.savedAs || 'your PC') + (msg.duration ? ' · ' + fmtDuration(msg.duration) + avgSpeed(f.size, msg.duration) : '');
        tone = 'ok';
        break;
      case 'cancelled': status = 'Transfer cancelled.'; tone = 'muted'; break;
      case 'declined': status = mine ? peerName + ' declined the file.' : 'You declined this file.'; tone = 'muted'; break;
      case 'error': status = 'Transfer failed' + (msg.error ? ': ' + esc(msg.error) : '.'); tone = 'warn'; break;
      default:
        if (msg.gameId && msg.from === me.id) {
          status = 'The download stopped. Ask for the game again while you are both online.';
          tone = 'muted';
          actions = '<button type="button" class="btn btn-outline btn-sm" data-action="game-download" data-id="' + esc(msg.gameId) + '">' + icon('download') + 'Request again</button>';
        } else if (mine) {
          status = 'This file is no longer linked to the card. Send it again to continue.';
          tone = 'muted';
          actions = btn('transfer-retry', 'Send again', 'btn-outline', 'upload');
        } else {
          status = 'The file stays on ' + peerName + '’s computer. Ask them to send it again while you are both online.';
          tone = 'muted';
        }
    }
  }
  return { status, tone, actions, showBar, pct, live, size: f.size };
}

// Average speed of a finished transfer, e.g. " (16 MB/s)".
function avgSpeed(size, ms) {
  if (!(size > 0) || !(ms > 0)) return '';
  return ' (' + fmtSpeed(size / (ms / 1000)) + ')';
}

function transferCardHTML(msg, me) {
  const f = msg.file || { name: 'file', size: 0 };
  const p = transferParts(msg, me);
  return '<div class="tcard" data-transfer-card="' + esc(msg.tid || '') + '" data-msg-id="' + esc(msg.id) + '">' +
    '<div class="tcard__head"><span class="tcard__icon">' + icon(f.folder ? 'folder' : (msg.gameId ? 'gamepad' : 'file')) + '</span>' +
      '<span class="tcard__meta"><span class="tcard__name truncate">' + esc(f.name) + '</span>' +
      '<span class="tcard__size">' + fmtBytes(f.size) + (f.folder ? ' · ' + (Number(f.count) || 1) + ' file' + (Number(f.count) === 1 ? '' : 's') : '') +
        ' · direct P2P, never uploaded</span></span></div>' +
    '<div class="tcard__bar"' + (p.showBar ? '' : ' hidden') + ' data-tc-bar><i style="width:' + p.pct + '%"></i></div>' +
    '<div class="tcard__status' + (p.tone ? ' tcard__status--' + p.tone : '') + '" data-tc-status>' + p.status + '</div>' +
    '<div class="tcard__actions"' + (p.actions ? '' : ' hidden') + ' data-tc-actions>' + p.actions + '</div>' +
  '</div>';
}

// Refresh only the parts that changed, so buttons are not replaced mid-click.
function updateTransferCards() {
  const me = currentUser();
  if (!me) return;
  $$('[data-transfer-card]').forEach((el) => {
    const msg = state.messages.find((m) => m.id === el.dataset.msgId);
    if (!msg) return;
    const p = transferParts(msg, me);
    const bar = $('[data-tc-bar]', el);
    const status = $('[data-tc-status]', el);
    const acts = $('[data-tc-actions]', el);
    if (bar) { bar.hidden = !p.showBar; const fill = $('i', bar); if (fill) fill.style.width = p.pct + '%'; }
    if (status && status._html !== p.status) {
      status._html = p.status;
      status.innerHTML = p.status;
      status.className = 'tcard__status' + (p.tone ? ' tcard__status--' + p.tone : '');
    }
    if (acts && acts._html !== p.actions) {
      acts._html = p.actions;
      acts.innerHTML = p.actions;
      acts.hidden = !p.actions;
    }
  });
}

/* ---------------------------------------------------------------------
 * Inbox screens
 * ------------------------------------------------------------------- */
function signalPillHTML() {
  const st = signal.status();
  if (!st.enabled) return '<span class="conn conn--private">' + icon('lock') + 'Private · this device only</span>';
  if (st.mode === 'server') return '<span class="conn conn--server" title="' + esc(st.url) + '">' + icon('wifi') + 'Live · server relay</span>';
  if (st.mode === 'local') return '<span class="conn conn--local">' + icon('link') + 'Local · this browser</span>';
  return '<span class="conn conn--off">' + icon('alert') + 'Offline</span>';
}

function threadRowHTML(th, me, active) {
  const p = th.peer;
  const last = th.last;
  const online = signal.isOnline(th.peerId);
  const preview = (last.from === me.id ? 'You: ' : '') + messagePreview(last);
  return '<li><button type="button" class="thread' + (active ? ' is-active' : '') + '" data-action="inbox-open" data-id="' + esc(th.peerId) + '">' +
    '<span class="thread__avatar">' + avatarHTML(p, 48) + '<i class="presence' + (online ? ' is-online' : '') + '" data-presence-for="' + esc(th.peerId) + '"></i></span>' +
    '<span class="thread__body">' +
      '<span class="thread__top"><span class="thread__name"><span class="truncate">' + esc(p.fullName) + '</span>' + (p.verified ? badge(14) : '') + '</span>' +
        '<span class="thread__time">' + timeAgo(last.createdAt) + '</span></span>' +
      '<span class="thread__bottom"><span class="thread__preview">' + esc(preview) + '</span>' +
        (th.unread ? '<span class="thread__unread">' + th.unread + '</span>' : '') + '</span>' +
    '</span></button></li>';
}

function threadListHTML(me, activePeerId) {
  const q = ui.inboxSearch.trim().toLowerCase();
  const list = threads().filter((th) => !q || th.peer.fullName.toLowerCase().indexOf(q) !== -1 || th.peer.className.toLowerCase().indexOf(q) !== -1);
  if (!list.length) {
    return '<li class="threads__empty">' + (q ? 'No conversations match your search.' :
      'No conversations yet. Start one with a classmate — messages and files go straight to them.') + '</li>';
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
      '<h3>Say hello</h3><p>Messages stay between the two of you. Use the paperclip to send a file straight from your computer.</p></div>';
  }
  let html = '';
  let lastDay = '';
  msgs.forEach((m) => {
    const day = dayLabel(m.createdAt);
    if (day !== lastDay) { html += '<div class="chat__day"><span>' + day + '</span></div>'; lastDay = day; }
    const mine = m.from === me.id;
    html += '<div class="msg' + (mine ? ' msg--mine' : '') + (m.type === 'file' ? ' msg--file' : '') + '" data-msg-id="' + esc(m.id) + '">' +
      (m.type === 'file' ? transferCardHTML(m, me) : '<div class="bubble">' + esc(m.text) + '</div>') +
      '<span class="msg__time">' + timeAgo(m.createdAt) + '</span></div>';
  });
  return html;
}

function chatHTML(me, th) {
  const p = th.peer;
  const online = signal.isOnline(p.id);
  return '<div class="chat">' +
    '<header class="chat__head">' +
      '<button type="button" class="icon-btn chat__back" data-action="inbox-back" aria-label="Back to conversations">' + icon('arrowLeft') + '</button>' +
      '<button type="button" class="chat__user" data-action="chat-user" data-id="' + esc(p.id) + '">' +
        '<span class="chat__avatar">' + avatarHTML(p, 40) + '<i class="presence' + (online ? ' is-online' : '') + '" data-presence-for="' + esc(p.id) + '"></i></span>' +
        '<span class="chat__who"><span class="chat__name"><span class="truncate">' + esc(p.fullName) + '</span>' + (p.verified ? badge(15) : '') + '</span>' +
        '<span class="chat__sub">' + esc(p.className) + ' · <b class="online-label' + (online ? ' is-online' : '') + '" data-presence-label="' + esc(p.id) + '">' + (online ? 'online' : 'offline') + '</b></span></span></button>' +
      '<button type="button" class="btn btn-outline btn-sm chat__file" data-action="inbox-send-file">' + icon('clip') + '<span>Send file</span></button>' +
    '</header>' +
    '<div class="chat__body" id="chat-body">' + messagesHTML(me, th.messages) + '</div>' +
    '<form class="chat__composer" id="chat-form" data-id="' + esc(p.id) + '" novalidate>' +
      '<button type="button" class="icon-btn" data-action="inbox-send-file" aria-label="Send a file from your computer" title="Send a file from your computer">' + icon('clip') + '</button>' +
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
        '<button type="button" class="icon-btn" data-action="signal-settings" aria-label="Connection settings" title="Connection settings">' + icon('settings') + '</button>' +
        '<button type="button" class="icon-btn" data-action="inbox-new" aria-label="New message" title="New message">' + icon('edit') + '</button></div></header>' +
      '<div class="inbox__conn">' + signalPillHTML() + '<button type="button" class="link-btn" data-action="signal-settings">Details</button></div>' +
      (signal.status().enabled ? '' : '<div class="notice notice--warn inbox__private">' + icon('lock') +
        '<span><b>This device is not connected.</b> Other students are hidden and nothing is sent or received. ' +
        '<button type="button" class="link-btn" data-action="signal-settings">Turn on “Connect to other students”</button> to message, send files or share games.</span></div>') +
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
    '<p>Send a message or a file straight to another student. Files are never uploaded: both of you must be online, and the file streams directly between your computers.</p>' +
    '<div class="inbox__placeholder-actions">' +
      '<button type="button" class="btn btn-primary btn-sm" data-action="inbox-new">' + icon('edit') + 'New message</button>' +
      '<button type="button" class="btn btn-outline btn-sm" data-action="signal-settings">' + icon('settings') + 'Connection</button>' +
    '</div></div>';
}

function markThreadRead() {
  const me = currentUser();
  const peerId = ui.inboxPeerId;
  if (!me || !peerId) return;
  let changed = false;
  state.messages.forEach((m) => {
    if (m.to === me.id && m.from === peerId && !m.read) { m.read = true; changed = true; }
  });
  if (changed) save();
}

function inboxMount() {
  markThreadRead();
  updateNavBadges();
  const body = $('#chat-body');
  if (body && (ui.inboxScrollBottom || body.scrollHeight - body.scrollTop - body.clientHeight < 160)) {
    body.scrollTop = body.scrollHeight;
  }
  ui.inboxScrollBottom = false;
}

function openChat(peerId) {
  if (!person(peerId)) return;
  ui.inboxPeerId = peerId;
  ui.inboxScrollBottom = true;
  if (ui.route === 'inbox') { closeModal(); render(); } else navigate('inbox');
}

function openNewChatModal() {
  const me = currentUser();
  if (!me) return;
  ui.newChatSearch = '';
  const people = () => {
    const seen = new Set([me.id]);
    const list = [];
    state.users.forEach((u) => { if (!seen.has(u.id)) { seen.add(u.id); list.push(u); } });
    signal.users().forEach((p) => { if (!seen.has(p.id)) { seen.add(p.id); list.push(Object.assign({ isRemote: true, isAdmin: false }, p)); } });
    const q = ui.newChatSearch.trim().toLowerCase();
    return list
      .filter((u) => !q || u.fullName.toLowerCase().indexOf(q) !== -1 || u.className.toLowerCase().indexOf(q) !== -1)
      .sort((a, b) => Number(signal.isOnline(b.id)) - Number(signal.isOnline(a.id)) || a.fullName.localeCompare(b.fullName));
  };
  const body = () => {
    const list = people();
    if (!list.length) return '<p class="muted center" style="padding:18px 0">No students found.</p>';
    return '<ul class="user-list">' + list.map((u) =>
      '<li class="user-row"><button type="button" class="user-row__main" data-action="inbox-open" data-id="' + esc(u.id) + '">' + avatarHTML(u, 44) +
      '<span class="user-row__info"><span class="user-row__name"><span class="truncate">' + esc(u.fullName) + '</span>' + (u.verified ? badge(15) : '') +
      (u.isRemote ? '<span class="tag">Another device</span>' : '') + '</span>' +
      '<span class="user-row__sub">' + esc(u.className) + (signal.isOnline(u.id) ? ' · <b class="online-label is-online">online</b>' : '') + '</span></span></button></li>').join('') + '</ul>';
  };
  openModal({
    title: 'New message',
    body: '<div class="search" style="margin-bottom:8px">' + icon('search') +
      '<input id="new-chat-search" type="search" placeholder="Search students by name or class…" autocomplete="off" aria-label="Search students"></div>' +
      (signal.status().enabled ? '' : '<p class="muted small" style="margin:0 0 8px">Students on other devices are not shown while this device is not connected.</p>') +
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
  const msg = { id: uid('m'), from: me.id, to: peerId, type: 'text', text: text.slice(0, MAX_MESSAGE_TEXT), createdAt: now, updatedAt: now, read: false };
  state.messages.push(msg);
  save();
  deliverMail(msg);
  input.value = '';
  ui.inboxScrollBottom = true;
  render();
}

// Sender: pick a local file and offer it to the open conversation.
async function sendFileToPeer() {
  const me = currentUser();
  const peerId = ui.inboxPeerId;
  if (!me || !peerId) return;
  const peer = person(peerId);
  if (!peer) return;
  if (!requireConnection('send a file')) return;
  const picked = await pickLocalFile();
  if (!picked) return;
  const file = picked.file;
  const now = Date.now();
  const msg = {
    id: uid('m'), from: me.id, to: peerId, type: 'file', text: '',
    file: { name: file.name, size: file.size, mime: file.type || '', folder: false, count: 1 },
    tid: null, status: 'offered', kind: 'file', gameId: null, request: false,
    createdAt: now, updatedAt: now, read: false
  };
  const t = transfers.offer({ to: peerId, file, messageId: msg.id, ref: msg.id });
  msg.tid = t.id;
  state.messages.push(msg);
  save();
  deliverMail(msg);
  render();
  if (signal.isOnline(peerId)) toast('File offered to ' + firstName(peer.fullName) + '. Waiting for them to accept.', 'success');
  else toast('Recipient must be online for direct P2P transfer. They will see the card when they come online.', 'error');
}

// Sender: the card outlived its transfer (for example after a reload): pick the file again.
async function resendFile(messageId) {
  const me = currentUser();
  const msg = me ? state.messages.find((m) => m.id === messageId && m.from === me.id) : null;
  if (!msg) return;
  if (!requireConnection('send a file')) return;
  const picked = await pickLocalFile();
  if (!picked) return;
  const file = picked.file;
  const t = transfers.offer({ to: msg.to, file, messageId: msg.id, ref: msg.id, kind: msg.gameId ? 'game' : 'file', gameId: msg.gameId || null });
  msg.tid = t.id;
  msg.status = 'offered';
  msg.error = null;
  msg.file = { name: file.name, size: file.size, mime: file.type || '', folder: false, count: 1 };
  msg.updatedAt = Date.now();
  save();
  deliverMail(msg);
  render();
  if (!signal.isOnline(msg.to)) toast('Recipient must be online for direct P2P transfer.', 'error');
}

// Receiver: choose where to save, then start the direct stream.
async function acceptTransfer(tid) {
  const me = currentUser();
  const t = transfers.get(tid);
  if (!me || !t || t.role !== 'receiver' || t.state !== 'offered') return;
  if (!requireConnection('receive a file')) return;
  if (!signal.isOnline(t.peerId)) { toast('The sender must be online for direct P2P transfer.', 'error'); return; }
  const sink = await transfers.chooseSink(t.name, t.size, t.folder);   // runs inside the click: the save dialog needs it
  if (!sink) return;
  if (sink.mode === 'none') { toast(sink.reason, 'error'); return; }
  transfers.accept(t.id, sink);
}

function openTransferChat(tid) {
  const t = transfers.get(tid);
  const me = currentUser();
  if (!t || !me) return;
  ui.inboxPeerId = t.peerId;
  navigate('inbox');
}

/* ---------------------------------------------------------------------
 * Connection settings & self-test
 * ------------------------------------------------------------------- */
// Every action that reaches another device goes through this first.
function requireConnection(what) {
  if (signal.status().enabled) return true;
  openModal({
    title: 'Connect to other students first',
    size: 'sm',
    body: '<div class="notice">' + icon('lock') + '<span>This device is not connected, so it cannot ' + esc(what) +
      '. Turn on <b>Connect to other students</b> in the connection settings. Then this device sees students who are online and receives the messages and requests sent to this account.</span></div>',
    footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Not now</button>' +
      '<button type="button" class="btn btn-primary" data-action="signal-settings">Connection settings</button>'
  });
  return false;
}

function setConnect(on) {
  state.settings.connect = !!on;
  save();
  signal.connect(currentUser());
  render();
  const line = $('#connect-status');
  if (line) line.innerHTML = signalPillHTML();
  if (!on) toast('This device is private again. Nothing is sent or received.', 'success');
  else if (signal.status().connected) toast('Connected. Other students can now reach this device.', 'success');
  else toast('Switched on, but no other device answered yet. Check the server address.', 'error');
}

function openSignalModal() {
  if (!currentUser()) return;
  openModal({
    title: 'Direct transfer connection',
    body:
      '<form id="signal-form" novalidate>' +
        '<div class="notice" style="margin-bottom:14px">' + icon('info') +
          '<span>Files never touch a server. The two computers are only introduced through a signaling relay; then the file streams directly between them. Both students must be online at the same time.</span></div>' +
        '<label class="switch"><input type="checkbox" id="connect-toggle"' + (state.settings.connect ? ' checked' : '') + '>' +
          '<span class="switch__text"><b>Connect to other students</b>' +
          '<span>Off: this device shows only what was created on it, and nothing is sent or received. ' +
          'On: students who are online see your name, class, photo and the games you share, and this device sees theirs and receives the messages and requests sent to this account.</span></span></label>' +
        '<p class="muted small" id="connect-status" style="margin-bottom:14px">Current status: ' + signalPillHTML() + '</p>' +
        '<label class="field"><span class="field__label">Signaling server URL <span class="muted">(optional)</span></span>' +
          '<input class="input" name="signalUrl" placeholder="wss://your-server.example/ws" value="' + esc(state.settings.signalUrl) + '" autocapitalize="none" spellcheck="false" data-autofocus>' +
          '<span class="field__error" data-error-for="signalUrl"></span></label>' +
        '<p class="muted small" style="margin:-6px 0 14px">Leave this empty when the page is served by the signaling server (<b>node server/relay.js</b>). When you open the HTML file directly, enter the server address here to connect different devices.</p>' +
        '<label class="field"><span class="field__label">STUN / TURN servers <span class="muted">(optional, one per line)</span></span>' +
          '<textarea class="input" name="iceServers" rows="3" placeholder="stun:stun.l.google.com:19302&#10;turn:user:pass@turn.example.com:3478">' + esc(state.settings.iceServers) + '</textarea></label>' +
        '<div class="selftest"><div><b>Test this browser</b><span class="muted small">Sends an 8 MB file to itself through a real WebRTC connection.</span></div>' +
          '<button type="button" class="btn btn-outline btn-sm" data-action="signal-selftest" id="selftest-btn">Run test</button></div>' +
        '<p class="muted small" id="selftest-result" style="margin-top:10px"></p>',
    footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
      '<button type="submit" class="btn btn-primary">Save</button>'
  });
}

function handleSignalSubmit(form) {
  const url = val(form, 'signalUrl').trim();
  const ice = val(form, 'iceServers').trim();
  if (url && !/^wss?:\/\/\S+$/i.test(url)) {
    showFormErrors(form, { signalUrl: 'Use a WebSocket address starting with ws:// or wss://.' });
    return;
  }
  state.settings.signalUrl = url;
  state.settings.iceServers = ice;
  save();
  closeModal();
  signal.connect(currentUser());
  render();
  if (!state.settings.connect) toast('Settings saved. This device is still not connected.', 'success');
  else toast(url ? 'Connecting to ' + url + '…' : 'Connection settings saved.', 'success');
}

async function runSelfTest() {
  const out = $('#selftest-result');
  const btn = $('#selftest-btn');
  if (btn) btn.disabled = true;
  if (out) out.textContent = 'Running — sending 8 MB to itself through WebRTC…';
  const r = await transfers.selfTest(8);
  if (btn) btn.disabled = false;
  if (!out) return;
  out.className = 'small ' + (r.ok ? 'selftest-ok' : 'selftest-fail');
  out.innerHTML = r.ok
    ? icon('check') + ' <b>Works.</b> ' + fmtBytes(r.bytes) + ' in ' + fmtDuration(r.ms) + ' (' + fmtSpeed(r.bytes / Math.max(0.001, r.ms / 1000)) + '), ' +
      (r.worker === 'worker' ? 'chunks handled in a Web Worker.' : 'chunks handled on the main thread (workers are not available here).')
    : icon('alert') + ' ' + esc(r.error);
}

/* ---------------------------------------------------------------------
 * Transfer dock: running transfers stay visible on every page
 * ------------------------------------------------------------------- */
let dockKey = '';
function dockStatus(t) {
  const peer = person(t.peerId);
  const who = peer ? firstName(peer.fullName) : '…';
  const pct = t.size ? Math.min(100, Math.floor(t.bytes / t.size * 100)) : 0;
  if (t.state === 'offered') {
    if (t.role === 'sender') return signal.isOnline(t.peerId) ? 'Waiting for ' + who + ' to accept' : 'Recipient must be online';
    return signal.isOnline(t.peerId) ? 'Ready — open your inbox to download' : who + ' is offline';
  }
  if (t.state === 'connecting') return 'Connecting to ' + who + '…';
  if (t.state === 'paused') return 'Paused · ' + pct + '%';
  return fmtSpeed(t.speed) + ' · ' + pct + '%';
}

function renderTransferDock() {
  const root = $('#transfer-root');
  if (!root) return;
  const me = currentUser();
  const active = me ? transfers.active() : [];
  const key = active.map((t) => t.id + ':' + t.state).join(',');
  if (key !== dockKey) {
    dockKey = key;
    root.innerHTML = active.map((t) => {
      const peer = person(t.peerId);
      return '<div class="dock" data-dock="' + esc(t.id) + '">' +
        '<button type="button" class="dock__main" data-action="transfer-open" data-id="' + esc(t.id) + '">' +
          '<span class="dock__icon">' + icon(t.role === 'sender' ? 'upload' : 'download') + '</span>' +
          '<span class="dock__info"><span class="dock__name truncate">' + esc(t.name) + '</span>' +
            '<span class="dock__sub">' + esc((t.role === 'sender' ? 'To ' : 'From ') + (peer ? firstName(peer.fullName) : '…') + ' · ' + dockStatus(t)) + '</span>' +
            '<span class="dock__bar"><i style="width:0%"></i></span></span></button>' +
        (t.state === 'transferring' ? '<button type="button" class="icon-btn" data-action="transfer-pause" data-id="' + esc(t.id) + '" aria-label="Pause">' + icon('pause') + '</button>' : '') +
        (t.state === 'paused' ? '<button type="button" class="icon-btn" data-action="transfer-resume" data-id="' + esc(t.id) + '" aria-label="Resume">' + icon('play') + '</button>' : '') +
        '<button type="button" class="icon-btn" data-action="transfer-cancel" data-id="' + esc(t.id) + '" aria-label="Cancel transfer">' + icon('x') + '</button>' +
      '</div>';
    }).join('');
  }
  active.forEach((t) => {
    const el = $('[data-dock="' + t.id + '"]', root);
    if (!el) return;
    const fill = $('.dock__bar i', el);
    if (fill) fill.style.width = (t.size ? Math.min(100, Math.floor(t.bytes / t.size * 100)) : 0) + '%';
    const sub = $('.dock__sub', el);
    const text = (t.role === 'sender' ? 'To ' : 'From ') + (person(t.peerId) ? firstName(person(t.peerId).fullName) : '…') + ' · ' + dockStatus(t);
    if (sub && sub.textContent !== text) sub.textContent = text;
  });
}

// Presence dots and "online" labels, without re-rendering the page.
let presenceTimer = null;
function refreshPresence() {
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => {
    $$('[data-presence-for]').forEach((el) => el.classList.toggle('is-online', signal.isOnline(el.dataset.presenceFor)));
    $$('[data-presence-label]').forEach((el) => {
      const on = signal.isOnline(el.dataset.presenceLabel);
      el.textContent = on ? 'online' : 'offline';
      el.classList.toggle('is-online', on);
    });
    updateTransferCards();
    renderTransferDock();
    // The connection pill and the status line in the connection panel follow the socket.
    const pill = $('.inbox__conn .conn');
    if (pill) pill.outerHTML = signalPillHTML();
    const line = $('#connect-status');
    if (line) line.innerHTML = signalPillHTML();
  }, 200);
}
signal.on('presence', refreshPresence);
signal.on('status', refreshPresence);
transfers.on(() => { updateTransferCards(); renderTransferDock(); });
signal.on('message', (from, data) => transfers.onSignal(from, data));
signal.on('mail', (msg) => receiveMail(msg));

/* ---------------------------------------------------------------------
 * Actions & forms
 * ------------------------------------------------------------------- */
Object.assign(actions, {
  'open-chat': (el) => navigate('inbox', el.dataset.id),
  'inbox-open': (el) => openChat(el.dataset.id),
  'inbox-back': () => { ui.inboxPeerId = null; render(); },
  'inbox-new': () => openNewChatModal(),
  'inbox-send-file': () => sendFileToPeer(),
  'chat-user': (el) => navigate('profile', el.dataset.id),
  'transfer-accept': (el) => acceptTransfer(el.dataset.id),
  'transfer-decline': (el) => transfers.decline(el.dataset.id),
  'transfer-pause': (el) => transfers.pause(el.dataset.id),
  'transfer-resume': (el) => transfers.resume(el.dataset.id),
  'transfer-cancel': (el) => transfers.cancel(el.dataset.id),
  'transfer-retry': (el) => resendFile(el.dataset.id),
  'transfer-open': (el) => openTransferChat(el.dataset.id),
  'signal-settings': () => openSignalModal(),
  'signal-selftest': () => runSelfTest()
});
Object.assign(forms, {
  'chat-form': handleChatSubmit,
  'signal-form': handleSignalSubmit
});
