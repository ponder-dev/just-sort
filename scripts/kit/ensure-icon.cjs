/* PonderDev kit 1.9.0, built from kit/src. Do not edit: run bin/kit-sync. */
'use strict';
// build/icon.png is not in git (it is made from build/icon.svg), and the
// Windows and Linux installers pack it. Make it when it is not there, so a
// fresh checkout's `npm run dist:win` or `dist:linux` has an icon. CI makes it
// in its own step first (with the flags a runner needs), so there it is a no-op.

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const root = path.resolve(__dirname, '..', '..');
// The iconset too: the Linux build's menu-entry script ships its 512 px icon;
// and the .ico, for a tool whose Windows build packs one.
const needs = ['icon.png', 'icon.iconset/icon_512x512.png'];
if (/^\s*icon:\s*build\/icon\.ico\s*$/m.test(fs.readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'))) needs.push('icon.ico');
if (needs.some((f) => !fs.existsSync(path.join(root, 'build', f)))) {
  execSync('npm run icon:png', { cwd: root, stdio: 'inherit' });
}
