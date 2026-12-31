/** Move tool: layers, selected pixels, copies, guides, alignment. */
import { content, layerBounds, visualBounds } from '../engine/composite';
import { union, type Pt, type Rect } from '../engine/geom';
import type { Tiled } from '../engine/tiles';
import { align, layerCopy, type AlignTo } from '../model/layers';
import { findLayer, insertAbove, lockedBy, mapLayer, parentOf, uniqueName } from '../model/doc';
import { ed } from '../model/editor';
import type { Doc, Id, Layer, RasterLayer } from '../model/types';
import type { Ev, Field, MenuItem, Ov, Tool, ToolDef } from './api';
import { SEP, inSel, shiftLayer, snapRect, snapTargets, type Snap } from './common';
import { Transform, geo, lift, settle } from './transform';

/** Topmost layer with something visible under a point. */
export function layerAt(doc: Doc, p: Pt, all = false): Layer[] {
  const x = Math.floor(p.x), y = Math.floor(p.y), out: Layer[] = [];
  const visit = (ls: readonly Layer[]): boolean => {
    for (let i = ls.length - 1; i >= 0; i--) {
      const l = ls[i]; if (!l.visible || l.kind === 'adjust') continue;
      if (l.kind === 'group') { if (visit(l.kids)) return true; continue; }
      const b = layerBounds(l, doc); if (!b || x < b.x || y < b.y || x >= b.x + b.w || y >= b.y + b.h) continue;
      const c = content(l, { doc, L: 0 }, x, y, 1, 1), m = l.mask?.on ? l.mask.m.at(x - 0, y - 0) : 255;
      if (c && c[3] > 6 && m > 6) { out.push(l); if (!all) return true; }
    }
    return false;
  };
  visit(doc.layers);
  return out;
}
/** Pixels lifted by the last move, so moving them again does not cut a second hole. */
let float: { doc: Doc; id: Id; rest: Tiled; cut: Tiled; sel: Tiled } | null = null;
class Move implements Tool {
  private a: Ev | null = null; private doc0: Doc | null = null; private sel0: Tiled | null = null; private r0: Rect | null = null; private ids: Id[] = []; private fl: { rest: Tiled; cut: Tiled; sel: Tiled } | null = null; private d: Pt = { x: 0, y: 0 }; private copy = false; private sn: Snap = { v: [], h: [] }; private band: { a: Pt; b: Pt } | null = null;
  cursor(e: Ev | null): string { if (e && !this.a) { const g = ed.view?.guideAt(e.sx, e.sy); if (g) return g.axis === 'v' ? 'col-resize' : 'row-resize'; } const alt = ed.view?.held.alt; return e && inSel(e) && !this.a ? (alt ? 'arrowPlus' : 'cut') : alt ? 'arrowPlus' : 'move'; }
  hover(): void { if (ed.o('move').box) ed.view?.dirty(); }
  private auto(e: Ev): boolean { return !!ed.o('move').auto !== (e.ctrl && !ed.over); }
  down(e: Ev): void {
    const g = ed.view!.guideAt(e.sx, e.sy); if (g && !ed.over) { ed.view!.dragGuide(g.axis, g.i); return; }
    if (ed.o('move').box && ed.tool === 'move' && !ed.s.sel) { // grabbing a handle starts Free Transform
      const t = Transform.open('free'); if (t) { const h = t.cursor(e); if (h !== 'move' && h !== 'rotateView' && h !== 'crosshair') { t.down(e); return; } ed.cancel(); }
    }
    if (this.auto(e) || e.shift) {
      const l = layerAt(ed.doc, e)[0];
      if (l) { let id = l.id; if (ed.o('move').kind === 'group') { let p = parentOf(ed.doc, id); while (p) { id = p.id; p = parentOf(ed.doc, id); } }
        const on = ed.s.active; if (e.shift && this.auto(e)) ed.tweak({ active: on.includes(id) ? (on.length > 1 ? on.filter((q) => q !== id) : on) : [...on, id] }); else if (this.auto(e) && !on.includes(id)) ed.tweak({ active: [id], target: 'pixels' }); }
      else if (this.auto(e) && !e.shift) { this.band = { a: e, b: e }; return; }
    }
    this.begin(e, e.alt);
  }
  private begin(e: Ev | null, copy: boolean): boolean {
    const s = ed.s, act = ed.active; this.a = null;
    if (!act.length) { ed.say('Could not move because no layer is selected.', 'warn'); return false; }
    let doc = s.doc;
    const one = act.length === 1 && act[0].kind === 'raster' && !act[0].smart ? (act[0] as RasterLayer) : null;
    if (s.sel && one && s.target === 'pixels') {
      if (lockedBy(doc, one.id, 'pixels')) { ed.say(`Could not move the pixels because "${one.name}" is locked.`, 'warn'); return false; }
      const f = float && float.doc === doc && float.id === one.id && float.sel === s.sel && !copy ? float : { ...lift(one, s.sel, copy), sel: s.sel };
      if (!f.cut.bounds()) { ed.say('Could not move the selection because the selected area is empty.', 'warn'); return false; }
      this.fl = f; const b = f.cut.bounds()!; this.r0 = { x: b.x + one.x, y: b.y + one.y, w: b.w, h: b.h };
    } else {
      this.fl = null;
      for (const l of act) {
        if (l.kind === 'raster' && l.background) { if (!l.lock.all) { const id = l.id; doc = mapLayer(doc, id, (q) => ({ ...(q as RasterLayer), background: false, name: uniqueName(doc, 'Layer 0').replace(/ 1$/, ''), lock: { ...q.lock, position: false } })); ed.say('The Background was changed to a normal layer so it can move.'); continue; } }
        if (lockedBy(doc, l.id, 'position')) { ed.say(`Could not move "${l.name}" because its position is locked.`, 'warn'); return false; }
      }
      let ids = act.map((l) => l.id);
      // linked layers travel together
      if (act.some((l) => l.linked)) { const all: Id[] = []; const v = (ls: readonly Layer[]) => { for (const l of ls) { if (l.linked && !ids.includes(l.id)) all.push(l.id); if (l.kind === 'group') v(l.kids); } }; v(doc.layers); ids = [...ids, ...all]; }
      if (copy) { const r = layerCopy(doc, ids); doc = r.doc; ids = r.ids; }
      this.ids = ids; this.r0 = ids.reduce<Rect | null>((a, id) => union(a, geo(findLayer(doc, id)!)), null);
    }
    this.doc0 = doc; this.sel0 = s.sel; this.copy = copy; this.d = { x: 0, y: 0 }; this.a = e; this.sn = snapTargets(new Set(this.ids));
    if (doc !== s.doc) ed.live({ doc, active: this.ids.filter((id) => findLayer(doc, id)) });
    return true;
  }
  private to(dx: number, dy: number): void {
    const doc = this.doc0!; this.d = { x: dx, y: dy };
    if (this.fl) { const l = findLayer(doc, ed.s.active[0]) as RasterLayer, f = this.fl, cut = f.cut.shifted(dx, dy), px = settle(f.rest, l.background ? cut.cropped({ x: -l.x, y: -l.y, w: doc.w, h: doc.h }) : cut); ed.live({ doc: mapLayer(doc, l.id, () => ({ ...l, px })), sel: this.sel0!.shifted(dx, dy) }); return; }
    let d = doc; const dm: Rect[] = [];
    for (const id of this.ids) { const l = findLayer(doc, id)!, was = findLayer(ed.doc, id); for (const q of [was && visualBounds(was, ed.doc)]) if (q) dm.push(q); const n = shiftLayer(l, dx, dy), b = visualBounds(n, d); if (b) dm.push(b); d = mapLayer(d, id, () => n); }
    ed.live({ doc: d }, dm.some((r) => r.w > 1e6) ? 'all' : dm);
  }
  drag(e: Ev): void {
    if (this.band) { this.band.b = e; return; }
    const a = this.a; if (!a || !this.r0) return;
    let dx = e.x - a.x, dy = e.y - a.y; const wx = e.shift && Math.abs(dy) > Math.abs(dx), wy = e.shift && !wx; if (wx) dx = 0; if (wy) dy = 0;
    if (Math.hypot(e.sx - a.sx, e.sy - a.sy) < 2 && !this.d.x && !this.d.y) return;
    dx = Math.round(dx); dy = Math.round(dy);
    if (ed.prefs.snap && !e.ctrl) { const s = snapRect({ ...this.r0, x: this.r0.x + dx, y: this.r0.y + dy }, this.sn); dx = wx ? 0 : Math.round(dx + s.x); dy = wy ? 0 : Math.round(dy + s.y); }
    if (dx !== this.d.x || dy !== this.d.y) this.to(dx, dy);
  }
  up(): void {
    if (this.band) { const { a, b } = this.band; this.band = null; const r = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }; if (r.w < 2 && r.h < 2) return; const ids: Id[] = []; const v = (ls: readonly Layer[]) => { for (const l of ls) { if (!l.visible) continue; if (l.kind === 'group') { v(l.kids); continue; } if (l.kind === 'adjust' || l.kind === 'fill' || (l.kind === 'raster' && l.background)) continue; const q = layerBounds(l, ed.doc); if (q && q.x < r.x + r.w && q.x + q.w > r.x && q.y < r.y + r.h && q.y + q.h > r.y) ids.push(l.id); } }; v(ed.doc.layers); if (ids.length) ed.tweak({ active: ids }); return; }
    if (!this.a) return;
    this.a = null; this.finish(this.copy ? (this.fl ? 'Duplicate' : 'Duplicate Layer') : 'Move');
  }
  private finish(label: string, key?: string): void {
    if (!this.d.x && !this.d.y) { if (!this.copy) ed.revert(); else ed.commit(label); return; }
    ed.commit(label, undefined, key);
    if (this.fl) { const id = ed.s.active[0]; float = { doc: ed.doc, id, rest: this.fl.rest, cut: this.fl.cut.shifted(this.d.x, this.d.y), sel: ed.s.sel! }; }
  }
  cancel(): void { this.a = null; this.band = null; ed.revert(); }
  busy(): boolean { return !!this.a; }
  key(e: KeyboardEvent): boolean {
    const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!k || (e.ctrlKey && !ed.over)) return false;
    const n = e.shiftKey ? 10 : 1; if (!this.begin(null, e.altKey)) return true;
    this.to(k[0] * n, k[1] * n); this.finish(e.altKey ? 'Duplicate' : 'Nudge', e.altKey ? undefined : 'nudge');
    return true;
  }
  /** Layers under the pointer, so any of them can be picked directly. */
  menu(e: Ev): MenuItem[] { const l = layerAt(ed.doc, e, true); return l.length ? l.map((q) => ({ label: q.name, on: () => ed.s.active.includes(q.id), run: () => ed.tweak({ active: [q.id], target: 'pixels' }) })) : [{ label: 'No layers here', off: () => true }]; }
  draw(g: Ov): void {
    if (this.band) g.rect({ x: Math.min(this.band.a.x, this.band.b.x), y: Math.min(this.band.a.y, this.band.b.y), w: Math.abs(this.band.a.x - this.band.b.x), h: Math.abs(this.band.a.y - this.band.b.y) }, { stroke: g.tok('--ov-line'), dash: [3, 3] });
    if (ed.o('move').box && ed.cur && !ed.s.sel) { const b = ed.active.reduce<Rect | null>((a, l) => union(a, geo(l)), null); if (b && b.w < 1e6) { g.rect(b, { stroke: g.tok('--ov-line'), dash: [2, 2] }); for (const x of [0, 0.5, 1]) for (const y of [0, 0.5, 1]) if (x !== 0.5 || y !== 0.5) g.dot({ x: b.x + b.w * x, y: b.y + b.h * y }, 3); } }
    if (this.a && (this.d.x || this.d.y) && ed.view?.pointer && ed.prefs.tips) g.label(ed.view.pointer, `\u2192 ${this.d.x} px\n\u2193 ${this.d.y} px`, 16, 18);
  }
}
const AL = (icon: string, how: Parameters<typeof align>[0], tip: string): Field => ({ k: 'btn', icon, label: tip, tip, run: () => align(how, ed.o('move').to as AlignTo), off: () => !ed.cur });
export const alignFields = (): Field[] => [AL('alignL', 'left', 'Align left edges'), AL('alignCH', 'hcenter', 'Align horizontal centers'), AL('alignR', 'right', 'Align right edges'), AL('alignT', 'top', 'Align top edges'), AL('alignCV', 'vcenter', 'Align vertical centers'), AL('alignB', 'bottom', 'Align bottom edges'), SEP, AL('distT', 'dtop', 'Distribute top edges'), AL('distCV', 'dvcenter', 'Distribute vertical centers'), AL('distB', 'dbottom', 'Distribute bottom edges'), AL('distL', 'dleft', 'Distribute left edges'), AL('distCH', 'dhcenter', 'Distribute horizontal centers'), AL('distR', 'dright', 'Distribute right edges'), AL('distV', 'dvspace', 'Distribute vertical spacing'), AL('distH', 'dhspace', 'Distribute horizontal spacing')];
export const MOVE: ToolDef = {
  id: 'move', name: 'Move Tool', icon: 'move', key: 'V', ws: ['pixel'], slot: 'move', make: () => new Move(), help: 'Drag to move the layer or the selected pixels. Hold Alt to copy, Shift to keep a straight line. Arrow keys nudge.',
  opts: [{ k: 'bool', id: 'auto', label: 'Auto-Select:', def: false }, { k: 'sel', id: 'kind', def: 'layer', items: [['layer', 'Layer'], ['group', 'Group']], w: 68 }, { k: 'bool', id: 'box', label: 'Show Transform Controls', def: false }, SEP, ...alignFields(), SEP, { k: 'sel', id: 'to', label: 'Align To', def: 'selection', items: [['selection', 'Selection'], ['canvas', 'Canvas']], w: 82 }],
};
export { insertAbove };
