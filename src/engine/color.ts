/** Colour conversions. RGB is 0..255; alpha is 0..1. */
export interface RGBA { r: number; g: number; b: number; a: number }
export const rgb = (r: number, g: number, b: number, a = 1): RGBA => ({ r, g, b, a });
export const BLACK = rgb(0, 0, 0), WHITE = rgb(255, 255, 255);
export const css = (c: RGBA): string => (c.a >= 1 ? `rgb(${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)})` : `rgba(${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)},${c.a})`);
const h2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
export const hex = (c: RGBA): string => h2(c.r) + h2(c.g) + h2(c.b);
export function parseHex(s: string): RGBA | null {
  let t = s.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(t)) t = t.replace(/./g, '$&$&');
  if (/^[0-9a-f]{6}$/i.test(t)) { const n = parseInt(t, 16); return rgb(n >> 16, (n >> 8) & 255, n & 255); }
  if (/^[0-9a-f]{8}$/i.test(t)) { const n = parseInt(t.slice(0, 6), 16); return rgb(n >> 16, (n >> 8) & 255, n & 255, parseInt(t.slice(6), 16) / 255); }
  return null;
}
export const sameColor = (a: RGBA, b: RGBA): boolean => a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
export const lumOf = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;

/** h 0..360, s and v 0..1 */
export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const x = Math.max(r, g, b), n = Math.min(r, g, b), d = x - n;
  let h = 0;
  if (d) { if (x === r) h = ((g - b) / d) % 6; else if (x === g) h = (b - r) / d + 2; else h = (r - g) / d + 4; h *= 60; if (h < 0) h += 360; }
  return [h, x ? d / x : 0, x / 255];
}
export function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const f = (n: number) => { const k = (n + h / 60) % 6; return 255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))); };
  return [f(5), f(3), f(1)];
}
/** h 0..360, s and l 0..1 */
export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const x = Math.max(r, g, b), n = Math.min(r, g, b), d = x - n, l = (x + n) / 2;
  let h = 0;
  if (d) { if (x === r) h = ((g - b) / d) % 6; else if (x === g) h = (b - r) / d + 2; else h = (r - g) / d + 4; h *= 60; if (h < 0) h += 360; }
  return [h, d ? d / (1 - Math.abs(2 * l - 1)) : 0, l];
}
export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => { const k = (n + h / 30) % 12; return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
  return [f(0), f(8), f(4)];
}
/** sRGB <-> linear light, 0..1 */
export const toLin = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
export const toSrgb = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
export const LIN = Float32Array.from({ length: 256 }, (_, i) => toLin(i / 255));

const fLab = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
/** D65 CIE L*a*b* */
export function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const R = toLin(r / 255), G = toLin(g / 255), B = toLin(b / 255);
  const x = fLab((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047), y = fLab(0.2126 * R + 0.7152 * G + 0.0722 * B), z = fLab((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
export function labToRgb(L: number, a: number, b: number): [number, number, number] {
  const y = (L + 16) / 116, x = y + a / 500, z = y - b / 200;
  const g = (t: number) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = 0.95047 * g(x), Y = g(y), Z = 1.08883 * g(z);
  const c = (v: number) => 255 * toSrgb(Math.max(0, Math.min(1, v)));
  return [c(3.2406 * X - 1.5372 * Y - 0.4986 * Z), c(-0.9689 * X + 1.8758 * Y + 0.0415 * Z), c(0.0557 * X - 0.204 * Y + 1.057 * Z)];
}
/** Device CMYK, 0..1. An uncalibrated conversion for the colour picker and swatches. */
export function rgbToCmyk(r: number, g: number, b: number): [number, number, number, number] {
  const k = 1 - Math.max(r, g, b) / 255;
  if (k >= 1) return [0, 0, 0, 1];
  return [(1 - r / 255 - k) / (1 - k), (1 - g / 255 - k) / (1 - k), (1 - b / 255 - k) / (1 - k), k];
}
export const cmykToRgb = (c: number, m: number, y: number, k: number): [number, number, number] => [255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k)];
export const mixColor = (a: RGBA, b: RGBA, t: number): RGBA => ({ r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t, a: a.a + (b.a - a.a) * t });
