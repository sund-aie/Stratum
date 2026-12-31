/** Shared resources that documents refer to by id. */
import type { Pattern } from '../model/types';
import { canvasFrom } from './canvas';
import { builtinPatterns } from './presets';

const patterns = new Map<string, Pattern>(), tiles = new WeakMap<Pattern, OffscreenCanvas>();
for (const p of builtinPatterns()) patterns.set(p.id, p);
export const allPatterns = (): Pattern[] => [...patterns.values()];
export const getPattern = (id: string): Pattern | undefined => patterns.get(id);
export function addPattern(p: Pattern): void { patterns.set(p.id, p); }
export function patternCanvas(p: Pattern): OffscreenCanvas { let c = tiles.get(p); if (!c) tiles.set(p, (c = canvasFrom(p.px, p.w, p.h))); return c; }
