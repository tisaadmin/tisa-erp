import { OwnDescription } from '../components/PrintDescription';
import { RecordLog } from '../components/RecordLog';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { FileDown, Mail, Plus, Upload } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { emptyLine, LineItemsEditor, type Line } from '../components/LineItems';
import { RequisitionBanner, useRequisition } from '../components/FromRequisition';
import { Badge, Button, Card, cx, Field, Input, KV, Modal, PageHeader, Pager, SearchBox, Select, Spinner, Stat, Status, Table, Tabs, Textarea } from '../components/ui';
import { api, openPdf } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, inr, inrShort, label, money, toInputDate } from '../lib/format';
import { useAction, useGet, useItems, type Page, useListQuery, useSessionState } from '../lib/hooks';
import { DocLines, PartyPicker, useCompanyState } from './Sales';
import { DateFilter } from '../components/DateFilter';

export function InvoicesPage() {
  const [q, setQ] = useListQuery({ page: 1, pageSize: 50 });
  const { can } = useAuth();
  const list = useGet<Page<any>>('/invoices', q);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<{ mode: string; date: string; reference: string; notes: string } | null>(null);
  const open = (list.data?.data ?? []).filter((r) => ['ISSUED', 'PARTIALLY_PAID'].includes(r.status));
  const selBal = open.filter((r) => sel.has(r.id)).reduce((a, r) => a + (r.total - r.amountPaid), 0);
  const markPaid = useAction(() => api('/invoices/mark-paid', { body: { ids: [...sel], ...bulk, date: bulk!.date || undefined } }),
    { success: 'Marked received', invalidate: [['/invoices'], ['/payments'], ['/receivables']], onSuccess: () => { setBulk(null); setSel(new Set()); } });
  const canPay = can('payments:create');
  const toggle = (id: string, on: boolean) => { const x = new Set(sel); if (on) x.add(id); else x.delete(id); setSel(x); };
  return (
    <div>
      <PageHeader title="Invoices & running bills" subtitle="Running (RA) bills are raised from an order form's milestone schedule — open the order and click “Running bill”."
        actions={can('invoices:create') && <>
          <Link to="/invoices/import-ra"><Button icon={<Upload className="size-4" />}>RA bill from client sheet</Button></Link>
          <Link to="/invoices/new"><Button variant="primary" icon={<Plus className="size-4" />}>Service / AMC / one-off invoice</Button></Link>
        </>} />
      <Card pad={false}>
        <div className="flex flex-wrap gap-2 border-b border-slate-100 p-3">
          <SearchBox value={q.search ?? ''} onChange={(v) => setQ({ ...q, search: v, page: 1 })} />
          <Select className="w-40" value={q.type ?? ''} onChange={(e) => setQ({ ...q, type: e.target.value, page: 1 })} placeholder="All types" options={['TAX_INVOICE', 'RUNNING_BILL', 'SERVICE', 'AMC', 'PROFORMA']} />
          <Select className="w-40" value={q.status ?? ''} onChange={(e) => setQ({ ...q, status: e.target.value, page: 1 })} placeholder="All statuses" options={['DRAFT', 'ISSUED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED']} />
          <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={q.overdue === '1'} onChange={(e) => setQ({ ...q, overdue: e.target.checked ? '1' : '', page: 1 })} /> Overdue only</label>
          {canPay && !!open.length && <button className="ml-auto text-sm text-brand-700 underline" onClick={() => setSel(new Set(open.map((r) => r.id)))}>Select all unpaid on this page</button>}
        </div>
        {sel.size > 0 && (
          <div className="flex flex-wrap items-center gap-3 border-b border-brand-100 bg-brand-50 px-3 py-2 text-sm">
            <span><b>{sel.size}</b> selected · balance {inr(selBal)}</span>
            <Button size="sm" variant="primary" onClick={() => setBulk({ mode: 'NEFT', date: '', reference: '', notes: '' })}>Mark as received</Button>
            <button className="text-brand-700 underline" onClick={() => setSel(new Set())}>Clear</button>
          </div>
        )}
        <Table rows={list.data?.data} exportAs={{ name: 'invoices', path: '/invoices', query: q }} to={(r) => `/invoices/${r.id}`} cols={[
          ...(canPay ? [{ key: 'sel', label: '', render: (r: any) => ['ISSUED', 'PARTIALLY_PAID'].includes(r.status) ? <span onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(r.id)} onChange={(e) => toggle(r.id, e.target.checked)} /></span> : null }] : []),
          { key: 'number', label: 'Number' }, { key: 'date', label: 'Date', render: (r) => fmtDate(r.date) },
          { key: 'type', label: 'Type', render: (r) => r.raBillNo ? <Badge t="blue">RA-{r.raBillNo}</Badge> : label(r.type) },
          { key: 'client', label: 'Client / site', render: (r) => <>{r.client?.name}<div className="text-xs text-slate-400">{r.site?.name}{r.order && ` · ${r.order.number}`}</div></> },
          { key: 'total', label: 'Total', num: true, render: (r) => money(r.total, r.currency) },
          { key: 'balance', label: 'Balance', num: true, render: (r) => ['ISSUED', 'PARTIALLY_PAID'].includes(r.status) ? money(r.total - r.amountPaid, r.currency) : '—' },
          { key: 'due', label: 'Due', render: (r) => <span className={['ISSUED', 'PARTIALLY_PAID'].includes(r.status) && r.dueDate && new Date(r.dueDate) < new Date() ? 'font-medium text-red-600' : ''}>{fmtDate(r.dueDate)}</span> },
          { key: 'status', label: 'Status', render: (r) => <Status s={r.status} /> },
        ]} />
        {list.data && <Pager page={q.page} pageSize={q.pageSize} total={list.data.total} onPage={(p) => { setQ({ ...q, page: p }); setSel(new Set()); }} />}
      </Card>
      <Modal open={!!bulk} onClose={() => setBulk(null)} title={`Mark ${sel.size} invoice${sel.size === 1 ? '' : 's'} as received`}
        footer={<><Button onClick={() => setBulk(null)}>Cancel</Button><Button variant="primary" loading={markPaid.isPending} onClick={() => markPaid.mutate(undefined)}>Mark received ({inr(selBal)})</Button></>}>
        {bulk && <div className="grid gap-3 sm:grid-cols-2">
          <p className="text-sm text-slate-600 sm:col-span-2">Records a receipt for each invoice's full balance. Use this for bills already paid (e.g. before the ERP); for a receipt with TDS, open the invoice.</p>
          <Field label="Mode"><Select value={bulk.mode} onChange={(e) => setBulk({ ...bulk, mode: e.target.value })} options={['NEFT', 'RTGS', 'IMPS', 'CHEQUE', 'UPI', 'CASH']} /></Field>
          <Field label="Date received" hint="Blank = today"><Input type="date" value={bulk.date} onChange={(e) => setBulk({ ...bulk, date: e.target.value })} /></Field>
          <Field label="UTR / cheque no. (optional)"><Input value={bulk.reference} onChange={(e) => setBulk({ ...bulk, reference: e.target.value })} /></Field>
          <Field label="Note (optional)"><Input value={bulk.notes} onChange={(e) => setBulk({ ...bulk, notes: e.target.value })} placeholder="e.g. Received before ERP go-live" /></Field>
        </div>}
      </Modal>
    </div>
  );
}

export function InvoiceEditor() {
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const companyState = useCompanyState();
  const requisitionId = sp.get('requisitionId');
  const rq = useRequisition(requisitionId);
  const [d, setD] = useState({ type: 'SERVICE', clientId: null as string | null, siteId: null as string | null, stateCode: null as string | null | undefined, date: toInputDate(new Date()), dueDate: '', notes: '', lines: [emptyLine()] as Line[] });
  useEffect(() => {
    if (!rq.ready || !rq.req) return;
    const lines = rq.lines('salePrice').map((l) => ({ ...l, balanceQty: l.qty, qty: 0 }) as Line);
    setD((x) => ({ ...x, clientId: rq.req!.clientId, siteId: rq.req!.siteId, notes: x.notes || `Against requisition ${rq.req!.number}`, lines: lines.length ? lines : x.lines }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rq.ready]);
  const inter = !!d.stateCode && d.stateCode !== companyState;
  const itemsQ = useItems();
  const serviceIds = useMemo(() => (itemsQ.data?.data ?? []).filter((i) => i.type === 'SERVICE').map((i) => i.id), [itemsQ.data]);
  const save = useAction(() => {
    const lines = d.lines.filter((l) => !((l as Line & { balanceQty?: number }).balanceQty != null && Number(l.qty) === 0));
    return lines.length ? api('/invoices', { body: { ...d, lines, dueDate: d.dueDate || null, requisitionId } }) : Promise.reject(new Error('Enter a quantity for at least one item'));
  }, { success: 'Draft invoice created', invalidate: [['/invoices']], onSuccess: (i: any) => nav(`/invoices/${i.id}`) });
  if (rq.loading) return <Spinner />;
  return (
    <div className="space-y-4">
      <RequisitionBanner req={rq.req} />
      <PageHeader back="/invoices" title="New invoice" actions={<Button variant="primary" loading={save.isPending} onClick={() => save.mutate(undefined)}>Save draft</Button>} />
      <Card>
        <div className="grid gap-3 md:grid-cols-5">
          <Field label="Type"><Select value={d.type} onChange={(e) => setD({ ...d, type: e.target.value })} options={[{ value: 'SERVICE', label: 'Service visit' }, { value: 'INSTALLATION', label: 'Installation charges' }, { value: 'AMC', label: 'AMC' }, { value: 'PROFORMA', label: 'Proforma (services)' }]} /></Field>
          <PartyPicker clientId={d.clientId} siteId={d.siteId} lockClient={!!rq.req?.clientId} lockSite={!!rq.req?.siteId} lockedFrom={rq.req ? `requisition ${rq.req.number}` : undefined} onChange={(v) => setD((x) => ({ ...x, ...v, stateCode: v.stateCode ?? x.stateCode }))} />
          <Field label="Invoice date"><Input type="date" value={d.date} onChange={(e) => setD({ ...d, date: e.target.value })} /></Field>
          <Field label="Due date (blank = credit days)"><Input type="date" value={d.dueDate} onChange={(e) => setD({ ...d, dueDate: e.target.value })} /></Field>
        </div>
      </Card>
      <div className="rounded-md bg-sky-50 px-4 py-2 text-sm text-sky-800">Without a sales order, only <b>services</b> can be invoiced — service visits, installation charges, AMC (service items, or a SAC code 99…). Material is billed from its sales order: open the order → <b>Running bill</b>.</div>
      <Card title="Items" actions={d.lines.some((l) => (l as Line & { balanceQty?: number }).balanceQty != null) ? <div className="flex items-center gap-2"><span className="text-xs text-slate-500">Quantities start at 0 — lines left at 0 are not billed</span>
        <Button size="sm" onClick={() => setD({ ...d, lines: d.lines.map((l) => { const b = (l as Line & { balanceQty?: number }).balanceQty; return b != null ? { ...l, qty: b } : l; }) })}>Fill all</Button></div> : undefined}><LineItemsEditor lines={d.lines} onChange={(lines) => setD({ ...d, lines })} interState={inter} ownDescription onlyItemIds={serviceIds} /></Card>
      <Card title="Notes"><Textarea value={d.notes} onChange={(e) => setD({ ...d, notes: e.target.value })} /></Card>
    </div>
  );
}

export function InvoiceDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const { can, user } = useAuth();
  const { data: inv } = useGet<any>(`/invoices/${id}`);
  const [pay, setPay] = useState<{ amount: number; tdsAmount: number; mode: string; reference: string; date: string } | null>(null);
  const [mail, setMail] = useState<{ to: string; message: string } | null>(null);
  const [cancel, setCancel] = useState<string | null>(null);
  const issue = useAction(() => api(`/invoices/${id}/issue`, { body: {} }), { success: 'Invoice issued', invalidate: [['/invoices'], ['/orders']] });
  const del = useAction(() => api(`/invoices/${id}`, { method: 'DELETE' }), { success: 'Draft deleted', invalidate: [['/invoices'], ['/orders']], onSuccess: () => nav('/invoices') });
  const doCancel = useAction(() => api(`/invoices/${id}/cancel`, { body: { reason: cancel } }), { success: 'Invoice cancelled', invalidate: [['/invoices'], ['/orders']], onSuccess: () => setCancel(null) });
  const doPay = useAction(() => api(`/invoices/${id}/payments`, { body: pay }), { success: 'Payment recorded', invalidate: [['/invoices'], ['/payments'], ['/receivables']], onSuccess: () => setPay(null) });
  const doMail = useAction(() => api(`/invoices/${id}/email`, { body: { to: mail!.to.split(/[,;\s]+/).filter(Boolean), message: mail!.message } }), { success: 'Email sent', onSuccess: () => setMail(null) });
  if (!inv) return <Spinner />;
  const balance = Math.round((inv.total - inv.amountPaid) * 100) / 100;
  return (
    <div className="space-y-4">
      <PageHeader log={<RecordLog entity="invoices" id={inv.id} createdById={inv.createdById} createdAt={inv.createdAt} />} back="/invoices" title={<>{inv.number} <Status s={inv.status} /></>}
        subtitle={<>{label(inv.type)}{inv.raBillNo && ` · RA-${inv.raBillNo}`} · {inv.client.name}{inv.order && <> · <Link className="text-brand-700" to={`/orders/${inv.order.id}`}>{inv.order.number}</Link></>}</>}
        actions={<>
          <Button icon={<FileDown className="size-4" />} onClick={() => openPdf(`/invoices/${inv.id}/pdf`)}>PDF</Button>
          {inv.status !== 'DRAFT' && <Button icon={<Mail className="size-4" />} onClick={() => setMail({ to: inv.client.email ?? '', message: '' })}>Email</Button>}
          {inv.status === 'DRAFT' && inv.type === 'RUNNING_BILL' && inv.orderId && can('invoices:create') && <EditRaQuantities inv={inv} />}
          {inv.status === 'DRAFT' && can('invoices:edit') && <Button variant="danger" loading={del.isPending} onClick={() => confirm('Delete this draft?') && del.mutate(undefined)}>Delete draft</Button>}
          {inv.status === 'DRAFT' && can('invoices:create') && <Button variant="primary" loading={issue.isPending} onClick={() => issue.mutate(undefined)}>Issue invoice</Button>}
          {['ISSUED', 'PARTIALLY_PAID'].includes(inv.status) && can('payments:create') && <Button variant="success" onClick={() => setPay({ amount: balance, tdsAmount: 0, mode: 'NEFT', reference: '', date: toInputDate(new Date()) })}>Record payment</Button>}
          {inv.status === 'ISSUED' && !inv.amountPaid && inv.type === 'RUNNING_BILL' && inv.orderId && !!user?.permissions.includes('*') && <RemakeBill inv={inv} />}
          {inv.status === 'ISSUED' && !inv.amountPaid && can('invoices:cancel') && <Button variant="danger" onClick={() => setCancel('')}>Cancel</Button>}
        </>} />
      {inv.status === 'DRAFT' && <div className="rounded-md bg-amber-50 px-4 py-2 text-sm text-amber-800">Draft — the GST invoice number is assigned when you issue it, so numbering stays consecutive.</div>}
      {inv.currency !== 'INR' && <ExchangeRate inv={inv} editable={inv.status !== 'CANCELLED' && can('invoices:create')} />}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Details" className="lg:col-span-2"><KV cols={3} items={[['Date', inv.status === 'DRAFT' && can('invoices:create') ? <DraftDate inv={inv} /> : fmtDate(inv.date)], ['Due', fmtDate(inv.dueDate)], ['Place of supply', inv.placeOfSupply], ['Tax', inv.isInterState ? 'IGST' : 'CGST + SGST'], ['Billing GSTIN', inv.billingGstin], ['Site', inv.site?.name], ['Client PO', inv.order?.clientPoNo]]} /></Card>
        <Card title="Payment"><KV cols={2} items={[['Total', money(inv.total, inv.currency)], ['Received', money(inv.amountPaid, inv.currency)], ['Balance', <span className={balance > 0 ? 'text-red-600' : 'text-emerald-700'}>{money(balance, inv.currency)}</span>]]} /></Card>
      </div>
      <DocLines doc={inv} editLine={inv.status === 'DRAFT' && can('invoices:create') ? { desc: (l) => <DraftLineText invoiceId={inv.id} line={l} />, hsn: (l) => <DraftLineHsn invoiceId={inv.id} line={l} /> } : undefined} />
      {inv.status === 'DRAFT' && can('invoices:create') && <p className="-mt-2 text-xs text-slate-500">While the bill is a draft you can change each line's HSN and write your own description to print instead of the item.</p>}
      {!!inv.payments.length && <Card title="Receipts" pad={false}><Table rows={inv.payments} cols={[{ key: 'number', label: 'Receipt' }, { key: 'date', label: 'Date', render: (p: any) => fmtDate(p.date) }, { key: 'mode', label: 'Mode' }, { key: 'reference', label: 'Reference', render: (p: any) => p.reference ?? '—' }, { key: 'tdsAmount', label: 'TDS', num: true, render: (p: any) => inr(p.tdsAmount) }, { key: 'amount', label: 'Amount', num: true, render: (p: any) => inr(p.amount) }]} /></Card>}
      {inv.notes && <Card title="Notes"><p className="text-sm whitespace-pre-line">{inv.notes}</p></Card>}

      <Modal open={!!pay} onClose={() => setPay(null)} title="Record payment" footer={<><Button onClick={() => setPay(null)}>Cancel</Button><Button variant="primary" loading={doPay.isPending} onClick={() => doPay.mutate(undefined)}>Save</Button></>}>
        {pay && <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Amount received"><Input type="number" step="any" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: Number(e.target.value) })} /></Field>
          <Field label="TDS deducted"><Input type="number" step="any" value={pay.tdsAmount} onChange={(e) => setPay({ ...pay, tdsAmount: Number(e.target.value) })} /></Field>
          <Field label="Mode"><Select value={pay.mode} onChange={(e) => setPay({ ...pay, mode: e.target.value })} options={['NEFT', 'RTGS', 'IMPS', 'CHEQUE', 'UPI', 'CASH']} /></Field>
          <Field label="Date"><Input type="date" value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} /></Field>
          <Field label="UTR / cheque no." className="sm:col-span-2"><Input value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} /></Field>
          <p className="text-xs text-slate-500 sm:col-span-2">Balance {inr(balance)}. Amount + TDS settles the invoice.</p>
        </div>}
      </Modal>
      <Modal open={!!mail} onClose={() => setMail(null)} title="Email invoice" footer={<><Button onClick={() => setMail(null)}>Cancel</Button><Button variant="primary" loading={doMail.isPending} onClick={() => doMail.mutate(undefined)}>Send</Button></>}>
        {mail && <div className="space-y-3"><Field label="To (comma separated)"><Input value={mail.to} onChange={(e) => setMail({ ...mail, to: e.target.value })} /></Field><Field label="Message"><Textarea value={mail.message} onChange={(e) => setMail({ ...mail, message: e.target.value })} /></Field></div>}
      </Modal>
      <Modal open={cancel !== null} onClose={() => setCancel(null)} title="Cancel invoice" footer={<><Button onClick={() => setCancel(null)}>Back</Button><Button variant="danger" disabled={(cancel ?? '').length < 3} loading={doCancel.isPending} onClick={() => doCancel.mutate(undefined)}>Cancel invoice</Button></>}>
        <Field label="Reason"><Input value={cancel ?? ''} onChange={(e) => setCancel(e.target.value)} /></Field>
      </Modal>
    </div>
  );
}

/** Export bill in a foreign currency: the INR exchange rate for the books (needed before issuing). */
function ExchangeRate({ inv, editable }: { inv: any; editable: boolean }) {
  const [v, setV] = useState(inv.exchangeRate != null ? String(inv.exchangeRate) : '');
  const save = useAction(() => api(`/invoices/${inv.id}/exchange-rate`, { method: 'PATCH', body: { exchangeRate: Number(v) } }), { success: 'Exchange rate saved', invalidate: [['/invoices']] });
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-sky-200 bg-sky-50 px-4 py-2 text-sm text-sky-900">
      <span><b>Export in {inv.currency}</b> — supply under LUT without IGST (printed on the invoice).</span>
      <span className="ml-auto flex items-center gap-2">₹ per {inv.currency}
        <Input className="w-28 text-right" type="number" min={0} step="any" disabled={!editable} value={v} onChange={(e) => setV(e.target.value)} />
        {editable && <Button size="sm" disabled={!(Number(v) > 0) || Number(v) === Number(inv.exchangeRate)} loading={save.isPending} onClick={() => save.mutate(undefined)}>Save</Button>}
        {Number(inv.exchangeRate) > 0 && <span className="text-xs text-sky-700">= {inr(inv.total * Number(inv.exchangeRate))}</span>}
      </span>
      {inv.status === 'DRAFT' && !inv.exchangeRate && <div className="w-full text-xs text-amber-800">Enter the exchange rate before issuing.</div>}
    </div>
  );
}

export function ReceivablesPage() {
  const [tab, setTab] = useState<'ageing' | 'receipts'>('ageing');
  const [range, setRange] = useSessionState<{ from?: string; to?: string; dateMode?: string }>('list:/receivables:dates', {});
  const r = useGet<{ buckets: Record<string, number>; clients: { clientId: string; name: string; outstanding: number; overdue: number }[] }>('/receivables', { from: range.from, to: range.to });
  const pays = useGet<Page<any>>(tab === 'receipts' ? '/payments' : null, { pageSize: 200, from: range.from, to: range.to });
  return (
    <div>
      <PageHeader title="Receivables" />
      {r.data && <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Not yet due" value={inrShort(r.data.buckets.current)} />
        <Stat label="1–30 days overdue" value={inrShort(r.data.buckets.d0_30)} accent={r.data.buckets.d0_30 ? 'amber' : undefined} />
        <Stat label="31–60 days" value={inrShort(r.data.buckets.d31_60)} accent={r.data.buckets.d31_60 ? 'amber' : undefined} />
        <Stat label="61–90 days" value={inrShort(r.data.buckets.d61_90)} accent={r.data.buckets.d61_90 ? 'red' : undefined} />
        <Stat label="90+ days" value={inrShort(r.data.buckets.d90p)} accent={r.data.buckets.d90p ? 'red' : undefined} />
      </div>}
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'ageing', label: 'Outstanding by client' }, { value: 'receipts', label: 'Receipts' }]} />
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 p-3"><span className="text-sm text-slate-500">{tab === 'ageing' ? 'Invoice date' : 'Receipt date'}</span><DateFilter value={range} onChange={setRange} />
          {(range.from || range.to) && tab === 'ageing' && <span className="text-xs text-slate-500">Outstanding of invoices dated in this period</span>}</div>
        {tab === 'ageing' ? (
          <Table rows={r.data?.clients.map((c) => ({ ...c, id: c.clientId }))} exportAs={{ name: 'receivables' }} to={(c) => `/clients/${c.id}`} empty="No outstanding invoices" cols={[
            { key: 'name', label: 'Client' }, { key: 'outstanding', label: 'Outstanding', num: true, render: (c) => inr(c.outstanding) },
            { key: 'overdue', label: 'Overdue', num: true, render: (c) => <span className={c.overdue ? 'text-red-600' : ''}>{inr(c.overdue)}</span> },
          ]} />
        ) : (
          <Table rows={pays.data?.data} exportAs={{ name: 'receipts', path: '/payments', query: { from: range.from, to: range.to } }} to={(p) => `/invoices/${p.invoiceId}`} cols={[
            { key: 'number', label: 'Receipt' }, { key: 'date', label: 'Date', render: (p) => fmtDate(p.date) }, { key: 'client', label: 'Client', render: (p) => p.invoice?.client?.name },
            { key: 'invoice', label: 'Invoice', render: (p) => p.invoice?.number }, { key: 'mode', label: 'Mode' }, { key: 'amount', label: 'Amount', num: true, render: (p) => inr(p.amount) },
          ]} />
        )}
      </Card>
    </div>
  );
}

/** Draft invoice / RA bill: own description per line (printed instead of the item when chosen) — saved as you leave the box. */
function DraftLineText({ invoiceId, line }: { invoiceId: string; line: any }) {
  const [v, setV] = useState({ altDescription: line.altDescription ?? '', useAltDescription: !!line.useAltDescription });
  const qc = useQueryClient();
  const save = async (next: typeof v) => {
    if (next.altDescription === (line.altDescription ?? '') && next.useAltDescription === !!line.useAltDescription) return;
    try { await api(`/invoices/${invoiceId}/items/${line.id}`, { method: 'PATCH', body: next }); await qc.invalidateQueries({ queryKey: [`/invoices/${invoiceId}`] }); }
    catch (e) { toast.error((e as Error).message); }
  };
  return <div onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) save(v); }}>
    <OwnDescription alt={v.altDescription} use={v.useAltDescription} onChange={(x) => { setV(x); if (x.useAltDescription !== v.useAltDescription) save(x); }} />
  </div>;
}
function DraftLineHsn({ invoiceId, line }: { invoiceId: string; line: any }) {
  const [v, setV] = useState(line.hsnSac ?? '');
  const qc = useQueryClient();
  return <input className="input w-24 py-1 text-sm" aria-label="HSN/SAC" value={v} onChange={(e) => setV(e.target.value)} onBlur={async () => {
    if (v === (line.hsnSac ?? '')) return;
    try { await api(`/invoices/${invoiceId}/items/${line.id}`, { method: 'PATCH', body: { hsnSac: v || null, altDescription: line.altDescription, useAltDescription: line.useAltDescription } }); await qc.invalidateQueries({ queryKey: [`/invoices/${invoiceId}`] }); }
    catch (e) { toast.error((e as Error).message); }
  }} />;
}

/** Draft RA bill (also one from an uploaded RA sheet): change the quantity billed per line and stage, or add lines still billable. */
function EditRaQuantities({ inv }: { inv: any }) {
  const [open, setOpen] = useState(false);
  type BL = { orderItemId: string; description: string; unit: string; rate: number; stages: { stage: string; percent: number; billedQty: number; billableQty: number; rate?: number }[] };
  const billing = useGet<{ lines: BL[] }>(open ? `/orders/${inv.orderId}/billing` : null);
  const onBill = useMemo(() => { const m = new Map<string, number>(); for (const l of inv.items) if (l.orderItemId && l.milestone) { const k = `${l.orderItemId}|${l.milestone}`; m.set(k, Math.round(((m.get(k) ?? 0) + Number(l.qty)) * 1000) / 1000); } return m; }, [inv.items]);
  const [q, setQ] = useState<Record<string, number>>({});
  const { user } = useAuth();
  const sa = !!user?.permissions.includes('*');
  const [rt, setRt] = useState<Record<string, number>>({});
  const rateOnBill = useMemo(() => {
    // a line split into old / revised rate on this bill has two rates — it is re-priced from the order, not given one rate
    const m = new Map<string, number[]>();
    for (const l of inv.items) if (l.orderItemId && l.milestone) { const k = `${l.orderItemId}|${l.milestone}`; m.set(k, [...(m.get(k) ?? []), Number(l.rate)]); }
    return new Map([...m].filter(([, v]) => v.length === 1).map(([k, v]) => [k, v[0]]));
  }, [inv.items]);
  const rows = useMemo(() => (billing.data?.lines ?? []).flatMap((l) => l.stages.filter((s) => s.percent > 0).map((s) => {
    const k = `${l.orderItemId}|${s.stage}`;
    const cur = onBill.get(k) ?? 0;
    // the draft itself counts as billed on the order: what it holds can be billed again here
    return { k, l, s, cur, max: Math.round((s.billableQty + cur) * 1000) / 1000 };
  })).filter((r) => r.cur > 0 || r.max > 0), [billing.data, onBill]);
  const val = (k: string, cur: number) => (q[k] ?? cur);
  const save = useAction(() => api(`/invoices/${inv.id}/lines`, { method: 'PUT', body: { lines: rows.map((r) => ({ orderItemId: r.l.orderItemId, stage: r.s.stage, qty: val(r.k, r.cur), ...(sa && (rt[r.k] ?? rateOnBill.get(r.k)) != null ? { rate: rt[r.k] ?? rateOnBill.get(r.k) } : {}) })).filter((x) => x.qty > 0) } }),
    { success: 'Quantities updated', invalidate: [['/invoices'], ['/orders']], onSuccess: () => { setOpen(false); setQ({}); setRt({}); } });
  const over = rows.filter((r) => val(r.k, r.cur) > r.max + 1e-9);
  return <>
    <Button onClick={() => setOpen(true)}>Edit quantities</Button>
    <Modal open={open} onClose={() => setOpen(false)} title="Edit quantities on this draft RA bill" wide
      footer={<><Button onClick={() => setOpen(false)}>Cancel</Button><Button variant="primary" disabled={over.length > 0} loading={save.isPending} onClick={() => save.mutate(undefined)}>Save</Button></>}>
      {!billing.data ? <Spinner /> : <>
        <p className="mb-2 text-sm text-slate-600">Change a quantity, set 0 to take a line off the bill, or enter a quantity on a line not on it yet. The most you can bill is what the order still has left at that stage.</p>
        <div className="max-h-[60vh] overflow-y-auto"><table className="tbl text-sm">
          <thead><tr><th>Line</th><th>Stage</th><th className="text-right">Billed elsewhere</th><th className="text-right">Max</th><th className="w-32 text-right">On this bill</th>{sa && <th className="w-32 text-right">Rate (this bill)</th>}</tr></thead>
          <tbody>{rows.map((r) => <tr key={r.k} className={r.cur > 0 ? '' : 'text-slate-500'}>
            <td className="max-w-md">{r.l.description}</td><td>{label(r.s.stage)} {r.s.percent}%</td>
            <td className="num">{Math.round((r.s.billedQty - r.cur) * 1000) / 1000}</td><td className="num">{r.max} {r.l.unit}</td>
            <td><Input type="number" min={0} step="any" className={cx('py-1 text-right', val(r.k, r.cur) > r.max + 1e-9 && 'border-red-400')} value={val(r.k, r.cur)} onChange={(e) => setQ({ ...q, [r.k]: Number(e.target.value) })} /></td>
            {sa && <td><Input type="number" min={0} step="any" className="py-1 text-right" value={rt[r.k] ?? rateOnBill.get(r.k) ?? r.s.rate ?? r.l.rate} onChange={(e) => setRt({ ...rt, [r.k]: Number(e.target.value) })} /></td>}
          </tr>)}</tbody>
        </table></div>
        {over.length > 0 && <p className="mt-2 text-sm text-red-600">{over.length} line(s) are more than the order has left to bill.</p>}
      </>}
    </Modal>
  </>;
}

/** Draft: the bill date can be changed (e.g. an RA bill uploaded today that belongs to an earlier date). */
function DraftDate({ inv }: { inv: any }) {
  const [v, setV] = useState(toInputDate(new Date(inv.date)));
  const save = useAction((date: string) => api(`/invoices/${inv.id}/date`, { method: 'PATCH', body: { date } }), { success: 'Bill date changed', invalidate: [['/invoices']] });
  return <Input type="date" className="w-40 py-1" value={v} onChange={(e) => { setV(e.target.value); if (e.target.value) save.mutate(e.target.value); }} />;
}

/** Super Admin: cancel this issued (unpaid) RA bill and make it again as a draft — same quantities, the order's current rates. */
function RemakeBill({ inv }: { inv: any }) {
  const nav = useNavigate();
  const [reason, setReason] = useState<string | null>(null);
  const go = useAction(() => api<{ draftId: string }>(`/invoices/${inv.id}/remake`, { body: { reason } }),
    { success: 'Cancelled and made again as a draft at the current rates', invalidate: [['/invoices'], ['/orders']], onSuccess: (r) => { setReason(null); nav(`/invoices/${r.draftId}`); } });
  return <>
    <Button onClick={() => setReason('Rates revised')}>Remake at current rates</Button>
    <Modal open={reason !== null} onClose={() => setReason(null)} title={`Remake ${inv.number} at the current rates`}
      footer={<><Button onClick={() => setReason(null)}>Back</Button><Button variant="primary" disabled={(reason ?? '').trim().length < 3} loading={go.isPending} onClick={() => go.mutate(undefined)}>Cancel & remake</Button></>}>
      <p className="mb-3 text-sm text-slate-600">{inv.number} is cancelled and a draft RA bill is made with the same quantities at the order's current rates. Issue the draft to give it its invoice number; it keeps RA-{inv.raBillNo ?? '?'}.</p>
      <Field label="Reason"><Input value={reason ?? ''} onChange={(e) => setReason(e.target.value)} /></Field>
    </Modal>
  </>;
}
