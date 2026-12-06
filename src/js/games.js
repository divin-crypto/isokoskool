/* =====================================================================
   SokoSkool — Games.

   A game is a folder from the owner's computer. The folder is zipped in
   the browser and the ZIP is uploaded to the `files` bucket, so the
   listing keeps a public link, its name and size. Every student can then
   download it with one click at any time — the owner does not have to be
   online.

   Free games download right away. A price and the buyer's payment record
   are kept in the open tab only.
   ===================================================================== */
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
const findGame = (gameId) => state.games.find((g) => g.id === gameId) || null;

// A payment record, kept in the same shape everywhere.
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

// The admin decided: tell the buyer and the owner, wherever they are.
function notifyGameOrder(order, status) {
  const me = currentUser();
  if (!me || !order) return;
  const title = '“' + order.game.title + '”';
  const approved = status === 'approved';
  if (order.buyerId !== me.id) cloud.notify(order.buyerId, 'order', approved ? 'The admin approved your payment for ' + title + ' — the download is unlocked.' : 'The admin rejected your payment for ' + title + '.');
  if (order.ownerId && order.ownerId !== me.id) cloud.notify(order.ownerId, 'order', approved ? 'The admin approved a payment for your game ' + title + '.' : 'The admin rejected a payment for your game ' + title + '.');
}

// Game payments arrived or changed in the cloud.
const orderStates = new Map();     // order id -> status last seen
let ordersLoaded = false;
function onOrdersChanged(list) {
  const me = currentUser();
  if (!me) return;
  const now = new Set();
  list.forEach((o) => {
    now.add(o.id);
    const before = orderStates.get(o.id);
    if (ordersLoaded) {
      const buyer = getUser(o.buyerId);
      if (before === undefined) {
        if (me.isAdmin && o.status === 'pending') toast('New game payment from ' + (buyer ? buyer.fullName : 'a student') + '.', 'success');
      } else if (before !== o.status && o.buyerId === me.id) {
        if (o.status === 'approved') toast('The admin approved your payment — the download is unlocked.', 'success');
        else if (o.status === 'rejected') toast('The admin rejected your game payment.', 'error');
      }
    }
    orderStates.set(o.id, o.status);
  });
  orderStates.forEach((_, id) => { if (!now.has(id)) orderStates.delete(id); });
  ordersLoaded = true;
}

/* ---------------------------------------------------------------------
 * Games page
 * ------------------------------------------------------------------- */
function gameCardHTML(g, me) {
  const owner = getUser(g.ownerId);
  if (!owner) return '';
  const mine = owner.id === me.id;
  const order = mine ? null : myOrder(g.id, me.id);
  const file = g.file && (g.file.url || g.file.p2p || (Array.isArray(g.file.parts) && g.file.parts.length)) ? g.file : null;
  const peer = !!(file && file.p2p);
  const cover = g.cover
    ? '<img src="' + esc(g.cover) + '" alt="" loading="lazy">'
    : '<div class="game__fallback">' + icon('gamepad') + '<span>' + esc(g.title) + '</span></div>';
  let actions;
  if (mine) {
    actions = '<span class="game__state is-ok">' + icon(peer ? 'users' : 'cloud') + (file ? (peer ? 'On your device · shared live' : 'Stored in the cloud') : 'No file stored') + '</span>' +
      (file ? '<button type="button" class="btn btn-outline btn-sm" data-action="game-download" data-id="' + esc(g.id) + '">' + icon('download') + 'Download</button>' : '') +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="game-delete" data-id="' + esc(g.id) + '">' + icon('trash') + 'Delete</button>';
  } else if (g.price <= 0 || (order && order.status === 'approved')) {
    actions = '<button type="button" class="btn btn-primary btn-sm" data-action="game-download" data-id="' + esc(g.id) + '">' + icon('download') + 'Download</button>' +
      '<span class="muted small">' + (g.price > 0 ? 'Paid · approved by the admin' : 'Free') + (peer ? ' · ' + (isOnline(owner.id) ? 'owner online' : 'owner offline') : '') + '</span>';
  } else if (order && order.status === 'pending') {
    actions = '<span class="status status--pending">Payment pending admin approval</span>';
  } else {
    actions = '<button type="button" class="btn btn-primary btn-sm" data-action="game-pay" data-id="' + esc(g.id) + '">' + icon('bag') + 'Pay ' + fmtFRW(g.price) + ' to unlock</button>' +
      (order && order.status === 'rejected' ? '<span class="muted small">Your previous payment was rejected.</span>' : '');
  }
  return '<article class="card game" data-game-id="' + esc(g.id) + '">' +
    '<div class="game__cover">' + cover +
      '<span class="game__size">' + (g.size > 0 ? fmtBytes(g.size) : (file ? (peer ? 'Peer-to-peer' : 'Linked') : 'No file')) + '</span>' +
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
    '</div>' +
  '</article>';
}

function gamesEmptyHTML() {
  return '<div class="card empty"><div class="empty__icon">' + icon('gamepad') + '</div>' +
    '<h3>No games yet</h3>' +
    '<p>Add a game folder from your computer. It is zipped and uploaded to the cloud, so every student can download it with one click.</p>' +
    '<button type="button" class="btn btn-primary btn-sm" data-action="new-game">' + icon('plus') + 'Add a game</button></div>';
}

function gamesHTML(me) {
  const list = state.games.slice().sort((a, b) => b.createdAt - a.createdAt);
  return '<section class="games">' +
    '<header class="games__head"><div><h1>Games</h1>' +
      '<p>Every game is a folder that was zipped and stored in the cloud, so it downloads with one click at any time — the owner does not have to be online. ' +
      'Paid games unlock once the admin approves the buyer’s payment.</p></div>' +
      '<button type="button" class="btn btn-primary" data-action="new-game">' + icon('plus') + 'Add a game</button></header>' +
    '<div class="card" id="share-progress" hidden style="margin-bottom:14px"></div>' +
    (list.length ? '<div class="games__grid">' + list.map((g) => gameCardHTML(g, me)).join('') + '</div>' : gamesEmptyHTML()) +
  '</section>';
}

/* ---------------------------------------------------------------------
 * Add / delete
 * ------------------------------------------------------------------- */
let pendingGameFolder = null;   // { name, files, total }
let pendingGameShare = null;    // { name, size, blob, fileName } — peer-to-peer, never uploaded
let pendingGameCover = null;    // picked image { blob, preview, name }

function openGameModal() {
  const me = currentUser();
  if (!me) return;
  pendingGameFolder = null;
  pendingGameShare = null;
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
          '<button type="button" class="filepick" id="game-share-btn" data-action="game-share-device" style="margin-top:8px">' + icon('users') +
            '<span class="filepick__text" id="game-share-text"><b>Share it from my device instead</b><span>Peer-to-peer: no upload, no storage limit — a 1000 GB folder is fine, the other student copies it straight from your computer</span></span></button>' +
          '<p class="field__error" id="game-folder-error"></p></div>' +
        '<label class="field"><span class="field__label">Or paste a download link <span class="muted">(no upload, any size)</span></span>' +
          '<input class="input" name="link" inputmode="url" maxlength="500" placeholder="https://… direct link from Google Drive, Mega, archive.org, MediaFire">' +
          '<span class="small muted">A link skips the upload completely: the game is stored wherever that link points, so its size costs nothing here.</span>' +
          '<span class="field__error" data-error-for="link"></span></label>' +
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
          '<span>Two ways to add a game. <b>Choose a folder</b>: it is zipped in this browser and uploaded in 12 MB pieces, so no single-request limit applies — the only wall is the space left in the project storage (1 GB on the free plan). ' +
          '<b>Paste a link</b>: nothing is uploaded at all, so the game can be any size and costs no storage here. Either way every student can download it with one click, even while you are offline. Paid games unlock after the admin approves the buyer’s payment.</span></div>' +
        '<div id="game-upload" hidden style="margin-top:12px"><span class="game__state" id="game-upload-text"></span>' +
          '<div class="tcard__bar"><i id="game-upload-bar" style="width:0%"></i></div></div>',
    footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
      '<button type="submit" class="btn btn-primary" id="game-submit">Add game</button>'
  });
}

function setPendingGameFolder(picked) {
  pendingGameFolder = picked;
  const text = $('#game-folder-text');
  const btn = $('#game-folder-btn');
  const err = $('#game-folder-error');
  if (text) {
    text.innerHTML = '<b>' + esc(picked.name) + '</b><span>' + picked.files.length + ' file' + (picked.files.length === 1 ? '' : 's') +
      ' · ' + fmtBytes(picked.total) + ' · zipped and uploaded when you tap “Add game”</span>';
  }
  if (btn) btn.classList.add('is-set');
  if (err) err.textContent = '';
  const title = $('#game-form [name="title"]');
  if (title && !title.value.trim()) title.value = picked.name.replace(/[_-]+/g, ' ').slice(0, 80);
}

// Peer-to-peer: the folder is zipped here and kept in this browser (OPFS).
// Nothing is uploaded; while this tab is open the game can be sent to other
// students straight from this device.
async function gameShareDevice() {
  const picked = await pickLocalFolder();
  if (!picked) return;
  if (!picked.files.length) {
    const err = $('#game-folder-error');
    if (err) err.textContent = 'That folder has no files in it.';
    return;
  }
  const text = $('#game-share-text');
  if (text) text.innerHTML = '<b>' + esc(picked.name) + '</b><span>Zipping ' + picked.files.length + ' file' + (picked.files.length === 1 ? '' : 's') + ' · ' + fmtBytes(picked.total) + '…</span>';
  try {
    const zip = await zipFolder(picked.name, picked.files, (done, total) => {
      if (text) text.innerHTML = '<b>' + esc(picked.name) + '</b><span>Zipping… ' + Math.floor((done / total) * 100) + '%</span>';
    });
    pendingGameFolder = null;
    pendingGameShare = { name: picked.name, size: picked.total, blob: zip, fileName: storageSafe(picked.name) + '.zip' };
    const btn = $('#game-share-btn');
    if (btn) btn.classList.add('is-set');
    if (text) text.innerHTML = '<b>' + esc(picked.name) + '</b><span>Ready to share · ' + fmtBytes(picked.total) + ' · nothing will be uploaded</span>';
    const title = $('#game-form [name="title"]');
    if (title && !title.value.trim()) title.value = picked.name.replace(/[_-]+/g, ' ').slice(0, 80);
    const folderText = $('#game-folder-text');
    if (folderText) folderText.innerHTML = '<b>Choose the game folder</b><span>The whole folder, with everything inside it</span>';
    const err = $('#game-folder-error');
    if (err) err.textContent = '';
  } catch (err) {
    toast('The folder could not be prepared. ' + (err && err.message ? err.message : ''), 'error');
  }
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
    const blob = await readImageFile(file, { maxSize: 640, quality: 0.78 });
    pendingGameCover = pickedImage(blob, file);
    const img = $('#game-cover-preview');
    if (img) { img.src = pendingGameCover.preview; img.hidden = false; }
  } catch (err) {
    toast(err && err.message ? err.message : 'That image could not be used.', 'error');
  }
  input.value = '';
}

async function handleGameSubmit(form) {
  const me = currentUser();
  if (!me) return;
  const title = val(form, 'title').trim();
  const priceRaw = val(form, 'price').trim();
  const price = priceRaw === '' ? 0 : Math.round(Number(priceRaw));
  const desc = val(form, 'desc').trim().slice(0, 300);
  const link = val(form, 'link').trim();
  const errors = {};
  if (title.length < 2) errors.title = 'Enter the game title.';
  if (!Number.isFinite(price) || price < 0 || price > GAME_PRICE_MAX) errors.price = 'Enter a price in FRW (0 for free).';
  if (link && !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(link)) errors.link = 'Paste a full link starting with https:// (not the page that shows the file, but the file itself).';
  if (!pendingGameFolder && !link && !pendingGameShare) {
    const e = $('#game-folder-error');
    if (e) e.textContent = 'Choose a folder, share one from your device, or paste a download link.';
  }
  if (Object.keys(errors).length) { showFormErrors(form, errors); return; }

  // A pasted link: nothing is uploaded, the row only points at the file.
  // Peer-to-peer: the ZIP stays on this device, the row only points at it.
  if (pendingGameShare && !pendingGameFolder && !link) {
    const btn0 = $('#game-submit');
    if (btn0) { btn0.disabled = true; btn0.textContent = 'Preparing…'; }
    const gameId = uid('g');
    const peerKey = uid('pk');                 // the name of the copy kept on this device
    try {
      const kept = await sharePut(peerKey, pendingGameShare.blob, (done, total) => {
        if (btn0) btn0.textContent = 'Keeping a copy… ' + Math.floor((done / total) * 100) + '%';
      });
      let coverUrl = null;
      try { const stored = await storePendingImage(pendingGameCover); coverUrl = stored ? stored.url : null; }
      catch (err) { toast('The cover image could not be uploaded.', 'error'); }
      await cloud.put('games', {
        id: gameId, ownerId: me.id, title: title.slice(0, 80), folderName: pendingGameShare.name,
        fileCount: 0, size: pendingGameShare.size, price, cover: coverUrl, desc,
        file: { p2p: true, key: peerKey, name: pendingGameShare.fileName, size: pendingGameShare.size, type: 'application/zip', url: null, path: null },
        createdAt: Date.now()
      });
      pendingGameShare = null;
      pendingGameFolder = null;
      pendingGameCover = null;
      closeModal();
      render();
      shareListenAsOwner();
      toast('Game shared peer-to-peer. Students can copy it from your device while you are online.', 'success');
    } catch (err) {
      toast('The game could not be shared. ' + (err && err.message ? err.message : cloud.describe(err)), 'error');
      if (btn0) { btn0.disabled = false; btn0.textContent = 'Add game'; }
    }
    return;
  }

  if (link && !pendingGameFolder) {
    const btn0 = $('#game-submit');
    if (btn0) { btn0.disabled = true; btn0.textContent = 'Saving…'; }
    let coverUrl = null;
    try { const stored = await storePendingImage(pendingGameCover); coverUrl = stored ? stored.url : null; }
    catch (err) { toast('The cover image could not be uploaded.', 'error'); }
    try {
      await cloud.put('games', {
        id: uid('g'), ownerId: me.id, title: title.slice(0, 80), folderName: title.slice(0, 120),
        fileCount: 0, size: 0, price, cover: coverUrl, desc,
        file: { name: title.replace(/[^\w .-]+/g, '_').slice(0, 60) + '.zip', size: 0, type: '', url: link, path: null },
        createdAt: Date.now()
      });
      pendingGameFolder = null;
      pendingGameCover = null;
      closeModal();
      render();
      toast('Game added with a link. Every student can open it now.', 'success');
    } catch (err) {
      toast('The game could not be added. ' + cloud.describe(err), 'error');
      if (btn0) { btn0.disabled = false; btn0.textContent = 'Add game'; }
    }
    return;
  }

  const picked = pendingGameFolder;
  const cover = pendingGameCover;
  if (picked.total > MAX_FILE_BYTES) {
    const e = $('#game-folder-error');
    if (e) e.textContent = 'That folder is ' + fmtBytes(picked.total) + ', too big for one browser tab. Split the game into smaller games (' + fmtBytes(MAX_FILE_BYTES) + ' is the guard).';
    return;
  }
  const btn = $('#game-submit');
  const box = $('#game-upload');
  const text = $('#game-upload-text');
  const bar = $('#game-upload-bar');
  const setProgress = (label, k) => {
    if (text) text.innerHTML = icon('cloud') + label;
    if (bar) bar.style.width = Math.round(clamp(k, 0, 1) * 100) + '%';
  };
  if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
  if (box) box.hidden = false;
  setProgress('Preparing the ZIP… 0%', 0);

  const id = uid('g');
  const folderName = String(picked.name || 'game').slice(0, 200);
  try {
    const zip = await zipFolder(folderName, picked.files, (done, total) => {
      setProgress('Preparing the ZIP… ' + Math.floor(done / total * 100) + '%', (done / total) * 0.5);
    });
    if (zip.size > MAX_FILE_BYTES) throw new Error('The zipped folder is ' + fmtBytes(zip.size) + '. The limit is ' + fmtBytes(MAX_FILE_BYTES) + '.');
    const zipName = storageSafe(folderName) + '.zip';
    const res = await cloud.upload('games/' + me.id + '/' + id + '_' + zipName, zip, {
      name: zipName, type: 'application/zip', key: 'game:' + id,
      progress(loaded, total) {
        setProgress('Uploading… ' + Math.floor(loaded / total * 100) + '% · ' + fmtBytes(loaded) + ' of ' + fmtBytes(total), 0.5 + (loaded / total) * 0.5);
      }
    });
    let coverUrl = null;
    try { const stored = await storePendingImage(cover); coverUrl = stored ? stored.url : null; }
    catch (err) { toast('The cover image could not be uploaded.', 'error'); }
    pendingGameFolder = null;
    pendingGameCover = null;
    try {
      await cloud.put('games', {
        id, ownerId: me.id, title: title.slice(0, 80), folderName,
        fileCount: picked.files.length, size: picked.total, price, cover: coverUrl, desc,
        file: { name: res.name, size: res.size, type: res.type, url: res.url, path: res.path },
        createdAt: Date.now()
      });
    } catch (err) {
      cloud.deleteFile(res.path);            // the list refused the game: do not leave its ZIP behind
      throw err;
    }
    closeModal();
    render();
    toast('Game uploaded. Every student can download it now.', 'success');
  } catch (err) {
    const cancelled = /canceled/.test(String(err && err.code));
    toast(cancelled ? 'The upload was cancelled.' : 'The game could not be uploaded. ' + (err && err.message && !err.code ? err.message : cloud.describe(err)), cancelled ? '' : 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Add game'; }
    if (box) box.hidden = true;
  }
}

function confirmDeleteGame(gameId) {
  const me = currentUser();
  const g = state.games.find((x) => x.id === gameId);
  if (!me || !g || g.ownerId !== me.id) return;
  openConfirm({
    title: 'Remove this game?',
    message: '“<b>' + esc(g.title) + '</b>” will disappear from the games list and its uploaded copy will be deleted from the cloud. The folder on your computer is not touched.',
    confirmText: 'Remove',
    danger: true,
    onConfirm() {
      cloud.cancelUpload('game:' + gameId);
      cloud.deleteStored(g.file);
      if (g.file && g.file.p2p && g.file.key) shareRemove(g.file.key);
      cloud.remove('games', gameId).catch(() => {});
      state.gameOrders.filter((o) => o.gameId === gameId).forEach((o) => cloud.remove('gameOrders', o.id).catch(() => {}));
      state.games = state.games.filter((x) => x.id !== gameId);
      state.gameOrders = state.gameOrders.filter((o) => o.gameId !== gameId);
      render();
      toast('Game removed.');
    }
  });
}

/* ---------------------------------------------------------------------
 * Download: one click, straight from the cloud
 * ------------------------------------------------------------------- */
async function gameDownload(gameId) {
  const me = currentUser();
  const g = findGame(gameId);
  if (!me || !g) return;
  const order = myOrder(g.id, me.id);
  if (g.ownerId !== me.id && g.price > 0 && !(order && order.status === 'approved')) { openGamePayModal(g); return; }
  const file = g.file;
  if (!file || (!file.url && !file.p2p && !(Array.isArray(file.parts) && file.parts.length))) {
    toast('This game has no stored file.', 'error');
    return;
  }
  // Shared from the owner's device: nothing is stored anywhere else.
  if (file.p2p) {
    if (!isOnline(g.ownerId)) {
      toast('The owner is offline. A peer-to-peer game can only be sent while the owner has SokoSkool open.', 'error');
      return;
    }
    toast('Asking the owner for the file…', 'success');
    shareDownload(g).catch((err) => toast(err && err.message ? err.message : 'The transfer could not start.', 'error'));
    return;
  }
  // A game that was saved as an outside link: let the browser open the host.
  if (!file.path && !(Array.isArray(file.parts) && file.parts.length) && /^https?:/i.test(file.url || '')) {
    window.open(file.url, '_blank', 'noopener');
    return;
  }
  // A game that was sent in pieces is put back together here, one piece at a
  // time, so even a very big ZIP arrives without filling the memory.
  toast('Preparing ' + file.name + '…', 'success');
  try {
    await cloud.saveFile(file, (done, total, part, parts) => {
      if (part && parts > 1) toast('Part ' + part + ' of ' + parts + ' · ' + fmtBytes(done) + ' of ' + fmtBytes(total), 'success');
    });
  } catch (err) {
    toast(err && err.message ? err.message : cloud.describe(err), 'error');
  }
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
          '<span>Pay the owner, then submit your payment reference. The admin (ADELTE) approves it and the download unlocks for you at once.</span></div>' +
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
  const now = Date.now();
  const order = cleanOrder({
    id: uid('o'), gameId: g.id, buyerId: me.id, ownerId: g.ownerId, status: 'pending', method, reference, note,
    createdAt: now, updatedAt: now,
    game: { title: g.title, folderName: g.folderName, fileCount: gameFileCount(g), size: g.size, price: g.price }
  });
  state.gameOrders.push(order);
  cloud.put('gameOrders', order).catch((err) => toast('The payment record could not be saved. ' + cloud.describe(err), 'error'));
  const admin = getAdmin();
  if (admin) cloud.notify(admin.id, 'order', firstName(me.fullName) + ' submitted a payment for “' + g.title + '”.');
  cloud.notify(g.ownerId, 'order', firstName(me.fullName) + ' paid for “' + g.title + '” — waiting for the admin.');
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

Object.assign(actions, {
  'new-game': () => openGameModal(),
  'game-pick-folder': () => gamePickFolder(),
  'game-share-device': () => gameShareDevice(),
  'game-delete': (el) => confirmDeleteGame(el.dataset.id),
  'game-download': (el) => gameDownload(el.dataset.id),
  'game-pay': (el) => { const g = findGame(el.dataset.id); if (g) openGamePayModal(g); }
});
Object.assign(forms, {
  'game-form': handleGameSubmit,
  'game-pay-form': handleGamePaySubmit
});
