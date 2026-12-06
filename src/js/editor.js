/* =====================================================================
   SokoSkool — video editor.

   A student picks a video once, then:

     trim     — keep only the part between two handles
     rotate   — turn a sideways phone clip the right way up
     speed    — 0.5× … 2×
     sound    — keep it or mute it
     colour   — brightness / contrast / saturation, plus five presets
     auto     — "Auto edit": the app samples the frames on the device,
                measures how dark, how flat and how sharp the clip is, and
                picks the corrections (plus the sharpest frame as cover).
                Nothing is uploaded to any AI service: the phone does it.
     cover    — the frame a student sees before pressing play

   "Apply" really re-writes the video here in the browser (canvas +
   MediaRecorder), so what goes to the cloud is already the edited clip and
   every other student sees exactly what the owner edited — no metadata to
   interpret later, no second app needed.

   The edited clip can then be finished as a Story or as a Short: the
   footer of the editor offers both, whichever way the student got here.
   ===================================================================== */

let videoEditorState = null;   // { file, dest, edit, poster, duration }
const VIDEO_PRESETS = {
  none:    { label: 'Original', brightness: 100, contrast: 100, saturation: 100 },
  auto:    { label: 'Auto',     brightness: 108, contrast: 108, saturation: 112 },
  warm:    { label: 'Warm',     brightness: 106, contrast: 104, saturation: 118 },
  cool:    { label: 'Cool',     brightness: 102, contrast: 108, saturation: 96 },
  vivid:   { label: 'Vivid',    brightness: 104, contrast: 118, saturation: 140 },
  mono:    { label: 'Mono',     brightness: 104, contrast: 112, saturation: 0 }
};
const EDIT_DEFAULTS = () => ({ start: 0, end: 0, rotate: 0, speed: 1, muted: false, brightness: 100, contrast: 100, saturation: 100, preset: 'none' });

/* ---------------------------------------------------------------------
 * Reading the clip: length, size and a first poster frame
 * ------------------------------------------------------------------- */
function videoMeta(file) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    const done = (value) => { URL.revokeObjectURL(url); v.removeAttribute('src'); resolve(value); };
    v.preload = 'metadata';
    v.muted = true;
    v.playsInline = true;
    v.onloadedmetadata = async () => {
      let duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      // A clip recorded in the browser (webm from MediaRecorder) reports no
      // length at first. Seeking far past the end makes the browser work it
      // out, which keeps the trim handles usable for those files too.
      if (!duration) {
        duration = await new Promise((res) => {
          let settled = false;
          const finish = (value) => { if (!settled) { settled = true; res(value); } };
          const onTime = () => {
            if (Number.isFinite(v.duration) && v.duration > 0) { v.currentTime = 0; finish(v.duration); }
          };
          v.ontimeupdate = onTime;
          v.ondurationchange = onTime;
          setTimeout(() => finish(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0), 2500);
          try { v.currentTime = 1e101; } catch (err) { finish(0); }
        });
      }
      done({ duration, width: v.videoWidth || 0, height: v.videoHeight || 0 });
    };
    v.onerror = () => { URL.revokeObjectURL(url); reject(new Error('This video cannot be read by the browser.')); };
    v.src = url;
  });
}

// Mean brightness (0-255), spread (how flat the picture is) and sharpness of
// the frames, measured in the browser. Used by "Auto edit".
async function analyseVideo(file, samples) {
  const out = { brightness: 128, contrast: 40, sharpness: 0, poster: null, firstGood: 0, lastGood: 0 };
  try {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    await new Promise((res, rej) => {
      v.onloadeddata = () => res();
      v.onerror = () => rej(new Error('unreadable'));
      v.src = url;
    });
    const duration = Number.isFinite(v.duration) ? v.duration : 0;
    const n = Math.max(3, samples || 6);
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 64;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let best = { score: -1, at: 0 };
    const marks = [];
    for (let i = 0; i < n; i++) {
      const at = duration * (i + 0.5) / n;
      await new Promise((res) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; res(); } };
        v.onseeked = done;
        setTimeout(done, 1500);
        try { v.currentTime = Math.min(Math.max(0.01, at), Math.max(0.02, duration - 0.05)); } catch (err) { done(); }
      });
      ctx.drawImage(v, 0, 0, 64, 64);
      let data;
      try { data = ctx.getImageData(0, 0, 64, 64).data; } catch (err) { data = null; }
      if (!data) continue;
      let sum = 0, sum2 = 0, edge = 0;
      for (let p = 0; p < data.length; p += 4) {
        const l = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        sum += l; sum2 += l * l;
      }
      const count = data.length / 4;
      const mean = sum / count;
      const spread = Math.sqrt(Math.max(0, sum2 / count - mean * mean));
      for (let y = 1; y < 63; y++) {
        for (let x = 1; x < 63; x++) {
          const i0 = (y * 64 + x) * 4, i1 = (y * 64 + x + 1) * 4;
          edge += Math.abs(data[i0] - data[i1]);
        }
      }
      marks.push({ at: v.currentTime, mean, spread, edge });
    }
    if (marks.length) {
      const avg = (key) => marks.reduce((a, m) => a + m[key], 0) / marks.length;
      out.brightness = Math.round(avg('mean'));
      out.contrast = Math.round(avg('spread'));
      out.sharpness = Math.round(avg('edge'));
      const bestMark = marks.reduce((a, m) => (m.edge > a.edge ? m : a), marks[0]);
      best = { score: bestMark.edge, at: bestMark.at };
      out.firstGood = marks[0].at;
      out.lastGood = marks[marks.length - 1].at;
    }
    // The sharpest frame becomes the cover.
    if (duration) {
      await new Promise((res) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; res(); } };
        v.onseeked = done;
        setTimeout(done, 1500);
        try { v.currentTime = Math.min(Math.max(0.01, best.at), Math.max(0.02, duration - 0.05)); } catch (err) { done(); }
      });
      canvas.width = Math.min(720, v.videoWidth || 720);
      canvas.height = Math.round(canvas.width * ((v.videoHeight || 1280) / (v.videoWidth || 720)));
      try {
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        out.poster = canvas.toDataURL('image/jpeg', 0.72);
      } catch (err) { out.poster = null; }
    }
    URL.revokeObjectURL(url);
  } catch (err) { /* analysis is a bonus, never a blocker */ }
  return out;
}

// What "Auto edit" decides from the measurement.
function autoEditFor(meta, duration) {
  const edit = EDIT_DEFAULTS();
  edit.end = duration || 0;
  const b = meta.brightness || 128;
  // Lift a dark clip, calm a washed-out one.
  edit.brightness = b < 70 ? 128 : b < 95 ? 114 : b > 190 ? 92 : b > 165 ? 96 : 100;
  // A flat picture gets contrast, an already contrasty one gets a little less.
  const c = meta.contrast || 40;
  edit.contrast = c < 28 ? 118 : c < 40 ? 108 : c > 75 ? 96 : 100;
  // Phone clips usually gain from a touch of colour.
  edit.saturation = 108;
  edit.preset = 'auto';
  return edit;
}

/* ---------------------------------------------------------------------
 * Re-writing the clip in the browser
 * ------------------------------------------------------------------- */
function cssFilterFor(edit) {
  return 'brightness(' + (edit.brightness / 100) + ') contrast(' + (edit.contrast / 100) + ') saturate(' + (edit.saturation / 100) + ')';
}

async function renderEditedVideo(file, edit, onProgress) {
  if (typeof MediaRecorder === 'undefined') throw new Error('This browser cannot edit video here. Use Chrome or Edge.');
  const v = document.createElement('video');
  const url = URL.createObjectURL(file);
  v.muted = true;               // the audio is taken from captureStream, not the speakers
  v.playsInline = true;
  v.preload = 'auto';
  try {
    await new Promise((res, rej) => {
      v.onloadeddata = () => res();
      v.onerror = () => rej(new Error('This video cannot be read by the browser.'));
      v.src = url;
    });
    let duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    if (!duration) {
      duration = await new Promise((res) => {
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; res(value); } };
        v.ontimeupdate = () => { if (Number.isFinite(v.duration) && v.duration > 0) { v.currentTime = 0; finish(v.duration); } };
        setTimeout(() => finish(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0), 2500);
        try { v.currentTime = 1e101; } catch (err) { finish(0); }
      });
    }
    const start = Math.max(0, Math.min(edit.start || 0, duration ? duration - 0.1 : 0));
    const end = edit.end && edit.end > start ? Math.min(edit.end, duration || edit.end) : duration || 0;
    const span = Math.max(0.2, end - start);
    const rotated = ((edit.rotate % 360) + 360) % 360;
    const sideways = rotated === 90 || rotated === 270;
    const srcW = v.videoWidth || 720, srcH = v.videoHeight || 1280;
    // Keep the long side at most 1280 so phones can still decode it later.
    const scale = Math.min(1, 1280 / Math.max(srcW, srcH));
    const drawW = Math.round(srcW * scale), drawH = Math.round(srcH * scale);
    const canvas = document.createElement('canvas');
    canvas.width = sideways ? drawH : drawW;
    canvas.height = sideways ? drawW : drawH;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(30);
    if (!edit.muted) {
      try {
        const audio = v.captureStream ? v.captureStream() : null;
        if (audio) audio.getAudioTracks().forEach((t) => stream.addTrack(t));
      } catch (err) { /* silent clip */ }
    }
    const wanted = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
    const mime = wanted.find((m) => {
      try { return MediaRecorder.isTypeSupported(m); } catch (err) { return false; }
    }) || '';
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 2600000 } : { videoBitsPerSecond: 2600000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const finished = new Promise((res) => { rec.onstop = res; });
    // Go to the in-point before recording starts.
    await new Promise((res) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; res(); } };
      v.onseeked = done;
      setTimeout(done, 1500);
      try { v.currentTime = start; } catch (err) { done(); }
    });
    try { v.playbackRate = Math.min(2, Math.max(0.5, edit.speed || 1)); } catch (err) { /* keep 1× */ }
    let stopped = false;
    const stop = () => { if (!stopped) { stopped = true; try { rec.stop(); } catch (err) {} } };
    const draw = () => {
      if (stopped) return;
      const elapsed = (v.currentTime - start) / Math.max(0.1, edit.speed || 1);
      if (onProgress) { try { onProgress(Math.min(1, elapsed / span)); } catch (err) {} }
      if (v.currentTime >= end - 0.02 || v.ended) { stop(); return; }
      ctx.save();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.filter = cssFilterFor(edit);
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate(rotated * Math.PI / 180);
      ctx.drawImage(v, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();
      requestAnimationFrame(draw);
    };
    rec.start(200);
    draw();
    await v.play().catch(() => { /* the draw loop still copies frames */ });
    const guard = setTimeout(stop, Math.max(4000, (span / Math.max(0.5, edit.speed || 1)) * 1000 + 8000));
    await finished;
    clearTimeout(guard);
    URL.revokeObjectURL(url);
    if (!chunks.length) throw new Error('The clip could not be re-written. Try “Use original”.');
    const type = (mime || 'video/webm').split(';')[0];
    const ext = type === 'video/mp4' ? 'mp4' : 'webm';
    const name = String(file.name || 'video').replace(/\.[^.]+$/, '') + '-edited.' + ext;
    return new File(chunks, name, { type });
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

/* ---------------------------------------------------------------------
 * The editor window
 * ------------------------------------------------------------------- */
async function openVideoEditor(file, dest) {
  let meta;
  try { meta = await videoMeta(file); } catch (err) { toast(err.message, 'error'); return; }
  const edit = EDIT_DEFAULTS();
  edit.end = meta.duration;
  videoEditorState = { file, dest: dest || 'story', edit, meta, measured: null, poster: null };
  const preview = URL.createObjectURL(file);
  const fmt = (n) => {
    const s = Math.max(0, Number(n) || 0);
    return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  };
  openModal({
    title: 'Edit your video',
    size: 'xl',
    body:
      '<form id="video-editor-form" novalidate>' +
        '<div class="vedit">' +
          '<div class="vedit__stage"><video id="ve-preview" src="' + preview + '" playsinline muted loop controls disableremoteplayback></video>' +
            '<span class="vedit__badge" id="ve-badge">' + fmt(meta.duration) + ' · ' + (meta.width || '?') + '×' + (meta.height || '?') + '</span></div>' +
          '<div class="vedit__tools">' +
            '<div class="vedit__row"><span class="vedit__label">Smart</span>' +
              '<button type="button" class="btn btn-primary btn-sm" data-action="ve-auto">' + icon('star') + 'Auto edit</button>' +
              '<span class="small muted" id="ve-auto-note">Fixes a dark or flat clip, picks the cover — done on this device.</span></div>' +
            '<div class="vedit__row"><span class="vedit__label">Look</span><div class="vedit__chips">' +
              Object.keys(VIDEO_PRESETS).map((k) => '<button type="button" class="chip' + (k === 'none' ? ' is-active' : '') + '" data-action="ve-preset" data-preset="' + k + '">' + VIDEO_PRESETS[k].label + '</button>').join('') +
            '</div></div>' +
            '<label class="vedit__slider"><span>Trim start <b id="ve-start-label">0:00</b></span>' +
              '<input type="range" min="0" max="' + Math.max(1, meta.duration) + '" step="0.1" value="0" data-ve="start"></label>' +
            '<label class="vedit__slider"><span>Trim end <b id="ve-end-label">' + fmt(meta.duration) + '</b></span>' +
              '<input type="range" min="0" max="' + Math.max(1, meta.duration) + '" step="0.1" value="' + meta.duration + '" data-ve="end"></label>' +
            '<div class="vedit__grid">' +
              '<label class="vedit__slider"><span>Brightness <b id="ve-brightness-label">100%</b></span><input type="range" min="60" max="160" step="1" value="100" data-ve="brightness"></label>' +
              '<label class="vedit__slider"><span>Contrast <b id="ve-contrast-label">100%</b></span><input type="range" min="60" max="160" step="1" value="100" data-ve="contrast"></label>' +
              '<label class="vedit__slider"><span>Colour <b id="ve-saturation-label">100%</b></span><input type="range" min="0" max="200" step="1" value="100" data-ve="saturation"></label>' +
            '</div>' +
            '<div class="vedit__row"><span class="vedit__label">Video</span>' +
              '<button type="button" class="chip" data-action="ve-rotate">' + icon('edit') + 'Rotate 90°</button>' +
              '<button type="button" class="chip" data-action="ve-speed" data-speed="0.5">0.5×</button>' +
              '<button type="button" class="chip is-active" data-action="ve-speed" data-speed="1">1×</button>' +
              '<button type="button" class="chip" data-action="ve-speed" data-speed="1.5">1.5×</button>' +
              '<button type="button" class="chip" data-action="ve-speed" data-speed="2">2×</button>' +
              '<button type="button" class="chip" data-action="ve-mute">' + icon('sound') + '<span id="ve-mute-label">Sound on</span></button>' +
            '</div>' +
            '<div class="vedit__cover"><span class="vedit__label">Cover</span><img id="ve-cover" alt="" hidden>' +
              '<button type="button" class="chip" data-action="ve-cover">' + icon('image') + 'Use the frame on screen</button></div>' +
            '<div id="ve-progress" hidden><span class="small muted" id="ve-progress-text"></span><div class="tcard__bar"><i id="ve-progress-bar" style="width:0%"></i></div></div>' +
          '</div>' +
        '</div>' +
        '<p class="notice">' + icon('info') + '<span>Editing happens here, in this browser: the clip is re-written with your trim, turn, speed, sound and colour and then uploaded. Pick where it goes: a <b>Story</b> (disappears from the top bar when you delete it) or a <b>Short</b> (stays in the Shorts feed).</span></p>',
    footer: '<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button>' +
      '<button type="button" class="btn btn-outline" data-action="ve-finish" data-dest="story">Post as Story</button>' +
      '<button type="button" class="btn btn-primary" data-action="ve-finish" data-dest="short">Post as Short</button>'
  });
  applyEditorPreview();
  // Measure the clip in the background so "Auto edit" is instant and the
  // cover frame is ready without the student hunting for it.
  analyseVideo(file).then((measured) => {
    if (!videoEditorState || videoEditorState.file !== file) return;
    videoEditorState.measured = measured;
    if (measured.poster) {
      videoEditorState.poster = measured.poster;
      const img = $('#ve-cover');
      if (img) { img.src = measured.poster; img.hidden = false; }
    }
    const note = $('#ve-auto-note');
    if (note) note.textContent = 'Clip is ' + (measured.brightness < 95 ? 'dark' : measured.brightness > 175 ? 'bright' : 'normal') + ' with ' + (measured.contrast < 32 ? 'low' : measured.contrast > 70 ? 'high' : 'normal') + ' contrast — Auto edit is ready.';
  });
}

function applyEditorPreview() {
  const st = videoEditorState;
  if (!st) return;
  const e = st.edit;
  const v = $('#ve-preview');
  if (v) {
    v.style.filter = cssFilterFor(e);
    v.style.transform = 'rotate(' + e.rotate + 'deg)';
    v.muted = true;
    try { v.playbackRate = Math.min(2, Math.max(0.5, e.speed)); } catch (err) { /* ignore */ }
  }
  const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };
  setText('#ve-brightness-label', e.brightness + '%');
  setText('#ve-contrast-label', e.contrast + '%');
  setText('#ve-saturation-label', e.saturation + '%');
  setText('#ve-start-label', fmtClock(e.start));
  setText('#ve-end-label', fmtClock(e.end));
  setText('#ve-mute-label', e.muted ? 'Muted' : 'Sound on');
  const muteBtn = $('[data-action="ve-mute"]');
  if (muteBtn) muteBtn.classList.toggle('is-active', !!e.muted);
  $$('[data-action="ve-speed"]').forEach((b) => b.classList.toggle('is-active', Number(b.dataset.speed) === Number(e.speed)));
  $$('[data-action="ve-preset"]').forEach((b) => b.classList.toggle('is-active', b.dataset.preset === e.preset));
}

function fmtClock(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
}

function editorSetValue(key, value) {
  const st = videoEditorState;
  if (!st) return;
  const e = st.edit;
  if (key === 'start') e.start = Math.min(Number(value), Math.max(0, e.end - 0.5));
  else if (key === 'end') e.end = Math.max(Number(value), e.start + 0.5);
  else if (key === 'brightness' || key === 'contrast' || key === 'saturation') e[key] = Number(value);
  e.preset = 'custom';
  // Keep the picture on the trim handles.
  const v = $('#ve-preview');
  if (v && (key === 'start' || key === 'end')) { try { v.currentTime = key === 'start' ? e.start : Math.max(0, e.end - 0.2); } catch (err) {} }
  applyEditorPreview();
}

function editorPreset(name) {
  const st = videoEditorState;
  if (!st) return;
  const p = VIDEO_PRESETS[name];
  if (!p) return;
  Object.assign(st.edit, { brightness: p.brightness, contrast: p.contrast, saturation: p.saturation, preset: name });
  applyEditorPreview();
}

function editorAutoEdit() {
  const st = videoEditorState;
  if (!st) return;
  const chosen = autoEditFor(st.measured || {}, st.meta.duration);
  chosen.start = st.edit.start;
  chosen.end = st.edit.end || st.meta.duration;
  st.edit = chosen;
  const startEl = $('#video-editor-form [data-ve="start"]');
  const endEl = $('#video-editor-form [data-ve="end"]');
  if (startEl) startEl.value = String(chosen.start);
  if (endEl) endEl.value = String(chosen.end);
  const bright = $('#video-editor-form [data-ve="brightness"]');
  const contrast = $('#video-editor-form [data-ve="contrast"]');
  const sat = $('#video-editor-form [data-ve="saturation"]');
  if (bright) bright.value = String(chosen.brightness);
  if (contrast) contrast.value = String(chosen.contrast);
  if (sat) sat.value = String(chosen.saturation);
  applyEditorPreview();
  const note = $('#ve-auto-note');
  if (note) note.textContent = 'Auto edit applied: brightness ' + chosen.brightness + '%, contrast ' + chosen.contrast + '%, colour ' + chosen.saturation + '%.';
  toast('Auto edit applied.', 'success');
}

function editorRotate() {
  const st = videoEditorState;
  if (!st) return;
  st.edit.rotate = ((st.edit.rotate || 0) + 90) % 360;
  applyEditorPreview();
}

function editorSpeed(speed) {
  const st = videoEditorState;
  if (!st) return;
  st.edit.speed = Number(speed) || 1;
  applyEditorPreview();
}

function editorMute() {
  const st = videoEditorState;
  if (!st) return;
  st.edit.muted = !st.edit.muted;
  const v = $('#ve-preview');
  if (v) v.muted = true;                       // the preview never plays sound
  applyEditorPreview();
}

function editorCover() {
  const st = videoEditorState;
  if (!st) return;
  const v = $('#ve-preview');
  if (!v || !v.videoWidth) return;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(720, v.videoWidth);
    canvas.height = Math.round(canvas.width * (v.videoHeight / v.videoWidth));
    const ctx = canvas.getContext('2d');
    ctx.filter = cssFilterFor(st.edit);
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    st.poster = canvas.toDataURL('image/jpeg', 0.72);
    const img = $('#ve-cover');
    if (img) { img.src = st.poster; img.hidden = false; }
    toast('Cover updated.', 'success');
  } catch (err) { toast('That frame could not be used as a cover.', 'error'); }
}

// Re-write the clip, then hand it to the Story or the Short flow.
async function editorFinish(dest) {
  const st = videoEditorState;
  if (!st) return;
  const target = dest || st.dest || 'story';
  const original = st.file;
  const e = Object.assign({}, st.edit);
  const poster = st.poster;
  const untouched = !e.trimmed && Math.abs(e.start) < 0.05 && (!e.end || Math.abs(e.end - (st.meta.duration || 0)) < 0.1) &&
    !e.rotate && Number(e.speed) === 1 && !e.muted && e.brightness === 100 && e.contrast === 100 && e.saturation === 100;
  const buttons = $$('[data-action="ve-finish"]');
  buttons.forEach((b) => { b.disabled = true; });
  const progress = $('#ve-progress');
  const text = $('#ve-progress-text');
  const bar = $('#ve-progress-bar');
  let file = original;
  if (!untouched) {
    if (progress) progress.hidden = false;
    if (text) text.textContent = 'Writing the edited clip… 0%';
    try {
      file = await renderEditedVideo(original, e, (k) => {
        if (text) text.textContent = 'Writing the edited clip… ' + Math.round(k * 100) + '%';
        if (bar) bar.style.width = Math.round(k * 100) + '%';
      });
    } catch (err) {
      toast(err && err.message ? err.message : 'The edit failed, so the original is used.', 'error');
      file = original;
    }
  }
  const preview = $('#ve-preview');
  if (preview && preview.src) URL.revokeObjectURL(preview.src);
  videoEditorState = null;
  closeModal();
  if (target === 'story') finishAsStory(file, poster);
  else finishAsShort(file, poster);
}

// Hand the (edited) clip to the existing story window, already filled in.
function finishAsStory(file, poster) {
  openStoryUpload();
  pendingStoryMedia = { kind: 'video', file };
  const video = $('#story-video-preview');
  const ph = $('#story-photo-placeholder');
  const btn = $('#story-submit');
  if (video) {
    if (video.dataset.objUrl) URL.revokeObjectURL(video.dataset.objUrl);
    video.dataset.objUrl = URL.createObjectURL(file);
    if (poster) video.poster = poster;
    video.src = video.dataset.objUrl;
    video.hidden = false;
    const p = video.play();
    if (p && p.catch) p.catch(() => {});
  }
  if (ph) ph.hidden = true;
  if (btn) btn.disabled = false;
  toast('Edited clip ready — tap “Share story”.', 'success');
}

function finishAsShort(file, poster) {
  openShortUpload();
  pendingShort = { file, poster: poster || null };
  const video = $('#short-video-preview');
  const ph = $('#short-video-placeholder');
  const btn = $('#short-submit');
  if (video) {
    if (video.dataset.objUrl) URL.revokeObjectURL(video.dataset.objUrl);
    video.dataset.objUrl = URL.createObjectURL(file);
    if (poster) video.poster = poster;
    video.src = video.dataset.objUrl;
    video.hidden = false;
    const p = video.play();
    if (p && p.catch) p.catch(() => {});
  }
  if (ph) ph.hidden = true;
  if (btn) btn.disabled = false;
  toast('Edited clip ready — add a caption and post.', 'success');
}

/* ---------------------------------------------------------------------
 * Wiring: buttons and sliders of the editor
 * ------------------------------------------------------------------- */
Object.assign(actions, {
  've-auto': () => editorAutoEdit(),
  've-rotate': () => editorRotate(),
  've-mute': () => editorMute(),
  've-cover': () => editorCover(),
  've-preset': (el) => editorPreset(el.dataset.preset),
  've-speed': (el) => editorSpeed(el.dataset.speed),
  've-finish': (el) => editorFinish(el.dataset.dest)
});
