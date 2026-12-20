---
name: justsort
description: Sort any pile of files (photos, videos, music, documents) into folders. The person sorts by hand in the app; from the command line it sorts by the date each was taken into year (or year and month) folders, and into dated folders inside folders they made, find identical and look-alike copies, and undo the whole thing, with Just Sort (`justsort`), PonderDev's free command line and app. Use when the user wants to organise a camera roll, tidy a folder of mixed photos, videos and files into folders by date, find duplicate or near-duplicate photos, or put a sort back: "sort these photos by year", "organise my camera dump", "put these into folders by date", "find the duplicates", "which of these burst shots is the sharpest", "undo that sort". Reads the camera's date, then the date in the file name, then the file's own date, and says which it used. Nothing moves until apply, every move is logged, and undo puts it all back. Runs entirely on the user's machine. Covers checking it's installed, the plan and apply steps, pass 2 choices, reading the JSON result, and reporting back.
---

# Sorting a pile with Just Sort

**Just Sort** (`justsort`) puts a pile of any files (photos, videos, music,
documents) into folders. A person sorts by hand in the app, a few files at a
time into folders they make; that part is in the window only. From the command
line it does the by-date steps: the dates it can read with confidence go into
year (or year/month) folders by themselves, and the rest wait for a person to
choose, and `justsort inside <folder>...` sorts the files of folders that
already exist into dated folders inside them (`wedding/2019-06`).
It is PonderDev's free tool: page https://ponderdev.com/justsort. Use it
instead of writing a script that moves files: it logs every move, never
overwrites, never deletes outright, and undoes the whole sort in one command.

## Is it installed?

    command -v justsort && justsort --version

If not, it installs with `npm install -g @ponderdev/justsort` (Node 22 or
newer). Ask before installing anything. `justsort --help` and
`justsort --describe` only print, so they are safe to run. Finding look-alike
pictures also needs `ffmpeg`.

## The steps

Nothing moves until the last one. Always show the user the plan before `apply`.

    justsort scan ~/Pictures/dump --json
    justsort plan ~/Pictures/dump --into ~/Pictures/Sorted --json
    justsort apply <the plan file from the plan result> --dry-run --json
    justsort apply <the plan file> --json
    justsort undo --json

- **`scan <folder>`** reads a pile and changes nothing: how many files, how many
  were dated by the camera, the name or only the file's own date, and what is
  left alone and why (`excludedList`: hidden, `._` files, system files, links,
  unreadable). Report the counts and the exclusions to the user.
- **`plan <folder>... --into <dest>`** writes a plan file (JSON) and prints its
  path. `--by month` makes `2019/04`. `--file-date ask` (default) leaves files
  dated only by their own date for pass 2; `place` files them by that date.
  `--duplicates follow` (default) sends identical copies wherever the first
  goes; `trash` sends the extras to the trash.
- **Pass 2.** Items with `"pass": 2` wait. To place one, edit the plan file and
  set `"choice": {"to": "/full/folder"}` on it (or `{"skip": true}`). Only ask
  the user where files go; never invent folders for them. Items with no choice
  stay where they are.
- **`apply <plan> --dry-run`** lists every move (`moves`) and does none. **`apply
  <plan>`** does them and writes a log. Say the `summary` line and the log path.
- **`inside <folder>... [--by year|month] [--file-date place|ask] [--dry-run]`**
  sorts the files directly inside each folder into dated folders inside it
  (`2019-06`, or `2019` with `--by year`). Folders inside it are not touched.
  One log, so `undo` takes it back. Run it with `--dry-run` first.
- **`sort <folder>... --into <dest> --auto-only`** is `plan` and `apply` in one
  for a run with nobody there: only what the dates settle moves.
- **`undo [<log>]`** puts back the last apply, or the log named. It leaves a
  file alone if it has changed or something is now where it came from, and says
  so (`conflicts`).

## Look-alikes

    justsort plan <folder> --into <dest> --near 10 --json     # re-saved and resized copies
    justsort plan <folder> --into <dest> --near 40 --json     # also burst shots
    justsort keep <plan> --group 3 --json                     # keep the sharpest of group 3

Finding them trashes nothing. `keep` (or `plan --keep-best`) marks all but the
best of a group for the trash; only `apply` trashes, and always to the system
trash. "Best" is a suggestion (the sharpest, helped by size): show the user the
group before marking it, and let them pick `--file` if they disagree.

## Read the result

With `--json`, stdout is JSON lines: one `result` line (or `error` lines), then
a `done` line, whatever happened. `scan` gives `files`, `bySource`, `excluded`,
`excludedList`, `years`; `plan` gives `plan` (the file), `pass1`, `pass2`,
`copies`, `lookAlikeGroups`; `apply` gives `moved`, `trashed`, `left`, `failed`,
`summary`, `log`; `undo` gives `restored`, `conflicts`, `missing`.

Exit codes: 0 done; 3 partly done (each file that could not move, or be put
back, is an `error` line with its `path` and a plain reason); 2 usage, nothing
started; 1 failed; 129, 130, 143 stopped by a signal (the log is still good,
so `undo` works).

## Report back

Say how many files went where in the user's words (the `summary`), what is
left for them to place, what was left alone and why, any file that failed with
its reason, and how to undo (`justsort undo`). Nothing is uploaded by Just
Sort; do not send or upload anything yourself unless the user asks.
