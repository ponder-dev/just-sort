'use strict';

/* The command line, run as a person or script would run it. node test/cli.test.cjs */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const fx = require('./fixtures.cjs');
const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');

const root = fx.tempDir('cli');
after(() => fs.rmSync(root, { recursive: true, force: true }));
const data = path.join(root, 'data');
const bin = path.join(root, 'bin');
const env = { ...process.env, JUSTSORT_DATA: data, JUSTSORT_TRASH_DIR: bin };

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env, timeout: 60000, ...opts });
  const lines = args.includes('--json') ? r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { ...r, lines, result: lines.find((l) => l.type === 'result'), done: lines.find((l) => l.type === 'done') };
}

const src = path.join(root, 'pile');
fx.put(src, 'camera.jpg', fx.jpeg('2019:04:12 10:11:12'), '2024-01-01');
fx.put(src, 'IMG_20180830_101010.jpg', fx.jpeg(null, 'dup'), '2024-01-01');
fx.put(src, 'IMG_20180830_101010 copy.jpg', fx.jpeg(null, 'dup'), '2024-01-01');
fx.put(src, 'notes.txt', 'hello', '2015-03-03T10:00:00');
fx.put(src, '.hidden', 'x');
fx.put(src, 'Thumbs.db', 'x');
const dest = path.join(root, 'sorted');
const planFile = path.join(root, 'plan.json');

test('scan says what is there, where each date came from, and what is left alone', () => {
  const r = run(['scan', src, '--json']);
  assert.equal(r.status, 0);
  assert.equal(r.result.files, 4);
  assert.deepEqual(r.result.bySource, { camera: 1, name: 2, file: 1, none: 0 });
  assert.equal(r.result.excluded, 2);
  assert.deepEqual(r.result.excludedByReason, { hidden: 1, system: 1 });
  assert.equal(r.result.excludedList.length, 2);
  assert.deepEqual(r.result.years, { 2019: 1, 2018: 2, 2015: 1 });
  assert.equal(r.done.exit, 0);
});

test('plan writes a plan file and changes nothing else', () => {
  const r = run(['plan', src, '--into', dest, '-o', planFile, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.result.plan, planFile);
  assert.equal(r.result.pass1, 2);
  assert.equal(r.result.pass2, 1);
  assert.equal(r.result.copies, 1);
  assert.ok(fs.existsSync(planFile));
  assert.ok(!fs.existsSync(dest));
  assert.equal(JSON.parse(fs.readFileSync(planFile, 'utf8')).schema, 'justsort.plan/1');
});

test('apply --dry-run shows the moves and moves nothing', () => {
  const before = fs.readdirSync(src).sort();
  const r = run(['apply', planFile, '--dry-run', '--json']);
  assert.equal(r.status, 0);
  assert.equal(r.result.dryRun, true);
  assert.equal(r.result.log, null);
  assert.equal(r.result.moves.length, 3);
  assert.deepEqual(fs.readdirSync(src).sort(), before);
  assert.ok(!fs.existsSync(data));
});

test('pass 2 by plan file, then apply, then undo', () => {
  const p = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  p.items.find((i) => i.name === 'notes.txt').choice = { to: path.join(dest, 'notes') };
  fs.writeFileSync(planFile, JSON.stringify(p));
  const a = run(['apply', planFile, '--json']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.result.moved, 3);
  assert.equal(a.result.copiesMoved, 1);
  assert.match(a.result.summary, /^4 files: 2 into years, 1 into your buckets, 1 duplicate, 0 errors$/);
  assert.ok(fs.existsSync(a.result.log));
  assert.ok(fs.existsSync(path.join(dest, 'notes', 'notes.txt')));
  assert.ok(fs.existsSync(path.join(src, '.hidden')));
  const logs = run(['logs', '--json']);
  assert.equal(logs.result.logs.length, 1);
  const u = run(['undo', '--json']);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(u.result.restored, 4);
  assert.ok(fs.existsSync(path.join(src, 'notes.txt')));
  assert.ok(!fs.existsSync(dest));
  const again = run(['undo', '--json']);
  assert.equal(again.status, 1);
  assert.equal(again.lines.find((l) => l.type === 'error').code, 'nothing-to-undo');
});

test('exit codes: usage is 2, nothing to sort is 1, a bad plan is 1, partly done is 3', () => {
  for (const args of [[], ['frobnicate'], ['plan', src], ['plan', src, '--into'], ['plan', src, '--into', dest, '--by', 'decade'], ['scan'], ['apply'], ['apply', 'a', 'b'], ['plan', src, '--into', dest, '--keep-best'], ['scan', src, '--nope']]) {
    const r = run([...args, '--json']);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.lines.find((l) => l.type === 'error').code, 'usage');
    assert.equal(r.done.exit, 2);
  }
  const missing = run(['scan', path.join(root, 'nothing'), '--json']);
  assert.equal(missing.status, 2);
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  const none = run(['plan', empty, '--into', dest, '--json']);
  assert.equal(none.status, 1);
  assert.equal(none.lines.find((l) => l.type === 'error').code, 'nothing-to-sort');
  fs.writeFileSync(path.join(root, 'junk.json'), '{}');
  const bad = run(['apply', path.join(root, 'junk.json'), '--json']);
  assert.equal(bad.status, 1);
  assert.equal(bad.lines.find((l) => l.type === 'error').code, 'bad-plan');
  const gone = run(['apply', path.join(root, 'absent.json'), '--json']);
  assert.equal(gone.status, 2);
});

test('partly done: one file that cannot move is named, the rest are done, exit 3', { skip: process.platform === 'win32' || (process.getuid && process.getuid() === 0) }, () => {
  const s = path.join(root, 'partly');
  fx.put(s, 'locked/IMG_20190101_000000.jpg', 'stuck');
  fx.put(s, 'IMG_20190202_000000.jpg', 'free');
  const pf = path.join(root, 'partly-plan.json');
  assert.equal(run(['plan', s, '--into', path.join(root, 'partly-out'), '-o', pf]).status, 0);
  fs.chmodSync(path.join(s, 'locked'), 0o555);
  try {
    const r = run(['apply', pf, '--json']);
    assert.equal(r.status, 3);
    assert.equal(r.result.failed, 1);
    assert.equal(r.result.moved, 1);
    const e = r.lines.find((l) => l.type === 'error');
    assert.equal(e.code, 'read-only');
    assert.ok(e.path.endsWith('IMG_20190101_000000.jpg'));
    assert.equal(r.done.exit, 3);
  } finally { fs.chmodSync(path.join(s, 'locked'), 0o755); }
});

test('without --json: a path or plain lines on stdout, messages on stderr', () => {
  const r = run(['plan', src, '--into', dest, '-o', path.join(root, 'plain-plan.json')]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), path.join(root, 'plain-plan.json'));
  assert.match(r.stderr, /4 files/);
  assert.match(r.stderr, /left alone, hidden: 1/);
});

test('bucket sets from the command line', () => {
  assert.equal(run(['buckets', 'save', 'Holidays', '--bucket', `1=${path.join(root, 'a')}`, '--bucket', `2=${path.join(root, 'b')}`, '--json']).status, 0);
  assert.deepEqual(run(['buckets', 'list', '--json']).result.sets, ['Holidays']);
  assert.deepEqual(run(['buckets', 'show', 'Holidays', '--json']).result.buckets, { 1: path.join(root, 'a'), 2: path.join(root, 'b') });
  assert.equal(run(['buckets', 'save', 'Bad', '--bucket', '0=/x', '--json']).status, 2);
  assert.equal(run(['buckets', 'delete', 'Holidays', '--json']).status, 0);
  assert.deepEqual(run(['buckets', 'list', '--json']).result.sets, []);
});

test('--near without ffmpeg is a plain error, not a crash', () => {
  const r = run(['plan', src, '--into', dest, '--near', '10', '--json'], { env: { ...env, JUSTSORT_FFMPEG: path.join(root, 'no-ffmpeg-here'), PATH: '/nonexistent' } });
  assert.notEqual(r.status, 0);
  assert.ok(['needs-ffmpeg', 'failed'].includes(r.lines.find((l) => l.type === 'error').code));
  assert.equal(r.done.ok, false);
});

test('keep: marks the rest of a look-alike group for the trash, only in the plan', () => {
  const p = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const h = (k) => k.toString(16).padStart(64, '0');
  const ids = p.items.filter((i) => i.pass === 1 && !i.copyOf);
  ids[0].dhash = h(0); ids[0].sharpness = 1; ids[0].width = ids[0].height = 10;
  ids[1].dhash = h(1); ids[1].sharpness = 9; ids[1].width = ids[1].height = 10;
  p.near = [{ id: 1, items: [ids[1].path, ids[0].path], best: ids[1].path, distance: 1 }];
  const f = path.join(root, 'keep-plan.json');
  fs.writeFileSync(f, JSON.stringify(p));
  const r = run(['keep', f, '--group', '1', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.result.markedForTrash, 2, 'the look-alike, and the identical copy that goes with it');
  const after = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(after.items.find((i) => i.path === ids[0].path).action, 'trash');
  assert.ok(fs.existsSync(ids[0].path), 'nothing trashed by marking');
  assert.equal(run(['keep', f, '--group', '1', '--clear', '--json']).result.markedForTrash, 0);
  assert.equal(run(['keep', f, '--json']).status, 2);
});

test('sort --auto-only moves only what the dates settle, leaves the rest counted as left, and undoes', () => {
  const s = path.join(root, 'auto-pile');
  fx.put(s, 'camera.jpg', fx.jpeg('2019:04:12 10:11:12'), '2024-01-01');
  fx.put(s, 'IMG_20180830_101010.jpg', fx.jpeg(null, 'a'), '2024-01-01');
  fx.put(s, 'notes.txt', 'only the file knows', '2015-03-03T10:00:00');
  const out = path.join(root, 'auto-out');
  const before = fs.existsSync(data) ? fs.readdirSync(path.join(data, 'logs')).length : 0;

  const dry = run(['sort', s, '--into', out, '--auto-only', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.result.action, 'sort');
  assert.equal(dry.result.dryRun, true);
  assert.equal(dry.result.log, null);
  assert.equal(dry.result.moves.length, 2);
  assert.ok(!fs.existsSync(out));

  const r = run(['sort', s, '--into', out, '--auto-only', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.result.autoOnly, true);
  assert.equal(r.result.moved, 2);
  assert.equal(r.result.left, 1);
  assert.equal(r.result.failed, 0);
  assert.equal(r.result.files, 3);
  assert.match(r.result.summary, /1 left where it was/);
  assert.ok(fs.existsSync(r.result.log));
  assert.ok(fs.existsSync(path.join(out, '2019', 'camera.jpg')));
  assert.ok(fs.existsSync(path.join(s, 'notes.txt')), 'the leftover stays where it was');
  assert.deepEqual(fs.readdirSync(out).sort(), ['2018', '2019']);
  assert.equal(fs.readdirSync(path.join(data, 'logs')).length, before + 1);
  assert.equal(r.done.exit, 0);

  const u = run(['undo', '--json']);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(u.result.restored, 2);
  assert.deepEqual(fs.readdirSync(s).sort(), ['IMG_20180830_101010.jpg', 'camera.jpg', 'notes.txt']);
});

test('sort without --auto-only is refused (the hand pass is in the window), and so is a missing folder or --into', () => {
  const s = path.join(root, 'auto-pile');
  for (const args of [['sort', s, '--into', path.join(root, 'nope-out')], ['sort', '--into', path.join(root, 'nope-out'), '--auto-only'], ['sort', s, '--auto-only']]) {
    const r = run([...args, '--json']);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.lines.find((l) => l.type === 'error').code, 'usage');
  }
  assert.ok(!fs.existsSync(path.join(root, 'nope-out')));
  // --auto-only belongs to sort alone
  assert.equal(run(['plan', s, '--into', path.join(root, 'nope-out'), '--auto-only', '--json']).status, 2);
});

test('sort --auto-only with --file-date place also files what only the file dates', () => {
  const s = path.join(root, 'auto-place');
  fx.put(s, 'notes.txt', 'x', '2015-03-03T10:00:00');
  const r = run(['sort', s, '--into', path.join(root, 'auto-place-out'), '--auto-only', '--file-date', 'place', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.result.moved, 1);
  assert.equal(r.result.left, 0);
  assert.ok(fs.existsSync(path.join(root, 'auto-place-out', '2015', 'notes.txt')));
});

test('--describe and --help name sort and --auto-only', () => {
  const d = JSON.parse(run(['--describe']).stdout);
  assert.ok(d.options.some((o) => o.flags.includes('--auto-only') && o.verbs.join() === 'sort'));
  assert.ok(d.result.byVerb.sort.left);
  assert.ok(d.guarantees.some((g) => /--auto-only/.test(g)));
  const help = run(['--help']).stdout;
  assert.match(help, /--auto-only/);
  assert.match(help, /justsort sort /);
});

test('inside: each folder\'s own files go into dated folders inside it, one log, undoable; --dry-run moves nothing', () => {
  const base = path.join(root, 'inside');
  fx.put(base, 'wedding/IMG_20190614_120000.jpg', fx.jpeg(null, 'a'), '2024-01-01');
  fx.put(base, 'wedding/IMG_20190720_120000.jpg', fx.jpeg(null, 'b'), '2024-01-01');
  fx.put(base, 'wedding/deeper/IMG_20150101_120000.jpg', fx.jpeg(null, 'c'), '2024-01-01');
  fx.put(base, 'dog/IMG_20180101_120000.jpg', fx.jpeg(null, 'd'), '2024-01-01');
  const dir = path.join(base, 'wedding');
  const dry = run(['inside', dir, path.join(base, 'dog'), '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.result.action, 'inside');
  assert.equal(dry.result.dryRun, true);
  assert.equal(dry.result.log, null);
  assert.equal(dry.result.moves.length, 3);
  assert.ok(!fs.existsSync(path.join(dir, '2019-06')));
  const before = fs.existsSync(data) && fs.existsSync(path.join(data, 'logs')) ? fs.readdirSync(path.join(data, 'logs')).length : 0;
  const r = run(['inside', dir, path.join(base, 'dog'), '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.result.by, 'month');
  assert.equal(r.result.moved, 3);
  assert.equal(r.result.failed, 0);
  assert.equal(r.result.files, 3, 'a folder inside a folder is not looked into');
  assert.ok(fs.existsSync(path.join(dir, '2019-06', 'IMG_20190614_120000.jpg')));
  assert.ok(fs.existsSync(path.join(dir, '2019-07', 'IMG_20190720_120000.jpg')));
  assert.ok(fs.existsSync(path.join(base, 'dog', '2018-01', 'IMG_20180101_120000.jpg')));
  assert.ok(fs.existsSync(path.join(dir, 'deeper', 'IMG_20150101_120000.jpg')), 'untouched');
  assert.equal(fs.readdirSync(path.join(data, 'logs')).length, before + 1, 'one log');
  const u = run(['undo', '--json']);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(u.result.restored, 3);
  assert.ok(fs.existsSync(path.join(dir, 'IMG_20190614_120000.jpg')));
  assert.ok(!fs.existsSync(path.join(dir, '2019-06')));
  const year = run(['inside', dir, '--by', 'year', '--json']);
  assert.equal(year.status, 0, year.stderr);
  assert.ok(fs.existsSync(path.join(dir, '2019', 'IMG_20190614_120000.jpg')));
});

test('inside: a missing folder, a file, or nothing named is a usage error; a folder with no files is nothing to sort', () => {
  const base = path.join(root, 'inside-bad');
  fx.put(base, 'file.txt', 'x');
  fs.mkdirSync(path.join(base, 'empty'), { recursive: true });
  for (const args of [['inside'], ['inside', path.join(base, 'nope')], ['inside', path.join(base, 'file.txt')]]) {
    const r = run([...args, '--json']);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.lines.find((l) => l.type === 'error').code, 'usage');
  }
  const none = run(['inside', path.join(base, 'empty'), '--json']);
  assert.equal(none.status, 1);
  assert.equal(none.lines.find((l) => l.type === 'error').code, 'nothing-to-sort');
  assert.equal(run(['inside', path.join(base, 'empty'), '--into', root, '--json']).status, 2, '--into is not an option of inside');
});

test('--describe and --help say any pile of files, the window sorts by hand, and name inside', () => {
  const d = JSON.parse(run(['--describe']).stdout);
  assert.match(d.job, /photos, videos, music, documents/);
  assert.match(d.job, /by hand in the window/);
  assert.ok(d.options.some((o) => o.flags.includes('--by') && o.verbs.includes('inside')));
  assert.ok(d.result.byVerb.inside.moved);
  assert.ok(d.guarantees.some((g) => /^inside /.test(g)));
  const help = run(['--help']).stdout;
  assert.match(help, /any pile of files \(photos, videos, music, documents\)/);
  assert.match(help, /justsort inside /);
});

test('what goes to the trash is named and counted, and undo is offered only for a run that moved something', () => {
  const pile = path.join(root, 'named');
  fx.put(pile, 'IMG_20190101_000000.txt', 'same');
  fx.put(pile, 'IMG_20190101_000000 copy.txt', 'same');
  const made = path.join(root, 'named.json');
  const p = run(['plan', pile, '--into', path.join(root, 'named-out'), '--duplicates', 'trash', '-o', made]);
  assert.match(p.stderr, /1 file marked for the trash:\n .*IMG_20190101_000000 copy\.txt/);
  const dry = run(['apply', made, '--dry-run', '--json']);
  assert.equal(dry.result.trashed, 1);
  const done = run(['apply', made]);
  assert.match(done.stderr, /2 files: 1 into years, 1 to the trash, 0 errors\./);
  assert.match(done.stderr, /to the trash:\n .*IMG_20190101_000000 copy\.txt/);
  assert.match(done.stderr, /to undo: justsort undo/);
  const still = path.join(root, 'still');
  fx.put(still, 'undated.txt', 'x');
  const none = run(['sort', still, '--into', path.join(root, 'still-out'), '--auto-only']);
  assert.doesNotMatch(none.stderr, /to undo/);
  const dated = path.join(root, 'dated');
  fx.put(dated, 'IMG_20190101_000000.txt', 'x');
  assert.match(run(['inside', dated]).stderr, /1 file: 1 sorted by date\./);
  run(['undo']);
  const back = run(['undo']);
  assert.match(back.stderr, /Undoing the sort of \d{4}-\d\d-\d\d \d\d:\d\d:\d\d, from .*named\./);
});

test('a look-alike and an identical copy that go to the trash are counted as that: dry run, real run and the log alike', () => {
  const pile = path.join(root, 'both-kinds');
  fx.put(pile, 'IMG_20190101_000000.jpg', fx.jpeg(null, 'one'));
  fx.put(pile, 'IMG_20190101_000000 copy.jpg', fx.jpeg(null, 'one'));
  fx.put(pile, 'IMG_20190101_000001.jpg', fx.jpeg(null, 'nearly one'));
  const made = path.join(root, 'both-kinds.json');
  assert.equal(run(['plan', pile, '--into', path.join(root, 'both-kinds-out'), '--duplicates', 'trash', '-o', made]).status, 0);
  // The look-alike group is written in by hand, as --near would find it, so no ffmpeg is needed.
  const p = JSON.parse(fs.readFileSync(made, 'utf8'));
  const [first, other] = p.items.filter((i) => !i.copyOf);
  for (const i of [first, other]) Object.assign(i, { dhash: '0'.repeat(64), width: 10, height: 10, sharpness: 1 });
  p.near = [{ id: 1, items: [first.path, other.path], best: first.path, distance: 0 }];
  fs.writeFileSync(made, JSON.stringify(p));
  assert.equal(run(['keep', made, '--group', '1']).status, 0);
  const said = '3 files: 1 into years, 2 to the trash, 0 errors';
  assert.equal(run(['apply', made, '--dry-run', '--json']).result.summary, said);
  const done = run(['apply', made, '--json']);
  assert.equal(done.result.summary, said);
  const end = fs.readFileSync(done.result.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).pop();
  assert.equal(end.type, 'end');
  assert.equal(end.summary, said);
  assert.equal(run(['undo', done.result.log]).status, 0);
});

test('a sort stopped part way says how much was moved and where the log is', { skip: process.platform === 'win32' }, async () => {
  const { spawn } = require('node:child_process');
  const pile = path.join(root, 'many');
  for (let i = 0; i < 3000; i++) fx.put(pile, `IMG_20190101_000000 ${i}.txt`, String(i));
  const made = path.join(root, 'many.json');
  run(['plan', pile, '--into', path.join(root, 'many-out'), '-o', made]);
  const child = spawn(process.execPath, [CLI, 'apply', made, '--json'], { env });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const landed = () => { try { return fs.readdirSync(path.join(root, 'many-out', '2019')).length; } catch { return 0; } };
  const timer = setInterval(() => { if (landed() > 50) { clearInterval(timer); child.kill('SIGINT'); } }, 2);
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearInterval(timer);
  assert.equal(code, 130);
  const lines = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const result = lines.find((l) => l.type === 'result');
  assert.equal(result.moved, landed());
  assert.ok(fs.existsSync(result.log));
  const said = lines.find((l) => l.type === 'error').message;
  assert.ok(said.startsWith(`Stopped. ${result.moved.toLocaleString("en-GB")} files were moved.`) && said.includes(result.log), said);
  assert.equal(lines.find((l) => l.type === 'done').results, 1);
});

test('a switch written as =false is off, and a word that is neither is refused', () => {
  const pile = path.join(root, 'switch');
  fx.put(pile, 'IMG_20190101_000000.txt', 'x');
  const r = run(['sort', pile, '--into', path.join(root, 'switch-out'), '--auto-only', '--dry-run=false', '--json=true']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout.split('\n')[0]).dryRun, false);
  assert.equal(run(['logs', '--json=false']).stdout, '');
  assert.equal(run(['logs', '--help=false']).stdout, '');
  assert.equal(run(['logs', '--dry-run=maybe']).status, 2);
  assert.equal(run(['logs', '--quiet=maybe']).status, 2);
  assert.match(run(['plan', pile, '--into', path.join(root, 'switch-out'), '--keep-best=false']).stderr, /file/, '--keep-best=false does not ask for --near');
});
