import { Router, type Request, type Response } from 'express';
import { markRequisitionUsed, requisitionForDoc } from '../services/requisitions';
import { and, desc, eq, ilike, inArray, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { isSuperAdminPerms } from '../lib/loginPolicy';
import { db, type Tx } from '../db';
import {
  auditLogs, users, invoices, clients, departments, deliveryChallanItems, items, requisitions, vendors, deliveryChallans, leads, quotationItems, quotations, salesOrderItems, salesOrders, sites,
} from '../db/schema';
import { rel, textSearch } from '../lib/search';
import { audit } from '../lib/audit';
import { notifyPermission, notifyUsers } from '../lib/notify';
import { badRequest, forbidden, notFound, pageParams } from '../lib/http';
import { calcTotals, CURRENCIES, inCurrency, r3 } from '../lib/gst';
import { nextCode, nextNumber } from '../lib/numbering';
import { pdfToBuffer } from '../lib/pdf';
import { can, requirePerm, type AuthUser } from '../middleware/auth';
import { orderBillingStatus, STAGES, validateTerms } from '../services/billing';
import type { MilestoneStage } from '../db/schema';
import { getCompany, resolvePlaceOfSupply } from '../services/company';
import { challanPdf, orderPdf, quotationPdf } from '../services/documents';
import { proposalPdf } from '../services/proposal';
import { boqFields, lineSchema, priceLines } from '../services/lines';
import { postStock } from '../services/stock';
import { absorbOrders, autoAccessoryLines, mergeOrders, PreviewRollback } from '../services/orderMerge';
import { costingConfig, costingSummary, isServiceLine, purchaseHistory, serviceItemIds, summaryText } from '../services/quoteCosting';
import { materialKey, projectMaterialStatus } from '../services/projectStatus';
import { accessoryTemplate, sheetFromQuote } from './accessories';
import { createSalesOrder, editDraftOrder, editSalesOrder, exportLines, notifyOrderCreated, orderEditSchema, orderSchema, recalcOrder } from '../services/orders';

import { enforceRule } from '../services/workflow';
const r = Router();
const termsSchema = z.array(z.object({ stage: z.enum(['ADVANCE', 'DELIVERY', 'INSTALLATION', 'TESTING', 'COMMISSIONING', 'HANDOVER']), percent: z.coerce.number() }));
const opt = z.string().trim().nullish().transform((v) => (v === '' ? null : v));

export async function sendPdf(res: Response, doc: PDFKit.PDFDocument, filename: string, download = false) {
  const buf = await pdfToBuffer(doc);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${filename.replace(/[^\w.-]+/g, '_')}"`);
  res.send(buf);
}

function listWhere(conds: (SQL | undefined)[]) {
  const c = conds.filter((x): x is SQL => !!x);
  return c.length ? and(...c) : undefined;
}
const qs = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

// ═══════════════════════ Quotations ═══════════════════════

const quoteSchema = z.object({
  clientId: opt, leadId: opt, siteId: opt, date: z.coerce.date().optional(), validUntil: z.coerce.date().nullish(),
  subject: opt, placeOfSupply: opt, paymentTerms: termsSchema.nullish(), terms: opt, notes: opt, requisitionId: opt,
  currency: z.enum(CURRENCIES).default('INR'), exchangeRate: z.coerce.number().positive().nullish(),
  lines: z.array(lineSchema.extend({ costRate: z.coerce.number().min(0).nullish(), costVendorId: opt, costVendor: opt })).min(1, 'Add at least one line'),
  costing: z.object({
    manpower: z.array(z.object({ role: z.string(), label: z.string(), dayRate: z.coerce.number().min(0), people: z.coerce.number().min(0), days: z.coerce.number().min(0) })).default([]),
    transport: z.array(z.object({ label: z.string().min(1), amount: z.coerce.number().min(0) })).default([]),
    serviceCost: z.coerce.number().min(0).nullish(), serviceNote: opt,
    maintenance: z.object({
      visits: z.coerce.number().min(0), duration: z.enum(['FULL', 'HALF']), people: z.coerce.number().min(0),
      role: z.string(), label: z.string(), dayRate: z.coerce.number().min(0),
    }).nullish(),
    other: z.array(z.object({ label: z.string().min(1), amount: z.coerce.number().min(0) })).default([]),
  }).nullish(),
});

/** Internal cost fields of a quotation's lines (same order as the priced rows). */
async function costFields(lines: z.infer<typeof quoteSchema>['lines'], user: AuthUser, existing?: { items: { itemId: string | null; description: string; costRate: number | null; costVendorId: string | null; costVendor: string | null }[] } | null) {
  if (can(user, 'quotations:costing')) {
    const ids = [...new Set(lines.map((l) => l.costVendorId).filter((x): x is string => !!x))];
    const names = ids.length ? new Map((await db.select({ id: vendors.id, name: vendors.name }).from(vendors).where(inArray(vendors.id, ids))).map((v) => [v.id, v.name])) : new Map<string, string>();
    return lines.map((l) => ({ costRate: l.costRate ?? null, costVendorId: l.costVendorId ?? null, costVendor: (l.costVendorId ? names.get(l.costVendorId) : null) ?? l.costVendor ?? null }));
  }
  // someone without costing rights edited the quotation: keep the costs already entered
  return lines.map((l) => {
    const old = existing?.items.find((i) => i.itemId === (l.itemId ?? null) && (l.itemId || i.description === l.description));
    return { costRate: old?.costRate ?? null, costVendorId: old?.costVendorId ?? null, costVendor: old?.costVendor ?? null };
  });
}

async function quoteTaxContext(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], d: z.infer<typeof quoteSchema>) {
  if (!d.clientId && !d.leadId) throw badRequest('Choose a client or a lead');
  const company = await getCompany();
  if (d.clientId) {
    const ctx = await resolvePlaceOfSupply(tx, d.clientId, d.siteId);
    const pos = d.placeOfSupply ?? ctx.placeOfSupply;
    return { placeOfSupply: pos, interState: pos !== company.stateCode };
  }
  const pos = d.placeOfSupply ?? company.stateCode;
  return { placeOfSupply: pos, interState: pos !== company.stateCode };
}

r.get('/quotations', requirePerm('quotations:view'), async (req, res) => {
  const { pageSize, offset, search } = pageParams(req.query);
  const where = listWhere([
    qs(req.query.status) ? eq(quotations.status, qs(req.query.status)!) : undefined,
    qs(req.query.clientId) ? eq(quotations.clientId, qs(req.query.clientId)!) : undefined,
    qs(req.query.leadId) ? eq(quotations.leadId, qs(req.query.leadId)!) : undefined,
    textSearch(search, [quotations.number, quotations.subject], [rel(quotations.clientId, clients, clients.id, clients.name, clients.code), rel(quotations.siteId, sites, sites.id, sites.name, sites.code, sites.city), rel(quotations.leadId, leads, leads.id, leads.companyName)]),
  ]);
  const [data, total] = await Promise.all([
    db.query.quotations.findMany({
      where, limit: pageSize, offset, orderBy: [desc(quotations.date), desc(quotations.number)],
      with: { client: { columns: { id: true, name: true } }, lead: { columns: { id: true, companyName: true } }, site: { columns: { id: true, name: true } } },
    }),
    db.$count(quotations, where),
  ]);
  res.json({ data, total });
});

r.get('/quotations/:id', requirePerm('quotations:view'), async (req, res) => {
  const q = await db.query.quotations.findFirst({
    where: eq(quotations.id, req.params.id),
    with: { items: { orderBy: [quotationItems.sortOrder] }, client: true, lead: true, site: true },
  });
  if (!q) throw notFound('Quotation');
  if (!can(req.user, 'quotations:costing') && !can(req.user, 'quotations:approve')) {
    // costs and margins are for Sales / management only
    const { costing: _c, ...rest } = q;
    return res.json({ ...rest, history: await quoteHistory(q), items: q.items.map(({ costRate: _r, costVendorId: _v, costVendor: _n, ...i }) => i) });
  }
  const cfg = await costingConfig();
  res.json({ ...q, history: await quoteHistory(q), costingSummary: costingSummary(q, q.items, cfg.minGpPct, await serviceItemIds(db, q.items)) });
});

const QUOTE_ACTION: Record<string, string> = { PENDING_APPROVAL: 'Submitted for approval', APPROVED: 'Approved', DRAFT: 'Sent back', SENT: 'Marked sent to client', ACCEPTED: 'Client accepted', REJECTED: 'Client rejected' };
/** Who did what on this quotation and its earlier revisions — approvals, send-backs with the approver's remarks, price changes. */
async function quoteHistory(q: { id: string; parentId: string | null; number: string }) {
  const chain: { id: string; number: string }[] = [{ id: q.id, number: q.number }];
  let parent = q.parentId;
  while (parent && chain.length < 20) {
    const p = await db.query.quotations.findFirst({ where: eq(quotations.id, parent), columns: { id: true, number: true, parentId: true } });
    if (!p) break;
    chain.push({ id: p.id, number: p.number }); parent = p.parentId;
  }
  const numberOf = new Map(chain.map((c) => [c.id, c.number]));
  const logs = await db.select({ entityId: auditLogs.entityId, action: auditLogs.action, userId: auditLogs.userId, data: auditLogs.data, at: auditLogs.createdAt }).from(auditLogs)
    .where(and(eq(auditLogs.entity, 'quotation'), inArray(auditLogs.entityId, chain.map((c) => c.id)), inArray(auditLogs.action, ['status', 'adjust_prices', 'revise', 'create']))).orderBy(desc(auditLogs.createdAt)).limit(100);
  const ids = [...new Set(logs.map((l) => l.userId).filter((x): x is string => !!x))];
  const names = new Map((ids.length ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : []).map((u) => [u.id, u.name]));
  return logs.map((l) => {
    const d = (l.data ?? {}) as { from?: string; to?: string; comment?: string | null; percent?: number };
    const label = l.action === 'status' ? (d.to === 'DRAFT' && d.from !== 'PENDING_APPROVAL' ? 'Reopened' : QUOTE_ACTION[d.to ?? ''] ?? d.to ?? 'Status changed')
      : l.action === 'adjust_prices' ? `Prices changed by ${d.percent != null && d.percent > 0 ? '+' : ''}${d.percent}%` : l.action === 'revise' ? 'Revision created' : 'Created';
    return { at: l.at, label, by: l.userId ? names.get(l.userId) ?? null : null, comment: d.comment ?? null, sentBack: l.action === 'status' && d.to === 'DRAFT' && d.from === 'PENDING_APPROVAL', quote: l.entityId !== q.id ? numberOf.get(l.entityId ?? '') ?? null : null };
  });
}

/** Rate card for costing a quotation (manpower day rates, transport presets, service %, GP target). */
r.get('/quotations-costing/config', requirePerm('quotations:view'), async (_req, res) => { res.json(await costingConfig()); });
/** Vendors to pick for a purchase rate (Sales may not have the Vendors module). */
r.get('/quotations-costing/vendors', async (req, res) => {
  if (!can(req.user, 'quotations:costing') && !can(req.user, 'quotations:approve') && !can(req.user, 'vendors:view')) throw forbidden();
  res.json(await db.select({ id: vendors.id, name: vendors.name, city: vendors.city }).from(vendors).where(eq(vendors.active, true)).orderBy(vendors.name));
});
r.get('/quotations-costing/purchase-history', async (req, res) => {
  if (!can(req.user, 'quotations:costing') && !can(req.user, 'purchase_orders:view')) throw forbidden();
  const ids = (qs(req.query.ids) ?? '').split(',').filter(Boolean).slice(0, 200);
  res.json(await purchaseHistory(db, ids));
});

r.post('/quotations', requirePerm('quotations:create'), async (req, res) => {
  const d = quoteSchema.parse(req.body);
  validateTerms(d.paymentTerms);
  const company = await getCompany();
  const q = await db.transaction(async (tx) => {
    const rq = d.requisitionId ? await requisitionForDoc(tx, d.requisitionId, d.clientId, d.siteId ?? null) : null;
    const { placeOfSupply, interState } = await quoteTaxContext(tx, d);
    const { rows, totals: t0 } = await priceLines(tx, exportLines(d.lines, d.currency), interState);
    const totals = inCurrency(t0, d.currency);
    const costs = await costFields(d.lines, req.user);
    const [q] = await tx.insert(quotations).values({
      currency: d.currency, exchangeRate: d.currency === 'INR' ? null : d.exchangeRate ?? null,
      number: await nextNumber(tx, 'QUOTATION', d.date), date: d.date ?? new Date(), validUntil: d.validUntil, clientId: d.clientId,
      leadId: d.leadId, siteId: d.siteId, subject: d.subject, placeOfSupply, paymentTerms: d.paymentTerms ?? null,
      terms: d.terms ?? company.quoteTerms, notes: d.notes, ...totals, createdById: req.user.id, requisitionId: rq?.id ?? null,
      costing: can(req.user, 'quotations:costing') ? d.costing ?? null : null,
    }).returning();
    if (rq) await markRequisitionUsed(tx, rq, { kind: 'Quotation', number: q.number }, req.user.id);
    await tx.insert(quotationItems).values(rows.map(({ paymentTerms: _pt, ...l }, i) => ({ ...l, ...costs[i], quotationId: q.id })));
    if (d.leadId) await tx.update(leads).set({ status: 'QUOTED' }).where(and(eq(leads.id, d.leadId), inArray(leads.status, ['NEW', 'CONTACTED', 'SITE_SURVEY'])));
    return q;
  });
  audit(req, 'create', 'quotation', q.id);
  res.status(201).json(q);
});

r.put('/quotations/:id', requirePerm('quotations:edit'), async (req, res) => {
  const d = quoteSchema.parse(req.body);
  validateTerms(d.paymentTerms);
  const q = await db.transaction(async (tx) => {
    const existing = await tx.query.quotations.findFirst({ where: eq(quotations.id, req.params.id), with: { items: true } });
    if (!existing) throw notFound('Quotation');
    if (!['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(existing.status)) throw badRequest(`A ${existing.status.toLowerCase()} quotation cannot be edited — create a revision`);
    const { placeOfSupply, interState } = await quoteTaxContext(tx, d);
    const { rows, totals: t0 } = await priceLines(tx, exportLines(d.lines, d.currency), interState);
    const totals = inCurrency(t0, d.currency);
    const costs = await costFields(d.lines, req.user, existing);
    const [q] = await tx.update(quotations).set({
      currency: d.currency, exchangeRate: d.currency === 'INR' ? null : d.exchangeRate ?? null,
      date: d.date ?? existing.date, validUntil: d.validUntil, clientId: d.clientId, leadId: d.leadId, siteId: d.siteId, subject: d.subject,
      placeOfSupply, paymentTerms: d.paymentTerms ?? null, terms: d.terms, notes: d.notes, ...totals,
      costing: can(req.user, 'quotations:costing') ? d.costing ?? existing.costing ?? null : existing.costing,
      status: existing.status === 'APPROVED' ? 'DRAFT' : existing.status, // edits invalidate approval
    }).where(eq(quotations.id, existing.id)).returning();
    await tx.delete(quotationItems).where(eq(quotationItems.quotationId, existing.id));
    await tx.insert(quotationItems).values(rows.map(({ paymentTerms: _pt, ...l }, i) => ({ ...l, ...costs[i], quotationId: q.id })));
    return q;
  });
  audit(req, 'update', 'quotation', q.id);
  res.json(q);
});

/**
 * Before a quotation goes out (sent / made into an order) or for approval: every product line needs our purchase rate, and
 * — when it is going to the client without approval — its gross profit % must meet the target, else Management approves it.
 */
async function assertQuoteMayGo(q: { status: string; taxable: number; costing?: unknown }, items0: (typeof quotationItems.$inferSelect)[], user: AuthUser, goingOut: boolean) {
  const svc = await serviceItemIds(db, items0);
  const missing = items0.filter((i) => i.costRate == null && Number(i.qty) > 0 && !isServiceLine(i, svc));
  if (missing.length) await enforceRule('quoteRequiresCosting', user, `Enter our purchase rate (and vendor) for: ${missing.slice(0, 5).map((i) => i.description.slice(0, 40)).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''} — edit the quotation and fill the purchase rate under each item`);
  if (!goingOut || q.status === 'APPROVED') return;
  const cfg = await costingConfig();
  const sum = costingSummary(q as never, items0, cfg.minGpPct, svc);
  if (sum.belowTarget) await enforceRule('quoteRequiresApproval', user, `Gross profit is ${sum.gpPct}% — below the ${sum.minGpPct}% target, so Management has to approve it first — use "Submit for approval"`);
}

const QUOTE_FLOW: Record<string, string[]> = {
  DRAFT: ['PENDING_APPROVAL', 'APPROVED', 'SENT'],
  PENDING_APPROVAL: ['APPROVED', 'DRAFT', 'REJECTED'],
  APPROVED: ['SENT', 'DRAFT'],
  SENT: ['ACCEPTED', 'REJECTED'],
  ACCEPTED: [], REJECTED: ['DRAFT'], REVISED: [], CONVERTED: [],
};

r.post('/quotations/:id/status', requirePerm('quotations:edit'), async (req, res) => {
  const { status: asked, comment: c0 } = z.object({ status: z.string(), comment: z.string().trim().max(2000).nullish() }).parse(req.body);
  // the Super Admin's submit needs no one else's approval
  const status = asked === 'PENDING_APPROVAL' && isSuperAdminPerms(req.user.permissions) ? 'APPROVED' : asked;
  const comment = c0 || null;
  const q = await db.query.quotations.findFirst({ where: eq(quotations.id, req.params.id) });
  if (!q) throw notFound('Quotation');
  if (!QUOTE_FLOW[q.status]?.includes(status)) throw badRequest(`Cannot move quotation from ${q.status} to ${status}`);
  if (status === 'DRAFT' && q.status === 'PENDING_APPROVAL' && !comment) throw badRequest('Write your remarks for the sender — what should be changed');
  if (status === 'APPROVED' && !req.user.permissions.some((p) => p === '*' || p === 'quotations:approve' || p === 'quotations:*')) {
    throw badRequest('Only users with quotation approval rights can approve');
  }
  const items0 = await db.query.quotationItems.findMany({ where: eq(quotationItems.quotationId, q.id) });
  if (status === 'PENDING_APPROVAL' || status === 'APPROVED' || (status === 'SENT' && q.status === 'DRAFT')) await assertQuoteMayGo(q, items0, req.user, status === 'SENT');
  const [row] = await db.update(quotations).set({ status, approvedById: status === 'APPROVED' ? req.user.id : q.approvedById })
    .where(eq(quotations.id, q.id)).returning();
  const cfg = await costingConfig();
  const summary = costingSummary(q, items0, cfg.minGpPct, await serviceItemIds(db, items0));
  audit(req, 'status', 'quotation', q.id, { from: q.status, to: status, comment, costing: ['PENDING_APPROVAL', 'APPROVED'].includes(status) ? summary : undefined });
  if (status === 'PENDING_APPROVAL') {
    // the costing summary goes to management with the approval request
    await notifyPermission('quotations:approve', { title: `Quotation ${q.number} for approval${summary.belowTarget ? ' ⚠ low margin' : ''}`, body: summaryText(summary), type: 'APPROVAL', link: `/quotations/${q.id}`, entityType: 'QUOTATION', entityId: q.id }, req.user.id);
  }
  if (status === 'APPROVED' || (status === 'DRAFT' && q.status === 'PENDING_APPROVAL')) {
    await notifyUsers([q.createdById], { title: `Quotation ${q.number} ${status === 'APPROVED' ? 'approved' : 'sent back'} by ${req.user.name}`, body: comment ? `“${comment}”` : status === 'APPROVED' ? 'You can send it to the client' : 'Check the costing / prices and resubmit', type: 'APPROVAL', link: `/quotations/${q.id}`, entityType: 'QUOTATION', entityId: q.id }, req.user.id);
  }
  res.json(row);
});

/** A copy of the quotation as the next revision (R1, R2 …) in DRAFT; the original is marked REVISED. */
export async function reviseQuote(tx: Tx, id: string, userId: string) {
  const q = await tx.query.quotations.findFirst({ where: eq(quotations.id, id), with: { items: true } });
  if (!q) throw notFound('Quotation');
  if (q.status === 'CONVERTED') throw badRequest('Already converted to an order');
  if (q.status === 'REVISED') throw badRequest('This quotation has already been revised — open the latest revision');
  const base = q.number.replace(/-R\d+$/, '');
  const { id: _id, createdAt: _c, updatedAt: _u, items: its, ...rest } = q;
  const [nq] = await tx.insert(quotations).values({
    ...rest, number: `${base}-R${q.revision + 1}`, revision: q.revision + 1, parentId: q.id, status: 'DRAFT', date: new Date(), createdById: userId, approvedById: null,
  }).returning();
  await tx.insert(quotationItems).values(its.map(({ id: _i, quotationId: _q, ...l }) => ({ ...l, quotationId: nq.id })));
  await tx.update(quotations).set({ status: 'REVISED' }).where(eq(quotations.id, q.id));
  return nq;
}

r.post('/quotations/:id/revise', requirePerm('quotations:create'), async (req, res) => {
  const row = await db.transaction((tx) => reviseQuote(tx, req.params.id, req.user.id));
  audit(req, 'revise', 'quotation', row.id, { from: req.params.id });
  res.status(201).json(row);
});

/** Rounds a rate up/down to the nearest step (0 = to the paisa). */
const roundTo = (n: number, step: number) => (step > 0 ? Math.round(n / step) * step : Math.round(n * 100) / 100);

/**
 * Raise or lower every quoted rate by a percentage (the selling price — purchase rates are untouched).
 * Draft / pending / approved quotations change in place (an approved one goes back to draft for re-approval);
 * a quotation already sent to the client gets a new revision with the new prices, so the sent copy stays as it was.
 * preview: true returns the before/after figures without saving.
 */
r.post('/quotations/:id/adjust-prices', requirePerm('quotations:edit'), async (req, res) => {
  const d = z.object({ percent: z.coerce.number().min(-90).max(500).refine((v) => v !== 0, 'Enter a percentage other than 0'), round: z.coerce.number().min(0).max(1000).default(1), preview: z.boolean().optional() }).parse(req.body);
  const q0 = await db.query.quotations.findFirst({ where: eq(quotations.id, req.params.id), with: { items: { orderBy: [quotationItems.sortOrder] } } });
  if (!q0) throw notFound('Quotation');
  if (['CONVERTED', 'REVISED'].includes(q0.status)) throw badRequest(`A ${q0.status.toLowerCase()} quotation cannot be changed`);
  const company = await getCompany();
  const interState = q0.placeOfSupply !== company.stateCode;
  const priced = (its: typeof q0.items) => {
    const lines = its.map((l) => ({ ...l, rate: Number(l.rate) > 0 ? roundTo(Number(l.rate) * (1 + d.percent / 100), d.round) : Number(l.rate) }));
    const { lines: calcs, totals } = calcTotals(lines.map((l) => ({ qty: Number(l.qty), rate: l.rate, discountPct: Number(l.discountPct) || 0, gstRate: Number(l.gstRate) })), interState);
    return { lines: lines.map((l, i) => ({ ...l, taxable: calcs[i].taxable, taxAmount: calcs[i].taxAmount, amount: calcs[i].amount })), totals: inCurrency(totals, q0.currency) };
  };
  const willRevise = !['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(q0.status);
  const showCost = can(req.user, 'quotations:costing') || can(req.user, 'quotations:approve');
  const cfg = await costingConfig();
  const svc = await serviceItemIds(db, q0.items);
  const after = priced(q0.items);
  const gp = (taxable: number, its: typeof q0.items) => (showCost ? costingSummary({ taxable, costing: q0.costing, currency: q0.currency, exchangeRate: q0.exchangeRate }, its, cfg.minGpPct, svc) : null);
  const summary = {
    willRevise, nextStatus: willRevise ? 'DRAFT' : q0.status === 'APPROVED' ? 'DRAFT' : q0.status,
    before: { taxable: Number(q0.taxable), total: Number(q0.total), gpPct: gp(Number(q0.taxable), q0.items)?.gpPct ?? null },
    after: { taxable: after.totals.taxable, total: after.totals.total, gpPct: gp(after.totals.taxable, after.lines as never)?.gpPct ?? null, belowTarget: gp(after.totals.taxable, after.lines as never)?.belowTarget ?? null },
    minGpPct: showCost ? cfg.minGpPct : null,
    lines: after.lines.map((l, i) => ({ description: l.description, qty: Number(l.qty), unit: l.unit, from: Number(q0.items[i].rate), to: l.rate })),
  };
  if (d.preview) return res.json(summary);
  const row = await db.transaction(async (tx) => {
    const target = willRevise ? await reviseQuote(tx, q0.id, req.user.id) : q0;
    const its = await tx.query.quotationItems.findMany({ where: eq(quotationItems.quotationId, target.id), orderBy: [quotationItems.sortOrder] });
    const p = priced(its);
    for (const l of p.lines) {
      const { supplyRate, installRate } = boqFields(l, l.rate);
      await tx.update(quotationItems).set({ rate: l.rate, supplyRate, installRate, taxable: l.taxable, taxAmount: l.taxAmount, amount: l.amount }).where(eq(quotationItems.id, l.id));
    }
    const [nq] = await tx.update(quotations).set({ ...p.totals, status: target.status === 'APPROVED' ? 'DRAFT' : target.status }).where(eq(quotations.id, target.id)).returning();
    return nq;
  });
  audit(req, 'adjust_prices', 'quotation', row.id, { percent: d.percent, round: d.round, from: q0.id, before: summary.before, after: summary.after });
  res.json({ ...summary, id: row.id, number: row.number, status: row.status });
});

/** Accepted quotation → order form. */
/** Accessories & consumables suggested for this quotation from its items' templates. */
r.get('/quotations/:id/accessories/suggest', requirePerm('quotations:view'), async (req, res) => {
  const q = await db.query.quotations.findFirst({ where: eq(quotations.id, req.params.id), with: { items: true } });
  if (!q) throw notFound('Quotation');
  res.json((await accessoryTemplate(db, q.items)).map((l) => ({ itemId: l.itemId, description: l.description, unit: l.unit, qty: Number(l.qty), rate: Number(l.rate ?? 0), remarks: l.remarks ?? null, source: 'TEMPLATE' })));
});

/** Save the quotation's accessories & consumables (internal; part of its costing and its approval). */
r.put('/quotations/:id/accessories', requirePerm('quotations:edit'), async (req, res) => {
  const { lines } = z.object({ lines: z.array(z.object({
    itemId: z.string().nullish(), description: z.string().trim().min(1), unit: z.string().trim().default('Nos'), qty: z.coerce.number().min(0), rate: z.coerce.number().min(0).default(0),
    remarks: z.string().nullish(), source: z.enum(['TEMPLATE', 'MANUAL']).optional(),
  })).max(500) }).parse(req.body);
  const q = await db.query.quotations.findFirst({ where: eq(quotations.id, req.params.id) });
  if (!q) throw notFound('Quotation');
  const sa = isSuperAdminPerms(req.user.permissions);
  if (!['DRAFT', 'PENDING_APPROVAL'].includes(q.status) && !sa) throw badRequest(`The quotation is ${q.status.toLowerCase().replace('_', ' ')} — revise it to change its accessories`);
  if (q.status === 'CONVERTED') throw badRequest('Converted: change the accessories list on the order');
  const keep = lines.filter((l) => l.qty > 0).map((l) => ({ itemId: l.itemId ?? null, description: l.description, unit: l.unit || 'Nos', qty: l.qty, rate: l.rate, remarks: l.remarks ?? null, source: l.source ?? 'MANUAL' }));
  const [row] = await db.update(quotations).set({ accessories: keep.length ? keep : null }).where(eq(quotations.id, q.id)).returning();
  audit(req, 'accessories', 'quotation', q.id, { lines: keep.length });
  res.json(row.accessories ?? []);
});

r.post('/quotations/:id/convert', requirePerm('orders:create'), async (req, res) => {
  const body = z.object({ clientPoNo: opt, clientPoDate: z.coerce.date().nullish(), paymentTerms: termsSchema.nullish(), siteId: opt, isProject: z.boolean().optional(),
    /** lines with supply + installation rates: supply billed on delivery and installation on installation, each at its own rate */
    splitBilling: z.boolean().default(true) }).parse(req.body ?? {});
  const order = await db.transaction(async (tx) => {
    const q = await tx.query.quotations.findFirst({ where: eq(quotations.id, req.params.id), with: { items: true } });
    if (!q) throw notFound('Quotation');
    if (!q.clientId) throw badRequest('Convert the lead to a client first, then set the client on this quotation');
    if (['CONVERTED', 'REVISED', 'REJECTED'].includes(q.status)) throw badRequest(`Quotation is ${q.status.toLowerCase()}`);
    if (!['APPROVED', 'SENT', 'ACCEPTED'].includes(q.status)) await assertQuoteMayGo(q, q.items, req.user, true);
    const terms = body.paymentTerms ?? q.paymentTerms ?? [{ stage: 'ADVANCE' as const, percent: 100 }];
    validateTerms(terms);
    // the site is the quotation's; it can only be chosen here when the quotation has none
    if (q.siteId && body.siteId && body.siteId !== q.siteId) throw badRequest('The site comes from the quotation and cannot be changed on the order');
    if (!q.siteId && body.siteId) {
      const site = await tx.query.sites.findFirst({ where: eq(sites.id, body.siteId), columns: { clientId: true } });
      if (!site || site.clientId !== q.clientId) throw badRequest('Site does not belong to this client');
    }
    const [o] = await tx.insert(salesOrders).values({
      number: await nextNumber(tx, 'ORDER'), quotationId: q.id, clientId: q.clientId, siteId: body.siteId ?? q.siteId,
      clientPoNo: body.clientPoNo, clientPoDate: body.clientPoDate, placeOfSupply: q.placeOfSupply, paymentTerms: terms, terms: q.terms,
      notes: q.notes, subtotal: q.subtotal, discount: q.discount, taxable: q.taxable, cgst: q.cgst, sgst: q.sgst, igst: q.igst,
      roundOff: q.roundOff, total: q.total, createdById: req.user.id, isProject: !!body.isProject, currency: q.currency, exchangeRate: q.exchangeRate,
    }).returning();
    // the client's Sr. No. identifies the line on later RA bills (with the system when the quotation has several)
    const multi = new Set(q.items.map((l) => l.system ?? '')).size > 1;
    await tx.insert(salesOrderItems).values(q.items.map(({ id: _i, quotationId: _q, ...l }) => ({
      ...l, orderId: o.id, sourceKey: l.srNo ? (multi && l.system ? `${l.system} ${l.srNo}` : l.srNo) : null,
      paymentTerms: body.splitBilling ? splitTerms(l) : null,
    })));
    await tx.update(quotations).set({ status: 'CONVERTED' }).where(eq(quotations.id, q.id));
    if (q.leadId) await tx.update(leads).set({ status: 'WON' }).where(eq(leads.id, q.leadId));
    // accessories entered with the quotation: the order's accessories list, approved with the quotation
    if (q.accessories?.length) await sheetFromQuote(tx, o.id, q.accessories, req.user.id, q.approvedById ?? null);
    return o;
  });
  audit(req, 'convert', 'quotation', req.params.id, { orderId: order.id });
  await notifyOrderCreated(order.id, req.user.id);
  res.status(201).json(order);
});

/** Supply on delivery and installation on installation, in proportion to the two rates (null = the order's schedule). */
function splitTerms(l: { supplyRate: number | null; installRate: number | null }) {
  if (l.supplyRate == null && l.installRate == null) return null;
  const s = Number(l.supplyRate ?? 0), i = Number(l.installRate ?? 0);
  if (s + i <= 0) return null;
  if (!i) return [{ stage: 'DELIVERY' as const, percent: 100 }];
  if (!s) return [{ stage: 'INSTALLATION' as const, percent: 100 }];
  const p = (100 * s) / (s + i);
  return [{ stage: 'DELIVERY' as const, percent: p }, { stage: 'INSTALLATION' as const, percent: 100 - p }];
}

/** The A4 proposal (quote generator format, Tisa branding) for a quotation; ?layout=portrait or landscape, else the Quote Generator setting. */
r.get('/quotations/:id/proposal', requirePerm('quotations:view'), async (req, res) => {
  const { doc, filename } = await proposalPdf(req.params.id, req.query.layout === 'portrait' || req.query.layout === 'landscape' ? req.query.layout : undefined);
  await sendPdf(res, doc, filename, req.query.download === '1');
});

r.get('/quotations/:id/pdf', requirePerm('quotations:view'), async (req, res) => {
  const { doc, filename } = await quotationPdf(req.params.id);
  await sendPdf(res, doc, filename, req.query.download === '1');
});

// ═══════════════════════ Order forms ═══════════════════════

r.get('/orders', requirePerm('orders:view'), async (req, res) => {
  const { pageSize, offset, search } = pageParams(req.query);
  const where = listWhere([
    qs(req.query.status) ? eq(salesOrders.status, qs(req.query.status)!) : undefined,
    qs(req.query.clientId) ? eq(salesOrders.clientId, qs(req.query.clientId)!) : undefined,
    qs(req.query.siteId) ? eq(salesOrders.siteId, qs(req.query.siteId)!) : undefined,
    req.query.project === '1' ? eq(salesOrders.isProject, true) : req.query.project === '0' ? eq(salesOrders.isProject, false) : undefined,
    textSearch(search, [salesOrders.number, salesOrders.clientPoNo, salesOrders.sourceRef, sql`${salesOrders.sourceData}->>'title'`], [rel(salesOrders.clientId, clients, clients.id, clients.name, clients.code), rel(salesOrders.siteId, sites, sites.id, sites.name, sites.code, sites.city)]),
  ]);
  const [data, total] = await Promise.all([
    db.query.salesOrders.findMany({
      where, limit: pageSize, offset,
      // grouped by site: orders of a site together (newest first within the site)
      orderBy: req.query.sort === 'site' ? [sql`(select name from sites where sites.id = ${salesOrders.siteId}) nulls last`, desc(salesOrders.date)] : [desc(salesOrders.date), desc(salesOrders.number)],
      with: { client: { columns: { id: true, name: true } }, site: { columns: { id: true, name: true } } },
    }),
    db.$count(salesOrders, where),
  ]);
  res.json({ data, total });
});

r.get('/orders/:id', requirePerm('orders:view'), async (req, res) => {
  const o = await db.query.salesOrders.findFirst({
    where: eq(salesOrders.id, req.params.id),
    with: { items: { orderBy: [salesOrderItems.sortOrder] }, client: true, site: true, quotation: { columns: { id: true, number: true } } },
  });
  if (!o) throw notFound('Order');
  const challans = await db.query.deliveryChallans.findMany({ where: eq(deliveryChallans.orderId, o.id), orderBy: [desc(deliveryChallans.date)] });
  const mergedInto = o.mergedIntoId ? await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, o.mergedIntoId), columns: { id: true, number: true } }) : null;
  const mergedFrom = await db.query.salesOrders.findMany({ where: eq(salesOrders.mergedIntoId, o.id), columns: { id: true, number: true } });
  res.json({ ...o, challans, mergedInto, mergedFrom });
});

r.post('/orders', requirePerm('orders:create'), async (req, res) => {
  await enforceRule('orderRequiresQuote', req.user, 'Order forms are created from an approved quotation — open the quotation and use "Convert to order" (or ask for the "direct order" permission)');
  const d = orderSchema.parse(req.body);
  const o = await db.transaction((tx) => createSalesOrder(tx, d, req.user.id));
  audit(req, 'create', 'order', o.id);
  if (o.status !== 'DRAFT') await notifyOrderCreated(o.id, req.user.id);
  res.status(201).json(o);
});

/** who may change a draft order: the person who made it, or anyone with order edit rights */
const mayEditDraft = (u: Request['user'], o: { createdById: string | null }) => o.createdById === u.id || can(u, 'orders:edit') || isSuperAdminPerms(u.permissions);

/** Draft → confirmed (open): from now on it cannot be edited (only corrected by the Super Admin), and challans, POs and bills can be raised. */
/**
 * Super Admin: set each line's delivered quantity back to what the ERP's own dispatched challans carried
 * (e.g. 0 after an RA-sheet import raised it to the client-certified figures). No stock moves.
 */
/**
 * Super Admin: revise all rates of an order by a percentage (e.g. an escalation agreed with the client from a certain RA bill).
 * Bills already raised keep their own rates and amounts; only bills made from now on use the new rates.
 */
r.post('/orders/:id/revise-rates', async (req, res) => {
  if (!isSuperAdminPerms(req.user.permissions)) throw forbidden('Only the Super Admin can revise the rates of an order');
  const { percent, note, stages, undo, keepDone } = z.object({
    percent: z.coerce.number().min(-50).max(100).refine((n) => n !== 0, 'Enter the % change'), note: z.string().trim().max(300).nullish(),
    /** only these payment stages (e.g. DELIVERY: an escalation on supply only); none = every stage */
    stages: z.array(z.enum(STAGES as [MilestoneStage, ...MilestoneStage[]])).nullish(),
    /** take back an earlier revision of this % (rates return to what they were) */
    undo: z.boolean().default(false),
    /** with stages: what has already been delivered / installed stays at the old rate when it is billed later */
    keepDone: z.boolean().default(false),
  }).parse(req.body);
  const factor = undo ? 1 / (1 + percent / 100) : 1 + percent / 100;
  const rnd = (n: number) => Math.round(n * factor * 100) / 100;
  const out = await db.transaction(async (tx) => {
    const o = await tx.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id), with: { items: true } });
    if (!o) throw notFound('Order');
    if (['CANCELLED', 'MERGED', 'CLOSED'].includes(o.status)) throw badRequest(`${o.number} is ${o.status.toLowerCase()}`);
    const changed: { line: string; from: number; to: number; stages?: Record<string, number> }[] = [];
    const bs = keepDone && !undo ? await orderBillingStatus(tx, o.id) : null;
    for (const it of o.items) {
      const sr = { ...(it.stageRates ?? {}) } as Partial<Record<MilestoneStage, number>>;
      const from = { ...(it.stageRateFromQty ?? {}) } as Partial<Record<MilestoneStage, number>>;
      const terms = (it.paymentTerms ?? o.paymentTerms) as { stage: MilestoneStage }[];
      // the stages revised on this line: those picked; or, keeping the old rate for what was supplied, every stage;
      // taking back without stages on a line revised by stage: its revised stages
      const lineStages: MilestoneStage[] | null = stages?.length ? stages
        : keepDone && !undo ? terms.map((t) => t.stage)
        : undo && Object.keys(sr).length ? (Object.keys(sr) as MilestoneStage[]) : null;
      if (lineStages) {
        // the quantity supplied before the revision (delivered, or supply already billed): every stage of it stays at the old rate
        const bl = bs?.lines.find((x) => x.orderItemId === it.id);
        const supplied = r3(Math.max(Number(it.deliveredQty), bl?.stages.find((x) => x.stage === 'DELIVERY')?.billedQty ?? 0));
        for (const st of lineStages) {
          if (!keepDone || undo) { delete from[st]; continue; }
          from[st] = supplied;
        }
        // these stages get their own rate; the line rate stays (the old rate)
        for (const st of lineStages) if (terms.some((t) => t.stage === st)) sr[st] = rnd(sr[st] ?? Number(it.rate));
        // a stage rate back at the line rate needs no entry
        for (const k of Object.keys(sr) as MilestoneStage[]) if (Math.abs((sr[k] ?? 0) - Number(it.rate)) < 1e-9) delete sr[k];
        for (const k of Object.keys(from) as MilestoneStage[]) if (sr[k] == null) delete from[k];
        await tx.update(salesOrderItems).set({ stageRates: Object.keys(sr).length ? sr : null, stageRateFromQty: Object.keys(from).length ? from : null }).where(eq(salesOrderItems.id, it.id));
        changed.push({ line: it.id, from: Number(it.rate), to: Number(it.rate), stages: sr as Record<string, number> });
      } else {
        const to = rnd(Number(it.rate));
        for (const k of Object.keys(sr) as MilestoneStage[]) sr[k] = rnd(sr[k]!);
        await tx.update(salesOrderItems).set({ rate: to, stageRates: Object.keys(sr).length ? sr : null }).where(eq(salesOrderItems.id, it.id));
        changed.push({ line: it.id, from: Number(it.rate), to });
      }
    }
    await recalcOrder(tx, o.id);
    const what = `${undo ? 'Revision of ' : ''}${percent > 0 ? '+' : ''}${percent}%${undo ? ' taken back' : ''}${stages?.length ? ` on ${stages.map((s) => s.toLowerCase()).join(', ')} only` : ''}${keepDone && !undo ? ' (quantity supplied before stays at the old rate for every stage)' : ''}`;
    const line = `Rates: ${what} on ${new Date().toLocaleDateString('en-IN')}${note ? ` — ${note}` : ''}; bills raised before keep their rates.`;
    await tx.update(salesOrders).set({ notes: o.notes ? `${o.notes}\n${line}` : line }).where(eq(salesOrders.id, o.id));
    return { number: o.number, lines: changed.length };
  });
  audit(req, 'revise_rates', 'order', req.params.id, { percent, note, stages, undo, keepDone, lines: out.lines });
  res.json(out);
});

r.post('/orders/:id/reset-delivered', async (req, res) => {
  if (!isSuperAdminPerms(req.user.permissions)) throw forbidden('Only the Super Admin can reset delivered quantities');
  const out = await db.transaction(async (tx) => {
    const o = await tx.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id), with: { items: true } });
    if (!o) throw notFound('Order');
    const dcs = await tx.query.deliveryChallans.findMany({ where: and(eq(deliveryChallans.orderId, o.id), notInArray(deliveryChallans.status, ['PENDING_APPROVAL', 'REJECTED', 'CANCELLED'])), with: { items: true } });
    const sent = new Map<string, number>();
    for (const dc of dcs) for (const l of dc.items) if (l.orderItemId) sent.set(l.orderItemId, r3((sent.get(l.orderItemId) ?? 0) + Number(l.qty)));
    const changed: { description: string; from: number; to: number }[] = [];
    for (const it of o.items) {
      const to = sent.get(it.id) ?? 0;
      if (Math.abs(Number(it.deliveredQty) - to) > 1e-9) {
        await tx.update(salesOrderItems).set({ deliveredQty: to }).where(eq(salesOrderItems.id, it.id));
        changed.push({ description: it.description, from: Number(it.deliveredQty), to });
      }
    }
    return { number: o.number, changed };
  });
  audit(req, 'reset-delivered', 'order', req.params.id, { changed: out.changed });
  res.json(out);
});

r.post('/orders/:id/confirm', async (req, res) => {
  const o = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id) });
  if (!o) throw notFound('Order');
  if (o.status !== 'DRAFT') throw badRequest(`${o.number} is not a draft`);
  if (!mayEditDraft(req.user, o)) throw forbidden('Only the person who made the draft (or someone who may edit orders) can confirm it');
  const [row] = await db.update(salesOrders).set({ status: 'OPEN' }).where(eq(salesOrders.id, o.id)).returning();
  audit(req, 'confirm', 'order', o.id);
  await notifyOrderCreated(o.id, req.user.id);
  res.json(row);
});

r.delete('/orders/:id', async (req, res) => {
  const o = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id) });
  if (!o) throw notFound('Order');
  if (o.status !== 'DRAFT') throw badRequest('Only a draft order can be deleted — cancel it instead');
  if (!mayEditDraft(req.user, o)) throw forbidden();
  await db.delete(salesOrders).where(eq(salesOrders.id, o.id));
  audit(req, 'delete', 'order', o.id, { number: o.number });
  res.json({ ok: true });
});

/** A draft is edited by its creator (or order editors) in full; a confirmed order only by the Super Admin (correction, see editSalesOrder). */
r.put('/orders/:id', async (req, res) => {
  const cur = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id), columns: { status: true, createdById: true } });
  if (!cur) throw notFound('Order');
  if (cur.status === 'DRAFT') {
    if (!mayEditDraft(req.user, cur)) throw forbidden('Only the person who made this draft can edit it');
    const d = orderSchema.parse(req.body);
    const row = await db.transaction((tx) => editDraftOrder(tx, req.params.id, d));
    audit(req, 'update', 'order', req.params.id);
    return res.json(row);
  }
  if (!isSuperAdminPerms(req.user.permissions)) throw forbidden('A confirmed order cannot be edited — ask the Super Admin to correct it');
  const d = orderEditSchema.parse(req.body);
  const row = await db.transaction((tx) => editSalesOrder(tx, req.params.id, d));
  audit(req, 'correct', 'order', req.params.id, { currency: d.currency, lines: d.lines.length });
  res.json(row);
});

r.patch('/orders/:id', requirePerm('orders:edit'), async (req, res) => {
  const d = z.object({
    clientPoNo: opt, clientPoDate: z.coerce.date().nullish(), expectedCompletion: z.coerce.date().nullish(), notes: opt, terms: opt,
    status: z.enum(['OPEN', 'IN_PROGRESS', 'COMPLETED', 'CLOSED', 'CANCELLED']).optional(), paymentTerms: termsSchema.optional(), siteId: opt,
    isProject: z.boolean().optional(), billingBasis: z.enum(['PROGRESS', 'CERTIFIED']).optional(),
  }).parse(req.body);
  if (d.status === 'CANCELLED') {
    // an order with bills sent to the client cannot be cancelled — the bills would be left on a dead order
    const billed = await db.query.invoices.findMany({ where: and(eq(invoices.orderId, req.params.id), notInArray(invoices.status, ['DRAFT', 'CANCELLED'])), columns: { number: true } });
    if (billed.length) throw badRequest(`${billed.map((b) => b.number).join(', ')} ${billed.length > 1 ? 'are' : 'is'} issued against this order — cancel ${billed.length > 1 ? 'those bills' : 'that bill'} first (or keep the order)`);
  }
  if (d.isProject === false) {
    const o = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id), columns: { projectInchargeId: true } });
    if (o?.projectInchargeId) throw badRequest('This project has a person in charge — remove the project team first');
  }
  if (d.paymentTerms) {
    validateTerms(d.paymentTerms);
    const billing = await orderBillingStatus(db, req.params.id);
    if (billing.summary.billedTaxable > 0) throw badRequest('Payment terms cannot change after billing has started');
  }
  if (d.siteId !== undefined) {
    // an order's site is fixed once set (documents are raised against it); only the Super Admin may correct it
    const cur = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id), columns: { siteId: true, clientId: true } });
    if (!cur) throw notFound('Order');
    if (cur.siteId && d.siteId !== cur.siteId && !isSuperAdminPerms(req.user.permissions)) throw badRequest('The order\'s site cannot be changed once set — ask the Super Admin if it is wrong');
    if (d.siteId && d.siteId !== cur.siteId) {
      const site = await db.query.sites.findFirst({ where: eq(sites.id, d.siteId), columns: { clientId: true } });
      if (!site || site.clientId !== cur.clientId) throw badRequest('Site does not belong to this client');
    }
  }
  const [row] = await db.update(salesOrders).set(d).where(eq(salesOrders.id, req.params.id)).returning();
  if (!row) throw notFound('Order');
  audit(req, 'update', 'order', row.id, d);
  res.json(row);
});

/**
 * Other open orders of the same client — candidates to merge into this one. Orders at another site of the client can be merged
 * (they become part of this project); orders filed under a duplicate client record are listed but must have their clients merged first.
 */
r.get('/orders/:id/merge-candidates', requirePerm('orders:view'), async (req, res) => {
  const o = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id), with: { client: { columns: { id: true, name: true } } } });
  if (!o) throw notFound('Order');
  const norm = (n: string) => n.toLowerCase().replace(/\b(pvt|private|ltd|limited|llp|the|m\/s)\b/g, '').replace(/[^a-z0-9]+/g, '');
  const twins = (await db.select({ id: clients.id, name: clients.name }).from(clients)).filter((c) => c.id !== o.clientId && norm(c.name) === norm(o.client.name));
  const rows = await db.query.salesOrders.findMany({
    where: and(inArray(salesOrders.clientId, [o.clientId, ...twins.map((c) => c.id)]), inArray(salesOrders.status, ['OPEN', 'IN_PROGRESS', 'COMPLETED'])),
    with: { site: { columns: { id: true, name: true } }, client: { columns: { id: true, name: true } } }, orderBy: [desc(salesOrders.date)],
  });
  res.json(rows.filter((x) => x.id !== o.id).map((x) => ({
    id: x.id, number: x.number, date: x.date, status: x.status, total: x.total, clientPoNo: x.clientPoNo, site: x.site, title: (x.sourceData as any)?.title ?? null,
    sameTerms: JSON.stringify(x.paymentTerms) === JSON.stringify(o.paymentTerms), placeOk: x.placeOfSupply === o.placeOfSupply,
    sameSite: !x.siteId || !o.siteId || x.siteId === o.siteId,
    otherClient: x.clientId !== o.clientId ? x.client : null,
  })));
});

/** Merge other orders of the same project into this one (lines and everything raised against them move over). */
r.post('/orders/:id/merge', requirePerm('orders:edit'), async (req, res) => {
  const { sourceIds } = z.object({ sourceIds: z.array(z.string()).min(1) }).parse(req.body);
  const out = await db.transaction((tx) => mergeOrders(tx, req.params.id, sourceIds, !!req.body?.allowOtherSites));
  audit(req, 'merge', 'order', req.params.id, out);
  res.json(out);
});

/**
 * Bring other orders of the project under this one, keeping this order's lines and value (see absorbOrders).
 * preview: true works everything out on the real data and rolls it back — nothing is saved.
 */
r.post('/orders/:id/absorb', requirePerm('orders:edit'), async (req, res) => {
  const d = z.object({ sourceIds: z.array(z.string()).min(1), accessoryLineIds: z.array(z.string()).optional(), allowOtherSites: z.boolean().optional(), preview: z.boolean().optional() }).parse(req.body);
  const run = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    const srcLines = await tx.query.salesOrderItems.findMany({ where: inArray(salesOrderItems.orderId, d.sourceIds), orderBy: [salesOrderItems.sortOrder] });
    const targetLines = await tx.query.salesOrderItems.findMany({ where: eq(salesOrderItems.orderId, req.params.id), columns: { itemId: true } });
    const auto = new Set(autoAccessoryLines(targetLines, srcLines));
    const out = await absorbOrders(tx, req.params.id, d.sourceIds, { accessoryLineIds: d.accessoryLineIds, allowOtherSites: d.allowOtherSites, userId: req.user.id });
    const chosen = new Set(d.accessoryLineIds ?? [...auto]);
    const orderNo = new Map((await tx.query.salesOrders.findMany({ where: inArray(salesOrders.id, d.sourceIds), columns: { id: true, number: true } })).map((o) => [o.id, o.number]));
    return {
      ...out,
      sourceLines: srcLines.map((l) => ({ id: l.id, order: orderNo.get(l.orderId), description: l.description, unit: l.unit, qty: l.qty, deliveredQty: l.deliveredQty, rate: l.rate, amount: l.amount, suggested: auto.has(l.id), accessory: chosen.has(l.id) })),
    };
  };
  if (d.preview) {
    try {
      await db.transaction(async (tx) => { throw new PreviewRollback(await run(tx)); });
    } catch (e) {
      if (e instanceof PreviewRollback) return res.json({ preview: true, ...(e.result as object) });
      throw e;
    }
  }
  const out = await db.transaction((tx) => run(tx));
  audit(req, 'absorb', 'order', req.params.id, { merged: out.merged, moved: out.moved, accessories: out.accessories });
  res.json(out);
});

/**
 * Link an order line to its inventory item (lines from a client's RA sheet / BOQ saved before their item was picked, or picked wrongly).
 * The item can only be changed while nothing has gone out against the line on a delivery challan.
 */
r.patch('/orders/:id/items/:itemId/item', async (req, res) => {
  if (!can(req.user, 'orders:edit') && !can(req.user, 'invoices:create')) throw forbidden('You may not change this order');
  const { itemId: itemId0, billingOnly, newItem } = z.object({ itemId: z.string().min(1).optional(), billingOnly: z.boolean().optional(),
    /** a new inventory item made from this line (Stores — items:create) and linked to it */
    newItem: z.object({ name: z.string().trim().min(2, 'Enter the item name'), categoryId: z.string().min(1, 'Choose the system'), type: z.enum(['PRODUCT', 'ACCESSORY', 'SERVICE']).default('PRODUCT'),
      brand: z.string().trim().nullish(), model: z.string().trim().nullish(), unit: z.string().trim().nullish() }).optional() }).parse(req.body);
  const line = await db.query.salesOrderItems.findFirst({ where: and(eq(salesOrderItems.id, req.params.itemId), eq(salesOrderItems.orderId, req.params.id)) });
  if (!line) throw notFound('Order line');
  let itemId = itemId0;
  if (newItem) {
    if (!can(req.user, 'items:create')) throw forbidden('New inventory items are added by Stores — pick an existing item, or ask Stores to add it');
    const [it] = await db.insert(items).values({
      sku: await nextCode(db, 'ITEM', 'IT'), name: newItem.name, type: newItem.type, categoryId: newItem.categoryId, brand: newItem.brand || null, model: newItem.model || null,
      hsnSac: line.hsnSac || null, unit: newItem.unit || line.unit, gstRate: line.gstRate, salePrice: Number(line.rate), trackStock: newItem.type !== 'SERVICE',
    }).returning({ id: items.id });
    audit(req, 'create', 'item', it.id, { fromOrder: req.params.id });
    itemId = it.id;
  }
  // "billed as per the RA sheet only": no inventory item for this line (and nothing can be sent against it)
  if (!itemId) {
    if (billingOnly !== true) throw badRequest('Pick the inventory item, or mark the line as billing only');
    const sent = await db.$count(deliveryChallanItems, eq(deliveryChallanItems.orderItemId, line.id));
    if (sent) throw badRequest('Material has already gone out against this line — it needs its inventory item');
    const [row] = await db.update(salesOrderItems).set({ itemId: null, billingOnly: true }).where(eq(salesOrderItems.id, line.id)).returning();
    audit(req, 'billing_only', 'order', req.params.id, { line: line.id, from: line.itemId });
    return res.json(row);
  }
  const item = await db.query.items.findFirst({ where: eq(items.id, itemId), columns: { id: true, name: true, hsnSac: true } });
  if (!item) throw notFound('Inventory item');
  if (line.itemId && line.itemId !== itemId) {
    const sent = await db.$count(deliveryChallanItems, eq(deliveryChallanItems.orderItemId, line.id));
    if (sent) throw badRequest('Material has already gone out against this line on a delivery challan — its inventory item cannot be changed');
  }
  const [row] = await db.update(salesOrderItems).set({ itemId, billingOnly: false, hsnSac: line.hsnSac ?? item.hsnSac ?? null }).where(eq(salesOrderItems.id, line.id)).returning();
  audit(req, 'link_item', 'order', req.params.id, { line: line.id, from: line.itemId, to: itemId });
  res.json(row);
});

/** Site progress: record installed quantity per line (drives "Against Installation" billing). */
r.patch('/orders/:id/items/:itemId/progress', requirePerm('orders:edit'), async (req, res) => {
  const d = z.object({ installedQty: z.coerce.number().min(0).optional(), deliveredQty: z.coerce.number().min(0).optional(),
    /** Super Admin: up to this cumulative supply quantity the old (line) rate applies; beyond it the revised supply rate */
    supplyOldRateUpTo: z.coerce.number().min(0).nullish() }).parse(req.body);
  const line = await db.query.salesOrderItems.findFirst({ where: and(eq(salesOrderItems.id, req.params.itemId), eq(salesOrderItems.orderId, req.params.id)) });
  if (!line) throw notFound('Order line');
  const sa = isSuperAdminPerms(req.user.permissions);
  const ord = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, req.params.id), columns: { billingBasis: true } });
  // Super Admin: correct delivered / installed (e.g. figures brought in from the client's RA sheets); on a certified (RA) site they may be above the order
  const aboveOk = sa && ord?.billingBasis === 'CERTIFIED';
  if (d.deliveredQty !== undefined && !sa) throw forbidden('Only the Super Admin can correct the delivered quantity — it comes from delivery challans');
  if (d.installedQty !== undefined && d.installedQty > line.qty && !aboveOk) throw badRequest(`Installed qty cannot exceed ordered qty (${line.qty})`);
  if (d.deliveredQty !== undefined && d.deliveredQty > line.qty && !aboveOk) throw badRequest(`Delivered qty cannot exceed ordered qty (${line.qty})`);
  const set: Record<string, unknown> = {};
  if (d.supplyOldRateUpTo !== undefined) {
    if (!sa) throw forbidden('Only the Super Admin can set where the revised rate starts');
    if (!line.stageRates || !Object.keys(line.stageRates).length) throw badRequest('This line has no revised rate');
    // the same quantity for every revised stage: supply, installation and testing of what was supplied before stay at the old rate
    const from: Partial<Record<MilestoneStage, number>> = {};
    if (d.supplyOldRateUpTo != null) for (const k of Object.keys(line.stageRates) as MilestoneStage[]) from[k] = d.supplyOldRateUpTo;
    set.stageRateFromQty = Object.keys(from).length ? from : null;
  }
  if (d.installedQty !== undefined) set.installedQty = d.installedQty;
  if (d.deliveredQty !== undefined) set.deliveredQty = d.deliveredQty;
  if (!Object.keys(set).length) throw badRequest('Nothing to change');
  const [row] = await db.update(salesOrderItems).set(set).where(eq(salesOrderItems.id, line.id)).returning();
  if (d.deliveredQty !== undefined) audit(req, 'correct_delivered', 'order', req.params.id, { line: line.id, from: line.deliveredQty, to: d.deliveredQty });
  if (d.supplyOldRateUpTo !== undefined) audit(req, 'old_rate_up_to', 'order', req.params.id, { line: line.id, from: line.stageRateFromQty?.DELIVERY ?? null, to: d.supplyOldRateUpTo });
  await db.update(salesOrders).set({ status: 'IN_PROGRESS' }).where(and(eq(salesOrders.id, req.params.id), eq(salesOrders.status, 'OPEN')));
  res.json(row);
});

r.get('/orders/:id/billing', requirePerm('orders:view'), async (req, res) => {
  const { order: _o, ...rest } = await orderBillingStatus(db, req.params.id);
  res.json(rest);
});

r.get('/orders/:id/pdf', requirePerm('orders:view'), async (req, res) => {
  const { doc, filename } = await orderPdf(req.params.id);
  await sendPdf(res, doc, filename, req.query.download === '1');
});

// ═══════════════════════ Delivery challans ═══════════════════════

const dcSchema = z.object({
  orderId: opt, clientId: z.string(), siteId: opt, date: z.coerce.date().optional(),
  type: z.enum(['SUPPLY', 'RETURNABLE', 'JOB_WORK', 'SITE_TRANSFER']).default('SUPPLY'),
  vehicleNo: opt, transporter: opt, ewayBillNo: opt, location: z.string().default('MAIN'), notes: opt, requisitionId: opt,
  /** needed when the challan sends more than the order still has to send (goes to Management for approval) */
  overQtyReason: opt,
  lines: z.array(z.object({ orderItemId: opt, itemId: opt, description: opt, unit: opt, qty: z.coerce.number().positive(), serialNos: opt,
    hsnSac: opt, altDescription: opt, useAltDescription: z.boolean().optional() })).min(1),
});

r.get('/challans', requirePerm('challans:view'), async (req, res) => {
  const { pageSize, offset, search } = pageParams(req.query);
  const where = listWhere([
    qs(req.query.orderId) ? eq(deliveryChallans.orderId, qs(req.query.orderId)!) : undefined,
    qs(req.query.clientId) ? eq(deliveryChallans.clientId, qs(req.query.clientId)!) : undefined,
    qs(req.query.status) ? eq(deliveryChallans.status, qs(req.query.status)!) : undefined,
    textSearch(search, [deliveryChallans.number, deliveryChallans.vehicleNo], [rel(deliveryChallans.clientId, clients, clients.id, clients.name), rel(deliveryChallans.siteId, sites, sites.id, sites.name, sites.city), rel(deliveryChallans.orderId, salesOrders, salesOrders.id, salesOrders.number)]),
  ]);
  const [data, total] = await Promise.all([
    db.query.deliveryChallans.findMany({
      where, limit: pageSize, offset, orderBy: [desc(deliveryChallans.date), desc(deliveryChallans.number)],
      with: { client: { columns: { id: true, name: true } }, site: { columns: { id: true, name: true } }, order: { columns: { id: true, number: true } } },
    }),
    db.$count(deliveryChallans, where),
  ]);
  res.json({ data, total });
});

r.get('/challans/:id', requirePerm('challans:view'), async (req, res) => {
  const dc = await db.query.deliveryChallans.findFirst({ where: eq(deliveryChallans.id, req.params.id), with: { items: true, client: true, site: true, order: { columns: { id: true, number: true } } } });
  if (!dc) throw notFound('Delivery challan');
  res.json(dc);
});

r.post('/challans', requirePerm('challans:create'), async (req, res) => {
  const d = dcSchema.parse(req.body);
  // a requisition for a project dispatches against that project's order (its quantities apply)
  if (d.requisitionId && !d.orderId) {
    const rq0 = await db.query.requisitions.findFirst({ where: eq(requisitions.id, d.requisitionId), columns: { orderId: true } });
    if (rq0?.orderId) d.orderId = rq0.orderId;
  }
  // supply / site-transfer challans go against the sales order; the only other way is an approved service requisition (for a ticket)
  if (['SUPPLY', 'SITE_TRANSFER'].includes(d.type) && !d.orderId) {
    const rq1 = d.requisitionId ? await db.query.requisitions.findFirst({ where: eq(requisitions.id, d.requisitionId), columns: { ticketId: true } }) : null;
    if (!rq1?.ticketId) await enforceRule('dcRequiresOrder', req.user, 'A delivery challan must be raised against the sales order — open the order and use "Delivery challan". (Only returnable and job-work challans, or material for an approved service requisition, go without one.)');
  }
  const dc = await db.transaction(async (tx) => {
    const client = await tx.query.clients.findFirst({ where: eq(clients.id, d.clientId) });
    if (!client) throw badRequest('Client not found');
    const rq = d.requisitionId ? await requisitionForDoc(tx, d.requisitionId, d.clientId, d.siteId ?? null) : null;
    if (d.siteId) {
      const site = await tx.query.sites.findFirst({ where: eq(sites.id, d.siteId) });
      if (!site || site.clientId !== d.clientId) throw badRequest('Site does not belong to this client');
    }
    const orderLines = d.orderId
      ? await tx.query.salesOrderItems.findMany({ where: eq(salesOrderItems.orderId, d.orderId) })
      : [];
    if (d.orderId) {
      const order = await tx.query.salesOrders.findFirst({ where: eq(salesOrders.id, d.orderId) });
      if (!order || order.clientId !== d.clientId) throw badRequest('Order does not belong to this client');
      if (order.siteId && (d.siteId ?? null) !== order.siteId) throw badRequest(`The site comes from order ${order.number} and cannot be changed on the challan`);
      if (['CANCELLED', 'CLOSED', 'DRAFT'].includes(order.status)) throw badRequest(order.status === 'DRAFT' ? `${order.number} is still a draft — confirm the order first` : `Order is ${order.status.toLowerCase()}`);
    }
    const byId = new Map(orderLines.map((l) => [l.id, l]));
    const lines = d.lines.map((l, i) => {
      // an item that is an order line counts against that line (delivered qty), e.g. when sent against a requisition
      if (!l.orderItemId && l.itemId && d.orderId) {
        const match = orderLines.find((ol) => ol.itemId === l.itemId && r3(ol.qty - ol.deliveredQty) > 0);
        if (match) l.orderItemId = match.id;
      }
      const ol = l.orderItemId ? byId.get(l.orderItemId) : undefined;
      if (ol?.billingOnly) throw badRequest(`${ol.description.slice(0, 60)}: billed as per the RA sheet only — nothing is sent against it from stores`);
      if (l.orderItemId && !ol) throw badRequest(`Line ${i + 1}: not part of the order`);
      // more than the order still has to send: allowed only with Management approval
      const excessQty = ol ? Math.max(0, r3(l.qty - Math.max(0, r3(ol.qty - ol.deliveredQty)))) : 0;
      const description = l.description ?? ol?.description;
      if (!description) throw badRequest(`Line ${i + 1} needs a description`);
      if (l.useAltDescription && !l.altDescription) throw badRequest(`Line ${i + 1}: write the description to print, or untick “print my description”`);
      return { orderItemId: ol?.id ?? null, itemId: l.itemId ?? ol?.itemId ?? null, description, hsnSac: l.hsnSac ?? ol?.hsnSac ?? null, altDescription: l.altDescription ?? null, useAltDescription: !!(l.useAltDescription && l.altDescription),
        unit: l.unit ?? ol?.unit ?? 'Nos', qty: l.qty, excessQty, serialNos: l.serialNos };
    });
    // HSN from the item master where the line has none
    const needHsn = [...new Set(lines.filter((l) => !l.hsnSac && l.itemId).map((l) => l.itemId!))];
    if (needHsn.length) {
      const hs = new Map((await tx.select({ id: items.id, h: items.hsnSac }).from(items).where(inArray(items.id, needHsn))).map((x) => [x.id, x.h]));
      for (const l of lines) if (!l.hsnSac && l.itemId) l.hsnSac = hs.get(l.itemId) ?? null;
    }
    // other lines on an order's challan are its accessories & consumables — never more than still to be sent
    const extra = lines.filter((l) => !l.orderItemId);
    if (d.orderId && extra.length) {
      const st = await projectMaterialStatus(tx, d.orderId);
      const acc = new Map(st.accessories.map((a) => [a.key, a]));
      const want = new Map<string, number>();
      for (const l of extra) want.set(materialKey(l), r3((want.get(materialKey(l)) ?? 0) + l.qty));
      // not on the order / accessories list, or beyond what is still to be sent: the excess needs approval
      const left = new Map([...want.keys()].map((k) => [k, Math.max(0, acc.get(k)?.pending ?? 0)]));
      for (const l of extra) {
        const k = materialKey(l); const room = left.get(k) ?? 0;
        const within = Math.min(room, l.qty);
        left.set(k, r3(room - within));
        l.excessQty = r3(l.qty - within);
      }
    }
    // the Super Admin's challan needs no one else's approval, even beyond the order
    const sa = isSuperAdminPerms(req.user.permissions);
    const over = sa ? [] : lines.filter((l) => l.excessQty > 0);
    if (over.length && !d.overQtyReason) {
      throw badRequest(`More than the order still has to send — ${over.map((l) => `${l.description}: ${l.excessQty} ${l.unit} extra`).join('; ')}. Give the reason; the challan then goes to Management for approval (stock moves once approved).`);
    }
    const number = await nextNumber(tx, 'CHALLAN', d.date);
    const [dc] = await tx.insert(deliveryChallans).values({
      number, date: d.date ?? new Date(), type: d.type, orderId: d.orderId, clientId: d.clientId, siteId: d.siteId, vehicleNo: d.vehicleNo,
      transporter: d.transporter, ewayBillNo: d.ewayBillNo, location: d.location, notes: d.notes, createdById: req.user.id, requisitionId: rq?.id ?? null,
      status: over.length ? 'PENDING_APPROVAL' : 'DISPATCHED', overQtyReason: over.length || sa ? d.overQtyReason ?? null : null,
      ...(sa && lines.some((l) => l.excessQty > 0) ? { approvedById: req.user.id, approvedAt: new Date() } : {}),
    }).returning();
    await tx.insert(deliveryChallanItems).values(lines.map((l) => ({ ...l, challanId: dc.id })));
    if (!over.length) await postChallan(tx, dc.id, req.user.id);
    return { ...dc, over };
  });
  const { over, ...row } = dc;
  if (over.length) {
    await notifyPermission('challans:approve', { type: 'APPROVAL', title: `Challan ${row.number} needs approval — more than the order`, body: over.map((l) => `${l.description}: +${l.excessQty} ${l.unit}`).join('; '), link: `/challans/${row.id}`, entityType: 'challan', entityId: row.id }, req.user.id);
  } else if (d.orderId && d.type === 'SUPPLY') await notifyProjectsHead(d.orderId, row.number, 'dispatched', req.user.id);
  audit(req, 'create', 'challan', row.id, over.length ? { over: over.map((l) => ({ d: l.description, excess: l.excessQty })) } : undefined);
  res.status(201).json(row);
});

/** Dispatch a challan: order delivered quantities, stock out, the requisition it was for. */
async function postChallan(tx: Tx, dcId: string, userId: string) {
  const dc = await tx.query.deliveryChallans.findFirst({ where: eq(deliveryChallans.id, dcId), with: { items: true } });
  if (!dc) throw notFound('Delivery challan');
  for (const l of dc.items) {
    if (!l.orderItemId) continue;
    const ol = await tx.query.salesOrderItems.findFirst({ where: eq(salesOrderItems.id, l.orderItemId) });
    if (ol) await tx.update(salesOrderItems).set({ deliveredQty: r3(ol.deliveredQty + l.qty) }).where(eq(salesOrderItems.id, ol.id));
  }
  await postStock(tx, dc.items.map((l) => ({ itemId: l.itemId, qty: -l.qty, refType: 'DC', refId: dc.id, refNo: dc.number, location: dc.location, createdById: userId })));
  if (dc.requisitionId) {
    const rq = await requisitionForDoc(tx, dc.requisitionId, dc.clientId, dc.siteId ?? null).catch(() => null);
    if (rq) await markRequisitionUsed(tx, rq, { kind: 'Delivery challan', number: dc.number }, userId, dc.items.map((l) => ({ itemId: l.itemId, description: l.description, qty: l.qty })));
  }
  if (dc.orderId) await tx.update(salesOrders).set({ status: 'IN_PROGRESS' }).where(and(eq(salesOrders.id, dc.orderId), eq(salesOrders.status, 'OPEN')));
}

/** Management: approve (stock goes out now) or reject a challan that sends more than the order. */
const decideChallan = (action: 'approve' | 'reject') => async (req: Request, res: Response) => {
  const { reason } = z.object({ reason: z.string().trim().optional() }).parse(req.body ?? {});
  const dc = await db.transaction(async (tx) => {
    const dc = await tx.query.deliveryChallans.findFirst({ where: eq(deliveryChallans.id, req.params.id) });
    if (!dc) throw notFound('Delivery challan');
    if (dc.status !== 'PENDING_APPROVAL') throw badRequest(`This challan is ${dc.status.toLowerCase().replace('_', ' ')}`);
    if (action === 'approve') {
      await tx.update(deliveryChallans).set({ status: 'DISPATCHED', approvedById: req.user.id, approvedAt: new Date() }).where(eq(deliveryChallans.id, dc.id));
      await postChallan(tx, dc.id, req.user.id);
    } else {
      if (!reason || reason.length < 3) throw badRequest('Give a reason for rejecting');
      await tx.update(deliveryChallans).set({ status: 'REJECTED', rejectReason: reason, approvedById: req.user.id, approvedAt: new Date() }).where(eq(deliveryChallans.id, dc.id));
    }
    return dc;
  });
  if (dc.createdById) await notifyUsers([dc.createdById], { type: 'APPROVAL', title: `Challan ${dc.number} ${action === 'approve' ? 'approved — dispatch it' : 'rejected'}`, body: reason, link: `/challans/${dc.id}`, entityType: 'challan', entityId: dc.id });
  if (action === 'approve' && dc.orderId && dc.type === 'SUPPLY') await notifyProjectsHead(dc.orderId, dc.number, 'dispatched', req.user.id);
  audit(req, action, 'challan', dc.id, { reason });
  res.json({ ok: true });
};
r.post('/challans/:id/approve', requirePerm('challans:approve'), decideChallan('approve'));
r.post('/challans/:id/reject', requirePerm('challans:approve'), decideChallan('reject'));

/** Material for an order has gone to site → the head of the Projects department plans the installation. */
async function notifyProjectsHead(orderId: string, challanNo: string, what: 'dispatched' | 'delivered', exceptUserId?: string) {
  const projects = await db.query.departments.findFirst({ where: and(ilike(departments.name, 'projects%'), eq(departments.active, true)), columns: { headId: true } });
  if (!projects?.headId) return;
  const o = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, orderId), columns: { number: true } });
  await notifyUsers([projects.headId], {
    title: `Material ${what} — ${o?.number ?? ''}`, body: `Challan ${challanNo}${what === 'delivered' ? ': assign the installation' : ''}`,
    type: 'TICKET', link: `/orders/${orderId}`, entityType: 'ORDER', entityId: orderId,
  }, exceptUserId);
}

r.post('/challans/:id/delivered', requirePerm('challans:edit'), async (req, res) => {
  const { receivedBy } = z.object({ receivedBy: opt }).parse(req.body ?? {});
  const [row] = await db.update(deliveryChallans).set({ status: 'DELIVERED', receivedBy })
    .where(and(eq(deliveryChallans.id, req.params.id), eq(deliveryChallans.status, 'DISPATCHED'))).returning();
  if (!row) throw badRequest('Challan not found or not in DISPATCHED state');
  if (row.orderId && row.type === 'SUPPLY') await notifyProjectsHead(row.orderId, row.number, 'delivered', req.user.id);
  res.json(row);
});

r.post('/challans/:id/cancel', requirePerm('challans:edit'), async (req, res) => {
  await db.transaction(async (tx) => {
    const dc = await tx.query.deliveryChallans.findFirst({ where: eq(deliveryChallans.id, req.params.id), with: { items: true } });
    if (!dc) throw notFound('Delivery challan');
    if (dc.status === 'CANCELLED') throw badRequest('Already cancelled');
    if (['PENDING_APPROVAL', 'REJECTED'].includes(dc.status)) { await tx.update(deliveryChallans).set({ status: 'CANCELLED' }).where(eq(deliveryChallans.id, dc.id)); return; }
    for (const l of dc.items) {
      if (!l.orderItemId) continue;
      const ol = await tx.query.salesOrderItems.findFirst({ where: eq(salesOrderItems.id, l.orderItemId) });
      if (ol) await tx.update(salesOrderItems).set({ deliveredQty: Math.max(0, r3(ol.deliveredQty - l.qty)) }).where(eq(salesOrderItems.id, ol.id));
    }
    await postStock(tx, dc.items.map((l) => ({ itemId: l.itemId, qty: l.qty, refType: 'DC_CANCEL', refId: dc.id, refNo: dc.number, location: dc.location, createdById: req.user.id })), { allowNegative: true });
    await tx.update(deliveryChallans).set({ status: 'CANCELLED' }).where(eq(deliveryChallans.id, dc.id));
  });
  audit(req, 'cancel', 'challan', req.params.id);
  res.json({ ok: true });
});

r.get('/challans/:id/pdf', requirePerm('challans:view'), async (req, res) => {
  const st = await db.query.deliveryChallans.findFirst({ where: eq(deliveryChallans.id, req.params.id), columns: { status: true } });
  if (st && ['PENDING_APPROVAL', 'REJECTED'].includes(st.status)) throw badRequest(st.status === 'REJECTED' ? 'This challan was rejected — it cannot be printed' : 'This challan is waiting for Management approval — print it once approved');
  const { doc, filename } = await challanPdf(req.params.id);
  await sendPdf(res, doc, filename, req.query.download === '1');
});

export default r;
