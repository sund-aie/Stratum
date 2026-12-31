/**
 * Planar map of Bezier paths.
 *
 * Every curve is cut wherever it meets another, the pieces become edges of a graph, and walking the
 * graph yields the enclosed faces. Pathfinder, Shape Builder, Live Paint and the Knife all work on
 * these faces, and because pieces are exact sub-curves nothing is approximated by polygons.
 */
import type { Anchor, SubPath } from '../model/types';
import { boundsOf, dist, inPoly, type Pt, type Rect } from './geom';
import { anchor, areaOf, cubicBounds, cubicPt, cubicSplit, cubicTan, flatPts, hitFill, isLine, nearestOn, segAt, segCount, type Cubic } from './path';

const EPS = 0.01;

/* ---- curve intersections ----------------------------------------------- */
const over = (a: Rect, b: Rect, e: number) => a.x <= b.x + b.w + e && b.x <= a.x + a.w + e && a.y <= b.y + b.h + e && b.y <= a.y + a.h + e;
const chordDev = (c: Cubic) => {
  const dx = c[6] - c[0], dy = c[7] - c[1], L = Math.hypot(dx, dy);
  if (L < 1e-9) return Math.max(Math.hypot(c[2] - c[0], c[3] - c[1]), Math.hypot(c[4] - c[0], c[5] - c[1]));
  return Math.max(Math.abs((c[2] - c[0]) * dy - (c[3] - c[1]) * dx), Math.abs((c[4] - c[0]) * dy - (c[5] - c[1]) * dx)) / L;
};
export interface Hit { ta: number; tb: number; p: Pt }
export function intersect(a: Cubic, b: Cubic): Hit[] {
  const out: Hit[] = [];
  let work = 0;
  const la = isLine(a), lb = isLine(b);
  const add = (ta: number, tb: number) => {
    // Newton on A(ta) = B(tb)
    for (let k = 0; k < 8; k++) {
      const p = cubicPt(a, ta), q = cubicPt(b, tb), ex = q.x - p.x, ey = q.y - p.y;
      if (Math.hypot(ex, ey) < 1e-9) break;
      const d = deriv(a, ta), e = deriv(b, tb), det = -d.x * e.y + d.y * e.x;
      if (Math.abs(det) < 1e-9) break;
      const da = (-ex * e.y + ey * e.x) / det, db = (d.x * ey - d.y * ex) / det;
      ta += Math.max(-0.1, Math.min(0.1, da)); tb += Math.max(-0.1, Math.min(0.1, db));
    }
    if (ta < -1e-4 || ta > 1.0001 || tb < -1e-4 || tb > 1.0001) return;
    ta = Math.max(0, Math.min(1, ta)); tb = Math.max(0, Math.min(1, tb));
    const p = cubicPt(a, ta), q = cubicPt(b, tb);
    if (dist(p, q) > EPS * 5) return;
    if (!out.some((h) => dist(h.p, p) < EPS && Math.abs(h.ta - ta) < 0.02)) out.push({ ta, tb, p });
  };
  const rec = (p: Cubic, q: Cubic, a0: number, a1: number, b0: number, b1: number, depth: number) => {
    if (++work > 4000) return;
    if (!over(cubicBounds(p), cubicBounds(q), EPS)) return;
    const fp = la || chordDev(p) < 0.02, fq = lb || chordDev(q) < 0.02;
    if ((fp && fq) || depth > 26) {
      const x1 = p[0], y1 = p[1], x2 = p[6], y2 = p[7], x3 = q[0], y3 = q[1], x4 = q[6], y4 = q[7];
      const d = (x2 - x1) * (y4 - y3) - (y2 - y1) * (x4 - x3), L = Math.hypot(x2 - x1, y2 - y1) * Math.hypot(x4 - x3, y4 - y3);
      if (Math.abs(d) < 1e-7 * L + 1e-15) return; // parallel: shared runs are found from the end points
      const s = ((x3 - x1) * (y4 - y3) - (y3 - y1) * (x4 - x3)) / d, t = ((x3 - x1) * (y2 - y1) - (y3 - y1) * (x2 - x1)) / d, m = 0.05;
      if (s < -m || s > 1 + m || t < -m || t > 1 + m) return;
      add(a0 + (a1 - a0) * (la ? lineParam(s) : s), b0 + (b1 - b0) * (lb ? lineParam(t) : t));
      return;
    }
    const am = (a0 + a1) / 2, bm = (b0 + b1) / 2;
    if (fq || (!fp && size(p) >= size(q))) { const [l, r] = cubicSplit(p, 0.5); rec(l, q, a0, am, b0, b1, depth + 1); rec(r, q, am, a1, b0, b1, depth + 1); }
    else { const [l, r] = cubicSplit(q, 0.5); rec(p, l, a0, a1, b0, bm, depth + 1); rec(p, r, a0, a1, bm, b1, depth + 1); }
  };
  rec(a, b, 0, 1, 0, 1, 0);
  return out;
}
const size = (c: Cubic) => { const b = cubicBounds(c); return b.w + b.h; };
const deriv = (c: Cubic, t: number): Pt => { const u = 1 - t; return { x: 3 * (u * u * (c[2] - c[0]) + 2 * u * t * (c[4] - c[2]) + t * t * (c[6] - c[4])), y: 3 * (u * u * (c[3] - c[1]) + 2 * u * t * (c[5] - c[3]) + t * t * (c[7] - c[5])) }; };
/** A cubic whose handles sit on its anchors moves as 3t^2 - 2t^3; invert that. */
function lineParam(u: number): number {
  u = Math.max(0, Math.min(1, u));
  let t = u;
  for (let k = 0; k < 20; k++) { const g = 6 * t * (1 - t); if (g < 1e-9) break; const n = t - (3 * t * t - 2 * t * t * t - u) / g; if (Math.abs(n - t) < 1e-13) { t = n; break; } t = Math.max(0, Math.min(1, n)); }
  return t;
}

/* ---- graph ------------------------------------------------------------- */
export interface Edge { a: number; b: number; c: Cubic; /** index of the source path */ src: number[] }
interface Half { e: number; rev: boolean; from: number; to: number; ang: number; far: number; next: number; face: number }
export interface Face {
  id: number;
  /** Closed boundaries; the first is the outer one, the rest are holes. */
  subs: SubPath[];
  halves: number[];
  /** A point strictly inside. */ at: Pt;
  area: number; bounds: Rect;
}
export interface Planar { nodes: Pt[]; edges: Edge[]; halves: Half[]; faces: Face[]; /** pieces that bound nothing */ loose: Edge[] }

const subCubic = (c: Cubic, a: number, b: number): Cubic => { if (a <= 0 && b >= 1) return c; if (isLine(c)) { const p = cubicPt(c, a), q = cubicPt(c, b); return [p.x, p.y, p.x, p.y, q.x, q.y, q.x, q.y]; } const r = a > 0 ? cubicSplit(c, a)[1] : c; return b < 1 ? cubicSplit(r, (b - a) / (1 - a))[0] : r; };
const revCubic = (c: Cubic): Cubic => [c[6], c[7], c[4], c[5], c[2], c[3], c[0], c[1]];

export function planar(paths: readonly (readonly SubPath[])[], closeOpen = false): Planar {
  interface Seg { c: Cubic; src: number; cuts: number[]; box: Rect }
  const segs: Seg[] = [];
  paths.forEach((subs, src) => subs.forEach((s0) => {
    const s = closeOpen && !s0.closed && s0.pts.length > 2 ? { ...s0, closed: true } : s0;
    for (let i = 0; i < segCount(s); i++) {
      const c = segAt(s, i);
      if (Math.hypot(c[0] - c[6], c[1] - c[7]) < 1e-9 && isLine(c)) continue;
      // halving a strongly bent segment exposes its self-intersection as an ordinary crossing
      const ta = cubicTan(c, 0), tb = cubicTan(c, 1), bent = !isLine(c) && ta.x * tb.x + ta.y * tb.y < 0.2;
      for (const q of bent ? cubicSplit(c, 0.5) : [c]) segs.push({ c: q, src, cuts: [], box: cubicBounds(q) });
    }
  }));
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
    const A = segs[i], B = segs[j];
    if (!over(A.box, B.box, EPS)) continue;
    for (const h of intersect(A.c, B.c)) { A.cuts.push(h.ta); B.cuts.push(h.tb); }
    // T-junctions and shared runs: ends of one lying on the other
    for (const [P, Q] of [[A, B], [B, A]] as const) for (const t of [0, 1]) {
      const p = cubicPt(P.c, t);
      if (!over({ x: p.x, y: p.y, w: 0, h: 0 }, Q.box, EPS)) continue;
      const n = nearestOn([{ closed: false, pts: [anchor(Q.c[0], Q.c[1], 0, 0, Q.c[2] - Q.c[0], Q.c[3] - Q.c[1]), anchor(Q.c[6], Q.c[7], Q.c[4] - Q.c[6], Q.c[5] - Q.c[7])] }], p);
      if (n && n.d < EPS) Q.cuts.push(n.t);
    }
  }
  const nodes: Pt[] = [], grid = new Map<string, number[]>(), G = 0.05;
  const node = (p: Pt): number => {
    const gx = Math.floor(p.x / G), gy = Math.floor(p.y / G);
    for (let y = gy - 1; y <= gy + 1; y++) for (let x = gx - 1; x <= gx + 1; x++) for (const i of grid.get(`${x},${y}`) ?? []) if (dist(nodes[i], p) < EPS * 2.5) return i;
    nodes.push({ x: p.x, y: p.y });
    const k = `${gx},${gy}`;
    grid.get(k)?.push(nodes.length - 1) ?? grid.set(k, [nodes.length - 1]);
    return nodes.length - 1;
  };
  const edges: Edge[] = [], byEnds = new Map<string, number[]>();
  for (const s of segs) {
    const ts = [0, ...s.cuts.filter((t) => t > 1e-7 && t < 1 - 1e-7).sort((a, b) => a - b), 1];
    let t0 = 0;
    for (let k = 1; k < ts.length; k++) {
      const t1 = ts[k];
      if (k < ts.length - 1 && (dist(cubicPt(s.c, t0), cubicPt(s.c, t1)) < EPS * 2 && t1 - t0 < 0.05)) continue;
      if (t1 < 1 && dist(cubicPt(s.c, t1), cubicPt(s.c, 1)) < EPS * 2 && 1 - t1 < 0.05) continue;
      let c = subCubic(s.c, t0, t1);
      t0 = t1;
      const a = node({ x: c[0], y: c[1] }), b = node({ x: c[6], y: c[7] });
      if (a === b && size(c) < EPS * 6) continue;
      // snap ends onto the shared nodes, carrying the handles along
      const na = nodes[a], nb = nodes[b], line = isLine(c);
      c = [na.x, na.y, line ? na.x : c[2] + na.x - c[0], line ? na.y : c[3] + na.y - c[1], line ? nb.x : c[4] + nb.x - c[6], line ? nb.y : c[5] + nb.y - c[7], nb.x, nb.y];
      const key = a < b ? `${a}-${b}` : `${b}-${a}`, m = cubicPt(c, 0.5), dup = (byEnds.get(key) ?? []).find((i) => nearestOn([edgeSub(edges[i].c)], m)!.d < EPS * 4);
      if (dup !== undefined) { if (!edges[dup].src.includes(s.src)) edges[dup].src.push(s.src); continue; }
      edges.push({ a, b, c, src: [s.src] });
      byEnds.get(key)?.push(edges.length - 1) ?? byEnds.set(key, [edges.length - 1]);
    }
  }
  // dangling pieces never bound a face
  const deg = new Int32Array(nodes.length), live = new Uint8Array(edges.length).fill(1);
  edges.forEach((e) => { deg[e.a]++; deg[e.b]++; });
  for (let again = true; again;) { again = false; edges.forEach((e, i) => { if (live[i] && e.a !== e.b && (deg[e.a] === 1 || deg[e.b] === 1)) { live[i] = 0; deg[e.a]--; deg[e.b]--; again = true; } }); }

  const halves: Half[] = [], at: number[][] = nodes.map(() => []), twin = (h: number) => h ^ 1;
  edges.forEach((e, i) => {
    for (const rev of [false, true]) {
      const c = rev ? revCubic(e.c) : e.c, L = size(c), near = probe(c, Math.min(0.4, L * 0.1)), far = probe(c, Math.min(4, L * 0.35)), o = { x: c[0], y: c[1] };
      halves.push({ e: i, rev, from: rev ? e.b : e.a, to: rev ? e.a : e.b, ang: Math.atan2(near.y - o.y, near.x - o.x), far: Math.atan2(far.y - o.y, far.x - o.x), next: -1, face: -1 });
      if (live[i]) at[rev ? e.b : e.a].push(halves.length - 1);
    }
  });
  const rank = new Int32Array(halves.length);
  for (const l of at) {
    l.sort((p, q) => {
      const A = halves[p], B = halves[q];
      let d = A.ang - B.ang;
      if (Math.abs(d) < 2e-3 || Math.abs(Math.abs(d) - 2 * Math.PI) < 2e-3) { d = A.far - B.far; if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; }
      return d;
    });
    l.forEach((h, i) => { rank[h] = i; });
  }
  halves.forEach((h, i) => { if (!live[h.e]) return; const l = at[h.to], r = rank[twin(i)]; h.next = l[(r - 1 + l.length) % l.length]; });
  // walk the loops
  const loops: { hs: number[]; area: number; poly: Pt[] }[] = [];
  const seen = new Uint8Array(halves.length);
  halves.forEach((h, i) => {
    if (seen[i] || h.next < 0) return;
    const hs: number[] = [];
    let k = i, guard = 0;
    while (!seen[k] && guard++ < halves.length + 1) { seen[k] = 1; hs.push(k); k = halves[k].next; }
    const s = loopSub(edges, halves, hs);
    loops.push({ hs, area: areaOf(s), poly: flatPts(s, 0.05) });
  });
  const inner = loops.filter((l) => l.area > 1e-3), outer = loops.filter((l) => l.area < -1e-3);
  const faces: Face[] = inner.map((l, id) => { l.hs.forEach((h) => { halves[h].face = id; }); return { id, subs: [loopSub(edges, halves, l.hs)], halves: l.hs.slice(), at: { x: 0, y: 0 }, area: l.area, bounds: boundsOf(l.poly)! }; });
  // the outside of each connected cluster is a hole in the smallest face that contains it
  for (const o of outer) {
    const p = o.poly[0], comp = new Set(o.hs.map((h) => halves[h].e));
    let best = -1;
    inner.forEach((l, i) => { if (l.hs.some((h) => comp.has(halves[h].e))) return; if (l.area > -o.area - 1e-6 && inPoly(l.poly, p.x, p.y) && (best < 0 || l.area < inner[best].area)) best = i; });
    if (best >= 0) { faces[best].subs.push(loopSub(edges, halves, o.hs)); faces[best].halves.push(...o.hs); faces[best].area += o.area; o.hs.forEach((h) => { halves[h].face = best; }); }
  }
  for (const f of faces) f.at = interior(f.subs);
  return { nodes, edges, halves, faces, loose: edges.filter((_, i) => !live[i]) };
}
const probe = (c: Cubic, d: number): Pt => { let lo = 0, hi = 1; const o = { x: c[0], y: c[1] }; if (isLine(c)) { const L = Math.hypot(c[6] - c[0], c[7] - c[1]) || 1; return { x: c[0] + ((c[6] - c[0]) * d) / L, y: c[1] + ((c[7] - c[1]) * d) / L }; } for (let k = 1; k <= 16; k++) if (dist(cubicPt(c, k / 16), o) >= d) { hi = k / 16; lo = (k - 1) / 16; break; } for (let k = 0; k < 18; k++) { const m = (lo + hi) / 2; if (dist(cubicPt(c, m), o) < d) lo = m; else hi = m; } return cubicPt(c, hi); };
export const edgeSub = (c: Cubic): SubPath => ({ closed: false, pts: [anchor(c[0], c[1], 0, 0, c[2] - c[0], c[3] - c[1]), anchor(c[6], c[7], c[4] - c[6], c[5] - c[7])] });

/** Join consecutive pieces into one closed subpath, welding cuts that no longer matter. */
function loopSub(edges: readonly Edge[], halves: readonly Half[], hs: readonly number[]): SubPath {
  return weld(hs.map((h) => (halves[h].rev ? revCubic(edges[halves[h].e].c) : edges[halves[h].e].c)));
}
function weld(cs: Cubic[]): SubPath {
  const n = cs.length, pts: Anchor[] = cs.map((c, i) => { const p = cs[(i - 1 + n) % n]; return anchor(c[0], c[1], p[4] - p[6], p[5] - p[7], c[2] - c[0], c[3] - c[1]); });
  for (const p of pts) { const a = Math.hypot(p.ix, p.iy), b = Math.hypot(p.ox, p.oy); if (a > 1e-6 && b > 1e-6) p.smooth = (p.ix * p.ox + p.iy * p.oy) / (a * b) < -0.9995; }
  // drop anchors that merely sit on a straight run
  const keep = pts.filter((p, i) => {
    if (p.ix || p.iy || p.ox || p.oy) return true;
    const a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
    if (a.ox || a.oy || b.ix || b.iy) return true;
    const L = Math.hypot(b.x - a.x, b.y - a.y);
    return L < 1e-6 || Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / L > 1e-3 || (p.x - a.x) * (b.x - p.x) + (p.y - a.y) * (b.y - p.y) < 0;
  });
  return { closed: true, pts: keep.length > 2 ? keep : pts };
}
/** Rejoin the two halves of a curve that was cut, when they are still the same cubic. */
export function rejoin(s: SubPath): SubPath {
  let pts = s.pts.slice();
  for (let i = 0; i < pts.length && pts.length > 2; i++) {
    const n = pts.length, p = pts[i];
    if (!p.smooth || (!s.closed && (i === 0 || i === n - 1))) continue;
    const a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n], la = Math.hypot(p.ix, p.iy), lb = Math.hypot(p.ox, p.oy), t = la / (la + lb);
    if (t < 0.02 || t > 0.98 || a === b) continue;
    const c: Cubic = [a.x, a.y, a.x + a.ox / t, a.y + a.oy / t, b.x + b.ix / (1 - t), b.y + b.iy / (1 - t), b.x, b.y], q = cubicPt(c, t), [l] = cubicSplit(c, t);
    if (dist(q, p) > 0.02 || Math.hypot(l[4] - p.x - p.ix, l[5] - p.y - p.iy) > 0.05) continue;
    pts = pts.map((v) => (v === a ? { ...a, ox: c[2] - c[0], oy: c[3] - c[1] } : v === b ? { ...b, ix: c[4] - c[6], iy: c[5] - c[7] } : v)).filter((v) => v !== p);
    i = -1;
  }
  return { ...s, pts };
}
/** Point well inside a region given by its boundaries (even-odd). */
export function interior(subs: readonly SubPath[]): Pt {
  const polys = subs.map((s) => flatPts(s, 0.1)), b = boundsOf(polys.flat())!;
  let best = { x: b.x + b.w / 2, y: b.y + b.h / 2 }, bw = -1;
  for (const f of [0.5, 0.37, 0.63, 0.24, 0.77, 0.12, 0.88, 0.05, 0.95, 0.44, 0.56]) {
    const y = b.y + b.h * f + 1e-5, xs: number[] = [];
    for (const p of polys) for (let i = 0; i < p.length; i++) { const u = p[i], v = p[(i + 1) % p.length]; if (u.y > y !== v.y > y) xs.push(((v.x - u.x) * (y - u.y)) / (v.y - u.y) + u.x); }
    xs.sort((p, q) => p - q);
    for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > bw * (f === 0.5 ? 1 : 1.4)) { bw = xs[i + 1] - xs[i]; best = { x: (xs[i] + xs[i + 1]) / 2, y }; }
    if (bw > b.w * 0.25 && f !== 0.5) break;
  }
  return best;
}

/** Outline of a set of faces: keep only the edges with a selected face on exactly one side. */
export function mergeFaces(m: Planar, ids: ReadonlySet<number>): SubPath[] {
  const inside = (h: number) => m.halves[h].face >= 0 && ids.has(m.halves[h].face), use = new Set<number>();
  m.halves.forEach((h, i) => { if (h.next >= 0 && inside(i) && !inside(i ^ 1)) use.add(i); });
  const out: SubPath[] = [];
  while (use.size) {
    const first = use.values().next().value as number, cs: Cubic[] = [];
    let k = first, guard = 0;
    while (use.has(k) && guard++ < m.halves.length) {
      use.delete(k);
      const h = m.halves[k];
      cs.push(h.rev ? revCubic(m.edges[h.e].c) : m.edges[h.e].c);
      // continue with the next boundary edge around the shared node
      let n = h.next, g2 = 0;
      while (!(inside(n) && !inside(n ^ 1)) && g2++ < 1000) n = m.halves[n ^ 1].next;
      k = n;
    }
    if (cs.length) out.push(rejoin(weld(cs)));
  }
  return out;
}

/* ---- boolean operations ------------------------------------------------ */
export interface Region { subs: readonly SubPath[]; rule?: 'evenodd' | 'nonzero' }
export type BoolOp = 'unite' | 'intersect' | 'subtract' | 'exclude';
/** Faces covered by each input region, by index. */
export function cover(m: Planar, rs: readonly Region[]): number[][] {
  const closed = rs.map((r) => ({ subs: r.subs.map((s) => ({ ...s, closed: true })), rule: r.rule }));
  return m.faces.map((f) => closed.flatMap((r, i) => (hitFill(r.subs, f.at.x, f.at.y, r.rule) ? [i] : [])));
}
export function combine(op: BoolOp, rs: readonly Region[]): SubPath[] {
  const m = planar(rs.map((r) => r.subs), true), cv = cover(m, rs), ids = new Set<number>();
  cv.forEach((c, i) => {
    const on = op === 'unite' ? c.length > 0 : op === 'intersect' ? c.length === rs.length : op === 'subtract' ? c.includes(0) && c.length === 1 : (c.length & 1) === 1;
    if (on) ids.add(i);
  });
  return mergeFaces(m, ids);
}
