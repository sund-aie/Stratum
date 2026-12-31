/** Mouse pointers drawn from the tool icons, white-edged so they read on any picture. */
import { iconSvg } from './icons';

/** Hot spot in the 20 px icon box. */
const HOT: Record<string, [number, number]> = { eyedropper: [2, 18], pen: [3, 3], paintBucket: [16, 17], lasso: [4, 18], polyLasso: [3, 17], magLasso: [3, 17], hand: [10, 10], grab: [10, 10], zoomIn: [8, 8], zoomOut: [8, 8], arrow: [4, 2], arrowWhite: [4, 2], arrowPlus: [4, 2], move: [10, 10], scissors: [3, 10], knife: [3, 17], wand: [4, 4], type: [10, 14], typeArea: [10, 10], typePath: [10, 14], typeV: [6, 10], cut: [3, 3], penAdd: [3, 3], penDel: [3, 3], penClose: [3, 3], penConvert: [3, 3], pencil: [2, 18], count: [10, 10], note: [3, 3], sampler: [3, 17], slice: [2, 18], rotateView: [10, 10], shapeBuilder: [3, 3], livePaint: [16, 17], quickSel: [10, 10], artboard: [10, 10] };
const cache = new Map<string, string>();
const PLAIN = new Set(['default', 'none', 'crosshair', 'text', 'vertical-text', 'pointer', 'move', 'grab', 'grabbing', 'zoom-in', 'zoom-out', 'not-allowed', 'cell', 'copy', 'ew-resize', 'ns-resize', 'nesw-resize', 'nwse-resize', 'col-resize', 'row-resize', 'all-scroll', 'wait', 'progress']);
export function cursorFor(name: string): string {
  if (PLAIN.has(name)) return name;
  let c = cache.get(name);
  if (!c) { const [x, y] = HOT[name] ?? [10, 10]; c = `url("data:image/svg+xml,${encodeURIComponent(iconSvg(name, 22, true))}") ${Math.round(x * 1.1)} ${Math.round(y * 1.1)}, crosshair`; cache.set(name, c); }
  return c;
}
/** Resize pointer closest to a direction, in degrees on screen. */
export function resizeCursor(deg: number): string { const a = ((deg % 180) + 180) % 180; return a < 22.5 || a >= 157.5 ? 'ew-resize' : a < 67.5 ? 'nwse-resize' : a < 112.5 ? 'ns-resize' : 'nesw-resize'; }
