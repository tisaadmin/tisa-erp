/**
 * Layout option of the quote generator: a floor's drawing (a PDF page or a DXF plan) shown as an image that devices are marked on.
 * Each mark counts as one device on that floor. A DXF also gives its rooms (with areas) and its repeated symbols, which can be
 * placed as marks in one go.
 */
import { MousePointerClick, Trash2, Upload } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, fileUrl } from '../lib/api';
import { Badge, Button, Input, Select, cx } from './ui';

type P = { x: number; y: number };
export type Mark = { x: number; y: number; system: string; component: string };
export type FloorLayout = { kind: 'PDF' | 'DXF'; fileName: string; imageId: string; width: number; height: number; marks: Mark[] };
type SystemMeta = { code: string; name: string; components?: { component: string; unit: string; accessory: boolean }[] };
type DxfRoom = { label: string; type: string | null; areaSqm: number; centroid: P };
type DxfSymbol = { block: string; count: number; layer: string; positions: P[] };
type Dxf = { fileName: string; units: string; bbox: { minX: number; minY: number; maxX: number; maxY: number }; paths: P[][]; labels: { text: string; x: number; y: number; h: number }[]; rooms: DxfRoom[]; symbols: DxfSymbol[]; warnings: string[] };

export const SYS_COLOR: Record<string, string> = { CCTV: '#1F6FB2', FA: '#D33A2C', PA: '#7B4FB5', ACS: '#2E8B57', PDN: '#0F8C8C', NET: '#E8791E', BMS: '#6B6B6B', PHY: '#8B5A2B', TEL: '#C2185B', AV: '#5C6BC0', LC: '#C9A400', FF: '#B71C1C', GSS: '#00897B', WLD: '#0277BD', RRS: '#795548' };
const WIDTH = 2000;

const toBlob = (c: HTMLCanvasElement) => new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not draw the layout'))), 'image/jpeg', 0.9));
async function uploadImage(c: HTMLCanvasElement, name: string) {
  const fd = new FormData();
  fd.append('files', new File([await toBlob(c)], `${name.replace(/\.[^.]+$/, '')}.jpg`, { type: 'image/jpeg' }));
  fd.append('entityType', 'TAKEOFF_LAYOUT');
  const [a] = await api<{ id: string }[]>('/attachments', { form: fd });
  return a.id;
}

/** Draws the DXF plan (y up) onto a white canvas WIDTH px wide; returns the canvas and the plan → image mapping. */
function drawDxf(d: Dxf) {
  const bw = d.bbox.maxX - d.bbox.minX, bh = d.bbox.maxY - d.bbox.minY;
  let k = WIDTH / bw;
  if (bh * k > 3000) k = 3000 / bh;
  const c = document.createElement('canvas');
  c.width = Math.round(bw * k); c.height = Math.round(bh * k);
  const g = c.getContext('2d')!;
  g.fillStyle = '#FFFFFF'; g.fillRect(0, 0, c.width, c.height);
  const tx = (p: P) => [(p.x - d.bbox.minX) * k, (d.bbox.maxY - p.y) * k] as const;
  g.strokeStyle = '#4A4A4A'; g.lineWidth = 1;
  for (const path of d.paths) {
    g.beginPath();
    path.forEach((p, i) => { const [x, y] = tx(p); if (i) g.lineTo(x, y); else g.moveTo(x, y); });
    g.stroke();
  }
  g.fillStyle = '#7A7A7A';
  for (const l of d.labels) {
    const px = Math.max(9, Math.min(28, l.h * k));
    g.font = `${px}px Helvetica, Arial, sans-serif`;
    const [x, y] = tx(l);
    g.fillText(l.text, x, y);
  }
  return { canvas: c, norm: (p: P) => { const [x, y] = tx(p); return { x: x / c.width, y: y / c.height }; } };
}

export function LayoutPanel({ floorName, layout, systems, sysMeta, onLayout, onRooms }: {
  floorName: string; layout: FloorLayout | null | undefined; systems: string[]; sysMeta: (code: string) => SystemMeta | undefined;
  onLayout: (l: FloorLayout | null) => void; onRooms: (rooms: { type: string; count: number; areaSqm: number | null; label: string }[]) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [pdf, setPdf] = useState<{ doc: any; pages: number; page: number; fileName: string } | null>(null);
  const [dxf, setDxf] = useState<(Dxf & { norm: (p: P) => P }) | null>(null);
  const [device, setDevice] = useState<{ system: string; component: string }>({ system: systems[0] ?? '', component: '' });
  const [marking, setMarking] = useState(false);
  const [symbolMap, setSymbolMap] = useState<Record<string, { system: string; component: string }>>({});
  const box = useRef<HTMLDivElement>(null);
  const comps = (code: string) => sysMeta(code)?.components ?? [];

  const counts = useMemo(() => {
    const m = new Map<string, Mark & { n: number; count: number }>();
    for (const mk of layout?.marks ?? []) {
      const k = `${mk.system}|${mk.component}`;
      const e = m.get(k) ?? { ...mk, n: m.size + 1, count: 0 };
      e.count++; m.set(k, e);
    }
    return [...m.values()];
  }, [layout?.marks]);
  const numberOf = (mk: Mark) => counts.find((c) => c.system === mk.system && c.component === mk.component)?.n ?? 0;

  const pickFile = async (file: File) => {
    const name = file.name;
    try {
      if (/\.pdf$/i.test(name)) {
        setBusy('Reading the PDF…');
        const pdfjs = await import('pdfjs-dist');
        const worker = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
        pdfjs.GlobalWorkerOptions.workerSrc = worker;
        const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
        if (doc.numPages > 1) { setPdf({ doc, pages: doc.numPages, page: 1, fileName: name }); return; }
        await renderPdfPage(doc, 1, name);
      } else if (/\.dxf$/i.test(name)) {
        setBusy('Reading the DXF…');
        const fd = new FormData(); fd.append('file', file);
        const d = await api<Dxf>('/takeoffs/parse-dxf', { form: fd });
        const { canvas, norm } = drawDxf(d);
        setBusy('Saving the drawing…');
        const imageId = await uploadImage(canvas, name);
        onLayout({ kind: 'DXF', fileName: name, imageId, width: canvas.width, height: canvas.height, marks: [] });
        setDxf({ ...d, norm });
        if (d.rooms.length) onRooms(d.rooms.map((r) => ({ type: r.type ?? 'OTHER', count: 1, areaSqm: r.areaSqm || null, label: r.label })));
        d.warnings.forEach((w) => toast.warning(w));
        toast.success(`Plan read in ${d.units}: ${d.rooms.length} room${d.rooms.length === 1 ? '' : 's'} found and added${d.symbols.length ? `, ${d.symbols.length} repeated symbol${d.symbols.length === 1 ? '' : 's'} to check` : ''}`);
      } else toast.error('Upload a PDF or a DXF drawing (for a DWG, save it as DXF first)');
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  };
  const renderPdfPage = async (doc: any, n: number, fileName: string) => {
    setBusy('Drawing the page…');
    try {
      const page = await doc.getPage(n);
      const v1 = page.getViewport({ scale: 1 });
      const k = v1.height * (WIDTH / v1.width) > 3000 ? 3000 / v1.height : WIDTH / v1.width;
      const vp = page.getViewport({ scale: k });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const g = c.getContext('2d')!;
      g.fillStyle = '#FFFFFF'; g.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: g, viewport: vp }).promise;
      // rooms from the words on the page: room names, and sizes written with them
      let found: { label: string; type: string; areaSqm: number | null }[] = [];
      try {
        const tc = await page.getTextContent();
        const items = (tc.items as any[]).filter((it) => typeof it.str === 'string' && it.str.trim()).map((it) => ({ text: it.str.trim(), x: it.transform[4], y: v1.height - it.transform[5] }));
        if (items.length) found = (await api<{ rooms: typeof found }>('/takeoffs/detect-rooms', { body: { items: items.slice(0, 20000), near: v1.height * 0.015 } })).rooms;
      } catch { /* a scanned drawing has no text: devices are marked by hand */ }
      setBusy('Saving the drawing…');
      const imageId = await uploadImage(c, fileName);
      onLayout({ kind: 'PDF', fileName: n > 1 || doc.numPages > 1 ? `${fileName} (page ${n})` : fileName, imageId, width: c.width, height: c.height, marks: [] });
      setPdf(null); setDxf(null); setMarking(true);
      if (found.length) onRooms(found.map((r) => ({ type: r.type, count: 1, areaSqm: r.areaSqm, label: r.label })));
      toast.success(found.length ? `Drawing added, ${found.length} room${found.length === 1 ? '' : 's'} found and added. Mark devices by clicking on the drawing.` : 'Drawing added. No room names could be read from it (a scanned drawing?): add rooms by hand or mark devices.');
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  };

  const clickDrawing = (e: React.MouseEvent) => {
    if (!layout || !marking) return;
    if (!device.system || !device.component.trim()) { toast.error('Pick the device to mark first'); return; }
    const r = box.current!.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    onLayout({ ...layout, marks: [...layout.marks, { x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000, system: device.system, component: device.component.trim() }] });
  };
  const removeMark = (i: number) => layout && onLayout({ ...layout, marks: layout.marks.filter((_, j) => j !== i) });
  const placeSymbol = (s: DxfSymbol) => {
    const m = symbolMap[s.block];
    if (!layout || !dxf || !m?.system || !m.component.trim()) { toast.error('Pick the device this symbol stands for'); return; }
    onLayout({ ...layout, marks: [...layout.marks.filter((x) => !(x.system === m.system && x.component === m.component.trim())), ...s.positions.map((p) => ({ ...dxf.norm(p), system: m.system, component: m.component.trim() }))] });
    toast.success(`${s.count} × ${m.component} placed`);
  };

  if (!layout) {
    return (
      <div className="rounded-md border border-dashed border-slate-300 bg-slate-50 p-3 text-sm">
        {pdf ? (
          <div className="flex flex-wrap items-center gap-2">
            <span>{pdf.fileName} has {pdf.pages} pages. Use page</span>
            <Input type="number" min={1} max={pdf.pages} className="w-20" value={pdf.page} onChange={(e) => setPdf({ ...pdf, page: Math.min(pdf.pages, Math.max(1, Number(e.target.value) || 1)) })} />
            <Button size="sm" variant="primary" loading={!!busy} onClick={() => renderPdfPage(pdf.doc, pdf.page, pdf.fileName)}>Use this page for {floorName}</Button>
            <Button size="sm" variant="ghost" onClick={() => setPdf(null)}>Cancel</Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <label className={cx('inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium hover:bg-slate-50', busy && 'pointer-events-none opacity-60')}>
              <Upload className="size-4" />{busy ?? `Add the ${floorName} drawing (PDF or DXF)`}
              <input type="file" accept=".pdf,.dxf" className="hidden" onChange={(e) => { const fl = e.target.files?.[0]; e.target.value = ''; if (fl) pickFile(fl); }} />
            </label>
            <span className="text-xs text-slate-500">A DXF also brings in its rooms with their areas, and its device symbols. On a PDF you mark the devices by clicking.</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-md border border-slate-200">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 bg-slate-50 p-2 text-sm">
        <span className="font-medium">{layout.fileName}</span><Badge t="gray">{layout.kind}</Badge>
        <span className="text-xs text-slate-500">{layout.marks.length} device{layout.marks.length === 1 ? '' : 's'} marked</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Select className="w-48" value={device.system} onChange={(e) => setDevice({ system: e.target.value, component: '' })} options={systems.map((c) => ({ value: c, label: sysMeta(c)?.name ?? c }))} />
          <Input className="w-64" list={`mark-${floorName}`} placeholder="Device, e.g. IP dome camera" value={device.component} onChange={(e) => setDevice({ ...device, component: e.target.value })} />
          <datalist id={`mark-${floorName}`}>{comps(device.system).filter((c) => !c.accessory).map((c) => <option key={c.component} value={c.component} />)}</datalist>
          <Button size="sm" variant={marking ? 'primary' : 'secondary'} icon={<MousePointerClick className="size-3.5" />} onClick={() => setMarking(!marking)}>{marking ? 'Marking on' : 'Mark devices'}</Button>
          {layout.marks.length > 0 && <Button size="sm" variant="ghost" onClick={() => confirm('Remove all marks on this drawing?') && onLayout({ ...layout, marks: [] })}>Clear marks</Button>}
          <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} onClick={() => confirm('Remove this drawing and its marks?') && (onLayout(null), setDxf(null))}>Remove drawing</Button>
        </div>
      </div>

      {dxf && (dxf.rooms.length > 0 || dxf.symbols.length > 0) && (
        <div className="grid gap-3 border-b border-slate-100 p-3 text-sm md:grid-cols-2">
          {dxf.rooms.length > 0 && (
            <div>
              <div className="mb-1 font-medium">Rooms found in the plan and added ({dxf.rooms.length})</div>
              <div className="max-h-40 overflow-y-auto text-xs text-slate-600">{dxf.rooms.map((r, i) => <div key={i}>{r.label} · {r.areaSqm} m²{!r.type && <span className="text-amber-700"> · type not recognised</span>}</div>)}</div>
            </div>
          )}
          {dxf.symbols.length > 0 && (
            <div>
              <div className="mb-1 font-medium">Repeated symbols: pick the ones that are devices</div>
              <div className="max-h-52 space-y-1 overflow-y-auto">
                {dxf.symbols.map((s) => {
                  const m = symbolMap[s.block] ?? { system: systems[0] ?? '', component: '' };
                  return (
                    <div key={s.block} className="flex items-center gap-1.5">
                      <span className="w-40 truncate text-xs" title={`${s.block} on layer ${s.layer}`}>{s.block} <b>×{s.count}</b></span>
                      <Select className="h-8 w-32 text-xs" value={m.system} onChange={(e) => setSymbolMap({ ...symbolMap, [s.block]: { system: e.target.value, component: '' } })} options={systems.map((c) => ({ value: c, label: c }))} />
                      <Input className="h-8 flex-1 text-xs" list={`sym-${s.block}`} placeholder="Device" value={m.component} onChange={(e) => setSymbolMap({ ...symbolMap, [s.block]: { ...m, component: e.target.value } })} />
                      <datalist id={`sym-${s.block}`}>{comps(m.system).filter((c) => !c.accessory).map((c) => <option key={c.component} value={c.component} />)}</datalist>
                      <Button size="sm" onClick={() => placeSymbol(s)}>Place</Button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="max-h-[720px] overflow-auto bg-slate-100 p-2">
        <div ref={box} className={cx('relative mx-auto', marking ? 'cursor-crosshair' : 'cursor-default')} style={{ maxWidth: '100%', aspectRatio: `${layout.width} / ${layout.height}` }} onClick={clickDrawing}>
          <img src={fileUrl(layout.imageId)} alt={layout.fileName} className="block h-full w-full select-none" draggable={false} />
          {layout.marks.map((mk, i) => (
            <button key={i} type="button" title={`${mk.component}: click to remove`} onClick={(e) => { e.stopPropagation(); removeMark(i); }}
              className="absolute flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-white text-[10px] font-bold text-white shadow"
              style={{ left: `${mk.x * 100}%`, top: `${mk.y * 100}%`, background: SYS_COLOR[mk.system] ?? '#E8791E' }}>{numberOf(mk)}</button>
          ))}
        </div>
      </div>
      {counts.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-slate-100 p-2 text-xs">
          {counts.map((c) => (
            <span key={`${c.system}|${c.component}`} className="inline-flex items-center gap-1">
              <span className="inline-flex size-4 items-center justify-center rounded-full text-[9px] font-bold text-white" style={{ background: SYS_COLOR[c.system] ?? '#E8791E' }}>{c.n}</span>
              {c.component} <b>×{c.count}</b>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
