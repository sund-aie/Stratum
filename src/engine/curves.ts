/** Tone-curve and gradient sampling helpers shared by adjustments, develop and the UI. */
import type { CurvePts, Gradient, Stop } from '../model/types';
import { toLin, toSrgb, type RGBA } from './color';

/** Natural cubic spline through the points, sampled at 0..255 and held flat beyond the end points. */
export function splineLut(pts: CurvePts, size = 256): Float32Array {
  const out = new Float32Array(size), n = pts.length, k = 255 / (size - 1);
  if (n === 0) { for (let i = 0; i < size; i++) out[i] = i * k; return out; }
  if (n === 1) { out.fill(pts[0][1]); return out; }
  const x = pts.map((p) => p[0]), y = pts.map((p) => p[1]);
  const m = new Float64Array(n), u = new Float64Array(n);
  for (let i = 1; i < n - 1; i++) {
    const s = (x[i] - x[i - 1]) / (x[i + 1] - x[i - 1]), p = s * m[i - 1] + 2;
    m[i] = (s - 1) / p;
    u[i] = ((6 * ((y[i + 1] - y[i]) / (x[i + 1] - x[i]) - (y[i] - y[i - 1]) / (x[i] - x[i - 1]))) / (x[i + 1] - x[i - 1]) - s * u[i - 1]) / p;
  }
  m[n - 1] = 0;
  for (let i = n - 2; i >= 0; i--) m[i] = m[i] * m[i + 1] + u[i];
  let j = 0;
  for (let i = 0; i < size; i++) {
    const v = i * k;
    if (v <= x[0]) { out[i] = y[0]; continue; }
    if (v >= x[n - 1]) { out[i] = y[n - 1]; continue; }
    while (v > x[j + 1]) j++;
    const h = x[j + 1] - x[j], a = (x[j + 1] - v) / h, b = (v - x[j]) / h;
    const r = a * y[j] + b * y[j + 1] + (((a * a * a - a) * m[j] + (b * b * b - b) * m[j + 1]) * h * h) / 6;
    out[i] = r < 0 ? 0 : r > 255 ? 255 : r;
  }
  return out;
}
export const isLinear = (p: CurvePts): boolean => p.length === 2 && p[0][0] === 0 && p[0][1] === 0 && p[1][0] === 255 && p[1][1] === 255;

/** Colour of a stop list at t, honouring the midpoint between stops. */
export function sampleStops(stops: readonly Stop[], t: number, interp: Gradient['interp'] = 'classic'): RGBA {
  const n = stops.length;
  if (!n) return { r: 0, g: 0, b: 0, a: 0 };
  if (t <= stops[0].pos) return stops[0].color;
  for (let i = 0; i < n - 1; i++) {
    const a = stops[i], b = stops[i + 1];
    if (t > b.pos) continue;
    let k = b.pos > a.pos ? (t - a.pos) / (b.pos - a.pos) : 1;
    const m = a.mid ?? 0.5;
    if (m !== 0.5) k = k < m ? (0.5 * k) / Math.max(m, 1e-4) : 0.5 + (0.5 * (k - m)) / Math.max(1 - m, 1e-4);
    const A = a.color, B = b.color, al = A.a + (B.a - A.a) * k;
    if (interp === 'linear') {
      const f = (p: number, q: number) => 255 * toSrgb(toLin(p / 255) * (1 - k) + toLin(q / 255) * k);
      return { r: f(A.r, B.r), g: f(A.g, B.g), b: f(A.b, B.b), a: al };
    }
    if (interp === 'perceptual') {
      const p = oklab(A), q = oklab(B);
      const c = fromOklab(p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k, p[2] + (q[2] - p[2]) * k);
      return { r: c[0], g: c[1], b: c[2], a: al };
    }
    return { r: A.r + (B.r - A.r) * k, g: A.g + (B.g - A.g) * k, b: A.b + (B.b - A.b) * k, a: al };
  }
  return stops[n - 1].color;
}
function oklab(c: RGBA): [number, number, number] {
  const r = toLin(c.r / 255), g = toLin(c.g / 255), b = toLin(c.b / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromOklab(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const f = (v: number) => 255 * toSrgb(Math.max(0, Math.min(1, v)));
  return [f(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), f(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), f(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
}
/** Gradient table with n RGBA entries (floats, 0..255). */
export function gradientLut(stops: readonly Stop[], n = 1024, reverse = false, interp?: Gradient['interp']): Float32Array {
  const o = new Float32Array(n * 4), sorted = [...stops].sort((a, b) => a.pos - b.pos);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1), c = sampleStops(sorted, reverse ? 1 - t : t, interp);
    o[i * 4] = c.r; o[i * 4 + 1] = c.g; o[i * 4 + 2] = c.b; o[i * 4 + 3] = c.a * 255;
  }
  return o;
}
