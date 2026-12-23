// The drawing build/icon.svg came from. It writes the two last candidates, justsort-g8.svg and
// justsort-g9.svg, into the folder it is run in; g9 is the icon.
//
//   node scripts/make-icon-art.mjs

import { icon } from './icon-frame.mjs';
import { writeFileSync } from 'fs';
const grad = (id, x1, y1, x2, y2, a, b) => `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
const STEEL = ['#f2f4f8', '#9aa2b4'], ACC = ['#ffd166', '#f0a93c'];
const T = (x, y, r, body) => `<g transform="translate(${x} ${y}) rotate(${r})">${body}</g>`;
const frame = (name, defs, art) => writeFileSync(`justsort-${name}.svg`, icon(defs, art));
// photo card, centred on 0,0
const photo = (w, h, id) => {
  const x = -w / 2, y = -h / 2;
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${w * .1}" fill="#ffffff"/>
  <circle cx="${x + w * .3}" cy="${y + h * .3}" r="${w * .12}" fill="url(#${id}sun)"/>
  <path d="M${x + w * .1} ${y + h * .86} L${x + w * .42} ${y + h * .5} L${x + w * .62} ${y + h * .72} L${x + w * .74} ${y + h * .6} L${x + w * .9} ${y + h * .86}Z" fill="url(#${id}hill)"/>`;
};
// plain file: paper with a folded corner (steel fold), carrying a note sign (accent disc + violet note)
const file = (w, h, id, sign) => {
  const x = -w / 2, y = -h / 2, f = w * .34, r = w * .08;
  const paper = `<path d="M${x + r} ${y} L${x + w - f} ${y} L${x + w} ${y + f} L${x + w} ${y + h - r} Q${x + w} ${y + h} ${x + w - r} ${y + h} L${x + r} ${y + h} Q${x} ${y + h} ${x} ${y + h - r} L${x} ${y + r} Q${x} ${y} ${x + r} ${y}Z" fill="#ffffff"/>
  <path d="M${x + w - f} ${y} L${x + w} ${y + f} L${x + w - f + 0} ${y + f}Z" fill="url(#${id}fold)"/>`;
  const cx = 0, cy = h * .14;
  const signs = {
    note: `<circle cx="${cx}" cy="${cy}" r="${w * .27}" fill="url(#${id}sun)"/><path d="M${cx - w * .06} ${cy + w * .12} L${cx - w * .06} ${cy - w * .13} L${cx + w * .12} ${cy - w * .18} L${cx + w * .12} ${cy + w * .07}" fill="none" stroke="#8a5cf6" stroke-width="${w * .075}" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${cx - w * .11}" cy="${cy + w * .13}" r="${w * .08}" fill="#8a5cf6"/><circle cx="${cx + w * .07}" cy="${cy + w * .08}" r="${w * .08}" fill="#8a5cf6"/>`,
    lines: `<g fill="url(#${id}hill)"><rect x="${x + w * .16}" y="${cy - w * .2}" width="${w * .68}" height="${w * .085}" rx="${w * .04}"/><rect x="${x + w * .16}" y="${cy}" width="${w * .68}" height="${w * .085}" rx="${w * .04}"/><rect x="${x + w * .16}" y="${cy + w * .2}" width="${w * .44}" height="${w * .085}" rx="${w * .04}"/></g>`,
  };
  return paper + signs[sign];
};
const fdefs = (id, h) => grad(id + 'sun', 0, -h / 2, 0, h / 2, ...ACC) + grad(id + 'hill', 0, -h / 2, 0, h / 2, '#6d8bff', '#8a5cf6') + grad(id + 'fold', 0, -h / 2, 0, h / 2, '#f2f4f8', '#9aa2b4');

// natural folder: back with a tab on the left, front a little lower; w x h about 4:3
const folderBack = (x, y, w, h, dark) => { const t = 20, r = 14, tw = w * .38; return `<path d="M${x} ${y + t + r} Q${x} ${y + t} ${x + r} ${y + t} L${x + 12} ${y + t} Q${x + 20} ${y + t} ${x + 22} ${y + t - 8} L${x + 26} ${y + 8} Q${x + 30} ${y} ${x + 40} ${y} L${x + tw} ${y} Q${x + tw + 12} ${y} ${x + tw + 18} ${y + t - 4} Q${x + tw + 22} ${y + t} ${x + tw + 32} ${y + t} L${x + w - r} ${y + t} Q${x + w} ${y + t} ${x + w} ${y + t + r} L${x + w} ${y + h - r} Q${x + w} ${y + h} ${x + w - r} ${y + h} L${x + r} ${y + h} Q${x} ${y + h} ${x} ${y + h - r}Z" fill="${dark}"/>`; };
const folderFront = (x, y, w, h, f) => `<rect x="${x}" y="${y + 34}" width="${w}" height="${h - 34}" rx="16" fill="url(#${f})"/>`;
const DK = { st: '#9aa2b4', ac: '#f0a93c' };
const xs = [226, 420, 614], W = 184, H = 150, Y = 600, fs = ["st", "ac", "st"];
const base = grad('st', 0, Y, 0, Y + H, ...STEEL) + grad('ac', 0, Y, 0, Y + H, ...ACC) + fdefs('g', 270);
const backs = xs.map((x, i) => folderBack(x, Y, W, H, DK[fs[i]])).join('');
const fronts = xs.map((x, i) => folderFront(x, Y, W, H, fs[i])).join('');
const MID = xs[1] + W / 2;
// round 7, from G6: the folders sit lower, the picture is bigger, still tilted 8 deg
const LAND = (cw, ch, rot, gap, dy) => {
  const a = rot * Math.PI / 180, hh = (cw / 2) * Math.abs(Math.sin(a)) + (ch / 2) * Math.cos(a);
  const cy = Y - gap - hh, top = cy - hh, mid = (top + Y + H) / 2;
  return `<g transform="translate(0 ${(512 - mid + dy).toFixed(1)})">${backs}${T(MID, cy.toFixed(1), rot, photo(cw, ch, 'g'))}${fronts}</g>`;
};
frame('g8', base, LAND(264, 198, 8, 34, -28));  // a little lower, a little bigger
frame('g9', base, LAND(288, 216, 8, 46, -23));  // lower again, bigger again
