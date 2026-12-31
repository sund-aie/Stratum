/** Built-in patterns, vector brushes, arrowheads, width profiles, custom shapes and gradients. All generated in code. */
import type { Gradient, Pattern, Stop, SubPath, WidthPoint } from '../model/types';
import { rgb } from './color';
import { ellipseSub, fromSvg, polySub, polygonPts, starPts } from './path';
import { rng } from './geom';

/* ---- patterns ---------------------------------------------------------- */
function pat(id: string, name: string, w: number, h: number, f: (x: number, y: number) => readonly number[]): Pattern {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = f(x, y), i = (y * w + x) * 4; px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = c[3] ?? 255; }
  return { id, name, w, h, px };
}
/** Value noise that wraps at n, so textures tile. */
function wrapNoise(n: number, cells: number, seed: number): (x: number, y: number) => number {
  const r = rng(seed), g = Float32Array.from({ length: cells * cells }, () => r()), s = cells / n;
  const at = (i: number, j: number) => g[(((j % cells) + cells) % cells) * cells + (((i % cells) + cells) % cells)], e = (t: number) => t * t * (3 - 2 * t);
  return (x, y) => { const u = x * s, v = y * s, i = Math.floor(u), j = Math.floor(v), a = e(u - i), b = e(v - j); return (at(i, j) * (1 - a) + at(i + 1, j) * a) * (1 - b) + (at(i, j + 1) * (1 - a) + at(i + 1, j + 1) * a) * b; };
}
const G = (v: number) => [v, v, v];
export function builtinPatterns(): Pattern[] {
  const n1 = wrapNoise(128, 16, 3), n2 = wrapNoise(128, 32, 5), n3 = wrapNoise(128, 64, 9), n4 = wrapNoise(128, 4, 21), fb = (x: number, y: number) => 0.5 * n1(x, y) + 0.3 * n2(x, y) + 0.2 * n3(x, y);
  const grain = rng(77), gr = Float32Array.from({ length: 128 * 128 }, () => grain());
  return [
    pat('checks', 'Checkerboard', 16, 16, (x, y) => G((x >> 3) + (y >> 3) & 1 ? 90 : 200)),
    pat('dots', 'Dots', 16, 16, (x, y) => G(Math.hypot(x - 7.5, y - 7.5) < 4 ? 40 : 235)),
    pat('lines', 'Diagonal Lines', 12, 12, (x, y) => G((x + y) % 12 < 4 ? 60 : 225)),
    pat('grid', 'Grid', 20, 20, (x, y) => G(x === 0 || y === 0 ? 90 : 245)),
    pat('bricks', 'Bricks', 48, 32, (x, y) => { const row = (y >> 4) & 1, bx = (x + row * 24) % 48, m = y % 16 < 2 || bx < 2, v = (((bx >> 1) * 7 + (y >> 1) * 13 + row * 5) % 9) - 4; return m ? [196, 188, 176] : [164 + v * 2, 76 + v, 58 + v]; }),
    pat('weave', 'Weave', 32, 32, (x, y) => { const a = (x >> 3) & 1, b = (y >> 3) & 1, h = a ^ b, t = h ? x % 8 : y % 8; return G(150 + 70 * Math.sin(((t + 0.5) / 8) * Math.PI) - (h ? 0 : 30)); }),
    pat('canvas', 'Canvas', 64, 64, (x, y) => G(190 + 34 * Math.sin((x / 4) * Math.PI) * Math.sin((y / 4) * Math.PI) + (gr[(y * 128 + x) % gr.length] - 0.5) * 24)),
    pat('paper', 'Rough Paper', 128, 128, (x, y) => G(212 + (fb(x, y) - 0.5) * 70 + (gr[y * 128 + x] - 0.5) * 16)),
    pat('stone', 'Stone', 128, 128, (x, y) => { const v = fb(x, y), k = Math.abs(n1(x, y) - n2(x + 9, y + 31)) < 0.02 ? -46 : 0; return [128 + (v - 0.5) * 130 + k, 124 + (v - 0.5) * 126 + k, 118 + (v - 0.5) * 120 + k]; }),
    pat('wood', 'Wood', 128, 128, (x, y) => { const g = Math.sin((x + n4(x, y) * 34) * 0.39 + n1(x, y) * 1.4), v = 0.5 + 0.35 * g + 0.15 * n3(x, y * 0.2); return [150 + 56 * v, 96 + 48 * v, 52 + 36 * v]; }),
    pat('leaves', 'Leaves', 64, 64, (x, y) => { let c = [58, 96, 46]; for (const [a, b, r] of [[16, 16, 0.6], [48, 18, 2.2], [30, 46, 1.3], [62, 52, 0.2], [-2, 52, 0.2]]) { const dx = x - a, dy = y - b, u = dx * Math.cos(r) + dy * Math.sin(r), v = -dx * Math.sin(r) + dy * Math.cos(r), w = 7 * (1 - (u / 15) ** 2); if (Math.abs(u) < 15 && Math.abs(v) < w) c = Math.abs(v) < 0.8 ? [150, 190, 110] : [96 + v * 3, 150 + v * 3, 70]; } return c; }),
    pat('halftone', 'Halftone', 12, 12, (x, y) => { const d = Math.min(Math.hypot(x - 3, y - 3), Math.hypot(x - 9, y - 9)); return d < 2.4 ? [20, 20, 20, 255] : [0, 0, 0, 0]; }),
  ];
}

/* ---- gradients --------------------------------------------------------- */
const S = (...a: [number, number, number, number, number?][]): Stop[] => a.map(([pos, r, g, b, al]) => ({ pos, color: rgb(r, g, b, al ?? 1) }));
/** "fg" and "bg" entries are resolved against the current colours when used. */
export const GRADIENTS: { name: string; stops: Stop[] | 'fgbg' | 'fgclear' }[] = [
  { name: 'Foreground to Background', stops: 'fgbg' }, { name: 'Foreground to Transparent', stops: 'fgclear' },
  { name: 'Black, White', stops: S([0, 0, 0, 0], [1, 255, 255, 255]) }, { name: 'Red, Green', stops: S([0, 230, 0, 0], [1, 0, 146, 69]) },
  { name: 'Violet, Orange', stops: S([0, 41, 10, 89], [1, 255, 124, 0]) }, { name: 'Blue, Red, Yellow', stops: S([0, 10, 0, 178], [0.5, 255, 0, 0], [1, 255, 252, 0]) },
  { name: 'Blue, Yellow, Blue', stops: S([0, 11, 1, 184], [0.5, 253, 250, 3], [1, 11, 2, 170]) }, { name: 'Copper', stops: S([0, 151, 70, 26], [0.3, 251, 216, 197], [0.83, 108, 46, 22], [1, 239, 219, 205]) },
  { name: 'Chrome', stops: S([0, 41, 137, 204], [0.5, 255, 255, 255], [0.52, 144, 106, 0], [0.64, 217, 159, 0], [1, 255, 255, 255]) },
  { name: 'Spectrum', stops: S([0, 255, 0, 0], [0.15, 255, 0, 255], [0.33, 0, 0, 255], [0.49, 0, 255, 255], [0.67, 0, 255, 0], [0.84, 255, 255, 0], [1, 255, 0, 0]) },
  { name: 'Transparent Rainbow', stops: S([0, 255, 0, 0, 0], [0.18, 255, 0, 0], [0.34, 255, 220, 0], [0.5, 0, 200, 60], [0.66, 0, 160, 255], [0.82, 130, 0, 220], [1, 130, 0, 220, 0]) },
  { name: 'Steel', stops: S([0, 90, 96, 102], [0.35, 226, 230, 233], [0.5, 138, 146, 153], [0.7, 240, 242, 244], [1, 100, 106, 112]) },
  { name: 'Dusk', stops: S([0, 22, 24, 62], [0.45, 142, 62, 110], [0.75, 240, 132, 84], [1, 255, 214, 140]) }, { name: 'Ocean', stops: S([0, 2, 30, 54], [0.55, 14, 122, 150], [1, 190, 236, 224]) },
];
export function resolveStops(g: (typeof GRADIENTS)[number]['stops'], fg: { r: number; g: number; b: number; a: number }, bg: typeof fg): Stop[] {
  if (g === 'fgbg') return [{ pos: 0, color: { ...fg, a: 1 } }, { pos: 1, color: { ...bg, a: 1 } }];
  if (g === 'fgclear') return [{ pos: 0, color: { ...fg, a: 1 } }, { pos: 1, color: { ...fg, a: 0 } }];
  return g;
}
export const gradient = (stops: Stop[], kind: Gradient['kind'] = 'linear'): Gradient => ({ kind, stops, from: { x: 0, y: 0 }, to: { x: 1, y: 0 } });

/* ---- width profiles ---------------------------------------------------- */
const wp = (...a: [number, number][]): WidthPoint[] => a.map(([t, v]) => ({ t, l: v / 2, r: v / 2 }));
/** Widths are multiples of the stroke weight. */
export const PROFILES: { id: string; name: string; pts?: WidthPoint[] }[] = [
  { id: 'uniform', name: 'Uniform' }, { id: 'w1', name: 'Width Profile 1', pts: wp([0, 0.02], [0.5, 1], [1, 0.02]) }, { id: 'w2', name: 'Width Profile 2', pts: wp([0, 0.15], [0.25, 0.95], [0.75, 0.95], [1, 0.15]) },
  { id: 'w3', name: 'Width Profile 3', pts: wp([0, 1], [0.5, 0.2], [1, 1]) }, { id: 'w4', name: 'Width Profile 4', pts: wp([0, 1], [1, 0.02]) }, { id: 'w5', name: 'Width Profile 5', pts: wp([0, 0.02], [0.2, 1], [1, 0.02]) },
  { id: 'w6', name: 'Width Profile 6', pts: [{ t: 0, l: 0, r: 0 }, { t: 0.4, l: 0.1, r: 0.9 }, { t: 0.7, l: 0.7, r: 0.2 }, { t: 1, l: 0, r: 0 }] },
];

/* ---- arrowheads -------------------------------------------------------- */
/** Tip at the origin pointing along +x, in units of the stroke weight. */
export const ARROWS: { id: string; name: string; subs: SubPath[]; open?: boolean; inset: number }[] = [
  { id: 'triangle', name: 'Triangle', subs: fromSvg('M0 0L-4 -2.2L-4 2.2Z'), inset: 3.6 }, { id: 'barbed', name: 'Barbed', subs: fromSvg('M0 0L-5 -2.4L-3.6 0L-5 2.4Z'), inset: 3.4 },
  { id: 'narrow', name: 'Narrow', subs: fromSvg('M0 0L-6 -1.6L-6 1.6Z'), inset: 5.6 }, { id: 'open', name: 'Open', subs: fromSvg('M-3.6 -3L0 0L-3.6 3'), open: true, inset: 0.6 },
  { id: 'curved', name: 'Curved', subs: fromSvg('M0 0C-2 -.6 -4 -1.6 -5 -2.8C-4.2 -1 -4.2 1 -5 2.8C-4 1.6 -2 .6 0 0Z'), inset: 4 }, { id: 'half', name: 'Half', subs: fromSvg('M0 .5L-5 -2.2L-5 .5Z'), inset: 4 },
  { id: 'circle', name: 'Circle', subs: [ellipseSub(-2, 0, 2, 2)], inset: 2 }, { id: 'square', name: 'Square', subs: fromSvg('M0 -1.9H-3.8V1.9H0Z'), inset: 2 },
  { id: 'diamond', name: 'Diamond', subs: fromSvg('M0 0L-2.6 -2.2L-5.2 0L-2.6 2.2Z'), inset: 3 }, { id: 'bar', name: 'Bar', subs: fromSvg('M0 -2.6H-1V2.6H0Z'), inset: 0.5 },
  { id: 'feather', name: 'Feather', subs: fromSvg('M0 0L-2 -2.4H-6L-4.2 0L-6 2.4H-2Z'), inset: 3 },
];

/* ---- vector brushes ---------------------------------------------------- */
export type VBrush =
  | { id: string; name: string; k: 'calligraphic'; angle: number; round: number; size: number; vary?: number }
  | { id: string; name: string; k: 'scatter'; art: SubPath[]; size: [number, number]; spacing: number; scatter: number; rot: number }
  | { id: string; name: string; k: 'art'; art: SubPath[]; /** art is drawn along x in 0..1 with y in -0.5..0.5 */ keep?: boolean }
  | { id: string; name: string; k: 'pattern'; tile: SubPath[]; len: number }
  | { id: string; name: string; k: 'bristle'; n: number; spread: number; op: number };
const charcoal = (): SubPath[] => { const r = rng(12), top: { x: number; y: number }[] = [], bot: { x: number; y: number }[] = []; for (let i = 0; i <= 60; i++) { const t = i / 60, e = Math.min(1, t * 7, (1 - t) * 5) ** 0.6; top.push({ x: t, y: -0.5 * e + (r() - 0.5) * 0.24 }); bot.push({ x: t, y: 0.5 * e + (r() - 0.5) * 0.24 }); } const o: SubPath[] = [polySub([...top, ...bot.reverse()], true)]; for (let i = 0; i < 26; i++) { const x = r() * 0.9 + 0.05, y = (r() - 0.5) * 0.7, l = 0.02 + r() * 0.05; o.push(polySub([{ x, y }, { x: x + l * 0.5, y: y + 0.05 + r() * 0.05 }, { x: x + l, y: y + 0.01 }].reverse(), true)); } return o; };
export const VBRUSHES: VBrush[] = [
  { id: 'cal5', name: '5 pt. Oval', k: 'calligraphic', angle: 45, round: 0.35, size: 5 }, { id: 'cal10', name: '10 pt. Flat', k: 'calligraphic', angle: 30, round: 0.12, size: 10 }, { id: 'cal3', name: '3 pt. Round', k: 'calligraphic', angle: 0, round: 1, size: 3, vary: 0.8 },
  { id: 'artTaper', name: 'Tapered Stroke', k: 'art', art: fromSvg('M0 0C.2 -.5 .5 -.5 1 0C.5 .5 .2 .5 0 0Z') }, { id: 'artCharcoal', name: 'Charcoal', k: 'art', art: charcoal() }, { id: 'artArrow', name: 'Arrow', k: 'art', art: fromSvg('M0 -.16L.72 -.2L.7 -.5L1 0L.7 .5L.72 .2L0 .16Z') }, { id: 'artInk', name: 'Ink Swash', k: 'art', art: fromSvg('M0 .05C.1 -.35 .3 -.5 .45 -.28C.62 -.05 .8 -.2 1 -.02C.82 .02 .66 .3 .46 .34C.25 .4 .1 .3 0 .05Z') },
  { id: 'scStar', name: 'Stars', k: 'scatter', art: [polySub(starPts(0, 0, 0.5, 0.22, 5, 0), true)], size: [0.5, 1.4], spacing: 1.6, scatter: 0.8, rot: 180 }, { id: 'scDot', name: 'Spatter', k: 'scatter', art: [ellipseSub(0, 0, 0.5, 0.46)], size: [0.1, 0.9], spacing: 0.5, scatter: 1.2, rot: 180 }, { id: 'scLeaf', name: 'Leaves', k: 'scatter', art: fromSvg('M-.5 0C-.25 -.35 .2 -.35 .5 0C.2 .35 -.25 .35 -.5 0Z'), size: [0.7, 1.2], spacing: 1.1, scatter: 0.6, rot: 70 },
  { id: 'patRope', name: 'Rope', k: 'pattern', len: 1.1, tile: fromSvg('M0 .3C.2 -.3 .5 -.5 .8 -.5C1.15 -.5 1.2 -.3 1.1 .3C.9 .5 .5 .5 .35 .5C.15 .5 .05 .45 0 .3Z') }, { id: 'patChain', name: 'Chain', k: 'pattern', len: 1.5, tile: fromSvg('M0 0C0 -.6 1.4 -.6 1.4 0C1.4 .6 0 .6 0 0ZM.25 0C.25 .35 1.15 .35 1.15 0C1.15 -.35 .25 -.35 .25 0Z') }, { id: 'patDash', name: 'Beads', k: 'pattern', len: 1.25, tile: [ellipseSub(0.5, 0, 0.5, 0.5)] }, { id: 'patWave', name: 'Zigzag', k: 'pattern', len: 1, tile: fromSvg('M0 .3L.5 -.4L1 .3V.5L.5 -.15L0 .5Z') },
  { id: 'bristle', name: 'Bristle', k: 'bristle', n: 22, spread: 1, op: 0.28 },
];
export const vbrush = (id?: string): VBrush | null => (id ? VBRUSHES.find((b) => b.id === id) ?? null : null);

/* ---- custom shapes ----------------------------------------------------- */
/** Drawn in a 100 x 100 box. */
export const SHAPES: { id: string; name: string; subs: SubPath[] }[] = [
  { id: 'heart', name: 'Heart', subs: fromSvg('M50 92C18 66 4 48 4 29C4 15 15 5 28 5C38 5 46 11 50 20C54 11 62 5 72 5C85 5 96 15 96 29C96 48 82 66 50 92Z') },
  { id: 'arrow', name: 'Arrow', subs: fromSvg('M0 34H58V10L100 50L58 90V66H0Z') }, { id: 'check', name: 'Check Mark', subs: fromSvg('M6 54L22 38L40 58L80 8L96 22L42 90Z') }, { id: 'cross', name: 'Plus', subs: fromSvg('M36 4H64V36H96V64H64V96H36V64H4V36H36Z') },
  { id: 'star5', name: 'Star', subs: [polySub(starPts(50, 53, 50, 20, 5, 0), true)] }, { id: 'burst', name: 'Starburst', subs: [polySub(starPts(50, 50, 50, 38, 16, 0), true)] }, { id: 'hex', name: 'Hexagon', subs: [polySub(polygonPts(50, 50, 50, 6, 0), true)] },
  { id: 'speech', name: 'Speech Bubble', subs: fromSvg('M16 8H84C93 8 98 14 98 22V58C98 66 93 72 84 72H48L24 94V72H16C7 72 2 66 2 58V22C2 14 7 8 16 8Z') }, { id: 'drop', name: 'Drop', subs: fromSvg('M50 2C62 26 84 44 84 66C84 85 69 98 50 98C31 98 16 85 16 66C16 44 38 26 50 2Z') },
  { id: 'bolt', name: 'Lightning', subs: fromSvg('M58 2L16 56H44L34 98L84 40H54Z') }, { id: 'moon', name: 'Crescent', subs: fromSvg('M64 4C38 8 18 28 18 52C18 78 40 98 66 98C74 98 80 96 86 93C60 90 44 72 44 50C44 30 52 14 64 4Z') }, { id: 'leaf', name: 'Leaf', subs: fromSvg('M10 90C6 44 34 8 92 8C94 62 62 96 22 84L10 98L4 92Z') },
  { id: 'frame', name: 'Frame', subs: fromSvg('M2 2H98V98H2ZM18 18V82H82V18Z') }, { id: 'ring', name: 'Ring', subs: [ellipseSub(50, 50, 48, 48), ...fromSvg('M50 20A30 30 0 0 0 50 80A30 30 0 0 0 50 20Z')] }, { id: 'house', name: 'House', subs: fromSvg('M50 6L98 48H84V94H60V64H40V94H16V48H2Z') }, { id: 'gear', name: 'Gear', subs: gear() },
];
function gear(): SubPath[] {
  const p: { x: number; y: number }[] = [];
  for (let i = 0; i < 10; i++) for (const [da, r] of [[-0.42, 37], [-0.24, 49], [0.24, 49], [0.42, 37]] as const) { const a = ((i + da * 0.72) / 10) * 2 * Math.PI; p.push({ x: 50 + r * Math.cos(a), y: 50 + r * Math.sin(a) }); }
  return [polySub(p, true), ...fromSvg('M50 34A16 16 0 0 0 50 66A16 16 0 0 0 50 34Z')];
}
