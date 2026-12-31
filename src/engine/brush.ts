/**
 * Brush engine: tips, stroke dynamics and coverage.
 *
 * A stroke never paints straight onto the layer. Dabs accumulate into a coverage buffer (flow builds up, opacity is a
 * ceiling), and the layer is re-blended from its untouched original, so overlapping dabs of one stroke can not exceed
 * the chosen opacity.
 */
import type { Pattern } from '../model/types';
import { hslToRgb, rgbToHsl, type RGBA } from './color';
import { rng, type Pt, type Rect } from './geom';
import { getPattern } from './lib';
import { TS, tkey, type Buf } from './tiles';

export type Ctl = 'off' | 'pressure' | 'tilt' | 'fade';
export interface Brush {
  /** 'round' or the id of a sampled tip */
  tip: string; size: number; /** 0..100 */ hard: number; /** percent of the diameter; 0 switches spacing to continuous */ spacing: number; angle: number; round: number; flipX: boolean; flipY: boolean;
  shape: { on: boolean; size: Ctl; sizeJit: number; min: number; angle: 'off' | 'direction' | 'initial' | 'pressure' | 'fade'; angleJit: number; roundJit: number; minRound: number; fade: number };
  scatter: { on: boolean; amt: number; both: boolean; count: number; countJit: number };
  texture: { on: boolean; id: string; scale: number; depth: number; mode: 'multiply' | 'subtract' | 'height'; invert: boolean };
  dual: { on: boolean; tip: string; size: number; spacing: number; scatter: number; count: number };
  color: { on: boolean; fgbg: number; hue: number; sat: number; bri: number; purity: number; each: boolean };
  transfer: { on: boolean; op: Ctl; opJit: number; flow: Ctl; flowJit: number; min: number };
  noise: boolean; wet: boolean; build: boolean;
}
export const newBrush = (o: Partial<Brush> = {}): Brush => ({
  tip: 'round', size: 13, hard: 0, spacing: 25, angle: 0, round: 100, flipX: false, flipY: false,
  shape: { on: false, size: 'pressure', sizeJit: 0, min: 0, angle: 'off', angleJit: 0, roundJit: 0, minRound: 25, fade: 25 },
  scatter: { on: false, amt: 100, both: false, count: 1, countJit: 0 }, texture: { on: false, id: 'paper', scale: 100, depth: 60, mode: 'multiply', invert: false },
  dual: { on: false, tip: 'spatter', size: 24, spacing: 40, scatter: 0, count: 1 }, color: { on: false, fgbg: 0, hue: 0, sat: 0, bri: 0, purity: 0, each: true },
  transfer: { on: false, op: 'pressure', opJit: 0, flow: 'off', flowJit: 0, min: 0 }, noise: false, wet: false, build: false, ...o,
});

/* ---- sampled tips ------------------------------------------------------ */
export interface Tip { id: string; name: string; w: number; h: number; a: Uint8ClampedArray }
const tips = new Map<string, Tip>();
export const allTips = (): Tip[] => [...tips.values()];
export const getTip = (id: string): Tip | undefined => tips.get(id);
export function addTip(t: Tip): void { tips.set(t.id, t); }
function makeTip(id: string, name: string, n: number, f: (u: number, v: number, x: number, y: number) => number): void {
  const a = new Uint8ClampedArray(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) a[y * n + x] = 255 * Math.max(0, Math.min(1, f(((x + 0.5) / n) * 2 - 1, ((y + 0.5) / n) * 2 - 1, x, y)));
  tips.set(id, { id, name, w: n, h: n, a });
}
{
  const r = rng(99), N = 128, g = Float32Array.from({ length: 4096 }, () => r()), at = (x: number, y: number, k: number) => { const u = (x / N) * k, v = (y / N) * k, i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, q = (m: number, n: number) => g[(((n & 63) * 64 + (m & 63)) * 7 + k * 13) & 4095]; return (q(i, j) * (1 - a) + q(i + 1, j) * a) * (1 - b) + (q(i, j + 1) * (1 - a) + q(i + 1, j + 1) * a) * b; };
  const blobs = (n: number, lo: number, hi: number, spread: number) => { const l = Array.from({ length: n }, () => { const t = r() * 6.283, d = Math.sqrt(r()) * spread; return [d * Math.cos(t), d * Math.sin(t), lo + r() * r() * (hi - lo)]; }); return (u: number, v: number) => { let m = 0; for (const [a, b, c] of l) m = Math.max(m, (c - Math.hypot(u - a, v - b)) * 40); return m; }; };
  const chalk = (u: number, v: number, x: number, y: number) => { const e = 1 - Math.max(Math.abs(u) / 0.92, Math.abs(v) / 0.7); return e * 6 * (at(x, y, 40) * 0.6 + at(x, y, 17) * 0.6 - 0.22); };
  makeTip('chalk', 'Chalk', N, chalk);
  makeTip('charcoal', 'Charcoal', N, (u, v, x, y) => { const d = Math.hypot(u, v * 1.15); return (1 - d) * 3 * Math.max(0, at(x, y, 52) * 1.1 + at(x, y, 24) * 0.5 - 0.62) * 2.2; });
  makeTip('spatter', 'Spatter', N, blobs(46, 0.02, 0.17, 0.86));
  makeTip('splash', 'Splatter', N, blobs(120, 0.008, 0.1, 0.92));
  makeTip('dry', 'Dry Brush', N, (u, v, x, y) => (Math.abs(v) < 0.94 && Math.abs(u) < 0.5 ? 1 : 0) * Math.max(0, at(3, y, 60) * 1.6 - 0.55 - Math.abs(u) * 0.6 + (at(x, y, 30) - 0.5) * 0.5) * 1.7);
  makeTip('bristles', 'Flat Bristle', N, (u, v, x, y) => (Math.abs(v) < 0.22 && Math.abs(u) < 0.96 ? 1 : 0) * Math.max(0, at(x, 5, 62) * 1.5 - 0.3) * (0.7 + 0.5 * at(x, y, 44)));
  makeTip('sponge', 'Sponge', N, (u, v, x, y) => { const d = Math.hypot(u, v) + (at(x, y, 7) - 0.5) * 0.5; return Math.min(1, (0.9 - d) * 6) * (at(x, y, 19) > 0.42 ? 1 : 0) * (at(x, y, 44) > 0.3 ? 1 : 0.2); });
  makeTip('square', 'Square', 64, (u, v) => (Math.max(Math.abs(u), Math.abs(v)) < 0.99 ? 1 : 0));
  makeTip('star', 'Star', N, (u, v) => { const a = Math.atan2(v, u) + Math.PI / 2, d = Math.hypot(u, v), t = ((a / (2 * Math.PI)) * 5 + 10) % 1, k = Math.abs(t - 0.5) * 2; return (0.36 + (0.96 - 0.36) * k ** 1.6 - d) * 40; });
  makeTip('leaf', 'Scattered Leaf', N, (u, v) => { const w = 0.42 * Math.sin(Math.min(1, Math.max(0, (u + 0.95) / 1.9)) * Math.PI) ** 0.8; return Math.min((w - Math.abs(v)) * 40, Math.abs(v) < 0.022 && u > -0.8 ? 0.25 : 1); });
  makeTip('grass', 'Grass', N, (u, v) => { const t = (1 - v) / 2, c = 0.5 * t * t - 0.15, w = 0.12 * (1 - t) ** 0.8; return v > -0.98 && v < 0.98 ? (w - Math.abs(u - c)) * 50 : 0; });
  makeTip('smoke', 'Cloud', N, (u, v, x, y) => { const d = Math.hypot(u, v); return Math.max(0, 1 - d) ** 1.1 * Math.max(0, at(x, y, 6) * 0.7 + at(x, y, 13) * 0.45 + at(x, y, 29) * 0.22 - 0.42) * 1.5; });
  makeTip('hair', 'Hair', N, blobs(34, 0.012, 0.03, 0.8));
}
export const BRUSHES: { name: string; group: string; b: Partial<Brush> }[] = [
  ...([[1, 'Hard Round 1'], [5, 'Hard Round 5'], [13, 'Hard Round 13'], [30, 'Hard Round 30'], [80, 'Hard Round 80']] as const).map(([size, name]) => ({ name, group: 'General', b: { size, hard: 100 } })),
  ...([[5, 'Soft Round 5'], [17, 'Soft Round 17'], [45, 'Soft Round 45'], [100, 'Soft Round 100'], [300, 'Soft Round 300']] as const).map(([size, name]) => ({ name, group: 'General', b: { size, hard: 0 } })),
  { name: 'Hard Round Pressure Size', group: 'General', b: { size: 19, hard: 100, spacing: 12, shape: { ...newBrush().shape, on: true, size: 'pressure' } } },
  { name: 'Soft Round Pressure Opacity', group: 'General', b: { size: 40, hard: 0, spacing: 10, transfer: { ...newBrush().transfer, on: true, op: 'pressure' } } },
  { name: 'Chalk', group: 'Dry Media', b: { tip: 'chalk', size: 36, spacing: 8, shape: { ...newBrush().shape, on: true, size: 'off', angleJit: 100 } } },
  { name: 'Charcoal', group: 'Dry Media', b: { tip: 'charcoal', size: 40, spacing: 7, shape: { ...newBrush().shape, on: true, size: 'pressure', min: 35, angleJit: 100 }, texture: { ...newBrush().texture, on: true, id: 'paper', depth: 70, mode: 'subtract' } } },
  { name: 'Pencil on Paper', group: 'Dry Media', b: { size: 5, hard: 70, spacing: 14, texture: { ...newBrush().texture, on: true, id: 'paper', depth: 82, mode: 'subtract' }, transfer: { ...newBrush().transfer, on: true, op: 'pressure', min: 30 } } },
  { name: 'Dry Brush', group: 'Wet Media', b: { tip: 'dry', size: 60, spacing: 3, shape: { ...newBrush().shape, on: true, size: 'off', angle: 'direction' } } },
  { name: 'Flat Bristle', group: 'Wet Media', b: { tip: 'bristles', size: 70, spacing: 2 } },
  { name: 'Watercolor Wet Edges', group: 'Wet Media', b: { size: 55, hard: 60, spacing: 12, wet: true, texture: { ...newBrush().texture, on: true, id: 'paper', depth: 40 } } },
  { name: 'Sponge', group: 'Wet Media', b: { tip: 'sponge', size: 90, spacing: 40, shape: { ...newBrush().shape, on: true, size: 'off', angleJit: 100 } } },
  { name: 'Spatter', group: 'Special Effects', b: { tip: 'spatter', size: 46, spacing: 30, shape: { ...newBrush().shape, on: true, size: 'off', sizeJit: 40, angleJit: 100 } } },
  { name: 'Splatter Spray', group: 'Special Effects', b: { tip: 'splash', size: 90, spacing: 45, shape: { ...newBrush().shape, on: true, size: 'off', sizeJit: 60, angleJit: 100 }, scatter: { on: true, amt: 80, both: true, count: 2, countJit: 50 } } },
  { name: 'Scattered Leaves', group: 'Special Effects', b: { tip: 'leaf', size: 48, spacing: 90, shape: { ...newBrush().shape, on: true, size: 'off', sizeJit: 70, angleJit: 100, roundJit: 40 }, scatter: { on: true, amt: 180, both: true, count: 1, countJit: 0 }, color: { ...newBrush().color, on: true, fgbg: 100, hue: 5, bri: 15 } } },
  { name: 'Grass', group: 'Special Effects', b: { tip: 'grass', size: 90, spacing: 18, shape: { ...newBrush().shape, on: true, size: 'off', sizeJit: 60, angleJit: 6 }, color: { ...newBrush().color, on: true, fgbg: 100, hue: 8, bri: 12 } } },
  { name: 'Stars', group: 'Special Effects', b: { tip: 'star', size: 36, spacing: 110, shape: { ...newBrush().shape, on: true, size: 'off', sizeJit: 80, angleJit: 100 }, scatter: { on: true, amt: 220, both: true, count: 2, countJit: 60 } } },
  { name: 'Clouds', group: 'Special Effects', b: { tip: 'smoke', size: 160, spacing: 18, shape: { ...newBrush().shape, on: true, size: 'off', sizeJit: 50, angleJit: 100 }, transfer: { ...newBrush().transfer, on: true, op: 'off', opJit: 0, flow: 'off', flowJit: 60 } } },
];

/* ---- dabs -------------------------------------------------------------- */
export interface Dab { x: number; y: number; /** diameter */ d: number; ang: number; round: number; /** ceiling 0..1 */ op: number; /** build-up 0..1 */ fl: number; col?: readonly [number, number, number]; fx: number; fy: number; n: number }
const luts = new Map<string, Float32Array>(), LN = 4096;
/** Alpha by squared distance (1 = nominal edge, up to the antialias fringe). */
function profile(hard: number, r: number): { l: Float32Array; lim: number } {
  const q = r > 40 ? Math.round(r / 4) * 4 : Math.round(r * 8) / 8, R = Math.max(0.35, q), k = `${hard}|${R}`, lim = (1 + 0.75 / R) ** 2;
  let l = luts.get(k);
  if (!l) {
    const inn = Math.min((hard / 100) * R, R - 0.5), out = hard >= 100 ? R + 0.5 : Math.max(R, inn + 1);
    l = Float32Array.from({ length: LN + 1 }, (_, i) => { const d = Math.sqrt((i / LN) * lim) * R; if (d <= inn) return 1; if (d >= out) return 0; const t = (d - inn) / (out - inn); return hard >= 100 ? 1 - t : 0.5 + 0.5 * Math.cos(Math.PI * t); });
    if (luts.size > 60) luts.clear();
    luts.set(k, l);
  }
  return { l, lim };
}
/** Radius at which the tip is half strength, which is what the cursor outlines. */
export const halfRadius = (b: Brush): number => (b.tip === 'round' ? (b.size / 2) * (1 - (1 - b.hard / 100) * 0.5) : b.size / 2);

export type Sample = (i: number, v: number) => void;
/** Visit every pixel a dab touches with its tip alpha. x and y are plane coordinates; pixels outside clip are skipped. */
export function eachPixel(b: Brush, d: Dab, clip: Rect | null, aliased: boolean, row: (y: number, x0: number, x1: number, a: Float32Array) => void): Rect | null {
  const r = d.d / 2, tip = b.tip === 'round' ? null : getTip(b.tip), ex = tip ? r * 1.4143 + 1 : r + 1;
  let x0 = Math.floor(d.x - ex), y0 = Math.floor(d.y - ex), x1 = Math.ceil(d.x + ex), y1 = Math.ceil(d.y + ex);
  if (clip) { x0 = Math.max(x0, clip.x); y0 = Math.max(y0, clip.y); x1 = Math.min(x1, clip.x + clip.w); y1 = Math.min(y1, clip.y + clip.h); }
  if (x1 <= x0 || y1 <= y0) return null;
  const c = Math.cos(d.ang), s = Math.sin(d.ang), a = new Float32Array(x1 - x0), iv = 1 / Math.max(0.35, r), ir = iv / Math.max(0.01, d.round);
  const { l, lim } = profile(b.hard, r), hard = aliased, w = tip?.w ?? 0, h = tip?.h ?? 0, tm = tip ? Math.max(w, h) / Math.max(1, d.d) : 0, skip = tm > 1.6 ? mipTip(tip!, tm) : null, T = skip ?? tip;
  for (let y = y0; y < y1; y++) {
    const dy = y + 0.5 - d.y;
    let any = false;
    for (let x = x0; x < x1; x++) {
      const dx = x + 0.5 - d.x, u = (dx * c + dy * s) * iv * d.fx, v = (-dx * s + dy * c) * ir * d.fy;
      let q = 0;
      if (T) {
        const m = Math.max(T.w, T.h) / 2, px = u * m + T.w / 2 - 0.5, py = v * m + T.h / 2 - 0.5;
        if (px > -1 && py > -1 && px < T.w && py < T.h) {
          const i = Math.floor(px), j = Math.floor(py), fx = px - i, fy = py - j, g = (m2: number, n: number) => (m2 < 0 || n < 0 || m2 >= T.w || n >= T.h ? 0 : T.a[n * T.w + m2]);
          q = ((g(i, j) * (1 - fx) + g(i + 1, j) * fx) * (1 - fy) + (g(i, j + 1) * (1 - fx) + g(i + 1, j + 1) * fx) * fy) / 255;
          if (hard) q = q >= 0.5 ? 1 : 0;
        }
      } else { const z = u * u + v * v; if (hard) q = z <= 1.0001 ? 1 : 0; else if (z < lim) q = l[((z / lim) * LN) | 0]; }
      a[x - x0] = q;
      if (q) any = true;
    }
    if (any) row(y, x0, x1, a);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
const tipMips = new WeakMap<Tip, Tip[]>();
function mipTip(t: Tip, k: number): Tip {
  let l = tipMips.get(t);
  if (!l) tipMips.set(t, (l = [t]));
  const lv = Math.min(6, Math.floor(Math.log2(k) + 0.4));
  while (l.length <= lv) { const p = l[l.length - 1], w = Math.max(1, p.w >> 1), h = Math.max(1, p.h >> 1), a = new Uint8ClampedArray(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a[y * w + x] = (p.a[2 * y * p.w + 2 * x] + p.a[2 * y * p.w + Math.min(p.w - 1, 2 * x + 1)] + p.a[Math.min(p.h - 1, 2 * y + 1) * p.w + 2 * x] + p.a[Math.min(p.h - 1, 2 * y + 1) * p.w + Math.min(p.w - 1, 2 * x + 1)]) / 4; l.push({ ...t, w, h, a }); }
  return l[lv];
}

/* ---- coverage ---------------------------------------------------------- */
const N2 = TS * TS;
export class Cover {
  readonly t = new Map<number, Float32Array>();
  readonly rgb = new Map<number, Float32Array>();
  /** Touched area per tile since the last flush, tile-relative. */
  readonly touch = new Map<number, Rect>();
  private pat: Pattern | null;
  constructor(readonly b: Brush, readonly clip: Rect | null, readonly o: { aliased?: boolean; colored?: boolean } = {}) { this.pat = b.texture.on ? getPattern(b.texture.id) ?? null : null; }
  private tile(m: Map<number, Float32Array>, k: number, n: number): Float32Array { let t = m.get(k); if (!t) m.set(k, (t = new Float32Array(n))); return t; }
  /** gate limits a dab to some pixels (colour matching, connected areas); it returns 0..1. */
  add(d: Dab, gate?: (x: number, y: number) => number): void {
    const { b, pat } = this, tx = b.texture, dep = tx.depth / 100, ts = 100 / tx.scale;
    const r = eachPixel(b, d, this.clip, !!this.o.aliased, (y, x0, x1, a) => {
      const ty = y >> 8, ry = (y & 255) * TS;
      for (let x = x0; x < x1;) {
        const tx0 = x >> 8, end = Math.min(x1, (tx0 + 1) << 8), key = tkey(tx0, ty), t = this.tile(this.t, key, N2), c = d.col ? this.tile(this.rgb, key, N2 * 3) : null;
        for (; x < end; x++) {
          let v = a[x - x0];
          if (!v) continue;
          if (gate && !(v *= gate(x, y))) continue;
          if (pat) { const u = (((x * ts) | 0) % pat.w + pat.w) % pat.w, w = (((y * ts) | 0) % pat.h + pat.h) % pat.h, q = pat.px[(w * pat.w + u) * 4] / 255, g = tx.invert ? 1 - q : q; v *= tx.mode === 'multiply' ? 1 - dep * (1 - g) : tx.mode === 'subtract' ? Math.max(0, Math.min(1, 1 - dep * 1.6 * (1 - g) * 1.3)) : g * 1.2 > dep ? 1 : 0; }
          const i = ry + (x & 255), p = t[i], f = v * d.fl;
          if (c && d.col) { const k = i * 3; if (!p) { c[k] = d.col[0]; c[k + 1] = d.col[1]; c[k + 2] = d.col[2]; } else { c[k] += (d.col[0] - c[k]) * f; c[k + 1] += (d.col[1] - c[k + 1]) * f; c[k + 2] += (d.col[2] - c[k + 2]) * f; } }
          // move toward this dab's ceiling, never past it
          if (p < d.op) t[i] = p + (d.op - p) * f;
        }
      }
    });
    if (r) this.mark(r);
  }
  mark(r: Rect): void {
    for (let ty = r.y >> 8; ty <= (r.y + r.h - 1) >> 8; ty++) for (let tx = r.x >> 8; tx <= (r.x + r.w - 1) >> 8; tx++) {
      const k = tkey(tx, ty), ox = tx * TS, oy = ty * TS, x0 = Math.max(0, r.x - ox), y0 = Math.max(0, r.y - oy), x1 = Math.min(TS, r.x + r.w - ox), y1 = Math.min(TS, r.y + r.h - oy), p = this.touch.get(k);
      if (p) { const a = Math.min(p.x, x0), b = Math.min(p.y, y0); this.touch.set(k, { x: a, y: b, w: Math.max(p.x + p.w, x1) - a, h: Math.max(p.y + p.h, y1) - b }); } else this.touch.set(k, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
  }
}
/** Final shaping of accumulated coverage. */
export function finishCover(b: Brush, v: number, x: number, y: number): number {
  if (b.noise && v > 0 && v < 1) { const h = Math.imul(x, 374761393) + Math.imul(y, 668265263), n = ((Math.imul(h ^ (h >>> 13), 1274126177) ^ (h >>> 16)) >>> 0) / 4294967296; v = Math.max(0, Math.min(1, v + (n - 0.5) * 1.1 * Math.min(v, 1 - v) * 2)); }
  if (b.wet) v = v * (1.75 - 1.25 * v * v * (3 - 2 * v) * 0.96);
  return v > 1 ? 1 : v;
}

/* ---- strokes ----------------------------------------------------------- */
export interface StrokeOpts { flow?: number; opacity?: number; fg?: RGBA; bg?: RGBA; seed?: number; aliased?: boolean; pressSize?: boolean; pressOp?: boolean }
/** Turns pointer samples into evenly spaced dabs along a smooth curve. */
export class Stroker {
  private r: () => number;
  private last: { x: number; y: number; p: number; tilt: number } | null = null;
  private prev: { x: number; y: number; p: number; tilt: number } | null = null;
  private left = 0;
  private n = 0;
  private dir = 0;
  private dir0: number | null = null;
  private col: readonly [number, number, number] | undefined;
  constructor(readonly b: Brush, readonly o: StrokeOpts, readonly emit: (d: Dab) => void) { this.r = rng(o.seed ?? 7); if (b.color.on && !b.color.each) this.col = this.tint(); }
  /** Whether dabs carry their own colour. */
  static colored(b: Brush): boolean { return b.color.on && !!(b.color.fgbg || b.color.hue || b.color.sat || b.color.bri || b.color.purity); }
  private tint(): readonly [number, number, number] {
    const c = this.b.color, f = this.o.fg ?? { r: 0, g: 0, b: 0, a: 1 }, g = this.o.bg ?? f, t = this.r() * (c.fgbg / 100);
    let [h, s, l] = rgbToHsl(f.r + (g.r - f.r) * t, f.g + (g.g - f.g) * t, f.b + (g.b - f.b) * t);
    const j = (k: number) => (this.r() * 2 - 1) * (k / 100);
    h = (h + j(c.hue) * 180 + 360) % 360; s = Math.max(0, Math.min(1, s + j(c.sat) + c.purity / 100)); l = Math.max(0, Math.min(1, l + j(c.bri) * 0.5));
    return hslToRgb(h, s, l);
  }
  private ctl(k: Ctl, p: number, tilt: number, fade: number): number { return k === 'pressure' ? p : k === 'tilt' ? 1 - Math.min(1, tilt / 60) * 0.7 : k === 'fade' ? Math.max(0, 1 - this.n / Math.max(1, fade)) : 1; }
  private size(p: number, tilt: number): number {
    const { b, o } = this, s = b.shape;
    let k = 1;
    if (o.pressSize && !s.on) k = Math.max(0.02, p);
    if (s.on) { const m = s.min / 100; k = m + (1 - m) * this.ctl(o.pressSize ? 'pressure' : s.size, p, tilt, s.fade); }
    return Math.max(0.5, b.size * k);
  }
  private put(x: number, y: number, p: number, tilt: number): number {
    const { b, o } = this, s = b.shape, sc = b.scatter, t = b.transfer, R = this.r, base = this.size(p, tilt);
    const cnt = sc.on ? Math.max(1, Math.round(sc.count * (1 - R() * (sc.countJit / 100)))) : 1;
    for (let i = 0; i < cnt; i++) {
      let d = base, ang = (-b.angle * Math.PI) / 180, round = b.round / 100, px = x, py = y, op = o.opacity ?? 1, fl = o.flow ?? 1;
      if (s.on) {
        d = Math.max(0.5, base * (1 - R() * (s.sizeJit / 100) * (1 - s.min / 100)));
        if (s.angle === 'direction') ang += this.dir; else if (s.angle === 'initial') ang += this.dir0 ?? 0; else if (s.angle === 'pressure') ang += p * 2 * Math.PI; else if (s.angle === 'fade') ang += (this.n / Math.max(1, s.fade)) * 2 * Math.PI;
        ang += (R() * 2 - 1) * Math.PI * (s.angleJit / 100);
        if (s.roundJit) round = Math.max(s.minRound / 100, round * (1 - R() * (s.roundJit / 100)));
      }
      if (sc.on) { const q = ((R() * 2 - 1) * sc.amt * b.size) / 100, z = sc.both ? ((R() * 2 - 1) * sc.amt * b.size) / 100 : 0; px += -Math.sin(this.dir) * q + Math.cos(this.dir) * z; py += Math.cos(this.dir) * q + Math.sin(this.dir) * z; }
      if (o.pressOp && !t.on) op *= p;
      if (t.on) { const m = t.min / 100; op *= (m + (1 - m) * this.ctl(o.pressOp ? 'pressure' : t.op, p, tilt, s.fade)) * (1 - R() * (t.opJit / 100)); fl *= this.ctl(t.flow, p, tilt, s.fade) * (1 - R() * (t.flowJit / 100)); }
      if (o.aliased) { const q = Math.max(1, Math.round(d)); d = q; px = q & 1 ? Math.floor(px) + 0.5 : Math.round(px); py = q & 1 ? Math.floor(py) + 0.5 : Math.round(py); }
      this.emit({ x: px, y: py, d, ang, round, op, fl, fx: b.flipX ? -1 : 1, fy: b.flipY ? -1 : 1, col: Stroker.colored(b) ? this.col ?? this.tint() : undefined, n: this.n });
    }
    this.n++;
    return base;
  }
  /** Distance between dabs for a tip of the given diameter. */
  private step(d: number): number { const { b, o } = this, e = b.spacing <= 0 ? 0.02 : b.spacing / 100; return Math.max(o.aliased ? 0.5 : d < 6 ? 0.35 : 0.5, d * e * Math.min(1, Math.max(0.2, b.round / 100 + 0.15))); }
  private line(a: { x: number; y: number; p: number; tilt: number }, c: Pt, e: { x: number; y: number; p: number; tilt: number }): void {
    // quadratic segment a -> e with control c, walked in short chords
    const L = Math.hypot(c.x - a.x, c.y - a.y) + Math.hypot(e.x - c.x, e.y - c.y), n = Math.max(1, Math.min(400, Math.ceil(L / 2)));
    let px = a.x, py = a.y;
    for (let i = 1; i <= n; i++) {
      const t = i / n, u = 1 - t, x = u * u * a.x + 2 * u * t * c.x + t * t * e.x, y = u * u * a.y + 2 * u * t * c.y + t * t * e.y, sx = x - px, sy = y - py, sl = Math.hypot(sx, sy);
      if (!sl) continue;
      this.dir = Math.atan2(sy, sx); this.dir0 ??= this.dir;
      let at = this.left;
      while (at <= sl) { const p = a.p + (e.p - a.p) * t, ti = a.tilt + (e.tilt - a.tilt) * t; at += this.step(this.put(px + (sx * at) / sl, py + (sy * at) / sl, p, ti)); }
      this.left = at - sl;
      px = x; py = y;
    }
  }
  move(x: number, y: number, p: number, tilt = 0): void {
    const q = { x, y, p, tilt };
    if (!this.last) { this.last = this.prev = q; if (this.b.shape.on && this.b.shape.angle === 'direction') return; this.left = this.step(this.put(x, y, p, tilt)); return; }
    if (Math.hypot(x - this.last.x, y - this.last.y) < 0.01) return;
    const m = { x: (this.last.x + x) / 2, y: (this.last.y + y) / 2, p: (this.last.p + p) / 2, tilt: (this.last.tilt + tilt) / 2 };
    this.line(this.prev!, this.last, m);
    this.prev = m; this.last = q;
  }
  /** Stationary dab, for airbrush build-up. */
  hold(): void { if (this.last) this.put(this.last.x, this.last.y, this.last.p, this.last.tilt); }
  end(): void { if (this.last && this.prev && this.last !== this.prev) this.line(this.prev, this.last, this.last); if (this.last && !this.n) this.put(this.last.x, this.last.y, this.last.p, this.last.tilt); }
}
/** Eases the pointer toward its target; 0 follows exactly. */
export class Smoother {
  private x = 0; private y = 0; private on = false; private tx = 0; private ty = 0;
  constructor(readonly amt: number) {}
  next(x: number, y: number): Pt { if (!this.on || !this.amt) { this.on = true; this.x = x; this.y = y; } const k = 1 - Math.min(0.96, (this.amt / 100) * 0.9); this.tx = x; this.ty = y; this.x += (x - this.x) * k; this.y += (y - this.y) * k; return { x: this.x, y: this.y }; }
  /** Remaining points up to the real position, used when the stroke ends. */
  tail(): Pt[] { const o: Pt[] = []; if (this.amt) for (let i = 0; i < 40 && Math.hypot(this.tx - this.x, this.ty - this.y) > 0.5; i++) o.push(this.next(this.tx, this.ty)); if (this.amt) o.push({ x: this.tx, y: this.ty }); return o; }
}
/** Preview of a brush stroke for the picker. */
export function strokePreview(b: Brush, w: number, h: number, seed = 5): Buf {
  const k = Math.min(1, (h * 0.55) / b.size), s: Brush = { ...b, size: Math.max(1, b.size * k) }, cv = new Cover(s, { x: 0, y: 0, w, h }), st = new Stroker(s, { flow: 1, opacity: 1, seed, pressSize: false }, (d) => cv.add({ ...d, col: undefined })), o = new Uint8ClampedArray(w * h);
  for (let i = 0; i <= 40; i++) { const t = i / 40; st.move(w * (0.08 + 0.84 * t), h / 2 - Math.sin(t * 2 * Math.PI) * h * 0.18, 0.15 + 0.85 * Math.sin(Math.PI * t)); }
  st.end();
  for (const [key, t] of cv.t) { const tx = (key % 65536) - 32768, ty = Math.floor(key / 65536) - 32768; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x >> 8 === tx && y >> 8 === ty) o[y * w + x] = finishCover(s, t[(y & 255) * TS + (x & 255)], x, y) * 255; }
  return o;
}
