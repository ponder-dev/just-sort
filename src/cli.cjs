#!/usr/bin/env node
'use strict';

/*
 * Just Sort on the command line. A wrapper: the decisions are in plan.js and
 * the disk work in engine.cjs, neither of which knows about Electron, so the
 * window and this make identical plans from identical input.
 *
 * With --json stdout is JSON lines and nothing else: a result line (or error
 * lines), then a done line, always (CONTRACT.md section 4).
 */

const fs = require('node:fs');
const path = require('node:path');

const plan = require('./plan.js');
const engine = require('./engine.cjs');
const { switchOn } = require('./kit/options.cjs');

const VERSION = require('../package.json').version;
const VERBS = ['scan', 'plan', 'apply', 'undo', 'logs', 'keep', 'buckets', 'sort', 'inside'];

const OPTIONS = [
  { flags: ['--into'], name: 'into', metavar: 'folder', type: 'path', verbs: ['plan', 'sort'], help: 'the folder the sorted year folders go into. It is made if it is not there.' },
  { flags: ['--by'], name: 'by', metavar: 'year|month', type: 'string', default: 'year', values: ['year', 'month'], verbs: ['plan', 'sort', 'inside'], help: 'year folders (2019) or year and month (2019/04). Default year. With inside the folders are 2019 or 2019-06, and the default is month.' },
  { flags: ['--file-date'], name: 'file-date', metavar: 'ask|place', type: 'string', default: 'ask', values: ['ask', 'place'], verbs: ['plan', 'sort', 'inside'], help: 'what to do with a file dated only by its own date, which is the weakest evidence: ask leaves it where it is (default; for plan, for pass 2), place files it by that date. With inside the default is place.' },
  { flags: ['--duplicates'], name: 'duplicates', metavar: 'follow|trash', type: 'string', default: 'follow', values: ['follow', 'trash'], verbs: ['plan', 'sort'], help: 'identical copies: follow goes wherever the first goes (default), trash sends the extra copies to the trash.' },
  { flags: ['--near'], name: 'near', metavar: 'bits', type: 'integer', default: null, verbs: ['plan'], help: 'also find look-alikes (burst shots, resized or re-saved copies) within this many bits of a 256 bit picture hash. 10 is a good start. Needs ffmpeg. Finding them trashes nothing.' },
  { flags: ['--keep-best'], name: 'keep-best', type: 'boolean', verbs: ['plan'], help: 'with --near, mark all but the sharpest of each look-alike group for the trash. Nothing is trashed until apply.' },
  { flags: ['--group'], name: 'group', metavar: 'n', type: 'integer', verbs: ['keep'], help: 'the look-alike group number from the plan.' },
  { flags: ['--file'], name: 'file', metavar: 'path', type: 'path', verbs: ['keep'], help: 'the file of the group to keep. Default: the sharpest.' },
  { flags: ['--clear'], name: 'clear', type: 'boolean', verbs: ['keep'], help: 'keep all of the group again (clears the marks).' },
  { flags: ['-o', '--output'], name: 'output', metavar: 'file', type: 'path', verbs: ['plan', 'keep'], help: 'where to write the plan (plan: a new file in the data folder by default; keep: the same plan file by default).' },
  { flags: ['--bucket'], name: 'bucket', metavar: 'n=folder', type: 'string', repeatable: true, verbs: ['buckets'], help: 'with buckets save: bucket 1 to 9 and its folder, e.g. --bucket 1=/photos/2019. Repeat.' },
  { flags: ['--auto-only'], name: 'auto-only', type: 'boolean', verbs: ['sort'], help: 'run only the automatic pass by date, for a scheduled or triggered run with nobody there: what the dates settle is moved and logged, everything else stays where it is and is counted. The hand pass is in the window only. sort needs this flag.' },
  { flags: ['--dry-run'], name: 'dry-run', type: 'boolean', verbs: ['apply', 'sort', 'inside'], help: 'say exactly what would move where, and move nothing and write no log.' },
  { flags: ['--json'], name: 'json', type: 'boolean', verbs: VERBS, help: 'results as JSON lines on stdout, and nothing else there.' },
  { flags: ['--progress'], name: 'progress', type: 'boolean', verbs: VERBS, help: 'with --json, progress as JSON lines on stderr.' },
  { flags: ['--quiet'], name: 'quiet', type: 'boolean', verbs: VERBS, help: 'nothing on stderr but errors.' },
  { flags: ['-h', '--help'], name: 'help', type: 'boolean', verbs: VERBS, help: 'this, and nothing else.' },
  { flags: ['-V', '--version'], name: 'version', type: 'boolean', verbs: VERBS, help: 'the version number.' },
  { flags: ['--describe'], name: 'describe', type: 'boolean', verbs: VERBS, help: 'what this command line accepts and promises, as JSON.' },
];

const EXIT = [
  { code: 0, meaning: 'Done.' },
  { code: 1, meaning: 'Failed. Nothing usable was done.' },
  { code: 2, meaning: 'Usage: a bad option, a missing value, no verb, or a missing input. Nothing was started.' },
  { code: 3, meaning: 'Partly done: some files could not be moved or put back, or were left because something was in the way. Each is named.' },
  { code: 129, meaning: 'Stopped by a hang-up. The log stays valid.' },
  { code: 130, meaning: 'Stopped with Ctrl-C. The log stays valid.' },
  { code: 143, meaning: 'Stopped by a terminate signal. The log stays valid.' },
];

class UsageError extends Error { constructor(message) { super(message); this.code = 'usage'; } }
function failure(code, message) { return Object.assign(new Error(message), { code }); }

/* ----------------------------------------------------------------- parsing */

function parseArgs(argv) {
  const p = {
    verb: null, inputs: [], into: null, by: 'year', fileDate: 'ask', duplicates: 'follow', near: null, keepBest: false,
    group: null, file: null, clear: false, autoOnly: false, byGiven: false, fileDateGiven: false, output: null, buckets: [], dryRun: false, json: false, progress: false, quiet: false,
  };
  let done = false;
  const given = [];
  for (let i = 0; i < argv.length; i++) {
    let flag = argv[i];
    let inline = null;
    if (done) { p.inputs.push(flag); continue; }
    if (flag === '--') { done = true; continue; }
    if (flag.startsWith('--')) { const eq = flag.indexOf('='); if (eq > 0) { inline = flag.slice(eq + 1); flag = flag.slice(0, eq); } }
    if (flag.startsWith('-') && flag !== '-') given.push(flag);
    const value = () => {
      const next = inline !== null ? inline : argv[++i];
      if (next === undefined || next === '' || (next.startsWith('-') && next !== '-')) throw new UsageError(`${flag} needs a value.`);
      return next;
    };
    const integer = () => {
      const v = value();
      if (!/^\d+$/.test(v)) throw new UsageError(`${flag} needs a whole number, not ${v}.`);
      return Number(v);
    };
    switch (flag) {
      case '-h': case '--help': case '-V': case '--version': case '--describe': switchOn(flag, inline, UsageError); break;   // acted on in main, unless it was =false
      case '--into': p.into = value(); break;
      case '--by': p.by = value(); p.byGiven = true; break;
      case '--file-date': p.fileDate = value(); p.fileDateGiven = true; break;
      case '--duplicates': p.duplicates = value(); break;
      case '--near': p.near = inline === null && (argv[i + 1] === undefined || !/^\d+$/.test(argv[i + 1])) ? 10 : integer(); break;
      case '--keep-best': p.keepBest = switchOn(flag, inline, UsageError); break;
      case '--group': p.group = integer(); break;
      case '--file': p.file = value(); break;
      case '--clear': p.clear = switchOn(flag, inline, UsageError); break;
      case '-o': case '--output': p.output = value(); break;
      case '--bucket': p.buckets.push(value()); break;
      case '--auto-only': p.autoOnly = switchOn(flag, inline, UsageError); break;
      case '--dry-run': p.dryRun = switchOn(flag, inline, UsageError); break;
      case '--json': p.json = switchOn(flag, inline, UsageError); break;
      case '--progress': p.progress = switchOn(flag, inline, UsageError); break;
      case '--quiet': p.quiet = switchOn(flag, inline, UsageError); break;
      default:
        if (flag.startsWith('-') && flag !== '-') throw new UsageError(`I do not know the option ${flag}.`);
        if (p.verb === null && p.inputs.length === 0 && VERBS.includes(flag)) p.verb = flag;
        else p.inputs.push(flag);
    }
  }
  // An option belongs to its verbs: undo --dry-run would otherwise undo for real.
  if (p.verb) {
    for (const flag of given) {
      const opt = OPTIONS.find((o) => o.flags.includes(flag));
      if (opt && !opt.verbs.includes(p.verb)) throw new UsageError(`${flag} is not an option of ${p.verb} (it goes with ${opt.verbs.join(', ')}).`);
    }
  }
  if (!['year', 'month'].includes(p.by)) throw new UsageError('--by: pick year or month.');
  if (!['ask', 'place'].includes(p.fileDate)) throw new UsageError('--file-date: pick ask or place.');
  if (!['follow', 'trash'].includes(p.duplicates)) throw new UsageError('--duplicates: pick follow or trash.');
  if (p.near !== null && p.near > 128) throw new UsageError('--near: a number of bits from 0 to 128 (10 is a good start).');
  if (p.keepBest && p.near === null) throw new UsageError('--keep-best needs --near, to find the look-alikes first.');
  return p;
}

/* ----------------------------------------------------------------- saying */

const many = plan.many;
const marked = (thePlan) => thePlan.items.filter((i) => i.action === 'trash').map((i) => i.path);

/** A heading with its count, and the files under it: the first twenty (--json lists every one). */
function named(p, heading, files) {
  if (!files.length) return;
  say(p, heading);
  for (const f of files.slice(0, 20)) say(p, `    ${shown(f)}`);
  if (files.length > 20) say(p, `    and ${files.length - 20} more (--json lists every one)`);
}

/** What a sort that has run says: the counts, the files that went to the trash by name, and how to take it back. */
function saySorted(p, thePlan, result) {
  say(p, `${result.summary}.`);
  named(p, '  to the trash:', result.trashedFiles);
  say(p, `  log: ${result.log}`);
  if (result.moved + result.copiesMoved + result.trashed) say(p, '  to undo: justsort undo');
}

function shown(name) {
  // eslint-disable-next-line no-control-regex
  return String(name).replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => {
    const code = c.charCodeAt(0);
    return code === 10 ? '\\n' : code === 13 ? '\\r' : code === 9 ? '\\t' : `\\x${code.toString(16).padStart(2, '0')}`;
  });
}

function say(p, text) { if (!p.quiet && !p.json) process.stderr.write(`${text}\n`); }

const report = {
  on: false,
  counts: { results: 0, skipped: 0, failed: 0 },
  line(object) { if (this.on) process.stdout.write(`${JSON.stringify(object)}\n`); },
  result(object) { this.counts.results++; this.line({ type: 'result', ok: true, ...object }); },
  error(code, message, extra = {}) { this.counts.failed++; this.line({ type: 'error', ok: false, code, message, ...extra }); },
  done(exit) { this.line({ type: 'done', ok: exit === 0, ...this.counts, exit }); },
};

function reporter(p) {
  if (p.json) {
    if (!p.progress) return () => {};
    let last = -1;
    return ({ stage, fraction }) => {
      const percent = Math.round(Math.min(1, fraction || 0) * 100);
      const key = `${stage}:${percent}`;
      if (key === last) return;
      last = key;
      process.stderr.write(`${JSON.stringify({ type: 'progress', stage, percent })}\n`);
    };
  }
  if (p.quiet || !process.stderr.isTTY) return () => {};
  let at = 0;
  return ({ stage, fraction, name }) => {
    const now = Date.now();
    if (now - at < 100 && fraction < 1) return;
    at = now;
    process.stderr.write(`\r  ${stage} ${String(Math.round((fraction || 0) * 100)).padStart(3)}%  ${shown(name || '').slice(-40)}\u001b[K`);
  };
}
function clearProgress(p) { if (p && !p.quiet && !p.json && process.stderr.isTTY) process.stderr.write('\r\u001b[K'); }

function reasonLines(p, excluded) {
  const by = {};
  for (const e of excluded) (by[e.reason] = by[e.reason] || []).push(e);
  for (const [reason, list] of Object.entries(by)) {
    say(p, `  left alone, ${plan.REASON_WORDS[reason] || reason}: ${list.length}. ${list[0].detail}`);
    for (const e of list.slice(0, 3)) say(p, `    ${shown(e.path)}`);
    if (list.length > 3) say(p, `    and ${list.length - 3} more (--json lists every one)`);
  }
}

const running = { ctl: null, signal: null };
function startControl() {
  running.ctl = engine.control();
  if (running.signal) running.ctl.cancel();
  return running.ctl;
}

function defaultPlanFile() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const dir = path.join(engine.dataDir(), 'plans');
  for (let n = 1; ; n++) {
    const file = path.join(dir, n === 1 ? `${stamp}.json` : `${stamp}-${n}.json`);
    if (!fs.existsSync(file)) return file;
  }
}

function tally(items, key) {
  const out = {};
  for (const i of items) out[i[key] === null || i[key] === undefined ? 'none' : i[key]] = (out[i[key] === null || i[key] === undefined ? 'none' : i[key]] || 0) + 1;
  return out;
}

/** A sort that was stopped part way says what it had moved by then, and where the log is. */
function stopped(err, action) {
  if (!err.cancelled || !err.log || !err.result) return;
  const r = err.result;
  const moved = r.moved + r.copiesMoved;
  const done = [...(moved ? [`${many(moved, 'file')} ${moved === 1 ? 'was' : 'were'} moved`] : []), ...(r.trashed ? [`${r.trashed} ${moved ? '' : `${r.trashed === 1 ? 'file was' : 'files were'} `}trashed`] : [])];
  err.message = done.length ? `Stopped. ${done.join(' and ')}. Log: ${err.log} (to undo: justsort undo)` : 'Stopped. Nothing was moved.';
  report.result({ action, stopped: true, log: err.log, moved: r.moved, copiesMoved: r.copiesMoved, trashed: r.trashed, failed: r.failed, trashedFiles: r.trashedFiles });
}

/* ------------------------------------------------------------------ verbs */

async function scanVerb(p) {
  if (!p.inputs.length) throw new UsageError('scan what? Name a folder or files.');
  startControl();
  const scanned = await engine.scan(p.inputs, { ctl: running.ctl, onProgress: reporter(p) });
  if (!scanned.files.length && !scanned.excluded.length) throw failure('nothing-to-sort', 'There is nothing there.');
  const read = await engine.readDates(scanned.files, { ctl: running.ctl, onProgress: reporter(p) });
  clearProgress(p);
  const years = {};
  for (const f of read) if (f.date) years[f.date.slice(0, 4)] = (years[f.date.slice(0, 4)] || 0) + 1;
  say(p, `${many(read.length, 'file')}, ${plan.humanSize(scanned.counts.bytes)}.`);
  const bySource = tally(read, 'source');
  say(p, `  dated by the camera: ${bySource.camera || 0}, by the name: ${bySource.name || 0}, by the file's own date: ${bySource.file || 0}.`);
  reasonLines(p, scanned.excluded);
  report.result({
    action: 'scan', inputs: p.inputs.map((x) => path.resolve(x)), files: read.length, bytes: scanned.counts.bytes,
    byKind: tally(read, 'kind'), bySource: { camera: bySource.camera || 0, name: bySource.name || 0, file: bySource.file || 0, none: bySource.none || 0 },
    excluded: scanned.excluded.length, excludedByReason: scanned.counts.byReason,
    excludedList: scanned.excluded.map((e) => ({ path: e.path, reason: e.reason, detail: e.detail })), years,
  });
  return 0;
}

async function planVerb(p) {
  if (!p.inputs.length) throw new UsageError('plan what? Name a folder or files.');
  if (!p.into) throw new UsageError('plan needs --into <folder>: where the year folders go.');
  startControl();
  let thePlan = await engine.buildPlan(p.inputs, {
    dest: p.into, by: p.by, fileDate: p.fileDate, duplicates: p.duplicates, near: p.near === null ? undefined : p.near,
    ctl: running.ctl, onProgress: reporter(p),
  });
  clearProgress(p);
  if (p.keepBest) for (const g of thePlan.near) thePlan = plan.keepNear(thePlan, g.id);
  const out = path.resolve(p.output || defaultPlanFile());
  engine.savePlan(thePlan, out);
  const t = thePlan.totals;
  say(p, `${many(t.files, 'file')}, ${plan.humanSize(t.bytes)}: ${t.pass1} placed by date, ${t.pass2} waiting for you, ${many(t.copies, 'identical copy', 'identical copies')}.`);
  say(p, `  dated by the camera: ${t.camera}, by the name: ${t.name}, by the file's own date: ${t.file}${t.undated ? `, no date: ${t.undated}` : ''}.`);
  if (thePlan.near.length) say(p, `  ${many(thePlan.near.length, 'look-alike group')}.`);
  named(p, `  ${many(marked(thePlan).length, 'file')} marked for the trash:`, marked(thePlan));
  reasonLines(p, thePlan.excluded);
  report.result({
    action: 'plan', plan: out, dest: thePlan.dest, by: thePlan.by, files: t.files, bytes: t.bytes, pass1: t.pass1, pass2: t.pass2,
    camera: t.camera, name: t.name, file: t.file, copies: t.copies, excluded: t.excluded, excludedByReason: t.byReason,
    lookAlikeGroups: thePlan.near.length, markedForTrash: marked(thePlan).length, trashedFiles: marked(thePlan),
    excludedList: thePlan.excluded.map((e) => ({ path: e.path, reason: e.reason, detail: e.detail })),
  });
  if (!p.json) process.stdout.write(`${out}\n`);
  return 0;
}

function oneInput(p, what) {
  if (p.inputs.length !== 1) throw new UsageError(`${p.verb} takes one ${what}.`);
  return path.resolve(p.inputs[0]);
}

async function applyVerb(p) {
  const file = oneInput(p, 'plan file');
  const thePlan = engine.loadPlan(file);
  startControl();
  let result;
  try {
    result = await engine.applyPlan(thePlan, { dryRun: p.dryRun, ctl: running.ctl, onProgress: reporter(p) });
  } catch (err) {
    stopped(err, 'apply');
    throw err;
  }
  clearProgress(p);
  if (p.dryRun) {
    say(p, `Would move ${many(result.moved + result.copiesMoved, 'file')}, trash ${result.trashed}, leave ${result.left} where they are. Nothing was moved.`);
    // What would be trashed comes first, so it is never among the ones only counted.
    const first = [...result.moves].sort((a, b) => (b.action === 'trash') - (a.action === 'trash'));
    for (const m of first.slice(0, 20)) say(p, `  ${shown(m.from)} -> ${m.to ? shown(m.to) : 'the trash'}`);
    if (result.moves.length > 20) say(p, `  and ${result.moves.length - 20} more (--json lists every one)`);
  } else saySorted(p, thePlan, result);
  const extra = p.dryRun ? { moves: result.moves } : {};
  report.result({
    action: 'apply', dryRun: p.dryRun, log: result.log, moved: result.moved, trashed: result.trashed, copiesMoved: result.copiesMoved,
    left: result.left, skipped: result.skipped, failed: result.failed, bytes: result.bytes, summary: result.summary, trashedFiles: result.trashedFiles, ...extra,
  });
  for (const e of result.errors) {
    report.error(e.code, `${shown(path.basename(e.path))}: ${e.message}`, { path: e.path });
    if (report.on) process.stderr.write(`${shown(e.path)}: ${e.message}\n`);
    else say(p, `  ${shown(e.path)}: ${e.message}`);
  }
  if (!p.json && !p.dryRun) process.stdout.write(`${result.log}\n`);
  return result.failed ? 3 : 0;
}

// The automatic pass alone: plan and apply in one go, with nobody to ask. What
// the dates cannot settle stays where it is and is counted as left.
async function sortVerb(p) {
  if (!p.autoOnly) throw new UsageError('sort runs only the automatic pass, and the hand pass is in the window: add --auto-only.');
  if (!p.inputs.length) throw new UsageError('sort what? Name a folder or files.');
  if (!p.into) throw new UsageError('sort needs --into <folder>: where the year folders go.');
  startControl();
  let made;
  try {
    made = await engine.autoPass(p.inputs, {
      dest: p.into, by: p.by, fileDate: p.fileDate, duplicates: p.duplicates, dryRun: p.dryRun,
      ctl: running.ctl, onProgress: reporter(p),
    });
  } catch (err) {
    stopped(err, 'sort');
    throw err;
  }
  clearProgress(p);
  const { plan: thePlan, result } = made;
  if (p.dryRun) say(p, `Would move ${many(result.moved + result.copiesMoved, 'file')}, trash ${result.trashed}, leave ${result.left} where they are. Nothing was moved.`);
  else saySorted(p, thePlan, result);
  reasonLines(p, thePlan.excluded);
  report.result({
    action: 'sort', autoOnly: true, dryRun: p.dryRun, dest: thePlan.dest, by: thePlan.by, log: result.log, files: thePlan.totals.files,
    moved: result.moved, trashed: result.trashed, copiesMoved: result.copiesMoved, left: result.left, failed: result.failed, bytes: result.bytes,
    summary: result.summary, trashedFiles: result.trashedFiles, excluded: thePlan.excluded.length, excludedByReason: thePlan.totals.byReason,
    ...(p.dryRun ? { moves: result.moves } : {}),
  });
  for (const e of result.errors) {
    report.error(e.code, `${shown(path.basename(e.path))}: ${e.message}`, { path: e.path });
    if (!report.on) say(p, `  ${shown(e.path)}: ${e.message}`);
  }
  if (!p.json && !p.dryRun) process.stdout.write(`${result.log}\n`);
  return result.failed ? 3 : 0;
}

// By date inside folders: each given folder's own files go into dated folders
// inside it (2019-06 by month, 2019 by year). Folders inside it are not touched.
// For a run with nobody there, after the folders were made by hand.
async function insideVerb(p) {
  if (!p.inputs.length) throw new UsageError('inside what? Name one or more folders.');
  const dirs = p.inputs.map((d) => path.resolve(d));
  for (const d of dirs) {
    let st = null;
    try { st = fs.statSync(d); } catch { /* said below */ }
    if (!st || !st.isDirectory()) throw new UsageError(`${d} is not a folder. inside takes folders.`);
  }
  const by = p.byGiven ? p.by : 'month';
  const fileDate = p.fileDateGiven ? p.fileDate : 'place';
  startControl();
  let made;
  try {
    made = await engine.datesInside(dirs.map((dir) => ({ dir })), { by, fileDate, dryRun: p.dryRun, ctl: running.ctl, onProgress: reporter(p) });
  } catch (err) {
    stopped(err, 'inside');
    throw err;
  }
  clearProgress(p);
  const { result } = made;
  if (!made.files) throw failure('nothing-to-sort', 'There are no ordinary files directly inside those folders.');
  if (p.dryRun) say(p, `Would move ${many(result.moved, 'file')} into dated folders, leave ${result.left} where they are. Nothing was moved.`);
  else saySorted(p, made.plan, result);
  report.result({
    action: 'inside', dryRun: p.dryRun, by, folders: dirs.length, log: result.log, files: made.files,
    moved: result.moved, left: result.left, failed: result.failed, bytes: result.bytes, summary: result.summary,
    ...(p.dryRun ? { moves: result.moves } : {}),
  });
  for (const e of result.errors) {
    report.error(e.code, `${shown(path.basename(e.path))}: ${e.message}`, { path: e.path });
    if (!report.on) say(p, `  ${shown(e.path)}: ${e.message}`);
  }
  if (!p.json && !p.dryRun && result.log) process.stdout.write(`${result.log}\n`);
  return result.failed ? 3 : 0;
}

async function undoVerb(p) {
  if (p.inputs.length > 1) throw new UsageError('undo takes at most one log.');
  startControl();
  const result = await engine.undo(p.inputs[0] ? path.resolve(p.inputs[0]) : null, { ctl: running.ctl, onProgress: reporter(p) });
  clearProgress(p);
  const when = result.at && plan.isoFromDate(new Date(result.at));
  if (when) say(p, `Undoing the sort of ${when.replace('T', ' ')}${result.roots.length ? `, from ${result.roots.map(shown).join(' and ')}` : ''}.`);
  say(p, `Put back ${many(result.restored, 'file')}${result.foldersRemoved ? `, removed ${many(result.foldersRemoved, 'empty folder')} the sort made` : ''}.`);
  // A file whose folder is gone too is named below and can still be undone later; the rest were taken away one by one.
  const gone = result.missing - result.errors.filter((e) => e.code === 'missing').length;
  if (gone) say(p, `  ${many(gone, 'file')} no longer where they were put, so nothing to do for them.`);
  report.result({ action: 'undo', log: result.log, at: result.at, restored: result.restored, missing: result.missing, conflicts: result.conflicts, trashLeft: result.trashLeft, foldersRemoved: result.foldersRemoved });
  for (const e of result.errors) {
    report.error(e.code, `${shown(path.basename(e.path))}: ${e.message}`, { path: e.path });
    if (!report.on) say(p, `  ${shown(e.path)}: ${e.message}`);
  }
  return result.conflicts || result.trashLeft || result.errors.length ? 3 : 0;
}

async function logsVerb(p) {
  const logs = engine.listLogs();
  if (!logs.length) say(p, 'No sorts have been applied yet.');
  for (const l of logs) say(p, `${l.at || ''}  ${many(l.moved, 'move')}, ${l.trashed} to the trash${l.undone ? ', undone' : ''}  ${l.file}`);
  report.result({ action: 'logs', logs });
  return 0;
}

async function keepVerb(p) {
  const file = oneInput(p, 'plan file');
  if (p.group === null) throw new UsageError('keep needs --group <n>.');
  const thePlan = engine.loadPlan(file);
  const next = plan.keepNear(thePlan, p.group, p.clear ? null : (p.file ? path.resolve(p.file) : undefined));
  const out = path.resolve(p.output || file);
  engine.savePlan(next, out, { replace: out === path.resolve(file) });
  const gone = marked(next);
  say(p, `Group ${p.group}: ${p.clear ? 'all kept' : 'the rest marked for the trash'}. ${many(gone.length, 'file')} marked in all. Nothing is trashed until apply.`);
  named(p, '  marked for the trash:', gone);
  report.result({ action: 'keep', plan: out, group: p.group, markedForTrash: gone.length, trashedFiles: gone });
  return 0;
}

async function bucketsVerb(p) {
  const [sub, name] = p.inputs;
  if (!sub || sub === 'list') {
    const sets = engine.listBucketSets();
    say(p, sets.length ? sets.join('\n') : 'No saved bucket sets.');
    report.result({ action: 'buckets', sets });
    return 0;
  }
  if (!name) throw new UsageError(`buckets ${sub} needs a set name.`);
  if (sub === 'show') {
    const buckets = engine.loadBucketSet(name);
    for (const [k, v] of Object.entries(buckets)) say(p, `${k}  ${v}`);
    report.result({ action: 'buckets', name, buckets });
    return 0;
  }
  if (sub === 'save') {
    const buckets = {};
    for (const spec of p.buckets) {
      const eq = spec.indexOf('=');
      if (eq < 1) throw new UsageError(`--bucket ${spec}: write it as 1=/some/folder.`);
      buckets[spec.slice(0, eq)] = path.resolve(spec.slice(eq + 1));
    }
    if (!Object.keys(buckets).length) throw new UsageError('buckets save needs at least one --bucket n=folder.');
    const clean = engine.saveBucketSet(name, buckets);
    say(p, `Saved ${name}.`);
    report.result({ action: 'buckets', name, buckets: clean });
    return 0;
  }
  if (sub === 'delete') {
    engine.deleteBucketSet(name);
    say(p, `Deleted ${name}.`);
    report.result({ action: 'buckets', name, deleted: true });
    return 0;
  }
  throw new UsageError('buckets takes list, show NAME, save NAME or delete NAME.');
}

/* ------------------------------------------------------- help and describe */

function optionLines(verb) {
  return OPTIONS
    .filter((o) => (verb === 'all' ? o.verbs.length === VERBS.length : o.verbs.length < VERBS.length && o.verbs.includes(verb)))
    .map((o) => {
      const left = `  ${o.flags.join(', ')}${o.metavar ? ` <${o.metavar}>` : ''}`;
      const words = o.help.split(' ');
      const lines = [];
      let line = '';
      for (const word of words) {
        if (line && (line.length + word.length + 1) > 50) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
      }
      if (line) lines.push(line);
      return lines.map((l, i) => (i === 0 ? `${left.padEnd(27)} ${l}` : `${' '.repeat(28)}${l}`)).join('\n');
    }).join('\n');
}

function usage() {
  return `Just Sort ${VERSION}
Sort any pile of files (photos, videos, music, documents) into folders you make. The sorting by hand is in the window.

  justsort scan <folder or files>... [options]
  justsort plan <folder or files>... --into <folder> [options]
  justsort apply <plan.json> [--dry-run] [options]
  justsort undo [<log>] [options]
  justsort logs [options]
  justsort keep <plan.json> --group <n> [options]
  justsort buckets list | show NAME | save NAME --bucket 1=/folder ... | delete NAME
  justsort sort <folder or files>... --into <folder> --auto-only [options]
  justsort inside <folder>... [options]

How it works
  scan   Reads a pile and says what is there, what each file's date came from
         (the camera, then the name, then the file's own date), and what is
         left alone and why. Changes nothing.
  plan   Builds the plan: where every file would go. Writes a plan file and
         changes nothing. Files it cannot place with confidence wait for pass
         2: put a folder on them in the plan ("choice": {"to": "/folder"}, or
         {"skip": true}), or do it in the app.
  apply  Does the plan. Every move goes in a log first. Nothing is written
         over: a taken name gets a number. Across drives a file is copied and
         checked before the original goes. Trash is the system trash.
  undo   Puts back everything from the last apply (or the log you name),
         exactly where it was, unless something has changed or moved in.
  sort   For a run with nobody there (scheduled, or started by something
         else). With --auto-only it makes the plan and applies it in one go:
         what the dates settle is moved, logged and undoable, and everything
         else stays where it is and is counted as left. Choosing by hand is
         done in the window only. Without --auto-only it refuses.
  inside For a run with nobody there, after folders were made (by hand in
         the window, or any you have): each folder's own files go into dated
         folders inside it, such as wedding/2019-06 (--by year for
         wedding/2019). Folders inside it are not touched. One log, undoable.

plan
${optionLines('plan')}

apply
${optionLines('apply')}

sort
${optionLines('sort')}

inside
${optionLines('inside')}

keep
${optionLines('keep')}

buckets
${optionLines('buckets')}

Everywhere
${optionLines('all')}

Exit status: 0 done, 1 failed, 2 usage, 3 partly done (each file that could not
be moved or put back is named). With --json every outcome is JSON lines on stdout
ending in a "done" line. Logs, plans and bucket sets are kept in ${engine.dataDir()}.

Your files are only moved when you apply, never deleted, and nothing is
uploaded: this makes no network connection of any kind.`;
}

function describe() {
  const pkg = require('../package.json');
  let kit = null;
  try { kit = require('./kit/scan.cjs').VERSION; } catch { /* no kit in this checkout */ }
  return {
    schema: 'ponderdev.cli-describe/1',
    name: 'justsort', product: 'Just Sort', version: VERSION, licence: pkg.license, kit,
    command: 'justsort',
    job: 'Sort any pile of files (photos, videos, music, documents) into folders the person makes, by hand in the window. From the command line: the optional by-date passes, unattended (year folders over the whole pile, or dated folders inside the folders), and undo.',
    network: false,
    accepts: {
      mediaTypes: ['*/*', 'inode/directory'], extensions: ['*'],
      byVerb: {
        sort: { mediaTypes: ['*/*', 'inode/directory'], extensions: ['*'] }, inside: { mediaTypes: ['inode/directory'], extensions: [] },
        scan: { mediaTypes: ['*/*', 'inode/directory'], extensions: ['*'] }, plan: { mediaTypes: ['*/*', 'inode/directory'], extensions: ['*'] },
        apply: { mediaTypes: ['application/json'], extensions: ['.json'] }, undo: { mediaTypes: [], extensions: ['.jsonl'] },
      },
    },
    emits: {
      mediaTypes: ['application/json', 'inode/directory'], extensions: ['.json'],
      byVerb: { plan: { mediaTypes: ['application/json'], extensions: ['.json'] }, apply: { mediaTypes: ['inode/directory'], extensions: [] } },
    },
    arguments: [
      { name: 'verb', type: 'string', required: true, repeatable: false, values: VERBS, help: 'what to do. It comes first.' },
      { name: 'input', type: 'path', required: false, repeatable: true, help: 'scan, plan, sort: folders or files. inside: folders. apply: a plan file. undo: a log. buckets: list, show, save or delete, then a name.' },
    ],
    options: OPTIONS,
    output: {
      plan: 'a plan JSON file in the data folder (or -o), schema justsort.plan/1',
      apply: 'files moved into <into>/YYYY[/MM]/ and the folders you chose; a log in the data folder',
      inside: 'files moved into <folder>/YYYY-MM/ (or <folder>/YYYY/ with --by year); a log in the data folder',
      taken: 'a taken name becomes "name 2.ext"; nothing is written over',
    },
    result: {
      fields: { action: 'string' },
      byVerb: {
        scan: { inputs: 'array', files: 'integer', bytes: 'integer', byKind: 'object', bySource: '{camera,name,file,none}', excluded: 'integer', excludedByReason: 'object', excludedList: 'array of {path, reason, detail}', years: 'object' },
        plan: { plan: 'path', dest: 'path', by: 'string', files: 'integer', pass1: 'integer', pass2: 'integer', camera: 'integer', name: 'integer', file: 'integer', copies: 'integer', excluded: 'integer', excludedByReason: 'object', lookAlikeGroups: 'integer', markedForTrash: 'integer', trashedFiles: 'array of path', excludedList: 'array' },
        apply: { dryRun: 'boolean', log: 'path or null', moved: 'integer', trashed: 'integer', copiesMoved: 'integer', left: 'integer', skipped: 'integer', failed: 'integer', bytes: 'integer', summary: 'string', trashedFiles: 'array of path', moves: 'array of {from,to,action}, only with --dry-run' },
        undo: { log: 'path', at: 'string', restored: 'integer', missing: 'integer', conflicts: 'integer', trashLeft: 'integer', foldersRemoved: 'integer' },
        keep: { plan: 'path', group: 'integer', markedForTrash: 'integer', trashedFiles: 'array of path' },
        inside: { dryRun: 'boolean', by: 'string', folders: 'integer', log: 'path or null', files: 'integer', moved: 'integer', left: 'integer (no usable date, or only the file\'s own date with --file-date ask)', failed: 'integer', bytes: 'integer', summary: 'string', moves: 'array of {from,to,action}, only with --dry-run' },
        sort: { autoOnly: 'true', dryRun: 'boolean', dest: 'path', by: 'string', log: 'path or null', files: 'integer', moved: 'integer', trashed: 'integer', copiesMoved: 'integer', left: 'integer (files the dates could not settle, still where they were)', failed: 'integer', bytes: 'integer', summary: 'string', trashedFiles: 'array of path', excluded: 'integer', excludedByReason: 'object', moves: 'array of {from,to,action}, only with --dry-run' },
      },
      errors: {
        usage: 'the command line was wrong', 'bad-plan': 'a plan or log that is not one, or has been edited into nonsense',
        'nothing-to-sort': 'no ordinary files were found', exists: 'the destination is a file', 'nothing-to-undo': 'no sort to undo, or already undone',
        'needs-ffmpeg': '--near was asked for and ffmpeg was not found', cancelled: 'stopped by a signal',
        missing: 'a file was gone by the time it was to move (exit 3)', changed: 'a file marked for the trash, or the one kept in its place, is not as the plan saw it, so it was left (exit 3)', 'read-only': 'a file or folder is locked (exit 3)',
        'no-space': 'the destination disk is full (exit 3)', 'verify-failed': 'a copy did not match, the original was kept (exit 3)',
        conflict: 'undo: something is in the way or a file changed, left alone (exit 3)', 'in-trash': 'undo: a trashed file must be put back by hand (exit 3)', failed: 'anything else',
      },
    },
    needs: ['ffmpeg (only for --near, and for video dates in formats other than MP4 and MOV)'],
    io: {
      stdin: 'never read',
      stdout: 'the path written; with --json, JSON lines and nothing else.',
      stderr: 'progress and messages for people; with --json and --progress, progress as JSON lines',
    },
    exitCodes: EXIT,
    guarantees: [
      'nothing moves until apply, and apply --dry-run moves nothing and writes no log',
      'every move is logged as it happens, so a stopped run is undoable',
      'never writes over a file: a taken name gets a number',
      'across drives: copy, verify, then remove the original',
      'trash is the system trash, never a delete',
      'undo restores byte for byte and never overwrites a file that has appeared in the way',
      'files left alone (hidden, system, links, unreadable) are listed with the reason, never skipped silently',
      'no network connection of any kind',
      'never prompts',
      'inside moves only the ordinary files directly inside the folders named, into dated folders inside them; folders inside them and every other file are never touched',
      'sort --auto-only moves only what the dates settle; everything else stays where it was, is counted as left, and no choice is ever made for it',
    ],
  };
}

/* ---------------------------------------------------------------- running */

function flagsPart(argv) { const end = argv.indexOf('--'); return end === -1 ? argv : argv.slice(0, end); }

async function main(argv) {
  const flags = flagsPart(argv);
  // Written alone or =true; =false is off, and any other word is left for parseArgs to refuse.
  const asked = (...names) => flags.some((f) => {
    const [name, ...rest] = f.split('=');
    try { return names.includes(name) && switchOn(name, rest.length ? rest.join('=') : null); } catch { return false; }
  });
  if (asked('-h', '--help')) { process.stdout.write(`${usage()}\n`); return 0; }
  if (asked('-V', '--version')) { process.stdout.write(`${VERSION}\n`); return 0; }
  if (asked('--describe')) { process.stdout.write(`${JSON.stringify(describe(), null, 2)}\n`); return 0; }

  report.on = asked('--json');
  const p = parseArgs(argv);
  if (!p.verb) {
    if (!p.inputs.length && !p.json) process.stderr.write(`${usage()}\n\n`);
    throw new UsageError(`Say what to do: ${VERBS.join(', ')}.`);
  }
  try {
    return await ({ scan: scanVerb, plan: planVerb, apply: applyVerb, undo: undoVerb, logs: logsVerb, keep: keepVerb, buckets: bucketsVerb, sort: sortVerb, inside: insideVerb })[p.verb](p);
  } finally { clearProgress(p); }
}

process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') process.exit(0);
  process.stderr.write(`${err.message || err}\n`);
  process.exit(1);
});

function drainStdout() { return new Promise((resolve) => process.stdout.write('', () => resolve())); }

let finished = false;
async function finish(code, err) {
  if (finished) return;
  finished = true;
  if (err) {
    const message = String(err.message || err);
    const word = typeof err.code === 'string' && /^[a-z][a-z-]*$/.test(err.code) ? err.code : 'failed';
    report.error(word, message);
    process.stderr.write(word === 'usage' ? `${message}\n\nTry justsort --help\n` : `${shown(message)}\n`);
  }
  report.done(code);
  await drainStdout();
  process.exit(code);
}

function onSignal(code) {
  if (running.signal) return;
  running.signal = code;
  if (running.ctl) running.ctl.cancel();
  // The engine stops between files and the log is already valid; do not wait long for a slow copy.
  setTimeout(() => finish(code, failure('cancelled', 'Stopped.')), 3000).unref();
}

module.exports = { parseArgs, usage, describe, main, OPTIONS, EXIT };

if (require.main === module) {
  for (const [sig, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) process.on(sig, () => onSignal(code));
  main(process.argv.slice(2)).then(
    (code) => finish(running.signal || code),
    (err) => finish(running.signal || (err.code === 'usage' ? 2 : err.cancelled ? 130 : err.code === 'bad-plan' && false ? 2 : 1), err),
  );
}
