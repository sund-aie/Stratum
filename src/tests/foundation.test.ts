import { describe, expect, it } from 'vitest';
import { gaussF, distSq, boxMean, dilate } from '../engine/blur';
import { splineLut } from '../engine/curves';
import { adjustFn } from '../engine/adjust';
import { defaultAdj, ADJ_NAMES } from '../model/doc';
import { Tiled, mipTile, readLevel } from '../engine/tiles';
import { blendInto, BLEND_MENU } from '../engine/blend';
describe('foundation', () => {
  it('gaussian keeps constants and mass, and has the right spread', () => {
    for (const s of [0.8, 1.5, 3, 12]) {
      const w = 121, h = 121, p = new Float32Array(w * h).fill(100); gaussF(p, w, h, s);
      expect(Math.max(...p) - 100).toBeLessThan(0.01); expect(Math.min(...p)).toBeGreaterThan(99.99);
      const q = new Float32Array(w * h); q[60 * w + 60] = 1; gaussF(q, w, h, s);
      let m = 0, v = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { m += q[y * w + x]; v += q[y * w + x] * (x - 60) ** 2; }
      expect(m).toBeCloseTo(1, 3); expect(Math.sqrt(v)).toBeGreaterThan(s * 0.9); expect(Math.sqrt(v)).toBeLessThan(s * 1.1);
    }
  });
  it('distance transform is exact', () => {
    const w = 40, h = 30, seeds = new Set([5 * w + 7, 20 * w + 33]); const d = distSq((i) => seeds.has(i), w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) expect(d[y * w + x]).toBeCloseTo(Math.min((x - 7) ** 2 + (y - 5) ** 2, (x - 33) ** 2 + (y - 20) ** 2), 2);
  });
  it('box mean is exact', () => {
    const w = 9, h = 7, p = Float32Array.from({ length: 63 }, (_, i) => (i * 37) % 11), r = 2, o = boxMean(p, w, h, r);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0, n = 0; for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (x + i >= 0 && x + i < w && y + j >= 0 && y + j < h) { s += p[(y + j) * w + x + i]; n++; } expect(o[y * w + x]).toBeCloseTo(s / n, 3); }
  });
  it('dilate grows a square by its radius', () => {
    const w = 60, h = 60, m = new Uint8ClampedArray(w * h); for (let y = 20; y < 40; y++) for (let x = 20; x < 40; x++) m[y * w + x] = 255;
    const g = dilate(m, w, h, 5); let run = 0; for (let x = 0; x < w; x++) run += g[30 * w + x] / 255; expect(run).toBeCloseTo(30, 0);
    const s = dilate(m, w, h, -5); run = 0; for (let x = 0; x < w; x++) run += s[30 * w + x] / 255; expect(run).toBeCloseTo(10, 0);
  });
  it('every default adjustment is an identity except the ones that are meant to act', () => {
    const src = Uint8ClampedArray.from({ length: 4096 }, (_, i) => (i % 4 === 3 ? 255 : (i * 73) % 256));
    for (const k of Object.keys(ADJ_NAMES) as (keyof typeof ADJ_NAMES)[]) {
      if (['blackWhite', 'photoFilter', 'invert', 'posterize', 'threshold', 'gradientMap'].includes(k)) continue;
      const d = src.slice(); adjustFn(defaultAdj(k))(d); let e = 0; for (let i = 0; i < d.length; i++) e = Math.max(e, Math.abs(d[i] - src[i]));
      expect(e, k).toBeLessThanOrEqual(1);
    }
  });
  it('spline passes through its points', () => { const l = splineLut([[0, 0], [64, 30], [190, 220], [255, 255]]); expect(l[64]).toBeCloseTo(30, 1); expect(l[190]).toBeCloseTo(220, 1); });
  it('tiles round-trip across borders, share unchanged tiles and drop blank ones', () => {
    const w = 700, h = 300, d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < d.length; i++) d[i] = (i * 31) & 255; for (let i = 3; i < d.length; i += 4) d[i] = 255;
    const t = Tiled.from(4, -100, -50, w, h, d); expect(Array.from(t.read(-100, -50, w, h)).every((v, i) => v === d[i])).toBe(true);
    expect(t.bounds()).toEqual({ x: -100, y: -50, w, h });
    const u = t.with(0, 0, 3, 3, new Uint8ClampedArray(36)); let shared = 0; for (const [k, v] of t.tiles) if (u.tiles.get(k) === v) shared++; expect(shared).toBe(t.tiles.size - 1);
    const s = t.shifted(33, 77); expect(s.bounds()).toEqual({ x: -67, y: 27, w, h }); expect(s.at(-67, 27, 1)).toBe(d[1]);
    expect(t.with(-256, -256, 1100, 800, new Uint8ClampedArray(1100 * 800 * 4)).tiles.size).toBe(0);
  });
  it('mips average and are reused', () => {
    const d = new Uint8ClampedArray(512 * 512 * 4).fill(255); for (let i = 0; i < d.length; i += 8) { d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; }
    const t = Tiled.from(4, 0, 0, 512, 512, d), m = mipTile(t, 1, 0, 0)!; expect(m[0]).toBe(128); expect(m[3]).toBe(255);
    const u = t.with(0, 0, 1, 1, new Uint8ClampedArray([9, 9, 9, 255])); expect(mipTile(u, 1, 0, 0)).not.toBe(m); expect(readLevel(t, 1, 10, 10, 4, 4)[0]).toBe(128);
    const z = readLevel(t, -2, 4, 0, 4, 1); expect(Array.from(z.filter((_, i) => i % 4 === 0))).toEqual([255, 255, 255, 255]);
  });
  it('blend modes match their definitions', () => {
    const mix = (mode: any, b: number[], s: number[]) => { const d = new Uint8ClampedArray([...b, 255]); blendInto(d, new Uint8ClampedArray([...s, 255]), { mode, w: 1 }); return Array.from(d.slice(0, 3)); };
    expect(mix('multiply', [200, 100, 50], [128, 128, 128])).toEqual([100, 50, 25]);
    expect(mix('screen', [200, 100, 50], [128, 128, 128])).toEqual([228, 178, 153]);
    expect(mix('difference', [200, 100, 50], [100, 200, 50])).toEqual([100, 100, 0]);
    expect(mix('luminosity', [255, 0, 0], [128, 128, 128])[0]).toBeGreaterThan(200);
    expect(BLEND_MENU.filter(Boolean).length).toBe(27);
    const d = new Uint8ClampedArray([255, 0, 0, 128]); blendInto(d, new Uint8ClampedArray([0, 0, 255, 128]), {}); expect(d[3]).toBe(192); expect(d[2]).toBeGreaterThan(d[0]);
  });
});
