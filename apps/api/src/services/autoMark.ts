/**
 * Places devices on a floor's drawing automatically, from the rooms found on it and the quantity rules:
 * - device symbols already on the drawing (a consultant's CCTV, detector or speaker blocks) are used where they are;
 * - otherwise each room gets the devices its rules give it (per room, or per m² of the room), spread evenly inside it;
 * - devices counted on the floor as a whole (per m² of floor) are shared out between the rooms they apply to, by area;
 * - devices counted per entry or per floor go to the entrance room (lobby, foyer, living) or, failing that, the largest room.
 * The marks then stand for the floor's count of each device, so the total matches what the rules give for those rooms.
 * Accessories and devices that follow other devices (cable, NVR, outlets per camera …) are left to the rules.
 * Positions run 0–1 across and down the drawing image.
 */
import type { TakeoffFloor, TakeoffMark } from '../db/schema';
import { countTakeoff, keptOutOf, ROOM_AREA, type Rule } from './estimation';

type P = { x: number; y: number };
export type AutoRoom = { label: string; type: string; areaSqm: number | null; at: P; polygon?: P[] | null };
export type AutoSymbol = { block: string; layer: string; positions: P[] };

/** Device symbols recognised by their block or layer name. */
const SYMBOL_WORDS: [RegExp, string, string][] = [
  [/bullet|\bbc\b|outdoor[\s_-]*cam/i, 'CCTV', 'IP bullet camera'],
  [/cctv|camera|\bcam\b|dome|\bdc\b|ptz/i, 'CCTV', 'IP dome camera'],
  [/smoke|\bsd\b|\bosd\b|\bpsd\b/i, 'FA', 'Addressable smoke detector'],
  [/heat|\bhd\b|\brhd\b/i, 'FA', 'Addressable heat detector'],
  [/\bmcp\b|call[\s_-]*point|break[\s_-]*glass/i, 'FA', 'Manual call point'],
  [/sounder|hooter|strobe|\bhs\b/i, 'FA', 'Sounder with strobe'],
  [/horn/i, 'PA', 'Horn speaker 15W'],
  [/speaker|\bspk\b|\bcs\b/i, 'PA', 'Ceiling speaker 6W'],
  [/outdoor[\s_-]*(ap|wap|wifi)/i, 'NET', 'Outdoor wireless access point'],
  [/\bwap\b|\bap\b|wi-?fi|access[\s_-]*point/i, 'NET', 'Indoor wireless access point'],
  [/card[\s_-]*reader|\bcr\b|\brdr\b|reader/i, 'ACS', 'Card reader'],
  [/sprink|\bspr\b/i, 'FF', 'Sprinkler, light hazard'],
  [/\bphone\b|\btel\b|\bip[\s_-]*ph/i, 'TEL', 'IP phone'],
  [/keypad/i, 'LC', 'Lighting keypad'],
  [/occupancy|\bpir\b|motion/i, 'LC', 'Occupancy sensor'],
];
const ENTRY_ROOMS = ['LOBBY', 'LIFT_LOBBY', 'CORRIDOR', 'LIVING', 'OFFICE'];
const ck = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const up = (n: number) => Math.ceil(n - 1e-9);
const r4 = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000;

function inside(p: P, poly: P[]) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

/** n points spread evenly over a room: a grid over its outline (or a box around its label), kept inside the outline. */
function spread(room: AutoRoom, n: number, aspect: number, others: P[]): P[] {
  if (n <= 0) return [];
  // work in units where x and y have the same scale
  const U = (p: P) => ({ x: p.x * aspect, y: p.y });
  const poly = room.polygon && room.polygon.length >= 3 ? room.polygon.map(U) : null;
  let box: { x0: number; y0: number; x1: number; y1: number };
  if (poly) {
    const xs = poly.map((p) => p.x), ys = poly.map((p) => p.y);
    box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  } else {
    // no outline (a PDF): a square around the room's name, half way to the next room's name
    const at = U(room.at);
    const d = Math.min(...others.map(U).map((o) => Math.hypot(o.x - at.x, o.y - at.y)).filter((v) => v > 1e-6), 0.2);
    const h = Math.max(0.015, Math.min(0.09, d * 0.42));
    box = { x0: at.x - h, y0: at.y - h, x1: at.x + h, y1: at.y + h };
  }
  const w = Math.max(1e-6, box.x1 - box.x0), h = Math.max(1e-6, box.y1 - box.y0);
  let pts: P[] = [];
  for (let extra = 0; extra < 6 && pts.length < n; extra++) {
    const m = n + extra * Math.max(2, n);
    const cols = Math.max(1, Math.round(Math.sqrt((m * w) / h))), rows = Math.max(1, Math.ceil(m / cols));
    const inset = 0.12;
    pts = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const p = { x: box.x0 + w * (inset + ((1 - 2 * inset) * (c + 0.5)) / cols), y: box.y0 + h * (inset + ((1 - 2 * inset) * (r + 0.5)) / rows) };
      if (!poly || inside(p, poly)) pts.push(p);
    }
  }
  if (pts.length < n) {
    // an odd outline: fall back to points around its middle
    const c = poly ? { x: poly.reduce((s, p) => s + p.x, 0) / poly.length, y: poly.reduce((s, p) => s + p.y, 0) / poly.length } : U(room.at);
    const rad = Math.min(w, h) * 0.25;
    while (pts.length < n) { const a = pts.length * 2.4; pts.push({ x: c.x + rad * Math.cos(a) * 0.5, y: c.y + rad * Math.sin(a) * 0.5 }); }
  }
  // pick n of the candidates, evenly through the grid
  const pick = pts.length === n ? pts : Array.from({ length: n }, (_, i) => pts[Math.floor(((i + 0.5) * pts.length) / n)]);
  return pick.map((p) => ({ x: r4(p.x / aspect), y: r4(p.y) }));
}

export function autoMark(p: {
  rooms: AutoRoom[]; symbols: AutoSymbol[]; entries: number; systems: string[]; projectType: string; standard: string;
  roomAreas?: Record<string, number>; aspect: number;
}, allRules: Rule[]) {
  const rules = allRules.filter((r) => r.active && p.systems.includes(r.system) && (!r.projectTypes.length || r.projectTypes.includes(p.projectType)) && (!r.standards.length || r.standards.includes(p.standard)));
  const ruleComps = new Map<string, string>(); // ck → name as the rules write it
  for (const r of rules) if (!ruleComps.has(`${r.system}|${ck(r.component)}`)) ruleComps.set(`${r.system}|${ck(r.component)}`, r.component);
  const marks: TakeoffMark[] = [];

  // 1. device symbols already drawn
  const fromSymbols: { block: string; system: string; component: string; count: number }[] = [];
  const bySymbol = new Set<string>();
  for (const s of p.symbols) {
    const hit = SYMBOL_WORDS.find(([re]) => re.test(s.block) || re.test(s.layer));
    if (!hit || !p.systems.includes(hit[1]) || !s.positions.length) continue;
    const [, system, comp] = hit;
    const component = ruleComps.get(`${system}|${ck(comp)}`) ?? comp;
    for (const at of s.positions) marks.push({ x: r4(at.x), y: r4(at.y), system, component });
    bySymbol.add(`${system}|${ck(component)}`);
    fromSymbols.push({ block: s.block, system, component, count: s.positions.length });
  }

  // 2. the rest from the rules, room by room
  const rooms = p.rooms.filter((r) => r.type);
  const area = (r: AutoRoom) => (r.areaSqm && r.areaSqm > 0 ? r.areaSqm : p.roomAreas?.[r.type] ?? ROOM_AREA.get(r.type) ?? 20);
  const floor: TakeoffFloor = { name: 'F', entries: p.entries, rooms: rooms.map((r) => ({ type: r.type, count: 1, areaSqm: r.areaSqm })) };
  const totals = countTakeoff({ floors: [floor], systems: p.systems, projectType: p.projectType, standard: p.standard, roomAreas: p.roomAreas }, rules);
  const follows = new Set(rules.filter((r) => r.basis === 'COMPONENT').map((r) => `${r.system}|${ck(r.component)}`));
  const perRoom: { system: string; component: string }[][] = rooms.map(() => []);
  const left: string[] = [];
  const largest = rooms.length ? rooms.reduce((b, r, i) => (area(r) > area(rooms[b]) ? i : b), 0) : -1;
  const entryRooms = rooms.map((r, i) => [r, i] as const).filter(([r]) => ENTRY_ROOMS.includes(r.type)).sort(([a], [b]) => ENTRY_ROOMS.indexOf(a.type) - ENTRY_ROOMS.indexOf(b.type)).map(([, i]) => i);

  for (const line of totals) {
    const k = `${line.system}|${ck(line.component)}`;
    const total = line.breakup.F ?? 0;
    if (!total || bySymbol.has(k)) continue;
    if (follows.has(k) || !/^(nos|no|set|sets|pcs|ea)$/i.test(line.unit)) { left.push(line.component); continue; }
    const placed = new Array(rooms.length).fill(0);
    for (const r of rules.filter((x) => `${x.system}|${ck(x.component)}` === k)) {
      const q = Number(r.qty) || 0, pa = Number(r.perArea) > 0 ? Number(r.perArea) : 0;
      const idx = rooms.map((_, i) => i).filter((i) => (!r.roomTypes.length || r.roomTypes.includes(rooms[i].type)) && !keptOutOf(r, rooms[i].type));
      if (r.basis === 'ROOM') idx.forEach((i) => { placed[i] += up(q); });
      else if (r.basis === 'AREA') idx.forEach((i) => { placed[i] += Math.max(r.minPerRoom, pa ? up(area(rooms[i]) / pa) : 1); });
      else if (r.basis === 'FLOOR_AREA' && idx.length) {
        const sum = idx.reduce((s, i) => s + area(rooms[i]), 0);
        const n = Math.max(r.minPerRoom, pa ? up(sum / pa) : 1);
        // share out by area, largest remainders first
        const share = idx.map((i) => ({ i, v: (n * area(rooms[i])) / sum }));
        share.forEach((s) => { placed[s.i] += Math.floor(s.v); });
        let rest = n - share.reduce((s, x) => s + Math.floor(x.v), 0);
        for (const s of [...share].sort((a, b) => (b.v % 1) - (a.v % 1))) { if (rest-- <= 0) break; placed[s.i]++; }
      }
    }
    // per entry, per floor, or anything else the rooms do not account for
    let rest = total - placed.reduce((s, v) => s + v, 0);
    const targets = (entryRooms.length ? entryRooms : largest >= 0 ? [largest] : []).filter((i) => !keptOutOf(line, rooms[i].type));
    for (let j = 0; rest > 0 && targets.length; j++, rest--) placed[targets[j % targets.length]]++;
    placed.forEach((n, i) => { for (let j = 0; j < n; j++) perRoom[i].push({ system: line.system, component: line.component }); });
  }

  const ats = rooms.map((r) => r.at);
  rooms.forEach((room, i) => {
    const devs = perRoom[i];
    if (!devs.length) return;
    // mix the device types so each kind spreads across the room
    const groups = [...new Set(devs.map((d) => `${d.system}|${d.component}`))].map((g) => devs.filter((d) => `${d.system}|${d.component}` === g));
    const mixed: typeof devs = [];
    for (let j = 0; mixed.length < devs.length; j++) for (const g of groups) if (g[j]) mixed.push(g[j]);
    spread(room, mixed.length, p.aspect, ats).forEach((pt, j) => {
      // keep clear of a device symbol already on that spot
      let q = pt;
      for (let t = 0; t < 4 && marks.some((m) => Math.hypot((m.x - q.x) * p.aspect, m.y - q.y) < 0.022); t++) q = { x: r4(q.x + 0.028 / p.aspect), y: r4(q.y) };
      marks.push({ ...q, ...mixed[j] });
    });
  });

  return { marks, fromSymbols, leftToRules: [...new Set(left)] };
}
