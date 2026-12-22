import { Router, type Request, type Response } from 'express';
import { markRequisitionUsed, requisitionForDoc } from '../services/requisitions';
import { and, asc, desc, eq, gte, ilike, inArray, lte, ne, notInArray, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db, type Tx } from '../db';
import { accessorySheets, goodsReceiptItems, goodsReceipts, vendorBills, items, purchaseOrderItems, purchaseOrders, quotationItems, quotations, requisitions, salesOrders, stockMovements, vendors } from '../db/schema';
import { rel, textSearch } from '../lib/search';
import { audit } from '../lib/audit';
import { r3 } from '../lib/gst';
import { badRequest, forbidden, notFound, pageParams } from '../lib/http';
import { nextNumber } from '../lib/numbering';
import { notifyPermission, notifyUsers } from '../lib/notify';
import { can, requirePerm } from '../middleware/auth';
import { isSuperAdminPerms } from '../lib/loginPolicy';
import { getCompany } from '../services/company';
import { costingConfig } from '../services/quoteCosting';
import { purchaseOrderPdf } from '../services/documents';
import { lineSchema, priceLines } from '../services/lines';
import { postStock } from '../services/stock';
import { sendPdf } from './sales';

import { liveSheets, mainSheet } from '../services/accessoryLists';
import { accessoriesRequiredFor, enforceRule, workflowRules } from '../services/workflow';
import type { AuthUser } from '../middleware/auth';

/** Material for a new order is ordered only once its accessories & consumables list is approved. */
async function requireAccessoryList(orderId: string, user: AuthUser) {
  const order = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, orderId), columns: { number: true, sourceRef: true, createdAt: true } });
  if (!order || !accessoriesRequiredFor(order)) return;
  const sheet = mainSheet(await db.query.accessorySheets.findMany({ where: eq(accessorySheets.orderId, orderId), columns: { status: true, kind: true, createdAt: true } }));
  if (sheet?.status === 'APPROVED') return;
  await enforceRule('poRequiresAccessories', user, `${order.number} needs an approved accessories & consumables list before material can be ordered — ${sheet ? `the list is ${sheet.status.toLowerCase().replace('_', ' ')}; get it approved` : 'open the order → Accessories & consumables → Work out accessories, then submit it for approval'}`);
}
/**
 * What a PO against this order may contain: the order's items + its accessories & consumables list (not a rejected one),
 * up to the quantity on them less what earlier POs for the order (not cancelled / rejected) already carry.
 * Lines are keyed by inventory item, or by description for free-text lines.
 */
export async function orderPurchasable(orderId: string, excludePoId?: string) {
  const order = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, orderId), columns: { id: true, number: true }, with: { items: true } });
  if (!order) throw badRequest('Order not found');
  const sheets = await db.query.accessorySheets.findMany({ where: eq(accessorySheets.orderId, orderId), with: { lines: true } });
  // the main accessories list and any approved add-on lists
  const need = new Map<string, { qty: number; description: string; itemId: string | null }>();
  for (const l of [...order.items, ...liveSheets(sheets).flatMap((s) => s.lines)]) {
    const k = lineKey(l);
    if (!k) continue;
    const cur = need.get(k);
    need.set(k, { qty: (cur?.qty ?? 0) + Number(l.qty), description: cur?.description ?? l.description, itemId: l.itemId ?? null });
  }
  const pos = await db.query.purchaseOrders.findMany({
    where: and(eq(purchaseOrders.salesOrderId, orderId), notInArray(purchaseOrders.status, ['CANCELLED', 'REJECTED'])), columns: { id: true }, with: { items: true },
  });
  const ordered = new Map<string, number>();
  for (const po of pos) if (po.id !== excludePoId) for (const l of po.items) { const k = lineKey(l); if (k) ordered.set(k, (ordered.get(k) ?? 0) + Number(l.qty)); }
  const lines = [...need.entries()].map(([key, v]) => ({ key, ...v, ordered: ordered.get(key) ?? 0, remaining: Math.max(0, r2q(v.qty - (ordered.get(key) ?? 0))) }));
  return { order, lines, itemIds: lines.map((l) => l.itemId).filter((x): x is string => !!x) };
}
const descKey = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const lineKey = (l: { itemId?: string | null; description?: string | null }) => (l.itemId ? `i:${l.itemId}` : descKey(l.description) ? `d:${descKey(l.description)}` : '');
const r2q = (n: number) => Math.round(n * 1000) / 1000;

/** A PO raised against an order delivers to the order's site or to the store — never somewhere else. */
async function checkPoParties(d: { salesOrderId?: string | null; deliverToSiteId?: string | null; requisitionId?: string | null }, existingOrderId?: string | null) {
  if (existingOrderId && d.salesOrderId !== existingOrderId) throw badRequest('The sales order of a PO cannot be changed — cancel this PO and raise a new one against the right order');
  if (d.salesOrderId) {
    const o = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, d.salesOrderId), columns: { number: true, siteId: true, status: true } });
    if (o?.status === 'DRAFT') throw badRequest(`${o.number} is still a draft — the order must be confirmed before material is ordered`);
    if (!o) throw badRequest('Order not found');
    if (d.deliverToSiteId && d.deliverToSiteId !== o.siteId) throw badRequest(`Deliver to the site of order ${o.number}, or to the store — the site cannot be changed on the PO`);
  }
}

/** A PO against an order may only carry that order's items and its accessories, and no more than their quantity (rule poOnlyOrderItems). */
async function requireOrderItemsOnly(orderId: string, lines: { itemId?: string | null; description?: string; qty: number }[], user: AuthUser, excludePoId?: string) {
  const allowed = await orderPurchasable(orderId, excludePoId);
  const byKey = new Map(allowed.lines.map((l) => [l.key, l]));
  const name = (l: { description?: string }) => `"${(l.description ?? 'item').slice(0, 60)}"`;
  const extra = lines.filter((l) => !byKey.has(lineKey(l)));
  if (extra.length) {
    await enforceRule('poOnlyOrderItems', user, `${extra.map(name).slice(0, 4).join(', ')}${extra.length > 4 ? ` and ${extra.length - 4} more` : ''} ${extra.length > 1 ? 'are' : 'is'} not on ${allowed.order.number} or its accessories & consumables list — a PO against an order can only have those items. Add it to the accessories list (and get it approved), or raise a separate PO.`);
    return;
  }
  const want = new Map<string, number>();
  for (const l of lines) want.set(lineKey(l), (want.get(lineKey(l)) ?? 0) + Number(l.qty));
  const over = [...want.entries()].map(([k, q]) => ({ a: byKey.get(k)!, q })).filter(({ a, q }) => q > a.remaining + 1e-9);
  if (over.length) {
    await enforceRule('poOnlyOrderItems', user, `More than the order needs — ${over.map(({ a, q }) => `"${a.description.slice(0, 50)}": ${q} on this PO, but ${a.remaining} left to order (${a.qty} on the order${a.ordered ? `, ${a.ordered} already on other POs` : ''})`).slice(0, 4).join('; ')}. Reduce the quantity.`);
  }
}

const r = Router();
const opt = z.string().trim().nullish().transform((v) => (v === '' ? null : v));
const qs = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const all = (c: (SQL | undefined)[]) => { const x = c.filter((s): s is SQL => !!s); return x.length ? and(...x) : undefined; };

// ═══════════════════════ Purchase orders ═══════════════════════

const poSchema = z.object({
  vendorId: z.string(), salesOrderId: opt, deliverToSiteId: opt, date: z.coerce.date().optional(), expectedDate: z.coerce.date().nullish(),
  terms: opt, notes: opt, requisitionId: opt, lines: z.array(lineSchema.extend({ qty: z.coerce.number().positive(), id: z.string().nullish() })).min(1), submit: z.boolean().default(false),
  /** a PO number typed by hand (purchase_orders:manual_number — e.g. while numbering is brought in line with Tally) */
  number: z.string().trim().max(60).nullish(),
});

async function poContext(vendorId: string) {
  const [vendor, company] = await Promise.all([db.query.vendors.findFirst({ where: eq(vendors.id, vendorId) }), getCompany()]);
  if (!vendor) throw badRequest('Vendor not found');
  return { vendor, interState: !!vendor.stateCode && vendor.stateCode !== company.stateCode };
}

r.get('/purchase-orders', requirePerm('purchase_orders:view'), async (req, res) => {
  const { pageSize, offset, search } = pageParams(req.query);
  const where = all([
    qs(req.query.status) ? inArray(purchaseOrders.status, qs(req.query.status)!.split(',')) : undefined,
    qs(req.query.vendorId) ? eq(purchaseOrders.vendorId, qs(req.query.vendorId)!) : undefined,
    qs(req.query.salesOrderId) ? eq(purchaseOrders.salesOrderId, qs(req.query.salesOrderId)!) : undefined,
    textSearch(search, [purchaseOrders.number], [rel(purchaseOrders.vendorId, vendors, vendors.id, vendors.name), rel(purchaseOrders.salesOrderId, salesOrders, salesOrders.id, salesOrders.number)]),
  ]);
  const [data, total] = await Promise.all([
    db.query.purchaseOrders.findMany({
      where, limit: pageSize, offset, orderBy: [desc(purchaseOrders.date), desc(purchaseOrders.number)],
      with: { vendor: { columns: { id: true, name: true } }, salesOrder: { columns: { id: true, number: true } }, deliverToSite: { columns: { id: true, name: true } } },
    }),
    db.$count(purchaseOrders, where),
  ]);
  res.json({ data, total });
});

/** Items a PO against this order may carry (for the PO editor's item drop-down). */
r.get('/purchase-orders/allowed-items', requirePerm('purchase_orders:view'), async (req, res) => {
  const orderId = qs(req.query.salesOrderId);
  if (!orderId) throw badRequest('salesOrderId is required');
  const a = await orderPurchasable(orderId, qs(req.query.poId));
  const rules = await workflowRules();
  res.json({ itemIds: a.itemIds, lines: a.lines, restricted: rules.poOnlyOrderItems && !can(req.user, 'purchase_orders:extra_items') });
});

/**
 * The purchase rates and vendors Design & Estimation used in the quotation of this order — so the person raising / approving the PO
 * sees who quoted what. From the order's own quotation, else the latest quotations of the same site.
 */
r.get('/purchase-orders/quoted-costs', requirePerm('purchase_orders:view'), async (req, res) => {
  const orderId = qs(req.query.salesOrderId);
  if (!orderId) throw badRequest('salesOrderId is required');
  const o = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, orderId), columns: { quotationId: true, siteId: true, clientId: true } });
  if (!o) throw notFound('Order');
  const own = o.quotationId ? [o.quotationId] : [];
  const others = o.siteId ? (await db.select({ id: quotations.id }).from(quotations).where(and(eq(quotations.siteId, o.siteId), ne(quotations.status, 'REVISED'))).orderBy(desc(quotations.createdAt)).limit(10)).map((q) => q.id) : [];
  const ids = [...new Set([...own, ...others])];
  if (!ids.length) return res.json([]);
  const rows = await db.select({ itemId: quotationItems.itemId, description: quotationItems.description, costRate: quotationItems.costRate, costVendorId: quotationItems.costVendorId, costVendor: quotationItems.costVendor, quoteId: quotations.id, quote: quotations.number, at: quotations.createdAt })
    .from(quotationItems).innerJoin(quotations, eq(quotations.id, quotationItems.quotationId))
    .where(and(inArray(quotationItems.quotationId, ids)));
  // per item: the order's own quotation first, else the most recent
  const rank = (q: string) => (own.includes(q) ? 0 : 1);
  const best = new Map<string, (typeof rows)[number]>();
  for (const r0 of rows.filter((x) => x.itemId && x.costRate != null && Number(x.costRate) > 0).sort((a, b) => rank(a.quoteId) - rank(b.quoteId) || +new Date(b.at) - +new Date(a.at))) {
    if (!best.has(r0.itemId!)) best.set(r0.itemId!, r0);
  }
  const vids = [...new Set([...best.values()].map((x) => x.costVendorId).filter((x): x is string => !!x))];
  const vn = vids.length ? new Map((await db.select({ id: vendors.id, name: vendors.name }).from(vendors).where(inArray(vendors.id, vids))).map((v) => [v.id, v.name])) : new Map<string, string>();
  res.json([...best.values()].map((x) => ({ itemId: x.itemId, description: x.description, rate: Number(x.costRate), vendorId: x.costVendorId, vendor: (x.costVendorId && vn.get(x.costVendorId)) || x.costVendor || null, quoteId: x.quoteId, quote: x.quote, fromOrderQuote: own.includes(x.quoteId) })));
});

r.get('/purchase-orders/:id', requirePerm('purchase_orders:view'), async (req, res) => {
  const po = await db.query.purchaseOrders.findFirst({
    where: eq(purchaseOrders.id, req.params.id),
    with: { items: { orderBy: [purchaseOrderItems.sortOrder] }, vendor: true, deliverToSite: true, salesOrder: { columns: { id: true, number: true } } },
  });
  if (!po) throw notFound('Purchase order');
  const grns = await db.query.goodsReceipts.findMany({ where: eq(goodsReceipts.poId, po.id), orderBy: [desc(goodsReceipts.date)] });
  res.json({ ...po, grns });
});

/** On submit: a PO whose total (incl. GST) is below the small-PO limit goes straight to the purchase team — no approval. */
async function submitState(total: number, u: Request['user']): Promise<{ status: string; autoApproved: boolean; approvedById?: string }> {
  // the Super Admin's own PO needs no one else's approval
  if (isSuperAdminPerms(u.permissions)) return { status: 'APPROVED', autoApproved: false, approvedById: u.id };
  const limit = (await costingConfig()).poNoApprovalBelow;
  return limit > 0 && total < limit ? { status: 'APPROVED', autoApproved: true } : { status: 'PENDING_APPROVAL', autoApproved: false };
}

/**
 * Several small (no-approval) POs to the same vendor on the same day: Management is told, and the person raising the PO sees it too —
 * buying split into small POs to stay under the limit.
 */
async function smallPoAlert(poId: string, userId: string) {
  const po = await db.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.id, poId), with: { vendor: { columns: { name: true } } } });
  if (!po?.autoApproved) return null;
  const day = new Date(po.date.getTime() + 330 * 60000).toISOString().slice(0, 10);
  const from = new Date(`${day}T00:00:00+05:30`), to = new Date(`${day}T23:59:59.999+05:30`);
  const same = await db.query.purchaseOrders.findMany({
    where: and(eq(purchaseOrders.vendorId, po.vendorId), eq(purchaseOrders.autoApproved, true), notInArray(purchaseOrders.status, ['DRAFT', 'CANCELLED']), gte(purchaseOrders.date, from), lte(purchaseOrders.date, to)),
    columns: { id: true, number: true, total: true }, orderBy: [asc(purchaseOrders.createdAt)],
  });
  if (same.length < 2) return null;
  const limit = (await costingConfig()).poNoApprovalBelow;
  const total = Math.round(same.reduce((a, x) => a + Number(x.total), 0) * 100) / 100;
  const rs = (n: number) => `Rs. ${Number(n).toLocaleString('en-IN')}`;
  const alert = { vendor: po.vendor.name, date: day, count: same.length, total, limit, pos: same.map((x) => ({ id: x.id, number: x.number, total: Number(x.total) })) };
  await notifyPermission('purchase_orders:approve', {
    type: 'APPROVAL', title: `${same.length} POs under ${rs(limit)} to ${po.vendor.name} today`,
    body: `${same.map((x) => `${x.number} ${rs(Number(x.total))}`).join(' · ')} — together ${rs(total)}. Each went without approval.`,
    link: `/purchase-orders?vendorId=${po.vendorId}`, entityType: 'PO_SPLIT', entityId: po.id,
  }, userId);
  return alert;
}

r.post('/purchase-orders', requirePerm('purchase_orders:create'), async (req, res) => {
  const d = poSchema.parse(req.body);
  // a PO from a project requisition is against that project's order (its items / quantities apply)
  if (d.requisitionId && !d.salesOrderId) {
    const rq0 = await db.query.requisitions.findFirst({ where: eq(requisitions.id, d.requisitionId), columns: { orderId: true } });
    if (rq0?.orderId) d.salesOrderId = rq0.orderId;
  }
  await checkPoParties(d);
  // an approved requisition is authority enough for a PO, like an order form
  if (!d.salesOrderId) await enforceRule('poRequiresOrder', req.user, 'A purchase order must be raised against a sales order — choose the order form (a project requisition brings its order along). POs without an order are not allowed.');
  else await requireAccessoryList(d.salesOrderId, req.user);
  if (d.salesOrderId) await requireOrderItemsOnly(d.salesOrderId, d.lines, req.user);
  const { interState } = await poContext(d.vendorId);
  const company = await getCompany();
  const po = await db.transaction(async (tx) => {
    const rq = d.requisitionId ? await requisitionForDoc(tx, d.requisitionId, undefined, d.deliverToSiteId || undefined) : null;
    const { rows, totals } = await priceLines(tx, d.lines, interState, 'purchasePrice');
    const sub = d.submit ? await submitState(totals.total, req.user) : { status: 'DRAFT', autoApproved: false };
    let number: string;
    if (d.number) {
      if (!can(req.user, 'purchase_orders:manual_number')) throw forbidden('You may not type PO numbers — leave it blank for the next number');
      if (await tx.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.number, d.number), columns: { id: true } })) throw badRequest(`PO number ${d.number} is already used`);
      number = d.number;
    } else number = await nextNumber(tx, 'PURCHASE_ORDER', d.date);
    const [po] = await tx.insert(purchaseOrders).values({
      number, date: d.date ?? new Date(), vendorId: d.vendorId, salesOrderId: d.salesOrderId,
      deliverToSiteId: d.deliverToSiteId, expectedDate: d.expectedDate, terms: d.terms ?? company.poTerms, notes: d.notes, isInterState: interState,
      ...totals, ...sub, createdById: req.user.id, requisitionId: rq?.id ?? null,
    }).returning();
    await tx.insert(purchaseOrderItems).values(rows.map(({ paymentTerms: _p, ...l }) => ({ ...l, poId: po.id })));
    if (rq) await markRequisitionUsed(tx, rq, { kind: 'Purchase order', number: po.number }, req.user.id);
    return po;
  });
  if (po.status === 'PENDING_APPROVAL') {
    await notifyPermission('purchase_orders:approve', { title: `PO ${po.number} awaiting approval`, body: `Rs. ${po.total.toLocaleString('en-IN')}`, type: 'APPROVAL', link: `/purchase-orders/${po.id}`, entityType: 'PURCHASE_ORDER', entityId: po.id }, req.user.id);
  }
  const alert = await smallPoAlert(po.id, req.user.id);
  audit(req, 'create', 'purchase_order', po.id, po.autoApproved ? { autoApproved: true } : undefined);
  res.status(201).json({ ...po, smallPoAlert: alert });
});

r.put('/purchase-orders/:id', async (req, res) => {
  const d = poSchema.parse(req.body);
  const ex0 = await db.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.id, req.params.id), columns: { salesOrderId: true, status: true, createdById: true } });
  if (!ex0) throw notFound('Purchase order');
  // a draft is edited by the person who made it (or the purchase team); once submitted it is locked — only the Super Admin corrects it
  const sa = isSuperAdminPerms(req.user.permissions);
  if (ex0.status === 'DRAFT') { if (!(ex0.createdById === req.user.id || can(req.user, 'purchase_orders:edit') || sa)) throw forbidden('Only the person who made this draft can edit it'); }
  else if (!sa) throw badRequest('This PO has been submitted — it can no longer be edited. If it was sent back it becomes a draft again; otherwise ask the Super Admin to correct it');
  await checkPoParties(d, ex0.salesOrderId);
  if (d.requisitionId && !d.salesOrderId) {
    const rq0 = await db.query.requisitions.findFirst({ where: eq(requisitions.id, d.requisitionId), columns: { orderId: true } });
    if (rq0?.orderId) d.salesOrderId = rq0.orderId;
  }
  if (!d.salesOrderId) await enforceRule('poRequiresOrder', req.user, 'A purchase order must be raised against a sales order — choose the order form (a project requisition brings its order along). POs without an order are not allowed.');
  else await requireAccessoryList(d.salesOrderId, req.user);
  if (d.salesOrderId) await requireOrderItemsOnly(d.salesOrderId, d.lines, req.user, req.params.id);
  const { interState } = await poContext(d.vendorId);
  const po = await db.transaction(async (tx) => {
    const ex = await tx.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.id, req.params.id) });
    if (!ex) throw notFound('Purchase order');
    if (d.number && d.number !== ex.number) {
      if (!can(req.user, 'purchase_orders:manual_number') && !isSuperAdminPerms(req.user.permissions)) throw forbidden('You may not change PO numbers');
      if (await tx.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.number, d.number), columns: { id: true } })) throw badRequest(`PO number ${d.number} is already used`);
      await tx.update(purchaseOrders).set({ number: d.number }).where(eq(purchaseOrders.id, ex.id));
    }
    const correcting = ex.status !== 'DRAFT';
    if (correcting && !isSuperAdminPerms(req.user.permissions)) throw badRequest('Only a draft PO can be edited — ask the Super Admin to correct it');
    if (correcting) return correctIssuedPo(tx, ex, d, interState);
    const { rows, totals } = await priceLines(tx, d.lines, interState, 'purchasePrice');
    const sub = d.submit ? await submitState(totals.total, req.user) : { status: ex.status, autoApproved: false };
    const [po] = await tx.update(purchaseOrders).set({
      vendorId: d.vendorId, salesOrderId: d.salesOrderId, deliverToSiteId: d.deliverToSiteId, date: d.date ?? ex.date, expectedDate: d.expectedDate,
      terms: d.terms, notes: d.notes, isInterState: interState, ...totals, ...sub,
    }).where(eq(purchaseOrders.id, ex.id)).returning();
    await tx.delete(purchaseOrderItems).where(eq(purchaseOrderItems.poId, ex.id));
    await tx.insert(purchaseOrderItems).values(rows.map(({ paymentTerms: _p, ...l }) => ({ ...l, poId: po.id })));
    return po;
  });
  if (po.status === 'PENDING_APPROVAL' && d.submit) await notifyPermission('purchase_orders:approve', { title: `PO ${po.number} awaiting approval`, body: `Rs. ${po.total.toLocaleString('en-IN')}`, type: 'APPROVAL', link: `/purchase-orders/${po.id}`, entityType: 'PURCHASE_ORDER', entityId: po.id }, req.user.id);
  const alert = await smallPoAlert(po.id, req.user.id);
  audit(req, 'update', 'purchase_order', po.id);
  res.json({ ...po, smallPoAlert: alert });
});

/**
 * Super Admin correcting a PO that has already gone out (approved / sent / partly received): vendor, dates, terms and lines.
 * Lines keep their identity (what was received against them stays); a line with goods received cannot be removed or cut below
 * what was received. A different vendor moves the PO's goods receipts with it; not once the vendor has billed against it.
 */
async function correctIssuedPo(tx: Tx, ex: typeof purchaseOrders.$inferSelect, d: z.infer<typeof poSchema>, interState: boolean) {
  if (['CANCELLED', 'CLOSED'].includes(ex.status)) throw badRequest(`A ${ex.status.toLowerCase()} PO cannot be changed`);
  if (d.vendorId !== ex.vendorId) {
    const bills = await tx.query.vendorBills.findMany({ where: and(eq(vendorBills.poId, ex.id), ne(vendorBills.status, 'CANCELLED')), columns: { billNo: true } });
    if (bills.length) throw badRequest(`The vendor has billed against this PO (bill ${bills.map((b) => b.billNo).join(', ')}) — cancel the bill first to change the vendor`);
    await tx.update(goodsReceipts).set({ vendorId: d.vendorId }).where(eq(goodsReceipts.poId, ex.id));
  }
  const cur = await tx.query.purchaseOrderItems.findMany({ where: eq(purchaseOrderItems.poId, ex.id) });
  const keep = new Set(d.lines.map((l) => l.id).filter((x): x is string => !!x));
  for (const c of cur.filter((c) => !keep.has(c.id))) {
    if (Number(c.receivedQty) > 0) throw badRequest(`${c.description}: ${c.receivedQty} ${c.unit} already received — the line cannot be removed`);
    const grn = await tx.query.goodsReceiptItems.findFirst({ where: eq(goodsReceiptItems.poItemId, c.id), columns: { id: true } });
    if (grn) throw badRequest(`${c.description} is on a goods receipt — the line cannot be removed`);
  }
  const { rows, totals } = await priceLines(tx, d.lines, interState, 'purchasePrice');
  for (const [i, l] of d.lines.entries()) {
    const c = l.id ? cur.find((x) => x.id === l.id) : undefined;
    if (l.id && !c) throw badRequest(`Line ${i + 1} is not on this PO`);
    if (c && rows[i].qty < Number(c.receivedQty) - 1e-9) throw badRequest(`${c.description}: ${c.receivedQty} ${c.unit} already received — quantity cannot go below that`);
  }
  for (const c of cur.filter((c) => !keep.has(c.id))) await tx.delete(purchaseOrderItems).where(eq(purchaseOrderItems.id, c.id));
  for (const [i, l] of d.lines.entries()) {
    const { paymentTerms: _p, ...row } = rows[i];
    if (l.id) await tx.update(purchaseOrderItems).set(row).where(eq(purchaseOrderItems.id, l.id));
    else await tx.insert(purchaseOrderItems).values({ ...row, poId: ex.id });
  }
  const [po] = await tx.update(purchaseOrders).set({
    vendorId: d.vendorId, salesOrderId: d.salesOrderId, deliverToSiteId: d.deliverToSiteId, date: d.date ?? ex.date, expectedDate: d.expectedDate,
    terms: d.terms, notes: d.notes, isInterState: interState, ...totals,
  }).where(eq(purchaseOrders.id, ex.id)).returning();
  return po;
}

const PO_FLOW: Record<string, { to: string[]; perm: string }> = {
  submit: { to: ['PENDING_APPROVAL'], perm: 'purchase_orders:edit' },
  approve: { to: ['APPROVED'], perm: 'purchase_orders:approve' },
  reject: { to: ['DRAFT'], perm: 'purchase_orders:approve' },
  /** an approved / sent PO back to the person who made it for changes (rates, items) — before anything is received; re-approval needed */
  amend: { to: ['DRAFT'], perm: 'purchase_orders:approve' },
  send: { to: ['SENT'], perm: 'purchase_orders:edit' },
  close: { to: ['CLOSED'], perm: 'purchase_orders:edit' },
  cancel: { to: ['CANCELLED'], perm: 'purchase_orders:edit' },
};
const PO_FROM: Record<string, string[]> = {
  submit: ['DRAFT'], approve: ['PENDING_APPROVAL', 'DRAFT'], reject: ['PENDING_APPROVAL'], amend: ['APPROVED', 'SENT'], send: ['APPROVED'],
  close: ['PARTIALLY_RECEIVED', 'SENT', 'APPROVED'], cancel: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT'],
};

/** What a PO's status should be from what has been received: nothing → sent, some → part-received, all → received. */
async function liveStatus(poId: string) {
  const its = await db.query.purchaseOrderItems.findMany({ where: eq(purchaseOrderItems.poId, poId), columns: { qty: true, receivedQty: true } });
  const rcv = its.reduce((s, i) => s + Number(i.receivedQty), 0);
  if (rcv <= 0) return 'SENT';
  return its.every((i) => Number(i.receivedQty) >= Number(i.qty) - 1e-9) ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
}
const mayReopen = (u: Request['user']) => isSuperAdminPerms(u.permissions) || can(u, 'purchase_orders:approve');

/** Reopen a closed PO (e.g. brought in from the old ERP as history): it goes back to sent / part-received / received by what was received. */
r.post('/purchase-orders/:id/reopen', async (req, res) => {
  if (!mayReopen(req.user)) throw forbidden('Only Management or the Super Admin can reopen a closed PO');
  const po = await db.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.id, req.params.id) });
  if (!po) throw notFound('Purchase order');
  if (po.status !== 'CLOSED') throw badRequest(`Only a closed PO can be reopened — this one is ${po.status.toLowerCase().replace('_', ' ')}`);
  const status = await liveStatus(po.id);
  const [row] = await db.update(purchaseOrders).set({ status }).where(eq(purchaseOrders.id, po.id)).returning();
  audit(req, 'reopen', 'purchase_order', po.id, { to: status });
  res.json(row);
});

/** Super Admin: reopen every PO brought in from the old ERP (FFH) that was closed on import, so they can be received, billed and edited. */
r.post('/purchase-orders/reopen-imported', async (req, res) => {
  if (!isSuperAdminPerms(req.user.permissions)) throw forbidden('Only the Super Admin can do this');
  const rows = await db.query.purchaseOrders.findMany({ where: and(eq(purchaseOrders.status, 'CLOSED'), ilike(purchaseOrders.sourceRef, 'FFH:%')), columns: { id: true } });
  const count: Record<string, number> = {};
  for (const p of rows) {
    const status = await liveStatus(p.id);
    await db.update(purchaseOrders).set({ status }).where(eq(purchaseOrders.id, p.id));
    count[status] = (count[status] ?? 0) + 1;
  }
  audit(req, 'reopen_imported', 'purchase_order', null, { count });
  res.json({ reopened: rows.length, count });
});

r.post('/purchase-orders/:id/:action', async (req, res) => {
  const action = req.params.action as keyof typeof PO_FLOW;
  if (!PO_FLOW[action]) throw notFound('Action');
  const { comment } = z.object({ comment: opt }).parse(req.body ?? {});
  const po = await db.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.id, req.params.id) });
  if (!po) throw notFound('Purchase order');
  // the person who made a draft may submit (or cancel) it themselves
  const ownDraft = po.createdById === req.user.id && po.status === 'DRAFT' && (action === 'submit' || action === 'cancel');
  if (!ownDraft && !can(req.user, PO_FLOW[action].perm)) throw badRequest(`You need ${PO_FLOW[action].perm} to ${action} a PO`);
  if (!PO_FROM[action].includes(po.status)) throw badRequest(`Cannot ${action} a PO in ${po.status} state`);
  // a draft made before the rule (no sales order) cannot go ahead without one
  if (['submit', 'approve'].includes(action) && !po.salesOrderId) await enforceRule('poRequiresOrder', req.user, `PO ${po.number} has no sales order — edit it and choose the order form first`);
  if (action === 'cancel' || action === 'amend') {
    const received = await db.$count(goodsReceipts, and(eq(goodsReceipts.poId, po.id), inArray(goodsReceipts.status, ['POSTED', 'PENDING_APPROVAL'])));
    if (received) throw badRequest(action === 'amend' ? 'Goods have already been received against this PO — make a new PO for the changes' : 'Goods already received against this PO — close it instead');
  }
  if ((action === 'amend' || action === 'reject') && !comment?.trim()) throw badRequest('Write what should be changed — the person who made the PO sees it');
  const sub = action === 'submit' ? await submitState(po.total, req.user) : action === 'amend' ? { status: 'DRAFT', autoApproved: false } : { status: PO_FLOW[action].to[0], autoApproved: po.autoApproved };
  const returnNote = action === 'amend' || action === 'reject' ? comment!.trim() : action === 'submit' ? null : po.returnNote;
  const [row] = await db.update(purchaseOrders).set({ ...sub, returnNote, approvedById: action === 'approve' ? req.user.id : action === 'amend' ? null : sub.approvedById ?? po.approvedById })
    .where(eq(purchaseOrders.id, po.id)).returning();
  if (action === 'approve' || action === 'reject' || action === 'amend') {
    await notifyUsers([po.createdById], { title: `PO ${po.number} ${action === 'approve' ? 'approved' : action === 'amend' ? `sent back to you for changes by ${req.user.name}` : 'sent back'}`, body: comment ?? undefined, type: 'APPROVAL', link: `/purchase-orders/${po.id}`, entityType: 'PURCHASE_ORDER', entityId: po.id }, req.user.id);
  }
  if (action === 'submit' && row.status === 'PENDING_APPROVAL') {
    await notifyPermission('purchase_orders:approve', { title: `PO ${po.number} awaiting approval`, type: 'APPROVAL', link: `/purchase-orders/${po.id}`, entityType: 'PURCHASE_ORDER', entityId: po.id }, req.user.id);
  }
  const alert = action === 'submit' ? await smallPoAlert(po.id, req.user.id) : null;
  audit(req, action, 'purchase_order', po.id, { comment, ...(row.autoApproved && action === 'submit' ? { autoApproved: true } : {}) });
  res.json({ ...row, smallPoAlert: alert });
});

r.get('/purchase-orders/:id/pdf', requirePerm('purchase_orders:view'), async (req, res) => {
  const { doc, filename } = await purchaseOrderPdf(req.params.id);
  await sendPdf(res, doc, filename, req.query.download === '1');
});

// ═══════════════════════ Goods receipt notes ═══════════════════════

const grnSchema = z.object({
  poId: z.string(), date: z.coerce.date().optional(), vendorInvoiceNo: opt, vendorInvoiceDate: z.coerce.date().nullish(),
  location: z.string().default('MAIN'), notes: opt,
  /** needed when a line goes more than 10% over the PO */
  overQtyReason: opt,
  lines: z.array(z.object({
    poItemId: z.string(), receivedQty: z.coerce.number().positive(), rejectedQty: z.coerce.number().min(0).default(0), serialNos: opt, remarks: opt,
  })).min(1),
});

r.get('/grns', requirePerm('grn:view'), async (req, res) => {
  const { pageSize, offset, search } = pageParams(req.query);
  const where = all([
    qs(req.query.poId) ? eq(goodsReceipts.poId, qs(req.query.poId)!) : undefined,
    qs(req.query.vendorId) ? eq(goodsReceipts.vendorId, qs(req.query.vendorId)!) : undefined,
    qs(req.query.status) ? eq(goodsReceipts.status, qs(req.query.status)!) : undefined,
    textSearch(search, [goodsReceipts.number], [rel(goodsReceipts.vendorId, vendors, vendors.id, vendors.name), rel(goodsReceipts.poId, purchaseOrders, purchaseOrders.id, purchaseOrders.number)]),
  ]);
  const [data, total] = await Promise.all([
    db.query.goodsReceipts.findMany({ where, limit: pageSize, offset, orderBy: [desc(goodsReceipts.date)], with: { vendor: { columns: { id: true, name: true } }, po: { columns: { id: true, number: true } } } }),
    db.$count(goodsReceipts, where),
  ]);
  res.json({ data, total });
});

r.get('/grns/:id', requirePerm('grn:view'), async (req, res) => {
  const g = await db.query.goodsReceipts.findFirst({ where: eq(goodsReceipts.id, req.params.id), with: { items: true, vendor: true, po: { with: { items: { columns: { id: true, qty: true, receivedQty: true, rate: true } } } } } });
  if (!g) throw notFound('GRN');
  const bills = await db.query.vendorBills.findMany({ where: eq(vendorBills.grnId, g.id), columns: { id: true, number: true, billNo: true, billDate: true, total: true, status: true } });
  const users = [g.receivedById, g.approvedById].filter((x): x is string => !!x);
  const names = users.length ? new Map((await db.query.users.findMany({ where: (t, { inArray: ia }) => ia(t.id, users), columns: { id: true, name: true } })).map((u) => [u.id, u.name])) : new Map();
  res.json({ ...g, bills, receivedBy: names.get(g.receivedById ?? '') ?? null, approvedBy: names.get(g.approvedById ?? '') ?? null });
});

/** A GRN may bring in up to 10% more than the PO line; beyond that Management approves it before the stock moves. */
export const GRN_TOLERANCE = 0.1;

/** Book an approved / within-tolerance GRN: PO received quantities, stock, PO status. */
async function postGrn(tx: Tx, grnId: string, userId: string) {
  const grn = await tx.query.goodsReceipts.findFirst({ where: eq(goodsReceipts.id, grnId), with: { items: true } });
  if (!grn) throw notFound('GRN');
  const po = await tx.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.id, grn.poId), with: { items: true } });
  if (!po) throw notFound('Purchase order');
  const byId = new Map(po.items.map((i) => [i.id, i]));
  for (const l of grn.items) {
    const pi = byId.get(l.poItemId)!;
    pi.receivedQty = r3(pi.receivedQty + l.acceptedQty);
    await tx.update(purchaseOrderItems).set({ receivedQty: pi.receivedQty }).where(eq(purchaseOrderItems.id, pi.id));
  }
  await postStock(tx, grn.items.map((l) => ({ itemId: l.itemId, qty: l.acceptedQty, rate: byId.get(l.poItemId)!.rate, refType: 'GRN', refId: grn.id, refNo: grn.number, location: grn.location, createdById: userId })));
  const complete = po.items.every((i) => i.receivedQty >= i.qty - 1e-9);
  await tx.update(purchaseOrders).set({ status: complete ? 'RECEIVED' : 'PARTIALLY_RECEIVED' }).where(eq(purchaseOrders.id, po.id));
}

r.post('/grns', requirePerm('grn:create'), async (req, res) => {
  const d = grnSchema.parse(req.body);
  const out = await db.transaction(async (tx) => {
    const po = await tx.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.id, d.poId), with: { items: true } });
    if (!po) throw notFound('Purchase order');
    if (!['APPROVED', 'SENT', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(po.status)) throw badRequest(`PO must be approved before receiving goods (currently ${po.status})`);
    // quantities on GRNs still waiting for approval count as received for the limit
    const waiting = await tx.select({ poItemId: goodsReceiptItems.poItemId, q: goodsReceiptItems.acceptedQty }).from(goodsReceiptItems)
      .innerJoin(goodsReceipts, eq(goodsReceipts.id, goodsReceiptItems.grnId)).where(and(eq(goodsReceipts.poId, po.id), eq(goodsReceipts.status, 'PENDING_APPROVAL')));
    const pend = new Map<string, number>();
    for (const w of waiting) pend.set(w.poItemId, r3((pend.get(w.poItemId) ?? 0) + Number(w.q)));
    const byId = new Map(po.items.map((i) => [i.id, i]));
    const over: string[] = [];
    const lines = d.lines.map((l, i) => {
      const pi = byId.get(l.poItemId);
      if (!pi) throw badRequest(`Line ${i + 1} is not on this PO`);
      if (l.rejectedQty > l.receivedQty) throw badRequest(`Line ${i + 1}: rejected qty exceeds received qty`);
      const accepted = r3(l.receivedQty - l.rejectedQty);
      const after = r3(pi.receivedQty + (pend.get(pi.id) ?? 0) + accepted);
      const limit = r3(pi.qty * (1 + GRN_TOLERANCE));
      if (after > limit + 1e-9) over.push(`${pi.description}: ${after} ${pi.unit} against ${pi.qty} ordered (limit ${limit})`);
      return { poItemId: pi.id, itemId: pi.itemId, description: pi.description, hsnSac: pi.hsnSac, unit: pi.unit, receivedQty: l.receivedQty, acceptedQty: accepted, rejectedQty: l.rejectedQty, serialNos: l.serialNos, remarks: l.remarks };
    });
    // the Super Admin's GRN needs no one else's approval
    if (isSuperAdminPerms(req.user.permissions)) over.length = 0;
    if (over.length && !d.overQtyReason) throw badRequest(`More than 10% over the PO — ${over.join('; ')}. Give the reason; the GRN then goes to Management for approval.`);
    const number = await nextNumber(tx, 'GRN', d.date);
    const [grn] = await tx.insert(goodsReceipts).values({
      number, date: d.date ?? new Date(), poId: po.id, vendorId: po.vendorId, vendorInvoiceNo: d.vendorInvoiceNo, vendorInvoiceDate: d.vendorInvoiceDate,
      location: d.location, notes: d.notes, receivedById: req.user.id, status: over.length ? 'PENDING_APPROVAL' : 'POSTED', overQtyReason: over.length ? d.overQtyReason : null,
    }).returning();
    await tx.insert(goodsReceiptItems).values(lines.map((l) => ({ ...l, grnId: grn.id })));
    if (!over.length) await postGrn(tx, grn.id, req.user.id);
    return { grn, over };
  });
  if (out.over.length) {
    await notifyPermission('grn:approve', { type: 'APPROVAL', title: `GRN ${out.grn.number} needs approval — over the PO quantity`, body: out.over.join('; '), link: `/grns/${out.grn.id}`, entityType: 'grn', entityId: out.grn.id }, req.user.id);
  }
  audit(req, 'create', 'grn', out.grn.id, out.over.length ? { over: out.over } : undefined);
  res.status(201).json(out.grn);
});

/** Management: approve (stock moves now) or reject a GRN that came in more than 10% over the PO. */
const decideGrn = (action: 'approve' | 'reject') => async (req: Request, res: Response) => {
  const { reason } = z.object({ reason: z.string().trim().optional() }).parse(req.body ?? {});
  const g = await db.transaction(async (tx) => {
    const g = await tx.query.goodsReceipts.findFirst({ where: eq(goodsReceipts.id, req.params.id) });
    if (!g) throw notFound('GRN');
    if (g.status !== 'PENDING_APPROVAL') throw badRequest(`This GRN is ${g.status.toLowerCase().replace('_', ' ')}`);
    if (action === 'approve') {
      await tx.update(goodsReceipts).set({ status: 'POSTED', approvedById: req.user.id, approvedAt: new Date() }).where(eq(goodsReceipts.id, g.id));
      await postGrn(tx, g.id, req.user.id);
    } else {
      if (!reason || reason.length < 3) throw badRequest('Give a reason for rejecting');
      await tx.update(goodsReceipts).set({ status: 'REJECTED', rejectReason: reason, approvedById: req.user.id, approvedAt: new Date() }).where(eq(goodsReceipts.id, g.id));
    }
    return g;
  });
  if (g.receivedById) await notifyUsers([g.receivedById], { type: 'APPROVAL', title: `GRN ${g.number} ${action === 'approve' ? 'approved — stock updated' : 'rejected'}`, body: reason, link: `/grns/${g.id}`, entityType: 'grn', entityId: g.id });
  audit(req, action, 'grn', g.id, { reason });
  res.json({ ok: true });
};
r.post('/grns/:id/approve', requirePerm('grn:approve'), decideGrn('approve'));
r.post('/grns/:id/reject', requirePerm('grn:approve'), decideGrn('reject'));

// ═══════════════════════ Stock ═══════════════════════

r.get('/stock/ledger/:itemId', requirePerm('stock:view'), async (req, res) => {
  const rows = await db.query.stockMovements.findMany({ where: eq(stockMovements.itemId, req.params.itemId), orderBy: [desc(stockMovements.createdAt)], limit: 500 });
  res.json(rows);
});

r.post('/stock/adjust', requirePerm('stock:adjust'), async (req, res) => {
  const d = z.object({
    reason: z.enum(['OPENING', 'ADJUSTMENT', 'DAMAGE', 'RETURN_FROM_SITE']),
    note: opt, lines: z.array(z.object({ itemId: z.string(), qty: z.coerce.number().refine((n) => n !== 0, 'Qty cannot be 0'), rate: z.coerce.number().nullish() })).min(1),
  }).parse(req.body);
  const known = await db.select({ id: items.id }).from(items).where(inArray(items.id, d.lines.map((l) => l.itemId)));
  if (known.length !== new Set(d.lines.map((l) => l.itemId)).size) throw badRequest('Unknown item in adjustment');
  await db.transaction((tx) => postStock(tx, d.lines.map((l) => ({ itemId: l.itemId, qty: l.qty, rate: l.rate, refType: d.reason, refId: req.user.id, refNo: d.reason, note: d.note ?? undefined, createdById: req.user.id }))));
  audit(req, 'adjust', 'stock', null, d);
  res.json({ ok: true });
});

export default r;
