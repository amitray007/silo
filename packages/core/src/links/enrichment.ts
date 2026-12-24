import { db, links } from '@silo/db';
import { and, eq, gte, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { FULL_TEXT_THRESHOLD, READER_VERSION } from '../capture.js';
import { type EnrichTrigger, enqueueEnrichment } from './enqueue.js';
import type { Link } from './links.js';

import { type SourceData, sourceDataSchema } from './source-data.js';
import { stripNuls } from './strip-nuls.js';

/**
 * Terminal capture-status values an enrichment result can land on (plan
 * R10/HTD). `enriching` is the transient pre-enrichment state set by
 * `createLink` — it is never a valid *result* of enrichment, only its start.
 */
const enrichmentStatus = z.enum(['full', 'partial', 'bare']);

export const ENRICH_FIELDS = ['title', 'metadata', 'source', 'reader'] as const;
export const ENRICH_FIELD_DESCRIPTIONS = {
  title:
    'Writes title and title_source. X uses AI with stored post text (source API if missing), with no page fetch or Reader; AI off writes nothing. Other links fetch page metadata.',
  metadata:
    'Writes title, description, image and site name; a title or description you edited stays. Fetches page metadata; for X, the source API supplies description, image and site name (no title); skips Reader.',
  source:
    'Writes source_data (for X, also the full text from the post). Calls only the source API; skips page fetch, Reader and AI title.',
  reader:
    'Writes full text and Reader view (for X, the stored post text, not the page). Fetches and extracts the page and may render it in Chrome; skips source API and AI title.',
} as const satisfies Record<(typeof ENRICH_FIELDS)[number], string>;

// Zod enums have one description slot; JSON Schema choices carry each field's description.
export const enrichFieldSchema = z.enum(ENRICH_FIELDS).meta({
  oneOf: ENRICH_FIELDS.map((field) => ({
    const: field,
    description: ENRICH_FIELD_DESCRIPTIONS[field],
  })),
});
export type EnrichField = z.infer<typeof enrichFieldSchema>;
export type EnrichOptions = { fields?: readonly EnrichField[] };

/**
 * The enrichment result shape written back by `recordEnrichment`.
 *
 * Deliberately defined here in `@silo/core`, NOT imported from `@silo/worker`
 * (plan U4 note): `core` may not depend on the worker adapter (architecture
 * rule — only adapters depend on core, never the reverse). This mirrors the
 * shape of U3's `ExtractResult`; the worker (U5) maps its own extraction type
 * onto this schema at the call site.
 *
 * Bounds are generous ceilings, not tight limits — the point is NOT to reject
 * pathological input, it's to guarantee `recordEnrichment` can never throw on
 * field size. `recordEnrichment` CLAMPS (truncates) every string field to
 * these exact maxes BEFORE `.parse()`, so `.parse()` can never fail with a
 * `too_big` ZodError. This was a real production incident: the TypeScript
 * docs page (`typescriptlang.org/docs/handbook/intro.html`) ships an `og:image`
 * that is a 3698-char base64 `data:` URI, which blew through the old
 * `imageUrl` max(2000). The resulting ZodError failed the `enrich-link`
 * pg-boss job, which retried 3x and dead-lettered — stranding the link at
 * `capture_status='enriching'` forever, because a periodic sweep-retry can't
 * fix a *deterministic* throw; it just re-runs the same failure. Truncation is
 * the only real "no field can ever fail on size" guarantee: a fixed cap alone
 * can always be exceeded by a large enough input. `text` (mapped to the
 * `extracted_text` column) gets a much larger ceiling since full article
 * bodies are expected there.
 */

/**
 * Per-field ceilings — the single source of truth for both the schema maxes
 * and the pre-parse clamp in `recordEnrichment`. Both read these same consts,
 * so the two can never drift apart (the guarantee is "clamp first, so parse
 * can never throw on size" — it only holds while clamp value === schema max).
 */
export const FIELD_MAX = {
  title: 5_000,
  description: 20_000,
  imageUrl: 65_536,
  siteName: 2_000,
  text: 5_000_000,
} as const;

/**
 * Max enrichment attempts before a link is given up on (plan R2/R4, U3).
 * `recordEnrichment` increments `enrich_attempts` on every recorded full attempt;
 * once a link hits this cap without reaching `full`, `sweep-enriching`
 * (`findStrandedEnriching`) stops re-kicking it and the worker settles it via
 * `settleGiveUp` instead of retrying forever.
 */
export const ENRICH_ATTEMPT_CAP = 10;

export const enrichmentResultSchema = z.object({
  title: z.string().max(FIELD_MAX.title).optional(),
  /**
   * Who wrote `title`: `'page'` (default, the page's own title) or `'ai'` (a
   * title from the optional AI layer). `'user'` is never a valid result: only
   * the owner's edit sets it. Ownership rules: see `recordEnrichment`.
   */
  titleSource: z.enum(['page', 'ai']).optional(),
  description: z.string().max(FIELD_MAX.description).optional(),
  imageUrl: z.string().max(FIELD_MAX.imageUrl).optional(),
  siteName: z.string().max(FIELD_MAX.siteName).optional(),
  text: z.string().max(FIELD_MAX.text).optional(),
  status: enrichmentStatus,
  /**
   * The per-source enricher's result (HN points/comments, GitHub repo stats,
   * YouTube channel+thumbnail — source-data/rich-previews slice, plan 012).
   * Validated against the full `sourceDataSchema` union — a caller can only
   * ever write a complete, valid payload for whichever `kind` it names, never
   * a partial/malformed one. Optional: an enricher that fails/degrades (bad
   * status, timeout, rate-limit, parse error) omits this entirely, and the
   * COALESCE write below leaves the link's existing `source_data` untouched
   * — a failed source enrichment must never wipe out a prior good capture,
   * same don't-clobber policy as every other field here.
   */
  sourceData: sourceDataSchema.optional(),
});

export type EnrichmentResult = z.infer<typeof enrichmentResultSchema>;

type EnrichmentRun = { startedSeq: number; startedFields: readonly string[] | null };

function enrichmentCompletion(run: EnrichmentRun | undefined) {
  return {
    completedRequest: run ? sql`${links.enrichRequestSeq} = ${run.startedSeq}` : sql`true`,
    fullAttempt: run ? sql`${run.startedFields === null}` : sql`${links.enrichFields} is null`,
  };
}

/**
 * Truncate a string to `max` chars (or pass through undefined). This makes the
 * enrichment write TOTAL: a pathological over-limit field (e.g. TS docs' 3698-char
 * base64 data: URI og:image, or a multi-MB "description") is truncated to a generous
 * ceiling rather than throwing a ZodError — which would fail the enrich-link job and
 * strand the link at `enriching` forever (the sweep-enriching retry can't recover a
 * DETERMINISTIC throw, it just re-runs it). Truncation is the only real "no field can
 * ever fail on size" guarantee; a fixed cap alone can always be exceeded.
 */
function clampToMax(value: string | undefined, max: number): string | undefined {
  if (value === undefined || value.length <= max) return value;
  const sliced = value.slice(0, max);
  // `slice` cuts by UTF-16 code unit, not code point — it can land exactly
  // between a surrogate pair's two halves, leaving a lone high surrogate
  // (0xD800-0xDBFF) as the final code unit. node-postgres then writes that
  // as U+FFFD (replacement character) rather than storing the mangled half.
  // One code unit of budget is a fair price for never storing a broken final
  // character.
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return sliced.slice(0, -1);
  }
  return sliced;
}

/**
 * recordReader writes matching text atomically. A later transient capture miss
 * must not replace that text while its current Reader is retained.
 */
function nextExtractedText(text: string | undefined) {
  return sql`case when ${links.readerVersion} = ${READER_VERSION} and ${links.contentHtml} is not null
    then ${links.extractedText} else coalesce(${text ?? null}, ${links.extractedText}) end`;
}

/**
 * Record an enrichment result onto a LIVE link: updates title/description/
 * imageUrl/siteName/extractedText + captureStatus, going through the
 * any-live predicate (`deleted_at IS NULL`) across library and feed posts,
 * so the write cannot touch or resurrect a trashed link (plan R11/R12).
 *
 * Don't-clobber: a field the result omits (`undefined`) keeps the link's
 * existing stored value, same policy as `mergeIntoExisting` in `links.ts` —
 * a `partial`/`bare` result (thin or failed capture) must never wipe out
 * previously-captured good metadata. `sourceData` follows the same policy:
 * omitted means keep whatever is already stored (typically the `{kind:'link'}`
 * floor `createLink` set, or a richer payload from a previous successful
 * enrichment pass).
 *
 * When `sourceData` IS present, `source_kind` is written alongside it in the
 * SAME statement so the two never observably disagree once this call
 * completes — the one place `resolveSource` (links.ts) documents as a
 * transient exception (an auto-detected-but-not-yet-enriched link) is closed
 * here, by the enricher's successful write.
 *
 * Input is validated with Zod at the boundary before any write is attempted —
 * but every string field is first CLAMPED to its ceiling (see `FIELD_MAX` /
 * `clampToMax` above), so an over-limit field is truncated rather than
 * rejected: this write is total, no field size can ever throw.
 * Returns the updated `Link`, or `null` if `linkId` doesn't exist or is
 * trashed.
 */
export async function recordEnrichment(
  linkId: string,
  captured: EnrichmentResult,
  run?: EnrichmentRun,
): Promise<Link | null> {
  const result = stripNuls(captured);
  // Clamp every string field to its ceiling BEFORE validating, so an
  // over-limit value (e.g. TS docs' base64 data: URI og:image) is truncated
  // rather than throwing a ZodError and stranding the link at `enriching`.
  //
  // `imageUrl` is the one exception: it's DROPPED, not truncated, when over
  // ceiling (result carries no `imageUrl` key at all, so the write's COALESCE
  // falls through to the link's existing stored value). A truncated URL or
  // data: URI is never a usable value — slicing base64 mid-stream stores a
  // permanently corrupt image string, while dropping keeps whatever good
  // value the row already has. In-ceiling data: URIs are still stored
  // verbatim (deliberate — silo's privacy rule forbids third-party image
  // proxies, and a self-contained data: URI may become servable once the
  // preview path learns the data: scheme).
  //
  // Conditional spreads (rather than direct assignment) are required here,
  // not just style: the repo builds with `exactOptionalPropertyTypes`, so an
  // optional field's type is `string`, never `string | undefined` — writing
  // `title: clampToMax(...)` directly would type-error whenever clampToMax's
  // return includes `undefined`. Omitting the key entirely is the only way to
  // express "not present" under that setting.
  //
  // `imageUrl` is destructured off separately so the base spread below can
  // never carry the original, unclamped value through — it's only added back
  // when in-bounds (see the drop-over-ceiling note above).
  const { imageUrl, ...resultWithoutImageUrl } = result;
  const clamped: EnrichmentResult = {
    ...resultWithoutImageUrl,
    ...(result.title !== undefined ? { title: clampToMax(result.title, FIELD_MAX.title) } : {}),
    ...(result.description !== undefined
      ? { description: clampToMax(result.description, FIELD_MAX.description) }
      : {}),
    ...(imageUrl !== undefined && imageUrl.length <= FIELD_MAX.imageUrl ? { imageUrl } : {}),
    ...(result.siteName !== undefined
      ? { siteName: clampToMax(result.siteName, FIELD_MAX.siteName) }
      : {}),
    ...(result.text !== undefined ? { text: clampToMax(result.text, FIELD_MAX.text) } : {}),
  };
  const parsed = enrichmentResultSchema.parse(clamped);
  const incomingTitle = parsed.title ?? null;
  const incomingTitleSource = parsed.titleSource ?? 'page';
  const sourceDataJson = parsed.sourceData ? JSON.stringify(parsed.sourceData) : null;
  // Legacy callers consume the current request; workers consume only the one they read.
  const { completedRequest, fullAttempt } = enrichmentCompletion(run);

  // Single atomic UPDATE with the don't-clobber fallback expressed as
  // `COALESCE(newValue, column)` in SQL — the fallback reads each column's
  // LIVE value at write time, not a value from an earlier SELECT. This is
  // deliberately NOT a read-modify-write: a separate select-then-update opens a
  // lost-update window (a concurrent editLink between the read and write would
  // be clobbered by the stale read). COALESCE-in-one-statement removes that
  // window entirely and never rewrites an untouched column with a stale value
  // (each column coalesces to its own current value when the result omits it).
  // The any-live predicate on the single statement guarantees a trashed link is
  // never touched, let alone revived (no `deleted_at` is written).
  const [updated] = await db
    .update(links)
    .set({
      // Title ownership (AI titles slice), decided in SQL against the row's LIVE
      // `title_source` so an edit that lands while enrichment runs still wins:
      //   - 'user'  -> never replaced, by page or AI title.
      //   - 'ai'    -> replaced only by another AI title; a page title is ignored.
      //   - 'page'  -> replaced by a page title (coalesce, as before) or an AI title.
      // `title_source` flips to 'ai' only when an AI title is actually written.
      title: sql`case
        when ${links.titleSource} = 'user' or ${incomingTitle}::text is null then ${links.title}
        when ${links.titleSource} = 'ai' and ${incomingTitleSource}::title_source <> 'ai' then ${links.title}
        else ${incomingTitle}::text end`,
      titleSource: sql`case
        when ${links.titleSource} <> 'user' and ${incomingTitle}::text is not null and ${incomingTitleSource}::title_source = 'ai'
        then 'ai'::title_source else ${links.titleSource} end`,
      // Read from the live row, like the title, so an edit made during the run wins.
      description: sql`case when ${links.descriptionSource} = 'user' then ${links.description}
        else coalesce(${parsed.description ?? null}, ${links.description}) end`,
      imageUrl: sql`coalesce(${parsed.imageUrl ?? null}, ${links.imageUrl})`,
      siteName: sql`coalesce(${parsed.siteName ?? null}, ${links.siteName})`,
      extractedText: nextExtractedText(parsed.text),
      // A newer request keeps its fields and floor until its successor records.
      captureStatus: sql`case when not (${completedRequest}) then 'enriching'::capture_status
        when ${links.readerSource} = 'extension' and length(coalesce(${links.extractedText}, '')) >= ${FULL_TEXT_THRESHOLD} then 'full'::capture_status
        when ${links.enrichFloorStatus} = 'full' then 'full'::capture_status else ${parsed.status}::capture_status end`,
      enrichFloorStatus: sql`case when ${completedRequest} then null
        when ${links.captureStatus} = 'full' or ${links.enrichFloorStatus} = 'full' or ${parsed.status}::capture_status = 'full' then 'full'::capture_status
        else ${links.enrichFloorStatus} end`,
      enrichFields: sql`case when ${completedRequest} then null else ${links.enrichFields} end`,
      sourceKind: sql`coalesce(${parsed.sourceData?.kind ?? null}, ${links.sourceKind})`,
      sourceData: sql`coalesce(${sourceDataJson}::jsonb, ${links.sourceData})`,
      // Full attempts count toward ENRICH_ATTEMPT_CAP, success or
      // not — this is the only write path a real enrichment attempt goes
      // through, so incrementing here (rather than at the worker call site)
      // can't be bypassed or double-counted by a caller.
      enrichAttempts: sql`case when ${fullAttempt} then ${links.enrichAttempts} + 1 else ${links.enrichAttempts} end`,
    })
    .where(and(sql`${links.deletedAt} is null`, eq(links.id, linkId)))
    .returning();

  return updated ?? null;
}

/**
 * Write only a live link's per-source data, for a source fetch that runs apart
 * from a capture. `text` is the full text that comes from that data (an X
 * post). Status, title and attempt counters stay as they are.
 */
export async function recordSourceData(
  linkId: string,
  captured: SourceData,
  text?: string,
): Promise<void> {
  const sourceData = sourceDataSchema.parse(stripNuls(captured));
  await db
    .update(links)
    .set({
      sourceData,
      sourceKind: sourceData.kind,
      extractedText: nextExtractedText(clampToMax(text && stripNuls(text), FIELD_MAX.text)),
    })
    .where(and(sql`${links.deletedAt} is null`, eq(links.id, linkId)));
}

/** Capture statuses a retry is valid from. `partial`/`bare` are the plan's
 * state-machine retry sources (R12). `enriching` is ALSO included as a recovery
 * path: a link created in a process with no enqueuer registered (a script, a
 * mis-wired API process, a worker that never started) is stranded at
 * `enriching` with no job ever enqueued — allowing a retry to re-kick it is the
 * only core-level way back into the queue. `full` is terminal and excluded, so
 * a good capture is never needlessly downgraded by a re-fetch. */
const RETRYABLE_STATUSES = ['partial', 'bare', 'enriching'] as const;

/**
 * Reset a LIVE, retryable link back to `enriching` for the SWEEP's re-kick
 * (`trigger: 'sweep'`; owner-started runs use `requestEnrich` below) of a
 * `partial`/`bare` capture — or to re-kick a link stranded at `enriching`
 * (plan R12). Core resets the status and calls the registered enqueuer in the same
 * transaction, so a successful retry cannot strand a link without a job.
 * The worker/queue implementation remains behind the core enqueue port.
 *
 * Excludes `full` (terminal) so a good capture can't be downgraded by a
 * re-fetch. The any-live predicate spans library and feed posts and excludes trash.
 * Returns `null` if `linkId` doesn't exist, is trashed, or is already `full`.
 *
 * Counts as one more attempt, so a run that never records still reaches
 * `ENRICH_ATTEMPT_CAP`.
 */
export async function requestRetry(linkId: string): Promise<Link | null> {
  return resetToEnriching(linkId, 'sweep', RETRYABLE_STATUSES);
}

/**
 * Re-run enrichment on a LIVE link at the owner's request: the web Enrich item
 * and MCP `retry_capture`. Unlike `requestRetry` (the sweep's re-kick) it
 * accepts every status, `full` included, so the owner can re-run a complete
 * link (and ask the AI layer for a title again). It resets the status to
 * `enriching` and resets `enrich_attempts` for a full run, and enqueues
 * `{ trigger: 'manual', previousStatus }` in the same transaction.
 *
 * It also stores the status it replaces in `enrich_floor_status`, unless the
 * link is already `enriching`: a second click while a run is open keeps the
 * first run's floor. `recordEnrichment` records `full` when the floor is `full`
 * and clears it, so a `full` link never drops below `full` (the worker also
 * keeps the old data and does not trash the link on a 404). Returns `null` if
 * `linkId` doesn't exist or is trashed.
 */
export async function requestEnrich(
  linkId: string,
  options: EnrichOptions = {},
): Promise<Link | null> {
  return resetToEnriching(linkId, 'manual', undefined, options);
}

/**
 * Shared body of `requestRetry` and `requestEnrich`: read the live status
 * (row-locked, so the payload's `previousStatus` is the status this call
 * replaces), reset to `enriching`, and enqueue in the same transaction. An
 * owner's full run gets a fresh attempt budget; a sweep spends one attempt.
 * `allowed` limits which statuses may be reset.
 */
async function resetToEnriching(
  linkId: string,
  trigger: EnrichTrigger,
  allowed?: ReadonlyArray<Link['captureStatus']>,
  options: EnrichOptions = {},
): Promise<Link | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        captureStatus: links.captureStatus,
        floor: links.enrichFloorStatus,
        fields: links.enrichFields,
        attempts: links.enrichAttempts,
      })
      .from(links)
      .where(and(sql`${links.deletedAt} is null`, eq(links.id, linkId)))
      .for('update');
    if (!current || (allowed && !allowed.includes(current.captureStatus))) return null;
    const fields = mergeEnrichFields(current, options.fields);
    const ownerAttempts = fields === null ? 0 : current.attempts;
    const [updated] = await tx
      .update(links)
      .set({
        captureStatus: 'enriching',
        enrichFields: fields,
        enrichRequestSeq: sql`${links.enrichRequestSeq} + 1`,
        enrichAttempts: trigger === 'sweep' ? current.attempts + 1 : ownerAttempts,
        enrichFloorStatus:
          current.captureStatus === 'enriching' ? current.floor : current.captureStatus,
      })
      .where(eq(links.id, linkId))
      .returning();
    if (!updated) return null;
    await enqueueEnrichment(tx, linkId, { trigger, previousStatus: current.captureStatus });
    return updated;
  });
}

/** A pending full run wins over every narrower request, including capture jobs. */
function mergeEnrichFields(
  current: { captureStatus: Link['captureStatus']; fields: string[] | null },
  fields: EnrichOptions['fields'],
): string[] | null {
  const requested = fields ? [...new Set(fields)] : null;
  if (current.captureStatus !== 'enriching') return requested;
  if (current.fields === null || requested === null) return null;
  return [...new Set([...current.fields, ...requested])];
}

/**
 * `url`'s hostname with a leading `www.` stripped, or `undefined` if `url`
 * doesn't parse. Deliberately duplicated here (not imported) from the
 * worker's `hostnameOf` (`packages/worker/src/extract/extract.ts`) — the
 * architecture rule (`docs/rules/architecture.md`) is one-directional, only
 * adapters may depend on `@silo/core`, never the reverse, so core cannot
 * import from `@silo/worker`. The two implementations must be kept in sync
 * by hand; this one is intentionally tiny (a single `new URL(...).hostname`
 * + regex) so drift risk is low.
 */
function domainOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

/**
 * Give up gracefully on a link that hit `ENRICH_ATTEMPT_CAP` without ever
 * reaching `full` (plan R5, U3): settles it as a usable `bare` link rather
 * than leaving it to be re-kicked forever. `bare` is a real terminal status,
 * not a new enum value — "silence means complete" (docs/design/tokens.md)
 * applies here too, a settled link carries no error chrome.
 *
 * Don't-clobber, same policy as `recordEnrichment`: `title`/`siteName` are
 * only filled when currently EMPTY (`coalesce`) — an existing value (even a
 * thin one from a prior partial enrichment) is never overwritten. The floor
 * values are the link's own full `url` for `title`, and its www-stripped
 * hostname for `siteName` — always derivable, so this can never fail to
 * produce a usable row.
 *
 * Reads `url` in a live SELECT first, then writes in one live-scoped UPDATE —
 * a plain two-step read-then-write, not a single self-referential SQL
 * expression, because the domain-of-url computation isn't reasonably
 * expressible in SQL and doesn't need to be: this settles a link exactly
 * once, at end-of-life, so the small TOCTOU window (a concurrent edit
 * between the SELECT and UPDATE) is not the same lost-update hazard
 * `recordEnrichment` guards against on its hot, repeatable write path. The
 * final UPDATE still excludes deleted rows across library and feed posts, so
 * a link trashed in that window is
 * simply not touched (returns `null`), never resurrected.
 *
 * Returns the updated `Link`, or `null` if `linkId` doesn't exist or is
 * (already, or concurrently) trashed.
 */
export async function settleGiveUp(linkId: string): Promise<Link | null> {
  const [row] = await db
    .select({ url: links.url })
    .from(links)
    .where(and(sql`${links.deletedAt} is null`, eq(links.id, linkId)))
    .limit(1);
  if (!row) return null;

  const domain = domainOf(row.url);

  const [updated] = await db
    .update(links)
    .set({
      captureStatus: sql`coalesce(${links.enrichFloorStatus}, 'bare'::capture_status)`,
      enrichFloorStatus: null,
      title: sql`coalesce(${links.title}, ${row.url})`,
      siteName: sql`coalesce(${links.siteName}, ${domain ?? null})`,
    })
    // Below the cap, `enriching` is a new run from an Enrich click that landed
    // after the attempt was recorded, so it must not be settled.
    .where(
      and(
        sql`${links.deletedAt} is null`,
        eq(links.id, linkId),
        or(ne(links.captureStatus, 'enriching'), gte(links.enrichAttempts, ENRICH_ATTEMPT_CAP)),
      ),
    )
    .returning();

  return updated ?? null;
}
