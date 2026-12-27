'use strict';

/*
 * The interface, and nothing that decides anything.
 *
 * Just Sort is for a pile nobody labelled: photos, videos, music, documents.
 * The person sees a few files at a time (three, or nine) and puts each into a
 * folder they make. Every judgement is the engine's (src/hand.cjs, src/plan.js,
 * src/preview.cjs); the session lives in main, and this page asks for the
 * files of the pass it is in, a page at a time, and for each move.
 *
 * Screens, one at a time (data-screen on #app):
 *   start   drop any pile
 *   ready   what is in it, by kind, and one button
 *   sort    a few at a time (three or nine), or one big, or the end of a pass;
 *           the person's folders along the bottom
 *   done    every folder, Sort this folder, Undo this sort
 *
 * The bridge is window.justsort, exposed by src/preload.cjs. There is no node
 * here, no require, no fetch. If window.justsort is missing, the preload
 * failed: run the window test, which reports it as a preload error.
 */

const api = window.justsort;
const plan = window.justsortPlan;

const el = (id) => document.getElementById(id);
// The words this page says, and the same for plan and the engine's wording.
plan.useWords(Kit);
const { t, tn } = Kit;
const num = (n) => Kit.num(n);
const size = (n) => plan.humanSize(n);

const h = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const button = (cls, text, onClick) => {
  const b = h('button', cls, text);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
};
const icon = (name) => Kit.icon(name);

// ipcRenderer.invoke wraps a handler's error as "Error invoking remote
// method 'x': Error: <message>"; only the message is ours to show.
/**
 * Text that holds a file name, made safe to read: direction overrides, isolates, other invisible marks and
 * control characters are written out (U+202E) instead of acting, so a name cannot pose as another.
 * A joiner (U+200C, U+200D) is left, since real names use it.
 */
function spelled(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (c) => `\u2039U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}\u203a`);
}

/** A file name for the screen: made safe, and, when it has anything that could reorder the text beside it, isolated. */
function shownName(name) {
  const safe = spelled(name);
  return safe !== String(name) || /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefe]/.test(safe) ? `\u2068${safe}\u2069` : safe;
}

function plainError(err) {
  const text = spelled(String((err && err.message) || err || ''));
  return text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
}
const base = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);
const extName = (name) => { const m = /\.([^.]+)$/.exec(String(name)); return m ? m[1].toLowerCase() : ''; };
const sepIn = (p) => (String(p).includes('\\') && !String(p).includes('/') ? '\\' : '/');
const clock = (s) => {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
};
const dateText = (d) => {
  if (!d) return '';
  const when = new Date(String(d).length === 10 ? `${d}T00:00:00` : d);
  if (Number.isNaN(when.getTime())) return '';
  try { return new Intl.DateTimeFormat(Kit.lang, { dateStyle: 'medium' }).format(when); } catch (err) { return when.toDateString(); }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* --- state -------------------------------------------------------------- */

const settings = Kit.store('justsort', { per: 3, byDate: 'off', dateInside: 'off', dupesTrash: false });
const carried = Kit.store('justsort-switch', { carry: {} });   // across a language switch, once

const S = {
  looked: null,       // what main said about the pile
  dest: null,         // where the folders go
  started: false,     // the session has read the pile
  pass: null,         // where the person is (the engine's pass())
  folders: [],        // the pass's folders
  items: [],          // the files on the page
  sel: new Set(),     // paths picked
  anchor: -1,         // for a run picked with shift
  busy: false,        // something is moving
  big: null,          // the file open big
  token: 0,           // so a slow page cannot land on a newer one
  peeks: new Map(),   // folder id -> a small picture of the last file put in it
  left: new Set(),    // passes whose skipped files the person chose to leave
  hover: null,        // the tile under the pointer
  dragging: false,
  typing: false,      // the new folder's name is being typed
  inFlow: false,
};

const app = el('app');
const sorter = el('sorter');
const stage = el('stage');

function screen(name) {
  app.dataset.screen = name;
  if (name !== 'sort') stopPlaying();
}
function mode(name) {
  sorter.dataset.mode = name;
  S.mode = name;
}
mode('stage');

/* --- the parts ---------------------------------------------------------- */

const start = Kit.start(el('start'), {
  name: 'Just Sort',
  version: api.version,
  line: t('Sort any pile of files into folders you make, a few at a time.'),
  icon: 'layers',
  say: t('Drop a pile of files or a folder here'),
  choose: t('Choose a folder'),
  takes: t('Photos, videos, music, documents: anything. Nothing moves until you say.'),
  onChoose: () => { if (!S.busy) lookAtPicked(api.folderButton ? api.pickFolder : api.pickItems); },
  also: api.folderButton ? { label: t('Choose files'), onClick: () => { if (!S.busy) lookAtPicked(api.pickItems); } } : undefined,
});
start.buttons.choose.id = 'choose-folder';
start.buttons.change.id = 'change';
if (start.buttons.also) start.buttons.also.id = 'choose-files';

const run = Kit.run(el('run'), {
  onCancel: () => { S.stopped = true; api.cancel(); },
});
run.buttons.cancel.id = 'cancel';

// Opened by a flow for one step: the files handed in are the pile, a bar says where this is, and
// Done and Skip answer (the kit's turn part). Outside a flow it does nothing.
const belt = Kit.turn({ bridge: api.turn, onFiles: (paths) => { S.inFlow = true; lookAtPaths(paths); } });

const perSeg = Kit.segmented(el('per'), [['3', t('3 at a time')], ['9', t('9 at a time')]], {
  value: String(settings.get('per')),
  onChange: (v) => { settings.set('per', Number(v)); S.sel.clear(); if (S.started && S.mode === 'stage') refresh(); },
});

el('undo-last').append(icon('undo'));
el('undo-last').addEventListener('click', () => undoLast());
el('big-back').textContent = t('Back');
el('big-back').prepend(icon('undo'));
el('big-back').addEventListener('click', () => closeBig());
el('end-ok').append(icon('check'));
el('done-ok').append(icon('check'));

const veil = Kit.veil({
  say: t('Drop a pile of files or a folder'),
  icon: 'layers',
  when: () => !S.busy && (app.dataset.screen === 'start' || app.dataset.screen === 'ready'),
  onDrop: async (files) => {
    try {
      await lookAtPaths(await api.admitDropped([...files]));
    } catch (err) {
      start.error(plainError(err) || t('Something went wrong.'));
    }
  },
});
void veil;
// Without a handler of its own, a drop outside the page's own targets would
// have the window navigate to the file. Main refuses the navigation as well.
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

Kit.footer(document.querySelector('footer'), {
  onSite: () => api.openSite(),
  onLicences: () => api.openLicences(),
});

// The language: main follows it, a wrong translation goes to this tool's own
// issue page, and a switch is not offered while a job runs. A page cannot
// reload itself here (every navigation is refused), so main reloads the
// window; keep is told just before it does, so what is on screen is put back.
Kit.languages({ tell: api.language, mistake: api.translationMistake, busy: () => S.busy, reload: api.reloadWindow, keep: () => keepForSwitch() });

/* --- what a kind is called ------------------------------------------------ */

const kindLabel = (kind) => ({
  image: t('Photos'), video: t('Videos'), audio: t('Music'), document: t('Documents'), text: t('Text files'), other: t('Other files'),
}[kind] || t('Other files'));
const kindIcon = (kind) => ({ image: 'photo', video: 'video', audio: 'music', document: 'file', text: 'text', other: 'file' }[kind] || 'file');
const kindOne = (kind) => ({
  image: t('Photo'), video: t('Video'), audio: t('Music'), document: t('Document'), text: t('Text file'), other: t('File'),
}[kind] || t('File'));

/* --- one thing playing at a time -------------------------------------------- */

let playing = null;   // the media element making sound

function stopPlaying() {
  if (playing) { try { playing.pause(); } catch (err) { /* gone */ } }
  playing = null;
}

function playMedia(media) {
  if (playing && playing !== media) { try { playing.pause(); } catch (err) { /* gone */ } }
  playing = media;
  const started = media.play();
  if (started && started.catch) started.catch(() => { toast(t('This file could not be played here.'), { bad: true }); });
}

/** The thin bar, the pause and sound buttons and the time, for a media element. `bar` is the big view's. */
function transport(media, { bar = false, video = false, onFrac = null } = {}) {
  const scrub = h('span', bar ? 'scrub bar' : 'scrub');
  scrub.setAttribute('role', 'slider');
  scrub.setAttribute('aria-label', t('Where in the file'));
  scrub.append(h('i'), h('b'));
  const play = button(bar ? 'bv-btn' : '', '');
  play.setAttribute('aria-label', t('Play or pause'));
  const time = h('span', bar ? 'mono' : 'tt', '0:00');
  const total = h('span', 'mono', '0:00');
  const sound = video ? button(bar ? 'bv-btn' : '', '') : null;
  if (sound) sound.setAttribute('aria-label', t('Sound on or off'));
  const paint = () => {
    const d = Number.isFinite(media.duration) ? media.duration : 0;
    const p = d ? Math.min(1, media.currentTime / d) : 0;
    scrub.style.setProperty('--p', `${(p * 100).toFixed(2)}%`);
    scrub.setAttribute('aria-valuenow', String(Math.round(p * 100)));
    time.textContent = bar ? clock(media.currentTime) : `${clock(media.currentTime)} / ${clock(d)}`;
    total.textContent = clock(d);
    play.replaceChildren(icon(media.paused ? 'play' : 'pause'));
    if (sound) sound.replaceChildren(icon(media.muted ? 'stop' : 'speaker'));
    if (onFrac) onFrac(p, media.paused);
  };
  for (const ev of ['timeupdate', 'play', 'pause', 'loadedmetadata', 'durationchange', 'ended', 'volumechange']) media.addEventListener(ev, paint);
  play.addEventListener('click', (e) => { e.stopPropagation(); if (media.paused) playMedia(media); else media.pause(); });
  if (sound) sound.addEventListener('click', (e) => { e.stopPropagation(); media.muted = !media.muted; });
  const seek = (e) => {
    const r = scrub.getBoundingClientRect();
    const d = Number.isFinite(media.duration) ? media.duration : 0;
    if (!d || !r.width) return;
    media.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d;
  };
  let held = false;
  scrub.addEventListener('pointerdown', (e) => { e.stopPropagation(); held = true; scrub.setPointerCapture(e.pointerId); seek(e); });
  scrub.addEventListener('pointermove', (e) => { if (held) seek(e); });
  scrub.addEventListener('pointerup', (e) => { held = false; try { scrub.releasePointerCapture(e.pointerId); } catch (err) { /* already let go */ } });
  scrub.addEventListener('click', (e) => e.stopPropagation());
  paint();
  return { scrub, play, time, total, sound, paint };
}

/* --- a picture of a file, of any kind --------------------------------------- */

function waveBars(peaks, n, name) {
  const wave = h('span', 'wave');
  for (let k = 0; k < n; k++) {
    const bar = h('i');
    let level;
    if (peaks && peaks.length) {
      const a = Math.floor((k * peaks.length) / n);
      const b = Math.max(a + 1, Math.floor(((k + 1) * peaks.length) / n));
      level = Math.max(...peaks.slice(a, b));
    } else {
      // Nothing to draw it from (no ffmpeg): an even line, so it is plain it is a sound.
      level = 0.18 + 0.02 * ((k + String(name || '').length) % 3);
    }
    bar.style.setProperty('--h', `${Math.round(14 + 84 * Math.max(0, Math.min(1, level)))}%`);
    wave.append(bar);
  }
  return wave;
}

/** The first rows of a table file, split into cells (quotes kept together). Comma, semicolon or tab; null when it does not look like one. */
function tableOf(text, sep = null) {
  const lines = text.split('\n').slice(0, 14);
  const first = lines[0] || '';
  const by = sep || [',', ';', '\t'].map((c) => [c, first.split(c).length]).sort((a, b) => b[1] - a[1])[0][0];
  if (first.split(by).length < 2) return null;
  return lines.map((line) => {
    const cells = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) { if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; } else if (c === '"') quoted = true; else if (c === by) { cells.push(cell); cell = ''; } else cell += c;
    }
    cells.push(cell);
    return cells.slice(0, 8);
  });
}

const badge = (cls, text) => h('span', cls, text);

/** A picture that cannot be read says so, with its name, instead of leaving a dark tile with a tiny broken-image mark. */
function pictureIn(pic, it, url) {
  const img = h('img');
  img.alt = '';
  img.addEventListener('error', () => {
    if (it.kind === 'video') { img.remove(); return; }   // its play button still works
    pic.className = 'pic other broke';
    pic.replaceChildren(icon(kindIcon(it.kind)), h('b', '', t('Can\'t show this one')), h('span', 'mono who', it.name));
  });
  img.src = url;
  pic.append(img);
}

/**
 * What a file looks like, from what the engine's preview said (how, url, peaks, text...).
 * ctx: 'tile' (playable where it is), 'kind' (the start screen), 'small' (the end screen, a done list).
 */
function picFor(it, ctx = 'tile') {
  const pic = h('div', 'pic');
  const ext = spelled(extName(it.name).toUpperCase());
  const tile = ctx === 'tile';
  const playable = Boolean(it.playUrl) && tile;
  if (it.kind === 'audio' || it.how === 'waveform') {
    pic.classList.add('aud');
    if (playable) {
      const b = button('aplay', '');
      b.append(icon('play'));
      b.setAttribute('aria-label', t('Play'));
      b.addEventListener('click', (e) => { e.stopPropagation(); playInTile(pic, it); });
      pic.append(b);
    } else {
      pic.append(icon('music'));
    }
    pic.append(waveBars(it.peaks, tile ? 30 : 16, shownName(it.name)));
    if (it.seconds) pic.append(badge('badge-r', clock(it.seconds)));
    if (ext && tile) pic.append(badge('badge-l', ext));
  } else if (it.kind === 'video') {
    if (it.url) pictureIn(pic, it, it.url); else { pic.classList.add('other'); pic.append(icon('video')); }
    if (playable) {
      const b = button('vplay', '');
      b.append(icon('play'));
      b.setAttribute('aria-label', t('Play'));
      b.addEventListener('click', (e) => { e.stopPropagation(); playInTile(pic, it); });
      pic.append(b);
      hoverPreview(pic, it);
    }
    if (ext && tile) pic.append(badge('badge-r', ext));
  } else if (it.how === 'pdf' || (it.how === 'still' && it.kind === 'document')) {
    pic.classList.add('docbox');
    if (it.url) pictureIn(pic, it, it.url);
    const pages = it.pages > 1 ? tn(it.pages, '{n} page', '{n} pages') : '';
    if (tile) pic.append(badge('badge-r', pages ? `${ext || 'PDF'} · ${pages}` : (ext || 'PDF')));
  } else if (it.how === 'image' || it.how === 'still') {
    if (it.url) pictureIn(pic, it, it.url);
  } else if (it.how === 'text' && it.text) {
    pic.classList.add('paper');
    const sheet = h('div', 'sheetpg');
    const rows = /^(csv|tsv)$/i.test(ext) ? tableOf(it.text, /^tsv$/i.test(ext) ? '\t' : null) : null;
    if (rows) {
      const grid = h('table', 'csvgrid');
      for (const row of rows) { const tr = h('tr'); for (const cell of row) tr.append(h('td', '', cell)); grid.append(tr); }
      sheet.append(grid);
    } else {
      sheet.append(h('pre', '', it.text));
    }
    pic.append(sheet);
    if (ext && tile) pic.append(badge('badge-r', ext));
  } else {
    pic.classList.add('other');
    pic.append(icon(kindIcon(it.kind)));
    pic.append(h('b', '', kindOne(it.kind)));
    if (it.bytes !== undefined) pic.append(h('span', 'mono', size(it.bytes)));
  }
  return pic;
}

/** A video that is not playing on purpose plays its first moments, muted, while the pointer rests on it. */
function hoverPreview(pic, it) {
  let timer = null;
  let preview = null;
  let tag = null;
  const stop = () => {
    clearTimeout(timer);
    if (preview) { preview.pause(); preview.remove(); preview = null; }
    if (tag) { tag.remove(); tag = null; }
  };
  pic.addEventListener('mouseenter', () => {
    if (pic.closest('.tile').classList.contains('playing') || pic.querySelector('video.main')) return;
    timer = setTimeout(() => {
      preview = h('video', 'hov');
      preview.muted = true;
      preview.loop = true;
      preview.playsInline = true;
      preview.src = it.playUrl;
      pic.insertBefore(preview, pic.firstChild);
      const started = preview.play();
      if (started && started.catch) started.catch(() => stop());
      tag = h('span', 'vmute');
      tag.append(icon('speaker'), document.createTextNode(t('Muted')));
      pic.append(tag);
    }, 220);
  });
  pic.addEventListener('mouseleave', stop);
  pic._stopHover = stop;
}

/** Play in the tile: with sound, a pause button, the time and a thin bar to scrub. One plays at a time. */
function playInTile(pic, it) {
  if (pic._stopHover) pic._stopHover();
  const tileEl = pic.closest('.tile');
  let st = pic._play;
  if (!st) {
    const video = it.kind === 'video';
    const media = video ? h('video', 'main') : new Audio();
    media.preload = 'auto';
    media.src = it.playUrl;
    if (video) { media.playsInline = true; pic.insertBefore(media, pic.firstChild.nextSibling || null); }
    let wave = null;
    if (!video) wave = pic.querySelector('.wave');
    const tp = transport(media, {
      video,
      onFrac: (p) => {
        if (!wave) return;
        const bars = [...wave.children];
        const on = Math.round(p * bars.length);
        bars.forEach((b, k) => b.classList.toggle('on', k < on));
      },
    });
    const ctl = h('span', 'tp');
    ctl.append(tp.play);
    if (tp.sound) ctl.append(tp.sound);
    ctl.append(tp.time);
    pic.append(ctl, tp.scrub);
    // The big play button gives way to the small pause one.
    const big = pic.querySelector('.vplay, .aplay');
    if (big) big.hidden = true;
    media.addEventListener('play', () => { if (tileEl) tileEl.classList.add('playing'); });
    media.addEventListener('pause', () => { if (tileEl) tileEl.classList.remove('playing'); });
    media.addEventListener('ended', () => { if (tileEl) tileEl.classList.remove('playing'); });
    st = pic._play = { media, tp };
  }
  playMedia(st.media);
}

/* --- toast ---------------------------------------------------------------- */

let toastTimer = null;
function toast(text, { action = null, bad = false, stop = false, keep = false } = {}) {
  const box = el('toast');
  clearTimeout(toastTimer);
  el('toast-text').textContent = text;
  el('toast-text').title = text;   // the whole of a long one, when the header has room for only part
  box.classList.toggle('bad', bad);
  const act = el('toast-act');
  act.hidden = !action;
  act.onclick = action ? () => { box.hidden = true; action.run(); } : null;
  if (action) act.textContent = action.label;
  el('toast-stop').hidden = !stop;
  box.hidden = false;
  toastDue = false;
  if (!keep) toastTimer = setTimeout(() => { toastDue = true; leaveToast(); }, bad ? 9000 : 7000);
}
function untoast() { clearTimeout(toastTimer); toastDue = false; el('toast').hidden = true; }
// A message whose button has the keyboard stays until the keyboard leaves it: hiding it under a key
// that is about to be pressed would leave the focus on nothing, and Space would act on the first file.
let toastDue = false;
function leaveToast() {
  const box = el('toast');
  if (toastDue && !box.contains(document.activeElement)) { toastDue = false; box.hidden = true; }
}
el('toast').addEventListener('focusout', () => setTimeout(leaveToast, 0));
el('toast-stop').addEventListener('click', () => { S.stopped = true; api.cancel(); });

/** Runs something that moves files: one at a time, with a word on it and a way to stop it. */
async function doing(label, fn) {
  if (S.busy) return null;
  S.busy = true;
  S.stopped = false;
  S.doing = label;
  const slow = setTimeout(() => { if (S.busy) toast(label, { stop: true, keep: true }); }, 500);
  try {
    return await fn();
  } finally {
    clearTimeout(slow);
    S.busy = false;
    S.doing = null;
    if (!el('toast-act').hidden || !el('toast-stop').hidden) { /* the next toast replaces it */ }
    if (!el('toast-stop').hidden) untoast();
  }
}

const STAGE_WORDS = () => ({
  scan: t('Looking through the folders'),
  dates: t('Reading dates'),
  hash: t('Checking for identical copies'),
  apply: t('Moving the files'),
  undo: t('Putting the files back'),
});
api.onProgress((p) => {
  if (!p) return;
  const what = STAGE_WORDS()[p.stage] || t('Working');
  if (S.reading) {
    if (p.stage === 'scan' && !p.total) run.working({ what, unknown: true, file: shownName(p.name || '') });
    else {
      run.working({
        what,
        count: p.total ? t('{done} of {total}', { done: num(p.done || 0), total: num(p.total) }) : '',
        fraction: Number.isFinite(p.fraction) ? p.fraction : 0,
        file: shownName(p.name || ''),
      });
    }
  } else if (S.busy && !el('toast').hidden && el('toast-stop').hidden === false && p.total) {
    el('toast-text').textContent = t('{what}: {done} of {total}', { what, done: num(p.done || 0), total: num(p.total) });
  }
});

/* --- the start: drop a pile --------------------------------------------------- */

const lookAtPicked = async (picking) => lookAtPaths(await picking());

async function lookAtPaths(paths) {
  if (S.busy || !paths || !paths.length) return;
  S.busy = true; S.stopped = false; S.reading = true;
  start.error('');
  let r;
  try {
    run.working({ what: STAGE_WORDS().scan, unknown: true });
    r = await api.lookAt(paths);
  } catch (err) {
    run.reset();
    start.error(plainError(err) || t('Something went wrong.'));
    return;
  } finally {
    S.busy = false; S.reading = false;
  }
  run.reset();
  if (!r || r.mode === 'nothing') return;
  if (r.mode === 'empty') {
    start.error(t('There is nothing in {names} to sort.', { names: (r.names || []).join(', ') }));
    return;
  }
  S.looked = r;
  S.dest = r.dest;
  S.inFlow = S.inFlow || Boolean(r.inFlow);
  S.started = false;
  start.landed({
    name: r.names.length === 1 ? r.names[0] : tn(r.names.length, '{n} item', '{n} items'),
    facts: t('{files}, {size}', { files: tn(r.files, '{n} file', '{n} files'), size: size(r.bytes) }),
    icon: 'layers',
  });
  paintReady();
  screen('ready');
  findPlace(r.paths);
}

function paintReady() {
  const r = S.looked;
  const box = el('kinds');
  box.replaceChildren();
  for (const k of r.kinds || []) {
    const card = h('div', 'kind');
    card.dataset.kind = k.kind;
    const pic = h('div', 'kind-pic');
    pic.append(picFor({ kind: k.kind, name: k.name, bytes: k.bytes, ...(k.shown || { how: 'card' }), playUrl: null }, 'kind'));
    card.append(pic, h('b', '', kindLabel(k.kind)), h('span', 'mono', num(k.count)));
    box.append(card);
  }
  el('ready-say').textContent = t('You see a few at a time and put them into folders you name: Dog, Holiday, Wedding. Make the first folder as you go.');
  paintReadyHint();
  paintSettings();
  el('start-sorting').hidden = false;
}

function paintReadyHint() {
  const r = S.looked;
  const hint = el('ready-hint');
  hint.replaceChildren();
  if (S.inFlow) hint.append(document.createTextNode(t('Your folders go in the flow\'s folder.') + ' '));
  // By reason, in the command line's words.
  const why = Object.entries(r.excludedByReason || {}).map(([reason, n]) => `${plan.REASON_WORDS[reason] || reason}: ${num(n)}`);
  if (why.length) hint.append(document.createTextNode(t('Left alone: {list}.', { list: why.join(', ') })));
}

el('start-sorting').addEventListener('click', () => startSorting());

async function startSorting() {
  if (S.busy || !S.looked) return;
  S.busy = true; S.stopped = false; S.reading = true;
  start.error('');
  el('carry').hidden = true;   // sorting afresh replaces the saved place
  el('start-sorting').hidden = true;
  run.working({ what: STAGE_WORDS().scan, unknown: true });
  let r;
  try {
    const when = settings.get('byDate');
    r = await api.sortStart({
      paths: S.looked.paths,
      dest: S.dest,
      byDate: when !== 'off',
      by: when === 'month' ? 'month' : 'year',
      dateInside: settings.get('dateInside'),
      duplicates: settings.get('dupesTrash') ? 'trash' : 'follow',
    });
  } catch (err) {
    S.busy = false; S.reading = false;
    run.failed(plainError(err) || t('Something went wrong.'));
    el('start-sorting').hidden = false;
    return;
  }
  S.busy = false; S.reading = false;
  if (r.cancelled) { run.reset(); el('start-sorting').hidden = false; return; }
  run.reset();
  S.started = true;
  S.dest = r.dest;
  S.left.clear();
  S.peeks.clear();
  S.started = true;
  S.startResult = r;
  if (belt.active && r.byFolder) {
    for (const key of Object.keys(r.byFolder)) belt.made(S.dest + sepIn(S.dest) + key.split('/').join(sepIn(S.dest)));
  }
  screen('sort');
  mode('stage');
  await refresh();
}

/* --- sorting: a few at a time ------------------------------------------------- */

const per = () => settings.get('per') === 9 ? 9 : 3;

/** Where the keyboard is, so a repaint can put it back: a tile by its place, a folder by which it is. */
function focusMemory() {
  const a = document.activeElement;
  if (!a || a === document.body || !a.closest) return null;
  const tile = a.closest('#stage .tile');
  if (tile) return { tile: tileList().indexOf(tile) };
  const fold = a.closest('#shelf .fold');
  if (fold) return { fold: fold.dataset.folder ? `.fold[data-folder="${fold.dataset.folder}"]` : '#' + fold.id };
  if (a.id === 'undo-last') return { undo: true };
  if (a.id === 'toast-act') return { tile: 0 };   // its message is gone once it is pressed
  return null;
}

function restoreFocus(kept) {
  if (!kept) return;
  if (kept.fold) { const node = document.querySelector(kept.fold); if (node) { node.focus(); return; } kept = { tile: 0 }; }
  if (kept.undo) { if (!el('undo-last').disabled) { el('undo-last').focus(); return; } kept = { tile: 0 }; }
  if (kept.tile !== undefined) focusTile(kept.tile < 0 ? 0 : kept.tile);
}

/** Asks for everything again: where the person is, the folders, the files, and shows the right screen. */
async function refresh() {
  const token = ++S.token;
  let pass;
  let folders;
  try {
    [pass, folders] = await Promise.all([api.sortPass(), api.sortFolders()]);
  } catch (err) {
    toast(plainError(err), { bad: true });
    return;
  }
  if (token !== S.token) return;
  if (S.pass && S.pass.id !== pass.id) S.lastSkipped = null;   // a skip belongs to the pass it was made in
  S.pass = pass;
  S.folders = folders;
  if (pass.waiting === 0) {
    await finishPass();
    return;
  }
  S.big = null;
  paintHeader();   // before the screen shows, so a crumb from the last pass is never seen
  screen('sort');
  mode('stage');
  let page;
  stage.firstChild && stage.firstChild.classList && stage.firstChild.classList.add('loading');
  try {
    page = await api.sortFiles({ offset: 0, limit: per(), size: per() === 9 ? 480 : 900 });
  } catch (err) {
    toast(plainError(err), { bad: true });
    return;
  }
  if (token !== S.token) return;
  stopPlaying();
  S.items = page.items;
  const here = new Set(S.items.map((i) => i.path));
  for (const p of [...S.sel]) if (!here.has(p)) S.sel.delete(p);
  const kept = focusMemory();
  paintHeader();
  paintStage();
  paintShelf();
  paintKeys();
  restoreFocus(kept);
}

function paintHeader() {
  const p = S.pass;
  el('left-n').textContent = t('{n} left', { n: num(p.waiting) });
  el('left-of').textContent = t('of {n}', { n: num(p.total) });
  const done = p.total ? (p.total - p.waiting) / p.total : 1;
  el('meter').style.setProperty('--p', `${Math.round(done * 100)}%`);
  el('meter').setAttribute('aria-valuenow', String(Math.round(done * 100)));
  el('undo-last').disabled = !(p.canUndoLast || (S.lastSkipped && S.lastSkipped.length));
  perSeg.set(String(per()));
  const crumb = el('crumb');
  const path = p.path || [];
  crumb.hidden = path.length < 2;
  crumb.replaceChildren();
  path.forEach((c, k) => {
    if (k) crumb.append(h('i', '', '›'));
    if (k === path.length - 1) crumb.append(h('span', 'here', c.label));
    else crumb.append(button('', c.label, () => goToPass(c.id)));
  });
}

function paintStage() {
  stage.replaceChildren();
  const nine = per() === 9;
  const grid = h('div', `grid ${nine ? 'nine' : 'three'}`);
  grid.id = 'grid';
  S.items.forEach((it, i) => grid.append(buildTile(it, i)));
  stage.append(grid);
  paintSelection();
}

/** The tiles on the page, in order. */
const tileList = () => [...stage.querySelectorAll('.tile')];

/** Puts the keyboard on a tile (one tab stop for the lot: the arrows move between them). */
function focusTile(index) {
  const all = tileList();
  if (!all.length) return;
  const tile = all[Math.max(0, Math.min(all.length - 1, index))];
  tile.focus();
}

/** A control that is a div with role button answers Enter and Space as a click does. */
function pressable(node, run) {
  node.addEventListener('keydown', (e) => {
    if (e.target !== node || e.metaKey || e.ctrlKey || e.altKey) return;
    // A held key repeats, and must not act again and again.
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!e.repeat) run(e); }
  });
}

function buildTile(it, i) {
  const tile = h('div', 'tile');
  tile.setAttribute('role', 'button');
  tile.tabIndex = i === 0 ? 0 : -1;
  tile.dataset.path = it.path;
  tile.dataset.kind = it.kind;
  tile.draggable = true;
  const tick = h('span', 'tick');
  tick.append(icon('check'));
  tile.append(tick, picFor(it, 'tile'), h('p', 'nm mono', shownName(it.name)));
  tile.title = shownName(it.name);
  tile.addEventListener('click', (e) => {
    if (e.target.closest('button, .scrub')) return;
    pick(i, e);
    // A click picks. Leaving the keyboard on the tile would turn the next Space into an unpick.
    if (document.activeElement === tile) tile.blur();
  });
  tile.addEventListener('focus', () => { for (const other of tileList()) other.tabIndex = other === tile ? 0 : -1; });
  tile.addEventListener('keydown', (e) => {
    if (e.target !== tile || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(i, e); return; }
    const all = tileList();
    const first = all[0] && all[0].offsetTop;
    const across = Math.max(1, all.filter((n) => n.offsetTop === first).length);
    const to = { ArrowLeft: i - 1, ArrowRight: i + 1, ArrowUp: i - across, ArrowDown: i + across, Home: 0, End: all.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    if (to >= 0 && to < all.length) focusTile(to);
  });
  tile.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, .scrub')) return;
    openBig(it);
  });
  tile.addEventListener('mouseenter', () => { S.hover = tile; });
  tile.addEventListener('mouseleave', () => { if (S.hover === tile) S.hover = null; });
  tile.addEventListener('dragstart', (e) => {
    if (!S.sel.has(it.path)) { S.sel.clear(); S.sel.add(it.path); S.anchor = i; }
    S.dragging = true;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', [...S.sel].map(base).join('\n'));
    // After the browser has taken its picture of the tile, the picked ones go faint.
    setTimeout(() => { paintSelection(); paintKeys(); }, 0);
  });
  tile.addEventListener('dragend', () => { S.dragging = false; for (const f of document.querySelectorAll('.fold.hot')) f.classList.remove('hot'); paintSelection(); paintKeys(); });
  return tile;
}

function pick(i, e) {
  const it = S.items[i];
  if (!it) return;
  if (e && e.shiftKey && S.anchor >= 0) {
    const [a, b] = [Math.min(S.anchor, i), Math.max(S.anchor, i)];
    for (let k = a; k <= b; k++) S.sel.add(S.items[k].path);
  } else {
    if (S.sel.has(it.path)) S.sel.delete(it.path); else S.sel.add(it.path);
    S.anchor = i;
  }
  paintSelection();
  paintKeys();
}

function paintSelection() {
  for (const tile of stage.querySelectorAll('.tile')) {
    const on = S.sel.has(tile.dataset.path);
    tile.classList.toggle('sel', on);
    tile.classList.toggle('gone', on && S.dragging);
    tile.setAttribute('aria-pressed', String(on));
    const tick = tile.querySelector('.tick');
    tick.hidden = false;
    tick.replaceChildren(...(on ? [icon('check')] : []));
  }
}

function paintKeys() {
  const n = S.sel.size;
  const line = el('keys');
  line.replaceChildren();
  if (S.mode === 'big') {
    const it = S.big && S.big.it;
    line.textContent = it && (it.kind === 'video' || it.kind === 'audio')
      ? t('Space plays or pauses · ← → move 5 seconds · 1 to 9 still sends it · Esc goes back')
      : t('1 to 9 sends it · S skips · Esc goes back');
    return;
  }
  const bits = [];
  if (S.dragging) {
    bits.push(tn(n, 'Dragging {n}: let go on a folder, or press Esc', 'Dragging {n}: let go on a folder, or press Esc'));
  } else {
    bits.push(t('Click to pick, drag onto a folder, or press its number'));
    bits.push(n ? tn(n, '{n} picked: 1 to 9 sends it', '{n} picked: 1 to 9 sends them') : t('1 to 9 sends the first'));
    bits.push(t('Arrows and Space pick, O opens it big'));
    bits.push(t('S skips'));
    bits.push(t('Z takes the last move back'));
  }
  line.textContent = bits.join(' · ');
}

/** What a key or a click on a folder acts on: the picked files, else the first one. */
function targets() {
  if (S.sel.size) return S.items.filter((i) => S.sel.has(i.path)).map((i) => i.path);
  return S.items.length ? [S.items[0].path] : [];
}

/* --- the folders along the bottom ---------------------------------------------- */

function paintShelf() {
  const shelf = el('shelf');
  shelf.replaceChildren();
  const skipped = S.pass ? S.pass.skipped : 0;

  const skip = h('div', 'fold skip');
  skip.id = 'skip-tile';
  skip.setAttribute('role', 'button');
  skip.tabIndex = 0;
  const sbody = h('div', 'fold-body');
  sbody.append(h('span', 'key', 'S'), h('b', '', t('Skip')), h('span', 'sk-n', skipped ? t('{n} waiting', { n: num(skipped) }) : t('nothing moves')));
  skip.append(sbody);
  skip.addEventListener('click', () => skipPicked());
  pressable(skip, async () => { await skipPicked(); focusTile(0); });
  shelf.append(skip);

  for (const f of S.folders) {
    const fold = h('div', 'fold');
    fold.dataset.folder = String(f.id);
    fold.setAttribute('role', 'button');
    fold.tabIndex = 0;
    fold.title = f.path;
    const body = h('div', 'fold-body');
    const peek = S.peeks.get(f.id);
    if (peek) { const img = h('img', 'peek'); img.alt = ''; img.addEventListener('error', () => { S.peeks.delete(f.id); img.remove(); }); img.src = peek; body.append(img); }
    const front = h('div', 'fold-front');
    front.append(f.key ? h('span', 'key', String(f.key)) : h('span', 'key', ''), h('b', '', f.name), h('span', 'n', num(f.count)));
    body.append(front);
    fold.append(h('div', 'fold-tab'), body);
    fold.addEventListener('click', () => sendTo(f));
    pressable(fold, () => sendByKey(f));
    fold.addEventListener('dragover', (e) => { if (S.dragging) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; fold.classList.add('hot'); } });
    fold.addEventListener('dragleave', () => fold.classList.remove('hot'));
    fold.addEventListener('drop', (e) => { e.preventDefault(); fold.classList.remove('hot'); S.dragging = false; sendTo(f); });
    shelf.append(fold);
  }

  const fresh = h('div', 'fold new');
  fresh.id = 'new-folder';
  fresh.setAttribute('role', 'button');
  fresh.tabIndex = 0;
  const nb = h('div', 'fold-body');
  nb.append(icon('plus'), h('span', '', t('New folder')));
  const existing = button('pick-existing', t('or use one you have'), (e) => { e.stopPropagation(); useExisting(); });
  existing.id = 'use-existing';
  nb.append(existing);
  fresh.append(nb);
  fresh.addEventListener('click', () => typeFolder());
  pressable(fresh, () => typeFolder());
  shelf.append(fresh);

  requestAnimationFrame(() => shelf.classList.toggle('many', shelf.scrollWidth > shelf.clientWidth + 2));
}

/** New folder becomes a name field right there, and takes the next number. */
function typeFolder() {
  if (S.busy || S.typing) return;
  S.typing = true;
  const fresh = el('new-folder');
  const next = S.folders.length + 1;
  fresh.className = 'fold new typing';
  fresh.replaceChildren();
  const body = h('div', 'fold-body');
  const front = h('div', 'fold-front');
  const input = h('input', 'name-in');
  input.type = 'text';
  input.id = 'new-folder-name';
  input.maxLength = 80;
  input.placeholder = t('Name it');
  input.setAttribute('aria-label', t('The new folder\'s name'));
  front.append(h('span', 'key', next <= 9 ? String(next) : ''), input);
  body.append(front);
  fresh.append(h('div', 'fold-tab'), body);
  input.focus();
  let finished = false;
  const close = () => { S.typing = false; finished = true; paintShelf(); paintKeys(); };
  input.addEventListener('keydown', async (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); el('new-folder').focus(); }
    if (e.key === 'Enter') {
      e.preventDefault();
      const name = input.value.trim();
      if (!name) { close(); return; }
      finished = true;
      const made = await makeFolder(name);
      S.typing = false;
      paintKeys();   // the name box is gone, so is its hint
      if (!made) { paintShelf(); el('new-folder').focus(); return; }
      await refreshFolders();
      const f = S.folders.find((x) => x.id === made.id) || made;
      // Only files the person picked go in: making a folder moves nothing otherwise.
      if (S.sel.size && S.items.length) await sendTo(f); else { paintShelf(); el('new-folder').focus(); }
    }
  });
  input.addEventListener('blur', () => { if (!finished) close(); });
  paintKeys();
  const line = el('keys');
  line.replaceChildren();
  line.textContent = t('Type a name, then Enter makes the folder, and moves any files you picked into it · Esc leaves it');
}

async function makeFolder(name) {
  try {
    return await api.sortFolderMake(name);
  } catch (err) {
    toast(plainError(err), { bad: true });
    return null;
  }
}

async function refreshFolders() {
  try { S.folders = await api.sortFolders(); } catch (err) { /* the next refresh says */ }
}

async function useExisting() {
  if (S.busy) return;
  try {
    const folder = await api.pickTarget('bucket');
    if (!folder) return;
    const added = await api.sortFolderAdd(folder);
    await refreshFolders();
    paintShelf();
    toast(t('{name} is one of your folders now.', { name: added.name }));
  } catch (err) {
    toast(plainError(err), { bad: true });
  }
}

/* --- moving ----------------------------------------------------------------- */

/** What a finished hand move says: how many went into the folder, and how many identical copies went to the trash. */
function sentWords(r) {
  const into = t('{n} into {folder}', { n: num(r.moved + r.copiesMoved), folder: r.folder.name });
  if (!r.trashed) return into;
  return into + '. ' + tn(r.trashed, '{n} identical copy went to the trash', '{n} identical copies went to the trash');
}

/**
 * Enter or Space on a folder sends what is picked and nothing else, then leaves the keyboard on a waiting
 * file: left on the folder, the next press would move a file the person never picked.
 */
async function sendByKey(folder) {
  if (!S.sel.size) {
    el('keys').textContent = t('Nothing is picked yet: Space picks the file the keyboard is on, then Enter on a folder sends it');
    return;
  }
  await sendTo(folder);
  focusTile(0);
}

async function sendTo(folder) {
  const paths = targets();
  if (!paths.length || S.busy) return;
  const moved = S.items.filter((i) => paths.includes(i.path));
  const r = await doing(t('Moving the files'), () => api.sortMove(folder.id, paths).catch((err) => ({ error: plainError(err) })));
  if (!r) return;
  if (r.cancelled) { toast(t('Stopped. What was already moved can be taken back.')); await refresh(); return; }
  if (r.error) { toast(r.error, { bad: true }); await refresh(); return; }
  S.sel.clear();
  S.lastSkipped = null;   // a move after a skip makes the move the latest action
  const first = moved.find((i) => i.url && (i.how === 'image' || i.how === 'still' || i.how === 'pdf'));
  if (first) S.peeks.set(folder.id, first.url);
  const n = r.moved + r.copiesMoved;
  if (n && belt.active) belt.made(r.folder.path);
  if (r.failed) toast((tn(r.failed, '{n} file could not be moved.', '{n} files could not be moved.') + ' ' + spelled((r.errors && r.errors[0] && (r.errors[0].message || String(r.errors[0]))) || '')).trim(), { bad: true });
  else toast(sentWords(r), { action: { label: t('Take back (Z)'), run: () => undoLast() } });
  const row = r.folder;
  S.flash = row.id;
  S.big = null;
  await refresh();
  const fold = document.querySelector(`.fold[data-folder="${row.id}"]`);
  if (fold) { fold.classList.add('flash'); setTimeout(() => fold.classList.remove('flash'), 1400); }
}

// What a key or a click acts on is read when its turn comes, so a second S pressed before the first has
// finished skips the next waiting file instead of the same one again.
let turns = Promise.resolve();
const inTurn = (fn) => { turns = turns.then(fn, fn); return turns; };

function skipPicked() { return inTurn(skipNow); }

async function skipNow() {
  const paths = targets();
  if (!paths.length || S.busy) return;
  try {
    await api.sortSkip(paths);
  } catch (err) {
    toast(plainError(err), { bad: true });
    return;
  }
  S.sel.clear();
  S.big = null;
  toast(tn(paths.length, '{n} skipped: it stays where it is', '{n} skipped: they stay where they are'), {
    action: { label: t('Take back (Z)'), run: () => undoLast() },
  });
  S.lastSkipped = paths;
  await refresh();
}

/** What an undo says: how many are back, and anything that could not be (still in the trash, in the way, gone). */
function undoWords(r) {
  const bits = [tn(r.restored || 0, '{n} put back', '{n} put back')];
  if (r.trashLeft) bits.push(tn(r.trashLeft, '{n} file still in the trash, take it out of it by hand', '{n} files still in the trash, take them out of it by hand'));
  if (r.conflicts) bits.push(tn(r.conflicts, '{n} could not go back: something else is in its place', '{n} could not go back: something else is in their place'));
  if (r.missing) bits.push(tn(r.missing, '{n} was not there any more', '{n} were not there any more'));
  // The engine lists a conflict or a file left in the trash among its errors too; each problem is said once.
  const other = (r.errors || []).filter((e) => e.code !== 'conflict' && e.code !== 'in-trash').length;
  if (other) bits.push(t('{n} could not be put back.', { n: num(other) }));
  if (r.kept) bits.push(t('What did not go back stays on the list: clear what is in the way, then undo again.'));
  return { text: bits.map((b, i) => (i < bits.length - 1 ? b.replace(/\.$/, '') : b)).join('. '), bad: bits.length > 1 };
}

async function undoLast() {
  if (S.busy || !S.pass) return;
  // The latest action is what comes back: a skip made after the last move is that action.
  if (S.lastSkipped && S.lastSkipped.length) {
    const paths = S.lastSkipped;
    S.lastSkipped = null;
    try { await api.sortUnskip(paths); toast(t('Taken back.')); } catch (err) { /* already back */ }
    await refresh();
    return;
  }
  if (!S.pass.canUndoLast) return;
  const r = await doing(t('Putting the files back'), () => api.sortUndoLast().catch((err) => ({ error: plainError(err) })));
  if (!r) return;
  if (r.cancelled) { await refresh(); return; }
  if (r.error) { toast(r.error, { bad: true }); await refresh(); return; }
  const said = undoWords(r);
  toast(said.text, { bad: said.bad });
  S.big = null;
  await refresh();
}

/* --- opening one big ------------------------------------------------------------ */

const bigBody = el('big-body');

let bigAsks = 0;
async function openBig(it) {
  if (S.busy || !it) return;
  stopPlaying();
  const asked = ++bigAsks;
  const focusThen = document.activeElement;
  let p;
  try {
    p = await api.sortPreview({ path: it.path, size: 1400 });
  } catch (err) {
    if (asked === bigAsks) toast(plainError(err), { bad: true });
    return;
  }
  // A slow preview must not open over what the person went on to do: a newer ask, another
  // screen, or the keyboard moved somewhere else while it loaded.
  const now = document.activeElement;
  if (asked !== bigAsks || app.dataset.screen !== 'sort' || S.mode !== 'stage' || (now !== focusThen && now && now !== document.body)) return;
  S.big = { it: { ...it, ...p }, p, page: p.page || 1, zoom: 1, fit: 'page' };
  mode('big');
  // The keyboard goes to the big view, so there is a ring to see and the keys have somewhere to be.
  el('big').focus();
  el('big-name').textContent = shownName(it.name);
  const facts = [];
  if (it.kind) facts.push(kindOne(it.kind));
  if (p.seconds) facts.push(clock(p.seconds));
  if (p.pages) facts.push(tn(p.pages, '{n} page', '{n} pages'));
  facts.push(size(it.bytes));
  const date = dateText(it.date);
  if (date) facts.push(date);
  el('big-facts').textContent = facts.join(' · ');
  bigBody.replaceChildren();
  const b = S.big.it;
  if (b.kind === 'video' && b.playUrl) bigVideo(b);
  else if ((b.kind === 'audio' || b.how === 'waveform') && b.playUrl) bigAudio(b);
  else if (b.how === 'pdf' || b.how === 'image' || (b.how === 'still' && b.url)) bigPicture(b);
  else bigCard(b);
  paintKeys();
}

function closeBig() {
  if (S.mode !== 'big') return;
  stopPlaying();
  const from = S.big && S.big.it.path;
  S.big = null;
  mode('stage');
  bigBody.replaceChildren();
  paintKeys();
  // The keyboard goes back to the file that was open, so the person is not left with nothing focused.
  const tiles = tileList();
  focusTile(Math.max(0, tiles.findIndex((n) => n.dataset.path === from)));
}

function bigVideo(b) {
  const media = h('div', 'bv-media');
  const video = h('video', 'main');
  video.src = b.playUrl;
  video.preload = 'auto';
  video.playsInline = true;
  media.append(video);
  const tp = transport(video, { bar: true, video: true });
  const bar = h('div', 'bv-bar');
  bar.append(tp.play, tp.time, tp.scrub, tp.total);
  if (tp.sound) bar.append(tp.sound);
  media.addEventListener('click', () => { if (video.paused) playMedia(video); else video.pause(); });
  bigBody.append(media, bar);
  S.big.media = video;
  playMedia(video);
}

function bigAudio(b) {
  const audio = new Audio();
  audio.src = b.playUrl;
  audio.preload = 'auto';
  const wrap = h('div', 'audbig');
  const mid = h('div', 'mid');
  const wave = waveBars(b.peaks, 70, shownName(b.name));
  const tp = transport(audio, {
    bar: true,
    onFrac: (p) => { const bars = [...wave.children]; const on = Math.round(p * bars.length); bars.forEach((x, k) => x.classList.toggle('on', k < on)); },
  });
  const bar = h('div', 'bv-bar');
  bar.append(tp.time, tp.scrub, tp.total);
  mid.append(wave, bar);
  const big = tp.play;
  big.className = 'aplay big';
  wave.addEventListener('click', (e) => {
    const bars = [...wave.children];
    const k = bars.indexOf(e.target);
    if (k >= 0 && Number.isFinite(audio.duration)) audio.currentTime = ((k + 0.5) / bars.length) * audio.duration;
  });
  wrap.append(big, mid);
  bigBody.append(wrap);
  S.big.media = audio;
  playMedia(audio);
}

/** A picture, a page of a PDF or a document: zoom with a pinch, + and -, or Fit width; turn pages with the arrows. */
function bigPicture(b) {
  const bar = h('div', 'zbar');
  const where = h('span', 'mono', '');
  const out = button('zb', '−', () => zoomBy(1 / 1.25));
  out.setAttribute('aria-label', t('Zoom out'));
  const level = h('span', 'zv mono', '');
  const into = button('zb', '+', () => zoomBy(1.25));
  into.setAttribute('aria-label', t('Zoom in'));
  const width = button('zb wide', t('Fit width'), () => { S.big.fit = 'width'; S.big.zoom = 1; paintZoom(); });
  const whole = button('zb wide', t('Whole page'), () => { S.big.fit = 'page'; S.big.zoom = 1; paintZoom(); });
  bar.append(where, h('span', 'grow'), out, level, into, width, whole);
  if (b.kind === 'document' || b.how === 'pdf') {
    const open = button('zb wide', t('Open in its own app'), () => openOwn(b));
    open.id = 'open-own';
    bar.append(open);
  }
  const view = h('div', 'zview');
  view.id = 'zview';
  const img = h('img');
  img.alt = '';
  img.src = b.url;
  view.append(img);
  const main = h('div', 'pg-main');
  main.append(bar, view);
  const paged = b.how === 'pdf' && (b.pages || 0) > 1 && b.canPage;
  if (paged) {
    const prev = button('pg-arrow', '', () => turnPage(-1));
    prev.classList.add('prev');
    prev.append(icon('chevron-right'));
    prev.setAttribute('aria-label', t('Previous page'));
    prev.id = 'page-prev';
    const next = button('pg-arrow', '', () => turnPage(1));
    next.append(icon('chevron-right'));
    next.setAttribute('aria-label', t('Next page'));
    next.id = 'page-next';
    const pager = h('div', 'pager');
    pager.append(prev, main, next);
    bigBody.append(pager);
  } else {
    bigBody.append(main);
  }
  S.big.view = view; S.big.img = img; S.big.level = level; S.big.where = where; S.big.in = into; S.big.out = out;
  // A pinch arrives as a wheel with the control key down; moving by hand is the scrollbars or a drag.
  view.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomBy(Math.exp(-e.deltaY * 0.01));
  }, { passive: false });
  let drag = null;
  view.addEventListener('pointerdown', (e) => {
    if (S.big.fit === 'page' && S.big.zoom === 1) return;
    drag = { x: e.clientX, y: e.clientY, l: view.scrollLeft, t: view.scrollTop };
    view.setPointerCapture(e.pointerId);
    view.classList.add('dragging');
  });
  view.addEventListener('pointermove', (e) => { if (drag) { view.scrollLeft = drag.l - (e.clientX - drag.x); view.scrollTop = drag.t - (e.clientY - drag.y); } });
  view.addEventListener('pointerup', () => { drag = null; view.classList.remove('dragging'); });
  paintZoom();
}

function paintZoom() {
  const g = S.big;
  if (!g || !g.view) return;
  const whole = g.fit === 'page' && g.zoom === 1;
  g.view.classList.toggle('fit-page', whole);
  g.view.classList.toggle('zoomed', !whole);
  g.view.style.setProperty('--zw', `${Math.round(g.zoom * 100)}%`);
  g.level.textContent = whole ? t('Page') : `${Math.round(g.zoom * 100)}%`;
  g.in.disabled = g.zoom >= 5;
  g.out.disabled = g.zoom <= 0.5 && g.fit !== 'page';
  const pages = g.p.pages;
  g.where.textContent = pages && pages > 1 ? t('Page {n} of {pages}', { n: g.page, pages }) : '';
  const prev = el('page-prev');
  const next = el('page-next');
  if (prev) prev.disabled = g.page <= 1;
  if (next) next.disabled = !pages || g.page >= pages;
}

function zoomBy(f) {
  const g = S.big;
  if (!g || !g.view) return;
  if (g.fit === 'page' && g.zoom === 1) { g.fit = 'width'; }
  g.zoom = Math.max(0.5, Math.min(5, g.zoom * f));
  paintZoom();
}

async function turnPage(d) {
  const g = S.big;
  if (!g || !g.p.pages) return;
  const to = Math.max(1, Math.min(g.p.pages, g.page + d));
  if (to === g.page) return;
  try {
    const r = await api.sortPreview({ path: g.it.path, page: to, size: 1400 });
    if (S.big !== g) return;
    g.page = r.page || to;
    g.img.src = r.url;
    g.view.scrollTop = 0;
    paintZoom();
  } catch (err) {
    toast(plainError(err), { bad: true });
  }
}

/** No preview: what the file is, its full name, size and date, and the first lines when it is text. */
function bigCard(b) {
  const card = h('div', 'nopv');
  const ico = h('div', 'np-ico');
  ico.append(icon(kindIcon(b.kind)), h('span', 'mono', extName(b.name) ? `.${spelled(extName(b.name).toUpperCase())}` : kindOne(b.kind)));
  const body = h('div', 'np-body');
  body.append(h('h3', 'mono', shownName(b.name)));
  const bits = [kindOne(b.kind), size(b.bytes)];
  const date = dateText(b.date);
  if (date) bits.push(t('changed {date}', { date }));
  bits.push(b.text ? t('no picture, but it reads as text') : t('no preview for this kind'));
  body.append(h('p', 'muted', bits.join(' · ')));
  if (b.text) {
    body.append(h('pre', 'np-pre', b.text.split('\n').slice(0, 12).join('\n')));
    body.append(h('p', 'muted sm', t('The first lines, because it is text.')));
  } else if (b.note) {
    body.append(h('p', 'muted sm', b.note));
  }
  const act = h('div', 'np-act');
  const open = button('btn btn-ghost', '', () => openOwn(b));
  open.id = 'open-own';
  open.append(icon('forward'), document.createTextNode(t('Open in its own app')));
  const reveal = button('btn btn-ghost', t('Show in folder'), () => api.revealFile(b.path));
  reveal.id = 'show-in-folder';
  act.append(open, reveal);
  body.append(act);
  card.append(ico, body);
  bigBody.append(card);
}

async function openOwn(b) {
  try {
    const r = await api.sortOpen(b.path);
    if (!r.opened) toast(t('That kind of file is shown in its folder instead of being started.'));
  } catch (err) {
    toast(plainError(err), { bad: true });
  }
}

/* --- the end of a pass --------------------------------------------------------- */

async function finishPass() {
  const p = S.pass;
  // A review that ended with nothing skipped goes back to where it came from.
  if (p.kind === 'review' && p.skipped === 0) {
    try { await api.sortLeave(); } catch (err) { /* it stays */ }
    S.left.delete(p.id);
    await refresh();
    return;
  }
  if (p.skipped > 0 && !S.left.has(p.id)) { await showEnd(); return; }
  await showDone();
}

async function showEnd() {
  const p = S.pass;
  screen('sort');
  mode('end');
  stopPlaying();
  paintHeader();
  paintShelf();
  const first = p.kind === 'pile' || p.kind === 'folder';
  el('end-title').textContent = first ? t('That is the whole pile') : t('That is all of them');
  const where = S.folders.reduce((n, f) => n + f.count, 0);
  el('end-line').replaceChildren();
  el('end-line').append(
    document.createTextNode(t('{n} into your folders.', { n: num(where) }) + ' '),
    h('b', '', tn(p.skipped, '{n} skipped', '{n} skipped')),
    document.createTextNode(': ' + t('they are still where they were.')),
  );
  el('end-review').textContent = tn(p.skipped, 'Review the {n} now', 'Review the {n} now');
  el('end-park').textContent = t('Put them in a “To review” folder');
  const skips = el('end-skips');
  skips.replaceChildren();
  let page = null;
  try { page = await api.sortFiles({ offset: 0, limit: 14, state: 'skipped' }); } catch (err) { /* the thumbnails are a courtesy */ }
  if (page) for (const it of page.items) { const s = h('div', 'sk'); s.title = shownName(it.name); s.append(picFor(it, 'small')); skips.append(s); }
  el('keys').textContent = '';
}

el('end-review').addEventListener('click', async () => {
  if (S.busy) return;
  try { await api.sortReviewSkipped(); } catch (err) { toast(plainError(err), { bad: true }); return; }
  S.sel.clear();
  await refresh();
});
el('end-park').addEventListener('click', async () => {
  const r = await doing(t('Moving the files'), () => api.sortParkSkipped().catch((err) => ({ error: plainError(err) })));
  if (!r) return;
  if (r.error) { toast(r.error, { bad: true }); return; }
  if (r.cancelled) { await refresh(); return; }
  if (belt.active && r.folder) belt.made(r.folder.path);
  await refresh();
});
el('end-leave').addEventListener('click', async () => {
  S.left.add(S.pass.id);
  await refresh();
});

/* --- done ----------------------------------------------------------------------- */

let datesNote = '';
async function runDatesInside() {
  const mode_ = settings.get('dateInside');
  if (mode_ === 'off' || !S.pass || S.pass.kind === 'review') return;
  const r = await doing(t('Sorting by date inside your folders'), async () => {
    try { await api.sortSetDatesInside(mode_); return await api.sortDatesInside({ by: mode_ }); } catch (err) { return { error: plainError(err) }; }
  });
  if (!r) return;
  if (r.error) { toast(r.error, { bad: true }); return; }
  if (r.moved) datesNote = tn(r.moved, '{n} file sorted into dated folders inside your folders.', '{n} files sorted into dated folders inside your folders.');
}

async function showDone() {
  datesNote = '';
  await runDatesInside();
  let sum;
  try {
    // A pass over the skipped ones is not somewhere to finish: the end is the pass it came from.
    let at = await api.sortPass();
    for (let n = 0; at.kind === 'review' && n < 3; n++) at = await api.sortLeave();
    sum = await api.sortSummary();
    S.pass = await api.sortPass();
    S.folders = await api.sortFolders();
  } catch (err) {
    toast(plainError(err), { bad: true });
    return;
  }
  stopPlaying();
  screen('done');
  const p = S.pass;
  const folders = sum.folders || [];
  const moved = folders.reduce((n, f) => n + f.count, 0);
  const made = folders.filter((f) => f.count > 0).length;
  el('done-title').textContent = t('{count} sorted into {folders}', { count: num(moved), folders: tn(made, 'your {n} folder', 'your {n} folders') });
  const lineBits = [t('in “{name}”', { name: base(p.root || S.dest) })];
  if (p.skipped) lineBits.push(tn(p.skipped, '{n} skipped, left where it was', '{n} skipped, left where they were'));
  else lineBits.push(t('0 left to review'));
  el('done-line').textContent = lineBits.join(' · ');

  const list = el('done-list');
  list.replaceChildren();
  for (const f of folders) {
    const li = h('li');
    li.dataset.folder = String(f.id);
    const peek = S.peeks.get(f.id);
    const th = peek ? h('img', 'dthumb') : h('span', 'dthumb');
    if (peek) { th.alt = ''; th.addEventListener('error', () => { S.peeks.delete(f.id); th.replaceWith(h('span', 'dthumb', '')); }); th.src = peek; } else th.append(icon('folder'));
    li.append(th, h('b', '', f.name), h('span', 'mono', num(f.count)), h('span', 'grow'));
    if (f.count > 0) {
      const again = button('btn btn-ghost btn-tight sort-again', t('Sort this folder'), () => sortInto(f));
      again.setAttribute('aria-label', t('Sort {name} again, inside it', { name: f.name }));
      li.append(again);
    }
    list.append(li);
  }
  el('done-hint').textContent = t('Sort this folder starts a new pass inside it, with folders of its own. Every move is recorded, so Undo this sort puts every file back.');
  const notes = el('done-notes');
  notes.replaceChildren();
  const addNote = (text, cls) => { const li = h('li', cls || ''); li.append(icon(cls === 'bad' ? 'warning' : 'info'), document.createTextNode(text)); notes.append(li); };
  if (sum.byDate && (sum.byDate.moved + sum.byDate.copies) && p.depth === 0) addNote(tn(sum.byDate.moved + sum.byDate.copies, '{n} file sorted by date into year folders first.', '{n} files sorted by date into year folders first.'));
  if (datesNote) addNote(datesNote);
  const trashed = ((sum.byDate && sum.byDate.trashed) || 0) + ((sum.hand && sum.hand.trashed) || 0);
  if (trashed) addNote(tn(trashed, '{n} identical copy went to the trash', '{n} identical copies went to the trash'));
  if (sum.failed) addNote(tn(sum.failed, '{n} file could not be moved.', '{n} files could not be moved.'), 'bad');
  const up = el('done-up');
  const path = p.path || [];
  up.hidden = path.length < 2;
  if (!up.hidden) {
    const parent = path[path.length - 2];
    up.replaceChildren(icon('undo'), document.createTextNode(t('Back to {name}', { name: parent.label })));
    up.onclick = () => goToPass(parent.id);
  }
  el('done-undo').replaceChildren(icon('undo'), document.createTextNode(t('Undo this sort')));
  el('done-undo').disabled = !(p.depth === 0 ? p.canUndoAll : p.canUndoPass);
  el('done-open').replaceChildren(icon('reveal'), document.createTextNode(t('Open the folder')));
}

el('done-undo').addEventListener('click', () => { if (!el('done-undo').disabled) el('undo-ask').showModal(); });
el('undo-no').addEventListener('click', () => el('undo-ask').close());
el('undo-yes').addEventListener('click', async () => {
  el('undo-ask').close();
  const inner = S.pass && S.pass.depth > 0;
  const r = await doing(t('Putting the files back'), () => (inner ? api.sortUndoPass() : api.sortUndoAll()).catch((err) => ({ error: plainError(err) })));
  if (!r) return;
  if (r.error) { toast(r.error, { bad: true }); return; }
  if (!r.cancelled) { const said = undoWords(r); toast(said.text, { bad: said.bad }); }
  S.left.clear();
  S.peeks.clear();
  await refresh();
});
el('done-open').addEventListener('click', () => { if (S.pass && (S.pass.root || S.dest)) api.revealFile(S.pass.root || S.dest); });
el('done-another').addEventListener('click', async () => {
  try { await api.sortForget(); } catch (err) { /* nothing to forget */ }
  S.looked = null; S.started = false; S.items = []; S.sel.clear(); S.folders = []; S.pass = null; S.peeks.clear(); S.left.clear();
  start.reset();
  start.error('');
  run.reset();
  screen('start');
  mode('stage');
  findPlace(null);
});

async function sortInto(folder) {
  const r = await doing(t('Looking inside {name}', { name: folder.name }), () => api.sortAgain(folder.id).catch((err) => ({ error: plainError(err) })));
  if (!r) return;
  if (r.error) { toast(r.error, { bad: true }); return; }
  if (r.cancelled) return;
  S.sel.clear();
  await refresh();
}

async function goToPass(id) {
  if (S.busy) return;
  try { await api.sortGoto(id); } catch (err) { toast(plainError(err), { bad: true }); return; }
  S.sel.clear();
  await refresh();
}

/* --- settings: on the screen where sorting starts ---------------------------------------- */

/*
 * Every setting is chosen before the first file is shown, on the ready screen above Start sorting:
 * where the folders go, the two date steps (both off), and identical copies. They are read once, as
 * sorting starts, so there is nothing to change later and no sheet to open.
 */
const segs = {};

function segment(id, choices, key) {
  segs[id] = Kit.segmented(el(id), choices, {
    value: String(settings.get(key)),
    onChange: (v) => { settings.set(key, v); },
  });
}

segment('p-bydate', [['off', t('Off')], ['year', t('By year')], ['month', t('By month')]], 'byDate');
segment('p-inside', [['off', t('Off')], ['month', t('By month')], ['year', t('By year')]], 'dateInside');
// Identical copies is kept as a yes or no; the segmented control speaks in words.
segs['p-copies'] = Kit.segmented(el('p-copies'), [['follow', t('Kept with the first one')], ['trash', t('Extras to the trash')]], {
  value: settings.get('dupesTrash') ? 'trash' : 'follow',
  onChange: (v) => { settings.set('dupesTrash', v === 'trash'); },
});

el('p-bydate-alt').textContent = t('or the whole pile into year folders first');
el('p-inside-alt').textContent = t('Wedding/2019-06, once you have sorted');
el('p-copies-alt').textContent = t('or the extra copies go to the trash');

function paintSettings() {
  segs['p-bydate'].set(String(settings.get('byDate')));
  segs['p-inside'].set(String(settings.get('dateInside')));
  segs['p-copies'].set(settings.get('dupesTrash') ? 'trash' : 'follow');
  el('dest-path').textContent = S.dest || '';
  el('dest-path').title = S.dest || '';
  el('dest-change').hidden = !S.looked || S.inFlow;
}

el('settings-reset').addEventListener('click', () => {
  settings.set('byDate', 'off');
  settings.set('dateInside', 'off');
  settings.set('dupesTrash', false);
  paintSettings();
});
el('dest-change').addEventListener('click', async () => {
  if (S.started || S.busy) return;
  try {
    const folder = await api.pickTarget('destination');
    if (folder) { S.dest = folder; paintSettings(); }
  } catch (err) { toast(plainError(err), { bad: true }); }
});

/* --- your place: carry on where you left off ------------------------------------------------ */

/*
 * The place is saved by main as the person sorts (src/place.cjs). Here it is only offered: on the
 * start screen when the app opens, and after a pile is dropped when it is the same pile. Carrying
 * on checks every file against the disk in main; Start fresh forgets the saved place and undoes
 * nothing.
 */
const carryBox = el('carry');

async function findPlace(paths) {
  let r;
  try { r = await api.placeFind(paths || null); } catch (err) { r = { mode: 'none' }; }
  paintCarry(r);
}

function paintCarry(r) {
  carryBox.replaceChildren();
  carryBox.classList.remove('note');
  if (!r || r.mode === 'none' || r.mode === 'other') { carryBox.hidden = true; return; }
  carryBox.hidden = false;
  if (r.mode === 'damaged') {
    carryBox.classList.add('note');
    carryBox.append(h('p', 'muted', r.note || t('Your saved place could not be read, so it was left out. Start sorting again.')));
    return;
  }
  const names = (r.names || []).length === 1 ? r.names[0] : tn((r.names || []).length, '{n} item', '{n} items');
  carryBox.append(h('p', 'carry-line', r.added
    ? t('{name}: {sorted} sorted, {left} left, {n} new since last time.', { name: names, sorted: num(r.sorted), left: num(r.left), n: num(r.added) })
    : t('{name}: {sorted} sorted, {left} left.', { name: names, sorted: num(r.sorted), left: num(r.left) })));
  if (r.dropped) {
    const shown = (r.droppedNames || []).join(', ');
    const list = r.dropped > (r.droppedNames || []).length ? t('{names} and {n} more', { names: shown, n: num(r.dropped - r.droppedNames.length) }) : shown;
    carryBox.append(h('p', 'hint', tn(r.dropped, '{n} file was moved or deleted since, so it is left out: {names}.', '{n} files were moved or deleted since, so they are left out: {names}.', { names: list })));
  }
  const act = h('div', 'carry-act');
  const go = button('btn btn-primary btn-tight', t('Carry on where you left off'), () => carryOn());
  go.id = 'carry-on';
  const fresh = button('btn btn-ghost btn-tight', t('Start fresh'), () => startFresh());
  fresh.id = 'carry-fresh';
  act.append(go, fresh);
  carryBox.append(act, h('p', 'hint carry-note', t('Starting fresh forgets where you were. Nothing is undone and no file moves.')));
}

async function startFresh() {
  if (S.busy) return;
  try { await api.placeForget(); } catch (err) { toast(plainError(err), { bad: true }); return; }
  carryBox.hidden = true;
  carryBox.replaceChildren();
}

async function carryOn() {
  if (S.busy) return;
  S.busy = true; S.stopped = false; S.reading = true;
  start.error('');
  let r;
  try {
    run.working({ what: STAGE_WORDS().scan, unknown: true });
    r = await api.placeResume();
  } catch (err) {
    S.busy = false; S.reading = false;
    run.reset();
    start.error(plainError(err) || t('Something went wrong.'));
    return;
  }
  S.busy = false; S.reading = false;
  run.reset();
  carryBox.hidden = true;
  const names = (r.roots || []).map((x) => base(x));
  S.looked = { paths: r.roots, names, files: r.files, bytes: 0, dest: r.dest, excluded: 0, kinds: [] };
  S.dest = r.dest;
  S.started = true;
  S.left.clear();
  S.peeks.clear();
  S.startResult = r;
  start.landed({
    name: names.length === 1 ? names[0] : tn(names.length, '{n} item', '{n} items'),
    facts: tn(r.files, '{n} file', '{n} files'),
    icon: 'layers',
  });
  screen('sort');
  mode('stage');
  await refresh();
  if (r.added) toast(tn(r.added, '{n} new file joined the pile, waiting to be sorted.', '{n} new files joined the pile, waiting to be sorted.'));
}

/* --- keys --------------------------------------------------------------------------- */

function folderByKey(n) { return S.folders.find((f) => f.key === n); }

document.addEventListener('keydown', async (e) => {
  if (e.defaultPrevented) return;
  const k = e.key;
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
  if (app.dataset.screen !== 'sort') return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (S.busy) return;
  // Space and Enter on a focused button press that button.
  if ((k === ' ' || k === 'Enter') && /^(BUTTON|A)$/.test(tag)) return;
  const bigOpen = S.mode === 'big';
  if (k === 'Escape') {
    e.preventDefault();
    if (S.dragging) { S.dragging = false; paintSelection(); paintKeys(); } else if (bigOpen) closeBig(); else if (S.sel.size) { S.sel.clear(); paintSelection(); paintKeys(); }
    return;
  }
  if (S.mode === 'end') return;
  // A held key moves, skips or takes back once, not once per repeat.
  if (e.repeat && /^[1-9sSzZ]$/.test(k)) { e.preventDefault(); return; }
  if (/^[1-9]$/.test(k)) {
    const f = folderByKey(Number(k));
    if (f) { e.preventDefault(); if (bigOpen && S.big) { S.sel.clear(); S.sel.add(S.big.it.path); } await sendTo(f); }
    return;
  }
  if (k === 's' || k === 'S') {
    e.preventDefault();
    if (bigOpen && S.big) { S.sel.clear(); S.sel.add(S.big.it.path); }
    await skipPicked();
    return;
  }
  if (k === 'z' || k === 'Z') { e.preventDefault(); await undoLast(); return; }
  if (bigOpen) {
    const media = S.big && S.big.media;
    if (k === ' ') {
      e.preventDefault();
      if (media) { if (media.paused) playMedia(media); else media.pause(); } else closeBig();
    } else if (k === 'ArrowLeft' || k === 'ArrowRight') {
      e.preventDefault();
      const d = k === 'ArrowRight' ? 1 : -1;
      if (media) media.currentTime = Math.max(0, Math.min(Number.isFinite(media.duration) ? media.duration : 1e9, media.currentTime + 5 * d));
      else turnPage(d);
    } else if (k === '+' || k === '=') { e.preventDefault(); zoomBy(1.25); }
    else if (k === '-' || k === '_') { e.preventDefault(); zoomBy(1 / 1.25); }
    else if (k === '0') { e.preventDefault(); if (S.big && S.big.view) { S.big.fit = 'width'; S.big.zoom = 1; paintZoom(); } }
    return;
  }
  if (k === ' ' || k === 'o' || k === 'O') {
    e.preventDefault();
    // The focused file, else the first picked, else the first.
    const on = document.activeElement && document.activeElement.closest && document.activeElement.closest('#stage .tile');
    const it = (on && S.items.find((i) => i.path === on.dataset.path)) || S.items.find((i) => S.sel.has(i.path)) || S.items[0];
    if (it) openBig(it);
  } else if (/^Arrow(Left|Right|Up|Down)$/.test(k) && S.mode === 'stage') {
    // Nothing focused yet: the arrows start on the first picked file, else the first.
    e.preventDefault();
    const at = S.items.findIndex((i) => S.sel.has(i.path));
    focusTile(at < 0 ? 0 : at);
  } else if (k === 'a' || k === 'A') {
    e.preventDefault();
    for (const it of S.items) S.sel.add(it.path);
    paintSelection(); paintKeys();
  } else if (k === 'p' || k === 'P') {
    // Plays or pauses the one under the pointer.
    const tile = S.hover;
    if (tile) {
      const media = tile.querySelector('.pic')._play && tile.querySelector('.pic')._play.media;
      if (media) { if (media.paused) playMedia(media); else media.pause(); } else {
        const b = tile.querySelector('.vplay, .aplay');
        if (b) b.click();
      }
    }
  }
});

/* --- across a language switch ---------------------------------------------------------- */

/*
 * Picking another language reloads the window, which would drop what is on
 * screen. Told just before, this keeps where the person had got to, once, for
 * the page that loads next to put back in the new language. The session itself
 * is main's, which a reload does not restart, so a sort in progress comes back
 * by asking for it; a pile not yet started comes back through lookAt, the way a
 * drop does: main looks at it again and only reads what it was told it may.
 * The settings are already kept by the kit's store.
 */
function keepForSwitch() {
  if (!S.looked) return;
  carried.set('carry', {
    paths: S.looked.paths,
    dest: S.dest,
    shown: { names: S.looked.names, files: S.looked.files, bytes: S.looked.bytes },
    screen: S.started ? (app.dataset.screen === 'done' ? 'done' : 'sort') : 'ready',
    flow: S.inFlow,
  });
}

async function restore() {
  const carry = carried.get('carry');
  carried.set('carry', {});
  if (!carry || !Array.isArray(carry.paths) || !carry.paths.length) return;
  try {
    if (carry.screen === 'ready') { S.inFlow = Boolean(carry.flow); await lookAtPaths(carry.paths.map(String)); return; }
    await api.sortPass();   // throws when main has no session any more
    const names = carry.shown && Array.isArray(carry.shown.names) ? carry.shown.names.map(String) : [];
    S.looked = { paths: carry.paths.map(String), names, files: Number(carry.shown && carry.shown.files) || 0, bytes: Number(carry.shown && carry.shown.bytes) || 0, dest: String(carry.dest || ''), excluded: 0, kinds: [] };
    S.dest = S.looked.dest;
    S.inFlow = Boolean(carry.flow);
    S.started = true;
    start.landed({
      name: names.length === 1 ? names[0] : tn(names.length, '{n} item', '{n} items'),
      facts: t('{files}, {size}', { files: tn(S.looked.files, '{n} file', '{n} files'), size: size(S.looked.bytes) }),
      icon: 'layers',
    });
    await refresh();
  } catch (err) { /* nothing to put back; the start screen is there */ }
}

/* --- go --------------------------------------------------------------------------------- */

screen('start');
restore().then(() => { if (app.dataset.screen === 'start') findPlace(null); });
