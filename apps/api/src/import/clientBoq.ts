/**
 * Reads a client's BOQ workbook (one item table per sheet, often a Summary sheet) into systems and lines for a quotation.
 * Typical layout: Sr. No. | Description | floor-wise / area-wise quantities … | Total Qty | UoM | Supply Rate | Installation Rate
 * | Total Supply | Total Installation | Remarks — or a single Rate / Amount. Lines are not matched to inventory here.
 */
import ExcelJS from 'exceljs';
import { badRequest } from '../lib/http';
import { parsePaymentTerms } from './orderDoc';

export type BoqLine = {
  key: string;
  srNo: string | null;
  section: string | null;
  description: string;
  unit: string;
  qty: number;
  /** split BOQ: supply and installation rates per unit (rate = supply + installation) */
  supplyRate: number | null;
  installRate: number | null;
  rate: number;
  /** amounts written in the client's sheet (checked against qty × rate) */
  supplyAmt: number | null;
  installAmt: number | null;
  amount: number | null;
  remarks: string | null;
  /** floor / area-wise quantities that make up the total */
  breakup: Record<string, number> | null;
  include: boolean;
  flags: string[];
  row: number;
};

export type BoqSheet = {
  sheet: string;
  /** name for the system on the quotation (Summary sheet's label, else the sheet name) */
  system: string;
  packageName: string | null;
  date: string | null;
  documentNo: string | null;
  split: boolean;
  lines: BoqLine[];
  /** totals written in the sheet (its total row) and on the Summary sheet */
  client: { supply: number | null; install: number | null; total: number | null };
  summary: { label: string; supply: number | null; install: number | null; total: number | null } | null;
  /** totals from quantity × rate of the included lines */
  ours: { supply: number; install: number; total: number };
  notes: string | null;
  warnings: string[];
};

export type ClientBoq = {
  fileName: string;
  project: string | null;
  location: string | null;
  sheets: BoqSheet[];
  summarySheet: string | null;
  summaryTotal: { supply: number | null; install: number | null; total: number | null } | null;
  terms: string | null;
  paymentTerms: { stage: string; percent: number }[] | null;
  warnings: string[];
};

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const clean = (s: string | null | undefined) => (s ?? '').replace(/[ \t ]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
const oneLine = (s: string | null | undefined) => clean(s).replace(/\n/g, ' ').trim();

type C = { v: unknown; text: string | null; num: number | null; fmt: string | null; formula: string | null; label: string | null };

function raw(v: ExcelJS.CellValue): { val: unknown; formula: string | null } {
  if (v == null) return { val: null, formula: null };
  if (v instanceof Date) return { val: v.toISOString().slice(0, 10), formula: null };
  if (typeof v === 'object') {
    const o = v as unknown as Record<string, unknown>;
    if ('formula' in o || 'sharedFormula' in o) return { val: raw((o.result ?? null) as ExcelJS.CellValue).val, formula: String(o.formula ?? o.sharedFormula ?? '') };
    if ('result' in o) return { val: raw(o.result as ExcelJS.CellValue).val, formula: null };
    if ('richText' in o) return { val: (o.richText as { text: string }[]).map((t) => t.text).join(''), formula: null };
    if ('text' in o) return { val: o.text, formula: null };
    if ('error' in o) return { val: null, formula: null };
  }
  return { val: v, formula: null };
}

/** a number written with its cell format's decimals — "2.10" stays "2.10" */
function srText(c: C): string | null {
  if (c.num != null && typeof c.v === 'number') {
    const m = c.fmt?.match(/0\.(0+)/);
    const s = m ? c.num.toFixed(m[1].length) : String(c.num);
    return s;
  }
  const t = c.text ? oneLine(c.text) : '';
  return t || null;
}

function grid(ws: ExcelJS.Worksheet) {
  const rows: C[][] = [];
  const nr = Math.min(ws.rowCount, 5000), nc = Math.min(ws.columnCount, 80);
  for (let r = 1; r <= nr; r++) {
    const row: C[] = [];
    const xr = ws.getRow(r);
    for (let c = 1; c <= nc; c++) {
      const cell = xr.getCell(c);
      const slave = cell.isMerged && cell.master && cell.master.address !== cell.address;
      const { val, formula } = raw(slave ? null : cell.value);
      const labelVal = slave ? raw(cell.master.value).val : val;
      const text = val == null ? null : typeof val === 'string' ? (val.trim() === '' ? null : val) : String(val);
      let n: number | null = null;
      if (typeof val === 'number' && Number.isFinite(val)) n = val;
      else if (typeof val === 'string' && /^\s*-?[\d,]+(\.\d+)?\s*$/.test(val)) n = Number(val.replace(/,/g, ''));
      row.push({ v: val, text, num: n, fmt: cell.numFmt ?? null, formula, label: labelVal == null || typeof labelVal === 'number' ? null : oneLine(String(labelVal)) || null });
    }
    rows.push(row);
  }
  return rows;
}

const H = {
  supplyRate: /supply\s*rate|material\s*rate|supply\s*unit\s*rate/i,
  installRate: /(install\w*|i\s*&\s*c|i\s*t\s*c|labou?r|erection|service)\s*(unit\s*)?(rate|charges?)/i,
  unitRate: /^(unit\s*)?(rate|price)\b|unit\s*rate|unit\s*price|rate\s*per/i,
  supplyAmt: /total\s*supply|supply\s*(amount|amt|value|total)/i,
  installAmt: /total\s*install|install\w*\s*(amount|amt|value|total)/i,
  amount: /^(total\s*)?(amount|amt|value|price)\b|total\s*(amount|price|value)/i,
  qtyTotal: /total\s*(qty|quantity)|^qty\.?\s*total/i,
  qty: /^(qty|quantity|qnty|nos\.?)\b/i,
  total: /^total\.?$/i,
  unit: /^(u\.?\s*o\.?\s*m\.?|unit|uom|units)\b/i,
  sr: /^(sr|s|sl)\.?\s*(no|#)|^item\s*(no|code)|^no\.?$|^#$/i,
  desc: /descri|particular|item\s*(desc|details)|component|specification/i,
  remarks: /remark|make|brand|comment/i,
};

type Cols = { sr: number | null; desc: number; qty: number | null; unit: number | null; supplyRate: number | null; installRate: number | null; unitRate: number | null;
  supplyAmt: number | null; installAmt: number | null; amount: number | null; remarks: number | null; breakup: { c: number; label: string }[] };

/** The item table's heading row: one with a quantity heading and a rate heading. */
function findHeader(g: C[][]): { row: number; cols: Cols } | null {
  for (let r = 0; r < Math.min(g.length, 80); r++) {
    const t = g[r].map((c) => (c.text && c.num == null ? oneLine(c.text) : ''));
    const has = (re: RegExp) => t.findIndex((x) => x && re.test(x));
    const rateC = [has(H.supplyRate), has(H.unitRate)].filter((x) => x >= 0);
    const qtyC = [has(H.qtyTotal), has(H.total), has(H.qty)].filter((x) => x >= 0);
    if (!rateC.length || !qtyC.length) continue;
    const pick = (re: RegExp, not?: RegExp) => { const i = t.findIndex((x) => x && re.test(x) && !(not && not.test(x))); return i >= 0 ? i : null; };
    const supplyRate = pick(H.supplyRate);
    const installRate = pick(H.installRate, /total|amount/i);
    const supplyAmt = pick(H.supplyAmt);
    const installAmt = pick(H.installAmt);
    const unitRate = supplyRate == null ? pick(H.unitRate, /supply|install/i) : null;
    const amount = pick(H.amount, /supply|install|rate/i);
    const rateMin = Math.min(...[supplyRate, unitRate].filter((x): x is number => x != null));
    // the total-quantity column nearest to the left of the rates
    const left = (re: RegExp) => t.map((x, i) => (x && re.test(x) && i < rateMin ? i : -1)).filter((i) => i >= 0);
    // several "Total Qty." columns (e.g. one for a sub-group): the one nearest the rates
    const qtyCands = [left(H.qtyTotal), left(H.total), left(H.qty)].find((a) => a.length) ?? [];
    const qty = qtyCands.length ? Math.max(...qtyCands) : null;
    const unit = pick(H.unit);
    // Sr. No. / description: by heading in this row or the row above / below, else by what the rows below hold
    const near = [r - 1, r, r + 1].filter((x) => x >= 0 && x < g.length);
    const find = (re: RegExp) => { for (const rr of near) { const i = g[rr].findIndex((c) => c.text && c.num == null && re.test(oneLine(c.text))); if (i >= 0) return i; } return null; };
    let desc = find(H.desc);
    let sr = find(H.sr);
    if (desc == null) {
      // the column (left of the quantities) with the most long texts below the heading
      const score = new Map<number, number>();
      for (let rr = r + 1; rr < Math.min(g.length, r + 60); rr++) g[rr].forEach((c, i) => { if (i < (qty ?? rateMin) && c.text && c.num == null && oneLine(c.text).length > 15) score.set(i, (score.get(i) ?? 0) + 1); });
      desc = [...score.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
    }
    if (desc == null) continue;
    if (sr == null && desc > 0) sr = desc - 1;
    const used = new Set([sr, desc, qty, unit, supplyRate, installRate, unitRate, supplyAmt, installAmt, amount].filter((x): x is number => x != null));
    let remarks = pick(H.remarks);
    if (remarks == null) {
      const last = Math.max(...used);
      for (let c = last + 1; c < g[r].length && remarks == null; c++) {
        let n = 0;
        for (let rr = r + 1; rr < Math.min(g.length, r + 80); rr++) if (g[rr][c]?.text && g[rr][c].num == null) n++;
        if (n >= 2) remarks = c;
      }
    }
    // floor / area-wise quantities between the description and the total quantity
    const breakup: { c: number; label: string }[] = [];
    if (qty != null) for (let c = desc + 1; c < qty; c++) {
      if (used.has(c)) continue;
      const parts = near.map((rr) => g[rr][c]?.label).filter((x): x is string => !!x && !H.desc.test(x) && !/^supply|^installation/i.test(x));
      const label = [...new Set(parts)].join(' ').slice(0, 40) || `Col ${c + 1}`;
      breakup.push({ c, label });
    }
    return { row: r, cols: { sr, desc, qty, unit, supplyRate, installRate, unitRate, supplyAmt, installAmt, amount, remarks, breakup } };
  }
  return null;
}

/** "Project Name : X" style lines above the table */
function headerInfo(g: C[][], upto: number) {
  const out: Record<string, string> = {};
  const res: [string, RegExp][] = [
    ['project', /^project\s*(name)?\s*[:\-–]\s*(.+)$/i], ['documentNo', /^doc(ument)?\.?\s*(number|no\.?)\s*[:\-–]\s*(.+)$/i],
    ['date', /^date\b[^:]*[:\-–]\s*(.+)$/i], ['packageName', /^package\s*(name)?\s*[:\-–]\s*(.+)$/i], ['location', /^(project\s*)?location\s*[:\-–]\s*(.+)$/i],
  ];
  for (let r = 0; r < Math.min(upto, g.length); r++) for (const c of g[r]) {
    if (!c.text || c.num != null) continue;
    const t = oneLine(c.text);
    for (const [k, re] of res) { const m = t.match(re); if (m && !out[k]) out[k] = m[m.length - 1].trim(); }
  }
  return out;
}

function readSheet(ws: ExcelJS.Worksheet): BoqSheet | null {
  const g = grid(ws);
  const h = findHeader(g);
  if (!h) return null;
  const { cols } = h;
  const info = headerInfo(g, h.row);
  const split = cols.supplyRate != null;
  const at = (row: C[], c: number | null) => (c == null ? null : row[c] ?? null);
  const n = (row: C[], c: number | null) => at(row, c)?.num ?? null;
  const lines: BoqLine[] = [];
  const warnings: string[] = [];
  const client = { supply: null as number | null, install: null as number | null, total: null as number | null };
  let section: string | null = null;
  let notes: string | null = null;
  let blank = 0;
  const seen = new Set<string>();
  let prevSr: string | null = null;
  for (let r = h.row + 1; r < g.length; r++) {
    const row = g[r];
    const srC = at(row, cols.sr);
    let sr = srC ? srText(srC) : null;
    const desc = clean(at(row, cols.desc)?.text && at(row, cols.desc)!.num == null ? at(row, cols.desc)!.text : null);
    const qty = n(row, cols.qty), sR = n(row, cols.supplyRate), iR = n(row, cols.installRate), uR = n(row, cols.unitRate);
    const sA = n(row, cols.supplyAmt), iA = n(row, cols.installAmt), amt = n(row, cols.amount);
    const priced = [qty, sR, iR, uR, sA, iA, amt].some((x) => x != null);
    if (!sr && !desc && !priced) { if (++blank > 25 && lines.length) break; continue; }
    blank = 0;
    // notes below the table
    if ((sr && /^notes?\s*:?$/i.test(sr)) || /^notes?\s*:/i.test(desc)) { notes = clean([sr && !/^notes?\s*:?$/i.test(sr) ? sr : '', desc].filter(Boolean).join(' ')); break; }
    // repeated heading row (e.g. under section 2 the sheet repeats "Total / U.O.M.")
    if (cols.qty != null && at(row, cols.qty)?.text && at(row, cols.qty)!.num == null && !priced) { if (desc) { section = oneLine(desc).slice(0, 480); } continue; }
    if (!sr && (!desc || /^(grand\s*)?total|sub\s*total/i.test(desc)) && [sA, iA, amt].some((x) => x != null) && (qty == null || /total/i.test(desc))) {
      if (sA != null) client.supply = sA;
      if (iA != null) client.install = iA;
      if (amt != null) client.total = amt;
      continue;
    }
    const isItem = desc ? priced : !!(qty != null && (sR != null || uR != null || iR != null));
    if (!isItem) {
      if (!desc) continue;
      if (!sr || /^\d+$/.test(sr) || /^[A-Z]$|^[IVX]+$/i.test(sr)) { section = oneLine(desc).slice(0, 480); prevSr = sr; continue; }
    }
    const flags: string[] = [];
    // Excel shows 2.10 as 2.1: after 2.9 a "2.1" is 2.10
    const m: RegExpMatchArray | null = sr?.match(/^(\d+)\.(\d+)$/) ?? null, pm: RegExpMatchArray | null = (prevSr as string | null)?.match(/^(\d+)\.(\d+)$/) ?? null;
    if (m && pm && m[1] === pm[1] && Number(m[2]) <= Number(pm[2]) && Number(`${m[2]}0`) === Number(pm[2]) + 1) { flags.push(`Sr. No. read as ${m[1]}.${m[2]}0 (the sheet shows ${sr})`); sr = `${m[1]}.${m[2]}0`; }
    if (sr) prevSr = sr;
    let description = oneLine(desc) ? clean(desc) : '';
    if (!description) { description = section ?? 'Item'; flags.push(`No Sr. No. or description — a priced row under "${(section ?? '').slice(0, 60)}"; check it is not counted twice with the items below it`); }
    let key = sr ?? `row ${r + 1}`;
    if (seen.has(key)) { flags.push(`Sr. No. ${key} appears twice`); let i = 2; while (seen.has(`${key}-${i}`)) i++; key = `${key}-${i}`; }
    seen.add(key);
    const q = qty ?? 0;
    let supplyRate: number | null = null, installRate: number | null = null, rate: number;
    if (split) {
      // rates are kept to the paisa (as on the quotation)
      supplyRate = r2(sR ?? (sA != null && q ? sA / q : 0));
      installRate = r2(iR ?? (iA != null && q ? iA / q : 0));
      rate = supplyRate + installRate;
      if (sA != null && !near(q * supplyRate, sA)) flags.push(`Supply amount in the sheet ${fmt(sA)} is not qty × rate (${fmt(q * supplyRate)})`);
      if (iA != null && !near(q * installRate, iA)) flags.push(`Installation amount in the sheet ${fmt(iA)} is not qty × rate (${fmt(q * installRate)})`);
    } else {
      rate = r2(uR ?? (amt != null && q ? amt / q : 0));
      if (amt != null && !near(q * rate, amt)) flags.push(`Amount in the sheet ${fmt(amt)} is not qty × rate (${fmt(q * rate)})`);
    }
    let include = true;
    if (!priced) { include = false; flags.push('No quantity or rate (scope only) — left out; tick it to include at ₹0'); }
    else if (q > 0 && !rate) flags.push('No rate — included at ₹0 (in the scope)');
    else if (!q && rate) flags.push('No quantity — a rate-only line');
    const breakup: Record<string, number> = {};
    for (const b of cols.breakup) { const v = n(row, b.c); if (v) breakup[b.label] = (breakup[b.label] ?? 0) + v; }
    lines.push({
      key, srNo: sr, section, description, unit: oneLine(at(row, cols.unit)?.text) || 'Nos', qty: q, supplyRate, installRate, rate,
      supplyAmt: sA, installAmt: iA, amount: amt, remarks: cols.remarks != null ? oneLine(at(row, cols.remarks)?.text) || null : null,
      breakup: Object.keys(breakup).length ? breakup : null, include, flags, row: r + 1,
    });
  }
  if (!lines.length) return null;
  const ours = totalsOf(lines);
  if (client.supply != null && !near(ours.supply, client.supply)) warnings.push(`Supply total in the sheet is ${fmt(client.supply)}; the lines add up to ${fmt(ours.supply)}`);
  if (client.install != null && !near(ours.install, client.install)) warnings.push(`Installation total in the sheet is ${fmt(client.install)}; the lines add up to ${fmt(ours.install)}`);
  if (!split && client.total != null && !near(ours.total, client.total)) warnings.push(`Total in the sheet is ${fmt(client.total)}; the lines add up to ${fmt(ours.total)}`);
  return {
    sheet: ws.name, system: ws.name.trim(), packageName: info.packageName ?? null, date: info.date ?? null, documentNo: info.documentNo ?? null, split,
    lines, client, summary: null, ours, notes, warnings,
  };
}

/** totals agree when within a rupee, or the paise lost rounding each rate (0.001%) */
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, Math.abs(b) * 1e-5);
const fmt = (n: number) => `₹${r2(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export function totalsOf(lines: Pick<BoqLine, 'include' | 'qty' | 'supplyRate' | 'installRate' | 'rate'>[]) {
  let supply = 0, install = 0, total = 0;
  for (const l of lines) {
    if (!l.include) continue;
    if (l.supplyRate != null || l.installRate != null) { supply += r2(l.qty * (l.supplyRate ?? 0)); install += r2(l.qty * (l.installRate ?? 0)); }
    else supply += r2(l.qty * l.rate);
  }
  supply = r2(supply); install = r2(install); total = r2(supply + install);
  return { supply, install, total };
}

const norm = (s: string) => s.toLowerCase().replace(/\b(boq|bill\s*of\s*quantities|sheet)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** A Summary sheet: rows of system name with supply / installation / total, often formulas pointing at each sheet's total. */
function readSummary(ws: ExcelJS.Worksheet, sheets: BoqSheet[]) {
  const g = grid(ws);
  let hr = -1, cS = -1, cI = -1, cT = -1;
  for (let r = 0; r < Math.min(g.length, 40) && hr < 0; r++) {
    const t = g[r].map((c) => (c.text && c.num == null ? oneLine(c.text) : ''));
    const s = t.findIndex((x) => /supply|material/i.test(x)), i = t.findIndex((x) => /install|labou?r|service/i.test(x));
    if (s >= 0 || i >= 0) { hr = r; cS = s; cI = i; cT = t.findIndex((x, k) => k !== s && k !== i && /sale|total|amount|value/i.test(x)); }
  }
  if (hr < 0) return null;
  let total: { supply: number | null; install: number | null; total: number | null } | null = null;
  let termsStart = -1;
  for (let r = hr + 1; r < g.length; r++) {
    const row = g[r];
    const label = row.slice(0, Math.max(1, Math.min(...[cS, cI].filter((x) => x >= 0)))).map((c) => (c.text && c.num == null ? oneLine(c.text) : '')).filter(Boolean).join(' ');
    if (/terms\s*(&|and)\s*conditions|^terms\b/i.test(label)) { termsStart = r; break; }
    const v = (c: number) => (c >= 0 ? row[c]?.num ?? null : null);
    const supply = v(cS), install = v(cI), tot = v(cT) ?? (supply != null || install != null ? r2((supply ?? 0) + (install ?? 0)) : null);
    if (supply == null && install == null && tot == null) continue;
    if (!label || /^(grand\s*)?total/i.test(label)) { total = { supply, install, total: tot }; continue; }
    // the sheet this row adds up: from its formula ('Sheet name'!U37), else by name
    const f = [cS, cI].map((c) => (c >= 0 ? row[c]?.formula : null)).find((x) => x && /!/.test(x));
    const ref = f?.match(/^'?([^'!]+)'?!/)?.[1]?.trim();
    const sh = sheets.find((s) => ref && s.sheet.trim().toLowerCase() === ref.toLowerCase())
      ?? sheets.find((s) => norm(s.sheet) === norm(label))
      ?? sheets.find((s) => norm(label).includes(norm(s.sheet)) || norm(s.sheet).includes(norm(label)));
    if (sh) { sh.summary = { label, supply, install, total: tot }; sh.system = label; }
  }
  let terms: string | null = null;
  if (termsStart >= 0) {
    const out: string[] = [];
    for (let r = termsStart + 1; r < g.length; r++) {
      const txt = g[r].map((c) => (c.text ? oneLine(c.text) : '')).filter(Boolean);
      if (!txt.length) { if (out.length) break; continue; }
      out.push(txt.length > 1 && /^\d+\.?$/.test(txt[0]) ? `${txt[0].replace(/\.$/, '')}. ${txt.slice(1).join(' ')}` : txt.join(' '));
    }
    terms = out.join('\n') || null;
  }
  return { total, terms };
}

export async function parseClientBoq(buf: Buffer, fileName: string): Promise<ClientBoq> {
  if (!/\.xlsx$/i.test(fileName)) throw badRequest('Upload the BOQ as an Excel (.xlsx) file. Old .xls files: open in Excel and "Save as" .xlsx');
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf as unknown as ArrayBuffer); } catch { throw badRequest('Could not read the workbook — is it a valid .xlsx file?'); }
  const sheets: BoqSheet[] = [];
  const rest: ExcelJS.Worksheet[] = [];
  for (const ws of wb.worksheets) {
    if (ws.state && ws.state !== 'visible') continue;
    const s = readSheet(ws);
    if (s) sheets.push(s); else rest.push(ws);
  }
  if (!sheets.length) throw badRequest('No BOQ table was found — a sheet needs a heading row with a quantity column ("Qty" / "Total Qty") and a rate column ("Rate" / "Supply Rate")');
  let summarySheet: string | null = null, summaryTotal = null, terms: string | null = null;
  for (const ws of rest) {
    const s = readSummary(ws, sheets);
    if (s && (s.total || sheets.some((x) => x.summary))) { summarySheet = ws.name; summaryTotal = s.total; terms = s.terms; break; }
  }
  const warnings: string[] = [];
  for (const s of sheets) {
    if (!s.summary) continue;
    if (s.summary.supply != null && s.client.supply != null && Math.abs(s.summary.supply - s.client.supply) > 1) s.warnings.push(`Summary shows supply ${fmt(s.summary.supply)} but the sheet total is ${fmt(s.client.supply)}`);
    if (s.summary.install != null && s.client.install != null && Math.abs(s.summary.install - s.client.install) > 1) s.warnings.push(`Summary shows installation ${fmt(s.summary.install)} but the sheet total is ${fmt(s.client.install)}`);
  }
  if (summarySheet) for (const s of sheets) if (!s.summary) warnings.push(`Sheet "${s.sheet}" is not on the Summary sheet`);
  const info = (() => { for (const ws of wb.worksheets) { const h = headerInfo(grid(ws), 20); if (h.project) return h; } return {} as Record<string, string>; })();
  const payLine = terms?.split('\n').find((l) => /payment/i.test(l)) ?? null;
  return {
    fileName, project: info.project ?? null, location: info.location ?? null, sheets, summarySheet, summaryTotal,
    terms, paymentTerms: payLine ? parsePaymentTerms(payLine) : null, warnings,
  };
}
