/** Painting tools: brushes, erasers, stamps, fills, gradients, focus and tone brushes. */
import { lumOf, mixColor, type RGBA } from '../engine/color';
import { compose, content, paintRegion } from '../engine/composite';
import { constrain45, dist, matMul, matPt, matR, matS, matT, rng, segDist, type Mat, type Pt, type Rect } from '../engine/geom';
import { getPattern } from '../engine/lib';
import { flood, wandMask } from '../engine/select';
import { ADJ_NAMES, adjustLayer, canvasRect, defaultAdj, fillLayer, findLayer, insertAbove, mapLayer, patchLayer, uniqueName } from '../model/doc';
import { TS, Tiled, type Buf } from '../engine/tiles';
import type { Brush, Dab } from '../engine/brush';
import type { PaintBlend } from '../engine/blend';
import { ed } from '../model/editor';
import type { AdjKind, FillLayer, Gradient, RasterLayer, Stop } from '../model/types';
import type { Ev, Field, Ov, Tool, ToolDef } from './api';
import { SAMPLE_ALL, SEP, canvasPixels, gray, readPixels, target, type SampleFrom, type Target } from './common';
import { F_AIR, F_BRUSH, F_FLOW, F_MODE, F_OP, F_POP, F_PSIZE, F_SMOOTH, F_SYM, F_SYMN, Painter, Rubber, layColor } from './painter';

class BrushTool extends Painter { constructor(readonly id = 'brush', readonly what = 'Brush tool', readonly label = 'Brush Tool') { super(); } }
class Pencil extends Painter {
  readonly id = 'pencil'; readonly what = 'Pencil tool'; readonly label = 'Pencil Tool'; protected aliased = true; private c: RGBA | null = null;
  // Auto Erase paints the background colour when the stroke starts on the foreground colour
  protected begin(e: Ev) { this.c = null; if (this.o().auto && this.t?.ch === 4) { const p = this.t.base.read(Math.floor(e.x) - this.t.ox, Math.floor(e.y) - this.t.oy, 1, 1); if (p[3] && Math.abs(p[0] - ed.fg.r) + Math.abs(p[1] - ed.fg.g) + Math.abs(p[2] - ed.fg.b) < 6) this.c = ed.bg; } }
  protected color() { return this.c ?? ed.fg; }
}

/* ---- erasers ----------------------------------------------------------- */
/** A Background layer has no transparency, so tools that must clear pixels first turn it into an ordinary layer. */
export function freeBackground(t: Target): Target {
  if (!t.background || !t.layer) return t;
  ed.live({ doc: mapLayer(ed.doc, t.layer.id, (l) => ({ ...(l as RasterLayer), background: false, name: uniqueName(ed.doc, 'Layer 0'), lock: { ...l.lock, position: false } })) });
  return { ...t, background: false, lockAlpha: false, layer: ed.layer };
}
class Eraser extends Painter {
  readonly id = 'eraser'; readonly what = 'Eraser tool'; readonly label = 'Eraser'; private src: Tiled | null = null; private hist = false;
  down(e: Ev) { this.aliased = this.o().kind !== 'brush'; super.down(e); }
  protected spacing(b: Brush): Brush { return this.o().kind === 'block' ? { ...b, tip: 'square', size: Math.max(1, 16 / ed.view!.z), hard: 100, angle: 0, round: 100, shape: { ...b.shape, on: false } } : b; }
  protected begin(e: Ev) { this.hist = !!this.o().toHist !== e.alt; this.src = this.hist ? historySource(this.t!) : null; }
  protected mode(): PaintBlend { return this.hist || this.t!.lockAlpha ? 'normal' : 'clear'; }
  protected color() { return ed.bg; }
  protected lay(d: Buf, m: Float32Array, x: number, y: number, w: number, h: number) { if (this.src) restore(d, m, this.src.read(x - this.t!.ox, y - this.t!.oy, w, h), this.t!.ch); else super.lay(d, m, x, y, w, h, null); }
}
/** Same plane in the state chosen for the History Brush. */
function historySource(t: Target): Tiled | null {
  const s = ed.cur!.source, l = t.layer && findLayer(s.doc, t.layer.id);
  if (t.kind === 'pixels' && l?.kind === 'raster') return l.px.shifted(l.x - t.ox, l.y - t.oy);
  if (t.kind === 'mask' && l?.mask) return l.mask.m;
  if (t.kind === 'quick') return s.sel ?? Tiled.ALL;
  return s.doc.channels.find((c) => c.id === ed.s.target)?.m ?? null;
}
/** Weighted return to older pixels, alpha included. */
function restore(d: Buf, m: Float32Array, s: Buf, ch: number): void {
  if (ch === 1) { for (let i = 0; i < m.length; i++) if (m[i]) d[i] = d[i] + (s[i] - d[i]) * m[i]; return; }
  for (let i = 0, k = 0; i < m.length; i++, k += 4) { const t = m[i]; if (!t) continue; const a = d[k + 3] + (s[k + 3] - d[k + 3]) * t; if (a <= 0) { d[k + 3] = 0; continue; } const f = (s[k + 3] * t) / a; for (let c = 0; c < 3; c++) d[k + c] += (s[k + c] - d[k + c]) * f; d[k + 3] = a; }
}
/** Colour matching shared by the Background Eraser and Color Replacement. */
abstract class Matcher extends Painter {
  private once: number[] | null = null;
  protected sample: number[] = [0, 0, 0];
  protected begin() { this.once = null; }
  protected dab(d: Dab) {
    const o = this.o(), t = this.t!, cx = Math.floor(d.x), cy = Math.floor(d.y);
    if (o.samp === 'swatch') this.sample = [ed.bg.r, ed.bg.g, ed.bg.b];
    else if (o.samp === 'once' && this.once) this.sample = this.once;
    else { const p = t.base.read(cx, cy, 1, 1); if (p[3] < 8) return; this.sample = [p[0], p[1], p[2]]; this.once ??= this.sample; }
    const r = Math.ceil(d.d / 2) + 2, X = cx - r, Y = cy - r, W = 2 * r + 1, px = t.base.read(X, Y, W, W), tol = (o.tol / 100) * 255 + 1, s = this.sample, near = new Float32Array(W * W), fg = ed.fg;
    for (let i = 0; i < W * W; i++) {
      const k = i * 4; if (!px[k + 3]) continue;
      const e = Math.sqrt(((px[k] - s[0]) ** 2 + (px[k + 1] - s[1]) ** 2 + (px[k + 2] - s[2]) ** 2) / 3);
      near[i] = Math.max(0, Math.min(1, 1.35 - (e / tol) * 0.7));
      if (o.protect && Math.abs(px[k] - fg.r) + Math.abs(px[k + 1] - fg.g) + Math.abs(px[k + 2] - fg.b) < 60) near[i] = 0;
    }
    if (o.limits !== 'far') { const m = new Uint8ClampedArray(W * W), lim = o.limits === 'edges' ? 0.5 : 0.02; flood(W, W, r, r, (i) => near[i] > lim, m); const g = m.slice(); for (let i = 0; i < m.length; i++) if (!m[i] && ((i % W && m[i - 1]) || (i % W < W - 1 && m[i + 1]) || m[i - W] || m[i + W])) g[i] = 255; for (let i = 0; i < m.length; i++) if (!g[i]) near[i] = 0; }
    this.cov!.add(d, (x, y) => near[(y - Y) * W + x - X] ?? 0);
  }
}
const MATCH: Field[] = [{ k: 'icons', id: 'samp', label: 'Sampling', def: 'cont', items: [['cont', 'Sampling: Continuous', 'eyedropper'], ['once', 'Sampling: Once', 'sampler'], ['swatch', 'Sampling: Background Swatch', 'defaults']] }, { k: 'sel', id: 'limits', label: 'Limits', def: 'near', items: [['far', 'Discontiguous'], ['near', 'Contiguous'], ['edges', 'Find Edges']], w: 104 }, { k: 'num', id: 'tol', label: 'Tolerance', def: 50, min: 1, max: 100, unit: '%' }];
class BgEraser extends Matcher {
  readonly id = 'bgEraser'; readonly what = 'Background Eraser tool'; readonly label = 'Background Eraser';
  protected target() { const t = super.target(); if (t && t.kind !== 'pixels') { ed.say('The Background Eraser works on the pixels of a layer.', 'warn'); return null; } return t && freeBackground(t); }
  protected lay(d: Buf, m: Float32Array) {
    const s = this.sample;
    for (let i = 0, k = 0; i < m.length; i++, k += 4) {
      const a = m[i]; if (!a) continue;
      const q = 1 - a;
      // take the erased colour out of half-covered edge pixels
      if (q > 0.02 && a > 0.05) for (let c = 0; c < 3; c++) d[k + c] = (d[k + c] - s[c] * a) / q;
      d[k + 3] = d[k + 3] * q;
    }
  }
}
class ColorReplace extends Matcher {
  readonly id = 'colorReplace'; readonly what = 'Color Replacement tool'; readonly label = 'Color Replacement';
  protected mode(): PaintBlend { return this.o().how as PaintBlend; }
}
class MagicEraser implements Tool {
  cursor() { return 'crosshair'; }
  down(e: Ev) {
    let t = target('Magic Eraser');
    if (!t || t.kind !== 'pixels') { if (t) ed.say('The Magic Eraser works on the pixels of a layer.', 'warn'); return; }
    const o = ed.o('magicEraser'), c = canvasRect(ed.doc), x = Math.floor(e.x), y = Math.floor(e.y);
    if (x < 0 || y < 0 || x >= c.w || y >= c.h) return;
    const m = wandMask(canvasPixels(!!o.all), x, y, o.tol, o.contig, o.aa);
    if (!t.layer!.lock.alpha) t = freeBackground(t);
    fillBy(t, m, null, 'clear', o.opacity / 100, 'Magic Eraser');
  }
}
/** Apply a canvas-sized mask as a fill, honouring the selection. */
export function fillBy(t: Target, m: Buf, paint: RGBA | Tiled | null, mode: PaintBlend, op: number, label: string): void {
  const c = canvasRect(ed.doc), e = t.base.edit(), s = t.kind === 'quick' ? null : ed.s.sel, S = 256, rects: Rect[] = [];
  for (let y = 0; y < c.h; y += S) for (let x = 0; x < c.w; x += S) {
    const w = Math.min(S, c.w - x), h = Math.min(S, c.h - y), k = new Float32Array(w * h), q = s?.read(x, y, w, h); let any = false;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const v = m[(y + j) * c.w + x + i]; if (v) { k[j * w + i] = (v / 255) * op * (q ? q[j * w + i] / 255 : 1); any = true; } }
    if (!any) continue;
    const d = t.base.read(x - t.ox, y - t.oy, w, h), src = paint instanceof Tiled ? paint.read(x, y, w, h) : null, col = paint && !(paint instanceof Tiled) ? paint : ed.fg;
    if (t.ch === 1) { const g = gray(col); for (let i = 0; i < k.length; i++) if (k[i]) d[i] += ((mode === 'clear' ? gray(ed.bg) : src ? lumOf(src[i * 4], src[i * 4 + 1], src[i * 4 + 2]) : g) - d[i]) * k[i]; }
    else if (mode === 'clear' && t.lockAlpha) layColor(d, k, null, null, ed.bg, 'normal', true, x, y, w); else layColor(d, k, src, null, col, mode, t.lockAlpha, x, y, w);
    e.write(x - t.ox, y - t.oy, w, h, d); rects.push({ x, y, w, h });
  }
  ed.commit(label, t.put(e.flush()));
}
class Bucket implements Tool {
  cursor() { return 'paintBucket'; }
  down(e: Ev) {
    const o = ed.o('paintBucket'), c = canvasRect(ed.doc), x = Math.floor(e.x), y = Math.floor(e.y), t = target('Paint Bucket');
    if (!t || x < 0 || y < 0 || x >= c.w || y >= c.h) return;
    const p = t.ch === 1 && !o.all ? grayPixels(t) : canvasPixels(!!o.all), m = wandMask(p, x, y, o.tol, o.contig, o.aa);
    let paint: RGBA | Tiled = ed.fg;
    if (o.fill === 'pattern') { const d = ed.doc; paint = Tiled.from(4, 0, 0, d.w, d.h, paintRegion({ t: 'pattern', id: o.pattern, scale: 1, angle: 0, x: 0, y: 0 }, d, 0, 0, 0, d.w, d.h)); }
    fillBy(t, m, paint, o.blend, o.opacity / 100, 'Paint Bucket');
  }
}
function grayPixels(t: Target) { const c = canvasRect(ed.doc), g = t.base.read(0, 0, c.w, c.h), d = new Uint8ClampedArray(g.length * 4); for (let i = 0; i < g.length; i++) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = g[i]; d[i * 4 + 3] = 255; } return { d, ...c }; }

/* ---- stamps ------------------------------------------------------------ */
/** Clone source as an affine map from the painted position to the sampled position. */
export class CloneSource {
  off: Pt | null = null; private img = new Map<number, Buf>(); private snap: { doc: typeof ed.doc; from: SampleFrom } | null = null;
  constructor(private id: string) {}
  get src() { return ed.clone.src[ed.clone.on]; }
  set(e: Ev) { const src = ed.clone.src.slice(); src[ed.clone.on] = { x: e.x, y: e.y, layer: ed.layer?.id ?? '', doc: ed.cur!.id }; ed.clone = { ...ed.clone, src }; this.off = null; ed.say('Clone source set.'); ed.emit(); }
  begin(e: Ev): boolean {
    const s = this.src;
    if (!s) { ed.say('Alt-click to define a source point first.', 'warn'); return false; }
    const other = ed.list.find((q) => q.id === s.doc) ?? ed.cur!;
    this.snap = { doc: other.doc, from: ed.o(this.id).from as SampleFrom }; this.img.clear(); this.layer = other === ed.cur ? null : s.layer;
    if (!this.off || !ed.o(this.id).aligned) this.off = { x: s.x - e.x, y: s.y - e.y };
    return true;
  }
  private layer: string | null = null;
  /** Painted document point to source point. */
  mat(): Mat { const s = this.src!, o = this.off!, c = ed.clone, a = { x: s.x - o.x, y: s.y - o.y }, r = (-c.rot * Math.PI) / 180; return matMul(matT(s.x, s.y), matMul(matMul(matR(r), matS(100 / (c.sx || 100), 100 / (c.sy || 100))), matT(-a.x, -a.y))); }
  private tile(tx: number, ty: number): Buf {
    const k = (ty + 32768) * 65536 + tx + 32768; let b = this.img.get(k);
    if (!b) { const s = this.snap!, r = { x: tx * TS, y: ty * TS, w: TS, h: TS }, l = this.layer && findLayer(s.doc, this.layer); b = this.layer ? (s.from === 'all' || !l ? compose({ doc: s.doc, L: 0 }, r.x, r.y, r.w, r.h) : content(l, { doc: s.doc, L: 0 }, r.x, r.y, r.w, r.h) ?? new Uint8ClampedArray(TS * TS * 4)) : readPixels(s.from, r, s.doc); this.img.set(k, b); }
    return b;
  }
  read(x: number, y: number, w: number, h: number): Buf {
    const m = this.mat(), o = new Uint8ClampedArray(w * h * 4), plain = m[0] === 1 && m[3] === 1 && !m[1] && !m[2], C = this.layer ? null : canvasRect(this.snap!.doc);
    const px = (X: number, Y: number): number[] => { if (C && (X < C.x || Y < C.y || X >= C.x + C.w || Y >= C.y + C.h)) return [0, 0, 0, 0]; const t = this.tile(X >> 8, Y >> 8), k = ((Y & 255) * TS + (X & 255)) * 4; return [t[k], t[k + 1], t[k + 2], t[k + 3]]; };
    if (plain) { const dx = Math.round(m[4]), dy = Math.round(m[5]); for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const X = x + i + dx, Y = y + j + dy; if (C && (X < 0 || Y < 0 || X >= C.w || Y >= C.h)) continue; const t = this.tile(X >> 8, Y >> 8), k = ((Y & 255) * TS + (X & 255)) * 4, q = (j * w + i) * 4; o[q] = t[k]; o[q + 1] = t[k + 1]; o[q + 2] = t[k + 2]; o[q + 3] = t[k + 3]; } return o; }
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const p = matPt(m, { x: x + i + 0.5, y: y + j + 0.5 }), X = Math.floor(p.x - 0.5), Y = Math.floor(p.y - 0.5), a = p.x - 0.5 - X, b = p.y - 0.5 - Y, q = [px(X, Y), px(X + 1, Y), px(X, Y + 1), px(X + 1, Y + 1)], k = [(1 - a) * (1 - b), a * (1 - b), (1 - a) * b, a * b]; let A = 0; const s = [0, 0, 0]; q.forEach((v, n) => { const e = k[n] * v[3]; A += e; for (let c = 0; c < 3; c++) s[c] += v[c] * e; }); const u = (j * w + i) * 4; if (A) { for (let c = 0; c < 3; c++) o[u + c] = s[c] / A; o[u + 3] = A; } }
    return o;
  }
  cross(g: Ov, at: Pt | null) { if (!this.src || !this.off || !at) return; const p = g.at(matPt(this.mat(), at)); g.duo(() => { g.c.moveTo(p.x - 7, p.y); g.c.lineTo(p.x + 7, p.y); g.c.moveTo(p.x, p.y - 7); g.c.lineTo(p.x, p.y + 7); }); }
  /** Ghost of the source under the brush. */
  ghost(g: Ov, at: Pt | null, size: number) {
    const s = this.src;
    if (!s || !at || size * g.z > 900) return;
    const keep = this.off, had = this.snap;
    if (!this.off || !ed.o(this.id).aligned) this.off = { x: s.x - at.x, y: s.y - at.y };
    if (!this.snap || this.snap.doc !== ed.doc) { this.snap = { doc: (ed.list.find((q) => q.id === s.doc) ?? ed.cur!).doc, from: ed.o(this.id).from }; this.img.clear(); this.layer = s.doc === ed.cur!.id ? null : s.layer; }
    const r = Math.min(256, Math.ceil(size / 2)), x = Math.floor(at.x) - r, y = Math.floor(at.y) - r, w = 2 * r + 1, d = this.read(x, y, w, w);
    for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) if (Math.hypot(i - r, j - r) > r) d[(j * w + i) * 4 + 3] = 0;
    const cv = new OffscreenCanvas(w, w); cv.getContext('2d')!.putImageData(new ImageData(d as Uint8ClampedArray<ArrayBuffer>, w, w), 0, 0);
    const c = g.c, q = c.getTransform(); c.save(); c.globalAlpha = 0.55; c.setTransform(q.multiply(g.m)); c.imageSmoothingEnabled = g.z < 2; c.drawImage(cv, x, y); c.restore();
    this.off = keep; if (!had) this.snap = null;
  }
}
class CloneTool extends Painter {
  readonly id = 'stamp'; readonly what = 'Clone Stamp'; readonly label = 'Clone Stamp'; private cs = new CloneSource('stamp');
  down(e: Ev) { if (e.alt) { this.cs.set(e); return; } super.down(e); }
  protected prep(e: Ev) { return this.cs.begin(e); }
  protected source(x: number, y: number, w: number, h: number) { return this.cs.read(x, y, w, h); }
  cursor() { return ed.view?.held.alt ? 'sampler' : 'none'; }
  draw(g: Ov) { const p = ed.view?.pointer ?? null; if (!this.st && ed.o(this.id).ghost) this.cs.ghost(g, p, this.brush().size); if (this.st) this.cs.cross(g, this.at); super.draw(g); }
}
class PatternStamp extends Painter {
  readonly id = 'patternStamp'; readonly what = 'Pattern Stamp'; readonly label = 'Pattern Stamp'; private org: Pt = { x: 0, y: 0 };
  protected begin(e: Ev) { if (!this.o().aligned) this.org = { x: Math.round(e.x), y: Math.round(e.y) }; else this.org = { x: 0, y: 0 }; }
  protected source(x: number, y: number, w: number, h: number) {
    const p = getPattern(this.o().pattern), o = new Uint8ClampedArray(w * h * 4);
    if (!p) return o;
    const im = !!this.o().impress;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      let X = x + i - this.org.x, Y = y + j - this.org.y;
      if (im) { X += Math.round(6 * Math.sin((Y + j) * 0.35) + (((X * 7919) ^ (Y * 104729)) & 3)); Y += Math.round(6 * Math.cos(X * 0.3)); }
      const k = ((((Y % p.h) + p.h) % p.h) * p.w + (((X % p.w) + p.w) % p.w)) * 4; o.set(p.px.subarray(k, k + 4), (j * w + i) * 4);
    }
    return o;
  }
}
class HistoryBrush extends Painter {
  readonly id = 'historyBrush'; readonly what = 'History Brush'; readonly label = 'History Brush'; private src: Tiled | null = null;
  protected target() { const t = super.target(); if (!t) return null; this.src = historySource(t); if (!this.src) { ed.say('The chosen history state has no matching layer.', 'warn'); return null; } return t; }
  protected lay(d: Buf, m: Float32Array, x: number, y: number, w: number, h: number) { const s = this.src!.read(x - this.t!.ox, y - this.t!.oy, w, h), mode = this.mode(); if (this.t!.ch === 1 || mode === 'normal') restore(d, m, s, this.t!.ch); else layColor(d, m, s, null, ed.fg, mode, this.t!.lockAlpha, x, y, w); }
}
/** Repaints an older state as short strokes that follow its shapes. */
class ArtHistory extends Painter {
  readonly id = 'artHistory'; readonly what = 'Art History Brush'; readonly label = 'Art History Brush'; private src: Tiled | null = null; private r = rng(1); private lastAt: Pt | null = null;
  protected target() { const t = super.target(); if (!t) return null; this.src = historySource(t); if (!this.src) { ed.say('The chosen history state has no matching layer.', 'warn'); return null; } return t; }
  protected begin() { this.r = rng(performance.now()); this.lastAt = null; }
  protected dab(d: Dab) {
    if (this.lastAt && Math.hypot(d.x - this.lastAt.x, d.y - this.lastAt.y) < Math.max(4, this.o().area * 0.12)) return;
    this.lastAt = d;
    const o = this.o(), n = Math.max(2, Math.round(o.area / 7)), [curl, length] = ({ tightShort: [0.05, 2.5], tightMedium: [0.05, 5], tightLong: [0.05, 9], looseMedium: [0.6, 5], looseLong: [0.6, 9], dab: [0, 0], tightCurl: [1.6, 6], looseCurl: [2.6, 9] } as Record<string, number[]>)[o.style], src = this.src!, L = (x: number, y: number) => { const p = src.read(Math.round(x), Math.round(y), 1, 1); return src.ch === 1 ? p[0] : lumOf(p[0], p[1], p[2]); }, b = this.cov!.b, S = Math.max(1, b.size);
    for (let i = 0; i < n; i++) {
      const a = this.r() * 6.283, q = Math.sqrt(this.r()) * o.area * 0.5; let x = d.x + q * Math.cos(a), y = d.y + q * Math.sin(a);
      const p = src.read(Math.round(x), Math.round(y), 1, 1); if (src.ch === 4 && p[3] < 20) continue;
      const cur = this.t!.base.read(Math.round(x), Math.round(y), 1, 1); if (o.tol && src.ch === 4 && Math.abs(cur[0] - p[0]) + Math.abs(cur[1] - p[1]) + Math.abs(cur[2] - p[2]) < o.tol * 3) continue;
      const col = (src.ch === 1 ? [p[0], p[0], p[0]] : [p[0], p[1], p[2]]) as [number, number, number], steps = Math.ceil((length * S) / Math.max(1, S * 0.2)) + 1; let dir = this.r() * 6.283;
      const turn = (this.r() - 0.5) * curl * 0.35;
      for (let k = 0; k < steps; k++) {
        this.cov!.add({ ...d, x, y, d: S, ang: dir, col, op: d.op, fl: Math.min(1, d.fl) });
        const e = Math.max(1, S * 0.3), gx = L(x + e, y) - L(x - e, y), gy = L(x, y + e) - L(x, y - e);
        if (Math.hypot(gx, gy) > 6 && curl < 1) { let t = Math.atan2(gy, gx) + Math.PI / 2; if (Math.cos(t - dir) < 0) t += Math.PI; dir += Math.atan2(Math.sin(t - dir), Math.cos(t - dir)) * (curl < 0.2 ? 0.8 : 0.3); } else dir += turn;
        x += Math.cos(dir) * S * 0.2; y += Math.sin(dir) * S * 0.2;
      }
    }
  }
}

/* ---- tone and focus ---------------------------------------------------- */
const TONE: Record<string, (v: number) => number> = { shadows: (v) => (1 - v) ** 2.2, mids: (v) => Math.max(0, 1 - Math.abs(2 * v - 1) ** 2.2), highs: (v) => v ** 1.8 };
class Tone extends Painter {
  readonly label: string; readonly what: string;
  constructor(readonly id: 'dodge' | 'burn' | 'sponge') { super(); this.label = { dodge: 'Dodge Tool', burn: 'Burn Tool', sponge: 'Sponge Tool' }[id]; this.what = this.label; }
  protected opts() { return { flow: 0.55, opacity: 1 }; }
  private lift(v: number, k: number): number {
    const up = this.id === 'dodge', r = this.o().range as string, w = TONE[r](v), q = k * 0.62;
    if (r === 'highs') return up ? v * (1 + q * 0.62 * w) : v * (1 - q * 0.6 * w);
    if (r === 'shadows') return up ? v + (0.34 * w * q) * (1 - v) + 0.0 : v * (1 - q * 0.75 * w);
    return up ? v ** (1 / (1 + q * 1.1 * w)) : v ** (1 + q * 1.1 * w);
  }
  protected lay(d: Buf, m: Float32Array) {
    const o = this.o(), k = (this.id === 'sponge' ? o.flow : o.exposure) / 100, ch = this.t!.ch;
    if (ch === 1) { if (this.id !== 'sponge') for (let i = 0; i < m.length; i++) if (m[i]) d[i] = 255 * this.lift(d[i] / 255, m[i] * k); return; }
    for (let i = 0, p = 0; i < m.length; i++, p += 4) {
      if (!m[i] || !d[p + 3]) continue;
      const a = m[i] * k, r = d[p], g = d[p + 1], b = d[p + 2];
      if (this.id === 'sponge') {
        const l = lumOf(r, g, b), mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0, f = o.how === 'sat' ? 1 + a * 0.9 * (o.vib ? (1 - sat) * 1.2 : 1) : 1 - a * (o.vib ? 0.35 + 0.65 * sat : 1);
        d[p] = l + (r - l) * f; d[p + 1] = l + (g - l) * f; d[p + 2] = l + (b - l) * f; continue;
      }
      if (o.protect) { // move brightness and keep the hue
        const l = lumOf(r, g, b) / 255, n = this.lift(l, a), f = l > 0.004 ? n / l : 1; let R = r * f, G = g * f, B = b * f; const x = Math.max(R, G, B); if (x > 255) { const N = n * 255, t = (255 - N) / Math.max(1e-3, x - N); R = N + (R - N) * t; G = N + (G - N) * t; B = N + (B - N) * t; } if (l <= 0.004) R = G = B = n * 255;
        d[p] = R; d[p + 1] = G; d[p + 2] = B;
      } else { d[p] = 255 * this.lift(r / 255, a); d[p + 1] = 255 * this.lift(g / 255, a); d[p + 2] = 255 * this.lift(b / 255, a); }
    }
  }
}
/** Blur and Sharpen: each pass over an area goes a little further. */
class Focus extends Rubber {
  readonly label: string; readonly what: string; protected margin = 2; private all = false;
  constructor(readonly id: 'blur' | 'sharpen') { super(); this.label = id === 'blur' ? 'Blur Tool' : 'Sharpen Tool'; this.what = this.label; }
  protected opts() { return { flow: 1, opacity: 1 }; }
  protected begin() { this.all = !!this.o().all && this.t!.ch === 4; this.margin = this.id === 'blur' ? Math.min(6, 2 + Math.round(this.brush().size / 60)) : 2; }
  protected rub(d0: Buf, X: number, Y: number, W: number, H: number, a: Float32Array, R: Rect): Buf {
    const ch = this.t!.ch, k = this.o().strength / 100, m = this.margin, o = new Uint8ClampedArray(R.w * R.h * ch), t = this.t!, src = this.all ? readPixels(true, { x: X + t.ox, y: Y + t.oy, w: W, h: H }) : d0;
    const blurred = boxPm(src, W, H, ch, Math.max(1, m >> 1)), lock = t.lockAlpha, prot = this.id === 'sharpen' && this.o().protect;
    for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) {
      const i = (y * R.w + x) * ch, q = ((y + m) * W + x + m) * ch, f = a[y * R.w + x] * k;
      for (let c = 0; c < ch; c++) o[i + c] = d0[q + c];
      if (!f) continue;
      if (this.id === 'blur') {
        if (ch === 1) { o[i] = d0[q] + (blurred[q] - d0[q]) * f; continue; }
        const A0 = d0[q + 3], A1 = lock ? A0 : blurred[q + 3], A = A0 + (A1 - A0) * f; if (A <= 0) { o[i + 3] = 0; continue; }
        const w1 = Math.min(1, (Math.max(1, blurred[q + 3]) * f) / A); for (let c = 0; c < 3; c++) o[i + c] = d0[q + c] + (blurred[q + c] - d0[q + c]) * w1; o[i + 3] = A;
      } else for (let c = 0; c < Math.min(3, ch); c++) {
        let v = src[q + c] + (src[q + c] - blurred[q + c]) * f * 0.8;
        // Protect Detail keeps values inside the range of their neighbours, which avoids halos and noise
        if (prot) { let lo = 255, hi = 0; for (const n of [-ch, ch, -W * ch, W * ch, 0]) { const u = src[q + c + n]; lo = Math.min(lo, u); hi = Math.max(hi, u); } const pad = (hi - lo) * 0.12 + 1; v = Math.max(lo - pad, Math.min(hi + pad, v)); }
        o[i + c] = v;
      }
    }
    return o;
  }
}
/** Premultiplied box blur, returned straight. */
function boxPm(d: Buf, w: number, h: number, ch: number, r: number): Float32Array {
  const n = w * h, o = new Float32Array(n * ch), t = new Float32Array(n * ch), k = 2 * r + 1;
  for (let i = 0; i < n; i++) if (ch === 1) t[i] = d[i]; else { const a = d[i * 4 + 3] / 255; t[i * 4] = d[i * 4] * a; t[i * 4 + 1] = d[i * 4 + 1] * a; t[i * 4 + 2] = d[i * 4 + 2] * a; t[i * 4 + 3] = d[i * 4 + 3]; }
  const pass = (s: Float32Array, q: Float32Array, len: number, cnt: number, st: number, ln: number) => { for (let l = 0; l < cnt; l++) for (let c = 0; c < ch; c++) { let v = 0; const at = (i: number) => s[(l * ln + Math.max(0, Math.min(len - 1, i)) * st) * ch + c]; for (let i = -r; i <= r; i++) v += at(i); for (let i = 0; i < len; i++) { q[(l * ln + i * st) * ch + c] = v / k; v += at(i + r + 1) - at(i - r); } } };
  pass(t, o, w, h, 1, w); pass(o, t, h, w, w, 1);
  if (ch === 4) for (let i = 0; i < n; i++) { const a = t[i * 4 + 3] / 255; if (a > 0.002) for (let c = 0; c < 3; c++) t[i * 4 + c] /= a; }
  return t;
}
/** Smudge: the tip carries colour along and mixes it with what it passes over. */
class Smudge extends Rubber {
  readonly id = 'smudge'; readonly what = 'Smudge Tool'; readonly label = 'Smudge Tool'; private buf: Float32Array | null = null; private bw = 0;
  protected opts() { return { flow: 1, opacity: 1 }; }
  protected spacing(b: Brush): Brush { return { ...b, spacing: Math.min(b.spacing || 6, b.size > 50 ? 6 : 10) }; }
  protected begin() { this.buf = null; }
  protected rub(d0: Buf, _X: number, _Y: number, W: number, _H: number, a: Float32Array, R: Rect, d: Dab): Buf {
    const ch = this.t!.ch, k = this.o().strength / 100, n = Math.ceil(this.cov!.b.size * 1.5) + 4, o = new Uint8ClampedArray(R.w * R.h * ch), ox = R.x - Math.floor(d.x) + (n >> 1), oy = R.y - Math.floor(d.y) + (n >> 1), all = this.o().all && ch === 4;
    const look = all && !this.buf ? readPixels(true, { x: R.x + this.t!.ox, y: R.y + this.t!.oy, w: R.w, h: R.h }) : d0, first = !this.buf || this.bw !== n;
    if (first) { // the tip starts loaded with what is under it, or with the foreground colour
      this.buf = new Float32Array(n * n * 4); this.bw = n;
      const fp = this.o().finger, F = ed.fg;
      for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) { const q = ((y + oy) * n + x + ox) * 4, i = (y * W + x) * ch; if (x + ox < 0 || y + oy < 0 || x + ox >= n || y + oy >= n) continue; if (fp) { this.buf[q] = F.r; this.buf[q + 1] = F.g; this.buf[q + 2] = F.b; this.buf[q + 3] = 255; if (ch === 1) this.buf[q] = gray(F); } else if (ch === 1) this.buf[q] = d0[i]; else { const A = look[i + 3] / 255; this.buf[q] = look[i] * A; this.buf[q + 1] = look[i + 1] * A; this.buf[q + 2] = look[i + 2] * A; this.buf[q + 3] = look[i + 3]; } }
      if (!fp) { o.set(d0); return o; }
    }
    const B = this.buf!, lock = this.t!.lockAlpha;
    for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) {
      const i = (y * R.w + x) * ch, q = ((y + oy) * n + x + ox) * 4, f = a[y * R.w + x];
      for (let c = 0; c < ch; c++) o[i + c] = d0[i + c];
      if (x + ox < 0 || y + oy < 0 || x + ox >= n || y + oy >= n) continue;
      if (ch === 1) { B[q] = B[q] * k + d0[i] * (1 - k); if (f) o[i] = d0[i] + (B[q] - d0[i]) * f; continue; }
      const A = d0[i + 3] / 255, p = [d0[i] * A, d0[i + 1] * A, d0[i + 2] * A, d0[i + 3]];
      for (let c = 0; c < 4; c++) B[q + c] = B[q + c] * k + p[c] * (1 - k);
      if (!f) continue;
      const na = lock ? d0[i + 3] : p[3] + (B[q + 3] - p[3]) * f; if (na < 0.5) { o[i + 3] = 0; continue; }
      const pa = p[3] + (B[q + 3] - p[3]) * f; if (pa > 0.5) for (let c = 0; c < 3; c++) o[i + c] = ((p[c] + (B[q + c] - p[c]) * f) * 255) / pa;
      o[i + 3] = na;
    }
    return o;
  }
}
/** Mixer: a loaded brush that also picks up wet paint from the canvas. */
class Mixer extends Rubber {
  readonly id = 'mixer'; readonly what = 'Mixer Brush'; readonly label = 'Mixer Brush'; private pick: number[] | null = null; private left = 1; private kept: number[] | null = null;
  protected opts() { return { flow: this.o().flow / 100, opacity: 1 }; }
  protected begin() { const o = this.o(); this.pick = o.clean ? null : this.kept; this.left = 1; if (!o.load) this.left = this.kept ? 0.6 : 1; }
  down(e: Ev) { if (e.alt) { const p = readPixels(!!this.o().all, { x: Math.floor(e.x), y: Math.floor(e.y), w: 1, h: 1 }); if (p[3]) ed.setFg({ r: p[0], g: p[1], b: p[2], a: 1 }); return; } super.down(e); }
  protected end() { this.kept = this.pick; super.end(); }
  protected rub(d0: Buf, X: number, Y: number, _W: number, _H: number, a: Float32Array, R: Rect): Buf {
    const o = this.o(), ch = this.t!.ch, wet = o.wet / 100, mix = o.mix / 100, out = new Uint8ClampedArray(d0.length), F = ed.fg, src = o.all && ch === 4 ? readPixels(true, { x: X + this.t!.ox, y: Y + this.t!.oy, w: R.w, h: R.h }) : d0;
    let s = [0, 0, 0], n = 0;
    for (let i = 0; i < a.length; i++) if (a[i]) { const A = ch === 1 ? 1 : src[i * 4 + 3] / 255, k = a[i] * A; n += k; for (let c = 0; c < 3; c++) s[c] += (ch === 1 ? src[i] : src[i * 4 + c]) * k; }
    if (n > 0.01) { s = s.map((v) => v / n); this.pick = this.pick ? this.pick.map((v, c) => v + (s[c] - v) * (0.06 + 0.5 * wet)) : s; }
    // dry paint runs out; wet paint keeps being replaced by what is picked up
    const w = wet > 0 ? mix * (0.35 + 0.65 * wet) : 0, k = o.loadAmt >= 100 && wet === 0 ? 1 : Math.max(wet > 0 ? 1 : 0, this.left), P = this.pick ?? [F.r, F.g, F.b], own = [F.r, F.g, F.b], col = own.map((v, c) => v + (P[c] - v) * (w + (1 - w) * (1 - this.left) * wet));
    this.left = Math.max(0, this.left - (1 - o.loadAmt / 110) * 0.05);
    out.set(d0);
    const f = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) if (a[i]) f[i] = a[i] * k;
    if (ch === 1) { const g = lumOf(col[0], col[1], col[2]); for (let i = 0; i < f.length; i++) out[i] += (g - out[i]) * f[i]; return out; }
    // streaks: the tip keeps some of each pixel's own colour when wet
    const tint = (i: number) => { const q = i * 4, z = wet * 0.35 * (d0[q + 3] / 255); return [col[0] + (d0[q] - col[0]) * z, col[1] + (d0[q + 1] - col[1]) * z, col[2] + (d0[q + 2] - col[2]) * z]; };
    layColor(out, f, null, tint, F, 'normal', this.t!.lockAlpha, X, Y, R.w);
    return out;
  }
}
/** Paints an adjustment: the first stroke makes the layer with an empty mask, later ones extend it. */
class AdjBrush extends Painter {
  readonly id = 'adjBrush'; readonly what = 'Adjustment Brush'; readonly label = 'Adjustment Brush'; private sub = false;
  protected target(): Target | null {
    const k = this.o().adj as AdjKind, l = ed.layer;
    if (l?.kind === 'adjust' && l.mask) return target(this.what);
    const a = adjustLayer(uniqueName(ed.doc, `${ADJ_NAMES[k]} 1`), k === 'brightness' ? { t: 'brightness', brightness: 40, contrast: 0 } : k === 'exposure' ? { t: 'exposure', exposure: 0.8, offset: 0, gamma: 1 } : k === 'vibrance' ? { t: 'vibrance', vibrance: 60, saturation: 0 } : defaultAdj(k, ed.fg, ed.bg));
    a.mask = { m: Tiled.NONE, on: true, linked: true, density: 100, feather: 0 };
    ed.live({ doc: insertAbove(ed.doc, l?.id, a), active: [a.id], target: 'mask' });
    return target(this.what);
  }
  protected begin(e: Ev) { this.sub = (this.o().mode === 'sub') !== e.alt; }
  protected color(): RGBA { const v = this.sub ? 0 : 255; return { r: v, g: v, b: v, a: 1 }; }
}

/* ---- gradient ---------------------------------------------------------- */
const GRADS = [['linear', 'Linear Gradient', 'grad_linear'], ['radial', 'Radial Gradient', 'grad_radial'], ['angle', 'Angle Gradient', 'grad_angle'], ['reflected', 'Reflected Gradient', 'grad_reflected'], ['diamond', 'Diamond Gradient', 'grad_diamond']] as const;
export const fgbg = (): Stop[] => [{ pos: 0, color: ed.fg }, { pos: 1, color: ed.bg }];
/** Drag to lay a gradient. Gradient mode makes an editable fill layer with handles; Classic paints pixels. */
class GradientTool implements Tool {
  private a: Pt | null = null; private b: Pt | null = null; private live: string | null = null; private part: { k: 'from' | 'to' | 'stop' | 'mid'; i: number } | null = null; private sel = -1; private off = false;
  private grad(a: Pt, b: Pt): Gradient { const o = ed.o('gradient'); return { kind: o.kind, stops: (o._stops as Stop[] | undefined) ?? fgbg(), from: a, to: b, reverse: o.reverse, dither: o.dither, interp: o.interp }; }
  private layer(): FillLayer | null { const l = ed.layer; return l?.kind === 'fill' && l.paint.t === 'gradient' && ed.s.target !== 'mask' && ed.o('gradient').how === 'live' ? l : null; }
  cursor() { return 'crosshair'; }
  private hit(e: Ev): GradientTool['part'] {
    const l = this.layer(); if (!l || l.paint.t !== 'gradient') return null;
    const g = l.paint.grad, v = ed.view!, near = (p: Pt, r = 8) => { const q = v.toWin(p); return Math.hypot(q.x - e.sx, q.y - e.sy) < r; }, on = (t: number) => ({ x: g.from.x + (g.to.x - g.from.x) * t, y: g.from.y + (g.to.y - g.from.y) * t });
    for (let i = 1; i < g.stops.length - 1; i++) if (near(on(g.reverse ? 1 - g.stops[i].pos : g.stops[i].pos), 7)) return { k: 'stop', i };
    if (near(g.from)) return { k: 'from', i: 0 }; if (near(g.to)) return { k: 'to', i: 0 };
    for (let i = 0; i + 1 < g.stops.length; i++) { const s = g.stops[i], n = g.stops[i + 1], t = s.pos + (n.pos - s.pos) * (s.mid ?? 0.5); if (near(on(g.reverse ? 1 - t : t), 5)) return { k: 'mid', i }; }
    return null;
  }
  private put(p: Partial<Gradient>) { const l = this.layer(); if (l && l.paint.t === 'gradient') ed.live({ doc: patchLayer<FillLayer>(ed.doc, l.id, { paint: { t: 'gradient', grad: { ...l.paint.grad, ...p } } }) }); }
  down(e: Ev) {
    const h = this.hit(e), l = this.layer(); this.off = false;
    if (h) { this.part = h; this.sel = h.k === 'stop' ? h.i : h.k === 'from' ? 0 : h.k === 'to' ? (l!.paint.t === 'gradient' ? l!.paint.grad.stops.length - 1 : 0) : -1; ed.setO({ _sel: this.sel }, 'gradient'); return; }
    if (l && l.paint.t === 'gradient') { // click on the line adds a stop there
      const g = l.paint.grad, v = ed.view!, q = segDist({ x: e.sx, y: e.sy }, v.toWin(g.from), v.toWin(g.to));
      if (q.d < 6 && q.t > 0.02 && q.t < 0.98) { const t = g.reverse ? 1 - q.t : q.t, i = g.stops.findIndex((s) => s.pos > t), a = g.stops[i - 1], b = g.stops[i], c = mixColor(a.color, b.color, (t - a.pos) / (b.pos - a.pos)), stops = [...g.stops.slice(0, i), { pos: t, color: c }, ...g.stops.slice(i)]; this.put({ stops }); this.part = { k: 'stop', i }; this.sel = i; ed.setO({ _sel: i }, 'gradient'); return; }
    }
    this.a = { x: e.x, y: e.y }; this.b = null; this.live = null;
  }
  drag(e: Ev) {
    const l = this.layer(), p = this.part;
    if (p && l && l.paint.t === 'gradient') {
      const g = l.paint.grad;
      if (p.k === 'from' || p.k === 'to') { const o = p.k === 'from' ? g.to : g.from, q = e.shift ? constrain45(o, e) : { x: e.x, y: e.y }; if (e.alt && p.k === 'from') this.put({ from: q, to: { x: g.to.x + q.x - g.from.x, y: g.to.y + q.y - g.from.y } }); else this.put({ [p.k]: q }); return; }
      const q = segDist(e, g.from, g.to), t = g.reverse ? 1 - q.t : q.t;
      if (p.k === 'mid') { const s = g.stops[p.i], n = g.stops[p.i + 1], m = Math.max(0.05, Math.min(0.95, (t - s.pos) / Math.max(1e-6, n.pos - s.pos))); this.put({ stops: g.stops.map((v, i) => (i === p.i ? { ...v, mid: m } : v)) }); return; }
      this.off = q.d * ed.view!.z > 32 && g.stops.length > 2;
      const lo = g.stops[p.i - 1].pos + 0.001, hi = g.stops[p.i + 1].pos - 0.001; this.put({ stops: g.stops.map((v, i) => (i === p.i ? { ...v, pos: Math.max(lo, Math.min(hi, t)) } : v)) }); return;
    }
    if (!this.a) return;
    this.b = e.shift ? constrain45(this.a, e) : { x: e.x, y: e.y };
    if (dist(this.a, this.b) * ed.view!.z < 3) return;
    const o = ed.o('gradient'), g = this.grad(this.a, this.b);
    if (o.how === 'live') {
      if (l) { this.put({ from: this.a, to: this.b, kind: o.kind }); return; }
      if (this.live) { ed.live({ doc: patchLayer<FillLayer>(ed.doc, this.live, { paint: { t: 'gradient', grad: g } }) }); return; }
      const f = fillLayer(uniqueName(ed.doc, 'Gradient Fill 1'), { t: 'gradient', grad: g }); f.opacity = o.opacity / 100;
      if (!['behind', 'clear'].includes(o.blend)) f.blend = o.blend;
      if (ed.s.sel) f.mask = { m: ed.s.sel, on: true, linked: true, density: 100, feather: 0 };
      this.live = f.id; ed.live({ doc: insertAbove(ed.doc, ed.layer?.id, f), active: [f.id], target: 'pixels', sel: null }); this.a = { ...this.a };
    }
  }
  up() {
    if (this.part) { const l = this.layer(); if (this.off && l && l.paint.t === 'gradient') { const i = this.part.i; this.put({ stops: l.paint.grad.stops.filter((_, k) => k !== i) }); this.sel = -1; ed.setO({ _sel: -1 }, 'gradient'); } this.part = null; ed.commit('Edit Gradient'); return; }
    const a = this.a, b = this.b, o = ed.o('gradient'); this.a = this.b = null;
    if (!a || !b || dist(a, b) * ed.view!.z < 3) { ed.revert(); return; }
    if (o.how === 'live') { this.live = null; ed.commit('Gradient'); return; }
    const t = target('Gradient tool'); if (!t) return;
    const d = ed.doc, px = paintRegion({ t: 'gradient', grad: this.grad(a, b) }, d, 0, 0, 0, d.w, d.h);
    if (!o.trans) for (let i = 3; i < px.length; i += 4) px[i] = 255;
    fillBy(t, new Uint8ClampedArray(d.w * d.h).fill(255), Tiled.from(4, 0, 0, d.w, d.h, px), o.blend, o.opacity / 100, 'Gradient');
  }
  dbl(e: Ev) { const h = this.hit(e), l = this.layer(); if (h && h.k !== 'mid' && l && l.paint.t === 'gradient') { const i = h.k === 'stop' ? h.i : h.k === 'from' ? 0 : l.paint.grad.stops.length - 1, id = l.id; ed.dialog('color', { title: 'Color Stop', color: l.paint.grad.stops[i].color, live: (c: RGBA) => { const q = findLayer(ed.doc, id) as FillLayer; if (q.paint.t === 'gradient') ed.live({ doc: patchLayer<FillLayer>(ed.doc, id, { paint: { t: 'gradient', grad: { ...q.paint.grad, stops: q.paint.grad.stops.map((s, k) => (k === i ? { ...s, color: c } : s)) } } }) }); }, done: () => ed.commit('Edit Gradient'), cancel: () => ed.revert() }); } }
  key(e: KeyboardEvent) { const l = this.layer(); if ((e.key === 'Delete' || e.key === 'Backspace') && l && l.paint.t === 'gradient' && this.sel > 0 && this.sel < l.paint.grad.stops.length - 1) { const i = this.sel; this.put({ stops: l.paint.grad.stops.filter((_, k) => k !== i) }); this.sel = -1; ed.commit('Delete Color Stop'); return true; } return false; }
  opt(id: string, v: unknown) { const l = this.layer(); if (!l || l.paint.t !== 'gradient') return; if (id === 'kind' || id === 'reverse' || id === 'dither' || id === 'interp') { this.put({ [id]: v } as Partial<Gradient>); ed.commit('Edit Gradient'); } if (id === '_stops' && v) { this.put({ stops: v as Stop[] }); ed.commit('Edit Gradient'); } }
  cancel() { this.a = this.b = null; this.part = null; this.live = null; ed.revert(); }
  draw(g: Ov) {
    const l = this.layer();
    if (l && l.paint.t === 'gradient') {
      const q = l.paint.grad, on = (t: number) => ({ x: q.from.x + (q.to.x - q.from.x) * t, y: q.from.y + (q.to.y - q.from.y) * t });
      g.line(q.from, q.to, { stroke: g.tok('--ov-dark'), w: 3 }); g.line(q.from, q.to, { stroke: g.tok('--ov-light') });
      for (let i = 0; i + 1 < q.stops.length; i++) { const s = q.stops[i], n = q.stops[i + 1], t = s.pos + (n.pos - s.pos) * (s.mid ?? 0.5); g.dot(on(q.reverse ? 1 - t : t), 2, {}, 'di'); }
      q.stops.forEach((s, i) => { if (this.off && this.part?.k === 'stop' && this.part.i === i) return; const p = i === 0 ? (q.reverse ? q.to : q.from) : i === q.stops.length - 1 ? (q.reverse ? q.from : q.to) : on(q.reverse ? 1 - s.pos : s.pos); g.circle(p, i === this.sel ? 8 : 6.5, { fill: g.tok('--ov-dark') }); g.circle(p, i === this.sel ? 7 : 5.5, { fill: g.tok('--ov-light') }); g.circle(p, i === this.sel ? 5.5 : 4, { fill: `rgb(${s.color.r},${s.color.g},${s.color.b})` }); });
    } else if (this.a && this.b) { g.line(this.a, this.b, { stroke: g.tok('--ov-dark'), w: 3 }); g.line(this.a, this.b, { stroke: g.tok('--ov-light') }); }
  }
}

const P: ToolDef['ws'] = ['pixel'], TONES: Field = { k: 'sel', id: 'range', label: 'Range', def: 'mids', items: [['shadows', 'Shadows'], ['mids', 'Midtones'], ['highs', 'Highlights']], w: 92 }, EXPO: Field = { k: 'num', id: 'exposure', label: 'Exposure', def: 50, min: 1, max: 100, unit: '%' }, STR: Field = { k: 'num', id: 'strength', label: 'Strength', def: 50, min: 1, max: 100, unit: '%' };
export const F_PATTERN: Field = { k: 'ui', id: 'pattern', ui: 'pattern', def: 'paper' };
const FROM: Field = { k: 'sel', id: 'from', label: 'Sample', def: 'current', items: [['current', 'Current Layer'], ['below', 'Current & Below'], ['all', 'All Layers']], w: 116 };
export const PAINT: ToolDef[] = [
  { id: 'brush', name: 'Brush Tool', icon: 'brush', key: 'B', ws: P, slot: 'brush', make: () => new BrushTool(), brush: { size: 24, hard: 60, spacing: 12 }, altPick: true, help: 'Drag to paint. Shift-click joins with a straight line. [ and ] change the size, { and } the hardness, number keys the opacity.', opts: [F_BRUSH, F_MODE, F_OP, F_POP, F_FLOW, F_AIR, F_SMOOTH, F_PSIZE, SEP, F_SYM, F_SYMN] },
  { id: 'pencil', name: 'Pencil Tool', icon: 'pencil', key: 'B', ws: P, slot: 'brush', make: () => new Pencil(), brush: { size: 1, hard: 100, spacing: 10 }, altPick: true, help: 'Draws hard-edged pixels without anti-aliasing.', opts: [F_BRUSH, F_MODE, F_OP, F_POP, F_SMOOTH, { k: 'bool', id: 'auto', label: 'Auto Erase', def: false }, F_PSIZE, SEP, F_SYM, F_SYMN] },
  { id: 'colorReplace', name: 'Color Replacement Tool', icon: 'colorReplace', key: 'B', ws: P, slot: 'brush', make: () => new ColorReplace(), brush: { size: 40, hard: 100, spacing: 15 }, altPick: true, help: 'Paint the foreground color over a similar color while keeping light and texture.', opts: [F_BRUSH, { k: 'sel', id: 'how', label: 'Mode', def: 'color', items: [['hue', 'Hue'], ['saturation', 'Saturation'], ['color', 'Color'], ['luminosity', 'Luminosity']], w: 92 }, { ...MATCH[0] } as Field, MATCH[1], { ...(MATCH[2] as Extract<Field, { k: 'num' }>), def: 30 }, F_PSIZE] },
  { id: 'mixer', name: 'Mixer Brush Tool', icon: 'mixer', key: 'B', ws: P, slot: 'brush', make: () => new Mixer(), brush: { size: 36, hard: 70, spacing: 8 }, help: 'Paints with a loaded brush that blends into wet paint on the canvas. Alt-click loads a color.', opts: [F_BRUSH, { k: 'num', id: 'wet', label: 'Wet', def: 50, min: 0, max: 100, unit: '%' }, { k: 'num', id: 'loadAmt', label: 'Load', def: 50, min: 1, max: 100, unit: '%' }, { k: 'num', id: 'mix', label: 'Mix', def: 50, min: 0, max: 100, unit: '%' }, F_FLOW, { k: 'bool', id: 'load', label: 'Load After Stroke', def: true }, { k: 'bool', id: 'clean', label: 'Clean After Stroke', def: true }, F_SMOOTH, SAMPLE_ALL, F_PSIZE] },
  { id: 'adjBrush', name: 'Adjustment Brush Tool', icon: 'adjBrush', key: 'B', ws: P, slot: 'brush', make: () => new AdjBrush(), brush: { size: 80, hard: 0, spacing: 12 }, help: 'Paint an adjustment onto part of the picture. Hold Alt to take it away. Tune it in the Adjustments palette.', opts: [{ k: 'icons', id: 'mode', def: 'add', items: [['add', 'Add', 'selAdd'], ['sub', 'Subtract (Alt)', 'selSub']] }, F_BRUSH, { k: 'sel', id: 'adj', label: 'Adjustment', def: 'brightness', w: 132, items: (['brightness', 'levels', 'curves', 'exposure', 'vibrance', 'hueSat', 'colorBalance', 'blackWhite', 'photoFilter', 'dehaze', 'clarity', 'invert'] as AdjKind[]).map((k) => [k, ADJ_NAMES[k]] as const) }, F_OP, F_FLOW, F_PSIZE] },
  { id: 'stamp', name: 'Clone Stamp Tool', icon: 'stamp', key: 'S', ws: P, slot: 'stamp', make: () => new CloneTool(), brush: { size: 48, hard: 40, spacing: 12 }, help: 'Alt-click to set the source, then paint a copy of it.', opts: [F_BRUSH, F_MODE, F_OP, F_POP, F_FLOW, F_AIR, { k: 'bool', id: 'aligned', label: 'Aligned', def: true }, FROM, { k: 'bool', id: 'ghost', label: 'Show Overlay', def: true }, F_PSIZE, SEP, { k: 'btn', label: 'Clone Source...', run: () => ed.dialog('cloneSource') }] },
  { id: 'patternStamp', name: 'Pattern Stamp Tool', icon: 'patternStamp', key: 'S', ws: P, slot: 'stamp', make: () => new PatternStamp(), brush: { size: 48, hard: 40, spacing: 12 }, help: 'Paints with the chosen pattern.', opts: [F_BRUSH, F_MODE, F_OP, F_POP, F_FLOW, F_AIR, F_PATTERN, { k: 'bool', id: 'aligned', label: 'Aligned', def: true }, { k: 'bool', id: 'impress', label: 'Impressionist', def: false }, F_PSIZE] },
  { id: 'historyBrush', name: 'History Brush Tool', icon: 'historyBrush', key: 'Y', ws: P, slot: 'history', make: () => new HistoryBrush(), brush: { size: 40, hard: 30, spacing: 12 }, help: 'Paints back the state marked in the History palette.', opts: [F_BRUSH, F_MODE, F_OP, F_POP, F_FLOW, F_AIR, F_PSIZE] },
  { id: 'artHistory', name: 'Art History Brush Tool', icon: 'artHistory', key: 'Y', ws: P, slot: 'history', make: () => new ArtHistory(), brush: { size: 7, hard: 60, spacing: 25 }, help: 'Repaints the marked history state as stylized strokes.', opts: [F_BRUSH, F_MODE, F_OP, { k: 'sel', id: 'style', label: 'Style', def: 'tightShort', w: 112, items: [['tightShort', 'Tight Short'], ['tightMedium', 'Tight Medium'], ['tightLong', 'Tight Long'], ['looseMedium', 'Loose Medium'], ['looseLong', 'Loose Long'], ['dab', 'Dab'], ['tightCurl', 'Tight Curl'], ['looseCurl', 'Loose Curl']] }, { k: 'num', id: 'area', label: 'Area', def: 50, min: 5, max: 500, unit: 'px' }, { k: 'num', id: 'tol', label: 'Tolerance', def: 0, min: 0, max: 100, unit: '%' }] },
  { id: 'eraser', name: 'Eraser Tool', icon: 'eraser', key: 'E', ws: P, slot: 'eraser', make: () => new Eraser(), brush: { size: 30, hard: 80, spacing: 12 }, help: 'Erases to transparency, or to the background color on a Background layer. Alt erases to history.', opts: [F_BRUSH, { k: 'sel', id: 'kind', label: 'Mode', def: 'brush', items: [['brush', 'Brush'], ['pencil', 'Pencil'], ['block', 'Block']], w: 76 }, F_OP, F_POP, F_FLOW, F_AIR, F_SMOOTH, { k: 'bool', id: 'toHist', label: 'Erase to History', def: false }, F_PSIZE, SEP, F_SYM, F_SYMN] },
  { id: 'bgEraser', name: 'Background Eraser Tool', icon: 'bgEraser', key: 'E', ws: P, slot: 'eraser', make: () => new BgEraser(), brush: { size: 50, hard: 100, spacing: 12 }, help: 'Erases the color under the crosshair and keeps the edges of what is in front.', opts: [F_BRUSH, ...MATCH, { k: 'bool', id: 'protect', label: 'Protect Foreground Color', def: false }, F_PSIZE] },
  { id: 'magicEraser', name: 'Magic Eraser Tool', icon: 'magicEraser', key: 'E', ws: P, slot: 'eraser', make: () => new MagicEraser(), help: 'Click a color to clear it and similar pixels.', opts: [{ k: 'num', id: 'tol', label: 'Tolerance', def: 32, min: 0, max: 255 }, { k: 'bool', id: 'aa', label: 'Anti-alias', def: true }, { k: 'bool', id: 'contig', label: 'Contiguous', def: true }, SAMPLE_ALL, F_OP] },
  { id: 'gradient', name: 'Gradient Tool', icon: 'gradient', key: 'G', ws: P, slot: 'fill', make: () => new GradientTool(), help: 'Drag to set the start and end. Drag the handles to adjust, click the line to add a color, drag a color off the line to remove it.', opts: [{ k: 'sel', id: 'how', label: '', def: 'live', items: [['live', 'Gradient'], ['classic', 'Classic Gradient']], w: 118 }, { k: 'ui', ui: 'gradient', id: '_stops' }, { k: 'icons', id: 'kind', def: 'linear', items: GRADS }, F_MODE, F_OP, { k: 'bool', id: 'reverse', label: 'Reverse', def: false }, { k: 'bool', id: 'dither', label: 'Dither', def: true }, { k: 'bool', id: 'trans', label: 'Transparency', def: true }, { k: 'sel', id: 'interp', label: 'Method', def: 'perceptual', items: [['perceptual', 'Perceptual'], ['linear', 'Linear'], ['classic', 'Classic']], w: 92 }] },
  { id: 'paintBucket', name: 'Paint Bucket Tool', icon: 'paintBucket', key: 'G', ws: P, slot: 'fill', make: () => new Bucket(), altPick: true, help: 'Click to fill similar neighboring pixels.', opts: [{ k: 'sel', id: 'fill', def: 'fg', items: [['fg', 'Foreground'], ['pattern', 'Pattern']], w: 96 }, F_PATTERN, F_MODE, F_OP, { k: 'num', id: 'tol', label: 'Tolerance', def: 32, min: 0, max: 255 }, { k: 'bool', id: 'aa', label: 'Anti-alias', def: true }, { k: 'bool', id: 'contig', label: 'Contiguous', def: true }, SAMPLE_ALL] },
  { id: 'blur', name: 'Blur Tool', icon: 'blur', ws: P, slot: 'focus', make: () => new Focus('blur'), brush: { size: 40, hard: 0, spacing: 10 }, help: 'Softens what you paint over. Going over an area again softens it more.', opts: [F_BRUSH, STR, SAMPLE_ALL, F_PSIZE] },
  { id: 'sharpen', name: 'Sharpen Tool', icon: 'sharpen', ws: P, slot: 'focus', make: () => new Focus('sharpen'), brush: { size: 40, hard: 0, spacing: 14 }, help: 'Raises local contrast along edges.', opts: [F_BRUSH, STR, SAMPLE_ALL, { k: 'bool', id: 'protect', label: 'Protect Detail', def: true }, F_PSIZE] },
  { id: 'smudge', name: 'Smudge Tool', icon: 'smudge', ws: P, slot: 'focus', make: () => new Smudge(), brush: { size: 30, hard: 20, spacing: 8 }, help: 'Drags color along like a finger through wet paint.', opts: [F_BRUSH, STR, SAMPLE_ALL, { k: 'bool', id: 'finger', label: 'Finger Painting', def: false }, F_PSIZE] },
  { id: 'dodge', name: 'Dodge Tool', icon: 'dodge', key: 'O', ws: P, slot: 'tone', make: () => new Tone('dodge'), brush: { size: 65, hard: 0, spacing: 10 }, help: 'Lightens the chosen tones.', opts: [F_BRUSH, TONES, EXPO, F_AIR, { k: 'bool', id: 'protect', label: 'Protect Tones', def: true }, F_PSIZE] },
  { id: 'burn', name: 'Burn Tool', icon: 'burn', key: 'O', ws: P, slot: 'tone', make: () => new Tone('burn'), brush: { size: 65, hard: 0, spacing: 10 }, help: 'Darkens the chosen tones.', opts: [F_BRUSH, TONES, EXPO, F_AIR, { k: 'bool', id: 'protect', label: 'Protect Tones', def: true }, F_PSIZE] },
  { id: 'sponge', name: 'Sponge Tool', icon: 'sponge', key: 'O', ws: P, slot: 'tone', make: () => new Tone('sponge'), brush: { size: 65, hard: 0, spacing: 10 }, help: 'Raises or lowers color strength.', opts: [F_BRUSH, { k: 'sel', id: 'how', label: 'Mode', def: 'desat', items: [['desat', 'Desaturate'], ['sat', 'Saturate']], w: 92 }, { k: 'num', id: 'flow', label: 'Flow', def: 50, min: 1, max: 100, unit: '%' }, F_AIR, { k: 'bool', id: 'vib', label: 'Vibrance', def: true }, F_PSIZE] },
];
