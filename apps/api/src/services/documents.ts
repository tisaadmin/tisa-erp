import { eq } from 'drizzle-orm';
import { db } from '../db';
import {
  attachments, deliveryChallans, invoiceItems, invoices, purchaseOrderItems, purchaseOrders, quotationItems, quotations, salesOrderItems,
  salesOrders, serviceReports,
} from '../db/schema';
import { fmtDate, fmtDateTime } from '../lib/dates';
import { INDIAN_STATES } from '../lib/gst';
import { notFound } from '../lib/http';
import { partyLines, renderCommercialDoc, renderServiceReport, STAGE_LABEL, type DocColumn } from '../lib/pdf';
import { getCompany } from './company';
import { and, asc } from 'drizzle-orm';

const stateLabel = (code?: string | null) => (code ? `${INDIAN_STATES[code] ?? ''} (${code})` : null);
const fname = (n: string) => `${n.replace(/\//g, '-')}.pdf`;

const lineCols = (inter: boolean): DocColumn[] => [
  { key: 'sr', label: '#', width: 22, align: 'center' },
  { key: 'description', label: 'Description', width: inter ? 185 : 185 },
  { key: 'hsnSac', label: 'HSN/SAC', width: 50 },
  { key: 'qty', label: 'Qty', width: 40, align: 'right' },
  { key: 'unit', label: 'Unit', width: 32 },
  { key: 'rate', label: 'Rate', width: 58, align: 'right', money: true },
  { key: 'gst', label: 'GST %', width: 36, align: 'right' },
  { key: 'taxable', label: 'Taxable', width: 92, align: 'right', money: true },
];

type L = { description: string; hsnSac: string | null; qty: number; unit: string; rate: number; discountPct: number; gstRate: number; taxable: number };
/** a line's own wording replaces the item description when chosen */
export const printedDescription = (l: { description: string; altDescription?: string | null; useAltDescription?: boolean | null }) => (l.useAltDescription && l.altDescription ? l.altDescription : l.description);

const toRows = (ls: L[]) => ls.map((l, i) => ({
  sr: i + 1, description: l.discountPct ? `${printedDescription(l)} (disc. ${l.discountPct}%)` : printedDescription(l), hsnSac: l.hsnSac,
  // rate-only lines: rate agreed, quantity as required at site
  qty: Number(l.qty) === 0 ? 'Rate only' : l.qty, unit: l.unit,
  rate: l.rate, gst: `${l.gstRate}`, taxable: Number(l.qty) === 0 ? '—' : l.taxable,
}));

export async function quotationPdf(id: string) {
  const company = await getCompany();
  const q = await db.query.quotations.findFirst({ where: eq(quotations.id, id), with: { items: { orderBy: [asc(quotationItems.sortOrder)] }, client: true, lead: true, site: true } });
  if (!q) throw notFound('Quotation');
  const to = q.client
    ? { title: 'To', name: q.client.name, lines: partyLines(q.client) }
    : { title: 'To', name: q.lead?.companyName ?? '', lines: [q.lead?.address, q.lead?.city, [q.lead?.contactName, q.lead?.phone].filter(Boolean).join(' · '), q.lead?.email] };
  const parties = [to];
  if (q.site) parties.push({ title: 'Site', name: q.site.name, lines: partyLines(q.site) });
  const boq = boqLayout(q);
  const doc = renderCommercialDoc(company, {
    title: 'QUOTATION',
    meta: [['Quotation No', q.number], ['Date', fmtDate(q.date)], ['Valid until', fmtDate(q.validUntil)], ['Place of supply', placeLabel(q.placeOfSupply, q.currency)], ...curMeta(q.currency, null)],
    parties, subject: q.subject, columns: boq?.columns ?? lineCols(!!q.igst), rows: boq?.rows ?? toRows(q.items), totals: q, currency: q.currency,
    summaryTable: boq?.summary, paymentSchedule: q.paymentTerms ?? undefined, terms: q.terms, notes: q.notes, showBank: false,
  });
  return { doc, filename: fname(q.number) };
}

type BoqItem = L & { system: string | null; section: string | null; srNo: string | null; supplyRate: number | null; installRate: number | null; remarks: string | null };
/**
 * A quotation made from client BOQs: lines under their system and heading with the client's Sr. No.; supply and installation
 * rates in two columns (or one unit rate), and a table of the systems' values before the totals. Null for an ordinary quotation.
 */
function boqLayout(q: { items: BoqItem[]; systems: { name: string }[] | null; rateDisplay: string; currency: string }) {
  const split = q.items.some((l) => l.supplyRate != null || l.installRate != null);
  if (!q.systems?.length && !split && !q.items.some((l) => l.srNo)) return null;
  const twoRates = split && q.rateDisplay !== 'COMBINED';
  const columns: DocColumn[] = twoRates
    ? [{ key: 'sr', label: 'Sr.', width: 34 }, { key: 'description', label: 'Description', width: 199 }, { key: 'qty', label: 'Qty', width: 42, align: 'right' }, { key: 'unit', label: 'Unit', width: 36 },
      { key: 'supply', label: 'Supply rate', width: 62, align: 'right', money: true }, { key: 'install', label: 'Inst. rate', width: 58, align: 'right', money: true }, { key: 'amount', label: 'Amount', width: 84, align: 'right', money: true }]
    : [{ key: 'sr', label: 'Sr.', width: 34 }, { key: 'description', label: 'Description', width: 229 }, { key: 'qty', label: 'Qty', width: 42, align: 'right' }, { key: 'unit', label: 'Unit', width: 36 },
      { key: 'rate', label: 'Unit rate', width: 76, align: 'right', money: true }, { key: 'amount', label: 'Amount', width: 98, align: 'right', money: true }];
  const rows: Record<string, string | number | null | undefined>[] = [];
  const multi = (q.systems?.length ?? 0) > 1 || new Set(q.items.map((l) => l.system ?? '')).size > 1;
  let sys: string | null | undefined, sec: string | null | undefined;
  const bySystem = new Map<string, { supply: number; install: number; total: number }>();
  q.items.forEach((l, i) => {
    if (multi && l.system !== sys) { sys = l.system; sec = undefined; rows.push({ __heading: l.system ?? 'Other items', __level: 1 }); }
    if (l.section && l.section !== sec) { sec = l.section; rows.push({ __heading: l.section, __level: 2 }); }
    const s = Number(l.supplyRate ?? 0), ins = Number(l.installRate ?? 0);
    rows.push({
      sr: l.srNo ?? i + 1, description: [printedDescription(l), l.remarks].filter(Boolean).join('\n') + (l.discountPct ? ` (disc. ${l.discountPct}%)` : ''),
      qty: Number(l.qty) === 0 ? (Number(l.rate) ? 'Rate only' : 'Incl.') : l.qty, unit: l.unit,
      supply: l.supplyRate != null || l.installRate != null ? s : l.rate, install: l.supplyRate != null || l.installRate != null ? ins : null,
      rate: l.rate, amount: Number(l.qty) === 0 ? '—' : Number(l.rate) === 0 ? 'Included' : l.taxable,
    });
    const k = l.system ?? 'Other items';
    const t = bySystem.get(k) ?? { supply: 0, install: 0, total: 0 };
    const share = Number(l.rate) ? Number(l.taxable) / Number(l.rate) : 0; // quantity after discount
    if (l.supplyRate != null || l.installRate != null) { t.supply += share * s; t.install += share * ins; } else t.supply += Number(l.taxable);
    t.total += Number(l.taxable);
    bySystem.set(k, t);
  });
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const summary = multi || split ? {
    title: multi ? 'Summary of systems' : 'Summary',
    columns: (twoRates ? [{ key: 'name', label: 'System', width: 275 }, { key: 'supply', label: 'Supply', width: 80, align: 'right', money: true }, { key: 'install', label: 'Installation', width: 80, align: 'right', money: true }, { key: 'total', label: 'Total', width: 80, align: 'right', money: true }]
      : [{ key: 'name', label: 'System', width: 415 }, { key: 'total', label: 'Total', width: 100, align: 'right', money: true }]) as DocColumn[],
    rows: [...[...bySystem.entries()].map(([name, t]) => ({ name, supply: r2(t.supply), install: r2(t.install), total: r2(t.total) })),
      ...(bySystem.size > 1 ? [{ name: 'Total (before GST)', supply: r2([...bySystem.values()].reduce((a, t) => a + t.supply, 0)), install: r2([...bySystem.values()].reduce((a, t) => a + t.install, 0)), total: r2([...bySystem.values()].reduce((a, t) => a + t.total, 0)), __bold: 1 }] : [])],
  } : undefined;
  return { columns, rows, summary };
}

/** an export: the place of supply is outside India */
const placeLabel = (pos: string | null | undefined, currency: string) => (currency !== 'INR' ? 'Outside India (export)' : stateLabel(pos));
const curMeta = (currency: string, rate: number | null | undefined): [string, string | null][] =>
  currency === 'INR' ? [] : [['Currency', currency], ...(rate ? [['Exchange rate', `1 ${currency} = Rs. ${rate}`] as [string, string]] : [])];

export async function orderPdf(id: string) {
  const company = await getCompany();
  const o = await db.query.salesOrders.findFirst({ where: eq(salesOrders.id, id), with: { items: { orderBy: [asc(salesOrderItems.sortOrder)] }, client: true, site: true } });
  if (!o) throw notFound('Order');
  const doc = renderCommercialDoc(company, {
    title: 'ORDER ACKNOWLEDGEMENT',
    meta: [['Order No', o.number], ['Date', fmtDate(o.date)], ['Client PO', o.clientPoNo], ['PO date', fmtDate(o.clientPoDate)], ['Place of supply', placeLabel(o.placeOfSupply, o.currency)], ['Target completion', fmtDate(o.expectedCompletion)], ...curMeta(o.currency, null)],
    currency: o.currency,
    parties: [{ title: 'Client', name: o.client.name, lines: partyLines(o.client) }, ...(o.site ? [{ title: 'Site', name: o.site.name, lines: partyLines(o.site) }] : [])],
    columns: lineCols(!!o.igst), rows: toRows(o.items), totals: o, paymentSchedule: o.paymentTerms, terms: o.terms, notes: o.notes,
  });
  return { doc, filename: fname(o.number) };
}

export async function challanPdf(id: string) {
  const company = await getCompany();
  const dc = await db.query.deliveryChallans.findFirst({ where: eq(deliveryChallans.id, id), with: { items: true, client: true, site: true, order: true } });
  if (!dc) throw notFound('Delivery challan');
  const doc = renderCommercialDoc(company, {
    title: dc.type === 'RETURNABLE' ? 'RETURNABLE DELIVERY CHALLAN' : 'DELIVERY CHALLAN',
    meta: [['Challan No', dc.number], ['Date', fmtDate(dc.date)], ['Order', dc.order?.number], ['Client PO', dc.order?.clientPoNo], ['Vehicle', dc.vehicleNo], ['Transporter', dc.transporter], ['E-way bill', dc.ewayBillNo], ['Type', dc.type.replace('_', ' ')]],
    parties: [{ title: 'Consignee', name: dc.client.name, lines: partyLines(dc.client) }, ...(dc.site ? [{ title: 'Deliver to', name: dc.site.name, lines: partyLines(dc.site) }] : [])],
    columns: [
      { key: 'sr', label: '#', width: 25, align: 'center' }, { key: 'description', label: 'Description', width: 225 },
      { key: 'hsnSac', label: 'HSN/SAC', width: 50 }, { key: 'serialNos', label: 'Serial nos.', width: 125 }, { key: 'qty', label: 'Qty', width: 50, align: 'right' }, { key: 'unit', label: 'Unit', width: 40 },
    ],
    rows: dc.items.map((l, i) => ({ sr: i + 1, description: printedDescription(l), hsnSac: l.hsnSac, serialNos: l.serialNos, qty: l.qty, unit: l.unit })),
    notes: dc.notes, notesTitle: 'Remarks', footerNote: `Received the above goods in good condition.\n\nReceiver's signature: ____________________${dc.receivedBy ? `  (${dc.receivedBy})` : ''}`,
  });
  return { doc, filename: fname(dc.number) };
}

export async function purchaseOrderPdf(id: string) {
  const company = await getCompany();
  const po = await db.query.purchaseOrders.findFirst({ where: eq(purchaseOrders.id, id), with: { items: { orderBy: [asc(purchaseOrderItems.sortOrder)] }, vendor: true, deliverToSite: true, salesOrder: true } });
  if (!po) throw notFound('Purchase order');
  const shipTo = po.deliverToSite
    ? { title: 'Deliver to (site)', name: po.deliverToSite.name, lines: partyLines(po.deliverToSite) }
    : { title: 'Deliver to', name: company.name, lines: [company.address, company.city, `${company.stateName} (${company.stateCode})`] };
  const doc = renderCommercialDoc(company, {
    title: 'PURCHASE ORDER',
    meta: [['PO No', po.number], ['Date', fmtDate(po.date)], ['Expected by', fmtDate(po.expectedDate)], ['Against order', po.salesOrder?.number]],
    parties: [{ title: 'Vendor', name: po.vendor.name, lines: partyLines(po.vendor) }, shipTo],
    columns: lineCols(po.isInterState), rows: toRows(po.items), totals: po, terms: po.terms ?? company.poTerms, notes: po.notes,
  });
  return { doc, filename: fname(po.number) };
}

export async function invoicePdf(id: string) {
  const company = await getCompany();
  const inv = await db.query.invoices.findFirst({ where: eq(invoices.id, id), with: { items: { orderBy: [asc(invoiceItems.sortOrder)] }, client: true, site: true, order: true } });
  if (!inv) throw notFound('Invoice');
  const title = inv.type === 'PROFORMA' ? 'PROFORMA INVOICE' : inv.type === 'RUNNING_BILL' ? `TAX INVOICE — RUNNING BILL (RA-${inv.raBillNo})` : 'TAX INVOICE';
  const milestone = inv.items.some((l) => l.milestone);
  const cols: DocColumn[] = milestone
    ? [
      { key: 'sr', label: '#', width: 20, align: 'center' }, { key: 'description', label: 'Description', width: 150 },
      { key: 'hsnSac', label: 'HSN/SAC', width: 45 }, { key: 'stage', label: 'Milestone', width: 70 }, { key: 'qty', label: 'Qty', width: 35, align: 'right' },
      { key: 'rate', label: 'Item rate', width: 55, align: 'right', money: true }, { key: 'gst', label: 'GST%', width: 30, align: 'right' },
      { key: 'taxable', label: 'Taxable', width: 110, align: 'right', money: true },
    ]
    : lineCols(inv.isInterState);
  // client BOQ lines are billed as "— Supply" / "— Installation" at their own rates
  const SPLIT = / — (Supply|Installation)( \((old|revised) rate\))?$/;
  const rows = inv.items.map((l, i) => ({
    sr: i + 1, description: l.useAltDescription && l.altDescription ? l.altDescription : l.milestone ? l.description.replace(/ — [^—]+ @ [\d.]+%$/, '').replace(SPLIT, '$2') : l.description, hsnSac: l.hsnSac, qty: l.qty, unit: l.unit,
    rate: l.rate, gst: `${l.gstRate}`, taxable: l.taxable,
    stage: l.milestone ? (SPLIT.test(l.description) ? l.description.match(SPLIT)![1] : `${STAGE_LABEL[l.milestone] ?? l.milestone} ${l.milestonePercent}%`) : '',
  }));
  const doc = renderCommercialDoc(company, {
    title,
    meta: [['Invoice No', inv.number], ['Date', fmtDate(inv.date)], ['Due date', fmtDate(inv.dueDate)], ['Place of supply', placeLabel(inv.placeOfSupply, inv.currency)],
      ['Order', inv.order?.number], ['Client PO', inv.order?.clientPoNo], ['Reverse charge', 'No'], ...curMeta(inv.currency, inv.exchangeRate)],
    currency: inv.currency,
    // export without payment of IGST
    footerNote: inv.currency !== 'INR' ? `SUPPLY MEANT FOR EXPORT UNDER LETTER OF UNDERTAKING (LUT) WITHOUT PAYMENT OF INTEGRATED TAX (IGST)${company.lutArn ? ` — LUT ARN ${company.lutArn}` : ''}` : undefined,
    parties: [{ title: 'Bill to', name: inv.client.name, lines: partyLines({ ...inv.client, gstin: inv.billingGstin ?? inv.client.gstin }) },
      ...(inv.site ? [{ title: 'Ship to / Site', name: inv.site.name, lines: partyLines(inv.site) }] : [])],
    columns: cols, rows, totals: inv, showBank: true, terms: inv.terms ?? company.invoiceTerms, notes: inv.notes,
  });
  return { doc, filename: fname(inv.number) };
}

export async function serviceReportPdf(id: string) {
  const company = await getCompany();
  const sr = await db.query.serviceReports.findFirst({ where: eq(serviceReports.id, id), with: { ticket: true, site: { with: { client: true } }, technician: true } });
  if (!sr) throw notFound('Service report');
  const photos = await db.query.attachments.findMany({ where: and(eq(attachments.entityType, 'SERVICE_REPORT'), eq(attachments.entityId, sr.id)) });
  const doc = renderServiceReport(company, {
    number: sr.number, visitDate: sr.visitDate, timeIn: sr.timeIn, timeOut: sr.timeOut, natureOfWork: sr.natureOfWork, systems: sr.systems,
    ticketNumber: sr.ticket?.number, ticketTitle: sr.ticket?.title, clientName: sr.site.client.name, siteName: sr.site.name,
    siteAddress: [sr.site.address, sr.site.city].filter(Boolean).join(', '), technician: sr.technician.name, observations: sr.observations,
    workDone: sr.workDone, materials: sr.materialsUsed ?? [], pendingWork: sr.pendingWork, recommendations: sr.recommendations, workStatus: sr.workStatus,
    clientRep: sr.clientName, clientDesignation: sr.clientDesignation, clientRemarks: sr.clientRemarks, clientRating: sr.clientRating,
    signaturePath: sr.signaturePath, latitude: sr.latitude, longitude: sr.longitude,
    photoPaths: photos.filter((p) => p.mimeType.startsWith('image/')).map((p) => ({ path: p.path, caption: p.caption, meta: p.capturedAt ? fmtDateTime(p.capturedAt) : undefined })),
  });
  return { doc, filename: fname(sr.number), sr };
}
