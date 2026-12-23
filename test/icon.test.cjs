'use strict';

/* The icon's drawing is all here: a fresh clone can make it again. node test/icon.test.cjs */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const scripts = path.join(root, 'scripts');
const lf = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

test('no script reaches outside the repo for what it imports', () => {
  for (const name of fs.readdirSync(scripts, { recursive: true })) {
    if (!/\.(c|m)?js$/.test(name)) continue;
    const file = path.join(scripts, name);
    for (const [, spec] of lf(file).matchAll(/^\s*(?:import\b[^'"\n]*|(?:const|let)\b[^\n]*?=\s*require\()['"](\.[^'"\n]*)['"]/gm)) {
      const target = path.resolve(path.dirname(file), spec);
      assert.ok(!path.relative(root, target).startsWith('..'), `${name} imports ${spec}, outside the repo`);
      assert.doesNotThrow(() => require.resolve(target), `${name} imports ${spec}, which is not there`);
    }
  }
});

test('the drawing makes build/icon.svg again', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justsort-icon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, [path.join(scripts, 'make-icon-art.mjs')], { cwd: dir });
  assert.equal(lf(path.join(dir, 'justsort-g9.svg')), lf(path.join(root, 'build', 'icon.svg')));
});
