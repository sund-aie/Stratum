/** Live composite objects (blends, graphs, dimensions, live paint) turned into plain shapes for drawing and export. */
import type { Anchor, Paint, Stroke, SubPath, VBlend, VDim, VGraph, VLive, VNode, VPath, VText } from '../model/types';
import { css as _css, mixColor, rgb, type RGBA } from './color';
import { center, dist, type Pt, type Rect } from './geom';
import { areaOf, cubicPt, flatten, insertAnchor, mapSubs, nearestOn, polySub, rectSub, reverseSub, segAt, segCount, subsBounds, Walker } from './path';
import { cover, edgeSub, mergeFaces, planar, type Planar } from './planar';
import { defaultStyle } from './text';

export const solid = (c: RGBA): Paint => ({ t: 'solid', color: c });
export const stroke = (c: RGBA, width: number, o: Partial<Stroke> = {}): Stroke => ({ paint: solid(c), width, cap: 'butt', join: 'miter', miter: 10, dash: [], align: 'center', ...o });
export const vpath = (id: string, subs: SubPath[], fill: Paint | null, st: Stroke | null, o: Partial<VPath> = {}): VPath => ({ id, t: 'path', opacity: 1, blend: 'normal', subs, fill, stroke: st, ...o });
export const vtext = (id: string, s: string, x: number, y: number, size: number, color: RGBA, align: VText['align'] = 'left', o: Partial<VText> = {}): VText => ({
  id, t: 'text', opacity: 1, blend: 'normal', kind: 'point', vertical: false, m: [1, 0, 0, 1, x, y], w: 0, h: 0, runs: [{ s, st: { ...defaultStyle(color), size } }], align, ...o,
});
const memo = new WeakMap<object, VNode[]>();
const cached = (k: object, f: () => VNode[]): VNode[] => { let v = memo.get(k); if (!v) memo.set(k, (v = f())); return v; };

/* ---- blend ------------------------------------------------------------- */
/** Bring two outlines to the same anchor count, direction and starting point. */
function match(a: SubPath, b: SubPath): [SubPath, SubPath] {
  if (a.closed && b.closed && areaOf(a) * areaOf(b) < 0) b = reverseSub(b);
  const grow = (s: SubPath, n: number): SubPath => {
    while (s.pts.length < n) {
      let m = 0, ml = -1;
      for (let i = 0; i < segCount(s); i++) { const c = segAt(s, i), l = dist({ x: c[0], y: c[1] }, cubicPt(c, 0.5)) + dist(cubicPt(c, 0.5), { x: c[6], y: c[7] }); if (l > ml) { ml = l; m = i; } }
      if (ml < 0) break;
      s = insertAnchor(s, m, 0.5);
    }
    return s;
  };
  const n = Math.max(a.pts.length, b.pts.length);
  a = grow(a, n); b = grow(b, n);
  if (a.closed && b.closed && a.pts.length === b.pts.length) {
    const cen = (s: SubPath) => ({ x: s.pts.reduce((v, p) => v + p.x, 0) / n, y: s.pts.reduce((v, p) => v + p.y, 0) / n }), ca = cen(a), cb = cen(b);
    let best = 0, bd = Infinity;
    for (let k = 0; k < n; k++) { let d = 0; for (let i = 0; i < n; i++) { const p = a.pts[i], q = b.pts[(i + k) % n]; d += (p.x - ca.x - q.x + cb.x) ** 2 + (p.y - ca.y - q.y + cb.y) ** 2; } if (d < bd - 1e-6) { bd = d; best = k; } }
    if (best) b = { ...b, pts: [...b.pts.slice(best), ...b.pts.slice(0, best)] };
  }
  return [a, b];
}
const L = (a: number, b: number, t: number) => a + (b - a) * t;
const lerpAnchor = (p: Anchor, q: Anchor, t: number): Anchor => ({ x: L(p.x, q.x, t), y: L(p.y, q.y, t), ix: L(p.ix, q.ix, t), iy: L(p.iy, q.iy, t), ox: L(p.ox, q.ox, t), oy: L(p.oy, q.oy, t), smooth: p.smooth && q.smooth });
export const paintColor = (p: Paint | null): RGBA | null => (!p ? null : p.t === 'solid' ? p.color : p.t === 'gradient' ? p.grad.stops[0].color : p.t === 'freeform' ? p.pts[0]?.color ?? null : rgb(128, 128, 128));
function lerpPaint(a: Paint | null, b: Paint | null, t: number): Paint | null {
  if (a?.t === 'gradient' && b?.t === 'gradient' && a.grad.stops.length === b.grad.stops.length)
    return { t: 'gradient', grad: { ...a.grad, stops: a.grad.stops.map((s, i) => ({ ...s, pos: L(s.pos, b.grad.stops[i].pos, t), color: mixColor(s.color, b.grad.stops[i].color, t) })), from: { x: L(a.grad.from.x, b.grad.from.x, t), y: L(a.grad.from.y, b.grad.from.y, t) }, to: { x: L(a.grad.to.x, b.grad.to.x, t), y: L(a.grad.to.y, b.grad.to.y, t) } } };
  const p = paintColor(a), q = paintColor(b);
  if (p && q) return solid(mixColor(p, q, t));
  return t < 0.5 ? a : b;
}
export function morph(a: VPath, b: VPath, t: number, id: string): VPath {
  const n = Math.max(a.subs.length, b.subs.length), subs: SubPath[] = [];
  for (let i = 0; i < n; i++) { const [p, q] = match(a.subs[Math.min(i, a.subs.length - 1)], b.subs[Math.min(i, b.subs.length - 1)]); subs.push({ closed: p.closed && q.closed, pts: p.pts.map((v, k) => lerpAnchor(v, q.pts[Math.min(k, q.pts.length - 1)], t)) }); }
  const sa = a.stroke, sb = b.stroke, st = sa && sb ? { ...sa, width: L(sa.width, sb.width, t), paint: lerpPaint(sa.paint, sb.paint, t)! } : t < 0.5 ? sa : sb;
  return { ...a, id, live: undefined, subs, fill: lerpPaint(a.fill, b.fill, t), stroke: st, opacity: L(a.opacity, b.opacity, t) };
}
const colorGap = (a: VPath, b: VPath) => { const p = paintColor(a.fill) ?? paintColor(a.stroke?.paint ?? null), q = paintColor(b.fill) ?? paintColor(b.stroke?.paint ?? null); return p && q ? Math.max(Math.abs(p.r - q.r), Math.abs(p.g - q.g), Math.abs(p.b - q.b)) : 0; };
export function blendNodes(b: VBlend): VNode[] {
  return cached(b, () => {
    const out: VNode[] = [], all: { n: VNode; u: number }[] = [], pairs = b.kids.length - 1;
    for (let i = 0; i < pairs; i++) {
      const p = b.kids[i], q = b.kids[i + 1], u0 = i / pairs, u1 = (i + 1) / pairs;
      all.push({ n: p, u: u0 });
      if (p.t !== 'path' || q.t !== 'path') continue;
      const cp = center(subsBounds(p.subs)!), cq = center(subsBounds(q.subs)!), d = dist(cp, cq);
      const n = Math.min(400, Math.max(0, b.spec.mode === 'steps' ? Math.round(b.spec.n) : b.spec.mode === 'distance' ? Math.floor(d / Math.max(0.5, b.spec.n)) : Math.round(Math.max(colorGap(p, q) || 0, Math.min(d / 2, 120)))));
      for (let k = 1; k <= n; k++) all.push({ n: morph(p, q, k / (n + 1), `${b.id}:${i}:${k}`), u: L(u0, u1, k / (n + 1)) });
    }
    if (pairs >= 0) all.push({ n: b.kids[pairs], u: 1 });
    if (b.spine && segCount(b.spine)) {
      const w = new Walker(b.spine);
      for (const { n, u } of all) { if (n.t !== 'path') { out.push(n); continue; } const c = center(subsBounds(n.subs)!), p = w.at(u * w.total * (b.spine.closed ? 0.999999 : 1)); out.push({ ...n, live: undefined, subs: mapSubs(n.subs, [1, 0, 0, 1, p.x - c.x, p.y - c.y]) }); }
    } else out.push(...all.map((a) => a.n));
    return out;
  });
}

/* ---- live paint -------------------------------------------------------- */
const maps = new WeakMap<VLive, Planar>();
export function liveMap(v: VLive): Planar { let m = maps.get(v); if (!m) maps.set(v, (m = planar(v.paths.map((p) => p.subs)))); return m; }
/** Paint of each face: the remembered point that falls inside it, else the topmost original fill. */
export function livePaints(v: VLive): (Paint | null)[] {
  const m = liveMap(v), cv = cover(m, v.paths.filter(() => true).map((p) => ({ subs: p.subs.filter((s) => s.closed), rule: p.rule })));
  return m.faces.map((f, i) => {
    for (let k = v.fills.length - 1; k >= 0; k--) { const q = v.fills[k]; if (faceHas(m, i, q.at)) return q.paint; }
    for (let k = cv[i].length - 1; k >= 0; k--) { const p = v.paths[cv[i][k]].fill; if (p) return p; }
    return null;
  });
}
export function faceHas(m: Planar, i: number, p: Pt): boolean {
  const f = m.faces[i];
  if (p.x < f.bounds.x || p.y < f.bounds.y || p.x > f.bounds.x + f.bounds.w || p.y > f.bounds.y + f.bounds.h) return false;
  let c = 0;
  for (const s of f.subs) { const q = flatten(s, 0.3); for (let k = 0; k < q.length; k++) { const a = q[k], b = q[(k + 1) % q.length]; if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c++; } }
  return (c & 1) === 1;
}
export function edgeStroke(v: VLive, m: Planar, i: number): Stroke | null {
  const e = m.edges[i], s = [edgeSub(e.c)];
  for (let k = v.strokes.length - 1; k >= 0; k--) if (nearestOn(s, v.strokes[k].at)!.d < 0.75) return v.strokes[k].stroke;
  for (let k = v.paths.length - 1; k >= 0; k--) if (e.src.includes(k) && v.paths[k].stroke) return v.paths[k].stroke;
  return null;
}
export function liveNodes(v: VLive): VNode[] {
  return cached(v, () => {
    const m = liveMap(v), p = livePaints(v), out: VNode[] = [], groups = new Map<string, number[]>();
    // equal neighbours merge, so no seam shows between them
    p.forEach((c, i) => { if (c) { const k = JSON.stringify(c); groups.get(k)?.push(i) ?? groups.set(k, [i]); } });
    for (const ids of groups.values()) out.push(vpath(`${v.id}:f${ids[0]}`, mergeFaces(m, new Set(ids)), p[ids[0]], null, { rule: 'evenodd' }));
    m.edges.forEach((e, i) => { const s = edgeStroke(v, m, i); if (s) out.push(vpath(`${v.id}:e${i}`, [edgeSub(e.c)], null, { ...s, cap: 'round' })); });
    return out;
  });
}

/* ---- graphs ------------------------------------------------------------ */
export const GRAPH_COLORS = [rgb(38, 84, 140), rgb(214, 126, 44), rgb(84, 140, 84), rgb(176, 52, 60), rgb(120, 92, 150), rgb(70, 150, 160), rgb(200, 170, 60), rgb(110, 110, 110)];
const nice = (v: number) => { const p = Math.pow(10, Math.floor(Math.log10(v || 1))), f = v / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; };
export function graphNodes(g: VGraph): VNode[] {
  return cached(g, () => {
    const o: VNode[] = [], K = rgb(0, 0, 0), { x, y, w, h } = g.rect, nc = g.cols.length, nr = g.rows.length, fs = Math.max(6, Math.min(12, h / 14));
    let id = 0;
    const nid = () => `${g.id}:${id++}`, col = (i: number) => g.colors[i % g.colors.length], line = (a: Pt, b: Pt, wd = 0.75, c = K) => o.push(vpath(nid(), [polySub([a, b], false)], null, stroke(c, wd)));
    const text = (s: string, px: number, py: number, al: VText['align']) => o.push(vtext(nid(), s, px, py, fs, K, al));
    const val = (r: number, c: number) => g.data[r]?.[c] ?? 0, fmt = (v: number) => String(Math.round(v * 100) / 100);
    const legend = (names: string[]) => names.forEach((n, i) => { const ly = y + i * fs * 1.7; o.push(vpath(nid(), [rectSub(x + w + fs, ly, fs, fs)], solid(col(i)), stroke(K, 0.5))); text(n, x + w + fs * 2.6, ly + fs * 0.85, 'left'); });
    if (g.kind === 'pie') {
      const n = nr, r = Math.min(w / n, h) / 2 - fs;
      for (let k = 0; k < n; k++) {
        const tot = g.cols.reduce((s, _, c) => s + Math.max(0, val(k, c)), 0) || 1, cx = x + ((k + 0.5) * w) / n, cy = y + h / 2;
        let a = -90;
        for (let c = 0; c < nc; c++) { const da = (Math.max(0, val(k, c)) / tot) * 360; if (da > 0.01) o.push(vpath(nid(), arcSlice(cx, cy, r, a, a + da), solid(col(c)), stroke(K, 0.5))); a += da; }
        text(g.rows[k], cx, cy + r + fs * 1.4, 'center');
      }
      legend(g.cols); return o;
    }
    const stacked = g.kind === 'stackedColumn' || g.kind === 'stackedBar' || g.kind === 'area', flat = g.data.flat();
    const top = stacked ? Math.max(...g.rows.map((_, r) => g.cols.reduce((s, _c, c) => s + Math.max(0, val(r, c)), 0))) : Math.max(...flat, 0), low = stacked ? 0 : Math.min(...flat, 0);
    const step = nice((top - low || 1) / 5), hi = Math.ceil(top / step - 1e-9) * step || step, lo = Math.floor(low / step + 1e-9) * step, horiz = g.kind === 'bar' || g.kind === 'stackedBar';
    const V = (v: number) => (horiz ? x + ((v - lo) / (hi - lo)) * w : y + h - ((v - lo) / (hi - lo)) * h);
    if (g.kind === 'radar') {
      const cx = x + w / 2, cy = y + h / 2, R = Math.min(w, h) / 2 - fs * 1.5, P = (r: number, v: number): Pt => { const a = -Math.PI / 2 + (r * 2 * Math.PI) / nr, q = ((v - lo) / (hi - lo)) * R; return { x: cx + q * Math.cos(a), y: cy + q * Math.sin(a) }; };
      for (let v = lo + step; v <= hi + 1e-9; v += step) o.push(vpath(nid(), [polySub(g.rows.map((_, r) => P(r, v)), true)], null, stroke(rgb(150, 150, 150), 0.5)));
      g.rows.forEach((n, r) => { line({ x: cx, y: cy }, P(r, hi), 0.5, rgb(120, 120, 120)); const q = P(r, hi + (hi - lo) * 0.1); text(n, q.x, q.y + fs * 0.35, 'center'); });
      g.cols.forEach((_, c) => o.push(vpath(nid(), [polySub(g.rows.map((_r, r) => P(r, val(r, c))), true)], null, stroke(col(c), 2, { join: 'round' }))));
      legend(g.cols); return o;
    }
    line({ x, y }, { x, y: y + h }); line({ x, y: y + h }, { x: x + w, y: y + h });
    for (let v = lo; v <= hi + 1e-9; v += step) { const p = V(v); if (horiz) { line({ x: p, y: y + h }, { x: p, y: y + h + fs * 0.4 }); text(fmt(v), p, y + h + fs * 1.6, 'center'); } else { line({ x: x - fs * 0.4, y: p }, { x, y: p }); text(fmt(v), x - fs * 0.7, p + fs * 0.35, 'right'); } }
    if (g.kind === 'scatter') {
      // columns come in x, y pairs
      const xs = g.data.map((r) => r[0] ?? 0), x1 = Math.max(...xs, 1), sx = nice(x1 / 5), xh = Math.ceil(x1 / sx) * sx, X = (v: number) => x + (v / xh) * w;
      for (let v = 0; v <= xh + 1e-9; v += sx) text(fmt(v), X(v), y + h + fs * 1.6, 'center');
      for (let c = 1; c < nc; c++) { const p = g.data.map((r) => ({ x: X(r[0] ?? 0), y: V(r[c] ?? 0) })); for (const q of p) o.push(vpath(nid(), [rectSub(q.x - 2.5, q.y - 2.5, 5, 5)], solid(col(c - 1)), null)); }
      legend(g.cols.slice(1)); return o;
    }
    if (g.kind === 'line' || g.kind === 'area') {
      const X = (r: number) => x + ((r + 0.5) * w) / nr, acc = g.rows.map(() => 0);
      if (g.kind === 'area') { for (let c = 0; c < nc; c++) { const b = acc.map((v, r) => ({ x: X(r), y: V(v) })); g.rows.forEach((_, r) => { acc[r] += Math.max(0, val(r, c)); }); o.push(vpath(nid(), [polySub([...acc.map((v, r) => ({ x: X(r), y: V(v) })), ...b.reverse()], true)], solid(col(c)), stroke(K, 0.5))); } }
      else g.cols.forEach((_, c) => { const p = g.rows.map((_r, r) => ({ x: X(r), y: V(val(r, c)) })); if (p.length > 1) o.push(vpath(nid(), [polySub(p, false)], null, stroke(col(c), 1.5, { join: 'round' }))); for (const q of p) o.push(vpath(nid(), [rectSub(q.x - 2.5, q.y - 2.5, 5, 5)], solid(col(c)), null)); });
      g.rows.forEach((n, r) => text(n, X(r), y + h + fs * 1.6, 'center')); legend(g.cols); return o;
    }
    const span = (horiz ? h : w) / nr, bw = stacked ? span * 0.7 : (span * 0.8) / nc;
    g.rows.forEach((n, r) => {
      let pos = 0;
      for (let c = 0; c < nc; c++) {
        const v = val(r, c), a = stacked ? V(pos) : V(0), b = stacked ? V(pos + Math.max(0, v)) : V(v), off = r * span + (span - bw * (stacked ? 1 : nc)) / 2 + (stacked ? 0 : c * bw);
        pos += Math.max(0, v);
        const q: Rect = horiz ? { x: Math.min(a, b), y: y + off, w: Math.abs(b - a), h: bw } : { x: x + off, y: Math.min(a, b), w: bw, h: Math.abs(b - a) };
        if (q.w && q.h) o.push(vpath(nid(), [rectSub(q.x, q.y, q.w, q.h)], solid(col(c)), stroke(K, 0.5)));
      }
      if (horiz) text(n, x - fs * 0.7, y + (r + 0.5) * span + fs * 0.35, 'right'); else text(n, x + (r + 0.5) * span, y + h + fs * 1.6, 'center');
    });
    legend(g.cols);
    return o;
  });
}
export function arcSlice(cx: number, cy: number, r: number, a0: number, a1: number): SubPath[] {
  const n = Math.max(1, Math.ceil((a1 - a0) / 90)), st = ((a1 - a0) * Math.PI) / 180 / n, k = (4 / 3) * Math.tan(st / 4) * r, pts: Anchor[] = [];
  for (let i = 0; i <= n; i++) { const t = (a0 * Math.PI) / 180 + i * st, c = Math.cos(t), s = Math.sin(t); pts.push({ x: cx + r * c, y: cy + r * s, ix: i ? s * k : 0, iy: i ? -c * k : 0, ox: i < n ? -s * k : 0, oy: i < n ? c * k : 0, smooth: i > 0 && i < n }); }
  if (a1 - a0 < 359.99) pts.push({ x: cx, y: cy, ix: 0, iy: 0, ox: 0, oy: 0 });
  return [{ closed: true, pts }];
}

/* ---- dimensions -------------------------------------------------------- */
export function dimNodes(d: VDim): VNode[] {
  return cached(d, () => {
    const o: VNode[] = [], c = d.color, st = (x: Partial<Stroke> = {}) => stroke(c, 1, x), unit = d.unit ?? 'px', k = d.scale ?? 1, f = (v: number) => `${Math.round(v * k * 100) / 100} ${unit}`;
    if (d.kind === 'angle' && d.c) {
      const a = Math.atan2(d.a.y - d.c.y, d.a.x - d.c.x), b0 = Math.atan2(d.b.y - d.c.y, d.b.x - d.c.x);
      let b = b0; while (b - a > Math.PI) b -= 2 * Math.PI; while (b - a < -Math.PI) b += 2 * Math.PI;
      const r = Math.max(16, d.off), n = 24, p = Array.from({ length: n + 1 }, (_, i) => { const t = a + ((b - a) * i) / n; return { x: d.c!.x + r * Math.cos(t), y: d.c!.y + r * Math.sin(t) }; });
      o.push(vpath(`${d.id}:l`, [polySub([d.a, d.c, d.b], false)], null, st({ dash: [3, 3] })), vpath(`${d.id}:a`, [polySub(p, false)], null, st({ start: 'narrow', end: 'narrow', arrowScale: 1.2 })));
      const m = (a + b) / 2; o.push(vtext(`${d.id}:t`, `${Math.round((Math.abs(b - a) * 1800) / Math.PI) / 10}\u00b0`, d.c.x + (r + 14) * Math.cos(m), d.c.y + (r + 14) * Math.sin(m) + 4, 12, c, 'center'));
      return o;
    }
    const len = dist(d.a, d.b) || 1, ux = (d.b.x - d.a.x) / len, uy = (d.b.y - d.a.y) / len, nx = -uy, ny = ux, s = Math.sign(d.off) || 1, q = (p: Pt, v: number) => ({ x: p.x + nx * v, y: p.y + ny * v }), A = q(d.a, d.off), B = q(d.b, d.off);
    if (d.kind === 'linear' && Math.abs(d.off) > 2) for (const p of [d.a, d.b]) o.push(vpath(`${d.id}:e${p === d.a ? 0 : 1}`, [polySub([q(p, 3 * s), q(p, d.off + 5 * s)], false)], null, st()));
    o.push(vpath(`${d.id}:l`, [polySub([A, B], false)], null, st({ start: d.kind === 'radius' ? undefined : 'narrow', end: 'narrow', arrowScale: 1.2 })));
    let a = Math.atan2(uy, ux); if (a > Math.PI / 2 || a <= -Math.PI / 2) a += Math.PI;
    const m = { x: (A.x + B.x) / 2 + Math.sin(a) * 5, y: (A.y + B.y) / 2 - Math.cos(a) * 5 };
    o.push(vtext(`${d.id}:t`, (d.kind === 'radius' ? 'R ' : '') + f(len), 0, 0, 12, c, 'center', { m: [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), m.x, m.y] }));
    return o;
  });
}
export const css = _css;
