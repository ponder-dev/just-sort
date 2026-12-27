'use strict';

/* Pure decisions: dates from names, which date wins, where files go, names, choices, look-alikes. node test/plan.test.cjs */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const plan = require('../src/plan.js');

const NOW = new Date('2026-11-27T12:00:00');

test('dates in names', () => {
  const cases = {
    'IMG_20190412_101112.jpg': '2019-04-12T10:11:12',
    'VID_20190412_090000.mp4': '2019-04-12T09:00:00',
    'PXL_20230101_235959123.jpg': '2023-01-01T00:00:00',
    'Screenshot 2018-01-30 at 14.22.01.png': '2018-01-30T14:22:01',
    'IMG-20190412-WA0001.jpg': '2019-04-12T00:00:00',
    '2019-04-12 birthday.jpg': '2019-04-12T00:00:00',
    '20190412_123456.jpg': '2019-04-12T12:34:56',
    'scan_2019.04.12.pdf': '2019-04-12T00:00:00',
  };
  for (const [name, want] of Object.entries(cases)) {
    const got = plan.dateFromName(name, NOW);
    if (name.startsWith('PXL')) assert.equal(got.date.slice(0, 10), '2023-01-01', name);
    else assert.equal(got && got.date, want, name);
  }
});

test('names that look like dates and are not', () => {
  for (const name of ['IMG_1234.jpg', 'IMG_20191341.jpg', 'x 2019-02-30.jpg', 'a 12345678901.jpg', 'photo 20190412999.jpg', 'IMG_18990412.jpg', 'big_20991212.jpg', 'notes.txt']) {
    assert.equal(plan.dateFromName(name, NOW), null, name);
  }
});

test('a bare run of digits is not a date, whatever it would be as a timestamp', () => {
  for (const name of ['photo 1234567890123.jpg', 'signal-1555059296123.jpg', 'x-9999999999999.jpg', '1555059296.jpg']) assert.equal(plan.dateFromName(name, NOW), null, name);
});

test('the camera beats the name beats the file', () => {
  assert.deepEqual(plan.chooseDate({ camera: 'A', name: 'B', file: 'C' }), { date: 'A', source: 'camera' });
  assert.deepEqual(plan.chooseDate({ name: 'B', file: 'C' }), { date: 'B', source: 'name' });
  assert.deepEqual(plan.chooseDate({ file: 'C' }), { date: 'C', source: 'file' });
  assert.deepEqual(plan.chooseDate({}), { date: null, source: null });
});

test('a camera clock that was never set is not a date', () => {
  assert.equal(plan.isoLocal(2000, 1, 1, 0, 0, 0, NOW), '2000-01-01T00:00:00');
  assert.equal(plan.isoLocal(1980, 1, 1, 0, 0, 0, NOW), null);
  assert.equal(plan.isoLocal(2031, 1, 1, 0, 0, 0, NOW), null);
  assert.equal(plan.isoLocal(2019, 2, 29, 0, 0, 0, NOW), null);
});

test('what is left alone by name', () => {
  assert.equal(plan.excludeByName('._IMG.jpg').reason, 'resource-fork');
  assert.equal(plan.excludeByName('.hidden').reason, 'hidden');
  assert.equal(plan.excludeByName('.DS_Store').reason, 'system');
  assert.equal(plan.excludeByName('Thumbs.db').reason, 'system');
  assert.equal(plan.excludeByName('desktop.ini').reason, 'system');
  assert.equal(plan.excludeByName('IMG.jpg'), null);
});

test('a taken name gets a number before the extension', () => {
  const taken = new Set(['a.jpg', 'a 2.jpg']);
  assert.equal(plan.uniqueName('a.jpg', (n) => taken.has(n)), 'a 3.jpg');
  assert.equal(plan.uniqueName('b.jpg', (n) => taken.has(n)), 'b.jpg');
  assert.equal(plan.uniqueName('noext', (n) => n === 'noext'), 'noext 2');
});

function item(path, date, source, extra = {}) {
  return { path, name: path.split('/').pop(), bytes: 10, date, source, kind: 'image', ...extra };
}

test('by year and by month', () => {
  const items = [item('/in/a.jpg', '2019-04-12T10:00:00', 'camera')];
  assert.equal(plan.planSort(items, { dest: '/out' }).items[0].to, '/out/2019');
  assert.equal(plan.planSort(items, { dest: '/out', by: 'month' }).items[0].to, '/out/2019/04');
});

test('a file dated only by its own date waits for pass 2 by default, and is placed on request', () => {
  const items = [item('/in/a.jpg', '2019-04-12T10:00:00', 'file'), item('/in/b.jpg', '2019-04-12T10:00:00', 'name'), item('/in/c.jpg', null, null)];
  const asked = plan.planSort(items, { dest: '/out' });
  assert.deepEqual(asked.items.map((i) => i.pass), [2, 1, 2]);
  assert.equal(asked.items[0].action, 'leave');
  const placed = plan.planSort(items, { dest: '/out', fileDate: 'place' });
  assert.deepEqual(placed.items.map((i) => i.pass), [1, 1, 2]);
  assert.equal(asked.totals.file, 1);
});

test('identical files are shown once and follow the first, which has the shortest name', () => {
  const a = item('/in/IMG_1 copy.jpg', '2019-04-12T10:00:00', 'camera', { sha256: 'aa' });
  const b = item('/in/IMG_1.jpg', '2019-04-12T10:00:00', 'camera', { sha256: 'aa' });
  const p = plan.planSort([a, b], { dest: '/out' });
  assert.equal(p.groups.length, 1);
  assert.equal(p.groups[0].first, '/in/IMG_1.jpg');
  assert.equal(p.items.find((i) => i.path === a.path).copyOf, '/in/IMG_1.jpg');
  assert.equal(p.totals.copies, 1);
  assert.equal(p.items.find((i) => i.path === a.path).to, '/out/2019');
});

test('pass 2: a choice on the first carries its copies, and choosing again or clearing works', () => {
  const a = item('/in/a.jpg', '2019-04-12T10:00:00', 'file', { sha256: 'aa' });
  const b = item('/in/a2.jpg', '2019-04-12T10:00:00', 'file', { sha256: 'aa' });
  let p = plan.planSort([a, b], { dest: '/out' });
  assert.deepEqual(plan.leftovers(p).map((l) => [l.path, l.copies]), [['/in/a.jpg', 1]]);
  assert.deepEqual(plan.progressOf(p), { total: 1, chosen: 0, skipped: 0, waiting: 1 });
  p = plan.choose(p, '/in/a2.jpg', { to: '/folders/holiday' });
  assert.deepEqual(p.items.map((i) => i.to), ['/folders/holiday', '/folders/holiday']);
  assert.deepEqual(plan.progressOf(p), { total: 1, chosen: 1, skipped: 0, waiting: 0 });
  const skipped = plan.choose(p, '/in/a.jpg', { skip: true });
  assert.deepEqual(skipped.items.map((i) => i.action), ['leave', 'leave']);
  const cleared = plan.choose(p, '/in/a.jpg', null);
  assert.equal(cleared.items[0].action, 'leave');
  assert.equal(p.items[0].choice.to, '/folders/holiday', 'the old plan is not changed');
});

test('a choice on a file placed by date is refused', () => {
  const p = plan.planSort([item('/in/a.jpg', '2019-04-12T10:00:00', 'camera')], { dest: '/out' });
  assert.throws(() => plan.choose(p, '/in/a.jpg', { to: '/x' }), { code: 'bad-plan' });
});

test('duplicates: trash sends the extra copies to the trash once the first has somewhere to go', () => {
  const a = item('/in/a.jpg', '2019-04-12T10:00:00', 'camera', { sha256: 'aa' });
  const b = item('/in/b2.jpg', '2019-04-12T10:00:00', 'camera', { sha256: 'aa' });
  const p = plan.planSort([a, b], { dest: '/out', duplicates: 'trash' });
  assert.deepEqual(p.items.map((i) => i.action), ['move', 'trash']);
  const waiting = plan.planSort([{ ...a, source: 'file' }, { ...b, source: 'file' }], { dest: '/out', duplicates: 'trash' });
  assert.deepEqual(waiting.items.map((i) => i.action), ['leave', 'leave'], 'the copy is not trashed while the original has no home');
});

test('moves: names taken in the plan or on disk are numbered, ignoring case', () => {
  const p = plan.planSort([item('/a/x.jpg', '2019-01-01T00:00:00', 'camera'), item('/b/X.jpg', '2019-02-01T00:00:00', 'camera'), item('/c/y.jpg', '2019-02-01T00:00:00', 'camera')], { dest: '/out' });
  const list = plan.moves(p, { exists: (f) => f === '/out/2019/y.jpg' });
  assert.deepEqual(list.map((m) => m.to), ['/out/2019/x.jpg', '/out/2019/X 2.jpg', '/out/2019/y 2.jpg']);
});

test('a file already in its folder stays', () => {
  const p = plan.planSort([item('/out/2019/a.jpg', '2019-01-01T00:00:00', 'camera')], { dest: '/out' });
  assert.equal(plan.moves(p)[0].action, 'stay');
});

test('a plan that is not one is refused in plain words', () => {
  assert.throws(() => plan.validatePlan({}), { code: 'bad-plan' });
  const p = plan.planSort([item('/in/a.jpg', '2019-01-01T00:00:00', 'file')], { dest: '/out' });
  assert.throws(() => plan.validatePlan({ ...p, items: [{ ...p.items[0], choice: { to: 'relative/dir' } }] }), /full path/);
  assert.throws(() => plan.validatePlan({ ...p, items: [p.items[0], p.items[0]] }), /twice/);
  assert.ok(plan.validatePlan(p));
});

/* ---- look-alikes ---- */

function ramp(w, h, f) { const g = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = f(x, y); return g; }

test('the difference hash: the same picture is 0 bits away, a re-save a few, another picture many', () => {
  const pic = (x, y) => (Math.sin(x / 9) * 50 + Math.cos(y / 7) * 50 + 120) | 0;
  const a = plan.dhash(ramp(256, 192, pic), 256, 192);
  const b = plan.dhash(ramp(256, 192, (x, y) => Math.min(255, pic(x, y) + 3)), 256, 192);
  const other = plan.dhash(ramp(256, 192, (x, y) => ((x * 7 + y * 13) % 255)), 256, 192);
  assert.equal(a.length, 64);
  assert.equal(plan.hamming(a, a), 0);
  assert.ok(plan.hamming(a, b) <= 4, `re-save ${plan.hamming(a, b)}`);
  assert.ok(plan.hamming(a, other) > 40, `other ${plan.hamming(a, other)}`);
  assert.equal(plan.hamming(a, 'ab'), Infinity);
});

test('sharpness: a flat or smooth picture scores lower than a detailed one', () => {
  const flat = plan.sharpnessOf(ramp(64, 64, () => 100), 64, 64);
  const smooth = plan.sharpnessOf(ramp(64, 64, (x) => x * 2), 64, 64);
  const sharp = plan.sharpnessOf(ramp(64, 64, (x, y) => ((x + y) % 2 ? 255 : 0)), 64, 64);
  assert.equal(flat, 0);
  assert.ok(smooth < sharp);
});

test('look-alike groups: joined by distance, sharpest first, exact copies and loners left out', () => {
  const h = (n) => n.toString(16).padStart(64, '0');
  const items = [
    { path: '/a', dhash: h(0), width: 100, height: 100, sharpness: 5 },
    { path: '/b', dhash: h(1), width: 100, height: 100, sharpness: 50 },
    { path: '/c', dhash: h(3), width: 100, height: 100, sharpness: 10 },
    { path: '/far', dhash: 'f'.repeat(64), width: 100, height: 100, sharpness: 99 },
    { path: '/copy', dhash: h(0), copyOf: '/a', sharpness: 99 },
  ];
  const groups = plan.groupNear(items, 2);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].items, ['/b', '/c', '/a']);
  assert.equal(groups[0].best, '/b');
  assert.equal(plan.groupNear(items, 0).length, 0, 'at 0 bits nothing is a look-alike, and an exact copy never counts');
});

test('keeping one of a group marks the rest for the trash, and clearing undoes it', () => {
  const h = (n) => n.toString(16).padStart(64, '0');
  const items = [
    item('/in/a.jpg', '2019-01-01T00:00:00', 'camera', { dhash: h(0), sharpness: 1, width: 10, height: 10 }),
    item('/in/b.jpg', '2019-01-01T00:00:00', 'camera', { dhash: h(1), sharpness: 9, width: 10, height: 10 }),
    item('/in/c.jpg', '2019-01-01T00:00:00', 'camera', { dhash: h(0xfffff), sharpness: 9, width: 10, height: 10 }),
  ];
  let p = plan.planSort(items, { dest: '/out', nearThreshold: 2 });
  assert.equal(p.near.length, 1);
  assert.ok(p.items.every((i) => !i.reject), 'finding look-alikes trashes nothing');
  p = plan.keepNear(p, 1);
  assert.deepEqual(p.items.map((i) => i.action), ['trash', 'move', 'move']);
  p = plan.keepNear(p, 1, '/in/a.jpg');
  assert.deepEqual(p.items.map((i) => i.action), ['move', 'trash', 'move']);
  p = plan.keepNear(p, 1, null);
  assert.ok(p.items.every((i) => i.action === 'move'));
  assert.throws(() => plan.keepNear(p, 9), { code: 'bad-plan' });
  assert.throws(() => plan.keepNear(p, 1, '/in/c.jpg'), { code: 'bad-plan' });
});

test('nothing is marked for the trash that is further from the picture kept than the limit, however a pan joins up', () => {
  const hex = (bits) => BigInt(`0b${'1'.repeat(bits)}${'0'.repeat(256 - bits)}`).toString(16).padStart(64, '0');
  // Each frame is 2 bits from the next, and the ends are 6 apart.
  const items = [0, 2, 4, 6].map((bits, i) => ({ path: `/in/pan${i + 1}.jpg`, name: `pan${i + 1}.jpg`, bytes: i + 1, date: '2019-01-01T00:00:00', source: 'camera', dhash: hex(bits), sharpness: 10 - i, width: 10, height: 10 }));
  let p = plan.planSort(items, { dest: '/out', nearThreshold: 2 });
  const farFrom = (kept) => p.items.filter((i) => i.action === 'trash' && plan.hamming(i.dhash, p.items.find((x) => x.path === kept).dhash) > 2).map((i) => i.name);
  for (const g of p.near) p = plan.keepNear(p, g.id);
  for (const g of p.near) assert.deepEqual(g.items.filter((path) => p.items.find((i) => i.path === path).action === 'trash' && plan.hamming(p.items.find((i) => i.path === path).dhash, p.items.find((i) => i.path === g.best).dhash) > 2), []);
  assert.deepEqual(p.items.filter((i) => i.action === 'trash').map((i) => i.name), ['pan2.jpg', 'pan4.jpg']);
  for (const g of p.near) for (const keep of g.items) {
    p = plan.keepNear(p, g.id, keep);
    assert.deepEqual(farFrom(keep).filter((n) => g.items.some((x) => x.endsWith(n))), [], `keeping ${keep}`);
  }
});
