/* =====================================================================
   SokoSkool — Games.

   A game is a folder on the owner's computer (the whole folder, with
   everything inside it). The listing stores only its name, size and
   price. Nothing is copied until a buyer asks for it: then the folder
   streams directly to the buyer's computer with the same WebRTC engine
   the inbox uses.

   Free games can be downloaded right away. Paid games unlock once the
   admin has approved the buyer's payment confirmation.
   ===================================================================== */
const gameFiles = new Map();     // gameId -> { name, handle?, files? }; the bytes stay on disk

function gamesOf(userId) {
  return state.games.filter((g) => g.ownerId === userId).sort((a, b) => b.createdAt - a.createdAt);
}
function myOrder(gameId, userId) {
  return state.gameOrders
    .filter((o) => o.gameId === gameId && o.buyerId === userId)
    .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
}
const gameFileCount = (g) => Math.max(1, Number(g.fileCount) || 1);
const gameFilesLabel = (g) => gameFileCount(g) + ' file' + (gameFileCount(g) === 1 ? '' : 's');

// Games that students on other devices share (they must be online to send one).
function remoteGames() {
  const out = [];
  signal.users().forEach((p) => {
    if (!signal.isOnline(p.id) || !Array.isArray(p.games)) return;
    p.games.forEach((g) => {
      if (g && g.id && !state.games.some((x) => x.id === g.id)) out.push(Object.assign({ ownerId: p.id, remote: true }, g));
    });
  });
  return out.sort((a, b) => String(a.title).localeCompare(String(b.title)));
}
function findGame(gameId) {
  return state.games.find((g) => g.id === gameId) || remoteGames().find((g) => g.id === gameId) || null;
}

// A payment record, kept in the same shape on every device it visits.
function cleanOrder(o) {
  return {
    id: String(o.id), gameId: String(o.gameId || ''), buyerId: String(o.buyerId || ''), ownerId: String(o.ownerId || ''),
    status: ['pending', 'approved', 'rejected'].indexOf(o.status) !== -1 ? o.status : 'pending',
    method: String(o.method || '').slice(0, 40), reference: String(o.reference || '').slice(0, 60), note: String(o.note || '').slice(0, 160),
    createdAt: Number(o.createdAt) || Date.now(), decidedAt: Number(o.decidedAt) || 0, updatedAt: Number(o.updatedAt) || Date.now(),
    game: {
      title: String((o.game && o.game.title) || 'Game').slice(0, 80),
      folderName: String((o.game && o.game.folderName) || '').slice(0, 200),
      fileCount: Math.max(1, Number(o.game && o.game.fileCount) || 1),
      size: Math.max(0, Number(o.game && o.game.size) || 0),
      price: Math.max(0, Number(o.game && o.game.price) || 0)
    }
  };
}
function orderMail(to, order) {
  const now = Date.now();
  deliverMail({ id: uid('m'), from: order.buyerId, to, type: 'order', text: '', order, createdAt: now, updatedAt: now });
}
// The admin decided: tell the buyer and the owner.
function sendGameOrderUpdate(order) {
  const me = currentUser();
  if (!me) return;
  [order.buyerId, order.ownerId].forEach((id) => {
    if (!id || id === me.id) return;
    const now = Date.now();
    deliverMail({ id: uid('m'), from: me.id, to: id, type: 'order', text: '', order, createdAt: now, updatedAt: now });
  });
}
// A payment record arrived from another device.
function upsertGameOrder(incoming, fromId) {
  const me = currentUser();
  const admin = getAdmin();
  if (!me || !incoming || !incoming.id) return;
  const order = cleanOrder(incoming);
  const mine = order.buyerId === me.id;
  if (!mine && order.ownerId !== me.id && !me.isAdmin) return;
  if (order.status !== 'pending' && (!admin || fromId !== admin.id)) return;   // only the admin's decision counts
  const i = state.gameOrders.findIndex((x) => x.id === order.id);
  const before = i === -1 ? null : state.gameOrders[i];
  if (before && (before.updatedAt || 0) >= order.updatedAt) return;
  if (i === -1) state.gameOrders.push(order); else state.gameOrders[i] = Object.assign({}, before, order);
  save();
  render();
  if (mine && order.status === 'approved' && (!before || before.status !== 'approved')) toast('The admin approved your payment — the download is unlocked.', 'success');
  else if (mine && order.status === 'rejected' && (!before || before.status !== 'rejected')) toast('The admin rejected your game payment.', 'error');
  else if (!mine && me.isAdmin && !before) toast('New game payment from ' + (person(order.buyerId) ? person(order.buyerId).fullName : 'a student') + '.', 'success');
}

// Folder handles can be kept in IndexedDB, so a game stays linked after a
// reload (the browser asks for permission again the first time it is used).
async function gamesRestoreHandles() {
  let found = false;
  for (const g of state.games) {
    if (gameFiles.has(g.id)) continue;
    try {
      const handle = await mediaStore.getHandle('game:' + g.id);
      if (!handle) continue;
      gameFiles.set(g.id, { name: g.folderName, handle });
      found = true;
      // Already allowed? Then list the folder now so the card shows it as linked.
      let perm = 'granted';
      if (typeof handle.queryPermission === 'function') perm = await handle.queryPermission({ mode: 'read' });
      if (perm === 'granted') {
        const walked = await walkDirectory(handle);
        gameFiles.set(g.id, { name: walked.name, handle, files: walked.files });
      }
    } catch (err) { /* no stored handle, or it no longer opens */ }
  }
  if (found && ui.route === 'games') render();
}

function forgetGameFiles(keepIds) {
  const keep = new Set(keepIds);
  Array.from(gameFiles.keys()).forEach((id) => { if (!keep.has(id)) gameFiles.delete(id); });
}

// The newest inbox card about a game: the owner's open requests, or the buyer's request/transfer.
function latestGameMessage(g, me) {
  const mine = g.ownerId === me.id;
  const list = state.messages.filter((m) => m.gameId === g.id && (mine ? m.to === me.id : (m.from === me.id || m.to === me.id)));
  return list.sort((a, b) => b.createdAt - a.createdAt)[0] || null;
}

/* ---------------------------------------------------------------------
 * Games page
 * ------------------------------------------------------------------- */
function gameCardHTML(g, me) {
  const owner = person(g.ownerId);
  if (!owner) return '';
  const mine = !g.remote && owner.id === me.id;
  const entry = gameFiles.get(g.id);
  const linked = !!(entry && entry.files && entry.files.length);
  const order = mine ? null : myOrder(g.id, me.id);
  const cover = g.cover
    ? '<img src="' + esc(g.cover) + '" alt="" loading="lazy">'
    : '<div class="game__fallback">' + icon('gamepad') + '<span>' + esc(g.title) + '</span></div>';
  let actions;
  if (mine) {
    actions = '<span class="game__state' + (linked ? ' is-ok' : '') + '">' + icon(linked ? 'check' : 'alert') +
      (linked ? 'Folder linked to this computer' : 'Folder not linked in this tab') + '</span>' +
      (linked ? '' : '<button type="button" class="btn btn-outline btn-sm" data-action="game-relink" data-id="' + esc(g.id) + '">' + icon('link') + 'Link folder</button>') +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="game-delete" data-id="' + esc(g.id) + '">' + icon('trash') + 'Delete</button>';
  } else if (g.price <= 0 || (order && order.status === 'approved')) {
    actions = '<button type="button" class="btn btn-primary btn-sm" data-action="game-download" data-id="' + esc(g.id) + '">' + icon('download') + 'Request download</button>' +
      (g.price > 0 ? '<span class="muted small">Paid · approved by the admin</span>' : '<span class="muted small">Free</span>');
  } else if (order && order.status === 'pending') {
    actions = '<span class="status status--pending">Payment pending admin approval</span>';
  } else {
    actions = '<button type="button" class="btn btn-primary btn-sm" data-action="game-pay" data-id="' + esc(g.id) + '">' + icon('bag') + 'Pay ' + fmtFRW(g.price) + ' to unlock</button>' +
      (order && order.status === 'rejected' ? '<span class="muted small">Your previous payment was rejected.</span>' : '');
  }
  const msg = latestGameMessage(g, me);
  return '<article class="card game" data-game-id="' + esc(g.id) + '">' +
    '<div class="game__cover">' + cover +
      '<span class="game__size">' + fmtBytes(g.size) + '</span>' +
      '<span class="game__price' + (g.price > 0 ? '' : ' game__price--free') + '">' + (g.price > 0 ? fmtFRW(g.price) : 'Free') + '</span>' +
    '</div>' +
    '<div class="game__body">' +
      '<h3 class="game__title">' + esc(g.title) + '</h3>' +
      (g.desc ? '<p class="game__desc">' + esc(g.desc) + '</p>' : '') +
      '<div class="game__file">' + icon('folder') + '<span class="truncate">' + esc(g.folderName) + '</span><span class="muted small">' + gameFilesLabel(g) + '</span></div>' +
      '<div class="game__owner">' +
        '<button type="button" class="seller-link" data-action="open-profile" data-id="' + esc(owner.id) + '" aria-label="View profile of ' + esc(owner.fullName) + '">' + avatarHTML(owner, 34) + '</button>' +
        '<div class="seller-meta"><button type="button" class="seller-name" data-action="open-profile" data-id="' + esc(owner.id) + '"><span class="truncate">' + esc(owner.fullName) + '</span>' + (owner.verified ? badge(14) : '') + '</button>' +
        '<span class="seller-class">' + esc(owner.className) + '</span></div>' +
      '</div>' +
      '<div class="game__actions">' + actions + '</div>' +
      (msg ? '<div class="game__transfer">' + transferCardHTML(msg, me) + '</div>' : '') +
    '</div>' +
  '</article>';
}

function gamesEmptyHTML() {
  return '<div class="card empty"><div class="empty__icon">' + icon('gamepad') + '</div>' +
    '<h3>No games yet</h3>' +
    '<p>Add a game folder from your computer — even a 100 GB one. Only its name and size are stored; the folder itself stays on your disk until someone downloads it.</p>' +
    '<button type="button" class="btn btn-primary btn-sm" data-action="new-game">' + icon('plus') + 'Add a game</button></div>';
}

function gamesHTML(me) {
  const list = state.games.slice().sort((a, b) => b.createdAt - a.createdAt);
  const shared = remoteGames();
  return '<section class="games">' +
    '<header class="games__head"><div><h1>Games</h1>' +
      '<p>Game folders stay on the owner’s computer. A download streams the whole folder straight from their PC to yours — nothing is uploaded, so the owner must be online.</p></div>' +
      '<button type="button" class="btn btn-primary" data-action="new-game">' + icon('plus') + 'Add a game</button></header>' +
    (signal.status().enabled ? '' : '<div class="notice notice--warn games__private">' + icon('lock') +
      '<span>This device is not connected, so games shared by students on other devices are not shown. Turn on <b>Connect to other students</b> in Inbox → Connection to see them.</span></div>') +
    (list.length ? '<div class="games__grid">' + list.map((g) => gameCardHTML(g, me)).join('') + '</div>' : gamesEmptyHTML()) +
    (shared.length
      ? '<div class="strip"><div class="strip__head"><h2>Shared by students who are online</h2></div>' +
        '<div class="games__grid">' + shared.map((g) => gameCardHTML(g, me)).join('') + '</div></div>'
      : '') +
  '</section>';
}

/* ---------------------------------------------------------------------
 * Add / link / delete
 * ------------------------------------------------------------------- */
let pendingGameFolder = null;   // { name, handle, files, total }
let pendingGameCover = null;    // data URL

function openGameModal() {
  const me = currentUser();
  if (!me) return;
  pendingGameFolder = null;
  pendingGameCover = null;
  openModal({
    title: 'Add a game',
    body:
      '<form id="game-form" novalidate>' +
        '<label class="field"><span class="field__label">Game title</span>' +
          '<input class="input" name="title" maxlength="80" placeholder="e.g. FIFA 25" data-autofocus>' +
          '<span class="field__error" data-error-for="title"></span></label>' +
        '<div class="field"><span class="field__label">Game folder on this computer</span>' +
          '<button type="button" class="filepick" id="game-folder-btn" data-action="game-pick-folder">' + icon('folder') +
            '<span class="filepick__text" id="game-folder-text"><b>Choose the game folder</b><span>The whole folder, with everything inside it</span></span></button>' +
          '<p class="field__error" id="game-folder-error"></p></div>' +
        '<div class="field-row">' +
          '<label class="field"><span class="field__label">Price (FRW) <span class="muted">(0 = free)</span></span>' +
            '<input class="input" type="number" name="price" min="0" step="1" inputmode="numeric" placeholder="0" value="0">' +
            '<span class="field__error" data-error-for="price"></span></label>' +
          '<div class="field"><span class="field__label">Cover image <span class="muted">(optional)</span></span>' +
            '<label class="coverpick" for="game-cover-input">' +
              '<img id="game-cover-preview" src="' + BLANK_PIXEL + '" alt="" hidden>' +
              '<span class="coverpick__btn">' + icon('image') + 'Upload</span>' +
              '<input class="sr-only" type="file" id="game-cover-input" data-upload="game-cover" accept="image/*"></label></div>' +
        '</div>' +
        '<label class="field"><span class="field__label">Description <span class="muted">(optional)</span></span>' +
          '<textarea class="input" name="desc" rows="2" maxlength="300" placeholder="What is in it, which device it runs on…"></textarea></label>' +
        '<div class="notice">' + icon('info') +
          '<span>The folder is not copied or uploaded. Your browser only remembers where it is, so you can send it when someone asks. Paid games unlock after the admin approves the buyer’s payment.</span></div>',
    footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
      '<button type="submit" class="btn btn-primary">Add game</button>'
  });
}

function setPendingGameFolder(picked) {
  pendingGameFolder = picked;
  const text = $('#game-folder-text');
  const btn = $('#game-folder-btn');
  const err = $('#game-folder-error');
  if (text) {
    text.innerHTML = '<b>' + esc(picked.name) + '</b><span>' + picked.files.length + ' file' + (picked.files.length === 1 ? '' : 's') +
      ' · ' + fmtBytes(picked.total) + ' · stays on your computer</span>';
  }
  if (btn) btn.classList.add('is-set');
  if (err) err.textContent = '';
  const title = $('#game-form [name="title"]');
  if (title && !title.value.trim()) title.value = picked.name.replace(/[_-]+/g, ' ').slice(0, 80);
}

async function gamePickFolder() {
  const picked = await pickLocalFolder();
  if (!picked) return;
  if (!picked.files.length) {
    const err = $('#game-folder-error');
    if (err) err.textContent = 'That folder has no files in it. Choose the folder that holds the game.';
    return;
  }
  setPendingGameFolder(picked);
}

async function handleGameCoverUpload(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    if (file.size > MAX_IMAGE_FILE) throw new Error('That image is too large. Choose one under 15 MB.');
    const dataUrl = await readImageFile(file, { maxSize: 640, quality: 0.78 });
    pendingGameCover = dataUrl;
    const img = $('#game-cover-preview');
    if (img) { img.src = dataUrl; img.hidden = false; }
  } catch (err) {
    toast(err && err.message ? err.message : 'That image could not be used.', 'error');
  }
  input.value = '';
}

function handleGameSubmit(form) {
  const me = currentUser();
  if (!me) return;
  const title = val(form, 'title').trim();
  const priceRaw = val(form, 'price').trim();
  const price = priceRaw === '' ? 0 : Math.round(Number(priceRaw));
  const desc = val(form, 'desc').trim().slice(0, 300);
  const errors = {};
  if (title.length < 2) errors.title = 'Enter the game title.';
  if (!Number.isFinite(price) || price < 0 || price > GAME_PRICE_MAX) errors.price = 'Enter a price in FRW (0 for free).';
  if (!pendingGameFolder) {
    const e = $('#game-folder-error');
    if (e) e.textContent = 'Choose the game folder on your computer.';
  }
  if (Object.keys(errors).length) { showFormErrors(form, errors); return; }

  const picked = pendingGameFolder;
  pendingGameFolder = null;
  const g = {
    id: uid('g'), ownerId: me.id, title: title.slice(0, 80), folderName: String(picked.name || 'game').slice(0, 200),
    fileCount: picked.files.length, size: picked.total, price, cover: pendingGameCover || null, desc, createdAt: Date.now()
  };
  pendingGameCover = null;
  state.games.push(g);
  gameFiles.set(g.id, { name: picked.name, handle: picked.handle || null, files: picked.files });
  if (picked.handle) mediaStore.putHandle('game:' + g.id, picked.handle);
  save();
  signal.publish();
  closeModal();
  render();
  toast('Game added. The folder stays on your PC — keep this tab open when someone wants to download it.', 'success');
}

const folderMatches = (g, picked) => picked.files.length === gameFileCount(g) && picked.total === g.size;

async function gameRelink(gameId) {
  const me = currentUser();
  const g = state.games.find((x) => x.id === gameId);
  if (!me || !g || g.ownerId !== me.id) return;
  const picked = await pickLocalFolder();
  if (!picked) return;
  if (!folderMatches(g, picked)) {
    toast('That folder has ' + picked.files.length + ' files (' + fmtBytes(picked.total) + '), but this game was added as ' +
      gameFilesLabel(g) + ' (' + fmtBytes(g.size) + '). Pick the original folder.', 'error');
    return;
  }
  gameFiles.set(g.id, { name: picked.name, handle: picked.handle || null, files: picked.files });
  if (picked.handle) mediaStore.putHandle('game:' + g.id, picked.handle);
  render();
  toast('Game folder linked.', 'success');
}

function confirmDeleteGame(gameId) {
  const me = currentUser();
  const g = state.games.find((x) => x.id === gameId);
  if (!me || !g || g.ownerId !== me.id) return;
  openConfirm({
    title: 'Remove this game?',
    message: '“<b>' + esc(g.title) + '</b>” will disappear from the games list. The folder on your computer is not touched.',
    confirmText: 'Remove',
    danger: true,
    onConfirm() {
      state.games = state.games.filter((x) => x.id !== gameId);
      state.gameOrders = state.gameOrders.filter((o) => o.gameId !== gameId);
      state.messages = state.messages.filter((m) => m.gameId !== gameId);
      gameFiles.delete(gameId);
      mediaStore.delHandle('game:' + gameId);
      save();
      signal.publish();
      render();
      toast('Game removed.');
    }
  });
}

/* ---------------------------------------------------------------------
 * Download: buyer asks, owner sends, then the direct stream starts
 * ------------------------------------------------------------------- */
function gameDownload(gameId) {
  const me = currentUser();
  const g = findGame(gameId);
  if (!me || !g || g.ownerId === me.id) return;
  const owner = person(g.ownerId);
  if (!owner) return;
  const order = myOrder(g.id, me.id);
  if (g.price > 0 && !(order && order.status === 'approved')) { openGamePayModal(g); return; }
  if (!requireConnection('ask for a game download')) return;

  const open = state.messages.find((m) => m.gameId === g.id && m.from === me.id && m.to === owner.id &&
    (m.request || (m.tid && transfers.isActive(transfers.get(m.tid)))));
  if (open) { toast('You already asked for this game — follow the card below.', 'error'); return; }

  const now = Date.now();
  const msg = {
    id: uid('m'), from: me.id, to: owner.id, type: 'file', text: '',
    file: { name: g.folderName, size: g.size, mime: '', folder: true, count: gameFileCount(g) },
    tid: null, status: 'requested', kind: 'game', gameId: g.id, request: true,
    createdAt: now, updatedAt: now, read: false
  };
  state.messages.push(msg);
  save();
  deliverMail(msg);
  render();
  if (signal.isOnline(owner.id)) toast('Request sent to ' + firstName(owner.fullName) + '. They will get a prompt to send the folder.', 'success');
  else toast('The owner must be online for direct P2P transfer. Your request is waiting in their inbox.', 'error');
}

// Owner side: the folder behind a game, asking for permission again when needed.
async function resolveGameFolder(g) {
  const entry = gameFiles.get(g.id);
  if (entry && entry.files && entry.files.length) return entry;
  if (entry && entry.handle) {
    try {
      let perm = 'granted';
      if (typeof entry.handle.queryPermission === 'function') {
        perm = await entry.handle.queryPermission({ mode: 'read' });
        if (perm !== 'granted') perm = await entry.handle.requestPermission({ mode: 'read' });
      }
      if (perm === 'granted') {
        const walked = await walkDirectory(entry.handle);
        const fresh = { name: walked.name, handle: entry.handle, files: walked.files };
        gameFiles.set(g.id, fresh);
        return fresh;
      }
    } catch (err) { /* the handle is no longer valid: pick the folder again */ }
  }
  return null;
}

async function gameSend(messageId) {
  const me = currentUser();
  const msg = me ? state.messages.find((m) => m.id === messageId && m.to === me.id) : null;
  if (!msg) return;
  const g = state.games.find((x) => x.id === msg.gameId);
  if (!g || g.ownerId !== me.id) { toast('This game is no longer in your library.', 'error'); return; }
  if (!requireConnection('send a game folder')) return;
  if (!signal.isOnline(msg.from)) { toast('The other student must be online for direct P2P transfer.', 'error'); return; }

  let folder = await resolveGameFolder(g);
  if (!folder) {
    const picked = await pickLocalFolder();
    if (!picked) return;
    if (!folderMatches(g, picked)) {
      toast('That folder has ' + picked.files.length + ' files (' + fmtBytes(picked.total) + '), but this game is ' +
        gameFilesLabel(g) + ' (' + fmtBytes(g.size) + ').', 'error');
      return;
    }
    folder = { name: picked.name, handle: picked.handle || null, files: picked.files };
    gameFiles.set(g.id, folder);
    if (picked.handle) mediaStore.putHandle('game:' + g.id, picked.handle);
  }

  const t = transfers.offer({
    to: msg.from, files: folder.files, folder: true, name: g.folderName, size: g.size,
    messageId: msg.id, kind: 'game', gameId: g.id, ref: msg.id
  });
  if (!t) { toast('That folder could not be prepared for sending.', 'error'); return; }
  msg.request = false;
  msg.tid = t.id;
  msg.status = 'offered';
  msg.error = null;
  msg.file = { name: g.folderName, size: g.size, mime: '', folder: true, count: folder.files.length };
  msg.updatedAt = Date.now();
  save();
  closeModal();
  render();
  const buyer = person(msg.from);
  toast('Sending ' + g.title + ' to ' + (buyer ? firstName(buyer.fullName) : 'the buyer') + '…', 'success');
}

function gameDecline(messageId) {
  const me = currentUser();
  const msg = me ? state.messages.find((m) => m.id === messageId && m.to === me.id && m.request) : null;
  if (!msg) return;
  msg.request = false;
  msg.status = 'declined';
  msg.updatedAt = Date.now();
  save();
  deliverMail(msg);
  closeModal();
  render();
  toast('Download request declined.');
}

// A download request arrived for one of my games: ask straight away.
function onGameRequest(msg) {
  const me = currentUser();
  if (!me || modal.open || storyView) return;
  const g = state.games.find((x) => x.id === msg.gameId && x.ownerId === me.id);
  const buyer = person(msg.from);
  if (!g || !buyer) return;
  const paid = g.price > 0 ? myOrder(g.id, buyer.id) : null;
  const payment = g.price <= 0 ? '' : paid && paid.status === 'approved' ? ' The admin has approved their payment.'
    : paid && paid.status === 'pending' ? ' Their payment is still waiting for the admin.'
    : ' This is a paid game and no approved payment was found for them.';
  openModal({
    title: 'Game download request',
    size: 'sm',
    body: '<div class="req-prompt">' + avatarHTML(buyer, 48) +
      '<p><b>' + esc(buyer.fullName) + '</b> (' + esc(buyer.className) + ') wants to download <b>' + esc(g.title) + '</b> (' +
      gameFilesLabel(g) + ', ' + fmtBytes(g.size) + ') from your computer. ' +
      (signal.isOnline(buyer.id) ? 'They are online now.' : 'They are offline right now — you can only send it while they are online.') + payment + '</p></div>',
    footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Not now</button>' +
      '<button type="button" class="btn btn-primary" data-action="game-send" data-id="' + esc(msg.id) + '">' + icon('upload') + 'Send folder</button>'
  });
}

/* ---------------------------------------------------------------------
 * Payment for paid games
 * ------------------------------------------------------------------- */
function openGamePayModal(g) {
  const me = currentUser();
  if (!me) return;
  openModal({
    title: 'Unlock ' + esc(g.title),
    body:
      '<form id="game-pay-form" data-id="' + esc(g.id) + '" novalidate>' +
        '<div class="verify-amount"><span class="verify-amount__label">Game price</span><span class="verify-amount__value">' + fmtFRW(g.price) + '</span></div>' +
        '<div class="notice" style="margin-bottom:14px">' + icon('shield') +
          '<span>Pay the owner, then submit your payment reference. The admin (ADELTE) approves it and the download unlocks. The folder itself is never uploaded — it streams from the owner’s computer to yours.</span></div>' +
        '<label class="field"><span class="field__label">Payment method</span><select class="input" name="method">' +
          '<option value="MTN MoMo">MTN MoMo</option><option value="Airtel Money">Airtel Money</option>' +
          '<option value="Bank deposit">Bank deposit</option><option value="Cash at school">Cash at school</option></select></label>' +
        '<label class="field"><span class="field__label">Transaction reference / receipt no.</span>' +
          '<input class="input" name="reference" maxlength="60" placeholder="e.g. MP2511.4821.A91340" data-autofocus>' +
          '<span class="field__error" data-error-for="reference"></span></label>' +
        '<label class="field"><span class="field__label">Note <span class="muted">(optional)</span></span>' +
          '<textarea class="input" name="note" rows="2" maxlength="160" placeholder="Anything the admin should know"></textarea></label>' +
        '<label class="check"><input type="checkbox" name="confirm"><span>I confirm that I have paid <b>' + fmtFRW(g.price) + '</b> and the details above are correct.</span></label>' +
        '<p class="form-error" id="game-pay-error" role="alert" hidden></p>',
    footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
      '<button type="submit" class="btn btn-primary">Submit payment confirmation</button>'
  });
}

function handleGamePaySubmit(form) {
  const me = currentUser();
  const g = me ? findGame(form.dataset.id) : null;
  if (!me || !g) return;
  const method = val(form, 'method');
  const reference = val(form, 'reference').trim();
  const note = val(form, 'note').trim();
  const confirmed = form.elements.namedItem('confirm').checked;
  const err = $('#game-pay-error');
  if (err) err.hidden = true;
  if (reference.length < 3) { showFormErrors(form, { reference: 'Enter your transaction reference or receipt number.' }); return; }
  if (!confirmed) {
    if (err) {
      err.innerHTML = icon('alert') + '<span>Please tick the box to confirm you have paid ' + fmtFRW(g.price) + '.</span>';
      err.hidden = false;
    }
    return;
  }
  if (!requireConnection('send your payment request to the admin')) return;
  const now = Date.now();
  const order = cleanOrder({
    id: uid('o'), gameId: g.id, buyerId: me.id, ownerId: g.ownerId, status: 'pending', method, reference, note,
    createdAt: now, updatedAt: now,
    game: { title: g.title, folderName: g.folderName, fileCount: gameFileCount(g), size: g.size, price: g.price }
  });
  state.gameOrders.push(order);
  save();
  const admin = getAdmin();
  if (admin && admin.id !== me.id) orderMail(admin.id, order);       // reaches the admin's own device
  closeModal();
  render();
  toast('Payment confirmation submitted. The download unlocks once the admin approves it.', 'success');
}

/* ---------------------------------------------------------------------
 * Admin: game payments
 * ------------------------------------------------------------------- */
function gameOrdersHTML() {
  const orders = state.gameOrders.slice().sort((a, b) =>
    (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || b.createdAt - a.createdAt);
  if (!orders.length) return '<div class="empty empty--sm"><p>No game payments yet.</p></div>';
  return orders.map((o) => {
    const g = state.games.find((x) => x.id === o.gameId) || Object.assign({ title: 'Game', size: 0, price: 0 }, o.game);
    const buyer = person(o.buyerId);
    if (!buyer) return '';
    const owner = person(o.ownerId);
    const st = o.status === 'approved' ? { key: 'paid', label: 'Approved' } : o.status === 'rejected' ? { key: 'rejected', label: 'Rejected' } : { key: 'pending', label: 'Pending review' };
    const details = '<div class="req"><span class="req__method">' + esc(o.method || 'Payment') + '</span>' +
      (o.reference ? '<span class="req__ref">' + esc(o.reference) + '</span>' : '') +
      (o.note ? '<span class="req__note">“' + esc(o.note) + '”</span>' : '') +
      '<span class="req__time">Sent ' + timeAgo(o.createdAt) + '</span></div>';
    const actions = o.status === 'pending'
      ? '<button type="button" class="btn btn-primary btn-xs" data-action="admin-order-approve" data-id="' + esc(o.id) + '">Approve</button>' +
        '<button type="button" class="btn btn-outline btn-xs" data-action="admin-order-reject" data-id="' + esc(o.id) + '">Reject</button>'
      : '<span class="muted small">' + (o.decidedAt ? timeAgo(o.decidedAt) : '') + '</span>';
    return '<div class="order-row" data-id="' + esc(o.id) + '">' +
      '<div class="order-row__game"><b>' + esc(g.title) + '</b><span class="muted small">' + fmtBytes(g.size) + ' · ' + fmtFRW(g.price) +
        (owner ? ' · owner: ' + esc(owner.fullName) : '') + '</span></div>' +
      '<div class="order-row__buyer"><button type="button" class="user-cell" data-action="open-profile" data-id="' + esc(buyer.id) + '">' + avatarHTML(buyer, 34) +
        '<span class="user-cell__info"><span class="name"><span class="truncate">' + esc(buyer.fullName) + '</span></span><span class="sub">' + esc(buyer.className) + '</span></span></button></div>' +
      '<div class="order-row__ref" data-label="Payment details">' + details + '</div>' +
      '<div class="order-row__status" data-label="Status"><span class="status status--' + st.key + '">' + st.label + '</span></div>' +
      '<div class="order-row__actions">' + actions + '</div>' +
    '</div>';
  }).join('');
}

signal.on('presence', () => { if (ui.route === 'games' && !modal.open) render(); });

Object.assign(actions, {
  'new-game': () => openGameModal(),
  'game-pick-folder': () => gamePickFolder(),
  'game-relink': (el) => gameRelink(el.dataset.id),
  'game-delete': (el) => confirmDeleteGame(el.dataset.id),
  'game-download': (el) => gameDownload(el.dataset.id),
  'game-pay': (el) => { const g = findGame(el.dataset.id); if (g) openGamePayModal(g); },
  'game-send': (el) => gameSend(el.dataset.id),
  'game-decline': (el) => gameDecline(el.dataset.id)
});
Object.assign(forms, {
  'game-form': handleGameSubmit,
  'game-pay-form': handleGamePaySubmit
});
