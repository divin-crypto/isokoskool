/* =====================================================================
   SokoSkool — core: state, helpers, marketplace, stories, profiles,
   verification and the admin panel. This file is inlined, together with the
   feature modules that follow it, into one <script> by src/build.py.
   ===================================================================== */

  /* -------------------------------------------------------------------
   * Constants
   * ------------------------------------------------------------------- */
  const ADMIN_USERNAME = 'ADELTE';        // permanent admin account
  const ADMIN_PASSWORD = 'MAB.2010';
  const AUTH_DOMAIN = 'sokoskool.app';    // usernames become <username>@sokoskool.app in Supabase Auth
  const ADMIN_EMAIL = ADMIN_USERNAME.toLowerCase() + '@' + AUTH_DOMAIN;
  // Nothing in the app caps a file any more. Big files are cut into 12 MB
  // pieces while they upload (see cloud.upload), so the only walls left are
  // walls of the storage plan itself: 50 MB per single request (the pieces stay
  // well under it) and the total space of the project. The number below only
  // stops a runaway folder from locking up the browser.
  const MAX_FILE_BYTES = 40 * 1024 * 1024 * 1024;     // one chat attachment or game ZIP
  const VERIFY_FEE = 1000;                // FRW
  const STORY_MS = 5000;
  const MAX_STORIES_PER_USER = 12;
  const MAX_IMAGE_FILE = 15 * 1024 * 1024;
  const MAX_VIDEO_FILE = 120 * 1024 * 1024;   // story and short videos, uploaded to cloud storage
  const MAX_SHORT_SECONDS = 180;
  const MAX_MESSAGE_TEXT = 1000;
  const GAME_PRICE_MAX = 1000000000;
  const DEFAULT_INSTRUCTIONS =
    'Pay 1,000 FRW to the school administration, then submit your payment reference below. ' +
    'The admin (ADELTE) will review your request and activate your badge.';
  const CLASS_SUGGESTIONS = [
    'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'Senior 1', 'Senior 2', 'Senior 3',
    'S4 MCE', 'S5 MCE', 'S6 MCE', 'S4 PCB', 'S5 PCB', 'S6 PCB',
    'S4 BCG', 'S5 BCG', 'S6 BCG', 'S4 HEG', 'S5 HEG', 'S6 HEG',
    'S4 PCM', 'S5 PCM', 'S6 PCM'
  ];
  const RATE_LABELS = ['', 'Poor', 'Fair', 'Good', 'Very good', 'Excellent'];

  /* -------------------------------------------------------------------
   * Tiny helpers
   * ------------------------------------------------------------------- */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel) || []);
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const uid = (prefix) => prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const fmtFRW = (n) => Math.round(Number(n) || 0).toLocaleString('en-US') + ' FRW';
  const fmtBytes = (n) => {
    n = Math.max(0, Number(n) || 0);
    if (n < 1024) return Math.round(n) + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
    return (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)) + ' ' + units[i];
  };
  const fmtSpeed = (bps) => (bps > 0 ? fmtBytes(bps) + '/s' : '\u2014');
  const fmtDuration = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return (h ? h + 'h ' : '') + (m ? m + 'm ' : '') + (s % 60) + 's';
  };
  const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
  const initials = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    return ((parts[0] ? parts[0][0] : '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
  };
  const hashString = (str) => {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  };
  const val = (form, name) => { const el = form.elements.namedItem(name); return el ? el.value : ''; };
  const timeAgo = (ts) => {
    const min = Math.floor(Math.max(0, Date.now() - ts) / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return min + 'm ago';
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + 'h ago';
    const days = Math.floor(hr / 24);
    if (days < 7) return days + 'd ago';
    return new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  };
  const formatDate = (ts) => new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const discountedPrice = (p) => Math.round(p.price * (100 - p.discount) / 100);
  const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const isTouch = () => !!(window.matchMedia && window.matchMedia('(hover: none)').matches);

  /* -------------------------------------------------------------------
   * Icons & shared markup
   * ------------------------------------------------------------------- */
  const ICONS = {
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9v10a1.5 1.5 0 0 0 1.5 1.5H10v-6h4v6h3a1.5 1.5 0 0 0 1.5-1.5V9"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
    tag: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.2"/>',
    camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    more: '<circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    star: '<path d="M12 2.7l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.4l-5.8 3 1.1-6.5L2.6 9.5l6.5-.9z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    eye: '<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="m1 1 22 22"/><path d="M17.94 17.94A10.9 10.9 0 0 1 12 19c-7 0-11-7-11-7a21.8 21.8 0 0 1 5.06-5.94"/><path d="M9.9 4.24A10.9 10.9 0 0 1 12 4c7 0 11 7 11 7a21.8 21.8 0 0 1-2.16 3.19"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>',
    bag: '<path d="M6 7h12l1 13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z"/><path d="M9 7V6a3 3 0 0 1 6 0v1"/>',
    play: '<path d="M8 5.2v13.6L19.5 12z"/>',
    video: '<rect x="2.5" y="6" width="13.5" height="12" rx="2.5"/><path d="m16 10.5 5.5-3v9l-5.5-3z"/>',
    gamepad: '<rect x="2" y="7" width="20" height="11" rx="5"/><path d="M6.5 12.5h3M8 11v3"/><circle cx="15.4" cy="11.4" r=".9" fill="currentColor" stroke="none"/><circle cx="17.9" cy="13.9" r=".9" fill="currentColor" stroke="none"/>',
    google: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 12h-7"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m3.5 7.5 8.5 6 8.5-6"/>',
    bell: '<path d="M18 8.5a6 6 0 1 0-12 0c0 6.5-2.5 7.5-2.5 7.5h17S18 15 18 8.5"/><path d="M13.7 20.5a2 2 0 0 1-3.4 0"/>',
    send: '<path d="M21.5 2.5 10.8 13.2"/><path d="M21.5 2.5 14.6 21.5l-3.8-8.3-8.3-3.8z"/>',
    clip: '<path d="M20 11.5 12.3 19.2a5 5 0 0 1-7.1-7.1l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"/>',
    pause: '<path d="M8.5 5v14M15.5 5v14"/>',
    download: '<path d="M12 3.5v12"/><path d="m7 10.5 5 5 5-5"/><path d="M4.5 20.5h15"/>',
    upload: '<path d="M12 20.5v-12"/><path d="m7 13.5 5-5 5 5"/><path d="M4.5 3.5h15"/>',
    heart: '<path d="M12 20.5s-7.5-4.6-9.3-9.3C1.5 7.9 3.4 4.5 6.9 4.5c2 0 3.7 1 5.1 2.8 1.4-1.8 3.1-2.8 5.1-2.8 3.5 0 5.4 3.4 4.2 6.7-1.8 4.7-9.3 9.3-9.3 9.3z"/>',
    comment: '<path d="M21 11.5a8 8 0 0 1-8 8H5.5L3 21v-5.5A8 8 0 1 1 21 11.5z"/>',
    sound: '<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z"/><path d="M15.5 9a3.5 3.5 0 0 1 0 6"/><path d="M18 6.5a7 7 0 0 1 0 11"/>',
    mute: '<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
    file: '<path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5z"/><path d="M14 3.5v5h5"/>',
    folder: '<path d="M3 7.5a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    lock: '<rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    wifi: '<path d="M2.5 9a14 14 0 0 1 19 0"/><path d="M6 12.5a9 9 0 0 1 12 0"/><path d="M9.5 16a4 4 0 0 1 5 0"/><circle cx="12" cy="19" r="1" fill="currentColor" stroke="none"/>',
    link: '<path d="M10 13.5a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M14 10.5a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 4.5V11h-6.5"/>',
    arrowLeft: '<path d="M19 12H5"/><path d="m11 18-6-6 6-6"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    desktop: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    cloud: '<path d="M7.5 18.5a4.5 4.5 0 0 1-.7-8.95A6 6 0 0 1 18.3 10.6a4 4 0 0 1-.8 7.9z"/>'
  };
  const icon = (name, cls) =>
    '<svg class="icon' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';

  const STAR_D = 'M12 2.7l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.4l-5.8 3 1.1-6.5L2.6 9.5l6.5-.9z';

  // Scalloped circle used for the blue verified badge.
  function scallopPath(cx, cy, r, lobes, bulge) {
    const pts = [];
    for (let i = 0; i < lobes; i++) {
      const a = (2 * Math.PI * i) / lobes - Math.PI / 2;
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    const rad = 2 * r * Math.sin(Math.PI / lobes) * bulge;
    let d = 'M' + pts[0][0].toFixed(2) + ' ' + pts[0][1].toFixed(2);
    for (let i = 1; i <= lobes; i++) {
      const p = pts[i % lobes];
      d += 'A' + rad.toFixed(2) + ' ' + rad.toFixed(2) + ' 0 0 1 ' + p[0].toFixed(2) + ' ' + p[1].toFixed(2);
    }
    return d + 'Z';
  }
  const BADGE_PATH = scallopPath(12, 12, 8.7, 10, 0.56);
  const badge = (size) =>
    '<svg class="vbadge" width="' + (size || 16) + '" height="' + (size || 16) + '" viewBox="0 0 24 24" role="img" aria-label="Verified">' +
    '<title>Verified</title><path fill="#1D9BF0" d="' + BADGE_PATH + '"/>' +
    '<path fill="#fff" d="M10.6 16.6 7 13l1.6-1.6 2 2 4.8-4.8L17 10.2z"/></svg>';

  // Each instance gets its own gradient id: a gradient defined inside a hidden
  // copy of the logo would otherwise be used (and render blank) for visible ones.
  let logoSeq = 0;
  // The mark: a school bag (the market) whose handle is an open book (the
  // school), with a gold coin for trade. The "S" of SokoSkool is drawn inside
  // the bag in the brand gradient, so the letter and the shape work as one.
  const LOGO_SVG = (id, size) =>
    '<svg viewBox="0 0 48 48" width="' + size + '" height="' + size + '" role="img" aria-label="SokoSkool">' +
      '<defs>' +
        '<linearGradient id="' + id + 'bg" x1="0" y1="0" x2="1" y2="1">' +
          '<stop offset="0" stop-color="#6C4DF6"/><stop offset=".55" stop-color="#8B5CF6"/><stop offset="1" stop-color="#EC4899"/>' +
        '</linearGradient>' +
        '<linearGradient id="' + id + 's" x1="0" y1="0" x2="0" y2="1">' +
          '<stop offset="0" stop-color="#7C3AED"/><stop offset="1" stop-color="#DB2777"/>' +
        '</linearGradient>' +
      '</defs>' +
      '<rect width="48" height="48" rx="13" fill="url(#' + id + 'bg)"/>' +
      '<path d="M13.6 19.2h20.8l-1.7 17.1a2.9 2.9 0 0 1-2.9 2.6H18.2a2.9 2.9 0 0 1-2.9-2.6z" fill="#fff"/>' +
      // the handle: two opened pages of a book
      '<path d="M18.4 19.2v-2.6c0-2.9 2.5-5.2 5.6-5.2s5.6 2.3 5.6 5.2v2.6" fill="none" stroke="#fff" stroke-width="2.7" stroke-linecap="round"/>' +
      '<path d="M24 13.6v4.2" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" opacity=".75"/>' +
      '<path d="M28.2 25.4c-.8-.9-1.9-1.4-3.1-1.4-2 0-3.5 1.1-3.5 2.6 0 3.5 6.9 1.9 6.9 5.2 0 1.6-1.6 2.7-3.6 2.7-1.3 0-2.5-.5-3.3-1.4" ' +
        'fill="none" stroke="url(#' + id + 's)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="37.4" cy="11.2" r="5.2" fill="#FFC24B"/>' +
      '<circle cx="37.4" cy="11.2" r="2.5" fill="#FFB01F"/>' +
      '<circle cx="36.6" cy="10.4" r=".95" fill="#FFF3D1" opacity=".9"/>' +
    '</svg>';
  const LOGO = () => {
    const id = 'sskLogo' + (++logoSeq);
    return '<span class="brand__logo" aria-hidden="true">' + LOGO_SVG(id, 38) + '</span>';
  };

  const svgUrl = (svg) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  const BLANK_AVATAR = svgUrl(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#EEF0F6"/>' +
    '<circle cx="50" cy="39" r="17" fill="#C9CEDA"/><path d="M20 88c2-19 14-29 30-29s28 10 30 29z" fill="#C9CEDA"/></svg>'
  );
  const PLACEHOLDER = svgUrl(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#EEEAFD"/><stop offset="1" stop-color="#FCE7F3"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/>' +
    '<g fill="none" stroke="#C4B5FD" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"><rect x="120" y="140" width="160" height="120" rx="14"/>' +
    '<circle cx="160" cy="180" r="10"/><path d="m280 230-50-50-70 70"/></g></svg>'
  );
  const imgSrc = (photo) => photo || PLACEHOLDER;

  const AVATAR_GRADIENTS = [
    ['#6C4DF6', '#A78BFA'], ['#EC4899', '#F472B6'], ['#0EA5E9', '#38BDF8'], ['#10B981', '#34D399'],
    ['#F59E0B', '#FBBF24'], ['#EF4444', '#F87171'], ['#8B5CF6', '#C084FC'], ['#14B8A6', '#2DD4BF']
  ];
  const avatarCache = new Map();
  function avatarSrc(user) {
    if (user.avatar) return user.avatar;
    const key = user.id + '|' + user.fullName;
    let url = avatarCache.get(key);
    if (!url) {
      const palette = user.isAdmin ? ['#101828', '#475467'] : AVATAR_GRADIENTS[hashString(user.id) % AVATAR_GRADIENTS.length];
      const text = initials(user.fullName);
      url = svgUrl(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="' + palette[0] + '"/><stop offset="1" stop-color="' + palette[1] + '"/></linearGradient></defs>' +
        '<rect width="100" height="100" fill="url(#g)"/><text x="50" y="54" text-anchor="middle" dominant-baseline="middle" ' +
        'font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Arial,sans-serif" font-size="' + (text.length > 1 ? 38 : 44) + '" ' +
        'font-weight="700" fill="#ffffff">' + text + '</text></svg>'
      );
      avatarCache.set(key, url);
    }
    return url;
  }
  const avatarHTML = (user, size, cls) =>
    '<img class="avatar' + (cls ? ' ' + cls : '') + '" style="--sz:' + (size || 40) + 'px" src="' + avatarSrc(user) + '" alt="' + esc(user.fullName) + '">';

  function starsHTML(avg, size) {
    let html = '<span class="stars" style="--star-sz:' + (size || 15) + 'px" role="img" aria-label="' + avg.toFixed(1) + ' out of 5 stars">';
    for (let i = 1; i <= 5; i++) {
      const fill = clamp(avg - (i - 1), 0, 1);
      html += '<span class="star"><svg viewBox="0 0 24 24"><path class="star-bg" d="' + STAR_D + '"/>' +
        '<path class="star-fg" d="' + STAR_D + '" style="clip-path:inset(0 ' + (100 - fill * 100).toFixed(1) + '% 0 0)"/></svg></span>';
    }
    return html + '</span>';
  }

  /* -------------------------------------------------------------------
   * State: the app keeps everything in memory and every list mirrors a
   * Supabase table in real time (see cloud.js): profiles, listings, stories,
   * Shorts, ratings, games, game orders, likes, comments, notifications and
   * chat. What one student posts is a row in the database, so every other
   * student sees it at once and it is still there tomorrow. Nothing is kept
   * in localStorage.
   * ------------------------------------------------------------------- */
  function defaultState() {
    return {
      version: 3,
      users: [], products: [], stories: [], ratings: [],
      shorts: [], games: [], gameOrders: [], messages: [],
      likes: [], comments: [], notifications: [],
      settings: { paymentInstructions: DEFAULT_INSTRUCTIONS },
      currentUserId: null
    };
  }

  // The admin's user document (created once, the first time the app is opened).
  function adminProfile(id) {
    return {
      id, fullName: ADMIN_USERNAME, className: 'Administrator', username: ADMIN_USERNAME,
      avatar: null, isAdmin: true, verified: true, following: [],
      verification: { status: 'approved' }, createdAt: Date.now(),
      presence: { state: 'offline', at: 0 }
    };
  }

  let state = defaultState();
  let ratingCache = new Map();
  let authUser = null;              // the Supabase Auth user of this tab
  let bootError = null;             // why the profile could not be loaded (shown instead of a blank page)
  let adminReady = false;           // the admin account has been checked
  let bootPhase = 'boot';           // 'boot' → 'auth' → 'loading' → 'app'
  let pendingSignup = null;         // profile details waiting for the new account

  // Write whatever changed since the last snapshot to the cloud database.
  function save() {
    ratingCache.clear();
    return cloud.save();
  }

  /* -------------------------------------------------------------------
   * Derived data
   * ------------------------------------------------------------------- */
  const getUser = (id) => state.users.find((u) => u.id === id) || null;
  const currentUser = () => getUser(state.currentUserId);
  const getAdmin = () => state.users.find((u) => u.isAdmin);
  const person = (id) => getUser(id);
  // "Online" = that student's tab sent a heartbeat during the last few minutes.
  const isOnline = (id) => cloud.isOnline(getUser(id));
  const followersOf = (userId) => state.users.filter((u) => u.following.indexOf(userId) !== -1);
  const followingOf = (user) => user.following.map(getUser).filter(Boolean);
  const productsOf = (userId) => state.products.filter((p) => p.sellerId === userId);
  const storiesOf = (userId) => state.stories.filter((s) => s.userId === userId).sort((a, b) => a.createdAt - b.createdAt);
  const pendingCount = () => state.users.filter((u) => !u.isAdmin && !u.verified && u.verification.status === 'pending').length;

  function sellerRating(sellerId) {
    let r = ratingCache.get(sellerId);
    if (!r) {
      const list = state.ratings.filter((x) => x.sellerId === sellerId);
      r = { avg: list.length ? list.reduce((sum, x) => sum + x.stars, 0) / list.length : 0, count: list.length };
      ratingCache.set(sellerId, r);
    }
    return r;
  }
  function myRating(sellerId) {
    const me = currentUser();
    return me ? state.ratings.find((r) => r.raterId === me.id && r.sellerId === sellerId) || null : null;
  }

  function verifyState(user) {
    if (user.verified) return 'verified';
    return user.verification && user.verification.status === 'pending' ? 'pending' : 'none';
  }
  function paymentStatus(user) {
    if (user.verified) return { key: 'paid', label: 'Paid · Verified' };
    const st = user.verification ? user.verification.status : 'none';
    if (st === 'pending') return { key: 'pending', label: 'Pending review' };
    if (st === 'rejected') return { key: 'rejected', label: 'Rejected' };
    if (st === 'revoked') return { key: 'revoked', label: 'Badge removed' };
    return { key: 'unpaid', label: 'Not paid' };
  }

  /* -------------------------------------------------------------------
   * UI state
   * ------------------------------------------------------------------- */
  const ui = {
    route: 'feed',          // 'feed' | 'following' | 'profile' | 'admin'
    profileId: null,
    search: '',
    chip: 'all',            // 'all' | 'discount' | 'verified'
    sort: 'newest',         // 'newest' | 'price_asc' | 'price_desc' | 'rating'
    adminSearch: '',
    adminFilter: 'all',     // 'all' | 'pending' | 'verified' | 'unpaid'
    authTab: 'login',      // 'login' | 'signup' | 'code'
    codeStep: 'send',      // 'send' | 'verify' (sign in with an email code)
    codeEmail: '',
    setup: null,           // the details an outside account still has to give
    flashSellerId: null,
    shortsIndex: 0,
    shortsMuted: true,
    peopleSearch: '',
    inboxPeerId: null,
    inboxSearch: ''
  };
  let pendingSignupAvatar = null;
  let pendingProfileAvatar = null;
  let pendingProductPhoto = null;
  const modal = { open: false, refresh: null, lastFocus: null };

  /* -------------------------------------------------------------------
   * Toasts
   * ------------------------------------------------------------------- */
  function toast(message, type) {
    const root = $('#toast-root');
    if (!root) return;
    while (root.children.length >= 2) root.removeChild(root.firstChild);
    const el = document.createElement('div');
    el.className = 'toast' + (type ? ' toast--' + type : '');
    el.setAttribute('role', 'status');
    el.innerHTML = (type === 'error' ? icon('alert') : type === 'success' ? icon('check') : '') + '<span>' + esc(message) + '</span>';
    root.appendChild(el);
    setTimeout(() => {
      el.classList.add('is-leaving');
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 260);
    }, 3400);
  }

  /* -------------------------------------------------------------------
   * Shared fragments
   * ------------------------------------------------------------------- */
  function followBtnHTML(user, size) {
    const me = currentUser();
    if (user.isAdmin && !me.isAdmin) {
      // The admin is followed by everyone and cannot be unfollowed.
      return '<span class="follow-lock" title="Every student follows the school admin">' + icon('lock') + 'Following</span>';
    }
    const following = me.following.indexOf(user.id) !== -1;
    return '<button type="button" class="btn ' + (following ? 'btn-outline' : 'btn-primary') + ' btn-' + (size || 'sm') + '" ' +
      'data-action="toggle-follow" data-id="' + user.id + '" aria-pressed="' + following + '">' + (following ? 'Following' : 'Follow') + '</button>';
  }

  function verifyPillHTML(user) {
    const st = verifyState(user);
    if (st === 'verified') return '<button type="button" class="pill pill--verified" data-action="open-verify">' + badge(16) + '<span>Verified</span></button>';
    if (st === 'pending') return '<button type="button" class="pill pill--pending" data-action="open-verify">' + icon('clock') + '<span>Pending</span></button>';
    return '<button type="button" class="pill pill--verify" data-action="open-verify">' + icon('shield') + '<span>Get Verified (1,000 FRW)</span></button>';
  }

  function verifyCardHTML(user) {
    const st = verifyState(user);
    if (st === 'verified') {
      return '<div class="verify-card__text"><h3>You’re verified ' + badge(18) + '</h3>' +
        '<p>Your blue check appears next to your name in stories, on your profile and on all your listings.</p></div>';
    }
    if (st === 'pending') {
      return '<div class="verify-card__text"><h3>Verification pending</h3>' +
        '<p>Your 1,000 FRW payment confirmation is with the admin. You’ll get the blue check as soon as it’s approved.</p></div>' +
        '<button type="button" class="btn btn-outline btn-sm" data-action="open-verify">View request</button>';
    }
    return '<div class="verify-card__text"><h3>Get your blue check ' + badge(18) + '</h3>' +
      '<p>Stand out with a ✔ next to your name in stories, on your profile and on your listings. One-time fee: <b>1,000 FRW</b>.</p></div>' +
      '<button type="button" class="btn btn-primary btn-sm" data-action="open-verify">Get Verified (1,000 FRW)</button>';
  }

  function userRowHTML(u) {
    const me = currentUser();
    return '<li class="user-row">' +
      '<button type="button" class="user-row__main" data-action="open-profile" data-id="' + u.id + '">' + avatarHTML(u, 44) +
      '<span class="user-row__info"><span class="user-row__name"><span class="truncate">' + esc(u.fullName) + '</span>' +
      (u.verified ? badge(15) : '') + '</span><span class="user-row__sub">' + esc(u.className) + '</span></span></button>' +
      (u.id === me.id ? '' : followBtnHTML(u, 'sm')) + '</li>';
  }

  function emptyStateHTML(me) {
    const filtered = ui.search.trim() !== '' || ui.chip !== 'all';
    let title, text, action;
    if (filtered) {
      title = 'No matching items';
      text = 'Try a different search or clear the filters.';
      action = '<button type="button" class="btn btn-outline btn-sm" data-action="clear-filters">Clear filters</button>';
    } else if (ui.route === 'following') {
      title = 'Nothing here yet';
      text = 'Follow students from the marketplace to see their items in this tab.';
      action = '<button type="button" class="btn btn-primary btn-sm" data-action="nav" data-route="feed">Explore the marketplace</button>';
    } else {
      title = 'No items for sale yet';
      text = 'Be the first to post something for your classmates.';
      action = '<button type="button" class="btn btn-primary btn-sm" data-action="new-product">' + icon('plus') + 'Sell an item</button>';
    }
    return '<div class="card empty"><div class="empty__icon">' + icon('bag') + '</div><h3>' + title + '</h3><p>' + text + '</p>' + action + '</div>';
  }

  /* -------------------------------------------------------------------
   * Stories bar
   * ------------------------------------------------------------------- */
  function barGroups() {
    const me = currentUser();
    const map = new Map();
    state.stories.forEach((st) => {
      const user = getUser(st.userId);
      if (!user) return;
      if (!map.has(user.id)) map.set(user.id, { user, stories: [] });
      map.get(user.id).stories.push(st);
    });
    const groups = Array.from(map.values());
    groups.forEach((g) => {
      g.stories.sort((a, b) => a.createdAt - b.createdAt);
      g.latest = g.stories[g.stories.length - 1].createdAt;
      g.seen = !!me && g.stories.every((s) => s.viewedBy.indexOf(me.id) !== -1);
    });
    groups.sort((a, b) => Number(a.seen) - Number(b.seen) || b.latest - a.latest);
    if (me) {
      const i = groups.findIndex((g) => g.user.id === me.id);
      if (i > 0) groups.unshift(groups.splice(i, 1)[0]);   // your own story first
    }
    return groups;
  }

  function storiesBarHTML(me) {
    const groups = barGroups();
    const mine = groups.find((g) => g.user.id === me.id);
    const others = groups.filter((g) => g.user.id !== me.id);
    const myItem =
      '<div class="story-item story-item--me"><div class="story-me">' +
      '<button type="button" class="story-item__btn" data-action="' + (mine ? 'open-story' : 'add-story') + '" data-id="' + me.id + '" ' +
      'aria-label="' + (mine ? 'View your story' : 'Add a story') + '">' +
      '<span class="ring ' + (mine ? (mine.seen ? 'ring--seen' : '') : 'ring--add') + '">' + avatarHTML(me, 62) +
      (mine && mine.stories.some((x) => x.kind === 'video') ? '<span class="ring__video" title="Video story">' + icon('play') + '</span>' : '') + '</span>' +
      '<span class="story-item__name">Your story</span></button>' +
      '<button type="button" class="story-add" data-action="add-story" aria-label="Add a story">' + icon('plus') + '</button>' +
      '</div></div>';
    const items = others.map((g) =>
      '<div class="story-item"><button type="button" class="story-item__btn" data-action="open-story" data-id="' + g.user.id + '" ' +
      'aria-label="View story by ' + esc(g.user.fullName) + '">' +
      '<span class="ring ' + (g.seen ? 'ring--seen' : '') + '">' + avatarHTML(g.user, 62) +
      (g.user.verified ? '<span class="ring__badge">' + badge(14) + '</span>' : '') +
      (g.stories.some((x) => x.kind === 'video') ? '<span class="ring__video" title="Video story">' + icon('play') + '</span>' : '') + '</span>' +
      '<span class="story-item__name">' + esc(firstName(g.user.fullName)) + '</span></button></div>'
    ).join('');
    return '<section class="stories" aria-label="Stories"><div class="stories__track">' + myItem + items + '</div></section>';
  }

  /* -------------------------------------------------------------------
   * Stories page — the same stories as the bar, but as cards that can be
   * scanned: a student who cannot find a story in the bar finds it here.
   * ------------------------------------------------------------------- */
  function storiesPageHTML(me) {
    const groups = barGroups();
    if (!groups.length) {
      return '<section class="stories-page"><header class="feed-title"><h1>Stories</h1>' +
        '<p>Photos and videos your classmates share, newest first.</p></header>' +
        '<div class="card empty"><div class="empty__icon">' + icon('camera') + '</div><h3>No stories yet</h3>' +
        '<p>Be the first: add a photo or a video and it appears here at once for every student.</p>' +
        '<button type="button" class="btn btn-primary btn-sm" data-action="add-story">' + icon('plus') + 'Add a story</button></div></section>';
    }
    const cards = groups.map((g) => {
      const latest = g.stories[g.stories.length - 1];
      const isVideo = latest.kind === 'video';
      const media = isVideo
        ? '<video class="story-card__media" src="' + esc(latest.media) + '"' + (latest.poster ? ' poster="' + esc(latest.poster) + '"' : '') +
          ' muted playsinline preload="metadata" disableremoteplayback></video>' +
          '<span class="story-card__play">' + icon('play') + '</span>'
        : '<img class="story-card__media" src="' + esc(latest.media) + '" alt="Story by ' + esc(g.user.fullName) + '" loading="lazy">';
      return '<button type="button" class="story-card' + (g.seen ? ' is-seen' : '') + '" data-action="open-story" data-id="' + esc(g.user.id) + '" ' +
        'aria-label="Open the story of ' + esc(g.user.fullName) + '">' +
        media +
        '<span class="story-card__shade"></span>' +
        '<span class="story-card__top">' + avatarHTML(g.user, 28) + '<b>' + esc(firstName(g.user.fullName)) + '</b></span>' +
        '<span class="story-card__foot"><span>' + timeAgo(latest.createdAt) + '</span>' +
        '<span class="muted">' + g.stories.length + ' item' + (g.stories.length === 1 ? '' : 's') + '</span></span>' +
        '</button>';
    }).join('');
    return '<section class="stories-page"><header class="feed-title"><h1>Stories</h1>' +
      '<p>Everything your classmates shared — tap a card to watch it full screen.</p></header>' +
      '<div class="story-cards">' + cards + '</div>' +
      '<button type="button" class="btn btn-primary stories-page__add" data-action="add-story">' + icon('plus') + 'Add a story</button></section>';
  }

  /* -------------------------------------------------------------------
   * Product card — shows only the seller's full name and class
   * ------------------------------------------------------------------- */
  function productCardHTML(p, me) {
    const seller = getUser(p.sellerId) || sellerByName(p.sellerName);
    if (!seller) return '';
    const mine = seller.id === me.id;
    const final = discountedPrice(p);
    const rating = sellerRating(seller.id);
    const given = myRating(seller.id);
    const flash = ui.flashSellerId && ui.flashSellerId === seller.id ? ' is-flash' : '';
    return '' +
      '<article class="card product' + flash + '" data-product-id="' + p.id + '">' +
        '<div class="product__media">' +
          '<img src="' + imgSrc(p.photo) + '" alt="' + esc(p.title) + '" loading="lazy">' +
          (p.discount > 0 ? '<span class="product__badge">-' + p.discount + '%</span>' : '') +
          '<span class="product__time">' + timeAgo(p.createdAt) + '</span>' +
          (mine ? '<button type="button" class="product__menu" data-action="product-menu" data-id="' + p.id + '" aria-label="Listing options">' + icon('more') + '</button>' : '') +
        '</div>' +
        '<div class="product__body">' +
          '<h3 class="product__title">' + esc(p.title) + '</h3>' +
          '<div class="product__price"><span class="price-now">' + fmtFRW(final) + '</span>' +
            (p.discount > 0 ? '<span class="price-was">' + fmtFRW(p.price) + '</span>' : '') + '</div>' +
          (p.discount > 0 ? '<div class="product__save">Save ' + fmtFRW(p.price - final) + '</div>' : '') +
          '<div class="product__seller">' +
            '<button type="button" class="seller-link" data-action="open-profile" data-id="' + seller.id + '" aria-label="View profile of ' + esc(seller.fullName) + '">' + avatarHTML(seller, 38) + '</button>' +
            '<div class="seller-meta">' +
              '<button type="button" class="seller-name" data-action="open-profile" data-id="' + seller.id + '"><span class="truncate">' + esc(seller.fullName) + '</span>' + (seller.verified ? badge(15) : '') + '</button>' +
              '<span class="seller-class">' + esc(seller.className) + '</span>' +
            '</div>' +
            (mine ? '<span class="your-listing">Your listing</span>' : followBtnHTML(seller, 'sm')) +
          '</div>' +
          '<div class="product__rating">' + starsHTML(rating.avg) +
            '<span class="rating-num">' + (rating.count ? rating.avg.toFixed(1) : 'New') + '</span>' +
            (rating.count ? '<span class="rating-count">(' + rating.count + ' review' + (rating.count === 1 ? '' : 's') + ')</span>' : '') +
            (mine
              ? '<button type="button" class="link-btn" data-action="edit-discount" data-id="' + p.id + '">' + icon('tag') + 'Edit discount</button>'
              : '<button type="button" class="link-btn" data-action="rate-seller" data-id="' + seller.id + '">' + icon('star') + (given ? 'Your rating: ' + given.stars + '★' : 'Rate seller') + '</button>') +
          '</div>' +
          '<div class="product__social">' +
            likeButtonHTML('product', p.id) +
            commentButtonHTML('product', p.id) +
          '</div>' +
        '</div>' +
      '</article>';
  }

  /* -------------------------------------------------------------------
   * Feed
   * ------------------------------------------------------------------- */
  function feedProducts(me) {
    let list = state.products.slice();
    if (ui.route === 'following') list = list.filter((p) => me.following.indexOf(p.sellerId) !== -1);
    const q = ui.search.trim().toLowerCase();
    if (q) {
      list = list.filter((p) => {
        const s = getUser(p.sellerId);
        return p.title.toLowerCase().indexOf(q) !== -1 ||
          (s && (s.fullName.toLowerCase().indexOf(q) !== -1 || s.className.toLowerCase().indexOf(q) !== -1));
      });
    }
    if (ui.chip === 'discount') list = list.filter((p) => p.discount > 0);
    if (ui.chip === 'verified') list = list.filter((p) => { const s = getUser(p.sellerId); return !!s && s.verified; });
    const sorters = {
      newest: (a, b) => b.createdAt - a.createdAt,
      price_asc: (a, b) => discountedPrice(a) - discountedPrice(b),
      price_desc: (a, b) => discountedPrice(b) - discountedPrice(a),
      rating: (a, b) => sellerRating(b.sellerId).avg - sellerRating(a.sellerId).avg || b.createdAt - a.createdAt
    };
    return list.sort(sorters[ui.sort] || sorters.newest);
  }

  function feedCountHTML(me) {
    const n = feedProducts(me).length;
    return n + ' item' + (n === 1 ? '' : 's') + (ui.route === 'following' ? ' from students you follow' : '');
  }

  function productGridHTML(me) {
    const list = feedProducts(me);
    return list.length ? list.map((p) => productCardHTML(p, me)).join('') : emptyStateHTML(me);
  }

  const chipHTML = (id, label) =>
    '<button type="button" class="chip' + (ui.chip === id ? ' is-active' : '') + '" data-action="set-chip" data-chip="' + id + '">' + label + '</button>';

  function feedHTML(me) {
    const following = ui.route === 'following';
    const opt = (value, label) => '<option value="' + value + '"' + (ui.sort === value ? ' selected' : '') + '>' + label + '</option>';
    return '' +
      storiesBarHTML(me) +
      (following ? '<div class="feed-title"><h1>Following</h1><p>Items posted by students you follow.</p></div>' : '') +
      '<div class="feed-tools">' +
        '<div class="search">' + icon('search') +
          '<input id="search-input" type="search" placeholder="Search items or sellers…" value="' + esc(ui.search) + '" autocomplete="off" aria-label="Search marketplace"></div>' +
        '<label class="sort"><span class="sr-only">Sort by</span><select id="sort-select" class="input">' +
          opt('newest', 'Newest') + opt('price_asc', 'Price: low to high') + opt('price_desc', 'Price: high to low') + opt('rating', 'Top rated sellers') +
        '</select></label>' +
      '</div>' +
      '<div class="chips" role="group" aria-label="Filters">' + chipHTML('all', 'All items') + chipHTML('discount', 'On discount') + chipHTML('verified', 'Verified sellers') + '</div>' +
      '<div class="feed-count" id="feed-count">' + feedCountHTML(me) + '</div>' +
      '<div class="grid" id="feed-grid">' + productGridHTML(me) + '</div>';
  }

  // Re-render only the results so typing in the search box never loses focus.
  function renderGridOnly() {
    const me = currentUser();
    const grid = $('#feed-grid');
    if (!me || !grid) return;
    grid.innerHTML = productGridHTML(me);
    const count = $('#feed-count');
    if (count) count.textContent = feedCountHTML(me);
  }

  /* -------------------------------------------------------------------
   * Profile
   * ------------------------------------------------------------------- */
  function profileHTML(me) {
    const user = getUser(ui.profileId) || me;
    const isMe = user.id === me.id;
    const rating = sellerRating(user.id);
    const listings = productsOf(user.id).sort((a, b) => b.createdAt - a.createdAt);
    const hasStory = storiesOf(user.id).length > 0;
    const group = hasStory ? barGroups().find((g) => g.user.id === user.id) : null;
    const ringCls = hasStory ? (group && group.seen ? 'ring--seen' : '') : 'ring--none';
    const avatar = '<span class="ring ' + ringCls + '">' + avatarHTML(user, 92) + '</span>';
    const avatarBlock = hasStory
      ? '<button type="button" class="profile__avatar" data-action="open-story" data-id="' + user.id + '" aria-label="View story by ' + esc(user.fullName) + '">' + avatar + '</button>'
      : '<div class="profile__avatar">' + avatar + '</div>';
    const actions = isMe
      ? '<button type="button" class="btn btn-outline btn-sm" data-action="edit-profile">' + icon('edit') + 'Edit profile</button>' +
        '<button type="button" class="btn btn-outline btn-sm" data-action="change-photo">' + icon('camera') + 'Change photo</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="logout">' + icon('logout') + 'Log out</button>'
      : followBtnHTML(user, 'sm') + '<button type="button" class="btn btn-outline btn-sm" data-action="open-chat" data-id="' + user.id + '">' + icon('mail') + 'Message</button>' +
        '<button type="button" class="btn btn-outline btn-sm" data-action="rate-seller" data-id="' + user.id + '">' + icon('star') + 'Rate seller</button>';
    const listingsBlock = listings.length
      ? '<div class="grid">' + listings.map((p) => productCardHTML(p, me)).join('') + '</div>'
      : '<div class="card empty"><div class="empty__icon">' + icon('bag') + '</div><h3>No listings yet</h3><p>' +
        (isMe ? 'Post something for sale and it will show up here.' : 'This student has nothing for sale right now.') + '</p>' +
        (isMe ? '<button type="button" class="btn btn-primary btn-sm" data-action="new-product">' + icon('plus') + 'Sell an item</button>' : '') + '</div>';
    return '' +
      '<section class="profile">' +
        '<div class="card profile__head">' + avatarBlock +
          '<div class="profile__info">' +
            '<h1 class="profile__name"><span>' + esc(user.fullName) + '</span>' + (user.verified ? badge(20) : '') + (user.isAdmin ? '<span class="tag tag--admin">Admin</span>' : '') + '</h1>' +
            '<div class="profile__sub"><span class="profile__class">' + esc(user.className) + '</span><span class="dot">·</span><span>@' + esc(user.username) + '</span></div>' +
          '</div>' +
          '<div class="profile__stats">' +
            '<div class="stat"><b>' + listings.length + '</b><span>Listings</span></div>' +
            '<button type="button" class="stat stat--btn" data-action="open-followers" data-id="' + user.id + '"><b>' + followersOf(user.id).length + '</b><span>Followers</span></button>' +
            '<button type="button" class="stat stat--btn" data-action="open-following" data-id="' + user.id + '"><b>' + user.following.length + '</b><span>Following</span></button>' +
            '<div class="stat"><b>' + (rating.count ? rating.avg.toFixed(1) : '—') + '</b><span>Rating' + (rating.count ? ' (' + rating.count + ')' : '') + '</span></div>' +
          '</div>' +
          '<div class="profile__actions">' + actions + '</div>' +
        '</div>' +
        (isMe && !me.isAdmin ? '<div class="card verify-card">' + verifyCardHTML(me) + '</div>' : '') +
        profileStripsHTML(user, isMe) +
        '<div class="listings-head"><h2>' + (isMe ? 'Your listings' : 'Listings') + '</h2><span class="muted small">' + listings.length + ' item' + (listings.length === 1 ? '' : 's') + '</span></div>' +
        listingsBlock +
      '</section>';
  }

  /* -------------------------------------------------------------------
   * Admin verification panel (ADELTE only)
   * ------------------------------------------------------------------- */
  const adminChipHTML = (id, label) =>
    '<button type="button" class="chip' + (ui.adminFilter === id ? ' is-active' : '') + '" data-action="set-admin-filter" data-chip="' + id + '">' + label + '</button>';

  function adminRowsHTML() {
    const q = ui.adminSearch.trim().toLowerCase();
    let list = state.users.filter((u) => !u.isAdmin);
    if (q) {
      list = list.filter((u) => u.fullName.toLowerCase().indexOf(q) !== -1 || u.username.toLowerCase().indexOf(q) !== -1 || u.className.toLowerCase().indexOf(q) !== -1);
    }
    if (ui.adminFilter === 'pending') list = list.filter((u) => !u.verified && u.verification.status === 'pending');
    else if (ui.adminFilter === 'verified') list = list.filter((u) => u.verified);
    else if (ui.adminFilter === 'unpaid') list = list.filter((u) => !u.verified && u.verification.status !== 'pending');
    list.sort((a, b) => {
      const pa = !a.verified && a.verification.status === 'pending' ? 0 : 1;
      const pb = !b.verified && b.verification.status === 'pending' ? 0 : 1;
      return pa - pb || b.createdAt - a.createdAt;
    });
    if (!list.length) return '<div class="empty empty--sm"><p>No students match this view.</p></div>';
    return list.map(studentRowHTML).join('');
  }

  function studentRowHTML(u) {
    const st = paymentStatus(u);
    const v = u.verification;
    let details = '<span class="muted">—</span>';
    if (v && (v.reference || v.method)) {
      details = '<div class="req"><span class="req__method">' + esc(v.method || 'Payment') + '</span>' +
        (v.reference ? '<span class="req__ref">' + esc(v.reference) + '</span>' : '') +
        (v.note ? '<span class="req__note">“' + esc(v.note) + '”</span>' : '') +
        (v.requestedAt ? '<span class="req__time">Sent ' + timeAgo(v.requestedAt) + '</span>' : '') + '</div>';
    }
    let actions;
    if (u.verified) {
      actions = '<button type="button" class="btn btn-danger btn-xs" data-action="admin-remove" data-id="' + u.id + '">Remove ✔</button>';
    } else if (v.status === 'pending') {
      actions = '<button type="button" class="btn btn-primary btn-xs" data-action="admin-approve" data-id="' + u.id + '">Approve &amp; verify</button>' +
        '<button type="button" class="btn btn-outline btn-xs" data-action="admin-reject" data-id="' + u.id + '">Reject</button>';
    } else {
      actions = '<button type="button" class="btn btn-outline btn-xs" data-action="admin-grant" data-id="' + u.id + '">Grant ✔</button>';
    }
    return '' +
      '<div class="student-row" data-id="' + u.id + '">' +
        '<div class="student-row__user"><button type="button" class="user-cell" data-action="open-profile" data-id="' + u.id + '">' + avatarHTML(u, 40) +
          '<span class="user-cell__info"><span class="name"><span class="truncate">' + esc(u.fullName) + '</span>' + (u.verified ? badge(15) : '') + '</span>' +
          '<span class="sub">@' + esc(u.username) + ' · joined ' + formatDate(u.createdAt) + '</span></span></button></div>' +
        '<div class="student-row__class" data-label="Class">' + esc(u.className) + '</div>' +
        '<div class="student-row__status" data-label="Payment status"><span class="status status--' + st.key + '">' + st.label + '</span></div>' +
        '<div class="student-row__req" data-label="Payment details">' + details + '</div>' +
        '<div class="student-row__actions">' + actions + '</div>' +
      '</div>';
  }

  function adminHTML(me) {
    const students = state.users.filter((u) => !u.isAdmin);
    const verified = students.filter((u) => u.verified).length;
    const pending = pendingCount();
    const pendingOrders = state.gameOrders.filter((o) => o.status === 'pending').length;
    return '' +
      '<section class="admin">' +
        '<header class="admin__head"><div><h1>Admin Verification Panel</h1>' +
          '<p>Review 1,000 FRW payments and grant or remove the blue verified checkmark.</p></div>' +
          '<span class="pill pill--admin">' + icon('shield') + esc(me.username) + '</span></header>' +
        '<div class="stats">' +
          '<div class="card stat-card"><span class="stat-card__label">Registered students</span><b>' + students.length + '</b></div>' +
          '<div class="card stat-card"><span class="stat-card__label">Pending requests</span><b>' + pending + '</b></div>' +
          '<div class="card stat-card"><span class="stat-card__label">Verified students</span><b>' + verified + '</b></div>' +
          '<div class="card stat-card"><span class="stat-card__label">Verified payments</span><b>' + fmtFRW(verified * VERIFY_FEE) + '</b></div>' +
          '<div class="card stat-card"><span class="stat-card__label">Game payments pending</span><b>' + pendingOrders + '</b></div>' +
        '</div>' +
        '<div class="card admin__toolbar">' +
          '<div class="search">' + icon('search') + '<input id="admin-search" type="search" placeholder="Search name, username or class…" value="' + esc(ui.adminSearch) + '" autocomplete="off" aria-label="Search students"></div>' +
          '<div class="chips" role="group" aria-label="Filter students">' +
            adminChipHTML('all', 'All') + adminChipHTML('pending', 'Pending' + (pending ? ' · ' + pending : '')) +
            adminChipHTML('verified', 'Verified') + adminChipHTML('unpaid', 'Not paid') + '</div>' +
        '</div>' +
        '<div class="card admin__list">' +
          '<div class="student-row student-row--head"><span>Student</span><span>Class</span><span>Payment status</span><span>Payment details</span><span>Actions</span></div>' +
          '<div id="admin-rows">' + adminRowsHTML() + '</div>' +
        '</div>' +
        '<div class="card admin__list admin__orders">' +
          '<div class="admin__orders-head"><h3>Game payments</h3><span class="muted small">A paid game unlocks for download once its payment is approved.</span></div>' +
          gameOrdersHTML() +
        '</div>' +
        '<div class="admin__cards">' +
          '<div class="card admin__card"><h3>Payment instructions</h3><p>Shown to students when they tap “Get Verified (1,000 FRW)”.</p>' +
            '<blockquote class="instructions">' + esc(state.settings.paymentInstructions) + '</blockquote>' +
            '<button type="button" class="btn btn-outline btn-sm" data-action="admin-instructions">' + icon('edit') + 'Edit instructions</button></div>' +
          '<div class="card admin__card"><h3>Reset</h3><p>Delete every account, listing, story, Short, game, file and message stored in the cloud — for every student. The admin account stays and you stay logged in.</p>' +
            '<div class="admin__card-actions"><button type="button" class="btn btn-danger btn-sm" data-action="admin-reset">Reset everything</button></div></div>' +
        '</div>' +
      '</section>';
  }

  /* -------------------------------------------------------------------
   * App shell
   * ------------------------------------------------------------------- */
  function resolveRoute(me) {
    if (ui.route === 'admin' && !me.isAdmin) ui.route = 'feed';
    if (ui.route === 'profile') {
      const target = ui.profileId && ui.profileId !== me.id ? getUser(ui.profileId) : me;
      ui.profileId = target ? target.id : me.id;
    }
    return ui.route;
  }

  function adminPillHTML() {
    const pending = pendingCount();
    return '<button type="button" class="pill pill--admin" data-action="nav" data-route="admin">' + icon('shield') +
      '<span>Admin Panel</span>' + (pending ? '<span class="pill__count">' + pending + '</span>' : '') + '</button>';
  }

  function topbarHTML(me, hidden) {
    return '<header class="topbar' + (hidden ? ' topbar--hidden' : '') + '">' +
      '<button type="button" class="brand" data-action="nav" data-route="feed" aria-label="SokoSkool home">' + LOGO() + '<span class="brand__text">SokoSkool</span></button>' +
      '<div class="topbar__actions">' + bellHTML() +
      '<button type="button" class="icon-btn" data-action="nav" data-route="people" aria-label="Everyone here" title="Everyone here">' + icon('users') + '</button>' +
      (me.isAdmin ? adminPillHTML() : verifyPillHTML(me)) +
      '<button type="button" class="topbar__avatar" data-action="nav" data-route="profile" data-id="' + me.id + '" aria-label="Your profile">' + avatarHTML(me, 32) + '</button>' +
      '</div></header>';
  }

  function sidebarHTML(me, route) {
    const pending = me.isAdmin ? pendingCount() : 0;
    const item = (r, iconName, label, extra) =>
      '<button type="button" class="nav__item' + (route === r ? ' is-active' : '') + '" data-action="nav" data-route="' + r + '" title="' + label + '">' +
      icon(iconName) + '<span class="nav__label">' + label + '</span>' + (extra || '') + '</button>';
    return '' +
      '<aside class="sidebar">' +
        '<button type="button" class="brand" data-action="nav" data-route="feed" aria-label="SokoSkool home">' + LOGO() + '<span class="brand__text">SokoSkool</span></button>' +
        '<nav class="nav" aria-label="Main">' +
          item('feed', 'home', 'Home') +
          item('people', 'users', 'People') +
          item('following', 'heart', 'Following') +
          item('stories', 'camera', 'Stories') +
          item('shorts', 'play', 'Shorts') +
          item('games', 'gamepad', 'Games') +
          item('inbox', 'mail', 'Inbox', '<span class="nav__slot" data-unread-slot></span>') +
          '<button type="button" class="nav__item" data-action="open-notifications" title="Notifications">' + icon('bell') +
            '<span class="nav__label">Notifications</span><span class="nav__count" data-note-count hidden></span></button>' +
          item('profile', 'user', 'Profile') +
          (me.isAdmin
            ? item('admin', 'shield', 'Admin Panel', pending ? '<span class="nav__count">' + pending + '</span>' : '')
            : item('verify', 'shield', 'Get Verified')) +
        '</nav>' +
        '<button type="button" class="btn btn-primary sell-btn" data-action="new-product" title="Sell an item">' + icon('plus') + '<span class="sell-btn__text">Sell an item</span></button>' +
        '<div class="sidebar__me">' +
          '<button type="button" class="sidebar__me-btn" data-action="nav" data-route="profile" data-id="' + me.id + '" title="' + esc(me.fullName) + '">' + avatarHTML(me, 40) +
            '<span class="sidebar__me-info"><span class="name"><span class="truncate">' + esc(me.fullName) + '</span>' + (me.verified ? badge(14) : '') + '</span><span class="sub">' + esc(me.className) + '</span></span></button>' +
          '<button type="button" class="icon-btn" data-action="logout" title="Log out" aria-label="Log out">' + icon('logout') + '</button>' +
        '</div>' +
      '</aside>';
  }

  function bottomnavHTML(me, route) {
    const item = (r, iconName, label) =>
      '<button type="button" class="bottomnav__item' + (route === r ? ' is-active' : '') + '" data-action="nav" data-route="' + r + '">' + icon(iconName) + '<span>' + label + '</span></button>';
    const inboxItem = '<button type="button" class="bottomnav__item' + (route === 'inbox' ? ' is-active' : '') + '" data-action="nav" data-route="inbox">' +
      icon('mail') + '<span>Inbox</span><span class="bottomnav__slot" data-unread-slot></span></button>';
    return '<nav class="bottomnav" aria-label="Main">' +
      item('feed', 'home', 'Home') + item('stories', 'camera', 'Stories') + item('shorts', 'play', 'Shorts') +
      '<button type="button" class="bottomnav__sell" data-action="new-product" aria-label="Sell an item">' + icon('plus') + '</button>' +
      item('games', 'gamepad', 'Games') + inboxItem + item('profile', 'user', 'Profile') +
      '</nav>';
  }

  function railHTML(me) {
    // Everybody, online first — not five suggestions.
    const everyone = state.users
      .slice()
      .sort((a, b) => (isOnline(b.id) ? 1 : 0) - (isOnline(a.id) ? 1 : 0) ||
        sellerRating(b.id).avg - sellerRating(a.id).avg || a.fullName.localeCompare(b.fullName));
    return '' +
      '<aside class="rail">' +
        '<div class="card rail__me">' +
          '<button type="button" class="rail__me-top" data-action="nav" data-route="profile" data-id="' + me.id + '">' + avatarHTML(me, 52) +
            '<span class="rail__me-info"><span class="name"><span class="truncate">' + esc(me.fullName) + '</span>' + (me.verified ? badge(16) : '') + '</span>' +
            '<span class="sub">' + esc(me.className) + '</span><span class="sub">@' + esc(me.username) + '</span></span></button>' +
          '<div class="rail__me-stats">' +
            '<button type="button" class="stat stat--btn" data-action="open-followers" data-id="' + me.id + '"><b>' + followersOf(me.id).length + '</b><span>Followers</span></button>' +
            '<button type="button" class="stat stat--btn" data-action="open-following" data-id="' + me.id + '"><b>' + me.following.length + '</b><span>Following</span></button>' +
            '<div class="stat"><b>' + productsOf(me.id).length + '</b><span>Listings</span></div>' +
          '</div>' +
        '</div>' +
        (me.isAdmin ? '' : '<div class="card rail__verify">' + verifyCardHTML(me) + '</div>') +
        '<div class="card rail__suggest"><h3>Everyone here <span class="rail__live"><i></i>' + onlineUsers().length + ' online</span></h3>' +
          '<ul class="user-list user-list--compact">' + everyone.map(userRowHTML).join('') + '</ul>' +
          '<button type="button" class="btn btn-outline btn-sm rail__all" data-action="nav" data-route="people">See all ' + state.users.length + ' accounts</button></div>' +
        '<p class="rail__foot">SokoSkool · School marketplace<br>Listings show only a name and class — never phone numbers or emails.</p>' +
      '</aside>';
  }

  function loadingHTML(text) {
    return '<div class="boot"><div class="boot__card card">' + LOGO() + '<h1>SokoSkool</h1>' +
      '<p class="muted">' + esc(text) + '</p><span class="boot__spinner" aria-hidden="true"></span></div></div>';
  }

  function loadErrorHTML(message) {
    return '<div class="boot"><div class="boot__card boot__card--wide card">' + LOGO() +
      '<h1>Your profile could not be loaded</h1>' +
      '<p class="muted">' + esc(message) + '</p>' +
      '<p class="muted small">This usually means the Supabase tables do not allow this account to read or write yet. ' +
      'Check the setup notes that came with index.html, then try again.</p>' +
      '<button type="button" class="btn btn-primary" data-action="logout">Back to login</button></div></div>';
  }

  function setupHTML() {
    return '<div class="boot"><div class="boot__card boot__card--wide card">' + LOGO() +
      '<h1>SokoSkool needs its Supabase keys</h1>' +
      '<p>Open <b>index.html</b> in a text editor and replace the two values in the ' +
      '<b>SOKOSKOOL_CONFIG</b> block at the top of the file with the ones of your own Supabase project.</p>' +
      '<ol class="boot__steps">' +
        '<li>Create a project at <b>supabase.com</b>.</li>' +
        '<li>Go to <b>Project Settings → API</b> and copy the <b>Project URL</b> and the <b>publishable key</b>.</li>' +
        '<li>Make sure the tables <b>profiles, games, messages, typing_status</b> and the public bucket <b>files</b> exist.</li>' +
        '<li>In <b>Authentication → Sign In / Providers → Email</b>, switch off <b>Confirm email</b>.</li>' +
      '</ol></div></div>';
  }

  function render() {
    const app = $('#app');
    if (bootPhase !== 'app') {
      app.innerHTML = bootError ? loadErrorHTML(bootError)
        : bootPhase === 'auth' ? authHTML()
        : bootPhase === 'setup' ? setupProfileHTML()
        : loadingHTML(bootPhase === 'loading' ? 'Loading your profile…' : 'Connecting to SokoSkool…');
      return;
    }
    const me = currentUser();
    if (!me) { app.innerHTML = loadingHTML('Loading your profile…'); return; }
    const route = resolveRoute(me);
    const content =
      route === 'admin' ? adminHTML(me) :
      route === 'profile' ? profileHTML(me) :
      route === 'stories' ? storiesPageHTML(me) :
      route === 'shorts' ? shortsHTML(me) :
      route === 'games' ? gamesHTML(me) :
      route === 'inbox' ? inboxHTML(me) :
      route === 'people' ? peopleHTML(me) :
      feedHTML(me);
    const wide = route === 'admin' || route === 'inbox';
    const noRail = wide || route === 'shorts';
    app.innerHTML =
      topbarHTML(me, route === 'shorts') +
      '<div class="layout' + (wide ? ' layout--wide' : '') + (route === 'shorts' ? ' layout--shorts' : '') + (route === 'inbox' ? ' layout--inbox' : '') + '">' +
        sidebarHTML(me, route) +
        '<main class="main" id="main">' + content + '</main>' +
        (noRail ? '' : railHTML(me)) +
      '</div>' +
      bottomnavHTML(me, route);
    ui.flashSellerId = null;      // the highlight has been painted; play it once
    hydrateMedia(app);            // load photos/videos that live in IndexedDB
    updateNavBadges();
    if (route === 'shorts') shortsMount();
    if (route === 'inbox') inboxMount();
    if (route === 'people') {
      const input = $('#people-input');
      if (input) input.addEventListener('input', () => {
        ui.peopleSearch = input.value;
        const main = $('#main');
        if (main) { main.innerHTML = peopleHTML(me); const again = $('#people-input'); if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); } }
      });
    }
  }

  // Re-render the page without losing what is being typed or the cursor's place.
  function renderKeepingInput() {
    const active = document.activeElement;
    const app = $('#app');
    const typing = !!active && active !== document.body && !!app && app.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
    const id = typing && active.id ? active.id : null;
    const value = typing ? active.value : null;
    let start = null, end = null;
    if (typing) { try { start = active.selectionStart; end = active.selectionEnd; } catch (err) { /* not a text field */ } }
    render();
    if (!id) return;
    const again = document.getElementById(id);
    if (!again) return;
    if (value !== null && again.value !== value) again.value = value;
    try { again.focus({ preventScroll: true }); if (start !== null) again.setSelectionRange(start, end); } catch (err) { /* leave it */ }
  }

  /* -------------------------------------------------------------------
   * Auth screen
   * ------------------------------------------------------------------- */
  function authHeroHTML() {
    return '' +
      '<section class="auth__hero">' +
        '<div class="auth__brand">' + LOGO() + '<span>SokoSkool</span></div>' +
        '<h1>Trade, share and connect with your school.</h1>' +
        '<p class="auth__lead">A student-only marketplace and social feed. Buy and sell safely — listings show only a name and class, never phone numbers or emails.</p>' +
        '<ul class="auth__list">' +
          '<li><span>' + icon('image') + '</span><span>Share photo stories with your classmates</span></li>' +
          '<li><span>' + icon('users') + '</span><span>Follow sellers you trust and rate them 1–5 stars</span></li>' +
          '<li><span>' + icon('tag') + '</span><span>Post items in FRW and change discounts anytime</span></li>' +
          '<li><span>' + badge(20) + '</span><span>Get the blue verified check for 1,000 FRW</span></li>' +
        '</ul>' +
      '</section>';
  }
  function authBrandHTML() {
    return '<div class="auth__mobile-brand">' + LOGO() + '<div><strong>SokoSkool</strong><span>Student trading &amp; social marketplace</span></div></div>';
  }
  function authHTML() {
    const mode = ui.authTab === 'signup' ? 'signup' : ui.authTab === 'code' ? 'code' : 'login';
    const login = mode === 'login';
    return '' +
      '<div class="auth">' + authHeroHTML() +
        '<section class="auth__panel"><div class="auth__card card">' + authBrandHTML() +
          (mode === 'code' ? '' :
          '<div class="tabs" role="tablist">' +
            '<button type="button" class="tab' + (login ? ' is-active' : '') + '" data-action="auth-tab" data-tab="login" role="tab" aria-selected="' + login + '">Log in</button>' +
            '<button type="button" class="tab' + (!login ? ' is-active' : '') + '" data-action="auth-tab" data-tab="signup" role="tab" aria-selected="' + !login + '">Sign up</button>' +
          '</div>') +
          (mode === 'login' ? loginFormHTML() + otherWaysHTML() : mode === 'signup' ? signupFormHTML() + otherWaysHTML() : codeFormHTML()) +
        '</div></section>' +
      '</div>';
  }

  // The other ways in: a Google account, or a code sent to an email address.
  function otherWaysHTML() {
    return '' +
      '<div class="auth__or"><span>or</span></div>' +
      '<div class="auth__alt">' +
        '<button type="button" class="btn btn-outline btn-block" data-action="google-signin">' + icon('google') + 'Continue with Google</button>' +
        '<button type="button" class="btn btn-outline btn-block" data-action="email-code">' + icon('mail') + 'Sign in with an email code</button>' +
      '</div>';
  }

  function codeFormHTML() {
    const verify = ui.codeStep === 'verify';
    return '' +
      '<form id="code-form" class="auth-form" novalidate>' +
        '<h2 class="auth__title">Sign in with an email code</h2>' +
        '<p class="auth__sub">' + (verify
          ? 'We sent an email to <b>' + esc(ui.codeEmail) + '</b>. Open the link in it to sign in — or type the code if the email shows one.'
          : 'Enter your own email address. We email you a link that signs you in, no password needed.') + '</p>' +
        '<p class="form-error" id="code-error" role="alert" hidden></p>' +
        (verify
          ? '<label class="field"><span class="field__label">Code</span>' +
              '<input class="input" name="code" inputmode="numeric" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" placeholder="Only if the email shows a code" data-autofocus></label>' +
            '<button type="submit" class="btn btn-primary btn-block btn-lg">Verify and sign in</button>' +
            '<p class="auth__switch"><button type="button" class="link-btn" data-action="code-resend">Send another email</button> · <button type="button" class="link-btn" data-action="auth-tab" data-tab="login">Back</button></p>'
          : '<label class="field"><span class="field__label">Your email address</span>' +
              '<input class="input" type="email" name="email" autocomplete="email" autocapitalize="none" spellcheck="false" placeholder="you@example.com" data-autofocus></label>' +
            '<button type="submit" class="btn btn-primary btn-block btn-lg">Send code</button>' +
            '<p class="auth__switch"><button type="button" class="link-btn" data-action="auth-tab" data-tab="login">Back</button></p>') +
      '</form>';
  }

  // Google and email-code accounts have no username yet: ask for it once.
  function setupProfileHTML() {
    const d = ui.setup || {};
    const options = CLASS_SUGGESTIONS.map((c) => '<option value="' + c + '"></option>').join('');
    return '' +
      '<div class="auth">' + authHeroHTML() +
        '<section class="auth__panel"><div class="auth__card card">' + authBrandHTML() +
          '<form id="setup-form" class="auth-form" novalidate>' +
            '<h2 class="auth__title">Finish your profile</h2>' +
            '<p class="auth__sub">You signed in as <b>' + esc(d.email || '') + '</b>. Choose the name and username other students will see.</p>' +
            '<label class="field"><span class="field__label">Full name</span>' +
              '<input class="input" name="fullName" maxlength="60" autocomplete="name" value="' + esc(d.fullName || '') + '" placeholder="e.g. Aline Uwase" data-autofocus>' +
              '<span class="field__error" data-error-for="fullName"></span></label>' +
            '<label class="field"><span class="field__label">Student class</span>' +
              '<input class="input" name="studentClass" list="class-list" maxlength="30" value="' + esc(d.className || '') + '" placeholder="e.g. S5 MCE or Senior 3">' +
              '<datalist id="class-list">' + options + '</datalist>' +
              '<span class="field__error" data-error-for="studentClass"></span></label>' +
            '<label class="field"><span class="field__label">Username</span>' +
              '<input class="input" name="username" maxlength="20" autocomplete="username" autocapitalize="none" spellcheck="false" value="' + esc(d.username || '') + '" placeholder="e.g. aline">' +
              '<span class="field__error" data-error-for="username"></span></label>' +
            '<button type="submit" class="btn btn-primary btn-block btn-lg">Continue</button>' +
            '<p class="auth__switch"><button type="button" class="link-btn" data-action="logout">Use a different account</button></p>' +
          '</form>' +
        '</div></section>' +
      '</div>';
  }
  function askProfileDetails(user) {
    const meta = user.user_metadata || {};
    const guess = String(user.email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 20);
    ui.setup = {
      email: String(user.email || ''),
      fullName: String(meta.full_name || meta.name || ''),
      className: String(meta.class_name || ''),
      username: /^[a-z0-9._-]{3,20}$/.test(guess) && guess !== ADMIN_USERNAME.toLowerCase() ? guess : ''
    };
    bootPhase = 'setup';
    render();
    window.scrollTo(0, 0);
  }

  function loginFormHTML() {
    return '' +
      '<form id="login-form" class="auth-form" novalidate>' +
        '<p class="form-error" id="login-error" role="alert" hidden></p>' +
        '<label class="field"><span class="field__label">Username</span>' +
          '<input class="input" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="e.g. aline" data-autofocus></label>' +
        '<label class="field"><span class="field__label">Password</span>' +
          '<span class="pw"><input class="input" type="password" name="password" id="login-password" autocomplete="current-password" placeholder="Your password">' +
          '<button type="button" class="pw__toggle" data-action="toggle-pw" data-target="login-password" aria-label="Show password">' + icon('eye') + '</button></span></label>' +
        '<button type="submit" class="btn btn-primary btn-block btn-lg">Log in</button>' +
        '<p class="auth__switch">New here? <button type="button" class="link-btn" data-action="auth-tab" data-tab="signup">Create a student account</button></p>' +
      '</form>';
  }

  function signupFormHTML() {
    const options = CLASS_SUGGESTIONS.map((c) => '<option value="' + c + '"></option>').join('');
    return '' +
      '<form id="signup-form" class="auth-form" novalidate>' +
        '<div class="avatar-picker">' +
          '<label class="avatar-picker__label" for="signup-avatar-input" title="Upload a profile picture">' +
            '<img id="signup-avatar-preview" src="' + (pendingSignupAvatar ? pendingSignupAvatar.preview : BLANK_AVATAR) + '" alt="Profile picture preview">' +
            '<span class="avatar-picker__cam">' + icon('camera') + '</span></label>' +
          '<input class="sr-only" type="file" id="signup-avatar-input" data-upload="signup-avatar" accept="image/*">' +
          '<div class="avatar-picker__text"><strong>Profile picture</strong><span>Optional — you can add or change it any time.</span></div>' +
        '</div>' +
        '<label class="field"><span class="field__label">Full name</span>' +
          '<input class="input" name="fullName" maxlength="60" autocomplete="name" placeholder="e.g. Aline Uwase" data-autofocus>' +
          '<span class="field__error" data-error-for="fullName"></span></label>' +
        '<label class="field"><span class="field__label">Student class</span>' +
          '<input class="input" name="studentClass" list="class-list" maxlength="30" placeholder="e.g. S5 MCE or Senior 3">' +
          '<datalist id="class-list">' + options + '</datalist>' +
          '<span class="field__error" data-error-for="studentClass"></span></label>' +
        '<label class="field"><span class="field__label">Username</span>' +
          '<input class="input" name="username" maxlength="20" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="e.g. aline">' +
          '<span class="field__error" data-error-for="username"></span></label>' +
        '<label class="field"><span class="field__label">Password</span>' +
          '<span class="pw"><input class="input" type="password" name="password" id="signup-password" autocomplete="new-password" placeholder="At least 6 characters">' +
          '<button type="button" class="pw__toggle" data-action="toggle-pw" data-target="signup-password" aria-label="Show password">' + icon('eye') + '</button></span>' +
          '<span class="field__error" data-error-for="password"></span></label>' +
        '<button type="submit" class="btn btn-primary btn-block btn-lg">Create account</button>' +
        '<p class="auth__hint">' + icon('users') + '<span>Every new student account automatically follows the school admin <b>ADELTE</b>.</span></p>' +
        '<p class="auth__switch">Already have an account? <button type="button" class="link-btn" data-action="auth-tab" data-tab="login">Log in</button></p>' +
      '</form>';
  }

  function showFormErrors(form, errors) {
    $$('[data-error-for]', form).forEach((el) => { el.textContent = errors[el.dataset.errorFor] || ''; });
    Object.keys(errors).forEach((name) => {
      const el = form.elements.namedItem(name);
      if (el && el.classList) el.classList.add('is-invalid');
    });
    const first = form.querySelector('.is-invalid');
    if (first) { try { first.focus({ preventScroll: false }); } catch (err) { first.focus(); } }
  }
  function clearFieldError(input) {
    if (!input.form || !input.name) return;
    input.classList.remove('is-invalid');
    const err = input.form.querySelector('[data-error-for="' + input.name + '"]');
    if (err) err.textContent = '';
  }

  function resetUi() {
    ui.route = 'feed'; ui.profileId = null; ui.search = ''; ui.chip = 'all'; ui.sort = 'newest';
    ui.adminSearch = ''; ui.adminFilter = 'all'; ui.flashSellerId = null;
    ui.shortsIndex = 0; ui.inboxPeerId = null; ui.inboxSearch = '';
  }

  // Supabase Auth finished restoring (or changing) this tab's session.
  function onAuthChanged(user) {
    if (user && authUser && user.id === authUser.id) return;       // the same session again
    authUser = user || null;
    bootError = null;
    ui.setup = null;
    if (user) {
      state = defaultState();
      state.currentUserId = user.id;
      bootPhase = 'loading';
      cloud.start(user.id);
      render();
      return;
    }
    stopTyping();
    cloud.stop();
    state = defaultState();
    pendingSignup = null;
    resetUi();
    ui.authTab = 'login';
    ui.codeStep = 'send';
    ui.codeEmail = '';
    bootPhase = adminReady ? 'auth' : 'boot';
    render();
    window.scrollTo(0, 0);
  }

  // The directory of students has arrived: make sure this account has a profile.
  async function ensureMyProfile() {
    const user = authUser;
    if (!user) return;
    const external = cloud.isExternal(user);
    const handle = cloud.myName() || String(user.email || '').split('@')[0];
    const isAdmin = user.email === ADMIN_EMAIL;
    let signup = null;                    // the details typed on the sign-up form, if this is a new account
    // The row of this account: by its id, or by the username it owns.
    let me = getUser(user.id) || (cloud.myName() ? state.users.find((u) => String(u.username || '').toLowerCase() === handle.toLowerCase()) : null) || null;
    if (!me && external) {
      // Google and email-code accounts choose their username after the first login.
      if (!pendingSignup) {
        if (!cloud.directoryReady()) throw cloud.lastError() || new Error('The list of students could not be loaded.');
        askProfileDetails(user);
        return;
      }
      signup = pendingSignup;
    }
    if (!me) {
      signup = signup || (pendingSignup && !isAdmin ? pendingSignup : null);
      let avatar = null;
      if (signup && signup.avatar) {
        try { avatar = await storePendingImage(signup.avatar); }
        catch (err) { toast('Your profile picture could not be uploaded.', 'error'); }
      }
      const adminId = getAdmin() ? getAdmin().id : await cloud.findAdminId();
      me = {
        id: user.id,
        fullName: signup ? signup.fullName : isAdmin ? ADMIN_USERNAME : String((user.user_metadata || {}).full_name || handle),
        className: signup ? signup.className : isAdmin ? 'Administrator' : String((user.user_metadata || {}).class_name || ''),
        username: isAdmin ? ADMIN_USERNAME : handle,
        avatar,
        isAdmin,
        verified: isAdmin,
        following: isAdmin || !adminId ? [] : [adminId],     // every student follows ADELTE
        verification: { status: isAdmin ? 'approved' : 'none' },
        createdAt: Date.now(),
        presence: { state: 'online', at: Date.now() }
      };
      await cloud.put('users', me);          // the table may give the profile its own id
    }
    const fresh = getUser(me.id) || me;
    // Permanent rule: every student follows the admin (the directory may have
    // gained ADELTE after this account was created).
    const admin = getAdmin();
    if (admin && !fresh.isAdmin && fresh.following.indexOf(admin.id) === -1) {
      fresh.following.push(admin.id);
      cloud.patch('users', fresh.id, { following: fresh.following.slice() });   // stored, so it survives a reload
    }
    state.currentUserId = fresh.id;
    pendingSignup = null;
    bootError = null;
    bootPhase = 'app';
    resetUi();
    render();
    window.scrollTo(0, 0);
    cloud.startOrders(!!fresh.isAdmin);
    cloud.setPresence(true, true);
    if (fresh.isAdmin) toast('Welcome back, ' + ADMIN_USERNAME + '!', 'success');
    else toast(signup ? 'Welcome, ' + firstName(fresh.fullName) + '! You now follow ' + ADMIN_USERNAME + '.' : 'Welcome back, ' + firstName(fresh.fullName) + '!', 'success');
  }

  async function handleLogin(form) {
    const username = val(form, 'username').trim();
    const password = val(form, 'password');
    const err = $('#login-error');
    const btn = $('button[type="submit"]', form);
    if (!username || !password) {
      err.innerHTML = icon('alert') + '<span>Enter your username and password.</span>';
      err.hidden = false;
      return;
    }
    if (btn) btn.disabled = true;
    try {
      await cloud.signIn(username, password);
      // onAuthChanged() loads the profile and shows the app.
    } catch (e) {
      // The first ADELTE login: the permanent admin account is created with its
      // own password, then the typed password is tried once more.
      if (username.toLowerCase() === ADMIN_USERNAME.toLowerCase() && /^auth\/(invalid-credential|user-not-found)/.test(String(e && e.code))) {
        let why = null;
        try {
          why = await cloud.ensureAdmin();          // an Error when the account could not be created
          await cloud.signIn(username, password);
          return;
        } catch (again) {
          // Say why the account could not be created instead of a bare "Invalid username or password".
          e = why || again;
        }
      }
      err.innerHTML = icon('alert') + '<span>' + esc(cloud.describe(e)) + '</span>';
      err.hidden = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleSignup(form) {
    const fullName = val(form, 'fullName').trim();
    const className = val(form, 'studentClass').trim();
    const username = val(form, 'username').trim();
    const password = val(form, 'password');
    const errors = {};
    if (fullName.length < 2) errors.fullName = 'Please enter your full name.';
    if (!className) errors.studentClass = 'Please enter your class.';
    if (!/^[a-zA-Z0-9._-]{3,20}$/.test(username)) errors.username = 'Use 3–20 letters, numbers, dots, _ or -.';
    else if (username.toLowerCase() === ADMIN_USERNAME.toLowerCase()) errors.username = 'That username belongs to the school admin. Use Log in instead.';
    else if (state.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) errors.username = 'That username is already taken.';
    if (password.length < 6) errors.password = 'Use at least 6 characters.';
    if (Object.keys(errors).length) { showFormErrors(form, errors); return; }

    const btn = $('button[type="submit"]', form);
    if (btn) btn.disabled = true;
    // The profile is written as soon as the account exists and the directory has loaded.
    pendingSignup = { fullName, className, username, avatar: pendingSignupAvatar };
    try {
      await cloud.signUp(username, password, { fullName, className });
      pendingSignupAvatar = null;
      // onAuthChanged() → ensureMyProfile() finishes the profile.
    } catch (e) {
      pendingSignup = null;
      const taken = /email-already-in-use/.test(String(e && e.code));
      if (taken) showFormErrors(form, { username: 'That username is already taken.' });
      else showFormErrors(form, { password: cloud.describe(e) });
      if (btn) btn.disabled = false;
    }
  }

  // Google: the browser leaves for Google and comes back to this tab by itself.
  async function startGoogle() {
    try {
      const on = await cloud.providerEnabled('google');
      if (on === false) { toast('Google sign-in is not switched on in the Supabase project yet.', 'error'); return; }
      await cloud.signInWithGoogle();
    } catch (e) { toast(cloud.describe(e), 'error'); }
  }

  async function handleCodeForm(form) {
    const err = $('#code-error');
    const btn = $('button[type="submit"]', form);
    const fail = (message) => {
      err.innerHTML = icon('alert') + '<span>' + esc(message) + '</span>';
      err.hidden = false;
      if (btn) btn.disabled = false;
    };
    if (btn) btn.disabled = true;
    if (ui.codeStep === 'verify') {
      try { await cloud.verifyEmailCode(ui.codeEmail, val(form, 'code')); }      // onAuthChanged() takes it from here
      catch (e) { fail(cloud.describe(e)); }
      return;
    }
    const email = val(form, 'email').trim();
    if (!email) { fail('Enter your email address.'); return; }
    try {
      await cloud.sendEmailCode(email);
      ui.codeEmail = email.toLowerCase();
      ui.codeStep = 'verify';
      render();
      toast('Email sent. Check your inbox.', 'success');
    } catch (e) { fail(cloud.describe(e)); }
  }

  async function handleSetup(form) {
    const fullName = val(form, 'fullName').trim();
    const className = val(form, 'studentClass').trim();
    const username = val(form, 'username').trim();
    const errors = {};
    if (fullName.length < 2) errors.fullName = 'Please enter your full name.';
    if (!className) errors.studentClass = 'Please enter your class.';
    if (!/^[a-zA-Z0-9._-]{3,20}$/.test(username)) errors.username = 'Use 3–20 letters, numbers, dots, _ or -.';
    else if (username.toLowerCase() === ADMIN_USERNAME.toLowerCase()) errors.username = 'That username belongs to the school admin.';
    else if (state.users.some((u) => String(u.username || '').toLowerCase() === username.toLowerCase())) errors.username = 'That username is already taken.';
    if (Object.keys(errors).length) { showFormErrors(form, errors); return; }
    const btn = $('button[type="submit"]', form);
    if (btn) btn.disabled = true;
    try {
      await cloud.saveIdentity(username, fullName, className);     // remembered with the login
      pendingSignup = { fullName, className, username, avatar: null };
      ui.setup = null;
      bootPhase = 'loading';
      render();
      await ensureMyProfile();
    } catch (e) {
      if (btn) btn.disabled = false;
      showFormErrors(form, { username: cloud.describe(e) });
    }
  }

  async function logout() {
    stopTyping();
    try { await cloud.signOut(); }
    catch (err) { /* the session ends anyway */ }
    // onAuthChanged(null) clears this tab and shows the login screen. No cloud data is touched.
    toast('You have been logged out.');
  }

  /* -------------------------------------------------------------------
   * Modals
   * ------------------------------------------------------------------- */
  function openModal(opts) {
    const root = $('#modal-root');
    if (!modal.open) modal.lastFocus = document.activeElement;
    modal.open = true;
    modal.refresh = opts.refresh || null;
    modal.onClose = null;            // a previous dialog's "closed without an answer" hook belongs to it

    // A body may begin with an open <form> tag: the footer buttons then belong to
    // that form, so it is closed here, after the footer.
    let body = opts.body || '';
    let footer = opts.footer || '';
    const openTag = body.match(/^\s*<form\b[^>]*>/i);
    if (openTag) {
      body = body.slice(openTag[0].length);
    } else {
      footer = footer.replace(/<\/form>\s*$/i, '');
    }
    root.innerHTML =
      '<div class="modal-backdrop"><div class="modal modal--' + (opts.size || 'md') + '" role="dialog" aria-modal="true" aria-labelledby="modal-title">' +
        '<div class="modal__head"><h2 id="modal-title">' + opts.title + '</h2>' +
        '<button type="button" class="icon-btn" data-action="close-modal" aria-label="Close">' + icon('x') + '</button></div>' +
        (openTag ? openTag[0] : '') +
        '<div class="modal__body">' + body + '</div>' +
        (footer ? '<div class="modal__footer">' + footer + '</div>' : '') +
        (openTag ? '</form>' : '') +
      '</div></div>';
    document.body.classList.add('no-scroll');
    if (opts.onMount) opts.onMount(root);
    let focusEl = null;
    if (!isTouch()) focusEl = root.querySelector('[data-autofocus]');
    if (!focusEl) focusEl = root.querySelector('.modal__head .icon-btn');
    if (focusEl) { try { focusEl.focus({ preventScroll: true }); } catch (err) { focusEl.focus(); } }
  }

  function closeModal() {
    if (!modal.open) return;
    const onClose = modal.onClose;
    modal.onClose = null;
    modal.open = false;
    modal.refresh = null;
    if (onClose) { try { onClose(); } catch (err) { /* a dialog's own cleanup */ } }
    $('#modal-root').innerHTML = '';
    if (!storyView) document.body.classList.remove('no-scroll');
    const last = modal.lastFocus;
    modal.lastFocus = null;
    if (last && document.contains(last)) { try { last.focus({ preventScroll: true }); } catch (err) { /* ignore */ } }
  }

  function openConfirm(opts) {
    openModal({
      title: opts.title,
      size: 'sm',
      body: '<p class="confirm-text">' + opts.message + '</p>',
      footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
        '<button type="button" class="btn ' + (opts.danger ? 'btn-danger' : 'btn-primary') + '" id="confirm-ok">' + opts.confirmText + '</button>',
      onMount(root) {
        $('#confirm-ok', root).addEventListener('click', () => { closeModal(); opts.onConfirm(); });
      }
    });
  }

  /* -------------------------------------------------------------------
   * Image uploads: resized in the browser, then stored in the cloud
   * ------------------------------------------------------------------- */
  function readImageFile(file, opts) {
    return new Promise((resolve, reject) => {
      if (!file) { reject(new Error('Please choose an image.')); return; }
      if (file.type && file.type.indexOf('image/') !== 0) { reject(new Error('Please choose an image file.')); return; }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('That file could not be read.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Unsupported image format. Try JPG, PNG or WebP.'));
        img.onload = () => {
          try {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            if (opts.square) {
              const side = Math.min(img.width, img.height);
              const out = Math.min(opts.maxSize, side);
              canvas.width = out; canvas.height = out;
              ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, out, out);
            } else {
              let w = img.width, h = img.height;
              if (w > opts.maxSize || h > opts.maxSize) {
                const ratio = Math.min(opts.maxSize / w, opts.maxSize / h);
                w = Math.round(w * ratio); h = Math.round(h * ratio);
              }
              canvas.width = w; canvas.height = h;
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, w, h);
              ctx.drawImage(img, 0, 0, w, h);
            }
            canvas.toBlob((blob) => {
              if (blob) resolve(blob); else reject(new Error('That image could not be processed.'));
            }, 'image/jpeg', opts.quality);
          } catch (err) { reject(new Error('That image could not be processed.')); }
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // A picked image: { blob, preview, name }.
  const pickedImage = (blob, file) => ({ blob, preview: URL.createObjectURL(blob), name: file.name });

  async function handleUpload(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const kind = input.dataset.upload;
    if (kind === 'story-media') { await handleStoryUpload(input); return; }
    if (kind === 'short-video') { await handleShortUpload(input); return; }
    if (kind === 'game-cover') { await handleGameCoverUpload(input); return; }
    try {
      if (file.size > MAX_IMAGE_FILE) throw new Error('That image is too large. Choose one under 15 MB.');
      let blob;
      if (kind === 'product-photo') blob = await readImageFile(file, { maxSize: 720, quality: 0.74 });
      else if (kind === 'story-photo') blob = await readImageFile(file, { maxSize: 960, quality: 0.72 });
      else blob = await readImageFile(file, { maxSize: 256, quality: 0.82, square: true });
      const picked = pickedImage(blob, file);

      if (kind === 'product-photo') {
        pendingProductPhoto = picked;
        const img = $('#product-photo-preview');
        if (img) { img.src = picked.preview; img.hidden = false; }
        const ph = $('#product-photo-placeholder'); if (ph) ph.hidden = true;
        const err = $('#product-photo-error'); if (err) err.textContent = '';
      } else if (kind === 'signup-avatar') {
        pendingSignupAvatar = picked;
        const img = $('#signup-avatar-preview'); if (img) img.src = picked.preview;
      } else if (kind === 'profile-avatar') {
        pendingProfileAvatar = picked;
        const img = $('#profile-avatar-preview'); if (img) img.src = picked.preview;
        const rm = $('#remove-profile-avatar'); if (rm) rm.hidden = false;
      }
    } catch (err) {
      toast(err && err.message ? err.message : 'That image could not be used.', 'error');
    }
    input.value = '';
  }

  /* -------------------------------------------------------------------
   * Products: create / edit / discount / delete
   * ------------------------------------------------------------------- */
  function pricePreviewHTML(price, discount) {
    if (!price || price <= 0) return '<span class="muted">Enter a price to preview the final amount.</span>';
    const final = Math.round(price * (100 - discount) / 100);
    return '<span class="muted">Final price</span><span class="price-now">' + fmtFRW(final) + '</span>' +
      (discount > 0 ? '<span class="price-was">' + fmtFRW(price) + '</span><span class="price-preview__off">-' + discount + '%</span>' : '');
  }

  function openProductModal(productId) {
    const me = currentUser();
    if (!me) return;
    const p = productId ? state.products.find((x) => x.id === productId) : null;
    if (productId && (!p || p.sellerId !== me.id)) return;
    pendingProductPhoto = p ? p.photo : null;
    const hasPhoto = !!pendingProductPhoto;
    openModal({
      title: p ? 'Edit listing' : 'Sell an item',
      body:
        '<form id="product-form" data-id="' + (p ? p.id : '') + '" novalidate>' +
          '<label class="upload" for="product-photo-input">' +
            '<input class="sr-only" type="file" id="product-photo-input" data-upload="product-photo" accept="image/*">' +
            '<img id="product-photo-preview" class="upload__preview" src="' + (hasPhoto ? imgSrc(pendingProductPhoto) : '') + '" alt=""' + (hasPhoto ? '' : ' hidden') + '>' +
            '<span class="upload__placeholder" id="product-photo-placeholder"' + (hasPhoto ? ' hidden' : '') + '>' + icon('image') +
              '<b>Upload a product photo</b><span>Tap to choose from your phone or computer</span></span>' +
          '</label>' +
          '<p class="field__error" id="product-photo-error" style="margin-bottom:12px"></p>' +
          '<label class="field"><span class="field__label">Item title</span>' +
            '<input class="input" name="title" maxlength="80" placeholder="e.g. Scientific Calculator" value="' + (p ? esc(p.title) : '') + '" data-autofocus>' +
            '<span class="field__error" data-error-for="title"></span></label>' +
          '<div class="field-row">' +
            '<label class="field"><span class="field__label">Price (FRW)</span>' +
              '<input class="input" type="number" name="price" min="1" step="1" inputmode="numeric" placeholder="e.g. 12000" value="' + (p ? p.price : '') + '">' +
              '<span class="field__error" data-error-for="price"></span></label>' +
            '<label class="field"><span class="field__label">Discount % <span class="muted">(optional)</span></span>' +
              '<input class="input" type="number" name="discount" min="0" max="100" step="1" inputmode="numeric" placeholder="0" value="' + (p && p.discount ? p.discount : '') + '">' +
              '<span class="field__error" data-error-for="discount"></span></label>' +
          '</div>' +
          '<div class="price-preview" id="price-preview">' + pricePreviewHTML(p ? p.price : 0, p ? p.discount : 0) + '</div>' +
          '<p class="muted small">Only your full name and class appear on the listing — never your phone number or email.</p>',
      footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">' + (p ? 'Save changes' : 'Post item') + '</button>'
    });
  }

  async function handleProductSubmit(form) {
    const me = currentUser();
    if (!me) return;
    const id = form.dataset.id || '';
    const title = val(form, 'title').trim();
    const price = Math.round(Number(val(form, 'price')));
    const discountRaw = val(form, 'discount').trim();
    const discount = discountRaw === '' ? 0 : Math.round(Number(discountRaw));
    const errors = {};
    if (title.length < 2) errors.title = 'Enter an item title (at least 2 characters).';
    if (!Number.isFinite(price) || price < 1) errors.price = 'Enter a price in FRW.';
    else if (price > 1000000000) errors.price = 'That price is too large.';
    if (!Number.isFinite(discount) || discount < 0 || discount > 100) errors.discount = 'Use a number from 0 to 100.';
    const missingPhoto = !pendingProductPhoto;
    if (missingPhoto) {
      const photoErr = $('#product-photo-error');
      if (photoErr) photoErr.textContent = 'Please upload a product photo.';
    }
    if (Object.keys(errors).length || missingPhoto) { showFormErrors(form, errors); return; }

    const btn = $('button[type="submit"]', form);
    if (btn) btn.disabled = true;
    let photo;
    try { photo = await storePendingImage(pendingProductPhoto); }
    catch (err) {
      toast('The photo could not be uploaded. ' + cloud.describe(err), 'error');
      if (btn) btn.disabled = false;
      return;
    }
    if (id) {
      const p = state.products.find((x) => x.id === id);
      if (!p || p.sellerId !== me.id) return;
      p.title = title; p.price = price; p.discount = discount;
      p.photo = photo.url; p.photoPath = photo.path || p.photoPath || null;
      ui.flashSellerId = me.id;
    } else {
      const item = {
        id: uid('p'), sellerId: me.id, sellerName: me.username, title, price, discount,
        photo: photo.url, photoPath: photo.path || null, createdAt: Date.now()
      };
      state.products.push(item);
      cloud.put('products', item).catch((err) => toast('The listing could not be saved. ' + cloud.describe(err), 'error'));
      // Everybody who follows you hears about it — on their phone, at once.
      followersOf(me.id).forEach((u) => cloud.notify(u.id, 'listing', firstName(me.fullName) + ' posted “' + title + '”.'));
      ui.flashSellerId = me.id;
    }
    pendingProductPhoto = null;
    save();
    closeModal();
    render();
    toast(id ? 'Listing updated.' : 'Your item is now for sale!', 'success');
  }

  function openDiscountModal(productId) {
    const me = currentUser();
    const p = state.products.find((x) => x.id === productId);
    if (!me || !p || p.sellerId !== me.id) return;
    openModal({
      title: 'Update discount',
      size: 'sm',
      body:
        '<form id="discount-form" data-id="' + p.id + '" novalidate>' +
          '<p class="muted" style="margin-bottom:10px">' + esc(p.title) + '</p>' +
          '<div class="price-preview" id="discount-preview">' + pricePreviewHTML(p.price, p.discount) + '</div>' +
          '<label class="field"><span class="field__label">Discount percentage</span>' +
            '<span class="discount-input"><input class="input" type="number" name="discount" id="discount-number" min="0" max="100" step="1" inputmode="numeric" value="' + p.discount + '" data-autofocus>' +
            '<span class="discount-input__pct">%</span></span></label>' +
          '<input type="range" id="discount-range" class="slider" min="0" max="100" step="1" value="' + p.discount + '" aria-label="Discount percentage">' +
          '<div class="slider-labels"><span>0%</span><span>50%</span><span>100%</span></div>',
      footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">Save discount</button>'
    });
  }

  function updateDiscountPreview() {
    const form = $('#discount-form');
    const p = form ? state.products.find((x) => x.id === form.dataset.id) : null;
    const num = $('#discount-number');
    const prev = $('#discount-preview');
    if (!p || !num || !prev) return;
    const raw = num.value.trim();
    const value = raw === '' ? 0 : clamp(Math.round(Number(raw) || 0), 0, 100);
    prev.innerHTML = pricePreviewHTML(p.price, value);
  }

  function handleDiscountSubmit(form) {
    const me = currentUser();
    const p = state.products.find((x) => x.id === form.dataset.id);
    if (!me || !p || p.sellerId !== me.id) return;
    const raw = val(form, 'discount').trim();
    const value = raw === '' ? 0 : Math.round(Number(raw));
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      showFormErrors(form, { discount: 'Use a number from 0 to 100.' });
      return;
    }
    p.discount = value;
    ui.flashSellerId = me.id;
    save();
    closeModal();
    render();
    toast(value > 0 ? 'Discount updated to ' + value + '%.' : 'Discount removed.', 'success');
  }

  function openProductMenu(productId) {
    const me = currentUser();
    const p = state.products.find((x) => x.id === productId);
    if (!me || !p || p.sellerId !== me.id) return;
    openModal({
      title: 'Your listing',
      size: 'sm',
      body: '<div class="sheet-list">' +
        '<button type="button" class="sheet-item" data-action="edit-discount" data-id="' + p.id + '">' + icon('tag') + '<span>Update discount</span></button>' +
        '<button type="button" class="sheet-item" data-action="edit-product" data-id="' + p.id + '">' + icon('edit') + '<span>Edit listing</span></button>' +
        '<button type="button" class="sheet-item sheet-item--danger" data-action="delete-product" data-id="' + p.id + '">' + icon('trash') + '<span>Delete listing</span></button>' +
        '</div>'
    });
  }

  function confirmDeleteProduct(productId) {
    const me = currentUser();
    const p = state.products.find((x) => x.id === productId);
    if (!me || !p || p.sellerId !== me.id) return;
    openConfirm({
      title: 'Delete listing?',
      message: '“<b>' + esc(p.title) + '</b>” will be removed from the marketplace.',
      confirmText: 'Delete',
      danger: true,
      onConfirm() {
        cloud.remove('products', productId).catch(() => {});
        state.products = state.products.filter((x) => x.id !== productId);
        render();
        toast('Listing deleted.');
      }
    });
  }

  /* -------------------------------------------------------------------
   * Follow / unfollow & ratings
   * ------------------------------------------------------------------- */
  function toggleFollow(targetId) {
    const me = currentUser();
    const target = getUser(targetId);
    if (!me || !target || target.id === me.id) return;
    if (target.isAdmin && !me.isAdmin) {
      // Permanent rule: the admin cannot be unfollowed.
      if (me.following.indexOf(target.id) === -1) { me.following.push(target.id); save(); }
      toast('You always follow ' + target.username + '.');
      render();
      if (modal.refresh) modal.refresh();
      return;
    }
    const i = me.following.indexOf(target.id);
    if (i !== -1) {
      me.following.splice(i, 1);
      toast('Unfollowed ' + target.fullName + '.');
    } else {
      me.following.push(target.id);
      cloud.notify(target.id, 'follow', firstName(me.fullName) + ' started following you.');
      toast('You’re now following ' + target.fullName + '.', 'success');
    }
    save();
    render();
    if (modal.refresh) modal.refresh();
  }

  function setRating(sellerId, stars) {
    const me = currentUser();
    if (!me || me.id === sellerId) return;
    const existing = myRating(sellerId);
    if (existing) {
      existing.stars = stars;
      save();
    } else {
      const item = { id: uid('r'), raterId: me.id, sellerId, stars, createdAt: Date.now() };
      state.ratings.push(item);
      cloud.put('ratings', item).catch(() => {});
      cloud.notify(sellerId, 'rating', firstName(me.fullName) + ' rated you ' + stars + ' star' + (stars === 1 ? '' : 's') + '.');
    }
    ui.flashSellerId = sellerId;
    ratingCache.clear();
    render();
    toast('You rated ' + firstName(getUser(sellerId).fullName) + ' ' + stars + ' star' + (stars === 1 ? '' : 's') + '.', 'success');
  }

  function removeRating(sellerId) {
    const me = currentUser();
    if (!me) return;
    const mine = state.ratings.find((r) => r.raterId === me.id && r.sellerId === sellerId);
    if (mine) cloud.remove('ratings', mine.id).catch(() => {});
    state.ratings = state.ratings.filter((r) => !(r.raterId === me.id && r.sellerId === sellerId));
    ui.flashSellerId = sellerId;
    ratingCache.clear();
    render();
    toast('Your rating was removed.');
  }

  function openRateModal(sellerId) {
    const me = currentUser();
    const seller = getUser(sellerId);
    if (!me || !seller || seller.id === me.id) return;
    const mine = myRating(sellerId);
    const rating = sellerRating(sellerId);
    let selected = mine ? mine.stars : 0;
    const starButtons = [1, 2, 3, 4, 5].map((n) =>
      '<button type="button" class="rate__star" data-star="' + n + '" role="radio" aria-checked="false" aria-label="' + n + ' star' + (n > 1 ? 's' : '') + '">' +
      '<svg viewBox="0 0 24 24"><path d="' + STAR_D + '"/></svg></button>').join('');
    openModal({
      title: 'Rate seller',
      size: 'sm',
      body:
        '<div class="rate">' +
          '<div class="rate__seller">' + avatarHTML(seller, 52) + '<div><div class="rate__name"><span>' + esc(seller.fullName) + '</span>' + (seller.verified ? badge(16) : '') + '</div>' +
            '<div class="muted small">' + esc(seller.className) + '</div></div></div>' +
          '<div class="rate__current">' + starsHTML(rating.avg, 17) + '<b>' + (rating.count ? rating.avg.toFixed(1) : '—') + '</b>' +
            '<span>(' + rating.count + ' review' + (rating.count === 1 ? '' : 's') + ')</span></div>' +
          '<div class="rate__stars" id="rate-stars" role="radiogroup" aria-label="Your rating">' + starButtons + '</div>' +
          '<div class="rate__hint" id="rate-hint">Tap a star to rate</div>' +
        '</div>',
      footer: (mine ? '<button type="button" class="btn btn-ghost" id="rate-remove">Remove my rating</button>' : '<span class="spacer"></span>') +
        '<button type="button" class="btn btn-primary" id="rate-save"' + (mine ? '' : ' disabled') + '>Save rating</button>',
      onMount(root) {
        const stars = $$('.rate__star', root);
        const hint = $('#rate-hint', root);
        const saveBtn = $('#rate-save', root);
        const paint = (n) => {
          stars.forEach((b) => {
            const on = Number(b.dataset.star) <= n;
            b.classList.toggle('is-on', on);
            b.setAttribute('aria-checked', String(Number(b.dataset.star) === n));
          });
          hint.textContent = n ? RATE_LABELS[n] + ' · ' + n + ' star' + (n === 1 ? '' : 's') : 'Tap a star to rate';
        };
        paint(selected);
        stars.forEach((b) => {
          b.addEventListener('mouseenter', () => paint(Number(b.dataset.star)));
          b.addEventListener('mouseleave', () => paint(selected));
          b.addEventListener('click', () => { selected = Number(b.dataset.star); paint(selected); saveBtn.disabled = false; });
        });
        saveBtn.addEventListener('click', () => { if (selected) { closeModal(); setRating(sellerId, selected); } });
        const rm = $('#rate-remove', root);
        if (rm) rm.addEventListener('click', () => { closeModal(); removeRating(sellerId); });
      }
    });
  }

  /* -------------------------------------------------------------------
   * Followers / following lists
   * ------------------------------------------------------------------- */
  function openFollowList(kind, userId) {
    const user = getUser(userId);
    if (!user) return;
    const title = kind === 'followers' ? 'Followers' : 'Following';
    const list = () => (kind === 'followers' ? followersOf(user.id) : followingOf(user));
    const body = () => {
      const items = list();
      if (!items.length) return '<p class="muted center" style="padding:18px 0">' + (kind === 'followers' ? 'No followers yet.' : 'Not following anyone yet.') + '</p>';
      return '<ul class="user-list">' + items.map(userRowHTML).join('') + '</ul>';
    };
    openModal({
      title: title + ' · ' + list().length,
      body: '<div id="follow-list-wrap">' + body() + '</div>',
      refresh() {
        const wrap = $('#follow-list-wrap');
        if (wrap) wrap.innerHTML = body();
        const heading = $('#modal-title');
        if (heading) heading.textContent = title + ' · ' + list().length;
      }
    });
  }

  /* -------------------------------------------------------------------
   * Stories: upload (photo or video) & full-screen viewer
   * ------------------------------------------------------------------- */
  let pendingStoryMedia = null;     // { kind: 'image', blob, preview, name } | { kind: 'video', file }

  // Remove the uploaded photo/video once no story or short refers to it any more.
  function releaseMedia(item) {
    const path = item && item.mediaPath;
    if (!path) return;
    const used = state.stories.some((x) => x.mediaPath === path) || state.shorts.some((x) => x.mediaPath === path);
    if (!used) cloud.deleteFile(path);
  }

  function openStoryUpload() {
    const me = currentUser();
    if (!me) return;
    if (storiesOf(me.id).length >= MAX_STORIES_PER_USER) {
      toast('You can keep up to ' + MAX_STORIES_PER_USER + ' stories. Delete one to add another.', 'error');
      return;
    }
    pendingStoryMedia = null;
    openModal({
      title: 'Add to your story',
      body:
        '<form id="story-form" novalidate>' +
          '<label class="upload upload--story" for="story-photo-input">' +
            '<input class="sr-only" type="file" id="story-photo-input" data-upload="story-media" accept="image/*,video/*">' +
            '<img id="story-photo-preview" class="upload__preview" alt="" hidden>' +
            '<video id="story-video-preview" class="upload__preview" playsinline muted loop hidden disableremoteplayback></video>' +
            '<span class="upload__placeholder" id="story-photo-placeholder">' + icon('video') + '<b>Choose a photo or video</b>' +
              '<span>It is shown full screen with your name and class</span></span>' +
          '</label>' +
          '<p class="field__error" id="story-photo-error" style="margin:6px 0"></p>' +
          '<p class="muted small">Photos are resized automatically. Photos and videos (up to ' + fmtBytes(MAX_VIDEO_FILE) +
            ') are stored in the cloud, so every student sees them right away.</p>',
      footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
        '<button type="submit" class="btn btn-primary" id="story-submit" disabled>Share story</button>'
    });
  }

  async function handleStoryUpload(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const err = $('#story-photo-error');
    const btn = $('#story-submit');
    const img = $('#story-photo-preview');
    const video = $('#story-video-preview');
    const ph = $('#story-photo-placeholder');
    try {
      if (file.type && file.type.indexOf('video/') === 0) {
        if (file.size > MAX_VIDEO_FILE) throw new Error('That video is too large. Choose one under ' + fmtBytes(MAX_VIDEO_FILE) + '.');
        if (file.size === 0) throw new Error('That video file is empty.');
        // A video goes through the editor first (trim, turn, speed, sound,
        // colour, auto edit) and can be finished as a Story or a Short.
        input.value = '';
        openVideoEditor(file, 'story');
        return;
      } else {
        const blob = await readImageFile(file, { maxSize: 960, quality: 0.72 });
        pendingStoryMedia = Object.assign({ kind: 'image', blob }, pickedImage(blob, file));
        if (video) { video.pause(); video.hidden = true; }
        if (img) { img.src = pendingStoryMedia.preview; img.hidden = false; }
        if (ph) ph.hidden = true;
      }
      if (err) err.textContent = '';
      if (btn) btn.disabled = false;
    } catch (e) {
      const msg = e && e.message ? e.message : 'That file could not be used.';
      pendingStoryMedia = null;
      if (err) err.textContent = msg;
      if (btn) btn.disabled = true;
      toast(msg, 'error');
    }
    input.value = '';
  }

  async function handleStorySubmit() {
    const me = currentUser();
    if (!me) return;
    const media = pendingStoryMedia;
    if (!media) {
      const err = $('#story-photo-error');
      if (err) err.textContent = 'Please choose a photo or video for your story.';
      return;
    }
    pendingStoryMedia = null;
    const btn = $('#story-submit');
    if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
    const id = uid('s');
    try {
      const video = media.kind === 'video';
      const res = video
        ? await cloud.upload('media/' + me.id + '/' + id + '_' + storageSafe(media.file.name), media.file, { name: media.file.name, type: media.file.type, inline: true, key: 'story:' + id })
        : await cloud.upload('media/' + me.id + '/' + id + '.jpg', media.blob, { name: media.name, type: 'image/jpeg', inline: true, key: 'story:' + id });
      const item = { id, userId: me.id, media: res.url, mediaPath: res.path, kind: media.kind, createdAt: Date.now(), viewedBy: [] };
      state.stories.push(item);
      cloud.put('stories', item).catch((err) => toast('The story could not be saved. ' + cloud.describe(err), 'error'));
      followersOf(me.id).forEach((u) => cloud.notify(u.id, 'story', firstName(me.fullName) + ' shared a new story.'));
      closeModal();
      render();
      toast(video ? 'Your video story is live!' : 'Your story is live!', 'success');
    } catch (err) {
      toast('The file could not be uploaded. ' + cloud.describe(err), 'error');
      if (btn) { btn.disabled = false; btn.textContent = 'Share story'; }
    }
  }

  let storyView = null;      // { userId, index, order: [userId, …] }
  let storyPlay = null;      // playback state of the story on screen
  let storyRaf = 0;

  function openStoryViewer(userId) {
    const me = currentUser();
    const groups = barGroups();
    const group = groups.find((g) => g.user.id === userId);
    if (!me || !group) return;
    let index = group.stories.findIndex((s) => s.viewedBy.indexOf(me.id) === -1);
    if (index < 0) index = 0;
    // Keep the bar order from when the viewer opened: stories get marked as seen
    // while viewing, which would otherwise reshuffle the order mid-way.
    storyView = { userId, index, order: groups.map((g) => g.user.id) };
    renderStoryViewer();
  }

  function stopStoryPlayback() {
    if (storyRaf) { cancelAnimationFrame(storyRaf); storyRaf = 0; }
    const st = storyPlay;
    storyPlay = null;
    if (st && st.video) {
      try { st.el.pause(); st.el.removeAttribute('src'); st.el.load(); } catch (err) { /* ignore */ }
    }
  }

  function storyViewerHTML(group, story) {
    const me = currentUser();
    const u = group.user;
    const canDelete = me.id === u.id || me.isAdmin;
    const bars = group.stories.map((s, i) =>
      '<span class="bar' + (i < storyView.index ? ' done' : i === storyView.index ? ' active' : '') + '"><i></i></span>').join('');
    const media = story.kind === 'video'
      ? '<video class="story-video" data-story-media playsinline preload="auto" disableremoteplayback></video>'
      : '<img class="story-img" data-story-media alt="Story by ' + esc(u.fullName) + '">';
    return '' +
      '<div class="story-viewer" role="dialog" aria-modal="true" aria-label="Story by ' + esc(u.fullName) + '">' +
        '<div class="story-stage">' +
          media +
          '<div class="story-shade"></div>' +
          '<div class="story-top">' +
            '<div class="story-bars">' + bars + '</div>' +
            '<div class="story-user">' + avatarHTML(u, 40) +
              '<div class="story-user__meta">' +
                '<div class="story-user__name"><span class="truncate">' + esc(u.fullName) + '</span>' + (u.verified ? badge(16) : '') + '</div>' +
                '<div class="story-user__sub"><span class="story-user__class">' + esc(u.className) + '</span> · ' + timeAgo(story.createdAt) + '</div>' +
              '</div>' +
              (canDelete ? '<button type="button" class="story-btn" data-action="story-delete" data-id="' + story.id + '" aria-label="Delete story">' + icon('trash') + '</button>' : '') +
              '<button type="button" class="story-btn" data-action="story-close" aria-label="Close stories">' + icon('x') + '</button>' +
            '</div>' +
          '</div>' +
          '<button type="button" class="story-zone story-zone--prev" data-action="story-prev" aria-label="Previous story"></button>' +
          '<button type="button" class="story-zone story-zone--next" data-action="story-next" aria-label="Next story"></button>' +
          '<button type="button" class="story-arrow story-arrow--prev" data-action="story-prev" aria-label="Previous story">' + icon('chevronLeft') + '</button>' +
          '<button type="button" class="story-arrow story-arrow--next" data-action="story-next" aria-label="Next story">' + icon('chevronRight') + '</button>' +
          '<div class="story-error" hidden>' + icon('alert') + '<span>This story could not be played in this browser.</span></div>' +
        '</div>' +
      '</div>';
  }

  // The progress bar is driven from JavaScript so photos (5 s) and videos (their
  // own length) share one code path, and holding the screen pauses either.
  function startStoryPlayback(root, story) {
    const el = $('[data-story-media]', root);
    const fill = $('.bar.active i', root);
    const stage = $('.story-stage', root);
    const video = story.kind === 'video';
    const st = { el, fill, video, elapsed: 0, last: 0, progress: 0, paused: false, started: false, failed: false };
    storyPlay = st;

    const begin = () => {
      if (storyPlay !== st || st.started || st.failed) return;
      st.started = true;
      st.last = performance.now();
      if (video) {
        const p = st.el.play();
        if (p && p.catch) p.catch(() => { st.el.muted = true; const p2 = st.el.play(); if (p2 && p2.catch) p2.catch(() => {}); });
      }
      storyRaf = requestAnimationFrame(tick);
    };
    const fail = () => {
      if (storyPlay !== st || st.failed) return;
      st.failed = true;
      const box = $('.story-error', root);
      if (box) box.hidden = false;
      setTimeout(() => { if (storyPlay === st) nextStory(); }, 1800);
    };
    if (video) {
      st.el.addEventListener('loadeddata', begin, { once: true });
      st.el.addEventListener('error', fail, { once: true });
    } else {
      st.el.addEventListener('load', begin, { once: true });
      st.el.addEventListener('error', fail, { once: true });
    }
    resolveMediaRef(story.media).then((src) => {
      if (storyPlay !== st) return;
      if (!src) { fail(); return; }
      st.el.src = src;
    });

    // Hold to pause, release to continue.
    stage.addEventListener('pointerdown', () => {
      if (!st.started) return;
      st.paused = true;
      if (video) st.el.pause();
    });
    const resume = () => {
      if (!st.paused) return;
      st.paused = false;
      st.last = performance.now();
      if (video && st.started) { const p = st.el.play(); if (p && p.catch) p.catch(() => {}); }
    };
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => stage.addEventListener(ev, resume));

    function tick(now) {
      if (storyPlay !== st) return;
      if (!st.paused) {
        if (video) {
          const d = st.el.duration;
          if (st.el.ended) st.progress = 1;
          else if (Number.isFinite(d) && d > 0) st.progress = Math.min(1, st.el.currentTime / d);
          else { st.elapsed += now - st.last; st.progress = Math.min(0.98, st.elapsed / STORY_MS); }   // a clip without a length
        } else {
          st.elapsed += now - st.last;
          st.progress = Math.min(1, st.elapsed / STORY_MS);
        }
        st.last = now;
        if (st.fill) st.fill.style.width = (st.progress * 100).toFixed(2) + '%';
        if (st.progress >= 1) { nextStory(); return; }
      } else {
        st.last = now;
      }
      storyRaf = requestAnimationFrame(tick);
    }
  }

  function renderStoryViewer() {
    stopStoryPlayback();
    const root = $('#story-root');
    if (!storyView) {
      root.innerHTML = '';
      if (!modal.open) document.body.classList.remove('no-scroll');
      return;
    }
    const me = currentUser();
    const group = me ? barGroups().find((g) => g.user.id === storyView.userId) : null;
    if (!me || !group) { storyView = null; renderStoryViewer(); return; }
    if (storyView.index >= group.stories.length) storyView.index = group.stories.length - 1;
    const story = group.stories[storyView.index];
    if (story.viewedBy.indexOf(me.id) === -1) cloud.atomic('stories', story.id, 'viewedBy', 'union', me.id);
    root.innerHTML = storyViewerHTML(group, story);
    document.body.classList.add('no-scroll');
    startStoryPlayback(root, story);
  }

  // The next/previous student in the order captured when the viewer opened.
  function neighbourGroup(step) {
    const groups = barGroups();
    for (let i = storyView.order.indexOf(storyView.userId) + step; i >= 0 && i < storyView.order.length; i += step) {
      const g = groups.find((x) => x.user.id === storyView.order[i]);
      if (g) return g;
    }
    return null;
  }

  function nextStory() {
    if (!storyView) return;
    const group = barGroups().find((g) => g.user.id === storyView.userId);
    if (!group) { closeStoryViewer(); return; }
    if (storyView.index < group.stories.length - 1) {
      storyView.index++;
    } else {
      const next = neighbourGroup(1);
      if (!next) { closeStoryViewer(); return; }
      storyView.userId = next.user.id;
      storyView.index = 0;
    }
    renderStoryViewer();
  }

  function prevStory() {
    if (!storyView) return;
    const group = barGroups().find((g) => g.user.id === storyView.userId);
    if (!group) { closeStoryViewer(); return; }
    if (storyView.index > 0) {
      storyView.index--;
    } else {
      const prev = neighbourGroup(-1);
      if (!prev) return;
      storyView.userId = prev.user.id;
      storyView.index = prev.stories.length - 1;
    }
    renderStoryViewer();
  }

  function closeStoryViewer() {
    if (!storyView) return;
    storyView = null;
    renderStoryViewer();
    render();
  }

  function deleteStory(storyId) {
    const me = currentUser();
    const story = state.stories.find((s) => s.id === storyId);
    if (!me || !story || (story.userId !== me.id && !me.isAdmin)) return;
    cloud.remove('stories', storyId).catch(() => {});
    cloud.deleteStored({ url: story.media, path: story.mediaPath });
    state.stories = state.stories.filter((s) => s.id !== storyId);
    if (storyView) {
      const sameUser = barGroups().find((g) => g.user.id === storyView.userId);
      if (sameUser) {
        storyView.index = Math.min(storyView.index, sameUser.stories.length - 1);
      } else {
        // That student's last story is gone: carry on with the next student.
        const order = storyView.order;
        const pos = order.indexOf(storyView.userId);
        const groups = barGroups();
        let next = null;
        for (let i = pos + 1; i < order.length && !next; i++) next = groups.find((g) => g.user.id === order[i]) || null;
        for (let i = pos - 1; i >= 0 && !next; i--) next = groups.find((g) => g.user.id === order[i]) || null;
        storyView = next ? { userId: next.user.id, index: 0, order } : null;
      }
    }
    renderStoryViewer();
    render();
    toast('Story deleted.');
  }

  /* -------------------------------------------------------------------
   * Profile editing
   * ------------------------------------------------------------------- */
  function openProfileModal() {
    const me = currentUser();
    if (!me) return;
    pendingProfileAvatar = me.avatar;
    const options = CLASS_SUGGESTIONS.map((c) => '<option value="' + c + '"></option>').join('');
    openModal({
      title: 'Edit profile',
      body:
        '<form id="profile-form" novalidate>' +
          '<div class="avatar-picker">' +
            '<label class="avatar-picker__label" for="profile-avatar-input" title="Change profile picture">' +
              '<img id="profile-avatar-preview" src="' + avatarSrc(me) + '" alt="">' +
              '<span class="avatar-picker__cam">' + icon('camera') + '</span></label>' +
            '<input class="sr-only" type="file" id="profile-avatar-input" data-upload="profile-avatar" accept="image/*">' +
            '<div class="avatar-picker__actions">' +
              '<label class="btn btn-outline btn-sm" for="profile-avatar-input">Upload new photo</label>' +
              '<button type="button" class="btn btn-ghost btn-sm" id="remove-profile-avatar" data-action="remove-profile-avatar"' + (me.avatar ? '' : ' hidden') + '>Remove</button>' +
            '</div>' +
          '</div>' +
          '<label class="field"><span class="field__label">Full name</span>' +
            '<input class="input" name="fullName" maxlength="60" value="' + esc(me.fullName) + '" data-autofocus>' +
            '<span class="field__error" data-error-for="fullName"></span></label>' +
          '<label class="field"><span class="field__label">Student class</span>' +
            '<input class="input" name="studentClass" list="class-list" maxlength="30" value="' + esc(me.className) + '">' +
            '<datalist id="class-list">' + options + '</datalist>' +
            '<span class="field__error" data-error-for="studentClass"></span></label>' +
          '<label class="field"><span class="field__label">Username</span>' +
            '<input class="input" value="' + esc(me.username) + '" disabled></label>' +
          (me.isAdmin
            ? '<p class="muted small">The admin username and password are permanent.</p>'
            : cloud.isExternal(authUser)
              ? '<p class="muted small">You sign in with ' + (authUser.app_metadata && authUser.app_metadata.provider === 'google' ? 'Google' : 'an email code') + ', so there is no password to change here.</p>'
              : '<details class="details"><summary>Change password</summary>' +
                '<label class="field"><span class="field__label">Current password</span><input class="input" type="password" name="currentPassword" autocomplete="current-password"><span class="field__error" data-error-for="currentPassword"></span></label>' +
                '<label class="field"><span class="field__label">New password</span><input class="input" type="password" name="newPassword" autocomplete="new-password"><span class="field__error" data-error-for="newPassword"></span></label>' +
              '</details>'),
      footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">Save profile</button>'
    });
  }

  async function handleProfileSubmit(form) {
    const me = currentUser();
    if (!me) return;
    const fullName = val(form, 'fullName').trim();
    const className = val(form, 'studentClass').trim();
    const errors = {};
    if (fullName.length < 2) errors.fullName = 'Please enter your full name.';
    if (!className) errors.studentClass = 'Please enter your class.';
    let newPassword = '';
    if (!me.isAdmin) {
      newPassword = val(form, 'newPassword');
      if (newPassword) {
        if (!val(form, 'currentPassword')) errors.currentPassword = 'Enter your current password.';
        else if (newPassword.length < 6) errors.newPassword = 'Use at least 6 characters.';
      }
    }
    if (Object.keys(errors).length) { showFormErrors(form, errors); return; }

    const btn = $('button[type="submit"]', form);
    if (btn) btn.disabled = true;
    let avatar;
    try { avatar = await storePendingImage(pendingProfileAvatar); }
    catch (err) {
      toast('The photo could not be uploaded. ' + cloud.describe(err), 'error');
      if (btn) btn.disabled = false;
      return;
    }
    if (newPassword) {
      try { await cloud.changePassword(val(form, 'currentPassword'), newPassword); }
      catch (err) {
        const wrong = /invalid-credential|wrong-password|invalid-login-credentials/.test(String(err && err.code));
        showFormErrors(form, { currentPassword: wrong ? 'Current password is incorrect.' : cloud.describe(err) });
        if (btn) btn.disabled = false;
        return;
      }
    }
    const fresh = currentUser();
    if (!fresh) return;
    fresh.fullName = fullName;
    fresh.className = className;
    fresh.avatar = avatar ? avatar.url : null;
    pendingProfileAvatar = null;
    save();
    closeModal();
    render();
    toast('Profile updated.', 'success');
  }

  /* -------------------------------------------------------------------
   * 1,000 FRW verification flow
   * ------------------------------------------------------------------- */
  function requestDetailsHTML(v) {
    if (!v || (!v.reference && !v.method)) return '';
    return '<div class="req"><span class="req__method">' + esc(v.method || 'Payment') + '</span>' +
      (v.reference ? '<span class="req__ref">' + esc(v.reference) + '</span>' : '') +
      (v.note ? '<span class="req__note">“' + esc(v.note) + '”</span>' : '') +
      (v.requestedAt ? '<span class="req__time">Submitted ' + timeAgo(v.requestedAt) + '</span>' : '') + '</div>';
  }

  function openVerifyModal() {
    const me = currentUser();
    if (!me || me.isAdmin) return;
    const st = verifyState(me);
    const v = me.verification;
    if (st === 'verified') {
      openModal({
        title: 'Verified',
        size: 'sm',
        body: '<div class="verify-status">' + badge(60) + '<h3>You’re verified</h3>' +
          '<p>Your blue check appears next to your name in stories, on your profile and on all your listings.</p>' + requestDetailsHTML(v) + '</div>',
        footer: '<button type="button" class="btn btn-primary btn-block" data-action="close-modal">Done</button>'
      });
      return;
    }
    if (st === 'pending') {
      openModal({
        title: 'Verification request',
        size: 'sm',
        body: '<div class="verify-status"><span class="status status--pending">Pending review</span><h3>Payment confirmation sent</h3>' +
          '<p>The admin will review your 1,000 FRW payment and activate your badge.</p>' + requestDetailsHTML(v) + '</div>',
        footer: '<button type="button" class="btn btn-ghost" data-action="cancel-verify">Cancel request</button>' +
          '<button type="button" class="btn btn-primary" data-action="close-modal">OK</button>'
      });
      return;
    }
    const notice = v.status === 'rejected'
      ? '<div class="notice notice--error" style="margin-bottom:12px">' + icon('alert') + '<span>Your previous request was not approved.' + (v.reason ? ' Reason: ' + esc(v.reason) : '') + ' You can submit a new one.</span></div>'
      : v.status === 'revoked'
        ? '<div class="notice notice--error" style="margin-bottom:12px">' + icon('alert') + '<span>Your badge was removed by the admin. Submit a new payment confirmation to request it again.</span></div>'
        : '';
    openModal({
      title: 'Get Verified',
      body:
        '<form id="verify-form" novalidate>' +
          '<div class="verify-amount"><span class="verify-amount__label">One-time verification fee</span><span class="verify-amount__value">' + fmtFRW(VERIFY_FEE) + '</span></div>' +
          notice +
          '<div class="notice" style="margin-bottom:14px">' + icon('shield') + '<span>' + esc(state.settings.paymentInstructions) + '</span></div>' +
          '<label class="field"><span class="field__label">Payment method</span><select class="input" name="method">' +
            '<option value="MTN MoMo">MTN MoMo</option><option value="Airtel Money">Airtel Money</option>' +
            '<option value="Bank deposit">Bank deposit</option><option value="Cash at school">Cash at school</option></select></label>' +
          '<label class="field"><span class="field__label">Transaction reference / receipt no.</span>' +
            '<input class="input" name="reference" maxlength="60" placeholder="e.g. MP2511.4821.A91340" data-autofocus>' +
            '<span class="field__error" data-error-for="reference"></span></label>' +
          '<label class="field"><span class="field__label">Note <span class="muted">(optional)</span></span>' +
            '<textarea class="input" name="note" rows="2" maxlength="160" placeholder="Anything the admin should know"></textarea></label>' +
          '<label class="check"><input type="checkbox" name="confirm"><span>I confirm that I have paid <b>1,000 FRW</b> and the details above are correct.</span></label>' +
          '<p class="form-error" id="verify-error" role="alert" hidden></p>',
      footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">Submit payment confirmation</button>'
    });
  }

  function handleVerifySubmit(form) {
    const me = currentUser();
    if (!me || me.isAdmin) return;
    const method = val(form, 'method');
    const reference = val(form, 'reference').trim();
    const note = val(form, 'note').trim();
    const confirmed = form.elements.namedItem('confirm').checked;
    const err = $('#verify-error');
    err.hidden = true;
    if (reference.length < 3) { showFormErrors(form, { reference: 'Enter your transaction reference or receipt number.' }); return; }
    if (!confirmed) {
      err.innerHTML = icon('alert') + '<span>Please tick the box to confirm you have paid 1,000 FRW.</span>';
      err.hidden = false;
      return;
    }
    me.verification = { status: 'pending', method, reference, note, requestedAt: Date.now() };
    save();
    const admin = getAdmin();
    if (admin) cloud.notify(admin.id, 'verify', firstName(me.fullName) + ' sent a ' + fmtFRW(VERIFY_FEE) + ' payment confirmation to review.');
    closeModal();
    render();
    toast('Payment confirmation submitted for review.', 'success');
  }

  function cancelVerifyRequest() {
    const me = currentUser();
    if (!me || me.isAdmin || me.verification.status !== 'pending') return;
    me.verification = { status: 'none' };
    save();
    closeModal();
    render();
    toast('Verification request cancelled.');
  }

  /* -------------------------------------------------------------------
   * Admin actions (ADELTE only)
   * ------------------------------------------------------------------- */
  function requireAdmin() {
    const me = currentUser();
    if (!me || !me.isAdmin) { toast('Admin access required.', 'error'); return null; }
    return me;
  }

  function adminOrderDecide(orderId, status) {
    if (!requireAdmin()) return;
    const o = state.gameOrders.find((x) => x.id === orderId);
    if (!o || o.status !== 'pending') return;
    o.status = status;
    o.decidedAt = Date.now();
    o.updatedAt = Date.now();
    save();
    render();
    notifyGameOrder(o, status);                // tell the buyer and the owner, wherever they are
    toast(status === 'approved' ? 'Game payment approved — the download is unlocked.' : 'Game payment rejected.', status === 'approved' ? 'success' : undefined);
  }

  function adminGrant(userId) {
    if (!requireAdmin()) return;
    const u = getUser(userId);
    if (!u || u.isAdmin) return;
    u.verified = true;
    u.verification.status = 'approved';
    u.verification.decidedAt = Date.now();
    ui.flashSellerId = u.id;
    save();
    render();
    cloud.notify(u.id, 'verified', 'The admin approved your payment — you now have the verified badge.');
    toast(u.fullName + ' now has the verified badge.', 'success');
  }

  function adminRemove(userId) {
    if (!requireAdmin()) return;
    const u = getUser(userId);
    if (!u || u.isAdmin) return;
    openConfirm({
      title: 'Remove verified badge?',
      message: 'Remove the blue checkmark from <b>' + esc(u.fullName) + '</b>? It will disappear from their stories, profile and listings.',
      confirmText: 'Remove badge',
      danger: true,
      onConfirm() {
        u.verified = false;
        u.verification.status = 'revoked';
        u.verification.decidedAt = Date.now();
        ui.flashSellerId = u.id;
        save();
        render();
        cloud.notify(u.id, 'verified', 'The admin removed your verified badge.');
        toast('Badge removed from ' + u.fullName + '.');
      }
    });
  }

  function adminReject(userId) {
    if (!requireAdmin()) return;
    const u = getUser(userId);
    if (!u || u.isAdmin) return;
    openModal({
      title: 'Reject payment?',
      size: 'sm',
      body: '<p class="confirm-text" style="margin-bottom:12px">The student will be able to submit a new request.</p>' +
        '<label class="field"><span class="field__label">Reason <span class="muted">(optional)</span></span>' +
        '<input class="input" id="reject-reason" maxlength="120" placeholder="e.g. Reference not found" data-autofocus></label>',
      footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
        '<button type="button" class="btn btn-danger" id="reject-ok">Reject request</button>',
      onMount(root) {
        $('#reject-ok', root).addEventListener('click', () => {
          u.verified = false;
          u.verification.status = 'rejected';
          u.verification.reason = $('#reject-reason', root).value.trim();
          u.verification.decidedAt = Date.now();
          save();
          closeModal();
          render();
          cloud.notify(u.id, 'verified', 'Your verification request was not approved' + (u.verification.reason ? ': ' + u.verification.reason : '.'));
          toast('Request from ' + u.fullName + ' rejected.');
        });
      }
    });
  }

  function openInstructionsModal() {
    if (!requireAdmin()) return;
    openModal({
      title: 'Payment instructions',
      body: '<form id="instructions-form" novalidate><label class="field"><span class="field__label">Shown to students when they request verification</span>' +
        '<textarea class="input" name="instructions" rows="5" maxlength="500" data-autofocus>' + esc(state.settings.paymentInstructions) + '</textarea></label>',
      footer: '<button type="button" class="btn btn-outline" data-action="close-modal">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">Save</button>'
    });
  }

  function handleInstructionsSubmit(form) {
    if (!requireAdmin()) return;
    const text = val(form, 'instructions').trim();
    if (!text) { toast('Instructions cannot be empty.', 'error'); return; }
    state.settings.paymentInstructions = text;
    cloud.saveSettings({ paymentInstructions: text });
    closeModal();
    render();
    toast('Payment instructions updated.', 'success');
  }

  function resetAllData() {
    if (!requireAdmin()) return;
    openConfirm({
      title: 'Reset everything?',
      message: 'Every profile, game, uploaded file and message in the cloud will be deleted for every student. The admin account stays and you stay logged in.',
      confirmText: 'Reset everything',
      danger: true,
      onConfirm() {
        const ok = $('#confirm-ok');
        if (ok) ok.disabled = true;
        cloud.resetEverything().then(() => {
          resetUi();
          render();
          toast('Everything was reset.', 'success');
        }).catch((err) => { toast('The reset failed. ' + cloud.describe(err), 'error'); });
      }
    });
  }

  /* -------------------------------------------------------------------
   * Likes, comments, notifications and the list of everybody
   *
   * Each of them is a row of its own table (see cloud.js), so a like or a
   * comment tapped on one phone appears on every other phone immediately and
   * is still there tomorrow.
   * ----------------------------------------------------------------- */
  const sellerByName = (name) => {
    const key = String(name || '').toLowerCase();
    return key ? state.users.find((u) => String(u.username || '').toLowerCase() === key) || null : null;
  };
  const likesFor = (type, id) => (state.likes || []).filter((l) => l.targetType === type && String(l.targetId) === String(id));
  const commentsFor = (type, id) => (state.comments || []).filter((c) => c.targetType === type && String(c.targetId) === String(id))
    .sort((a, b) => a.createdAt - b.createdAt);
  const likeCount = (type, id) => likesFor(type, id).length;
  const commentCount = (type, id) => commentsFor(type, id).length;
  const likedByMe = (type, id) => {
    const me = currentUser();
    return !!me && likesFor(type, id).some((l) => l.userId === me.id);
  };
  const likeButtonHTML = (type, id) =>
    '<button type="button" class="social-btn' + (likedByMe(type, id) ? ' is-on' : '') + '" data-action="toggle-like" data-type="' + type +
    '" data-id="' + id + '" aria-pressed="' + likedByMe(type, id) + '" aria-label="Like">' + icon('heart') + '<span>' + likeCount(type, id) + '</span></button>';
  const commentButtonHTML = (type, id) =>
    '<button type="button" class="social-btn" data-action="open-comments" data-type="' + type + '" data-id="' + id + '" aria-label="Comments">' +
    icon('comment') + '<span>' + commentCount(type, id) + '</span></button>';

  function ownerOfTarget(type, id) {
    const list = type === 'product' ? state.products : type === 'short' ? state.shorts : type === 'story' ? state.stories : type === 'game' ? state.games : null;
    const item = list ? list.find((x) => String(x.id) === String(id)) : null;
    if (!item) return null;
    return item.sellerId || item.userId || item.ownerId || null;
  }
  const targetWord = (type) => (type === 'product' ? 'listing' : type === 'short' ? 'Short' : type === 'story' ? 'story' : 'post');

  async function toggleLike(type, id) {
    const me = currentUser();
    if (!me) return;
    const mine = likesFor(type, id).find((l) => l.userId === me.id);
    try {
      if (mine) {
        await cloud.remove('likes', mine.id);
      } else {
        const item = { id: uid('l'), targetType: type, targetId: String(id), userId: me.id, userName: me.username, createdAt: Date.now() };
        state.likes.push(item);
        cloud.put('likes', item).catch(() => {});
        const owner = ownerOfTarget(type, id);
        if (owner) cloud.notify(owner, 'like', firstName(me.fullName) + ' liked your ' + targetWord(type) + '.');
      }
    } catch (err) {
      toast('That like did not go through. ' + cloud.describe(err), 'error');
    }
    renderKeepingInput();
  }

  function commentsHTML(type, id) {
    const list = commentsFor(type, id);
    if (!list.length) return '<p class="muted center" style="padding:20px 0">No comments yet. Be the first.</p>';
    return '<ul class="comments">' + list.map((c) => {
      const u = getUser(c.userId);
      const who = u || { id: c.userId, fullName: c.userName || 'Student' };
      return '<li class="comment">' + avatarHTML(who, 34) +
        '<div class="comment__body"><div class="comment__head"><b>' + esc(firstName(who.fullName)) + '</b>' + (u && u.verified ? badge(13) : '') +
        '<span class="muted small">' + timeAgo(c.createdAt) + '</span></div><p>' + esc(c.text) + '</p></div></li>';
    }).join('') + '</ul>';
  }

  function openComments(type, id) {
    const me = currentUser();
    if (!me || !id) return;
    openModal({
      title: 'Comments · ' + commentCount(type, id),
      size: 'sm',
      body: '<div id="comments-box" class="comments-box">' + commentsHTML(type, id) + '</div>' +
        '<form id="comment-form" data-type="' + type + '" data-id="' + id + '" class="comment-form" novalidate>' +
          '<input class="input" name="text" maxlength="300" placeholder="Add a comment…" autocomplete="off" aria-label="Comment" data-autofocus>' +
          '<button type="submit" class="btn btn-primary btn-sm">' + icon('send') + '</button>' +
        '</form>',
      onMount(root) {
        const box = $('#comments-box', root);
        if (box) box.scrollTop = box.scrollHeight;
      }
    });
  }

  async	function handleCommentSubmit(form) {
    const me = currentUser();
    const input = form.elements.namedItem('text');
    const text = input ? input.value.trim() : '';
    if (!me || !text) return;
    const type = form.dataset.type;
    const id = form.dataset.id;
    if (input) input.value = '';
    try {
      const item = { id: uid('c'), targetType: type, targetId: String(id), userId: me.id, userName: me.username, text: text.slice(0, 300), createdAt: Date.now() };
      state.comments.push(item);
      await cloud.put('comments', item);
      const owner = ownerOfTarget(type, id);
      if (owner) cloud.notify(owner, 'comment', firstName(me.fullName) + ' commented on your ' + targetWord(type) + '.');
    } catch (err) {
      toast('The comment did not go through. ' + cloud.describe(err), 'error');
    }
    const box = $('#comments-box');
    if (box) { box.innerHTML = commentsHTML(type, id); box.scrollTop = box.scrollHeight; }
    const title = $('#modal-title');
    if (title) title.textContent = 'Comments · ' + commentCount(type, id);
    renderKeepingInput();
  }

  const myNotifications = () => (state.notifications || []).filter((n) => !n.read);
  function notificationsHTML() {
    const list = (state.notifications || []).slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 80);
    if (!list.length) return '<p class="muted center" style="padding:26px 0">Nothing yet. When somebody likes your listing, comments or follows you, it shows up here.</p>';
    return '<ul class="notes">' + list.map((n) =>
      '<li class="note' + (n.read ? '' : ' is-new') + '">' + icon(n.type === 'like' ? 'heart' : n.type === 'comment' ? 'comment' : n.type === 'rating' ? 'star' : n.type === 'verify' ? 'shield' : 'bell') +
      '<span class="note__body"><span class="note__text">' + esc(n.text) + '</span>' +
      '<span class="note__time">' + (n.actorName ? '@' + esc(n.actorName) + ' · ' : '') + timeAgo(n.createdAt) + '</span></span></li>').join('') + '</ul>';
  }
  function openNotifications() {
    const unread = myNotifications();
    openModal({ title: 'Notifications', size: 'sm', body: '<div id="notes-box" class="notes-box">' + notificationsHTML() + '</div>' });
    if (unread.length) {
      cloud.markNotificationsRead(unread).catch(() => {});
      unread.forEach((n) => { n.read = true; });
      updateNavBadges();
    }
  }
  function bellHTML() {
    const n = myNotifications().length;
    return '<button type="button" class="icon-btn bell" data-action="open-notifications" aria-label="Notifications" title="Notifications">' + icon('bell') +
      (n ? '<span class="bell__count">' + (n > 9 ? '9+' : n) + '</span>' : '') + '</button>';
  }

  const onlineUsers = () => state.users.filter((u) => isOnline(u.id));
  function peopleRowHTML(u) {
    const on = isOnline(u.id);
    const me = currentUser();
    return '<li class="people-row">' +
      '<button type="button" class="people-row__main" data-action="open-profile" data-id="' + u.id + '">' + avatarHTML(u, 46) +
        '<span class="people-row__info"><span class="name"><span class="truncate">' + esc(u.fullName) + '</span>' + (u.verified ? badge(14) : '') + '</span>' +
        '<span class="sub">' + esc(u.className || 'Student') + ' · @' + esc(u.username) + '</span></span></button>' +
      '<span class="presence-tag' + (on ? ' is-online' : '') + '" data-presence-label="' + u.id + '">' + (on ? 'online' : 'offline') + '</span>' +
      (u.id === me.id ? '<span class="muted small">you</span>' :
        '<button type="button" class="btn btn-outline btn-sm" data-action="open-chat" data-id="' + u.id + '" aria-label="Message ' + esc(u.fullName) + '">' + icon('mail') + '</button>') +
      '</li>';
  }
  function peopleHTML(me) {
    const all = state.users.slice().sort((a, b) =>
      (isOnline(b.id) ? 1 : 0) - (isOnline(a.id) ? 1 : 0) || a.fullName.localeCompare(b.fullName));
    const q = ui.peopleSearch.trim().toLowerCase();
    const list = q ? all.filter((u) => (u.fullName + ' ' + u.username + ' ' + (u.className || '')).toLowerCase().indexOf(q) !== -1) : all;
    const on = all.filter((u) => isOnline(u.id)).length;
    return '' +
      '<div class="feed-title"><h1>Everyone here</h1><p>' + all.length + ' account' + (all.length === 1 ? '' : 's') + ' · ' +
        '<b class="online-count">' + on + '</b> online right now. Presence is live — a dot turns on the moment somebody opens SokoSkool.</p></div>' +
      '<div class="search" style="margin-bottom:14px">' + icon('search') +
        '<input id="people-input" type="search" placeholder="Search a name, class or @username…" value="' + esc(ui.peopleSearch) + '" autocomplete="off" aria-label="Search students"></div>' +
      (list.length ? '<ul class="people-list">' + list.map(peopleRowHTML).join('') + '</ul>'
        : '<div class="empty">Nobody matches that search.</div>');
  }

  /* -------------------------------------------------------------------
   * Navigation
   * ------------------------------------------------------------------- */
  function navigate(route, id) {
    const me = currentUser();
    if (!me) return;
    stopTyping();
    if (route === 'verify') { openVerifyModal(); return; }
    if (route === 'admin' && !me.isAdmin) route = 'feed';
    if (route !== 'shorts') shortsUnmount();
    ui.route = route;
    ui.profileId = id || me.id;
    if (route === 'inbox' && id) ui.inboxPeerId = id;
    ui.flashSellerId = null;
    closeModal();
    if (storyView) { storyView = null; renderStoryViewer(); }
    render();
    window.scrollTo(0, 0);
  }

  /* -------------------------------------------------------------------
   * Actions (event delegation)
   * ------------------------------------------------------------------- */
  const actions = {
    nav: (el) => navigate(el.dataset.route, el.dataset.id),
    'auth-tab': (el) => { ui.authTab = el.dataset.tab; render(); },
    'google-signin': () => startGoogle(),
    'email-code': () => { ui.authTab = 'code'; ui.codeStep = 'send'; render(); },
    'code-resend': () => { ui.codeStep = 'send'; render(); },
    'toggle-pw': (el) => {
      const input = document.getElementById(el.dataset.target);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      el.innerHTML = icon(show ? 'eyeOff' : 'eye');
      el.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    },
    logout: () => logout(),
    'toggle-follow': (el) => toggleFollow(el.dataset.id),
    'rate-seller': (el) => openRateModal(el.dataset.id),
    'open-profile': (el) => navigate('profile', el.dataset.id),
    'new-product': () => openProductModal(),
    'edit-product': (el) => openProductModal(el.dataset.id),
    'edit-discount': (el) => openDiscountModal(el.dataset.id),
    'product-menu': (el) => openProductMenu(el.dataset.id),
    'delete-product': (el) => confirmDeleteProduct(el.dataset.id),
    'add-story': () => openStoryUpload(),
    'open-story': (el) => openStoryViewer(el.dataset.id),
    'story-close': () => closeStoryViewer(),
    'story-next': () => nextStory(),
    'story-prev': () => prevStory(),
    'story-delete': (el) => deleteStory(el.dataset.id),
    'open-verify': () => openVerifyModal(),
    'cancel-verify': () => cancelVerifyRequest(),
    'edit-profile': () => openProfileModal(),
    'change-photo': () => openProfileModal(),
    'remove-profile-avatar': () => {
      pendingProfileAvatar = null;
      const img = $('#profile-avatar-preview');
      const me = currentUser();
      if (img && me) img.src = BLANK_AVATAR;
      const rm = $('#remove-profile-avatar');
      if (rm) rm.hidden = true;
    },
    'toggle-like': (el) => toggleLike(el.dataset.type, el.dataset.id),
    'open-comments': (el) => openComments(el.dataset.type, el.dataset.id),
    'open-notifications': () => openNotifications(),
    'open-followers': (el) => openFollowList('followers', el.dataset.id),
    'open-following': (el) => openFollowList('following', el.dataset.id),
    'set-chip': (el) => {
      ui.chip = el.dataset.chip;
      $$('[data-action="set-chip"]').forEach((c) => c.classList.toggle('is-active', c === el));
      renderGridOnly();
    },
    'clear-filters': () => { ui.search = ''; ui.chip = 'all'; ui.sort = 'newest'; render(); },
    'set-admin-filter': (el) => {
      ui.adminFilter = el.dataset.chip;
      $$('[data-action="set-admin-filter"]').forEach((c) => c.classList.toggle('is-active', c === el));
      const rows = $('#admin-rows');
      if (rows) rows.innerHTML = adminRowsHTML();
    },
    'admin-grant': (el) => adminGrant(el.dataset.id),
    'admin-approve': (el) => adminGrant(el.dataset.id),
    'admin-remove': (el) => adminRemove(el.dataset.id),
    'admin-reject': (el) => adminReject(el.dataset.id),
    'admin-instructions': () => openInstructionsModal(),
    'admin-order-approve': (el) => adminOrderDecide(el.dataset.id, 'approved'),
    'admin-order-reject': (el) => adminOrderDecide(el.dataset.id, 'rejected'),
    'admin-reset': () => resetAllData(),
    'close-modal': () => closeModal()
  };

  // Forms are processed in JavaScript (on button click and on Enter) rather than
  // through native submission, which browsers block inside sandboxed iframes
  // that lack the allow-forms permission (e.g. the in-app preview).
  const forms = {
    'login-form': handleLogin,
    'signup-form': handleSignup,
    'code-form': handleCodeForm,
    'setup-form': handleSetup,
    'product-form': handleProductSubmit,
    'comment-form': handleCommentSubmit,
    'discount-form': handleDiscountSubmit,
    'story-form': handleStorySubmit,
    'verify-form': handleVerifySubmit,
    'profile-form': handleProfileSubmit,
    'instructions-form': handleInstructionsSubmit
  };
  function handleForm(form) {
    if (!form || !form.id) return;
    const fn = forms[form.id];
    if (fn) fn(form);
  }

  /* -------------------------------------------------------------------
   * Cloud hooks: what the real-time listeners do when data arrives
   * ------------------------------------------------------------------- */
  let renderTimer = null;
  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (bootPhase === 'app' && !storyView) renderKeepingInput();
    }, 80);
  }

  // Every student follows the admin. Booting can finish before the profile
  // table has arrived, so the rule is applied again whenever the list changes.
  function keepFollowingAdmin() {
    if (bootPhase !== 'app') return;
    const me = getUser(state.currentUserId);
    const admin = getAdmin();
    if (!me || !admin || me.isAdmin) return;
    if (!Array.isArray(me.following)) me.following = [];
    if (me.following.indexOf(admin.id) !== -1) return;
    me.following.push(admin.id);
    save();
    cloud.patch('users', me.id, { following: me.following.slice() });
    scheduleRender();
  }

  Object.assign(cloud.hooks, {
    auth: onAuthChanged,
    adminProfile,
    usersReady() {
      ensureMyProfile().catch((err) => {
        const message = cloud.describe(err);
        toast('Your profile could not be loaded. ' + message, 'error');
        if (bootPhase === 'loading') { bootError = message; render(); }
      });
    },
    collection(key, list) {
      ratingCache.clear();
      if (key === 'users') { refreshPresence(); keepFollowingAdmin(); }
      if (key === 'gameOrders') onOrdersChanged(list);
      if (key === 'games') { try { shareListenAsOwner(); } catch (err) { /* optional */ } }
      scheduleRender();
    },
    messages: onMessagesChanged,
    typing(map) { typingPeers = map; refreshTyping(); },
    notifications(list, first) {
      // Arriving while the app is open: say it out loud once, keep it unread
      // until the student opens the bell.
      if (!first) {
        list.filter((n) => !n.read && Date.now() - n.createdAt < 120000)
          .forEach((n) => toast(n.text, 'success'));
      }
      // The panel is open: keep it up to date while it is on screen.
      const box = $('#notes-box');
      if (box) box.innerHTML = notificationsHTML();
      updateNavBadges();
    },
    settings() { scheduleRender(); },
    status() { repaintConnection(); },
    error(err) { toast(cloud.describe(err), 'error'); }
  });
