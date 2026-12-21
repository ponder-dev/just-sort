'use strict';

/*
 * Finding ffmpeg and ffprobe.
 *
 * The desktop app carries its own copies, because someone downloading a free
 * app should not then have to install a video tool to see a video's still or a
 * song's waveform. The command line does not carry them: anyone in a terminal
 * either has ffmpeg or can install it with one command (JUSTSORT_FFMPEG names
 * one, else the PATH).
 *
 * Unlike an app that cannot work without them, Just Sort can: a file whose
 * picture cannot be made is a card with its kind, name and size, and a video or
 * a sound still plays. So a missing program is null here, never an error.
 */

const fs = require('node:fs');
const path = require('node:path');

const EXE = process.platform === 'win32' ? '.exe' : '';

function runnable(full) {
  try {
    if (!fs.statSync(full).isFile()) return false;
    // Runnable, not only present: a copy unzipped by hand without its execute
    // bit would otherwise win over a good one and fail at spawn.
    if (process.platform !== 'win32') fs.accessSync(full, fs.constants.X_OK);
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * One program out of a vendor folder: the file named for the platform and arch
 * (the names fetch-ffmpeg.mjs writes), or the shared Linux build's bin folder.
 */
function fromDir(dir, name) {
  if (!dir) return null;
  // Platform first: Linux and Mac both call themselves x64, so an arch alone
  // is not enough to tell a Linux binary from a Mac one sitting side by side.
  const candidates = [
    path.join(dir, `${name}-${process.platform}-${process.arch}${EXE}`),
    path.join(dir, `${process.platform}-${process.arch}`, 'bin', name + EXE),
    path.join(dir, `${name}-${process.arch}${EXE}`),
    path.join(dir, `${name}${EXE}`),
  ];
  return candidates.find(runnable) || null;
}

/** The PATH searched here rather than by asking `which`, which a minimal Linux image does not have. */
function fromPath(name) {
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, name + EXE);
    if (runnable(full)) return full;
  }
  return null;
}

/**
 * name: 'ffmpeg' or 'ffprobe'. dirs: vendor folders to try first. allowPath:
 * false for the packaged app, which must not lean on the machine's own copy.
 * Returns a path, or null.
 */
function resolve(name, dirs = [], allowPath = true) {
  for (const dir of dirs) {
    const hit = fromDir(dir, name);
    if (hit) return hit;
  }
  if (!allowPath) return null;
  const named = process.env[`JUSTSORT_${name.toUpperCase()}`];
  if (named && runnable(named)) return named;
  return fromPath(name);
}

/**
 * The arguments for ffmpeg or ffprobe reading a file the person chose: local files only, so a playlist or
 * other text that names an address (http, tcp, a path on a network share) in a hostile file is not followed.
 */
function localOnly(args) {
  return ['-protocol_whitelist', 'file', ...args];
}

module.exports = { resolve, fromDir, fromPath, localOnly };
