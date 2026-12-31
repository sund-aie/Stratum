/** Bendable grid of Bezier patches, the surface behind Warp. */
import type { Pt } from './geom';

/** Grid crossing with its four handles as offsets: right, down, left, up. */
export interface NetNode { x: number; y: number; h: [Pt, Pt, Pt, Pt] }
export interface Net { us: number[]; vs: number[]; n: NetNode[] }
const O = (): Pt => ({ x: 0, y: 0 });
/** Sample any smooth surface into a net. */
export function netFrom(f: (u: number, v: number) => Pt, us: readonly number[], vs: readonly number[]): Net {
  const e = 1e-4, n: NetNode[] = [], C = us.length, R = vs.length;
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    const u = us[c], v = vs[r], p = f(u, v), d = (du: number, dv: number, len: number): Pt => { const q = f(u + du * e, v + dv * e); return { x: ((q.x - p.x) / e) * (len / 3), y: ((q.y - p.y) / e) * (len / 3) }; };
    n.push({ ...p, h: [c < C - 1 ? d(1, 0, us[c + 1] - u) : O(), r < R - 1 ? d(0, 1, vs[r + 1] - v) : O(), c ? d(-1, 0, u - us[c - 1]) : O(), r ? d(0, -1, v - vs[r - 1]) : O()] });
  }
  return { us: [...us], vs: [...vs], n };
}
const cell = (a: readonly number[], t: number): number => { let i = 0; while (i < a.length - 2 && t > a[i + 1]) i++; return i; };
const B = (t: number): [number, number, number, number] => { const s = 1 - t; return [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t]; };
interface Term { n: number; h: number; w: number }
/** The surface point as a weighted sum of absolute control points. h is -1 for the crossing itself. */
function terms(m: Net, u: number, v: number): Term[] {
  const C = m.us.length, c = cell(m.us, u), r = cell(m.vs, v), s = (u - m.us[c]) / (m.us[c + 1] - m.us[c] || 1), t = (v - m.vs[r]) / (m.vs[r + 1] - m.vs[r] || 1), a = r * C + c, b = a + 1, d = a + C, e = d + 1, S = B(s), T = B(t), o: Term[] = [];
  o.push({ n: a, h: -1, w: (1 - t) * S[0] + (1 - s) * T[0] - (1 - s) * (1 - t) }, { n: b, h: -1, w: (1 - t) * S[3] + s * T[0] - s * (1 - t) }, { n: d, h: -1, w: t * S[0] + (1 - s) * T[3] - (1 - s) * t }, { n: e, h: -1, w: t * S[3] + s * T[3] - s * t });
  o.push({ n: a, h: 0, w: (1 - t) * S[1] }, { n: b, h: 2, w: (1 - t) * S[2] }, { n: d, h: 0, w: t * S[1] }, { n: e, h: 2, w: t * S[2] }, { n: a, h: 1, w: (1 - s) * T[1] }, { n: d, h: 3, w: (1 - s) * T[2] }, { n: b, h: 1, w: s * T[1] }, { n: e, h: 3, w: s * T[2] });
  return o;
}
const ctl = (m: Net, t: Term): Pt => { const q = m.n[t.n]; return t.h < 0 ? q : { x: q.x + q.h[t.h].x, y: q.y + q.h[t.h].y }; };
export function netPt(m: Net, u: number, v: number): Pt { let x = 0, y = 0; for (const t of terms(m, u, v)) { const p = ctl(m, t); x += p.x * t.w; y += p.y * t.w; } return { x, y }; }
const edit = (m: Net, f: (n: NetNode, i: number) => NetNode): Net => ({ ...m, n: m.n.map(f) });
/** Pull the surface at (u, v) by d with the least disturbance elsewhere. */
export function netPull(m: Net, u: number, v: number, d: Pt): Net {
  const l = terms(m, u, v), k = l.reduce((a, t) => a + t.w * t.w, 0) || 1, mv = new Map<string, Pt>();
  for (const t of l) mv.set(`${t.n},${t.h}`, { x: (d.x * t.w) / k, y: (d.y * t.w) / k });
  return edit(m, (n, i) => { const a = mv.get(`${i},-1`) ?? O(); return { x: n.x + a.x, y: n.y + a.y, h: n.h.map((h, j) => { const q = mv.get(`${i},${j}`); return q ? { x: h.x + q.x - a.x, y: h.y + q.y - a.y } : h; }) as NetNode['h'] }; });
}
export const netNode = (m: Net, ids: ReadonlySet<number>, d: Pt): Net => edit(m, (n, i) => (ids.has(i) ? { ...n, x: n.x + d.x, y: n.y + d.y } : n));
/** Move one handle; its opposite follows to keep the line smooth unless split. */
export const netHandle = (m: Net, i: number, k: number, to: Pt, split = false): Net => edit(m, (n, j) => {
  if (j !== i) return n;
  const h = n.h.slice() as NetNode['h'], o = (k + 2) % 4, v = { x: to.x - n.x, y: to.y - n.y }, l = Math.hypot(v.x, v.y);
  h[k] = v;
  if (!split && (h[o].x || h[o].y) && l) { const q = Math.hypot(h[o].x, h[o].y); h[o] = { x: (-v.x / l) * q, y: (-v.y / l) * q }; }
  return { ...n, h };
});
export const netMap = (m: Net, f: (p: Pt) => Pt): Net => edit(m, (n) => { const p = f(n); return { ...p, h: n.h.map((h) => { const q = f({ x: n.x + h.x, y: n.y + h.y }); return { x: q.x - p.x, y: q.y - p.y }; }) as NetNode['h'] }; });
const split = (a: Pt, b: Pt, c: Pt, d: Pt, t: number): Pt[] => { const L = (p: Pt, q: Pt): Pt => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t }), e = L(a, b), f = L(b, c), g = L(c, d), h = L(e, f), i = L(f, g); return [e, h, L(h, i), i, g]; };
const off = (p: Pt, o: Pt): Pt => ({ x: p.x - o.x, y: p.y - o.y }), abs = (n: NetNode, k: number): Pt => ({ x: n.x + n.h[k].x, y: n.y + n.h[k].y });
/** Add a grid line without changing the surface along the existing lines. axis 'u' adds a vertical line. */
export function netSplit(m: Net, axis: 'u' | 'v', at: number): Net {
  const C = m.us.length, R = m.vs.length, list = axis === 'u' ? m.us : m.vs, i = cell(list, at), t = (at - list[i]) / (list[i + 1] - list[i]);
  if (t < 0.02 || t > 0.98) return m;
  const [fwd, back, s1, s2] = axis === 'u' ? [0, 2, 1, 3] : [1, 3, 0, 2], g = m.n.map((n) => ({ ...n, h: n.h.slice() as NetNode['h'] })), lines = axis === 'u' ? R : C, add: NetNode[] = [];
  for (let k = 0; k < lines; k++) {
    const a = g[axis === 'u' ? k * C + i : i * C + k], b = g[axis === 'u' ? k * C + i + 1 : (i + 1) * C + k], [p1, p2, p, p3, p4] = split(a, abs(a, fwd), abs(b, back), b, t), h: NetNode['h'] = [O(), O(), O(), O()], mix = (x: Pt, y: Pt): Pt => ({ x: x.x + (y.x - x.x) * t, y: x.y + (y.y - x.y) * t });
    h[fwd] = off(p3, p); h[back] = off(p2, p); h[s1] = mix(a.h[s1], b.h[s1]); h[s2] = mix(a.h[s2], b.h[s2]);
    a.h[fwd] = off(p1, a); b.h[back] = off(p4, b); add.push({ x: p.x, y: p.y, h });
  }
  const us = axis === 'u' ? [...m.us.slice(0, i + 1), at, ...m.us.slice(i + 1)] : m.us, vs = axis === 'v' ? [...m.vs.slice(0, i + 1), at, ...m.vs.slice(i + 1)] : m.vs, n: NetNode[] = [];
  for (let r = 0; r < vs.length; r++) for (let c = 0; c < us.length; c++) { if (axis === 'u') n.push(c === i + 1 ? add[r] : g[r * C + (c > i ? c - 1 : c)]); else n.push(r === i + 1 ? add[c] : g[(r > i ? r - 1 : r) * C + c]); }
  return { us, vs, n };
}
export function netDrop(m: Net, axis: 'u' | 'v', i: number): Net {
  const C = m.us.length, list = axis === 'u' ? m.us : m.vs;
  if (i <= 0 || i >= list.length - 1) return m;
  const k0 = (list[i] - list[i - 1]) / (list[i + 1] - list[i - 1]), g = m.n.map((n) => ({ ...n, h: n.h.slice() as NetNode['h'] })), [fwd, back] = axis === 'u' ? [0, 2] : [1, 3];
  for (let k = 0; k < (axis === 'u' ? m.vs.length : C); k++) { const a = g[axis === 'u' ? k * C + i - 1 : (i - 1) * C + k], b = g[axis === 'u' ? k * C + i + 1 : (i + 1) * C + k]; a.h[fwd] = { x: a.h[fwd].x / k0, y: a.h[fwd].y / k0 }; b.h[back] = { x: b.h[back].x / (1 - k0), y: b.h[back].y / (1 - k0) }; }
  return { us: axis === 'u' ? m.us.filter((_, q) => q !== i) : m.us, vs: axis === 'v' ? m.vs.filter((_, q) => q !== i) : m.vs, n: g.filter((_, q) => (axis === 'u' ? q % C !== i : Math.floor(q / C) !== i)) };
}
/** Surface coordinates under a point, or null outside. */
export function netFind(m: Net, p: Pt): { u: number; v: number } | null {
  let best: { u: number; v: number } | null = null, bd = Infinity;
  const N = 10 * (m.us.length - 1), M = 10 * (m.vs.length - 1), row = (j: number) => Array.from({ length: N + 1 }, (_, i) => netPt(m, i / N, j / M));
  let a = row(0);
  for (let j = 0; j < M; j++) {
    const b = row(j + 1);
    for (let i = 0; i < N; i++) for (const [A, Q, C, du, dv] of [[a[i], a[i + 1], b[i], 0, 0], [b[i + 1], b[i], a[i + 1], 1, 1]] as const) {
      const D = (Q.x - A.x) * (C.y - A.y) - (C.x - A.x) * (Q.y - A.y); if (Math.abs(D) < 1e-9) continue;
      const s = ((p.x - A.x) * (C.y - A.y) - (C.x - A.x) * (p.y - A.y)) / D, t = ((Q.x - A.x) * (p.y - A.y) - (p.x - A.x) * (Q.y - A.y)) / D;
      if (s < -1e-6 || t < -1e-6 || s + t > 1 + 1e-6) continue;
      const u = (i + (du ? 1 - s : s)) / N, v = (j + (dv ? 1 - t : t)) / M, q = netPt(m, u, v), d = Math.hypot(q.x - p.x, q.y - p.y); if (d < bd) { bd = d; best = { u, v }; }
    }
    a = b;
  }
  return best;
}
/** Even grid with n cells each way. */
export const even = (n: number): number[] => Array.from({ length: n + 1 }, (_, i) => i / n);
/** Boundary and grid lines as cubics: [from, handle, handle, to]. */
export function netLines(m: Net): [Pt, Pt, Pt, Pt][] {
  const C = m.us.length, R = m.vs.length, o: [Pt, Pt, Pt, Pt][] = [];
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) { const a = m.n[r * C + c]; if (c < C - 1) { const b = m.n[r * C + c + 1]; o.push([a, abs(a, 0), abs(b, 2), b]); } if (r < R - 1) { const b = m.n[(r + 1) * C + c]; o.push([a, abs(a, 1), abs(b, 3), b]); } }
  return o;
}
