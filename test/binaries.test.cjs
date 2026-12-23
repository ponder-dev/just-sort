'use strict';

/* Which ffmpeg and ffprobe get run. node test/binaries.test.cjs */

const assert = require('node:assert/strict');
const { test, after, beforeEach } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'justsort-bin-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const EXE = process.platform === 'win32' ? '.exe' : '';

function stub(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + EXE);
  fs.writeFileSync(file, '', { mode: 0o755 });
  return file;
}

const saved = { ...process.env };
beforeEach(() => {
  for (const k of ['JUST_SHARED_FFMPEG', 'JUST_PART_DIR', 'JUSTSORT_FFMPEG', 'JUSTSORT_FFPROBE']) delete process.env[k];
  process.env.PATH = saved.PATH;
});

// A fresh copy each time: whether it is the app is remembered for the life of a process.
function fresh() {
  delete require.cache[require.resolve('../src/binaries.cjs')];
  return require('../src/binaries.cjs');
}

test('the Tool Belt\'s shared copy wins, on the command line and in the packaged app', () => {
  const shared = path.join(root, 'shared');
  const ffmpeg = stub(shared, 'ffmpeg');
  const ffprobe = stub(shared, 'ffprobe');
  process.env.JUST_SHARED_FFMPEG = shared;
  process.env.JUSTSORT_FFMPEG = stub(path.join(root, 'named'), 'ffmpeg');
  const cli = fresh();
  assert.equal(cli.program('ffmpeg'), ffmpeg);
  assert.equal(cli.program('ffprobe'), ffprobe);
  const packed = fresh();
  packed.inApp(true);
  assert.equal(packed.program('ffmpeg'), ffmpeg);
  assert.equal(packed.forApp('ffprobe', true), ffprobe);
});

test('the command line runs what JUSTSORT_FFMPEG names, else leaves the name to the PATH', () => {
  const cli = fresh();
  assert.equal(cli.program('ffmpeg'), 'ffmpeg');
  process.env.JUSTSORT_FFPROBE = path.join(root, 'mine', 'ffprobe');
  assert.equal(cli.program('ffprobe'), process.env.JUSTSORT_FFPROBE);
});

test('the packaged app never takes ffmpeg or ffprobe from the PATH or the environment', () => {
  const dir = path.join(root, 'on-path');
  process.env.PATH = dir + path.delimiter + saved.PATH;
  const onPath = [stub(dir, 'ffmpeg'), stub(dir, 'ffprobe')];
  process.env.JUSTSORT_FFMPEG = onPath[0];
  process.env.JUSTSORT_FFPROBE = onPath[1];
  const packed = fresh();
  packed.inApp(true);
  for (const name of ['ffmpeg', 'ffprobe']) {
    // A checkout that has fetched its own copy finds that one; never the PATH's, never a bare name.
    const got = packed.program(name);
    assert.ok(got === null || got.startsWith(path.join(__dirname, '..', 'vendor')), `${name}: ${got}`);
  }
});
