/** Text layout: point, area and path type with per-run styles. Positions are in the text's own space. */
import type { SubPath, TextRun, TextStyle, VText, WarpSpec } from '../model/types';
import { measureCtx, withCanvas, type Ctx } from './canvas';
import { css, type RGBA } from './color';
import { union, type Mat, type Pt, type Rect } from './geom';
import { Walker, flatPts, mapSubs, path2D, warpSubs } from './path';
import { outline } from './trace';

export const defaultStyle = (color: RGBA): TextStyle => ({ font: 'Arial', weight: 400, italic: false, size: 24, leading: null, tracking: 0, kern: true, baseline: 0, hScale: 1, vScale: 1, color });
export interface Glyph { i: number; s: string; x: number; y: number; w: number; st: TextStyle; size: number; rot: number; line: number }
export interface Line { x: number; y: number; w: number; asc: number; desc: number; a: number; b: number }
export interface Layout { glyphs: Glyph[]; lines: Line[]; bounds: Rect; overflow: boolean }

export const textOf = (t: VText): string => t.runs.map((r) => r.s).join('');
/** Style of the character at an index (the one before it at a boundary, as typing continues that style). */
export function styleAt(t: VText, i: number): TextStyle {
  let p = 0;
  for (const r of t.runs) { if (i <= p + r.s.length && r.s.length) return r.st; p += r.s.length; }
  return t.runs[t.runs.length - 1].st;
}
const sliceRuns = (runs: readonly TextRun[], a: number, b: number): TextRun[] => {
  const out: TextRun[] = [];
  let p = 0;
  for (const r of runs) { const s = r.s.slice(Math.max(0, a - p), Math.max(0, b - p)); if (s) out.push({ s, st: r.st }); p += r.s.length; }
  return out;
};
/** Replace [a, b) with a string. New text takes the style of the character before it unless one is given. */
export function spliceText(runs: readonly TextRun[], a: number, b: number, s: string, st?: TextStyle): TextRun[] {
  const head = sliceRuns(runs, 0, a), tail = sliceRuns(runs, b, Infinity), z = st ?? head[head.length - 1]?.st ?? runs[0].st, out: TextRun[] = [];
  for (const r of [...head, { s, st: z }, ...tail]) { if (!r.s) continue; const l = out[out.length - 1]; if (l && l.st === r.st) l.s += r.s; else out.push({ ...r }); }
  return out.length ? out : [{ s: '', st: z }];
}
/** Apply a style patch to [a, b), or to everything when the range is empty. */
export function restyle(runs: TextRun[], a: number, b: number, patch: Partial<TextStyle>): TextRun[] {
  const total = runs.reduce((n, r) => n + r.s.length, 0);
  if (a >= b) { a = 0; b = total; }
  if (!total) return runs.map((r) => ({ s: r.s, st: { ...r.st, ...patch } }));
  const out: TextRun[] = [];
  let p = 0;
  for (const r of runs) {
    const e = p + r.s.length, x = Math.max(p, a), y = Math.min(e, b);
    if (x >= y) out.push(r);
    else {
      if (x > p) out.push({ s: r.s.slice(0, x - p), st: r.st });
      out.push({ s: r.s.slice(x - p, y - p), st: { ...r.st, ...patch } });
      if (y < e) out.push({ s: r.s.slice(y - p), st: r.st });
    }
    p = e;
  }
  return out;
}

const fontOf = (s: TextStyle, size: number) => `${s.italic ? 'italic ' : ''}${s.weight} ${size}px "${s.font}", sans-serif`;
const metric = new Map<string, { asc: number; desc: number }>();
function metrics(s: TextStyle): { asc: number; desc: number } {
  const k = `${s.font}|${s.weight}|${s.italic}`;
  let m = metric.get(k);
  if (!m) { const c = measureCtx(); c.font = fontOf(s, 100); const q = c.measureText('Hg'); m = { asc: (q.fontBoundingBoxAscent || 90) / 100, desc: (q.fontBoundingBoxDescent || 22) / 100 }; metric.set(k, m); }
  return m;
}
/** Fonts can finish loading after a first layout; drop everything measured so far. */
export function fontsChanged(): void { metric.clear(); widths.clear(); cache = new WeakMap(); outlines = new WeakMap(); }
const widths = new Map<string, number>();
function width(font: string, s: string, kern: boolean): number {
  const k = `${font}|${kern ? 1 : 0}|${s}`;
  let w = widths.get(k);
  if (w === undefined) { const c = measureCtx(); c.font = font; c.fontKerning = kern ? 'normal' : 'none'; w = c.measureText(s).width; if (widths.size > 20000) widths.clear(); widths.set(k, w); }
  return w;
}

interface Ch { i: number; s: string; st: TextStyle; size: number; dy: number; w: number }
/** Characters with their advances; kerning comes from measuring growing prefixes of each word. */
function shape(t: VText): Ch[] {
  const out: Ch[] = [];
  let base = 0;
  for (const r of t.runs) {
    const st = r.st, k = st.pos ? 0.583 : 1, dy = -st.baseline - (st.pos === 'super' ? st.size * 0.333 : st.pos === 'sub' ? -st.size * 0.333 : 0);
    let word: Ch[] = [], prefix = '', acc = 0;
    const flush = () => { word = []; prefix = ''; acc = 0; };
    let off = 0;
    for (const g of r.s) {
      const i = base + off;
      off += g.length;
      if (g === '\n') { flush(); out.push({ i, s: '\n', st, size: st.size, dy, w: 0 }); continue; }
      let s = g, size = st.size * k;
      if (st.caps === 'all') s = g.toUpperCase();
      else if (st.caps === 'small' && g !== g.toUpperCase()) { s = g.toUpperCase(); size *= 0.7; }
      const font = fontOf(st, 100), sp = /\s/.test(g);
      if (sp) flush();
      prefix += s;
      const tot = (width(font, prefix, st.kern) * size) / 100, w = tot - acc;
      acc = tot;
      const c: Ch = { i, s, st, size, dy, w: w * st.hScale + (st.tracking * st.size) / 1000 };
      word.push(c); out.push(c);
      if (sp) flush();
    }
    base += r.s.length;
  }
  return out;
}
const lead = (c: readonly Ch[], fallback: TextStyle) => c.reduce((m, x) => Math.max(m, x.st.leading ?? x.st.size * 1.2), c.length ? 0 : fallback.leading ?? fallback.size * 1.2);
const ascent = (c: readonly Ch[], fallback: TextStyle) => c.reduce((m, x) => Math.max(m, metrics(x.st).asc * x.st.size), c.length ? 0 : metrics(fallback).asc * fallback.size);
const descent = (c: readonly Ch[], fallback: TextStyle) => c.reduce((m, x) => Math.max(m, metrics(x.st).desc * x.st.size), c.length ? 0 : metrics(fallback).desc * fallback.size);

let cache = new WeakMap<VText, Layout>();
export function layout(t: VText): Layout {
  let l = cache.get(t);
  if (!l) cache.set(t, (l = build(t)));
  return l;
}
function build(t: VText): Layout {
  const cs = shape(t), st0 = t.runs[0].st, total = textOf(t).length;
  if (t.kind === 'path' && t.path) return onPath(t, cs);
  // paragraphs, then lines
  const paras: { c: Ch[]; end: number }[] = [{ c: [], end: 0 }];
  for (const c of cs) { if (c.s === '\n') { paras[paras.length - 1].end = c.i; paras.push({ c: [], end: 0 }); } else paras[paras.length - 1].c.push(c); }
  paras[paras.length - 1].end = total;
  const glyphs: Glyph[] = [], lines: Line[] = [];
  let y = 0, overflow = false, first = true, start = 0;
  const area = t.kind === 'area', poly = area && t.area ? t.area.map((s) => flatPts(s, 0.5)) : null;
  const box = poly ? polyBox(poly) : { x: 0, y: 0, w: t.w, h: t.h };
  const place = (c: Ch[], a: number, b: number, last: boolean, x0: number, avail: number) => {
    const L = lead(c, styleAt(t, a)), asc = ascent(c, styleAt(t, a)), desc = descent(c, styleAt(t, a));
    if (first) y = area ? (t.vertical ? 0 : box.y + asc) : 0; else y += L;
    let w = c.reduce((s, q) => s + q.w, 0);
    let vis = c.length;
    while (vis && /\s/.test(c[vis - 1].s)) vis--;
    const trim = c.slice(0, vis).reduce((s, q) => s + q.w, 0);
    let gap = 0, x = x0;
    const W = area ? avail : 0;
    if (t.align === 'center') x += area ? (W - trim) / 2 : -w / 2;
    else if (t.align === 'right') x += area ? W - trim : -w;
    else if (t.align === 'justify' && area && !last) { const sp = c.slice(0, vis).filter((q) => q.s === ' ').length; if (sp) gap = (W - trim) / sp; }
    const lx = x;
    for (const q of c) { glyphs.push({ i: q.i, s: q.s, x, y: y + q.dy, w: q.w, st: q.st, size: q.size, rot: 0, line: lines.length }); x += q.w + (q.s === ' ' ? gap : 0); }
    w = x - lx;
    lines.push({ x: lx, y, w, asc, desc, a, b });
    first = false;
  };
  for (const p of paras) {
    if (!area) { place(p.c, start, p.end, true, 0, 0); start = p.end + 1; continue; }
    let i = 0, a = start;
    const extent = t.vertical ? box.h : box.w;
    do {
      const probe = p.c.slice(i, i + 1), ln = lead(probe, styleAt(t, a)), ny = first ? box.y + ascent(probe, styleAt(t, a)) : y + ln;
      const span = poly ? widest(poly, ny - st0.size * 0.7, ny + st0.size * 0.2) : { x: 0, w: extent };
      if (!t.vertical && ny + descent(probe, styleAt(t, a)) * 0.6 > box.y + box.h) { overflow = p.c.length > i || overflow; if (p.c.length > i) { start = p.end + 1; break; } }
      const room = (span?.w ?? 0) - (t.indent && i === 0 ? t.indent : 0);
      let w = 0, j = i, brk = -1;
      while (j < p.c.length) { if (/\s/.test(p.c[j].s)) brk = j + 1; else if (w + p.c[j].w > room + 0.01) break; w += p.c[j].w; if (p.c[j].s === '-') brk = j + 1; j++; }
      if (j < p.c.length) { if (brk > i) j = brk; else if (j === i) j = i + 1; }
      const b = j < p.c.length ? p.c[j].i : p.end;
      place(p.c.slice(i, j), a, b, j >= p.c.length, (span?.x ?? 0) + (t.indent && i === 0 ? t.indent : 0), room);
      a = b; i = j;
    } while (i < p.c.length);
    y += t.after ?? 0;
    start = p.end + 1;
  }
  let g = glyphs, ls = lines;
  if (t.vertical) {
    // stack each line downwards, lines running right to left, glyphs upright and centred on the column
    g = glyphs.map((q) => ({ ...q }));
    const cum = new Map<number, number>();
    const len = lines.map((_, k) => glyphs.filter((q) => q.line === k).reduce((s, q) => s + q.size + (q.st.tracking * q.st.size) / 1000, 0));
    for (const q of g) {
      const adv = q.size + (q.st.tracking * q.st.size) / 1000, d = cum.get(q.line) ?? (t.align === 'center' ? -len[q.line] / 2 : t.align === 'right' ? -len[q.line] : 0);
      const cx = -lines[q.line].y + (area ? t.w - st0.size * 0.6 : 0);
      q.x = cx - q.w / 2; q.y = d + metrics(q.st).asc * q.size * 0.92; cum.set(q.line, d + adv);
    }
    ls = lines.map((l, k) => ({ ...l, x: -l.y - l.asc / 2, y: len[k], w: l.asc }));
  }
  let r: Rect | null = null;
  if (t.vertical) for (const q of g) r = union(r, { x: q.x, y: q.y - q.size, w: Math.max(1, q.w), h: q.size * 1.25 });
  else for (const l of lines) r = union(r, { x: l.x, y: l.y - l.asc, w: Math.max(1, l.w), h: l.asc + l.desc });
  if (area) r = union(r, box);
  return { glyphs: g, lines: ls, bounds: r ?? { x: 0, y: -st0.size, w: 1, h: st0.size * 1.2 }, overflow };
}
function polyBox(p: Pt[][]): Rect { const a = p.flat(), x = a.map((q) => q.x), y = a.map((q) => q.y), l = Math.min(...x), t = Math.min(...y); return { x: l, y: t, w: Math.max(...x) - l, h: Math.max(...y) - t }; }
/** Widest horizontal interval that stays inside the shape between two heights. */
function widest(poly: Pt[][], y0: number, y1: number): { x: number; w: number } | null {
  const cut = (y: number) => {
    const xs: number[] = [];
    for (const p of poly) for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; if (a.y > y !== b.y > y) xs.push(((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x); }
    xs.sort((a, b) => a - b);
    const o: [number, number][] = [];
    for (let i = 0; i + 1 < xs.length; i += 2) o.push([xs[i], xs[i + 1]]);
    return o;
  };
  let cur = cut(y0);
  for (const y of [(y0 + y1) / 2, y1]) { const n = cut(y), m: [number, number][] = []; for (const a of cur) for (const b of n) { const l = Math.max(a[0], b[0]), r = Math.min(a[1], b[1]); if (r > l) m.push([l, r]); } cur = m; }
  const best = cur.sort((a, b) => b[1] - b[0] - (a[1] - a[0]))[0];
  return best ? { x: best[0] + 2, w: Math.max(0, best[1] - best[0] - 4) } : null;
}
function onPath(t: VText, cs: Ch[]): Layout {
  const w = new Walker(t.path!), glyphs: Glyph[] = [], tot = cs.reduce((s, c) => s + c.w, 0);
  let d = t.start ?? 0, overflow = false, r: Rect | null = null;
  if (t.align === 'center') d += -tot / 2; else if (t.align === 'right') d -= tot;
  for (const c of cs) {
    const m = d + c.w / 2, out = !w.s.closed && (m < 0 || m > w.total);
    if (out || (w.s.closed && d - (t.start ?? 0) > w.total)) overflow = true;
    const p = w.at(t.flip ? w.total - m : m), tx = t.flip ? -p.tx : p.tx, ty = t.flip ? -p.ty : p.ty, a = Math.atan2(ty, tx);
    // offset runs along the normal, so the baseline shift also follows the path
    const x = p.x - tx * (c.w / 2) - ty * c.dy, y = p.y - ty * (c.w / 2) + tx * c.dy;
    if (!out || !w.s.closed) { if (!out) glyphs.push({ i: c.i, s: c.s === '\n' ? ' ' : c.s, x, y, w: c.w, st: c.st, size: c.size, rot: a, line: 0 }); }
    if (!out) r = union(r, { x: p.x - c.size, y: p.y - c.size, w: 2 * c.size, h: 2 * c.size });
    d += c.w;
  }
  return { glyphs, lines: [{ x: 0, y: 0, w: tot, asc: 0, desc: 0, a: 0, b: textOf(t).length }], bounds: r ?? { x: 0, y: 0, w: 1, h: 1 }, overflow };
}

/** Paint in the current transform. */
export function drawText(ctx: Ctx, t: VText, color?: string, stroke = false): void {
  if (t.warp && t.warp.style !== 'none' && (t.warp.bend || t.warp.h || t.warp.v)) {
    for (const o of textOutlines(t)) { const p = path2D(o.subs); if (stroke) ctx.stroke(p); else { ctx.fillStyle = color ?? css(o.color); ctx.fill(p); } }
    return;
  }
  const l = layout(t), put = (s: string, x: number, y: number) => (stroke ? ctx.strokeText(s, x, y) : ctx.fillText(s, x, y));
  ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
  const lh = l.lines.length;
  for (let i = 0; i < l.glyphs.length; i++) {
    const g = l.glyphs[i], st = g.st, tc = t.touch?.[g.i];
    ctx.font = fontOf(st, g.size); ctx.fontKerning = st.kern ? 'normal' : 'none';
    if (!stroke) ctx.fillStyle = color ?? css(st.color);
    if (g.rot || tc || st.hScale !== 1 || st.vScale !== 1) {
      ctx.save();
      ctx.translate(g.x + (tc?.dx ?? 0), g.y + (tc?.dy ?? 0));
      ctx.rotate(g.rot + (tc?.rot ?? 0));
      ctx.scale(st.hScale * (tc?.sx ?? 1), st.vScale * (tc?.sy ?? 1));
      put(g.s, 0, 0);
      ctx.restore();
    } else {
      // whole words go out in one call so ligatures and kerning are the font's own
      let s = g.s, j = i + 1;
      if (!st.tracking && !t.vertical) while (j < l.glyphs.length) { const n = l.glyphs[j]; if (n.st !== st || n.line !== g.line || n.size !== g.size || t.touch?.[n.i] || /\s/.test(n.s) || /\s/.test(s)) break; s += n.s; j++; }
      put(s, g.x, g.y);
      i = j - 1;
    }
  }
  if (lh && !stroke && t.kind !== 'path') for (const g of l.glyphs) {
    if (!g.st.underline && !g.st.strike) continue;
    ctx.fillStyle = color ?? css(g.st.color);
    const th = Math.max(0.6, g.st.size / 18);
    if (g.st.underline) ctx.fillRect(g.x, g.y + g.st.size * 0.1, g.w + 0.2, th);
    if (g.st.strike) ctx.fillRect(g.x, g.y - g.st.size * 0.28, g.w + 0.2, th);
  }
}

/** Caret for an index: base point, height and direction, in text space. */
export function caret(t: VText, i: number): { x: number; y: number; h: number; rot: number } {
  const l = layout(t), st = styleAt(t, i), n = textOf(t).length;
  if (t.kind === 'path') {
    const g = l.glyphs.find((q) => q.i >= i), p = l.glyphs[l.glyphs.length - 1];
    if (g) return { x: g.x, y: g.y, h: st.size, rot: g.rot };
    if (p) return { x: p.x + Math.cos(p.rot) * p.w, y: p.y + Math.sin(p.rot) * p.w, h: st.size, rot: p.rot };
    const w = new Walker(t.path!), q = w.at(t.start ?? 0);
    return { x: q.x, y: q.y, h: st.size, rot: Math.atan2(q.ty, q.tx) };
  }
  if (t.vertical) { const g = l.glyphs.find((q) => q.i === i), p = [...l.glyphs].reverse().find((q) => q.i < i); if (g) return { x: g.x + g.w / 2 + st.size / 2, y: g.y - g.size, h: st.size, rot: -Math.PI / 2 }; if (p) return { x: p.x + p.w / 2 + st.size / 2, y: p.y + p.size * 0.12, h: st.size, rot: -Math.PI / 2 }; return { x: st.size / 2, y: 0, h: st.size, rot: -Math.PI / 2 }; }
  // at a soft wrap the caret belongs to the start of the following line
  let k = l.lines.findIndex((q) => i >= q.a && (i < q.b || (i === q.b && (q.b === n || textOf(t)[q.b] === '\n'))));
  if (k < 0) k = l.lines.length - 1;
  const L = l.lines[k];
  if (!L) return { x: 0, y: 0, h: st.size, rot: 0 };
  const g = l.glyphs.find((q) => q.line === k && q.i === i), p = [...l.glyphs].reverse().find((q) => q.line === k && q.i < i);
  return { x: g ? g.x : p ? p.x + p.w : L.x, y: L.y, h: Math.max(st.size, 1), rot: 0 };
}
/** Character index nearest to a point in text space. */
export function hitText(t: VText, p: Pt): number {
  const l = layout(t), n = textOf(t).length;
  if (!l.glyphs.length) { let k = 0; l.lines.forEach((q, i) => { if (p.y > q.y - q.asc) k = i; }); return l.lines[k]?.a ?? 0; }
  if (t.kind === 'path' || t.vertical) {
    let b = 0, bd = Infinity;
    for (let i = 0; i <= n; i++) { const c = caret(t, i), cx = t.vertical ? c.x - c.h / 2 : c.x + Math.sin(c.rot) * c.h * 0.35, cy = t.vertical ? c.y : c.y - Math.cos(c.rot) * c.h * 0.35, d = Math.hypot(cx - p.x, cy - p.y); if (d < bd) { bd = d; b = i; } }
    return b;
  }
  let k = 0;
  l.lines.forEach((q, i) => { if (p.y > q.y - q.asc) k = i; });
  const row = l.glyphs.filter((g) => g.line === k), L = l.lines[k];
  if (!row.length) return L.a;
  for (const g of row) if (p.x < g.x + g.w / 2) return g.i;
  const last = row[row.length - 1], e = last.i + last.s.length;
  return L.b < n && textOf(t)[L.b] !== '\n' && /\s/.test(last.s) ? last.i : Math.min(e, Math.max(L.b, e));
}
/** Selection highlight quads for [a, b), in text space. */
export function rangeRects(t: VText, a: number, b: number): Pt[][] {
  return layout(t).glyphs.filter((g) => g.i >= a && g.i < b).map((g) => {
    if (t.vertical) return [{ x: g.x + g.w / 2 - g.size / 2, y: g.y - g.size }, { x: g.x + g.w / 2 + g.size / 2, y: g.y - g.size }, { x: g.x + g.w / 2 + g.size / 2, y: g.y + g.size * 0.12 }, { x: g.x + g.w / 2 - g.size / 2, y: g.y + g.size * 0.12 }];
    const m = metrics(g.st), c = Math.cos(g.rot), s = Math.sin(g.rot), q = (x: number, y: number) => ({ x: g.x + c * x - s * y, y: g.y + s * x + c * y }), w = Math.max(g.w, 2);
    return [q(0, -m.asc * g.st.size), q(w, -m.asc * g.st.size), q(w, m.desc * g.st.size), q(0, m.desc * g.st.size)];
  });
}

/* ---- outlines and warps ------------------------------------------------ */
export interface TextOutline { subs: SubPath[]; color: RGBA; i: number }
let outlines = new WeakMap<VText, TextOutline[]>();
const glyphCache = new Map<string, SubPath[]>();
/** Outline of one glyph at size 1, traced from a large rendering so it works with any installed font. */
function glyphSubs(st: TextStyle, s: string): SubPath[] {
  const k = `${st.font}|${st.weight}|${st.italic}|${s}`;
  let g = glyphCache.get(k);
  if (!g) {
    const E = 480, pad = 160, c = measureCtx();
    c.font = fontOf(st, E);
    const w = Math.ceil(c.measureText(s).width) + pad * 2, h = E * 2;
    g = withCanvas(w, h, (x) => {
      x.font = fontOf(st, E); x.textBaseline = 'alphabetic'; x.fillStyle = '#000';
      x.fillText(s, pad, E * 1.35);
      const d = x.getImageData(0, 0, w, h).data, a = new Uint8ClampedArray(w * h);
      for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3];
      return mapSubs(outline(a, w, h, { tol: 0.5, corner: 32, minArea: 12 }), [1 / E, 0, 0, 1 / E, -pad / E, -1.35]);
    });
    glyphCache.set(k, g);
  }
  return g;
}
/** Editable outlines of the whole text object, warp included, one entry per glyph. */
export function textOutlines(t: VText): TextOutline[] {
  let o = outlines.get(t);
  if (o) return o;
  const l = layout(t);
  o = [];
  for (const g of l.glyphs) {
    if (/\s/.test(g.s)) continue;
    const tc = t.touch?.[g.i], a = g.rot + (tc?.rot ?? 0), sx = g.size * g.st.hScale * (tc?.sx ?? 1), sy = g.size * g.st.vScale * (tc?.sy ?? 1), c = Math.cos(a), s = Math.sin(a);
    const m: Mat = [c * sx, s * sx, -s * sy, c * sy, g.x + (tc?.dx ?? 0), g.y + (tc?.dy ?? 0)];
    let subs = mapSubs(glyphSubs(g.st, g.s), m);
    if (t.warp && t.warp.style !== 'none') { const f = warpFn(t.warp, l.bounds); subs = warpSubs(subs.map((q) => q), f, 3); }
    o.push({ subs, color: g.st.color, i: g.i });
  }
  outlines.set(t, o);
  return o;
}
/** The fifteen preset envelopes. bend, h and v are -100..100. */
export function warpFn(w: WarpSpec, r: Rect): (p: Pt) => Pt {
  const b = w.bend / 100, hd = w.h / 100, vd = w.v / 100, V = !!w.vertical;
  const W = r.w || 1, H = r.h || 1;
  const core = (u: number, v: number, asp: number): [number, number] => {
    // u, v in -1..1, v down; asp = height / width; returns the same normalised space
    const q = 1 - u * u;
    switch (w.style) {
      case 'arc': {
        if (Math.abs(b) < 1e-4) return [u, v];
        const th = b * Math.PI * 0.5, R = 1 / th, y = v * asp, a = u * th, k = R - y;
        return [Math.sin(a) * k, (R - Math.cos(a) * k) / asp];
      }
      case 'arcLower': return [u, v + ((1 + v) / 2) * q * b * 0.9];
      case 'arcUpper': return [u, v - ((1 - v) / 2) * q * b * 0.9];
      case 'arch': return [u, v - q * b];
      case 'bulge': return [u, v * (1 + q * b)];
      case 'shellLower': return [u * (1 + ((1 + v) / 2) * b * 0.5), v + ((1 + v) / 2) * q * b * 0.6];
      case 'shellUpper': return [u * (1 + ((1 - v) / 2) * b * 0.5), v - ((1 - v) / 2) * q * b * 0.6];
      case 'flag': return [u, v - Math.sin(u * Math.PI) * b * 0.7];
      case 'wave': return [u, v - Math.sin(u * Math.PI) * b * 0.7 * (1 - v * v * 0.9)];
      case 'fish': return [u, v * (1 + (u < 0.55 ? Math.cos((u - -0.225) * 2.03) : ((u - 0.55) / 0.45) * 0.9 - 0.02) * b * 0.8 - b * 0.35)];
      case 'rise': return [u, v - (1 - Math.cos(((u + 1) / 2) * Math.PI)) * b + b];
      case 'fisheye': { const d = Math.min(1, Math.hypot(u, v)), k = 1 + (1 - d) * b * 0.9; return [u * k, v * k]; }
      case 'inflate': return [u * (1 + (1 - v * v) * b * 0.35), v * (1 + q * b * 0.6)];
      case 'squeeze': return [u * (1 - (1 - v * v) * b * 0.6), v * (1 + (1 - Math.abs(u)) * b * 0.4)];
      case 'twist': { const d = Math.min(1, Math.hypot(u, v) / 1.2), a = (1 - d) * b * Math.PI, c = Math.cos(a), s = Math.sin(a); return [u * c - v * asp * s, (u * s) / asp + v * c]; }
      default: return [u, v];
    }
  };
  return (p) => {
    let u = ((p.x - r.x) / W) * 2 - 1, v = ((p.y - r.y) / H) * 2 - 1;
    if (V) { const [a, c] = core(v, u, W / H); u = c; v = a; } else [u, v] = core(u, v, H / W);
    // perspective-style distortion
    if (hd) v *= 1 + u * hd; if (vd) u *= 1 + v * vd;
    return { x: r.x + ((u + 1) / 2) * W, y: r.y + ((v + 1) / 2) * H };
  };
}
