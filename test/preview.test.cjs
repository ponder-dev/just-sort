'use strict';

/* What the window shows for a file of any kind: one call, one answer per kind, with generated fixtures. node test/preview.test.cjs */

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const engine = require('../src/engine.cjs');
const fx = require('./fixtures.cjs');

const root = fx.tempDir('preview');
after(() => fs.rmSync(root, { recursive: true, force: true }));
const cacheDir = path.join(root, 'cache');
const opts = (extra = {}) => ({ cacheDir, toUrl: (p) => `test://${p}`, ...extra });
const unurl = (u) => u.replace(/^test:\/\//, '');

const ffmpeg = engine.findFfmpeg();
const needFfmpeg = ffmpeg ? {} : { skip: 'ffmpeg is not installed here' };
const mac = process.platform === 'darwin';

function make(args, out) {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args, out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return out;
}

/** A minimal PDF with n pages, each saying its number. */
function pdf(n) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>'];
  const kids = [];
  for (let i = 0; i < n; i++) kids.push(`${3 + i * 2} 0 R`);
  objs.push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${n} >>`);
  for (let i = 0; i < n; i++) {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>`);
    const show = 'T' + 'j';   // the PDF operator that draws a string
    const text = `BT /F1 ${24 + i * 20} Tf 20 100 Td (Page ${i + 1}) ${show} ET`;
    objs.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return out;
}

/** A zip with the given files, deflated or stored (enough for a minimal .docx). */
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text, deflate] of entries) {
    const raw = Buffer.from(text);
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const nm = Buffer.from(name);
    const crc = zlib.crc32(raw);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(deflate ? 8 : 0, 8);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(nm.length, 26);
    const entry = Buffer.concat([head, nm, data]);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(deflate ? 8 : 0, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(nm.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nm]));
    locals.push(entry);
    offset += entry.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const docx = () => zip([
  ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>', false],
  ['_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>', false],
  ['word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Dear guests &amp; friends</w:t></w:r></w:p><w:p><w:r><w:t>The party is on Friday</w:t></w:r></w:p></w:body></w:document>', true],
]);

const jpegMagic = (file) => fs.readFileSync(file).subarray(0, 2).equals(Buffer.from([0xff, 0xd8]));
const md5 = (file) => crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex');

test('a photo: a small picture of it, cached, and an address the caller chose', needFfmpeg, async () => {
  const jpg = make(['-f', 'lavfi', '-i', 'testsrc=size=1280x960:rate=1', '-frames:v', '1'], path.join(root, 'photo.jpg'));
  const p = await engine.preview(jpg, opts({ size: 320 }));
  assert.equal(p.how, 'image');
  assert.equal(p.kind, 'image');
  assert.equal(p.name, 'photo.jpg');
  assert.equal(p.bytes, fs.statSync(jpg).size);
  assert.match(p.url, /^test:\/\//);
  const made = unurl(p.url);
  assert.ok(made.startsWith(cacheDir), 'the picture is made in the cache, never beside the photo');
  assert.ok(jpegMagic(made));
  assert.ok(fs.statSync(made).size < fs.statSync(jpg).size * 2);
  const when = fs.statSync(made).mtimeMs;
  const again = await engine.preview(jpg, opts({ size: 320 }));
  assert.equal(again.url, p.url);
  assert.equal(fs.statSync(made).mtimeMs, when, 'the second ask is free');
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith('photo')), ['photo.jpg']);
});

test('a gif is shown as it is, and without ffmpeg a photo is still shown', async () => {
  const gif = fx.put(root, 'anim.gif', Buffer.from('GIF89a'));
  assert.equal((await engine.preview(gif, opts())).url, `test://${gif}`);
  if (!ffmpeg) return;
  const jpg = make(['-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=1', '-frames:v', '1'], path.join(root, 'small.jpg'));
  const p = await engine.preview(jpg, opts({ ffmpeg: path.join(root, 'no-ffmpeg-here'), platform: 'linux' }));
  assert.equal(p.how, 'image', 'a picture a browser can show is shown as it is');
  assert.equal(p.url, `test://${jpg}`);
});

test('a video: a still from its first seconds, and an address to play it', needFfmpeg, async () => {
  const mp4 = make(['-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-f', 'lavfi', '-i', 'sine=duration=2', '-shortest', '-pix_fmt', 'yuv420p'], path.join(root, 'clip.mp4'));
  const p = await engine.preview(mp4, opts());
  assert.equal(p.how, 'still');
  assert.equal(p.kind, 'video');
  assert.equal(p.playUrl, `test://${mp4}`);
  assert.ok(jpegMagic(unurl(p.url)));
  // No ffmpeg: no still (on a computer with no other way), but it still plays.
  const bare = await engine.preview(mp4, opts({ ffmpeg: path.join(root, 'no-ffmpeg-here'), platform: 'linux', cacheDir: path.join(root, 'cache2') }));
  assert.equal(bare.how, 'card');
  assert.equal(bare.playUrl, `test://${mp4}`);
  assert.ok(bare.note);
});

test('a sound: a waveform of peaks from 0 to 1, how long it is, and an address to play it', needFfmpeg, async () => {
  const wav = make(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3'], path.join(root, 'tone.wav'));
  const p = await engine.preview(wav, opts());
  assert.equal(p.how, 'waveform');
  assert.equal(p.kind, 'audio');
  assert.ok(Array.isArray(p.peaks) && p.peaks.length >= 20 && p.peaks.length <= 120);
  assert.ok(p.peaks.every((v) => v >= 0 && v <= 1));
  assert.equal(Math.max(...p.peaks), 1, 'normalised to the loudest');
  assert.ok(Math.abs(p.seconds - 3) < 0.3, `about 3 seconds, got ${p.seconds}`);
  assert.equal(p.playUrl, `test://${wav}`);
  assert.ok(fs.readdirSync(cacheDir).some((n) => n.endsWith('.json')), 'the peaks are cached');
  const silent = make(['-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '1'], path.join(root, 'quiet.wav'));
  const q = await engine.preview(silent, opts());
  assert.equal(q.how, 'waveform');
  assert.ok(q.peaks.every((v) => v === 0));
  const bare = await engine.preview(wav, opts({ ffmpeg: path.join(root, 'no-ffmpeg-here') }));
  assert.equal(bare.how, 'card');
  assert.equal(bare.playUrl, `test://${wav}`);
  assert.match(bare.note, /ffmpeg/);
});

test('a PDF: the first page as a picture, the number of pages, and any page asked for', async () => {
  const one = fx.put(root, 'one.pdf', pdf(1));
  const two = fx.put(root, 'two.pdf', pdf(2));
  const a = await engine.preview(one, opts());
  if (mac) {
    assert.equal(a.how, 'pdf');
    assert.equal(a.pages, 1);
    assert.equal(a.page, 1);
    assert.equal(a.canPage, false);
    assert.ok(fs.statSync(unurl(a.url)).size > 0);
    const p1 = await engine.preview(two, opts());
    const p2 = await engine.preview(two, opts({ page: 2 }));
    assert.equal(p1.pages, 2);
    assert.equal(p1.canPage, true);
    assert.equal(p2.page, 2);
    assert.notEqual(md5(unurl(p1.url)), md5(unurl(p2.url)), 'page 2 is a different picture');
    const past = await engine.preview(two, opts({ page: 99 }));
    assert.equal(past.page, 2, 'a page past the end is the last page');
  } else {
    // Where nothing can draw a PDF, its first words are shown instead (the next test).
    assert.ok(['pdf', 'text', 'card'].includes(a.how), 'a PDF shows as a picture, its words, or a card: ' + a.how);
  }
});

test('a PDF where nothing can draw it: its first words as text, and the page count', async () => {
  const two = fx.put(root, 'two-again.pdf', pdf(2));
  const p = await engine.preview(two, opts({ platform: 'linux', cacheDir: path.join(root, 'cache3') }));
  const hasPdftoppm = spawnSync('pdftoppm', ['-v']).status === 0 || spawnSync('pdftoppm', ['-v']).status === 99;
  if (!hasPdftoppm) {
    assert.equal(p.how, 'text');
    assert.equal(p.kind, 'document');
    assert.match(p.text, /Page 1/);
    assert.equal(p.url, null);
    assert.equal(p.canPage, false);
  }
  assert.equal(p.pages, 2, 'counted from the file itself');
  assert.equal(p.name, 'two-again.pdf');
});

test('a PDF with compressed text is read too, and one with nothing readable is a card', async () => {
  const [big, small] = ['T' + 'J', 'T' + 'j'];
  const text = `BT /F1 12 Tf 20 100 Td [(Quarterly ) -20 (report)] ${big} 0 -14 Td (Total: \\(draft\\)) ${small} ET`;
  const body = zlib.deflateSync(Buffer.from(text));
  const raw = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Length ' + body.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'), body, Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')]);
  const f = fx.put(root, 'packed.pdf', raw);
  const p = await engine.preview(f, opts({ platform: 'linux', cacheDir: path.join(root, 'cache3b') }));
  const hasPdftoppm = spawnSync('pdftoppm', ['-v']).status === 0 || spawnSync('pdftoppm', ['-v']).status === 99;
  if (!hasPdftoppm) {
    assert.equal(p.how, 'text');
    assert.match(p.text, /Quarterly report\nTotal: \(draft\)/);
  }
  const empty = fx.put(root, 'blank.pdf', '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
  const e = await engine.preview(empty, opts({ platform: 'linux', cacheDir: path.join(root, 'cache3c') }));
  if (!hasPdftoppm) { assert.equal(e.how, 'card'); assert.ok(e.note); }
});

test('a spreadsheet and a slide deck show their first words; a table of values keeps its rows', async () => {
  const sheet = zip([['xl/sharedStrings.xml', '<?xml version="1.0"?><sst><si><t>Name</t></si><si><t>Amount</t></si><si><t>Rent</t></si></sst>', true]]);
  const x = await engine.preview(fx.put(root, 'budget.xlsx', sheet), opts({ platform: 'linux', cacheDir: path.join(root, 'cache9') }));
  assert.equal(x.how, 'text');
  assert.match(x.text, /^Name\nAmount\nRent/);
  const deck = zip([['ppt/slides/slide1.xml', '<?xml version="1.0"?><p:sld><a:p><a:r><a:t>Summer plans</a:t></a:r></a:p><a:p><a:r><a:t>Ferry at nine</a:t></a:r></a:p></p:sld>', true]]);
  const d = await engine.preview(fx.put(root, 'talk.pptx', deck), opts({ platform: 'linux', cacheDir: path.join(root, 'cache10') }));
  assert.equal(d.how, 'text');
  assert.match(d.text, /^Summer plans\nFerry at nine/);
  const csv = await engine.preview(fx.put(root, 'rows.csv', 'name,amount\n"Smith, J",12\nLee,7\n'), opts());
  assert.equal(csv.how, 'text');
  assert.match(csv.text, /^name,amount\n"Smith, J",12/);
});

test('a text file: its first lines; a long one is cut', async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
  const txt = fx.put(root, 'notes.txt', lines);
  const p = await engine.preview(txt, opts());
  assert.equal(p.how, 'text');
  assert.equal(p.kind, 'text');
  assert.match(p.text, /^line 1\nline 2/);
  assert.equal(p.text.split('\n').length, 40);
  const odd = fx.put(root, 'settings.conf', 'key = value\nother = 2\n');
  assert.equal((await engine.preview(odd, opts())).how, 'text', 'a text file with a name we do not know is still read as text');
});

test('a Word document: the system\'s picture of it where there is one, else its first lines', async () => {
  const doc = fx.put(root, 'invite.docx', docx());
  const bare = await engine.preview(doc, opts({ platform: 'linux', cacheDir: path.join(root, 'cache4') }));
  assert.equal(bare.how, 'text');
  assert.equal(bare.kind, 'document');
  assert.match(bare.text, /^Dear guests & friends\nThe party is on Friday/);
  // Windows: the shell's thumbnail comes from the window (Electron), not from Node.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  let asked = null;
  const win = await engine.preview(doc, opts({ platform: 'win32', cacheDir: path.join(root, 'cache5'), nativeThumbnail: async (f, size) => { asked = { f, size }; return png; } }));
  assert.equal(win.how, 'still');
  assert.equal(asked.f, doc);
  assert.ok(fs.readFileSync(unurl(win.url)).equals(png));
  // Windows without a thumbnailer (plain Node): the first lines, still better than nothing.
  const plain = await engine.preview(doc, opts({ platform: 'win32', cacheDir: path.join(root, 'cache6') }));
  assert.equal(plain.how, 'text');
  if (mac) {
    const q = await engine.preview(doc, opts({ cacheDir: path.join(root, 'cache7') }));
    assert.ok(['still', 'text'].includes(q.how), 'Quick Look on a Mac');
    if (q.how === 'still') assert.ok(fs.statSync(unurl(q.url)).size > 0);
  }
});

test('a document with no way to be shown, and anything else: a clear card with its kind, name and size', async () => {
  const xls = fx.put(root, 'sheet.xlsx', Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0]));
  const x = await engine.preview(xls, opts({ platform: 'linux', cacheDir: path.join(root, 'cache8') }));
  assert.equal(x.how, 'card');
  assert.equal(x.kind, 'document');
  assert.equal(x.bytes, 8);
  assert.ok(x.note);
  const bin = fx.put(root, 'blob.bin', Buffer.from([0, 1, 2, 3, 255, 254, 0, 0, 9]));
  const b = await engine.preview(bin, opts());
  assert.equal(b.how, 'card');
  assert.equal(b.kind, 'other');
  assert.equal(b.name, 'blob.bin');
  assert.equal(b.bytes, 9);
  assert.equal(b.url, null);
  assert.equal(b.playUrl, null);
});

test('preview of a file that is gone or is a folder says so; a broken file is a card, not an error', async () => {
  await assert.rejects(engine.preview(path.join(root, 'nothing.jpg'), opts()), { code: 'missing' });
  await assert.rejects(engine.preview(root, opts()), { code: 'missing' });
  const broken = fx.put(root, 'broken.jpg', 'not a picture at all');
  const p = await engine.preview(broken, opts({ platform: 'linux', cacheDir: path.join(root, 'cache9') }));
  assert.ok(['image', 'card'].includes(p.how));
});

test('a session previews only the files its pass lists', async () => {
  const dir = path.join(root, 'pile');
  fx.put(dir, 'a.txt', 'hello there', '2015-03-03T10:00:00');
  const outside = fx.put(root, 'outside.txt', 'private');
  const session = engine.createSession({ dataDir: path.join(root, 'sdata'), cacheDir });
  await session.start([dir], { dest: path.join(root, 'sdest') });
  const p = await session.preview(path.join(dir, 'a.txt'), { toUrl: (f) => f });
  assert.equal(p.how, 'text');
  assert.equal(p.text, 'hello there');
  await assert.rejects(session.preview(outside), { code: 'not-waiting' });
  await assert.rejects(session.preview('/etc/hosts'), { code: 'not-waiting' });
});

test('clearing the cache removes only what was made there', async () => {
  const keep = fx.put(root, 'stays.txt', 'x');
  // Made here, so the test does not depend on an earlier test having needed ffmpeg.
  fx.put(cacheDir, 'made-by-a-preview.png', 'x');
  const n = engine.clearPreviewCache({ cacheDir });
  assert.ok(n > 0);
  assert.deepEqual(fs.readdirSync(cacheDir), []);
  assert.ok(fs.existsSync(keep));
});

/** A stand-in for ffmpeg that answers -version, and for any other call writes its arguments and a start and end line to a log. */
function fakeFfmpeg(name) {
  const bin = path.join(root, name);
  const log = `${bin}.log`;
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('-version')) { console.log('fake 1'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ at: 'start', args }) + '\\n');
setTimeout(() => { fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ at: 'end' }) + '\\n'); process.exit(1); }, 250);
`, { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}

test('ffmpeg is told to read local files only, and only a few run at once', { skip: process.platform === 'win32' }, async () => {
  const fake = fakeFfmpeg('fake-ffmpeg-a');
  const files = [];
  for (let i = 0; i < 8; i++) files.push(fx.put(root, `hostile${i}.mp4`, `not really a video ${i}`));
  await Promise.all(files.map((f, i) => engine.preview(f, opts({ ffmpeg: fake.bin, platform: 'linux', cacheDir: path.join(root, `cache-fake${i}`) }))));
  const wav = fx.put(root, 'hostile.wav', 'not really a sound');
  await engine.preview(wav, opts({ ffmpeg: fake.bin, platform: 'linux', cacheDir: path.join(root, 'cache-fake-wav') }));
  const calls = fake.calls();
  const starts = calls.filter((c) => c.at === 'start');
  assert.ok(starts.length >= 9, `ffmpeg was called for each file, got ${starts.length}`);
  for (const c of starts) {
    const i = c.args.indexOf('-i');
    assert.ok(i > 0, 'the call has an input');
    const w = c.args.indexOf('-protocol_whitelist');
    assert.ok(w >= 0 && w < i && c.args[w + 1] === 'file', `the whitelist comes before the input: ${c.args.join(' ')}`);
  }
  let open = 0;
  let most = 0;
  for (const c of calls) { open += c.at === 'start' ? 1 : -1; most = Math.max(most, open); }
  assert.ok(most <= 3, `at most 3 at once, saw ${most}`);
});

test('look-alike analysis and video dates also read local files only', { skip: process.platform === 'win32' }, () => {
  const fake = fakeFfmpeg('fake-ffmpeg-b');
  const pic = fx.put(root, 'near.jpg', 'x');
  engine.analyseImage(pic, { ffmpeg: fake.bin, ffprobe: fake.bin });
  const mkv = fx.put(root, 'film.mkv', 'x');
  require('../src/dates.cjs').readCamera(mkv, { ffprobe: fake.bin });
  const starts = fake.calls().filter((c) => c.at === 'start');
  assert.ok(starts.length >= 2);
  for (const c of starts) {
    const i = c.args.findIndex((a, k) => a === '-i' || k === c.args.length - 1);
    const w = c.args.indexOf('-protocol_whitelist');
    assert.ok(w >= 0 && w < i && c.args[w + 1] === 'file', c.args.join(' '));
  }
});

test('a picture that cannot be read is not shown as the system\'s file icon on a Mac', async () => {
  // On a Mac the system's thumbnail of a file it cannot read is a generic file icon, which would
  // look like a picture. A Mac reads every real picture through sips, so it is not asked there.
  const broken = fx.put(root, 'broken-mac.png', 'this is not a picture');
  const icon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  let asked = false;
  const r = await engine.preview(broken, opts({ platform: 'darwin', cacheDir: path.join(root, 'cache-mac-broken'), nativeThumbnail: async () => { asked = true; return icon; } }));
  assert.equal(asked, false, 'the system thumbnail was asked for a picture on a Mac');
  // The window is given the file itself, and says it cannot be shown when it does not load.
  assert.equal(r.url, `test://${broken}`, 'a picture that cannot be read was given another picture: ' + JSON.stringify(r));
});
