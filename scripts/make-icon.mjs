// Just Sort's icon is a finished design: build/icon.svg is the vector, and `npm run icon` makes the
// png and the icns from it. This step only checks the vector is there, so the release workflow's
// `npm run icon:svg` stays a step that cannot damage it. The drawing it came from is
// scripts/make-icon-art.mjs.
//
//   node scripts/make-icon.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'icon.svg');
if (!fs.existsSync(file)) { console.error('build/icon.svg is missing: it is the designed icon and is kept in git.'); process.exit(1); }
console.log('build/icon.svg is the finished icon; nothing to draw.');
