'use strict';

/* Small pure functions of the window's script, run without a window by lifting their source. node test/renderer.test.cjs */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');

/** The source of a top-level function, from its line to the closing brace at the start of a line. */
function lift(name, context = {}) {
  const m = APP.match(new RegExp(`^(?:async )?function ${name}\\(.*?^\\}`, 'ms'));
  assert.ok(m, `${name} is in app.js`);
  const sandbox = vm.createContext({
    t: (s, v = {}) => s.replace(/\{(\w+)\}/g, (_, k) => v[k]),
    tn: (n, one, many) => (n === 1 ? one : many).replace('{n}', n),
    num: (n) => String(n),
    ...context,
  });
  vm.runInContext(m[0], sandbox);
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
