/** What a tool is: a description for the interface and a handler for the pointer. */
import type { Brush } from '../engine/brush';
import type { Pt, Rect } from '../engine/geom';
import { trace } from '../engine/path';
import type { Opts } from '../model/editor';
import type { SubPath, Workspace } from '../model/types';

/** Pointer event in document coordinates, so it can be used as a point. */
export interface Ev extends Pt { /** window position in CSS pixels */ sx: number; sy: number; /** pressure 0..1 */ p: number; tilt: number; shift: boolean; alt: boolean; ctrl: boolean; btn: number; /** click count */ n: number; t: number; pen: boolean }

export type Field =
  | { k: 'num'; id: string; label: string; def: number; min: number; max: number; step?: number; unit?: string; /** decimals */ d?: number; slider?: boolean; w?: number; tip?: string; /** drag scale follows a curve so small values are easy to hit */ log?: boolean }
  | { k: 'sel'; id: string; label?: string; def: string; items: readonly (readonly [string, string] | null)[]; w?: number; tip?: string }
  | { k: 'icons'; id: string; label?: string; def: string; items: readonly (readonly [string, string, string])[] }
  | { k: 'bool'; id: string; label: string; def: boolean; tip?: string }
  | { k: 'text'; id: string; label: string; def: string; w?: number }
  | { k: 'btn'; id?: string; label: string; icon?: string; run: () => void; off?: () => boolean; tip?: string; on?: () => boolean }
  | { k: 'info'; text: () => string }
  | { k: 'sep' }
  /** Widgets with their own interface: brush picker, gradient picker, paint, stroke, font and so on. */
  | { k: 'ui'; id?: string; ui: string; def?: unknown; label?: string };

export interface ToolDef {
  id: string; name: string; icon: string; key?: string; ws: readonly Workspace[]; opts?: readonly Field[] | ((o: Opts) => readonly Field[]);
  /** Toolbox position it shares with its siblings. */
  slot?: string; brush?: Partial<Brush>; make: () => Tool; /** one-line help in the status bar */ help?: string; /** Ctrl borrows the Move or Selection tool unless this is false */ borrow?: boolean; /** Alt borrows the Eyedropper */ altPick?: boolean; /** set when a tool can not work here; explains why */ stub?: string;
}
/** Menu line; null draws a divider. */
export type MenuItem = { label: string; run?: () => void; off?: () => boolean; on?: () => boolean; key?: string; sub?: MenuItem[] | (() => MenuItem[]) } | null;
export interface Tool {
  enter?(): void; leave?(): void;
  /** Right-click menu while this tool is in charge. */
  menu?(e: Ev): MenuItem[] | null;
  down?(e: Ev): void; drag?(e: Ev): void; up?(e: Ev): void; hover?(e: Ev): void; dbl?(e: Ev): void;
  /** Return true when the key was used. */
  key?(e: KeyboardEvent): boolean | void; keyup?(e: KeyboardEvent): void;
  draw?(g: Ov): void;
  cursor?(e: Ev | null): string;
  commit?(): void; cancel?(): void; busy?(): boolean; undo?(): boolean;
  /** The document changed underneath (undo, layer switch). */
  changed?(): void;
  opt?(id: string, v: unknown): void;
  /** Called about 30 times a second while the button is down (airbrush, symbol spray). */
  pulse?(): void;
  /** Text entry: characters typed or composed. */
  text?(s: string): void;
}

export interface Style { stroke?: string; fill?: string; w?: number; dash?: number[] }
/** Draws over the picture in screen space, taking document coordinates. */
export class Ov {
  constructor(readonly c: CanvasRenderingContext2D, readonly at: (p: Pt) => Pt, readonly z: number, readonly tok: (n: string) => string, readonly m: DOMMatrix, readonly size: { w: number; h: number }) {}
  private paint(s: Style): void {
    const { c } = this;
    if (s.fill) { c.fillStyle = s.fill; c.fill(); }
    if (s.stroke !== undefined || !s.fill) { c.strokeStyle = s.stroke ?? this.tok('--ov-line'); c.lineWidth = s.w ?? 1; c.setLineDash(s.dash ?? []); c.stroke(); c.setLineDash([]); }
  }
  /** Thin line that reads on any background: dark underneath, light on top. */
  duo(f: () => void, w = 1): void { const { c } = this; c.setLineDash([]); c.beginPath(); f(); c.strokeStyle = this.tok('--ov-dark'); c.lineWidth = w + 1.4; c.stroke(); c.strokeStyle = this.tok('--ov-light'); c.lineWidth = w; c.stroke(); }
  /** Moving dashes, for outlines that are still being drawn. */
  march(pts: readonly Pt[], closed: boolean): void { this.poly(pts, closed, { stroke: this.tok('--ov-light') }); this.c.lineDashOffset = -(performance.now() / 90) % 8; this.poly(pts, closed, { stroke: this.tok('--ov-dark'), dash: [4, 4] }); this.c.lineDashOffset = 0; }
  line(a: Pt, b: Pt, s: Style = {}): void { const p = this.at(a), q = this.at(b); this.c.beginPath(); this.c.moveTo(p.x, p.y); this.c.lineTo(q.x, q.y); this.paint(s); }
  poly(pts: readonly Pt[], closed: boolean, s: Style = {}): void { if (!pts.length) return; this.c.beginPath(); pts.forEach((v, i) => { const p = this.at(v); if (i) this.c.lineTo(p.x, p.y); else this.c.moveTo(p.x, p.y); }); if (closed) this.c.closePath(); this.paint(s); }
  subs(l: readonly SubPath[], s: Style = {}): void { const p = new Path2D(), q = new Path2D(); trace(q, l); p.addPath(q, this.m); const { c } = this; if (s.fill) { c.fillStyle = s.fill; c.fill(p, 'evenodd'); } if (s.stroke !== undefined || !s.fill) { c.strokeStyle = s.stroke ?? this.tok('--ov-line'); c.lineWidth = s.w ?? 1; c.setLineDash(s.dash ?? []); c.stroke(p); c.setLineDash([]); } }
  rect(r: Rect, s: Style = {}): void { this.poly([{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y }, { x: r.x + r.w, y: r.y + r.h }, { x: r.x, y: r.y + r.h }], true, s); }
  /** Marker at a document point with a fixed size on screen. */
  dot(p: Pt, r = 3, s: Style = {}, kind: 'sq' | 'ci' | 'di' = 'sq'): void {
    const q = this.at(p), { c } = this, x = Math.round(q.x) + 0.5, y = Math.round(q.y) + 0.5;
    c.beginPath();
    if (kind === 'ci') c.arc(x, y, r, 0, 7); else if (kind === 'di') { c.moveTo(x, y - r - 1); c.lineTo(x + r + 1, y); c.lineTo(x, y + r + 1); c.lineTo(x - r - 1, y); c.closePath(); } else c.rect(x - r, y - r, 2 * r, 2 * r);
    this.paint({ fill: this.tok('--ov-light'), stroke: this.tok('--ov-line'), ...s });
  }
  circle(p: Pt, r: number, s: Style = {}): void { const q = this.at(p); this.c.beginPath(); this.c.arc(q.x, q.y, Math.max(0, r), 0, 7); this.paint(s); }
  /** Small readout beside a point. */
  label(p: Pt, text: string, dx = 12, dy = 14): void {
    const q = this.at(p), { c } = this, ls = text.split('\n');
    c.font = '11px Tahoma, Verdana, sans-serif';
    const w = Math.max(...ls.map((l) => c.measureText(l).width)) + 10, h = ls.length * 14 + 5, x = Math.min(this.size.w - w - 2, Math.max(2, q.x + dx)), y = Math.min(this.size.h - h - 2, Math.max(2, q.y + dy));
    c.fillStyle = this.tok('--tip-bg'); c.strokeStyle = this.tok('--tip-line'); c.lineWidth = 1; c.fillRect(Math.round(x), Math.round(y), Math.ceil(w), h); c.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.ceil(w) - 1, h - 1);
    c.fillStyle = this.tok('--tip-ink'); c.textBaseline = 'top'; c.textAlign = 'left';
    ls.forEach((l, i) => c.fillText(l, Math.round(x) + 5, Math.round(y) + 4 + i * 14));
  }
}
