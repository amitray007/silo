DROP INDEX "links_canonical_url_library_unique_idx";--> statement-breakpoint
DROP INDEX "links_feed_canonical_url_live_unique_idx";--> statement-breakpoint
DROP INDEX "links_canonical_url_library_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "links_canonical_url_library_unique_idx" ON "links" USING btree (md5("canonical_url")) WHERE "links"."deleted_at" is null and "links"."feed_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "links_feed_canonical_url_live_unique_idx" ON "links" USING btree ("feed_id",md5("canonical_url")) WHERE "links"."deleted_at" is null and "links"."feed_id" is not null;--> statement-breakpoint
CREATE INDEX "links_canonical_url_library_idx" ON "links" USING btree (md5("canonical_url")) WHERE "links"."feed_id" is null;