/** Tools that change the page: crop, perspective crop, frame, slices, artboards. */
import { compose } from '../engine/composite';
import { WHITE } from '../engine/color';
import { center, clamp, corners, dist, homography, homoOfMat, homoPt, inPoly, inRect, inter, matInv, matMul, matPt, matR, matS, matT, mid, rectOf, sub, union, type Pt, type Rect } from '../engine/geom';
import { ellipseSub } from '../engine/path';
import { inpaint } from '../engine/retouch';
import { Tiled } from '../engine/tiles';
import { artboard, canvasRect, findLayer, insertAbove, mapLayer, rasterLayer, uid, uniqueName, walk } from '../model/doc';
import { ed } from '../model/editor';
import { mapDoc, mapSel, moveLayer } from '../model/remap';
import type { Artboard, Doc, RasterLayer, Slice, VectorLayer } from '../model/types';
import { transformNode } from '../model/vops';
import { nodeBounds } from '../engine/vdraw';
import type { Ev, Field, MenuItem, Ov, Tool, ToolDef } from './api';
import { SEP, dragRect, snapPt, snapTargets, type Snap } from './common';
import { resizeCursor } from '../ui/cursors';

const GRIPS = [['nw', 0, 0], ['n', 0.5, 0], ['ne', 1, 0], ['e', 1, 0.5], ['se', 1, 1], ['s', 0.5, 1], ['sw', 0, 1], ['w', 0, 0.5]] as const;
type Grip = (typeof GRIPS)[number][0];
const DIR: Record<string, number> = { e: 0, w: 0, se: 45, nw: 45, n: 90, s: 90, ne: 135, sw: 135 };
/** Resize a rectangle by one of its handles. ratio keeps width / height. */
function pullRect(b: Rect, k: string, d: Pt, ratio: number | null, centre: boolean): Rect {
  let { x, y, w, h } = b; const E = k.includes('e'), W = k.includes('w'), N = k.includes('n'), S = k.includes('s'), f = centre ? 2 : 1;
  if (E) w = b.w + d.x * f; if (W) w = b.w - d.x * f; if (S) h = b.h + d.y * f; if (N) h = b.h - d.y * f; w = Math.max(1, w); h = Math.max(1, h);
  if (ratio) { if ((E || W) && (N || S)) { if (w / h > ratio) h = w / ratio; else w = h * ratio; } else if (E || W) h = w / ratio; else w = h * ratio; }
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2; x = centre || !(E || W) ? cx - w / 2 : W ? b.x + b.w - w : b.x; y = centre || !(N || S) ? cy - h / 2 : N ? b.y + b.h - h : b.y;
  return { x, y, w, h };
}
export const RATIOS: readonly (readonly [string, string] | null)[] = [['free', 'Ratio'], ['size', 'W x H x Resolution'], null, ['orig', 'Original Ratio'], ['1:1', '1 : 1 (Square)'], ['4:5', '4 : 5 (8 : 10)'], ['5:7', '5 : 7'], ['2:3', '2 : 3 (4 : 6)'], ['3:4', '3 : 4'], ['9:16', '9 : 16'], ['16:9', '16 : 9']];
const OVERLAYS: readonly (readonly [string, string] | null)[] = [['thirds', 'Rule of Thirds'], ['grid', 'Grid'], ['diagonal', 'Diagonal'], ['triangle', 'Triangle'], ['golden', 'Golden Ratio'], ['spiral', 'Golden Spiral'], null, ['none', 'None']];

/* ---- crop -------------------------------------------------------------- */
/** The box sits in a frame turned by ang around its own centre c, both in document coordinates. */
class Crop implements Tool {
  private c: Pt = { x: 0, y: 0 }; private w = 0; private h = 0; private ang = 0; private touched = false; private doc: Doc | null = null; private rot0 = 0;
  private hot: { k: Grip | 'move' | 'rot' | 'new' | 'line'; a: Ev; c: Pt; w: number; h: number; ang: number; v: { cx: number; cy: number } } | null = null; private at: Ev | null = null;
  constructor(readonly id: 'crop' | 'cropPhoto') {}
  private o() { return ed.o(this.id); }
  enter(): void { this.reset(); }
  leave(): void { this.view(0); this.doc = null; }
  changed(): void { this.reset(); }
  private view(ang: number, centre = false): void { const v = ed.cur?.view; if (!v || !this.doc) return; const p: Parameters<NonNullable<typeof ed.view>['set']>[0] = { rot: this.rot0 - (this.o().classic ? 0 : ang) }; if (centre && !this.o().classic) { p.cx = this.c.x; p.cy = this.c.y; } if (v.rot !== p.rot || centre) ed.view!.set(p); }
  reset(): void { if (!ed.cur) return; const d = ed.doc, b = ed.s.sel && !ed.s.sel.fill ? ed.s.sel.bounds() : null, r = b ?? canvasRect(d); if (this.doc !== d) { this.rot0 = ed.cur.view.rot; this.doc = d; } this.c = center(r); this.w = r.w; this.h = r.h; this.ang = 0; this.touched = !!b; const q = this.ratio(); if (q && !b) { this.fitRatio(q); } this.view(0); ed.view?.dirty(); ed.emit(); }
  private ratio(): number | null { const o = this.o(), d = ed.doc; if (o.preset === 'orig') return d.w / d.h; if (o.preset === 'free' || o.preset === 'size') return o.rw > 0 && o.rh > 0 ? o.rw / o.rh : null; const [a, b] = o.preset.split(':').map(Number); return a && b ? (o.swap ? b / a : a / b) : null; }
  private fitRatio(q: number): void { const W = Math.min(this.w, this.h * q); this.w = W; this.h = W / q; }
  opt(id: string): void { if (['preset', 'rw', 'rh', 'swap'].includes(id)) { const q = this.ratio(); const d = ed.doc; if (q) { if (!this.touched) { this.w = d.w; this.h = d.h; } else { const a = this.w * this.h; this.w = Math.sqrt(a * q); this.h = this.w / q; } const k = Math.min(1, d.w / this.w, d.h / this.h); this.w *= k; this.h *= k; this.touched = true; if (this.o().constrain) this.keepIn(); } } if (id === 'angle') this.setAngle(this.o().angle); if (id === 'classic') this.view(this.ang, true); ed.view?.dirty(); }
  setAngle(deg: number): void { this.ang = (deg * Math.PI) / 180; this.touched = true; if (this.o().constrain) this.keepIn(); this.view(this.ang, true); ed.view?.dirty(); ed.emit(); }
  /** Turned box, corners clockwise from the top left. */
  private quad(): Pt[] { const m = this.fwd(); return corners({ x: -this.w / 2, y: -this.h / 2, w: this.w, h: this.h }).map((p) => matPt(m, p)); }
  /** Box coordinates (origin at the centre) to document. */
  private fwd() { return matMul(matT(this.c.x, this.c.y), matR(this.ang)); }
  /** Shrink about the centre until no corner leaves the picture. */
  private keepIn(): void { const d = ed.doc; let k = 1; this.c = { x: clamp(this.c.x, 1, d.w - 1), y: clamp(this.c.y, 1, d.h - 1) }; for (const p of this.quad()) { const v = sub(p, this.c); if (v.x > 0) k = Math.min(k, (d.w - this.c.x) / v.x); if (v.x < 0) k = Math.min(k, -this.c.x / v.x); if (v.y > 0) k = Math.min(k, (d.h - this.c.y) / v.y); if (v.y < 0) k = Math.min(k, -this.c.y / v.y); } this.w = Math.max(1, this.w * k); this.h = Math.max(1, this.h * k); }
  private hit(e: Ev): Grip | 'move' | 'rot' { const m = this.fwd(), v = ed.view!; for (const [k, u, w] of GRIPS) { const p = v.toWin(matPt(m, { x: (u - 0.5) * this.w, y: (w - 0.5) * this.h })); if (Math.hypot(p.x - e.sx, p.y - e.sy) < 10) return k; } const q = matPt(matInv(m), e); // edges can be grabbed anywhere
    const t = 5 / v.z, X = this.w / 2, Y = this.h / 2; if (Math.abs(q.x) < X && Math.abs(Math.abs(q.y) - Y) < t) return q.y < 0 ? 'n' : 's'; if (Math.abs(q.y) < Y && Math.abs(Math.abs(q.x) - X) < t) return q.x < 0 ? 'w' : 'e'; return inPoly(this.quad(), e.x, e.y) ? 'move' : 'rot'; }
  private get line(): boolean { return !!this.o()._line || !!ed.view?.held.ctrl; }
  cursor(e: Ev | null): string { if (this.line) return 'straighten'; const h = this.hot?.k ?? (e ? this.hit(e) : 'move'); if (h === 'move') return this.touched ? 'move' : 'crop'; if (h === 'rot') return 'rotateView'; if (h === 'new') return 'crop'; return resizeCursor(DIR[h] + ((this.ang + (ed.cur?.view.rot ?? 0)) * 180) / Math.PI); }
  down(e: Ev): void {
    if (!this.doc) this.reset();
    const h = this.line ? 'line' : this.hit(e), v = ed.cur!.view; this.at = e;
    this.hot = { k: h === 'move' && !this.touched ? 'new' : h, a: e, c: this.c, w: this.w, h: this.h, ang: this.ang, v: { cx: v.cx, cy: v.cy } };
  }
  drag(e: Ev): void {
    const g = this.hot; if (!g) return; this.at = e; if (g.k === 'line') return;
    const q = this.ratio(), o = this.o(), v = ed.view!;
    if (g.k === 'new') { const p = { x: clamp(e.x, 0, ed.doc.w), y: clamp(e.y, 0, ed.doc.h) }, r = dragRect(g.a, p, !!q || e.shift, e.alt, q ?? 1); if (r.w * v.z < 4 || r.h * v.z < 4) return; this.c = center(r); this.w = r.w; this.h = r.h; this.touched = true; return; }
    this.touched = true;
    if (g.k === 'move') {
      const s = ed.view!.mat(), d0 = { x: e.sx - g.a.sx, y: e.sy - g.a.sy }, inv = matInv(s), d = { x: inv[0] * d0.x + inv[2] * d0.y, y: inv[1] * d0.x + inv[3] * d0.y };
      if (o.classic) this.c = { x: g.c.x + d.x, y: g.c.y + d.y }; else { this.c = { x: g.c.x - d.x, y: g.c.y - d.y }; } if (o.constrain) this.clampC(); if (!o.classic) v.set({ cx: g.v.cx + this.c.x - g.c.x, cy: g.v.cy + this.c.y - g.c.y }); return;
    }
    if (g.k === 'rot') { const c = v.toWin(g.c), a = Math.atan2(e.sy - c.y, e.sx - c.x) - Math.atan2(g.a.sy - c.y, g.a.sx - c.x); this.w = g.w; this.h = g.h; this.c = g.c; this.ang = g.ang + (o.classic ? a : -a); if (e.shift) this.ang = Math.round(this.ang / (Math.PI / 12)) * (Math.PI / 12); if (Math.abs(this.ang) > Math.PI / 4 && this.id === 'cropPhoto') this.ang = Math.sign(this.ang) * (Math.PI / 4); if (o.constrain) this.keepIn(); this.view(this.ang); return; }
    const inv = matInv(v.mat()), d0 = { x: e.sx - g.a.sx, y: e.sy - g.a.sy }, dd = { x: inv[0] * d0.x + inv[2] * d0.y, y: inv[1] * d0.x + inv[3] * d0.y }, r = matR(-g.ang), d = { x: r[0] * dd.x + r[2] * dd.y, y: r[1] * dd.x + r[3] * dd.y }, b = pullRect({ x: -g.w / 2, y: -g.h / 2, w: g.w, h: g.h }, g.k, d, q ?? (e.shift ? g.w / g.h : null), e.alt);
    if (!g.ang && !e.alt) { // sides land on whole pixels and on the picture's own edges
      const X = g.c.x, Y = g.c.y; let x0 = Math.round(X + b.x), y0 = Math.round(Y + b.y), x1 = Math.round(X + b.x + b.w), y1 = Math.round(Y + b.y + b.h); if (!q && ed.prefs.snap) { const t = 6 / v.z, W = ed.doc.w, H = ed.doc.h; if (Math.abs(x0) < t) x0 = 0; if (Math.abs(y0) < t) y0 = 0; if (Math.abs(x1 - W) < t) x1 = W; if (Math.abs(y1 - H) < t) y1 = H; } if (!q) { b.x = x0 - X; b.y = y0 - Y; b.w = Math.max(1, x1 - x0); b.h = Math.max(1, y1 - y0); }
    }
    const m = matMul(matT(g.c.x, g.c.y), matR(g.ang)); this.c = matPt(m, { x: b.x + b.w / 2, y: b.y + b.h / 2 }); this.w = b.w; this.h = b.h; if (o.constrain) { const w = this.w; this.keepIn(); if (this.w !== w && !q) { this.c = g.c; this.w = Math.min(b.w, g.w); this.h = Math.min(b.h, g.h); this.keepIn(); } }
  }
  /** Keep the whole box inside the picture by sliding it. */
  private clampC(): void { const q = this.quad(), d = ed.doc, x0 = Math.min(...q.map((p) => p.x)), x1 = Math.max(...q.map((p) => p.x)), y0 = Math.min(...q.map((p) => p.y)), y1 = Math.max(...q.map((p) => p.y)); this.c = { x: this.c.x + (x0 < 0 ? -x0 : x1 > d.w ? d.w - x1 : 0), y: this.c.y + (y0 < 0 ? -y0 : y1 > d.h ? d.h - y1 : 0) }; }
  up(e: Ev): void {
    const g = this.hot; this.hot = null; if (!g) return;
    if (g.k === 'line') { ed.setO({ _line: false }, this.id); const a = Math.atan2(e.y - g.a.y, e.x - g.a.x); if (Math.hypot(e.sx - g.a.sx, e.sy - g.a.sy) < 6) return; let t = a - Math.round(a / (Math.PI / 2)) * (Math.PI / 2); if (Math.abs(t) > Math.PI / 4) t -= Math.sign(t) * (Math.PI / 2); this.ang = t; this.touched = true; const d = ed.doc; this.c = { x: d.w / 2, y: d.h / 2 }; if (!this.ratio()) { this.w = d.w; this.h = d.h; } this.keepIn(); this.view(this.ang, true); ed.emit(); return; }
    if (g.k !== 'move') this.view(this.ang, true); if (this.id === 'cropPhoto') ed.opts[this.id] = { ...this.o(), angle: +((this.ang * 180) / Math.PI).toFixed(2) }; ed.emit();
  }
  hover(e: Ev): void { this.at = e; }
  dbl(e: Ev): void { if (this.hit(e) === 'move') this.commit(); }
  key(e: KeyboardEvent): boolean {
    if (e.key === 'Enter') { this.commit(); return true; } if (e.key === 'Escape') { this.cancel(); return true; }
    if (e.key.toLowerCase() === 'o' && !e.ctrlKey && !e.altKey) { const l = OVERLAYS.filter((q) => q).map((q) => q![0]), i = l.indexOf(this.o().overlay); ed.setO({ overlay: l[(i + 1) % l.length] }, this.id); return true; }
    if (e.key.toLowerCase() === 'x' && !e.ctrlKey) { [this.w, this.h] = [this.h, this.w]; const o = this.o(); ed.setO({ rw: o.rh, rh: o.rw, swap: !o.swap }, this.id); this.touched = true; return true; }
    const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]; if (k) { const n = e.shiftKey ? 10 : 1; this.c = { x: this.c.x + k[0] * n, y: this.c.y + k[1] * n }; this.touched = true; if (this.o().constrain) this.clampC(); ed.view!.dirty(); return true; }
    return false;
  }
  busy(): boolean { const d = this.doc; return !!d && this.touched && !(Math.abs(this.w - d.w) < 0.01 && Math.abs(this.h - d.h) < 0.01 && Math.abs(this.ang) < 1e-6 && Math.abs(this.c.x - d.w / 2) < 0.01); }
  cancel(): void { this.view(0); this.doc = null; if (ed.cur) { ed.tweak({}); this.reset(); if (this.touched && !ed.s.sel) this.touched = false; } }
  commit(): void {
    if (!this.busy()) return;
    const o = this.o(), d = ed.doc, W = Math.max(1, Math.round(this.w)), H = Math.max(1, Math.round(this.h)); let m = this.ang ? matMul(matT(W / 2, H / 2), matMul(matR(-this.ang), matT(-this.c.x, -this.c.y))) : matT(-Math.round(this.c.x - this.w / 2), -Math.round(this.c.y - this.h / 2)), w = W, h = H, dpi = d.dpi;
    if (o.preset === 'size' && o.rw > 0 && o.rh > 0) { w = Math.round(o.rw); h = Math.round(o.rh); m = matMul(matS(w / W, h / H), m); if (o.res > 0) dpi = o.res; }
    const poly = this.quad(), spill = poly.some((p) => p.x < -0.5 || p.y < -0.5 || p.x > d.w + 0.5 || p.y > d.h + 0.5), bg = d.layers.find((l) => l.kind === 'raster' && l.background), keep = !o.del;
    let doc: Doc = { ...mapDoc(keep && bg ? mapLayer(d, bg.id, (l) => ({ ...(l as RasterLayer), background: false, name: 'Layer 0', lock: { ...l.lock, position: false } })) : d, m, w, h, { crop: o.del }), dpi };
    const fill = spill && o.fill === 'aware' ? (ed.layer?.kind === 'raster' ? ed.layer.id : bg?.id ?? null) : null;
    if (spill && bg && !keep && !fill) doc = mapLayer(doc, bg.id, (l) => ({ ...(l as RasterLayer), px: under((l as RasterLayer).px, w, h) }));
    const sel = mapSel(ed.s.sel, m, w, h), r = this.rot0, z = ed.cur!.view.z; this.doc = null; this.touched = false;
    ed.live({ sel: null }); ed.live({ doc, sel }, 'all'); ed.view!.set({ rot: r, z, cx: w / 2, cy: h / 2 });
    if (fill) void ed.work('Filling the new edges...', async (step) => { const l = findLayer(ed.doc, fill) as RasterLayer, px = l.px.read(-l.x, -l.y, w, h), hole = new Uint8Array(w * h); for (let i = 0; i < hole.length; i++) hole[i] = px[i * 4 + 3] < 250 ? 1 : 0; const f = await inpaint(px, hole, w, h, { step: (p) => step(p) }); ed.live({ doc: mapLayer(ed.doc, fill, (q) => ({ ...(q as RasterLayer), px: Tiled.from(4, 0, 0, w, h, f), x: 0, y: 0 })) }); }).then(() => { ed.commit('Crop'); this.reset(); });
    else { ed.commit('Crop'); this.reset(); }
  }
  menu(): MenuItem[] { return [{ label: 'Apply Crop', run: () => this.commit(), off: () => !this.busy(), key: 'Enter' }, { label: 'Reset', run: () => this.cancel(), key: 'Esc' }, null, ...RATIOS.map((r) => (r ? { label: r[1], on: () => this.o().preset === r[0], run: () => ed.setO({ preset: r[0] }, this.id) } : null))]; }
  info(): { w: number; h: number; ang: number } { return { w: Math.round(this.w), h: Math.round(this.h), ang: (this.ang * 180) / Math.PI }; }
  draw(g: Ov): void {
    if (!this.doc || this.doc !== ed.cur?.doc) return;
    const q = this.quad().map((p) => g.at(p)), { c } = g, o = this.o();
    if (this.touched || this.hot) { c.beginPath(); c.rect(0, 0, g.size.w, g.size.h); q.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y))); c.closePath(); c.fillStyle = g.tok('--shield'); c.fill('evenodd'); }
    const m = this.fwd(), P = (u: number, v: number) => g.at(matPt(m, { x: (u - 0.5) * this.w, y: (v - 0.5) * this.h })), L = (a: number, b: number, d: number, e: number) => { const p = P(a, b), r = P(d, e); c.moveTo(p.x, p.y); c.lineTo(r.x, r.y); };
    const k = this.hot?.k === 'rot' ? 'grid' : o.overlay; if ((this.touched || this.hot) && k !== 'none') g.duo(() => overlay(k, L, P, c, this.w / this.h, !!this.hot && this.hot.k === 'rot'), 0.6);
    g.duo(() => { q.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y))); c.closePath(); });
    // corner brackets and side bars
    const px = 1 / g.z, arm = Math.min(18 * px, this.w / 4, this.h / 4), U = arm / this.w, V = arm / this.h;
    c.lineCap = 'butt'; for (const [col, wd] of [['--ov-dark', 5], ['--ov-light', 3]] as const) { c.beginPath(); for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]]) { const sx = x ? -1 : 1, sy = y ? -1 : 1, a = P(x + sx * U, y), b = P(x, y), d = P(x, y + sy * V); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.lineTo(d.x, d.y); } for (const [x, y] of [[0.5, 0], [0.5, 1]]) { const a = P(x - U * 0.6, y), b = P(x + U * 0.6, y); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); } for (const [x, y] of [[0, 0.5], [1, 0.5]]) { const a = P(x, y - V * 0.6), b = P(x, y + V * 0.6); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); } c.strokeStyle = g.tok(col); c.lineWidth = wd; c.stroke(); }
    if (this.hot && this.at) { if (this.hot.k === 'line') { g.line(this.hot.a, this.at, { stroke: g.tok('--ov-dark'), w: 3 }); g.line(this.hot.a, this.at, { stroke: g.tok('--ov-light') }); g.label(this.at, `${((Math.atan2(this.at.y - this.hot.a.y, this.at.x - this.hot.a.x) * 180) / Math.PI).toFixed(1)}\u00b0`); } else g.label(this.at, this.hot.k === 'rot' ? `\u2220 ${((this.ang * 180) / Math.PI).toFixed(1)}\u00b0` : `W: ${Math.round(this.w)} px\nH: ${Math.round(this.h)} px`, 16, 18); }
  }
}
/** Put the background colour behind a layer over the whole page. */
function under(px: Tiled, w: number, h: number): Tiled { const d = px.read(0, 0, w, h), b = ed.bg; for (let i = 0; i < d.length; i += 4) { const a = d[i + 3] / 255; if (a < 1) { d[i] = d[i] * a + b.r * (1 - a); d[i + 1] = d[i + 1] * a + b.g * (1 - a); d[i + 2] = d[i + 2] * a + b.b * (1 - a); d[i + 3] = 255; } } return Tiled.from(4, 0, 0, w, h, d); }
function overlay(k: string, L: (a: number, b: number, c: number, d: number) => void, P: (u: number, v: number) => Pt, c: CanvasRenderingContext2D, asp: number, dense: boolean): void {
  const G = 0.381966;
  if (k === 'thirds') for (const t of [1 / 3, 2 / 3]) { L(t, 0, t, 1); L(0, t, 1, t); }
  else if (k === 'grid') { const n = dense ? 12 : 8; for (let i = 1; i < n; i++) L(i / n, 0, i / n, 1); const m = Math.max(2, Math.round(n / asp)); for (let i = 1; i < m; i++) L(0, i / m, 1, i / m); }
  else if (k === 'golden') for (const t of [G, 1 - G]) { L(t, 0, t, 1); L(0, t, 1, t); }
  else if (k === 'diagonal') { const u = Math.min(1, 1 / asp), v = Math.min(1, asp); L(0, 0, u, v); L(1, 0, 1 - u, v); L(0, 1, u, 1 - v); L(1, 1, 1 - u, 1 - v); }
  else if (k === 'triangle') { L(0, 1, 1, 0); const t = 1 / (1 + asp * asp); L(0, 0, t, 1 - t); L(1, 1, 1 - t, t); }
  else if (k === 'spiral') { let x = 0, y = 0, w = 1, h = 1; const wide = asp >= 1; for (let i = 0; i < 9; i++) { const s = 0.618034, d = (i + (wide ? 0 : 1)) % 4; let cx = 0, cy = 0, rx = 0, ry = 0, a = 0, nx = x, ny = y, nw = w, nh = h; if (d === 0) { rx = w * s; ry = h; cx = x + rx; cy = y + h; a = Math.PI; nx = x + rx; nw = w - rx; } else if (d === 1) { rx = w; ry = h * s; cx = x; cy = y + ry; a = -Math.PI / 2; ny = y + ry; nh = h - ry; } else if (d === 2) { rx = w * s; ry = h; cx = x + w - rx; cy = y; a = 0; nw = w - rx; } else { rx = w; ry = h * s; cx = x + w; cy = y + h - ry; a = Math.PI / 2; nh = h - ry; } for (let q = 0; q <= 16; q++) { const t = a + (q / 16) * (Math.PI / 2), p = P(cx + rx * Math.cos(t), cy + ry * Math.sin(t)); if (q) c.lineTo(p.x, p.y); else c.moveTo(p.x, p.y); } x = nx; y = ny; w = nw; h = nh; } }
}

/* ---- perspective crop -------------------------------------------------- */
class PerspCrop implements Tool {
  private q: Pt[] = []; private hot: { i: number; a: Pt; q: Pt[] } | null = null; private at: Ev | null = null; private draft: Pt | null = null;
  leave(): void { this.q = []; }
  changed(): void { this.q = []; }
  private near(e: Ev): number { const v = ed.view!; for (let i = 0; i < this.q.length; i++) { const w = v.toWin(this.q[i]); if (Math.hypot(w.x - e.sx, w.y - e.sy) < 9) return i; } if (this.q.length === 4) for (let i = 0; i < 4; i++) { const w = v.toWin(mid(this.q[i], this.q[(i + 1) % 4])); if (Math.hypot(w.x - e.sx, w.y - e.sy) < 8) return 4 + i; } return -1; }
  cursor(e: Ev | null): string { const i = e ? this.near(e) : -1; return i >= 0 ? 'arrowWhite' : this.q.length === 4 && e && inPoly(this.q, e.x, e.y) ? 'move' : 'perspCrop'; }
  down(e: Ev): void { this.at = e; const i = this.near(e); if (this.q.length === 4) { if (i >= 0 || inPoly(this.q, e.x, e.y)) { this.hot = { i: i < 0 ? 9 : i, a: e, q: this.q }; return; } return; } if (!this.q.length) { this.draft = e; return; } this.q = [...this.q, { x: e.x, y: e.y }]; }
  drag(e: Ev): void { this.at = e; const g = this.hot; if (g) { const d = sub(e, g.a), on = (i: number) => (g.i === 9 || g.i === i || (g.i > 3 && (g.i - 4 === i || (g.i - 3) % 4 === i))); this.q = g.q.map((p, i) => (on(i) ? { x: p.x + d.x, y: p.y + d.y } : p)); } }
  up(e: Ev): void { this.hot = null; const a = this.draft; this.draft = null; if (!a) return; if (dist(a, e) * ed.view!.z > 8) this.q = corners(dragRect(a, e, e.shift, e.alt)); else this.q = [{ x: a.x, y: a.y }]; ed.emit(); }
  hover(e: Ev): void { this.at = e; }
  dbl(e: Ev): void { if (this.q.length === 4 && inPoly(this.q, e.x, e.y)) this.commit(); }
  key(e: KeyboardEvent): boolean { if (e.key === 'Enter') { this.commit(); return true; } if (e.key === 'Escape') { this.q = []; ed.emit(); ed.view!.dirty(); return true; } return false; }
  busy(): boolean { return this.q.length === 4; }
  cancel(): void { this.q = []; }
  commit(): void {
    if (this.q.length !== 4) return;
    const q = this.q, o = ed.o('perspCrop'), d = ed.doc; let w = Math.round((dist(q[0], q[1]) + dist(q[3], q[2])) / 2), h = Math.round((dist(q[0], q[3]) + dist(q[1], q[2])) / 2); if (o.rw > 0 && o.rh > 0) { w = Math.round(o.rw); h = Math.round(o.rh); } this.q = []; if (w < 2 || h < 2) return;
    const H = homography(q, corners({ x: 0, y: 0, w, h })), page = { x: 0, y: 0, w, h }, mv = { h: H, how: 'bicubic' as const, clip: page }; let doc: Doc = { ...d, layers: d.layers.map((l) => moveLayer(l, mv)) }; doc = mapDoc(doc, [1, 0, 0, 1, 0, 0], w, h, { crop: true });
    walk(doc.layers, (l) => { if (l.kind === 'raster' && l.background) doc = mapLayer(doc, l.id, (z) => ({ ...(z as RasterLayer), px: under((z as RasterLayer).px, w, h) })); });
    ed.live({ sel: null }); ed.live({ doc }, 'all'); ed.view!.fit(); ed.commit('Perspective Crop');
  }
  draw(g: Ov): void {
    const { c } = g; if (this.draft && this.at) { g.rect(dragRect(this.draft, this.at, this.at.shift, this.at.alt), { stroke: g.tok('--ov-line') }); return; }
    const q = this.q; if (!q.length) return;
    if (q.length === 4) { c.beginPath(); c.rect(0, 0, g.size.w, g.size.h); q.map((p) => g.at(p)).forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y))); c.closePath(); c.fillStyle = g.tok('--shield'); c.fill('evenodd'); if (ed.o('perspCrop').grid) { const h = homography(corners({ x: 0, y: 0, w: 1, h: 1 }), q); for (let i = 1; i < 6; i++) for (const ax of [0, 1]) g.line(homoPt(h, ax ? { x: i / 6, y: 0 } : { x: 0, y: i / 6 }), homoPt(h, ax ? { x: i / 6, y: 1 } : { x: 1, y: i / 6 }), { stroke: g.tok('--ov-light'), w: 0.7 }); } }
    const l = q.length < 4 && this.at ? [...q, this.at] : q; g.poly(l, q.length === 4, { stroke: g.tok('--ov-dark'), w: 3 }); g.poly(l, q.length === 4, { stroke: g.tok('--ov-light') }); q.forEach((p, i) => { g.dot(p, 4); if (q.length === 4) g.dot(mid(p, q[(i + 1) % 4]), 3); });
  }
}

/* ---- frame ------------------------------------------------------------- */
class Frame implements Tool {
  private a: Pt | null = null; private b: Ev | null = null; private sn: Snap = { v: [], h: [] }; private grip: { k: string; a: Ev; r: Rect; id: string } | null = null;
  cursor(e: Ev | null): string { const g = e ? this.at(e) : null; return g ? resizeCursor(DIR[g.k]) : 'crosshair'; }
  private at(e: Ev): { k: string; r: Rect; id: string } | null { const l = ed.layer; if (l?.kind !== 'raster' || !l.frame) return null; for (const [k, u, v] of GRIPS) { const p = ed.view!.toWin({ x: l.frame.x + l.frame.w * u, y: l.frame.y + l.frame.h * v }); if (Math.hypot(p.x - e.sx, p.y - e.sy) < 8) return { k, r: l.frame, id: l.id }; } return null; }
  down(e: Ev): void { const g = this.at(e); if (g) { this.grip = { ...g, a: e }; return; } this.sn = snapTargets(new Set()); this.a = snapPt(e, this.sn); this.b = e; }
  private rect(): Rect { const r = dragRect(this.a!, snapPt(this.b!, this.sn), this.b!.shift, this.b!.alt), x = Math.round(r.x), y = Math.round(r.y); return { x, y, w: Math.round(r.x + r.w) - x, h: Math.round(r.y + r.h) - y }; }
  drag(e: Ev): void { const g = this.grip; if (g) { const r = pullRect(g.r, g.k, sub(e, g.a), e.shift ? g.r.w / g.r.h : null, e.alt), f = { x: Math.round(r.x), y: Math.round(r.y), w: Math.max(1, Math.round(r.w)), h: Math.max(1, Math.round(r.h)) }; ed.live({ doc: mapLayer(ed.doc, g.id, (l) => ({ ...(l as RasterLayer), frame: f, vmask: l.vmask ? { ...l.vmask, subs: [ellipseSub(f.x + f.w / 2, f.y + f.h / 2, f.w / 2, f.h / 2)] } : l.vmask })) }); return; } this.b = e; }
  up(): void {
    if (this.grip) { this.grip = null; ed.commit('Resize Frame'); return; }
    if (!this.a) return; const r = this.rect(); this.a = null; if (r.w < 3 || r.h < 3) return;
    const oval = ed.o('frame').shape === 'ellipse', vmask = oval ? { subs: [ellipseSub(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2)], on: true } : undefined, l = ed.layer, b = l?.kind === 'raster' && !l.background && !l.frame ? l.px.bounds() : null;
    // drawing over a picture puts that picture into the frame
    if (l?.kind === 'raster' && b && inter({ x: b.x + l.x, y: b.y + l.y, w: b.w, h: b.h }, r)) { ed.commit('Frame From Layer', { doc: mapLayer(ed.doc, l.id, (q) => ({ ...(q as RasterLayer), frame: r, vmask })) }); return; }
    const n = { ...rasterLayer(uniqueName(ed.doc, 'Frame')), frame: r, vmask }; ed.commit('New Frame', { doc: insertAbove(ed.doc, l?.id, n), active: [n.id], target: 'pixels' });
  }
  cancel(): void { this.a = null; this.grip = null; ed.revert(); }
  draw(g: Ov): void {
    if (this.a) { const r = this.rect(); if (ed.o('frame').shape === 'ellipse') g.subs([ellipseSub(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2)]); else g.rect(r); g.line(r, { x: r.x + r.w, y: r.y + r.h }); g.line({ x: r.x + r.w, y: r.y }, { x: r.x, y: r.y + r.h }); }
    walk(ed.doc.layers, (l) => { if (l.kind === 'raster' && l.frame) { const f = l.frame, on = ed.s.active.includes(l.id); g.rect(f, { stroke: g.tok('--ov-line') }); if (!l.px.bounds()) { g.line(f, { x: f.x + f.w, y: f.y + f.h }); g.line({ x: f.x + f.w, y: f.y }, { x: f.x, y: f.y + f.h }); } if (on) for (const [, u, v] of GRIPS) g.dot({ x: f.x + f.w * u, y: f.y + f.h * v }, 3); } });
  }
}

/* ---- slices ------------------------------------------------------------ */
const setSlices = (label: string, slices: Slice[]) => ed.commit(label, { doc: { ...ed.doc, slices } });
class SliceTool implements Tool {
  private a: Pt | null = null; private b: Ev | null = null; private sn: Snap = { v: [], h: [] };
  cursor() { return 'slice'; }
  down(e: Ev): void { this.sn = snapTargets(new Set()); this.a = snapPt(e, this.sn); this.b = e; }
  private rect(): Rect | null { const o = ed.o('slice'), b = snapPt(this.b!, this.sn); if (o.style === 'size') return { x: Math.round(this.b!.x), y: Math.round(this.b!.y), w: o.w, h: o.h }; const r = dragRect(this.a!, b, this.b!.shift || o.style === 'ratio', this.b!.alt, o.style === 'ratio' ? o.w / Math.max(1e-6, o.h) : 1), x = Math.round(r.x), y = Math.round(r.y); return inter({ x, y, w: Math.round(r.x + r.w) - x, h: Math.round(r.y + r.h) - y }, ed.ws === 'vector' ? null : canvasRect(ed.doc)); }
  drag(e: Ev): void { this.b = e; }
  up(): void { if (!this.a) return; const r = this.rect(); this.a = null; if (!r || r.w < 2 || r.h < 2) return; const s = { id: uid('X'), name: `${ed.doc.name.replace(/\.[^.]+$/, '')}_${String(ed.doc.slices.length + 1).padStart(2, '0')}`, r }; setSlices('New Slice', [...ed.doc.slices, s]); ed.setO({ _sel: s.id }, 'sliceSelect'); }
  cancel(): void { this.a = null; }
  draw(g: Ov): void { if (this.a) { const r = this.rect(); if (r) g.rect(r, { stroke: g.tok('--ov-slice') }); } }
}
class SliceSelect implements Tool {
  private g: { k: string; a: Ev; s: Slice } | null = null;
  private get cur(): Slice | undefined { return ed.cur?.doc.slices.find((s) => s.id === ed.o('sliceSelect')._sel); }
  private grip(e: Ev): string { const s = this.cur; if (!s) return ''; for (const [k, u, v] of GRIPS) { const p = ed.view!.toWin({ x: s.r.x + s.r.w * u, y: s.r.y + s.r.h * v }); if (Math.hypot(p.x - e.sx, p.y - e.sy) < 7) return k; } return ''; }
  cursor(e: Ev | null): string { const k = e ? this.grip(e) : ''; return k ? resizeCursor(DIR[k]) : 'sliceSelect'; }
  down(e: Ev): void { const k = this.grip(e); if (k) { this.g = { k, a: e, s: this.cur! }; return; } const s = [...ed.doc.slices].reverse().find((q) => inRect(q.r, e.x, e.y)); ed.setO({ _sel: s?.id ?? '' }, 'sliceSelect'); this.g = s ? { k: 'move', a: e, s } : null; if (e.alt && s) { const n = { ...s, id: uid('X'), name: `${s.name} copy` }; ed.live({ doc: { ...ed.doc, slices: [...ed.doc.slices, n] } }); ed.setO({ _sel: n.id }, 'sliceSelect'); this.g = { k: 'move', a: e, s: n }; } }
  drag(e: Ev): void { const g = this.g; if (!g) return; const d = sub(e, g.a), r = g.k === 'move' ? { ...g.s.r, x: Math.round(g.s.r.x + d.x), y: Math.round(g.s.r.y + d.y) } : pullRect(g.s.r, g.k, d, e.shift ? g.s.r.w / g.s.r.h : null, e.alt), q = { x: Math.round(r.x), y: Math.round(r.y), w: Math.max(1, Math.round(r.w)), h: Math.max(1, Math.round(r.h)) }; ed.live({ doc: { ...ed.doc, slices: ed.doc.slices.map((s) => (s.id === g.s.id ? { ...s, r: q } : s)) } }); }
  up(): void { if (this.g) { this.g = null; ed.commit('Edit Slice'); } }
  dbl(): void { const s = this.cur; if (s) ed.dialog('slice', { id: s.id }); }
  key(e: KeyboardEvent): boolean { const s = this.cur; if (s && (e.key === 'Delete' || e.key === 'Backspace')) { setSlices('Delete Slice', ed.doc.slices.filter((q) => q.id !== s.id)); return true; } const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]; if (s && k) { const n = e.shiftKey ? 10 : 1; ed.commit('Edit Slice', { doc: { ...ed.doc, slices: ed.doc.slices.map((q) => (q.id === s.id ? { ...q, r: { ...q.r, x: q.r.x + k[0] * n, y: q.r.y + k[1] * n } } : q)) } }, 'nudge'); return true; } return false; }
  draw(g: Ov): void { const s = this.cur; if (s) { g.rect(s.r, { stroke: g.tok('--ov-slice'), w: 2 }); for (const [, u, v] of GRIPS) g.dot({ x: s.r.x + s.r.w * u, y: s.r.y + s.r.h * v }, 3); } }
}
/** One slice per cell of the guide grid. */
function fromGuides(): void { const d = ed.doc, xs = [0, ...d.guides.v.filter((v) => v > 0 && v < d.w).sort((a, b) => a - b), d.w], ys = [0, ...d.guides.h.filter((v) => v > 0 && v < d.h).sort((a, b) => a - b), d.h]; if (xs.length + ys.length < 5) { ed.say('Drag guides from the rulers first.', 'warn'); return; } const o: Slice[] = [], stem = d.name.replace(/\.[^.]+$/, ''); for (let j = 0; j + 1 < ys.length; j++) for (let i = 0; i + 1 < xs.length; i++) o.push({ id: uid('X'), name: `${stem}_${String(o.length + 1).padStart(2, '0')}`, r: { x: xs[i], y: ys[j], w: xs[i + 1] - xs[i], h: ys[j + 1] - ys[j] } }); setSlices('Slices From Guides', o); }
function divide(nx: number, ny: number): void { const id = ed.o('sliceSelect')._sel, s = ed.doc.slices.find((q) => q.id === id); if (!s) { ed.say('Click a slice first.', 'warn'); return; } const o: Slice[] = []; for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const x = Math.round(s.r.x + (s.r.w * i) / nx), y = Math.round(s.r.y + (s.r.h * j) / ny); o.push({ id: uid('X'), name: `${s.name}_${o.length + 1}`, r: { x, y, w: Math.round(s.r.x + (s.r.w * (i + 1)) / nx) - x, h: Math.round(s.r.y + (s.r.h * (j + 1)) / ny) - y } }); } setSlices('Divide Slice', ed.doc.slices.flatMap((q) => (q.id === id ? o : [q]))); }

/* ---- artboards --------------------------------------------------------- */
export const BOARD_SIZES: readonly (readonly [string, string] | null)[] = [['custom', 'Custom'], null, ['393x852', 'Phone'], ['412x915', 'Phone, tall'], ['834x1194', 'Tablet'], ['1440x900', 'Laptop'], ['1920x1080', 'Desktop, Full HD'], null, ['612x792', 'Letter'], ['595x842', 'A4'], ['842x1191', 'A3'], null, ['1080x1080', 'Square post'], ['1080x1920', 'Story'], ['1280x720', 'Video HD']];
class ArtboardTool implements Tool {
  private a: Pt | null = null; private b: Ev | null = null; private g: { k: string; a: Ev; b: Artboard; doc: Doc } | null = null; private sn: Snap = { v: [], h: [] };
  static sel(): Artboard | undefined { return ed.cur?.doc.boards.find((b) => b.id === ed.o('artboard')._sel) ?? ed.cur?.doc.boards[0]; }
  enter(): void { const b = ArtboardTool.sel(); if (b) ed.opts.artboard = { ...ed.o('artboard'), _sel: b.id, w: b.w, h: b.h }; ed.view?.dirty(); }
  private grip(e: Ev): string { const s = ArtboardTool.sel(); if (!s) return ''; for (const [k, u, v] of GRIPS) { const p = ed.view!.toWin({ x: s.x + s.w * u, y: s.y + s.h * v }); if (Math.hypot(p.x - e.sx, p.y - e.sy) < 8) return k; } return ''; }
  private plus(e: Ev): number { const s = ArtboardTool.sel(); if (!s) return -1; return pluses(s).findIndex((p) => { const w = ed.view!.toWin(p.at), x = w.x + p.dx, y = w.y + p.dy; return Math.hypot(x - e.sx, y - e.sy) < 11; }); }
  cursor(e: Ev | null): string { if (!e) return 'artboard'; if (this.plus(e) >= 0) return 'pointer'; const k = this.grip(e); return k ? resizeCursor(DIR[k]) : this.under(e) ? (e.alt ? 'arrowPlus' : 'move') : 'crosshair'; }
  private under(e: Ev): Artboard | undefined { return [...ed.doc.boards].reverse().find((b) => inRect(b, e.x, e.y)); }
  private pick(b: Artboard): void { ed.setO({ _sel: b.id, w: b.w, h: b.h }, 'artboard'); }
  down(e: Ev): void {
    const i = this.plus(e), s = ArtboardTool.sel(); if (i >= 0 && s) { const p = pluses(s)[i], n = { ...artboard(this.name(), s.x + p.ox * (s.w + 40), s.y + p.oy * (s.h + 40), s.w, s.h, s.bg) }; ed.commit('New Artboard', { doc: { ...ed.doc, boards: [...ed.doc.boards, n] } }, undefined, 'all'); this.pick(n); return; }
    const k = this.grip(e); if (k && s) { this.g = { k, a: e, b: s, doc: ed.doc }; return; }
    const u = this.under(e); if (u && !e.shift) { if (e.alt) { const n = { ...u, id: uid('B'), name: `${u.name} copy` }; ed.live({ doc: { ...ed.doc, boards: [...ed.doc.boards, n] } }); this.pick(n); this.g = { k: 'copy', a: e, b: n, doc: ed.doc }; } else { this.pick(u); this.g = { k: 'move', a: e, b: u, doc: ed.doc }; } return; }
    this.sn = snapTargets(new Set()); this.a = snapPt(e, this.sn); this.b = e;
  }
  private name(): string { for (let i = 1; ; i++) if (!ed.doc.boards.some((b) => b.name === `Artboard ${i}`)) return `Artboard ${i}`; }
  /** Artwork whose centre sits on the board goes along. */
  private carry(doc: Doc, b: Rect, dx: number, dy: number): Doc { let d = doc; walk(doc.layers, (l) => { if (l.kind === 'vector') { const items = (l as VectorLayer).items.map((n) => { const r = nodeBounds(n, doc.symbols); return r && inRect(b, r.x + r.w / 2, r.y + r.h / 2) ? transformNode(n, matT(dx, dy)) : n; }); d = mapLayer(d, l.id, (q) => ({ ...(q as VectorLayer), items })); } else if (l.kind === 'raster' && !l.background) { const r = l.px.bounds(); if (r && inRect(b, r.x + l.x + r.w / 2, r.y + l.y + r.h / 2)) d = mapLayer(d, l.id, (q) => ({ ...(q as RasterLayer), x: l.x + dx, y: l.y + dy })); } }); return d; }
  drag(e: Ev): void {
    const g = this.g; if (!g) { this.b = e; return; }
    const d = sub(e, g.a); let r: Rect; if (g.k === 'move' || g.k === 'copy') { const m = e.shift ? (Math.abs(d.x) > Math.abs(d.y) ? { x: d.x, y: 0 } : { x: 0, y: d.y }) : d; r = { ...g.b, x: g.b.x + m.x, y: g.b.y + m.y }; } else r = pullRect(g.b, g.k, d, e.shift ? g.b.w / g.b.h : null, e.alt); r = { x: Math.round(r.x), y: Math.round(r.y), w: Math.max(1, Math.round(r.w)), h: Math.max(1, Math.round(r.h)) };
    let doc = g.doc; if (g.k === 'move' && ed.o('artboard').carry) doc = this.carry(doc, g.b, r.x - g.b.x, r.y - g.b.y); ed.live({ doc: { ...doc, boards: doc.boards.map((b) => (b.id === g.b.id ? { ...b, ...r } : b)) } }, 'all'); ed.opts.artboard = { ...ed.o('artboard'), w: r.w, h: r.h };
  }
  up(): void { if (this.g) { const k = this.g.k; this.g = null; this.page(); ed.commit(k === 'move' ? 'Move Artboard' : k === 'copy' ? 'Duplicate Artboard' : 'Resize Artboard'); return; } if (!this.a || !this.b) return; const r0 = dragRect(this.a, snapPt(this.b, this.sn), this.b.shift, this.b.alt); this.a = null; if (r0.w * ed.view!.z < 5) return; const n = artboard(this.name(), Math.round(r0.x), Math.round(r0.y), Math.round(r0.w), Math.round(r0.h), WHITE); ed.commit('New Artboard', { doc: { ...ed.doc, boards: [...ed.doc.boards, n] } }, undefined, 'all'); this.pick(n); }
  /** A document with one board keeps its page the size of that board. */
  private page(): void { const d = ed.doc; if (d.boards.length === 1 && ed.ws === 'vector') { const b = d.boards[0]; if (b.x === 0 && b.y === 0) ed.live({ doc: { ...d, w: b.w, h: b.h } }); } }
  key(e: KeyboardEvent): boolean { const s = ArtboardTool.sel(); if (s && (e.key === 'Delete' || e.key === 'Backspace')) { if (ed.doc.boards.length < 2) { ed.say('A document needs at least one artboard.', 'warn'); return true; } ed.commit('Delete Artboard', { doc: { ...ed.doc, boards: ed.doc.boards.filter((b) => b.id !== s.id) } }, undefined, 'all'); return true; } return false; }
  opt(id: string, v: unknown): void { const s = ArtboardTool.sel(); if (!s) return; const set = (p: Partial<Artboard>) => { ed.commit('Resize Artboard', { doc: { ...ed.doc, boards: ed.doc.boards.map((b) => (b.id === s.id ? { ...b, ...p } : b)) } }, 'board', 'all'); this.page(); }; if (id === 'preset' && v !== 'custom') { const [w, h] = String(v).split('x').map(Number); ed.opts.artboard = { ...ed.o('artboard'), w, h }; set({ w, h }); } if (id === 'w') set({ w: Math.max(1, Math.round(v as number)) }); if (id === 'h') set({ h: Math.max(1, Math.round(v as number)) }); }
  cancel(): void { this.a = null; this.g = null; ed.revert(); }
  draw(g: Ov): void {
    const s = ArtboardTool.sel(), { c } = g; if (this.a && this.b) g.rect(dragRect(this.a, this.b, this.b.shift, this.b.alt)); if (!s) return;
    g.rect(s, { stroke: g.tok('--ov-line'), dash: [4, 3] }); for (const [, u, v] of GRIPS) g.dot({ x: s.x + s.w * u, y: s.y + s.h * v }, 3.5);
    for (const p of pluses(s)) { const w = g.at(p.at), x = Math.round(w.x + p.dx) + 0.5, y = Math.round(w.y + p.dy) + 0.5; c.beginPath(); c.arc(x, y, 9, 0, 7); c.fillStyle = g.tok('--ov-light'); c.fill(); c.strokeStyle = g.tok('--ov-line'); c.lineWidth = 1; c.stroke(); c.beginPath(); c.moveTo(x - 4, y); c.lineTo(x + 4, y); c.moveTo(x, y - 4); c.lineTo(x, y + 4); c.stroke(); }
    if (this.g) g.label({ x: s.x + s.w, y: s.y + s.h }, `${s.w} x ${s.h}`);
  }
}
const pluses = (s: Rect) => [{ at: { x: s.x + s.w, y: s.y + s.h / 2 }, dx: 24, dy: 0, ox: 1, oy: 0 }, { at: { x: s.x + s.w / 2, y: s.y + s.h }, dx: 0, dy: 24, ox: 0, oy: 1 }, { at: { x: s.x, y: s.y + s.h / 2 }, dx: -24, dy: 0, ox: -1, oy: 0 }, { at: { x: s.x + s.w / 2, y: s.y }, dx: 0, dy: -30, ox: 0, oy: -1 }];
const board = (p: Partial<Artboard>, label: string) => { const s = ArtboardTool.sel(); if (s) ed.commit(label, { doc: { ...ed.doc, boards: ed.doc.boards.map((b) => (b.id === s.id ? { ...b, ...p } : b)) } }, undefined, 'all'); };

const get = (id: string) => ed.get(id), cropDef = (id: 'crop' | 'cropPhoto'): Field[] => [
  { k: 'sel', id: 'preset', def: 'free', items: RATIOS, w: 138 }, { k: 'num', id: 'rw', label: 'W', def: 0, min: 0, max: 30000, d: 2, w: 52 }, { k: 'btn', icon: 'swap', label: 'Swap width and height', tip: 'Swap width and height (X)', run: () => { const o = ed.o(id); ed.setO({ rw: o.rh, rh: o.rw, swap: !o.swap }, id); } }, { k: 'num', id: 'rh', label: 'H', def: 0, min: 0, max: 30000, d: 2, w: 52 }, { k: 'btn', label: 'Clear', run: () => ed.setO({ preset: 'free', rw: 0, rh: 0, swap: false }, id) }, SEP,
  { k: 'btn', icon: 'straighten', label: 'Straighten', tip: 'Straighten: draw a line along something that should be level', run: () => ed.setO({ _line: !ed.o(id)._line }, id), on: () => !!ed.o(id)._line }, { k: 'sel', id: 'overlay', label: 'Overlay', def: 'thirds', items: OVERLAYS, w: 108 }, SEP,
  ...(id === 'crop' ? ([{ k: 'bool', id: 'del', label: 'Delete Cropped Pixels', def: true }, { k: 'sel', id: 'fill', label: 'Fill', def: 'bg', items: [['bg', 'Background'], ['aware', 'Content-Aware']], w: 104 }, { k: 'bool', id: 'constrain', label: 'Stay Inside Picture', def: false }] as Field[]) : ([{ k: 'num', id: 'angle', label: 'Angle', def: 0, min: -45, max: 45, d: 2, step: 0.1, unit: '\u00b0', slider: true }, { k: 'bool', id: 'constrain', label: 'Stay Inside Picture', def: true }] as Field[])),
  { k: 'bool', id: 'classic', label: 'Classic Mode', def: false, tip: 'Move the box instead of the picture' }, SEP, { k: 'btn', icon: 'reset', label: 'Reset', tip: 'Reset the crop box', run: () => get(id)?.cancel?.() }, { k: 'btn', icon: 'cross', label: 'Cancel', tip: 'Cancel (Esc)', run: () => get(id)?.cancel?.(), off: () => !get(id)?.busy?.() }, { k: 'btn', icon: 'check', label: 'Apply', tip: 'Apply crop (Enter)', run: () => get(id)?.commit?.(), off: () => !get(id)?.busy?.() },
];
export const cropInfo = (id: 'crop' | 'cropPhoto'): { w: number; h: number; ang: number } | null => (get(id) as Crop | null)?.info() ?? null;
export const CROP: ToolDef[] = [
  { id: 'crop', name: 'Crop Tool', icon: 'crop', key: 'C', ws: ['pixel'], slot: 'crop', make: () => new Crop('crop'), borrow: false, help: 'Drag the edges, drag the picture under the box, or drag outside to turn it. Enter applies. Hold Ctrl to draw a level line.', opts: cropDef('crop') },
  { id: 'cropPhoto', name: 'Crop and Straighten', icon: 'crop', key: 'R', ws: ['photo'], slot: 'cropPhoto', make: () => new Crop('cropPhoto'), borrow: false, help: 'Nothing is thrown away: crop again at any time to get the rest of the picture back.', opts: cropDef('cropPhoto') },
  { id: 'perspCrop', name: 'Perspective Crop Tool', icon: 'perspCrop', key: 'C', ws: ['pixel'], slot: 'crop', make: () => new PerspCrop(), borrow: false, help: 'Click the four corners of something that should be rectangular, or drag a box and pull its corners. Enter applies.', opts: [{ k: 'num', id: 'rw', label: 'W', def: 0, min: 0, max: 30000, w: 56, unit: 'px' }, { k: 'num', id: 'rh', label: 'H', def: 0, min: 0, max: 30000, w: 56, unit: 'px' }, { k: 'btn', label: 'Clear', run: () => ed.setO({ rw: 0, rh: 0 }, 'perspCrop') }, SEP, { k: 'bool', id: 'grid', label: 'Show Grid', def: true }, SEP, { k: 'btn', icon: 'cross', label: 'Cancel', tip: 'Cancel (Esc)', run: () => { get('perspCrop')?.cancel?.(); ed.view?.dirty(); }, off: () => !get('perspCrop')?.busy?.() }, { k: 'btn', icon: 'check', label: 'Apply', tip: 'Apply (Enter)', run: () => get('perspCrop')?.commit?.(), off: () => !get('perspCrop')?.busy?.() }] },
  { id: 'slice', name: 'Slice Tool', icon: 'slice', key: 'C', ws: ['pixel', 'vector'], slot: 'crop', make: () => new SliceTool(), help: 'Drag to cut the page into pieces that export as separate files.', opts: [{ k: 'sel', id: 'style', label: 'Style', def: 'normal', items: [['normal', 'Normal'], ['ratio', 'Fixed Aspect Ratio'], ['size', 'Fixed Size']], w: 122 }, { k: 'num', id: 'w', label: 'Width', def: 100, min: 1, max: 30000 }, { k: 'num', id: 'h', label: 'Height', def: 100, min: 1, max: 30000 }, SEP, { k: 'btn', label: 'Slices From Guides', run: fromGuides }, { k: 'btn', label: 'Export Slices...', run: () => ed.run('exportSlices') }] },
  { id: 'sliceSelect', name: 'Slice Select Tool', icon: 'sliceSelect', key: 'C', ws: ['pixel', 'vector'], slot: 'crop', make: () => new SliceSelect(), help: 'Click a slice to move or resize it. Double-click for its name.', opts: [{ k: 'num', id: 'nx', label: 'Across', def: 2, min: 1, max: 50 }, { k: 'num', id: 'ny', label: 'Down', def: 1, min: 1, max: 50 }, { k: 'btn', label: 'Divide', run: () => divide(ed.o('sliceSelect').nx, ed.o('sliceSelect').ny) }, SEP, { k: 'btn', label: 'Options...', run: () => ed.get('sliceSelect')?.dbl?.({} as Ev) }, { k: 'btn', label: 'Clear Slices', run: () => setSlices('Clear Slices', []), off: () => !ed.cur?.doc.slices.length }] },
  { id: 'frame', name: 'Frame Tool', icon: 'frame', key: 'K', ws: ['pixel'], slot: 'frame', make: () => new Frame(), help: 'Drag a frame, then place a picture into it. Drawing over a picture frames that picture.', opts: [{ k: 'icons', id: 'shape', def: 'rect', items: [['rect', 'Rectangular frame', 'marqueeRect'], ['ellipse', 'Elliptical frame', 'marqueeEllipse']] }, SEP, { k: 'btn', label: 'Place Picture...', run: () => ed.run('place') }, { k: 'btn', label: 'Remove Frame', run: () => { const l = ed.layer; if (l?.kind === 'raster' && l.frame) ed.commit('Remove Frame', { doc: mapLayer(ed.doc, l.id, (q) => ({ ...(q as RasterLayer), frame: undefined, vmask: undefined })) }); }, off: () => !(ed.layer?.kind === 'raster' && ed.layer.frame) }] },
  { id: 'artboard', name: 'Artboard Tool', icon: 'artboard', key: 'V', ws: ['pixel', 'vector'], slot: 'move', make: () => new ArtboardTool(), borrow: false, help: 'Drag to make an artboard, or press a plus sign to add one beside it.', opts: [{ k: 'sel', id: 'preset', label: 'Size', def: 'custom', items: BOARD_SIZES, w: 122 }, { k: 'num', id: 'w', label: 'W', def: 800, min: 1, max: 30000, unit: 'px' }, { k: 'num', id: 'h', label: 'H', def: 600, min: 1, max: 30000, unit: 'px' }, { k: 'btn', icon: 'swap', label: 'Rotate artboard', tip: 'Portrait or landscape', run: () => { const s = ArtboardTool.sel(); if (s) { board({ w: s.h, h: s.w }, 'Rotate Artboard'); ed.opts.artboard = { ...ed.o('artboard'), w: s.h, h: s.w }; } } }, SEP, { k: 'bool', id: 'carry', label: 'Move Artwork With Artboard', def: true }, { k: 'btn', label: 'Rename...', run: () => { const s = ArtboardTool.sel(); if (s) ed.dialog('prompt', { title: 'Artboard Name', label: 'Name', value: s.name, run: (v: string) => board({ name: v }, 'Rename Artboard') }); } }, { k: 'btn', label: 'Transparent', on: () => !ArtboardTool.sel()?.bg, run: () => board({ bg: ArtboardTool.sel()?.bg ? null : WHITE }, 'Artboard Background') }] },
];
export { compose, homoOfMat, rectOf, union };
