ALTER TABLE "page_versions" ADD COLUMN "sources_hash" text;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "sources_hash" text;--> statement-breakpoint
GRANT UPDATE (sources_hash) ON page_versions TO app_tenant;
