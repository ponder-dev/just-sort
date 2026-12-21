'use strict';

/* The window's small checks, run without a window: which paths count as chosen, which files are never opened, folders locked while files move. node test/guards.test.cjs */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const guards = require('../src/guards.cjs');
const fx = require('./fixtures.cjs');

const root = fx.tempDir('guards');
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** The check main.cjs makes, as it reads: what it would say for a path, given the set of real paths chosen. */
function verdict(allowed, p) {
  const real = guards.realOrNearest(p);
  return allowed.has(real) ? 'allowed' : 'not chosen';
}

test('a chosen file that was deleted, under a linked folder, still resolves to the path that was chosen', () => {
  const real = path.join(root, 'real');
  fs.mkdirSync(real);
  const link = path.join(root, 'link');
  fs.symlinkSync(real, link, 'dir');
  const file = path.join(real, 'photo.jpg');
  fs.writeFileSync(file, 'x');
  const allowed = new Set([fs.realpathSync(file)]);
  // chosen by way of the link, then deleted
  fs.rmSync(file);
  assert.equal(guards.realOrNearest(path.join(link, 'photo.jpg')), path.join(fs.realpathSync(real), 'photo.jpg'));
  assert.equal(verdict(allowed, path.join(link, 'photo.jpg')), 'allowed');
  assert.equal(verdict(allowed, file), 'allowed', 'and by its real path');
});

test('a file that was deleted along with its folder resolves through the nearest folder that is left', () => {
  const real = path.join(root, 'r2');
  fs.mkdirSync(path.join(real, 'a', 'b'), { recursive: true });
  const link = path.join(root, 'l2');
  fs.symlinkSync(real, link, 'dir');
  const file = path.join(real, 'a', 'b', 'x.png');
  fs.writeFileSync(file, 'x');
  const allowed = new Set([fs.realpathSync(file)]);
  fs.rmSync(path.join(real, 'a'), { recursive: true });
  assert.equal(verdict(allowed, path.join(link, 'a', 'b', 'x.png')), 'allowed');
});

test('a path that was never chosen is still refused, whether or not it exists, under a link or not', () => {
  const real = path.join(root, 'r3');
  fs.mkdirSync(real);
  const link = path.join(root, 'l3');
  fs.symlinkSync(real, link, 'dir');
  const chosen = path.join(real, 'mine.jpg');
  fs.writeFileSync(chosen, 'x');
  const other = path.join(real, 'other.jpg');
  fs.writeFileSync(other, 'x');
  const allowed = new Set([fs.realpathSync(chosen)]);
  assert.equal(verdict(allowed, other), 'not chosen');
  assert.equal(verdict(allowed, path.join(link, 'other.jpg')), 'not chosen');
  assert.equal(verdict(allowed, path.join(link, 'never-there.jpg')), 'not chosen');
  assert.equal(verdict(allowed, path.join(root, 'no', 'such', 'dir', 'mine.jpg')), 'not chosen');
  assert.equal(verdict(allowed, path.join(link, '..', 'r3', 'sub', '..', 'other.jpg')), 'not chosen');
});

test('a path with nothing that exists in it comes back resolved and unchanged', () => {
  const p = path.resolve('/definitely-not-here-1220/x/y.txt');
  assert.equal(guards.realOrNearest(p), p);
});

test('main.cjs asks the helper, so the message for a deleted chosen file is Cannot read', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  assert.match(main, /guards\.realOrNearest\(p\)/);
  assert.doesNotMatch(main, /allowed\.has\(path\.resolve\(p\)\)/);
});

test('files that start something or mount when opened are never opened, in any case', () => {
  const must = [
    'a.app', 'a.exe', 'a.bat', 'a.cmd', 'a.com', 'a.scr', 'a.msi', 'a.pif', 'a.scf', 'a.msc', 'a.appref-ms', 'a.iso', 'a.vhd', 'a.vhdx', 'a.img',
    'a.py', 'a.pyw', 'a.rb', 'a.pl', 'a.ps1', 'a.psm1', 'a.wsf', 'a.wsh', 'a.hta', 'a.cpl', 'a.reg', 'a.jar', 'a.application', 'a.gadget',
    'a.lnk', 'a.url', 'a.inf', 'a.settingcontent-ms', 'a.command', 'a.tool', 'a.sh', 'a.desktop', 'a.AppImage', 'a.run',
    'A.EXE', 'Setup.Py', 'x.ISO', 'x.VHDX', '/some/dir.app/../file.COMMAND', 'C:\\Users\\me\\a.PS1', 'a.exe.', 'a.exe . ',
  ];
  for (const f of must) assert.equal(guards.isRunnable(f), true, `${f} is never opened`);
});

test('what the window can show or the system opens safely is still opened', () => {
  for (const f of ['a.jpg', 'a.PNG', 'a.pdf', 'a.txt', 'a.mp4', 'a.mp3', 'a.docx', 'a.zip', 'exe', 'a.exe.txt', 'my.app notes.txt', 'pyfile', 'a.pyc.jpg', 'scripts/readme.md']) {
    assert.equal(guards.isRunnable(f), false, `${f} is opened`);
  }
});

test('folders are locked while files move, and free again once they have', () => {
  const msg = 'Files are being moved.';
  assert.throws(() => guards.notWhileRunning({ cancel() {} }, msg), { message: msg });
  assert.doesNotThrow(() => guards.notWhileRunning(null, msg));
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  for (const channel of ['sort-folder-make', 'sort-folder-rename', 'sort-folder-remove', 'sort-forget']) {
    const line = main.split('\n').find((l) => l.includes(`ipcMain.handle('${channel}'`));
    assert.ok(line && line.includes('notWhileMoving()'), `${channel} is locked while files move`);
  }
  assert.match(main, /const notWhileMoving = \(\) => guards\.notWhileRunning\(running,/);
});

test('a second long job is refused while one runs, so Stop still reaches the first', () => {
  const msg = 'Files are being moved.';
  const first = { cancel() {} };
  assert.equal(guards.startJob(null, () => first, msg), first);
  assert.throws(() => guards.startJob(first, () => ({ cancel() {} }), msg), { message: msg });
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  assert.doesNotMatch(main, /running = engine\.control\(\)/, 'every job starts through beginJob');
});

test('the media scheme answers an empty file, a range, and a range it cannot give', () => {
  // The old answer for an empty file asked for bytes 0 to -1, which a read stream refuses.
  assert.throws(() => fs.createReadStream(__filename, { start: 0, end: -1 }), { code: 'ERR_OUT_OF_RANGE' });
  assert.deepEqual(guards.mediaRange(0, null), { status: 200, start: 0, end: -1, length: 0, empty: true });
  assert.equal(guards.mediaRange(0, 'bytes=0-').status, 416, 'no range of an empty file can be given');
  assert.deepEqual(guards.mediaRange(10, null), { status: 200, start: 0, end: 9, length: 10, contentRange: null });
  assert.deepEqual(guards.mediaRange(10, 'bytes=2-4'), { status: 206, start: 2, end: 4, length: 3, contentRange: 'bytes 2-4/10' });
  assert.deepEqual(guards.mediaRange(10, 'bytes=-3'), { status: 206, start: 7, end: 9, length: 3, contentRange: 'bytes 7-9/10' });
  assert.equal(guards.mediaRange(10, 'bytes=10-').status, 416);
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  assert.match(main, /guards\.mediaRange\(/);
});

test('more of what Windows or a Mac would run or open with a handler is shown in its folder, not opened', () => {
  const more = [
    'a.chm', 'a.xll', 'a.wsc', 'a.cab', 'a.msu', 'a.diagcab', 'a.rdp', 'a.theme', 'a.themepack',
    'a.docm', 'a.xlsm', 'a.pptm', 'a.dotm', 'a.xltm', 'a.potm', 'a.xlam', 'a.ppam', 'a.xlsb', 'a.sldm',
    'a.slk', 'a.iqy', 'a.hlp', 'a.sys', 'a.ocx', 'a.bas', 'a.vb', 'a.ade', 'a.adp', 'a.mde',
    'a.dylib', 'a.saver', 'a.service', 'a.prefPane', 'a.osax', 'a.xpi', 'x\u202Egpj.CHM', 'a.exe::$DATA', 'a.rdp:Zone.Identifier:$DATA',
  ];
  for (const f of more) assert.equal(guards.isRunnable(f), true, `${f} is never opened`);
  for (const f of ['a.docx', 'a.xlsx', 'a.pptx', 'a.txt:note']) assert.equal(guards.isRunnable(f), false, `${f} is opened`);
});

test('a file with no extension that the system could run is not opened either', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'justsort-guards-'));
  try {
    const prog = path.join(dir, 'installer');
    fs.writeFileSync(prog, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    fs.chmodSync(prog, 0o755);
    const plain = path.join(dir, 'README');
    fs.writeFileSync(plain, 'words');
    assert.equal(guards.isRunnable(prog), true);
    assert.equal(guards.isRunnable(plain), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a colon in a name hides nothing: the whole name is tested as well as the name without a Windows stream', () => {
  for (const f of ['setup: v2.dmg', 'Invoice: 2024.app', 'notes: a.command', 'a.exe::$DATA', 'b.rdp:Zone.Identifier'])
    assert.equal(guards.isRunnable(f), true, `${f} is never opened`);
  assert.equal(guards.isRunnable('photo: day 1.jpg'), false, 'an ordinary photo with a colon still opens');
});
