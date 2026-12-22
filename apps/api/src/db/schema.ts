/**
 * Tisa Tech Secure ERP — database schema (Drizzle ORM, PostgreSQL).
 * Column names are camelCase in TS and snake_case in the DB (casing: 'snake_case').
 * Money = numeric(14,2), quantities = numeric(12,3), both mapped to JS numbers.
 */
import { randomUUID } from 'node:crypto';
import { relations } from 'drizzle-orm';
import {
  type AnyPgColumn, boolean, date, doublePrecision, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex,
} from 'drizzle-orm/pg-core';

const id = () => text().primaryKey().$defaultFn(() => randomUUID());
const money = () => numeric({ precision: 14, scale: 2, mode: 'number' });
const qty = () => numeric({ precision: 12, scale: 3, mode: 'number' });
const pct = () => numeric({ precision: 5, scale: 2, mode: 'number' });
const ts = () => timestamp({ withTimezone: true, mode: 'date' });
const createdAt = () => ts().notNull().defaultNow();
const updatedAt = () => ts().notNull().defaultNow().$onUpdate(() => new Date());

export type MilestoneStage = 'ADVANCE' | 'DELIVERY' | 'INSTALLATION' | 'TESTING' | 'COMMISSIONING' | 'HANDOVER';
export type PaymentTerm = { stage: MilestoneStage; percent: number };
export type MaterialUsed = { itemId?: string | null; description: string; qty: number; unit?: string };

/** Shared totals block used by every commercial document. */
const totals = () => ({
  subtotal: money().notNull().default(0),
  discount: money().notNull().default(0),
  taxable: money().notNull().default(0),
  cgst: money().notNull().default(0),
  sgst: money().notNull().default(0),
  igst: money().notNull().default(0),
  roundOff: money().notNull().default(0),
  total: money().notNull().default(0),
});

/** Shared commercial line columns. */
const lineCols = () => ({
  itemId: text(),
  description: text().notNull(),
  hsnSac: text(),
  unit: text().notNull().default('Nos'),
  qty: qty().notNull(),
  rate: money().notNull(),
  discountPct: pct().notNull().default(0),
  gstRate: pct().notNull(),
  taxable: money().notNull(),
  taxAmount: money().notNull(),
  amount: money().notNull(),
  sortOrder: integer().notNull().default(0),
});

// ───────────────────────────── Org & access ─────────────────────────────

export const companySettings = pgTable('company_settings', {
  id: integer().primaryKey().default(1),
  name: text().notNull(),
  legalName: text(),
  gstin: text(),
  pan: text(),
  stateName: text().notNull(),
  stateCode: text().notNull(), // GST state code, e.g. "27"
  address: text(),
  /** registered office, printed on documents beside the working office address */
  registeredAddress: text(),
  /** LUT reference (ARN) for exports without payment of IGST — printed on export invoices */
  lutArn: text(),
  city: text(),
  pincode: text(),
  phone: text(),
  email: text(),
  website: text(),
  bankName: text(),
  bankAccount: text(),
  bankIfsc: text(),
  bankBranch: text(),
  invoiceTerms: text(),
  quoteTerms: text(),
  poTerms: text(),
  officeEmail: text(), // service reports & requisitions copied here
  workdayStart: text().notNull().default('09:30'),
  /** Which steps must follow an earlier one (see services/workflow.ts) */
  workflowRules: jsonb().$type<Record<string, boolean>>().notNull().default({}),
  /** team tools: who may message whom (ALL = everyone; DEPARTMENT = own department, department heads and Management) */
  teamConfig: jsonb().$type<{ messaging?: 'ALL' | 'DEPARTMENT' }>().notNull().default({}),
  /** expense claims: everyone's claims go first to firstApproverId, then to finalApproverId (unset = reporting manager, then accounts) */
  expenseFlow: jsonb().$type<{ firstApproverId?: string | null; finalApproverId?: string | null }>().notNull().default({}),
  /** official email domains that may sign in (sub-domains included); other addresses only if the Super Admin allows them per user */
  loginDomains: text().array().notNull().default(['tisa.in']),
  /** rate card for quotation costing: manpower roles (₹/man-day), transport presets, service cost % of project value */
  costingConfig: jsonb().$type<CostingConfig>().notNull().default({}),
  /** Quote generator settings (Settings → Quote Generator): see services/generatorConfig.ts */
  generatorConfig: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  /** payroll policy: hours rule, weekly offs, per-day basis, statutory deductions, leave accrual (see services/payroll.ts) */
  payrollConfig: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: updatedAt(),
});

export const roles = pgTable('roles', {
  id: id(),
  name: text().notNull().unique(),
  description: text(),
  permissions: text().array().notNull().default([]),
  isSystem: boolean().notNull().default(false),
  createdAt: createdAt(),
});

export const users = pgTable('users', {
  id: id(),
  employeeCode: text().unique(),
  name: text().notNull(),
  email: text().notNull().unique(),
  phone: text(),
  passwordHash: text().notNull(),
  designation: text(),
  /** department name (kept in step with departmentId, for display / old data) */
  department: text(),
  departmentId: text().references((): AnyPgColumn => departments.id, { onDelete: 'set null' }),
  /** permissions given to this person on top of their role (e.g. purchase_orders:manual_number) */
  extraPermissions: text().array().notNull().default([]),
  roleId: text().notNull().references(() => roles.id),
  managerId: text(),
  isFieldStaff: boolean().notNull().default(false),
  active: boolean().notNull().default(true),
  /** set when an admin gives a (temporary) password — the user must choose their own at next sign-in */
  mustChangePassword: boolean().notNull().default(false),
  /** a non-official email (e.g. Gmail) that the Super Admin has allowed to sign in */
  externalEmail: boolean().notNull().default(false),
  pushToken: text(),
  lastLoginAt: ts(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Departments / verticals. The head manages everyone in the department (approvals, attendance, team views). */
export const departments = pgTable('departments', {
  id: id(),
  name: text().notNull().unique(),
  description: text(),
  headId: text().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
  active: boolean().notNull().default(true),
  createdAt: createdAt(),
});

export const refreshTokens = pgTable('refresh_tokens', {
  id: id(),
  userId: text().notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text().notNull().unique(),
  expiresAt: ts().notNull(),
  createdAt: createdAt(),
});

export const numberSeries = pgTable('number_series', {
  id: id(),
  key: text().notNull(),
  fy: text().notNull(),
  prefix: text().notNull(),
  next: integer().notNull().default(1),
}, (t) => [uniqueIndex().on(t.key, t.fy)]);

/** Admin overrides for form fields: labels, visibility, mandatory, defaults, order, and custom fields. */
export const fieldConfigs = pgTable('field_configs', {
  id: id(),
  entity: text().notNull(), // clients, sites, leads, items, vendors, tickets
  fieldKey: text().notNull(), // core column name, or custom field key
  isCustom: boolean().notNull().default(false),
  label: text(),
  type: text(), // custom: text, number, date, select, checkbox, textarea
  options: text().array(), // custom select options
  visible: boolean().notNull().default(true),
  required: boolean().notNull().default(false),
  defaultValue: text(),
  sortOrder: integer().notNull().default(0),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex().on(t.entity, t.fieldKey)]);

/** Uploaded import file awaiting confirmation (rows already parsed and mapped). */
export const importJobs = pgTable('import_jobs', {
  id: id(),
  kind: text().notNull(), // clients, items, contacts, sites
  preset: text(),
  fileName: text().notNull(),
  headers: text().array().notNull(),
  mapping: jsonb().$type<Record<string, string | null>>().notNull(),
  options: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  rows: jsonb().$type<Record<string, unknown>[]>().notNull(),
  status: text().notNull().default('PREVIEW'), // PREVIEW, DONE
  summary: jsonb(),
  createdById: text(),
  createdAt: createdAt(),
});

export const auditLogs = pgTable('audit_logs', {
  id: id(),
  userId: text(),
  action: text().notNull(),
  entity: text().notNull(),
  entityId: text(),
  data: jsonb(),
  ip: text(),
  createdAt: createdAt(),
}, (t) => [index().on(t.entity, t.entityId)]);

// ───────────────────────────── Masters ─────────────────────────────

export const clients = pgTable('clients', {
  id: id(),
  code: text().notNull().unique(),
  name: text().notNull(),
  type: text().notNull().default('CORPORATE'), // CORPORATE, RESIDENTIAL_SOCIETY, GOVERNMENT, INDIVIDUAL, BUILDER
  gstin: text(),
  pan: text(),
  billingAddress: text(),
  city: text(),
  stateName: text(),
  stateCode: text(),
  pincode: text(),
  contactName: text(),
  phone: text(),
  email: text(),
  paymentTermsDays: integer().notNull().default(30),
  creditLimit: money(),
  notes: text(),
  active: boolean().notNull().default(true),
  customFields: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  externalRef: text(), // id in the system this record was imported from (e.g. FFH ERP)
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sites = pgTable('sites', {
  id: id(),
  code: text().notNull().unique(),
  clientId: text().notNull().references(() => clients.id),
  name: text().notNull(),
  address: text(),
  city: text(),
  stateName: text(),
  stateCode: text(),
  pincode: text(),
  gstin: text(),
  contactName: text(),
  phone: text(),
  email: text(),
  latitude: doublePrecision(),
  longitude: doublePrecision(),
  geofenceMeters: integer().notNull().default(300),
  active: boolean().notNull().default(true),
  customFields: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  externalRef: text(), // id in the system this record was imported from (e.g. FFH ERP)
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index().on(t.clientId)]);

export const leads = pgTable('leads', {
  id: id(),
  code: text().notNull().unique(),
  companyName: text().notNull(),
  contactName: text(),
  phone: text(),
  email: text(),
  city: text(),
  address: text(),
  source: text(), // REFERRAL, WEBSITE, INDIAMART, COLD_CALL, EXISTING_CLIENT, TENDER, OTHER
  status: text().notNull().default('NEW'), // NEW, CONTACTED, SITE_SURVEY, QUOTED, NEGOTIATION, WON, LOST
  systems: text().array().notNull().default([]),
  estimatedValue: money(),
  assignedToId: text().references(() => users.id),
  nextFollowUp: ts(),
  lostReason: text(),
  notes: text(),
  convertedClientId: text().references(() => clients.id),
  /** quote generator: VILLA, RESIDENTIAL, COMMERCIAL, HOSPITALITY, HEALTHCARE, DATA_CENTRE */
  projectType: text(),
  /** INDIA (INR) or GLOBAL (US$) */
  region: text(),
  customFields: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  externalRef: text(), // id in the system this record was imported from (e.g. FFH ERP)
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const leadActivities = pgTable('lead_activities', {
  id: id(),
  leadId: text().notNull().references(() => leads.id, { onDelete: 'cascade' }),
  type: text().notNull(), // CALL, MEETING, EMAIL, SITE_VISIT, NOTE
  note: text().notNull(),
  userId: text(),
  createdAt: createdAt(),
});

export const systemCategories = pgTable('system_categories', {
  id: id(),
  name: text().notNull().unique(),
  code: text().notNull().unique(),
  description: text(),
  sortOrder: integer().notNull().default(0),
});

export const items = pgTable('items', {
  id: id(),
  sku: text().notNull().unique(),
  name: text().notNull(),
  type: text().notNull(), // PRODUCT, ACCESSORY, SERVICE
  categoryId: text().notNull().references(() => systemCategories.id),
  brand: text(),
  model: text(),
  description: text(),
  hsnSac: text(),
  unit: text().notNull().default('Nos'),
  gstRate: pct().notNull().default(18),
  purchasePrice: money().notNull().default(0),
  salePrice: money().notNull().default(0),
  /** installation rate per unit (quote generator: supply = sale price, installation = this) */
  installPrice: money().notNull().default(0),
  reorderLevel: qty().notNull().default(0),
  trackStock: boolean().notNull().default(true),
  warrantyMonths: integer(),
  active: boolean().notNull().default(true),
  subCategory: text(),
  location: text(), // store / rack / bin
  customFields: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  externalRef: text(), // id in the system this record was imported from (e.g. FFH ERP)
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index().on(t.categoryId)]);

export const vendors = pgTable('vendors', {
  id: id(),
  code: text().notNull().unique(),
  name: text().notNull(),
  gstin: text(),
  pan: text(),
  address: text(),
  city: text(),
  stateName: text(),
  stateCode: text(),
  contactName: text(),
  phone: text(),
  email: text(),
  paymentTermsDays: integer().notNull().default(30),
  active: boolean().notNull().default(true),
  customFields: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  externalRef: text(), // id in the system this record was imported from (e.g. FFH ERP)
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const stockMovements = pgTable('stock_movements', {
  id: id(),
  itemId: text().notNull().references(() => items.id),
  qty: qty().notNull(), // +in / -out
  rate: money(),
  location: text().notNull().default('MAIN'),
  refType: text().notNull(), // GRN, DC, ADJUSTMENT, OPENING, SERVICE_REPORT, REQUISITION
  refId: text(),
  refNo: text(),
  note: text(),
  createdById: text(),
  createdAt: createdAt(),
}, (t) => [index().on(t.itemId), index().on(t.refType, t.refId)]);

// ───────────────────────────── Sales cycle ─────────────────────────────

export type QuoteAccessory = { itemId: string | null; description: string; unit: string; qty: number; rate: number; remarks?: string | null; source?: 'TEMPLATE' | 'MANUAL' };

/** A system on a project quotation — one client BOQ sheet (Cable trays, IT, CCTV …) with the totals the client's sheet shows. */
export type QuoteSystem = { name: string; fileName?: string | null; sheet?: string | null; documentNo?: string | null; docDate?: string | null;
  client?: { supply: number | null; install: number | null; total: number | null } | null; importedAt: string; importedBy?: string | null };

export const quotations = pgTable('quotations', {
  id: id(),
  number: text().notNull().unique(),
  revision: integer().notNull().default(0),
  parentId: text(),
  date: ts().notNull().defaultNow(),
  validUntil: ts(),
  clientId: text().references(() => clients.id),
  leadId: text().references(() => leads.id),
  siteId: text().references(() => sites.id),
  subject: text(),
  placeOfSupply: text(),
  status: text().notNull().default('DRAFT'), // DRAFT, PENDING_APPROVAL, APPROVED, SENT, ACCEPTED, REJECTED, REVISED, CONVERTED
  paymentTerms: jsonb().$type<PaymentTerm[]>(),
  terms: text(),
  notes: text(),
  /** document currency (INR, or e.g. USD for an export); amounts on the document are in this currency */
  currency: text().notNull().default('INR'),
  /** for a foreign-currency document: INR per unit of currency, entered per document (books / reports in INR) */
  exchangeRate: numeric({ precision: 12, scale: 4, mode: 'number' }),
  ...totals(),
  createdById: text(),
  approvedById: text(),
  /** raised from this requisition (site request) */
  requisitionId: text(),
  /** internal costing (never printed): execution manpower, transport, service cost for the year, other costs */
  costing: jsonb().$type<QuoteCosting>(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  /** accessories & consumables for this job (internal — never printed, not billed); become the order's approved accessories list on conversion */
  accessories: jsonb().$type<QuoteAccessory[]>(),
  /** project quotation: the systems (client BOQs) it is made of, in order; null = an ordinary quotation */
  systems: jsonb().$type<QuoteSystem[]>(),
  /** printing lines that have supply and installation rates: SPLIT = both columns, COMBINED = one unit rate */
  rateDisplay: text().notNull().default('SPLIT'),
  /** quote generator: project type, region (INDIA / GLOBAL), design standard (EN54, UL, FM, LPCB) and the takeoff it was made from */
  projectType: text(),
  region: text(),
  designStandard: text(),
  takeoffId: text(),
});

export const quotationItems = pgTable('quotation_items', {
  id: id(),
  quotationId: text().notNull().references(() => quotations.id, { onDelete: 'cascade' }),
  ...lineCols(),
  /** client BOQ lines: the system (BOQ sheet), its heading, the client's Sr. No., supply + installation rates (rate = their sum), remarks, floor-wise quantities */
  system: text(),
  section: text(),
  srNo: text(),
  supplyRate: money(),
  installRate: money(),
  remarks: text(),
  breakup: jsonb().$type<Record<string, number>>(),
  /** internal costing (never printed): our purchase rate and who quoted it */
  costRate: money(),
  costVendorId: text(),
  costVendor: text(),
});

export type CostingConfig = {
  manpowerRoles?: { key: string; label: string; dayRate: number }[];
  transportPresets?: { label: string; amount: number }[];
  /** default service cost for the year as % of the quotation value */
  servicePct?: number;
  /** gross margin % below which the approver is warned */
  minGpPct?: number;
  /** POs with a total (incl. GST) below this go straight to the purchase team — no approval (0 = off) */
  poNoApprovalBelow?: number;
};
export type QuoteCosting = {
  manpower?: { role: string; label: string; dayRate: number; people: number; days: number }[];
  transport?: { label: string; amount: number }[];
  serviceCost?: number | null;
  serviceNote?: string | null;
  /** maintenance for the year: visits × (full / half day) × people × day rate */
  maintenance?: { visits: number; duration: 'FULL' | 'HALF'; people: number; role: string; label: string; dayRate: number } | null;
  other?: { label: string; amount: number }[];
};

// ───────────────────────────── Quote generator ─────────────────────────────

/** How a rule counts: per room, per m² of rooms, per floor, per m² of a floor, per entry / exit, once per project, or per unit of other components. */
export type RuleBasis = 'ROOM' | 'AREA' | 'FLOOR' | 'FLOOR_AREA' | 'ENTRY' | 'PROJECT' | 'COMPONENT';

/**
 * Quantity rules: turn a project's floors and rooms into device quantities for one system (a system category code).
 * Empty projectTypes / standards / roomTypes = applies to all.
 */
export const estimationRules = pgTable('estimation_rules', {
  id: id(),
  /** system category code (FA, CCTV, PA …) */
  system: text().notNull(),
  /** what is counted, e.g. "Smoke detector" — lines with the same component add up */
  component: text().notNull(),
  unit: text().notNull().default('Nos'),
  projectTypes: text().array().notNull().default([]),
  standards: text().array().notNull().default([]),
  basis: text().$type<RuleBasis>().notNull(),
  roomTypes: text().array().notNull().default([]),
  /** AREA / FLOOR_AREA: m² covered by one unit */
  perArea: numeric({ precision: 10, scale: 2, mode: 'number' }),
  /** units per room / floor / entry / project, or per unit of the components named in ofComponents */
  qty: numeric({ precision: 10, scale: 4, mode: 'number' }).notNull().default(1),
  /** COMPONENT basis: the components this one follows (e.g. NVR per camera) */
  ofComponents: text().array().notNull().default([]),
  /** AREA basis: at least this many in each room */
  minPerRoom: integer().notNull().default(0),
  /** item used for this component when the brand chosen has no better match */
  itemId: text().references(() => items.id),
  sortOrder: integer().notNull().default(0),
  active: boolean().notNull().default(true),
  notes: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index().on(t.system)]);

export type TakeoffRoom = { type: string; count: number; areaSqm?: number | null; label?: string | null; fromDrawing?: boolean };
/** a device counted directly on the survey (no rooms or area needed); it replaces the calculated count of that component */
export type TakeoffDevice = { system: string; component: string; qty: number; unit?: string | null };
/** a device marked on the floor's drawing; x and y run 0–1 across and down the drawing image */
export type TakeoffMark = { x: number; y: number; system: string; component: string };
/** the floor's drawing (PDF page or DXF plan, kept as an image) with the devices marked on it; each mark counts as one device */
/** a room found on the drawing, kept so devices can be placed again automatically; positions 0–1 like marks */
export type LayoutSpot = { label: string; type: string; areaSqm?: number | null; at: { x: number; y: number }; polygon?: { x: number; y: number }[] | null };
export type LayoutSymbol = { block: string; layer: string; positions: { x: number; y: number }[] };
export type TakeoffLayout = {
  kind: 'PDF' | 'DXF'; fileName: string; imageId: string; width: number; height: number; marks: TakeoffMark[];
  spots?: LayoutSpot[] | null; symbols?: LayoutSymbol[] | null;
};
export type TakeoffFloor = { name: string; entries: number; rooms: TakeoffRoom[]; devices?: TakeoffDevice[]; layout?: TakeoffLayout | null };
export type TakeoffLine = {
  key: string; system: string; component: string; description: string; unit: string; itemId: string | null; brand?: string | null;
  qty: number; breakup: Record<string, number> | null;
  /** in the takeoff's currency */
  supplyRate: number; installRate: number;
  /** purchase cost, ₹ */
  costRate: number | null;
  ruleIds: string[];
  /** added by hand (kept on recalculation) / item or rates changed by hand (kept when the component comes out again) */
  manual?: boolean; edited?: boolean; flags?: string[];
};

/** A quote generator job: project setup + quantities (from a survey, a layout or a BOQ) → priced lines → a quotation. */
export const takeoffs = pgTable('takeoffs', {
  id: id(),
  number: text().notNull().unique(),
  /** SURVEY | LAYOUT | BOQ */
  source: text().notNull().default('SURVEY'),
  /** show quantities floor by floor on the quotation and proposal; off = project totals only */
  byFloor: boolean().notNull().default(false),
  /** DRAFT | QUOTED */
  status: text().notNull().default('DRAFT'),
  clientId: text().references(() => clients.id),
  leadId: text().references(() => leads.id),
  siteId: text().references(() => sites.id),
  subject: text(),
  projectType: text().notNull(),
  region: text().notNull().default('INDIA'),
  designStandard: text().notNull().default('EN54'),
  currency: text().notNull().default('INR'),
  /** INR per US$ for a global project */
  exchangeRate: numeric({ precision: 12, scale: 4, mode: 'number' }),
  systems: text().array().notNull().default([]),
  /** preferred brand per system code */
  brands: jsonb().$type<Record<string, string>>().notNull().default({}),
  floors: jsonb().$type<TakeoffFloor[]>().notNull().default([]),
  lines: jsonb().$type<TakeoffLine[]>().notNull().default([]),
  quotationId: text(),
  notes: text(),
  createdById: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export type SourceData = {
  system: string; soNumber: string; title?: string | null; owner?: string | null; allocatedTo?: string | null;
  deliveryStatus?: string | null; billingStatus?: string | null; installedStatus?: string | null; approvalStatus?: string | null;
  soValue?: number | null; basicValue?: number | null; summaryOnly?: boolean; importedAt?: string;
};

/** Order form / work order confirmed by the client. */
export const salesOrders = pgTable('sales_orders', {
  id: id(),
  number: text().notNull().unique(),
  date: ts().notNull().defaultNow(),
  quotationId: text().references(() => quotations.id),
  clientId: text().notNull().references(() => clients.id),
  siteId: text().references(() => sites.id),
  clientPoNo: text(),
  clientPoDate: ts(),
  placeOfSupply: text(),
  status: text().notNull().default('OPEN'), // OPEN, IN_PROGRESS, COMPLETED, CLOSED, CANCELLED
  /** Default milestone schedule; must total 100 */
  paymentTerms: jsonb().$type<PaymentTerm[]>().notNull(),
  expectedCompletion: ts(),
  terms: text(),
  notes: text(),
  /** Reference of the document this order was imported from, e.g. "FFH:261016001" — blocks importing it twice */
  sourceRef: text(),
  /** Details carried over from the source system (FFH title, owner, statuses, values; summaryOnly = lines not imported yet) */
  sourceData: jsonb().$type<SourceData>(),
  /** document currency (INR, or e.g. USD for an export); amounts on the document are in this currency */
  currency: text().notNull().default('INR'),
  /** for a foreign-currency document: INR per unit of currency, entered per document (books / reports in INR) */
  exchangeRate: numeric({ precision: 12, scale: 4, mode: 'number' }),
  ...totals(),
  createdById: text(),
  /** project in charge (usually from the Projects department) — reports to the Projects head */
  projectInchargeId: text().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
  /** set when this order was merged into another order of the same project (status MERGED) */
  mergedIntoId: text(),
  /** RA bills raised before the ERP (e.g. 19 when the first RA bill made here is RA 020) — continues the client's RA numbering */
  raBillOffset: integer().notNull().default(0),
  /** PROGRESS: running bills follow delivery challans / installed qty in the ERP. CERTIFIED: the client certifies quantities (RA bills) —
   *  accounts bill any quantity up to the ordered qty, carrying on from the last RA's cumulative figures */
  billingBasis: text().notNull().default('PROGRESS'),
  /** a project (site execution with a team, material tracking, requisitions, installation) — not every order is one */
  isProject: boolean().notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index().on(t.sourceRef)]);

export const salesOrderItems = pgTable('sales_order_items', {
  id: id(),
  orderId: text().notNull().references(() => salesOrders.id, { onDelete: 'cascade' }),
  ...lineCols(),
  /** client BOQ lines: the system (BOQ sheet), its heading, the client's Sr. No., supply + installation rates (rate = their sum), remarks, floor-wise quantities */
  system: text(),
  section: text(),
  srNo: text(),
  supplyRate: money(),
  installRate: money(),
  remarks: text(),
  /** Optional per-line override of the order's milestone schedule */
  paymentTerms: jsonb().$type<PaymentTerm[]>(),
  deliveredQty: qty().notNull().default(0),
  installedQty: qty().notNull().default(0),
  /** line no. in the source document (BOQ / RA bill Sr. No.) — matches the line when the next RA bill is imported */
  sourceKey: text(),
  /** billed as per the client's RA sheet only (description, qty, rate) — no inventory item, never delivered from stores */
  billingOnly: boolean().notNull().default(false),
  /** rate for particular payment stages when it differs from the line rate (e.g. an escalation on supply only) — { DELIVERY: 1296.5 } */
  stageRates: jsonb().$type<Partial<Record<MilestoneStage, number>>>(),
  /** the stage rate applies only beyond this cumulative quantity of the stage — what was delivered before the revision stays at the line rate */
  stageRateFromQty: jsonb().$type<Partial<Record<MilestoneStage, number>>>(),
});

/**
 * Request to add quantity to an order line — typically a rate-only item (rate agreed with the client, qty 0) once the site needs it,
 * or extra quantity beyond the BOQ. The line's quantity changes only when an approver (orders:approve) accepts it.
 */
export const orderQtyRequests = pgTable('order_qty_requests', {
  id: id(),
  orderId: text().notNull().references(() => salesOrders.id, { onDelete: 'cascade' }),
  /** the line to add to — null while a new item is waiting for approval (set to the new line once approved) */
  orderItemId: text().references(() => salesOrderItems.id, { onDelete: 'cascade' }),
  /** a new item for the order: added as a line on approval */
  newLine: jsonb().$type<{ itemId: string | null; description: string; unit: string; rate: number; gstRate: number; hsnSac: string | null; discountPct: number }>(),
  addQty: qty().notNull(),
  reason: text().notNull(),
  status: text().notNull().default('PENDING'), // PENDING, APPROVED, REJECTED
  requestedById: text().notNull(),
  decidedById: text(),
  decidedAt: ts(),
  decisionNote: text(),
  /** e.g. client's approval reference (mail / letter / MB sheet) */
  clientRef: text(),
  createdAt: createdAt(),
}, (t) => [index().on(t.orderId), index().on(t.status)]);

/**
 * Quantities billed per milestone before the ERP (earlier RA bills from the client's running-bill sheet).
 * They count as already billed for the order line, but are not invoices: no GST, receivables or numbering.
 */
export const billingOpenings = pgTable('billing_openings', {
  id: id(),
  orderId: text().notNull().references(() => salesOrders.id, { onDelete: 'cascade' }),
  orderItemId: text().notNull().references(() => salesOrderItems.id, { onDelete: 'cascade' }),
  milestone: text().notNull(),
  qty: qty().notNull(),
  taxable: money().notNull().default(0),
  /** e.g. "RA Bill No. 020 sheet — previous quantities" */
  source: text(),
  createdById: text(),
  createdAt: createdAt(),
}, (t) => [index().on(t.orderItemId, t.milestone)]);

// ───────────────────────────── Accessories / consumables ─────────────────────────────

/** Template: what one unit of an item needs, e.g. 1 IP camera → 2 RJ45 connectors + 1 junction box + 20 m CAT6. */
export const itemAccessories = pgTable('item_accessories', {
  id: id(),
  itemId: text().notNull().references(() => items.id, { onDelete: 'cascade' }),
  accessoryItemId: text().notNull().references(() => items.id),
  qtyPer: qty().notNull(), // per 1 unit of the parent item
  notes: text(),
  sortOrder: integer().notNull().default(0),
}, (t) => [index().on(t.itemId), uniqueIndex().on(t.itemId, t.accessoryItemId)]);

/** Accessories / consumables needed to execute an order. Internal cost — not billed to the client. */
export const accessorySheets = pgTable('accessory_sheets', {
  id: id(),
  number: text().notNull().unique(),
  orderId: text().notNull().references(() => salesOrders.id),
  status: text().notNull().default('DRAFT'), // DRAFT, SUBMITTED, APPROVED, REJECTED
  /** MAIN: the order's accessories list. ADDON: a later list for items needed after it was approved, with its own approval */
  kind: text().notNull().default('MAIN'),
  /** 1 for the main list; add-on lists are 2, 3 … per order */
  seq: integer().notNull().default(1),
  notes: text(),
  preparedById: text(),
  approvedById: text(),
  approvedAt: ts(),
  estimatedCost: money().notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index().on(t.orderId)]);

export const accessorySheetLines = pgTable('accessory_sheet_lines', {
  id: id(),
  sheetId: text().notNull().references(() => accessorySheets.id, { onDelete: 'cascade' }),
  orderItemId: text(), // the order line it is for (null = for the whole order)
  itemId: text(), // inventory item (null = free text)
  description: text().notNull(),
  unit: text().notNull().default('Nos'),
  qty: qty().notNull(),
  rate: money().notNull().default(0), // estimated cost (purchase price)
  source: text().notNull().default('MANUAL'), // TEMPLATE, MANUAL
  remarks: text(),
  sortOrder: integer().notNull().default(0),
}, (t) => [index().on(t.sheetId)]);

// ───────────────────────────── Purchase cycle ─────────────────────────────

export const purchaseOrders = pgTable('purchase_orders', {
  id: id(),
  number: text().notNull().unique(),
  date: ts().notNull().defaultNow(),
  vendorId: text().notNull().references(() => vendors.id),
  salesOrderId: text().references(() => salesOrders.id),
  deliverToSiteId: text().references(() => sites.id),
  expectedDate: ts(),
  status: text().notNull().default('DRAFT'), // DRAFT, PENDING_APPROVAL, APPROVED, SENT, PARTIALLY_RECEIVED, RECEIVED, CLOSED, CANCELLED
  terms: text(),
  notes: text(),
  /** e.g. "FFH:PO:261016001" — the document this was imported from (history) */
  sourceRef: text(),
  isInterState: boolean().notNull().default(false),
  ...totals(),
  createdById: text(),
  approvedById: text(),
  /** under the small-PO limit (Settings → Workflow rules): went to the purchase team without approval */
  autoApproved: boolean().notNull().default(false),
  /** why it was sent back to the person who made it (send back while pending, or recalled after approval for changes) — cleared on resubmit */
  returnNote: text(),
  /** raised from this requisition (site request) */
  requisitionId: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const purchaseOrderItems = pgTable('purchase_order_items', {
  id: id(),
  poId: text().notNull().references(() => purchaseOrders.id, { onDelete: 'cascade' }),
  ...lineCols(),
  receivedQty: qty().notNull().default(0),
});

export const goodsReceipts = pgTable('goods_receipts', {
  id: id(),
  number: text().notNull().unique(),
  date: ts().notNull().defaultNow(),
  poId: text().notNull().references(() => purchaseOrders.id),
  vendorId: text().notNull().references(() => vendors.id),
  vendorInvoiceNo: text(),
  vendorInvoiceDate: ts(),
  location: text().notNull().default('MAIN'),
  /** POSTED; PENDING_APPROVAL when a line is received more than 10% over its PO quantity (stock moves only once approved); REJECTED; CANCELLED */
  status: text().notNull().default('POSTED'),
  notes: text(),
  sourceRef: text(), // imported from the old ERP (history — no stock was moved)
  receivedById: text(),
  /** why more than the PO + 10% came in (asked when the GRN needs approval) */
  overQtyReason: text(),
  approvedById: text(),
  approvedAt: ts(),
  rejectReason: text(),
  createdAt: createdAt(),
});

export const goodsReceiptItems = pgTable('goods_receipt_items', {
  id: id(),
  grnId: text().notNull().references(() => goodsReceipts.id, { onDelete: 'cascade' }),
  poItemId: text().notNull().references(() => purchaseOrderItems.id),
  itemId: text(),
  description: text().notNull(),
  hsnSac: text(),
  unit: text(),
  receivedQty: qty().notNull(),
  acceptedQty: qty().notNull(),
  rejectedQty: qty().notNull().default(0),
  serialNos: text(),
  remarks: text(),
});

/** Vendor (purchase) bills — what we owe suppliers; payments made against them. */
export const vendorBills = pgTable('vendor_bills', {
  id: id(),
  number: text().notNull().unique(), // our reference, e.g. TTS/VB/26-27/0001
  billNo: text().notNull(), // the supplier's invoice number
  billDate: date({ mode: 'string' }).notNull(),
  dueDate: date({ mode: 'string' }),
  vendorId: text().notNull().references(() => vendors.id),
  poId: text().references(() => purchaseOrders.id),
  /** the goods receipt this bill is for (flow: PO → GRN → vendor bill) */
  grnId: text().references(() => goodsReceipts.id),
  orderId: text().references(() => salesOrders.id), // the client order the material was bought for
  isInterState: boolean().notNull().default(false),
  status: text().notNull().default('UNPAID'), // UNPAID, PARTIALLY_PAID, PAID, CANCELLED
  notes: text(),
  ...totals(),
  amountPaid: money().notNull().default(0),
  sourceRef: text(),
  createdById: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index().on(t.vendorId), index().on(t.poId), index().on(t.orderId), index().on(t.status)]);

export const vendorBillItems = pgTable('vendor_bill_items', {
  id: id(),
  billId: text().notNull().references(() => vendorBills.id, { onDelete: 'cascade' }),
  poItemId: text().references(() => purchaseOrderItems.id),
  grnItemId: text().references(() => goodsReceiptItems.id),
  ...lineCols(),
}, (t) => [index().on(t.billId), index().on(t.grnItemId)]);

export const vendorPayments = pgTable('vendor_payments', {
  id: id(),
  number: text().notNull().unique(),
  billId: text().notNull().references(() => vendorBills.id),
  date: ts().notNull().defaultNow(),
  amount: money().notNull(),
  tdsAmount: money().notNull().default(0),
  mode: text().notNull(), // NEFT, RTGS, IMPS, CHEQUE, UPI, CASH
  reference: text(),
  notes: text(),
  createdById: text(),
  createdAt: createdAt(),
}, (t) => [index().on(t.billId)]);

export const deliveryChallans = pgTable('delivery_challans', {
  id: id(),
  number: text().notNull().unique(),
  date: ts().notNull().defaultNow(),
  type: text().notNull().default('SUPPLY'), // SUPPLY, RETURNABLE, JOB_WORK, SITE_TRANSFER
  orderId: text().references(() => salesOrders.id),
  clientId: text().notNull().references(() => clients.id),
  siteId: text().references(() => sites.id),
  vehicleNo: text(),
  transporter: text(),
  ewayBillNo: text(),
  location: text().notNull().default('MAIN'),
  /** DISPATCHED, DELIVERED, CANCELLED; PENDING_APPROVAL when it sends more than the order (stock moves only once approved); REJECTED */
  status: text().notNull().default('DISPATCHED'),
  receivedBy: text(),
  /** why more than the order is being sent (asked when the challan needs approval) */
  overQtyReason: text(),
  approvedById: text(),
  approvedAt: ts(),
  rejectReason: text(),
  notes: text(),
  sourceRef: text(), // imported from the old ERP (history — no stock or delivered qty was moved)
  createdById: text(),
  /** raised from this requisition (site request) */
  requisitionId: text(),
  createdAt: createdAt(),
});

export const deliveryChallanItems = pgTable('delivery_challan_items', {
  id: id(),
  challanId: text().notNull().references(() => deliveryChallans.id, { onDelete: 'cascade' }),
  orderItemId: text().references(() => salesOrderItems.id),
  itemId: text(),
  description: text().notNull(),
  hsnSac: text(),
  /** own wording for this line; printed instead of the item name when useAltDescription is on */
  altDescription: text(),
  useAltDescription: boolean().notNull().default(false),
  unit: text().notNull().default('Nos'),
  qty: qty().notNull(),
  /** part of qty beyond what the order (or its accessories list) still has to send — needed the approval */
  excessQty: qty().notNull().default(0),
  serialNos: text(),
});

// ───────────────────────────── Billing ─────────────────────────────

export const amcContracts = pgTable('amc_contracts', {
  id: id(),
  number: text().notNull().unique(),
  clientId: text().notNull().references(() => clients.id),
  siteId: text().notNull().references(() => sites.id),
  type: text().notNull().default('NON_COMPREHENSIVE'), // COMPREHENSIVE, NON_COMPREHENSIVE
  kind: text().notNull().default('AMC'), // AMC, WARRANTY
  systems: text().array().notNull().default([]),
  startDate: date({ mode: 'string' }).notNull(),
  endDate: date({ mode: 'string' }).notNull(),
  value: money().notNull(),
  visitsPerYear: integer().notNull().default(4),
  billingCycle: text().notNull().default('YEARLY'),
  responseHours: integer().notNull().default(24),
  status: text().notNull().default('ACTIVE'), // ACTIVE, EXPIRED, CANCELLED, RENEWED
  scope: text(),
  sourceRef: text(), // imported from the old ERP
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const invoices = pgTable('invoices', {
  id: id(),
  number: text().notNull().unique(),
  type: text().notNull().default('TAX_INVOICE'), // TAX_INVOICE, RUNNING_BILL, SERVICE, AMC, PROFORMA
  raBillNo: integer(), // running-account bill sequence within the order
  date: ts().notNull().defaultNow(),
  dueDate: ts(),
  clientId: text().notNull().references(() => clients.id),
  siteId: text().references(() => sites.id),
  orderId: text().references(() => salesOrders.id),
  amcId: text().references(() => amcContracts.id),
  ticketId: text(),
  placeOfSupply: text().notNull(),
  isInterState: boolean().notNull(),
  billingGstin: text(),
  status: text().notNull().default('DRAFT'), // DRAFT, ISSUED, PARTIALLY_PAID, PAID, CANCELLED
  notes: text(),
  terms: text(),
  /** document currency (INR, or e.g. USD for an export); amounts on the document are in this currency */
  currency: text().notNull().default('INR'),
  /** for a foreign-currency document: INR per unit of currency, entered per document (books / reports in INR) */
  exchangeRate: numeric({ precision: 12, scale: 4, mode: 'number' }),
  ...totals(),
  amountPaid: money().notNull().default(0),
  sourceRef: text(), // imported from the old ERP
  createdById: text(),
  /** raised from this requisition (site request) */
  requisitionId: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const invoiceItems = pgTable('invoice_items', {
  id: id(),
  invoiceId: text().notNull().references(() => invoices.id, { onDelete: 'cascade' }),
  orderItemId: text().references(() => salesOrderItems.id),
  ...lineCols(),
  /** Milestone billing: stage + % of the full line rate billed in this line */
  milestone: text(),
  milestonePercent: pct(),
  /** own wording for this line; printed instead of the item description when useAltDescription is on */
  altDescription: text(),
  useAltDescription: boolean().notNull().default(false),
}, (t) => [index().on(t.orderItemId, t.milestone)]);

export const paymentReceipts = pgTable('payment_receipts', {
  id: id(),
  number: text().notNull().unique(),
  invoiceId: text().notNull().references(() => invoices.id),
  date: ts().notNull().defaultNow(),
  amount: money().notNull(),
  tdsAmount: money().notNull().default(0),
  mode: text().notNull(), // NEFT, RTGS, CHEQUE, UPI, CASH
  reference: text(),
  notes: text(),
  createdById: text(),
  createdAt: createdAt(),
});

// ───────────────────────────── Service ─────────────────────────────

export const tickets = pgTable('tickets', {
  id: id(),
  number: text().notNull().unique(),
  type: text().notNull(), // COMPLAINT, PREVENTIVE_MAINTENANCE, PAID_VISIT, INSTALLATION, SITE_SURVEY
  priority: text().notNull().default('MEDIUM'), // LOW, MEDIUM, HIGH, CRITICAL
  status: text().notNull().default('OPEN'), // OPEN, ASSIGNED, IN_PROGRESS, ON_HOLD, RESOLVED, CLOSED, CANCELLED
  clientId: text().notNull().references(() => clients.id),
  siteId: text().notNull().references(() => sites.id),
  amcId: text().references(() => amcContracts.id),
  /** installation work: the order (and the delivery challan) it installs */
  orderId: text().references((): AnyPgColumn => salesOrders.id),
  challanId: text().references((): AnyPgColumn => deliveryChallans.id),
  categoryId: text().references(() => systemCategories.id),
  title: text().notNull(),
  description: text(),
  isBillable: boolean().notNull().default(false),
  visitCharge: money(),
  reportedBy: text(),
  reportedPhone: text(),
  source: text().notNull().default('WEB'), // WEB, MOBILE, PHONE, EMAIL
  raisedById: text().references(() => users.id),
  assignedToId: text().references(() => users.id),
  scheduledAt: ts(),
  /** last day of the work (e.g. an installation spread over several days) — the assignee is booked from scheduledAt to this */
  scheduledEnd: ts(),
  slaDueAt: ts(),
  resolvedAt: ts(),
  closedAt: ts(),
  customFields: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  sourceRef: text(), // imported from the old ERP
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index().on(t.status), index().on(t.assignedToId), index().on(t.orderId)]);

export const ticketUpdates = pgTable('ticket_updates', {
  id: id(),
  ticketId: text().notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  userId: text(),
  status: text(),
  note: text().notNull(),
  createdAt: createdAt(),
});

export const serviceReports = pgTable('service_reports', {
  id: id(),
  number: text().notNull().unique(),
  ticketId: text().references(() => tickets.id),
  siteId: text().notNull().references(() => sites.id),
  technicianId: text().notNull().references(() => users.id),
  visitDate: ts().notNull().defaultNow(),
  timeIn: ts(),
  timeOut: ts(),
  natureOfWork: text().notNull(), // BREAKDOWN, PREVENTIVE, INSTALLATION, INSPECTION, OTHER
  systems: text().array().notNull().default([]),
  observations: text(),
  workDone: text().notNull(),
  materialsUsed: jsonb().$type<MaterialUsed[]>(),
  pendingWork: text(),
  recommendations: text(),
  workStatus: text().notNull().default('COMPLETED'), // COMPLETED, PARTIAL, PENDING
  clientName: text(),
  clientDesignation: text(),
  clientEmail: text(),
  clientRemarks: text(),
  clientRating: integer(),
  signaturePath: text(),
  latitude: doublePrecision(),
  longitude: doublePrecision(),
  pdfPath: text(),
  emailedAt: ts(),
  emailedTo: text().array().notNull().default([]),
  status: text().notNull().default('SUBMITTED'), // SUBMITTED, REVIEWED
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ───────────────────────────── Field operations ─────────────────────────────

export const attendance = pgTable('attendance', {
  id: id(),
  userId: text().notNull().references(() => users.id),
  date: date({ mode: 'string' }).notNull(),
  checkInAt: ts(),
  checkInLat: doublePrecision(),
  checkInLng: doublePrecision(),
  checkInPhoto: text(),
  checkInAddress: text(),
  siteId: text().references(() => sites.id),
  onSite: boolean().notNull().default(false),
  distanceFromSite: doublePrecision(),
  checkOutAt: ts(),
  checkOutLat: doublePrecision(),
  checkOutLng: doublePrecision(),
  checkOutPhoto: text(),
  workMinutes: integer(),
  status: text().notNull().default('PRESENT'), // PRESENT, LATE, HALF_DAY, ABSENT, LEAVE, HOLIDAY, WEEK_OFF
  source: text().notNull().default('MOBILE'), // MOBILE, WEB, MANUAL
  remarks: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex().on(t.userId, t.date)]);

export const leaveRequests = pgTable('leave_requests', {
  id: id(),
  userId: text().notNull().references(() => users.id),
  fromDate: date({ mode: 'string' }).notNull(),
  toDate: date({ mode: 'string' }).notNull(),
  type: text().notNull(), // CASUAL, SICK, EARNED, UNPAID
  reason: text(),
  status: text().notNull().default('PENDING'), // PENDING, APPROVED, REJECTED, CANCELLED
  approverId: text(),
  /** a single half day (fromDate = toDate) */
  halfDay: boolean().notNull().default(false),
  /** working days asked for (weekly offs and holidays excluded) */
  days: numeric({ precision: 6, scale: 1, mode: 'number' }),
  /** set on approval: each date, the portion of the day, and whether it is paid from the leave balance */
  dayPlan: jsonb().$type<{ date: string; portion: number; paid: boolean }[]>(),
  paidDays: numeric({ precision: 6, scale: 1, mode: 'number' }),
  unpaidDays: numeric({ precision: 6, scale: 1, mode: 'number' }),
  /** HR entering leave on someone's behalf */
  appliedById: text(),
  createdAt: createdAt(),
});

/** Company holiday calendar — paid days off for everyone. */
export const holidays = pgTable('holidays', {
  id: id(),
  date: date({ mode: 'string' }).notNull().unique(),
  name: text().notNull(),
  createdAt: createdAt(),
});

export type PayComponent = { name: string; amount: number; pf?: boolean };

/** Salary & statutory details per employee (one row each). Only payroll:manage can see it. */
export const employeePay = pgTable('employee_pay', {
  userId: text().primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  dateOfJoining: date({ mode: 'string' }),
  dateOfLeaving: date({ mode: 'string' }),
  gender: text(), // M, F
  pan: text(),
  uan: text(),
  pfNumber: text(),
  esiNumber: text(),
  bankName: text(),
  bankAccount: text(),
  bankIfsc: text(),
  paymentMode: text().notNull().default('BANK'), // BANK, CASH, CHEQUE
  /** weekly offs for this person (0 = Sunday … 6 = Saturday); null = company default */
  weeklyOffs: integer().array(),
  /** monthly earnings at full attendance: Basic, HRA, … (pf = counts towards the PF wage) */
  components: jsonb().$type<PayComponent[]>().notNull().default([]),
  pfApplicable: boolean().notNull().default(true),
  /** PF on wages up to ₹15,000 only (statutory ceiling) */
  pfCapped: boolean().notNull().default(true),
  esiApplicable: boolean().notNull().default(true),
  ptApplicable: boolean().notNull().default(true),
  tdsMonthly: money().notNull().default(0),
  updatedById: text(),
  updatedAt: updatedAt(),
});

/** Every change to a leave balance: opening, adjustment, accrual, leave taken / given back. Balance = sum of days. */
export const leaveLedger = pgTable('leave_ledger', {
  id: id(),
  userId: text().notNull().references(() => users.id, { onDelete: 'cascade' }),
  type: text().notNull(), // CASUAL, SICK, EARNED
  date: date({ mode: 'string' }).notNull(),
  days: numeric({ precision: 6, scale: 1, mode: 'number' }).notNull(),
  kind: text().notNull(), // OPENING, ADJUSTMENT, ACCRUAL, TAKEN, RETURNED
  note: text(),
  refId: text(),
  createdById: text(),
  createdAt: createdAt(),
}, (t) => [index().on(t.userId, t.type), index().on(t.refId)]);

/** One salary sheet per month. DRAFT → FINALISED (slips released) → PAID. */
export const payrollRuns = pgTable('payroll_runs', {
  id: id(),
  month: text().notNull().unique(), // YYYY-MM
  status: text().notNull().default('DRAFT'),
  generatedAt: ts(),
  generatedById: text(),
  finalisedAt: ts(),
  finalisedById: text(),
  paidOn: date({ mode: 'string' }),
  notes: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export type PayLine = { name: string; amount: number; rate?: number; key?: string };
export type PayDays = {
  inMonth: number; divisor: number; weeklyOffs: number; holidays: number; present: number; halfDays: number; paidLeave: number;
  unpaidLeave: number; absent: number; notEmployed: number; projected: number; missingCheckout: number; lop: number; payable: number;
};

/** One employee's row in a month's salary sheet — a snapshot, so later salary changes never alter a past slip. */
export const payrollLines = pgTable('payroll_lines', {
  id: id(),
  runId: text().notNull().references(() => payrollRuns.id, { onDelete: 'cascade' }),
  userId: text().notNull().references(() => users.id),
  /** name, code, designation, department, DOJ, bank, PAN, UAN … as on the sheet */
  employee: jsonb().$type<Record<string, string | null>>().notNull().default({}),
  days: jsonb().$type<PayDays>().notNull(),
  dayDetail: jsonb().$type<{ date: string; code: string; payable: number; note?: string }[]>().notNull().default([]),
  earnings: jsonb().$type<PayLine[]>().notNull().default([]),
  extraEarnings: jsonb().$type<PayLine[]>().notNull().default([]),
  deductions: jsonb().$type<PayLine[]>().notNull().default([]),
  extraDeductions: jsonb().$type<PayLine[]>().notNull().default([]),
  employer: jsonb().$type<PayLine[]>().notNull().default([]),
  /** HR overrides kept across regeneration */
  lopOverride: numeric({ precision: 6, scale: 1, mode: 'number' }),
  tdsOverride: money(),
  rateGross: money().notNull().default(0),
  gross: money().notNull().default(0),
  totalDeductions: money().notNull().default(0),
  net: money().notNull().default(0),
  remarks: text(),
  warnings: text().array().notNull().default([]),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex().on(t.runId, t.userId), index().on(t.userId)]);

/** Any uploaded file. Geo-stamped site photos carry lat/lng/time plus a watermarked copy. */
export const attachments = pgTable('attachments', {
  id: id(),
  entityType: text().notNull(), // SITE_VISIT, TICKET, SERVICE_REPORT, EXPENSE, REQUISITION, ATTENDANCE, ...
  entityId: text(),
  fileName: text().notNull(),
  path: text().notNull(),
  mimeType: text().notNull(),
  size: integer().notNull(),
  latitude: doublePrecision(),
  longitude: doublePrecision(),
  accuracy: doublePrecision(),
  capturedAt: ts(),
  address: text(),
  siteId: text(),
  distanceFromSite: doublePrecision(),
  caption: text(),
  uploadedById: text().notNull().references(() => users.id),
  createdAt: createdAt(),
}, (t) => [index().on(t.entityType, t.entityId)]);

export const requisitions = pgTable('requisitions', {
  id: id(),
  number: text().notNull().unique(),
  type: text().notNull(), // MATERIAL, PENDING_WORK, REPAIR
  priority: text().notNull().default('MEDIUM'),
  /** may be raised before the site is known — the office assigns the client / site */
  clientId: text().references(() => clients.id),
  siteId: text().references(() => sites.id),
  ticketId: text().references(() => tickets.id),
  /** the project (order) the material is for — its order / accessories quantities apply */
  orderId: text().references((): AnyPgColumn => salesOrders.id),
  raisedById: text().notNull().references(() => users.id),
  description: text().notNull(),
  requiredBy: ts(),
  status: text().notNull().default('PENDING'), // PENDING, APPROVED, REJECTED, IN_PROGRESS, FULFILLED, RETURNED (sent back), ON_HOLD
  actionById: text(),
  actionNote: text(),
  actionAt: ts(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const requisitionItems = pgTable('requisition_items', {
  id: id(),
  requisitionId: text().notNull().references(() => requisitions.id, { onDelete: 'cascade' }),
  itemId: text(),
  description: text().notNull(),
  qty: qty().notNull(),
  unit: text().notNull().default('Nos'),
  issuedQty: qty().notNull().default(0),
  /** project requisitions: part within the order / accessories quantity, and any excess */
  coveredQty: qty().notNull().default(0),
  excessQty: qty().notNull().default(0),
  excessAction: text(), // QUOTE (client pays) | ACCESSORY (internal, add to the accessories list)
  excessStatus: text(), // PENDING, APPROVED (added to accessories), QUOTED (draft quotation made), REJECTED
  quotationId: text(),
});

/** Comments on a requisition — back and forth between the requester, approvers, stores, purchase … (send-back / hold notes too). */
export const requisitionComments = pgTable('requisition_comments', {
  id: id(),
  requisitionId: text().notNull().references(() => requisitions.id, { onDelete: 'cascade' }),
  userId: text().notNull().references(() => users.id),
  body: text().notNull(),
  /** null = a plain comment; otherwise the action it came with (send-back, hold, resume, reject, approve …) */
  action: text(),
  createdAt: createdAt(),
});

export const expenseClaims = pgTable('expense_claims', {
  id: id(),
  number: text().notNull().unique(),
  userId: text().notNull().references(() => users.id),
  title: text().notNull(),
  periodFrom: date({ mode: 'string' }),
  periodTo: date({ mode: 'string' }),
  total: money().notNull().default(0),
  approvedTotal: money(),
  /** DRAFT → SUBMITTED → MANAGER_APPROVED → ACCOUNTS_APPROVED → PAID (or REJECTED / SENT_BACK) */
  status: text().notNull().default('DRAFT'),
  approverId: text().references(() => users.id),
  submittedAt: ts(),
  paidAt: ts(),
  paymentRef: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const expenseLines = pgTable('expense_lines', {
  id: id(),
  claimId: text().notNull().references(() => expenseClaims.id, { onDelete: 'cascade' }),
  date: date({ mode: 'string' }).notNull(),
  category: text().notNull(), // TRAVEL, FUEL, FOOD, LODGING, LOCAL_PURCHASE, COURIER, PHONE, OTHER
  description: text().notNull(),
  amount: money().notNull(),
  siteId: text(),
  ticketId: text(),
  distanceKm: doublePrecision(),
  receiptId: text(), // attachments.id
});

export const approvalLogs = pgTable('approval_logs', {
  id: id(),
  entityType: text().notNull(), // EXPENSE, REQUISITION, PURCHASE_ORDER, QUOTATION, LEAVE
  entityId: text().notNull(),
  action: text().notNull(), // SUBMITTED, APPROVED, REJECTED, SENT_BACK, PAID
  fromStatus: text(),
  toStatus: text(),
  comment: text(),
  userId: text().notNull(),
  createdAt: createdAt(),
}, (t) => [index().on(t.entityType, t.entityId)]);

// ───────────────────────────── Team: tasks & messages ─────────────────────────────

/** A piece of work given to one or more people — optionally about a record (order, ticket, client …). */
export const tasks = pgTable('tasks', {
  id: id(),
  number: text().notNull().unique(), // TSK0001
  title: text().notNull(),
  description: text(),
  priority: text().notNull().default('MEDIUM'), // LOW, MEDIUM, HIGH
  status: text().notNull().default('OPEN'), // OPEN, IN_PROGRESS, DONE, CANCELLED
  dueAt: ts(),
  /** the record it is about (ORDER, QUOTATION, PURCHASE_ORDER, TICKET, CLIENT, SITE, LEAD, INVOICE …) */
  entityType: text(),
  entityId: text(),
  entityLabel: text(),
  createdById: text().notNull().references(() => users.id),
  completedAt: ts(),
  completedById: text(),
  remindedAt: ts(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index().on(t.status), index().on(t.entityType, t.entityId), index().on(t.createdById)]);

export const taskAssignees = pgTable('task_assignees', {
  id: id(),
  taskId: text().notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: text().notNull().references(() => users.id),
}, (t) => [uniqueIndex().on(t.taskId, t.userId), index().on(t.userId)]);

/** Comments and status changes on a task (photos via attachments with entityType TASK). */
export const taskUpdates = pgTable('task_updates', {
  id: id(),
  taskId: text().notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: text().notNull(),
  status: text(),
  note: text(),
  attachmentId: text(),
  createdAt: createdAt(),
}, (t) => [index().on(t.taskId)]);

/** A chat: one-to-one (DIRECT), a named group (GROUP), or the thread of a record (RECORD — an order, ticket …). */
export const conversations = pgTable('conversations', {
  id: id(),
  kind: text().notNull(), // DIRECT, GROUP, RECORD
  title: text(),
  /** DIRECT: the two user ids sorted and joined — one chat per pair */
  directKey: text().unique(),
  entityType: text(),
  entityId: text(),
  createdById: text().notNull(),
  lastMessageAt: ts(),
  createdAt: createdAt(),
}, (t) => [index().on(t.entityType, t.entityId)]);

export const conversationMembers = pgTable('conversation_members', {
  id: id(),
  conversationId: text().notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  userId: text().notNull().references(() => users.id),
  lastReadAt: ts(),
  muted: boolean().notNull().default(false),
  isAdmin: boolean().notNull().default(false),
  joinedAt: createdAt(),
}, (t) => [uniqueIndex().on(t.conversationId, t.userId), index().on(t.userId)]);

export const messages = pgTable('messages', {
  id: id(),
  conversationId: text().notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  userId: text().notNull(),
  body: text(),
  /** photo / file sent with the message (attachments, entityType MESSAGE) */
  attachmentId: text(),
  deletedAt: ts(),
  createdAt: createdAt(),
}, (t) => [index().on(t.conversationId, t.createdAt)]);

export const notifications = pgTable('notifications', {
  id: id(),
  userId: text().notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text().notNull(),
  body: text(),
  type: text().notNull(), // REQUISITION, EXPENSE, TICKET, SERVICE_REPORT, APPROVAL, SYSTEM
  link: text(),
  entityType: text(),
  entityId: text(),
  readAt: ts(),
  createdAt: createdAt(),
}, (t) => [index().on(t.userId, t.readAt)]);

// ───────────────────────────── Relations (for db.query … with) ─────────────────────────────

export const usersRel = relations(users, ({ one }) => ({
  role: one(roles, { fields: [users.roleId], references: [roles.id] }),
  manager: one(users, { fields: [users.managerId], references: [users.id] }),
  dept: one(departments, { fields: [users.departmentId], references: [departments.id] }),
}));
export const departmentsRel = relations(departments, ({ one }) => ({ head: one(users, { fields: [departments.headId], references: [users.id] }) }));
export const clientsRel = relations(clients, ({ many }) => ({ sites: many(sites) }));
export const sitesRel = relations(sites, ({ one }) => ({ client: one(clients, { fields: [sites.clientId], references: [clients.id] }) }));
export const leadsRel = relations(leads, ({ one, many }) => ({
  assignedTo: one(users, { fields: [leads.assignedToId], references: [users.id] }),
  activities: many(leadActivities),
}));
export const leadActRel = relations(leadActivities, ({ one }) => ({ lead: one(leads, { fields: [leadActivities.leadId], references: [leads.id] }) }));
export const itemsRel = relations(items, ({ one }) => ({ category: one(systemCategories, { fields: [items.categoryId], references: [systemCategories.id] }) }));

export const quotationsRel = relations(quotations, ({ one, many }) => ({
  client: one(clients, { fields: [quotations.clientId], references: [clients.id] }),
  lead: one(leads, { fields: [quotations.leadId], references: [leads.id] }),
  site: one(sites, { fields: [quotations.siteId], references: [sites.id] }),
  items: many(quotationItems),
}));
export const takeoffsRel = relations(takeoffs, ({ one }) => ({
  client: one(clients, { fields: [takeoffs.clientId], references: [clients.id] }),
  lead: one(leads, { fields: [takeoffs.leadId], references: [leads.id] }),
  site: one(sites, { fields: [takeoffs.siteId], references: [sites.id] }),
}));
export const quotationItemsRel = relations(quotationItems, ({ one }) => ({ quotation: one(quotations, { fields: [quotationItems.quotationId], references: [quotations.id] }) }));

/** People working on a project (an order) besides its in-charge. */
export const projectMembers = pgTable('project_members', {
  id: id(),
  orderId: text().notNull().references(() => salesOrders.id, { onDelete: 'cascade' }),
  userId: text().notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex().on(t.orderId, t.userId), index().on(t.userId)]);
export const projectMembersRel = relations(projectMembers, ({ one }) => ({
  order: one(salesOrders, { fields: [projectMembers.orderId], references: [salesOrders.id] }),
  user: one(users, { fields: [projectMembers.userId], references: [users.id] }),
}));

export const salesOrdersRel = relations(salesOrders, ({ one, many }) => ({
  client: one(clients, { fields: [salesOrders.clientId], references: [clients.id] }),
  projectIncharge: one(users, { fields: [salesOrders.projectInchargeId], references: [users.id] }),
  projectMembers: many(projectMembers),
  site: one(sites, { fields: [salesOrders.siteId], references: [sites.id] }),
  quotation: one(quotations, { fields: [salesOrders.quotationId], references: [quotations.id] }),
  items: many(salesOrderItems),
}));
export const salesOrderItemsRel = relations(salesOrderItems, ({ one }) => ({ order: one(salesOrders, { fields: [salesOrderItems.orderId], references: [salesOrders.id] }) }));

export const accessorySheetsRel = relations(accessorySheets, ({ one, many }) => ({
  order: one(salesOrders, { fields: [accessorySheets.orderId], references: [salesOrders.id] }),
  lines: many(accessorySheetLines),
}));
export const accessorySheetLinesRel = relations(accessorySheetLines, ({ one }) => ({ sheet: one(accessorySheets, { fields: [accessorySheetLines.sheetId], references: [accessorySheets.id] }) }));
export const itemAccessoriesRel = relations(itemAccessories, ({ one }) => ({
  item: one(items, { fields: [itemAccessories.itemId], references: [items.id] }),
  accessory: one(items, { fields: [itemAccessories.accessoryItemId], references: [items.id] }),
}));

export const purchaseOrdersRel = relations(purchaseOrders, ({ one, many }) => ({
  vendor: one(vendors, { fields: [purchaseOrders.vendorId], references: [vendors.id] }),
  salesOrder: one(salesOrders, { fields: [purchaseOrders.salesOrderId], references: [salesOrders.id] }),
  deliverToSite: one(sites, { fields: [purchaseOrders.deliverToSiteId], references: [sites.id] }),
  items: many(purchaseOrderItems),
}));
export const purchaseOrderItemsRel = relations(purchaseOrderItems, ({ one }) => ({ po: one(purchaseOrders, { fields: [purchaseOrderItems.poId], references: [purchaseOrders.id] }) }));

export const vendorBillsRel = relations(vendorBills, ({ one, many }) => ({
  vendor: one(vendors, { fields: [vendorBills.vendorId], references: [vendors.id] }),
  po: one(purchaseOrders, { fields: [vendorBills.poId], references: [purchaseOrders.id] }),
  grn: one(goodsReceipts, { fields: [vendorBills.grnId], references: [goodsReceipts.id] }),
  order: one(salesOrders, { fields: [vendorBills.orderId], references: [salesOrders.id] }),
  items: many(vendorBillItems),
  payments: many(vendorPayments),
}));
export const vendorBillItemsRel = relations(vendorBillItems, ({ one }) => ({ bill: one(vendorBills, { fields: [vendorBillItems.billId], references: [vendorBills.id] }) }));
export const vendorPaymentsRel = relations(vendorPayments, ({ one }) => ({ bill: one(vendorBills, { fields: [vendorPayments.billId], references: [vendorBills.id] }) }));
export const goodsReceiptsRel = relations(goodsReceipts, ({ one, many }) => ({
  po: one(purchaseOrders, { fields: [goodsReceipts.poId], references: [purchaseOrders.id] }),
  vendor: one(vendors, { fields: [goodsReceipts.vendorId], references: [vendors.id] }),
  items: many(goodsReceiptItems),
}));
export const goodsReceiptItemsRel = relations(goodsReceiptItems, ({ one }) => ({ grn: one(goodsReceipts, { fields: [goodsReceiptItems.grnId], references: [goodsReceipts.id] }) }));

export const challansRel = relations(deliveryChallans, ({ one, many }) => ({
  client: one(clients, { fields: [deliveryChallans.clientId], references: [clients.id] }),
  site: one(sites, { fields: [deliveryChallans.siteId], references: [sites.id] }),
  order: one(salesOrders, { fields: [deliveryChallans.orderId], references: [salesOrders.id] }),
  items: many(deliveryChallanItems),
}));
export const challanItemsRel = relations(deliveryChallanItems, ({ one }) => ({ challan: one(deliveryChallans, { fields: [deliveryChallanItems.challanId], references: [deliveryChallans.id] }) }));

export const invoicesRel = relations(invoices, ({ one, many }) => ({
  client: one(clients, { fields: [invoices.clientId], references: [clients.id] }),
  site: one(sites, { fields: [invoices.siteId], references: [sites.id] }),
  order: one(salesOrders, { fields: [invoices.orderId], references: [salesOrders.id] }),
  items: many(invoiceItems),
  payments: many(paymentReceipts),
}));
export const invoiceItemsRel = relations(invoiceItems, ({ one }) => ({ invoice: one(invoices, { fields: [invoiceItems.invoiceId], references: [invoices.id] }) }));
export const paymentsRel = relations(paymentReceipts, ({ one }) => ({ invoice: one(invoices, { fields: [paymentReceipts.invoiceId], references: [invoices.id] }) }));

export const amcRel = relations(amcContracts, ({ one }) => ({
  client: one(clients, { fields: [amcContracts.clientId], references: [clients.id] }),
  site: one(sites, { fields: [amcContracts.siteId], references: [sites.id] }),
}));
export const ticketsRel = relations(tickets, ({ one, many }) => ({
  client: one(clients, { fields: [tickets.clientId], references: [clients.id] }),
  site: one(sites, { fields: [tickets.siteId], references: [sites.id] }),
  amc: one(amcContracts, { fields: [tickets.amcId], references: [amcContracts.id] }),
  order: one(salesOrders, { fields: [tickets.orderId], references: [salesOrders.id] }),
  challan: one(deliveryChallans, { fields: [tickets.challanId], references: [deliveryChallans.id] }),
  category: one(systemCategories, { fields: [tickets.categoryId], references: [systemCategories.id] }),
  assignedTo: one(users, { fields: [tickets.assignedToId], references: [users.id], relationName: 'assignee' }),
  raisedBy: one(users, { fields: [tickets.raisedById], references: [users.id], relationName: 'raiser' }),
  updates: many(ticketUpdates),
}));
export const ticketUpdatesRel = relations(ticketUpdates, ({ one }) => ({ ticket: one(tickets, { fields: [ticketUpdates.ticketId], references: [tickets.id] }) }));
export const serviceReportsRel = relations(serviceReports, ({ one }) => ({
  ticket: one(tickets, { fields: [serviceReports.ticketId], references: [tickets.id] }),
  site: one(sites, { fields: [serviceReports.siteId], references: [sites.id] }),
  technician: one(users, { fields: [serviceReports.technicianId], references: [users.id] }),
}));
export const attendanceRel = relations(attendance, ({ one }) => ({
  user: one(users, { fields: [attendance.userId], references: [users.id] }),
  site: one(sites, { fields: [attendance.siteId], references: [sites.id] }),
}));
export const requisitionsRel = relations(requisitions, ({ one, many }) => ({
  site: one(sites, { fields: [requisitions.siteId], references: [sites.id] }),
  client: one(clients, { fields: [requisitions.clientId], references: [clients.id] }),
  ticket: one(tickets, { fields: [requisitions.ticketId], references: [tickets.id] }),
  order: one(salesOrders, { fields: [requisitions.orderId], references: [salesOrders.id] }),
  raisedBy: one(users, { fields: [requisitions.raisedById], references: [users.id] }),
  items: many(requisitionItems),
}));
export const requisitionItemsRel = relations(requisitionItems, ({ one }) => ({ requisition: one(requisitions, { fields: [requisitionItems.requisitionId], references: [requisitions.id] }) }));
export const expenseClaimsRel = relations(expenseClaims, ({ one, many }) => ({
  user: one(users, { fields: [expenseClaims.userId], references: [users.id], relationName: 'claimOwner' }),
  approver: one(users, { fields: [expenseClaims.approverId], references: [users.id], relationName: 'claimApprover' }),
  lines: many(expenseLines),
}));
export const expenseLinesRel = relations(expenseLines, ({ one }) => ({ claim: one(expenseClaims, { fields: [expenseLines.claimId], references: [expenseClaims.id] }) }));
export const leaveRel = relations(leaveRequests, ({ one }) => ({ user: one(users, { fields: [leaveRequests.userId], references: [users.id] }) }));
export const employeePayRel = relations(employeePay, ({ one }) => ({ user: one(users, { fields: [employeePay.userId], references: [users.id] }) }));
export const leaveLedgerRel = relations(leaveLedger, ({ one }) => ({ user: one(users, { fields: [leaveLedger.userId], references: [users.id] }) }));
export const payrollRunsRel = relations(payrollRuns, ({ many }) => ({ lines: many(payrollLines) }));
export const payrollLinesRel = relations(payrollLines, ({ one }) => ({
  run: one(payrollRuns, { fields: [payrollLines.runId], references: [payrollRuns.id] }),
  user: one(users, { fields: [payrollLines.userId], references: [users.id] }),
}));

/** A person someone does not want messages from (their DMs are refused, their group messages hidden for the blocker). */
export const userBlocks = pgTable('user_blocks', {
  id: id(),
  blockerId: text().notNull().references(() => users.id, { onDelete: 'cascade' }),
  blockedId: text().notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex().on(t.blockerId, t.blockedId)]);

/** A chat message reported as inappropriate — reviewed by HR / admin, who can remove it. */
export const messageReports = pgTable('message_reports', {
  id: id(),
  messageId: text().notNull().references(() => messages.id, { onDelete: 'cascade' }),
  conversationId: text().notNull(),
  reportedById: text().notNull().references(() => users.id),
  reason: text().notNull(),
  status: text().notNull().default('OPEN'), // OPEN, REMOVED, DISMISSED
  resolvedById: text(),
  resolvedAt: ts(),
  createdAt: createdAt(),
}, (t) => [index().on(t.status)]);

export const tasksRel = relations(tasks, ({ one, many }) => ({
  createdBy: one(users, { fields: [tasks.createdById], references: [users.id] }),
  assignees: many(taskAssignees),
  updates: many(taskUpdates),
}));
export const taskAssigneesRel = relations(taskAssignees, ({ one }) => ({
  task: one(tasks, { fields: [taskAssignees.taskId], references: [tasks.id] }),
  user: one(users, { fields: [taskAssignees.userId], references: [users.id] }),
}));
export const taskUpdatesRel = relations(taskUpdates, ({ one }) => ({ task: one(tasks, { fields: [taskUpdates.taskId], references: [tasks.id] }) }));
export const conversationsRel = relations(conversations, ({ many }) => ({ members: many(conversationMembers), messages: many(messages) }));
export const conversationMembersRel = relations(conversationMembers, ({ one }) => ({
  conversation: one(conversations, { fields: [conversationMembers.conversationId], references: [conversations.id] }),
  user: one(users, { fields: [conversationMembers.userId], references: [users.id] }),
}));
export const messagesRel = relations(messages, ({ one }) => ({ conversation: one(conversations, { fields: [messages.conversationId], references: [conversations.id] }) }));
