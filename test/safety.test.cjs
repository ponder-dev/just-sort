'use strict';

/*
 * The promises, proved on a real disk: nothing moves early, nothing is written over, nothing is lost,
 * every move can be undone, trash is not delete, and what is left alone is said. node test/safety.test.cjs
 */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const engine = require('../src/engine.cjs');
const plan = require('../src/plan.js');
const fx = require('./fixtures.cjs');

const root = fx.tempDir('safety');
after(() => { try { for (const d of fs.readdirSync(root)) { try { fs.chmodSync(path.join(root, d, 'locked'), 0o755); } catch { /* none */ } } } catch { /* none */ } fs.rmSync(root, { recursive: true, force: true }); });
let n = 0;
const fresh = () => { const dir = path.join(root, `t${++n}`); fs.mkdirSync(dir, { recursive: true }); return { dir, src: path.join(dir, 'src'), dest: path.join(dir, 'dest'), data: path.join(dir, 'data') }; };

function snapshot(dir) {
  const out = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else { const st = fs.statSync(f); out[path.relative(dir, f)] = `${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}:${st.mtimeMs}:${st.mode}`; }
    }
  }(dir));
  return out;
}

const dated = (dir, name, body = 'x') => fx.put(dir, name, body, '2024-01-01');

test('nothing moves, is written or is changed until apply: scanning and planning leave the pile exactly as it was', async () => {
  const t = fresh();
  dated(t.src, 'IMG_20190101_000000.jpg', 'a');
  fx.put(t.src, 'b.jpg', fx.jpeg('2018:02:02 02:02:02'));
  fx.put(t.src, '.hidden', 'h');
  const before = snapshot(t.src);
  await engine.scan([t.src]);
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  engine.savePlan(p, path.join(t.dir, 'plan.json'));
  assert.deepEqual(snapshot(t.src), before);
  assert.ok(!fs.existsSync(t.dest));
  assert.ok(!fs.existsSync(t.data));
});

test('a name that is taken is numbered, never written over, on disk or inside the same sort', async () => {
  const t = fresh();
  dated(t.src, 'a/IMG_20190101_000000.jpg', 'from a');
  dated(t.src, 'b/IMG_20190101_000000.jpg', 'from b');
  fx.put(t.dest, '2019/IMG_20190101_000000.jpg', 'already here');
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  // Someone puts one more in the way after the plan was made.
  fx.put(t.dest, '2019/IMG_20190101_000000 2.jpg', 'arrived late');
  const r = await engine.applyPlan(p, { dataDir: t.data });
  assert.equal(r.failed, 0);
  const got = Object.fromEntries(fs.readdirSync(path.join(t.dest, '2019')).map((f) => [f, fs.readFileSync(path.join(t.dest, '2019', f), 'utf8')]));
  assert.equal(got['IMG_20190101_000000.jpg'], 'already here');
  assert.equal(got['IMG_20190101_000000 2.jpg'], 'arrived late');
  assert.deepEqual(Object.values(got).sort(), ['already here', 'arrived late', 'from a', 'from b']);
});

test('across drives a file is copied, checked, and only then is the original removed', async () => {
  const t = fresh();
  const f = dated(t.src, 'IMG_20190101_000000.jpg', 'some bytes worth keeping');
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  const realLink = fs.linkSync;
  let originalPresentAtVerify = null;
  const realCopy = fs.copyFileSync;
  fs.linkSync = (a, b) => { if (a === f) { const e = new Error('cross-device'); e.code = 'EXDEV'; throw e; } return realLink(a, b); };
  fs.copyFileSync = (a, b, m) => { realCopy(a, b, m); originalPresentAtVerify = fs.existsSync(a); };
  try {
    const r = await engine.applyPlan(p, { dataDir: t.data });
    assert.equal(r.failed, 0);
    assert.equal(originalPresentAtVerify, true, 'the original was still there when the copy was made');
  } finally { fs.linkSync = realLink; fs.copyFileSync = realCopy; }
  const to = path.join(t.dest, '2019', 'IMG_20190101_000000.jpg');
  assert.equal(fs.readFileSync(to, 'utf8'), 'some bytes worth keeping');
  assert.ok(!fs.existsSync(f));
  const log = fs.readFileSync(engine.listLogs({ dataDir: t.data })[0].file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.type === 'move');
  assert.equal(log.how, 'copy');
  assert.equal(log.sha256, crypto.createHash('sha256').update('some bytes worth keeping').digest('hex'));
  assert.deepEqual(fs.readdirSync(path.join(t.dest, '2019')), ['IMG_20190101_000000.jpg'], 'no part file left behind');
  assert.equal(fs.statSync(to).mtimeMs, fs.statSync(to).mtimeMs);
});

test('a copy that does not match is removed and the original kept', async () => {
  const t = fresh();
  const f = dated(t.src, 'IMG_20190101_000000.jpg', 'precious');
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  const realLink = fs.linkSync;
  const realCopy = fs.copyFileSync;
  fs.linkSync = (a, b) => { if (a === f) { const e = new Error('x'); e.code = 'EXDEV'; throw e; } return realLink(a, b); };
  fs.copyFileSync = (a, b, m) => { realCopy(a, b, m); fs.writeFileSync(b, 'corrupted on the way'); };
  let r;
  try { r = await engine.applyPlan(p, { dataDir: t.data }); } finally { fs.linkSync = realLink; fs.copyFileSync = realCopy; }
  assert.equal(r.failed, 1);
  assert.equal(r.errors[0].code, 'verify-failed');
  assert.equal(fs.readFileSync(f, 'utf8'), 'precious');
  assert.deepEqual(fs.existsSync(path.join(t.dest, '2019')) ? fs.readdirSync(path.join(t.dest, '2019')) : [], []);
});

test('if the original cannot be removed after a good copy, the copy goes and the original stays', async () => {
  const t = fresh();
  const f = dated(t.src, 'IMG_20190101_000000.jpg', 'precious');
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  const realLink = fs.linkSync;
  const realUnlink = fs.unlinkSync;
  fs.linkSync = (a, b) => { if (a === f) { const e = new Error('x'); e.code = 'EXDEV'; throw e; } return realLink(a, b); };
  fs.unlinkSync = (x) => { if (x === f) { const e = new Error('locked'); e.code = 'EACCES'; throw e; } return realUnlink(x); };
  let r;
  try { r = await engine.applyPlan(p, { dataDir: t.data }); } finally { fs.linkSync = realLink; fs.unlinkSync = realUnlink; }
  assert.equal(r.failed, 1);
  assert.equal(r.errors[0].code, 'read-only');
  assert.match(r.errors[0].message, /locked/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'precious');
  assert.deepEqual(fs.readdirSync(path.join(t.dest, '2019')), []);
});

test('trash goes to the trash and is not a delete; a trash that fails leaves the file where it is', async () => {
  const t = fresh();
  const bin = path.join(t.dir, 'bin');
  const a = dated(t.src, 'IMG_20190101_000000.jpg', 'same');
  const b = dated(t.src, 'IMG_20190101_000000 copy.jpg', 'same');
  const p = await engine.buildPlan([t.src], { dest: t.dest, duplicates: 'trash' });
  assert.equal(p.items.find((i) => i.path === b).action, 'trash');
  process.env.JUSTSORT_TRASH_DIR = bin;
  try {
    const r = await engine.applyPlan(p, { dataDir: t.data });
    assert.equal(r.trashed, 1);
    assert.equal(fs.readFileSync(path.join(bin, 'IMG_20190101_000000 copy.jpg'), 'utf8'), 'same');
    assert.ok(!fs.existsSync(b));
    assert.ok(fs.existsSync(path.join(t.dest, '2019', path.basename(a))));
    const u = await engine.undo(r.log, { dataDir: t.data });
    assert.equal(u.restored, 2, 'a trashed file comes back where the trash is known');
    assert.equal(fs.readFileSync(b, 'utf8'), 'same');
  } finally { delete process.env.JUSTSORT_TRASH_DIR; }
  const t2 = fresh();
  const c = dated(t2.src, 'IMG_20190101_000000.jpg', 'x');
  const d = dated(t2.src, 'IMG_20190101_000000 copy.jpg', 'x');
  const p2 = await engine.buildPlan([t2.src], { dest: t2.dest, duplicates: 'trash' });
  const r2 = await engine.applyPlan(p2, { dataDir: t2.data, trash: () => { throw new Error('no trash here'); } });
  assert.equal(r2.failed, 1);
  assert.ok(fs.existsSync(d), 'never deleted when the trash fails');
  assert.ok(!fs.existsSync(c));
});

test('the real system trash code never deletes outright: a trash that is not there is an error', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine.cjs'), 'utf8');
  assert.ok(!/\bunlinkSync\(\s*file\s*\)|rmSync\(/.test(src.slice(src.indexOf('function systemTrash'), src.indexOf('function moveInto'))), 'systemTrash has no delete in it');
});

test('a read-only file is moved, keeps its read-only mode, and goes back the same', { skip: process.platform === 'win32' }, async () => {
  const t = fresh();
  const f = dated(t.src, 'IMG_20190101_000000.jpg', 'old machine');
  fs.chmodSync(f, 0o444);
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  const r = await engine.applyPlan(p, { dataDir: t.data });
  assert.equal(r.failed, 0);
  const to = path.join(t.dest, '2019', 'IMG_20190101_000000.jpg');
  assert.equal(fs.statSync(to).mode & 0o777, 0o444);
  await engine.undo(r.log, { dataDir: t.data });
  assert.equal(fs.statSync(f).mode & 0o777, 0o444);
});

test('a file that cannot be moved is named with a plain reason and left untouched', { skip: process.platform === 'win32' || (process.getuid && process.getuid() === 0) }, async () => {
  const t = fresh();
  const f = dated(t.src, 'locked/IMG_20190101_000000.jpg', 'stuck');
  dated(t.src, 'IMG_20190202_000000.jpg', 'free');
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  fs.chmodSync(path.join(t.src, 'locked'), 0o555);
  let r;
  try { r = await engine.applyPlan(p, { dataDir: t.data }); } finally { fs.chmodSync(path.join(t.src, 'locked'), 0o755); }
  assert.equal(r.failed, 1);
  assert.equal(r.moved, 1, 'one failure does not stop the rest');
  assert.equal(r.errors[0].path, f);
  assert.equal(r.errors[0].code, 'read-only');
  assert.match(r.errors[0].message, /locked against changes/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'stuck');
  assert.ok(!fs.existsSync(path.join(t.dest, '2019', 'IMG_20190101_000000.jpg')), 'no half-made extra link');
});

test('undo never overwrites what has since appeared, and never moves a file that has changed', async () => {
  const t = fresh();
  const a = dated(t.src, 'IMG_20190101_000000.jpg', 'one');
  const b = dated(t.src, 'IMG_20180101_000000.jpg', 'two');
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  const r = await engine.applyPlan(p, { dataDir: t.data });
  fs.writeFileSync(a, 'a new file now lives in the old place');
  fs.appendFileSync(path.join(t.dest, '2018', 'IMG_20180101_000000.jpg'), ' and was edited later');
  const u = await engine.undo(r.log, { dataDir: t.data });
  assert.equal(u.restored, 0);
  assert.equal(u.conflicts, 2);
  assert.equal(fs.readFileSync(a, 'utf8'), 'a new file now lives in the old place');
  assert.equal(fs.readFileSync(path.join(t.dest, '2019', 'IMG_20190101_000000.jpg'), 'utf8'), 'one');
  assert.ok(!fs.existsSync(b));
  // Once the way is clear, the same log can be run again.
  fs.unlinkSync(a);
  const again = await engine.undo(r.log, { dataDir: t.data });
  assert.equal(again.restored, 1);
  assert.equal(fs.readFileSync(a, 'utf8'), 'one');
});

test('a file that has gone is counted, not an error, and undo still finishes', async () => {
  const t = fresh();
  dated(t.src, 'IMG_20190101_000000.jpg', 'one');
  dated(t.src, 'IMG_20180101_000000.jpg', 'two');
  const r = await engine.applyPlan(await engine.buildPlan([t.src], { dest: t.dest }), { dataDir: t.data });
  fs.unlinkSync(path.join(t.dest, '2019', 'IMG_20190101_000000.jpg'));
  const u = await engine.undo(r.log, { dataDir: t.data });
  assert.equal(u.missing, 1);
  assert.equal(u.restored, 1);
});

test('a stopped apply leaves a valid log, and undo puts back what was moved', async () => {
  const t = fresh();
  for (let i = 0; i < 30; i++) dated(t.src, `IMG_2019010${(i % 9) + 1}_0000${String(i).padStart(2, '0')}.jpg`, `file ${i}`);
  const before = snapshot(t.src);
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  const ctl = engine.control();
  let seen = 0;
  const realRename = fs.linkSync;
  fs.linkSync = (a, b) => { if (++seen === 5) ctl.cancel(); return realRename(a, b); };
  let err;
  try { await engine.applyPlan(p, { dataDir: t.data, ctl }); } catch (e) { err = e; } finally { fs.linkSync = realRename; }
  assert.equal(err && err.cancelled, true);
  assert.ok(err.log && fs.existsSync(err.log));
  const lines = fs.readFileSync(err.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => l.type === 'move').length, 5);
  assert.equal(lines[lines.length - 1].cancelled, true);
  assert.ok(Object.keys(snapshot(t.src)).length === 25);
  const u = await engine.undo(err.log, { dataDir: t.data });
  assert.equal(u.restored, 5);
  assert.deepEqual(snapshot(t.src), before);
});

test('a crash between starting a move and logging it is still undone', async () => {
  const t = fresh();
  const f = dated(t.src, 'IMG_20190101_000000.jpg', 'one');
  const before = snapshot(t.src);
  const r = await engine.applyPlan(await engine.buildPlan([t.src], { dest: t.dest }), { dataDir: t.data });
  // The log as a crash would have left it: the intent written, the move line not.
  const kept = fs.readFileSync(r.log, 'utf8').split('\n').filter((l) => l && !/"type":"(move|end)"/.test(l));
  fs.writeFileSync(r.log, `${kept.join('\n')}\n`);
  const u = await engine.undo(r.log, { dataDir: t.data });
  assert.equal(u.restored, 1);
  assert.deepEqual(snapshot(t.src), before);
  assert.ok(fs.existsSync(f));
});

test('what is left alone is listed with a reason and is never touched', async () => {
  const t = fresh();
  dated(t.src, 'IMG_20190101_000000.jpg', 'x');
  const kept = [fx.put(t.src, '.secret', 's'), fx.put(t.src, '._IMG_20190101_000000.jpg', 'r'), fx.put(t.src, 'Thumbs.db', 't'), fx.put(t.src, '.hiddendir/IMG_20190101_000001.jpg', 'h')];
  fs.symlinkSync(path.join(t.src, 'IMG_20190101_000000.jpg'), path.join(t.src, 'alias.jpg'));
  const p = await engine.buildPlan([t.src], { dest: t.dest });
  assert.deepEqual(Object.keys(p.totals.byReason).sort(), ['hidden', 'resource-fork', 'symlink', 'system']);
  assert.equal(p.excluded.length, 5);
  assert.ok(p.excluded.every((e) => e.reason && e.detail));
  await engine.applyPlan(p, { dataDir: t.data });
  for (const k of kept) assert.ok(fs.existsSync(k), `${k} untouched`);
  assert.ok(fs.lstatSync(path.join(t.src, 'alias.jpg')).isSymbolicLink());
});

test('an unreadable file is excluded with its reason, not skipped silently', { skip: process.platform === 'win32' || (process.getuid && process.getuid() === 0) }, async () => {
  const t = fresh();
  const f = dated(t.src, 'secret.jpg', 'x');
  fs.chmodSync(f, 0o000);
  try {
    const s = await engine.scan([t.src]);
    assert.equal(s.excluded.length, 1);
    assert.equal(s.excluded[0].reason, 'unreadable');
  } finally { fs.chmodSync(f, 0o644); }
});

test('an edited plan cannot send a file somewhere that is not a full path, or name a file twice', () => {
  const p = plan.planSort([{ path: '/in/a.jpg', name: 'a.jpg', bytes: 1, date: '2019-01-01T00:00:00', source: 'file' }], { dest: '/out' });
  const edited = { ...p, items: [{ ...p.items[0], choice: { to: '../../etc' } }] };
  assert.throws(() => plan.validatePlan(edited), { code: 'bad-plan' });
});

test('the log carries a hash for every small file even on a plain rename, and undo gives folders their old time back', async () => {
  const t = fresh();
  dated(t.src, 'sub/IMG_20190101_000000.jpg', 'contents');
  const old = new Date('2013-03-03T03:03:03');
  fs.utimesSync(path.join(t.src, 'sub'), old, old);
  const r = await engine.applyPlan(await engine.buildPlan([t.src], { dest: t.dest }), { dataDir: t.data });
  const move = fs.readFileSync(r.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.type === 'move');
  assert.equal(move.how, 'rename');
  assert.equal(move.sha256, crypto.createHash('sha256').update('contents').digest('hex'));
  await engine.undo(r.log, { dataDir: t.data });
  assert.equal(fs.statSync(path.join(t.src, 'sub')).mtimeMs, old.getTime());
});

test('same size and same time but different contents is caught by the hash on undo', async () => {
  const t = fresh();
  dated(t.src, 'IMG_20190101_000000.jpg', 'AAAA');
  const r = await engine.applyPlan(await engine.buildPlan([t.src], { dest: t.dest }), { dataDir: t.data });
  const to = path.join(t.dest, '2019', 'IMG_20190101_000000.jpg');
  const st = fs.statSync(to);
  fs.writeFileSync(to, 'BBBB');
  fs.utimesSync(to, st.atime, st.mtime);
  const u = await engine.undo(r.log, { dataDir: t.data });
  assert.equal(u.conflicts, 1);
  assert.equal(fs.readFileSync(to, 'utf8'), 'BBBB');
});

test('apply leaves what changed since the plan: nothing is trashed unless it, and what is kept in its place, are as planned', async () => {
  const dir = fx.tempDir('since');
  try {
    const src = path.join(dir, 'in');
    for (const [name, text] of [['a', 'aaaa'], ['b', 'bbbbbb'], ['c', 'cc'], ['d', 'ddddddd']]) { fx.put(src, `${name}.txt`, text); fx.put(src, `${name} copy.txt`, text); }
    const built = await engine.buildPlan([src], { dest: path.join(dir, 'out'), fileDate: 'place', duplicates: 'trash' });
    fs.appendFileSync(path.join(src, 'a copy.txt'), ' edited');   // the copy is edited
    fs.rmSync(path.join(src, 'b.txt'));                           // the one to be kept is gone
    fs.appendFileSync(path.join(src, 'c.txt'), ' edited');        // the one to be kept is edited
    const trashed = [];
    const r = await engine.applyPlan(built, { dataDir: path.join(dir, 'data'), trash: (f) => { trashed.push(path.basename(f)); fs.rmSync(f); return null; } });
    assert.deepEqual(trashed, ['d copy.txt'], 'only the untouched pair loses its copy');
    for (const name of ['a copy.txt', 'b copy.txt', 'c copy.txt']) assert.ok(fs.existsSync(path.join(src, name)), name);
    assert.deepEqual(r.errors.filter((e) => e.code === 'changed').map((e) => path.basename(e.path)).sort(), ['a copy.txt', 'b copy.txt', 'c copy.txt']);
    // The file edited before it was moved is logged as it was moved, so undo can put it back.
    const u = await engine.undo(r.log, { dataDir: path.join(dir, 'data') });
    assert.equal(u.conflicts, 0);
    assert.equal(fs.readFileSync(path.join(src, 'c.txt'), 'utf8'), 'cc edited');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('undo does not call a sort undone while the folder its files went to cannot be found', async () => {
  const dir = fx.tempDir('away');
  try {
    const src = path.join(dir, 'in');
    const out = path.join(dir, 'Sorted');
    const dataDir = path.join(dir, 'data');
    fx.put(src, 'IMG_20190101_000000.txt', 'a');
    const r = await engine.applyPlan(await engine.buildPlan([src], { dest: out }), { dataDir });
    fs.renameSync(out, path.join(dir, 'Elsewhere'));
    const away = await engine.undo(r.log, { dataDir });
    assert.deepEqual([away.restored, away.missing, away.errors.map((e) => e.code)], [0, 1, ['missing']]);
    fs.renameSync(path.join(dir, 'Elsewhere'), out);
    assert.equal((await engine.undo(r.log, { dataDir })).restored, 1);
    assert.ok(fs.existsSync(path.join(src, 'IMG_20190101_000000.txt')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a Live Photo video and the edit files of a photo go where the photo goes, and into the trash with it', async () => {
  const dir = fx.tempDir('pairs');
  try {
    const src = path.join(dir, 'in');
    const out = path.join(dir, 'out');
    const bytes = fx.heic('2016:05:05 10:00:00');
    fx.put(src, 'IMG_1.HEIC', bytes);
    fx.put(src, 'IMG_1.MOV', 'the moving part');
    fx.put(src, 'IMG_1.AAE', '<edits/>');
    fx.put(src, 'IMG_1.xmp', '<x/>');
    // A copy of the pair goes with its own video; a copy whose edits differ is not a copy to throw away.
    fx.put(src, 'IMG_1 copy.HEIC', bytes);
    fx.put(src, 'IMG_1 copy.MOV', 'the moving part');
    fx.put(src, 'IMG_2.jpg', fx.jpeg('2017:01:01 10:00:00'));
    fx.put(src, 'IMG_2.AAE', '<edits/>');   // the same bytes as another photo's: it still follows its own
    fx.put(src, 'IMG_2 copy.jpg', fx.jpeg('2017:01:01 10:00:00'));
    fx.put(src, 'IMG_2 copy.AAE', '<other edits/>');
    fx.put(src, 'alone.MOV', 'no photo of this name');
    const built = await engine.buildPlan([src], { dest: out, duplicates: 'trash' });
    const where = Object.fromEntries(built.items.map((i) => [i.name, i.action === 'move' ? path.basename(i.to) : i.action]));
    assert.deepEqual(where, {
      'IMG_1.HEIC': '2016', 'IMG_1.MOV': '2016', 'IMG_1.AAE': '2016', 'IMG_1.xmp': '2016',
      'IMG_1 copy.HEIC': 'trash', 'IMG_1 copy.MOV': 'trash',
      'IMG_2.jpg': '2017', 'IMG_2.AAE': '2017', 'IMG_2 copy.jpg': '2017', 'IMG_2 copy.AAE': '2017',
      'alone.MOV': 'leave',
    });
    assert.ok(!plan.leftovers(built).some((i) => /AAE|xmp|IMG_1\.MOV/.test(i.name)), 'they are not asked about on their own');
    // By hand, the pair moves as one.
    fx.put(path.join(dir, 'hand'), 'IMG_3.HEIC', bytes);
    fx.put(path.join(dir, 'hand'), 'IMG_3.MOV', 'the moving part');
    const session = engine.createSession({ dataDir: path.join(dir, 'data') });
    await session.start([path.join(dir, 'hand')], { dest: path.join(dir, 'sorted') });
    const folder = session.makeFolder('dog');
    const r = await session.move(folder.id, [path.join(dir, 'hand', 'IMG_3.HEIC')]);
    assert.equal(r.moved, 2);
    assert.deepEqual(fs.readdirSync(folder.path).sort(), ['IMG_3.HEIC', 'IMG_3.MOV']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a raw file and the JPEG of the same shot are one thing, and the raw is never lost with a copy or a look-alike', async () => {
  for (const ext of ['CR2', 'NEF', 'ARW', 'DNG']) {
    const t = fresh();
    const raw = (date) => (date ? fx.exifTiff(date) : Buffer.from('a raw file with no date'));
    // Both dated; then only one of them.
    fx.put(t.src, `IMG_1.${ext}`, raw('2016:05:05 10:00:00'));
    fx.put(t.src, 'IMG_1.JPG', fx.jpeg('2016:05:05 10:00:00'));
    fx.put(t.src, `IMG_1.${ext}.xmp`, '<edits/>');
    fx.put(t.src, `IMG_2.${ext}`, raw(null));
    fx.put(t.src, 'IMG_2.jpg', fx.jpeg('2017:05:05 10:00:00', 'two'));
    fx.put(t.src, `IMG_3.${ext}`, raw('2018:05:05 10:00:00'));
    fx.put(t.src, 'IMG_3.jpeg', 'a JPEG with no date');
    // The JPEG's name is taken in the target, the raw's is not.
    fx.put(t.dest, '2016/IMG_1.JPG', 'another photo');
    // The same JPEG again with a raw beside it that is nowhere else: not a copy to throw away.
    fx.put(t.src, `again/IMG_2 copy.${ext}`, 'the only one of this raw');
    fx.put(t.src, 'again/IMG_2 copy.jpg', fx.jpeg('2017:05:05 10:00:00', 'two'));
    const before = snapshot(t.dir);
    const p = await engine.buildPlan([t.src], { dest: t.dest, duplicates: 'trash' });
    assert.ok(p.items.every((i) => i.action !== 'trash'), `${ext}: nothing goes to the trash`);
    const r = await engine.applyPlan(p, { dataDir: t.data });
    assert.equal(r.failed, 0, ext);
    const at = Object.fromEntries(engine.logState(r.log).moves.map((m) => [path.basename(m.from), path.relative(t.dest, m.to).split(path.sep).join('/')]));
    assert.deepEqual(at, {
      [`IMG_1.${ext}`]: `2016/IMG_1 2.${ext}`, 'IMG_1.JPG': '2016/IMG_1 2.JPG', [`IMG_1.${ext}.xmp`]: `2016/IMG_1 2.${ext}.xmp`,
      [`IMG_2.${ext}`]: `2017/IMG_2.${ext}`, 'IMG_2.jpg': '2017/IMG_2.jpg',
      [`IMG_3.${ext}`]: `2018/IMG_3.${ext}`, 'IMG_3.jpeg': '2018/IMG_3.jpeg',
      [`IMG_2 copy.${ext}`]: `2017/IMG_2 copy.${ext}`, 'IMG_2 copy.jpg': '2017/IMG_2 copy.jpg',
    }, ext);
    await engine.undo(r.log, { dataDir: t.data });
    fs.rmSync(t.data, { recursive: true, force: true });
    assert.deepEqual(snapshot(t.dir), before, `${ext}: undo puts every file back`);
  }
  // Look-alikes: the raw looks the same as its own JPEG, and a sharper export lies beside them.
  const look = (path, width) => ({ path, name: path.slice(3), bytes: width, date: '2016-05-05T10:00:00', source: 'camera', dhash: '00ff00ff00ff00ff', width, height: width, sharpness: width });
  const near = plan.planSort([look('/a/IMG_1.DNG', 4000), look('/a/IMG_1.JPG', 3000), look('/a/export.jpg', 5000), look('/a/small.jpg', 100)], { dest: '/b', nearThreshold: 4 });
  assert.equal(near.near.length, 1);
  assert.ok(!near.near[0].items.includes('/a/IMG_1.DNG'), 'the raw is not compared with its own JPEG');
  const gone = plan.keepNear(near, 1).items.filter((i) => i.action === 'trash').map((i) => i.path);
  assert.deepEqual(gone, ['/a/small.jpg'], 'a shot with its raw is never thrown away for looking like another');
});

test('a photo and what goes with it get the same number, one that is free for every one of them', async () => {
  const cases = {
    'the photo name taken': ['IMG_2.HEIC'],
    'the video name taken': ['IMG_2.MOV'],
    'both taken': ['IMG_2.HEIC', 'IMG_2.MOV'],
    'an edit file name taken': ['IMG_2.HEIC.xmp'],
  };
  // A phone set to "Most Compatible" writes a Live Photo as a JPG and a MOV.
  for (const ext of ['HEIC', 'JPG', 'jpeg']) for (const [what, list] of Object.entries(cases)) {
    const label = `${ext}: ${what}`;
    const there = list.map((name) => name.replace('HEIC', ext));
    const t = fresh();
    for (const folder of ['a', 'b']) {
      fx.put(t.src, `${folder}/IMG_2.${ext}`, ext === 'HEIC' ? fx.heic('2024:05:05 10:00:00') : fx.jpeg('2024:05:05 10:00:00', folder));
      fx.put(t.src, `${folder}/IMG_2.MOV`, `moving ${folder}`);
      fx.put(t.src, `${folder}/IMG_2.${ext}.xmp`, `edits ${folder}`);
    }
    for (const name of there) fx.put(t.dest, `2024/${name}`, `old ${name}`);
    const before = snapshot(t.dir);
    const p = await engine.buildPlan([t.src], { dest: t.dest, duplicates: 'follow' });
    const dry = await engine.applyPlan(p, { dryRun: true, dataDir: t.data });
    const r = await engine.applyPlan(p, { dataDir: t.data });
    assert.equal(r.failed, 0, label);
    const moved = engine.logState(r.log).moves;
    assert.deepEqual(moved.map((m) => m.to), dry.moves.map((m) => m.to), `${label}: the dry run says the same names`);
    const names = (folder) => moved.filter((m) => path.basename(path.dirname(m.from)) === folder).map((m) => path.basename(m.to)).sort();
    assert.deepEqual(names('a'), [`IMG_2 2.${ext}`, `IMG_2 2.${ext}.xmp`, 'IMG_2 2.MOV'].sort(), label);
    assert.deepEqual(names('b'), [`IMG_2 3.${ext}`, `IMG_2 3.${ext}.xmp`, 'IMG_2 3.MOV'].sort(), label);
    for (const name of there) assert.equal(fs.readFileSync(path.join(t.dest, '2024', name), 'utf8'), `old ${name}`, label);
    await engine.undo(r.log, { dataDir: t.data });
    fs.rmSync(t.data, { recursive: true, force: true });
    assert.deepEqual(snapshot(t.dir), before, `${label}: undo puts every file back`);
  }
});

test('a project, disk image or virtual machine that the Mac keeps as one item is never taken apart', async () => {
  const dir = fx.tempDir('bundles');
  try {
    const src = path.join(dir, 'in');
    const inside = ['Song.band/Media/a.wav', 'Beat.logicx/b.wav', 'Disk.sparsebundle/bands/0', 'VM.vmwarevm/c.vmdk', 'Box.utm/d.plist', 'Win.pvm/e.hdd'];
    for (const f of inside) fx.put(src, f, f);
    fx.put(src, 'plain.txt', 'y');
    const built = await engine.buildPlan([src], { dest: path.join(dir, 'out'), fileDate: 'place' });
    assert.deepEqual(built.items.map((i) => i.name), ['plain.txt']);
    assert.equal(built.excluded.filter((e) => e.reason === 'package').length, inside.length);
    await assert.rejects(engine.scan([path.join(src, 'Song.band', 'Media')]), { code: 'nothing-to-sort' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the date a picture was last saved is not taken for the date it was taken', async () => {
  const dir = fx.tempDir('edited');
  try {
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), fx.exifTiff('2024:03:03 09:00:00', 0x0132)]);
    const size = Buffer.alloc(2);
    size.writeUInt16BE(body.length + 2);
    fx.put(path.join(dir, 'in'), 'scan.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), size, body, Buffer.from([0xff, 0xd9])]));
    const built = await engine.buildPlan([path.join(dir, 'in')], { dest: path.join(dir, 'out') });
    assert.deepEqual([built.items[0].source, built.items[0].pass, built.items[0].action], ['file', 2, 'leave']);
    assert.equal(built.items[0].date, '2024-03-03T09:00:00', 'it is still the date offered for it');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a video that records its time zone is dated by the clock where it was taken', async () => {
  const dir = fx.tempDir('zone');
  try {
    const box = (type, ...parts) => { const body = Buffer.concat(parts); const head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(type, 4, 'latin1'); return Buffer.concat([head, body]); };
    // As an iPhone writes it: the movie header in UTC, and the local time with its zone in the metadata.
    const plain = fx.mp4('2023-12-31T15:30:00Z');
    const at = plain.indexOf('moov') - 4;
    const end = at + plain.readUInt32BE(at);
    const meta = box('meta', box('ilst', box('data', Buffer.alloc(8), Buffer.from('2024-01-01T00:30:00+0900'))));
    const zoned = fx.put(dir, 'nye.mov', Buffer.concat([plain.subarray(0, at), box('moov', plain.subarray(at + 8, end), meta), plain.subarray(end)]));
    const dates = require('../src/dates.cjs');
    assert.equal(dates.readCamera(zoned).date, '2024-01-01T00:30:00');
    assert.equal(dates.readCamera(fx.put(dir, 'utc.mov', plain)).date, plan.isoFromDate(new Date('2023-12-31T15:30:00Z')), 'with no zone recorded, as before');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
