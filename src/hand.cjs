'use strict';

/*
 * Just Sort's sorting by hand, as one session. The pile is everything the
 * person drops in, a few files at a time, and they put each file into a
 * folder they make: dog, vacation, wedding. Dates are optional extras.
 *
 * This is the engine side of the window. It holds no Electron and draws
 * nothing. It makes no move of its own: a hand move is a small plan (the
 * chosen files and their exact copies, each with a choice of folder) given
 * to applyPlan. So a hand move has the same safeties as everything else: a
 * log written as it goes, a taken name becomes "name 2", across drives it is
 * copy, check, remove, and the same undo puts it back.
 *
 * The shape of a session:
 *   - a PASS is a list of files being sorted, with the folders it sorts them
 *     into. The first pass is the pile. "Sort again" on one of the person's
 *     folders opens a new pass inside it, with folders of its own. "Review the
 *     skipped" opens a pass over just the files that were skipped. The passes
 *     the person is inside form a path (Pile, Keep, Work) for a breadcrumb;
 *   - each pass keeps its own moves, so undo works per pass;
 *   - two optional date steps, both off unless asked for: `byDate` at the
 *     start (the automatic pass into year folders, over the whole pile), and
 *     datesInside() after the hand pass (each folder's files into dated
 *     folders inside it).
 *
 * The rules this file keeps, each with a test (test/hand.test.cjs):
 *   - only a file a pass lists can be moved by it, and only into a folder the
 *     pass lists (made here, or added by the person);
 *   - one hand move is one log, so "undo the last move" is exact;
 *   - a folder is removed only if it is empty, and only a folder the session
 *     made is ever removed from the disk (an added one is only forgotten);
 *   - renaming a folder is written into the logs of what it holds, so undo
 *     still finds the files;
 *   - nothing outside the pile's files and the person's folders is touched.
 *
 * Your place: with an `onChange` option the session hands a snapshot of itself
 * (see place.cjs) to that function after every change, so a sort can be
 * left and carried on (restore). A snapshot holds paths and small facts, never
 * file contents, and restore only ever shrinks what the snapshot lists.
 *
 * engine.cjs installs this on itself (see the end of that file), so a caller
 * only ever requires engine.cjs.
 */

const fs = require('node:fs');
const path = require('node:path');

const plan = require('./plan.js');
const place = require('./place.cjs');

const DEFAULTS = Object.freeze({ by: 'year', fileDate: 'ask', duplicates: 'follow', near: null });
const DATE_INSIDE = Object.freeze(['off', 'month', 'year']);

const FIRST_PAGE = 3;
const MAX_PAGE = 50;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

module.exports = function install(engine) {
  const say = () => plan.words();
  const failure = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const defined = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));

  /* ---------------------------------------------------- the automatic pass */

  /**
   * The automatic pass on its own: read, plan and move what the dates settle.
   * Everything else stays where it is. Used by a session (when byDate is on),
   * and by the command line's --auto-only. Returns { plan, result } (result as
   * applyPlan's). With dryRun nothing moves and no log is written.
   */
  async function autoPass(paths, options = {}) {
    const o = { ...DEFAULTS, ...defined(options) };
    const built = await engine.buildPlan(paths, {
      dest: o.dest, by: o.by, fileDate: o.fileDate, duplicates: o.duplicates,
      near: o.near === null ? undefined : o.near, ffmpeg: o.ffmpeg, ffprobe: o.ffprobe, ctl: o.ctl, onProgress: o.onProgress,
    });
    const result = await engine.applyPlan(built, { dryRun: !!o.dryRun, trash: o.trash, dataDir: o.dataDir, ctl: o.ctl, onProgress: o.onProgress });
    return { plan: built, result };
  }

  /* ------------------------------------------------- dates inside folders */

  /** The ordinary files directly inside a folder (not its folders), without the ones a system scatters about. */
  function filesIn(dir) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { return []; }
    return entries.sort().filter((n) => !plan.excludeByName(n)).map((n) => path.join(dir, n)).filter((p) => {
      try { return fs.lstatSync(p).isFile(); } catch { return false; }
    });
  }

  /** The name of a dated folder: 2019-06 by month, 2019 by year. */
  function dateFolderName(date, by) {
    return by === 'year' ? date.slice(0, 4) : date.slice(0, 7);
  }

  /**
   * Sorts the files inside each folder into dated folders inside it:
   * wedding/2019-06 (by month, the default) or wedding/2019 (by year). Each
   * file is dated as everywhere else (the camera, then the name, then the
   * file's own date).
   *
   * groups: [{ dir, files? }]. `files` are the files to look at (default:
   * every ordinary file directly in the folder; folders inside it are never
   * touched). options: { by: 'month' | 'year', fileDate: 'place' | 'ask'
   * (place, the default, uses the file's own date when it has nothing better;
   * ask leaves such a file where it is), dryRun, trash, dataDir, ffprobe, ctl,
   * onProgress }. A file with no usable date stays where it is.
   *
   * One call is one log, so one undo. Returns { result, files, folders, by }
   * where `result` is applyPlan's with a `summary` sentence and `log` null if
   * there was nothing to move.
   */
  async function datesInside(groups, options = {}) {
    const by = options.by === 'year' ? 'year' : 'month';
    const fileDate = options.fileDate === 'ask' ? 'ask' : 'place';
    const items = [];
    const dirOf = new Map();
    const excluded = [];
    for (const g of groups) {
      const dir = path.resolve(g.dir);
      const wanted = (g.files ? g.files.map((f) => path.resolve(f)) : filesIn(dir)).filter((f) => path.dirname(f) === dir);
      if (!wanted.length) continue;
      const scanned = await engine.scan(wanted, { ctl: options.ctl, onProgress: options.onProgress });
      excluded.push(...scanned.excluded);
      const read = await engine.readDates(scanned.files, { ctl: options.ctl, onProgress: options.onProgress, ffprobe: options.ffprobe });
      for (const f of read) { items.push(f); dirOf.set(f.path, dir); }
    }
    const w = say();
    if (!items.length) {
      const result = { dryRun: !!options.dryRun, log: null, moved: 0, trashed: 0, copiesMoved: 0, stayed: 0, left: 0, skipped: 0, failed: 0, bytes: 0, errors: [], byPass: { pass1: 0, pass2: 0 }, summary: w.t('nothing moved') };
      return { result, files: 0, folders: 0, by };
    }
    const base = plan.planSort(items.map((i) => ({ ...i, sha256: null })), {
      dest: dirOf.get(items[0].path), by: 'year', fileDate: 'place', duplicates: 'follow', roots: [...new Set(dirOf.values())], excluded,
    });
    const placed = base.items.map((i) => {
      const dir = dirOf.get(i.path);
      const usable = i.date && (i.source !== 'file' || fileDate === 'place');
      return { ...i, pass: 2, choice: usable ? { to: path.join(dir, dateFolderName(i.date, by)) } : null };
    });
    const built = plan.resolve({ ...base, items: placed });
    const result = await engine.applyPlan(built, { dryRun: !!options.dryRun, trash: options.trash, dataDir: options.dataDir, ctl: options.ctl, onProgress: options.onProgress });
    const parts = [];
    if (result.moved) parts.push(w.t('{n} sorted by date', { n: w.num(result.moved) }));
    if (result.left) parts.push(w.tn(result.left, '{n} left where it was', '{n} left where they were'));
    if (result.failed) parts.push(w.tn(result.failed, '{n} error', '{n} errors'));
    result.summary = w.t('{total}: {parts}', { total: w.tn(items.length, '{n} file', '{n} files'), parts: parts.length ? parts.join(', ') : w.t('nothing moved') });
    const landed = options.dryRun ? (result.moves || []).filter((m) => m.action === 'move').map((m) => path.dirname(m.to))
      : (result.log ? engine.logState(result.log).moves.map((m) => path.dirname(m.to)) : []);
    return { result, plan: built, files: items.length, folders: new Set(landed).size, by };
  }

  /* ---------------------------------------------------------------- names */

  function cleanName(raw) {
    const name = String(raw === undefined || raw === null ? '' : raw).trim().replace(/[ .]+$/, '');
    // eslint-disable-next-line no-control-regex
    if (!name || name.length > 80 || /[/\\:*?"<>|\u0000-\u001f\u007f]/.test(name) || name.startsWith('.') || WINDOWS_RESERVED.test(name)) {
      throw failure('bad-name', say().t('A folder name is 1 to 80 characters, with none of / \\ : * ? " < > |, and not starting with a dot.'));
    }
    return name;
  }

  /** A folder holding only the files a system scatters about (.DS_Store, Thumbs.db) counts as empty. */
  function emptyEnough(dir) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { return null; }
    const noise = entries.filter((n) => { const x = plan.excludeByName(n); return x && x.reason === 'system'; });
    return entries.length === noise.length ? noise : null;
  }

  function isDir(p) { try { const st = fs.lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } }

  /** Every file of a plan goes by hand: nothing is placed by its date. Identical copies still follow their first. */
  function allByHand(built) {
    return plan.resolve({ ...built, items: built.items.map((i) => ({ ...i, pass: 2, choice: null })) });
  }

  /* -------------------------------------------------------------- session */

  /**
   * options: { dataDir, trash, ffmpeg, cacheDir, onChange }. `trash` is as applyPlan
   * takes it; `ffmpeg` and `cacheDir` are for preview(). `onChange(snapshot)` is
   * called after every change the person would want kept (a move, a folder, a
   * skip, an undo, going into a pass) so the place can be saved.
   * One session is one pile. Make a new one for the next pile.
   */
  function createSession(options = {}) {
    const dataDir = options.dataDir;
    const trash = options.trash;
    const state = {
      plan: null,
      settings: null,
      dateLog: null, // the log of the automatic pass by date, if it was asked for
      dateResult: null,
      dateUndone: false,
      passes: [],
      stack: [], // ids of the passes the person is inside, outermost first
      nextPass: 1,
      nextFolder: 1,
      seq: 0, // orders every move across passes, so undo can go newest first
      roots: [], // what was dropped, as full paths: how a pile is known again
    };

    /* ---- passes ---- */

    const byId = (id) => { const p = state.passes.find((x) => x.id === Number(id)); if (!p) throw failure('no-pass', say().t('That is not a pass of this sort.')); return p; };
    const current = () => {
      const id = state.stack[state.stack.length - 1];
      if (!id) throw failure('usage', say().t('Start by saying which files to sort.'));
      return byId(id);
    };
    const parentOf = (p) => (p.parentId ? byId(p.parentId) : null);
    const descendantsOf = (p) => state.passes.filter((x) => { let q = parentOf(x); while (q) { if (q === p) return true; q = parentOf(q); } return false; });

    function newSet(base) { return { folders: [], override: null, base }; }
    const rootOf = (set) => set.override || (set.base ? set.base() : null);

    function newPass(init) {
      const pass = { id: state.nextPass++, kind: 'pile', parentId: null, folderId: null, plan: null, entries: [], status: new Map(), set: null, batches: [], ...init };
      state.passes.push(pass);
      return pass;
    }

    const listBy = (p, s) => p.entries.filter((e) => p.status.get(e.path) === s);
    const count = (p, s) => p.entries.reduce((n, e) => n + (p.status.get(e.path) === s ? 1 : 0), 0);
    const labelOf = (p) => {
      if (p.kind === 'pile') return say().t('Pile');
      if (p.kind === 'review') return say().t('Skipped');
      const f = allFolders().find((x) => x.id === p.folderId);
      return f ? f.name : '';
    };
    function allFolders() { return state.passes.flatMap((p) => (p.kind === 'review' ? [] : p.set.folders)); }

    function setStatus(p, file, status) {
      p.status.set(file, status);
      if (p.kind === 'review') {
        // The pass it was taken from sees what happened: moved, or back to skipped.
        // all the way up, since a review can be taken of a review
        for (let up = parentOf(p); up; up = up.kind === 'review' ? parentOf(up) : null) {
          if (status === 'moved') up.status.set(file, 'moved');
          else up.status.set(file, 'skipped');
        }
      }
    }

    function passView(p) {
      const family = [p, ...descendantsOf(p)];
      return {
        id: p.id, kind: p.kind, label: labelOf(p), parent: p.parentId, folderId: p.folderId,
        dir: p.kind === 'folder' ? (allFolders().find((x) => x.id === p.folderId) || {}).path || null : null,
        depth: Math.max(0, state.stack.indexOf(p.id)),
        total: p.entries.length, waiting: count(p, 'waiting'), skipped: count(p, 'skipped'), moved: count(p, 'moved'),
        done: count(p, 'waiting') === 0,
        canReview: count(p, 'skipped') > 0,
        canUndoLast: p.batches.length > 0,
        canUndoPass: family.some((x) => x.batches.length > 0),
        root: rootOf(p.set),
      };
    }

    const canUndoAll = () => state.passes.some((p) => p.batches.length > 0) || !!(state.dateLog && !state.dateUndone && state.dateResult && (state.dateResult.moved + state.dateResult.copiesMoved + state.dateResult.trashed) > 0);
    const undoState = (p) => ({ canUndoLast: p.batches.length > 0, canUndoPass: passView(p).canUndoPass, canUndoAll: canUndoAll() });

    /* ---- your place: saved as you go, carried on later ---- */

    /** The state as plain data, for place.save. Paths and small facts only, never what is in a file. */
    function snapshot() {
      if (!state.passes.length) return null;
      const plans = [];
      const sets = [];
      const at = (list, x) => { let i = list.indexOf(x); if (i < 0) { i = list.length; list.push(x); } return i; };
      const passes = state.passes.map((p) => ({
        id: p.id, kind: p.kind, parentId: p.parentId, folderId: p.folderId,
        plan: at(plans, p.plan), set: at(sets, p.set),
        entries: p.entries.map((e) => e.path),
        status: p.entries.map((e) => place.STATUS[p.status.get(e.path)] || 'w').join(''),
        batches: p.batches.map((b) => ({ seq: b.seq, kind: b.kind, log: b.log, folderId: b.folderId, folderIds: b.folderIds || null, folderName: b.folderName, files: b.files.map((f) => ({ from: f.from, to: f.to })), trashed: b.trashed })),
      }));
      const a = state.dateResult;
      const snap = {
        schema: place.SCHEMA, savedAt: new Date().toISOString(),
        roots: state.roots, settings: { ...state.settings },
        filesTotal: state.plan.totals.files,
        dateResult: a ? { moved: a.moved, copiesMoved: a.copiesMoved, trashed: a.trashed, failed: a.failed, errors: (a.errors || []).slice(0, 50), summary: a.summary || null, log: a.log || null } : null,
        dateLog: state.dateLog, dateUndone: state.dateUndone,
        seq: state.seq, nextPass: state.nextPass, nextFolder: state.nextFolder, stack: [...state.stack],
        plans: plans.map((pl) => ({
          dest: pl.dest, by: pl.by, fileDate: pl.fileDate, duplicates: pl.duplicates, roots: pl.roots || [],
          items: pl.items.filter((i) => i.pass === 2).map((i) => ({
            path: i.path, name: i.name, bytes: i.bytes, mtimeMs: i.mtimeMs, kind: i.kind, date: i.date, source: i.source, sha256: i.sha256, copyOf: i.copyOf, with: i.with, pass: 2,
          })),
        })),
        sets: sets.map((set) => ({ folders: set.folders.map((f) => ({ id: f.id, name: f.name, path: f.path, made: f.made })), override: set.override, base: set.base ? set.base() : null })),
        passes,
      };
      const c = place.countsOf(snap);
      snap.sorted = c.sorted; snap.left = c.left; snap.total = c.total;
      return snap;
    }

    function changed() {
      if (typeof options.onChange !== 'function') return;
      try { const snap = snapshot(); if (snap) options.onChange(snap); } catch { /* a place that cannot be saved never stops the sorting */ }
    }

    /**
     * Carries on from a saved place (a snapshot read by place.load). Only on a
     * session that has not started. Each waiting or skipped file is checked
     * against the disk and drops out quietly if it is gone or moved (counted in
     * `dropped`); files already sorted stay where they are, and undo still has
     * the logs of the moves made before. Nothing on the disk changes. Returns
     * the same sort of thing start does, with `dropped`, `sorted` and `left`.
     */
    function restore(saved, { added = [] } = {}) {
      if (state.passes.length) throw failure('usage', say().t('This session has already started on a pile. Start a new session for another.'));
      const cleaned = place.clean(saved, { dataDir: dataDir || engine.dataDir() });
      const snap = cleaned.snap;
      const pileAt = snap.passes.find((x) => x.kind === 'pile').plan;
      const plans = snap.plans.map((pl, at) => plan.resolve({
        schema: plan.SCHEMA, dest: pl.dest, by: pl.by, fileDate: pl.fileDate, duplicates: pl.duplicates, roots: pl.roots,
        groups: [], near: [], excluded: [],
        items: (at === pileAt ? pl.items.concat(added.map((i) => ({ ...i, pass: 2, choice: null }))) : pl.items).map((i) => ({ ...i, dhash: null, width: null, height: null, sharpness: null, nearGroup: null, reject: false, to: null, choice: null, action: 'leave' })),
      }));
      const sets = snap.sets.map((s) => ({ folders: s.folders.map((f) => ({ ...f })), override: s.override, base: s.base ? () => s.base : null }));
      state.roots = snap.roots;
      state.settings = { ...snap.settings };
      state.dateResult = snap.dateResult;
      state.dateLog = snap.dateLog;
      state.dateUndone = !!snap.dateUndone;
      state.seq = snap.seq; state.nextPass = snap.nextPass; state.nextFolder = snap.nextFolder;
      const lefts = plans.map((pl) => new Map(plan.leftovers(pl).map((e) => [e.path, e])));
      let joined = 0;
      for (const sp of snap.passes) {
        const entries = [];
        const status = new Map();
        sp.entries.forEach((file, i) => {
          const e = lefts[sp.plan].get(file);
          if (!e) return;
          entries.push(e);
          status.set(file, ({ w: 'waiting', s: 'skipped', m: 'moved' })[sp.status[i]]);
        });
        if (sp.kind === 'pile' && sp.plan === pileAt && !joined) {
          // What is new joins the end of the pile, waiting.
          const had = new Set(sp.entries);
          for (const i of added) {
            const e = lefts[sp.plan].get(i.path);
            if (!e || had.has(i.path) || i.copyOf) continue;
            entries.push(e); status.set(i.path, 'waiting'); joined++;
          }
        }
        state.passes.push({
          id: sp.id, kind: sp.kind, parentId: sp.parentId, folderId: sp.folderId, plan: plans[sp.plan], entries, status, set: sets[sp.set],
          batches: sp.batches.map((b) => ({ ...b, folderIds: b.folderIds || undefined })),
        });
      }
      state.plan = plans[snap.passes.find((x) => x.kind === 'pile').plan];
      state.plan.totals = { ...state.plan.totals, files: snap.filesTotal + added.filter((i) => !i.copyOf).length };
      const ok = snap.stack.length && snap.stack.every((id) => state.passes.some((x) => x.id === id));
      state.stack = ok ? snap.stack : [state.passes.find((x) => x.kind === 'pile').id];
      const pile = state.passes.find((x) => x.kind === 'pile');
      changed();
      return {
        files: state.plan.totals.files, excluded: 0, waiting: count(pile, 'waiting'), dest: state.plan.dest,
        byDate: !!state.settings.byDate, dateInside: state.settings.dateInside,
        summary: state.dateResult ? state.dateResult.summary : null, log: state.dateLog,
        byFolder: dateFolders(), roots: [...state.roots],
        dropped: cleaned.dropped, droppedNames: cleaned.droppedNames, added: joined, sorted: cleaned.sorted, left: count(pile, 'waiting') + count(pile, 'skipped'),
        pass: pass(),
      };
    }

    /** Every ordinary file in the saved pile that the place does not know yet: new since it was saved. Never throws; a pile that cannot be read has nothing new. */
    async function newSince(saved, opts) {
      return (await newFiles(saved, opts)).map((f) => f.path);
    }

    /**
     * How many of those would join the pile: identical copies among them count
     * as one, since a copy follows its original and is not sorted by itself.
     * This is what the offer to carry on says, so it matches what carryOn adds.
     */
    async function newToJoin(saved, opts = {}) {
      const read = await engine.findDuplicates(await newFiles(saved, opts), { ctl: opts.ctl });
      return new Set(read.map((i) => (i.sha256 ? `${i.bytes}:${i.sha256}` : i.path))).size;
    }

    async function newFiles(saved, { ctl } = {}) {
      let snap;
      try { snap = place.validate(saved); } catch { return []; }
      const pile = snap.passes.find((x) => x.kind === 'pile');
      const moved = [];
      for (const log of [snap.dateLog, snap.dateResult && snap.dateResult.log].filter(Boolean)) {
        try {
          const st = engine.logState(log);
          for (const m of [...st.moves, ...st.trashed]) { if (m.from) moved.push(m.from); if (m.to) moved.push(m.to); }
        } catch { /* no log, nothing to know from it */ }
      }
      const known = place.known(snap, moved);
      let scanned;
      try { scanned = await engine.scan(snap.roots, { dest: snap.plans[pile.plan].dest, ctl }); } catch { return []; }
      return scanned.files.filter((f) => !known.has(f.path));
    }

    /**
     * restore, plus what is new in the pile: it is read (dates and identical copies, as at the start)
     * and joins the pile waiting, by hand. Async because it reads the disk.
     */
    async function carryOn(saved, opts = {}) {
      const fresh = await newSince(saved, opts);
      let added = [];
      if (fresh.length) {
        const s = saved.settings || {};
        try {
          const built = await engine.buildPlan(fresh, {
            dest: saved.plans[saved.passes.find((x) => x.kind === 'pile').plan].dest,
            by: s.by, fileDate: s.fileDate, duplicates: s.duplicates, ffmpeg: options.ffmpeg, ctl: opts.ctl,
          });
          added = allByHand(built).items;
        } catch (err) { if (err && err.code === 'cancelled') throw err; /* unreadable new files are left for next time */ }
      }
      return restore(saved, { added });
    }

    /* ---- the start ---- */

    /**
     * Reads the pile and starts the first pass. Nothing moves, unless byDate
     * is on.
     *
     * options: { dest, byDate = false, by, fileDate, duplicates, dateInside = 'off',
     * ctl, onProgress }. `dest` is where the person's folders are made (and,
     * with byDate, the year folders). With byDate on, the automatic pass runs
     * first over the whole pile, and the pile left to sort by hand is what the
     * dates could not settle. Off (the default), the pile is every file.
     */
    async function start(paths, opts = {}) {
      if (state.passes.length) throw failure('usage', say().t('This session has already started on a pile. Start a new session for another.'));
      const o = { ...DEFAULTS, ...defined(opts) };
      state.roots = [...new Set([].concat(paths).map((x) => path.resolve(String(x))))];
      const byDate = opts.byDate === true;
      const dateInside = DATE_INSIDE.includes(opts.dateInside) ? opts.dateInside : 'off';
      const built = await engine.buildPlan(paths, {
        dest: o.dest, by: o.by, fileDate: o.fileDate, duplicates: o.duplicates, ffmpeg: o.ffmpeg, ctl: o.ctl, onProgress: o.onProgress,
      });
      let result = null;
      if (byDate) result = await engine.applyPlan(built, { dryRun: false, trash, dataDir, ctl: o.ctl, onProgress: o.onProgress });
      state.plan = byDate ? built : allByHand(built);
      state.settings = { byDate, by: built.by, fileDate: built.fileDate, duplicates: built.duplicates, dateInside };
      state.dateResult = result;
      state.dateLog = result ? result.log : null;
      const pile = newPass({ kind: 'pile', plan: state.plan, entries: plan.leftovers(state.plan), set: newSet(() => state.plan.dest) });
      for (const e of pile.entries) pile.status.set(e.path, 'waiting');
      state.stack = [pile.id];
      return {
        files: built.totals.files, excluded: built.excluded.length, waiting: pile.entries.length, dest: built.dest,
        byDate, dateInside,
        // What the automatic pass did, when it ran (zeros and no log when it did not).
        summary: result ? result.summary : null, log: result ? result.log : null,
        moved: result ? result.moved : 0, copiesMoved: result ? result.copiesMoved : 0, trashed: result ? result.trashed : 0,
        failed: result ? result.failed : 0, bytes: result ? result.bytes : 0, errors: result ? result.errors : [],
        byFolder: dateFolders(),
        pass: passView(pile),
      };
    }

    function dateFolders() {
      const out = {};
      if (!state.dateLog || !fs.existsSync(state.dateLog)) return out;
      for (const m of engine.logState(state.dateLog).moves) {
        const rel = path.relative(state.plan.dest, m.to);
        const key = rel && !rel.startsWith('..') ? rel.split(path.sep).slice(0, state.plan.by === 'month' ? 2 : 1).join('/') : path.basename(path.dirname(m.to));
        out[key] = (out[key] || 0) + 1;
      }
      return out;
    }

    /* ---- where the person is ---- */

    const breadcrumb = () => state.stack.map((id) => { const p = byId(id); return { id: p.id, label: labelOf(p), kind: p.kind }; });

    /** The pass the person is in: its counts, and what undo can do. */
    function pass() { return { ...passView(current()), path: breadcrumb(), canUndoAll: canUndoAll() }; }

    /** Goes back out one pass (from Work to Keep, from Keep to the Pile). At the first pass it stays. */
    function leave() {
      if (state.stack.length > 1) state.stack.pop();
      return pass();
    }

    /** Goes to a pass that is on the path (a click on the breadcrumb). */
    function goTo(id) {
      const at = state.stack.indexOf(Number(id));
      if (at < 0) throw failure('no-pass', say().t('That is not on the way you came.'));
      state.stack = state.stack.slice(0, at + 1);
      return pass();
    }

    /* ---- the files of a pass, a page at a time ---- */

    /**
     * { offset = 0, limit = 3, state = 'waiting' | 'skipped' }: the current
     * pass's files, oldest first (a file with no date last). After a move or an
     * undo the list changes under the page, so the window asks again from
     * offset 0 rather than counting on the old offsets.
     */
    function files(opts = {}) {
      const p = current();
      const limit = Math.max(1, Math.min(MAX_PAGE, Math.floor(Number(opts.limit)) || FIRST_PAGE));
      const offset = Math.max(0, Math.floor(Number(opts.offset)) || 0);
      const which = opts.state === 'skipped' ? 'skipped' : 'waiting';
      const list = listBy(p, which);
      const items = list.slice(offset, offset + limit).map((l) => ({
        path: l.path, name: l.name, bytes: l.bytes, kind: l.kind, date: l.date, source: l.source, copies: l.copies,
      }));
      return {
        state: which, total: list.length, offset, limit, items, hasMore: offset + items.length < list.length,
        waiting: count(p, 'waiting'), skipped: count(p, 'skipped'), moved: count(p, 'moved'), pass: p.id,
      };
    }

    /** Whether this pass lists the file (any state). The window only ever previews files the engine named. */
    function lists(file) { const p = current(); const full = path.resolve(String(file)); return p.entries.some((e) => e.path === full); }

    /** What to draw for one of the current pass's files: engine.preview with this session's ffmpeg and cache. `opts`: { size, page, toUrl, nativeThumbnail }. */
    async function preview(file, opts = {}) {
      if (!lists(file)) throw failure('not-waiting', say().t('{name} is not one of the files being sorted.', { name: path.basename(String(file)) }));
      return engine.preview(path.resolve(String(file)), {
        ffmpeg: options.ffmpeg, cacheDir: options.cacheDir || path.join(dataDir || engine.dataDir(), 'previews'), ...defined(opts),
      });
    }

    /** Sets files aside. They stay where they are and leave the waiting pages. Moves nothing. */
    function skip(paths) {
      const p = current();
      const list = [].concat(paths).map((x) => path.resolve(String(x)));
      for (const f of list) if (p.status.get(f) !== 'waiting') throw failure('not-waiting', say().t('{name} is not waiting to be sorted.', { name: path.basename(f) }));
      for (const f of list) setStatus(p, f, 'skipped');
      return { skipped: count(p, 'skipped'), waiting: count(p, 'waiting') };
    }

    function unskip(paths) {
      const p = current();
      const list = [].concat(paths).map((x) => path.resolve(String(x)));
      for (const f of list) if (p.status.get(f) !== 'skipped') throw failure('not-waiting', say().t('{name} was not set aside.', { name: path.basename(f) }));
      for (const f of list) setStatus(p, f, 'waiting');
      return { skipped: count(p, 'skipped'), waiting: count(p, 'waiting') };
    }

    /* ---- the person's own folders (the current pass's) ---- */

    const folderOf = (id) => {
      const f = current().set.folders.find((x) => x.id === Number(id));
      if (!f) throw failure('no-folder', say().t('That folder is not one of yours.'));
      return f;
    };
    const countIn = (set, f) => state.passes.filter((p) => p.set === set).flatMap((p) => p.batches)
      .filter((b) => b.kind === 'move' && b.folderId === f.id).reduce((n, b) => n + b.files.length, 0);
    const folderView = (set, f) => ({
      id: f.id,
      key: set.folders.indexOf(f) < 9 ? set.folders.indexOf(f) + 1 : null,
      name: f.name, path: f.path, made: f.made,
      exists: isDir(f.path),
      count: countIn(set, f),
      sorted: state.passes.some((p) => p.kind === 'folder' && p.folderId === f.id),
    });

    function setFoldersRoot(dir) {
      const full = path.resolve(String(dir));
      if (fs.existsSync(full) && !isDir(full)) throw failure('exists', say().t('{path} is a file, not a folder.', { path: full }));
      current().set.override = full;
      return full;
    }

    function foldersRoot() {
      const root = rootOf(current().set);
      if (!root) throw failure('usage', say().t('Say where the folders go first.'));
      return root;
    }

    function listFolders() { const { set } = current(); return set.folders.map((f) => folderView(set, f)); }

    function uniqueFolderName(set, root, wanted, skipFolder) {
      const takenName = (n) => set.folders.some((f) => f !== skipFolder && same(path.basename(f.path), n) && same(path.dirname(f.path), root))
        || (!(skipFolder && same(n, path.basename(skipFolder.path))) && engine.exists(path.join(root, n)));
      let name = wanted;
      for (let n = 2; takenName(name); n++) name = `${wanted} ${n}`;
      return name;
    }

    /** Makes a folder with this name in the pass's folders' root. A taken name becomes "name 2". */
    function makeFolder(name) {
      const { set } = current();
      const wanted = cleanName(name);
      const root = foldersRoot();
      fs.mkdirSync(root, { recursive: true });
      for (;;) {
        const final = uniqueFolderName(set, root, wanted);
        try {
          fs.mkdirSync(path.join(root, final));
          const folder = { id: state.nextFolder++, name: final, path: path.join(root, final), made: true };
          set.folders.push(folder);
          return { ...folderView(set, folder), requested: wanted };
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
        }
      }
    }

    /** Adds a folder that is already there (the person picked it). It is never renamed or deleted from the disk. */
    function addFolder(dir) {
      const { set } = current();
      const full = path.resolve(String(dir));
      if (!isDir(full)) throw failure('no-folder', say().t('{path} is not a folder.', { path: full }));
      const known = set.folders.find((f) => f.path === full);
      if (known) return folderView(set, known);
      const folder = { id: state.nextFolder++, name: path.basename(full), path: full, made: false };
      set.folders.push(folder);
      return folderView(set, folder);
    }

    /** Renames a folder this session made. A taken name becomes "name 2". Not while a pass is open inside it. */
    function renameFolder(id, name) {
      const { set } = current();
      const folder = folderOf(id);
      if (!folder.made) throw failure('not-made-here', say().t('That folder was already there, so it is not renamed from here.'));
      if (state.passes.some((p) => p.kind === 'folder' && p.folderId === folder.id)) throw failure('in-use', say().t('{name} has been sorted again, so it is not renamed. Undo that first.', { name: folder.name }));
      const wanted = cleanName(name);
      if (wanted === folder.name) return folderView(set, folder);
      if (!isDir(folder.path)) throw failure('no-folder', say().t('That folder is not there any more.'));
      const root = path.dirname(folder.path);
      const final = uniqueFolderName(set, root, wanted, folder);
      const to = path.join(root, final);
      const from = folder.path;
      fs.renameSync(from, to);
      folder.name = final;
      folder.path = to;
      // What was moved into it is now somewhere else. Undo finds it by reading this.
      for (const b of state.passes.filter((p) => p.set === set).flatMap((p) => p.batches).filter((x) => x.folderId === folder.id || (x.folderIds || []).includes(folder.id))) {
        engine.appendLog(b.log, { type: 'rename', from, to });
        b.files = b.files.map((f) => ({ ...f, to: f.to.startsWith(from + path.sep) ? to + f.to.slice(from.length) : f.to }));
      }
      return { ...folderView(set, folder), requested: wanted };
    }

    /** Removes a folder from the list. A folder this session made goes from the disk too, but only when it is empty. */
    function removeFolder(id) {
      const { set } = current();
      const folder = folderOf(id);
      let deleted = false;
      if (folder.made && isDir(folder.path)) {
        const noise = emptyEnough(folder.path);
        if (noise === null) throw failure('not-empty', say().t('{name} has files in it, so it was not removed.', { name: folder.name }));
        for (const n of noise) fs.unlinkSync(path.join(folder.path, n));
        fs.rmdirSync(folder.path);
        deleted = true;
      }
      set.folders = set.folders.filter((f) => f !== folder);
      return { removed: true, deleted, folders: listFolders() };
    }

    /* ---- moving by hand ---- */

    /**
     * Moves files of the current pass into one of its folders. All or nothing
     * is decided before anything moves: every path must be a waiting (or
     * skipped) file of this pass, and the folder one of its own. Then it is one
     * applyPlan, so one log, so one undo.
     */
    async function move(folderId, paths, opts = {}) {
      const p = current();
      const folder = folderOf(folderId);
      if (!isDir(folder.path)) throw failure('no-folder', say().t('{name} is not there any more.', { name: folder.name }));
      const list = [...new Set([].concat(paths).map((x) => path.resolve(String(x))))];
      if (!list.length) throw failure('usage', say().t('Pick at least one file to move.'));
      for (const f of list) {
        const s = p.status.get(f);
        if (s !== 'waiting' && s !== 'skipped') throw failure('not-waiting', say().t('{name} is not waiting to be sorted, so it was not moved.', { name: path.basename(f) }));
      }
      const chosen = new Set(list);
      const byPath = new Map(p.plan.items.map((i) => [i.path, i]));
      // A file goes with what it is a copy of, or with the photo it belongs to.
      const goesWith = (i) => chosen.has(i.path) || [i.copyOf, i.with].some((o) => o && byPath.has(o) && goesWith(byPath.get(o)));
      const items = p.plan.items
        .filter(goesWith)
        .map((i) => (chosen.has(i.path) ? { ...i, pass: 2, choice: { to: folder.path } } : { ...i }));
      const sub = { ...p.plan, items, groups: [], near: [], excluded: [] };
      let result;
      let stopped = null;
      try {
        result = await engine.applyPlan(sub, { trash, dataDir, ctl: opts.ctl, onProgress: opts.onProgress });
      } catch (err) {
        // A stop part way: what already moved is in the log, so it is recorded
        // and can be taken back; then the stop is passed on.
        if (!(err && err.log && err.result)) throw err;
        stopped = err;
        result = err.result;
      }
      const logged = engine.logState(result.log);
      const moved = logged.moves.map((m) => ({ from: m.from, to: m.to }));
      for (const f of moved) if (chosen.has(f.from)) setStatus(p, f.from, 'moved');
      if (moved.length || logged.trashed.length) {
        p.batches.push({ seq: ++state.seq, kind: 'move', log: result.log, folderId: folder.id, folderName: folder.name, files: moved, trashed: logged.trashed.length });
      }
      if (stopped) throw stopped;
      return {
        folder: folderView(p.set, folder), log: result.log,
        moved: result.moved, copiesMoved: result.copiesMoved, trashed: result.trashed, failed: result.failed,
        errors: result.errors, bytes: result.bytes,
        waiting: count(p, 'waiting'), skipped: count(p, 'skipped'), ...undoState(p),
      };
    }

    /* ---- the end of a pass: the skipped ---- */

    const TO_REVIEW = () => say().t('To review');

    /** Starts a pass over just the files that were skipped in this one. They go into the same folders. */
    function reviewSkipped() {
      const p = current();
      const entries = listBy(p, 'skipped');
      if (!entries.length) throw failure('nothing-skipped', say().t('Nothing was skipped.'));
      let review = state.passes.find((x) => x.kind === 'review' && x.parentId === p.id);
      if (!review) review = newPass({ kind: 'review', parentId: p.id, plan: p.plan, set: p.set });
      review.entries = entries;
      review.status = new Map(entries.map((e) => [e.path, 'waiting']));
      state.stack = [...state.stack.slice(0, state.stack.indexOf(p.id) + 1), review.id];
      return pass();
    }

    /**
     * Puts every skipped file of this pass into a folder named "To review"
     * (made if there is not one; one already there with that name is used and
     * left in place). The same safe move as any other, so it has a log and can
     * be undone. Returns the move's result, plus `parked`.
     */
    async function parkSkipped(opts = {}) {
      const p = current();
      const skipped = listBy(p, 'skipped');
      if (!skipped.length) throw failure('nothing-skipped', say().t('Nothing was skipped.'));
      const wanted = TO_REVIEW();
      let folder = p.set.folders.find((f) => same(f.name, wanted));
      if (!folder) {
        const there = path.join(foldersRoot(), wanted);
        if (isDir(there)) { addFolder(there); folder = p.set.folders.find((f) => f.path === there); } else folder = { id: makeFolder(wanted).id };
      }
      const r = await move(folder.id, skipped.map((e) => e.path), opts);
      return { ...r, parked: r.moved };
    }

    /* ---- sort again ---- */

    /**
     * Opens a new pass inside one of the person's folders: the files that are
     * in it now, with folders of its own, made inside it. Keep can become
     * School, Work and Personal; Work can be sorted again after. Coming back to
     * a folder that was sorted again resumes its pass. Folders inside the
     * folder are not touched and not listed. Nothing in it moves until a file
     * is sent to a folder of the new pass.
     */
    async function sortAgain(folderId, opts = {}) {
      const p = current();
      const folder = folderOf(folderId);
      if (!isDir(folder.path)) throw failure('no-folder', say().t('{name} is not there any more.', { name: folder.name }));
      const found = filesIn(folder.path);
      const scanned = await engine.scan(found, { ctl: opts.ctl, onProgress: opts.onProgress });
      if (!scanned.files.length) throw failure('nothing-to-sort', say().t('There is nothing in {name} to sort.', { name: folder.name }));
      const read = await engine.readDates(scanned.files, { ctl: opts.ctl, onProgress: opts.onProgress });
      const hashed = await engine.findDuplicates(read, { ctl: opts.ctl, onProgress: opts.onProgress });
      const built = allByHand(plan.planSort(hashed, { dest: folder.path, by: 'year', fileDate: 'ask', duplicates: state.settings.duplicates, roots: [folder.path], excluded: scanned.excluded }));
      let child = state.passes.find((x) => x.kind === 'folder' && x.folderId === folder.id);
      const before = child ? child.status : new Map();
      if (!child) child = newPass({ kind: 'folder', folderId: folder.id, set: newSet(() => folder.path) });
      child.parentId = p.id;
      child.plan = built;
      child.entries = plan.leftovers(built);
      child.status = new Map(child.entries.map((e) => [e.path, before.get(e.path) === 'skipped' ? 'skipped' : 'waiting']));
      state.stack = [...state.stack.slice(0, state.stack.indexOf(p.id) + 1), child.id];
      return pass();
    }

    /* ---- dates inside the person's folders ---- */

    /**
     * After the hand pass: sorts what this pass put into its folders into
     * dated folders inside each, wedding/2019-06 (by month, the default) or
     * wedding/2019 (by year). Only files this session moved into a folder, and
     * only while they are still directly in it (so asking twice does nothing
     * more). One call is one log; "undo the last move" takes it back.
     *
     * opts: { by: 'month' | 'year' (default: the session's dateInside setting, else month), folders: [ids] (default all), fileDate: 'place' | 'ask', ctl, onProgress }.
     */
    async function datesInsideFolders(opts = {}) {
      const p = current();
      const by = opts.by || (state.settings.dateInside !== 'off' ? state.settings.dateInside : 'month');
      const ids = opts.folders ? new Set([].concat(opts.folders).map(Number)) : null;
      const group = [];
      const used = [];
      for (const f of p.set.folders) {
        if (ids && !ids.has(f.id)) continue;
        const mine = state.passes.filter((x) => x.set === p.set).flatMap((x) => x.batches)
          .filter((b) => b.kind === 'move' && b.folderId === f.id).flatMap((b) => b.files.map((m) => m.to))
          .filter((to) => path.dirname(to) === f.path && engine.exists(to));
        if (mine.length) { group.push({ dir: f.path, files: mine }); used.push(f.id); }
      }
      const out = await datesInside(group, { by, fileDate: opts.fileDate, trash, dataDir, ctl: opts.ctl, onProgress: opts.onProgress });
      const result = out.result;
      if (result.log) {
        const logged = engine.logState(result.log);
        const files2 = logged.moves.map((m) => ({ from: m.from, to: m.to }));
        if (files2.length) p.batches.push({ seq: ++state.seq, kind: 'date', log: result.log, folderId: null, folderIds: used, folderName: null, files: files2, trashed: 0 });
      }
      return {
        log: result.log, by, folders: used.length, files: out.files, moved: result.moved, left: result.left, failed: result.failed,
        errors: result.errors, bytes: result.bytes, summary: result.summary, ...undoState(p),
      };
    }

    function setDateInside(mode) {
      if (!DATE_INSIDE.includes(mode)) throw failure('usage', say().t('Dates inside folders can be off, by month or by year.'));
      current();
      state.settings.dateInside = mode;
      return mode;
    }

    /* ---- undo ---- */

    function addUp(into, r) {
      for (const k of ['restored', 'missing', 'conflicts', 'trashLeft', 'foldersRemoved']) into[k] += r[k];
      into.kept = (into.kept || 0) + (r.kept || 0);
      into.errors.push(...r.errors);
    }

    function backToWaiting(p, batch) {
      const back = [];
      if (batch.kind !== 'move') return back;
      for (const f of batch.files) if (p.status.get(f.from) === 'moved' && engine.exists(f.from)) { setStatus(p, f.from, 'waiting'); back.push(f.from); }
      return back;
    }

    async function undoBatch(p, batch, opts) {
      const r = await engine.undo(batch.log, { dataDir, ctl: opts.ctl, onProgress: opts.onProgress });
      // A batch that did not all go back stays on the list, so it can be tried again once the clash is cleared.
      const kept = !!(r.conflicts || r.trashLeft || r.errors.length);
      if (!kept) p.batches = p.batches.filter((b) => b !== batch);
      return { r: { ...r, kept: kept ? 1 : 0 }, back: backToWaiting(p, batch) };
    }

    /** Puts back the files of the last move in the current pass. Other passes are not touched. */
    async function undoLast(opts = {}) {
      const p = current();
      if (!p.batches.length) throw failure('nothing-to-undo', say().t('There is no move to undo.'));
      const batch = p.batches[p.batches.length - 1];
      const { r, back } = await undoBatch(p, batch, opts);
      return { ...r, folder: batch.folderName, kind: batch.kind, files: back, waiting: count(p, 'waiting'), skipped: count(p, 'skipped'), ...undoState(p) };
    }

    /**
     * Puts back every move of the current pass, newest first, and of the
     * passes inside it (Keep's, when the pass is the Pile), which have to go
     * first. The automatic pass by date is not touched: that is undoAll.
     */
    async function undoPass(opts = {}) {
      const p = current();
      const family = [p, ...descendantsOf(p)];
      const batches = family.flatMap((x) => x.batches.map((b) => ({ x, b }))).sort((a, b) => b.b.seq - a.b.seq);
      if (!batches.length) throw failure('nothing-to-undo', say().t('There is nothing to undo.'));
      const total = { log: null, restored: 0, missing: 0, conflicts: 0, trashLeft: 0, foldersRemoved: 0, errors: [], moves: 0 };
      for (const { x, b } of batches) { addUp(total, (await undoBatch(x, b, opts)).r); total.moves++; }
      return { ...total, waiting: count(p, 'waiting'), skipped: count(p, 'skipped'), ...undoState(p) };
    }

    /** Puts back everything since the session started: every move of every pass, newest first, then the automatic pass by date. */
    async function undoAll(opts = {}) {
      const p = current();
      if (!canUndoAll()) throw failure('nothing-to-undo', say().t('There is nothing to undo.'));
      const total = { log: state.dateLog, restored: 0, missing: 0, conflicts: 0, trashLeft: 0, foldersRemoved: 0, errors: [], moves: 0 };
      const batches = state.passes.flatMap((x) => x.batches.map((b) => ({ x, b }))).sort((a, b) => b.b.seq - a.b.seq);
      for (const { x, b } of batches) { addUp(total, (await undoBatch(x, b, opts)).r); total.moves++; }
      const a = state.dateResult;
      if (state.dateLog && !state.dateUndone && a && (a.moved + a.copiesMoved + a.trashed) > 0) {
        addUp(total, await engine.undo(state.dateLog, { dataDir, ctl: opts.ctl, onProgress: opts.onProgress }));
        state.dateUndone = true;
      }
      return { ...total, waiting: count(p, 'waiting'), skipped: count(p, 'skipped'), ...undoState(p) };
    }

    /* ---- the done screen ---- */

    function summary() {
      current();
      const w = say();
      const a = state.dateResult;
      const byDate = !a || state.dateUndone ? { moved: 0, copies: 0, trashed: 0, failed: 0, byFolder: {} }
        : { moved: a.moved, copies: a.copiesMoved, trashed: a.trashed, failed: a.failed, byFolder: dateFolders() };
      const batches = state.passes.flatMap((x) => x.batches);
      const moves = batches.filter((b) => b.kind === 'move');
      const handMoved = moves.reduce((n, b) => n + b.files.length, 0);
      const handTrashed = moves.reduce((n, b) => n + b.trashed, 0);
      const insideMoved = batches.filter((b) => b.kind === 'date').reduce((n, b) => n + b.files.length, 0);
      const pile = state.passes[0];
      const waiting = count(pile, 'waiting');
      const skipped = count(pile, 'skipped');
      const failed = byDate.failed;
      const filesTotal = state.plan.totals.files;
      const parts = [];
      if (byDate.moved + byDate.copies) parts.push(w.t('{n} sorted by date', { n: w.num(byDate.moved + byDate.copies) }));
      if (handMoved) parts.push(w.t('{n} sorted by you', { n: w.num(handMoved) }));
      if (skipped) parts.push(w.t('{n} skipped', { n: w.num(skipped) }));
      if (waiting) parts.push(w.tn(waiting, '{n} left where it was', '{n} left where they were'));
      if (failed) parts.push(w.tn(failed, '{n} error', '{n} errors'));
      const text = w.t('{total}: {parts}', { total: w.tn(filesTotal, '{n} file', '{n} files'), parts: parts.length ? parts.join(', ') : w.t('nothing moved') });
      const folders = listFolders();
      return {
        text, files: filesTotal, byDate,
        hand: {
          moved: handMoved, trashed: handTrashed, moves: moves.length, insideDates: insideMoved,
          folders: state.passes.filter((x) => x.kind !== 'review').flatMap((x) => x.set.folders.map((f) => ({ ...folderView(x.set, f), pass: x.id }))).filter((f) => f.count > 0),
        },
        waiting, skipped, failed, errors: a ? a.errors.slice(0, 50) : [],
        folders, settings: { ...state.settings },
        passes: state.passes.map((x) => passView(x)),
        path: breadcrumb(),
        ...undoState(current()),
        logs: { date: state.dateLog, hand: batches.sort((x, y) => x.seq - y.seq).map((b) => b.log) },
      };
    }

    /** A call that changes the session: the place is handed on after it, even when it stopped part way. */
    const keeps = (fn) => (...args) => {
      let r;
      try { r = fn(...args); } catch (err) { changed(); throw err; }
      if (r && typeof r.then === 'function') return r.then((v) => { changed(); return v; }, (err) => { changed(); throw err; });
      changed();
      return r;
    };

    return {
      start: keeps(start), pass, leave: keeps(leave), goTo: keeps(goTo), breadcrumb, files, lists, preview, skip: keeps(skip), unskip: keeps(unskip),
      folders: listFolders, makeFolder: keeps(makeFolder), addFolder: keeps(addFolder), renameFolder: keeps(renameFolder), removeFolder: keeps(removeFolder),
      setFoldersRoot: keeps(setFoldersRoot), foldersRoot,
      move: keeps(move), reviewSkipped: keeps(reviewSkipped), parkSkipped: keeps(parkSkipped), sortAgain: keeps(sortAgain),
      datesInside: keeps(datesInsideFolders), setDateInside: keeps(setDateInside),
      undoLast: keeps(undoLast), undoPass: keeps(undoPass), undoAll: keeps(undoAll), summary,
      snapshot, restore, carryOn, newSince, newToJoin,
      get settings() { return state.settings; },
    };
  }

  return { createSession, autoPass, datesInside, SORT_DEFAULTS: DEFAULTS };
};
