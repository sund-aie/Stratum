/** Per-pixel colour adjustments. Each one compiles to a function over a straight-alpha RGBA buffer. */
import type { Adjustment } from '../model/types';
import { LIN, hslToRgb, lumOf, rgbToHsl, toSrgb } from './color';
import { gradientLut, splineLut } from './curves';
import type { Buf } from './tiles';

export type PixelFn = (d: Buf) => void;
const compiled = new WeakMap<object, PixelFn>();
const c8 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);

/** Adjustments that look at a neighbourhood are handled by the develop engine instead. */
export const isLocal = (a: Adjustment): boolean => a.t === 'clarity' || a.t === 'dehaze' || a.t === 'grain';

export function adjustFn(a: Adjustment): PixelFn {
  let f = compiled.get(a);
  if (!f) compiled.set(a, (f = build(a)));
  return f;
}

/** Same table on every channel, or one per channel. */
function lutFn(r: ArrayLike<number>, g = r, b = r): PixelFn {
  const R = Uint8ClampedArray.from(r as number[]), G = Uint8ClampedArray.from(g as number[]), B = Uint8ClampedArray.from(b as number[]);
  return (d) => { for (let i = 0; i < d.length; i += 4) { d[i] = R[d[i]]; d[i + 1] = G[d[i + 1]]; d[i + 2] = B[d[i + 2]]; } };
}
const table = (f: (v: number) => number) => Float32Array.from({ length: 256 }, (_, i) => c8(f(i)));
/** Restore the original luminosity after a colour shift. */
function relum(d: Buf, i: number, L0: number, r: number, g: number, b: number): void {
  const k = L0 - lumOf(r, g, b);
  r += k; g += k; b += k;
  const L = L0, n = Math.min(r, g, b), x = Math.max(r, g, b);
  if (n < 0 && L > n) { const s = L / (L - n); r = L + (r - L) * s; g = L + (g - L) * s; b = L + (b - L) * s; }
  if (x > 255 && x > L) { const s = (255 - L) / (x - L); r = L + (r - L) * s; g = L + (g - L) * s; b = L + (b - L) * s; }
  d[i] = r; d[i + 1] = g; d[i + 2] = b;
}

/** Hue-band membership. Bands are 60 degrees wide with 30 degree feathering, as in the classic dialog. */
export function bandWeight(h: number, band: number): number {
  const c = band * 60;
  let d = Math.abs(h - c);
  if (d > 180) d = 360 - d;
  return d <= 15 ? 1 : d >= 45 ? 0 : (45 - d) / 30;
}

function build(a: Adjustment): PixelFn {
  switch (a.t) {
    case 'invert': return lutFn(table((v) => 255 - v));
    case 'brightness': {
      if (a.legacy) {
        const k = a.contrast >= 0 ? 1 / Math.max(0.004, 1 - a.contrast / 100) : 1 + a.contrast / 100;
        return lutFn(table((v) => (v + a.brightness - 127.5) * k + 127.5));
      }
      const g = Math.pow(2, -a.brightness / 100), c = a.contrast / 100;
      return lutFn(table((v) => {
        let t = Math.pow(v / 255, g);
        if (c > 0) { const s = t < 0.5 ? 0.5 * Math.pow(2 * t, 1 + 1.6 * c) : 1 - 0.5 * Math.pow(2 * (1 - t), 1 + 1.6 * c); t = s; }
        else if (c < 0) t = 0.5 + (t - 0.5) * (1 + c);
        return t * 255;
      }));
    }
    case 'levels': {
      const one = (c: { ib: number; iw: number; g: number; ob: number; ow: number }) => (v: number) => {
        const t = Math.max(0, Math.min(1, (v - c.ib) / Math.max(1, c.iw - c.ib)));
        return c.ob + Math.pow(t, 1 / Math.max(0.01, c.g)) * (c.ow - c.ob);
      };
      const m = one(a.ch.rgb), r = one(a.ch.r), g = one(a.ch.g), b = one(a.ch.b);
      return lutFn(table((v) => m(r(v))), table((v) => m(g(v))), table((v) => m(b(v))));
    }
    case 'curves': {
      const m = splineLut(a.ch.rgb), at = (v: number) => m[Math.round(c8(v))];
      const [r, g, b] = [splineLut(a.ch.r), splineLut(a.ch.g), splineLut(a.ch.b)];
      return lutFn(table((v) => at(r[v])), table((v) => at(g[v])), table((v) => at(b[v])));
    }
    case 'exposure': {
      const k = Math.pow(2, a.exposure), ig = 1 / Math.max(0.01, a.gamma);
      return lutFn(table((v) => 255 * toSrgb(Math.max(0, Math.min(1, Math.pow(Math.max(0, LIN[v] * k + a.offset), ig))))));
    }
    case 'posterize': {
      const n = Math.max(2, Math.round(a.levels));
      return lutFn(table((v) => (Math.min(n - 1, Math.floor((v * n) / 256)) * 255) / (n - 1)));
    }
    case 'threshold':
      return (d) => { for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = lumOf(d[i], d[i + 1], d[i + 2]) >= a.level ? 255 : 0; };
    case 'gradientMap': {
      const L = gradientLut(a.stops, 256, a.reverse);
      return (d) => { for (let i = 0; i < d.length; i += 4) { const k = Math.round(lumOf(d[i], d[i + 1], d[i + 2])) * 4; d[i] = L[k]; d[i + 1] = L[k + 1]; d[i + 2] = L[k + 2]; } };
    }
    case 'vibrance': {
      const vib = a.vibrance / 100, sat = 1 + a.saturation / 100;
      return (d) => {
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i], g = d[i + 1], b = d[i + 2], x = Math.max(r, g, b), n = Math.min(r, g, b), L = lumOf(r, g, b);
          const s = x ? (x - n) / x : 0;
          // Weakly saturated colours move most; warm skin-like hues are held back.
          const skin = r === x && g >= b ? 0.55 : 0;
          const k = sat * (1 + vib * (vib > 0 ? (1 - s) * (1 - skin) * 1.6 : 1 - 0.4 * s));
          d[i] = L + (r - L) * k; d[i + 1] = L + (g - L) * k; d[i + 2] = L + (b - L) * k;
        }
      };
    }
    case 'hueSat': {
      const [m, ...bands] = a.bands, active = bands.map((b, i) => ({ ...b, i })).filter((b) => b.h || b.s || b.l);
      return (d) => {
        for (let i = 0; i < d.length; i += 4) {
          let [h, s, l] = rgbToHsl(d[i], d[i + 1], d[i + 2]);
          let dh = 0, ds = 0, dl = 0;
          if (a.colorize) { h = (m.h + 360) % 360; s = Math.max(0, m.s) / 100; dl = m.l; }
          else {
            dh = m.h; ds = m.s; dl = m.l;
            if (s > 0) for (const b of active) { const w = bandWeight(h, b.i); if (w) { dh += b.h * w; ds += b.s * w; dl += b.l * w; } }
            h = (h + dh + 720) % 360;
            ds = Math.max(-100, Math.min(100, ds)) / 100;
            s = ds < 0 ? s * (1 + ds) : Math.min(1, s / Math.max(0.004, 1 - ds * 0.995));
            if (s > 1) s = 1;
          }
          dl = Math.max(-100, Math.min(100, dl)) / 100;
          l = dl < 0 ? l * (1 + dl) : l + (1 - l) * dl;
          const c = hslToRgb(h, s, l);
          d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2];
        }
      };
    }
    case 'colorBalance': {
      // Tonal ranges overlap: shadows fade out by mid-grey, highlights fade in from it.
      const w = (v: number) => { const t = v / 255, s = Math.max(0, Math.min(1, (t - 0.333) / -0.25 + 0.5)), h = Math.max(0, Math.min(1, (t - 0.667) / 0.25 + 0.5)); return [s * 0.7, (1 - s) * (1 - h) * 0.7 + 0.15, h * 0.7]; };
      const tab = [0, 1, 2].map((c) => table((v) => { const [s, m, h] = w(v); return v + a.shadows[c] * s + a.mids[c] * m + a.highs[c] * h; }));
      return (d) => {
        for (let i = 0; i < d.length; i += 4) {
          const L = lumOf(d[i], d[i + 1], d[i + 2]), r = tab[0][d[i]], g = tab[1][d[i + 1]], b = tab[2][d[i + 2]];
          if (a.keepLum) relum(d, i, L, r, g, b); else { d[i] = r; d[i + 1] = g; d[i + 2] = b; }
        }
      };
    }
    case 'blackWhite': {
      const tint = a.tint && rgbToHsl(a.tint.r, a.tint.g, a.tint.b);
      return (d) => {
        for (let i = 0; i < d.length; i += 4) {
          const v = bwMix(d[i], d[i + 1], d[i + 2], a);
          if (tint) { const c = hslToRgb(tint[0], tint[1], c8(v) / 255); d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; }
          else d[i] = d[i + 1] = d[i + 2] = v;
        }
      };
    }
    case 'photoFilter': {
      const k = a.density / 100, { r: R, g: G, b: B } = a.color;
      return (d) => {
        for (let i = 0; i < d.length; i += 4) {
          const r0 = d[i], g0 = d[i + 1], b0 = d[i + 2];
          const r = r0 + ((r0 * R) / 255 - r0) * k, g = g0 + ((g0 * G) / 255 - g0) * k, b = b0 + ((b0 * B) / 255 - b0) * k;
          if (a.keepLum) relum(d, i, lumOf(r0, g0, b0), r, g, b); else { d[i] = r; d[i + 1] = g; d[i + 2] = b; }
        }
      };
    }
    case 'channelMixer': {
      const f = (m: number[], r: number, g: number, b: number) => (m[0] * r + m[1] * g + m[2] * b + m[3] * 255) / 100;
      return (d) => {
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i], g = d[i + 1], b = d[i + 2];
          if (a.mono) d[i] = d[i + 1] = d[i + 2] = f(a.r, r, g, b);
          else { d[i] = f(a.r, r, g, b); d[i + 1] = f(a.g, r, g, b); d[i + 2] = f(a.b, r, g, b); }
        }
      };
    }
    case 'colorLookup': {
      if (a.lut && a.size > 1) return cube(a.lut, a.size);
      return () => undefined;
    }
    case 'selectiveColor': return selective(a.bands, a.absolute);
    default: return () => undefined;
  }
}

/** Channel-ordered grey mix: the weight of each primary and secondary scales its share of the colour. */
export function bwMix(r: number, g: number, b: number, a: { r: number; y: number; g: number; c: number; b: number; m: number }): number {
  const x = Math.max(r, g, b), n = Math.min(r, g, b), md = r + g + b - x - n;
  const p = x === r ? a.r : x === g ? a.g : a.b;
  const s = n === b ? a.y : n === r ? a.c : a.m;
  return n + ((md - n) * s) / 100 + ((x - md) * p) / 100;
}

/** Trilinear lookup in an n^3 RGB cube (values 0..1, red fastest). */
export function cube(l: Float32Array, n: number): PixelFn {
  const k = (n - 1) / 255, nn = n * n;
  return (d) => {
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i] * k, g = d[i + 1] * k, b = d[i + 2] * k;
      const r0 = r | 0, g0 = g | 0, b0 = b | 0, fr = r - r0, fg = g - g0, fb = b - b0;
      const r1 = Math.min(n - 1, r0 + 1), g1 = Math.min(n - 1, g0 + 1) * n, b1 = Math.min(n - 1, b0 + 1) * nn, g2 = g0 * n, b2 = b0 * nn;
      for (let c = 0; c < 3; c++) {
        const at = (x: number, y: number, z: number) => l[(x + y + z) * 3 + c];
        const p = at(r0, g2, b2) * (1 - fr) + at(r1, g2, b2) * fr, q = at(r0, g1, b2) * (1 - fr) + at(r1, g1, b2) * fr;
        const s = at(r0, g2, b1) * (1 - fr) + at(r1, g2, b1) * fr, t = at(r0, g1, b1) * (1 - fr) + at(r1, g1, b1) * fr;
        d[i + c] = 255 * ((p * (1 - fg) + q * fg) * (1 - fb) + (s * (1 - fg) + t * fg) * fb);
      }
    }
  };
}
/** Read a .cube 3D LUT. */
export function parseCube(text: string): { size: number; lut: Float32Array } | null {
  let size = 0;
  const v: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t[0] === '#') continue;
    const m = /^LUT_3D_SIZE\s+(\d+)/.exec(t);
    if (m) { size = +m[1]; continue; }
    if (/^[-\d.]/.test(t)) { const p = t.split(/\s+/).map(Number); if (p.length >= 3 && p.every((q) => !Number.isNaN(q))) v.push(p[0], p[1], p[2]); }
  }
  return size > 1 && v.length >= size ** 3 * 3 ? { size, lut: Float32Array.from(v.slice(0, size ** 3 * 3)) } : null;
}
/** Build a cube from a colour function on 0..1 RGB. */
export function makeCube(size: number, f: (r: number, g: number, b: number) => readonly number[]): Float32Array {
  const o = new Float32Array(size ** 3 * 3), k = 1 / (size - 1);
  for (let b = 0, i = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++, i += 3) { const c = f(r * k, g * k, b * k); o[i] = c[0]; o[i + 1] = c[1]; o[i + 2] = c[2]; }
  return o;
}

/** Ink corrections per colour family. Weights follow how far a pixel sits inside each family. */
function selective(bands: Record<string, readonly number[]>, absolute: boolean): PixelFn {
  const B = Object.entries(bands).filter(([, v]) => v.some((x) => x)).map(([k, v]) => ({ k, v: v.map((x) => x / 100) }));
  const fix = (value: number, adj: number, k: number) => {
    let r = (-1 - adj) * k - adj;
    if (!absolute) r *= 1 - value;
    return Math.max(-value, Math.min(1 - value, r));
  };
  return (d) => {
    if (!B.length) return;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255, x = Math.max(r, g, b), n = Math.min(r, g, b), m = r + g + b - x - n;
      let dr = 0, dg = 0, db = 0;
      for (const { k, v } of B) {
        let w = 0;
        switch (k) {
          case 'reds': w = x === r ? x - m : 0; break;
          case 'yellows': w = n === b ? m - n : 0; break;
          case 'greens': w = x === g ? x - m : 0; break;
          case 'cyans': w = n === r ? m - n : 0; break;
          case 'blues': w = x === b ? x - m : 0; break;
          case 'magentas': w = n === g ? m - n : 0; break;
          case 'whites': w = n > 0.5 ? (n - 0.5) * 2 : 0; break;
          case 'neutrals': w = Math.max(0, 1 - (Math.abs(x - 0.5) + Math.abs(n - 0.5))); break;
          case 'blacks': w = x < 0.5 ? (0.5 - x) * 2 : 0; break;
        }
        if (w <= 0) continue;
        dr += fix(r, v[0], v[3]) * w; dg += fix(g, v[1], v[3]) * w; db += fix(b, v[2], v[3]) * w;
      }
      d[i] = (r + dr) * 255; d[i + 1] = (g + dg) * 255; d[i + 2] = (b + db) * 255;
    }
  };
}
