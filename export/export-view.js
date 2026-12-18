// The Companion's Gallery view (#gallery; #dvr before):
//   - the gallery: every recording on the fpvOS receiver's card, read over
//     its USB network (receiver-http.js: kestrel-gnd's web server, the VRX
//     Pro), with its thumbnail, or in a folder; deleted from the card one by
//     one or a selection at a time;
//   - one clicked opens at once from the receiver (its index and the pictures
//     shown read by ranges, played in software) while it is copied to this
//     computer behind the editor; once copied, played and exported from the
//     copy;
//   - the editor: played with its HUD over it (a unified recording's
//     overlay track, overlay.js; for one from before, the receiver's own
//     renderer from the sidecar, hud.js; decoded in software, soft-player.js,
//     where the browser cannot play it), its details (the JSON track's
//     header, the gyro, saved as .gcsv or CSV), trimmed, HUD on or off, and exported:
//     re-encoded with WebCodecs (pipeline.js, in a worker) and saved on this
//     computer.
// Self-contained: the shared page has only its card and <div id="dvr">.
import { readRecording } from './mp4-demux.js';
import { TelemetryReader, telemetryName } from './telemetry.js';
import { Hud } from './hud.js';
import { capabilities, defaultBitrate, exportName, hasWebCodecs, hudSource } from './pipeline.js';
import { OverlayReader } from './overlay.js';
import { readGpmf, gcsv } from './gpmf.js';
import { readHeader, readMeta, readingsCsv, headerFacts } from './meta.js';
import { TRACK_LABEL } from './tracks.js';
import { copyToComputer, forgetCopies } from './copies.js';
import { SoftPlayer } from './soft-player.js';
import { filmstrip } from './filmstrip.js';
import { listHttp, HttpFile, DEFAULT_HOST, deleteHttp, thumbUrl } from './receiver-http.js';

// The receiver's web server (?dvrHost= for another, as the browser check's)
const HTTP_HOST = new URLSearchParams(location.search).get('dvrHost') || DEFAULT_HOST;

const root = document.getElementById('gallery');
const $ = (id) => document.getElementById(id);
const fetchAsset = async (f) => {
  const r = await fetch(new URL(`./hud/${f}`, import.meta.url));
  if (!r.ok) throw new Error(`Cannot load the HUD's ${f} (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
};

// A recording: {name, size, video: File|null, telemetry: File|null, hasTelemetry,
//   remote: {video, telemetry}: HttpFile|null, rec, error, caps,
//   recording (being written), durationS (the receiver's list's),
//   edit: {hud, bf, startUs, endUs, touched (the HUD switched by hand)},
//   header (the JSON track's), gyro (readGpmf's, for the details)}
const state = {
  screen: 'list',   // 'list', 'copy' or 'edit'
  recordings: [],
  source: null,     // 'receiver' or 'files'
  sourceName: '',
  looked: false,    // the receiver was looked for (once on showing, then Refresh)
  noCard: false,    // the receiver said it has no card in it
  space: null,      // the receiver's card: {free, total} bytes, where it says
  selecting: false, // select mode: checkboxes, one delete for them all
  selected: new Set(),
  deleting: false,
  listing: false,
  listError: null,
  copying: null,    // AbortController of the opening in progress (HUD data, index)
  background: null, // the recording open being copied here: {r, ctl, done, started, slow, error}
  current: null,    // the recording open in the editor
  previewHud: null,
  soft: null,       // the software player, where the <video> could not play the recording
  settingsText: null,
  exporting: false,
  worker: null,
  last: null,       // the last export: {ok, message, blob}
};

function html() {
  root.innerHTML = `
  <a class="view-back" href="#" id="dvr-back-home">← fpvOS Companion</a>
  <a class="view-back" href="#gallery" id="dvr-back-list" hidden>← All recordings</a>

  <section class="panel" id="dvr-list-panel">
    <div class="panel-head"><h1>Gallery</h1><span id="export-source" class="note"></span></div>
    <div id="export-unsupported" class="notice" hidden></div>
    <div id="export-receiver" class="note"></div>
    <div class="flash-row dvr-sources">
      <button id="export-refresh">Refresh list</button>
      <button id="export-folder">Open a folder</button>
      <button id="export-files" class="link">Pick files</button>
      <input id="export-files-input" type="file" accept=".mp4,.jsonl,video/mp4" multiple hidden>
      <input id="export-folder-input" type="file" webkitdirectory multiple hidden>
    </div>
    <div class="dvr-bar" id="dvr-bar" hidden>
      <span id="dvr-space" class="note" hidden></span>
      <span class="dvr-bar-actions">
        <button id="dvr-select" class="link">Select</button>
        <button id="dvr-delete-selected" class="danger" hidden disabled>Delete</button>
        <button id="dvr-select-done" class="link" hidden>Cancel</button>
      </span>
    </div>
    <div id="dvr-delete-note" class="note" role="status"></div>
    <div class="dvr-grid" id="export-list"></div>
  </section>

  <section class="panel dvr-copy" id="dvr-copy-panel" hidden>
    <h2 id="dvr-copy-name"></h2>
    <p class="note" id="dvr-copy-how">Copying it from the receiver to this computer, to play and export it here.</p>
    <div class="dvr-copy-figure"><span id="dvr-copy-percent">0%</span><span id="dvr-copy-time" class="note"></span></div>
    <div class="track"><div class="bar" id="dvr-copy-bar"></div></div>
    <div class="dvr-foot"><span id="dvr-copy-note" class="note"></span><button id="dvr-copy-cancel">Cancel</button></div>
  </section>

  <section class="panel" id="dvr-edit-panel" hidden>
    <div class="dvr-item-head"><h2 id="export-name"></h2><div id="export-facts" class="note"></div></div>
    <div class="dvr-edit-body"><div class="dvr-edit-main">
    <div class="export-stage">
      <video id="export-video" playsinline muted></video>
      <canvas id="export-soft" hidden></canvas>
      <canvas id="export-overlay"></canvas>
    </div>
    <div class="dvr-transport">
      <button type="button" id="dvr-play" class="dvr-play" aria-label="Play"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="i-play" d="M8 5.5v13l11-6.5z"/><path class="i-pause" d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg></button>
      <div class="dvr-timeline" id="dvr-timeline">
        <div class="dvr-tl-track"><canvas id="dvr-tl-strip"></canvas></div>
        <div class="dvr-tl-dim" id="dvr-tl-dim-start"></div><div class="dvr-tl-dim" id="dvr-tl-dim-end"></div>
        <div class="dvr-tl-kept" id="dvr-range-kept"></div>
        <div class="dvr-tl-at" id="dvr-range-at"></div>
        <button type="button" class="dvr-tl-handle" id="dvr-handle-start" data-edge="start" role="slider" aria-label="Trim start"></button>
        <button type="button" class="dvr-tl-handle" id="dvr-handle-end" data-edge="end" role="slider" aria-label="Trim end"></button>
      </div>
      <span class="dvr-time" id="dvr-time">0:00.0 / 0:00.0</span>
    </div>
    <div class="dvr-trim-row">
      <label class="dvr-trim-point">Start <input id="dvr-start" type="number" min="0" step="0.1" inputmode="decimal" aria-label="Start, in seconds"></label>
      <label class="dvr-trim-point">End <input id="dvr-end" type="number" min="0" step="0.1" inputmode="decimal" aria-label="End, in seconds"></label>
      <span class="note" id="dvr-kept"></span>
      <button type="button" id="dvr-trim-reset" class="link">Reset</button>
    </div>
    <div id="export-preview-note" class="note"></div>
    <div id="dvr-bg-copy" class="dvr-bg-copy" role="status" hidden><span class="note"></span><div class="track"><div class="bar"></div></div></div>
    </div><div class="dvr-edit-side">
    <div class="dvr-sheet">
      <div class="dvr-rows">
        <div class="dvr-row" id="dvr-hud-row">
          <div class="dvr-row-text"><b>HUD</b><small id="dvr-hud-sub">The flight data, drawn in as the goggles show it</small></div>
          <button type="button" class="switch" role="switch" id="dvr-hud" aria-checked="false" aria-label="Draw the HUD"><span></span></button>
        </div>
        <div class="dvr-row" title="Betaflight's own OSD, drawn as the receiver draws it when SHOW BETAFLIGHT OSD is on">
          <div class="dvr-row-text"><b>Betaflight OSD</b><small>Over the HUD, as the receiver shows it</small></div>
          <button type="button" class="switch" role="switch" id="export-bf" aria-checked="false" aria-label="Betaflight OSD"><span></span></button>
        </div>
        <div class="dvr-row dvr-row-stack">
          <div class="dvr-row-text"><b>Format</b></div>
          <div class="segmented dvr-seg" role="radiogroup" aria-label="Format" id="export-codec">
            <button type="button" role="radio" data-value="avc" aria-checked="true">H.264<small>Plays everywhere</small></button>
            <button type="button" role="radio" data-value="hevc" aria-checked="false">H.265<small>Smaller file</small></button>
          </div>
        </div>
        <div class="dvr-row dvr-row-stack">
          <div class="dvr-row-text"><b>Quality</b></div>
          <div class="segmented dvr-seg" role="radiogroup" aria-label="Quality" id="export-quality">
            <button type="button" role="radio" data-value="0.6" aria-checked="false">Compact</button>
            <button type="button" role="radio" data-value="1" aria-checked="true">Original</button>
            <button type="button" role="radio" data-value="1.6" aria-checked="false">High</button>
          </div>
        </div>
        <div class="dvr-row">
          <div class="dvr-row-text"><b>Receiver settings</b><small id="export-settings-name">Default layout</small></div>
          <button type="button" id="export-settings" class="pill">Choose…</button>
          <input id="export-settings-input" type="file" hidden>
        </div>
      </div>
    </div>
    <div class="dvr-sheet dvr-details" id="dvr-details" hidden>
      <div class="dvr-rows">
        <div class="dvr-row dvr-row-stack" id="dvr-facts-row"><div class="dvr-row-text"><b>Recording</b><dl id="dvr-facts" class="dvr-facts"></dl>
          <details id="dvr-settings-text" hidden><summary>Receiver settings</summary><pre></pre></details></div></div>
        <div class="dvr-row dvr-row-stack" id="dvr-gyro-row" hidden>
          <div class="dvr-row-text"><b>Gyro</b><small id="dvr-gyro"></small></div>
          <div class="dvr-data-buttons"><button type="button" id="dvr-gcsv" class="pill">Save .gcsv</button></div>
        </div>
        <div class="dvr-row dvr-row-stack" id="dvr-readings-row" hidden>
          <div class="dvr-row-text"><b>Flight data</b><small id="dvr-readings">The recorded readings, a column each</small></div>
          <div class="dvr-data-buttons"><button type="button" id="dvr-csv" class="pill">Save CSV</button></div>
        </div>
      </div>
    </div>
    <div id="export-result" hidden></div>
    <div class="dvr-foot">
      <button id="export-cancel" class="link" hidden>Cancel</button>
      <button id="export-go" class="solid dvr-export-go"><span class="dvr-go-main" id="export-go-main">Export</span><span class="dvr-go-sub" id="export-go-sub"></span></button>
    </div>
    </div></div>
  </section>`;
}

const esc = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pad = (n) => String(n).padStart(2, '0');
const duration = (us) => { const s = Math.round(us / 1e6); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };
const clock = (us) => { const t = us / 1e6; return `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`; };
const size = (b) => b == null ? '' : b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`;
const seconds = (s) => s >= 90 ? `${Math.floor(s / 60)} min ${pad(Math.round(s % 60))} s` : `${Math.max(0, Math.round(s))} s`;
// fpvOS_20261214_143000.mp4 -> 2026-12-14 14:30:00
function when(name) {
  const m = /^fpvOS_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(name);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : '';
}
const EXPORTED = /-(hud|cut|copy)(-[A-Za-z0-9]{6})?\.mp4$/;   // this page's (and the receiver's) exports
// Why a recording cannot be opened, or ''.
function problem(r) {
  const rec = r.rec;
  return r.error || (rec?.fragmented && 'Not finished (the receiver lost power while recording): put the card back in the receiver once, it repairs unfinished recordings when it starts.')
    || (rec && !((rec.width === 1920 && rec.height === 1080) || (rec.width === 1280 && rec.height === 720)) && 'Only 720p and 1080p recordings can be exported.')
    || '';
}
const trimmed = (r) => !!r.rec && (r.edit.startUs > 0 || r.edit.endUs < r.rec.durationUs);
const outName = (r) => exportName(r.name, { withHud: r.edit.hud, trimmed: trimmed(r) });
const keptUs = (r) => r.rec ? Math.max(0, Math.min(r.edit.endUs, r.rec.durationUs) - r.edit.startUs) : 0;
// The switches and segmented buttons (role="switch" / "radio" buttons).
const isOn = (id) => $(id).getAttribute('aria-checked') === 'true';
function setSwitch(id, on, disabled = false) { $(id).setAttribute('aria-checked', String(!!on)); $(id).disabled = disabled; }
const segValue = (id) => $(id).querySelector('[aria-checked="true"]:not([hidden])')?.dataset.value
  ?? $(id).querySelector('button:not([hidden])')?.dataset.value ?? '';
function setSeg(id, value) {
  for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === value));
}
const codecChoice = () => segValue('export-codec');
const qualityChoice = () => Number(segValue('export-quality'));

// -------------------------------------------------------------- screens --
function screen(name) {
  state.screen = name;
  $('dvr-list-panel').hidden = name !== 'list';
  $('dvr-copy-panel').hidden = name !== 'copy';
  $('dvr-edit-panel').hidden = name !== 'edit';
  $('dvr-back-home').hidden = name !== 'list';
  $('dvr-back-list').hidden = name === 'list';
  if (name !== 'edit') pausePreview();
  if (name === 'list') { renderReceiver(); renderList(); }
}
function toList() {
  if (state.exporting) return;
  state.copying?.abort();
  screen('list');
}
// What a recording is read from: its copy here, else (while it is copied)
// the receiver, by ranges.
const media = (r) => r.video || (state.background?.r === r ? r.remote.video : null);
const copied = (r) => !!r.video;

// ----------------------------------------------------------------- list --
function collect(files, source) {
  const byName = new Map(files.map((f) => [f.name, f]));
  const out = [];
  for (const f of files) {
    if (!/\.mp4$/i.test(f.name) || f.name.startsWith('.') || EXPORTED.test(f.name)) continue;
    const t = byName.get(telemetryName(f.name)) || null;
    out.push(item({ name: f.name, size: f.size, video: f, telemetry: t, hasTelemetry: !!t }));
  }
  out.sort((a, b) => b.name.localeCompare(a.name));
  show(out, 'files', source);
}
function item(r) {
  return { remote: null, rec: null, error: '', caps: null, recording: false, durationS: 0, header: undefined, gyro: undefined,
    edit: { hud: r.hasTelemetry, bf: false, startUs: 0, endUs: Infinity, touched: false }, ...r };
}
// Where its HUD comes from: 'overlay' (the unified recording's track),
// 'telemetry' (the sidecar, a recording from before), or null.
const hudOf = (r) => hudSource(r.rec, r.hasTelemetry ? (r.telemetry || r.remote?.telemetry || true) : null);
// Its index read: the HUD on by default where it has one.
function indexed(r) {
  if (!r.rec || r.rec.fragmented) return;
  r.edit.endUs = Math.min(r.edit.endUs, r.rec.durationUs);
  if (!r.edit.touched) r.edit.hud = !!hudOf(r);
}
function show(recordings, kind, source) {
  state.copying?.abort();
  stopBackground();
  // a recording read before keeps what was learnt of it (its index)
  const before = new Map(state.recordings.map((r) => [r.name, r]));
  for (const r of recordings) {
    const was = before.get(r.name);
    if (was?.rec && was.size === r.size && !r.rec) { r.rec = was.rec; r.edit.endUs = was.edit.endUs; }
  }
  state.selected = new Set([...state.selected].filter((n) => recordings.some((r) => r.name === n)));
  if (kind !== 'receiver') { state.selecting = false; state.selected.clear(); state.space = null; }
  state.recordings = recordings;
  state.source = kind;
  state.sourceName = source;
  state.current = null;
  screen('list');
  readIndexes(recordings);
}
// Each recording's length and format, from its index (on the receiver too:
// a few reads of its end).
async function readIndexes(list) {
  for (const r of list) {
    if (state.recordings !== list) return;
    if (r.rec || r.error || r.recording) continue;
    // a recording being copied or opened goes first: wait for it
    while (state.copying) await new Promise((ok) => setTimeout(ok, 200));
    try { r.rec = await readRecording(r.video ?? r.remote.video); } catch (e) { r.error = e.message; }
    indexed(r);
    if (state.recordings === list && state.screen === 'list') renderList();
  }
}
function renderList() {
  $('export-source').textContent = state.sourceName;
  const grid = $('export-list');
  const receiver = state.source === 'receiver' && state.recordings.some((r) => r.remote);
  renderBar(receiver);
  grid.textContent = '';
  grid.hidden = !state.source;
  if (state.source && !state.recordings.length) {
    grid.innerHTML = `<p class="note">${state.source === 'receiver' && state.noCard ? 'No card in the receiver.'
      : state.source === 'receiver' ? 'No recordings on the receiver\'s card.'
      : 'No recordings here: fpvOS receivers save them as fpvOS_&lt;date&gt;_&lt;time&gt;.mp4.'}</p>`;
  }
  for (const r of state.recordings) grid.append(card(r, receiver));
  thumbs.pump();
}
// One recording's card: thumbnail, when, length, format, size, HUD; a click
// opens it (in select mode, selects it).
function card(r, receiver) {
  const el = document.createElement('article');
  el.className = 'dvr-card';
  el.dataset.name = r.name;
  const bad = problem(r);
  el.dataset.bad = String(!!bad);
  el.dataset.recording = String(r.recording);
  const selectable = receiver && !!r.remote && !r.recording;
  const chosen = state.selected.has(r.name);
  el.dataset.selected = String(chosen);
  const fps = r.rec && !r.rec.fragmented ? Math.round(r.rec.count * 1e6 / r.rec.durationUs) : 0;
  const length = r.rec ? (r.rec.fragmented ? 'unfinished' : duration(r.rec.durationUs)) : r.durationS ? duration(r.durationS * 1e6) : r.error ? '—' : '…';
  const format = fps ? `${r.rec.height}p${fps} ${r.rec.codec === 'hevc' ? 'H.265' : 'H.264'}` : '';
  el.innerHTML = `
    <div class="dvr-thumb"><span class="dvr-badges">${r.recording ? '<span class="dvr-badge rec">Recording</span>' : ''}${r.hasTelemetry || r.rec?.tracks?.overlay ? '<span class="dvr-badge">HUD</span>' : ''}${r.rec?.tracks?.gpmf ? '<span class="dvr-badge gyro" title="Gyro data: Gyroflow-ready">Gyro</span>' : ''}</span>
      <span class="dvr-length">${esc(length)}</span></div>
    <div class="dvr-info">
      <b>${esc(when(r.name) || r.name)}</b>
      <small>${[format, size(r.size), r.remote && r.video ? 'copied here' : ''].filter(Boolean).map(esc).join(' · ')}</small>
      ${bad ? `<small class="export-bad">${esc(bad)}</small>` : ''}
    </div>`;
  if (r.remote && !r.recording) {
    const url = thumbUrl(r.remote.video.host, r.name), job = thumbs.jobs.get(url);
    if (job?.state === 'waiting' && !thumbs.queue.includes(job)) thumbs.queue.push(job);
    thumbs.attach(el.querySelector('.dvr-thumb'), url);
  }
  if (state.selecting && selectable) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'dvr-check';
    box.checked = chosen;
    box.setAttribute('aria-label', `Select ${r.name}`);
    box.addEventListener('click', (e) => { e.stopPropagation(); toggle(r); });
    el.append(box);
  } else if (selectable && !state.selecting) {
    const del = document.createElement('button');
    del.className = 'dvr-trash';
    del.title = `Delete ${r.name} from the receiver`;
    del.setAttribute('aria-label', del.title);
    del.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4zm-3 6h12l-1 12H7z"/></svg>';
    del.disabled = state.deleting || !!state.copying;
    del.addEventListener('click', (e) => { e.stopPropagation(); deleteRecordings([r]); });
    el.append(del);
  }
  el.tabIndex = 0;
  el.title = r.recording ? 'Being recorded: it opens once the recording stops' : bad || (state.selecting ? `Select ${r.name}` : `Open ${r.name}`);
  const act = () => {
    if (state.selecting) { if (selectable) toggle(r); return; }
    if (!r.recording) openRecording(r);
  };
  el.addEventListener('click', act);
  el.addEventListener('keydown', (e) => { if (e.target === el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); act(); } });
  return el;
}
function toggle(r) {
  if (state.selected.has(r.name)) state.selected.delete(r.name); else state.selected.add(r.name);
  renderList();
}
// Above the gallery: the card's space, Select / Delete N / Cancel.
function renderBar(receiver) {
  const sp = state.space;
  $('dvr-bar').hidden = !state.source;
  $('dvr-space').hidden = !(receiver && sp);
  if (sp) $('dvr-space').textContent = `${size(sp.free)} free of ${size(sp.total)}`;
  const can = receiver && state.recordings.some((r) => r.remote && !r.recording);
  $('dvr-select').hidden = !can || state.selecting;
  $('dvr-select').disabled = state.deleting;
  $('dvr-select-done').hidden = !state.selecting;
  $('dvr-select-done').disabled = state.deleting;
  const picked = state.recordings.filter((r) => state.selected.has(r.name));
  $('dvr-delete-selected').hidden = !state.selecting;
  $('dvr-delete-selected').disabled = !picked.length || state.deleting;
  $('dvr-delete-selected').textContent = picked.length
    ? `Delete ${picked.length} recording${picked.length > 1 ? 's' : ''} (${size(picked.reduce((n, r) => n + r.size, 0))})` : 'Delete';
}

// Thumbnails from the receiver (kestrel-gnd makes them on demand: 202 until
// one is ready, which an <img> sees as an error), a few at a time so a full
// card does not crowd the link; each asked again a second later.
const thumbs = {
  inFlight: 0,
  max: 3,
  jobs: new Map(),   // url -> {url, box, tries, state: 'waiting'|'loading'|'later'|'ready'|'none', img}
  queue: [],
  // box: where the picture goes (the card drawn last for it)
  attach(box, url) {
    let job = this.jobs.get(url);
    if (!job) { job = { url, tries: 0, state: 'waiting', img: null }; this.jobs.set(url, job); this.queue.push(job); }
    job.box = box;
    box.dataset.thumb = job.state === 'ready' ? 'ready' : job.state === 'none' ? 'none' : 'waiting';
    if (job.state === 'ready') box.prepend(job.img.cloneNode());
  },
  pump() {
    while (this.inFlight < this.max && this.queue.length) {
      const job = this.queue.shift();
      if (!job.box?.isConnected) { job.state = 'waiting'; continue; }   // asked again when drawn again
      this.load(job);
    }
  },
  load(job) {
    job.state = 'loading';
    this.inFlight++;
    const img = new Image();
    img.alt = '';
    img.decoding = 'async';
    img.onload = () => {
      this.inFlight--;
      job.state = 'ready'; job.img = img;
      if (job.box?.isConnected) { job.box.dataset.thumb = 'ready'; job.box.prepend(img.cloneNode()); }
      this.pump();
    };
    // 202 (being made) or not there: asked again a second later, up to 30 times
    img.onerror = () => {
      this.inFlight--;
      if (++job.tries >= 30) {
        job.state = 'none';
        if (job.box) job.box.dataset.thumb = 'none';
      } else {
        job.state = 'later';
        setTimeout(() => { job.state = 'waiting'; this.queue.push(job); this.pump(); }, 1000);
      }
      this.pump();
    };
    img.src = job.tries ? `${job.url}?try=${job.tries}` : job.url;
  },
  // a recording gone: its picture forgotten
  forget(url) { this.jobs.delete(url); },
};

// The page's own confirmation (app.js's #ask dialog), or the browser's.
// A dialog's answer: its returnValue the moment it closes (call it right after
// showModal). Not its close event: that comes a moment later, so one from an
// earlier showing can arrive once the dialog is open again (a question asked
// right after another was answered) and be taken for this one's answer, and
// this one's answer then goes nowhere. The open attribute's removal is seen
// before anything else runs.
function dialogAnswer(d) {
  return new Promise((resolve) => {
    const seen = new MutationObserver(() => {
      if (d.open) return;
      seen.disconnect();
      resolve(d.returnValue);
    });
    seen.observe(d, { attributes: true, attributeFilter: ['open'] });
  });
}

// (the page's own questions are asked in this dialog too, app.js: one at a
// time, a second waits for the first to be answered)
async function confirmIt(title, text, okLabel) {
  const d = document.getElementById('ask');
  if (!d?.showModal) return window.confirm(text);
  while (d.open) await dialogAnswer(d);
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-ok').textContent = okLabel;
  d.returnValue = '';
  d.showModal();
  return dialogAnswer(d).then((v) => v === 'ok');
}

// Recordings deleted from the receiver's card, after one confirmation, one
// after another; the first that fails stops it, saying why.
async function deleteRecordings(list) {
  // (not while the list is being read again: what it shows is about to change)
  if (state.deleting || state.copying || state.listing || !list.length) return false;
  const total = list.reduce((n, r) => n + r.size, 0);
  const one = list.length === 1;
  const ok = await confirmIt(one ? 'Delete this recording?' : `Delete ${list.length} recordings?`,
    one ? `Delete ${list[0].name} (${size(total)}) from the receiver? This can't be undone.`
      : `Delete ${list.length} recordings (${size(total)}) from the receiver? This can't be undone.`,
    'Delete');
  if (!ok) return false;
  state.deleting = true;
  const note = $('dvr-delete-note');
  let gone = 0, failed = null;
  renderList();
  for (const r of list) {
    note.textContent = one ? `Deleting ${r.name}…` : `Deleting ${gone + 1} of ${list.length}: ${r.name}…`;
    if (state.background?.r === r) stopBackground();
    try {
      await deleteHttp(r.remote.video.host, r.name);
    } catch (e) {
      // gone already is as good as deleted
      if (!/not on the card/.test(e.message)) { failed = `${r.name} was not deleted: ${e.message}.`; break; }
    }
    gone++;
    state.recordings = state.recordings.filter((x) => x !== r);
    thumbs.forget(thumbUrl(r.remote.video.host, r.name));
    state.selected.delete(r.name);
    if (state.current === r) state.current = null;
    renderList();
  }
  state.deleting = false;
  // the list is a new one after each delete: the recordings left are read on
  // (their length and format), which the reading of the list before gave up
  if (gone) readIndexes(state.recordings);
  if (!state.selected.size) state.selecting = false;
  note.textContent = failed ? (gone ? `${gone} deleted. ${failed}` : failed) : `${gone === 1 ? '1 recording' : `${gone} recordings`} deleted.`;
  note.dataset.state = failed ? 'failed' : '';
  renderList();
  refreshSpace();
  return !failed;
}
// The card's space again, after a delete (the gallery is left as it is).
async function refreshSpace() {
  const net = await listHttp(HTTP_HOST);
  if (net) state.space = net.free !== null && net.total ? { free: net.free, total: net.total } : null;
  if (state.screen === 'list') renderBar(state.source === 'receiver');
}

async function openFolder() {
  if ('showDirectoryPicker' in window) {
    let dir;
    try { dir = await window.showDirectoryPicker({ id: 'fpvos-dvr', mode: 'read' }); } catch { return; }
    const files = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file' && (/\.mp4$/i.test(name) || /\.telemetry\.jsonl$/.test(name))) files.push(await handle.getFile());
    }
    collect(files, dir.name);
  } else $('export-folder-input').click();
}

// The receiver's card, over its USB network: looked for when this view first
// shows, again with Refresh. The first answer after an idle spell can take
// some seconds (receiver-http.js).
function renderReceiver() {
  const where = HTTP_HOST.replace(/^https?:\/\//, '');
  $('export-receiver').textContent = state.listing ? `Looking for the receiver on its USB network (${where})…`
    : state.source === 'receiver' && state.noCard ? 'The receiver has no card in it: put its microSD card in to record, and press Refresh.'
    : state.source === 'receiver' ? 'The receiver\'s card, over its USB network. Click a recording to open it.'
    : state.listError ? state.listError
    : state.looked && !state.source ? `No receiver answered at ${where}. Plug in an fpvOS receiver whose USB is also a network (the Ascent VRX Pro) and press Refresh, or open a folder (its card in this computer, or a copy).`
    : 'Open a folder: the receiver\'s card in this computer, or a copy.';
  $('export-refresh').disabled = state.listing || !!state.copying || state.deleting;
}
async function listReceiver() {
  if (state.listing || state.exporting || state.copying || state.deleting) return;
  state.listing = true; state.listError = null; state.looked = true;
  $('dvr-delete-note').textContent = '';
  renderReceiver();
  try {
    const net = await listHttp(HTTP_HOST);
    if (!net) {
      // nothing there: the recordings listed before from it go, the copies stay
      if (state.source === 'receiver') {
        const kept = state.recordings.filter((r) => r.video);
        for (const r of kept) r.remote = null;
        if (kept.length) show(kept, 'receiver', 'Copied from the receiver');
        else { state.recordings = []; state.source = null; state.sourceName = ''; renderList(); }
      }
      return;
    }
    const out = net.recordings.filter((f) => !EXPORTED.test(f.name)).map((f) => item({
      name: f.name, size: f.size, video: null, telemetry: null, hasTelemetry: f.telemetry > 0,
      recording: f.recording, durationS: f.duration,
      remote: { video: new HttpFile(net.host, f),
        telemetry: f.telemetry > 0 ? new HttpFile(net.host, { name: telemetryName(f.name), size: f.telemetry, mtime: f.mtime }) : null } }));
    out.sort((a, b) => b.name.localeCompare(a.name));
    state.space = net.free !== null && net.total ? { free: net.free, total: net.total } : null;
    state.noCard = !net.card;
    state.listing = false;
    show(out, 'receiver', net.card ? 'On the receiver · USB network' : 'The receiver · USB network');
  } catch (e) {
    state.listError = `The receiver's recordings were not read (${e.message}).`;
  } finally {
    state.listing = false;
    renderReceiver();
  }
}

// ------------------------------------------------------------------ copy --
// A recording clicked: its HUD data copied from the receiver first (small;
// the HUD is drawn from it) and its index read by ranges, then the editor at
// once, the recording copied to this computer behind it (startCopy). One
// copy is kept at a time.
async function openRecording(r) {
  if (!r || r.recording || state.copying || state.exporting || state.deleting || problem(r)) return false;
  if (!r.video && state.background?.r !== r) {
    stopBackground();
    const ctl = state.copying = new AbortController();
    for (const o of state.recordings) if (o.remote && o !== r) o.video = o.telemetry = null;
    await forgetCopies([]);
    screen('copy');
    $('dvr-copy-name').textContent = r.name;
    // a read the receiver is slow to finish, said while it is asked again
    for (const f of [r.remote.video, r.remote.telemetry]) if (f) f.log = () => { $('dvr-copy-note').textContent = 'The receiver is slow to answer: asking again…'; };
    $('dvr-copy-note').textContent = '';
    $('dvr-copy-bar').dataset.state = '';
    const total = r.remote.telemetry?.size ?? 0;
    const started = Date.now();
    const progress = (done) => {
      const f = total ? done / total : 0, s = (Date.now() - started) / 1000;
      $('dvr-copy-bar').style.width = `${(f * 100).toFixed(1)}%`;
      $('dvr-copy-percent').textContent = `${Math.floor(f * 100)}%`;
      $('dvr-copy-time').textContent = [`${seconds(s)} elapsed`, total ? `${size(done)} of ${size(total)} of HUD data` : 'reading its index'].join(' · ');
    };
    progress(0);
    try {
      r.telemetry = r.remote.telemetry ? await copyToComputer(r.remote.telemetry, { signal: ctl.signal, onProgress: progress }) : null;
      if (!r.rec && !r.error) {
        try { r.rec = await readRecording(r.remote.video); indexed(r); } catch (e) { r.error = e.message; }
      }
    } catch (e) {
      const canceled = ctl.signal.aborted;
      state.copying = null;
      if (canceled) { if (state.screen === 'copy') screen('list'); return false; }
      $('dvr-copy-bar').dataset.state = 'failed';
      $('dvr-copy-note').textContent = `Not copied: ${e.message}`;
      $('dvr-copy-cancel').textContent = 'Back to the list';
      return false;
    }
    state.copying = null;
    if (!problem(r)) startCopy(r);
  }
  screen('edit');
  await edit(r);
  return true;
}

// The recording open, copied to this computer behind the editor: its
// progress under the preview; once copied, played and exported from the copy
// (toLocal). Stopped by another recording opened, the list read again, or a
// cancel; a copy that fails is said, the editor going on from the receiver.
function startCopy(r) {
  const ctl = new AbortController();
  const bg = state.background = { r, ctl, done: 0, started: Date.now(), slow: false, error: '' };
  r.remote.video.log = () => { bg.slow = true; renderCopy(); };
  renderCopy();
  copyToComputer(r.remote.video, { signal: ctl.signal, onProgress: (d) => { bg.done = d; bg.slow = false; renderCopy(); } })
    .then((file) => {
      if (state.background !== bg) return;
      state.background = null;
      r.video = file;
      renderCopy();
      if (state.current === r && state.screen === 'edit') toLocal(r);
    }, (e) => {
      if (state.background !== bg) return;
      if (ctl.signal.aborted) { state.background = null; renderCopy(); return; }
      bg.error = e.message;
      renderCopy();
    });
}
function stopBackground() {
  const bg = state.background;
  state.background = null;
  bg?.ctl.abort();
  if (bg && state.current === bg.r) renderCopy();
}
// The copy's line under the preview (hidden once copied).
function renderCopy() {
  const r = state.current, bg = state.background, el = $('dvr-bg-copy');
  if (!el) return;
  el.hidden = !r || !bg || bg.r !== r;
  if (el.hidden) { if (!state.exporting) $('export-go-sub').textContent = ''; return; }
  const f = bg.done / r.size, s = (Date.now() - bg.started) / 1000;
  el.querySelector('.bar').style.width = `${(f * 100).toFixed(1)}%`;
  el.querySelector('.bar').dataset.state = bg.error ? 'failed' : '';
  el.querySelector('span').textContent = bg.error ? `Not copied to this computer: ${bg.error}. It still plays from the receiver.`
    : [`Copying to this computer: ${Math.floor(f * 100)}%`, `${size(bg.done)} of ${size(r.size)}`,
      s > 1 && bg.done ? `${size(bg.done / s)}/s` : '', f > 0.02 && s > 1 ? `about ${seconds(s / f - s)} left` : '',
      bg.slow ? 'the receiver is slow to answer: asking again' : ''].filter(Boolean).join(' · ');
  if (!state.exporting) {
    $('export-go').disabled = true;
    $('export-go-sub').textContent = bg.error ? 'Needs the copy' : `Once copied (${Math.floor(f * 100)}%)`;
  }
}
// Copied: the preview from the copy (the browser's own player), where it was,
// the filmstrip and the gyro, and the export.
async function toLocal(r) {
  const at = previewTime(), was = state.soft ? state.soft.paused : true;
  stopSoft();
  const token = ++previewToken;
  startPreview(r, token, at, !was);
  renderStrip(r);
  renderDetails(r, token);
  await renderExport(r, token);
}

// ------------------------------------------------------------------ edit --
let previewToken = 0;
async function edit(r) {
  state.current = r;
  $('export-name').textContent = r.name;
  $('export-result').hidden = true;
  renderGo();
  const video = $('export-video'), canvas = $('export-overlay');
  video.pause();
  if (video.src) URL.revokeObjectURL(video.src);
  video.removeAttribute('src');
  stopSoft();
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
  const token = ++previewToken;
  if (!r.rec && !r.error) {
    try { r.rec = await readRecording(media(r)); indexed(r); } catch (e) { r.error = e.message; }
  }
  if (token !== previewToken) return;
  renderCopy();
  const rec = r.rec;
  $('export-facts').textContent = [when(r.name), rec ? `${rec.width}×${rec.height}, ${duration(rec.durationUs)}` : '', size(r.size)]
    .filter(Boolean).join(' · ');
  renderSwitches(r);
  renderTrim();
  const bad = problem(r);
  $('export-preview-note').textContent = bad || (!hudOf(r) ? (r.rec?.tracks ? 'This recording has no HUD track: it is exported without the HUD.'
    : 'No HUD data beside this recording: it is exported without the HUD.') : '');
  $('export-go').disabled = true;
  renderDetails(r, token);
  if (bad) return;
  startPreview(r, token);
  renderStrip(r);
  await renderExport(r, token);
}

function renderSwitches(r) {
  const busy = !!state.exporting, source = hudOf(r), overlay = source === 'overlay';
  setSwitch('dvr-hud', r.edit.hud, busy || !source);
  $('dvr-hud-sub').textContent = overlay ? 'Recorded as the goggles drew it, drawn in'
    : source ? 'The flight data, drawn in as the goggles show it'
    : r.rec?.tracks ? 'No HUD: the receiver recorded none with it' : `No HUD data: ${telemetryName(r.name)} is not beside it`;
  // a recorded overlay is pixels: what it shows was chosen on the receiver
  setSwitch('export-bf', overlay ? false : r.edit.bf, busy || !r.edit.hud || overlay);
  $('export-bf').closest('.dvr-row').hidden = overlay;
  $('export-settings').closest('.dvr-row').hidden = overlay;
  for (const id of ['export-codec', 'export-quality']) for (const b of $(id).querySelectorAll('button')) b.disabled = busy;
  for (const id of ['export-settings', 'dvr-start', 'dvr-end', 'dvr-handle-start', 'dvr-handle-end', 'dvr-trim-reset']) $(id).disabled = busy;
}

// The details: the JSON track's header (build, start, receiver, air unit,
// settings), the gyro (Gyroflow-ready, .gcsv), the readings (CSV).
async function renderDetails(r, token) {
  const tracks = r.rec?.tracks;
  $('dvr-details').hidden = !tracks || !(tracks.meta || tracks.gpmf);
  if ($('dvr-details').hidden) return;
  if (tracks.meta && r.header === undefined) r.header = await readHeader(media(r), tracks.meta);
  // the gyro is a sample every second all through the file: read from the copy
  if (tracks.gpmf && r.gyro === undefined && copied(r)) r.gyro = await readGpmf(r.video, tracks.gpmf).catch((e) => ({ error: e.message }));
  if (token !== previewToken) return;
  const facts = headerFacts(r.header);
  $('dvr-facts').innerHTML = facts.length ? facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')
    : `<dd>${tracks.meta ? 'No header in its metadata track' : 'No metadata track'}</dd>`;
  const settings = typeof r.header?.settings === 'string' ? r.header.settings : '';
  $('dvr-settings-text').hidden = !settings;
  $('dvr-settings-text').querySelector('pre').textContent = settings;
  $('dvr-gyro-row').hidden = !tracks.gpmf;
  const g = r.gyro?.streams?.GYRO;
  if (tracks.gpmf) {
    const rate = g && g.count > 1 ? Math.round((g.count - 1) / ((g.t[g.count - 1] - g.t[0]) / 1e6)) : 0;
    $('dvr-gyro').textContent = !copied(r) && r.gyro === undefined ? 'Read once the recording is copied to this computer.'
      : r.gyro?.error ? `Unreadable: ${r.gyro.error}`
      : g ? `${g.count.toLocaleString('en-US')} samples at ${rate} Hz${r.gyro.streams.ACCL ? ', with the accelerometer' : ''}. This MP4 is Gyroflow-ready: open it in Gyroflow as it is, or save the gyro as a .gcsv.`
      : 'No gyroscope stream in it.';
    $('dvr-gcsv').disabled = !g;
  }
  $('dvr-readings-row').hidden = !tracks.meta;
}
const stem = (name) => name.replace(/\.mp4$/i, '');
function saveText(text, name, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
// The gyro as Gyroflow's .gcsv; the readings as CSV. Returned as text (the browser check).
async function gyroCsv(r) {
  r.gyro ??= await readGpmf(media(r), r.rec.tracks.gpmf);
  r.header ??= r.rec.tracks.meta ? await readHeader(media(r), r.rec.tracks.meta) : null;
  return gcsv(r.gyro, r.header, { videoName: r.name });
}
async function readingsText(r) {
  return readingsCsv((await readMeta(media(r), r.rec.tracks.meta)).readings);
}
function renderTrim() {
  const r = state.current, rec = r?.rec;
  if (!rec) return;
  const d = rec.durationUs;
  $('dvr-start').max = $('dvr-end').max = (d / 1e6).toFixed(1);
  $('dvr-start').value = (r.edit.startUs / 1e6).toFixed(1);
  $('dvr-end').value = (Math.min(r.edit.endUs, d) / 1e6).toFixed(1);
  const a = r.edit.startUs / d * 100, b = Math.min(r.edit.endUs, d) / d * 100;
  $('dvr-range-kept').style.left = `${a}%`;
  $('dvr-range-kept').style.width = `${b - a}%`;
  $('dvr-tl-dim-start').style.width = `${a}%`;
  $('dvr-tl-dim-end').style.left = `${b}%`;
  $('dvr-handle-start').style.left = `${a}%`;
  $('dvr-handle-end').style.left = `${b}%`;
  for (const [id, us] of [['dvr-handle-start', r.edit.startUs], ['dvr-handle-end', Math.min(r.edit.endUs, d)]]) {
    $(id).setAttribute('aria-valuemin', '0');
    $(id).setAttribute('aria-valuemax', (d / 1e6).toFixed(1));
    $(id).setAttribute('aria-valuenow', (us / 1e6).toFixed(1));
    $(id).setAttribute('aria-valuetext', clock(us));
  }
  $('dvr-kept').textContent = trimmed(r) ? `Keeps ${clock(keptUs(r))} of ${clock(d)}` : `The whole recording, ${clock(d)}`;
  $('dvr-trim-reset').disabled = !!state.exporting;
  $('dvr-trim-reset').hidden = !trimmed(r);
  $('export-go').title = `Saves ${outName(r)}`;
  renderTransport();
}
function setTrimUs(r, startUs, endUs) {
  const d = r.rec.durationUs, picture = d / r.rec.count;
  startUs = Math.max(0, Math.min(startUs || 0, d - picture));
  endUs = Math.max(startUs + picture, Math.min(endUs || d, d));
  r.edit.startUs = Math.round(startUs);
  r.edit.endUs = Math.round(endUs);
  if (state.soft && r === state.current) state.soft.endUs = r.edit.endUs;
  if (r === state.current) renderTrim();
}

function settingsFor(r) {
  let text = state.settingsText || '';
  if (r.edit.bf) text = `${text.replace(/^bf_osd:.*$/m, '')}\nbf_osd: 1\n`;
  else if (state.settingsText === null) return null;
  return text;
}

// at: where to show (seconds; the trim's start when not said); play: playing from there.
async function startPreview(r, token, at = null, play = false) {
  const video = $('export-video'), canvas = $('export-overlay');
  const rec = r.rec;
  canvas.width = rec.width;
  canvas.height = rec.height;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  canvas.hidden = !r.edit.hud;
  let tr = null, ov = null;
  if (r.edit.hud && hudOf(r) === 'overlay') ov = new OverlayReader(media(r), rec.tracks.overlay);
  else if (r.edit.hud) {
    try {
      state.previewHud = state.previewHud || await Hud.load(fetchAsset);
      await state.previewHud.start(rec.width, rec.height, { settings: settingsFor(r) });
    } catch (e) {
      $('export-preview-note').textContent = `The HUD cannot be drawn: ${e.message}`;
      return;
    }
    tr = await new TelemetryReader(r.telemetry).open().catch((e) => {
      $('export-preview-note').textContent = `HUD data unreadable: ${e.message}`;
      return null;
    });
    if (!tr) return;
  }
  if (token !== previewToken) return;
  const hud = state.previewHud;
  const from = at ?? r.edit.startUs / 1e6;
  let busy = false, wanted = null, drawnOnce = false;
  const soft = () => state.soft?.token === token ? state.soft : null;
  // The HUD of the picture shown, drawn for its time (requestVideoFrameCallback
  // gives the picture's own media time; timeupdate where there is none).
  const draw = async (t0) => {
    if (token !== previewToken) return;
    renderTransport(t0);
    // playing past the trim's end: stop there (the software player stops itself)
    if (!soft() && !video.paused && t0 * 1e6 >= r.edit.endUs) { video.pause(); video.currentTime = r.edit.endUs / 1e6; }
    if (!tr && !ov) return;
    if (busy) { wanted = t0; return; }
    busy = true;
    try {
      for (let t = t0; t !== null; t = wanted, wanted = null) {
        const us = Math.max(0, Math.round(t * 1e6));
        if (ov) {
          // the recorded layers, composited (drawn again only when they change)
          const at = ov.state.version;
          await ov.at(us);
          if (token !== previewToken) return;
          if (at !== ov.state.version || !drawnOnce) {
            ctx.clearRect(0, 0, rec.width, rec.height);
            ov.state.draw(ctx);
            drawnOnce = true;
          }
          continue;
        }
        hud.sample(await tr.at(us));
        const px = hud.frame(us);
        if (token !== previewToken) return;
        if (px) ctx.putImageData(new ImageData(new Uint8ClampedArray(px), rec.width, rec.height), 0, 0);
      }
    } finally { busy = false; }
  };
  // Not copied yet: played in software from the receiver (the browser's
  // player takes a file or a URL, and the receiver's is another origin's,
  // plain HTTP), its pictures read by ranges ahead of the copy.
  if (!copied(r)) {
    if (rec.codec !== 'hevc') { $('export-preview-note').textContent = 'This H.264 recording plays here once it is copied to this computer.'; return; }
    playInSoftware(r, token, from, draw);
    return;
  }
  video.src = URL.createObjectURL(r.video);
  if ('requestVideoFrameCallback' in video) {
    const onFrame = (_now, meta) => {
      if (token !== previewToken) return;
      draw(meta.mediaTime);
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }
  video.ontimeupdate = () => draw(video.currentTime);
  video.onpause = video.onplaying = () => renderTransport();
  video.onseeked = () => { if (video.paused) draw(video.currentTime); };
  video.onplay = () => {
    const t = video.currentTime * 1e6;
    if (t < r.edit.startUs || t >= r.edit.endUs - 1e4) video.currentTime = r.edit.startUs / 1e6;
  };
  // The browser's decoder refused it (macOS: any damaged H.265 picture, and
  // it stops for good): played in software from there.
  video.onerror = () => {
    if (token !== previewToken || soft()) return;
    playInSoftware(r, token, video.currentTime || r.edit.startUs / 1e6, draw);
  };
  video.onloadeddata = () => {
    video.currentTime = from;
    draw(video.currentTime);
    if (play) video.play().catch(() => {});
  };
}

// The preview decoded in software (soft-player.js), drawing on its canvas
// with the same HUD; its own play button and position bar.
async function playInSoftware(r, token, atSeconds, draw) {
  const video = $('export-video'), rec = r.rec;
  video.pause();
  video.hidden = true;
  const canvas = $('export-soft');
  canvas.width = rec.width;
  canvas.height = rec.height;
  canvas.hidden = false;
  const fail = (why) => {
    if (token !== previewToken) return;
    stopSoft();
    $('export-preview-note').textContent = `This browser cannot play this recording here, not even in software (${why}); exporting may still work.`;
  };
  if (rec.codec !== 'hevc') { fail('only H.265 is decoded in software'); return; }
  const player = new SoftPlayer(canvas, {
    onFrame: (us) => { if (token === previewToken) draw(us / 1e6); },
    onState: () => renderTransport(),
    onError: (why) => fail(why),
  });
  player.token = token;
  player.endUs = r.edit.endUs;
  state.soft = player;
  try { await player.open(media(r)); } catch { return; }
  if (token !== previewToken) return;
  player.seek(atSeconds);
  renderTransport();
}
function stopSoft() {
  state.soft?.destroy();
  state.soft = null;
  $('export-soft').hidden = true;
  $('export-video').hidden = false;
}
// The timeline's filmstrip: thumbnails of the recording along it, as many
// as fit at its height (16:9), made once a recording and width (kept on the
// recording: the HUD switched or the trim moved does not make them again).
let stopStrip = null;
function renderStrip(r) {
  const canvas = $('dvr-tl-strip'), box = canvas.getBoundingClientRect();
  if (!box.width || !r.rec) return;
  // drawn from the copy (a picture every few seconds all through the file)
  if (!copied(r)) { stopStrip?.(); canvas.width = canvas.width; return; }
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(box.width * dpr), h = Math.round(box.height * dpr);
  if (r.strip?.width === w && r.strip?.height === h) {
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(r.strip, 0, 0);
    return;
  }
  stopStrip?.();
  const strip = r.strip = Object.assign(document.createElement('canvas'), { width: w, height: h });
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d'), sctx = strip.getContext('2d');
  const tile = h * 16 / 9, count = Math.max(1, Math.ceil(w / tile));
  stopStrip = filmstrip(r.video, r.rec.durationUs, count, (i, picture) => {
    const x = Math.round(i * w / count), tw = Math.round((i + 1) * w / count) - x;
    // the picture's middle, filling its tile
    const pw = picture.videoWidth || picture.displayWidth, ph = picture.videoHeight || picture.displayHeight;
    const s = Math.max(tw / pw, h / ph), sw = tw / s, sh = h / s;
    sctx.drawImage(picture, (pw - sw) / 2, (ph - sh) / 2, sw, sh, x, 0, tw, h);
    if (state.current === r) ctx.drawImage(strip, x, 0, tw, h, x, 0, tw, h);
  });
}

// The transport: play/pause, the playhead on the timeline, the time.
function renderTransport(at) {
  const r = state.current, p = state.soft, video = $('export-video');
  if (!r?.rec) return;
  const d = r.rec.durationUs, us = at !== undefined ? at * 1e6 : previewTime() * 1e6;
  const paused = p ? p.paused : video.paused;
  $('dvr-play').dataset.playing = String(!paused);
  $('dvr-play').setAttribute('aria-label', paused ? 'Play' : 'Pause');
  $('dvr-range-at').style.left = `${Math.max(0, Math.min(100, us / d * 100))}%`;
  $('dvr-time').textContent = `${clock(Math.max(0, us))} / ${clock(d)}`;
}
// Shows the picture at a time (seconds), whichever plays it.
function seekPreview(s) {
  if (state.soft) state.soft.seek(s);
  else if ($('export-video').src) $('export-video').currentTime = s;
  renderTransport(s);
}
function togglePlay() {
  const r = state.current, p = state.soft, video = $('export-video');
  if (!r?.rec || state.exporting) return;
  const at = previewTime() * 1e6, outside = at < r.edit.startUs || at >= r.edit.endUs - 1e4;
  if (p) {
    if (!p.paused) { p.pause(); return; }
    if (outside) p.seek(r.edit.startUs / 1e6);
    p.play();
  } else if (video.src) {
    if (!video.paused) { video.pause(); return; }
    if (outside) video.currentTime = r.edit.startUs / 1e6;
    video.play().catch(() => {});
  }
}
// The timeline: dragging a handle moves that end of the trim and shows its
// picture; anywhere else moves the playhead (inside the part kept).
function timeline() {
  const bar = $('dvr-timeline');
  const usAt = (x) => {
    const box = bar.getBoundingClientRect(), d = state.current.rec.durationUs;
    return Math.max(0, Math.min(1, (x - box.left) / box.width)) * d;
  };
  let drag = null;
  const move = (e) => {
    const r = state.current;
    if (!drag || !r?.rec) return;
    const us = usAt(e.clientX);
    if (drag === 'start') { setTrimUs(r, us, r.edit.endUs); seekPreview(r.edit.startUs / 1e6); }
    else if (drag === 'end') { setTrimUs(r, r.edit.startUs, us); seekPreview(Math.max(r.edit.startUs, r.edit.endUs - r.rec.durationUs / r.rec.count) / 1e6); }
    else seekPreview(Math.max(r.edit.startUs, Math.min(us, r.edit.endUs)) / 1e6);
  };
  bar.addEventListener('pointerdown', (e) => {
    const r = state.current;
    if (!r?.rec || state.exporting || e.button !== 0) return;
    drag = e.target.closest('.dvr-tl-handle')?.dataset.edge ?? 'head';
    bar.dataset.drag = drag;
    try { bar.setPointerCapture(e.pointerId); } catch { /* a synthetic event */ }
    pausePreview();
    e.preventDefault();
    move(e);
  });
  bar.addEventListener('pointermove', move);
  const end = () => { drag = null; delete bar.dataset.drag; };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  // the handles by keyboard: a picture a press, a second with Shift
  for (const id of ['dvr-handle-start', 'dvr-handle-end']) {
    $(id).addEventListener('keydown', (e) => {
      const r = state.current, step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
      if (!r?.rec || !step) return;
      e.preventDefault();
      const by = step * (e.shiftKey ? 1e6 : r.rec.durationUs / r.rec.count);
      if (id === 'dvr-handle-start') { setTrimUs(r, r.edit.startUs + by, r.edit.endUs); seekPreview(r.edit.startUs / 1e6); }
      else { setTrimUs(r, r.edit.startUs, r.edit.endUs + by); seekPreview(Math.max(r.edit.startUs, r.edit.endUs - r.rec.durationUs / r.rec.count) / 1e6); }
    });
  }
}
// The time shown, and pausing, whichever plays it.
const previewTime = () => (state.soft ? state.soft.currentTime : $('export-video').currentTime);
function pausePreview() {
  $('export-video').pause();
  state.soft?.pause();
}

// ---------------------------------------------------------------- export --
// What this browser can encode the recording to.
async function renderExport(r, token) {
  r.caps ??= await capabilities(r.rec);
  if (token !== previewToken) return;
  const codec = $('export-codec');
  for (const b of codec.querySelectorAll('button')) b.hidden = !r.caps.encoders[b.dataset.value];
  if (!codec.querySelector('[aria-checked="true"]:not([hidden])')) setSeg('export-codec', codec.querySelector('button:not([hidden])')?.dataset.value);
  const formats = codec.querySelectorAll('button:not([hidden])').length;
  const why = !videoHere() ? noWebCodecs('export')
    : !r.caps.decode && r.rec.codec !== 'hevc' ? 'This browser cannot decode this recording\'s H.264 video.'
    : !formats ? 'This browser cannot encode H.264 or H.265 video.' : '';
  if (why) $('export-preview-note').textContent = why;
  $('export-go').disabled = !!why || state.exporting || !copied(r);
  renderCopy();
}

async function exportCurrent({ toMemory = false, decode = 'auto' } = {}) {
  const r = state.current;
  if (!r?.caps || state.exporting || !copied(r)) return null;
  const codec = codecChoice();
  const encoder = { ...r.caps.encoders[codec], bitrate: Math.round(defaultBitrate(r.rec, codec) * qualityChoice()) };
  const name = outName(r);
  let handle = null;
  if ('showSaveFilePicker' in window && !toMemory) {
    try {
      handle = await window.showSaveFilePicker({ id: 'fpvos-export', suggestedName: name,
        types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
    } catch { return null; }
  }
  state.exporting = true;
  pausePreview();
  $('export-go').disabled = true;
  renderSwitches(r);
  $('dvr-back-list').hidden = true;
  $('export-cancel').hidden = false;
  renderGo(0, 'Starting…');
  $('export-result').hidden = true;
  const started = Date.now();
  let decoder = '';
  const worker = state.worker = new Worker(new URL('./export-worker.js', import.meta.url), { type: 'module' });
  const res = await new Promise((resolve) => {
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') {
        const s = (Date.now() - started) / 1000;
        renderGo(data.fraction, data.fraction > 0.02 && s > 1 ? `About ${seconds(s / data.fraction - s)} left` : 'Estimating time left…');
      } else if (data.type === 'decoder') decoder = data.kind;
      else if (data.type === 'done') resolve({ ok: true, ...data });
      else if (data.type === 'error') resolve({ ok: false, message: data.message });
    };
    worker.onerror = (e) => resolve({ ok: false, message: e.message || 'the export stopped' });
    worker.postMessage({ type: 'export', id: r.name, video: r.video, telemetry: r.telemetry, handle, codec, encoder,
      withHud: r.edit.hud, hudSource: r.edit.hud ? hudOf(r) : null, settings: r.edit.hud && hudOf(r) === 'telemetry' ? settingsFor(r) : null,
      startUs: trimmed(r) ? r.edit.startUs : 0, endUs: trimmed(r) ? r.edit.endUs : Infinity, decode });
  });
  worker.terminate();
  state.worker = null;
  state.exporting = false;
  renderSwitches(r);
  $('export-go').disabled = false;
  $('dvr-back-list').hidden = false;
  $('export-cancel').hidden = true;
  renderGo();
  const result = $('export-result');
  result.hidden = false;
  result.dataset.ok = String(res.ok);
  const message = res.ok
    ? `Exported ${name}: ${size(res.bytes)}, ${res.pictures} pictures in ${res.seconds.toFixed(1)} s (${(keptUs(r) / 1e6 / res.seconds).toFixed(1)}× real time${res.decoder === 'software' ? ', decoded in software' : ''})${handle ? ', saved.' : '.'}`
    : /canceled/i.test(res.message) ? 'Export canceled.' : `Export failed: ${res.message}`;
  result.textContent = message;
  // the data tracks: kept in the copy, or left out and why
  const t = res.ok && res.tracks;
  if (t && (t.kept.length || t.dropped.length)) {
    const p = document.createElement('small');
    p.className = 'export-tracks';
    p.textContent = [t.kept.length ? `Kept in it: ${t.kept.map((k) => TRACK_LABEL[k]).join(', ')}${t.kept.includes('gpmf') ? ' (Gyroflow-ready)' : ''}.` : '',
      ...t.dropped.map((d) => `${TRACK_LABEL[d.kind][0].toUpperCase()}${TRACK_LABEL[d.kind].slice(1)} not kept: ${d.why}.`)].filter(Boolean).join(' ');
    result.append(p);
  }
  if (res.ok && res.blob) {
    const a = document.createElement('a');
    // one export held at a time: the one before is let go (a long recording each)
    if (saveUrl) URL.revokeObjectURL(saveUrl);
    saveUrl = a.href = URL.createObjectURL(res.blob);
    a.download = name;
    a.textContent = `Save ${name}`;
    a.className = 'export-save';
    result.append(' ', a);
    if (!toMemory) a.click();
  }
  state.last = { ok: res.ok, message, blob: res.blob || null, decoder: res.decoder || null, seconds: res.seconds, pictures: res.pictures, tracks: res.tracks || null };
  return state.last;
}

// The desktop app (desktop/, FPVOS_DESKTOP from its shim) shows this page in
// the system's webview: WKWebView, WebView2, or on Linux WebKitGTK. WebKitGTK's
// WebCodecs rests on the system's GStreamer: no encoder without
// gstreamer1.0-plugins-bad, and on Ubuntu 22.04's 2.50 configuring one hangs
// the page. So on Linux video is Chrome's, opened beside the app.
function inDesktopApp() { return !!globalThis.FPVOS_DESKTOP; }
function videoHere() { return hasWebCodecs() && !(inDesktopApp() && globalThis.FPVOS_DESKTOP.os === 'linux'); }
function noWebCodecs(what) {
  return inDesktopApp()
    ? `The app's window cannot ${what} video here: open the Companion in Chrome for that.`
    : `This browser has no WebCodecs, which the Gallery needs to ${what} video: use a recent Chrome, Edge or Safari on a computer.`;
}

// The Export button, which is the export's progress too: filled to the
// fraction done, the percentage over the time left; Export when idle.
function renderGo(fraction, sub) {
  const go = $('export-go'), busy = fraction !== undefined;
  go.dataset.busy = String(busy);
  go.style.setProperty('--done', busy ? `${(fraction * 100).toFixed(1)}%` : '0%');
  $('export-go-main').textContent = busy ? `${Math.floor(fraction * 100)}%` : 'Export';
  $('export-go-sub').textContent = busy ? sub : '';
  go.setAttribute('aria-label', busy ? `Exporting: ${Math.floor(fraction * 100)}%, ${sub}` : 'Export');
}

// ------------------------------------------------------------------ init --
function init() {
  html();
  const why = !videoHere() ? noWebCodecs('play and export') : '';
  $('export-unsupported').hidden = !why;
  $('export-unsupported').textContent = why;
  if (why && inDesktopApp()) {
    // the app's shim sends a web link to the system browser
    const a = document.createElement('a');
    a.href = location.href; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = 'Open this page in your browser';
    $('export-unsupported').append(' ', a);
  }
  $('dvr-back-list').addEventListener('click', (e) => { e.preventDefault(); toList(); });
  $('export-folder').addEventListener('click', openFolder);
  $('export-files').addEventListener('click', () => $('export-files-input').click());
  $('export-files-input').addEventListener('change', (e) => collect([...e.target.files], 'Picked files'));
  $('export-folder-input').addEventListener('change', (e) => collect([...e.target.files], 'Folder'));
  $('export-refresh').addEventListener('click', () => listReceiver());
  $('dvr-select').addEventListener('click', () => { state.selecting = true; state.selected.clear(); $('dvr-delete-note').textContent = ''; renderList(); });
  $('dvr-select-done').addEventListener('click', () => { state.selecting = false; state.selected.clear(); renderList(); });
  $('dvr-delete-selected').addEventListener('click', () => deleteRecordings(state.recordings.filter((r) => state.selected.has(r.name))));
  $('dvr-copy-cancel').addEventListener('click', () => { $('dvr-copy-cancel').textContent = 'Cancel'; toList(); });
  const cur = () => state.current;
  $('dvr-hud').addEventListener('click', () => { cur().edit.hud = !cur().edit.hud; cur().edit.touched = true; edit(cur()); });
  $('dvr-gcsv').addEventListener('click', async () => saveText(await gyroCsv(cur()), `${stem(cur().name)}.gcsv`, 'text/csv'));
  $('dvr-csv').addEventListener('click', async () => saveText(await readingsText(cur()), `${stem(cur().name)}-data.csv`, 'text/csv'));
  $('export-bf').addEventListener('click', () => { cur().edit.bf = !cur().edit.bf; edit(cur()); });
  for (const id of ['export-codec', 'export-quality']) {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || b.disabled) return;
      setSeg(id, b.dataset.value);
      if (cur()) renderTrim();
    });
  }
  $('dvr-play').addEventListener('click', togglePlay);
  timeline();
  // the filmstrip made again for a new width (a resized window)
  let resized = 0;
  new ResizeObserver(() => {
    clearTimeout(resized);
    resized = setTimeout(() => { if (state.screen === 'edit' && state.current?.rec) renderStrip(state.current); }, 250);
  }).observe($('dvr-timeline'));
  // Space plays and pauses (not while typing in a field)
  root.addEventListener('keydown', (e) => {
    if (e.key !== ' ' || state.screen !== 'edit' || e.target.closest('input, select, textarea, button')) return;
    e.preventDefault();
    togglePlay();
  });
  $('dvr-start').addEventListener('change', (e) => setTrimUs(cur(), Number(e.target.value) * 1e6, cur().edit.endUs));
  $('dvr-end').addEventListener('change', (e) => setTrimUs(cur(), cur().edit.startUs, Number(e.target.value) * 1e6));
  $('dvr-trim-reset').addEventListener('click', () => setTrimUs(cur(), 0, cur().rec.durationUs));
  $('export-settings').addEventListener('click', () => $('export-settings-input').click());
  $('export-settings-input').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    state.settingsText = await f.text();
    $('export-settings-name').textContent = f.name;
    if (cur()) edit(cur());
  });
  $('export-go').addEventListener('click', () => exportCurrent());
  $('export-cancel').addEventListener('click', () => state.worker?.postMessage({ type: 'cancel' }));
  screen('list');
}

let saveUrl = null;   // the last export's link (exportCurrent)

// The unit unplugged (app.js says so): what was listed from its card is not
// the next unit's. Its recordings go from the list (copies made here stay),
// and the card is read again when the Gallery next shows.
let unitGone = false;
window.addEventListener('fpvos-unit-gone', () => { unitGone = true; });
function forgetReceiver() {
  unitGone = false;
  stopBackground();
  state.looked = false;
  if (state.source !== 'receiver') return;
  const kept = state.recordings.filter((r) => r.video);
  for (const r of kept) r.remote = null;
  state.selected.clear(); state.selecting = false; state.space = null;
  if (kept.length) show(kept, 'receiver', 'Copied from the receiver');
  else { state.recordings = []; state.source = null; state.sourceName = ''; state.current = null; renderList(); }
}

// (the page's own reload onto a newer release waits for these, index.html)
window.fpvosGalleryAtWork = () => !!(state.exporting || state.copying || state.background || state.deleting);

// Built when the view first shows (app.js shows and hides main > [data-view]);
// coming back to it shows the list.
let built = false;
const shown = () => {
  if (root.hidden) return;
  if (!built) { built = true; init(); } else if (!state.exporting && !state.copying) screen('list');
  if (unitGone && !state.exporting && !state.copying && !state.deleting && !state.listing) forgetReceiver();
  renderReceiver();
  if (!state.looked) listReceiver();
};
new MutationObserver(shown).observe(root, { attributes: true, attributeFilter: ['hidden'] });
shown();

// For tests (the browser check): the same steps, without pickers.
export function openFiles(files, source = 'Files') {
  if (!built) { built = true; init(); }
  collect([...files], source);
}
export const openByName = (name) => openRecording(state.recordings.find((r) => r.name === name));
export function editCurrent({ hud, bf, startUs, endUs } = {}) {
  const r = state.current;
  if (hud !== undefined) { r.edit.hud = hud; r.edit.touched = true; }
  if (bf !== undefined) r.edit.bf = bf;
  if (startUs !== undefined || endUs !== undefined) setTrimUs(r, startUs ?? r.edit.startUs, endUs ?? r.edit.endUs);
  return edit(r);
}
export const exportSelected = (decode = 'auto') => exportCurrent({ toMemory: true, decode });
// The export's format and quality, as the segmented buttons set them.
export function chooseExport({ codec, quality } = {}) {
  if (codec) setSeg('export-codec', codec);
  if (quality) setSeg('export-quality', String(quality));
  renderTrim();
}
// The preview: how it plays ('video', 'software', or null), its time and rate.
export const previewState = () => ({ mode: state.soft ? 'software' : $('export-video').src ? 'video' : null,
  seconds: previewTime(), paused: state.soft ? state.soft.paused : $('export-video').paused, fps: state.soft?.fps ?? 0,
  drawn: state.soft?.drawn ?? 0, copying: state.background ? state.background.done / state.background.r.size : null,
  drawn: state.soft?.drawn ?? 0,
  note: $('export-preview-note').textContent });
export const previewPlay = () => togglePlay();
export const previewSeek = (s) => seekPreview(s);
// The software player forced (as when the browser's decoder fails), for the browser check.
export const previewInSoftware = () => $('export-video').onerror?.();
export const deleteByName = (...names) => deleteRecordings(state.recordings.filter((r) => names.includes(r.name)));
// The details and the data saved from them, for the browser check.
export const details = () => ({ shown: !$('dvr-details').hidden, facts: [...$('dvr-facts').querySelectorAll('dt')].map((d) => [d.textContent, d.nextElementSibling?.textContent]),
  settings: $('dvr-settings-text').hidden ? null : $('dvr-settings-text').querySelector('pre').textContent,
  gyro: $('dvr-gyro-row').hidden ? null : $('dvr-gyro').textContent, readings: !$('dvr-readings-row').hidden,
  hudSub: $('dvr-hud-sub').textContent, bfShown: !$('export-bf').closest('.dvr-row').hidden });
export const gyroText = () => gyroCsv(state.current);
export const readingsCsvText = () => readingsText(state.current);
