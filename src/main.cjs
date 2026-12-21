'use strict';

/*
 * The wiring, and nothing else.
 *
 * Lifecycle, window options, the licences window, reveal, open-site, the media
 * scheme, and then Just Sort's own handlers at the bottom. Everything this app
 * decides is in src/plan.js and everything it does is in src/engine.cjs,
 * neither of which knows Electron exists, so src/cli.cjs is a wrapper rather
 * than a second implementation and the two cannot drift apart.
 *
 * Just Sort: get a pile of any files (photos, videos, music, documents) into
 * folders the person makes, a few at a time. Sorting by date is an option.
 * Nothing moves until the person says, every move is logged, and one click
 * undoes it. It all happens on your own machine.
 *
 * Two rules hold throughout. The files you pick are only read until you press
 * apply, and the app never touches the network: no updater, no telemetry, no
 * version check. The single thing that can leave this machine is a browser
 * being told to open ponderdev.com, from one hardcoded handler that takes no
 * arguments.
 */

const { app, BrowserWindow, screen, ipcMain, dialog, shell, protocol, session, nativeImage } = require('electron');
// The frame: a dark title bar of the app's own on Windows and Linux, the traffic lights on a Mac.
const { frame, dress } = require('./kit/window.cjs');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { Readable } = require('node:stream');

const planLib = require('./plan.js');
const engine = require('./engine.cjs');
const binaries = require('./binaries.cjs');
const guards = require('./guards.cjs');
const place = require('./place.cjs');

// The window's language on this side too, so a picker's title and a question
// the main side asks say the same language as the page. The window tells it
// the language as it starts; until then it is English.
const { language } = require('./kit/lang.cjs');
const { offerMenuEntry } = require('./kit/desktop.cjs');
// Your turn in a flow (CONTRACT.md section 13): the belt opens this window with files handed in.
const { create: createTurn } = require('./kit/turn.cjs');
const { family } = require('./kit/family.cjs');
const words = language({
  ipcMain, shell,
  strings: require('./renderer/strings.js'),
  issues: 'https://github.com/ponder-dev/just-sort/issues',
  tool: 'Just Sort',
});
// plan and the engine say things through the same words, so refusals and
// errors arrive in the window's language (the command line never hands words
// over, and stays English).
planLib.useWords(words);
// A sibling's page on ponderdev.com, by id only.
family({ ipcMain, shell });

let win = null;
// The flow the window was opened for, if any (made in registerHandlers, before the first window).
let beltTurn = null;

// The tool's own version, from its package.json, for the start screen. Not
// app.getVersion(): run by a test or a harness, Electron reports its own.
const APP_VERSION = (() => {
  try { return require(path.join(__dirname, '..', 'package.json')).version; } catch (e) { return app.getVersion(); }
})();

// Windows starts an Open window in Downloads, which is usually empty and
// filtered to nothing, so every Open window here starts in the folder of the
// last file chosen (from a dialog or a drop), else Documents.
let lastOpenDir = null;
let licenceWindow = null;

/*
 * The one long job that can be running, so that cancelling it needs no handle
 * passed back and forth through the bridge. This app does one thing at a time
 * on purpose.
 */
let running = null;
// A second call while one runs is refused, so the first keeps its Stop and its lock on the folders.
const beginJob = () => guards.startJob(running, () => engine.control(), words.t('Files are being moved. Wait for them, or stop the move first.'));

// The plan being worked on lives here, not in the page: it can be tens of
// thousands of files, and the page only needs a view of it. `history` is the
// list of pass 2 choices, so Z can take the last one back.
let current = null;
let history = [];
let lastResult = null;
// The quick sort: the automatic pass then the hand pass, held by the engine (hand.cjs).
let quick = null;
let lastTargetDir = null;
// Folders files may be put into (see requireTarget).
const granted = new Set();

/** Send to the page, if there is still a page. */
function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/* --- serving the files to the page ------------------------------------- */

/*
 * The page is loaded from disk and has to show what the person using the app
 * picked, so something has to bridge the two. The tempting shortcut is
 * webSecurity: false, which lets any page read any file and is not a shortcut,
 * it is turning the wall off. Instead there is one scheme, and it serves
 * exactly the files that were chosen in the file dialog or dropped on the
 * window.
 *
 * The allowlist is the whole point. A protocol handler that will stream any
 * absolute path is a file read primitive dressed up as a convenience, so this
 * one resolves symlinks at both ends and refuses anything it was not handed.
 */
const MEDIA_SCHEME = 'justsort-media';
const allowed = new Set();

// Registered before the app is ready, which is the only time this can happen.
// standard so relative URLs and origins behave, secure so the page is not
// downgraded to mixed content, supportFetchAPI and stream so a <video> or an
// <audio> can ask for byte ranges and seek.
protocol.registerSchemesAsPrivileged([{
  scheme: MEDIA_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);

/*
 * The scheme serves only what is granted: a file of the pile the person
 * picked, or a picture the engine made of one (see sort-files). The window
 * test shows it refusing any other absolute path.
 */
const MEDIA_TYPES = {
  '.txt': 'text/plain', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.avif': 'image/avif', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.aif': 'audio/aiff', '.aiff': 'audio/aiff',
};

/** Add picked files to the set the media scheme will serve. */
function allowMedia(paths) {
  for (const p of paths) {
    try {
      allowed.add(fs.realpathSync(path.resolve(p)));
    } catch (err) {
      // A file that cannot be resolved cannot be served either, so there is
      // nothing to record and nothing to report here.
    }
  }
  return paths;
}

/** Throws unless every path came out of the file dialog or a drop. */
function requireAllowed(paths) {
  for (const p of paths) {
    let real;
    try {
      real = fs.realpathSync(path.resolve(p));
    } catch (err) {
      // A path nobody chose is refused as such, whether it exists or not, so the page learns nothing about it.
      // A chosen file that has since gone is found by its nearest folder that is left (/var is /private/var on a Mac).
      if (!allowed.has(guards.realOrNearest(p))) throw new Error(words.t('That file was not one you chose, so it will not be opened'));
      throw new Error(words.t('Cannot read {name}', { name: path.basename(String(p)) }));
    }
    if (!allowed.has(real)) throw new Error(words.t('That file was not one you chose, so it will not be opened'));
  }
}

/**
 * Taking in what was dropped, or handed over by a flow: the same act as picking it, so it grants
 * the same permission. Returns the paths that resolved on disk.
 */
function admitPaths(paths) {
  const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string');
  allowMedia(list);
  const admitted = list.filter((p) => {
    try { return allowed.has(fs.realpathSync(path.resolve(p))); } catch (err) { return false; }
  });
  if (admitted.length) lastOpenDir = path.dirname(admitted[0]);
  return admitted;
}

function mediaUrl(file) {
  // Kept in the query rather than the path because a standard scheme
  // normalises its path, and a Windows path or one containing ".." must
  // survive the round trip byte for byte.
  return `${MEDIA_SCHEME}://file/?p=${encodeURIComponent(file)}`;
}

/**
 * Answers the media scheme, with byte ranges, so a long file can be scrubbed.
 * Called once the app is ready. Exported so the window test registers the
 * same handler the app uses rather than a stand-in written to pass.
 */
function serveMedia() {
  // Nothing in this app wants a camera, a microphone, a notification or a
  // location, so no request for one can be genuine.
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, done) => done(false));

  protocol.handle(MEDIA_SCHEME, async (request) => {
    const asked = new URL(request.url).searchParams.get('p');
    if (!asked) return new Response('No file asked for', { status: 400 });

    let file;
    try {
      file = fs.realpathSync(path.resolve(asked));
    } catch (err) {
      return new Response('Not found', { status: 404 });
    }
    if (!allowed.has(file)) return new Response('Not yours to read', { status: 403 });

    const stat = await fsp.stat(file);
    const type = MEDIA_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';

    // Chromium asks for ranges as soon as anyone drags a playhead, and a
    // handler that answers 200 with the whole file every time makes scrubbing
    // a long file feel broken.
    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.get('range') || '').trim());
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else {
        start = Math.max(0, stat.size - Number(range[2]));
      }
      if (start > end || start >= stat.size) {
        return new Response('Range not satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${stat.size}` },
        });
      }
      status = 206;
    }

    const headers = {
      'Content-Type': type,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      // Local files only, so there is nowhere for this to be cached to.
      'Cache-Control': 'no-store',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;

    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status, headers });
  });
}

/* --- ffmpeg ------------------------------------------------------------ */

// The family's pinned ffmpeg sits in vendor/ffmpeg while developing and in the
// app's resources once packed. A packed app never falls back to whatever ffmpeg
// is on the machine: someone who installed this app is owed the build it was
// tested with. A checkout may use JUSTSORT_FFMPEG or the PATH. Without any, the
// window still works: a video or a sound is a card that plays.
function vendorDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'ffmpeg')
    : path.join(__dirname, '..', 'vendor', 'ffmpeg');
}

function ffmpegPath() {
  return binaries.resolve('ffmpeg', [vendorDir()], !app.isPackaged);
}

/* --- wiring ------------------------------------------------------------ */

// The window options live out here so the window test can build its window
// from the same object the app does. A test that writes its own options is
// testing its own options.
const WINDOW_OPTIONS = {
  // Wide enough for nine at a time and a row of folders (the utility layout's 720 is not), and short
  // enough for a laptop: the sorting screen is laid out to fit the smallest size without scrolling.
  width: 1040,
  height: 700,
  minWidth: 900,
  minHeight: 600,
  // The kit's frame: the title bar, and backgroundColor (the kit's --bg, so
  // nothing flashes while the page loads). The window test compares them.
  ...frame(),
  webPreferences: {
    preload: path.join(__dirname, 'preload.cjs'),
    contextIsolation: true,
    nodeIntegration: false,
    // The version, for the start screen. A sandboxed preload cannot read
    // package.json, so it arrives on the window's argv and the preload hands
    // it over as bridge.version.
    additionalArguments: ['--app-version=' + APP_VERSION],
  },
};

// A laptop at 1366x768 has about 728 pixels of height left for a window once
// the taskbar (or the menu bar and Dock) is taken off, and a window opened
// taller than that put the bottom of the screen, the main button included,
// out of reach under the taskbar. So the window, and its minimum, are fitted
// to the work area of the screen it opens on.
function fitToScreen(opts) {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const fit = { ...opts };
  for (const [key, side] of [['width', 'width'], ['height', 'height'], ['minWidth', 'width'], ['minHeight', 'height']]) {
    if (typeof fit[key] === 'number') fit[key] = Math.min(fit[key], area[side]);
  }
  return fit;
}

// The engine draws previews; this gives it the two things only the app has:
// the media scheme (so the page can load a picture or play a file) and the
// system's own thumbnailer (the shell's, on Windows and on a Mac).
const previewOptions = (extra = {}) => ({
  ffmpeg: ffmpegPath(),
  toUrl: (file) => { allowMedia([file]); return mediaUrl(file); },
  nativeThumbnail: async (file, size) => {
    if (typeof nativeImage.createThumbnailFromPath !== 'function') return null;
    const img = await nativeImage.createThumbnailFromPath(file, { width: size, height: size });
    return img && !img.isEmpty() ? img.toPNG() : null;
  },
  ...extra,
});
const shownOf = (p) => ({
  how: p.how, url: p.url, playUrl: p.playUrl, text: p.text, peaks: p.peaks, seconds: p.seconds,
  pages: p.pages, page: p.page, canPage: p.canPage, note: p.note,
});


/**
 * What is in the pile, by kind, for the start screen: how many of each, and a small picture of one
 * (the first of its kind, made now by the engine's own preview, never kept beside the files). A
 * picture that takes more than a few seconds is left out, so the screen never waits on one video.
 */
const KIND_ORDER = ['image', 'video', 'audio', 'document', 'text', 'other'];
async function kindsOf(files) {
  const by = new Map();
  for (const f of files) {
    const named = f.kind || planLib.kindOf(f.name || f.path);
    const kind = KIND_ORDER.includes(named) ? named : 'other';
    if (!by.has(kind)) by.set(kind, { kind, count: 0, bytes: 0, sample: f.path });
    const k = by.get(kind);
    k.count += 1;
    k.bytes += f.bytes || 0;
  }
  const kinds = KIND_ORDER.filter((k) => by.has(k)).map((k) => by.get(k));
  await Promise.all(kinds.map(async (k) => {
    const shown = await Promise.race([
      engine.preview(k.sample, previewOptions({ size: 200 })).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    k.shown = shown ? shownOf(shown) : null;
    k.name = path.basename(k.sample);
    delete k.sample;
  }));
  return kinds;
}

/*
 * Exported so test/window.test.cjs can register the same handlers against its
 * own window. Without that the test would be checking a renderer that has
 * nothing to talk to, and would miss a handler going missing here.
 */
function registerHandlers({ argv = process.argv } = {}) {
  // Read before the first window is made. The files handed in go through the same
  // door a dropped file does, the folders Just Sort makes go inside the flow's
  // folder, and once the person says Done or Skip the window closes itself (a
  // test keeps it open).
  beltTurn = createTurn({
    app, ipcMain, tool: 'justsort', argv,
    admit: (paths) => admitPaths(paths),
    getWindow: () => win,
    afterAnswer: () => { if (process.env.JUST_TEST_NO_WINDOW !== '1') setTimeout(() => app.quit(), 1500); },
  });

  // Nothing in this app navigates and nothing opens a second window of its
  // own, so both are refused rather than filtered. There is no allowlist to
  // get wrong if there is no allowlist.
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (e) => e.preventDefault());
  });

  // Dropping a file is the same act of choosing as picking one, so it grants
  // the same permission. The paths can only have come from webUtils in the
  // preload, and allowMedia drops anything that does not resolve on disk.
  ipcMain.handle('admit-dropped', async (_e, paths) => admitPaths(paths));

  ipcMain.handle('reveal', (_e, file) => shell.showItemInFolder(path.resolve(String(file))));

  // Takes no argument on purpose. A handler that accepts a URL and passes it
  // to the operating system hands the page whatever the OS will open, which
  // is a great deal more than a web address. There is one destination and it
  // is written here.
  ipcMain.handle('open-site', () => shell.openExternal('https://ponderdev.com'));

  // The GPL wants its notices readable by whoever has the app, not just by
  // whoever finds the repo, so they open in a local window of their own. Also
  // a local file, also no network.
  ipcMain.handle('open-licences', () => {
    if (licenceWindow && !licenceWindow.isDestroyed()) return licenceWindow.focus();
    licenceWindow = new BrowserWindow({
      width: 720,
      height: 680,
      title: words.t('Licences and credits'),
      ...frame(),
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    dress(licenceWindow);
    licenceWindow.setMenuBarVisibility(false);
    licenceWindow.loadFile(path.join(__dirname, 'renderer', 'licenses.html'));
  });

  /* --- Just Sort's own handlers --------------------------------------- */

  /*
   * What the page may name, and why it is not just "any path".
   *
   * Folders to sort come from the picker or a drop (requireAllowed). Folders
   * files may be moved INTO come from a picker too, or from a saved bucket
   * set the person made, or from main's own suggestion beside what they
   * dropped: they go in `granted`, and a path the page invents is refused.
   * A file named by the page must be one the current plan already holds.
   * Nothing here takes a URL or a command.
   */

  ipcMain.handle('pick-items', async () => {
    const chosen = await dialog.showOpenDialog(win, {
      title: words.t('What should be sorted (a folder, or several files)'),
      buttonLabel: 'Choose',
      defaultPath: lastOpenDir || app.getPath('pictures'),
      properties: process.platform === 'darwin'
        ? ['openFile', 'openDirectory', 'multiSelections']
        : ['openFile', 'multiSelections'],
    });
    if (chosen.canceled || !chosen.filePaths.length) return [];
    lastOpenDir = path.dirname(chosen.filePaths[0]);
    return allowMedia(chosen.filePaths);
  });

  ipcMain.handle('pick-folder', async () => {
    const chosen = await dialog.showOpenDialog(win, {
      title: words.t('Which folder should be sorted (several at once is fine)'),
      buttonLabel: 'Choose',
      defaultPath: lastOpenDir || app.getPath('pictures'),
      properties: ['openDirectory', 'multiSelections'],
    });
    if (chosen.canceled || !chosen.filePaths.length) return [];
    lastOpenDir = path.dirname(chosen.filePaths[0]);
    return allowMedia(chosen.filePaths);
  });

  // A folder to put things in: the destination, or a bucket.
  ipcMain.handle('pick-target', async (_e, what) => {
    const chosen = await dialog.showOpenDialog(win, {
      title: what === 'bucket' ? words.t('Which folder should this bucket put files in') : words.t('Where should the sorted folders go'),
      buttonLabel: words.t('Use this folder'),
      defaultPath: lastTargetDir || lastOpenDir || app.getPath('pictures'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (chosen.canceled || !chosen.filePaths.length) return null;
    lastTargetDir = path.dirname(chosen.filePaths[0]);
    return grant(chosen.filePaths[0]);
  });

  // Takes the folders that were chosen or dropped, and says what is in them
  // without deciding anything: counts, and what is left out and why.
  ipcMain.handle('look-at', async (_e, paths) => {
    const list = (Array.isArray(paths) ? paths : []).map(String);
    requireAllowed(list);
    if (!list.length) return { mode: 'nothing' };

    running = beginJob();
    try {
      const scanned = await engine.scan(list, { ctl: running, onProgress: (p) => send('progress', p) });
      if (!scanned.files.length && !scanned.excluded.length) {
        return { mode: 'empty', names: list.map((p) => path.basename(p)) };
      }
      // In a flow the folders go inside the flow's folder, whatever the pile is called.
      const suggested = beltTurn && beltTurn.workDir ? beltTurn.workDir : suggestDest(list);
      grant(suggested);
      return {
        mode: 'sort',
        paths: list,
        names: list.map((p) => path.basename(p)),
        files: scanned.counts.files,
        bytes: scanned.counts.bytes,
        excluded: scanned.excluded.length,
        excludedByReason: scanned.counts.byReason || {},
        excludedList: scanned.excluded.slice(0, 300).map((x) => ({ path: x.path, name: x.name, reason: x.reason, detail: x.detail })),
        excludedMore: Math.max(0, scanned.excluded.length - 300),
        dest: suggested,
        inFlow: Boolean(beltTurn && beltTurn.workDir),
        kinds: await kindsOf(scanned.files),
      };
    } catch (err) {
      if (running && running.cancelled) return { mode: 'nothing', cancelled: true };
      throw err;
    } finally {
      running = null;
    }
  });

  // Pass 1: read the dates, find the duplicates, and make the plan. Writes
  // nothing. The plan stays here; the page gets a view of it.
  ipcMain.handle('build-plan', async (_e, request) => {
    const req = request || {};
    const roots = (Array.isArray(req.paths) ? req.paths : []).map(String);
    requireAllowed(roots);
    const dest = requireTarget(req.dest);
    const opts = {
      dest,
      by: req.by === 'month' ? 'month' : 'year',
      fileDate: req.fileDate === 'place' ? 'place' : 'ask',
      duplicates: req.duplicates === 'trash' ? 'trash' : 'follow',
      // The most differing bits (of 256) for two pictures to count as look-alikes.
      near: req.near ? Math.max(0, Math.min(128, Math.round(Number(req.nearThreshold) || 10))) : undefined,
    };
    running = beginJob();
    try {
      current = await engine.buildPlan(roots, { ...opts, ctl: running, onProgress: (p) => send('progress', p) });
      history = [];
      lastResult = null;
      return planView(current);
    } catch (err) {
      if (running && running.cancelled) return { cancelled: true };
      throw err;
    } finally {
      running = null;
    }
  });

  ipcMain.handle('plan-view', () => (current ? planView(current) : null));

  /* --- pass 2, by hand ------------------------------------------------- */

  // Where pass 2 stands, and what to show next. The queue is the plan's own
  // (copies folded into their first, in date order), minus what is chosen.
  ipcMain.handle('hand-state', async () => handState());

  ipcMain.handle('describe', async (_e, file) => {
    const item = itemFor(file);
    const info = await engine.describeFile(item.path);
    return preview(info);
  });

  // choice: { to: folder }, { skip: true }, or null to take it back.
  ipcMain.handle('choose', async (_e, request) => {
    if (!current) throw new Error(words.t('There is no plan to choose in.'));
    const file = String((request && request.path) || '');
    const item = itemFor(file);
    let choice = request && request.choice;
    if (choice && choice.skip) choice = { skip: true };
    else if (choice && choice.to) choice = { to: requireTarget(choice.to) };
    else choice = null;
    history.push({ path: item.path, before: item.choice || null });
    current = planLib.choose(current, item.path, choice);
    return handState();
  });

  // Z: takes back the last choice (or skip), and shows that file again.
  ipcMain.handle('unchoose', async () => {
    if (!current) throw new Error(words.t('There is no plan to take a choice back in.'));
    const last = history.pop();
    if (last) current = planLib.choose(current, last.path, last.before);
    return handState(last ? last.path : null);
  });

  /* --- near-duplicates: look-alikes, side by side ----------------------- */

  // The groups, with what the compare view shows for each file. Each file is
  // made servable here, because it is one the plan already holds.
  ipcMain.handle('near-groups', async () => {
    if (!current) return [];
    const byPath = new Map(current.items.map((it) => [it.path, it]));
    return (current.near || []).map((g) => ({
      id: g.id,
      best: g.best,
      items: g.items.map((p) => {
        const it = byPath.get(p) || {};
        allowMedia([p]);
        return {
          path: p, name: it.name || path.basename(p), bytes: it.bytes,
          date: it.date || null, width: it.width || null, height: it.height || null,
          sharpness: Number.isFinite(it.sharpness) ? it.sharpness : null,
          url: mediaUrl(p),
          trash: !!it.reject,
        };
      }),
    }));
  });

  // keep: the file to keep (the rest of the group go to the trash), or null to
  // keep them all. Undone the way any choice is: by choosing again, or by
  // Undo this sort once applied.
  ipcMain.handle('near-keep', async (_e, request) => {
    if (!current) throw new Error(words.t('There is no plan to choose in.'));
    const id = request && request.group;
    const group = (current.near || []).find((g) => g.id === id);
    if (!group) throw new Error(words.t('That group is not in the plan'));
    const keep = request && request.keep ? itemFor(request.keep).path : null;
    if (keep && !group.items.includes(keep)) throw new Error(words.t('That file is not in the group'));
    current = planLib.keepNear(current, id, keep);
    return planView(current);
  });

  /* --- bucket sets ------------------------------------------------------ */

  ipcMain.handle('bucket-sets', async () => engine.listBucketSets());
  ipcMain.handle('bucket-load', async (_e, name) => {
    const buckets = await engine.loadBucketSet(String(name));
    // A set the person saved themselves names folders they chose before, so
    // loading it is the same act of choosing.
    for (const folder of Object.values(buckets || {})) grant(folder);
    return buckets;
  });
  ipcMain.handle('bucket-save', async (_e, name, buckets) => {
    const clean = {};
    for (const [key, folder] of Object.entries(buckets || {})) {
      if (/^[1-9]$/.test(key) && typeof folder === 'string' && folder) clean[key] = requireTarget(folder);
    }
    await engine.saveBucketSet(String(name), clean);
    return engine.listBucketSets();
  });
  ipcMain.handle('bucket-delete', async (_e, name) => {
    await engine.deleteBucketSet(String(name));
    return engine.listBucketSets();
  });

  /* --- apply and undo --------------------------------------------------- */

  // dryRun: true only counts and lists what would happen; nothing is written.
  ipcMain.handle('apply', async (_e, request) => {
    if (!current) throw new Error(words.t('There is no plan to apply.'));
    const dryRun = !!(request && request.dryRun);
    running = beginJob();
    try {
      const result = await engine.applyPlan(current, {
        dryRun,
        // The engine's own trash says where each file went (the Mac's Bin, or
        // JUSTSORT_TRASH_DIR), so undo can bring it back. Only Windows' Recycle
        // Bin, which gives no path, goes through Electron, and undo says so.
        trash: process.platform === 'win32' && !process.env.JUSTSORT_TRASH_DIR
          ? (file) => shell.trashItem(file).then(() => null)
          : (file) => engine.systemTrash(file),
        ctl: running,
        onProgress: (p) => send('progress', p),
      });
      const view = {
        dryRun,
        log: result.log || null,
        moved: result.moved, trashed: result.trashed, copiesMoved: result.copiesMoved,
        left: result.left, skipped: result.skipped, failed: result.failed,
        bytes: result.bytes,
        errors: (result.errors || []).slice(0, 50),
        summary: engine.summary(result, current),
        dest: current.dest,
      };
      if (!dryRun) lastResult = view;
      return view;
    } catch (err) {
      if (running && running.cancelled) return { cancelled: true };
      throw err;
    } finally {
      running = null;
    }
  });

  ipcMain.handle('logs', async () => engine.listLogs());

  // file: one of the logs listed above, or null for the newest that can still
  // be undone.
  ipcMain.handle('undo', async (_e, file) => {
    let log = null;
    if (file) {
      const known = (await engine.listLogs()).map((l) => l.file);
      if (!known.includes(String(file))) throw new Error(words.t('That is not one of the logs this app wrote.'));
      log = String(file);
    }
    running = beginJob();
    try {
      const result = await engine.undo(log, { ctl: running, onProgress: (p) => send('progress', p) });
      lastResult = null;
      return {
        log: result.log, restored: result.restored, missing: result.missing, conflicts: result.conflicts,
        trashLeft: result.trashLeft, foldersRemoved: result.foldersRemoved,
        errors: (result.errors || []).slice(0, 50),
      };
    } catch (err) {
      if (running && running.cancelled) return { cancelled: true };
      throw err;
    } finally {
      running = null;
    }
  });

  /* --- sorting by hand: the whole pile, a few files at a time ------------

     The engine's session (hand.cjs) holds the state. Nothing here takes a
     file the session does not already hold or a folder the person did not
     choose: files are named by paths the session listed, folders by the id
     the session gave them, and a folder the person picks is granted first
     (pick-target). Every address the page is given for a file or a picture
     of it is granted to the media scheme as it is made. */

  // Folders are not changed, and the session is not dropped, while files are moving into them.
  const notWhileMoving = () => guards.notWhileRunning(running, words.t('Files are being moved. Wait for them, or stop the move first.'));

  const needQuick = () => {
    if (!quick) throw new Error(words.t('Start by saying which files to sort.'));
    return quick;
  };

  // request: { paths, dest?, byDate?, by?, fileDate?, duplicates?, dateInside? }.
  // Reads the pile. Nothing moves, unless byDate is on (off by default): then
  // the automatic pass into year folders runs first, over the whole pile.
  ipcMain.handle('sort-start', async (_e, request) => {
    const req = request || {};
    const roots = (Array.isArray(req.paths) ? req.paths : []).map(String);
    requireAllowed(roots);
    // In a flow the folders are made inside the flow's folder, and nowhere else.
    const dest = beltTurn && beltTurn.workDir ? grant(beltTurn.workDir)
      : (req.dest ? requireTarget(req.dest) : grant(suggestDest(roots)));
    const d = engine.SORT_DEFAULTS;
    const ffmpeg = ffmpegPath() || undefined;
    const session = engine.createSession({ trash: sortTrash(), ffmpeg, onChange: rememberPlace });
    running = beginJob();
    try {
      const result = await session.start(roots, {
        dest,
        byDate: req.byDate === true,
        dateInside: req.dateInside,
        by: req.by === 'month' ? 'month' : d.by,
        fileDate: req.fileDate === 'place' ? 'place' : d.fileDate,
        duplicates: req.duplicates === 'trash' ? 'trash' : d.duplicates,
        ffmpeg,
        ctl: running, onProgress: (p) => send('progress', p),
      });
      quick = session;
      grant(dest);
      return { ...result, errors: (result.errors || []).slice(0, 50), dest, defaults: d };
    } catch (err) {
      if (running && running.cancelled) return { cancelled: true };
      throw err;
    } finally {
      running = null;
    }
  });

  /* --- your place: saved as you sort, offered again when the app is opened ---

     The session hands its state to rememberPlace after every change, and that
     goes to one small file in the app's own data folder (place.cjs). Nothing
     here takes a path from the page except the pile the person drops, which is
     only compared with the saved one. Carrying on reads the saved file, checks
     each file against the disk, and builds the session from what is still
     there: the page never names a file or a folder for it. */

  // { paths?: [what was just dropped] }. Is there a place to carry on from, and what does it say?
  ipcMain.handle('place-find', async (_e, request) => {
    if (beltTurn && beltTurn.workDir) return { mode: 'none' };
    const found = place.load(placeDir(), savedPlaceNote());
    if (found.state === 'none') return { mode: 'none' };
    if (found.state === 'damaged') return { mode: 'damaged', note: found.note };
    const dropped = request && Array.isArray(request.paths) ? request.paths.map(String) : null;
    if (dropped && !place.samePile(found.snap, dropped, guards.realOrNearest)) return { mode: 'other' };
    let c;
    try { c = place.clean(found.snap, { dataDir: engine.dataDir() }); } catch { return { mode: 'damaged', note: savedPlaceNote() }; }
    let added = 0;
    try { added = (await engine.createSession({}).newSince(found.snap)).length; } catch { /* nothing new is known */ }
    return {
      mode: 'offer', sorted: c.sorted, left: c.left + added, total: c.total + added, dropped: c.dropped, droppedNames: c.droppedNames, added,
      names: found.snap.roots.map((r) => path.basename(r)), savedAt: found.snap.savedAt,
    };
  });

  // Carries on: the same kind of answer as sort-start, from the saved place.
  ipcMain.handle('place-resume', async () => {
    notWhileMoving();
    const found = place.load(placeDir(), savedPlaceNote());
    if (found.state !== 'ok') throw new Error(found.note || words.t('There is no saved place to carry on from.'));
    const ffmpeg = ffmpegPath() || undefined;
    const session = engine.createSession({ trash: sortTrash(), ffmpeg, onChange: rememberPlace });
    const result = await session.carryOn(found.snap);
    quick = session;
    allowMedia(result.roots);
    for (const f of session.snapshot().sets.flatMap((x) => [x.base, x.override, ...x.folders.map((y) => y.path)])) if (f) grant(f);
    grant(result.dest);
    return { ...result, errors: [], defaults: engine.SORT_DEFAULTS };
  });

  // Start fresh: the saved place is forgotten. Nothing is undone and no file moves.
  ipcMain.handle('place-forget', () => { notWhileMoving(); place.clear(placeDir()); return true; });

  // Where the person is: the pass, its counts, and the path for a breadcrumb.
  ipcMain.handle('sort-pass', () => needQuick().pass());
  ipcMain.handle('sort-leave', () => needQuick().leave());
  ipcMain.handle('sort-goto', (_e, id) => needQuick().goTo(id));

  // { offset?, limit?, state?: 'waiting' | 'skipped' }. A page of the current
  // pass's files, each with what the window needs to draw it (see preview.cjs):
  // how, url, playUrl, text, peaks, seconds, pages, note.
  ipcMain.handle('sort-files', async (_e, request) => {
    const session = needQuick();
    const page = session.files(request || {});
    // Big enough for the tile it fills: three at a time have the room, nine are small.
    const size = Math.max(200, Math.min(1000, Math.floor(Number(request && request.size)) || 480));
    page.items = await Promise.all(page.items.map(async (it) => {
      let shown;
      try { shown = shownOf(await session.preview(it.path, previewOptions({ size }))); } catch (err) { shown = { how: 'card', url: null, playUrl: null, text: null, peaks: null, seconds: null, pages: null, page: null, canPage: false, note: null }; }
      return { ...it, ...shown };
    }));
    return page;
  });

  // { path, page?, size? }. One file of the current pass, bigger or at another
  // page (a PDF), for the big preview.
  ipcMain.handle('sort-preview', async (_e, request) => {
    const req = request || {};
    const shown = await needQuick().preview(req.path, previewOptions({ size: Math.min(2000, Number(req.size) || 1000), page: req.page }));
    return { path: shown.path, name: shown.name, bytes: shown.bytes, kind: shown.kind, ...shownOf(shown) };
  });

  /*
   * "Open in its own app", the way out for a file the window cannot show. Only a file of the pass the
   * person is in, and never a program: opening a file asks the system to run whatever it is, so a
   * file that would start something (an app, a script, an installer) is shown in its folder instead.
   */
  ipcMain.handle('sort-open', async (_e, file) => {
    const session = needQuick();
    const full = path.resolve(String(file));
    if (!session.lists(full)) throw new Error(words.t('{name} is not one of the files being sorted.', { name: path.basename(full) }));
    if (guards.isRunnable(full)) { shell.showItemInFolder(full); return { opened: false, shown: true }; }
    const failed = await shell.openPath(full);
    if (failed) { shell.showItemInFolder(full); return { opened: false, shown: true, why: failed }; }
    return { opened: true, shown: false };
  });

  ipcMain.handle('sort-folders', () => needQuick().folders());
  ipcMain.handle('sort-folder-make', (_e, name) => { notWhileMoving(); return needQuick().makeFolder(name); });
  // A folder that is already there: pick it with pick-target first, then add it.
  ipcMain.handle('sort-folder-add', (_e, folder) => needQuick().addFolder(requireTarget(folder)));
  ipcMain.handle('sort-folder-rename', (_e, request) => { notWhileMoving(); return needQuick().renameFolder(request && request.id, request && request.name); });
  ipcMain.handle('sort-folder-remove', (_e, id) => { notWhileMoving(); return needQuick().removeFolder(id); });

  ipcMain.handle('sort-skip', (_e, paths) => needQuick().skip(paths));
  ipcMain.handle('sort-unskip', (_e, paths) => needQuick().unskip(paths));

  // Runs a call that moves files, so it can be cancelled and reports progress.
  const moving = (call) => async (_e, request) => {
    const session = needQuick();
    running = beginJob();
    try {
      const r = await call(session, request, { ctl: running, onProgress: (p) => send('progress', p) });
      return { ...r, errors: (r.errors || []).slice(0, 50) };
    } catch (err) {
      if (running && running.cancelled) return { cancelled: true };
      throw err;
    } finally {
      running = null;
    }
  };

  // { folder: id, paths: [files of the current pass] }
  ipcMain.handle('sort-move', moving((s, req, o) => s.move(req && req.folder, req && req.paths, o)));
  // The end of a pass: look at the skipped ones now, or put them in a folder named To review.
  ipcMain.handle('sort-review-skipped', () => needQuick().reviewSkipped());
  ipcMain.handle('sort-park-skipped', moving((s, _req, o) => s.parkSkipped(o)));
  // Sort again: a new pass inside one of the person's folders.
  ipcMain.handle('sort-again', async (_e, folderId) => {
    const session = needQuick();
    running = beginJob();
    try {
      return await session.sortAgain(folderId, { ctl: running, onProgress: (p) => send('progress', p) });
    } catch (err) {
      if (running && running.cancelled) return { cancelled: true };
      throw err;
    } finally {
      running = null;
    }
  });
  // { by?: 'month' | 'year', folders?: [ids] }. Each folder's files into dated folders inside it.
  ipcMain.handle('sort-dates-inside', moving((s, req, o) => s.datesInside({ ...(req || {}), ...o })));
  ipcMain.handle('sort-set-dates-inside', (_e, mode) => needQuick().setDateInside(mode));

  ipcMain.handle('sort-undo-last', moving((s, _req, o) => s.undoLast(o)));
  ipcMain.handle('sort-undo-pass', moving((s, _req, o) => s.undoPass(o)));
  ipcMain.handle('sort-undo-all', moving((s, _req, o) => s.undoAll(o)));

  ipcMain.handle('sort-summary', () => needQuick().summary());
  // Starts over for another pile. Nothing on disk changes.
  ipcMain.handle('sort-forget', () => { notWhileMoving(); quick = null; return true; });

  // Takes no argument. One thing runs at a time and this stops it.
  ipcMain.handle('cancel', () => {
    if (running) running.cancel();
    return true;
  });
}

/* --- helpers for the handlers above ----------------------------------- */

/**
 * The engine's own trash says where each file went (the Mac's Bin, or
 * JUSTSORT_TRASH_DIR), so undo can bring it back. Only Windows' Recycle Bin,
 * which gives no path, goes through Electron, and undo says so.
 */
function sortTrash() {
  return process.platform === 'win32' && !process.env.JUSTSORT_TRASH_DIR
    ? (file) => shell.trashItem(file).then(() => null)
    : (file) => engine.systemTrash(file);
}

const savedPlaceNote = () => words.t('Your saved place could not be read, so it was left out. Start sorting again.');

/** The app's own data folder, where the saved place lives. */
const placeDir = () => app.getPath('userData');

/** Called by the session after every change. A place that cannot be saved never stops the sorting. */
function rememberPlace(snap) {
  if (beltTurn && beltTurn.workDir) return;   // a step in a flow is not a sort to come back to
  try { place.save(placeDir(), snap); } catch { /* the next change tries again */ }
}

/** A folder files may go into: add it to what the page may name. */
function grant(folder) {
  const resolved = path.resolve(String(folder));
  granted.add(resolved);
  return resolved;
}

/** Throws unless the folder was picked, loaded from a saved set, suggested by main, or sits inside one that was. */
function requireTarget(folder) {
  const resolved = path.resolve(String(folder || ''));
  if (!folder) throw new Error(words.t('Choose a folder first.'));
  for (const g of granted) {
    if (resolved === g || resolved.startsWith(g + path.sep)) return resolved;
  }
  throw new Error(words.t('That folder was not one you chose, so nothing will be put in it'));
}

/** Beside the first thing dropped: "Holiday sorted" next to "Holiday". */
function suggestDest(paths) {
  const first = path.resolve(paths[0]);
  const parent = path.dirname(first);
  let stat = null;
  try { stat = fs.statSync(first); } catch (err) { /* named below */ }
  const name = stat && stat.isDirectory() ? path.basename(first) : 'Photos';
  return path.join(stat && stat.isDirectory() ? parent : parent, `${name} sorted`);
}

/** A file named by the page has to be one the plan already holds. */
function itemFor(file) {
  if (!current) throw new Error(words.t('There is no plan to look in.'));
  const want = path.resolve(String(file));
  const item = current.items.find((it) => path.resolve(it.path) === want);
  if (!item) throw new Error(words.t('That file is not in the plan'));
  return item;
}

/** What the page is told about a plan: counts, what is left out, what will move. Never all of it. */
function planView(plan) {
  const moves = planLib.moves(plan);
  const years = {};
  for (const it of plan.items) {
    if (it.action === 'leave' || !it.to) continue;
    const rel = path.relative(plan.dest, it.to);
    const key = rel && !rel.startsWith('..') ? rel.split(path.sep).slice(0, plan.by === 'month' ? 2 : 1).join('/') : path.basename(it.to);
    years[key] = (years[key] || 0) + 1;
  }
  const hand = planLib.progressOf(plan);
  return {
    dest: plan.dest,
    by: plan.by,
    fileDate: plan.fileDate,
    duplicates: plan.duplicates,
    totals: plan.totals,
    hand,
    years,
    moves: moves.filter((m) => m.action !== 'stay').slice(0, 300).map((m) => ({ from: m.from, to: m.to || null, action: m.action })),
    movesTotal: moves.filter((m) => m.action !== 'stay').length,
    excludedList: plan.excluded.slice(0, 300).map((x) => ({ path: x.path, name: x.name, reason: x.reason, detail: x.detail })),
    excludedMore: Math.max(0, plan.excluded.length - 300),
    groups: plan.groups.length,
    nearGroups: (plan.near || []).length,
    nearTrash: plan.items.filter((it) => it.reject).length,
  };
}

function handState(showFirst) {
  const queue = planLib.leftovers(current);
  const choiceOf = new Map(current.items.map((it) => [it.path, it.choice || null]));
  const waiting = queue.filter((q) => !choiceOf.get(q.path));
  const progress = planLib.progressOf(current);
  // After Z the file taken back is the one to show again, wherever it sits.
  let first = waiting[0] || null;
  if (showFirst) first = queue.find((q) => q.path === showFirst) || first;
  const ordered = first ? [first, ...waiting.filter((q) => q.path !== first.path)] : [];
  return {
    progress,
    current: first,
    next: ordered.slice(1, 5).map((q) => ({ name: q.name, path: q.path })),
    canUndo: history.length > 0,
  };
}

/** What the big preview shows for one file, in a form the page can use. */
async function preview(info, size = 1400) {
  const out = {
    path: info.path, name: info.name, bytes: info.bytes, kind: info.kind,
    date: info.date, source: info.source, how: 'generic',
    url: null, text: info.textExcerpt || null, playable: false,
  };
  if (info.preview === 'image') {
    allowMedia([info.path]);
    out.how = 'image';
    out.url = mediaUrl(info.path);
  } else if (info.thumbnail && info.thumbnail.length) {
    // The small picture the camera stored in the file. Not sharp, but a real
    // picture of the real photo, and the only way to see a HEIC on Linux.
    out.how = 'still';
    out.url = 'data:image/jpeg;base64,' + Buffer.from(info.thumbnail).toString('base64');
  } else if (info.preview === 'text' && out.text) {
    out.how = 'text';
  }
  // Windows and macOS can draw a still of most things themselves (HEIC, raw,
  // a video's first frame); where they cannot, the preview stays generic.
  if (out.how === 'generic' && typeof nativeImage.createThumbnailFromPath === 'function'
      && (info.kind === 'image' || info.kind === 'video')) {
    try {
      const img = await nativeImage.createThumbnailFromPath(info.path, { width: size, height: size });
      if (img && !img.isEmpty()) { out.how = 'still'; out.url = img.toDataURL(); }
    } catch (err) { /* no still: the generic card says what the file is */ }
  }
  if (info.kind === 'video') {
    allowMedia([info.path]);
    out.playable = true;
    out.playUrl = mediaUrl(info.path);
  }
  return out;
}

function createWindow() {
  win = new BrowserWindow({
    ...fitToScreen(WINDOW_OPTIONS),
  });
  dress(win);
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // A Linux AppImage asks once to be in the applications menu. After the page
  // has told main its language, so the question is in it.
  win.webContents.once('did-finish-load', () => {
    setTimeout(() => { offerMenuEntry({ app, dialog, win, words }).catch(() => {}); }, 1500);
  });
}

// A test sets JUST_TEST_NO_WINDOW so requiring this file registers the
// handlers without also opening a window. require.main is not this file when
// Electron 43 runs from source (npm start), so it cannot be the guard.
if (process.env.JUST_TEST_NO_WINDOW !== '1') {
  registerHandlers();
  app.whenReady().then(() => {
    serveMedia();
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

module.exports = {
  registerHandlers, serveMedia, allowMedia, requireAllowed, mediaUrl, admitPaths, ffmpegPath,
  WINDOW_OPTIONS, MEDIA_SCHEME,
  turn: () => beltTurn,
};
