/** Things drawn over the picture whatever the tool: guides, slices, notes, markers, selected artwork, artboard names. */
import { corners, grow, matMul, matPt, type Pt } from '../engine/geom';
import { ed } from '../model/editor';
import { findNodes, outlineOf } from '../model/vops';
import type { Ov } from '../tools/api';
import type { Viewport } from './viewport';

export const LAYER_COLORS = ['#4a90ff', '#ff4a4a', '#3fd45a', '#a26bff', '#ff9d2e', '#18c7c7', '#ff4fc3', '#b9a02c'];
/** Outline colour of a vector layer. */
export function layerColor(id: string): string { const d = ed.doc; let i = 0, r = 0; const v = (ls: typeof d.layers) => { for (const l of ls) { if (l.id === id) r = i; i++; if (l.kind === 'group') v(l.kids); } }; v(d.layers); const l = d.layers.find((q) => q.id === id); return (l?.kind === 'vector' && l.color) || LAYER_COLORS[r % LAYER_COLORS.length]; }

export function drawExtras(g: Ov, v: Viewport): void {
  const { doc, vsel, target } = ed.s, p = ed.prefs, { c, tok } = g, vec = ed.ws === 'vector';
  if (vec) {
    c.font = '11px Tahoma, Verdana, sans-serif'; c.textBaseline = 'bottom'; c.textAlign = 'left';
    doc.boards.forEach((b, i) => { const q = g.at(b); c.fillStyle = tok('--desk-ink'); c.fillText(`${String(i + 1).padStart(2, '0')} - ${b.name}`, q.x, q.y - 4); });
  }
  if (!p.extras) return;
  if (p.guides) {
    const V = v.visible(), s = { stroke: tok('--ov-guide') }, line = (a: Pt, b: Pt) => { const q = g.at(a), r = g.at(b); c.beginPath(); c.moveTo(Math.round(q.x) + 0.5, Math.round(q.y) + 0.5); c.lineTo(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5); c.strokeStyle = s.stroke; c.lineWidth = 1; c.stroke(); };
    for (const x of doc.guides.v) line({ x, y: V.y }, { x, y: V.y + V.h });
    for (const y of doc.guides.h) line({ x: V.x, y }, { x: V.x + V.w, y });
  }
  if (doc.persp?.on) perspGrid(g);
  if (ed.tool === 'slice' || ed.tool === 'sliceSelect') doc.slices.forEach((s, i) => { g.rect(s.r, { stroke: tok('--ov-slice') }); const q = g.at(s.r); c.fillStyle = tok('--ov-slice'); c.fillRect(q.x, q.y, 18, 12); c.fillStyle = '#fff'; c.font = '9px Tahoma, sans-serif'; c.textBaseline = 'middle'; c.textAlign = 'center'; c.fillText(String(i + 1).padStart(2, '0'), q.x + 9, q.y + 6.5); });
  for (const n of doc.notes) { const q = g.at(n); c.fillStyle = n.color; c.strokeStyle = tok('--ov-dark'); c.lineWidth = 1; c.beginPath(); c.moveTo(q.x - 7.5, q.y - 8.5); c.lineTo(q.x + 3.5, q.y - 8.5); c.lineTo(q.x + 7.5, q.y - 4.5); c.lineTo(q.x + 7.5, q.y + 7.5); c.lineTo(q.x - 7.5, q.y + 7.5); c.closePath(); c.fill(); c.stroke(); c.beginPath(); for (const y of [-3.5, -0.5, 2.5]) { c.moveTo(q.x - 4.5, q.y + y); c.lineTo(q.x + 4.5, q.y + y); } c.stroke(); }
  for (const k of doc.counts) k.pts.forEach((q, i) => { const w = g.at(q); c.fillStyle = k.color; c.beginPath(); c.arc(w.x, w.y, 3, 0, 7); c.fill(); c.strokeStyle = '#fff'; c.lineWidth = 1; c.stroke(); c.font = 'bold 12px Tahoma, sans-serif'; c.textBaseline = 'bottom'; c.textAlign = 'left'; c.lineWidth = 3; c.strokeText(String(i + 1), w.x + 4, w.y - 1); c.fillText(String(i + 1), w.x + 4, w.y - 1); });
  doc.samples.forEach((s, i) => { const q = g.at({ x: s.x + 0.5, y: s.y + 0.5 }); g.duo(() => { c.arc(q.x, q.y, 6, 0, 7); c.moveTo(q.x - 10, q.y); c.lineTo(q.x - 3, q.y); c.moveTo(q.x + 3, q.y); c.lineTo(q.x + 10, q.y); c.moveTo(q.x, q.y - 10); c.lineTo(q.x, q.y - 3); c.moveTo(q.x, q.y + 3); c.lineTo(q.x, q.y + 10); }); c.font = 'bold 10px Tahoma, sans-serif'; c.textBaseline = 'top'; c.textAlign = 'left'; c.lineWidth = 3; c.strokeStyle = '#fff'; c.strokeText(String(i + 1), q.x + 8, q.y + 4); c.fillStyle = '#000'; c.fillText(String(i + 1), q.x + 8, q.y + 4); });
  if (doc.ruler) { const { a, b, c: e } = doc.ruler; g.line(a, b, { stroke: tok('--ov-dark'), w: 3 }); g.line(a, b, { stroke: tok('--ov-light') }); if (e) { g.line(a, e, { stroke: tok('--ov-dark'), w: 3 }); g.line(a, e, { stroke: tok('--ov-light') }); } for (const q of [a, b, e]) if (q) { const w = g.at(q); g.duo(() => { c.moveTo(w.x - 5, w.y); c.lineTo(w.x + 5, w.y); c.moveTo(w.x, w.y - 5); c.lineTo(w.x, w.y + 5); }); } }
  if (p.edges && vsel.nodes.length && (vec || ed.tool === 'pathSelect' || ed.tool === 'directPath')) {
    for (const f of findNodes(doc, vsel.nodes)) g.subs(outlineOf(f.node, doc), { stroke: layerColor(f.layer.id) });
  }
  if (!vec && ed.path) { const s = doc.paths.find((q) => q.id === ed.path); if (s) g.subs(s.subs, { stroke: tok('--ov-path') }); }
  if (!vec && target === 'vmask') { const l = ed.layer; if (l?.vmask) g.subs(l.vmask.subs, { stroke: tok('--ov-path') }); }
}
/** Two-point perspective grid with its three planes. */
function perspGrid(g: Ov): void {
  const p = ed.doc.persp!, { tok } = g, n = p.cells, to = (vp: Pt, a: Pt, t: number): Pt => ({ x: a.x + (vp.x - a.x) * t, y: a.y + (vp.y - a.y) * t }), top = { x: p.o.x, y: p.o.y - p.h }, at = (v: number) => v / (v + 1.6);
  const plane = (vp: Pt, w: number, col: string) => { for (let i = 0; i <= n; i++) { const t = at((i / n) * w) , a = to(vp, p.o, t), b = to(vp, top, t); g.line(a, b, { stroke: col }); } const e = at(w); for (let i = 0; i <= n; i++) { const a = { x: p.o.x, y: p.o.y - (p.h * i) / n }; g.line(a, to(vp, a, e), { stroke: col }); } };
  plane(p.vpL, p.wl, tok('--persp-left')); plane(p.vpR, p.wr, tok('--persp-right'));
  const L = at(p.wl), R = at(p.wr);
  for (let i = 0; i <= n; i++) { const a = to(p.vpL, p.o, at((i / n) * p.wl)), b = to(p.vpR, p.o, at((i / n) * p.wr)); void L; void R; g.line(a, to(p.vpR, a, R), { stroke: tok('--persp-ground') }); g.line(b, to(p.vpL, b, L), { stroke: tok('--persp-ground') }); }
  g.line({ x: Math.min(p.vpL.x, p.vpR.x) - 200, y: p.horizon }, { x: Math.max(p.vpL.x, p.vpR.x) + 200, y: p.horizon }, { stroke: tok('--ov-guide') });
  for (const q of [p.vpL, p.vpR, p.o, top]) g.dot(q, 3.5, {}, 'di');
}
export { corners, grow, matMul, matPt };
