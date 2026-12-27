'use strict';

/*
 * Just Sort's engine: reads a pile, builds the plan, does the moves, keeps the
 * log, and puts everything back. Knows nothing about Electron. The decisions
 * are in plan.js; this is the part that touches the disk, so it is the part
 * that is careful.
 *
 * The rules it keeps, each with a test (test/safety.test.cjs):
 *   - nothing moves until applyPlan is called without dryRun;
 *   - every move is written to a log as it happens, so a stopped run is undoable;
 *   - a file is never written over: a taken name becomes "name 2";
 *   - across drives a file is copied, the copy is checked against the
 *     original byte for byte, and only then is the original removed;
 *   - trash is the system trash, never a delete;
 *   - undo puts a file back only if it is still the file that was moved, and
 *     never over something that has since appeared where it came from.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const plan = require('./plan.js');
const dates = require('./dates.cjs');
const { localOnly, program } = require('./binaries.cjs');
const { picture, graph } = require('./kit/picture.cjs');

/* ----------------------------------------------------------------- basics */

class Cancelled extends Error {
  constructor() { super('cancelled'); this.cancelled = true; this.code = 'cancelled'; }
}

function control() {
  return { cancelled: false, cancel() { this.cancelled = true; } };
}

// What this file says to a person goes through plan's words (plan.useWords):
// English for the command line, the window's language once main hands its
// words over.
const say = () => plan.words();

function failure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function check(ctl) { if (ctl && ctl.cancelled) throw new Cancelled(); }

/** The folder logs and saved bucket sets live in: the app's own data folder, named the same as the app. */
function dataDir() {
  if (process.env.JUSTSORT_DATA) return path.resolve(process.env.JUSTSORT_DATA);
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Just Sort');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Just Sort');
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'justsort');
}

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

/** What went wrong with one file, in a sentence for a person, and a word for a script. */
function explain(err, verb = 'move') {
  const code = err && err.code;
  if (err && err.sortCode) return { code: err.sortCode, message: err.message };
  if (code === 'ENOENT') return { code: 'missing', message: say().t('The file is not there any more.') };
  if (code === 'EACCES' || code === 'EPERM') {
    return { code: 'read-only', message: verb === 'moved back'
      ? say().t('It cannot be moved back: it, or the folder it is in, is locked against changes (a read-only disk, or a file from an old machine). Unlock it and run again.')
      : say().t('It is locked against changes, or so is the folder it is in (a read-only disk, or a file from an old machine). Unlock it and run again.') };
  }
  if (code === 'EROFS') return { code: 'read-only', message: say().t('That disk is read-only, so nothing can be moved off it.') };
  if (code === 'ENOSPC') return { code: 'no-space', message: say().t('The destination disk is full.') };
  if (code === 'EBUSY') return { code: 'read-only', message: say().t('Another program has the file open.') };
  return { code: 'failed', message: String((err && err.message) || err) };
}

/* ------------------------------------------------------------------- scan */

function within(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const PACKAGE_DETAIL = 'A library or app the Mac keeps as one item (a Photos library). Its insides are never sorted out of it.';

/** The name of the package a path is, or sits inside, or null. The path itself counts only as a folder. */
function packageAround(full) {
  const parts = full.split(/[\\/]+/).filter(Boolean);
  let isDir = false;
  try { isDir = fs.statSync(full).isDirectory(); } catch { /* not there: scan says so */ }
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    if ((!last || isDir) && plan.isPackage(parts[i])) return parts[i];
  }
  return null;
}

async function scan(paths, options = {}) {
  const { onProgress = () => {}, ctl = null } = options;
  const dest = options.dest ? path.resolve(options.dest) : null;
  const files = [];
  const excluded = [];
  const seen = new Set();
  let handled = 0;

  const leave = (full, reason, detail) => excluded.push({ path: full, name: path.basename(full), reason, detail });

  async function visit(target, from, named) {
    check(ctl);
    if (++handled % 200 === 0) { onProgress({ stage: 'scan', done: files.length, total: 0, fraction: 0, name: path.basename(target) }); await tick(); }
    const full = path.resolve(target);
    if (dest && within(full, dest)) { leave(full, 'inside-destination', 'It is already inside the folder the sorted files go into.'); return; }
    const byName = plan.excludeByName(path.basename(full));
    if (byName && !(named && !path.basename(full).startsWith('.'))) { leave(full, byName.reason, byName.detail); return; }
    let st;
    try { st = await fs.promises.lstat(full); } catch (err) {
      if (named) throw failure('usage', say().t('there is nothing at {path}.', { path: full }));
      leave(full, 'unreadable', explain(err).message); return;
    }
    if (st.isSymbolicLink()) { leave(full, 'symlink', 'A link, not a file. Links are not followed or moved.'); return; }
    if (st.isDirectory()) {
      if (plan.isPackage(path.basename(full))) { leave(full, 'package', PACKAGE_DETAIL); return; }
      let entries;
      try { entries = await fs.promises.readdir(full); } catch (err) { leave(full, 'unreadable', 'The folder cannot be read.'); return; }
      entries.sort();
      for (const entry of entries) await visit(path.join(full, entry), from || full, false);
      return;
    }
    if (!st.isFile()) { leave(full, 'special', 'Not an ordinary file (a device, pipe or socket).'); return; }
    if (seen.has(full)) return;
    seen.add(full);
    try { await fs.promises.access(full, fs.constants.R_OK); } catch { leave(full, 'unreadable', 'You do not have permission to read it.'); return; }
    files.push({ path: full, name: path.basename(full), bytes: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, from: from || null });
  }

  // A pile that is a package, or sits anywhere inside one (a Photos library's
  // originals folder, opened with Show Package Contents), is left whole. With
  // other piles beside it, it is left out with its reason and the rest is
  // sorted; alone, it is refused with that reason.
  const piles = [];
  for (const p of paths) {
    const full = path.resolve(p);
    const pkg = packageAround(full);
    if (pkg) leave(full, 'package', PACKAGE_DETAIL);
    else piles.push(p);
    if (pkg && paths.length === 1) throw failure('nothing-to-sort', say().t('{name} is a library or app the Mac keeps as one item, such as a Photos library. Just Sort leaves it whole and never sorts files out of it.', { name: pkg }));
  }
  if (!piles.length && paths.length) {
    const pkg = packageAround(path.resolve(paths[0]));
    throw failure('nothing-to-sort', say().t('{name} is a library or app the Mac keeps as one item, such as a Photos library. Just Sort leaves it whole and never sorts files out of it.', { name: pkg }));
  }
  for (const p of piles) await visit(p, null, true);
  const counts = { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), byReason: {} };
  for (const e of excluded) counts.byReason[e.reason] = (counts.byReason[e.reason] || 0) + 1;
  onProgress({ stage: 'scan', done: files.length, total: files.length, fraction: 1, name: '' });
  return { files, excluded, counts };
}

/* ------------------------------------------------------------------ dates */

function fileDateOf(f) {
  const times = [f.mtimeMs];
  if (f.birthtimeMs > 0) times.push(f.birthtimeMs);
  const valid = times.filter((t) => Number.isFinite(t) && t > 0);
  return valid.length ? plan.isoFromDate(new Date(Math.min(...valid))) : null;
}

async function readDates(files, options = {}) {
  const { onProgress = () => {}, ctl = null, ffprobe = null } = options;
  const out = [];
  let done = 0;
  for (const f of files) {
    check(ctl);
    const kind = plan.kindOf(f.name);
    const read = dates.readCamera(f.path, { ffprobe });
    const named = plan.dateFromName(f.name);
    const { date, source } = plan.chooseDate({ camera: read.date, name: named && named.date, edited: read.edited || null, file: fileDateOf(f) });
    out.push({ ...f, kind, date, source });
    if (++done % 25 === 0) { onProgress({ stage: 'dates', done, total: files.length, fraction: done / files.length, name: f.name }); await tick(); }
  }
  onProgress({ stage: 'dates', done: files.length, total: files.length, fraction: 1, name: '' });
  return out;
}

/* ------------------------------------------------------------------ hashing */

function hashFile(file, ctl) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
    stream.on('data', (chunk) => {
      hash.update(chunk);
      if (ctl && ctl.cancelled) stream.destroy(new Cancelled());
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Identical files are found by size first, then by sha256, so only candidates are read in full. */
async function findDuplicates(items, options = {}) {
  const { onProgress = () => {}, ctl = null } = options;
  const bySize = new Map();
  for (const it of items) {
    if (!it.bytes) continue;
    if (!bySize.has(it.bytes)) bySize.set(it.bytes, []);
    bySize.get(it.bytes).push(it);
  }
  const candidates = [...bySize.values()].filter((g) => g.length > 1).flat();
  const total = candidates.reduce((n, i) => n + i.bytes, 0);
  let done = 0;
  const hashes = new Map();
  for (const it of candidates) {
    check(ctl);
    try { hashes.set(it.path, await hashFile(it.path, ctl)); } catch (err) { if (err.cancelled) throw err; }
    done += it.bytes;
    onProgress({ stage: 'hash', done, total, fraction: total ? done / total : 1, name: it.name });
  }
  return items.map((it) => (hashes.has(it.path) ? { ...it, sha256: hashes.get(it.path) } : it));
}

/* ------------------------------------------------------ near duplicates */

function findFfmpeg(given) {
  const candidate = given || program('ffmpeg');
  if (!candidate) return null;
  const r = spawnSync(candidate, ['-version'], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 ? candidate : null;
}

/** A picture as it is shown: every tile of a phone's HEIC, turned as its tag says (kit/picture.cjs). Null if unreadable. */
function probePicture(file, ffprobe) {
  const ask = (more) => spawnSync(path.isAbsolute(ffprobe) && !exists(ffprobe) ? 'ffprobe' : ffprobe, localOnly(['-v', 'error', '-print_format', 'json', '-show_streams', ...more, file]), { encoding: 'utf8', timeout: 30000, maxBuffer: 1 << 25 });
  let probe = ask(['-show_stream_groups']);
  if (probe.status !== 0) probe = ask([]); // an ffprobe older than 7.0 knows no tile grids
  try { return probe.status === 0 ? picture(file, JSON.parse(probe.stdout)) : null; } catch { return null; }
}

/**
 * Width, height, sharpness and the 16x16 difference hash of one picture, read
 * through ffmpeg (the family's bundled build, or JUSTSORT_FFMPEG, or the PATH).
 * Returns null for a file ffmpeg cannot decode. `ffprobe` defaults to the one beside ffmpeg.
 */
function analyseImage(file, options = {}) {
  const ffmpeg = options.ffmpeg || findFfmpeg();
  if (!ffmpeg) throw failure('needs-ffmpeg', say().t('Finding look-alikes needs ffmpeg, and none was found. Install it, or set JUSTSORT_FFMPEG to its path.'));
  const ffprobe = options.ffprobe || path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  const shown = probePicture(file, ffprobe);
  if (!shown || !shown.width || !shown.height) return null;
  const { width: w, height: h } = shown;
  const width = 256;
  const height = Math.max(8, Math.round((256 * h) / w));
  // One run, two pictures one above the other: in gray for the hash, and in colour below it.
  const fit = `scale=${width}:${height}:flags=area`;
  const both = `split[g][c];[g]${fit},format=gray,format=rgb24[top];[c]${fit},format=rgb24[low];[top][low]vstack`;
  const size = width * height * 3;
  const r = spawnSync(ffmpeg, localOnly(['-v', 'error', ...shown.input, '-filter_complex', graph(shown, 0, both), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']), { maxBuffer: size * 2 + 4096, timeout: 60000 });
  if (r.status !== 0 || !r.stdout || r.stdout.length < size * 2) return null;
  const gray = r.stdout.subarray(0, size).filter((v, i) => i % 3 === 0);
  return { width: w, height: h, sharpness: plan.sharpnessOf(gray, width, height), dhash: plan.dhash(gray, width, height), ...plan.lookOf(r.stdout.subarray(size, size * 2), gray, width, height) };
}

/** Adds width, height, sharpness and dhash to every picture (exact copies are skipped: they follow their first). */
async function findNear(items, options = {}) {
  const { onProgress = () => {}, ctl = null } = options;
  const ffmpeg = options.ffmpeg || findFfmpeg();
  if (!ffmpeg) throw failure('needs-ffmpeg', say().t('Finding look-alikes needs ffmpeg, and none was found. Install it, or set JUSTSORT_FFMPEG to its path.'));
  // Identical files look the same, so each distinct content is analysed once and the answer shared.
  const pictures = items.filter((i) => i.kind === 'image' && i.bytes);
  const byContent = new Map();
  for (const it of pictures) {
    const key = it.sha256 ? `${it.bytes}:${it.sha256}` : it.path;
    if (!byContent.has(key)) byContent.set(key, []);
    byContent.get(key).push(it);
  }
  const found = new Map();
  let done = 0;
  for (const group of byContent.values()) {
    check(ctl);
    const a = analyseImage(group[0].path, { ffmpeg, ffprobe: options.ffprobe });
    if (a) for (const it of group) found.set(it.path, a);
    done += group.length;
    onProgress({ stage: 'look-alikes', done, total: pictures.length, fraction: done / pictures.length, name: group[0].name });
    await tick();
  }
  return items.map((it) => (found.has(it.path) ? { ...it, ...found.get(it.path) } : it));
}

/* ------------------------------------------------------------------- plan */

async function buildPlan(paths, options = {}) {
  const { dest, onProgress = () => {}, ctl = null } = options;
  if (!dest) throw failure('usage', say().t('Say where the sorted folders should go (--into).'));
  const destFull = path.resolve(dest);
  if (exists(destFull) && !fs.statSync(destFull).isDirectory()) throw failure('exists', say().t('{path} is a file, not a folder.', { path: destFull }));

  const scanned = await scan(paths, { dest: destFull, onProgress, ctl });
  if (!scanned.files.length) throw failure('nothing-to-sort', say().t('There is nothing to sort in that: no ordinary files were found.'));
  const read = await readDates(scanned.files, { onProgress, ctl, ffprobe: options.ffprobe });
  let hashed = await findDuplicates(read, { onProgress, ctl });
  const nearOn = options.near !== undefined && options.near !== null && options.near !== false;
  if (nearOn) hashed = await findNear(hashed, { onProgress, ctl, ffmpeg: options.ffmpeg, ffprobe: options.ffprobe });
  return plan.planSort(hashed, {
    dest: destFull, by: options.by, fileDate: options.fileDate, duplicates: options.duplicates, nearThreshold: nearOn ? (options.near === true ? 10 : options.near) : undefined,
    roots: paths.map((p) => path.resolve(p)), excluded: scanned.excluded,
  });
}

function savePlan(thePlan, file, { replace = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.part-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(thePlan, null, 1)}\n`);
  // Linked into place, so a file already there (another plan made the same
  // second, or one named with -o) is never written over. keep updating its
  // own plan file in place is the one replace.
  if (replace) { fs.renameSync(temp, file); return file; }
  try {
    try { fs.linkSync(temp, file); } catch (err) {
      // A drive with no hard links (exFAT, FAT, some network shares): copy,
      // still refusing a file that is already there.
      if (!['EPERM', 'ENOTSUP', 'EXDEV', 'EOPNOTSUPP', 'ENOSYS'].includes(err.code)) throw err;
      fs.copyFileSync(temp, file, fs.constants.COPYFILE_EXCL);
    }
  } catch (err) {
    fs.rmSync(temp, { force: true });
    if (err.code === 'EEXIST') throw failure('exists', say().t('There is already a file at {path}, and it was not written over.', { path: file }));
    throw err;
  }
  fs.rmSync(temp, { force: true });
  return file;
}

function loadPlan(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    throw failure(err.code === 'ENOENT' ? 'usage' : 'bad-plan', err.code === 'ENOENT' ? say().t('there is nothing at {path}.', { path: file }) : say().t('The plan at {path} cannot be read.', { path: file }));
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw failure('bad-plan', say().t('{name} is not a plan: it is not valid JSON.', { name: path.basename(file) })); }
  plan.validatePlan(parsed);
  // Re-derive everything that follows from the choices, so a hand-edited plan cannot disagree with itself.
  return plan.resolve(parsed);
}

/* ------------------------------------------------------------------ trash */

/**
 * The system trash. Returns where the file went when that is known, so undo
 * can bring it back. A trash that cannot be reached is an error, never a delete.
 */
function systemTrash(file) {
  if (process.env.JUSTSORT_TRASH_DIR) {
    const dir = path.resolve(process.env.JUSTSORT_TRASH_DIR);
    fs.mkdirSync(dir, { recursive: true });
    return moveInto(dir, file);
  }
  if (process.platform === 'darwin') {
    const bin = path.join(os.homedir(), '.Trash');
    try { return moveInto(bin, file); } catch (err) {
      if (err.code !== 'EXDEV') throw err;
    }
    const script = `tell application "Finder" to delete POSIX file ${JSON.stringify(file)}`;
    const r = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 30000 });
    if (r.status !== 0) throw failure('failed', say().t('The Mac would not put that in the Bin.'));
    return null;
  }
  if (process.platform === 'win32') {
    const ps = `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($args[0], 'OnlyErrorDialogs', 'SendToRecycleBin')`;
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps, file], { encoding: 'utf8', timeout: 30000 });
    if (r.status !== 0) throw failure('failed', say().t('Windows would not put that in the Recycle Bin.'));
    return null;
  }
  for (const [cmd, args] of [['gio', ['trash', file]], ['trash-put', [file]]]) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000 });
    if (r.status === 0) return null;
  }
  throw failure('failed', say().t('There is no trash to use here (gio or trash-put), and nothing is ever deleted outright.'));
}

function moveInto(dir, file) {
  const name = plan.uniqueName(path.basename(file), (n) => exists(path.join(dir, n)));
  const to = path.join(dir, name);
  fs.renameSync(file, to); // EXDEV propagates: a trash on another drive is not ours to cross
  return to;
}

/* --------------------------------------------------------- moving a file */

const PLAIN_FALLBACK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'ENOSYS', 'EMLINK']);

function sleepless() { /* placeholder so a future wait has one place */ }

function removeOriginal(from, to, mode) {
  try { fs.unlinkSync(from); return; } catch (err) {
    if ((err.code === 'EPERM' || err.code === 'EACCES') && process.platform === 'win32') {
      // A read-only file from an old machine: Windows will not delete it until the flag is off.
      fs.chmodSync(from, 0o666);
      fs.unlinkSync(from);
      try { fs.chmodSync(to, mode & 0o777); } catch { /* mode is best effort */ }
      return;
    }
    throw err;
  }
}

/** Does a file at `to` already exist? Never follows a link. */
function taken(to) { return exists(to); }

/** Hard-links `from` to a name that must not exist yet. Throws EEXIST if it does. */
function linkExclusive(from, to) {
  try { fs.linkSync(from, to); return 'link'; } catch (err) {
    if (err.code === 'EEXIST') throw err;
    if (err.code === 'EXDEV') throw err;
    if (PLAIN_FALLBACK.has(err.code)) {
      if (taken(to)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      fs.renameSync(from, to);
      return 'renamed';
    }
    throw err;
  }
}

async function copyVerified(from, to, st, ctl) {
  const temp = path.join(path.dirname(to), `.${path.basename(to)}.part-${process.pid.toString(36)}`);
  try {
    fs.copyFileSync(from, temp, fs.constants.COPYFILE_EXCL);
    const [a, b] = await Promise.all([hashFile(from, ctl), hashFile(temp, ctl)]);
    if (a !== b) throw failure('verify-failed', say().t('The copy did not match the original, so the original was kept and the copy removed.'), { sortCode: 'verify-failed' });
    try { fs.utimesSync(temp, st.atime, st.mtime); } catch { /* best effort */ }
    try { fs.chmodSync(temp, st.mode & 0o7777); } catch { /* best effort */ }
    const how = linkExclusive(temp, to);
    if (how === 'link') fs.unlinkSync(temp);
    return a;
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* not made */ }
    throw err;
  }
}

/**
 * Moves one file into `dir` as `name`. With `numbered`, a taken name becomes
 * "name 2"; without, a taken name is a conflict. Returns where it ended up.
 */
async function placeFile(from, dir, name, { numbered, ctl }) {
  const st = fs.statSync(from);
  let candidate = name;
  for (let attempt = 0; ; attempt++) {
    const to = path.join(dir, candidate);
    try {
      let how;
      let sha = null;
      try {
        how = linkExclusive(from, to) === 'link' ? 'rename' : 'rename';
        if (how && exists(from) && exists(to) && fs.statSync(from).ino === fs.statSync(to).ino && process.platform !== 'win32') {
          removeOriginal(from, to, st.mode);
        } else if (exists(from) && exists(to) && process.platform === 'win32' && fs.statSync(from).ino === fs.statSync(to).ino) {
          removeOriginal(from, to, st.mode);
        }
      } catch (err) {
        if (err.code !== 'EXDEV') {
          if (exists(to) && exists(from) && fs.statSync(from).ino === fs.statSync(to).ino && err.code !== 'EEXIST') {
            // The link was made but the original would not go: put things back as they were.
            try { fs.unlinkSync(to); } catch { /* nothing to undo */ }
          }
          throw err;
        }
        sha = await copyVerified(from, to, st, ctl);
        how = 'copy';
        try { removeOriginal(from, to, st.mode); } catch (e) {
          try { fs.unlinkSync(to); } catch { /* gone */ }
          throw e;
        }
      }
      return { to, how, sha256: sha };
    } catch (err) {
      if (err.code === 'EEXIST') {
        if (!numbered) throw failure('conflict', say().t('Something is already there, so nothing was put over it.'), { sortCode: 'conflict' });
        candidate = plan.uniqueName(name, (n) => n === name ? false : (n === candidate || taken(path.join(dir, n))));
        if (candidate === name || attempt > 10000) candidate = plan.uniqueName(name, (n) => taken(path.join(dir, n)));
        continue;
      }
      throw err;
    }
  }
}

/** mkdir -p that says which folders it made, so the log can take them away again on undo. */
function makeDirs(dir) {
  const made = [];
  let at = dir;
  while (!exists(at)) { made.unshift(at); const up = path.dirname(at); if (up === at) break; at = up; }
  fs.mkdirSync(dir, { recursive: true });
  return made;
}

/* ------------------------------------------------------------------ logs */

function logsDir(dir) { return path.join(dir || dataDir(), 'logs'); }

// Names sort by time, and "the latest sort" is the last name: so two logs made in the same second
// (a quick run, a test) must still sort in the order they were made, by milliseconds, and never
// by the random tail. A log made in this process always sorts after the one before it.
let lastLogAt = 0;
function newLogName() {
  lastLogAt = Math.max(Date.now(), lastLogAt + 1);
  const stamp = new Date(lastLogAt).toISOString().replace(/[-:.]/g, '').replace(/Z$/, '');
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}.jsonl`;
}

function readLog(file) {
  const lines = [];
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    try { lines.push(JSON.parse(raw)); } catch { /* a line cut short by a crash is ignored */ }
  }
  return lines;
}

function appendLog(file, record) {
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

function logState(file) {
  const lines = readLog(file);
  const header = lines.find((l) => l.type === 'header') || {};
  const moves = lines.filter((l) => l.type === 'move');
  const trashed = lines.filter((l) => l.type === 'trash');
  const done = new Set(lines.filter((l) => l.type === 'restored' || l.type === 'gone').map((l) => l.to || l.from));
  const undone = lines.some((l) => l.type === 'undone');
  return { lines, header, moves, trashed, done, undone };
}

function listLogs(options = {}) {
  const dir = logsDir(options.dataDir);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort().reverse(); } catch { return []; }
  return names.map((name) => {
    const file = path.join(dir, name);
    const s = logState(file);
    return { file, at: s.header.at || null, moved: s.moves.length, trashed: s.trashed.length, undone: s.undone };
  });
}

/* ------------------------------------------------------------------ apply */

// Files up to this size are hashed as they are moved, so undo can check their contents, not only size and time.
const SMALL = 32 * 1024 * 1024;

// What went to the trash is counted as that: it may be a look-alike, not a duplicate. Plain English: no window shows it.
function summary(result, thePlan) {
  const w = say();
  const total = thePlan ? thePlan.items.length : result.moved + result.copiesMoved + result.trashed + result.left + result.failed;
  const parts = [];
  const months = thePlan && thePlan.by === 'month';
  if (result.byPass.pass1) parts.push(months ? w.t('{n} into months', { n: w.num(result.byPass.pass1) }) : w.t('{n} into years', { n: w.num(result.byPass.pass1) }));
  if (result.byPass.pass2) parts.push(w.t('{n} into your buckets', { n: w.num(result.byPass.pass2) }));
  if (result.copiesMoved) parts.push(w.tn(result.copiesMoved, '{n} duplicate', '{n} duplicates'));
  if (result.trashed) parts.push(`${result.trashed} to the trash`);
  if (result.left) parts.push(w.tn(result.left, '{n} left where it was', '{n} left where they were'));
  parts.push(w.tn(result.failed, '{n} error', '{n} errors'));
  return w.t('{total}: {parts}', { total: w.tn(total, '{n} file', '{n} files'), parts: parts.join(', ') });
}

async function applyPlan(thePlan, options = {}) {
  const { dryRun = false, onProgress = () => {}, ctl = null } = options;
  plan.validatePlan(thePlan);
  const resolved = plan.resolve(thePlan);
  const list = plan.moves(resolved, { exists });
  const itemByPath = new Map(resolved.items.map((i) => [i.path, i]));
  const result = {
    dryRun, log: null, moved: 0, trashed: 0, copiesMoved: 0, stayed: 0,
    left: resolved.items.filter((i) => i.action === 'leave').length,
    skipped: resolved.items.filter((i) => i.pass === 2 && i.choice && i.choice.skip).length,
    failed: 0, bytes: 0, errors: [], byPass: { pass1: 0, pass2: 0 }, trashedFiles: [],
  };

  if (dryRun) {
    result.moves = list;
    for (const m of list) {
      const item = itemByPath.get(m.from);
      if (m.action === 'move') { if (m.copyOf) result.copiesMoved++; else { result.moved++; result.byPass[item.pass === 2 ? 'pass2' : 'pass1']++; } result.bytes += m.bytes; }
      else if (m.action === 'trash') { result.trashed++; result.trashedFiles.push(m.from); }
      else if (m.action === 'stay') result.stayed++;
    }
    result.summary = summary(result, resolved);
    return result;
  }

  const dir = logsDir(options.dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, newLogName());
  result.log = log;
  appendLog(log, { type: 'header', schema: 'justsort.log/1', at: new Date().toISOString(), plan: { dest: resolved.dest, by: resolved.by, roots: resolved.roots } });
  const trash = options.trash || systemTrash;
  const made = new Set();
  const noted = new Set();
  let cancelled = false;

  // A plan can be old by now. Nothing is trashed unless it is still what the plan saw, and so is what stays in its place.
  const nowAt = new Map();
  const asPlanned = async (item, at) => {
    let st;
    try { st = fs.lstatSync(at); } catch { return false; }
    if (!st.isFile() || st.size !== item.bytes) return false;
    if (item.sha256) return (await hashFile(at, ctl)) === item.sha256;
    return !item.mtimeMs || Math.abs(st.mtimeMs - item.mtimeMs) <= 2500;
  };
  const keptFor = (item) => {
    if (item.copyOf) { const first = itemByPath.get(item.copyOf); return !first ? [] : first.action === 'trash' ? keptFor(first) : [first]; }
    const group = item.reject && (resolved.near || []).find((g) => g.id === item.nearGroup);
    return group ? group.items.map((p) => itemByPath.get(p)).filter((i) => i && i.action !== 'trash' && !(plan.hamming(i.dhash, item.dhash) > resolved.nearThreshold)) : [];
  };
  // Asked once for each file, before it goes: what belongs to a photo is trashed only if the photo may be.
  const verdicts = new Map();
  const mayTrash = async (item) => {
    if (!verdicts.has(item.path)) {
      const owner = item.with && itemByPath.get(item.with);
      let may = await asPlanned(item, item.path);
      if (may && owner) may = await mayTrash(owner);
      else if (may) {
        const kept = keptFor(item);
        may = !kept.length;
        for (const k of kept) if (!may) may = await asPlanned(k, nowAt.get(k.path) || k.path);
      }
      verdicts.set(item.path, may);
    }
    return verdicts.get(item.path);
  };

  let n = 0;
  for (const m of list) {
    if (ctl && ctl.cancelled) { cancelled = true; break; }
    const item = itemByPath.get(m.from);
    try {
      if (m.action === 'stay') { result.stayed++; continue; }
      let st;
      try { st = fs.lstatSync(m.from); } catch (err) { throw err; }
      if (!st.isFile()) throw failure('failed', say().t('It is no longer an ordinary file.'));
      if (m.action === 'trash') {
        if (!(await mayTrash(item))) throw failure('changed', say().t('It, or the file to be kept in its place, has changed or gone since the plan was made, so it was left where it is.'), { sortCode: 'changed' });
        appendLog(log, { type: 'intent', from: m.from });
        const trashedTo = await trash(m.from);
        appendLog(log, { type: 'trash', from: m.from, bytes: st.size, mtimeMs: st.mtimeMs, sha256: item.sha256 || null, trashedTo: trashedTo || null });
        result.trashed++;
        result.trashedFiles.push(m.from);
        continue;
      }
      const toDir = path.dirname(m.to);
      for (const d of makeDirs(toDir)) { if (!made.has(d)) { made.add(d); appendLog(log, { type: 'mkdir', path: d }); } }
      const dirAt = path.dirname(m.from);
      if (!noted.has(dirAt)) { noted.add(dirAt); try { appendLog(log, { type: 'dirtime', path: dirAt, mtimeMs: fs.statSync(dirAt).mtimeMs }); } catch { /* best effort */ } }
      let known = st.size === item.bytes && Math.abs(st.mtimeMs - item.mtimeMs) < 1 ? item.sha256 || null : null;
      if (!known && st.size <= SMALL) known = await hashFile(m.from, ctl);
      appendLog(log, { type: 'intent', from: m.from, to: m.to });
      const placed = await placeFile(m.from, toDir, path.basename(m.to), { numbered: true, ctl });
      nowAt.set(m.from, placed.to);
      appendLog(log, { type: 'move', from: m.from, to: placed.to, bytes: st.size, mtimeMs: st.mtimeMs, sha256: placed.sha256 || known, how: placed.how });
      result.bytes += st.size;
      if (m.copyOf) result.copiesMoved++;
      else { result.moved++; result.byPass[item.pass === 2 ? 'pass2' : 'pass1']++; }
    } catch (err) {
      if (err.cancelled) { cancelled = true; break; }
      const said = explain(err);
      result.failed++;
      result.errors.push({ path: m.from, code: said.code, message: said.message });
      appendLog(log, { type: 'error', from: m.from, code: said.code, message: said.message });
      if (said.code === 'no-space') {
        // The rest are never tried. They are where they were, and the result says so.
        const untried = list.length - n - 1;
        if (untried > 0) {
          result.left += untried;
          result.untried = untried;
          result.errors.push({ path: path.dirname(m.to || m.from), code: 'no-space', message: say().tn(untried, 'The destination is full, so {n} more file was not tried. It is where it was.', 'The destination is full, so {n} more files were not tried. They are where they were.') });
        }
        break;
      }
    } finally {
      if (++n % 10 === 0 || n === list.length) { onProgress({ stage: 'apply', done: n, total: list.length, fraction: list.length ? n / list.length : 1, name: m.from ? path.basename(m.from) : '' }); await tick(); }
    }
  }
  result.summary = summary(result, resolved);
  appendLog(log, { type: 'end', cancelled, summary: result.summary, moved: result.moved, failed: result.failed, untried: result.untried || 0 });
  if (cancelled) throw Object.assign(new Cancelled(), { log, result });
  return result;
}

/* ------------------------------------------------------------------- undo */

function sameFile(file, entry) {
  let st;
  try { st = fs.lstatSync(file); } catch { return 'missing'; }
  if (!st.isFile() || st.size !== entry.bytes) return 'changed';
  // A copy across drives keeps the time to the second; a FAT disk only holds even seconds.
  if (Math.abs(st.mtimeMs - entry.mtimeMs) > 2500) return 'changed';
  return 'same';
}

async function undo(logFile, options = {}) {
  const { onProgress = () => {}, ctl = null } = options;
  let file = logFile;
  if (!file) {
    const next = listLogs(options).find((l) => !l.undone && (l.moved || l.trashed));
    if (!next) throw failure('nothing-to-undo', say().t('There is no sort to undo.'));
    file = next.file;
  }
  if (!exists(file)) throw failure('usage', `there is nothing at ${file}.`);
  const state = logState(file);
  if (state.header.schema !== 'justsort.log/1') throw failure('bad-plan', say().t('{name} is not a Just Sort log.', { name: path.basename(file) }));
  if (state.undone) throw failure('nothing-to-undo', say().t('That sort has already been undone.'));

  // A move that was started and not finished (a crash) still counts if the file is where it was heading.
  const finished = new Set(state.moves.map((m) => m.from));
  const entries = [...state.moves];
  for (const l of state.lines) {
    if (l.type === 'intent' && l.to && !finished.has(l.from) && !exists(l.from) && exists(l.to)) {
      const st = fs.statSync(l.to);
      entries.push({ type: 'move', from: l.from, to: l.to, bytes: st.size, mtimeMs: st.mtimeMs, sha256: null, how: 'rename' });
    }
  }
  const trashEntries = state.trashed;
  const result = { log: file, at: state.header.at || null, roots: (state.header.plan || {}).roots || [], restored: 0, missing: 0, conflicts: 0, trashLeft: 0, foldersRemoved: 0, errors: [] };
  // A folder renamed after files went into it is written to the log as a rename, so the files are still found.
  const renames = state.lines.filter((l) => l.type === 'rename');
  const remap = (p) => {
    let out = p;
    for (const r of renames) if (out === r.from || out.startsWith(r.from + path.sep)) out = r.to + out.slice(r.from.length);
    return out;
  };
  const todo = entries.filter((e) => !state.done.has(e.to)).map((e) => ({ ...e, key: e.to, from: remap(e.from), to: remap(e.to) }));
  const total = todo.length + trashEntries.length;
  let n = 0;

  for (const entry of [...todo].reverse()) {
    check(ctl);
    n++;
    const found = sameFile(entry.to, entry);
    if (found === 'missing') {
      result.missing++;
      // With its folder gone too (renamed, or a drive that is away) the file may well be there to put back later.
      if (exists(path.dirname(entry.to))) appendLog(file, { type: 'gone', to: entry.key });
      else result.errors.push({ path: entry.to, code: 'missing', message: say().t('The file is not there any more.') });
      continue;
    }
    if (found === 'changed') {
      result.conflicts++;
      result.errors.push({ path: entry.to, code: 'conflict', message: say().t('It has been changed since it was moved, so it was left where it is.') });
      continue;
    }
    if (entry.sha256 && (await hashFile(entry.to, ctl)) !== entry.sha256) {
      result.conflicts++;
      result.errors.push({ path: entry.to, code: 'conflict', message: say().t('Its contents are not what was moved, so it was left where it is.') });
      continue;
    }
    try {
      makeDirs(path.dirname(entry.from));
      await placeFile(entry.to, path.dirname(entry.from), path.basename(entry.from), { numbered: false, ctl });
      appendLog(file, { type: 'restored', to: entry.key, from: entry.from });
      result.restored++;
    } catch (err) {
      if (err.cancelled) throw err;
      const said = explain(err, 'moved back');
      result.conflicts += said.code === 'conflict' ? 1 : 0;
      if (said.code !== 'conflict') result.errors.push({ path: entry.to, code: said.code, message: said.message });
      else result.errors.push({ path: entry.from, code: 'conflict', message: say().t('Something is now where this file came from, so it was left where it is, and nothing was written over.') });
    }
    if (n % 10 === 0) { onProgress({ stage: 'undo', done: n, total, fraction: n / total, name: path.basename(entry.to) }); await tick(); }
  }

  for (const t of trashEntries) {
    check(ctl);
    if (state.done.has(t.trashedTo || t.from)) continue;
    if (t.trashedTo && exists(t.trashedTo) && !exists(t.from)) {
      try {
        makeDirs(path.dirname(t.from));
        await placeFile(t.trashedTo, path.dirname(t.from), path.basename(t.from), { numbered: false, ctl });
        appendLog(file, { type: 'restored', to: t.trashedTo, from: t.from });
        result.restored++;
        continue;
      } catch (err) { if (err.cancelled) throw err; }
    }
    result.trashLeft++;
    result.errors.push({ path: t.from, code: 'in-trash', message: say().t('It is in the trash. Put it back from there by hand.') });
  }

  // Folders the files came out of get their old modified time back.
  for (const l of state.lines) {
    if (l.type === 'dirtime' && exists(l.path)) { try { fs.utimesSync(l.path, new Date(l.mtimeMs), new Date(l.mtimeMs)); } catch { /* best effort */ } }
  }

  // Take away the folders the sort made, deepest first, only if they are empty.
  for (const l of [...state.lines].reverse()) {
    if (l.type !== 'mkdir') continue;
    try { fs.rmdirSync(remap(l.path)); result.foldersRemoved++; } catch { /* not empty, or gone */ }
  }

  onProgress({ stage: 'undo', done: total, total, fraction: 1, name: '' });
  if (!result.conflicts && !result.trashLeft && !result.errors.length) appendLog(file, { type: 'undone', at: new Date().toISOString() });
  return result;
}

/* -------------------------------------------------------------- one file */

const BROWSER_IMAGES = new Set(['jpg', 'jpeg', 'jfif', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif']);
const FRAME_IMAGES = new Set(['heic', 'heif', 'tif', 'tiff']);

function textExcerpt(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(bytes, 8192));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const slice = buf.subarray(0, n);
    if (slice.includes(0)) return null;
    const text = slice.toString('utf8');
    if (text.includes('�') && n < bytes) { /* a cut multibyte tail is fine */ }
    return text.split(/\r?\n/).slice(0, 40).join('\n');
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

function describeFile(file) {
  const st = fs.statSync(file);
  const name = path.basename(file);
  const kind = plan.kindOf(name);
  const ext = plan.extOf(name);
  const camera = dates.readCamera(file, { wantThumbnail: true });
  const named = plan.dateFromName(name);
  const picked = plan.chooseDate({ camera: camera.date, name: named && named.date, file: fileDateOf({ mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs }) });
  let preview = 'generic';
  if (kind === 'image' && BROWSER_IMAGES.has(ext)) preview = 'image';
  else if (FRAME_IMAGES.has(ext) || kind === 'video') preview = 'frame';
  else if (ext === 'pdf') preview = 'pdf';
  else if (kind === 'text') preview = 'text';
  if (kind === 'image' && !BROWSER_IMAGES.has(ext) && !FRAME_IMAGES.has(ext)) preview = camera.thumbnail ? 'image' : 'generic';
  return {
    path: file, name, bytes: st.size, kind, date: picked.date, source: picked.source, preview,
    textExcerpt: kind === 'text' ? textExcerpt(file, st.size) : null,
    thumbnail: camera.thumbnail,
  };
}

/* --------------------------------------------------------- bucket sets */

function bucketsDir(dir) { return path.join(dir || dataDir(), 'buckets'); }

function bucketFile(name, dir) {
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/.test(String(name))) {
    throw failure('usage', say().t('A bucket set name is 1 to 60 letters, numbers, spaces, dots, dashes or underscores, starting with a letter or number.'));
  }
  return path.join(bucketsDir(dir), `${name}.json`);
}

function listBucketSets(options = {}) {
  try {
    return fs.readdirSync(bucketsDir(options.dataDir)).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).sort();
  } catch { return []; }
}

function loadBucketSet(name, options = {}) {
  const file = bucketFile(name, options.dataDir);
  if (!exists(file)) throw failure('usage', say().t('There is no bucket set called {name}.', { name }));
  return JSON.parse(fs.readFileSync(file, 'utf8')).buckets;
}

function saveBucketSet(name, buckets, options = {}) {
  const file = bucketFile(name, options.dataDir);
  const clean = {};
  for (const key of plan.BUCKETS) {
    if (buckets[key] === undefined || buckets[key] === null || buckets[key] === '') continue;
    if (!path.isAbsolute(buckets[key])) throw failure('usage', say().t('Bucket {key}: {path} is not a full folder path.', { key, path: buckets[key] }));
    clean[key] = buckets[key];
  }
  for (const key of Object.keys(buckets)) if (!plan.BUCKETS.includes(key)) throw failure('usage', say().t('Buckets are numbered 1 to 9, not {key}.', { key }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ name, buckets: clean }, null, 1)}\n`);
  return clean;
}

function deleteBucketSet(name, options = {}) {
  const file = bucketFile(name, options.dataDir);
  if (!exists(file)) throw failure('usage', say().t('There is no bucket set called {name}.', { name }));
  fs.unlinkSync(file);
}

module.exports = {
  control, Cancelled, dataDir,
  scan, readDates, findDuplicates, findNear, analyseImage, buildPlan, savePlan, loadPlan,
  applyPlan, undo, listLogs, newLogName, summary, describeFile,
  listBucketSets, loadBucketSet, saveBucketSet, deleteBucketSet,
  hashFile, systemTrash, explain,
  // Used by hand.cjs (the session) below.
  exists, logState, appendLog, findFfmpeg, probePicture,
};

// The automatic pass on its own and the hand pass as a session (createSession,
// autoPass, SORT_DEFAULTS). Installed here so a caller requires one file.
Object.assign(module.exports, require('./hand.cjs')(module.exports));
// preview(file): what the window shows for a file of any kind (src/preview.cjs).
Object.assign(module.exports, require('./preview.cjs')(module.exports));
