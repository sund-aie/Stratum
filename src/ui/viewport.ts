/** The document window's canvas: view transform, pointer input, overlays, rulers and marching ants. */
import { Renderer } from '../engine/render';
import { boundsOf, clamp, corners, matInv, matMul, matPt, matR, matS, matT, outset, rectOf, type Mat, type Pt, type Rect } from '../engine/geom';
import { diffDocs } from '../engine/composite';
import { readLevel, tkx, tky, type Tiled } from '../engine/tiles';
import { ed } from '../model/editor';
import type { Workspace } from '../model/types';
import { Ov, type Ev } from '../tools/api';
import { drawExtras } from './extras';
import { cursorFor } from './cursors';
import { fromUnit, toUnit } from './units';

const R = 17;
let tokens = new Map<string, string>();
/** Theme colour by custom-property name. */
export const tok = (n: string): string => { let v = tokens.get(n); if (v === undefined) tokens.set(n, (v = getComputedStyle(document.documentElement).getPropertyValue(n).trim() || 'currentcolor')); return v; };

export class Viewport {
  readonly r = new Renderer();
  readonly el = document.createElement('div');
  private main = document.createElement('canvas');
  private ants = document.createElement('canvas');
  private over = document.createElement('canvas');
  private rh = document.createElement('canvas');
  private rv = document.createElement('canvas');
  private corner = document.createElement('div');
  w = 1; h = 1; dpr = 1;
  private need = true;
  private raf = 0;
  private antsPath: { sel: Tiled; L: number; w: number; h: number; p: Path2D } | null = null;
  private phase = 0;
  private ro: ResizeObserver;
  private last: Ev | null = null;
  private down = false;
  private downTool: string | null = null;
  private pulse = 0;
  private touches = new Map<number, Pt>();
  private pinch: { d: number; a: number; z: number; rot: number; c: Pt } | null = null;
  private guide: { axis: 'v' | 'h'; at: number; from?: number } | null = null;
  readonly held = { space: false, shift: false, alt: false, ctrl: false };
  /** Alignment hints drawn while dragging. */
  hints: { a: Pt; b: Pt; t?: string }[] = [];
  onContext: ((e: Ev) => void) | null = null;
  onView: (() => void) | null = null;

  constructor() {
    this.el.className = 'view';
    for (const [c, n] of [[this.main, 'main'], [this.ants, 'ants'], [this.over, 'over'], [this.rh, 'ruler-h'], [this.rv, 'ruler-v']] as const) { c.className = `view-${n}`; this.el.appendChild(c); }
    this.corner.className = 'view-corner'; this.el.appendChild(this.corner);
    this.over.tabIndex = -1;
    this.ro = new ResizeObserver(() => this.resize());
    const o = this.over;
    o.addEventListener('pointerdown', this.onDown); o.addEventListener('pointermove', this.onMove); o.addEventListener('pointerup', this.onUp); o.addEventListener('pointercancel', this.onUp);
    o.addEventListener('pointerleave', () => { if (!this.down) { this.last = null; ed.hoverAt = null; this.dirty(); ed.emit(); } });
    o.addEventListener('contextmenu', (e) => { e.preventDefault(); });
    o.addEventListener('wheel', this.onWheel, { passive: false });
    this.rh.addEventListener('pointerdown', (e) => this.newGuide(e, 'h')); this.rv.addEventListener('pointerdown', (e) => this.newGuide(e, 'v'));
    this.corner.addEventListener('dblclick', () => ed.pref({ units: ed.prefs.units }));
    setInterval(() => { if (ed.cur?.state.sel && ed.prefs.extras && ed.prefs.edges && !document.hidden) { this.phase = (this.phase + 1) & 7; this.drawAnts(); } }, 90);
  }
  mount(host: HTMLElement): () => void { host.appendChild(this.el); this.ro.observe(this.el); this.resize(); return () => { this.ro.unobserve(this.el); this.el.remove(); }; }

  /* ---- geometry ---- */
  private get off(): number { return ed.prefs.rulers ? R : 0; }
  resize(): void {
    const b = this.el.getBoundingClientRect(), o = this.off;
    this.dpr = window.devicePixelRatio || 1;
    this.w = Math.max(1, Math.floor(b.width) - o); this.h = Math.max(1, Math.floor(b.height) - o);
    for (const c of [this.main, this.ants, this.over]) { c.width = Math.round(this.w * this.dpr); c.height = Math.round(this.h * this.dpr); c.style.width = `${this.w}px`; c.style.height = `${this.h}px`; c.style.left = c.style.top = `${o}px`; }
    for (const c of [this.rh, this.rv, this.corner]) c.style.display = o ? 'block' : 'none';
    this.rh.width = Math.round(this.w * this.dpr); this.rh.height = R * this.dpr; this.rh.style.cssText += `;width:${this.w}px;height:${R}px;left:${o}px;top:0`;
    this.rv.width = R * this.dpr; this.rv.height = Math.round(this.h * this.dpr); this.rv.style.cssText += `;width:${R}px;height:${this.h}px;left:0;top:${o}px`;
    const c = ed.cur;
    if (c && !c.fitted && this.w > 20) this.fit();
    this.dirty();
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; this.frame(); }
  }
  /** Document to window, in CSS pixels. */
  mat(): Mat { const v = ed.cur?.view; if (!v) return [1, 0, 0, 1, 0, 0]; return matMul(matT(Math.round(this.w / 2), Math.round(this.h / 2)), matMul(matR(v.rot), matMul(matS(v.flip ? -v.z : v.z, v.z), matT(-v.cx, -v.cy)))); }
  toDoc(sx: number, sy: number): Pt { return matPt(matInv(this.mat()), { x: sx, y: sy }); }
  toWin(p: Pt): Pt { return matPt(this.mat(), p); }
  get z(): number { return ed.cur?.view.z ?? 1; }
  /** Document area currently in the window. */
  visible(): Rect { const i = matInv(this.mat()); return boundsOf(corners({ x: 0, y: 0, w: this.w, h: this.h }).map((p) => matPt(i, p)))!; }
  set(p: Partial<{ z: number; cx: number; cy: number; rot: number; flip: boolean }>): void {
    const c = ed.cur;
    if (!c) return;
    const v = { ...c.view, ...p }, d = c.doc, mx = this.w / 2 / v.z, my = this.h / 2 / v.z;
    v.z = clamp(v.z, 0.005, 64);
    // keep some of the picture reachable
    const pad = ed.ws === 'vector' ? 4000 : 0;
    v.cx = clamp(v.cx, -mx - pad + 40 / v.z, d.w + mx + pad - 40 / v.z); v.cy = clamp(v.cy, -my - pad + 40 / v.z, d.h + my + pad - 40 / v.z);
    if (v.rot === 0) { v.cx = Math.round(v.cx * v.z) / v.z; v.cy = Math.round(v.cy * v.z) / v.z; }
    c.view = v; c.fitted = true;
    this.dirty(); this.onView?.(); ed.emit();
  }
  zoomAt(sx: number, sy: number, z: number): void {
    const a = this.toDoc(sx, sy);
    z = clamp(z, 0.005, 64);
    const c = ed.cur!, v = c.view;
    c.view = { ...v, z };
    const b = this.toDoc(sx, sy);
    this.set({ z, cx: v.cx + a.x - b.x, cy: v.cy + a.y - b.y });
  }
  static readonly STEPS = [0.01, 0.02, 0.03, 0.04, 0.05, 1 / 16, 1 / 12, 1 / 8, 1 / 6, 1 / 4, 1 / 3, 1 / 2, 2 / 3, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 32, 64];
  zoomStep(dir: 1 | -1, at?: Pt): void { const z = this.z, s = Viewport.STEPS, n = dir > 0 ? s.find((v) => v > z * 1.001) ?? 64 : [...s].reverse().find((v) => v < z * 0.999) ?? 0.01; this.zoomAt(at?.x ?? this.w / 2, at?.y ?? this.h / 2, n); }
  fit(r?: Rect, pad = 24, max = Infinity): void {
    const c = ed.cur;
    if (!c) return;
    const q = r ?? { x: 0, y: 0, w: c.doc.w, h: c.doc.h }, a = Math.abs(Math.cos(c.view.rot)), b = Math.abs(Math.sin(c.view.rot)), z = Math.min((this.w - pad * 2) / (q.w * a + q.h * b), (this.h - pad * 2) / (q.w * b + q.h * a), max, r ? 64 : Math.max(1, Math.min(8, 240 / Math.max(q.w, q.h))));
    this.set({ z: Math.max(0.005, z), cx: q.x + q.w / 2, cy: q.y + q.h / 2 });
  }

  /* ---- invalidation ---- */
  dirty(): void { this.need = true; if (!this.raf) this.raf = requestAnimationFrame(this.frame); }
  damage(r: Rect[] | 'all'): void { if (r === 'all') this.r.invalidate('all'); else for (const q of r) this.r.invalidate(q); this.r.doc = ed.cur?.doc ?? null; this.dirty(); }
  selChanged(prev: Tiled | null): void {
    this.antsPath = null;
    if (ed.cur?.state.target === 'quick') { const a = prev, b = ed.cur.state.sel; if (!a || !b || a.fill !== b.fill) this.r.invalidate('all'); else for (const [p, q] of [[a, b], [b, a]] as const) for (const [k, t] of p.tiles) if (q.tiles.get(k) !== t) this.r.invalidate({ x: tkx(k) * 256, y: tky(k) * 256, w: 256, h: 256 }); }
    this.dirty(); this.drawAnts();
  }
  switched(): void { this.r.clear(); this.r.over.clear(); this.r.hide.clear(); this.r.solo = null; this.r.doc = ed.cur?.doc ?? null; this.antsPath = null; if (ed.cur && !ed.cur.fitted && this.w > 20) this.fit(); this.dirty(); this.drawAnts(); }
  themed(): void { tokens = new Map(); this.dirty(); }

  /* ---- drawing ---- */
  private frame = (): void => {
    this.raf = 0;
    if (!this.need) return;
    this.need = false;
    const x = this.main.getContext('2d', { alpha: false })!, c = ed.cur, W = this.main.width, H = this.main.height, d = this.dpr;
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.fillStyle = tok(ed.screen === 2 ? '--desk-full' : '--desk'); x.fillRect(0, 0, W, H);
    if (!c) { this.over.getContext('2d')!.clearRect(0, 0, W, H); return; }
    this.r.doc = c.doc;
    this.post();
    const m = this.mat(), dm: Mat = [m[0] * d, m[1] * d, m[2] * d, m[3] * d, m[4] * d, m[5] * d], vec = ed.ws === 'vector', doc = c.doc, z = c.view.z * d, boards = vec || doc.boards.length > 1 ? doc.boards : [{ x: 0, y: 0, w: doc.w, h: doc.h, bg: null, id: '', name: '' }];
    this.r.wire = ed.outline ? tok('--ov-dark') : undefined;
    x.save();
    for (const b of boards) {
      x.setTransform(...dm); x.beginPath(); x.rect(b.x, b.y, b.w, b.h);
      if (vec || b.bg) { x.fillStyle = b.bg ? `rgb(${b.bg.r},${b.bg.g},${b.bg.b})` : '#fff'; x.fill(); }
      else { x.save(); x.clip(); this.checker(x, dm, d); x.restore(); }
    }
    x.restore();
    const done = this.r.draw(x, { w: W, h: H, m: dm, z, vector: vec, clip: vec || doc.boards.length > 1 ? null : { x: 0, y: 0, w: doc.w, h: doc.h }, budget: 12 });
    x.save(); x.strokeStyle = tok('--desk-edge'); x.lineWidth = 1;
    for (const b of boards) { const q = corners(b).map((p) => matPt(dm, p)); x.setTransform(1, 0, 0, 1, 0, 0); x.beginPath(); q.forEach((p, i) => (i ? x.lineTo(Math.round(p.x) + (p.x > q[0].x + 1 ? 0.5 : -0.5), Math.round(p.y) + (p.y > q[0].y + 1 ? 0.5 : -0.5)) : x.moveTo(Math.round(p.x) - 0.5, Math.round(p.y) - 0.5))); x.closePath(); x.stroke(); }
    x.restore();
    if (ed.prefs.extras) this.lattice(x, dm, d);
    this.overlay();
    if (this.antsKey() !== this.antsAt) this.drawAnts();
    if (this.off) this.rulers();
    if (!done) this.dirty();
  };
  private pat: { k: string; p: CanvasPattern } | null = null;
  private checker(x: CanvasRenderingContext2D, m: Mat, d: number): void {
    const s = Math.round(ed.prefs.checker * d), k = `${s}|${tok('--check-a')}`;
    if (this.pat?.k !== k) { const c = new OffscreenCanvas(s * 2, s * 2), g = c.getContext('2d')!; g.fillStyle = tok('--check-a'); g.fillRect(0, 0, s * 2, s * 2); g.fillStyle = tok('--check-b'); g.fillRect(s, 0, s, s); g.fillRect(0, s, s, s); this.pat = { k, p: x.createPattern(c, 'repeat')! }; }
    this.pat.p.setTransform(new DOMMatrix([1, 0, 0, 1, m[4] % (s * 2), m[5] % (s * 2)]));
    x.setTransform(1, 0, 0, 1, 0, 0); x.fillStyle = this.pat.p; x.fillRect(0, 0, this.main.width, this.main.height);
  }
  /** Pixel grid and document grid. */
  private lattice(x: CanvasRenderingContext2D, m: Mat, d: number): void {
    const v = this.visible(), doc = ed.doc, z = this.z, lines = (step: number, color: string, w: number) => {
      const lim = ed.ws === 'vector' ? v : { x: Math.max(0, v.x), y: Math.max(0, v.y), w: Math.min(doc.w, v.x + v.w) - Math.max(0, v.x), h: Math.min(doc.h, v.y + v.h) - Math.max(0, v.y) };
      if (lim.w <= 0 || lim.h <= 0) return;
      x.beginPath(); x.strokeStyle = color; x.lineWidth = w;
      const P = (a: number, b: number, c: number, e: number) => { const p = matPt(m, { x: a, y: b }), q = matPt(m, { x: c, y: e }); x.moveTo(Math.round(p.x) + 0.5, Math.round(p.y) + 0.5); x.lineTo(Math.round(q.x) + 0.5, Math.round(q.y) + 0.5); };
      for (let i = Math.ceil(lim.x / step) * step; i <= lim.x + lim.w; i += step) P(i, lim.y, i, lim.y + lim.h);
      for (let i = Math.ceil(lim.y / step) * step; i <= lim.y + lim.h; i += step) P(lim.x, i, lim.x + lim.w, i);
      x.stroke();
    };
    x.save(); x.setTransform(1, 0, 0, 1, 0, 0);
    if (z >= 5 && ed.prefs.pixelGrid && ed.ws !== 'vector') lines(1, tok('--grid-px'), d);
    if (ed.prefs.grid) { const s = ed.prefs.gridStep, q = s / ed.prefs.gridSub; if (q * z > 5) lines(q, tok('--grid-sub'), 1); if (s * z > 4) lines(s, tok('--grid-main'), 1); }
    x.restore();
  }
  private antsAt = '';
  private antsKey(): string { const v = ed.cur?.view; return v && ed.cur?.state.sel && ed.prefs.edges && ed.prefs.extras ? `${v.z},${v.cx},${v.cy},${v.rot},${v.flip},${this.w},${this.h}` : ''; }
  private drawAnts(): void {
    const x = this.ants.getContext('2d')!, c = ed.cur, sel = c?.state.sel;
    x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, this.ants.width, this.ants.height);
    this.antsAt = this.antsKey();
    if (!c || !sel || !ed.prefs.extras || !ed.prefs.edges || c.state.target === 'quick' || ed.modalDef?.id === 'selectMask') return;
    const L = Math.max(0, Renderer.level(c.view.z * this.dpr, false));
    if (!this.antsPath || this.antsPath.sel !== sel || this.antsPath.L !== L) this.antsPath = { sel, L, w: c.doc.w, h: c.doc.h, p: antsOf(sel, L, c.doc.w, c.doc.h) };
    const p = new Path2D(), m = this.mat();
    p.addPath(this.antsPath.p, new DOMMatrix([...m]));
    x.setTransform(this.dpr, 0, 0, this.dpr, this.dpr / 2, this.dpr / 2);
    x.lineWidth = 1; x.strokeStyle = this.stripes(x); x.stroke(p);
  }
  private stripe: CanvasPattern | null = null;
  private stripes(x: CanvasRenderingContext2D): CanvasPattern {
    if (!this.stripe) { const c = new OffscreenCanvas(8, 8), g = c.getContext('2d')!, d = g.createImageData(8, 8); for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) { const v = ((i + j) & 7) < 4 ? 255 : 0, k = (j * 8 + i) * 4; d.data[k] = d.data[k + 1] = d.data[k + 2] = v; d.data[k + 3] = 255; } g.putImageData(d, 0, 0); this.stripe = x.createPattern(c, 'repeat')!; }
    this.stripe.setTransform(new DOMMatrix([1, 0, 0, 1, this.phase, 0]));
    return this.stripe;
  }
  /** Drawing helper in window space. */
  ov(): Ov { const x = this.over.getContext('2d')!; const m = this.mat(); return new Ov(x, (p) => matPt(m, p), this.z, tok, new DOMMatrix([...m]), { w: this.w, h: this.h }); }
  private overlay(): void {
    const x = this.over.getContext('2d')!;
    x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, this.over.width, this.over.height); x.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (!ed.cur) return;
    const g = this.ov();
    x.save(); drawExtras(g, this); x.restore();
    if (this.guide) { const a = this.guide.axis === 'v' ? { x: this.guide.at, y: -1e5 } : { x: -1e5, y: this.guide.at }, b = this.guide.axis === 'v' ? { x: this.guide.at, y: 1e5 } : { x: 1e5, y: this.guide.at }; g.line(a, b, { stroke: tok('--ov-guide') }); }
    x.save(); ed.handler()?.draw?.(g); x.restore();
    for (const h of this.hints) { g.line(h.a, h.b, { stroke: tok('--ov-hint') }); if (h.t) g.label(h.b, h.t); }
  }
  private rulers(): void {
    const m = this.mat(), d = this.dpr, u = ed.prefs.units, doc = ed.doc, z = this.z;
    if (ed.cur!.view.rot % (Math.PI / 2)) return;
    for (const [c, ax] of [[this.rh, 0], [this.rv, 1]] as const) {
      const x = c.getContext('2d')!, len = ax ? this.h : this.w, size = ax ? doc.h : doc.w;
      x.setTransform(d, 0, 0, d, 0, 0); x.fillStyle = tok('--ruler-bg'); x.fillRect(0, 0, c.width, c.height); x.fillStyle = x.strokeStyle = tok('--ruler-ink'); x.font = '9px Tahoma, Verdana, sans-serif'; x.textBaseline = 'top';
      // a tick interval that keeps labels at least 50 px apart
      const px = fromUnit(1, u, doc.dpi, size) * z, nice = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000], st = nice.find((v) => v * px >= 50) ?? 20000, sub = [5, 20, 50, 200, 500, 2000, 5000].includes(st) || st === 0.5 ? 5 : st === 0.25 || st === 25 || st === 250 ? 5 : 10, o = ax ? m[5] : m[4], a = toUnit(-o / z, u, doc.dpi, size), b = toUnit((len - o) / z, u, doc.dpi, size);
      x.beginPath();
      for (let i = Math.floor(a / st) * sub; i <= Math.ceil(b / st) * sub; i++) {
        const v = (i * st) / sub, p = Math.round(o + v * px) + 0.5, big = i % sub === 0, mid = i % sub === sub / 2, l = big ? R : mid ? 7 : 4;
        if (ax) { x.moveTo(R, p); x.lineTo(R - l, p); } else { x.moveTo(p, R); x.lineTo(p, R - l); }
        if (big) { const t = String(Math.round(Math.abs(v) * 100) / 100); if (ax) for (let k = 0; k < t.length; k++) x.fillText(t[k], 2, p + 2 + k * 8); else x.fillText(t, p + 2, 1); }
      }
      x.lineWidth = 1; x.stroke();
      if (this.last) { const q = Math.round(ax ? this.last.sy : this.last.sx) + 0.5; x.beginPath(); x.setLineDash([1, 1]); if (ax) { x.moveTo(0, q); x.lineTo(R, q); } else { x.moveTo(q, 0); x.lineTo(q, R); } x.stroke(); x.setLineDash([]); }
      x.strokeStyle = tok('--ruler-line'); x.beginPath(); if (ax) { x.moveTo(R - 0.5, 0); x.lineTo(R - 0.5, len); } else { x.moveTo(0, R - 0.5); x.lineTo(len, R - 0.5); } x.stroke();
    }
  }
  /** Tint for quick mask and mask overlays, and single-channel display. */
  private postKey = '';
  private post(): void {
    const c = ed.cur!, s = c.state, l = ed.layer, o = c.show, quick = s.target === 'quick', mask = ed.maskView && l?.mask && s.target === 'mask' ? ed.maskView : null, chan = c.doc.channels.find((q) => q.id === s.target);
    const key = `${quick}|${mask}|${o ? +o.r + 2 * +o.g + 4 * +o.b : 7}|${chan?.id ?? ''}|${ed.clipWarn}`;
    if (key !== this.postKey) { this.postKey = key; this.r.invalidate('all'); }
    if (!quick && !mask && !o && !chan && !ed.clipWarn) { this.r.post = null; return; }
    this.r.post = (d, L, x, y, w, h) => {
      if (o) { const n = +o.r + +o.g + +o.b; for (let i = 0; i < d.length; i += 4) { if (n === 1) { const v = o.r ? d[i] : o.g ? d[i + 1] : d[i + 2]; d[i] = d[i + 1] = d[i + 2] = v; } else { if (!o.r) d[i] = 0; if (!o.g) d[i + 1] = 0; if (!o.b) d[i + 2] = 0; } } }
      const st = ed.cur!.state, lay = ed.layer, src = quick ? st.sel : mask ? lay?.mask?.m : chan ? st.doc.channels.find((q) => q.id === st.target)?.m : null;
      if (src) { const m = readLevel(src, L, x, y, w, h), gray = mask === 'gray' || !!chan; for (let i = 0, j = 0; i < m.length; i++, j += 4) { if (gray) { d[j] = d[j + 1] = d[j + 2] = m[i]; d[j + 3] = 255; } else { const a = (1 - m[i] / 255) * 0.5; if (!a) continue; const A = d[j + 3] / 255, k = a + A * (1 - a); d[j] = (255 * a + d[j] * A * (1 - a)) / k; d[j + 1] = (d[j + 1] * A * (1 - a)) / k; d[j + 2] = (d[j + 2] * A * (1 - a)) / k; d[j + 3] = k * 255; } } }
      if (ed.clipWarn) for (let i = 0; i < d.length; i += 4) { if (d[i] >= 254 && d[i + 1] >= 254 && d[i + 2] >= 254) { d[i] = 255; d[i + 1] = 40; d[i + 2] = 40; } else if (d[i + 3] && d[i] <= 1 && d[i + 1] <= 1 && d[i + 2] <= 1) { d[i] = 40; d[i + 1] = 80; d[i + 2] = 255; } }
    };
  }

  /* ---- input ---- */
  private ev(e: PointerEvent | WheelEvent | MouseEvent, n = 1): Ev {
    const b = this.over.getBoundingClientRect(), sx = e.clientX - b.left, sy = e.clientY - b.top, p = this.toDoc(sx, sy), q = e as PointerEvent, pen = q.pointerType === 'pen';
    return { x: p.x, y: p.y, sx, sy, p: pen ? q.pressure : 1, tilt: pen ? Math.hypot(q.tiltX ?? 0, q.tiltY ?? 0) : 0, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey, btn: e.button, n, t: performance.now(), pen };
  }
  private clicks = { t: 0, x: 0, y: 0, n: 0 };
  private onDown = (e: PointerEvent): void => {
    if (!ed.cur || ed.busy) return;
    (document.activeElement as HTMLElement | null)?.blur?.();
    if (e.pointerType === 'touch') { this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (this.touches.size === 2) { if (this.down) { ed.handler()?.cancel?.(); this.down = false; } this.startPinch(); return; } }
    this.over.setPointerCapture(e.pointerId);
    const c = this.clicks, t = performance.now();
    c.n = t - c.t < 420 && Math.hypot(e.clientX - c.x, e.clientY - c.y) < 5 ? c.n + 1 : 1; c.t = t; c.x = e.clientX; c.y = e.clientY;
    const v = this.ev(e, c.n);
    this.last = v;
    if (e.button === 2) { e.preventDefault(); this.onContext?.(v); return; }
    if (e.button === 1) { ed.over = 'hand'; this.downTool = 'mid'; }
    this.down = true;
    const h = ed.handler();
    if (v.n === 2 && h?.dbl) { h.dbl(v); if (h !== ed.handler()) { this.down = false; return; } }
    h?.down?.(v);
    if (h?.pulse) { clearInterval(this.pulse); this.pulse = window.setInterval(() => { if (this.down) ed.handler()?.pulse?.(); }, 33); }
    this.dirty();
  };
  private onMove = (e: PointerEvent): void => {
    if (!ed.cur) return;
    if (this.touches.has(e.pointerId)) { this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (this.pinch) { this.movePinch(); return; } }
    const h = ed.handler();
    if (this.down) { const l = e.getCoalescedEvents?.() ?? []; for (const q of l.length ? l : [e]) { const v = this.ev(q, this.clicks.n); v.btn = 0; this.last = v; h?.drag?.(v); } }
    else { this.last = this.ev(e); h?.hover?.(this.last); }
    ed.hoverAt = { x: this.last!.x, y: this.last!.y };
    this.cursor(); this.dirty(); ed.emit();
  };
  private onUp = (e: PointerEvent): void => {
    this.touches.delete(e.pointerId);
    if (this.pinch) { if (this.touches.size < 2) this.pinch = null; return; }
    clearInterval(this.pulse);
    if (!this.down) return;
    this.down = false;
    const v = this.ev(e, this.clicks.n);
    this.last = v;
    ed.handler()?.up?.(v);
    this.hints = [];
    if (this.downTool === 'mid') { ed.over = null; this.downTool = null; }
    this.syncOver(); this.cursor(); this.dirty(); ed.emit();
  };
  private startPinch(): void { const [a, b] = [...this.touches.values()], r = this.over.getBoundingClientRect(), v = ed.cur!.view; this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), a: Math.atan2(b.y - a.y, b.x - a.x), z: v.z, rot: v.rot, c: this.toDoc((a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top) }; }
  private movePinch(): void { const [a, b] = [...this.touches.values()], p = this.pinch!, r = this.over.getBoundingClientRect(), z = clamp((p.z * Math.hypot(a.x - b.x, a.y - b.y)) / p.d, 0.005, 64), sx = (a.x + b.x) / 2 - r.left, sy = (a.y + b.y) / 2 - r.top; ed.cur!.view = { ...ed.cur!.view, z }; const q = this.toDoc(sx, sy), v = ed.cur!.view; this.set({ z, cx: v.cx + p.c.x - q.x, cy: v.cy + p.c.y - q.y }); }
  private onWheel = (e: WheelEvent): void => {
    if (!ed.cur) return;
    e.preventDefault();
    const v = this.ev(e), k = e.deltaMode === 1 ? 30 : e.deltaMode === 2 ? 400 : 1, z = ed.prefs.zoomWheel !== (e.ctrlKey || e.metaKey || e.altKey);
    if (z) { this.zoomAt(v.sx, v.sy, this.z * Math.exp((-e.deltaY * k) / (e.ctrlKey && Math.abs(e.deltaY) < 40 ? 120 : 420))); return; }
    const c = ed.cur.view, dx = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * k, dy = (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * k, a = Math.cos(-c.rot), b = Math.sin(-c.rot);
    this.set({ cx: c.cx + ((dx * a - dy * b) / c.z) * (c.flip ? -1 : 1), cy: c.cy + (dx * b + dy * a) / c.z });
  };
  /** Follow modifier keys so cursors and constraints update without moving the pointer. */
  keys(e: KeyboardEvent, down: boolean): void {
    const h = this.held;
    if (e.code === 'Space') h.space = down;
    h.shift = e.shiftKey; h.alt = e.altKey; h.ctrl = e.ctrlKey || e.metaKey;
    if (!this.down) this.syncOver();
    if (this.last) { const v = { ...this.last, shift: h.shift, alt: h.alt, ctrl: h.ctrl, t: performance.now() }; this.last = v; const t = ed.handler(); if (this.down) t?.drag?.(v); else t?.hover?.(v); }
    this.cursor(); this.dirty();
  }
  release(): void { const h = this.held; h.space = h.shift = h.alt = h.ctrl = false; if (!this.down) { ed.over = null; ed.emit(); } }
  private syncOver(): void {
    const h = this.held, d = ed.def();
    let o: string | null = null;
    if (h.space) o = h.ctrl || h.alt ? 'zoom' : 'hand';
    else if (!ed.modal && d) { if (h.ctrl && d.borrow !== false && !h.alt) o = ed.ws === 'vector' ? (d.id === 'selection' || d.id === 'direct' ? null : 'selection') : ed.ws === 'pixel' && d.id !== 'move' ? 'move' : null; else if (h.alt && d.altPick && !h.ctrl) o = 'eyedropper'; }
    if (o !== ed.over) { ed.over = o; ed.emit(); }
  }
  cursor(): void { const t = ed.handler(); this.over.style.cursor = cursorFor(t?.cursor?.(this.last) ?? 'crosshair'); }
  get pointer(): Ev | null { return this.last; }
  get pressed(): boolean { return this.down; }

  /* ---- guides ---- */
  private newGuide(e: PointerEvent, axis: 'v' | 'h'): void {
    if (!ed.cur) return;
    e.preventDefault();
    this.dragGuide(axis, undefined, e);
  }
  dragGuide(axis: 'v' | 'h', from: number | undefined, e?: PointerEvent): void {
    const move = (q: PointerEvent) => { const v = this.ev(q); let at = Math.round(axis === 'v' ? v.x : v.y); if (q.shiftKey) at = Math.round(at / 10) * 10; this.guide = { axis, at, from }; this.last = v; this.dirty(); };
    const up = (q: PointerEvent) => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      const g = this.guide; this.guide = null;
      if (!g) return;
      const v = this.ev(q), d = ed.doc, list = d.guides[axis].filter((_, i) => i !== from), off = v.sx < 0 || v.sy < 0 || v.sx > this.w || v.sy > this.h;
      if (!off) list.push(g.at);
      ed.commit(off ? 'Delete Guide' : from === undefined ? 'New Guide' : 'Move Guide', { doc: { ...d, guides: { ...d.guides, [axis]: list } } });
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    if (e) move(e);
  }
  /** Guide under a window position. */
  guideAt(sx: number, sy: number): { axis: 'v' | 'h'; i: number } | null {
    const d = ed.cur?.doc;
    if (!d || !ed.prefs.guides || !ed.prefs.extras || d.guides.locked) return null;
    for (const [i, x] of d.guides.v.entries()) if (Math.abs(this.toWin({ x, y: 0 }).x - sx) < 3) return { axis: 'v', i };
    for (const [i, y] of d.guides.h.entries()) if (Math.abs(this.toWin({ x: 0, y }).y - sy) < 3) return { axis: 'h', i };
    return null;
  }
}
/** Outline of a mask along pixel edges at half coverage. */
function antsOf(sel: Tiled, L: number, W: number, H: number): Path2D {
  const p = new Path2D(), k = 1 << L, b = sel.fill ? { x: 0, y: 0, w: W, h: H } : sel.bounds();
  if (!b) return p;
  const x0 = Math.floor(b.x / k) - 1, y0 = Math.floor(b.y / k) - 1, w = Math.ceil((b.x + b.w) / k) + 1 - x0, h = Math.ceil((b.y + b.h) / k) + 1 - y0, m = readLevel(sel, L, x0, y0, w, h);
  if (sel.fill) { const cw = Math.ceil(W / k), ch = Math.ceil(H / k); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x + x0 < 0 || y + y0 < 0 || x + x0 >= cw || y + y0 >= ch) m[y * w + x] = 0; }
  const cx = (v: number) => Math.min(b.x + b.w, Math.max(b.x, (v + x0) * k)), cy = (v: number) => Math.min(b.y + b.h, Math.max(b.y, (v + y0) * k)), exact = L > 0;
  const X = exact ? cx : (v: number) => v + x0, Y = exact ? cy : (v: number) => v + y0;
  for (let y = 1; y < h; y++) for (let x = 0, s = -1; x <= w; x++) { const e = x < w && m[y * w + x] >= 128 !== m[(y - 1) * w + x] >= 128; if (e && s < 0) s = x; else if (!e && s >= 0) { p.moveTo(X(s), Y(y)); p.lineTo(X(x), Y(y)); s = -1; } }
  for (let x = 1; x < w; x++) for (let y = 0, s = -1; y <= h; y++) { const e = y < h && m[y * w + x] >= 128 !== m[y * w + x - 1] >= 128; if (e && s < 0) s = y; else if (!e && s >= 0) { p.moveTo(X(x), Y(s)); p.lineTo(X(x), Y(y)); s = -1; } }
  return p;
}
export { diffDocs, outset, rectOf };
export type { Workspace };
