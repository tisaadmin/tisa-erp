/**
 * New inventory items from an Excel / CSV file. Make and model are required; purchase and sale rates are optional.
 * Preview first (what is new, what already exists, what has a problem), then import the rows picked.
 * An item whose make + model already exists is never created again.
 */
import { Router } from 'express';
import multer from 'multer';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { items, systemCategories } from '../db/schema';
import { audit } from '../lib/audit';
import { badRequest } from '../lib/http';
import { codeKey, itemKey, unitKey } from '../lib/itemMatch';
import { nextCode } from '../lib/numbering';
import { requirePerm } from '../middleware/auth';
import { readSheet } from '../import/parse';

const r = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
const GST = [0, 0.25, 3, 5, 12, 18, 28, 40];

/** Column headings we recognise (compared without spaces / punctuation, lower case). */
const COLS: Record<string, string[]> = {
  make: ['make', 'brand', 'manufacturer', 'company', 'oem'],
  model: ['model', 'modelno', 'modelnumber', 'partcode', 'partno', 'partnumber', 'mpn', 'modelcode'],
  name: ['name', 'itemname', 'productname', 'item', 'product'],
  description: ['description', 'details', 'specification', 'spec', 'specs'],
  category: ['category', 'system', 'systemcategory', 'group', 'productgroup'],
  type: ['type', 'itemtype', 'producttype'],
  unit: ['unit', 'uom', 'units', 'unitofmeasure'],
  hsnSac: ['hsn', 'hsncode', 'hsnsac', 'sac', 'hsnsaccode'],
  gstRate: ['gst', 'gstrate', 'gstpercent', 'tax', 'taxrate', 'igst'],
  purchasePrice: ['purchaserate', 'purchaseprice', 'costprice', 'cost', 'buyrate', 'buyprice', 'purchase', 'rate'],
  salePrice: ['salerate', 'saleprice', 'sellingprice', 'salesprice', 'sellingrate', 'mrp', 'sale', 'price'],
};
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

type Row = {
  row: number; make: string; model: string; name: string; description: string | null; categoryId: string | null; category: string | null;
  type: 'PRODUCT' | 'ACCESSORY' | 'SERVICE'; unit: string; hsnSac: string | null; gstRate: number; purchasePrice: number; salePrice: number;
  status: 'NEW' | 'EXISTS' | 'SIMILAR' | 'DUPLICATE_IN_FILE' | 'ERROR'; note: string | null; existing: { sku: string; name: string } | null;
};

const num = (v: unknown) => {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '').replace(/%$/, ''));
  return Number.isFinite(n) ? n : NaN;
};
const txt = (v: unknown) => (v == null ? '' : String(v).trim());

async function analyse(raw: Record<string, unknown>[], headers: string[], defaultCategoryId: string | null): Promise<Row[]> {
  const col: Record<string, string | undefined> = {};
  for (const [field, syn] of Object.entries(COLS)) col[field] = headers.find((h) => syn.includes(key(h)));
  if (!col.make || !col.model) throw badRequest(`The file needs a Make column and a Model column (found: ${headers.join(', ')})`);
  const cats = await db.select({ id: systemCategories.id, name: systemCategories.name, code: systemCategories.code }).from(systemCategories);
  const catOf = (v: string) => cats.find((c) => key(c.name) === key(v) || key(c.code) === key(v)) ?? null;
  const all = await db.select({ sku: items.sku, name: items.name, brand: items.brand, model: items.model, unit: items.unit, active: items.active }).from(items);
  const byMakeModel = new Map(all.filter((i) => codeKey(i.model).length >= 2).map((i) => [`${codeKey(i.brand)}|${codeKey(i.model)}`, i]));
  const byModel = new Map(all.filter((i) => codeKey(i.model).length >= 3).map((i) => [codeKey(i.model), i]));
  const byName = new Map(all.map((i) => [`${itemKey(i.name)}|${unitKey(i.unit)}`, i]));
  const seen = new Map<string, number>();
  const g = (o: Record<string, unknown>, f: string) => (col[f] ? o[col[f]!] : undefined);
  return raw.map((o, i) => {
    const make = txt(g(o, 'make')), model = txt(g(o, 'model'));
    // no name column: "Description — Make Model" (how inventory names read), else just "Make Model"
    const desc0 = txt(g(o, 'description'));
    const mm = [make, model].filter(Boolean).join(' ');
    const name = txt(g(o, 'name')) || (desc0 ? `${desc0} — ${mm}` : mm);
    const catText = txt(g(o, 'category'));
    const cat = catText ? catOf(catText) : null;
    const typeText = key(txt(g(o, 'type')));
    const type = typeText.startsWith('serv') ? 'SERVICE' : typeText.startsWith('acc') ? 'ACCESSORY' : 'PRODUCT';
    const gst = num(g(o, 'gstRate')), pp = num(g(o, 'purchasePrice')), sp = num(g(o, 'salePrice'));
    const unit = txt(g(o, 'unit')) || (type === 'SERVICE' ? 'Job' : 'Nos');
    const row: Row = {
      row: i + 2, make, model, name, description: txt(g(o, 'description')) || null, categoryId: cat?.id ?? defaultCategoryId, category: cat?.name ?? null,
      type, unit, hsnSac: txt(g(o, 'hsnSac')).replace(/\.0+$/, '') || null, gstRate: gst ?? 18, purchasePrice: pp ?? 0, salePrice: sp ?? 0,
      status: 'NEW', note: null, existing: null,
    };
    const problems: string[] = [];
    if (!make) problems.push('make missing');
    if (!model) problems.push('model missing');
    if (Number.isNaN(gst) || !GST.includes(row.gstRate)) problems.push(`GST ${g(o, 'gstRate')} is not 0/5/12/18/28`);
    if (Number.isNaN(pp) || row.purchasePrice < 0) problems.push('purchase rate is not a number');
    if (Number.isNaN(sp) || row.salePrice < 0) problems.push('sale rate is not a number');
    if (catText && !cat && !defaultCategoryId) problems.push(`category “${catText}” not found`);
    if (!row.categoryId) problems.push('no category — add a Category column or pick a default');
    if (problems.length) return { ...row, status: 'ERROR', note: problems.join('; ') };
    const k = `${codeKey(make)}|${codeKey(model)}`;
    const ex = byMakeModel.get(k);
    if (ex) return { ...row, status: 'EXISTS', note: `Already in inventory${ex.active ? '' : ' (switched off)'}`, existing: { sku: ex.sku, name: ex.name } };
    if (seen.has(k)) return { ...row, status: 'DUPLICATE_IN_FILE', note: `Same make + model as row ${seen.get(k)}` };
    seen.set(k, row.row);
    const sim = byModel.get(codeKey(model)) ?? byName.get(`${itemKey(name)}|${unitKey(unit)}`);
    if (sim) return { ...row, status: 'SIMILAR', note: sim.model && codeKey(sim.model) === codeKey(model) ? `Same model under make ${sim.brand ?? '—'}` : 'Same name already exists', existing: { sku: sim.sku, name: sim.name } };
    if (catText && !cat) row.note = `Category “${catText}” not found — default used`;
    return row;
  });
}

r.post('/item-import/preview', requirePerm('items:create'), upload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Choose the Excel file');
  const { headers, rows } = await readSheet(req.file.buffer, req.file.originalname);
  if (rows.length > 3000) throw badRequest('Up to 3,000 items per file — split the file');
  const defaultCategoryId = typeof req.body?.defaultCategoryId === 'string' && req.body.defaultCategoryId ? req.body.defaultCategoryId : null;
  const out = await analyse(rows, headers, defaultCategoryId);
  const count = out.reduce<Record<string, number>>((a, x) => ({ ...a, [x.status]: (a[x.status] ?? 0) + 1 }), {});
  res.json({ rows: out, count });
});

const commitSchema = z.object({
  rows: z.array(z.object({
    make: z.string().trim().min(1), model: z.string().trim().min(1), name: z.string().trim().min(2), description: z.string().nullish(),
    categoryId: z.string(), type: z.enum(['PRODUCT', 'ACCESSORY', 'SERVICE']), unit: z.string().trim().min(1), hsnSac: z.string().nullish(),
    gstRate: z.coerce.number().refine((n) => GST.includes(n)), purchasePrice: z.coerce.number().min(0), salePrice: z.coerce.number().min(0),
  })).min(1).max(3000),
});

r.post('/item-import/commit', requirePerm('items:create'), async (req, res) => {
  const d = commitSchema.parse(req.body);
  const out = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('items:dedupe'))`);
    // checked again: nothing whose make + model is already there is created twice
    const have = new Set((await tx.select({ brand: items.brand, model: items.model }).from(items)).map((i) => `${codeKey(i.brand)}|${codeKey(i.model)}`));
    const created: { sku: string; name: string }[] = [];
    const skipped: string[] = [];
    for (const x of d.rows) {
      const k = `${codeKey(x.make)}|${codeKey(x.model)}`;
      if (have.has(k)) { skipped.push(`${x.make} ${x.model}`); continue; }
      have.add(k);
      const sku = await nextCode(tx, 'ITEM', 'IT');
      await tx.insert(items).values({
        sku, name: x.name, type: x.type, categoryId: x.categoryId, brand: x.make, model: x.model, description: x.description || null, hsnSac: x.hsnSac || null,
        unit: x.unit, gstRate: x.gstRate, purchasePrice: x.purchasePrice, salePrice: x.salePrice, trackStock: x.type !== 'SERVICE',
      });
      created.push({ sku, name: x.name });
    }
    return { created, skipped };
  });
  audit(req, 'import', 'items', null, { created: out.created.length, skipped: out.skipped.length, skus: out.created.map((c) => c.sku) });
  res.json({ created: out.created.length, skipped: out.skipped, first: out.created[0]?.sku ?? null, last: out.created.at(-1)?.sku ?? null });
});

export default r;
