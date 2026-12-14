/**
 * Client BOQs → quotations. A BOQ workbook (one sheet per system, often with a Summary) becomes a project quotation, adds a
 * system to one, or replaces its systems in a new revision (R1, R2 …) when the client sends a revised BOQ. Lines are not linked to
 * inventory here; that is done on the order after conversion.
 */
import { Router } from 'express';
import multer from 'multer';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, type Tx } from '../db';
import { importJobs, quotationItems, quotations, type QuoteSystem } from '../db/schema';
import { audit } from '../lib/audit';
import { badRequest, notFound } from '../lib/http';
import { inCurrency } from '../lib/gst';
import { nextNumber } from '../lib/numbering';
import { requirePerm, type AuthUser } from '../middleware/auth';
import { parseClientBoq, type ClientBoq } from '../import/clientBoq';
import { getCompany, resolvePlaceOfSupply } from '../services/company';
import { priceLines, type LineIn } from '../services/lines';
import { exportLines } from '../services/orders';
import { validateTerms } from '../services/billing';
import { reviseQuote } from './sales';

const r = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const EDITABLE = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'];
type Item = typeof quotationItems.$inferSelect;

async function loadJob(id: string) {
  const job = await db.query.importJobs.findFirst({ where: eq(importJobs.id, id) });
  if (!job || job.kind !== 'boq') throw notFound('BOQ upload');
  return { job, doc: job.rows[0] as unknown as ClientBoq };
}

/** Read the workbook and show what it holds — nothing is saved to a quotation yet. */
r.post('/boq-imports/parse', requirePerm('quotations:create'), upload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Choose the BOQ file');
  const doc = await parseClientBoq(req.file.buffer, req.file.originalname);
  const [job] = await db.insert(importJobs).values({ kind: 'boq', fileName: req.file.originalname, headers: [], mapping: {}, options: {}, rows: [doc as unknown as Record<string, unknown>], createdById: req.user.id }).returning();
  res.status(201).json({ id: job.id, fileName: job.fileName, doc });
});

const lineEdit = z.object({
  key: z.string(), include: z.boolean(), description: z.string().trim().min(1, 'A line needs a description'), unit: z.string().trim().min(1).default('Nos'),
  qty: z.coerce.number().min(0), supplyRate: z.coerce.number().min(0).nullish(), installRate: z.coerce.number().min(0).nullish(), rate: z.coerce.number().min(0).nullish(),
});
const commitSchema = z.object({
  /** NEW = a new project quotation; ADD = into an open quotation (a system with the same name is replaced); REVISE = next revision with these systems replaced */
  mode: z.enum(['NEW', 'ADD', 'REVISE']),
  quotationId: z.string().nullish(),
  clientId: z.string().nullish(), leadId: z.string().nullish(), siteId: z.string().nullish(),
  subject: z.string().trim().nullish(), date: z.coerce.date().optional(), validUntil: z.coerce.date().nullish(),
  gstRate: z.coerce.number().min(0).max(40).default(18), hsnSac: z.string().trim().nullish(),
  paymentTerms: z.array(z.object({ stage: z.enum(['ADVANCE', 'DELIVERY', 'INSTALLATION', 'TESTING', 'COMMISSIONING', 'HANDOVER']), percent: z.coerce.number() })).nullish(),
  terms: z.string().nullish(), notes: z.string().nullish(), rateDisplay: z.enum(['SPLIT', 'COMBINED']).optional(),
  sheets: z.array(z.object({ sheet: z.string(), include: z.boolean(), system: z.string().trim().min(1, 'Name each system').max(200), lines: z.array(lineEdit).optional() })).min(1),
});

const nkey = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const lineKey = (l: { system: string | null; srNo: string | null; description: string }) => `${nkey(l.system)}|${l.srNo ? nkey(l.srNo) : `d:${nkey(l.description).slice(0, 120)}`}`;

type Row = LineIn & { costRate?: number | null; costVendorId?: string | null; costVendor?: string | null };
const fromItem = (l: Item): Row => ({
  itemId: l.itemId, description: l.description, hsnSac: l.hsnSac, unit: l.unit, qty: Number(l.qty), rate: Number(l.rate), discountPct: Number(l.discountPct), gstRate: Number(l.gstRate),
  system: l.system, section: l.section, srNo: l.srNo, supplyRate: l.supplyRate, installRate: l.installRate, remarks: l.remarks, breakup: l.breakup,
  costRate: l.costRate, costVendorId: l.costVendorId, costVendor: l.costVendor,
});

/** Replaces all lines of a quotation (priced again) and its totals. */
async function writeLines(tx: Tx, q: typeof quotations.$inferSelect, rows: Row[], patch: Partial<typeof quotations.$inferInsert>) {
  if (!rows.length) throw badRequest('The quotation would have no lines');
  const company = await getCompany();
  const interState = (patch.placeOfSupply ?? q.placeOfSupply) !== company.stateCode;
  const { rows: priced, totals: t0 } = await priceLines(tx, exportLines(rows, q.currency), interState);
  const totals = inCurrency(t0, q.currency);
  await tx.delete(quotationItems).where(eq(quotationItems.quotationId, q.id));
  await tx.insert(quotationItems).values(priced.map(({ paymentTerms: _p, ...l }, i) => ({
    ...l, quotationId: q.id, costRate: rows[i].costRate ?? null, costVendorId: rows[i].costVendorId ?? null, costVendor: rows[i].costVendor ?? null,
  })));
  const [nq] = await tx.update(quotations).set({ ...patch, ...totals }).where(eq(quotations.id, q.id)).returning();
  return nq;
}

/** The lines of the chosen sheets, as the user corrected them in the preview. */
function sheetRows(doc: ClientBoq, d: z.infer<typeof commitSchema>) {
  const out: { system: string; sheet: (typeof doc.sheets)[number]; rows: Row[] }[] = [];
  const names = new Set<string>();
  for (const s of d.sheets.filter((x) => x.include)) {
    const sh = doc.sheets.find((x) => x.sheet === s.sheet);
    if (!sh) throw badRequest(`Sheet "${s.sheet}" is not in the file`);
    if (names.has(nkey(s.system))) throw badRequest(`Two sheets are named "${s.system}" — give each system its own name`);
    names.add(nkey(s.system));
    const edits = new Map((s.lines ?? []).map((l) => [l.key, l]));
    const rows: Row[] = [];
    for (const l of sh.lines) {
      const e = edits.get(l.key);
      if (!(e ? e.include : l.include)) continue;
      const split = sh.split;
      const sR = r2(e?.supplyRate ?? l.supplyRate ?? 0), iR = r2(e?.installRate ?? l.installRate ?? 0);
      rows.push({
        itemId: null, description: e?.description ?? l.description, unit: e?.unit ?? l.unit, qty: e?.qty ?? l.qty,
        rate: split ? r2(sR + iR) : r2(e?.rate ?? l.rate), supplyRate: split ? sR : null, installRate: split ? iR : null,
        discountPct: 0, gstRate: d.gstRate, hsnSac: d.hsnSac || null,
        system: s.system, section: l.section, srNo: l.srNo, remarks: l.remarks, breakup: l.breakup,
      });
    }
    if (!rows.length) throw badRequest(`"${s.system}" has no lines to include`);
    out.push({ system: s.system, sheet: sh, rows });
  }
  if (!out.length) throw badRequest('Choose at least one sheet');
  return out;
}

/** Old lines of the same system keep what was entered on the quotation: inventory link, HSN, GST, purchase rate / vendor. */
function carryOver(rows: Row[], old: Item[]) {
  const byKey = new Map(old.map((l) => [lineKey(l), l]));
  return rows.map((r0) => {
    const o = byKey.get(lineKey({ system: r0.system ?? null, srNo: r0.srNo ?? null, description: r0.description ?? '' }));
    return o ? { ...r0, itemId: o.itemId, hsnSac: o.hsnSac ?? r0.hsnSac, gstRate: Number(o.gstRate), discountPct: Number(o.discountPct), costRate: o.costRate, costVendorId: o.costVendorId, costVendor: o.costVendor } : r0;
  });
}

/** Lines of a quotation with the given systems replaced (in place) or added at the end. */
function merged(q: { systems: QuoteSystem[] | null }, items: Item[], incoming: { system: string; sheet: ClientBoq['sheets'][number]; rows: Row[] }[], doc: ClientBoq, user: AuthUser) {
  const systems: QuoteSystem[] = [...(q.systems ?? [])];
  for (const s of incoming) {
    const entry: QuoteSystem = {
      name: s.system, fileName: doc.fileName, sheet: s.sheet.sheet, documentNo: s.sheet.documentNo, docDate: s.sheet.date,
      client: s.sheet.client.supply != null || s.sheet.client.install != null || s.sheet.client.total != null ? s.sheet.client : s.sheet.summary,
      importedAt: new Date().toISOString(), importedBy: user.name,
    };
    const i = systems.findIndex((x) => nkey(x.name) === nkey(s.system));
    if (i >= 0) systems[i] = entry; else systems.push(entry);
  }
  const incomingBy = new Map(incoming.map((s) => [nkey(s.system), s]));
  // lines not under a system (an ordinary quotation's own lines, or added by hand) stay first
  const rows: Row[] = items.filter((l) => !l.system || !systems.some((s) => nkey(s.name) === nkey(l.system))).map(fromItem);
  for (const s of systems) {
    const inc = incomingBy.get(nkey(s.name));
    const own = items.filter((l) => nkey(l.system) === nkey(s.name));
    rows.push(...(inc ? carryOver(inc.rows, own) : own.map(fromItem)));
  }
  return { systems, rows };
}

r.post('/boq-imports/:id/commit', requirePerm('quotations:create'), async (req, res) => {
  const d = commitSchema.parse(req.body);
  const { job, doc } = await loadJob(req.params.id);
  if (d.paymentTerms?.length) validateTerms(d.paymentTerms);
  const incoming = sheetRows(doc, d);
  const sheetNotes = incoming.filter((s) => s.sheet.notes).map((s) => `${s.system}: ${s.sheet.notes}`);
  const out = await db.transaction(async (tx) => {
    let before: Item[] = [];
    let fromNumber: string | null = null;
    if (d.mode === 'NEW') {
      if (!d.clientId && !d.leadId) throw badRequest('Choose the client (or a lead)');
      const company = await getCompany();
      const pos = d.clientId ? (await resolvePlaceOfSupply(tx, d.clientId, d.siteId ?? null)).placeOfSupply : company.stateCode;
      const date = d.date ?? new Date();
      const [q] = await tx.insert(quotations).values({
        number: await nextNumber(tx, 'QUOTATION', date), date, validUntil: d.validUntil ?? new Date(date.getTime() + 30 * 864e5),
        clientId: d.clientId || null, leadId: d.leadId || null, siteId: d.siteId || null,
        subject: d.subject || doc.project || null, placeOfSupply: pos, paymentTerms: d.paymentTerms?.length ? d.paymentTerms : null,
        terms: d.terms ?? doc.terms ?? company.quoteTerms, rateDisplay: d.rateDisplay ?? 'SPLIT',
        notes: [d.notes, `Made from the client's BOQ ${doc.fileName}.`, ...sheetNotes].filter(Boolean).join('\n'),
        createdById: req.user.id, systems: [],
      }).returning();
      const m = merged(q, [], incoming, doc, req.user);
      const nq = await writeLines(tx, q, m.rows, { systems: m.systems });
      return { q: nq, before, fromNumber };
    }
    if (!d.quotationId) throw badRequest('Choose the quotation');
    const q0 = await tx.query.quotations.findFirst({ where: eq(quotations.id, d.quotationId), with: { items: { orderBy: [asc(quotationItems.sortOrder)] } } });
    if (!q0) throw notFound('Quotation');
    if (d.mode === 'ADD' && !EDITABLE.includes(q0.status)) throw badRequest(`${q0.number} is ${q0.status.toLowerCase().replace('_', ' ')} — upload the BOQ as a new revision instead`);
    before = q0.items;
    fromNumber = q0.number;
    const target = d.mode === 'REVISE' ? await reviseQuote(tx, q0.id, req.user.id) : q0;
    const items = d.mode === 'REVISE' ? await tx.query.quotationItems.findMany({ where: eq(quotationItems.quotationId, target.id), orderBy: [asc(quotationItems.sortOrder)] }) : q0.items;
    const m = merged(target, items, incoming, doc, req.user);
    const notes = sheetNotes.filter((n) => !(target.notes ?? '').includes(n));
    const nq = await writeLines(tx, target, m.rows, {
      systems: m.systems, status: target.status === 'APPROVED' ? 'DRAFT' : target.status,
      ...(notes.length ? { notes: [target.notes, ...notes].filter(Boolean).join('\n') } : {}),
      ...(d.rateDisplay ? { rateDisplay: d.rateDisplay } : {}),
    });
    return { q: nq, before, fromNumber };
  });
  await db.update(importJobs).set({ status: 'DONE', summary: { quotationId: out.q.id, number: out.q.number, mode: d.mode } }).where(eq(importJobs.id, job.id));
  audit(req, d.mode === 'REVISE' ? 'revise' : d.mode === 'NEW' ? 'create' : 'boq_add', 'quotation', out.q.id, { file: doc.fileName, systems: incoming.map((s) => s.system), from: d.quotationId ?? undefined });
  const after = await db.query.quotationItems.findMany({ where: eq(quotationItems.quotationId, out.q.id), orderBy: [asc(quotationItems.sortOrder)] });
  res.status(201).json({ id: out.q.id, number: out.q.number, status: out.q.status, total: out.q.total, diff: d.mode === 'NEW' ? null : compare(out.before, after, out.fromNumber!, out.q.number) });
});

type Side = { qty: number; unit: string; rate: number; supplyRate: number | null; installRate: number | null; taxable: number; description: string };
const side = (l: Item): Side => ({ qty: Number(l.qty), unit: l.unit, rate: Number(l.rate), supplyRate: l.supplyRate, installRate: l.installRate, taxable: Number(l.taxable), description: l.description });
const sums = (ls: Item[]) => ({
  supply: r2(ls.reduce((a, l) => a + (l.supplyRate != null || l.installRate != null ? Number(l.qty) * Number(l.supplyRate ?? 0) : Number(l.taxable)), 0)),
  install: r2(ls.reduce((a, l) => a + Number(l.qty) * Number(l.installRate ?? 0), 0)),
  total: r2(ls.reduce((a, l) => a + Number(l.taxable), 0)),
});

/** What changed between two versions of a quotation, system by system and line by line (matched on the client's Sr. No.). */
export function compare(a: Item[], b: Item[], fromNumber: string, toNumber: string) {
  const names: string[] = [];
  for (const l of [...a, ...b]) { const n = l.system ?? ''; if (!names.some((x) => nkey(x) === nkey(n))) names.push(n); }
  const systems = names.map((name) => {
    const A = a.filter((l) => nkey(l.system) === nkey(name)), B = b.filter((l) => nkey(l.system) === nkey(name));
    const am = new Map(A.map((l) => [lineKey(l), l])), bm = new Map(B.map((l) => [lineKey(l), l]));
    const added = B.filter((l) => !am.has(lineKey(l))).map((l) => ({ srNo: l.srNo, ...side(l) }));
    const removed = A.filter((l) => !bm.has(lineKey(l))).map((l) => ({ srNo: l.srNo, ...side(l) }));
    const changed: { srNo: string | null; description: string; unit: string; fields: string[]; from: Side; to: Side }[] = [];
    let same = 0;
    for (const l of B) {
      const o = am.get(lineKey(l));
      if (!o) continue;
      const f: string[] = [];
      if (Math.abs(Number(o.qty) - Number(l.qty)) > 1e-9) f.push('qty');
      if (Math.abs(Number(o.rate) - Number(l.rate)) > 0.005 || Math.abs(Number(o.supplyRate ?? 0) - Number(l.supplyRate ?? 0)) > 0.005 || Math.abs(Number(o.installRate ?? 0) - Number(l.installRate ?? 0)) > 0.005) f.push('rate');
      if (nkey(o.description) !== nkey(l.description)) f.push('description');
      if (nkey(o.unit) !== nkey(l.unit)) f.push('unit');
      if (f.length) changed.push({ srNo: l.srNo, description: l.description, unit: l.unit, fields: f, from: side(o), to: side(l) }); else same++;
    }
    return { name: name || 'Other items', status: !A.length ? 'ADDED' : !B.length ? 'REMOVED' : added.length || removed.length || changed.length ? 'CHANGED' : 'SAME', from: sums(A), to: sums(B), added, removed, changed, unchanged: same };
  });
  return { from: { number: fromNumber, ...sums(a) }, to: { number: toNumber, ...sums(b) }, systems };
}

/** Compare a quotation with another version (default: the revision it was made from). */
r.get('/quotations/:id/compare', requirePerm('quotations:view'), async (req, res) => {
  const q = await db.query.quotations.findFirst({ where: eq(quotations.id, req.params.id), with: { items: { orderBy: [asc(quotationItems.sortOrder)] } } });
  if (!q) throw notFound('Quotation');
  const otherId = typeof req.query.with === 'string' && req.query.with ? req.query.with : q.parentId;
  if (!otherId) throw badRequest('This is the first version — there is nothing to compare it with');
  const o = await db.query.quotations.findFirst({ where: eq(quotations.id, otherId), with: { items: { orderBy: [asc(quotationItems.sortOrder)] } } });
  if (!o) throw notFound('Quotation to compare with');
  const older = o.revision <= q.revision ? o : q, newer = older === o ? q : o;
  res.json(compare(older.items, newer.items, older.number, newer.number));
});

/** Versions of a quotation (all revisions of the same number) — for choosing what to compare. */
r.get('/quotations/:id/versions', requirePerm('quotations:view'), async (req, res) => {
  const q = await db.query.quotations.findFirst({ where: eq(quotations.id, req.params.id), columns: { number: true } });
  if (!q) throw notFound('Quotation');
  const base = q.number.replace(/-R\d+$/, '');
  const all = await db.query.quotations.findMany({ columns: { id: true, number: true, revision: true, status: true, taxable: true, date: true }, where: (t, { or, eq: e, like }) => or(e(t.number, base), like(t.number, `${base}-R%`)), orderBy: [asc(quotations.revision)] });
  res.json(all);
});

/** Supply and installation rates printed in two columns, or as one unit rate. */
r.patch('/quotations/:id/rate-display', requirePerm('quotations:edit'), async (req, res) => {
  const { rateDisplay } = z.object({ rateDisplay: z.enum(['SPLIT', 'COMBINED']) }).parse(req.body);
  const [q] = await db.update(quotations).set({ rateDisplay }).where(eq(quotations.id, req.params.id)).returning({ id: quotations.id, rateDisplay: quotations.rateDisplay });
  if (!q) throw notFound('Quotation');
  res.json(q);
});

/** Remove a system (and its lines) from an open quotation, or rename it. */
r.post('/quotations/:id/systems', requirePerm('quotations:edit'), async (req, res) => {
  const d = z.object({ action: z.enum(['remove', 'rename', 'move']), name: z.string().min(1), to: z.string().trim().min(1).max(200).nullish(), dir: z.enum(['up', 'down']).nullish() }).parse(req.body);
  const out = await db.transaction(async (tx) => {
    const q = await tx.query.quotations.findFirst({ where: eq(quotations.id, req.params.id), with: { items: { orderBy: [asc(quotationItems.sortOrder)] } } });
    if (!q) throw notFound('Quotation');
    if (!EDITABLE.includes(q.status)) throw badRequest(`${q.number} is ${q.status.toLowerCase().replace('_', ' ')} — make a revision to change it`);
    const systems = [...(q.systems ?? [])];
    const i = systems.findIndex((s) => nkey(s.name) === nkey(d.name));
    if (i < 0) throw notFound('System');
    const status = q.status === 'APPROVED' ? 'DRAFT' : q.status;
    if (d.action === 'rename') {
      if (!d.to) throw badRequest('Enter the new name');
      if (systems.some((s, j) => j !== i && nkey(s.name) === nkey(d.to))) throw badRequest(`There is already a system called "${d.to}"`);
      const from = systems[i].name;
      systems[i] = { ...systems[i], name: d.to };
      for (const l of q.items) if (nkey(l.system) === nkey(from)) await tx.update(quotationItems).set({ system: d.to }).where(eq(quotationItems.id, l.id));
      await tx.update(quotations).set({ systems }).where(eq(quotations.id, q.id));
      return { id: q.id };
    }
    if (d.action === 'move') {
      const j = d.dir === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= systems.length) return { id: q.id };
      [systems[i], systems[j]] = [systems[j], systems[i]];
      const rows = [...q.items.filter((l) => !l.system || !systems.some((s) => nkey(s.name) === nkey(l.system))), ...systems.flatMap((s) => q.items.filter((l) => nkey(l.system) === nkey(s.name)))];
      for (const [k, l] of rows.entries()) await tx.update(quotationItems).set({ sortOrder: k }).where(eq(quotationItems.id, l.id));
      await tx.update(quotations).set({ systems }).where(eq(quotations.id, q.id));
      return { id: q.id };
    }
    const name = systems[i].name;
    systems.splice(i, 1);
    await writeLines(tx, q, q.items.filter((l) => nkey(l.system) !== nkey(name)).map(fromItem), { systems, status });
    return { id: q.id };
  });
  audit(req, `system_${d.action}`, 'quotation', out.id, { name: d.name, to: d.to ?? undefined });
  res.json(out);
});

export default r;
