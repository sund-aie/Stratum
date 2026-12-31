/** Separable blurs and other neighbourhood primitives on contiguous buffers. */
import type { Buf } from './tiles';

/** Three box passes approximate a Gaussian of the given sigma in time independent of the radius. */
function boxes(sigma: number): number[] {
  const n = 3, ideal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let lo = Math.floor(ideal);
  if (!(lo & 1)) lo--;
  const m = Math.round((12 * sigma * sigma - n * lo * lo - 4 * n * lo - 3 * n) / (-4 * lo - 4));
  return [0, 1, 2].map((i) => ((i < m ? lo : lo + 2) - 1) / 2);
}
/** Box blur of one float plane along x (step 1) or y (step w), edges clamped. */
function boxPass(s: Float32Array, d: Float32Array, lines: number, len: number, step: number, stride: number, r: number): void {
  const k = 1 / (2 * r + 1);
  for (let l = 0; l < lines; l++) {
    const o = l * stride, first = s[o], last = s[o + (len - 1) * step];
    let sum = first * (r + 1);
    for (let i = 0; i < r; i++) sum += s[o + Math.min(i, len - 1) * step];
    for (let i = 0; i < len; i++) {
      sum += i + r < len ? s[o + (i + r) * step] : last;
      sum -= i - r - 1 >= 0 ? s[o + (i - r - 1) * step] : first;
      d[o + i * step] = sum * k;
    }
  }
}
/** In-place Gaussian blur of a float plane. */
export function gaussF(p: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma < 0.3) return p;
  if (sigma < 2) return kernelF(p, w, h, sigma);
  let a: Float32Array = p, b: Float32Array = new Float32Array(p.length);
  for (const r of boxes(sigma)) {
    boxPass(a, b, h, w, 1, w, r); [a, b] = [b, a];
    boxPass(a, b, w, h, w, 1, r); [a, b] = [b, a];
  }
  if (a !== p) p.set(a);
  return p;
}
/** Exact kernel for small sigmas, where the box approximation is poor. */
function kernelF(p: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const r = Math.max(1, Math.ceil(sigma * 3)), k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) s += k[i + r] = Math.exp((-i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const t = new Float32Array(p.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let i = -r; i <= r; i++) { const q = x + i; v += k[i + r] * p[y * w + (q < 0 ? 0 : q >= w ? w - 1 : q)]; }
    t[y * w + x] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let i = -r; i <= r; i++) { const q = y + i; v += k[i + r] * t[(q < 0 ? 0 : q >= h ? h - 1 : q) * w + x]; }
    p[y * w + x] = v;
  }
  return p;
}
/** Plain box mean with radius r, edges averaged over the pixels that exist. */
export function boxMean(p: Float32Array, w: number, h: number, r: number): Float32Array {
  const t = new Float32Array(p.length), o = new Float32Array(p.length);
  for (let y = 0; y < h; y++) {
    let s = 0, n = 0;
    const q = y * w;
    for (let x = 0; x < Math.min(r, w); x++) { s += p[q + x]; n++; }
    for (let x = 0; x < w; x++) {
      if (x + r < w) { s += p[q + x + r]; n++; }
      if (x - r - 1 >= 0) { s -= p[q + x - r - 1]; n--; }
      t[q + x] = s / n;
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let y = 0; y < Math.min(r, h); y++) { s += t[y * w + x]; n++; }
    for (let y = 0; y < h; y++) {
      if (y + r < h) { s += t[(y + r) * w + x]; n++; }
      if (y - r - 1 >= 0) { s -= t[(y - r - 1) * w + x]; n--; }
      o[y * w + x] = s / n;
    }
  }
  return o;
}
/** Gaussian blur of an RGBA buffer, weighting colour by alpha so transparent pixels do not bleed. */
export function gaussRGBA(d: Buf, w: number, h: number, sx: number, sy = sx): Buf {
  if (sx < 0.3 && sy < 0.3) return d;
  const n = w * h, p = [0, 1, 2, 3].map(() => new Float32Array(n));
  for (let i = 0, j = 0; i < n; i++, j += 4) { const a = d[j + 3] / 255; p[0][i] = d[j] * a; p[1][i] = d[j + 1] * a; p[2][i] = d[j + 2] * a; p[3][i] = d[j + 3]; }
  for (const q of p) gaussF(q, w, h, sx);
  for (let i = 0, j = 0; i < n; i++, j += 4) { const a = p[3][i]; if (a > 0.2) { const k = 255 / a; d[j] = p[0][i] * k; d[j + 1] = p[1][i] * k; d[j + 2] = p[2][i] * k; } d[j + 3] = a + 0.3; }
  return d;
}
/** Gaussian blur of one byte plane. */
export function gaussA(d: Buf, w: number, h: number, sigma: number): Buf {
  if (sigma < 0.3) return d;
  const p = Float32Array.from(d);
  gaussF(p, w, h, sigma);
  for (let i = 0; i < d.length; i++) d[i] = p[i] + 0.3;
  return d;
}

/** Exact squared Euclidean distance to the nearest seed (Felzenszwalb and Huttenlocher). */
export function distSq(seed: (i: number) => boolean, w: number, h: number): Float32Array {
  const INF = 1e20, f = new Float32Array(w * h), m = Math.max(w, h);
  for (let i = 0; i < f.length; i++) f[i] = seed(i) ? 0 : INF;
  const v = new Int32Array(m), z = new Float64Array(m + 1), g = new Float64Array(m);
  const run = (o: number, step: number, n: number) => {
    for (let i = 0; i < n; i++) g[i] = f[o + i * step];
    let k = 0;
    v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s = (g[q] + q * q - (g[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = (g[q] + q * q - (g[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; const e = q - v[k]; f[o + q * step] = e * e + g[v[k]]; }
  };
  for (let x = 0; x < w; x++) run(x, w, h);
  for (let y = 0; y < h; y++) run(y * w, 1, w);
  return f;
}
/** Grow (r > 0) or shrink (r < 0) a coverage mask by a Euclidean radius, keeping an antialiased edge. */
export function dilate(m: Buf, w: number, h: number, r: number): Buf {
  if (!r) return m;
  const out = new Uint8ClampedArray(m.length), on = r > 0;
  const d = distSq((i) => (on ? m[i] >= 128 : m[i] < 128), w, h), R = Math.abs(r);
  for (let i = 0; i < out.length; i++) {
    const e = Math.sqrt(d[i]);
    // distance runs between pixel centres, so a pixel at exactly R is still fully covered
    const c = Math.max(0, Math.min(1, R - e + 1));
    out[i] = on ? Math.max(m[i], c * 255) : Math.min(m[i], 255 - c * 255);
  }
  return out;
}

/** Guided-filter coefficients: base(x) = a(x) * I(x) + b(x) is an edge-preserving smoothing of I. */
export function guided(I: Float32Array, w: number, h: number, r: number, eps: number): { a: Float32Array; b: Float32Array } {
  const n = I.length, II = new Float32Array(n);
  for (let i = 0; i < n; i++) II[i] = I[i] * I[i];
  const m = boxMean(I, w, h, r), mm = boxMean(II, w, h, r), a = new Float32Array(n), b = new Float32Array(n);
  for (let i = 0; i < n; i++) { const v = mm[i] - m[i] * m[i]; a[i] = v / (v + eps); b[i] = m[i] * (1 - a[i]); }
  return { a: boxMean(a, w, h, r), b: boxMean(b, w, h, r) };
}
/** Guided filter of p steered by the grey guide I (used to snap masks to image edges). */
export function guidedMask(I: Float32Array, p: Float32Array, w: number, h: number, r: number, eps: number): Float32Array {
  const n = I.length, Ip = new Float32Array(n), II = new Float32Array(n);
  for (let i = 0; i < n; i++) { Ip[i] = I[i] * p[i]; II[i] = I[i] * I[i]; }
  const mI = boxMean(I, w, h, r), mp = boxMean(p, w, h, r), mIp = boxMean(Ip, w, h, r), mII = boxMean(II, w, h, r);
  const a = new Float32Array(n), b = new Float32Array(n);
  for (let i = 0; i < n; i++) { a[i] = (mIp[i] - mI[i] * mp[i]) / (mII[i] - mI[i] * mI[i] + eps); b[i] = mp[i] - a[i] * mI[i]; }
  const A = boxMean(a, w, h, r), B = boxMean(b, w, h, r), o = new Float32Array(n);
  for (let i = 0; i < n; i++) o[i] = A[i] * I[i] + B[i];
  return o;
}
