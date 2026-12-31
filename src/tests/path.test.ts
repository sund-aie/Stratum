import { describe, expect, it } from 'vitest';
import * as P from '../engine/path';
import { dist, type Pt } from '../engine/geom';

const circle = P.ellipseSub(50, 50, 40, 40);
describe('path geometry', () => {
  it('ellipse bounds, area and nearest point', () => {
    const b = P.subBounds(circle)!; expect(b.x).toBeCloseTo(10, 3); expect(b.w).toBeCloseTo(80, 3);
    expect(Math.abs(P.areaOf(circle))).toBeGreaterThan(Math.PI * 1600 * 0.99);
    const n = P.nearestOn([circle], { x: 150, y: 50 })!; expect(n.p.x).toBeCloseTo(90, 1); expect(n.d).toBeCloseTo(60, 1);
    expect(P.hitFill([circle], 50, 50)).toBe(true); expect(P.hitFill([circle], 12, 12)).toBe(false);
  });
  it('inserting an anchor does not move the curve and deleting it restores the shape', () => {
    const s = P.insertAnchor(circle, 1, 0.37); expect(s.pts.length).toBe(5);
    for (const q of P.flatten(s, 0.1)) expect(Math.abs(dist(q, { x: 50, y: 50 }) - 40)).toBeLessThan(0.05);
    const d = P.deleteAnchor(s, 2)!; expect(d.pts.length).toBe(4);
    for (const q of P.flatten(d, 0.1)) expect(Math.abs(dist(q, { x: 50, y: 50 }) - 40)).toBeLessThan(0.3);
  });
  it('fits a freehand circle and keeps the corners of a freehand square', () => {
    const c: Pt[] = Array.from({ length: 200 }, (_, i) => ({ x: 100 + 60 * Math.cos((i / 200) * 2 * Math.PI) + Math.sin(i * 7) * 0.3, y: 100 + 60 * Math.sin((i / 200) * 2 * Math.PI) }));
    const f = P.fitPath(c, 1.2, true); expect(f.pts.length).toBeLessThan(14); expect(f.pts.length).toBeGreaterThan(2);
    for (const q of P.flatten(f, 0.2)) expect(Math.abs(dist(q, { x: 100, y: 100 }) - 60)).toBeLessThan(2.5);
    const sq: Pt[] = []; for (let i = 0; i < 50; i++) sq.push({ x: i * 2, y: 0 }); for (let i = 0; i < 50; i++) sq.push({ x: 100, y: i * 2 }); for (let i = 0; i < 50; i++) sq.push({ x: 100 - i * 2, y: 100 }); for (let i = 0; i < 50; i++) sq.push({ x: 0, y: 100 - i * 2 });
    const g = P.fitPath(sq, 1, true); expect(g.pts.length).toBe(4); for (const [x, y] of [[0, 0], [100, 0], [100, 100], [0, 100]]) expect(g.pts.some((p) => dist(p, { x, y }) < 1.5)).toBe(true);
  });
  it('fits an open S-curve within tolerance', () => {
    const s: Pt[] = Array.from({ length: 120 }, (_, i) => ({ x: i * 3, y: 60 * Math.sin(i / 18) })), f = P.fitPath(s, 1.5);
    expect(f.closed).toBe(false); expect(f.pts.length).toBeLessThan(16);
    for (const q of s) expect(P.nearestOn([f], q)!.d).toBeLessThan(2.2);
  });
  it('SVG path data round-trips, arcs included', () => {
    const p = P.fromSvg('M10 10h80v80h-80z m20 20 a20 20 0 1 0 40 0 a20 20 0 1 0 -40 0Z'); expect(p.length).toBe(2); expect(p[0].pts.length).toBe(4); expect(p[0].closed).toBe(true);
    const b = P.subBounds(p[1])!; expect(b.w).toBeCloseTo(40, 1); expect(b.h).toBeCloseTo(40, 1);
    const q = P.fromSvg(P.toSvg(p)); expect(Math.abs(P.areaOf(q[1]))).toBeCloseTo(Math.abs(P.areaOf(p[1])), 0);
    expect(P.fromSvg('M0 0 q10 0 10 10 t10 10 S30 40 40 40')[0].pts.length).toBe(4);
  });
  it('walks at constant speed', () => {
    const w = new P.Walker(circle, 0.05); expect(w.total).toBeCloseTo(2 * Math.PI * 40, 0);
    for (let i = 0; i < 20; i++) { const a = w.at((i * w.total) / 20); expect(dist(a, { x: 50, y: 50 })).toBeCloseTo(40, 0); expect(Math.hypot(a.tx, a.ty)).toBeCloseTo(1, 5); }
  });
  it('live shapes: rounded rectangle, polygon, star, pie', () => {
    expect(P.rectSub(0, 0, 100, 50, [10, 0, 20, 5]).pts.length).toBe(7); expect(P.subBounds(P.rectSub(0, 0, 100, 50, [99, 99, 99, 99]))).toEqual({ x: 0, y: 0, w: 100, h: 50 });
    expect(P.liveSubs({ k: 'polygon', cx: 0, cy: 0, r: 10, n: 6, rot: 0 })[0].pts.length).toBe(6); expect(P.liveSubs({ k: 'star', cx: 0, cy: 0, r1: 10, r2: 4, n: 5, rot: 0 })[0].pts.length).toBe(10);
    const pie = P.liveSubs({ k: 'ellipse', x: 0, y: 0, w: 100, h: 100, a0: 0, a1: 90 })[0]; expect(Math.abs(P.areaOf(pie))).toBeCloseTo((Math.PI * 2500) / 4, -1);
  });
});
