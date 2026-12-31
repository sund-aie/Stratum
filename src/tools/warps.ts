/** Puppet Warp, Perspective Warp, Liquify and Content-Aware Scale. Each takes over until confirmed. */
import { visualBounds } from '../engine/composite';
import { add, boundsOf, corners, dist, grow, homoPt, homography, inPoly, inter, outset, segDist, sub, union, type Pt, type Rect } from '../engine/geom';
import { seamCarve } from '../engine/retouch';
import { Tiled, readLevel } from '../engine/tiles';
import { Liquid, Puppet, bakeMesh, drawMesh, tiled, type LiqTool, type Mesh, type Method, type Pin } from '../engine/warp';
import { canvasRect, lockedBy, mapLayer, uniqueName } from '../model/doc';
import { ed } from '../model/editor';
import type { Id, RasterLayer } from '../model/types';
import type { Ev, Field, MenuItem, Ov, Tool, ToolDef } from './api';
import { SEP } from './common';
import { lift, settle } from './transform';
import { resizeCursor } from '../ui/cursors';

/** The active pixel layer, ready to be warped; explains and returns null otherwise. */
function grab(what: string): { l: RasterLayer; rest: Tiled | null; src: Tiled; r: Rect } | null {
  const l = ed.layer;
  if (!l || ed.active.length > 1 || l.kind !== 'raster') { ed.say(`${what} works on one pixel layer. Rasterize or select one first.`, 'warn'); return null; }
  if (lockedBy(ed.doc, l.id, 'pixels')) { ed.say(`Could not use ${what} because the layer is locked.`, 'warn'); return null; }
  if (l.background) { const id = l.id; ed.live({ doc: mapLayer(ed.doc, id, (q) => ({ ...(q as RasterLayer), background: false, name: uniqueName(ed.doc, 'Layer 0').replace(/ 1$/, ''), lock: { ...q.lock, position: false } })) }); }
  const q = ed.layer as RasterLayer, f = ed.s.sel ? lift(q, ed.s.sel) : null, src = f ? f.cut : q.px, b = src.bounds();
  if (!b) { ed.say(`Could not use ${what} because there is nothing to change.`, 'warn'); ed.revert(); return null; }
  return { l: q, rest: f ? f.rest : null, src, r: { x: b.x + q.x, y: b.y + q.y, w: b.w, h: b.h } };
}
type Held = NonNullable<ReturnType<typeof grab>>;
abstract class Job implements Tool {
  protected last: Rect | null = null; protected hist: (() => void)[] = [];
  constructor(protected g: Held) {}
  protected preview(mesh: Mesh, how: Method = 'bilinear'): void {
    const { l, src, rest } = this.g, v = ed.view!, b = outset(boundsOf(mesh.p)!);
    v.r.over.set(l.id, (L, x, y, w, h) => { const o = drawMesh(src, l.x, l.y, mesh, L, x, y, w, h, how); if (!rest) return o; const s = Math.pow(2, -L), d = readLevel(rest, L, x - Math.round(l.x * s), y - Math.round(l.y * s), w, h).slice() as Uint8ClampedArray; over(d, o); return d; });
    this.touch(b);
  }
  protected touch(b: Rect): void { const l = this.g.l, m = visualBounds(l, ed.doc), k = m ? Math.max(4, (m.w - this.g.r.w) / 2) + 2 : 4, d = [grow(b, k)]; if (this.last) d.push(this.last); else d.push(grow(this.g.r, k)); this.last = grow(b, k); ed.view!.damage(d); }
  protected clear(): void { const v = ed.view!; v.r.over.delete(this.g.l.id); if (this.last) v.damage([this.last, this.g.r]); }
  protected put(px: Tiled, label: string): void { const { l, rest } = this.g, p = px.shifted(-l.x, -l.y); ed.commit(label, { doc: mapLayer(ed.doc, l.id, (q) => ({ ...(q as RasterLayer), px: rest ? settle(rest, p) : p })) }, undefined, 'all'); }
  undo(): boolean { const f = this.hist.pop(); if (!f) { ed.cancel(); return true; } f(); ed.view?.dirty(); ed.emit(); return true; }
  busy(): boolean { return true; }
  cancel(): void { this.clear(); ed.revert(); }
  key(e: KeyboardEvent): boolean { if (e.key === 'Enter') { ed.finish(); return true; } if (e.key === 'Escape') { ed.cancel(); return true; } return false; }
}
function over(d: Uint8ClampedArray, s: Uint8ClampedArray): void { for (let i = 0; i < d.length; i += 4) { const a = s[i + 3] / 255; if (!a) continue; const b = d[i + 3] / 255, o = a + b * (1 - a); for (let c = 0; c < 3; c++) d[i + c] = (s[i + c] * a + d[i + c] * b * (1 - a)) / o; d[i + 3] = o * 255; } }

/* ---- puppet warp ------------------------------------------------------- */
class PuppetWarp extends Job {
  private p!: Puppet; private pins: Pin[] = []; private sel = -1; private d: { i: number; at: Pt; rot: boolean; a0: number; r0: number; moved: boolean } | null = null;
  enter(): void { this.build(); this.show(); }
  private build(): void { const o = ed.o('puppet'), { src, l, r } = this.g, old = this.pins.map((q) => ({ s: this.p.mesh.s[q.v], q })); this.p = new Puppet(src, l.x, l.y, Math.max(6, Math.sqrt((r.w * r.h) / ({ fewer: 220, normal: 650, more: 1800 }[o.density as string] ?? 650))), o.expand); this.pins = old.map(({ s, q }) => ({ ...q, v: this.p.nearest(s, false) })); }
  private show(): void { this.p.solve(this.pins, ed.o('puppet').mode); this.preview({ ...this.p.mesh, p: this.p.mesh.p.map((q) => ({ ...q })) }); }
  private save(): void { const p = this.pins.map((q) => ({ ...q })), s = this.sel; this.hist.push(() => { this.pins = p; this.sel = s; this.show(); }); }
  private at(e: Ev, r = 9): number { return this.pins.findIndex((q) => { const w = ed.view!.toWin(q); return Math.hypot(w.x - e.sx, w.y - e.sy) < r; }); }
  cursor(e: Ev | null): string { if (!e) return 'pin'; const i = this.at(e); if (i >= 0) return ed.view!.held.alt ? 'cut' : 'move'; return this.ring(e) >= 0 ? 'rotateView' : 'pin'; }
  private ring(e: Ev): number { if (!e.alt || this.sel < 0) return -1; const w = ed.view!.toWin(this.pins[this.sel]), d = Math.hypot(w.x - e.sx, w.y - e.sy); return d > 9 && d < 34 ? this.sel : -1; }
  down(e: Ev): void {
    const k = this.ring(e), i = this.at(e);
    if (e.alt && i >= 0) { this.save(); this.pins = this.pins.filter((_, q) => q !== i); this.sel = -1; this.show(); ed.emit(); return; }
    if (k >= 0) { this.save(); const q = this.pins[k]; this.d = { i: k, at: e, rot: true, a0: Math.atan2(e.y - q.y, e.x - q.x), r0: q.rot ?? this.turn(k), moved: false }; return; }
    this.save();
    if (i >= 0) { this.sel = i; this.d = { i, at: e, rot: false, a0: 0, r0: 0, moved: false }; ed.emit(); return; }
    const v = this.p.nearest(e), q = this.p.mesh.p[v], m = this.p.mesh; let inside = false; for (let t = 0; t < m.tri.length && !inside; t += 3) inside = inPoly([m.p[m.tri[t]], m.p[m.tri[t + 1]], m.p[m.tri[t + 2]]], e.x, e.y); if (!inside && dist(q, e) * ed.view!.z > 10) { this.hist.pop(); ed.say('Click on the picture to add a pin.', 'warn'); return; }
    this.pins = [...this.pins, { v, x: q.x, y: q.y, rot: null, z: 0 }]; this.sel = this.pins.length - 1; this.d = { i: this.sel, at: e, rot: false, a0: 0, r0: 0, moved: false }; this.show(); ed.emit();
  }
  /** Current turn of the mesh around a pin. */
  private turn(i: number): number { const v = this.pins[i].v, { s, p } = this.p.mesh; let a = 0, b = 0; s.forEach((q, k) => { const d = dist(q, s[v]); if (k !== v && d < this.p.step * 1.6) { const u = sub(q, s[v]), w = sub(p[k], p[v]); a += u.x * w.x + u.y * w.y; b += u.x * w.y - u.y * w.x; } }); return Math.atan2(b, a); }
  drag(e: Ev): void {
    const d = this.d; if (!d) return; const q = this.pins[d.i];
    if (d.rot) { let a = d.r0 + Math.atan2(e.y - q.y, e.x - q.x) - d.a0; if (e.shift) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12); this.pins = this.pins.map((p, i) => (i === d.i ? { ...p, rot: a } : p)); }
    else { const m = sub(e, d.at); d.at = e; if (!m.x && !m.y) return; this.pins = this.pins.map((p, i) => (i === d.i ? { ...p, x: p.x + m.x, y: p.y + m.y } : p)); }
    d.moved = true; this.show(); ed.emit();
  }
  up(): void { this.d = null; }
  key(e: KeyboardEvent): boolean { if ((e.key === 'Delete' || e.key === 'Backspace') && this.sel >= 0) { this.save(); this.pins = this.pins.filter((_, i) => i !== this.sel); this.sel = -1; this.show(); ed.emit(); return true; } return super.key(e); }
  opt(id: string): void { if (id === 'density' || id === 'expand') this.build(); this.show(); }
  depth(by: number): void { if (this.sel < 0) return; this.save(); this.pins = this.pins.map((q, i) => (i === this.sel ? { ...q, z: q.z + by } : q)); this.show(); ed.emit(); }
  clearPins(): void { this.save(); this.pins = []; this.sel = -1; this.show(); ed.emit(); }
  get pin(): Pin | null { return this.pins[this.sel] ?? null; }
  setRot(v: number | null): void { if (this.sel < 0) return; this.save(); this.pins = this.pins.map((q, i) => (i === this.sel ? { ...q, rot: v === null ? null : (v * Math.PI) / 180 } : q)); this.show(); ed.emit(); }
  degrees(): number { return this.sel < 0 ? 0 : ((this.pins[this.sel].rot ?? this.turn(this.sel)) * 180) / Math.PI; }
  menu(): MenuItem[] { return [{ label: 'Delete Pin', off: () => this.sel < 0, run: () => { this.save(); this.pins = this.pins.filter((_, i) => i !== this.sel); this.sel = -1; this.show(); ed.emit(); } }, { label: 'Remove All Pins', off: () => !this.pins.length, run: () => this.clearPins() }, null, { label: 'Bring Pin Forward', off: () => this.sel < 0, run: () => this.depth(1) }, { label: 'Send Pin Backward', off: () => this.sel < 0, run: () => this.depth(-1) }]; }
  draw(g: Ov): void {
    const m = this.p.mesh;
    if (ed.o('puppet').mesh) { const c = g.c, done = new Set<number>(); c.beginPath(); for (let t = 0; t < m.tri.length; t += 3) for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) { const i = m.tri[t + a], j = m.tri[t + b], k = Math.min(i, j) * 1e6 + Math.max(i, j); if (done.has(k)) continue; done.add(k); const p = g.at(m.p[i]), q = g.at(m.p[j]); c.moveTo(p.x, p.y); c.lineTo(q.x, q.y); } c.strokeStyle = g.tok('--ov-line'); c.globalAlpha = 0.55; c.lineWidth = 0.7; c.stroke(); c.globalAlpha = 1; }
    this.pins.forEach((q, i) => { g.circle(q, 6, { fill: g.tok('--ov-dark') }); g.circle(q, 4.6, { fill: '#ffd21c' }); if (i === this.sel) g.circle(q, 1.9, { fill: g.tok('--ov-dark') }); });
    if (this.sel >= 0 && ed.view?.held.alt) g.circle(this.pins[this.sel], 24, { stroke: g.tok('--ov-line') });
  }
  commit(): void { this.clear(); if (!this.pins.length) { ed.revert(); return; } this.p.solve(this.pins, ed.o('puppet').mode); this.put(bakeMesh(this.g.src, this.g.l.x, this.g.l.y, this.p.mesh, 'bicubic'), 'Puppet Warp'); }
}
const pup = () => (ed.modal instanceof PuppetWarp ? ed.modal : null);
export const PUPPET: ToolDef = {
  id: 'puppet', name: 'Puppet Warp', icon: 'puppet', ws: ['pixel', 'vector', 'photo'], borrow: false, make: () => null as unknown as Tool, help: 'Click to add pins, drag them to bend the picture. Alt-click removes a pin; hold Alt beside a pin to turn it. Enter applies.',
  opts: () => [{ k: 'sel', id: 'mode', label: 'Mode', def: 'normal', items: [['distort', 'Distort'], ['normal', 'Normal'], ['rigid', 'Rigid']], w: 78 }, { k: 'sel', id: 'density', label: 'Density', def: 'normal', items: [['fewer', 'Fewer Points'], ['normal', 'Normal'], ['more', 'More Points']], w: 96 }, { k: 'num', id: 'expand', label: 'Expansion', def: 2, min: 0, max: 100, unit: 'px' }, { k: 'bool', id: 'mesh', label: 'Show Mesh', def: true }, SEP, { k: 'btn', icon: 'up', label: 'Bring pin forward', tip: 'Pin depth: forward', run: () => pup()?.depth(1), off: () => !pup()?.pin }, { k: 'btn', icon: 'down', label: 'Send pin backward', tip: 'Pin depth: backward', run: () => pup()?.depth(-1), off: () => !pup()?.pin }, { k: 'btn', label: 'Auto Rotate', run: () => pup()?.setRot(null), on: () => !!pup()?.pin && pup()!.pin!.rot === null, off: () => !pup()?.pin }, { k: 'info', text: () => `${(pup()?.degrees() ?? 0).toFixed(0)}\u00b0` }, { k: 'btn', icon: 'reset', label: 'Remove all pins', tip: 'Remove all pins', run: () => pup()?.clearPins() }] as Field[],
};

/* ---- perspective warp -------------------------------------------------- */
interface Quad { s: number[] }
/** Draw planes over the picture, then drag their corners. Shared corners stay joined. */
class PerspWarp extends Job {
  private s: Pt[] = []; private t: Pt[] = []; private quads: Quad[] = []; private hot: { i: number; at: Pt; p0: Pt[] } | null = null; private mk: { a: Pt; b: Pt } | null = null; private sel: [number, number] | null = null; private mesh: { m: Mesh; quad: Int32Array; pup: Puppet } | null = null;
  get stage(): 'layout' | 'warp' { return ed.o('perspWarp').stage; }
  cursor(e: Ev | null): string { return e && this.near(e) >= 0 ? 'arrowWhite' : this.stage === 'layout' ? 'crosshair' : 'arrow'; }
  private pts(): Pt[] { return this.stage === 'layout' ? this.s : this.t; }
  private near(e: Ev, r = 9): number { return this.pts().findIndex((q) => { const w = ed.view!.toWin(q); return Math.hypot(w.x - e.sx, w.y - e.sy) < r; }); }
  private save(): void { const s = this.s, t = this.t, q = this.quads; this.hist.push(() => { this.s = s; this.t = t; this.quads = q; this.mesh = null; if (this.stage === 'warp') this.show(); }); }
  private edge(e: Ev): [number, number] | null { const p = this.pts(), v = ed.view!; for (const q of this.quads) for (let i = 0; i < 4; i++) { const a = q.s[i], b = q.s[(i + 1) % 4]; if (segDist({ x: e.sx, y: e.sy }, v.toWin(p[a]), v.toWin(p[b])).d < 6) return [a, b]; } return null; }
  down(e: Ev): void {
    const i = this.near(e);
    if (i >= 0) { this.save(); this.hot = { i, at: e, p0: this.pts() }; return; }
    if (this.stage === 'layout') { this.save(); this.mk = { a: e, b: e }; return; }
    const g = this.edge(e); if (g && e.shift) { this.sel = this.sel && this.sel[0] === g[0] && this.sel[1] === g[1] ? null : g; this.save(); this.straighten(g); }
  }
  drag(e: Ev): void {
    if (this.hot) { const d = sub(e, this.hot.at), n = this.hot.p0.map((p, i) => (i === this.hot!.i ? add(p, d) : p)); if (this.stage === 'layout') { this.s = this.t = n; } else { this.t = n; this.show(); } ed.view!.dirty(); return; }
    if (this.mk) this.mk.b = e;
  }
  up(): void {
    if (this.hot) { if (this.stage === 'layout') this.weld(this.hot.i); this.hot = null; return; }
    const m = this.mk; this.mk = null; if (!m) return;
    const w = Math.abs(m.b.x - m.a.x), h = Math.abs(m.b.y - m.a.y); if (Math.min(w, h) * ed.view!.z < 12) { this.hist.pop(); return; }
    const r = { x: Math.min(m.a.x, m.b.x), y: Math.min(m.a.y, m.b.y), w, h }, n = this.s.length; this.s = this.t = [...this.s, ...corners(r)]; this.quads = [...this.quads, { s: [n, n + 1, n + 2, n + 3] }]; for (let k = 3; k >= 0; k--) this.weld(n + k); ed.emit();
  }
  /** Snap a corner onto a corner of another plane and join them. */
  private weld(i: number): void {
    const v = ed.view!, j = this.s.findIndex((p, k) => k !== i && dist(v.toWin(p), v.toWin(this.s[i])) < 11 && !this.quads.some((q) => q.s.includes(i) && q.s.includes(k))); if (j < 0) return;
    this.quads = this.quads.map((q) => ({ s: q.s.map((k) => (k === i ? j : k)).map((k) => (k > i ? k - 1 : k)) })); this.s = this.t = this.s.filter((_, k) => k !== i);
  }
  private straighten(only?: [number, number], axis?: 'v' | 'h'): void { const t = this.t.map((p) => ({ ...p })); const done = new Set<string>(); for (const q of this.quads) for (let i = 0; i < 4; i++) { const a = q.s[i], b = q.s[(i + 1) % 4], k = `${Math.min(a, b)},${Math.max(a, b)}`; if (done.has(k) || (only && !(only.includes(a) && only.includes(b)))) continue; done.add(k); const dx = Math.abs(t[a].x - t[b].x), dy = Math.abs(t[a].y - t[b].y), vert = dy > dx; if (axis && (axis === 'v') !== vert) continue; if (vert) t[a].x = t[b].x = (t[a].x + t[b].x) / 2; else t[a].y = t[b].y = (t[a].y + t[b].y) / 2; } this.t = t; this.show(); ed.emit(); }
  auto(axis?: 'v' | 'h'): void { if (!this.quads.length) return; this.save(); if (this.stage !== 'warp') ed.setO({ stage: 'warp' }, 'perspWarp'); this.straighten(undefined, axis); }
  opt(id: string, v: unknown): void { if (id !== 'stage') return; if (v === 'warp') { if (!this.quads.length) { ed.say('Drag to draw a plane first.', 'warn'); ed.opts.perspWarp = { ...ed.o('perspWarp'), stage: 'layout' }; return; } this.t = this.s; this.mesh = null; this.show(); } else { this.clear(); this.t = this.s; } }
  /** Planes follow their corners exactly; everything around them is carried along smoothly. */
  private solve(): Mesh {
    const { src, l, r } = this.g;
    if (!this.mesh) { const p = new Puppet(src, l.x, l.y, Math.max(8, Math.sqrt((r.w * r.h) / 1500)), 1), m = p.mesh; this.mesh = { m, pup: p, quad: Int32Array.from(m.s, (q) => this.quads.findIndex((k) => inPoly(k.s.map((i) => this.s[i]), q.x, q.y))) }; }
    const { m, quad, pup } = this.mesh, hs = this.quads.map((q) => homography(q.s.map((i) => this.s[i]), q.s.map((i) => this.t[i]))), pins: Pin[] = [];
    quad.forEach((k, i) => { if (k >= 0) { const p = homoPt(hs[k], m.s[i]); pins.push({ v: i, x: p.x, y: p.y, rot: null, z: 0 }); } });
    if (!pins.length) { const h = hs[0]; m.s.forEach((q, i) => { const p = homoPt(h, q); m.p[i] = p; }); } else pup.solve(pins, 'distort');
    return m;
  }
  private show(): void { const m = this.solve(); this.preview({ ...m, z: undefined, p: m.p.map((q) => ({ ...q })) }); }
  key(e: KeyboardEvent): boolean {
    if (this.stage === 'layout' && e.key === 'Enter') { ed.setO({ stage: 'warp' }, 'perspWarp'); return true; }
    if ((e.key === 'l' || e.key === 'L' || e.key === 'w' || e.key === 'W') && !e.ctrlKey) { ed.setO({ stage: e.key.toLowerCase() === 'l' ? 'layout' : 'warp' }, 'perspWarp'); return true; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.stage === 'layout' && this.quads.length) { this.save(); const q = this.quads[this.quads.length - 1], left = this.quads.slice(0, -1), gone = q.s.filter((i) => !left.some((k) => k.s.includes(i))).sort((a, b) => b - a); let s = this.s; this.quads = left; for (const g of gone) { s = s.filter((_, i) => i !== g); this.quads = this.quads.map((k) => ({ s: k.s.map((i) => (i > g ? i - 1 : i)) })); } this.s = this.t = s; ed.view!.dirty(); return true; }
    return super.key(e);
  }
  draw(g: Ov): void {
    const p = this.pts(); if (this.mk) g.rect({ x: Math.min(this.mk.a.x, this.mk.b.x), y: Math.min(this.mk.a.y, this.mk.b.y), w: Math.abs(this.mk.a.x - this.mk.b.x), h: Math.abs(this.mk.a.y - this.mk.b.y) }, { stroke: g.tok('--ov-line') });
    for (const q of this.quads) { const c = q.s.map((i) => p[i]), h = homography(corners({ x: 0, y: 0, w: 1, h: 1 }), c); for (let i = 1; i < 6; i++) for (const ax of [0, 1]) { const t = i / 6; g.line(homoPt(h, ax ? { x: t, y: 0 } : { x: 0, y: t }), homoPt(h, ax ? { x: t, y: 1 } : { x: 1, y: t }), { stroke: g.tok('--ov-line'), w: 0.6 }); } g.poly(c, true, { stroke: g.tok('--ov-dark'), w: 3 }); g.poly(c, true, { stroke: g.tok('--ov-light'), w: 1.4 }); }
    p.forEach((q) => { g.circle(q, 6, { fill: g.tok('--ov-dark') }); g.circle(q, 4.5, { fill: g.tok('--ov-light') }); });
  }
  commit(): void { this.clear(); if (!this.quads.length || this.stage === 'layout' || this.s.every((p, i) => dist(p, this.t[i]) < 1e-6)) { ed.revert(); return; } const m = this.solve(); this.put(bakeMesh(this.g.src, this.g.l.x, this.g.l.y, { ...m, z: undefined }, 'bicubic'), 'Perspective Warp'); }
}
const pw = () => (ed.modal instanceof PerspWarp ? ed.modal : null);
export const PERSPWARP: ToolDef = { id: 'perspWarp', name: 'Perspective Warp', icon: 'perspCrop', ws: ['pixel', 'photo'], borrow: false, make: () => null as unknown as Tool, help: 'Layout: drag planes over the walls of a building; corners that touch are joined. Warp: drag the corners. Shift-click an edge to straighten it.', opts: [{ k: 'sel', id: 'stage', label: '', def: 'layout', items: [['layout', 'Layout'], ['warp', 'Warp']], w: 76 }, SEP, { k: 'btn', label: 'Straighten Verticals', run: () => pw()?.auto('v') }, { k: 'btn', label: 'Level Horizontals', run: () => pw()?.auto('h') }, { k: 'btn', label: 'Automatic', tip: 'Straighten both ways', run: () => pw()?.auto() }] };

/* ---- liquify ----------------------------------------------------------- */
class Liquify extends Job {
  private f: Liquid; private on = false; private at: Ev | null = null; private p: Pt | null = null;
  constructor(g: Held) { super(g); this.f = new Liquid(outset(grow(g.r, Math.max(20, Math.max(g.r.w, g.r.h) * 0.12)))); }
  enter(): void { this.show(this.f.r); }
  private show(r: Rect): void { const { l, src, rest } = this.g; ed.view!.r.over.set(l.id, (L, x, y, w, h) => { const o = this.f.draw(src, l.x, l.y, L, x, y, w, h, 'bilinear'); if (!rest) return o; const s = Math.pow(2, -L), d = readLevel(rest, L, x - Math.round(l.x * s), y - Math.round(l.y * s), w, h).slice() as Uint8ClampedArray; over(d, o); return d; }); this.last = union(this.last, r); ed.view!.damage([r]); }
  cursor(): string { return 'none'; }
  private tool(e: Ev): LiqTool { const t = ed.o('liquify').t as LiqTool; if (e.alt) return ({ twirl: 'twirlL', pucker: 'bloat', bloat: 'pucker', freeze: 'thaw', thaw: 'freeze' } as Partial<Record<LiqTool, LiqTool>>)[t] ?? 'reconstruct'; return t; }
  private dab(e: Ev, mx: number, my: number): void { const o = ed.o('liquify'), r = this.f.dab(this.tool(e), e, mx, my, o.size, o.density, o.pressure * (o.pen && e.pen ? e.p : 1), o.rate); if (r.w) this.show(r); }
  down(e: Ev): void { const k = this.f.copy(); this.hist.push(() => { this.f = k; this.show(k.r); }); if (this.hist.length > 30) this.hist.shift(); this.on = true; this.p = e; this.at = e; if (!['push', 'left'].includes(this.tool(e))) this.dab(e, 0, 0); }
  drag(e: Ev): void { this.at = e; const p = this.p; if (!this.on || !p) return; const o = ed.o('liquify'), n = Math.max(1, Math.ceil(dist(p, e) / Math.max(1, o.size * 0.08))), t = this.tool(e), step = t === 'push' || t === 'left' || t === 'freeze' || t === 'thaw'; if (step) for (let i = 1; i <= n; i++) this.dab({ ...e, x: p.x + ((e.x - p.x) * i) / n, y: p.y + ((e.y - p.y) * i) / n }, (e.x - p.x) / n, (e.y - p.y) / n); this.p = e; }
  pulse(): void { if (this.on && this.at && !['push', 'left', 'freeze', 'thaw'].includes(this.tool(this.at))) this.dab(this.at, 0, 0); }
  up(): void { this.on = false; this.p = null; }
  hover(e: Ev): void { this.at = e; }
  restore(k: number): void { const o = this.f.copy(); this.hist.push(() => { this.f = o; this.show(o.r); }); const f = this.f; for (let i = 0; i < f.dx.length; i++) { f.dx[i] *= k; f.dy[i] *= k; } this.show(f.r); ed.emit(); }
  mask(how: 'none' | 'all' | 'invert' | 'sel'): void { const f = this.f, s = ed.s.sel; for (let j = 0; j < f.h; j++) for (let i = 0; i < f.w; i++) { const q = j * f.w + i; f.frozen[q] = how === 'none' ? 0 : how === 'all' ? 1 : how === 'invert' ? 1 - f.frozen[q] : s ? 1 - s.at(Math.floor(f.r.x + i * f.k), Math.floor(f.r.y + j * f.k)) / 255 : 0; } ed.view!.dirty(); }
  key(e: KeyboardEvent): boolean {
    const o = ed.o('liquify'), m: Record<string, LiqTool> = { w: 'push', r: 'reconstruct', e: 'smooth', c: 'twirl', s: 'pucker', b: 'bloat', o: 'left', f: 'freeze', d: 'thaw' };
    if (e.key === '[' || e.key === ']') { ed.setO({ size: Math.max(2, Math.min(3000, Math.round(o.size * (e.key === ']' ? 1.15 : 0.87) + (e.key === ']' ? 1 : -1)))) }, 'liquify'); return true; }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && m[e.key.toLowerCase()]) { ed.setO({ t: m[e.key.toLowerCase()] }, 'liquify'); return true; } return super.key(e);
  }
  draw(g: Ov): void {
    const f = this.f, o = ed.o('liquify'), { c } = g, d = { x: 0, y: 0 };
    if (o.frozen) { const w = f.w, h = f.h; if (f.frozen.some((v) => v > 0.02)) { const cv = new OffscreenCanvas(w, h), x = cv.getContext('2d')!, m = x.createImageData(w, h); for (let i = 0; i < f.frozen.length; i++) { m.data[i * 4] = 230; m.data[i * 4 + 1] = 30; m.data[i * 4 + 2] = 40; m.data[i * 4 + 3] = f.frozen[i] * 120; } x.putImageData(m, 0, 0); const q = c.getTransform(); c.save(); c.setTransform(q.multiply(g.m)); c.drawImage(cv, f.r.x - f.k / 2, f.r.y - f.k / 2, w * f.k, h * f.k); c.restore(); } }
    if (o.mesh) { const st = Math.max(6, Math.round(28 / g.z)); c.beginPath(); for (const ax of [0, 1]) for (let a = ax ? f.r.x : f.r.y; a <= (ax ? f.r.x + f.r.w : f.r.y + f.r.h); a += st) for (let b = ax ? f.r.y : f.r.x, first = true; b <= (ax ? f.r.y + f.r.h : f.r.x + f.r.w); b += st / 2, first = false) { const X = ax ? a : b, Y = ax ? b : a; f.at(X, Y, d); const p = g.at({ x: X - d.x, y: Y - d.y }); if (first) c.moveTo(p.x, p.y); else c.lineTo(p.x, p.y); } c.strokeStyle = g.tok('--ov-line'); c.globalAlpha = 0.5; c.lineWidth = 0.7; c.stroke(); c.globalAlpha = 1; }
    const e = ed.view?.pointer ?? this.at; if (e) { const q = g.at(e); g.duo(() => c.arc(q.x, q.y, (o.size / 2) * g.z, 0, 7)); g.duo(() => { c.moveTo(q.x - 3, q.y); c.lineTo(q.x + 3, q.y); c.moveTo(q.x, q.y - 3); c.lineTo(q.x, q.y + 3); }); }
  }
  commit(): void { this.clear(); const f = this.f, { src, l } = this.g; if (!f.dx.some((v) => v) && !f.dy.some((v) => v)) { ed.revert(); return; } this.put(tiled(4, f.r, (x, y, w, h) => f.draw(src, l.x, l.y, 0, x, y, w, h, 'bicubic')), 'Liquify'); }
}
const lq = () => (ed.modal instanceof Liquify ? ed.modal : null);
export const LIQUIFY: ToolDef = {
  id: 'liquify', name: 'Liquify', icon: 'warp', ws: ['pixel', 'photo'], borrow: false, make: () => null as unknown as Tool, help: 'Drag to push pixels like wet paint. Hold Alt to reverse the tool. [ and ] change the size. Enter applies.',
  opts: [{ k: 'icons', id: 't', def: 'push', items: [['push', 'Forward Warp (W)', 'warp'], ['reconstruct', 'Reconstruct (R)', 'historyBrush'], ['smooth', 'Smooth (E)', 'smooth'], ['twirl', 'Twirl Clockwise (C)', 'twirl'], ['pucker', 'Pucker (S)', 'pucker'], ['bloat', 'Bloat (B)', 'bloat'], ['left', 'Push Left (O)', 'smudge'], ['freeze', 'Freeze Mask (F)', 'lock'], ['thaw', 'Thaw Mask (D)', 'unlink']] }, { k: 'num', id: 'size', label: 'Size', def: 120, min: 2, max: 3000, unit: 'px', log: true }, { k: 'num', id: 'density', label: 'Density', def: 50, min: 0, max: 100 }, { k: 'num', id: 'pressure', label: 'Pressure', def: 100, min: 1, max: 100 }, { k: 'num', id: 'rate', label: 'Rate', def: 60, min: 1, max: 100 }, { k: 'bool', id: 'pen', label: 'Pen Pressure', def: true }, SEP, { k: 'bool', id: 'mesh', label: 'Mesh', def: false }, { k: 'bool', id: 'frozen', label: 'Mask', def: true }, { k: 'btn', label: 'Invert', tip: 'Invert the freeze mask', run: () => lq()?.mask('invert') }, { k: 'btn', label: 'None', tip: 'Thaw everything', run: () => lq()?.mask('none') }, SEP, { k: 'btn', label: 'Reconstruct', tip: 'Undo half of the distortion', run: () => lq()?.restore(0.5) }, { k: 'btn', label: 'Restore All', run: () => lq()?.restore(0) }],
};

/* ---- content-aware scale ----------------------------------------------- */
class AwareScale extends Job {
  private b: Rect; private hot: { h: string; at: Pt; b: Rect } | null = null; private px: Tiled | null = null; private run = 0;
  constructor(g: Held) { super(g); this.b = g.r; }
  get box(): Rect { return this.b; }
  private grips(): [string, Pt][] { const { x, y, w, h } = this.b; return [['nw', { x, y }], ['n', { x: x + w / 2, y }], ['ne', { x: x + w, y }], ['e', { x: x + w, y: y + h / 2 }], ['se', { x: x + w, y: y + h }], ['s', { x: x + w / 2, y: y + h }], ['sw', { x, y: y + h }], ['w', { x, y: y + h / 2 }]]; }
  private hit(e: Ev): string { for (const [k, p] of this.grips()) { const w = ed.view!.toWin(p); if (Math.hypot(w.x - e.sx, w.y - e.sy) < 8) return k; } return e.x >= this.b.x && e.y >= this.b.y && e.x < this.b.x + this.b.w && e.y < this.b.y + this.b.h ? 'move' : ''; }
  cursor(e: Ev | null): string { const h = e ? this.hot?.h ?? this.hit(e) : ''; return h === 'move' ? 'move' : h ? resizeCursor(({ e: 0, w: 0, n: 90, s: 90, nw: 45, se: 45, ne: 135, sw: 135 } as Record<string, number>)[h]) : 'default'; }
  down(e: Ev): void { const h = this.hit(e); if (!h) return; const b = this.b, p = this.px; this.hist.push(() => { this.b = b; this.px = p; this.show(); }); this.hot = { h, at: e, b }; }
  drag(e: Ev): void {
    const g = this.hot; if (!g) return; const d = sub(e, g.at); let { x, y, w, h } = g.b;
    if (g.h === 'move') { x += d.x; y += d.y; } else { if (g.h.includes('e')) w = g.b.w + d.x; if (g.h.includes('s')) h = g.b.h + d.y; if (g.h.includes('w')) { w = g.b.w - d.x; x += d.x; } if (g.h.includes('n')) { h = g.b.h - d.y; y += d.y; } if (e.shift && g.h.length === 2) { const k = Math.max(w / g.b.w, h / g.b.h); if (g.h.includes('w')) x = g.b.x + g.b.w * (1 - k); if (g.h.includes('n')) y = g.b.y + g.b.h * (1 - k); w = g.b.w * k; h = g.b.h * k; } }
    this.b = { x: Math.round(x), y: Math.round(y), w: Math.max(4, Math.round(w)), h: Math.max(4, Math.round(h)) }; this.show();
  }
  up(): void { if (this.hot) { this.hot = null; void this.calc(false); } }
  opt(): void { void this.calc(false); }
  size(w: number, h: number): void { this.b = { ...this.b, w: Math.max(4, Math.round(w)), h: Math.max(4, Math.round(h)) }; void this.calc(false); }
  /** Carve at reduced size while adjusting, at full size when applied. */
  private async calc(full: boolean): Promise<Tiled | null> {
    const id = ++this.run, { r, src, l } = this.g, o = ed.o('awareScale'), n = r.w * r.h; let L = 0; if (!full) while (n >> (2 * L) > 260000) L++;
    const k = 1 << L, w = Math.max(2, Math.round(r.w / k)), h = Math.max(2, Math.round(r.h / k)), d = readLevel(src, L, Math.round((r.x - l.x) / k), Math.round((r.y - l.y) / k), w, h), ch = ed.doc.channels.find((c) => c.id === o.protect), prot = ch ? Uint8Array.from(readLevel(ch.m, L, Math.round(r.x / k), Math.round(r.y / k), w, h)) : null;
    // Amount mixes plain scaling with seam removal: scale part of the way first
    const a = o.amount / 100, W = Math.max(2, Math.round(this.b.w / k)), H = Math.max(2, Math.round(this.b.h / k)), mw = Math.round(W + (w - W) * a), mh = Math.round(H + (h - H) * a);
    const pre = mw === w && mh === h ? d : scaleBuf(d, w, h, mw, mh), pp = prot && (mw !== w || mh !== h) ? Uint8Array.from({ length: mw * mh }, (_, i) => prot[Math.min(h - 1, Math.floor((Math.floor(i / mw) * h) / mh)) * w + Math.min(w - 1, Math.floor(((i % mw) * w) / mw))]) : prot;
    const out = await seamCarve(pre, mw, mh, W, H, { protect: pp, skin: o.skin, step: full ? undefined : () => new Promise<void>((q) => setTimeout(q, 0)) }); if (id !== this.run && !full) return null;
    if (full) return Tiled.from(4, this.b.x, this.b.y, W, H, out);
    this.px = Tiled.from(4, 0, 0, W, H, out); this.show(k); return null;
  }
  private k = 1;
  private show(k = this.k): void {
    this.k = k; const { r, src, l } = this.g, b = this.b, s = this.px, base = s ? { t: s, x: 0, y: 0, w: s.bounds()?.w ?? 1, h: s.bounds()?.h ?? 1 } : { t: src, x: r.x - l.x, y: r.y - l.y, w: r.w, h: r.h }, mesh: Mesh = { p: corners(b), s: corners({ x: base.x, y: base.y, w: base.w, h: base.h }), tri: Uint32Array.from([0, 1, 2, 0, 2, 3]) };
    ed.view!.r.over.set(l.id, (L, x, y, w, h) => { const o = drawMesh(base.t, 0, 0, mesh, L, x, y, w, h, 'bilinear'); if (!this.g.rest) return o; const q = Math.pow(2, -L), d = readLevel(this.g.rest, L, x - Math.round(l.x * q), y - Math.round(l.y * q), w, h).slice() as Uint8ClampedArray; over(d, o); return d; });
    this.touch(b); ed.view!.dirty(); ed.emit();
  }
  draw(g: Ov): void { g.rect(this.b, { stroke: g.tok('--ov-dark'), w: 2 }); g.rect(this.b, { stroke: g.tok('--ov-light') }); for (const [, p] of this.grips()) g.dot(p, 3.5); if (this.hot) g.label({ x: this.b.x + this.b.w, y: this.b.y + this.b.h }, `W: ${this.b.w} px\nH: ${this.b.h} px`); }
  commit(): void { this.clear(); const b = this.b, r = this.g.r; if (b.x === r.x && b.y === r.y && b.w === r.w && b.h === r.h) { ed.revert(); return; } void ed.work('Scaling around the important parts...', async () => { const px = await this.calc(true); if (px) this.put(px, 'Content-Aware Scale'); }); }
}
function scaleBuf(d: Uint8ClampedArray, w: number, h: number, W: number, H: number): Uint8ClampedArray { return drawMesh(Tiled.from(4, 0, 0, w, h, d), 0, 0, { p: corners({ x: 0, y: 0, w: W, h: H }), s: corners({ x: 0, y: 0, w, h }), tri: Uint32Array.from([0, 1, 2, 0, 2, 3]) }, 0, 0, 0, W, H, 'bilinear') as Uint8ClampedArray; }
const as = () => (ed.modal instanceof AwareScale ? ed.modal : null);
export const awareBox = (): AwareScale | null => as();
export const AWARE: ToolDef = { id: 'awareScale', name: 'Content-Aware Scale', icon: 'scale', ws: ['pixel', 'photo'], borrow: false, make: () => null as unknown as Tool, help: 'Drag a handle. Plain areas are squeezed or stretched first so people and objects keep their shape. Enter applies.', opts: () => [{ k: 'info', text: () => (as() ? `${as()!.box.w} x ${as()!.box.h} px` : '') }, { k: 'num', id: 'amount', label: 'Amount', def: 100, min: 0, max: 100, unit: '%' }, { k: 'sel', id: 'protect', label: 'Protect', def: 'none', items: [['none', 'None'], ...(ed.cur?.doc.channels.map((c) => [c.id, c.name] as const) ?? [])], w: 96 }, { k: 'bool', id: 'skin', label: 'Protect Skin Tones', def: false }] as Field[] };

const start = (what: string, d: ToolDef, f: (g: Held) => Tool): void => { if (!ed.cur) return; ed.finish(); const g = grab(what); if (g) ed.start(f(g), d); };
export const openPuppet = (): void => start('Puppet Warp', PUPPET, (g) => new PuppetWarp(g));
export const openPerspWarp = (): void => { ed.opts.perspWarp = { ...ed.o('perspWarp'), stage: 'layout' }; start('Perspective Warp', PERSPWARP, (g) => new PerspWarp(g)); };
export const openLiquify = (): void => start('Liquify', LIQUIFY, (g) => new Liquify(g));
export const openAware = (): void => start('Content-Aware Scale', AWARE, (g) => new AwareScale(g));
export type { Id };
export { canvasRect, inter };
