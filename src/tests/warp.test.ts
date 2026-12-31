import { describe, expect, it } from 'vitest';
import { homography, homoOfMat, homoPt, matAbout, matR } from '../engine/geom';
import { even, netDrop, netFind, netFrom, netPt, netPull, netSplit } from '../engine/net';
import { Liquid, Puppet, bake, bakeMesh, gridMesh, lossless, squareUp } from '../engine/warp';
import { Tiled } from '../engine/tiles';

const img = (w: number, h: number) => { const d = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set([(x * 3) & 255, (y * 5) & 255, ((x >> 3) + (y >> 3)) & 1 ? 255 : 0, 255], (y * w + x) * 4); return Tiled.from(4, 0, 0, w, h, d); };
const err = (a: Tiled, b: Tiled, x: number, y: number, w: number, h: number) => { const p = a.read(x, y, w, h), q = b.read(x, y, w, h); let s = 0; for (let i = 0; i < p.length; i++) s += Math.abs(p[i] - q[i]); return s / p.length; };

describe('warping', () => {
  it('quarter turns are exact and undo each other', () => {
    const a = img(90, 60), b = a.bounds()!, h = homoOfMat(matAbout(matR(Math.PI / 2), { x: 45, y: 30 })); expect(lossless(h)).toBe(true);
    const r = bake(a, 0, 0, squareUp(h, b), 'nearest'), rb = r.bounds()!; expect([rb.w, rb.h]).toEqual([60, 90]);
    const back = bake(r, 0, 0, squareUp(homoOfMat(matAbout(matR(-Math.PI / 2), { x: 45, y: 30 })), rb), 'nearest'), bb = back.bounds()!; expect([bb.w, bb.h]).toEqual([90, 60]);
    expect(err(a, back.shifted(-bb.x, -bb.y), 0, 0, 90, 60)).toBe(0);
  });
  it('a small rotation and its inverse nearly restore the picture', () => { const a = img(200, 200), m = matAbout(matR(0.3), { x: 100, y: 100 }), n = matAbout(matR(-0.3), { x: 100, y: 100 }); expect(err(a, bake(bake(a, 0, 0, homoOfMat(m), 'bicubic'), 0, 0, homoOfMat(n), 'bicubic'), 40, 40, 120, 120)).toBeLessThan(9); });
  it('perspective maps the corners', () => { const s = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }], d = [{ x: 10, y: 10 }, { x: 90, y: 0 }, { x: 110, y: 100 }, { x: 0, y: 80 }], h = homography(s, d); s.forEach((p, i) => { const q = homoPt(h, p); expect(q.x).toBeCloseTo(d[i].x, 5); expect(q.y).toBeCloseTo(d[i].y, 5); }); const b = bake(img(100, 100), 0, 0, h, 'bilinear').bounds()!; expect(Math.abs(b.w - 110)).toBeLessThan(4); });
  it('an unbent mesh changes nothing', () => { const a = img(160, 120), m = gridMesh({ x: 0, y: 0, w: 160, h: 120 }, 8, 6, (p) => p); expect(err(a, bakeMesh(a, 0, 0, m, 'bilinear'), 2, 2, 156, 116)).toBeLessThan(0.5); });
  it('warp net: pulls exactly, splits without change, finds points', () => {
    const f = (u: number, v: number) => ({ x: 200 * u, y: 100 * v }); let n = netFrom(f, even(1), even(1));
    expect(netPt(n, 0.3, 0.7).x).toBeCloseTo(60, 3); n = netPull(n, 0.4, 0.5, { x: 20, y: -15 }); const p = netPt(n, 0.4, 0.5); expect(p.x).toBeCloseTo(100, 3); expect(p.y).toBeCloseTo(35, 3);
    const s = netSplit(netSplit(n, 'u', 0.4), 'v', 0.5); expect(s.n.length).toBe(9); expect(netPt(s, 0.7, 0).y).toBeCloseTo(netPt(n, 0.7, 0).y, 3); expect(netPt(s, 0, 0.8).x).toBeCloseTo(netPt(n, 0, 0.8).x, 3);
    const q = netPt(s, 0.63, 0.21), g = netFind(s, q)!; expect(g.u).toBeCloseTo(0.63, 1); expect(g.v).toBeCloseTo(0.21, 1); expect(netDrop(s, 'u', 1).n.length).toBe(6);
  });
  it('puppet: pinned points land on their pins and shape stays rigid', () => {
    const p = new Puppet(img(200, 60), 0, 0, 14, 0), a = p.nearest({ x: 5, y: 30 }), b = p.nearest({ x: 195, y: 30 }), A = p.mesh.s[a], C = p.mesh.s[b]; p.solve([{ v: a, x: A.x, y: A.y, rot: null, z: 0 }, { v: b, x: C.x - 20, y: C.y + 60, rot: null, z: 0 }], 'rigid');
    expect(p.mesh.p[a].x).toBeCloseTo(A.x, 0); expect(p.mesh.p[b].y).toBeCloseTo(C.y + 60, 0);
    const t = p.mesh.tri; let w = 0; for (let i = 0; i < t.length; i += 3) { const L = (q: { x: number; y: number }[]) => Math.hypot(q[t[i]].x - q[t[i + 1]].x, q[t[i]].y - q[t[i + 1]].y); w = Math.max(w, Math.abs(L(p.mesh.p) / L(p.mesh.s) - 1)); } expect(w).toBeLessThan(0.35);
  });
  it('liquify pushes pixels along and restores them', () => {
    const a = img(200, 200), l = new Liquid({ x: 0, y: 0, w: 200, h: 200 }); l.dab('push', { x: 100, y: 100 }, 12, 0, 80, 50, 100, 80); const d = { x: 0, y: 0 }; l.at(100, 100, d); expect(d.x).toBeCloseTo(-12, 0); l.at(10, 10, d); expect(d.x).toBe(0);
    for (let i = 0; i < 60; i++) l.dab('reconstruct', { x: 100, y: 100 }, 0, 0, 160, 100, 100, 100); l.at(100, 100, d); expect(Math.abs(d.x)).toBeLessThan(0.1); expect(Tiled.from(4, 0, 0, 200, 200, l.draw(a, 0, 0, 0, 0, 0, 200, 200, 'bilinear')).at(20, 20, 0)).toBe(60);
  });
});
