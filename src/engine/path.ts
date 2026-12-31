/** Bezier path geometry. Anchors carry handles as offsets; a segment runs from one anchor to the next. */
import type { Anchor, LiveShape, SubPath } from '../model/types';
import { add, boundsOf, clamp, cross, dist, dot, homoPt, len, matPt, matVec, mul, norm, sub, union, type Homo, type Mat, type Pt, type Rect } from './geom';

/** x0 y0 x1 y1 x2 y2 x3 y3 */
export type Cubic = readonly [number, number, number, number, number, number, number, number];
export const anchor = (x: number, y: number, ix = 0, iy = 0, ox = 0, oy = 0, smooth = false): Anchor => ({ x, y, ix, iy, ox, oy, smooth });
export const corner = (p: Pt): Anchor => anchor(p.x, p.y);
/** Number of segments. A closed path may be a single anchor whose curve returns to itself. */
export const segCount = (s: SubPath): number => {
  const n = s.pts.length;
  if (n < 2) return n === 1 && s.closed && (s.pts[0].ox || s.pts[0].oy) && (s.pts[0].ix || s.pts[0].iy) ? 1 : 0;
  return s.closed ? n : n - 1;
};
export function segAt(s: SubPath, i: number): Cubic {
  const a = s.pts[i], b = s.pts[(i + 1) % s.pts.length];
  return [a.x, a.y, a.x + a.ox, a.y + a.oy, b.x + b.ix, b.y + b.iy, b.x, b.y];
}
export const isLine = (c: Cubic): boolean => Math.abs(c[0] - c[2]) + Math.abs(c[1] - c[3]) + Math.abs(c[4] - c[6]) + Math.abs(c[5] - c[7]) < 1e-6;
export function cubicPt(c: Cubic, t: number): Pt {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, d = 3 * u * t * t, e = t * t * t;
  return { x: a * c[0] + b * c[2] + d * c[4] + e * c[6], y: a * c[1] + b * c[3] + d * c[5] + e * c[7] };
}
/** Unit tangent. Falls back to the chord where the derivative vanishes. */
export function cubicTan(c: Cubic, t: number): Pt {
  const f = (s: number): Pt => {
    const u = 1 - s, a = 3 * u * u, b = 6 * u * s, d = 3 * s * s;
    return { x: a * (c[2] - c[0]) + b * (c[4] - c[2]) + d * (c[6] - c[4]), y: a * (c[3] - c[1]) + b * (c[5] - c[3]) + d * (c[7] - c[5]) };
  };
  let v = f(t);
  if (len(v) < 1e-6) v = f(t < 0.5 ? t + 1e-3 : t - 1e-3);
  if (len(v) < 1e-9) v = { x: c[6] - c[0], y: c[7] - c[1] };
  return norm(v);
}
export function cubicSplit(c: Cubic, t: number): [Cubic, Cubic] {
  const l = (a: number, b: number) => a + (b - a) * t;
  const ax = l(c[0], c[2]), ay = l(c[1], c[3]), bx = l(c[2], c[4]), by = l(c[3], c[5]), dx = l(c[4], c[6]), dy = l(c[5], c[7]);
  const ex = l(ax, bx), ey = l(ay, by), fx = l(bx, dx), fy = l(by, dy), gx = l(ex, fx), gy = l(ey, fy);
  return [[c[0], c[1], ax, ay, ex, ey, gx, gy], [gx, gy, fx, fy, dx, dy, c[6], c[7]]];
}
export function cubicBounds(c: Cubic): Rect {
  const lo = [0, 0], hi = [0, 0];
  for (let k = 0; k < 2; k++) {
    const p0 = c[k], p1 = c[k + 2], p2 = c[k + 4], p3 = c[k + 6];
    lo[k] = Math.min(p0, p3); hi[k] = Math.max(p0, p3);
    const a = -p0 + 3 * p1 - 3 * p2 + p3, b = 2 * (p0 - 2 * p1 + p2), d = p1 - p0, ts: number[] = [];
    if (Math.abs(a) < 1e-9) { if (Math.abs(b) > 1e-9) ts.push(-d / b); }
    else { const q = b * b - 4 * a * d; if (q >= 0) { const s = Math.sqrt(q); ts.push((-b + s) / (2 * a), (-b - s) / (2 * a)); } }
    for (const t of ts) if (t > 0 && t < 1) {
      const u = 1 - t, v = u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
      lo[k] = Math.min(lo[k], v); hi[k] = Math.max(hi[k], v);
    }
  }
  return { x: lo[0], y: lo[1], w: hi[0] - lo[0], h: hi[1] - lo[1] };
}
export function subBounds(s: SubPath): Rect | null {
  let r: Rect | null = null;
  for (let i = 0; i < segCount(s); i++) { const b = cubicBounds(segAt(s, i)); r = r ? unionLoose(r, b) : b; }
  return r ?? (s.pts.length ? { x: s.pts[0].x, y: s.pts[0].y, w: 0, h: 0 } : null);
}
/** Union that keeps degenerate (zero width or height) rectangles. */
function unionLoose(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
export const subsBounds = (l: readonly SubPath[]): Rect | null => l.reduce<Rect | null>((r, s) => union(r, subBounds(s)), null);

export interface Flat { x: number; y: number; seg: number; t: number }
/** Adaptive flattening. Each vertex remembers the segment and parameter it came from. */
export function flatten(s: SubPath, tol = 0.25): Flat[] {
  const out: Flat[] = [];
  if (!s.pts.length) return out;
  out.push({ x: s.pts[0].x, y: s.pts[0].y, seg: 0, t: 0 });
  for (let i = 0; i < segCount(s); i++) {
    const c = segAt(s, i);
    if (!isLine(c)) {
      // enough steps that the chord error stays under tol
      const d1 = Math.hypot(c[0] - 2 * c[2] + c[4], c[1] - 2 * c[3] + c[5]), d2 = Math.hypot(c[2] - 2 * c[4] + c[6], c[3] - 2 * c[5] + c[7]);
      const n = clamp(Math.ceil(Math.sqrt((0.75 * Math.max(d1, d2)) / tol)), 2, 400);
      for (let k = 1; k < n; k++) { const p = cubicPt(c, k / n); out.push({ x: p.x, y: p.y, seg: i, t: k / n }); }
    }
    out.push({ x: c[6], y: c[7], seg: i, t: 1 });
  }
  return out;
}
export const flatPts = (s: SubPath, tol?: number): Pt[] => { const f = flatten(s, tol).map(({ x, y }) => ({ x, y })); if (s.closed && f.length > 1 && dist(f[0], f[f.length - 1]) < 1e-9) f.pop(); return f; };

export interface Near { sub: number; seg: number; t: number; p: Pt; d: number }
export function nearestOn(subs: readonly SubPath[], p: Pt): Near | null {
  let best: Near | null = null;
  subs.forEach((s, si) => {
    for (let i = 0; i < segCount(s); i++) {
      const c = segAt(s, i), b = cubicBounds(c);
      const bd = Math.hypot(Math.max(b.x - p.x, 0, p.x - b.x - b.w), Math.max(b.y - p.y, 0, p.y - b.y - b.h));
      if (best && bd >= best.d) continue;
      const N = isLine(c) ? 1 : 24;
      let bt = 0, bdist = Infinity;
      if (N === 1) {
        const dx = c[6] - c[0], dy = c[7] - c[1], l2 = dx * dx + dy * dy;
        bt = l2 ? clamp(((p.x - c[0]) * dx + (p.y - c[1]) * dy) / l2, 0, 1) : 0;
        // for a straight cubic the parameter is not arc length: solve 3t^2 - 2t^3 = u
        const u = bt; let t = u;
        for (let k = 0; k < 8; k++) { const f = 3 * t * t - 2 * t * t * t - u, g = 6 * t - 6 * t * t; if (Math.abs(g) < 1e-6) break; t = clamp(t - f / g, 0, 1); }
        bt = t; bdist = dist(cubicPt(c, t), p);
      } else {
        for (let k = 0; k <= N; k++) { const d = dist(cubicPt(c, k / N), p); if (d < bdist) { bdist = d; bt = k / N; } }
        let lo = Math.max(0, bt - 1 / N), hi = Math.min(1, bt + 1 / N);
        for (let k = 0; k < 24; k++) { const a = lo + (hi - lo) / 3, b2 = hi - (hi - lo) / 3; if (dist(cubicPt(c, a), p) < dist(cubicPt(c, b2), p)) hi = b2; else lo = a; }
        bt = (lo + hi) / 2; bdist = dist(cubicPt(c, bt), p);
      }
      if (!best || bdist < best.d) best = { sub: si, seg: i, t: bt, p: cubicPt(c, bt), d: bdist };
    }
  });
  return best;
}

/** Arc-length walker over a flattened subpath. */
export class Walker {
  readonly f: Flat[]; readonly l: number[]; readonly total: number;
  constructor(readonly s: SubPath, tol = 0.25) {
    this.f = flatten(s, tol);
    this.l = [0];
    for (let i = 1; i < this.f.length; i++) this.l.push(this.l[i - 1] + dist(this.f[i - 1], this.f[i]));
    this.total = this.l[this.l.length - 1] ?? 0;
  }
  /** Point and unit tangent at a distance along the path. Open ends extrapolate in a straight line. */
  at(d: number): { x: number; y: number; tx: number; ty: number; seg: number; t: number } {
    const { f, l, total } = this;
    if (this.s.closed && total) d = ((d % total) + total) % total;
    let lo = 0, hi = l.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (l[m] <= d) lo = m; else hi = m; }
    const a = f[lo], b = f[Math.min(hi, f.length - 1)], sl = (l[hi] ?? 0) - l[lo] || 1e-9, k = (d - l[lo]) / sl;
    const t = norm(sub(b, a));
    return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, tx: t.x, ty: t.y, seg: b.seg, t: b.seg === a.seg ? a.t + (b.t - a.t) * clamp(k, 0, 1) : b.t * clamp(k, 0, 1) };
  }
}

/* ---- editing ----------------------------------------------------------- */
/** Insert an anchor at parameter t of a segment without changing the shape. */
export function insertAnchor(s: SubPath, seg: number, t: number): SubPath {
  const [a, b] = cubicSplit(segAt(s, seg), t), n = s.pts.length, j = (seg + 1) % n;
  const straight = isLine(segAt(s, seg));
  const pts = s.pts.map((p, i) => {
    let q = p;
    if (i === seg) q = { ...q, ox: a[2] - a[0], oy: a[3] - a[1] };
    if (i === j) q = { ...q, ix: b[4] - b[6], iy: b[5] - b[7] };
    return q;
  });
  const m = straight ? anchor(a[6], a[7]) : anchor(a[6], a[7], a[4] - a[6], a[5] - a[7], b[2] - b[0], b[3] - b[1], true);
  if (straight) { pts[seg] = { ...s.pts[seg] }; pts[j] = { ...s.pts[j] }; }
  pts.splice(seg + 1, 0, m);
  return { ...s, pts };
}
/** Remove an anchor, refitting the neighbouring handles so the curve moves as little as possible. */
export function deleteAnchor(s: SubPath, i: number): SubPath | null {
  const n = s.pts.length;
  if (n <= 2) return null;
  const inner = s.closed || (i > 0 && i < n - 1);
  let pts = s.pts.slice();
  if (inner) {
    const p = (i - 1 + n) % n, q = (i + 1) % n, A = segAt(s, p), B = segAt(s, i);
    if (!isLine(A) || !isLine(B)) {
      const f: Pt[] = [];
      for (let k = 0; k <= 16; k++) f.push(cubicPt(A, k / 16));
      for (let k = 1; k <= 16; k++) f.push(cubicPt(B, k / 16));
      const fit = fitOne(f, cubicTan(A, 0), mul(cubicTan(B, 1), -1));
      pts[p] = { ...pts[p], ox: fit[2] - fit[0], oy: fit[3] - fit[1] };
      pts[q] = { ...pts[q], ix: fit[4] - fit[6], iy: fit[5] - fit[7] };
    }
  }
  pts = pts.filter((_, k) => k !== i);
  return { ...s, pts };
}
export const reverseSub = (s: SubPath): SubPath => ({ ...s, pts: s.pts.slice().reverse().map((p) => ({ ...p, ix: p.ox, iy: p.oy, ox: p.ix, oy: p.iy })) });
export const mapAnchor = (p: Anchor, m: Mat): Anchor => { const q = matPt(m, p), i = matVec(m, { x: p.ix, y: p.iy }), o = matVec(m, { x: p.ox, y: p.oy }); return { x: q.x, y: q.y, ix: i.x, iy: i.y, ox: o.x, oy: o.y, smooth: p.smooth }; };
export const mapSubs = (l: readonly SubPath[], m: Mat): SubPath[] => l.map((s) => ({ ...s, pts: s.pts.map((p) => mapAnchor(p, m)) }));
/** Push every control point through an arbitrary map (projective, warp). Dense splitting keeps curves honest. */
export function warpSubs(l: readonly SubPath[], f: (p: Pt) => Pt, split = 1): SubPath[] {
  return l.map((s0) => {
    let s = s0;
    if (split > 1) for (let i = segCount(s0) - 1; i >= 0; i--) for (let k = split - 1; k >= 1; k--) s = insertAnchor(curveify(s, i), i, k / (k + 1));
    return { ...s, pts: s.pts.map((p) => {
      const q = f(p), i = p.ix || p.iy ? sub(f({ x: p.x + p.ix, y: p.y + p.iy }), q) : { x: 0, y: 0 }, o = p.ox || p.oy ? sub(f({ x: p.x + p.ox, y: p.y + p.oy }), q) : { x: 0, y: 0 };
      return { ...p, x: q.x, y: q.y, ix: i.x, iy: i.y, ox: o.x, oy: o.y };
    }) };
  });
}
/** Give a straight segment third-point handles so it can bend. */
export function curveify(s: SubPath, i: number): SubPath {
  const c = segAt(s, i);
  if (!isLine(c)) return s;
  const j = (i + 1) % s.pts.length, dx = (c[6] - c[0]) / 3, dy = (c[7] - c[1]) / 3;
  return { ...s, pts: s.pts.map((p, k) => { let q = p; if (k === i) q = { ...q, ox: dx, oy: dy }; if (k === j) q = { ...q, ix: -dx, iy: -dy }; return q; }) };
}
export const homoSubs = (l: readonly SubPath[], h: Homo): SubPath[] => warpSubs(l, (p) => homoPt(h, p), 3);
export const polySub = (pts: readonly Pt[], closed: boolean): SubPath => ({ closed, pts: pts.map(corner) });

/* ---- curve fitting (Schneider) ----------------------------------------- */
function chord(d: readonly Pt[]): number[] {
  const u = [0];
  for (let i = 1; i < d.length; i++) u.push(u[i - 1] + dist(d[i], d[i - 1]));
  const t = u[u.length - 1] || 1;
  return u.map((v) => v / t);
}
function bez(d: readonly Pt[], u: readonly number[], t1: Pt, t2: Pt): Cubic {
  const a = d[0], b = d[d.length - 1];
  let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
  for (let i = 0; i < d.length; i++) {
    const t = u[i], v = 1 - t, b0 = v * v * v, b1 = 3 * t * v * v, b2 = 3 * t * t * v, b3 = t * t * t;
    const A1 = mul(t1, b1), A2 = mul(t2, b2);
    c00 += dot(A1, A1); c01 += dot(A1, A2); c11 += dot(A2, A2);
    const tmp = { x: d[i].x - (a.x * (b0 + b1) + b.x * (b2 + b3)), y: d[i].y - (a.y * (b0 + b1) + b.y * (b2 + b3)) };
    x0 += dot(A1, tmp); x1 += dot(A2, tmp);
  }
  const det = c00 * c11 - c01 * c01, L = dist(a, b);
  let al = Math.abs(det) > 1e-12 ? (x0 * c11 - x1 * c01) / det : 0, ar = Math.abs(det) > 1e-12 ? (c00 * x1 - c01 * x0) / det : 0;
  if (al < 1e-6 * L || ar < 1e-6 * L || al > 4 * L + 1 || ar > 4 * L + 1) al = ar = L / 3;
  return [a.x, a.y, a.x + t1.x * al, a.y + t1.y * al, b.x + t2.x * ar, b.y + t2.y * ar, b.x, b.y];
}
function newton(c: Cubic, p: Pt, u: number): number {
  const q = cubicPt(c, u), v = 1 - u;
  const d1 = { x: 3 * (v * v * (c[2] - c[0]) + 2 * v * u * (c[4] - c[2]) + u * u * (c[6] - c[4])), y: 3 * (v * v * (c[3] - c[1]) + 2 * v * u * (c[5] - c[3]) + u * u * (c[7] - c[5])) };
  const d2 = { x: 6 * (v * (c[4] - 2 * c[2] + c[0]) + u * (c[6] - 2 * c[4] + c[2])), y: 6 * (v * (c[5] - 2 * c[3] + c[1]) + u * (c[7] - 2 * c[5] + c[3])) };
  const n = (q.x - p.x) * d1.x + (q.y - p.y) * d1.y, m = d1.x * d1.x + d1.y * d1.y + (q.x - p.x) * d2.x + (q.y - p.y) * d2.y;
  return Math.abs(m) < 1e-12 ? u : clamp(u - n / m, 0, 1);
}
/** Best single cubic through the points with fixed end tangents. */
export function fitOne(d: readonly Pt[], t1: Pt, t2: Pt): Cubic {
  let u = chord(d), c = bez(d, u, t1, t2);
  for (let k = 0; k < 6; k++) { u = u.map((v, i) => newton(c, d[i], v)); c = bez(d, u, t1, t2); }
  return c;
}
function fitRec(d: readonly Pt[], t1: Pt, t2: Pt, err: number, out: Cubic[], depth = 0): void {
  if (d.length === 2) { const L = dist(d[0], d[1]) / 3; out.push([d[0].x, d[0].y, d[0].x + t1.x * L, d[0].y + t1.y * L, d[1].x + t2.x * L, d[1].y + t2.y * L, d[1].x, d[1].y]); return; }
  let u = chord(d), c = bez(d, u, t1, t2);
  const worst = () => { let m = 0, at = d.length >> 1; for (let i = 1; i < d.length - 1; i++) { const q = cubicPt(c, u[i]), e = (q.x - d[i].x) ** 2 + (q.y - d[i].y) ** 2; if (e > m) { m = e; at = i; } } return { m, at }; };
  let w = worst();
  if (w.m > err && w.m < err * 16) for (let k = 0; k < 5 && w.m > err; k++) { u = u.map((v, i) => newton(c, d[i], v)); c = bez(d, u, t1, t2); w = worst(); }
  if (w.m <= err || depth > 40) { out.push(c); return; }
  const i = clamp(w.at, 1, d.length - 2);
  let t = norm(sub(d[Math.max(0, i - 1)], d[Math.min(d.length - 1, i + 1)]));
  if (!len(t)) t = { x: 1, y: 0 };
  fitRec(d.slice(0, i + 1), t1, t, err, out, depth + 1);
  fitRec(d.slice(i), mul(t, -1), t2, err, out, depth + 1);
}
/** Fit anchors to a freehand polyline. tol is the allowed deviation; turns sharper than cornerDeg stay corners. */
export function fitPath(raw: readonly Pt[], tol: number, closed = false, cornerDeg = 60): SubPath {
  const d: Pt[] = [];
  for (const p of raw) if (!d.length || dist(p, d[d.length - 1]) > 1e-3) d.push({ x: p.x, y: p.y });
  if (closed && d.length > 2 && dist(d[0], d[d.length - 1]) < 1e-3) d.pop();
  if (d.length < 2) return { closed: false, pts: d.map(corner) };
  if (d.length === 2) return { closed: false, pts: d.map(corner) };
  // corners: compare directions over a short window on both sides
  const n = d.length, win = Math.max(tol * 2.5, 2), cos = Math.cos(cornerDeg * Math.PI / 180);
  const look = (i: number, s: number): Pt | null => { let L = 0, k = i; for (;;) { let q = k + s; if (closed) q = (q + n) % n; else if (q < 0 || q >= n) return k === i ? null : sub(d[k], d[i]); L += dist(d[q], d[k]); k = q; if (L >= win || k === i) return sub(d[k], d[i]); } };
  const turn = d.map((_, i) => { const a = look(i, -1), b = look(i, 1); return a && b ? dot(norm(mul(a, -1)), norm(b)) : 1; });
  const cs: number[] = [];
  for (let i = 0; i < n; i++) {
    if (turn[i] >= cos) continue;
    // keep the sharpest point of each run
    let peak = true;
    for (let k = -4; k <= 4 && peak; k++) { const j = closed ? (i + k + n) % n : i + k; if (k && j >= 0 && j < n && (turn[j] < turn[i] || (turn[j] === turn[i] && k < 0))) peak = false; }
    if (peak) cs.push(i);
  }
  const tangent = (i: number, dir: 1 | -1): Pt => { const v = look(i, dir); return v && len(v) ? norm(v) : { x: dir, y: 0 }; };
  const runs: { pts: Pt[]; t1: Pt; t2: Pt }[] = [];
  if (closed) {
    const loop = cs.length ? cs : [0];
    loop.forEach((s, k) => {
      const e = loop[(k + 1) % loop.length], idx: number[] = [];
      let i = s;
      do { idx.push(i); i = (i + 1) % n; } while (i !== e);
      idx.push(e);
      const smoothSeam = !cs.length;
      const t = smoothSeam ? norm(sub(d[1 % n], d[n - 1])) : null;
      runs.push({ pts: idx.map((q) => d[q]), t1: t ?? tangent(s, 1), t2: t ? mul(t, -1) : tangent(e, -1) });
    });
  } else {
    const b = [0, ...cs.filter((c) => c > 0 && c < n - 1), n - 1];
    for (let k = 0; k < b.length - 1; k++) runs.push({ pts: d.slice(b[k], b[k + 1] + 1), t1: tangent(b[k], 1), t2: tangent(b[k + 1], -1) });
  }
  const pts: Anchor[] = [];
  let first: Anchor | null = null;
  runs.forEach((r) => {
    const cu: Cubic[] = [];
    fitRec(r.pts, r.t1, r.t2, tol * tol, cu);
    cu.forEach((c, i) => {
      const flat = Math.abs(cross({ x: c[2] - c[0], y: c[3] - c[1] }, { x: c[6] - c[0], y: c[7] - c[1] })) + Math.abs(cross({ x: c[4] - c[0], y: c[5] - c[1] }, { x: c[6] - c[0], y: c[7] - c[1] })) < 0.02 * dist({ x: c[0], y: c[1] }, { x: c[6], y: c[7] }) ** 2 && cu.length === 1 && r.pts.length > 1 && maxDev(r.pts) < tol * 0.5;
      const o = flat ? { x: 0, y: 0 } : { x: c[2] - c[0], y: c[3] - c[1] }, q = flat ? { x: 0, y: 0 } : { x: c[4] - c[6], y: c[5] - c[7] };
      if (!pts.length) { first = anchor(c[0], c[1], 0, 0, o.x, o.y); pts.push(first); }
      else { const l = pts[pts.length - 1]; l.ox = o.x; l.oy = o.y; l.smooth = i > 0; }
      pts.push(anchor(c[6], c[7], q.x, q.y));
    });
  });
  if (closed && pts.length > 2) {
    const l = pts.pop()!;
    first!.ix = l.ix; first!.iy = l.iy; first!.smooth = !cs.length;
  }
  return { closed, pts };
}
function maxDev(p: readonly Pt[]): number {
  const a = p[0], b = p[p.length - 1], L = dist(a, b) || 1;
  let m = 0;
  for (const q of p) m = Math.max(m, Math.abs(cross(sub(b, a), sub(q, a))) / L);
  return m;
}
/** Smooth curve through points (Catmull-Rom style handles), used by the curvature pen and spirals. */
export function throughPoints(p: readonly (Pt & { corner?: boolean })[], closed: boolean): SubPath {
  const n = p.length;
  if (n < 3) return { closed: false, pts: p.map((q) => corner(q)) };
  return { closed, pts: p.map((q, i) => {
    const a = p[closed ? (i - 1 + n) % n : Math.max(0, i - 1)], b = p[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    if (q.corner) return corner(q);
    if (!closed && (i === 0 || i === n - 1)) {
      // end handles aim at the neighbour's handle for a natural finish
      const m = p[i === 0 ? 1 : n - 2], o = p[i === 0 ? Math.min(2, n - 1) : Math.max(0, n - 3)], t = norm(sub(o, q)), k = dist(q, m) / 3, h = m.corner ? { x: 0, y: 0 } : sub(sub(m, mul(t, k)), q), g = mul(h, 0.5);
      return i === 0 ? anchor(q.x, q.y, 0, 0, g.x, g.y, true) : anchor(q.x, q.y, g.x, g.y, 0, 0, true);
    }
    const da = dist(q, a), db = dist(q, b), u = norm(sub(a, q)), v = norm(sub(b, q));
    let t = sub(v, u);
    t = len(t) < 1e-6 ? { x: -v.y, y: v.x } : norm(t);
    return anchor(q.x, q.y, -t.x * da / 2.8, -t.y * da / 2.8, t.x * db / 2.8, t.y * db / 2.8, true);
  }) };
}

/* ---- live shapes ------------------------------------------------------- */
const K = 0.5522847498;
export function ellipseSub(cx: number, cy: number, rx: number, ry: number): SubPath {
  return { closed: true, pts: [
    anchor(cx, cy - ry, -rx * K, 0, rx * K, 0, true), anchor(cx + rx, cy, 0, -ry * K, 0, ry * K, true),
    anchor(cx, cy + ry, rx * K, 0, -rx * K, 0, true), anchor(cx - rx, cy, 0, ry * K, 0, -ry * K, true),
  ] };
}
export function rectSub(x: number, y: number, w: number, h: number, r: readonly number[] = [0, 0, 0, 0]): SubPath {
  const m = Math.min(Math.abs(w), Math.abs(h)) / 2, [a, b, c, d] = r.map((v) => clamp(v, 0, m));
  const pts: Anchor[] = [];
  const put = (px: number, py: number, rr: number, ux: number, uy: number, vx: number, vy: number) => {
    // u points back along the incoming edge, v forward along the outgoing one
    if (rr < 1e-6) { pts.push(anchor(px, py)); return; }
    const k = rr * (1 - K);
    pts.push(anchor(px + ux * rr, py + uy * rr, 0, 0, -ux * (rr - k), -uy * (rr - k), false), anchor(px + vx * rr, py + vy * rr, -vx * (rr - k), -vy * (rr - k), 0, 0, false));
  };
  put(x, y, a, 0, 1, 1, 0); put(x + w, y, b, -1, 0, 0, 1); put(x + w, y + h, c, 0, -1, -1, 0); put(x, y + h, d, 1, 0, 0, -1);
  return { closed: true, pts };
}
/** Round every corner of a straight-sided polygon. */
export function roundPoly(p: readonly Pt[], r: number): SubPath {
  if (r <= 0) return polySub(p, true);
  const n = p.length, pts: Anchor[] = [];
  p.forEach((q, i) => {
    const a = p[(i - 1 + n) % n], b = p[(i + 1) % n], u = norm(sub(a, q)), v = norm(sub(b, q)), th = Math.acos(clamp(dot(u, v), -1, 1));
    if (th < 0.01 || th > Math.PI - 0.01) { pts.push(corner(q)); return; }
    const t = Math.min(r / Math.tan(th / 2), dist(q, a) / 2, dist(q, b) / 2), rr = t * Math.tan(th / 2), k = (4 / 3) * Math.tan((Math.PI - th) / 4) * rr;
    pts.push(anchor(q.x + u.x * t, q.y + u.y * t, 0, 0, -u.x * k, -u.y * k), anchor(q.x + v.x * t, q.y + v.y * t, -v.x * k, -v.y * k, 0, 0));
  });
  return { closed: true, pts };
}
export function polygonPts(cx: number, cy: number, r: number, n: number, rot: number): Pt[] {
  return Array.from({ length: n }, (_, i) => { const a = rot - Math.PI / 2 + (i * 2 * Math.PI) / n; return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) }; });
}
export function starPts(cx: number, cy: number, r1: number, r2: number, n: number, rot: number): Pt[] {
  return Array.from({ length: n * 2 }, (_, i) => { const a = rot - Math.PI / 2 + (i * Math.PI) / n, r = i & 1 ? r2 : r1; return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) }; });
}
export function liveSubs(l: LiveShape): SubPath[] {
  let s: SubPath[];
  switch (l.k) {
    case 'rect': s = [rectSub(l.x, l.y, l.w, l.h, l.r)]; break;
    case 'ellipse': {
      const cx = l.x + l.w / 2, cy = l.y + l.h / 2, a0 = l.a0 ?? 0, a1 = l.a1 ?? 360, sweep = (((a1 - a0) % 360) + 360) % 360;
      if (!sweep) { s = [ellipseSub(cx, cy, l.w / 2, l.h / 2)]; break; }
      const n = Math.ceil(sweep / 90), st = (sweep * Math.PI) / 180 / n, k = (4 / 3) * Math.tan(st / 4), pts: Anchor[] = [];
      for (let i = 0; i <= n; i++) { const t = (a0 * Math.PI) / 180 + i * st, c = Math.cos(t), z = Math.sin(t), rx = l.w / 2, ry = l.h / 2; pts.push(anchor(cx + rx * c, cy + ry * z, i ? z * k * rx : 0, i ? -c * k * ry : 0, i < n ? -z * k * rx : 0, i < n ? c * k * ry : 0, i > 0 && i < n)); }
      pts.push(anchor(cx, cy));
      s = [{ closed: true, pts }]; break;
    }
    case 'polygon': {
      const p = l.star ? starPts(l.cx, l.cy, l.r, l.r * (1 - l.star), l.n, l.rot) : polygonPts(l.cx, l.cy, l.r, l.n, l.rot);
      s = [l.smooth ? throughPoints(p, true) : roundPoly(p, l.cr ?? 0)]; break;
    }
    case 'star': s = [polySub(starPts(l.cx, l.cy, l.r1, l.r2, l.n, l.rot), true)]; break;
    case 'line': s = [polySub([l.a, l.b], false)]; break;
  }
  return l.m ? mapSubs(s, l.m) : s;
}

/* ---- canvas and SVG ---------------------------------------------------- */
interface PathSink { moveTo(x: number, y: number): void; lineTo(x: number, y: number): void; bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number): void; closePath(): void }
export function trace(ctx: PathSink, subs: readonly SubPath[]): void {
  for (const s of subs) {
    if (!s.pts.length) continue;
    ctx.moveTo(s.pts[0].x, s.pts[0].y);
    for (let i = 0; i < segCount(s); i++) { const c = segAt(s, i); if (isLine(c)) ctx.lineTo(c[6], c[7]); else ctx.bezierCurveTo(c[2], c[3], c[4], c[5], c[6], c[7]); }
    if (s.closed) ctx.closePath();
  }
}
const p2d = new WeakMap<readonly SubPath[], Path2D>();
export function path2D(subs: readonly SubPath[]): Path2D {
  let p = p2d.get(subs);
  if (!p) { p = new Path2D(); trace(p, subs); p2d.set(subs, p); }
  return p;
}
const f3 = (n: number) => String(Math.round(n * 1000) / 1000);
export function toSvg(subs: readonly SubPath[]): string {
  let o = '';
  for (const s of subs) {
    if (!s.pts.length) continue;
    o += `M${f3(s.pts[0].x)} ${f3(s.pts[0].y)}`;
    for (let i = 0; i < segCount(s); i++) { const c = segAt(s, i); o += isLine(c) ? `L${f3(c[6])} ${f3(c[7])}` : `C${[c[2], c[3], c[4], c[5], c[6], c[7]].map(f3).join(' ')}`; }
    if (s.closed) o += 'Z';
  }
  return o;
}
/** Parse SVG path data, arcs included. */
export function fromSvg(d: string): SubPath[] {
  const tok = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [], out: SubPath[] = [];
  let i = 0, x = 0, y = 0, sx = 0, sy = 0, cmd = '', cur: SubPath | null = null, lx = 0, ly = 0, prev = '';
  const num = () => parseFloat(tok[i++]);
  // arc flags may be glued to the next number
  const flag = () => { const t = tok[i]; if (t.length > 1 && /^[01]/.test(t) && !/^[01]\.?$/.test(t)) { tok[i] = t.slice(1); return +t[0]; } i++; return +t; };
  const last = () => cur!.pts[cur!.pts.length - 1];
  const line = (nx: number, ny: number) => { if (!cur) move(x, y); cur!.pts.push(anchor(nx, ny)); x = nx; y = ny; };
  const move = (nx: number, ny: number) => { cur = { closed: false, pts: [anchor(nx, ny)] }; out.push(cur); x = sx = nx; y = sy = ny; };
  const curve = (a: number, b: number, c: number, e: number, nx: number, ny: number) => { if (!cur) move(x, y); const l = last(); l.ox = a - l.x; l.oy = b - l.y; cur!.pts.push(anchor(nx, ny, c - nx, e - ny)); lx = c; ly = e; x = nx; y = ny; };
  while (i < tok.length) {
    if (/[a-zA-Z]/.test(tok[i])) cmd = tok[i++];
    const r = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), ox = r ? x : 0, oy = r ? y : 0;
    if (C === 'Z') {
      const s = cur as SubPath | null;
      if (s) { s.closed = true; const l = s.pts[s.pts.length - 1], f = s.pts[0]; if (s.pts.length > 1 && dist(l, f) < 1e-6) { f.ix = l.ix; f.iy = l.iy; s.pts.pop(); } }
      x = sx; y = sy; cur = null; prev = C; continue;
    }
    if (i >= tok.length) break;
    switch (C) {
      case 'M': move(ox + num(), oy + num()); cmd = r ? 'l' : 'L'; break;
      case 'L': line(ox + num(), oy + num()); break;
      case 'H': line(ox + num(), y); break;
      case 'V': line(x, oy + num()); break;
      case 'C': curve(ox + num(), oy + num(), ox + num(), oy + num(), ox + num(), oy + num()); break;
      case 'S': { const a = /[CS]/.test(prev) ? 2 * x - lx : x, b = /[CS]/.test(prev) ? 2 * y - ly : y; curve(a, b, ox + num(), oy + num(), ox + num(), oy + num()); break; }
      case 'Q': case 'T': {
        const px = C === 'Q' ? ox + num() : /[QT]/.test(prev) ? 2 * x - lx : x, py = C === 'Q' ? oy + num() : /[QT]/.test(prev) ? 2 * y - ly : y, nx = ox + num(), ny = oy + num(), x0 = x, y0 = y;
        curve(x0 + (2 / 3) * (px - x0), y0 + (2 / 3) * (py - y0), nx + (2 / 3) * (px - nx), ny + (2 / 3) * (py - ny), nx, ny); lx = px; ly = py; break;
      }
      case 'A': { const rx = num(), ry = num(), rot = num(), la = flag(), sw = flag(), nx = ox + num(), ny = oy + num(); for (const c of arcTo(x, y, rx, ry, rot, la, sw, nx, ny)) curve(c[2], c[3], c[4], c[5], c[6], c[7]); if (dist({ x, y }, { x: nx, y: ny }) > 1e-6) line(nx, ny); break; }
      default: i++;
    }
    prev = C;
  }
  for (const s of out) for (const p of s.pts) if ((p.ix || p.iy) && (p.ox || p.oy)) { const a = norm({ x: p.ix, y: p.iy }), b = norm({ x: p.ox, y: p.oy }); p.smooth = dot(a, b) < -0.999; }
  return out.filter((s) => s.pts.length > 0);
}
function arcTo(x1: number, y1: number, rx: number, ry: number, deg: number, la: number, sw: number, x2: number, y2: number): Cubic[] {
  rx = Math.abs(rx); ry = Math.abs(ry);
  if (!rx || !ry) return [];
  const f = (deg * Math.PI) / 180, c = Math.cos(f), s = Math.sin(f), dx = (x1 - x2) / 2, dy = (y1 - y2) / 2, px = c * dx + s * dy, py = -s * dx + c * dy;
  const l = (px * px) / (rx * rx) + (py * py) / (ry * ry);
  if (l > 1) { rx *= Math.sqrt(l); ry *= Math.sqrt(l); }
  const q = Math.sqrt(Math.max(0, (rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px) / (rx * rx * py * py + ry * ry * px * px || 1e-12))) * (la === sw ? -1 : 1);
  const cx1 = (q * rx * py) / ry, cy1 = (-q * ry * px) / rx, cx = c * cx1 - s * cy1 + (x1 + x2) / 2, cy = s * cx1 + c * cy1 + (y1 + y2) / 2;
  const a0 = Math.atan2((py - cy1) / ry, (px - cx1) / rx);
  let da = Math.atan2((-py - cy1) / ry, (-px - cx1) / rx) - a0;
  if (sw && da < 0) da += 2 * Math.PI; else if (!sw && da > 0) da -= 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(da) / (Math.PI / 2) - 1e-9)), st = da / n, k = (4 / 3) * Math.tan(st / 4), out: Cubic[] = [];
  const P = (u: number, v: number): Pt => ({ x: c * rx * u - s * ry * v + cx, y: s * rx * u + c * ry * v + cy });
  for (let i = 0; i < n; i++) {
    const t = a0 + i * st, e = t + st, p0 = P(Math.cos(t), Math.sin(t)), p1 = P(Math.cos(t) - k * Math.sin(t), Math.sin(t) + k * Math.cos(t)), p2 = P(Math.cos(e) + k * Math.sin(e), Math.sin(e) - k * Math.cos(e)), p3 = P(Math.cos(e), Math.sin(e));
    out.push([p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y]);
  }
  return out;
}
/** Signed area of a subpath; positive is clockwise on screen. */
export function areaOf(s: SubPath): number {
  const n = s.pts.length;
  if (!segCount(s)) return 0;
  const closed = s.closed ? s : { ...s, closed: true, pts: s.pts.map((p, i) => (i === 0 ? { ...p, ix: 0, iy: 0 } : i === n - 1 ? { ...p, ox: 0, oy: 0 } : p)) };
  let a = 0;
  for (let i = 0; i < n; i++) {
    // Green's theorem on a cubic, in closed form
    let [x0, y0, x1, y1, x2, y2, x3, y3] = segAt(closed, i);
    if (x1 === x0 && y1 === y0 && x2 === x3 && y2 === y3) { x1 = x0 + (x3 - x0) / 3; y1 = y0 + (y3 - y0) / 3; x2 = x0 + ((x3 - x0) * 2) / 3; y2 = y0 + ((y3 - y0) * 2) / 3; }
    a += (3 * ((y3 - y0) * (x1 + x2) - (x3 - x0) * (y1 + y2) + y1 * (x0 - x2) - x1 * (y0 - y2) + y3 * (x2 + x0 / 3) - x3 * (y2 + y0 / 3))) / 20;
  }
  return a;
}
/** Is a point inside the filled region? */
export function hitFill(subs: readonly SubPath[], x: number, y: number, rule: 'evenodd' | 'nonzero' = 'nonzero'): boolean {
  let w = 0, c = 0;
  for (const s of subs) {
    const p = flatPts(s, 0.5);
    for (let i = 0; i < p.length; i++) {
      const a = p[i], b = p[(i + 1) % p.length];
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) { c++; w += b.y > a.y ? 1 : -1; }
    }
  }
  return rule === 'evenodd' ? (c & 1) === 1 : w !== 0;
}
export const anchorPts = (subs: readonly SubPath[]): Pt[] => subs.flatMap((s) => s.pts.map((p) => ({ x: p.x, y: p.y })));
export const polyBounds = (subs: readonly SubPath[]): Rect | null => boundsOf(anchorPts(subs));
export const handleIn = (p: Anchor): Pt => add(p, { x: p.ix, y: p.iy });
export const handleOut = (p: Anchor): Pt => add(p, { x: p.ox, y: p.oy });
/** Keep the part of an open subpath between two arc-length positions. */
export function trimSub(s: SubPath, d0: number, d1: number): SubPath {
  const w = new Walker(s, 0.1);
  d0 = clamp(d0, 0, w.total); d1 = clamp(d1, d0, w.total);
  if (d0 <= 0 && d1 >= w.total) return s;
  const a = w.at(d0), b = w.at(d1), cs: Cubic[] = [];
  for (let i = a.seg; i <= b.seg; i++) {
    let c = segAt(s, i);
    const t0 = i === a.seg ? a.t : 0, t1 = i === b.seg ? b.t : 1;
    if (t1 <= t0) continue;
    if (t0 > 0) c = cubicSplit(c, t0)[1];
    if (t1 < 1) c = cubicSplit(c, (t1 - t0) / (1 - t0))[0];
    cs.push(c);
  }
  if (!cs.length) return { closed: false, pts: [] };
  const pts = cs.map((c, i) => anchor(c[0], c[1], i ? cs[i - 1][4] - cs[i - 1][6] : 0, i ? cs[i - 1][5] - cs[i - 1][7] : 0, c[2] - c[0], c[3] - c[1], i > 0));
  const l = cs[cs.length - 1];
  pts.push(anchor(l[6], l[7], l[4] - l[6], l[5] - l[7], 0, 0));
  return { closed: false, pts };
}
