'use strict';

/* Sorting by hand on real files: the whole pile in pages, the person's own folders, moving, skip and review, nested passes, undo per pass, the optional date steps, the done summary. node test/hand.test.cjs */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const engine = require('../src/engine.cjs');
const fx = require('./fixtures.cjs');

const root = fx.tempDir('hand');
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;

/** A pile with 2 files the dates settle (one with an exact copy) and 6 only the file's own date knows. */
function pile() {
  const dir = path.join(root, `pile${++n}`);
  fx.put(dir, 'camera.jpg', fx.jpeg('2019:04:12 10:11:12'), '2024-01-01');
  fx.put(dir, 'IMG_20180830_101010.jpg', fx.jpeg(null, 'dup'), '2024-01-01');
  fx.put(dir, 'IMG_20180830_101010 copy.jpg', fx.jpeg(null, 'dup'), '2024-01-01');
  for (let i = 1; i <= 6; i++) fx.put(dir, `scan${i}.txt`, `text ${i}`, `2015-03-0${i}T10:00:00`);
  return dir;
}

async function started(extra = {}) {
  const dir = pile();
  const dest = path.join(root, `sorted${n}`);
  const dataDir = path.join(root, `data${n}`);
  const trash = path.join(root, `bin${n}`);
  const session = engine.createSession({ dataDir, trash: (f) => engine.systemTrash(f) });
  process.env.JUSTSORT_TRASH_DIR = trash;
  const auto = await session.start([dir], { dest, byDate: true, ...extra });
  return { dir, dest, dataDir, session, auto };
}

const names = (dir) => fs.readdirSync(dir).sort();

test('the automatic pass moves what the dates settle, leaves the rest, and says how many are left', async () => {
  const { dir, dest, auto, session } = await started();
  assert.equal(auto.moved, 2);
  assert.equal(auto.byDate, true);
  assert.equal(auto.copiesMoved, 1);
  assert.equal(auto.failed, 0);
  assert.equal(auto.waiting, 6);
  assert.deepEqual(auto.byFolder, { 2019: 1, 2018: 2 });
  assert.ok(fs.existsSync(auto.log));
  assert.deepEqual(names(dir), ['scan1.txt', 'scan2.txt', 'scan3.txt', 'scan4.txt', 'scan5.txt', 'scan6.txt']);
  assert.deepEqual(names(dest), ['2018', '2019']);
  assert.equal(session.files().total, 6);
});

test('autoPass alone: same result, and a dry run moves nothing and writes no log', async () => {
  const dir = pile();
  const dest = path.join(root, `dry${n}`);
  const dataDir = path.join(root, `drydata${n}`);
  const dry = await engine.autoPass([dir], { dest, dryRun: true, dataDir });
  assert.equal(dry.result.log, null);
  assert.equal(dry.result.moved, 2);
  assert.ok(!fs.existsSync(dest));
  assert.ok(!fs.existsSync(dataDir));
  const real = await engine.autoPass([dir], { dest, dataDir });
  assert.equal(real.result.moved, 2);
  assert.equal(real.result.left, 6);
  assert.ok(fs.existsSync(path.join(dest, '2019', 'camera.jpg')));
});

test('a session sorts one pile: a second automatic pass is refused', async () => {
  const { session, dir, dest } = await started();
  await assert.rejects(session.start([dir], { dest }), { code: 'usage' });
});

test('leftovers come in pages of 3 by default, in date order, and a page says what the window needs', async () => {
  const { session, dir } = await started();
  const first = session.files();
  assert.equal(first.limit, 3);
  assert.equal(first.total, 6);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.items.map((i) => i.name), ['scan1.txt', 'scan2.txt', 'scan3.txt']);
  const one = first.items[0];
  assert.equal(one.path, path.join(dir, 'scan1.txt'));
  assert.equal(one.kind, 'text');
  assert.equal(one.source, 'file');
  assert.match(one.date, /^2015-03-01T/);
  assert.equal(one.bytes, 6);
  assert.equal(one.copies, 0);
  const second = session.files({ offset: 3, limit: 9 });
  assert.equal(second.items.length, 3);
  assert.equal(second.hasMore, false);
  assert.equal(session.files({ limit: 9 }).items.length, 6);
  assert.equal(session.files({ limit: 1000 }).limit, 50);
  assert.equal(session.files({ offset: 99 }).items.length, 0);
});

test('folders: make, a taken name gets " 2", rename, remove only when empty, keys 1 to 9', async () => {
  const { session, dest } = await started();
  const a = session.makeFolder('Holiday');
  assert.equal(a.key, 1);
  assert.equal(a.path, path.join(dest, 'Holiday'));
  assert.ok(fs.statSync(a.path).isDirectory());
  const b = session.makeFolder('holiday');
  assert.equal(b.name, 'holiday 2');
  assert.equal(b.key, 2);
  assert.equal(session.makeFolder('Holiday').name, 'Holiday 3');
  fs.mkdirSync(path.join(dest, 'Taken'));
  assert.equal(session.makeFolder('Taken').name, 'Taken 2');
  for (const bad of ['', '  ', 'a/b', 'a\\b', '.hidden', '..', 'x:y', 'CON', 'q'.repeat(81)]) assert.throws(() => session.makeFolder(bad), { code: 'bad-name' }, bad);
  const r = session.renameFolder(a.id, 'Trip');
  assert.equal(r.name, 'Trip');
  assert.ok(fs.existsSync(path.join(dest, 'Trip')) && !fs.existsSync(path.join(dest, 'Holiday')));
  assert.equal(session.renameFolder(a.id, 'holiday 2').name, 'holiday 2 2', 'a taken name on rename gets a number too');
  assert.equal(session.renameFolder(a.id, 'Trip').name, 'Trip');
  // a Finder leaves .DS_Store behind: still empty
  fs.writeFileSync(path.join(dest, 'Trip', '.DS_Store'), 'x');
  const gone = session.removeFolder(a.id);
  assert.equal(gone.deleted, true);
  assert.ok(!fs.existsSync(path.join(dest, 'Trip')));
  assert.equal(session.folders().some((f) => f.id === a.id), false);
  assert.throws(() => session.removeFolder(a.id), { code: 'no-folder' });
  assert.throws(() => session.renameFolder(999, 'x'), { code: 'no-folder' });
  const keys = [];
  for (let i = 0; i < 10; i++) keys.push(session.makeFolder(`F${i}`).key);
  assert.equal(session.folders().filter((f) => f.key !== null).length, 9);
});

test('a folder with files in it is not removed; one the person added is only forgotten, never deleted', async () => {
  const { session, dir, dest } = await started();
  const f = session.makeFolder('Keep');
  await session.move(f.id, [path.join(dir, 'scan1.txt')]);
  assert.throws(() => session.removeFolder(f.id), { code: 'not-empty' });
  assert.ok(fs.existsSync(path.join(f.path, 'scan1.txt')));
  const outside = path.join(root, 'already-there');
  fx.put(outside, 'mine.txt', 'x');
  const added = session.addFolder(outside);
  assert.equal(added.made, false);
  assert.equal(session.addFolder(outside).id, added.id);
  assert.throws(() => session.renameFolder(added.id, 'New'), { code: 'not-made-here' });
  assert.throws(() => session.addFolder(path.join(root, 'nothing-here')), { code: 'no-folder' });
  const r = session.removeFolder(added.id);
  assert.equal(r.deleted, false);
  assert.ok(fs.existsSync(path.join(outside, 'mine.txt')));
  assert.ok(fs.existsSync(dest));
});

test('move: a selection goes into the folder, the rest are untouched, and the list shrinks', async () => {
  const { session, dir, dest } = await started();
  const f = session.makeFolder('Receipts');
  const g = session.makeFolder('Other');
  const r = await session.move(f.id, [path.join(dir, 'scan1.txt'), path.join(dir, 'scan3.txt')]);
  assert.equal(r.moved, 2);
  assert.equal(r.failed, 0);
  assert.equal(r.waiting, 4);
  assert.equal(r.folder.count, 2);
  assert.equal(r.canUndoLast, true);
  assert.deepEqual(names(f.path), ['scan1.txt', 'scan3.txt']);
  assert.deepEqual(names(g.path), []);
  assert.deepEqual(names(dir), ['scan2.txt', 'scan4.txt', 'scan5.txt', 'scan6.txt']);
  assert.deepEqual(session.files({ limit: 9 }).items.map((i) => i.name), ['scan2.txt', 'scan4.txt', 'scan5.txt', 'scan6.txt']);
  assert.ok(fs.existsSync(path.join(dest, '2019', 'camera.jpg')), 'the automatic pass is not touched');
  assert.equal(session.folders().find((x) => x.id === f.id).count, 2);
});

test('move refuses what is not a waiting leftover or not a session folder, before anything moves', async () => {
  const { session, dir, dest } = await started();
  const f = session.makeFolder('A');
  const stranger = path.join(root, 'stranger.txt');
  fs.writeFileSync(stranger, 'x');
  await assert.rejects(session.move(f.id, [path.join(dir, 'scan1.txt'), stranger]), { code: 'not-waiting' });
  assert.ok(fs.existsSync(path.join(dir, 'scan1.txt')), 'nothing moved: all or nothing is decided first');
  assert.ok(fs.existsSync(stranger));
  await assert.rejects(session.move(f.id, [path.join(dest, '2019', 'camera.jpg')]), { code: 'not-waiting' }, 'a file the date pass placed is not a leftover');
  await assert.rejects(session.move(f.id, []), { code: 'usage' });
  await assert.rejects(session.move(42, [path.join(dir, 'scan1.txt')]), { code: 'no-folder' });
  fs.rmSync(f.path, { recursive: true });
  await assert.rejects(session.move(f.id, [path.join(dir, 'scan1.txt')]), { code: 'no-folder' });
  assert.ok(!fs.existsSync(f.path), 'a folder gone from the disk is not made again');
  const b = session.makeFolder('B');
  await session.move(b.id, [path.join(dir, 'scan1.txt')]);
  await assert.rejects(session.move(b.id, [path.join(dir, 'scan1.txt')]), { code: 'not-waiting' }, 'moved once, not again');
});

test('a taken name gets " 2", never written over, in the folder and between files of one move', async () => {
  const dir = pile();
  fx.put(dir, 'sub/scan2.txt', 'another scan2', '2015-04-01T10:00:00');
  const session = engine.createSession({ dataDir: path.join(root, `nd${n}`) });
  await session.start([dir], { dest: path.join(root, `ns${n}`), byDate: true });
  const f = session.makeFolder('Same');
  fx.put(f.path, 'scan1.txt', 'already here');
  const r = await session.move(f.id, [path.join(dir, 'scan1.txt'), path.join(dir, 'scan2.txt'), path.join(dir, 'sub', 'scan2.txt')]);
  assert.equal(r.moved, 3);
  assert.deepEqual(names(f.path), ['scan1 2.txt', 'scan1.txt', 'scan2 2.txt', 'scan2.txt']);
  assert.equal(fs.readFileSync(path.join(f.path, 'scan1.txt'), 'utf8'), 'already here');
});

test('an exact copy of a leftover goes with it, and one undo puts both back', async () => {
  const dir = path.join(root, `copies${++n}`);
  fx.put(dir, 'a.txt', 'same words', '2015-03-03T10:00:00');
  fx.put(dir, 'a copy.txt', 'same words', '2015-03-03T10:00:00');
  fx.put(dir, 'b.txt', 'other', '2015-03-04T10:00:00');
  const session = engine.createSession({ dataDir: path.join(root, `cd${n}`) });
  await session.start([dir], { dest: path.join(root, `cs${n}`), byDate: true });
  assert.equal(session.files().total, 2, 'the copy is folded into its first');
  assert.equal(session.files().items[0].copies, 1);
  const f = session.makeFolder('Notes');
  const r = await session.move(f.id, [path.join(dir, 'a.txt')]);
  assert.equal(r.moved, 1);
  assert.equal(r.copiesMoved, 1);
  assert.deepEqual(names(f.path), ['a copy.txt', 'a.txt']);
  assert.equal(r.folder.count, 2);
  const u = await session.undoLast();
  assert.equal(u.restored, 2);
  assert.deepEqual(names(dir), ['a copy.txt', 'a.txt', 'b.txt']);
});

test('undo last takes back exactly the last move, and the files are waiting again', async () => {
  const { session, dir, dest } = await started();
  const f = session.makeFolder('One');
  const g = session.makeFolder('Two');
  await session.move(f.id, [path.join(dir, 'scan1.txt')]);
  await session.move(g.id, [path.join(dir, 'scan2.txt'), path.join(dir, 'scan3.txt')]);
  const u = await session.undoLast();
  assert.equal(u.restored, 2);
  assert.equal(u.conflicts, 0);
  assert.equal(u.folder, 'Two');
  assert.deepEqual(u.files.map((p) => path.basename(p)), ['scan2.txt', 'scan3.txt']);
  assert.deepEqual(names(g.path), []);
  assert.deepEqual(names(f.path), ['scan1.txt'], 'the earlier move stays');
  assert.equal(u.waiting, 5);
  assert.equal(u.canUndoLast, true);
  assert.ok(fs.existsSync(path.join(dest, '2019', 'camera.jpg')));
  assert.equal(session.files({ limit: 9 }).items[0].name, 'scan2.txt');
  await session.undoLast();
  assert.deepEqual(names(f.path), []);
  await assert.rejects(session.undoLast(), { code: 'nothing-to-undo' });
  // and the file can be moved again afterwards
  const again = await session.move(f.id, [path.join(dir, 'scan1.txt')]);
  assert.equal(again.moved, 1);
});

test('undo after a folder was renamed still finds the files', async () => {
  const { session, dir } = await started();
  const f = session.makeFolder('Before');
  await session.move(f.id, [path.join(dir, 'scan1.txt')]);
  session.renameFolder(f.id, 'After');
  const u = await session.undoLast();
  assert.equal(u.restored, 1);
  assert.equal(u.conflicts, 0);
  assert.ok(fs.existsSync(path.join(dir, 'scan1.txt')));
});

test('undo last leaves alone a file that was changed since, and names it', async () => {
  const { session, dir } = await started();
  const f = session.makeFolder('Edited');
  await session.move(f.id, [path.join(dir, 'scan1.txt'), path.join(dir, 'scan2.txt')]);
  fs.writeFileSync(path.join(f.path, 'scan1.txt'), 'a different, longer text');
  const u = await session.undoLast();
  assert.equal(u.restored, 1);
  assert.equal(u.conflicts, 1);
  assert.equal(u.errors[0].code, 'conflict');
  assert.ok(fs.existsSync(path.join(f.path, 'scan1.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'scan2.txt')));
});

test('a partly undone move stays on the list so it can be tried again, and says so', async () => {
  const { session, dir } = await started();
  const f = session.makeFolder('Retry');
  await session.move(f.id, [path.join(dir, 'scan1.txt'), path.join(dir, 'scan2.txt')]);
  const edited = path.join(f.path, 'scan1.txt');
  const was = fs.statSync(edited);
  const text = fs.readFileSync(edited);
  fs.writeFileSync(edited, 'a different, longer text');
  const u = await session.undoLast();
  assert.equal(u.restored, 1);
  assert.equal(u.conflicts, 1);
  assert.equal(u.kept, 1, 'the batch that did not all go back is kept');
  assert.equal(u.canUndoLast, true);
  // the person puts the file right; undo again takes the rest back
  fs.writeFileSync(edited, text);
  fs.utimesSync(edited, was.atime, was.mtime);
  const again = await session.undoLast();
  assert.equal(again.restored, 1);
  assert.equal(again.conflicts, 0);
  assert.equal(again.kept, 0);
  assert.equal(again.canUndoLast, false);
  assert.ok(fs.existsSync(path.join(dir, 'scan1.txt')));
});

test('undo all puts back every hand move and the automatic pass, and the pile is as it was', async () => {
  const { session, dir, dest } = await started();
  const before = names(dir);
  const f = session.makeFolder('All');
  await session.move(f.id, [path.join(dir, 'scan1.txt')]);
  await session.move(f.id, [path.join(dir, 'scan2.txt')]);
  assert.equal(session.summary().canUndoAll, true);
  const u = await session.undoAll();
  assert.equal(u.restored, 5);
  assert.equal(u.conflicts, 0);
  assert.equal(u.moves, 2);
  assert.deepEqual(names(dir), [...before, 'IMG_20180830_101010 copy.jpg', 'IMG_20180830_101010.jpg', 'camera.jpg'].sort());
  assert.deepEqual(names(dest), ['All'], 'the folders the date pass made are gone; the person\'s own stays');
  assert.equal(u.canUndoAll, false);
  assert.equal(u.canUndoLast, false);
  await assert.rejects(session.undoAll(), { code: 'nothing-to-undo' });
  const s = session.summary();
  assert.equal(s.byDate.moved, 0);
  assert.equal(s.hand.moved, 0);
  // the command line's undo has nothing left either
  await assert.rejects(engine.undo(null, { dataDir: path.join(root, `data${n}`) }), { code: 'nothing-to-undo' });
});

test('undo all with no hand moves undoes the automatic pass alone; with nothing moved at all it has nothing to do', async () => {
  const { session, dir } = await started();
  const u = await session.undoAll();
  assert.equal(u.restored, 3);
  assert.ok(fs.existsSync(path.join(dir, 'camera.jpg')));

  const only = path.join(root, `only${++n}`);
  fx.put(only, 'x.txt', 'x', '2015-03-03T10:00:00');
  const s2 = engine.createSession({ dataDir: path.join(root, `od${n}`) });
  await s2.start([only], { dest: path.join(root, `os${n}`), byDate: true });
  await assert.rejects(s2.undoAll(), { code: 'nothing-to-undo' });
});

test('set aside: a skipped file leaves the waiting list, can be paged, brought back, or moved', async () => {
  const { session, dir } = await started();
  const one = path.join(dir, 'scan1.txt');
  const r = session.skip([one]);
  assert.equal(r.waiting, 5);
  assert.equal(r.skipped, 1);
  assert.equal(session.files({ state: 'skipped' }).items[0].name, 'scan1.txt');
  assert.ok(fs.existsSync(one), 'skipping moves nothing');
  assert.equal(session.files().items[0].name, 'scan2.txt');
  assert.throws(() => session.skip([one]), { code: 'not-waiting' });
  session.unskip([one]);
  assert.equal(session.files().items[0].name, 'scan1.txt');
  session.skip([one]);
  const f = session.makeFolder('Late');
  assert.equal((await session.move(f.id, [one])).moved, 1);
});

test('summary: the done screen\'s numbers, by folder, with what can still be undone', async () => {
  const { session, dir } = await started();
  const a = session.makeFolder('Alpha');
  session.makeFolder('Empty');
  await session.move(a.id, [path.join(dir, 'scan1.txt'), path.join(dir, 'scan2.txt')]);
  session.skip([path.join(dir, 'scan3.txt')]);
  const s = session.summary();
  assert.equal(s.text, '9 files: 3 sorted by date, 2 sorted by you, 1 skipped, 3 left where they were');
  assert.equal(s.files, 9);
  assert.equal(s.byDate.moved, 2);
  assert.equal(s.byDate.copies, 1);
  assert.deepEqual(s.byDate.byFolder, { 2019: 1, 2018: 2 });
  assert.equal(s.hand.moved, 2);
  assert.equal(s.hand.moves, 1);
  assert.deepEqual(s.hand.folders.map((f) => [f.name, f.count]), [['Alpha', 2]]);
  assert.equal(s.folders.length, 2);
  assert.equal(s.waiting, 3);
  assert.equal(s.skipped, 1);
  assert.equal(s.failed, 0);
  assert.equal(s.canUndoLast, true);
  assert.equal(s.canUndoAll, true);
  assert.equal(s.logs.hand.length, 1);
});

test('a file that vanished before its move is a named failure; the rest still move, and it is not logged as moved', async () => {
  const { session, dir } = await started();
  const f = session.makeFolder('Some');
  fs.rmSync(path.join(dir, 'scan2.txt'));
  const r = await session.move(f.id, [path.join(dir, 'scan1.txt'), path.join(dir, 'scan2.txt')]);
  assert.equal(r.moved, 1);
  assert.equal(r.failed, 1);
  assert.equal(r.errors[0].code, 'missing');
  assert.equal(session.summary().hand.moved, 1);
});

test('nothing outside the pile and the person\'s folders is touched', async () => {
  const bystander = path.join(root, `bystander${n + 1}`);
  fx.put(bystander, 'keep.txt', 'not mine', '2015-03-03T10:00:00');
  const { session, dir } = await started();
  const f = session.makeFolder('Mine');
  await session.move(f.id, [path.join(dir, 'scan1.txt')]);
  await session.undoAll();
  assert.deepEqual(names(bystander), ['keep.txt']);
  assert.equal(fs.readFileSync(path.join(bystander, 'keep.txt'), 'utf8'), 'not mine');
});

test('before the automatic pass there is nothing to page or move', () => {
  const s = engine.createSession({ dataDir: path.join(root, 'fresh') });
  assert.throws(() => s.files(), { code: 'usage' });
  assert.throws(() => s.pass(), { code: 'usage' });
  assert.throws(() => s.makeFolder('x'), { code: 'usage' });
  assert.throws(() => s.summary(), { code: 'usage' });
});

/* ------------------------------------------- the whole pile, by hand */

/** A pile of eight files where dates settle some of them, started with by date off (the default). */
async function plain(extra = {}) {
  const dir = pile();
  const dest = path.join(root, `plain${n}`);
  const dataDir = path.join(root, `plaind${n}`);
  process.env.JUSTSORT_TRASH_DIR = path.join(root, `plainbin${n}`);
  const session = engine.createSession({ dataDir, trash: (f) => engine.systemTrash(f) });
  const started = await session.start([dir], { dest, ...extra });
  return { dir, dest, dataDir, session, started };
}

test('by date is off by default: every file of the pile waits, dated or not, and nothing moves', async () => {
  const { dir, dest, session, started } = await plain();
  assert.equal(started.byDate, false);
  assert.equal(started.moved, 0);
  assert.equal(started.log, null);
  assert.equal(started.summary, null);
  assert.equal(started.files, 9);
  assert.equal(started.waiting, 8, 'the exact copy folds into its first');
  assert.equal(names(dir).length, 9, 'not a file moved');
  assert.ok(!fs.existsSync(dest), 'no year folder made');
  assert.deepEqual(session.settings, { byDate: false, by: 'year', fileDate: 'ask', duplicates: 'follow', dateInside: 'off' });
  const all = session.files({ limit: 50 });
  assert.equal(all.total, 8);
  assert.ok(all.items.some((i) => i.name === 'camera.jpg'), 'a photo the camera dated is in the pile too');
  assert.equal(all.items.find((i) => i.name === 'IMG_20180830_101010.jpg').copies, 1);
  const f = session.makeFolder('Dog');
  const r = await session.move(f.id, [path.join(dir, 'camera.jpg')]);
  assert.equal(r.moved, 1);
  assert.ok(fs.existsSync(path.join(dest, 'Dog', 'camera.jpg')), 'goes into the person\'s folder, not a year');
  assert.ok(!fs.existsSync(path.join(dest, '2019')));
});

test('by date on: the automatic pass runs first over the whole pile, and the pile left to sort is what it could not settle', async () => {
  const { dir, dest, session, started } = await plain({ byDate: true });
  assert.equal(started.byDate, true);
  assert.equal(started.moved, 2);
  assert.equal(started.waiting, 6);
  assert.deepEqual(names(dest), ['2018', '2019']);
  assert.equal(session.pass().total, 6);
  assert.equal(session.summary().byDate.moved, 2);
  const u = await session.undoAll();
  assert.equal(u.restored, 3);
  assert.equal(names(dir).length, 9);
});

test('the person is in a pass with a path: the pile first', async () => {
  const { session } = await plain();
  const p = session.pass();
  assert.equal(p.kind, 'pile');
  assert.equal(p.label, 'Pile');
  assert.deepEqual(p.path.map((x) => x.label), ['Pile']);
  assert.equal(p.total, 8);
  assert.equal(p.waiting, 8);
  assert.equal(p.done, false);
  assert.equal(p.canUndoLast, false);
  assert.equal(session.leave().label, 'Pile', 'leaving the first pass stays in it');
});

test('skip is always there: skipped files wait, nothing moves, and the pass says how many at its end', async () => {
  const { session, dir } = await plain();
  const folder = session.makeFolder('A');
  const all = session.files({ limit: 50 }).items.map((i) => i.path);
  session.skip(all.slice(0, 3));
  await session.move(folder.id, all.slice(3));
  const p = session.pass();
  assert.equal(p.waiting, 0);
  assert.equal(p.skipped, 3);
  assert.equal(p.done, true);
  assert.equal(p.canReview, true);
  for (const f of all.slice(0, 3)) assert.ok(fs.existsSync(f), 'a skipped file stays where it was');
  assert.equal(names(dir).length, 3);
});

test('review the skipped: a new pass over just those, into the same folders, and what is moved is moved in the pile too', async () => {
  const { session, dir, dest } = await plain();
  const a = session.makeFolder('A');
  const all = session.files({ limit: 50 }).items.map((i) => i.path);
  session.skip(all.slice(0, 3));
  await session.move(a.id, all.slice(3));
  const review = session.reviewSkipped();
  assert.equal(review.kind, 'review');
  assert.deepEqual(review.path.map((x) => x.label), ['Pile', 'Skipped']);
  assert.equal(review.total, 3);
  assert.equal(review.waiting, 3);
  assert.deepEqual(session.files({ limit: 50 }).items.map((i) => i.path).sort(), all.slice(0, 3).sort());
  assert.deepEqual(session.folders().map((f) => f.name), ['A'], 'the same folders');
  const b = session.makeFolder('B');
  const first = all[0];
  const r = await session.move(b.id, [first]);
  assert.equal(r.moved, 1);
  assert.ok(fs.existsSync(path.join(dest, 'B', path.basename(first))));
  session.skip([all[1]]);
  const mid = session.pass();
  assert.equal(mid.waiting, 1);
  assert.equal(mid.skipped, 1);
  // Undo in the review puts the file back into the review's waiting list.
  const u = await session.undoLast();
  assert.equal(u.restored, 1);
  assert.equal(session.pass().waiting, 2);
  // Back in the pile, the skipped number follows what happened in the review.
  await session.move(b.id, [first]);
  const pile1 = session.leave();
  assert.equal(pile1.skipped, 2);
  assert.equal(pile1.moved, all.length - 2);
  // A second look at the skipped is the same review pass, refreshed.
  assert.equal(session.reviewSkipped().total, 2);
  session.leave();
  assert.equal(names(dir).length, 2);
});

test('put the skipped in a To review folder: the same safe move, with a log, and it can be undone', async () => {
  const { session, dir, dest } = await plain();
  const all = session.files({ limit: 50 }).items.map((i) => i.path);
  await assert.rejects(session.parkSkipped(), { code: 'nothing-skipped' });
  assert.throws(() => session.reviewSkipped(), { code: 'nothing-skipped' });
  session.skip(all.slice(0, 2));
  const r = await session.parkSkipped();
  assert.equal(r.parked, 2);
  assert.equal(r.folder.name, 'To review');
  assert.equal(r.folder.made, true);
  assert.ok(fs.existsSync(r.log));
  assert.deepEqual(names(path.join(dest, 'To review')), all.slice(0, 2).map((p) => path.basename(p)).sort());
  assert.equal(session.pass().skipped, 0);
  assert.equal(session.pass().canUndoLast, true);
  const u = await session.undoLast();
  assert.equal(u.restored, 2);
  assert.ok(fs.existsSync(all[0]));
  assert.equal(session.pass().waiting, 8);
  assert.ok(dir);
});

test('To review: a folder of that name already there is used and left in place, and parking again adds to it', async () => {
  const dir = pile();
  const dest = path.join(root, `tr${n}`);
  fx.put(dest, 'To review/old.txt', 'old');
  const session = engine.createSession({ dataDir: path.join(root, `trd${n}`) });
  await session.start([dir], { dest });
  const all = session.files({ limit: 50 }).items.map((i) => i.path);
  session.skip([all[0]]);
  const r = await session.parkSkipped();
  assert.equal(r.folder.made, false, 'it was there before, so the session never removes it');
  assert.deepEqual(names(path.join(dest, 'To review')).includes('old.txt'), true);
  session.skip([all[1]]);
  const again = await session.parkSkipped();
  assert.equal(again.folder.id, r.folder.id);
  assert.equal(session.folders().filter((f) => f.name === 'To review').length, 1);
  assert.equal(session.removeFolder(r.folder.id).deleted, false);
  assert.ok(fs.existsSync(path.join(dest, 'To review', 'old.txt')));
});

test('sort again: a folder becomes a pass of its own, with folders of its own, and the path is the breadcrumb', async () => {
  const { session, dir, dest } = await plain();
  const keep = session.makeFolder('Keep');
  const files = session.files({ limit: 50 }).items.map((i) => i.path);
  await session.move(keep.id, files.slice(0, 4));
  const inner = await session.sortAgain(keep.id);
  assert.equal(inner.kind, 'folder');
  assert.equal(inner.label, 'Keep');
  assert.deepEqual(inner.path.map((x) => x.label), ['Pile', 'Keep']);
  assert.equal(inner.total, 4);
  assert.equal(inner.waiting, 4);
  assert.deepEqual(session.folders(), [], 'a pass inside has folders of its own, none yet');
  const school = session.makeFolder('School');
  assert.equal(school.path, path.join(dest, 'Keep', 'School'), 'made inside Keep');
  const work = session.makeFolder('Work');
  const inKeep = session.files({ limit: 50 }).items.map((i) => i.path);
  assert.deepEqual(inKeep.map((p) => path.dirname(p)), Array(4).fill(path.join(dest, 'Keep')));
  await session.move(school.id, [inKeep[0]]);
  await session.move(work.id, [inKeep[1], inKeep[2]]);
  assert.equal(session.pass().waiting, 1);
  // Work can be sorted again too: Pile > Keep > Work
  const projects = await session.sortAgain(work.id);
  assert.deepEqual(projects.path.map((x) => x.label), ['Pile', 'Keep', 'Work']);
  assert.equal(projects.total, 2);
  const p1 = session.makeFolder('Project one');
  assert.equal(p1.path, path.join(dest, 'Keep', 'Work', 'Project one'));
  await session.move(p1.id, [path.join(dest, 'Keep', 'Work', path.basename(inKeep[1]))]);
  assert.equal(names(path.join(dest, 'Keep', 'Work', 'Project one')).length, 1);
  // Walk back out
  assert.equal(session.leave().label, 'Keep');
  assert.equal(session.leave().label, 'Pile');
  assert.deepEqual(session.folders().map((f) => f.name), ['Keep'], 'back in the pile, its folders are Keep');
  assert.equal(session.folders()[0].sorted, true);
  assert.ok(dir);
});

test('the breadcrumb can be walked by id, and a pass that was left can be resumed with what is in the folder now', async () => {
  const { session, dest } = await plain();
  const keep = session.makeFolder('Keep');
  const files = session.files({ limit: 50 }).items.map((i) => i.path);
  await session.move(keep.id, files.slice(0, 2));
  const inner = await session.sortAgain(keep.id);
  const school = session.makeFolder('School');
  await session.move(school.id, [session.files().items[0].path]);
  const pileId = inner.path[0].id;
  assert.equal(session.goTo(pileId).label, 'Pile');
  assert.throws(() => session.goTo(999), { code: 'no-pass' });
  await session.move(keep.id, [files[2]]);
  const again = await session.sortAgain(keep.id);
  assert.equal(again.id, inner.id, 'the same pass');
  assert.equal(again.total, 2, 'one left from before and the new one');
  assert.deepEqual(session.folders().map((f) => f.name), ['School'], 'its folders are still there');
  assert.ok(fs.existsSync(path.join(dest, 'Keep', 'School')));
});

test('sort again refuses a folder with nothing in it, and a folder renamed after it was sorted again', async () => {
  const { session } = await plain();
  const empty = session.makeFolder('Empty');
  await assert.rejects(session.sortAgain(empty.id), { code: 'nothing-to-sort' });
  assert.deepEqual(session.pass().path.map((x) => x.label), ['Pile'], 'still in the pile');
  const keep = session.makeFolder('Keep');
  await session.move(keep.id, [session.files().items[0].path]);
  await session.sortAgain(keep.id);
  session.leave();
  assert.throws(() => session.renameFolder(keep.id, 'Other'), { code: 'in-use' });
  await assert.rejects(session.sortAgain(9999), { code: 'no-folder' });
});

test('undo works per pass: the last move of the pass you are in, and the whole pass, without touching the others', async () => {
  const { session, dir, dest } = await plain();
  const keep = session.makeFolder('Keep');
  const other = session.makeFolder('Other');
  const files = session.files({ limit: 50 }).items.map((i) => i.path);
  await session.move(keep.id, files.slice(0, 3));
  await session.move(other.id, [files[3]]);
  await session.sortAgain(keep.id);
  const work = session.makeFolder('Work');
  const school = session.makeFolder('School');
  const inKeep = session.files({ limit: 50 }).items.map((i) => i.path);
  await session.move(work.id, [inKeep[0]]);
  await session.move(school.id, [inKeep[1]]);
  assert.equal(session.pass().canUndoLast, true);
  // undo the last move inside Keep: only the school move
  const u1 = await session.undoLast();
  assert.equal(u1.restored, 1);
  assert.equal(u1.folder, 'School');
  assert.deepEqual(names(school.path), []);
  assert.deepEqual(names(work.path), [path.basename(inKeep[0])]);
  // undo the whole pass inside Keep: the Work move; the pile's moves stay
  const u2 = await session.undoPass();
  assert.equal(u2.restored, 1);
  assert.equal(u2.moves, 1);
  assert.equal(u2.canUndoLast, false);
  assert.equal(session.pass().waiting, 3);
  assert.equal(names(keep.path).filter((x) => !['Work', 'School'].includes(x)).length, 3, 'Keep still holds the three the pile put there');
  assert.equal(names(other.path).length, 1);
  await assert.rejects(session.undoPass(), { code: 'nothing-to-undo' });
  // Redo something inside, go back to the pile and undo the pile's pass: the pass inside goes first
  await session.move(work.id, [inKeep[2]]);
  session.leave();
  const u3 = await session.undoPass();
  assert.equal(u3.moves, 3, 'the move inside Keep, then the pile\'s two');
  assert.equal(u3.conflicts, 0);
  assert.equal(names(dir).length, 9);
  assert.equal(session.pass().waiting, 8);
  assert.ok(dest);
});

test('undo all takes back every pass, newest first, and the by-date pass last', async () => {
  const { session, dir } = await plain({ byDate: true });
  const keep = session.makeFolder('Keep');
  const files = session.files({ limit: 50 }).items.map((i) => i.path);
  await session.move(keep.id, files.slice(0, 2));
  await session.sortAgain(keep.id);
  const work = session.makeFolder('Work');
  await session.move(work.id, [session.files().items[0].path]);
  const u = await session.undoAll();
  assert.equal(u.conflicts, 0);
  assert.equal(u.moves, 2);
  assert.equal(u.restored, 1 + 2 + 3);
  assert.equal(names(dir).length, 9);
  assert.equal(session.pass().canUndoAll, false);
});

test('a pass inside a folder moves only the files directly in it, and nothing outside it', async () => {
  const { session, dest } = await plain();
  const keep = session.makeFolder('Keep');
  const files = session.files({ limit: 50 }).items.map((i) => i.path);
  await session.move(keep.id, files.slice(0, 2));
  fx.put(keep.path, 'deeper/inside.txt', 'x');
  fx.put(keep.path, '.hidden', 'x');
  const bystander = path.join(root, `by${n}`);
  fx.put(bystander, 'b.txt', 'b');
  const inner = await session.sortAgain(keep.id);
  assert.equal(inner.total, 2, 'a folder inside it and a hidden file are not part of the pass');
  const f = session.makeFolder('Sub');
  await session.move(f.id, session.files().items.map((i) => i.path));
  assert.ok(fs.existsSync(path.join(keep.path, 'deeper', 'inside.txt')));
  assert.ok(fs.existsSync(path.join(keep.path, '.hidden')));
  assert.deepEqual(names(bystander), ['b.txt']);
  assert.ok(dest);
});

/* ---------------------------------------------- dates inside folders */

/** Folders with files from two months and a year, and one with only its own file date. */
async function dated(extra = {}) {
  const dir = path.join(root, `dated${++n}`);
  fx.put(dir, 'IMG_20190614_120000.jpg', fx.jpeg(null, 'a'), '2024-01-01');
  fx.put(dir, 'IMG_20190620_120000.jpg', fx.jpeg(null, 'b'), '2024-01-01');
  fx.put(dir, 'IMG_20190702_120000.jpg', fx.jpeg(null, 'c'), '2024-01-01');
  fx.put(dir, 'IMG_20200101_120000.jpg', fx.jpeg(null, 'd'), '2024-01-01');
  fx.put(dir, 'old.txt', 'only the file knows', '2015-03-03T10:00:00');
  const dest = path.join(root, `datedout${n}`);
  process.env.JUSTSORT_TRASH_DIR = path.join(root, `datedbin${n}`);
  const session = engine.createSession({ dataDir: path.join(root, `dateddata${n}`) });
  const started = await session.start([dir], { dest, ...extra });
  const wedding = session.makeFolder('Wedding');
  await session.move(wedding.id, session.files({ limit: 50 }).items.map((i) => i.path));
  return { dir, dest, session, wedding, started };
}

test('dates inside folders are off by default: nothing is sorted by date unless asked', async () => {
  const { session, wedding } = await dated();
  assert.equal(session.settings.dateInside, 'off');
  assert.equal(names(wedding.path).length, 5);
  assert.ok(!names(wedding.path).some((x) => /^20\d\d/.test(x) && fs.statSync(path.join(wedding.path, x)).isDirectory()));
});

test('dates inside folders, by month: wedding/2019-06, the file with only its own date goes by that date', async () => {
  const { session, wedding } = await dated({ dateInside: 'month' });
  assert.equal(session.settings.dateInside, 'month');
  const r = await session.datesInside();
  assert.equal(r.by, 'month');
  assert.equal(r.moved, 5);
  assert.equal(r.failed, 0);
  assert.equal(r.folders, 1);
  assert.deepEqual(names(wedding.path), ['2015-03', '2019-06', '2019-07', '2020-01']);
  assert.deepEqual(names(path.join(wedding.path, '2019-06')), ['IMG_20190614_120000.jpg', 'IMG_20190620_120000.jpg']);
  // asking again does nothing more: the files are no longer directly in the folder
  const again = await session.datesInside();
  assert.equal(again.moved, 0);
  assert.equal(again.log, null);
  assert.equal(session.summary().hand.insideDates, 5);
  assert.equal(session.summary().hand.moved, 5);
});

test('dates inside folders, by year, and with --file-date ask a file that only has its own date stays', async () => {
  const { session, wedding } = await dated();
  const r = await session.datesInside({ by: 'year', fileDate: 'ask' });
  assert.equal(r.moved, 4);
  assert.equal(r.left, 1);
  assert.deepEqual(names(wedding.path), ['2019', '2020', 'old.txt']);
  assert.equal(names(path.join(wedding.path, '2019')).length, 3);
});

test('undo of a dates-inside batch after the folder was renamed puts files in the renamed folder, and the older move still finds them', async () => {
  const { session, wedding, dir, dest } = await dated();
  await session.datesInside();
  session.renameFolder(wedding.id, 'Marriage');
  const u = await session.undoLast();
  assert.equal(u.kind, 'date');
  assert.equal(u.restored, 5);
  assert.ok(!fs.existsSync(path.join(dest, 'Wedding')), 'the old name is not made again');
  assert.equal(names(path.join(dest, 'Marriage')).length, 5);
  const u2 = await session.undoLast();
  assert.equal(u2.restored, 5);
  assert.equal(u2.missing, 0);
  assert.equal(names(dir).length, 5);
});

test('dates inside folders is one log: undo the last move takes it back, folders it made go', async () => {
  const { session, wedding } = await dated();
  await session.datesInside();
  const before = session.summary().logs.hand.length;
  assert.equal(before, 2);
  const u = await session.undoLast();
  assert.equal(u.kind, 'date');
  assert.equal(u.restored, 5);
  assert.equal(u.foldersRemoved, 4);
  assert.equal(names(wedding.path).length, 5);
  assert.equal(session.pass().waiting, 0, 'what is in the folders stays moved');
  assert.equal(session.summary().hand.moved, 5);
  assert.equal(session.pass().canUndoLast, true);
});

test('dates inside folders only touches files this session put there, and only the folders asked for', async () => {
  const dir = path.join(root, `mine${++n}`);
  fx.put(dir, 'IMG_20190614_120000.jpg', fx.jpeg(null, 'a'), '2024-01-01');
  fx.put(dir, 'IMG_20190714_120000.jpg', fx.jpeg(null, 'b'), '2024-01-01');
  const existing = path.join(root, `existing${n}`);
  fx.put(existing, 'IMG_20150101_120000.jpg', fx.jpeg(null, 'z'), '2024-01-01');
  const session = engine.createSession({ dataDir: path.join(root, `md${n}`) });
  await session.start([dir], { dest: path.join(root, `mo${n}`) });
  const mine = session.addFolder(existing);
  const other = session.makeFolder('Other');
  const [a, b] = session.files({ limit: 9 }).items.map((i) => i.path);
  await session.move(mine.id, [a]);
  await session.move(other.id, [b]);
  const r = await session.datesInside({ folders: [mine.id] });
  assert.equal(r.moved, 1);
  assert.deepEqual(names(existing), ['2019-06', 'IMG_20150101_120000.jpg'], 'the file that was already there is not touched');
  assert.deepEqual(names(other.path), ['IMG_20190714_120000.jpg'], 'a folder not asked for is not touched');
  assert.throws(() => session.setDateInside('weekly'), { code: 'usage' });
  assert.equal(session.setDateInside('year'), 'year');
});

test('engine.datesInside on folders, with a dry run that moves nothing and writes no log', async () => {
  const dir = path.join(root, `di${++n}`);
  fx.put(dir, 'a/IMG_20190614_120000.jpg', fx.jpeg(null, 'a'), '2024-01-01');
  fx.put(dir, 'a/sub/IMG_20190614_130000.jpg', fx.jpeg(null, 'b'), '2024-01-01');
  fx.put(dir, 'a/.hidden', 'x');
  const dataDir = path.join(root, `did${n}`);
  const dry = await engine.datesInside([{ dir: path.join(dir, 'a') }], { dryRun: true, dataDir });
  assert.equal(dry.result.log, null);
  assert.equal(dry.result.moved, 1);
  assert.equal(dry.files, 1, 'folders inside are not looked into');
  assert.ok(!fs.existsSync(path.join(dir, 'a', '2019-06')));
  assert.ok(!fs.existsSync(dataDir));
  const real = await engine.datesInside([{ dir: path.join(dir, 'a') }], { dataDir });
  assert.equal(real.result.moved, 1);
  assert.ok(fs.existsSync(path.join(dir, 'a', '2019-06', 'IMG_20190614_120000.jpg')));
  assert.ok(fs.existsSync(path.join(dir, 'a', 'sub', 'IMG_20190614_130000.jpg')));
  assert.ok(fs.existsSync(path.join(dir, 'a', '.hidden')));
  const empty = await engine.datesInside([{ dir: path.join(dir, 'a', 'sub', 'nothing') }], { dataDir });
  assert.equal(empty.files, 0);
});

/** A pile with 4 files skipped, 3 of those skipped again in their review, and the person inside the review of the review. */
async function twoReviews() {
  const { session } = await plain();
  const a = session.makeFolder('A');
  const all = session.files({ limit: 50 }).items.map((i) => i.path);
  session.skip(all.slice(0, 4));
  const pileId = session.pass().id;
  const r1 = session.reviewSkipped();
  session.skip(all.slice(0, 3));
  const r2 = session.reviewSkipped();
  assert.deepEqual(r2.path.map((x) => x.kind), ['pile', 'review', 'review']);
  assert.equal(r2.total, 3);
  return { session, a, all, pileId, r1, r2 };
}

test('a review of a review tells every pass above it: a file moved in the inner review is moved in the review and the pile too', async () => {
  const { session, a, all, pileId } = await twoReviews();
  await session.move(a.id, [all[0]]);
  assert.equal(session.pass().moved, 1);
  assert.equal(session.leave().moved, 1, 'the review it was taken from sees the move');
  const top = session.leave();
  assert.equal(top.id, pileId);
  assert.equal(top.moved, 1, 'the pile sees it too');
  assert.equal(top.skipped, 3, 'the pile had 4 skipped, 1 of them is now moved');
});

test('a review of a review tells every pass above it: an undo in the inner review makes the file skipped again in the review and the pile', async () => {
  const { session, a, all } = await twoReviews();
  await session.move(a.id, [all[0]]);
  const u = await session.undoLast();
  assert.equal(u.restored, 1);
  assert.equal(session.pass().waiting, 3);
  const mid = session.leave();
  assert.equal(mid.moved, 0);
  assert.equal(mid.skipped, 3, 'skipped in the review, not lost and not moved');
  const top = session.leave();
  assert.equal(top.moved, 0);
  assert.equal(top.skipped, 4, 'skipped in the pile too');
});

test('a stopped move is recorded: what moved before the stop can be taken back, and the stop is still reported', async () => {
  const { session, dir } = await plain();
  const a = session.makeFolder('A');
  const all = session.files({ limit: 50 }).items.map((i) => i.path);
  const before = names(dir);
  const ctl = engine.control();
  const realLink = fs.linkSync;
  let seen = 0;
  fs.linkSync = (x, y) => { if (++seen === 3) ctl.cancel(); return realLink(x, y); };
  let err;
  try { await session.move(a.id, all, { ctl }); } catch (e) { err = e; } finally { fs.linkSync = realLink; }
  assert.equal(err && err.cancelled, true, 'the stop is passed on');
  const after = session.pass();
  const got = names(a.path).length;
  assert.ok(got > 0 && got < all.length, 'it stopped part way');
  assert.ok(after.moved > 0 && after.moved <= got, 'what moved before the stop is moved in the session');
  assert.equal(after.waiting, all.length - after.moved);
  assert.equal(after.canUndoLast, true, 'the stopped move is a batch that can be undone');
  const u = await session.undoLast();
  assert.equal(u.restored, got);
  assert.deepEqual(names(dir), before, 'the pile is exactly as it was');
  assert.equal(session.pass().waiting, all.length);
  assert.equal(session.pass().canUndoLast, false);
});

test('a move stopped before anything moved records nothing and leaves nothing to undo', async () => {
  const { session } = await plain();
  const a = session.makeFolder('A');
  const all = session.files({ limit: 50 }).items.map((i) => i.path);
  const ctl = engine.control();
  ctl.cancel();
  let err;
  try { await session.move(a.id, all, { ctl }); } catch (e) { err = e; }
  assert.ok(err, 'it was stopped');
  assert.equal(session.pass().canUndoLast, false);
  assert.equal(session.pass().waiting, all.length);
});

test('nine at a time shows nine while nine or more wait, then a shorter last page; identical copies follow their first, so they are not tiles of their own', async () => {
  const dir = path.join(root, `nine${Date.now()}`);
  const dest = path.join(root, `nine-dest${Date.now()}`);
  for (let i = 1; i <= 12; i++) fx.put(dir, `p${String(i).padStart(2, '0')}.txt`, `body ${i}`, `2015-03-${String(i).padStart(2, '0')}T10:00:00`);
  const s = engine.createSession({ dataDir: path.join(root, `nine-data${Date.now()}`), trash: (f) => engine.systemTrash(f) });
  await s.start([dir], { dest });
  assert.equal(s.files({ limit: 9 }).items.length, 9);
  const dog = s.makeFolder('Dog');
  await s.move(dog.id, s.files({ limit: 3 }).items.map((i) => i.path));
  assert.equal(s.files({ limit: 9 }).items.length, 9, 'still nine after a move');
  await s.move(dog.id, s.files({ limit: 3 }).items.map((i) => i.path));
  const last = s.files({ limit: 9 });
  assert.equal(last.items.length, 6, 'a shorter last page');
  assert.equal(last.hasMore, false);
  assert.equal(last.total, 6);
});
