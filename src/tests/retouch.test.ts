import { describe, expect, it } from 'vitest';
import { bestOffset, heal, inpaint, membrane, redEye, seamCarve } from '../engine/retouch';
import { rng } from '../engine/geom';

describe('membrane', () => {
  it('reproduces a linear ramp exactly inside a hole', () => {
    const w = 80, h = 60, f = new Float32Array(w * h), hole = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) f[y * w + x] = 2 * x + 3 * y;
    for (let y = 15; y < 45; y++) for (let x = 20; x < 60; x++) { hole[y * w + x] = 1; f[y * w + x] = 0; }
    membrane(f, hole, w, h, 1, 60);
    let e = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) e = Math.max(e, Math.abs(f[y * w + x] - 2 * x - 3 * y));
    expect(e).toBeLessThan(2.5);
  });
});
describe('healing', () => {
  it('keeps the source texture and takes the light of the target', () => {
    const w = 60, h = 60, R = rng(3), dst = new Uint8ClampedArray(w * h * 4), src = new Uint8ClampedArray(w * h * 4), m = new Uint8ClampedArray(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4, n = (R() - 0.5) * 20; for (let c = 0; c < 3; c++) { dst[i + c] = 60 + x; src[i + c] = 180 + n; } dst[i + 3] = src[i + 3] = 255; if (Math.hypot(x - 30, y - 30) < 14) { m[y * w + x] = 255; dst[i] = dst[i + 1] = dst[i + 2] = 5; } }
    const o = heal(dst, src, m, w, h), at = (x: number, y: number) => { let s = 0; for (let j = -3; j <= 3; j++) for (let i = -3; i <= 3; i++) s += o[((y + j) * w + x + i) * 4]; return s / 49; };
    expect(Math.abs(at(30, 30) - 90)).toBeLessThan(5);
    expect(Math.abs(at(22, 30) - 82)).toBeLessThan(5);
  });
});
describe('content-aware fill', () => {
  it('continues a striped texture across a hole', async () => {
    const w = 120, h = 90, d = new Uint8ClampedArray(w * h * 4), hole = new Uint8Array(w * h), T = (x: number) => (Math.floor(x / 6) % 2 ? 200 : 60);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; d[i] = d[i + 1] = d[i + 2] = T(x); d[i + 3] = 255; if (x >= 45 && x < 77 && y >= 30 && y < 60) { hole[y * w + x] = 1; d[i] = 255; d[i + 1] = 0; d[i + 2] = 0; } }
    const o = await inpaint(d, hole, w, h);
    let bad = 0, n = 0;
    for (let i = 0; i < w * h; i++) if (hole[i]) { n++; if (Math.abs(o[i * 4] - T(i % w)) > 60) bad++; }
    expect(bad / n).toBeLessThan(0.06);
  });
  it('finds a source that matches the edge of the hole', () => {
    const w = 100, h = 60, d = new Uint8ClampedArray(w * h * 4).fill(255), hole = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) d[(y * w + x) * 4 + c] = y < 30 ? 40 : 210;
    for (let y = 40; y < 50; y++) for (let x = 40; x < 50; x++) hole[y * w + x] = 1;
    const o = bestOffset(d, w, h, hole, { x: 40, y: 40, w: 10, h: 10 }, 60)!;
    expect(40 + o.y).toBeGreaterThanOrEqual(30);
  });
});
describe('red eye and content-aware scale', () => {
  it('turns a red pupil neutral and leaves skin alone', () => {
    const w = 60, h = 40, d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4, p = Math.hypot(x - 30, y - 20) < 7; d.set(p ? [200, 40, 45, 255] : [205, 165, 140, 255], i); }
    const o = redEye(d, w, h, 28, 19, 50, 50)!;
    const c = (20 * w + 30) * 4, s = (5 * w + 5) * 4;
    expect(Math.max(o[c], o[c + 1], o[c + 2]) - Math.min(o[c], o[c + 1], o[c + 2])).toBeLessThan(12);
    expect([...o.subarray(s, s + 3)]).toEqual([205, 165, 140]);
  });
  it('shrinks empty space and keeps the object width', async () => {
    const w = 120, h = 40, d = new Uint8ClampedArray(w * h * 4).fill(255), R = rng(1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; if (x >= 50 && x < 74) d[i] = d[i + 1] = d[i + 2] = 40 + R() * 160; }
    for (const W of [80, 150]) { const o = await seamCarve(d, w, h, W, h); let n = 0; for (let x = 0; x < W; x++) if (o[(20 * W + x) * 4] < 250) n++; expect(o.length).toBe(W * h * 4); expect(Math.abs(n - 24)).toBeLessThanOrEqual(2); }
  });
});
