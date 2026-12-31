/**
 * Draws the open document into a canvas at any zoom and rotation.
 *
 * Composited 256 px tiles are cached per zoom level. A change only recomputes the part of the tiles it touches.
 * When a lot has to be redone at once (a slider over a large photo, say) a coarser level is computed first so the
 * picture keeps up with the hand, then the sharp tiles replace it over the next frames.
 */
import type { Doc, Id, Layer } from '../model/types';
import { compose, type Override, type Rc } from './composite';
import { boundsOf, corners, inter, matInv, matPt, outset, union, type Mat, type Rect } from './geom';
import { TS, tkey, tkx, tky, type Buf } from './tiles';

interface Tile { d: Buf; img: ImageData; dirty: Rect | null; v: number; last: Rect | null; used: number }
interface Stage { tx: number; ty: number; nx: number; ny: number; cv: OffscreenCanvas; cx: OffscreenCanvasRenderingContext2D; seen: Map<number, number> }
export interface Frame { w: number; h: number; /** document to device pixels */ m: Mat; /** device pixels per document pixel */ z: number; /** supersample past 100% */ vector: boolean; /** visible area, or null for an endless pasteboard */ clip: Rect | null; budget: number }

export class Renderer {
  doc: Doc | null = null;
  over: Map<Id, Override> = new Map();
  hide: Set<Id> = new Set();
  wire: string | undefined;
  /** Display-only change to the finished pixels (channel view, overlays). */
  post: ((d: Buf, L: number, x: number, y: number, w: number, h: number) => void) | null = null;
  /** Show only these layers (Alt-click on the eye). */
  solo: readonly Layer[] | null = null;
  private levels = new Map<number, Map<number, Tile>>();
  private stages = new Map<number, Stage>();
  private cost = 4;
  private tick = 0;

  clear(): void { this.levels.clear(); for (const s of this.stages.values()) s.seen.clear(); }
  invalidate(r: Rect | 'all'): void {
    if (r === 'all') { for (const m of this.levels.values()) for (const t of m.values()) t.dirty = { x: -1e9, y: -1e9, w: 2e9, h: 2e9 }; return; }
    for (const [L, m] of this.levels) {
      const k = Math.pow(2, -L), a = outset({ x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k }), b = L ? { x: a.x - 1, y: a.y - 1, w: a.w + 2, h: a.h + 2 } : a;
      for (const [key, t] of m) { const x = tkx(key) * TS, y = tky(key) * TS; if (b.x < x + TS && b.x + b.w > x && b.y < y + TS && b.y + b.h > y) t.dirty = union(t.dirty, b); }
    }
  }
  private rc(L: number): Rc { return { doc: this.doc!, L, over: this.over.size ? this.over : undefined, hide: this.hide.size ? this.hide : undefined, wire: this.wire }; }
  private make(L: number, key: number): void {
    let m = this.levels.get(L);
    if (!m) this.levels.set(L, (m = new Map()));
    const x = tkx(key) * TS, y = tky(key) * TS, t = m.get(key), full = { x, y, w: TS, h: TS }, t0 = performance.now();
    const r = t ? inter(t.dirty, full) : full;
    if (t && !r) { t.dirty = null; return; }
    if (t && r && r.w * r.h < TS * TS * 0.7) {
      const d = this.pixels(L, r.x, r.y, r.w, r.h);
      for (let j = 0; j < r.h; j++) t.d.set(d.subarray(j * r.w * 4, (j + 1) * r.w * 4), ((r.y - y + j) * TS + r.x - x) * 4);
      t.dirty = null; t.v++; t.last = { x: r.x - x, y: r.y - y, w: r.w, h: r.h }; t.used = this.tick;
      return;
    }
    const d = this.pixels(L, x, y, TS, TS);
    if (t) { t.d.set(d); t.dirty = null; t.v++; t.last = null; t.used = this.tick; } else m.set(key, { d, img: new ImageData(d as Uint8ClampedArray<ArrayBuffer>, TS, TS), dirty: null, v: 1, last: null, used: this.tick });
    this.cost = this.cost * 0.8 + (performance.now() - t0) * 0.2;
  }
  private pixels(L: number, x: number, y: number, w: number, h: number): Buf { const d = compose(this.rc(L), x, y, w, h, this.solo ?? this.doc!.layers); this.post?.(d, L, x, y, w, h); return d; }
  private ready(L: number, k: number): boolean { const t = this.levels.get(L)?.get(k); return !!t && !t.dirty; }
  private range(L: number, r: Rect): { tx: number; ty: number; nx: number; ny: number; keys: number[] } {
    const k = Math.pow(2, -L) / TS, tx = Math.floor(r.x * k), ty = Math.floor(r.y * k), nx = Math.max(1, Math.ceil((r.x + r.w) * k) - tx), ny = Math.max(1, Math.ceil((r.y + r.h) * k) - ty), keys: number[] = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) keys.push(tkey(tx + i, ty + j));
    const cx = tx + nx / 2 - 0.5, cy = ty + ny / 2 - 0.5;
    keys.sort((a, b) => Math.hypot(tkx(a) - cx, tky(a) - cy) - Math.hypot(tkx(b) - cx, tky(b) - cy));
    return { tx, ty, nx, ny, keys };
  }
  private stage(L: number, r: { tx: number; ty: number; nx: number; ny: number; keys: number[] }, hideStale: boolean): Stage {
    let s = this.stages.get(L);
    if (!s || s.tx !== r.tx || s.ty !== r.ty || s.nx !== r.nx || s.ny !== r.ny) {
      const cv = s?.cv ?? new OffscreenCanvas(1, 1);
      if (cv.width < r.nx * TS || cv.height < r.ny * TS || cv.width > r.nx * TS * 3) { cv.width = r.nx * TS; cv.height = r.ny * TS; }
      const cx = cv.getContext('2d')!;
      cx.clearRect(0, 0, cv.width, cv.height);
      s = { tx: r.tx, ty: r.ty, nx: r.nx, ny: r.ny, cv, cx, seen: new Map() };
      this.stages.set(L, s);
    }
    const m = this.levels.get(L);
    for (const k of r.keys) {
      const t = m?.get(k), px = (tkx(k) - s.tx) * TS, py = (tky(k) - s.ty) * TS, seen = s.seen.get(k);
      if (!t || (t.dirty && hideStale)) { if (seen) { s.cx.clearRect(px, py, TS, TS); s.seen.delete(k); } continue; }
      t.used = this.tick;
      if (seen === t.v) continue;
      if (seen === t.v - 1 && t.last) s.cx.putImageData(t.img, px, py, t.last.x, t.last.y, t.last.w, t.last.h); else s.cx.putImageData(t.img, px, py);
      s.seen.set(k, t.v);
    }
    return s;
  }
  static level(z: number, vector: boolean): number { if (z >= 1) return vector ? -Math.min(6, Math.ceil(Math.log2(z) - 0.01)) : 0; return Math.min(12, Math.floor(Math.log2(1 / z) + 0.02)); }

  /** Paint the visible part. Returns false while sharper tiles are still to come. */
  draw(ctx: CanvasRenderingContext2D, f: Frame): boolean {
    if (!this.doc) return true;
    this.tick++;
    const L = Renderer.level(f.z, f.vector), inv = matInv(f.m), seen = boundsOf(corners({ x: 0, y: 0, w: f.w, h: f.h }).map((p) => matPt(inv, p)))!, vis = f.clip ? inter(seen, f.clip) : seen;
    if (!vis) return true;
    const R = this.range(L, vis), need = R.keys.filter((k) => !this.ready(L, k));
    let D: number | null = null;
    if (need.length) {
      // any complete neighbouring level can stand in while the right one is built
      for (const c of [L + 1, L - 1, L + 2, L + 3, L - 2]) if (this.levels.has(c) && this.range(c, vis).keys.every((k) => this.ready(c, k))) { D = c; break; }
      if (D === null && need.length > 3 && need.length * this.cost > 45) {
        D = L + (need.length * this.cost > 260 ? 2 : 1);
        for (const k of this.range(D, vis).keys) if (!this.ready(D, k)) this.make(D, k);
      }
      const t0 = performance.now();
      let n = 0;
      while (need.length && (D === null && n < 4 ? performance.now() - t0 < f.budget * 3 : performance.now() - t0 < f.budget)) { this.make(L, need.shift()!); n++; }
    }
    ctx.save();
    if (f.clip) { ctx.setTransform(...f.m); ctx.beginPath(); ctx.rect(f.clip.x, f.clip.y, f.clip.w, f.clip.h); ctx.clip(); }
    const put = (lv: number, hide: boolean) => { const r = lv === L ? R : this.range(lv, vis), s = this.stage(lv, r, hide), k = Math.pow(2, lv), p = f.z * k; ctx.imageSmoothingEnabled = p < 1.99; ctx.imageSmoothingQuality = p < 0.9 ? 'medium' : 'low'; ctx.setTransform(f.m[0] * k, f.m[1] * k, f.m[2] * k, f.m[3] * k, f.m[4], f.m[5]); ctx.drawImage(s.cv, 0, 0, s.nx * TS, s.ny * TS, s.tx * TS, s.ty * TS, s.nx * TS, s.ny * TS); };
    if (need.length && D !== null) put(D, false);
    put(L, need.length > 0 && D !== null);
    ctx.restore();
    this.trim(R.keys.length);
    return !need.length;
  }
  private trim(visible: number): void {
    let n = 0;
    for (const m of this.levels.values()) n += m.size;
    const cap = Math.max(220, visible * 4);
    if (n <= cap) return;
    const all: { m: Map<number, Tile>; k: number; u: number }[] = [];
    for (const m of this.levels.values()) for (const [k, t] of m) all.push({ m, k, u: t.used });
    all.sort((a, b) => a.u - b.u);
    for (let i = 0; i < n - cap * 0.75; i++) if (all[i].u < this.tick) all[i].m.delete(all[i].k);
  }
}
