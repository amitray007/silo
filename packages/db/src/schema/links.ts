import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { tsvector } from '../types.js';
import {
  captureSource,
  captureStatus,
  linkOrigin,
  readerAccess,
  readerSource,
  titleSource,
} from './enums.js';
import { feeds } from './feeds.js';

/**
 * The `links` table — one row per saved item. Stable typed columns for
 * fields every source shares; source-specific fields live in `source_data`.
 *
 * TODO(U3): `source_data` is loosely typed here as `unknown`. U3 adds a
 * per-source Zod discriminated union (keyed on `source_kind`) and a real
 * inferred `SourceData` type for `.$type<SourceData>()`. Runtime validation
 * of `source_data` happens at the `core` write boundary, not here — this
 * column's compile-time type is a placeholder until then.
 */
export const links = pgTable(
  'links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    feedId: uuid('feed_id').references(() => feeds.id, { onDelete: 'cascade' }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    savedLinkId: uuid('saved_link_id').references((): AnyPgColumn => links.id, {
      onDelete: 'set null',
    }),

    // Raw + canonical URL (see docs plan R5/R7): canonicalization is a `core`
    // (U3) concern. `canonicalUrl` falls back to the raw url when
    // canonicalization fails, so it is never null.
    url: text('url').notNull(),
    canonicalUrl: text('canonical_url').notNull(),

    title: text('title'),

    // Who wrote `title` (see `titleSource` in enums.ts). `NOT NULL DEFAULT 'page'`
    // backfills every existing row; the migration then marks edited twitter titles
    // as 'user'. The write rules live in `recordEnrichment`'s single UPDATE.
    titleSource: titleSource('title_source').notNull().default('page'),

    // Who wrote `description`: 'page' or 'user'. Shares the title's enum; 'ai' is unused here.
    descriptionSource: titleSource('description_source').notNull().default('page'),

    // The status a link must not drop below while an owner-started enrichment
    // runs (set by `requestEnrich` from the status it replaces, kept by a second
    // click while `enriching`). `recordEnrichment` records `full` when this is
    // `full`, and clears it in the same UPDATE. NULL when no such run is open.
    enrichFloorStatus: captureStatus('enrich_floor_status'),
    // NULL runs the full pipeline; a set limits the pending run to these fields.
    enrichFields: text('enrich_fields').array(),
    // Each request advances this so an active run cannot clear its successor.
    enrichRequestSeq: integer('enrich_request_seq').notNull().default(0),
    description: text('description'),
    imageUrl: text('image_url'),
    siteName: text('site_name'),
    extractedText: text('extracted_text'),
    contentHtml: text('content_html'),
    contentImages: jsonb('content_images').$type<string[]>(),
    readerSource: readerSource('reader_source'),
    readerUploadAt: timestamp('reader_upload_at', { withTimezone: true }),
    readerSourceAt: timestamp('reader_source_at', { withTimezone: true }),
    readerAccess: readerAccess('reader_access'),
    readerAccessAt: timestamp('reader_access_at', { withTimezone: true }),
    readerVersion: integer('reader_version'),
    readerCapturedAt: timestamp('reader_captured_at', { withTimezone: true }),
    readerRenderPending: boolean('reader_render_pending'),

    sourceKind: text('source_kind').notNull(),
    // Deliberately typed as the loose storage shape, NOT `SourceData`.
    // `SourceData` (the per-source Zod union) lives in `@silo/core`; typing this
    // column with it would make `@silo/db` import `@silo/core`, inverting the
    // core→db dependency the architecture enforces (and tripping no-circular).
    // `db` is a leaf: it stores JSON; `core` validates `source_data` against the
    // Zod union at the write boundary and casts reads to `SourceData`.
    //
    // `NOT NULL DEFAULT '{"kind":"link"}'` (search-url method, source-data
    // NULL fix): mirrors `addedBy`/`source`/`enrichAttempts` above — this is
    // the ONE legacy column that had shipped nullable with no default and no
    // backfill, so pre-existing rows sit at `source_data = NULL`. `core`'s
    // strict `sourceDataSchema` (a discriminated union in
    // `@silo/core`'s `links/source-data.ts`) rejects `null`, so every NULL row
    // fails validation on read and `shapeSourceData`
    // (`@silo/api`'s `link-json.ts`) floors it to `{kind:'link'}` — harmless,
    // but it logs a warning per row on every list/search. `{"kind":"link"}` is
    // exactly that same link-floor shape, so the DB default now matches the
    // read-path fallback the app already applies. The migration backfills
    // every existing NULL row to `{"kind":"link"}` before adding the
    // constraint (Postgres's plain `ADD COLUMN ... NOT NULL DEFAULT` backfill
    // trick only fires for a brand-new column, not an existing nullable one —
    // see the migration's own comment). The write path (`core`'s
    // `createLink`) never wrote NULL to begin with; this closes the DB-level
    // gap so the invariant `sourceDataSchema` already enforces in code is now
    // also enforced by the schema.
    sourceData: jsonb('source_data').$type<Record<string, unknown>>().notNull().default({
      kind: 'link',
    }),

    captureStatus: captureStatus('capture_status').notNull().default('enriching'),

    // Origin provenance (plan 007, C1): who caused this link to be saved —
    // backs the mockup's `◆` "added-by-claude" mark. `NOT NULL DEFAULT 'user'`
    // so the migration backfills every existing row to 'user' (a silent,
    // no-mark default) with no separate backfill statement needed — Postgres
    // fills the default for pre-existing rows on an `ADD COLUMN ... NOT NULL
    // DEFAULT`. See `enums.ts`'s `linkOrigin` doc comment for the merge rule.
    addedBy: linkOrigin('added_by').notNull().default('user'),

    // Capture-source provenance (capture-source slice): the SURFACE this link
    // was captured through (web/mcp/cli/raycast/chrome/ingest), orthogonal to
    // `addedBy` above. `NOT NULL DEFAULT 'unknown'` backfills every existing
    // row with no separate backfill statement. See `enums.ts`'s
    // `captureSource` doc comment for the first-write-sticky merge rule.
    source: captureSource('source').notNull().default('unknown'),

    // Enrichment lifecycle (plan 025): counts recorded enrichment attempts.
    // `recordEnrichment` increments this on every attempt; `requestRetry`
    // resets it to 0 (a fresh start). `findStrandedEnriching` excludes rows
    // at ENRICH_ATTEMPT_CAP so a persistently-failing link stops being
    // re-kicked forever — it settles instead (see `@silo/core`'s
    // `settleGiveUp`). `NOT NULL DEFAULT 0` backfills every existing row.
    enrichAttempts: integer('enrich_attempts').notNull().default(0),

    notes: text('notes'),

    // Generated, read-only full-text column. `silo_search_vector` is a SQL
    // function that lives in the migrations (drizzle-kit does not manage it);
    // changing what it returns does not rewrite stored rows by itself. It
    // weights title A, description B, extracted text and canonical_url C, and
    // notes D, always with the explicit 'english' config.
    //
    // Tags are not here: a generated column can only read its own row, so
    // core's `search()` matches tag names at query time.
    //
    // Only `canonical_url` is indexed, never the raw `url`. It is cut at the
    // first `#`, which also keeps the `#unsafe-<uuid>` marker of older rows out
    // of search, and punctuation becomes spaces so that each domain and path
    // segment is its own word (`[:alnum:]` keeps non-ASCII words whole).
    //
    // A tsvector must stay under 1 MB or the write fails, and how many bytes a
    // text produces depends on its script and vocabulary. The function indexes
    // the full per-field limits, and halves them only for a row that overflows.
    searchVector: tsvector('search_vector').generatedAlwaysAs(
      (): SQL =>
        sql`silo_search_vector(${links.title}, ${links.description}, ${links.extractedText}, ${links.canonicalUrl}, ${links.notes})`,
    ),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // `$onUpdate` makes drizzle set updated_at on every ORM update — a plain
    // DEFAULT now() only fires on INSERT, so edits/enrichment would otherwise
    // leave updated_at frozen at creation time. All writes go through `core`,
    // so ORM-level coverage is sufficient.
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // null = live; set = soft-deleted (trash). See docs/rules and plan R9.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    // Dedup (plan R6): unique only among live rows, so a trashed/purged URL
    // frees the slot for a fresh save. A plain unique would forbid ever
    // re-saving a URL sitting in trash. The three url indexes are on md5(), so
    // that a long url fits; queries go through core's `whereCanonicalUrl`.
    uniqueIndex('links_canonical_url_library_unique_idx')
      .on(sql`md5(${table.canonicalUrl})`)
      .where(sql`${table.deletedAt} is null and ${table.feedId} is null`),
    uniqueIndex('links_feed_canonical_url_live_unique_idx')
      .on(table.feedId, sql`md5(${table.canonicalUrl})`)
      .where(sql`${table.deletedAt} is null and ${table.feedId} is not null`),
    index('links_feed_id_idx').on(table.feedId),
    index('links_saved_link_id_idx').on(table.savedLinkId),
    index('links_library_order_idx')
      .on(table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.deletedAt} is null and ${table.feedId} is null`),
    index('links_canonical_url_library_idx')
      .on(sql`md5(${table.canonicalUrl})`)
      .where(sql`${table.feedId} is null`),
    index('links_trash_order_idx')
      .on(table.deletedAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.deletedAt} is not null and ${table.feedId} is null`),
    // 0031 adds INCLUDE (archived_at), which this Drizzle version cannot represent.
    index('links_feed_order_idx')
      .on(
        table.feedId,
        sql`coalesce(${table.publishedAt}, ${table.createdAt}) desc`,
        table.id.desc().nullsFirst(),
      )
      .where(sql`${table.deletedAt} is null and ${table.feedId} is not null`),
    index('links_library_counts_idx').on(table.deletedAt).where(sql`${table.feedId} is null`),
    check(
      'links_feed_fields_check',
      sql`${table.feedId} is not null or (${table.archivedAt} is null and ${table.savedLinkId} is null)`,
    ),
    // Full-text search index (plan R11/R12): partial, live rows only —
    // trashed rows never need to be searched.
    index('links_search_vector_live_idx')
      .using('gin', table.searchVector)
      .where(sql`${table.deletedAt} is null`),
    index('links_source_kind_idx').on(table.sourceKind),
    // Supports U4's `list` filtered by capture_status among live rows.
    index('links_capture_status_live_idx')
      .on(table.captureStatus)
      .where(sql`${table.deletedAt} is null`),
    // Trigram substring-search index (search-substring method, D1): a `pg_trgm`
    // GIN expression index over the SAME field set `search_vector` covers
    // (minus `extracted_text`, per the frozen method decision — see
    // `packages/core/src/links/search-query.ts`'s `buildSubstringMatch` doc
    // comment for why extracted_text is excluded from the trigram tier),
    // partial `WHERE deleted_at IS NULL` mirroring `links_search_vector_live_idx`
    // above. Backs `core`'s trigram-fallback `ILIKE '%needle%'` tier (fires
    // only when the prefix-FTS tier above returns zero rows). Concatenation
    // order/expression MUST stay byte-identical to `buildSubstringMatch`'s
    // SQL, or the planner won't recognize the ILIKE predicate as index-backed.
    index('links_trgm_live_idx')
      .using(
        'gin',
        sql`(coalesce(${table.title}, '') || ' ' || coalesce(${table.description}, '') || ' ' || regexp_replace(left(split_part(coalesce(${table.canonicalUrl}, ''), '#', 1), 4000), '[^[:alnum:]]+', ' ', 'g') || ' ' || coalesce(${table.notes}, '')) gin_trgm_ops`,
      )
      .where(sql`${table.deletedAt} is null`),
  ],
);
