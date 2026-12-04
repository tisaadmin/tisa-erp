/**
 * New inventory items from Excel: make + model required, purchase / sale rate optional.
 * Upload → preview (new / already there / similar / problem) → import the rows ticked.
 */
import { FileUp } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Modal, Select, Spinner, cx } from './ui';
import { api } from '../lib/api';
import { inr } from '../lib/format';
import { useCategories } from '../lib/hooks';
import { exportList } from './ExportList';

type Row = {
  row: number; make: string; model: string; name: string; description: string | null; categoryId: string | null; category: string | null; type: string; unit: string;
  hsnSac: string | null; gstRate: number; purchasePrice: number; salePrice: number; status: 'NEW' | 'EXISTS' | 'SIMILAR' | 'DUPLICATE_IN_FILE' | 'ERROR'; note: string | null;
  existing: { sku: string; name: string } | null;
};
const TONE: Record<Row['status'], any> = { NEW: 'green', EXISTS: 'gray', SIMILAR: 'amber', DUPLICATE_IN_FILE: 'gray', ERROR: 'red' };
const LABEL: Record<Row['status'], string> = { NEW: 'New', EXISTS: 'Already there', SIMILAR: 'Similar exists', DUPLICATE_IN_FILE: 'Repeated in file', ERROR: 'Problem' };

/** Blank sheet with the columns the import understands. */
const template = () => exportList({ name: 'inventory-import-template' }, [
  'Make', 'Model', 'Name', 'Description', 'Category', 'Type', 'Unit', 'HSN', 'GST %', 'Purchase rate', 'Sale rate',
].map((h) => ({ key: h, label: h })), [{ Make: 'Hikvision', Model: 'DS-2CD1123G0E-I', Name: '2MP IP Dome Camera', Description: '', Category: 'CCTV', Type: 'Product', Unit: 'Nos', HSN: '85258900', 'GST %': 18, 'Purchase rate': '', 'Sale rate': '' } as any]);

export function ItemImportButton() {
  const qc = useQueryClient();
  const cats = useCategories();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [defCat, setDefCat] = useState('');
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [pick, setPick] = useState<Set<number>>(new Set());
  const reset = () => { setFile(null); setRows(null); setPick(new Set()); };
  const preview = async (f: File | null = file, cat = defCat) => {
    if (!f) return;
    setBusy(true);
    try {
      const fd = new FormData(); fd.append('file', f); if (cat) fd.append('defaultCategoryId', cat);
      const r = await api<{ rows: Row[] }>('/item-import/preview', { form: fd });
      setRows(r.rows); setPick(new Set(r.rows.filter((x) => x.status === 'NEW').map((x) => x.row)));
    } catch (e) { toast.error((e as Error).message); setRows(null); } finally { setBusy(false); }
  };
  const commit = async () => {
    const chosen = (rows ?? []).filter((x) => pick.has(x.row));
    setBusy(true);
    try {
      const r = await api<{ created: number; skipped: string[]; first: string | null; last: string | null }>('/item-import/commit', { body: { rows: chosen } });
      toast.success(`${r.created} item${r.created === 1 ? '' : 's'} added${r.first ? ` (${r.first}${r.last && r.last !== r.first ? ` – ${r.last}` : ''})` : ''}${r.skipped.length ? ` · ${r.skipped.length} skipped (already there)` : ''}`);
      qc.invalidateQueries({ predicate: (q) => /^\/(items|stock|categories)/.test(String(q.queryKey[0] ?? '')) });
      setOpen(false); reset();
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const can = (x: Row) => x.status === 'NEW' || x.status === 'SIMILAR';
  const count = (s: Row['status']) => (rows ?? []).filter((x) => x.status === s).length;
  return <>
    <Button icon={<FileUp className="size-4" />} onClick={() => setOpen(true)}>Import from Excel</Button>
    <Modal open={open} onClose={() => { setOpen(false); reset(); }} title="Import new items from Excel" wide
      footer={<><Button onClick={() => { setOpen(false); reset(); }}>Cancel</Button>
        <Button variant="primary" disabled={!pick.size} loading={busy && !!rows} onClick={commit}>Import {pick.size} item{pick.size === 1 ? '' : 's'}</Button></>}>
      <div className="space-y-3">
        <p className="text-sm text-slate-600">One item per row. <b>Make</b> and <b>Model</b> are required; Name, Description, Category (system), Type, Unit, HSN, GST %, <b>Purchase rate</b> and <b>Sale rate</b> are optional. Without a Name column, the item is called “Description — Make Model”. An item whose make + model is already in inventory is not added again. <button type="button" className="text-brand-700 underline" onClick={() => template().catch((e) => toast.error(e.message))}>Download the template</button></p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex cursor-pointer items-center gap-2 rounded-md border border-dashed border-slate-300 px-4 py-2 text-sm hover:border-brand-400 hover:bg-brand-50">
            <FileUp className="size-4 text-brand-600" />{file ? file.name : 'Choose the Excel / CSV file'}
            <input type="file" className="hidden" accept=".xlsx,.csv" onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); e.target.value = ''; if (f) preview(f); }} />
          </label>
          <div className="w-60"><Select value={defCat} onChange={(e) => { setDefCat(e.target.value); if (file) preview(file, e.target.value); }} placeholder="Default category (if none in file)" options={(cats.data?.data ?? []).map((c) => ({ value: c.id, label: c.name }))} /></div>
        </div>
        {busy && !rows && <Spinner />}
        {rows && <>
          <div className="flex flex-wrap gap-2 text-sm">{(['NEW', 'SIMILAR', 'EXISTS', 'DUPLICATE_IN_FILE', 'ERROR'] as const).filter((s) => count(s)).map((s) => <Badge key={s} t={TONE[s]}>{LABEL[s]}: {count(s)}</Badge>)}
            {count('SIMILAR') > 0 && <span className="text-xs text-slate-500">Similar items are not ticked — tick them if they really are different items.</span>}</div>
          <div className="max-h-[55vh] overflow-auto rounded border border-slate-200"><table className="tbl text-xs">
            <thead><tr><th className="w-8"><input type="checkbox" checked={rows.filter(can).every((x) => pick.has(x.row)) && rows.some(can)} onChange={(e) => setPick(e.target.checked ? new Set(rows.filter((x) => x.status === 'NEW' || x.status === 'SIMILAR').map((x) => x.row)) : new Set())} /></th>
              <th>Row</th><th>Make</th><th>Model</th><th>Name</th><th>Category</th><th>Unit</th><th>GST</th><th className="text-right">Purchase</th><th className="text-right">Sale</th><th>Status</th></tr></thead>
            <tbody>{rows.map((x) => <tr key={x.row} className={cx(!can(x) && 'text-slate-400')}>
              <td><input type="checkbox" disabled={!can(x)} checked={pick.has(x.row)} onChange={(e) => { const n = new Set(pick); if (e.target.checked) n.add(x.row); else n.delete(x.row); setPick(n); }} /></td>
              <td>{x.row}</td><td>{x.make}</td><td>{x.model}</td><td className="max-w-xs">{x.name}</td><td>{x.category ?? (cats.data?.data ?? []).find((c) => c.id === x.categoryId)?.name ?? '—'}</td><td>{x.unit}</td><td>{x.gstRate}%</td>
              <td className="num">{x.purchasePrice ? inr(x.purchasePrice) : '—'}</td><td className="num">{x.salePrice ? inr(x.salePrice) : '—'}</td>
              <td><Badge t={TONE[x.status]}>{LABEL[x.status]}</Badge>{x.note && <div className="mt-0.5 text-[11px] text-slate-500">{x.note}{x.existing ? ` — ${x.existing.name} (${x.existing.sku})` : ''}</div>}</td>
            </tr>)}</tbody>
          </table></div>
        </>}
      </div>
    </Modal>
  </>;
}
