/**
 * Proposal PDF for quote-generator quotations: an A4 document, landscape or portrait, in the format of the PT Villa Nairobi ELV proposal,
 * carrying the Tisa logo — cover, cover letter, contents and floor snapshot, design considerations, commercial estimate,
 * bill of quantities, assumptions and exclusions, and a thank-you page. Layout drawings follow, with each device shown by its symbol.
 */
import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { asc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { attachments, estimationRules, quotationItems, quotations, takeoffs, type TakeoffLayout, type TakeoffLine } from '../db/schema';
import { deviceIcon } from '../lib/deviceIcons';
import { absPath } from '../lib/files';
import { fmtDate } from '../lib/dates';
import { notFound } from '../lib/http';
import { getCompany } from './company';
import { generatorConfig } from './generatorConfig';
import { GENERATOR_SYSTEMS, PROJECT_LEVEL, PROJECT_TYPES, standardLabel } from './estimation';

const M = 48;
export type ProposalLayout = 'landscape' | 'portrait';
/** Tisa brand: the logo's orange, a deeper burnt orange, soft peach tints, charcoal text. */
const ORANGE = '#E8791E', DEEP = '#B85A10', AMBER = '#F09A4E', PEACH = '#FBD9BA', CREAM = '#FFF6EE', SAND = '#F6EFE8', INK = '#2B2B2B', GREY = '#6B6B6B', LINE = '#E9DFD5';

let logoBuf: Buffer | null | undefined;
function logo() {
  if (logoBuf === undefined) { try { logoBuf = fs.readFileSync(path.resolve(__dirname, '../../assets/logo.png')); } catch { logoBuf = null; } }
  return logoBuf;
}

/** Short names for the cover; the wording for each system comes from Settings → Quote Generator. */
const SHORT: Record<string, string> = { CCTV: 'CCTV', FA: 'Fire alarm', PA: 'Public address', ACS: 'Access control', PDN: 'Structured cabling', NET: 'Network', BMS: 'BMS', PHY: 'Physical security', TEL: 'Telephony', AV: 'Audio visual', LC: 'Lighting controls', FF: 'Fire fighting', GSS: 'Gas suppression', WLD: 'Water leak detection', RRS: 'Rodent repellent' };
const sysByName = (name: string | null) => GENERATOR_SYSTEMS.find((s) => s.name === name);
const sysCode = (name: string | null) => sysByName(name)?.code ?? '';

export async function proposalPdf(id: string, layoutIn?: ProposalLayout) {
  const cfg = await generatorConfig();
  const layout = layoutIn ?? cfg.defaults.layout;
  const P = layout === 'portrait';
  // A4 sheet. Pages are drawn on a slightly larger canvas (W × H) and scaled by S onto the sheet, so the type
  // comes out at a comfortable A4 size (10.5 pt body → 8.6 pt) while the layout keeps its proportions.
  const S = 0.82, sheetW = P ? 595.28 : 841.89, sheetH = P ? 841.89 : 595.28;
  const W = sheetW / S, H = sheetH / S;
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
  // floor by floor only when the takeoff asks for it; otherwise the proposal speaks in project totals
  const byFloor = t ? t.byFloor : q.items.some((l) => l.breakup && Object.keys(l.breakup as object).length);
  const floorNames = !byFloor ? [] : t ? t.floors.map((f) => f.name) : [...new Set(comps.flatMap((c) => Object.keys(c.breakup)))].filter((f) => f !== PROJECT_LEVEL);
  const countable = comps.filter((c) => !c.derived && !/^(m|mtr|meter|metre|rmt|set|lot|ls)$/i.test(c.unit) && (!byFloor || Object.keys(c.breakup).some((k) => k !== PROJECT_LEVEL)));
  const picks: Comp[] = [];
  for (const code of GENERATOR_SYSTEMS.map((s) => s.code)) {
    const top = countable.filter((c) => c.system === code).sort((a, b) => b.qty - a.qty)[0];
    if (top) picks.push(top);
  }
  for (const c of [...countable].sort((a, b) => b.qty - a.qty)) if (picks.length < 6 && !picks.includes(c)) picks.push(c);
  const keyStats = [...picks].sort((a, b) => b.qty - a.qty).slice(0, 6);

  const doc = new PDFDocument({ size: 'A4', layout, margin: 0, bufferPages: true, autoFirstPage: false, info: { Title: `${project} — Proposal ${rev}`, Author: company.legalName || company.name } });
  const companyName = company.legalName || company.name;
  // every page: scale the canvas onto the sheet, and let text use the whole canvas before wrapping or breaking
  doc.on('pageAdded', () => {
    doc.page.margins = { top: 0, left: 0, right: sheetW - W, bottom: sheetH - H };
    doc.scale(S);
  });

  // ── helpers ──
  const header = (title: string, sub: string) => {
    doc.rect(0, 0, W, 6).fill(ORANGE);
    const img = logo();
    if (img) doc.image(img, M, 26, { fit: [74, 32] });
    const rw = P ? 220 : 340;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(P ? 20 : 24).text(title, M + 92, P ? 28 : 26, { lineBreak: false });
    doc.fillColor(GREY).font('Helvetica').fontSize(P ? 9.5 : 10.5).text(sub, M + 92, 56, { width: W - 2 * M - 92, height: 14, lineBreak: false, ellipsis: true });
    doc.fillColor(GREY).font('Helvetica-Bold').fontSize(8).text(projectLine.toUpperCase(), W - M - rw, 30, { width: rw, align: 'right', height: 10, ellipsis: true });
    doc.font('Helvetica').fontSize(8).text(`Proposal  |  ${rev}  |  ${date}`, W - M - rw, 44, { width: rw, align: 'right' });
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
  // landscape: an amber panel down the right; portrait: an amber band across the foot
  const px = P ? W : W * 0.56, textW = P ? W - 2 * M - 20 : px - M - 120;
  const [ox, oy] = P ? [W * 0.8, H * 0.8] : [W * 0.84, H * 0.3];
  if (P) doc.save().moveTo(0, H * 0.68).lineTo(W, H * 0.6).lineTo(W, H).lineTo(0, H).closePath().fill(AMBER).restore();
  else doc.save().moveTo(px - 70, 0).lineTo(W, 0).lineTo(W, H).lineTo(px + 40, H).closePath().fill(AMBER).restore();
  doc.save();
  if (P) doc.rect(0, 0, W, H).clip();
  for (const r of [90, 170, 250, 330, 410]) doc.circle(ox, oy, r).lineWidth(0.8).strokeColor('#FFFFFF').strokeOpacity(0.55).stroke();
  doc.restore();
  doc.circle(ox, oy, 16).fill(DEEP);
  const img = logo();
  if (img) doc.image(img, M + 10, 70, { fit: [220, 90] });
  doc.fillColor(INK).font('Helvetica').fontSize(10).text(companyName, M + 10, 172);
  doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(`SOLUTION PROPOSAL  •  ${rev}  •  ${date.toUpperCase()}`, M + 10, 310);
  const title = systems.some((s) => ['FA', 'FF', 'GSS'].includes(s.code)) && systems.some((s) => ['CCTV', 'NET', 'PDN', 'ACS'].includes(s.code))
    ? 'Integrated Building Systems' : 'Integrated ELV Systems';
  doc.font('Helvetica-Bold').fontSize(46).fillColor(INK).text(title, M + 10, 336, { width: textW, lineGap: -4 });
  doc.font('Helvetica').fontSize(15).fillColor('#444444').text(systems.map((s) => SHORT[s.code] ?? s.name).join('  ·  '), M + 10, doc.y + 10, { width: textW });
  let cy = doc.y + 22;
  doc.moveTo(M + 10, cy).lineTo(M + 110, cy).lineWidth(1.5).strokeColor(INK).stroke();
  doc.font('Helvetica-Bold').fontSize(17).fillColor(INK).text(projectLine, M + 10, cy + 18, { width: textW });
  if (forName) doc.font('Helvetica').fontSize(10.5).fillColor('#444444').text(`Prepared for ${forName}${forOrg && forOrg !== forName ? `, ${forOrg}` : ''}`, M + 10, doc.y + 4);
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(INK).text(companyName, M + 10, H - 80);
  doc.font('Helvetica').fontSize(8).fillColor(GREY).text('Confidential. Prepared exclusively for the client and project team.', M + 10, H - 66);
  const coverStats: [string, string][] = keyStats.slice(0, 4).map((s) => [String(s.qty), s.label]);
  if (floorNames.length) coverStats.push([String(floorNames.length), floorNames.length === 1 ? 'Floor, one design' : 'Floors, one design']);
  coverStats.forEach(([n, l], i) => {
    // portrait: two columns in the amber band; landscape: one column in the panel
    const sx = P ? M + 10 + (i % 2) * 320 : W - 360, sy = P ? H * 0.71 + Math.floor(i / 2) * 56 : H - 300 + i * 52;
    doc.font('Helvetica-Bold').fontSize(30).fillColor('#FFFFFF').text(n, sx, sy, { width: 90, align: 'right' });
    doc.font('Helvetica-Bold').fontSize(10).text(l, sx + 100, sy + 12, { width: P ? 200 : 210 });
  });

  // ── 2. cover letter ──
  let y = newPage('Cover Letter', 'Solution design and key considerations');
  // landscape: the letter on the left and the at-a-glance card on the right; portrait: the card runs across the foot
  const colW = P ? W - 2 * M : Math.round(W * 0.64), gx = P ? M : M + colW + 30, gw = W - M - gx;
  // the signature follows the letter; in portrait the at-a-glance card follows the signature (between H − 380 and H − 290)
  const glanceH = P ? 250 : H - 160;
  const letterEnd = P ? H - 432 : H - 205;
  y = para(date, M, y, colW, 10.5);
  y = para([forName, forOrg !== forName ? forOrg : null, project, place].filter(Boolean).join('\n'), M, y + 12, colW);
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(`Subject:  ${title} for ${project} — Solution Proposal (${rev})`, M, y + 12, { width: colW });
  y = para(`Dear ${forName || 'Sir / Madam'},`, M, doc.y + 14, colW);
  const floorsText = floorNames.length ? ` across ${floorNames.length} floor${floorNames.length > 1 ? 's' : ''} (${floorNames.join(', ')})` : '';
  y = para(`Thank you for the opportunity to propose the ${systems.length > 1 ? `${systems.length} systems` : 'system'} for your ${ptype ? `${ptype.toLowerCase()} ` : ''}project. This document brings together the design${floorsText} and our commercial offer, with supply and installation priced separately.${std ? ` Fire and life-safety quantities follow ${std}.` : ''}`, M, y + 10, colW);
  for (const s of systems) {
    const top = comps.filter((c) => c.system === s.code && !c.derived && !/^(m|mtr|rmt)$/i.test(c.unit)).sort((a, b) => b.qty - a.qty).slice(0, 3);
    const counts = top.length ? `${top.map((c) => `${c.qty} × ${c.label}`).join(', ')}. ` : '';
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(`${s.name}. `, M, y + 7, { width: colW, continued: true, lineGap: 2.5 })
      .font('Helvetica').text(`${counts}${cfg.proposal.systemText[s.code]?.lead ?? ''}`, { lineGap: 2.5 });
    y = doc.y;
    if (y > letterEnd && s !== systems[systems.length - 1]) {
      const rest = systems.slice(systems.indexOf(s) + 1).map((x) => x.name);
      y = para(`The proposal also covers ${rest.join(', ')}, described on the following pages.`, M, y + 7, colW, 10);
      break;
    }
  }
  if (cfg.proposal.closing) y = para(cfg.proposal.closing, M, y + 10, colW);
  y = para('Yours sincerely,', M, y + 10, colW);
  const sigY = y + 12, sigLine = sigY + 34;
  const glanceTop = P ? Math.min(H - 290, Math.max(H - 380, sigLine + 42)) : 100;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(`For ${companyName}`, M, sigY);
  doc.moveTo(M, sigLine).lineTo(M + 200, sigLine).lineWidth(0.6).strokeColor(INK).stroke();
  doc.font('Helvetica').fontSize(9).fillColor(GREY).text('Authorised Signatory', M, sigLine + 5);
  // at a glance
  card(gx, glanceTop, gw, glanceH, CREAM);
  doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text('The proposal at a glance', gx + 22, glanceTop + 22);
  const glance: [string, string, string][] = keyStats.slice(0, 5).map((c) => [String(c.qty), c.label, GENERATOR_SYSTEMS.find((s) => s.code === c.system)?.name ?? '']);
  if (floorNames.length) glance.push([String(floorNames.length), 'Floors covered', floorNames.join(', ')]);
  // portrait: stats in a 2-column grid with the investment on the right
  const invW = P ? 220 : gw - 44, invX = P ? gx + gw - 22 - invW : gx + 22, statW = P ? (gw - 44 - invW - 40) / 2 : gw - 44;
  let gy = glanceTop + 56;
  glance.forEach(([n, l, sub], i) => {
    const sx = gx + 22 + (P ? (i % 2) * statW : 0), sy = P ? glanceTop + 56 + Math.floor(i / 2) * 64 : gy;
    doc.font('Helvetica-Bold').fontSize(26).fillColor(ORANGE).text(n, sx, sy, { width: 70 });
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(l, sx + (P ? 62 : 70), sy + 4, { width: statW - (P ? 70 : 74), height: 26 });
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text(sub, sx + (P ? 62 : 70), doc.y + 2, { width: statW - (P ? 70 : 74), height: 22 });
    if (!P) gy += 54;
  });
  gy = P ? glanceTop + 56 : gy + 6;
  if (P) doc.moveTo(invX - 18, glanceTop + 56).lineTo(invX - 18, glanceTop + glanceH - 24).lineWidth(0.5).strokeColor(LINE).stroke();
  else doc.moveTo(gx + 22, gy).lineTo(gx + gw - 22, gy).lineWidth(0.5).strokeColor(LINE).stroke();
  doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(`Investment (${q.currency === 'INR' ? 'excluding GST' : 'excluding taxes & duties'})`, invX, gy + 12, { width: invW });
  const row = (l: string, v: string, yy: number, bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor(bold ? INK : GREY).text(l, invX, yy);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(v, invX, yy, { width: invW, align: 'right' });
  };
  row('Supply', fmt(supplyTotal), gy + 32); row('Installation', fmt(installTotal), gy + 48); row('Total', fmt(supplyTotal + installTotal), gy + 66, true);

  // floors with a drawing and devices marked on it (layout option)
  const drawn = (t?.floors ?? []).filter((f) => f.layout?.imageId).map((f) => f as typeof f & { layout: TakeoffLayout });
  const drawingFiles = new Map<string, Buffer>();
  for (const f of drawn) {
    const a = await db.query.attachments.findFirst({ where: eq(attachments.id, f.layout.imageId) });
    if (a) { try { drawingFiles.set(f.layout.imageId, fs.readFileSync(absPath(a.path))); } catch { /* file missing on this server */ } }
  }

  // ── 3. contents & snapshot ──
  y = newPage('Contents & Project Snapshot', `What this document covers and what is being delivered${byFloor ? ', floor by floor' : ''}`);
  const contents: [string, string][] = [
    ['Cover letter', 'Solution design and key considerations'], ['Contents & project snapshot', byFloor ? 'Devices floor by floor' : 'The main devices at a glance'],
    ['Design considerations', 'The thinking behind each system'],
    ...(drawn.length ? [['Layouts', `Devices marked on ${drawn.length === 1 ? 'the drawing' : `${drawn.length} drawings`}`] as [string, string]] : []),
    ['Commercial estimate', 'Value by system, supply and installation'],
    ['Bill of quantities', 'Every line with supply and installation rates'], ['Assumptions & exclusions', 'What the proposal is based on and what it leaves out'],
  ];
  // landscape: contents down the left, summary on the right; portrait: contents in two columns, summary below
  const cColW = P ? (W - 2 * M - 40) / 2 : 300;
  contents.forEach(([a, b], i) => {
    const perCol = Math.ceil(contents.length / 2);
    const cx = P ? M + Math.floor(i / perCol) * (cColW + 40) : M, yy = y + (P ? i % perCol : i) * (P ? 62 : contents.length > 6 ? 54 : 62);
    doc.font('Helvetica-Bold').fontSize(20).fillColor(ORANGE).text(String(i + 1).padStart(2, '0'), cx, yy);
    doc.font('Helvetica-Bold').fontSize(11.5).fillColor(INK).text(a, cx + 52, yy + 2);
    doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(b, cx + 52, yy + 19);
    doc.moveTo(cx + 52, yy + 40).lineTo(cx + cColW, yy + 40).lineWidth(0.5).strokeColor(LINE).stroke();
  });
  const tx = P ? M : M + 340, tw = W - M - tx;
  if (P) y += Math.ceil(contents.length / 2) * 62 + 30;
  doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text(byFloor ? 'Device summary by floor' : 'Device summary', tx, y);
  doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(t ? `From the ${t.source.toLowerCase()} on takeoff ${t.number}` : 'From the bill of quantities', tx, doc.y + 2);
  const cols = picks.slice(0, 6);
  let ty = doc.y + 12;
  if (cols.length && (floorNames.length || !byFloor)) {
    const firstW = 150, cw = (tw - firstW) / cols.length;
    doc.rect(tx, ty, tw, 40).fill(INK);
    cols.forEach((c, i) => doc.font('Helvetica-Bold').fontSize(8).fillColor('#FFFFFF').text(c.label, tx + firstW + i * cw + 4, ty + 9, { width: cw - 8, align: 'center', height: 30 }));
    ty += 40;
    const rowsF = byFloor ? [...floorNames, ...(cols.some((c) => c.breakup[PROJECT_LEVEL]) ? [PROJECT_LEVEL] : [])] : [];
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
  const firstColW = 160;
  doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text('Also included in the offer', tx, ty);
  ty = doc.y + 10;
  for (const s of systems) {
    const others = comps.filter((c) => c.system === s.code && !cols.includes(c)).map((c) => `${c.qty} ${c.unit === 'Nos' ? '×' : c.unit} ${c.label}`);
    if (!others.length) continue;
    doc.circle(tx + 4, ty + 5, 2.5).fill(ORANGE);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(s.name, tx + 14, ty, { width: firstColW - 20 });
    const nameEnd = doc.y;
    doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(others.join(', '), tx + firstColW, ty, { width: tw - firstColW });
    doc.y = Math.max(doc.y, nameEnd);
    ty = Math.max(doc.y, ty + 12) + 8;
    if (ty > H - 80) break;
  }

  // ── 4. design considerations ──
  y = newPage('Design Considerations', 'The thinking behind each system');
  const perRow = P ? 2 : 3, cw2 = (W - 2 * M - (perRow - 1) * 22) / perRow;
  let ch = 0;
  systems.filter((s) => cfg.proposal.systemText[s.code]?.points.length).forEach((s, i) => {
    if (i && i % perRow === 0) { y += ch + 22; ch = 0; }
    if (y > H - 220) { y = newPage('Design Considerations (continued)', 'The thinking behind each system'); }
    const x = M + (i % perRow) * (cw2 + 22);
    const pts = cfg.proposal.systemText[s.code].points.map((p) => p.replaceAll('{standard}', std || 'the applicable standard'));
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

  // ── 4b. layouts: each drawing with its marked devices and a legend ──
  const SYS_COLOR: Record<string, string> = { CCTV: '#1F6FB2', FA: '#D33A2C', PA: '#7B4FB5', ACS: '#2E8B57', PDN: '#0F8C8C', NET: '#E8791E', BMS: '#6B6B6B', PHY: '#8B5A2B', TEL: '#C2185B', AV: '#5C6BC0', LC: '#C9A400', FF: '#B71C1C', GSS: '#00897B', WLD: '#0277BD', RRS: '#795548' };
  for (const f of drawn) {
    const img = drawingFiles.get(f.layout.imageId);
    if (!img) continue;
    const top = newPage(`Layout — ${f.name}`, `Indicative device positions${f.layout.kind === 'DXF' ? ' on the floor plan' : ' on the drawing'}  |  final positions follow the site survey`);
    // legend: one number per device type, coloured by system
    const kinds: { system: string; component: string; n: number; count: number }[] = [];
    for (const m of f.layout.marks) {
      let k = kinds.find((x) => x.system === m.system && x.component === m.component);
      if (!k) { k = { system: m.system, component: m.component, n: kinds.length + 1, count: 0 }; kinds.push(k); }
      k.count++;
    }
    const legendW = P ? W - 2 * M : 250, legendRows = Math.max(1, kinds.length);
    const areaX = M, areaY = top, areaW = P ? W - 2 * M : W - 2 * M - legendW - 24;
    const areaH = P ? H - top - 70 - Math.min(legendRows, 12) * 16 - 40 : H - top - 60;
    const sc = Math.min(areaW / f.layout.width, areaH / f.layout.height);
    const iw = f.layout.width * sc, ih = f.layout.height * sc, ix = areaX + (areaW - iw) / 2, iy = areaY;
    doc.rect(ix - 1, iy - 1, iw + 2, ih + 2).lineWidth(0.5).strokeColor(LINE).stroke();
    doc.image(img, ix, iy, { width: iw, height: ih });
    // a device: its symbol in a round badge in the system's colour, or a numbered dot when it has no symbol
    const badge = (system: string, component: string, n: number, cx: number, cy: number, r: number) => {
      const col = SYS_COLOR[system] ?? ORANGE, ic = deviceIcon(system, component);
      if (!ic) {
        doc.circle(cx, cy, r).lineWidth(Math.max(0.6, r / 8)).fillAndStroke(col, '#FFFFFF');
        doc.font('Helvetica-Bold').fontSize(r * 1.1).fillColor('#FFFFFF').text(String(n), cx - r, cy - r * 0.55, { width: 2 * r, align: 'center', lineBreak: false });
        return;
      }
      doc.circle(cx, cy, r).lineWidth(r / 8).fillAndStroke('#FFFFFF', col);
      doc.save();
      doc.translate(cx - r, cy - r).scale(r / 12);
      for (const p of ic.parts) {
        if (p.fill) doc.path(p.d).fill(col);
        else doc.path(p.d).lineWidth(1.7).lineCap('round').lineJoin('round').stroke(col);
      }
      doc.restore();
    };
    const r = Math.max(5, Math.min(9, iw / 120));
    for (const m of f.layout.marks) {
      const k = kinds.find((x) => x.system === m.system && x.component === m.component)!;
      badge(m.system, m.component, k.n, ix + m.x * iw, iy + m.y * ih, r);
    }
    let ly = P ? iy + ih + 24 : top;
    const lx = P ? M : W - M - legendW;
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text('Legend', lx, ly);
    ly += 20;
    if (!kinds.length) doc.font('Helvetica').fontSize(9).fillColor(GREY).text('No devices are marked on this drawing yet.', lx, ly, { width: legendW });
    kinds.forEach((k, i) => {
      const col = P ? i % 2 : 0, row = P ? Math.floor(i / 2) : i;
      const x = lx + col * (legendW / 2), yy = ly + row * 18;
      if (yy > H - 60) return;
      badge(k.system, k.component, k.n, x + 7, yy + 5, 7);
      doc.font('Helvetica').fontSize(8.5).fillColor(INK).text(`${k.component}  ×${k.count}`, x + 18, yy + 1, { width: (P ? legendW / 2 : legendW) - 22, height: 12, ellipsis: true, lineBreak: false });
    });
  }

  // ── 5. commercial estimate ──
  y = newPage('Commercial Estimate', `Value by system  |  ${q.currency === 'INR' ? 'INR, GST extra as applicable' : `US$ at 1 US$ = INR ${Number(q.exchangeRate ?? 0).toLocaleString('en-IN')}  |  exclusive of taxes & duties`}`);
  // grand-total cards: side by side in landscape, stacked in portrait
  const gtW = P ? W - 2 * M : (W - 2 * M - 22) / 2, gtH = P ? 120 : 160;
  const gtPos: [number, number][] = P ? [[M, H - 2 * gtH - 72], [M, H - gtH - 50]] : [[M, H - 210], [M + gtW + 22, H - 210]];
  const per = P ? 3 : 4, bw = (W - 2 * M - (per - 1) * 18) / per, bh = 190;
  const boxRows = Math.ceil(systems.length / per);
  const availH = gtPos[0][1] - y - 20;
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
  for (const [[x, ty2], v, l, fill] of [[gtPos[0], supplyTotal, 'Grand Total (Hardware Supply)', PEACH], [gtPos[1], installTotal, 'Grand Total (Installation Services)', AMBER]] as const) {
    card(x, ty2, gtW, gtH, fill);
    doc.font('Helvetica-Bold').fontSize(26).fillColor(INK).text(fmt(v), x + 26, ty2 + 24, { width: gtW - 220 });
    doc.font('Helvetica').fontSize(9).fillColor(INK).text(q.currency === 'INR' ? 'GST extra as applicable' : 'Exclusive of taxes & duties', x + gtW - 210, ty2 + 30, { width: 184, align: 'right' });
    doc.font('Helvetica').fontSize(12).fillColor(INK).text(l, x + 26, ty2 + gtH - 36);
  }

  // ── 6. bill of quantities ──
  // column widths fill the printable width (W − 2M)
  const bw8 = (P ? [28, 210, 36, 40, 70, 70, 88, 88] : [36, 371, 44, 50, 90, 90, 125, 125]).map((w, _i, a) => (w * (W - 2 * M)) / a.reduce((x, y) => x + y, 0));
  const bcols = ([
    { k: 'sr', l: 'Sr.', a: 'center' }, { k: 'd', l: 'Description', a: 'left' }, { k: 'u', l: 'Unit', a: 'center' }, { k: 'q', l: 'Qty', a: 'right' },
    { k: 'sRate', l: `Supply rate (${cur})`, a: 'right' }, { k: 'iRate', l: `Install rate (${cur})`, a: 'right' },
    { k: 'sAmt', l: `Supply amount (${cur})`, a: 'right' }, { k: 'iAmt', l: `Install amount (${cur})`, a: 'right' },
  ] as const).map((c, i) => ({ ...c, w: bw8[i] }));
  const bHead = (yy: number) => {
    const hh = 32, pad = 4;
    doc.rect(M, yy, W - 2 * M, hh).fill(INK);
    let x = M;
    for (const c of bcols) { doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#FFFFFF').text(c.l, x + pad, yy + 6, { width: c.w - 2 * pad, align: c.a }); x += c.w; }
    return yy + hh;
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
    `Prices are valid until ${fmtDate(q.validUntil) || `${cfg.defaults.validityDays} days from the date of this proposal`}.`,
    q.currency === 'INR' ? 'Prices are in Indian Rupees. GST is extra as applicable.' : `Prices are in US$ at 1 US$ = INR ${Number(q.exchangeRate ?? 0).toLocaleString('en-IN')}, exclusive of local taxes, duties and freight.`,
    'Installation covers installing, testing and commissioning the equipment supplied under this proposal.',
    ...(q.paymentTerms?.length ? [`Payment: ${q.paymentTerms.map((p) => `${p.percent}% ${p.stage.toLowerCase()}`).join(', ')}.`] : []),
    ...cfg.proposal.assumptions,
  ];
  const exclusions = cfg.proposal.exclusions;
  // side by side in landscape, stacked in portrait; each card is as tall as its list
  const hw = P ? W - 2 * M : (W - 2 * M - 22) / 2;
  const lists = [['What this proposal assumes', assumptions], ['Not covered in this proposal', exclusions]] as const;
  doc.font('Helvetica').fontSize(10);
  const cardH = (list: readonly string[]) => 72 + list.reduce((a, p) => a + doc.heightOfString(p, { width: hw - 66, lineGap: 2 }) + 9, 0);
  const sameH = Math.max(360, ...lists.map(([, l]) => cardH(l)));
  let ay = y;
  for (const [i, [ttl, list]] of lists.entries()) {
    const x = P ? M : M + i * (hw + 22), h = P ? cardH(list) : sameH;
    card(x, ay, hw, h);
    doc.font('Helvetica-Bold').fontSize(14).fillColor(INK).text(ttl, x + 24, ay + 22);
    let py = ay + 58;
    for (const p of list) {
      doc.circle(x + 30, py + 5, 2.5).fill(ORANGE);
      doc.font('Helvetica').fontSize(10).fillColor(INK).text(p, x + 42, py, { width: hw - 66, lineGap: 2 });
      py = doc.y + 9;
    }
    if (P) ay += h + 22;
  }
  const termsY = P ? ay : y + sameH + 22;
  if (q.terms) {
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text('Terms', M, termsY);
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
  if (cfg.proposal.tagline) doc.font('Helvetica').fontSize(12).fillColor(GREY).text(cfg.proposal.tagline, 0, H / 2 + 34, { width: W, align: 'center' });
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
