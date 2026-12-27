/* PonderDev kit 1.9.0, built from kit/src. Do not edit: run bin/kit-sync. */
'use strict';
/*
 * kit, main side: a picture read through ffmpeg whole, upright and in sRGB.
 *
 *   const { picture, graph } = require('./kit/picture.cjs');
 *   const p = picture(file, info);   // info: ffprobe's JSON with -show_streams and -show_stream_groups
 *   p.width, p.height                // as the picture is shown
 *   [...p.input, '-filter_complex', graph(p, 0, 'scale=320:-2'), '-frames:v', '1', out]
 *
 * p is plain data, so it can cross to a window. p.input ends in '-i', file and may start with -noautorotate.
 * graph(p, n, ...more) is the chain from input n: p.stream, p.filters and then `more`. A video can be asked about
 * too: its size is turned as ffmpeg turns it, and nothing else is read or changed.
 *
 * Why the turn in a picture's EXIF is applied here: ffmpeg 9 applies it to a JPEG, older ones do not, and none
 * does for a HEIC. -noautorotate and our own filters give one answer everywhere. (A PNG written from such a run
 * would still carry the tag; write JPEG, video or raw pixels.)
 */
const fs = require('node:fs');

const STILL = /^(\xff\xd8\xff|\x89PNG|RIFF....WEBP|II\*\0|MM\0\*|....ftyp(hei|hev|mif|msf|avi[fs]))/s;
const TURNS = { 2: ['hflip'], 3: ['hflip', 'vflip'], 4: ['vflip'], 5: ['transpose=0'], 6: ['transpose=1'], 7: ['transpose=3'], 8: ['transpose=2'] };

/* Display P3 to sRGB with filters every ffmpeg has (zscale is missing from many): to linear light in 16 bits,
   the primaries' matrix, and back. The profile and the tag go with the old colours. */
const each = (e) => `lutrgb=r='${e}':g='${e}':b='${e}'`;
const P3_TO_SRGB = [
  'format=gbrp16le|gbrap16le',
  each('if(lte(val/maxval,0.04045),val/12.92,pow((val/maxval+0.055)/1.055,2.4)*maxval)'),
  'colorchannelmixer=1.2249401:-0.2249402:0:0:-0.0420569:1.0420571:0:0:-0.0196376:-0.0786361:1.0982735',
  each('if(lte(val/maxval,0.0031308),val*12.92,(1.055*pow(val/maxval,1/2.4)-0.055)*maxval)'),
  'format=gbrp|gbrap', 'setparams=color_primaries=bt709', 'sidedata=mode=delete:type=ICC_PROFILE',
];

/* Where the TIFF block that holds the EXIF starts, or -1. */
function exifAt(b) {
  const head = b.toString('latin1', 0, 12);
  if (/^(II\*\0|MM\0\*)/.test(head)) return 0;
  if (head.startsWith('\xff\xd8')) {
    // segment by segment up to the picture data, so a preview inside the file is never asked
    for (let p = 2; p + 10 <= b.length && b[p] === 0xff && b[p + 1] !== 0xda; p += 2 + b.readUInt16BE(p + 2)) {
      if (b[p + 1] === 0xe1 && b.toString('latin1', p + 4, p + 10) === 'Exif\0\0') return p + 10;
    }
    return -1;
  }
  const png = head.startsWith('\x89PNG');
  if (png || head.startsWith('RIFF')) {
    for (let p = png ? 8 : 12; p + 8 <= b.length;) {
      const size = png ? b.readUInt32BE(p) : b.readUInt32LE(p + 4);
      if (b.toString('latin1', png ? p + 4 : p, png ? p + 8 : p + 4) === (png ? 'eXIf' : 'EXIF')) {
        return p + 8 + (b.toString('latin1', p + 8, p + 14) === 'Exif\0\0' ? 6 : 0);
      }
      p += png ? 12 + size : 8 + size + (size & 1);
    }
    return -1;
  }
  // HEIF: a rotation or mirror box is the turn, and ffmpeg applies it itself
  if (b.includes('irot') || b.includes('imir')) return -1;
  // The TIFF block follows "Exif", or in some files just the item's offset of nothing.
  const m = /(?:Exif\0\0|\0\0\0\0)(II\*\0|MM\0\*)/.exec(b.toString('latin1'));
  return m ? m.index + m[0].length - 4 : -1;
}

/** The EXIF orientation (1 to 8) a picture's bytes leave for the viewer to apply; 1 when none. */
function orientation(b) {
  try {
    const at = exifAt(b);
    if (at < 0) return 1;
    const t = b.subarray(at);
    const le = t[0] === 0x49;
    const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
    const ifd = le ? t.readUInt32LE(4) : t.readUInt32BE(4);
    for (let i = 0, n = u16(ifd); i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (u16(e) === 0x0112) return TURNS[u16(e + 8)] ? u16(e + 8) : 1;
    }
  } catch { /* a cut or odd block says nothing */ }
  return 1;
}

/* An ICC profile is P3 when its red primary is P3's. It sits whole in a JPEG, HEIF, WebP or TIFF, and packed
   in a PNG's iCCP chunk. */
function isP3(b) {
  try {
    const packed = b.toString('latin1', 1, 4) === 'PNG' ? b.indexOf('iCCP') : -1;
    if (packed > 0) {
      const chunk = b.subarray(packed + 4, packed + 4 + b.readUInt32BE(packed - 4));
      b = require('node:zlib').inflateSync(chunk.subarray(chunk.indexOf(0) + 2));
    }
    const icc = b.subarray(b.indexOf('acsp') - 36);
    for (let i = 0, n = icc.readUInt32BE(128); i < n && i < 100; i++) {
      if (icc.toString('latin1', 132 + i * 12, 136 + i * 12) !== 'rXYZ') continue;
      const at = icc.readUInt32BE(136 + i * 12) + 8;
      return Math.abs(icc.readInt32BE(at) / 65536 - 0.5151) < 0.003 && Math.abs(icc.readInt32BE(at + 4) / 65536 - 0.2412) < 0.003;
    }
  } catch { /* no profile to read */ }
  return false;
}

function stillBytes(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    return STILL.test(head.toString('latin1')) && fs.fstatSync(fd).size < 2 ** 28 ? fs.readFileSync(fd) : null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function picture(file, info) {
  const video = (info.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  // A phone's HEIC is a grid of tiles, and its first stream is only the first tile.
  const grids = (info.stream_groups || []).filter((g) => g.type === 'Tile Grid');
  const grid = grids.find((g) => g.disposition && g.disposition.default) || grids[0];
  const shape = (grid && grid.components && grid.components[0]) || video || {};
  const bytes = stillBytes(file);
  const exif = bytes ? orientation(bytes) : 1;
  const turn = [...(shape.side_data_list || []), ...((grid && grid.side_data_list) || [])].find((d) => d.rotation !== undefined);
  const rotation = Number(turn ? turn.rotation : shape.tags && shape.tags.rotate) || 0;
  const sideways = exif > 1 ? exif >= 5 : Math.abs(Math.round(rotation)) % 180 === 90;
  const p3 = Boolean(bytes) && ((video && video.color_primaries === 'smpte432') || isP3(bytes));
  const stream = grid ? `g:${grid.index || 0}` : String((video && video.index) || 0);
  return {
    width: Number(sideways ? shape.height : shape.width) || 0,
    height: Number(sideways ? shape.width : shape.height) || 0,
    input: [...(exif > 1 ? ['-noautorotate'] : []), '-i', file],
    stream,
    filters: [...(TURNS[exif] || []), ...(p3 ? P3_TO_SRGB : [])],
  };
}

const graph = (p, n, ...more) => `[${n}:${p.stream}]${[...p.filters, ...more].join(',') || 'null'}`;

module.exports = { picture, graph, orientation };
