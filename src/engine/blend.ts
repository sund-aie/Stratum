/** Layer blend modes. Separable modes go through a 256x256 table, so every mode costs the same. */
import type { Buf } from './tiles';

export type BlendMode =
  | 'normal' | 'dissolve' | 'darken' | 'multiply' | 'colorBurn' | 'linearBurn' | 'darkerColor'
  | 'lighten' | 'screen' | 'colorDodge' | 'linearDodge' | 'lighterColor'
  | 'overlay' | 'softLight' | 'hardLight' | 'vividLight' | 'linearLight' | 'pinLight' | 'hardMix'
  | 'difference' | 'exclusion' | 'subtract' | 'divide' | 'hue' | 'saturation' | 'color' | 'luminosity';
/** Groups may also pass through; paint tools add Behind and Clear. */
export type GroupBlend = BlendMode | 'passThrough';
export type PaintBlend = BlendMode | 'behind' | 'clear';

/** Menu order, with null as a separator. */
export const BLEND_MENU: readonly ([BlendMode, string] | null)[] = [
  ['normal', 'Normal'], ['dissolve', 'Dissolve'], null,
  ['darken', 'Darken'], ['multiply', 'Multiply'], ['colorBurn', 'Color Burn'], ['linearBurn', 'Linear Burn'], ['darkerColor', 'Darker Color'], null,
  ['lighten', 'Lighten'], ['screen', 'Screen'], ['colorDodge', 'Color Dodge'], ['linearDodge', 'Linear Dodge (Add)'], ['lighterColor', 'Lighter Color'], null,
  ['overlay', 'Overlay'], ['softLight', 'Soft Light'], ['hardLight', 'Hard Light'], ['vividLight', 'Vivid Light'], ['linearLight', 'Linear Light'], ['pinLight', 'Pin Light'], ['hardMix', 'Hard Mix'], null,
  ['difference', 'Difference'], ['exclusion', 'Exclusion'], ['subtract', 'Subtract'], ['divide', 'Divide'], null,
  ['hue', 'Hue'], ['saturation', 'Saturation'], ['color', 'Color'], ['luminosity', 'Luminosity'],
];

const burn = (b: number, s: number) => (b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s));
const dodge = (b: number, s: number) => (b <= 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s)));
const hard = (b: number, s: number) => (s < 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s));
/** b = backdrop, s = source, both 0..1. */
const SEP: Partial<Record<BlendMode, (b: number, s: number) => number>> = {
  darken: Math.min,
  multiply: (b, s) => b * s,
  colorBurn: burn,
  linearBurn: (b, s) => b + s - 1,
  lighten: Math.max,
  screen: (b, s) => b + s - b * s,
  colorDodge: dodge,
  linearDodge: (b, s) => b + s,
  overlay: (b, s) => hard(s, b),
  softLight: (b, s) => (s < 0.5 ? 2 * b * s + b * b * (1 - 2 * s) : 2 * b * (1 - s) + Math.sqrt(b) * (2 * s - 1)),
  hardLight: hard,
  vividLight: (b, s) => (s < 0.5 ? burn(b, 2 * s) : dodge(b, 2 * s - 1)),
  linearLight: (b, s) => b + 2 * s - 1,
  pinLight: (b, s) => (s < 0.5 ? Math.min(b, 2 * s) : Math.max(b, 2 * s - 1)),
  hardMix: (b, s) => (b + s >= 1 ? 1 : 0),
  difference: (b, s) => Math.abs(b - s),
  exclusion: (b, s) => b + s - 2 * b * s,
  subtract: (b, s) => b - s,
  divide: (b, s) => (b <= 0 ? 0 : s <= 0 ? 1 : b / s),
};
const luts = new Map<BlendMode, Uint8ClampedArray>();
/** lut[(backdrop << 8) | source] */
export function blendLut(mode: BlendMode): Uint8ClampedArray | null {
  const f = SEP[mode];
  if (!f) return null;
  let l = luts.get(mode);
  if (!l) {
    l = new Uint8ClampedArray(65536);
    for (let b = 0; b < 256; b++) for (let s = 0; s < 256; s++) l[(b << 8) | s] = f(b / 255, s / 255) * 255 + 1e-6;
    luts.set(mode, l);
  }
  return l;
}

/* ---- non-separable (work on 0..255) ------------------------------------ */
const T = [0, 0, 0];
const lum = (r: number, g: number, b: number) => 0.3 * r + 0.59 * g + 0.11 * b;
function setLum(r: number, g: number, b: number, l: number): void {
  const d = l - lum(r, g, b);
  r += d; g += d; b += d;
  const L = lum(r, g, b), n = Math.min(r, g, b), x = Math.max(r, g, b);
  if (n < 0) { const k = L / (L - n); r = L + (r - L) * k; g = L + (g - L) * k; b = L + (b - L) * k; }
  if (x > 255) { const k = (255 - L) / (x - L); r = L + (r - L) * k; g = L + (g - L) * k; b = L + (b - L) * k; }
  T[0] = r; T[1] = g; T[2] = b;
}
function setSat(r: number, g: number, b: number, s: number): void {
  const n = Math.min(r, g, b), x = Math.max(r, g, b), k = x > n ? s / (x - n) : 0;
  T[0] = (r - n) * k; T[1] = (g - n) * k; T[2] = (b - n) * k;
}
const sat = (r: number, g: number, b: number) => Math.max(r, g, b) - Math.min(r, g, b);
/** Blend one colour of a non-separable mode into T. */
function nonSep(mode: BlendMode, br: number, bg: number, bb: number, sr: number, sg: number, sb: number): void {
  switch (mode) {
    case 'hue': setSat(sr, sg, sb, sat(br, bg, bb)); setLum(T[0], T[1], T[2], lum(br, bg, bb)); return;
    case 'saturation': setSat(br, bg, bb, sat(sr, sg, sb)); setLum(T[0], T[1], T[2], lum(br, bg, bb)); return;
    case 'color': setLum(sr, sg, sb, lum(br, bg, bb)); return;
    case 'luminosity': setLum(br, bg, bb, lum(sr, sg, sb)); return;
    case 'darkerColor': if (lum(sr, sg, sb) < lum(br, bg, bb)) { T[0] = sr; T[1] = sg; T[2] = sb; } else { T[0] = br; T[1] = bg; T[2] = bb; } return;
    case 'lighterColor': if (lum(sr, sg, sb) > lum(br, bg, bb)) { T[0] = sr; T[1] = sg; T[2] = sb; } else { T[0] = br; T[1] = bg; T[2] = bb; } return;
    default: T[0] = sr; T[1] = sg; T[2] = sb;
  }
}
/** Blend a single colour pair. Used by paint tools and swatch previews. */
export function blendColor(mode: BlendMode, br: number, bg: number, bb: number, sr: number, sg: number, sb: number): readonly number[] {
  const l = blendLut(mode);
  if (l) { T[0] = l[(br << 8) | sr]; T[1] = l[(bg << 8) | sg]; T[2] = l[(bb << 8) | sb]; }
  else nonSep(mode, br, bg, bb, sr, sg, sb);
  return T;
}

/** Stable per-pixel noise in 0..1 for Dissolve. */
export function hash2(x: number, y: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export interface BlendOpts {
  mode?: BlendMode;
  opacity?: number;
  /** One byte per pixel. */
  mask?: Buf | null;
  /** Keep the destination's alpha (clipping, locked transparency). */
  atop?: boolean;
  /** Position and width of the buffer, for Dissolve noise. */
  x?: number; y?: number; w?: number;
}
/** Composite src over dst in place. Both are straight-alpha RGBA of the same size. */
export function blendInto(dst: Buf, src: Buf, o: BlendOpts = {}): void {
  const mode = o.mode ?? 'normal', op = o.opacity ?? 1, mask = o.mask ?? null, atop = !!o.atop;
  if (op <= 0) return;
  const n = dst.length, k = op / 255, w = o.w ?? 0, ox = o.x ?? 0, oy = o.y ?? 0;
  const lut = blendLut(mode), plain = mode === 'normal' || mode === 'dissolve', dis = mode === 'dissolve';
  for (let i = 0, p = 0; i < n; i += 4, p++) {
    const sa = src[i + 3];
    if (!sa) continue;
    let as = sa * k;
    if (mask) { const m = mask[p]; if (!m) continue; as *= m / 255; }
    if (dis) { if (hash2(ox + (p % w), oy + ((p / w) | 0)) >= as) continue; as = 1; }
    const ab = dst[i + 3];
    const sr = src[i], sg = src[i + 1], sb = src[i + 2];
    if (!ab) {
      if (atop) continue;
      dst[i] = sr; dst[i + 1] = sg; dst[i + 2] = sb; dst[i + 3] = as * 255 + 0.5;
      continue;
    }
    const br = dst[i], bg = dst[i + 1], bb = dst[i + 2];
    let r: number, g: number, b: number;
    if (plain) { r = sr; g = sg; b = sb; }
    else if (lut) { r = lut[(br << 8) | sr]; g = lut[(bg << 8) | sg]; b = lut[(bb << 8) | sb]; }
    else { nonSep(mode, br, bg, bb, sr, sg, sb); r = T[0]; g = T[1]; b = T[2]; }
    if (ab === 255 || atop) {
      dst[i] = br + (r - br) * as; dst[i + 1] = bg + (g - bg) * as; dst[i + 2] = bb + (b - bb) * as;
      continue;
    }
    const A = ab / 255, ar = as + A * (1 - as);
    // colour = (1-as)*A*Cb + (1-A)*as*Cs + as*A*B(Cb,Cs), un-premultiplied
    const wb = ((1 - as) * A) / ar, ws = ((1 - A) * as) / ar, wm = (as * A) / ar;
    dst[i] = br * wb + sr * ws + r * wm;
    dst[i + 1] = bg * wb + sg * ws + g * wm;
    dst[i + 2] = bb * wb + sb * ws + b * wm;
    dst[i + 3] = ar * 255 + 0.5;
  }
}
/** Multiply a buffer's alpha by a mask (and a constant). */
export function maskAlpha(buf: Buf, mask: Buf | null, k = 1): void {
  if (!mask && k === 1) return;
  for (let i = 3, p = 0; i < buf.length; i += 4, p++) if (buf[i]) buf[i] = buf[i] * k * (mask ? mask[p] / 255 : 1) + 0.49;
}
/** dst = lerp(dst, src, opacity * mask), alpha included. */
export function mixInto(dst: Buf, src: Buf, opacity: number, mask: Buf | null): void {
  for (let i = 0, p = 0; i < dst.length; i += 4, p++) {
    const t = mask ? (opacity * mask[p]) / 255 : opacity;
    if (!t) continue;
    const a0 = dst[i + 3], a1 = src[i + 3], a = a0 + (a1 - a0) * t;
    if (a <= 0) { dst[i + 3] = 0; continue; }
    const w1 = (a1 * t) / a, w0 = 1 - w1;
    dst[i] = dst[i] * w0 + src[i] * w1; dst[i + 1] = dst[i + 1] * w0 + src[i + 1] * w1; dst[i + 2] = dst[i + 2] * w0 + src[i + 2] * w1;
    dst[i + 3] = a;
  }
}
