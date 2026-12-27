'use strict';

/* Edges a review found before the first release: each promise held on the path that broke it. node test/edges.test.cjs */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const engine = require('../src/engine.cjs');
const plan = require('../src/plan.js');
const dates = require('../src/dates.cjs');
const fx = require('./fixtures.cjs');

const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');
const root = fx.tempDir('edges');
after(() => fs.rmSync(root, { recursive: true, force: true }));
const data = path.join(root, 'data');
const env = { ...process.env, JUSTSORT_DATA: data, JUSTSORT_TRASH_DIR: path.join(root, 'bin') };
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env, timeout: 60000 });

test('the edit time is not the camera date: a date in the name wins over it', () => {
  const parsed = dates.parseTiff(fx.exifTiff('2023:05:01 10:00:00', 0x0132));
  assert.equal(parsed.date, null);
  assert.ok(parsed.edited);
  const named = plan.dateFromName('IMG_20190412_101112.jpg');
  const chosen = plan.chooseDate({ camera: null, name: named.date, edited: parsed.edited, file: '2024-01-01T00:00:00' });
  assert.equal(chosen.source, 'name');
  assert.equal(chosen.date.slice(0, 4), '2019');
  // With no date in the name, the edit time still beats the file's own date.
  assert.equal(plan.chooseDate({ edited: parsed.edited, file: '2024-01-01T00:00:00' }).date.slice(0, 4), '2023');
});

test('a hand choice beats a look-alike mark: a file put in a bucket is moved, not trashed', () => {
  const items = [{ path: '/p/a.jpg', name: 'a.jpg', pass: 2, date: null, reject: true, choice: { to: '/sorted/Beach' } }];
  const resolved = plan.resolve({ dest: '/sorted', by: 'year', items });
  assert.equal(resolved.items[0].action, 'move');
  assert.equal(resolved.items[0].to, '/sorted/Beach');
});

test('a Photos library inside the pile is left whole, and said why', async () => {
  const pile = path.join(root, 'pile-lib');
  fx.put(pile, 'IMG_20190412_101112.jpg', fx.jpeg(null));
  fx.put(pile, 'Photos Library.photoslibrary/originals/0/IMG_1.jpg', fx.jpeg('2018:01:01 10:00:00'));
  const scanned = await engine.scan([pile]);
  assert.deepEqual(scanned.files.map((f) => f.name), ['IMG_20190412_101112.jpg']);
  const lib = scanned.excluded.find((e) => e.reason === 'package');
  assert.ok(lib, 'the library is listed as left alone');
  assert.equal(lib.name, 'Photos Library.photoslibrary');
});

test('a plan is never written over: -o onto a file refuses, and two plans in one second get two names', () => {
  const pile = path.join(root, 'pile-plan');
  fx.put(pile, 'IMG_20190412_101112.jpg', fx.jpeg(null));
  const taken = fx.put(root, 'taken.json', 'mine\n');
  const r = run(['plan', pile, '--into', path.join(root, 'out'), '-o', taken, '--json']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(taken, 'utf8'), 'mine\n');
  const a = run(['plan', pile, '--into', path.join(root, 'out'), '--json']);
  const b = run(['plan', pile, '--into', path.join(root, 'out'), '--json']);
  const planOf = (x) => x.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.type === 'result').plan;
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  assert.notEqual(planOf(a), planOf(b));
  assert.ok(fs.existsSync(planOf(a)) && fs.existsSync(planOf(b)));
});

test('an option is refused on a verb that does not take it: undo --dry-run undoes nothing', () => {
  const r = run(['undo', '--dry-run', '--json']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const done = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.type === 'done');
  assert.equal(done.exit, 2);
  assert.equal(run(['apply', 'x.json', '--into', root]).status, 2);
});

test('keep still updates its own plan file in place', () => {
  const file = path.join(root, 'keep.json');
  engine.savePlan({ a: 1 }, file);
  engine.savePlan({ a: 2 }, file, { replace: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 2 });
});

test('a full destination stops the run, and the files never tried are counted and named', async () => {
  const pile = path.join(root, 'pile-full');
  for (const n of [1, 2, 3, 4]) fx.put(pile, `IMG_2019041${n}_101112.jpg`, fx.jpeg(null));
  const thePlan = await engine.buildPlan([pile], { dest: path.join(root, 'full-out') });
  // The first file fails as a full disk would.
  const real = fs.linkSync;
  let calls = 0;
  fs.linkSync = (...a) => { if (++calls === 1) throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); return real(...a); };
  try {
    const result = await engine.applyPlan(thePlan, { dataDir: data });
    assert.equal(result.moved, 0);
    assert.equal(result.failed, 1);
    assert.equal(result.untried, 3);
    assert.equal(result.left, 3);
    assert.ok(result.errors.some((e) => e.code === 'no-space' && /3 more files were not tried/.test(e.message)));
  } finally { fs.linkSync = real; }
});

test('the window sends trash through the engine, so undo can bring it back (only the Recycle Bin goes through Electron)', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  assert.match(main, /engine\.systemTrash\(file\)/);
  assert.doesNotMatch(main, /trash: \(file\) => shell\.trashItem\(file\),/);
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  assert.match(app, /r\.trashLeft/, 'the undo card counts files still in the trash');
});

test('a Photos library named or dropped as the pile itself is refused, and nothing in it moves', async () => {
  const lib = path.join(root, 'Named.photoslibrary');
  const inside = fx.put(lib, 'originals/0/IMG_1.jpg', fx.jpeg('2018:01:01 10:00:00'));
  await assert.rejects(engine.buildPlan([lib], { dest: path.join(root, 'lib-out') }), (err) => err.code === 'nothing-to-sort' && /keeps as one item/.test(err.message));
  const r = run(['plan', lib, '--into', path.join(root, 'lib-out'), '--json']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(fs.existsSync(inside));
  assert.ok(!fs.existsSync(path.join(root, 'lib-out')));
});

test('a look-alike put in a bucket by hand is not counted as marked for the trash', () => {
  const src = fs.readFileSync(CLI, 'utf8');
  assert.doesNotMatch(src, /filter\(\(i\) => i\.reject\)\.length/);
  // What is counted is what apply would trash: a mark overruled by a hand choice has another action.
  assert.match(src, /filter\(\(i\) => i\.action === 'trash'\)/);
});

test('a folder inside a Photos library (Show Package Contents) given as the pile is refused, and nothing in it moves', async () => {
  const lib = path.join(root, 'Inner.photoslibrary');
  const inside = fx.put(lib, 'originals/0/IMG_2.jpg', fx.jpeg('2018:01:01 10:00:00'));
  await assert.rejects(engine.buildPlan([path.join(lib, 'originals')], { dest: path.join(root, 'inner-out') }), (err) => err.code === 'nothing-to-sort' && /Inner\.photoslibrary/.test(err.message));
  await assert.rejects(engine.buildPlan([inside], { dest: path.join(root, 'inner-out') }), (err) => err.code === 'nothing-to-sort');
  assert.ok(fs.existsSync(inside));
});

test('one package among several piles is left out with its reason, and the rest is sorted', async () => {
  const lib = path.join(root, 'Mixed.photoslibrary');
  fx.put(lib, 'originals/0/IMG_3.jpg', fx.jpeg('2018:01:01 10:00:00'));
  const pile = path.join(root, 'pile-mixed');
  fx.put(pile, 'IMG_20190412_101112.jpg', fx.jpeg(null));
  const scanned = await engine.scan([pile, lib, path.join(lib, 'originals')]);
  assert.deepEqual(scanned.files.map((f) => f.name), ['IMG_20190412_101112.jpg']);
  assert.equal(scanned.excluded.filter((e) => e.reason === 'package').length, 2);
});

test('a plan still saves on a drive with no hard links, and still never writes over a file', () => {
  const real = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error('not supported'), { code: 'EPERM' }); };
  try {
    const file = path.join(root, 'nolinks.json');
    engine.savePlan({ a: 1 }, file);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
    assert.throws(() => engine.savePlan({ a: 2 }, file), (err) => err.code === 'exists');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
  } finally { fs.linkSync = real; }
});
