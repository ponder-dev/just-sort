# Just Sort

Got a pile of files you never labelled, a thousand photos, say? Just Sort shows
you the files a few at a time and you put each one into a folder you make: dog,
vacation, graduation party, wedding. It works on any pile of files: photos,
videos, music, documents. Sorting by date is an option, off unless you turn it
on. It all happens on your own machine.

Built with kit 1.9.0, the PonderDev kit.

## The window

Drop a pile (or choose one). Four screens follow, one at a time:

1. **Ready.** What is in the pile, counted by kind (photos, videos, music, documents, text, other), each with a small
   picture, and one button: Start sorting. Nothing has moved. Your folders go beside the pile, in a folder named after
   it, unless Settings says elsewhere (in a flow they go in the flow's folder).
2. **Sorting.** Three files at a time, or nine, of any mix of kinds. Click to pick (shift for a run), then press a
   folder's number, click the folder, or drag onto it. A video plays in its tile on a click, with sound and a thin
   scrub bar, or muted while the pointer rests on it; a song plays in place with its waveform; only one plays at a
   time. Space or a double click opens one big: a video with sound and scrub, a song, a document with page turning and
   zoom (pinch, + and -, Fit width). A file with no preview opens as a card with its kind, full name, size, date and
   first lines, and "Open in its own app". New folder is a name field right in the row, and takes the picked files.
   S skips, Z takes the last move back. Inside a folder (Sort this folder) a breadcrumb leads back out.
3. **End of a pass.** What was skipped, with "Review the N now" or "Put them in a To review folder", or leave them.
4. **Done.** Every folder with its count and **Sort this folder**; **Undo this sort** puts every file back.

Settings is one sheet behind the gear: where the folders go, sort by date (two choices, both off: first into year or
month folders, and inside your folders), and what to do with identical copies.

Previews: a picture Chromium can show is shown as is; a HEIC, a raw file or a video gets a still from the system on a
Mac and Windows (or from the bundled ffmpeg); a sound a waveform; a PDF a page at a time; anything else a card. Everything
is made on your own machine. ffmpeg comes with the app (see `scripts/kit/fetch-ffmpeg.mjs`).

Where the logs live is the engine's data folder (see the command line part below), so the window and `justsort undo`
see the same logs.

## Sorting by hand

The engine has the whole of the main flow, built for a window that shows a few files at a time. The pile is every file
you drop in, not a leftover. The window shows them a page at a time (3, or 9 in a grid) and your own folders along the
bottom (number keys 1 to 9 are the first nine folders). You put the selected files into a folder and the next page comes
up. Every move is its own log, so "undo the last move" is exact. All of it is `createSession()` in `src/hand.cjs`, offered
to the page by the `sort...` calls on the bridge. CONTRACT.md section 2b is the full list of calls, what each takes and
gives, and the rules it keeps.

- **Any kind of file.** Each file comes with the best preview for its kind, through one call, `preview(path, { size })`
  (`src/preview.cjs`): a photo gets a small picture; a video a still, plus an address to play it with sound; a sound a
  waveform, plus an address to play it; a PDF its first page as a picture (and any page you ask for, on a Mac or
  where `pdftoppm` is installed) with the number of pages; a Word or other document the system's own picture of it
  (Quick Look on a Mac, the shell's thumbnail on Windows), or its first lines; a text file its first lines; anything
  else a plain card with its kind, name and size. Everything is made on your own machine.
- **Skip.** Always there. A skipped file waits where it is. At the end of a pass the window says how many were skipped,
  and offers "Review them now" (a new pass over just those) or "Put them in a To review folder" (the same safe move).
- **Sort again.** Any folder you made can be sorted again: a new pass inside it with folders of its own (Keep, then
  School, Work and Personal; then Work, then its projects). The session keeps the path (Pile, Keep, Work) for a
  breadcrumb, and undo works per pass: undo the last move of the pass you are in, or the whole pass.
- **Dates are options, both off.** "Also sort by date" runs the automatic pass into year folders over the whole pile
  first, so what is left to sort by hand is what the dates could not settle. "Sort by date inside my folders" runs after
  the hand pass and sorts what went into each folder into dated folders inside it, such as `wedding/2019-06` (or
  `wedding/2019` by year).

For a run with nobody there, the command line keeps the dates: `justsort sort <folder> --into <folder> --auto-only` is the
automatic pass into year folders, and `justsort inside <folder>...` sorts the files of each folder into dated folders
inside it. The sorting by hand is in the window only.

## The command line

```
justsort scan <folder or files>...                 what is there, where each date came from, what is left alone
justsort plan <folder>... --into <folder>          the plan, as a JSON file (nothing moves)
justsort apply <plan.json> [--dry-run]             do it, with a log; --dry-run shows every move and does none
justsort undo [<log>]                              put back the last apply (or the log you name)
justsort logs                                      every apply so far
justsort keep <plan.json> --group N                keep one look-alike, mark the rest for the trash
justsort buckets list | show | save | delete       saved sets of buckets
justsort sort <folder>... --into <folder> --auto-only   unattended: only the automatic pass by date, the rest left where it is
justsort inside <folder>...                        unattended: each folder's files into dated folders inside it (2019-06)
```

Add `--json` to any of them for JSON lines on stdout and nothing else, ending
in a `done` line; `--progress` adds progress lines on stderr. `--describe` is
the contract as JSON. Exit codes: 0 done, 1 failed, 2 usage, 3 partly done
(each file that could not be moved or put back is named), 129, 130 and 143
stopped by a signal (the log stays valid, so a stopped sort can be undone).

Pass 2 from a script: open the plan file and put `"choice": {"to": "/folder"}`
(or `{"skip": true}`) on any item that has `"pass": 2`, then `apply` it. Items
with no choice stay where they are and are counted.

**How a date is chosen**, in order: the camera's own date (EXIF in JPEG, HEIC,
TIFF and most raw files; the creation time in MP4 and MOV), then a date in the
name (`IMG_20190412_...`, `PXL_...`, `VID_...`, `Screenshot 2018-01-30 at ...`,
`IMG-20190412-WA0001`, `2019-04-12 anything`), then the file's own date (the
older of modified and created). A video's creation time is stored in UTC and is
shown in your local time. By default a file with only its own date is left for
pass 2; `--file-date place` files it by that date.

**What is left alone, and said so:** hidden files and folders (a name starting
with a dot), a Photos library or other folder the Mac keeps as one item, Mac `._` files,
system files (Thumbs.db, desktop.ini, .DS_Store ...), links, anything that is
not an ordinary file, anything unreadable, and anything already inside the
folder it is being sorted into. `scan` and `plan` give a count per reason and
the full list.

**Safety.** Nothing moves until `apply`. Every move is written to a log as it
happens. A taken name becomes `name 2.jpg`; nothing is written over. Across
drives a file is copied, the copy is checked against the original, and only
then is the original removed. Trash is the system trash. A read-only file is
moved and stays read-only; one that cannot be moved is named with the reason.
`undo` puts back every file that is still the file that was moved, and never
over something that has since turned up in the old place.

**Identical copies** are shown once and follow the first, or with
`--duplicates trash` go to the trash. **Look-alikes** (`--near [bits]`, needs
ffmpeg) are found with a 16x16 difference hash: 10 bits finds re-saved and
resized copies, about 40 also finds burst frames. Finding them trashes nothing;
`--keep-best` or `keep` marks all but the sharpest, and apply does the trashing.

**Where things are kept.** Logs, plans and saved bucket sets are in the app's
data folder: `~/Library/Application Support/Just Sort` on a Mac,
`%APPDATA%\Just Sort` on Windows, `~/.local/share/justsort` on Linux. The
window and the command line share it. Folders keep their own modified time
through a sort and an undo.
