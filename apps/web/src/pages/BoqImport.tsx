/**
 * Project quotations from client BOQs: upload the client's BOQ workbook (a sheet per system, often with a Summary), check it,
 * and make a new quotation, add systems to one, or make the next revision when the client sends a revised BOQ.
 * Lines are not linked to inventory here — that is done on the order.
 */
import { AlertTriangle, ArrowDown, ArrowUp, CheckCircle2, ChevronDown, ChevronRight, FileSpreadsheet, GitCompare, Pencil, Trash2, Upload } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Combo } from '../components/Combo';
import { PaymentTermsEditor, Totals, type Term } from '../components/LineItems';
import { Badge, Button, Card, Field, Input, Modal, PageHeader, Select, Spinner, Textarea, cx } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, inr, money, qty, toInputDate } from '../lib/format';
import { useAction, useGet, type Page } from '../lib/hooks';
import { PartyPicker } from './Sales';

type BLine = { key: string; srNo: string | null; section: string | null; description: string; unit: string; qty: number; supplyRate: number | null; installRate: number | null; rate: number;
  supplyAmt: number | null; installAmt: number | null; amount: number | null; remarks: string | null; breakup: Record<string, number> | null; include: boolean; flags: string[]; row: number };
type Totals3 = { supply: number | null; install: number | null; total: number | null };
type BSheet = { sheet: string; system: string; packageName: string | null; date: string | null; documentNo: string | null; split: boolean; lines: BLine[]; client: Totals3; summary: (Totals3 & { label: string }) | null; ours: { supply: number; install: number; total: number }; notes: string | null; warnings: string[] };
type Doc = { fileName: string; project: string | null; location: string | null; sheets: BSheet[]; summarySheet: string | null; summaryTotal: Totals3 | null; terms: string | null; paymentTerms: Term[] | null; warnings: string[] };
type Parsed = { id: string; fileName: string; doc: Doc };
type SheetState = { include: boolean; system: string; lines: BLine[]; open: boolean };

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const sum = (lines: BLine[]) => {
  let s = 0, i = 0;
  for (const l of lines) { if (!l.include) continue; if (l.supplyRate != null || l.installRate != null) { s += r2(l.qty * (l.supplyRate ?? 0)); i += r2(l.qty * (l.installRate ?? 0)); } else s += r2(l.qty * l.rate); }
  return { supply: r2(s), install: r2(i), total: r2(s + i) };
};
/** our figure next to the client's — a tick when they agree (to the rupee) */
function Check({ ours, theirs }: { ours: number; theirs: number | null | undefined }) {
  if (theirs == null) return <span className="text-slate-400">—</span>;
  const okk = Math.abs(ours - theirs) <= Math.max(1, Math.abs(theirs) * 1e-5); // paise lost rounding each rate
  return <span className={cx('inline-flex items-center gap-1', okk ? 'text-emerald-700' : 'text-amber-700')}>{okk ? <CheckCircle2 className="size-3.5" /> : <AlertTriangle className="size-3.5" />}{inr(theirs)}</span>;
}

export function BoqImportPage() {
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const { can } = useAuth();
  const quotationId = sp.get('quotationId');
  const target = useGet<any>(quotationId ? `/quotations/${quotationId}` : null);
  const editable = target.data && ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(target.data.status);
  const [mode, setMode] = useState<'NEW' | 'ADD' | 'REVISE'>(quotationId ? 'ADD' : 'NEW');
  useEffect(() => { if (target.data) setMode(sp.get('mode') === 'REVISE' || !editable ? 'REVISE' : 'ADD'); }, [target.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [p, setP] = useState<Parsed | null>(null);
  const [sheets, setSheets] = useState<Record<string, SheetState>>({});
  const leads = useGet<Page<any>>(mode === 'NEW' ? '/leads' : null, { pageSize: 500 });
  const [hdr, setHdr] = useState({ clientId: null as string | null, siteId: null as string | null, leadId: null as string | null, subject: '', date: toInputDate(new Date()), validUntil: toInputDate(new Date(Date.now() + 30 * 864e5)),
    gstRate: 18, hsnSac: '', terms: '', useTerms: true, paymentTerms: [{ stage: 'ADVANCE', percent: 30 }, { stage: 'DELIVERY', percent: 60 }, { stage: 'INSTALLATION', percent: 10 }] as Term[], rateDisplay: 'SPLIT' });

  const read = async () => {
    if (!file) return;
    setBusy(true);
    try {
      const fd = new FormData(); fd.append('file', file);
      const r = await api<Parsed>('/boq-imports/parse', { form: fd });
      setP(r);
      // a revised BOQ: sheets keep the names of the quotation's systems when they match
      const existing: string[] = (target.data?.systems ?? []).map((s: any) => s.name);
      const nameFor = (s: BSheet) => existing.find((n) => n.toLowerCase() === s.system.toLowerCase() || n.toLowerCase() === s.sheet.toLowerCase()) ?? s.system;
      setSheets(Object.fromEntries(r.doc.sheets.map((s) => [s.sheet, { include: true, system: nameFor(s), lines: s.lines, open: false }])));
      setHdr((h) => ({ ...h, subject: h.subject || r.doc.project || '', terms: r.doc.terms ?? '', paymentTerms: r.doc.paymentTerms ?? h.paymentTerms }));
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const setSheet = (k: string, patch: Partial<SheetState>) => setSheets((x) => ({ ...x, [k]: { ...x[k], ...patch } }));
  const setLine = (k: string, i: number, patch: Partial<BLine>) => setSheets((x) => ({ ...x, [k]: { ...x[k], lines: x[k].lines.map((l, j) => (j === i ? { ...l, ...patch, rate: (patch.supplyRate ?? l.supplyRate ?? 0) + (patch.installRate ?? l.installRate ?? 0) || (patch.rate ?? l.rate) } : l)) } }));
  const included = p ? p.doc.sheets.filter((s) => sheets[s.sheet]?.include) : [];
  const grand = included.reduce((a, s) => { const t = sum(sheets[s.sheet].lines); return { supply: a.supply + t.supply, install: a.install + t.install, total: a.total + t.total }; }, { supply: 0, install: 0, total: 0 });
  const flagged = included.reduce((a, s) => a + sheets[s.sheet].lines.filter((l) => l.include && l.flags.length).length, 0);

  const commit = useAction(() => api<any>(`/boq-imports/${p!.id}/commit`, { body: {
    mode, quotationId, ...(mode === 'NEW' ? { clientId: hdr.clientId, siteId: hdr.siteId, leadId: hdr.clientId ? null : hdr.leadId, subject: hdr.subject, date: hdr.date, validUntil: hdr.validUntil || null,
      terms: hdr.terms || null, paymentTerms: hdr.useTerms ? hdr.paymentTerms : null } : {}),
    gstRate: hdr.gstRate, hsnSac: hdr.hsnSac || null, rateDisplay: mode === 'NEW' ? hdr.rateDisplay : undefined,
    sheets: p!.doc.sheets.map((s) => ({ sheet: s.sheet, include: sheets[s.sheet].include, system: sheets[s.sheet].system,
      lines: sheets[s.sheet].lines.map((l) => ({ key: l.key, include: l.include, description: l.description, unit: l.unit, qty: l.qty, supplyRate: l.supplyRate, installRate: l.installRate, rate: l.rate })) })),
  } }), { success: mode === 'REVISE' ? 'Revision created' : mode === 'ADD' ? 'Systems added' : 'Quotation created', invalidate: [['/quotations']],
    onSuccess: (r) => nav(`/quotations/${r.id}${mode === 'REVISE' ? '?compare=1' : ''}`) });

  if (quotationId && !target.data) return <Spinner />;
  if (!can('quotations:create')) return <p className="text-sm text-slate-500">You may not create quotations.</p>;
  return (
    <div className="space-y-4">
      <PageHeader back={quotationId ? `/quotations/${quotationId}` : '/quotations'} title={quotationId ? `Client BOQ for ${target.data.number}` : 'Project quotation from client BOQs'}
        subtitle="Each BOQ sheet becomes a system on the quotation with its Sr. No., supply and installation rates. Lines are linked to inventory later, on the order." />
      {target.data && (
        <Card>
          <div className="flex flex-wrap gap-4 text-sm">
            {editable && <label className="flex items-start gap-2"><input type="radio" className="mt-1" checked={mode === 'ADD'} onChange={() => setMode('ADD')} /><span><b>Add / replace systems on {target.data.number}</b><br /><span className="text-slate-500">A sheet with the same system name replaces that system; others are added.</span></span></label>}
            <label className="flex items-start gap-2"><input type="radio" className="mt-1" checked={mode === 'REVISE'} onChange={() => setMode('REVISE')} /><span><b>Revised BOQ from the client → {target.data.number.replace(/-R\d+$/, '')}-R{target.data.revision + 1}</b><br /><span className="text-slate-500">A new revision with these systems replaced; you get a line-by-line comparison. {target.data.number} stays as it was.</span></span></label>
          </div>
        </Card>
      )}
      <Card>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Client BOQ (Excel .xlsx)" className="min-w-72 flex-1"><input type="file" accept=".xlsx" className="input" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setP(null); }} /></Field>
          <Button variant="primary" icon={<Upload className="size-4" />} loading={busy} disabled={!file} onClick={read}>Read the BOQ</Button>
        </div>
        <p className="mt-2 text-xs text-slate-500">Reads every sheet with a quantity and a rate column (Total Qty, UoM, Supply Rate, Installation Rate — or a single Rate), section headings, floor-wise quantities and remarks, and checks the totals against each sheet’s total row and the Summary sheet. For another system later, upload its file the same way from the quotation (<i>Add system BOQ</i>).</p>
      </Card>
      {p && (
        <>
          <Card title={<span className="flex items-center gap-2"><FileSpreadsheet className="size-4 text-emerald-700" />{p.fileName}</span>}>
            <div className="mb-3 text-sm text-slate-600">{p.doc.project && <>Project: <b>{p.doc.project}</b></>}{p.doc.location && <> · {p.doc.location}</>}{p.doc.summarySheet && <> · totals checked against the <b>{p.doc.summarySheet}</b> sheet</>}</div>
            {p.doc.warnings.map((w) => <div key={w} className="mb-1 text-sm text-amber-800"><AlertTriangle className="mr-1 inline size-4" />{w}</div>)}
            <div className="overflow-x-auto">
              <table className="tbl text-sm">
                <thead><tr><th className="w-8" /><th>Sheet → system on the quotation</th><th className="text-right">Lines</th><th className="text-right">Supply</th><th className="text-right">Installation</th><th className="text-right">Total</th><th className="text-right">Sheet total</th><th className="text-right">Summary sheet</th></tr></thead>
                <tbody>
                  {p.doc.sheets.map((s) => {
                    const st = sheets[s.sheet], t = sum(st.lines);
                    return (
                      <tr key={s.sheet} className={cx(!st.include && 'opacity-50')}>
                        <td><input type="checkbox" checked={st.include} onChange={(e) => setSheet(s.sheet, { include: e.target.checked })} /></td>
                        <td><div className="text-xs text-slate-400">{s.sheet}{s.date && ` · ${s.date}`}</div><Input value={st.system} onChange={(e) => setSheet(s.sheet, { system: e.target.value })} className="max-w-xs" /></td>
                        <td className="num">{st.lines.filter((l) => l.include).length}<span className="text-slate-400">/{st.lines.length}</span></td>
                        <td className="num">{inr(t.supply)}</td><td className="num">{s.split ? inr(t.install) : '—'}</td><td className="num font-medium">{inr(t.total)}</td>
                        <td className="num text-xs">{s.split ? <><Check ours={t.supply} theirs={s.client.supply} /><br /><Check ours={t.install} theirs={s.client.install} /></> : <Check ours={t.total} theirs={s.client.total} />}</td>
                        <td className="num text-xs">{s.summary ? <><Check ours={t.supply} theirs={s.summary.supply} /><br /><Check ours={t.install} theirs={s.summary.install} /></> : '—'}</td>
                      </tr>
                    );
                  })}
                  <tr className="font-semibold"><td /><td>Total of the systems included</td><td /><td className="num">{inr(grand.supply)}</td><td className="num">{inr(grand.install)}</td><td className="num">{inr(grand.total)}</td><td />
                    <td className="num text-xs">{p.doc.summaryTotal?.total != null ? <Check ours={grand.total} theirs={p.doc.summaryTotal.total} /> : ''}</td></tr>
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-slate-500">Rates are kept to the paisa, so a total can differ from the client’s by a few rupees. A <AlertTriangle className="inline size-3 text-amber-600" /> means the lines do not add up to the client’s figure — open the sheet below and check the marked lines.</p>
          </Card>

          {p.doc.sheets.filter((s) => sheets[s.sheet].include).map((s) => {
            const st = sheets[s.sheet];
            const marked = st.lines.filter((l) => l.include && l.flags.length).length, off = st.lines.filter((l) => !l.include).length;
            return (
              <Card key={s.sheet} pad={false} title={<button type="button" className="flex items-center gap-2" onClick={() => setSheet(s.sheet, { open: !st.open })}>{st.open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}{st.system}<span className="text-xs font-normal text-slate-500">{st.lines.length - off} lines{off ? ` (+${off} scope-only left out)` : ''}{marked ? ` · ${marked} to check` : ''}</span></button>}>
                {(s.warnings.length > 0 || s.notes) && <div className="space-y-1 border-b border-slate-100 bg-amber-50 px-4 py-2 text-sm text-amber-900">{s.warnings.map((w) => <div key={w}><AlertTriangle className="mr-1 inline size-4" />{w}</div>)}{s.notes && <div className="text-slate-700">Note on the sheet (added to the quotation’s notes): {s.notes}</div>}</div>}
                {st.open && (
                  <div className="overflow-x-auto">
                    <table className="tbl min-w-[1000px] text-sm">
                      <thead><tr><th className="w-8" /><th className="w-14">Sr.</th><th>Description</th><th className="w-24 text-right">Qty</th><th className="w-16">Unit</th>{s.split ? <><th className="w-28 text-right">Supply rate</th><th className="w-28 text-right">Inst. rate</th></> : <th className="w-28 text-right">Rate</th>}<th className="w-28 text-right">Amount</th></tr></thead>
                      <tbody>
                        {st.lines.map((l, i) => {
                          const head = l.section && l.section !== st.lines[i - 1]?.section;
                          return (
                            <Fragment key={l.key}>
                              {head && <tr className="bg-slate-50"><td /><td colSpan={s.split ? 7 : 6} className="text-xs font-semibold text-slate-600">{l.section}</td></tr>}
                              <tr className={cx(!l.include && 'opacity-50', l.flags.length > 0 && l.include && '[&>td]:border-b-0')}>
                                <td><input type="checkbox" checked={l.include} onChange={(e) => setLine(s.sheet, i, { include: e.target.checked })} /></td>
                                <td className="text-slate-500">{l.srNo ?? '—'}</td>
                                <td className="max-w-md"><div className="line-clamp-2" title={l.description}>{l.description}</div>{l.remarks && <div className="text-xs text-slate-500">{l.remarks}</div>}
                                  {l.breakup && <div className="text-[11px] text-slate-400">{Object.entries(l.breakup).map(([k, v]) => `${k}: ${qty(v)}`).join(' · ')}</div>}</td>
                                <td><input type="number" min={0} step="any" className="input text-right" value={l.qty} onChange={(e) => setLine(s.sheet, i, { qty: Number(e.target.value) })} /></td>
                                <td>{l.unit}</td>
                                {s.split ? <>
                                  <td><input type="number" min={0} step="any" className="input text-right" value={l.supplyRate ?? 0} onChange={(e) => setLine(s.sheet, i, { supplyRate: Number(e.target.value) })} /></td>
                                  <td><input type="number" min={0} step="any" className="input text-right" value={l.installRate ?? 0} onChange={(e) => setLine(s.sheet, i, { installRate: Number(e.target.value) })} /></td>
                                </> : <td><input type="number" min={0} step="any" className="input text-right" value={l.rate} onChange={(e) => setLine(s.sheet, i, { rate: Number(e.target.value) })} /></td>}
                                <td className="num font-medium">{l.qty ? (l.rate ? inr(l.qty * l.rate) : 'Included') : '—'}</td>
                              </tr>
                              {l.flags.length > 0 && l.include && <tr><td /><td colSpan={s.split ? 7 : 6} className="!pt-0 text-xs text-amber-800">{l.flags.map((f) => <div key={f}><AlertTriangle className="mr-1 inline size-3" />{f}</div>)}</td></tr>}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            );
          })}

          <Card title={mode === 'NEW' ? 'Quotation' : mode === 'REVISE' ? 'New revision' : 'Add to the quotation'}>
            {mode === 'NEW' && (
              <div className="grid gap-3 md:grid-cols-4">
                <PartyPicker clientId={hdr.clientId} siteId={hdr.siteId} onChange={(v) => setHdr((h) => ({ ...h, clientId: v.clientId, siteId: v.siteId }))} />
                <Field label="Or lead (prospect)"><Combo options={(leads.data?.data ?? []).map((l) => ({ value: l.id, label: l.companyName, sub: l.code }))} value={hdr.leadId} onChange={(v) => setHdr({ ...hdr, leadId: v })} /></Field>
                <Field label="Date"><Input type="date" value={hdr.date} onChange={(e) => setHdr({ ...hdr, date: e.target.value })} /></Field>
                <Field label="Valid until"><Input type="date" value={hdr.validUntil} onChange={(e) => setHdr({ ...hdr, validUntil: e.target.value })} /></Field>
                <Field label="Subject / project" className="md:col-span-2"><Input value={hdr.subject} onChange={(e) => setHdr({ ...hdr, subject: e.target.value })} /></Field>
                <Field label="Rates on the printed quotation"><Select value={hdr.rateDisplay} onChange={(e) => setHdr({ ...hdr, rateDisplay: e.target.value })} options={[{ value: 'SPLIT', label: 'Supply and installation rates' }, { value: 'COMBINED', label: 'One unit rate' }]} /></Field>
              </div>
            )}
            <div className="mt-3 grid gap-3 md:grid-cols-4">
              <Field label="GST % on the lines" hint="The BOQ has no GST; change single lines later in Edit"><Select value={String(hdr.gstRate)} onChange={(e) => setHdr({ ...hdr, gstRate: Number(e.target.value) })} options={['0', '5', '12', '18', '28']} /></Field>
              <Field label="HSN / SAC (optional)"><Input value={hdr.hsnSac} onChange={(e) => setHdr({ ...hdr, hsnSac: e.target.value })} /></Field>
            </div>
            {mode === 'NEW' && (
              <div className="mt-3 grid gap-4 lg:grid-cols-2">
                <div><label className="label flex items-center gap-2"><input type="checkbox" checked={hdr.useTerms} onChange={(e) => setHdr({ ...hdr, useTerms: e.target.checked })} />Payment schedule{p.doc.paymentTerms ? ' (read from the BOQ’s terms)' : ''}</label>
                  {hdr.useTerms && <PaymentTermsEditor terms={hdr.paymentTerms} onChange={(paymentTerms) => setHdr({ ...hdr, paymentTerms })} />}</div>
                <Field label="Terms & conditions"><Textarea rows={6} value={hdr.terms} onChange={(e) => setHdr({ ...hdr, terms: e.target.value })} placeholder="blank = company default" /></Field>
              </div>
            )}
            {mode === 'REVISE' && <p className="mt-3 text-sm text-slate-600">Lines are matched on the system and the client’s Sr. No.: purchase rates, inventory links, HSN and GST entered on {target.data.number} carry over to the same lines. Systems not included above stay as they are.</p>}
            <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
              {flagged > 0 && <span className="text-sm text-amber-800"><AlertTriangle className="mr-1 inline size-4" />{flagged} included line{flagged > 1 ? 's are' : ' is'} marked to check</span>}
              <span className="text-sm text-slate-600">{included.length} system{included.length === 1 ? '' : 's'} · {inr(grand.total)} before GST</span>
              <Button variant="primary" loading={commit.isPending} disabled={!included.length || (mode === 'NEW' && !hdr.clientId && !hdr.leadId)} onClick={() => commit.mutate(undefined)}>
                {mode === 'NEW' ? 'Create quotation' : mode === 'REVISE' ? 'Create revision' : 'Add to quotation'}</Button>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}

/** A quotation made from client BOQs: is it one? */
export const isBoqQuote = (q: any) => !!q.systems?.length || (q.items ?? []).some((l: any) => l.supplyRate != null || l.installRate != null);

/** The quotation's lines under their systems and headings, with supply and installation rates. */
export function BoqLinesCard({ doc }: { doc: any }) {
  const split = doc.items.some((l: any) => l.supplyRate != null || l.installRate != null);
  const multi = new Set(doc.items.map((l: any) => l.system ?? '')).size > 1;
  const [shut, setShut] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => {
    const out: { name: string; items: any[] }[] = [];
    for (const l of doc.items) { const n = l.system ?? 'Other items'; const g = out.find((x) => x.name === n); if (g) g.items.push(l); else out.push({ name: n, items: [l] }); }
    return out;
  }, [doc.items]);
  const cols = split ? 8 : 7;
  return (
    <Card title="Items" pad={false}>
      <div className="overflow-x-auto">
        <table className="tbl text-sm">
          <thead><tr><th className="w-14">Sr.</th><th>Description</th><th className="text-right">Qty</th>{split ? <><th className="text-right">Supply rate</th><th className="text-right">Inst. rate</th></> : null}<th className="text-right">Rate</th><th className="text-right">GST</th><th className="text-right">Taxable</th></tr></thead>
          <tbody>
            {groups.map((g) => {
              const t = g.items.reduce((a, l) => a + Number(l.taxable), 0);
              return (
                <Fragment key={g.name}>
                  {multi && <tr className="bg-brand-50/60"><td colSpan={cols}><button type="button" className="flex w-full items-center gap-2 font-semibold text-brand-900" onClick={() => setShut((x) => ({ ...x, [g.name]: !x[g.name] }))}>{shut[g.name] ? <ChevronRight className="size-4" /> : <ChevronDown className="size-4" />}{g.name}<span className="ml-auto font-normal text-slate-600">{g.items.length} lines · {money(t, doc.currency)}</span></button></td></tr>}
                  {!shut[g.name] && g.items.map((l: any, i: number) => (
                    <Fragment key={l.id}>
                      {l.section && l.section !== g.items[i - 1]?.section && <tr><td /><td colSpan={cols - 1} className="text-xs font-semibold text-slate-500">{l.section}</td></tr>}
                      <tr>
                        <td className="text-slate-500">{l.srNo ?? i + 1}</td>
                        <td className="max-w-lg"><div className="line-clamp-3" title={l.description}>{l.description}</div>{l.remarks && <div className="text-xs text-slate-500">{l.remarks}</div>}{l.itemId && <Badge t="green">linked to inventory</Badge>}</td>
                        <td className="num whitespace-nowrap">{Number(l.qty) === 0 ? <Badge t="violet">Rate only</Badge> : <>{qty(l.qty)} {l.unit}</>}</td>
                        {split && <><td className="num">{l.supplyRate != null ? money(l.supplyRate, doc.currency) : ''}</td><td className="num">{l.installRate != null ? money(l.installRate, doc.currency) : ''}</td></>}
                        <td className="num">{money(l.rate, doc.currency)}</td><td className="num">{l.gstRate}%</td>
                        <td className="num font-medium">{Number(l.qty) === 0 ? '—' : Number(l.rate) === 0 ? <span className="text-slate-500">Included</span> : money(l.taxable, doc.currency)}</td>
                      </tr>
                    </Fragment>
                  ))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex justify-end border-t border-slate-100 p-4"><Totals t={doc} currency={doc.currency} /></div>
    </Card>
  );
}

/** Systems of a project quotation: values vs the client's BOQ totals; add / replace a system, revised BOQ, rename, reorder, remove. */
export function QuoteSystemsCard({ q }: { q: any }) {
  const { can } = useAuth();
  const editable = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(q.status) && can('quotations:edit');
  const open = !['CONVERTED', 'REVISED'].includes(q.status) && can('quotations:create');
  const [rename, setRename] = useState<{ name: string; to: string } | null>(null);
  const act = useAction((b: any) => api(`/quotations/${q.id}/systems`, { body: b }), { success: 'Saved', invalidate: [[`/quotations/${q.id}`]], onSuccess: () => setRename(null) });
  const display = useAction((rateDisplay: string) => api(`/quotations/${q.id}/rate-display`, { method: 'PATCH', body: { rateDisplay } }), { success: 'Saved', invalidate: [[`/quotations/${q.id}`]] });
  const split = q.items.some((l: any) => l.supplyRate != null || l.installRate != null);
  const tot = (name: string) => {
    const ls = q.items.filter((l: any) => (l.system ?? '') === name);
    const s = ls.reduce((a: number, l: any) => a + (l.supplyRate != null || l.installRate != null ? Number(l.qty) * Number(l.supplyRate ?? 0) : Number(l.taxable)), 0);
    const i = ls.reduce((a: number, l: any) => a + Number(l.qty) * Number(l.installRate ?? 0), 0);
    return { supply: r2(s), install: r2(i), total: r2(ls.reduce((a: number, l: any) => a + Number(l.taxable), 0)), lines: ls.length };
  };
  const systems: any[] = q.systems ?? [];
  return (
    <Card title="Systems (client BOQs)" actions={<div className="flex flex-wrap items-center gap-2">
      {split && <Select className="w-56" value={q.rateDisplay ?? 'SPLIT'} disabled={!can('quotations:edit')} onChange={(e) => display.mutate(e.target.value)} options={[{ value: 'SPLIT', label: 'Print: supply + installation rates' }, { value: 'COMBINED', label: 'Print: one unit rate' }]} />}
      {q.parentId && <CompareButton q={q} />}
      {open && editable && <Link to={`/quotations/boq?quotationId=${q.id}`}><Button size="sm" icon={<Upload className="size-4" />}>Add system BOQ</Button></Link>}
      {open && <Link to={`/quotations/boq?quotationId=${q.id}&mode=REVISE`}><Button size="sm" icon={<FileSpreadsheet className="size-4" />}>Revised BOQ from client</Button></Link>}
    </div>}>
      <div className="overflow-x-auto">
        <table className="tbl text-sm">
          <thead><tr><th>System</th><th>From</th><th className="text-right">Lines</th>{split && <><th className="text-right">Supply</th><th className="text-right">Installation</th></>}<th className="text-right">Total</th><th className="text-right">Client’s BOQ total</th>{editable && <th className="w-28" />}</tr></thead>
          <tbody>
            {systems.map((s, i) => {
              const t = tot(s.name);
              const theirs = s.client ? (s.client.total ?? ((s.client.supply ?? 0) + (s.client.install ?? 0))) : null;
              return (
                <tr key={s.name}>
                  <td className="font-medium">{s.name}</td>
                  <td className="text-xs text-slate-500">{s.fileName}{s.sheet && s.sheet !== s.name ? ` · ${s.sheet}` : ''}{s.docDate ? ` · ${s.docDate}` : ''}<br />{s.importedBy ? `${s.importedBy}, ` : ''}{fmtDate(s.importedAt)}</td>
                  <td className="num">{t.lines}</td>
                  {split && <><td className="num">{inr(t.supply)}</td><td className="num">{inr(t.install)}</td></>}
                  <td className="num font-medium">{inr(t.total)}</td>
                  <td className="num text-xs">{theirs != null ? <Check ours={t.total} theirs={r2(theirs)} /> : '—'}</td>
                  {editable && <td className="whitespace-nowrap text-right">
                    <button type="button" title="Move up" disabled={i === 0} className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-30" onClick={() => act.mutate({ action: 'move', name: s.name, dir: 'up' })}><ArrowUp className="size-4" /></button>
                    <button type="button" title="Move down" disabled={i === systems.length - 1} className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-30" onClick={() => act.mutate({ action: 'move', name: s.name, dir: 'down' })}><ArrowDown className="size-4" /></button>
                    <button type="button" title="Rename" className="p-1 text-slate-400 hover:text-slate-700" onClick={() => setRename({ name: s.name, to: s.name })}><Pencil className="size-4" /></button>
                    <button type="button" title="Remove this system" className="p-1 text-slate-400 hover:text-red-600" onClick={() => { if (confirmRemove(s.name)) act.mutate({ action: 'remove', name: s.name }); }}><Trash2 className="size-4" /></button>
                  </td>}
                </tr>
              );
            })}
            {q.items.some((l: any) => !l.system || !systems.some((s) => s.name === l.system)) && (() => { const t = tot(''); return t.lines ? <tr><td className="text-slate-500">Other items (added by hand)</td><td /><td className="num">{t.lines}</td>{split && <><td className="num">{inr(t.supply)}</td><td className="num">{inr(t.install)}</td></>}<td className="num font-medium">{inr(t.total)}</td><td />{editable && <td />}</tr> : null; })()}
          </tbody>
        </table>
      </div>
      <Modal open={!!rename} onClose={() => setRename(null)} title="Rename system" footer={<><Button onClick={() => setRename(null)}>Cancel</Button><Button variant="primary" loading={act.isPending} disabled={!rename?.to.trim()} onClick={() => act.mutate({ action: 'rename', name: rename!.name, to: rename!.to })}>Save</Button></>}>
        {rename && <Field label="Name"><Input autoFocus value={rename.to} onChange={(e) => setRename({ ...rename, to: e.target.value })} /></Field>}
      </Modal>
    </Card>
  );
}
// a native confirm is avoided elsewhere in the app; removing a system is rare and reversible by uploading it again
const confirmRemove = (name: string) => window.confirm(`Remove "${name}" and its lines from this quotation? You can upload its BOQ again.`);

type Side = { qty: number; unit: string; rate: number; supplyRate: number | null; installRate: number | null; taxable: number; description: string };
type Diff = { from: { number: string; supply: number; install: number; total: number }; to: { number: string; supply: number; install: number; total: number };
  systems: { name: string; status: string; from: { total: number }; to: { total: number }; added: (Side & { srNo: string | null })[]; removed: (Side & { srNo: string | null })[]; changed: { srNo: string | null; description: string; unit: string; fields: string[]; from: Side; to: Side }[]; unchanged: number }[] };

/** Compare this revision with an earlier one, line by line. */
export function CompareButton({ q }: { q: any }) {
  const [sp, setSp] = useSearchParams();
  const [open, setOpen] = useState(sp.get('compare') === '1');
  const versions = useGet<any[]>(open ? `/quotations/${q.id}/versions` : null);
  const [other, setOther] = useState<string>(q.parentId ?? '');
  const diff = useGet<Diff>(open && other ? `/quotations/${q.id}/compare` : null, { with: other });
  const close = () => { setOpen(false); if (sp.get('compare')) { sp.delete('compare'); setSp(sp, { replace: true }); } };
  const pct = (a: number, b: number) => (a ? `${b >= a ? '+' : ''}${r2(((b - a) / a) * 100)}%` : '');
  return (
    <>
      <Button size="sm" icon={<GitCompare className="size-4" />} onClick={() => setOpen(true)}>Compare revisions</Button>
      <Modal open={open} onClose={close} wide title={`What changed — ${q.number}`} footer={<Button onClick={close}>Close</Button>}>
        <div className="space-y-3 text-sm">
          <Field label="Compare with"><Select value={other} onChange={(e) => setOther(e.target.value)} options={(versions.data ?? []).filter((v) => v.id !== q.id).map((v) => ({ value: v.id, label: `${v.number} · ${fmtDate(v.date)} · ${inr(v.taxable)}` }))} /></Field>
          {!diff.data ? <Spinner /> : (
            <>
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="rounded bg-slate-50 px-3 py-2"><div className="text-xs text-slate-500">{diff.data.from.number}</div><div className="font-semibold">{inr(diff.data.from.total)}</div></div>
                <div className="rounded bg-slate-50 px-3 py-2"><div className="text-xs text-slate-500">{diff.data.to.number}</div><div className="font-semibold">{inr(diff.data.to.total)}</div></div>
                <div className="rounded bg-slate-50 px-3 py-2"><div className="text-xs text-slate-500">Change (before GST)</div><div className="font-semibold">{inr(r2(diff.data.to.total - diff.data.from.total))} <span className="text-xs font-normal text-slate-500">{pct(diff.data.from.total, diff.data.to.total)}</span></div></div>
              </div>
              {diff.data.systems.map((s) => (
                <div key={s.name} className="rounded border border-slate-200">
                  <div className="flex flex-wrap items-center gap-2 bg-slate-50 px-3 py-2"><b>{s.name}</b>
                    <Badge t={s.status === 'SAME' ? 'gray' : s.status === 'ADDED' ? 'green' : s.status === 'REMOVED' ? 'red' : 'amber'}>{s.status === 'SAME' ? 'no change' : s.status.toLowerCase()}</Badge>
                    <span className="ml-auto text-xs text-slate-600">{inr(s.from.total)} → <b>{inr(s.to.total)}</b> {pct(s.from.total, s.to.total)}{s.unchanged ? ` · ${s.unchanged} lines unchanged` : ''}</span></div>
                  {(s.added.length + s.removed.length + s.changed.length > 0) && (
                    <table className="tbl text-xs">
                      <thead><tr><th className="w-12">Sr.</th><th>Line</th><th className="text-right">Qty</th><th className="text-right">Rate (supply + inst.)</th><th className="text-right">Amount</th></tr></thead>
                      <tbody>
                        {s.changed.map((l) => (
                          <tr key={`c${l.srNo}${l.description}`}><td>{l.srNo}</td><td><div className="line-clamp-2">{l.description}</div>{l.fields.includes('description') && <div className="text-slate-400 line-through">{l.from.description}</div>}</td>
                            <td className={cx('num', l.fields.includes('qty') && 'font-semibold text-amber-800')}>{l.fields.includes('qty') ? <>{qty(l.from.qty)} → {qty(l.to.qty)}</> : qty(l.to.qty)} {l.unit}</td>
                            <td className={cx('num', l.fields.includes('rate') && 'font-semibold text-amber-800')}>{l.fields.includes('rate') ? <>{rateText(l.from)} → {rateText(l.to)}</> : rateText(l.to)}</td>
                            <td className="num">{inr(l.from.taxable)} → {inr(l.to.taxable)}</td></tr>
                        ))}
                        {s.added.map((l) => <tr key={`a${l.srNo}${l.description}`} className="bg-emerald-50/60"><td>{l.srNo}</td><td><Badge t="green">new</Badge> {l.description}</td><td className="num">{qty(l.qty)} {l.unit}</td><td className="num">{rateText(l)}</td><td className="num">{inr(l.taxable)}</td></tr>)}
                        {s.removed.map((l) => <tr key={`r${l.srNo}${l.description}`} className="bg-red-50/60 text-slate-500"><td>{l.srNo}</td><td><Badge t="red">removed</Badge> <span className="line-through">{l.description}</span></td><td className="num">{qty(l.qty)} {l.unit}</td><td className="num">{rateText(l)}</td><td className="num">{inr(l.taxable)}</td></tr>)}
                      </tbody>
                    </table>
                  )}
                </div>
              ))}
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
const rateText = (l: Side) => (l.supplyRate != null || l.installRate != null ? `${inr(l.supplyRate ?? 0)} + ${inr(l.installRate ?? 0)}` : inr(l.rate));
