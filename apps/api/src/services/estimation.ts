/**
 * Quote generator: project types, systems, design standards, room types, the default quantity rules, and the engine that turns a
 * project's floors and rooms into a takeoff (components × quantities, floor by floor) priced from the inventory.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db';
import { estimationRules, items, salesOrderItems, systemCategories, type RuleBasis, type TakeoffFloor, type TakeoffLine } from '../db/schema';
import { itemTokens } from '../lib/itemMatch';

export const PROJECT_TYPES = [
  { value: 'VILLA', label: 'Villa' }, { value: 'RESIDENTIAL', label: 'Residential' }, { value: 'COMMERCIAL', label: 'Commercial' },
  { value: 'HOSPITALITY', label: 'Hospitality' }, { value: 'HEALTHCARE', label: 'Healthcare' }, { value: 'DATA_CENTRE', label: 'Data centre' },
] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number]['value'];

/** India projects are quoted in ₹ with GST; all global projects in US$. */
export const REGIONS = [{ value: 'INDIA', label: 'India', currency: 'INR' }, { value: 'GLOBAL', label: 'Global', currency: 'USD' }] as const;
export const regionCurrency = (region: string) => (region === 'GLOBAL' ? 'USD' : 'INR');

export const STANDARDS = [
  { value: 'EN54', label: 'EN 54 (with BS 5839 / EN 12845)' }, { value: 'UL', label: 'UL (with NFPA 72 / NFPA 13)' },
  { value: 'FM', label: 'FM Approved (with NFPA)' }, { value: 'LPCB', label: 'LPCB (with BS 5839 / EN 12845)' },
] as const;
export const standardLabel = (v?: string | null) => STANDARDS.find((s) => s.value === v)?.label ?? v ?? '';

/** The systems a quote can include, in the order they are offered and printed. `code` = the system category's code. */
export const GENERATOR_SYSTEMS = [
  { code: 'CCTV', name: 'CCTV' }, { code: 'FA', name: 'Fire Alarm' }, { code: 'PA', name: 'Public Address' },
  { code: 'ACS', name: 'Access Control' }, { code: 'PDN', name: 'Passive Data Networking' }, { code: 'NET', name: 'Active Components' },
  { code: 'BMS', name: 'Building Management Systems' }, { code: 'PHY', name: 'Physical Security Systems' },
  { code: 'TEL', name: 'EPABX and Telephony' }, { code: 'AV', name: 'Audio Visual' }, { code: 'LC', name: 'Lighting Controls' },
  { code: 'FF', name: 'Fire Fighting Systems' }, { code: 'GSS', name: 'Gas Suppression' }, { code: 'WLD', name: 'Water Leak Detection (WLD)' },
  { code: 'RRS', name: 'Rodent Repellent' },
] as const;
export const systemName = (code: string) => GENERATOR_SYSTEMS.find((s) => s.code === code)?.name ?? code;

/** Room types a survey records, with a typical area (m²) used when the area is not measured. */
export const ROOM_TYPES = [
  { value: 'BEDROOM', label: 'Bedroom', area: 18 }, { value: 'LIVING', label: 'Living / lounge', area: 35 },
  { value: 'DINING', label: 'Dining', area: 20 }, { value: 'KITCHEN', label: 'Kitchen', area: 14 },
  { value: 'TOILET', label: 'Toilet / bath', area: 5 }, { value: 'STUDY', label: 'Study / den', area: 12 },
  { value: 'THEATRE', label: 'Home theatre', area: 30 }, { value: 'GYM', label: 'Gym / spa', area: 30 },
  { value: 'STAFF', label: 'Staff / servant room', area: 10 }, { value: 'STORE', label: 'Store / utility', area: 8 },
  { value: 'LOBBY', label: 'Entrance lobby / reception', area: 40 }, { value: 'CORRIDOR', label: 'Corridor / passage', area: 25 },
  { value: 'STAIR', label: 'Staircase', area: 15 }, { value: 'LIFT_LOBBY', label: 'Lift lobby', area: 12 },
  { value: 'OFFICE', label: 'Open office', area: 80 }, { value: 'CABIN', label: 'Cabin', area: 12 },
  { value: 'MEETING', label: 'Meeting room', area: 20 }, { value: 'CONFERENCE', label: 'Conference / boardroom', area: 45 },
  { value: 'PANTRY', label: 'Pantry / cafeteria', area: 30 }, { value: 'GUEST_ROOM', label: 'Hotel guest room', area: 30 },
  { value: 'RESTAURANT', label: 'Restaurant / bar', area: 150 }, { value: 'BANQUET', label: 'Banquet / ballroom', area: 400 },
  { value: 'BOH', label: 'Back of house', area: 60 }, { value: 'RETAIL', label: 'Retail / shop', area: 80 },
  { value: 'PATIENT_ROOM', label: 'Patient room', area: 20 }, { value: 'WARD', label: 'Ward', area: 80 },
  { value: 'ICU', label: 'ICU', area: 60 }, { value: 'OT', label: 'Operation theatre', area: 45 },
  { value: 'NURSE_STATION', label: 'Nurse station', area: 15 }, { value: 'SERVER', label: 'Server / hub room', area: 15 },
  { value: 'DATA_HALL', label: 'Data hall', area: 400 }, { value: 'UPS', label: 'UPS / battery room', area: 40 },
  { value: 'ELECTRICAL', label: 'Electrical room', area: 25 }, { value: 'PLANT', label: 'Plant room (HVAC / pumps)', area: 60 },
  { value: 'PARKING', label: 'Parking', area: 500 }, { value: 'OUTDOOR', label: 'Outdoor / lawn / perimeter', area: 300 },
  { value: 'OTHER', label: 'Other room', area: 15 },
] as const;
export const ROOM_AREA = new Map<string, number>(ROOM_TYPES.map((r) => [r.value, r.area]));
export const roomLabel = (v: string) => ROOM_TYPES.find((r) => r.value === v)?.label ?? v;

// ───────── default rules ─────────

type RuleSeed = {
  system: string; component: string; unit?: string; basis: RuleBasis; rooms?: string[]; perArea?: number; qty?: number; of?: string[]; min?: number;
  types?: ProjectType[]; standards?: string[]; notes?: string;
};
const INDOOR = ['BEDROOM', 'LIVING', 'DINING', 'KITCHEN', 'STUDY', 'THEATRE', 'GYM', 'STAFF', 'STORE', 'LOBBY', 'CORRIDOR', 'STAIR', 'LIFT_LOBBY', 'OFFICE', 'CABIN',
  'MEETING', 'CONFERENCE', 'PANTRY', 'GUEST_ROOM', 'RESTAURANT', 'BANQUET', 'BOH', 'RETAIL', 'PATIENT_ROOM', 'WARD', 'ICU', 'OT', 'NURSE_STATION', 'SERVER', 'DATA_HALL',
  'UPS', 'ELECTRICAL', 'PLANT'];
const HEAT_ROOMS = ['KITCHEN', 'PANTRY', 'PLANT', 'PARKING', 'BOH'];
const SMOKE_ROOMS = INDOOR.filter((r) => !HEAT_ROOMS.includes(r));
const EN = ['EN54', 'LPCB'], NFPA = ['UL', 'FM'];
const TECH_ROOMS = ['SERVER', 'DATA_HALL', 'UPS', 'ELECTRICAL'];
const STARTING = 'Starting default: check against the standard and the site before issue.';

/** Starting quantity norms. They load once into Settings → Quantity rules, where the team corrects and extends them. */
export const DEFAULT_RULES: RuleSeed[] = [
  // Fire alarm: detector coverage by standard (EN 54 / BS 5839-1: smoke 7.5 m radius ≈ 100 m², heat 5.3 m ≈ 50 m²; NFPA 72: 9.1 m spacing ≈ 84 m²)
  { system: 'FA', component: 'Addressable smoke detector', basis: 'AREA', rooms: SMOKE_ROOMS, perArea: 100, min: 1, standards: EN, notes: 'BS 5839-1 flat ceiling, 7.5 m radius' },
  { system: 'FA', component: 'Addressable smoke detector', basis: 'AREA', rooms: SMOKE_ROOMS, perArea: 84, min: 1, standards: NFPA, notes: 'NFPA 72, 30 ft (9.1 m) spacing' },
  { system: 'FA', component: 'Addressable heat detector', basis: 'AREA', rooms: HEAT_ROOMS, perArea: 50, min: 1, standards: EN, notes: 'BS 5839-1 flat ceiling, 5.3 m radius' },
  { system: 'FA', component: 'Addressable heat detector', basis: 'AREA', rooms: HEAT_ROOMS, perArea: 84, min: 1, standards: NFPA, notes: 'At the detector’s listed spacing (assumed 30 ft)' },
  { system: 'FA', component: 'Manual call point', basis: 'ENTRY', qty: 1, notes: 'One at each exit of every floor' },
  { system: 'FA', component: 'Sounder with strobe', basis: 'FLOOR_AREA', rooms: INDOOR, perArea: 150, min: 1 },
  { system: 'FA', component: 'Addressable fire alarm control panel', basis: 'PROJECT', qty: 1 },
  { system: 'FA', component: 'Fire survival cable 2C x 1.5 sq mm', unit: 'm', basis: 'COMPONENT', of: ['Addressable smoke detector', 'Addressable heat detector', 'Manual call point', 'Sounder with strobe'], qty: 15 },
  // CCTV
  { system: 'CCTV', component: 'IP dome camera', basis: 'ROOM', rooms: ['LOBBY', 'LIVING', 'STUDY', 'KITCHEN', 'LIFT_LOBBY', 'STAIR', 'NURSE_STATION', 'SERVER', 'CABIN'], qty: 1, notes: 'Entrance, living room, den, kitchen; never in toilets or bedrooms' },
  { system: 'CCTV', component: 'IP dome camera', basis: 'AREA', rooms: ['CORRIDOR', 'OFFICE', 'RESTAURANT', 'BANQUET', 'RETAIL', 'BOH', 'WARD', 'DATA_HALL', 'PANTRY'], perArea: 80, min: 1 },
  { system: 'CCTV', component: 'IP bullet camera', basis: 'ENTRY', qty: 1, notes: 'One covering each entry / exit' },
  { system: 'CCTV', component: 'IP bullet camera', basis: 'AREA', rooms: ['OUTDOOR', 'PARKING'], perArea: 200, min: 1 },
  { system: 'CCTV', component: 'Network video recorder 32 channel', basis: 'COMPONENT', of: ['IP dome camera', 'IP bullet camera'], qty: 1 / 32 },
  { system: 'CCTV', component: 'Surveillance hard disk 8TB', basis: 'COMPONENT', of: ['IP dome camera', 'IP bullet camera'], qty: 1 / 6, notes: 'About 30 days at 4 MP, H.265' },
  { system: 'CCTV', component: 'Surveillance monitor 32 inch', basis: 'PROJECT', qty: 1 },
  // Public address
  { system: 'PA', component: 'Ceiling speaker 6W', basis: 'FLOOR_AREA', rooms: INDOOR.filter((r) => !['TOILET', ...TECH_ROOMS].includes(r)), perArea: 50, min: 1 },
  { system: 'PA', component: 'Horn speaker 15W', basis: 'AREA', rooms: ['OUTDOOR', 'PARKING'], perArea: 250, min: 1 },
  { system: 'PA', component: 'PA mixer amplifier 240W', basis: 'COMPONENT', of: ['Ceiling speaker 6W', 'Horn speaker 15W'], qty: 1 / 30 },
  { system: 'PA', component: 'Paging microphone', basis: 'PROJECT', qty: 1 },
  { system: 'PA', component: 'Speaker cable 2C x 1.5 sq mm', unit: 'm', basis: 'COMPONENT', of: ['Ceiling speaker 6W', 'Horn speaker 15W'], qty: 12 },
  // Access control
  { system: 'ACS', component: 'Card reader', basis: 'ENTRY', qty: 1 },
  { system: 'ACS', component: 'Card reader', basis: 'ROOM', rooms: [...TECH_ROOMS, 'CABIN', 'OT', 'ICU'], qty: 1 },
  { system: 'ACS', component: 'Electromagnetic lock', basis: 'COMPONENT', of: ['Card reader'], qty: 1 },
  { system: 'ACS', component: 'Exit switch', basis: 'COMPONENT', of: ['Card reader'], qty: 1 },
  { system: 'ACS', component: 'Door controller 2 door', basis: 'COMPONENT', of: ['Card reader'], qty: 1 / 2 },
  { system: 'ACS', component: 'Access control software', basis: 'PROJECT', qty: 1 },
  { system: 'ACS', component: 'RFID guest room lock', basis: 'ROOM', rooms: ['GUEST_ROOM'], qty: 1, types: ['HOSPITALITY'] },
  // Passive data networking
  { system: 'PDN', component: 'CAT6 data outlet', basis: 'ROOM', rooms: ['BEDROOM', 'LIVING', 'STUDY', 'THEATRE', 'CABIN', 'MEETING', 'GUEST_ROOM', 'PATIENT_ROOM', 'NURSE_STATION', 'LOBBY'], qty: 2 },
  { system: 'PDN', component: 'CAT6 data outlet', basis: 'AREA', rooms: ['OFFICE'], perArea: 8, min: 1, notes: 'One workstation per 8 m²' },
  { system: 'PDN', component: 'CAT6 data outlet', basis: 'COMPONENT', of: ['IP dome camera', 'IP bullet camera', 'Indoor wireless access point', 'Outdoor wireless access point', 'IP phone'], qty: 1 },
  { system: 'PDN', component: 'CAT6 UTP cable', unit: 'm', basis: 'COMPONENT', of: ['CAT6 data outlet'], qty: 30 },
  { system: 'PDN', component: 'CAT6 patch panel 24 port', basis: 'COMPONENT', of: ['CAT6 data outlet'], qty: 1 / 24 },
  { system: 'PDN', component: 'Wall-mount rack 12U', basis: 'FLOOR', qty: 1 },
  { system: 'PDN', component: 'Floor-standing rack 42U', basis: 'PROJECT', qty: 1 },
  // Active components
  { system: 'NET', component: 'Indoor wireless access point', basis: 'FLOOR_AREA', rooms: INDOOR, perArea: 100, min: 1 },
  { system: 'NET', component: 'Outdoor wireless access point', basis: 'AREA', rooms: ['OUTDOOR'], perArea: 400, min: 1 },
  { system: 'NET', component: 'PoE access switch 24 port', basis: 'COMPONENT', of: ['CAT6 data outlet'], qty: 1 / 22 },
  { system: 'NET', component: 'Core switch', basis: 'PROJECT', qty: 1 },
  { system: 'NET', component: 'Firewall', basis: 'PROJECT', qty: 1 },
  // BMS (equipment points come from the HVAC schedule; these are the room-level items)
  { system: 'BMS', component: 'DDC controller', basis: 'ROOM', rooms: ['PLANT', 'ELECTRICAL'], qty: 1, notes: 'Size from the HVAC / MEP equipment schedule' },
  { system: 'BMS', component: 'Room temperature sensor', basis: 'ROOM', rooms: ['OFFICE', 'CABIN', 'MEETING', 'CONFERENCE', 'GUEST_ROOM', 'PATIENT_ROOM', 'ICU', 'OT', 'SERVER', 'DATA_HALL', 'RESTAURANT', 'BANQUET'], qty: 1 },
  { system: 'BMS', component: 'BMS server software', basis: 'PROJECT', qty: 1 },
  // EPABX and telephony
  { system: 'TEL', component: 'IP phone', basis: 'ROOM', rooms: ['BEDROOM', 'LIVING', 'KITCHEN', 'STAFF', 'CABIN', 'MEETING', 'CONFERENCE', 'LOBBY', 'GUEST_ROOM', 'PATIENT_ROOM', 'NURSE_STATION'], qty: 1 },
  { system: 'TEL', component: 'IP-PBX', basis: 'PROJECT', qty: 1 },
  // Audio visual
  { system: 'AV', component: 'Display 65 inch', basis: 'ROOM', rooms: ['MEETING', 'CONFERENCE'], qty: 1 },
  { system: 'AV', component: 'Video conferencing bar', basis: 'ROOM', rooms: ['MEETING', 'CONFERENCE'], qty: 1 },
  { system: 'AV', component: 'Home theatre projector and screen', unit: 'Set', basis: 'ROOM', rooms: ['THEATRE'], qty: 1 },
  { system: 'AV', component: 'AV receiver with speaker set', unit: 'Set', basis: 'ROOM', rooms: ['THEATRE'], qty: 1 },
  // Lighting controls
  { system: 'LC', component: 'Lighting keypad', basis: 'ROOM', rooms: ['BEDROOM', 'LIVING', 'DINING', 'THEATRE', 'STUDY', 'MEETING', 'CONFERENCE', 'GUEST_ROOM', 'LOBBY'], qty: 1 },
  { system: 'LC', component: 'Lighting control module 4 channel', basis: 'COMPONENT', of: ['Lighting keypad'], qty: 1 },
  { system: 'LC', component: 'Occupancy sensor', basis: 'ROOM', rooms: ['TOILET', 'CORRIDOR', 'CABIN', 'MEETING', 'STORE'], qty: 1 },
  { system: 'LC', component: 'Lighting control gateway', basis: 'PROJECT', qty: 1 },
  // Fire fighting (NFPA 13 light hazard 18.6 m²; EN 12845 light hazard 21 m², ordinary hazard 12 m²)
  { system: 'FF', component: 'Sprinkler, light hazard', basis: 'AREA', rooms: SMOKE_ROOMS.filter((r) => !TECH_ROOMS.includes(r)), perArea: 21, min: 1, standards: EN, notes: 'EN 12845 light hazard, 21 m² per head' },
  { system: 'FF', component: 'Sprinkler, light hazard', basis: 'AREA', rooms: SMOKE_ROOMS.filter((r) => !TECH_ROOMS.includes(r)), perArea: 18.6, min: 1, standards: NFPA, notes: 'NFPA 13 light hazard, 200 ft² per head' },
  { system: 'FF', component: 'Sprinkler, ordinary hazard', basis: 'AREA', rooms: HEAT_ROOMS, perArea: 12, min: 1, notes: 'Ordinary hazard, 12 m² per head' },
  { system: 'FF', component: 'Hose reel', basis: 'FLOOR', qty: 1 },
  { system: 'FF', component: 'Portable fire extinguisher', basis: 'FLOOR_AREA', rooms: INDOOR, perArea: 200, min: 2 },
  // Gas suppression, water leak detection, rodent repellent: per protected room
  { system: 'GSS', component: 'Clean agent suppression system per protected room', unit: 'Set', basis: 'ROOM', rooms: TECH_ROOMS, qty: 1, notes: 'Size the agent from the room volume' },
  { system: 'WLD', component: 'Water leak detection controller', basis: 'ROOM', rooms: ['SERVER', 'DATA_HALL', 'UPS', 'PLANT'], qty: 1 },
  { system: 'WLD', component: 'Water leak sensing cable', unit: 'm', basis: 'AREA', rooms: ['SERVER', 'DATA_HALL', 'UPS', 'PLANT'], perArea: 1, min: 10, notes: 'About 1 m of cable per m² of floor' },
  { system: 'RRS', component: 'Rodent repellent transducer', basis: 'AREA', rooms: [...TECH_ROOMS, 'KITCHEN', 'PANTRY', 'STORE', 'BOH'], perArea: 20, min: 1 },
  { system: 'RRS', component: 'Rodent repellent controller', basis: 'COMPONENT', of: ['Rodent repellent transducer'], qty: 1 / 8 },
];

/** Loads the default rules when the rules table is empty (first use on an existing install, or a fresh database). */
export async function ensureDefaultRules(db: DbOrTx) {
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(estimationRules);
  if (n > 0) return 0;
  await db.insert(estimationRules).values(DEFAULT_RULES.map((r, i) => ({
    system: r.system, component: r.component, unit: r.unit ?? 'Nos', basis: r.basis, roomTypes: r.rooms ?? [], perArea: r.perArea ?? null,
    qty: r.qty ?? 1, ofComponents: r.of ?? [], minPerRoom: r.min ?? 0, projectTypes: r.types ?? [], standards: r.standards ?? [],
    notes: [r.notes ? `${r.notes}.` : null, STARTING].filter(Boolean).join(' '), sortOrder: i,
  })));
  return DEFAULT_RULES.length;
}

// ───────── engine ─────────

export type Rule = typeof estimationRules.$inferSelect;
const ck = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const up = (n: number) => Math.ceil(n - 1e-9);
export const PROJECT_LEVEL = 'Common';
/** Never in a toilet or bathroom, whatever a rule says: cameras and fire detectors (privacy, steam). */
export const keptOutOf = (r: { system: string; component: string }, roomType: string) =>
  roomType === 'TOILET' && (r.system === 'CCTV' || (r.system === 'FA' && /detector/i.test(r.component)));

type Acc = { system: string; component: string; unit: string; floors: Map<string, number>; project: number; ruleIds: string[]; itemId: string | null; order: number };

/** Quantities per component, floor by floor (unpriced). */
export function countTakeoff(p: { floors: TakeoffFloor[]; systems: string[]; projectType: string; standard: string; roomAreas?: Record<string, number> }, allRules: Rule[]) {
  const rules = allRules
    .filter((r) => r.active && p.systems.includes(r.system) && (!r.projectTypes.length || r.projectTypes.includes(p.projectType)) && (!r.standards.length || r.standards.includes(p.standard)))
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const acc = new Map<string, Acc>();
  const slot = (r: Rule) => {
    const k = `${r.system}|${ck(r.component)}`;
    let a = acc.get(k);
    if (!a) { a = { system: r.system, component: r.component, unit: r.unit, floors: new Map(), project: 0, ruleIds: [], itemId: null, order: acc.size }; acc.set(k, a); }
    if (!a.ruleIds.includes(r.id)) a.ruleIds.push(r.id);
    a.itemId ??= r.itemId;
    return a;
  };
  const addF = (a: Acc, floor: string, n: number) => { if (n > 0) a.floors.set(floor, (a.floors.get(floor) ?? 0) + n); };
  const area = (room: { type: string; areaSqm?: number | null }) => (room.areaSqm && room.areaSqm > 0 ? room.areaSqm : p.roomAreas?.[room.type] ?? ROOM_AREA.get(room.type) ?? 20);
  const matches = (r: Rule, type: string) => (!r.roomTypes.length || r.roomTypes.includes(type)) && !keptOutOf(r, type);
  const perArea = (r: Rule) => (Number(r.perArea) > 0 ? Number(r.perArea) : 0);

  for (const r of rules.filter((x) => x.basis !== 'COMPONENT')) {
    const a = slot(r);
    const q = Number(r.qty) || 0;
    if (r.basis === 'PROJECT') { a.project += q; continue; }
    for (const f of p.floors) {
      const rooms = f.rooms.filter((x) => x.count > 0 && matches(r, x.type));
      if (r.basis === 'ROOM') addF(a, f.name, up(rooms.reduce((s, x) => s + x.count * q, 0)));
      else if (r.basis === 'AREA') {
        const pa = perArea(r);
        addF(a, f.name, rooms.reduce((s, x) => s + x.count * Math.max(r.minPerRoom, pa ? up(area(x) / pa) : 1), 0));
      } else if (r.basis === 'FLOOR_AREA') {
        const total = rooms.reduce((s, x) => s + x.count * area(x), 0);
        const pa = perArea(r);
        if (total > 0) addF(a, f.name, Math.max(r.minPerRoom, pa ? up(total / pa) : 1));
      } else if (r.basis === 'FLOOR') {
        if (rooms.length || (!r.roomTypes.length && f.rooms.some((x) => x.count > 0))) addF(a, f.name, up(q));
      } else if (r.basis === 'ENTRY') addF(a, f.name, up((Number(f.entries) || 0) * q));
    }
  }
  // devices entered directly: each replaces whatever the rules counted for that component, floor by floor
  const direct = new Map<string, { system: string; component: string; unit: string; floors: Map<string, number> }>();
  const marked = (f: TakeoffFloor) => (f.layout?.marks ?? []).map((m) => ({ system: m.system, component: m.component, qty: 1, unit: null }));
  for (const f of p.floors) for (const d of [...(f.devices ?? []), ...marked(f)]) {
    if (!p.systems.includes(d.system) || !(Number(d.qty) > 0) || !d.component.trim()) continue;
    const k = `${d.system}|${ck(d.component)}`;
    const e = direct.get(k) ?? { system: d.system, component: d.component.trim(), unit: d.unit?.trim() || '', floors: new Map() };
    e.floors.set(f.name, (e.floors.get(f.name) ?? 0) + Number(d.qty));
    direct.set(k, e);
  }
  for (const [k, e] of direct) {
    let a = acc.get(k);
    if (!a) { a = { system: e.system, component: e.component, unit: e.unit || 'Nos', floors: new Map(), project: 0, ruleIds: [], itemId: null, order: acc.size }; acc.set(k, a); }
    a.floors = new Map([...e.floors].map(([fl, v]) => [fl, up(v)]));
    a.project = 0;
    if (e.unit) a.unit = e.unit;
  }
  // components that follow others (cable per device, NVR per 32 cameras …), in rule order so they can chain
  const fractional = new Map<Acc, number>();
  for (const r of rules.filter((x) => x.basis === 'COMPONENT')) {
    const a = slot(r);
    if (direct.has(`${r.system}|${ck(r.component)}`)) continue; // entered directly, keep the surveyor's number
    const q = Number(r.qty) || 0;
    const sources = r.ofComponents.map((c) => [...acc.values()].filter((x) => ck(x.component) === ck(c))).flat().filter((x) => x !== a);
    if (q < 1) {
      // one per N: counted on the whole project, rounded up once
      const total = sources.reduce((s, x) => s + [...x.floors.values()].reduce((t, v) => t + v, 0) + x.project, 0);
      fractional.set(a, (fractional.get(a) ?? 0) + total * q);
    } else {
      for (const x of sources) {
        for (const [fl, v] of x.floors) addF(a, fl, up(v * q));
        a.project += up(x.project * q);
      }
    }
  }
  for (const [a, v] of fractional) a.project += up(v);

  return [...acc.values()].map((a) => {
    const breakup: Record<string, number> = {};
    for (const f of p.floors) { const v = a.floors.get(f.name); if (v) breakup[f.name] = v; }
    if (a.project > 0) breakup[PROJECT_LEVEL] = up(a.project);
    const qty = Object.values(breakup).reduce((s, v) => s + v, 0);
    return { system: a.system, component: a.component, unit: a.unit, qty, breakup, ruleIds: a.ruleIds, itemId: a.itemId, order: a.order };
  }).filter((l) => l.qty > 0)
    .sort((x, y) => GENERATOR_SYSTEMS.findIndex((s) => s.code === x.system) - GENERATOR_SYSTEMS.findIndex((s) => s.code === y.system) || x.order - y.order);
}

// ───────── pricing ─────────

type ItemRow = Pick<typeof items.$inferSelect, 'id' | 'name' | 'brand' | 'model' | 'unit' | 'salePrice' | 'installPrice' | 'purchasePrice' | 'categoryId' | 'subCategory' | 'description'>;

/** How well an item's name covers the words of a component (0..1), with a small penalty for extra words. */
export function componentScore(component: string, item: { name: string; subCategory?: string | null }) {
  const want = [...new Set(itemTokens(component))].filter((w) => !/^\d/.test(w) || w.length > 1);
  const have = new Set(itemTokens(`${item.name} ${item.subCategory ?? ''}`));
  if (!want.length) return 0;
  const hit = want.filter((w) => have.has(w) || [...have].some((h) => h.length > 3 && w.length > 3 && (h.startsWith(w) || w.startsWith(h)))).length;
  return hit / want.length - Math.max(0, have.size - want.length) * 0.01;
}

export function pickItem(component: string, ruleItemId: string | null, brand: string | null | undefined, pool: ItemRow[]) {
  const b = brand?.trim().toLowerCase() || null;
  const byId = ruleItemId ? pool.find((i) => i.id === ruleItemId) : undefined;
  if (byId && (!b || (byId.brand ?? '').toLowerCase() === b)) return byId;
  const best = (cands: ItemRow[]) => {
    let top: { it: ItemRow; s: number } | null = null;
    for (const it of cands) { const s = componentScore(component, it); if (s >= 0.6 && (!top || s > top.s)) top = { it, s }; }
    return top?.it;
  };
  return (b ? best(pool.filter((i) => (i.brand ?? '').toLowerCase() === b)) : undefined) ?? byId ?? best(pool);
}

/**
 * How well an item fits a client's BOQ line. BOQ descriptions are long ("Supply, installation and testing of 2 MP IP dome
 * camera with IR …"), so this asks the other way round: how many of the item's words appear in the description. A number in the
 * item that the description does not have (4 MP against 2 MP, 24 port against 48) rules the item out.
 */
export function boqScore(description: string, item: { name: string; model?: string | null }) {
  const have = new Set(itemTokens(description));
  const want = [...new Set(itemTokens(item.name))];
  if (want.length < 2) return 0;
  if (want.some((w) => /^\d/.test(w) && !have.has(w))) return 0;
  const hit = want.filter((w) => have.has(w)).length;
  const model = item.model ? itemTokens(item.model).join('') : '';
  const bonus = model.length > 3 && itemTokens(description).join('').includes(model) ? 0.3 : 0;
  return hit < 2 ? 0 : hit / want.length + bonus + hit * 0.01;
}

export function pickBoqItem(description: string, brand: string | null | undefined, pool: ItemRow[]) {
  const b = brand?.trim().toLowerCase() || null;
  const best = (cands: ItemRow[]) => {
    let top: { it: ItemRow; s: number } | null = null;
    for (const it of cands) { const s = boqScore(description, it); if (s >= 0.7 && (!top || s > top.s)) top = { it, s }; }
    return top;
  };
  // the brand written in the line wins, then the chosen brand, then the best fit
  const named = pool.filter((i) => i.brand && itemTokens(description).includes(itemTokens(i.brand).join(' ')));
  return (best(named) ?? (b ? best(pool.filter((i) => (i.brand ?? '').toLowerCase() === b)) : null) ?? best(pool))?.it;
}

/** Category id per generator system code (by code, else by name). */
export async function systemCategoryIds(db: DbOrTx) {
  const cats = await db.select().from(systemCategories);
  const out = new Map<string, string>();
  for (const s of GENERATOR_SYSTEMS) {
    const c = cats.find((x) => x.code === s.code) ?? cats.find((x) => x.name.toLowerCase() === s.name.toLowerCase());
    if (c) out.set(s.code, c.id);
  }
  return out;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Counts and prices a takeoff. Lines edited by hand keep their item and rates when the same component comes out again;
 * lines added by hand are kept as they are.
 */
export async function buildTakeoff(db: DbOrTx, t: {
  floors: TakeoffFloor[]; systems: string[]; projectType: string; designStandard: string; brands: Record<string, string>;
  currency: string; exchangeRate: number | null; lines?: TakeoffLine[];
  /** typical area per room type (Settings → Quote Generator), used when a room has no area */
  roomAreas?: Record<string, number>;
  /** BOQ: the client's lines are the quantities (no rules, no accessories added) and keep the client's wording */
  source?: string;
}) {
  const boq = t.source === 'BOQ';
  await ensureDefaultRules(db);
  const rules = boq ? [] : await db.select().from(estimationRules).where(eq(estimationRules.active, true));
  const counted = countTakeoff({ floors: t.floors, systems: t.systems, projectType: t.projectType, standard: t.designStandard, roomAreas: t.roomAreas }, rules);
  const catIds = await systemCategoryIds(db);
  const ruleItemIds = counted.map((c) => c.itemId).filter((x): x is string => !!x);
  const cats = [...new Set(t.systems.map((s) => catIds.get(s)).filter((x): x is string => !!x))];
  const cols = { id: items.id, name: items.name, brand: items.brand, model: items.model, unit: items.unit, salePrice: items.salePrice, installPrice: items.installPrice, purchasePrice: items.purchasePrice, categoryId: items.categoryId, subCategory: items.subCategory, description: items.description };
  const pool: ItemRow[] = cats.length ? await db.select(cols).from(items).where(and(eq(items.active, true), inArray(items.categoryId, cats))) : [];
  if (ruleItemIds.length) for (const it of await db.select(cols).from(items).where(inArray(items.id, ruleItemIds))) if (!pool.some((p) => p.id === it.id)) pool.push(it);
  const fx = t.currency === 'INR' ? 1 : Number(t.exchangeRate) || 0;
  const conv = (inr: number) => (t.currency === 'INR' ? r2(inr) : fx ? r2(inr / fx) : 0);
  const prev = new Map((t.lines ?? []).filter((l) => !l.manual).map((l) => [l.key, l]));
  let everything: ItemRow[] | null = null; // BOQ lines in a system with no match look through the whole inventory

  const lines: TakeoffLine[] = [];
  for (const c of counted) {
    const key = `${c.system}|${ck(c.component)}`;
    const old = prev.get(key);
    const flags: string[] = [];
    let line: TakeoffLine;
    if (old?.edited) {
      line = { ...old, qty: c.qty, breakup: c.breakup, ruleIds: c.ruleIds, unit: old.unit || c.unit };
    } else {
      const catPool = pool.filter((i) => i.categoryId === catIds.get(c.system) || i.id === c.itemId);
      let it = boq ? pickBoqItem(c.component, t.brands[c.system], catPool) : pickItem(c.component, c.itemId, t.brands[c.system], catPool);
      if (boq && !it) {
        everything ??= await db.select(cols).from(items).where(eq(items.active, true));
        it = pickBoqItem(c.component, t.brands[c.system], everything);
      }
      line = {
        key, system: c.system, component: c.component, unit: boq ? c.unit : it?.unit ?? c.unit, itemId: it?.id ?? null, brand: it?.brand ?? null,
        description: boq ? c.component : it ? `${it.name}${it.brand ? ` — ${it.brand}` : ''}${it.model ? ` ${it.model}` : ''}` : c.component,
        qty: c.qty, breakup: c.breakup, supplyRate: it ? conv(Number(it.salePrice)) : 0, installRate: it ? conv(Number(it.installPrice)) : 0,
        costRate: it ? Number(it.purchasePrice) || null : null, ruleIds: c.ruleIds,
      };
      if (!it) flags.push('NO_ITEM');
      else if (boq ? boqScore(c.component, it) < 1 : it.id !== c.itemId && componentScore(c.component, it) < 0.99) flags.push('CLOSEST_MATCH');
      if (it && t.brands[c.system] && (it.brand ?? '').toLowerCase() !== t.brands[c.system].toLowerCase()) flags.push('OTHER_BRAND');
    }
    if (!line.supplyRate) flags.push('NO_RATE');
    if (t.currency !== 'INR' && !fx) flags.push('NO_EXCHANGE_RATE');
    lines.push({ ...line, flags });
  }
  for (const m of (t.lines ?? []).filter((l) => l.manual && t.systems.includes(l.system))) lines.push(m);
  return lines;
}

/** Brands available per system: from the inventory, and how many past orders used each. */
export async function systemBrands(db: DbOrTx) {
  const catIds = await systemCategoryIds(db);
  const rows = await db.select({ categoryId: items.categoryId, brand: items.brand, n: sql<number>`count(*)::int` })
    .from(items).where(and(eq(items.active, true), sql`coalesce(${items.brand}, '') <> ''`)).groupBy(items.categoryId, items.brand);
  const used = await db.select({ categoryId: items.categoryId, brand: items.brand, orders: sql<number>`count(distinct ${salesOrderItems.orderId})::int` })
    .from(salesOrderItems).innerJoin(items, eq(items.id, salesOrderItems.itemId)).where(sql`coalesce(${items.brand}, '') <> ''`).groupBy(items.categoryId, items.brand);
  return GENERATOR_SYSTEMS.map((s) => {
    const cat = catIds.get(s.code);
    const brands = new Map<string, { brand: string; items: number; orders: number }>();
    for (const r of rows.filter((x) => x.categoryId === cat)) brands.set(r.brand!.toLowerCase(), { brand: r.brand!, items: r.n, orders: 0 });
    for (const u of used.filter((x) => x.categoryId === cat)) {
      const k = u.brand!.toLowerCase();
      brands.set(k, { ...(brands.get(k) ?? { brand: u.brand!, items: 0, orders: 0 }), orders: u.orders });
    }
    return { code: s.code, name: s.name, categoryId: cat ?? null, brands: [...brands.values()].sort((a, b) => b.orders - a.orders || b.items - a.items || a.brand.localeCompare(b.brand)) };
  });
}
