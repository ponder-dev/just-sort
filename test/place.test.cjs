'use strict';

/* Your place: a sort saved as it goes and carried on after a restart, on real files. node test/place.test.cjs */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const engine = require('../src/engine.cjs');
const place = require('../src/place.cjs');
const fx = require('./fixtures.cjs');

const root = fx.tempDir('place');
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;

/** A pile of `count` text files, a data folder, and a session that saves its place like the app does. */
function setup(count = 6, extra = {}) {
  n++;
  const dir = path.join(root, `pile${n}`);
  const dest = path.join(root, `sorted${n}`);
  const dataDir = path.join(root, `data${n}`);
  const trash = path.join(root, `bin${n}`);
  process.env.JUSTSORT_TRASH_DIR = trash;
  for (let i = 1; i <= count; i++) fx.put(dir, `scan${i}.txt`, `SECRET-BODY-${i}`, `2015-03-0${i}T10:00:00`);
  const saved = [];
  const mk = () => engine.createSession({ dataDir, trash: (f) => engine.systemTrash(f), onChange: (s) => { saved.push(s); place.save(dataDir, s); }, ...extra });
  return { dir, dest, dataDir, saved, mk };
}

const names = (d) => fs.readdirSync(d).sort();

test('the place is handed on after a start, a folder, a skip, a move and an undo, and holds paths, never what is in the files', async () => {
  const { dir, dest, dataDir, saved, mk } = setup();
  const s = mk();
  await s.start([dir], { dest });
  const afterStart = saved.length;
  assert.ok(afterStart >= 1, 'a start saves');
  const dog = s.makeFolder('Dog');
  assert.equal(saved.length, afterStart + 1);
  s.skip([path.join(dir, 'scan1.txt')]);
  assert.equal(saved.length, afterStart + 2);
  await s.move(dog.id, [path.join(dir, 'scan2.txt')]);
  assert.equal(saved.length, afterStart + 3);
  await s.undoLast();
  assert.equal(saved.length, afterStart + 4);
  const text = fs.readFileSync(path.join(dataDir, place.NAME), 'utf8');
  assert.ok(!text.includes('SECRET-BODY'), 'file contents are never stored');
  const snap = JSON.parse(text);
  assert.deepEqual(snap.roots, [dir]);
  assert.equal(snap.left, 6);
  assert.equal(snap.sorted, 0);
  assert.equal(snap.sets[0].folders[0].name, 'Dog');
  assert.deepEqual(names(dataDir).filter((x) => x.endsWith('.tmp')), [], 'no temporary file is left behind');
});

test('carrying on: folders, skipped, counts and the waiting list come back, and nothing on the disk changes', async () => {
  const { dir, dest, dataDir, mk } = setup();
  const a = mk();
  await a.start([dir], { dest });
  const dog = a.makeFolder('Dog');
  a.skip([path.join(dir, 'scan1.txt')]);
  await a.move(dog.id, [path.join(dir, 'scan2.txt'), path.join(dir, 'scan3.txt')]);
  const before = names(dir).concat(names(dest));
  const found = place.load(dataDir);
  assert.equal(found.state, 'ok');
  const b = mk();
  const r = b.restore(found.snap);
  assert.equal(r.dropped, 0);
  assert.equal(r.sorted, 2);
  assert.equal(r.left, 4);
  assert.deepEqual(b.folders().map((f) => [f.name, f.count, f.made]), [['Dog', 2, true]]);
  const p = b.pass();
  assert.equal(p.waiting, 3);
  assert.equal(p.skipped, 1);
  assert.equal(p.moved, 2);
  assert.deepEqual(b.files({ limit: 9 }).items.map((i) => i.name), ['scan4.txt', 'scan5.txt', 'scan6.txt']);
  assert.deepEqual(b.files({ state: 'skipped' }).items.map((i) => i.name), ['scan1.txt']);
  assert.deepEqual(names(dir).concat(names(dest)), before);
});

test('after a restart the person can keep sorting into the same folders and undo moves made before the restart', async () => {
  const { dir, dest, dataDir, mk } = setup();
  const a = mk();
  await a.start([dir], { dest });
  const dog = a.makeFolder('Dog');
  await a.move(dog.id, [path.join(dir, 'scan2.txt')]);
  const b = mk();
  b.restore(place.load(dataDir).snap);
  await b.move(dog.id, [path.join(dir, 'scan3.txt')]);
  assert.deepEqual(names(path.join(dest, 'Dog')), ['scan2.txt', 'scan3.txt']);
  const u1 = await b.undoLast();
  assert.equal(u1.restored, 1);
  const u2 = await b.undoLast();
  assert.equal(u2.restored, 1, 'the move made before the restart is undone from its log');
  assert.ok(fs.existsSync(path.join(dir, 'scan2.txt')));
  assert.equal(b.pass().waiting, 6);
  const c = mk();
  c.restore(place.load(dataDir).snap);
  assert.equal(c.pass().waiting, 6, 'the undo was saved too');
  assert.equal(c.pass().canUndoLast, false);
});

test('files moved or deleted outside the app drop out quietly, and are counted; sorted files stay sorted', async () => {
  const { dir, dest, dataDir, mk } = setup();
  const a = mk();
  await a.start([dir], { dest });
  const dog = a.makeFolder('Dog');
  await a.move(dog.id, [path.join(dir, 'scan2.txt')]);
  a.skip([path.join(dir, 'scan3.txt')]);
  fs.unlinkSync(path.join(dir, 'scan4.txt'));
  fs.mkdirSync(path.join(root, `elsewhere${n}`));
  fs.renameSync(path.join(dir, 'scan3.txt'), path.join(root, `elsewhere${n}`, 'scan3.txt'));
  const peek = place.clean(place.load(dataDir).snap, { dataDir });
  assert.equal(peek.dropped, 2);
  assert.equal(peek.sorted, 1);
  assert.equal(peek.left, 3);
  const b = mk();
  const r = b.restore(place.load(dataDir).snap);
  assert.equal(r.dropped, 2);
  assert.deepEqual(b.files({ limit: 9 }).items.map((i) => i.name), ['scan1.txt', 'scan5.txt', 'scan6.txt']);
  assert.equal(b.pass().skipped, 0);
  assert.equal(b.pass().moved, 1);
  assert.deepEqual(names(path.join(dest, 'Dog')), ['scan2.txt']);
  // And the cleaned place is what is saved now.
  assert.equal(place.load(dataDir).snap.left, 3);
});

test('a finished sort (nothing left) clears the saved place; undoing brings it back', async () => {
  const { dir, dest, dataDir, mk } = setup(3);
  const s = mk();
  await s.start([dir], { dest });
  const dog = s.makeFolder('Dog');
  await s.move(dog.id, [path.join(dir, 'scan1.txt'), path.join(dir, 'scan2.txt')]);
  assert.equal(place.load(dataDir).state, 'ok');
  await s.move(dog.id, [path.join(dir, 'scan3.txt')]);
  assert.equal(place.load(dataDir).state, 'none', 'nothing left clears the place');
  await s.undoLast();
  assert.equal(place.load(dataDir).state, 'ok');
});

test('a damaged, empty or foreign place file is ignored with a plain note, never thrown, never half used', () => {
  const { dataDir } = setup();
  fs.mkdirSync(dataDir, { recursive: true });
  assert.equal(place.load(dataDir).state, 'none');
  const bad = ['', '{', 'null', '[]', '{"schema":"other"}', JSON.stringify({ schema: place.SCHEMA }), JSON.stringify({ schema: place.SCHEMA, roots: ['relative'], settings: {}, seq: 0, nextPass: 1, nextFolder: 1, plans: [], sets: [], passes: [], stack: [] })];
  for (const text of bad) {
    fs.writeFileSync(path.join(dataDir, place.NAME), text);
    const r = place.load(dataDir);
    assert.equal(r.state, 'damaged', JSON.stringify(text));
    assert.match(r.note, /could not be read/);
    assert.equal(r.snap, undefined);
  }
});

test('a half-written file never replaces a good place: the write goes to a temporary name first', async () => {
  const { dir, dest, dataDir, mk } = setup();
  const s = mk();
  await s.start([dir], { dest });
  const good = fs.readFileSync(path.join(dataDir, place.NAME), 'utf8');
  // A crash part way through a write leaves only the temporary file.
  fs.writeFileSync(path.join(dataDir, `${place.NAME}.999.tmp`), good.slice(0, 40));
  assert.equal(place.load(dataDir).state, 'ok');
  assert.equal(fs.readFileSync(path.join(dataDir, place.NAME), 'utf8'), good);
  // The next real save replaces the place and sweeps nothing it should not.
  s.makeFolder('Cat');
  assert.equal(place.load(dataDir).snap.sets[0].folders.length, 1);
});

test('a hand-edited place can only shrink what the session held: a file outside the pile is not listed and cannot be moved', async () => {
  const { dir, dest, dataDir, mk } = setup();
  const a = mk();
  await a.start([dir], { dest });
  const dog = a.makeFolder('Dog');
  const outside = path.join(root, `outside${n}.txt`);
  fs.writeFileSync(outside, 'not in the pile');
  const link = path.join(dir, 'link.txt');
  fs.symlinkSync(outside, link);
  const snap = place.load(dataDir).snap;
  const pass = snap.passes[0];
  pass.entries.push(outside, link, path.join(dir, 'nowhere.txt'));
  pass.status += 'www';
  snap.plans[pass.plan].items.push(...[outside, link, path.join(dir, 'nowhere.txt')].map((p) => ({ path: p, name: path.basename(p), bytes: 1, mtimeMs: 0, kind: 'text', date: null, source: null, sha256: null, copyOf: null, pass: 2 })));
  // A move claiming a file that never went into one of the session's folders, and a log outside the logs folder.
  pass.batches.push({ seq: 99, kind: 'move', log: outside, folderId: dog.id, folderName: 'Dog', files: [{ from: outside, to: outside }], trashed: 0 });
  const b = mk();
  const r = b.restore(snap);
  assert.equal(r.dropped, 3);
  assert.equal(b.pass().waiting, 6);
  await assert.rejects(b.move(dog.id, [outside]), { code: 'not-waiting' });
  await assert.rejects(b.move(dog.id, [link]), { code: 'not-waiting' });
  assert.equal(b.pass().canUndoLast, false, 'a log outside the app\'s own logs is not trusted');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'not in the pile');
});

test('a folder pass and a review of the skipped come back with the way the person came', async () => {
  const { dir, dest, dataDir, mk } = setup();
  const a = mk();
  await a.start([dir], { dest });
  const keep = a.makeFolder('Keep');
  await a.move(keep.id, [path.join(dir, 'scan1.txt'), path.join(dir, 'scan2.txt'), path.join(dir, 'scan3.txt')]);
  a.skip([path.join(dir, 'scan4.txt')]);
  await a.sortAgain(keep.id);
  const work = a.makeFolder('Work');
  await a.move(work.id, [path.join(dest, 'Keep', 'scan1.txt')]);
  const b = mk();
  b.restore(place.load(dataDir).snap);
  assert.deepEqual(b.pass().path.map((c) => c.label), ['Pile', 'Keep']);
  assert.equal(b.pass().waiting, 2);
  assert.deepEqual(b.folders().map((f) => [f.name, f.count]), [['Work', 1]]);
  const up = b.leave();
  assert.equal(up.kind, 'pile');
  assert.deepEqual(b.folders().map((f) => [f.name, f.count]), [['Keep', 3]]);
  // Undo the pass inside, from the restored logs.
  b.goTo(up.path[0].id);
  const u = await b.undoPass();
  assert.equal(u.moves, 2 + 0, 'both moves, the inner one first');
});

test('restore is refused on a session that has already started, and a pile is known again by its roots', async () => {
  const { dir, dest, dataDir, mk } = setup();
  const a = mk();
  await a.start([dir], { dest });
  const snap = place.load(dataDir).snap;
  assert.throws(() => a.restore(snap), { code: 'usage' });
  assert.equal(place.samePile(snap, [dir]), true);
  assert.equal(place.samePile(snap, [dir + '/']), true);
  assert.equal(place.samePile(snap, [dir, path.join(root, 'other')]), false);
  assert.equal(place.samePile(snap, [path.join(root, 'other')]), false);
});

test('starting fresh forgets the place and undoes nothing', async () => {
  const { dir, dest, dataDir, mk } = setup();
  const a = mk();
  await a.start([dir], { dest });
  const dog = a.makeFolder('Dog');
  await a.move(dog.id, [path.join(dir, 'scan1.txt')]);
  place.clear(dataDir);
  assert.equal(place.load(dataDir).state, 'none');
  assert.deepEqual(names(path.join(dest, 'Dog')), ['scan1.txt']);
  assert.ok(fs.readdirSync(path.join(dataDir, 'logs')).length >= 1, 'the move log is still there');
});

test('with the dates step on at the start, carrying on counts what the dates settled as sorted', async () => {
  const { dir, dest, dataDir, mk } = setup(3);
  fx.put(dir, 'camera.jpg', fx.jpeg('2019:04:12 10:11:12'), '2024-01-01');
  const a = mk();
  await a.start([dir], { dest, byDate: true });
  const b = mk();
  const r = b.restore(place.load(dataDir).snap);
  assert.equal(r.sorted, 1);
  assert.equal(r.left, 3);
  assert.ok(fs.existsSync(path.join(dest, '2019', 'camera.jpg')));
  const all = await b.undoAll();
  assert.equal(all.restored, 1);
  assert.ok(fs.existsSync(path.join(dir, 'camera.jpg')));
});

test('files added to the pile since last time join it as waiting, and are counted before carrying on', async () => {
  const { dir, dest, dataDir, mk } = setup(4);
  const a = mk();
  await a.start([dir], { dest });
  const dog = a.makeFolder('Dog');
  await a.move(dog.id, [path.join(dir, 'scan2.txt')]);
  // New since: two in the pile, one inside a folder of the pile, one in a made folder, and a hidden system file.
  fx.put(dir, 'newer1.txt', 'NEW-1', '2016-01-01T10:00:00');
  fx.put(path.join(dir, 'sub'), 'newer2.txt', 'NEW-2', '2016-01-02T10:00:00');
  fx.put(dir, '.DS_Store', 'junk');
  fs.writeFileSync(path.join(dest, 'Dog', 'stray.txt'), 'put there by hand');
  const snap = place.load(dataDir).snap;
  const peek = await mk().newSince(snap);
  assert.deepEqual(peek.map((f) => path.basename(f)).sort(), ['newer1.txt', 'newer2.txt'], 'what is new, and nothing the sort itself moved or made');
  const b = mk();
  const r = await b.carryOn(snap);
  assert.equal(r.added, 2);
  assert.equal(r.dropped, 0);
  assert.equal(r.left, 5);
  assert.equal(r.sorted, 1);
  assert.equal(b.pass().waiting, 5);
  assert.equal(b.pass().total, 6);
  assert.deepEqual(b.files({ limit: 9 }).items.map((i) => i.name).sort(), ['newer1.txt', 'newer2.txt', 'scan1.txt', 'scan3.txt', 'scan4.txt']);
  // They can be sorted like the rest, and the saved place now holds them.
  await b.move(dog.id, [path.join(dir, 'newer1.txt')]);
  assert.ok(fs.existsSync(path.join(dest, 'Dog', 'newer1.txt')));
  const c = mk();
  const again = await c.carryOn(place.load(dataDir).snap);
  assert.equal(again.added, 0, 'a file already in the place is not new again');
  assert.equal(c.pass().waiting, 4);
});

test('the offer counts only the new files that will join: an identical copy or a file it may not read is not one', async () => {
  const { dir, dest, dataDir, mk } = setup(3);
  const a = mk();
  await a.start([dir], { dest });
  fx.put(dir, 'fresh.txt', 'FRESH', '2016-01-01T10:00:00');
  fx.put(dir, 'fresh copy.txt', 'FRESH', '2016-01-01T10:00:00');
  fx.put(dir, 'locked.txt', 'LOCKED', '2016-01-02T10:00:00');
  // Windows and root read it anyway, and then it joins like any other.
  fs.chmodSync(path.join(dir, 'locked.txt'), 0);
  let readable = true;
  try { fs.accessSync(path.join(dir, 'locked.txt'), fs.constants.R_OK); } catch { readable = false; }
  const snap = place.load(dataDir).snap;
  const said = await mk().newToJoin(snap);
  const r = await mk().carryOn(snap);
  assert.equal(r.added, readable ? 2 : 1);
  assert.equal(said, r.added);
  fs.chmodSync(path.join(dir, 'locked.txt'), 0o600);
});

test('a carry on with nothing new, and a pile that cannot be read, adds nothing and does not fail', async () => {
  const { dir, dest, dataDir, mk } = setup(3);
  const a = mk();
  await a.start([dir], { dest });
  const snap = place.load(dataDir).snap;
  assert.deepEqual(await mk().newSince(snap), []);
  const r = await mk().carryOn(snap);
  assert.equal(r.added, 0);
  assert.equal(r.left, 3);
  fs.rmSync(dir, { recursive: true, force: true });
  const gone = mk();
  assert.deepEqual(await gone.newSince(snap), []);
  const g = await gone.carryOn(snap);
  assert.equal(g.added, 0);
  assert.equal(g.dropped, 3);
});

test('the files that dropped out are named in plain words (a few, then how many more)', async () => {
  const { dir, dest, dataDir, mk } = setup(8);
  const a = mk();
  await a.start([dir], { dest });
  for (let i = 1; i <= 7; i++) fs.unlinkSync(path.join(dir, `scan${i}.txt`));
  const peek = place.clean(place.load(dataDir).snap, { dataDir });
  assert.equal(peek.dropped, 7);
  assert.deepEqual(peek.droppedNames, ['scan1.txt', 'scan2.txt', 'scan3.txt', 'scan4.txt', 'scan5.txt']);
  const r = await mk().carryOn(place.load(dataDir).snap);
  assert.equal(r.dropped, 7);
  assert.deepEqual(r.droppedNames, peek.droppedNames);
});
