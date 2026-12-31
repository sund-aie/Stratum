import { describe, expect, it } from 'vitest';
// The reference implementation is only used here, to cross-check areas.
import paper from 'paper/dist/paper-core';
import type { SubPath } from '../model/types';
import { rng } from '../engine/geom';
import { areaOf, ellipseSub, fromSvg, polySub, rectSub, starPts, throughPoints } from '../engine/path';
import { combine, cover, intersect, mergeFaces, planar, type BoolOp } from '../engine/planar';

paper.setup(new paper.Size(10, 10));
const toPaper = (subs: readonly SubPath[]) => new paper.CompoundPath({ insert: false, children: subs.map((s) => new paper.Path({ insert: false, closed: s.closed, segments: s.pts.map((p) => new paper.Segment(new paper.Point(p.x, p.y), new paper.Point(p.ix, p.iy), new paper.Point(p.ox, p.oy))) })), fillRule: 'nonzero' });
const area = (subs: readonly SubPath[]) => Math.abs(subs.reduce((a, s) => a + areaOf(s), 0));
const ref = (op: BoolOp, a: SubPath[], b: SubPath[]) => { const A = toPaper(a), B = toPaper(b); const r = op === 'unite' ? A.unite(B, { insert: false }) : op === 'intersect' ? A.intersect(B, { insert: false }) : op === 'subtract' ? A.subtract(B, { insert: false }) : A.exclude(B, { insert: false }); return Math.abs((r as any).area); };

describe('planar map', () => {
  it('finds the crossings of two circles and of a line through a curve', () => {
    const m = planar([[ellipseSub(50, 50, 40, 40)], [ellipseSub(90, 50, 40, 40)]]);
    expect(m.faces.length).toBe(3); expect(m.faces.reduce((a, f) => a + f.area, 0)).toBeCloseTo(area(combine('unite', [{ subs: [ellipseSub(50, 50, 40, 40)] }, { subs: [ellipseSub(90, 50, 40, 40)] }])), 1);
    expect(intersect([0, 0, 0, 0, 100, 100, 100, 100], [0, 100, 0, 100, 100, 0, 100, 0])[0].p.x).toBeCloseTo(50, 6);
  });
  it('matches the reference on many random shape pairs', () => {
    const r = rng(5); let checked = 0;
    for (let i = 0; i < 60; i++) {
      const mk = (): SubPath => { const x = 60 + r() * 120, y = 60 + r() * 120, k = r(); if (k < 0.3) return ellipseSub(x, y, 15 + r() * 60, 15 + r() * 60); if (k < 0.55) return rectSub(x - 40, y - 40, 20 + r() * 90, 20 + r() * 90, [r() * 20, 0, r() * 10, 0]); if (k < 0.8) return polySub(starPts(x, y, 30 + r() * 50, 10 + r() * 20, 5 + Math.floor(r() * 4), r() * 3), true); return throughPoints(Array.from({ length: 7 }, (_, q) => ({ x: x + (30 + r() * 40) * Math.cos((q / 7) * 6.283), y: y + (30 + r() * 40) * Math.sin((q / 7) * 6.283) })), true); };
      const a = [mk()], b = [mk()];
      for (const op of ['unite', 'intersect', 'subtract', 'exclude'] as BoolOp[]) { const got = area(combine(op, [{ subs: a }, { subs: b }])), want = ref(op, a, b); expect(Math.abs(got - want), `${op} #${i}: got ${got}, want ${want}`).toBeLessThan(Math.max(1, want * 0.004)); checked++; }
    }
    expect(checked).toBe(240);
  });
  it('handles shared edges, touching corners, containment and disjoint shapes', () => {
    const a = [rectSub(0, 0, 50, 50)], b = [rectSub(50, 0, 50, 50)], c = [rectSub(10, 10, 20, 20)], d = [rectSub(200, 200, 10, 10)];
    const u = combine('unite', [{ subs: a }, { subs: b }]); expect(u.length).toBe(1); expect(u[0].pts.length).toBe(4); expect(area(u)).toBeCloseTo(5000, 3);
    expect(combine('intersect', [{ subs: a }, { subs: b }]).length).toBe(0);
    const h = combine('subtract', [{ subs: a }, { subs: c }]); expect(h.length).toBe(2); expect(area(h)).toBeCloseTo(2100, 3);
    expect(combine('unite', [{ subs: a }, { subs: d }]).length).toBe(2);
    expect(area(combine('exclude', [{ subs: a }, { subs: a }]))).toBeCloseTo(0, 5);
    expect(area(combine('unite', [{ subs: a }, { subs: a }]))).toBeCloseTo(2500, 3);
  });
  it('merging faces removes the shared border', () => {
    const m = planar([[rectSub(0, 0, 100, 100)], [polySub([{ x: 50, y: -10 }, { x: 50, y: 110 }], false)], [polySub([{ x: -10, y: 50 }, { x: 110, y: 50 }], false)]]);
    expect(m.faces.length).toBe(4); expect(m.loose.length).toBe(4);
    const two = mergeFaces(m, new Set([m.faces.findIndex((f) => f.at.x < 50 && f.at.y < 50), m.faces.findIndex((f) => f.at.x > 50 && f.at.y < 50)])); expect(two.length).toBe(1); expect(area(two)).toBeCloseTo(5000, 3); expect(two[0].pts.length).toBe(4);
    expect(area(mergeFaces(m, new Set(m.faces.map((f) => f.id))))).toBeCloseTo(10000, 3);
  });
  it('splits a figure-eight and a self-crossing star into their parts', () => {
    expect(planar([fromSvg('M0 0C100 100 100 -100 0 0Z')]).faces.length).toBeGreaterThan(0);
    const star: SubPath = polySub([0, 2, 4, 1, 3].map((i) => ({ x: 50 + 50 * Math.sin((i * 2 * Math.PI) / 5), y: 50 - 50 * Math.cos((i * 2 * Math.PI) / 5) })), true), m = planar([[star]]);
    expect(m.faces.length).toBe(6); expect(cover(m, [{ subs: [star], rule: 'evenodd' }]).filter((c) => c.length).length).toBe(5); expect(cover(m, [{ subs: [star] }]).filter((c) => c.length).length).toBe(6);
  });
});
