ALTER TABLE "quotation_items" ADD COLUMN "system" text;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "section" text;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "sr_no" text;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "supply_rate" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "install_rate" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "remarks" text;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "breakup" jsonb;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "systems" jsonb;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "rate_display" text DEFAULT 'SPLIT' NOT NULL;--> statement-breakpoint
ALTER TABLE "sales_order_items" ADD COLUMN "system" text;--> statement-breakpoint
ALTER TABLE "sales_order_items" ADD COLUMN "section" text;--> statement-breakpoint
ALTER TABLE "sales_order_items" ADD COLUMN "sr_no" text;--> statement-breakpoint
ALTER TABLE "sales_order_items" ADD COLUMN "supply_rate" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "sales_order_items" ADD COLUMN "install_rate" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "sales_order_items" ADD COLUMN "remarks" text;