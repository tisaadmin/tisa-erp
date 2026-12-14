import { Router } from 'express';
import { markRequisitionUsed, requisitionForDoc } from '../services/requisitions';
import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, ilike, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db, type Tx } from '../db';
import { amcContracts, clients, invoiceItems, invoices, items, paymentReceipts, salesOrderItems, salesOrders, sites, type MilestoneStage } from '../db/schema';
import { rel, textSearch } from '../lib/search';
import { audit } from '../lib/audit';
import { addDays, dayRange } from '../lib/dates';
import { calcTotals, inCurrency, r2, r3 } from '../lib/gst';
import { badRequest, forbidden, HttpError, notFound, pageParams } from '../lib/http';
import { isSuperAdminPerms } from '../lib/loginPolicy';
import { workflowRules } from '../services/workflow';
import { sendMail } from '../lib/mailer';
import { nextNumber } from '../lib/numbering';
import { pdfToBuffer, STAGE_LABEL } from '../lib/pdf';
import { requirePerm } from '../middleware/auth';
import { orderBillingStatus, STAGES } from '../services/billing';
import { getCompany, resolvePlaceOfSupply } from '../services/company';
import { invoicePdf } from '../services/documents';
import { lineSchema, priceLines } from '../services/lines';
import { sendPdf } from './sales';

const r = Router();
const opt = z.string().trim().nullish().transform((v) => (v === '' ? null : v));
const qs = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const draftNo = () => `DRAFT-${randomBytes(4).toString('hex').toUpperCase()}`;

r.get('/invoices', requirePerm('invoices:view'), async (req, res) => {
  const { pageSize, offset, search } = pageParams(req.query);
  const conds: (SQL | undefined)[] = [
    qs(req.query.status) ? inArray(invoices.status, qs(req.query.status)!.split(',')) : undefined,
    qs(req.query.type) ? eq(invoices.type, qs(req.query.type)!) : undefined,
    qs(req.query.clientId) ? eq(invoices.clientId, qs(req.query.clientId)!) : undefined,
    qs(req.query.orderId) ? eq(invoices.orderId, qs(req.query.orderId)!) : undefined,
    qs(req.query.siteId) ? eq(invoices.siteId, qs(req.query.siteId)!) : undefined,
    req.query.overdue === '1' ? and(inArray(invoices.status, ['ISSUED', 'PARTIALLY_PAID']), lt(invoices.dueDate, new Date())) : undefined,
    textSearch(search, [invoices.number], [rel(invoices.clientId, clients, clients.id, clients.name, clients.code), rel(invoices.siteId, sites, sites.id, sites.name), rel(invoices.orderId, salesOrders, salesOrders.id, salesOrders.number)]),
  ];
  const c = conds.filter((x): x is SQL => !!x);
  const where = c.length ? and(...c) : undefined;
  const [data, total] = await Promise.all([
    db.query.invoices.findMany({
      where, limit: pageSize, offset, orderBy: [desc(invoices.date), desc(invoices.createdAt)],
      with: { client: { columns: { id: true, name: true } }, site: { columns: { id: true, name: true } }, order: { columns: { id: true, number: true } } },
    }),
    db.$count(invoices, where),
  ]);
  res.json({ data, total });
});

r.get('/invoices/:id', requirePerm('invoices:view'), async (req, res) => {
  const inv = await db.query.invoices.findFirst({
    where: eq(invoices.id, req.params.id),
    with: { items: { orderBy: [invoiceItems.sortOrder] }, payments: true, client: true, site: true, order: { columns: { id: true, number: true, clientPoNo: true } } },
  });
  if (!inv) throw notFound('Invoice');
  res.json(inv);
});

/** a line's own wording, printed instead of the item description when chosen */
const altOf = (l: { altDescription?: string | null; useAltDescription?: boolean }) => {
  const t = l.altDescription?.trim() || null;
  if (l.useAltDescription && !t) throw badRequest('Write the description to print, or untick “print my description”');
  return { altDescription: t, useAltDescription: !!(l.useAltDescription && t) };
};

/** Draft invoice / RA bill: the wording printed for a line (own description or the item's). */
r.patch('/invoices/:id/items/:itemId', requirePerm('invoices:create'), async (req, res) => {
  const d = z.object({ altDescription: opt, useAltDescription: z.boolean().optional(), hsnSac: opt }).parse(req.body);
  const inv = await db.query.invoices.findFirst({ where: eq(invoices.id, req.params.id), columns: { status: true } });
  if (!inv) throw notFound('Invoice');
  if (inv.status !== 'DRAFT') throw badRequest('Only a draft can be changed — the invoice is issued');
  const set: Record<string, unknown> = { ...altOf(d) };
  if (d.hsnSac !== undefined) set.hsnSac = d.hsnSac;
  const [row] = await db.update(invoiceItems).set(set).where(and(eq(invoiceItems.id, req.params.itemId), eq(invoiceItems.invoiceId, req.params.id))).returning();
  if (!row) throw notFound('Invoice line');
  res.json(row);
});

// ── Manual invoice (service visit, AMC, one-off supply, proforma) ──
const manualSchema = z.object({
  type: z.enum(['TAX_INVOICE', 'SERVICE', 'INSTALLATION', 'AMC', 'PROFORMA']).default('SERVICE'),
  clientId: z.string(), siteId: opt, amcId: opt, ticketId: opt, date: z.coerce.date().optional(), dueDate: z.coerce.date().nullish(),
  notes: opt, terms: opt, requisitionId: opt, lines: z.array(lineSchema.extend({ qty: z.coerce.number().positive(), altDescription: opt, useAltDescription: z.boolean().optional() })).min(1),
});

r.post('/invoices', requirePerm('invoices:create'), async (req, res) => {
  const d = manualSchema.parse(req.body);
  // without a sales order: services only (visit, installation, AMC …) — material goes through its order
  if ((await workflowRules()).invoiceRequiresOrder) {
    if (d.type === 'TAX_INVOICE') throw new HttpError(403, 'A supply invoice is made from the sales order (order → Running bill). Without an order you can invoice only services — choose Service visit, Installation or AMC.');
    const ids = [...new Set(d.lines.map((l) => l.itemId).filter((x): x is string => !!x))];
    const goods = ids.length ? await db.select({ id: items.id, name: items.name, type: items.type }).from(items).where(inArray(items.id, ids)) : [];
    const material = goods.filter((g) => g.type !== 'SERVICE');
    if (material.length) throw new HttpError(403, `${material.map((g) => g.name).slice(0, 4).join(', ')}${material.length > 4 ? '…' : ''}: material cannot be invoiced without a sales order — bill it from its order (Running bill). Only services can be invoiced here.`);
    const hsnGoods = d.lines.filter((l) => !l.itemId && l.hsnSac && !/^\s*99/.test(l.hsnSac));
    if (hsnGoods.length) throw new HttpError(403, `${hsnGoods.map((l) => `${l.description ?? 'line'} (HSN ${l.hsnSac})`).slice(0, 3).join(', ')}: an HSN code means goods — material is billed from its sales order. Services use a SAC code (99…).`);
  }
  const inv = await db.transaction(async (tx) => {
    const ctx = await resolvePlaceOfSupply(tx, d.clientId, d.siteId);
    const rq = d.requisitionId ? await requisitionForDoc(tx, d.requisitionId, d.clientId, d.siteId ?? null) : null;
    if (d.amcId) {
      const amc = await tx.query.amcContracts.findFirst({ where: eq(amcContracts.id, d.amcId) });
      if (!amc || amc.clientId !== d.clientId) throw badRequest('AMC does not belong to this client');
    }
    const { rows, totals } = await priceLines(tx, d.lines, ctx.isInterState);
    const date = d.date ?? new Date();
    const [inv] = await tx.insert(invoices).values({
      number: draftNo(), type: d.type, date, dueDate: d.dueDate ?? addDays(date, ctx.client.paymentTermsDays), clientId: d.clientId, siteId: d.siteId,
      amcId: d.amcId, ticketId: d.ticketId, placeOfSupply: ctx.placeOfSupply, isInterState: ctx.isInterState, billingGstin: ctx.billingGstin,
      notes: d.notes, terms: d.terms, ...totals, createdById: req.user.id, requisitionId: rq?.id ?? null,
    }).returning();
    await tx.insert(invoiceItems).values(rows.map(({ paymentTerms: _p, ...l }, i) => ({ ...l, invoiceId: inv.id, ...altOf(d.lines[i]) })));
    if (rq) await markRequisitionUsed(tx, rq, { kind: 'Draft invoice', number: inv.number }, req.user.id);
    return inv;
  });
  audit(req, 'create', 'invoice', inv.id);
  res.status(201).json(inv);
});

// ── Running bill against an order's milestone schedule ──
export const raSchema = z.object({
  orderId: z.string(), date: z.coerce.date().optional(), dueDate: z.coerce.date().nullish(), notes: opt,
  proforma: z.boolean().default(false),
  /** Shortcut: bill every eligible-but-unbilled qty for these stages */
  stages: z.array(z.enum(STAGES as [MilestoneStage, ...MilestoneStage[]])).optional(),
  lines: z.array(z.object({ orderItemId: z.string(), stage: z.enum(STAGES as [MilestoneStage, ...MilestoneStage[]]), qty: z.coerce.number().positive() })).optional(),
});

r.post('/invoices/running-bill', requirePerm('invoices:create'), async (req, res) => {
  const d = raSchema.parse(req.body);
  const inv = await db.transaction((tx) => createRunningBill(tx, d, req.user.id));
  audit(req, 'create', 'running_bill', inv.id);
  res.status(201).json(inv);
});

/** Draft running bill for milestone quantities of an order (shared with the RA-bill sheet import). */
/** Price the lines of a running bill against what is still billable on the order. */
async function buildRaRows(tx: Tx, d: { orderId: string; lines?: { orderItemId: string; stage: MilestoneStage; qty: number }[] | null; stages?: MilestoneStage[] | null }) {
  // lock the order row so two people can't bill the same milestone simultaneously
  await tx.execute(sql`select id from ${salesOrders} where id = ${d.orderId} for update`);
  const { order, lines } = await orderBillingStatus(tx, d.orderId);
  if (['CANCELLED'].includes(order.status)) throw badRequest('Order is cancelled');
  if (order.status === 'DRAFT') throw badRequest(`${order.number} is still a draft — confirm the order before billing`);
  const ctx = await resolvePlaceOfSupply(tx, order.clientId, order.siteId);
  const byId = new Map(lines.map((l) => [l.orderItemId, l]));

  const wanted: { orderItemId: string; stage: MilestoneStage; qty: number }[] = d.lines?.length
    ? d.lines
    : lines.flatMap((l) => l.stages.filter((s) => d.stages!.includes(s.stage) && s.billableQty > 0).map((s) => ({ orderItemId: l.orderItemId, stage: s.stage, qty: s.billableQty })));
  if (!wanted.length) throw badRequest('Nothing is billable for the selected milestones yet (check deliveries / installed quantities)');

  const used = new Map<string, number>();
  let n = 0;
  const rows = wanted.flatMap((w, i) => {
    const l = byId.get(w.orderItemId);
    if (!l) throw badRequest(`Line ${i + 1} is not part of this order`);
    const st = l.stages.find((s) => s.stage === w.stage);
    if (!st) throw badRequest(`${l.description}: stage ${w.stage} is not in its payment schedule`);
    if (st.percent === 0) throw badRequest(`${l.description}: ${STAGE_LABEL[w.stage]} is 0% on this order — nothing to bill`);
    if (![0, 0.25, 3, 5, 12, 18, 28, 40].includes(Number(l.gstRate))) throw badRequest(`${l.description}: GST ${l.gstRate}% is an overall rate carried over from the old ERP (items with different GST rates) — import the detailed order (Order Forms → Import from file) before billing`);
    const k = `${w.orderItemId}|${w.stage}`;
    const already = used.get(k) ?? 0;
    if (w.qty + already > st.billableQty + 1e-9) {
      throw badRequest(`${l.description} — ${STAGE_LABEL[w.stage]}: only ${r3(st.billableQty - already)} ${l.unit} billable (eligible ${st.eligibleQty}, billed ${st.billedQty})`);
    }
    used.set(k, already + w.qty);
    // a client BOQ line billed as supply / installation: the stage's own rate at 100% (supply rate = line rate × supply share)
    const row = (qty: number, rate: number, tag: string) => (l.split ? {
      orderItemId: l.orderItemId, itemId: l.itemId, description: `${l.description} — ${w.stage === 'DELIVERY' ? 'Supply' : 'Installation'}${tag}`, hsnSac: l.hsnSac, unit: l.unit,
      milestone: w.stage, milestonePercent: 100, qty, rate: r2((rate * st.percent) / 100), discountPct: l.discountPct, gstRate: l.gstRate, sortOrder: n++,
    } : {
      orderItemId: l.orderItemId, itemId: l.itemId, description: `${l.description} — ${STAGE_LABEL[w.stage]} @ ${st.percent}%${tag}`, hsnSac: l.hsnSac, unit: l.unit,
      milestone: w.stage, milestonePercent: st.percent, qty, rate, discountPct: l.discountPct, gstRate: l.gstRate, sortOrder: n++,
    });
    // a revised stage rate that applies only beyond what was delivered before the revision: the quantity up to it stays at the old rate
    if (st.rateFromQty != null && Math.abs(st.rate - st.baseRate) > 1e-9) {
      const old = Math.max(0, Math.min(w.qty, r3(st.rateFromQty - st.billedQty - already)));
      const neu = r3(w.qty - old);
      return [...(old > 0 ? [row(old, st.baseRate, ' (old rate)')] : []), ...(neu > 0 ? [row(neu, st.rate, ' (revised rate)')] : [])];
    }
    return [row(w.qty, st.rate, '')];
  });
  const { lines: calcs, totals: t0 } = calcTotals(rows, ctx.isInterState);
  const totals = inCurrency(t0, order.currency);
  return { order, ctx, rows, calcs, totals };
}

export async function createRunningBill(tx: Tx, d: z.infer<typeof raSchema>, userId: string) {
  if (!d.lines?.length && !d.stages?.length) throw badRequest('Pick milestone stages or individual lines to bill');
  const { order, ctx, rows, calcs, totals } = await buildRaRows(tx, d);
  const date = d.date ?? new Date();
  const [inv] = await tx.insert(invoices).values({
    // an export order is billed in its currency; the exchange rate is entered on each bill
    currency: order.currency,
    number: draftNo(), type: d.proforma ? 'PROFORMA' : 'RUNNING_BILL', date, dueDate: d.dueDate ?? addDays(date, ctx.client.paymentTermsDays),
    clientId: order.clientId, siteId: order.siteId, orderId: order.id, placeOfSupply: ctx.placeOfSupply, isInterState: ctx.isInterState,
    billingGstin: ctx.billingGstin, notes: d.notes, ...totals, createdById: userId,
  }).returning();
  await tx.insert(invoiceItems).values(rows.map((row, i) => ({ ...row, invoiceId: inv.id, taxable: calcs[i].taxable, taxAmount: calcs[i].taxAmount, amount: calcs[i].amount })));
  return inv;
}

/**
 * Draft running bill (also one made from an uploaded RA sheet): change the quantities billed per line and stage.
 * 0 takes a line off the bill. Checked again against what is still billable on the order; own wording / HSN on a line stays.
 */
r.put('/invoices/:id/lines', requirePerm('invoices:create'), async (req, res) => {
  const { lines } = z.object({ lines: z.array(z.object({ orderItemId: z.string(), stage: z.enum(STAGES as [MilestoneStage, ...MilestoneStage[]]), qty: z.coerce.number().min(0),
    /** Super Admin: this bill's rate for the line (e.g. old supply at the old rate after an escalation) */ rate: z.coerce.number().min(0).nullish() })).min(1) }).parse(req.body);
  if (lines.some((l) => l.rate != null) && !isSuperAdminPerms(req.user.permissions)) throw forbidden('Only the Super Admin can change a rate on the bill');
  const out = await db.transaction(async (tx) => {
    const inv = await tx.query.invoices.findFirst({ where: eq(invoices.id, req.params.id), with: { items: true } });
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'DRAFT') throw badRequest('Only a draft can be changed — this bill is issued (cancel it and make a new one)');
    if (inv.type !== 'RUNNING_BILL' || !inv.orderId) throw badRequest('Only a running (RA) bill against an order can be changed here');
    const keep = lines.filter((l) => l.qty > 0);
    if (!keep.length) throw badRequest('At least one line needs a quantity — or delete the draft');
    const own = new Map(inv.items.map((l) => [`${l.orderItemId}|${l.milestone}`, l]));
    // the draft's own lines must not count as already billed while it is re-priced
    await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, inv.id));
    const built = await buildRaRows(tx, { orderId: inv.orderId, lines: keep });
    let { calcs, totals } = built;
    const { rows } = built;
    // a rate set on this bill only (the order keeps its rates)
    const rateOf = new Map(keep.filter((l) => l.rate != null).map((l) => [`${l.orderItemId}|${l.stage}`, Number(l.rate)]));
    if (rateOf.size) {
      for (const row of rows) { const r0 = rateOf.get(`${row.orderItemId}|${row.milestone}`); if (r0 != null && Math.abs(r0 - row.rate) > 1e-9) { row.rate = r0; row.description = row.description.replace(/ \((old|revised) rate\)$/, ''); } }
      const again = calcTotals(rows, built.ctx.isInterState);
      calcs = again.lines; totals = inCurrency(again.totals, built.order.currency);
    }
    await tx.update(invoices).set({ ...totals }).where(eq(invoices.id, inv.id));
    await tx.insert(invoiceItems).values(rows.map((row, i) => {
      const was = own.get(`${row.orderItemId}|${row.milestone}`);
      return { ...row, invoiceId: inv.id, taxable: calcs[i].taxable, taxAmount: calcs[i].taxAmount, amount: calcs[i].amount,
        ...(was ? { hsnSac: was.hsnSac ?? row.hsnSac, altDescription: was.altDescription, useAltDescription: was.useAltDescription } : {}) };
    }));
    return { id: inv.id, before: inv.items.map((l) => ({ orderItemId: l.orderItemId, stage: l.milestone, qty: l.qty })), after: keep, total: totals.total };
  });
  audit(req, 'edit_lines', 'invoice', out.id, { before: out.before, after: out.after });
  res.json(out);
});

/**
 * Super Admin: an issued RA bill with no payment is cancelled and made again as a draft with the same quantities at the order's
 * current rates (e.g. after a rate revision that applies from this bill). Issuing the draft gives it the next invoice number.
 */
r.post('/invoices/:id/remake', async (req, res) => {
  if (!isSuperAdminPerms(req.user.permissions)) throw forbidden('Only the Super Admin can remake an issued bill');
  const { reason } = z.object({ reason: z.string().trim().min(3, 'Give the reason') }).parse(req.body);
  const out = await db.transaction(async (tx) => {
    const inv = await tx.query.invoices.findFirst({ where: eq(invoices.id, req.params.id), with: { items: true } });
    if (!inv) throw notFound('Invoice');
    if (inv.type !== 'RUNNING_BILL' || !inv.orderId) throw badRequest('Only a running (RA) bill against an order can be remade');
    if (!['ISSUED', 'DRAFT'].includes(inv.status)) throw badRequest(`This bill is ${inv.status.toLowerCase().replace('_', ' ')}`);
    if (Number(inv.amountPaid) > 0) throw badRequest('A payment is recorded against this bill — issue a credit note instead');
    const lines = inv.items.filter((l) => l.orderItemId && l.milestone).map((l) => ({ orderItemId: l.orderItemId!, stage: l.milestone as MilestoneStage, qty: Number(l.qty) }));
    if (!lines.length) throw badRequest('This bill has no order lines to bill again');
    await tx.update(invoices).set({ status: 'CANCELLED', notes: `${inv.notes ? inv.notes + '\n' : ''}Cancelled: ${reason} — remade at the current rates` }).where(eq(invoices.id, inv.id));
    const nd = await createRunningBill(tx, { orderId: inv.orderId, date: inv.date, proforma: false, lines, notes: [inv.notes?.split('\n')[0], `Remakes ${inv.number} at the current rates (${reason})`].filter(Boolean).join('\n') }, req.user.id);
    return { cancelled: inv.number, draftId: nd.id, total: nd.total };
  });
  audit(req, 'remake', 'invoice', req.params.id, out);
  res.json(out);
});

/** Draft → Issued: assigns the final GST-compliant consecutive number. */
r.post('/invoices/:id/issue', requirePerm('invoices:create'), async (req, res) => {
  const inv = await db.transaction(async (tx) => {
    const inv = await tx.query.invoices.findFirst({ where: eq(invoices.id, req.params.id) });
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'DRAFT') throw badRequest('Only drafts can be issued');
    if (inv.currency !== 'INR' && !inv.exchangeRate) throw badRequest(`Enter the exchange rate (INR per ${inv.currency}) on this bill before issuing it`);
    let raBillNo: number | null = null;
    if (inv.type === 'RUNNING_BILL' && inv.orderId) {
      // continues the client's RA numbering when earlier RA bills were raised before the ERP
      const ord = await tx.query.salesOrders.findFirst({ where: eq(salesOrders.id, inv.orderId), columns: { raBillOffset: true, number: true, sourceData: true } });
      // an order made from the client's RA sheet: every billed line must be linked to its inventory item first
      if ((ord?.sourceData as { system?: string } | null)?.system === 'RA sheet') {
        const billed = await tx.query.invoiceItems.findMany({ where: eq(invoiceItems.invoiceId, inv.id), columns: { orderItemId: true } });
        const ids = [...new Set(billed.map((b) => b.orderItemId).filter((x): x is string => !!x))];
        const open = ids.length ? await tx.query.salesOrderItems.findMany({ where: and(inArray(salesOrderItems.id, ids), isNull(salesOrderItems.itemId), eq(salesOrderItems.billingOnly, false)), columns: { sourceKey: true, description: true } }) : [];
        if (open.length) throw badRequest(`Link the inventory item on ${ord!.number} for ${open.length} line${open.length > 1 ? 's' : ''} of this bill first: ${open.slice(0, 8).map((o) => o.sourceKey ?? o.description.slice(0, 30)).join(', ')}${open.length > 8 ? '…' : ''}`);
      }
      raBillNo = (ord?.raBillOffset ?? 0) + (await tx.$count(invoices, and(eq(invoices.orderId, inv.orderId), eq(invoices.type, 'RUNNING_BILL'), inArray(invoices.status, ['ISSUED', 'PARTIALLY_PAID', 'PAID'])))) + 1;
    }
    const number = await nextNumber(tx, inv.type === 'PROFORMA' ? 'PROFORMA' : 'INVOICE', inv.date);
    const [row] = await tx.update(invoices).set({ number, status: 'ISSUED', raBillNo }).where(eq(invoices.id, inv.id)).returning();
    if (inv.type === 'RUNNING_BILL' && inv.orderId) {
      // client-certified site: installation billed up to now is installation done — bring the installed qty up to it
      const o = await tx.query.salesOrders.findFirst({ where: eq(salesOrders.id, inv.orderId), columns: { billingBasis: true } });
      if (o?.billingBasis === 'CERTIFIED') {
        const st = await orderBillingStatus(tx, inv.orderId);
        for (const l of st.lines) {
          const billedInst = l.stages.find((x) => x.stage === 'INSTALLATION')?.billedQty ?? 0;
          const want = Math.min(Number(l.qty), billedInst);
          if (want > Number(l.installedQty) + 1e-9) await tx.update(salesOrderItems).set({ installedQty: want }).where(eq(salesOrderItems.id, l.orderItemId));
        }
      }
    }
    return row;
  });
  audit(req, 'issue', 'invoice', inv.id, { number: inv.number });
  res.json(inv);
});

/** Foreign-currency bill: the exchange rate (INR per unit) for the books — entered per bill, also correctable after issue. */
/** Draft invoice / RA bill: change its date (and due date). The date it carries is the date it is issued with. */
r.patch('/invoices/:id/date', requirePerm('invoices:create'), async (req, res) => {
  const d = z.object({ date: z.coerce.date(), dueDate: z.coerce.date().nullish() }).parse(req.body);
  const inv = await db.query.invoices.findFirst({ where: eq(invoices.id, req.params.id) });
  if (!inv) throw notFound('Invoice');
  if (inv.status !== 'DRAFT') throw badRequest('Only a draft can be re-dated — the bill is issued');
  const client = await db.query.clients.findFirst({ where: eq(clients.id, inv.clientId), columns: { paymentTermsDays: true } });
  const [row] = await db.update(invoices).set({ date: d.date, dueDate: d.dueDate ?? addDays(d.date, client?.paymentTermsDays ?? 30) }).where(eq(invoices.id, inv.id)).returning();
  audit(req, 'date', 'invoice', inv.id, { from: inv.date, to: d.date });
  res.json(row);
});

r.patch('/invoices/:id/exchange-rate', requirePerm('invoices:create'), async (req, res) => {
  const { exchangeRate } = z.object({ exchangeRate: z.coerce.number().positive() }).parse(req.body);
  const inv = await db.query.invoices.findFirst({ where: eq(invoices.id, req.params.id), columns: { id: true, currency: true, status: true } });
  if (!inv) throw notFound('Invoice');
  if (inv.currency === 'INR') throw badRequest('This bill is in INR');
  if (inv.status === 'CANCELLED') throw badRequest('The bill is cancelled');
  const [row] = await db.update(invoices).set({ exchangeRate }).where(eq(invoices.id, inv.id)).returning();
  res.json(row);
});

/**
 * Super Admin: correct the RA number of an issued running bill (e.g. after a project was re-imported and numbering restarted).
 * The order's RA numbering then continues after the highest RA number on it.
 */
r.post('/invoices/:id/ra-number', async (req, res) => {
  if (!isSuperAdminPerms(req.user.permissions)) throw forbidden('Only the Super Admin can correct an RA number');
  const { raBillNo } = z.object({ raBillNo: z.coerce.number().int().min(1).max(999) }).parse(req.body);
  const inv = await db.query.invoices.findFirst({ where: eq(invoices.id, req.params.id) });
  if (!inv) throw notFound('Invoice');
  if (inv.type !== 'RUNNING_BILL' || !inv.orderId || !inv.raBillNo) throw badRequest('Only an issued RA bill has an RA number');
  const issued = await db.query.invoices.findMany({ where: and(eq(invoices.orderId, inv.orderId), eq(invoices.type, 'RUNNING_BILL'), inArray(invoices.status, ['ISSUED', 'PARTIALLY_PAID', 'PAID'])), columns: { id: true, number: true, raBillNo: true } });
  const clash = issued.find((x) => x.id !== inv.id && x.raBillNo === raBillNo);
  if (clash) throw badRequest(`RA-${raBillNo} is already ${clash.number} on this order`);
  await db.transaction(async (tx) => {
    await tx.update(invoices).set({ raBillNo }).where(eq(invoices.id, inv.id));
    const top = Math.max(raBillNo, ...issued.filter((x) => x.id !== inv.id).map((x) => x.raBillNo ?? 0));
    // next RA = offset + issued + 1  →  offset so that the next one is top + 1
    await tx.update(salesOrders).set({ raBillOffset: Math.max(0, top - issued.length) }).where(eq(salesOrders.id, inv.orderId!));
  });
  audit(req, 'ra_number', 'invoice', inv.id, { from: inv.raBillNo, to: raBillNo });
  res.json({ ok: true, from: inv.raBillNo, raBillNo });
});

/**
 * Super Admin: move an issued RA bill to another order of the same client and site (e.g. it stayed on an order that was
 * later cancelled and re-made). The bill itself — number, amounts, PDF — is unchanged; its lines are re-pointed to the
 * matching lines of the new order (same RA-sheet line key, else same description and rate), so the new order counts them as billed.
 */
r.post('/invoices/:id/move-to-order', async (req, res) => {
  if (!isSuperAdminPerms(req.user.permissions)) throw forbidden('Only the Super Admin can move a bill to another order');
  const { orderId, preview } = z.object({ orderId: z.string(), preview: z.boolean().default(false) }).parse(req.body);
  const out = await db.transaction(async (tx) => {
    const inv = await tx.query.invoices.findFirst({ where: eq(invoices.id, req.params.id), with: { items: true } });
    if (!inv) throw notFound('Invoice');
    if (!inv.orderId) throw badRequest('This bill is not against an order');
    if (inv.orderId === orderId) throw badRequest('The bill is already on that order');
    if (inv.status === 'CANCELLED') throw badRequest('This bill is cancelled');
    const [from, to] = await Promise.all([
      tx.query.salesOrders.findFirst({ where: eq(salesOrders.id, inv.orderId), with: { items: true } }),
      tx.query.salesOrders.findFirst({ where: eq(salesOrders.id, orderId), with: { items: true } }),
    ]);
    if (!from || !to) throw notFound('Order');
    if (['CANCELLED', 'MERGED'].includes(to.status)) throw badRequest(`${to.number} is ${to.status.toLowerCase()}`);
    if (to.clientId !== inv.clientId || (to.siteId ?? null) !== (inv.siteId ?? null)) throw badRequest(`${to.number} is for a different client or site`);
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const mapping: { line: string; stage: string | null; qty: number; fromLine: string; toLine: string }[] = [];
    for (const l of inv.items) {
      if (!l.orderItemId) continue;
      const src = from.items.find((x) => x.id === l.orderItemId);
      if (!src) throw badRequest(`${l.description}: its order line is missing`);
      let m = src.sourceKey ? to.items.filter((x) => x.sourceKey === src.sourceKey) : [];
      if (m.length !== 1) m = to.items.filter((x) => norm(x.description) === norm(src.description) && Math.abs(x.rate - src.rate) < 0.01);
      if (m.length !== 1) throw badRequest(`${l.description.slice(0, 60)}: no single matching line on ${to.number}`);
      if (Math.abs(m[0].rate - l.rate) > 0.01) throw badRequest(`${l.description.slice(0, 60)}: rate ${l.rate} on the bill but ${m[0].rate} on ${to.number}`);
      mapping.push({ line: l.id, stage: l.milestone, qty: l.qty, fromLine: src.description, toLine: m[0].id });
    }
    // nothing may end up billed beyond the ordered quantity on the new order
    const st = await orderBillingStatus(tx, to.id);
    for (const m of mapping) {
      const bl = st.lines.find((x) => x.orderItemId === m.toLine)!;
      const stage = bl.stages.find((s) => s.stage === (m.stage ?? 'FULL'));
      if (stage && r3(stage.billedQty + m.qty) > bl.qty + 1e-9) throw badRequest(`${bl.description.slice(0, 60)}: ${stage.billedQty} + ${m.qty} would be more than the ordered ${bl.qty} at ${m.stage}`);
    }
    if (inv.type === 'RUNNING_BILL' && inv.raBillNo) {
      const clash = await tx.query.invoices.findFirst({ where: and(eq(invoices.orderId, to.id), eq(invoices.raBillNo, inv.raBillNo), ne(invoices.status, 'CANCELLED')) });
      if (clash) throw badRequest(`${to.number} already has RA-${inv.raBillNo} (${clash.number})`);
    }
    const result = { bill: inv.number, raBillNo: inv.raBillNo, from: from.number, to: to.number, lines: mapping.length };
    if (preview) return result;
    for (const m of mapping) await tx.update(invoiceItems).set({ orderItemId: m.toLine }).where(eq(invoiceItems.id, m.line));
    await tx.update(invoices).set({ orderId: to.id }).where(eq(invoices.id, inv.id));
    // RA numbering on both orders carries on after their highest RA number
    for (const oid of [from.id, to.id]) {
      const issued = await tx.query.invoices.findMany({ where: and(eq(invoices.orderId, oid), eq(invoices.type, 'RUNNING_BILL'), inArray(invoices.status, ['ISSUED', 'PARTIALLY_PAID', 'PAID'])), columns: { raBillNo: true } });
      const top = Math.max(0, ...issued.map((x) => x.raBillNo ?? 0));
      if (top) await tx.update(salesOrders).set({ raBillOffset: Math.max(0, top - issued.length) }).where(eq(salesOrders.id, oid));
    }
    return result;
  });
  if (!preview) audit(req, 'move_to_order', 'invoice', req.params.id, out);
  res.json(out);
});

r.delete('/invoices/:id', requirePerm('invoices:edit'), async (req, res) => {
  const inv = await db.query.invoices.findFirst({ where: eq(invoices.id, req.params.id) });
  if (!inv) throw notFound('Invoice');
  if (inv.status !== 'DRAFT') throw badRequest('Only drafts can be deleted — cancel issued invoices instead');
  await db.delete(invoices).where(eq(invoices.id, inv.id));
  audit(req, 'delete', 'invoice', inv.id);
  res.status(204).end();
});

r.post('/invoices/:id/cancel', requirePerm('invoices:cancel'), async (req, res) => {
  const { reason } = z.object({ reason: z.string().min(3) }).parse(req.body);
  const inv = await db.query.invoices.findFirst({ where: eq(invoices.id, req.params.id) });
  if (!inv) throw notFound('Invoice');
  if (inv.amountPaid > 0) throw badRequest('Invoice has payments recorded — issue a credit note instead');
  if (inv.status === 'CANCELLED') throw badRequest('Already cancelled');
  const [row] = await db.update(invoices).set({ status: 'CANCELLED', notes: `${inv.notes ? inv.notes + '\n' : ''}Cancelled: ${reason}` }).where(eq(invoices.id, inv.id)).returning();
  audit(req, 'cancel', 'invoice', inv.id, { reason });
  res.json(row);
});

r.get('/invoices/:id/pdf', requirePerm('invoices:view'), async (req, res) => {
  const { doc, filename } = await invoicePdf(req.params.id);
  await sendPdf(res, doc, filename, req.query.download === '1');
});

r.post('/invoices/:id/email', requirePerm('invoices:view'), async (req, res) => {
  const d = z.object({ to: z.array(z.string().email()).min(1), cc: z.array(z.string().email()).default([]), message: opt }).parse(req.body);
  const [{ doc, filename }, company] = await Promise.all([invoicePdf(req.params.id), getCompany()]);
  const buf = await pdfToBuffer(doc);
  await sendMail({
    to: d.to, cc: d.cc, subject: `Invoice ${filename.replace('.pdf', '')} from ${company.name}`,
    html: `<p>${(d.message ?? 'Dear Sir/Madam,<br/>Please find attached our invoice.').replace(/\n/g, '<br/>')}</p><p>Regards,<br/>${company.name}</p>`,
    attachments: [{ filename, content: buf }],
  });
  audit(req, 'email', 'invoice', req.params.id, d);
  res.json({ ok: true });
});

// ── Payment receipts ──
r.get('/payments', requirePerm('payments:view'), async (req, res) => {
  const { pageSize, offset } = pageParams(req.query);
  const where = dayRange(paymentReceipts.date, qs(req.query.from), qs(req.query.to));
  const data = await db.query.paymentReceipts.findMany({
    where, limit: pageSize, offset, orderBy: [desc(paymentReceipts.date)],
    with: { invoice: { columns: { id: true, number: true, clientId: true }, with: { client: { columns: { name: true } } } } },
  });
  res.json({ data, total: await db.$count(paymentReceipts, where) });
});

r.post('/invoices/:id/payments', requirePerm('payments:create'), async (req, res) => {
  const d = z.object({
    date: z.coerce.date().optional(), amount: z.coerce.number().positive(), tdsAmount: z.coerce.number().min(0).default(0),
    mode: z.enum(['NEFT', 'RTGS', 'IMPS', 'CHEQUE', 'UPI', 'CASH']), reference: opt, notes: opt,
  }).parse(req.body);
  const rcpt = await db.transaction(async (tx) => {
    const inv = await tx.query.invoices.findFirst({ where: eq(invoices.id, req.params.id) });
    if (!inv) throw notFound('Invoice');
    if (!['ISSUED', 'PARTIALLY_PAID'].includes(inv.status)) throw badRequest(`Cannot record payment on a ${inv.status.toLowerCase()} invoice`);
    const settled = r2(inv.amountPaid + d.amount + d.tdsAmount);
    if (settled > inv.total + 0.5) throw badRequest(`Payment exceeds balance (balance Rs. ${r2(inv.total - inv.amountPaid)})`);
    const [rc] = await tx.insert(paymentReceipts).values({ ...d, date: d.date ?? new Date(), number: await nextNumber(tx, 'RECEIPT', d.date), invoiceId: inv.id, createdById: req.user.id }).returning();
    await tx.update(invoices).set({ amountPaid: settled, status: settled >= inv.total - 0.5 ? 'PAID' : 'PARTIALLY_PAID' }).where(eq(invoices.id, inv.id));
    return rc;
  });
  audit(req, 'create', 'payment', rcpt.id);
  res.status(201).json(rcpt);
});

/** Mark several invoices fully received in one go (e.g. bills paid before the ERP — FFH never recorded receipts). */
r.post('/invoices/mark-paid', requirePerm('payments:create'), async (req, res) => {
  const d = z.object({
    ids: z.array(z.string()).min(1).max(1000), date: z.coerce.date().optional(), mode: z.enum(['NEFT', 'RTGS', 'IMPS', 'CHEQUE', 'UPI', 'CASH']), reference: opt, notes: opt,
  }).parse(req.body);
  const out = await db.transaction(async (tx) => {
    const list = await tx.select().from(invoices).where(and(inArray(invoices.id, d.ids), inArray(invoices.status, ['ISSUED', 'PARTIALLY_PAID']))).for('update');
    let amount = 0;
    for (const inv of list) {
      const bal = r2(inv.total - inv.amountPaid);
      if (bal <= 0) continue;
      const date = d.date ?? new Date();
      await tx.insert(paymentReceipts).values({ number: await nextNumber(tx, 'RECEIPT', date), invoiceId: inv.id, date, amount: bal, mode: d.mode, reference: d.reference, notes: d.notes, createdById: req.user.id });
      await tx.update(invoices).set({ amountPaid: inv.total, status: 'PAID' }).where(eq(invoices.id, inv.id));
      amount = r2(amount + bal);
    }
    return { invoices: list.length, amount };
  });
  audit(req, 'pay', 'invoice', d.ids.join(',').slice(0, 200), out);
  res.json(out);
});

/** Receivables ageing for the MIS / accounts view. */
r.get('/receivables', requirePerm('invoices:view'), async (req, res) => {
  // optionally only invoices dated in a range
  const open = await db.query.invoices.findMany({
    where: and(inArray(invoices.status, ['ISSUED', 'PARTIALLY_PAID']), ne(invoices.type, 'PROFORMA'), gt(invoices.total, 0), dayRange(invoices.date, qs(req.query.from), qs(req.query.to))),
    with: { client: { columns: { id: true, name: true } } },
  });
  const now = Date.now();
  const buckets = { current: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90p: 0 };
  const byClient = new Map<string, { clientId: string; name: string; outstanding: number; overdue: number }>();
  for (const i of open) {
    // export bills count in ₹ at their exchange rate
    const bal = r2((i.total - i.amountPaid) * (i.currency === 'INR' ? 1 : Number(i.exchangeRate) || 0));
    const days = i.dueDate ? Math.floor((now - i.dueDate.getTime()) / 86400000) : 0;
    if (days <= 0) buckets.current += bal; else if (days <= 30) buckets.d0_30 += bal; else if (days <= 60) buckets.d31_60 += bal; else if (days <= 90) buckets.d61_90 += bal; else buckets.d90p += bal;
    const c = byClient.get(i.clientId) ?? { clientId: i.clientId, name: i.client.name, outstanding: 0, overdue: 0 };
    c.outstanding = r2(c.outstanding + bal);
    if (days > 0) c.overdue = r2(c.overdue + bal);
    byClient.set(i.clientId, c);
  }
  res.json({ buckets, clients: [...byClient.values()].sort((a, b) => b.outstanding - a.outstanding) });
});

export default r;
