/**
 * Reads a floor plan drawing (DXF) for the quote generator's layout option:
 * - the drawing itself as simplified polylines in metres, so the browser can draw it and the user can mark devices on it;
 * - rooms: closed polylines with a text label inside, with their area in m² and a room type guessed from the label;
 * - symbols: blocks inserted many times (device symbols on a consultant's drawing), with their positions, so each can be
 *   mapped to a device and counted.
 * Blocks are drawn expanded (one transform per level, three levels deep). Text is kept for the room labels only.
 */
import DxfParser from 'dxf-parser';
import { badRequest } from '../lib/http';

type P = { x: number; y: number };
type Ent = any; // dxf-parser's entity types are a union that does not narrow well

export type DxfRoom = { label: string; type: string | null; areaSqm: number; centroid: P; polygon: P[] };
export type DxfSymbol = { block: string; count: number; layer: string; positions: P[] };
export type DxfLayout = {
  units: string;
  /** metres per drawing unit, from $INSUNITS (or guessed from the drawing's size) */
  scale: number;
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
  /** polylines in metres (y up, as in the drawing) */
  paths: P[][];
  labels: { text: string; x: number; y: number; h: number }[];
  rooms: DxfRoom[];
  symbols: DxfSymbol[];
  warnings: string[];
};

const UNIT: Record<number, [string, number]> = {
  1: ['inches', 0.0254], 2: ['feet', 0.3048], 4: ['millimetres', 0.001], 5: ['centimetres', 0.01], 6: ['metres', 1], 14: ['decimetres', 0.1],
};

/** Room type from a label such as "MASTER BEDROOM", "TOILET-2", "CONF. ROOM". */
const ROOM_WORDS: [string, RegExp][] = [
  ['TOILET', /toilet|\bwc\b|bath|powder|washroom|\bt\s*&\s*b\b|lavatory/i],
  ['BEDROOM', /bed\s*room|\bbed\b|bedrm|\bmbr\b|\bbr\b|master|guest\s*room(?!.*hotel)|kids/i],
  ['KITCHEN', /kitchen|\bktchn\b|\bkit\b/i],
  ['DINING', /dining/i],
  ['LIVING', /living|drawing|lounge|family|\bhall\b|sitting/i],
  ['STUDY', /study|library|\bden\b/i],
  ['THEATRE', /theatre|theater|cinema|media\s*room/i],
  ['GYM', /gym|spa|fitness|yoga|steam|sauna/i],
  ['STAFF', /staff|servant|maid|driver|security\s*cabin|guard/i],
  ['STORE', /store|utility|laundry|wash\s*area|janitor|\bjan\b|dress|wardrobe|closet/i],
  ['LIFT_LOBBY', /lift\s*lobby|elevator\s*lobby/i],
  ['LOBBY', /lobby|reception|foyer|entrance|waiting/i],
  ['CORRIDOR', /corridor|passage|lobby\s*area|walkway/i],
  ['STAIR', /stair|staircase/i],
  ['CONFERENCE', /conference|board\s*room|boardroom|training/i],
  ['MEETING', /meeting|discussion|huddle/i],
  ['CABIN', /cabin|\bmd\b|\bceo\b|director|manager|chamber/i],
  ['OFFICE', /office|workstation|work\s*area|open\s*plan|\bodc\b/i],
  ['PANTRY', /pantry|cafeteria|cafe|canteen|break\s*out/i],
  ['SERVER', /server|\bhub\b|\bit\s*room|\bidf\b|\bmdf\b|\bbms\s*room|telecom|comms/i],
  ['UPS', /\bups\b|battery/i],
  ['ELECTRICAL', /electrical|\belec\b|\blt\b|\bht\b|panel\s*room|\bdb\s*room|meter\s*room/i],
  ['PLANT', /plant|ahu|pump|\bdg\b|chiller|hvac|mechanical/i],
  ['PARKING', /parking|car\s*park|basement\s*park/i],
  ['OUTDOOR', /terrace|garden|lawn|balcony|deck|pool|court\s*yard|courtyard|porch|sit\s*out|sit-out|drive\s*way|landscape|open\s*to\s*sky|\bots\b/i],
  ['RESTAURANT', /restaurant|bar\b|dining\s*hall/i],
  ['BANQUET', /banquet|ballroom|multi\s*purpose/i],
  ['PATIENT_ROOM', /patient/i], ['WARD', /\bward\b/i], ['ICU', /\bicu\b|\bccu\b|\bnicu\b/i], ['OT', /\bot\b|operation\s*theatre/i],
  ['NURSE_STATION', /nurse/i], ['RETAIL', /retail|shop|showroom/i], ['DATA_HALL', /data\s*hall|white\s*space/i],
];
export const guessRoomType = (label: string) => ROOM_WORDS.find(([, re]) => re.test(label))?.[0] ?? null;

/** Size written under or beside a room name: 12'0" x 14'6", 3.6 x 4.2, 3600x4200, 15.5 SQM, 180 sq ft. Returns m², or null. */
export function areaFromText(t: string): number | null {
  const s = t.replace(/[’′]/g, "'").replace(/[”″]/g, '"');
  let m = s.match(/(\d+(?:\.\d+)?)\s*(?:sq\.?\s*m(?:tr|eter|etre)?s?\b|sqm\b|m2\b|m²)/i);
  if (m) return Number(m[1]);
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:sq\.?\s*f(?:ee)?t|sft\b|sqft\b)/i);
  if (m) return Math.round(Number(m[1]) * 0.0929 * 10) / 10;
  m = s.match(/(\d+)\s*'\s*-?\s*(?:(\d+(?:\.\d+)?)\s*"?)?\s*[xX×*]\s*(\d+)\s*'\s*-?\s*(?:(\d+(?:\.\d+)?)\s*"?)?/);
  if (m) {
    const ft = (f: string, i?: string) => Number(f) + (i ? Number(i) / 12 : 0);
    return Math.round(ft(m[1], m[2]) * ft(m[3], m[4]) * 0.0929 * 10) / 10;
  }
  m = s.match(/(\d+(?:\.\d+)?)\s*(mm|m)?\s*[xX×*]\s*(\d+(?:\.\d+)?)\s*(mm|m)?/);
  if (m) {
    const a = Number(m[1]), b = Number(m[3]), unit = (m[2] || m[4] || '').toLowerCase();
    if (!a || !b) return null;
    if (unit === 'mm' || (a > 100 && b > 100)) return Math.round((a * b) / 1e5) / 10;
    if (unit === 'm' || m[1].includes('.') || m[3].includes('.') || (a <= 8 && b <= 8)) return Math.round(a * b * 10) / 10;
    if (a <= 60 && b <= 60) return Math.round(a * b * 0.0929 * 10) / 10; // whole numbers like 12 x 14 on a plan are feet
  }
  return null;
}

const NOT_A_ROOM = /\b(plan|section|elevation|detail|notes?|legend|scale|drawing|title|revision|client|project|architect|consultant|sheet|key\s*map|layout|north|door|window|wall|column|beam|slab|level|ffl|sill|lintel|shaft)\b/i;

/**
 * Rooms from the words on a drawing (a PDF page, or a DXF with no room outlines): every name that reads like a room,
 * with a size taken from the same text or from text just below or beside it. x and y are in the drawing's own units
 * (y grows downwards); near is how close a size must be to its name, in those units.
 */
export function roomsFromText(items: { text: string; x: number; y: number }[], near: number): { label: string; type: string; areaSqm: number | null; x: number; y: number }[] {
  const out: { label: string; type: string; areaSqm: number | null; x: number; y: number }[] = [];
  for (const it of items) {
    const t = it.text.trim();
    if (t.length < 2 || t.length > 40 || NOT_A_ROOM.test(t)) continue;
    const type = guessRoomType(t.replace(/\d.*$/, '').trim() || t);
    if (!type) continue;
    let area = areaFromText(t);
    if (area == null) {
      const close = items.filter((o) => o !== it && Math.abs(o.x - it.x) < near * 2.5 && o.y - it.y > -near * 0.3 && o.y - it.y < near * 1.6)
        .sort((a, b) => Math.hypot(a.x - it.x, a.y - it.y) - Math.hypot(b.x - it.x, b.y - it.y));
      for (const o of close) { const a = areaFromText(o.text); if (a != null) { area = a; break; } }
    }
    out.push({ label: t.replace(/\s+/g, ' '), type, areaSqm: area != null && area > 0.5 && area < 20000 ? area : null, x: it.x, y: it.y });
  }
  return out;
}

const cleanText = (t: string) => t
  .replace(/\\P/g, ' ').replace(/\\[A-Za-z][^;\\]*;/g, '').replace(/[{}]/g, '').replace(/%%[cdp]/gi, '').replace(/\s+/g, ' ').trim();

function arcPoints(c: P, r: number, a0: number, a1: number, n?: number): P[] {
  let sweep = a1 - a0;
  if (sweep <= 0) sweep += Math.PI * 2;
  const steps = n ?? Math.max(4, Math.min(48, Math.ceil(sweep / (Math.PI / 16))));
  return Array.from({ length: steps + 1 }, (_, i) => ({ x: c.x + r * Math.cos(a0 + (sweep * i) / steps), y: c.y + r * Math.sin(a0 + (sweep * i) / steps) }));
}

/** Points along a polyline with bulges (arcs between vertices). */
function bulgePath(vs: { x: number; y: number; bulge?: number }[], closed: boolean): P[] {
  const out: P[] = [];
  const n = vs.length;
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = vs[i], b = vs[(i + 1) % n];
    out.push({ x: a.x, y: a.y });
    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) > 1e-6) {
      const theta = 4 * Math.atan(bulge), chord = Math.hypot(b.x - a.x, b.y - a.y);
      if (chord > 0) {
        const r = chord / (2 * Math.sin(theta / 2));
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, d = Math.sqrt(Math.max(0, r * r - (chord / 2) ** 2));
        const ux = -(b.y - a.y) / chord, uy = (b.x - a.x) / chord, sgn = (bulge > 0 ? 1 : -1) * (Math.abs(theta) > Math.PI ? -1 : 1);
        const c = { x: mx + ux * d * sgn, y: my + uy * d * sgn };
        const a0 = Math.atan2(a.y - c.y, a.x - c.x);
        const pts = Array.from({ length: 8 }, (_, k) => ({ x: c.x + Math.abs(r) * Math.cos(a0 + (theta * (k + 1)) / 9), y: c.y + Math.abs(r) * Math.sin(a0 + (theta * (k + 1)) / 9) }));
        out.push(...pts);
      }
    }
  }
  out.push(closed ? { x: vs[0].x, y: vs[0].y } : { x: vs[n - 1].x, y: vs[n - 1].y });
  return out;
}

const area = (pts: P[]) => Math.abs(pts.reduce((s, p, i) => { const q = pts[(i + 1) % pts.length]; return s + p.x * q.y - q.x * p.y; }, 0)) / 2;
const centroid = (pts: P[]) => ({ x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length });
function inside(p: P, poly: P[]) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

type M = [number, number, number, number, number, number]; // affine [a b c d e f]: x' = a x + c y + e, y' = b x + d y + f
const apply = (m: M, p: P): P => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] });
const mul = (m: M, n: M): M => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const I: M = [1, 0, 0, 1, 0, 0];

export function parseDxfLayout(text: string): DxfLayout {
  let dxf: any;
  try { dxf = new DxfParser().parseSync(text); } catch (e) { throw badRequest(`This DXF could not be read (${(e as Error).message}). Save it as an ASCII DXF (AutoCAD 2000 or later) and try again.`); }
  if (!dxf?.entities?.length) throw badRequest('The DXF has no drawing in model space');
  const warnings: string[] = [];
  const hidden = new Set(Object.values<any>(dxf.tables?.layer?.layers ?? {}).filter((l) => l.visible === false || l.frozen).map((l) => l.name));
  const blocks: Record<string, any> = dxf.blocks ?? {};

  const paths: P[][] = [];
  const labels: { text: string; x: number; y: number; h: number }[] = [];
  const closed: { pts: P[]; layer: string }[] = [];
  const inserts: { block: string; layer: string; at: P }[] = [];
  let budget = 150_000; // points kept for drawing

  const walk = (ents: Ent[], m: M, depth: number, top: boolean) => {
    for (const e of ents) {
      if (e.inPaperSpace || hidden.has(e.layer)) continue;
      const push = (pts: P[]) => { if (budget > 0 && pts.length > 1) { paths.push(pts.map((p) => apply(m, p))); budget -= pts.length; } };
      switch (e.type) {
        case 'LINE': if (e.vertices?.length === 2) push(e.vertices); break;
        case 'LWPOLYLINE': case 'POLYLINE': {
          const vs = (e.vertices ?? []).filter((v: any) => Number.isFinite(v.x) && Number.isFinite(v.y));
          if (vs.length < 2) break;
          const isClosed = !!e.shape || (vs.length > 3 && Math.hypot(vs[0].x - vs[vs.length - 1].x, vs[0].y - vs[vs.length - 1].y) < 1e-6);
          const pts = bulgePath(vs, isClosed);
          push(pts);
          if (isClosed && top) closed.push({ pts: pts.map((p) => apply(m, p)), layer: e.layer });
          break;
        }
        case 'CIRCLE': push(arcPoints(e.center, e.radius, 0, Math.PI * 2, 24)); break;
        case 'ARC': push(arcPoints(e.center, e.radius, e.startAngle, e.endAngle)); break;
        case 'TEXT': case 'MTEXT': {
          const t = cleanText(String(e.text ?? ''));
          const at = e.type === 'TEXT' ? e.startPoint : e.position;
          if (t && at) { const p = apply(m, at); labels.push({ text: t.slice(0, 80), x: p.x, y: p.y, h: Math.abs((e.textHeight ?? e.height ?? 1) * Math.hypot(m[0], m[1])) }); }
          break;
        }
        case 'INSERT': {
          const b = blocks[e.name];
          const at = apply(m, e.position ?? { x: 0, y: 0, z: 0 });
          if (top) inserts.push({ block: e.name, layer: e.layer, at });
          if (!b?.entities?.length || depth >= 3) break;
          const rot = ((e.rotation ?? 0) * Math.PI) / 180, sx = e.xScale ?? 1, sy = e.yScale ?? 1;
          const base = b.position ?? { x: 0, y: 0 };
          const local: M = mul([Math.cos(rot) * sx, Math.sin(rot) * sx, -Math.sin(rot) * sy, Math.cos(rot) * sy, e.position?.x ?? 0, e.position?.y ?? 0], [1, 0, 0, 1, -base.x, -base.y]);
          walk(b.entities, mul(m, local), depth + 1, false);
          break;
        }
        default: break;
      }
    }
  };
  walk(dxf.entities, I, 0, true);
  if (budget <= 0) warnings.push('The drawing is very detailed; some of it is left out of the preview.');

  // units → metres
  const ins = Number(dxf.header?.$INSUNITS ?? 0);
  const all = paths.flat();
  if (!all.length) throw badRequest('No lines were found in the DXF');
  // extents from the middle 99% of points, so a stray far-off entity does not shrink the plan
  const xs = all.map((p) => p.x).sort((a, b) => a - b), ys = all.map((p) => p.y).sort((a, b) => a - b);
  const q = (arr: number[], f: number) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(f * (arr.length - 1))))];
  const raw = { minX: q(xs, 0.005), maxX: q(xs, 0.995), minY: q(ys, 0.005), maxY: q(ys, 0.995) };
  let [units, scale] = UNIT[ins] ?? ['', 0];
  if (!scale) {
    // no units set: a plan is usually 5 m–300 m across, so pick the unit that puts it there
    const span = Math.max(raw.maxX - raw.minX, raw.maxY - raw.minY);
    [units, scale] = span > 2000 ? ['millimetres (assumed)', 0.001] : span > 300 ? ['centimetres (assumed)', 0.01] : ['metres (assumed)', 1];
    warnings.push(`The DXF does not say its units; read as ${units.replace(' (assumed)', '')}. Check the room areas.`);
  }
  const s = (p: P) => ({ x: p.x * scale, y: p.y * scale });
  const pad = 0.02 * Math.max(raw.maxX - raw.minX, raw.maxY - raw.minY);
  const bbox = { minX: (raw.minX - pad) * scale, minY: (raw.minY - pad) * scale, maxX: (raw.maxX + pad) * scale, maxY: (raw.maxY + pad) * scale };
  const inBox = (p: P) => p.x >= bbox.minX && p.x <= bbox.maxX && p.y >= bbox.minY && p.y <= bbox.maxY;

  const mPaths = paths.map((pts) => pts.map(s)).filter((pts) => pts.some(inBox))
    .map((pts) => pts.map((p) => ({ x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 })));
  const mLabels = labels.map((l) => ({ ...l, x: l.x * scale, y: l.y * scale, h: l.h * scale })).filter(inBox);

  // rooms: the smallest closed outline around each label that reads like a room
  const polys = closed.map((c) => ({ pts: c.pts.map(s), a: area(c.pts) * scale * scale })).filter((c) => c.a >= 1.5 && c.a <= 20000).sort((a, b) => a.a - b.a);
  const rooms: DxfRoom[] = [];
  const used = new Set<number>();
  for (const l of mLabels) {
    if (!/[a-z]/i.test(l.text) || l.text.length > 40 || /^\d+(\.\d+)?\s*(sq|m|mm|x)/i.test(l.text)) continue;
    const i = polys.findIndex((pl, k) => !used.has(k) && inside(l, pl.pts));
    if (i < 0) continue;
    used.add(i);
    rooms.push({ label: l.text, type: guessRoomType(l.text), areaSqm: Math.round(polys[i].a * 10) / 10, centroid: centroid(polys[i].pts), polygon: polys[i].pts });
  }
  if (!rooms.length) {
    // no room outlines: fall back to the room names written on the plan (and any size written with them)
    const h = mLabels.length ? mLabels.reduce((a, l) => a + l.h, 0) / mLabels.length : 0.3;
    for (const r of roomsFromText(mLabels.map((l) => ({ text: l.text, x: l.x, y: -l.y })), Math.max(h * 3, 0.3))) {
      const l = mLabels.find((x) => x.text === r.label)!;
      rooms.push({ label: r.label, type: r.type, areaSqm: r.areaSqm ?? 0, centroid: { x: l.x, y: l.y }, polygon: [] });
    }
  }
  if (!rooms.length) warnings.push('No rooms were found on the plan. Add the rooms by hand, or mark devices on the drawing.');

  // symbols: blocks placed several times inside the plan (doors and furniture included; the user picks which are devices)
  const groups = new Map<string, DxfSymbol>();
  for (const it of inserts) {
    const at = s(it.at);
    if (!inBox(at)) continue;
    const g = groups.get(it.block) ?? { block: it.block, count: 0, layer: it.layer, positions: [] };
    g.count++; g.positions.push(at);
    groups.set(it.block, g);
  }
  const symbols = [...groups.values()].filter((g) => g.count >= 2 && !/^\*/.test(g.block)).sort((a, b) => b.count - a.count).slice(0, 60);

  return { units, scale, bbox, paths: mPaths, labels: mLabels.slice(0, 3000), rooms, symbols, warnings };
}
