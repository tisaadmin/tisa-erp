/**
 * Proposal PDF for quote-generator quotations: an A3 landscape document in the format of the PT Villa Nairobi ELV proposal,
 * carrying the Tisa logo — cover, cover letter, contents and floor snapshot, design considerations, commercial estimate,
 * bill of quantities, assumptions and exclusions, and a thank-you page. Layout drawings join it in a later phase.
 */
import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { asc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { estimationRules, quotationItems, quotations, takeoffs, type TakeoffLine } from '../db/schema';
import { fmtDate } from '../lib/dates';
import { notFound } from '../lib/http';
import { getCompany } from './company';
import { GENERATOR_SYSTEMS, PROJECT_LEVEL, PROJECT_TYPES, standardLabel } from './estimation';

const W = 1190.55, H = 841.89, M = 48;
/** Tisa brand: the logo's orange, a deeper burnt orange, soft peach tints, charcoal text. */
const ORANGE = '#E8791E', DEEP = '#B85A10', AMBER = '#F09A4E', PEACH = '#FBD9BA', CREAM = '#FFF6EE', SAND = '#F6EFE8', INK = '#2B2B2B', GREY = '#6B6B6B', LINE = '#E9DFD5';

let logoBuf: Buffer | null | undefined;
function logo() {
  if (logoBuf === undefined) { try { logoBuf = fs.readFileSync(path.resolve(__dirname, '../../assets/logo.png')); } catch { logoBuf = null; } }
  return logoBuf;
}

/** What each system is about, for the cover letter and the design considerations page. */
const SYSTEM_TEXT: Record<string, { short: string; lead: string; points: (std: string) => string[] }> = {
  CCTV: { short: 'CCTV', lead: 'IP cameras with H.265 compression keep detail high and storage low, recorded centrally with remote viewing.', points: () => [
    'Cameras cover every entry, exit, lobby and circulation route, with outdoor bullets on the perimeter.',
    'Recording sized for about 30 days at 4 MP with H.265, on surveillance-grade drives.',
    'PoE cameras home-run to the network rack, so one cable carries power and video.'] },
  FA: { short: 'Fire alarm', lead: 'An addressable fire alarm system reports the exact location of every device to one panel.', points: (std) => [
    `Detector spacing to ${std}: smoke detection in rooms and escape routes, heat detection in kitchens, plant and parking.`,
    'Manual call points at every exit, and sounder-strobes so the alarm is heard and seen on every floor.',
    'Loop wiring in fire-survival cable so the system keeps working during a fire.'] },
  PA: { short: 'Public address', lead: 'Zoned public address for announcements, background music and voice evacuation.', points: () => [
    'Ceiling speakers spaced for even sound in every occupied area, horn speakers outdoors and in parking.',
    'Amplifiers sized with spare capacity, and a paging microphone at the security or reception desk.',
    'Can be linked to the fire alarm for automatic evacuation messages.'] },
  ACS: { short: 'Access control', lead: 'Card access on entries and sensitive rooms, managed from one software.', points: () => [
    'Readers, electromagnetic locks and exit switches on every controlled door.',
    'Two-door controllers on the network, with audit trails and time zones in the software.',
    'Doors release automatically on a fire alarm.'] },
  PDN: { short: 'Structured cabling', lead: 'CAT6 structured cabling is the one backbone that every IP system rides on.', points: () => [
    'Data outlets in every room that needs them, plus one for each camera, access point and phone.',
    'Home-run cabling to patch panels in floor racks, with a main rack for the core equipment.',
    'Every outlet labelled and tested before handover.'] },
  NET: { short: 'Network', lead: 'A managed network with PoE switching, Wi-Fi and a firewall, separated by function.', points: () => [
    'Wi-Fi access points placed for coverage in every occupied area, indoor and outdoor.',
    'PoE access switches power cameras, access points and phones from the rack.',
    'A core switch and firewall with separate networks for family, guests, cameras and building systems.'] },
  BMS: { short: 'BMS', lead: 'A building management system to monitor and control HVAC and plant from one screen.', points: () => [
    'DDC controllers in plant and electrical rooms, with room sensors where comfort matters.',
    'Points finalised from the HVAC and MEP equipment schedules.',
    'Open protocols (BACnet / Modbus) for integration with other systems.'] },
  PHY: { short: 'Physical security', lead: 'Physical security measures matched to the risk at each entry point.', points: () => [
    'Vehicle and pedestrian control at the site entries.',
    'Devices selected for the site’s risk level and local regulations.',
    'Integrated with CCTV and access control for one view of each event.'] },
  TEL: { short: 'Telephony', lead: 'An IP-PBX with IP phones for intercom, room-to-room and outside calls.', points: () => [
    'IP phones in every room that needs one, powered from the PoE switches.',
    'SIP trunk ready for outside lines, with voicemail and call groups.',
    'Door stations and intercoms can join the same system.'] },
  AV: { short: 'Audio visual', lead: 'Audio-visual systems for meetings, presentations and entertainment.', points: () => [
    'Displays and conferencing bars sized to each meeting room.',
    'Home theatre with projection and surround sound where planned.',
    'One-touch control and cable management for a clean finish.'] },
  LC: { short: 'Lighting controls', lead: 'Lighting control with scenes, dimming and occupancy sensing.', points: () => [
    'Keypads in each main room for scenes, with dimming modules on the circuits.',
    'Occupancy sensors in toilets, corridors and stores to save energy.',
    'A gateway for app control and integration with other systems.'] },
  FF: { short: 'Fire fighting', lead: 'Sprinkler protection, hose reels and extinguishers to the applicable standard.', points: (std) => [
    `Sprinkler spacing to ${std}, light hazard in occupied rooms and ordinary hazard in kitchens, plant and parking.`,
    'A hose reel on every floor and portable extinguishers spread across each floor.',
    'Final hydraulic design and pump sizing follow the approved drawings.'] },
  GSS: { short: 'Gas suppression', lead: 'Clean-agent gas suppression for server, UPS and electrical rooms.', points: () => [
    'One system per protected room, sized from the room’s volume.',
    'Safe for people and equipment, leaving no residue.',
    'Detection, release and abort controls linked to the fire alarm.'] },
  WLD: { short: 'Water leak detection', lead: 'Water leak detection under raised floors and around plant.', points: () => [
    'Sensing cable around the areas at risk, with a controller in each protected room.',
    'Alarms show the leak location and can be sent to the BMS.',
    'Early warning before water reaches equipment.'] },
  RRS: { short: 'Rodent repellent', lead: 'Ultrasonic rodent repellent to protect cabling and equipment.', points: () => [
    'Transducers spaced to cover each protected room.',
    'Controllers monitor every transducer.',
    'Chemical-free, so it is safe in occupied and technical areas.'] },
};
const sysByName = (name: string | null) => GENERATOR_SYSTEMS.find((s) => s.name === name);
const sysCode = (name: string | null) => sysByName(name)?.code ?? '';

export async function proposalPdf(id: string) {
  const company = await getCompany();
  const q = await db.query.quotations.findFirst({ where: eq(quotations.id, id), with: { items: { orderBy: [asc(quotationItems.sortOrder)] }, client: true, lead: true, site: true } });
  if (!q) throw notFound('Quotation');
  const t = q.takeoffId ? await db.query.takeoffs.findFirst({ where: eq(takeoffs.id, q.takeoffId) }) : null;

  const cur = q.currency === 'INR' ? 'INR' : q.currency === 'USD' ? 'US$' : q.currency;
  const fmt = (n: number, d = 0) => `${cur} ${Number(n).toLocaleString(q.currency === 'INR' ? 'en-IN' : 'en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  const num = (n: number) => Number(n).toLocaleString(q.currency === 'INR' ? 'en-IN' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const project = q.subject || q.site?.name || q.client?.name || q.lead?.companyName || 'Project';
  const place = q.site?.city || q.client?.city || q.lead?.city || '';
  const projectLine = [project, place].filter(Boolean).join(', ');
  const forName = q.client?.contactName || q.lead?.contactName || q.client?.name || q.lead?.companyName || '';
  const forOrg = q.client?.name || q.lead?.companyName || '';
  const rev = `R${String(q.revision).padStart(2, '0')}`;
  const date = fmtDate(q.date);
  const std = standardLabel(q.designStandard);
  const ptype = PROJECT_TYPES.find((p) => p.value === q.projectType)?.label ?? '';

  // systems in print order, with their lines and values
  const names: string[] = [];
  for (const it of q.items) if (!names.includes(it.system ?? '')) names.push(it.system ?? '');
  names.sort((a, b) => (sysByName(a) ? GENERATOR_SYSTEMS.indexOf(sysByName(a)!) : 99) - (sysByName(b) ? GENERATOR_SYSTEMS.indexOf(sysByName(b)!) : 99));
  const systems = names.map((name) => {
    const lines = q.items.filter((i) => (i.system ?? '') === name);
    const supply = lines.reduce((s, l) => s + Number(l.qty) * Number(l.supplyRate ?? l.rate), 0);
    const install = lines.reduce((s, l) => s + Number(l.qty) * Number(l.installRate ?? 0), 0);
    return { name: name || 'Other items', code: sysCode(name), lines, supply, install };
  });
  const supplyTotal = systems.reduce((s, x) => s + x.supply, 0), installTotal = systems.reduce((s, x) => s + x.install, 0);

  // components and floors (from the takeoff when there is one)
  type Comp = { system: string; label: string; unit: string; qty: number; breakup: Record<string, number>; derived: boolean };
  // a component that only follows others (cable per device, junction box per camera …) is an accessory, not a headline device
  const ruleIds = [...new Set((t?.lines ?? []).flatMap((l) => l.ruleIds))];
  const basis = new Map(ruleIds.length ? (await db.select({ id: estimationRules.id, basis: estimationRules.basis }).from(estimationRules).where(inArray(estimationRules.id, ruleIds))).map((x) => [x.id, x.basis]) : []);
  const comps: Comp[] = t
    ? t.lines.filter((l: TakeoffLine) => l.qty > 0).map((l) => ({
      system: l.system, label: l.component, unit: l.unit, qty: l.qty, breakup: l.breakup ?? {},
      derived: !!l.manual || (l.ruleIds.length > 0 && l.ruleIds.every((id) => basis.get(id) === 'COMPONENT')),
    }))
    : q.items.map((l) => ({ system: sysCode(l.system), label: l.description, unit: l.unit, qty: Number(l.qty), breakup: (l.breakup as Record<string, number>) ?? {}, derived: false }));
  const floorNames = t ? t.floors.map((f) => f.name) : [...new Set(comps.flatMap((c) => Object.keys(c.breakup)))].filter((f) => f !== PROJECT_LEVEL);
  const countable = comps.filter((c) => !c.derived && !/^(m|mtr|meter|metre|rmt|set|lot|ls)$/i.test(c.unit) && Object.keys(c.breakup).some((k) => k !== PROJECT_LEVEL));
  const picks: Comp[] = [];
  for (const code of GENERATOR_SYSTEMS.map((s) => s.code)) {
    const top = countable.filter((c) => c.system === code).sort((a, b) => b.qty - a.qty)[0];
    if (top) picks.push(top);
  }
  for (const c of [...countable].sort((a, b) => b.qty - a.qty)) if (picks.length < 6 && !picks.includes(c)) picks.push(c);
  const keyStats = [...picks].sort((a, b) => b.qty - a.qty).slice(0, 6);

  const doc = new PDFDocument({ size: 'A3', layout: 'landscape', margin: 0, bufferPages: true, autoFirstPage: false, info: { Title: `${project} — Proposal ${rev}`, Author: company.legalName || company.name } });
  const companyName = company.legalName || company.name;

  // ── helpers ──
  const header = (title: string, sub: string) => {
    doc.rect(0, 0, W, 6).fill(ORANGE);
    const img = logo();
    if (img) doc.image(img, M, 26, { fit: [74, 32] });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(24).text(title, M + 92, 26, { lineBreak: false });
    doc.fillColor(GREY).font('Helvetica').fontSize(10.5).text(sub, M + 92, 56, { lineBreak: false });
    doc.fillColor(GREY).font('Helvetica-Bold').fontSize(8).text(projectLine.toUpperCase(), W - M - 400, 30, { width: 400, align: 'right' });
    doc.font('Helvetica').fontSize(8).text(`Proposal  |  ${rev}  |  ${date}`, W - M - 400, 44, { width: 400, align: 'right' });
    doc.moveTo(M, 84).lineTo(W - M, 84).lineWidth(0.6).strokeColor(LINE).stroke();
  };
  const newPage = (title: string, sub: string) => { doc.addPage(); header(title, sub); return 110; };
  const card = (x: number, y: number, w: number, h: number, fill = SAND) => doc.roundedRect(x, y, w, h, 10).fill(fill);
  const para = (text: string, x: number, y: number, w: number, size = 10.5, font = 'Helvetica', color = INK) => {
    doc.font(font).fontSize(size).fillColor(color).text(text, x, y, { width: w, lineGap: 3 });
    return doc.y;
  };

  // ── 1. cover ──
  doc.addPage();
  doc.rect(0, 0, W, H).fill(CREAM);
  const px = W * 0.56;
  doc.save().moveTo(px - 70, 0).lineTo(W, 0).lineTo(W, H).lineTo(px + 40, H).closePath().fill(AMBER).restore();
  doc.save();
  for (const r of [90, 170, 250, 330, 410]) doc.circle(W * 0.84, H * 0.3, r).lineWidth(0.8).strokeColor('#FFFFFF').strokeOpacity(0.55).stroke();
  doc.restore();
  doc.circle(W * 0.84, H * 0.3, 16).fill(DEEP);
  const img = logo();
  if (img) doc.image(img, M + 10, 70, { fit: [220, 90] });
  doc.fillColor(INK).font('Helvetica').fontSize(10).text(companyName, M + 10, 172);
  doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(`SOLUTION PROPOSAL  •  ${rev}  •  ${date.toUpperCase()}`, M + 10, 310);
  const title = systems.some((s) => ['FA', 'FF', 'GSS'].includes(s.code)) && systems.some((s) => ['CCTV', 'NET', 'PDN', 'ACS'].includes(s.code))
    ? 'Integrated Building Systems' : 'Integrated ELV Systems';
  doc.font('Helvetica-Bold').fontSize(46).fillColor(INK).text(title, M + 10, 336, { width: px - M - 120, lineGap: -4 });
  doc.font('Helvetica').fontSize(15).fillColor('#444444').text(systems.map((s) => SYSTEM_TEXT[s.code]?.short ?? s.name).join('  ·  '), M + 10, doc.y + 10, { width: px - M - 120 });
  let cy = doc.y + 22;
  doc.moveTo(M + 10, cy).lineTo(M + 110, cy).lineWidth(1.5).strokeColor(INK).stroke();
  doc.font('Helvetica-Bold').fontSize(17).fillColor(INK).text(projectLine, M + 10, cy + 18, { width: px - M - 120 });
  if (forName) doc.font('Helvetica').fontSize(10.5).fillColor('#444444').text(`Prepared for ${forName}${forOrg && forOrg !== forName ? `, ${forOrg}` : ''}`, M + 10, doc.y + 4);
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(INK).text(companyName, M + 10, H - 80);
  doc.font('Helvetica').fontSize(8).fillColor(GREY).text('Confidential. Prepared exclusively for the client and project team.', M + 10, H - 66);
  cy = H - 300;
  for (const s of keyStats.slice(0, 4)) {
    doc.font('Helvetica-Bold').fontSize(30).fillColor('#FFFFFF').text(String(s.qty), W - 380, cy, { width: 90, align: 'right' });
    doc.font('Helvetica-Bold').fontSize(10).text(s.label, W - 280, cy + 12, { width: 240 });
    cy += 52;
  }
  if (floorNames.length) {
    doc.font('Helvetica-Bold').fontSize(30).fillColor('#FFFFFF').text(String(floorNames.length), W - 380, cy, { width: 90, align: 'right' });
    doc.font('Helvetica-Bold').fontSize(10).text(floorNames.length === 1 ? 'Floor, one design' : 'Floors, one design', W - 280, cy + 12, { width: 240 });
  }

  // ── 2. cover letter ──
  let y = newPage('Cover Letter', 'Solution design and key considerations');
  const colW = 690, gx = M + colW + 50, gw = W - M - gx;
  y = para(date, M, y, colW, 10.5);
  y = para([forName, forOrg !== forName ? forOrg : null, project, place].filter(Boolean).join('\n'), M, y + 12, colW);
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(`Subject:  ${title} for ${project} — Solution Proposal (${rev})`, M, y + 12, { width: colW });
  y = para(`Dear ${forName || 'Sir / Madam'},`, M, doc.y + 14, colW);
  const floorsText = floorNames.length ? ` across ${floorNames.length} floor${floorNames.length > 1 ? 's' : ''} (${floorNames.join(', ')})` : '';
  y = para(`Thank you for the opportunity to propose the ${systems.length > 1 ? `${systems.length} systems` : 'system'} for your ${ptype ? `${ptype.toLowerCase()} ` : ''}project. This document brings together the design${floorsText} and our commercial offer, with supply and installation priced separately.${std ? ` Fire and life-safety quantities follow ${std}.` : ''}`, M, y + 10, colW);
  for (const s of systems) {
    const top = comps.filter((c) => c.system === s.code && !c.derived && !/^(m|mtr|rmt)$/i.test(c.unit)).sort((a, b) => b.qty - a.qty).slice(0, 3);
    const counts = top.length ? `${top.map((c) => `${c.qty} × ${c.label}`).join(', ')}. ` : '';
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(`${s.name}. `, M, y + 8, { width: colW, continued: true, lineGap: 3 })
      .font('Helvetica').text(`${counts}${SYSTEM_TEXT[s.code]?.lead ?? ''}`, { lineGap: 3 });
    y = doc.y;
    if (y > H - 190) break;
  }
  y = para('We would welcome the opportunity to walk you through this proposal, and to schedule a site survey to finalise device positions before execution.', M, y + 10, colW);
  y = para('Yours sincerely,', M, y + 10, colW);
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(`For ${companyName}`, M, H - 130);
  doc.moveTo(M, H - 92).lineTo(M + 200, H - 92).lineWidth(0.6).strokeColor(INK).stroke();
  doc.font('Helvetica').fontSize(9).fillColor(GREY).text('Authorised Signatory', M, H - 86);
  // at a glance
  card(gx, 100, gw, H - 160, CREAM);
  doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text('The proposal at a glance', gx + 22, 122);
  let gy = 156;
  const glance: [string, string, string][] = keyStats.slice(0, 5).map((c) => [String(c.qty), c.label, GENERATOR_SYSTEMS.find((s) => s.code === c.system)?.name ?? '']);
  if (floorNames.length) glance.push([String(floorNames.length), 'Floors covered', floorNames.join(', ')]);
  for (const [n, l, sub] of glance) {
    doc.font('Helvetica-Bold').fontSize(26).fillColor(ORANGE).text(n, gx + 22, gy, { width: 70 });
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(l, gx + 100, gy + 4, { width: gw - 122 });
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text(sub, gx + 100, doc.y + 2, { width: gw - 122 });
    gy += 54;
  }
  gy += 6;
  doc.moveTo(gx + 22, gy).lineTo(gx + gw - 22, gy).lineWidth(0.5).strokeColor(LINE).stroke();
  doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(`Investment (${q.currency === 'INR' ? 'excluding GST' : 'excluding taxes & duties'})`, gx + 22, gy + 12);
  const row = (l: string, v: string, yy: number, bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor(bold ? INK : GREY).text(l, gx + 22, yy);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(v, gx + 22, yy, { width: gw - 44, align: 'right' });
  };
  row('Supply', fmt(supplyTotal), gy + 32); row('Installation', fmt(installTotal), gy + 48); row('Total', fmt(supplyTotal + installTotal), gy + 66, true);

  // ── 3. contents & snapshot ──
  y = newPage('Contents & Project Snapshot', 'What this document covers and what is being delivered, floor by floor');
  const contents: [string, string][] = [
    ['Cover letter', 'Solution design and key considerations'], ['Contents & project snapshot', 'Devices floor by floor'],
    ['Design considerations', 'The thinking behind each system'], ['Commercial estimate', 'Value by system, supply and installation'],
    ['Bill of quantities', 'Every line with supply and installation rates'], ['Assumptions & exclusions', 'What the proposal is based on and what it leaves out'],
  ];
  contents.forEach(([a, b], i) => {
    const yy = y + i * 62;
    doc.font('Helvetica-Bold').fontSize(20).fillColor(ORANGE).text(String(i + 1).padStart(2, '0'), M, yy);
    doc.font('Helvetica-Bold').fontSize(11.5).fillColor(INK).text(a, M + 52, yy + 2);
    doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(b, M + 52, yy + 19);
    doc.moveTo(M + 52, yy + 40).lineTo(M + 380, yy + 40).lineWidth(0.5).strokeColor(LINE).stroke();
  });
  const tx = M + 440, tw = W - M - tx;
  doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text('Device summary by floor', tx, y);
  doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(t ? `From the ${t.source.toLowerCase()} on takeoff ${t.number}` : 'From the bill of quantities', tx, doc.y + 2);
  const cols = picks.slice(0, 6);
  let ty = doc.y + 12;
  if (cols.length && floorNames.length) {
    const firstW = 190, cw = (tw - firstW) / cols.length;
    doc.rect(tx, ty, tw, 40).fill(INK);
    cols.forEach((c, i) => doc.font('Helvetica-Bold').fontSize(8).fillColor('#FFFFFF').text(c.label, tx + firstW + i * cw + 4, ty + 9, { width: cw - 8, align: 'center', height: 30 }));
    ty += 40;
    const rowsF = [...floorNames, ...(cols.some((c) => c.breakup[PROJECT_LEVEL]) ? [PROJECT_LEVEL] : [])];
    rowsF.forEach((f) => {
      doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(f === PROJECT_LEVEL ? 'Common / central' : f, tx + 12, ty + 11, { width: firstW - 16 });
      cols.forEach((c, i) => doc.font('Helvetica').fontSize(9).fillColor(INK).text(c.breakup[f] ? String(c.breakup[f]) : '–', tx + firstW + i * cw, ty + 11, { width: cw, align: 'center' }));
      ty += 32;
      doc.moveTo(tx, ty).lineTo(tx + tw, ty).lineWidth(0.5).strokeColor(LINE).stroke();
    });
    doc.rect(tx, ty, tw, 32).fill(AMBER);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text('Total', tx + 12, ty + 11);
    cols.forEach((c, i) => doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(String(c.qty), tx + firstW + i * cw, ty + 11, { width: cw, align: 'center' }));
    ty += 52;
  }
  doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text('Also included in the offer', tx, ty);
  ty = doc.y + 10;
  for (const s of systems) {
    const others = comps.filter((c) => c.system === s.code && !cols.includes(c)).map((c) => `${c.qty} ${c.unit === 'Nos' ? '×' : c.unit} ${c.label}`);
    if (!others.length) continue;
    doc.circle(tx + 4, ty + 5, 2.5).fill(ORANGE);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(s.name, tx + 14, ty, { width: 170 });
    doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(others.join(', '), tx + 190, ty, { width: tw - 190 });
    ty = Math.max(doc.y, ty + 12) + 8;
    if (ty > H - 80) break;
  }

  // ── 4. design considerations ──
  y = newPage('Design Considerations', 'The thinking behind each system');
  const perRow = 3, cw2 = (W - 2 * M - (perRow - 1) * 22) / perRow;
  let ch = 0;
  systems.filter((s) => SYSTEM_TEXT[s.code]).forEach((s, i) => {
    if (i && i % perRow === 0) { y += ch + 22; ch = 0; }
    if (y > H - 220) { y = newPage('Design Considerations (continued)', 'The thinking behind each system'); }
    const x = M + (i % perRow) * (cw2 + 22);
    const pts = SYSTEM_TEXT[s.code].points(std || 'the applicable standard');
    doc.font('Helvetica').fontSize(9.5);
    const h = 56 + pts.reduce((a, p) => a + doc.heightOfString(p, { width: cw2 - 52, lineGap: 2 }) + 8, 0);
    ch = Math.max(ch, h);
    card(x, y, cw2, h);
    doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text(s.name, x + 20, y + 18, { width: cw2 - 40 });
    let py = y + 46;
    for (const p of pts) {
      doc.circle(x + 26, py + 5, 2.5).fill(ORANGE);
      doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(p, x + 36, py, { width: cw2 - 52, lineGap: 2 });
      py = doc.y + 8;
    }
  });

  // ── 5. commercial estimate ──
  y = newPage('Commercial Estimate', `Value by system  |  ${q.currency === 'INR' ? 'INR, GST extra as applicable' : `US$ at 1 US$ = INR ${Number(q.exchangeRate ?? 0).toLocaleString('en-IN')}  |  exclusive of taxes & duties`}`);
  const per = 4, bw = (W - 2 * M - (per - 1) * 18) / per, bh = 190;
  const boxRows = Math.ceil(systems.length / per);
  const availH = H - y - 230;
  const bh2 = boxRows > 0 ? Math.min(bh, (availH - (boxRows - 1) * 18) / boxRows) : bh;
  systems.forEach((s, i) => {
    const x = M + (i % per) * (bw + 18), yy = y + Math.floor(i / per) * (bh2 + 18);
    card(x, yy, bw, bh2);
    doc.font('Helvetica-Bold').fontSize(bh2 < 90 ? 11 : 14).fillColor(INK).text(s.name, x + 18, yy + 14, { width: bw - 36 });
    if (bh2 >= 110) {
      const main = comps.filter((c) => c.system === s.code && !c.derived).sort((a, b) => b.qty - a.qty).slice(0, 3).map((c) => `${c.qty} × ${c.label}`).join(', ');
      if (main) doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(main, x + 18, doc.y + 6, { width: bw - 36, height: bh2 - 90 });
    }
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text(`Supply ${fmt(s.supply)}  ·  Installation ${fmt(s.install)}`, x + 18, yy + bh2 - 40, { width: bw - 36 });
    doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(fmt(s.supply + s.install), x + 18, yy + bh2 - 24, { width: bw - 36 });
  });
  const ty2 = H - 210, half = (W - 2 * M - 22) / 2;
  card(M, ty2, half, 160, PEACH);
  card(M + half + 22, ty2, half, 160, AMBER);
  for (const [x, v, l] of [[M, supplyTotal, 'Grand Total (Hardware Supply)'], [M + half + 22, installTotal, 'Grand Total (Installation Services)']] as const) {
    doc.font('Helvetica-Bold').fontSize(30).fillColor(INK).text(fmt(v), x + 26, ty2 + 24, { width: half - 200 });
    doc.font('Helvetica').fontSize(9).fillColor(INK).text(q.currency === 'INR' ? 'GST extra as applicable' : 'Exclusive of taxes & duties', x + half - 210, ty2 + 30, { width: 184, align: 'right' });
    doc.font('Helvetica').fontSize(12).fillColor(INK).text(l, x + 26, ty2 + 124);
  }

  // ── 6. bill of quantities ──
  const bcols = [
    { k: 'sr', l: 'Sr.', w: 40, a: 'center' }, { k: 'd', l: 'Description', w: 470, a: 'left' }, { k: 'u', l: 'Unit', w: 50, a: 'center' }, { k: 'q', l: 'Qty', w: 60, a: 'right' },
    { k: 'sRate', l: `Supply rate (${cur})`, w: 100, a: 'right' }, { k: 'iRate', l: `Install rate (${cur})`, w: 100, a: 'right' },
    { k: 'sAmt', l: `Supply amount (${cur})`, w: 137, a: 'right' }, { k: 'iAmt', l: `Install amount (${cur})`, w: 137.5, a: 'right' },
  ] as const;
  const bHead = (yy: number) => {
    doc.rect(M, yy, W - 2 * M, 30).fill(INK);
    let x = M;
    for (const c of bcols) { doc.font('Helvetica-Bold').fontSize(8).fillColor('#FFFFFF').text(c.l, x + 6, yy + 10, { width: c.w - 12, align: c.a }); x += c.w; }
    return yy + 30;
  };
  y = bHead(newPage('Bill of Quantities', `Supply and installation rates per unit  |  ${q.currency === 'INR' ? 'INR, GST extra' : 'US$, exclusive of taxes & duties'}`));
  let sr = 0;
  for (const s of systems) {
    if (y > H - 120) y = bHead(newPage('Bill of Quantities (continued)', 'Supply and installation rates per unit'));
    doc.rect(M, y, W - 2 * M, 24).fill(PEACH);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(s.name, M + 10, y + 8);
    y += 24;
    for (const l of s.lines) {
      const vals: Record<string, string> = {
        sr: String(++sr), d: l.description, u: l.unit, q: String(Number(l.qty)), sRate: num(Number(l.supplyRate ?? l.rate)), iRate: num(Number(l.installRate ?? 0)),
        sAmt: num(Number(l.qty) * Number(l.supplyRate ?? l.rate)), iAmt: num(Number(l.qty) * Number(l.installRate ?? 0)),
      };
      doc.font('Helvetica').fontSize(8.5);
      const rh = Math.max(20, doc.heightOfString(vals.d, { width: bcols[1].w - 12 }) + 10);
      if (y + rh > H - 70) { y = bHead(newPage('Bill of Quantities (continued)', 'Supply and installation rates per unit')); }
      let x = M;
      for (const c of bcols) { doc.font('Helvetica').fontSize(8.5).fillColor(INK).text(vals[c.k], x + 6, y + 6, { width: c.w - 12, align: c.a }); x += c.w; }
      y += rh;
      doc.moveTo(M, y).lineTo(W - M, y).lineWidth(0.4).strokeColor(LINE).stroke();
    }
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(INK).text(`${s.name} total`, M + 50, y + 6);
    const xs = M + bcols.slice(0, 6).reduce((a, c) => a + c.w, 0);
    doc.text(num(s.supply), xs + 6, y + 6, { width: bcols[6].w - 12, align: 'right' });
    doc.text(num(s.install), xs + bcols[6].w + 6, y + 6, { width: bcols[7].w - 12, align: 'right' });
    y += 26;
  }
  if (y > H - 150) y = newPage('Bill of Quantities (continued)', 'Totals');
  const tot: [string, number][] = [['Supply', supplyTotal], ['Installation', installTotal], ['Total before tax', Number(q.taxable)]];
  if (Number(q.cgst)) tot.push(['CGST', Number(q.cgst)], ['SGST', Number(q.sgst)]);
  if (Number(q.igst)) tot.push(['IGST', Number(q.igst)]);
  if (Number(q.roundOff)) tot.push(['Round off', Number(q.roundOff)]);
  tot.push([q.currency === 'INR' ? 'Grand total (with GST)' : 'Grand total', Number(q.total)]);
  for (const [l, v] of tot) {
    const last = l.startsWith('Grand');
    doc.font(last ? 'Helvetica-Bold' : 'Helvetica').fontSize(last ? 11 : 9.5).fillColor(INK).text(l, W - M - 420, y + 4, { width: 220 });
    doc.text(fmt(v, 2), W - M - 200, y + 4, { width: 200, align: 'right' });
    y += last ? 22 : 17;
  }

  // ── 7. assumptions & exclusions ──
  y = newPage('Assumptions & Exclusions', 'So that the scope is clear for everyone');
  const assumptions = [
    t ? `Quantities are worked out from the ${t.source.toLowerCase()} on takeoff ${t.number}${std ? ` and the ${std} design norms` : ''}. Final quantities follow the approved drawings and a site survey.` : 'Quantities are as listed in the bill of quantities.',
    `Prices are valid until ${fmtDate(q.validUntil) || '30 days from the date of this proposal'}.`,
    q.currency === 'INR' ? 'Prices are in Indian Rupees. GST is extra as applicable.' : `Prices are in US$ at 1 US$ = INR ${Number(q.exchangeRate ?? 0).toLocaleString('en-IN')}, exclusive of local taxes, duties and freight.`,
    'Installation covers installing, testing and commissioning the equipment supplied under this proposal.',
    ...(q.paymentTerms?.length ? [`Payment: ${q.paymentTerms.map((p) => `${p.percent}% ${p.stage.toLowerCase()}`).join(', ')}.`] : []),
  ];
  const exclusions = [
    'Civil work, core cutting, false-ceiling opening and making good.', 'Raw power points, earthing and electrical work up to each device.',
    'Scaffolding and access equipment for work above 4 m.', 'Statutory approvals and authority fees.', 'Internet connectivity and service provider charges.',
    'Anything not listed in the bill of quantities.',
  ];
  const hw = (W - 2 * M - 22) / 2;
  for (const [i, [ttl, list]] of ([['What this proposal assumes', assumptions], ['Not covered in this proposal', exclusions]] as const).entries()) {
    const x = M + i * (hw + 22);
    card(x, y, hw, 360);
    doc.font('Helvetica-Bold').fontSize(14).fillColor(INK).text(ttl, x + 24, y + 22);
    let py = y + 58;
    for (const p of list) {
      doc.circle(x + 30, py + 5, 2.5).fill(ORANGE);
      doc.font('Helvetica').fontSize(10).fillColor(INK).text(p, x + 42, py, { width: hw - 66, lineGap: 2 });
      py = doc.y + 9;
    }
  }
  if (q.terms) {
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text('Terms', M, y + 382);
    doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(q.terms, M, doc.y + 6, { width: W - 2 * M, lineGap: 2, height: H - doc.y - 70 });
  }

  // ── 8. thank you ──
  doc.addPage();
  doc.rect(0, 0, W, H).fill(CREAM);
  doc.save();
  for (const r of [120, 220, 320, 420]) doc.circle(W / 2, H / 2, r).lineWidth(0.8).strokeColor(AMBER).strokeOpacity(0.6).stroke();
  doc.restore();
  if (img) doc.image(img, W / 2 - 120, H / 2 - 150, { fit: [240, 100], align: 'center' });
  doc.font('Helvetica-Bold').fontSize(40).fillColor(INK).text('Thank you', 0, H / 2 - 20, { width: W, align: 'center' });
  doc.font('Helvetica').fontSize(12).fillColor(GREY).text('Integrated ELV  •  Security  •  Networks  •  Automation', 0, H / 2 + 34, { width: W, align: 'center' });
  const contact = [company.phone, company.email, company.website].filter(Boolean).join('   |   ');
  doc.font('Helvetica').fontSize(10).fillColor(INK).text(companyName, 0, H - 110, { width: W, align: 'center' });
  if (contact) doc.fontSize(9).fillColor(GREY).text(contact, 0, H - 92, { width: W, align: 'center' });

  // footers on the inner pages
  const range = doc.bufferedPageRange();
  for (let i = 1; i < range.count - 1; i++) {
    doc.switchToPage(i);
    doc.font('Helvetica').fontSize(7.5).fillColor(GREY).text(`${companyName}  ·  Confidential  ·  prepared for ${forName || forOrg || project}`, M, H - 30, { lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(8).fillColor(INK).text(String(i).padStart(2, '0'), W - M - 30, H - 30, { width: 30, align: 'right', lineBreak: false });
    doc.circle(W - M - 60, H - 26, 2.5).fill(AMBER); doc.circle(W - M - 52, H - 26, 2.5).fill(ORANGE); doc.circle(W - M - 44, H - 26, 2.5).fill(DEEP);
  }
  return { doc, filename: `${project.replace(/[^\w-]+/g, '_')}_Proposal_${rev}.pdf` };
}
