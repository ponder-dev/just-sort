'use strict';

/*
 * The small checks the window makes before it touches a file or a folder, kept apart from Electron so they
 * run, and are tested, without a window.
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * The real path of a file that may be gone. A file chosen and then deleted or moved cannot be resolved, but
 * the folder it was in usually can: resolve the nearest folder that still exists (so a link such as /var to
 * /private/var is followed) and put the rest of the name back on it. Nothing is invented: the same path
 * always gives the same answer, and a path that was never chosen still comes out as one nobody chose.
 */
function realOrNearest(p) {
  const full = path.resolve(String(p));
  try {
    return fs.realpathSync(full);
  } catch (err) {
    let dir = full;
    const rest = [];
    for (;;) {
      const up = path.dirname(dir);
      rest.unshift(path.basename(dir));
      if (up === dir) return full; // no part of it exists
      dir = up;
      try {
        return path.join(fs.realpathSync(dir), ...rest);
      } catch (e) {
        // keep going up
      }
    }
  }
}

/**
 * What opening a file asks the system to run or mount: programs, installers, scripts, shortcuts that start
 * something, disk images. Those are shown in their folder instead. Matched on the end of the name, in any case,
 * and a name that ends in dots or spaces (which Windows drops) is read without them.
 */
const RUNNABLE = new RegExp('\\.(' + [
  // Windows programs, installers and shortcuts
  'exe', 'com', 'scr', 'pif', 'msi', 'msp', 'mst', 'msix', 'msixbundle', 'appx', 'appxbundle', 'appinstaller', 'application', 'appref-ms', 'gadget',
  'lnk', 'url', 'scf', 'cpl', 'msc', 'inf', 'reg', 'dll', 'settingcontent-ms', 'library-ms', 'search-ms',
  // scripts
  'bat', 'cmd', 'ps1', 'psm1', 'ps1xml', 'psc1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'ws', 'sct', 'hta', 'py', 'pyw', 'pyz', 'rb', 'pl', 'pm', 'php',
  'jar', 'jnlp', 'sh', 'bash', 'zsh', 'csh', 'ksh', 'fish', 'command', 'tool', 'run', 'bin',
  // Mac and Linux programs and shortcuts
  'app', 'workflow', 'action', 'pkg', 'mpkg', 'dmg', 'scpt', 'scptd', 'terminal', 'webloc', 'inetloc', 'desktop', 'appimage', 'deb', 'rpm', 'apk',
  // disk images, which are mounted when opened
  'iso', 'img', 'vhd', 'vhdx', 'vmdk',
  // help files and installers that run script, remote-desktop and theme files, add-ins, drivers
  'chm', 'hlp', 'xll', 'wsc', 'cab', 'msu', 'diagcab', 'rdp', 'theme', 'themepack', 'sys', 'ocx', 'slk', 'iqy', 'bas', 'vb', 'ade', 'adp', 'mde',
  // Office files that carry macros, and add-ins
  'docm', 'dotm', 'xlsm', 'xltm', 'xlsb', 'xlam', 'pptm', 'potm', 'ppam', 'ppsm', 'sldm',
  // Mac plug-ins and browser extensions
  'dylib', 'saver', 'service', 'prefpane', 'osax', 'xpi',
].map((e) => e.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('|') + ')$', 'i');

function isRunnable(file) {
  // A name may carry a Windows data stream (a.exe::$DATA, a.rdp:Zone.Identifier), which still opens the file.
  const whole = String(file);
  const cut = Math.max(whole.lastIndexOf('/'), whole.lastIndexOf('\\')) + 1;
  const trim = (n) => n.replace(/[. ]+$/, '');
  // The whole name is tested, and so is the name with a stream cut off, on every system.
  // A colon is an ordinary character on a Mac or Linux, but testing the shorter name there
  // only catches more, which is the safe side.
  const name = trim(whole);
  if (RUNNABLE.test(name)) return true;
  if (RUNNABLE.test(trim(whole.slice(0, cut) + whole.slice(cut).replace(/:.*$/, '')))) return true;
  // No extension at all, and the system could run it: a program or a script, on a computer that has such a bit.
  if (process.platform !== 'win32' && !path.extname(name)) {
    try {
      const st = fs.statSync(name);
      if (st.isFile() && (st.mode & 0o111)) return true;
    } catch { /* not there */ }
  }
  return false;
}

/** Throws `message` while a long job is running; for the calls that change folders or drop the session. */
function notWhileRunning(running, message) {
  if (running) throw new Error(message);
}

/** Starts the one long job: refuses, with `message`, while another is running, so its Stop is never lost. */
function startJob(running, make, message) {
  notWhileRunning(running, message);
  return make();
}

/**
 * How the media scheme answers a read of `size` bytes with this Range header (or none).
 * { status: 200 | 206 | 416, start, end, length, contentRange }. An empty file has no byte to read: it is answered
 * 200 with a length of 0 and `empty: true` (no stream is made, since a stream cannot end before it starts).
 */
function mediaRange(size, header) {
  if (size === 0) {
    const asked = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
    if (asked && (asked[1] || asked[2])) return { status: 416, contentRange: 'bytes */0' };
    return { status: 200, start: 0, end: -1, length: 0, empty: true };
  }
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else {
      start = Math.max(0, size - Number(range[2]));
    }
    if (start > end || start >= size) return { status: 416, contentRange: `bytes */${size}` };
    status = 206;
  }
  return { status, start, end, length: end - start + 1, contentRange: status === 206 ? `bytes ${start}-${end}/${size}` : null };
}

module.exports = { realOrNearest, RUNNABLE, isRunnable, notWhileRunning, startJob, mediaRange };
