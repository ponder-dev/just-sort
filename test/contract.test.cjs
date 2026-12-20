'use strict';

/* The command-line contract every Just tool keeps (answers first, JSON lines, describe, exit codes, signals). node test/contract.test.cjs */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const fx = require('./fixtures.cjs');
const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');
const root = fx.tempDir('contract');
after(() => fs.rmSync(root, { recursive: true, force: true }));
const env = { ...process.env, JUSTSORT_DATA: path.join(root, 'data'), JUSTSORT_TRASH_DIR: path.join(root, 'bin') };

function run(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env, timeout: 30000 });
  const lines = args.includes('--json') ? r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { ...r, lines };
}

test('--help, --version and --describe answer first, wherever they sit, and do no work', () => {
  for (const flag of ['--help', '-h', '--version', '-V', '--describe']) {
    for (const args of [['--bogus', flag], ['plan', 'missing', '--into', 'x', '--bogus', flag], ['apply', flag, 'nothing.json']]) {
      const before = fs.readdirSync(root).sort();
      const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', timeout: 5000, env, stdio: ['pipe', 'pipe', 'pipe'] });
      assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
      assert.deepEqual(fs.readdirSync(root).sort(), before);
    }
  }
});

test('--describe is the described contract: every verb, option, exit code and guarantee', () => {
  const d = JSON.parse(run(['--describe']).stdout);
  assert.equal(d.schema, 'ponderdev.cli-describe/1');
  assert.equal(d.name, 'justsort');
  assert.equal(d.network, false);
  assert.equal(d.version, require('../package.json').version);
  const verbs = d.arguments.find((a) => a.name === 'verb').values;
  assert.deepEqual(verbs, ['scan', 'plan', 'apply', 'undo', 'logs', 'keep', 'buckets', 'sort', 'inside']);
  for (const flag of ['--into', '--by', '--dry-run', '--json', '--near', '--describe']) assert.ok(d.options.some((o) => o.flags.includes(flag)), flag);
  assert.deepEqual(d.exitCodes.map((e) => e.code), [0, 1, 2, 3, 129, 130, 143]);
  for (const code of ['usage', 'bad-plan', 'nothing-to-sort', 'nothing-to-undo', 'cancelled', 'read-only', 'verify-failed', 'conflict']) assert.ok(d.result.errors[code], code);
  assert.ok(d.guarantees.length >= 8);
});

test('--help documents every option the parser knows, and --version is the package version', () => {
  const help = run(['--help']).stdout;
  const { OPTIONS } = require('../src/cli.cjs');
  for (const o of OPTIONS) assert.ok(help.includes(o.flags[o.flags.length - 1]), o.flags.join(' '));
  assert.equal(run(['--version']).stdout.trim(), require('../package.json').version);
});

test('with --json stdout is JSON lines and nothing else, ending in done, for success and for every failure', () => {
  const s = path.join(root, 'pile');
  fx.put(s, 'IMG_20190101_000000.jpg', 'x');
  for (const args of [['scan', s], ['plan', s, '--into', path.join(root, 'o'), '-o', path.join(root, 'p.json')], ['apply', path.join(root, 'p.json'), '--dry-run'], ['scan', 'nothing-here'], ['nonsense'], [], ['undo'], ['apply', path.join(root, 'p.json'), '--bogus']]) {
    const r = run([...args, '--json']);
    assert.ok(r.lines.length >= 1, args.join(' '));
    assert.equal(r.lines[r.lines.length - 1].type, 'done', args.join(' '));
    assert.equal(r.lines[r.lines.length - 1].exit, r.status);
    for (const l of r.lines) assert.ok(['result', 'error', 'done', 'progress'].includes(l.type));
    if (r.status !== 0) assert.ok(r.lines.some((l) => l.type === 'error'));
  }
});

test('--progress puts progress on stderr as JSON lines, never on stdout', () => {
  const s = path.join(root, 'prog');
  for (let i = 0; i < 60; i++) fx.put(s, `IMG_20190101_0000${String(i).padStart(2, '0')}.jpg`, `n${i}`);
  const r = run(['plan', s, '--into', path.join(root, 'prog-out'), '-o', path.join(root, 'prog.json'), '--json', '--progress']);
  assert.equal(r.status, 0);
  const progress = r.stderr.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(progress.length > 0);
  assert.ok(progress.every((l) => l.type === 'progress' && typeof l.percent === 'number' && l.stage));
});

test('a file named with a leading dash is reachable after --', () => {
  const s = path.join(root, 'dash');
  fx.put(s, '-odd.jpg', 'x');
  const r = run(['scan', '--json', '--', path.join(s)]);
  assert.equal(r.status, 0);
});

test('Ctrl-C stops an apply between files, exits 130, and leaves a log that undoes', { skip: process.platform === 'win32' && 'Windows ends a child at once on a signal, so there is nothing to catch' }, async () => {
  const s = path.join(root, 'big');
  for (let i = 0; i < 1500; i++) fx.put(s, `IMG_2019${String(1 + (i % 12)).padStart(2, '0')}01_000000-${i}.jpg`, `file ${i}`);
  const pf = path.join(root, 'big.json');
  assert.equal(run(['plan', s, '--into', path.join(root, 'big-out'), '-o', pf]).status, 0);
  const child = spawn(process.execPath, [CLI, 'apply', pf, '--json'], { cwd: root, env });
  let out = '';
  child.stdout.on('data', (b) => { out += b; });
  // Listen for the end before waiting: on a fast machine the whole job can finish during the wait below.
  const closed = new Promise((r) => child.on('close', r));
  // Only once the program has started and is writing, so its signal handler is in place (a slow start must not fail this).
  for (let waited = 0; !out && waited < 20000; waited += 20) await new Promise((r) => setTimeout(r, 20));
  if (child.exitCode === null) child.kill('SIGINT');
  const code = await closed;
  const lines = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines[lines.length - 1].type, 'done');
  if (code === 130) {
    assert.equal(lines.find((l) => l.type === 'error').code, 'cancelled');
    const u = run(['undo', '--json']);
    assert.equal(u.status, 0, u.stderr);
    assert.equal(fs.readdirSync(s).length, 1500);
  } else {
    // The machine finished the whole job before the signal landed: then it must have been a clean finish.
    assert.equal(code, 0);
  }
});
