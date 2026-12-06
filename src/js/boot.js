/* =====================================================================
   SokoSkool — boot: global event listeners and start-up.
   ===================================================================== */

// Never let a form navigate the page; the handlers above do the work.
document.addEventListener('submit', (e) => { e.preventDefault(); });

document.addEventListener('click', (e) => {
  const target = e.target;
  if (target.classList && target.classList.contains('modal-backdrop')) { closeModal(); return; }
  const submitBtn = target.closest ? target.closest('button[type="submit"]') : null;
  if (submitBtn) {
    e.preventDefault();               // stop the native submit; we handle it ourselves
    if (submitBtn.form) handleForm(submitBtn.form);
    return;
  }
  const el = target.closest ? target.closest('[data-action]') : null;
  if (!el) return;
  const fn = actions[el.dataset.action];
  if (fn) fn(el, e);
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset && t.dataset.upload) { handleUpload(t); return; }
  if (t.id === 'sort-select') { ui.sort = t.value; renderGridOnly(); }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset && t.dataset.ve) { editorSetValue(t.dataset.ve, t.value); return; }
  if (t.id === 'search-input') { ui.search = t.value; renderGridOnly(); return; }
  if (t.id === 'admin-search') {
    ui.adminSearch = t.value;
    const rows = $('#admin-rows');
    if (rows) rows.innerHTML = adminRowsHTML();
    return;
  }
  if (t.id === 'chat-input') { noteTyping(); return; }
  if (t.id === 'inbox-search') {
    ui.inboxSearch = t.value;
    const list = $('#thread-list');
    if (list) list.innerHTML = threadListHTML(currentUser(), ui.inboxPeerId);
    return;
  }
  if (t.id === 'discount-range') {
    const num = $('#discount-number');
    if (num) num.value = t.value;
    updateDiscountPreview();
    return;
  }
  if (t.id === 'discount-number') {
    const range = $('#discount-range');
    if (range) range.value = clamp(Math.round(Number(t.value) || 0), 0, 100);
    updateDiscountPreview();
    return;
  }
  if (t.form && t.form.id === 'product-form' && (t.name === 'price' || t.name === 'discount')) {
    const prev = $('#price-preview');
    if (prev) prev.innerHTML = pricePreviewHTML(Number(val(t.form, 'price')), Number(val(t.form, 'discount') || 0));
  }
  clearFieldError(t);
});

document.addEventListener('keydown', (e) => {
  // Enter in a text field submits its form (native submission may be blocked).
  const t = e.target;
  if (e.key === 'Enter' && t && t.tagName === 'INPUT' && t.form && /^(text|password|number|search|email|tel|url)$/.test(t.type)) {
    e.preventDefault();
    handleForm(t.form);
    return;
  }
  if (storyView) {
    if (e.key === 'Escape') closeStoryViewer();
    else if (e.key === 'ArrowRight') nextStory();
    else if (e.key === 'ArrowLeft') prevStory();
    return;
  }
  if (!modal.open) return;
  if (e.key === 'Escape') { closeModal(); return; }
  if (e.key !== 'Tab') return;
  const dialog = $('#modal-root .modal');
  if (!dialog) return;
  const focusables = $$('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])', dialog)
    .filter((el) => el.offsetParent !== null);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

// The connection pill follows the network.
const repaintConnection = () => {
  const pill = $('.inbox__conn .conn');
  if (pill) pill.outerHTML = cloudPillHTML();
};
window.addEventListener('online', repaintConnection);
window.addEventListener('offline', repaintConnection);

// This tab became visible again (or was hidden): tell the cloud, and mark the
// open chat as seen.
document.addEventListener('visibilitychange', () => {
  if (bootPhase !== 'app') return;
  if (document.visibilityState === 'visible') {
    cloud.refresh();                 // catch up on what arrived while this tab was in the background
    cloud.setPresence(true, true);   // back at once: the others see this student online again
    markThreadRead();
  } else {
    stopTyping();
    cloud.setPresence(false, true);   // hidden at once: the others see this student go offline
  }
});
// Heartbeat: a student stays "online" while their tab is open.
setInterval(() => {
  if (bootPhase !== 'app') return;
  if (document.visibilityState === 'visible') cloud.setPresence(true);
  refreshPresence();
}, 60 * 1000);
window.addEventListener('pagehide', () => {
  if (bootPhase !== 'app') return;
  stopTyping();
  cloud.setPresence(false, true);
});

/* ---------------------------------------------------------------------
 * Boot
 * ------------------------------------------------------------------- */
async function boot() {
  if (!cloud.configured) { $('#app').innerHTML = setupHTML(); return; }
  try { await cloud.init(); }
  catch (err) {
    window.sokoskoolFatal('Supabase could not be started: ' + (err && err.message ? err.message : err));
    return;
  }
  cloud.watchAuth();        // restores this tab's session, if it has one
  await cloud.authReady();
  adminReady = true;
  if (bootPhase === 'boot' && !authUser) { bootPhase = 'auth'; render(); }
}
boot();

// ?debug=1 exposes the internals for the automated tests and for troubleshooting.
if (/[?&]debug=1\b/.test(location.search)) {
  window.sokoskoolDebug = {
    state: () => state, ui, currentUser, cloud, phase: () => bootPhase, authUser: () => authUser,
    isOnline, typingPeers: () => typingPeers, fileUploads, openChat,
    share: { download: shareDownload, has: shareHas, hasGame: shareHasGame, listen: shareListenAsOwner, rooms: () => Array.from(shareRooms.keys()) },
    editor: { open: openVideoEditor, autoEdit: autoEditFor, analyse: analyseVideo }
  };
}
