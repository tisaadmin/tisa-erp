CREATE TABLE "requisition_comments" (
	"id" text PRIMARY KEY NOT NULL,
	"requisition_id" text NOT NULL,
	"user_id" text NOT NULL,
	"body" text NOT NULL,
	"action" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "requisition_comments" ADD CONSTRAINT "requisition_comments_requisition_id_requisitions_id_fk" FOREIGN KEY ("requisition_id") REFERENCES "public"."requisitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requisition_comments" ADD CONSTRAINT "requisition_comments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;