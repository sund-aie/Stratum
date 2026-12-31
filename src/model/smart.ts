/** Smart objects: the original pixels are kept, and the layer's own pixels are rebuilt from them after every change. */
import { blendInto } from '../engine/blend';
import { applyFilter } from '../engine/filters';
import { homoPt, type Rect } from '../engine/geom';
import { netPt } from '../engine/net';
import { Tiled } from '../engine/tiles';
import { bake, bakeMesh, gridMesh, type Method } from '../engine/warp';
import type { RasterLayer, Smart } from './types';

/** Placed pixels before filters. */
export function placeSmart(s: Smart, how: Method = 'bicubic'): Tiled {
  if (!s.net) return bake(s.src, 0, 0, s.m, how);
  const n = s.net, r: Rect = { x: 0, y: 0, w: s.w, h: s.h };
  return bakeMesh(s.src, 0, 0, gridMesh(r, 14 * (n.us.length - 1), 14 * (n.vs.length - 1), (_, u, v) => homoPt(s.m, netPt(n, u, v))), how);
}
/** Placed pixels with every enabled filter applied in order. */
export function cloneSmartPx(s: Smart, how: Method = 'bicubic'): Tiled {
  let px = placeSmart(s, how);
  for (const f of s.filters) {
    if (!f.on) continue;
    const out = applyFilter(f.filter, f.params, px);
    if (f.blend === 'normal' && f.opacity >= 1) { px = out; continue; }
    const a = px.bounds(), b = out.bounds(); if (!a || !b) { px = out; continue; }
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.max(a.x + a.w, b.x + b.w) - x, h = Math.max(a.y + a.h, b.y + b.h) - y, d = px.read(x, y, w, h); blendInto(d, out.read(x, y, w, h), { mode: f.blend, opacity: f.opacity, x, y, w }); px = Tiled.from(4, x, y, w, h, d);
  }
  return px;
}
export const refreshSmart = (l: RasterLayer): RasterLayer => (l.smart ? { ...l, px: cloneSmartPx(l.smart), x: 0, y: 0 } : l);
