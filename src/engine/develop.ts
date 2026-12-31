/**
 * Photo development. Settings stay on the layer; this turns source pixels into the developed look for any
 * rectangle at any zoom level.
 *
 * Tone work happens in linear light. Highlights, shadows, clarity and dehaze need to know the surroundings of
 * a pixel, so a small set of edge-aware maps is computed once per source image (a fast guided filter) and
 * sampled per pixel, which keeps sliders interactive and avoids halos.
 */
import type { DevMask, Develop, LocalAdj, MaskPart } from '../model/types';
import { bwMix } from './adjust';
import { boxMean, gaussF, guided, guidedMask } from './blur';
import { LIN, hslToRgb, rgbToHsl, toSrgb } from './color';
import { isLinear, splineLut } from './curves';
import { clamp, type Rect } from './geom';
import { Tiled, readLevel, type Buf } from './tiles';

/* ---- lookup tables ----------------------------------------------------- */
const GN = 4096;
/** Linear 0..1 to sRGB 0..1, indexed by sqrt so shadows keep precision. */
const GAM = Float32Array.from({ length: GN + 2 }, (_, i) => toSrgb(Math.min(1, (i / GN) ** 2)));
const enc = (v: number): number => { if (v <= 0) return 0; if (v >= 1) return 1; const s = Math.sqrt(v) * GN, i = s | 0; return GAM[i] + (GAM[i + 1] - GAM[i]) * (s - i); };
const smooth = (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/* ---- maps -------------------------------------------------------------- */
export interface Maps { level: number; x: number; y: number; w: number; h: number; ba: Float32Array; bb: Float32Array; ca: Float32Array; cb: Float32Array; ta: Float32Array; tb: Float32Array; air: [number, number, number]; /** luminance percentiles for Auto */ hist: Float32Array }
const mapCache = new WeakMap<Tiled, Maps>();
export function mapsFor(src: Tiled): Maps | null {
  let m = mapCache.get(src);
  if (m) return m;
  const b = src.bounds();
  if (!b) return null;
  let level = 0;
  while (Math.max(b.w, b.h) >> level > 640) level++;
  const k = 1 << level, x = Math.floor(b.x / k), y = Math.floor(b.y / k), w = Math.max(1, Math.ceil((b.x + b.w) / k) - x), h = Math.max(1, Math.ceil((b.y + b.h) / k) - y);
  m = buildMaps(readLevel(src, level, x, y, w, h), level, x, y, w, h);
  mapCache.set(src, m);
  return m;
}
/** Maps for any flattened picture, used by the Clarity and Dehaze adjustment layers. */
export function buildMaps(d: Buf, level: number, x: number, y: number, w: number, h: number): Maps {
  const n = w * h, Y = new Float32Array(n), dark = new Float32Array(n), hist = new Float32Array(256), S = Math.max(w, h);
  for (let i = 0; i < n; i++) { const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2]; Y[i] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; dark[i] = Math.min(r, g, b) / 255; hist[Math.round(Y[i] * 255)] += d[i * 4 + 3] > 127 ? 1 : 0; }
  const base = guided(Y, w, h, Math.max(2, Math.round(S * 0.035)), 0.012), cl = guided(Y, w, h, Math.max(2, Math.round(S * 0.018)), 0.045);
  // haze: windowed minimum of the darkest channel, turned into transmission and refined against luminance
  const r = Math.max(1, Math.round(S * 0.012)), mn = minFilter(dark, w, h, r), order = Array.from({ length: Math.min(n, 4000) }, (_, i) => Math.floor((i * n) / Math.min(n, 4000))).sort((a, b) => mn[b] - mn[a]).slice(0, 12);
  const air: [number, number, number] = [0, 0, 0];
  for (const i of order) for (let c = 0; c < 3; c++) air[c] += LIN[d[i * 4 + c]] / order.length;
  for (let c = 0; c < 3; c++) air[c] = clamp(air[c], 0.35, 1);
  const lvl = Math.max(0.5, enc((air[0] + air[1] + air[2]) / 3)), T = new Float32Array(n);
  for (let i = 0; i < n; i++) T[i] = clamp(1 - (0.92 * mn[i]) / lvl, 0.12, 1);
  const g = guidedPair(Y, T, w, h, Math.max(2, Math.round(S * 0.03)), 0.002);
  return { level, x, y, w, h, ba: base.a, bb: base.b, ca: cl.a, cb: cl.b, ta: g.a, tb: g.b, air, hist };
}
function minFilter(p: Float32Array, w: number, h: number, r: number): Float32Array {
  const t = new Float32Array(p.length), o = new Float32Array(p.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let m = 1; for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) if (p[y * w + i] < m) m = p[y * w + i]; t[y * w + x] = m; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let m = 1; for (let i = Math.max(0, y - r); i <= Math.min(h - 1, y + r); i++) if (t[i * w + x] < m) m = t[i * w + x]; o[y * w + x] = m; }
  return o;
}
function guidedPair(I: Float32Array, p: Float32Array, w: number, h: number, r: number, eps: number): { a: Float32Array; b: Float32Array } {
  const n = I.length, Ip = new Float32Array(n), II = new Float32Array(n);
  for (let i = 0; i < n; i++) { Ip[i] = I[i] * p[i]; II[i] = I[i] * I[i]; }
  const mI = boxMean(I, w, h, r), mp = boxMean(p, w, h, r), mIp = boxMean(Ip, w, h, r), mII = boxMean(II, w, h, r), a = new Float32Array(n), b = new Float32Array(n);
  for (let i = 0; i < n; i++) { a[i] = (mIp[i] - mI[i] * mp[i]) / (mII[i] - mI[i] * mI[i] + eps); b[i] = mp[i] - a[i] * mI[i]; }
  return { a: boxMean(a, w, h, r), b: boxMean(b, w, h, r) };
}
/** Bilinear upsampling of a map over a rectangle given in level pixels. */
function sampleMap(m: Maps, f: Float32Array, L: number, x: number, y: number, w: number, h: number): Float32Array {
  const o = new Float32Array(w * h), s = Math.pow(2, L - m.level), xi = new Int32Array(w), xf = new Float32Array(w);
  for (let i = 0; i < w; i++) { const u = clamp((x + i + 0.5) * s - 0.5 - m.x, 0, m.w - 1), j = Math.min(m.w - 2, Math.floor(u)); xi[i] = Math.max(0, j); xf[i] = m.w > 1 ? u - xi[i] : 0; }
  for (let j = 0; j < h; j++) {
    const v = clamp((y + j + 0.5) * s - 0.5 - m.y, 0, m.h - 1), r = Math.max(0, Math.min(m.h - 2, Math.floor(v))), fv = m.h > 1 ? v - r : 0, a = r * m.w, b = Math.min(m.h - 1, r + 1) * m.w, q = j * w, nx = m.w > 1 ? 1 : 0;
    for (let i = 0; i < w; i++) { const k = xi[i], t = xf[i], p0 = f[a + k] + (f[a + k + nx] - f[a + k]) * t, p1 = f[b + k] + (f[b + k + nx] - f[b + k]) * t; o[q + i] = p0 + (p1 - p0) * fv; }
  }
  return o;
}

/* ---- tone model -------------------------------------------------------- */
/** Gain from Highlights and Shadows as a function of the surrounding brightness. */
function toneGain(hi: number, sh: number): Float32Array | null {
  if (!hi && !sh) return null;
  return Float32Array.from({ length: 1025 }, (_, i) => { const y = i / 1024, s = (1 - smooth(0.05, 0.62, y)) * (sh / 100) * 1.9, h = smooth(0.38, 0.95, y) * (hi / 100) * 1.5; return Math.pow(2, s + h); });
}
/** White balance multipliers, normalised to keep luminance. */
export function wbGains(temp: number, tint: number): [number, number, number] {
  const r = Math.pow(2, (temp / 100) * 0.62 + (tint / 100) * 0.12), g = Math.pow(2, -(tint / 100) * 0.34), b = Math.pow(2, -(temp / 100) * 0.78 + (tint / 100) * 0.12), k = 1 / (0.2126 * r + 0.7152 * g + 0.0722 * b);
  return [r * k, g * k, b * k];
}
/** Slider values that make a colour neutral. */
export function wbFrom(r: number, g: number, b: number): { temp: number; tint: number } {
  const R = Math.log2(Math.max(1e-4, LIN[Math.round(r)])), G = Math.log2(Math.max(1e-4, LIN[Math.round(g)])), B = Math.log2(Math.max(1e-4, LIN[Math.round(b)]));
  // solve R + 0.62t + 0.12u = G - 0.34u = B - 0.78t + 0.12u
  const t = (B - R) / 1.4, u = (G - R - 0.62 * t) / 0.46;
  return { temp: clamp(t * 100, -100, 100), tint: clamp(u * 100, -100, 100) };
}
const contrastCurve = (t: number, c: number): number => { if (!c) return t; const k = c / 100; if (k < 0) return 0.5 + (t - 0.5) * (1 + k * 0.6); const p = 1 + k * 0.95, m = 0.46; return t < m ? m * Math.pow(t / m, p) : 1 - (1 - m) * Math.pow((1 - t) / (1 - m), p); };
/** Parametric curve: four regions with movable splits. */
export function paraLut(p: Develop['para']): Float32Array {
  const [a, b, c] = p.s.map((v) => v / 100);
  return Float32Array.from({ length: 256 }, (_, i) => {
    const t = i / 255, bump = (l: number, m: number, r: number) => (t <= l || t >= r ? 0 : t < m ? smooth(l, m, t) : 1 - smooth(m, r, t));
    return clamp(t + (p.sh / 100) * 0.13 * bump(0, a / 2 + 0.02, b) + (p.da / 100) * 0.16 * bump(0, (a + b) / 2, c) + (p.li / 100) * 0.16 * bump(a, (b + c) / 2, 1) + (p.hi / 100) * 0.13 * bump(b, (c + 1) / 2 - 0.02, 1), 0, 1) * 255;
  });
}
/** Everything that depends only on a channel's own value: whites, blacks, contrast, curves. Input 0..1 gamma, 1024 steps. */
function toneLuts(d: Develop): [Float32Array, Float32Array, Float32Array] | null {
  const pc = d.para, para = pc.hi || pc.li || pc.da || pc.sh, cv = d.curve;
  if (!d.whites && !d.blacks && !d.contrast && !para && [cv.rgb, cv.r, cv.g, cv.b].every(isLinear)) return null;
  const wp = 1 - (d.whites / 100) * (d.whites > 0 ? 0.16 : 0.2), bp = -(d.blacks / 100) * (d.blacks > 0 ? 0.09 : 0.11), pl = para ? paraLut(pc) : null, m = splineLut(cv.rgb, 1024), ch = [cv.r, cv.g, cv.b].map((c) => splineLut(c, 1024));
  const at = (l: Float32Array, v: number) => l[Math.round(clamp(v, 0, 1) * (l.length - 1))] / 255;
  return ch.map((c) => Float32Array.from({ length: 1025 }, (_, i) => {
    let t = clamp((i / 1024 - bp) / (wp - bp), 0, 1);
    if (d.blacks > 0 || d.whites < 0) { const x = i / 1024; t = clamp(d.blacks > 0 ? Math.max(t, x) : t, 0, 1); if (d.whites < 0) t = Math.min(t, x + (t - x) * smooth(0.3, 1, x)); }
    t = contrastCurve(t, d.contrast);
    if (pl) t = at(pl, t);
    return at(c, at(m, t)) * 255;
  })) as [Float32Array, Float32Array, Float32Array];
}
export const HUES = [0, 30, 60, 120, 180, 240, 270, 300];
export const HUE_NAMES = ['Red', 'Orange', 'Yellow', 'Green', 'Aqua', 'Blue', 'Purple', 'Magenta'];
/** Smooth interpolation of eight band values around the hue circle. */
export function bandLut(v: readonly number[]): Float32Array {
  return Float32Array.from({ length: 361 }, (_, h) => { let i = 7; while (i > 0 && h < HUES[i]) i--; const a = HUES[i], b = i === 7 ? 360 : HUES[i + 1], t = (h - a) / (b - a), s = t * t * (3 - 2 * t); return v[i] * (1 - s) + v[(i + 1) % 8] * s; });
}
const wheelRgb = (h: number, s: number): [number, number, number] => { const c = hslToRgb(h, 1, 0.5), l = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]; return [(c[0] - l) * (s / 100), (c[1] - l) * (s / 100), (c[2] - l) * (s / 100)]; };

const any = (a: readonly number[]) => a.some((v) => v !== 0);
export const isNeutral = (d: Develop): boolean => !d.on || (!d.temp && !d.tint && !d.exposure && !d.contrast && !d.highlights && !d.shadows && !d.whites && !d.blacks && !d.texture && !d.clarity && !d.dehaze && !d.vibrance && !d.saturation && !d.bw && d.profile === 'Color'
  && [d.curve.rgb, d.curve.r, d.curve.g, d.curve.b].every(isLinear) && !d.para.hi && !d.para.li && !d.para.da && !d.para.sh && !any(d.mixH) && !any(d.mixS) && !any(d.mixL) && !d.points.length && ![d.grade.sh, d.grade.mid, d.grade.hi, d.grade.all].some((w) => w.s || w.l)
  && !d.sharp.amount && !d.nr.lum && !d.nr.color && !d.optics.distort && !d.optics.vignette && !d.optics.defringe && !d.vig.amount && !d.grain.amount && !any(Object.values(d.calib)) && !d.masks.length && !d.spots.length);

/** Pixels of context the detail stages need, in document pixels. */
export const devMargin = (d: Develop, L: number): number => { const k = Math.pow(2, -Math.max(0, L)); return Math.ceil(Math.max(d.texture || d.masks.some((m) => m.adj.texture) ? 9 : 0, d.sharp.amount || d.masks.some((m) => m.adj.sharpness) ? d.sharp.radius * 3 + 2 : 0, d.nr.lum || d.nr.color || d.optics.defringe || d.masks.some((m) => m.adj.noise) ? 8 : 0) * k) + (d.texture || d.sharp.amount || d.nr.lum || d.nr.color ? 1 : 0); };

/* ---- the pipeline ------------------------------------------------------ */
/**
 * Develop a rectangle of the source. Coordinates are level pixels in the source plane; frame is the visible
 * picture area in the same space at level 0, which the vignette is centred on.
 */
export function developRegion(src: Tiled, d: Develop, L: number, x: number, y: number, w: number, h: number, frame: Rect): Buf {
  const m = devMargin(d, L), X = x - m, Y = y - m, W = w + 2 * m, H = h + 2 * m;
  const px = readSource(src, d, L, X, Y, W, H, frame);
  if (!isNeutral(d)) {
    const maps = needsMaps(d) ? mapsFor(src) : null;
    globalStage(px, d, maps, L, X, Y, W, H, frame);
    for (const k of d.masks) if (k.on) localStage(px, k, src, maps ?? mapsFor(src), L, X, Y, W, H);
    finish(px, d, L, X, Y, W, H, frame);
  }
  if (!m) return px;
  const o = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) o.set(px.subarray(((j + m) * W + m) * 4, ((j + m) * W + m + w) * 4), j * w * 4);
  return o;
}
const needsMaps = (d: Develop) => !!(d.highlights || d.shadows || d.clarity || d.dehaze);
/** Source pixels with healed patches laid over and lens distortion undone. */
function readSource(src: Tiled, d: Develop, L: number, x: number, y: number, w: number, h: number, f: Rect): Buf {
  const read = (X: number, Y: number, W: number, H: number): Buf => {
    const o = readLevel(src, L, X, Y, W, H);
    for (const s of d.spots) { if (!s.patch) continue; const p = readLevel(s.patch, L, X, Y, W, H), k = s.opacity; for (let i = 0; i < o.length; i += 4) { const a = (p[i + 3] / 255) * k; if (a) { o[i] += (p[i] - o[i]) * a; o[i + 1] += (p[i + 1] - o[i + 1]) * a; o[i + 2] += (p[i + 2] - o[i + 2]) * a; } } }
    return o;
  };
  const k = d.optics.distort / 100;
  if (!k) return read(x, y, w, h);
  const s = Math.pow(2, -L), cx = (f.x + f.w / 2) * s, cy = (f.y + f.h / 2) * s, R2 = ((f.w * f.w + f.h * f.h) / 4) * s * s, map = (u: number, v: number): [number, number] => { const dx = u - cx, dy = v - cy, q = 1 + k * 0.28 * ((dx * dx + dy * dy) / R2 - (k > 0 ? 1 : 0)); return [cx + dx * q, cy + dy * q]; };
  let a = Infinity, b = Infinity, c = -Infinity, e = -Infinity;
  for (let i = 0; i <= 16; i++) for (const [u, v] of [map(x + (w * i) / 16, y), map(x + (w * i) / 16, y + h), map(x, y + (h * i) / 16), map(x + w, y + (h * i) / 16)]) { a = Math.min(a, u); b = Math.min(b, v); c = Math.max(c, u); e = Math.max(e, v); }
  const sx = Math.floor(a) - 2, sy = Math.floor(b) - 2, sw = Math.ceil(c) + 3 - sx, sh = Math.ceil(e) + 3 - sy, q = read(sx, sy, sw, sh), o = new Uint8ClampedArray(w * h * 4);
  for (let j = 0, i = 0; j < h; j++) for (let t = 0; t < w; t++, i += 4) {
    const [u, v] = map(x + t + 0.5, y + j + 0.5), fx = u - 0.5 - sx, fy = v - 0.5 - sy, ix = clamp(Math.floor(fx), 0, sw - 2), iy = clamp(Math.floor(fy), 0, sh - 2), p = (iy * sw + ix) * 4, g = fx - ix, r = fy - iy;
    for (let n = 0; n < 4; n++) o[i + n] = (q[p + n] * (1 - g) + q[p + 4 + n] * g) * (1 - r) + (q[p + sw * 4 + n] * (1 - g) + q[p + sw * 4 + 4 + n] * g) * r;
  }
  return o;
}

function globalStage(px: Buf, d: Develop, maps: Maps | null, L: number, X: number, Y: number, W: number, H: number, f: Rect): void {
  const n = W * H, k = Math.pow(2, -Math.max(0, L));
  denoise(px, d.nr.lum, d.nr.color, d.nr.lumDetail, W, H, k);
  if (d.optics.defringe) defringe(px, d.optics.defringe / 100, W, H);
  if (d.texture) texture(px, d.texture / 100, W, H, k);
  const g = Math.pow(2, d.exposure), wb = wbGains(d.temp, d.tint), mr = wb[0] * g, mg = wb[1] * g, mb = wb[2] * g, M = Math.max(1, mr, mg, mb), knee = 0.58, ks = (M - knee) / (1 - knee);
  const roll = (v: number) => { if (M <= 1.0001 || v <= knee) return v > 1 ? 1 : v; const t = (v - knee) / (M - knee); return t >= 1 ? 1 : knee + ((1 - knee) * ks * t) / (1 + (ks - 1) * t); };
  const tone = toneLuts(d), gain = toneGain(d.highlights, d.shadows), cl = d.clarity / 100, dh = d.dehaze / 100;
  const S = (a: Float32Array) => sampleMap(maps!, a, L, X, Y, W, H);
  const ba = maps && gain ? S(maps.ba) : null, bb = maps && gain ? S(maps.bb) : null, ca = maps && cl ? S(maps.ca) : null, cb = maps && cl ? S(maps.cb) : null, ta = maps && dh ? S(maps.ta) : null, tb = maps && dh ? S(maps.tb) : null;
  const plain = mr === 1 && mg === 1 && mb === 1 && !gain && !cl && !dh, vg = d.optics.vignette / 100, s = Math.pow(2, L), cx = f.x + f.w / 2, cy = f.y + f.h / 2, R2 = (f.w * f.w + f.h * f.h) / 4;
  const cal = d.calib, calib = any(Object.values(cal)), CM = calib ? calMatrix(cal) : null;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    if (!px[j + 3]) continue;
    let r: number, gg: number, b: number;
    if (plain && !vg && !CM) { r = px[j] * 4.0157; gg = px[j + 1] * 4.0157; b = px[j + 2] * 4.0157; }
    else {
      const y0 = (0.2126 * px[j] + 0.7152 * px[j + 1] + 0.0722 * px[j + 2]) / 255;
      r = LIN[px[j]]; gg = LIN[px[j + 1]]; b = LIN[px[j + 2]];
      if (CM) { const a = r, c = gg, e = b; r = Math.max(0, CM[0] * a + CM[1] * c + CM[2] * e); gg = Math.max(0, CM[3] * a + CM[4] * c + CM[5] * e); b = Math.max(0, CM[6] * a + CM[7] * c + CM[8] * e); }
      if (ta && tb) {
        const t0 = clamp(ta[i] * y0 + tb[i], 0.1, 1), A = maps!.air;
        if (dh > 0) { const t = Math.max(0.12, 1 - dh * 0.95 * (1 - t0)), q = 1 / t; r = Math.max(0, (r - A[0]) * q + A[0]); gg = Math.max(0, (gg - A[1]) * q + A[1]); b = Math.max(0, (b - A[2]) * q + A[2]); }
        else { const t = 1 + dh * 0.55 * (1.15 - t0 * 0.6); r = r * t + A[0] * (1 - t); gg = gg * t + A[1] * (1 - t); b = b * t + A[2] * (1 - t); }
      }
      if (vg) { const dx = (X + (i % W) + 0.5) * s - cx, dy = (Y + ((i / W) | 0) + 0.5) * s - cy, q = 1 + vg * 0.9 * ((dx * dx + dy * dy) / R2); r *= q; gg *= q; b *= q; }
      r *= mr; gg *= mg; b *= mb;
      let q = 1;
      if (gain && ba && bb) { const bl = clamp(ba[i] * y0 + bb[i], 0, 1), e = g === 1 ? bl : enc(LIN[Math.round(bl * 255)] * g); q = gain[Math.round(clamp(e, 0, 1) * 1024)]; }
      if (ca && cb) { const det = y0 - (ca[i] * y0 + cb[i]), mid = 1 - Math.pow(Math.abs(2 * y0 - 1), 3); q *= Math.max(0.2, 1 + (det * cl * (cl > 0 ? 2.6 : 1.7) * mid) / Math.max(0.08, y0)); }
      if (q !== 1) { r *= q; gg *= q; b *= q; }
      r = enc(roll(r)) * 1024; gg = enc(roll(gg)) * 1024; b = enc(roll(b)) * 1024;
    }
    if (tone) { r = tone[0][Math.round(r > 1024 ? 1024 : r)]; gg = tone[1][Math.round(gg > 1024 ? 1024 : gg)]; b = tone[2][Math.round(b > 1024 ? 1024 : b)]; } else { r *= 0.24902; gg *= 0.24902; b *= 0.24902; }
    px[j] = r; px[j + 1] = gg; px[j + 2] = b;
  }
  colorStage(px, d);
}
/** Camera calibration: rotate and scale the primaries, keeping white fixed. */
function calMatrix(c: Develop['calib']): number[] {
  const col = (base: [number, number, number], h: number, s: number, a: number, b: number): number[] => { const o = base.slice(); const t = (h / 100) * 0.22; o[a] += Math.max(0, t); o[b] += Math.max(0, -t); const k = 1 + (s / 100) * 0.45, l = 0.2126 * o[0] + 0.7152 * o[1] + 0.0722 * o[2]; return o.map((v) => l + (v - l) * k); };
  const R = col([1, 0, 0], c.rH, c.rS, 1, 2), G = col([0, 1, 0], c.gH, c.gS, 2, 0), B = col([0, 0, 1], c.bH, c.bS, 0, 1), w = [0, 1, 2].map((i) => R[i] + G[i] + B[i]);
  return [R[0] / w[0], G[0] / w[0], B[0] / w[0], R[1] / w[1], G[1] / w[1], B[1] / w[1], R[2] / w[2], G[2] / w[2], B[2] / w[2]];
}
export const PROFILE_NAMES = ['Color', 'Neutral', 'Vivid', 'Landscape', 'Portrait', 'Monochrome'];
function colorStage(px: Buf, d: Develop): void {
  const mix = any(d.mixH) || any(d.mixS) || any(d.mixL), H = mix ? bandLut(d.mixH) : null, S = mix ? bandLut(d.mixS) : null, Lm = mix ? bandLut(d.mixL) : null;
  const prof = d.profile === 'Vivid' ? [28, 6] : d.profile === 'Landscape' ? [34, 2] : d.profile === 'Neutral' ? [-12, -4] : d.profile === 'Portrait' ? [6, -2] : [0, 0], vib = (d.vibrance + prof[0]) / 100, sat = 1 + (d.saturation + prof[1]) / 100, mono = d.bw || d.profile === 'Monochrome';
  const g = d.grade, on = [g.sh, g.mid, g.hi, g.all].some((w) => w.s || w.l), cs = wheelRgb(g.sh.h, g.sh.s), cm = wheelRgb(g.mid.h, g.mid.s), ch = wheelRgb(g.hi.h, g.hi.s), ca = wheelRgb(g.all.h, g.all.s), bw = d.bwMix;
  const wt = on ? Float32Array.from({ length: 256 * 3 }, (_, q) => { const i = Math.floor(q / 3), t = i / 255, p = 0.5 - (g.balance / 100) * 0.3, ov = 0.12 + (g.blend / 100) * 0.4, s = 1 - smooth(p - ov, p + ov * 0.4, t), h = smooth(p - ov * 0.4, p + ov, t); return [s, Math.max(0, 1 - s - h) + 0.25 * (1 - Math.abs(2 * t - 1)), h][q % 3]; }) : null;
  const st = d.calib.shTint / 100;
  if (!mix && !vib && sat === 1 && !mono && !on && !d.points.length && !st) return;
  for (let j = 0; j < px.length; j += 4) {
    if (!px[j + 3]) continue;
    let r = px[j], gg = px[j + 1], b = px[j + 2];
    if (mono) {
      const k = [40 + bw[0] * 0.8, 60 + (bw[1] + bw[2]) * 0.45, 45 + bw[3] * 0.8, 60 + bw[4] * 0.8, 20 + (bw[5] + bw[6] * 0.4) * 0.7, 75 + (bw[7] + bw[6] * 0.4) * 0.7];
      r = gg = b = clamp(bwMix(r, gg, b, { r: k[0], y: k[1], g: k[2], c: k[3], b: k[4], m: k[5] }), 0, 255);
    } else {
      if (mix || d.points.length) {
        let [h, s, l] = rgbToHsl(r, gg, b);
        const q = Math.round(h), c0 = s * (1 - Math.abs(2 * l - 1)), cw = Math.min(1, c0 * 4);
        if (mix) { h += H![q] * 0.32; s *= S![q] < 0 ? 1 + S![q] / 100 : 1 + (S![q] / 100) * 0.9; const dl = (Lm![q] / 100) * cw * 0.42; l = dl < 0 ? l * (1 + dl) : l + (1 - l) * dl * (l > 0.02 ? 1 : 0); }
        for (const p of d.points) { const dd = Math.hypot(p.r - r, p.g - gg, p.b - b) / (12 + p.range * 1.6), w = dd >= 1 ? 0 : 1 - dd * dd * (3 - 2 * dd); if (!w) continue; h += p.h * 0.5 * w; s *= 1 + (p.s / 100) * w; l += (p.l / 100) * 0.35 * w; }
        const c = hslToRgb(((h % 360) + 360) % 360, clamp(s, 0, 1), clamp(l, 0, 1)); r = c[0]; gg = c[1]; b = c[2];
      }
      if (vib || sat !== 1) {
        const x = Math.max(r, gg, b), n = Math.min(r, gg, b), l = 0.299 * r + 0.587 * gg + 0.114 * b, s = x > 0 ? (x - n) / x : 0, skin = r === x && gg >= b ? 0.5 : 0, k = sat * (1 + (vib > 0 ? vib * (1 - s) * (1 - skin) * 1.5 : vib * (1 - 0.35 * s)));
        r = l + (r - l) * k; gg = l + (gg - l) * k; b = l + (b - l) * k;
      }
    }
    if (st) { const l = (0.299 * r + 0.587 * gg + 0.114 * b) / 255, k = st * 16 * Math.max(0, 1 - l * 2.4); r += k * 0.5; gg -= k; b += k * 0.5; }
    if (wt) {
      const q = clamp(Math.round(0.299 * r + 0.587 * gg + 0.114 * b), 0, 255) * 3, a = wt[q], m = wt[q + 1], e = wt[q + 2], K = 0.42, l = (g.sh.l * a + g.mid.l * m + g.hi.l * e + g.all.l) * 0.5;
      r += (cs[0] * a + cm[0] * m + ch[0] * e + ca[0]) * K + l; gg += (cs[1] * a + cm[1] * m + ch[1] * e + ca[1]) * K + l; b += (cs[2] * a + cm[2] * m + ch[2] * e + ca[2]) * K + l;
    }
    px[j] = r; px[j + 1] = gg; px[j + 2] = b;
  }
}

/* ---- detail ------------------------------------------------------------ */
const lumPlane = (px: Buf, n: number): Float32Array => { const y = new Float32Array(n); for (let i = 0, j = 0; i < n; i++, j += 4) y[i] = (0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) / 255; return y; };
function addLum(px: Buf, n: number, f: (i: number) => number): void { for (let i = 0, j = 0; i < n; i++, j += 4) { const v = f(i) * 255; px[j] += v; px[j + 1] += v; px[j + 2] += v; } }
/** Medium-frequency detail: finer than Clarity, coarser than sharpening. */
export function texture(px: Buf, k: number, W: number, H: number, s: number): void {
  const n = W * H, y = lumPlane(px, n), r = Math.max(1, Math.round(5 * s));
  if (5 * s < 0.6) return;
  const g = guided(y, W, H, r, 0.004), f = gaussF(y.slice(), W, H, 0.6 * s);
  addLum(px, n, (i) => { const det = f[i] - (g.a[i] * f[i] + g.b[i]); return clamp(det, -0.12, 0.12) * k * (k > 0 ? 1.9 : 1); });
}
export function sharpen(px: Buf, amount: number, radius: number, detail: number, mask: number, W: number, H: number, s: number): void {
  const n = W * H, sg = radius * s;
  if (sg < 0.3) return;
  const y = lumPlane(px, n), b = gaussF(y.slice(), W, H, sg);
  let e: Float32Array | null = null;
  if (mask) { e = new Float32Array(n); for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++) { const q = j * W + i; e[q] = Math.hypot(b[q + 1] - b[q - 1], b[q + W] - b[q - W]); } gaussF(e, W, H, 1.2 * s + 0.4); }
  const lim = 0.03 + (detail / 100) * 0.35;
  addLum(px, n, (i) => { const h = y[i] - b[i], c = (lim * h) / (lim + Math.abs(h) * (1 - detail / 140)); return c * (amount / 100) * 2.4 * (e ? smooth((mask / 100) * 0.05, (mask / 100) * 0.16 + 0.002, e[i]) : 1); });
}
export function denoise(px: Buf, lum: number, col: number, det: number, W: number, H: number, s: number): void {
  if ((!lum && !col) || s < 0.2) return;
  const n = W * H, y = lumPlane(px, n);
  if (col) {
    const r = Math.max(1, Math.round((3 + col / 25) * s)), eps = 0.0008 + (col / 100) ** 2 * 0.01;
    for (const c of [0, 2]) { const p = new Float32Array(n); for (let i = 0; i < n; i++) p[i] = px[i * 4 + c] / 255 - y[i]; const q = guidedMask(y, p, W, H, r, eps); for (let i = 0; i < n; i++) p[i] = q[i]; if (c === 0) for (let i = 0; i < n; i++) px[i * 4] = (y[i] + p[i]) * 255; else for (let i = 0; i < n; i++) { px[i * 4 + 2] = (y[i] + p[i]) * 255; px[i * 4 + 1] = ((y[i] - 0.299 * (px[i * 4] / 255) - 0.114 * (px[i * 4 + 2] / 255)) / 0.587) * 255; } }
  }
  if (lum) { const g = guided(y, W, H, Math.max(1, Math.round((2 + lum / 30) * s)), (lum / 100) ** 2 * 0.012 * (1.4 - det / 125)); addLum(px, n, (i) => (g.a[i] * y[i] + g.b[i] - y[i]) * Math.min(1, 0.35 + lum / 80)); }
}
function defringe(px: Buf, k: number, W: number, H: number): void {
  const n = W * H, y = lumPlane(px, n), e = new Float32Array(n);
  for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++) { const q = j * W + i; e[q] = Math.max(Math.abs(y[q + 1] - y[q - 1]), Math.abs(y[q + W] - y[q - W])); }
  gaussF(e, W, H, 1.6);
  for (let i = 0, j = 0; i < n; i++, j += 4) { const w = smooth(0.05, 0.2, e[i]) * k; if (!w) continue; const [h] = rgbToHsl(px[j], px[j + 1], px[j + 2]), hit = h > 250 && h < 330 ? 1 : h > 95 && h < 160 ? 0.7 : 0; if (hit) for (let c = 0; c < 3; c++) px[j + c] += (y[i] * 255 - px[j + c]) * w * hit; }
}
function finish(px: Buf, d: Develop, L: number, X: number, Y: number, W: number, H: number, f: Rect): void {
  const s = Math.pow(2, -Math.max(0, L)), z = Math.pow(2, L);
  if (d.sharp.amount) sharpen(px, d.sharp.amount, d.sharp.radius, d.sharp.detail, d.sharp.mask, W, H, s);
  const v = d.vig;
  if (v.amount) {
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2, r = v.round / 100, ex = f.w / 2, ey = f.h / 2, mn = Math.min(ex, ey), rx = r > 0 ? ex + (mn - ex) * r : ex, ry = r > 0 ? ey + (mn - ey) * r : ey, pw = r < 0 ? 2 + -r * 6 : 2, a = 0.35 + (v.mid / 100) * 0.95, ft = 0.04 + (v.feather / 100) * 1.0, k = v.amount / 100;
    for (let j = 0, i = 0; j < H; j++) for (let t = 0; t < W; t++, i += 4) { const u = Math.abs((X + t + 0.5) * z - cx) / rx, q = Math.abs((Y + j + 0.5) * z - cy) / ry, D = Math.pow(Math.pow(u, pw) + Math.pow(q, pw), 1 / pw), w = smooth(a - ft * 0.5, a + ft * 0.5 + 0.05, D) * k; if (!w) continue; if (w < 0) { const m = 1 + w * 0.92; px[i] *= m; px[i + 1] *= m; px[i + 2] *= m; } else { px[i] += (255 - px[i]) * w * 0.9; px[i + 1] += (255 - px[i + 1]) * w * 0.9; px[i + 2] += (255 - px[i + 2]) * w * 0.9; } }
  }
  if (d.grain.amount) grain(px, d.grain.amount, d.grain.size, d.grain.rough, true, L, X, Y, W, H);
}
const grainCache = new Map<string, Float32Array>();
/** Film grain from a repeating noise field, softened with size and fading as the view shrinks. */
export function grain(px: Buf, amount: number, size: number, rough: number, mono: boolean, L: number, X: number, Y: number, W: number, H: number): void {
  const N = 256, sg = 0.45 + (size / 100) * 1.7, key = `${size}|${rough}`;
  let f = grainCache.get(key);
  if (!f) {
    let s = 1234567; const r = () => { s = Math.imul(s ^ (s >>> 15), 1 | s) + 0x6d2b79f5; return (((s ^ (s >>> 13)) >>> 0) / 4294967296) * 2 - 1; };
    const P = 32, M = N + 2 * P, a = Float32Array.from({ length: N * N }, () => r() + r()), b = Float32Array.from({ length: N * N }, () => r() + r());
    const wrap = (q: Float32Array, sig: number) => { const t = new Float32Array(M * M); for (let y = 0; y < M; y++) for (let x = 0; x < M; x++) t[y * M + x] = q[((y - P + N) % N) * N + ((x - P + N) % N)]; gaussF(t, M, M, sig); const o = new Float32Array(N * N); let e = 0; for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const v = t[(y + P) * M + x + P]; o[y * N + x] = v; e += v * v; } const k = 1 / Math.sqrt(e / (N * N)); for (let i = 0; i < o.length; i++) o[i] *= k; return o; };
    const p = wrap(a, sg), q = wrap(b, sg * 3.2), k = rough / 100;
    f = Float32Array.from(p, (v, i) => v * (1 - k * 0.4) + q[i] * k * 0.6);
    if (grainCache.size > 24) grainCache.clear();
    grainCache.set(key, f);
  }
  const amp = (amount / 100) * 34 * (L > 0 ? Math.pow(2, -L * 0.75) : 1), st = L < 0 ? 1 / (1 << -L) : 1;
  for (let j = 0, i = 0; j < H; j++) for (let t = 0; t < W; t++, i += 4) {
    const u = Math.floor((X + t) * st), v = Math.floor((Y + j) * st), at = (a: number, b: number) => f![(((v + b) % N) + N) % N * N + ((((u + a) % N) + N) % N)], l = (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) / 255, w = amp * (0.35 + 0.65 * (1 - Math.abs(2 * l - 1)));
    if (mono) { const g = at(0, 0) * w; px[i] += g; px[i + 1] += g; px[i + 2] += g; } else { px[i] += at(0, 0) * w; px[i + 1] += at(71, 13) * w; px[i + 2] += at(29, 97) * w; }
  }
}

/* ---- local adjustments ------------------------------------------------- */
/** Coverage of one mask over a rectangle in level pixels, 0..1. */
export function maskRegion(k: DevMask, src: Tiled, L: number, x: number, y: number, w: number, h: number): Float32Array {
  const o = new Float32Array(w * h);
  let first = true;
  for (const p of k.parts) {
    const c = partRegion(p, src, L, x, y, w, h);
    if (p.invert) for (let i = 0; i < c.length; i++) c[i] = 1 - c[i];
    if (first && p.op !== 'sub') o.set(c);
    else if (p.op === 'add') for (let i = 0; i < o.length; i++) o[i] = Math.max(o[i], c[i]);
    else if (p.op === 'sub') for (let i = 0; i < o.length; i++) o[i] *= 1 - c[i];
    else for (let i = 0; i < o.length; i++) o[i] = Math.min(o[i], c[i]);
    first = false;
  }
  return o;
}
function partRegion(p: MaskPart, src: Tiled, L: number, x: number, y: number, w: number, h: number): Float32Array {
  const o = new Float32Array(w * h), z = Math.pow(2, L);
  switch (p.k) {
    case 'brush': case 'raster': { const b = readLevel(p.m, L, x, y, w, h); for (let i = 0; i < o.length; i++) o[i] = b[i] / 255; return o; }
    case 'linear': { const dx = p.b.x - p.a.x, dy = p.b.y - p.a.y, l2 = dx * dx + dy * dy || 1e-6; for (let j = 0, i = 0; j < h; j++) for (let t = 0; t < w; t++, i++) { const u = (((x + t + 0.5) * z - p.a.x) * dx + ((y + j + 0.5) * z - p.a.y) * dy) / l2; o[i] = 1 - smooth(0, 1, u); } return o; }
    case 'radial': { const c = Math.cos(-p.rot), s = Math.sin(-p.rot), f = 1 - p.feather / 100; for (let j = 0, i = 0; j < h; j++) for (let t = 0; t < w; t++, i++) { const u = (x + t + 0.5) * z - p.cx, v = (y + j + 0.5) * z - p.cy, d = Math.hypot((u * c - v * s) / p.rx, (u * s + v * c) / p.ry); o[i] = 1 - smooth(f * 0.98, 1, d); } return o; }
    case 'color': case 'lum': {
      const b = readLevel(src, L, x, y, w, h);
      for (let i = 0, j = 0; i < o.length; i++, j += 4) {
        const r = b[j], g = b[j + 1], q = b[j + 2];
        if (p.k === 'lum') { const l = ((0.299 * r + 0.587 * g + 0.114 * q) / 255) * 100; o[i] = smooth(p.lo - p.loF, p.lo + 0.01, l) * (1 - smooth(p.hi - 0.01, p.hi + p.hiF, l)); continue; }
        let m = 0;
        // compare chroma more strongly than brightness, as a colour range should survive shading
        for (const a of p.at) { const l = 0.299 * r + 0.587 * g + 0.114 * q, k = 0.299 * a.r + 0.587 * a.g + 0.114 * a.b, d = Math.hypot((r - l - a.r + k) * 1.6, (q - l - a.b + k) * 1.6, (l - k) * 0.45); m = Math.max(m, 1 - smooth(p.range * 0.35, p.range * 1.15 + 6, d)); }
        o[i] = m;
      }
      return o;
    }
  }
}
function localStage(px: Buf, k: DevMask, src: Tiled, maps: Maps | null, L: number, X: number, Y: number, W: number, H: number): void {
  if (!k.parts.length || !k.amount) return;
  const m = maskRegion(k, src, L, X, Y, W, H);
  let hit = false;
  for (let i = 0; i < m.length; i++) if (m[i] > 0.002) { hit = true; break; }
  if (hit) applyLocal(px, m, k.adj, k.amount / 100, maps, L, X, Y, W, H);
}
/** Apply local settings through a 0..1 mask. */
export function applyLocal(px: Buf, m: Float32Array, a: LocalAdj, amt: number, maps: Maps | null, L: number, X: number, Y: number, W: number, H: number): void {
  const n = W * H, o = px.slice(), s = Math.pow(2, -Math.max(0, L));
  if (a.noise > 0) denoise(o, a.noise, a.noise * 0.6, 50, W, H, s);
  if (a.texture) texture(o, a.texture / 100, W, H, s);
  const g = Math.pow(2, a.exposure), wb = wbGains(a.temp, a.tint), gain = toneGain(a.highlights, a.shadows), cl = a.clarity / 100, dh = a.dehaze / 100, S = (f: Float32Array) => sampleMap(maps!, f, L, X, Y, W, H);
  const ba = maps && gain ? S(maps.ba) : null, bb = maps && gain ? S(maps.bb) : null, ca = maps && cl ? S(maps.ca) : null, cb = maps && cl ? S(maps.cb) : null, ta = maps && dh ? S(maps.ta) : null, tb = maps && dh ? S(maps.tb) : null;
  const wp = 1 - (a.whites / 100) * 0.16, bp = -(a.blacks / 100) * 0.1, lin = g !== 1 || a.temp || a.tint || gain || cl || dh, tone = a.whites || a.blacks || a.contrast, sat = 1 + a.saturation / 100, c = a.color;
  const curve = tone ? Float32Array.from({ length: 256 }, (_, i) => 255 * contrastCurve(clamp((i / 255 - bp) / (wp - bp), 0, 1), a.contrast)) : null;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    if (m[i] <= 0.002) continue;
    let r = o[j], q = o[j + 1], b = o[j + 2];
    if (lin) {
      const y0 = (0.2126 * r + 0.7152 * q + 0.0722 * b) / 255;
      let R = LIN[r] * wb[0] * g, G = LIN[q] * wb[1] * g, B = LIN[b] * wb[2] * g, k = 1;
      if (ta && tb) { const t0 = clamp(ta[i] * y0 + tb[i], 0.1, 1), A = maps!.air; if (dh > 0) { const t = Math.max(0.12, 1 - dh * 0.95 * (1 - t0)); R = Math.max(0, (R - A[0]) / t + A[0]); G = Math.max(0, (G - A[1]) / t + A[1]); B = Math.max(0, (B - A[2]) / t + A[2]); } else { const t = 1 + dh * 0.55; R = R * t + A[0] * (1 - t); G = G * t + A[1] * (1 - t); B = B * t + A[2] * (1 - t); } }
      if (gain && ba && bb) k = gain[Math.round(clamp(ba[i] * y0 + bb[i], 0, 1) * 1024)];
      if (ca && cb) k *= Math.max(0.2, 1 + ((y0 - (ca[i] * y0 + cb[i])) * cl * 2.4 * (1 - Math.pow(Math.abs(2 * y0 - 1), 3))) / Math.max(0.08, y0));
      r = enc(R * k) * 255; q = enc(G * k) * 255; b = enc(B * k) * 255;
    }
    if (curve) { r = curve[Math.round(clamp(r, 0, 255))]; q = curve[Math.round(clamp(q, 0, 255))]; b = curve[Math.round(clamp(b, 0, 255))]; }
    if (a.hue) { const [h, z, l] = rgbToHsl(r, q, b), v = hslToRgb((h + a.hue + 360) % 360, z, l); r = v[0]; q = v[1]; b = v[2]; }
    if (sat !== 1) { const l = 0.299 * r + 0.587 * q + 0.114 * b; r = l + (r - l) * sat; q = l + (q - l) * sat; b = l + (b - l) * sat; }
    if (c) { const l = (0.299 * r + 0.587 * q + 0.114 * b) / 255, z = 0.299 * c.r + 0.587 * c.g + 0.114 * c.b, t = 0.45 * c.a; r += (c.r - z) * t * (1 - Math.abs(2 * l - 1) * 0.6); q += (c.g - z) * t * (1 - Math.abs(2 * l - 1) * 0.6); b += (c.b - z) * t * (1 - Math.abs(2 * l - 1) * 0.6); }
    o[j] = r; o[j + 1] = q; o[j + 2] = b;
  }
  if (a.sharpness > 0) sharpen(o, a.sharpness * 1.2, 1, 30, 0, W, H, s);
  else if (a.sharpness < 0) { const f = [0, 1, 2].map((ch) => { const p = new Float32Array(n); for (let i = 0; i < n; i++) p[i] = o[i * 4 + ch]; return gaussF(p, W, H, (-a.sharpness / 100) * 4 * s); }); for (let i = 0; i < n; i++) for (let ch = 0; ch < 3; ch++) o[i * 4 + ch] = f[ch][i]; }
  for (let i = 0, j = 0; i < n; i++, j += 4) { const t = m[i] * amt; if (t <= 0.002) continue; px[j] += (o[j] - px[j]) * t; px[j + 1] += (o[j + 1] - px[j + 1]) * t; px[j + 2] += (o[j + 2] - px[j + 2]) * t; }
}

/** Starting point computed from the picture's own histogram. */
export function autoTone(src: Tiled): Partial<Develop> {
  const m = mapsFor(src);
  if (!m) return {};
  const t = m.hist.reduce((a, b) => a + b, 0) || 1, pct = (p: number) => { let s = 0; for (let i = 0; i < 256; i++) { s += m.hist[i]; if (s >= t * p) return i / 255; } return 1; };
  const med = Math.max(0.03, pct(0.5)), lo = pct(0.01), hi = pct(0.99), ev = clamp(Math.log2(LIN[Math.round(0.45 * 255)] / Math.max(0.002, LIN[Math.round(med * 255)])) * 0.55, -1.6, 2);
  return { exposure: Math.round(ev * 100) / 100, highlights: Math.round(clamp((pct(0.95) - 0.8) * -260 - Math.max(0, ev) * 26, -90, 20)), shadows: Math.round(clamp((0.24 - pct(0.15)) * 210, -20, 70)), whites: Math.round(clamp((0.97 - hi) * 110, -20, 45)), blacks: Math.round(clamp((0.02 - lo) * 160, -45, 15)), contrast: Math.round(clamp((0.62 - (pct(0.9) - pct(0.1))) * 60, -10, 28)), vibrance: 14, saturation: 2 };
}
