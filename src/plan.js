'use strict';

/*
 * Every decision Just Sort makes, and nothing else.
 *
 * Which files are not ours to sort, what date a name carries, which date wins,
 * where a file goes, what a name collision becomes, which files wait for a
 * hand choice, and what a pass 2 choice does to the plan. Pure functions over
 * plain objects and arrays: no filesystem, no Electron, no DOM. The one thing
 * it needs from a disk, whether a name is taken, is passed in as `exists`.
 *
 * Loadable two ways, like the other tools' plan files: as a CommonJS module,
 * and as a plain <script> in the window (no requires, guarded export).
 */

const SCHEMA = 'justsort.plan/1';
const DEFAULT_BY = 'year';
const DEFAULT_FILE_DATE = 'ask';
const DEFAULT_DUPLICATES = 'follow';
const BUCKETS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/*
 * The sentences this file and the engine say to a person go through
 * planWords.t, so the window can have them in its language. Until someone
 * hands over other words they are the English, filled in exactly as a
 * template string would be, which is what the command line prints: it stays
 * English on purpose (its output is read by scripts and assistants), so it
 * never calls useWords and its output does not change by a byte. The window
 * (app.js, with Kit) and the main side (with its kit language) each call
 * useWords, so what they show or send is translated.
 */
const englishNum = (n) => Number(n).toLocaleString('en-GB');
const englishFill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (vars && Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
const english = {
  t: (source, vars) => englishFill(source, vars),   // strings: passes on
  tn: (n, one, other, vars = {}) => englishFill(n === 1 ? one : other, Object.assign({ n: englishNum(n) }, vars)),   // strings: passes on
  num: englishNum,
};
let planWords = english;

/** Hand over the words to say things in: { t, tn, num }, as the kit gives them. */
function useWords(w) {
  planWords = w && typeof w.t === 'function' && typeof w.tn === 'function'
    ? { t: w.t, tn: w.tn, num: typeof w.num === 'function' ? w.num : englishNum }
    : english;
  return planWords;
}

/** The words in use now, for the engine, which says things through the same hook. */
function words() {
  return planWords;
}

/* ------------------------------------------------------------------ kinds */

const EXT = {
  image: 'jpg jpeg jfif png gif webp bmp heic heif avif tif tiff svg cr2 cr3 nef nrw arw dng orf rw2 raf srw pef raw',
  video: 'mp4 mov m4v 3gp 3g2 avi mkv webm mts m2ts mpg mpeg wmv flv mxf',
  audio: 'mp3 m4a aac wav flac ogg opus wma aif aiff amr',
  document: 'pdf doc docx xls xlsx ppt pptx odt ods odp rtf pages numbers key epub',
  text: 'txt md csv tsv json xml html htm log ini yaml yml srt',
};
const KIND_OF_EXT = {};
for (const [kind, list] of Object.entries(EXT)) for (const e of list.split(' ')) KIND_OF_EXT[e] = kind;

function extOf(name) {
  const dot = String(name).lastIndexOf('.');
  return dot > 0 ? String(name).slice(dot + 1).toLowerCase() : '';
}

function kindOf(name) { return KIND_OF_EXT[extOf(name)] || 'other'; }

/* ---------------------------------------------------------- paths (pure) */

function sepOf(p) { return String(p).includes('\\') && !String(p).includes('/') ? '\\' : '/'; }
function baseName(p) { return String(p).split(/[\\/]/).pop(); }
function dirName(p) {
  const s = String(p);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i <= 0 ? s.slice(0, i + 1) || '.' : s.slice(0, i);
}
function joinPath(dir, name) {
  const sep = sepOf(dir);
  return dir.endsWith('/') || dir.endsWith('\\') ? dir + name : dir + sep + name;
}
function stemOf(name) { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(0, dot) : name; }
function extWithDot(name) { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot) : ''; }

/** "photo.jpg" taken -> "photo 2.jpg", "photo 3.jpg". `taken(name)` says whether a name is used. */
function uniqueName(name, taken) {
  if (!taken(name)) return name;
  const stem = stemOf(name);
  const ext = extWithDot(name);
  for (let n = 2; ; n++) {
    const candidate = `${stem} ${n}${ext}`;
    if (!taken(candidate)) return candidate;
  }
}

/* -------------------------------------------------------------- exclusions */

const SYSTEM_NAMES = new Set([
  'thumbs.db', 'ehthumbs.db', 'desktop.ini', 'icon\r', '$recycle.bin', 'system volume information',
  '.ds_store', '.spotlight-v100', '.trashes', '.fseventsd', '.temporaryitems', '.documentrevisions-v100',
  '__macosx', 'lost+found', '.apdisk', '.volumeicon.icns', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys',
]);

/** Why a file or folder name is left alone, or null. Names only: the engine adds link, special, unreadable. */
function excludeByName(name) {
  const lower = String(name).toLowerCase();
  if (lower.startsWith('._')) {
    return { reason: 'resource-fork', detail: planWords.t('A "._" file is the note a Mac leaves on another disk about the file beside it. It is not a picture or a document.') };
  }
  if (SYSTEM_NAMES.has(lower)) {
    return { reason: 'system', detail: planWords.t('A file the system keeps for itself.') };
  }
  if (lower.startsWith('.')) {
    return { reason: 'hidden', detail: planWords.t('A hidden file or folder (its name starts with a dot).') };
  }
  return null;
}

// Folders the Mac shows as one item: a Photos or Aperture library, an app, a
// bundle. Sorting files out of one breaks it, so it is left whole.
const PACKAGE_EXT = new Set(['photoslibrary', 'photolibrary', 'aplibrary', 'migratedphotolibrary', 'imovielibrary', 'tvlibrary', 'musiclibrary', 'lrdata', 'band', 'logicx', 'sparsebundle', 'vmwarevm', 'utm', 'pvm', 'app', 'bundle', 'framework', 'plugin', 'pkg', 'rtfd', 'pages', 'numbers', 'key', 'fcpbundle']);
function isPackage(name) {
  const dot = String(name).lastIndexOf('.');
  return dot > 0 && PACKAGE_EXT.has(String(name).slice(dot + 1).toLowerCase());
}

// A word for each reason a file is left alone. Read at the moment of use, so
// the window gets them in its language and the command line in English.
const REASON_WORDS = {
  get hidden() { return planWords.t('hidden'); },
  get 'resource-fork'() { return planWords.t('Mac resource forks'); },
  get system() { return planWords.t('system files'); },
  get symlink() { return planWords.t('links'); },
  get special() { return planWords.t('devices and pipes'); },
  get unreadable() { return planWords.t('unreadable'); },
  get 'inside-destination'() { return planWords.t('already in the destination'); },
  get package() { return planWords.t('libraries and apps kept as one item'); },
};

/* ------------------------------------------------------------------ dates */

const MIN_YEAR = 1990;

function pad(n, width = 2) { return String(n).padStart(width, '0'); }

function validParts(y, mo, d, h = 0, mi = 0, s = 0, now = new Date()) {
  if (![y, mo, d, h, mi, s].every(Number.isInteger)) return false;
  if (y < MIN_YEAR || y > now.getFullYear() + 1) return false;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return false;
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return false;
  // Nothing in the future: a camera with its clock unset is not a date.
  return Date.UTC(y, mo - 1, d, h, mi, s) <= now.getTime() + 2 * 86400000 + 14 * 3600000;
}

/** 'YYYY-MM-DDTHH:MM:SS' from parts, or null when they are not a real date. */
function isoLocal(y, mo, d, h = 0, mi = 0, s = 0, now = new Date()) {
  if (!validParts(y, mo, d, h, mi, s, now)) return null;
  return `${pad(y, 4)}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:${pad(s)}`;
}

/** A JS Date to the same local-time string, or null for an invalid or implausible one. */
function isoFromDate(date, now = new Date()) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return isoLocal(date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds(), now);
}

// 2019-04-12, 20190412, 2019_04_12, 2019.04.12, optionally then a time, with
// "at" or a separator between ("Screenshot 2018-01-30 at 14.22.01").
const NAME_DATE = /(?<!\d)((?:19|20)\d\d)([-_. ]?)(0[1-9]|1[0-2])\2(0[1-9]|[12]\d|3[01])(?:(?: at |[T _.-])?([01]\d|2[0-3])[-_.:]?([0-5]\d)[-_.:]?([0-5]\d))?(?!\d)/;

/** The date a file name carries, or null. { date, pattern } */
function dateFromName(name, now = new Date()) {
  const text = String(name);
  const m = NAME_DATE.exec(text);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[3]), Number(m[4])];
    const [h, mi, s] = [Number(m[5] || 0), Number(m[6] || 0), Number(m[7] || 0)];
    const date = isoLocal(y, mo, d, h, mi, s, now);
    if (date) return { date, pattern: m[5] ? 'date-time' : 'date' };
  }
  return null;
}

/** First usable of camera, name, file. Each is an ISO local string or null. */
// edited is the picture's DateTime tag, when it was last saved (a scan, an export): a date in the name beats it, and
// it is no better evidence than the file's own date, so it is filed by it only on the same terms.
function chooseDate({ camera = null, name = null, edited = null, file = null }) {
  if (camera) return { date: camera, source: 'camera' };
  if (name) return { date: name, source: 'name' };
  if (edited) return { date: edited, source: 'file' };
  if (file) return { date: file, source: 'file' };
  return { date: null, source: null };
}

/* ------------------------------------------------------------------ plan */

function folderFor(dest, by, date) {
  const year = date.slice(0, 4);
  const month = date.slice(5, 7);
  return by === 'month' ? joinPath(joinPath(dest, year), month) : joinPath(dest, year);
}

function wantsHand(item, fileDate) {
  if (!item.date) return true;
  return item.source === 'file' && fileDate === 'ask';
}

/*
 * Fill in where each item goes and what happens to it, from the date rules,
 * the duplicate groups and the pass 2 choices. Pure; called by planSort and
 * again by choose(), so the plan is always internally consistent.
 */
function resolve(plan) {
  const byPath = new Map(plan.items.map((i) => [i.path, i]));
  const follows = (item) => item.with && byPath.has(item.with);
  const items = plan.items.map((item) => {
    if (item.copyOf || follows(item)) return item;
    let to = null;
    let action = 'leave';
    if (item.choice && item.choice.skip) { to = null; action = 'leave'; }
    else if (item.choice && item.choice.to) { to = item.choice.to; action = 'move'; }
    else if (item.reject) { to = null; action = 'trash'; }
    else if (item.pass === 1) { to = folderFor(plan.dest, plan.by, item.date); action = 'move'; }
    return { ...item, to, action };
  });
  const resolved = new Map(items.map((i) => [i.path, i]));
  const out = items.map((item) => {
    if (!item.copyOf) return item;
    const first = resolved.get(item.copyOf) || byPath.get(item.copyOf);
    if (first && first.action === 'trash') return { ...item, pass: first.pass, to: null, action: 'trash', choice: null };
    if (!first || first.action !== 'move') return { ...item, pass: first ? first.pass : item.pass, to: null, action: 'leave', choice: null };
    if (plan.duplicates === 'trash') return { ...item, pass: first.pass, to: null, action: 'trash', choice: null };
    return { ...item, pass: first.pass, to: first.to, action: 'move', choice: null };
  });
  // What goes with another file has that file's answer, a copy's included.
  const answered = new Map(out.map((i) => [i.path, i]));
  const all = out.map((item) => {
    if (!follows(item)) return item;
    const owner = answered.get(item.with);
    return { ...item, pass: owner.pass, to: owner.to, action: owner.action, choice: null };
  });
  return { ...plan, items: all, totals: totalsOf({ ...plan, items: all }) };
}

function totalsOf(plan) {
  const t = {
    files: 0, bytes: 0, camera: 0, name: 0, file: 0, undated: 0,
    pass1: 0, pass2: 0, copies: 0, excluded: plan.excluded ? plan.excluded.length : 0, byReason: {},
  };
  for (const item of plan.items) {
    t.files++;
    t.bytes += item.bytes || 0;
    if (item.copyOf) { t.copies++; continue; }
    if (item.source === 'camera') t.camera++;
    else if (item.source === 'name') t.name++;
    else if (item.source === 'file') t.file++;
    else t.undated++;
    if (item.pass === 2) t.pass2++; else t.pass1++;
  }
  for (const e of plan.excluded || []) t.byReason[e.reason] = (t.byReason[e.reason] || 0) + 1;
  return t;
}

/*
 * Files that are one thing with a photo beside them, of the same name in the same folder: a Live Photo's video (a MOV
 * beside a HEIC or JPG), the raw file of a shot also saved as a JPEG, and a photo's edit files (.AAE, .xmp, also written
 * as IMG.jpg.xmp). Each goes where its photo goes.
 */
const RAW = /^(cr2|cr3|nef|nrw|arw|dng|orf|rw2|raf|srw|pef|raw)$/;
const isRaw = (i) => RAW.test(extOf(i.name || baseName(i.path)));
function companionsOf(items) {
  const key = (p, name) => joinPath(dirName(p), name).normalize('NFC').toLowerCase();
  const rank = { aae: ['heic', 'heif', 'jpg', 'jpeg', 'image', 'video'], xmp: ['raw', 'image', 'video'], mov: ['heic', 'heif', 'jpg', 'jpeg'] };
  const beside = new Map();
  const add = (k, it) => { if (!beside.has(k)) beside.set(k, []); beside.get(k).push(it); };
  for (const it of items) {
    const name = it.name || baseName(it.path);
    add(key(it.path, stemOf(name)), it);
    add(key(it.path, name), it);
  }
  const owners = new Map();
  for (const it of items) {
    const name = it.name || baseName(it.path);
    const order = isRaw(it) ? rank.mov : rank[extOf(name)];
    if (!order) continue;
    const found = (beside.get(key(it.path, stemOf(name))) || []).filter((o) => o !== it);
    for (const want of order) {
      const owner = found.find((o) => { const e = extOf(o.name || baseName(o.path)); return e === want || (want === 'raw' && RAW.test(e)) || kindOf(o.name || o.path) === want; });
      if (owner) { owners.set(it.path, owner.path); break; }
    }
  }
  return owners;
}

/**
 * items: [{ path, name, bytes, mtimeMs, kind, date, source, sha256 }] already read.
 * Duplicates are items with the same sha256 and size; the first by path order is the original.
 */
function planSort(items, options = {}) {
  const by = options.by || DEFAULT_BY;
  const fileDate = options.fileDate || DEFAULT_FILE_DATE;
  const duplicates = options.duplicates || DEFAULT_DUPLICATES;
  const sorted = [...items].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // What goes with another file is not counted as a copy of its own accord: it follows that file.
  const owners = companionsOf(sorted);
  const byPath = new Map(sorted.map((i) => [i.path, i]));
  const ownerOf = (i) => { let p = i.path; while (owners.has(p)) p = owners.get(p); return p; };
  const withIt = new Map();
  for (const it of sorted) if (owners.has(it.path)) { const o = ownerOf(it); if (!withIt.has(o)) withIt.set(o, []); withIt.get(o).push(it); }
  // A photo dated only by its file takes the date its own video or raw file carries.
  const weak = (i) => !i.date || i.source === 'file';
  for (const [owner, list] of withIt) {
    const dated = weak(byPath.get(owner)) && list.find((c) => !weak(c) && (isRaw(c) || kindOf(c.name || c.path) === 'video'));
    if (dated) byPath.set(owner, { ...byPath.get(owner), date: dated.date, source: dated.source });
  }

  // The original of a set of identical files is the one with the most beside it, then the shortest name ("IMG_1.jpg"
  // over "IMG_1 copy.jpg"), then the first by path. A file with something beside it that the original does not have
  // (other edits) is not a copy to be thrown away.
  const firstBy = new Map();
  const groupsByKey = new Map();
  const beside = (i) => withIt.get(i.path) || [];
  const rank = (a, b) => (beside(b).length - beside(a).length) || ((a.name || baseName(a.path)).length - (b.name || baseName(b.path)).length) || (a.path < b.path ? -1 : 1);
  const covers = (first, it) => beside(it).every((c) => beside(first).some((o) => c.sha256 && o.sha256 === c.sha256 && o.bytes === c.bytes && extOf(o.path) === extOf(c.path)));
  const best = new Map();
  for (const it of sorted) {
    if (!it.sha256 || owners.has(it.path)) continue;
    const key = `${it.bytes || 0}:${it.sha256}`;
    if (!best.has(key) || rank(it, best.get(key)) < 0) best.set(key, it);
  }
  const out = [];
  for (const read of sorted) {
    const o = owners.has(read.path) ? byPath.get(ownerOf(read)) : null;
    const it = o ? { ...read, date: o.date, source: o.source } : byPath.get(read.path);
    const base = {
      path: it.path, name: it.name || baseName(it.path), bytes: it.bytes || 0, mtimeMs: it.mtimeMs || 0,
      kind: it.kind || kindOf(it.name || it.path), date: it.date || null, source: it.source || null,
      sha256: it.sha256 || null, dhash: it.dhash || null, width: it.width || null, height: it.height || null,
      sharpness: it.sharpness === undefined ? null : it.sharpness, nearGroup: null, reject: false, copyOf: null, with: o ? o.path : null, pass: 1, to: null, choice: null, action: 'leave',
    };
    if (base.sha256 && !base.with) {
      const key = `${base.bytes}:${base.sha256}`;
      const first = best.get(key).path;
      if (!groupsByKey.has(key)) groupsByKey.set(key, { sha256: base.sha256, bytes: base.bytes, first, copies: [] });
      if (first !== base.path && covers(best.get(key), read)) { base.copyOf = first; groupsByKey.get(key).copies.push(base.path); }
      firstBy.set(key, first);
    }
    base.pass = base.copyOf ? 1 : (wantsHand(base, fileDate) ? 2 : 1);
    out.push(base);
  }
  const groups = [...groupsByKey.values()].filter((g) => g.copies.length);
  // How each picture looks is only for comparing them, and is not written into the plan.
  const looks = new Map(sorted.map((i) => [i.path, { look: i.look, fine: i.fine, plain: i.plain }]));
  const near = options.nearThreshold === undefined || options.nearThreshold === null ? [] : groupNear(out.filter((i) => !i.with).map((i) => ({ ...i, ...looks.get(i.path) })), options.nearThreshold);
  near.forEach((g) => { for (const path of g.items) out.find((i) => i.path === path).nearGroup = g.id; });

  return resolve({
    schema: SCHEMA,
    createdAt: options.createdAt || new Date().toISOString(),
    roots: options.roots || [],
    dest: options.dest,
    by, fileDate, duplicates,
    items: out,
    groups,
    near,
    nearThreshold: options.nearThreshold === undefined ? null : options.nearThreshold,
    excluded: options.excluded || [],
    totals: null,
  });
}

/** Pass 2 queue: the waiting originals, oldest first, each with how many identical copies follow it. */
function leftovers(plan) {
  const copies = new Map();
  for (const item of plan.items) if (item.copyOf) copies.set(item.copyOf, (copies.get(item.copyOf) || 0) + 1);
  return plan.items
    .filter((i) => i.pass === 2 && !i.copyOf && !(i.with && plan.items.some((o) => o.path === i.with)))
    .map((i) => ({
      path: i.path, name: i.name, bytes: i.bytes, kind: i.kind, date: i.date, source: i.source,
      copies: copies.get(i.path) || 0, choice: i.choice || null,
    }))
    .sort((a, b) => {
      if (a.date && b.date && a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (!!a.date !== !!b.date) return a.date ? -1 : 1;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
}

function progressOf(plan) {
  const list = leftovers(plan);
  const chosen = list.filter((i) => i.choice && i.choice.to).length;
  const skipped = list.filter((i) => i.choice && i.choice.skip).length;
  return { total: list.length, chosen, skipped, waiting: list.length - chosen - skipped };
}

/** A new plan with a pass 2 choice set (or cleared with null). Never mutates. */
function choose(plan, path, choice) {
  const item = plan.items.find((i) => i.path === path);
  if (!item) throw Object.assign(new Error(`${path} is not in this plan.`), { code: 'bad-plan' });
  if (item.copyOf) return choose(plan, item.copyOf, choice);
  if (item.with && plan.items.some((i) => i.path === item.with)) return choose(plan, item.with, choice);
  if (item.pass !== 2) throw Object.assign(new Error(`${item.name} was placed by its date, so it is not waiting for a choice.`), { code: 'bad-plan' });
  if (choice && !choice.skip && !(typeof choice.to === 'string' && choice.to)) {
    throw Object.assign(new Error('A choice is a folder ({ to }) or a skip ({ skip: true }).'), { code: 'bad-plan' });
  }
  const next = { ...plan, items: plan.items.map((i) => (i.path === path ? { ...i, choice: choice ? { ...choice } : null } : i)) };
  return resolve(next);
}

/* ------------------------------------------------------- near duplicates */

const HASH_W = 16;
const HASH_H = 16;

/** Box-average a gray picture (bytes, row by row) to tw x th. */
function downscale(gray, w, h, tw, th) {
  const out = new Array(tw * th);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor((ty * h) / th);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * h) / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor((tx * w) / tw);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * w) / tw));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1 && y < h; y++) for (let x = x0; x < x1 && x < w; x++) { sum += gray[y * w + x]; n++; }
      out[ty * tw + tx] = n ? sum / n : 0;
    }
  }
  return out;
}

/** Difference hash, 16x16: 256 bits as 64 hex digits. Each bit says whether a pixel is brighter than the one to its right. */
function dhash(gray, w, h) {
  const small = downscale(gray, w, h, HASH_W + 1, HASH_H);
  let bits = '';
  for (let y = 0; y < HASH_H; y++) for (let x = 0; x < HASH_W; x++) bits += small[y * (HASH_W + 1) + x] > small[y * (HASH_W + 1) + x + 1] ? '1' : '0';
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

/** Number of differing bits between two hashes of the same length. */
function hamming(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}

/** Variance of the Laplacian: higher is sharper. Measured on a picture of fixed width, so sizes compare. */
function sharpnessOf(gray, w, h) {
  if (w < 3 || h < 3) return 0;
  let sum = 0;
  let sum2 = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      sum += v; sum2 += v * v; n++;
    }
  }
  const mean = sum / n;
  return Math.round((sum2 / n - mean * mean) * 100) / 100;
}

/** How good a picture is to keep: sharpness, helped by size. A sharp small one can beat a blurred large one. */
function scoreOf(item) {
  return (item.sharpness || 0) * Math.sqrt(Math.max(1, (item.width || 1) * (item.height || 1)));
}

/**
 * What a picture looks like, to tell apart two whose hashes say too little (dark, plain, a page of text): its colours
 * in 16x16 places, how light it is in 64x64, and whether most of it is one plain shade. `rgb` is w x h x 3 bytes.
 */
function lookOf(rgb, gray, w, h) {
  const colours = [0, 1, 2].map((c) => downscale(rgb.filter((v, i) => i % 3 === c), w, h, 16, 16));
  const most = new Uint32Array(256);
  for (const v of gray) most[v]++;
  const usual = most.indexOf(Math.max(...most));
  const plain = most.slice(Math.max(0, usual - 12), usual + 13).reduce((a, b) => a + b, 0) * 2 >= gray.length;
  return { look: colours.flat(), fine: downscale(gray, w, h, 64, 64), plain };
}

/** An item with its look made ready to compare: how light each place is, over the picture's own average. */
function readied(item) {
  if (!item.look) return item;
  const mean = item.fine.reduce((n, v) => n + v, 0) / item.fine.length;
  const fine = Float32Array.from(item.fine, (v) => v - mean);
  return { ...item, look: Float32Array.from(item.look), fine, spread: fine.reduce((n, v) => n + v * v, 0) };
}

/** Whether two pictures whose hashes are close also look alike: the same shape, the same colours, and no place that changed. */
function alike(a, b) {
  if (a.width && a.height && b.width && b.height && Math.abs(Math.log((a.width * b.height) / (a.height * b.width))) > 0.03) return false;
  if (!a.look || !b.look) return true;
  // Plain loops: this is asked of every close pair, and a pile of scanned pages has a great many.
  const n = a.look.length;
  // A slightly brighter or darker copy is the same picture: up to 32 levels of that are taken out before comparing.
  let lift = 0;
  for (let i = 0; i < n; i++) lift += a.look[i] - b.look[i];
  lift = Math.max(-32, Math.min(32, lift / n));
  let off = 0;
  for (let i = 0; i < n; i++) off += Math.abs(a.look[i] - b.look[i] - lift);
  if (off / n > 16) return false;
  if (!a.plain && !b.plain) return true;
  // On a plain ground a small thing is all there is: it may not differ in one place far more than it does all over.
  const [fa, fb] = [a.fine, b.fine];
  const size = fa.length;
  let both = 0;
  for (let i = 0; i < size; i++) both += fa[i] * fb[i];
  const gain = a.spread ? Math.max(0.75, Math.min(1.25, both / a.spread)) : 1;
  let most = 0;
  for (let i = 0; i < size; i++) { const d = Math.abs(fb[i] - gain * fa[i]); if (d > most) most = d; }
  if (most < 8) return true;
  // At least a tenth of the places have to differ by about a quarter of the most.
  const least = (most - 3) / 4;
  let wide = 0;
  for (let i = 0; i < size; i++) if (Math.abs(fb[i] - gain * fa[i]) >= least) wide++;
  return wide >= size - Math.floor(size * 0.9);
}

/**
 * Look-alikes. Every picture of a group is within `threshold` bits of its best one (not merely of a neighbour, so a
 * pan or a burst is not chained into one). Exact copies are not in it (they are shown once already).
 * Returns [{ id, items: [paths], best, distance }] with the best first.
 */
function groupNear(items, threshold) {
  const pool = items.filter((i) => i.dhash && !i.copyOf).map(readied).sort((x, y) => scoreOf(y) - scoreOf(x) || (x.path < y.path ? -1 : 1));
  const taken = new Set();
  const groups = [];
  for (const best of pool) {
    if (taken.has(best)) continue;
    const members = [best];
    let distance = 0;
    for (const other of pool) {
      const d = other === best || taken.has(other) ? Infinity : hamming(best.dhash, other.dhash);
      if (d <= threshold && alike(best, other)) { members.push(other); distance = Math.max(distance, d); }
    }
    for (const m of members) taken.add(m);
    // Which of the others are not alike among themselves, for when another one than the best is kept.
    const apart = members.flatMap((a, i) => members.slice(i + 1).filter((b) => !alike(a, b)).map((b) => [a.path, b.path]));
    if (members.length > 1) groups.push({ items: members.map((m) => m.path), best: best.path, distance, ...(apart.length ? { apart } : {}) });
  }
  groups.sort((a, b) => (a.items[0] < b.items[0] ? -1 : 1));
  return groups.map((g, n) => ({ id: n + 1, ...g }));
}

/**
 * Keep one of a look-alike group (the best by default); the rest are marked
 * for the trash. Nothing is trashed until apply. Pass keep = null to clear.
 */
function keepNear(plan, groupId, keep) {
  const group = (plan.near || []).find((g) => g.id === groupId);
  if (!group) throw Object.assign(new Error(`There is no look-alike group ${groupId}.`), { code: 'bad-plan' });
  const chosen = keep === undefined ? group.best : keep;
  if (chosen !== null && !group.items.includes(chosen)) throw Object.assign(new Error('That file is not in the group.'), { code: 'bad-plan' });
  // A shot whose raw file is beside it is not thrown away for looking like another: the raw would go with it.
  const withRaw = new Set(plan.items.filter((i) => i.with && isRaw(i)).map((i) => i.with));
  // Another one than the best was chosen: only what is within the limit of it is marked.
  const kept = chosen === null ? null : plan.items.find((i) => i.path === chosen);
  const beyond = (i) => (group.apart || []).some((pair) => pair.includes(i.path) && pair.includes(chosen))
    || (i.dhash && kept.dhash && Number.isFinite(plan.nearThreshold) && hamming(i.dhash, kept.dhash) > plan.nearThreshold);
  return resolve({ ...plan, items: plan.items.map((i) => (group.items.includes(i.path) ? { ...i, reject: kept !== null && i.path !== chosen && !withRaw.has(i.path) && !beyond(i) } : i)) });
}

/* ----------------------------------------------------------------- moves */

/**
 * Exactly what apply will do, with final file names. Names already on disk
 * (`exists(fullPath)`) and names used earlier in the same plan get " 2", " 3".
 * Comparison ignores case, because a Mac and a Windows disk both do.
 */
function moves(plan, { exists = () => false } = {}) {
  const used = new Set();
  const list = [];
  const staying = (item) => dirName(item.path).toLowerCase() === String(item.to).toLowerCase();
  const free = (to, name) => !used.has(joinPath(to, name).toLowerCase()) && !exists(joinPath(to, name));

  // A photo and what goes with it are one set, numbered as one. `cut` is where the part of the name they share ends.
  const byPath = new Map(plan.items.map((i) => [i.path, i]));
  const fold = (name) => name.normalize('NFC').toLowerCase();
  const sets = new Map();
  const setOf = new Map();
  for (const item of plan.items) {
    if (item.action !== 'move' || staying(item)) continue;
    let root = item;
    for (let n = 0; n < 9 && byPath.has(root.with); n++) root = byPath.get(root.with);
    const shared = fold(stemOf(root.name));
    let cut = item.name.length;
    while (cut && fold(item.name.slice(0, cut)) !== shared) cut--;
    if (!cut) continue;
    if (!sets.has(root.path)) sets.set(root.path, []);
    const set = sets.get(root.path);
    if (set.some((m) => m.item.name.toLowerCase() === item.name.toLowerCase())) continue;
    set.push({ item, cut });
    setOf.set(item.path, set);
  }
  // The first number that is free for every one of them: " 2" on one half alone would part them.
  const names = new Map();
  const nameSet = (set) => {
    for (let n = 1; ; n++) {
      const tried = set.map(({ item, cut }) => (n === 1 ? item.name : `${item.name.slice(0, cut)} ${n}${item.name.slice(cut)}`));
      if (!tried.every((name, k) => free(set[k].item.to, name))) continue;
      set.forEach(({ item }, k) => { names.set(item.path, tried[k]); used.add(joinPath(item.to, tried[k]).toLowerCase()); });
      return;
    }
  };

  for (const item of plan.items) {
    if (item.action === 'trash') { list.push({ from: item.path, to: null, action: 'trash', copyOf: item.copyOf, bytes: item.bytes }); continue; }
    if (item.action !== 'move') continue;
    if (staying(item)) {
      list.push({ from: item.path, to: item.path, action: 'stay', copyOf: item.copyOf, bytes: item.bytes });
      continue;
    }
    const set = setOf.get(item.path);
    if (set && set.length > 1 && !names.has(item.path)) nameSet(set);
    const name = names.get(item.path) || uniqueName(item.name, (candidate) => !free(item.to, candidate));
    const to = joinPath(item.to, name);
    used.add(to.toLowerCase());
    list.push({ from: item.path, to, action: 'move', renamed: name !== item.name, copyOf: item.copyOf, bytes: item.bytes });
  }
  return list;
}

/* ------------------------------------------------------------ validation */

function validatePlan(plan) {
  const bad = (message) => Object.assign(new Error(message), { code: 'bad-plan' });
  if (!plan || typeof plan !== 'object') throw bad('That is not a plan.');
  if (plan.schema !== SCHEMA) throw bad(`That is not a Just Sort plan (expected ${SCHEMA}).`);
  if (typeof plan.dest !== 'string' || !plan.dest) throw bad('The plan has no destination folder.');
  if (!['year', 'month'].includes(plan.by)) throw bad('The plan\'s "by" must be year or month.');
  if (!Array.isArray(plan.items)) throw bad('The plan has no list of files.');
  const seen = new Set();
  for (const item of plan.items) {
    if (!item || typeof item.path !== 'string' || !item.path) throw bad('A file in the plan has no path.');
    if (seen.has(item.path)) throw bad(`${item.path} is in the plan twice.`);
    seen.add(item.path);
    if (item.choice && !item.choice.skip && typeof item.choice.to !== 'string') throw bad(`The choice for ${baseName(item.path)} is neither a folder nor a skip.`);
    if (item.choice && item.choice.to && !/^([/\\]|[A-Za-z]:[/\\])/.test(item.choice.to)) throw bad(`The folder chosen for ${baseName(item.path)} is not a full path.`);
  }
  return true;
}

/* ------------------------------------------------------------------ text */

function humanSize(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  let u = -1;
  while (v >= 1000 && u < units.length - 1) { v /= 1000; u++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[u]}`;
}

// The command line's count with its noun (English only; the window and the engine use tn).
function many(n, one, plural = `${one}s`) { return `${n.toLocaleString('en-GB')} ${n === 1 ? one : plural}`; }

const justsortPlan = {
  SCHEMA, DEFAULT_BY, DEFAULT_FILE_DATE, DEFAULT_DUPLICATES, BUCKETS, REASON_WORDS, MIN_YEAR,
  kindOf, extOf, baseName, dirName, joinPath, uniqueName, isPackage,
  excludeByName, dateFromName, isoLocal, isoFromDate, chooseDate,
  dhash, hamming, sharpnessOf, lookOf, scoreOf, groupNear, keepNear, downscale,
  planSort, resolve, leftovers, progressOf, choose, moves, validatePlan, totalsOf,
  humanSize, many, useWords, words,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = justsortPlan;
} else if (typeof window !== 'undefined') {
  window.justsortPlan = justsortPlan;
}
