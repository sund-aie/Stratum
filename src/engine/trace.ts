/** Contours from coverage fields, and colour image tracing. */
import type { SubPath } from '../model/types';
import type { RGBA } from './color';
import { fitPath } from './path';
import type { Pt } from './geom';
import { gaussF } from './blur';

/**
 * Closed iso-contours of a field by marching squares with linear interpolation.
 * The field is treated as zero outside, and loops keep the inside on their left,
 * so holes wind the other way and a non-zero fill reproduces the region.
 */
export function contours(f: ArrayLike<number>, w: number, h: number, level: number): Pt[][] {
  const W = w + 2, H = h + 2;
  const at = (x: number, y: number) => (x < 1 || y < 1 || x > w || y > h ? 0 : f[(y - 1) * w + x - 1]);
  // edge ids: 2k = from (x,y) to (x+1,y), 2k+1 = from (x,y) to (x,y+1)
  const next = new Int32Array(W * H * 2).fill(-1);
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const a = at(x, y), b = at(x + 1, y), c = at(x + 1, y + 1), d = at(x, y + 1);
      const i = (a >= level ? 1 : 0) | (b >= level ? 2 : 0) | (c >= level ? 4 : 0) | (d >= level ? 8 : 0);
      if (i === 0 || i === 15) continue;
      const k = y * W + x, T = 2 * k, L = 2 * k + 1, B = 2 * (k + W), R = 2 * (k + 1) + 1;
      switch (i) {
        case 1: next[T] = L; break;
        case 2: next[R] = T; break;
        case 3: next[R] = L; break;
        case 4: next[B] = R; break;
        case 6: next[B] = T; break;
        case 7: next[B] = L; break;
        case 8: next[L] = B; break;
        case 9: next[T] = B; break;
        case 11: next[R] = B; break;
        case 12: next[L] = R; break;
        case 13: next[T] = R; break;
        case 14: next[L] = T; break;
        case 5: if ((a + b + c + d) / 4 >= level) { next[T] = R; next[B] = L; } else { next[T] = L; next[B] = R; } break;
        case 10: if ((a + b + c + d) / 4 >= level) { next[L] = T; next[R] = B; } else { next[R] = T; next[L] = B; } break;
      }
    }
  }
  const pos = (e: number): Pt => {
    const k = e >> 1, x = k % W, y = (k / W) | 0, a = at(x, y);
    if (e & 1) { const b = at(x, y + 1); return { x: x - 0.5, y: y - 0.5 + (level - a) / (b - a) }; }
    const b = at(x + 1, y);
    return { x: x - 0.5 + (level - a) / (b - a), y: y - 0.5 };
  };
  const out: Pt[][] = [];
  for (let s = 0; s < next.length; s++) {
    if (next[s] < 0) continue;
    const loop: Pt[] = [];
    let e = s;
    while (next[e] >= 0) { loop.push(pos(e)); const n = next[e]; next[e] = -1; e = n; }
    if (loop.length > 2) out.push(loop);
  }
  return out;
}
const loopArea = (p: readonly Pt[]) => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i].x * q.y - q.x * p[i].y; } return Math.abs(a / 2); };

/** Smooth outlines of a coverage field, in pixel units. */
export function outline(f: ArrayLike<number>, w: number, h: number, o: { level?: number; tol?: number; corner?: number; minArea?: number } = {}): SubPath[] {
  return contours(f, w, h, o.level ?? 127.5).filter((l) => loopArea(l) >= (o.minArea ?? 0.5)).map((l) => fitPath(l, o.tol ?? 0.6, true, o.corner ?? 45));
}

export interface TraceOpts {
  mode: 'color' | 'gray' | 'bw';
  colors: number; threshold: number;
  /** 0..100: closeness to the pixels. */ paths: number;
  /** 0..100: how readily corners form. */ corners: number;
  /** Ignore regions smaller than this many pixels. */ noise: number;
  ignoreWhite: boolean;
}
export interface TracedShape { color: RGBA; subs: SubPath[] }
/** Quantise and trace. Shapes are stacked: each colour also covers everything drawn after it, so no gaps show. */
export function traceImage(px: ArrayLike<number>, w: number, h: number, o: TraceOpts): TracedShape[] {
  const n = w * h, tol = 0.35 + ((100 - o.paths) / 100) * 2.6, corner = 95 - o.corners * 0.7;
  const ch = [0, 1, 2].map((c) => { const p = new Float32Array(n); for (let i = 0; i < n; i++) p[i] = px[i * 4 + c]; return gaussF(p, w, h, 0.6); });
  let pal: number[][], lab: Uint8Array;
  if (o.mode === 'bw') {
    pal = [[255, 255, 255], [0, 0, 0]];
    lab = Uint8Array.from({ length: n }, (_, i) => (px[i * 4 + 3] > 127 && 0.299 * ch[0][i] + 0.587 * ch[1][i] + 0.114 * ch[2][i] < o.threshold ? 1 : 0));
  } else {
    if (o.mode === 'gray') for (let i = 0; i < n; i++) ch[0][i] = ch[1][i] = ch[2][i] = 0.299 * ch[0][i] + 0.587 * ch[1][i] + 0.114 * ch[2][i];
    ({ pal, lab } = kmeans(ch, n, Math.max(2, Math.min(64, o.colors))));
  }
  const alpha = Uint8Array.from({ length: n }, (_, i) => (px[i * 4 + 3] > 127 ? 1 : 0));
  despeckle(lab, w, h, Math.max(1, o.noise));
  const count = new Array<number>(pal.length).fill(0);
  for (let i = 0; i < n; i++) if (alpha[i]) count[lab[i]]++;
  const order = pal.map((_, i) => i).filter((i) => count[i] > 0).sort((a, b) => count[b] - count[a]);
  const out: TracedShape[] = [], done = new Uint8Array(pal.length);
  for (const k of order) {
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = alpha[i] && !done[lab[i]] ? 255 : 0;
    done[k] = 1;
    const white = pal[k][0] > 245 && pal[k][1] > 245 && pal[k][2] > 245;
    if (o.ignoreWhite && white) continue;
    // when a skipped white sits below, later colours must stand alone, which they already do
    gaussF(f, w, h, 0.55);
    const subs = outline(f, w, h, { tol, corner, minArea: o.noise });
    if (subs.length) out.push({ color: { r: Math.round(pal[k][0]), g: Math.round(pal[k][1]), b: Math.round(pal[k][2]), a: 1 }, subs });
  }
  return out;
}
/** k-means with a farthest-point start: deterministic and good for flat artwork. */
export function kmeans(ch: Float32Array[], n: number, k: number, iters = 10): { pal: number[][]; lab: Uint8Array } {
  const step = Math.max(1, Math.floor(n / 20000)), S: number[] = [];
  for (let i = 0; i < n; i += step) S.push(i);
  const pal: number[][] = [], d = new Float64Array(S.length).fill(Infinity);
  let mean = [0, 0, 0];
  for (const i of S) for (let c = 0; c < 3; c++) mean[c] += ch[c][i] / S.length;
  let far = S[0];
  for (let j = 0; j < k; j++) {
    const c = j ? [ch[0][far], ch[1][far], ch[2][far]] : mean;
    pal.push(c);
    let m = -1;
    S.forEach((i, q) => { const e = (ch[0][i] - c[0]) ** 2 + (ch[1][i] - c[1]) ** 2 + (ch[2][i] - c[2]) ** 2; if (e < d[q]) d[q] = e; if (d[q] > m) { m = d[q]; far = i; } });
    if (m < 4) break;
  }
  const near = (i: number) => { let b = 0, bd = Infinity; for (let j = 0; j < pal.length; j++) { const p = pal[j], e = (ch[0][i] - p[0]) ** 2 + (ch[1][i] - p[1]) ** 2 + (ch[2][i] - p[2]) ** 2; if (e < bd) { bd = e; b = j; } } return b; };
  for (let t = 0; t < iters; t++) {
    const s = pal.map(() => [0, 0, 0, 0]);
    for (const i of S) { const b = s[near(i)]; b[0] += ch[0][i]; b[1] += ch[1][i]; b[2] += ch[2][i]; b[3]++; }
    let move = 0;
    s.forEach((v, j) => { if (!v[3]) return; const q = [v[0] / v[3], v[1] / v[3], v[2] / v[3]]; move += Math.abs(q[0] - pal[j][0]) + Math.abs(q[1] - pal[j][1]) + Math.abs(q[2] - pal[j][2]); pal[j] = q; });
    if (move < 0.5) break;
  }
  const lab = new Uint8Array(n);
  for (let i = 0; i < n; i++) lab[i] = near(i);
  return { pal, lab };
}
/** Merge regions below a size into the neighbour they touch most. */
function despeckle(lab: Uint8Array, w: number, h: number, min: number): void {
  const n = w * h, seen = new Uint8Array(n), q = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (seen[s]) continue;
    const c = lab[s], votes = new Map<number, number>();
    let a = 0, b = 0;
    q[b++] = s; seen[s] = 1;
    while (a < b) {
      const i = q[a++], x = i % w;
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= n) continue;
        if (lab[j] === c) { if (!seen[j]) { seen[j] = 1; q[b++] = j; } } else votes.set(lab[j], (votes.get(lab[j]) ?? 0) + 1);
      }
    }
    if (b < min && votes.size) { const t = [...votes].sort((p, r) => r[1] - p[1])[0][0]; for (let i = 0; i < b; i++) lab[q[i]] = t; }
  }
}
