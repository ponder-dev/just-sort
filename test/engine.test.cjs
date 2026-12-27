'use strict';

/* The engine on real files in a temp folder: scan, dates, plan, apply, undo, buckets, look-alikes. node test/engine.test.cjs */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const engine = require('../src/engine.cjs');
const plan = require('../src/plan.js');
const dates = require('../src/dates.cjs');
const fx = require('./fixtures.cjs');

const root = fx.tempDir('engine');
after(() => fs.rmSync(root, { recursive: true, force: true }));
const data = path.join(root, 'data');
const localOf = (iso) => plan.isoFromDate(new Date(iso));

function tree(dir) {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { out.push(`${path.relative(dir, f).split(path.sep).join("/")}/`); walk(f); } else out.push(path.relative(dir, f).split(path.sep).join("/"));
    }
  }(dir));
  return out.sort();
}

test('camera dates: JPEG, HEIC and MP4 (moov first or last), and a damaged file is simply undated', () => {
  const dir = fx.tempDir('cam');
  try {
    assert.equal(dates.readCamera(fx.put(dir, 'a.jpg', fx.jpeg('2019:04:12 10:11:12'))).date, '2019-04-12T10:11:12');
    assert.equal(dates.readCamera(fx.put(dir, 'b.heic', fx.heic('2020:01:02 03:04:05'))).date, '2020-01-02T03:04:05');
    assert.equal(dates.readCamera(fx.put(dir, 'c.mp4', fx.mp4('2021-06-15T12:00:00Z'))).date, localOf('2021-06-15T12:00:00Z'));
    assert.equal(dates.readCamera(fx.put(dir, 'd.mov', fx.mp4('2021-06-15T12:00:00Z', { moovFirst: false }))).date, localOf('2021-06-15T12:00:00Z'));
    assert.equal(dates.readCamera(fx.put(dir, 'e.jpg', fx.jpeg(null))).date, null);
    assert.equal(dates.readCamera(fx.put(dir, 'f.jpg', fx.jpeg('0000:00:00 00:00:00'))).date, null);
    assert.equal(dates.readCamera(fx.put(dir, 'g.jpg', Buffer.from('not a picture at all'))).date, null);
    assert.equal(dates.readCamera(fx.put(dir, 'h.heic', Buffer.from('....ftypheic garbage'))).date, null);
    assert.equal(dates.readCamera(path.join(dir, 'nope.jpg')).date, null);
    // A JPEG with the wrong extension is still read.
    assert.equal(dates.readCamera(fx.put(dir, 'i.dat', fx.jpeg('2018:08:08 08:08:08'))).date, '2018-08-08T08:08:08');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function pile(name) {
  const dir = path.join(root, name);
  fx.put(dir, 'camera.jpg', fx.jpeg('2019:04:12 10:11:12'), '2024-01-01');
  fx.put(dir, 'sub/IMG_20180830_101010.jpg', fx.jpeg(null, 'same'), '2024-01-01');
  fx.put(dir, 'sub/IMG_20180830_101010 copy.jpg', fx.jpeg(null, 'same'), '2024-01-01');
  fx.put(dir, 'plain.txt', 'hello', '2015-03-03T10:00:00');
  fx.put(dir, '.hidden', 'x');
  fx.put(dir, '._camera.jpg', 'x');
  fx.put(dir, 'Thumbs.db', 'x');
  fs.symlinkSync(path.join(dir, 'plain.txt'), path.join(dir, 'link.txt'));
  return dir;
}

test('scan reads everything ordinary and lists what it leaves alone, with a reason each', async () => {
  const dir = pile('scan');
  const s = await engine.scan([dir]);
  assert.deepEqual(s.files.map((f) => f.name).sort(), ['IMG_20180830_101010 copy.jpg', 'IMG_20180830_101010.jpg', 'camera.jpg', 'plain.txt']);
  assert.deepEqual(s.counts.byReason, { 'resource-fork': 1, hidden: 1, system: 1, symlink: 1 });
  assert.ok(s.excluded.every((e) => e.detail && e.path && e.name));
});

test('scan leaves the destination folder out when it is inside what is scanned', async () => {
  const dir = pile('inside');
  fx.put(dir, 'sorted/2019/a.jpg', 'x');
  const s = await engine.scan([dir], { dest: path.join(dir, 'sorted') });
  assert.ok(!s.files.some((f) => f.name === 'a.jpg'));
  assert.equal(s.counts.byReason['inside-destination'], 1);
});

test('scan names a path that is not there as a usage error', async () => {
  await assert.rejects(engine.scan([path.join(root, 'nothing-here')]), { code: 'usage' });
});

test('a plan: the camera beats the name beats the file date, duplicates are found by content', async () => {
  const dir = pile('plan');
  const dest = path.join(root, 'plan-out');
  const p = await engine.buildPlan([dir], { dest });
  const by = (n) => p.items.find((i) => i.name === n);
  assert.equal(by('camera.jpg').source, 'camera');
  assert.equal(by('camera.jpg').to, path.join(dest, '2019'));
  assert.equal(by('IMG_20180830_101010.jpg').source, 'name');
  assert.equal(by('IMG_20180830_101010.jpg').to, path.join(dest, '2018'));
  assert.equal(by('plain.txt').source, 'file');
  assert.equal(by('plain.txt').pass, 2);
  assert.equal(by('IMG_20180830_101010 copy.jpg').copyOf, by('IMG_20180830_101010.jpg').path);
  assert.equal(p.totals.excluded, 4);
});

test('apply moves, logs and summarises; undo puts everything back and removes the folders it made', async () => {
  const dir = pile('apply');
  const dest = path.join(root, 'apply-out');
  const before = tree(dir);
  const p = plan.choose(await engine.buildPlan([dir], { dest }), path.join(dir, 'plain.txt'), { to: path.join(dest, 'notes') });
  const r = await engine.applyPlan(p, { dataDir: data });
  assert.equal(r.failed, 0);
  assert.equal(r.moved, 3);
  assert.equal(r.copiesMoved, 1);
  assert.match(r.summary, /^4 files: 2 into years, 1 into your buckets, 1 duplicate, 0 errors$/);
  assert.deepEqual(tree(dest), ['2018/', '2018/IMG_20180830_101010 copy.jpg', '2018/IMG_20180830_101010.jpg', '2019/', '2019/camera.jpg', 'notes/', 'notes/plain.txt']);
  const log = fs.readFileSync(r.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log[0].type, 'header');
  assert.equal(log.filter((l) => l.type === 'move').length, 4);
  assert.equal(log[log.length - 1].type, 'end');
  assert.ok(log.filter((l) => l.type === 'move').every((l) => l.from && l.to && l.bytes >= 0 && l.mtimeMs));
  assert.equal(engine.listLogs({ dataDir: data })[0].moved, 4);

  const u = await engine.undo(null, { dataDir: data });
  assert.equal(u.restored, 4);
  assert.equal(u.conflicts, 0);
  assert.ok(u.foldersRemoved >= 3);
  assert.deepEqual(tree(dir), before);
  assert.ok(!fs.existsSync(dest), 'the destination the sort made is gone');
  await assert.rejects(engine.undo(r.log, { dataDir: data }), { code: 'nothing-to-undo' });
});

test('a file keeps its modified time through a move and an undo', async () => {
  const dir = path.join(root, 'mtime');
  const f = fx.put(dir, 'IMG_20190101_000000.jpg', 'abc', '2012-02-02T02:02:02');
  const want = fs.statSync(f).mtimeMs;
  const p = await engine.buildPlan([dir], { dest: path.join(root, 'mtime-out') });
  const r = await engine.applyPlan(p, { dataDir: data });
  assert.equal(fs.statSync(path.join(root, 'mtime-out', '2019', 'IMG_20190101_000000.jpg')).mtimeMs, want);
  await engine.undo(r.log, { dataDir: data });
  assert.equal(fs.statSync(f).mtimeMs, want);
});

test('apply --dry-run lists exactly the moves and touches nothing', async () => {
  const dir = pile('dry');
  const dest = path.join(root, 'dry-out');
  const p = await engine.buildPlan([dir], { dest });
  const before = tree(dir);
  const logsBefore = engine.listLogs({ dataDir: path.join(root, 'dry-data') }).length;
  const r = await engine.applyPlan(p, { dryRun: true, dataDir: path.join(root, 'dry-data') });
  assert.equal(r.dryRun, true);
  assert.equal(r.log, null);
  assert.equal(r.moves.length, 3);
  assert.deepEqual(tree(dir), before);
  assert.ok(!fs.existsSync(dest));
  assert.equal(engine.listLogs({ dataDir: path.join(root, 'dry-data') }).length, logsBefore);
});

test('a loaded plan is checked and re-derived', () => {
  const file = path.join(root, 'bad.json');
  fs.writeFileSync(file, '{ nope');
  assert.throws(() => engine.loadPlan(file), { code: 'bad-plan' });
  fs.writeFileSync(file, JSON.stringify({ schema: 'something/else' }));
  assert.throws(() => engine.loadPlan(file), { code: 'bad-plan' });
  assert.throws(() => engine.loadPlan(path.join(root, 'absent.json')), { code: 'usage' });
});

test('an empty folder has nothing to sort, a file as destination is refused', async () => {
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  await assert.rejects(engine.buildPlan([empty], { dest: path.join(root, 'o') }), { code: 'nothing-to-sort' });
  const f = fx.put(root, 'a-file', 'x');
  await assert.rejects(engine.buildPlan([empty], { dest: f }), { code: 'exists' });
});

test('bucket sets are saved, listed, loaded and deleted, and bad ones refused', () => {
  const opts = { dataDir: path.join(root, 'sets') };
  engine.saveBucketSet('Holidays', { 1: '/photos/2019', 2: '/photos/misc' }, opts);
  assert.deepEqual(engine.listBucketSets(opts), ['Holidays']);
  assert.deepEqual(engine.loadBucketSet('Holidays', opts), { 1: '/photos/2019', 2: '/photos/misc' });
  assert.throws(() => engine.saveBucketSet('x', { 0: '/a' }, opts), { code: 'usage' });
  assert.throws(() => engine.saveBucketSet('x', { 1: 'relative' }, opts), { code: 'usage' });
  assert.throws(() => engine.saveBucketSet('../evil', { 1: '/a' }, opts), { code: 'usage' });
  engine.deleteBucketSet('Holidays', opts);
  assert.deepEqual(engine.listBucketSets(opts), []);
});

test('describing a file for the window', () => {
  const dir = path.join(root, 'describe');
  const text = engine.describeFile(fx.put(dir, 'a.txt', 'line one\nline two\n'));
  assert.equal(text.kind, 'text');
  assert.equal(text.preview, 'text');
  assert.equal(text.textExcerpt, 'line one\nline two\n');
  assert.equal(engine.describeFile(fx.put(dir, 'a.jpg', fx.jpeg('2019:04:12 10:11:12'))).preview, 'image');
  const heic = engine.describeFile(fx.put(dir, 'a.heic', fx.heic('2020:01:02 03:04:05')));
  assert.equal(heic.preview, 'frame');
  assert.equal(heic.source, 'camera');
  assert.equal(engine.describeFile(fx.put(dir, 'a.mp4', fx.mp4('2021-06-15T12:00:00Z'))).preview, 'frame');
  assert.equal(engine.describeFile(fx.put(dir, 'a.pdf', '%PDF-1.4')).preview, 'pdf');
  assert.equal(engine.describeFile(fx.put(dir, 'a.bin', Buffer.from([0, 1, 2]))).preview, 'generic');
  assert.equal(engine.describeFile(fx.put(dir, 'b.bin', Buffer.from([0, 1, 2]))).textExcerpt, null);
});

/* ---- look-alikes, needs ffmpeg ---- */

const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('look-alikes: a re-saved copy and a resized copy are grouped, another picture is not; the sharpest is best', { skip: !haveFfmpeg }, async () => {
  const dir = path.join(root, 'near');
  fs.mkdirSync(dir, { recursive: true });
  const ff = (args) => assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]).status, 0);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=1', '-frames:v', '1', path.join(dir, 'sharp.png')]);
  ff(['-i', path.join(dir, 'sharp.png'), '-vf', 'gblur=sigma=6', path.join(dir, 'blurred.png')]);
  ff(['-i', path.join(dir, 'sharp.png'), '-vf', 'scale=320:240', path.join(dir, 'small.png')]);
  ff(['-f', 'lavfi', '-i', 'mandelbrot=size=640x480', '-frames:v', '1', path.join(dir, 'other.png')]);
  // Dates by name so nothing waits for pass 2 and the test is about the groups.
  for (const n of ['sharp', 'blurred', 'small', 'other']) fs.renameSync(path.join(dir, `${n}.png`), path.join(dir, `${n}_20190101_000000.png`));
  const p = await engine.buildPlan([dir], { dest: path.join(root, 'near-out'), near: 12 });
  assert.equal(p.near.length, 1);
  const names = p.near[0].items.map((x) => path.basename(x));
  assert.equal(names[0], 'sharp_20190101_000000.png');
  assert.deepEqual(names.sort(), ['blurred_20190101_000000.png', 'sharp_20190101_000000.png', 'small_20190101_000000.png']);
  assert.ok(p.items.every((i) => !i.reject && i.action === 'move'), 'finding them trashes nothing');
  const a = engine.analyseImage(path.join(dir, 'sharp_20190101_000000.png'));
  assert.equal(a.width, 640);
  assert.equal(a.height, 480);
  assert.ok(a.sharpness > engine.analyseImage(path.join(dir, 'blurred_20190101_000000.png')).sharpness);
  assert.equal(engine.analyseImage(path.join(root, 'engine.test-none.png'), {}), null);
});

test('different dark, plain and written pictures are no look-alikes, and their saved-again copies still are', { skip: !haveFfmpeg }, async () => {
  const ff = (args) => assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]).status, 0);
  const make = (dir, name, colour, boxes = []) => ff(['-f', 'lavfi', '-i', `color=c=${colour}:size=640x480`, ...(boxes.length ? ['-vf', boxes.map(([x, y, w, h, c]) => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${c}:t=fill`).join(',')] : []), '-frames:v', '1', path.join(dir, name)]);
  const found = async (name, pictures) => {
    const dir = path.join(root, `plain-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    pictures(dir);
    return (await engine.buildPlan([dir], { dest: `${dir}-out`, near: 10 })).near.map((g) => g.items.map((x) => path.basename(x)).sort());
  };
  const lines = (last) => [[60, 60, 300, 16, 'black'], [60, 140, 400, 10, 'black'], [60, 180, 380, 10, 'black'], [60, 220, last, 10, 'black']];
  assert.deepEqual(await found('different', (d) => {
    make(d, 'night1.png', '0x050505', [[40, 40, 80, 60, 'white']]);
    make(d, 'night2.png', '0x050505', [[500, 380, 80, 60, 'white']]);
    for (const c of ['red', 'blue', 'white', 'black']) make(d, `${c}.png`, c);
  }), []);
  assert.deepEqual(await found('pages', (d) => { make(d, 'april.png', 'white', lines(200)); make(d, 'march.png', 'white', lines(236)); }), []);
  for (const [name, colour, boxes] of [['night', '0x050505', [[40, 40, 80, 60, 'white']]], ['page', 'white', lines(200)]]) {
    const groups = await found(`same-${name}`, (d) => {
      make(d, 'a.png', colour, boxes);
      ff(['-i', path.join(d, 'a.png'), '-q:v', '8', path.join(d, 'resaved.jpg')]);
      ff(['-i', path.join(d, 'a.png'), '-vf', 'scale=320:240', path.join(d, 'small.png')]);
      ff(['-i', path.join(d, 'a.png'), '-vf', 'eq=brightness=0.07', '-q:v', '3', path.join(d, 'brighter.jpg')]);
    });
    assert.deepEqual(groups, [['a.png', 'brighter.jpg', 'resaved.jpg', 'small.png']], name);
  }
});

test('a phone photo built from tiles gets a fingerprint, and a picture turned by its tag is compared as it is shown', { skip: !haveFfmpeg }, async () => {
  const sample = process.env.KIT_PHONE_HEIC; // a real tiled HEIC; none is kept in the repository
  const dir = path.join(root, 'turned');
  fs.mkdirSync(dir, { recursive: true });
  const ff = (args) => assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]).status, 0);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x480', '-frames:v', '1', '-q:v', '3', path.join(dir, 'plain.jpg')]);
  // The same pixels with an EXIF block saying "turn me a quarter": shown, it is a different picture.
  const jpg = fs.readFileSync(path.join(dir, 'plain.jpg'));
  const tiff = Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, tiff.length + 8]), Buffer.from('Exif\0\0', 'latin1'), tiff]);
  fs.writeFileSync(path.join(dir, 'turned.jpg'), Buffer.concat([jpg.subarray(0, 2), app1, jpg.subarray(2)]));
  const turned = engine.analyseImage(path.join(dir, 'turned.jpg'));
  assert.deepEqual([turned.width, turned.height], [480, 640]);
  assert.equal((await engine.buildPlan([dir], { dest: `${dir}-out`, near: 10 })).near.length, 0);
  if (!sample) return;
  const shot = engine.analyseImage(sample);
  assert.ok(shot && shot.width > 1000 && shot.dhash, 'a tiled HEIC is read whole');
  const seen = await engine.preview(sample, { size: 320, cacheDir: path.join(root, 'heic-cache'), platform: 'linux' });
  assert.equal(seen.how, 'image', 'and it has a preview');
});

test('keeping the best moves it and trashes the rest through the log, and undo brings them back', { skip: !haveFfmpeg }, async () => {
  const dir = path.join(root, 'near2');
  fs.mkdirSync(dir, { recursive: true });
  const ff = (args) => assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]).status, 0);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=1', '-frames:v', '1', path.join(dir, 'a_20190101_000000.png')]);
  ff(['-i', path.join(dir, 'a_20190101_000000.png'), '-vf', 'gblur=sigma=4', path.join(dir, 'b_20190101_000000.png')]);
  const binDir = path.join(root, 'near2-bin');
  const trashed = [];
  const trash = (f) => { fs.mkdirSync(binDir, { recursive: true }); const to = path.join(binDir, path.basename(f)); fs.renameSync(f, to); trashed.push(f); return to; };
  let p = await engine.buildPlan([dir], { dest: path.join(root, 'near2-out'), near: 12 });
  p = plan.keepNear(p, 1);
  const r = await engine.applyPlan(p, { dataDir: data, trash });
  assert.equal(r.trashed, 1);
  assert.deepEqual(trashed.map((f) => path.basename(f)), ['b_20190101_000000.png']);
  assert.deepEqual(tree(path.join(root, 'near2-out')), ['2019/', '2019/a_20190101_000000.png']);
  assert.ok(fs.existsSync(path.join(binDir, 'b_20190101_000000.png')), 'in the trash, not deleted');
  const u = await engine.undo(r.log, { dataDir: data });
  assert.equal(u.restored, 2);
  assert.deepEqual(tree(dir), ['a_20190101_000000.png', 'b_20190101_000000.png']);
});

test('log names sort in the order the logs were made, even within one second', () => {
  const names = Array.from({ length: 200 }, () => engine.newLogName());
  assert.deepEqual([...names].sort(), names, 'the latest sort is always the last name');
});
