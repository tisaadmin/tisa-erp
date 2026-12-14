/**
 * Inventory item of each order line — pick or correct it after the order was made (e.g. RA sheet lines saved "link later").
 * Shown open when some lines have no item; otherwise behind "Inventory items of this order".
 */
import { AlertTriangle, CheckCircle2, Link2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useAction, useCategories, useItems } from '../lib/hooks';
import { qty } from '../lib/format';
import { Combo } from './Combo';
import { Button, Card, Field, Input, Modal, Select, cx } from './ui';

type Line = { id: string; itemId: string | null; description: string; unit: string; qty: number; sourceKey?: string | null; billingOnly?: boolean };

export function OrderItemLinksCard({ orderId, items, closed }: { orderId: string; items: Line[]; closed?: boolean }) {
  const { can } = useAuth();
  const mayEdit = !closed && (can('orders:edit') || can('invoices:create'));
  const itemsQ = useItems();
  const opts = useMemo(() => (itemsQ.data?.data ?? []).map((i) => ({ value: i.id, label: i.name, sub: [i.sku, i.brand, (i as any).model].filter(Boolean).join(' · ') })), [itemsQ.data]);
  const nameOf = (id: string | null) => (id ? (itemsQ.data?.data ?? []).find((i) => i.id === id)?.name ?? '…' : null);
  const missing = items.filter((l) => !l.itemId && !l.billingOnly);
  const [open, setOpen] = useState(false);
  const [onlyMissing, setOnlyMissing] = useState(true);
  const link = useAction((v: { line: string; itemId?: string; billingOnly?: boolean }) => api(`/orders/${orderId}/items/${v.line}/item`, { method: 'PATCH', body: v.itemId ? { itemId: v.itemId } : { billingOnly: true } }),
    { success: 'Saved', invalidate: [[`/orders/${orderId}`]] });
  // Stores: a new inventory item made from the line (client BOQ lines that are not in inventory yet)
  const mayCreate = can('items:create');
  const cats = useCategories();
  const [nu, setNu] = useState<{ line: string; desc: string; name: string; categoryId: string; type: string; brand: string; model: string; unit: string } | null>(null);
  const create = useAction(() => api(`/orders/${orderId}/items/${nu!.line}/item`, { method: 'PATCH', body: { newItem: { name: nu!.name, categoryId: nu!.categoryId, type: nu!.type, brand: nu!.brand || null, model: nu!.model || null, unit: nu!.unit || null } } }),
    { success: 'Item created and linked', invalidate: [[`/orders/${orderId}`], ['/items']], onSuccess: () => setNu(null) });
  if (!missing.length && !open) {
    return mayEdit ? <button type="button" className="flex items-center gap-1 text-sm text-brand-700 hover:underline" onClick={() => { setOpen(true); setOnlyMissing(false); }}><Link2 className="size-4" />Inventory items of this order</button> : null;
  }
  const shown = onlyMissing && missing.length ? missing : items;
  return (
    <Card title={<span className="flex items-center gap-2">{missing.length ? <AlertTriangle className="size-4 text-amber-600" /> : <CheckCircle2 className="size-4 text-emerald-600" />}Inventory items{missing.length ? ` — ${missing.length} line${missing.length > 1 ? 's' : ''} not linked` : ''}</span>} pad={false}
      actions={<div className="flex items-center gap-3">
        {missing.length > 0 && <label className="flex items-center gap-1.5 text-sm text-slate-600"><input type="checkbox" checked={onlyMissing} onChange={(e) => setOnlyMissing(e.target.checked)} />Only lines without an item</label>}
        {!missing.length && <Button size="sm" onClick={() => setOpen(false)}>Hide</Button>}
      </div>}>
      {missing.length > 0 && <p className="border-b border-slate-100 bg-amber-50 px-4 py-2 text-sm text-amber-800">Pick the inventory item for each line, or mark it “billing only” if it is billed as per the RA sheet and never supplied from stores. Running bills cannot be issued while a billed line has neither.</p>}
      <div className="overflow-x-auto">
        <table className="tbl">
          <thead><tr><th className="w-16">Sr.</th><th>Order line</th><th className="text-right">Qty</th><th className="min-w-80">Inventory item</th></tr></thead>
          <tbody>
            {shown.map((l) => (
              <tr key={l.id}>
                <td className="text-slate-500">{l.sourceKey ?? ''}</td>
                <td className="max-w-md"><div className="line-clamp-2 text-sm" title={l.description}>{l.description}</div></td>
                <td className="num">{qty(l.qty)} {l.unit}</td>
                <td>{mayEdit
                  ? <div className="space-y-1">
                      <Combo options={opts} value={l.itemId} onChange={(v) => v && link.mutate({ line: l.id, itemId: v })} placeholder={l.billingOnly ? 'Billing only (no item) — pick one to link' : 'Search inventory…'} disabled={link.isPending}
                        className={cx(!l.itemId && !l.billingOnly && '[&_.input]:border-amber-400')} />
                      {!l.itemId && <div className="flex flex-wrap gap-x-3">
                        {mayCreate && <button type="button" className="text-xs text-brand-700 underline" onClick={() => setNu({ line: l.id, desc: l.description, name: l.description.split(/\n| Note:/)[0].slice(0, 120), categoryId: '', type: 'PRODUCT', brand: '', model: '', unit: l.unit })}>New inventory item from this line</button>}
                        {!l.billingOnly && <button type="button" className="text-xs text-slate-500 underline" onClick={() => link.mutate({ line: l.id, billingOnly: true })}>No inventory item — bill as per the RA sheet only</button>}
                      </div>}
                      {l.billingOnly && !l.itemId && <span className="text-xs text-sky-700">Billing only — billed as per the RA sheet, no inventory item</span>}
                    </div>
                  : <span className={cx('text-sm', !l.itemId && !l.billingOnly && 'text-amber-700')}>{nameOf(l.itemId) ?? (l.billingOnly ? 'Billing only' : 'Not linked')}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal open={!!nu} onClose={() => setNu(null)} title="New inventory item from the order line" wide
        footer={<><Button onClick={() => setNu(null)}>Cancel</Button><Button variant="primary" loading={create.isPending} disabled={!nu?.name.trim() || !nu?.categoryId} onClick={() => create.mutate(undefined)}>Create and link</Button></>}>
        {nu && <div className="space-y-3">
          <p className="line-clamp-4 rounded bg-slate-50 p-2 text-xs text-slate-600">{nu.desc}</p>
          <Field label="Item name" required><Input value={nu.name} onChange={(e) => setNu({ ...nu, name: e.target.value })} /></Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="System" required><Select value={nu.categoryId} onChange={(e) => setNu({ ...nu, categoryId: e.target.value })} placeholder="Choose…" options={(cats.data?.data ?? []).map((c) => ({ value: c.id, label: c.name }))} /></Field>
            <Field label="Make"><Input value={nu.brand} onChange={(e) => setNu({ ...nu, brand: e.target.value })} /></Field>
            <Field label="Model"><Input value={nu.model} onChange={(e) => setNu({ ...nu, model: e.target.value })} /></Field>
            <Field label="Type"><Select value={nu.type} onChange={(e) => setNu({ ...nu, type: e.target.value })} options={[{ value: 'PRODUCT', label: 'Product (stocked)' }, { value: 'ACCESSORY', label: 'Accessory' }, { value: 'SERVICE', label: 'Service (not stocked)' }]} /></Field>
            <Field label="Unit"><Input value={nu.unit} onChange={(e) => setNu({ ...nu, unit: e.target.value })} /></Field>
          </div>
          <p className="text-xs text-slate-500">The sale rate is taken from the order line; GST and HSN too. Check the inventory first — an existing item is better than a duplicate.</p>
        </div>}
      </Modal>
    </Card>
  );
}
