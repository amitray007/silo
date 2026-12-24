import {
  db,
  highlights,
  linkReaderPrefs,
  links,
  linkTags,
  pageSnapshots,
  readingPositions,
  tags,
} from '@silo/db';
import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { READER_VERSION } from '../capture.js';
import type { FeedEntry } from '../feeds/types.js';
import { parseStoredReaderPrefs, type ReaderPrefs } from '../settings/reader.js';
import { canonicalForms, canonicalize, captureUrl, InvalidUrlError } from './canonicalize.js';
import { detectSource } from './detect-source.js';
import { enqueueEnrichment } from './enqueue.js';
import type { Executor, Link, Tx } from './executor.js';
import {
  type Highlight,
  listHighlights,
  listHighlightsForLinks,
  moveHighlights,
} from './highlights.js';
import { httpUrl } from './http-url.js';
import { assertLibraryWrite } from './library-write.js';
import { NEEDS_FULL_TEXT, snippetFromText } from './list-snippet.js';
import {
  whereCanonicalUrl,
  whereFeed,
  whereLibrary,
  whereLiveAnywhere,
  whereTrashedLibrary,
} from './live.js';
import { mergeCaptureFields } from './merge-content.js';
import {
  decodeListCursor,
  effectiveLimit,
  encodeListCursor,
  hydrateTags,
  LIST_TEXT_PREFIX_CHARS,
  type LinkListRow,
  type LinkSummaryWithTags,
  listColumns,
  listRowColumns,
  type PageParams,
} from './pagination.js';
import { moveReaderPrefs } from './reader-prefs.js';
import { mergeReadingPosition, type ReadingPosition } from './reading-position.js';
import { CANDIDATE_PROBE_FLOOR, librarySearchSource } from './search-candidates.js';
import { runUnionSearch } from './search-query.js';
import type { CaptureSource } from './source.js';
import type { SourceData } from './source-data.js';
import { parseFeedMediaSourceData, sourceDataSchema } from './source-data.js';
import { normalizeTagKey } from './tag-key.js';

// `Db`/`Tx`/`Executor`/`Link` live in ./executor.ts so both ./enqueue.ts and
// ./pagination.ts can reference them without a cycle through links.ts.
// Re-exported here for compatibility (existing callers import `Link` from
// `links.js` / `@silo/core`).
export type { Db, Executor, Link, Tx } from './executor.js';
export type { LinkSummaryWithTags, LinkWithTags, PageParams } from './pagination.js';
export { InvalidCursorError } from './pagination.js';
export { normalizeTagKey } from './tag-key.js';

/** Postgres unique-violation error code (`23505`). */
const UNIQUE_VIOLATION = '23505';

/**
 * Re-validate a row's loosely-typed `source_data` jsonb (`Record<string,
 * unknown>` on `Link`) back into the strict `SourceData` union. `core` only
 * ever writes validated payloads, so this normally round-trips unchanged —
 * the safe fallback to the universal `{ kind: 'link' }` floor exists only for
 * a hand-edited/pre-migration row, and (critically) means a merge that reuses
 * a stored payload never throws a raw ZodError at the caller (see `restore`'s
 * collision branch).
 */
function safeParseSourceData(raw: unknown): SourceData {
  const parsed = sourceDataSchema.safeParse(raw);
  if (!parsed.success) {
    // Should never happen (core only writes validated payloads) — surface it
    // rather than silently masking real data corruption, then fall back safely.
    console.warn('[silo/core] stored source_data failed validation; using link floor', {
      issues: parsed.error.issues,
    });
    return { kind: 'link' };
  }
  return parsed.data;
}

/**
 * True when `error` is a Postgres unique-constraint violation, surfaced by
 * `pg`/Drizzle as an `Error` whose `.cause` carries the driver error.
 */
function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = error.cause as { code?: string } | undefined;
  return cause?.code === UNIQUE_VIOLATION;
}

export type CreateLinkInput = {
  url: string;
  title?: string;
  description?: string;
  imageUrl?: string;
  siteName?: string;
  extractedText?: string;
  sourceKind: string;
  sourceData?: SourceData;
  notes?: string;
  tags?: ReadonlyArray<string>;
  /**
   * Who caused this link to be saved (plan 007, C1): `'user'` (a human/web
   * capture) or `'agent'` (an MCP `capture_link` call). Defaults to `'user'`
   * when omitted — matches the DB column's own `NOT NULL DEFAULT 'user'`, so
   * every existing caller that doesn't pass `origin` keeps its current
   * behavior unchanged. See `mergeIntoExisting`'s doc comment for the
   * agent-sticky merge rule this drives on dedup-merge.
   */
  origin?: 'user' | 'agent';
  /**
   * The capture SURFACE this link came in through (capture-source slice):
   * `'web'` | `'mcp'` | `'cli'` | `'raycast'` | `'chrome'` | `'ingest'` |
   * `'unknown'`. Orthogonal to `origin` above — independent axis, not a
   * replacement. Defaults to `'unknown'` when omitted — matches the DB
   * column's own `NOT NULL DEFAULT 'unknown'`. See `mergeIntoExisting`'s doc
   * comment for the first-write-sticky merge rule this drives on dedup-merge
   * (contrast: `origin` is agent-sticky).
   */
  source?: CaptureSource;
  /** Restored history (import). Applied to a new row only; a dedup merge keeps the row's own. */
  createdAt?: Date;
  titleSource?: Link['titleSource'];
  enrichFloorStatus?: Link['captureStatus'];
};

/**
 * Merge policy for `notes` on re-save (documented — plan U4 leaves this to the
 * implementer): APPEND, not replace. A re-save is additive information, not a
 * correction — silently replacing an existing note would destroy what the user
 * wrote. Blank/duplicate notes are skipped; two notes join with a blank line.
 */
function mergeNotes(existing: string | null, incoming: string | undefined): string | null {
  const trimmedIncoming = incoming?.trim();
  if (!trimmedIncoming) return existing;
  if (!existing) return trimmedIncoming;
  if (existing.includes(trimmedIncoming)) return existing;
  return `${existing}\n\n${trimmedIncoming}`;
}

/**
 * Ensures each tag name exists (creating any that don't, keyed on the
 * case-insensitive `normalized_key`) and links them all to `linkId`.
 * De-dups the input list on the normalized key too, so `['AI', 'ai']` in one
 * call attaches a single tag, not two attempts at the same row.
 */
async function attachTags(
  exec: Executor,
  linkId: string,
  tagNames: ReadonlyArray<string>,
): Promise<void> {
  const trimmed = tagNames.map((name) => name.trim()).filter(Boolean);
  const seenKeys = new Set<string>();
  const uniqueNames: string[] = [];
  for (const name of trimmed) {
    const key = normalizeTagKey(name);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    uniqueNames.push(name);
  }
  for (const name of uniqueNames) {
    await addTagWith(exec, linkId, name);
  }
}

/**
 * Agent-sticky merge rule for `added_by` on dedup-merge (plan 007, C1):
 * merged origin is `'agent'` if EITHER the existing row OR the incoming
 * capture is `'agent'`, else `'user'`. Monotonic toward `'agent'` and never
 * downgrades: once a link has been touched by an agent it keeps the `◆` mark
 * even if later re-saved from the web by a human, but a plain user-saved link
 * that an agent re-captures picks up the mark going forward. Incoming
 * `undefined` (a caller that doesn't pass `origin`, e.g. legacy call sites)
 * is treated as `'user'` — the same default `CreateLinkInput.origin` carries.
 */
function mergedOrigin(
  existing: Link['addedBy'],
  incoming: 'user' | 'agent' | undefined,
): Link['addedBy'] {
  return existing === 'agent' || incoming === 'agent' ? 'agent' : 'user';
}

/**
 * Title ownership on a dedup merge: an explicit title (import, agent) is the
 * owner's, so enrichment must not replace it; otherwise the source is kept.
 */
function mergedTitleSource(existing: Link['titleSource'], title: string | undefined) {
  return title !== undefined ? 'user' : existing;
}

/** A stored url that no browser can open is replaced by the one being saved again. */
function mergedUrl(existing: string, incoming: string): string {
  return httpUrl(existing) ? existing : (captureUrl(incoming) ?? existing);
}

/**
 * Read-modify-write merge of `input` into the existing row `existing` (which
 * may be live OR trashed — a trashed match is revived by clearing
 * `deleted_at`). Unions tags, appends notes, and folds in freshly-provided
 * metadata and source payload. Runs on the given executor so the caller can
 * make it atomic.
 *
 * Note: the update targets `existing.id` WITHOUT a live-scope guard, because it
 * must be able to clear `deleted_at` (revive a trashed row). A concurrent
 * softDelete of the same row racing this merge is therefore resolved as
 * last-write-wins in favor of the revive — acceptable for a re-save.
 */
async function mergeIntoExisting(
  exec: Executor,
  existing: Link,
  input: CreateLinkInput,
  sourceData: SourceData,
  resolvedSourceKind: string,
  requestCapture = false,
): Promise<Link> {
  const mergedNotes = mergeNotes(existing.notes, input.notes);

  // Prefer freshly-provided values, but never clobber existing data with an
  // absent field on re-save. source_kind/source_data update in two cases:
  // (1) the caller supplies an explicit, valid sourceData payload (e.g.
  // re-capturing a plain link as an HN item with real stats) — a richer
  // payload must never be dropped; (2) auto-DETECTION (no explicit
  // sourceData; `resolveSource`'s `{ kind: 'link' }` floor) newly classifies a
  // previously-plain existing row's `sourceKind` (e.g. a link saved before
  // this URL's shape was recognized) — but ONLY from `existing.sourceKind ===
  // 'link'`, so an already-enriched row (real stars/points/channel) is never
  // downgraded by a second, unenriched re-save of the same URL. Re-setting
  // `sourceKind` here is what lets the worker's enricher pick this link up
  // correctly on its NEXT enrichment pass.
  //
  // IMPORTANT — sourceData is WHOLE-PAYLOAD replace, NOT the per-field
  // don't-clobber `input.x ?? existing.x` fallback the metadata fields below
  // (title/description/...) use (ce-data-integrity review DI-6). When case (1)
  // fires (caller supplied `input.sourceData`), the new payload REPLACES the
  // stored one as a single atomic unit — there is no field-level merge and no
  // "prefer the richer of the two" comparison. This is deliberate: sourceData
  // is one indivisible per-source record whose fields are only meaningful
  // together (e.g. a tweet's engagement counts + author + media as of one
  // scrape), and the supplier (the `/api/ingest` seam, or an enricher's
  // `recordEnrichment`) is by construction the authoritative, current source
  // of truth for the whole record. A CONSEQUENCE a caller must understand: a
  // re-supply with a THINNER or older payload (e.g. a stale re-ingest, or a
  // hand-typed minimal sourceData for a URL that already has a rich one)
  // OVERWRITES the richer stored payload — it is not silently field-merged to
  // keep the previously-stored extras. Both payloads independently pass the
  // strict `sourceDataSchema` Zod gate, so this is never corruption, only a
  // deliberate replace; the "never clobber" phrasing above applies to the
  // metadata fields, not to this atomic sourceData swap.
  const shouldAdoptDetectedSource =
    !input.sourceData && resolvedSourceKind !== 'link' && existing.sourceKind === 'link';
  const nextSourceKind =
    input.sourceData || shouldAdoptDetectedSource ? resolvedSourceKind : existing.sourceKind;
  const nextSourceData =
    input.sourceData || shouldAdoptDetectedSource ? sourceData : existing.sourceData;

  const [updated] = await exec
    .update(links)
    .set({
      deletedAt: null,
      url: mergedUrl(existing.url, input.url),
      ...(requestCapture
        ? { enrichFields: null, enrichRequestSeq: sql`${links.enrichRequestSeq} + 1` }
        : {}),
      notes: mergedNotes,
      sourceKind: nextSourceKind,
      sourceData: nextSourceData,
      ...mergeCaptureFields(existing, {
        ...input,
        titleSource: mergedTitleSource(existing.titleSource, input.title),
      }),
      addedBy: mergedOrigin(existing.addedBy, input.origin),
      // `source` is DELIBERATELY absent from this SET clause (first-write-
      // sticky, capture-source slice): unlike `addedBy` above (agent-sticky —
      // upgrades toward 'agent'), a dedup-merge NEVER rewrites `source`. The
      // existing row's source records where the link was FIRST captured; a
      // later re-save from a different surface (e.g. a web paste of a link
      // originally captured via Raycast) does not change that history. Not
      // setting the column at all leaves Postgres's stored value untouched.
    })
    .where(eq(links.id, existing.id))
    .returning();
  if (!updated) {
    throw new Error(`mergeIntoExisting: update of link ${existing.id} returned no row`);
  }

  if (input.tags && input.tags.length > 0) {
    await attachTags(exec, updated.id, input.tags);
  }
  return updated;
}

/**
 * Look up an existing row (live OR trashed) by canonical url, for dedup on
 * re-save. Returns `null` for `ok:false` input (an unnormalizable/unsafe url
 * is never deduped — U3 security note). Matching a trashed row lets a re-save
 * revive + merge it (plan KTD: "re-saving a trashed URL clears deleted_at and
 * merges") rather than leaving a hidden stale duplicate and losing the
 * original's notes/tags.
 */
async function findExistingForDedup(url: string): Promise<Link | null> {
  const [row] = (await dedupQuery(db, url)) ?? [];
  return row ?? null;
}

/** Holds the row until commit, so the merge cannot overwrite a concurrent edit. */
async function lockExistingForDedup(tx: Tx, url: string): Promise<Link | null> {
  const [row] = (await dedupQuery(tx, url)?.for('update')) ?? [];
  return row ?? null;
}

function dedupQuery(exec: Executor, url: string) {
  const forms = canonicalForms(url);
  const [exact] = forms;
  if (!exact) return null;
  return exec
    .select()
    .from(links)
    .where(and(whereCanonicalUrl(...forms), sql`${links.feedId} is null`))
    .orderBy(sql`${links.deletedAt} is null desc`, sql`${links.canonicalUrl} = ${exact} desc`)
    .limit(1);
}

/**
 * Best-effort pre-check for whether `createLink(url)` will dedup-merge into
 * an existing row (live OR trashed) rather than insert fresh. Exposed so a
 * caller (e.g. the `capture_link` MCP tool) can report an honest `deduped`
 * signal to an agent BEFORE calling `createLink` — using `findByCanonicalUrl`
 * for that purpose is a live-only check and silently under-reports the
 * revive-a-trashed-link case, since `createLink`'s actual merge target
 * (`findExistingForDedup`, just above) matches trashed rows too. This runs
 * the exact same live-or-trashed lookup on the bare `db` executor.
 *
 * Best-effort/non-authoritative like `findByCanonicalUrl`: a concurrent
 * writer can still race between this check and the subsequent `createLink`
 * call. That race only affects a reported flag, never stored data —
 * `createLink`'s own transaction + partial-unique-index retry remains the
 * sole source of truth for what actually got written.
 */
export async function willDedupCapture(url: string): Promise<boolean> {
  const existing = await findExistingForDedup(url);
  return existing !== null;
}

/**
 * Resolve the EFFECTIVE `sourceKind`/base `sourceData` for a `createLink`
 * call, auto-detecting from the URL when the caller left the source
 * unspecified (source-data/rich-previews slice, plan 012).
 *
 * Every existing caller (the API's `POST /links`, `capture_link`) always
 * passes an explicit `sourceKind` — `'link'` is their own default when the
 * USER didn't ask for a specific source, not an "omitted" signal — so
 * `'link'` is treated here as "let silo detect it", while any OTHER explicit
 * kind (a caller that already supplies a matching, valid `sourceData` — e.g.
 * a re-capture with real HN stats) is honored as-is, unchanged from before
 * this slice.
 *
 * IMPORTANT — the `sourceKind` column and `sourceData.kind` are allowed to
 * diverge for exactly one transient window: a freshly auto-DETECTED rich
 * source (no caller-supplied `sourceData`) is not yet enriched, and
 * `hacker_news`/`github`/`youtube`'s schemas all REQUIRE real fields
 * (points/stars/channel/...) that don't exist yet — there is no valid,
 * honest non-`link` payload to store at capture time. So detection only sets
 * the STRING `sourceKind` column (which is all the worker's enricher-routing
 * needs — see `enrich.ts`), while `sourceData` stays the universal
 * `{ kind: 'link' }` floor until the matching enricher's `recordEnrichment`
 * call writes the real, validated payload (and per plan 012's write, MUST
 * update `source_kind`/`source_data` together at that point, closing the
 * window). This is the one documented exception to source-data.ts's
 * "`kind` mirrors `source_kind`" invariant — everywhere else (any caller that
 * supplies `sourceData`) the two always agree.
 *
 * When `input.sourceData` IS explicitly supplied, the caller has already made
 * a complete, valid decision — detection is skipped, and `sourceKind` mirrors
 * that payload's own `kind` (not a possibly-stale `input.sourceKind`).
 */
function resolveSource(input: CreateLinkInput): {
  sourceKind: string;
  sourceData: { kind: string };
} {
  if (input.sourceData) {
    return { sourceKind: input.sourceData.kind, sourceData: input.sourceData };
  }
  if (input.sourceKind && input.sourceKind !== 'link') {
    // An explicit rich `sourceKind` with NO `sourceData` (e.g. `capture_link`
    // called with `sourceKind: 'hacker_news'` but no stats): the rich
    // variants all REQUIRE fields we don't have yet, so — exactly like the
    // auto-detected branch below — keep the classification for enricher
    // routing but store the safe `{ kind: 'link' }` floor until the enricher
    // writes the real payload. Returning a bare `{ kind: input.sourceKind }`
    // here would make `createLink`'s `sourceDataSchema.parse` throw and
    // reject an otherwise-valid capture.
    return { sourceKind: input.sourceKind, sourceData: { kind: 'link' } };
  }
  const detected = detectSource(input.url);
  // Only the classification (sourceKind) comes from detection — sourceData
  // stays the safe `link` floor until a real enricher populates it (see the
  // doc comment above for why the two may transiently disagree here).
  return { sourceKind: detected.kind, sourceData: { kind: 'link' } };
}

/**
 * Create a link, or dedup-merge into an existing one (live or trashed) with the
 * same canonical url. Revives a trashed match. The stored `url` is
 * `captureUrl(input.url)`; input it rejects throws `InvalidUrlError`.
 *
 * Atomic: insert/merge + tag attach run in one transaction, so a failure never
 * leaves a live link with partial tags. The partial-unique index is the
 * backstop for the read-then-insert TOCTOU race — a 23505 is caught and
 * retried as a merge.
 *
 * Enrichment enqueue (plan R1/R2, U5): every path that produces a live link
 * here — a fresh insert, a dedup-merge, or a TOCTOU-retry merge — also calls
 * `enqueueEnrichment` for that link id on the SAME transaction `tx`. That goes
 * through core's injectable enqueue seam (a no-op unless a worker has
 * registered one — see `enqueue.ts`); the worker's real enqueuer sends the
 * `enrich-link` job on `tx` via pg-boss `fromDrizzle`, so the job commits
 * atomically with the row (never lost, never runs before the row is visible).
 * A re-save (dedup-merge) re-enqueues too: the merge may have revived a trashed
 * link or supplied richer source data, and `singletonKey = linkId` (+ the
 * queue's `stately` policy) means this never stacks a second job for the same
 * link.
 */
export async function createLink(request: CreateLinkInput): Promise<Link> {
  const url = captureUrl(request.url);
  if (!url) throw new InvalidUrlError();
  const input = { ...request, url };
  const { canonical } = canonicalize(url);
  const { sourceKind, sourceData: derivedSourceData } = resolveSource(input);
  const sourceData = input.sourceData
    ? sourceDataSchema.parse(input.sourceData)
    : sourceDataSchema.parse(derivedSourceData);

  try {
    return await db.transaction(async (tx) => {
      const existing = await lockExistingForDedup(tx, input.url);
      if (existing) {
        const merged = await mergeIntoExisting(tx, existing, input, sourceData, sourceKind, true);
        await enqueueEnrichment(tx, merged.id, {
          trigger: 'capture',
          previousStatus: merged.captureStatus,
        });
        return merged;
      }
      const [inserted] = await tx
        .insert(links)
        .values({
          url: input.url,
          canonicalUrl: canonical,
          title: input.title,
          // Unless the caller says otherwise, an explicit title is the owner's: enrichment keeps it.
          titleSource: input.titleSource ?? (input.title !== undefined ? 'user' : 'page'),
          createdAt: input.createdAt,
          enrichFloorStatus: input.enrichFloorStatus,
          description: input.description,
          imageUrl: input.imageUrl,
          siteName: input.siteName,
          extractedText: input.extractedText,
          sourceKind,
          sourceData,
          notes: input.notes,
          captureStatus: 'enriching',
          addedBy: input.origin ?? 'user',
          source: input.source ?? 'unknown',
        })
        .returning();
      if (!inserted) {
        throw new Error('createLink: insert returned no row');
      }
      if (input.tags && input.tags.length > 0) {
        await attachTags(tx, inserted.id, input.tags);
      }
      await enqueueEnrichment(tx, inserted.id, {
        trigger: 'capture',
        previousStatus: 'enriching',
      });
      return inserted;
    });
  } catch (error) {
    // TOCTOU: a concurrent writer won the race and took the live canonical slot.
    // Retry once as a merge into the now-existing row.
    if (!isUniqueViolation(error)) {
      throw error;
    }
    return db.transaction(async (tx) => {
      const existing = await lockExistingForDedup(tx, input.url);
      if (!existing) {
        throw error;
      }
      const merged = await mergeIntoExisting(tx, existing, input, sourceData, sourceKind, true);
      await enqueueEnrichment(tx, merged.id, {
        trigger: 'capture',
        previousStatus: merged.captureStatus,
      });
      return merged;
    });
  }
}

/** Look up a LIVE row by canonical url. Honors `ok:false` — an unnormalizable/unsafe
 * url never matches (see `createLink` policy notes). */
export async function findByCanonicalUrl(url: string): Promise<Link | null> {
  const forms = canonicalForms(url);
  const [exact] = forms;
  if (!exact) return null;
  const [row] = await db
    .select()
    .from(links)
    .where(whereLibrary(whereCanonicalUrl(...forms)))
    .orderBy(sql`${links.canonicalUrl} = ${exact} desc`)
    .limit(1);
  return row ?? null;
}

/** Fetch a live library link or feed post without tags; missing or trashed rows return null. */
async function getRawById(id: string): Promise<Link | null> {
  const [row] = await db
    .select()
    .from(links)
    .where(whereLiveAnywhere(eq(links.id, id)))
    .limit(1);
  return row ?? null;
}

/**
 * A slice of `extractedText`, requested via `getById`'s `textWindow` option
 * (agent-navigation slice U2). `offset`/`limit` are CHARACTER offsets into
 * the full `extractedText` string (JS string indexing — UTF-16 code units,
 * not bytes or grapheme clusters; adequate for this store's English-biased
 * article text, and simple/cheap since no DB round-trip is needed beyond the
 * one that already fetches the full column).
 */
export type TextWindowOptions = {
  /** Character offset into `extractedText` to start the slice at (0-based). */
  offset: number;
  /** Maximum number of characters to return from `offset`. */
  limit: number;
};

/** Optional read modifiers for `getById`. */
export type GetByIdOptions = {
  /** For a batch reader that already loaded the highlights in one query (`getByIds`). */
  preloadedHighlights?: Highlight[];
  /** Presentation projection: current stored HTML replaces the redundant text. Windows win. */
  reader?: boolean;
  /**
   * Request a character-sliced window of `extractedText` instead of the full
   * text — lets an agent read a relevant slice of a long article without
   * paying for the whole body in context. Omitted (the default): behavior is
   * UNCHANGED from before this option existed — `extractedText` is returned
   * in full, and `extractedTextLength` is omitted.
   */
  textWindow?: TextWindowOptions;
};

/**
 * `getById`'s return shape when `opts.textWindow` is given: `extractedText`
 * is REPLACED by the requested character slice (still on the same field
 * name, so a caller reading a window doesn't need a different field), and
 * `extractedTextLength` carries the FULL untruncated length so the caller
 * (an agent) can tell there's more text beyond the window it received and
 * decide whether to request a later offset.
 */
export type LinkWithTextWindow = LinkDetail & { extractedTextLength: number };

/**
 * A single link as `getById` returns it: the summary with tags, plus the saved
 * reading position (`null` when none) and the passage highlights (one extra
 * query per link read). List and search rows do not carry either.
 */
export type LinkDetail = LinkSummaryWithTags & {
  readerTextOmitted?: true;
  readerPrefs: ReaderPrefs;
  readingPosition: ReadingPosition | null;
  highlights: Highlight[];
};

/**
 * Character-slice `text` to `[offset, offset + limit)`. An out-of-range
 * `offset` (negative or past the end) or a non-positive `limit` clamps to an
 * EMPTY string rather than throwing — a caller paging past the end of a short
 * article gets `''`, not an error, matching `effectiveLimit`'s
 * clamp-don't-throw style elsewhere in this module for caller-supplied
 * paging numbers.
 */
function sliceTextWindow(text: string, window: TextWindowOptions): string {
  const start = Math.max(0, Math.trunc(window.offset));
  if (!Number.isFinite(start) || start >= text.length) return '';
  const requestedLimit = Math.trunc(window.limit);
  if (!Number.isFinite(requestedLimit) || requestedLimit <= 0) return '';
  return text.slice(start, start + requestedLimit);
}

/**
 * Fetch a single live link by id, or `null` if it doesn't exist or is
 * trashed. `opts.textWindow` (agent-navigation slice U2) is ADDITIVE and
 * OPT-IN: omitted, this returns full `extractedText` without an
 * `extractedTextLength` field. Reader payload columns are always omitted.
 * When given, `extractedText` is replaced by the requested
 * character slice and `extractedTextLength` reports the full text's length
 * so the caller knows how much more there is.
 */
export async function getById(
  id: string,
  opts: GetByIdOptions & { textWindow: TextWindowOptions },
): Promise<LinkWithTextWindow | null>;
export async function getById(id: string, opts?: GetByIdOptions): Promise<LinkDetail | null>;
export async function getById(
  id: string,
  opts?: GetByIdOptions,
): Promise<LinkDetail | LinkWithTextWindow | null> {
  const [found] = await readDetailRows([id], opts);
  if (!found) return null;
  const [withTags] = await hydrateTags(db, [found.link]);
  if (!withTags) return null;
  const hydrated = toDetail(
    found,
    withTags,
    opts?.preloadedHighlights ?? (await listHighlights(id)),
  );

  const window = opts?.textWindow;
  if (!window) return hydrated;

  const fullText = hydrated.extractedText ?? '';
  return {
    ...hydrated,
    extractedText: sliceTextWindow(fullText, window),
    extractedTextLength: fullText.length,
  };
}

async function readDetailRows(ids: ReadonlyArray<string>, opts?: GetByIdOptions) {
  const omitText =
    opts?.reader && !opts.textWindow
      ? sql<boolean>`${links.readerVersion} = ${READER_VERSION} and ${links.contentHtml} is not null and ${links.contentHtml} <> '' and ${links.sourceKind} <> 'twitter'`
      : sql<boolean>`false`;
  return db
    .select({
      link: {
        ...listColumns,
        // Postgres returns no full text to Node when a current Reader can supply the prose.
        extractedText: sql<
          string | null
        >`case when ${omitText} then null else ${links.extractedText} end`,
      },
      readerTextOmitted: omitText,
      readerPrefs: linkReaderPrefs.prefs,
      position: readingPositions.position,
      positionUpdatedAt: readingPositions.updatedAt,
      positionSource: readingPositions.source,
    })
    .from(links)
    .leftJoin(readingPositions, eq(readingPositions.linkId, links.id))
    .leftJoin(linkReaderPrefs, eq(linkReaderPrefs.linkId, links.id))
    .where(whereLiveAnywhere(inArray(links.id, [...ids])));
}

type DetailRow = Awaited<ReturnType<typeof readDetailRows>>[number];

function toDetail(
  found: DetailRow,
  withTags: LinkSummaryWithTags,
  highlights: Highlight[],
): LinkDetail {
  return {
    ...withTags,
    ...(found.readerTextOmitted ? { readerTextOmitted: true as const } : {}),
    readerPrefs: parseStoredReaderPrefs(found.readerPrefs),
    highlights,
    readingPosition:
      found.position !== null && found.positionUpdatedAt !== null
        ? {
            position: found.position,
            source: found.positionSource ?? 'pencil',
            updatedAt: found.positionUpdatedAt,
          }
        : null,
  };
}

/** Read detail rows, including positions and preferences, then hydrate related sets once. */
export async function getDetailsByIds(
  ids: ReadonlyArray<string>,
): Promise<Map<string, LinkDetail>> {
  const details = new Map<string, LinkDetail>();
  if (ids.length === 0) return details;
  const rows = await readDetailRows(ids);
  const [withTags, highlights] = await Promise.all([
    hydrateTags(
      db,
      rows.map((row) => row.link),
    ),
    listHighlightsForLinks(ids),
  ]);
  for (const [i, row] of rows.entries()) {
    const link = withTags[i];
    if (link) details.set(row.link.id, toDetail(row, link, highlights.get(row.link.id) ?? []));
  }
  return details;
}

export type ListFilter = {
  tag?: string;
  status?: Link['captureStatus'];
  /**
   * Restrict to links whose `source_kind` equals this value (a `source_data`
   * kind like `'link' | 'hacker_news' | 'github' | 'youtube' | 'twitter'`,
   * though stored/compared as a plain string — silo never validates this
   * against the closed set here, mirroring `sourceKind`'s own storage type).
   * Backed by the existing `links_source_kind_idx` (agent-navigation slice,
   * U1). Omitted = no source restriction (byte-for-byte prior behavior).
   */
  source?: string;
  /**
   * Require ALL of these tag names (case-insensitive, AND-match — a link must
   * carry every one, not just one). Additive with `tag` above: when BOTH are
   * given, `tag` is folded in as one more required tag (see `list`'s doc
   * comment for the exact union rule). Omitted/empty = no tag restriction.
   */
  tags?: string[];
  /** Only links created at or after this ISO datetime (`created_at >= since`). */
  since?: string;
  /** Only links created strictly before this ISO datetime (`created_at < until`). */
  until?: string;
};

/**
 * A `list()` result row (agent-navigation slice U2): `LinkWithTags` MINUS the
 * full `extractedText` body, PLUS a short plain-truncation `snippet`. Dropping
 * `extractedText` here is the whole point of this change — a page of 20 list
 * results no longer drags every article's full body into the caller's
 * context; a caller that needs the full text calls `getById` for the one
 * link it actually wants to read.
 */
export type ListResultRow = Omit<LinkListRow, 'extractedText'> & {
  tags: string[];
  snippet: string | null;
};

export type ListPage = {
  links: ListResultRow[];
  nextCursor?: string;
};

/**
 * Build a `list()` result row from a full summary: strip `extractedText`, add its bounded
 * `snippet` (`extractedText`, else `description`). `list()` itself builds rows from a slim
 * projection; this form serves callers that already hold whole rows (feed post lists). The
 * snippet is identical to collapsing the whole text (see `snippetFromText`).
 */
export function toListResultRow(link: LinkSummaryWithTags): ListResultRow {
  const { extractedText, ...rest } = link;
  return { ...rest, snippet: snippetFromText(extractedText ?? link.description, true) };
}
/** Selects `created_at` as full-precision text (Postgres renders all 6
 * fractional-second digits) — the value carried in the keyset cursor. See
 * `afterListCursor` for why the JS `Date` node-postgres parses the column
 * into can't be used. */
const createdAtText = sql<string>`${links.createdAt}::text`;

/**
 * Keyset predicate for `list`'s `(created_at, id)` DESC ordering: rows
 * strictly "after" the cursor row, i.e. `created_at < c.createdAt OR
 * (created_at = c.createdAt AND id < c.id)`. Composable with `whereLibrary` and
 * the tag/status filter branches via `and(...)`.
 *
 * `createdAtText` (a full-microsecond-precision string) is cast back to
 * `timestamptz` and compared against the RAW `links.createdAt` column — the
 * same raw column the `ORDER BY created_at DESC, id DESC` sorts on, so the
 * WHERE predicate and the ORDER BY agree at identical precision. This is
 * load-bearing: node-postgres parses `timestamptz` into a JS `Date`
 * (millisecond precision), and `Date#toISOString()` is likewise millisecond
 * precision, so a cursor built from the parsed `Date` would be lossy. An
 * earlier `date_trunc('milliseconds', ...)` attempt truncated the COLUMN to
 * ms to match that lossy cursor — but the ORDER BY still sorted on the raw
 * µs column, so two rows in the same millisecond bucket with DIFFERENT
 * microsecond values compared "tied" (falling to the `id` tiebreak) while
 * the ORDER BY placed them by their true µs values, silently dropping rows
 * across a page boundary. Carrying full µs precision in the cursor and
 * comparing the raw column removes the mismatch entirely.
 */
function afterListCursor(createdAt: string, id: string): ReturnType<typeof sql> {
  const cursorCreatedAt = sql`${createdAt}::timestamptz`;
  return sql`(${links.createdAt} < ${cursorCreatedAt} OR (${links.createdAt} = ${cursorCreatedAt} AND ${links.id} < ${id}))`;
}

/**
 * `created_at >= since` (inclusive lower bound), parsed as `timestamptz` in
 * SQL rather than a JS `Date` comparison — same style as `afterListCursor`'s
 * cast, and keeps the bound parameterized (no string interpolation of the
 * caller-supplied ISO value).
 */
function sinceCondition(since: string): ReturnType<typeof sql> {
  return sql`${links.createdAt} >= ${since}::timestamptz`;
}

/** `created_at < until` (exclusive upper bound) — see `sinceCondition`. */
function untilCondition(until: string): ReturnType<typeof sql> {
  return sql`${links.createdAt} < ${until}::timestamptz`;
}

/**
 * Merge `ListFilter`/`SearchFilter`'s `tag` (singular, back-compat) and
 * `tags` (array, AND-match) into one de-duplicated list of REQUIRED
 * normalized tag keys. Per the spec: "if both given, treat singular as one
 * more required tag" — so `{ tag: 'a', tags: ['a', 'b'] }` requires exactly
 * `{a, b}`, not three conditions or a double-count of `a`.
 */
function requiredTagKeys(filter: { tag?: string; tags?: string[] }): string[] {
  const keys = new Set<string>();
  if (filter.tag) keys.add(normalizeTagKey(filter.tag));
  for (const tag of filter.tags ?? []) {
    if (tag) keys.add(normalizeTagKey(tag));
  }
  return [...keys];
}

/**
 * ANDed correlated-`EXISTS` conditions — one per required tag key — so a
 * matched `links` row must carry EVERY tag in `tagKeys`, not just one
 * (multi-tag AND, agent-navigation slice U1). Each `EXISTS` is independently
 * correlated on `links.id` (rather than a single join + `HAVING count(...)
 * = N`), which composes directly with `list`/`search`'s existing
 * `whereLibrary(...conditions)` flat-conditions-array style with no `GROUP BY`
 * restructuring of a query that already selects whole-row columns.
 */
function requiredTagConditions(tagKeys: ReadonlyArray<string>): ReturnType<typeof sql>[] {
  return tagKeys.map(
    (key) => sql`exists (
      select 1 from ${linkTags}
      inner join ${tags} on ${tags.id} = ${linkTags.tagId}
      where ${linkTags.linkId} = ${links.id}
        and ${tags.normalizedKey} = ${key}
    )`,
  );
}

/**
 * A required tag carrying at most this many links counts as selective: `list()`
 * then starts from that tag's links instead of walking the whole library
 * newest-first. The walk probes `link_tags` once per library row until it has
 * a page, which is fast for a common tag and slow for a rare one (the planner
 * assumes matches are spread evenly through time, so it picks the walk anyway).
 */
const SELECTIVE_TAG_MAX_LINKS = 1000;

type ListTagFilter = {
  /** Tags still to check with `EXISTS`. */
  tagIds: string[];
  /** Every link carrying the rarest required tag, when it is selective. */
  candidateLinkIds?: string[];
};

/**
 * Resolve `list()`'s required tag keys: like `resolveRequiredTagIds`, plus, in
 * the same round trip, the full link set of the rarest tag when it holds at
 * most `SELECTIVE_TAG_MAX_LINKS` links (the count is capped, so a common tag
 * costs one short index scan). `null` when any key names no tag.
 */
async function resolveListTagFilter(
  exec: Executor,
  tagKeys: ReadonlyArray<string>,
): Promise<ListTagFilter | null> {
  if (tagKeys.length === 0) return { tagIds: [] };
  const keyList = sql.join(
    tagKeys.map((key) => sql`${key}`),
    sql`, `,
  );
  const { rows } = await exec.execute<{ id: string; link_ids: string[] | null }>(sql`
    select t.id, case when cardinality(c.ids) <= ${SELECTIVE_TAG_MAX_LINKS} then c.ids::text[] end as link_ids
    from ${tags} as t
    cross join lateral (
      select coalesce(array_agg(s.link_id), '{}'::uuid[]) as ids
      from (
        select ${linkTags.linkId} as link_id from ${linkTags}
        where ${linkTags.tagId} = t.id
        limit ${SELECTIVE_TAG_MAX_LINKS + 1}
      ) as s
    ) as c
    where t.normalized_key in (${keyList})
  `);
  if (rows.length !== tagKeys.length) return null;
  let rarest: { id: string; linkIds: string[] } | undefined;
  for (const row of rows) {
    if (row.link_ids && (!rarest || row.link_ids.length < rarest.linkIds.length)) {
      rarest = { id: row.id, linkIds: row.link_ids };
    }
  }
  const tagIds = rows.map((row) => row.id).filter((id) => id !== rarest?.id);
  return rarest ? { tagIds, candidateLinkIds: rarest.linkIds } : { tagIds };
}

/** True when the rarest required tag is selective (see `SELECTIVE_TAG_MAX_LINKS`) or names no tag. */
async function hasSelectiveTagScope(tagKeys: ReadonlyArray<string>): Promise<boolean> {
  if (tagKeys.length === 0) return false;
  const resolved = await resolveListTagFilter(db, tagKeys);
  return resolved === null || resolved.candidateLinkIds !== undefined;
}

/** ANDed correlated `EXISTS` conditions on resolved tag ids; see `requiredTagConditions` for the key-based form. */
function requiredTagIdConditions(tagIds: ReadonlyArray<string>): ReturnType<typeof sql>[] {
  return tagIds.map(
    (tagId) => sql`exists (
      select 1 from ${linkTags}
      where ${linkTags.linkId} = ${links.id}
        and ${linkTags.tagId} = ${tagId}
    )`,
  );
}

/** Rows in the page whose snippet source was only a prefix too short to settle it: re-read whole. */
async function readFullTexts(exec: Executor, ids: string[]): Promise<Map<string, string | null>> {
  if (ids.length === 0) return new Map();
  const rows = await exec
    .select({ id: links.id, extractedText: links.extractedText })
    .from(links)
    .where(inArray(links.id, ids));
  return new Map(rows.map((row) => [row.id, row.extractedText]));
}

/**
 * The snippet for each list row, keyed by link id. `extractedText` arrives as a
 * bounded prefix; a prefix too short to settle the snippet (text that is mostly
 * whitespace) is re-read in full, so the result matches collapsing the whole
 * stored text.
 */
async function listSnippets(
  exec: Executor,
  rows: ReadonlyArray<{ id: string; extractedText: string | null; description: string | null }>,
): Promise<Map<string, string | null>> {
  const snippets = new Map<string, string | null>();
  const needFullText: string[] = [];
  for (const row of rows) {
    const prefix = row.extractedText;
    if (prefix === null) {
      snippets.set(row.id, snippetFromText(row.description, true));
      continue;
    }
    // Fewer UTF-16 units than the prefix bound means fewer code points: the whole value was read.
    const snippet = snippetFromText(prefix, prefix.length < LIST_TEXT_PREFIX_CHARS);
    if (snippet === NEEDS_FULL_TEXT) needFullText.push(row.id);
    else snippets.set(row.id, snippet);
  }
  for (const [id, fullText] of await readFullTexts(exec, needFullText)) {
    snippets.set(id, snippetFromText(fullText, true));
  }
  return snippets;
}

/**
 * List live links, optionally filtered by tag(s), capture status, source, and
 * a `created_at` date range, newest first, tag-hydrated and keyset-paginated
 * on `(createdAt, id)`. `limit` is clamped to `[1, 100]` (default 20). A
 * malformed/mismatched cursor throws `InvalidCursorError`.
 *
 * All filters beyond `tag`/`status` (`source`, `tags`, `since`, `until` —
 * agent-navigation slice U1) are additive and OPTIONAL: omitting them leaves
 * every existing caller's query byte-for-byte unchanged. `tags`/`tag`
 * AND-match — see `requiredTagKeys`/`requiredTagConditions`.
 *
 * The whole operation (tag probe, page, tag hydration, any full-text re-read
 * for a snippet) reads from ONE repeatable-read snapshot, so a concurrent
 * update, removal, or retag never yields a row that did not meet the filters
 * together, or tags from a different moment than the row's other fields.
 */
export async function list(filter: ListFilter = {}, page: PageParams = {}): Promise<ListPage> {
  const limit = effectiveLimit(page.limit);
  const cursor = page.cursor !== undefined ? decodeListCursor(page.cursor) : undefined;
  const cursorCondition = cursor ? afterListCursor(cursor.createdAt, cursor.id) : undefined;
  return db.transaction((tx) => listInSnapshot(tx, filter, limit, cursorCondition), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}

async function listInSnapshot(
  exec: Executor,
  filter: ListFilter,
  limit: number,
  cursorCondition: SQL | undefined,
): Promise<ListPage> {
  const tagFilter = await resolveListTagFilter(exec, requiredTagKeys(filter));
  // An unknown tag, or a selective one with no links, matches nothing.
  if (tagFilter === null || tagFilter.candidateLinkIds?.length === 0) return { links: [] };

  // Each row carries `createdAtText` — the full-microsecond-precision text
  // rendering of `created_at` — alongside the typed `Link`, so the keyset
  // cursor is built from the exact stored value, not the lossy JS `Date`
  // node-postgres parses the column into. It is stripped before tag
  // hydration (hydration only needs the `Link`).
  const conditions: ReturnType<typeof sql>[] = [];
  if (filter.status) conditions.push(eq(links.captureStatus, filter.status));
  if (filter.source) conditions.push(eq(links.sourceKind, filter.source));
  if (filter.since) conditions.push(sinceCondition(filter.since));
  if (filter.until) conditions.push(untilCondition(filter.until));
  conditions.push(...requiredTagIdConditions(tagFilter.tagIds));
  if (tagFilter.candidateLinkIds) conditions.push(inArray(links.id, tagFilter.candidateLinkIds));
  if (cursorCondition) conditions.push(cursorCondition);

  // Pick the page's ids and sort keys first (an index walk that stops at the
  // LIMIT), then join back for the columns, so the wide ones are only read for
  // the rows that are returned.
  const pageKeys = exec
    .select({
      id: links.id,
      createdAt: links.createdAt,
      createdAtText: createdAtText.as('created_at_text'),
    })
    .from(links)
    .where(whereLibrary(...conditions))
    .orderBy(desc(links.createdAt), desc(links.id))
    .limit(limit + 1)
    .as('page_keys');
  const rows = await exec
    .select({ link: listRowColumns, createdAtText: pageKeys.createdAtText })
    .from(pageKeys)
    .innerJoin(links, eq(links.id, pageKeys.id))
    .orderBy(desc(pageKeys.createdAt), desc(pageKeys.id));

  const hasMore = rows.length > limit;
  const page_ = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = page_.at(-1);
  const nextCursor =
    hasMore && lastRow ? encodeListCursor(lastRow.createdAtText, lastRow.link.id) : undefined;

  const hydrated = await hydrateTags(
    exec,
    page_.map((row) => row.link),
  );

  const snippets = await listSnippets(exec, hydrated);
  const resultRows = hydrated.map(({ extractedText: _extractedText, ...rest }) => ({
    ...rest,
    snippet: snippets.get(rest.id) ?? null,
  }));
  return nextCursor === undefined ? { links: resultRows } : { links: resultRows, nextCursor };
}

export type SearchResult = Link & { rank: number };

/**
 * A `search()` result row (agent-navigation slice U2): `LinkWithTags` MINUS
 * the full `extractedText` body, PLUS `rank` (unchanged) and a query-focused
 * `snippet` (a `ts_headline` excerpt around the best match — see `search`'s
 * doc comment for the headline options). Dropping `extractedText` here is
 * the whole point of this change: a 20-hit search no longer dumps ~50k+
 * tokens of full article bodies into the caller's context. A caller that
 * wants the full text of a specific hit calls `getById`.
 */
export type SearchResultRow = Omit<LinkSummaryWithTags, 'extractedText'> & {
  rank: number;
  snippet: string | null;
};

export type SearchPage = {
  results: SearchResultRow[];
  nextCursor?: string;
};

/**
 * `ts_headline` options for `search()`'s query-focused `snippet` (agent-
 * navigation slice U2). Chosen for a short, readable, single-to-two-sentence
 * excerpt around the best match rather than `ts_headline`'s (much larger)
 * defaults:
 *   - `MaxWords=35, MinWords=15` — roughly one sentence's worth of words,
 *     bounded so a short match doesn't produce a one-word fragment and a
 *     dense match doesn't run on.
 *   - `MaxFragments=2` — allow up to two separate match locations to be
 *     stitched together (comma-joined by Postgres) when the query terms
 *     appear in different parts of the text, instead of only ever showing
 *     the single best region.
 *   - `StartSel=**, StopSel=**` — wrap each matched term in `**...**`
 *     (markdown-bold-style markers), simple and unambiguous for an agent to
 *     parse/strip, and safe to render as-is (no HTML tags to escape).
 * A LITERAL (not parameterized) options string: `ts_headline`'s 4th argument
 * must be a plan-time constant string of `key=value` pairs — Postgres does
 * not accept it as a bind parameter — so this is inlined into the `sql`
 * template as a fixed literal, never built from caller input.
 */
const TS_HEADLINE_OPTIONS = sql`'MaxWords=35, MinWords=15, MaxFragments=2, StartSel=**, StopSel=**'`;

/**
 * Build the `snippet` select expression for a `tsQuery`-matched search: a
 * `ts_headline` excerpt over `extractedText` (falling back to `description`
 * then `title` when the body is null/empty — see the inline `coalesce`),
 * using the fixed `TS_HEADLINE_OPTIONS`. Exported (not module-private) so
 * `trash.ts`'s `searchTrash` can build the SAME snippet expression for the
 * trashed-search path rather than a hand-duplicated copy — mirrors
 * `tagSearchVector`'s doc comment above for why sharing this matters
 * (jscpd drift risk between two otherwise near-identical search functions).
 */
export function buildSnippetHeadline(tsQuery: SQL): SQL<string | null> {
  const headlineSource = sql`coalesce(nullif(${links.extractedText}, ''), nullif(${links.description}, ''), ${links.title})`;
  return sql<
    string | null
  >`ts_headline('english', ${headlineSource}, ${tsQuery}, ${TS_HEADLINE_OPTIONS})`;
}

/**
 * Correlated scalar subquery: the tsvector of `links.id`'s tag NAMES, built by
 * `string_agg`-ing every attached tag's `name` (joined `link_tags` -> `tags`)
 * into one space-joined string and running it through `to_tsvector`. A link
 * with no tags gets `string_agg(...) = NULL`, coalesced to `''` so
 * `to_tsvector` still returns a (empty, non-matching) vector rather than NULL.
 *
 * Exported (not module-private) so `trash.ts`'s `searchTrash` can reuse the
 * EXACT same tag-matching subquery for the trashed-search path, rather than a
 * second hand-copied definition that could silently drift from this one (and
 * would trip jscpd at the repo's 1.5% threshold — the two search functions
 * are otherwise near-identical by design, see `searchTrash`'s doc comment).
 *
 * Why query-time and not in the generated `search_vector` column: a
 * `GENERATED ALWAYS AS` expression can only reference columns of its OWN row
 * — tags live in a separate m2m join (`link_tags`/`tags`), unreachable from a
 * generated column without a trigger-maintained materialization (out of scope
 * here; `search_vector` stays a Postgres-native STORED generated column with
 * no app-level trigger to keep in sync). Folding the join in here instead
 * keeps that simplicity at the cost of a per-candidate correlated subquery —
 * acceptable at personal-store scale (see `search`'s doc comment).
 */
export const tagSearchVector = sql`to_tsvector('english', coalesce((
  select string_agg(${tags.name}, ' ')
  from ${linkTags}
  inner join ${tags} on ${tags.id} = ${linkTags.tagId}
  where ${linkTags.linkId} = ${links.id}
), ''))`;

/**
 * Union search over live links (search-union rework), tag-hydrated and
 * offset-paginated. Delegates to `search-query.ts`'s `runUnionSearch`
 * (shared with `trash.ts`'s `searchTrash`): a SINGLE query matches a row
 * when EITHER of two independent predicates is true, never gated on the
 * other's result count —
 *
 *   1. PREFIX full-text side: the query's LAST token is upgraded to a
 *      prefix match (`sil:*` matches `silo`) via `buildPrefixTsQuery`,
 *      ANDed with every earlier token as an exact lexeme — see that
 *      function's doc comment for the app-side escaping that keeps this
 *      injection-safe. Matches a row when EITHER the stored `search_vector`
 *      (title/description/extracted_text/notes, per the schema's generated
 *      column) OR the link's tag names (`tagSearchVector`, computed at
 *      query time — see its doc comment for why tags can't live in the
 *      generated column) satisfy the tsquery.
 *   2. TRIGRAM substring side (runs ALWAYS, not as a fallback):
 *      `buildSubstringMatch` runs an `ILIKE '%needle%'` over the SAME
 *      title/description/canonical-url/notes field set (see that function's
 *      doc comment for why `extracted_text` is excluded and the
 *      needle-escaping that keeps `%`/`_`/`\` from becoming wildcards).
 *      Finds `ilo` matching `silo` anywhere in a word, not just as a prefix.
 *
 * Both sides run in every query — a tag-prefix match on one row can no
 * longer suppress a trigram substring match on a different row (the HIGH
 * finding the union rework fixes; see `docs/methods/search-union-rework.md`).
 * Ranking is a single composite `ORDER BY` that sorts FTS-matching rows
 * (title/body/tag) above trigram-only rows, by combined `ts_rank` within the
 * FTS group, then by `similarity()` within the trigram-only group — see
 * `runUnionSearch`'s doc comment for the exact clause.
 *
 * `filter.tag` (optional, command-center search plan 024): an ADDITIONAL
 * scope on top of the text match above — when given, a result must also
 * carry that exact tag (`tags.normalizedKey = normalizeTagKey(tag)`, joined
 * through `linkTags`/`tags`, mirroring `list()`'s tag-filter branch). This is
 * an `EXISTS` membership check, layered on top of (ANDed with) the existing
 * text/tag-name match — it does NOT replace or widen that match, so a `tag`
 * scope never surfaces a link that fails the text query. Omitting `filter`
 * (or `filter.tag`) leaves every existing caller's behavior byte-for-byte
 * unchanged.
 *
 * `filter` is an OPTIONS OBJECT (`SearchFilter`, mirroring `list()`'s own
 * `ListFilter` third… second parameter shape) rather than a positional
 * string, specifically so adding a future filter dimension (matching
 * `list()`'s `status`, say) never forces every existing call site to thread
 * an extra positional `undefined` through — a review flagged the original
 * positional `tag?: string` design (plan 024) for exactly this churn risk.
 *
 * The combined rank is not unique/keyset-able, so pagination uses a bounded
 * plain offset cursor (`{ offset }`, no tier field — the union rework
 * removed the tier tag entirely, since there is only one query now) — capped
 * at `MAX_OFFSET` in `decodeSearchCursor` (a forged/deep offset is rejected
 * with `InvalidCursorError` rather than run, since each page past that depth
 * is a full sort-then-discard) — documented tradeoff: a row inserted
 * mid-paging can shift results, acceptable for search at this scale. `limit`
 * is clamped to `[1, 100]` (default 20).
 *
 * Performance note: `tagSearchVector` is a correlated subquery evaluated per
 * candidate row (once for the WHERE match, once for the rank — Postgres does
 * not automatically common-subexpression-eliminate a repeated correlated
 * subquery across clauses). Fine at personal-store scale (a handful of tags
 * per link, a modest total row count); if this ever shows up as a hot path, a
 * trigger-maintained materialized tag-tsvector column on `links` would let
 * tags join the GIN-indexed `search_vector` path instead — deliberately not
 * built now (adds a write-side trigger to keep in sync, out of scope for this
 * increment).
 *
 * 4th param `opts` (`SearchInternalOptions`, see its doc comment): internal-
 * only, not part of the public API/MCP surface. Currently carries `ftsOnly`,
 * used exclusively by `findRelated` (`related.ts`) to force FTS/tag-vector-
 * only matching for its per-term topical-overlap search. Optional and
 * defaulted, so every existing 3-arg call site is unaffected.
 */
export type SearchFilter = {
  tag?: string;
  /** Restrict to links whose `source_kind` equals this value. See `ListFilter.source`. */
  source?: string;
  /** Require ALL of these tags (AND-match). Additive with `tag` — see `ListFilter.tags`. */
  tags?: string[];
  /** Only links created at or after this ISO datetime. See `ListFilter.since`. */
  since?: string;
  /** Only links created strictly before this ISO datetime. See `ListFilter.until`. */
  until?: string;
  /**
   * Result ordering (agent-navigation slice U1). `'relevance'` (default,
   * unchanged prior behavior) orders by `combinedRank` DESC. `'newest'`/
   * `'oldest'` order by `created_at` DESC/ASC instead — the tsquery STILL
   * filters (a row must still match the text query), it just stops
   * controlling order. Every ordering carries an `id` tiebreak (see `search`'s
   * doc comment) so pagination is deterministic and stable across pages
   * regardless of which sort is chosen.
   */
  sort?: 'relevance' | 'newest' | 'oldest';
};

/**
 * Internal-only options for `search()` (NOT part of the public API/MCP
 * surface): a 4th, optional parameter so `findRelated` (`related.ts`) can
 * reach `runUnionSearch`'s `ftsOnly` option without a new positional param
 * disturbing any existing caller. `findRelated`'s per-term topical-overlap
 * search must match ONLY via FTS/tag-vector (topical, stopword-aware) — the
 * trigram substring side would otherwise `ILIKE`-match a short/common title
 * term against unrelated rows and flood the overlap aggregation with noise
 * (see `UnionSearchOptions.ftsOnly` in `search-query.ts`). The API/MCP
 * `search` tools call `search(query, filter, page)` and never pass this —
 * `ftsOnly` stays an internal core concern.
 */
export type SearchInternalOptions = {
  ftsOnly?: boolean;
};

export async function search(
  query: string,
  filter: SearchFilter = {},
  page: PageParams = {},
  opts: SearchInternalOptions = {},
): Promise<SearchPage> {
  const tag = filter.tag;
  const sort = filter.sort ?? 'relevance';

  // The additive tag-membership scope (see doc comment above): an `EXISTS`
  // over the same `linkTags`/`tags` join `list()`'s tag-filter branch uses,
  // correlated on THIS row's id. `undefined` when `tag` is omitted, so the
  // WHERE clause `runUnionSearch` builds is unaffected in that case.
  const tagScopeCondition = tag
    ? sql`exists (
        select 1 from ${linkTags}
        inner join ${tags} on ${tags.id} = ${linkTags.tagId}
        where ${linkTags.linkId} = ${links.id}
          and ${tags.normalizedKey} = ${normalizeTagKey(tag)}
      )`
    : undefined;

  // `source`/`tags[]`/`since`/`until` (agent-navigation slice U1): additional
  // ANDed predicates, all OPTIONAL — omitted, this array is empty and the
  // WHERE clause `runUnionSearch` builds is unchanged from before this slice.
  // `tags[]` reuses `requiredTagConditions` (see its doc comment); `filter.tag`
  // above already covers the singular case via `tagScopeCondition`, so
  // `requiredTagConditions` here is deliberately given ONLY `filter.tags` (not
  // merged with `tag`) — merging would double-apply the singular tag's EXISTS
  // redundantly (harmless but wasteful); the two conditions target the same
  // rows regardless.
  const extraConditions: ReturnType<typeof sql>[] = [];
  if (filter.source) extraConditions.push(eq(links.sourceKind, filter.source));
  if (filter.since) extraConditions.push(sinceCondition(filter.since));
  if (filter.until) extraConditions.push(untilCondition(filter.until));
  extraConditions.push(...requiredTagConditions(filter.tags ?? []));

  // Delegates the entire query-assembly control flow to `runUnionSearch`
  // (search-union rework) — see its doc comment for the union match
  // predicate, ranking, and pagination contract. `sort`/`extraConditions`
  // are grafted onto that shared helper (agent-navigation slices U1/U2)
  // rather than reimplemented here: `runUnionSearch`'s `options.sort` swaps
  // the ORDER BY without touching the WHERE (the union match predicate
  // still filters under every sort), and `options.snippetFor` attaches a
  // query-focused `ts_headline` excerpt via `buildSnippetHeadline` — see
  // that function's doc comment for the fallback order (extractedText ->
  // description -> title) and the fixed headline options. `runUnionSearch`
  // now returns rows ALREADY shaped as `SearchResultRow` (extractedText
  // stripped, snippet + rank attached), so this returns its result directly.
  // A date-index walk can fill the first chronological page and stop at LIMIT; materializing
  // thousands of candidates first would force PostgreSQL to sort them all. A deeper page
  // (cursor) discards OFFSET rows, so it plans like relevance: the share probe, or a scan from
  // a selective tag.
  const shallowChronological = sort !== 'relevance' && page.cursor === undefined;
  const broadProbe =
    !shallowChronological &&
    !(query.trim() && (await hasSelectiveTagScope(requiredTagKeys(filter))));
  return runUnionSearch(whereLibrary(), tagSearchVector, query, tagScopeCondition, page, {
    indexedLibrary: true,
    broadProbe,
    extraConditions,
    sort,
    snippetFor: (tsQuery) => buildSnippetHeadline(tsQuery),
    ...(opts.ftsOnly !== undefined ? { ftsOnly: opts.ftsOnly } : {}),
  });
}

/**
 * `countLinks` input: the SAME mechanical filters `list`/`search` accept
 * (`source`/`tags`/`tag`/`since`/`until`), plus an OPTIONAL `query` — when
 * given, counts are scoped to links matching that full-text query (the exact
 * same `search_vector`/`tagSearchVector` OR-match `search()` uses), turning
 * this into the "facets for a search" mode; omitted, it counts across ALL
 * live links matching the mechanical filters alone (facets for `list`). No
 * `status` filter: counts are always over LIVE links, matching `list`'s
 * default live scope.
 */
export type CountFilter = {
  query?: string;
  tag?: string;
  tags?: string[];
  source?: string;
  since?: string;
  until?: string;
};

export type LinkCounts = {
  total: number;
  bySource: Record<string, number>;
  topTags: { tag: string; count: number }[];
};

/** Cap on `topTags` rows returned by `countLinks` — a facet list, not a full tag browse. */
const TOP_TAGS_LIMIT = 20;

async function countSource(query: string, tsQuery: SQL, tagKeys: string[], dates: SQL[]) {
  // When the date index already narrows the library to a few rows, testing their text is
  // cheaper than probing text candidates across the whole library.
  if (dates.length) {
    const more = await db
      .select({ one: sql`1` })
      .from(links)
      .where(whereLibrary(...dates))
      .limit(1)
      .offset(CANDIDATE_PROBE_FLOOR);
    if (!more.length) return links;
  }
  return librarySearchSource(query, tsQuery, undefined, {
    broadProbe: !(await hasSelectiveTagScope(tagKeys)),
  });
}

/**
 * Mechanical count/facets over live links (agent-navigation slice U1): a
 * total, a per-`source_kind` breakdown, and the top `topTags` tags — the
 * SAME filters `list`/`search` apply (source/tags/since/until, plus an
 * optional full-text `query`), returning aggregate counts instead of rows.
 * No AI, no ranking decisions.
 *
 * One statement gives both aggregates the same snapshot. With filters, both read the same
 * matching ids and source kinds. With no filters, PostgreSQL can use the covering index
 * for each aggregate. The bySource counts sum to the total.
 */
export async function countLinks(filter: CountFilter = {}): Promise<LinkCounts> {
  const tsQuery = filter.query ? sql`websearch_to_tsquery('english', ${filter.query})` : undefined;
  const textMatchCondition = tsQuery
    ? sql`(${links.searchVector} @@ ${tsQuery} OR ${tagSearchVector} @@ ${tsQuery})`
    : undefined;

  const tagKeys = requiredTagKeys(filter);
  const dates: SQL[] = [];
  if (filter.since) dates.push(sinceCondition(filter.since));
  if (filter.until) dates.push(untilCondition(filter.until));
  const source =
    tsQuery && filter.query ? await countSource(filter.query, tsQuery, tagKeys, dates) : links;
  const conditions = [...dates];
  if (textMatchCondition) conditions.push(textMatchCondition);
  if (filter.source) conditions.push(eq(links.sourceKind, filter.source));
  // A tag can be renamed or reassigned after the plan probe. Read the actual memberships and
  // names in the same statement as the counts.
  conditions.push(...requiredTagConditions(tagKeys));

  const filtered = db
    .select({ id: links.id, sourceKind: links.sourceKind })
    .from(source)
    .where(whereLibrary(...conditions));
  // `filtered` is read twice, so PostgreSQL materializes it once. The aggregate orders are pinned
  // (source name; count, then tag name in the column's collation) so they match whatever plan runs.
  // link_tags_link_id_tag_id_pk and the joined primary keys prevent duplicate links per tag.
  const { rows } = await db.execute<{
    by_source: Record<string, number>;
    top_tags: { tag: string; count: number }[];
  }>(sql`
    with filtered as ${conditions.length ? sql`materialized` : sql`not materialized`} (${filtered}),
    tag_counts as (
      select ${tags.name} as name, counts.n
      from (
        select ${linkTags.tagId} as tag_id, count(*) as n
        from filtered inner join ${linkTags} on ${linkTags.linkId} = filtered.id
        group by ${linkTags.tagId}
      ) counts
      inner join ${tags} on ${tags.id} = counts.tag_id
      order by counts.n desc, ${tags.name} asc
      limit ${TOP_TAGS_LIMIT}
    )
    select
      (select coalesce(json_object_agg(s.source_kind, s.n order by s.source_kind), '{}'::json)
        from (select source_kind, count(*) as n from filtered group by source_kind) as s) as by_source,
      (select coalesce(json_agg(json_build_object('tag', c.name, 'count', c.n)
          order by c.n desc, c.name asc), '[]'::json)
        from tag_counts as c) as top_tags
  `);
  const bySource = rows[0]?.by_source ?? {};
  return {
    // source_kind is NOT NULL, so the groups cover every matched link.
    total: Object.values(bySource).reduce((sum, count) => sum + count, 0),
    bySource,
    topTags: rows[0]?.top_tags ?? [],
  };
}

export type EditLinkInput = {
  title?: string;
  description?: string;
  notes?: string;
};

/**
 * Update editable metadata on a live link. `updated_at` advances via the
 * schema's `$onUpdate`. Both branches return a bare `Link` (no `tags`) —
 * the no-op branch (empty patch) deliberately uses the un-hydrated
 * `getRawById`, not `getById` (which returns `LinkWithTags`), so the
 * declared `Promise<Link | null>` return shape is consistent regardless of
 * which branch runs.
 */
export async function editLink(id: string, input: EditLinkInput): Promise<Link | null> {
  await assertLibraryWrite(id);
  const patch: Partial<Pick<Link, 'title' | 'titleSource' | 'description' | 'notes'>> = {};
  if (input.title !== undefined) {
    const title = input.title.trim() ? input.title : null;
    patch.title = title;
    // An edited title is the owner's, so enrichment never replaces it. A blank one is no title.
    patch.titleSource = title === null ? 'page' : 'user';
  }
  if (input.description !== undefined) patch.description = input.description;
  if (input.notes !== undefined) patch.notes = input.notes;
  if (Object.keys(patch).length === 0) {
    return getRawById(id);
  }
  const [updated] = await db
    .update(links)
    .set(patch)
    .where(whereLibrary(eq(links.id, id)))
    .returning();
  return updated ?? null;
}

/**
 * Internal: attach one tag on the given executor (creating the tag row if
 * new), keyed on the case-insensitive `normalized_key`. `AI` and `ai` resolve
 * to the same row: the FIRST-entered casing wins as the stored display
 * `name` — a later `addTagWith(..., 'ai')` when `AI` already exists reuses
 * the existing row untouched, it does not overwrite `name`.
 */
async function addTagWith(
  exec: Executor,
  linkId: string,
  tagName: string,
  retry = true,
): Promise<void> {
  const name = tagName.trim();
  if (!name) return;
  const normalizedKey = normalizeTagKey(name);

  // Insert the tag if new; otherwise fetch the existing row. onConflictDoNothing
  // avoids the write/lock of a no-op self-update on a hot shared tag, and never
  // clobbers an existing row's display `name` with a differently-cased dupe.
  const [insertedTag] = await exec
    .insert(tags)
    .values({ name, normalizedKey })
    .onConflictDoNothing({ target: tags.normalizedKey })
    .returning();
  const tagId =
    insertedTag?.id ??
    (
      await exec
        .select({ id: tags.id })
        .from(tags)
        .where(eq(tags.normalizedKey, normalizedKey))
        .limit(1)
        .for('share')
    )[0]?.id;
  if (!tagId) {
    if (!retry) throw new Error(`addTag: could not resolve tag "${name}"`);
    await addTagWith(exec, linkId, name, false);
    return;
  }
  await exec.insert(linkTags).values({ linkId, tagId }).onConflictDoNothing();
}

/**
 * Attach `tagName` to `linkId`, creating the tag row if it doesn't exist yet
 * (keyed case-insensitively on `normalized_key`). Idempotent.
 *
 * The transaction keeps the resolved tag locked until the association exists,
 * so a concurrent rename/merge moves that association before deleting the tag.
 */
export async function addTag(linkId: string, tagName: string): Promise<void> {
  await assertLibraryWrite(linkId);
  await db.transaction((tx) => addTagWith(tx, linkId, tagName));
}

/**
 * Unlink `tagName` from `linkId`, matched case-insensitively via
 * `normalized_key` (`remove_tag('ai')` removes an `AI` tag). The tag row
 * itself is never deleted (may be used elsewhere).
 */
export async function removeTag(linkId: string, tagName: string): Promise<void> {
  await assertLibraryWrite(linkId);
  const name = tagName.trim();
  if (!name) return;
  const normalizedKey = normalizeTagKey(name);
  const [tag] = await db.select().from(tags).where(eq(tags.normalizedKey, normalizedKey)).limit(1);
  if (!tag) return;
  await db.delete(linkTags).where(and(eq(linkTags.linkId, linkId), eq(linkTags.tagId, tag.id)));
}

/** A dead address may only trash a library link that holds nothing to read or keep. */
function nothingToLose(): SQL {
  return sql`(${links.feedId} is null
    and coalesce(${links.extractedText}, '') = ''
    and coalesce(${links.notes}, '') = ''
    and ${links.readerSource} is distinct from 'extension'
    and not exists (select 1 from ${highlights} where ${highlights.linkId} = ${links.id})
    and not exists (select 1 from ${pageSnapshots} where ${pageSnapshots.linkId} = ${links.id}))`;
}

/** Soft-delete: move a live link to trash by setting `deleted_at`. */
export async function softDelete(
  id: string,
  feedId?: string | null,
  automatic = false,
): Promise<Link | null> {
  if (!feedId) await assertLibraryWrite(id);
  const [updated] = await db
    .update(links)
    .set({ deletedAt: new Date() })
    .where(
      and(
        feedId ? whereFeed(feedId, eq(links.id, id)) : whereLibrary(eq(links.id, id)),
        automatic ? nothingToLose() : undefined,
      ),
    )
    .returning();
  return updated ?? null;
}

export type RestoreResult =
  | { status: 'restored'; link: Link }
  | { status: 'merged'; link: Link }
  | { status: 'not_found' };

/**
 * Restore a trashed link, clearing `deleted_at`.
 *
 * Collision policy (U2 review): while `id` sat in trash, a fresh live row may
 * have been saved for the same `canonical_url`. Restoring would then collide on
 * the partial-unique index. We MERGE the trashed row's notes+tags into the live
 * row (same policy as re-save) rather than refusing — the live row is the
 * correct target. Only notes+tags fold; the live row keeps its own metadata.
 * The trashed row is left in trash (data now duplicated into the live row) and
 * reaped by U5 purge.
 *
 * Returns a discriminated result so a raw `23505` never reaches the caller.
 * The whole merge branch runs in one transaction (atomic), with a bounded
 * retry so a concurrent softDelete of the colliding row doesn't leak a 23505.
 */
export async function restore(id: string): Promise<RestoreResult> {
  await assertLibraryWrite(id);
  for (let attempt = 0; attempt < 3; attempt++) {
    const [trashedRow] = await db
      .select()
      .from(links)
      .where(whereTrashedLibrary(eq(links.id, id)))
      .limit(1);
    if (!trashedRow) return { status: 'not_found' };

    try {
      const [restored] = await db
        .update(links)
        .set({ deletedAt: null })
        .where(whereTrashedLibrary(eq(links.id, id)))
        .returning();
      if (!restored) {
        // Someone else restored/changed it between our read and update; retry.
        continue;
      }
      return { status: 'restored', link: restored };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;

      const merged = await db.transaction(async (tx): Promise<Link | null> => {
        const [liveCollision] = await tx
          .select()
          .from(links)
          .where(whereLibrary(whereCanonicalUrl(trashedRow.canonicalUrl)))
          .limit(1)
          .for('update');
        // Collider was trashed by a concurrent op before we looked it up — the
        // slot is now free; fall out to retry the plain restore.
        if (!liveCollision) return null;

        // The trashed row's OWN stored source_data is already a validated
        // payload (core only ever writes validated data). Re-parse it (a
        // hand-edited/pre-migration row degrades to the safe `link` floor
        // rather than throwing) and carry it as the merge's explicit,
        // complete sourceData — NOT a synthesized bare `{ kind }` stub, which
        // would (a) throw eagerly for any enriched non-`link` sourceKind
        // (hacker_news/github/youtube all require fields — the whole point of
        // this fix) and (b) if it didn't throw, downgrade the live row to an
        // invalid stub. Passing the real payload as `mergeInput.sourceData`
        // makes `mergeIntoExisting` treat it as the authoritative kind, so
        // the live collision row correctly inherits the trashed row's real
        // enriched stats.
        const trashedSourceData = safeParseSourceData(trashedRow.sourceData);
        const mergeInput: CreateLinkInput = {
          url: trashedRow.url,
          sourceKind: trashedSourceData.kind,
          sourceData: trashedSourceData,
          // Carry the trashed row's own origin into the merge so a collision
          // during restore can't silently drop `agent` provenance (the
          // agent-sticky rule in `mergedOrigin` needs to see it as the
          // "incoming" side here, same as a fresh capture would).
          origin: trashedRow.addedBy,
        };
        if (trashedRow.notes) mergeInput.notes = trashedRow.notes;
        const mergedRow = await mergeIntoExisting(
          tx,
          liveCollision,
          mergeInput,
          trashedSourceData,
          trashedSourceData.kind,
        );

        const trashedTagRows = await tx
          .select({ name: tags.name })
          .from(linkTags)
          .innerJoin(tags, eq(tags.id, linkTags.tagId))
          .where(eq(linkTags.linkId, trashedRow.id));
        if (trashedTagRows.length > 0) {
          await attachTags(
            tx,
            mergedRow.id,
            trashedTagRows.map((row) => row.name),
          );
        }
        await mergeReadingPosition(tx, trashedRow.id, mergedRow.id);
        await moveHighlights(tx, trashedRow.id, mergedRow.id);
        await moveReaderPrefs(tx, trashedRow.id, mergedRow.id);
        const [finalMerged] = await tx.select().from(links).where(eq(links.id, mergedRow.id));
        return finalMerged ?? mergedRow;
      });

      if (merged) return { status: 'merged', link: merged };
      // liveCollision vanished; loop to retry the plain restore.
    }
  }
  // Exhausted retries under sustained contention; report not_found rather than
  // throwing a raw driver error (extremely unlikely for a single-user store).
  return { status: 'not_found' };
}

/** Capture into one feed, using the same canonicalizer and enrichment transaction as Home. */
export async function createFeedPost(
  input: FeedEntry & { feedId: string },
  executor?: Tx,
): Promise<Link | null> {
  const write = async (tx: Tx) => {
    // A publisher id marks the fragment as naming a separate entry of one page.
    const { canonical, ok } = canonicalize(input.url, { keepFragment: Boolean(input.id) });
    if (!ok) return null;
    const [inserted] = await tx
      .insert(links)
      .values({
        feedId: input.feedId,
        url: input.url,
        canonicalUrl: canonical,
        title: input.title,
        titleSource: 'page',
        publishedAt: input.publishedAt,
        sourceKind: input.media ? 'feed_media' : detectSource(input.url).kind,
        sourceData: input.media ? parseFeedMediaSourceData(input.media) : { kind: 'link' },
        source: 'feed',
        addedBy: 'user',
      })
      .onConflictDoNothing()
      .returning();
    if (inserted) {
      await enqueueEnrichment(tx, inserted.id, { trigger: 'capture', previousStatus: 'enriching' });
      return inserted;
    }
    const [existing] = await tx
      .select()
      .from(links)
      .where(whereFeed(input.feedId, whereCanonicalUrl(canonical)));
    return existing ?? null;
  };
  return executor ? write(executor) : db.transaction(write);
}
