/** Moving whole layers and documents through a transform: affine, perspective or freely bent. */
import { cloneSmartPx } from './smart';
import { blendNodes, dimNodes, graphNodes, liveNodes, solid, vpath } from '../engine/expand';
import { homoMul, homoOfMat, homoPt, matInv, matMul, matPt, matScale, boundsOf, corners, inter, ID, type Homo, type Mat, type Pt, type Rect } from '../engine/geom';
import { mapSubs, warpSubs } from '../engine/path';
import { textOutlines } from '../engine/text';
import { Tiled } from '../engine/tiles';
import { bake, bakeMesh, lossless, squareUp, type Mesh, type Method } from '../engine/warp';
import { canvasRect, uid } from './doc';
import type { Develop, Doc, Layer, Paint, RasterLayer, VNode, VectorLayer } from './types';
import { mapPaint, transformNode } from './vops';

/** One change of place. h covers flat moves; mesh and f describe a bend that has already absorbed h. */
export interface Move { h: Homo; mesh?: Mesh; f?: (p: Pt) => Pt; how: Method; /** multiply stroke widths and effect sizes */ scaleFx?: boolean; clip?: Rect | null }
export const isFlat = (h: Homo): boolean => Math.abs(h[6]) < 1e-12 && Math.abs(h[7]) < 1e-12;
export const matOf = (h: Homo): Mat => [h[0] / h[8], h[3] / h[8], h[1] / h[8], h[4] / h[8], h[2] / h[8], h[5] / h[8]];

const negate = (t: Tiled): Tiled => new Tiled(t.ch, t.mapTiles((b) => b.map((v) => 255 - v) as Uint8ClampedArray).tiles, 255 - t.fill);
/** Pixels or a mask of any plane, moved. Whole-pixel moves copy exactly. */
export function movePlane(t: Tiled, ox: number, oy: number, m: Move): Tiled {
  if (t.fill) return t.tiles.size ? negate(movePlane(negate(t), ox, oy, m)) : t;
  const b = t.bounds(); if (!b) return t;
  if (m.mesh) return bakeMesh(t, ox, oy, m.mesh, m.how, m.clip);
  if (lossless(m.h)) { const h = squareUp(m.h, { ...b, x: b.x + ox, y: b.y + oy }); return h[0] === 1 && h[4] === 1 && !h[1] && !h[3] ? t.shifted(ox + h[2], oy + h[5]) : bake(t, ox, oy, h, 'nearest', m.clip); }
  return bake(t, ox, oy, m.h, m.how, m.clip);
}
/** Vector artwork through any mapping. Pieces that can not bend are turned into plain shapes first. */
export function bendNode(n: VNode, f: (p: Pt) => Pt, m: Move, split = 3): VNode {
  const kids = (l: readonly VNode[]) => l.map((k) => bendNode(k, f, m, split)), g = (l: VNode[], x: VNode): VNode => ({ id: x.id, name: x.name, t: 'group', kids: kids(l), opacity: x.opacity, blend: x.blend });
  const paint = (p: Paint | null): Paint | null => { if (!p) return p; if (p.t === 'gradient') return { ...p, grad: { ...p.grad, from: f(p.grad.from), to: f(p.grad.to) } }; if (p.t === 'freeform') return { ...p, pts: p.pts.map((q) => ({ ...q, ...f(q) })) }; return p; };
  switch (n.t) {
    case 'path': return { ...n, live: undefined, subs: warpSubs(n.subs, f, split), fill: paint(n.fill), stroke: n.stroke && { ...n.stroke, paint: paint(n.stroke.paint)! } };
    case 'group': return { ...n, kids: kids(n.kids) };
    case 'text': return { ...g(textOutlines(n).map((o) => vpath(uid(), mapSubs(o.subs, n.m), solid(o.color), null, { rule: 'evenodd' })), n) };
    case 'image': { const r = corners({ x: 0, y: 0, w: n.w, h: n.h }).map((p) => f(matPt(n.m, p))), b = boundsOf(r)!, px = m.mesh ? bakeMesh(bake(n.px, 0, 0, homoOfMat(n.m), m.how), 0, 0, m.mesh, m.how) : bake(n.px, 0, 0, homoMul(m.h, homoOfMat(n.m)), m.how), q = px.bounds() ?? { x: Math.round(b.x), y: Math.round(b.y), w: 1, h: 1 }; return { ...n, px: px.shifted(-q.x, -q.y), w: q.w, h: q.h, m: [1, 0, 0, 1, q.x, q.y] }; }
    case 'blend': return g(blendNodes(n), n);
    case 'live': return g(liveNodes(n), n);
    case 'graph': return g(graphNodes(n), n);
    case 'dim': return g(dimNodes(n), n);
    case 'mesh': return { ...n, nodes: n.nodes.map((q) => { const p = f(q); return { ...q, ...p, h: q.h.map((h) => { const e = f({ x: q.x + h.x, y: q.y + h.y }); return { x: e.x - p.x, y: e.y - p.y }; }) as typeof q.h }; }), clip: n.clip && warpSubs(n.clip, f, split) };
    case 'symbols': return { ...n, items: n.items.map((i) => { const c = matPt(i.m, { x: 0, y: 0 }), p = f(c), a = f(matPt(i.m, { x: 1, y: 0 })), b = f(matPt(i.m, { x: 0, y: 1 })); return { ...i, m: [a.x - p.x, a.y - p.y, b.x - p.x, b.y - p.y, p.x, p.y] as Mat }; }) };
  }
}
/** Positions stored inside develop settings are in the layer's own space. */
function moveDevelop(d: Develop, m: Mat, mv: Move, ox: number, oy: number): Develop {
  const p = (x: number, y: number) => matPt(m, { x: x + ox, y: y + oy }), k = matScale(m), rot = Math.atan2(m[1], m[0]);
  const plane = (t: Tiled) => movePlane(t, ox, oy, mv);
  return {
    ...d,
    masks: d.masks.map((k2) => ({ ...k2, parts: k2.parts.map((q) => (q.k === 'linear' ? { ...q, a: p(q.a.x, q.a.y), b: p(q.b.x, q.b.y) } : q.k === 'radial' ? { ...q, ...((c) => ({ cx: c.x, cy: c.y }))(p(q.cx, q.cy)), rx: q.rx * k, ry: q.ry * k, rot: q.rot + rot } : q.k === 'brush' || q.k === 'raster' ? { ...q, m: plane(q.m) } : q)) })),
    spots: d.spots.map((s) => ({ ...s, m: plane(s.m), dx: s.dx * m[0] + s.dy * m[2], dy: s.dx * m[1] + s.dy * m[3], patch: s.patch && plane(s.patch) })),
  };
}
export function moveLayer(l: Layer, mv: Move): Layer {
  const flat = !mv.mesh && isFlat(mv.h), m = flat ? matOf(mv.h) : ID, f = mv.f ?? ((p: Pt) => homoPt(mv.h, p)), k = flat ? matScale(m) : 1;
  const mask = l.mask && l.mask.linked ? { ...l.mask, m: movePlane(l.mask.m, 0, 0, mv), feather: l.mask.feather * k } : l.mask, vmask = l.vmask && { ...l.vmask, subs: flat ? mapSubs(l.vmask.subs, m) : warpSubs(l.vmask.subs, f, 3) };
  const fx = l.fx && mv.scaleFx && k !== 1 ? { ...l.fx, scale: l.fx.scale * k } : l.fx, base = { mask, vmask, fx };
  switch (l.kind) {
    case 'raster': {
      const frame = l.frame && boxOf(corners(l.frame).map(f));
      if (l.smart && !mv.mesh) { const smart = { ...l.smart, m: homoMul(mv.h, homoMul(homoOfMat([1, 0, 0, 1, l.x, l.y]), l.smart.m)) }; return { ...l, ...base, frame, smart, px: cloneSmartPx(smart, mv.how), x: 0, y: 0 }; }
      return { ...l, ...base, frame, smart: undefined, px: movePlane(l.px, l.x, l.y, mv), x: 0, y: 0, develop: l.develop && (flat ? moveDevelop(l.develop, m, mv, l.x, l.y) : l.develop) } as RasterLayer;
    }
    case 'vector': return { ...l, ...base, items: l.items.map((n) => (flat ? transformNode(n, m, { strokes: mv.scaleFx !== false }) : bendNode(n, f, mv))) } as VectorLayer;
    case 'group': return { ...l, ...base, kids: l.kids.map((q) => moveLayer(q, mv)) };
    case 'fill': return { ...l, ...base, paint: flat ? mapPaint(l.paint, m) : l.paint };
    default: return { ...l, ...base };
  }
}
const boxOf = (p: Pt[]): Rect => { const b = boundsOf(p)!; return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) }; };

/** Rebuild a document on a new canvas. Used by crop, canvas size, image size, rotate and flip. */
export function mapDoc(d: Doc, m: Mat, w: number, h: number, o: { crop?: boolean; how?: Method; scaleFx?: boolean } = {}): Doc {
  const mv: Move = { h: homoOfMat(m), how: o.how ?? 'bicubic', scaleFx: o.scaleFx !== false }, page = { x: 0, y: 0, w, h }, k = matScale(m), p = (q: Pt): Pt => matPt(m, q), box = (r: Rect): Rect => boxOf(corners(r).map(p));
  const cut = (l: Layer): Layer => { const mask = l.mask && !l.mask.m.fill ? { ...l.mask, m: l.mask.m.cropped(page) } : l.mask; if (l.kind === 'group') return { ...l, mask, kids: l.kids.map(cut) }; if (l.kind !== 'raster' || l.smart || l.develop) return { ...l, mask } as Layer; const b = l.px.bounds(); return !b || (b.x + l.x >= 0 && b.y + l.y >= 0 && b.x + l.x + b.w <= w && b.y + l.y + b.h <= h) ? { ...l, mask } : { ...l, mask, px: l.px.cropped({ x: -l.x, y: -l.y, w, h }) }; };
  const layers = d.layers.map((l) => { const q = moveLayer(l, mv); return o.crop || (l.kind === 'raster' && l.background) ? cut(q) : q; }), turned = Math.abs(m[0]) < 1e-9, plain = Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9;
  const line = (at: number, ax: 'v' | 'h'): number => { const q = p(ax === 'v' ? { x: at, y: 0 } : { x: 0, y: at }); return Math.round((ax === 'v') !== turned ? q.x : q.y); }, gv = d.guides.v.map((v) => line(v, 'v')), gh = d.guides.h.map((v) => line(v, 'h')), keep = (l: number[], n: number) => l.filter((v) => v >= 0 && v <= n);
  const one = d.boards.length <= 1;
  return {
    ...d, w, h, layers,
    channels: d.channels.map((c) => ({ ...c, m: movePlane(c.m, 0, 0, mv).cropped(page) })), paths: d.paths.map((c) => ({ ...c, subs: mapSubs(c.subs, m) })),
    guides: plain || turned ? { ...d.guides, v: keep(turned ? gh : gv, w), h: keep(turned ? gv : gh, h) } : { ...d.guides, v: [], h: [] },
    boards: one ? d.boards.map((b) => ({ ...b, x: 0, y: 0, w, h })) : d.boards.map((b) => ({ ...b, ...box(b) })),
    slices: d.slices.map((s) => ({ ...s, r: box(s.r) })).filter((s) => inter(s.r, page)), notes: d.notes.map((n) => ({ ...n, ...p(n) })), counts: d.counts.map((c) => ({ ...c, pts: c.pts.map(p) })), samples: d.samples.map((s) => { const q = p({ x: s.x + 0.5, y: s.y + 0.5 }); return { x: Math.floor(q.x), y: Math.floor(q.y) }; }).filter((s) => s.x >= 0 && s.y >= 0 && s.x < w && s.y < h), ruler: null,
    persp: d.persp && { ...d.persp, vpL: p(d.persp.vpL), vpR: p(d.persp.vpR), o: p(d.persp.o), horizon: p({ x: 0, y: d.persp.horizon }).y, h: d.persp.h * k },
  };
}
/** Same for a selection. */
export const mapSel = (s: Tiled | null, m: Mat, w: number, h: number): Tiled | null => { if (!s) return null; const t = movePlane(s, 0, 0, { h: homoOfMat(m), how: 'bilinear' }); const c = (t.fill ? t : t).cropped({ x: 0, y: 0, w, h }); return c.bounds() ? c : null; };
/** Leaf layers under the given ones. */
export function leaves(ls: readonly Layer[]): Layer[] { return ls.flatMap((l) => (l.kind === 'group' ? leaves(l.kids) : [l])); }
export { canvasRect, matInv, matMul };
