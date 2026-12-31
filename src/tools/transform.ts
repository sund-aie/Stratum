/** Free Transform and Warp: a job that takes over until it is confirmed with Enter or dropped with Esc. */
import { layerBounds, visualBounds } from '../engine/composite';
import { blendInto } from '../engine/blend';
import { add, boundsOf, center, corners, cross, dist, dot, homoInv, homoMul, homoOfMat, homoPt, homography, inPoly, matAbout, matMul, matPt, matR, matS, matT, mid, mul, norm, snapAngle, sub, union, type Homo, type Mat, type Pt, type Rect } from '../engine/geom';
import { even, netDrop, netFind, netFrom, netHandle, netLines, netMap, netNode, netPt, netPull, netSplit, type Net } from '../engine/net';
import { warpFn } from '../engine/text';
import { Tiled, readLevel, type Buf } from '../engine/tiles';
import { Proxy, drawMesh, gridMesh, type Mesh, type Method } from '../engine/warp';
import { canvasRect, findLayer, lockedBy, mapLayer, uniqueName } from '../model/doc';
import { ed } from '../model/editor';
import { isFlat, leaves, matOf, moveLayer, movePlane, type Move } from '../model/remap';
import type { Id, Layer, RasterLayer, State, WarpStyle } from '../model/types';
import { boundsAll, findNodes, mapNodes, transformNode } from '../model/vops';
import { bendNode } from '../model/remap';
import type { Ev, Field, MenuItem, Ov, Tool, ToolDef } from './api';
import { snapRect, snapTargets, type Snap } from './common';
import { resizeCursor } from '../ui/cursors';

export type TfMode = 'free' | 'scale' | 'rotate' | 'skew' | 'distort' | 'perspective' | 'warp';
type What = 'layers' | 'sel' | 'nodes' | 'path';
/** Selected pixels lifted out of a layer: what stays, what moves. */
export function lift(l: RasterLayer, sel: Tiled, keep = false): { rest: Tiled; cut: Tiled } {
  const re = l.px.edit(), ce = new Tiled(4).edit(), bg = l.background;
  for (const [k, t] of l.px.tiles) {
    const X = ((k % 65536) - 32768) * 256, Y = (Math.floor(k / 65536) - 32768) * 256, m = sel.read(X + l.x, Y + l.y, 256, 256); let any = false;
    for (let i = 0; i < m.length; i++) if (m[i]) { any = true; break; }
    if (!any) continue;
    const c = new Uint8ClampedArray(t.length), r = keep ? null : t.slice();
    for (let i = 0, q = 0; i < m.length; i++, q += 4) {
      const v = m[i]; if (!v || !t[q + 3]) continue;
      c[q] = t[q]; c[q + 1] = t[q + 1]; c[q + 2] = t[q + 2]; c[q + 3] = (t[q + 3] * v) / 255;
      if (r) { if (bg) { const f = v / 255, b = ed.bg; r[q] += (b.r - r[q]) * f; r[q + 1] += (b.g - r[q + 1]) * f; r[q + 2] += (b.b - r[q + 2]) * f; } else r[q + 3] = (t[q + 3] * (255 - v)) / 255; }
    }
    ce.write(X, Y, 256, 256, c); if (r) re.write(X, Y, 256, 256, r);
  }
  return { rest: re.flush(), cut: ce.flush() };
}
/** Drop floating pixels onto a layer's own. Both planes share the layer's origin. */
export function settle(rest: Tiled, cut: Tiled): Tiled {
  const b = cut.bounds(); if (!b) return rest;
  const e = rest.edit();
  for (const [k, t] of cut.tiles) { const X = ((k % 65536) - 32768) * 256, Y = (Math.floor(k / 65536) - 32768) * 256, d = rest.read(X, Y, 256, 256); blendInto(d, t, { x: X, y: Y, w: 256 }); e.write(X, Y, 256, 256, d); }
  return e.flush();
}

let again: Move | null = null;
export const lastMove = (): Move | null => again;
const WARPS: readonly (readonly [string, string] | null)[] = [['custom', 'Custom'], null, ['arc', 'Arc'], ['arcLower', 'Arc Lower'], ['arcUpper', 'Arc Upper'], null, ['arch', 'Arch'], ['bulge', 'Bulge'], ['shellLower', 'Shell Lower'], ['shellUpper', 'Shell Upper'], null, ['flag', 'Flag'], ['wave', 'Wave'], ['fish', 'Fish'], ['rise', 'Rise'], null, ['fisheye', 'Fisheye'], ['inflate', 'Inflate'], ['squeeze', 'Squeeze'], ['twist', 'Twist']];
const INTERP: Field = { k: 'sel', id: 'interp', label: 'Interpolation', def: 'bicubic', w: 118, items: [['nearest', 'Nearest Neighbor'], ['bilinear', 'Bilinear'], ['bicubic', 'Bicubic']] };

export class Transform implements Tool {
  private st0!: State; private r!: Rect; private q!: Pt[]; private ref!: Pt; private ls: Layer[] = []; private ids: Id[] = [];
  private px = new Map<Id, { p: Proxy | null; m: Proxy | null; rest: Tiled | null; cut: Tiled | null; src: Tiled }>(); private float: { rest: Tiled; cut: Tiled } | null = null;
  private net: Net | null = null; private preset = 'custom'; private bend = { b: 50, h: 0, v: 0, vert: false };
  private hot: { k: 'move' | 'rot' | 'c' | 's' | 'ref' | 'node' | 'handle' | 'pull'; i: number; h?: number } | null = null; private g0: { p: Pt; q: Pt[]; ref: Pt; net: Net | null; uv?: { u: number; v: number } } | null = null;
  private sn: Snap = { v: [], h: [] }; private hist: { q: Pt[]; ref: Pt; net: Net | null }[] = []; private tip = ''; private at: Pt | null = null; private picked = new Set<number>(); private lastR: Rect | null = null; private refSet = false;
  constructor(public mode: TfMode = 'free', private what: What = 'layers', private pathId: Id | null = null) {}

  /** Returns false after saying why nothing can be transformed. */
  static open(mode: TfMode = 'free', what?: What): Transform | null {
    if (!ed.cur) return null;
    const s = ed.s, w: What = what ?? (ed.ws === 'vector' && s.vsel.nodes.length ? 'nodes' : ed.path && !ed.s.sel && /path|pen/i.test(ed.tool) ? 'path' : 'layers'), t = new Transform(mode, w, ed.path);
    if (!t.gather()) return null;
    if (ed.modal instanceof Transform) { ed.modal.setMode(mode); return ed.modal; }
    ed.start(t, TRANSFORM);
    return t;
  }
  private gather(): boolean {
    const s = ed.s; this.st0 = s;
    if (this.what === 'sel') { const b = s.sel?.bounds(); if (!b) { ed.say('Make a selection first.', 'warn'); return false; } this.r = b; }
    else if (this.what === 'nodes') { const b = boundsAll(findNodes(s.doc, s.vsel.nodes).map((f) => f.node), s.doc.symbols); if (!b) return false; this.r = b; this.ids = s.vsel.nodes; }
    else if (this.what === 'path') { const p = s.doc.paths.find((q) => q.id === this.pathId), b = p && boundsOf(p.subs.flatMap((q) => q.pts)); if (!b) { ed.say('Draw or choose a path first.', 'warn'); return false; } this.r = b; }
    else {
      const l0 = ed.active;
      if (!l0.length) { ed.say('Select a layer to transform.', 'warn'); return false; }
      let doc = s.doc, freed = false;
      for (const l of l0) {
        if (l.kind === 'raster' && l.background && !s.sel) { doc = mapLayer(doc, l.id, (q) => ({ ...(q as RasterLayer), background: false, name: uniqueName(doc, 'Layer 0').replace(/ 1$/, ''), lock: { ...q.lock, position: false } })); freed = true; }
        else if (lockedBy(doc, l.id, 'position') && !(l.kind === 'raster' && l.background)) { ed.say(`Could not transform "${l.name}" because its position is locked.`, 'warn'); return false; }
      }
      if (freed) { ed.live({ doc }); this.st0 = ed.s; }
      const act = ed.active, one = act.length === 1 && act[0].kind === 'raster' && !act[0].smart ? (act[0] as RasterLayer) : null;
      if (s.sel && one && s.target !== 'mask') { this.float = lift(one, s.sel); const b = this.float.cut.bounds(); if (!b) { ed.say('Could not transform because the selected area is empty.', 'warn'); this.float = null; return false; } this.r = { x: b.x + one.x, y: b.y + one.y, w: b.w, h: b.h }; this.ls = [one]; }
      else { this.ls = act; const b = act.reduce<Rect | null>((a, l) => union(a, geo(l)), null); if (!b) { ed.say('Could not transform because the layer is empty.', 'warn'); return false; } this.r = b; }
    }
    const r = this.r; if (r.w < 0.01) r.w = 0.01; if (r.h < 0.01) r.h = 0.01;
    this.q = corners(this.r); this.ref = center(this.r);
    if (this.mode === 'warp') this.toWarp();
    return true;
  }
  enter(): void { this.show(); }
  private planes(l: RasterLayer | Layer) {
    let e = this.px.get(l.id);
    if (!e) { const f = this.float && l.kind === 'raster' ? this.float : null, src = f ? f.cut : l.kind === 'raster' ? l.px : Tiled.CLEAR; e = { p: l.kind === 'raster' ? new Proxy(src, l.x, l.y) : null, m: l.mask && l.mask.linked && !f && !l.mask.m.fill ? new Proxy(l.mask.m, 0, 0) : null, rest: f ? f.rest : null, cut: f ? f.cut : null, src }; this.px.set(l.id, e); }
    return e;
  }
  /** Forward map of the box, without the bend. */
  private h(): Homo { return homography(corners(this.r), this.q); }
  private mesh(): Mesh | null { const n = this.net; if (!n) return null; const k = Math.max(6, Math.round(26 / Math.max(n.us.length - 1, n.vs.length - 1))); return gridMesh(this.r, k * (n.us.length - 1), k * (n.vs.length - 1), (_, u, v) => netPt(n, u, v)); }
  private bendF(): (p: Pt) => Pt { const n = this.net!, r = this.r; return (p) => netPt(n, (p.x - r.x) / r.w, (p.y - r.y) / r.h); }
  private box(): Rect { return boundsOf(this.net ? netLines(this.net).flat() : this.q)!; }

  /** Refresh what is on screen. */
  private show(): void {
    const v = ed.view; if (!v) return;
    const h = this.net ? null : this.h(), mesh = this.mesh(), flat = !!h && isFlat(h), smooth = (ed.o('transform').interp as Method) !== 'nearest', dmg: Rect[] = [], b = this.box();
    if (this.what === 'sel') { ed.live({ sel: movePlane(this.st0.sel!, 0, 0, { h: h ?? homoOfMat([1, 0, 0, 1, 0, 0]), mesh: mesh ?? undefined, how: 'bilinear', clip: canvasRect(ed.doc) }) }); return; }
    if (this.what === 'nodes') { const f = this.net ? this.bendF() : (p: Pt) => homoPt(h!, p); ed.live({ doc: mapNodes(this.st0.doc, this.ids, (n) => (flat ? transformNode(n, matOf(h!), { strokes: ed.prefs.scaleStrokes }) : bendNode(n, f, { h: h ?? homoOfMat([1, 0, 0, 1, 0, 0]), mesh: mesh ?? undefined, how: 'bilinear' }))) }); return; }
    if (this.what === 'path') { const f = this.net ? this.bendF() : (p: Pt) => homoPt(h!, p); const l = moveLayer({ kind: 'adjust', vmask: { subs: this.st0.doc.paths.find((p) => p.id === this.pathId)!.subs, on: true }, mask: undefined } as unknown as Layer, { h: h ?? homoOfMat([1, 0, 0, 1, 0, 0]), f, mesh: mesh ?? undefined, how: 'bilinear' }); ed.live({ doc: { ...this.st0.doc, paths: this.st0.doc.paths.map((p) => (p.id === this.pathId ? { ...p, subs: l.vmask!.subs } : p)) } }); return; }
    let doc = this.st0.doc;
    for (const l of leaves(this.ls)) {
      if (l.kind === 'raster') {
        const e = this.planes(l), P = e.p!;
        v.r.over.set(l.id, (L, x, y, w, hh) => {
          const o = mesh ? drawMesh(e.src, l.x, l.y, mesh, L, x, y, w, hh, smooth ? 'bilinear' : 'nearest') : P.draw(h!, L, x, y, w, hh, smooth);
          if (!e.rest) return o;
          const s = Math.pow(2, -L), d = readLevel(e.rest, L, x - Math.round(l.x * s), y - Math.round(l.y * s), w, hh).slice() as Buf; if (o) blendInto(d, o, { x, y, w }); return d;
        });
        if (e.m) { const M = e.m; v.r.over.set(`${l.id}:mask`, (L, x, y, w, hh) => (mesh ? drawMesh(l.mask!.m, 0, 0, mesh, L, x, y, w, hh, 'bilinear') : M.draw(h!, L, x, y, w, hh))); }
      } else { const mv: Move = { h: h ?? homoOfMat([1, 0, 0, 1, 0, 0]), f: this.net ? this.bendF() : undefined, mesh: mesh ?? undefined, how: 'bilinear', scaleFx: false }; doc = mapLayer(doc, l.id, () => moveLayer(findLayer(this.st0.doc, l.id)!, mv)); }
      const g = visualBounds(l, this.st0.doc), m = g ? Math.max(4, (g.w - this.r.w) / 2, (g.h - this.r.h) / 2) + 4 : 4, R = { x: b.x - m, y: b.y - m, w: b.w + 2 * m, h: b.h + 2 * m };
      dmg.push(R); if (g) dmg.push(g);
    }
    // a group's own mask moves with it
    const now = dmg.reduce<Rect | null>((a, x) => union(a, x), null); if (this.lastR) dmg.push(this.lastR); this.lastR = now;
    if (doc !== ed.doc) ed.live({ doc });
    v.damage(dmg);
  }
  private remember(): void { this.hist.push({ q: this.q, ref: this.ref, net: this.net }); }
  undo(): boolean { const h = this.hist.pop(); if (!h) { ed.cancel(); return true; } this.q = h.q; this.ref = h.ref; this.net = h.net; this.show(); ed.emit(); return true; }

  /* ---- numbers ---- */
  /** Position, size, turn and slant of the box, or null once it is no longer a parallelogram. */
  nums(): { x: number; y: number; w: number; h: number; a: number; sk: number } | null {
    if (this.net) return null;
    const [a, b, c, d] = this.q, u = sub(b, a), v = sub(d, a); if (dist(add(add(a, u), v), c) > 0.01 * (Math.abs(u.x) + Math.abs(v.y) + 1)) return null;
    const ang = Math.atan2(u.y, u.x), W = Math.hypot(u.x, u.y), n = { x: -Math.sin(ang), y: Math.cos(ang) }, H = dot(v, n), S = dot(v, norm(u));
    return { x: this.ref.x, y: this.ref.y, w: (W / this.r.w) * 100, h: (H / this.r.h) * 100, a: (ang * 180) / Math.PI, sk: (-Math.atan2(S, H) * 180) / Math.PI };
  }
  setNum(k: 'x' | 'y' | 'w' | 'h' | 'a' | 'sk', val: number): void {
    const n = this.nums(); if (!n) return;
    this.remember();
    if (k === 'x' || k === 'y') { const d = { x: k === 'x' ? val - n.x : 0, y: k === 'y' ? val - n.y : 0 }; this.q = this.q.map((p) => add(p, d)); this.ref = add(this.ref, d); }
    else {
      const m = { ...n, [k]: val }; if (ed.o('transform').link) { if (k === 'w') m.h = (n.h * val) / (n.w || 1); if (k === 'h') m.w = (n.w * val) / (n.h || 1); }
      const inv = homoInv(this.h()), s = homoPt(inv, this.ref), A = (z: typeof n): Mat => { const a = (z.a * Math.PI) / 180, t = Math.tan((-z.sk * Math.PI) / 180); return matMul(matT(this.ref.x, this.ref.y), matMul(matR(a), matMul([1, 0, t, 1, 0, 0], matMul(matS(z.w / 100, z.h / 100), matT(-s.x, -s.y))))); };
      this.q = corners(this.r).map((p) => matPt(A(m), p));
    }
    this.show(); ed.emit();
  }
  apply(m: Mat): void { this.remember(); if (this.net) this.net = netMap(this.net, (p) => matPt(m, p)); this.q = this.q.map((p) => matPt(m, p)); this.ref = matPt(m, this.ref); this.show(); ed.view?.dirty(); ed.emit(); }
  turn(deg: number): void { this.apply(matAbout(matR((deg * Math.PI) / 180), this.ref)); }
  flip(h: boolean): void { this.apply(matAbout(matS(h ? -1 : 1, h ? 1 : -1), this.ref)); }
  setMode(m: TfMode): void { if (m === 'warp') { if (!this.net) { this.remember(); this.toWarp(); } } else if (this.net) { this.net = null; this.preset = 'custom'; } this.mode = m; this.show(); ed.emit(); }
  get warping(): boolean { return !!this.net; }

  /* ---- warp ---- */
  private toWarp(cols = 1, rows = 1): void { const h = this.h(), r = this.r; this.net = netFrom((u, v) => homoPt(h, { x: r.x + r.w * u, y: r.y + r.h * v }), even(cols), even(rows)); this.mode = 'warp'; this.picked.clear(); }
  grid(v: string): void { this.remember(); const n = +v || 1; if (this.net && this.preset === 'custom' && n > 1) { for (const t of even(n).slice(1, -1)) { this.net = netSplit(this.net, 'u', t); this.net = netSplit(this.net, 'v', t); } } else this.toWarp(n, n); this.show(); ed.emit(); }
  /** Preset envelope. */
  shape(style: string, b = this.bend): void {
    this.preset = style; this.bend = b;
    if (style === 'custom') { ed.emit(); return; }
    const f = warpFn({ style: style as WarpStyle, vertical: b.vert, bend: b.b, h: b.h, v: b.v }, this.r), h = this.h(), r = this.r;
    this.net = netFrom((u, v) => homoPt(h, f({ x: r.x + r.w * u, y: r.y + r.h * v })), even(4), even(4)); this.show(); ed.emit();
  }
  get warp() { return { style: this.preset, ...this.bend }; }
  split(axis: 'u' | 'v' | 'both', p: Pt): void { const f = this.net && netFind(this.net, p); if (!f) return; this.remember(); if (axis !== 'v') this.net = netSplit(this.net!, 'u', f.u); if (axis !== 'u') this.net = netSplit(this.net!, 'v', f.v); this.preset = 'custom'; this.show(); ed.emit(); }
  unsplit(): void { const n = this.net; if (!n || !this.picked.size) return; const i = [...this.picked][0], C = n.us.length, c = i % C, r = Math.floor(i / C); this.remember(); this.net = netDrop(netDrop(n, 'u', c), 'v', r); this.picked.clear(); this.show(); ed.emit(); }

  /* ---- pointer ---- */
  private win(p: Pt): Pt { return ed.view!.toWin(p); }
  private hit(e: Ev): NonNullable<Transform['hot']> {
    const near = (p: Pt, r = 8) => { const w = this.win(p); return Math.hypot(w.x - e.sx, w.y - e.sy) < r; };
    if (this.net) {
      const n = this.net, C = n.us.length, R = n.vs.length;
      for (const i of this.picked.size ? [...this.picked] : []) for (let h = 0; h < 4; h++) { const q = n.n[i].h[h]; if ((q.x || q.y) && near(add(n.n[i], q), 7)) return { k: 'handle', i, h }; }
      if (C === 2 && R === 2) for (let i = 0; i < 4; i++) for (let h = 0; h < 4; h++) { const q = n.n[i].h[h]; if ((q.x || q.y) && near(add(n.n[i], q), 7)) return { k: 'handle', i, h }; }
      for (let i = 0; i < n.n.length; i++) if (near(n.n[i])) return { k: 'node', i };
      const o = this.outline(); return inPoly(o, e.x, e.y) ? { k: 'pull', i: 0 } : { k: 'rot', i: 0 };
    }
    if (ed.o('transform').showRef !== false && near(this.ref, 7) && this.mode !== 'distort') return { k: 'ref', i: 0 };
    for (let i = 0; i < 4; i++) if (near(this.q[i])) return { k: 'c', i };
    for (let i = 0; i < 4; i++) if (near(mid(this.q[i], this.q[(i + 1) % 4]))) return { k: 's', i };
    return inPoly(this.q, e.x, e.y) ? { k: 'move', i: 0 } : { k: 'rot', i: 0 };
  }
  private outline(): Pt[] { const n = this.net!, o: Pt[] = [], N = 24; for (let i = 0; i < N; i++) o.push(netPt(n, i / N, 0)); for (let i = 0; i < N; i++) o.push(netPt(n, 1, i / N)); for (let i = N; i > 0; i--) o.push(netPt(n, i / N, 1)); for (let i = N; i > 0; i--) o.push(netPt(n, 0, i / N)); return o; }
  cursor(e: Ev | null): string {
    const h = this.hot ?? (e ? this.hit(e) : null); if (!h) return 'default';
    if (h.k === 'move') return 'move'; if (h.k === 'ref') return 'crosshair'; if (h.k === 'rot') return 'rotateView';
    if (h.k === 'node' || h.k === 'handle' || h.k === 'pull') return 'arrow';
    const c = this.win(h.k === 'c' ? this.q[h.i] : mid(this.q[h.i], this.q[(h.i + 1) % 4])), o = this.win(center(boundsOf(this.q)!)); if (e?.ctrl || this.mode === 'distort') return 'arrowWhite';
    return resizeCursor((Math.atan2(c.y - o.y, c.x - o.x) * 180) / Math.PI);
  }
  down(e: Ev): void {
    const h = this.hit(e); this.at = e;
    if (!this.net && e.alt && !e.shift && !e.ctrl && h.k === 'move' && ed.o('transform').showRef !== false) { /* Alt-click sets the reference point */ this.refSet = true; }
    this.remember(); this.hot = h; this.g0 = { p: { x: e.x, y: e.y }, q: this.q, ref: this.ref, net: this.net };
    if (h.k === 'node') { if (e.shift) { if (this.picked.has(h.i)) this.picked.delete(h.i); else this.picked.add(h.i); } else if (!this.picked.has(h.i)) this.picked = new Set([h.i]); }
    else if (h.k === 'pull') { this.picked.clear(); this.g0.uv = netFind(this.net!, e) ?? undefined; } else if (h.k === 'handle') this.picked = new Set([h.i]);
    this.sn = snapTargets(new Set(this.what === 'layers' ? this.ls.map((l) => l.id) : this.ids));
  }
  drag(e: Ev): void {
    const h = this.hot, g = this.g0; if (!h || !g) return;
    this.at = e; const d = sub(e, g.p), v = ed.view!, k0 = Math.hypot(d.x, d.y) * v.z; if (k0 < 2 && !this.tip) return;
    this.refSet = false;
    if (this.net && g.net) {
      if (h.k === 'node') this.net = netNode(g.net, this.picked.size ? this.picked : new Set([h.i]), d);
      else if (h.k === 'handle') this.net = netHandle(g.net, h.i, h.h!, e, e.alt || (g.net.us.length === 2 && g.net.vs.length === 2));
      else if (h.k === 'pull' && g.uv) this.net = netPull(g.net, g.uv.u, g.uv.v, d);
      else if (h.k === 'rot') { const a = Math.atan2(e.y - g.ref.y, e.x - g.ref.x) - Math.atan2(g.p.y - g.ref.y, g.p.x - g.ref.x), m = matAbout(matR(e.shift ? snapAngle(a, Math.PI / 12) : a), g.ref); this.net = netMap(g.net, (p) => matPt(m, p)); this.tip = `${((a * 180) / Math.PI).toFixed(1)}\u00b0`; }
      if (h.k !== 'rot') { this.tip = ' '; this.preset = 'custom'; }
      this.show(); return;
    }
    const q0 = g.q;
    if (h.k === 'ref') { let p: Pt = { x: e.x, y: e.y }; for (const c of [...q0, center(boundsOf(q0)!), ...q0.map((a, i) => mid(a, q0[(i + 1) % 4]))]) if (dist(this.win(c), { x: e.sx, y: e.sy }) < 8) p = c; this.ref = p; this.tip = ' '; ed.emit(); return; }
    if (h.k === 'move') {
      let m = d; if (e.shift) m = Math.abs(d.x) > Math.abs(d.y) ? { x: d.x, y: 0 } : { x: 0, y: d.y };
      const b = boundsOf(q0)!, s = ed.prefs.snap && !e.ctrl ? snapRect({ ...b, x: b.x + m.x, y: b.y + m.y }, this.sn) : { x: 0, y: 0 }; m = { x: m.x + (e.shift && !m.x ? 0 : s.x), y: m.y + (e.shift && !m.y ? 0 : s.y) };
      const n = this.nums(); if (n && Math.abs(n.w - 100) < 1e-6 && Math.abs(n.h - 100) < 1e-6 && !n.a && !n.sk) m = { x: Math.round(b.x + m.x) - b.x, y: Math.round(b.y + m.y) - b.y };
      this.q = q0.map((p) => add(p, m)); this.ref = add(g.ref, m); this.tip = `\u2192 ${m.x.toFixed(0)} px\n\u2193 ${m.y.toFixed(0)} px`;
    } else if (h.k === 'rot') {
      if (this.mode === 'skew' || this.mode === 'distort' || this.mode === 'perspective') { this.tip = ''; }
      let a = Math.atan2(e.y - g.ref.y, e.x - g.ref.x) - Math.atan2(g.p.y - g.ref.y, g.p.x - g.ref.x); if (e.shift) { const u = sub(q0[1], q0[0]), base = Math.atan2(u.y, u.x); a = snapAngle(base + a, Math.PI / 12) - base; }
      const m = matAbout(matR(a), g.ref); this.q = q0.map((p) => matPt(m, p)); const u = sub(this.q[1], this.q[0]); this.tip = `\u2220 ${((Math.atan2(u.y, u.x) * 180) / Math.PI).toFixed(1)}\u00b0`;
    } else if (h.k === 'c') this.corner(e, h.i, q0, g.ref, d); else this.side(e, h.i, q0, g.ref, d);
    this.show();
  }
  private corner(e: Ev, i: number, q0: Pt[], ref: Pt, d: Pt): void {
    const free = this.mode === 'distort' || (e.ctrl && !(e.alt && e.shift)), persp = this.mode === 'perspective' || (e.ctrl && e.alt && e.shift), q = q0.slice(), U = sub(q0[1], q0[0]), V = sub(q0[3], q0[0]);
    if (persp) { // the neighbour along the main drag direction mirrors the move
      const ud = dot(d, norm(U)), vd = dot(d, norm(V)), hz = Math.abs(ud) > Math.abs(vd), w = hz ? mul(norm(U), ud) : mul(norm(V), vd), n = hz ? [1, 0, 3, 2][i] : [3, 2, 1, 0][i]; q[i] = add(q0[i], w); q[n] = sub(q0[n], w); this.q = q; this.tip = ' '; return;
    }
    if (free) { let w = d; if (e.shift) w = Math.abs(dot(d, norm(U))) > Math.abs(dot(d, norm(V))) ? mul(norm(U), dot(d, norm(U))) : mul(norm(V), dot(d, norm(V))); q[i] = add(q0[i], w); if (e.alt) q[(i + 2) % 4] = sub(q0[(i + 2) % 4], w); if (convex(q)) this.q = q; this.tip = ' '; return; }
    if (this.mode === 'skew') { const w = Math.abs(dot(d, norm(U))) > Math.abs(dot(d, norm(V))) ? mul(norm(U), dot(d, norm(U))) : mul(norm(V), dot(d, norm(V))); q[i] = add(q0[i], w); this.q = q; this.tip = ' '; return; }
    const A = e.alt ? ref : q0[(i + 2) % 4], p = this.pull(add(q0[i], d)), o = basis(sub(q0[i], A), U, V), n = basis(sub(p, A), U, V); let sx = Math.abs(o.a) > 1e-6 ? n.a / o.a : 1, sy = Math.abs(o.b) > 1e-6 ? n.b / o.b : 1;
    if (!!ed.o('transform').link !== e.shift) { const D = sub(q0[i], A), k = dot(sub(p, A), D) / Math.max(1e-9, dot(D, D)); sx = Math.sign(sx || 1) * Math.abs(k); sy = Math.sign(sy || 1) * Math.abs(k); }
    this.scale(q0, ref, A, U, V, sx, sy);
  }
  private side(e: Ev, i: number, q0: Pt[], ref: Pt, d: Pt): void {
    const a = i, b = (i + 1) % 4, c = (i + 2) % 4, f = (i + 3) % 4, U = sub(q0[1], q0[0]), V = sub(q0[3], q0[0]), along = norm(sub(q0[b], q0[a])), q = q0.slice();
    if (e.ctrl || this.mode === 'skew') { const w = e.shift || this.mode === 'skew' ? mul(along, dot(d, along)) : d; q[a] = add(q0[a], w); q[b] = add(q0[b], w); if (e.alt) { q[c] = sub(q0[c], w); q[f] = sub(q0[f], w); } if (convex(q)) this.q = q; const n = this.nums(); this.tip = n ? `H: ${n.sk.toFixed(1)}\u00b0` : ' '; return; }
    if (this.mode === 'distort') { q[a] = add(q0[a], d); q[b] = add(q0[b], d); if (convex(q)) this.q = q; this.tip = ' '; return; }
    const M = mid(q0[a], q0[b]), A = e.alt ? ref : mid(q0[c], q0[f]), p = this.pull(add(M, d)), o = basis(sub(M, A), U, V), n = basis(sub(p, A), U, V), hz = i === 1 || i === 3; let s = hz ? (Math.abs(o.a) > 1e-6 ? n.a / o.a : 1) : Math.abs(o.b) > 1e-6 ? n.b / o.b : 1; if (!isFinite(s)) s = 1;
    this.scale(q0, ref, A, U, V, hz ? s : e.shift ? s : 1, hz ? (e.shift ? s : 1) : s);
  }
  private pull(p: Pt): Pt { if (!ed.prefs.snap) return p; const s = snapRect({ x: p.x, y: p.y, w: 0, h: 0 }, this.sn, { x: [p.x], y: [p.y] }); return add(p, s); }
  private scale(q0: Pt[], ref: Pt, A: Pt, U: Pt, V: Pt, sx: number, sy: number): void {
    const lim = (s: number) => (Math.abs(s) < 1e-3 ? 1e-3 * Math.sign(s || 1) : s), X = lim(sx), Y = lim(sy), f = (p: Pt): Pt => { const c = basis(sub(p, A), U, V); return { x: A.x + U.x * c.a * X + V.x * c.b * Y, y: A.y + U.y * c.a * X + V.y * c.b * Y }; };
    this.q = q0.map(f); this.ref = f(ref); const n = this.nums(); if (n) { const W = (Math.abs(n.w) * this.r.w) / 100, H = (Math.abs(n.h) * this.r.h) / 100; this.tip = `W: ${W.toFixed(0)} px\nH: ${H.toFixed(0)} px`; }
  }
  up(e: Ev): void {
    if (this.refSet && this.g0) this.ref = { x: e.x, y: e.y };
    const g = this.g0; if (g && g.q === this.q && g.net === this.net && g.ref === this.ref) this.hist.pop();
    this.hot = null; this.g0 = null; this.tip = ''; this.refSet = false; ed.emit();
  }
  hover(e: Ev): void { this.at = e; }
  dbl(e: Ev): void { const h = this.hit(e); if (h.k === 'move' || h.k === 'pull') ed.finish(); }
  key(e: KeyboardEvent): boolean {
    if (e.key === 'Enter') { ed.finish(); return true; }
    if (e.key === 'Escape') { ed.cancel(); return true; }
    const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (k) { const n = e.shiftKey ? 10 : 1; this.apply(matT(k[0] * n, k[1] * n)); return true; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.net) { this.unsplit(); return true; }
    return false;
  }
  opt(id: string, v: unknown): void { if (id === 'interp') this.show(); if (id === 'warp') this.shape(v as string); if (id === 'grid') this.grid(v as string); }
  busy(): boolean { return true; }
  menu(e: Ev): MenuItem[] {
    const M = (label: string, m: TfMode): MenuItem => ({ label, on: () => this.mode === m, run: () => this.setMode(m) });
    return [M('Free Transform', 'free'), null, M('Scale', 'scale'), M('Rotate', 'rotate'), M('Skew', 'skew'), M('Distort', 'distort'), M('Perspective', 'perspective'), M('Warp', 'warp'), null,
      ...(this.net ? ([{ label: 'Split Warp Horizontally', run: () => this.split('v', e) }, { label: 'Split Warp Vertically', run: () => this.split('u', e) }, { label: 'Split Warp Crosswise', run: () => this.split('both', e) }, { label: 'Remove Warp Split', run: () => this.unsplit(), off: () => !this.picked.size }, null] as MenuItem[]) : []),
      { label: 'Rotate 180\u00b0', run: () => this.turn(180) }, { label: 'Rotate 90\u00b0 Clockwise', run: () => this.turn(90) }, { label: 'Rotate 90\u00b0 Counter Clockwise', run: () => this.turn(-90) }, null, { label: 'Flip Horizontal', run: () => this.flip(true) }, { label: 'Flip Vertical', run: () => this.flip(false) }];
  }
  draw(g: Ov): void {
    const ln = { stroke: g.tok('--ov-line') };
    if (this.net) {
      const c = g.c;
      for (const [a, b, d, e] of netLines(this.net)) { const [A, B, D, E] = [a, b, d, e].map((p) => g.at(p)); g.duo(() => { c.moveTo(A.x, A.y); c.bezierCurveTo(B.x, B.y, D.x, D.y, E.x, E.y); }, 0.8); }
      const small = this.net.us.length === 2 && this.net.vs.length === 2, N = small ? 3 : 0;
      for (let k = 1; k < N; k++) for (const ax of [0, 1]) { const pts = Array.from({ length: 17 }, (_, i) => (ax ? netPt(this.net!, k / N, i / 16) : netPt(this.net!, i / 16, k / N))); g.poly(pts, false, { stroke: g.tok('--ov-line'), w: 0.7 }); }
      this.net.n.forEach((n, i) => { if (small || this.picked.has(i)) for (const h of n.h) if (h.x || h.y) { const p = add(n, h); g.line(n, p, ln); g.dot(p, 3, {}, 'ci'); } });
      this.net.n.forEach((n, i) => g.dot(n, 3.5, this.picked.has(i) ? { fill: g.tok('--ov-line') } : {}));
    } else {
      g.poly(this.q, true, { stroke: g.tok('--ov-dark'), w: 2 }); g.poly(this.q, true, { stroke: g.tok('--ov-light'), w: 1 });
      this.q.forEach((p, i) => { g.dot(p, 3.5); g.dot(mid(p, this.q[(i + 1) % 4]), 3); });
      if (ed.o('transform').showRef !== false) { const p = g.at(this.ref); g.duo(() => { g.c.arc(p.x, p.y, 4, 0, 7); g.c.moveTo(p.x - 7, p.y); g.c.lineTo(p.x + 7, p.y); g.c.moveTo(p.x, p.y - 7); g.c.lineTo(p.x, p.y + 7); }); }
    }
    if (this.hot && this.tip.trim() && this.at && ed.prefs.tips) g.label(this.at, this.tip, 16, 18);
  }

  /* ---- finish ---- */
  private clean(): void { const v = ed.view; if (!v) return; for (const l of leaves(this.ls)) { v.r.over.delete(l.id); v.r.over.delete(`${l.id}:mask`); } v.hints = []; if (this.lastR) v.damage([this.lastR]); }
  commit(): void {
    this.clean();
    const how = ed.o('transform').interp as Method, net = this.net, mesh = net ? gridMesh(this.r, 40 * (net.us.length - 1 || 1), 40 * (net.vs.length - 1 || 1), (_, u, v) => netPt(net, u, v)) : undefined, mv: Move = { h: net ? homoOfMat([1, 0, 0, 1, 0, 0]) : this.h(), mesh, f: net ? this.bendF() : undefined, how, scaleFx: true };
    const still = !net && this.q.every((p, i) => dist(p, corners(this.r)[i]) < 1e-6); if (still) { ed.revert(); return; }
    if (!net && this.what === 'layers') again = mv;
    if (this.what === 'sel') { ed.commit('Transform Selection', { sel: movePlane(this.st0.sel!, 0, 0, { ...mv, how: 'bilinear', clip: canvasRect(ed.doc) }) }); return; }
    if (this.what !== 'layers') { this.show(); ed.commit(net ? 'Warp' : 'Free Transform'); return; }
    let doc = this.st0.doc, sel = this.st0.sel; const back = this.st0;
    if (this.float) {
      const l = this.ls[0] as RasterLayer, cut = movePlane(this.float.cut, l.x, l.y, mv).shifted(-l.x, -l.y);
      doc = mapLayer(doc, l.id, (q) => ({ ...(q as RasterLayer), px: settle(this.float!.rest, l.background ? cut.cropped({ x: -l.x, y: -l.y, w: doc.w, h: doc.h }) : cut) })); sel = movePlane(sel!, 0, 0, { ...mv, how: 'bilinear', clip: canvasRect(doc) }); if (!sel.fill && !sel.bounds()) sel = null;
    } else for (const l of this.ls) doc = mapLayer(doc, l.id, (q) => moveLayer(q, mv));
    void back; ed.commit(net ? 'Warp' : 'Free Transform', { doc, sel }, undefined, 'all');
  }
  cancel(): void { this.clean(); ed.revert(); }
}
const basis = (p: Pt, U: Pt, V: Pt): { a: number; b: number } => { const D = cross(U, V) || 1e-9; return { a: cross(p, V) / D, b: cross(U, p) / D }; };
/** A quad that folds over itself has no sensible perspective. */
function convex(q: readonly Pt[]): boolean { let s = 0; for (let i = 0; i < 4; i++) { const c = cross(sub(q[(i + 1) % 4], q[i]), sub(q[(i + 2) % 4], q[(i + 1) % 4])); if (Math.abs(c) < 1e-6) return false; if (!s) s = Math.sign(c); else if (Math.sign(c) !== s) return false; } return true; }
/** Extent used for numbers and handles: artwork without its stroke for shapes, pixels for everything else. */
export function geo(l: Layer): Rect | null {
  if (l.kind === 'vector') return boundsAll(l.items, ed.doc.symbols);
  if (l.kind === 'group') return l.kids.reduce<Rect | null>((a, k) => (k.visible ? union(a, geo(k)) : a), null);
  if (l.kind === 'adjust' || l.kind === 'fill') { const b = l.mask && !l.mask.m.fill ? l.mask.m.bounds() : l.vmask ? boundsOf(l.vmask.subs.flatMap((s) => s.pts)) : null; return b ?? canvasRect(ed.doc); }
  return layerBounds(l, ed.doc);
}
const tf = (): Transform | null => (ed.modal instanceof Transform ? ed.modal : null);
export const TRANSFORM: ToolDef = {
  id: 'transform', name: 'Free Transform', icon: 'freeTransform', ws: ['pixel', 'vector', 'photo'], make: () => new Transform(), borrow: false,
  help: 'Drag handles to scale, outside to rotate, Ctrl-drag to distort. Enter applies, Esc cancels. Right-click for more.',
  opts: () => (tf()?.warping
    ? [{ k: 'sel', id: 'grid', label: 'Grid', def: '1', items: [['1', 'Default'], ['3', '3 x 3'], ['4', '4 x 4'], ['5', '5 x 5']], w: 78 }, { k: 'sel', id: 'warp', label: 'Warp', def: 'custom', items: WARPS, w: 104 }, { k: 'ui', ui: 'warpNums' }, INTERP, { k: 'btn', icon: 'freeTransform', label: 'Free Transform', tip: 'Switch between free transform and warp', run: () => tf()?.setMode('free') }]
    : [{ k: 'bool', id: 'showRef', label: 'Reference Point', def: true }, { k: 'ui', ui: 'tfNums' }, { k: 'bool', id: 'link', label: 'Keep Proportions', def: true }, INTERP, { k: 'btn', icon: 'warp', label: 'Warp', tip: 'Switch between free transform and warp', run: () => tf()?.setMode('warp') }]) as Field[],
};
/** Repeat the last transform on the current layers. */
export function transformAgain(): void { const m = again; if (!m) { ed.say('Nothing has been transformed yet.', 'warn'); return; } const s = ed.s; let doc = s.doc; if (s.sel && ed.layer?.kind === 'raster') { const l = ed.layer, f = lift(l, s.sel); doc = mapLayer(doc, l.id, () => ({ ...l, px: settle(f.rest, movePlane(f.cut, l.x, l.y, m).shifted(-l.x, -l.y)) })); ed.commit('Transform Again', { doc, sel: movePlane(s.sel, 0, 0, { ...m, how: 'bilinear' }) }); return; } for (const l of ed.active) if (!lockedBy(doc, l.id, 'position')) doc = mapLayer(doc, l.id, (q) => moveLayer(q, m)); ed.commit('Transform Again', { doc }); }
export { homoMul };
