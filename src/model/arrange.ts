/** Aligning and ordering vector artwork. */
import { matT, union, type Rect } from '../engine/geom';
import { alignBoxes, type AlignHow, type AlignTo } from './layers';
import { canvasRect, mapLayer } from './doc';
import { ed } from './editor';
import type { Id, VNode, VectorLayer } from './types';
import { findNodes, mapNodes, transformNode } from './vops';
import { nodeBounds } from '../engine/vdraw';

/** Object that others line up with, set by clicking a selected object again. */
export const key = { id: null as Id | null };
export function alignNodes(how: AlignHow, to: AlignTo): void {
  const f = findNodes(ed.doc, ed.s.vsel.nodes), bs = f.map((q) => nodeBounds(q.node, ed.doc.symbols)!); if (!f.length) { ed.say('Select artwork to align.', 'warn'); return; }
  const k = f.findIndex((q) => q.node.id === key.id), c = bs[0], board = ed.doc.boards.find((b) => c.x + c.w / 2 >= b.x && c.x + c.w / 2 <= b.x + b.w && c.y + c.h / 2 >= b.y && c.y + c.h / 2 <= b.y + b.h) ?? canvasRect(ed.doc);
  const area: Rect = k >= 0 ? bs[k] : to === 'canvas' || f.length === 1 ? board : bs.reduce<Rect | null>((a, b) => union(a, b), null)!; if (how[0] === 'd' && f.length < 3) { ed.say('Select three or more objects to distribute.', 'warn'); return; }
  const o = alignBoxes(bs, how, area, k); let doc = ed.doc; f.forEach((q, i) => { if (o[i].x || o[i].y) doc = mapNodes(doc, [q.node.id], (n) => transformNode(n, matT(o[i].x, o[i].y))); }); ed.commit(how[0] === 'd' ? 'Distribute' : 'Align', { doc });
}
/** Change stacking inside each layer. */
export function arrangeNodes(where: 'front' | 'forward' | 'backward' | 'back'): void {
  const ids = new Set(ed.s.vsel.nodes); if (!ids.size) return;
  const sort = (l: readonly VNode[]): VNode[] => {
    const mine = l.filter((n) => ids.has(n.id)), deep = l.map((n) => (!ids.has(n.id) && n.t === 'group' ? { ...n, kids: sort(n.kids) } : n));
    if (!mine.length) return deep;
    const rest = deep.filter((n) => !ids.has(n.id)), i = where === 'backward' ? l.indexOf(mine[0]) : l.indexOf(mine[mine.length - 1]), below = l.slice(0, i).filter((n) => !ids.has(n.id)).length, at = where === 'front' ? rest.length : where === 'back' ? 0 : where === 'forward' ? Math.min(rest.length, below + 1) : Math.max(0, below - 1);
    return [...rest.slice(0, at), ...mine, ...rest.slice(at)];
  };
  let doc = ed.doc; for (const f of findNodes(doc, [...ids])) doc = mapLayer(doc, f.layer.id, (l) => ({ ...(l as VectorLayer), items: sort((l as VectorLayer).items) }));
  ed.commit({ front: 'Bring to Front', forward: 'Bring Forward', backward: 'Send Backward', back: 'Send to Back' }[where], { doc });
}
