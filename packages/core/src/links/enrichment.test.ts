import { postgresReachable } from '@silo/db/test-support/disposable-database';
import { sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setupPgHarness } from '../test-support/pg-harness.js';
import type * as EnrichmentOps from './enrichment.js';
import type * as LinksOps from './links.js';

/**
 * Integration tests against a real Postgres (see docs/rules/testing.md): the
 * live-scope guard (trashed links must never be touched/resurrected) and the
 * don't-clobber merge on partial results are database-level behaviors mocks
 * can't prove.
 *
 * See `../test-support/pg-harness.ts` for why the module(s) under test are
 * loaded via a dynamic `import()` inside the harness's `beforeAll`.
 */
const describeIfPg = postgresReachable() ? describe : describe.skip;

describeIfPg('enrichment operations (integration)', () => {
  const harness = setupPgHarness('silo_core_enrichment_test', async () => ({
    links: await import('./links.js'),
    enrichment: await import('./enrichment.js'),
  }));
  let linksOps: typeof LinksOps;
  let enrichmentOps: typeof EnrichmentOps;
  let rawDb: ReturnType<typeof drizzle>;

  beforeEach(() => {
    linksOps = harness.mod().links;
    enrichmentOps = harness.mod().enrichment;
    rawDb = harness.rawDb();
  });

  async function isTrashed(id: string): Promise<boolean> {
    const rows = await rawDb.execute<{ deleted_at: string | null }>(
      sql`select deleted_at from links where id = ${id}`,
    );
    return rows.rows[0]?.deleted_at != null;
  }

  describe('recordEnrichment — happy path', () => {
    it('sets all fields + captureStatus=full; getById reflects it; updated_at advances', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-happy',
        sourceKind: 'link',
      });
      expect(created.captureStatus).toBe('enriching');

      // Ensure a measurable clock tick between created_at and updated_at.
      await new Promise((resolve) => setTimeout(resolve, 10));

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        title: 'A Rich Article',
        description: 'A rich description',
        imageUrl: 'https://example.com/img.png',
        siteName: 'Example Site',
        text: 'Lots of readable full text content here.',
        status: 'full',
      });

      expect(updated).not.toBeNull();
      expect(updated?.title).toBe('A Rich Article');
      expect(updated?.description).toBe('A rich description');
      expect(updated?.imageUrl).toBe('https://example.com/img.png');
      expect(updated?.siteName).toBe('Example Site');
      expect(updated?.extractedText).toBe('Lots of readable full text content here.');
      expect(updated?.captureStatus).toBe('full');
      expect(updated?.updatedAt.getTime()).toBeGreaterThan(updated?.createdAt.getTime() ?? 0);

      const fetched = await linksOps.getById(created.id);
      expect(fetched?.title).toBe('A Rich Article');
      expect(fetched?.captureStatus).toBe('full');
    });
  });

  describe('recordEnrichment — partial (dont-clobber)', () => {
    it('keeps prior metadata where the new result omits a field', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-partial',
        title: 'Original Title',
        description: 'Original description',
        sourceKind: 'link',
      });

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        // title/description omitted — must NOT clobber the existing values.
        siteName: 'New Site Name',
        status: 'partial',
      });

      expect(updated).not.toBeNull();
      expect(updated?.title).toBe('Original Title');
      expect(updated?.description).toBe('Original description');
      expect(updated?.siteName).toBe('New Site Name');
      expect(updated?.captureStatus).toBe('partial');
    });
  });

  describe('recordEnrichment — bare', () => {
    it('sets status without wiping existing metadata', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-bare',
        title: 'Kept Title',
        description: 'Kept description',
        sourceKind: 'link',
      });

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'bare',
      });

      expect(updated).not.toBeNull();
      expect(updated?.title).toBe('Kept Title');
      expect(updated?.description).toBe('Kept description');
      expect(updated?.captureStatus).toBe('bare');
    });
  });

  describe('recordEnrichment — trashed no-op', () => {
    it('returns null and does not change/resurrect a trashed link', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-trashed',
        title: 'Pre-trash Title',
        sourceKind: 'link',
      });
      await linksOps.softDelete(created.id);
      expect(await isTrashed(created.id)).toBe(true);

      const result = await enrichmentOps.recordEnrichment(created.id, {
        title: 'Should Not Apply',
        status: 'full',
      });

      expect(result).toBeNull();
      // Still trashed, and untouched.
      expect(await isTrashed(created.id)).toBe(true);
      const rows = await rawDb.execute<{ title: string | null; capture_status: string }>(
        sql`select title, capture_status from links where id = ${created.id}`,
      );
      expect(rows.rows[0]?.title).toBe('Pre-trash Title');
      expect(rows.rows[0]?.capture_status).toBe('enriching');
    });
  });

  describe('recordEnrichment — invalid input', () => {
    it('rejects a bad status enum before write', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-bad-status',
        sourceKind: 'link',
      });

      await expect(
        enrichmentOps.recordEnrichment(created.id, {
          status: 'done' as never,
        }),
      ).rejects.toThrow();

      const fetched = await linksOps.getById(created.id);
      expect(fetched?.captureStatus).toBe('enriching');
    });

    it('rejects a title that exceeds even the clamp ceiling — impossible via recordEnrichment, proven directly against the schema', () => {
      // recordEnrichment clamps every string field to its ceiling BEFORE
      // parsing (see enrichment.ts), so no caller can ever trigger a
      // too_big ZodError through the public function — that's the whole
      // point of this fix. This asserts the schema's own max is still
      // enforced when called directly (bypassing the clamp), so the ceiling
      // itself isn't silently regressed to "no limit".
      expect(() =>
        enrichmentOps.enrichmentResultSchema.parse({ title: 'x'.repeat(5_001), status: 'full' }),
      ).toThrow();
    });
  });

  describe('recordEnrichment — clamping (total write, no field size can throw)', () => {
    it('an oversized imageUrl (TS-docs data: URI repro) does not throw, and DROPS the field rather than storing a truncated/corrupt value', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://www.typescriptlang.org/docs/handbook/intro.html',
        sourceKind: 'link',
      });
      // Seed a prior good imageUrl first, so this proves drop-not-clobber —
      // not merely "ends up null", which truncation-to-empty could also do.
      await enrichmentOps.recordEnrichment(created.id, {
        status: 'partial',
        imageUrl: 'https://www.typescriptlang.org/prior-og-image.png',
      });

      const oversizedImageUrl = `data:image/png;base64,${'A'.repeat(FIELD_MAX.imageUrl + 4_464)}`;
      expect(oversizedImageUrl.length).toBeGreaterThan(FIELD_MAX.imageUrl);

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        title: 'TypeScript: Documentation',
        text: 'The TypeScript handbook.',
        imageUrl: oversizedImageUrl,
      });

      expect(updated).not.toBeNull();
      expect(updated?.captureStatus).toBe('full');
      expect(updated?.title).toBe('TypeScript: Documentation');
      // Dropped, not truncated: a sliced base64 data: URI would be a
      // permanently corrupt image string — worse than no image at all. The
      // prior stored value survives instead (COALESCE falls through because
      // the clamped write carries no imageUrl key at all).
      expect(updated?.imageUrl).toBe('https://www.typescriptlang.org/prior-og-image.png');

      const fetched = await linksOps.getById(created.id);
      expect(fetched?.captureStatus).toBe('full');
      expect(fetched?.imageUrl).toBe('https://www.typescriptlang.org/prior-og-image.png');
    });

    it('an oversized imageUrl with no prior value drops to null (not truncated)', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-oversized-image-no-prior',
        sourceKind: 'link',
      });

      const oversizedImageUrl = `data:image/png;base64,${'B'.repeat(FIELD_MAX.imageUrl + 1_000)}`;

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        imageUrl: oversizedImageUrl,
      });

      expect(updated).not.toBeNull();
      expect(updated?.captureStatus).toBe('full');
      expect(updated?.imageUrl).toBeNull();
    });

    it('oversized text is clamped to the ceiling, not rejected', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-oversized-text',
        sourceKind: 'link',
      });

      const oversizedText = 'a'.repeat(FIELD_MAX.text + 1);

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        text: oversizedText,
      });

      expect(updated).not.toBeNull();
      expect(updated?.captureStatus).toBe('full');
      expect(updated?.extractedText?.length).toBe(FIELD_MAX.text);
    });

    it('oversized description is clamped to the ceiling, not rejected', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-oversized-description',
        sourceKind: 'link',
      });

      const oversizedDescription = 'd'.repeat(FIELD_MAX.description + 1_000);

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        description: oversizedDescription,
      });

      expect(updated).not.toBeNull();
      expect(updated?.description?.length).toBe(FIELD_MAX.description);
    });

    it('oversized siteName is clamped to the ceiling, not rejected', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-oversized-sitename',
        sourceKind: 'link',
      });

      const oversizedSiteName = 's'.repeat(FIELD_MAX.siteName + 1_000);

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        siteName: oversizedSiteName,
      });

      expect(updated).not.toBeNull();
      expect(updated?.siteName?.length).toBe(FIELD_MAX.siteName);
    });

    it('oversized title is clamped to the ceiling, not rejected', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-oversized-title',
        sourceKind: 'link',
      });

      const oversizedTitle = 't'.repeat(FIELD_MAX.title + 1_000);

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        title: oversizedTitle,
      });

      expect(updated).not.toBeNull();
      expect(updated?.title?.length).toBe(FIELD_MAX.title);
    });

    it('a title of exactly the ceiling length passes through byte-for-byte unmodified (exact boundary)', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-title-exact-boundary',
        sourceKind: 'link',
      });

      const exactTitle = 't'.repeat(FIELD_MAX.title);

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        title: exactTitle,
      });

      expect(updated).not.toBeNull();
      // Equality (not just length) — proves the exact-boundary value isn't
      // touched by the clamp at all, not merely clamped to the same length.
      expect(updated?.title).toBe(exactTitle);
    });

    it('in-bounds values pass through unchanged (regression guard)', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-in-bounds',
        sourceKind: 'link',
      });

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        title: 'A Normal Title',
        description: 'A normal, short description.',
        imageUrl: 'https://example.com/og-image.png',
        siteName: 'Example Site',
        text: 'Some normal, in-bounds article text.',
      });

      expect(updated).not.toBeNull();
      expect(updated?.title).toBe('A Normal Title');
      expect(updated?.description).toBe('A normal, short description.');
      expect(updated?.imageUrl).toBe('https://example.com/og-image.png');
      expect(updated?.siteName).toBe('Example Site');
      expect(updated?.extractedText).toBe('Some normal, in-bounds article text.');
      expect(updated?.captureStatus).toBe('full');
    });

    it('a data: URI within the ceiling is preserved verbatim, not dropped', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-inline-image',
        sourceKind: 'link',
      });

      const shortDataUri =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      expect(shortDataUri.length).toBeLessThanOrEqual(FIELD_MAX.imageUrl);

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        imageUrl: shortDataUri,
      });

      expect(updated).not.toBeNull();
      expect(updated?.imageUrl).toBe(shortDataUri);

      const fetched = await linksOps.getById(created.id);
      expect(fetched?.imageUrl).toBe(shortDataUri);
    });

    it('a surrogate pair straddling the clamp boundary is dropped whole, never split into a lone high surrogate', async () => {
      const { FIELD_MAX } = enrichmentOps;
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-surrogate-boundary',
        sourceKind: 'link',
      });

      // FIELD_MAX.text - 1 ASCII chars, then one astral emoji (2 UTF-16 code
      // units) — the emoji's surrogate pair straddles exactly the clamp
      // boundary (its high surrogate would land at index FIELD_MAX.text - 1,
      // the exact last slot `slice(0, FIELD_MAX.text)` keeps).
      const text = `${'a'.repeat(FIELD_MAX.text - 1)}\u{1F600}`;

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        text,
      });

      expect(updated).not.toBeNull();
      expect(updated?.captureStatus).toBe('full');
      const stored = updated?.extractedText ?? '';
      // Never ends on a lone high surrogate (0xD800-0xDBFF) — that would
      // otherwise round-trip through node-postgres as U+FFFD.
      expect(/[\uD800-\uDBFF]$/.test(stored)).toBe(false);
      // The whole surrogate pair was dropped (one code unit under budget),
      // not just its trailing half — length is FIELD_MAX.text - 1, all ASCII.
      expect(stored.length).toBe(FIELD_MAX.text - 1);
      expect(stored).toBe('a'.repeat(FIELD_MAX.text - 1));
    });
  });

  describe('recordEnrichment — tsvector bound (search_vector must never overflow Postgres 1MB limit)', () => {
    it('a ~2M-char, high-lexeme extracted_text writes clean and search_vector is non-null', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-tsvector-bound',
        sourceKind: 'link',
      });

      // High-lexeme-density text: ~200,000 UNIQUE tokens (not a repeated
      // single char, which Postgres's tsvector collapses to ~1 lexeme and
      // wouldn't stress serialization at all). This is the pathological case
      // the schema's `left(...)` bounds guard against — see the doc comment
      // on `searchVector` in packages/db/src/schema/links.ts and migration
      // 0006_gorgeous_makkari.sql: WITHOUT those bounds, this same write
      // throws "string is too long for tsvector" (verified manually by
      // temporarily reverting the schema's left() wrapping and re-running
      // this test — it failed with that exact error; restored after).
      const text = Array.from({ length: 200_000 }, (_, i) => `lex${i}`).join(' ');
      expect(text.length).toBeGreaterThan(1_000_000);

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        text,
      });

      expect(updated).not.toBeNull();
      expect(updated?.captureStatus).toBe('full');

      const rows = await rawDb.execute<{ search_vector: string | null }>(
        sql`select search_vector from links where id = ${created.id}`,
      );
      expect(rows.rows[0]?.search_vector).not.toBeNull();
    });
  });

  describe('recordEnrichment — sourceData', () => {
    it('writes a valid hacker_news sourceData payload and syncs sourceKind', async () => {
      const created = await linksOps.createLink({
        url: 'https://news.ycombinator.com/item?id=555',
        sourceKind: 'link',
      });
      // createLink auto-detects the sourceKind for enricher routing but keeps
      // sourceData at the safe `link` floor until enrichment runs.
      expect(created.sourceKind).toBe('hacker_news');
      expect(created.sourceData).toEqual({ kind: 'link' });

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        sourceData: { kind: 'hacker_news', points: 250, comments: 84, author: 'pg' },
      });

      expect(updated).not.toBeNull();
      expect(updated?.sourceKind).toBe('hacker_news');
      expect(updated?.sourceData).toEqual({
        kind: 'hacker_news',
        points: 250,
        comments: 84,
        author: 'pg',
      });

      const fetched = await linksOps.getById(created.id);
      expect(fetched?.sourceData).toEqual({
        kind: 'hacker_news',
        points: 250,
        comments: 84,
        author: 'pg',
      });
    });

    it('writes a valid github sourceData payload', async () => {
      const created = await linksOps.createLink({
        url: 'https://github.com/vercel/next.js',
        sourceKind: 'link',
      });
      expect(created.sourceKind).toBe('github');

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        sourceData: {
          kind: 'github',
          stars: 120000,
          forks: 26000,
          issues: 3000,
          description: 'The React Framework',
          language: 'JavaScript',
        },
      });

      expect(updated?.sourceData).toMatchObject({ kind: 'github', stars: 120000 });
    });

    it('writes a valid youtube sourceData payload', async () => {
      const created = await linksOps.createLink({
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        sourceKind: 'link',
      });
      expect(created.sourceKind).toBe('youtube');

      const updated = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        sourceData: {
          kind: 'youtube',
          channel: 'Rick Astley',
          thumbnailUrl: 'https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        },
      });

      expect(updated?.sourceData).toMatchObject({ kind: 'youtube', channel: 'Rick Astley' });
    });

    it('omitting sourceData (a degraded/best-effort enrichment) keeps the existing payload (dont-clobber)', async () => {
      const created = await linksOps.createLink({
        url: 'https://news.ycombinator.com/item?id=556',
        sourceKind: 'hacker_news',
        sourceData: { kind: 'hacker_news', points: 10, comments: 2, author: 'someone' },
      });

      // A subsequent enrichment pass that DIDN'T successfully run the source
      // enricher (e.g. HN Firebase rate-limited) omits sourceData entirely —
      // the prior good payload must survive untouched.
      const updated = await enrichmentOps.recordEnrichment(created.id, { status: 'full' });

      expect(updated?.sourceKind).toBe('hacker_news');
      expect(updated?.sourceData).toEqual({
        kind: 'hacker_news',
        points: 10,
        comments: 2,
        author: 'someone',
      });
    });

    it('rejects an invalid sourceData shape before any write', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-bad-source-data',
        sourceKind: 'link',
      });

      await expect(
        enrichmentOps.recordEnrichment(created.id, {
          status: 'full',
          sourceData: { kind: 'hacker_news', points: 1 } as never,
        }),
      ).rejects.toThrow();

      const fetched = await linksOps.getById(created.id);
      expect(fetched?.sourceData).toEqual({ kind: 'link' });
      expect(fetched?.captureStatus).toBe('enriching');
    });

    it('does not write sourceData/sourceKind on a trashed link', async () => {
      const created = await linksOps.createLink({
        url: 'https://news.ycombinator.com/item?id=557',
        sourceKind: 'link',
      });
      await linksOps.softDelete(created.id);

      const result = await enrichmentOps.recordEnrichment(created.id, {
        status: 'full',
        sourceData: { kind: 'hacker_news', points: 1, comments: 1, author: 'x' },
      });

      expect(result).toBeNull();
      const rows = await rawDb.execute<{ source_kind: string; source_data: unknown }>(
        sql`select source_kind, source_data from links where id = ${created.id}`,
      );
      expect(rows.rows[0]?.source_kind).toBe('hacker_news');
      expect(rows.rows[0]?.source_data).toEqual({ kind: 'link' });
    });
  });

  describe('recordEnrichment — nonexistent', () => {
    it('returns null for a random uuid', async () => {
      const result = await enrichmentOps.recordEnrichment('00000000-0000-0000-0000-000000000000', {
        status: 'full',
      });
      expect(result).toBeNull();
    });
  });

  describe('requestRetry', () => {
    it('enqueues a retry in the same transaction and rolls back if enqueue fails', async () => {
      const core = await import('@silo/core');
      const link = await linksOps.createLink({
        url: 'https://retry-enqueue.test',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(link.id, { status: 'partial' });
      const enqueue = vi.fn(async () => {});
      core.setEnrichmentEnqueuer(enqueue);
      try {
        expect((await enrichmentOps.requestRetry(link.id))?.captureStatus).toBe('enriching');
        expect(enqueue).toHaveBeenCalledWith(expect.anything(), link.id, {
          trigger: 'sweep',
          previousStatus: 'partial',
        });
        await enrichmentOps.recordEnrichment(link.id, { status: 'partial' });
        enqueue.mockRejectedValueOnce(new Error('queue down'));
        await expect(enrichmentOps.requestRetry(link.id)).rejects.toThrow('queue down');
        expect((await linksOps.getById(link.id))?.captureStatus).toBe('partial');
      } finally {
        core.resetEnrichmentEnqueuer();
      }
    });

    it('sets a partial link back to enriching and returns the link', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/retry-partial',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(created.id, { status: 'partial' });

      const retried = await enrichmentOps.requestRetry(created.id);

      expect(retried).not.toBeNull();
      expect(retried?.captureStatus).toBe('enriching');
      const fetched = await linksOps.getById(created.id);
      expect(fetched?.captureStatus).toBe('enriching');
    });

    it('sets a bare link back to enriching and returns the link', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/retry-bare',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(created.id, { status: 'bare' });

      const retried = await enrichmentOps.requestRetry(created.id);

      expect(retried).not.toBeNull();
      expect(retried?.captureStatus).toBe('enriching');
    });

    it('returns null for a trashed link and does not resurrect it', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/retry-trashed',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(created.id, { status: 'bare' });
      await linksOps.softDelete(created.id);
      expect(await isTrashed(created.id)).toBe(true);

      const result = await enrichmentOps.requestRetry(created.id);

      expect(result).toBeNull();
      expect(await isTrashed(created.id)).toBe(true);
      const rows = await rawDb.execute<{ capture_status: string }>(
        sql`select capture_status from links where id = ${created.id}`,
      );
      expect(rows.rows[0]?.capture_status).toBe('bare');
    });

    it('returns null for a random uuid', async () => {
      const result = await enrichmentOps.requestRetry('00000000-0000-0000-0000-000000000000');
      expect(result).toBeNull();
    });

    it('is a no-op (null) on a full link — a good capture is not downgraded', async () => {
      const link = await linksOps.createLink({
        url: 'https://ex.com/retry-full',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(link.id, { status: 'full' });
      const result = await enrichmentOps.requestRetry(link.id);
      expect(result).toBeNull();
      // Status stays full — the retry did not touch it.
      expect((await linksOps.getById(link.id))?.captureStatus).toBe('full');
    });

    it('re-kicks a link stranded at enriching (recovery for a no-worker create)', async () => {
      const link = await linksOps.createLink({
        url: 'https://ex.com/retry-enr',
        sourceKind: 'link',
      });
      // Freshly created links start `enriching`. If no worker ever enqueued the
      // job (no-op enqueuer), the link is stranded there — requestRetry is the
      // recovery path back into the queue, so it returns the link (not null).
      const result = await enrichmentOps.requestRetry(link.id);
      expect(result).not.toBeNull();
      expect(result?.captureStatus).toBe('enriching');
    });
  });

  describe('requestEnrich', () => {
    async function seedEnriched(path: string, status: 'full' | 'partial' | 'bare') {
      const link = await linksOps.createLink({ url: `https://ex.com/${path}`, sourceKind: 'link' });
      await enrichmentOps.recordEnrichment(link.id, { title: 'T', status });
      return link.id;
    }

    it('resets a full link to enriching, resets attempts, and enqueues manual with previousStatus full', async () => {
      const core = await import('@silo/core');
      const id = await seedEnriched('enrich-full', 'full');
      const enqueue = vi.fn(async () => {});
      core.setEnrichmentEnqueuer(enqueue);
      try {
        const result = await enrichmentOps.requestEnrich(id);
        expect(result?.captureStatus).toBe('enriching');
        expect(result?.enrichAttempts).toBe(0);
        expect(enqueue).toHaveBeenCalledWith(expect.anything(), id, {
          trigger: 'manual',
          previousStatus: 'full',
        });
      } finally {
        core.resetEnrichmentEnqueuer();
      }
    });

    it('accepts partial, bare and enriching, passing each as previousStatus', async () => {
      const core = await import('@silo/core');
      const enqueue = vi.fn(async () => {});
      core.setEnrichmentEnqueuer(enqueue);
      try {
        for (const status of ['partial', 'bare'] as const) {
          const id = await seedEnriched(`enrich-${status}`, status);
          expect((await enrichmentOps.requestEnrich(id))?.captureStatus).toBe('enriching');
          expect(enqueue).toHaveBeenLastCalledWith(expect.anything(), id, {
            trigger: 'manual',
            previousStatus: status,
          });
        }
        const stuck = await linksOps.createLink({
          url: 'https://ex.com/enrich-stuck',
          sourceKind: 'link',
        });
        expect((await enrichmentOps.requestEnrich(stuck.id))?.captureStatus).toBe('enriching');
        expect(enqueue).toHaveBeenLastCalledWith(expect.anything(), stuck.id, {
          trigger: 'manual',
          previousStatus: 'enriching',
        });
      } finally {
        core.resetEnrichmentEnqueuer();
      }
    });

    it('returns null for a trashed or unknown link and enqueues nothing', async () => {
      const core = await import('@silo/core');
      const id = await seedEnriched('enrich-trashed', 'full');
      await linksOps.softDelete(id);
      const enqueue = vi.fn(async () => {});
      core.setEnrichmentEnqueuer(enqueue);
      try {
        expect(await enrichmentOps.requestEnrich(id)).toBeNull();
        expect(
          await enrichmentOps.requestEnrich('00000000-0000-0000-0000-000000000000'),
        ).toBeNull();
        expect(await isTrashed(id)).toBe(true);
        expect(enqueue).not.toHaveBeenCalled();
      } finally {
        core.resetEnrichmentEnqueuer();
      }
    });

    it('rolls the status back when the enqueue fails', async () => {
      const core = await import('@silo/core');
      const id = await seedEnriched('enrich-rollback', 'full');
      core.setEnrichmentEnqueuer(async () => {
        throw new Error('queue down');
      });
      try {
        await expect(enrichmentOps.requestEnrich(id)).rejects.toThrow('queue down');
        expect((await linksOps.getById(id))?.captureStatus).toBe('full');
      } finally {
        core.resetEnrichmentEnqueuer();
      }
    });

    it('requestRetry (the sweep) still skips a full link and enqueues nothing', async () => {
      const core = await import('@silo/core');
      const id = await seedEnriched('sweep-skips-full', 'full');
      const enqueue = vi.fn(async () => {});
      core.setEnrichmentEnqueuer(enqueue);
      try {
        expect(await enrichmentOps.requestRetry(id)).toBeNull();
        expect(enqueue).not.toHaveBeenCalled();
        expect((await linksOps.getById(id))?.captureStatus).toBe('full');
      } finally {
        core.resetEnrichmentEnqueuer();
      }
    });

    it('createLink enqueues trigger capture, for a new link and for a dedup merge', async () => {
      const core = await import('@silo/core');
      const enqueue = vi.fn(async () => {});
      core.setEnrichmentEnqueuer(enqueue);
      try {
        const link = await linksOps.createLink({
          url: 'https://ex.com/enq-capture',
          sourceKind: 'link',
        });
        expect(enqueue).toHaveBeenLastCalledWith(expect.anything(), link.id, {
          trigger: 'capture',
          previousStatus: 'enriching',
        });
        await enrichmentOps.recordEnrichment(link.id, { status: 'full' });
        await linksOps.createLink({ url: 'https://ex.com/enq-capture', sourceKind: 'link' });
        expect(enqueue).toHaveBeenLastCalledWith(expect.anything(), link.id, {
          trigger: 'capture',
          previousStatus: 'full',
        });
      } finally {
        core.resetEnrichmentEnqueuer();
      }
    });
  });

  describe('enrich floor (enrich_floor_status)', () => {
    async function floorOf(id: string) {
      const rows = await rawDb.execute<{
        capture_status: string;
        enrich_floor_status: string | null;
      }>(sql`select capture_status, enrich_floor_status from links where id = ${id}`);
      return rows.rows[0];
    }

    async function fullLink(path: string) {
      const link = await linksOps.createLink({ url: `https://ex.com/${path}`, sourceKind: 'link' });
      await enrichmentOps.recordEnrichment(link.id, { title: 'T', status: 'full' });
      return link.id;
    }

    it('requestEnrich stores the replaced status; a second click keeps the first floor', async () => {
      const id = await fullLink('floor-double');
      await enrichmentOps.requestEnrich(id);
      expect(await floorOf(id)).toEqual({
        capture_status: 'enriching',
        enrich_floor_status: 'full',
      });
      await enrichmentOps.requestEnrich(id);
      expect(await floorOf(id)).toEqual({
        capture_status: 'enriching',
        enrich_floor_status: 'full',
      });
    });

    it('recordEnrichment records full for a full floor and clears it', async () => {
      const id = await fullLink('floor-record');
      await enrichmentOps.requestEnrich(id);
      const result = await enrichmentOps.recordEnrichment(id, { status: 'partial' });
      expect(result?.captureStatus).toBe('full');
      expect(result?.enrichFloorStatus).toBeNull();
      // The next run has no floor: a thin result is recorded as is.
      const next = await enrichmentOps.recordEnrichment(id, { status: 'bare' });
      expect(next?.captureStatus).toBe('bare');
    });

    it('a partial floor does not hold the status', async () => {
      const link = await linksOps.createLink({
        url: 'https://ex.com/floor-partial',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(link.id, { status: 'partial' });
      await enrichmentOps.requestEnrich(link.id);
      expect(await floorOf(link.id)).toEqual({
        capture_status: 'enriching',
        enrich_floor_status: 'partial',
      });
      const result = await enrichmentOps.recordEnrichment(link.id, { status: 'bare' });
      expect(result?.captureStatus).toBe('bare');
      expect(result?.enrichFloorStatus).toBeNull();
    });

    it('keeps a full floor for the successor when a newer request is pending', async () => {
      const id = await fullLink('floor-resave');
      const [startedSeq] = (
        await rawDb.execute<{ enrich_request_seq: number }>(
          sql`select enrich_request_seq from links where id = ${id}`,
        )
      ).rows.map((row) => Number(row.enrich_request_seq));
      await rawDb.execute(
        sql`update links set enrich_request_seq = enrich_request_seq + 1 where id = ${id}`,
      );
      await enrichmentOps.recordEnrichment(
        id,
        { status: 'bare' },
        { startedSeq: startedSeq ?? 0, startedFields: null },
      );
      expect(await floorOf(id)).toEqual({
        capture_status: 'enriching',
        enrich_floor_status: 'full',
      });
      const settled = await enrichmentOps.recordEnrichment(id, { status: 'bare' });
      expect(settled?.captureStatus).toBe('full');
    });

    it('settleGiveUp clears the floor', async () => {
      const link = await linksOps.createLink({
        url: 'https://ex.com/floor-settle',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(link.id, { status: 'partial' });
      await rawDb.execute(
        sql`update links set enrich_floor_status = 'partial' where id = ${link.id}`,
      );
      await enrichmentOps.settleGiveUp(link.id);
      expect((await floorOf(link.id))?.enrich_floor_status).toBeNull();
    });
  });

  describe('settleGiveUp and a click that landed after the attempt', () => {
    it('does not overwrite a link that was reset to enriching', async () => {
      const link = await linksOps.createLink({
        url: 'https://ex.com/settle-click',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(link.id, { status: 'partial' });
      await enrichmentOps.requestEnrich(link.id);
      expect(await enrichmentOps.settleGiveUp(link.id)).toBeNull();
      expect((await linksOps.getById(link.id))?.captureStatus).toBe('enriching');
    });
  });

  describe('NUL characters', () => {
    it('are removed from every captured string before the write', async () => {
      const link = await linksOps.createLink({ url: 'https://ex.com/nul', sourceKind: 'link' });
      const updated = await enrichmentOps.recordEnrichment(link.id, {
        title: 'Ti\0tle',
        text: 'Bo\0dy',
        status: 'partial',
        sourceData: {
          kind: 'youtube',
          channel: 'Chan\0nel',
          keywords: ['a\0b'],
          thumbnailUrl: 'https://img.test/a.jpg',
        },
      });
      expect(updated).toMatchObject({
        title: 'Title',
        extractedText: 'Body',
        sourceData: { channel: 'Channel', keywords: ['ab'] },
      });
    });
  });

  describe('enrichJobSchema', () => {
    it('accepts a full payload', async () => {
      const { enrichJobSchema } = await import('./enqueue.js');
      expect(
        enrichJobSchema.parse({ linkId: 'a', trigger: 'manual', previousStatus: 'full' }),
      ).toEqual({ linkId: 'a', trigger: 'manual', previousStatus: 'full' });
    });

    it('treats a legacy or invalid payload as a sweep of an enriching link', async () => {
      const { enrichJobSchema } = await import('./enqueue.js');
      const safe = { linkId: 'a', trigger: 'sweep', previousStatus: 'enriching' };
      expect(enrichJobSchema.parse({ linkId: 'a' })).toEqual(safe);
      expect(enrichJobSchema.parse({ linkId: 'a', trigger: 'bogus', previousStatus: 7 })).toEqual(
        safe,
      );
    });

    it('rejects a payload with no linkId', async () => {
      const { enrichJobSchema } = await import('./enqueue.js');
      expect(enrichJobSchema.safeParse({ trigger: 'manual' }).success).toBe(false);
    });
  });

  describe('enrich_attempts — increment + reset', () => {
    it('recordEnrichment increments enrich_attempts by 1 each call (0 -> 1 -> 2)', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-attempts-increment',
        sourceKind: 'link',
      });
      expect(created.enrichAttempts).toBe(0);

      const once = await enrichmentOps.recordEnrichment(created.id, { status: 'partial' });
      expect(once?.enrichAttempts).toBe(1);

      const twice = await enrichmentOps.recordEnrichment(created.id, { status: 'partial' });
      expect(twice?.enrichAttempts).toBe(2);
    });

    it('requestRetry spends one attempt; requestEnrich resets the count', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/enrich-attempts-reset',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(created.id, { status: 'partial' });
      await enrichmentOps.recordEnrichment(created.id, { status: 'partial' });
      const beforeRetry = await linksOps.getById(created.id);
      expect(beforeRetry?.enrichAttempts).toBe(2);

      const retried = await enrichmentOps.requestRetry(created.id);

      expect(retried?.enrichAttempts).toBe(3);
      const fetched = await enrichmentOps.requestEnrich(created.id);
      expect(fetched?.enrichAttempts).toBe(0);
    });
  });

  describe('settleGiveUp', () => {
    it('settles a link with no title/siteName as bare, with url-as-title and domain-as-siteName', async () => {
      const created = await linksOps.createLink({
        url: 'https://www.example.com/settle-no-metadata',
        sourceKind: 'link',
      });
      expect(created.title).toBeNull();
      expect(created.siteName).toBeNull();

      await enrichmentOps.recordEnrichment(created.id, { status: 'partial' });
      const settled = await enrichmentOps.settleGiveUp(created.id);

      expect(settled).not.toBeNull();
      expect(settled?.captureStatus).toBe('bare');
      expect(settled?.title).toBe('https://www.example.com/settle-no-metadata');
      // www. stripped, matching the worker's own hostnameOf.
      expect(settled?.siteName).toBe('example.com');

      const fetched = await linksOps.getById(created.id);
      expect(fetched?.captureStatus).toBe('bare');
      expect(fetched?.title).toBe('https://www.example.com/settle-no-metadata');
      expect(fetched?.siteName).toBe('example.com');
    });

    it('does not clobber existing title/siteName — only fills in what is empty', async () => {
      const created = await linksOps.createLink({
        url: 'https://www.example.com/settle-existing-metadata',
        title: 'Existing Title',
        siteName: 'Existing Site',
        sourceKind: 'link',
      });

      await enrichmentOps.recordEnrichment(created.id, { status: 'partial' });
      const settled = await enrichmentOps.settleGiveUp(created.id);

      expect(settled).not.toBeNull();
      expect(settled?.captureStatus).toBe('bare');
      expect(settled?.title).toBe('Existing Title');
      expect(settled?.siteName).toBe('Existing Site');
    });

    it('returns null for a trashed link and does not touch it', async () => {
      const created = await linksOps.createLink({
        url: 'https://example.com/settle-trashed',
        sourceKind: 'link',
      });
      await linksOps.softDelete(created.id);
      expect(await isTrashed(created.id)).toBe(true);

      const result = await enrichmentOps.settleGiveUp(created.id);

      expect(result).toBeNull();
      expect(await isTrashed(created.id)).toBe(true);
      const rows = await rawDb.execute<{ capture_status: string }>(
        sql`select capture_status from links where id = ${created.id}`,
      );
      expect(rows.rows[0]?.capture_status).toBe('enriching');
    });

    it('returns null for a random uuid', async () => {
      const result = await enrichmentOps.settleGiveUp('00000000-0000-0000-0000-000000000000');
      expect(result).toBeNull();
    });
  });

  describe('title ownership (title_source)', () => {
    async function titleState(id: string) {
      const rows = await rawDb.execute<{ title: string | null; title_source: string }>(
        sql`select title, title_source from links where id = ${id}`,
      );
      return rows.rows[0];
    }

    async function newLink(path: string) {
      return linksOps.createLink({ url: `https://ex.com/${path}`, sourceKind: 'link' });
    }

    it('defaults to page and lets a page title land', async () => {
      const link = await newLink('ts-page');
      await enrichmentOps.recordEnrichment(link.id, { title: 'Page Title', status: 'full' });
      expect(await titleState(link.id)).toEqual({ title: 'Page Title', title_source: 'page' });
    });

    it('editLink with a title sets user; description and notes edits do not', async () => {
      const link = await newLink('ts-edit');
      await linksOps.editLink(link.id, { notes: 'a note', description: 'a desc' });
      expect((await titleState(link.id))?.title_source).toBe('page');
      await linksOps.editLink(link.id, { title: 'Mine' });
      expect(await titleState(link.id)).toEqual({ title: 'Mine', title_source: 'user' });
    });

    it('createLink with an explicit title is user; without one is page', async () => {
      const explicit = await linksOps.createLink({
        url: 'https://ex.com/ts-create-explicit',
        title: 'Imported',
        sourceKind: 'link',
      });
      expect(await titleState(explicit.id)).toEqual({ title: 'Imported', title_source: 'user' });
      const plain = await newLink('ts-create-plain');
      expect((await titleState(plain.id))?.title_source).toBe('page');
    });

    it('a dedup merge with an explicit title sets user; a merge without one keeps the source', async () => {
      const link = await newLink('ts-merge');
      await linksOps.createLink({ url: 'https://ex.com/ts-merge', sourceKind: 'link' });
      expect((await titleState(link.id))?.title_source).toBe('page');
      await linksOps.createLink({
        url: 'https://ex.com/ts-merge',
        title: 'Merged Title',
        sourceKind: 'link',
      });
      expect(await titleState(link.id)).toEqual({ title: 'Merged Title', title_source: 'user' });
      await linksOps.createLink({ url: 'https://ex.com/ts-merge', sourceKind: 'link' });
      expect(await titleState(link.id)).toEqual({ title: 'Merged Title', title_source: 'user' });
    });

    it('an edit made after enrichment started wins over the page title that lands next', async () => {
      const link = await newLink('ts-race');
      // The worker has fetched and holds a page title; the owner edits; the worker writes.
      await linksOps.editLink(link.id, { title: 'Edited During Enrichment' });
      const result = await enrichmentOps.recordEnrichment(link.id, {
        title: 'Late Page Title',
        description: 'later desc',
        status: 'full',
      });
      expect(result?.title).toBe('Edited During Enrichment');
      expect(result?.description).toBe('later desc');
      expect(result?.titleSource).toBe('user');
    });

    it('a retry keeps a user title and an AI title cannot replace it', async () => {
      const link = await newLink('ts-retry');
      await linksOps.editLink(link.id, { title: 'Mine' });
      await enrichmentOps.recordEnrichment(link.id, { title: 'Page', status: 'full' });
      await enrichmentOps.recordEnrichment(link.id, {
        title: 'AI Title',
        titleSource: 'ai',
        status: 'full',
      });
      expect(await titleState(link.id)).toEqual({ title: 'Mine', title_source: 'user' });
    });

    it('an AI title replaces a page title and sets ai', async () => {
      const link = await newLink('ts-ai');
      await enrichmentOps.recordEnrichment(link.id, { title: 'Page', status: 'full' });
      await enrichmentOps.recordEnrichment(link.id, {
        title: 'AI Title',
        titleSource: 'ai',
        status: 'full',
      });
      expect(await titleState(link.id)).toEqual({ title: 'AI Title', title_source: 'ai' });
    });

    it('a later page title does not replace an AI title; another AI title does', async () => {
      const link = await newLink('ts-ai-keep');
      await enrichmentOps.recordEnrichment(link.id, {
        title: 'AI One',
        titleSource: 'ai',
        status: 'full',
      });
      await enrichmentOps.recordEnrichment(link.id, { title: 'Page Again', status: 'full' });
      expect(await titleState(link.id)).toEqual({ title: 'AI One', title_source: 'ai' });
      await enrichmentOps.recordEnrichment(link.id, {
        title: 'AI Two',
        titleSource: 'ai',
        status: 'full',
      });
      expect(await titleState(link.id)).toEqual({ title: 'AI Two', title_source: 'ai' });
    });

    it('a result without a title keeps title and source, even with titleSource ai', async () => {
      const link = await newLink('ts-notitle');
      await enrichmentOps.recordEnrichment(link.id, {
        title: 'AI One',
        titleSource: 'ai',
        status: 'full',
      });
      await enrichmentOps.recordEnrichment(link.id, { titleSource: 'ai', status: 'partial' });
      await enrichmentOps.recordEnrichment(link.id, { status: 'partial' });
      expect(await titleState(link.id)).toEqual({ title: 'AI One', title_source: 'ai' });
      const blank = await newLink('ts-notitle-page');
      await enrichmentOps.recordEnrichment(blank.id, { titleSource: 'ai', status: 'partial' });
      expect(await titleState(blank.id)).toEqual({ title: null, title_source: 'page' });
    });

    it('settleGiveUp fills an empty title only and leaves the source alone', async () => {
      const link = await newLink('ts-settle');
      await enrichmentOps.recordEnrichment(link.id, { status: 'partial' });
      await enrichmentOps.settleGiveUp(link.id);
      expect((await titleState(link.id))?.title_source).toBe('page');
      const edited = await newLink('ts-settle-user');
      await linksOps.editLink(edited.id, { title: 'Mine' });
      await enrichmentOps.recordEnrichment(edited.id, { status: 'partial' });
      await enrichmentOps.settleGiveUp(edited.id);
      expect(await titleState(edited.id)).toEqual({ title: 'Mine', title_source: 'user' });
    });
  });

  describe('description ownership (description_source)', () => {
    const newLink = (slug: string) =>
      linksOps.createLink({ url: `https://ex.com/${slug}`, sourceKind: 'link' });
    const fromPage = { description: 'From the page', status: 'full' } as const;

    it('keeps an edited description through a full enrichment', async () => {
      const link = await newLink('ds-edit');
      await enrichmentOps.recordEnrichment(link.id, fromPage);
      await linksOps.editLink(link.id, { description: 'Mine' });
      const result = await enrichmentOps.recordEnrichment(link.id, fromPage);
      expect(result?.description).toBe('Mine');
    });

    it('keeps an edit that commits while a run is writing', async () => {
      const link = await newLink('ds-race');
      let run: Promise<unknown> | undefined;
      const { db, links } = await import('@silo/db');
      await db.transaction(async (tx) => {
        await tx
          .update(links)
          .set({ description: 'Mine', descriptionSource: 'user' })
          .where(sql`${links.id} = ${link.id}`);
        run = enrichmentOps.recordEnrichment(link.id, fromPage);
        // The run's UPDATE now waits on this row lock.
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      await run;
      expect((await linksOps.getById(link.id))?.description).toBe('Mine');
    });

    it('lets enrichment fill a cleared description again', async () => {
      const link = await newLink('ds-clear');
      await linksOps.editLink(link.id, { description: 'Mine' });
      const cleared = await linksOps.editLink(link.id, { description: '  ' });
      expect(cleared).toMatchObject({ description: null, descriptionSource: 'page' });
      const result = await enrichmentOps.recordEnrichment(link.id, fromPage);
      expect(result?.description).toBe('From the page');
    });

    it('keeps an edited description on re-save, even against page text', async () => {
      const link = await newLink('ds-resave');
      await linksOps.editLink(link.id, { description: 'Mine' });
      await newLink('ds-resave');
      const resaved = await linksOps.createLink({
        url: link.url,
        sourceKind: 'link',
        description: 'From the page',
        descriptionSource: 'page',
      });
      expect(resaved).toMatchObject({ description: 'Mine', descriptionSource: 'user' });
    });
  });

  describe('recordEnrichment — concurrent-edit safety (COALESCE, no lost update)', () => {
    it('does not clobber a field edited after enrichment started (coalesce reads live value)', async () => {
      const link = await linksOps.createLink({
        url: 'https://ex.com/coalesce',
        sourceKind: 'link',
      });
      await enrichmentOps.recordEnrichment(link.id, { title: 'Enriched Title', status: 'full' });
      // A user edits the title; then a later partial enrichment lands WITHOUT a
      // title. Because recordEnrichment is a single UPDATE with COALESCE reading
      // the LIVE column, the user's edit is preserved — not overwritten by a
      // value read before the edit.
      await linksOps.editLink(link.id, { title: 'User Edited Title' });
      const result = await enrichmentOps.recordEnrichment(link.id, {
        description: 'later desc',
        status: 'partial',
      });
      expect(result?.title).toBe('User Edited Title');
      expect(result?.description).toBe('later desc');
    });

    it('leaves a link trashed mid-flight untouched (update whereLive is load-bearing)', async () => {
      const link = await linksOps.createLink({ url: 'https://ex.com/mid', sourceKind: 'link' });
      // Trash it, then attempt to enrich — the single UPDATE's whereLive
      // predicate matches zero rows, so nothing is written and null is returned.
      await linksOps.softDelete(link.id);
      const result = await enrichmentOps.recordEnrichment(link.id, { title: 'X', status: 'full' });
      expect(result).toBeNull();
      const rows = await rawDb.execute<{ deleted_at: string | null; title: string | null }>(
        sql`select deleted_at, title from links where id = ${link.id}`,
      );
      expect(rows.rows[0]?.deleted_at).not.toBeNull();
      expect(rows.rows[0]?.title).toBeNull();
    });
  });
});
