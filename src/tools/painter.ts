/** Stroke machinery shared by every tool that works with a brush tip. */
import { Cover, Smoother, Stroker, eachPixel, finishCover, type Brush, type Dab } from '../engine/brush';
import { blendInto, type BlendMode, type PaintBlend } from '../engine/blend';
import type { RGBA } from '../engine/color';
import { fxReach, hasFx } from '../engine/fx';
import { grow, inter, outset, type Pt, type Rect } from '../engine/geom';
import { TS, Tiled, tkx, tky, type Buf } from '../engine/tiles';
import { canvasRect } from '../model/doc';
import { ed } from '../model/editor';
import type { Ev, Field, Ov, Tool } from './api';
import { drawTip, gray, target, type Target } from './common';

export const PAINT_MODES: readonly (readonly [string, string] | null)[] = [['normal', 'Normal'], ['dissolve', 'Dissolve'], ['behind', 'Behind'], ['clear', 'Clear'], null, ['darken', 'Darken'], ['multiply', 'Multiply'], ['colorBurn', 'Color Burn'], ['linearBurn', 'Linear Burn'], ['darkerColor', 'Darker Color'], null, ['lighten', 'Lighten'], ['screen', 'Screen'], ['colorDodge', 'Color Dodge'], ['linearDodge', 'Linear Dodge (Add)'], ['lighterColor', 'Lighter Color'], null, ['overlay', 'Overlay'], ['softLight', 'Soft Light'], ['hardLight', 'Hard Light'], ['vividLight', 'Vivid Light'], ['linearLight', 'Linear Light'], ['pinLight', 'Pin Light'], ['hardMix', 'Hard Mix'], null, ['difference', 'Difference'], ['exclusion', 'Exclusion'], ['subtract', 'Subtract'], ['divide', 'Divide'], null, ['hue', 'Hue'], ['saturation', 'Saturation'], ['color', 'Color'], ['luminosity', 'Luminosity']];
export const F_BRUSH: Field = { k: 'ui', ui: 'brush' };
export const F_MODE: Field = { k: 'sel', id: 'blend', label: 'Mode', def: 'normal', items: PAINT_MODES, w: 112 };
export const F_OP: Field = { k: 'num', id: 'opacity', label: 'Opacity', def: 100, min: 1, max: 100, unit: '%' };
export const F_FLOW: Field = { k: 'num', id: 'flow', label: 'Flow', def: 100, min: 1, max: 100, unit: '%' };
export const F_SMOOTH: Field = { k: 'num', id: 'smooth', label: 'Smoothing', def: 10, min: 0, max: 100, unit: '%' };
const flag = (id: string, tip: string, icon: string): Field => ({ k: 'icons', id, def: '', items: [['1', tip, icon]] });
export const F_POP = flag('pOp', 'Pen pressure controls opacity', 'pressureOp'), F_PSIZE = flag('pSize', 'Pen pressure controls size', 'pressureSize'), F_AIR = flag('air', 'Airbrush: paint keeps building up while the button is held', 'airbrush');
export const F_SYM: Field = { k: 'sel', id: 'sym', label: 'Symmetry', def: 'off', w: 104, items: [['off', 'Off'], null, ['v', 'Vertical'], ['h', 'Horizontal'], ['dual', 'Dual Axis'], ['diag', 'Diagonal'], ['radial', 'Radial'], ['mandala', 'Mandala']] };
export const F_SYMN: Field = { k: 'num', id: 'symN', label: 'Segments', def: 6, min: 2, max: 32 };

/** Where a stroke started from and what has been painted so far. */
export abstract class Painter implements Tool {
  protected t: Target | null = null;
  protected cov: Cover | null = null;
  protected st: Stroker | null = null;
  protected sm = new Smoother(0);
  protected work: Tiled = Tiled.CLEAR;
  protected sel: Tiled | null = null;
  /** Canvas area in plane coordinates. */
  protected clip: Rect = { x: 0, y: 0, w: 1, h: 1 };
  protected at: Ev | null = null;
  protected start: Ev | null = null;
  private line: Pt | null = null; private lineOf: string | null = null; private axis: 'x' | 'y' | null = null; private grow = 0;
  abstract readonly id: string;
  abstract readonly what: string;
  abstract readonly label: string;
  protected aliased = false;

  brush(): Brush { return ed.brush(this.id); }
  o() { return ed.o(this.id); }
  /** Last chance to refuse, or to set up a source. */
  protected prep(_e: Ev): boolean { return true; }
  protected opts(): { flow: number; opacity: number } { const o = this.o(); return { flow: (o.flow ?? 100) / 100, opacity: (o.opacity ?? 100) / 100 }; }
  protected target(): Target | null { return target(this.what); }
  protected spacing(b: Brush): Brush { return b; }
  down(e: Ev): void {
    this.at = e;
    if (e.btn !== 0 || !this.prep(e)) return;
    const t = this.target();
    if (!t) return;
    const o = this.o(), b = this.spacing(this.brush()), c = canvasRect(ed.doc), l = t.layer;
    this.t = t; this.work = t.base; this.sel = t.kind === 'quick' ? null : ed.s.sel; this.clip = { x: c.x - t.ox, y: c.y - t.oy, w: c.w, h: c.h };
    this.grow = l && hasFx(l.fx) ? fxReach(l.fx) + 2 : l?.kind === 'raster' && l.develop ? 40 : 0;
    this.cov = new Cover(b, this.clip, { aliased: this.aliased, colored: Stroker.colored(b) });
    this.st = new Stroker(b, { ...this.opts(), fg: ed.fg, bg: ed.bg, seed: (e.t * 1000) | 0, aliased: this.aliased, pressSize: !!o.pSize || (e.pen && b.shape.on && b.shape.size === 'pressure'), pressOp: !!o.pOp }, (d) => this.fan(d));
    this.sm = new Smoother(o.smooth ?? 0); this.start = e; this.axis = null;
    this.begin(e);
    // Shift-click joins this stroke to the end of the last one
    if (e.shift && this.line && this.lineOf === ed.doc.id) this.st.move(this.line.x - t.ox, this.line.y - t.oy, e.p, e.tilt);
    this.feed(e); this.flush();
  }
  protected begin(_e: Ev): void { /* sources, snapshots */ }
  private feed(e: Ev): void { const t = this.t!, q = this.sm.next(e.x, e.y); this.st!.move(q.x - t.ox, q.y - t.oy, e.p, e.tilt); }
  drag(e: Ev): void {
    this.at = e;
    if (!this.st) return;
    let q = e;
    if (e.shift && this.start && (this.axis || Math.hypot(e.sx - this.start.sx, e.sy - this.start.sy) > 4)) { this.axis ??= Math.abs(e.x - this.start.x) > Math.abs(e.y - this.start.y) ? 'x' : 'y'; q = { ...e, x: this.axis === 'x' ? e.x : this.start.x, y: this.axis === 'y' ? e.y : this.start.y }; }
    this.feed(q); this.flush();
  }
  pulse(): void { if (this.st && (this.o().air || this.brush().build)) { this.st.hold(); this.flush(); } }
  up(_e: Ev): void {
    if (!this.st || !this.t) return;
    for (const q of this.sm.tail()) this.st.move(q.x - this.t.ox, q.y - this.t.oy, 1);
    this.st.end(); this.flush();
    this.line = { x: this.sm.next(this.at!.x, this.at!.y).x, y: this.at!.y }; this.lineOf = ed.doc.id;
    if (this.at) this.line = { x: this.at.x, y: this.at.y };
    this.end(); this.st = null; this.t = null; this.cov = null;
  }
  protected end(): void { ed.commit(this.label); }
  hover(e: Ev): void { this.at = e; }
  cancel(): void { this.st = null; this.t = null; this.cov = null; ed.revert(); }
  busy(): boolean { return !!this.st; }
  cursor(): string { return 'none'; }
  leave(): void { this.at = null; }
  draw(g: Ov): void { this.axes(g); drawTip(g, this.brush(), ed.view?.pointer ?? this.at); }

  /* ---- symmetry ---- */
  private axes(g: Ov): void {
    const k = this.o().sym as string | undefined;
    if (!k || k === 'off' || !ed.cur) return;
    const d = ed.doc, cx = d.w / 2, cy = d.h / 2, R = d.w + d.h, s = { stroke: g.tok('--ov-guide') }, at = (a: number) => g.line({ x: cx - R * Math.cos(a), y: cy - R * Math.sin(a) }, { x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) }, s);
    if (k === 'v' || k === 'dual') g.line({ x: cx, y: 0 }, { x: cx, y: d.h }, s);
    if (k === 'h' || k === 'dual') g.line({ x: 0, y: cy }, { x: d.w, y: cy }, s);
    if (k === 'diag') { at(Math.PI / 4); at(-Math.PI / 4); }
    if (k === 'radial' || k === 'mandala') { const n = this.o().symN ?? 6; for (let i = 0; i < n; i++) { const a = (i * 2 * Math.PI) / n - Math.PI / 2; g.line({ x: cx, y: cy }, { x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) }, s); } }
  }
  private fan(d: Dab): void {
    const k = this.o().sym as string | undefined;
    this.dab(d);
    if (!k || k === 'off') return;
    const c = this.clip, cx = c.x + c.w / 2, cy = c.y + c.h / 2, mx = (q: Dab): Dab => ({ ...q, x: 2 * cx - q.x, ang: Math.PI - q.ang, fy: -q.fy }), my = (q: Dab): Dab => ({ ...q, y: 2 * cy - q.y, ang: -q.ang, fy: -q.fy });
    if (k === 'v') this.dab(mx(d)); else if (k === 'h') this.dab(my(d)); else if (k === 'dual') { this.dab(mx(d)); this.dab(my(d)); this.dab(mx(my(d))); }
    else if (k === 'diag') { const u = d.x - cx, v = d.y - cy; this.dab({ ...d, x: cx + v, y: cy + u, ang: Math.PI / 2 - d.ang, fy: -d.fy }); this.dab({ ...d, x: cx - v, y: cy - u, ang: -Math.PI / 2 - d.ang, fy: -d.fy }); this.dab({ ...d, x: cx - u, y: cy - v, ang: d.ang + Math.PI }); }
    else { const n = this.o().symN ?? 6; for (let i = 0; i < n; i++) { const a = (i * 2 * Math.PI) / n, s = Math.sin(a), q = Math.cos(a), u = d.x - cx, v = d.y - cy; if (i) this.dab({ ...d, x: cx + u * q - v * s, y: cy + u * s + v * q, ang: d.ang + a }); if (k === 'mandala') this.dab({ ...d, x: cx - u * q - v * s, y: cy - u * s + v * q, ang: Math.PI - d.ang + a, fy: -d.fy }); } }
  }
  /** Default: add to the coverage of this stroke. */
  protected dab(d: Dab): void { this.cov!.add(d); }

  /* ---- laying down ---- */
  /** What a stroke paints: a flat colour, or pixels for an area given in document coordinates. */
  protected color(): RGBA { return ed.fg; }
  protected source(_x: number, _y: number, _w: number, _h: number): Buf | null { return null; }
  protected mode(): PaintBlend { return (this.o().blend ?? 'normal') as PaintBlend; }
  protected flush(): void {
    const t = this.t!, cov = this.cov!, e = this.work.edit(), rects: Rect[] = [], b = cov.b;
    for (const [k, r] of cov.touch) {
      const c = cov.t.get(k);
      if (!c) continue;
      const X = tkx(k) * TS + r.x, Y = tky(k) * TS + r.y, d = t.base.read(X, Y, r.w, r.h), m = new Float32Array(r.w * r.h), s = this.sel?.read(X + t.ox, Y + t.oy, r.w, r.h), col = cov.rgb.get(k);
      for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) { const v = c[(y + r.y) * TS + x + r.x]; if (v) m[y * r.w + x] = finishCover(b, v, X + x, Y + y) * (s ? s[y * r.w + x] / 255 : 1); }
      this.lay(d, m, X + t.ox, Y + t.oy, r.w, r.h, col ? (i) => { const q = ((Math.floor(i / r.w) + r.y) * TS + (i % r.w) + r.x) * 3; return [col[q], col[q + 1], col[q + 2]]; } : null);
      e.write(X, Y, r.w, r.h, d);
      rects.push({ x: X + t.ox, y: Y + t.oy, w: r.w, h: r.h });
    }
    cov.touch.clear();
    if (!rects.length) return;
    this.work = e.flush();
    this.show(rects);
  }
  protected show(rects: Rect[]): void { const g = this.grow; ed.live(this.t!.put(this.work), g ? rects.map((r) => outset(grow(r, g))) : rects); }
  /** Blend paint into d (the untouched original) by weight m. */
  protected lay(d: Buf, m: Float32Array, x: number, y: number, w: number, h: number, tint: ((i: number) => readonly number[]) | null): void {
    const t = this.t!, src = this.source(x, y, w, h);
    if (t.ch === 1) {
      const g = gray(this.color());
      for (let i = 0; i < m.length; i++) { const k = m[i]; if (!k) continue; let v = g, a = k; if (src) { v = 0.299 * src[i * 4] + 0.587 * src[i * 4 + 1] + 0.114 * src[i * 4 + 2]; a *= src[i * 4 + 3] / 255; } else if (tint) { const q = tint(i); v = 0.299 * q[0] + 0.587 * q[1] + 0.114 * q[2]; } d[i] = d[i] + (v - d[i]) * a; }
      return;
    }
    layColor(d, m, src, tint, this.color(), this.mode(), t.lockAlpha, x, y, w);
  }
}
/** Blend a colour, per-pixel tint or image into straight-alpha pixels with float weights. */
export function layColor(d: Buf, m: Float32Array, src: Buf | null, tint: ((i: number) => readonly number[]) | null, c: RGBA, mode: PaintBlend, lock: boolean, x: number, y: number, w: number): void {
  if (mode === 'clear') { if (!lock) for (let i = 0; i < m.length; i++) if (m[i]) d[i * 4 + 3] = d[i * 4 + 3] * (1 - m[i] * (src ? src[i * 4 + 3] / 255 : 1)); return; }
  if (mode === 'normal' || mode === 'behind') {
    const behind = mode === 'behind';
    if (behind && lock) return;
    for (let i = 0, k = 0; i < m.length; i++, k += 4) {
      let a = m[i];
      if (!a) continue;
      let r = c.r, g = c.g, b = c.b;
      if (src) { a *= src[k + 3] / 255; if (!a) continue; r = src[k]; g = src[k + 1]; b = src[k + 2]; } else if (tint) { const q = tint(i); r = q[0]; g = q[1]; b = q[2]; }
      const A = d[k + 3] / 255;
      if (behind) { const o = A + a * (1 - A); if (!o) continue; const f = (a * (1 - A)) / o; d[k] += (r - d[k]) * f; d[k + 1] += (g - d[k + 1]) * f; d[k + 2] += (b - d[k + 2]) * f; d[k + 3] = o * 255; continue; }
      if (lock || A === 1) { if (!A) continue; d[k] += (r - d[k]) * a; d[k + 1] += (g - d[k + 1]) * a; d[k + 2] += (b - d[k + 2]) * a; continue; }
      const o = a + A * (1 - a), f = a / o;
      d[k] += (r - d[k]) * f; d[k + 1] += (g - d[k + 1]) * f; d[k + 2] += (b - d[k + 2]) * f; d[k + 3] = o * 255;
    }
    return;
  }
  const s = src ? src.slice() : new Uint8ClampedArray(m.length * 4);
  for (let i = 0, k = 0; i < m.length; i++, k += 4) { if (!m[i]) { s[k + 3] = 0; continue; } if (src) { s[k + 3] = src[k + 3] * m[i]; continue; } const q = tint?.(i); s[k] = q ? q[0] : c.r; s[k + 1] = q ? q[1] : c.g; s[k + 2] = q ? q[2] : c.b; s[k + 3] = m[i] * 255 + 0.5; }
  blendInto(d, s, { mode: mode as BlendMode, atop: lock, x, y, w });
}

/** Tools that change pixels a little with every dab: focus, smudge, mixer. */
export abstract class Rubber extends Painter {
  /** Extra pixels read around each dab. */
  protected margin = 0;
  protected spacing(b: Brush): Brush { return { ...b, spacing: Math.min(b.spacing || 10, b.size > 60 ? 9 : 14) }; }
  private e: ReturnType<Tiled['edit']> | null = null;
  private box: Rect | null = null;
  protected dab(d: Dab): void {
    const r = this.cov!, b = r.b, m = this.margin, half = b.tip === 'round' ? d.d / 2 + 1 : d.d * 0.71 + 1;
    const R = inter(outset({ x: d.x - half, y: d.y - half, w: 2 * half, h: 2 * half }), this.clip);
    this.moved(d);
    if (!R) return;
    this.e ??= this.work.edit();
    const X = R.x - m, Y = R.y - m, W = R.w + 2 * m, H = R.h + 2 * m, d0 = this.e.read(X, Y, W, H), a = new Float32Array(R.w * R.h);
    eachPixel(b, d, R, false, (y, x0, x1, q) => { for (let x = x0; x < x1; x++) a[(y - R.y) * R.w + x - R.x] = q[x - x0] * d.op * d.fl; });
    const s = this.sel?.read(R.x + this.t!.ox, R.y + this.t!.oy, R.w, R.h);
    if (s) for (let i = 0; i < a.length; i++) a[i] *= s[i] / 255;
    const o = this.rub(d0, X, Y, W, H, a, R, d);
    this.e.write(R.x, R.y, R.w, R.h, o);
    const q = { x: R.x + this.t!.ox, y: R.y + this.t!.oy, w: R.w, h: R.h }, p = this.box;
    this.box = p ? { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), w: Math.max(p.x + p.w, q.x + q.w) - Math.min(p.x, q.x), h: Math.max(p.y + p.h, q.y + q.h) - Math.min(p.y, q.y) } : q;
  }
  protected moved(_d: Dab): void { /* position bookkeeping, even off canvas */ }
  /** Return the new contents of R. d0 covers R plus the margin. */
  protected abstract rub(d0: Buf, X: number, Y: number, W: number, H: number, a: Float32Array, R: Rect, d: Dab): Buf;
  protected flush(): void { if (!this.e || !this.box) return; this.work = this.e.flush(); this.e = null; const b = this.box; this.box = null; this.show([b]); }
  cancel(): void { this.e = null; this.box = null; super.cancel(); }
}
/** Tinted picture of a stroke that has not been applied yet. */
export class CoverView {
  private cv = new Map<number, OffscreenCanvas>();
  constructor(private rgb: readonly [number, number, number], private a: number) {}
  update(c: Cover): void {
    for (const [k, r] of c.touch) {
      let v = this.cv.get(k); if (!v) this.cv.set(k, (v = new OffscreenCanvas(TS, TS)));
      const x = v.getContext('2d')!, d = x.createImageData(r.w, r.h), t = c.t.get(k); if (!t) continue;
      for (let j = 0; j < r.h; j++) for (let i = 0; i < r.w; i++) { const q = (j * r.w + i) * 4; d.data[q] = this.rgb[0]; d.data[q + 1] = this.rgb[1]; d.data[q + 2] = this.rgb[2]; d.data[q + 3] = t[(j + r.y) * TS + i + r.x] * 255; }
      x.putImageData(d, r.x, r.y);
    }
    c.touch.clear();
  }
  clear(): void { this.cv.clear(); }
  draw(g: Ov, ox = 0, oy = 0): void { const { c } = g, m = c.getTransform(); c.save(); c.globalAlpha = this.a; c.setTransform(m.multiply(g.m)); c.imageSmoothingEnabled = g.z < 1; for (const [k, v] of this.cv) c.drawImage(v, tkx(k) * TS + ox, tky(k) * TS + oy); c.restore(); }
}
