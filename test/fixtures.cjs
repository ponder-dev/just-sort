'use strict';

/*
 * Small real files for the tests: JPEGs, HEICs and MP4s that carry a date the
 * way a camera writes it, built byte by byte so no sample photo is needed.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function u16(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }
function be32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }
function be16(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; }

/** A little-endian TIFF block with DateTimeOriginal in the Exif IFD. date: '2019:04:12 10:11:12'. */
function exifTiff(date, tag = 0x9003) {
  const text = Buffer.from(`${date}\0`, 'latin1');
  const head = Buffer.concat([Buffer.from('II'), u16(42), u32(8)]);
  // IFD0 at 8: one entry (ExifIFD pointer), next = 0. 2 + 12 + 4 = 18 bytes, so ExifIFD at 26.
  const ifd0 = Buffer.concat([u16(1), u16(0x8769), u16(4), u32(1), u32(26), u32(0)]);
  // ExifIFD at 26: one entry, 18 bytes, so the string at 44.
  const exifIfd = Buffer.concat([u16(1), u16(tag), u16(2), u32(text.length), u32(44), u32(0)]);
  return Buffer.concat([head, ifd0, exifIfd, text]);
}

function jpeg(date, extra = '') {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (date) {
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff(date)]);
    parts.push(Buffer.from([0xff, 0xe1]), be16(body.length + 2), body);
  }
  parts.push(Buffer.from(extra), Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

function box(type, ...payload) {
  const body = Buffer.concat(payload);
  return Buffer.concat([be32(body.length + 8), Buffer.from(type, 'latin1'), body]);
}

/** An MP4 whose movie header says it was made at `iso` (UTC). moovFirst false puts moov after the data. */
function mp4(iso, { moovFirst = true } = {}) {
  const seconds = Math.round(Date.parse(iso) / 1000) + 2082844800;
  const mvhd = box('mvhd', Buffer.from([0, 0, 0, 0]), be32(seconds), be32(seconds), be32(1000), be32(0), Buffer.alloc(80));
  const moov = box('moov', mvhd);
  const ftyp = box('ftyp', Buffer.from('isom'), be32(0), Buffer.from('isom'));
  const mdat = box('mdat', Buffer.alloc(64, 7));
  return Buffer.concat(moovFirst ? [ftyp, moov, mdat] : [ftyp, mdat, moov]);
}

/** A HEIC whose Exif item sits in mdat, found through iinf and iloc as a phone writes it. */
function heic(date) {
  const exif = Buffer.concat([be32(0), exifTiff(date)]);
  const ftyp = box('ftyp', Buffer.from('heic'), be32(0), Buffer.from('mif1heic'));
  const infe = box('infe', Buffer.from([2, 0, 0, 0]), be16(1), be16(0), Buffer.from('Exif'), Buffer.from('Exif\0'));
  const iinf = box('iinf', Buffer.from([0, 0, 0, 0]), be16(1), infe);
  const ilocFor = (offset) => box('iloc', Buffer.from([0, 0, 0, 0]), Buffer.from([0x44, 0x00]), be16(1), be16(1), be16(0), be16(1), be32(offset), be32(exif.length));
  const metaFor = (offset) => box('meta', Buffer.from([0, 0, 0, 0]), iinf, ilocFor(offset));
  const base = ftyp.length + metaFor(0).length + 8;
  return Buffer.concat([ftyp, metaFor(base), box('mdat', exif)]);
}

function tempDir(label) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `justsort-${label}-`)));
}

function put(dir, name, data, when) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  if (when) fs.utimesSync(file, new Date(when), new Date(when));
  return file;
}

module.exports = { exifTiff, jpeg, mp4, heic, tempDir, put };
