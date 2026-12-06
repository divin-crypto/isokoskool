/* =====================================================================
   SokoSkool — files: pickers, folder ZIP, uploads and one-click downloads.

   A shared game is a whole folder. It is zipped in the browser (stored, no
   compression, so nothing is copied into memory) and the single ZIP is
   uploaded to the `files` bucket. Chat attachments are uploaded as they are.
   Every file then has a public link that works for everybody, whether or
   not the sender is online.
   ===================================================================== */
const FORCE_INPUT_PICKERS = /[?&]pickers=input\b/.test(location.search);
const MAX_FOLDER_FILES = 20000;

/* ---------------------------------------------------------------------
 * Pickers
 * ------------------------------------------------------------------- */
function ensureFileInput() {
  let input = $('#sokoskool-file-input');
  if (!input) {
    input = document.createElement('input');
    input.type = 'file';
    input.id = 'sokoskool-file-input';
    input.className = 'sr-only';
    input.setAttribute('tabindex', '-1');
    document.body.appendChild(input);
  }
  return input;
}

function pickLocalFile() {
  return new Promise((resolve) => {
    const input = ensureFileInput();
    const useInput = () => {
      input.value = '';
      const finish = (value) => { input.onchange = null; input.oncancel = null; resolve(value); };
      input.onchange = () => {
        const file = input.files && input.files[0];
        finish(file ? { file } : null);
      };
      input.oncancel = () => finish(null);       // the dialog was closed without choosing
      input.click();
    };
    if (typeof window.showOpenFilePicker !== 'function' || FORCE_INPUT_PICKERS) { useInput(); return; }
    window.showOpenFilePicker()
      .then((handles) => {
        if (!handles || !handles[0]) { resolve(null); return null; }
        return handles[0].getFile().then((file) => resolve({ file }));
      })
      .catch((err) => {
        if (err && err.name === 'AbortError') resolve(null); else useInput();
      });
  });
}

function ensureFolderInput() {
  let input = $('#sokoskool-folder-input');
  if (!input) {
    input = document.createElement('input');
    input.type = 'file';
    input.id = 'sokoskool-folder-input';
    input.className = 'sr-only';
    input.setAttribute('tabindex', '-1');
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.multiple = true;
    document.body.appendChild(input);
  }
  return input;
}

// List every file under a directory handle: [{ path, size, file }].
async function walkDirectory(dir) {
  const files = [];
  const walk = async (d, prefix, depth) => {
    if (depth > 32) return;
    for await (const entry of d.entries()) {
      if (files.length >= MAX_FOLDER_FILES) return;
      const name = entry[0];
      const handle = entry[1];
      if (handle.kind === 'directory') { await walk(handle, prefix + name + '/', depth + 1); continue; }
      const file = await handle.getFile();
      files.push({ path: prefix + name, size: file.size, file });
    }
  };
  await walk(dir, '', 0);
  return { name: dir.name, files, total: files.reduce((sum, f) => sum + f.size, 0) };
}

// Pick a whole folder on this computer.
function pickLocalFolder() {
  const viaInput = () => new Promise((resolve) => {
    const input = ensureFolderInput();
    input.value = '';
    const finish = (value) => { input.onchange = null; input.oncancel = null; resolve(value); };
    input.onchange = () => {
      const list = Array.from(input.files || []);
      if (!list.length) { finish(null); return; }
      const top = String(list[0].webkitRelativePath || '').split('/')[0] || 'folder';
      const files = list.slice(0, MAX_FOLDER_FILES).map((f) => ({
        path: f.webkitRelativePath || top + '/' + f.name, size: f.size, file: f
      }));
      finish({ name: top, files, total: files.reduce((sum, f) => sum + f.size, 0) });
    };
    input.oncancel = () => finish(null);
    input.click();
  });
  if (typeof window.showDirectoryPicker !== 'function' || FORCE_INPUT_PICKERS) return viaInput();
  return window.showDirectoryPicker({ mode: 'read' })
    .then((dir) => walkDirectory(dir))
    .catch((err) => { if (err && err.name === 'AbortError') return null; return viaInput(); });
}

/* ---------------------------------------------------------------------
 * ZIP (stored, no compression): a Blob made of the files themselves
 * ------------------------------------------------------------------- */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();
function crc32Update(crc, bytes) {
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return crc >>> 0;
}
// CRC-32 of a file, read in slices so a huge file never fills the memory.
async function crcOfFile(file, onBytes) {
  const STEP = 4 * 1024 * 1024;
  let crc = 0xFFFFFFFF;
  for (let off = 0; off < file.size; off += STEP) {
    const buf = await file.slice(off, Math.min(file.size, off + STEP)).arrayBuffer();
    crc = crc32Update(crc, new Uint8Array(buf));
    if (onBytes) onBytes(buf.byteLength);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// A classic ZIP of a folder. Every entry sits inside one folder of its own,
// so unpacking never scatters the files.
async function zipFolder(folderName, files, onProgress) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  const prefix = String(folderName || 'game').replace(/[\\/]+/g, '_');
  const total = files.reduce((sum, f) => sum + f.size, 0) || 1;
  const parts = [];
  const central = [];
  let offset = 0;
  let done = 0;
  for (const e of files) {
    const name = enc.encode(prefix + '/' + e.path);
    const crc = await crcOfFile(e.file, (n) => { done += n; if (onProgress) onProgress(done, total); });
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true); head.setUint16(8, 0, true);
    head.setUint16(10, dosTime, true); head.setUint16(12, dosDate, true);
    head.setUint32(14, crc, true); head.setUint32(18, e.size, true); head.setUint32(22, e.size, true);
    head.setUint16(26, name.length, true); head.setUint16(28, 0, true);
    parts.push(head.buffer, name, e.file);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true); cen.setUint16(10, 0, true);
    cen.setUint16(12, dosTime, true); cen.setUint16(14, dosDate, true);
    cen.setUint32(16, crc, true); cen.setUint32(20, e.size, true); cen.setUint32(24, e.size, true);
    cen.setUint16(28, name.length, true); cen.setUint16(30, 0, true); cen.setUint16(32, 0, true); cen.setUint16(34, 0, true); cen.setUint16(36, 0, true);
    cen.setUint32(38, 0, true); cen.setUint32(42, offset, true);
    central.push(cen.buffer, name);
    offset += 30 + name.length + e.size;
  }
  let centralSize = 0;
  central.forEach((p) => { centralSize += p.byteLength; });
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(4, 0, true); end.setUint16(6, 0, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true); end.setUint32(16, offset, true); end.setUint16(20, 0, true);
  return new Blob(parts.concat(central, [end.buffer]), { type: 'application/zip' });
}

/* ---------------------------------------------------------------------
 * Cloud storage helpers
 * ------------------------------------------------------------------- */
// A storage path that is safe on every platform: letters, digits, dot, dash, underscore.
const storageSafe = (name) => String(name || 'file').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'file';

// One-click download: the browser saves the file straight from the cloud.
function triggerDownload(url, name) {
  const a = document.createElement('a');
  a.href = url;
  a.download = name || 'download';
  a.rel = 'noopener';
  a.target = '_blank';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// A small image (already resized to a Blob) -> { url, path }.
async function uploadImage(blob, name) {
  const me = cloud.uid();
  if (!me) throw new Error('Please log in first.');
  return cloud.upload('media/' + me + '/' + uid('img') + '.jpg', blob, { name: name || 'photo.jpg', type: 'image/jpeg', inline: true });
}

// A picked image is { blob, preview, name }; one that is already stored is a URL
// string (or { url, path }). Either way the result is { url, path }.
async function storePendingImage(pending) {
  if (!pending) return null;
  if (typeof pending === 'string') return { url: pending, path: null };
  if (pending.url) return { url: pending.url, path: pending.path || null };
  return uploadImage(pending.blob, pending.name);
}
