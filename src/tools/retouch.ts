/** Retouching tools: healing, removal, patching, moving and red eye. */
import { Cover, Smoother, Stroker, finishCover } from '../engine/brush';
import { grow, inter, outset, rectOf, union, type Pt, type Rect } from '../engine/geom';
import { polySub, rectSub } from '../engine/path';
import { bestOffset, heal, inpaint, membrane, redEye } from '../engine/retouch';
import { dilate, gaussA } from '../engine/blur';
import { fillHoles, pathMask, combine, type SelMode } from '../engine/select';
import { getPattern } from '../engine/lib';
import { TS, Tiled, tkx, tky, type Buf } from '../engine/tiles';
import { canvasRect } from '../model/doc';
import { ed } from '../model/editor';
import type { Ev, Field, Ov, Tool, ToolDef } from './api';
import { SAMPLE_ALL, SEL_MODE, SEP, applySel, drawTip, inSel, modeOf, readPixels, target, type SampleFrom, type Target } from './common';
import { CloneSource, F_PATTERN } from './paint';
import { CoverView, F_BRUSH, F_FLOW, F_MODE, F_PSIZE, Painter } from './painter';

const DIFF: Field = { k: 'num', id: 'diffusion', label: 'Diffusion', def: 5, min: 1, max: 7 };
/** Selection as weights for an area; null when nothing is selected. */
const selIn = (r: Rect): Buf | null => ed.s.sel?.read(r.x, r.y, r.w, r.h) ?? null;
/** Write new pixels into the target, only where the weights allow. */
export function putPixels(t: Target, r: Rect, px: Buf, w: ArrayLike<number> | null, label: string | null): void {
  const d = t.base.read(r.x - t.ox, r.y - t.oy, r.w, r.h), s = selIn(r);
  for (let i = 0; i < r.w * r.h; i++) {
    const k = (w ? w[i] / 255 : 1) * (s ? s[i] / 255 : 1); if (!k) continue;
    if (t.ch === 1) { d[i] += (px[i * 4] - d[i]) * k; continue; }
    const q = i * 4, a = t.lockAlpha ? d[q + 3] : d[q + 3] + (px[q + 3] - d[q + 3]) * k; if (a <= 0) { d[q + 3] = 0; continue; }
    const f = d[q + 3] >= 254 ? k : Math.min(1, (px[q + 3] * k) / a); for (let c = 0; c < 3; c++) d[q + c] += (px[q + c] - d[q + c]) * f; d[q + 3] = a;
  }
  const p = t.put(t.base.with(r.x - t.ox, r.y - t.oy, r.w, r.h, d));
  if (label) ed.commit(label, p); else ed.live(p);
}
/** Pixels to repair: the target itself, or everything visible when sampling all layers. */
const look = (t: Target, r: Rect, all: SampleFrom | boolean): Buf => {
  if (t.ch === 1) { const g = t.base.read(r.x, r.y, r.w, r.h), d = new Uint8ClampedArray(g.length * 4); for (let i = 0; i < g.length; i++) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = g[i]; d[i * 4 + 3] = 255; } return d; }
  return all === true || all === 'all' || all === 'below' ? readPixels(all, r) : t.base.read(r.x - t.ox, r.y - t.oy, r.w, r.h);
};
function coverIn(c: Cover, r: Rect, ox: number, oy: number): Uint8ClampedArray {
  const o = new Uint8ClampedArray(r.w * r.h);
  for (const [k, t] of c.t) { const X = tkx(k) * TS + ox, Y = tky(k) * TS + oy, q = inter({ x: X, y: Y, w: TS, h: TS }, r); if (q) for (let y = q.y; y < q.y + q.h; y++) for (let x = q.x; x < q.x + q.w; x++) { const v = t[(y - Y) * TS + x - X]; if (v) o[(y - r.y) * r.w + x - r.x] = finishCover(c.b, v, x, y) * 255; } }
  return o;
}
function coverBox(c: Cover, ox: number, oy: number): Rect | null {
  let b: Rect | null = null;
  for (const [k, t] of c.t) { let x0 = TS, y0 = TS, x1 = -1, y1 = -1; for (let i = 0; i < t.length; i++) if (t[i] > 0.004) { const x = i & 255, y = i >> 8; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } if (x1 >= 0) b = union(b, { x: tkx(k) * TS + x0 + ox, y: tky(k) * TS + y0 + oy, w: x1 - x0 + 1, h: y1 - y0 + 1 }); }
  return b;
}

/** Healing Brush: clones while you paint, then blends light and colour into the surroundings. */
class Healing extends Painter {
  readonly id = 'heal'; readonly what = 'Healing Brush'; readonly label = 'Healing Brush'; private cs = new CloneSource('heal');
  down(e: Ev) { if (e.alt && this.o().source !== 'pattern') { this.cs.set(e); return; } super.down(e); }
  protected prep(e: Ev) { return this.o().source === 'pattern' || this.cs.begin(e); }
  protected source(x: number, y: number, w: number, h: number) { const p = this.o().source === 'pattern' ? getPattern(this.o().pattern) : null; if (!p) return this.cs.read(x, y, w, h); const o = new Uint8ClampedArray(w * h * 4); for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const k = (((y + j) % p.h) * p.w + ((x + i) % p.w)) * 4; o.set(p.px.subarray(k, k + 4), (j * w + i) * 4); } return o; }
  protected end() {
    const t = this.t!, c = this.cov!, b = coverBox(c, t.ox, t.oy);
    if (!b) { ed.revert(); return; }
    const r = inter(grow(b, 12), canvasRect(ed.doc))!, m = coverIn(c, r, t.ox, t.oy), src = this.source(r.x, r.y, r.w, r.h), from = this.o().from as SampleFrom;
    putPixels(t, r, heal(look(t, r, t.kind === 'pixels' ? from : false), src, m, r.w, r.h, this.o().diffusion), m, this.label);
  }
  cursor() { return ed.view?.held.alt ? 'sampler' : 'none'; }
  draw(g: Ov) { const p = ed.view?.pointer ?? null; if (this.o().source !== 'pattern') { if (!this.st) this.cs.ghost(g, p, this.brush().size); else this.cs.cross(g, this.at); } super.draw(g); }
}

/** Tools that paint a region first and repair it on release. */
abstract class Region implements Tool {
  protected c: Cover | null = null; private s: Stroker | null = null; private v = new CoverView([40, 40, 46], 0.55); protected at: Pt | null = null; private sm = new Smoother(0); private last: Pt | null = null;
  protected abstract id: string; protected abstract what: string;
  cursor() { return 'none'; }
  down(e: Ev) {
    if (!target(this.what)) return;
    const b = { ...ed.brush(this.id) };
    if (!this.c) { this.c = new Cover(b, canvasRect(ed.doc)); this.v.clear(); }
    this.s = new Stroker(b, { flow: 1, opacity: 1, pressSize: !!ed.o(this.id).pSize }, (d) => this.c!.add(d));
    if (e.shift && this.last) this.s.move(this.last.x, this.last.y, e.p);
    this.s.move(e.x, e.y, e.p); this.v.update(this.c); this.last = e;
  }
  drag(e: Ev) { this.at = e; if (!this.s) return; const q = this.sm.next(e.x, e.y); this.s.move(q.x, q.y, e.p); this.v.update(this.c!); this.last = e; }
  hover(e: Ev) { this.at = e; }
  up() { if (!this.s || !this.c) return; this.s.end(); this.v.update(this.c); this.s = null; if (this.wait()) { ed.emit(); return; } this.commit(); }
  protected wait() { return false; }
  busy() { return !!this.c; }
  commit() { const c = this.c; this.c = null; this.v.clear(); this.s = null; if (!c) return; const b = coverBox(c, 0, 0); if (b) this.run(c, b); }
  cancel() { this.c = null; this.s = null; this.v.clear(); }
  key(e: KeyboardEvent) { if (this.c && e.key === 'Enter') { this.commit(); return true; } if (this.c && e.key === 'Escape') { this.cancel(); return true; } return false; }
  protected abstract run(c: Cover, b: Rect): void;
  draw(g: Ov) { if (this.c) this.v.draw(g); drawTip(g, ed.brush(this.id), ed.view?.pointer ?? this.at); }
}
/** Area to look at around a repair: wide enough to find texture, small enough to be quick. */
export function context(b: Rect, k = 1): Rect { const c = canvasRect(ed.doc), m = Math.max(70, Math.max(b.w, b.h) * 1.4) * k; return inter(outset(grow(b, m)), c)!; }
export async function fillRegion(t: Target, r: Rect, m: Uint8ClampedArray, all: boolean, label: string, o: { allow?: Uint8Array | null; soft?: number } = {}): Promise<void> {
  await ed.work('Filling from the surroundings...', async (step) => {
    const px = look(t, r, all && t.ch === 4), hole = new Uint8Array(r.w * r.h);
    for (let i = 0; i < hole.length; i++) hole[i] = m[i] > 3 ? 1 : 0;
    const f = await inpaint(px, hole, r.w, r.h, { allow: o.allow, step: (p) => step(p) }), w = o.soft ? gaussA(m, r.w, r.h, o.soft) : m;
    putPixels(t, r, f, w, label);
  });
}
class SpotHeal extends Region {
  protected id = 'spotHeal'; protected what = 'Spot Healing Brush';
  protected run(c: Cover, b: Rect) {
    const o = ed.o(this.id), t = target(this.what); if (!t) return;
    const r = context(b), m = coverIn(c, r, 0, 0), all = !!o.all, hole = new Uint8Array(m.length); for (let i = 0; i < m.length; i++) hole[i] = m[i] > 3 ? 1 : 0;
    if (o.type === 'aware') { void fillRegion(t, r, m, all, 'Spot Healing Brush', { soft: 0.6 }); return; }
    const px = look(t, r, all), box = { x: b.x - r.x, y: b.y - r.y, w: b.w, h: b.h }, off = bestOffset(px, r.w, r.h, hole, box, Math.max(40, Math.max(b.w, b.h) * 1.8));
    if (!off) { void fillRegion(t, r, m, all, 'Spot Healing Brush'); return; }
    const src = new Uint8ClampedArray(px.length);
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) { const X = x + off.x, Y = y + off.y; if (X >= 0 && Y >= 0 && X < r.w && Y < r.h) { const k = (Y * r.w + X) * 4; src.set(px.subarray(k, k + 4), (y * r.w + x) * 4); } }
    if (o.type === 'prox') { putPixels(t, r, heal(px, src, m, r.w, r.h, 5), m, 'Spot Healing Brush'); return; }
    // Create Texture: a smooth surface with the grain of the neighbourhood on top
    const n = r.w * r.h, f = new Float32Array(n * 3), lo = new Float32Array(n * 3), out = px.slice();
    for (let i = 0; i < n; i++) for (let q = 0; q < 3; q++) f[i * 3 + q] = px[i * 4 + q];
    membrane(f, hole, r.w, r.h, 3);
    const g = src.slice(); for (let q = 0; q < 3; q++) { const p = new Uint8ClampedArray(n); for (let i = 0; i < n; i++) p[i] = g[i * 4 + q]; const s = gaussA(p, r.w, r.h, 3); for (let i = 0; i < n; i++) lo[i * 3 + q] = s[i]; }
    for (let i = 0; i < n; i++) if (hole[i]) { for (let q = 0; q < 3; q++) out[i * 4 + q] = f[i * 3 + q] + (src[i * 4 + 3] ? src[i * 4 + q] - lo[i * 3 + q] : 0); out[i * 4 + 3] = 255; }
    putPixels(t, r, out, m, 'Spot Healing Brush');
  }
}
/** Remove: brush over or circle an unwanted object and it is replaced by its surroundings. */
class Remove extends Region {
  protected id = 'remove'; protected what = 'Remove tool';
  protected wait() { return !ed.o(this.id).each; }
  protected run(c: Cover, b: Rect) {
    const o = ed.o(this.id), t = target(this.what); if (!t) return;
    const r = context(b, 1.1), m0 = coverIn(c, r, 0, 0), h = new Uint8Array(m0.length);
    for (let i = 0; i < h.length; i++) h[i] = m0[i] > 60 ? 1 : 0;
    // a closed loop means everything inside it
    fillHoles(h, r.w, r.h, Infinity);
    const m = dilate(Uint8ClampedArray.from(h, (v) => v * 255), r.w, r.h, 2);
    void fillRegion(t, r, m, !!o.all, 'Remove Tool', { soft: 0.8 });
  }
  leave() { this.commit(); }
}

/** Lasso-then-drag base for Patch and Content-Aware Move. */
abstract class Carry implements Tool {
  protected p: Pt[] = []; protected mode: SelMode = 'new'; protected a: Pt | null = null; protected d: Pt = { x: 0, y: 0 }; protected sel: Tiled | null = null;
  protected abstract id: string;
  cursor(e: Ev | null) { return this.a || (e && inSel(e) && !e.shift && !e.alt) ? 'move' : this.id === 'patch' ? 'patch' : 'lasso'; }
  down(e: Ev) { if (inSel(e) && !e.shift && !e.alt && ed.o(this.id).mode === 'new') { if (!target(this.id === 'patch' ? 'Patch tool' : 'Content-Aware Move tool')) return; this.a = e; this.d = { x: 0, y: 0 }; this.sel = ed.s.sel; return; } this.mode = modeOf(e, ed.o(this.id) as { mode: SelMode }); this.p = [e]; }
  drag(e: Ev) { if (this.a) { let dx = Math.round(e.x - this.a.x), dy = Math.round(e.y - this.a.y); if (e.shift) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; } this.d = { x: dx, y: dy }; this.moved(); return; } if (this.p.length) this.p.push({ x: e.x, y: e.y }); }
  up() {
    if (this.a) { this.a = null; const { x, y } = this.d; ed.view!.r.over.clear(); ed.view!.damage('all'); if (x || y) this.drop(x, y); else ed.revert(); return; }
    const p = this.p; this.p = [];
    if (p.length > 3) applySel(pathMask([polySub(p, true)], canvasRect(ed.doc), true, 'nonzero'), this.mode, this.id === 'patch' ? 'Patch Selection' : 'Lasso'); else if (p.length && this.mode === 'new' && ed.s.sel) ed.commit('Deselect', { sel: null });
  }
  protected abstract moved(): void;
  protected abstract drop(dx: number, dy: number): void;
  cancel() { this.a = null; this.p = []; ed.revert(); }
  busy() { return !!this.a; }
  draw(g: Ov) { if (this.p.length) g.march(this.p, false); }
}
const shiftRead = (t: Target, r: Rect, dx: number, dy: number, all: boolean): Buf => look(t, { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h }, all);
class Patch extends Carry {
  protected id = 'patch';
  /** Live view: the area being repaired shows what it would be repaired with. */
  protected moved() {
    const t = target('Patch tool', true), s = this.sel; if (!t || !s) return;
    const o = ed.o(this.id), b = s.bounds()!, dest = o.dir === 'dest', q = dest ? { x: b.x + this.d.x, y: b.y + this.d.y, w: b.w, h: b.h } : b, r = inter(q, canvasRect(ed.doc)); if (!r) return;
    const px = shiftRead(t, r, dest ? -this.d.x : this.d.x, dest ? -this.d.y : this.d.y, false), m = s.read(r.x - (dest ? this.d.x : 0), r.y - (dest ? this.d.y : 0), r.w, r.h), d = t.base.read(r.x - t.ox, r.y - t.oy, r.w, r.h);
    for (let i = 0; i < m.length; i++) { const k = m[i] / 255; if (!k) continue; if (t.ch === 1) d[i] += (px[i * 4] - d[i]) * k; else for (let c = 0; c < 4; c++) d[i * 4 + c] += (px[i * 4 + c] - d[i * 4 + c]) * k; }
    ed.live({ ...t.put(t.base.with(r.x - t.ox, r.y - t.oy, r.w, r.h, d)), sel: dest ? s.shifted(this.d.x, this.d.y) : s });
  }
  protected drop(dx: number, dy: number) {
    const s = this.sel!, o = ed.o(this.id); ed.revert();
    const t = target('Patch tool'); if (!t) return;
    const dest = o.dir === 'dest' && o.how === 'normal', b0 = s.bounds()!, b = dest ? { ...b0, x: b0.x + dx, y: b0.y + dy } : b0, r = inter(grow(b, 14), canvasRect(ed.doc)); if (!r) return;
    const m = s.read(r.x - (dest ? dx : 0), r.y - (dest ? dy : 0), r.w, r.h), sel = dest ? s.shifted(dx, dy) : s;
    if (o.how === 'aware') { // the dragged spot says where texture may come from
      const R = inter(outset(union(grow(b0, 30), grow({ ...b0, x: b0.x + dx, y: b0.y + dy }, Math.max(20, Math.max(b0.w, b0.h) * (0.9 - o.structure * 0.1)))) ?? b0), canvasRect(ed.doc))!, k = s.read(R.x, R.y, R.w, R.h), near = dilate(s.read(R.x - dx, R.y - dy, R.w, R.h), R.w, R.h, Math.max(12, Math.max(b0.w, b0.h) * (1 - o.structure * 0.11))), allow = Uint8Array.from(near, (v) => (v > 127 ? 1 : 0));
      ed.live({ sel: null }); void fillRegion(t, R, dilate(k, R.w, R.h, 1), !!o.all, 'Patch Tool', { allow, soft: 0.7 }).then(() => ed.tweak({ sel })); return;
    }
    const px = look(t, r, false), src = shiftRead(t, r, dest ? -dx : dx, dest ? -dy : dy, false);
    if (o.trans) { // keep only the source's own detail, not its flat areas
      const n = r.w * r.h; let mean = [0, 0, 0], c = 0; for (let i = 0; i < n; i++) if (m[i] > 127) { c++; for (let q = 0; q < 3; q++) mean[q] += src[i * 4 + q]; } mean = mean.map((v) => v / Math.max(1, c));
      for (let i = 0; i < n; i++) { let e = 0; for (let q = 0; q < 3; q++) e = Math.max(e, Math.abs(src[i * 4 + q] - mean[q])); const k = Math.min(1, e / 60); for (let q = 0; q < 3; q++) src[i * 4 + q] = px[i * 4 + q] + (src[i * 4 + q] - px[i * 4 + q]) * k; }
    }
    const f = o.trans ? src : heal(px, src, m, r.w, r.h, o.diffusion);
    ed.live({ sel: null }); putPixels(t, r, f, m, null); ed.commit('Patch Tool', { sel });
  }
  /** Fill the selection with a healed pattern. */
  static pattern() { const s = ed.s.sel, t = target('Patch tool'), p = getPattern(ed.o('patch').pattern); if (!s || !t || !p) { if (!s) ed.say('Draw a selection first.', 'warn'); return; } const r = inter(grow(s.bounds()!, 14), canvasRect(ed.doc))!, src = new Uint8ClampedArray(r.w * r.h * 4); for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) { const k = (((y + r.y) % p.h) * p.w + ((x + r.x) % p.w)) * 4; src.set(p.px.subarray(k, k + 4), (y * r.w + x) * 4); } const m = s.read(r.x, r.y, r.w, r.h); putPixels(t, r, heal(look(t, r, false), src, m, r.w, r.h, ed.o('patch').diffusion), m, 'Patch Tool'); }
}
class ContentMove extends Carry {
  protected id = 'contentMove';
  protected moved() {
    const s = this.sel!, t = target('Content-Aware Move tool', true); if (!t) return;
    const b = s.bounds()!, r = inter({ ...b, x: b.x + this.d.x, y: b.y + this.d.y }, canvasRect(ed.doc)); if (!r) return;
    const px = shiftRead(t, r, -this.d.x, -this.d.y, false), m = s.read(r.x - this.d.x, r.y - this.d.y, r.w, r.h), d = t.base.read(r.x - t.ox, r.y - t.oy, r.w, r.h);
    for (let i = 0; i < m.length; i++) { const k = m[i] / 255; if (k) for (let c = 0; c < t.ch; c++) d[i * t.ch + c] += (px[i * 4 + c] - d[i * t.ch + c]) * k; }
    ed.live({ ...t.put(t.base.with(r.x - t.ox, r.y - t.oy, r.w, r.h, d)), sel: s.shifted(this.d.x, this.d.y) });
  }
  protected drop(dx: number, dy: number) {
    const s = this.sel!, o = ed.o(this.id); ed.revert();
    const t = target('Content-Aware Move tool'); if (!t) return;
    const all = !!o.all, c = canvasRect(ed.doc), b = s.bounds()!, soft = 9 - o.structure, moved = s.shifted(dx, dy);
    void ed.work('Moving and filling...', async (step) => {
      const obj = readObj(t, grow(b, 14), all); let base = t.base;
      const write = (r: Rect, px: Buf, w: Buf) => { const d = base.read(r.x - t.ox, r.y - t.oy, r.w, r.h); for (let i = 0; i < w.length; i++) { const k = w[i] / 255; if (!k) continue; for (let q = 0; q < Math.min(3, t.ch); q++) d[i * t.ch + q] += (px[i * 4 + q] - d[i * t.ch + q]) * k; if (t.ch === 4 && !t.lockAlpha) d[i * 4 + 3] = Math.max(d[i * 4 + 3], px[i * 4 + 3] * k); } base = base.with(r.x - t.ox, r.y - t.oy, r.w, r.h, d); };
      if (o.how === 'move') { // close the gap it leaves
        const r = context(b), m = dilate(s.read(r.x, r.y, r.w, r.h), r.w, r.h, 3), hole = Uint8Array.from(m, (v) => (v > 3 ? 1 : 0)), f = await inpaint(look({ ...t, base }, r, all && t.ch === 4), hole, r.w, r.h, { step: (p) => step(p) });
        write(r, f, gaussA(m, r.w, r.h, 0.8));
      }
      // set the object into its new place; a loose structure setting lets the edges melt in
      const r = inter(grow({ ...b, x: b.x + dx, y: b.y + dy }, 12 + soft), c);
      if (r) {
        const m = moved.read(r.x, r.y, r.w, r.h), wide = dilate(m, r.w, r.h, soft), px = look({ ...t, base }, r, false), src = new Uint8ClampedArray(px.length);
        for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) { const X = x + r.x - dx - obj.r.x, Y = y + r.y - dy - obj.r.y; if (X >= 0 && Y >= 0 && X < obj.r.w && Y < obj.r.h) { const k = (Y * obj.r.w + X) * 4; src.set(obj.d.subarray(k, k + 4), (y * r.w + x) * 4); } }
        const healed = heal(px, src, wide, r.w, r.h, 5), k = o.color / 10, mix = src.slice(); for (let i = 0; i < mix.length; i++) mix[i] = src[i] + (healed[i] - src[i]) * k;
        const edge = gaussA(wide, r.w, r.h, Math.max(0.6, soft / 2.5)); for (let i = 0; i < edge.length; i++) edge[i] = Math.max(m[i], Math.min(edge[i], wide[i]));
        write(r, mix, edge);
      }
      const sel = combine(moved, pathMask([rectSub(0, 0, c.w, c.h)], c, false), 'int');
      ed.live({ sel: null }); ed.commit('Content-Aware Move', { ...t.put(base), sel });
    });
  }
}
const readObj = (t: Target, r0: Rect, all: boolean): { r: Rect; d: Buf } => { const r = inter(r0, canvasRect(ed.doc))!; return { r, d: look(t, r, all) }; };
class RedEye implements Tool {
  private a: Ev | null = null; private b: Ev | null = null;
  cursor() { return 'redEye'; }
  down(e: Ev) { this.a = this.b = e; }
  drag(e: Ev) { this.b = e; }
  up(e: Ev) {
    const a = this.a; this.a = this.b = null; if (!a) return;
    const t = target('Red Eye tool'); if (!t) return;
    if (t.kind !== 'pixels') { ed.say('The Red Eye tool works on the pixels of a layer.', 'warn'); return; }
    const o = ed.o('redEye'), big = Math.hypot(e.x - a.x, e.y - a.y) * ed.view!.z > 6, R = Math.max(24, Math.min(ed.doc.w, ed.doc.h) * 0.05), r = inter(outset(big ? rectOf(a.x, a.y, e.x, e.y) : { x: a.x - R, y: a.y - R, w: 2 * R, h: 2 * R }), canvasRect(ed.doc)); if (!r) return;
    const f = redEye(look(t, r, false), r.w, r.h, big ? r.w / 2 : a.x - r.x, big ? r.h / 2 : a.y - r.y, o.pupil, o.darken);
    if (!f) { ed.say('No red pupil was found there. Click on the red part of the eye, or drag a box around it.', 'warn'); return; }
    putPixels(t, r, f, null, 'Red Eye Tool');
  }
  cancel() { this.a = this.b = null; }
  draw(g: Ov) { if (this.a && this.b && Math.hypot(this.b.sx - this.a.sx, this.b.sy - this.a.sy) > 6) g.march(rectSub(...(Object.values(rectOf(this.a.x, this.a.y, this.b.x, this.b.y)) as [number, number, number, number])).pts, true); }
}
const P: ToolDef['ws'] = ['pixel'], LV = (id: string, label: string, def: number, min: number, max: number): Field => ({ k: 'num', id, label, def, min, max });
export const RETOUCH: ToolDef[] = [
  { id: 'spotHeal', name: 'Spot Healing Brush Tool', icon: 'spotHeal', key: 'J', ws: P, slot: 'heal', make: () => new SpotHeal(), brush: { size: 30, hard: 60, spacing: 12 }, help: 'Paint over a blemish. It is replaced with matching texture from around it.', opts: [F_BRUSH, { k: 'icons', id: 'type', label: 'Type', def: 'aware', items: [['aware', 'Content-Aware', 'remove'], ['texture', 'Create Texture', 'dither'], ['prox', 'Proximity Match', 'reference']] }, SAMPLE_ALL, F_PSIZE] },
  { id: 'remove', name: 'Remove Tool', icon: 'remove', key: 'J', ws: P, slot: 'heal', make: () => new Remove(), brush: { size: 60, hard: 100, spacing: 12 }, help: 'Brush over or circle something unwanted. It is filled from the rest of the picture, on this computer, without generative AI.', opts: [F_BRUSH, SAMPLE_ALL, { k: 'bool', id: 'each', label: 'Remove After Each Stroke', def: true }, { k: 'btn', label: 'Remove', run: () => ed.get('remove')?.commit?.(), off: () => !ed.get('remove')?.busy?.() }, F_PSIZE] },
  { id: 'heal', name: 'Healing Brush Tool', icon: 'heal', key: 'J', ws: P, slot: 'heal', make: () => new Healing(), brush: { size: 40, hard: 70, spacing: 12 }, help: 'Alt-click to set the source, then paint. Texture is copied and its light is matched on release.', opts: [F_BRUSH, F_MODE, { k: 'sel', id: 'source', label: 'Source', def: 'sampled', items: [['sampled', 'Sampled'], ['pattern', 'Pattern']], w: 84 }, F_PATTERN, { k: 'bool', id: 'aligned', label: 'Aligned', def: true }, { k: 'sel', id: 'from', label: 'Sample', def: 'current', items: [['current', 'Current Layer'], ['below', 'Current & Below'], ['all', 'All Layers']], w: 116 }, DIFF, F_PSIZE] },
  { id: 'patch', name: 'Patch Tool', icon: 'patch', key: 'J', ws: P, slot: 'heal', make: () => new Patch(), help: 'Draw around a flaw, then drag the selection over clean texture.', opts: [SEL_MODE, { k: 'sel', id: 'how', label: 'Patch', def: 'normal', items: [['normal', 'Normal'], ['aware', 'Content-Aware']], w: 108 }, { k: 'sel', id: 'dir', label: '', def: 'source', items: [['source', 'Source'], ['dest', 'Destination']], w: 92 }, { k: 'bool', id: 'trans', label: 'Transparent', def: false }, DIFF, LV('structure', 'Structure', 4, 1, 7), SAMPLE_ALL, SEP, F_PATTERN, { k: 'btn', label: 'Use Pattern', run: () => Patch.pattern(), off: () => !ed.cur?.state.sel }] },
  { id: 'contentMove', name: 'Content-Aware Move Tool', icon: 'contentMove', key: 'J', ws: P, slot: 'heal', make: () => new ContentMove(), help: 'Draw around something and drag it. The gap it leaves is filled in.', opts: [SEL_MODE, { k: 'sel', id: 'how', label: 'Mode', def: 'move', items: [['move', 'Move'], ['extend', 'Extend']], w: 80 }, LV('structure', 'Structure', 4, 1, 7), LV('color', 'Color', 0, 0, 10), SAMPLE_ALL] },
  { id: 'redEye', name: 'Red Eye Tool', icon: 'redEye', key: 'J', ws: P, slot: 'heal', make: () => new RedEye(), help: 'Click a red pupil, or drag a box around the eye.', opts: [{ k: 'num', id: 'pupil', label: 'Pupil Size', def: 50, min: 1, max: 100, unit: '%' }, { k: 'num', id: 'darken', label: 'Darken Amount', def: 50, min: 1, max: 100, unit: '%' }] },
];
export { F_FLOW };
