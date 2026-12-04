/* =====================================================================
   SokoSkool — media store.

   Story photos, story videos and short videos are kept in IndexedDB, so a
   100 MB clip never touches the 5 MB localStorage quota. Game files are
   never copied at all: only the folder's handle is remembered, so the
   folder stays on the owner's disk and is streamed on demand.

   When IndexedDB is blocked (for example inside a sandboxed preview) the
   same API falls back to an in-memory map for the current session.
   ===================================================================== */
const mediaStore = (() => {
  const DB_NAME = 'sokoskool_media_v1';
  const STORE = 'media';
  const HANDLES = 'handles';
  const memory = new Map();          // fallback when IndexedDB is unavailable
  const memoryHandles = new Map();
  const urls = new Map();            // id -> object URL (or the stored data URL)
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      let req;
      try {
        if (!window.indexedDB) { resolve(null); return; }
        req = window.indexedDB.open(DB_NAME, 1);
      } catch (err) { resolve(null); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        if (!db.objectStoreNames.contains(HANDLES)) db.createObjectStore(HANDLES);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    return dbPromise;
  }

  function run(storeName, mode, fn) {
    return open().then((db) => new Promise((resolve, reject) => {
      if (!db) { reject(new Error('IndexedDB is not available')); return; }
      let tx;
      try { tx = db.transaction(storeName, mode); } catch (err) { reject(err); return; }
      const req = fn(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    }));
  }

  // Store a Blob/File (or a data-URL string) and return its id.
  async function put(value) {
    const id = uid('m');
    try { await run(STORE, 'readwrite', (s) => s.put(value, id)); }
    catch (err) { memory.set(id, value); }
    return id;
  }
  async function get(id) {
    try {
      const value = await run(STORE, 'readonly', (s) => s.get(id));
      if (value != null) return value;
    } catch (err) { /* fall back to the in-memory copy */ }
    return memory.has(id) ? memory.get(id) : null;
  }
  function revoke(id) {
    const u = urls.get(id);
    if (u && u.indexOf('blob:') === 0) URL.revokeObjectURL(u);
    urls.delete(id);
  }
  async function del(id) {
    revoke(id);
    memory.delete(id);
    try { await run(STORE, 'readwrite', (s) => s.delete(id)); } catch (err) { /* nothing to delete */ }
  }
  // A URL that can be used as <img>/<video> src, or null when the media is gone.
  async function url(id) {
    if (urls.has(id)) return urls.get(id);
    const value = await get(id);
    if (value == null) return null;
    const u = typeof value === 'string' ? value : URL.createObjectURL(value);
    urls.set(id, u);
    return u;
  }
  async function putHandle(key, handle) {
    memoryHandles.set(key, handle);
    try { await run(HANDLES, 'readwrite', (s) => s.put(handle, key)); } catch (err) { /* session only */ }
  }
  async function getHandle(key) {
    try {
      const handle = await run(HANDLES, 'readonly', (s) => s.get(key));
      if (handle) return handle;
    } catch (err) { /* fall back */ }
    return memoryHandles.get(key) || null;
  }
  async function delHandle(key) {
    memoryHandles.delete(key);
    try { await run(HANDLES, 'readwrite', (s) => s.delete(key)); } catch (err) { /* ignore */ }
  }
  async function clear() {
    urls.forEach((u) => { if (u.indexOf('blob:') === 0) URL.revokeObjectURL(u); });
    urls.clear();
    memory.clear();
    memoryHandles.clear();
    try { await run(STORE, 'readwrite', (s) => s.clear()); } catch (err) { /* ignore */ }
    try { await run(HANDLES, 'readwrite', (s) => s.clear()); } catch (err) { /* ignore */ }
  }
  // Delete stored media that no story or short refers to any more.
  async function gc(keep) {
    let keys = [];
    try { keys = (await run(STORE, 'readonly', (s) => s.getAllKeys())) || []; }
    catch (err) { keys = Array.from(memory.keys()); }
    for (const key of keys) if (!keep.has(key)) await del(key);
  }

  return { open, put, get, del, url, putHandle, getHandle, delHandle, clear, gc };
})();

// 'id:xyz' -> IndexedDB, anything else is a URL.
function resolveMediaRef(ref) {
  if (!ref) return Promise.resolve(null);
  if (ref.indexOf('id:') === 0) return mediaStore.url(ref.slice(3));
  return Promise.resolve(ref);
}

// Fill in the src of every element that points at stored media.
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

function usedMediaIds() {
  const ids = new Set();
  state.stories.forEach((s) => { if (s.media && s.media.indexOf('id:') === 0) ids.add(s.media.slice(3)); });
  state.shorts.forEach((s) => { if (s.media && s.media.indexOf('id:') === 0) ids.add(s.media.slice(3)); });
  return ids;
}

// A 1×1 transparent GIF: the placeholder shown until stored media is loaded.
const BLANK_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
