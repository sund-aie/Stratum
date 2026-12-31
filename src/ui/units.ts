/** Lengths in the units the interface offers. Pixels are the unit of the document. */
export type Unit = 'px' | 'in' | 'cm' | 'mm' | 'pt' | 'pica' | '%';
export const UNITS: readonly (readonly [Unit, string])[] = [['px', 'Pixels'], ['in', 'Inches'], ['cm', 'Centimeters'], ['mm', 'Millimeters'], ['pt', 'Points'], ['pica', 'Picas'], ['%', 'Percent']];
const per = (u: Unit, dpi: number, size: number): number => (u === 'px' ? 1 : u === 'in' ? dpi : u === 'cm' ? dpi / 2.54 : u === 'mm' ? dpi / 25.4 : u === 'pt' ? dpi / 72 : u === 'pica' ? dpi / 6 : size / 100);
export const toUnit = (px: number, u: Unit, dpi = 72, size = 100): number => px / per(u, dpi, size);
export const fromUnit = (v: number, u: Unit, dpi = 72, size = 100): number => v * per(u, dpi, size);
export const fmt = (px: number, u: Unit, dpi = 72, size = 100): string => { const v = toUnit(px, u, dpi, size); return `${u === 'px' ? Math.round(v * 10) / 10 : v.toFixed(u === 'mm' || u === 'pt' ? 1 : 2)}${u === '%' ? '%' : ` ${u}`}`; };
