/**
 * Flattens a layer tree for any rectangle at any zoom level.
 *
 * Coordinates are "level pixels": one level pixel covers 2^L document pixels. Positive levels are used when zoomed
 * out, zero is full size (and export), negative levels supersample so vector art stays sharp when zoomed in.
 */
import type { AdjustLayer, BlendIf, Doc, GroupLayer, Id, Layer, LayerMask, Paint, RasterLayer, SubPath, VNode, VectorLayer } from '../model/types';
import { adjustFn, isLocal } from './adjust';
import { blendInto, maskAlpha, mixInto, type BlendMode } from './blend';
import { gaussA } from './blur';
import { withCanvas } from './canvas';
import { gradientLut } from './curves';
import { buildMaps, applyLocal, developRegion, grain, isNeutral, texture, type Maps } from './develop';
import { drawWithFx, fxReach, hasFx } from './fx';
import { inter, union, type Rect } from './geom';
import { getPattern } from './lib';
import { path2D } from './path';
import { freeBuf, readLevel, takeBuf, type Buf } from './tiles';
import { drawNode, fillWith, gradT, inkBounds } from './vdraw';

/**
 * Temporary replacement for a layer's own pixels, used while transforming. Returns straight RGBA for the rectangle.
 * An entry under the layer's id plus ':mask' replaces its mask, one byte per pixel.
 */
export type Override = (L: number, x: number, y: number, w: number, h: number) => Buf | null;
export interface Rc { doc: Doc; L: number; over?: ReadonlyMap<Id, Override>; hide?: ReadonlySet<Id>; /** outline view */ wire?: string }

/* ---- content cache ----------------------------------------------------- */
const store = new WeakMap<object, Map<string, Buf>>();
function cached(owner: object, L: number, x: number, y: number, w: number, h: number, make: () => Buf): Buf {
  let m = store.get(owner);
  if (!m) store.set(owner, (m = new Map()));
  const k = `${L},${x},${y},${w},${h}`, hit = m.get(k);
  if (hit) return hit;
  const b = make();
  if (m.size > 140) m.clear();
  m.set(k, b);
  return b;
}

/* ---- layer extents ----------------------------------------------------- */
/** Document-space bounds of what a layer paints. Null means empty; everything means unbounded. */
export const EVERYWHERE: Rect = { x: -1e7, y: -1e7, w: 2e7, h: 2e7 };
export function layerBounds(l: Layer, doc?: Doc): Rect | null {
  switch (l.kind) {
    case 'raster': { const b = l.px.bounds(); const r = b && { x: b.x + l.x, y: b.y + l.y, w: b.w, h: b.h }; return l.frame ? inter(r, l.frame) ?? (r ? null : l.frame) : r; }
    case 'vector': return l.items.reduce<Rect | null>((a, n) => (n.hidden ? a : union(a, inkBounds(n, doc?.symbols))), null);
    case 'group': return l.kids.reduce<Rect | null>((a, k) => (k.visible ? union(a, layerBounds(k, doc)) : a), null);
    default: return EVERYWHERE;
  }
}
export function visualBounds(l: Layer, doc?: Doc): Rect | null {
  const b = layerBounds(l, doc), r = fxReach(l.fx);
  return b && r ? { x: b.x - r, y: b.y - r, w: b.w + 2 * r, h: b.h + 2 * r } : b;
}

/* ---- content ----------------------------------------------------------- */
const hits = (b: Rect | null, L: number, x: number, y: number, w: number, h: number): boolean => { if (!b) return false; const k = Math.pow(2, L); return b.x < (x + w) * k && b.x + b.w > x * k && b.y < (y + h) * k && b.y + b.h > y * k; };
/** The layer's own pixels before masks, styles and blending. Null when nothing falls inside. Do not modify the result. */
export function content(l: Layer, rc: Rc, x: number, y: number, w: number, h: number): Buf | null {
  const o = rc.over?.get(l.id);
  if (o) return o(rc.L, x, y, w, h);
  const { L } = rc, s = Math.pow(2, -L);
  switch (l.kind) {
    case 'raster': {
      if (!hits(layerBounds(l), L, x, y, w, h)) return null;
      const ox = Math.round(l.x * s), oy = Math.round(l.y * s);
      const px = l.develop && !isNeutral(l.develop) ? cached(l, L, x, y, w, h, () => developRegion(l.px, l.develop!, L, x - ox, y - oy, w, h, { x: -l.x, y: -l.y, w: rc.doc.w, h: rc.doc.h })) : readLevel(l.px, L, x - ox, y - oy, w, h);
      return l.frame ? clipRect(px, l.frame, s, x, y, w, h, !!l.develop) : px;
    }
    case 'vector': return hits(layerBounds(l, rc.doc), L, x, y, w, h) ? cached(l, L, x, y, w, h, () => nodesTo(l.items, rc, x, y, w, h)) : null;
    case 'fill': return cached(l, L, x, y, w, h, () => paintRegion(l.paint, rc.doc, L, x, y, w, h));
    case 'group': { const b = new Uint8ClampedArray(w * h * 4); stack(l.kids, rc, x, y, w, h, b); return b; }
    default: return null;
  }
}
function clipRect(px: Buf, r: Rect, s: number, x: number, y: number, w: number, h: number, copy: boolean): Buf {
  const o = copy ? px.slice() : px, x0 = r.x * s - x, y0 = r.y * s - y, x1 = x0 + r.w * s, y1 = y0 + r.h * s;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (i + 0.5 < x0 || j + 0.5 < y0 || i + 0.5 >= x1 || j + 0.5 >= y1) o[(j * w + i) * 4 + 3] = 0;
  return o;
}
function nodesTo(items: readonly VNode[], rc: Rc, x: number, y: number, w: number, h: number): Buf {
  const s = Math.pow(2, -rc.L);
  return withCanvas(w, h, (c) => {
    c.setTransform(s, 0, 0, s, -x, -y);
    for (const n of items) if (hits(inkBounds(n, rc.doc.symbols), rc.L, x, y, w, h)) drawNode(c, n, { scale: s, symbols: rc.doc.symbols, wire: rc.wire });
    return c.getImageData(0, 0, w, h).data;
  });
}
/** A fill evaluated over a rectangle. Gradients run at full precision with optional dithering. */
export function paintRegion(p: Paint, doc: Doc, L: number, x: number, y: number, w: number, h: number): Buf {
  const o = new Uint8ClampedArray(w * h * 4), k = Math.pow(2, L);
  if (p.t === 'solid') { new Uint32Array(o.buffer).fill(((Math.round(p.color.a * 255) << 24) | (Math.round(p.color.b) << 16) | (Math.round(p.color.g) << 8) | Math.round(p.color.r)) >>> 0); return o; }
  if (p.t === 'gradient') {
    const g = p.grad, lut = gradientLut(g.stops, 2048, g.reverse, g.interp);
    for (let j = 0, i = 0; j < h; j++) for (let t = 0; t < w; t++, i += 4) {
      const q = Math.round(gradT(g, (x + t + 0.5) * k, (y + j + 0.5) * k) * 2047) * 4, d = g.dither === false ? 0 : ((Math.imul(x + t, 374761393) ^ Math.imul(y + j, 668265263)) >>> 24) / 256 - 0.5;
      o[i] = lut[q] + d; o[i + 1] = lut[q + 1] + d; o[i + 2] = lut[q + 2] + d; o[i + 3] = lut[q + 3];
    }
    return o;
  }
  if (p.t === 'pattern') {
    const d = getPattern(p.id);
    if (!d) return o;
    if (p.angle === 0 && p.scale === 1 && L <= 0) { const s = new Uint32Array(d.px.buffer), z = new Uint32Array(o.buffer); for (let j = 0, i = 0; j < h; j++) { const v = ((Math.floor((y + j) * k - p.y) % d.h) + d.h) % d.h; for (let t = 0; t < w; t++, i++) z[i] = s[v * d.w + ((Math.floor((x + t) * k - p.x) % d.w) + d.w) % d.w]; } return o; }
  }
  return withCanvas(w, h, (c) => { const r = { x: x * k, y: y * k, w: w * k, h: h * k }, q = new Path2D(); q.rect(r.x, r.y, r.w, r.h); c.setTransform(1 / k, 0, 0, 1 / k, -x, -y); fillWith(c, q, p, 'nonzero', p.t === 'freeform' ? { x: 0, y: 0, w: doc.w, h: doc.h } : r, { scale: 1 / k }); return c.getImageData(0, 0, w, h).data; });
}

/* ---- masks ------------------------------------------------------------- */
/** Combined coverage of the layer mask and vector mask, or null when everything shows. */
export function maskFor(l: Layer, rc: Pick<Rc, 'L' | 'over'>, x: number, y: number, w: number, h: number): Buf | null {
  const { L } = rc;
  let o: Buf | null = null;
  if (l.mask?.on) o = rc.over?.get(`${l.id}:mask`)?.(L, x, y, w, h)?.slice() ?? maskPixels(l.mask, L, x, y, w, h);
  if (l.vmask?.on && l.vmask.subs.length) {
    const v = pathCover(l.vmask.subs, L, x, y, w, h);
    if (l.vmask.invert) for (let i = 0; i < v.length; i++) v[i] = 255 - v[i];
    if (o) for (let i = 0; i < v.length; i++) v[i] = (v[i] * o[i]) / 255;
    o = v;
  }
  return o;
}
function maskPixels(m: LayerMask, L: number, x: number, y: number, w: number, h: number): Buf {
  const s = (m.feather * Math.pow(2, -L)) / 2;
  let b: Buf;
  if (s > 0.3) { const g = Math.ceil(s * 3), W = w + 2 * g, t = gaussA(readLevel(m.m, L, x - g, y - g, W, h + 2 * g), W, h + 2 * g, s); b = new Uint8ClampedArray(w * h); for (let j = 0; j < h; j++) b.set(t.subarray((j + g) * W + g, (j + g) * W + g + w), j * w); }
  else b = readLevel(m.m, L, x, y, w, h);
  if (m.density < 100) { const k = m.density / 100; for (let i = 0; i < b.length; i++) b[i] = 255 - (255 - b[i]) * k; }
  return b;
}
export function pathCover(subs: readonly SubPath[], L: number, x: number, y: number, w: number, h: number, aa = true, rule: CanvasFillRule = 'evenodd'): Buf {
  const s = Math.pow(2, -L);
  return withCanvas(w, h, (c) => {
    c.setTransform(s, 0, 0, s, -x, -y); c.fillStyle = '#000'; c.fill(path2D(subs), rule);
    const d = c.getImageData(0, 0, w, h).data, o = new Uint8ClampedArray(w * h);
    for (let i = 0; i < o.length; i++) o[i] = aa ? d[i * 4 + 3] : d[i * 4 + 3] > 127 ? 255 : 0;
    return o;
  });
}
const ramp = (v: number, r: readonly number[]) => (v < r[0] || v > r[3] ? 0 : v < r[1] ? (v - r[0]) / (r[1] - r[0] || 1) : v > r[2] ? (r[3] - v) / (r[3] - r[2] || 1) : 1);
function blendIf(b: BlendIf, src: Buf, dst: Buf, mask: Buf | null): Buf {
  const n = src.length / 4, o = new Uint8ClampedArray(n), ch = b.ch === 'gray' ? -1 : b.ch === 'r' ? 0 : b.ch === 'g' ? 1 : 2, v = (d: Buf, i: number) => (ch < 0 ? 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] : d[i + ch]);
  for (let i = 0, j = 0; i < n; i++, j += 4) o[i] = (mask ? mask[i] : 255) * ramp(v(src, j), b.self) * (dst[j + 3] ? ramp(v(dst, j), b.under) : 1);
  return o;
}

/* ---- local adjustments over a stack ------------------------------------ */
let below: { ids: readonly Layer[]; n: number; maps: Maps; doc: string } | null = null;
function mapsBelow(list: readonly Layer[], i: number, rc: Rc): Maps {
  const key = `${rc.doc.w}x${rc.doc.h}`;
  if (below && below.n === i && below.doc === key && below.ids.length >= i && list.slice(0, i).every((l, k) => l === below!.ids[k]) && !rc.over?.size) return below.maps;
  let L = 0;
  while (Math.max(rc.doc.w, rc.doc.h) >> L > 512) L++;
  const w = Math.max(1, rc.doc.w >> L), h = Math.max(1, rc.doc.h >> L), b = new Uint8ClampedArray(w * h * 4);
  stack(list.slice(0, i), { ...rc, L }, 0, 0, w, h, b);
  const maps = buildMaps(b, L, 0, 0, w, h);
  below = { ids: list, n: i, maps, doc: key };
  return maps;
}
function adjusted(l: AdjustLayer, list: readonly Layer[], i: number, rc: Rc, x: number, y: number, w: number, h: number, dst: Buf): Buf {
  const t = takeBuf(dst.length, false), a = l.adj;
  t.set(dst);
  if (!isLocal(a)) { adjustFn(a)(t); return t; }
  const s = Math.pow(2, -Math.max(0, rc.L));
  if (a.t === 'grain') { grain(t, a.amount, a.size, a.rough, a.mono, rc.L, x, y, w, h); return t; }
  const one = new Float32Array(w * h).fill(1), z = { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temp: 0, tint: 0, hue: 0, saturation: 0, texture: 0, clarity: 0, dehaze: 0, sharpness: 0, noise: 0, color: null };
  if (a.t === 'clarity') { if (a.texture) texture(t, a.texture / 100, w, h, s); if (a.clarity) applyLocal(t, one, { ...z, clarity: a.clarity }, 1, mapsBelow(list, i, rc), rc.L, x, y, w, h); }
  else if (a.t === 'dehaze' && a.amount) applyLocal(t, one, { ...z, dehaze: a.amount }, 1, mapsBelow(list, i, rc), rc.L, x, y, w, h);
  return t;
}
/** Extra border a stack needs so neighbourhood adjustments do not seam between tiles, in level pixels. */
function margin(list: readonly Layer[], L: number): number {
  let m = 0;
  for (const l of list) { if (!l.visible) continue; if (l.kind === 'adjust' && l.adj.t === 'clarity' && l.adj.texture) m += 9; if (l.kind === 'group') m += margin(l.kids, 0); }
  return m ? Math.ceil(m * Math.pow(2, -Math.max(0, L))) + 1 : 0;
}

/* ---- the stack --------------------------------------------------------- */
const plainVector = (l: Layer): l is VectorLayer => l.kind === 'vector' && l.blend === 'normal' && l.opacity === 1 && l.fill === 1 && !l.mask?.on && !l.vmask?.on && !hasFx(l.fx) && !l.blendIf && l.items.some((n) => n.blend !== 'normal');
/** Composite layers bottom to top into dst. */
export function stack(list: readonly Layer[], rc: Rc, x: number, y: number, w: number, h: number, dst: Buf): void {
  for (let i = 0; i < list.length; i++) {
    const l = list[i];
    let j = i + 1;
    while (j < list.length && list[j].clip) j++;
    const clips = l.clip ? [] : list.slice(i + 1, j).filter((c) => c.visible && !rc.hide?.has(c.id));
    if (!l.visible || rc.hide?.has(l.id)) { if (!l.clip) i = j - 1; continue; }
    if (clips.length && l.kind !== 'adjust') { clipped(l, clips, rc, x, y, w, h, dst); i = j - 1; continue; }
    draw(l, list, i, rc, x, y, w, h, dst, false);
  }
}
/** Draw one layer. atop keeps the destination's alpha, which is how clipped layers stay inside their base. */
function draw(l: Layer, list: readonly Layer[], i: number, rc: Rc, x: number, y: number, w: number, h: number, dst: Buf, atop: boolean): void {
  const s = Math.pow(2, -rc.L);
  if (l.kind === 'adjust') {
    const t = adjusted(l, list, i, rc, x, y, w, h, dst);
    blendInto(dst, t, { mode: l.blend, opacity: l.opacity * l.fill, mask: l.blendIf ? blendIf(l.blendIf, t, dst, maskFor(l, rc, x, y, w, h)) : maskFor(l, rc, x, y, w, h), atop: true, x, y, w });
    freeBuf(t);
    return;
  }
  if (l.kind === 'group' && l.blend === 'passThrough' && !hasFx(l.fx) && !atop) { through(l, rc, x, y, w, h, dst); return; }
  if (plainVector(l) && !rc.over?.has(l.id) && !rc.wire) { vectorItems(l, rc, x, y, w, h, dst, atop); return; }
  const mode: BlendMode = l.blend === 'passThrough' ? 'normal' : l.blend;
  if (hasFx(l.fx) && !atop) {
    const m = Math.ceil(fxReach(l.fx) * s) + 1, W = w + 2 * m, H = h + 2 * m;
    if (!hits(visualBounds(l, rc.doc), rc.L, x, y, w, h) && !rc.over?.has(l.id)) return;
    const c = content(l, rc, x - m, y - m, W, H);
    if (!c) return;
    const src = c.slice();
    maskAlpha(src, maskFor(l, rc, x - m, y - m, W, H));
    drawWithFx(dst, l.fx, { src, W, H, m, w, h, k: s, x: x - m, y: y - m, bounds: layerBounds(l, rc.doc) ?? { x: 0, y: 0, w: 1, h: 1 }, blend: mode, opacity: l.opacity, fill: l.fill, angle: l.fx.angle });
    return;
  }
  const c = content(l, rc, x, y, w, h);
  if (!c) return;
  let mask = maskFor(l, rc, x, y, w, h);
  if (l.blendIf) mask = blendIf(l.blendIf, c, dst, mask);
  blendInto(dst, c, { mode, opacity: l.opacity * l.fill, mask, atop, x, y, w });
}
function through(g: GroupLayer, rc: Rc, x: number, y: number, w: number, h: number, dst: Buf): void {
  const mask = maskFor(g, rc, x, y, w, h);
  if (g.opacity >= 1 && !mask) { stack(g.kids, rc, x, y, w, h, dst); return; }
  const t = takeBuf(dst.length, false);
  t.set(dst);
  stack(g.kids, rc, x, y, w, h, t);
  mixInto(dst, t, g.opacity, mask);
  freeBuf(t);
}
/** Objects with their own blend mode react to everything beneath the layer, so they are drawn one by one. */
function vectorItems(l: VectorLayer, rc: Rc, x: number, y: number, w: number, h: number, dst: Buf, atop: boolean): void {
  let run: VNode[] = [];
  const flush = () => { if (run.length) blendInto(dst, nodesTo(run, rc, x, y, w, h), { atop, x, y, w }); run = []; };
  for (const n of l.items) {
    if (n.blend === 'normal') { run.push(n); continue; }
    flush();
    if (!n.hidden && hits(inkBounds(n, rc.doc.symbols), rc.L, x, y, w, h)) blendInto(dst, nodesTo([{ ...n, blend: 'normal' }], rc, x, y, w, h), { mode: n.blend, atop, x, y, w });
  }
  flush();
}
/** A base layer with clipped layers on top: the group takes the base's shape, blend mode and opacity. */
function clipped(b: Layer, clips: Layer[], rc: Rc, x: number, y: number, w: number, h: number, dst: Buf): void {
  const s = Math.pow(2, -rc.L), fx = hasFx(b.fx), m = fx ? Math.ceil(fxReach(b.fx) * s) + 1 : 0, X = x - m, Y = y - m, W = w + 2 * m, H = h + 2 * m;
  const c = content(b, rc, X, Y, W, H);
  if (!c) return;
  const t = c.slice();
  maskAlpha(t, maskFor(b, rc, X, Y, W, H));
  clips.forEach((l, i) => draw(l, clips, i, rc, X, Y, W, H, t, true));
  const mode: BlendMode = b.blend === 'passThrough' ? 'normal' : b.blend;
  if (fx) drawWithFx(dst, b.fx!, { src: t, W, H, m, w, h, k: s, x: X, y: Y, bounds: layerBounds(b, rc.doc) ?? { x: 0, y: 0, w: 1, h: 1 }, blend: mode, opacity: b.opacity, fill: b.fill, angle: b.fx!.angle });
  else blendInto(dst, t, { mode, opacity: b.opacity * b.fill, mask: b.blendIf ? blendIf(b.blendIf, t, dst, null) : null, x, y, w });
}

/** Composite the document (or a list of layers) over transparency. */
export function compose(rc: Rc, x: number, y: number, w: number, h: number, layers: readonly Layer[] = rc.doc.layers): Buf {
  const m = margin(layers, rc.L);
  if (!m) { const o = new Uint8ClampedArray(w * h * 4); stack(layers, rc, x, y, w, h, o); return o; }
  const W = w + 2 * m, t = new Uint8ClampedArray(W * (h + 2 * m) * 4), o = new Uint8ClampedArray(w * h * 4);
  stack(layers, rc, x - m, y - m, W, h + 2 * m, t);
  for (let j = 0; j < h; j++) o.set(t.subarray(((j + m) * W + m) * 4, ((j + m) * W + m + w) * 4), j * w * 4);
  return o;
}
/** One layer as it appears on its own: content, masks and styles, blended normally over nothing. */
export function flattenLayer(l: Layer, doc: Doc, r: Rect, L = 0): Buf {
  const o = new Uint8ClampedArray(r.w * r.h * 4), q = { ...l, visible: true, clip: false, blend: 'normal' } as Layer;
  stack([q], { doc, L }, r.x, r.y, r.w, r.h, o);
  return o;
}

/* ---- change detection -------------------------------------------------- */
/** Regions that may look different between two documents, or 'all'. */
export function diffDocs(a: Doc, b: Doc): Rect[] | 'all' {
  if (a === b) return [];
  if (a.w !== b.w || a.h !== b.h || a.id !== b.id || a.symbols !== b.symbols) return 'all';
  if (a.layers === b.layers) return [];
  return diffLists(a.layers, b.layers, a, b);
}
function diffLists(p: readonly Layer[], q: readonly Layer[], a: Doc, b: Doc): Rect[] | 'all' {
  const out: Rect[] = [], ia = new Map(p.map((l, i) => [l.id, i])), same = p.length === q.length && p.every((l, i) => l.id === q[i].id);
  if (!same) {
    // layers added, removed or reordered: everything that moved relative to its neighbours
    const ib = new Set(q.map((l) => l.id)), ka = p.filter((l) => ib.has(l.id)).map((l) => l.id), kb = q.filter((l) => ia.has(l.id)).map((l) => l.id);
    if (ka.some((v, i) => v !== kb[i]) || [...p, ...q].some((l) => l.clip)) return 'all';
    for (const l of p) if (!ib.has(l.id) && l.visible) { const r = visualBounds(l, a); if (r) out.push(r); }
    for (const l of q) if (!ia.has(l.id) && l.visible) { const r = visualBounds(l, b); if (r) out.push(r); }
  }
  for (const l of q) {
    const i = ia.get(l.id);
    if (i === undefined || p[i] === l) continue;
    const o = p[i];
    if (!o.visible && !l.visible) continue;
    if (o.clip !== l.clip) return 'all';
    if (l.kind === 'group' && o.kind === 'group' && o.visible === l.visible && o.blend === l.blend && o.opacity === l.opacity && o.mask === l.mask && o.vmask === l.vmask && o.fx === l.fx && !hasFx(l.fx)) { const d = diffLists(o.kids, l.kids, a, b); if (d === 'all') return d; out.push(...d); continue; }
    if (l.kind === 'raster' && o.kind === 'raster' && sameBut(o, l, 'px') && !l.develop && !hasFx(l.fx)) {
      const t = tileDiff(o, l);
      if (t) { out.push(...t); continue; }
    }
    if (l.kind === 'vector' && o.kind === 'vector' && sameBut(o, l, 'items') && !hasFx(l.fx)) {
      const set = new Set(o.items), now = new Set(l.items);
      for (const n of o.items) if (!now.has(n)) { const r = inkBounds(n, a.symbols); if (r) out.push(r); }
      for (const n of l.items) if (!set.has(n)) { const r = inkBounds(n, b.symbols); if (r) out.push(r); }
      if (o.items.filter((n) => now.has(n)).some((n, k) => n !== l.items.filter((v) => set.has(v))[k])) { const r = union(visualBounds(o, a), visualBounds(l, b)); if (r) out.push(r); }
      continue;
    }
    if (l.kind !== 'group' && sameLook(o, l)) continue;
    const r = union(o.visible ? visualBounds(o, a) : null, l.visible ? visualBounds(l, b) : null);
    if (r === EVERYWHERE || (r && r.w > 1e6)) return 'all';
    if (r) out.push(r);
  }
  return out;
}
const sameBut = (a: object, b: object, key: string): boolean => Object.keys({ ...a, ...b }).every((k) => k === key || k === 'name' || k === 'label' || k === 'lock' || (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
const sameLook = (a: Layer, b: Layer): boolean => sameBut(a, b, 'name');
function tileDiff(o: RasterLayer, l: RasterLayer): Rect[] | null {
  const out: Rect[] = [], put = (k: number) => out.push({ x: ((k % 65536) - 32768) * 256 + l.x, y: (Math.floor(k / 65536) - 32768) * 256 + l.y, w: 256, h: 256 });
  for (const [k, t] of l.px.tiles) if (o.px.tiles.get(k) !== t) put(k);
  for (const k of o.px.tiles.keys()) if (!l.px.tiles.has(k)) put(k);
  return out.length > 400 ? null : out;
}
