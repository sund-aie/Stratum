/** Layer commands that change the document structure. All return new documents or commit one history step. */
import { compose, flattenLayer, layerBounds, visualBounds } from '../engine/composite';
import { inter, outset, union, type Rect } from '../engine/geom';
import { pathCover } from '../engine/composite';
import { combine } from '../engine/select';
import { Tiled } from '../engine/tiles';
import { alignNodes } from './arrange';
import { allLayers, canvasRect, copyName, findLayer, groupLayer, insertAbove, isInside, lockedBy, mapLayer, moveLayers, parentOf, rasterLayer, removeLayers, siblings, solidTiled, uid, uniqueName, walk } from './doc';
import { ed } from './editor';
import type { Doc, Id, Layer, LayerMask, RasterLayer, VNode, VectorLayer } from './types';
import { boundsAll, cloneNode } from './vops';
import { shiftLayer } from '../tools/common';

/** Copy with fresh ids all the way down. */
export function freshLayer(l: Layer): Layer { const n = { ...l, id: uid('L') } as Layer; if (n.kind === 'group') return { ...n, kids: n.kids.map(freshLayer) }; if (n.kind === 'vector') return { ...n, items: n.items.map(cloneNode) }; return n; }
/** Duplicate layers above themselves. */
export function layerCopy(doc: Doc, ids: readonly Id[]): { doc: Doc; ids: Id[] } {
  let d = doc; const out: Id[] = [];
  for (const id of ids) { const l = findLayer(d, id); if (!l) continue; const n = { ...freshLayer(l), name: copyName(d, l.name) } as Layer; if (n.kind === 'raster' && n.background) { n.background = false; n.lock = { ...n.lock, position: false }; n.name = 'Background copy'; } d = mapLayer(d, id, (q) => [q, n]); out.push(n.id); }
  return { doc: d, ids: out };
}
const on = (): boolean => !!ed.cur;
export function duplicate(): void { if (!on() || !ed.active.length) return; const r = layerCopy(ed.doc, ed.s.active); ed.commit(r.ids.length > 1 ? 'Duplicate Layers' : 'Duplicate Layer', { doc: r.doc, active: r.ids, target: 'pixels' }); }
/** Ctrl+J and Shift+Ctrl+J: selected pixels onto their own layer. */
export function viaCopy(cut = false): void {
  if (!on()) return;
  const l = ed.layer, sel = ed.s.sel;
  if (!l) return;
  if (!sel) { if (!cut) { if (ed.active.length) { const r = layerCopy(ed.doc, ed.s.active); ed.commit('Layer Via Copy', { doc: r.doc, active: r.ids, target: 'pixels' }); } } else ed.say('Make a selection first.', 'warn'); return; }
  const src = l.kind === 'raster' ? l : null, r = sel.fill ? canvasRect(ed.doc) : inter(sel.bounds(), canvasRect(ed.doc)); if (!r) return;
  const d = src && !src.develop && !src.frame ? src.px.read(r.x - src.x, r.y - src.y, r.w, r.h) : flattenLayer({ ...l, mask: undefined, vmask: undefined, fx: undefined, opacity: 1, fill: 1 } as Layer, ed.doc, r), m = sel.read(r.x, r.y, r.w, r.h); let any = false;
  for (let i = 0; i < m.length; i++) { d[i * 4 + 3] = (d[i * 4 + 3] * m[i]) / 255; any ||= d[i * 4 + 3] > 0; }
  if (!any) { ed.say('Could not make a layer because the selected area is empty.', 'warn'); return; }
  const n = rasterLayer(uniqueName(ed.doc, 'Layer'), Tiled.from(4, r.x, r.y, r.w, r.h, d)); n.fx = l.fx; n.blend = src ? src.blend : 'normal'; n.opacity = l.opacity;
  let doc = ed.doc;
  if (cut) { if (!src || lockedBy(doc, l.id, 'pixels')) { ed.say('Could not cut because the layer can not be changed.', 'warn'); return; } doc = mapLayer(doc, l.id, (q) => ({ ...(q as RasterLayer), px: wiped(src, sel) })); }
  ed.commit(cut ? 'Layer Via Cut' : 'Layer Via Copy', { doc: insertAbove(doc, l.id, n), active: [n.id], sel: null, target: 'pixels' });
}
/** Layer pixels with the selection cleared (or filled with the background colour on a Background layer). */
export function wiped(l: RasterLayer, sel: Tiled): Tiled {
  const e = l.px.edit(), hold = !!l.background || !!l.lock.alpha, b = ed.bg;
  for (const [k, t] of l.px.tiles) { const X = ((k % 65536) - 32768) * 256, Y = (Math.floor(k / 65536) - 32768) * 256, m = sel.read(X + l.x, Y + l.y, 256, 256); let o: Uint8ClampedArray | null = null; for (let i = 0, q = 0; i < m.length; i++, q += 4) { const v = m[i]; if (!v) continue; o ??= t.slice(); const f = v / 255; if (hold) { o[q] += (b.r - o[q]) * f; o[q + 1] += (b.g - o[q + 1]) * f; o[q + 2] += (b.b - o[q + 2]) * f; } else o[q + 3] = t[q + 3] * (1 - f); } if (o) e.write(X, Y, 256, 256, o); }
  return e.flush();
}
export function addLayer(name?: string): void { if (!on()) return; const n = rasterLayer(name ?? uniqueName(ed.doc, 'Layer')); ed.commit('New Layer', { doc: insertAbove(ed.doc, ed.layer?.id, n), active: [n.id], target: 'pixels' }); }
export function insert(l: Layer, label: string): void { ed.commit(label, { doc: insertAbove(ed.doc, ed.layer?.id, l), active: [l.id], target: l.kind === 'adjust' && l.mask ? 'mask' : 'pixels' }); }
/** Mask for a new fill or adjustment layer: the current selection, or everything. */
export const maskFromSel = (all = true): LayerMask | undefined => (ed.s.sel ? { m: ed.s.sel, on: true, linked: true, density: 100, feather: 0 } : all ? { m: Tiled.ALL, on: true, linked: true, density: 100, feather: 0 } : undefined);
export function remove(ids: readonly Id[] = ed.s.active): void {
  if (!on() || !ids.length) return;
  if (ids.some((id) => lockedBy(ed.doc, id, 'pixels') && findLayer(ed.doc, id)?.lock.all)) { ed.say('Could not delete a locked layer.', 'warn'); return; }
  const doc = removeLayers(ed.doc, ids); if (!allLayers(doc).length) { ed.say('Could not delete the last layer.', 'warn'); return; }
  const sib = siblings(ed.doc, ids[0]), i = sib.findIndex((l) => l.id === ids[0]), next = [...sib.slice(0, i).reverse(), ...sib.slice(i + 1)].find((l) => findLayer(doc, l.id)) ?? parentOf(ed.doc, ids[0]) ?? doc.layers[doc.layers.length - 1];
  ed.commit(ids.length > 1 ? 'Delete Layers' : 'Delete Layer', { doc, active: next && findLayer(doc, next.id) ? [next.id] : [doc.layers[doc.layers.length - 1].id], target: 'pixels' });
}
export function group(name?: string): void {
  if (!on()) return;
  const ids = ed.s.active.filter((id) => !(findLayer(ed.doc, id) as RasterLayer | null)?.background), g = groupLayer(name ?? uniqueName(ed.doc, 'Group'));
  if (!ids.length) { ed.commit('New Group', { doc: insertAbove(ed.doc, ed.layer?.id, g), active: [g.id] }); return; }
  const all = allLayers(ed.doc).filter((l) => ids.includes(l.id) && !ids.some((o) => o !== l.id && isInside(ed.doc, l.id, o))), top = all[all.length - 1];
  let doc = insertAbove(ed.doc, top.id, g, false); doc = moveLayers(doc, all.map((l) => l.id), g.id, 'into');
  ed.commit('Group Layers', { doc, active: [g.id] });
}
export function ungroup(): void { const g = ed.active.filter((l) => l.kind === 'group'); if (!g.length) return; let doc = ed.doc; const ids: Id[] = []; for (const l of g) if (l.kind === 'group') { ids.push(...l.kids.map((k) => k.id)); doc = mapLayer(doc, l.id, () => l.kids); } ed.commit('Ungroup Layers', { doc, active: ids.length ? ids : [doc.layers[doc.layers.length - 1].id] }); }
export function clipping(): void {
  const l = ed.active; if (!l.length) return;
  const sib = siblings(ed.doc, l[0].id), i = sib.findIndex((q) => q.id === l[0].id); if (!l[0].clip && i <= 0) { ed.say('Could not create a clipping mask because there is no layer below.', 'warn'); return; }
  const v = !l[0].clip; let doc = ed.doc; for (const q of l) doc = mapLayer(doc, q.id, (z) => ({ ...z, clip: v })); ed.commit(v ? 'Create Clipping Mask' : 'Release Clipping Mask', { doc });
}

/* ---- merging ----------------------------------------------------------- */
/** Flatten some layers into one plain layer. Clipped layers and masks are applied. */
function bakeLayers(ls: readonly Layer[], name: string, onto?: RasterLayer): RasterLayer {
  const doc = ed.doc, b = ls.reduce<Rect | null>((a, l) => (l.visible ? union(a, visualBounds(l, doc)) : a), null), r = b ? (b.w > 1e6 ? canvasRect(doc) : outset(b)) : canvasRect(doc), px = Tiled.from(4, r.x, r.y, r.w, r.h, compose({ doc, L: 0 }, r.x, r.y, r.w, r.h, ls));
  return { ...rasterLayer(name, px), ...(onto?.background ? { background: true, lock: { position: true }, name: 'Background' } : {}) };
}
export function mergeDown(): void {
  if (!on()) return;
  const act = ed.active; if (!act.length) return;
  if (act.length > 1) { const all = allLayers(ed.doc).filter((l) => act.some((a) => a.id === l.id)), top = all[all.length - 1], bg = all.find((l) => l.kind === 'raster' && l.background) as RasterLayer | undefined, n = bakeLayers(all, top.name, bg); let doc = mapLayer(ed.doc, top.id, (q) => [q, n]); doc = removeLayers(doc, all.map((l) => l.id)); ed.commit('Merge Layers', { doc, active: [n.id], target: 'pixels' }); return; }
  const l = act[0];
  if (l.kind === 'group') { const n = bakeLayers([l], l.name); ed.commit('Merge Group', { doc: mapLayer(ed.doc, l.id, () => ({ ...n, clip: l.clip })), active: [n.id], target: 'pixels' }); return; }
  const sib = siblings(ed.doc, l.id), i = sib.findIndex((q) => q.id === l.id), u = sib[i - 1];
  if (!u) { ed.say('Could not merge because there is no layer below.', 'warn'); return; }
  if (!u.visible || !l.visible) { ed.say('Could not merge hidden layers.', 'warn'); return; }
  // two shape layers stay editable
  if (l.kind === 'vector' && u.kind === 'vector' && l.opacity === 1 && u.opacity === 1 && !l.mask && !u.mask && !l.fx && !u.fx) { const n: VectorLayer = { ...u, items: [...u.items, ...l.items] }; ed.commit('Merge Shapes', { doc: removeLayers(mapLayer(ed.doc, u.id, () => n), [l.id]), active: [n.id] }); return; }
  const n = bakeLayers([{ ...u, clip: false } as Layer, l], u.name, u.kind === 'raster' ? u : undefined); n.clip = u.clip; if (u.kind === 'raster' && u.background) n.px = flatOnBg(n.px);
  ed.commit('Merge Down', { doc: removeLayers(mapLayer(ed.doc, u.id, () => n), [l.id]), active: [n.id], target: 'pixels' });
}
const flatOnBg = (px: Tiled): Tiled => { const r = canvasRect(ed.doc), d = px.read(0, 0, r.w, r.h), b = ed.bg; for (let i = 0; i < d.length; i += 4) { const a = d[i + 3] / 255; if (a < 1) { d[i] = d[i] * a + b.r * (1 - a); d[i + 1] = d[i + 1] * a + b.g * (1 - a); d[i + 2] = d[i + 2] * a + b.b * (1 - a); d[i + 3] = 255; } } return Tiled.from(4, 0, 0, r.w, r.h, d); };
export function mergeVisible(stamp = false): void {
  if (!on()) return; const ls = ed.doc.layers, vis = ls.filter((l) => l.visible); if (!vis.length) return;
  if (stamp) { const r = canvasRect(ed.doc), n = rasterLayer(uniqueName(ed.doc, 'Layer'), Tiled.from(4, 0, 0, r.w, r.h, compose({ doc: ed.doc, L: 0 }, 0, 0, r.w, r.h))); ed.commit('Stamp Visible', { doc: insertAbove(ed.doc, ed.layer?.id, n), active: [n.id], target: 'pixels' }); return; }
  const bg = vis.find((l) => l.kind === 'raster' && l.background) as RasterLayer | undefined, n = bakeLayers(vis, bg ? 'Background' : vis[vis.length - 1].name, bg), at = ls.indexOf(vis[0]); ed.commit('Merge Visible', { doc: { ...ed.doc, layers: [...ls.slice(0, at).filter((l) => !l.visible), n, ...ls.slice(at).filter((l) => !l.visible)] }, active: [n.id], target: 'pixels' });
}
export function flatten(): void { if (!on()) return; const r = canvasRect(ed.doc), px = flatOnBg(Tiled.from(4, 0, 0, r.w, r.h, compose({ doc: ed.doc, L: 0 }, 0, 0, r.w, r.h))), n: RasterLayer = { ...rasterLayer('Background', px), background: true, lock: { position: true } }; ed.commit('Flatten Image', { doc: { ...ed.doc, layers: [n] }, active: [n.id], target: 'pixels' }); }

/* ---- masks ------------------------------------------------------------- */
export function addMask(hide = false, transparency = false): void {
  const l = ed.layer; if (!l) return;
  if (l.mask) { if (!l.vmask && ed.path) { const p = ed.doc.paths.find((q) => q.id === ed.path); if (p) { ed.commit('Add Vector Mask', { doc: mapLayer(ed.doc, l.id, (q) => ({ ...q, vmask: { subs: p.subs, on: true } })), target: 'vmask' }); return; } } ed.say('This layer already has a mask.'); return; }
  let doc = ed.doc, m: Tiled = hide ? Tiled.NONE : Tiled.ALL; const s = ed.s.sel;
  if (l.kind === 'raster' && l.background) doc = mapLayer(doc, l.id, (q) => ({ ...(q as RasterLayer), background: false, name: 'Layer 0', lock: { ...q.lock, position: false } }));
  if (transparency && l.kind === 'raster') { const b = l.px.bounds(); if (b) { const d = l.px.read(b.x, b.y, b.w, b.h), a = new Uint8ClampedArray(b.w * b.h); for (let i = 0; i < a.length; i++) { a[i] = d[i * 4 + 3]; d[i * 4 + 3] = 255; } m = Tiled.from(1, b.x + l.x, b.y + l.y, b.w, b.h, a); doc = mapLayer(doc, l.id, (q) => ({ ...(q as RasterLayer), px: Tiled.from(4, b.x, b.y, b.w, b.h, d) })); } }
  else if (s) m = hide ? new Tiled(1, s.mapTiles((t) => t.map((v) => 255 - v) as Uint8ClampedArray).tiles, 255 - s.fill) : s;
  ed.commit(hide ? 'Add Layer Mask' : 'Add Layer Mask', { doc: mapLayer(doc, l.id, (q) => ({ ...q, mask: { m, on: true, linked: true, density: 100, feather: 0 } })), target: 'mask', sel: null });
}
export function dropMask(apply = false): void {
  const l = ed.layer; if (!l?.mask) return;
  if (apply && l.kind === 'raster') { const b = l.px.bounds(), m = l.mask.m; let px = l.px; if (b) { const d = px.read(b.x, b.y, b.w, b.h), a = m.read(b.x + l.x, b.y + l.y, b.w, b.h); for (let i = 0; i < a.length; i++) d[i * 4 + 3] = (d[i * 4 + 3] * a[i]) / 255; px = Tiled.from(4, b.x, b.y, b.w, b.h, d); } ed.commit('Apply Layer Mask', { doc: mapLayer(ed.doc, l.id, (q) => ({ ...(q as RasterLayer), px, mask: undefined })), target: 'pixels' }); return; }
  ed.commit(apply ? 'Apply Layer Mask' : 'Delete Layer Mask', { doc: mapLayer(ed.doc, l.id, (q) => ({ ...q, mask: undefined })), target: 'pixels' });
}
/** Load what a thumbnail stands for as a selection: opacity, mask or path. */
export function loadSel(from: 'layer' | 'mask' | 'vmask' | Tiled, mode: 'new' | 'add' | 'sub' | 'int' = 'new', l: Layer | null = ed.layer): void {
  const c = canvasRect(ed.doc); let m: Tiled | null = null;
  if (from instanceof Tiled) m = from;
  else if (!l) return;
  else if (from === 'mask') m = l.mask?.m ?? null;
  else if (from === 'vmask') m = l.vmask ? Tiled.from(1, 0, 0, c.w, c.h, pathCover(l.vmask.subs, 0, 0, 0, c.w, c.h)) : null;
  else { const b = l.kind === 'adjust' ? c : inter(layerBounds(l, ed.doc), c); if (b) { const d = flattenLayer({ ...l, fx: undefined, opacity: 1, fill: 1, mask: undefined } as Layer, ed.doc, outset(b)), o = outset(b), a = new Uint8ClampedArray(o.w * o.h); for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3]; m = Tiled.from(1, o.x, o.y, o.w, o.h, a); } }
  if (!m) { ed.say('There is nothing to load.', 'warn'); return; }
  const r = combine(ed.s.sel, m.fill || m.bounds() ? m.cropped(c) : Tiled.NONE, mode); ed.commit('Load Selection', { sel: r });
}

/* ---- arranging --------------------------------------------------------- */
export function reorder(where: 'front' | 'forward' | 'backward' | 'back' | 'reverse'): void {
  if (!on()) return;
  const ids = ed.s.active, l = ed.layer; if (!l) return;
  if (l.kind === 'raster' && l.background) { ed.say('The Background can not be reordered. Double-click it to make it a normal layer.', 'warn'); return; }
  const p = parentOf(ed.doc, l.id), list = [...(p?.kids ?? ed.doc.layers)], mine = list.filter((q) => ids.includes(q.id)), low = list[0]?.kind === 'raster' && (list[0] as RasterLayer).background ? 1 : 0; let next: Layer[];
  if (where === 'reverse') { const r = mine.slice().reverse(); let k = 0; next = list.map((q) => (ids.includes(q.id) ? r[k++] : q)); }
  else { const rest = list.filter((q) => !ids.includes(q.id)), i = list.indexOf(where === 'backward' ? mine[0] : mine[mine.length - 1]), below = list.slice(0, i).filter((q) => !ids.includes(q.id)).length, at = where === 'front' ? rest.length : where === 'back' ? low : where === 'forward' ? Math.min(rest.length, below + 1) : Math.max(low, below - 1); next = [...rest.slice(0, at), ...mine, ...rest.slice(at)]; }
  ed.commit({ front: 'Bring to Front', forward: 'Bring Forward', backward: 'Send Backward', back: 'Send to Back', reverse: 'Reverse' }[where], { doc: p ? mapLayer(ed.doc, p.id, (g) => ({ ...g, kids: next }) as Layer) : { ...ed.doc, layers: next } });
}
export type AlignTo = 'selection' | 'canvas' | 'key';
export type AlignHow = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom' | 'dtop' | 'dvcenter' | 'dbottom' | 'dleft' | 'dhcenter' | 'dright' | 'dvspace' | 'dhspace';
/** Offsets that line boxes up inside an area, or space them evenly. */
export function alignBoxes(bs: readonly Rect[], how: AlignHow, to: Rect, key = -1): { x: number; y: number }[] {
  const o = bs.map(() => ({ x: 0, y: 0 }));
  if (how[0] !== 'd') { bs.forEach((b, i) => { if (i === key) return; const t = o[i]; if (how === 'left') t.x = to.x - b.x; else if (how === 'hcenter') t.x = to.x + to.w / 2 - b.x - b.w / 2; else if (how === 'right') t.x = to.x + to.w - b.x - b.w; else if (how === 'top') t.y = to.y - b.y; else if (how === 'vcenter') t.y = to.y + to.h / 2 - b.y - b.h / 2; else t.y = to.y + to.h - b.y - b.h; }); return o; }
  const hz = how === 'dleft' || how === 'dhcenter' || how === 'dright' || how === 'dhspace', p = (b: Rect) => (hz ? b.x : b.y), s = (b: Rect) => (hz ? b.w : b.h), space = how.endsWith('space'), f = how === 'dleft' || how === 'dtop' ? 0 : how === 'dright' || how === 'dbottom' ? 1 : 0.5, ix = bs.map((_, i) => i).sort((a, b) => p(bs[a]) + s(bs[a]) * f - p(bs[b]) - s(bs[b]) * f);
  if (bs.length < 3) return o;
  const put = (i: number, v: number) => { if (hz) o[i].x = v - bs[i].x; else o[i].y = v - bs[i].y; };
  if (space) { const a = bs[ix[0]], z = bs[ix[ix.length - 1]], gap = (p(z) + s(z) - p(a) - ix.reduce((q, i) => q + s(bs[i]), 0)) / (ix.length - 1); let at = p(a); for (const i of ix) { put(i, at); at += s(bs[i]) + gap; } }
  else { const a = p(bs[ix[0]]) + s(bs[ix[0]]) * f, z = p(bs[ix[ix.length - 1]]) + s(bs[ix[ix.length - 1]]) * f; ix.forEach((i, k) => put(i, a + ((z - a) * k) / (ix.length - 1) - s(bs[i]) * f)); }
  return o;
}
export function align(how: AlignHow, to: AlignTo = 'selection'): void {
  if (!on()) return;
  if (ed.ws === 'vector') { alignNodes(how, to); return; }
  const ls = ed.active.filter((l) => !(l.kind === 'raster' && l.background)), box = (l: Layer): Rect | null => (l.kind === 'vector' ? boundsAll(l.items, ed.doc.symbols) : layerBounds(l, ed.doc)), bs = ls.map(box); if (!ls.length || bs.some((b) => !b || b.w > 1e6)) { ed.say('Select layers with content to align.', 'warn'); return; }
  const sel = ed.s.sel?.bounds(), area = sel ?? (to === 'canvas' || ls.length === 1 ? canvasRect(ed.doc) : (bs as Rect[]).reduce<Rect | null>((a, b) => union(a, b), null)!);
  if (how[0] === 'd' && ls.length < 3) { ed.say('Select three or more layers to distribute.', 'warn'); return; }
  if (ls.some((l) => lockedBy(ed.doc, l.id, 'position'))) { ed.say('Could not align because a layer is locked.', 'warn'); return; }
  const o = alignBoxes(bs as Rect[], how, area); let doc = ed.doc; ls.forEach((l, i) => { const x = Math.round(o[i].x), y = Math.round(o[i].y); if (x || y) doc = mapLayer(doc, l.id, (q) => shiftLayer(q, x, y)); }); ed.commit(how[0] === 'd' ? 'Distribute Layers' : 'Align Layers', { doc });
}
/** Turn the Background into an ordinary layer. */
export function unbackground(name = 'Layer 0'): void { const l = ed.layer; if (l?.kind === 'raster' && l.background) ed.commit('Layer From Background', { doc: mapLayer(ed.doc, l.id, (q) => ({ ...(q as RasterLayer), background: false, name, lock: { ...q.lock, position: false } })) }); }
export function background(): void { const l = ed.layer; if (!l || l.kind !== 'raster' || ed.doc.layers.some((q) => q.kind === 'raster' && q.background)) { ed.say('Could not make a Background from this layer.', 'warn'); return; } const n: RasterLayer = { ...rasterLayer('Background', flatOnBg(Tiled.from(4, 0, 0, ed.doc.w, ed.doc.h, flattenLayer(l, ed.doc, canvasRect(ed.doc))))), background: true, lock: { position: true } }; ed.commit('Background From Layer', { doc: { ...ed.doc, layers: [n, ...removeLayers(ed.doc, [l.id]).layers] }, active: [n.id] }); }
export { solidTiled, walk };
export type { VNode };
