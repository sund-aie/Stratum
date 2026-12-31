/** Layer styles: shadows, glows, bevel, satin, overlays and stroke, computed from the layer's alpha. */
import type { LayerFx } from '../model/types';
import { blendInto, type BlendMode } from './blend';
import { distSq, gaussF } from './blur';
import type { RGBA } from './color';
import { gradientLut } from './curves';
import { DEG, type Rect } from './geom';
import { getPattern } from './lib';
import type { Buf } from './tiles';
import { gradT } from './vdraw';

/** How far the effects reach beyond the layer's own pixels, in document pixels. */
export function fxReach(fx: LayerFx | undefined): number {
  if (!fx?.on) return 0;
  const k = fx.scale;
  let m = 0;
  if (fx.dropShadow?.on) m = Math.max(m, fx.dropShadow.distance + fx.dropShadow.size * 1.6);
  if (fx.outerGlow?.on) m = Math.max(m, fx.outerGlow.size * 1.6);
  if (fx.stroke?.on) m = Math.max(m, fx.stroke.pos === 'inside' ? 0 : fx.stroke.size);
  if (fx.bevel?.on) m = Math.max(m, fx.bevel.size * 1.5 + fx.bevel.soften);
  if (fx.innerShadow?.on) m = Math.max(m, fx.innerShadow.distance + fx.innerShadow.size * 1.6);
  if (fx.innerGlow?.on) m = Math.max(m, fx.innerGlow.size * 1.6);
  if (fx.satin?.on) m = Math.max(m, fx.satin.distance + fx.satin.size * 1.6);
  return Math.ceil(m * k) + 2;
}
export const hasFx = (fx: LayerFx | undefined): fx is LayerFx => !!fx?.on && [fx.dropShadow, fx.innerShadow, fx.outerGlow, fx.innerGlow, fx.bevel, fx.satin, fx.color, fx.gradient, fx.pattern, fx.stroke].some((e) => e?.on);

const shift = (a: Float32Array, W: number, H: number, dx: number, dy: number, outside = 0): Float32Array => {
  const o = new Float32Array(a.length).fill(outside), ix = Math.round(dx), iy = Math.round(dy);
  for (let y = Math.max(0, iy); y < Math.min(H, H + iy); y++) { const s = (y - iy) * W; for (let x = Math.max(0, ix); x < Math.min(W, W + ix); x++) o[y * W + x] = a[s + x - ix]; }
  return o;
};
/** Signed distance from the alpha edge: positive outside. Uses coverage for sub-pixel placement. */
function edgeDist(a: Float32Array, W: number, H: number): Float32Array {
  const out = distSq((i) => a[i] >= 0.5, W, H), inn = distSq((i) => a[i] < 0.5, W, H), d = new Float32Array(a.length);
  for (let i = 0; i < d.length; i++) d[i] = a[i] >= 0.5 ? -(Math.sqrt(inn[i]) - 0.5) + (a[i] < 1 ? 1 - a[i] : 0) * 0.5 : Math.sqrt(out[i]) - 0.5 - a[i] * 0.5;
  return d;
}

export interface FxIn { src: Buf; /** outer size */ W: number; H: number; /** margin around the inner rectangle */ m: number; w: number; h: number; k: number; /** document rect of the outer buffer origin, in level pixels */ x: number; y: number; bounds: Rect; blend: BlendMode; opacity: number; fill: number; angle: number }
/** Composite a styled layer into dst (the inner w x h rectangle). */
export function drawWithFx(dst: Buf, fx: LayerFx, o: FxIn): void {
  const { W, H, m, w, h, src } = o, n = W * H, k = o.k * fx.scale, A = new Float32Array(n);
  for (let i = 0; i < n; i++) A[i] = src[i * 4 + 3] / 255;
  const op = o.opacity, plane = new Uint8ClampedArray(w * h * 4);
  const put = (c: RGBA, mode: BlendMode, opacity: number, f: (i: number) => number, target: Buf = dst, atop = false) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y + m) * W + x + m, j = (y * w + x) * 4, v = f(i); plane[j] = c.r; plane[j + 1] = c.g; plane[j + 2] = c.b; plane[j + 3] = v <= 0 ? 0 : v * 255 + 0.5; }
    blendInto(target, plane, { mode, opacity, atop, x: o.x + m, y: o.y + m, w });
  };
  const dir = (a: number, global: boolean, d: number): [number, number] => { const t = (global ? o.angle : a) * DEG; return [-Math.cos(t) * d * k, Math.sin(t) * d * k]; };
  const soft = (p: Float32Array, size: number, spread: number): Float32Array => {
    const r = size * k * (spread / 100), sigma = (size * k * (1 - spread / 100)) / 2.2;
    if (r > 0.3) { const d = distSq((i) => p[i] >= 0.5, W, H); for (let i = 0; i < n; i++) p[i] = Math.max(p[i], Math.max(0, Math.min(1, r - Math.sqrt(d[i]) + 1))); }
    return gaussF(p, W, H, sigma);
  };
  const noise = (v: number | undefined, i: number) => (v ? 1 - (v / 100) * ((Math.imul(i, 2654435761) >>> 0) / 4294967296) : 1);

  const ds = fx.dropShadow;
  if (ds?.on) { const [dx, dy] = dir(ds.angle, ds.global, ds.distance), s = soft(shift(A, W, H, dx, dy), ds.size, ds.spread); put(ds.color, ds.blend, (ds.opacity / 100) * op, (i) => s[i] * (1 - A[i]) * noise(ds.noise, i)); }
  const og = fx.outerGlow;
  if (og?.on) { const s = soft(A.slice(), og.size, og.spread); put(og.color, og.blend, (og.opacity / 100) * op, (i) => Math.min(1, s[i] * 1.6) * (1 - A[i]) * noise(og.noise, i)); }

  // interior: overlays first, then the shading effects on top
  const inn = new Uint8ClampedArray(w * h * 4), atop = o.fill >= 1;
  for (let y = 0; y < h; y++) inn.set(src.subarray(((y + m) * W + m) * 4, ((y + m) * W + m + w) * 4), y * w * 4);
  if (o.fill < 1) for (let i = 3; i < inn.length; i += 4) inn[i] *= o.fill;
  const over = (color: (x: number, y: number, j: number) => void, mode: BlendMode, opacity: number) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const j = (y * w + x) * 4; color(x, y, j); plane[j + 3] = plane[j + 3] * A[(y + m) * W + x + m]; }
    blendInto(inn, plane, { mode, opacity, atop, x: o.x + m, y: o.y + m, w });
  };
  const B = o.bounds;
  if (fx.pattern?.on) { const p = getPattern(fx.pattern.id), s = (fx.pattern.scale / 100) * k; if (p) over((x, y, j) => { const u = ((Math.floor((x + m + o.x) / s) % p.w) + p.w) % p.w, v = ((Math.floor((y + m + o.y) / s) % p.h) + p.h) % p.h, q = (v * p.w + u) * 4; plane[j] = p.px[q]; plane[j + 1] = p.px[q + 1]; plane[j + 2] = p.px[q + 2]; plane[j + 3] = p.px[q + 3]; }, fx.pattern.blend, fx.pattern.opacity / 100); }
  if (fx.gradient?.on) {
    const g = fx.gradient, lut = gradientLut(g.stops, 1024, g.reverse), a = g.angle * DEG, cx = (B.x + B.w / 2) * o.k, cy = (B.y + B.h / 2) * o.k;
    const half = ((Math.abs(Math.cos(a)) * B.w + Math.abs(Math.sin(a)) * B.h) / 2) * o.k * (g.scale / 100), dx = Math.cos(a) * half, dy = -Math.sin(a) * half, centred = g.kind !== 'linear';
    const G = { kind: g.kind, stops: g.stops, from: centred ? { x: cx, y: cy } : { x: cx - dx, y: cy - dy }, to: { x: cx + dx, y: cy + dy } };
    over((x, y, j) => { const q = Math.round(gradT(G, x + m + o.x + 0.5, y + m + o.y + 0.5) * 1023) * 4; plane[j] = lut[q]; plane[j + 1] = lut[q + 1]; plane[j + 2] = lut[q + 2]; plane[j + 3] = lut[q + 3]; }, g.blend, g.opacity / 100);
  }
  if (fx.color?.on) { const c = fx.color; over((_x, _y, j) => { plane[j] = c.color.r; plane[j + 1] = c.color.g; plane[j + 2] = c.color.b; plane[j + 3] = 255; }, c.blend, c.opacity / 100); }
  const inv = (dx = 0, dy = 0) => { const s = shift(A, W, H, dx, dy); for (let i = 0; i < n; i++) s[i] = 1 - s[i]; return s; };
  const st = fx.satin;
  if (st?.on) {
    const [dx, dy] = dir(st.angle, false, st.distance), p = gaussF(shift(A, W, H, dx, dy), W, H, (st.size * k) / 2.2), q = gaussF(shift(A, W, H, -dx, -dy), W, H, (st.size * k) / 2.2);
    put(st.color, st.blend, st.opacity / 100, (i) => { const v = Math.abs(p[i] - q[i]); return A[i] * (st.invert ? 1 - v : v); }, inn, atop);
  }
  const ig = fx.innerGlow;
  if (ig?.on) { const s = soft(inv(), ig.size, ig.spread); put(ig.color, ig.blend, ig.opacity / 100, (i) => A[i] * noise(ig.noise, i) * (ig.source === 'center' ? Math.max(0, 1 - s[i] * 1.6) : Math.min(1, s[i] * 1.6)), inn, atop); }
  const is = fx.innerShadow;
  if (is?.on) { const [dx, dy] = dir(is.angle, is.global, is.distance), s = soft(inv(dx, dy), is.size, is.spread); put(is.color, is.blend, is.opacity / 100, (i) => A[i] * s[i] * noise(is.noise, i), inn, atop); }
  const sk = fx.stroke, sd = sk?.on ? edgeDist(A, W, H) : null, cl = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
  // an outside stroke under opaque content leaves no seam at antialiased edges
  const below = !!sk?.on && sk.pos === 'outside' && o.fill >= 1 && o.blend === 'normal';
  if (sk?.on && sd && below) put(sk.color, sk.blend, (sk.opacity / 100) * op, (i) => cl(sk.size * k - sd[i] + 0.5));
  blendInto(dst, inn, { mode: o.blend, opacity: op, x: o.x + m, y: o.y + m, w });
  if (sk?.on && sd && !below) {
    const s = sk.size * k, lo = sk.pos === 'outside' ? 0 : sk.pos === 'inside' ? -s : -s / 2, hi = lo + s;
    put(sk.color, sk.blend, (sk.opacity / 100) * op, (i) => (sk.pos === 'outside' ? (1 - A[i]) * cl(hi - sd[i] + 0.5) : sk.pos === 'inside' ? A[i] * cl(sd[i] - lo + 0.5) : cl(hi - sd[i] + 0.5) * cl(sd[i] - lo + 0.5)));
  }
  const bv = fx.bevel;
  if (bv?.on) {
    const d = edgeDist(A, W, H), s = Math.max(0.5, bv.size * k), Hm = new Float32Array(n), inner = bv.style === 'inner', outer = bv.style === 'outer', span = inner || outer ? s : s / 2;
    for (let i = 0; i < n; i++) { const q = inner ? -d[i] / span : outer ? 1 - d[i] / span : bv.style === 'emboss' ? 0.5 - d[i] / (2 * span) : Math.abs(d[i]) / span; Hm[i] = Math.max(0, Math.min(1, q)); }
    if (bv.tech === 'smooth') gaussF(Hm, W, H, s / 3.2); else if (bv.tech === 'chiselSoft') gaussF(Hm, W, H, Math.max(0.6, s / 10));
    if (bv.soften) gaussF(Hm, W, H, (bv.soften * k) / 2);
    const az = (bv.global ? o.angle : bv.angle) * DEG, al = bv.altitude * DEG, lx = Math.cos(az) * Math.cos(al), ly = -Math.sin(az) * Math.cos(al), lz = Math.sin(al), dz = (bv.depth / 100) * s * (bv.up ? 1 : -1), hi = new Float32Array(n), lo = new Float32Array(n);
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x, gx = (Hm[i + 1] - Hm[i - 1]) * 0.5 * dz, gy = (Hm[i + W] - Hm[i - W]) * 0.5 * dz;
      if (!gx && !gy) continue;
      const q = (-gx * lx - gy * ly + lz) / Math.sqrt(gx * gx + gy * gy + 1) - lz, area = inner ? A[i] : outer ? 1 - A[i] : 1;
      if (q > 0) hi[i] = (q / Math.max(0.05, 1 - lz)) * area; else lo[i] = (-q / Math.max(0.05, lz)) * area;
    }
    put(bv.shColor, bv.shBlend, (bv.shOp / 100) * op, (i) => Math.min(1, lo[i]));
    put(bv.hiColor, bv.hiBlend, (bv.hiOp / 100) * op, (i) => Math.min(1, hi[i]));
  }
}
