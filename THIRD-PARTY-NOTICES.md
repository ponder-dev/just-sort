# Third party notices

Just Sort is built on other people's work. This file records what it carries,
under what terms, and where to get the original source. The full licence texts
are in the `licenses/` folder and are also readable inside the app under
**Licences and credits** in the footer.

Just Sort itself is **GPL-3.0-or-later**. See `LICENSE`.

Two things are worth saying up front. Just Sort has **no npm runtime
dependencies at all**: everything under `node_modules` is build tooling that
stays behind. And the app makes **no network calls of any kind**, so nothing
listed here is a service, an API or a hosted model. Every component below runs
on the machine it was installed on.

---

## FFmpeg and ffprobe

FFmpeg draws what the window cannot draw by itself: a still frame of a video, a
small picture of a photo the window cannot show as it is (a camera's raw file,
a HEIC), and the waveform of a sound. `ffprobe`, from the same project, reads
the date out of video formats the app does not read itself. Nothing is
converted, and no file of yours is ever written by FFmpeg: its pictures are
kept in the app's own data folder, never beside your files.

- Project: <https://ffmpeg.org>, source at <https://github.com/FFmpeg/FFmpeg>
- FFmpeg's own core is **LGPL v2.1 or later**, with some files under MIT, X11
  or BSD terms. Full text: `licenses/ffmpeg-license.txt`, with the LGPL itself
  in `licenses/lgpl-2.1.txt`.
- Every build bundled here is configured with `--enable-gpl`, which pulls in
  the GPL-licensed parts and moves the whole binary to the GPL. Builds that
  also carry `--enable-version3` are **GPL v3 or later**; builds without it are
  **GPL v2 or later**. Both texts ship: `licenses/gpl-3.0.txt` and
  `licenses/gpl-2.0.txt`.

**The bundled binaries are not built here and are not modified.** They are
published builds, taken exactly as the publisher shipped them. The publishers
differ per platform, and so do their configure lines, so the effective licence
is stated per build rather than once for all of them:

| Platform and arch | Publisher | Licence, from the configure line |
| --- | --- | --- |
| macOS x86_64 | [evermeet.cx/ffmpeg](https://evermeet.cx/ffmpeg/) | `--enable-gpl --enable-version3`, so **GPL v3 or later** |
| macOS arm64 | [osxexperts.net](https://www.osxexperts.net) | `--enable-gpl`, no `--enable-version3`, so **GPL v2 or later** |
| Windows x86_64 | [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) (the `win64-gpl` build) | `--enable-gpl --enable-version3`, so **GPL v3 or later** |
| Linux x86_64 | [johnvansickle.com/ffmpeg](https://johnvansickle.com/ffmpeg/) (static) | `--enable-gpl --enable-version3`, so **GPL v3 or later** |

Publishers change their configure lines, so the copy on your machine is the
authoritative answer for your copy:

```sh
# macOS, from inside the installed app
"/Applications/Just Sort.app/Contents/Resources/ffmpeg/ffmpeg-darwin-arm64" -version

# from a checkout
./vendor/ffmpeg/ffmpeg-darwin-arm64 -version
```

`scripts/kit/fetch-ffmpeg.mjs` is what downloads them, and it is the complete
record of where they came from: the URLs are in it, every build is pinned to a
published SHA-256, and the script prints the licence it read out of each binary
as it installs it.

**On the command line, ffmpeg may not be bundled at all.** The CLI uses
`JUSTSORT_FFMPEG`, else whatever `ffmpeg` is on your PATH, and only for
look-alike photos and for the dates of some video formats. When it uses your
system's build, the terms that apply are that build's, not anything shipped
here. The desktop app always carries its own copy.

### The nonfree check

`scripts/kit/fetch-ffmpeg.mjs` refuses any build configured `--enable-nonfree`, or
any build carrying the string `nonfree and unredistributable` that such a build
prints about itself. A nonfree build combines FFmpeg with code whose terms
cannot be combined with the GPL, and the result may not be redistributed by
anybody, whatever licence the application around it uses. The same run also
insists on `--enable-gpl`, so the notices describe the build that is there.

## Everything else inside FFmpeg

These builds carry many decoders and encoders this app never calls (x264,
x265, libaom, libvpx, libopus, libwebp and several dozen more), each under its
own terms, mostly BSD, LGPL, MIT or GPL. They are not listed individually here
because the list belongs to the build rather than to this app, and it changes
when the build does. `ffmpeg -version` prints the exact configuration of the
binary you have.

## Electron, Chromium and Node.js

The application shell: Chromium draws the window, plays a video or a sound and
shows a picture, and Node handles the files.

- Project: <https://www.electronjs.org>, source at
  <https://github.com/electron/electron>
- **Licence: MIT.** Full text: `licenses/electron-mit.txt`
- Electron is a devDependency here, because no source file in this repo needs
  it at runtime, but electron-builder packs the Electron runtime into the
  desktop app, so it is genuinely bundled and belongs in this list.
- Electron carries Chromium and Node.js, which are themselves hundreds of
  components under their own terms. Their combined licence text ships inside
  the packaged app as `LICENSES.chromium.html`, put there by Electron rather
  than by us, and it is far too large to reproduce here.
- The command line does not use Electron at all.

---

## What is not here

No analytics, no crash reporter, no update checker, no account, no telemetry,
no sound effects and no music. There is no network code in the app at all. If
any of that changes, this file changes in the same commit.

---

## Meeting the GPL and LGPL terms

FFmpeg as shipped here is GPL, v3 or later on three platforms and v2 or later
on Apple Silicon. Distributing it inside an application carries obligations,
and Just Sort meets them like this:

0. **Compatibility.** Just Sort is `GPL-3.0-or-later`. GPL v2-or-later code
   combines with it, since "or later" permits v3. MIT and BSD are GPL-3
   compatible. Nothing here is under terms that are not.
1. **Notice.** This file, and the credits screen inside the app, name every
   bundled component this app uses, its licence and whether it was modified.
   Nothing was modified.
2. **Licence texts.** Shipped in full, in `licenses/`, in the packaged app, and
   readable from the footer without leaving the app.
3. **Source.** Linked above, for every component. The FFmpeg binaries are
   published builds used as-is, so the upstream source at
   <https://github.com/FFmpeg/FFmpeg> is the complete corresponding source for
   them. Just Sort's own source is the repository this file is in.
4. **Replacing them.** The ffmpeg and ffprobe binaries live in `vendor/ffmpeg`
   in a checkout and beside the app once packaged. They are found by name at
   runtime and spawned as separate processes: nothing is statically linked into
   the app and nothing is patched. Drop your own build in under the same
   filename and the app uses it instead.
5. **Relinking the LGPL parts.** Moot for these builds: they are configured
   `--enable-gpl` and are GPL as a whole rather than LGPL.
6. **Provenance.** `scripts/kit/fetch-ffmpeg.mjs` records exactly where every
   binary came from, pins what can be pinned to a SHA-256, refuses rather than
   installs on a mismatch, and asks every binary how it was built before
   allowing it to stay.

If you would rather have the source on a disk than a link, ask and it will be
sent.

## A note on patents

Some of the formats FFmpeg can read are covered by patents in some countries.
The licences above cover the copyright in the software and nothing else.
Patent licensing is a separate matter from the software licence. If you are
redistributing Just Sort commercially or at scale, take your own advice on what
that means where you operate.
