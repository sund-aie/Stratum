/** Canvas helpers. Scratch canvases live on the CPU because their pixels are read straight back. */
export type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type Cv = HTMLCanvasElement | OffscreenCanvas;

export function makeCanvas(w: number, h: number): OffscreenCanvas {
  return new OffscreenCanvas(Math.max(1, Math.ceil(w)), Math.max(1, Math.ceil(h)));
}
export function ctxOf(c: OffscreenCanvas, read = true): OffscreenCanvasRenderingContext2D {
  return c.getContext('2d', { willReadFrequently: read }) as OffscreenCanvasRenderingContext2D;
}
const scratch: OffscreenCanvas[] = [];
/** Borrow a cleared w x h canvas for the duration of fn. Safe to nest. */
export function withCanvas<T>(w: number, h: number, fn: (x: OffscreenCanvasRenderingContext2D, c: OffscreenCanvas) => T): T {
  const c = scratch.pop() ?? makeCanvas(w, h);
  if (c.width < w || c.height < h) { c.width = Math.max(c.width, w); c.height = Math.max(c.height, h); }
  const x = ctxOf(c);
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.globalAlpha = 1; x.globalCompositeOperation = 'source-over'; x.filter = 'none';
  x.clearRect(0, 0, c.width, c.height);
  x.save();
  try { return fn(x, c); } finally { x.restore(); if (scratch.length < 6 && c.width * c.height < 3e7) scratch.push(c); }
}
export const imageData = (d: Uint8ClampedArray, w: number, h: number): ImageData => new ImageData(d as Uint8ClampedArray<ArrayBuffer>, w, h);
/** Standalone canvas holding a copy of the pixels. */
export function canvasFrom(d: Uint8ClampedArray, w: number, h: number): OffscreenCanvas {
  const c = makeCanvas(w, h);
  ctxOf(c, false).putImageData(imageData(d, w, h), 0, 0);
  return c;
}
let measure: OffscreenCanvasRenderingContext2D | null = null;
export const measureCtx = (): OffscreenCanvasRenderingContext2D => (measure ??= ctxOf(makeCanvas(8, 8)));
