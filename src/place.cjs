'use strict';

/*
 * Your place: the file that lets a sort be left and carried on.
 *
 * While the person sorts, the session (hand.cjs) hands a snapshot of itself to
 * save() after every move, folder change, skip and undo. A snapshot holds only
 * paths and small facts about files (names, sizes, dates), never what is in
 * them. It goes in one small file in the app's own data folder, written to a
 * temporary name and then renamed over the old one, so a power cut leaves the
 * old place or the new one, never half of either.
 *
 * Reading it back is not trusted. A file that is not there is no place; one
 * that cannot be read or is not shaped right is ignored with a plain note and
 * is never half used. clean() then takes a read snapshot against the disk:
 * a waiting or skipped file that is gone, or that is not inside the pile (or
 * the folder a pass sorts), drops out quietly and is counted. That is the only
 * guard a snapshot gets, and it is the same rule the live session keeps: a
 * session lists the files it can touch, and a snapshot can only shrink that
 * list, never add to it.
 *
 * Nothing here knows Electron. test/place.test.cjs runs it on real files.
 */

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = 'justsort.place/1';
const NAME = 'place.json';
const NAMED = 5; // how many dropped files are named; the rest are only counted
const STATUS = Object.freeze({ waiting: 'w', skipped: 's', moved: 'm' });

const fileOf = (dir) => path.join(dir, NAME);

function damaged(why) {
  return Object.assign(new Error(why), { code: 'damaged' });
}

/** Writes the snapshot atomically (temp name, then rename). A finished sort (nothing left) clears the place instead. */
function save(dir, snap) {
  if (!snap) return false;
  if (snap.left === 0) { clear(dir); return false; }
  fs.mkdirSync(dir, { recursive: true });
  const target = fileOf(dir);
  const temp = `${target}.${process.pid}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(snap));
    try { fs.fsyncSync(fd); } catch { /* not every file system can */ }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, target);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* nothing to clean */ }
    throw err;
  }
  return true;
}

function clear(dir) {
  try { fs.unlinkSync(fileOf(dir)); } catch { /* already none */ }
  try {
    for (const n of fs.readdirSync(dir)) if (n.startsWith(`${NAME}.`) && n.endsWith('.tmp')) fs.unlinkSync(path.join(dir, n));
  } catch { /* the folder may not be there */ }
}

const isStr = (x) => typeof x === 'string' && x.length > 0;
const isAbs = (x) => isStr(x) && path.isAbsolute(x) && path.resolve(x) === x;

/** Checks the shape, so nothing later has to guess. Throws a 'damaged' error naming the problem. */
function validate(snap) {
  const bad = (m) => { throw damaged(m); };
  if (!snap || typeof snap !== 'object' || snap.schema !== SCHEMA) bad('not a saved place');
  if (!Array.isArray(snap.roots) || !snap.roots.length || !snap.roots.every(isAbs)) bad('no pile');
  if (!snap.settings || typeof snap.settings !== 'object') bad('no settings');
  for (const k of ['seq', 'nextPass', 'nextFolder']) if (!Number.isInteger(snap[k])) bad(`no ${k}`);
  if (!Array.isArray(snap.plans) || !Array.isArray(snap.sets) || !Array.isArray(snap.passes) || !snap.passes.length) bad('no passes');
  if (!Array.isArray(snap.stack)) bad('no place in the passes');
  for (const pl of snap.plans) {
    if (!pl || !isAbs(pl.dest) || !['year', 'month'].includes(pl.by) || !Array.isArray(pl.items)) bad('a damaged list of files');
    for (const it of pl.items) if (!it || !isAbs(it.path) || !isStr(it.name)) bad('a damaged file in the list');
  }
  for (const set of snap.sets) {
    if (!set || !Array.isArray(set.folders)) bad('a damaged list of folders');
    if (set.override !== null && !isAbs(set.override)) bad('a damaged folder');
    if (set.base !== null && !isAbs(set.base)) bad('a damaged folder');
    for (const f of set.folders) if (!f || !Number.isInteger(f.id) || !isStr(f.name) || !isAbs(f.path) || typeof f.made !== 'boolean') bad('a damaged folder');
  }
  for (const p of snap.passes) {
    if (!p || !Number.isInteger(p.id) || !['pile', 'folder', 'review'].includes(p.kind)) bad('a damaged pass');
    if (!snap.plans[p.plan] || !snap.sets[p.set]) bad('a pass with nothing to sort');
    if (!Array.isArray(p.entries) || typeof p.status !== 'string' || p.status.length !== p.entries.length || !p.entries.every(isAbs)) bad('a damaged pass');
    if (![...p.status].every((c) => c === 'w' || c === 's' || c === 'm')) bad('a damaged pass');
    if (!Array.isArray(p.batches)) bad('a damaged pass');
    for (const b of p.batches) {
      if (!b || !Number.isInteger(b.seq) || !['move', 'date'].includes(b.kind) || !isAbs(b.log) || !Array.isArray(b.files)) bad('a damaged move');
      for (const f of b.files) if (!f || !isAbs(f.from) || !isAbs(f.to)) bad('a damaged move');
    }
  }
  return snap;
}

/** Reads the place. { state: 'none' } | { state: 'ok', snap } | { state: 'damaged', note }. Never throws. */
function load(dir, note = 'Your saved place could not be read, so it was left out. Start sorting again.') {
  let text;
  try { text = fs.readFileSync(fileOf(dir), 'utf8'); } catch (err) {
    if (err && err.code === 'ENOENT') return { state: 'none' };
    return { state: 'damaged', note };
  }
  try {
    return { state: 'ok', snap: validate(JSON.parse(text)) };
  } catch {
    return { state: 'damaged', note };
  }
}

const within = (file, dir) => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const isFile = (p) => { try { return fs.lstatSync(p).isFile(); } catch { return false; } };

/**
 * Checks a read snapshot against the disk and returns what can be carried on
 * with, plus how many files dropped out. Returns { snap, dropped, sorted,
 * left }; the snap is a copy, the one passed in is not changed.
 *
 *   - a waiting or skipped file that is gone, is not an ordinary file, or is
 *     not inside the pile (a pile pass) or the folder it sorts (a folder pass)
 *     drops out, with its place in the plan (only the pile's are counted: what the person sees;
 *     a pass over a folder or over the skipped just loses them);
 *   - a move whose log is not in the app's own logs folder, or is gone, is
 *     forgotten (it could not be undone from a log that is not there);
 *   - a file a move lists is kept only if it now sits inside a folder the
 *     session holds.
 * Files already sorted stay where they are and stay sorted.
 */
function clean(snap, { dataDir } = {}) {
  validate(snap);
  const logs = dataDir ? path.join(dataDir, 'logs') : null;
  const next = JSON.parse(JSON.stringify(snap));
  const folderPaths = next.sets.flatMap((s) => s.folders.map((f) => f.path));
  const folderById = new Map(next.sets.flatMap((s) => s.folders.map((f) => [f.id, f])));
  const droppedByPlan = next.plans.map(() => new Set());
  let dropped = 0;
  const droppedNames = [];
  for (const p of next.passes) {
    const bound = p.kind === 'folder' ? (folderById.get(p.folderId) || {}).path : null;
    const entries = [];
    let status = '';
    p.entries.forEach((file, i) => {
      const code = p.status[i];
      const fits = p.kind === 'folder' ? !!bound && path.dirname(file) === bound : next.roots.some((r) => within(file, r));
      if (code === 'm') { entries.push(file); status += code; return; }
      if (fits && isFile(file)) { entries.push(file); status += code; return; }
      droppedByPlan[p.plan].add(file);
      if (p.kind === 'pile') { dropped++; if (droppedNames.length < NAMED && !droppedNames.includes(path.basename(file))) droppedNames.push(path.basename(file)); }
    });
    p.entries = entries;
    p.status = status;
    p.batches = p.batches.filter((b) => (!logs || within(b.log, logs)) && fs.existsSync(b.log))
      .map((b) => ({ ...b, files: b.files.filter((f) => folderPaths.some((d) => within(f.to, d))) }));
  }
  next.plans.forEach((pl, i) => {
    const gone = droppedByPlan[i];
    // A file that is waiting in one pass and gone in another is gone everywhere.
    pl.items = pl.items.filter((it) => !gone.has(it.path));
  });
  const counts = countsOf(next);
  next.sorted = counts.sorted;
  next.left = counts.left;
  next.total = counts.total;
  return { snap: next, dropped, droppedNames, sorted: counts.sorted, left: counts.left, total: counts.total };
}

/**
 * Every path a saved place already knows about, so a scan of the pile can tell
 * what is new: the files it lists (waiting, skipped, sorted), both ends of
 * every move it logged, and (via `moved`, read from the logs by the caller) the
 * files the first pass by date moved or trashed. Anything inside a folder the
 * person sorts into is also not new: Just Sort put it there, or they did.
 */
function known(snap, moved = []) {
  const files = new Set(moved);
  for (const pl of snap.plans) for (const it of pl.items) files.add(it.path);
  for (const p of snap.passes) {
    for (const e of p.entries) files.add(e);
    for (const b of p.batches) for (const f of b.files) { files.add(f.from); files.add(f.to); }
  }
  const folders = snap.sets.flatMap((s) => [...s.folders.map((f) => f.path), s.override, s.base]).filter(Boolean);
  return { has: (file) => files.has(file) || folders.some((d) => within(file, d)) };
}

/** How many of the pile are sorted and how many are left (waiting or set aside), from a snapshot. */
function countsOf(snap) {
  const pile = snap.passes.find((p) => p.kind === 'pile') || snap.passes[0];
  let moved = 0;
  let left = 0;
  for (const c of pile.status) { if (c === 'm') moved++; else left++; }
  const d = snap.dateResult && !snap.dateUndone ? (snap.dateResult.moved || 0) + (snap.dateResult.copiesMoved || 0) : 0;
  return { sorted: moved + d, left, total: pile.entries.length + d };
}

/** The same pile, said as the dropped paths? True when both name the same set of places (the order does not matter). */
function samePile(snap, paths, realOf = (p) => path.resolve(p)) {
  const a = snap.roots.map(realOf).sort();
  const b = (paths || []).map((p) => realOf(String(p))).sort();
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

module.exports = { SCHEMA, NAME, NAMED, STATUS, known, save, load, clear, clean, countsOf, samePile, validate, fileOf };
