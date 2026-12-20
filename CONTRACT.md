# Just Sort: the engine and command line contract

What `src/engine.cjs` and `src/cli.cjs` promise. `src/main.cjs` calls the engine; a script or an
assistant calls the command line. `src/plan.js` is pure (no Electron, no disk) and is shared by both,
so the window and the CLI make identical plans from identical input.

Anything marked **Open** is a disagreement or a gap, written down so both sides can carry on.

## 1. The plan (data, JSON)

One plan object is the whole job. The window and CLI pass it around, save it, and edit it
(pass 2 is just filling in `choices`). Schema `justsort.plan/1`.

```
{
  schema: 'justsort.plan/1',
  createdAt: ISO string,
  roots: [absolute folder or file as named],
  dest: absolute folder the year folders go into,
  by: 'year' | 'month',               // year -> dest/2019/   month -> dest/2019/04/
  fileDate: 'ask' | 'place',          // ask (default): files dated only by their own date go to pass 2
  duplicates: 'follow' | 'trash',     // follow (default): copies go where the first goes
  items: [{
    path, name, bytes, mtimeMs,
    kind: 'image'|'video'|'audio'|'document'|'text'|'other',
    date: 'YYYY-MM-DDTHH:MM:SS' | null,   // local time, as written; null when no date was found
    source: 'camera' | 'name' | 'file' | null,
    sha256: hex | null,                   // set for files whose size matches another (duplicate candidates)
    dhash, width, height, sharpness,      // look-alike fields, set for pictures only when near was asked for
    nearGroup: id | null,
    reject: bool,                         // marked for the trash by keepNear (never set by finding look-alikes)
    copyOf: path | null,                  // set on every copy after the first
    pass: 1 | 2,                          // 1: placed by date; 2: waits for a choice
    to: absolute folder | null,           // where it goes (null for a pass 2 file with no choice yet)
    choice: null | { to: absolute folder } | { skip: true }   // pass 2, set by the window or the file
    action: 'move' | 'trash' | 'leave',   // what apply will do; 'leave' = skipped or still waiting; 'trash' = a rejected look-alike, or an exact copy with duplicates:'trash'
  }],
  groups: [{ sha256, bytes, first: path, copies: [path] }],   // exact copies; the original has the shortest name
  near: [{ id, items: [path], best: path, distance }],       // look-alikes, best first (empty unless asked for)
  nearThreshold: bits | null,
  excluded: [{ path, name, reason, detail }],
  totals: { files, bytes, camera, name, file, pass1, pass2, copies, excluded, byReason: {reason: n} }
}
```

The duplicate groups are `plan.groups`. A copy's `to` and `action` always follow its first's, so a pass 2
choice on the first moves its copies too.

Target names: file keeps its own name. A name already taken (on disk, or by another file in the same
plan, case-insensitively) becomes `name 2.ext`, `name 3.ext`. Nothing is ever overwritten.

Exclusion reasons (`excluded[].reason`): `hidden`, `resource-fork` (`._name`), `system` (Thumbs.db,
desktop.ini, .DS_Store, $RECYCLE.BIN and the like), `symlink`, `special` (device, pipe, socket),
`unreadable`, `inside-destination` (already in the destination folder), `package` (a folder the Mac
keeps as one item, such as a Photos library or an app: left whole, never sorted out of).

## 2. Engine calls (`require('./engine.cjs')`, all async unless noted)

Progress: every call that takes `onProgress` calls it with
`{ stage, done, total, fraction, name }` where `stage` is `'scan' | 'dates' | 'hash' | 'look-alikes' | 'apply' | 'undo'`,
`fraction` runs 0 to 1 within the stage, `name` is the file just handled. Calls take `ctl` from `control()`
(`ctl.cancel()` stops cleanly between files; the call then rejects with `err.cancelled === true`).
A cancelled apply is still undoable: its log is complete up to the last file.

| Call | Returns |
| --- | --- |
| `control()` | `{ cancelled, cancel() }` |
| `dataDir()` (sync) | where logs and bucket sets live. See section 5. |
| `scan(paths, { dest, onProgress, ctl })` | `{ files: [{path,name,bytes,mtimeMs,birthtimeMs,from}], excluded: [...], counts: {files, bytes, byReason} }`. Never throws for an unreadable entry; it is `excluded`. |
| `readDates(files, { onProgress, ctl })` | the same files with `date`, `source`, `kind` added (camera, then name, then file). |
| `buildPlan(paths, { dest, by, fileDate, duplicates, near, ffmpeg, ffprobe, onProgress, ctl })` | a plan (section 1): scan, dates, duplicate hashing, then (only if `near` is a number of bits, or `true` for 10) look-alikes, then `plan.planSort`. Writes nothing. Look-alikes need ffmpeg: `ffmpeg` is a path (the window passes the bundled one), else `JUSTSORT_FFMPEG`, else the PATH; none found rejects with `needs-ffmpeg`. Adds progress stage `'look-alikes'`. |
| `analyseImage(path, { ffmpeg })` | `{ width, height, sharpness, dhash } \| null` for one picture. Dimensions are as stored, before any rotation. |
| `savePlan(plan, file)` / `loadPlan(file)` | writes/reads the JSON; `loadPlan` validates and throws `err.code === 'bad-plan'` with a plain sentence. |
| `applyPlan(plan, { dryRun, trash, onProgress, ctl, dataDir })` | `{ dryRun, log, moved, trashed, copiesMoved, left, skipped, failed, bytes, errors: [{path, code, message}], moves: [{from,to,bytes,how}] }` (`moves` only when `dryRun`). Without `dryRun` it writes the log first, then moves. `trash(path)` is optional: the window passes `shell.trashItem`; the default is the platform trash. |
| `undo(logFile \| null, { onProgress, ctl, dataDir })` | `{ log, restored, missing, conflicts, trashLeft, foldersRemoved, errors }`. `null` = the newest log that still has something to undo. |
| `listLogs({ dataDir })` | `[{ file, at, moved, trashed, undone: bool }]`, newest first. |
| `summary(applyResult, plan)` (sync) | the done sentence, e.g. `2,000 files: 1,400 into years, 400 into your buckets, 180 duplicates, 0 errors`. |
| `describeFile(path)` | what the window shows for one file: `{ path, name, bytes, kind, date, source, preview: 'image'\|'frame'\|'pdf'\|'text'\|'generic', textExcerpt: string\|null, thumbnail: Buffer\|null (JPEG, from EXIF, when the file carries one) }`. `preview: 'frame'` means the window should ask ffmpeg for a still (video, HEIC, TIFF); `'image'` means Chromium can show the file itself (a raw file only gets `'image'` when `thumbnail` is set, and then the thumbnail is what to show); `'pdf'` is for Chromium's own viewer. |
| `preview(path, options)` async | what the window shows for a file of any kind: `{ how: 'image'\|'still'\|'waveform'\|'pdf'\|'text'\|'card', url, playUrl, pages, peaks, text, kind, name, bytes, ... }`. Section 2b has the options and what each kind uses. |
| `listBucketSets()` / `loadBucketSet(name)` / `saveBucketSet(name, buckets)` / `deleteBucketSet(name)` | saved sets. `buckets` is `{ "1": absoluteFolder, ... "9": ... }`, 1 to 9, any may be missing. |

Pure calls in `plan.js` (also exported from `src/plan.js`, no I/O):

| Call | Returns |
| --- | --- |
| `planSort(items, options)` | a plan from items that already have `date`, `source`, `sha256`. |
| `dateFromName(name)` | `{ date, pattern } \| null`. |
| `leftovers(plan)` | pass 2 queue: `[{ path, name, bytes, date, source, copies: n }]`, copies folded into their first, in date order. |
| `choose(plan, path, choice)` | a new plan with `choice` set on that item and its copies (`{to}`, `{skip:true}`, or `null` to clear = undo). Never mutates. |
| `progressOf(plan)` | `{ total, chosen, skipped, waiting }` for pass 2. |
| `moves(plan, { exists })` | `[{ from, to, action, renamed, copyOf, bytes }]` exactly what apply will do, final names included (`action`: `move`, `trash` (`to` null) or `stay`). `exists(fullPath)` says what is on disk; apply asks again at move time. The plan view and `--dry-run` use this. |
| `keepNear(plan, groupId, keep?)` | a new plan keeping one picture of a look-alike group (default the best, or the path given) and marking the rest `reject` (so `action: 'trash'`). `keep = null` clears. Their exact copies follow. Nothing is trashed until apply. |
| `groupNear`, `dhash`, `hamming`, `sharpnessOf`, `scoreOf` | the look-alike maths: 16x16 difference hash (64 hex digits), bit distance, variance-of-Laplacian sharpness on a 256 pixel wide grey picture, and `sharpness * sqrt(pixels)` as the score that picks the best. |
| `humanSize(n)`, `many(n, one, plural)` | text helpers. |

## 2b. Sorting by hand (`createSession`) and `preview`

The main flow of the tool: **every file of the pile is sorted by hand into folders the person makes** (dog, vacation, wedding),
a page at a time, with the person's folders along the bottom. The pile is any kind of file: photos, videos, music, documents.
Dates are options, both off by default. The engine side lives in `src/hand.cjs` (the session) and `src/preview.cjs` (what to
draw for a file), both reached through `require('./engine.cjs')`. Nothing in them draws anything or knows about Electron.
`src/main.cjs` holds one session and offers it to the page as the `sort...` bridge calls below.

**It makes no move of its own.** A hand move is a small plan (the chosen files, plus their exact copies, each with a choice of
the folder) given to the same `applyPlan` as everything else. So it has the same safeties: a log written as it goes, a taken
name becomes `name 2.ext`, across drives copy then check then remove, and the same `undo` puts it back. One hand move is one
log, so "undo the last move" is exact.

### Passes

A **pass** is a list of files being sorted and the folders it sorts them into. There are three kinds:

- `pile`: the first pass. Every file the person dropped in (what a scan finds; the usual files left alone are listed in
  `excluded`). With `byDate` on, it is what the automatic pass could not settle.
- `folder`: "sort again" on one of the person's folders. The files directly in that folder (not the folders inside it, not
  hidden or system files), with folders of its own, made inside it. Keep can become School, Work and Personal; Work can be sorted
  again after. Going back into a folder that was sorted again resumes its pass, re-read from what is in the folder now.
- `review`: the skipped files of a pass, looked at again. Its folders are its parent's, and what it moves counts in the parent.

The session tracks the path of passes the person is inside (a breadcrumb: Pile, Keep, Work). `pass()` says where they are;
`files`, `skip`, `folders`, `move` and the rest act on the current pass. Every move belongs to its pass, so undo works per pass.

Rules the session keeps (each has a test in `test/hand.test.cjs`):

- only a file the current pass lists can be moved by it, and only into a folder that pass lists (one it made, or one the person
  added). Anything else is refused before the first file moves;
- a folder is deleted from the disk only if the session made it and it is empty (a folder with only `.DS_Store` or `Thumbs.db`
  in it counts as empty). A folder the person added, or a `To review` folder that was already there, is only forgotten, never
  deleted or renamed;
- a taken folder name, on disk or in the list, becomes `name 2` (case ignored), on make and on rename;
- renaming a folder writes a `{type:'rename', from, to}` line into the log of every move that went into it, and `undo` reads
  those lines, so undo still finds the files. A folder that has been sorted again is not renamed (`in-use`);
- skipping moves nothing. A skipped file stays where it was until it is moved by hand or parked;
- nothing is touched but the pile's own files and the person's folders. Folders inside a folder being sorted again are not
  read or moved.

### `engine` calls

| Call | Returns |
| --- | --- |
| `createSession({ dataDir, trash, ffmpeg, cacheDir })` | a session, below. One session is one pile. `ffmpeg` and `cacheDir` are for previews (defaults: the `JUSTSORT_FFMPEG` or PATH ffmpeg, and `<dataDir>/previews`). |
| `SORT_DEFAULTS` | `{ by: 'year', fileDate: 'ask', duplicates: 'follow', near: null }`: the defaults for the settings behind the date steps. |
| `autoPass(paths, { dest, by, fileDate, duplicates, near, ffmpeg, trash, dryRun, dataDir, ctl, onProgress })` async | `{ plan, result }`: `buildPlan` then `applyPlan`. The same thing `sort --auto-only` runs and `byDate` runs first. `dryRun` moves nothing and writes no log. |
| `datesInside(groups, { by, fileDate, dryRun, trash, dataDir, ffprobe, ctl, onProgress })` async | `{ result, files, folders, by }`. `groups` is `[{ dir, files? }]`: for each folder, its files (default: every ordinary file directly in it) go into dated folders inside it. `by`: `'month'` (default, `dir/2019-06`) or `'year'` (`dir/2019`). `fileDate`: `'place'` (default: a file with only its own date goes by it) or `'ask'` (it stays). A file with no date stays. One call is one log. `result` is `applyPlan`'s with a `summary` sentence, `log` null if nothing moved. It is the same thing `inside` runs. Why folders and not renaming files by date: a folder per month is what the engine's date logic and move log already do and undo exactly; a rename in place is not offered. |
| `preview(path, { size, page, ffmpeg, cacheDir, toUrl, nativeThumbnail, platform })` async | what to draw for one file of any kind. See below. |
| `clearPreviewCache({ cacheDir })` | how many cached pictures were removed. Only files inside that folder. |

### A session's calls

All calls are sync unless marked async; the async ones that move files take `{ ctl, onProgress }` last. After `start`, every call
acts on the **current pass**.

| Call | Returns |
| --- | --- |
| `start(paths, { dest, byDate = false, dateInside = 'off', by, fileDate, duplicates, ctl, onProgress })` async | `{ files, excluded, waiting, dest, byDate, dateInside, summary, log, moved, copiesMoved, trashed, failed, bytes, errors, byFolder, pass }`. Reads the pile and opens the first pass. **Nothing moves** unless `byDate` is on: then the automatic pass into year folders runs first over the whole pile (`by`, `fileDate`, `duplicates` as for `autoPass`) and `moved`, `log`, `summary` and `byFolder` say what it did (zeros and null otherwise). `waiting` is how many files are in the pass. Identical copies fold into their first file (`copies`). `dest` is where the person's folders are made (and the year folders, with `byDate`). Once per session: a second call is `usage`. |
| `pass()` | the current pass: `{ id, kind, label, parent, folderId, dir, depth, total, waiting, skipped, moved, done, canReview, canUndoLast, canUndoPass, canUndoAll, root, path }`. `path` is the breadcrumb: `[{ id, label, kind }]` outermost first (`Pile`, `Keep`, `Work`; a review pass is `Skipped`). `done` is true when nothing is waiting. `canReview` is true when something is skipped. |
| `breadcrumb()` | the same `path`. |
| `leave()` | goes out one pass (from Work to Keep); at the Pile it stays. Returns `pass()`. |
| `goTo(passId)` | goes to a pass on the path (a click on the breadcrumb). Returns `pass()`. `no-pass` if it is not on the path. |
| `files({ offset = 0, limit = 3, state = 'waiting' })` | `{ state, total, offset, limit, items, hasMore, waiting, skipped, moved, pass }`. `items`: `[{ path, name, bytes, kind, date, source, copies }]` of the current pass, oldest first (a file with no date last). `limit` runs 1 to 50 (3 for a row, 9 for the grid). `state: 'skipped'` pages the skipped ones. After a move or an undo the list changes under the page, so ask again from offset 0. |
| `preview(path, { size, page, toUrl, nativeThumbnail })` async | `engine.preview` for a file this pass lists (any state), with the session's ffmpeg and cache. Any other path: `not-waiting`. |
| `skip(paths)` / `unskip(paths)` | `{ skipped, waiting }`. Always available (the window gives it key S). Sets files of the pass aside, or brings them back. Moves nothing. A skipped file can still be moved by hand. |
| `folders()` | `[{ id, key, name, path, made, exists, count, sorted }]`, the current pass's folders, in the order made. `key` is 1 to 9 for the first nine (the number key that sends a selection there), else null. `made` is false for an added folder. `count` is how many files were moved into it. `sorted` is true once it was opened as a pass. |
| `makeFolder(name)` | the folder, plus `requested`. Made on disk now, inside the pass's root (the pile: `dest`; a pass inside a folder: that folder). A name is 1 to 80 characters, none of `/ \ : * ? " < > |`, no leading dot, not a Windows reserved name: else `bad-name`. |
| `addFolder(path)` | the folder, for one already on disk (picked in a dialog). Adding it twice gives the same one. Not a folder: `no-folder`. |
| `renameFolder(id, name)` | the folder, with its new `name` and `path`. Only a folder the session made (`not-made-here`), and not one that was sorted again (`in-use`). |
| `removeFolder(id)` | `{ removed, deleted, folders }`. A made, empty folder is removed from disk (`deleted: true`). A made folder with anything in it: `not-empty`. An added folder is only taken off the list. |
| `setFoldersRoot(dir)` / `foldersRoot()` | where new folders are made in this pass. |
| `move(folderId, paths)` async | `{ folder, log, moved, copiesMoved, trashed, failed, errors, bytes, waiting, skipped, canUndoLast, canUndoPass, canUndoAll }`. `paths` are files of the current pass, waiting or skipped. A path that is not, or a folder that is not the pass's or is gone from the disk, makes the call throw (`not-waiting`, `no-folder`) before anything moves. A file that cannot be moved (gone, locked) is in `errors` and stays waiting; the others still move. |
| `reviewSkipped()` | opens a review pass over the skipped files of the current pass and goes into it. Returns `pass()`. Nothing skipped: `nothing-skipped`. They go into the same folders. Asking again refreshes the same review pass. |
| `parkSkipped()` async | puts every skipped file of the current pass into a folder named `To review` (made if it is not there; one already there with that name is used and left in place), through the same safe move. Returns `move`'s result plus `parked`. Nothing skipped: `nothing-skipped`. |
| `sortAgain(folderId)` async | opens a pass inside one of the pass's folders and goes into it. Returns `pass()`. Folder gone: `no-folder`; no files directly in it: `nothing-to-sort`. Nothing moves until a file is sent to a folder of the new pass. |
| `datesInside({ by, folders, fileDate })` async | "Sort by date inside my folders", after the hand pass: what this pass moved into its folders (only those files, only while they are directly in the folder, so asking twice does nothing more) is sorted into dated folders inside each (`wedding/2019-06`; `by: 'year'` gives `wedding/2019`). `by` defaults to the session's `dateInside` setting, else `'month'`; `folders` is a list of ids (default all). One log: `undoLast` takes it back. Returns `{ log, by, folders, files, moved, left, failed, errors, bytes, summary, canUndoLast, canUndoPass, canUndoAll }`. Never called by the engine on its own: the window calls it at the end of the pass when `settings.dateInside` is not `'off'`. |
| `setDateInside(mode)` | `'off'`, `'month'` or `'year'`: the setting the window reads. |
| `undoLast()` async | `{ log, restored, missing, conflicts, trashLeft, foldersRemoved, errors, folder, kind, files, waiting, skipped, canUndoLast, canUndoPass, canUndoAll }`. Takes back the last move of the **current pass** only (`kind` is `'move'` or `'date'`). `files` are the paths that are waiting again. A file changed since it was moved is left where it is and named in `errors` (`conflict`). Nothing to undo: `nothing-to-undo`. |
| `undoPass()` async | the same totals, summed, plus `moves`. Every move of the current pass, newest first, and of the passes inside it first (undoing the Pile's pass takes back Keep's moves before the Pile's own). The automatic pass by date is not touched. |
| `undoAll()` async | the same totals. Every move of every pass, newest first, then the automatic pass by date. Folders the date pass made go if empty; the person's own folders stay. |
| `summary()` | the done screen: `{ text, files, byDate: { moved, copies, trashed, failed, byFolder }, hand: { moved, trashed, moves, insideDates, folders }, waiting, skipped, failed, errors, folders, settings, passes, path, canUndoLast, canUndoPass, canUndoAll, logs: { date, hand: [] } }`. `text` is one sentence, e.g. `9 files: 3 sorted by date, 2 sorted by you, 1 skipped, 3 left where they were`. `waiting` and `skipped` are the Pile's. `hand.folders` are the folders (of every pass) that got something. |
| `settings` | `{ byDate, by, fileDate, duplicates, dateInside }`. |

Errors carry a `code`: `usage` (no pile yet, or a second `start`), `bad-name`, `no-folder`, `not-made-here`, `not-empty`,
`not-waiting`, `nothing-skipped`, `nothing-to-sort`, `nothing-to-undo`, `no-pass`, `in-use`, `cancelled` (a stopped `move` or
undo keeps its log, so it is still undoable), and the engine's own (`read-only`, `no-space`, ...) inside `errors`. The
sentences are plain, for a person.

### `preview(path, options)`

One call gives the window the best thing to draw for a file of any kind, offline, from what the machine has.

Options: `size` (longest side in pixels of a picture it makes, 64 to 2000, default 480), `page` (for a PDF, 1 based), `ffmpeg`
(a path; else `JUSTSORT_FFMPEG`, else the PATH), `cacheDir` (default `<dataDir>/previews`), `toUrl(path)` (turns a path into
an address the page can load; default a `file://` address; the window passes one that grants the file to its media scheme),
`nativeThumbnail(path, size)` (async, optional: the system's own thumbnailer, a Buffer or null; the window passes Electron's
`createThumbnailFromPath`, which is how the shell's thumbnails are reached on Windows), `platform` (for tests).

Returns `{ how, kind, ext, name, bytes, path, url, playUrl, pages, page, canPage, peaks, seconds, text, note }`. It never
throws for a file it cannot draw (that is a `card`); it throws `missing` for a file that is not there. Generated pictures
are cached by path, size and modified time, and are only ever written in `cacheDir`.

| `how` | When | Fields |
| --- | --- | --- |
| `image` | a photo | `url`: a small picture of it (about `size`), or the file itself for a GIF or SVG, or a picture a browser can show when nothing can shrink it |
| `still` | a picture standing in for something else: a video's frame, or the system's thumbnail of a document | `url`; a video also has `playUrl` |
| `waveform` | audio | `peaks` (about 120 values, 0 to 1, normalised to the loudest), `seconds`, `playUrl` |
| `pdf` | a PDF that could be drawn | `url` (page `page` as a picture), `pages` (how many, or null), `canPage` (more pages can be asked for) |
| `text` | a text file, or a document whose text could be read | `text`: the first 40 lines |
| `card` | nothing can be drawn | `kind`, `name`, `bytes`, and `note`, a plain sentence on what was missing. A video or sound that cannot be drawn is still a card with a `playUrl` |

What each kind uses, in order, and where it falls back:

| Kind | Mac | Windows | Linux, or Node alone |
| --- | --- | --- | --- |
| photo (jpg, png, webp, heic, tiff, raw...) | `sips`, ffmpeg, the shell thumbnail if given, the camera's stored thumbnail, Quick Look; a GIF or SVG as it is | ffmpeg, the thumbnailer if given, the camera's stored thumbnail; a browser-readable picture as it is | ffmpeg, the camera's stored thumbnail; a browser-readable picture as it is; else a card |
| video | ffmpeg (a frame at 1 second), Quick Look, the thumbnailer; plays by `playUrl` | ffmpeg, the thumbnailer | ffmpeg; else a card that still has `playUrl` |
| audio | ffmpeg decodes it at 4 kHz mono and the peaks are kept in the cache; `playUrl` | same | same; without ffmpeg a card with `playUrl` |
| PDF | PDFKit through `osascript` (any page, and the page count); else Quick Look (first page only, with a `note` if another was asked for) | the thumbnailer (first page only); the page count from `pdfinfo` or by reading the file | `pdftoppm` if installed (any page); the page count from `pdfinfo` or by reading the file; else a card with the page count |
| Word, Excel, slides and other documents | Quick Look picture (`still`); for `.docx` and `.odt` its first lines if there is none | the thumbnailer if given (`still`); for `.docx` and `.odt` its first lines | `.docx` and `.odt`: first lines (`text`); others a card |
| text (`txt`, `md`, `csv`, `json`, ...) and unknown files that read as text | first 40 lines | same | same |
| anything else | card | card | card |

Quick Look gives a generic icon-like picture for a file it cannot read, which cannot be told from a real thumbnail: the card
or text answer is what is shown only when it makes no picture at all. The bundled ffmpeg is not part of this tool's package
yet (see TODO); until it is, ffmpeg comes from `JUSTSORT_FFMPEG` or the PATH, and without it a photo that a browser can show is
shown at full size, a video is a card that plays, and a sound is a card that plays.

### Bridge and handlers (what the window calls)

Each bridge call is one handler in `main.cjs`. Main holds the session; the page never makes a path up: files are named by the
paths `sortFiles` gave it, folders by the `id` the engine gave them, and a folder the person picks is granted first. Every
address given for a file, or a picture of it, is granted to the media scheme as it is given, and the scheme serves nothing else
(the window test proves a path that was not granted is refused). A bridge call that throws arrives in the page as a rejected
promise whose message is the plain sentence (the code is not carried across), so the window decides what to say from the
sentence, or from the numbers in the result.

| Bridge call | Handler | Takes | Gives |
| --- | --- | --- | --- |
| `sortStart(request)` | `sort-start` | `{ paths, dest?, byDate?, dateInside?, by?, fileDate?, duplicates? }`. `paths` must have been picked or dropped; `dest` must have been picked (default: a folder beside the pile, named "... sorted"). | the session's `start` result, plus `dest` and `defaults`; `{ cancelled: true }` if stopped |
| `sortPass()` / `sortLeave()` / `sortGoto(id)` | `sort-pass` / `sort-leave` / `sort-goto` | | `pass()` |
| `sortFiles({ offset, limit, state })` | `sort-files` | as `files` | the page, each item with `how`, `url`, `playUrl`, `text`, `peaks`, `seconds`, `pages`, `page`, `canPage`, `note` (see `preview`, at about 480 px) |
| `sortPreview({ path, page, size })` | `sort-preview` | a file of the current pass | `{ path, name, bytes, kind, how, url, playUrl, text, peaks, seconds, pages, page, canPage, note }` at up to 2000 px, or another page of a PDF |
| `sortOpen(path)` | `sort-open` | a file of the current pass | `{ opened, shown }`. Asks the system to open it; a file that would run (an app, a script, an installer) is shown in its folder instead. |
| `sortFolders()` | `sort-folders` | | the folders |
| `sortFolderMake(name)` | `sort-folder-make` | | the folder |
| `sortFolderAdd(path)` | `sort-folder-add` | a path from `pickTarget('bucket')` | the folder |
| `sortFolderRename(id, name)` | `sort-folder-rename` | | the folder |
| `sortFolderRemove(id)` | `sort-folder-remove` | | `{ removed, deleted, folders }` |
| `sortSkip(paths)` / `sortUnskip(paths)` | `sort-skip` / `sort-unskip` | | `{ skipped, waiting }` |
| `sortMove(folderId, paths)` | `sort-move` | | the session's `move` result; `{ cancelled: true }` if stopped |
| `sortReviewSkipped()` | `sort-review-skipped` | | `pass()` of the review pass |
| `sortParkSkipped()` | `sort-park-skipped` | | the `parkSkipped` result; `{ cancelled: true }` if stopped |
| `sortAgain(folderId)` | `sort-again` | | `pass()` of the new pass; `{ cancelled: true }` if stopped |
| `sortDatesInside({ by, folders, fileDate })` | `sort-dates-inside` | | the `datesInside` result |
| `sortSetDatesInside(mode)` | `sort-set-dates-inside` | `'off'`, `'month'`, `'year'` | the mode |
| `sortUndoLast()` / `sortUndoPass()` / `sortUndoAll()` | `sort-undo-last` / `sort-undo-pass` / `sort-undo-all` | | the undo result; `{ cancelled: true }` if stopped |
| `lookAt(paths)` | `look-at` | picked or dropped paths | `{ mode, paths, names, files, bytes, excluded, dest, kinds, inFlow }`; `kinds` is `[{ kind, count, bytes, name, shown }]`, `shown` being one sample file's preview. In a flow `dest` is the flow's folder. |
| `turn.current()` / `turn.answer(a)` / `turn.onTurn(fn)` | (kit `turn`) | | your turn in a flow, below |
| `sortSummary()` | `sort-summary` | | the summary |
| `sortForget()` | `sort-forget` | | `true`. Drops the session for the next pile. Nothing on disk changes. |

Progress arrives on `onProgress` as for every other call (`stage` `'scan' | 'dates' | 'hash' | 'look-alikes' | 'apply' | 'undo'`),
and `cancel()` stops a running `sortStart`, `sortMove`, `sortParkSkipped`, `sortAgain`, `sortDatesInside` or undo between files.

The old calls (`buildPlan`, `choose`, `apply`, `undo` and the rest) are untouched and still work; the window no longer calls them. The session keeps its own plan; it does not share `current` with them. The calls the first version of the session
had are renamed: `auto` is `start` (with `byDate` off by default), `leftovers` is `files`, and `sortAuto` and `sortLeftovers` are
`sortStart` and `sortFiles`.

## 3. Log file (written by apply, read by undo)

JSON lines in `<dataDir>/logs/<UTC time>-<id>.jsonl`. First line `{type:'header', schema:'justsort.log/1', at, plan:{dest, by, roots}}`. Then, as it happens (one flushed line each):
`{type:'mkdir', path}`, `{type:'move', from, to, bytes, mtimeMs, sha256|null, how:'rename'|'copy'}`,
`{type:'trash', from, bytes, mtimeMs, sha256|null, trashedTo|null}`. Also `{type:'dirtime', path, mtimeMs}` (a source folder's modified time before its first file left, put back on undo) and `{type:'error', from, code, message}`. Each `move` and `trash` is preceded by `{type:'intent', from, to?}`, so a crash between the two still undoes. Files up to 32 MB are hashed as they move, so `sha256` is set for them on a plain rename too; a larger one carries size and modified time only (plus a hash if it was copied across drives). Last `{type:'end', cancelled, summary}`.
A renamed folder adds `{type:'rename', from, to}` (undo follows it). Undo appends `{type:'restored', to}` per file and `{type:'undone', at}` at the end, so a stopped undo resumes and
a finished one is not run twice. A log with no `end` line is a stopped apply and is undone the same way.

## 4. Command line (`justsort`)

Verbs: `scan <folder>...`, `plan <folder>... --into <dest>`, `apply <plan.json>`, `undo [<log>]`,
`logs`, `keep <plan.json> --group N [--file path] [--clear]`, `buckets list|show|save|delete`, `sort <folder>... --into <dest> --auto-only`, `inside <folder>...`. Also `--help`, `--version`, `--describe` (answered first, no work,
`ponderdev.cli-describe/1`).

Options: `--into <dest>`, `--by year|month` (default year), `--file-date ask|place` (default ask),
`--duplicates follow|trash` (default follow), `--near [bits]` (look-alikes; 10 without a number; needs ffmpeg), `--keep-best` (with `--near`: mark all but the best of each group for the trash), `--group`/`--file`/`--clear` (keep), `-o/--output <file>` (plan: where to write; default a new
name in `<dataDir>/plans/`), `--dry-run` (apply), `--json`, `--progress`, `--quiet`.
`buckets save NAME --bucket 1=/folder --bucket 2=/other`.

**Unattended: `sort --auto-only`.** For a scheduled or triggered run with nobody to ask. It is `plan` and `apply` in one
command with no plan file: what the dates settle is moved and logged (so `undo` takes it back), and everything else stays
exactly where it was and is counted as `left`. It makes no choice for any file and never touches the leftovers. The hand pass
is in the window only; `sort` without `--auto-only` is a usage error that says so. It takes `--into`, `--by`, `--file-date`
(`ask` leaves file-date-only files as `left`, `place` files them by that date) and `--duplicates`, `--dry-run`, and the common
`--json`, `--progress`, `--quiet`. Exit 0 done, 3 if any file could not be moved (named), 1 nothing to sort. It is documented
in `--help` and in `--describe` (the `sort` verb, the `--auto-only` option, the `sort` result fields and a guarantee).

**Unattended: `inside <folder>...`.** "By date inside folders": after folders exist (made by hand in the window, or any you have),
each named folder's own files go into dated folders inside it: `wedding/2019-06` (`--by year` gives `wedding/2019`). Folders inside
it are not read or touched, hidden and system files are left alone, and a file with no usable date stays. `--file-date place`
(the default for `inside`) files a file that only has its own date by that date; `ask` leaves it. `--dry-run` says exactly what
would move and moves nothing and writes no log. One log, so `undo` takes it all back. Exit 0 done, 3 if any file could not be
moved (named), 1 nothing to sort (no ordinary files directly inside), 2 usage (no folder named, not a folder). The main flow, sorting
the files by hand into folders, is in the window only; `--help` and `--describe` say so.

Pass 2 from the command line: edit `choices` in the plan file (`"choice": {"to": "/folder"}` or
`{"skip": true}` on an item), then `apply`. Items with no choice stay where they are and are counted as `left`.

With `--json` stdout is JSON lines only: one `result` line (or `error` lines), then a `done` line, always.
Shapes (all lines also carry `type` and `ok`):

- `scan`: `{type:'result', ok:true, action:'scan', inputs, files, bytes, byKind:{image,video,...}, bySource:{camera,name,file,none}, excluded:n, excludedByReason:{...}, excludedList:[{path,reason,detail}], years:{"2019":n}}`
- `plan`: `{action:'plan', plan:<file path>, dest, by, files, bytes, pass1, pass2, camera, name, file, copies, excluded, excludedByReason, excludedList, lookAlikeGroups, markedForTrash}`
- `sort`: `{action:'sort', autoOnly:true, dryRun, dest, by, log, files, moved, trashed, copiesMoved, left, failed, bytes, summary, excluded, excludedByReason, moves?}` (`moves` only with `--dry-run`). `left` is what the dates could not settle: still where it was.
- `inside`: `{action:'inside', dryRun, by, folders, log, files, moved, left, failed, bytes, summary, moves?}` (`moves` only with `--dry-run`). `left` is what stayed: no usable date, or only the file's own date with `--file-date ask`.
- `keep`: `{action:'keep', plan, group, markedForTrash}`
- `apply`: `{action:'apply', dryRun, log, moved, trashed, copiesMoved, left, skipped, failed, bytes, summary, moves?}` (`moves` only with `--dry-run`)
- `undo`: `{action:'undo', log, restored, missing, conflicts, trashLeft, foldersRemoved}`
- `logs`: `{action:'logs', logs:[...]}`; `buckets`: `{action:'buckets', sets:[...]}` or `{name, buckets}`
- errors: `{type:'error', ok:false, code, message, path?}`; done: `{type:'done', ok, results, skipped, failed, exit}`
- progress with `--json --progress`, on stderr: `{type:'progress', stage, percent}`

Error codes: `usage`, `bad-plan`, `nothing-to-sort`, `exists` (destination problems), `nothing-to-undo`, `needs-ffmpeg`,
`cancelled`, `missing`, `in-trash`, `unreadable`, `read-only`, `no-space`, `verify-failed`, `conflict`, `failed`.

Exit codes: 0 done; 1 failed (nothing usable done); 2 usage; 3 partly done (some files failed or conflicted,
each named); 129/130/143 stopped by hang-up, Ctrl-C, terminate (apply stops between files; the log stays valid).

Guarantees (each has a test): nothing moves until `apply`; `--dry-run` moves nothing and writes no log;
every move is logged before the next; undo puts back every file whose content still matches, byte for byte,
at its original path, and never overwrites a file that has since appeared there; a file whose size, modified time or (when logged) hash no longer match is left alone and named as a conflict; a name collision gets a
number; cross-drive moves are copy, verify the copy, then remove the original (a failed verify keeps the original and removes
the copy); trash is the system trash, never a delete; read-only files are moved and keep their mode, and a
file that cannot be moved is named with the plain reason; excluded files are listed with their reason and are
never touched; no network.

Dates: a camera's EXIF time has no zone and is used as written. A video's creation time is stored in UTC and
turned into this machine's local time (a clip made at 02:00 UTC on 1 January, west of UTC, lands in the year before).
Names are read as written; a bare run of digits is never a date. Environment: `JUSTSORT_DATA` moves the data folder,
`JUSTSORT_TRASH_DIR` makes a folder the trash (tests, trying it out), `JUSTSORT_FFMPEG` and `JUSTSORT_FFPROBE` name the programs.

The data folder (`dataDir()`) is the app's own: Application Support/Just Sort on a Mac, %APPDATA%/Just Sort on
Windows, ~/.local/share/justsort on Linux; `logs/`, `buckets/` and `plans/` live in it. The window should pass
its own `app.getPath('userData')` as `dataDir` where a call takes one; it is the same folder.

## Open

### Near-duplicates (11-27): confirmed by the engine

The notes the window wrote are right and are built as written, with these additions: `keep` verb in the CLI; `--keep-best`;
`analyseImage` for the compare view's numbers; exact copies of a rejected file are trashed with it. Threshold: 10 bits
finds re-saved and resized copies; shifted burst frames of one scene need about 40 (the generated pile's frames are
24 to 41 apart, an unrelated picture 85). The window should offer both, and say what each finds.
Sharpness caveat: a heavily compressed JPEG can score sharper than its source (blocking is edge detail), so "best" is a
suggestion and the window should never trash on its own.

- Pass 2: the window holds `choice`s in the plan it passes to `applyPlan` (via `plan.choose`), and calls `engine.savePlan` if
  choices should survive a quit.
- The overlay and difference views are drawn in the window from the two files; the engine only supplies the numbers.

## 13. Your turn in a flow

Opened by the belt with `--belt-turn <handoff.json>` (kit 1.3.0, `kit/turn.cjs`). The handed files are the pile, loaded as if
dropped, and they go through the same door a dropped file does. The folders Just Sort makes go inside the flow's folder
(`workDir`), never beside the files, and `belt.made(path)` is called for each folder that received files, which is what wakes
Done. Done writes the done file atomically naming those folders; Skip writes `skipped` and nothing moves. A handoff that is not
whole is ignored and the window starts as it always does. Just Sort moves the files it is handed (it does not copy them).
