/** Moving around the document, and measuring it: Hand, Rotate View, Zoom, Eyedropper, Color Sampler, Ruler, Note, Count. */
import { DEG, clamp, dist, rectOf, snapAngle, constrain45, type Pt } from '../engine/geom';
import { uid } from '../model/doc';
import { ed } from '../model/editor';
import { fmt } from '../ui/units';
import type { Ev, Ov, Tool, ToolDef } from './api';
import { colorAt, SAMPLE_ALL, SEP, SIZES, type SampleFrom } from './common';

const ALL = ['pixel', 'vector', 'photo'] as const;
class Hand implements Tool {
  private a: { sx: number; sy: number; cx: number; cy: number } | null = null;
  cursor() { return this.a ? 'grabbing' : 'grab'; }
  down(e: Ev) { const v = ed.cur!.view; this.a = { sx: e.sx, sy: e.sy, cx: v.cx, cy: v.cy }; }
  drag(e: Ev) { if (!this.a) return; const v = ed.cur!.view, dx = e.sx - this.a.sx, dy = e.sy - this.a.sy, c = Math.cos(-v.rot), s = Math.sin(-v.rot); ed.view!.set({ cx: this.a.cx - ((dx * c - dy * s) / v.z) * (v.flip ? -1 : 1), cy: this.a.cy - (dx * s + dy * c) / v.z }); }
  up() { this.a = null; }
  dbl() { ed.view!.fit(); }
}
class Zoom implements Tool {
  private a: Ev | null = null; private z0 = 1; private box: Pt | null = null;
  private out(e: Ev | null) { return (ed.o('zoom').dir === 'out') !== !!e?.alt; }
  cursor(e: Ev | null) { return this.out(e) ? 'zoomOut' : 'zoomIn'; }
  down(e: Ev) { this.a = e; this.z0 = ed.view!.z; this.box = null; }
  drag(e: Ev) { const a = this.a; if (!a || Math.hypot(e.sx - a.sx, e.sy - a.sy) < 4) return; if (ed.o('zoom').scrubby) ed.view!.zoomAt(a.sx, a.sy, this.z0 * Math.exp((e.sx - a.sx) / 140)); else this.box = e; }
  up(e: Ev) {
    const a = this.a; this.a = null;
    if (!a) return;
    if (this.box) { const r = rectOf(a.x, a.y, e.x, e.y); this.box = null; if (r.w > 1 && r.h > 1) ed.view!.fit(r, 0); return; }
    if (Math.hypot(e.sx - a.sx, e.sy - a.sy) < 4) ed.view!.zoomStep(this.out(e) ? -1 : 1, { x: e.sx, y: e.sy });
  }
  dbl() { ed.view!.zoomAt(ed.view!.w / 2, ed.view!.h / 2, 1); }
  draw(g: Ov) { if (this.a && this.box) g.rect(rectOf(this.a.x, this.a.y, this.box.x, this.box.y), { dash: [4, 3] }); }
}
class Rotate implements Tool {
  private a: { ang: number; rot: number } | null = null;
  private ang(e: Ev) { return Math.atan2(e.sy - ed.view!.h / 2, e.sx - ed.view!.w / 2); }
  cursor() { return 'rotateView'; }
  down(e: Ev) { this.a = { ang: this.ang(e), rot: ed.cur!.view.rot }; }
  drag(e: Ev) { if (!this.a) return; let r = this.a.rot + this.ang(e) - this.a.ang; if (e.shift) r = snapAngle(r, 15 * DEG); r = ((r + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI; ed.view!.set({ rot: Math.abs(r) < 0.006 ? 0 : r }); ed.setO({ angle: Math.round((r / DEG) * 10) / 10 }, 'rotateView'); }
  up() { this.a = null; }
  dbl() { ed.view!.set({ rot: 0 }); ed.setO({ angle: 0 }, 'rotateView'); }
  opt(id: string, v: unknown) { if (id === 'angle' && !this.a) ed.view!.set({ rot: (v as number) * DEG }); }
  draw(g: Ov) { if (!this.a) return; const c = g.c, x = g.size.w / 2, y = g.size.h / 2; c.save(); c.translate(x, y); c.rotate(ed.cur!.view.rot); g.duo(() => { c.arc(0, 0, 44, 0, 7); c.moveTo(0, -58); c.lineTo(8, -36); c.lineTo(0, -41); c.lineTo(-8, -36); c.closePath(); }, 1.5); c.restore(); }
}
/** Sampling ring: new colour on top, previous below. */
class Eyedropper implements Tool {
  private on = false; private was = ed.fg; private at: Ev | null = null;
  cursor() { return 'eyedropper'; }
  private take(e: Ev) {
    const o = ed.o('eyedropper'), c = colorAt(e, o.from as SampleFrom, +o.size);
    this.at = e;
    if (!c) return;
    const bg = e.alt && ed.tool === 'eyedropper';
    if (bg) ed.setBg(c); else ed.setFg(c);
  }
  down(e: Ev) { this.on = true; this.was = ed.fg; this.take(e); }
  drag(e: Ev) { if (this.on) this.take(e); }
  up() { this.on = false; this.at = null; }
  draw(g: Ov) {
    if (!this.on || !this.at || !ed.o('eyedropper').ring) return;
    const q = g.at(this.at), c = g.c, ring = (a: number, b: number, col: string, w: number, r: number) => { c.beginPath(); c.arc(q.x, q.y, r, a, b); c.strokeStyle = col; c.lineWidth = w; c.stroke(); }, k = (v: typeof ed.fg) => `rgb(${v.r},${v.g},${v.b})`;
    ring(0, 7, '#808080', 18, 43); ring(Math.PI, 2 * Math.PI, k(ed.fg), 14, 43); ring(0, Math.PI, k(this.was), 14, 43);
  }
}
class Sampler implements Tool {
  private i = -1;
  private hit(e: Ev) { return ed.doc.samples.findIndex((s) => Math.hypot(ed.view!.toWin({ x: s.x + 0.5, y: s.y + 0.5 }).x - e.sx, ed.view!.toWin({ x: s.x + 0.5, y: s.y + 0.5 }).y - e.sy) < 8); }
  cursor(e: Ev | null) { return e && this.hit(e) >= 0 ? (e.alt ? 'cut' : 'arrow') : 'sampler'; }
  down(e: Ev) {
    const d = ed.doc, i = this.hit(e);
    if (i >= 0 && e.alt) { ed.commit('Delete Color Sampler', { doc: { ...d, samples: d.samples.filter((_, k) => k !== i) } }); return; }
    if (i >= 0) { this.i = i; return; }
    if (e.x < 0 || e.y < 0 || e.x >= d.w || e.y >= d.h) return;
    if (d.samples.length >= 10) { ed.say('A document can hold ten color samplers.', 'warn'); return; }
    this.i = d.samples.length;
    ed.live({ doc: { ...d, samples: [...d.samples, { x: Math.floor(e.x), y: Math.floor(e.y) }] } });
  }
  drag(e: Ev) { if (this.i < 0) return; const d = ed.doc; ed.live({ doc: { ...d, samples: d.samples.map((s, k) => (k === this.i ? { x: clamp(Math.floor(e.x), 0, d.w - 1), y: clamp(Math.floor(e.y), 0, d.h - 1) } : s)) } }); }
  up() { if (this.i >= 0) ed.commit('Color Sampler'); this.i = -1; }
}
class Ruler implements Tool {
  private part: 'a' | 'b' | 'c' | 'new' | 'line' | null = null; private from: Pt = { x: 0, y: 0 };
  private near(e: Ev, p?: Pt) { if (!p) return false; const q = ed.view!.toWin(p); return Math.hypot(q.x - e.sx, q.y - e.sy) < 8; }
  cursor() { return 'ruler'; }
  down(e: Ev) {
    const r = ed.doc.ruler; this.from = e;
    if (r && this.near(e, r.a)) this.part = e.alt ? 'c' : 'a';
    else if (r && this.near(e, r.b)) { if (e.alt) { ed.live({ doc: { ...ed.doc, ruler: { a: r.b, b: r.a, c: e } } }); this.part = 'c'; } else this.part = 'b'; }
    else if (r?.c && this.near(e, r.c)) this.part = 'c';
    else { this.part = 'new'; ed.live({ doc: { ...ed.doc, ruler: { a: { x: e.x, y: e.y }, b: { x: e.x, y: e.y } } } }); }
  }
  drag(e: Ev) {
    const r = ed.doc.ruler, p = this.part;
    if (!r || !p) return;
    const base = p === 'a' ? r.b : r.a, q = e.shift ? constrain45(base, e) : { x: e.x, y: e.y };
    ed.live({ doc: { ...ed.doc, ruler: p === 'a' ? { ...r, a: q } : p === 'c' ? { ...r, c: q } : { ...r, b: q } } });
  }
  up() { const r = ed.doc.ruler; this.part = null; if (r && dist(r.a, r.b) < 0.5) ed.live({ doc: { ...ed.doc, ruler: null } }); ed.commit('Ruler Tool'); }
  draw(g: Ov) { const r = ed.doc.ruler; if (r && this.part) g.label(this.part === 'a' ? r.a : r.c && this.part === 'c' ? r.c : r.b, rulerText()); }
}
export function rulerText(): string {
  const r = ed.cur?.doc.ruler;
  if (!r) return '';
  const u = ed.prefs.units, d = ed.doc.dpi, f = (v: number) => fmt(v, u === '%' ? 'px' : u, d), ang = (p: Pt, q: Pt) => Math.atan2(p.y - q.y, q.x - p.x) / DEG;
  if (r.c) { let a = Math.abs(ang(r.a, r.b) - ang(r.a, r.c)); if (a > 180) a = 360 - a; return `A: ${a.toFixed(1)}\u00b0\nL1: ${f(dist(r.a, r.b))}\nL2: ${f(dist(r.a, r.c))}`; }
  return `W: ${f(r.b.x - r.a.x)}  H: ${f(r.b.y - r.a.y)}\nA: ${ang(r.a, r.b).toFixed(1)}\u00b0  L: ${f(dist(r.a, r.b))}`;
}
class Note implements Tool {
  private id: string | null = null; private moved = false;
  private hit(e: Ev) { return ed.doc.notes.find((n) => { const q = ed.view!.toWin(n); return Math.abs(q.x - e.sx) < 9 && Math.abs(q.y - e.sy) < 9; }); }
  cursor(e: Ev | null) { return e && this.hit(e) ? 'arrow' : 'note'; }
  down(e: Ev) {
    const h = this.hit(e); this.moved = false;
    if (h) { this.id = h.id; ed.setO({ _sel: h.id }, 'note'); return; }
    const o = ed.o('note'), n = { id: uid('N'), x: e.x, y: e.y, text: '', author: o.author as string, color: o.color as string };
    ed.commit('New Note', { doc: { ...ed.doc, notes: [...ed.doc.notes, n] } }); ed.setO({ _sel: n.id }, 'note'); ed.dialog('note', { id: n.id });
  }
  drag(e: Ev) { if (!this.id) return; this.moved = true; ed.live({ doc: { ...ed.doc, notes: ed.doc.notes.map((n) => (n.id === this.id ? { ...n, x: e.x, y: e.y } : n)) } }); }
  up() { if (this.id && this.moved) ed.commit('Move Note'); this.id = null; }
  dbl(e: Ev) { const h = this.hit(e); if (h) ed.dialog('note', { id: h.id }); }
}
const COUNT_COLORS = ['#00a2ff', '#ff3b30', '#28b446', '#ff9500', '#af52de'];
class Count implements Tool {
  private g = -1; private i = -1;
  private hit(e: Ev) { for (const [g, k] of ed.doc.counts.entries()) for (const [i, p] of k.pts.entries()) { const q = ed.view!.toWin(p); if (Math.hypot(q.x - e.sx, q.y - e.sy) < 7) return { g, i }; } return null; }
  cursor(e: Ev | null) { return e && this.hit(e) ? (e.alt ? 'cut' : 'arrow') : 'count'; }
  down(e: Ev) {
    const d = ed.doc, h = this.hit(e);
    if (h && e.alt) { ed.commit('Delete Count', { doc: { ...d, counts: d.counts.map((k, i) => (i === h.g ? { ...k, pts: k.pts.filter((_, j) => j !== h.i) } : k)) } }); return; }
    if (h) { this.g = h.g; this.i = h.i; return; }
    const cs = d.counts.length ? d.counts : [{ id: uid('C'), name: 'Count Group 1', color: COUNT_COLORS[0], pts: [] }], cur = Math.min((ed.o('count')._g as number | undefined) ?? cs.length - 1, cs.length - 1);
    this.g = cur; this.i = cs[cur].pts.length;
    ed.live({ doc: { ...d, counts: cs.map((k, i) => (i === cur ? { ...k, pts: [...k.pts, { x: e.x, y: e.y }] } : k)) } });
  }
  drag(e: Ev) { if (this.i < 0) return; const d = ed.doc; ed.live({ doc: { ...d, counts: d.counts.map((k, g) => (g === this.g ? { ...k, pts: k.pts.map((p, i) => (i === this.i ? { x: e.x, y: e.y } : p)) } : k)) } }); }
  up() { if (this.i >= 0) ed.commit('Count'); this.i = -1; }
}
export const newCountGroup = (): void => { const d = ed.doc, n = d.counts.length; ed.commit('New Count Group', { doc: { ...d, counts: [...d.counts, { id: uid('C'), name: `Count Group ${n + 1}`, color: COUNT_COLORS[n % COUNT_COLORS.length], pts: [] }] } }); ed.setO({ _g: n }, 'count'); };

export const NAV: ToolDef[] = [
  { id: 'eyedropper', name: 'Eyedropper Tool', icon: 'eyedropper', key: 'I', ws: ['pixel'], slot: 'eye', make: () => new Eyedropper(), help: 'Click to pick the foreground color. Alt-click for the background color.', opts: [{ k: 'sel', id: 'size', label: 'Sample Size', def: '1', items: SIZES, w: 128 }, { k: 'sel', id: 'from', label: 'Sample', def: 'all', items: [['current', 'Current Layer'], ['below', 'Current & Below'], ['all', 'All Layers']], w: 112 }, { k: 'bool', id: 'ring', label: 'Show Sampling Ring', def: true }] },
  { id: 'sampler', name: 'Color Sampler Tool', icon: 'sampler', key: 'I', ws: ['pixel'], slot: 'eye', make: () => new Sampler(), help: 'Click to pin a color readout in the Info palette. Alt-click removes it.', opts: [{ k: 'sel', id: 'size', label: 'Sample Size', def: '1', items: SIZES, w: 128 }, { k: 'btn', label: 'Clear All', run: () => ed.commit('Clear Color Samplers', { doc: { ...ed.doc, samples: [] } }), off: () => !ed.cur?.doc.samples.length }] },
  { id: 'ruler', name: 'Ruler Tool', icon: 'ruler', key: 'I', ws: ['pixel'], slot: 'eye', make: () => new Ruler(), help: 'Drag to measure. Alt-drag from an end to add a second line and read the angle.', opts: [{ k: 'info', text: () => (ed.cur?.doc.ruler ? rulerText().replace(/\n/g, '  ') : 'W:   H:   A:   L:') }, { k: 'btn', label: 'Straighten Layer', run: () => ed.run('straighten'), off: () => !ed.cur?.doc.ruler }, { k: 'btn', label: 'Clear', run: () => ed.commit('Clear Ruler', { doc: { ...ed.doc, ruler: null } }), off: () => !ed.cur?.doc.ruler }] },
  { id: 'note', name: 'Note Tool', icon: 'note', key: 'I', ws: ['pixel'], slot: 'eye', make: () => new Note(), help: 'Click to attach a note. Double-click a note to read or edit it.', opts: [{ k: 'text', id: 'author', label: 'Author', def: '', w: 110 }, { k: 'ui', id: 'color', ui: 'swatch', def: '#ffe88a', label: 'Color' }, { k: 'btn', label: 'Clear All', run: () => ed.commit('Delete All Notes', { doc: { ...ed.doc, notes: [] } }), off: () => !ed.cur?.doc.notes.length }] },
  { id: 'count', name: 'Count Tool', icon: 'count', key: 'I', ws: ['pixel'], slot: 'eye', make: () => new Count(), help: 'Click objects to number them. Alt-click removes a marker.', opts: [{ k: 'info', text: () => `Count: ${ed.cur?.doc.counts.reduce((a, c) => a + c.pts.length, 0) ?? 0}` }, { k: 'btn', label: 'New Group', run: newCountGroup, off: () => !ed.cur }, { k: 'btn', label: 'Clear', run: () => ed.commit('Clear Counts', { doc: { ...ed.doc, counts: [] } }), off: () => !ed.cur?.doc.counts.length }] },
  { id: 'hand', name: 'Hand Tool', icon: 'hand', key: 'H', ws: ALL, slot: 'hand', make: () => new Hand(), help: 'Drag to scroll. Hold Space in any other tool to borrow it.', opts: [{ k: 'btn', label: '100%', run: () => ed.run('zoom100') }, { k: 'btn', label: 'Fit Screen', run: () => ed.run('zoomFit') }, { k: 'btn', label: 'Fill Screen', run: () => ed.run('zoomFill') }, { k: 'btn', label: 'Print Size', run: () => ed.run('zoomPrint') }], borrow: false },
  { id: 'rotateView', name: 'Rotate View Tool', icon: 'rotateView', key: 'R', ws: ['pixel', 'vector'], slot: 'hand', make: () => new Rotate(), help: 'Drag to turn the canvas without changing the picture. Shift snaps to 15 degrees.', opts: [{ k: 'num', id: 'angle', label: 'Rotation Angle', def: 0, min: -180, max: 180, unit: '\u00b0', d: 1 }, { k: 'btn', label: 'Reset View', run: () => { ed.view!.set({ rot: 0 }); ed.setO({ angle: 0 }, 'rotateView'); } }], borrow: false },
  { id: 'zoom', name: 'Zoom Tool', icon: 'zoom', key: 'Z', ws: ALL, make: () => new Zoom(), help: 'Click to zoom in, Alt-click to zoom out, or drag.', opts: [{ k: 'icons', id: 'dir', def: 'in', items: [['in', 'Zoom In', 'zoomIn'], ['out', 'Zoom Out', 'zoomOut']] }, { k: 'bool', id: 'scrubby', label: 'Scrubby Zoom', def: false, tip: 'Drag left or right to zoom instead of drawing a box' }, SEP, { k: 'btn', label: '100%', run: () => ed.run('zoom100') }, { k: 'btn', label: 'Fit Screen', run: () => ed.run('zoomFit') }, { k: 'btn', label: 'Fill Screen', run: () => ed.run('zoomFill') }], borrow: false },
];
export { SAMPLE_ALL };
