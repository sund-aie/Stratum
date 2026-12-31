/** Selection masks: building, combining, refining, and the smart selectors (wand, live wire, graph cut). */
import type { SubPath } from '../model/types';
import { gaussA, dilate, distSq, guidedMask, boxMean } from './blur';
import { pathCover } from './composite';
import { inter, outset, union, type Pt, type Rect } from './geom';
import { kmeans } from './trace';
import { TS, Tiled, TiledEdit, tkey, tkx, tky, type Buf } from './tiles';
import { subsBounds } from './path';

export type SelMode = 'new' | 'add' | 'sub' | 'int';
const FULL = new Uint8ClampedArray(TS * TS).fill(255);

/* ---- building ---------------------------------------------------------- */
/** Whole-pixel rectangle. Interior tiles share one buffer, so Select All costs nothing. */
export function rectMask(r: Rect | null): Tiled {
  if (!r || r.w <= 0 || r.h <= 0) return Tiled.NONE;
  const m = new Map<number, Buf>(), x1 = r.x + r.w, y1 = r.y + r.h;
  for (let ty = r.y >> 8; ty <= (y1 - 1) >> 8; ty++) for (let tx = r.x >> 8; tx <= (x1 - 1) >> 8; tx++) {
    const ox = tx * TS, oy = ty * TS;
    if (ox >= r.x && oy >= r.y && ox + TS <= x1 && oy + TS <= y1) { m.set(tkey(tx, ty), FULL); continue; }
    const t = new Uint8ClampedArray(TS * TS), a = Math.max(0, r.x - ox), b = Math.min(TS, x1 - ox);
    for (let y = Math.max(0, r.y - oy); y < Math.min(TS, y1 - oy); y++) t.fill(255, y * TS + a, y * TS + b);
    m.set(tkey(tx, ty), t);
  }
  return new Tiled(1, m);
}
export function pathMask(subs: readonly SubPath[], clip: Rect | null, aa = true, rule: CanvasFillRule = 'evenodd'): Tiled {
  const b = subsBounds(subs), r = b && (clip ? inter(outset(b), clip) : outset(b)), e = Tiled.NONE.edit(), S = 1024;
  if (!r) return Tiled.NONE;
  for (let y = r.y; y < r.y + r.h; y += S) for (let x = r.x; x < r.x + r.w; x += S) { const w = Math.min(S, r.x + r.w - x), h = Math.min(S, r.y + r.h - y); e.write(x, y, w, h, pathCover(subs, 0, x, y, w, h, aa, rule)); }
  return e.flush();
}
/** Per-tile combination of two masks. */
export function zip(a: Tiled, b: Tiled, f: (a: number, b: number) => number): Tiled {
  const m = new Map<number, Buf>(), fill = Math.round(f(a.fill, b.fill));
  for (const k of new Set([...a.tiles.keys(), ...b.tiles.keys()])) {
    const p = a.tiles.get(k), q = b.tiles.get(k);
    if ((!p || p === FULL) && (!q || q === FULL)) { const v = f(p ? 255 : a.fill, q ? 255 : b.fill); if (v === fill) continue; if (v === 255) { m.set(k, FULL); continue; } }
    const o = new Uint8ClampedArray(TS * TS);
    let any = false;
    for (let i = 0; i < o.length; i++) { o[i] = f(p ? p[i] : a.fill, q ? q[i] : b.fill); if (o[i] !== fill) any = true; }
    if (any) m.set(k, o);
  }
  return new Tiled(1, m, fill);
}
export const combine = (a: Tiled | null, b: Tiled, mode: SelMode): Tiled | null => {
  const r = mode === 'new' ? b : mode === 'add' ? (a ? zip(a, b, Math.max) : b) : mode === 'sub' ? (a ? zip(a, b, (p, q) => Math.min(p, 255 - q)) : null) : a ? zip(a, b, Math.min) : null;
  return r && (r.fill || r.bounds()) ? r : null;
};
export const invertSel = (a: Tiled | null, r: Rect): Tiled | null => combine(rectMask(r), a ?? Tiled.NONE, 'sub');
/** Run a filter over the mask's bounds plus a margin. */
function over(m: Tiled, clip: Rect, pad: number, f: (d: Buf, w: number, h: number, x: number, y: number) => Buf): Tiled {
  const b = m.fill ? clip : m.bounds();
  if (!b) return m;
  const r = { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad }, q = inter(r, clip), d = f(m.read(r.x, r.y, r.w, r.h), r.w, r.h, r.x, r.y);
  return q ? Tiled.from(1, r.x, r.y, r.w, r.h, d).cropped(q) : Tiled.NONE;
}
export const feather = (m: Tiled, r: number, clip: Rect): Tiled => (r <= 0.2 ? m : over(m, clip, Math.ceil(r * 3) + 1, (d, w, h) => gaussA(d, w, h, r)));
/** Grow or shrink. At the canvas edge the mask is treated as continuing, unless atEdge is set. */
export const expandSel = (m: Tiled, r: number, clip: Rect): Tiled => over(m, clip, Math.max(2, Math.ceil(Math.abs(r)) + 2), (d, w, h, x, y) => { if (r < 0) edgeFill(d, w, h, x, y, clip); return dilate(d, w, h, r); });
function edgeFill(d: Buf, w: number, h: number, x: number, y: number, c: Rect): void { for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const X = x + i, Y = y + j; if (X < c.x || Y < c.y || X >= c.x + c.w || Y >= c.y + c.h) d[j * w + i] = d[(Math.min(c.y + c.h - 1, Math.max(c.y, Y)) - y) * w + Math.min(c.x + c.w - 1, Math.max(c.x, X)) - x]; } }
export const borderSel = (m: Tiled, r: number, clip: Rect): Tiled => over(m, clip, r + 3, (d, w, h) => { const o = distSq((i) => d[i] >= 128, w, h), n = distSq((i) => d[i] < 128, w, h), q = new Uint8ClampedArray(d.length), k = r / 2; for (let i = 0; i < q.length; i++) { const e = Math.sqrt(d[i] >= 128 ? n[i] : o[i]) - 0.5; q[i] = 255 * Math.max(0, Math.min(1, 1 - (e / Math.max(0.5, k)) * 0.98)); } return q; });
/** Median-like smoothing of the outline. */
export const smoothSel = (m: Tiled, r: number, clip: Rect): Tiled => over(m, clip, r + 2, (d, w, h, x, y) => { edgeFill(d, w, h, x, y, clip); const p = Float32Array.from(d, (v) => v / 255), q = boxMean(p, w, h, Math.max(1, Math.round(r))), o = new Uint8ClampedArray(d.length), k = Math.max(4, r * 1.2); for (let i = 0; i < o.length; i++) o[i] = 255 * Math.max(0, Math.min(1, (q[i] - 0.5) * k + 0.5)); return o; });

/* ---- wand and colour range --------------------------------------------- */
export interface Pixels { d: Buf; x: number; y: number; w: number; h: number }
/** Average colour around a point; size 1 samples one pixel. */
export function sampleAvg(p: Pixels, x: number, y: number, size: number): [number, number, number, number] {
  const r = (size - 1) >> 1, o = [0, 0, 0, 0]; let n = 0;
  for (let j = y - r; j <= y + r; j++) for (let i = x - r; i <= x + r; i++) { const a = i - p.x, b = j - p.y; if (a < 0 || b < 0 || a >= p.w || b >= p.h) continue; const k = (b * p.w + a) * 4, al = p.d[k + 3]; o[0] += p.d[k] * al; o[1] += p.d[k + 1] * al; o[2] += p.d[k + 2] * al; o[3] += al; n++; }
  return o[3] ? [o[0] / o[3], o[1] / o[3], o[2] / o[3], o[3] / Math.max(1, n)] : [0, 0, 0, 0];
}
/** Pixels similar to the seed colour, connected to it unless contiguous is off. */
export function wandMask(p: Pixels, sx: number, sy: number, tol: number, contiguous: boolean, aa: boolean, size = 1): Buf {
  const { d, w, h } = p, n = w * h, o = new Uint8ClampedArray(n), x0 = sx - p.x, y0 = sy - p.y;
  if (x0 < 0 || y0 < 0 || x0 >= w || y0 >= h) return o;
  const [r, g, b, a] = sampleAvg(p, sx, sy, size), clear = a < 1;
  const ok = (i: number) => { const k = i * 4, al = d[k + 3]; if (clear) return al <= tol; return Math.abs(d[k] - r) <= tol && Math.abs(d[k + 1] - g) <= tol && Math.abs(d[k + 2] - b) <= tol && Math.abs(al - a) <= tol; };
  if (!contiguous) { for (let i = 0; i < n; i++) if (ok(i)) o[i] = 255; } else flood(w, h, x0, y0, ok, o);
  return aa ? softEdge(o, w, h) : o;
}
/** Scan-line fill. */
export function flood(w: number, h: number, x: number, y: number, ok: (i: number) => boolean, o: Buf): void {
  const st = [y * w + x];
  while (st.length) {
    const i = st.pop()!;
    if (o[i] || !ok(i)) continue;
    const row = Math.floor(i / w) * w;
    let a = i, b = i;
    while (a > row && !o[a - 1] && ok(a - 1)) a--;
    while (b < row + w - 1 && !o[b + 1] && ok(b + 1)) b++;
    for (let k = a; k <= b; k++) o[k] = 255;
    for (const dy of [-w, w]) { if (row + dy < 0 || row + dy >= w * h) continue; let run = false; for (let k = a + dy; k <= b + dy; k++) { const q = !o[k] && ok(k); if (q && !run) st.push(k); run = q; } }
  }
}
function softEdge(o: Buf, w: number, h: number): Buf {
  const r = o.slice();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, v = o[i], xa = x ? i - 1 : i, xb = x < w - 1 ? i + 1 : i, ya = y ? i - w : i, yb = y < h - 1 ? i + w : i;
    if (o[xa] === v && o[xb] === v && o[ya] === v && o[yb] === v) continue;
    const s = o[xa] + o[xb] + o[ya] + o[yb] + (y && x ? o[ya - (x ? 1 : 0)] : v) + (y && x < w - 1 ? o[ya + 1] : v) + (y < h - 1 && x ? o[yb - 1] : v) + (y < h - 1 && x < w - 1 ? o[yb + 1] : v);
    r[i] = v ? Math.max(150, (s + v * 4) / 12) : Math.min(105, (s / 8) * 0.55);
  }
  return r;
}
/** Colour Range: fuzzy membership by distance to the sampled colours. */
export function colorRange(p: Pixels, add: readonly number[][], sub: readonly number[][], fuzz: number, range: number, at: Pt | null): Buf {
  const o = new Uint8ClampedArray(p.w * p.h), f = Math.max(1, fuzz) * 1.6, near = (c: readonly number[], k: number) => { const d = Math.sqrt(((p.d[k] - c[0]) ** 2 + (p.d[k + 1] - c[1]) ** 2 * 1.4 + (p.d[k + 2] - c[2]) ** 2) / 3.4) * 1.732; return Math.max(0, Math.min(1, 1.25 - d / f)); }, R = range >= 100 || !at ? 0 : (Math.hypot(p.w, p.h) * range) / 100;
  for (let i = 0, k = 0; i < o.length; i++, k += 4) { if (!p.d[k + 3]) continue; let m = 0; for (const c of add) m = Math.max(m, near(c, k)); for (const c of sub) m = Math.min(m, 1 - near(c, k)); if (R && at) { const e = Math.hypot((i % p.w) + p.x - at.x, Math.floor(i / p.w) + p.y - at.y) / R; m *= Math.max(0, Math.min(1, 2 - 2 * e)); } o[i] = m * p.d[k + 3]; }
  return o;
}

/* ---- live wire (Magnetic Lasso) ---------------------------------------- */
/** Edge strength per pixel, 0..1, from colour gradients. */
export function edgeMap(p: Pixels): Float32Array {
  const { d, w, h } = p, n = w * h, e = new Float32Array(n), ch = [0, 1, 2].map((c) => { const f = new Float32Array(n); for (let i = 0; i < n; i++) f[i] = d[i * 4 + c] * (d[i * 4 + 3] / 255) / 255; return f; });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const a = y ? -w : 0, b = y < h - 1 ? w : 0, l = x ? -1 : 0, r = x < w - 1 ? 1 : 0, i = y * w + x;
    let m = 0;
    for (const f of ch) { const gx = f[i + a + r] + 2 * f[i + r] + f[i + b + r] - f[i + a + l] - 2 * f[i + l] - f[i + b + l], gy = f[i + b + l] + 2 * f[i + b] + f[i + b + r] - f[i + a + l] - 2 * f[i + a] - f[i + a + r]; m = Math.max(m, gx * gx + gy * gy); }
    e[i] = Math.min(1, Math.sqrt(m) / 4);
  }
  return e;
}
/** Shortest path along strong edges between two pixels, staying inside the corridor (0 = blocked). Returns pixel centres. */
export function liveWire(e: Float32Array, w: number, h: number, a: Pt, b: Pt, corridor: Uint8Array | null): Pt[] {
  const n = w * h, s = Math.round(a.y) * w + Math.round(a.x), t = Math.round(b.y) * w + Math.round(b.x);
  if (s < 0 || t < 0 || s >= n || t >= n) return [a, b];
  const D = new Float32Array(n).fill(Infinity), P = new Int32Array(n).fill(-1), done = new Uint8Array(n), heap = new Heap();
  D[s] = 0; heap.push(0, s);
  const cost = (i: number) => { const g = 1 - e[i]; return 0.012 + g * g * g; };
  while (heap.n) {
    const i = heap.pop();
    if (done[i]) continue;
    done[i] = 1;
    if (i === t) break;
    const x = i % w, y = (i / w) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if ((!dx && !dy) || x + dx < 0 || y + dy < 0 || x + dx >= w || y + dy >= h) continue;
      const j = i + dy * w + dx;
      if (done[j] || (corridor && !corridor[j] && j !== t)) continue;
      const c = D[i] + cost(j) * (dx && dy ? 1.4142 : 1);
      if (c < D[j]) { D[j] = c; P[j] = i; heap.push(c, j); }
    }
  }
  if (P[t] < 0 && t !== s) return [a, b];
  const o: Pt[] = [];
  for (let i = t; i >= 0; i = P[i]) o.push({ x: i % w, y: (i / w) | 0 });
  return o.reverse();
}
class Heap {
  private k: number[] = []; private v: number[] = [];
  get n(): number { return this.k.length; }
  push(k: number, v: number): void { const { k: K, v: V } = this; let i = K.length; K.push(k); V.push(v); while (i) { const p = (i - 1) >> 1; if (K[p] <= k) break; K[i] = K[p]; V[i] = V[p]; i = p; } K[i] = k; V[i] = v; }
  pop(): number { const { k: K, v: V } = this, r = V[0], k = K.pop()!, v = V.pop()!, n = K.length; if (n) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && K[c + 1] < K[c]) c++; if (K[c] >= k) break; K[i] = K[c]; V[i] = V[c]; i = c; } K[i] = k; V[i] = v; } return r; }
}

/* ---- graph cut --------------------------------------------------------- */
/**
 * Minimum cut on a 4-connected grid (Boykov-Kolmogorov). src and snk are terminal capacities; right and down are the
 * smoothness weights to the next pixel. Returns 1 for pixels on the source side.
 */
export function gridCut(w: number, h: number, src: Float32Array, snk: Float32Array, right: Float32Array, down: Float32Array): Uint8Array {
  const n = w * h, tr = new Float32Array(n), cap = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)], OFF = [1, -1, w, -w], REV = [1, 0, 3, 2];
  for (let i = 0; i < n; i++) { tr[i] = src[i] - snk[i]; const x = i % w; if (x < w - 1) { cap[0][i] = right[i]; cap[1][i + 1] = right[i]; } if (i + w < n) { cap[2][i] = down[i]; cap[3][i + w] = down[i]; } }
  const NONE = 255, TERM = 4, ORPH = 5, par = new Uint8Array(n).fill(NONE), side = new Uint8Array(n), ts = new Int32Array(n), dist = new Int32Array(n), act = new Int32Array(n + 1), inq = new Uint8Array(n);
  let qh = 0, qt = 0, time = 0;
  const put = (i: number) => { if (inq[i]) return; inq[i] = 1; act[qt] = i; qt = qt === n ? 0 : qt + 1; };
  for (let i = 0; i < n; i++) if (tr[i] !== 0) { side[i] = tr[i] > 0 ? 1 : 2; par[i] = TERM; dist[i] = 1; put(i); }
  const valid = (i: number, d: number) => { const x = i % w; return d === 0 ? x < w - 1 : d === 1 ? x > 0 : d === 2 ? i + w < n : i >= w; };
  const orphans: number[] = [];
  let cur = -1;
  for (;;) {
    let i = cur;
    if (i < 0 || par[i] === NONE) { i = -1; while (qh !== qt) { const q = act[qh]; qh = qh === n ? 0 : qh + 1; inq[q] = 0; if (par[q] !== NONE) { i = q; break; } } if (i < 0) break; }
    cur = -1;
    // grow
    let a = -1, ad = 0;
    const S = side[i] === 1;
    for (let d = 0; d < 4; d++) {
      if (!valid(i, d)) continue;
      const j = i + OFF[d], c = S ? cap[d][i] : cap[REV[d]][j];
      if (c <= 0) continue;
      if (par[j] === NONE) { side[j] = side[i]; par[j] = REV[d]; ts[j] = ts[i]; dist[j] = dist[i] + 1; put(j); }
      else if (side[j] !== side[i]) { a = i; ad = d; break; }
      else if (ts[j] <= ts[i] && dist[j] > dist[i]) { par[j] = REV[d]; ts[j] = ts[i]; dist[j] = dist[i] + 1; }
    }
    time++;
    if (a < 0) continue;
    cur = i;
    // augment along source tree -> edge -> sink tree
    const u = S ? a : a + OFF[ad], ud = S ? ad : REV[ad], v = u + OFF[ud];
    let f = cap[ud][u];
    for (let k = u; ; ) { const p = par[k]; if (p === TERM) { f = Math.min(f, tr[k]); break; } const q = k + OFF[p]; f = Math.min(f, cap[REV[p]][q]); k = q; }
    for (let k = v; ; ) { const p = par[k]; if (p === TERM) { f = Math.min(f, -tr[k]); break; } f = Math.min(f, cap[p][k]); k += OFF[p]; }
    cap[ud][u] -= f; cap[REV[ud]][v] += f;
    for (let k = u; ; ) { const p = par[k]; if (p === TERM) { tr[k] -= f; if (tr[k] <= 1e-7) { tr[k] = 0; par[k] = ORPH; orphans.push(k); } break; } const q = k + OFF[p]; cap[p][k] += f; cap[REV[p]][q] -= f; if (cap[REV[p]][q] <= 1e-7) { cap[REV[p]][q] = 0; par[k] = ORPH; orphans.push(k); } k = q; }
    for (let k = v; ; ) { const p = par[k]; if (p === TERM) { tr[k] += f; if (tr[k] >= -1e-7) { tr[k] = 0; par[k] = ORPH; orphans.push(k); } break; } const q = k + OFF[p]; cap[REV[p]][q] += f; cap[p][k] -= f; if (cap[p][k] <= 1e-7) { cap[p][k] = 0; par[k] = ORPH; orphans.push(k); } k = q; }
    // adopt
    while (orphans.length) {
      const o = orphans.pop()!, s = side[o] === 1;
      let best = NONE, bd = 1e9;
      for (let d = 0; d < 4; d++) {
        if (!valid(o, d)) continue;
        const j = o + OFF[d];
        if (side[j] !== side[o] || par[j] === NONE || par[j] === ORPH) continue;
        if ((s ? cap[REV[d]][j] : cap[d][o]) <= 0) continue;
        // walk to the root to make sure this branch is still attached
        let k = j, dd = 0;
        for (;;) { if (ts[k] === time) { dd += dist[k]; break; } const p = par[k]; dd++; if (p === TERM) { ts[k] = time; dist[k] = 1; break; } if (p === ORPH || p === NONE) { dd = 1e9; break; } k += OFF[p]; }
        if (dd < 1e9) { if (dd < bd) { bd = dd; best = d; } for (k = j; ts[k] !== time; k += OFF[par[k]]) { ts[k] = time; dist[k] = dd--; } }
      }
      if (best !== NONE) { par[o] = best; ts[o] = time; dist[o] = bd + 1; continue; }
      par[o] = NONE; ts[o] = 0;
      for (let d = 0; d < 4; d++) {
        if (!valid(o, d)) continue;
        const j = o + OFF[d];
        if (side[j] !== side[o] || par[j] === NONE) continue;
        if ((s ? cap[REV[d]][j] : cap[d][o]) > 0) put(j);
        if (par[j] !== TERM && par[j] !== ORPH && j + OFF[par[j]] === o) { par[j] = ORPH; orphans.push(j); }
      }
      side[o] = 0;
    }
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = side[i] === 1 && par[i] !== NONE ? 1 : 0;
  return out;
}

/* ---- colour models ----------------------------------------------------- */
interface Gmm { k: number; c: { m: number[]; iv: number[]; lw: number }[] }
/** Mixture of Gaussians over Lab-like colour planes. */
function fitGmm(ch: readonly Float32Array[], idx: Int32Array, k: number, seed: Gmm | null): Gmm {
  const n = idx.length, lab = new Uint8Array(n);
  if (!seed) { const q = ch.map((c) => Float32Array.from(idx, (i) => c[i])); lab.set(kmeans(q, n, k, 5).lab); }
  else for (let i = 0; i < n; i++) { let b = 0, bv = Infinity; for (let j = 0; j < seed.c.length; j++) { const v = term(seed.c[j], ch, idx[i]); if (v < bv) { bv = v; b = j; } } lab[i] = b; }
  const c: Gmm['c'] = [];
  for (let j = 0; j < k; j++) {
    let N = 0; const m = [0, 0, 0], s = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < n; i++) if (lab[i] === j) { N++; for (let t = 0; t < 3; t++) m[t] += ch[t][idx[i]]; }
    if (N < 3) continue;
    for (let t = 0; t < 3; t++) m[t] /= N;
    for (let i = 0; i < n; i++) if (lab[i] === j) { const a = ch[0][idx[i]] - m[0], b = ch[1][idx[i]] - m[1], d = ch[2][idx[i]] - m[2]; s[0] += a * a; s[1] += a * b; s[2] += a * d; s[3] += b * b; s[4] += b * d; s[5] += d * d; }
    for (let t = 0; t < 6; t++) s[t] /= N;
    s[0] += 6; s[3] += 6; s[5] += 6;
    const [A, B, C, D, E, F] = s, det = A * (D * F - E * E) - B * (B * F - C * E) + C * (B * E - C * D);
    c.push({ m, iv: [D * F - E * E, C * E - B * F, B * E - C * D, A * F - C * C, B * C - A * E, A * D - B * B].map((v) => v / det), lw: -Math.log(N / n) + 0.5 * Math.log(det) });
  }
  return { k: c.length, c };
}
const term = (g: Gmm['c'][number], ch: readonly Float32Array[], i: number): number => { const a = ch[0][i] - g.m[0], b = ch[1][i] - g.m[1], c = ch[2][i] - g.m[2], v = g.iv; return g.lw + 0.5 * (a * (v[0] * a + v[1] * b + v[2] * c) + b * (v[1] * a + v[3] * b + v[4] * c) + c * (v[2] * a + v[4] * b + v[5] * c)); };
const energy = (g: Gmm, ch: readonly Float32Array[], i: number): number => { let s = 0, mn = Infinity; const t: number[] = []; for (const c of g.c) { const v = term(c, ch, i); t.push(v); mn = Math.min(mn, v); } for (const v of t) s += Math.exp(mn - v); return mn - Math.log(s || 1); };
/** Opponent colour planes: brightness is compared less strictly than hue. */
export function planes(d: Buf, n: number): Float32Array[] { const L = new Float32Array(n), a = new Float32Array(n), b = new Float32Array(n); for (let i = 0, k = 0; i < n; i++, k += 4) { const r = d[k], g = d[k + 1], q = d[k + 2]; L[i] = 0.55 * (0.299 * r + 0.587 * g + 0.114 * q); a[i] = (r - g) * 0.72; b[i] = (0.5 * (r + g) - q) * 0.6; } return [L, a, b]; }
function smoothness(ch: readonly Float32Array[], w: number, h: number, lambda: number): { r: Float32Array; d: Float32Array } {
  const n = w * h, r = new Float32Array(n), d = new Float32Array(n), q = (i: number, j: number) => (ch[0][i] - ch[0][j]) ** 2 * 3 + (ch[1][i] - ch[1][j]) ** 2 + (ch[2][i] - ch[2][j]) ** 2;
  let s = 0, c = 0;
  for (let i = 0; i < n; i++) { if (i % w < w - 1) { r[i] = q(i, i + 1); s += r[i]; c++; } if (i + w < n) { d[i] = q(i, i + w); s += d[i]; c++; } }
  const beta = 1 / Math.max(1, (2 * s) / Math.max(1, c));
  for (let i = 0; i < n; i++) { r[i] = i % w < w - 1 ? lambda * Math.exp(-beta * r[i]) + 0.2 : 0; d[i] = i + w < n ? lambda * Math.exp(-beta * d[i]) + 0.2 : 0; }
  return { r, d };
}
/**
 * GrabCut. hint: 0 = certainly outside, 1 = certainly inside, 2 = probably outside, 3 = probably inside.
 * Alternates colour models and minimum cuts until the labels settle.
 */
export function grabCut(d: Buf, w: number, h: number, hint: Uint8Array, iters = 4, lambda = 46): Uint8Array {
  const n = w * h, ch = planes(d, n), sm = smoothness(ch, w, h, lambda), lab = Uint8Array.from(hint, (v) => v & 1), src = new Float32Array(n), snk = new Float32Array(n);
  let F: Gmm | null = null, B: Gmm | null = null;
  for (let it = 0; it < iters; it++) {
    const f: number[] = [], b: number[] = [];
    for (let i = 0; i < n; i++) (lab[i] ? f : b).push(i);
    if (f.length < 12 || b.length < 12) break;
    const cut = (a: number[]) => { const m = 24000; if (a.length <= m) return Int32Array.from(a); const s = a.length / m; return Int32Array.from({ length: m }, (_, i) => a[Math.floor(i * s)]); };
    F = fitGmm(ch, cut(f), 5, F?.k === 5 ? F : null); B = fitGmm(ch, cut(b), 5, B?.k === 5 ? B : null);
    for (let i = 0; i < n; i++) { if (hint[i] === 1) { src[i] = 1e4; snk[i] = 0; } else if (hint[i] === 0) { src[i] = 0; snk[i] = 1e4; } else { const e = energy(B, ch, i) - energy(F, ch, i); src[i] = e > 0 ? e : 0; snk[i] = e < 0 ? -e : 0; } }
    const o = gridCut(w, h, src, snk, sm.r, sm.d);
    let diff = 0;
    for (let i = 0; i < n; i++) if (o[i] !== lab[i]) diff++;
    lab.set(o);
    if (diff < n * 0.001) break;
  }
  return lab;
}
/**
 * One step of paint selection. seeds are pixels under the brush; keep is the selection so far. Colour models come from
 * the seeds and from what lies far outside, so the region jumps to the edges of whatever is being painted over.
 */
export function paintSelect(d: Buf, w: number, h: number, seeds: Uint8Array, keep: Uint8Array, block: Uint8Array | null, reach: number, lambda = 38): Uint8Array {
  const n = w * h, ch = planes(d, n), sm = smoothness(ch, w, h, lambda), f: number[] = [], b: number[] = [];
  const far = distSq((i) => !!seeds[i], w, h);
  for (let i = 0; i < n; i++) { if (seeds[i]) f.push(i); else if (!keep[i] && far[i] > reach * reach * 0.35) b.push(i); }
  if (!f.length) return keep.slice();
  const thin = (a: number[], m: number) => (a.length <= m ? Int32Array.from(a) : Int32Array.from({ length: m }, (_, i) => a[Math.floor((i * a.length) / m)]));
  if (b.length < 20) for (let i = 0; i < n; i++) if (!seeds[i] && !keep[i]) b.push(i);
  if (b.length < 20) return Uint8Array.from(keep, (v, i) => v | seeds[i]);
  const F = fitGmm(ch, thin(f, 6000), Math.min(4, Math.max(1, f.length >> 5)), null), B = fitGmm(ch, thin(b, 12000), 6, null), src = new Float32Array(n), snk = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (block?.[i]) { snk[i] = 1e4; continue; }
    if (seeds[i] || keep[i]) { src[i] = seeds[i] ? 1e4 : 60; continue; }
    // reluctance grows with distance from the brush, which keeps the selection local
    const q = Math.sqrt(far[i]) / reach, e = energy(B, ch, i) - energy(F, ch, i) - Math.max(0, q - 0.4) * 5;
    if (q > 2.2) { snk[i] = 40; continue; }
    src[i] = e > 0 ? Math.min(30, e) : 0; snk[i] = e < 0 ? Math.min(30, -e) : 0;
  }
  const o = gridCut(w, h, src, snk, sm.r, sm.d);
  return connected(o, w, h, (i) => !!seeds[i] || !!keep[i]);
}
/** Keep only regions touching a seed, and fill pinholes. */
export function connected(o: Uint8Array, w: number, h: number, seed: (i: number) => boolean): Uint8Array {
  const n = w * h, r = new Uint8Array(n), st: number[] = [];
  for (let i = 0; i < n; i++) if (o[i] && seed(i) && !r[i]) { r[i] = 1; st.push(i); while (st.length) { const k = st.pop()!, x = k % w; for (const j of [x ? k - 1 : -1, x < w - 1 ? k + 1 : -1, k - w, k + w]) if (j >= 0 && j < n && o[j] && !r[j]) { r[j] = 1; st.push(j); } } }
  return fillHoles(r, w, h, Math.max(12, n * 0.0004));
}
export function fillHoles(o: Uint8Array, w: number, h: number, max: number): Uint8Array {
  const n = w * h, seen = new Uint8Array(n), st: number[] = [];
  for (let s = 0; s < n; s++) { if (o[s] || seen[s]) continue; const reg = [s]; let edge = false; seen[s] = 1; st.push(s); while (st.length) { const k = st.pop()!, x = k % w; if (!x || x === w - 1 || k < w || k + w >= n) edge = true; for (const j of [x ? k - 1 : -1, x < w - 1 ? k + 1 : -1, k - w, k + w]) if (j >= 0 && j < n && !o[j] && !seen[j]) { seen[j] = 1; reg.push(j); st.push(j); } } if (!edge && reg.length <= max) for (const k of reg) o[k] = 1; }
  return o;
}
/** Turn a coarse binary mask into a soft, edge-aligned full-size mask with a guided filter over the image. */
export function refineUp(lab: ArrayLike<number>, lw: number, lh: number, k: number, img: Buf, w: number, h: number, r: number, eps = 1e-4): Buf {
  const p = new Float32Array(w * h), I = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const u = Math.max(0, Math.min(lw - 1.001, (x + 0.5) / k - 0.5)), v = Math.max(0, Math.min(lh - 1.001, (y + 0.5) / k - 0.5)), i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, q = j * lw + i, i1 = lw > 1 ? 1 : 0, j1 = lh > 1 ? lw : 0;
    p[y * w + x] = (lab[q] * (1 - a) + lab[q + i1] * a) * (1 - b) + (lab[q + j1] * (1 - a) + lab[q + j1 + i1] * a) * b;
    const t = (y * w + x) * 4; I[y * w + x] = (0.4 * img[t] + 0.45 * img[t + 1] + 0.15 * img[t + 2]) / 255;
  }
  const g = guidedMask(I, p, w, h, Math.max(1, r), eps), o = new Uint8ClampedArray(w * h);
  // steepen: matte values in the middle belong to a thin edge, not a wide haze
  for (let i = 0; i < o.length; i++) o[i] = 255 * Math.max(0, Math.min(1, (g[i] - 0.5) * 2.4 + 0.5));
  return o;
}
/** Rough picture of what stands out from the borders, used by the local Select Subject. Values 0..1. */
export function saliency(d: Buf, w: number, h: number): Float32Array {
  const n = w * h, ch = planes(d, n), idx: number[] = [], m = Math.max(1, Math.round(Math.min(w, h) * 0.05));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < m || x >= w - m || y < m) idx.push(y * w + x);
  const B = fitGmm(ch, Int32Array.from(idx), 6, null), o = new Float32Array(n), mean = boxMean(ch[0], w, h, Math.max(2, m)), sharp = new Float32Array(n);
  for (let i = 0; i < n; i++) sharp[i] = Math.abs(ch[0][i] - mean[i]);
  const focus = boxMean(sharp, w, h, Math.max(3, m * 2));
  let mx = 0, fx = 0;
  for (let i = 0; i < n; i++) { o[i] = Math.min(18, energy(B, ch, i) - 8); mx = Math.max(mx, o[i]); fx = Math.max(fx, focus[i]); }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x, u = (x + 0.5) / w - 0.5, v = (y + 0.5) / h - 0.54, c = Math.exp(-(u * u * 5.5 + v * v * 4.2)); o[i] = Math.max(0, Math.min(1, (0.62 * Math.max(0, o[i] / Math.max(1, mx)) + 0.38 * (focus[i] / Math.max(1e-3, fx))) * c * 1.5)); }
  return boxMean(o, w, h, Math.max(1, Math.round(m * 0.6)));
}
export { TiledEdit, tkx, tky, union };
