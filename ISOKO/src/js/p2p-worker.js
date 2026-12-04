/* =====================================================================
   SokoSkool — transfer worker.

   The byte-moving half of the P2P transfer runs here, off the UI thread:

   * Sender side ("reader"): slices a local file into large chunks with
     File.slice().arrayBuffer() — the whole file is never loaded into RAM —
     puts an 8-byte header (sequence number + length) in front of each one
     and hands it to the main thread, which only does dc.send().
   * Receiver side ("writer"): writes every chunk that arrives straight to
     the disk through a FileSystemWritableFileStream (File System Access API
     or the origin-private file system), so nothing is buffered in RAM. The
     CRC-32 of the file is computed on the way, for the ZIP fallback.

   The same function runs inside a real Web Worker (built from a Blob so the
   app stays a single HTML file). If the browser refuses to start a worker
   it is called on the main thread with a MessageChannel-backed scope and
   behaves identically, with the heavy work still done by the browser's
   own file I/O threads.

   This function must stay self-contained: it is stringified into the worker.
   ===================================================================== */
function p2pWorkerMain(scope) {
  'use strict';
  const MAX_AHEAD = 8;                 // chunks read ahead of the network
  const BATCH_BYTES = 2 * 1024 * 1024; // disk writes are issued in batches of about this size
  const BATCH_COUNT = 64;              // …or this many chunks, whichever comes first
  const FLUSH_MS = 20;                 // …or sooner: write what has arrived after this long
  const HEADER = 8;
  const readers = new Map();
  const writers = new Map();

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
    return table;
  })();
  function crc32(crc, view) {
    for (let i = 0; i < view.length; i++) crc = CRC_TABLE[(crc ^ view[i]) & 0xFF] ^ (crc >>> 8);
    return crc >>> 0;
  }

  function post(msg, transfer) {
    try { scope.postMessage(msg, transfer || []); }
    catch (err) {
      try { scope.postMessage({ ev: 'worker-error', id: msg.id, message: String((err && err.message) || err) }); }
      catch (e) { /* the host is gone */ }
    }
  }

  /* ---------------- sender: chunked file reader ---------------- */
  function startReader(m) {
    const total = m.total != null ? m.total : m.file.size;
    readers.set(m.id, {
      file: m.file, total, offset: m.start || 0, chunk: m.chunkSize, seq: 0,
      ahead: 0, paused: false, stopped: false, pumping: false, done: false
    });
    pumpReader(m.id);
  }

  async function pumpReader(id) {
    const r = readers.get(id);
    if (!r || r.pumping || r.done || r.stopped) return;
    r.pumping = true;
    try {
      while (!r.stopped && r.offset < r.total) {
        if (r.paused || r.ahead >= MAX_AHEAD) break;
        const off = r.offset;
        const end = Math.min(off + r.chunk, r.total);
        const payload = await r.file.slice(off, end).arrayBuffer();
        if (r.stopped) { r.pumping = false; return; }
        const out = new Uint8Array(HEADER + payload.byteLength);
        const head = new DataView(out.buffer);
        head.setUint32(0, r.seq);
        head.setUint32(4, payload.byteLength);
        out.set(new Uint8Array(payload), HEADER);
        const seq = r.seq++;
        r.ahead++;
        r.offset = end;
        post({ ev: 'chunk', id, seq, off, buffer: out.buffer }, [out.buffer]);
      }
      if (!r.stopped && r.offset >= r.total && !r.done) {
        r.done = true;
        readers.delete(id);           // the same id is reused for the next file of a folder
        post({ ev: 'read-done', id, total: r.total });
      }
    } catch (err) {
      post({ ev: 'read-error', id, message: String((err && err.message) || err) });
    }
    r.pumping = false;
  }

  /* ---------------- receiver: direct-to-disk writer ---------------- */
  function openWriter(m) {
    const w = {
      mode: m.mode, mime: m.mime || 'application/octet-stream', handle: m.handle || null, writable: null,
      parts: [], pending: [], pendingBytes: 0, written: 0, wantCrc: !!m.crc, crc: 0xFFFFFFFF,
      chain: Promise.resolve(), timer: null, closed: false, failed: false
    };
    writers.set(m.id, w);
    if (w.mode === 'memory') { post({ ev: 'write-open-ok', id: m.id, mode: 'memory' }); return; }
    Promise.resolve()
      .then(() => w.handle.createWritable({ keepExistingData: false }))
      .then((stream) => { w.writable = stream; post({ ev: 'write-open-ok', id: m.id, mode: w.mode }); })
      .catch((err) => {
        w.failed = true;
        writers.delete(m.id);
        post({ ev: 'write-error', id: m.id, message: 'The file could not be opened for writing: ' + String((err && err.message) || err) });
      });
  }

  function queueWrite(m) {
    const w = writers.get(m.id);
    if (!w || w.closed || w.failed) {
      post({ ev: 'write-error', id: m.id, message: 'Received data for a file that is not open.' });
      return;
    }
    const view = m.start != null && m.len != null ? new Uint8Array(m.buffer, m.start, m.len) : new Uint8Array(m.buffer);
    w.pending.push({ off: m.off, view });
    w.pendingBytes += view.byteLength;
    if (w.pendingBytes >= BATCH_BYTES || w.pending.length >= BATCH_COUNT) flushWriter(m.id);
    else if (!w.timer) w.timer = setTimeout(() => flushWriter(m.id), FLUSH_MS);
  }

  function flushWriter(id) {
    const w = writers.get(id);
    if (!w) return;
    if (w.timer) { clearTimeout(w.timer); w.timer = null; }
    if (!w.pending.length) return;
    const batch = w.pending;
    w.pending = [];
    w.pendingBytes = 0;
    let batchBytes = 0;
    for (const c of batch) batchBytes += c.view.byteLength;
    w.chain = w.chain.then(async () => {
      if (w.failed || w.closed) return;
      try {
        if (w.mode === 'memory') {
          for (const c of batch) w.parts.push(c.view);
        } else {
          // The stream applies the writes in order at the given positions;
          // awaiting the batch together keeps the disk busy without buffering.
          await Promise.all(batch.map((c) => w.writable.write({ type: 'write', position: c.off, data: c.view })));
        }
        if (w.wantCrc) for (const c of batch) w.crc = crc32(w.crc, c.view);
        // Report only what is really on disk. "Complete" is decided from this
        // number, so it must not count chunks that are still waiting.
        w.written += batchBytes;
        post({ ev: 'written', id, bytes: w.written });
      } catch (err) {
        w.failed = true;
        post({ ev: 'write-error', id, message: 'Writing to the disk failed: ' + String((err && err.message) || err) });
      }
    });
  }

  function closeWriter(m) {
    const w = writers.get(m.id);
    if (!w) { post({ ev: 'write-error', id: m.id, message: 'There is nothing to save.' }); return; }
    if (w.pending.length) flushWriter(m.id);        // never lose what is still waiting
    w.chain = w.chain.then(async () => {
      if (w.failed || w.closed) return;
      w.closed = true;
      const crc = w.wantCrc ? (w.crc ^ 0xFFFFFFFF) >>> 0 : 0;
      try {
        if (w.mode === 'memory') {
          post({ ev: 'write-closed', id: m.id, blob: new Blob(w.parts, { type: w.mime }), crc });
          w.parts = [];
        } else {
          await w.writable.close();
          post({ ev: 'write-closed', id: m.id, crc });
        }
      } catch (err) {
        post({ ev: 'write-error', id: m.id, message: 'The file could not be saved: ' + String((err && err.message) || err) });
      }
      writers.delete(m.id);
    });
  }

  function cancelWriter(m) {
    const w = writers.get(m.id);
    if (!w) return;
    w.closed = true;
    if (w.timer) { clearTimeout(w.timer); w.timer = null; }
    w.pending = [];
    w.parts = [];
    w.chain = w.chain.then(async () => {
      try { if (w.writable) await w.writable.abort(); } catch (err) { /* already gone */ }
      writers.delete(m.id);
      post({ ev: 'write-cancelled', id: m.id });
    });
  }

  /* ---------------- message pump ---------------- */
  scope.onmessage = (e) => {
    const m = e.data;
    if (!m || !m.cmd) return;
    switch (m.cmd) {
      case 'ping': post({ ev: 'pong', id: null }); break;
      case 'read-start': startReader(m); break;
      case 'read-ack': {
        const r = readers.get(m.id);
        if (r) { r.ahead = Math.max(0, r.ahead - (m.n || 1)); if (!r.paused) pumpReader(m.id); }
        break;
      }
      case 'read-pause': { const r = readers.get(m.id); if (r) r.paused = true; break; }
      case 'read-resume': { const r = readers.get(m.id); if (r) { r.paused = false; pumpReader(m.id); } break; }
      case 'read-stop': { const r = readers.get(m.id); if (r) r.stopped = true; readers.delete(m.id); break; }
      case 'write-open': openWriter(m); break;
      case 'write': queueWrite(m); break;
      case 'write-close': closeWriter(m); break;
      case 'write-cancel': cancelWriter(m); break;
      default: break;
    }
  };
}
