/** Application state: open documents and their history, the active tool, colours, and everything the interface reads. */
import { newBrush, type Brush } from '../engine/brush';
import { BLACK, WHITE, type RGBA } from '../engine/color';
import { diffDocs } from '../engine/composite';
import { solid, stroke } from '../engine/expand';
import type { Pt, Rect } from '../engine/geom';
import type { Tiled } from '../engine/tiles';
import type { Tool, ToolDef } from '../tools/api';
import type { Viewport } from '../ui/viewport';
import { findLayer, newState, uid } from './doc';
import type { Doc, Id, Layer, Paint, State, Stroke, SubPath, TextStyle, VNode, Workspace } from './types';

export interface View { /** screen pixels per document pixel */ z: number; /** document point at the centre of the window */ cx: number; cy: number; rot: number; flip: boolean }
export interface Entry { label: string; state: State; key?: string; t: number }
export interface Snapshot { id: Id; name: string; state: State }
export interface PhotoInfo { rating: number; flag: 0 | 1 | -1; label: string }

export class Session {
  readonly id = uid('S');
  hist: Entry[];
  at = 0;
  view: View;
  fitted = false;
  snaps: Snapshot[];
  /** State the History Brush paints from. */
  source: State;
  saved: State;
  lastSel: Tiled | null = null;
  file: FileSystemFileHandle | null = null;
  info: PhotoInfo = { rating: 0, flag: 0, label: '' };
  /** Which channels are displayed; null shows the composite. */
  show: { r: boolean; g: boolean; b: boolean } | null = null;
  constructor(public state: State, label = 'New') {
    this.hist = [{ label, state, t: 0 }];
    this.source = this.saved = state;
    this.snaps = [{ id: uid('Z'), name: state.doc.name, state }];
    this.view = { z: 1, cx: state.doc.w / 2, cy: state.doc.h / 2, rot: 0, flip: false };
  }
  get doc(): Doc { return this.state.doc; }
  get dirty(): boolean { return this.hist[this.at].state.doc !== this.saved.doc; }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Opts = Record<string, any>;
export interface Dialog { id: string; props?: Opts }
export type Clip = { t: 'pixels'; px: Tiled; r: Rect; doc: Id } | { t: 'layers'; layers: Layer[]; doc: Id } | { t: 'nodes'; nodes: VNode[] } | { t: 'develop'; d: Opts };
export const PREFS = {
  theme: 'cs2' as 'cs2' | 'modern', states: 60, units: 'px' as 'px' | 'in' | 'cm' | 'mm' | 'pt' | 'pica' | '%', cursor: 'normal' as 'normal' | 'full' | 'precise', crosshair: false,
  zoomWheel: false, dbl: false, rulers: false, grid: false, gridStep: 64, gridSub: 4, guides: true, smart: true, snap: true, snapGrid: false, pixelGrid: true, extras: true, edges: true, nudge: 1, scaleStrokes: true, scaleCorners: true,
  overprint: false, autoSelect: false, autoSelectKind: 'layer' as 'layer' | 'group', showTransform: false, twoCol: false, hiddenPanels: [] as string[], checker: 8, tips: true,
};
export type Prefs = typeof PREFS;
const KEY = 'stratum.prefs';

export class Editor {
  list: Session[] = [];
  cur: Session | null = null;
  ws: Workspace = 'pixel';
  tool = 'move';
  /** Tool borrowed while a key is held. */
  over: string | null = null;
  /** Transform, warp and similar jobs that take over until they are confirmed or cancelled. */
  modal: Tool | null = null;
  modalDef: ToolDef | null = null;
  opts: Record<string, Opts> = {};
  lastIn: Record<string, string> = {};
  fg: RGBA = BLACK;
  bg: RGBA = WHITE;
  vfill: Paint | null = solid(WHITE);
  vstroke: Stroke | null = stroke(BLACK, 1);
  /** Which vector swatch is in front. */
  vface: 'fill' | 'stroke' = 'fill';
  type: Partial<TextStyle> & { align?: string } = {};
  prefs: Prefs = { ...PREFS };
  clip: Clip | null = null;
  dialogs: Dialog[] = [];
  screen: 0 | 1 | 2 = 0;
  panelsOff = false;
  toolsOff = false;
  outline = false;
  /** Show the layer mask itself, as a red overlay or in grey. */
  maskView: 'red' | 'gray' | null = null;
  /** Paint blown highlights red and blocked shadows blue. */
  clipWarn = false;
  /** Path shown and edited in the Pixel workspace. */
  path: Id | null = null;
  /** Clone sources and similar values shared between tools and panels. */
  clone: { on: number; src: ({ x: number; y: number; layer: Id; doc: Id } | null)[]; dx: number; dy: number; sx: number; sy: number; rot: number; overlay: boolean } = { on: 0, src: [null, null, null, null, null], dx: 0, dy: 0, sx: 100, sy: 100, rot: 0, overlay: false };
  compare: '' | 'before' | 'split' = '';
  note: { text: string; kind: 'info' | 'warn'; n: number } | null = null;
  busy: { text: string; p: number | null } | null = null;
  /** Work path being drawn and other per-tool scratch the interface shows. */
  tick = 0;
  hoverAt: Pt | null = null;
  view: Viewport | null = null;
  defs = new Map<string, ToolDef>();
  /** Menu commands by id; the command table fills this in. */
  run: (id: string, arg?: unknown) => void = () => {};
  private impl = new Map<string, Tool>();
  private subs = new Set<() => void>();
  private raf = 0;

  constructor() { try { const p = JSON.parse(localStorage.getItem(KEY) ?? '{}'); this.prefs = { ...PREFS, ...p.prefs }; this.opts = p.opts ?? {}; } catch { /* first run, or storage is blocked */ } }
  savePrefs(): void { try { localStorage.setItem(KEY, JSON.stringify({ prefs: this.prefs, opts: Object.fromEntries(Object.entries(this.opts).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([n]) => !n.startsWith('_')))])) })); } catch { /* preferences are a convenience */ } }

  /* ---- subscriptions ---- */
  sub = (fn: () => void): (() => void) => { this.subs.add(fn); return () => this.subs.delete(fn); };
  /** Tell the interface something changed. Coalesced to one pass per frame. */
  emit(): void { if (this.raf) return; this.raf = requestAnimationFrame(() => { this.raf = 0; this.tick++; for (const f of [...this.subs]) f(); }); }
  now(): void { if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0; this.tick++; for (const f of [...this.subs]) f(); }

  /* ---- current document ---- */
  get s(): State { return this.cur!.state; }
  get doc(): Doc { return this.cur!.state.doc; }
  get layer(): Layer | null { const s = this.cur?.state; return s ? findLayer(s.doc, s.active[s.active.length - 1]) : null; }
  get active(): Layer[] { const s = this.cur?.state; return s ? s.active.map((id) => findLayer(s.doc, id)).filter((l): l is Layer => !!l) : []; }
  open(doc: Doc, label = 'New', view?: Partial<View>): Session {
    this.finish();
    const s = new Session(newState(doc), label);
    if (view) Object.assign(s.view, view);
    this.list = [...this.list, s];
    this.focus(s);
    return s;
  }
  focus(s: Session | null): void {
    if (this.cur === s) return;
    this.finish();
    this.cur = s;
    this.view?.switched();
    this.emit();
  }
  close(s: Session): void { const i = this.list.indexOf(s); this.finish(); this.list = this.list.filter((x) => x !== s); if (this.cur === s) { this.cur = null; this.focus(this.list[Math.min(i, this.list.length - 1)] ?? null); this.view?.switched(); } this.emit(); }

  /* ---- editing ---- */
  /** Change what is on screen without recording it. Pass the touched areas when known. */
  live(p: Partial<State>, rects?: Rect[] | 'all'): void {
    const c = this.cur;
    if (!c) return;
    const a = c.state;
    c.state = { ...a, ...p };
    if (p.doc && p.doc !== a.doc) { this.view?.damage(rects ?? diffDocs(a.doc, p.doc)); }
    if (p.sel !== undefined && p.sel !== a.sel) this.view?.selChanged(a.sel);
    this.view?.dirty();
    this.emit();
  }
  /** Record the present state as one undoable step. Steps that share a key within a moment merge. */
  commit(label: string, p?: Partial<State>, key?: string, rects?: Rect[] | 'all'): void {
    const c = this.cur;
    if (!c) return;
    if (p) this.live(p, rects);
    const last = c.hist[c.at], t = Date.now();
    if (c.state === last.state) return;
    if (key && last.key === key && t - last.t < 1500 && c.at === c.hist.length - 1) c.hist = [...c.hist.slice(0, -1), { label, state: c.state, key, t }];
    else { c.hist = [...c.hist.slice(0, c.at + 1), { label, state: c.state, key, t }]; c.at = c.hist.length - 1; this.trim(c); }
    this.emit();
  }
  /** Change something that is not worth an undo step, such as which layer is active. */
  tweak(p: Partial<State>): void {
    const c = this.cur;
    if (!c) return;
    const top = c.state === c.hist[c.at].state;
    this.live(p);
    if (top) c.hist = c.hist.map((h, i) => (i === c.at ? { ...h, state: c.state } : h));
  }
  /** Drop unrecorded changes. */
  revert(): void { const c = this.cur; if (c && c.state !== c.hist[c.at].state) this.to(c.hist[c.at].state); }
  private to(st: State): void {
    const c = this.cur!, a = c.state;
    c.state = st;
    this.view?.damage(diffDocs(a.doc, st.doc));
    if (a.sel !== st.sel) this.view?.selChanged(a.sel);
    this.view?.dirty();
    this.emit();
  }
  goto(i: number): void { const c = this.cur; if (!c || i < 0 || i >= c.hist.length) return; if (this.modal) { this.cancel(); return; } c.at = i; this.to(c.hist[i].state); this.handler()?.changed?.(); }
  undo(): void { const h = this.handler(); if (h?.undo?.()) return; if (this.cur && this.cur.state !== this.cur.hist[this.cur.at].state && h?.busy?.()) { h.cancel?.(); return; } this.goto((this.cur?.at ?? 0) - 1); }
  redo(): void { this.goto((this.cur?.at ?? 0) + 1); }
  restore(st: State, label: string): void { this.to(st); this.commit(label); }
  private trim(c: Session): void {
    const over = c.hist.length - this.prefs.states;
    if (over > 0) { c.hist = c.hist.slice(over); c.at -= over; }
    if (c.hist.length < 12 || c.hist.length % 6) return;
    // unique tile memory, newest first; old steps go once it passes the budget
    const seen = new Set<object>(); let sum = 0, keep = c.hist.length;
    for (let i = c.hist.length - 1; i >= 0; i--) {
      const visit = (ls: readonly Layer[]) => { for (const l of ls) { if (l.kind === 'group') visit(l.kids); for (const t of [l.kind === 'raster' ? l.px : null, l.mask?.m]) if (t) for (const b of t.tiles.values()) if (!seen.has(b)) { seen.add(b); sum += b.length; } } };
      visit(c.hist[i].state.doc.layers);
      if (sum > 1.4e9 && i < c.hist.length - 3) { keep = c.hist.length - 1 - i; break; }
    }
    if (keep < c.hist.length) { const cut = c.hist.length - keep; c.hist = c.hist.slice(cut); c.at -= cut; }
  }

  /* ---- tools ---- */
  def(id: string = this.tool): ToolDef | undefined { return this.defs.get(id); }
  get(id: string): Tool | null {
    let t = this.impl.get(id);
    if (!t) { const d = this.defs.get(id); if (!d) return null; t = d.make(); this.impl.set(id, t); }
    return t;
  }
  /** Whoever receives pointer and key events right now. */
  handler(): Tool | null { return this.over ? this.get(this.over) : this.modal ?? this.get(this.tool); }
  /** The tool whose options are on show. */
  shown(): ToolDef | undefined { return this.modalDef ?? this.def(this.over && this.over !== 'hand' && this.over !== 'zoom' ? this.over : this.tool); }
  pick(id: string): void {
    const d = this.defs.get(id);
    if (!d) return;
    if (d.stub) { this.say(d.stub, 'warn'); return; }
    this.finish();
    if (id !== this.tool) { this.get(this.tool)?.leave?.(); this.tool = id; this.lastIn[d.slot ?? id] = id; this.get(id)?.enter?.(); }
    this.view?.dirty();
    this.emit();
  }
  /** Confirm whatever job is open. */
  finish(): void { const m = this.modal; if (m) { this.modal = null; this.modalDef = null; m.commit?.(); m.leave?.(); this.view?.dirty(); this.emit(); return; } const t = this.impl.get(this.tool); if (t?.busy?.()) t.commit?.(); }
  cancel(): void { const m = this.modal; if (m) { this.modal = null; this.modalDef = null; m.cancel?.(); m.leave?.(); } else this.get(this.tool)?.cancel?.(); this.view?.dirty(); this.emit(); }
  start(t: Tool, d: ToolDef): void { this.finish(); this.modal = t; this.modalDef = d; t.enter?.(); this.view?.dirty(); this.emit(); }

  /** Options of a tool, filled in with its defaults. */
  o(id: string = this.tool): Opts {
    let o = this.opts[id];
    const d = this.defs.get(id) ?? (this.modalDef?.id === id ? this.modalDef : undefined);
    if (!o) this.opts[id] = o = {};
    if (d && !o._ok) { const n: Opts = { ...o, _ok: true }; for (const f of typeof d.opts === 'function' ? d.opts({}) : d.opts ?? []) if ('id' in f && f.id && 'def' in f && n[f.id] === undefined) n[f.id] = f.def; if (d.brush) n.brush = newBrush({ ...d.brush, ...n.brush }); this.opts[id] = o = n; }
    return o;
  }
  setO(p: Opts, id: string = this.shown()?.id ?? this.tool): void { this.opts[id] = { ...this.o(id), ...p }; for (const k of Object.keys(p)) this.handler()?.opt?.(k, p[k]); this.view?.dirty(); this.emit(); }
  brush(id: string = this.tool): Brush { return this.o(id).brush ?? newBrush(); }
  setBrush(p: Partial<Brush>, id: string = this.tool): void { this.setO({ brush: { ...this.brush(id), ...p } }, id); }

  setFg(c: RGBA): void { this.fg = c; this.get(this.tool)?.opt?.('fg', c); this.emit(); }
  setBg(c: RGBA): void { this.bg = c; this.emit(); }
  pref(p: Partial<Prefs>): void { this.prefs = { ...this.prefs, ...p }; if (p.theme) { document.documentElement.setAttribute('data-theme', p.theme); this.view?.themed(); } this.savePrefs(); this.view?.dirty(); this.emit(); }
  setWs(w: Workspace): void { if (w === this.ws) return; this.finish(); this.ws = w; const d = this.def(); if (d && !d.ws.includes(w)) this.pick(this.lastWs[w]); this.view?.damage('all'); this.view?.dirty(); this.emit(); }
  lastWs: Record<Workspace, string> = { pixel: 'move', vector: 'selection', photo: 'hand' };
  dialog(id: string, props?: Opts): void { this.dialogs = [...this.dialogs, { id, props }]; this.emit(); }
  closeDialog(id?: string): void { this.dialogs = id ? this.dialogs.filter((d) => d.id !== id) : this.dialogs.slice(0, -1); this.emit(); }
  say(text: string, kind: 'info' | 'warn' = 'info'): void { this.note = { text, kind, n: (this.note?.n ?? 0) + 1 }; this.emit(); }
  /** Run something slow with the busy indicator showing. */
  async work<T>(text: string, fn: (step: (p: number, t?: string) => Promise<void>) => T | Promise<T>): Promise<T | undefined> {
    this.busy = { text, p: null }; this.now();
    const breathe = () => new Promise<void>((r) => setTimeout(r, 0));
    await breathe(); await breathe();
    try { return await fn(async (p, t) => { this.busy = { text: t ?? text, p }; this.now(); await breathe(); }); }
    catch (e) { console.error(e); this.say(e instanceof Error ? e.message : String(e), 'warn'); return undefined; }
    finally { this.busy = null; this.emit(); }
  }
}
export const ed = new Editor();
export type { SubPath };
