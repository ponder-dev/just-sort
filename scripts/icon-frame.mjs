// The house icon frame the drawing sits on (make-icon-art.mjs): the superellipse tile (exponent 5, 824 inside
// 1024), the diagonal house gradient and the drop shadow under the art.
const CANVAS = 1024, ART = 824, N = 5;

function squirclePath(cx, cy, radius, exponent = N, steps = 720) {
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * 2 * Math.PI, c = Math.cos(t), s = Math.sin(t);
    pts.push(`${(cx + radius * Math.sign(c) * Math.abs(c) ** (2 / exponent)).toFixed(2)},${(cy + radius * Math.sign(s) * Math.abs(s) ** (2 / exponent)).toFixed(2)}`);
  }
  return 'M' + pts.join('L') + 'Z';
}
const TILE = squirclePath(CANVAS / 2, CANVAS / 2, ART / 2, N);
// A whole icon: the drawing's <defs> content and its artwork, on the tile. Artwork must stay on the tile.
export function icon(defs, art) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.35" y2="1"><stop offset="0" stop-color="#6d8bff"/><stop offset="1" stop-color="#8a5cf6"/></linearGradient>
    <filter id="drop" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="12" stdDeviation="15" flood-color="#0b0910" flood-opacity="0.30"/></filter>
    <clipPath id="tileclip"><path d="${TILE}"/></clipPath>
    ${defs}
  </defs>
  <path d="${TILE}" fill="url(#bg)"/>
  <g id="art" filter="url(#drop)">${art}</g>
</svg>
`;
}
