'use strict';
process.env.KIT_NO_EXTERNAL = '1';   // never the person's real browser: the kit's guard records every external open instead
const { fitCheck } = require('../scripts/kit/window-test.cjs');   // before main: this is what puts the guard in

/*
 * BRIDGE, below, is the only per-tool part of this file. Everything else is
 * the shared conformance test and stays identical across the family, so a fix
 * found in one tool is a fix in all of them.
 *
 * Boots the real window offscreen and checks it renders.
 *
 *   env -u ELECTRON_RUN_AS_NODE electron test/window.test.cjs [screenshot.png]
 *
 * This layer exists for what nothing else catches, and every check below is
 * here because something got through without it: a policy that blocked its own
 * stylesheet, a preload that died silently because a sandboxed preload cannot
 * require a local file, a footer that quietly lost its credit, a window
 * background that drifted away from --bg and flashed the wrong color. It also
 * exercises the media scheme, because a protocol handler that will stream any
 * absolute path is a file read primitive dressed up as a convenience, and the
 * only proof it is not one is watching it refuse.
 */

const { app, BrowserWindow, session } = require('electron');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const fs = require('node:fs');
// Windows keeps a folder busy for a moment after a file in it closes: try again, and never let tidying end the test.
function tidy(p) { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { /* still in use */ } }

// Its own Electron profile for every run, removed on exit: a test that hangs
// cannot leave its language (localStorage) or anything else set for the next
// tool's test, and two runs at once never share a profile.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), path.basename(path.resolve(__dirname, '..')) + '-window-test-'));
app.setPath('userData', profile);
process.on('exit', () => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* left for the system's temp clean-up */ } });

// The real handlers and the real window options, so this checks the window
// main actually builds rather than one written here to make the test pass.
// Set before main is required, so main registers its handlers but leaves the
// window to this test.
process.env.JUST_TEST_NO_WINDOW = '1';
const main = require('../src/main.cjs');
if (!require('electron').shell.openExternal.kitGuard) throw new Error('shell.openExternal is not guarded, so a click in this test could open the real browser (KIT_NO_EXTERNAL and the kit guard in scripts/kit/window-test.cjs)');
const { dress } = require('../src/kit/window.cjs');
main.registerHandlers();

const ROOT = path.join(__dirname, '..');
const RENDERER = path.join(ROOT, 'src', 'renderer');
// The screenshot path is the first plain argument after this script. Not
// argv[2]: on a Linux runner a switch such as --no-sandbox goes before the
// script, which would make argv[2] this file and the screenshot land on it.
const self = process.argv.findIndex((a) => a.endsWith('window.test.cjs'));
const shot = process.argv.slice(self + 1).find((a) => !a.startsWith('-'));
const problems = [];

/* === THE ONE PER-TOOL PART ===============================================
 * Every key the renderer is allowed to expect, and nothing else is promised.
 * The first five are the standard set and are in every tool. Just Sort's own
 * follow.
 *
 * This is checked in both directions on purpose. A key here and not on the
 * bridge is a renderer calling something that does not exist. A key on the
 * bridge and not here is surface nobody decided to expose.
 * ====================================================================== */
const BRIDGE = [
  'openSite', 'openLicences', 'revealFile', 'admitDropped', 'fileUrl',
  'pickItems', 'pickFolder', 'pickTarget', 'lookAt', 'buildPlan', 'planView',
  'handState', 'describe', 'choose', 'unchoose', 'nearGroups', 'nearKeep',
  'bucketSets', 'bucketLoad', 'bucketSave', 'bucketDelete',
  'apply', 'logs', 'undo', 'cancel', 'onProgress',
  // Sorting by hand: the whole pile, a few files at a time, into the person's own folders.
  'sortStart', 'sortPass', 'sortLeave', 'sortGoto', 'sortFiles', 'sortPreview', 'sortOpen',
  'sortFolders', 'sortFolderMake', 'sortFolderAdd', 'sortFolderRename', 'sortFolderRemove',
  'sortSkip', 'sortUnskip', 'sortMove', 'sortReviewSkipped', 'sortParkSkipped', 'sortAgain', 'sortDatesInside', 'sortSetDatesInside',
  'sortUndoLast', 'sortUndoPass', 'sortUndoAll', 'sortSummary', 'sortForget',
  // Your place: carry on where the person left off, or start fresh.
  'placeFind', 'placeResume', 'placeForget',
  // The window's language (the kit's, kit/lang.cjs): main follows it, a wrong
  // translation opens the tool's own issue page, and a switch has main reload
  // the window, since a page cannot reload itself where navigation is refused.
  'language', 'translationMistake', 'openSibling', 'reloadWindow',
];
// 'turn' is an object ({ current, answer, onTurn }, kit/turn.cjs), not a function.
const BRIDGE_VALUES = ['version', 'folderButton', 'turn'];

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

/* --- checks that do not need a window ---------------------------------- */

function checkWindowOptions() {
  const opts = main.WINDOW_OPTIONS;
  const web = opts.webPreferences || {};
  // The page background is #12131a, and a window that does not match it
  // flashes the old color on launch and shows it around the content while
  // the window is being resized.
  if (String(opts.backgroundColor).toLowerCase() !== '#12131a') {
    problems.push(`window backgroundColor is ${opts.backgroundColor}, should be #12131a`);
  }
  if (web.contextIsolation !== true) problems.push('contextIsolation must be on');
  if (web.nodeIntegration) problems.push('nodeIntegration must be off');
  // The reason the media scheme exists at all. Turning this off to let a
  // local page read local files is not a shortcut, it is removing the wall.
  if (web.webSecurity === false) problems.push('webSecurity is disabled, which the media scheme exists to avoid');
  if (!web.preload) problems.push('no preload, so the page would have no bridge at all');
}

// The two halves of the same color, in two files, which is exactly how they
// came apart last time. Compared rather than assumed.
function checkBackgroundMatchesPalette() {
  // The palette is the kit's (kit/kit.css), not the tool's own stylesheet.
  const file = path.join(RENDERER, 'kit', 'kit.css');
  if (!fs.existsSync(file)) return problems.push('src/renderer/kit/kit.css is missing');
  const declared = (/--bg:\s*(#[0-9a-f]{3,8})/i.exec(fs.readFileSync(file, 'utf8')) || [])[1];
  if (!declared) return problems.push('kit.css does not declare --bg, so the house palette is not there');
  if (declared.toLowerCase() !== String(main.WINDOW_OPTIONS.backgroundColor).toLowerCase()) {
    problems.push(`--bg is ${declared} but the window opens ${main.WINDOW_OPTIONS.backgroundColor}, `
      + 'so the wrong color is painted before the page renders');
  }
}

function checkPolicy() {
  const file = path.join(RENDERER, 'index.html');
  if (!fs.existsSync(file)) return problems.push('src/renderer/index.html is missing');
  const html = fs.readFileSync(file, 'utf8');

  const meta = /<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/i.exec(html);
  if (!meta) return problems.push('index.html has no Content-Security-Policy');
  // Matched on the quote it opened with, because a policy is full of the
  // other kind: "default-src 'none'" would otherwise be read as "default-src".
  const policy = (/content=(["'])([\s\S]*?)\1/i.exec(meta[0]) || [])[2] || '';

  if (/script-src[^;]*unsafe-(inline|eval)/i.test(policy)) {
    problems.push('the policy allows inline or eval scripts, which defeats it');
  }
  // No unsafe-inline for styles either. Every visual state has to be a class
  // or a custom property, which is what keeps style attributes out.
  if (/style-src[^;]*unsafe-inline/i.test(policy)) {
    problems.push("the policy allows unsafe-inline styles, so a style attribute would work and the rule would rot");
  }
  // If the page shows local files through the scheme, the policy has to say
  // so or they silently never load.
  const media = /media-src([^;]*)/i.exec(policy) || /default-src([^;]*)/i.exec(policy);
  if (!media || !media[1].includes(`${main.MEDIA_SCHEME}:`)) {
    problems.push(`the policy does not allow ${main.MEDIA_SCHEME}:, so local files will not play. `
      + `Add "media-src 'self' ${main.MEDIA_SCHEME}:;" to the meta in index.html`);
  }

  if (!fs.existsSync(path.join(RENDERER, 'licenses.html'))) {
    problems.push('licenses.html is missing, so the licences window would open on nothing');
  }
}

/* --- the media scheme --------------------------------------------------- */

async function checkMediaScheme() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-test-'));
  const picked = path.join(dir, 'picked.mp4');
  fs.writeFileSync(picked, Buffer.from('0123456789'));
  const stranger = path.join(dir, 'not-picked.mp4');
  fs.writeFileSync(stranger, Buffer.from('secret'));

  try {
    // Only what was chosen is servable, and this is the one place that grants
    // it. Nothing else in the app may add to that set.
    main.allowMedia([picked]);

    const served = await session.defaultSession.fetch(main.mediaUrl(picked));
    if (served.status !== 200) problems.push(`a picked file was not served, got ${served.status}`);
    else if ((await served.text()) !== '0123456789') problems.push('the picked file came back wrong');

    const ranged = await session.defaultSession.fetch(main.mediaUrl(picked), {
      headers: { Range: 'bytes=2-5' },
    });
    if (ranged.status !== 206) problems.push(`byte ranges are not answered, got ${ranged.status}, so scrubbing would crawl`);
    else if ((await ranged.text()) !== '2345') problems.push('a byte range came back with the wrong bytes');

    // The refusals matter more than the successes. A path that was never
    // chosen, a file outside the working directory entirely, and the same
    // forbidden file reached through a traversal that normalises back to it.
    const forbidden = [
      stranger,
      '/etc/hosts',
      path.join(dir, '..', path.basename(dir), 'not-picked.mp4'),
    ];
    for (const file of forbidden) {
      const refused = await session.defaultSession.fetch(main.mediaUrl(file));
      if (refused.status !== 403 && refused.status !== 404) {
        problems.push(`the media scheme served ${file} with ${refused.status}, which makes it a file read primitive`);
      }
    }
  } catch (err) {
    problems.push('media scheme: ' + err.message);
  } finally {
    tidy(dir);
  }
}

/* --- the interface, driven the way a person drives it ------------------- */

const { dialog, shell } = require('electron');
const { spawnSync } = require('node:child_process');
const havePdf = process.platform === 'darwin' || spawnSync('pdftoppm', ['-v']).status === 0;
void dialog;

// Opening a file in its own app and showing it in its folder are recorded, never done.
const opened = [];
shell.openPath = async (f) => { opened.push(f); return ''; };
shell.showItemInFolder = (f) => { opened.push('folder:' + f); };

// A small real PNG (so Chromium can show it), different per seed.
function png(seed, bump = 0) {
  const zlib = require('node:zlib');
  const w = 24; const h = 24;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = (x * 10 + seed * 37) & 255; raw[o + 1] = (y * 10 + seed * 91) & 255; raw[o + 2] = (seed * 53) & 255;
    }
  }
  raw[1] = (raw[1] + bump) & 255;
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A minimal PDF with n pages, each saying its number. */
function pdf(n) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>'];
  const kids = [];
  for (let i = 0; i < n; i++) kids.push(`${3 + i * 2} 0 R`);
  objs.push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${n} >>`);
  for (let i = 0; i < n; i++) {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 280] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>`);
    const text = `BT /F1 ${24 + i * 20} Tf 20 140 Td (Page ${i + 1}) ${'T' + 'j'} ET`;
    objs.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out);
}

/**
 * A real mixed pile. The engine lists a pile by date, so the dates here say the order: the first page of
 * three is a video, a song and a PDF; the first nine add a text file, a file with no preview and four photos.
 */
function makePile(root) {
  const pile = path.join(root, 'Holiday pile');
  fs.mkdirSync(pile, { recursive: true });
  const ff = main.ffmpegPath();
  const at = (f, day) => { const d = new Date(`2020-01-${String(day).padStart(2, '0')}T10:00:00`); fs.utimesSync(path.join(pile, f), d, d); };
  const make = (args, out) => {
    const r = spawnSync(ff, ['-v', 'error', '-y', ...args, path.join(pile, out)], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('ffmpeg could not make ' + out + ': ' + r.stderr);
  };
  make(['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-shortest', '-pix_fmt', 'yuv420p'], 'clip.mp4');
  make(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=4'], 'song.mp3');
  fs.writeFileSync(path.join(pile, 'report.pdf'), pdf(3));
  fs.writeFileSync(path.join(pile, 'notes.txt'), 'shopping list\nholiday plans\nbook the ferry\n');
  fs.writeFileSync(path.join(pile, 'data.bin'), crypto.randomBytes(300));
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(pile, `photo${i}.png`), png(i));
  ['clip.mp4', 'song.mp3', 'report.pdf', 'notes.txt', 'data.bin', 'photo1.png', 'photo2.png', 'photo3.png', 'photo4.png', 'photo5.png', 'photo6.png'].forEach((f, i) => at(f, i + 1));
  return pile;
}

const tools = (win) => {
  const js = (code) => win.webContents.executeJavaScript(code);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // One look per call from outside the page: a loop inside it is lost when main reloads the window.
  const until = async (test, ms = 15000) => {
    for (let i = 0; i < ms / 100; i++) {
      try { if (await js(`(() => { try { return !!(${test}); } catch (e) { return false; } })()`)) return true; } catch (e) { /* page between loads */ }
      await wait(100);
    }
    return false;
  };
  const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
  const click = (sel) => js(`${q(sel)}.click()`);
  const key = (k) => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }))`);
  const screenIs = (name) => until(`document.getElementById('app').dataset.screen === ${JSON.stringify(name)}`);
  const modeIs = (name) => until(`document.getElementById('sorter').dataset.mode === ${JSON.stringify(name)}`);
  const tiles = () => js(`[...document.querySelectorAll('#stage .tile')].map((t) => ({ path: t.dataset.path, kind: t.dataset.kind, name: t.title }))`);
  const names = async () => (await tiles()).map((t) => t.name).join(',');
  return { js, wait, until, q, click, key, screenIs, modeIs, tiles, names };
};

async function checkTheWindow(win) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'justsort-window-')));
  process.env.JUSTSORT_DATA = path.join(base, 'app-data');
  process.env.JUSTSORT_TRASH_DIR = path.join(base, 'bin');
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  const { js, wait, until, q, click, key, screenIs, modeIs, tiles, names } = tools(win);
  const drop = async (paths) => {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.sendCommand('Input.dispatchDragEvent', { type, x: 360, y: 300, data: { items: [], files: paths, dragOperationsMask: 1 } });
    }
  };
  const seen = `const seen = (n) => !!n && !n.hidden && getComputedStyle(n).display !== 'none' && n.getClientRects().length > 0;`;
  const snap = async (name) => {
    if (!process.env.JUSTSORT_SHOTS) return;
    fs.mkdirSync(process.env.JUSTSORT_SHOTS, { recursive: true });
    await wait(300);
    fs.writeFileSync(path.join(process.env.JUSTSORT_SHOTS, name + '.png'), (await win.webContents.capturePage()).toPNG());
  };
  const sizes = [[main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.height], [main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.minHeight]];
  // The kit's measure at the opening size and at the smallest, on whatever is showing.
  const fit = async (label) => {
    await wait(250);
    for (const line of await fitCheck(win, sizes)) problems.push(`${label} ${line}`);
    if (!process.env.JUSTSORT_SHOTS) return;
    const [w0, h0] = win.getContentSize();
    try { for (const [w, h] of sizes) { win.setContentSize(w, h); await wait(300); await snap(`${label}-${w}x${h}`); } } finally { win.setContentSize(w0, h0); await wait(300); }
  };
  const need = (cond, what) => { if (!cond) problems.push(what); return cond; };
  const exists = (...p) => fs.existsSync(path.join(...p));

  try {
    // Before anything is in: the start screen and nothing else.
    const pkgVersion = require('../package.json').version;
    const versionLabel = /-/.test(pkgVersion) ? `${pkgVersion.split('-')[0]} (pre-release)` : pkgVersion;
    const first = await js(`(() => { ${seen} return {
      name: ${q('#start h1')}.firstChild.textContent, version: ${q('#start .k-version')}.textContent,
      say: ${q('#start .k-zone-say')}.textContent, choose: ${q('#choose-folder')}.textContent,
      zone: seen(${q('#start .k-zone')}), ready: seen(${q('#ready')}), sorter: seen(${q('#sorter')}), done: seen(${q('#done')}),
    }; })()`);
    need(first.name === 'Just Sort' && first.version === versionLabel, `the start screen's name and version are wrong: ${first.name} / ${first.version}`);
    need(first.zone && !first.ready && !first.sorter && !first.done, 'before anything is in, only the start screen should show: ' + JSON.stringify(first));
    need(/folder/.test(first.say) && first.choose === 'Choose a folder', `the start words are wrong: ${first.say} / ${first.choose}`);
    await fit('start');
    await snap('01-start');

    // ---- 1. Start with a ready card, by kind.
    const pile = makePile(base);
    const before = fs.readdirSync(pile).sort();
    await drop([pile]);
    need(await screenIs('ready'), 'a dropped pile did not reach the ready card');
    const ready = await js(`(() => ({ kinds: [...document.querySelectorAll('#kinds .kind')].map((k) => k.dataset.kind + ':' + k.querySelector(':scope > .mono').textContent), go: seen = (${q('#start-sorting')}.getClientRects().length > 0), say: ${q('#ready-say')}.textContent, file: ${q('#start .k-file-name')}.textContent }))()`);
    need(['image:6', 'video:1', 'audio:1', 'document:1', 'text:1', 'other:1'].every((k) => ready.kinds.includes(k)), 'the ready card should count the pile by kind: ' + ready.kinds.join());
    need(ready.go && ready.file === 'Holiday pile', 'the ready card should name the pile and offer Start sorting: ' + JSON.stringify(ready));
    need(JSON.stringify(fs.readdirSync(pile).sort()) === JSON.stringify(before), 'looking at the pile changed it');
    // The settings are on this screen, above Start sorting, both date choices off; there is no gear and no sheet.
    const onReady = await js(`(() => { ${seen} return { shown: seen(${q('#settings')}), above: ${q('#settings')}.getBoundingClientRect().bottom <= ${q('#start-sorting')}.getBoundingClientRect().top,
      by: ${q('#p-bydate [aria-pressed=true]')}.dataset.value, inside: ${q('#p-inside [aria-pressed=true]')}.dataset.value, copies: ${q('#p-copies [aria-pressed=true]')}.dataset.value,
      dest: ${q('#dest-path')}.textContent, gear: !!document.getElementById('open-prefs'), sheet: !!document.getElementById('prefs') }; })()`);
    need(onReady.shown && onReady.above, 'the settings should show on the ready screen, above Start sorting: ' + JSON.stringify(onReady));
    need(onReady.by === 'off' && onReady.inside === 'off' && onReady.copies === 'follow', 'the settings should start with both date choices off: ' + JSON.stringify(onReady));
    need(/Holiday pile sorted$/.test(onReady.dest) && !onReady.gear && !onReady.sheet, 'the ready screen should say where the folders go, and the gear and the sheet are gone: ' + JSON.stringify(onReady));
    await fit('ready');
    await snap('02-ready');

    // ---- 2. Three at a time, mixed kinds.
    await click('#start-sorting');
    need(await screenIs('sort') && await until(`document.querySelectorAll('#stage .tile').length === 3`), 'sorting did not open with three files');
    need((await tiles()).map((t) => t.kind).join() === 'video,audio,document', 'the first three should be a video, a song and a document: ' + (await tiles()).map((t) => t.kind).join());
    const head = await js(`({ left: ${q('#left-n')}.textContent, of: ${q('#left-of')}.textContent, per: ${q('#per [aria-pressed=true]')}.dataset.value, crumb: ${q('#crumb')}.hidden })`);
    need(head.left === '11 left' && head.of === 'of 11' && head.per === '3' && head.crumb, 'the sorting header is wrong: ' + JSON.stringify(head));
    await until(`document.querySelectorAll('#stage .tile img').length >= 2`);
    await fit('three');
    await snap('03-three');

    // ---- 3. Playing in the tiles: hover is muted, a click plays with sound, one at a time.
    const pics = await js(`(() => ({ vplay: !!${q('.tile[data-kind=video] .vplay')}, aplay: !!${q('.tile[data-kind=audio] .aplay')}, wave: document.querySelectorAll('.tile[data-kind=audio] .wave i').length, still: !!${q('.tile[data-kind=video] img')}, pdfImg: !!${q('.tile[data-kind=document] img')} }))()`);
    need(pics.vplay && pics.aplay && pics.wave > 5 && pics.still, 'a video and a song should show a play button, a still and a waveform: ' + JSON.stringify(pics));
    await js(`${q('.tile[data-kind=video] .pic')}.dispatchEvent(new MouseEvent('mouseenter'))`);
    need(await until(`!!${q('.tile[data-kind=video] video.hov')}`), 'a video did not play on hover');
    need(await js(`${q('.tile[data-kind=video] video.hov')}.muted === true && !${q('.tile[data-kind=video] video.hov')}.paused`), 'a video on hover should play muted');
    await js(`${q('.tile[data-kind=video] .pic')}.dispatchEvent(new MouseEvent('mouseleave'))`);
    need(await until(`!${q('.tile[data-kind=video] video.hov')}`), 'the hover preview stayed after the pointer left');
    await click('.tile[data-kind=video] .vplay');
    need(await until(`${q('.tile[data-kind=video] video.main')} && !${q('.tile[data-kind=video] video.main')}.paused && ${q('.tile[data-kind=video] video.main')}.currentTime > 0.2`, 8000), 'a click did not play the video in its tile');
    need(await js(`${q('.tile[data-kind=video] video.main')}.muted === false && !!${q('.tile[data-kind=video] .scrub')}`), 'a video playing in its tile should have sound and a thin scrub bar');
    await snap('04-playing');
    await click('.tile[data-kind=audio] .aplay');
    need(await until(`${q('.tile[data-kind=audio]')}.classList.contains('playing') && ${q('.tile[data-kind=video] video.main')}.paused`, 8000), 'playing a song did not stop the video: only one plays at a time');
    need(await js(`document.querySelectorAll('.tile.playing').length === 1 && !!${q('.tile[data-kind=audio] .scrub')}`), 'exactly one tile should be playing, with a scrub bar');
    // Scrubbing: a click on the bar moves the video.
    await click('.tile[data-kind=video] .vplay');
    await js(`(() => { const v = ${q('.tile[data-kind=video] video.main')}; const s = ${q('.tile[data-kind=video] .scrub')}; const r = s.getBoundingClientRect(); s.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width * 0.8, clientY: r.top + 2, pointerId: 1, bubbles: true })); })()`).catch(() => {});
    need(await until(`${q('.tile[data-kind=video] video.main')}.currentTime > 1.5`, 4000), 'the scrub bar did not move the video');
    await key('Escape');

    // ---- 4. Opening one big: video with sound and scrub.
    await js(`${q('.tile[data-kind=video]')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
    need(await modeIs('big') && await until(`!!${q('#big-body video')}`), 'a double click did not open the video big');
    need(await until(`!${q('#big-body video')}.paused`, 6000), 'the big video did not play');
    need(await js(`${q('#big-body video')}.muted === false && !!${q('#big-body .scrub')} && ${q('#big-name')}.textContent === 'clip.mp4'`), 'the big video needs sound, a scrub bar and its name');
    await snap('05-big-video');
    await fit('big-video');
    await key('Escape');
    need(await modeIs('stage') && await js(`${q('#big-body')}.children.length === 0`), 'Escape did not close the big view');
    // Space opens the picked one; music is a waveform and a play button.
    await click('.tile[data-kind=audio]');
    await js(`${q('.tile[data-kind=audio]')}.focus()`);   // Escape left the keyboard on the file that was open
    await key(' ');
    need(await modeIs('big') && await until(`!!${q('#big-body .audbig')}`), 'Space did not open the song big (focus: ' + await js(`(() => { const a = document.activeElement; return a.tagName + '#' + a.id + '.' + a.className; })()`) + ')');
    need(await until(`${q('#big-body .audbig .aplay')} && ${q('#big-body .audbig .wave i')} !== null`), 'the big song needs a play button and a waveform');
    await snap('06-big-music');
    await click('#big-back');
    need(await modeIs('stage'), 'Back did not close the big view');
    await click('.tile[data-kind=audio]');   // put the pick back
    // A document: page turning and zoom. Off a Mac it needs pdftoppm, which a bare runner lacks;
    // without it the app shows a card, which the next section checks for other kinds.
    if (havePdf) {
      await js(`${q('.tile[data-kind=document]')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      need(await modeIs('big') && await until(`!!${q('#zview img')}`), 'a double click did not open the document big');
      need(await until(`/Page 1 of 3/.test(${q('.zbar .mono')}.textContent)`), 'the document should say which page it is on: ' + await js(`${q('.zbar').textContent}`));
      need(await js(`!!${q('#page-next')} && ${q('#page-prev')}.disabled`), 'the document needs page arrows, Previous off on the first page');
      await snap('07-big-document');
      await click('#page-next');
      need(await until(`/Page 2 of 3/.test(${q('.zbar .mono')}.textContent)`), 'the next arrow did not turn the page');
      const z0 = await js(`${q('.zbar .zv')}.textContent`);
      await key('+');
      const z1 = await js(`${q('.zbar .zv')}.textContent`);
      need(z0 !== z1 && /%/.test(z1), `+ should zoom: ${z0} -> ${z1}`);
      await js(`${q('#zview')}.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }))`);
      const z2 = await js(`${q('.zbar .zv')}.textContent`);
      need(parseInt(z2, 10) > parseInt(z1, 10), `a pinch should zoom in: ${z1} -> ${z2}`);
      await js(`[...document.querySelectorAll('.zbar .zb')].find((b) => /Fit width/.test(b.textContent)).click()`);
      need(await js(`${q('.zbar .zv')}.textContent === '100%'`), 'Fit width should show 100%');
      await key('ArrowRight');
      need(await until(`/Page 3 of 3/.test(${q('.zbar .mono')}.textContent)`), 'the arrow key did not turn the page');
      await key('Escape');
      need(await modeIs('stage'), 'Escape did not leave the document');
    }
    // ---- 5. Nine at a time, mixed kinds, and a file with no preview.
    await js(`${q('#per [data-value="9"]')}.click()`);
    need(await until(`document.querySelectorAll('#stage .tile').length === 9 && !!document.querySelector('#stage .grid.nine')`), 'nine at a time did not show nine');
    need((await tiles()).map((t) => t.kind).join() === 'video,audio,document,text,other,image,image,image,image', 'the nine should be mixed: ' + (await tiles()).map((t) => t.kind).join());
    await until(`document.querySelectorAll('#stage .tile img').length >= 6`);
    await fit('nine');
    await snap('08-nine');
    await js(`${q('.tile[data-kind=text]')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
    need(await modeIs('big') && await until(`!!${q('#big-body .nopv')}`), 'a text file should open as a card');
    need(await js(`/book the ferry/.test(${q('.np-pre')}.textContent) && /notes\\.txt/.test(${q('.np-body h3')}.textContent)`), 'the text card should show the full name and the first lines');
    await key('Escape');
    await js(`${q('.tile[data-kind=other]')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
    need(await modeIs('big') && await until(`!!${q('#big-body .nopv')}`), 'a file with no preview should open as a card');
    const card = await js(`({ name: ${q('.np-body h3')}.textContent, facts: ${q('.np-body p')}.textContent, pre: !!${q('.np-pre')}, own: ${q('#open-own')}.textContent, ico: !!${q('.np-ico svg')} })`);
    need(card.name === 'data.bin' && /300 B/.test(card.facts) && /2020/.test(card.facts) && !card.pre && card.ico && /Open in its own app/.test(card.own), 'the no-preview card is wrong: ' + JSON.stringify(card));
    await snap('09-no-preview');
    await fit('card');
    await click('#open-own');
    need(await until(`true`) && await (async () => { await wait(300); return opened.some((o) => o.endsWith('data.bin')); })(), 'Open in its own app did not ask the system to open the file');
    await key('Escape');

    // ---- 6. A new folder, picking several, dragging.
    await click('.tile[data-kind=image]');
    await js(`document.querySelectorAll('#stage .tile[data-kind=image]')[1].click()`);
    need(await js(`document.querySelectorAll('#stage .tile.sel').length === 2`), 'clicking two tiles should pick two');
    await js(`document.querySelectorAll('#stage .tile[data-kind=image]')[3].dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }))`);
    need(await js(`document.querySelectorAll('#stage .tile.sel').length === 4`), 'shift-click should pick the run between: ' + await js(`document.querySelectorAll('#stage .tile.sel').length`));
    await click('#new-folder');
    need(await until(`!!${q('#new-folder-name')}`), 'New folder did not become a name field');
    await js(`(() => { const i = ${q('#new-folder-name')}; i.value = 'Dog'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    need(await until(`document.querySelectorAll('.fold:not(.skip):not(.new)').length === 1 && document.querySelectorAll('#stage .tile').length === 7`), 'a new folder named and entered should take the picked files');
    const folders = await js(`window.justsort.sortFolders()`);
    const dogDir = (folders[0] || {}).path;
    need(folders.length === 1 && folders[0].name === 'Dog' && folders[0].count === 4 && exists(dogDir, 'photo1.png') && exists(dogDir, 'photo4.png') && !exists(pile, 'photo1.png'), 'Dog should hold the four photos on disk: ' + JSON.stringify(folders));
    need(await js(`${q('.fold[data-folder] .key')}.textContent === '1'`), 'the first folder should be key 1');
    await snap('10-folder');
    // Dragging: the page's own drag, onto a folder.
    await click('.tile[data-kind=video]');
    await js(`document.querySelector('.tile[data-kind=audio]').click()`);
    await js(`(() => { const dt = new DataTransfer(); const t = document.querySelector('.tile[data-kind=audio]'); const f = document.querySelector('.fold[data-folder]');
      t.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      f.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      f.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); })()`);
    need(await until(`document.querySelectorAll('#stage .tile').length === 5`), 'dropping two picked files on a folder did not move them');
    need(exists(dogDir, 'clip.mp4') && exists(dogDir, 'song.mp3'), 'the dragged files did not land in the folder');
    // Take the last move back with Z.
    await key('z');
    need(await until(`document.querySelectorAll('#stage .tile').length === 7`) && exists(pile, 'clip.mp4') && !exists(dogDir, 'clip.mp4'), 'Z did not take the last move back');
    // The key 1 sends the first one.
    await key('1');
    need(await until(`document.querySelectorAll('#stage .tile').length === 6`), 'pressing 1 did not send the first file to the first folder');

    // ---- 7. While sorting, a quiet line says the place is saved as you go.
    const saved = await js(`(() => { ${seen} return { text: ${q('#s-saved')}.textContent, shown: seen(${q('#s-saved')}) }; })()`);
    need(saved.shown && saved.text === 'Your place is saved as you go.', 'sorting should say the place is saved as you go: ' + JSON.stringify(saved));
    await snap('11-saved');

    // ---- 8. Skip, and the end of a pass.
    await key('a'); await key('s');
    need(await until(`document.querySelector('#sorter').dataset.mode === 'end' || document.querySelectorAll('#stage .tile').length < 6`), 'skipping did not move on');
    for (let n = 0; n < 4 && !(await js(`document.getElementById('sorter').dataset.mode === 'end'`)); n++) { await key('a'); await key('s'); await wait(600); }
    need(await modeIs('end'), 'skipping everything should end the pass');
    await until(`document.querySelectorAll('#end-skips .sk').length >= 1`);
    const end = await js(`({ title: ${q('#end-title')}.textContent, line: ${q('#end-line')}.textContent, skips: document.querySelectorAll('#end-skips .sk').length, review: ${q('#end-review')}.textContent, park: ${q('#end-park')}.textContent })`);
    need(end.skips >= 1 && /Review the \d+ now/.test(end.review) && /To review/.test(end.park), 'the end of a pass should offer Review now and a To review folder: ' + JSON.stringify(end));
    await snap('12-end');
    await fit('end');
    await click('#end-review');
    need(await modeIs('stage') && await until(`document.querySelectorAll('#stage .tile').length >= 1`), 'Review now did not bring the skipped ones back');
    await key('a'); await key('s');
    for (let n = 0; n < 4 && !(await js(`document.getElementById('sorter').dataset.mode === 'end'`)); n++) { await key('a'); await key('s'); await wait(600); }
    need(await modeIs('end'), 'skipping again in the review should end it');
    await click('#end-park');
    need(await screenIs('done'), 'putting the skipped in a To review folder did not finish');
    need(exists(path.dirname(dogDir), 'To review', 'data.bin'), 'the skipped files were not put in a To review folder');

    // ---- 9. Done: every folder has Sort this folder, and Undo this sort.
    const done = await js(`({ title: ${q('#done-title')}.textContent, rows: [...document.querySelectorAll('#done-list li')].map((li) => li.querySelector('b').textContent), again: document.querySelectorAll('#done-list .sort-again').length, undo: ${q('#done-undo')}.textContent, off: ${q('#done-undo')}.disabled })`);
    need(done.rows.includes('Dog') && done.rows.includes('To review') && done.again === done.rows.length && done.undo === 'Undo this sort' && !done.off, 'the done card is wrong: ' + JSON.stringify(done));
    await snap('13-done');
    await fit('done');
    await js(`[...document.querySelectorAll('#done-list li')].find((li) => li.querySelector('b').textContent === 'Dog').querySelector('.sort-again').click()`);
    need(await screenIs('sort') && await until(`!${q('#crumb')}.hidden && document.querySelectorAll('#stage .tile').length >= 1`), 'Sort this folder did not start a pass inside the folder');
    const crumb = await js(`[...document.querySelectorAll('#crumb > *')].map((n) => n.textContent).join('')`);
    need(/Dog/.test(crumb) && /›/.test(crumb), 'inside a folder there should be a breadcrumb: ' + crumb);
    await snap('14-inside');
    await fit('inside');
    await click('#crumb button');
    need(await until(`document.getElementById('app').dataset.screen === 'done'`), 'the breadcrumb did not lead back out');
    await click('#done-undo');
    await click('#undo-yes');   // it asks first
    // The files come back; the ones that had been skipped come back as skipped, so what waits is the rest.
    need(await until(`document.getElementById('app').dataset.screen === 'sort' && /\\d+ left/.test(${q('#left-n')}.textContent)`, 30000), 'Undo this sort did not return to the sorting screen: ' + await js(`${q('#left-n')}.textContent`));
    need(JSON.stringify(fs.readdirSync(pile).sort()) === JSON.stringify(before), 'Undo this sort left the pile different from how it was: ' + fs.readdirSync(pile).sort().join());

    // ---- 11. Your place: saved as you go, offered when the app is opened again, carried on, or forgotten.
    const placeFile = path.join(app.getPath('userData'), 'place.json');
    const beforePlace = JSON.stringify(fs.readdirSync(pile).sort());
    await click('#stage .tile');
    await click('#new-folder');
    await js(`(() => { const i = document.getElementById('new-folder-name'); i.value = 'Pets'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    const petsDir = path.join(path.dirname(pile), 'Holiday pile sorted', 'Pets');
    for (let i = 0; i < 100 && !(fs.existsSync(petsDir) && fs.readdirSync(petsDir).length === 1); i++) await wait(100);
    need(fs.existsSync(petsDir) && fs.readdirSync(petsDir).length === 1, 'a move into a new folder did not happen');
    await wait(500);
    const movedName = fs.existsSync(petsDir) ? fs.readdirSync(petsDir)[0] : '';
    need(fs.existsSync(placeFile) && !fs.readdirSync(app.getPath('userData')).some((f) => f.endsWith('.tmp')), 'the place was not saved after a move');
    const savedText = fs.existsSync(placeFile) ? fs.readFileSync(placeFile, 'utf8') : '';
    need(!savedText.includes('shopping list'), 'the saved place holds what is inside a file');
    // A file moved away outside the app while it is closed.
    const victim = fs.readdirSync(pile).find((f) => f !== movedName && f !== 'clip.mp4' && f !== 'song.mp3');
    fs.renameSync(path.join(pile, victim), path.join(base, victim));
    // And two files added to the pile while it is closed.
    fs.writeFileSync(path.join(pile, 'added-one.txt'), 'new one');
    fs.writeFileSync(path.join(pile, 'added-two.txt'), 'new two');
    // And an identical copy of one of them, which follows it and is not counted.
    fs.writeFileSync(path.join(pile, 'added-two copy.txt'), 'new two');
    // Quit and open again: the session in main goes, the saved place stays.
    await js(`window.justsort.sortForget()`);
    await js(`window.justsort.reloadWindow()`);
    await wait(1500);
    need(await until(`document.getElementById('app').dataset.screen === 'start' && !!document.getElementById('carry') && !document.getElementById('carry').hidden && !!document.getElementById('carry-on')`), 'opening the app again did not offer to carry on');
    const offer = await js(`({ line: ${q('#carry .carry-line')}.textContent, text: ${q('#carry')}.textContent, on: ${q('#carry-on')}.textContent, fresh: ${q('#carry-fresh')}.textContent, zone: ${q('#start .k-zone')} && ${q('#start .k-zone')}.getClientRects().length > 0 })`);
    need(offer.on === 'Carry on where you left off' && offer.fresh === 'Start fresh', 'the offer buttons are wrong: ' + JSON.stringify(offer));
    need(/Holiday pile: 1 sorted, \d+ left, 2 new since last time\./.test(offer.line) && offer.text.includes('1 file was moved or deleted since, so it is left out: ' + victim + '.'), 'the offer should say how many are sorted and left, and how many dropped out: ' + JSON.stringify(offer));
    need(offer.zone, 'the drop zone should still be on the start screen');
    await fit('carry');
    await snap('15-carry-on');
    await click('#carry-on');
    need(await screenIs('sort') && await until(`document.querySelectorAll('#stage .tile').length >= 1 && document.querySelectorAll('.fold[data-folder]').length >= 1`), 'Carry on did not return to the sorting screen with the folder');
    const resumed = await js(`({ left: ${q('#left-n')}.textContent, folders: [...document.querySelectorAll('.fold[data-folder] b')].map((b) => b.textContent), names: [...document.querySelectorAll('#stage .tile')].map((t) => t.title) })`);
    need(resumed.folders.includes('Pets') && !resumed.names.includes(movedName) && !resumed.names.includes(victim), 'carrying on did not keep the folder, or listed a file that is sorted or gone: ' + JSON.stringify(resumed));
    need(exists(petsDir, movedName) && !exists(pile, victim), 'carrying on moved files by itself');
    need(await js(`document.getElementById('toast').hidden === false && /2 new files joined the pile/.test(document.getElementById('toast-text').textContent)`), 'carrying on should say that new files joined the pile');
    await snap('15b-carry-on-landed');
    // Undo still works for the move made before the restart.
    await key('z');
    need(await until(`${q('#undo-last')}.disabled`) && exists(pile, movedName) && !exists(petsDir, movedName), 'undo did not take back a move made before the restart');
    // Start fresh forgets the place and undoes nothing.
    await click('#stage .tile');
    await key(String(resumed.folders.indexOf('Pets') + 1));
    for (let i = 0; i < 100 && !(fs.existsSync(petsDir) && fs.readdirSync(petsDir).length === 1); i++) await wait(100);
    await wait(500);
    const keptSorted = fs.existsSync(petsDir) ? fs.readdirSync(petsDir).length : 0;
    await js(`window.justsort.sortForget()`);
    await js(`window.justsort.reloadWindow()`);
    await wait(1500);
    need(await until(`!!document.getElementById('carry-fresh') && !document.getElementById('carry').hidden`), 'the offer was not there to start fresh from');
    await click('#carry-fresh');
    need(await until(`document.getElementById('carry').hidden`) && !fs.existsSync(placeFile), 'Start fresh did not forget the saved place');
    need((fs.existsSync(petsDir) ? fs.readdirSync(petsDir).length : 0) === keptSorted, 'Start fresh moved files');
    // The same pile dropped again is offered the place; another pile is not.
    await drop([pile]);
    need(await screenIs('ready'), 'dropping the pile again did not reach the ready screen');
    await js(`document.getElementById('start-sorting').click()`);
    need(await screenIs('sort') && await until(`document.querySelectorAll('#stage .tile').length >= 1`), 'sorting did not start again');
    need(fs.existsSync(placeFile), 'starting a sort did not save the place');
    await js(`window.justsort.sortForget()`);
    await js(`window.justsort.reloadWindow()`);
    await wait(1500);
    await until(`document.getElementById('app').dataset.screen === 'start'`);
    await drop([pile]);
    need(await screenIs('ready') && await until(`!!document.getElementById('carry-on') && !document.getElementById('carry').hidden`), 'dropping the same pile again did not offer the place');
    await snap('16-carry-on-ready');
    const other = path.join(base, 'Another pile');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'a.txt'), 'a');
    await js(`window.justsort.sortForget()`);
    await js(`window.justsort.reloadWindow()`);
    await wait(1500);
    await until(`document.getElementById('app').dataset.screen === 'start'`);
    await drop([other]);
    need(await screenIs('ready') && await until(`document.getElementById('carry').hidden`), 'a different pile was offered the place of another');
    await js(`window.justsort.placeForget()`);

    // ---- 9b. What is left alone is said by reason, a folder with nothing in it to sort is said at once, and
    // the done screen says how many went to the trash.
    const again = async (dir) => {
      await js(`window.justsort.sortForget()`);
      await js(`window.justsort.placeForget()`);
      await js(`window.justsort.reloadWindow()`);
      await wait(1500);
      await until(`document.getElementById('app').dataset.screen === 'start'`);
      await drop([dir]);
    };
    const links = process.platform !== 'win32';   // making a link needs a right Windows does not give
    const made = (name, files) => {
      const dir = path.join(base, name);
      fs.mkdirSync(dir);
      for (const [file, body] of files) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), body); }
      return dir;
    };
    const mixed = made('Mixed pile', [['a.txt', 'a'], ['.hidden', 'h'], ['Thumbs.db', 't'], ['Old.photoslibrary/x.jpg', 'x']]);
    if (links) fs.symlinkSync(path.join(mixed, 'a.txt'), path.join(mixed, 'link.txt'));
    await again(mixed);
    need(await screenIs('ready'), 'a pile with things left alone did not reach the ready screen');
    const hint = await js(`${q('#ready-hint')}.textContent`);
    need(['hidden: 1', 'system files: 1', 'libraries and apps kept as one item: 1', ...(links ? ['links: 1'] : [])].every((k) => hint.includes(k)) && hint.startsWith('Left alone: '), 'what is left alone should be said by reason: ' + hint);
    await fit('left-alone');

    const nothing = made('Only a link', links ? [] : [['.hidden', 'h']]);
    if (links) fs.symlinkSync(path.join(mixed, 'a.txt'), path.join(nothing, 'l.txt'));
    await again(nothing);
    need(await until(`/There is nothing in Only a link to sort\./.test(document.getElementById('column').textContent)`), 'a folder with nothing to sort should be said at once');
    need(await js(`document.getElementById('app').dataset.screen === 'start' && !document.getElementById('start-sorting').getClientRects().length`), 'a folder with nothing to sort should not offer Start sorting');

    const gone = () => js(`[...document.querySelectorAll('#done-notes li')].map((li) => li.textContent).join(' | ')`);
    await again(made('Dated copies', [['IMG_20190101_000000.txt', 'same'], ['IMG_20190101_000000 copy.txt', 'same']]));
    await screenIs('ready');
    await click('#p-bydate [data-value="year"]');
    await click('#p-copies [data-value="trash"]');
    await click('#start-sorting');
    need(await screenIs('done') && (await gone()).includes('1 identical copy went to the trash'), 'by date, the done screen should say what went to the trash: ' + await gone());
    await snap('17-done-trash');
    await fit('done-trash');

    await again(made('Copies by hand', [['b.txt', 'same too'], ['b copy.txt', 'same too']]));
    await screenIs('ready');
    await click('#p-bydate [data-value="off"]');
    await click('#start-sorting');
    await screenIs('sort');
    await until(`document.querySelectorAll('#stage .tile').length === 1`);
    await click('#stage .tile');
    await click('#new-folder');
    await until(`!!${q('#new-folder-name')}`);
    await js(`(() => { const i = ${q('#new-folder-name')}; i.value = 'Kept'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    need(await screenIs('done') && (await gone()).includes('1 identical copy went to the trash'), 'by hand, the done screen should say what went to the trash: ' + await gone());
    await again(mixed);
    await screenIs('ready');
    await click('#settings-reset');
    await js(`window.justsort.placeForget()`);

    // ---- 10. A path the page never chose is refused in main.
    const refused = await js(`window.justsort.lookAt(['/etc']).then(() => 'taken', (e) => String(e.message))`);
    need(refused !== 'taken' && /not one you chose/.test(refused), 'main took a folder the page never chose: ' + refused);
    const outside = await js(`window.justsort.sortOpen('/etc/hosts').then(() => 'ran', () => 'refused')`);
    need(outside === 'refused', 'sortOpen opened a file that is not in the pile');
    await js(`window.justsort.sortForget()`);
  } catch (err) {
    problems.push('driving the window: ' + (err && err.stack || err));
  } finally {
    try { cdp.detach(); } catch (e) { /* already detached */ }
    tidy(base);
  }
}

/* --- the language, picked through the footer ------------------------------ */

async function checkLanguageSwitch(win) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'justsort-lang-')));
  process.env.JUSTSORT_DATA = path.join(base, 'app-data');
  const { js, wait, until, screenIs, tiles } = tools(win);
  const cdp = win.webContents.debugger;
  try {
    await js(`window.localStorage.clear()`);
    await js(`window.justsort.reloadWindow()`);
    await wait(1500);
    await until(`document.documentElement.lang === 'en' && !!document.getElementById('start')`);
    const pile = path.join(base, 'Pile');
    fs.mkdirSync(pile);
    for (let i = 1; i <= 4; i++) fs.writeFileSync(path.join(pile, `p${i}.png`), png(i));
    cdp.attach('1.3');
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.sendCommand('Input.dispatchDragEvent', { type, x: 360, y: 300, data: { items: [], files: [pile], dragOperationsMask: 1 } });
    }
    cdp.detach();
    if (!await screenIs('ready')) return problems.push('the language check could not bring a folder in');
    await js(`window.Kit.chooseLanguage('es')`);
    await until(`document.documentElement.lang === 'es'`);
    await screenIs('ready');
    const ready = await js(`(() => ({ name: (document.querySelector('#start .k-file-name') || {}).textContent, go: document.getElementById('start-sorting').textContent }))()`);
    if (ready.name !== 'Pile' || ready.go === 'Start sorting') problems.push('switching language on the ready card dropped the folder or did not translate: ' + JSON.stringify(ready));

    // In the middle of a sort: one folder made, the pass is where it was.
    await js(`document.getElementById('start-sorting').click()`);
    await screenIs('sort');
    await until(`document.querySelectorAll('#stage .tile').length === 3`);
    await js(`document.querySelector('#stage .tile').click()`);
    await js(`document.getElementById('new-folder').click()`);
    await js(`(() => { const i = document.getElementById('new-folder-name'); i.value = 'Cats'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await until(`document.querySelectorAll('.fold[data-folder]').length === 1`);
    const was = await js(`document.getElementById('left-n').textContent`);
    await js(`window.Kit.chooseLanguage('de')`);
    await until(`document.documentElement.lang === 'de'`);
    await screenIs('sort');
    await until(`document.querySelectorAll('.fold[data-folder]').length === 1`);
    const kept = await js(`({ lang: document.documentElement.lang, n: document.getElementById('left-n').textContent, folder: (document.querySelector('.fold[data-folder] b') || {}).textContent })`);
    if (kept.lang !== 'de' || kept.folder !== 'Cats' || kept.n === was && /left/.test(kept.n)) problems.push('switching language mid-sort dropped the pass or did not translate: ' + JSON.stringify(kept) + ' (was ' + was + ')');
    if ((await tiles()).length !== 3) problems.push('switching language mid-sort changed the page of files');
    await js(`window.justsort.sortForget()`);
    await js(`window.localStorage.clear()`);
  } catch (err) {
    problems.push('language switch: ' + (err && err.stack || err));
  } finally {
    try { cdp.detach(); } catch (e) { /* already detached */ }
    try { await js(`window.localStorage.clear()`); } catch (e) { /* nothing to clear */ }
    tidy(base);
  }
}

/* --- your turn in a flow (CONTRACT.md section 13) ------------------------ */

/*
 * The belt opens the window with --belt-turn <handoff.json>. A handoff that is
 * not understood leaves the start screen alone; a good one loads the handed
 * files as the pile and shows the bar; the folders Sort makes go inside the
 * flow's folder; Done writes the done file naming them; Skip writes skipped.
 */
async function checkYourTurn(win) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'justsort-turn-')));
  const { js, wait, until, screenIs } = tools(win);
  const belt = main.turn();
  const run = path.join(root, 'run');
  const inbox = path.join(root, 'in');
  const handed = [1, 2, 3].map((i) => path.join(inbox, `shot${i}.png`));
  const handoff = (n, extra = {}) => {
    const work = path.join(run, `turn-${n}`);
    fs.mkdirSync(work, { recursive: true });
    const h = { schema: 'ponderdev.turn/1', flow: 'Tidy up', step: n, of: 3, tool: 'justsort', files: handed, address: null, args: [],
      workDir: work, done: path.join(run, `turn-${n}.done.json`), rest: [{ tool: 'justzip', mode: 'auto' }], ...extra };
    const file = path.join(run, `turn-${n}.json`);
    fs.writeFileSync(file, JSON.stringify(h));
    return { h, file };
  };
  const bar = () => js(`(() => { const b = document.querySelector('.k-turn'); if (!b || b.hidden) return null;
    return { where: b.querySelector('.k-turn-where').textContent, next: b.querySelector('.k-turn-next').textContent,
      done: b.querySelector('.k-turn-done').disabled, actions: !b.querySelector('.k-turn-actions').hidden,
      high: Math.round(b.getBoundingClientRect().height) }; })()`);
  const open = async () => { await win.loadFile(path.join(RENDERER, 'index.html')); await wait(700); };
  const sizes = [[main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.height], [main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.minHeight]];
  try {
    fs.mkdirSync(inbox, { recursive: true });
    handed.forEach((f, i) => fs.writeFileSync(f, png(20 + i)));

    // 1. A handoff that is not understood: the app starts as it always did.
    const bad = handoff(1, { schema: 'ponderdev.turn/9' });
    if (belt.take(['app', '--belt-turn', bad.file])) problems.push('turn: a handoff with another schema was taken');
    if (belt.take(['app', '--belt-turn', path.join(run, 'nothing.json')])) problems.push('turn: a handoff that is not there was taken');
    if (belt.take(['app', '--belt-turn'])) problems.push('turn: a flag with no file was taken');
    await open();
    if (await bar()) problems.push('turn: a handoff that was not understood still showed the bar');
    if (!(await js(`document.getElementById('app').dataset.screen === 'start'`))) problems.push('turn: a handoff that was not understood did not leave the start screen');
    if (belt.outputFor('x')) problems.push('turn: a handoff that was not understood still offered a folder');

    // 2. A good one: the handed files are the pile, the bar says where this is.
    const one = handoff(2);
    if (!belt.take(['app', '--belt-turn', one.file])) problems.push('turn: a good handoff was refused');
    await open();
    if (!(await screenIs('ready'))) return problems.push('turn: the handed files did not load as the pile');
    let b = await bar();
    if (!b || b.where !== 'Step 2 of 3 in Tidy up' || b.next !== 'Next: Just Zip') problems.push('turn: the bar says ' + JSON.stringify(b));
    if (b && (!b.done || !b.actions)) problems.push('turn: Done was awake before there was a result: ' + JSON.stringify(b));
    if (b && b.high > 40) problems.push('turn: the bar is ' + b.high + ' pixels tall, it should be one slim strip');
    const hint = await js(`document.getElementById('ready-hint').textContent`);
    if (!/flow's folder/.test(hint)) problems.push('turn: the ready card should say the folders go in the flow\'s folder: ' + hint);
    problems.push(...(await fitCheck(win, sizes)).map((p) => 'fit in a flow (ready): ' + p));
    await js(`document.getElementById('start-sorting').click()`);
    if (!(await screenIs('sort')) || !(await until(`document.querySelectorAll('#stage .tile').length === 3`))) return problems.push('turn: sorting did not start on the handed files');
    problems.push(...(await fitCheck(win, sizes)).map((p) => 'fit in a flow (sorting): ' + p));
    {
      const least = win.getMinimumSize();
      win.setMinimumSize(320, 320);
      try { problems.push(...(await fitCheck(win, [[least[0], least[1]]])).filter((p) => /flow bar/.test(p)).map((p) => `fit in a flow (smallest): ${p}`)); } finally { win.setMinimumSize(...least); }
    }
    await js(`document.querySelector('#stage .tile').click()`);   // making a folder takes only what is picked
    await js(`document.getElementById('new-folder').click()`);
    await js(`(() => { const i = document.getElementById('new-folder-name'); i.value = 'Keepers'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    if (!(await until(`document.querySelectorAll('#stage .tile').length === 2`))) problems.push('turn: the first file did not move into the new folder');
    const made = fs.readdirSync(one.h.workDir);
    if (made.join() !== 'Keepers' || !fs.existsSync(path.join(one.h.workDir, 'Keepers', 'shot1.png'))) problems.push('turn: the flow\'s folder holds ' + JSON.stringify(made));
    if (fs.existsSync(path.join(inbox, 'Keepers')) || fs.existsSync(inbox + ' sorted')) problems.push('turn: a folder was made beside the handed files');
    b = await bar();
    if (!b || b.done) problems.push('turn: Done did not wake up after a folder was made: ' + JSON.stringify(b));
    if (fs.existsSync(one.h.done)) problems.push('turn: the done file was written before Done was pressed');
    await js(`document.querySelector('.k-turn-done').click()`);
    if (!(await until(`/carries on/.test(document.querySelector('.k-turn-next').textContent)`))) problems.push('turn: the bar did not say the flow carries on');
    if (!fs.existsSync(one.h.done)) problems.push('turn: Done wrote no done file');
    else {
      const o = JSON.parse(fs.readFileSync(one.h.done, 'utf8'));
      if (o.schema !== 'ponderdev.turn-done/1' || o.status !== 'done' || o.outputs.length !== 1 || o.outputs[0] !== path.join(one.h.workDir, 'Keepers')) problems.push('turn: the done file says ' + JSON.stringify(o));
    }
    if (fs.readdirSync(run).some((f) => f.endsWith('.tmp'))) problems.push('turn: a .tmp file was left by the done file');
    if (belt.active) problems.push('turn: the turn is still open after Done');

    // 3. Skip: no result, nothing carried.
    handed.forEach((f, i) => fs.writeFileSync(f, png(20 + i)));
    const two = handoff(3);
    if (!belt.take(['app', '--belt-turn', two.file])) problems.push('turn: the second handoff was refused');
    await open();
    await screenIs('ready');
    b = await bar();
    if (!b || b.where !== 'Step 3 of 3 in Tidy up') problems.push('turn: the second bar says ' + JSON.stringify(b));
    await js(`document.querySelector('.k-turn-skip').click()`);
    if (!(await until(`/carries on/.test(document.querySelector('.k-turn-next').textContent)`))) problems.push('turn: Skip did not say the flow carries on');
    const sk = fs.existsSync(two.h.done) ? JSON.parse(fs.readFileSync(two.h.done, 'utf8')) : null;
    if (!sk || sk.status !== 'skipped' || sk.outputs.length) problems.push('turn: Skip wrote ' + JSON.stringify(sk));
    if (fs.readdirSync(two.h.workDir).length) problems.push('turn: a skipped step left files in the flow\'s folder');
  } catch (err) {
    problems.push('turn: ' + err.message);
  } finally {
    try { await js(`window.justsort.sortForget()`); } catch (e) { /* none */ }
    if (!win.isDestroyed()) { await win.loadFile(path.join(RENDERER, 'index.html')); await wait(500); }
    tidy(root);
  }
}


/* --- the keyboard, the toast and the rest of the window's behaviour, a fresh pile for each ------ */

const SIZES = [[main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.height], [main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.minHeight], [main.WINDOW_OPTIONS.minWidth, main.WINDOW_OPTIONS.minHeight]];

async function checkBehaviour(win) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'justsort-behave-')));
  process.env.JUSTSORT_DATA = path.join(base, 'app-data');
  process.env.JUSTSORT_TRASH_DIR = path.join(base, 'bin');
  const { js, wait, until, q, click, screenIs, modeIs, tiles } = tools(win);
  const cdp = win.webContents.debugger;
  const need = (cond, what) => { if (!cond) problems.push('behaviour: ' + what); return cond; };
  let n = 0;
  try {
    cdp.attach('1.3');
    await cdp.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    // JUSTSORT_SLOW=4 runs the window four times slower, as a slow machine would.
    if (Number(process.env.JUSTSORT_SLOW) > 1) await cdp.sendCommand('Emulation.setCPUThrottlingRate', { rate: Number(process.env.JUSTSORT_SLOW) });
    win.webContents.focus();
    const KEYS = {
      Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' }, ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
      Escape: { key: 'Escape', code: 'Escape', vk: 27 }, Tab: { key: 'Tab', code: 'Tab', vk: 9 },
      ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }, ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
      ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 }, ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    };
    // A real key press, the way the keyboard sends it: down, the character, up.
    const press = async (k, modifiers = 0) => {
      const d = KEYS[k] || { key: k, code: /^[a-z]$/i.test(k) ? 'Key' + k.toUpperCase() : 'Digit' + k, vk: k.toUpperCase().charCodeAt(0), text: k };
      const base = { modifiers, key: d.key, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk };
      await cdp.sendCommand('Input.dispatchKeyEvent', { type: d.text ? 'keyDown' : 'rawKeyDown', ...base, ...(d.text ? { text: d.text } : {}) });
      await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };
    const drop = async (paths) => {
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await cdp.sendCommand('Input.dispatchDragEvent', { type, x: 360, y: 300, data: { items: [], files: paths, dragOperationsMask: 1 } });
      }
    };
    const poll = async (fn, ms = 8000) => { for (let i = 0; i < ms / 100; i++) { try { if (await fn()) return true; } catch (e) { /* between loads */ } await wait(100); } return false; };
    const pass = () => js(`window.justsort.sortPass()`);
    const folders = () => js(`window.justsort.sortFolders()`);
    const photos = (k) => Array.from({ length: k }, (_, i) => [`p${i + 1}.png`, png(i + 1)]);
    const active = `(() => { const a = document.activeElement; return a ? (a.dataset.path || a.dataset.folder || a.id || a.tagName) : ''; })()`;
    const tileAt = (i) => `document.querySelectorAll('#stage .tile')[${i}]`;
    // A fresh sort of a pile made from [name, bytes] pairs, shown three or nine at a time.
    const fresh = async (files, nine = false) => {
      const dir = path.join(base, 'pile' + (++n));
      fs.mkdirSync(dir);
      files.forEach(([name, bytes], i) => {
        fs.writeFileSync(path.join(dir, name), bytes);
        const d = new Date(`2020-01-${String(i + 1).padStart(2, '0')}T10:00:00`);
        fs.utimesSync(path.join(dir, name), d, d);
      });
      await js(`window.justsort.sortForget()`);
      await js(`window.justsort.placeForget()`);
      await js(`window.justsort.reloadWindow()`);
      await wait(1500);
      await until(`document.getElementById('app').dataset.screen === 'start'`);
      await drop([dir]);
      await screenIs('ready');
      await click('#start-sorting');
      await screenIs('sort');
      await js(`${q(`#per [data-value="${nine ? 9 : 3}"]`)}.click()`);
      await until(`document.querySelectorAll('#stage .tile').length === ${Math.min(files.length, nine ? 9 : 3)}`);
      await wait(300);
      win.webContents.focus();
      return dir;
    };
    const only = process.env.JUSTSORT_ITEMS ? process.env.JUSTSORT_ITEMS.split(',') : null;   // a few items by number, to run just those
    const item = async (k, fn) => { if (only && !only.includes(String(k))) return; try { await fn(); } catch (err) { problems.push(`behaviour ${k}: ` + (err && err.message || err)); } };
    const makeFolder = async (name) => {
      await click('#new-folder');
      await until(`!!${q('#new-folder-name')}`);
      await cdp.sendCommand('Input.insertText', { text: name });
      await press('Enter');
      const made = await poll(async () => (await folders()).some((f) => f.name === name));
      await wait(900);   // the move that may follow, and the page repainting
      return made;
    };

    // @@1 begin
    // 1. Making a folder moves nothing unless a file is picked.
    await item(1, async () => {
      const dir = await fresh(photos(4));
      need(await makeFolder('Dog'), 'New folder did not make the folder');
      await wait(900);
      const p = await pass();
      need(fs.readdirSync(dir).filter((f) => /\.png$/.test(f)).length === 4 && p.waiting === 4, `making a folder with nothing picked moved a file: ${fs.readdirSync(dir).join()} / waiting ${p.waiting}`);
      need((await folders())[0].count === 0, 'the new folder should be empty when nothing was picked');
      await js(`${tileAt(0)}.click()`);
      need(await makeFolder('Cat'), 'a second folder was not made');
      need(await poll(async () => (await pass()).waiting === 3), 'making a folder with one file picked should take that file');
    });
    // @@1 end

    // @@2 begin
    // 2. Take back undoes the latest action: the skip, not an earlier move.
    await item(2, async () => {
      await fresh(photos(5));
      await js(`${tileAt(0)}.click()`);
      need(await makeFolder('A'), 'folder A was not made');
      need(await poll(async () => (await pass()).waiting === 4), 'the first file did not move into A');
      const skipped = async (k) => poll(async () => (await pass()).skipped === k);
      await press('s');
      need(await skipped(1), 'S did not skip');
      need(await js(`!${q('#undo-last')}.disabled`), 'the Take back button should be on after a skip');
      await press('z');
      need(await skipped(0), 'Z after a skip did not take the skip back');
      need((await folders())[0].count === 1, 'Z after a skip took the earlier move back instead of the skip');
      await wait(300);
      await press('s');
      need(await skipped(1), 'the second skip did not happen');
      await click('#undo-last');
      need(await skipped(0) && (await folders())[0].count === 1, 'the Take back button after a skip should take the skip back, not the move');
      await press('s');
      need(await skipped(1), 'the third skip did not happen');
      await click('#toast-act');
      need(await skipped(0) && (await folders())[0].count === 1, 'the skip message\'s Take back should take the skip back');
      await wait(300);
      await press('z');
      need(await poll(async () => (await folders())[0].count === 0), 'with the skip taken back, Z should take the move back');
    });
    // @@2 end

    // @@3 begin
    // 3. The keyboard reaches every file and every button.
    await item(3, async () => {
      const song = path.join(base, 'song.mp3');
      const made = spawnSync(main.ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', song], { encoding: 'utf8' });
      need(made.status === 0, 'could not make a song: ' + made.stderr);
      await fresh([['a-song.mp3', fs.readFileSync(song)], ...photos(7)], true);
      const rovers = await js(`[...document.querySelectorAll('#stage .tile')].map((t) => t.getAttribute('tabindex'))`);
      need(rovers.every((v) => v !== null) && rovers.filter((v) => v === '0').length === 1, 'every tile should be reachable, with one tab stop: ' + rovers.join());
      await js(`${tileAt(0)}.focus()`);
      await press('ArrowRight'); await press('ArrowRight');
      need(await js(`document.activeElement === ${tileAt(2)}`), 'the right arrow did not move to the next file: ' + await js(active));
      await press('ArrowLeft');
      need(await js(`document.activeElement === ${tileAt(1)}`), 'the left arrow did not move back');
      await press('ArrowDown');
      need(await js(`document.activeElement === ${tileAt(4)}`), 'the down arrow should move a row down in nine at a time: ' + await js(active));
      await press('ArrowUp');
      await press(' ');
      need(await js(`${tileAt(1)}.classList.contains('sel') && document.getElementById('sorter').dataset.mode === 'stage'`), 'Space on a focused file should pick it, not open the first big');
      await press('ArrowRight'); await press('Enter');
      need(await js(`${tileAt(2)}.classList.contains('sel')`), 'Enter on a focused file should pick it');
      await press(' ');
      need(await js(`!${tileAt(2)}.classList.contains('sel')`), 'Space on a picked file should unpick it');
      // Space on a focused button presses that button.
      await js(`${q('.tile[data-kind=audio] .aplay')}.focus()`);
      await press(' ');
      need(await until(`${q('.tile[data-kind=audio]')}.classList.contains('playing')`, 6000) && await modeIs('stage'), 'Space on the play button should play the song, not open anything big');
      await press(' ');
      await js(`${q('#new-folder')}.focus()`);
      await press(' ');
      need(await until(`!!${q('#new-folder-name')}`), 'Space on the New folder tile should open the name field');
      await press('Escape');
      need(await until(`!${q('#new-folder-name')}`) && await js(`${active} === 'new-folder'`), 'Escape from the name field should leave focus on New folder: ' + await js(active));
      // A slow preview: Space asks for a file big, then the person goes on to New folder before it loads.
      // The big view must not open over the name field and take the keyboard.
      {
        const { ipcMain } = require('electron');
        const real = ipcMain._invokeHandlers && ipcMain._invokeHandlers.get('sort-preview');
        need(!!real, 'the test could not reach the preview handler to slow it');
        if (real) {
          ipcMain.removeHandler('sort-preview');
          ipcMain.handle('sort-preview', async (e, r) => { await new Promise((ok) => setTimeout(ok, 1500)); return real(e, r); });
          try {
            await js(`${tileAt(0)}.focus()`);
            await js(`document.activeElement.blur()`);
            await press(' ');
            await js(`${q('#new-folder')}.focus()`);
            await press(' ');
            need(await until(`!!${q('#new-folder-name')}`), 'Space on the New folder tile should open the name field');
            await wait(2500);
            need(await modeIs('stage') && await js(`!!${q('#new-folder-name')}`), 'a slow preview opened big over the name field: ' + await js(active));
            await press('Escape');
            await until(`!${q('#new-folder-name')}`);
          } finally {
            ipcMain.removeHandler('sort-preview');
            ipcMain.handle('sort-preview', real);
          }
        }
      }
      await js(`${q('#new-folder')}.focus()`);
      await press('Enter');
      need(await until(`!!${q('#new-folder-name')}`), 'Enter on the New folder tile should open the name field');
      await cdp.sendCommand('Input.insertText', { text: 'Keys' });
      await press('Enter');
      need(await poll(async () => (await folders()).some((f) => f.name === 'Keys')), 'the keyboard could not make a folder');
      await wait(900);   // the move that follows, and the page repainting
      const kid = (await folders())[0].id;
      // Skip tile, by keyboard.
      await js(`${q('#skip-tile')}.focus()`);
      await press(' ');
      need(await poll(async () => (await pass()).skipped === 1) && await modeIs('stage'), 'Space on the Skip tile should skip: ' + JSON.stringify(await pass()) + ' focus ' + await js(active));
      need(await js(`!!document.activeElement.closest('#stage .tile')`), 'focus should be on a waiting file after the skip: ' + await js(active));
      await js(`${q('#undo-last')}.focus()`);
      await press(' ');
      need(await poll(async () => (await pass()).skipped === 0) && await modeIs('stage'), 'Space on the Take back button should take the skip back');
      // A folder, by keyboard: it sends what is picked.
      const before = (await pass()).waiting;
      await js(`${tileAt(0)}.focus()`);
      await press(' ');
      await js(`${q(`.fold[data-folder="${kid}"]`)}.focus()`);
      await press('Enter');
      need(await poll(async () => (await pass()).waiting === before - 1), 'Enter on a folder should send the picked file');
      await wait(500);
      // A file picked and sent by number: focus lands on a file.
      await js(`${tileAt(1)}.focus()`);
      await press(' ');
      await press('1');
      await wait(900);
      need(await js(`!!document.activeElement.closest('#stage .tile')`) , 'focus should land on a file after a move by number: ' + await js(active));
      // Escape leaves the focus where it was, and visible.
      await js(`${tileAt(1)}.focus()`);
      await press(' ');
      await press('Escape');
      need(await js(`!${tileAt(1)}.classList.contains('sel') && document.activeElement === ${tileAt(1)} && document.activeElement.matches(':focus-visible')`), 'after Escape the focus should stay on the file: ' + await js(active));
      // Opening big by keyboard, and Escape back to the file.
      await press('o');
      need(await modeIs('big'), 'O should open the focused file big');
      await press('Escape');
      need(await modeIs('stage') && await js(`!!document.activeElement.closest('#stage .tile') && document.activeElement.matches(':focus-visible')`), 'after Escape from the big view the focus should be on a file: ' + await js(active));
    });
    // @@3 end

    // @@4 begin
    // 4. S pressed fast skips the next waiting file each time.
    await item(4, async () => {
      await fresh(photos(6));
      await js(`(() => { window.__said = []; new MutationObserver(() => window.__said.push(document.getElementById('toast-text').textContent)).observe(document.getElementById('toast-text'), { childList: true, characterData: true, subtree: true }); })()`);
      await press('s'); await press('s'); await press('s');
      need(await poll(async () => (await pass()).skipped === 3), 'three quick S presses should skip three files: ' + JSON.stringify(await pass()));
      await wait(500);
      const said = await js(`window.__said`);
      need(!said.some((s) => /not waiting/.test(s)), 'quick S presses said: ' + said.filter((s) => /not waiting/.test(s)).join(' | '));
    });
    // @@4 end

    // @@5 begin
    // 5. A photo opened big is shown at a proper size.
    await item(5, async () => {
      // A small picture is the case that went wrong: the view shrank to the picture's own size.
      const files = [];
      for (const [name, size] of [['tiny.jpg', '64x48'], ['wide.jpg', '1200x900']]) {
        const out = path.join(base, name);
        const made = spawnSync(main.ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}`, '-frames:v', '1', out], { encoding: 'utf8' });
        need(made.status === 0, 'could not make a photo: ' + made.stderr);
        files.push([name, fs.readFileSync(out)]);
      }
      await fresh(files, true);
      const [w0, h0] = win.getContentSize();
      try {
        for (let at = 0; at < files.length; at++) {
          await js(`${tileAt(at)}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
          need(await modeIs('big') && await until(`!!${q('#big-body img')}`), 'the photo did not open big');
          for (const [w, h] of SIZES) {
            win.setContentSize(w, h);
            await wait(400);
            const m = await js(`(() => { const v = ${q('#zview')}.getBoundingClientRect(); const i = ${q('#big-body img')}.getBoundingClientRect(); const b = ${q('#big-body')}.getBoundingClientRect(); return { vh: v.height, bh: b.height, iw: i.width, ih: i.height, vw: v.width }; })()`);
            need(m.vh >= m.bh * 0.6 && (m.ih >= m.vh * 0.85 || m.iw >= m.vw * 0.85), `at ${w}x${h} the big photo ${files[at][0]} is a sliver: ${JSON.stringify(m)}`);
          }
          await press('Escape');
          await modeIs('stage');
        }
      } finally { win.setContentSize(w0, h0); await wait(300); }
    });
    // @@5 end

    // @@6 begin
    // 6. A picture that cannot be read says so, with its name.
    await item(6, async () => {
      await fresh([['p1.png', png(1)], ['broken.png', Buffer.from('this is not a picture')], ['p2.png', png(2)]], true);
      const note = `(() => { const t = document.querySelector('#stage .tile[data-path$="broken.png"]'); return t ? { img: !!t.querySelector('img'), text: t.querySelector('.pic').textContent } : null; })()`;
      need(await until(`(() => { const t = ${note}; return t && !t.img; })()`, 6000), 'a broken picture should not leave a broken-image tile: ' + JSON.stringify(await js(note)));
      const got = await js(note);
      need(got && /show this one/.test(got.text) && /broken\.png/.test(got.text), 'a broken picture should say it cannot be shown, with its name, in nine at a time: ' + JSON.stringify(got));
      need(await js(`!!${q('#stage .tile[data-path$="p1.png"] img')}`), 'a good picture should still show');
    });
    // @@6 end

    // @@7 begin
    // 7. The message covers nothing the person needs, at either size.
    await item(7, async () => {
      await fresh(photos(4));
      await js(`${tileAt(0)}.click()`);
      need(await makeFolder('Toasty'), 'folder for the message check was not made');
      need(await until(`!${q('#toast')}.hidden`), 'no message after a move');
      const [w0, h0] = win.getContentSize();
      try {
        for (const [w, h] of SIZES) {
          win.setContentSize(w, h);
          await wait(400);
          const hit = await js(`(() => {
            const t = ${q('#toast')}.getBoundingClientRect();
            const hits = [];
            for (const sel of ['#keys', '#undo-last', '#per', '#left-n', '#left-of', '#s-saved', '#meter', '#shelf .fold', '#stage .tile']) {
              for (const n of document.querySelectorAll(sel)) {
                const r = n.getBoundingClientRect();
                if (r.width && r.height && r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top) { hits.push(sel); break; }
              }
            }
            const inside = t.left >= 0 && t.right <= innerWidth && t.top >= 0 && t.bottom <= innerHeight;
            return { hits, inside };
          })()`);
          need(!hit.hits.length && hit.inside, `at ${w}x${h} the move message covers ${hit.hits.join(', ') || 'nothing but is cut off'}`);
        }
      } finally { win.setContentSize(w0, h0); await wait(300); }
    });
    // @@7 end

    // @@8 begin
    // 8. Undo this sort asks first.
    await item(8, async () => {
      const dir = await fresh(photos(3));
      await press('a');
      need(await makeFolder('All'), 'folder for the undo check was not made');
      need(await screenIs('done'), 'the sort did not finish');
      await click('#done-undo');
      need(await until(`${q('#undo-ask')}.open`), 'Undo this sort should ask first');
      need(await js(`document.getElementById('app').dataset.screen === 'done'`) && fs.readdirSync(dir).filter((f) => /png$/.test(f)).length === 0, 'Undo this sort moved files before it was answered');
      await click('#undo-no');
      need(await until(`!${q('#undo-ask')}.open`) && fs.readdirSync(dir).filter((f) => /png$/.test(f)).length === 0 && await js(`document.getElementById('app').dataset.screen === 'done'`), 'answering no should leave the sort as it was');
      await click('#done-undo');
      await until(`${q('#undo-ask')}.open`);
      await click('#undo-yes');
      need(await until(`document.getElementById('app').dataset.screen === 'sort'`, 30000) && fs.readdirSync(dir).filter((f) => /png$/.test(f)).length === 3, 'answering yes should put the files back');
    });
    // @@8 end

    // @@9 begin
    // 9. After a move by keyboard the keyboard is on a file, so a repeated key cannot move one that was never picked.
    await item(9, async () => {
      await fresh(photos(6));
      need(await makeFolder('Keys'), 'the folder was not made');
      const kid = (await folders())[0].id;
      const fold = `${q(`.fold[data-folder="${kid}"]`)}`;
      // Nothing picked: Enter and Space on the folder move nothing, and the hint line says why.
      await js(`${fold}.focus()`);
      await press('Enter'); await press(' ');
      await wait(700);
      need((await pass()).waiting === 6, 'Enter or Space on a folder with nothing picked moved a file: waiting ' + (await pass()).waiting);
      need(await js(`/pick/i.test(document.getElementById('keys').textContent)`), 'the hint line should say something is to be picked first: ' + await js(`document.getElementById('keys').textContent`));
      // One picked: it goes, and the keyboard lands on a waiting file.
      await js(`${tileAt(1)}.focus()`);
      await press(' ');
      await js(`${fold}.focus()`);
      await press('Enter');
      need(await poll(async () => (await pass()).waiting === 5), 'Enter on a folder should send the picked file');
      await wait(700);
      need(await js(`!!document.activeElement.closest('#stage .tile')`), 'after a move by keyboard the focus should be on a waiting file: ' + await js(active));
      need(await js(`document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle !== 'none'`), 'the focus should be visible after a move');
      // Another Enter, even a held one, picks that file and moves nothing.
      await press('Enter'); await press('Enter');
      await wait(700);
      need((await pass()).waiting === 5, 'a second Enter moved a file that was not picked: waiting ' + (await pass()).waiting);
      // Skip, by keyboard: the same.
      await js(`${tileAt(0)}.focus()`);
      await press(' ');
      need(await js(`${tileAt(0)}.classList.contains('sel')`), 'Space should pick the file');
      await js(`${q('#skip-tile')}.focus()`);
      await press(' ');
      need(await poll(async () => (await pass()).skipped === 1), 'Space on Skip should skip the picked file');
      await wait(700);
      need(await js(`!!document.activeElement.closest('#stage .tile')`), 'after a skip by keyboard the focus should be on a waiting file: ' + await js(active));
      // A held key's repeats do nothing: only the first press of 1, S or Z acts.
      const before = await pass();
      await js(`document.activeElement.blur()`);
      for (const k of ['1', 's']) {
        await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', repeat: true, bubbles: true }))`);
        await wait(900);
        const after = await pass();
        need(after.waiting === before.waiting && after.skipped === before.skipped, `a held ${k}'s repeat moved or skipped a file: ` + JSON.stringify({ before, after }));
      }
    });
    // @@9 end

    // @@10 begin
    // 10. Space and Enter on the skip message's Take back press that button, and nothing else.
    await item(10, async () => {
      await fresh(photos(6));
      for (const key of [' ', 'Enter']) {
        await press('s');
        need(await poll(async () => (await pass()).skipped === 1), 'S should skip a file');
        need(await js(`!${q('#toast')}.hidden && !${q('#toast-act')}.hidden`), 'the skip message should offer Take back');
        // The message shows at once; the files under it come a moment later. Wait for them, as a person would.
        need(await until(`!document.querySelector('#stage .loading') && document.querySelectorAll('#stage .tile').length > 0 && !document.querySelector('#stage .tile[data-path$="p1.png"]')`), 'the files did not come back after a skip');
        await js(`${q('#per [data-value="3"]')}.focus()`);
        for (let k = 0; k < 4 && !(await js(`${active} === 'toast-act'`)); k++) await press('Tab', 8);
        need(await js(`${active} === 'toast-act'`), 'Shift+Tab should reach Take back in the message: ' + await js(active));
        await press(key);
        need(await poll(async () => (await pass()).skipped === 0), `${key === ' ' ? 'Space' : 'Enter'} on Take back should take the skip back: ` + JSON.stringify(await pass()));
        need(await modeIs('stage'), `${key === ' ' ? 'Space' : 'Enter'} on Take back opened a file big`);
      }
      // The message waits while the keyboard is on its button, so a slow press still takes the skip back.
      await press('s');
      need(await poll(async () => (await pass()).skipped === 1), 'S should skip a file again');
      await js(`${q('#per [data-value="3"]')}.focus()`);
      for (let k = 0; k < 4 && !(await js(`${active} === 'toast-act'`)); k++) await press('Tab', 8);
      await wait(8000);
      need(await js(`!${q('#toast')}.hidden && ${active} === 'toast-act'`), 'the message with the focus on its button should not go away: focus ' + await js(active));
      await press(' ');
      need(await poll(async () => (await pass()).skipped === 0) && await modeIs('stage'), 'a slow Space on Take back should take the skip back, not open a file big: ' + JSON.stringify(await pass()));
      // The big view shows where the keyboard is.
      await js(`${tileAt(0)}.focus()`);
      await press('o');
      need(await modeIs('big'), 'O should open the file big');
      need(await js(`document.activeElement !== document.body && !!document.activeElement.closest('#big') && document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle !== 'none'`), 'the focus should be visible in the big view as soon as it opens: ' + await js(`(() => { const a = document.activeElement; return a.tagName + '#' + a.id + ' ' + getComputedStyle(a).outlineStyle; })()`));
      await press('Tab');
      need(await js(`document.activeElement !== document.body && document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle !== 'none'`), 'the focus should stay visible in the big view: ' + await js(`(() => { const a = document.activeElement; return a.tagName + '#' + a.id + ' ' + getComputedStyle(a).outlineStyle; })()`));
    });
    // @@10 end

    // @@11 begin
    // 11. The hint line goes back to the usual one when the name box closes, whichever way.
    await item(11, async () => {
      await fresh(photos(4));
      const usual = await js(`document.getElementById('keys').textContent`);
      await js(`${q('#new-folder')}.focus()`);
      await press('Enter');
      need(await until(`!!${q('#new-folder-name')}`), 'Enter on New folder should open the name field');
      need(await js(`/Type a name/.test(document.getElementById('keys').textContent)`), 'the hint should tell how to name the folder');
      await cdp.sendCommand('Input.insertText', { text: 'Cats' });
      await press('Enter');
      need(await poll(async () => (await folders()).some((f) => f.name === 'Cats')), 'the folder was not made');
      await wait(700);
      need(await js(`document.getElementById('keys').textContent`) === usual, 'after making a folder with nothing picked the hint should be the usual one: ' + await js(`document.getElementById('keys').textContent`));
      await js(`${q('#new-folder')}.focus()`);
      await press('Enter');
      await until(`!!${q('#new-folder-name')}`);
      await press('Escape');
      await wait(300);
      need(await js(`document.getElementById('keys').textContent`) === usual, 'after Escape from the name box the hint should be the usual one: ' + await js(`document.getElementById('keys').textContent`));
      await js(`${q('#new-folder')}.focus()`);
      await press('Enter');
      await until(`!!${q('#new-folder-name')}`);
      await press('Enter');   // no name
      await wait(300);
      need(await js(`document.getElementById('keys').textContent`) === usual, 'after an empty name the hint should be the usual one: ' + await js(`document.getElementById('keys').textContent`));
    });
    // @@11 end
  } catch (err) {
    problems.push('behaviour: ' + (err && err.stack || err));
  } finally {
    try { cdp.detach(); } catch (e) { /* already detached */ }
    try { await js(`window.justsort.sortForget()`); } catch (e) { /* none */ }
    tidy(base);
  }
}

/* --- the window --------------------------------------------------------- */

app.whenReady().then(async () => {
  main.serveMedia();

  checkWindowOptions();
  checkBackgroundMatchesPalette();
  checkPolicy();
  await checkMediaScheme();

  const win = new BrowserWindow({
    ...main.WINDOW_OPTIONS,
    show: false,
    webPreferences: { ...main.WINDOW_OPTIONS.webPreferences, offscreen: true },
  });
  // The kit's frame, as main gives every window (the kit check makes sure it does).
  dress(win);

  if (win.getBackgroundColor().toLowerCase() !== '#12131a') {
    problems.push(`the window came up ${win.getBackgroundColor()}, not #12131a`);
  }

  // Electron 35 moved the details onto the event. Read either shape, so this
  // keeps working across an upgrade rather than silently catching nothing.
  win.webContents.on('console-message', (...received) => {
    const first = received[0];
    const detail = first && typeof first === 'object' && 'level' in first
      ? first
      : { level: received[1], message: received[2] };
    const level = String(detail.level);
    // A blocked resource is reported here and nowhere else, so a policy that
    // refuses its own stylesheet looks like a page that simply came up wrong.
    if (/Content Security Policy/i.test(String(detail.message))) {
      problems.push('the policy blocked something the page needs: ' + detail.message);
    } else if (level === 'error' || level === 'warning' || Number(level) >= 2) {
      problems.push('console: ' + detail.message);
    }
  });
  win.webContents.on('preload-error', (_e, file, err) => {
    problems.push(`preload ${file}: ${err.message}`);
  });
  win.webContents.on('did-fail-load', (_e, code, why) => {
    problems.push(`the page did not load: ${why} (${code})`);
  });

  await win.loadFile(path.join(RENDERER, 'index.html'));
  await new Promise((r) => setTimeout(r, 1200));

  const checks = await win.webContents.executeJavaScript(`(() => {
    const bridge = window[${JSON.stringify('justsort')}] || {};
    const site = document.getElementById('site');
    const licences = document.getElementById('licences');
    return {
      bridgeIsThere: typeof window[${JSON.stringify('justsort')}] === 'object' && window[${JSON.stringify('justsort')}] !== null,
      missing: ${JSON.stringify(BRIDGE)}.filter((k) => typeof bridge[k] !== 'function'),
      extra: Object.keys(bridge).filter((k) => !${JSON.stringify(BRIDGE)}.includes(k) && !${JSON.stringify(BRIDGE_VALUES)}.includes(k)),
      valuesOk: typeof bridge.version === 'string' && typeof bridge.folderButton === 'boolean',
      version: bridge.version,
      folderButton: bridge.folderButton,
      mediaUrl: typeof bridge.fileUrl === 'function' ? bridge.fileUrl('/tmp/a b.mp4') : null,
      node: typeof window.require + '/' + typeof window.process,
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      radius: getComputedStyle(document.documentElement).getPropertyValue('--radius').trim(),
      titlebar: (() => {
        const t = document.querySelector('.titlebar');
        const n = t && t.querySelector('.k-titlebar-name');
        return t ? { h: t.offsetHeight, name: n ? n.textContent : null, title: document.title } : { h: null, name: null, title: document.title };
      })(),
      inlineStyles: document.querySelectorAll('[style]').length,
      hasFooter: !!document.querySelector('footer'),
      siteText: site ? site.innerText.replace(/\\s+/g, ' ').trim() : null,
      licencesText: licences ? licences.innerText.replace(/\\s+/g, ' ').trim() : null,
      licencesFirst: (() => {
        // The licences lead the left place, which the language shares.
        const kids = [...document.querySelectorAll('footer > *')].map((n) => n.id || n.className);
        const left = document.querySelector('footer > .k-footer-start');
        return kids.join(',') === 'k-footer-start,k-footer-promise,site' && !!left && !!left.firstElementChild && left.firstElementChild.id === 'licences';
      })(),
      // The language button is there only when there is a choice to make: with
      // English alone it is absent.
      offered: window.Kit.offered().map(([code]) => code),
      languageButton: !!document.getElementById('language'),
      promise: (document.querySelector('footer .k-footer-promise') || {}).textContent,
      inFooter: !!(site && site.closest('footer')) && !!(licences && licences.closest('footer')),
      title: document.title,
    };
  })()`);

  if (!checks.bridgeIsThere) problems.push('the preload did not expose window.justsort at all');
  if (checks.missing.length) problems.push('the bridge is missing: ' + checks.missing.join(', '));
  if (checks.extra.length) problems.push('the bridge exposes more than it promised: ' + checks.extra.join(', '));
  if (checks.node !== 'undefined/undefined') problems.push('node leaked into the page: ' + checks.node);
  if (!/^justsort-media:\/\//.test(String(checks.mediaUrl))) {
    problems.push('fileUrl does not return a media scheme URL: ' + checks.mediaUrl);
  }
  if (String(checks.mediaUrl).includes(' ')) problems.push('fileUrl left a space unencoded, so paths with spaces will not open');

  // A stylesheet that did not apply is the usual sign of a policy blocking
  // its own assets, so this reads a computed value rather than looking for
  // the tag, which would be there either way.
  if (checks.bodyBackground === 'rgba(0, 0, 0, 0)') {
    problems.push('the stylesheet did not apply, check the Content Security Policy');
  }
  if (!checks.accent) problems.push('--accent is not set, so the house palette is not loaded');
  if (!checks.radius) problems.push('--radius is not set, so the house palette is not loaded');
  // The title strip: under the traffic lights on a Mac; on Windows and Linux
  // the app's own dark title bar, the system buttons' height, with the
  // window's name in it (the kit's frame, decided 2026-11-20).
  if (checks.titlebar.h !== (process.platform === 'darwin' ? 28 : 32)) {
    problems.push(`the title strip on ${process.platform} is ${checks.titlebar.h}px high`);
  }
  if (process.platform === 'darwin' ? checks.titlebar.name !== null : (!checks.titlebar.title || checks.titlebar.name !== checks.titlebar.title)) {
    problems.push(`the title bar's name on ${process.platform}: ${JSON.stringify(checks.titlebar)}`);
  }
  if (checks.inlineStyles) {
    problems.push(`${checks.inlineStyles} style attributes in the page, which the policy blocks. Put them in the stylesheet`);
  }

  if (!checks.hasFooter) problems.push('there is no footer, and the footer is not optional');
  if (!checks.inFooter) problems.push('the two footer controls are not in the footer');
  if (!/^Powered by PonderDev$/.test(String(checks.siteText))) {
    problems.push('the PonderDev credit is wrong or missing: ' + checks.siteText);
  }
  if (!/^Licences and credits$/.test(String(checks.licencesText))) {
    problems.push('the licences control is wrong or missing: ' + checks.licencesText);
  }
  // The kit's footer (decided 2026-11-20): the licences on the left, the
  // promise in the middle and the credit on the right.
  if (!checks.licencesFirst) problems.push('the footer is the licences, then the promise, then the credit: the order is wrong');
  if (checks.promise !== 'Nothing is uploaded, and your originals are never touched.') problems.push('the footer promise is wrong: ' + checks.promise);
  if (checks.languageButton !== (checks.offered.length > 1)) problems.push(`the language button should show only when more than one language is offered: ${checks.offered.join(', ')} / ${checks.languageButton}`);
  // The main side answers the language it is told (kit/lang.cjs through the bridge).
  const told = await win.webContents.executeJavaScript(`window.justsort.language('en')`);
  if (told !== 'en') problems.push('main did not take the window\'s language: ' + told);
  if (!checks.valuesOk) problems.push(`the bridge's version and folderButton should be a string and a boolean: ${checks.version} / ${checks.folderButton}`);
  if (checks.folderButton !== (process.platform !== 'darwin')) problems.push('folderButton should be true everywhere but a Mac: ' + checks.folderButton);

  await checkTheWindow(win);
  await checkLanguageSwitch(win);
  await checkYourTurn(win);
  await checkBehaviour(win);

  if (shot) fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());

  console.log(problems.length
    ? 'PROBLEMS:\n  ' + problems.join('\n  ')
    : 'window ok: ' + JSON.stringify(checks));
  app.exit(problems.length ? 1 : 0);
});

setTimeout(() => { console.error('timed out'); app.exit(2); }, 420000);
