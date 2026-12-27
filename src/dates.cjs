'use strict';

/*
 * Reads the date a camera wrote into a file, with no library: the formats
 * involved are small and fixed, and reading them ourselves means no licence
 * to carry and nothing to keep updated.
 *
 *   JPEG, TIFF, raw (CR2, NEF, ARW, DNG, ORF, RW2, PEF): the EXIF block.
 *   HEIC, HEIF, AVIF, CR3: the EXIF item inside the ISO box structure.
 *   WebP, PNG: their EXIF chunk.
 *   MP4, MOV, M4V, 3GP: the movie header's creation time (UTC, shown local).
 *   Anything else: nothing (the caller tries the name, then the file's date).
 *
 * Every read is bounded and every parse is defensive: a damaged file gives
 * null, never an exception, because one bad photo must not stop a sort.
 */

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const plan = require('./plan.js');
const { localOnly, program } = require('./binaries.cjs');

const WINDOW = 2 * 1024 * 1024;

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buffer, got, length - got, position + got);
    if (!n) break;
    got += n;
  }
  return got === length ? buffer : buffer.subarray(0, got);
}

/* ------------------------------------------------------------------ TIFF */

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/** "2019:04:12 10:11:12" to a local ISO string, or null (also for 0000:00:00). */
function exifString(text) {
  const m = /^\s*(\d{4})[:\-/](\d{2})[:\-/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text);
  if (!m) return null;
  return plan.isoLocal(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

/**
 * Walks a TIFF structure (the part EXIF lives in). `buf` starts at the TIFF
 * header. Returns { date, thumbnail: { offset, length } | null }, offsets
 * relative to the start of `buf`.
 */
function parseTiff(buf) {
  if (!buf || buf.length < 8) return { date: null, thumbnail: null };
  const order = buf.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return { date: null, thumbnail: null };
  const le = order === 'II';
  const u16 = (o) => (o + 2 <= buf.length ? (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o)) : null);
  const u32 = (o) => (o + 4 <= buf.length ? (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o)) : null);
  const magic = u16(2);
  // 42 for TIFF, 0x4F52 for Olympus raw, 0x55 for Panasonic raw: all the same layout.
  if (magic !== 42 && magic !== 0x4f52 && magic !== 0x55) return { date: null, thumbnail: null };

  const found = { 0x9003: null, 0x9004: null, 0x0132: null };
  let thumbnail = null;
  const seen = new Set();

  function ifd(offset, depth) {
    if (offset === null || offset < 8 || offset >= buf.length || seen.has(offset) || depth > 3) return null;
    seen.add(offset);
    const count = u16(offset);
    if (count === null || count > 500) return null;
    const tags = {};
    for (let i = 0; i < count; i++) {
      const e = offset + 2 + i * 12;
      const tag = u16(e);
      const type = u16(e + 2);
      const n = u32(e + 4);
      if (tag === null || type === null || n === null) break;
      const size = (TYPE_SIZE[type] || 1) * n;
      const valueAt = size <= 4 ? e + 8 : u32(e + 8);
      tags[tag] = { type, n, valueAt, size };
    }
    for (const tag of [0x9003, 0x9004, 0x0132]) {
      const t = tags[tag];
      if (t && t.type === 2 && t.valueAt !== null && t.valueAt + t.size <= buf.length && !found[tag]) {
        found[tag] = exifString(buf.toString('latin1', t.valueAt, t.valueAt + t.size));
      }
    }
    if (tags[0x8769]) ifd(u32(tags[0x8769].valueAt), depth + 1);
    return { tags, next: u32(offset + 2 + count * 12) };
  }

  const first = ifd(u32(4), 0);
  if (first) {
    const second = ifd(first.next, 1);
    if (second && second.tags[0x0201] && second.tags[0x0202]) {
      const offset = u32(second.tags[0x0201].valueAt);
      const length = u32(second.tags[0x0202].valueAt);
      if (offset && length && offset + length <= buf.length) thumbnail = { offset, length };
    }
  }
  // DateTimeOriginal, then DateTimeDigitized. DateTime (0x0132) is when the
  // file was last edited, so it is passed apart: it is used only when the name
  // has no date either.
  return { date: found[0x9003] || found[0x9004] || null, edited: found[0x0132] || null, thumbnail };
}

/* ------------------------------------------------------------------ JPEG */

/** The TIFF block of a JPEG's EXIF segment, or null. */
function jpegExif(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let p = 2;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff) { p++; continue; }
    const marker = buf[p + 1];
    if (marker === 0xff) { p++; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue; }
    const length = buf.readUInt16BE(p + 2);
    if (marker === 0xe1 && buf.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
      return buf.subarray(p + 10, p + 2 + length);
    }
    p += 2 + length;
  }
  return null;
}

/* ------------------------------------------------------------ ISO boxes */

function boxAt(fd, position, limit) {
  if (position + 8 > limit) return null;
  const head = readAt(fd, position, 16);
  if (head.length < 8) return null;
  let size = head.readUInt32BE(0);
  const type = head.toString('latin1', 4, 8);
  let header = 8;
  if (size === 1) {
    if (head.length < 16) return null;
    size = Number(head.readBigUInt64BE(8));
    header = 16;
  } else if (size === 0) size = limit - position;
  if (size < header || position + size > limit) return null;
  return { type, start: position, header, size, end: position + size };
}

function eachBox(fd, from, to, visit) {
  for (let p = from, guard = 0; p < to && guard < 5000; guard++) {
    const box = boxAt(fd, p, to);
    if (!box) return;
    if (visit(box) === false) return;
    p = box.end;
  }
}

/** HEIC, HEIF, AVIF: the TIFF block of the Exif item, read from wherever the file keeps it. */
function heifExif(fd, fileSize) {
  let result = null;
  eachBox(fd, 0, fileSize, (top) => {
    if (top.type !== 'meta') return true;
    const bodyStart = top.start + top.header + 4; // full box: version and flags
    let exifId = null;
    let iloc = null;
    eachBox(fd, bodyStart, top.end, (box) => {
      if (box.type === 'iinf') {
        const body = readAt(fd, box.start + box.header, Math.min(box.size - box.header, 1 << 20));
        const version = body[0];
        let p = version === 0 ? 6 : 8;
        while (p + 12 <= body.length) {
          const size = body.readUInt32BE(p);
          if (size < 12 || p + size > body.length) break;
          if (body.toString('latin1', p + 4, p + 8) === 'infe') {
            const v = body[p + 8];
            const idAt = p + 12;
            const typeAt = v >= 3 ? idAt + 6 : idAt + 4;
            const id = v >= 3 ? body.readUInt32BE(idAt) : body.readUInt16BE(idAt);
            if (v >= 2 && body.toString('latin1', typeAt, typeAt + 4) === 'Exif') exifId = id;
          }
          p += size;
        }
      } else if (box.type === 'iloc') {
        iloc = box;
      }
      return true;
    });
    if (exifId === null || !iloc) return false;
    const b = readAt(fd, iloc.start + iloc.header, Math.min(iloc.size - iloc.header, 1 << 20));
    const version = b[0];
    const offsetSize = b[4] >> 4;
    const lengthSize = b[4] & 15;
    const baseSize = b[5] >> 4;
    const indexSize = version === 1 || version === 2 ? b[5] & 15 : 0;
    let p = 6;
    const rd = (n) => {
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 256 + b[p + i];
      p += n;
      return v;
    };
    const items = version < 2 ? rd(2) : rd(4);
    for (let i = 0; i < items && p < b.length; i++) {
      const id = version < 2 ? rd(2) : rd(4);
      if (version === 1 || version === 2) rd(2);
      rd(2);
      const base = rd(baseSize);
      const extents = rd(2);
      for (let e = 0; e < extents; e++) {
        if (indexSize) rd(indexSize);
        const off = rd(offsetSize);
        const len = rd(lengthSize);
        if (id === exifId && e === 0 && len > 8 && len < 8 * 1024 * 1024) {
          const data = readAt(fd, base + off, len);
          // The item starts with the length of a prefix to skip before the TIFF header.
          const skip = data.length >= 4 ? data.readUInt32BE(0) : 0;
          result = data.subarray(4 + skip);
        }
      }
    }
    return false;
  });
  return result;
}

/** CR3 keeps a plain TIFF-shaped block in a CMT2 box inside moov. */
function cr3Exif(buf) {
  const at = buf.indexOf('CMT2');
  if (at < 4) return null;
  const size = buf.readUInt32BE(at - 4);
  return size > 16 && at - 4 + size <= buf.length ? buf.subarray(at + 4, at - 4 + size) : null;
}

/* --------------------------------------------------------- RIFF and PNG */

function webpExif(buf) {
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
  let p = 12;
  while (p + 8 <= buf.length) {
    const type = buf.toString('latin1', p, p + 4);
    const size = buf.readUInt32LE(p + 4);
    if (type === 'EXIF') {
      const data = buf.subarray(p + 8, p + 8 + size);
      return data.toString('latin1', 0, 6) === 'Exif\0\0' ? data.subarray(6) : data;
    }
    p += 8 + size + (size & 1);
  }
  return null;
}

function pngExif(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let p = 8;
  while (p + 12 <= buf.length) {
    const size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    if (type === 'eXIf') return buf.subarray(p + 8, p + 8 + size);
    if (type === 'IDAT' || type === 'IEND') return null;
    p += 12 + size;
  }
  return null;
}

/* ------------------------------------------------------------------ video */

const MAC_EPOCH_OFFSET = 2082844800; // seconds from 1904 to 1970

// A time written with the zone it was recorded in, as phones and cameras put it in the movie's metadata.
const ZONED = /(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?[+-]\d\d:?\d\d/;

/**
 * When an MP4 or QuickTime file was made: the clock where it was recorded, when the file says which zone that was;
 * else the movie header's time, which is UTC, shown as this computer's local time.
 */
function movieDate(fd, fileSize) {
  let date = null;
  let there = null;
  eachBox(fd, 0, fileSize, (top) => {
    if (top.type !== 'moov') return true;
    eachBox(fd, top.start + top.header, top.end, (box) => {
      if (box.type === 'meta' || box.type === 'udta') {
        const m = ZONED.exec(readAt(fd, box.start + box.header, Math.min(box.size - box.header, 1 << 20)).toString('latin1'));
        if (m) there = there || plan.isoLocal(...m.slice(1, 7).map(Number));
        return true;
      }
      if (box.type !== 'mvhd') return true;
      const b = readAt(fd, box.start + box.header, 20);
      let seconds;
      if (b[0] === 1) seconds = Number(b.readBigUInt64BE(4));
      else seconds = b.readUInt32BE(4);
      if (seconds > MAC_EPOCH_OFFSET) {
        date = plan.isoFromDate(new Date((seconds - MAC_EPOCH_OFFSET) * 1000));
      }
      return true;
    });
    return false;
  });
  return there || date;
}

let probeState = { checked: false, path: null };

/** The path given, or the program binaries.cjs names, looked for once. */
function findFfprobe(given) {
  if (given) return given;
  if (!probeState.checked) {
    probeState = { checked: true, path: null };
    const candidate = program('ffprobe');
    const r = candidate && spawnSync(candidate, ['-version'], { encoding: 'utf8', timeout: 5000 });
    if (r && r.status === 0) probeState.path = candidate;
  }
  return probeState.path;
}

function ffprobeDate(file, ffprobe) {
  const r = spawnSync(ffprobe, localOnly(['-v', 'error', '-print_format', 'json', '-show_entries', 'format_tags=creation_time', file]), { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) return null;
  try {
    const value = JSON.parse(r.stdout).format.tags.creation_time;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : plan.isoFromDate(date);
  } catch { return null; }
}

/* ------------------------------------------------------------------ entry */

const ISO_EXT = new Set(['heic', 'heif', 'hif', 'avif', 'cr3']);
const TIFF_EXT = new Set(['tif', 'tiff', 'cr2', 'nef', 'nrw', 'arw', 'dng', 'orf', 'rw2', 'pef', 'srw']);
const MOVIE_EXT = new Set(['mp4', 'mov', 'm4v', '3gp', '3g2']);
const PROBE_EXT = new Set(['mkv', 'webm', 'avi', 'mts', 'm2ts', 'wmv', 'mpg', 'mpeg', 'flv', 'mxf']);

/**
 * { date, thumbnail } for one file. `thumbnail` is a Buffer of JPEG bytes when
 * the file carries one (JPEG, TIFF and raw). Never throws.
 */
function readCamera(file, { ffprobe = null, wantThumbnail = false } = {}) {
  const none = { date: null, thumbnail: null };
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const ext = plan.extOf(file);
    const head = () => readAt(fd, 0, Math.min(size, WINDOW));
    let tiff = null;
    let base = null;

    if (ISO_EXT.has(ext)) {
      tiff = heifExif(fd, size);
      if (!tiff && ext === 'cr3') tiff = cr3Exif(head());
    } else if (MOVIE_EXT.has(ext)) {
      const date = movieDate(fd, size) || (findFfprobe(ffprobe) ? ffprobeDate(file, findFfprobe(ffprobe)) : null);
      return { date, thumbnail: null };
    } else if (PROBE_EXT.has(ext)) {
      const probe = findFfprobe(ffprobe);
      return { date: probe ? ffprobeDate(file, probe) : null, thumbnail: null };
    } else if (TIFF_EXT.has(ext)) {
      base = head();
      tiff = base;
    } else if (ext === 'webp') {
      tiff = webpExif(head());
    } else if (ext === 'png') {
      tiff = pngExif(head());
    } else if (ext === 'jpg' || ext === 'jpeg' || ext === 'jfif' || ext === 'jpe') {
      tiff = jpegExif(head());
    } else {
      // A file with the wrong or no extension: look at what it is.
      const buf = head();
      if (buf[0] === 0xff && buf[1] === 0xd8) tiff = jpegExif(buf);
      else if (buf.toString('latin1', 4, 8) === 'ftyp') {
        const brand = buf.toString('latin1', 8, 12);
        if (/^(heic|heix|mif1|msf1|avif|hevc)/.test(brand)) tiff = heifExif(fd, size);
        else return { date: movieDate(fd, size), thumbnail: null };
      }
    }
    if (!tiff) return none;
    const parsed = parseTiff(tiff);
    let thumbnail = null;
    if (wantThumbnail && parsed.thumbnail) {
      const slice = tiff.subarray(parsed.thumbnail.offset, parsed.thumbnail.offset + parsed.thumbnail.length);
      if (slice[0] === 0xff && slice[1] === 0xd8) thumbnail = Buffer.from(slice);
    }
    return { date: parsed.date, edited: parsed.edited || null, thumbnail };
  } catch {
    return none;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

module.exports = { readCamera, parseTiff, jpegExif, heifExif, movieDate, exifString, findFfprobe };
