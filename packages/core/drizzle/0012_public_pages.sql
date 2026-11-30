ALTER TABLE "functions" ADD COLUMN "public" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "public_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "public_token_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "pages_public_token_hash_idx" ON "pages" USING btree ("public_token_hash");