-- A tsvector over 1 MB fails the whole write. The full limits are tried first and halved
-- until the row fits, so no text can fail and ordinary pages stay fully indexed.
CREATE FUNCTION silo_search_vector(title text, description text, extracted_text text, canonical_url text, notes text)
RETURNS tsvector LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  divisor integer := 1;
BEGIN
  LOOP
    BEGIN
      RETURN setweight(to_tsvector('english', left(coalesce(title, ''), 30000 / divisor)), 'A')
        || setweight(to_tsvector('english', left(coalesce(description, ''), 100000 / divisor)), 'B')
        || setweight(to_tsvector('english', left(coalesce(extracted_text, ''), 600000 / divisor)), 'C')
        || setweight(to_tsvector('english', regexp_replace(left(split_part(coalesce(canonical_url, ''), '#', 1), 4000 / divisor), '[^[:alnum:]]+', ' ', 'g')), 'C')
        || setweight(to_tsvector('english', left(coalesce(notes, ''), 100000 / divisor)), 'D');
    EXCEPTION WHEN program_limit_exceeded THEN
      divisor := divisor * 2;
    END;
  END LOOP;
END
$$;--> statement-breakpoint
ALTER TABLE "links" drop column "search_vector";--> statement-breakpoint
ALTER TABLE "links" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (silo_search_vector("links"."title", "links"."description", "links"."extracted_text", "links"."canonical_url", "links"."notes")) STORED;--> statement-breakpoint
CREATE INDEX "links_search_vector_live_idx" ON "links" USING gin ("search_vector") WHERE "links"."deleted_at" is null;
