/** Pure document operations: find, replace, insert, remove and create layers. */
import { Tiled } from '../engine/tiles';
import { rgb, type RGBA } from '../engine/color';
import type { Rect } from '../engine/geom';
import type { Adjustment, AdjKind, Artboard, Develop, Doc, GroupLayer, Id, Layer, LocalAdj, RasterLayer, State, VectorLayer, VNode } from './types';

let seq = 0;
const salt = Math.random().toString(36).slice(2, 7);
export const uid = (p = 'n'): Id => `${p}${salt}${(seq++).toString(36)}`;

/* ---- tree -------------------------------------------------------------- */
/** Visit layers bottom to top, groups after their children. Return true to stop. */
export function walk(layers: readonly Layer[], fn: (l: Layer, parent: GroupLayer | null) => boolean | void, parent: GroupLayer | null = null): boolean {
  for (const l of layers) {
    if (l.kind === 'group' && walk(l.kids, fn, l)) return true;
    if (fn(l, parent)) return true;
  }
  return false;
}
export const allLayers = (doc: Doc): Layer[] => { const o: Layer[] = []; walk(doc.layers, (l) => { o.push(l); }); return o; };
export function findLayer(doc: Doc, id: Id | undefined): Layer | null {
  if (!id) return null;
  let r: Layer | null = null;
  walk(doc.layers, (l) => { if (l.id === id) { r = l; return true; } });
  return r;
}
export function parentOf(doc: Doc, id: Id): GroupLayer | null {
  let r: GroupLayer | null = null;
  walk(doc.layers, (l, p) => { if (l.id === id) { r = p; return true; } });
  return r;
}
export const siblings = (doc: Doc, id: Id): readonly Layer[] => parentOf(doc, id)?.kids ?? doc.layers;

function mapList(list: Layer[], id: Id, fn: (l: Layer) => Layer | Layer[] | null): Layer[] {
  let hit = false;
  const out: Layer[] = [];
  for (const l of list) {
    if (l.id === id) {
      hit = true;
      const r = fn(l);
      if (r) Array.isArray(r) ? out.push(...r) : out.push(r);
    } else if (!hit && l.kind === 'group') {
      const kids = mapList(l.kids, id, fn);
      if (kids !== l.kids) { hit = true; out.push({ ...l, kids }); } else out.push(l);
    } else out.push(l);
  }
  return hit ? out : list;
}
/** Replace one layer (return null to delete, an array to splice). */
export function mapLayer(doc: Doc, id: Id, fn: (l: Layer) => Layer | Layer[] | null): Doc {
  const layers = mapList(doc.layers, id, fn);
  return layers === doc.layers ? doc : { ...doc, layers };
}
export const patchLayer = <L extends Layer>(doc: Doc, id: Id, p: Partial<L>): Doc => mapLayer(doc, id, (l) => ({ ...l, ...p }) as Layer);
export const removeLayers = (doc: Doc, ids: readonly Id[]): Doc => ids.reduce((d, id) => mapLayer(d, id, () => null), doc);
/** Insert above a sibling (or on top of the document when there is none). An open group receives it inside. */
export function insertAbove(doc: Doc, id: Id | undefined, add: Layer | Layer[], intoGroup = true): Doc {
  const list = Array.isArray(add) ? add : [add];
  const at = findLayer(doc, id);
  if (!at) return { ...doc, layers: [...doc.layers, ...list] };
  if (at.kind === 'group' && at.open && intoGroup) return mapLayer(doc, at.id, (g) => ({ ...(g as GroupLayer), kids: [...(g as GroupLayer).kids, ...list] }));
  return mapLayer(doc, at.id, (l) => [l, ...list]);
}
export const insertBelow = (doc: Doc, id: Id, add: Layer | Layer[]): Doc => mapLayer(doc, id, (l) => [...(Array.isArray(add) ? add : [add]), l]);
/** Move layers next to a target. */
export function moveLayers(doc: Doc, ids: readonly Id[], target: Id, where: 'above' | 'below' | 'into'): Doc {
  const picked = allLayers(doc).filter((l) => ids.includes(l.id) && !ids.some((o) => o !== l.id && isInside(doc, l.id, o)));
  if (!picked.length || ids.includes(target) || picked.some((p) => isInside(doc, target, p.id))) return doc;
  const d = removeLayers(doc, picked.map((l) => l.id));
  if (where === 'into') return mapLayer(d, target, (g) => (g.kind === 'group' ? { ...g, kids: [...g.kids, ...picked] } : [g, ...picked]));
  return mapLayer(d, target, (l) => (where === 'above' ? [l, ...picked] : [...picked, l]));
}
export function isInside(doc: Doc, id: Id, ancestor: Id): boolean {
  let p = parentOf(doc, id);
  while (p) { if (p.id === ancestor) return true; p = parentOf(doc, p.id); }
  return false;
}
/** True when the layer and every enclosing group are visible. */
export function shown(doc: Doc, id: Id): boolean {
  let l: Layer | null = findLayer(doc, id);
  while (l) { if (!l.visible) return false; l = parentOf(doc, l.id); }
  return true;
}
export function lockedBy(doc: Doc, id: Id, what: 'pixels' | 'position'): boolean {
  let l: Layer | null = findLayer(doc, id);
  while (l) { if (l.lock.all || l.lock[what]) return true; l = parentOf(doc, l.id); }
  return false;
}
export function uniqueName(doc: Doc, base: string): string {
  const names = new Set(allLayers(doc).map((l) => l.name));
  for (let i = 1; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`;
}
export function copyName(doc: Doc, name: string): string {
  const names = new Set(allLayers(doc).map((l) => l.name)), stem = name.replace(/ copy( \d+)?$/, '');
  if (!names.has(`${stem} copy`)) return `${stem} copy`;
  for (let i = 2; ; i++) if (!names.has(`${stem} copy ${i}`)) return `${stem} copy ${i}`;
}

/* ---- factories --------------------------------------------------------- */
const base = (name: string) => ({ id: uid('L'), name, visible: true, opacity: 1, fill: 1, lock: {}, clip: false });
export const rasterLayer = (name: string, px: Tiled = Tiled.CLEAR, x = 0, y = 0): RasterLayer => ({ ...base(name), kind: 'raster', blend: 'normal', px, x, y });
export const vectorLayer = (name: string, items: VNode[] = []): VectorLayer => ({ ...base(name), kind: 'vector', blend: 'normal', items });
export const groupLayer = (name: string, kids: Layer[] = []): GroupLayer => ({ ...base(name), kind: 'group', blend: 'passThrough', kids, open: true });
export const adjustLayer = (name: string, adj: Adjustment): Layer => ({ ...base(name), kind: 'adjust', blend: 'normal', adj });
export const fillLayer = (name: string, paint: Extract<Layer, { kind: 'fill' }>['paint']): Layer => ({ ...base(name), kind: 'fill', blend: 'normal', paint });

export function solidTiled(r: Rect, c: RGBA): Tiled {
  const d = new Uint8ClampedArray(r.w * r.h * 4), u = new Uint32Array(d.buffer);
  u.fill(((Math.round(c.a * 255) << 24) | (Math.round(c.b) << 16) | (Math.round(c.g) << 8) | Math.round(c.r)) >>> 0);
  return Tiled.from(4, r.x, r.y, r.w, r.h, d);
}
export const artboard = (name: string, x: number, y: number, w: number, h: number, bg: RGBA | null = null): Artboard => ({ id: uid('B'), name, x, y, w, h, bg });

export function newDoc(name: string, w: number, h: number, o: { dpi?: number; bg?: RGBA | null; mode?: Doc['mode']; vector?: boolean } = {}): Doc {
  const layers: Layer[] = [];
  if (o.vector) layers.push(vectorLayer('Layer 1'));
  else if (o.bg) layers.push({ ...rasterLayer('Background', solidTiled({ x: 0, y: 0, w, h }, o.bg)), background: true, lock: { position: true } });
  else layers.push(rasterLayer('Layer 1'));
  return {
    id: uid('D'), name, w, h, dpi: o.dpi ?? 72, mode: o.mode ?? 'rgb', layers, boards: [artboard('Artboard 1', 0, 0, w, h, o.vector ? o.bg ?? null : null)],
    channels: [], paths: [], guides: { v: [], h: [] }, slices: [], notes: [], counts: [], samples: [], ruler: null, persp: null, symbols: [],
  };
}
export const newState = (doc: Doc): State => ({ doc, sel: null, active: doc.layers.length ? [doc.layers[doc.layers.length - 1].id] : [], vsel: { nodes: [], pts: {} }, target: 'pixels' });
export const canvasRect = (doc: Doc): Rect => ({ x: 0, y: 0, w: doc.w, h: doc.h });

/* ---- defaults ---------------------------------------------------------- */
const LV = () => ({ ib: 0, iw: 255, g: 1, ob: 0, ow: 255 });
const LINEAR = [[0, 0], [255, 255]] as const;
export const ADJ_NAMES: Record<AdjKind, string> = {
  brightness: 'Brightness/Contrast', levels: 'Levels', curves: 'Curves', exposure: 'Exposure', vibrance: 'Vibrance', hueSat: 'Hue/Saturation',
  colorBalance: 'Color Balance', blackWhite: 'Black & White', photoFilter: 'Photo Filter', channelMixer: 'Channel Mixer', colorLookup: 'Color Lookup',
  invert: 'Invert', posterize: 'Posterize', threshold: 'Threshold', gradientMap: 'Gradient Map', selectiveColor: 'Selective Color',
  clarity: 'Clarity', dehaze: 'Dehaze', grain: 'Grain',
};
export const SEL_BANDS = ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas', 'whites', 'neutrals', 'blacks'] as const;
export function defaultAdj(t: AdjKind, fg: RGBA = rgb(0, 0, 0), bg: RGBA = rgb(255, 255, 255)): Adjustment {
  switch (t) {
    case 'brightness': return { t, brightness: 0, contrast: 0 };
    case 'levels': return { t, ch: { rgb: LV(), r: LV(), g: LV(), b: LV() } };
    case 'curves': return { t, ch: { rgb: LINEAR, r: LINEAR, g: LINEAR, b: LINEAR } };
    case 'exposure': return { t, exposure: 0, offset: 0, gamma: 1 };
    case 'vibrance': return { t, vibrance: 0, saturation: 0 };
    case 'hueSat': return { t, colorize: false, bands: Array.from({ length: 7 }, () => ({ h: 0, s: 0, l: 0 })) };
    case 'colorBalance': return { t, shadows: [0, 0, 0], mids: [0, 0, 0], highs: [0, 0, 0], keepLum: true };
    case 'blackWhite': return { t, r: 40, y: 60, g: 40, c: 60, b: 20, m: 80, tint: null };
    case 'photoFilter': return { t, color: rgb(236, 138, 0), density: 25, keepLum: true };
    case 'channelMixer': return { t, mono: false, r: [100, 0, 0, 0], g: [0, 100, 0, 0], b: [0, 0, 100, 0] };
    case 'colorLookup': return { t, name: 'None', size: 0, lut: null };
    case 'invert': return { t };
    case 'posterize': return { t, levels: 4 };
    case 'threshold': return { t, level: 128 };
    case 'gradientMap': return { t, stops: [{ pos: 0, color: fg }, { pos: 1, color: bg }], reverse: false };
    case 'selectiveColor': return { t, bands: Object.fromEntries(SEL_BANDS.map((k) => [k, [0, 0, 0, 0]])) as Record<string, [number, number, number, number]>, absolute: false };
    case 'clarity': return { t, clarity: 0, texture: 0 };
    case 'dehaze': return { t, amount: 0 };
    case 'grain': return { t, amount: 25, size: 25, rough: 50, mono: true };
  }
}
export const localAdj = (): LocalAdj => ({ exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temp: 0, tint: 0, hue: 0, saturation: 0, texture: 0, clarity: 0, dehaze: 0, sharpness: 0, noise: 0, color: null });
const wheel = () => ({ h: 0, s: 0, l: 0 });
export const defaultDevelop = (): Develop => ({
  on: true, profile: 'Color',
  temp: 0, tint: 0, exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, texture: 0, clarity: 0, dehaze: 0, vibrance: 0, saturation: 0,
  curve: { rgb: LINEAR, r: LINEAR, g: LINEAR, b: LINEAR }, para: { hi: 0, li: 0, da: 0, sh: 0, s: [25, 50, 75] },
  mixH: Array(8).fill(0), mixS: Array(8).fill(0), mixL: Array(8).fill(0), bw: false, bwMix: Array(8).fill(0), points: [],
  grade: { sh: wheel(), mid: wheel(), hi: wheel(), all: wheel(), blend: 50, balance: 0 },
  sharp: { amount: 0, radius: 1, detail: 25, mask: 0 }, nr: { lum: 0, lumDetail: 50, color: 0 },
  optics: { distort: 0, vignette: 0, defringe: 0 }, vig: { amount: 0, mid: 50, round: 0, feather: 50 }, grain: { amount: 0, size: 25, rough: 50 },
  calib: { shTint: 0, rH: 0, rS: 0, gH: 0, gS: 0, bH: 0, bS: 0 }, masks: [], spots: [],
});
