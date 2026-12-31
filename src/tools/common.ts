/** Helpers shared by the tools: where edits go, reading pixels, applying selections, snapping. */
import { compose, flattenLayer, layerBounds } from '../engine/composite';
import { eachPixel, halfRadius, type Brush } from '../engine/brush';
import { lumOf, type RGBA } from '../engine/color';
import { inter, matT, outset, rectOf, type Mat, type Pt, type Rect } from '../engine/geom';
import { combine, feather, type SelMode } from '../engine/select';
import { mapSubs } from '../engine/path';
import { Tiled, readLevel, tkey, type Buf } from '../engine/tiles';
import { canvasRect, findLayer, lockedBy, mapLayer, patchLayer, shown } from '../model/doc';
import { ed } from '../model/editor';
import type { Doc, Id, Layer, Paint, RasterLayer, State, VectorLayer } from '../model/types';
import { mapPaint, transformNode } from '../model/vops';
import type { Ev, Field, Ov } from './api';

/* ---- option rows used by many tools ------------------------------------ */
export const SEL_MODE: Field = { k: 'icons', id: 'mode', def: 'new', items: [['new', 'New selection', 'selNew'], ['add', 'Add to selection (Shift)', 'selAdd'], ['sub', 'Subtract from selection (Alt)', 'selSub'], ['int', 'Intersect with selection (Shift+Alt)', 'selInt']] };
export const FEATHER: Field = { k: 'num', id: 'feather', label: 'Feather', def: 0, min: 0, max: 250, unit: 'px', d: 1 };
export const AA: Field = { k: 'bool', id: 'aa', label: 'Anti-alias', def: true };
export const SEP: Field = { k: 'sep' };
export const SAMPLE_ALL: Field = { k: 'bool', id: 'all', label: 'Sample All Layers', def: false };
export const SIZES: readonly (readonly [string, string])[] = [['1', 'Point Sample'], ['3', '3 by 3 Average'], ['5', '5 by 5 Average'], ['11', '11 by 11 Average'], ['31', '31 by 31 Average'], ['51', '51 by 51 Average'], ['101', '101 by 101 Average']];
export const maskBtn: Field = { k: 'btn', label: 'Select and Mask...', run: () => ed.run('selectMask'), off: () => !ed.cur };

/* ---- where painting goes ----------------------------------------------- */
export interface Target { kind: 'pixels' | 'mask' | 'quick' | 'channel'; ch: 1 | 4; base: Tiled; /** document position of the plane's origin */ ox: number; oy: number; lockAlpha: boolean; background: boolean; layer: Layer | null; put(t: Tiled): Partial<State> }
/** The plane the current tool edits, or null after telling the user why it can not. */
export function target(what: string, quiet = false): Target | null {
  const s = ed.cur?.state;
  if (!s) return null;
  const no = (why: string) => { if (!quiet) ed.say(`Could not use the ${what} because ${why}.`, 'warn'); return null; };
  if (s.target === 'quick') return { kind: 'quick', ch: 1, base: s.sel ?? Tiled.ALL, ox: 0, oy: 0, lockAlpha: false, background: false, layer: null, put: (t) => ({ sel: t }) };
  const chan = s.doc.channels.find((c) => c.id === s.target);
  if (chan) return { kind: 'channel', ch: 1, base: chan.m, ox: 0, oy: 0, lockAlpha: false, background: false, layer: null, put: (t) => ({ doc: { ...ed.doc, channels: ed.doc.channels.map((c) => (c.id === chan.id ? { ...c, m: t } : c)) } }) };
  const l = ed.layer;
  if (!l) return no('no layer is selected');
  if (s.active.length > 1) return no('more than one layer is selected');
  if (!shown(s.doc, l.id)) return no('the target layer is hidden');
  if (lockedBy(s.doc, l.id, 'pixels')) return no('the layer is locked');
  if (l.mask && (s.target === 'mask' || l.kind === 'adjust' || l.kind === 'fill')) return { kind: 'mask', ch: 1, base: l.mask.m, ox: 0, oy: 0, lockAlpha: false, background: false, layer: l, put: (t) => ({ doc: mapLayer(ed.doc, l.id, (q) => ({ ...q, mask: { ...q.mask!, m: t } })) }) };
  if (l.kind === 'raster' && !l.smart) return { kind: 'pixels', ch: 4, base: l.px, ox: l.x, oy: l.y, lockAlpha: !!l.lock.alpha || !!l.background, background: !!l.background, layer: l, put: (t) => ({ doc: patchLayer<RasterLayer>(ed.doc, l.id, { px: t }) }) };
  if (l.kind === 'group') return no('the group has no pixels of its own');
  if (l.kind === 'adjust' || l.kind === 'fill') return no('the layer has no mask to paint on');
  if (!quiet) ed.dialog('confirm', { title: 'Rasterize layer', text: `This ${l.kind === 'raster' ? 'smart object' : l.items.some((n) => n.t === 'text') ? 'type layer' : 'shape layer'} must be rasterized before the ${what} can change it. It will no longer be editable as ${l.kind === 'raster' ? 'a smart object' : l.items.some((n) => n.t === 'text') ? 'text' : 'a shape'}. Rasterize the layer?`, ok: 'Rasterize', run: () => { rasterize(l.id); } });
  return null;
}
/** Bake a layer into plain pixels. */
export function rasterize(id: Id, label = 'Rasterize Layer'): void {
  const l = findLayer(ed.doc, id);
  if (!l || (l.kind === 'raster' && !l.smart && !l.develop && !l.frame)) return;
  const bare = { ...l, mask: undefined, vmask: undefined, fx: undefined, opacity: 1, fill: 1, blendIf: undefined, lock: {} } as Layer, b = layerBounds(bare, ed.doc), r = b && (b.w > 1e6 ? canvasRect(ed.doc) : l.kind === 'raster' ? outset(b) : inter(outset(b), { x: -ed.doc.w, y: -ed.doc.h, w: ed.doc.w * 3, h: ed.doc.h * 3 }));
  const px = r ? Tiled.from(4, r.x, r.y, r.w, r.h, flattenLayer(bare, ed.doc, r)) : Tiled.CLEAR;
  ed.commit(label, { doc: mapLayer(ed.doc, id, (q) => ({ id: q.id, name: q.name, visible: q.visible, opacity: q.opacity, fill: q.fill, lock: q.lock, clip: q.clip, label: q.label, mask: q.mask, vmask: q.vmask, fx: q.fx, blendIf: q.blendIf, kind: 'raster', blend: q.blend === 'passThrough' ? 'normal' : q.blend, px, x: 0, y: 0 })) });
}
/** Grey value a colour paints with in a mask. */
export const gray = (c: RGBA): number => lumOf(c.r, c.g, c.b);

/* ---- reading pixels ---------------------------------------------------- */
export type SampleFrom = 'current' | 'below' | 'all';
/** Pixels a tool looks at: the active layer, that and everything below, or the whole picture. */
export function readPixels(from: SampleFrom | boolean, r: Rect, doc: Doc = ed.doc): Buf {
  const l = ed.layer, all = from === true || from === 'all' || !l || (l.kind !== 'raster' && from !== 'below');
  if (all) return compose({ doc, L: 0 }, r.x, r.y, r.w, r.h);
  if (from === 'below') { const i = doc.layers.findIndex((q) => q.id === l.id); return i < 0 ? compose({ doc, L: 0 }, r.x, r.y, r.w, r.h) : compose({ doc, L: 0 }, r.x, r.y, r.w, r.h, doc.layers.slice(0, i + 1)); }
  return l.kind === 'raster' && !l.develop ? l.px.read(r.x - l.x, r.y - l.y, r.w, r.h) : flattenLayer({ ...l, mask: undefined, fx: undefined, opacity: 1, fill: 1 } as Layer, doc, r);
}
/** Cached reads of what the tool looks at, at a reduced zoom level. Coordinates are level pixels. */
export class Look {
  private t = new Map<number, Buf>(); private doc = ed.doc; private l = ed.layer;
  constructor(readonly from: SampleFrom | boolean, readonly L: number) {}
  private tile(tx: number, ty: number): Buf {
    const k = tkey(tx, ty); let b = this.t.get(k);
    if (!b) { const l = this.l, s = Math.pow(2, -this.L), cur = (this.from === 'current' || this.from === false) && l?.kind === 'raster' && !l.develop; b = cur ? readLevel(l.px, this.L, tx * 256 - Math.round(l.x * s), ty * 256 - Math.round(l.y * s), 256, 256) : compose({ doc: this.doc, L: this.L }, tx * 256, ty * 256, 256, 256); this.t.set(k, b); }
    return b;
  }
  read(x: number, y: number, w: number, h: number): Buf {
    const o = new Uint8ClampedArray(w * h * 4);
    for (let ty = y >> 8; ty <= (y + h - 1) >> 8; ty++) for (let tx = x >> 8; tx <= (x + w - 1) >> 8; tx++) { const t = this.tile(tx, ty), a = Math.max(x, tx * 256), b = Math.min(x + w, tx * 256 + 256); for (let r = Math.max(y, ty * 256); r < Math.min(y + h, ty * 256 + 256); r++) { const q = ((r - ty * 256) * 256 + a - tx * 256) * 4; o.set(t.subarray(q, q + (b - a) * 4), ((r - y) * w + a - x) * 4); } }
    return o;
  }
}
const pick = { key: null as unknown, b: null as Buf | null, r: null as Rect | null };
/** Whole canvas as seen by a tool, cached until the document changes. */
export function canvasPixels(from: SampleFrom | boolean): { d: Buf; x: number; y: number; w: number; h: number } {
  const r = canvasRect(ed.doc), k = `${ed.s.active.join()}|${from}`;
  if (!pick.b || pick.key !== ed.doc || (pick as { k?: string }).k !== k) { pick.b = readPixels(from, r); pick.key = ed.doc; pick.r = r; (pick as { k?: string }).k = k; }
  return { d: pick.b, ...r };
}
export function colorAt(p: Pt, from: SampleFrom | boolean, size = 1): RGBA | null {
  const x = Math.floor(p.x), y = Math.floor(p.y), k = (size - 1) >> 1, r = inter({ x: x - k, y: y - k, w: size, h: size }, canvasRect(ed.doc));
  if (!r) return null;
  const d = readPixels(from, r), o = [0, 0, 0, 0];
  for (let i = 0; i < d.length; i += 4) { const a = d[i + 3]; o[0] += d[i] * a; o[1] += d[i + 1] * a; o[2] += d[i + 2] * a; o[3] += a; }
  return o[3] ? { r: Math.round(o[0] / o[3]), g: Math.round(o[1] / o[3]), b: Math.round(o[2] / o[3]), a: 1 } : null;
}

/* ---- selections -------------------------------------------------------- */
/** Mode from the option bar, overridden by keys held when the button went down. */
export const modeOf = (e: Ev, o: { mode: SelMode }): SelMode => (ed.s.sel || o.mode !== 'new' ? (e.shift && e.alt ? 'int' : e.shift ? 'add' : e.alt ? 'sub' : o.mode) : o.mode);
export function applySel(m: Tiled, mode: SelMode, label: string, soft = 0): void {
  const c = canvasRect(ed.doc), a = soft > 0 ? feather(m, soft, c) : m, r = combine(ed.s.sel, a, mode);
  if (soft > 0 && r && !hasSolid(r)) ed.say('Warning: no pixels are more than 50% selected. The selection edges will not be visible.', 'warn');
  if (r) ed.cur!.lastSel = r;
  ed.commit(r ? label : 'Deselect', { sel: r });
}
function hasSolid(m: Tiled): boolean { if (m.fill >= 128) return true; for (const t of m.tiles.values()) for (let i = 0; i < t.length; i++) if (t[i] >= 128) return true; return false; }
export const inSel = (p: Pt): boolean => !!ed.s.sel && ed.s.sel.at(Math.floor(p.x), Math.floor(p.y)) >= 128;

/* ---- moving layers ----------------------------------------------------- */
/** Shift a layer and everything attached to it by whole pixels. */
export function shiftLayer(l: Layer, dx: number, dy: number): Layer {
  const m: Mat = matT(dx, dy), mask = l.mask && l.mask.linked ? { ...l.mask, m: l.mask.m.shifted(dx, dy) } : l.mask, vmask = l.vmask && { ...l.vmask, subs: mapSubs(l.vmask.subs, m) };
  const paint = (p: Paint) => mapPaint(p, m);
  switch (l.kind) {
    case 'raster': return { ...l, mask, vmask, x: l.x + dx, y: l.y + dy, frame: l.frame && { ...l.frame, x: l.frame.x + dx, y: l.frame.y + dy } };
    case 'vector': return { ...l, mask, vmask, items: l.items.map((n) => transformNode(n, m)) } as VectorLayer;
    case 'group': return { ...l, mask, vmask, kids: l.kids.map((k) => shiftLayer(k, dx, dy)) };
    case 'fill': return { ...l, mask, vmask, paint: paint(l.paint) };
    default: return { ...l, mask, vmask };
  }
}

/* ---- snapping ---------------------------------------------------------- */
export interface Snap { v: { at: number; a: number; b: number }[]; h: { at: number; a: number; b: number }[] }
export function snapTargets(skip: ReadonlySet<Id>, nodes?: { id: Id; b: Rect }[]): Snap {
  const d = ed.doc, p = ed.prefs, o: Snap = { v: [], h: [] };
  if (!p.snap) return o;
  const box = (r: Rect) => { for (const x of [r.x, r.x + r.w / 2, r.x + r.w]) o.v.push({ at: x, a: r.y, b: r.y + r.h }); for (const y of [r.y, r.y + r.h / 2, r.y + r.h]) o.h.push({ at: y, a: r.x, b: r.x + r.w }); };
  for (const b of d.boards) box(b);
  if (p.guides) { for (const x of d.guides.v) o.v.push({ at: x, a: 0, b: d.h }); for (const y of d.guides.h) o.h.push({ at: y, a: 0, b: d.w }); }
  if (p.grid && p.snapGrid) { const s = p.gridStep / p.gridSub; for (let x = 0; x <= d.w; x += s) o.v.push({ at: x, a: 0, b: 0 }); for (let y = 0; y <= d.h; y += s) o.h.push({ at: y, a: 0, b: 0 }); }
  if (p.smart) {
    const visit = (ls: readonly Layer[]) => { for (const l of ls) { if (!l.visible || skip.has(l.id)) continue; if (l.kind === 'group') { visit(l.kids); continue; } if (l.kind === 'adjust' || l.kind === 'fill' || (l.kind === 'raster' && l.background)) continue; if (l.kind === 'vector' && nodes) continue; const b = layerBounds(l, d); if (b && b.w < 1e6) box(b); } };
    visit(d.layers);
    for (const n of nodes ?? []) if (!skip.has(n.id)) box(n.b);
  }
  return o;
}
/** Nudge a rectangle onto nearby lines. Fills the viewport's alignment hints. */
export function snapRect(r: Rect, t: Snap, only?: { x?: number[]; y?: number[] }): Pt {
  const tol = 5 / ed.view!.z, hints: { a: Pt; b: Pt }[] = [];
  const best = (xs: number[], ls: Snap['v']) => { let b = 0, bd = tol, hit: Snap['v'][number] | null = null; for (const x of xs) for (const l of ls) { const d = l.at - x; if (Math.abs(d) < bd) { bd = Math.abs(d); b = d; hit = l; } } return { d: b, hit }; };
  const X = best(only?.x ?? [r.x, r.x + r.w / 2, r.x + r.w], t.v), Y = best(only?.y ?? [r.y, r.y + r.h / 2, r.y + r.h], t.h);
  if (X.hit) hints.push({ a: { x: X.hit.at, y: Math.min(X.hit.a, r.y + Y.d) }, b: { x: X.hit.at, y: Math.max(X.hit.b, r.y + r.h + Y.d) } });
  if (Y.hit) hints.push({ a: { x: Math.min(Y.hit.a, r.x + X.d), y: Y.hit.at }, b: { x: Math.max(Y.hit.b, r.x + r.w + X.d), y: Y.hit.at } });
  if (ed.view) ed.view.hints = ed.prefs.smart ? hints : [];
  return { x: X.d, y: Y.d };
}
export function snapPt(p: Pt, t: Snap): Pt { const d = snapRect({ x: p.x, y: p.y, w: 0, h: 0 }, t, { x: [p.x], y: [p.y] }); return { x: p.x + d.x, y: p.y + d.y }; }

/* ---- pointer geometry -------------------------------------------------- */
/** Rectangle dragged from a to b: square with Shift, centred with Alt. */
export function dragRect(a: Pt, b: Pt, square: boolean, centre: boolean, ratio = 1): Rect {
  let dx = b.x - a.x, dy = b.y - a.y;
  if (square) { const m = Math.max(Math.abs(dx), Math.abs(dy) * ratio); dx = Math.sign(dx || 1) * m; dy = (Math.sign(dy || 1) * m) / ratio; }
  return centre ? rectOf(a.x - dx, a.y - dy, a.x + dx, a.y + dy) : rectOf(a.x, a.y, a.x + dx, a.y + dy);
}
/** Circle (or the tip's outline) under the pointer. */
export function drawTip(g: Ov, b: Brush, p: Pt | null, inner = false): void {
  if (!p || ed.view?.held.space) return;
  const q = g.at(p), r = (ed.prefs.cursor === 'full' ? b.size / 2 : halfRadius(b)) * g.z, rot = ed.cur?.view.rot ?? 0;
  if (ed.prefs.cursor === 'precise' || r < 1.5) { g.duo(() => { for (const [dx, dy] of [[1, 0], [0, 1]]) { g.c.moveTo(q.x - 9 * dx, q.y - 9 * dy); g.c.lineTo(q.x - 3 * dx, q.y - 3 * dy); g.c.moveTo(q.x + 3 * dx, q.y + 3 * dy); g.c.lineTo(q.x + 9 * dx, q.y + 9 * dy); } }); return; }
  g.duo(() => {
    if (b.tip === 'round') g.c.ellipse(q.x, q.y, r, Math.max(0.5, (r * b.round) / 100), rot - (b.angle * Math.PI) / 180, 0, 7);
    else for (const l of tipOutline(b)) { l.forEach((v, i) => { const a = rot - (b.angle * Math.PI) / 180, x = v.x * r, y = (v.y * r * b.round) / 100, X = q.x + x * Math.cos(a) - y * Math.sin(a), Y = q.y + x * Math.sin(a) + y * Math.cos(a); if (i) g.c.lineTo(X, Y); else g.c.moveTo(X, Y); }); g.c.closePath(); }
  });
  if (inner || ed.prefs.crosshair) g.duo(() => { g.c.moveTo(q.x - 3, q.y); g.c.lineTo(q.x + 3, q.y); g.c.moveTo(q.x, q.y - 3); g.c.lineTo(q.x, q.y + 3); });
}
const outlines = new Map<string, Pt[][]>();
function tipOutline(b: Brush): Pt[][] {
  let o = outlines.get(b.tip);
  if (!o) { const N = 48, f = new Float32Array((N + 2) * (N + 2)); eachPixel({ ...b, angle: 0, round: 100 }, { x: N / 2 + 1, y: N / 2 + 1, d: N, ang: 0, round: 1, op: 1, fl: 1, fx: 1, fy: 1, n: 0 }, { x: 0, y: 0, w: N + 2, h: N + 2 }, false, (y, x0, _x1, a) => a.forEach((v, i) => { f[y * (N + 2) + x0 + i] = v; })); const c = contoursOf(f, N + 2); o = c.filter((l) => l.length > 5).map((l) => l.map((p) => ({ x: (p.x - N / 2 - 0.5) / (N / 2), y: (p.y - N / 2 - 0.5) / (N / 2) }))); outlines.set(b.tip, o); }
  return o;
}
import { contours } from '../engine/trace';
const contoursOf = (f: Float32Array, n: number): Pt[][] => contours(f, n, n, 0.4).sort((a, b) => b.length - a.length).slice(0, 24);
export const isTyping = (e: KeyboardEvent): boolean => { const t = e.target as HTMLElement | null; return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable); };
export type { Brush };
