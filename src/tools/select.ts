/** Selection tools of the Pixel workspace. */
import { Cover, Stroker, type Brush } from '../engine/brush';
import { constrain45, dist, inter, outset, type Pt, type Rect } from '../engine/geom';
import { ellipseSub, polySub, rectSub } from '../engine/path';
import { combine, connected, edgeMap, grabCut, liveWire, paintSelect, pathMask, rectMask, refineUp, wandMask, type SelMode } from '../engine/select';
import { TS, Tiled, tkx, tky } from '../engine/tiles';
import { canvasRect } from '../model/doc';
import { ed } from '../model/editor';
import type { Ev, Field, Ov, Tool, ToolDef } from './api';
import { CoverView } from './painter';
import { AA, FEATHER, Look, SAMPLE_ALL, SEL_MODE, SEP, SIZES, applySel, canvasPixels, dragRect, drawTip, inSel, maskBtn, modeOf, snapPt, snapTargets, type Snap } from './common';

/** Dragging inside a selection moves its outline; arrow keys nudge it. */
abstract class SelTool implements Tool {
  protected mv: { a: Pt; sel: Tiled; dx: number; dy: number } | null = null;
  protected abstract id: string;
  protected grab(e: Ev): boolean { const o = ed.o(this.id); if (!e.shift && !e.alt && o.mode === 'new' && inSel(e)) { this.mv = { a: e, sel: ed.s.sel!, dx: 0, dy: 0 }; return true; } return false; }
  protected slide(e: Ev): void { const m = this.mv!; let dx = Math.round(e.x - m.a.x), dy = Math.round(e.y - m.a.y); if (e.shift) { const q = constrain45({ x: 0, y: 0 }, { x: dx, y: dy }); dx = Math.round(q.x); dy = Math.round(q.y); } if (dx === m.dx && dy === m.dy) return; m.dx = dx; m.dy = dy; ed.live({ sel: m.sel.shifted(dx, dy) }); }
  /** Returns true when it was a plain click. */
  protected drop(): boolean { const m = this.mv!; this.mv = null; if (!m.dx && !m.dy) return true; const s = combine(null, ed.s.sel!, 'new'); ed.commit('Move Selection', { sel: s && combine(s, rectMask(canvasRect(ed.doc)), 'int') }); return false; }
  cursor(e: Ev | null): string { if (this.mv || (e && ed.o(this.id).mode === 'new' && !e.shift && !e.alt && inSel(e))) return 'arrowSel'; return this.shape(e); }
  protected shape(_e: Ev | null): string { return 'crosshair'; }
  key(e: KeyboardEvent): boolean { const s = ed.cur?.state.sel, k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]; if (!s || !k || e.ctrlKey || e.metaKey) return false; const n = e.shiftKey ? 10 : 1; ed.commit('Nudge Selection', { sel: s.shifted(k[0] * n, k[1] * n) }, 'nudgeSel'); return true; }
}

/* ---- marquees ---------------------------------------------------------- */
class Marquee extends SelTool {
  private a: Pt | null = null; private b: Ev | null = null; private mode: SelMode = 'new'; private lockS = false; private lockA = false; private moved = false; private sn: Snap = { v: [], h: [] }; private hold: Pt | null = null;
  constructor(protected id: string, readonly k: 'rect' | 'ellipse' | 'row' | 'col') { super(); }
  down(e: Ev) {
    if (this.k !== 'row' && this.k !== 'col' && this.grab(e)) return;
    this.mode = modeOf(e, ed.o(this.id) as { mode: SelMode });
    // keys that chose the mode do not also constrain until they are pressed again
    this.lockS = e.shift && this.mode !== ed.o(this.id).mode; this.lockA = e.alt && this.mode !== ed.o(this.id).mode;
    this.sn = snapTargets(new Set()); this.moved = false; this.hold = null;
    const p = this.k === 'rect' || this.k === 'ellipse' ? snapPt(e, this.sn) : e;
    this.a = { x: Math.round(p.x), y: Math.round(p.y) }; this.b = e;
  }
  private rect(): Rect | null {
    const a = this.a, e = this.b, o = ed.o(this.id), d = ed.doc;
    if (!a || !e) return null;
    if (this.k === 'row') return { x: 0, y: Math.floor(e.y), w: d.w, h: 1 };
    if (this.k === 'col') return { x: Math.floor(e.x), y: 0, w: 1, h: d.h };
    const alt = e.alt && !this.lockA;
    if (o.style === 'size') return { x: Math.round(alt ? e.x - o.w / 2 : e.x), y: Math.round(alt ? e.y - o.h / 2 : e.y), w: Math.round(o.w), h: Math.round(o.h) };
    const q = snapPt(e, this.sn), r = dragRect(a, { x: Math.round(q.x), y: Math.round(q.y) }, (e.shift && !this.lockS) || o.style === 'ratio', alt, o.style === 'ratio' ? o.w / Math.max(1e-6, o.h) : 1);
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.x + r.w) - Math.round(r.x), h: Math.round(r.y + r.h) - Math.round(r.y) };
  }
  drag(e: Ev) {
    if (this.mv) { this.slide(e); return; }
    if (!this.a) return;
    if (!e.shift) this.lockS = false;
    if (!e.alt) this.lockA = false;
    // Space slides the whole shape while the button stays down
    if (ed.view!.held.space) { const h = this.hold ?? e; this.a = { x: this.a.x + Math.round(e.x) - Math.round(h.x), y: this.a.y + Math.round(e.y) - Math.round(h.y) }; this.hold = e; } else this.hold = null;
    this.b = e; this.moved = true;
  }
  up(e: Ev) {
    if (this.mv) { if (this.drop() && ed.o(this.id).mode === 'new') ed.commit('Deselect', { sel: null }); return; }
    if (!this.a) return;
    this.b = e;
    const r = this.rect(), o = ed.o(this.id), c = canvasRect(ed.doc), one = this.k === 'row' || this.k === 'col' || o.style === 'size';
    this.a = null;
    if (!r || (!one && (!this.moved || r.w < 1 || r.h < 1))) { if (this.mode === 'new' && ed.s.sel) ed.commit('Deselect', { sel: null }); return; }
    const m = this.k === 'ellipse' ? pathMask([ellipseSub(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2)], c, o.aa) : rectMask(inter(r, c));
    applySel(m, this.mode, this.k === 'ellipse' ? 'Elliptical Marquee' : this.k === 'rect' ? 'Rectangular Marquee' : this.k === 'row' ? 'Single Row Marquee' : 'Single Column Marquee', o.feather ?? 0);
  }
  cancel() { this.a = null; this.mv = null; ed.revert(); }
  busy() { return false; }
  protected shape() { return 'crosshair'; }
  draw(g: Ov) {
    const r = this.rect();
    if (!r || !this.a) return;
    if (this.k === 'ellipse') { const n = 72; g.march(Array.from({ length: n }, (_, i) => ({ x: r.x + r.w / 2 + (r.w / 2) * Math.cos((i / n) * 2 * Math.PI), y: r.y + r.h / 2 + (r.h / 2) * Math.sin((i / n) * 2 * Math.PI) })), true); }
    else g.march([{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y }, { x: r.x + r.w, y: r.y + r.h }, { x: r.x, y: r.y + r.h }], true);
    if (this.moved && this.b && this.k !== 'row' && this.k !== 'col') g.label(this.b, `W: ${r.w} px\nH: ${r.h} px`);
  }
}

/* ---- lassos ------------------------------------------------------------ */
const NEAR = 8;
const winDist = (a: Pt, b: Pt): number => { const v = ed.view!, p = v.toWin(a), q = v.toWin(b); return Math.hypot(p.x - q.x, p.y - q.y); };
function closeLasso(id: string, pts: readonly Pt[], mode: SelMode, label: string): void { const o = ed.o(id); if (pts.length < 3) { if (mode === 'new' && ed.s.sel) ed.commit('Deselect', { sel: null }); return; } applySel(pathMask([polySub(pts, true)], canvasRect(ed.doc), o.aa, 'nonzero'), mode, label, o.feather); }
class Lasso extends SelTool {
  protected id = 'lasso'; private p: Pt[] = []; private mode: SelMode = 'new'; private poly = false; private at: Pt | null = null; private down1 = false;
  down(e: Ev) { if (this.poly) { this.p.push(e); this.down1 = true; return; } if (this.grab(e)) return; this.mode = modeOf(e, ed.o(this.id) as { mode: SelMode }); this.p = [e]; this.down1 = true; }
  drag(e: Ev) { if (this.mv) { this.slide(e); return; } if (this.down1 && this.p.length && dist(this.p[this.p.length - 1], e) > 0.4 / ed.view!.z) this.p.push({ x: e.x, y: e.y }); this.at = e; }
  up(e: Ev) { if (this.mv) { if (this.drop()) ed.commit('Deselect', { sel: null }); return; } this.down1 = false; if (!this.p.length) return; if (e.alt && !(this.mode === 'sub' && this.p.length > 12 && !this.poly)) { this.poly = true; this.at = e; return; } this.end(); }
  hover(e: Ev) { if (!this.poly) return; this.at = e; if (!e.alt) this.end(); }
  private end() { const p = this.p; this.p = []; this.poly = false; closeLasso(this.id, p, this.mode, 'Lasso'); }
  busy() { return this.p.length > 0; }
  commit() { if (this.p.length) this.end(); }
  cancel() { this.p = []; this.poly = false; this.mv = null; ed.revert(); }
  protected shape() { return 'lasso'; }
  draw(g: Ov) { if (this.p.length) g.march(this.poly && this.at ? [...this.p, this.at] : this.p, false); }
}
class PolyLasso extends SelTool {
  protected id = 'polyLasso'; private p: Pt[] = []; private mode: SelMode = 'new'; private at: Ev | null = null; private free = false;
  private snap(e: Ev): Pt { return e.shift && this.p.length ? constrain45(this.p[this.p.length - 1], e) : { x: e.x, y: e.y }; }
  down(e: Ev) {
    if (!this.p.length) { if (this.grab(e)) return; this.mode = modeOf(e, ed.o(this.id) as { mode: SelMode }); this.p = [{ x: e.x, y: e.y }]; this.at = e; return; }
    if (e.ctrl || (this.p.length > 2 && winDist(e, this.p[0]) < NEAR)) { this.end(); return; }
    this.p.push(this.snap(e)); this.free = e.alt; this.at = e;
  }
  drag(e: Ev) { if (this.mv) { this.slide(e); return; } this.at = e; if (this.free && this.p.length) this.p.push({ x: e.x, y: e.y }); }
  up() { if (this.mv && this.drop()) ed.commit('Deselect', { sel: null }); this.free = false; }
  hover(e: Ev) { this.at = e; }
  dbl() { if (this.p.length > 1) { this.p.pop(); this.end(); } }
  private end() { const p = this.p; this.p = []; closeLasso(this.id, p, this.mode, 'Polygonal Lasso'); }
  key(e: KeyboardEvent): boolean { if (!this.p.length) return super.key(e); if (e.key === 'Backspace' || e.key === 'Delete') { this.p.pop(); return true; } if (e.key === 'Enter') { this.end(); return true; } if (e.key === 'Escape') { this.cancel(); return true; } return false; }
  undo() { if (!this.p.length) return false; this.p.pop(); return true; }
  busy() { return this.p.length > 0; }
  commit() { if (this.p.length) this.end(); }
  cancel() { this.p = []; this.mv = null; ed.revert(); }
  protected shape(e: Ev | null) { return e && this.p.length > 2 && winDist(e, this.p[0]) < NEAR ? 'penClose' : 'polyLasso'; }
  draw(g: Ov) { if (!this.p.length) return; g.march(this.at ? [...this.p, this.snap(this.at)] : this.p, false); g.dot(this.p[0], 2.5); }
}

/**
 * Magnetic Lasso. The outline is a live wire: the cheapest path along strong edges from the last fastening point to the
 * strongest edge near the pointer, confined to a corridor of the chosen Width around where the pointer has been.
 * Fastening points drop by themselves as the path settles; clicking adds one by hand.
 */
class MagLasso extends SelTool {
  protected id = 'magLasso';
  private fixed: Pt[] = []; private marks: { p: Pt; n: number }[] = []; private wire: Pt[] = []; private trail: Pt[] = []; private mode: SelMode = 'new'; private at: Ev | null = null; private free = false; private look: Look | null = null; private straight = false;
  private edges: { r: Rect; e: Float32Array } | null = null;
  get width() { return ed.o(this.id).width as number; }
  private map(r: Rect): { r: Rect; e: Float32Array } {
    const m = this.edges;
    if (m && r.x >= m.r.x && r.y >= m.r.y && r.x + r.w <= m.r.x + m.r.w && r.y + r.h <= m.r.y + m.r.h) return m;
    const c = canvasRect(ed.doc), q = inter({ x: r.x - 120, y: r.y - 120, w: r.w + 240, h: r.h + 240 }, c)!, d = this.look!.read(q.x, q.y, q.w, q.h);
    return (this.edges = { r: q, e: edgeMap({ d, ...q }) });
  }
  /** Strongest edge within reach of the pointer, or the pointer itself where there is none. */
  private snap(p: Pt, press: number): Pt {
    const w = Math.max(1, this.width * (ed.o(this.id).pen ? press : 1)), c = canvasRect(ed.doc), r = inter(outset({ x: p.x - w - 1, y: p.y - w - 1, w: 2 * w + 2, h: 2 * w + 2 }), c), min = (ed.o(this.id).contrast / 100) * 0.75;
    if (!r) return p;
    const m = this.map(r); let best = -1, q: Pt = p;
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) { const d = Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y); if (d > w) continue; const e = m.e[(y - m.r.y) * m.r.w + x - m.r.x]; if (e < min) continue; const v = e * (1 - (0.55 * d) / w); if (v > best) { best = v; q = { x: x + 0.5, y: y + 0.5 }; } }
    return q;
  }
  private trace(to: Pt): Pt[] {
    const from = this.last(), c = canvasRect(ed.doc), w = Math.max(2, this.width), pts = [from, ...this.trail, to];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
    const r = inter(outset({ x: x0 - w - 2, y: y0 - w - 2, w: x1 - x0 + 2 * w + 4, h: y1 - y0 + 2 * w + 4 }), c);
    if (!r || r.w * r.h > 4e6) return [from, to];
    const m = this.map(r), e = new Float32Array(r.w * r.h), cor = new Uint8Array(r.w * r.h);
    for (let y = 0; y < r.h; y++) e.set(m.e.subarray((y + r.y - m.r.y) * m.r.w + r.x - m.r.x, (y + r.y - m.r.y) * m.r.w + r.x - m.r.x + r.w), y * r.w);
    const disc = (p: Pt) => { const px = p.x - r.x, py = p.y - r.y; for (let y = Math.max(0, Math.floor(py - w)); y <= Math.min(r.h - 1, py + w); y++) { const s = Math.sqrt(Math.max(0, w * w - (y + 0.5 - py) ** 2)); cor.fill(1, y * r.w + Math.max(0, Math.floor(px - s)), y * r.w + Math.min(r.w, Math.ceil(px + s) + 1)); } };
    for (let i = 1; i < pts.length; i++) { const n = Math.ceil(dist(pts[i - 1], pts[i]) / Math.max(1, w * 0.5)); for (let k = 0; k <= n; k++) disc({ x: pts[i - 1].x + ((pts[i].x - pts[i - 1].x) * k) / Math.max(1, n), y: pts[i - 1].y + ((pts[i].y - pts[i - 1].y) * k) / Math.max(1, n) }); }
    const cl = (p: Pt) => ({ x: Math.max(0, Math.min(r.w - 1, Math.floor(p.x - r.x))), y: Math.max(0, Math.min(r.h - 1, Math.floor(p.y - r.y))) });
    return liveWire(e, r.w, r.h, cl(from), cl(to), cor).map((p) => ({ x: p.x + r.x + 0.5, y: p.y + r.y + 0.5 }));
  }
  private last(): Pt { return this.fixed[this.fixed.length - 1]; }
  private fasten(path: readonly Pt[]) { this.fixed.push(...path.slice(1)); this.marks.push({ p: this.last(), n: this.fixed.length }); this.trail = []; this.wire = []; }
  down(e: Ev) {
    if (!this.fixed.length) {
      if (this.grab(e)) return;
      this.mode = modeOf(e, ed.o(this.id) as { mode: SelMode }); this.look = new Look('all', 0); this.edges = null;
      const p = this.snap(e, e.p); this.fixed = [p]; this.marks = [{ p, n: 1 }]; this.trail = []; this.wire = []; this.at = e; return;
    }
    if (this.marks.length > 1 && winDist(e, this.marks[0].p) < NEAR) { this.end(false); return; }
    if (e.ctrl) { this.end(false); return; }
    if (e.alt) { this.free = true; this.fasten([this.last(), { x: e.x, y: e.y }]); return; }
    this.follow(e); this.fasten(this.wire.length > 1 ? this.wire : [this.last(), this.snap(e, e.p)]);
  }
  private follow(e: Ev) {
    this.at = e;
    if (!this.fixed.length) return;
    this.straight = e.alt;
    if (e.alt) { this.wire = [this.last(), { x: e.x, y: e.y }]; return; }
    const l = this.trail[this.trail.length - 1] ?? this.last();
    if (dist(l, e) >= 1) this.trail.push({ x: e.x, y: e.y });
    this.wire = this.trace(this.snap(e, e.p));
    // cool down: once the wire is long enough, its settled first part is fastened
    const o = ed.o(this.id), gap = Math.max(6, 170 * Math.pow(1 - o.freq / 100, 1.4) + 6);
    if (o.freq > 0 && this.wire.length > gap * 1.6) { const k = Math.round(gap), cut = this.wire.slice(0, k + 1), rest = this.wire.slice(k); this.fixed.push(...cut.slice(1)); this.marks.push({ p: cut[k], n: this.fixed.length }); this.wire = rest; const w = this.width * 1.5; let i = this.trail.length - 1; while (i > 0 && dist(this.trail[i], cut[k]) > w) i--; this.trail = this.trail.slice(Math.max(0, i)); }
  }
  drag(e: Ev) { if (this.mv) { this.slide(e); return; } if (this.free) { this.fixed.push({ x: e.x, y: e.y }); this.at = e; return; } if (this.fixed.length) this.follow(e); }
  up() { if (this.mv && this.drop()) ed.commit('Deselect', { sel: null }); if (this.free) { this.free = false; this.marks.push({ p: this.last(), n: this.fixed.length }); } }
  hover(e: Ev) { if (this.fixed.length) this.follow(e); }
  dbl(e: Ev) { if (this.fixed.length > 2) this.end(e.alt); }
  /** Close with a magnetic segment back to the start, or a straight one. */
  private end(straight: boolean) {
    const s = this.fixed[0], all = [...this.fixed, ...this.wire.slice(1)];
    if (!straight) { this.fixed = all; this.trail = []; const p = this.trace(s); all.push(...p.slice(1)); }
    this.reset(); closeLasso(this.id, all, this.mode, 'Magnetic Lasso');
  }
  private reset() { this.fixed = []; this.marks = []; this.wire = []; this.trail = []; this.look = null; this.edges = null; this.free = false; }
  private back() { if (this.marks.length < 2) { this.reset(); return; } this.marks.pop(); this.fixed.length = this.marks[this.marks.length - 1].n; this.trail = []; if (this.at) this.follow(this.at); }
  key(e: KeyboardEvent): boolean {
    const o = ed.o(this.id);
    if (e.key === '[' || e.key === ']') { ed.setO({ width: Math.max(1, Math.min(256, o.width + (e.key === ']' ? 1 : -1))) }, this.id); if (this.at) this.follow(this.at); return true; }
    if (!this.fixed.length) return super.key(e);
    if (e.key === 'Backspace' || e.key === 'Delete') { this.back(); return true; }
    if (e.key === 'Enter') { this.end(e.altKey); return true; }
    if (e.key === 'Escape') { this.reset(); return true; }
    return false;
  }
  undo() { if (!this.fixed.length) return false; this.back(); return true; }
  busy() { return this.fixed.length > 0; }
  commit() { if (this.fixed.length) this.end(false); }
  cancel() { this.reset(); this.mv = null; ed.revert(); }
  protected shape(e: Ev | null) { return e && this.marks.length > 1 && winDist(e, this.marks[0].p) < NEAR ? 'penClose' : 'magLasso'; }
  draw(g: Ov) {
    if (this.fixed.length) { g.march([...this.fixed, ...this.wire], false); for (const m of this.marks) g.dot(m.p, 2.5, {}, 'sq'); }
    if ((ed.prefs.cursor === 'precise' || ed.o(this.id).circle) && this.at && !this.straight) { const q = g.at(this.at); g.duo(() => { g.c.arc(q.x, q.y, this.width * g.z, 0, 7); g.c.moveTo(q.x - 4, q.y); g.c.lineTo(q.x + 4, q.y); g.c.moveTo(q.x, q.y - 4); g.c.lineTo(q.x, q.y + 4); }); }
  }
}

/* ---- wand, quick, object, brush ---------------------------------------- */
class Wand extends SelTool {
  protected id = 'wand';
  down(e: Ev) {
    const d = ed.doc, o = ed.o(this.id), mode = modeOf(e, o as { mode: SelMode }), x = Math.floor(e.x), y = Math.floor(e.y);
    if (x < 0 || y < 0 || x >= d.w || y >= d.h) { if (mode === 'new' && ed.s.sel) ed.commit('Deselect', { sel: null }); return; }
    const p = canvasPixels(!!o.all);
    applySel(Tiled.from(1, 0, 0, d.w, d.h, wandMask(p, x, y, o.tol, o.contig, o.aa, +o.size)), mode, 'Magic Wand');
  }
  protected shape() { return 'wand'; }
  cursor() { return 'wand'; }
}
class QuickSel implements Tool {
  private look: Look | null = null; private L = 0; private lab: Tiled = Tiled.NONE; private base: Tiled | null = null; private mode: SelMode = 'new'; private q: Pt[] = []; private last: Pt | null = null; private work: Tiled | null = null; private at: Pt | null = null;
  private brush(): Brush { return ed.brush('quickSel'); }
  cursor() { return 'none'; }
  down(e: Ev) {
    const o = ed.o('quickSel'); this.mode = e.alt ? 'sub' : e.shift ? 'add' : o.mode === 'new' && ed.s.sel ? 'add' : o.mode; if (o.mode === 'new' && !e.alt && !e.shift) this.mode = 'new';
    this.base = this.mode === 'new' ? null : ed.s.sel; this.work = this.base; this.L = Math.max(0, Math.round(Math.log2(this.brush().size / 11))); this.look = new Look(!!o.all, this.L); this.lab = Tiled.NONE; this.q = [e]; this.last = e; this.step();
    // later strokes extend the selection
    if (o.mode === 'new') ed.setO({ mode: 'add' }, 'quickSel');
  }
  drag(e: Ev) { this.at = e; if (this.last && dist(e, this.last) > this.brush().size * 0.18) { this.q.push(e); this.last = e; if (this.q.length > 2) this.step(); } }
  hover(e: Ev) { this.at = e; }
  up() { if (!this.look) return; if (this.q.length) this.step(); this.look = null; const s = this.work && combine(this.work, rectMask(canvasRect(ed.doc)), 'int'); if (s) ed.cur!.lastSel = s; ed.commit('Quick Selection', { sel: s }); this.last = null; }
  private step() {
    const pts = this.q, s = Math.pow(2, -this.L), rad = Math.max(1.2, (this.brush().size / 2) * s), reach = Math.max(26, rad * 9), c = canvasRect(ed.doc), CW = Math.ceil(c.w * s), CH = Math.ceil(c.h * s);
    this.q = [];
    if (!pts.length || !this.look) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) { x0 = Math.min(x0, p.x * s); y0 = Math.min(y0, p.y * s); x1 = Math.max(x1, p.x * s); y1 = Math.max(y1, p.y * s); }
    const r = inter(outset({ x: x0 - reach, y: y0 - reach, w: x1 - x0 + 2 * reach, h: y1 - y0 + 2 * reach }), { x: 0, y: 0, w: CW, h: CH });
    if (!r) return;
    const img = this.look.read(r.x, r.y, r.w, r.h), n = r.w * r.h, seeds = new Uint8Array(n), keep = new Uint8Array(n), k0 = this.lab.read(r.x, r.y, r.w, r.h);
    for (const p of pts) for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) if (Math.hypot(x + r.x + 0.5 - p.x * s, y + r.y + 0.5 - p.y * s) <= rad) seeds[y * r.w + x] = 1;
    for (let i = 0; i < n; i++) keep[i] = k0[i] ? 1 : 0;
    const lab = paintSelect(img, r.w, r.h, seeds, keep, null, reach);
    const e = this.lab.edit(), out = new Uint8ClampedArray(n); for (let i = 0; i < n; i++) out[i] = lab[i] || keep[i] ? 255 : 0; e.write(r.x, r.y, r.w, r.h, out); this.lab = e.flush();
    // bring the window back to full size, following the picture's edges
    const k = 1 << this.L, f = inter({ x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k }, c)!, full = new Look(this.look.from, 0).read(f.x, f.y, f.w, f.h), lf = Float32Array.from(out, (v) => v / 255), m = refineUp(lf, r.w, r.h, k, full, f.w, f.h, Math.max(2, Math.round(k * 1.5))), t = Tiled.from(1, f.x, f.y, f.w, f.h, m);
    this.work = this.mode === 'sub' ? combine(this.work, t, 'sub') : combine(this.work, t, 'add');
    ed.live({ sel: this.work });
  }
  cancel() { this.look = null; ed.revert(); }
  draw(g: Ov) { const p = this.at ?? ed.view?.pointer ?? null; drawTip(g, { ...this.brush(), hard: 100 }, p); if (p) { const q = g.at(p), sub = this.mode === 'sub' && this.look ? true : !!ed.view?.held.alt; g.duo(() => { g.c.moveTo(q.x - 3, q.y); g.c.lineTo(q.x + 3, q.y); if (!sub) { g.c.moveTo(q.x, q.y - 3); g.c.lineTo(q.x, q.y + 3); } }); } }
}
/** Cut the object out of a region: GrabCut at a workable size, then an edge-following upscale. */
export function selectObject(r: Rect, inside: (x: number, y: number) => number, from: boolean, hard = false): Tiled | null {
  const c = canvasRect(ed.doc), pad = Math.max(8, Math.max(r.w, r.h) * 0.12), R = inter(outset({ x: r.x - pad, y: r.y - pad, w: r.w + 2 * pad, h: r.h + 2 * pad }), c);
  if (!R) return null;
  let L = 0;
  while ((R.w * R.h) / (1 << (2 * L)) > 90000) L++;
  const k = 1 << L, x = Math.floor(R.x / k), y = Math.floor(R.y / k), w = Math.max(4, Math.ceil((R.x + R.w) / k) - x), h = Math.max(4, Math.ceil((R.y + R.h) / k) - y), img = new Look(from, L).read(x, y, w, h), hint = new Uint8Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) hint[j * w + i] = inside((x + i + 0.5) * k, (y + j + 0.5) * k);
  let lab = grabCut(img, w, h, hint, 5);
  // the object is the main connected part; specks in the backdrop are dropped
  let best = 0, comp: Uint8Array | null = null; const left = lab.slice();
  for (let i = 0; i < left.length; i++) if (left[i]) { const one = connected(left, w, h, (q) => q === i); let n = 0; for (let q = 0; q < one.length; q++) if (one[q]) { n++; left[q] = 0; } if (n > best) { best = n; comp = one; } }
  if (!comp || best < 12) return null;
  lab = Uint8Array.from(lab, (v, i) => (v && comp![i] ? 1 : comp![i]));
  const f = inter({ x: x * k, y: y * k, w: w * k, h: h * k }, c)!, full = new Look(from, 0).read(f.x, f.y, f.w, f.h), m = refineUp(Float32Array.from(lab), w, h, k, full, f.w, f.h, Math.max(2, Math.round(k * 1.6)));
  if (hard) for (let i = 0; i < m.length; i++) m[i] = m[i] > 127 ? 255 : 0;
  return Tiled.from(1, f.x, f.y, f.w, f.h, m);
}
class ObjectSel extends SelTool {
  protected id = 'objSel'; private p: Pt[] = []; private mode: SelMode = 'new'; private b: Ev | null = null;
  down(e: Ev) { if (this.grab(e)) return; this.mode = modeOf(e, ed.o(this.id) as { mode: SelMode }); this.p = [e]; this.b = e; }
  drag(e: Ev) { if (this.mv) { this.slide(e); return; } if (!this.p.length) return; this.b = e; if (ed.o(this.id).shape === 'lasso') this.p.push({ x: e.x, y: e.y }); }
  private box(): Rect { const a = this.p[0], b = this.b!; if (ed.o(this.id).shape === 'lasso') { let r = { x: a.x, y: a.y, w: 0, h: 0 }; for (const q of this.p) r = { x: Math.min(r.x, q.x), y: Math.min(r.y, q.y), w: Math.max(r.x + r.w, q.x) - Math.min(r.x, q.x), h: Math.max(r.y + r.h, q.y) - Math.min(r.y, q.y) }; return r; } return dragRect(a, b, b.shift && this.mode !== 'add', false); }
  up() {
    if (this.mv) { if (this.drop()) ed.commit('Deselect', { sel: null }); return; }
    if (!this.p.length) return;
    const r = this.box(), o = ed.o(this.id), poly = o.shape === 'lasso' ? this.p : null; this.p = [];
    if (r.w < 4 || r.h < 4) { if (this.mode === 'new' && ed.s.sel) ed.commit('Deselect', { sel: null }); return; }
    const mode = this.mode;
    void ed.work('Finding the object...', () => {
      const cover = poly ? pathMask([polySub(poly, true)], canvasRect(ed.doc), false, 'nonzero') : null, m = selectObject(r, (x, y) => ((cover ? cover.at(Math.floor(x), Math.floor(y)) > 127 : x >= r.x && y >= r.y && x <= r.x + r.w && y <= r.y + r.h) ? 3 : 0), !!o.all, o.hard);
      if (m) applySel(m, mode, 'Object Selection'); else ed.say('No object stands out in that area. Try a tighter box.', 'warn');
    });
  }
  cancel() { this.p = []; this.mv = null; ed.revert(); }
  draw(g: Ov) { if (!this.p.length || !this.b) return; if (ed.o(this.id).shape === 'lasso') g.march(this.p, false); else { const r = this.box(); g.march(rectSub(r.x, r.y, r.w, r.h).pts, true); } }
}
class SelBrush implements Tool {
  private st: Stroker | null = null; private cov: Cover | null = null; private base: Tiled | null = null; private sub = false; private at: Pt | null = null; private view: CoverView | null = null;
  cursor() { return 'none'; }
  down(e: Ev) { const o = ed.o('selBrush'), b = ed.brush('selBrush'); this.sub = e.alt || (o.mode === 'sub' && !e.shift); this.base = ed.s.sel; this.view = new CoverView([255, 0, 120], 0.3); this.cov = new Cover(b, canvasRect(ed.doc)); this.st = new Stroker(b, { opacity: 1, flow: 1 }, (d) => this.cov!.add(d)); this.st.move(e.x, e.y, e.p); this.flush(); }
  drag(e: Ev) { this.at = e; if (!this.st) return; this.st.move(e.x, e.y, e.p); this.flush(); }
  hover(e: Ev) { this.at = e; }
  private flush() {
    const c = this.cov!, op = ed.o('selBrush').opacity / 100, ed2 = (this.base ?? Tiled.NONE).edit();
    for (const [k, t] of c.t) { const tx = tkx(k), ty = tky(k), b = ed2.tile(tx, ty); for (let i = 0; i < TS * TS; i++) { const v = t[i] * op * 255; if (v) b[i] = this.sub ? Math.min(b[i], 255 - v) : Math.max(b[i], v); } }
    this.view!.update(c); const s = ed2.flush(); ed.live({ sel: s.bounds() ? s : null });
  }
  up() { if (!this.st) return; this.st.end(); this.flush(); this.st = null; ed.commit('Selection Brush'); }
  cancel() { this.st = null; ed.revert(); }
  draw(g: Ov) {
    if (this.st) this.view?.draw(g);
    drawTip(g, ed.brush('selBrush'), this.at ?? ed.view?.pointer ?? null, true);
  }
}
const mq = (extra: Field[] = []): Field[] => [SEL_MODE, FEATHER, ...extra, { k: 'sel', id: 'style', label: 'Style', def: 'normal', w: 96, items: [['normal', 'Normal'], ['ratio', 'Fixed Ratio'], ['size', 'Fixed Size']] }, { k: 'num', id: 'w', label: 'Width', def: 64, min: 0.001, max: 30000, d: 2 }, { k: 'btn', label: '', icon: 'swap', tip: 'Swap width and height', run: () => { const o = ed.o(); ed.setO({ w: o.h, h: o.w }); } }, { k: 'num', id: 'h', label: 'Height', def: 64, min: 0.001, max: 30000, d: 2 }, SEP, maskBtn];
const subj: Field = { k: 'btn', label: 'Select Subject', run: () => ed.run('selectSubject'), off: () => !ed.cur, tip: 'Runs on this computer from color, focus and position. It is not a trained AI model.' };
export const SELECT: ToolDef[] = [
  { id: 'marqueeRect', name: 'Rectangular Marquee Tool', icon: 'marqueeRect', key: 'M', ws: ['pixel'], slot: 'marquee', make: () => new Marquee('marqueeRect', 'rect'), opts: mq(), help: 'Drag to select. Shift adds, Alt subtracts, both intersect. Space moves the shape while you drag.' },
  { id: 'marqueeEllipse', name: 'Elliptical Marquee Tool', icon: 'marqueeEllipse', key: 'M', ws: ['pixel'], slot: 'marquee', make: () => new Marquee('marqueeEllipse', 'ellipse'), opts: mq([AA]), help: 'Drag to select. Hold Shift for a circle, Alt to draw from the center.' },
  { id: 'marqueeRow', name: 'Single Row Marquee Tool', icon: 'marqueeRow', ws: ['pixel'], slot: 'marquee', make: () => new Marquee('marqueeRow', 'row'), opts: [SEL_MODE], help: 'Click to select a row one pixel high.' },
  { id: 'marqueeCol', name: 'Single Column Marquee Tool', icon: 'marqueeCol', ws: ['pixel'], slot: 'marquee', make: () => new Marquee('marqueeCol', 'col'), opts: [SEL_MODE], help: 'Click to select a column one pixel wide.' },
  { id: 'lasso', name: 'Lasso Tool', icon: 'lasso', key: 'L', ws: ['pixel'], slot: 'lasso', make: () => new Lasso(), opts: [SEL_MODE, FEATHER, AA, SEP, maskBtn], help: 'Draw around an area. Hold Alt and release to continue with straight segments.' },
  { id: 'polyLasso', name: 'Polygonal Lasso Tool', icon: 'polyLasso', key: 'L', ws: ['pixel'], slot: 'lasso', make: () => new PolyLasso(), opts: [SEL_MODE, FEATHER, AA, SEP, maskBtn], help: 'Click corner to corner. Double-click, Enter or the first point closes it. Backspace removes a point. Alt-drag draws freehand.', borrow: false },
  { id: 'magLasso', name: 'Magnetic Lasso Tool', icon: 'magLasso', key: 'L', ws: ['pixel'], slot: 'lasso', make: () => new MagLasso(), borrow: false, help: 'Click an edge, then move along it without holding the button. Click to pin a point, Backspace to undo one, Enter to close. [ and ] change the width.', opts: [SEL_MODE, FEATHER, AA, { k: 'num', id: 'width', label: 'Width', def: 10, min: 1, max: 256, unit: 'px', tip: 'How far from the pointer to look for an edge' }, { k: 'num', id: 'contrast', label: 'Contrast', def: 10, min: 1, max: 100, unit: '%', tip: 'How strong an edge must be' }, { k: 'num', id: 'freq', label: 'Frequency', def: 57, min: 0, max: 100, tip: 'How often fastening points are added' }, { k: 'icons', id: 'pen', def: '', items: [['1', 'Pen pressure changes the width', 'pressure']] }, { k: 'bool', id: 'circle', label: 'Show Width', def: false }, SEP, maskBtn] },
  { id: 'selBrush', name: 'Selection Brush Tool', icon: 'selBrush', key: 'L', ws: ['pixel'], slot: 'lasso', make: () => new SelBrush(), brush: { size: 40, hard: 100, spacing: 12 }, help: 'Paint the area to select. Hold Alt to paint it away.', opts: [{ k: 'icons', id: 'mode', def: 'add', items: [['add', 'Add to selection', 'selAdd'], ['sub', 'Subtract from selection (Alt)', 'selSub']] }, { k: 'ui', ui: 'brush' }, { k: 'num', id: 'opacity', label: 'Opacity', def: 100, min: 1, max: 100, unit: '%' }, SEP, maskBtn] },
  { id: 'objSel', name: 'Object Selection Tool', icon: 'objSel', key: 'W', ws: ['pixel'], slot: 'wand', make: () => new ObjectSel(), help: 'Draw loosely around an object. The outline is found from its colors and edges, on this computer.', opts: [SEL_MODE, { k: 'sel', id: 'shape', label: 'Mode', def: 'rect', items: [['rect', 'Rectangle'], ['lasso', 'Lasso']], w: 88 }, { k: 'bool', id: 'all', label: 'Sample All Layers', def: true }, { k: 'bool', id: 'hard', label: 'Hard Edge', def: false }, SEP, subj, maskBtn] },
  { id: 'quickSel', name: 'Quick Selection Tool', icon: 'quickSel', key: 'W', ws: ['pixel'], slot: 'wand', make: () => new QuickSel(), brush: { size: 30, hard: 100 }, help: 'Paint over an object and the selection spreads to its edges. Alt-paint to take areas away.', opts: [{ k: 'icons', id: 'mode', def: 'new', items: [['new', 'New selection', 'selNew'], ['add', 'Add to selection', 'selAdd'], ['sub', 'Subtract from selection', 'selSub']] }, { k: 'ui', ui: 'brush' }, { k: 'bool', id: 'all', label: 'Sample All Layers', def: true }, SEP, subj, maskBtn] },
  { id: 'wand', name: 'Magic Wand Tool', icon: 'wand', key: 'W', ws: ['pixel'], slot: 'wand', make: () => new Wand(), help: 'Click a color to select similar pixels within the tolerance.', opts: [SEL_MODE, { k: 'sel', id: 'size', label: 'Sample Size', def: '1', items: SIZES, w: 128 }, { k: 'num', id: 'tol', label: 'Tolerance', def: 32, min: 0, max: 255 }, AA, { k: 'bool', id: 'contig', label: 'Contiguous', def: true }, SAMPLE_ALL, SEP, subj, maskBtn] },
];
