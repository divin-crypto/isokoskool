/* =====================================================================
   SokoSkool — Shorts: a full-screen, vertically scrolling feed of short
   videos. The videos live in IndexedDB (see media.js) and play straight
   from there; only the active one is playing at any time.
   ===================================================================== */
const shortsUI = { observer: null, raf: 0, active: null, resumeId: null, time: 0, lastTap: 0 };

function shortsList() {
  return state.shorts.slice().sort((a, b) => b.createdAt - a.createdAt);
}
function shortsOf(userId) {
  return shortsList().filter((s) => s.userId === userId);
}

/* ---------------------------------------------------------------------
 * Rendering
 * ------------------------------------------------------------------- */
// The poster is a small JPEG data URL captured when the short was uploaded.
function shortPosterURL(sh) {
  return sh.poster || '';
}

function shortItemHTML(sh, me, i) {
  const u = getUser(sh.userId);
  if (!u) return '';
  const liked = sh.likes.indexOf(me.id) !== -1;
  const mine = u.id === me.id;
  const online = signal.isOnline(u.id);
  const poster = shortPosterURL(sh);
  return '<article class="short' + (i === ui.shortsIndex ? ' is-active' : '') + '" data-short-id="' + esc(sh.id) + '" data-index="' + i + '" data-media-box>' +
    '<video class="short__video" data-media="' + esc(sh.media) + '"' + (poster ? ' poster="' + esc(poster) + '"' : '') +
      ' playsinline loop preload="metadata" disableremoteplayback' + (ui.shortsMuted ? ' muted' : '') + '></video>' +
    '<div class="short__shade"></div>' +
    '<div class="short__burst" aria-hidden="true">' + icon('heart') + '</div>' +
    '<div class="short__side">' +
      '<button type="button" class="short__act' + (liked ? ' is-on' : '') + '" data-action="short-like" data-id="' + esc(sh.id) + '" aria-label="Like">' + icon('heart') + '<span>' + sh.likes.length + '</span></button>' +
      '<button type="button" class="short__act" data-action="short-comments" data-id="' + esc(sh.id) + '" aria-label="Comments">' + icon('comment') + '<span>' + sh.comments.length + '</span></button>' +
      (mine ? '<button type="button" class="short__act" data-action="short-to-story" data-id="' + esc(sh.id) + '" aria-label="Add to your story" title="Add to your story">' + icon('plus') + '<span>Story</span></button>' : '') +
      (mine || me.isAdmin ? '<button type="button" class="short__act" data-action="short-delete" data-id="' + esc(sh.id) + '" aria-label="Delete short">' + icon('trash') + '</button>' : '') +
      '<button type="button" class="short__act" data-action="short-mute" aria-label="' + (ui.shortsMuted ? 'Turn sound on' : 'Turn sound off') + '">' + icon(ui.shortsMuted ? 'mute' : 'sound') + '</button>' +
    '</div>' +
    '<div class="short__meta">' +
      '<div class="short__author">' +
        '<button type="button" class="short__avatar" data-action="open-profile" data-id="' + esc(u.id) + '" aria-label="View profile of ' + esc(u.fullName) + '">' + avatarHTML(u, 42) +
          '<i class="presence' + (online ? ' is-online' : '') + '" data-presence-for="' + esc(u.id) + '"></i></button>' +
        '<div class="short__who"><button type="button" class="short__name" data-action="open-profile" data-id="' + esc(u.id) + '"><span class="truncate">' + esc(u.fullName) + '</span>' + (u.verified ? badge(15) : '') + '</button>' +
          '<span class="short__class">' + esc(u.className) + '</span></div>' +
        (mine ? '' : followBtnHTML(u, 'xs')) +
      '</div>' +
      (sh.caption ? '<p class="short__caption">' + esc(sh.caption) + '</p>' : '') +
    '</div>' +
    '<div class="short__bar"><i></i></div>' +
    '<div class="short__missing">' + icon('alert') + '<span>This video is no longer stored in this browser.</span></div>' +
  '</article>';
}

function shortsEmptyHTML() {
  return '<div class="shorts__empty"><div class="empty__icon">' + icon('video') + '</div>' +
    '<h3>No shorts yet</h3>' +
    '<p>Upload a short video. It plays full screen, and the feed scrolls vertically — swipe up for the next one.</p>' +
    '<button type="button" class="btn btn-primary" data-action="new-short">' + icon('plus') + 'Upload the first short</button></div>';
}

function shortsHTML(me) {
  const list = shortsList();
  return '<section class="shorts" aria-label="Short videos">' +
    '<div class="shorts__feed" id="shorts-feed" tabindex="0">' +
      (list.length ? list.map((sh, i) => shortItemHTML(sh, me, i)).join('') : shortsEmptyHTML()) +
    '</div>' +
    '<div class="shorts__top"><span class="shorts__title">Shorts</span>' +
      '<button type="button" class="shorts__upload" data-action="new-short">' + icon('plus') + '<span>Upload</span></button></div>' +
  '</section>';
}

/* ---------------------------------------------------------------------
 * Playback
 * ------------------------------------------------------------------- */
function paintMuteIcons() {
  $$('[data-action="short-mute"]').forEach((b) => {
    b.innerHTML = icon(ui.shortsMuted ? 'mute' : 'sound');
    b.setAttribute('aria-label', ui.shortsMuted ? 'Turn sound on' : 'Turn sound off');
  });
}

function playShort(video, item) {
  video.muted = ui.shortsMuted;
  const attempt = () => {
    const p = video.play();
    if (p && p.catch) {
      p.catch(() => {
        if (video.muted) return;
        // Browsers only allow sound after a tap: fall back to muted playback.
        video.muted = true;
        ui.shortsMuted = true;
        paintMuteIcons();
        const p2 = video.play();
        if (p2 && p2.catch) p2.catch(() => {});
      });
    }
  };
  if (video.readyState >= 2) attempt();
  else video.addEventListener('loadeddata', () => { if (shortsUI.active === item) attempt(); }, { once: true });
}

function activateShort(item) {
  if (shortsUI.active === item) return;
  const feed = item.parentNode;
  shortsUI.active = item;
  ui.shortsIndex = Number(item.dataset.index) || 0;
  $$('.short', feed).forEach((el) => el.classList.toggle('is-active', el === item));
  const video = $('.short__video', item);
  $$('.short__video', feed).forEach((v) => { if (v !== video) v.pause(); });
  if (!video) return;
  if (shortsUI.resumeId === item.dataset.shortId && shortsUI.time > 0) {
    try { video.currentTime = shortsUI.time; } catch (err) { /* not seekable yet */ }
  }
  playShort(video, item);

  if (shortsUI.raf) cancelAnimationFrame(shortsUI.raf);
  const fill = $('.short__bar i', item);
  const loop = () => {
    if (shortsUI.active !== item) return;
    if (fill) {
      const d = video.duration;
      const k = Number.isFinite(d) && d > 0 ? video.currentTime / d : (video.currentTime % 5) / 5;   // clips without a length
      fill.style.width = (Math.min(1, k) * 100).toFixed(2) + '%';
    }
    shortsUI.time = video.currentTime || 0;
    shortsUI.resumeId = item.dataset.shortId;
    shortsUI.raf = requestAnimationFrame(loop);
  };
  shortsUI.raf = requestAnimationFrame(loop);
}

function shortsMount() {
  const feed = $('#shorts-feed');
  if (!feed) return;
  hydrateMedia(feed);
  const items = $$('.short', feed);
  shortsUI.active = null;
  if (shortsUI.observer) { shortsUI.observer.disconnect(); shortsUI.observer = null; }
  if (!items.length) return;
  const target = items[clamp(ui.shortsIndex, 0, items.length - 1)];
  feed.scrollTop = target.offsetTop;
  shortsUI.observer = new IntersectionObserver((entries) => {
    entries.forEach((en) => { if (en.isIntersecting && en.intersectionRatio >= 0.6) activateShort(en.target); });
  }, { root: feed, threshold: [0.6] });
  items.forEach((el) => shortsUI.observer.observe(el));
  activateShort(target);

  // Double-tap (or double-click) the video to like it.
  feed.onpointerup = (e) => {
    const item = e.target.closest ? e.target.closest('.short') : null;
    if (!item || !e.target.closest('.short__video')) return;
    const now = Date.now();
    if (now - shortsUI.lastTap < 320) {
      toggleShortLike(item.dataset.shortId, true);
      item.classList.remove('is-burst');
      void item.offsetWidth;                 // restart the animation
      item.classList.add('is-burst');
      shortsUI.lastTap = 0;
    } else {
      shortsUI.lastTap = now;
    }
  };
}

function shortsUnmount() {
  if (shortsUI.observer) { shortsUI.observer.disconnect(); shortsUI.observer = null; }
  if (shortsUI.raf) { cancelAnimationFrame(shortsUI.raf); shortsUI.raf = 0; }
  if (shortsUI.active) {
    const v = $('.short__video', shortsUI.active);
    if (v) v.pause();
  }
  shortsUI.active = null;
}

function openShortById(id) {
  const i = shortsList().findIndex((s) => s.id === id);
  if (i >= 0) ui.shortsIndex = i;
  navigate('shorts');
}

document.addEventListener('keydown', (e) => {
  if (ui.route !== 'shorts' || modal.open || storyView) return;
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const item = shortsUI.active;
  if (!item) return;
  const next = e.key === 'ArrowDown' ? item.nextElementSibling : item.previousElementSibling;
  if (next && next.classList.contains('short')) {
    e.preventDefault();
    next.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
  }
});

/* ---------------------------------------------------------------------
 * Upload
 * ------------------------------------------------------------------- */
let pendingShort = null;     // { file, poster }

// Read the duration and grab a poster frame (also proves the browser can play it).
function probeVideo(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ duration: 0, poster: null }), 7000);
    v.preload = 'auto';
    v.muted = true;
    v.playsInline = true;
    v.onerror = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      reject(new Error('This video format cannot be played in this browser. Try MP4 or WebM.'));
    };
    v.onloadeddata = () => {
      const duration = Number.isFinite(v.duration) ? v.duration : 0;
      const capture = () => {
        try {
          const scale = Math.min(1, 360 / Math.max(1, v.videoWidth));
          const c = document.createElement('canvas');
          c.width = Math.max(2, Math.round(v.videoWidth * scale));
          c.height = Math.max(2, Math.round(v.videoHeight * scale));
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          finish({ duration, poster: c.toDataURL('image/jpeg', 0.7) });
        } catch (err) { finish({ duration, poster: null }); }
      };
      const target = Math.min(1, Math.max(0, duration / 3));
      if (target > 0.05) {
        v.onseeked = capture;
        try { v.currentTime = target; } catch (err) { capture(); }
      } else {
        capture();
      }
    };
    v.src = url;
  });
}

function openShortUpload() {
  if (!currentUser()) return;
  pendingShort = null;
  openModal({
    title: 'Upload a short',
    body:
      '<form id="short-form" novalidate>' +
        '<label class="upload upload--story" for="short-video-input">' +
          '<input class="sr-only" type="file" id="short-video-input" data-upload="short-video" accept="video/*">' +
          '<video id="short-video-preview" class="upload__preview" playsinline muted loop hidden disableremoteplayback></video>' +
          '<span class="upload__placeholder" id="short-video-placeholder">' + icon('video') + '<b>Choose a video</b>' +
            '<span>Up to ' + fmtBytes(MAX_VIDEO_FILE) + ', ' + Math.round(MAX_SHORT_SECONDS / 60) + ' minutes or less</span></span>' +
        '</label>' +
        '<p class="field__error" id="short-video-error" style="margin:6px 0"></p>' +
        '<label class="field"><span class="field__label">Caption <span class="muted">(optional)</span></span>' +
          '<textarea class="input" name="caption" rows="2" maxlength="200" placeholder="Say something about your video…"></textarea></label>' +
        '<p class="muted small">The video stays in this browser — it is never uploaded to a server.</p>',
    footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
      '<button type="submit" class="btn btn-primary" id="short-submit" disabled>Post short</button>'
  });
}

async function handleShortUpload(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  const err = $('#short-video-error');
  const btn = $('#short-submit');
  const video = $('#short-video-preview');
  const ph = $('#short-video-placeholder');
  const fail = (msg) => {
    pendingShort = null;
    if (err) err.textContent = msg;
    if (btn) btn.disabled = true;
    toast(msg, 'error');
  };
  try {
    if (!file.type || file.type.indexOf('video/') !== 0) throw new Error('Please choose a video file.');
    if (!file.size) throw new Error('That video file is empty.');
    if (file.size > MAX_VIDEO_FILE) throw new Error('That video is too large. Choose one under ' + fmtBytes(MAX_VIDEO_FILE) + '.');
    const info = await probeVideo(file);
    if (info.duration && info.duration > MAX_SHORT_SECONDS) {
      throw new Error('Shorts must be ' + Math.round(MAX_SHORT_SECONDS / 60) + ' minutes or less (this one is ' + fmtDuration(info.duration * 1000) + ').');
    }
    pendingShort = { file, poster: info.poster };
    if (video) {
      if (video.dataset.objUrl) URL.revokeObjectURL(video.dataset.objUrl);
      video.dataset.objUrl = URL.createObjectURL(file);
      video.src = video.dataset.objUrl;
      video.hidden = false;
      const p = video.play();
      if (p && p.catch) p.catch(() => {});
    }
    if (ph) ph.hidden = true;
    if (err) err.textContent = '';
    if (btn) btn.disabled = false;
  } catch (e) {
    fail(e && e.message ? e.message : 'That video could not be used.');
  }
  input.value = '';
}

async function handleShortSubmit(form) {
  const me = currentUser();
  if (!me) return;
  const p = pendingShort;
  if (!p) {
    const err = $('#short-video-error');
    if (err) err.textContent = 'Please choose a video.';
    return;
  }
  pendingShort = null;
  const btn = $('#short-submit');
  if (btn) btn.disabled = true;
  const caption = val(form, 'caption').trim().slice(0, 200);
  let ref;
  try { ref = 'id:' + (await mediaStore.put(p.file)); }
  catch (err) { toast('That video could not be stored in this browser.', 'error'); return; }
  state.shorts.push({ id: uid('sh'), userId: me.id, media: ref, poster: p.poster || null, caption, createdAt: Date.now(), likes: [], comments: [] });
  ui.shortsIndex = 0;
  save();
  closeModal();
  render();
  toast('Your short is live!', 'success');
}

/* ---------------------------------------------------------------------
 * Likes, comments, sound
 * ------------------------------------------------------------------- */
function paintShortCounts(sh) {
  const me = currentUser();
  if (!me) return;
  const liked = sh.likes.indexOf(me.id) !== -1;
  $$('.short[data-short-id="' + sh.id + '"] [data-action="short-like"]').forEach((b) => {
    b.classList.toggle('is-on', liked);
    const n = $('span', b);
    if (n) n.textContent = sh.likes.length;
  });
  $$('.short[data-short-id="' + sh.id + '"] [data-action="short-comments"] span').forEach((n) => { n.textContent = sh.comments.length; });
}

function toggleShortLike(id, forceOn) {
  const me = currentUser();
  const sh = state.shorts.find((s) => s.id === id);
  if (!me || !sh) return;
  const i = sh.likes.indexOf(me.id);
  const like = forceOn ? true : i === -1;
  if (like && i === -1) sh.likes.push(me.id);
  if (!like && i !== -1) sh.likes.splice(i, 1);
  save();
  paintShortCounts(sh);
}

function toggleShortMute() {
  ui.shortsMuted = !ui.shortsMuted;
  $$('.short__video').forEach((v) => { v.muted = ui.shortsMuted; });
  paintMuteIcons();
  const item = shortsUI.active;
  const v = item ? $('.short__video', item) : null;
  if (v && !ui.shortsMuted) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
}

function commentsListHTML(sh) {
  const list = sh.comments.slice().sort((a, b) => a.createdAt - b.createdAt);
  if (!list.length) return '<p class="muted center" style="padding:22px 0">No comments yet. Be the first.</p>';
  return '<ul class="comments">' + list.map((c) => {
    const u = getUser(c.userId);
    if (!u) return '';
    return '<li class="comment">' + avatarHTML(u, 34) +
      '<div class="comment__body"><div class="comment__head"><b>' + esc(firstName(u.fullName)) + '</b>' + (u.verified ? badge(13) : '') +
      '<span class="muted small">' + timeAgo(c.createdAt) + '</span></div><p>' + esc(c.text) + '</p></div></li>';
  }).join('') + '</ul>';
}

function openShortComments(id) {
  const me = currentUser();
  const sh = state.shorts.find((s) => s.id === id);
  if (!me || !sh) return;
  openModal({
    title: 'Comments · ' + sh.comments.length,
    body: '<div id="short-comments" class="comments-box">' + commentsListHTML(sh) + '</div>' +
      '<form id="short-comment-form" data-id="' + esc(sh.id) + '" class="comment-form" novalidate>' +
        '<input class="input" name="text" maxlength="300" placeholder="Add a comment…" autocomplete="off" aria-label="Comment" data-autofocus>' +
        '<button type="submit" class="btn btn-primary btn-sm">Post</button></form>',
    onMount(root) {
      const box = $('#short-comments', root);
      if (box) box.scrollTop = box.scrollHeight;
    }
  });
}

function handleShortComment(form) {
  const me = currentUser();
  const sh = state.shorts.find((s) => s.id === form.dataset.id);
  const input = form.elements.namedItem('text');
  const text = input ? input.value.trim() : '';
  if (!me || !sh || !text) return;
  sh.comments.push({ id: uid('c'), userId: me.id, text: text.slice(0, 300), createdAt: Date.now() });
  save();
  input.value = '';
  const box = $('#short-comments');
  if (box) { box.innerHTML = commentsListHTML(sh); box.scrollTop = box.scrollHeight; }
  const title = $('#modal-title');
  if (title) title.textContent = 'Comments · ' + sh.comments.length;
  paintShortCounts(sh);
}

function confirmDeleteShort(id) {
  const me = currentUser();
  const sh = state.shorts.find((s) => s.id === id);
  if (!me || !sh || (sh.userId !== me.id && !me.isAdmin)) return;
  openConfirm({
    title: 'Delete this short?',
    message: 'The video, its likes and its comments will be removed.',
    confirmText: 'Delete',
    danger: true,
    onConfirm() {
      state.shorts = state.shorts.filter((s) => s.id !== id);
      releaseMedia(sh.media);
      ui.shortsIndex = Math.max(0, Math.min(ui.shortsIndex, shortsList().length - 1));
      save();
      render();
      toast('Short deleted.');
    }
  });
}

function shortToStory(id) {
  const me = currentUser();
  const sh = state.shorts.find((s) => s.id === id);
  if (!me || !sh || sh.userId !== me.id) return;
  if (storiesOf(me.id).length >= MAX_STORIES_PER_USER) {
    toast('You can keep up to ' + MAX_STORIES_PER_USER + ' stories. Delete one to add another.', 'error');
    return;
  }
  state.stories.push({ id: uid('s'), userId: me.id, media: sh.media, kind: 'video', createdAt: Date.now(), viewedBy: [] });
  save();
  render();
  toast('Added to your story.', 'success');
}

/* ---------------------------------------------------------------------
 * Profile strips (shorts and games shown on a student's profile)
 * ------------------------------------------------------------------- */
function profileStripsHTML(user) {
  const shorts = shortsOf(user.id);
  const games = gamesOf(user.id);
  let html = '';
  if (shorts.length) {
    html += '<div class="strip"><div class="strip__head"><h2>Shorts</h2><span class="muted small">' + shorts.length + ' video' + (shorts.length === 1 ? '' : 's') + '</span></div>' +
      '<div class="strip__track">' + shorts.map((sh) =>
        '<button type="button" class="strip__short" data-action="open-short" data-id="' + esc(sh.id) + '" aria-label="Play short">' +
          (shortPosterURL(sh) ? '<img src="' + esc(shortPosterURL(sh)) + '" alt="" loading="lazy">' : '<span class="strip__short-fallback">' + icon('play') + '</span>') +
          '<span class="strip__stat">' + icon('heart') + sh.likes.length + '</span></button>').join('') + '</div></div>';
  }
  if (games.length) {
    html += '<div class="strip"><div class="strip__head"><h2>Games</h2><span class="muted small">' + games.length + '</span></div>' +
      '<div class="strip__track">' + games.map((g) =>
        '<button type="button" class="strip__game" data-action="open-games">' +
          (g.cover ? '<img src="' + esc(g.cover) + '" alt="" loading="lazy">' : '<span class="strip__game-fallback">' + icon('gamepad') + '</span>') +
          '<span class="strip__game-info"><b class="truncate">' + esc(g.title) + '</b><span>' + fmtBytes(g.size) + ' · ' + (g.price > 0 ? fmtFRW(g.price) : 'Free') + '</span></span></button>').join('') + '</div></div>';
  }
  return html;
}

Object.assign(actions, {
  'new-short': () => openShortUpload(),
  'open-short': (el) => openShortById(el.dataset.id),
  'short-like': (el) => toggleShortLike(el.dataset.id),
  'short-comments': (el) => openShortComments(el.dataset.id),
  'short-mute': () => toggleShortMute(),
  'short-delete': (el) => confirmDeleteShort(el.dataset.id),
  'short-to-story': (el) => shortToStory(el.dataset.id),
  'open-games': () => navigate('games')
});
Object.assign(forms, {
  'short-form': handleShortSubmit,
  'short-comment-form': handleShortComment
});
