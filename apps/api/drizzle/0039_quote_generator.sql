CREATE TABLE "estimation_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"system" text NOT NULL,
	"component" text NOT NULL,
	"unit" text DEFAULT 'Nos' NOT NULL,
	"project_types" text[] DEFAULT '{}' NOT NULL,
	"standards" text[] DEFAULT '{}' NOT NULL,
	"basis" text NOT NULL,
	"room_types" text[] DEFAULT '{}' NOT NULL,
	"per_area" numeric(10, 2),
	"qty" numeric(10, 4) DEFAULT 1 NOT NULL,
	"of_components" text[] DEFAULT '{}' NOT NULL,
	"min_per_room" integer DEFAULT 0 NOT NULL,
	"item_id" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "takeoffs" (
	"id" text PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"source" text DEFAULT 'SURVEY' NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"client_id" text,
	"lead_id" text,
	"site_id" text,
	"subject" text,
	"project_type" text NOT NULL,
	"region" text DEFAULT 'INDIA' NOT NULL,
	"design_standard" text DEFAULT 'EN54' NOT NULL,
	"currency" text DEFAULT 'INR' NOT NULL,
	"exchange_rate" numeric(12, 4),
	"systems" text[] DEFAULT '{}' NOT NULL,
	"brands" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"floors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"quotation_id" text,
	"notes" text,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "takeoffs_number_unique" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "install_price" numeric(14, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "project_type" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "project_type" text;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "design_standard" text;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "takeoff_id" text;--> statement-breakpoint
ALTER TABLE "estimation_rules" ADD CONSTRAINT "estimation_rules_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "takeoffs" ADD CONSTRAINT "takeoffs_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "takeoffs" ADD CONSTRAINT "takeoffs_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "takeoffs" ADD CONSTRAINT "takeoffs_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "estimation_rules_system_index" ON "estimation_rules" USING btree ("system");--> statement-breakpoint
INSERT INTO "system_categories" ("id", "name", "code", "sort_order") VALUES
  (gen_random_uuid()::text, 'Passive Data Networking', 'PDN', 20),
  (gen_random_uuid()::text, 'EPABX and Telephony', 'TEL', 21),
  (gen_random_uuid()::text, 'Audio Visual', 'AV', 22),
  (gen_random_uuid()::text, 'Lighting Controls', 'LC', 23),
  (gen_random_uuid()::text, 'Gas Suppression', 'GSS', 24),
  (gen_random_uuid()::text, 'Water Leak Detection', 'WLD', 25),
  (gen_random_uuid()::text, 'Rodent Repellent', 'RRS', 26)
ON CONFLICT DO NOTHING;
