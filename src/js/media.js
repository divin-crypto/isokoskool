/* =====================================================================
   SokoSkool — media.

   Story photos, story videos and short videos are uploaded to the `files`
   bucket. A story or short simply stores the public link, so the same
   markup works on every phone and computer, with nothing kept in the
   browser.
   ===================================================================== */
const BLANK_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

// A media reference is a cloud URL.
function resolveMediaRef(ref) {
  return Promise.resolve(ref || null);
}

// Fill in the src of every element that points at a stored photo or video.
function hydrateMedia(root) {
  $$('[data-media]', root || document).forEach((el) => {
    if (el.dataset.hydrated) return;
    el.dataset.hydrated = '1';
    resolveMediaRef(el.dataset.media).then((src) => {
      if (!src) {
        el.classList.add('is-missing');
        const box = el.closest('[data-media-box]');
        if (box) box.classList.add('media-missing');
        return;
      }
      el.src = src;
      if (el.tagName === 'VIDEO') {
        // Keep the browser's own cast button off the video: the app has its own controls.
        el.disableRemotePlayback = true;
        // A file the browser cannot decode (or a broken link) should say so.
        el.addEventListener('error', () => {
          const box = el.closest('[data-media-box]');
          const note = box && box.querySelector('.short__missing span');
          if (note) note.textContent = 'This video cannot be played in this browser.';
          if (box) box.classList.add('media-missing');
        }, { once: true });
      }
    });
  });
}
