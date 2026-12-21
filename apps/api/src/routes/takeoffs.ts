/**
 * Quote generator. A takeoff holds the project setup (client, project type, region, design standard, systems, brands), the floors
 * and rooms from a survey, and the priced component lines the rules make from them. It becomes an ordinary project quotation,
 * one system per section with supply and installation rates, which then follows the usual approval / revision / order flow.
 */
import { Router } from 'express';
import multer from 'multer';
import { parseClientBoq } from '../import/clientBoq';
import { parseDxfLayout, roomsFromText } from '../import/dxfLayout';
import { asc, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, type Tx } from '../db';
import { clients, companySettings, estimationRules, leads, quotationItems, quotations, takeoffs, type QuoteSystem, type TakeoffLine } from '../db/schema';
import { audit } from '../lib/audit';
import { badRequest, notFound, pageParams } from '../lib/http';
import { inCurrency } from '../lib/gst';
import { nextNumber } from '../lib/numbering';
import { requirePerm } from '../middleware/auth';
import { clearCompanyCache, getCompany, resolvePlaceOfSupply } from '../services/company';
import { DEFAULT_EXCLUSIONS, DEFAULT_SYSTEM_TEXT, generatorConfig, generatorConfigSchema } from '../services/generatorConfig';
import {
  buildTakeoff, ensureDefaultRules, GENERATOR_SYSTEMS, PROJECT_TYPES, REGIONS, regionCurrency, ROOM_TYPES, STANDARDS, systemBrands, systemName,
} from '../services/estimation';
import { autoMark } from '../services/autoMark';
import { priceLines, type LineIn } from '../services/lines';
import { exportLines } from '../services/orders';
import { reviseQuote } from './sales';

const r = Router();
const opt = z.string().trim().nullish().transform((v) => (v ? v : null));
const SYSTEM_CODES = GENERATOR_SYSTEMS.map((s) => s.code) as [string, ...string[]];
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// ───────── reference data ─────────

r.get('/estimation/meta', requirePerm('quotations:view'), async (_req, res) => {
  await ensureDefaultRules(db);
  const cfg = await generatorConfig();
  // components the rules know, per system, for typing device quantities directly (main devices first, accessories after)
  const rules = await db.select({ system: estimationRules.system, component: estimationRules.component, unit: estimationRules.unit, basis: estimationRules.basis, sortOrder: estimationRules.sortOrder })
    .from(estimationRules).where(eq(estimationRules.active, true)).orderBy(asc(estimationRules.sortOrder));
  const components = (code: string) => {
    const out: { component: string; unit: string; accessory: boolean }[] = [];
    for (const r of [...rules.filter((x) => x.basis !== 'COMPONENT'), ...rules.filter((x) => x.basis === 'COMPONENT')]) {
      if (r.system === code && !out.some((o) => o.component.toLowerCase() === r.component.toLowerCase())) out.push({ component: r.component, unit: r.unit, accessory: r.basis === 'COMPONENT' });
    }
    return out;
  };
  const systems = (await systemBrands(db)).map((s) => ({ ...s, offered: cfg.systems.includes(s.code), components: components(s.code) }));
  res.json({ projectTypes: PROJECT_TYPES, regions: REGIONS, standards: STANDARDS, roomTypes: cfg.roomTypes, defaults: cfg.defaults, systems });
});

// ───────── client BOQ → takeoff ─────────

/** Which of the 15 systems a BOQ sheet or line belongs to, from its words. */
const SYSTEM_WORDS: [string, RegExp][] = [
  ['GSS', /gas\s*(based\s*)?suppress|fm\s*200|novec|clean\s*agent|inergen|aerosol/i],
  ['FF', /fire\s*fight|sprinkler|hydrant|hose\s*reel|extinguisher|fire\s*pump|deluge/i],
  ['FA', /fire\s*(alarm|detection)|\bfas\b|\bfdas\b|smoke\s*detector|heat\s*detector|manual\s*call|hooter|\bmcp\b|\bvesda\b/i],
  ['PA', /public\s*address|\bpa\s*system|\bpava\b|voice\s*evac|ceiling\s*speaker|horn\s*speaker|amplifier|paging/i],
  ['CCTV', /cctv|surveillance|camera|\bnvr\b|\bvms\b|video\s*record/i],
  ['ACS', /access\s*control|card\s*reader|biometric|\bem\s*lock|magnetic\s*lock|door\s*controller|turnstile|boom\s*barrier/i],
  ['WLD', /water\s*leak|leak\s*detect/i],
  ['RRS', /rodent|pest\s*repel/i],
  ['BMS', /building\s*management|\bbms\b|\bddc\b|bacnet|modbus|energy\s*meter/i],
  ['LC', /lighting\s*control|dali|dimmer|occupancy\s*sensor|scene\s*controller|keypad/i],
  ['AV', /audio\s*visual|\bav\b|projector|display|video\s*conferenc|vc\s*system|soundbar|\bhdmi\b/i],
  ['TEL', /epabx|pabx|ip\s*pbx|telephon|\bip\s*phone|intercom|\bsip\b/i],
  ['PHY', /physical\s*security|bollard|road\s*blocker|tyre\s*killer|metal\s*detector|x[-\s]?ray|baggage\s*scanner|uvss/i],
  ['NET', /active\s*component|network\s*switch|\bswitch\b|router|firewall|access\s*point|wi-?fi|wireless|\bpoe\b|\bsfp\b/i],
  ['PDN', /passive|structured\s*cabling|\bcat\s*6|\bcat6|\bcat\s*5|fiber|fibre|\bofc\b|patch\s*(panel|cord)|information\s*outlet|\bi\/?o\b|\brack\b|\blan\b|cable\s*manager/i],
];
const guessSystem = (text: string) => SYSTEM_WORDS.find(([, re]) => re.test(text))?.[0] ?? null;

const dxfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 60 * 1024 * 1024, files: 1 } });
const boqUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
/**
 * Reads a client's BOQ workbook into takeoff floors: each line becomes a device quantity on its floor (from the floor-wise
 * columns when the BOQ has them, else on one "As per BOQ" floor), under the system its sheet or words point to.
 * Nothing is saved; the screen fills in and the user presses Calculate to match the inventory and price.
 */
r.post('/takeoffs/parse-boq', requirePerm('quotations:create'), boqUpload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Choose the BOQ file');
  const doc = await parseClientBoq(req.file.buffer, req.file.originalname);
  const floors = new Map<string, { name: string; entries: number; rooms: []; devices: { system: string; component: string; qty: number; unit: string | null }[] }>();
  const floor = (name: string) => {
    const nm = (name.trim() || 'As per BOQ').slice(0, 80), k = nm.toLowerCase();
    if (!floors.has(k)) floors.set(k, { name: nm, entries: 0, rooms: [], devices: [] });
    return floors.get(k)!;
  };
  const sheets: { sheet: string; system: string; code: string | null; lines: number; skipped: number }[] = [];
  const unknown: string[] = [];
  for (const sh of doc.sheets) {
    const sheetCode = guessSystem(`${sh.system} ${sh.sheet}`);
    let lines = 0, skipped = 0;
    for (const l of sh.lines) {
      if (!l.include || !(l.qty > 0)) { skipped++; continue; }
      const code = sheetCode ?? guessSystem(`${l.section ?? ''} ${l.description}`);
      if (!code) { unknown.push(l.description.slice(0, 80)); skipped++; continue; }
      const parts = l.breakup && Object.values(l.breakup).some((v) => v > 0) ? Object.entries(l.breakup).filter(([, v]) => v > 0) : [['As per BOQ', l.qty] as [string, number]];
      for (const [fl, q] of parts) floor(fl).devices.push({ system: code, component: l.description.replace(/\s+/g, ' ').trim().slice(0, 2000), qty: q, unit: l.unit || null });
      lines++;
    }
    sheets.push({ sheet: sh.sheet, system: sh.system, code: sheetCode, lines, skipped });
  }
  const systems = [...new Set([...floors.values()].flatMap((f) => f.devices.map((d) => d.system)))];
  if (!systems.length) throw badRequest('No BOQ lines with a quantity were found, or none could be placed under a system');
  const warnings = [...doc.warnings];
  if (unknown.length) warnings.push(`${unknown.length} line${unknown.length > 1 ? 's' : ''} could not be placed under a system and ${unknown.length > 1 ? 'were' : 'was'} left out: ${unknown.slice(0, 5).join('; ')}${unknown.length > 5 ? ' …' : ''}`);
  res.json({ fileName: doc.fileName, project: doc.project, location: doc.location, systems, floors: [...floors.values()], sheets, warnings });
});

// ───────── layout drawing (DXF) → plan, rooms and symbols ─────────

/** Reads a DXF floor plan: the drawing for marking, rooms with areas, and repeated symbols. Nothing is saved. */
r.post('/takeoffs/parse-dxf', requirePerm('quotations:create'), dxfUpload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Choose the DXF file');
  if (!/\.dxf$/i.test(req.file.originalname)) throw badRequest('Upload a .dxf file (for a .dwg, save it as DXF from AutoCAD first)');
  const out = parseDxfLayout(req.file.buffer.toString('utf8'));
  res.json({ fileName: req.file.originalname, ...out });
});

/** Rooms from the words on a PDF drawing (room names, and sizes written with them). Positions are in the page's units, y down. */
r.post('/takeoffs/detect-rooms', requirePerm('quotations:create'), async (req, res) => {
  const d = z.object({
    items: z.array(z.object({ text: z.string().max(300), x: z.number(), y: z.number() })).max(20000),
    near: z.number().positive(),
  }).parse(req.body);
  res.json({ rooms: roomsFromText(d.items, d.near) });
});

/** Devices placed on a floor's drawing from its rooms (and any device symbols on it), by the quantity rules. Positions 0–1. */
const pt = z.object({ x: z.number().min(-0.5).max(1.5), y: z.number().min(-0.5).max(1.5) });
const spotSchema = z.object({ label: z.string().max(200), type: z.string().max(60), areaSqm: z.number().nullish(), at: pt, polygon: z.array(pt).max(2000).nullish() });
const symbolSchema = z.object({ block: z.string().max(200), layer: z.string().max(200).default(''), positions: z.array(pt).max(5000) });
r.post('/takeoffs/auto-mark', requirePerm('quotations:create'), async (req, res) => {
  const d = z.object({
    systems: z.array(z.string()).max(20), projectType: z.string(), designStandard: z.string(), entries: z.coerce.number().min(0).max(500).default(0),
    aspect: z.number().positive().max(20),
    rooms: z.array(spotSchema).max(1000),
    symbols: z.array(symbolSchema).max(100).default([]),
  }).parse(req.body);
  await ensureDefaultRules(db);
  const rules = await db.select().from(estimationRules).where(eq(estimationRules.active, true));
  const cfg = await generatorConfig();
  res.json(autoMark({
    rooms: d.rooms.map((x) => ({ ...x, areaSqm: x.areaSqm ?? null })), symbols: d.symbols, entries: d.entries, systems: d.systems, projectType: d.projectType,
    standard: d.designStandard, aspect: d.aspect, roomAreas: Object.fromEntries(cfg.roomTypes.map((x) => [x.value, x.area])),
  }, rules));
});

// ───────── quote generator settings (Settings → Quote Generator) ─────────

r.get('/settings/quote-generator', async (_req, res) => {
  res.json({ ...(await generatorConfig()), standardRoomTypes: ROOM_TYPES, standardSystemText: DEFAULT_SYSTEM_TEXT, standardExclusions: DEFAULT_EXCLUSIONS });
});
r.put('/settings/quote-generator', requirePerm('settings:edit'), async (req, res) => {
  const d = generatorConfigSchema.parse(req.body);
  // room types keep their key once made (quantity rules refer to it); a new one gets a key from its name
  const used = new Set<string>();
  const roomTypes = d.roomTypes.map((rt) => {
    let value = (rt.value || rt.label).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'ROOM';
    const stem = value;
    for (let i = 2; used.has(value); i++) value = `${stem}_${i}`;
    used.add(value);
    return { value, label: rt.label, area: rt.area };
  });
  const systemText = Object.fromEntries(Object.entries(d.proposal.systemText).filter(([k]) => SYSTEM_CODES.includes(k)));
  await db.update(companySettings).set({ generatorConfig: { ...d, roomTypes, proposal: { ...d.proposal, systemText } } }).where(eq(companySettings.id, 1));
  clearCompanyCache();
  audit(req, 'update', 'settings', 'quote-generator', { systems: d.systems, defaults: d.defaults });
  res.json(await generatorConfig());
});

// ───────── quantity rules (Settings) ─────────

const ruleSchema = z.object({
  system: z.enum(SYSTEM_CODES), component: z.string().trim().min(1).max(200), unit: z.string().trim().min(1).max(20).default('Nos'),
  basis: z.enum(['ROOM', 'AREA', 'FLOOR', 'FLOOR_AREA', 'ENTRY', 'PROJECT', 'COMPONENT']),
  projectTypes: z.array(z.enum(PROJECT_TYPES.map((p) => p.value) as [string, ...string[]])).default([]),
  standards: z.array(z.enum(STANDARDS.map((s) => s.value) as [string, ...string[]])).default([]),
  roomTypes: z.array(z.string()).default([]), ofComponents: z.array(z.string().trim().min(1)).default([]),
  perArea: z.coerce.number().positive().nullish(), qty: z.coerce.number().min(0).default(1), minPerRoom: z.coerce.number().int().min(0).default(0),
  itemId: opt, sortOrder: z.coerce.number().int().default(0), active: z.boolean().default(true), notes: opt,
}).superRefine((v, ctx) => {
  if (['AREA', 'FLOOR_AREA'].includes(v.basis) && !v.perArea) ctx.addIssue({ code: 'custom', path: ['perArea'], message: 'Enter the m² one unit covers' });
  if (v.basis === 'COMPONENT' && !v.ofComponents.length) ctx.addIssue({ code: 'custom', path: ['ofComponents'], message: 'Name the components this one follows' });
});

r.get('/estimation-rules', requirePerm('quotations:view'), async (req, res) => {
  await ensureDefaultRules(db);
  const system = typeof req.query.system === 'string' && req.query.system ? req.query.system : null;
  const rows = await db.query.estimationRules.findMany({
    where: system ? eq(estimationRules.system, system) : undefined, orderBy: [asc(estimationRules.sortOrder), asc(estimationRules.component)],
  });
  res.json(rows.map((x) => ({ ...x, systemName: systemName(x.system) })));
});
r.post('/estimation-rules', requirePerm('settings:edit'), async (req, res) => {
  const d = ruleSchema.parse(req.body);
  const [row] = await db.insert(estimationRules).values(d).returning();
  audit(req, 'create', 'estimation_rule', row.id);
  res.status(201).json(row);
});
r.put('/estimation-rules/:id', requirePerm('settings:edit'), async (req, res) => {
  const d = ruleSchema.parse(req.body);
  const [row] = await db.update(estimationRules).set(d).where(eq(estimationRules.id, req.params.id)).returning();
  if (!row) throw notFound('Rule');
  audit(req, 'update', 'estimation_rule', row.id);
  res.json(row);
});
r.delete('/estimation-rules/:id', requirePerm('settings:edit'), async (req, res) => {
  const [row] = await db.delete(estimationRules).where(eq(estimationRules.id, req.params.id)).returning();
  if (!row) throw notFound('Rule');
  audit(req, 'delete', 'estimation_rule', row.id, { component: row.component });
  res.status(204).end();
});

// ───────── takeoffs ─────────

const lineSchema = z.object({
  key: z.string().min(1), system: z.enum(SYSTEM_CODES), component: z.string().trim().min(1), description: z.string().trim().min(1), unit: z.string().trim().min(1),
  itemId: opt, brand: opt, qty: z.coerce.number().min(0), breakup: z.record(z.string(), z.coerce.number()).nullish().transform((v) => v ?? null),
  supplyRate: z.coerce.number().min(0), installRate: z.coerce.number().min(0), costRate: z.coerce.number().min(0).nullish().transform((v) => v ?? null),
  ruleIds: z.array(z.string()).default([]), manual: z.boolean().optional(), edited: z.boolean().optional(), flags: z.array(z.string()).optional(),
});
const takeoffSchema = z.object({
  source: z.enum(['SURVEY', 'LAYOUT', 'BOQ']).default('SURVEY'),
  byFloor: z.boolean().default(false),
  clientId: opt, leadId: opt, siteId: opt, subject: opt, notes: opt,
  projectType: z.enum(PROJECT_TYPES.map((p) => p.value) as [string, ...string[]]),
  region: z.enum(['INDIA', 'GLOBAL']).default('INDIA'),
  designStandard: z.enum(STANDARDS.map((s) => s.value) as [string, ...string[]]).default('EN54'),
  exchangeRate: z.coerce.number().positive().nullish().transform((v) => v ?? null),
  systems: z.array(z.enum(SYSTEM_CODES)).min(1, 'Pick at least one system'),
  brands: z.record(z.string(), z.string()).default({}),
  floors: z.array(z.object({
    name: z.string().trim().min(1, 'Name each floor').max(80), entries: z.coerce.number().int().min(0).default(0),
    rooms: z.array(z.object({ type: z.string().min(1), count: z.coerce.number().int().min(0), areaSqm: z.coerce.number().min(0).nullish().transform((v) => v || null), label: opt, fromDrawing: z.boolean().optional() })).default([]),
    devices: z.array(z.object({
      system: z.enum(SYSTEM_CODES), component: z.string().trim().min(1, 'Name each device').max(2000), qty: z.coerce.number().min(0), unit: opt,
    })).default([]),
    layout: z.object({
      kind: z.enum(['PDF', 'DXF']), fileName: z.string().max(300), imageId: z.string().min(1), width: z.number().positive(), height: z.number().positive(),
      marks: z.array(z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), system: z.enum(SYSTEM_CODES), component: z.string().trim().min(1).max(300) })).max(5000).default([]),
      spots: z.array(spotSchema).max(1000).nullish(), symbols: z.array(symbolSchema).max(100).nullish(),
    }).nullish().transform((v) => v ?? null),
  })).default([]),
  lines: z.array(lineSchema).optional(),
  /** recount and reprice from the rules before saving */
  calculate: z.boolean().optional(),
}).superRefine((v, ctx) => {
  if (!v.clientId && !v.leadId) ctx.addIssue({ code: 'custom', path: ['clientId'], message: 'Choose a client or a lead' });
  const names = new Set<string>();
  for (const [i, f] of v.floors.entries()) {
    const k = f.name.toLowerCase();
    if (names.has(k)) ctx.addIssue({ code: 'custom', path: ['floors', i, 'name'], message: `Two floors are named "${f.name}"` });
    names.add(k);
  }
});
type TakeoffIn = z.infer<typeof takeoffSchema>;

async function prepared(d: TakeoffIn, existing?: TakeoffLine[]) {
  const currency = regionCurrency(d.region);
  const exchangeRate = currency === 'INR' ? null : d.exchangeRate;
  const base = { ...d, currency, exchangeRate, brands: Object.fromEntries(Object.entries(d.brands).filter(([k, v]) => v && d.systems.includes(k))) };
  let lines = (d.lines ?? existing ?? []) as TakeoffLine[];
  if (d.calculate || !lines.length) {
    const cfg = await generatorConfig();
    lines = await buildTakeoff(db, { ...base, lines, source: d.source, roomAreas: Object.fromEntries(cfg.roomTypes.map((x) => [x.value, x.area])) });
  }
  const { calculate: _c, ...rest } = base;
  return { ...rest, lines: lines.filter((l) => base.systems.includes(l.system)) };
}

const withNames = { client: { columns: { id: true, name: true, code: true } }, lead: { columns: { id: true, companyName: true, code: true } }, site: { columns: { id: true, name: true } } } as const;

r.get('/takeoffs', requirePerm('quotations:view'), async (req, res) => {
  const { pageSize: limit, offset } = pageParams(req.query);
  const s = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const where = s ? or(ilike(takeoffs.number, `%${s}%`), ilike(takeoffs.subject, `%${s}%`), ilike(clients.name, `%${s}%`), ilike(leads.companyName, `%${s}%`)) : undefined;
  const base = db.select({ id: takeoffs.id }).from(takeoffs).leftJoin(clients, eq(clients.id, takeoffs.clientId)).leftJoin(leads, eq(leads.id, takeoffs.leadId)).where(where);
  const ids = (await base.orderBy(desc(takeoffs.createdAt)).limit(limit).offset(offset)).map((x) => x.id);
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(takeoffs).leftJoin(clients, eq(clients.id, takeoffs.clientId)).leftJoin(leads, eq(leads.id, takeoffs.leadId)).where(where);
  const rows = ids.length ? await db.query.takeoffs.findMany({ where: (t, { inArray }) => inArray(t.id, ids), with: withNames, orderBy: [desc(takeoffs.createdAt)] }) : [];
  const qIds = rows.map((x) => x.quotationId).filter((x): x is string => !!x);
  const qs = qIds.length ? await db.query.quotations.findMany({ where: (q, { inArray }) => inArray(q.id, qIds), columns: { id: true, number: true, status: true, total: true, currency: true } }) : [];
  res.json({
    data: rows.map(({ lines, floors, ...x }) => ({
      ...x, lineCount: lines.length, floorCount: floors.length, quotation: qs.find((q) => q.id === x.quotationId) ?? null,
    })),
    total: n,
  });
});

r.get('/takeoffs/:id', requirePerm('quotations:view'), async (req, res) => {
  const t = await db.query.takeoffs.findFirst({ where: eq(takeoffs.id, req.params.id), with: withNames });
  if (!t) throw notFound('Takeoff');
  const quotation = t.quotationId ? await db.query.quotations.findFirst({ where: eq(quotations.id, t.quotationId), columns: { id: true, number: true, status: true, total: true, currency: true } }) : null;
  res.json({ ...t, quotation });
});

r.post('/takeoffs', requirePerm('quotations:create'), async (req, res) => {
  const d = takeoffSchema.parse(req.body);
  const v = await prepared(d);
  const [row] = await db.insert(takeoffs).values({ ...v, number: await nextNumber(db, 'TAKEOFF'), createdById: req.user.id }).returning();
  audit(req, 'create', 'takeoff', row.id);
  res.status(201).json(row);
});

r.put('/takeoffs/:id', requirePerm('quotations:edit'), async (req, res) => {
  const t0 = await db.query.takeoffs.findFirst({ where: eq(takeoffs.id, req.params.id) });
  if (!t0) throw notFound('Takeoff');
  const d = takeoffSchema.parse(req.body);
  const v = await prepared(d, t0.lines);
  const [row] = await db.update(takeoffs).set(v).where(eq(takeoffs.id, t0.id)).returning();
  audit(req, 'update', 'takeoff', row.id, d.calculate ? { calculated: true } : undefined);
  res.json(row);
});

r.delete('/takeoffs/:id', requirePerm('quotations:delete'), async (req, res) => {
  const t = await db.query.takeoffs.findFirst({ where: eq(takeoffs.id, req.params.id) });
  if (!t) throw notFound('Takeoff');
  if (t.quotationId) throw badRequest('A quotation was made from this takeoff — it cannot be deleted');
  await db.delete(takeoffs).where(eq(takeoffs.id, t.id));
  audit(req, 'delete', 'takeoff', t.id, { number: t.number });
  res.status(204).end();
});

/** The latest version of a quotation (following revisions). */
async function latestVersion(tx: Tx, id: string) {
  let q = await tx.query.quotations.findFirst({ where: eq(quotations.id, id) });
  for (let i = 0; q && q.status === 'REVISED' && i < 50; i++) {
    const next = await tx.query.quotations.findFirst({ where: eq(quotations.parentId, q.id), orderBy: [desc(quotations.revision)] });
    if (!next) break;
    q = next;
  }
  return q;
}

/**
 * Takeoff → quotation. The first time it makes a new project quotation; afterwards it updates that quotation (a draft or one
 * awaiting approval is changed in place; one already sent becomes the next revision R1, R2 …).
 */
r.post('/takeoffs/:id/quotation', requirePerm('quotations:create'), async (req, res) => {
  const t = await db.query.takeoffs.findFirst({ where: eq(takeoffs.id, req.params.id) });
  if (!t) throw notFound('Takeoff');
  const lines = t.lines.filter((l) => l.qty > 0 && t.systems.includes(l.system));
  if (!lines.length) throw badRequest('The takeoff has no quantities yet — add floors and rooms, then calculate');
  if (t.currency !== 'INR' && !t.exchangeRate) throw badRequest('Enter the exchange rate (₹ per US$) for a global project');
  const order = (code: string) => GENERATOR_SYSTEMS.findIndex((s) => s.code === code);
  const sorted = [...lines].sort((a, b) => order(a.system) - order(b.system));
  const rows = sorted.map((l) => ({
    itemId: l.itemId, description: l.description, unit: l.unit, qty: l.qty, rate: r2(l.supplyRate + l.installRate),
    supplyRate: l.supplyRate, installRate: l.installRate, system: systemName(l.system), section: null, breakup: t.byFloor ? l.breakup : null, discountPct: 0,
    costRate: l.costRate, gstRate: undefined as number | undefined,
  }));
  const usedSystems = [...new Set(sorted.map((l) => l.system))];
  const systems: QuoteSystem[] = usedSystems.map((s) => ({ name: systemName(s), fileName: null, sheet: null, importedAt: new Date().toISOString(), importedBy: req.user.name }));
  const out = await db.transaction(async (tx) => {
    const company = await getCompany();
    const pos = t.clientId ? (await resolvePlaceOfSupply(tx, t.clientId, t.siteId)).placeOfSupply : company.stateCode;
    const { rows: priced, totals: t0 } = await priceLines(tx, exportLines(rows as (LineIn & { costRate: number | null })[], t.currency), pos !== company.stateCode);
    const totals = inCurrency(t0, t.currency);
    const header = {
      clientId: t.clientId, leadId: t.leadId, siteId: t.siteId, subject: t.subject, placeOfSupply: pos, currency: t.currency,
      exchangeRate: t.currency === 'INR' ? null : t.exchangeRate, systems, rateDisplay: 'SPLIT', projectType: t.projectType, region: t.region,
      designStandard: t.designStandard, takeoffId: t.id, ...totals,
    };
    let q = t.quotationId ? await latestVersion(tx, t.quotationId) : undefined;
    let mode: 'NEW' | 'UPDATED' | 'REVISED' = 'NEW';
    if (q && q.status === 'CONVERTED') throw badRequest(`${q.number} is already an order — start a new takeoff for further changes`);
    if (q) {
      if (!['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(q.status)) { q = await reviseQuote(tx, q.id, req.user.id); mode = 'REVISED'; } else mode = 'UPDATED';
      await tx.delete(quotationItems).where(eq(quotationItems.quotationId, q.id));
      [q] = await tx.update(quotations).set({ ...header, status: q.status === 'APPROVED' ? 'DRAFT' : q.status }).where(eq(quotations.id, q.id)).returning();
    } else {
      const date = new Date();
      [q] = await tx.insert(quotations).values({
        ...header, number: await nextNumber(tx, 'QUOTATION', date), date, validUntil: new Date(date.getTime() + (await generatorConfig()).defaults.validityDays * 864e5),
        terms: company.quoteTerms, notes: `Made with the quote generator from takeoff ${t.number}.`, createdById: req.user.id,
      }).returning();
      if (t.leadId) await tx.update(leads).set({ status: 'QUOTED' }).where(eq(leads.id, t.leadId));
    }
    await tx.insert(quotationItems).values(priced.map(({ paymentTerms: _p, ...l }, i) => ({ ...l, quotationId: q!.id, costRate: rows[i].costRate ?? null })));
    await tx.update(takeoffs).set({ quotationId: q.id, status: 'QUOTED' }).where(eq(takeoffs.id, t.id));
    return { q, mode };
  });
  audit(req, out.mode === 'NEW' ? 'create' : out.mode === 'REVISED' ? 'revise' : 'update', 'quotation', out.q.id, { takeoff: t.number });
  res.status(out.mode === 'NEW' ? 201 : 200).json({ id: out.q.id, number: out.q.number, status: out.q.status, total: out.q.total, currency: out.q.currency, mode: out.mode });
});

export default r;
