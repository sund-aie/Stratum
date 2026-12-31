/** Moving pixels: affine and perspective resampling, mesh warps, puppet and liquify deformation. */
import { canvasFrom, withCanvas } from './canvas';
import { homoInv, homoPt, inter, homoOfMat, outset, boundsOf, type Homo, type Mat, type Pt, type Rect } from './geom';
import { TS, Tiled, mipTile, readLevel, type Buf } from './tiles';

export type Method = 'nearest' | 'bilinear' | 'bicubic';
/** Random access to a tiled plane at any zoom level, with premultiplied filtering. */
export class Sampler {
  private lv: number; private last = NaN; private t: Buf | null = null; private lt = -1;
  readonly ch: number;
  constructor(readonly src: Tiled, readonly ox = 0, readonly oy = 0, level = 0) { this.lv = level; this.ch = src.ch; }
  level(l: number): void { if (l !== this.lv) { this.lv = l; this.last = NaN; } }
  private tile(tx: number, ty: number): Buf | null { const k = (ty + 32768) * 65536 + tx + 32768; if (k !== this.last || this.lt !== this.lv) { this.last = k; this.lt = this.lv; this.t = (this.lv ? mipTile(this.src, this.lv, tx, ty) : this.src.tile(tx, ty)) ?? null; } return this.t; }
  /** Weighted sum of a small neighbourhood into o[at]. x and y are pixel-edge coordinates in the plane's document space. */
  get(x: number, y: number, m: Method, o: Buf, at: number): void {
    const s = 1 / (1 << this.lv), u = (x - this.ox) * s, v = (y - this.oy) * s, { ch } = this;
    if (m === 'nearest') { const X = Math.floor(u), Y = Math.floor(v), t = this.tile(X >> 8, Y >> 8); if (!t) { if (ch === 1) o[at] = this.src.fill; return; } const k = ((Y & 255) * TS + (X & 255)) * ch; for (let c = 0; c < ch; c++) o[at + c] = t[k + c]; return; }
    const cub = m === 'bicubic', fx = u - 0.5, fy = v - 0.5, X = Math.floor(fx), Y = Math.floor(fy), a = fx - X, b = fy - Y, n0 = cub ? -1 : 0, n1 = cub ? 2 : 1;
    let R = 0, G = 0, B = 0, A = 0;
    for (let j = n0; j <= n1; j++) {
      const wy = cub ? W3(j - b) : j ? b : 1 - b; if (!wy) continue;
      for (let i = n0; i <= n1; i++) {
        const w = wy * (cub ? W3(i - a) : i ? a : 1 - a); if (!w) continue;
        const px = X + i, py = Y + j, t = this.tile(px >> 8, py >> 8);
        if (!t) { if (ch === 1) A += w * this.src.fill; continue; }
        const k = ((py & 255) * TS + (px & 255)) * ch;
        if (ch === 1) { A += w * t[k]; continue; }
        const al = t[k + 3] * w; if (!al) continue; R += t[k] * al; G += t[k + 1] * al; B += t[k + 2] * al; A += al;
      }
    }
    if (ch === 1) { o[at] = A; return; }
    if (A > 0.25) { o[at] = R / A; o[at + 1] = G / A; o[at + 2] = B / A; o[at + 3] = A; }
  }
}
/** Catmull-Rom kernel. */
const W3 = (t: number): number => { t = Math.abs(t); return t < 1 ? 1.5 * t * t * t - 2.5 * t * t + 1 : t < 2 ? -0.5 * t * t * t + 2.5 * t * t - 4 * t + 2 : 0; };
const lvFor = (k: number): number => (k < 1.6 ? 0 : Math.min(12, Math.floor(Math.log2(k) + 0.35)));

/** Read a rectangle (level L pixels) of src as seen through h, which maps document points back to source points. */
export function resample(src: Tiled, ox: number, oy: number, h: Homo, L: number, x: number, y: number, w: number, hh: number, m: Method): Buf {
  const ch = src.ch, o = new Uint8ClampedArray(w * hh * ch), k = Math.pow(2, L), s = new Sampler(src, ox, oy), b = src.fill ? null : src.bounds();
  if (!src.fill && !b) return o;
  const aff = Math.abs(h[6]) < 1e-12 && Math.abs(h[7]) < 1e-12, d8 = h[8];
  const scaleAt = (X: number, Y: number) => { const p = homoPt(h, { x: X, y: Y }), q = homoPt(h, { x: X + k, y: Y }), r = homoPt(h, { x: X, y: Y + k }); return Math.max(Math.hypot(q.x - p.x, q.y - p.y), Math.hypot(r.x - p.x, r.y - p.y)); };
  if (aff) s.level(m === 'nearest' ? 0 : lvFor(scaleAt(0, 0)));
  const x0 = b ? b.x + ox - 2 : 0, y0 = b ? b.y + oy - 2 : 0, x1 = b ? b.x + b.w + ox + 2 : 0, y1 = b ? b.y + b.h + oy + 2 : 0;
  for (let j = 0; j < hh; j++) {
    const Y = (y + j + 0.5) * k;
    for (let i = 0; i < w; i++) {
      const X = (x + i + 0.5) * k, z = aff ? d8 : h[6] * X + h[7] * Y + h[8];
      if (z <= 1e-9) continue;
      const u = (h[0] * X + h[1] * Y + h[2]) / z, v = (h[3] * X + h[4] * Y + h[5]) / z;
      if (b && (u < x0 || v < y0 || u > x1 || v > y1)) continue;
      if (!aff && !(i & 7)) s.level(m === 'nearest' ? 0 : lvFor(scaleAt(X, Y)));
      s.get(u, v, m, o, (j * w + i) * ch);
    }
  }
  return o;
}
/** Bake a transform into new tiles. fwd maps source to document. The result is limited to clip when given. */
export function bake(src: Tiled, ox: number, oy: number, fwd: Homo, m: Method, clip: Rect | null = null): Tiled {
  const b = src.bounds(); if (!b) return src;
  const q = [[b.x - 1, b.y - 1], [b.x + b.w + 1, b.y - 1], [b.x + b.w + 1, b.y + b.h + 1], [b.x - 1, b.y + b.h + 1]].map(([x, y]) => homoPt(fwd, { x: x + ox, y: y + oy })), r0 = boundsOf(q)!, r = clip ? inter(outset(r0), clip) : outset(r0);
  if (!r) return new Tiled(src.ch, new Map(), src.fill);
  const inv = homoInv(fwd);
  return tiled(src.ch, r, (x, y, w, h) => resample(src, ox, oy, inv, 0, x, y, w, h, m));
}
/** Fill a new plane tile by tile. */
export function tiled(ch: 1 | 4, r: Rect, f: (x: number, y: number, w: number, h: number) => Buf): Tiled {
  const e = new Tiled(ch).edit();
  for (let ty = r.y >> 8; ty <= (r.y + r.h - 1) >> 8; ty++) for (let tx = r.x >> 8; tx <= (r.x + r.w - 1) >> 8; tx++) { const q = inter({ x: tx * TS, y: ty * TS, w: TS, h: TS }, r); if (q) e.write(q.x, q.y, q.w, q.h, f(q.x, q.y, q.w, q.h)); }
  return e.flush();
}
export const bakeMat = (src: Tiled, ox: number, oy: number, m: Mat, how: Method, clip: Rect | null = null): Tiled => bake(src, ox, oy, homoOfMat(m), how, clip);

/* ---- meshes ------------------------------------------------------------ */
/** Triangles with positions in the document (p) and in the source (s). */
export interface Mesh { p: Pt[]; s: Pt[]; tri: Uint32Array; /** drawing order, back to front */ z?: Float32Array }
/** Regular grid of cells over a rectangle, bent by f. */
export function gridMesh(r: Rect, nx: number, ny: number, f: (p: Pt, u: number, v: number) => Pt): Mesh {
  const p: Pt[] = [], s: Pt[] = [], tri = new Uint32Array(nx * ny * 6);
  for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) { const u = i / nx, v = j / ny, q = { x: r.x + r.w * u, y: r.y + r.h * v }; s.push(q); p.push(f(q, u, v)); }
  for (let j = 0, k = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const a = j * (nx + 1) + i, b = a + 1, c = a + nx + 1, d = c + 1; tri[k++] = a; tri[k++] = b; tri[k++] = d; tri[k++] = a; tri[k++] = d; tri[k++] = c; }
  return { p, s, tri };
}
export function meshBounds(m: Mesh): Rect { return outset(boundsOf(m.p)!); }
/** Rasterise a mesh over a rectangle of level pixels. */
export function drawMesh(src: Tiled, ox: number, oy: number, m: Mesh, L: number, x: number, y: number, w: number, h: number, how: Method): Buf {
  const ch = src.ch, o = new Uint8ClampedArray(w * h * ch), k = Math.pow(2, -L), sm = new Sampler(src, ox, oy), n = m.tri.length / 3, order = m.z ? Array.from({ length: n }, (_, i) => i).sort((a, b) => zOf(m, a) - zOf(m, b)) : null;
  for (let q = 0; q < n; q++) {
    const t = (order ? order[q] : q) * 3, a = m.tri[t], b = m.tri[t + 1], c = m.tri[t + 2];
    const ax = m.p[a].x * k - x, ay = m.p[a].y * k - y, bx = m.p[b].x * k - x, by = m.p[b].y * k - y, cx = m.p[c].x * k - x, cy = m.p[c].y * k - y;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 0.5)), x1 = Math.min(w - 1, Math.ceil(Math.max(ax, bx, cx))), y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 0.5)), y1 = Math.min(h - 1, Math.ceil(Math.max(ay, by, cy)));
    if (x0 > x1 || y0 > y1) continue;
    const D = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay); if (Math.abs(D) < 1e-9) continue;
    const sa = m.s[a], sb = m.s[b], sc = m.s[c], iD = 1 / D;
    // source step per output pixel is constant across a triangle
    const ux = ((sb.x - sa.x) * (cy - ay) - (sc.x - sa.x) * (by - ay)) * iD, uy = ((sc.x - sa.x) * (bx - ax) - (sb.x - sa.x) * (cx - ax)) * iD, vx = ((sb.y - sa.y) * (cy - ay) - (sc.y - sa.y) * (by - ay)) * iD, vy = ((sc.y - sa.y) * (bx - ax) - (sb.y - sa.y) * (cx - ax)) * iD;
    sm.level(how === 'nearest' ? 0 : lvFor(Math.max(Math.hypot(ux, vx), Math.hypot(uy, vy)))); const e = -1e-4;
    for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) {
      const px = i + 0.5 - ax, py = j + 0.5 - ay, w1 = (px * (cy - ay) - (cx - ax) * py) * iD, w2 = ((bx - ax) * py - px * (by - ay)) * iD;
      if (w1 < e || w2 < e || w1 + w2 > 1 - e) continue;
      const at = (j * w + i) * ch;
      if (order && ch === 4) { TMP[3] = 0; sm.get(sa.x + ux * px + uy * py, sa.y + vx * px + vy * py, how, TMP, 0); if (TMP[3] > 127 || TMP[3] > o[at + 3]) { o[at] = TMP[0]; o[at + 1] = TMP[1]; o[at + 2] = TMP[2]; o[at + 3] = TMP[3]; } } else sm.get(sa.x + ux * px + uy * py, sa.y + vx * px + vy * py, how, o, at);
    }
  }
  return o;
}
const TMP = new Uint8ClampedArray(4);
const zOf = (m: Mesh, t: number): number => m.z![m.tri[t * 3]] + m.z![m.tri[t * 3 + 1]] + m.z![m.tri[t * 3 + 2]];
export const bakeMesh = (src: Tiled, ox: number, oy: number, m: Mesh, how: Method, clip: Rect | null = null): Tiled => { const r = clip ? inter(meshBounds(m), clip) : meshBounds(m); return r ? tiled(src.ch, r, (x, y, w, h) => drawMesh(src, ox, oy, m, 0, x, y, w, h, how)) : new Tiled(src.ch); };

/* ---- puppet warp ------------------------------------------------------- */
export interface Pin { v: number; x: number; y: number; /** fixed turn in radians, or null for automatic */ rot: number | null; z: number }
/** As-rigid-as-possible deformation of a triangle mesh (Sorkine and Alexa). */
export class Puppet {
  readonly mesh: Mesh; private nb: number[][]; private x: Float64Array; private y: Float64Array;
  constructor(src: Tiled, ox: number, oy: number, readonly step: number, expand: number) {
    const b = src.bounds()!, r = { x: b.x + ox - expand, y: b.y + oy - expand, w: b.w + 2 * expand, h: b.h + 2 * expand }, nx = Math.max(2, Math.ceil(r.w / step)), ny = Math.max(2, Math.ceil(r.h / step)), cx = r.w / nx, cy = r.h / ny, id = new Int32Array((nx + 1) * (ny + 1)).fill(-1), s: Pt[] = [], tri: number[] = [];
    // keep only cells that touch something visible
    const vis = (i: number, j: number) => { const n = 5; for (let v = 0; v <= n; v++) for (let u = 0; u <= n; u++) { const X = r.x + (i + u / n) * cx, Y = r.y + (j + v / n) * cy; if (hit(src, X - ox, Y - oy, expand)) return true; } return false; };
    const at = (i: number, j: number) => { const k = j * (nx + 1) + i; if (id[k] < 0) { id[k] = s.length; s.push({ x: r.x + i * cx, y: r.y + j * cy }); } return id[k]; };
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (vis(i, j)) { const a = at(i, j), c = at(i + 1, j), d = at(i, j + 1), e = at(i + 1, j + 1); if ((i + j) & 1) tri.push(a, c, d, c, e, d); else tri.push(a, c, e, a, e, d); }
    const set = s.map(() => new Set<number>()); for (let i = 0; i < tri.length; i += 3) for (const [a, c] of [[0, 1], [1, 2], [2, 0]]) { set[tri[i + a]].add(tri[i + c]); set[tri[i + c]].add(tri[i + a]); }
    this.nb = set.map((q) => [...q]); this.mesh = { s, p: s.map((q) => ({ ...q })), tri: Uint32Array.from(tri), z: new Float32Array(s.length) };
    this.x = Float64Array.from(s, (q) => q.x); this.y = Float64Array.from(s, (q) => q.y);
  }
  nearest(p: Pt, moved = true): number { let b = 0, d = Infinity; (moved ? this.mesh.p : this.mesh.s).forEach((q, i) => { const e = (q.x - p.x) ** 2 + (q.y - p.y) ** 2; if (e < d) { d = e; b = i; } }); return b; }
  /** mode: rigid keeps shape strictly, normal bends, distort stretches freely. */
  solve(pins: readonly Pin[], mode: 'rigid' | 'normal' | 'distort'): void {
    const { s, p } = this.mesh, n = s.length, { nb, x, y } = this, fix = new Map(pins.map((q) => [q.v, q]));
    if (!pins.length) { for (let i = 0; i < n; i++) { p[i].x = x[i] = s[i].x; p[i].y = y[i] = s[i].y; } return; }
    if (pins.length === 1) { const q = pins[0], o = s[q.v], c = Math.cos(q.rot ?? 0), k = Math.sin(q.rot ?? 0); for (let i = 0; i < n; i++) { const u = s[i].x - o.x, v = s[i].y - o.y; p[i].x = x[i] = q.x + u * c - v * k; p[i].y = y[i] = q.y + u * k + v * c; } return; }
    const W = 1, C = new Float64Array(n).fill(1), S = new Float64Array(n), iters = mode === 'rigid' ? 26 : mode === 'normal' ? 12 : 5, w0 = 1e4;
    const ax = new Float64Array(n), ay = new Float64Array(n);
    for (let it = 0; it < iters; it++) {
      for (let i = 0; i < n; i++) { // best rotation of each fan
        const q = fix.get(i); if (q && q.rot !== null) { C[i] = Math.cos(q.rot); S[i] = Math.sin(q.rot); continue; }
        let a = 0, b = 0; for (const j of nb[i]) { const u = s[j].x - s[i].x, v = s[j].y - s[i].y, X = x[j] - x[i], Y = y[j] - y[i]; a += u * X + v * Y; b += u * Y - v * X; } const l = Math.hypot(a, b) || 1; C[i] = a / l; S[i] = b / l;
        if (mode === 'distort') { const f = Math.min(1.8, Math.max(0.4, l / nb[i].reduce((z, j) => z + (s[j].x - s[i].x) ** 2 + (s[j].y - s[i].y) ** 2, 1e-9))); C[i] *= f; S[i] *= f; }
      }
      for (let i = 0; i < n; i++) { ax[i] = ay[i] = 0; for (const j of nb[i]) { const u = s[i].x - s[j].x, v = s[i].y - s[j].y, c = (C[i] + C[j]) / 2, k = (S[i] + S[j]) / 2; ax[i] += W * (c * u - k * v); ay[i] += W * (k * u + c * v); } const q = fix.get(i); if (q) { ax[i] += w0 * q.x; ay[i] += w0 * q.y; } }
      cg(x, ax, nb, fix, w0); cg(y, ay, nb, fix, w0);
    }
    for (let i = 0; i < n; i++) { p[i].x = x[i]; p[i].y = y[i]; }
    // overlapping parts stack by the depth of their nearest pins
    const z = this.mesh.z!; for (let i = 0; i < n; i++) { let a = 0, b = 0; for (const q of pins) { const d = 1 / ((s[q.v].x - s[i].x) ** 2 + (s[q.v].y - s[i].y) ** 2 + 1); a += d * d * q.z; b += d * d; } z[i] = a / b; }
  }
}
function hit(t: Tiled, x: number, y: number, r: number): boolean { const n = r > 1 ? 1 : 0; for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) if (t.at(Math.floor(x + i * r), Math.floor(y + j * r), t.ch - 1) > 8) return true; return false; }
/** Conjugate gradient on the mesh Laplacian with pinned vertices. */
function cg(x: Float64Array, b: Float64Array, nb: number[][], fix: Map<number, unknown>, w: number): void {
  const n = x.length, r = new Float64Array(n), d = new Float64Array(n), q = new Float64Array(n), D = Float64Array.from(nb, (l, i) => 1 / (l.length + (fix.has(i) ? w : 0)));
  const mul = (v: Float64Array, o: Float64Array) => { for (let i = 0; i < n; i++) { let s = (nb[i].length + (fix.has(i) ? w : 0)) * v[i]; for (const j of nb[i]) s -= v[j]; o[i] = s; } };
  mul(x, q); let rz = 0; for (let i = 0; i < n; i++) { r[i] = b[i] - q[i]; d[i] = D[i] * r[i]; rz += r[i] * d[i]; }
  for (let k = 0; k < 70 && rz > 1e-7 * n; k++) { mul(d, q); let dq = 0; for (let i = 0; i < n; i++) dq += d[i] * q[i]; const a = rz / dq; let z = 0; for (let i = 0; i < n; i++) { x[i] += a * d[i]; r[i] -= a * q[i]; z += r[i] * r[i] * D[i]; } const be = z / rz; rz = z; for (let i = 0; i < n; i++) d[i] = D[i] * r[i] + be * d[i]; }
}

/* ---- liquify ----------------------------------------------------------- */
export type LiqTool = 'push' | 'reconstruct' | 'smooth' | 'twirl' | 'twirlL' | 'pucker' | 'bloat' | 'left' | 'freeze' | 'thaw';
/** Displacement field over a rectangle: each output point samples the picture at p + d(p). */
export class Liquid {
  readonly w: number; readonly h: number; readonly k: number; dx: Float32Array; dy: Float32Array; frozen: Float32Array;
  constructor(readonly r: Rect) { this.k = Math.max(1, Math.ceil(Math.max(r.w, r.h) / 700)); this.w = Math.ceil(r.w / this.k) + 1; this.h = Math.ceil(r.h / this.k) + 1; const n = this.w * this.h; this.dx = new Float32Array(n); this.dy = new Float32Array(n); this.frozen = new Float32Array(n); }
  copy(): Liquid { const q = new Liquid(this.r); q.dx.set(this.dx); q.dy.set(this.dy); q.frozen.set(this.frozen); return q; }
  at(x: number, y: number, o: Pt): void {
    const u = Math.max(0, Math.min(this.w - 1.001, (x - this.r.x) / this.k)), v = Math.max(0, Math.min(this.h - 1.001, (y - this.r.y) / this.k)), i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, q = j * this.w + i, w = this.w;
    const f = (d: Float32Array) => (d[q] * (1 - a) + d[q + 1] * a) * (1 - b) + (d[q + w] * (1 - a) + d[q + w + 1] * a) * b;
    o.x = f(this.dx); o.y = f(this.dy);
  }
  /** Apply a brush dab at p moving by (mx, my). Returns the touched document area. */
  dab(t: LiqTool, p: Pt, mx: number, my: number, size: number, density: number, pressure: number, rate: number): Rect {
    const R = size / 2, { k, w, h, r, dx, dy, frozen } = this, x0 = Math.max(0, Math.floor((p.x - R - r.x) / k)), x1 = Math.min(w - 1, Math.ceil((p.x + R - r.x) / k)), y0 = Math.max(0, Math.floor((p.y - R - r.y) / k)), y1 = Math.min(h - 1, Math.ceil((p.y + R - r.y) / k)), W = x1 - x0 + 1, H = y1 - y0 + 1;
    if (W <= 0 || H <= 0) return { x: 0, y: 0, w: 0, h: 0 };
    const ox = new Float32Array(W * H), oy = new Float32Array(W * H), q: Pt = { x: 0, y: 0 }, hard = density / 100;
    const avg = (d: Float32Array, i: number, j: number) => { let s = 0, n = 0; for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) { const X = i + a, Y = j + b; if (X >= 0 && Y >= 0 && X < w && Y < h) { s += d[Y * w + X]; n++; } } return s / n; };
    for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) {
      const X = r.x + i * k, Y = r.y + j * k, ux = X - p.x, uy = Y - p.y, e = Math.hypot(ux, uy) / R, at = j * w + i, n = (j - y0) * W + i - x0;
      ox[n] = dx[at]; oy[n] = dy[at];
      if (e >= 1) continue;
      // density widens the plateau of full strength
      const z = Math.max(0, (e - hard * 0.75) / (1 - hard * 0.75)), g = (1 - z * z) ** 2 * (pressure / 100);
      if (t === 'freeze' || t === 'thaw') { frozen[at] = t === 'freeze' ? Math.max(frozen[at], Math.min(1, g * 1.4)) : Math.min(frozen[at], 1 - Math.min(1, g * 1.4)); continue; }
      const f = g * (1 - frozen[at]); if (!f) continue;
      const rt = rate / 100;
      if (t === 'reconstruct') { ox[n] *= 1 - 0.35 * f * rt; oy[n] *= 1 - 0.35 * f * rt; continue; }
      if (t === 'smooth') { ox[n] += (avg(dx, i, j) - dx[at]) * f * rt; oy[n] += (avg(dy, i, j) - dy[at]) * f * rt; continue; }
      let sx = 0, sy = 0;
      if (t === 'push') { sx = -mx * f; sy = -my * f; }
      else if (t === 'left') { const c = Math.hypot(mx, my); if (c) { sx = -my * f; sy = mx * f; } }
      else if (t === 'twirl' || t === 'twirlL') { const a = (t === 'twirl' ? -1 : 1) * f * rt * 0.12, c = Math.cos(a), s = Math.sin(a); sx = ux * c - uy * s - ux; sy = ux * s + uy * c - uy; }
      else { const c = (t === 'pucker' ? 1 : -1) * f * rt * 0.07; sx = ux * c; sy = uy * c; }
      this.at(X + sx, Y + sy, q); ox[n] = sx + q.x; oy[n] = sy + q.y;
    }
    for (let j = 0; j < H; j++) { dx.set(ox.subarray(j * W, (j + 1) * W), (y0 + j) * w + x0); dy.set(oy.subarray(j * W, (j + 1) * W), (y0 + j) * w + x0); }
    return { x: r.x + (x0 - 1) * k, y: r.y + (y0 - 1) * k, w: (W + 2) * k, h: (H + 2) * k };
  }
  draw(src: Tiled, ox: number, oy: number, L: number, x: number, y: number, w: number, h: number, m: Method): Buf {
    const o = new Uint8ClampedArray(w * h * src.ch), k = Math.pow(2, L), s = new Sampler(src, ox, oy), d: Pt = { x: 0, y: 0 }, r = this.r; s.level(lvFor(k));
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const X = (x + i + 0.5) * k, Y = (y + j + 0.5) * k; if (X < r.x || Y < r.y || X > r.x + r.w || Y > r.y + r.h) { s.get(X, Y, 'nearest', o, (j * w + i) * src.ch); continue; } this.at(X, Y, d); s.get(X + d.x, Y + d.y, d.x || d.y ? m : k === 1 ? 'nearest' : 'bilinear', o, (j * w + i) * src.ch); }
    return o;
  }
}

/* ---- quick previews ---------------------------------------------------- */
/** Draws a plane through a changing transform fast enough to follow the hand. */
export class Proxy {
  private cv = new Map<number, { c: OffscreenCanvas; x: number; y: number }>();
  private b: Rect | null;
  constructor(readonly src: Tiled, readonly ox: number, readonly oy: number) { this.b = src.fill ? null : src.bounds(); }
  private at(l: number): { c: OffscreenCanvas; x: number; y: number } | null {
    const b = this.b; if (!b) return null;
    while (((b.w >> l) + 2) * ((b.h >> l) + 2) > 2.4e7) l++;
    let q = this.cv.get(l);
    if (!q) { const k = 1 << l, x = Math.floor(b.x / k), y = Math.floor(b.y / k), w = Math.ceil((b.x + b.w) / k) - x, h = Math.ceil((b.y + b.h) / k) - y; this.cv.set(l, (q = { c: canvasFrom(readLevel(this.src, l, x, y, w, h), w, h), x: x * k, y: y * k })); }
    return q;
  }
  /** fwd maps document positions before the transform to positions after it. */
  draw(fwd: Homo, L: number, x: number, y: number, w: number, h: number, smooth = true): Buf | null {
    const flat = Math.abs(fwd[6]) < 1e-12 && Math.abs(fwd[7]) < 1e-12;
    if (this.src.ch === 1 || !flat) return resample(this.src, this.ox, this.oy, homoInv(fwd), L, x, y, w, h, smooth ? 'bilinear' : 'nearest');
    const s = Math.pow(2, -L), z = fwd[8], m: Mat = [fwd[0] / z, fwd[3] / z, fwd[1] / z, fwd[4] / z, fwd[2] / z, fwd[5] / z], l = Math.max(0, Math.min(10, Math.floor(-Math.log2(Math.max(1e-4, Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3])) * s)) + 0.3))), q = this.at(l);
    if (!q) return null;
    const k = this.b!.w / q.c.width;
    return withCanvas(w, h, (c) => { c.setTransform(m[0] * s, m[1] * s, m[2] * s, m[3] * s, m[4] * s - x, m[5] * s - y); c.imageSmoothingEnabled = smooth; c.imageSmoothingQuality = 'medium'; const r = 1 << Math.max(l, Math.round(Math.log2(Math.max(1, k)))); c.drawImage(q.c, q.x + this.ox, q.y + this.oy, q.c.width * r, q.c.height * r); return c.getImageData(0, 0, w, h).data; });
  }
}
/** True when a transform only moves whole pixels, mirrors or turns by quarters, so nothing needs to be resampled. */
export const lossless = (h: Homo): boolean => Math.abs(h[6]) < 1e-9 && Math.abs(h[7]) < 1e-9 && [0, 1, 3, 4].every((i) => Math.min(Math.abs(h[i]), Math.abs(Math.abs(h[i]) - 1)) < 1e-7) && Math.abs(Math.abs(h[0] * h[4] - h[1] * h[3]) - 1) < 1e-6;
/** Snap a lossless transform to whole pixels for a plane with these bounds. */
export function squareUp(h: Homo, b: Rect): Homo { const p = homoPt(h, b), q = homoPt(h, { x: b.x + b.w, y: b.y + b.h }), x = Math.min(p.x, q.x), y = Math.min(p.y, q.y); return [Math.round(h[0]), Math.round(h[1]), h[2] + Math.round(x) - x, Math.round(h[3]), Math.round(h[4]), h[5] + Math.round(y) - y, 0, 0, 1]; }
