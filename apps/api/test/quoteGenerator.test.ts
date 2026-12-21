/**
 * Quote generator against a real Postgres seeded with `npm run db:seed -- --demo`:
 * default rules → takeoff from floors and rooms → counts by standard → priced from inventory (brand preference) →
 * project quotation (INR with GST, or US$ for a global project) → updating after it was sent makes a revision → proposal PDF.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index';
import { pool } from '../src/db';
import { countTakeoff, componentScore, type Rule } from '../src/services/estimation';

let base = '';
let server: http.Server;
const tokens: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method, body: body !== undefined ? JSON.stringify(body) : undefined,
    headers: { ...(tokens[who] ? { Authorization: `Bearer ${tokens[who]}` } : {}), 'Content-Type': 'application/json', 'x-client': 'mobile' },
  });
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, data: (ct.includes('json') ? await res.json() : await res.arrayBuffer()) as any, ct };
}
const ok = async (who: string, method: string, path: string, body?: unknown) => {
  const r = await call(who, method, path, body);
  assert.ok(r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};

before(async () => {
  server = http.createServer(createApp());
  await new Promise<void>((res) => server.listen(0, res));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [who, email, pw] of [['admin', 'admin@tisatech.in', 'Admin@12345'], ['sales', 'sales@tisatech.in', 'Tisa@12345']]) {
    const r = await call('', 'POST', '/auth/login', { email, password: pw });
    assert.equal(r.status, 200, `login ${email}`);
    tokens[who] = r.data.accessToken;
  }
});
after(async () => { server.close(); await pool.end(); });

const ctx: Record<string, any> = {};
const floors = [
  { name: 'Ground Floor', entries: 2, rooms: [{ type: 'LIVING', count: 1, areaSqm: 40 }, { type: 'BEDROOM', count: 2 }, { type: 'KITCHEN', count: 1 }, { type: 'TOILET', count: 2 }, { type: 'OUTDOOR', count: 1, areaSqm: 300 }] },
  { name: 'First Floor', entries: 1, rooms: [{ type: 'BEDROOM', count: 3 }, { type: 'CORRIDOR', count: 1, areaSqm: 25 }] },
];

test('component matching: item names that cover the component words score high', () => {
  assert.ok(componentScore('Addressable smoke detector', { name: 'Addressable Photoelectric Smoke Detector' }) > 0.9);
  assert.ok(componentScore('IP dome camera', { name: '2MP IP Dome Camera' }) > 0.9);
  assert.ok(componentScore('IP dome camera', { name: '8 Channel NVR' }) < 0.6);
});

test('meta: project types, 15 systems, standards and the default rules load', async () => {
  const m = await ok('sales', 'GET', '/estimation/meta');
  assert.equal(m.projectTypes.length, 6);
  assert.equal(m.systems.length, 15);
  assert.deepEqual(m.standards.map((s: any) => s.value), ['EN54', 'UL', 'FM', 'LPCB']);
  assert.ok(m.systems.every((s: any) => s.categoryId), 'every system has a category');
  const cctv = m.systems.find((s: any) => s.code === 'CCTV');
  assert.ok(cctv.brands.some((b: any) => b.brand === 'Hikvision'), 'brands come from the inventory');
  ctx.meta = m;
  ctx.rules = await ok('sales', 'GET', '/estimation-rules');
  assert.ok(ctx.rules.length > 50);
});

test('counting: fire alarm by floor follows the chosen standard', () => {
  const rules = ctx.rules as Rule[];
  const en = countTakeoff({ floors, systems: ['FA'], projectType: 'VILLA', standard: 'EN54' }, rules);
  const get = (ls: typeof en, c: string) => ls.find((l) => l.component === c);
  assert.deepEqual(get(en, 'Addressable smoke detector')?.breakup, { 'Ground Floor': 3, 'First Floor': 4 });
  assert.equal(get(en, 'Addressable heat detector')?.qty, 1);
  assert.equal(get(en, 'Manual call point')?.qty, 3);
  assert.equal(get(en, 'Sounder with strobe')?.qty, 2);
  assert.deepEqual(get(en, 'Addressable fire alarm control panel')?.breakup, { Common: 1 });
  assert.equal(get(en, 'Fire survival cable 2C x 1.5 sq mm')?.qty, 15 * (7 + 1 + 3 + 2));
  // a 120 m² hall: 2 smoke detectors at 100 m² (EN 54), 2 at 84 m² (NFPA) — and 3 for a 200 m² one under NFPA
  const hall = [{ name: 'L1', entries: 0, rooms: [{ type: 'OFFICE', count: 1, areaSqm: 200 }] }];
  assert.equal(get(countTakeoff({ floors: hall, systems: ['FA'], projectType: 'COMMERCIAL', standard: 'EN54' }, rules), 'Addressable smoke detector')?.qty, 2);
  assert.equal(get(countTakeoff({ floors: hall, systems: ['FA'], projectType: 'COMMERCIAL', standard: 'UL' }, rules), 'Addressable smoke detector')?.qty, 3);
});

test('rules: Settings can add a rule, Sales cannot', async () => {
  const body = { system: 'CCTV', component: 'Camera junction box', basis: 'COMPONENT', ofComponents: ['IP dome camera', 'IP bullet camera'], qty: 1 };
  assert.equal((await call('sales', 'POST', '/estimation-rules', body)).status, 403);
  const bad = await call('admin', 'POST', '/estimation-rules', { system: 'CCTV', component: 'X', basis: 'AREA' });
  assert.equal(bad.status, 400);
  ctx.rule = await ok('admin', 'POST', '/estimation-rules', body);
  const n = (await ok('sales', 'GET', '/estimation-rules?system=CCTV')).length;
  assert.ok(n >= 7);
});

test('takeoff: survey floors → priced lines from the inventory with the preferred brand', async () => {
  const clients = await ok('admin', 'GET', '/clients?search=Apex');
  ctx.client = clients.data[0];
  const cats = await ok('admin', 'GET', '/categories');
  const fa = (cats.data ?? cats).find((c: any) => c.code === 'FA');
  ctx.smoke = await ok('admin', 'POST', '/items', { name: 'Addressable Photoelectric Smoke Detector', type: 'PRODUCT', categoryId: fa.id, brand: 'Notifier', unit: 'Nos', gstRate: 18, purchasePrice: 1800, salePrice: 2450.5, installPrice: 350, confirmDistinct: true, distinctReason: 'test' });
  ctx.smoke2 = await ok('admin', 'POST', '/items', { name: 'Addressable Smoke Detector Optical', type: 'PRODUCT', categoryId: fa.id, brand: 'Honeywell', unit: 'Nos', gstRate: 18, purchasePrice: 2000, salePrice: 2800, installPrice: 400, confirmDistinct: true, distinctReason: 'other brand' });
  const t = await ok('sales', 'POST', '/takeoffs', {
    clientId: ctx.client.id, siteId: ctx.client.sites[0].id, subject: 'Villa ELV and fire alarm', projectType: 'VILLA', region: 'INDIA', designStandard: 'EN54',
    systems: ['FA', 'CCTV', 'PDN'], brands: { FA: 'Notifier', CCTV: 'Hikvision' }, floors, byFloor: true, calculate: true,
  });
  assert.match(t.number, /\/TKO\//);
  assert.equal(t.currency, 'INR');
  const smoke = t.lines.find((l: any) => l.component === 'Addressable smoke detector');
  assert.equal(smoke.itemId, ctx.smoke.id, 'preferred brand chosen');
  assert.equal(smoke.supplyRate, 2450.5);
  assert.equal(smoke.installRate, 350);
  assert.equal(smoke.costRate, 1800);
  const dome = t.lines.find((l: any) => l.component === 'IP dome camera');
  assert.ok(dome.itemId && /Dome/.test(dome.description), 'camera matched in the CCTV catalogue');
  const outlets = t.lines.find((l: any) => l.component === 'CAT6 data outlet');
  const cams = t.lines.filter((l: any) => /^IP .*camera$/i.test(l.component)).reduce((s: number, l: any) => s + l.qty, 0);
  assert.equal(outlets.qty, 2 * 6 + cams, 'outlets per bedroom / living plus one per camera');
  assert.ok(t.lines.find((l: any) => l.component === 'Camera junction box'), 'the rule added in Settings is used');
  assert.ok(t.lines.some((l: any) => l.flags?.includes('NO_ITEM')), 'components with no inventory item are flagged');
  ctx.takeoff = t;
});

test('takeoff: an edited line keeps its rates when recalculated; a manual line stays', async () => {
  const t = ctx.takeoff;
  const lines = t.lines.map((l: any) => (l.component === 'Addressable smoke detector' ? { ...l, supplyRate: 2300, edited: true } : l));
  lines.push({ key: 'manual-1', system: 'FA', component: 'Fire alarm graphics software', description: 'Fire alarm graphics software', unit: 'Lot', itemId: null, qty: 1, breakup: null, supplyRate: 45000, installRate: 5000, costRate: null, ruleIds: [], manual: true });
  const floors2 = [...floors, { name: 'Terrace', entries: 1, rooms: [{ type: 'OUTDOOR', count: 1, areaSqm: 120 }] }];
  const u = await ok('sales', 'PUT', `/takeoffs/${t.id}`, { ...strip(t), floors: floors2, lines, calculate: true });
  const smoke = u.lines.find((l: any) => l.component === 'Addressable smoke detector');
  assert.equal(smoke.supplyRate, 2300);
  assert.ok(u.lines.some((l: any) => l.manual && l.supplyRate === 45000));
  assert.equal(u.lines.find((l: any) => l.component === 'Manual call point').qty, 4, 'terrace exit adds a call point');
  ctx.takeoff = u;
});

const strip = (t: any) => ({
  clientId: t.clientId, leadId: t.leadId, siteId: t.siteId, subject: t.subject, byFloor: t.byFloor, projectType: t.projectType, region: t.region, designStandard: t.designStandard,
  exchangeRate: t.exchangeRate, systems: t.systems, brands: t.brands, floors: t.floors, lines: t.lines, notes: t.notes,
});

test('takeoff → project quotation with supply / installation split and floor-wise quantities', async () => {
  const res = await ok('sales', 'POST', `/takeoffs/${ctx.takeoff.id}/quotation`);
  assert.equal(res.mode, 'NEW');
  const q = await ok('sales', 'GET', `/quotations/${res.id}`);
  assert.equal(q.projectType, 'VILLA');
  assert.equal(q.designStandard, 'EN54');
  assert.equal(q.currency, 'INR');
  assert.deepEqual(q.systems.map((s: any) => s.name), ['CCTV', 'Fire Alarm', 'Passive Data Networking']);
  const smoke = q.items.find((l: any) => l.itemId === ctx.smoke.id);
  assert.equal(Number(smoke.supplyRate), 2300);
  assert.equal(Number(smoke.installRate), 350);
  assert.equal(Number(smoke.rate), 2650);
  assert.equal(smoke.system, 'Fire Alarm');
  assert.deepEqual(smoke.breakup, { 'Ground Floor': 3, 'First Floor': 4 });
  assert.ok(Number(q.cgst) + Number(q.igst) > 0, 'GST on an India quote');
  const t = await ok('sales', 'GET', `/takeoffs/${ctx.takeoff.id}`);
  assert.equal(t.status, 'QUOTED');
  assert.equal(t.quotation.id, q.id);
  ctx.quote = q;
});

test('updating a sent quotation from the takeoff makes the next revision', async () => {
  await ok('admin', 'POST', `/quotations/${ctx.quote.id}/status`, { status: 'PENDING_APPROVAL' }); // Super Admin: approved at once
  await ok('admin', 'POST', `/quotations/${ctx.quote.id}/status`, { status: 'SENT' });
  const res = await ok('sales', 'POST', `/takeoffs/${ctx.takeoff.id}/quotation`);
  assert.equal(res.mode, 'REVISED');
  assert.match(res.number, /-R1$/);
  const again = await ok('sales', 'POST', `/takeoffs/${ctx.takeoff.id}/quotation`);
  assert.equal(again.mode, 'UPDATED');
  assert.equal(again.id, res.id, 'a draft revision is updated in place');
});

test('global project: quoted in US$ at the exchange rate, without GST', async () => {
  const body = { ...strip(ctx.takeoff), region: 'GLOBAL', exchangeRate: null, lines: undefined, calculate: true };
  const t = await ok('sales', 'POST', '/takeoffs', body);
  assert.equal(t.currency, 'USD');
  assert.equal((await call('sales', 'POST', `/takeoffs/${t.id}/quotation`)).status, 400, 'needs the exchange rate');
  const u = await ok('sales', 'PUT', `/takeoffs/${t.id}`, { ...strip(t), exchangeRate: 89, calculate: true });
  const smoke = u.lines.find((l: any) => l.component === 'Addressable smoke detector');
  assert.equal(smoke.supplyRate, Math.round((2450.5 / 89) * 100) / 100);
  const res = await ok('sales', 'POST', `/takeoffs/${t.id}/quotation`);
  const q = await ok('sales', 'GET', `/quotations/${res.id}`);
  assert.equal(q.currency, 'USD');
  assert.equal(Number(q.exchangeRate), 89);
  assert.equal(Number(q.cgst) + Number(q.sgst) + Number(q.igst), 0);
  assert.equal(q.region, 'GLOBAL');
  ctx.usdQuote = q;
});

test('proposal PDF: A4 proposal in the standard format', async () => {
  for (const q of [ctx.quote, ctx.usdQuote]) {
    const r = await call('sales', 'GET', `/quotations/${q.id}/proposal`);
    assert.equal(r.status, 200, JSON.stringify(r.status === 200 ? '' : Buffer.from(r.data).toString()));
    assert.match(r.ct, /pdf/);
    const head = Buffer.from(r.data).subarray(0, 5).toString();
    assert.equal(head, '%PDF-');
    assert.ok(r.data.byteLength > 20_000);
  }
  // portrait option: same proposal on A4 portrait pages (A4 is 595.28 × 841.89 pt)
  const p = await call('sales', 'GET', `/quotations/${ctx.quote.id}/proposal?layout=portrait`);
  assert.equal(p.status, 200);
  assert.match(Buffer.from(p.data).toString('latin1'), /MediaBox \[0 0 595\.28 841\.89\]/);
  const l = await call('sales', 'GET', `/quotations/${ctx.quote.id}/proposal`);
  assert.match(Buffer.from(l.data).toString('latin1'), /MediaBox \[0 0 841\.89 595\.28\]/);
});

test('takeoff list, and a quoted takeoff cannot be deleted', async () => {
  const list = await ok('sales', 'GET', '/takeoffs?search=Apex');
  assert.ok(list.data.some((x: any) => x.id === ctx.takeoff.id && x.quotation));
  assert.equal((await call('admin', 'DELETE', `/takeoffs/${ctx.takeoff.id}`)).status, 400);
});

test('settings: quote generator defaults, systems offered, room areas and proposal wording are kept in the ERP', async () => {
  const cfg = await ok('sales', 'GET', '/settings/quote-generator');
  assert.equal(cfg.defaults.layout, 'landscape');
  assert.equal(cfg.systems.length, 15);
  assert.ok(cfg.proposal.systemText.FA.points.some((p: string) => p.includes('{standard}')));
  const body = {
    defaults: { ...cfg.defaults, projectType: 'COMMERCIAL', designStandard: 'UL', layout: 'portrait', usdRate: 84.5 },
    systems: ['CCTV', 'FA', 'PDN'],
    roomTypes: [...cfg.roomTypes.map((r: any) => (r.value === 'BEDROOM' ? { ...r, area: 200 } : r)), { value: '', label: 'Server room', area: 30 }],
    proposal: { ...cfg.proposal, exclusions: ['Nothing beyond the BOQ.'], assumptions: ['Night work is not included.'] },
  };
  assert.equal((await call('sales', 'PUT', '/settings/quote-generator', body)).status, 403, 'only settings:edit');
  const saved = await ok('admin', 'PUT', '/settings/quote-generator', body);
  assert.equal(saved.defaults.layout, 'portrait');
  assert.ok(saved.roomTypes.some((r: any) => r.value === 'SERVER_ROOM' && r.area === 30), 'new room type gets a key from its name');
  const meta = await ok('sales', 'GET', '/estimation/meta');
  assert.equal(meta.defaults.designStandard, 'UL');
  assert.deepEqual(meta.systems.filter((s: any) => s.offered).map((s: any) => s.code).sort(), ['CCTV', 'FA', 'PDN']);
  // a bedroom with no area now counts as 200 m²: UL smoke spacing 84 m² → 3 detectors
  const t = await ok('sales', 'POST', '/takeoffs', {
    clientId: ctx.client.id, subject: 'Settings check', projectType: 'VILLA', region: 'INDIA', designStandard: 'UL', systems: ['FA'], brands: {},
    floors: [{ name: 'Ground Floor', entries: 0, rooms: [{ type: 'BEDROOM', count: 1 }] }], calculate: true,
  });
  assert.equal(t.lines.find((l: any) => l.component === 'Addressable smoke detector').qty, 3);
  // the proposal follows the default layout (portrait) when none is asked for
  const p = await call('sales', 'GET', `/quotations/${ctx.quote.id}/proposal`);
  assert.match(Buffer.from(p.data).toString('latin1'), /MediaBox \[0 0 595\.28 841\.89\]/);
  await ok('admin', 'DELETE', `/takeoffs/${t.id}`);
  await ok('admin', 'PUT', '/settings/quote-generator', { ...cfg, roomTypes: cfg.standardRoomTypes, proposal: { ...cfg.proposal } });
});

test('takeoff: device quantities entered directly, with no rooms or area; accessories still follow', async () => {
  const t = await ok('sales', 'POST', '/takeoffs', {
    clientId: ctx.client.id, subject: 'Direct quantities', projectType: 'COMMERCIAL', region: 'INDIA', designStandard: 'EN54', systems: ['CCTV'], brands: {},
    floors: [
      { name: 'Ground Floor', entries: 2, rooms: [], devices: [{ system: 'CCTV', component: 'IP dome camera', qty: 30 }, { system: 'CCTV', component: 'IP bullet camera', qty: 6 }] },
      { name: 'First Floor', entries: 0, rooms: [{ type: 'CORRIDOR', count: 1, areaSqm: 400 }], devices: [{ system: 'CCTV', component: 'IP dome camera', qty: 10 }, { system: 'CCTV', component: 'PTZ camera', qty: 2, unit: 'Nos' }] },
    ],
    calculate: true,
  });
  const get = (c: string) => t.lines.find((l: any) => l.component === c);
  assert.equal(get('IP dome camera').qty, 40, 'the corridor rule (400 m² → 5 domes) gives way to the 10 typed on that floor');
  assert.deepEqual(get('IP dome camera').breakup, { 'Ground Floor': 30, 'First Floor': 10 });
  assert.equal(get('IP bullet camera').qty, 6, 'typed bullets replace the one-per-entry count');
  assert.equal(get('PTZ camera').qty, 2, 'a device the rules do not know is kept');
  assert.equal(get('Network video recorder 32 channel').qty, 2, '46 cameras → 2 recorders of 32');
  assert.equal(get('Surveillance hard disk 8TB').qty, 8, '46 cameras → 8 disks at 1 per 6');
  assert.equal(get('Surveillance monitor 32 inch').qty, 1);
  await ok('admin', 'DELETE', `/takeoffs/${t.id}`);
});

test('client BOQ → takeoff: lines placed under systems by floor, matched to inventory and priced, nothing added by the rules', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const sheet = (name: string, lines: [number, string, number, number, string][]) => {
    const ws = wb.addWorksheet(name);
    ws.addRow(['Bill of Quantities']); ws.addRow(['Project Name : Harbour Offices']);
    ws.addRow(['Sr. No.', 'Components Description', 'Ground Floor', 'First Floor', 'Total Qty.', 'UoM', 'Supply Rate (INR)', 'Installation Rate (INR)']);
    for (const [sr, d, a, b, u] of lines) ws.addRow([sr, d, a, b, a + b, u, null, null]);
  };
  sheet('CCTV', [[1, 'Supply, installation, testing and commissioning of 2MP IP dome camera with IR, Hikvision or equivalent', 6, 4, 'Nos'],
    [2, 'Supply and laying of a sealed lead acid battery for the guard hut', 1, 0, 'Nos']]);
  sheet('Fire Alarm System', [[1, 'Addressable photoelectric smoke detector with base', 20, 15, 'Nos']]);
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(Buffer.from(await wb.xlsx.writeBuffer()))]), 'client-boq.xlsx');
  const res = await fetch(`${base}/api/takeoffs/parse-boq`, { method: 'POST', body: fd, headers: { Authorization: `Bearer ${tokens.sales}` } });
  const parsed = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(parsed));
  assert.deepEqual(parsed.systems.sort(), ['CCTV', 'FA']);
  assert.deepEqual(parsed.floors.map((f: any) => f.name), ['Ground Floor', 'First Floor']);
  const t = await ok('sales', 'POST', '/takeoffs', {
    source: 'BOQ', clientId: ctx.client.id, subject: 'Harbour Offices', projectType: 'COMMERCIAL', region: 'INDIA', designStandard: 'EN54',
    systems: parsed.systems, brands: {}, floors: parsed.floors, calculate: true,
  });
  assert.equal(t.lines.length, 3, 'only the BOQ lines: no recorders, disks or panels added');
  const dome = t.lines.find((l: any) => /dome camera/i.test(l.component));
  assert.equal(dome.qty, 10);
  assert.deepEqual(dome.breakup, { 'Ground Floor': 6, 'First Floor': 4 });
  assert.ok(dome.itemId && dome.supplyRate > 0, 'matched to the inventory camera and priced');
  assert.match(dome.description, /^Supply, installation/, "the client's wording is kept");
  const smoke = t.lines.find((l: any) => /smoke detector/i.test(l.component));
  assert.equal(smoke.itemId, ctx.smoke.id);
  assert.equal(smoke.qty, 35);
  const battery = t.lines.find((l: any) => /battery/i.test(l.component));
  assert.ok(battery.flags.includes('NO_ITEM'), 'a line with no inventory item is flagged for a rate');
  const q = await ok('sales', 'POST', `/takeoffs/${t.id}/quotation`);
  const full = await ok('sales', 'GET', `/quotations/${q.id}`);
  assert.equal(full.items.length, 3);
});

test('layout: a DXF gives rooms with areas and its device symbols; marks on the drawing count as devices and print in the proposal', async () => {
  const { sampleDxf } = await import('./helpers/dxf');
  const dxf = sampleDxf(
    [{ label: 'MASTER BEDROOM', x: 0, y: 0, w: 5000, h: 4000 }, { label: 'TOILET 1', x: 5000, y: 0, w: 2000, h: 2500 }, { label: 'LIVING ROOM', x: 0, y: 4000, w: 8000, h: 6000 }],
    [[1000, 1000], [3000, 6000], [6000, 8000], [7000, 9000]],
  );
  const fd = new FormData();
  fd.append('file', new Blob([dxf]), 'ground-floor.dxf');
  const res = await fetch(`${base}/api/takeoffs/parse-dxf`, { method: 'POST', body: fd, headers: { Authorization: `Bearer ${tokens.sales}` } });
  const plan = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(plan));
  assert.equal(plan.units, 'millimetres');
  assert.deepEqual(plan.rooms.map((r: any) => [r.type, r.areaSqm]), [['BEDROOM', 20], ['TOILET', 5], ['LIVING', 48]]);
  assert.deepEqual(plan.symbols.map((s: any) => [s.block, s.count]), [['CCTV_DOME', 4]]);

  // the browser saves the drawing as an image; marks are kept on the floor
  const sharp = (await import('sharp')).default;
  const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const up = new FormData();
  up.append('files', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'ground-floor.png');
  up.append('entityType', 'TAKEOFF_LAYOUT');
  const img = await (await fetch(`${base}/api/attachments`, { method: 'POST', body: up, headers: { Authorization: `Bearer ${tokens.sales}` } })).json() as any;
  const marks = [[0.2, 0.3], [0.4, 0.5], [0.6, 0.2], [0.8, 0.8]].map(([x, y]) => ({ x, y, system: 'CCTV', component: 'IP dome camera' }));
  const t = await ok('sales', 'POST', '/takeoffs', {
    source: 'LAYOUT', clientId: ctx.client.id, subject: 'Layout villa', projectType: 'VILLA', region: 'INDIA', designStandard: 'EN54', systems: ['CCTV', 'FA'], brands: {},
    floors: [{ name: 'Ground Floor', entries: 0, rooms: plan.rooms.map((r: any) => ({ type: r.type, count: 1, areaSqm: r.areaSqm, label: r.label })),
      layout: { kind: 'DXF', fileName: 'ground-floor.dxf', imageId: img[0].id, width: 800, height: 600, marks } }],
    calculate: true,
  });
  const get = (c: string) => t.lines.find((l: any) => l.component === c);
  assert.equal(get('IP dome camera').qty, 4, 'four marks, four cameras');
  assert.ok(get('Addressable smoke detector').qty >= 2, 'rooms from the plan drive the fire alarm count');
  assert.equal(get('Network video recorder 32 channel').qty, 1);
  const q = await ok('sales', 'POST', `/takeoffs/${t.id}/quotation`);
  const p = await call('sales', 'GET', `/quotations/${q.id}/proposal`);
  assert.equal(p.status, 200);
  const text = Buffer.from(p.data).toString('latin1');
  assert.ok((text.match(/\/Subtype \/Image/g) ?? []).length >= 2, 'the drawing is placed in the proposal beside the logo');
});

test('totals only: without the floor-wise option the quotation carries no floor split; room names on a PDF are found with their sizes', async () => {
  const t = await ok('sales', 'POST', '/takeoffs', {
    clientId: ctx.client.id, subject: 'Totals only', projectType: 'VILLA', region: 'INDIA', designStandard: 'EN54', systems: ['FA'], brands: {}, byFloor: false,
    floors: [{ name: 'Whole project', entries: 1, rooms: [{ type: 'BEDROOM', count: 3 }] }], calculate: true,
  });
  assert.equal(t.byFloor, false);
  const q = await ok('sales', 'POST', `/takeoffs/${t.id}/quotation`);
  const full = await ok('sales', 'GET', `/quotations/${q.id}`);
  assert.ok(full.items.every((l: any) => l.breakup == null), 'no floor split on the quotation');
  assert.equal((await call('sales', 'GET', `/quotations/${q.id}/proposal`)).status, 200);

  const found = await ok('sales', 'POST', '/takeoffs/detect-rooms', { near: 12, items: [
    { text: 'MASTER BEDROOM', x: 100, y: 100 }, { text: "13'0\" X 15'0\"", x: 104, y: 112 }, { text: 'TOILET', x: 300, y: 100 },
    { text: 'GROUND FLOOR PLAN', x: 50, y: 700 }, { text: 'KITCHEN 3.0x3.6', x: 500, y: 200 }, { text: 'NOTES', x: 600, y: 600 },
  ] });
  assert.deepEqual(found.rooms.map((r: any) => [r.type, r.areaSqm]), [['BEDROOM', 18.1], ['TOILET', null], ['KITCHEN', 10.8]]);
});

test('layout: devices are placed on the drawing automatically, inside their rooms, and add up to what the rules give', async () => {
  // a 10 m × 10 m plan drawn on a square image: bedroom and toilet along the bottom, living room above (image y runs down)
  const sq = (x0: number, y0: number, x1: number, y1: number) => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
  const rooms = [
    { label: 'MASTER BEDROOM', type: 'BEDROOM', areaSqm: 20, at: { x: 0.25, y: 0.8 }, polygon: sq(0, 0.6, 0.5, 1) },
    { label: 'TOILET 1', type: 'TOILET', areaSqm: 5, at: { x: 0.6, y: 0.875 }, polygon: sq(0.5, 0.75, 0.7, 1) },
    { label: 'LIVING ROOM', type: 'LIVING', areaSqm: 48, at: { x: 0.4, y: 0.3 }, polygon: sq(0, 0, 0.8, 0.6) },
  ];
  const symbols = [{ block: 'CCTV_DOME', layer: 'E-CCTV', positions: [{ x: 0.1, y: 0.9 }, { x: 0.3, y: 0.4 }, { x: 0.6, y: 0.2 }] }, { block: 'DOOR_900', layer: 'A-DOOR', positions: [{ x: 0.5, y: 0.6 }, { x: 0.2, y: 0.6 }] }];
  const base = { projectType: 'VILLA', designStandard: 'EN54', entries: 1, systems: ['CCTV', 'FA', 'PA'] };
  const res = await ok('sales', 'POST', '/takeoffs/auto-mark', { ...base, aspect: 1, rooms, symbols });
  const of = (c: string) => res.marks.filter((m: any) => m.component === c);
  assert.equal(of('IP dome camera').length, 3, 'the camera symbols on the drawing are used where they are');
  assert.deepEqual(res.fromSymbols.map((s: any) => s.block), ['CCTV_DOME'], 'doors are not taken for devices');
  assert.ok(of('Addressable smoke detector').length >= 2 && of('Ceiling speaker 6W').length >= 1 && of('Manual call point').length === 1);
  assert.ok(res.leftToRules.includes('Network video recorder 32 channel') || !res.marks.some((m: any) => /recorder/i.test(m.component)), 'the NVR is left to the rules');
  const inRoom = (m: any) => rooms.some((r) => m.x >= r.polygon[0].x && m.x <= r.polygon[1].x && m.y >= r.polygon[0].y && m.y <= r.polygon[2].y);
  assert.ok(res.marks.every(inRoom), 'every device sits inside a room');
  const smokeIn = (r: typeof rooms[number]) => of('Addressable smoke detector').filter((m: any) => m.x > r.polygon[0].x && m.x < r.polygon[1].x && m.y > r.polygon[0].y && m.y < r.polygon[2].y).length;
  assert.equal(smokeIn(rooms[1]), 0, 'no smoke detector in the toilet');
  assert.ok(smokeIn(rooms[2]) >= 1);

  // the marks stand for the floor's devices: the quote matches the rules' count for the same rooms
  const floor = { name: 'Ground Floor', entries: 1, rooms: rooms.map((r) => ({ type: r.type, count: 1, areaSqm: r.areaSqm, label: r.label })) };
  const body = { source: 'LAYOUT', clientId: ctx.client.id, subject: 'Auto marks', region: 'INDIA', brands: {}, calculate: true, ...base };
  const byRules = await ok('sales', 'POST', '/takeoffs', { ...body, floors: [floor] });
  const byMarks = await ok('sales', 'POST', '/takeoffs', { ...body, floors: [{ ...floor, layout: { kind: 'DXF', fileName: 'gf.dxf', imageId: 'x', width: 800, height: 800, marks: res.marks, spots: rooms, symbols } }] });
  const qty = (t: any, c: string) => t.lines.find((l: any) => l.component === c)?.qty;
  for (const c of ['Addressable smoke detector', 'Sounder with strobe', 'Manual call point', 'Ceiling speaker 6W']) assert.equal(qty(byMarks, c), qty(byRules, c), c);
  assert.equal(qty(byMarks, 'IP dome camera'), 3);
  assert.equal(byMarks.floors[0].layout.spots.length, 3, 'the rooms are kept so devices can be placed again');
});

test('cameras go in the entrance, living room, den, passages and kitchen; nothing in bathrooms, even if a rule says so', async () => {
  const rule = await ok('admin', 'POST', '/estimation-rules', { system: 'CCTV', component: 'IP dome camera', basis: 'ROOM', roomTypes: [], qty: 1 });
  const t = await ok('sales', 'POST', '/takeoffs', {
    clientId: ctx.client.id, subject: 'Camera rooms', projectType: 'VILLA', region: 'INDIA', designStandard: 'EN54', systems: ['CCTV', 'FA'], brands: {}, byFloor: true, calculate: true,
    floors: [
      { name: 'Toilets', entries: 0, rooms: [{ type: 'TOILET', count: 4, areaSqm: 6 }] },
      { name: 'Living', entries: 0, rooms: ['LOBBY', 'LIVING', 'STUDY', 'CORRIDOR', 'KITCHEN'].map((type) => ({ type, count: 1, areaSqm: 15 })) },
    ],
  });
  await ok('admin', 'DELETE', `/estimation-rules/${rule.id}`);
  const dome = t.lines.find((l: any) => l.component === 'IP dome camera');
  assert.equal(dome.breakup.Toilets, undefined, 'no cameras in toilets');
  assert.ok(dome.breakup.Living >= 5, 'one each in the entrance, living room, den, passage and kitchen');
  assert.ok(t.lines.filter((l: any) => /detector/i.test(l.component)).every((l: any) => !l.breakup.Toilets), 'no detectors in toilets');
});
