/** Operations on vector artwork inside a document. */
import { blendNodes, graphNodes, livePaints, liveMap, faceHas, dimNodes } from '../engine/expand';
import { corners, inRect, matIsId, matInv, matMul, matPt, matScale, matVec, segDist, union, grow, type Mat, type Pt, type Rect } from '../engine/geom';
import { hitFill, mapSubs, nearestOn, flatten, liveSubs } from '../engine/path';
import { layout } from '../engine/text';
import { inkBounds, nodeBounds } from '../engine/vdraw';
import { mapLayer, uid, walk } from './doc';
import type { Doc, Id, LiveShape, Paint, Stroke, SubPath, VectorLayer, VGroup, VNode, VPath } from './types';

export interface Found { layer: VectorLayer; node: VNode; parents: VNode[] }
const kidsOf = (n: VNode): readonly VNode[] | null => (n.t === 'group' || n.t === 'blend' ? n.kids : n.t === 'live' ? n.paths : null);
export function walkNodes(items: readonly VNode[], fn: (n: VNode, parents: VNode[]) => boolean | void, parents: VNode[] = []): boolean {
  for (const n of items) { if (fn(n, parents)) return true; const k = kidsOf(n); if (k && walkNodes(k, fn, [...parents, n])) return true; }
  return false;
}
export function findNode(doc: Doc, id: Id): Found | null {
  let r: Found | null = null;
  walk(doc.layers, (l) => { if (l.kind === 'vector') return walkNodes(l.items, (node, parents) => { if (node.id === id) { r = { layer: l, node, parents }; return true; } }); });
  return r;
}
export const findNodes = (doc: Doc, ids: readonly Id[]): Found[] => { const s = new Set(ids), o: Found[] = []; walk(doc.layers, (l) => { if (l.kind === 'vector') walkNodes(l.items, (node, parents) => { if (s.has(node.id)) o.push({ layer: l, node, parents }); }); }); return o; };
/** Rebuild a list, replacing nodes. Return null to delete, an array to splice. */
export function mapItems(items: readonly VNode[], ids: ReadonlySet<Id>, fn: (n: VNode) => VNode | VNode[] | null): VNode[] {
  let hit = false;
  const out: VNode[] = [];
  for (const n of items) {
    if (ids.has(n.id)) { hit = true; const r = fn(n); if (r) Array.isArray(r) ? out.push(...r) : out.push(r); continue; }
    const k = kidsOf(n);
    if (k) { const q = mapItems(k, ids, fn); if (q !== k) { hit = true; if (q.length) out.push(n.t === 'live' ? { ...n, paths: q as VPath[] } : ({ ...n, kids: q } as VNode)); continue; } }
    out.push(n);
  }
  return hit ? out : (items as VNode[]);
}
export function mapNodes(doc: Doc, ids: readonly Id[], fn: (n: VNode) => VNode | VNode[] | null): Doc {
  const s = new Set(ids);
  let d = doc;
  walk(doc.layers, (l) => { if (l.kind === 'vector') { const items = mapItems(l.items, s, fn); if (items !== l.items) d = mapLayer(d, l.id, (q) => ({ ...(q as VectorLayer), items })); } });
  return d;
}
export const removeNodes = (doc: Doc, ids: readonly Id[]): Doc => mapNodes(doc, ids, () => null);
export const addNodes = (doc: Doc, layer: Id, nodes: readonly VNode[], at?: number): Doc => mapLayer(doc, layer, (l) => { if (l.kind !== 'vector') return l; const items = l.items.slice(); items.splice(at ?? items.length, 0, ...nodes); return { ...l, items }; });

/* ---- transform --------------------------------------------------------- */
export function mapPaint(p: Paint, m: Mat): Paint {
  if (p.t === 'gradient') return { ...p, grad: { ...p.grad, from: matPt(m, p.grad.from), to: matPt(m, p.grad.to) } };
  if (p.t === 'freeform') { const k = matScale(m); return { ...p, pts: p.pts.map((q) => ({ ...q, ...matPt(m, q), spread: q.spread * k })) }; }
  if (p.t === 'pattern') { const o = matPt(m, p); return { ...p, x: o.x, y: o.y, scale: p.scale * matScale(m), angle: p.angle + Math.atan2(m[1], m[0]) }; }
  return p;
}
export const mapStroke = (s: Stroke, m: Mat, scale: boolean): Stroke => { const k = scale ? matScale(m) : 1; return { ...s, paint: mapPaint(s.paint, m), width: s.width * k, dash: k === 1 ? s.dash : s.dash.map((d) => d * k) }; };
function mapLive(l: LiveShape, m: Mat): LiveShape { return { ...l, m: matMul(m, l.m ?? [1, 0, 0, 1, 0, 0]) } as LiveShape; }
/** Whether a live shape can absorb the matrix and stay editable without shear. */
const similar = (m: Mat) => Math.abs(m[0] * m[2] + m[1] * m[3]) < 1e-6;
export function transformNode(n: VNode, m: Mat, o: { strokes?: boolean; patterns?: boolean } = {}): VNode {
  if (matIsId(m)) return n;
  const st = (s: Stroke | null) => s && mapStroke(s, m, o.strokes !== false);
  switch (n.t) {
    case 'path': { let live = n.live ? mapLive(n.live, m) : undefined; if (live && 'm' in live && live.m && !similar(live.m)) live = undefined; else if (live) live = absorb(live); return { ...n, subs: mapSubs(n.subs, m), fill: n.fill && mapPaint(n.fill, m), stroke: st(n.stroke), live }; }
    case 'group': return { ...n, kids: n.kids.map((k) => transformNode(k, m, o)) };
    case 'text': case 'image': return { ...n, m: matMul(m, n.m) };
    case 'symbols': return { ...n, items: n.items.map((i) => ({ ...i, m: matMul(m, i.m) })) };
    case 'blend': return { ...n, kids: n.kids.map((k) => transformNode(k, m, o)), spine: n.spine && mapSubs([n.spine], m)[0] };
    case 'live': return { ...n, paths: n.paths.map((k) => transformNode(k, m, o) as VPath), fills: n.fills.map((f) => ({ at: matPt(m, f.at), paint: f.paint && mapPaint(f.paint, m) })), strokes: n.strokes.map((f) => ({ at: matPt(m, f.at), stroke: st(f.stroke) })) };
    case 'mesh': return { ...n, nodes: n.nodes.map((q) => ({ ...q, ...matPt(m, q), h: q.h.map((h) => matVec(m, h)) as typeof q.h })), clip: n.clip && mapSubs(n.clip, m) };
    case 'graph': { const a = matPt(m, n.rect), k = Math.hypot(m[0], m[1]), v = Math.hypot(m[2], m[3]); return { ...n, rect: { x: a.x, y: a.y, w: n.rect.w * k, h: n.rect.h * v } }; }
    case 'dim': return { ...n, a: matPt(m, n.a), b: matPt(m, n.b), c: n.c && matPt(m, n.c), off: n.off * matScale(m) };
  }
}
/** Fold a pure move or scale into the shape's own numbers. */
function absorb(l: LiveShape): LiveShape {
  const m = l.m;
  if (!m) return l;
  if (Math.abs(m[1]) > 1e-9 || Math.abs(m[2]) > 1e-9 || m[0] <= 0 || m[3] <= 0) return l;
  const p = (x: number, y: number) => matPt(m, { x, y }), eq = Math.abs(m[0] - m[3]) < 1e-6;
  if (l.k === 'rect') { const a = p(l.x, l.y), k = Math.min(m[0], m[3]); return { ...l, m: undefined, x: a.x, y: a.y, w: l.w * m[0], h: l.h * m[3], r: l.r.map((v) => v * k) as typeof l.r }; }
  if (l.k === 'ellipse') { const a = p(l.x, l.y); return { ...l, m: undefined, x: a.x, y: a.y, w: l.w * m[0], h: l.h * m[3] }; }
  if (l.k === 'line') return { ...l, m: undefined, a: matPt(m, l.a), b: matPt(m, l.b) };
  if (!eq) return l;
  const c = p(l.cx, l.cy);
  return l.k === 'star' ? { ...l, m: undefined, cx: c.x, cy: c.y, r1: l.r1 * m[0], r2: l.r2 * m[0] } : { ...l, m: undefined, cx: c.x, cy: c.y, r: l.r * m[0], cr: l.cr && l.cr * m[0] };
}
export const withLive = (n: VPath, live: LiveShape): VPath => ({ ...n, live, subs: liveSubs(live) });
/** Fresh ids throughout, for copies. */
export function cloneNode(n: VNode): VNode {
  const c = { ...n, id: uid() } as VNode;
  if (c.t === 'group' || c.t === 'blend') return { ...c, kids: c.kids.map(cloneNode) } as VNode;
  if (c.t === 'live') return { ...c, paths: c.paths.map((p) => cloneNode(p) as VPath) };
  return c;
}

/* ---- hit testing ------------------------------------------------------- */
/** Does the point touch what this node paints? tol is in document units. */
export function hitNode(n: VNode, p: Pt, tol: number, symbols?: Doc['symbols']): boolean {
  if (n.hidden) return false;
  const b = inkBounds(n, symbols);
  if (!b || !inRect(grow(b, tol), p.x, p.y)) return false;
  switch (n.t) {
    case 'path': {
      if (n.fill && hitFill(n.subs, p.x, p.y, n.rule ?? 'nonzero')) return true;
      const q = nearestOn(n.subs, p);
      return !!q && q.d <= tol + (n.stroke ? n.stroke.width / 2 : 0);
    }
    case 'group': if (n.clip && n.kids.length > 1) { const k = n.kids[n.kids.length - 1]; if (k.t === 'path' && !hitFill(k.subs, p.x, p.y)) return false; return n.kids.slice(0, -1).some((c) => hitNode(c, p, tol, symbols)) || hitNode(k, p, tol, symbols); } return n.kids.some((k) => hitNode(k, p, tol, symbols));
    case 'text': {
      const q = matPt(matInv(n.m), p), t = tol / matScale(n.m), l = layout(n);
      if (n.kind === 'area') { const q0 = nearestOn(n.area ?? [], q); if ((q0 && q0.d < t) || inRect(grow({ x: 0, y: 0, w: n.w, h: n.h }, t), q.x, q.y)) return true; }
      return inRect(grow(l.bounds, t), q.x, q.y);
    }
    case 'image': { const q = matPt(matInv(n.m), p); return q.x >= 0 && q.y >= 0 && q.x < n.w && q.y < n.h; }
    case 'symbols': return n.items.some((_, i) => hitSymbol(n, i, p, symbols));
    case 'blend': return blendNodes(n).some((k) => hitNode(k, p, tol, symbols)) || (!!n.spine && nearestOn([n.spine], p)!.d <= tol);
    case 'live': { const m = liveMap(n), c = livePaints(n); return m.faces.some((_, i) => c[i] && faceHas(m, i, p)) || n.paths.some((k) => { const q = nearestOn(k.subs, p); return !!q && q.d <= tol; }); }
    case 'graph': return graphNodes(n).some((k) => hitNode(k, p, tol)) || inRect(n.rect, p.x, p.y);
    case 'dim': return dimNodes(n).some((k) => hitNode(k, p, tol));
    case 'mesh': return n.clip ? hitFill(n.clip, p.x, p.y) : inRect(nodeBounds(n)!, p.x, p.y);
  }
}
export function hitSymbol(n: Extract<VNode, { t: 'symbols' }>, i: number, p: Pt, symbols?: Doc['symbols']): boolean {
  const d = symbols?.find((s) => s.id === n.sym);
  if (!d) return false;
  const q = matPt(matInv(n.items[i].m), p);
  return inRect(d.bounds, q.x, q.y);
}
export interface Pick { layer: VectorLayer; /** outermost first */ chain: VNode[] }
/** Topmost artwork under a point, with the groups that contain it. */
export function pick(doc: Doc, p: Pt, tol: number, skip?: ReadonlySet<Id>): Pick | null {
  const all: VectorLayer[] = [];
  const visit = (ls: Doc['layers']) => { for (const l of ls) { if (!l.visible) continue; if (l.kind === 'group') visit(l.kids); else if (l.kind === 'vector' && !l.lock.all) all.push(l); } };
  visit(doc.layers);
  for (let i = all.length - 1; i >= 0; i--) {
    for (let k = all[i].items.length - 1; k >= 0; k--) {
      const n = all[i].items[k];
      if (n.locked || skip?.has(n.id) || (n.t === 'path' && n.guide)) continue;
      if (hitNode(n, p, tol, doc.symbols)) { const chain = [n]; let c = n; for (;;) { const kids = kidsOf(c); if (!kids) break; const h = kids.slice().reverse().find((q) => hitNode(q, p, tol, doc.symbols)); if (!h) break; chain.push(h); c = h; } return { layer: all[i], chain }; }
    }
  }
  return null;
}
/** Does the node's outline touch the rectangle? */
export function touchesRect(n: VNode, r: Rect, symbols?: Doc['symbols']): boolean {
  const b = nodeBounds(n, symbols);
  if (!b || b.x > r.x + r.w || b.x + b.w < r.x || b.y > r.y + r.h || b.y + b.h < r.y) return false;
  if (b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h) return true;
  if (n.t === 'group') return n.kids.some((k) => touchesRect(k, r, symbols));
  if (n.t !== 'path') return true;
  const cs = corners(r);
  return n.subs.some((s) => { const f = flatten(s, 0.5); for (let i = 0; i + 1 < f.length; i++) { if (inRect(r, f[i].x, f[i].y)) return true; for (let k = 0; k < 4; k++) if (cross2(f[i], f[i + 1], cs[k], cs[(k + 1) % 4])) return true; } return !!f.length && inRect(r, f[f.length - 1].x, f[f.length - 1].y); }) || (!!n.fill && hitFill(n.subs, r.x + r.w / 2, r.y + r.h / 2));
}
const cross2 = (a: Pt, b: Pt, c: Pt, d: Pt): boolean => { const o = (p: Pt, q: Pt, r: Pt) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x); return o(a, b, c) * o(a, b, d) <= 0 && o(c, d, a) * o(c, d, b) <= 0; };
export const boundsAll = (ns: readonly VNode[], symbols?: Doc['symbols']): Rect | null => ns.reduce<Rect | null>((a, n) => union(a, nodeBounds(n, symbols)), null);
/** Every plain path inside a node. */
export function pathsIn(n: VNode): VPath[] { const o: VPath[] = []; walkNodes([n], (k) => { if (k.t === 'path') o.push(k); }); return o; }
export function group(kids: VNode[], o: Partial<VGroup> = {}): VGroup { return { id: uid(), t: 'group', opacity: 1, blend: 'normal', kids, ...o }; }
export { segDist };
export type { SubPath };

/** Paths that outline a node for highlighting. */
export function outlineOf(n: VNode, doc: Doc): SubPath[] {
  const quad = (p: Pt[]): SubPath => ({ closed: true, pts: p.map((q) => ({ x: q.x, y: q.y, ix: 0, iy: 0, ox: 0, oy: 0 })) });
  switch (n.t) {
    case 'path': return n.subs;
    case 'group': return n.kids.flatMap((k) => outlineOf(k, doc));
    case 'text': {
      const l = layout(n), base = (n.kind === 'path' ? n.path ? [n.path] : [] : l.lines.map((q) => ({ closed: false, pts: (n.vertical ? [{ x: q.x, y: q.y }, { x: q.x, y: q.y + q.w }] : [{ x: q.x, y: q.y }, { x: q.x + q.w, y: q.y }]).map((p) => ({ ...p, ix: 0, iy: 0, ox: 0, oy: 0 })) })));
      return mapSubs([...base, ...(n.kind === 'area' ? n.area ?? [quad(corners({ x: 0, y: 0, w: n.w, h: n.h }))] : [])], n.m);
    }
    case 'image': { const c = corners({ x: 0, y: 0, w: n.w, h: n.h }).map((p) => matPt(n.m, p)); return [quad(c), { ...quad([c[0], c[2]]), closed: false }, { ...quad([c[1], c[3]]), closed: false }]; }
    case 'symbols': { const d = doc.symbols.find((s) => s.id === n.sym); return d ? n.items.map((i) => quad(corners(d.bounds).map((p) => matPt(i.m, p)))) : []; }
    case 'blend': return [...n.kids.flatMap((k) => outlineOf(k, doc)), ...(n.spine ? [n.spine] : [])];
    case 'live': return n.paths.flatMap((p) => p.subs);
    case 'graph': case 'dim': { const b = nodeBounds(n); return b ? [quad(corners(b))] : []; }
    case 'mesh': {
      const o: SubPath[] = [], W = n.cols + 1, at = (r: number, c: number) => n.nodes[r * W + c], a = (q: (typeof n.nodes)[number], i: number, k: number) => ({ x: q.x, y: q.y, ix: q.h[i].x, iy: q.h[i].y, ox: q.h[k].x, oy: q.h[k].y });
      for (let r = 0; r <= n.rows; r++) o.push({ closed: false, pts: Array.from({ length: W }, (_, c) => a(at(r, c), 2, 0)) });
      for (let c = 0; c < W; c++) o.push({ closed: false, pts: Array.from({ length: n.rows + 1 }, (_, r) => a(at(r, c), 3, 1)) });
      return o;
    }
  }
}
