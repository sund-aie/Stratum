/** The document model. Everything here is immutable: edits build new objects that share the old parts. */
import type { Tiled } from '../engine/tiles';
import type { BlendMode, GroupBlend } from '../engine/blend';
import type { RGBA } from '../engine/color';
import type { Homo, Mat, Pt, Rect } from '../engine/geom';
import type { Net } from '../engine/net';

export type Id = string;
export type Workspace = 'pixel' | 'vector' | 'photo';

/* ---- paint ------------------------------------------------------------- */
export interface Stop { pos: number; color: RGBA; mid?: number }
export type GradKind = 'linear' | 'radial' | 'angle' | 'reflected' | 'diamond';
export interface Gradient {
  kind: GradKind; stops: Stop[]; from: Pt; to: Pt;
  reverse?: boolean; dither?: boolean;
  /** Radial only: height / width. */
  aspect?: number;
  interp?: 'perceptual' | 'linear' | 'classic';
}
export type Paint =
  | { t: 'solid'; color: RGBA }
  | { t: 'gradient'; grad: Gradient }
  | { t: 'freeform'; pts: { x: number; y: number; color: RGBA; spread: number }[] }
  | { t: 'pattern'; id: Id; scale: number; angle: number; x: number; y: number };

export interface Pattern { id: Id; name: string; w: number; h: number; px: Uint8ClampedArray }

/* ---- vector ------------------------------------------------------------ */
/** Anchor point. Handles are offsets from the anchor; zero means no handle. */
export interface Anchor { x: number; y: number; ix: number; iy: number; ox: number; oy: number; smooth?: boolean }
export interface SubPath { pts: Anchor[]; closed: boolean }
export interface WidthPoint { t: number; l: number; r: number }
export type Cap = 'butt' | 'round' | 'square';
export type Join = 'miter' | 'round' | 'bevel';
export interface Stroke {
  paint: Paint; width: number; cap: Cap; join: Join; miter: number;
  dash: number[]; dashOff?: number; align: 'center' | 'inside' | 'outside';
  profile?: WidthPoint[]; brush?: Id; brushScale?: number;
  start?: string; end?: string; arrowScale?: number;
}
export type LiveShape =
  | { k: 'rect'; x: number; y: number; w: number; h: number; r: [number, number, number, number]; m?: Mat }
  | { k: 'ellipse'; x: number; y: number; w: number; h: number; a0?: number; a1?: number; m?: Mat }
  | { k: 'polygon'; cx: number; cy: number; r: number; n: number; rot: number; cr?: number; star?: number; smooth?: boolean; m?: Mat }
  | { k: 'star'; cx: number; cy: number; r1: number; r2: number; n: number; rot: number; m?: Mat }
  | { k: 'line'; a: Pt; b: Pt; m?: Mat };

interface VBase { id: Id; name?: string; opacity: number; blend: BlendMode; hidden?: boolean; locked?: boolean; plane?: 'left' | 'right' | 'ground' }
export interface VPath extends VBase { t: 'path'; subs: SubPath[]; rule?: 'evenodd' | 'nonzero'; fill: Paint | null; stroke: Stroke | null; live?: LiveShape; guide?: boolean; blob?: boolean }
export interface VGroup extends VBase { t: 'group'; kids: VNode[]; clip?: boolean; tag?: string }
export interface TextStyle {
  font: string; weight: number; italic: boolean; size: number; leading: number | null; tracking: number; kern: boolean;
  baseline: number; hScale: number; vScale: number; color: RGBA; underline?: boolean; strike?: boolean; caps?: 'none' | 'all' | 'small'; pos?: 'sub' | 'super';
}
export interface TextRun { s: string; st: TextStyle }
export type WarpStyle = 'none' | 'arc' | 'arcLower' | 'arcUpper' | 'arch' | 'bulge' | 'shellLower' | 'shellUpper' | 'flag' | 'wave' | 'fish' | 'rise' | 'fisheye' | 'inflate' | 'squeeze' | 'twist';
export interface WarpSpec { style: WarpStyle; vertical?: boolean; bend: number; h: number; v: number }
export interface GlyphTouch { dx: number; dy: number; sx: number; sy: number; rot: number }
export interface VText extends VBase {
  t: 'text'; kind: 'point' | 'area' | 'path'; vertical: boolean; m: Mat; w: number; h: number; runs: TextRun[];
  align: 'left' | 'center' | 'right' | 'justify'; indent?: number; before?: number; after?: number;
  area?: SubPath[]; path?: SubPath; start?: number; flip?: boolean;
  touch?: Record<number, GlyphTouch>; warp?: WarpSpec; aa?: 'none' | 'sharp' | 'crisp' | 'strong' | 'smooth';
  stroke?: Stroke | null;
}
export interface VImage extends VBase { t: 'image'; px: Tiled; w: number; h: number; m: Mat }
export interface SymItem { m: Mat; tint?: RGBA; tintAmt?: number; op: number; style?: string }
export interface VSymbols extends VBase { t: 'symbols'; sym: Id; items: SymItem[] }
export interface VBlend extends VBase { t: 'blend'; kids: VNode[]; spec: { mode: 'steps' | 'distance' | 'smooth'; n: number }; spine?: SubPath }
export interface MeshNode { x: number; y: number; color: RGBA; /** right, down, left, up handles */ h: [Pt, Pt, Pt, Pt] }
export interface VMesh extends VBase { t: 'mesh'; rows: number; cols: number; nodes: MeshNode[]; clip?: SubPath[] }
export interface VLive extends VBase { t: 'live'; paths: VPath[]; fills: { at: Pt; paint: Paint | null }[]; strokes: { at: Pt; stroke: Stroke | null }[] }
export type GraphKind = 'column' | 'stackedColumn' | 'bar' | 'stackedBar' | 'line' | 'area' | 'scatter' | 'pie' | 'radar';
export interface VGraph extends VBase { t: 'graph'; kind: GraphKind; rect: Rect; cols: string[]; rows: string[]; data: number[][]; colors: RGBA[] }
export interface VDim extends VBase { t: 'dim'; a: Pt; b: Pt; off: number; color: RGBA; unit?: string; scale?: number; kind: 'linear' | 'angle' | 'radius'; c?: Pt }
export type VNode = VPath | VGroup | VText | VImage | VSymbols | VBlend | VMesh | VLive | VGraph | VDim;
export interface SymbolDef { id: Id; name: string; node: VNode; bounds: Rect }

/* ---- adjustments ------------------------------------------------------- */
export type CurvePts = readonly (readonly [number, number])[];
export type Adjustment =
  | { t: 'brightness'; brightness: number; contrast: number; legacy?: boolean }
  | { t: 'levels'; ch: Record<'rgb' | 'r' | 'g' | 'b', { ib: number; iw: number; g: number; ob: number; ow: number }> }
  | { t: 'curves'; ch: Record<'rgb' | 'r' | 'g' | 'b', CurvePts> }
  | { t: 'exposure'; exposure: number; offset: number; gamma: number }
  | { t: 'vibrance'; vibrance: number; saturation: number }
  | { t: 'hueSat'; colorize: boolean; bands: { h: number; s: number; l: number }[] }
  | { t: 'colorBalance'; shadows: [number, number, number]; mids: [number, number, number]; highs: [number, number, number]; keepLum: boolean }
  | { t: 'blackWhite'; r: number; y: number; g: number; c: number; b: number; m: number; tint: RGBA | null }
  | { t: 'photoFilter'; color: RGBA; density: number; keepLum: boolean }
  | { t: 'channelMixer'; mono: boolean; r: [number, number, number, number]; g: [number, number, number, number]; b: [number, number, number, number] }
  | { t: 'colorLookup'; name: string; size: number; lut: Float32Array | null; look?: string }
  | { t: 'invert' }
  | { t: 'posterize'; levels: number }
  | { t: 'threshold'; level: number }
  | { t: 'gradientMap'; stops: Stop[]; reverse: boolean; dither?: boolean }
  | { t: 'selectiveColor'; bands: Record<string, [number, number, number, number]>; absolute: boolean }
  | { t: 'clarity'; clarity: number; texture: number }
  | { t: 'dehaze'; amount: number }
  | { t: 'grain'; amount: number; size: number; rough: number; mono: boolean };
export type AdjKind = Adjustment['t'];

/* ---- layer styles ------------------------------------------------------ */
export interface FxShadow { on: boolean; blend: BlendMode; color: RGBA; opacity: number; angle: number; global: boolean; distance: number; spread: number; size: number; noise?: number }
export interface FxGlow { on: boolean; blend: BlendMode; color: RGBA; opacity: number; spread: number; size: number; noise?: number; source?: 'edge' | 'center' }
export interface FxBevel {
  on: boolean; style: 'outer' | 'inner' | 'emboss' | 'pillow'; tech: 'smooth' | 'chiselHard' | 'chiselSoft'; depth: number; up: boolean; size: number; soften: number;
  angle: number; altitude: number; global: boolean; hiBlend: BlendMode; hiColor: RGBA; hiOp: number; shBlend: BlendMode; shColor: RGBA; shOp: number;
}
export interface FxSatin { on: boolean; blend: BlendMode; color: RGBA; opacity: number; angle: number; distance: number; size: number; invert: boolean }
export interface LayerFx {
  on: boolean; angle: number; /** multiplies every size */ scale: number;
  dropShadow?: FxShadow; innerShadow?: FxShadow; outerGlow?: FxGlow; innerGlow?: FxGlow; bevel?: FxBevel; satin?: FxSatin;
  color?: { on: boolean; blend: BlendMode; color: RGBA; opacity: number };
  gradient?: { on: boolean; blend: BlendMode; opacity: number; stops: Stop[]; kind: GradKind; angle: number; scale: number; reverse: boolean };
  pattern?: { on: boolean; blend: BlendMode; opacity: number; id: Id; scale: number };
  stroke?: { on: boolean; size: number; pos: 'outside' | 'inside' | 'center'; blend: BlendMode; opacity: number; color: RGBA };
}

/* ---- photo develop ----------------------------------------------------- */
export interface Wheel { h: number; s: number; l: number }
export interface LocalAdj {
  exposure: number; contrast: number; highlights: number; shadows: number; whites: number; blacks: number;
  temp: number; tint: number; hue: number; saturation: number; texture: number; clarity: number; dehaze: number; sharpness: number; noise: number;
  color: RGBA | null;
}
export type MaskPart = { id: Id; op: 'add' | 'sub' | 'int'; invert: boolean } & (
  | { k: 'brush'; m: Tiled }
  | { k: 'linear'; a: Pt; b: Pt }
  | { k: 'radial'; cx: number; cy: number; rx: number; ry: number; rot: number; feather: number }
  | { k: 'color'; at: { r: number; g: number; b: number }[]; range: number }
  | { k: 'lum'; lo: number; hi: number; loF: number; hiF: number }
  | { k: 'raster'; m: Tiled; label: string }
);
export interface DevMask { id: Id; name: string; on: boolean; amount: number; parts: MaskPart[]; adj: LocalAdj }
export interface HealSpot { id: Id; mode: 'heal' | 'clone' | 'remove'; m: Tiled; dx: number; dy: number; opacity: number; patch?: Tiled }
export interface Develop {
  on: boolean; profile: string;
  temp: number; tint: number; exposure: number; contrast: number; highlights: number; shadows: number; whites: number; blacks: number;
  texture: number; clarity: number; dehaze: number; vibrance: number; saturation: number;
  curve: { rgb: CurvePts; r: CurvePts; g: CurvePts; b: CurvePts };
  para: { hi: number; li: number; da: number; sh: number; s: [number, number, number] };
  mixH: number[]; mixS: number[]; mixL: number[]; bw: boolean; bwMix: number[];
  points: { r: number; g: number; b: number; h: number; s: number; l: number; range: number }[];
  grade: { sh: Wheel; mid: Wheel; hi: Wheel; all: Wheel; blend: number; balance: number };
  sharp: { amount: number; radius: number; detail: number; mask: number };
  nr: { lum: number; lumDetail: number; color: number };
  optics: { distort: number; vignette: number; defringe: number };
  vig: { amount: number; mid: number; round: number; feather: number };
  grain: { amount: number; size: number; rough: number };
  calib: { shTint: number; rH: number; rS: number; gH: number; gS: number; bH: number; bS: number };
  masks: DevMask[];
  spots: HealSpot[];
}

/* ---- layers ------------------------------------------------------------ */
export interface LayerMask { m: Tiled; on: boolean; linked: boolean; density: number; feather: number }
export interface VectorMask { subs: SubPath[]; on: boolean; invert?: boolean }
export interface BlendIf { ch: 'gray' | 'r' | 'g' | 'b'; self: [number, number, number, number]; under: [number, number, number, number] }
export interface Locks { alpha?: boolean; pixels?: boolean; position?: boolean; all?: boolean }
interface LayerBase {
  id: Id; name: string; visible: boolean; opacity: number; fill: number; lock: Locks; clip: boolean; label?: string;
  mask?: LayerMask; vmask?: VectorMask; fx?: LayerFx; blendIf?: BlendIf; linked?: boolean;
}
export interface SmartFilter { id: Id; filter: string; params: Record<string, unknown>; on: boolean; blend: BlendMode; opacity: number }
/** Pixels kept at full quality. m places them on the layer (row-major 3x3), an optional net bends them first. */
export interface Smart { src: Tiled; w: number; h: number; m: Homo; net?: Net; filters: SmartFilter[]; name?: string; /** contents that can be opened as a document of their own */ doc?: Doc }
export interface RasterLayer extends LayerBase {
  kind: 'raster'; blend: BlendMode; px: Tiled; x: number; y: number;
  background?: boolean; develop?: Develop; smart?: Smart; frame?: Rect;
}
export interface VectorLayer extends LayerBase { kind: 'vector'; blend: BlendMode; items: VNode[]; color?: string }
export interface AdjustLayer extends LayerBase { kind: 'adjust'; blend: BlendMode; adj: Adjustment }
export interface FillLayer extends LayerBase { kind: 'fill'; blend: BlendMode; paint: Paint; angle?: number; scale?: number }
export interface GroupLayer extends LayerBase { kind: 'group'; blend: GroupBlend; kids: Layer[]; open: boolean }
export type Layer = RasterLayer | VectorLayer | AdjustLayer | FillLayer | GroupLayer;

/* ---- document ---------------------------------------------------------- */
export interface Artboard { id: Id; name: string; x: number; y: number; w: number; h: number; bg: RGBA | null }
export interface Channel { id: Id; name: string; m: Tiled; visible: boolean; spot?: RGBA }
export interface SavedPath { id: Id; name: string; subs: SubPath[]; work?: boolean; clipping?: boolean }
export interface Slice { id: Id; name: string; r: Rect; url?: string }
export interface Note { id: Id; x: number; y: number; text: string; author: string; color: string }
export interface CountGroup { id: Id; name: string; color: string; pts: Pt[] }
export interface Perspective { on: boolean; locked?: boolean; vpL: Pt; vpR: Pt; horizon: number; o: Pt; h: number; wl: number; wr: number; cells: number; plane: 'left' | 'right' | 'ground' | 'none' }
export interface ColorSample { x: number; y: number }
export interface Doc {
  id: Id; name: string; w: number; h: number; dpi: number; mode: 'rgb' | 'gray'; layers: Layer[];
  boards: Artboard[]; channels: Channel[]; paths: SavedPath[];
  guides: { v: number[]; h: number[]; locked?: boolean };
  slices: Slice[]; notes: Note[]; counts: CountGroup[]; samples: ColorSample[];
  ruler: { a: Pt; b: Pt; c?: Pt } | null; persp: Perspective | null;
  symbols: SymbolDef[]; format?: string; raw?: boolean;
}

/** Selected anchors, keyed by node id; each entry lists "sub:index". */
export interface VSel { nodes: Id[]; pts: Record<Id, string[]> }
/** One undoable state. */
export interface State { doc: Doc; sel: Tiled | null; active: Id[]; vsel: VSel; target: 'pixels' | 'mask' | 'vmask' | 'filter' | Id }
