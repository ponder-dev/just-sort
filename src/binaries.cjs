'use strict';

/*
 * Which ffmpeg and ffprobe to run.
 *
 * Where a copy can be is the kit's one lookup (kit/binaries.cjs): the Tool
 * Belt's shared copy first, then the copy the desktop app carries, then a
 * checkout's vendor folder. What this file adds is who may look further. The
 * packaged app never does: someone who installed it is owed the build it was
 * tested with. A checkout of the app may use JUSTSORT_FFMPEG (or
 * JUSTSORT_FFPROBE) or the PATH. So does the command line, which carries no
 * copy: anyone in a terminal either has ffmpeg or can install it with one
 * command.
 *
 * Unlike an app that cannot work without them, Just Sort can: a file whose
 * picture cannot be made is a card with its kind, name and size, and a video or
 * a sound still plays. So a missing program is null here, never an error.
 */

const fs = require('node:fs');
const path = require('node:path');
const kit = require('./kit/binaries.cjs');

const ROOT = path.join(__dirname, '..');

let app = null; // { packaged }, once the desktop app has said it is the one running

/** The desktop app calls this as it starts, so that nothing in it falls back to the PATH when it is packaged. */
function inApp(packaged) { app = { packaged: !!packaged }; }

function runnable(full) {
  try {
    if (!fs.statSync(full).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(full, fs.constants.X_OK);
    return true;
  } catch (err) {
    return false;
  }
}

const named = (name) => process.env[`JUSTSORT_${name.toUpperCase()}`];

/** name: 'ffmpeg' or 'ffprobe'. The desktop app's own answer: a path, or null. */
function forApp(name, packaged) {
  const own = kit.find(name, { root: ROOT });
  if (own || packaged) return own;
  const given = named(name);
  if (given && runnable(given)) return given;
  return kit.find(name, { root: ROOT, allowPath: true });
}

/**
 * What the engine runs when nobody gave it a program: in the app, forApp's
 * answer; on the command line, the belt's copy when the belt is running it,
 * else what JUSTSORT_FFMPEG or JUSTSORT_FFPROBE names, else the bare name for
 * the PATH to answer. Null only in the packaged app without its own copy.
 */
function program(name) {
  if (app) return forApp(name, app.packaged);
  if (process.env.JUST_SHARED_FFMPEG || process.env.JUST_PART_DIR) {
    const own = kit.find(name, { root: ROOT });
    if (own) return own;
  }
  return named(name) || name;
}

/**
 * The arguments for ffmpeg or ffprobe reading a file the person chose: local files only, so a playlist or
 * other text that names an address (http, tcp, a path on a network share) in a hostile file is not followed.
 */
function localOnly(args) {
  return ['-protocol_whitelist', 'file', ...args];
}

module.exports = { inApp, forApp, program, localOnly };
