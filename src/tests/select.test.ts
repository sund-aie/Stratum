import { describe, expect, it } from 'vitest';
import { edgeMap, gridCut, grabCut, liveWire, paintSelect, rectMask, combine, wandMask } from '../engine/select';
import { rng } from '../engine/geom';

/** Reference maximum flow (Edmonds-Karp on an explicit graph). */
function refCut(w: number, h: number, src: Float32Array, snk: Float32Array, r: Float32Array, d: Float32Array): number {
  const n = w * h, S = n, T = n + 1, c: Map<number, number>[] = Array.from({ length: n + 2 }, () => new Map()), add = (a: number, b: number, v: number) => c[a].set(b, (c[a].get(b) ?? 0) + v);
  for (let i = 0; i < n; i++) { add(S, i, src[i]); add(i, S, 0); add(i, T, snk[i]); add(T, i, 0); if (i % w < w - 1) { add(i, i + 1, r[i]); add(i + 1, i, r[i]); } if (i + w < n) { add(i, i + w, d[i]); add(i + w, i, d[i]); } }
  let flow = 0;
  for (;;) { const p = new Int32Array(n + 2).fill(-1), q = [S]; p[S] = S; for (let k = 0; k < q.length && p[T] < 0; k++) for (const [b, v] of c[q[k]]) if (v > 1e-6 && p[b] < 0) { p[b] = q[k]; q.push(b); } if (p[T] < 0) return flow; let f = Infinity; for (let v = T; v !== S; v = p[v]) f = Math.min(f, c[p[v]].get(v)!); for (let v = T; v !== S; v = p[v]) { c[p[v]].set(v, c[p[v]].get(v)! - f); c[v].set(p[v], c[v].get(p[v])! + f); } flow += f; }
}
describe('graph cut', () => {
  it('finds the minimum cut on random grids', () => {
    const R = rng(5);
    for (let t = 0; t < 60; t++) {
      const w = 3 + Math.floor(R() * 7), h = 3 + Math.floor(R() * 7), n = w * h, f = (k: number) => Float32Array.from({ length: n }, () => Math.round(R() * k));
      const src = f(12), snk = f(12), r = f(9), d = f(9), o = gridCut(w, h, src, snk, r, d);
      let cost = 0;
      for (let i = 0; i < n; i++) { cost += o[i] ? snk[i] : src[i]; if (i % w < w - 1 && o[i] !== o[i + 1]) cost += r[i]; if (i + w < n && o[i] !== o[i + w]) cost += d[i]; }
      expect(cost).toBeCloseTo(refCut(w, h, src, snk, r, d), 3);
    }
  });
});
/** Noisy disc on a textured background. */
function scene(w: number, h: number, cx: number, cy: number, rad: number) {
  const R = rng(9), d = new Uint8ClampedArray(w * h * 4), truth = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4, inn = Math.hypot(x - cx, y - cy) < rad, n = (R() - 0.5) * 36; truth[y * w + x] = inn ? 1 : 0; const c = inn ? [190, 92, 60] : [84 + 30 * Math.sin(x / 9), 120, 134]; d[i] = c[0] + n; d[i + 1] = c[1] + n; d[i + 2] = c[2] + n; d[i + 3] = 255; }
  return { d, truth };
}
const iou = (a: ArrayLike<number>, b: ArrayLike<number>) => { let i = 0, u = 0; for (let k = 0; k < a.length; k++) { if (a[k] && b[k]) i++; if (a[k] || b[k]) u++; } return i / u; };
describe('smart selection', () => {
  it('object selection finds the disc inside a loose box', () => {
    const w = 160, h = 120, s = scene(w, h, 84, 62, 34), hint = new Uint8Array(w * h);
    for (let y = 18; y < 108; y++) for (let x = 36; x < 132; x++) hint[y * w + x] = 3;
    expect(iou(grabCut(s.d, w, h, hint), s.truth)).toBeGreaterThan(0.95);
  });
  it('quick selection spreads from a small stroke to the object edge', () => {
    const w = 160, h = 120, s = scene(w, h, 84, 62, 34), seeds = new Uint8Array(w * h);
    for (let y = 54; y < 70; y++) for (let x = 70; x < 98; x++) seeds[y * w + x] = 1;
    expect(iou(paintSelect(s.d, w, h, seeds, new Uint8Array(w * h), null, 60), s.truth)).toBeGreaterThan(0.93);
  });
  it('live wire follows a curved edge instead of cutting across', () => {
    const w = 160, h = 120, s = scene(w, h, 84, 62, 34), e = edgeMap({ d: s.d, x: 0, y: 0, w, h }), p = liveWire(e, w, h, { x: 50, y: 62 }, { x: 118, y: 62 }, null);
    const off = p.map((q) => Math.abs(Math.hypot(q.x - 84, q.y - 62) - 34));
    expect(p.length).toBeGreaterThan(80);
    expect(off.reduce((a, b) => a + b, 0) / off.length).toBeLessThan(1.5);
  });
  it('wand honours tolerance and contiguity', () => {
    const w = 30, h = 10, d = new Uint8ClampedArray(w * h * 4).fill(255);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = x < 10 ? 100 : x < 20 ? 200 : 110; d.fill(v, (y * w + x) * 4, (y * w + x) * 4 + 3); }
    const c = (t: number, k: boolean) => wandMask({ d, x: 0, y: 0, w, h }, 3, 3, t, k, false).reduce((a, b) => a + (b ? 1 : 0), 0);
    expect([c(5, true), c(20, true), c(20, false), c(120, true)]).toEqual([100, 100, 200, 300]);
  });
  it('combines masks', () => {
    const a = rectMask({ x: 0, y: 0, w: 600, h: 600 }), b = rectMask({ x: 300, y: 300, w: 600, h: 600 });
    expect(combine(a, b, 'int')!.bounds()).toEqual({ x: 300, y: 300, w: 300, h: 300 });
    expect(combine(a, b, 'add')!.bounds()).toEqual({ x: 0, y: 0, w: 900, h: 900 });
    expect(combine(a, b, 'sub')!.at(400, 400)).toBe(0);
    expect(combine(a, a, 'sub')).toBeNull();
  });
});
