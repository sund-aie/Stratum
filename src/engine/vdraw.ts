/** Draws vector nodes onto a canvas context whose transform already maps document units to pixels. */
import type { Gradient, Paint, Stroke, SubPath, SymbolDef, VMesh, VNode, VPath, VText, WidthPoint } from '../model/types';
import type { BlendMode } from './blend';
import { canvasFrom, makeCanvas, ctxOf, type Ctx } from './canvas';
import { css, mixColor, type RGBA } from './color';
import { gradientLut, sampleStops } from './curves';
import { blendNodes, dimNodes, graphNodes, liveNodes, paintColor } from './expand';
import { corners, grow, matPt, matScale, rng, union, boundsOf, type Pt, type Rect } from './geom';
import { getPattern, patternCanvas } from './lib';
import { Walker, areaOf, flatten, mapSubs, path2D, segAt, segCount, isLine, subsBounds, trace, trimSub, warpSubs, reverseSub, cubicPt } from './path';
import { ARROWS, PROFILES, vbrush } from './presets';
import { drawText, layout } from './text';
import { Tiled } from './tiles';

export interface DrawEnv { /** device pixels per unit */ scale: number; symbols?: readonly SymbolDef[]; /** outlines only */ wire?: string }

const GCO: Partial<Record<BlendMode, GlobalCompositeOperation>> = {
  multiply: 'multiply', screen: 'screen', overlay: 'overlay', darken: 'darken', lighten: 'lighten', colorDodge: 'color-dodge', colorBurn: 'color-burn', hardLight: 'hard-light', softLight: 'soft-light',
  difference: 'difference', exclusion: 'exclusion', hue: 'hue', saturation: 'saturation', color: 'color', luminosity: 'luminosity', linearDodge: 'lighter',
};

/* ---- paint ------------------------------------------------------------- */
function addStops(g: CanvasGradient, gr: Gradient, map: (t: number) => number = (t) => t): void {
  const s = [...gr.stops].sort((a, b) => a.pos - b.pos), at = (t: number) => { const u = map(gr.reverse ? 1 - t : t); g.addColorStop(Math.max(0, Math.min(1, u)), css(sampleStops(s, t, gr.interp))); };
  if (!s.length) return;
  at(0);
  s.forEach((a, i) => { const b = s[i + 1]; at(a.pos); if (b && ((a.mid ?? 0.5) !== 0.5 || (gr.interp && gr.interp !== 'classic'))) for (let k = 1; k < 12; k++) at(a.pos + ((b.pos - a.pos) * k) / 12); });
  at(1);
}
/** A native canvas style, or null when the paint has to be rasterised. */
function style(ctx: Ctx, p: Paint): string | CanvasGradient | CanvasPattern | null {
  if (p.t === 'solid') return css(p.color);
  if (p.t === 'pattern') {
    const d = getPattern(p.id);
    if (!d) return '#888';
    const c = ctx.createPattern(patternCanvas(d), 'repeat')!, a = p.angle, k = p.scale;
    c.setTransform(new DOMMatrix([k * Math.cos(a), k * Math.sin(a), -k * Math.sin(a), k * Math.cos(a), p.x, p.y]));
    return c;
  }
  if (p.t !== 'gradient') return null;
  const { grad: g } = p, { from: a, to: b } = g, r = Math.hypot(b.x - a.x, b.y - a.y) || 1e-3;
  switch (g.kind) {
    case 'linear': { const c = ctx.createLinearGradient(a.x, a.y, b.x, b.y); addStops(c, g); return c; }
    case 'radial': { if (g.aspect && Math.abs(g.aspect - 1) > 1e-3) return null; const c = ctx.createRadialGradient(a.x, a.y, 0, a.x, a.y, r); addStops(c, g); return c; }
    case 'angle': { const c = ctx.createConicGradient(Math.atan2(b.y - a.y, b.x - a.x), a.x, a.y); addStops(c, g); return c; }
    case 'reflected': { const c = ctx.createLinearGradient(2 * a.x - b.x, 2 * a.y - b.y, b.x, b.y); addStops(c, g, (t) => 0.5 - t / 2); addStops(c, g, (t) => 0.5 + t / 2); return c; }
    default: return null;
  }
}
export function fillWith(ctx: Ctx, path: Path2D, p: Paint, rule: CanvasFillRule, box: Rect, env: DrawEnv): void {
  const s = style(ctx, p);
  if (s) { ctx.fillStyle = s; ctx.fill(path, rule); return; }
  ctx.save();
  ctx.clip(path, rule);
  if (p.t === 'gradient' && p.grad.kind === 'radial') {
    const { from: a, to: b, aspect } = p.grad, r = Math.hypot(b.x - a.x, b.y - a.y) || 1e-3, g = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
    addStops(g, p.grad);
    ctx.translate(a.x, a.y); ctx.rotate(Math.atan2(b.y - a.y, b.x - a.x)); ctx.scale(1, aspect ?? 1);
    ctx.fillStyle = g;
    const R = (Math.hypot(box.w, box.h) + Math.hypot(box.x + box.w / 2 - a.x, box.y + box.h / 2 - a.y)) * 2 / Math.min(1, aspect ?? 1);
    ctx.fillRect(-R, -R, 2 * R, 2 * R);
  } else {
    const n = p.t === 'freeform' ? 96 : 384, k = Math.min(1 * env.scale, n / Math.max(box.w, box.h, 1)), w = Math.max(2, Math.ceil(box.w * k)), h = Math.max(2, Math.ceil(box.h * k));
    const c = rasterPaint(p, box, w, h);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    // half a sample of overscan so the interpolated edge stays outside the clip
    ctx.drawImage(c, box.x - box.w / w / 2, box.y - box.h / h / 2, box.w + box.w / w, box.h + box.h / h);
  }
  ctx.restore();
}
const rasters = new WeakMap<Paint, { k: string; c: OffscreenCanvas }>();
function rasterPaint(p: Paint, box: Rect, w: number, h: number): OffscreenCanvas {
  const key = `${box.x},${box.y},${box.w},${box.h},${w},${h}`, hit = rasters.get(p);
  if (hit?.k === key) return hit.c;
  const d = new Uint8ClampedArray(w * h * 4), lut = p.t === 'gradient' ? gradientLut(p.grad.stops, 1024, p.grad.reverse, p.grad.interp) : null;
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) {
    const X = box.x + ((x + 0.5) * box.w) / w, Y = box.y + ((y + 0.5) * box.h) / h;
    if (p.t === 'gradient' && lut) { const j = Math.round(gradT(p.grad, X, Y) * 1023) * 4; d[i] = lut[j]; d[i + 1] = lut[j + 1]; d[i + 2] = lut[j + 2]; d[i + 3] = lut[j + 3]; }
    else if (p.t === 'freeform') { const c = freeform(p.pts, X, Y); d[i] = c.r; d[i + 1] = c.g; d[i + 2] = c.b; d[i + 3] = c.a * 255; }
  }
  const c = canvasFrom(d, w, h);
  rasters.set(p, { k: key, c });
  return c;
}
/** Position of a point along a gradient, clamped to 0..1. */
export function gradT(g: Gradient, x: number, y: number): number {
  const dx = g.to.x - g.from.x, dy = g.to.y - g.from.y, l2 = dx * dx + dy * dy || 1e-9, px = x - g.from.x, py = y - g.from.y, u = (px * dx + py * dy) / l2, v = (-px * dy + py * dx) / l2;
  let t: number;
  switch (g.kind) {
    case 'linear': t = u; break;
    case 'radial': t = Math.hypot(u, v / (g.aspect ?? 1)); break;
    case 'angle': t = Math.atan2(v, u) / (2 * Math.PI); if (t < 0) t += 1; break;
    case 'reflected': t = Math.abs(u); break;
    default: t = Math.abs(u) + Math.abs(v);
  }
  return t < 0 ? 0 : t > 1 ? 1 : t;
}
function freeform(pts: { x: number; y: number; color: RGBA; spread: number }[], x: number, y: number): RGBA {
  let r = 0, g = 0, b = 0, a = 0, s = 0;
  for (const p of pts) { const d = Math.hypot(p.x - x, p.y - y), w = 1 / Math.pow(Math.max(d - p.spread * 0.25, 0.5) , 2.4); r += p.color.r * w; g += p.color.g * w; b += p.color.b * w; a += p.color.a * w; s += w; }
  return s ? { r: r / s, g: g / s, b: b / s, a: a / s } : { r: 0, g: 0, b: 0, a: 0 };
}

/* ---- strokes ----------------------------------------------------------- */
/** Width multiplier on each side at t, eased between the stored points. */
export function widthAt(p: readonly WidthPoint[], t: number): [number, number] {
  if (t <= p[0].t) return [p[0].l, p[0].r];
  for (let i = 1; i < p.length; i++) if (t <= p[i].t) { const a = p[i - 1], b = p[i], u = (t - a.t) / (b.t - a.t || 1), k = u * u * (3 - 2 * u); return [a.l + (b.l - a.l) * k, a.r + (b.r - a.r) * k]; }
  const l = p[p.length - 1];
  return [l.l, l.r];
}
type Poly = Pt[];
const disc = (x: number, y: number, r: number): Poly => { const n = Math.max(8, Math.min(48, Math.ceil(r * 2.5))); return Array.from({ length: n }, (_, i) => ({ x: x + r * Math.cos((i / n) * 2 * Math.PI), y: y + r * Math.sin((i / n) * 2 * Math.PI) })); };
/** Filled outline of a variable-width stroke, as polygons for a non-zero fill. */
export function variableOutline(s: SubPath, width: number, prof: readonly WidthPoint[], cap: Stroke['cap'] = 'butt'): Poly[] {
  const w = new Walker(s, 0.1), out: Poly[] = [];
  if (!w.total) return out;
  const n = Math.max(24, Math.min(1500, Math.ceil(w.total / 2))), L: Pt[] = [], R: Pt[] = [], ds = new Set<number>();
  for (let i = 0; i <= n; i++) ds.add((i / n) * w.total);
  w.f.forEach((_, i) => { if (i && i < w.f.length - 1) { ds.add(w.l[i] - 1e-3); ds.add(w.l[i] + 1e-3); } });
  const list = [...ds].filter((d) => d >= 0 && d <= w.total).sort((a, b) => a - b);
  let lt: Pt | null = null;
  for (const d of list) {
    const p = w.at(Math.min(d, w.total - 1e-6)), [l, r] = widthAt(prof, d / w.total);
    if (lt && lt.x * p.tx + lt.y * p.ty < 0.95) out.push(disc(p.x, p.y, Math.min(l, r) * width));
    lt = { x: p.tx, y: p.ty };
    L.push({ x: p.x + p.ty * l * width, y: p.y - p.tx * l * width }); R.push({ x: p.x - p.ty * r * width, y: p.y + p.tx * r * width });
  }
  // short quads rather than one ring, so folds on tight bends stay filled
  for (let i = 0; i + 1 < L.length; i++) { const q = [L[i], L[i + 1], R[i + 1], R[i]]; let a = 0; for (let k = 0; k < 4; k++) a += q[k].x * q[(k + 1) % 4].y - q[(k + 1) % 4].x * q[k].y; if (Math.abs(a) > 1e-9) out.push(a < 0 ? q.reverse() : q); }
  if (cap === 'round' && !s.closed) for (const t of [0, 1]) { const p = w.at(t * w.total), [l, r] = widthAt(prof, t); out.push(disc(p.x, p.y, ((l + r) / 2) * width)); }
  return out;
}
/** Art for brushed strokes, as filled regions with an opacity. */
export function brushArt(s: SubPath, st: Stroke): { subs: SubPath[]; op: number }[] {
  const b = vbrush(st.brush), w = new Walker(s, 0.2), W = st.width * (st.brushScale ?? 1);
  if (!b || !w.total) return [];
  const along = (p: Pt, d0: number, len: number, h: number): Pt => { const q = w.at(d0 + p.x * len); return { x: q.x - q.ty * p.y * h, y: q.y + q.tx * p.y * h }; };
  switch (b.k) {
    case 'calligraphic': {
      const r = (b.size * W) / 2, a = (b.angle * Math.PI) / 180, nib = Array.from({ length: 20 }, (_, i) => { const t = (i / 20) * 2 * Math.PI, u = r * Math.cos(t), v = r * b.round * Math.sin(t); return { x: u * Math.cos(a) + v * Math.sin(a), y: -u * Math.sin(a) + v * Math.cos(a) }; });
      const n = Math.max(2, Math.ceil(w.total / Math.max(0.75, r * b.round * 0.6))), polys: SubPath[] = [];
      let last: Pt | null = null;
      for (let i = 0; i <= n; i++) { const p = w.at((i / n) * w.total); if (last) polys.push(hull([...nib.map((q) => ({ x: q.x + last!.x, y: q.y + last!.y })), ...nib.map((q) => ({ x: q.x + p.x, y: q.y + p.y }))])); last = p; }
      return [{ subs: polys, op: 1 }];
    }
    case 'art': return [{ subs: warpSubs(b.art, (p) => along({ x: Math.max(0, Math.min(1, p.x)), y: p.y }, 0, w.total, W * 10), Math.min(8, 1 + Math.ceil(w.total / 60))), op: 1 }];
    case 'pattern': {
      const len = b.len * W * 4, n = Math.max(1, Math.round(w.total / len)), l = w.total / n, out: SubPath[] = [];
      for (let i = 0; i < n; i++) out.push(...warpSubs(b.tile, (p) => along({ x: p.x / b.len, y: p.y }, i * l, l, W * 4), 2));
      return [{ subs: out, op: 1 }];
    }
    case 'scatter': {
      const r = rng(Math.round(w.total * 7 + s.pts.length)), out: { subs: SubPath[]; op: number }[] = [], base = W * 8, subs: SubPath[] = [];
      for (let d = 0; d < w.total;) { const k = (b.size[0] + r() * (b.size[1] - b.size[0])) * base, p = w.at(d), o = (r() - 0.5) * 2 * b.scatter * base, a = ((r() - 0.5) * 2 * b.rot * Math.PI) / 180 + Math.atan2(p.ty, p.tx); subs.push(...mapSubs(b.art, [k * Math.cos(a), k * Math.sin(a), -k * Math.sin(a), k * Math.cos(a), p.x - p.ty * o, p.y + p.tx * o])); d += Math.max(1, b.spacing * base * (0.7 + r() * 0.6)); }
      out.push({ subs, op: 1 });
      return out;
    }
    case 'bristle': {
      const r = rng(41), out: { subs: SubPath[]; op: number }[] = [];
      for (let i = 0; i < b.n; i++) { const o = ((i / (b.n - 1)) * 2 - 1) * b.spread * W * 4, a = r() * 0.12, z = 1 - r() * 0.15, th = W * (0.12 + r() * 0.5), n = Math.max(6, Math.ceil(w.total / 6)), prof = [{ t: 0, l: 0.1, r: 0.1 }, { t: 0.1, l: 1, r: 1 }, { t: 0.9, l: 0.8, r: 0.8 }, { t: 1, l: 0, r: 0 }]; const line: SubPath = { closed: false, pts: Array.from({ length: n + 1 }, (_, k) => { const q = w.at((a + (z - a) * (k / n)) * w.total); return { x: q.x - q.ty * o, y: q.y + q.tx * o, ix: 0, iy: 0, ox: 0, oy: 0 }; }) }; out.push({ subs: variableOutline(line, th, prof).map((p) => ({ closed: true, pts: p.map((q) => ({ ...q, ix: 0, iy: 0, ox: 0, oy: 0 })) })), op: b.op }); }
      return out;
    }
  }
}
function hull(p: Pt[]): SubPath {
  p.sort((a, b) => a.x - b.x || a.y - b.y);
  const half = (q: Pt[]) => { const h: Pt[] = []; for (const v of q) { while (h.length > 1 && (h[h.length - 1].x - h[h.length - 2].x) * (v.y - h[h.length - 2].y) - (h[h.length - 1].y - h[h.length - 2].y) * (v.x - h[h.length - 2].x) <= 0) h.pop(); h.push(v); } h.pop(); return h; };
  return { closed: true, pts: [...half(p), ...half(p.slice().reverse())].map((q) => ({ ...q, ix: 0, iy: 0, ox: 0, oy: 0 })) };
}
const polyPath = (ps: readonly Poly[]): Path2D => { const p = new Path2D(); for (const q of ps) { p.moveTo(q[0].x, q[0].y); for (let i = 1; i < q.length; i++) p.lineTo(q[i].x, q[i].y); p.closePath(); } return p; };

export function drawStroke(ctx: Ctx, subs0: readonly SubPath[], st: Stroke, env: DrawEnv, rule: CanvasFillRule = 'nonzero'): void {
  if (st.width <= 0) return;
  const box = grow(subsBounds(subs0) ?? { x: 0, y: 0, w: 1, h: 1 }, st.width * 6);
  const flat = style(ctx, st.paint) ?? css(paintColor(st.paint) ?? { r: 0, g: 0, b: 0, a: 1 });
  if (st.brush && vbrush(st.brush)) { ctx.fillStyle = flat; for (const s of subs0) for (const a of brushArt(s, st)) { const g = ctx.globalAlpha; ctx.globalAlpha = g * a.op; const p = new Path2D(); trace(p, a.subs); ctx.fill(p); ctx.globalAlpha = g; } return; }
  let subs: readonly SubPath[] = subs0;
  const heads: { p: Path2D; open: boolean }[] = [];
  if (st.start || st.end) subs = subs0.map((s) => {
    if (s.closed || !segCount(s)) return s;
    const w = new Walker(s), k = st.width * (st.arrowScale ?? 1);
    let a = 0, b = w.total;
    for (const [id, end] of [[st.start, false], [st.end, true]] as const) {
      const h = ARROWS.find((q) => q.id === id);
      if (!h) continue;
      const inset = Math.min(h.inset * k, w.total * 0.45), tip = w.at(end ? w.total : 0), base = w.at(end ? w.total - inset : inset), an = Math.atan2(tip.y - base.y, tip.x - base.x);
      if (end) b = w.total - inset; else a = inset;
      const p = new Path2D(); trace(p, mapSubs(h.subs, [k * Math.cos(an), k * Math.sin(an), -k * Math.sin(an), k * Math.cos(an), tip.x, tip.y])); heads.push({ p, open: !!h.open });
    }
    return trimSub(s, a, b);
  });
  if (st.profile) { ctx.fillStyle = flat; for (const s of subs) ctx.fill(polyPath(variableOutline(s, st.width, st.profile, st.cap))); }
  else {
    const p = path2D(subs);
    ctx.save();
    ctx.strokeStyle = flat; ctx.lineCap = st.cap; ctx.lineJoin = st.join; ctx.miterLimit = st.miter;
    if (st.dash.some((d) => d > 0)) { ctx.setLineDash(st.dash); ctx.lineDashOffset = st.dashOff ?? 0; }
    const closed = subs.some((s) => s.closed);
    if (st.align === 'center' || !closed) { ctx.lineWidth = st.width; ctx.stroke(p); }
    else {
      if (st.align === 'inside') ctx.clip(p, rule);
      else { const q = new Path2D(); const b = grow(box, st.width * 20 + 50); q.rect(b.x, b.y, b.w, b.h); q.addPath(p); ctx.clip(q, 'evenodd'); }
      ctx.lineWidth = st.width * 2; ctx.stroke(p);
    }
    ctx.restore();
  }
  for (const h of heads) { if (h.open) { ctx.save(); ctx.strokeStyle = flat; ctx.lineWidth = st.width; ctx.lineCap = st.cap; ctx.lineJoin = st.join; ctx.stroke(h.p); ctx.restore(); } else { ctx.fillStyle = flat; ctx.fill(h.p); } }
}
export const profileOf = (id: string): WidthPoint[] | undefined => PROFILES.find((p) => p.id === id)?.pts;

/* ---- nodes ------------------------------------------------------------- */
const imgs = new WeakMap<Tiled, OffscreenCanvas>();
export function tiledCanvas(px: Tiled, w: number, h: number): OffscreenCanvas { let c = imgs.get(px); if (!c) imgs.set(px, (c = canvasFrom(px.read(0, 0, w, h), w, h))); return c; }

export function drawNode(ctx: Ctx, n: VNode, env: DrawEnv): void {
  if (n.hidden || n.opacity <= 0 || (n.t === 'path' && n.guide)) return;
  if (env.wire) { drawWire(ctx, n, env); return; }
  const op = ctx.globalAlpha, gco = ctx.globalCompositeOperation;
  // an object made of overlapping parts fades as a whole
  const parts = n.t === 'path' ? (n.fill ? 1 : 0) + (n.stroke ? 1 : 0) : n.t === 'text' || n.t === 'image' ? 1 : 2;
  if (n.opacity < 1 && parts > 1) {
    const m = ctx.getTransform(), W = ctx.canvas.width, H = ctx.canvas.height, c = makeCanvas(W, H), x = ctxOf(c);
    x.setTransform(m);
    body(x, n, env);
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = op * n.opacity; ctx.globalCompositeOperation = GCO[n.blend] ?? 'source-over'; ctx.drawImage(c, 0, 0); ctx.restore();
    return;
  }
  ctx.globalAlpha = op * n.opacity;
  if (n.blend !== 'normal') ctx.globalCompositeOperation = GCO[n.blend] ?? 'source-over';
  body(ctx, n, env);
  ctx.globalAlpha = op; ctx.globalCompositeOperation = gco;
}
function body(ctx: Ctx, n: VNode, env: DrawEnv): void {
  switch (n.t) {
    case 'path': {
      const rule: CanvasFillRule = n.rule === 'evenodd' ? 'evenodd' : 'nonzero';
      if (n.fill) fillWith(ctx, path2D(n.subs), n.fill, rule, subsBounds(n.subs) ?? { x: 0, y: 0, w: 1, h: 1 }, env);
      if (n.stroke) drawStroke(ctx, n.subs, n.stroke, env, rule);
      return;
    }
    case 'group': {
      if (!n.clip || n.kids.length < 2) { for (const k of n.kids) drawNode(ctx, k, env); return; }
      // the topmost object masks the ones below it
      const mask = n.kids[n.kids.length - 1];
      ctx.save();
      const p = new Path2D(); for (const q of clipSubs(mask)) trace(p, [q]);
      ctx.clip(p, mask.t === 'path' && mask.rule === 'evenodd' ? 'evenodd' : 'nonzero');
      for (const k of n.kids.slice(0, -1)) drawNode(ctx, k, env);
      ctx.restore();
      if (mask.t === 'path' && (mask.stroke || mask.fill)) body(ctx, { ...mask, fill: null }, env);
      return;
    }
    case 'text': {
      ctx.save(); ctx.transform(...n.m); drawText(ctx, n);
      if (n.stroke) { ctx.strokeStyle = css(paintColor(n.stroke.paint)!); ctx.lineWidth = n.stroke.width / matScale(n.m); ctx.lineJoin = n.stroke.join; drawText(ctx, n, undefined, true); }
      ctx.restore(); return;
    }
    case 'image': ctx.save(); ctx.transform(...n.m); ctx.imageSmoothingEnabled = env.scale * matScale(n.m) < 3; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(tiledCanvas(n.px, n.w, n.h), 0, 0); ctx.restore(); return;
    case 'symbols': {
      const d = env.symbols?.find((s) => s.id === n.sym);
      if (!d) return;
      for (const it of n.items) {
        ctx.save(); const a = ctx.globalAlpha; ctx.globalAlpha = a * it.op; ctx.transform(...it.m);
        drawNode(ctx, it.tint && it.tintAmt ? tintNode(d.node, it.tint, it.tintAmt) : d.node, { ...env, scale: env.scale * matScale(it.m) });
        ctx.restore();
      }
      return;
    }
    case 'blend': for (const k of blendNodes(n)) drawNode(ctx, k, env); return;
    case 'live': for (const k of liveNodes(n)) drawNode(ctx, k, env); return;
    case 'graph': for (const k of graphNodes(n)) drawNode(ctx, k, env); return;
    case 'dim': for (const k of dimNodes(n)) drawNode(ctx, k, env); return;
    case 'mesh': drawMesh(ctx, n, env); return;
  }
}
export function clipSubs(n: VNode): SubPath[] { return n.t === 'path' ? n.subs : n.t === 'group' ? n.kids.flatMap(clipSubs) : []; }
export function tintNode(n: VNode, c: RGBA, k: number): VNode {
  const p = (q: Paint | null): Paint | null => (!q ? q : q.t === 'solid' ? { t: 'solid', color: mixColor(q.color, c, k) } : q.t === 'gradient' ? { ...q, grad: { ...q.grad, stops: q.grad.stops.map((s) => ({ ...s, color: mixColor(s.color, c, k) })) } } : q);
  if (n.t === 'path') return { ...n, fill: p(n.fill), stroke: n.stroke && { ...n.stroke, paint: p(n.stroke.paint)! } };
  if (n.t === 'group') return { ...n, kids: n.kids.map((q) => tintNode(q, c, k)) };
  if (n.t === 'text') return { ...n, runs: n.runs.map((r) => ({ ...r, st: { ...r.st, color: mixColor(r.st.color, c, k) } })) };
  return n;
}
function drawWire(ctx: Ctx, n: VNode, env: DrawEnv): void {
  ctx.save(); ctx.strokeStyle = env.wire!; ctx.lineWidth = 1 / env.scale;
  const kids = n.t === 'group' || n.t === 'blend' ? n.kids : n.t === 'live' ? n.paths : n.t === 'graph' ? graphNodes(n) : n.t === 'dim' ? dimNodes(n) : null;
  if (kids) for (const k of kids) drawWire(ctx, k, env);
  else if (n.t === 'path') ctx.stroke(path2D(n.subs));
  else if (n.t === 'text') { ctx.transform(...n.m); drawText(ctx, n, env.wire); }
  else { const b = nodeBounds(n); if (b) ctx.strokeRect(b.x, b.y, b.w, b.h); }
  ctx.restore();
}

/* ---- mesh -------------------------------------------------------------- */
/** Point on a mesh patch (Coons surface over its four boundary curves). */
export function meshPt(m: VMesh, r: number, c: number, u: number, v: number): Pt {
  const W = m.cols + 1, n = m.nodes, a = n[r * W + c], b = n[r * W + c + 1], d = n[(r + 1) * W + c], e = n[(r + 1) * W + c + 1];
  const cb = (p: Pt, h: Pt, q: Pt, k: Pt, t: number) => cubicPt([p.x, p.y, p.x + h.x, p.y + h.y, q.x + k.x, q.y + k.y, q.x, q.y], t);
  const T = cb(a, a.h[0], b, b.h[2], u), B = cb(d, d.h[0], e, e.h[2], u), Lf = cb(a, a.h[1], d, d.h[3], v), R = cb(b, b.h[1], e, e.h[3], v);
  const f = (k: 'x' | 'y') => (1 - v) * T[k] + v * B[k] + (1 - u) * Lf[k] + u * R[k] - ((1 - u) * (1 - v) * a[k] + u * (1 - v) * b[k] + (1 - u) * v * d[k] + u * v * e[k]);
  return { x: f('x'), y: f('y') };
}
function drawMesh(ctx: Ctx, m: VMesh, env: DrawEnv): void {
  const W = m.cols + 1, sm = (t: number) => t * t * (3 - 2 * t);
  ctx.save();
  if (m.clip) ctx.clip(path2D(m.clip));
  for (let r = 0; r < m.rows; r++) for (let c = 0; c < m.cols; c++) {
    const n = [m.nodes[r * W + c], m.nodes[r * W + c + 1], m.nodes[(r + 1) * W + c], m.nodes[(r + 1) * W + c + 1]], b = boundsOf(n)!, N = Math.max(6, Math.min(28, Math.ceil((Math.max(b.w, b.h) * env.scale) / 9)));
    const g: Pt[][] = []; for (let j = 0; j <= N; j++) { g.push([]); for (let i = 0; i <= N; i++) g[j].push(meshPt(m, r, c, i / N, j / N)); }
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const u = sm((i + 0.5) / N), v = sm((j + 0.5) / N), col = css(mixColor(mixColor(n[0].color, n[1].color, u), mixColor(n[2].color, n[3].color, u), v));
      ctx.fillStyle = col; ctx.strokeStyle = col; ctx.lineWidth = 1 / env.scale; ctx.beginPath(); ctx.moveTo(g[j][i].x, g[j][i].y); ctx.lineTo(g[j][i + 1].x, g[j][i + 1].y); ctx.lineTo(g[j + 1][i + 1].x, g[j + 1][i + 1].y); ctx.lineTo(g[j + 1][i].x, g[j + 1][i].y); ctx.closePath(); ctx.fill(); ctx.stroke();
    }
  }
  ctx.restore();
}

/* ---- bounds ------------------------------------------------------------ */
const bcache = new WeakMap<VNode, Rect | null>();
/** Geometric bounds, without stroke thickness. */
export function nodeBounds(n: VNode, symbols?: readonly SymbolDef[]): Rect | null {
  if (n.t !== 'symbols' && n.t !== 'group') { const h = bcache.get(n); if (h !== undefined) return h; }
  let r: Rect | null = null;
  switch (n.t) {
    case 'path': r = subsBounds(n.subs); break;
    case 'group': r = n.clip && n.kids.length ? nodeBounds(n.kids[n.kids.length - 1], symbols) : n.kids.reduce<Rect | null>((a, k) => union(a, nodeBounds(k, symbols)), null); break;
    case 'text': r = boundsOf(corners(layout(n).bounds).map((p) => matPt(n.m, p))); break;
    case 'image': r = boundsOf(corners({ x: 0, y: 0, w: n.w, h: n.h }).map((p) => matPt(n.m, p))); break;
    case 'symbols': { const d = symbols?.find((s) => s.id === n.sym); if (d) for (const i of n.items) r = union(r, boundsOf(corners(d.bounds).map((p) => matPt(i.m, p)))); else r = boundsOf(n.items.map((i) => ({ x: i.m[4], y: i.m[5] }))); break; }
    case 'blend': r = [...n.kids, ...(n.spine ? blendNodes(n) : [])].reduce<Rect | null>((a, k) => union(a, nodeBounds(k)), null); break;
    case 'live': r = n.paths.reduce<Rect | null>((a, k) => union(a, nodeBounds(k)), null); break;
    case 'graph': r = graphNodes(n).reduce<Rect | null>((a, k) => union(a, nodeBounds(k)), n.rect); break;
    case 'dim': r = dimNodes(n).reduce<Rect | null>((a, k) => union(a, nodeBounds(k)), null); break;
    case 'mesh': r = boundsOf(n.nodes.flatMap((q) => [q, ...q.h.map((h) => ({ x: q.x + h.x, y: q.y + h.y }))])); break;
  }
  if (n.t !== 'symbols' && n.t !== 'group') bcache.set(n, r);
  return r;
}
/** Bounds of everything the node paints. */
export function inkBounds(n: VNode, symbols?: readonly SymbolDef[]): Rect | null {
  const b = nodeBounds(n, symbols);
  if (!b) return null;
  let m = 0;
  if (n.t === 'path' && n.stroke) { const s = n.stroke, k = s.brush ? 12 * (s.brushScale ?? 1) : s.join === 'miter' ? Math.min(4, s.miter) : 1; m = s.width * k * (s.align === 'center' ? 1 : 2) + (s.start || s.end ? s.width * 6 * (s.arrowScale ?? 1) : 0); if (s.profile) m = Math.max(m, s.width * 2 * Math.max(...s.profile.map((p) => Math.max(p.l, p.r)))); }
  else if (n.t === 'text') m = 2 + n.runs.reduce((a, r) => Math.max(a, r.st.size), 0) * matScale(n.m) * (n.warp ? 1.5 : 0.35);
  else if (n.t === 'group' || n.t === 'blend') return grow((n.t === 'group' ? n.kids : blendNodes(n)).reduce<Rect | null>((a, k) => union(a, inkBounds(k, symbols)), null) ?? b, 1);
  else m = 4;
  return grow(b, m + 1);
}
export { areaOf, flatten, isLine, reverseSub, segAt };
export type { VPath, VText };
