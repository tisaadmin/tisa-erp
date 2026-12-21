/**
 * Quote generator. A takeoff: project setup (client or lead, project type, India / global, design standard, systems and brands),
 * floors and rooms from the survey, and the priced lines the quantity rules make from them → a project quotation and an
 * A4 proposal. Settings → Quantity rules holds the norms the counts come from.
 */
import { AlertTriangle, Calculator, FileSignature, Map as MapIcon, Upload, Plus, Save, Trash2, Wand2 } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Combo } from '../components/Combo';
import { LayoutPanel, type FloorLayout } from '../components/TakeoffLayout';
import { ProposalButton } from '../components/ProposalButton';
import { Badge, Button, Card, Empty, Field, Input, Modal, PageHeader, SearchBox, Select, Spinner, Status, Table, Textarea, cx } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, money, qty as fmtQty } from '../lib/format';
import { useAction, useGet, useItems, useListQuery, type Page } from '../lib/hooks';
import { PartyPicker } from './Sales';

type Opt = { value: string; label: string };
type SystemMeta = { code: string; name: string; categoryId: string | null; offered?: boolean; components?: { component: string; unit: string; accessory: boolean }[]; brands: { brand: string; items: number; orders: number }[] };
type Meta = { projectTypes: Opt[]; regions: (Opt & { currency: string })[]; standards: Opt[]; roomTypes: (Opt & { area: number })[]; systems: SystemMeta[];
  defaults?: { projectType: string; region: 'INDIA' | 'GLOBAL'; designStandard: string; usdRate: number | null; byFloor?: boolean } };
type Room = { type: string; count: number; areaSqm: number | null; label?: string | null; fromDrawing?: boolean };
type Device = { system: string; component: string; qty: number; unit?: string | null };
type Floor = { name: string; entries: number; rooms: Room[]; devices?: Device[]; layout?: FloorLayout | null };
type Line = {
  key: string; system: string; component: string; description: string; unit: string; itemId: string | null; brand?: string | null; qty: number;
  breakup: Record<string, number> | null; supplyRate: number; installRate: number; costRate: number | null; ruleIds: string[]; manual?: boolean; edited?: boolean; flags?: string[];
};
type Form = {
  source: 'SURVEY' | 'LAYOUT' | 'BOQ'; byFloor: boolean; clientId: string | null; siteId: string | null; leadId: string | null; subject: string; notes: string;
  projectType: string; region: 'INDIA' | 'GLOBAL'; designStandard: string; exchangeRate: number | null; systems: string[]; brands: Record<string, string>;
  floors: Floor[]; lines: Line[];
};

const FLAG_TEXT: Record<string, string> = { NO_ITEM: 'No inventory item matched', CLOSEST_MATCH: 'Closest match — check the item', NO_RATE: 'No rate', OTHER_BRAND: 'Not the chosen brand', NO_EXCHANGE_RATE: 'Enter the exchange rate' };
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const useMeta = () => useGet<Meta>('/estimation/meta');
const blankFloor = (n: number): Floor => ({ name: n === 0 ? 'Ground Floor' : `Floor ${n}`, entries: n === 0 ? 1 : 0, rooms: [] });

// ═══════════════════════ list ═══════════════════════

export function TakeoffsPage() {
  const [q, setQ] = useListQuery({ page: 1, pageSize: 50, search: '' });
  const { can } = useAuth();
  const list = useGet<Page<any>>('/takeoffs', q);
  const meta = useMeta();
  const typeLabel = (v: string) => meta.data?.projectTypes.find((p) => p.value === v)?.label ?? v;
  return (
    <div>
      <PageHeader title="Quote Generator" subtitle="Survey, layout or BOQ → takeoff → quotation and proposal" actions={<>
        {can('settings:view') && <Link to="/settings/quantity-rules"><Button icon={<Calculator className="size-4" />}>Quantity rules</Button></Link>}
        {can('quotations:create') && <>
          <Link to="/takeoffs/new?from=boq"><Button icon={<Upload className="size-4" />}>From client BOQ</Button></Link>
          <Link to="/takeoffs/new?from=layout"><Button icon={<MapIcon className="size-4" />}>From layout</Button></Link>
          <Link to="/takeoffs/new"><Button variant="primary" icon={<Plus className="size-4" />}>From survey</Button></Link>
        </>}
      </>} />
      <Card pad={false}>
        <div className="border-b border-slate-100 p-3"><SearchBox value={q.search} onChange={(v) => setQ({ ...q, search: v, page: 1 })} placeholder="Search number, project, client or lead…" /></div>
        <Table rows={list.data?.data} to={(r) => `/takeoffs/${r.id}`} empty="No takeoffs yet" cols={[
          { key: 'number', label: 'Takeoff', render: (r) => <span className="font-medium">{r.number}</span> },
          { key: 'party', label: 'Client / lead', render: (r) => r.client?.name ?? r.lead?.companyName ?? '—' },
          { key: 'subject', label: 'Project', render: (r) => r.subject ?? '—' },
          { key: 'type', label: 'Type', render: (r) => `${typeLabel(r.projectType)} · ${r.region === 'GLOBAL' ? 'Global (US$)' : 'India'}` },
          { key: 'systems', label: 'Systems', render: (r) => r.systems.length },
          { key: 'floors', label: 'Floors', render: (r) => r.floorCount },
          { key: 'quote', label: 'Quotation', render: (r) => (r.quotation ? <span>{r.quotation.number} <Status s={r.quotation.status} /></span> : <Status s={r.status} />) },
          { key: 'date', label: 'Created', render: (r) => fmtDate(r.createdAt) },
        ]} />
      </Card>
    </div>
  );
}

// ═══════════════════════ editor ═══════════════════════

export function TakeoffEditor() {
  const { id } = useParams();
  const nav = useNavigate();
  const { can } = useAuth();
  const meta = useMeta();
  const existing = useGet<any>(id ? `/takeoffs/${id}` : null);
  const items = useItems();
  const leads = useGet<Page<any>>('/leads', { pageSize: 500 });
  const [sp] = useSearchParams();
  const startFrom = sp.get('from') === 'boq' ? 'BOQ' : sp.get('from') === 'layout' ? 'LAYOUT' : 'SURVEY';
  const [f, setF] = useState<Form>({
    source: startFrom, byFloor: false, clientId: null, siteId: null, leadId: null, subject: '', notes: '', projectType: 'VILLA', region: 'INDIA', designStandard: 'EN54',
    exchangeRate: null, systems: [], brands: {}, floors: [{ ...blankFloor(0), name: 'Whole project' }], lines: [],
  });
  const [partyKind, setPartyKind] = useState<'client' | 'lead'>('client');
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    const t = existing.data;
    if (!t) return;
    setF({
      source: t.source, byFloor: !!t.byFloor, clientId: t.clientId, siteId: t.siteId, leadId: t.leadId, subject: t.subject ?? '', notes: t.notes ?? '', projectType: t.projectType,
      region: t.region, designStandard: t.designStandard, exchangeRate: t.exchangeRate, systems: t.systems, brands: t.brands ?? {}, floors: t.floors.length ? t.floors : [blankFloor(0)], lines: t.lines,
    });
    setPartyKind(t.clientId ? 'client' : 'lead');
  }, [existing.data]);
  // a new takeoff starts from the defaults in Settings → Quote Generator
  useEffect(() => {
    const d = meta.data?.defaults;
    if (id || !d) return;
    setF((x) => ({ ...x, projectType: d.projectType, region: d.region, designStandard: d.designStandard, exchangeRate: x.exchangeRate ?? d.usdRate, byFloor: !!d.byFloor, floors: x.floors.length === 1 && !x.floors[0].rooms.length && !(x.floors[0].devices ?? []).length && !x.floors[0].layout ? [{ ...x.floors[0], name: d.byFloor ? 'Ground Floor' : 'Whole project' }] : x.floors }));
  }, [id, meta.data]);

  const set = (p: Partial<Form>) => setF((x) => ({ ...x, ...p }));
  // client BOQ: each line becomes a device quantity on its floor; Calculate then matches the inventory and prices it
  const [boqInfo, setBoqInfo] = useState<{ fileName: string; sheets: { sheet: string; system: string; code: string | null; lines: number; skipped: number }[]; warnings: string[] } | null>(null);
  const uploadBoq = async (file: File) => {
    setBusy('boq');
    try {
      const fd = new FormData(); fd.append('file', file);
      const r = await api<{ fileName: string; project: string | null; systems: string[]; floors: Floor[]; sheets: NonNullable<typeof boqInfo>['sheets']; warnings: string[] }>('/takeoffs/parse-boq', { form: fd });
      setF((x) => ({ ...x, source: 'BOQ', systems: [...new Set([...x.systems, ...r.systems])], floors: r.floors, lines: [], subject: x.subject || r.project || '' }));
      setBoqInfo(r);
      toast.success(`${r.floors.reduce((a, fl) => a + (fl.devices?.length ?? 0), 0)} BOQ lines read. Check the systems, then press Calculate quantities.`);
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  };
  const currency = f.region === 'GLOBAL' ? 'USD' : 'INR';
  const fx = currency === 'INR' ? 1 : Number(f.exchangeRate) || 0;
  const sysMeta = (code: string) => meta.data?.systems.find((s) => s.code === code);
  const roomTypes = meta.data?.roomTypes ?? [];

  const body = (calculate: boolean) => ({
    ...f, clientId: partyKind === 'client' ? f.clientId : null, siteId: partyKind === 'client' ? f.siteId : null, leadId: partyKind === 'lead' ? f.leadId : null,
    subject: f.subject || null, notes: f.notes || null, exchangeRate: currency === 'INR' ? null : f.exchangeRate, calculate,
    floors: f.floors.map((fl) => ({ ...fl, rooms: fl.rooms.filter((r) => r.count > 0) })),
  });
  const save = async (calculate: boolean) => {
    setBusy(calculate ? 'calc' : 'save');
    try {
      const r = id ? await api<any>(`/takeoffs/${id}`, { method: 'PUT', body: body(calculate) }) : await api<any>('/takeoffs', { body: body(calculate) });
      setF((x) => ({ ...x, lines: r.lines }));
      toast.success(calculate ? `Calculated ${r.lines.length} lines` : 'Saved');
      if (!id) nav(`/takeoffs/${r.id}`, { replace: true });
      else existing.refetch();
      return r;
    } catch (e) { toast.error((e as Error).message); return null; } finally { setBusy(null); }
  };
  const makeQuote = useAction(async () => {
    const saved = await save(false);
    if (!saved) throw new Error('Save the takeoff first');
    return api<any>(`/takeoffs/${saved.id}/quotation`, { method: 'POST' });
  }, {
    invalidate: [['/takeoffs'], ['/quotations']],
    onSuccess: (r) => { toast.success(r.mode === 'NEW' ? `Quotation ${r.number} created` : r.mode === 'REVISED' ? `Revision ${r.number} created` : `${r.number} updated`); existing.refetch(); },
  });
  const del = useAction(() => api(`/takeoffs/${id}`, { method: 'DELETE' }), { success: 'Takeoff deleted', invalidate: [['/takeoffs']], onSuccess: () => nav('/takeoffs') });

  // floors
  // functional update: the drawing panel can change a floor twice in a row (drawing, then its rooms)
  const setFloor = (i: number, p: Partial<Floor> | ((fl: Floor) => Partial<Floor>)) => setF((s0) => ({ ...s0, floors: s0.floors.map((x, j) => (j === i ? { ...x, ...(typeof p === 'function' ? p(x) : p) } : x)) }));
  const setDevice = (i: number, k: number, p: Partial<Device>) => setFloor(i, { devices: (f.floors[i].devices ?? []).map((d, j) => (j === k ? { ...d, ...p } : d)) });
  const setRoom = (i: number, k: number, p: Partial<Room>) => setFloor(i, { rooms: f.floors[i].rooms.map((r, j) => (j === k ? { ...r, ...p } : r)) });
  const copyFloor = (i: number) => set({ floors: [...f.floors, { ...f.floors[i], name: `${f.floors[i].name} (copy)`, rooms: f.floors[i].rooms.map((r) => ({ ...r })), devices: (f.floors[i].devices ?? []).map((d) => ({ ...d })), layout: null }] });

  // lines
  const setLine = (key: string, p: Partial<Line>) => set({ lines: f.lines.map((l) => (l.key === key ? { ...l, ...p, edited: true } : l)) });
  const pickItem = (key: string, itemId: string | null) => {
    const it: any = items.data?.data.find((x) => x.id === itemId);
    if (!it) return setLine(key, { itemId: null });
    const conv = (n: number) => (currency === 'INR' ? Number(n) : fx ? r2(Number(n) / fx) : 0);
    setLine(key, {
      itemId: it.id, brand: it.brand ?? null, unit: it.unit, description: `${it.name}${it.brand ? ` — ${it.brand}` : ''}${it.model ? ` ${it.model}` : ''}`,
      supplyRate: conv(it.salePrice), installRate: conv(it.installPrice ?? 0), costRate: Number(it.purchasePrice) || null, flags: [],
    });
  };
  const addManual = (system: string) => set({ lines: [...f.lines, { key: `manual-${Date.now()}`, system, component: 'Other item', description: '', unit: 'Nos', itemId: null, qty: 1, breakup: null, supplyRate: 0, installRate: 0, costRate: null, ruleIds: [], manual: true }] });
  const totals = useMemo(() => {
    const s = f.lines.reduce((a, l) => a + l.qty * l.supplyRate, 0), i = f.lines.reduce((a, l) => a + l.qty * l.installRate, 0);
    return { supply: r2(s), install: r2(i), total: r2(s + i) };
  }, [f.lines]);
  const flagged = f.lines.filter((l) => l.flags?.some((x) => x !== 'CLOSEST_MATCH' && x !== 'OTHER_BRAND')).length;
  /** a line's floor quantities in the order of the floors, the project-level part last */
  const floorOrder = (b: Record<string, number>) => Object.entries(b).sort(([a], [c]) => {
    const ix = (k: string) => { const i = f.floors.findIndex((x) => x.name === k); return i < 0 ? 999 : i; };
    return ix(a) - ix(c);
  });

  if (!meta.data || (id && !existing.data)) return <Spinner />;
  const t = existing.data;
  return (
    <div className="space-y-4 pb-16">
      <PageHeader back="/takeoffs" title={t ? `Takeoff ${t.number}` : 'New takeoff'} subtitle={t?.quotation ? <>Quotation <Link className="text-brand-700 underline" to={`/quotations/${t.quotation.id}`}>{t.quotation.number}</Link> <Status s={t.quotation.status} /></> : 'Survey → quantities → quotation'}
        actions={<>
          {t && !t.quotationId && can('quotations:delete') && <Button variant="ghost" icon={<Trash2 className="size-4" />} onClick={() => confirm('Delete this takeoff?') && del.mutate(undefined)}>Delete</Button>}
          <Button icon={<Save className="size-4" />} loading={busy === 'save'} onClick={() => save(false)}>Save</Button>
          <Button icon={<Wand2 className="size-4" />} loading={busy === 'calc'} onClick={() => save(true)}>Calculate quantities</Button>
          {can('quotations:create') && <Button variant="primary" icon={<FileSignature className="size-4" />} loading={makeQuote.isPending} disabled={!f.lines.length} onClick={() => makeQuote.mutate(undefined)}>{t?.quotationId ? 'Update quotation' : 'Create quotation'}</Button>}
          {t?.quotation && <ProposalButton quotationId={t.quotation.id} label="Proposal PDF" />}
        </>} />

      <Card title="1. Project setup">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span className="label mb-0 mr-1">Start from</span>
          {([['SURVEY', 'Site survey'], ['BOQ', 'Client BOQ'], ['LAYOUT', 'Layout drawing']] as const).map(([v, l]) => (
            <button key={v} type="button" onClick={() => set({ source: v })} className={cx('rounded-full border px-3 py-1 text-sm', f.source === v ? 'border-brand-500 bg-brand-50 font-medium text-brand-800' : 'border-slate-300 text-slate-600 hover:bg-slate-50')}>{l}</button>
          ))}
        </div>
        {f.source === 'BOQ' && (
          <div className="mb-4 rounded-md border border-dashed border-slate-300 bg-slate-50 p-3 text-sm">
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium hover:bg-slate-50">
                <Upload className="size-4" />{busy === 'boq' ? 'Reading…' : boqInfo ? 'Upload another BOQ' : "Upload the client's BOQ (Excel)"}
                <input type="file" accept=".xlsx,.xlsm,.xls" className="hidden" onChange={(e) => { const fl = e.target.files?.[0]; e.target.value = ''; if (fl) uploadBoq(fl); }} />
              </label>
              <span className="text-slate-500">Each line keeps the client's wording and quantity. Calculate matches it to your inventory and fills in your supply and installation rates. Nothing is added by the quantity rules.</span>
            </div>
            {boqInfo && (
              <div className="mt-2 text-xs text-slate-600">
                <b>{boqInfo.fileName}</b>: {boqInfo.sheets.map((sh) => `${sh.sheet} → ${sh.code ? sysMeta(sh.code)?.name : 'by line'} (${sh.lines} line${sh.lines === 1 ? '' : 's'}${sh.skipped ? `, ${sh.skipped} skipped` : ''})`).join(' · ')}
                {boqInfo.warnings.map((w, i) => <div key={i} className="mt-1 text-amber-700">{w}</div>)}
              </div>
            )}
          </div>
        )}
        <div className="grid gap-3 md:grid-cols-4">
          <Field label="Quote for"><Select value={partyKind} onChange={(e) => setPartyKind(e.target.value as 'client' | 'lead')} options={[{ value: 'client', label: 'A client' }, { value: 'lead', label: 'A lead' }]} /></Field>
          {partyKind === 'client'
            ? <PartyPicker clientId={f.clientId} siteId={f.siteId} onChange={(v) => set({ clientId: v.clientId, siteId: v.siteId })} />
            : <Field label="Lead" required className="md:col-span-2"><Combo options={(leads.data?.data ?? []).map((l: any) => ({ value: l.id, label: l.companyName, sub: l.code }))} value={f.leadId} onChange={(v) => set({ leadId: v })} /></Field>}
          <Field label="Project name"><Input value={f.subject} onChange={(e) => set({ subject: e.target.value })} placeholder="e.g. Villa ELV systems, Lonavala" /></Field>
          <Field label="Project type" required><Select value={f.projectType} onChange={(e) => set({ projectType: e.target.value })} options={meta.data.projectTypes} /></Field>
          <Field label="Region" required hint={f.region === 'GLOBAL' ? 'Quoted in US$, no GST' : 'Quoted in ₹ with GST'}><Select value={f.region} onChange={(e) => set({ region: e.target.value as Form['region'] })} options={meta.data.regions.map((r) => ({ value: r.value, label: `${r.label} (${r.currency === 'USD' ? 'US$' : '₹'})` }))} /></Field>
          {f.region === 'GLOBAL' && <Field label="Exchange rate (₹ per US$)" required><Input type="number" step="0.01" value={f.exchangeRate ?? ''} onChange={(e) => set({ exchangeRate: e.target.value ? Number(e.target.value) : null })} /></Field>}
          <Field label="Design standard" required hint="Fire alarm and sprinkler spacing follow it"><Select value={f.designStandard} onChange={(e) => set({ designStandard: e.target.value })} options={meta.data.standards} /></Field>
        </div>
        <label className="mt-3 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={f.byFloor} onChange={(e) => set({ byFloor: e.target.checked })} />
          Show quantities floor by floor on the quotation and proposal <span className="text-xs text-slate-500">(off: one total per item for the whole project)</span>
        </label>
        <div className="mt-4">
          <span className="label">Systems and brands</span>
          <div className="grid gap-2 md:grid-cols-3">
            {meta.data.systems.filter((s) => s.offered !== false || f.systems.includes(s.code)).map((s) => {
              const on = f.systems.includes(s.code);
              return (
                <div key={s.code} className={cx('rounded-md border p-2', on ? 'border-brand-300 bg-brand-50/40' : 'border-slate-200')}>
                  <label className="flex items-center gap-2 text-sm font-medium">
                    <input type="checkbox" checked={on} onChange={() => set({ systems: on ? f.systems.filter((x) => x !== s.code) : [...f.systems, s.code] })} /> {s.name}
                  </label>
                  {on && (
                    <Select className="mt-1.5 text-xs" value={f.brands[s.code] ?? ''} placeholder="Any brand (best match)" onChange={(e) => set({ brands: { ...f.brands, [s.code]: e.target.value } })}
                      options={s.brands.map((b) => ({ value: b.brand, label: `${b.brand}${b.orders ? ` — used on ${b.orders} order${b.orders > 1 ? 's' : ''}` : ''} (${b.items} item${b.items === 1 ? '' : 's'})` }))} />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </Card>

      <Card title={f.source === 'BOQ' ? '2. BOQ lines' : f.source === 'LAYOUT' ? '2. Drawings' : '2. Rooms and devices (survey)'} actions={<Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => set({ floors: [...f.floors, blankFloor(f.floors.length)] })}>{f.source === 'LAYOUT' ? 'Add another drawing' : 'Add floor / area'}</Button>}>
        <p className="mb-3 text-xs text-slate-500">Two ways to fill a floor, and you can mix them. <b>Rooms:</b> count each type of room and the quantities are worked out from the rules (leave the area blank to use a typical size). <b>Devices:</b> type the quantities you already know, such as 12 dome cameras, with no rooms or area needed. A device you enter replaces the calculated count, and its accessories (cable, junction boxes, recorders, switches) are still added. Entries are the doors in and out of the floor.</p>
        <div className="space-y-4">
          {f.floors.map((fl, i) => (
            <div key={i} className="rounded-md border border-slate-200 p-3">
              <div className="mb-2 flex flex-wrap items-end gap-2">
                <Field label={f.byFloor ? 'Floor' : 'Floor / area'} className="w-56"><Input value={fl.name} onChange={(e) => setFloor(i, { name: e.target.value })} /></Field>
                <Field label="Entries / exits" className="w-32"><Input type="number" min={0} value={fl.entries} onChange={(e) => setFloor(i, { entries: Number(e.target.value) || 0 })} /></Field>
                <div className="ml-auto flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => copyFloor(i)}>Copy floor</Button>
                  {f.floors.length > 1 && <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} onClick={() => set({ floors: f.floors.filter((_, j) => j !== i) })}>Remove</Button>}
                </div>
              </div>
              {(f.source === 'LAYOUT' || fl.layout) && (
                <div className="mb-3">
                  <LayoutPanel floorName={fl.name} layout={fl.layout} systems={f.systems} sysMeta={sysMeta}
                    ctx={{ projectType: f.projectType, designStandard: f.designStandard, entries: fl.entries }} rooms={fl.rooms}
                    onLayout={(l) => setFloor(i, { layout: l })}
                    onRooms={(rs) => setFloor(i, (cur) => ({ rooms: [...cur.rooms.filter((r) => !r.fromDrawing), ...rs.map((r) => ({ type: roomTypes.some((x) => x.value === r.type) ? r.type : roomTypes.some((x) => x.value === 'OTHER') ? 'OTHER' : roomTypes[0]?.value ?? r.type, count: r.count, areaSqm: r.areaSqm, label: r.label, fromDrawing: true }))] }))} />
                </div>
              )}
              {fl.rooms.length > 0 && <table className="w-full text-sm">
                <thead><tr className="text-left text-xs text-slate-500"><th className="py-1">Room type</th><th className="w-24">Count</th><th className="w-36">Area each (m²)</th><th>Note</th><th className="w-8" /></tr></thead>
                <tbody>
                  {fl.rooms.map((r, k) => (
                    <tr key={k}>
                      <td className="py-1 pr-2"><Select value={r.type} onChange={(e) => setRoom(i, k, { type: e.target.value })} options={roomTypes} /></td>
                      <td className="pr-2"><Input type="number" min={0} value={r.count} onChange={(e) => setRoom(i, k, { count: Number(e.target.value) || 0 })} /></td>
                      <td className="pr-2"><Input type="number" min={0} value={r.areaSqm ?? ''} placeholder={`~${roomTypes.find((x) => x.value === r.type)?.area ?? ''}`} onChange={(e) => setRoom(i, k, { areaSqm: e.target.value ? Number(e.target.value) : null })} /></td>
                      <td className="pr-2"><Input value={r.label ?? ''} onChange={(e) => setRoom(i, k, { label: e.target.value })} placeholder="optional" /></td>
                      <td><button className="text-slate-400 hover:text-red-600" onClick={() => setFloor(i, { rooms: fl.rooms.filter((_, j) => j !== k) })}><Trash2 className="size-4" /></button></td>
                    </tr>
                  ))}
                </tbody>
              </table>}
              <div className="mt-2 flex gap-2">
                <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => setFloor(i, { rooms: [...fl.rooms, { type: roomTypes[0]?.value ?? 'BEDROOM', count: 1, areaSqm: null }] })}>Add room</Button>
                <Button size="sm" icon={<Plus className="size-3.5" />} disabled={!f.systems.length} title={f.systems.length ? undefined : 'Pick the systems first'}
                  onClick={() => setFloor(i, { devices: [...(fl.devices ?? []), { system: f.systems[0], component: '', qty: 1, unit: null }] })}>Add device quantity</Button>
              </div>
              {(fl.devices ?? []).length > 0 && (
                <table className="mt-3 w-full text-sm">
                  <thead><tr className="text-left text-xs text-slate-500"><th className="w-56 py-1">System</th><th>Device</th><th className="w-24">Qty</th><th className="w-20">Unit</th><th className="w-8" /></tr></thead>
                  <tbody>
                    {(fl.devices ?? []).map((d, k) => {
                      const comps = sysMeta(d.system)?.components ?? [];
                      const listId = `dev-${i}-${k}`;
                      return (
                        <tr key={k}>
                          <td className="py-1 pr-2"><Select value={d.system} onChange={(e) => setDevice(i, k, { system: e.target.value })} options={f.systems.map((c) => ({ value: c, label: sysMeta(c)?.name ?? c }))} /></td>
                          <td className="pr-2">
                            <Input list={listId} value={d.component} placeholder="Pick or type, e.g. IP dome camera" onChange={(e) => {
                              const hit = comps.find((c) => c.component.toLowerCase() === e.target.value.trim().toLowerCase());
                              setDevice(i, k, { component: e.target.value, ...(hit ? { unit: hit.unit } : {}) });
                            }} />
                            <datalist id={listId}>{comps.map((c) => <option key={c.component} value={c.component}>{c.accessory ? 'accessory' : ''}</option>)}</datalist>
                          </td>
                          <td className="pr-2"><Input type="number" min={0} value={d.qty} onChange={(e) => setDevice(i, k, { qty: Number(e.target.value) || 0 })} /></td>
                          <td className="pr-2"><Input value={d.unit ?? ''} placeholder="Nos" onChange={(e) => setDevice(i, k, { unit: e.target.value || null })} /></td>
                          <td><button className="text-slate-400 hover:text-red-600" onClick={() => setFloor(i, { devices: (fl.devices ?? []).filter((_, j) => j !== k) })}><Trash2 className="size-4" /></button></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          ))}
        </div>
      </Card>

      <Card title="3. Takeoff" actions={<span className="text-sm text-slate-600">Supply {money(totals.supply, currency)} · Installation {money(totals.install, currency)} · <b>Total {money(totals.total, currency)}</b> {currency === 'INR' ? '+ GST' : ''}</span>}>
        {!f.lines.length ? <Empty>Pick the systems, add rooms or device quantities on each floor, then press “Calculate quantities”.</Empty> : (
          <>
            {flagged > 0 && <p className="mb-2 flex items-center gap-1.5 text-sm text-amber-700"><AlertTriangle className="size-4" />{flagged} line{flagged > 1 ? 's need' : ' needs'} an item or a rate — pick an inventory item or type the rates.</p>}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b text-left text-xs text-slate-500">
                  <th className="py-1.5">Component / item</th><th className="w-20 text-right">Qty</th><th className="w-14 pl-2">Unit</th><th>{f.byFloor ? 'By floor' : 'By area / drawing'}</th>
                  <th className="w-28 text-right">Supply rate</th><th className="w-28 text-right">Install rate</th><th className="w-32 text-right">Amount</th><th className="w-8" />
                </tr></thead>
                <tbody>
                  {f.systems.map((code) => {
                    const ls = f.lines.filter((l) => l.system === code);
                    const cat = sysMeta(code)?.categoryId;
                    const opts = (items.data?.data ?? []).filter((it) => it.categoryId === cat).map((it) => ({ value: it.id, label: `${it.name}${it.brand ? ` — ${it.brand}` : ''}`, sub: money(it.salePrice, 'INR') }));
                    return (
                      <Fragment key={code}>
                        <tr className="bg-slate-50"><td colSpan={8} className="px-2 py-1.5 font-semibold">{sysMeta(code)?.name} <span className="font-normal text-slate-500">· {money(ls.reduce((a, l) => a + l.qty * (l.supplyRate + l.installRate), 0), currency)}</span>
                          <Button size="sm" variant="ghost" className="ml-2" icon={<Plus className="size-3.5" />} onClick={() => addManual(code)}>Add line</Button></td></tr>
                        {ls.map((l) => (
                          <tr key={l.key} className="border-b border-slate-100 align-top">
                            <td className="py-1.5 pr-2">
                              <div className="text-xs font-medium text-slate-500">{l.manual ? <Input className="h-7 text-xs" value={l.component} onChange={(e) => setLine(l.key, { component: e.target.value })} /> : l.component}{l.edited && !l.manual && <Badge t="violet">edited</Badge>}</div>
                              <Combo className="mt-1" options={opts} value={l.itemId} placeholder="Pick an inventory item…" onChange={(v) => pickItem(l.key, v)} />
                              {!l.itemId && <Input className="mt-1" value={l.description} placeholder="Description on the quotation" onChange={(e) => setLine(l.key, { description: e.target.value })} />}
                              {l.flags?.map((fl) => <Badge key={fl} t={fl === 'CLOSEST_MATCH' || fl === 'OTHER_BRAND' ? 'blue' : 'amber'}>{FLAG_TEXT[fl] ?? fl}</Badge>)}
                            </td>
                            <td className="pr-2"><Input type="number" min={0} className="text-right" value={l.qty} onChange={(e) => setLine(l.key, { qty: Number(e.target.value) || 0 })} /></td>
                            <td className="pl-2 pr-2 pt-2 text-xs">{l.unit}</td>
                            <td className="pr-2 pt-2 text-xs text-slate-500">{l.breakup ? floorOrder(l.breakup).map(([k, v]) => `${k}: ${fmtQty(v)}`).join(' · ') : '—'}</td>
                            <td className="pr-2"><Input type="number" min={0} step="0.01" className="text-right" value={l.supplyRate} onChange={(e) => setLine(l.key, { supplyRate: Number(e.target.value) || 0, flags: [] })} /></td>
                            <td className="pr-2"><Input type="number" min={0} step="0.01" className="text-right" value={l.installRate} onChange={(e) => setLine(l.key, { installRate: Number(e.target.value) || 0 })} /></td>
                            <td className="pt-2 text-right">{money(r2(l.qty * (l.supplyRate + l.installRate)), currency)}</td>
                            <td className="pt-2"><button className="text-slate-400 hover:text-red-600" onClick={() => set({ lines: f.lines.filter((x) => x.key !== l.key) })}><Trash2 className="size-4" /></button></td>
                          </tr>
                        ))}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-slate-500">Recalculating keeps lines you added and the items and rates you changed. Quantities always come from the floors and the rules.</p>
          </>
        )}
      </Card>
      <Card title="Notes"><Textarea value={f.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="Survey notes, client requirements…" /></Card>
    </div>
  );
}

// ═══════════════════════ quantity rules (Settings) ═══════════════════════

type Rule = {
  id: string; system: string; systemName: string; component: string; unit: string; basis: string; projectTypes: string[]; standards: string[]; roomTypes: string[];
  perArea: number | null; qty: number; ofComponents: string[]; minPerRoom: number; itemId: string | null; sortOrder: number; active: boolean; notes: string | null;
};
const BASIS: Opt[] = [
  { value: 'ROOM', label: 'Per room' }, { value: 'AREA', label: 'Per m² of each room' }, { value: 'FLOOR_AREA', label: 'Per m² of the floor' },
  { value: 'FLOOR', label: 'Per floor' }, { value: 'ENTRY', label: 'Per entry / exit' }, { value: 'PROJECT', label: 'Once per project' }, { value: 'COMPONENT', label: 'Per unit of other components' },
];

function ruleText(r: Rule, roomLabel: (v: string) => string) {
  const rooms = !r.roomTypes.length ? 'all rooms' : r.roomTypes.length > 6 ? `${r.roomTypes.length} room types (click to see)` : r.roomTypes.map(roomLabel).join(', ');
  switch (r.basis) {
    case 'ROOM': return `${fmtQty(r.qty)} per room — ${rooms}`;
    case 'AREA': return `1 per ${fmtQty(r.perArea)} m² of each room${r.minPerRoom ? `, at least ${r.minPerRoom} per room` : ''} — ${rooms}`;
    case 'FLOOR_AREA': return `1 per ${fmtQty(r.perArea)} m² of each floor${r.minPerRoom ? `, at least ${r.minPerRoom}` : ''} — ${rooms}`;
    case 'FLOOR': return `${fmtQty(r.qty)} per floor`;
    case 'ENTRY': return `${fmtQty(r.qty)} per entry / exit`;
    case 'PROJECT': return `${fmtQty(r.qty)} per project`;
    case 'COMPONENT': return r.qty < 1 ? `1 per ${fmtQty(Math.round(1 / r.qty))} × ${r.ofComponents.join(' + ')}` : `${fmtQty(r.qty)} per ${r.ofComponents.join(' + ')}`;
    default: return r.basis;
  }
}

export function QuantityRulesPage() {
  const meta = useMeta();
  const { can } = useAuth();
  const [system, setSystem] = useState('');
  const rules = useGet<Rule[]>('/estimation-rules', { system });
  const [edit, setEdit] = useState<Partial<Rule> | null>(null);
  const roomLabel = (v: string) => meta.data?.roomTypes.find((x) => x.value === v)?.label ?? v;
  const del = useAction((rid: string) => api(`/estimation-rules/${rid}`, { method: 'DELETE' }), { success: 'Rule deleted', invalidate: [['/estimation-rules']] });
  if (!meta.data) return <Spinner />;
  return (
    <div>
      <PageHeader title="Quantity Rules" subtitle="How the quote generator turns floors and rooms into quantities. Rules for the same component add up."
        actions={can('settings:edit') && <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setEdit({ system: system || 'CCTV', unit: 'Nos', basis: 'ROOM', qty: 1, projectTypes: [], standards: [], roomTypes: [], ofComponents: [], minPerRoom: 0, active: true, sortOrder: 0 })}>Add rule</Button>} />
      <Card pad={false}>
        <div className="border-b border-slate-100 p-3"><Select className="w-72" value={system} placeholder="All systems" onChange={(e) => setSystem(e.target.value)} options={meta.data.systems.map((s) => ({ value: s.code, label: s.name }))} /></div>
        <Table rows={rules.data} onRow={can('settings:edit') ? (r) => setEdit(r) : undefined} cols={[
          { key: 'system', label: 'System', render: (r) => r.systemName },
          { key: 'component', label: 'Component', render: (r) => <span className={cx('font-medium', !r.active && 'text-slate-400 line-through')}>{r.component}</span> },
          { key: 'rule', label: 'Rule', render: (r) => <span className="text-xs">{ruleText(r, roomLabel)}</span> },
          { key: 'unit', label: 'Unit' },
          { key: 'applies', label: 'Applies to', render: (r) => <span className="text-xs">{[r.projectTypes.length ? r.projectTypes.map((p) => meta.data!.projectTypes.find((x) => x.value === p)?.label).join(', ') : 'All project types', r.standards.length ? r.standards.join(' / ') : 'all standards'].join(' · ')}</span> },
          { key: 'notes', label: 'Notes', render: (r) => <span className="text-xs text-slate-500">{r.notes}</span> },
          { key: 'x', label: '', render: (r) => can('settings:edit') && <button className="text-slate-400 hover:text-red-600" onClick={(e) => { e.stopPropagation(); if (confirm(`Delete the rule for ${r.component}?`)) del.mutate(r.id); }}><Trash2 className="size-4" /></button> },
        ]} />
      </Card>
      {edit && <RuleModal rule={edit} meta={meta.data} onClose={() => setEdit(null)} />}
    </div>
  );
}

function Multi({ options, value, onChange }: { options: Opt[]; value: string[]; onChange: (v: string[]) => void }) {
  return (
    <div className="flex max-h-40 flex-wrap gap-1 overflow-y-auto rounded-md border border-slate-200 p-1.5">
      {options.map((o) => {
        const on = value.includes(o.value);
        return <button type="button" key={o.value} onClick={() => onChange(on ? value.filter((x) => x !== o.value) : [...value, o.value])}
          className={cx('rounded px-1.5 py-0.5 text-xs', on ? 'bg-brand-700 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200')}>{o.label}</button>;
      })}
    </div>
  );
}

function RuleModal({ rule, meta, onClose }: { rule: Partial<Rule>; meta: Meta; onClose: () => void }) {
  const [r, setR] = useState<Partial<Rule>>(rule);
  const items = useItems();
  const cat = meta.systems.find((s) => s.code === r.system)?.categoryId;
  const set = (p: Partial<Rule>) => setR((x) => ({ ...x, ...p }));
  const save = useAction(() => {
    const body = { ...r, perArea: r.perArea || null, notes: r.notes || null, itemId: r.itemId || null };
    return r.id ? api(`/estimation-rules/${r.id}`, { method: 'PUT', body }) : api('/estimation-rules', { body });
  }, { success: 'Rule saved', invalidate: [['/estimation-rules']], onSuccess: onClose });
  const byArea = r.basis === 'AREA' || r.basis === 'FLOOR_AREA';
  return (
    <Modal open onClose={onClose} wide title={r.id ? `Rule: ${r.component}` : 'New rule'} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={save.isPending} onClick={() => save.mutate(undefined)}>Save</Button></>}>
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="System" required><Select value={r.system} onChange={(e) => set({ system: e.target.value, itemId: null })} options={meta.systems.map((s) => ({ value: s.code, label: s.name }))} /></Field>
        <Field label="Component" required hint="Lines with the same component add up"><Input value={r.component ?? ''} onChange={(e) => set({ component: e.target.value })} /></Field>
        <Field label="Unit"><Input value={r.unit ?? ''} onChange={(e) => set({ unit: e.target.value })} /></Field>
        <Field label="Counted" required><Select value={r.basis} onChange={(e) => set({ basis: e.target.value })} options={BASIS} /></Field>
        {byArea && <Field label="m² covered by one unit" required><Input type="number" step="0.1" value={r.perArea ?? ''} onChange={(e) => set({ perArea: e.target.value ? Number(e.target.value) : null })} /></Field>}
        {byArea && <Field label={r.basis === 'AREA' ? 'At least per room' : 'At least per floor'}><Input type="number" min={0} value={r.minPerRoom ?? 0} onChange={(e) => set({ minPerRoom: Number(e.target.value) || 0 })} /></Field>}
        {!byArea && <Field label={r.basis === 'COMPONENT' ? 'Quantity per unit (0.03125 = 1 per 32)' : 'Quantity'}><Input type="number" step="any" min={0} value={r.qty ?? 1} onChange={(e) => set({ qty: Number(e.target.value) })} /></Field>}
        <Field label="Order"><Input type="number" value={r.sortOrder ?? 0} onChange={(e) => set({ sortOrder: Number(e.target.value) || 0 })} /></Field>
      </div>
      {r.basis === 'COMPONENT' && <Field className="mt-3" label="Follows these components (comma separated)" required><Input value={(r.ofComponents ?? []).join(', ')} onChange={(e) => set({ ofComponents: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} /></Field>}
      {['ROOM', 'AREA', 'FLOOR_AREA', 'FLOOR'].includes(r.basis ?? '') && <div className="mt-3"><span className="label">Room types (none = all rooms)</span><Multi options={meta.roomTypes} value={r.roomTypes ?? []} onChange={(v) => set({ roomTypes: v })} /></div>}
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <div><span className="label">Project types (none = all)</span><Multi options={meta.projectTypes} value={r.projectTypes ?? []} onChange={(v) => set({ projectTypes: v })} /></div>
        <div><span className="label">Design standards (none = all)</span><Multi options={meta.standards} value={r.standards ?? []} onChange={(v) => set({ standards: v })} /></div>
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <Field label="Default item" hint="Used when the chosen brand has no closer match"><Combo options={(items.data?.data ?? []).filter((i) => i.categoryId === cat).map((i) => ({ value: i.id, label: `${i.name}${i.brand ? ` — ${i.brand}` : ''}` }))} value={r.itemId} onChange={(v) => set({ itemId: v })} /></Field>
        <Field label="Active"><Select value={r.active === false ? 'no' : 'yes'} onChange={(e) => set({ active: e.target.value === 'yes' })} options={[{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No (ignored)' }]} /></Field>
      </div>
      <Field className="mt-3" label="Notes"><Textarea value={r.notes ?? ''} onChange={(e) => set({ notes: e.target.value })} /></Field>
    </Modal>
  );
}

// ───────── Settings → Quote Generator ─────────

type SysText = { lead: string; points: string[] };
type GenCfg = {
  defaults: { projectType: string; region: 'INDIA' | 'GLOBAL'; designStandard: string; layout: 'landscape' | 'portrait'; usdRate: number | null; validityDays: number; byFloor: boolean };
  systems: string[];
  roomTypes: { value: string; label: string; area: number }[];
  proposal: { tagline: string; closing: string; systemText: Record<string, SysText>; assumptions: string[]; exclusions: string[] };
  standardRoomTypes: { value: string; label: string; area: number }[];
  standardSystemText: Record<string, SysText>;
  standardExclusions: string[];
};
/** one entry per line in a text box */
const toLines = (v: string) => v.split('\n').map((x) => x.trim()).filter(Boolean);

export function QuoteGeneratorSettingsPage() {
  const { can } = useAuth();
  const edit = can('settings:edit');
  const cfg = useGet<GenCfg>('/settings/quote-generator');
  const meta = useMeta();
  const [d, setD] = useState<GenCfg | null>(null);
  const [sys, setSys] = useState('CCTV');
  useEffect(() => { if (cfg.data) setD(cfg.data); }, [cfg.data]);
  const save = useAction(() => api('/settings/quote-generator', { method: 'PUT', body: { defaults: d!.defaults, systems: d!.systems, roomTypes: d!.roomTypes, proposal: d!.proposal } }),
    { success: 'Quote generator settings saved', invalidate: [['/settings/quote-generator'], ['/estimation/meta']] });
  if (!d || !meta.data) return <Spinner />;
  const all = meta.data.systems;
  const setDef = (p: Partial<GenCfg['defaults']>) => setD({ ...d, defaults: { ...d.defaults, ...p } });
  const setProp = (p: Partial<GenCfg['proposal']>) => setD({ ...d, proposal: { ...d.proposal, ...p } });
  const text = d.proposal.systemText[sys] ?? { lead: '', points: [] };
  const setText = (p: Partial<SysText>) => setProp({ systemText: { ...d.proposal.systemText, [sys]: { ...text, ...p } } });
  return (
    <div className="space-y-4">
      <PageHeader title="Quote generator settings" subtitle="Defaults for new takeoffs, the systems offered, room types and the proposal's wording. Quantity norms are under Quantity Rules."
        actions={<>
          <Link to="/settings/quantity-rules"><Button>Quantity rules</Button></Link>
          {edit && <Button variant="primary" loading={save.isPending} onClick={() => save.mutate(undefined)}>Save</Button>}
        </>} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Defaults for a new takeoff">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Project type"><Select disabled={!edit} value={d.defaults.projectType} onChange={(e) => setDef({ projectType: e.target.value })} options={meta.data.projectTypes} /></Field>
            <Field label="Region"><Select disabled={!edit} value={d.defaults.region} onChange={(e) => setDef({ region: e.target.value as 'INDIA' | 'GLOBAL' })} options={meta.data.regions} /></Field>
            <Field label="Design standard"><Select disabled={!edit} value={d.defaults.designStandard} onChange={(e) => setDef({ designStandard: e.target.value })} options={meta.data.standards} /></Field>
            <Field label="Exchange rate for global projects (₹ per US$)" hint="Filled in on new global takeoffs; can be changed there"><Input type="number" step="0.01" min={0} disabled={!edit} value={d.defaults.usdRate ?? ''} onChange={(e) => setDef({ usdRate: e.target.value ? Number(e.target.value) : null })} /></Field>
            <Field label="Proposal layout" hint="A4. Users can still switch it beside the proposal button"><Select disabled={!edit} value={d.defaults.layout} onChange={(e) => setDef({ layout: e.target.value as 'landscape' | 'portrait' })} options={[{ value: 'landscape', label: 'A4 landscape' }, { value: 'portrait', label: 'A4 portrait' }]} /></Field>
            <Field label="Quotation validity (days)"><Input type="number" min={1} max={365} disabled={!edit} value={d.defaults.validityDays} onChange={(e) => setDef({ validityDays: Number(e.target.value) })} /></Field>
          </div>
          <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" disabled={!edit} checked={d.defaults.byFloor} onChange={(e) => setDef({ byFloor: e.target.checked })} /> Show quantities floor by floor (off: project totals only)</label>
        </Card>
        <Card title="Systems offered" actions={edit && <Button size="sm" onClick={() => setD({ ...d, systems: all.map((s) => s.code) })}>All 15</Button>}>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {all.map((s) => (
              <label key={s.code} className="flex items-center gap-2 text-sm">
                <input type="checkbox" disabled={!edit} checked={d.systems.includes(s.code)} onChange={(e) => setD({ ...d, systems: e.target.checked ? [...d.systems, s.code] : d.systems.filter((x) => x !== s.code) })} /> {s.name}
              </label>
            ))}
          </div>
          <p className="mt-2 text-xs text-slate-500">Only ticked systems appear on the takeoff screen.</p>
        </Card>
        <Card title="Room types and typical areas" actions={edit && <div className="flex gap-2">
          <Button size="sm" onClick={() => setD({ ...d, roomTypes: d.standardRoomTypes })}>Reset</Button>
          <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => setD({ ...d, roomTypes: [...d.roomTypes, { value: '', label: '', area: 20 }] })}>Add room type</Button>
        </div>}>
          <p className="mb-2 text-xs text-slate-500">The area is used when a surveyor leaves a room's area blank. Quantity rules pick room types by name.</p>
          <div className="max-h-[420px] space-y-1 overflow-y-auto pr-1">
            {d.roomTypes.map((r, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input className="flex-1" disabled={!edit} placeholder="e.g. Server room" value={r.label} onChange={(e) => setD({ ...d, roomTypes: d.roomTypes.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
                <Input type="number" min={1} disabled={!edit} className="w-24 text-right" value={r.area} onChange={(e) => setD({ ...d, roomTypes: d.roomTypes.map((x, j) => (j === i ? { ...x, area: Number(e.target.value) } : x)) })} />
                <span className="w-8 text-xs text-slate-500">m²</span>
                {edit && <button type="button" className="text-slate-400 hover:text-red-600" onClick={() => setD({ ...d, roomTypes: d.roomTypes.filter((_, j) => j !== i) })}><Trash2 className="size-4" /></button>}
              </div>
            ))}
          </div>
        </Card>
        <Card title="Proposal wording by system" actions={edit && <Button size="sm" onClick={() => setProp({ systemText: { ...d.proposal.systemText, [sys]: d.standardSystemText[sys] } })}>Reset this system</Button>}>
          <Select className="mb-3" value={sys} onChange={(e) => setSys(e.target.value)} options={all.map((s) => ({ value: s.code, label: s.name }))} />
          <Field label="Cover letter sentence"><Textarea rows={2} disabled={!edit} value={text.lead} onChange={(e) => setText({ lead: e.target.value })} /></Field>
          <Field className="mt-3" label="Design considerations (one point per line)" hint="{standard} is replaced by the design standard, e.g. EN 54">
            <Textarea rows={7} disabled={!edit} value={text.points.join('\n')} onChange={(e) => setText({ points: e.target.value.split('\n') })} onBlur={(e) => setText({ points: toLines(e.target.value) })} />
          </Field>
        </Card>
        <Card title="Assumptions and exclusions">
          <Field label="Extra assumptions (one per line)" hint="Added after the standard ones: quantities basis, validity, currency and installation scope">
            <Textarea rows={4} disabled={!edit} value={d.proposal.assumptions.join('\n')} onChange={(e) => setProp({ assumptions: e.target.value.split('\n') })} onBlur={(e) => setProp({ assumptions: toLines(e.target.value) })} />
          </Field>
          <Field className="mt-3" label="Exclusions (one per line)">
            <Textarea rows={7} disabled={!edit} value={d.proposal.exclusions.join('\n')} onChange={(e) => setProp({ exclusions: e.target.value.split('\n') })} onBlur={(e) => setProp({ exclusions: toLines(e.target.value) })} />
          </Field>
          {edit && <Button size="sm" className="mt-2" onClick={() => setProp({ exclusions: d.standardExclusions })}>Reset exclusions</Button>}
        </Card>
        <Card title="Cover letter and closing page">
          <Field label="Closing paragraph of the cover letter"><Textarea rows={3} disabled={!edit} value={d.proposal.closing} onChange={(e) => setProp({ closing: e.target.value })} /></Field>
          <Field className="mt-3" label="Tagline on the thank-you page"><Input disabled={!edit} value={d.proposal.tagline} onChange={(e) => setProp({ tagline: e.target.value })} /></Field>
        </Card>
      </div>
    </div>
  );
}
