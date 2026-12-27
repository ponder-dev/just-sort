'use strict';

/*
 * What the window shows for one file of any kind, behind one call:
 *
 *   engine.preview(file, { size, page, ffmpeg, cacheDir, toUrl, nativeThumbnail, platform })
 *
 * It returns { how, url, playUrl, pages, page, peaks, seconds, text, kind, ext,
 * name, bytes, path, note } where `how` says how to draw it:
 *
 *   image     a photo. `url` is a small picture of it (about `size` pixels), or
 *             the file itself when it is one the window can show as it is.
 *   still     a picture standing in for something else: a video's first
 *             frame, or the system's thumbnail of a document. `url`.
 *   waveform  audio. `peaks` (0 to 1, about 120 of them) draw the wave,
 *             `seconds` is how long it is, `playUrl` plays it.
 *   pdf       a page of a PDF as a picture: `url`, `page` (the one shown),
 *             `pages` (how many there are, or null if it could not be told).
 *   text      the first lines of the file, in `text`.
 *   card      nothing can be drawn: show the kind, name and size. `note` says
 *             in a plain sentence what was missing, when something was.
 *
 * `playUrl` is also given for a video, so the window can play it with sound
 * and scrub it. A video that cannot be drawn is still a card with a `playUrl`.
 *
 * Everything is made offline, from what the machine has: the bundled ffmpeg,
 * and the system's own tools (Quick Look and sips on a Mac, pdftoppm where it
 * is installed). Where there is nothing, the answer is a card, never an
 * error. Generated pictures are kept in `cacheDir` (default: the data folder's
 * `previews`), named by the file's path, size and modified time, so the next
 * ask is free. Nothing in it is ever written beside the pile's files.
 *
 * `toUrl(absolutePath)` turns a path into an address the page can load. The
 * window passes one that grants the file to its media scheme first; the
 * default is a file:// address. `nativeThumbnail(file, size)` is optional and
 * async: the window passes the system thumbnailer it has (Electron's
 * createThumbnailFromPath, which reaches the shell's thumbnails on Windows) and
 * it returns a Buffer (PNG or JPEG) or null.
 *
 * engine.cjs installs this on itself (see the end of that file).
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const binaries = require('./binaries.cjs');
const { graph } = require('./kit/picture.cjs');
const { pathToFileURL } = require('node:url');

const plan = require('./plan.js');
const dates = require('./dates.cjs');

const SHOWN_AS_IS = new Set(['gif', 'svg']); // animated or vector: the file itself is the best picture
const BROWSER_IMAGES = new Set(['jpg', 'jpeg', 'jfif', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif']);
const ZIPPED_TEXT = { docx: 'word/document.xml', odt: 'content.xml', xlsx: 'xl/sharedStrings.xml', pptx: 'ppt/slides/slide1.xml', odp: 'content.xml', ods: 'content.xml' };
const PEAKS = 120;
const PEAK_RATE = 4000; // samples a second the waveform is read at

module.exports = function install(engine) {
  const say = () => plan.words();

  /* ------------------------------------------------------------ helpers */

  /** Runs a program and says what came of it. Never throws; a program that is not there has status -1. */
  function run(cmd, args, { timeout = 30000, raw = false, onData = null } = {}) {
    return new Promise((resolve) => {
      const out = [];
      const err = [];
      let child;
      try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { resolve({ status: -1, stdout: '', stderr: '' }); return; }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeout);
      child.stdout.on('data', (d) => { if (onData) onData(d); else out.push(d); });
      child.stderr.on('data', (d) => { err.push(d); });
      child.on('error', () => { clearTimeout(timer); resolve({ status: -1, stdout: '', stderr: '' }); });
      child.on('close', (code) => {
        clearTimeout(timer);
        const stdout = Buffer.concat(out);
        resolve({ status: code, stdout: raw ? stdout : stdout.toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
      });
    });
  }

  /**
   * ffmpeg on a file the person chose: local files only, and at most FFMPEG_AT_ONCE at a time, so a folder of
   * hostile or huge files cannot start dozens of decoders at once.
   */
  const FFMPEG_AT_ONCE = 3;
  let ffmpegRunning = 0;
  const ffmpegWaiting = [];
  async function runFfmpeg(cmd, args, options) {
    if (ffmpegRunning >= FFMPEG_AT_ONCE) await new Promise((resolve) => ffmpegWaiting.push(resolve)); // the slot is handed over
    else ffmpegRunning++;
    try {
      return await run(cmd, binaries.localOnly(args), options);
    } finally {
      const next = ffmpegWaiting.shift();
      if (next) next(); else ffmpegRunning--;
    }
  }

  const found = new Map();
  /** Whether a program answers. Remembered, since the answer does not change while the app runs. */
  async function has(cmd, args) {
    const key = `${cmd} ${args.join(' ')}`;
    if (!found.has(key)) found.set(key, run(cmd, args, { timeout: 5000 }).then((r) => r.status === 0));
    return found.get(key);
  }

  function ffmpegOf(options) {
    const given = options.ffmpeg || binaries.program('ffmpeg');
    if (!given) return Promise.resolve(null);
    return has(given, ['-version']).then((ok) => (ok ? given : null));
  }

  function cacheFor(options) {
    const dir = options.cacheDir || path.join(engine.dataDir(), 'previews');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function keyOf(file, st, tag) {
    return crypto.createHash('sha1').update(`${path.resolve(file)}|${st.size}|${Math.round(st.mtimeMs)}|${tag}`).digest('hex').slice(0, 24);
  }

  const nonEmpty = (p) => { try { return fs.statSync(p).size > 0; } catch { return false; } };

  /* ------------------------------------------------- making a picture */

  /** Each maker takes (file, out, size, ctx) and returns true if `out` was written. */

  async function byFfmpeg(file, out, size, ctx, { seek = null } = {}) {
    if (!ctx.ffmpeg) return false;
    const args = ['-v', 'error', '-y'];
    if (seek !== null) args.push('-ss', String(seek));
    const scale = `scale='min(${size},iw)':-2`;
    // A phone's HEIC is a grid of tiles, which -vf cannot take: those are joined by kit/picture.cjs.
    const shown = seek === null && /\.hei[cf]$/i.test(file) ? engine.probePicture(file, binaries.program('ffprobe') || 'ffprobe') : null;
    if (shown && shown.stream.startsWith('g:')) args.push(...shown.input, '-frames:v', '1', '-filter_complex', graph(shown, 0, scale), '-q:v', '3', out);
    else args.push('-i', file, '-frames:v', '1', '-vf', scale, '-q:v', '3', out);
    const r = await runFfmpeg(ctx.ffmpeg, args, { timeout: 40000 });
    return r.status === 0 && nonEmpty(out);
  }

  async function bySips(file, out, size, ctx) {
    if (ctx.platform !== 'darwin') return false;
    const r = await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-Z', String(size), file, '--out', out], { timeout: 40000 });
    return r.status === 0 && nonEmpty(out);
  }

  /** Quick Look's picture of the file (a Mac). It is the first page of a PDF or document. */
  async function byQuickLook(file, out, size, ctx) {
    if (ctx.platform !== 'darwin') return false;
    const work = fs.mkdtempSync(path.join(ctx.cacheDir, 'ql-'));
    try {
      await run('/usr/bin/qlmanage', ['-t', '-s', String(size), '-o', work, file], { timeout: 40000 });
      const made = fs.readdirSync(work).find((n) => n.endsWith('.png'));
      if (!made) return false;
      fs.renameSync(path.join(work, made), out);
      return nonEmpty(out);
    } catch { return false; } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }

  /** The system's thumbnailer, when the window passed one (Windows and Mac, from Electron). */
  async function byNative(file, out, size, ctx) {
    if (typeof ctx.nativeThumbnail !== 'function') return false;
    try {
      const buf = await ctx.nativeThumbnail(file, size);
      if (!buf || !buf.length) return false;
      fs.writeFileSync(out, buf);
      return true;
    } catch { return false; }
  }

  /** The small picture a camera stored inside a photo. */
  async function byCamera(file, out) {
    try {
      const cam = dates.readCamera(file, { wantThumbnail: true });
      if (!cam.thumbnail || !cam.thumbnail.length) return false;
      fs.writeFileSync(out, cam.thumbnail);
      return true;
    } catch { return false; }
  }

  /** Tries the makers in order. Returns the cached picture path, or null. */
  async function picture(file, st, tag, size, ctx, makers, ext = 'jpg') {
    const out = path.join(ctx.cacheDir, `${keyOf(file, st, `${tag}${size}`)}.${ext}`);
    if (nonEmpty(out)) return out;
    for (const make of makers) {
      try { if (await make(file, out, size, ctx)) return out; } catch { /* the next one */ }
      try { fs.rmSync(out, { force: true }); } catch { /* nothing */ }
    }
    return null;
  }

  /* ------------------------------------------------------------- text */

  function textOf(file, limit = 8192) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(limit);
      const n = fs.readSync(fd, buf, 0, limit, 0);
      const slice = buf.subarray(0, n);
      if (!n || slice.includes(0)) return null;
      const text = slice.toString('utf8');
      // Mostly printable, or it is not text after all.
      // eslint-disable-next-line no-control-regex
      const odd = (text.match(/[\u0001-\u0008\u000e-\u001f�]/g) || []).length;
      if (odd > text.length * 0.02 + (n === limit ? 3 : 0)) return null;
      return text.split(/\r?\n/).slice(0, 40).join('\n').trim() || null;
    } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
  }

  /** One named file out of a zip (a Word document is one), or null. Reads the central directory; knows stored and deflated. */
  function unzipOne(file, wanted, maxBytes = 2 * 1024 * 1024) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, 65557));
      fs.readSync(fd, tail, 0, tail.length, size - tail.length);
      let at = -1;
      for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { at = i; break; }
      if (at < 0) return null;
      const count = tail.readUInt16LE(at + 10);
      const dirSize = tail.readUInt32LE(at + 12);
      const dirAt = tail.readUInt32LE(at + 16);
      if (dirAt + dirSize > size || dirSize > 8 * 1024 * 1024) return null;
      const dir = Buffer.alloc(dirSize);
      fs.readSync(fd, dir, 0, dirSize, dirAt);
      let p = 0;
      for (let i = 0; i < count && p + 46 <= dir.length; i++) {
        if (dir.readUInt32LE(p) !== 0x02014b50) return null;
        const method = dir.readUInt16LE(p + 10);
        const csize = dir.readUInt32LE(p + 20);
        const nameLen = dir.readUInt16LE(p + 28);
        const extraLen = dir.readUInt16LE(p + 30);
        const commentLen = dir.readUInt16LE(p + 32);
        const local = dir.readUInt32LE(p + 42);
        const name = dir.toString('utf8', p + 46, p + 46 + nameLen);
        if (name === wanted) {
          const head = Buffer.alloc(30);
          fs.readSync(fd, head, 0, 30, local);
          if (head.readUInt32LE(0) !== 0x04034b50) return null;
          const dataAt = local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
          const data = Buffer.alloc(Math.min(csize, 16 * 1024 * 1024));
          fs.readSync(fd, data, 0, data.length, dataAt);
          if (method === 0) return data.subarray(0, maxBytes);
          if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: maxBytes });
          return null;
        }
        p += 46 + nameLen + extraLen + commentLen;
      }
      return null;
    } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
  }

  function xmlToText(xml) {
    return xml
      .replace(/<\/(w:p|text:p|text:h|a:p|si)>/g, '\n')
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
      .split('\n').map((l) => l.trimEnd()).filter((l, i, all) => l || (all[i - 1] && all[i + 1] !== undefined)).slice(0, 40).join('\n').trim();
  }

  function zippedText(file, ext) {
    const data = unzipOne(file, ZIPPED_TEXT[ext]);
    return data ? xmlToText(data.toString('utf8')) || null : null;
  }

  /* -------------------------------------------------------------- PDF */

  const PDF_PAGE_JXA = `ObjC.import('PDFKit'); ObjC.import('AppKit');
function run(argv) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (!doc || doc.isNil()) return 'pages=0';
  const n = Number(doc.pageCount);
  if (!n) return 'pages=0';
  if (argv[2] === '-') return 'pages=' + n;
  const page = doc.pageAtIndex(Math.max(0, Math.min(n - 1, Number(argv[1]) - 1)));
  const b = page.boundsForBox(0);
  const s = Number(argv[3]) / Math.max(b.size.width, b.size.height, 1);
  const img = page.thumbnailOfSizeForBox($.NSMakeSize(b.size.width * s, b.size.height * s), 0);
  const rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
  const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  png.writeToFileAtomically(argv[2], true);
  return 'pages=' + n;
}`;

  /** Mac: PDFKit through the scripting bridge the system already has. Draws page N and counts the pages. */
  async function pdfByPdfKit(file, page, size, out, ctx) {
    if (ctx.platform !== 'darwin') return null;
    const script = path.join(ctx.cacheDir, 'pdf-page.js');
    if (!fs.existsSync(script) || fs.readFileSync(script, 'utf8') !== PDF_PAGE_JXA) fs.writeFileSync(script, PDF_PAGE_JXA);
    const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', script, file, String(page), out || '-', String(size)], { timeout: 40000 });
    const m = /pages=(\d+)/.exec(`${r.stdout}\n${r.stderr}`);
    if (!m) return null;
    return { pages: Number(m[1]) || null, drawn: !!out && nonEmpty(out) };
  }

  async function pdfPagesByInfo(file) {
    if (!(await has('pdfinfo', ['-v'])) && !(await has('pdfinfo', ['-h']))) return null;
    const r = await run('pdfinfo', [file], { timeout: 15000 });
    const m = /^Pages:\s+(\d+)/m.exec(r.stdout);
    return m ? Number(m[1]) : null;
  }

  /** A guess from the file's own text: the biggest /Count of a page tree. Right for most files, absent for some. */
  function pdfPagesByReading(file) {
    try {
      const st = fs.statSync(file);
      if (st.size > 60 * 1024 * 1024) return null;
      const text = fs.readFileSync(file).toString('latin1');
      let best = 0;
      for (const m of text.matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]*?\/Type\s*\/Pages\b/g)) best = Math.max(best, Number(m[1] || m[2]));
      if (best) return best;
      const single = (text.match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
      return single || null;
    } catch { return null; }
  }

  async function pdfByPdftoppm(file, page, size, out, ctx) {
    if (!(await has('pdftoppm', ['-v']))) return false;
    const stem = out.replace(/\.png$/, '');
    const r = await run('pdftoppm', ['-f', String(page), '-l', String(page), '-png', '-singlefile', '-scale-to', String(size), file, stem], { timeout: 40000 });
    return r.status === 0 && nonEmpty(`${stem}.png`);
  }

  /* The words of a PDF, read without drawing it: only for a computer that has no way to draw its page. */

  function pdfString(raw) {
    return raw.replace(/\\([nrtbf]|[0-7]{1,3}|\r?\n|.)/g, (_m, c) => {
      if (c === 'n' || c === 'r') return '\n';
      if (c === 't') return ' ';
      if (c === 'b' || c === 'f' || /^\r?\n$/.test(c)) return '';
      if (/^[0-7]+$/.test(c)) return String.fromCharCode(parseInt(c, 8) & 255);
      return c;
    });
  }

  /** The first lines of text a PDF shows, or null when its text is drawn in a way that cannot be read here (scanned pages, embedded fonts with their own codes). Reads at most 8 MB, never runs anything. */
  function pdfText(file) {
    let buf;
    try {
      const st = fs.statSync(file);
      const fd = fs.openSync(file, 'r');
      try { buf = Buffer.alloc(Math.min(st.size, 8 * 1024 * 1024)); fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    } catch { return null; }
    const text = buf.toString('latin1');
    const lines = [];
    let line = '';
    const flush = () => { const t = line.replace(/[ \t]+/g, ' ').trim(); if (t) lines.push(t); line = ''; };
    const show = (stream) => {
      const ops = /\[((?:\\.|[^\]\\])*)\]\s*T[J]|\(((?:\\.|[^\\)])*)\)\s*(?:T[j]|'|")|(T\*|ET|-?[\d.]+\s+-?[\d.]+\s+T[dD])/g;
      let m;
      while ((m = ops.exec(stream)) && lines.length < 40) {
        if (m[1] !== undefined) {
          for (const part of m[1].matchAll(/\(((?:\\.|[^\\)])*)\)|(-?[\d.]+)/g)) {
            if (part[1] !== undefined) line += pdfString(part[1]);
            else if (Number(part[2]) < -200) line += ' ';
          }
        } else if (m[2] !== undefined) line += pdfString(m[2]);
        else if (!/Td|TD/.test(m[3]) || Number(m[3].trim().split(/\s+/)[1]) !== 0) flush();
      }
      flush();
    };
    for (const m of text.matchAll(/<<((?:(?!>>\s*stream)[\s\S]){0,600}?)>>\s*stream\r?\n/g)) {
      if (lines.length >= 40) break;
      const dict = m[1];
      if (/\/Subtype\s*\/(Image|Form|Type1C|CIDFontType0C|OpenType)|\/Type\s*\/(XRef|ObjStm|Metadata|FontFile)|\/Length1/.test(dict)) continue;
      const from = m.index + m[0].length;
      const to = text.indexOf('endstream', from);
      if (to < 0) continue;
      let data = buf.subarray(from, to);
      if (/\/FlateDecode/.test(dict)) { try { data = zlib.inflateSync(data, { maxOutputLength: 2 * 1024 * 1024 }); } catch { continue; } } else if (/\/Filter/.test(dict)) continue;
      show(data.toString('latin1'));
    }
    // eslint-disable-next-line no-control-regex
    const clean = lines.map((l) => l.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')).filter((l) => /[\p{L}\p{N}]/u.test(l));
    const out = clean.slice(0, 40).join('\n').trim();
    return out.length >= 3 ? out : null;
  }

  async function previewPdf(file, st, base, ctx) {
    let pages = null;
    let wanted = Math.max(1, Math.floor(Number(ctx.page)) || 1);
    // The page asked for may not exist; once the count is known, it is clamped.
    const count = async () => {
      if (pages) return pages;
      const k = await pdfByPdfKit(file, 1, ctx.size, null, ctx);
      pages = (k && k.pages) || (await pdfPagesByInfo(file)) || pdfPagesByReading(file);
      return pages;
    };
    await count();
    if (pages && wanted > pages) wanted = pages;
    base.pages = pages;
    base.page = wanted;
    let shown = wanted;
    const out = path.join(ctx.cacheDir, `${keyOf(file, st, `pdf${wanted}-${ctx.size}`)}.png`);
    let url = nonEmpty(out) ? out : null;
    if (!url && ctx.platform === 'darwin') {
      const k = await pdfByPdfKit(file, wanted, ctx.size, out, ctx);
      if (k && k.drawn) url = out;
      if (k && k.pages) { pages = k.pages; base.pages = pages; }
    }
    if (!url && (await pdfByPdftoppm(file, wanted, ctx.size, out, ctx))) url = out;
    if (!url) {
      // Only the first page can be had from the system's thumbnailers.
      const first = await picture(file, st, `pdfq${ctx.size}`, ctx.size, ctx, [byQuickLook, byNative], 'png');
      if (first) { url = first; shown = 1; if (wanted !== 1) base.note = say().t('Only the first page can be shown on this computer.'); }
    }
    base.page = shown;
    base.canPage = !!(pages && pages > 1 && (shown === wanted));
    if (url) { base.how = 'pdf'; base.url = ctx.toUrl(url); return; }
    const words = pdfText(file);
    if (words) { base.how = 'text'; base.text = words; base.canPage = false; base.note = null; return; }
    base.how = 'card';
    base.note = say().t('This computer has no way to draw a PDF here, so only its name and size are shown.');
  }

  /* ------------------------------------------------------------ audio */

  /** About PEAKS loudness values (0 to 1), read with ffmpeg at a low rate, and the length in seconds. Cached. */
  async function waveform(file, st, ctx) {
    if (!ctx.ffmpeg) return null;
    const cache = path.join(ctx.cacheDir, `${keyOf(file, st, `peaks${PEAKS}`)}.json`);
    try { return JSON.parse(fs.readFileSync(cache, 'utf8')); } catch { /* make it */ }
    const blocks = [];
    let current = 0;
    let inBlock = 0;
    let samples = 0;
    let spare = null;
    const take = (chunk) => {
      let buf = spare ? Buffer.concat([spare, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      spare = usable < buf.length ? buf.subarray(usable) : null;
      buf = buf.subarray(0, usable);
      for (let i = 0; i < buf.length; i += 2) {
        const v = Math.abs(buf.readInt16LE(i));
        if (v > current) current = v;
        samples++;
        if (++inBlock === 400) { blocks.push(current); current = 0; inBlock = 0; } // 0.1 s blocks
      }
    };
    const r = await runFfmpeg(ctx.ffmpeg, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(PEAK_RATE), '-f', 's16le', '-'], { timeout: 120000, onData: take });
    if (r.status !== 0 || !samples) return null;
    if (inBlock) blocks.push(current);
    const peaks = [];
    const groups = Math.min(PEAKS, blocks.length);
    for (let g = 0; g < groups; g++) {
      const from = Math.floor((g * blocks.length) / groups);
      const to = Math.max(from + 1, Math.floor(((g + 1) * blocks.length) / groups));
      peaks.push(Math.max(...blocks.slice(from, to)));
    }
    const top = Math.max(...peaks, 1);
    const made = { peaks: peaks.map((v) => Math.round((v / top) * 100) / 100), seconds: Math.round((samples / PEAK_RATE) * 10) / 10 };
    try { fs.writeFileSync(cache, JSON.stringify(made)); } catch { /* not cached */ }
    return made;
  }

  /* -------------------------------------------------------------- the call */

  /**
   * Describes one file for the window. See the top of this file. `file` must
   * be an ordinary file. It never throws for a file it cannot draw: that is a
   * card. It throws `missing` only when the file is not there.
   */
  async function preview(file, options = {}) {
    let st;
    try { st = fs.statSync(file); } catch { throw Object.assign(new Error(say().t('That file is not there any more.')), { code: 'missing' }); }
    if (!st.isFile()) throw Object.assign(new Error(say().t('That is not an ordinary file.')), { code: 'missing' });
    const name = path.basename(file);
    const kind = plan.kindOf(name);
    const ext = plan.extOf(name);
    const platform = options.platform || process.platform;
    const size = Math.max(64, Math.min(2000, Math.floor(Number(options.size)) || 480));
    const ctx = {
      size, page: options.page, platform, cacheDir: cacheFor(options),
      ffmpeg: await ffmpegOf(options),
      toUrl: options.toUrl || ((p) => pathToFileURL(p).href),
      nativeThumbnail: options.nativeThumbnail,
    };
    const base = {
      how: 'card', kind, ext, name, bytes: st.size, path: file,
      url: null, playUrl: null, pages: null, page: null, canPage: false, peaks: null, seconds: null, text: null, note: null,
    };

    try {
      if (ext === 'pdf') {
        await previewPdf(file, st, base, ctx);
      } else if (kind === 'image') {
        let url = null;
        if (SHOWN_AS_IS.has(ext)) url = file;
        else {
          const makers = platform === 'darwin' ? [bySips, byFfmpeg, byCamera] : [byFfmpeg, byNative, byCamera];
          url = await picture(file, st, 'img', size, ctx, makers);
          if (!url && BROWSER_IMAGES.has(ext)) url = file;
          if (!url && platform === 'darwin') url = await picture(file, st, 'imgq', size, ctx, [byQuickLook]);
        }
        if (url) { base.how = 'image'; base.url = ctx.toUrl(url); } else base.note = say().t('This kind of picture cannot be drawn on this computer.');
      } else if (kind === 'video') {
        base.playUrl = ctx.toUrl(file);
        const makers = [(f, o, s, c) => byFfmpeg(f, o, s, c, { seek: 1 }), byFfmpeg, byQuickLook, byNative];
        const url = await picture(file, st, 'still', size, ctx, makers);
        if (url) { base.how = 'still'; base.url = ctx.toUrl(url); } else base.note = say().t('No picture of this video could be made, but it can still be played.');
      } else if (kind === 'audio') {
        base.playUrl = ctx.toUrl(file);
        const wave = await waveform(file, st, ctx);
        if (wave) { base.how = 'waveform'; base.peaks = wave.peaks; base.seconds = wave.seconds; } else base.note = ctx.ffmpeg ? say().t('This sound could not be read, but it can still be played.') : say().t('Drawing the sound needs ffmpeg, and none was found, but it can still be played.');
      } else if (kind === 'text') {
        const text = textOf(file);
        if (text) { base.how = 'text'; base.text = text; }
      } else {
        // A document or anything else. Quick Look or the shell's own picture first.
        let url = null;
        if (kind === 'document') url = await picture(file, st, 'doc', size, ctx, [byQuickLook, byNative], 'png');
        if (url) { base.how = 'still'; base.url = ctx.toUrl(url); } else {
          const text = ZIPPED_TEXT[ext] ? zippedText(file, ext) : (kind === 'other' || ext === 'rtf' ? textOf(file) : null);
          if (text) { base.how = 'text'; base.text = text; } else if (kind === 'document') base.note = say().t('This computer has no picture of this kind of document, so only its name and size are shown.');
        }
      }
    } catch (err) {
      base.how = 'card';
      base.url = null;
      base.note = say().t('This file could not be previewed.');
    }
    return base;
  }

  /** Empties the cache folder of generated pictures (only that folder's own files). */
  function clearPreviewCache(options = {}) {
    const dir = options.cacheDir || path.join(engine.dataDir(), 'previews');
    let n = 0;
    try { for (const e of fs.readdirSync(dir)) { try { fs.rmSync(path.join(dir, e), { recursive: true, force: true }); n++; } catch { /* in use */ } } } catch { /* none */ }
    return n;
  }

  return { preview, clearPreviewCache, unzipOne };
};
