'use strict';

/* Small pure functions of the window's script, run without a window by lifting their source. node test/renderer.test.cjs */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');

/** The source of a top-level function, from its line to the closing brace at the start of a line. */
function lift(name, context = {}, also = []) {
  const sandbox = vm.createContext({
    t: (s, v = {}) => s.replace(/\{(\w+)\}/g, (_, k) => v[k]),
    tn: (n, one, many) => (n === 1 ? one : many).replace('{n}', n),
    num: (n) => String(n),
    ...context,
  });
  for (const n of [...also, name]) {
    const m = APP.match(new RegExp(`^(?:async )?function ${n}\\(.*?^\\}`, 'ms'));
    assert.ok(m, `${n} is in app.js`);
    vm.runInContext(m[0], sandbox);
  }
  return sandbox[name];
}

test('an undo with one blocked file says one problem, not two', () => {
  const undoWords = lift('undoWords');
  const conflict = { restored: 0, conflicts: 1, errors: [{ code: 'conflict' }] };
  assert.equal(undoWords(conflict).text, '0 put back. 1 could not go back: something else is in its place');
  const trash = { restored: 2, trashLeft: 1, errors: [{ code: 'in-trash' }] };
  assert.equal(undoWords(trash).text, '2 put back. 1 file still in the trash, take it out of it by hand');
  const other = { restored: 1, errors: [{ code: 'conflict' }, { code: 'permission' }, { code: 'io' }], conflicts: 1 };
  assert.match(undoWords(other).text, /1 could not go back.*2 could not be put back\.$/);
});

test('a batch kept after a partial undo is said, with one full stop between the sentences', () => {
  const undoWords = lift('undoWords');
  const said = undoWords({ restored: 1, conflicts: 1, kept: 1, errors: [{ code: 'conflict' }, { code: 'io' }] }).text;
  assert.doesNotMatch(said, /\.\./);
  assert.match(said, /stays on the list/);
});

test('a hand move says the identical copies it sent to the trash, not only what went into the folder', () => {
  const sentWords = lift('sentWords');
  assert.equal(sentWords({ moved: 2, copiesMoved: 1, trashed: 0, folder: { name: 'Trip' } }), '3 into Trip');
  assert.equal(sentWords({ moved: 2, copiesMoved: 0, trashed: 1, folder: { name: 'Trip' } }), '2 into Trip. 1 identical copy went to the trash');
  assert.equal(sentWords({ moved: 2, copiesMoved: 0, trashed: 3, folder: { name: 'Trip' } }), '2 into Trip. 3 identical copies went to the trash');
});

test('a file name with direction or control characters is shown with them made visible, and isolated', () => {
  const shownName = lift('shownName', {}, ['spelled']);
  assert.equal(shownName('holiday.jpg'), 'holiday.jpg', 'an ordinary name is untouched');
  assert.equal(shownName('naïve café 写真.jpg'), 'naïve café 写真.jpg');
  const spoof = shownName('holiday\u202Egpj.exe');
  assert.ok(!spoof.includes('\u202E'), 'the override is not left active');
  assert.ok(spoof.includes('U+202E'), 'it is written out so it can be seen');
  assert.ok(spoof.startsWith('\u2068') && spoof.endsWith('\u2069'), 'and the name cannot reorder what is beside it');
  assert.ok(!shownName('a\u0007b\u0000c.txt').match(/[\u0000-\u001f]/), 'control characters are written out');
  assert.ok(shownName('a\u2066b').includes('U+2066'));
  const hebrew = shownName('שלום.txt');
  assert.ok(hebrew.startsWith('\u2068') && hebrew.endsWith('\u2069'), 'a name that really is right to left is isolated, and its letters stay');
  assert.ok(hebrew.includes('שלום'));
  assert.equal(shownName('a\u200Db.txt'), 'a\u200Db.txt', 'a joiner, which real names use, is left');
});

test('error words from the engine have such characters made visible too', () => {
  const plainError = lift('plainError', {}, ['spelled']);
  const said = plainError(new Error('/pile/x\u202Egpj.exe could not be moved'));
  assert.ok(!said.includes('\u202E') && said.includes('U+202E'));
});

test('every place the window puts a file name goes through shownName', () => {
  assert.match(APP, /el\('big-name'\)\.textContent = shownName\(it\.name\)/);
  assert.match(APP, /h\('p', 'nm mono', shownName\(it\.name\)\)/);
  assert.match(APP, /tile\.title = shownName\(it\.name\)/);
  assert.match(APP, /h\('h3', 'mono', shownName\(b\.name\)\)/);
  assert.match(APP, /file: shownName\(p\.name \|\| ''\)/);
});

test('the window script is valid', () => {
  assert.doesNotThrow(() => new vm.Script(APP, { filename: 'app.js' }));
});
