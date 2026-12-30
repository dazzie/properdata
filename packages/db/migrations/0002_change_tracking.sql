CREATE TABLE IF NOT EXISTS "register_changes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"source" varchar(50) NOT NULL,
	"scope" varchar(100) NOT NULL,
	"entity_key" varchar(300) NOT NULL,
	"change_type" varchar(50) NOT NULL,
	"significance" varchar(10) NOT NULL,
	"address" text,
	"before" jsonb,
	"after" jsonb,
	"detected_on" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "register_records" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"source" varchar(50) NOT NULL,
	"scope" varchar(100) NOT NULL,
	"entity_key" varchar(300) NOT NULL,
	"content_hash" varchar(64) NOT NULL,
	"address" text,
	"eircode" varchar(8),
	"lng" double precision,
	"lat" double precision,
	"data" jsonb NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"missing_since" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "register_snapshots" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"source" varchar(50) NOT NULL,
	"scope" varchar(100) NOT NULL,
	"snapshot_date" date NOT NULL,
	"status" varchar(20) NOT NULL,
	"row_count" integer NOT NULL,
	"reason" text,
	"stats" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "register_changes_created_idx" ON "register_changes" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "register_changes_entity_idx" ON "register_changes" USING btree ("source","entity_key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "register_records_current_idx" ON "register_records" USING btree ("source","scope","entity_key") WHERE valid_to IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "register_records_history_idx" ON "register_records" USING btree ("source","entity_key","valid_from");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "register_records_eircode_idx" ON "register_records" USING btree ("eircode");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "register_snapshots_source_idx" ON "register_snapshots" USING btree ("source","scope","created_at");