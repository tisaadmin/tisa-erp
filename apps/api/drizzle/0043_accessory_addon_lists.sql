ALTER TABLE "accessory_sheets" ADD COLUMN "kind" text DEFAULT 'MAIN' NOT NULL;--> statement-breakpoint
ALTER TABLE "accessory_sheets" ADD COLUMN "seq" integer DEFAULT 1 NOT NULL;
