/** Retouching algorithms: seamless healing, content-aware fill, red eye and content-aware scaling. */
import { rng, type Pt, type Rect } from './geom';
import type { Buf } from './tiles';

/* ---- membrane healing -------------------------------------------------- */
/**
 * Smoothest surface through the known values: solves Laplace's equation where hole is set, coarse to fine.
 * f has ch interleaved channels.
 */
export function membrane(f: Float32Array, hole: Uint8Array, w: number, h: number, ch: number, iters = 24): void {
  if (w > 3 && h > 3 && (w > 24 || h > 24)) {
    const W = (w + 1) >> 1, H = (h + 1) >> 1, g = new Float32Array(W * H * ch), q = new Uint8Array(W * H).fill(1);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let n = 0; const k = (y * W + x) * ch;
      for (let j = 2 * y; j < Math.min(h, 2 * y + 2); j++) for (let i = 2 * x; i < Math.min(w, 2 * x + 2); i++) { const p = j * w + i; if (hole[p]) continue; n++; for (let c = 0; c < ch; c++) g[k + c] += f[p * ch + c]; }
      if (n) { q[y * W + x] = 0; for (let c = 0; c < ch; c++) g[k + c] /= n; }
    }
    membrane(g, q, W, H, ch, iters);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!hole[p]) continue;
      const u = Math.max(0, Math.min(W - 1.001, (x + 0.5) / 2 - 0.5)), v = Math.max(0, Math.min(H - 1.001, (y + 0.5) / 2 - 0.5)), i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, i1 = Math.min(W - 1, i + 1), j1 = Math.min(H - 1, j + 1);
      for (let c = 0; c < ch; c++) f[p * ch + c] = (g[(j * W + i) * ch + c] * (1 - a) + g[(j * W + i1) * ch + c] * a) * (1 - b) + (g[(j1 * W + i) * ch + c] * (1 - a) + g[(j1 * W + i1) * ch + c] * a) * b;
    }
  } else {
    // start from the mean of what is known
    const m = new Float32Array(ch); let n = 0;
    for (let p = 0; p < w * h; p++) if (!hole[p]) { n++; for (let c = 0; c < ch; c++) m[c] += f[p * ch + c]; }
    for (let p = 0; p < w * h; p++) if (hole[p]) for (let c = 0; c < ch; c++) f[p * ch + c] = n ? m[c] / n : 0;
    iters *= 4;
  }
  // red-black relaxation with a little over-correction
  for (let it = 0; it < iters; it++) for (let color = 0; color < 2; color++) for (let y = 0; y < h; y++) for (let x = (y + color) & 1; x < w; x += 2) {
    const p = y * w + x;
    if (!hole[p]) continue;
    const l = x ? p - 1 : p, r = x < w - 1 ? p + 1 : p, u = y ? p - w : p, d = y < h - 1 ? p + w : p;
    for (let c = 0; c < ch; c++) { const o = f[p * ch + c]; f[p * ch + c] = o + 1.45 * ((f[l * ch + c] + f[r * ch + c] + f[u * ch + c] + f[d * ch + c]) / 4 - o); }
  }
}
/**
 * Put src into dst where mask is set, keeping src's texture and taking colour and light from the surroundings.
 * mask is 0..255; both images are RGBA of the same size. diffuse (1..7) sets how quickly the surroundings take over.
 */
export function heal(dst: Buf, src: Buf, mask: ArrayLike<number>, w: number, h: number, diffuse = 5): Buf {
  const n = w * h, f = new Float32Array(n * 3), hole = new Uint8Array(n), out = dst.slice();
  for (let i = 0; i < n; i++) hole[i] = mask[i] > 0 ? 1 : 0;
  for (let i = 0; i < n; i++) { const usable = !hole[i] && dst[i * 4 + 3] && src[i * 4 + 3]; if (usable) for (let c = 0; c < 3; c++) f[i * 3 + c] = dst[i * 4 + c] - src[i * 4 + c]; else hole[i] = 1; }
  // light comes from a band around the hole, not a single noisy ring of pixels
  const band = ring(f, hole, w, h, Math.max(1, 8 - diffuse));
  membrane(band, hole, w, h, 3);
  for (let i = 0; i < n; i++) { const m = mask[i] / 255; if (!m || !src[i * 4 + 3]) continue; for (let c = 0; c < 3; c++) { const v = src[i * 4 + c] + band[i * 3 + c]; out[i * 4 + c] = dst[i * 4 + c] + (v - dst[i * 4 + c]) * m; } if (dst[i * 4 + 3] < 255) out[i * 4 + 3] = Math.max(dst[i * 4 + 3], src[i * 4 + 3] * m); }
  return out;
}
/** Average known values near the hole so noise along its edge does not streak into the fill. */
function ring(f: Float32Array, hole: Uint8Array, w: number, h: number, r: number): Float32Array {
  const o = f.slice();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    if (hole[p]) continue;
    let near = false;
    for (let j = -1; j <= 1 && !near; j++) for (let i = -1; i <= 1; i++) { const X = x + i, Y = y + j; if (X >= 0 && Y >= 0 && X < w && Y < h && hole[Y * w + X]) { near = true; break; } }
    if (!near) continue;
    let n = 0, a = 0, b = 0, c = 0;
    for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++) for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) { const q = j * w + i; if (hole[q]) continue; n++; a += f[q * 3]; b += f[q * 3 + 1]; c += f[q * 3 + 2]; }
    o[p * 3] = a / n; o[p * 3 + 1] = b / n; o[p * 3 + 2] = c / n;
  }
  return o;
}

/* ---- content-aware fill ------------------------------------------------ */
export interface FillOpts { /** 1 where the fill may copy from */ allow?: Uint8Array | null; seed?: number; step?: (p: number) => Promise<void> | void; /** also try mirrored patches */ mirror?: boolean }
interface Lv { w: number; h: number; c: Float32Array; hole: Uint8Array; ok: Uint8Array }
const R = 3;
/**
 * Fill the hole with texture found elsewhere in the picture.
 *
 * Patch-based optimisation (after Wexler et al., with PatchMatch for the search): from a coarse copy upward, every
 * patch that touches the hole looks for its best match in the known area, then the matches vote on the new colours.
 * The finest pass copies whole coherent pieces and heals the joins.
 */
export async function inpaint(img: Buf, hole0: Uint8Array, w: number, h: number, o: FillOpts = {}): Promise<Buf> {
  const n = w * h, out = img.slice();
  let cnt = 0;
  for (let i = 0; i < n; i++) if (hole0[i]) cnt++;
  if (!cnt) return out;
  const base: Lv = { w, h, c: new Float32Array(n * 3), hole: hole0, ok: new Uint8Array(n) };
  for (let i = 0; i < n; i++) { for (let c = 0; c < 3; c++) base.c[i * 3 + c] = img[i * 4 + c]; base.ok[i] = !hole0[i] && img[i * 4 + 3] > 127 && (!o.allow || o.allow[i]) ? 1 : 0; }
  // pyramid down to where the hole is only a few pixels thick
  const lv: Lv[] = [base];
  let thick = Math.sqrt(maxDist(hole0, w, h));
  while (thick > 3.2 && Math.min(lv[lv.length - 1].w, lv[lv.length - 1].h) > 22 && lv.length < 9) { lv.push(half(lv[lv.length - 1])); thick /= 2; }
  const R0 = rng(o.seed ?? 11);
  let nn: Int32Array | null = null;
  for (let k = lv.length - 1; k >= 0; k--) {
    const L = lv[k], W = L.w, H = L.h, N = W * H, good = centres(L), src = list(good), tg: number[] = [];
    if (!src.length) { membraneFill(L); nn = null; continue; }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (touches(L.hole, W, H, x, y)) tg.push(y * W + x);
    const f = new Int32Array(N).fill(-1);
    if (nn) { // carry matches over from the coarser level
      const P = lv[k + 1];
      for (const p of tg) { const x = p % W, y = (p / W) | 0, q = nn[Math.min(P.h - 1, y >> 1) * P.w + Math.min(P.w - 1, x >> 1)]; if (q >= 0) { const X = Math.min(W - 1, (q % P.w) * 2 + (x & 1)), Y = Math.min(H - 1, ((q / P.w) | 0) * 2 + (y & 1)); if (good[Y * W + X]) f[p] = Y * W + X; } if (f[p] < 0) f[p] = src[(R0() * src.length) | 0]; }
      vote(L, f, tg, 1, true);
    } else { membraneFill(L); for (const p of tg) f[p] = src[(R0() * src.length) | 0]; }
    const area = tg.length, em = area > 120000 ? 1 : area > 40000 ? 2 : k === lv.length - 1 ? 10 : k > 1 ? 6 : 3;
    for (let it = 0; it < em; it++) {
      const d = search(L, f, tg, good, src, R0, area > 60000 ? 2 : 4, nn && it === 0 ? 0.35 : 1);
      const last = k === 0 && it === em - 1;
      vote(L, f, tg, d, last);
      await o.step?.((lv.length - 1 - k + (it + 1) / em) / lv.length);
    }
    nn = f;
  }
  for (let i = 0; i < n; i++) if (hole0[i]) { for (let c = 0; c < 3; c++) out[i * 4 + c] = base.c[i * 3 + c]; out[i * 4 + 3] = 255; }
  // the copied pieces keep their own light, so ease them into the surroundings
  const m = new Uint8Array(n); for (let i = 0; i < n; i++) m[i] = hole0[i] ? 255 : 0;
  return blendSeam(img, out, m, w, h);
}
/** Heal only the low-frequency mismatch at the hole's border. */
function blendSeam(img: Buf, fill: Buf, m: Uint8Array, w: number, h: number): Buf {
  const n = w * h, f = new Float32Array(n * 3), q = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x; q[p] = m[p] ? 1 : 0;
    if (m[p]) continue;
    // difference between the known pixel and the fill just across the border
    let k = 0; const a = [0, 0, 0], b = [0, 0, 0]; let kb = 0;
    for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) { const X = x + i, Y = y + j; if (X < 0 || Y < 0 || X >= w || Y >= h) continue; const r = Y * w + X; if (m[r]) { k++; for (let c = 0; c < 3; c++) a[c] += fill[r * 4 + c]; } else { kb++; for (let c = 0; c < 3; c++) b[c] += img[r * 4 + c]; } }
    if (k) for (let c = 0; c < 3; c++) f[p * 3 + c] = Math.max(-14, Math.min(14, (b[c] / kb - a[c] / k) * 0.5));
  }
  membrane(f, q, w, h, 3, 12);
  const o = fill.slice();
  for (let i = 0; i < n; i++) if (m[i]) for (let c = 0; c < 3; c++) o[i * 4 + c] = fill[i * 4 + c] + f[i * 3 + c];
  return o;
}
function membraneFill(L: Lv): void { membrane(L.c, L.hole, L.w, L.h, 3, 16); }
function half(L: Lv): Lv {
  const w = (L.w + 1) >> 1, h = (L.h + 1) >> 1, c = new Float32Array(w * h * 3), hole = new Uint8Array(w * h), ok = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = y * w + x; let n = 0, u = 0, t = 0;
    for (let j = 2 * y; j < Math.min(L.h, 2 * y + 2); j++) for (let i = 2 * x; i < Math.min(L.w, 2 * x + 2); i++) { const p = j * L.w + i; t++; if (L.hole[p]) continue; n++; if (L.ok[p]) u++; for (let q = 0; q < 3; q++) c[k * 3 + q] += L.c[p * 3 + q]; }
    if (n) for (let q = 0; q < 3; q++) c[k * 3 + q] /= n;
    hole[k] = n * 2 < t ? 1 : 0; ok[k] = u === t ? 1 : 0;
  }
  return { w, h, c, hole, ok };
}
/** Largest squared distance from a hole pixel to the known area. */
function maxDist(hole: Uint8Array, w: number, h: number): number {
  const d = new Float32Array(w * h); let m = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = y * w + x; d[p] = hole[p] ? Math.min(x ? d[p - 1] + 1 : 1e4, y ? d[p - w] + 1 : 1e4) : 0; }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) { const p = y * w + x; if (hole[p]) { d[p] = Math.min(d[p], x < w - 1 ? d[p + 1] + 1 : 1e4, y < h - 1 ? d[p + w] + 1 : 1e4); m = Math.max(m, d[p]); } }
  return m * m;
}
/** Patch centres whose whole patch may be copied. */
function centres(L: Lv): Uint8Array {
  const { w, h, ok } = L, sum = new Int32Array((w + 1) * (h + 1)), o = new Uint8Array(w * h), k = 2 * R + 1;
  for (let y = 0; y < h; y++) for (let x = 0, r = 0; x < w; x++) { r += ok[y * w + x]; sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + r; }
  for (let y = R; y < h - R; y++) for (let x = R; x < w - R; x++) { const a = x - R, b = y - R, s = sum[(b + k) * (w + 1) + a + k] - sum[b * (w + 1) + a + k] - sum[(b + k) * (w + 1) + a] + sum[b * (w + 1) + a]; o[y * w + x] = s === k * k ? 1 : 0; }
  return o;
}
const list = (g: Uint8Array): Int32Array => { let n = 0; for (const v of g) n += v; const o = new Int32Array(n); for (let i = 0, k = 0; i < g.length; i++) if (g[i]) o[k++] = i; return o; };
function touches(m: Uint8Array, w: number, h: number, x: number, y: number): boolean { for (let j = Math.max(0, y - R); j <= Math.min(h - 1, y + R); j++) for (let i = Math.max(0, x - R); i <= Math.min(w - 1, x + R); i++) if (m[j * w + i]) return true; return false; }
/** Squared colour distance between the patch at p (may hang over the border) and the one at q, giving up past lim. */
function dist2(L: Lv, px: number, py: number, q: number, lim: number): number {
  const { w, h, c, hole } = L, qx = q % w, qy = (q / w) | 0;
  let s = 0, n = 0;
  for (let j = -R; j <= R; j++) {
    const y = py + j;
    if (y < 0 || y >= h) continue;
    for (let i = -R; i <= R; i++) {
      const x = px + i;
      if (x < 0 || x >= w) continue;
      const a = (y * w + x) * 3, b = ((qy + j) * w + qx + i) * 3, u = c[a] - c[b], v = c[a + 1] - c[b + 1], t = c[a + 2] - c[b + 2], k = hole[y * w + x] ? 1 : 2.2;
      s += k * (u * u + v * v + t * t); n += k;
    }
    if (s > lim * 100) return Infinity;
  }
  return s / n;
}
function search(L: Lv, f: Int32Array, tg: number[], good: Uint8Array, src: Int32Array, rnd: () => number, iters: number, reach: number): Float32Array {
  const { w, h } = L, d = new Float32Array(w * h), T = tg.length;
  for (const p of tg) d[p] = dist2(L, p % w, (p / w) | 0, f[p], Infinity);
  const pd = (p: number, q: number) => { const v = dist2(L, p % w, (p / w) | 0, q, d[p]); if (v < d[p]) { d[p] = v; f[p] = q; } };
  for (let it = 0; it < iters; it++) {
    const s = it & 1 ? -1 : 1;
    for (let t = 0; t < T; t++) {
      const p = tg[s > 0 ? t : T - 1 - t], x = p % w, y = (p / w) | 0;
      const nx = x - s, ny = y - s;
      if (nx >= 0 && nx < w && f[p - s] >= 0) { const q = f[p - s], X = (q % w) + s; if (X >= 0 && X < w && good[q + s] && q + s !== f[p]) pd(p, q + s); }
      if (ny >= 0 && ny < h && f[p - s * w] >= 0) { const q = f[p - s * w] + s * w; if (q >= 0 && q < w * h && good[q] && q !== f[p]) pd(p, q); }
      const c = f[p], cx = c % w, cy = (c / w) | 0;
      for (let r = Math.max(w, h) * reach; r >= 1; r *= 0.5) { const X = Math.round(cx + (rnd() * 2 - 1) * r), Y = Math.round(cy + (rnd() * 2 - 1) * r); if (X >= 0 && Y >= 0 && X < w && Y < h && good[Y * w + X]) pd(p, Y * w + X); }
      if (it === 0 && reach === 1) pd(p, src[(rnd() * src.length) | 0]);
    }
  }
  return d;
}
/** Recolour hole pixels from the matches of every patch covering them. */
function vote(L: Lv, f: Int32Array, tg: number[], d: Float32Array | number, sharp: boolean): void {
  const { w, h, c, hole } = L, s = new Float32Array(w * h * 3), W = new Float32Array(w * h), r = sharp ? 1 : R;
  let sig = 60;
  if (typeof d !== 'number') { const v = tg.map((p) => d[p]).filter(Number.isFinite).sort((a, b) => a - b); sig = Math.max(20, v[Math.floor(v.length * 0.75)] ?? 60); }
  for (const p of tg) {
    const q = f[p];
    if (q < 0) continue;
    const x = p % w, y = (p / w) | 0, k = typeof d === 'number' ? 1 : Math.exp(-Math.min(30, d[p] / (2 * sig)));
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) { const X = x + i, Y = y + j; if (X < 0 || Y < 0 || X >= w || Y >= h) continue; const a = Y * w + X; if (!hole[a]) continue; const b = q + j * w + i, e = k * (sharp ? (i || j ? 0.06 : 1) : 1) + 1e-6; W[a] += e; s[a * 3] += e * c[b * 3]; s[a * 3 + 1] += e * c[b * 3 + 1]; s[a * 3 + 2] += e * c[b * 3 + 2]; }
  }
  for (let i = 0; i < w * h; i++) if (hole[i] && W[i]) { c[i * 3] = s[i * 3] / W[i]; c[i * 3 + 1] = s[i * 3 + 1] / W[i]; c[i * 3 + 2] = s[i * 3 + 2] / W[i]; }
}

/* ---- finding a good source --------------------------------------------- */
/** Offset whose surroundings look most like the edge of the hole. Used by Proximity Match and the photo healing tool. */
export function bestOffset(img: Buf, w: number, h: number, hole: Uint8Array, box: Rect, reach: number): Pt | null {
  const edge: number[] = [], inn: number[] = [];
  for (let y = Math.max(1, box.y - 2); y < Math.min(h - 1, box.y + box.h + 2); y++) for (let x = Math.max(1, box.x - 2); x < Math.min(w - 1, box.x + box.w + 2); x++) { const p = y * w + x; if (hole[p]) { inn.push(p); continue; } if (hole[p - 1] || hole[p + 1] || hole[p - w] || hole[p + w]) edge.push(p); }
  if (!edge.length) return null;
  const thin = (a: number[], m: number) => (a.length <= m ? a : Array.from({ length: m }, (_, i) => a[Math.floor((i * a.length) / m)])), E = thin(edge, 160), I = thin(inn, 120);
  let best: Pt | null = null, bd = Infinity;
  const test = (dx: number, dy: number) => {
    for (const p of I) { const x = (p % w) + dx, y = ((p / w) | 0) + dy; if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return; const q = y * w + x; if (hole[q] || img[q * 4 + 3] < 128) return; }
    let s = 0;
    for (const p of E) { const x = (p % w) + dx, y = ((p / w) | 0) + dy; if (x < 0 || y < 0 || x >= w || y >= h) return; const q = y * w + x; if (hole[q]) return; const a = (img[p * 4] - img[q * 4]) ** 2 + (img[p * 4 + 1] - img[q * 4 + 1]) ** 2 + (img[p * 4 + 2] - img[q * 4 + 2]) ** 2; s += Math.min(a, 6000); }
    // avoid sources that are themselves busy, and prefer nearby ones
    let v = 0, m = 0, m2 = 0; for (const p of I) { const q = (((p / w) | 0) + dy) * w + (p % w) + dx, g = img[q * 4] * 0.3 + img[q * 4 + 1] * 0.6 + img[q * 4 + 2] * 0.1; m += g; m2 += g * g; v++; }
    s = s / E.length + (m2 / v - (m / v) ** 2) * 0.25 + (Math.hypot(dx, dy) / reach) * 40;
    if (s < bd) { bd = s; best = { x: dx, y: dy }; }
  };
  const r0 = Math.max(box.w, box.h) * 0.6 + 2;
  for (let r = r0; r <= reach; r += Math.max(2, r0 * 0.35)) for (let a = 0; a < 40; a++) test(Math.round(r * Math.cos((a / 40) * 6.2832)), Math.round(r * Math.sin((a / 40) * 6.2832)));
  if (best) { const b: Pt = best; for (let j = -3; j <= 3; j++) for (let i = -3; i <= 3; i++) test(b.x + i, b.y + j); }
  return best;
}

/* ---- red eye ----------------------------------------------------------- */
/** Neutralise the red pupil nearest the middle of the region. size and darken are 0..100. Returns null when none is found. */
export function redEye(d: Buf, w: number, h: number, cx: number, cy: number, size: number, darken: number): Buf | null {
  const n = w * h, red = new Float32Array(n);
  for (let i = 0; i < n; i++) { const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2]; red[i] = d[i * 4 + 3] && r > 55 ? Math.max(0, (r - Math.max(g, b) * 1.0) / r) : 0; }
  const th = 0.42 - size * 0.002, seen = new Uint8Array(n);
  let best: number[] | null = null, bd = Infinity;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = y * w + x;
    if (seen[s] || red[s] < th) continue;
    const st = [s], reg: number[] = []; let X = 0, Y = 0; seen[s] = 1;
    while (st.length) { const p = st.pop()!, a = p % w, b = (p / w) | 0; reg.push(p); X += a; Y += b; for (const q of [a ? p - 1 : -1, a < w - 1 ? p + 1 : -1, b ? p - w : -1, b < h - 1 ? p + w : -1]) if (q >= 0 && !seen[q] && red[q] >= th) { seen[q] = 1; st.push(q); } }
    if (reg.length < 4) continue;
    const dd = Math.hypot(X / reg.length - cx, Y / reg.length - cy) - Math.sqrt(reg.length) * 0.8;
    if (dd < bd) { bd = dd; best = reg; }
  }
  if (!best || bd > Math.max(w, h) * 0.45) return null;
  let mx = 0, my = 0, rad = 0;
  for (const p of best) { mx += p % w; my += (p / w) | 0; }
  mx /= best.length; my /= best.length;
  for (const p of best) rad = Math.max(rad, Math.hypot((p % w) - mx, ((p / w) | 0) - my));
  rad = Math.min(rad, Math.sqrt(best.length / Math.PI) * 1.5) + 1.5;
  const o = d.slice(), k = 1 - (darken / 100) * 0.75;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, e = Math.hypot(x - mx, y - my), a = Math.max(0, Math.min(1, (rad - e) / 1.5 + 0.5));
    if (!a) continue;
    const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2], t = a * Math.min(1, Math.max(0, red[i] * 3.2 - 0.25));
    if (!t) continue;
    // keep the catch light: it is bright in green and blue too
    const v = ((g + b) / 2) * k;
    o[i * 4] = r + (v * 1.02 - r) * t; o[i * 4 + 1] = g + (v - g) * t; o[i * 4 + 2] = b + (v * 1.02 - b) * t;
  }
  return o;
}

/* ---- content-aware scale ----------------------------------------------- */
/** Resize by removing or duplicating low-energy seams. protect weighs pixels that must keep their shape (0..255). */
export async function seamCarve(src: Buf, w: number, h: number, W: number, H: number, o: { protect?: Uint8Array | null; skin?: boolean; step?: (p: number) => Promise<void> | void } = {}): Promise<Buf> {
  const total = Math.abs(W - w) + Math.abs(H - h) || 1;
  let d = src, p = o.protect ?? null, done = 0;
  const pass = async (vert: boolean, from: number, to: number) => {
    if (vert) { d = flip(d, w, h, 4); if (p) p = flip(p, w, h, 1) as Uint8Array; }
    const hh = vert ? w : h, r = await carveX(d, p, from, hh, to, !!o.skin, async (n) => { done += n; await o.step?.(done / total); });
    d = r.d; p = r.p;
    if (vert) { d = flip(d, hh, to, 4); if (p) p = flip(p, hh, to, 1) as Uint8Array; }
  };
  if (W !== w) { await pass(false, w, W); w = W; }
  if (H !== h) await pass(true, h, H);
  return d;
}
/** Transpose. */
function flip<T extends Uint8Array | Uint8ClampedArray>(d: T, w: number, h: number, ch: number): T { const o = new (d.constructor as new (n: number) => T)(d.length); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < ch; c++) o[(x * h + y) * ch + c] = d[(y * w + x) * ch + c]; return o; }
async function carveX(d: Buf, p: Uint8Array | null, w0: number, h: number, W: number, skin: boolean, step: (n: number) => Promise<void>): Promise<{ d: Buf; p: Uint8Array | null }> {
  const grow = W > w0;
  // enlarging works on seams found by shrinking a copy; at most half the width at a time
  while (grow && w0 < W) { const add = Math.min(W - w0, Math.max(1, Math.floor(w0 * 0.45))), r = await seams(d, p, w0, h, add, skin, step); ({ d, p } = widen(d, p, w0, h, r)); w0 += add; }
  if (!grow && w0 > W) { const r = await seams(d, p, w0, h, w0 - W, skin, step), o = new Uint8ClampedArray(W * h * 4), q = p ? new Uint8Array(W * h) : null; for (let y = 0; y < h; y++) for (let x = 0, k = 0; x < w0; x++) { const i = y * w0 + x; if (r[i]) continue; o.set(d.subarray(i * 4, i * 4 + 4), (y * W + k) * 4); if (q) q[y * W + k] = p![i]; k++; } return { d: o, p: q }; }
  return { d, p };
}
function widen(d: Buf, p: Uint8Array | null, w: number, h: number, cut: Uint16Array): { d: Buf; p: Uint8Array | null } {
  let n = 0; for (let x = 0; x < w; x++) if (cut[x]) n++;
  const W = w + n, o = new Uint8ClampedArray(W * h * 4), q = p ? new Uint8Array(W * h) : null;
  for (let y = 0; y < h; y++) for (let x = 0, k = 0; x < w; x++) { const i = y * w + x; o.set(d.subarray(i * 4, i * 4 + 4), (y * W + k) * 4); if (q) q[y * W + k] = p![i]; k++; if (cut[i]) { const j = x < w - 1 ? i + 1 : i; for (let c = 0; c < 4; c++) o[(y * W + k) * 4 + c] = (d[i * 4 + c] + d[j * 4 + c]) / 2; if (q) q[y * W + k] = p![i]; k++; } }
  return { d: o, p: q };
}
/** Marks n vertical seams (non-zero = part of one) in original coordinates. */
async function seams(d: Buf, p: Uint8Array | null, w0: number, h: number, n: number, skin: boolean, step: (n: number) => Promise<void>): Promise<Uint16Array> {
  const mark = new Uint16Array(w0 * h), idx = new Int32Array(w0 * h), L = new Float32Array(w0 * h), bias = new Float32Array(w0 * h), cost = new Float32Array(w0 * h);
  for (let i = 0; i < w0 * h; i++) { idx[i] = i; const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2], a = d[i * 4 + 3] / 255; L[i] = (0.35 * r + 0.5 * g + 0.15 * b) * a + 12 * a; bias[i] = (p ? p[i] * 60 : 0) + (skin && r > 95 && g > 40 && b > 20 && r > g && r > b && r - Math.min(g, b) > 15 && Math.abs(r - g) > 15 ? 400 : 0); }
  let w = w0;
  const seam = new Int32Array(h);
  for (let k = 0; k < n; k++) {
    // forward energy: cost of the new edges a removal would create
    for (let y = 0; y < h; y++) {
      const o = y * w0, u = o - w0;
      for (let x = 0; x < w; x++) {
        const l = x ? L[o + x - 1] : L[o + x], r = x < w - 1 ? L[o + x + 1] : L[o + x], cu = Math.abs(r - l), up = y ? L[u + x] : 0;
        if (!y) { cost[o + x] = cu + bias[o + x]; continue; }
        let m = cost[u + x] + cu;
        if (x) { const v = cost[u + x - 1] + cu + Math.abs(up - l); if (v < m) m = v; }
        if (x < w - 1) { const v = cost[u + x + 1] + cu + Math.abs(up - r); if (v < m) m = v; }
        cost[o + x] = m + bias[o + x];
      }
    }
    let x = 0, bv = Infinity;
    for (let i = 0; i < w; i++) if (cost[(h - 1) * w0 + i] < bv) { bv = cost[(h - 1) * w0 + i]; x = i; }
    for (let y = h - 1; y >= 0; y--) {
      seam[y] = x;
      if (!y) break;
      const o = y * w0, u = o - w0, l = x ? L[o + x - 1] : L[o + x], r = x < w - 1 ? L[o + x + 1] : L[o + x], up = L[u + x];
      let bx = x, m = cost[u + x];
      if (x && cost[u + x - 1] + Math.abs(up - l) < m) { m = cost[u + x - 1] + Math.abs(up - l); bx = x - 1; }
      if (x < w - 1 && cost[u + x + 1] + Math.abs(up - r) < m) bx = x + 1;
      x = bx;
    }
    for (let y = 0; y < h; y++) { const o = y * w0, s = o + seam[y]; mark[idx[s]] = k + 1; L.copyWithin(s, s + 1, o + w); bias.copyWithin(s, s + 1, o + w); idx.copyWithin(s, s + 1, o + w); }
    w--;
    if (k % 12 === 11 || k === n - 1) await step((k % 12) + 1);
  }
  return mark;
}
