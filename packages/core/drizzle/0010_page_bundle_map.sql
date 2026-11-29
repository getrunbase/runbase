ALTER TABLE "page_versions" ADD COLUMN "bundle_map" text;--> statement-breakpoint
ALTER TABLE "page_versions" ADD COLUMN "bundle_key" text;--> statement-breakpoint
ALTER TABLE "page_versions" ADD COLUMN "bundle_errors" jsonb;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "bundle_map" text;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "bundle_key" text;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "bundle_errors" jsonb;--> statement-breakpoint
-- Versions stay immutable except their stored compiled output (cache).
GRANT UPDATE (bundle, bundle_map, bundle_key, bundle_errors) ON page_versions TO app_tenant;
