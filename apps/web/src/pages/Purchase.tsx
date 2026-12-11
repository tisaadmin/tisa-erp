import { RecordTeam } from '../components/RecordTeam';
import { RecordLog } from '../components/RecordLog';
import { FileDown, PackageCheck, Plus } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Combo } from '../components/Combo';
import { emptyLine, LineItemsEditor, totalsOf, type Line } from '../components/LineItems';
import { RequisitionBanner, useRequisition } from '../components/FromRequisition';
import { Button, Card, Field, Input, KV, Modal, PageHeader, Pager, SearchBox, Select, Spinner, Status, Table, Textarea } from '../components/ui';
import { api, openPdf } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, inr, qty, toInputDate } from '../lib/format';
import { useAction, useGet, useSites, useVendors, type Page, useListQuery } from '../lib/hooks';
import { DocLines, useCompanyState } from './Sales';

export function PurchaseOrdersPage() {
  const [q, setQ] = useListQuery({ page: 1, pageSize: 50 });
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const vendorFilter = sp.get('vendorId');
  const vendors = useVendors();
  const list = useGet<Page<any>>('/purchase-orders', { ...q, vendorId: vendorFilter ?? undefined });
  return (
    <div>
      <PageHeader title="Purchase orders" actions={can('purchase_orders:create') && <Link to="/purchase-orders/new"><Button variant="primary" icon={<Plus className="size-4" />}>New PO</Button></Link>} />
      <Card pad={false}>
        <div className="flex flex-wrap gap-2 border-b border-slate-100 p-3">
          <SearchBox value={q.search ?? ''} onChange={(v) => setQ({ ...q, search: v, page: 1 })} />
          <Select className="w-48" value={q.status ?? ''} onChange={(e) => setQ({ ...q, status: e.target.value, page: 1 })} placeholder="All statuses"
            options={['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'CANCELLED']} />
          {vendorFilter && <span className="flex items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-sm">Vendor: {vendors.data?.data.find((v) => v.id === vendorFilter)?.name ?? '…'}
            <button type="button" className="text-slate-400 hover:text-slate-700" onClick={() => setSp({})}>×</button></span>}
        </div>
        <Table rows={list.data?.data} exportAs={{ name: 'purchase-orders', path: '/purchase-orders', query: q }} to={(r) => `/purchase-orders/${r.id}`} cols={[
          { key: 'number', label: 'PO' }, { key: 'date', label: 'Date', render: (r) => fmtDate(r.date) }, { key: 'vendor', label: 'Vendor', render: (r) => r.vendor?.name },
          { key: 'so', label: 'Against order', render: (r) => r.salesOrder?.number ?? '—' }, { key: 'to', label: 'Deliver to', render: (r) => r.deliverToSite?.name ?? 'Store' },
          { key: 'total', label: 'Total', num: true, render: (r) => inr(r.total) }, { key: 'status', label: 'Status', render: (r) => <><Status s={r.status} />{r.autoApproved && <div className="text-[11px] text-emerald-700">small PO — no approval</div>}</> },
        ]} />
        {list.data && <Pager page={q.page} pageSize={q.pageSize} total={list.data.total} onPage={(p) => setQ({ ...q, page: p })} />}
      </Card>
    </div>
  );
}

export function PoEditor() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const companyState = useCompanyState();
  const vendors = useVendors();
  const sites = useSites();
  const orders = useGet<Page<any>>('/orders', { pageSize: 200, status: '' });
  const existing = useGet<any>(id ? `/purchase-orders/${id}` : null);
  const sheetId = sp.get('accessorySheetId');
  const requisitionId = id ? null : sp.get('requisitionId');
  const rq = useRequisition(requisitionId);
  const so = useGet<any>(sp.get('salesOrderId') && !sheetId ? `/orders/${sp.get('salesOrderId')}` : null);
  const acc = useGet<any>(sheetId ? `/accessory-sheets/${sheetId}` : null);
  const rules = useGet<{ key: string; enabled: boolean }[]>('/settings/workflow');
  const [soId, setSoId] = useState<string | null>(sp.get('salesOrderId'));
  const accStatus = useGet<{ required: boolean; ready: boolean; sheet: { id: string; number: string; status: string } | null; toBuy: { itemId: string | null; description: string; unit: string; qty: number; rate: number }[] }>(soId && !sheetId ? `/orders/${soId}/accessories` : null);
  const { can, user } = useAuth();
  // no role can skip this rule — only switching it off in Workflow rules allows a PO without an order
  const orderRequired = !!rules.data?.find((r) => r.key === 'poRequiresOrder')?.enabled;
  const accBlocked = !!accStatus.data && !accStatus.data.ready && !can('purchase_orders:without_accessories');
  const [d, setD] = useState({ vendorId: null as string | null, salesOrderId: sp.get('salesOrderId'), deliverToSiteId: null as string | null, date: toInputDate(new Date()), expectedDate: '', terms: '', notes: '', lines: [emptyLine()] as Line[], number: undefined as string | undefined });
  type Allowed = { itemIds: string[]; restricted: boolean; lines: { key: string; itemId: string | null; qty: number; ordered: number; remaining: number }[] };
  // a PO raised from an order (or an existing order-linked PO) keeps that order; it delivers to the order's site or the store
  const orderLocked = !!(sp.get('salesOrderId') || sheetId || (id && existing.data?.salesOrderId) || rq.req?.orderId);
  const selOrder = useGet<any>(d.salesOrderId ? `/orders/${d.salesOrderId}` : null);
  const allowed = useGet<Allowed>(d.salesOrderId ? '/purchase-orders/allowed-items' : null, { salesOrderId: d.salesOrderId, poId: id });
  const limits = useMemo(() => (allowed.data?.restricted ? Object.fromEntries(allowed.data.lines.filter((l) => l.itemId).map((l) => [l.itemId!, l])) as Record<string, Allowed['lines'][number]> : undefined), [allowed.data]);
  useEffect(() => {
    const p = existing.data;
    if (p) setD({ vendorId: p.vendorId, salesOrderId: p.salesOrderId, deliverToSiteId: p.deliverToSiteId, date: toInputDate(p.date), expectedDate: toInputDate(p.expectedDate), terms: p.terms ?? '', notes: p.notes ?? '', lines: p.items.map((l: any) => ({ ...l })), number: undefined });
  }, [existing.data]);
  useEffect(() => {
    // Pre-fill product lines from the sales order (at purchase price via the item master on save).
    // order items + the approved accessories & consumables not covered by stock
    const o = so.data;
    if (!o || id || accStatus.isLoading || allowed.isLoading) return;
    const acc = (accStatus.data?.toBuy ?? []).map((a) => ({ itemId: a.itemId, description: a.description, hsnSac: '', unit: a.unit, qty: a.qty, rate: a.rate, discountPct: 0, gstRate: 18 }));
    setD((x) => ({ ...x, deliverToSiteId: o.siteId, notes: acc.length && !x.notes ? `Includes accessories & consumables from ${accStatus.data?.sheet?.number}` : x.notes,
      lines: capToOrder([...o.items.filter((l: any) => l.itemId).map((l: any) => ({ itemId: l.itemId, description: l.description, hsnSac: l.hsnSac, unit: l.unit, qty: l.qty, rate: 0, discountPct: 0, gstRate: l.gstRate })), ...acc]) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [so.data, accStatus.data, accStatus.isLoading, allowed.isLoading, id]);
  useEffect(() => {
    // From an approved accessory sheet: buy what stores can't cover (required − in stock), at the item's purchase price.
    const s = acc.data;
    if (!s || id) return;
    const need = new Map<string, any>();
    for (const l of s.lines) {
      if (!l.itemId) continue;
      const x = need.get(l.itemId) ?? { itemId: l.itemId, description: l.description, unit: l.unit, qty: 0, rate: l.rate };
      x.qty += l.qty; need.set(l.itemId, x);
    }
    const lines = [...need.values()].map((x) => ({ ...x, qty: Math.max(0, Math.round((x.qty - (s.stock[x.itemId] ?? 0)) * 1000) / 1000) })).filter((x) => x.qty > 0)
      .map((x) => ({ itemId: x.itemId, description: x.description, hsnSac: '', unit: x.unit, qty: x.qty, rate: x.rate, discountPct: 0, gstRate: 18 }));
    setD((p) => ({ ...p, salesOrderId: s.order.id, deliverToSiteId: s.order.site?.id ?? null, notes: `Accessories for ${s.order.number} (${s.number})`, lines: lines.length ? startAtZero(lines) : [emptyLine()] }));
  }, [acc.data, id]);
  useEffect(() => {
    if (!rq.ready || !rq.req) return;
    const lines = startAtZero(rq.lines('purchasePrice', true));
    setD((x) => ({ ...x, salesOrderId: rq.req!.orderId ?? x.salesOrderId, deliverToSiteId: rq.req!.siteId, notes: x.notes || `For requisition ${rq.req!.number}${rq.req!.client ? ` (${rq.req!.client.name})` : ''}`, lines: lines.length ? lines : x.lines }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rq.ready]);
  /** prefilled lines never exceed what is still left to order on the order (earlier POs counted) */
  function capToOrder(lines: Line[]): Line[] {
    if (!limits) return startAtZero(lines);
    const left = new Map(Object.values(limits).map((l) => [l.itemId!, l.remaining]));
    const out = lines.map((l) => {
      if (!l.itemId || !left.has(l.itemId)) return l;
      const q = Math.min(l.qty, left.get(l.itemId)!);
      left.set(l.itemId, Math.round((left.get(l.itemId)! - q) * 1000) / 1000);
      return { ...l, qty: q };
    }).filter((l) => l.qty > 0);
    return out.length ? startAtZero(out) : [emptyLine()];
  }
  /** prefilled lines start at 0 — only what is bought now is entered; "Fill all balance" puts back the balance */
  function startAtZero(lines: Line[]): Line[] {
    if (lines.length === 1 && !lines[0].itemId && !lines[0].description) return lines;
    return lines.map((l) => ({ ...l, balanceQty: l.qty, qty: 0 }) as Line);
  }
  const bal = (l: Line) => (l as Line & { balanceQty?: number }).balanceQty;
  const hasBalance = d.lines.some((l) => bal(l) != null);
  const vendor = vendors.data?.data.find((v) => v.id === d.vendorId);
  const inter = !!vendor?.stateCode && vendor.stateCode !== companyState;
  const save = useAction((submit: boolean) => {
    if (d.lines.every((l) => Number(l.qty) === 0)) return Promise.reject(new Error('Enter a quantity for at least one item'));
    const body = { ...d, requisitionId: requisitionId ?? undefined, expectedDate: d.expectedDate || null, terms: d.terms || undefined, submit, lines: d.lines.filter((l) => !(bal(l) != null && Number(l.qty) === 0)).map((l) => ({ ...l, rate: l.rate || undefined })) };
    return id ? api(`/purchase-orders/${id}`, { method: 'PUT', body }) : api('/purchase-orders', { body });
  }, { invalidate: [['/purchase-orders']], onSuccess: (p: any) => { toast.success(p.autoApproved ? 'PO approved — under the no-approval limit, it can be sent to the vendor' : p.status === 'PENDING_APPROVAL' ? 'PO sent for approval' : p.status === 'APPROVED' ? 'PO approved — it can be sent to the vendor' : 'PO saved'); nav(`/purchase-orders/${p.id}`, { state: { smallPoAlert: p.smallPoAlert } }); } });
  // small POs go to the purchase team without approval
  const limitQ = useGet<{ poNoApprovalBelow: number }>('/settings/purchase');
  const poTotal = totalsOf(d.lines, inter).total;
  const small = !!limitQ.data && limitQ.data.poNoApprovalBelow > 0 && poTotal > 0 && poTotal < limitQ.data.poNoApprovalBelow;
  if ((id && !existing.data) || rq.loading) return <Spinner />;
  const correcting = !!id && existing.data.status !== 'DRAFT';
  return (
    <div className="space-y-4">
      <RequisitionBanner req={rq.req} />
      <PageHeader back="/purchase-orders" title={id ? `Edit ${existing.data.number}` : 'New purchase order'}
        actions={correcting ? <Button variant="primary" loading={save.isPending} onClick={() => save.mutate(false)}>Save corrections</Button> : <><Button disabled={accBlocked || (orderRequired && !d.salesOrderId)} loading={save.isPending} onClick={() => save.mutate(false)}>Save draft</Button><Button variant="primary" disabled={accBlocked || (orderRequired && !d.salesOrderId)} loading={save.isPending} onClick={() => save.mutate(true)}>{small ? 'Approve & save (no approval needed)' : 'Submit for approval'}</Button></>} />
      {correcting && <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900">Super Admin correction of an issued PO ({existing.data.status.toLowerCase().replace('_', ' ')}). The PO keeps its number and status; what was received against each line stays. Changing the vendor moves its goods receipts too (not possible once the vendor has billed). Send the corrected PO to the vendor again.</div>}
      {small && <div className="rounded-md bg-emerald-50 px-4 py-2 text-sm text-emerald-800">Total {inr(poTotal)} is under {inr(limitQ.data!.poNoApprovalBelow)} — this PO goes to the purchase team without Management approval. (Several such POs to one vendor on the same day are flagged to Management.)</div>}
      {accBlocked && (
        <div className="rounded-md bg-amber-50 px-4 py-3 text-sm text-amber-800">
          This order needs an approved <b>accessories &amp; consumables list</b> before material can be ordered{accStatus.data?.sheet ? <> — {accStatus.data.sheet.number} is {accStatus.data.sheet.status.toLowerCase().replace('_', ' ')}</> : ''}.{' '}
          <Link className="font-medium underline" to={accStatus.data?.sheet ? `/accessories/${accStatus.data.sheet.id}` : `/orders/${d.salesOrderId}`}>{accStatus.data?.sheet ? 'Open the list' : 'Go to the order'}</Link>
        </div>
      )}
      <Card>
        <div className="grid gap-3 md:grid-cols-4">
          {(can('purchase_orders:manual_number') || (correcting && !!user?.permissions.includes('*'))) && (
            <Field label="PO number" hint={id ? undefined : 'Leave blank for the next number in the series'}><Input value={d.number ?? (id ? existing.data.number : '')} placeholder="Automatic" onChange={(e) => setD({ ...d, number: e.target.value })} /></Field>
          )}
          <Field label="Vendor" required><Combo options={(vendors.data?.data ?? []).map((v) => ({ value: v.id, label: v.name }))} value={d.vendorId} onChange={(v) => setD({ ...d, vendorId: v })} /></Field>
          <Field label="Against sales order" required={orderRequired && !orderLocked} hint={orderLocked ? 'Raised from this order — cannot be changed' : orderRequired ? 'Required — every PO is raised against a sales order' : undefined}>
            {orderLocked ? <div className="input truncate bg-slate-50 text-slate-700">{selOrder.data ? `${selOrder.data.number} · ${selOrder.data.client?.name ?? ''}` : '…'}</div>
              : <Combo options={(orders.data?.data ?? []).map((o) => ({ value: o.id, label: o.number, sub: o.client?.name }))} value={d.salesOrderId} onChange={(v) => { setD({ ...d, salesOrderId: v, deliverToSiteId: null }); setSoId(v); }} />}
          </Field>
          {d.salesOrderId
            ? <Field label="Deliver to" hint="The order's site, or our store">
                <Select value={d.deliverToSiteId ?? ''} onChange={(e) => setD({ ...d, deliverToSiteId: e.target.value || null })}
                  options={[{ value: '', label: 'Our store' }, ...(selOrder.data?.site ? [{ value: selOrder.data.site.id, label: `Site: ${selOrder.data.site.name}` }] : [])]} />
              </Field>
            : <Field label="Deliver to site (blank = store)"><Combo options={(sites.data?.data ?? []).map((s) => ({ value: s.id, label: s.name, sub: s.client?.name }))} value={d.deliverToSiteId} onChange={(v) => setD({ ...d, deliverToSiteId: v })} /></Field>}
          <Field label="PO date"><Input type="date" value={d.date} onChange={(e) => setD({ ...d, date: e.target.value })} /></Field>
          <Field label="Expected delivery"><Input type="date" value={d.expectedDate} onChange={(e) => setD({ ...d, expectedDate: e.target.value })} /></Field>
        </div>
        <div className="mt-2 text-xs text-slate-500">Tax: <b>{inter ? 'IGST (inter-state vendor)' : 'CGST + SGST'}</b> · lines with rate 0 take the item's purchase price</div>
      </Card>
      {d.salesOrderId && <QuotedCosts salesOrderId={d.salesOrderId} lines={d.lines} vendorId={d.vendorId}
        onUseRates={(m) => setD({ ...d, lines: d.lines.map((l) => (l.itemId && m.has(l.itemId) ? { ...l, rate: m.get(l.itemId)! } : l)) })}
        onUseVendor={(v) => setD({ ...d, vendorId: v })} />}
      <Card title="Items" actions={hasBalance && !id ? <div className="flex items-center gap-2"><span className="text-xs text-slate-500">Quantities start at 0 — lines left at 0 are not on the PO</span>
          <Button size="sm" onClick={() => setD({ ...d, lines: d.lines.map((l) => (bal(l) != null ? { ...l, qty: bal(l)! } : l)) })}>Fill all balance</Button>
          <Button size="sm" variant="ghost" onClick={() => setD({ ...d, lines: d.lines.map((l) => (bal(l) != null ? { ...l, qty: 0 } : l)) })}>Clear</Button></div> : undefined}>
        {allowed.data?.restricted && <div className="mb-3 rounded-md bg-sky-50 px-3 py-2 text-sm text-sky-800">This PO is against an order — only the order's items and its accessories & consumables can be added, up to the quantity still left to order. Anything else needs a separate PO.</div>}
        <LineItemsEditor lines={d.lines} onChange={(lines) => setD({ ...d, lines })} interState={inter} priceField="purchasePrice" onlyItemIds={allowed.data?.restricted ? allowed.data.itemIds : undefined} limits={limits} />
      </Card>
      <Card title="Terms & notes"><div className="grid gap-3 md:grid-cols-2"><Field label="Terms (blank = default)"><Textarea value={d.terms} onChange={(e) => setD({ ...d, terms: e.target.value })} /></Field><Field label="Notes"><Textarea value={d.notes} onChange={(e) => setD({ ...d, notes: e.target.value })} /></Field></div></Card>
    </div>
  );
}

const PO_ACTIONS: Record<string, { a: string; label: string; perm: string; variant?: any }[]> = {
  DRAFT: [{ a: 'submit', label: 'Submit for approval', perm: 'purchase_orders:edit' }, { a: 'approve', label: 'Approve', perm: 'purchase_orders:approve', variant: 'success' }, { a: 'cancel', label: 'Cancel', perm: 'purchase_orders:edit', variant: 'danger' }],
  PENDING_APPROVAL: [{ a: 'approve', label: 'Approve', perm: 'purchase_orders:approve', variant: 'success' }, { a: 'reject', label: 'Send back', perm: 'purchase_orders:approve' }],
  APPROVED: [{ a: 'send', label: 'Mark sent to vendor', perm: 'purchase_orders:edit', variant: 'primary' }, { a: 'amend', label: 'Send back for changes', perm: 'purchase_orders:approve' }, { a: 'cancel', label: 'Cancel', perm: 'purchase_orders:edit', variant: 'danger' }],
  SENT: [{ a: 'amend', label: 'Send back for changes', perm: 'purchase_orders:approve' }, { a: 'close', label: 'Close', perm: 'purchase_orders:edit' }],
  PARTIALLY_RECEIVED: [{ a: 'close', label: 'Short-close', perm: 'purchase_orders:edit' }],
};

export function PoDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const { can, user } = useAuth();
  const reopen = useAction(() => api(`/purchase-orders/${id}/reopen`, { body: {} }), { success: 'PO reopened', invalidate: [['/purchase-orders']] });
  const { data: po } = useGet<any>(`/purchase-orders/${id}`);
  const [grn, setGrn] = useState<{ vendorInvoiceNo: string; vendorInvoiceDate: string; notes: string; overQtyReason: string; lines: Record<string, { received: number; rejected: number; serialNos: string }> } | null>(null);
  const loc = useLocation();
  const [smallAlert, setSmallAlert] = useState<any>((loc.state as any)?.smallPoAlert ?? null);
  const [ask, setAsk] = useState<{ a: string; label: string; comment: string } | null>(null);
  const act = useAction((a: string) => api(`/purchase-orders/${id}/${a}`, { body: ask && ask.a === a ? { comment: ask.comment } : {} }), { invalidate: [['/purchase-orders']], onSuccess: (r: any) => { toast.success(r.autoApproved && r.status === 'APPROVED' ? 'Approved — under the no-approval limit' : 'Updated'); if (r.smallPoAlert) setSmallAlert(r.smallPoAlert); setAsk(null); } });
  const post = useAction(() => !Object.values(grn!.lines).some((v) => v.received > 0) ? Promise.reject(new Error('Enter the received quantity for at least one item')) : api('/grns', { body: { poId: id, vendorInvoiceNo: grn!.vendorInvoiceNo, vendorInvoiceDate: grn!.vendorInvoiceDate || null, notes: grn!.notes, overQtyReason: grn!.overQtyReason || null,
    lines: Object.entries(grn!.lines).filter(([, v]) => v.received > 0).map(([poItemId, v]) => ({ poItemId, receivedQty: v.received, rejectedQty: v.rejected, serialNos: v.serialNos })) } }),
  { invalidate: [['/purchase-orders'], ['/grns'], ['/items']], onSuccess: (g: any) => { toast.success(g.status === 'PENDING_APPROVAL' ? 'GRN sent to Management for approval — stock moves once approved' : 'GRN posted — stock updated'); nav(`/grns/${g.id}`); } });
  if (!po) return <Spinner />;
  const canReceive = ['APPROVED', 'SENT', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(po.status) && can('grn:create');
  // up to 10% over the PO line comes in directly; more needs Management approval
  const overLines = grn ? po.items.filter((l: any) => { const v = grn.lines[l.id]; return v && l.receivedQty + (v.received - v.rejected) > l.qty * 1.1 + 1e-9; }) : [];
  return (
    <div className="space-y-4">
      <Modal open={!!smallAlert} onClose={() => setSmallAlert(null)} title="Multiple small POs to this vendor today" footer={<Button variant="primary" onClick={() => setSmallAlert(null)}>OK</Button>}>
        {smallAlert && <div className="space-y-2 text-sm">
          <p><b>{smallAlert.count} POs</b> under {inr(smallAlert.limit)} have been made to <b>{smallAlert.vendor}</b> today — together <b>{inr(smallAlert.total)}</b>. Management has been told.</p>
          <ul className="list-disc pl-5">{smallAlert.pos.map((x: any) => <li key={x.id}>{x.number} — {inr(x.total)}</li>)}</ul>
        </div>}
      </Modal>
      <PageHeader log={<RecordLog entity="purchase-orders" id={po.id} createdById={po.createdById} createdAt={po.createdAt} />} back="/purchase-orders" title={<>{po.number} <Status s={po.status} />{po.autoApproved && <span className="ml-2 align-middle text-xs font-normal text-emerald-700">no approval needed (small PO)</span>}</>} subtitle={po.vendor.name}
        actions={<>
          <Button icon={<FileDown className="size-4" />} onClick={() => openPdf(`/purchase-orders/${po.id}/pdf`)}>PDF</Button>
          {po.status === 'DRAFT' && (can('purchase_orders:edit') || po.createdById === user?.id) && <Link to={`/purchase-orders/${po.id}/edit`}><Button>Edit</Button></Link>}
          {!['DRAFT', 'CANCELLED', 'CLOSED'].includes(po.status) && !!user?.permissions.includes('*') && <Link to={`/purchase-orders/${po.id}/edit`}><Button>Edit (Super Admin)</Button></Link>}
          {po.status === 'CLOSED' && (!!user?.permissions.includes('*') || can('purchase_orders:approve')) && <Button loading={reopen.isPending} onClick={() => confirm(`Reopen ${po.number}? It goes back to sent / part-received / received by what has been received, so goods can be received, billed and the PO corrected.`) && reopen.mutate(undefined)}>Reopen</Button>}
          {(PO_ACTIONS[po.status] ?? []).filter((x) => can(x.perm) || (po.status === 'DRAFT' && po.createdById === user?.id && (x.a === 'submit' || x.a === 'cancel'))).map((x) => <Button key={x.a} variant={x.variant} loading={act.isPending} onClick={() => (x.a === 'reject' || x.a === 'amend' ? setAsk({ a: x.a, label: x.label, comment: '' }) : act.mutate(x.a))}>{x.label}</Button>)}
          {canReceive && <Button variant="primary" icon={<PackageCheck className="size-4" />} onClick={() => setGrn({ vendorInvoiceNo: '', vendorInvoiceDate: '', notes: '', overQtyReason: '', lines: Object.fromEntries(po.items.map((l: any) => [l.id, { received: 0, rejected: 0, serialNos: '' }])) })}>Receive goods (GRN)</Button>}
        </>} />
      {po.status === 'DRAFT' && po.returnNote && <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"><b>Sent back for changes</b>{po.createdById === user?.id ? ' — make the changes (Edit), then Submit for approval again' : ` — waiting for the person who made it`}<div className="mt-1 whitespace-pre-wrap">“{po.returnNote}”</div></div>}
      <Modal open={!!ask} onClose={() => setAsk(null)} title={ask?.a === 'amend' ? `Send ${po.number} back for changes` : `Send ${po.number} back`}
        footer={<><Button onClick={() => setAsk(null)}>Cancel</Button><Button variant="primary" disabled={!ask?.comment.trim()} loading={act.isPending} onClick={() => { act.mutate(ask!.a); }}>{ask?.label}</Button></>}>
        {ask && <div className="space-y-2">
          {ask.a === 'amend' && <p className="text-sm text-slate-600">The PO goes back to draft for the person who made it to change rates / items, and then needs approval again. Its number stays. If it was already sent to the vendor, send the vendor the revised PO.</p>}
          <Field label="What should be changed?" required><Textarea rows={3} value={ask.comment} onChange={(e) => setAsk({ ...ask, comment: e.target.value })} placeholder="e.g. new rates from the vendor; items changed at site" /></Field>
        </div>}
      </Modal>
      <Card><KV cols={4} items={[['Date', fmtDate(po.date)], ['Expected', fmtDate(po.expectedDate)], ['Against order', po.salesOrder ? <Link className="text-brand-700" to={`/orders/${po.salesOrder.id}`}>{po.salesOrder.number}</Link> : null], ['Deliver to', po.deliverToSite?.name ?? 'Store'], ['Tax', po.isInterState ? 'IGST' : 'CGST + SGST']]} /></Card>
      {po.salesOrderId && <QuotedCosts salesOrderId={po.salesOrderId} lines={po.items} vendorId={po.vendorId} />}
      <DocLines doc={po} extraCols={[{ label: 'Received', render: (l) => <span className={l.receivedQty >= l.qty ? 'text-emerald-700' : 'text-amber-700'}>{qty(l.receivedQty)}</span> }]} />
      {!!po.grns.length && <Card title="Goods receipts" pad={false}><Table rows={po.grns} to={(g: any) => `/grns/${g.id}`} cols={[{ key: 'number', label: 'GRN' }, { key: 'date', label: 'Date', render: (g: any) => fmtDate(g.date) }, { key: 'status', label: 'Status', render: (g: any) => <Status s={g.status} /> }, { key: 'vendorInvoiceNo', label: 'Vendor invoice', render: (g: any) => g.vendorInvoiceNo ?? '—' }]} />
        {can('vendor_bills:create') && <p className="px-4 py-2 text-xs text-slate-500">Vendor bills are entered against the GRN — open the GRN and use “Enter vendor bill”.</p>}</Card>}
      <Modal open={!!grn} onClose={() => setGrn(null)} title="Goods receipt note" wide
        footer={<><Button onClick={() => setGrn(null)}>Cancel</Button><Button variant="primary" loading={post.isPending} onClick={() => post.mutate(undefined)}>Post GRN</Button></>}>
        {grn && <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Vendor invoice no."><Input value={grn.vendorInvoiceNo} onChange={(e) => setGrn({ ...grn, vendorInvoiceNo: e.target.value })} /></Field>
            <Field label="Vendor invoice date"><Input type="date" value={grn.vendorInvoiceDate} onChange={(e) => setGrn({ ...grn, vendorInvoiceDate: e.target.value })} /></Field>
            <Field label="Notes"><Input value={grn.notes} onChange={(e) => setGrn({ ...grn, notes: e.target.value })} /></Field>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm"><span className="text-xs text-slate-500">Quantities start at 0 — enter only what has arrived</span>
            <Button size="sm" onClick={() => setGrn({ ...grn, lines: Object.fromEntries(po.items.map((l: any) => [l.id, { ...grn.lines[l.id], received: Math.max(0, Math.round((l.qty - l.receivedQty) * 1000) / 1000) }])) })}>Fill all pending</Button>
            <Button size="sm" variant="ghost" onClick={() => setGrn({ ...grn, lines: Object.fromEntries(po.items.map((l: any) => [l.id, { ...grn.lines[l.id], received: 0 }])) })}>Clear</Button></div>
          <table className="tbl">
            <thead><tr><th>Item</th><th>HSN/SAC</th><th className="text-right">Ordered</th><th className="text-right">Received so far</th><th className="text-right">Pending</th><th className="w-24 text-right">Received</th><th className="w-24 text-right">Rejected</th><th>Serial nos.</th></tr></thead>
            <tbody>{po.items.map((l: any) => {
              const v = grn.lines[l.id];
              const set = (p: Partial<typeof v>) => setGrn({ ...grn, lines: { ...grn.lines, [l.id]: { ...v, ...p } } });
              const isOver = overLines.includes(l);
              return <tr key={l.id} className={isOver ? 'bg-amber-50' : ''}><td>{l.description}{isOver && <div className="text-xs text-amber-700">more than 10% over the PO (max {qty(Math.round(l.qty * 1.1 * 1000) / 1000)} in all)</div>}</td><td className="text-sm text-slate-500">{l.hsnSac || '—'}</td>
                <td className="num">{qty(l.qty)} {l.unit}</td><td className="num">{qty(l.receivedQty)}</td><td className="num">{qty(Math.max(0, l.qty - l.receivedQty))}</td>
                <td><Input type="number" min={0} step="any" className="text-right" value={v.received} onChange={(e) => set({ received: Number(e.target.value) })} /></td>
                <td><Input type="number" min={0} step="any" className="text-right" value={v.rejected} onChange={(e) => set({ rejected: Number(e.target.value) })} /></td>
                <td><Input value={v.serialNos} onChange={(e) => set({ serialNos: e.target.value })} /></td></tr>;
            })}</tbody>
          </table>
          {overLines.length > 0 && <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <p><b>{overLines.length} line{overLines.length > 1 ? 's are' : ' is'} more than 10% over the PO.</b> The GRN goes to Management for approval; stock is updated once approved.</p>
            <Field label="Reason for the extra quantity" className="mt-2"><Input value={grn.overQtyReason} onChange={(e) => setGrn({ ...grn, overQtyReason: e.target.value })} placeholder="e.g. vendor sent extra; site needs more" /></Field>
          </div>}
          <p className="text-xs text-slate-500">Accepted qty (received − rejected) is added to stock. Less than the PO is fine; up to 10% more comes in directly.</p>
        </div>}
      </Modal>
      <RecordTeam entityType="PURCHASE_ORDER" entityId={po.id} label={`PO ${po.number} — ${po.vendor.name}`} />
    </div>
  );
}

export function GrnsPage() {
  const [q, setQ] = useListQuery({ page: 1, pageSize: 50 });
  const list = useGet<Page<any>>('/grns', q);
  return (
    <div>
      <PageHeader title="Goods receipt notes" subtitle="Create a GRN from an approved purchase order" />
      <Card pad={false}>
        <div className="flex flex-wrap gap-2 border-b border-slate-100 p-3"><SearchBox value={q.search ?? ''} onChange={(v) => setQ({ ...q, search: v, page: 1 })} />
          <Select className="w-52" value={(q as any).status ?? ''} onChange={(e) => setQ({ ...q, status: e.target.value, page: 1 } as any)} placeholder="All statuses" options={[{ value: 'PENDING_APPROVAL', label: 'Waiting for approval' }, { value: 'POSTED', label: 'Posted' }, { value: 'REJECTED', label: 'Rejected' }]} /></div>
        <Table rows={list.data?.data} exportAs={{ name: 'goods-receipts', path: '/grns', query: q }} to={(r) => `/grns/${r.id}`} cols={[
          { key: 'number', label: 'GRN' }, { key: 'date', label: 'Date', render: (r) => fmtDate(r.date) }, { key: 'vendor', label: 'Vendor', render: (r) => r.vendor?.name },
          { key: 'po', label: 'PO', render: (r) => r.po?.number }, { key: 'vendorInvoiceNo', label: 'Vendor invoice', render: (r) => r.vendorInvoiceNo ?? '—' },
          { key: 'status', label: 'Status', render: (r) => <Status s={r.status} /> },
        ]} />
        {list.data && <Pager page={q.page} pageSize={q.pageSize} total={list.data.total} onPage={(p) => setQ({ ...q, page: p })} />}
      </Card>
    </div>
  );
}

export function GrnDetail() {
  const { id } = useParams();
  const { can } = useAuth();
  const { data: g } = useGet<any>(`/grns/${id}`);
  const [reject, setReject] = useState<string | null>(null);
  const approve = useAction(() => api(`/grns/${id}/approve`, { body: {} }), { success: 'GRN approved — stock updated', invalidate: [['/grns'], ['/purchase-orders'], ['/items']] });
  const doReject = useAction(() => api(`/grns/${id}/reject`, { body: { reason: reject } }), { success: 'GRN rejected', invalidate: [['/grns'], ['/purchase-orders']], onSuccess: () => setReject(null) });
  if (!g) return <Spinner />;
  const poQty = new Map<string, number>((g.po.items ?? []).map((i: any) => [i.id, i.qty]));
  const billedLeft = g.status === 'POSTED';
  return (
    <div className="space-y-4">
      <PageHeader log={<RecordLog entity="grns" id={g.id} createdById={g.receivedById ?? g.createdById} createdAt={g.createdAt} />} back="/grns" title={<>{g.number} <Status s={g.status} /></>} subtitle={g.vendor.name}
        actions={<>
          {g.status === 'PENDING_APPROVAL' && can('grn:approve') && <>
            <Button variant="success" loading={approve.isPending} onClick={() => approve.mutate(undefined)}>Approve</Button>
            <Button variant="danger" onClick={() => setReject('')}>Reject</Button></>}
          {billedLeft && can('vendor_bills:create') && <Link to={`/vendor-bills/new?grnId=${g.id}`}><Button variant="primary">Enter vendor bill</Button></Link>}
        </>} />
      {g.status === 'PENDING_APPROVAL' && <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        <b>Waiting for Management approval</b> — more than 10% over the PO quantity. Stock and the PO's received quantity are updated once approved.{g.overQtyReason && <> Reason given: <i>{g.overQtyReason}</i></>}</div>}
      {g.status === 'REJECTED' && <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">Rejected{g.approvedBy ? ` by ${g.approvedBy}` : ''}{g.rejectReason ? ` — ${g.rejectReason}` : ''}. Nothing was added to stock.</div>}
      <Card><KV cols={4} items={[['Date', fmtDate(g.date)], ['PO', <Link className="text-brand-700" to={`/purchase-orders/${g.po.id}`}>{g.po.number}</Link>], ['Vendor invoice', g.vendorInvoiceNo], ['Invoice date', fmtDate(g.vendorInvoiceDate)], ['Location', g.location], ['Received by', g.receivedBy],
        ...(g.approvedBy && g.status === 'POSTED' ? [['Approved by', `${g.approvedBy} · ${fmtDate(g.approvedAt)}`] as [string, string]] : []), ['Notes', g.notes]]} /></Card>
      <Card title="Items" pad={false}><Table rows={g.items} cols={[
        { key: 'description', label: 'Item' }, { key: 'hsnSac', label: 'HSN/SAC', render: (l: any) => l.hsnSac ?? '—' },
        { key: 'po', label: 'PO qty', num: true, render: (l: any) => qty(poQty.get(l.poItemId) ?? 0) },
        { key: 'receivedQty', label: 'Received', num: true, render: (l: any) => qty(l.receivedQty) },
        { key: 'rejectedQty', label: 'Rejected', num: true, render: (l: any) => qty(l.rejectedQty) }, { key: 'acceptedQty', label: 'Accepted', num: true, render: (l: any) => <b>{qty(l.acceptedQty)}</b> },
        { key: 'serialNos', label: 'Serial nos.', render: (l: any) => l.serialNos ?? '—' },
      ]} /></Card>
      {!!g.bills?.length && <Card title="Vendor bills for this GRN" pad={false}><Table rows={g.bills} to={(b: any) => `/vendor-bills/${b.id}`} cols={[
        { key: 'billNo', label: "Supplier's bill" }, { key: 'number', label: 'Our ref.' }, { key: 'billDate', label: 'Date', render: (b: any) => fmtDate(b.billDate) },
        { key: 'total', label: 'Total', num: true, render: (b: any) => inr(b.total) }, { key: 'status', label: 'Status', render: (b: any) => <Status s={b.status} /> },
      ]} /></Card>}
      <Modal open={reject !== null} onClose={() => setReject(null)} title="Reject GRN" footer={<><Button onClick={() => setReject(null)}>Back</Button><Button variant="danger" disabled={(reject ?? '').trim().length < 3} loading={doReject.isPending} onClick={() => doReject.mutate(undefined)}>Reject</Button></>}>
        <Field label="Reason"><Input value={reject ?? ''} onChange={(e) => setReject(e.target.value)} placeholder="e.g. return the extra quantity to the vendor" /></Field>
      </Modal>
    </div>
  );
}

type QuotedCost = { itemId: string; description: string; rate: number; vendorId: string | null; vendor: string | null; quoteId: string; quote: string; fromOrderQuote: boolean };
/** Purchase rates and vendors from the Design & Estimation quotation of this order — for the person raising / approving the PO. */
function QuotedCosts({ salesOrderId, lines, vendorId, onUseRates, onUseVendor }: { salesOrderId: string; lines: { itemId?: string | null; rate: number }[]; vendorId: string | null;
  onUseRates?: (m: Map<string, number>) => void; onUseVendor?: (vendorId: string) => void }) {
  const q = useGet<QuotedCost[]>('/purchase-orders/quoted-costs', { salesOrderId });
  const onPo = new Set(lines.map((l) => l.itemId).filter(Boolean));
  const rows = (q.data ?? []).filter((x) => onPo.has(x.itemId));
  if (!rows.length) return null;
  const rateOf = new Map(lines.filter((l) => l.itemId).map((l) => [l.itemId!, Number(l.rate)]));
  const vendorsQuoted = [...new Set(rows.map((x) => x.vendorId).filter(Boolean))] as string[];
  return (
    <Card pad={false} title={<span>Rates from the quotation <span className="ml-1 text-xs font-normal text-slate-500">who quoted what (Design &amp; Estimation)</span></span>}
      actions={onUseRates && <div className="flex gap-2">
        {onUseVendor && vendorsQuoted.length === 1 && vendorsQuoted[0] !== vendorId && <Button size="sm" onClick={() => onUseVendor(vendorsQuoted[0])}>Use this vendor</Button>}
        <Button size="sm" onClick={() => onUseRates(new Map(rows.map((x) => [x.itemId, x.rate])))}>Use these rates</Button></div>}>
      <table className="tbl text-sm"><thead><tr><th>Item</th><th>Vendor (quoted)</th><th className="text-right">Quoted rate</th><th className="text-right">PO rate</th><th>Quotation</th></tr></thead>
        <tbody>{rows.map((x) => { const pr = rateOf.get(x.itemId) ?? 0; return <tr key={x.itemId}>
          <td className="max-w-sm">{x.description}</td>
          <td className={x.vendorId && vendorId && x.vendorId !== vendorId ? 'text-amber-700' : ''}>{x.vendor ?? '—'}{x.vendorId && vendorId && x.vendorId !== vendorId && <div className="text-[11px]">not this PO's vendor</div>}</td>
          <td className="num">{inr(x.rate)}</td>
          <td className={'num ' + (pr > x.rate + 0.005 ? 'text-red-600' : '')}>{pr ? inr(pr) : '—'}{pr > x.rate + 0.005 && <div className="text-[11px]">above the quote</div>}</td>
          <td><Link className="text-brand-700 hover:underline" to={`/quotations/${x.quoteId}`}>{x.quote}</Link>{!x.fromOrderQuote && <span className="ml-1 text-[11px] text-slate-400">(same site)</span>}</td>
        </tr>; })}</tbody></table>
    </Card>
  );
}
