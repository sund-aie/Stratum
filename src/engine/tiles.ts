/**
 * Immutable tiled pixel storage.
 *
 * A Tiled is an unbounded plane of 256x256 tiles (RGBA or a single 8-bit channel). Absent tiles
 * hold a constant. Tiles are never mutated once published, so a history state is just a pointer:
 * two states share every tile they have in common, and undo is swapping the pointer back.
 */
import type { Rect } from './geom';

export const TS = 256;
export type Buf = Uint8ClampedArray;
type Tiles = ReadonlyMap<number, Buf>;

export const tkey = (tx: number, ty: number): number => (ty + 32768) * 65536 + (tx + 32768);
export const tkx = (k: number): number => (k % 65536) - 32768;
export const tky = (k: number): number => Math.floor(k / 65536) - 32768;

interface TB { x0: number; y0: number; x1: number; y1: number }
const contentCache = new WeakMap<Buf, TB | null>();

/** Bounds of the non-zero (alpha) content inside one tile. */
function tileContent(t: Buf, ch: 1 | 4): TB | null {
  const hit = contentCache.get(t);
  if (hit !== undefined) return hit;
  let x0 = TS, y0 = TS, x1 = -1, y1 = -1;
  const o = ch === 4 ? 3 : 0;
  for (let y = 0; y < TS; y++) {
    const row = y * TS * ch + o;
    let a = 0;
    while (a < TS && !t[row + a * ch]) a++;
    if (a === TS) continue;
    let b = TS - 1;
    while (!t[row + b * ch]) b--;
    if (y < y0) y0 = y;
    y1 = y;
    if (a < x0) x0 = a;
    if (b > x1) x1 = b;
  }
  const r = x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
  contentCache.set(t, r);
  return r;
}

export class Tiled {
  private _b: Rect | null | undefined;
  constructor(readonly ch: 1 | 4, readonly tiles: Tiles = new Map(), readonly fill = 0) {}

  static readonly CLEAR = new Tiled(4);
  static readonly NONE = new Tiled(1);
  static readonly ALL = new Tiled(1, new Map(), 255);

  /** Cut a contiguous buffer placed at (x, y) into tiles. */
  static from(ch: 1 | 4, x: number, y: number, w: number, h: number, data: ArrayLike<number> & { subarray(a: number, b: number): ArrayLike<number> }, fill = 0): Tiled {
    const e = new TiledEdit(new Tiled(ch, new Map(), fill));
    e.write(x, y, w, h, data);
    return e.flush();
  }

  tile(tx: number, ty: number): Buf | undefined {
    return this.tiles.get(tkey(tx, ty));
  }
  at(x: number, y: number, c = 0): number {
    const t = this.tiles.get(tkey(x >> 8, y >> 8));
    return t ? t[((y & 255) * TS + (x & 255)) * this.ch + c] : this.fill;
  }
  /** Copy a rectangle out into a contiguous buffer. */
  read(x: number, y: number, w: number, h: number, out?: Buf): Buf {
    const { ch, fill } = this;
    const o = out ?? new Uint8ClampedArray(w * h * ch);
    if (fill) o.fill(fill);
    else if (out) o.fill(0);
    copyOut((tx, ty) => this.tiles.get(tkey(tx, ty)), ch, x, y, w, h, o);
    return o;
  }
  edit(): TiledEdit {
    return new TiledEdit(this);
  }
  /** New plane with a rectangle replaced. */
  with(x: number, y: number, w: number, h: number, data: Buf): Tiled {
    const e = this.edit();
    e.write(x, y, w, h, data);
    return e.flush();
  }
  /** Exact bounds of the content (alpha or value above zero). Null when empty or unbounded. */
  bounds(): Rect | null {
    if (this._b !== undefined) return this._b;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    if (!this.fill)
      for (const [k, t] of this.tiles) {
        const b = tileContent(t, this.ch);
        if (!b) continue;
        const ox = tkx(k) * TS, oy = tky(k) * TS;
        x0 = Math.min(x0, ox + b.x0); y0 = Math.min(y0, oy + b.y0);
        x1 = Math.max(x1, ox + b.x1); y1 = Math.max(y1, oy + b.y1);
      }
    return (this._b = x1 > x0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null);
  }
  /** Re-tile with an integer offset. */
  shifted(dx: number, dy: number): Tiled {
    if (!dx && !dy) return this;
    if (!(dx & 255) && !(dy & 255)) {
      const m = new Map<number, Buf>();
      for (const [k, t] of this.tiles) m.set(tkey(tkx(k) + (dx >> 8), tky(k) + (dy >> 8)), t);
      return new Tiled(this.ch, m, this.fill);
    }
    const e = new TiledEdit(new Tiled(this.ch, new Map(), this.fill));
    for (const [k, t] of this.tiles) e.write(tkx(k) * TS + dx, tky(k) * TS + dy, TS, TS, t);
    return e.flush();
  }
  /** Transform each tile; return null to drop it. */
  mapTiles(fn: (t: Buf, tx: number, ty: number) => Buf | null): Tiled {
    const m = new Map<number, Buf>();
    for (const [k, t] of this.tiles) {
      const r = fn(t, tkx(k), tky(k));
      if (r) m.set(k, r);
    }
    return new Tiled(this.ch, m, this.fill);
  }
  /** Keep only what lies inside r. */
  cropped(r: Rect): Tiled {
    const e = new TiledEdit(new Tiled(this.ch, new Map(), this.fill));
    e.write(r.x, r.y, r.w, r.h, this.read(r.x, r.y, r.w, r.h));
    return e.flush();
  }
  get bytes(): number {
    return this.tiles.size * TS * TS * this.ch;
  }
}

function copyOut(get: (tx: number, ty: number) => Buf | undefined, ch: number, x: number, y: number, w: number, h: number, o: Buf): void {
  const tx0 = x >> 8, ty0 = y >> 8, tx1 = (x + w - 1) >> 8, ty1 = (y + h - 1) >> 8;
  for (let ty = ty0; ty <= ty1; ty++)
    for (let tx = tx0; tx <= tx1; tx++) {
      const t = get(tx, ty);
      if (!t) continue;
      const ox = tx * TS, oy = ty * TS;
      const ax = Math.max(x, ox), bx = Math.min(x + w, ox + TS);
      const ay = Math.max(y, oy), by = Math.min(y + h, oy + TS);
      const n = (bx - ax) * ch;
      for (let yy = ay; yy < by; yy++) {
        const s = ((yy - oy) * TS + (ax - ox)) * ch;
        o.set(t.subarray(s, s + n), ((yy - y) * w + (ax - x)) * ch);
      }
    }
}

/** Copy-on-write editor. flush() publishes the current contents as a new immutable Tiled. */
export class TiledEdit {
  private m: Map<number, Buf>;
  private own = new Set<number>();
  constructor(private base: Tiled) {
    this.m = new Map(base.tiles);
  }
  get ch(): 1 | 4 { return this.base.ch; }
  peek(tx: number, ty: number): Buf | undefined {
    return this.m.get(tkey(tx, ty));
  }
  /** Writable tile. The first touch after a flush clones it. */
  tile(tx: number, ty: number): Buf {
    const k = tkey(tx, ty);
    let t = this.m.get(k);
    if (t && this.own.has(k)) return t;
    if (t) t = t.slice();
    else {
      t = new Uint8ClampedArray(TS * TS * this.base.ch);
      if (this.base.fill) t.fill(this.base.fill);
    }
    this.m.set(k, t);
    this.own.add(k);
    return t;
  }
  read(x: number, y: number, w: number, h: number, out?: Buf): Buf {
    const o = out ?? new Uint8ClampedArray(w * h * this.base.ch);
    if (this.base.fill) o.fill(this.base.fill);
    else if (out) o.fill(0);
    copyOut((tx, ty) => this.m.get(tkey(tx, ty)), this.base.ch, x, y, w, h, o);
    return o;
  }
  write(x: number, y: number, w: number, h: number, data: ArrayLike<number> & { subarray(a: number, b: number): ArrayLike<number> }): void {
    if (w <= 0 || h <= 0) return;
    const ch = this.base.ch;
    const tx0 = x >> 8, ty0 = y >> 8, tx1 = (x + w - 1) >> 8, ty1 = (y + h - 1) >> 8;
    for (let ty = ty0; ty <= ty1; ty++)
      for (let tx = tx0; tx <= tx1; tx++) {
        const t = this.tile(tx, ty);
        const ox = tx * TS, oy = ty * TS;
        const ax = Math.max(x, ox), bx = Math.min(x + w, ox + TS);
        const ay = Math.max(y, oy), by = Math.min(y + h, oy + TS);
        const n = (bx - ax) * ch;
        for (let yy = ay; yy < by; yy++) {
          const s = ((yy - y) * w + (ax - x)) * ch;
          t.set(data.subarray(s, s + n) as Uint8ClampedArray, ((yy - oy) * TS + (ax - ox)) * ch);
        }
      }
  }
  /** Publish. Tiles that ended up blank are dropped, so erased areas cost nothing. */
  flush(): Tiled {
    const { ch, fill } = this.base;
    for (const k of this.own) {
      const t = this.m.get(k)!;
      if (isBlank(t, ch, fill)) this.m.delete(k);
    }
    this.own.clear();
    const out = new Tiled(ch, new Map(this.m), fill);
    this.base = out;
    return out;
  }
}

function isBlank(t: Buf, ch: number, fill: number): boolean {
  if (ch === 4) {
    const u = new Uint32Array(t.buffer, t.byteOffset, TS * TS);
    // little-endian: alpha is the top byte
    for (let i = 0; i < u.length; i++) if (u[i] >>> 24) return false;
    return true;
  }
  for (let i = 0; i < t.length; i++) if (t[i] !== fill) return false;
  return true;
}

/* ---- mip levels -------------------------------------------------------- */
interface MipEntry { c: (Buf | null)[]; out: Buf }
const mipByContent = new WeakMap<Buf, MipEntry[]>();
const mipMemo = new WeakMap<Tiled, Map<number, Buf | null>>();

/** Tile (tx, ty) of the plane reduced by 2^level. Null means blank. Unchanged tiles are reused across edits. */
export function mipTile(t: Tiled, level: number, tx: number, ty: number): Buf | null {
  if (level <= 0) return t.tiles.get(tkey(tx, ty)) ?? null;
  let memo = mipMemo.get(t);
  if (!memo) mipMemo.set(t, (memo = new Map()));
  const mk = tkey(tx, ty) * 16 + level;
  const hit = memo.get(mk);
  if (hit !== undefined) return hit;
  const c = [
    mipTile(t, level - 1, tx * 2, ty * 2), mipTile(t, level - 1, tx * 2 + 1, ty * 2),
    mipTile(t, level - 1, tx * 2, ty * 2 + 1), mipTile(t, level - 1, tx * 2 + 1, ty * 2 + 1),
  ];
  const first = c[0] ?? c[1] ?? c[2] ?? c[3];
  let out: Buf | null = null;
  if (first) {
    let list = mipByContent.get(first);
    if (!list) mipByContent.set(first, (list = []));
    const e = list.find((v) => v.c[0] === c[0] && v.c[1] === c[1] && v.c[2] === c[2] && v.c[3] === c[3]);
    if (e) out = e.out;
    else {
      out = reduce(c, t.ch, t.fill);
      if (list.length > 3) list.shift();
      list.push({ c, out });
    }
  }
  memo.set(mk, out);
  return out;
}

function reduce(c: (Buf | null)[], ch: 1 | 4, fill: number): Buf {
  const out = new Uint8ClampedArray(TS * TS * ch);
  if (fill) out.fill(fill);
  const H = TS / 2;
  for (let q = 0; q < 4; q++) {
    const s = c[q];
    if (!s) continue;
    const ox = (q & 1) * H, oy = (q >> 1) * H;
    if (ch === 1) {
      for (let y = 0; y < H; y++) {
        let a = y * 2 * TS, o = (y + oy) * TS + ox;
        for (let x = 0; x < H; x++, a += 2, o++) out[o] = (s[a] + s[a + 1] + s[a + TS] + s[a + TS + 1] + 2) >> 2;
      }
      continue;
    }
    const W = TS * 4;
    for (let y = 0; y < H; y++) {
      let a = y * 2 * W, o = ((y + oy) * TS + ox) * 4;
      for (let x = 0; x < H; x++, a += 8, o += 4) {
        const b = a + 4, d = a + W, e = d + 4;
        const a0 = s[a + 3], a1 = s[b + 3], a2 = s[d + 3], a3 = s[e + 3], sum = a0 + a1 + a2 + a3;
        if (sum === 1020) {
          out[o] = (s[a] + s[b] + s[d] + s[e] + 2) >> 2;
          out[o + 1] = (s[a + 1] + s[b + 1] + s[d + 1] + s[e + 1] + 2) >> 2;
          out[o + 2] = (s[a + 2] + s[b + 2] + s[d + 2] + s[e + 2] + 2) >> 2;
          out[o + 3] = 255;
        } else if (sum) {
          out[o] = (s[a] * a0 + s[b] * a1 + s[d] * a2 + s[e] * a3) / sum;
          out[o + 1] = (s[a + 1] * a0 + s[b + 1] * a1 + s[d + 1] * a2 + s[e + 1] * a3) / sum;
          out[o + 2] = (s[a + 2] * a0 + s[b + 2] * a1 + s[d + 2] * a2 + s[e + 2] * a3) / sum;
          out[o + 3] = (sum + 2) >> 2;
        }
      }
    }
  }
  return out;
}

/**
 * Read a rectangle given in level pixels (1 level pixel = 2^level plane pixels).
 * Negative levels magnify with hard pixels, which is how a raster looks when zoomed in.
 */
export function readLevel(t: Tiled, level: number, x: number, y: number, w: number, h: number, out?: Buf): Buf {
  if (level === 0) return t.read(x, y, w, h, out);
  const ch = t.ch;
  const o = out ?? new Uint8ClampedArray(w * h * ch);
  if (t.fill) o.fill(t.fill);
  else if (out) o.fill(0);
  if (level > 0) {
    copyOut((tx, ty) => mipTile(t, level, tx, ty) ?? undefined, ch, x, y, w, h, o);
    return o;
  }
  const k = -level;
  const x0 = x >> k, y0 = y >> k, x1 = (x + w - 1) >> k, y1 = (y + h - 1) >> k, sw = x1 - x0 + 1;
  const src = t.read(x0, y0, sw, y1 - y0 + 1);
  if (ch === 4) {
    const s32 = new Uint32Array(src.buffer), o32 = new Uint32Array(o.buffer, o.byteOffset, w * h);
    for (let yy = 0; yy < h; yy++) {
      const row = (((y + yy) >> k) - y0) * sw - x0;
      for (let xx = 0, d = yy * w; xx < w; xx++, d++) o32[d] = s32[row + ((x + xx) >> k)];
    }
  } else
    for (let yy = 0; yy < h; yy++) {
      const row = (((y + yy) >> k) - y0) * sw - x0;
      for (let xx = 0, d = yy * w; xx < w; xx++, d++) o[d] = src[row + ((x + xx) >> k)];
    }
  return o;
}

/* ---- scratch buffers --------------------------------------------------- */
const pool = new Map<number, Buf[]>();
/** Borrow a zeroed buffer. Give it back with freeBuf when done. */
export function takeBuf(n: number, clear = true): Buf {
  const b = pool.get(n)?.pop();
  if (!b) return new Uint8ClampedArray(n);
  if (clear) b.fill(0);
  return b;
}
export function freeBuf(b: Buf | null | undefined): void {
  if (!b) return;
  const l = pool.get(b.length);
  if (!l) pool.set(b.length, [b]);
  else if (l.length < 12) l.push(b);
}
