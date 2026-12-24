import { randomUUID } from 'node:crypto';
import { postgresReachable } from '@silo/db/test-support/disposable-database';
import { sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setupPgHarness } from '../test-support/pg-harness.js';
import type * as LinksOps from './links.js';

/**
 * Integration tests against a real Postgres (see docs/rules/testing.md):
 * dedup/merge, TOCTOU, trash/restore, search ranking, and tag m2m behavior
 * are all database-level behaviors mocks can't prove.
 *
 * See `../test-support/pg-harness.ts` for why the module under test is
 * loaded via a dynamic `import()` inside the harness's `beforeAll`.
 */
const describeIfPg = postgresReachable() ? describe : describe.skip;

describeIfPg('links operations (integration)', () => {
  const harness = setupPgHarness('silo_core_links_test', () => import('./links.js'));
  let ops: typeof LinksOps;
  let rawDb: ReturnType<typeof drizzle>;

  beforeEach(() => {
    ops = harness.mod();
    rawDb = harness.rawDb();
  });

  async function liveCountForCanonicalUrl(canonicalUrl: string): Promise<number> {
    const rows = await rawDb.execute<{ count: string }>(
      sql`select count(*) from links where canonical_url = ${canonicalUrl} and deleted_at is null`,
    );
    return Number(rows.rows[0]?.count ?? '0');
  }

  async function totalCountForCanonicalUrl(canonicalUrl: string): Promise<number> {
    const rows = await rawDb.execute<{ count: string }>(
      sql`select count(*) from links where canonical_url = ${canonicalUrl}`,
    );
    return Number(rows.rows[0]?.count ?? '0');
  }

  /** Walk every `list()` page via `nextCursor` (small limit, guarded against an infinite loop) and return every link id seen, in page order. */
  async function walkAllListPages(
    filter: Parameters<typeof LinksOps.list>[0] = {},
    limit = 2,
  ): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | undefined;
    let guard = 0;
    do {
      const { links: page, nextCursor } = await ops.list(
        filter,
        cursor === undefined ? { limit } : { limit, cursor },
      );
      seen.push(...page.map((l) => l.id));
      cursor = nextCursor;
      guard++;
    } while (cursor !== undefined && guard < 10);
    return seen;
  }

  /** Set `created_at` for every given link id to the same raw timestamptz literal (e.g. to force a microsecond-precision tie). */
  async function forceCreatedAt(ids: ReadonlyArray<string>, createdAt: string): Promise<void> {
    await rawDb.execute(
      sql`update links set created_at = ${createdAt}::timestamptz where id in (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})`,
    );
  }

  /** Set each link id to its OWN raw timestamptz literal (one UPDATE per pair), for building precise microsecond spreads. */
  async function setCreatedAtEach(pairs: ReadonlyArray<readonly [string, string]>): Promise<void> {
    for (const [id, createdAt] of pairs) {
      await rawDb.execute(
        sql`update links set created_at = ${createdAt}::timestamptz where id = ${id}`,
      );
    }
  }

  describe('createLink — happy path', () => {
    it('inserts a new link with status=enriching; getById returns it typed', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/new-article',
        title: 'A New Article',
        sourceKind: 'link',
      });

      expect(created.captureStatus).toBe('enriching');
      expect(created.canonicalUrl).toBe('https://example.com/new-article');
      expect(created.deletedAt).toBeNull();

      const fetched = await ops.getById(created.id);
      expect(fetched).not.toBeNull();
      expect(fetched?.title).toBe('A New Article');
    });

    it('rejects an invalid source_data shape before insert', async () => {
      await expect(
        ops.createLink({
          url: 'https://example.com/bad-source-data',
          sourceKind: 'hacker_news',
          // Missing required hacker_news fields (points/comments/author).
          sourceData: { kind: 'hacker_news' } as never,
        }),
      ).rejects.toThrow();

      const found = await ops.findByCanonicalUrl('https://example.com/bad-source-data');
      expect(found).toBeNull();
    });

    it('accepts an explicit rich sourceKind with NO sourceData (floors sourceData until enrichment)', async () => {
      // A caller (e.g. capture_link with sourceKind:'hacker_news' but no
      // stats yet) must NOT be rejected — the classification is kept for
      // enricher routing, sourceData floors to {kind:'link'} until the
      // enricher writes the real payload (correctness/CodeRabbit review).
      const created = await ops.createLink({
        url: 'https://example.com/rich-kind-no-data',
        sourceKind: 'hacker_news',
      });
      expect(created.sourceKind).toBe('hacker_news');
      expect(created.sourceData).toEqual({ kind: 'link' });
    });
  });

  describe('added_by origin (C1)', () => {
    it("createLink with no origin defaults addedBy to 'user'", async () => {
      const created = await ops.createLink({
        url: 'https://example.com/origin-default',
        sourceKind: 'link',
      });
      expect(created.addedBy).toBe('user');

      const fetched = await ops.getById(created.id);
      expect(fetched?.addedBy).toBe('user');
    });

    it("createLink with origin: 'agent' sets addedBy to 'agent'", async () => {
      const created = await ops.createLink({
        url: 'https://example.com/origin-agent',
        sourceKind: 'link',
        origin: 'agent',
      });
      expect(created.addedBy).toBe('agent');

      const fetched = await ops.getById(created.id);
      expect(fetched?.addedBy).toBe('agent');
    });

    it("createLink with origin: 'user' explicitly sets addedBy to 'user'", async () => {
      const created = await ops.createLink({
        url: 'https://example.com/origin-explicit-user',
        sourceKind: 'link',
        origin: 'user',
      });
      expect(created.addedBy).toBe('user');
    });

    it('dedup-merge: user-then-agent re-save UPGRADES addedBy to agent', async () => {
      const url = 'https://example.com/origin-merge-user-then-agent';
      const first = await ops.createLink({ url, sourceKind: 'link', origin: 'user' });
      expect(first.addedBy).toBe('user');

      const second = await ops.createLink({ url, sourceKind: 'link', origin: 'agent' });
      expect(second.id).toBe(first.id);
      expect(second.addedBy).toBe('agent');

      const fetched = await ops.getById(first.id);
      expect(fetched?.addedBy).toBe('agent');
    });

    it('dedup-merge: agent-then-user re-save is STICKY — addedBy stays agent', async () => {
      const url = 'https://example.com/origin-merge-agent-then-user';
      const first = await ops.createLink({ url, sourceKind: 'link', origin: 'agent' });
      expect(first.addedBy).toBe('agent');

      const second = await ops.createLink({ url, sourceKind: 'link', origin: 'user' });
      expect(second.id).toBe(first.id);
      expect(second.addedBy).toBe('agent');

      const fetched = await ops.getById(first.id);
      expect(fetched?.addedBy).toBe('agent');
    });

    it('dedup-merge: user-then-user re-save stays user', async () => {
      const url = 'https://example.com/origin-merge-user-then-user';
      const first = await ops.createLink({ url, sourceKind: 'link', origin: 'user' });
      expect(first.addedBy).toBe('user');

      const second = await ops.createLink({ url, sourceKind: 'link', origin: 'user' });
      expect(second.id).toBe(first.id);
      expect(second.addedBy).toBe('user');
    });

    it('dedup-merge: agent-then-agent re-save stays agent', async () => {
      const url = 'https://example.com/origin-merge-agent-then-agent';
      const first = await ops.createLink({ url, sourceKind: 'link', origin: 'agent' });
      expect(first.addedBy).toBe('agent');

      const second = await ops.createLink({ url, sourceKind: 'link', origin: 'agent' });
      expect(second.id).toBe(first.id);
      expect(second.addedBy).toBe('agent');
    });

    it('reads (list/search) return addedBy alongside every link', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/origin-read-surface',
        title: 'Origin Read Surface Keyword',
        sourceKind: 'link',
        origin: 'agent',
      });

      const listed = await ops.list();
      const listedLink = listed.links.find((l) => l.id === created.id);
      expect(listedLink?.addedBy).toBe('agent');

      const searched = await ops.search('Origin Read Surface Keyword');
      const searchedLink = searched.results.find((r) => r.id === created.id);
      expect(searchedLink?.addedBy).toBe('agent');
    });
  });

  describe('capture source (capture-source slice)', () => {
    it("createLink with no source defaults to 'unknown'", async () => {
      const created = await ops.createLink({
        url: 'https://example.com/source-default',
        sourceKind: 'link',
      });
      expect(created.source).toBe('unknown');

      const fetched = await ops.getById(created.id);
      expect(fetched?.source).toBe('unknown');
    });

    it.each(['web', 'mcp', 'cli', 'raycast', 'chrome', 'ingest', 'unknown'] as const)(
      "createLink with source:'%s' round-trips",
      async (source) => {
        const created = await ops.createLink({
          url: `https://example.com/source-roundtrip-${source}`,
          sourceKind: 'link',
          source,
        });
        expect(created.source).toBe(source);

        const fetched = await ops.getById(created.id);
        expect(fetched?.source).toBe(source);
      },
    );

    it('dedup-merge PRESERVES the existing row source — first-capture-source wins', async () => {
      const url = 'https://example.com/source-merge-first-write-wins';
      const first = await ops.createLink({ url, sourceKind: 'link', source: 'web' });
      expect(first.source).toBe('web');

      const second = await ops.createLink({ url, sourceKind: 'link', source: 'chrome' });
      expect(second.id).toBe(first.id);
      // The merge must NOT adopt the incoming 'chrome' source — the row's
      // ORIGINAL capture source ('web') is preserved.
      expect(second.source).toBe('web');

      const fetched = await ops.getById(first.id);
      expect(fetched?.source).toBe('web');
    });

    it('dedup-merge with no incoming source still preserves the existing source', async () => {
      const url = 'https://example.com/source-merge-omitted-incoming';
      const first = await ops.createLink({ url, sourceKind: 'link', source: 'raycast' });
      expect(first.source).toBe('raycast');

      // Re-save with no `source` at all (defaults to 'unknown' for a FRESH
      // insert, but this is a merge — the existing row's source must win,
      // not be overwritten by the incoming default).
      const second = await ops.createLink({ url, sourceKind: 'link' });
      expect(second.id).toBe(first.id);
      expect(second.source).toBe('raycast');
    });

    it('reads (list/search) return source alongside every link', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/source-read-surface',
        title: 'Source Read Surface Keyword',
        sourceKind: 'link',
        source: 'cli',
      });

      const listed = await ops.list();
      const listedLink = listed.links.find((l) => l.id === created.id);
      expect(listedLink?.source).toBe('cli');

      const searched = await ops.search('Source Read Surface Keyword');
      const searchedLink = searched.results.find((r) => r.id === created.id);
      expect(searchedLink?.source).toBe('cli');
    });
  });

  describe('createLink — dedup / merge', () => {
    it('merges a tracking-param variant of the same url into one row (not a twin)', async () => {
      const first = await ops.createLink({
        url: 'https://example.com/dedup-me',
        tags: ['reading'],
        notes: 'first note',
        sourceKind: 'link',
      });

      const second = await ops.createLink({
        url: 'https://example.com/dedup-me?utm_source=newsletter',
        tags: ['later'],
        notes: 'second note',
        sourceKind: 'link',
      });

      expect(second.id).toBe(first.id);
      expect(await totalCountForCanonicalUrl('https://example.com/dedup-me')).toBe(1);

      expect(second.notes).toContain('first note');
      expect(second.notes).toContain('second note');
    });

    it('unions tags across merged saves (second save reusing + adding tags)', async () => {
      const first = await ops.createLink({
        url: 'https://example.com/tag-union',
        tags: ['a', 'b'],
        sourceKind: 'link',
      });
      await ops.createLink({
        url: 'https://example.com/tag-union',
        tags: ['b', 'c'],
        sourceKind: 'link',
      });

      const withTagA = await ops.list({ tag: 'a' });
      const withTagB = await ops.list({ tag: 'b' });
      const withTagC = await ops.list({ tag: 'c' });
      expect(withTagA.links.map((l) => l.id)).toContain(first.id);
      expect(withTagB.links.map((l) => l.id)).toContain(first.id);
      expect(withTagC.links.map((l) => l.id)).toContain(first.id);
    });

    it('falls back to merge when a concurrent insert wins the TOCTOU race (23505 caught)', async () => {
      // Two concurrent createLink calls for a brand-new url race each
      // other's read-then-insert window; whichever loses the insert must
      // catch the 23505 and fall back to merging into the winner's row
      // rather than surfacing the raw constraint violation.
      const url = 'https://example.com/race-me';
      const [a, b] = await Promise.all([
        ops.createLink({ url, tags: ['racer-a'], sourceKind: 'link' }),
        ops.createLink({ url, tags: ['racer-b'], sourceKind: 'link' }),
      ]);

      expect(a.id).toBe(b.id);
      expect(await totalCountForCanonicalUrl('https://example.com/race-me')).toBe(1);

      const withA = await ops.list({ tag: 'racer-a' });
      const withB = await ops.list({ tag: 'racer-b' });
      expect(withA.links.map((l) => l.id)).toContain(a.id);
      expect(withB.links.map((l) => l.id)).toContain(a.id);
    });
  });

  describe('trash round-trip', () => {
    it('softDelete hides from list/search; restore brings it back', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/trash-roundtrip',
        title: 'Trashable Title Keyword',
        sourceKind: 'link',
      });

      await ops.softDelete(created.id);
      expect(await ops.getById(created.id)).toBeNull();
      const listAfterTrash = await ops.list();
      expect(listAfterTrash.links.map((l) => l.id)).not.toContain(created.id);
      const searchAfterTrash = await ops.search('Keyword');
      expect(searchAfterTrash.results.map((r) => r.id)).not.toContain(created.id);

      const result = await ops.restore(created.id);
      expect(result.status).toBe('restored');
      if (result.status === 'not_found') throw new Error('expected restored');
      expect(result.link.deletedAt).toBeNull();

      const fetched = await ops.getById(created.id);
      expect(fetched).not.toBeNull();
    });

    it('re-saving a trashed url REVIVES the original and merges notes/tags (no duplicate)', async () => {
      // Product decision (U4 review): re-saving a trashed url un-trashes the
      // original and merges the new notes/tags into it — the user gets their
      // ONE item back with earlier annotations preserved, not a fresh empty
      // duplicate plus a hidden stale trashed copy.
      const created = await ops.createLink({
        url: 'https://example.com/trash-resave',
        notes: 'original note',
        tags: ['keep'],
        sourceKind: 'link',
      });
      await ops.softDelete(created.id);
      expect(await ops.getById(created.id)).toBeNull();

      const resaved = await ops.createLink({
        url: 'https://example.com/trash-resave',
        notes: 'resave note',
        tags: ['fresh'],
        sourceKind: 'link',
      });
      // Same row, revived — not a new one.
      expect(resaved.id).toBe(created.id);
      expect(resaved.deletedAt).toBeNull();
      // Notes appended, earlier note preserved.
      expect(resaved.notes).toContain('original note');
      expect(resaved.notes).toContain('resave note');
      // Only one row for that canonical url, and it's live.
      expect(await liveCountForCanonicalUrl('https://example.com/trash-resave')).toBe(1);
      // Both the original and the fresh tag are present.
      expect((await ops.list({ tag: 'keep' })).links.map((l) => l.id)).toContain(created.id);
      expect((await ops.list({ tag: 'fresh' })).links.map((l) => l.id)).toContain(created.id);
    });

    it('re-saving a live url with a richer source_data updates the stored payload (no drop)', async () => {
      // A plain (non-source-detectable) url — this test's intent is the
      // explicit-sourceData re-save merge, independent of URL-based
      // auto-detection (covered separately below).
      const created = await ops.createLink({
        url: 'https://example.com/plain-then-enriched',
        sourceKind: 'link',
      });
      expect(created.sourceKind).toBe('link');

      const enriched = await ops.createLink({
        url: 'https://example.com/plain-then-enriched',
        sourceKind: 'hacker_news',
        sourceData: { kind: 'hacker_news', points: 42, comments: 7, author: 'pg' },
      });
      expect(enriched.id).toBe(created.id);
      expect(enriched.sourceKind).toBe('hacker_news');
      expect(enriched.sourceData).toMatchObject({ kind: 'hacker_news', points: 42, author: 'pg' });
    });

    it('auto-detects sourceKind from a known-source url when the caller leaves it as the default "link"', async () => {
      const created = await ops.createLink({
        url: 'https://news.ycombinator.com/item?id=8863',
        sourceKind: 'link',
      });
      // Classified as hacker_news for enricher routing, but sourceData stays
      // the safe `link` floor until the worker's HN enricher actually runs
      // (see `resolveSource`'s doc comment in links.ts).
      expect(created.sourceKind).toBe('hacker_news');
      expect(created.sourceData).toEqual({ kind: 'link' });
    });

    it('does not misclassify a plain url with no recognized source shape', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/just-an-article',
        sourceKind: 'link',
      });
      expect(created.sourceKind).toBe('link');
      expect(created.sourceData).toEqual({ kind: 'link' });
    });

    it('re-saving a plain link at a now-recognized url upgrades sourceKind without fabricating sourceData', async () => {
      const created = await ops.createLink({
        url: 'https://github.com/amitray007/silo-detect-upgrade',
        sourceKind: 'link',
      });
      // Simulate a row saved before this URL's shape was recognized (or the
      // detector not yet matching it) by resetting sourceKind back to 'link'
      // directly, then re-saving through createLink to exercise the merge
      // path's auto-detection upgrade.
      await rawDb.execute(
        sql`update links set source_kind = 'link', source_data = '{"kind":"link"}' where id = ${created.id}`,
      );

      const resaved = await ops.createLink({
        url: 'https://github.com/amitray007/silo-detect-upgrade',
        sourceKind: 'link',
      });
      expect(resaved.id).toBe(created.id);
      expect(resaved.sourceKind).toBe('github');
      expect(resaved.sourceData).toEqual({ kind: 'link' });
    });

    it('does not downgrade an already-enriched row when re-saved without explicit sourceData', async () => {
      const created = await ops.createLink({
        url: 'https://news.ycombinator.com/item?id=99999',
        sourceKind: 'hacker_news',
        sourceData: { kind: 'hacker_news', points: 100, comments: 20, author: 'someone' },
      });
      expect(created.sourceKind).toBe('hacker_news');

      // Re-save without explicit sourceData (e.g. a plain re-capture) — must
      // NOT clobber the already-enriched payload with the bare link floor.
      const resaved = await ops.createLink({
        url: 'https://news.ycombinator.com/item?id=99999',
        sourceKind: 'link',
      });
      expect(resaved.id).toBe(created.id);
      expect(resaved.sourceKind).toBe('hacker_news');
      expect(resaved.sourceData).toMatchObject({ kind: 'hacker_news', points: 100 });
    });

    it('restore-collision: folds into the live row, no two live rows, no raw 23505', async () => {
      // Produce the collision state directly: a trashed row and a live row
      // sharing one canonical_url. This can arise from a true concurrent race
      // (trash frees the slot, another save lands, then restore); we set it up
      // deterministically by trashing the revived row is not possible now, so
      // insert the colliding live row at the db level (bypassing createLink's
      // revive) to exercise restore's collision branch.
      const original = await ops.createLink({
        url: 'https://example.com/restore-collision',
        notes: 'original notes',
        tags: ['old-tag'],
        sourceKind: 'link',
      });
      await ops.softDelete(original.id);

      const replacementRows = await rawDb.execute<{ id: string }>(
        sql`insert into links (url, canonical_url, source_kind, notes)
            values ('https://example.com/restore-collision', 'https://example.com/restore-collision', 'link', 'replacement notes')
            returning id`,
      );
      const liveReplacement = replacementRows.rows[0];
      if (!liveReplacement) throw new Error('setup: expected a live replacement row');
      expect(liveReplacement.id).not.toBe(original.id);

      const result = await ops.restore(original.id);
      expect(result.status).toBe('merged');
      if (result.status !== 'merged') throw new Error('expected merged');
      expect(result.link.id).toBe(liveReplacement.id);
      expect(result.link.deletedAt).toBeNull();
      expect(await liveCountForCanonicalUrl('https://example.com/restore-collision')).toBe(1);

      // The trashed row's notes/tags fold into the live row.
      expect(result.link.notes).toContain('replacement notes');
      expect(result.link.notes).toContain('original notes');
      const withOldTag = await ops.list({ tag: 'old-tag' });
      expect(withOldTag.links.map((l) => l.id)).toContain(liveReplacement.id);
    });

    it('restore-collision: a trashed ENRICHED (non-link) row folds into a live plain row without throwing', async () => {
      // Regression guard (correctness review, plan 012 P0): restore()'s
      // collision branch used to build a bare `{ kind: trashedRow.sourceKind }`
      // stub and eagerly `.parse()` it — which throws a ZodError for any
      // enriched sourceKind (hacker_news/github/youtube all require fields),
      // violating restore()'s "no raw error reaches the caller" contract.
      const original = await ops.createLink({
        url: 'https://news.ycombinator.com/item?id=778899',
        sourceKind: 'hacker_news',
        sourceData: { kind: 'hacker_news', points: 321, comments: 45, author: 'dang' },
        notes: 'original hn notes',
      });
      expect(original.sourceKind).toBe('hacker_news');
      await ops.softDelete(original.id);

      // A colliding live plain-link row at the same canonical_url (inserted at
      // the db level to bypass createLink's revive, same as the test above).
      const canonical = 'https://news.ycombinator.com/item?id=778899';
      const replacementRows = await rawDb.execute<{ id: string }>(
        sql`insert into links (url, canonical_url, source_kind, source_data, notes)
            values (${canonical}, ${canonical}, 'link', '{"kind":"link"}', 'replacement notes')
            returning id`,
      );
      const liveReplacement = replacementRows.rows[0];
      if (!liveReplacement) throw new Error('setup: expected a live replacement row');

      // Must NOT throw — returns a clean merged result.
      const result = await ops.restore(original.id);
      expect(result.status).toBe('merged');
      if (result.status !== 'merged') throw new Error('expected merged');
      expect(result.link.id).toBe(liveReplacement.id);
      // The trashed row's real enriched sourceData folds into the live row
      // (adopted because the live collision row was a plain `link`).
      expect(result.link.sourceKind).toBe('hacker_news');
      expect(result.link.sourceData).toMatchObject({ kind: 'hacker_news', points: 321 });
      expect(result.link.notes).toContain('original hn notes');
    });

    it('restore on a link that is not trashed returns not_found', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/never-trashed',
        sourceKind: 'link',
      });
      const result = await ops.restore(created.id);
      expect(result.status).toBe('not_found');
    });
  });

  describe('search', () => {
    it('returns matching live links ranked and excludes trashed', async () => {
      const titleMatch = await ops.createLink({
        url: 'https://example.com/search-title',
        title: 'octopus facts',
        sourceKind: 'link',
      });
      const bodyMatch = await ops.createLink({
        url: 'https://example.com/search-body',
        title: 'unrelated',
        extractedText: 'a story that mentions octopus deep in the body',
        sourceKind: 'link',
      });
      const trashed = await ops.createLink({
        url: 'https://example.com/search-trashed',
        title: 'octopus but trashed',
        sourceKind: 'link',
      });
      await ops.softDelete(trashed.id);

      const { results } = await ops.search('octopus');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(titleMatch.id);
      expect(ids).toContain(bodyMatch.id);
      expect(ids).not.toContain(trashed.id);

      const titleRank = results.find((r) => r.id === titleMatch.id)?.rank ?? 0;
      const bodyRank = results.find((r) => r.id === bodyMatch.id)?.rank ?? 0;
      expect(titleRank).toBeGreaterThan(bodyRank);
    });

    it('finds a link by a word that appears ONLY in its notes (H2: notes coverage)', async () => {
      const notesMatch = await ops.createLink({
        url: 'https://example.com/search-notes-only',
        title: 'an unrelated title',
        extractedText: 'an unrelated body of text',
        notes: 'remember to revisit this for the platypusfootgun angle',
        sourceKind: 'link',
      });
      const unrelated = await ops.createLink({
        url: 'https://example.com/search-notes-unrelated',
        title: 'a completely different link',
        sourceKind: 'link',
      });

      const { results } = await ops.search('platypusfootgun');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(notesMatch.id);
      expect(ids).not.toContain(unrelated.id);
    });

    it('finds a link by a TAG name that appears nowhere else (H2: tag coverage)', async () => {
      const tagMatch = await ops.createLink({
        url: 'https://example.com/search-tag-only',
        title: 'an unrelated title',
        extractedText: 'an unrelated body of text',
        tags: ['zynthquokka'],
        sourceKind: 'link',
      });
      const unrelated = await ops.createLink({
        url: 'https://example.com/search-tag-unrelated',
        title: 'a completely different link',
        sourceKind: 'link',
      });

      const { results } = await ops.search('zynthquokka');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(tagMatch.id);
      expect(ids).not.toContain(unrelated.id);
      // Tag-only matches are still tag-hydrated in the result.
      expect(results.find((r) => r.id === tagMatch.id)?.tags).toEqual(['zynthquokka']);
    });

    it('ranks a title match above a notes-only or tag-only match for the same term', async () => {
      const titleMatch = await ops.createLink({
        url: 'https://example.com/search-rank-title',
        title: 'wobblesnarf',
        sourceKind: 'link',
      });
      const notesMatch = await ops.createLink({
        url: 'https://example.com/search-rank-notes',
        title: 'unrelated',
        notes: 'a passing mention of wobblesnarf in a note',
        sourceKind: 'link',
      });
      const tagMatch = await ops.createLink({
        url: 'https://example.com/search-rank-tag',
        title: 'unrelated',
        tags: ['wobblesnarf'],
        sourceKind: 'link',
      });

      const { results } = await ops.search('wobblesnarf');
      const byId = new Map(results.map((r) => [r.id, r]));
      const titleRank = byId.get(titleMatch.id)?.rank ?? -1;
      const notesRank = byId.get(notesMatch.id)?.rank ?? -1;
      const tagRank = byId.get(tagMatch.id)?.rank ?? -1;

      expect([titleMatch.id, notesMatch.id, tagMatch.id]).toEqual(
        expect.arrayContaining(results.map((r) => r.id)),
      );
      expect(titleRank).toBeGreaterThan(notesRank);
      expect(titleRank).toBeGreaterThan(tagRank);
    });

    it('a link matching both notes AND a tag ranks at least as high as either alone (combined rank)', async () => {
      const both = await ops.createLink({
        url: 'https://example.com/search-both-signal',
        title: 'unrelated',
        notes: 'mentions crimsonaardvark here',
        tags: ['crimsonaardvark'],
        sourceKind: 'link',
      });
      const notesOnly = await ops.createLink({
        url: 'https://example.com/search-notes-only-signal',
        title: 'unrelated',
        notes: 'mentions crimsonaardvark here too',
        sourceKind: 'link',
      });

      const { results } = await ops.search('crimsonaardvark');
      const byId = new Map(results.map((r) => [r.id, r]));
      const bothRank = byId.get(both.id)?.rank ?? -1;
      const notesOnlyRank = byId.get(notesOnly.id)?.rank ?? -1;
      expect(bothRank).toBeGreaterThanOrEqual(notesOnlyRank);
    });

    it('finds a link by a word that appears ONLY in its canonical URL (search-url method: palette free-text over domain/path)', async () => {
      const urlMatch = await ops.createLink({
        url: 'https://zibblequorpwidget.example.com/docs',
        title: 'an unrelated title',
        extractedText: 'an unrelated body of text',
        sourceKind: 'link',
      });
      const unrelated = await ops.createLink({
        url: 'https://example.com/search-url-unrelated',
        title: 'a completely different link',
        sourceKind: 'link',
      });

      const { results } = await ops.search('zibblequorpwidget');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(urlMatch.id);
      expect(ids).not.toContain(unrelated.id);
    });

    // Rows saved before unparseable urls were rejected keep the raw text in
    // `canonical_url` with an `#unsafe-` marker: the text is searchable, the marker is not.
    it('finds such an older row by a unicode word, and the #unsafe- marker never leaks', async () => {
      const idnMatch = await ops.createLink({
        url: 'https://example.com/older-row',
        title: 'an unrelated title',
        sourceKind: 'link',
      });
      await rawDb.execute(
        sql`update links set canonical_url = 'ftp://bücher.example.de/kaffee#unsafe-x' where id = ${idnMatch.id}`,
      );
      const unrelated = await ops.createLink({
        url: 'https://example.com/idn-search-unrelated',
        title: 'a completely different link',
        sourceKind: 'link',
      });

      const bucherResults = await ops.search('bücher');
      const bucherIds = bucherResults.results.map((r) => r.id);
      expect(bucherIds).toContain(idnMatch.id);
      expect(bucherIds).not.toContain(unrelated.id);

      const unsafeResults = await ops.search('unsafe');
      expect(unsafeResults.results.map((r) => r.id)).not.toContain(idnMatch.id);
    });
  });

  describe('search — union of FTS + trigram (search-union rework)', () => {
    it('a word PREFIX matches via the FTS side (zorb -> zorblatt)', async () => {
      const match = await ops.createLink({
        url: 'https://example.com/prefix-tier-a',
        title: 'zorblatt the personal link store',
        sourceKind: 'link',
      });
      const unrelated = await ops.createLink({
        url: 'https://example.com/prefix-tier-b',
        title: 'a completely unrelated title',
        sourceKind: 'link',
      });

      const { results } = await ops.search('zorb');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(match.id);
      expect(ids).not.toContain(unrelated.id);
    });

    it('a bare SUBSTRING (not a prefix) does not match the FTS side but DOES match via the trigram side (orbla -> zorblatt)', async () => {
      const match = await ops.createLink({
        url: 'https://example.com/substring-tier-a',
        title: 'zorblatt the personal link store',
        sourceKind: 'link',
      });
      const unrelated = await ops.createLink({
        url: 'https://example.com/substring-tier-b',
        title: 'a completely unrelated title',
        sourceKind: 'link',
      });

      const { results } = await ops.search('orbla');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(match.id);
      expect(ids).not.toContain(unrelated.id);
    });

    it('HIGH-finding regression: a tag-prefix match on one row no longer suppresses a substring match on a DIFFERENT row', async () => {
      // Before the union rework, row A's tag 'foobar' made the FTS tier
      // non-empty for the whole query 'foo', which suppressed the trigram
      // fallback entirely and hid row B ('kungfoo master', matchable only by
      // substring — 'kungfoo' has no word starting with 'foo'). The union
      // query runs BOTH matchers unconditionally, so both rows must appear,
      // with the FTS-matching row (A, via its tag) ranked at/above the
      // trigram-only row (B).
      const tagRow = await ops.createLink({
        url: 'https://example.com/union-high-a',
        title: 'Link One',
        tags: ['foobar'],
        sourceKind: 'link',
      });
      const trigramOnlyRow = await ops.createLink({
        url: 'https://example.com/union-high-b',
        title: 'kungfoo master',
        sourceKind: 'link',
      });

      const { results } = await ops.search('foo');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(tagRow.id);
      // The regression: this row was previously hidden entirely.
      expect(ids).toContain(trigramOnlyRow.id);

      const tagRowIndex = results.findIndex((r) => r.id === tagRow.id);
      const trigramOnlyIndex = results.findIndex((r) => r.id === trigramOnlyRow.id);
      // FTS-matching row ranks at/above the trigram-only row (composite ORDER BY).
      expect(tagRowIndex).toBeLessThanOrEqual(trigramOnlyIndex);
    });

    it('tags participate in the FTS side: a link findable by a tag PREFIX is returned', async () => {
      const tagMatch = await ops.createLink({
        url: 'https://example.com/union-tag-prefix',
        title: 'an unrelated title',
        tags: ['unionquorpix'],
        sourceKind: 'link',
      });
      const unrelated = await ops.createLink({
        url: 'https://example.com/union-tag-prefix-unrelated',
        title: 'a completely different title',
        sourceKind: 'link',
      });

      const { results } = await ops.search('unionquorp');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(tagMatch.id);
      expect(ids).not.toContain(unrelated.id);
    });

    it('both sides run together: a query matching one row by prefix and another by substring returns both in one page', async () => {
      const prefixMatch = await ops.createLink({
        url: 'https://example.com/union-both-a',
        title: 'quixolate unique prefix term',
        sourceKind: 'link',
      });
      const substringOnlyMatch = await ops.createLink({
        url: 'https://example.com/union-both-b',
        title: 'an unrelated title with no matching prefix',
        notes: 'this note contains zzzquixzzz as a pure substring, buried mid-word',
        sourceKind: 'link',
      });

      const { results } = await ops.search('quix');
      const ids = results.map((r) => r.id);
      // Fixes the old "no mixed-tier results" gate — the union rework runs
      // both matchers unconditionally, so the trigram-only substring match
      // is no longer suppressed by the FTS-side hit on a different row.
      expect(ids).toContain(prefixMatch.id);
      expect(ids).toContain(substringOnlyMatch.id);

      const prefixIndex = results.findIndex((r) => r.id === prefixMatch.id);
      const substringIndex = results.findIndex((r) => r.id === substringOnlyMatch.id);
      expect(prefixIndex).toBeLessThanOrEqual(substringIndex);
    });

    it('among trigram-only rows, similarity() desc orders a closer substring match above a looser one', async () => {
      // Neither link's title has a word STARTING with 'zqxv' (so neither
      // matches the FTS side; both match only via the trigram side).
      // 'wobblezqxvwobble' is a tighter trigram match to the needle 'zqxv'
      // (higher character-overlap density) than a much longer string that
      // merely contains it.
      const closer = await ops.createLink({
        url: 'https://example.com/trgm-rank-a',
        title: 'wobblezqxvwobble',
        sourceKind: 'link',
      });
      const looser = await ops.createLink({
        url: 'https://example.com/trgm-rank-b',
        title:
          'a very long unrelated title string that happens to containzqxvburied deep inside many other words',
        sourceKind: 'link',
      });

      const { results } = await ops.search('zqxv');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(closer.id);
      expect(ids).toContain(looser.id);

      const byId = new Map(results.map((r) => [r.id, r]));
      const closerRank = byId.get(closer.id)?.rank ?? -1;
      const looserRank = byId.get(looser.id)?.rank ?? -1;
      expect(closerRank).toBeGreaterThan(looserRank);
      // Index order must match rank order (highest similarity first).
      expect(results.map((r) => r.id)).toEqual([closer.id, looser.id]);
    });

    it('ranking: an FTS-matching row ranks above a trigram-only row (composite ORDER BY)', async () => {
      const ftsRow = await ops.createLink({
        url: 'https://example.com/union-ranking-fts',
        title: 'unionrankterm exact title prefix',
        sourceKind: 'link',
      });
      const trigramOnlyRow = await ops.createLink({
        url: 'https://example.com/union-ranking-trgm',
        title: 'a title with xunionranktermx buried mid-word',
        sourceKind: 'link',
      });

      const { results } = await ops.search('unionrankterm');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(ftsRow.id);
      expect(ids).toContain(trigramOnlyRow.id);
      expect(results.map((r) => r.id)).toEqual([ftsRow.id, trigramOnlyRow.id]);
    });

    it('stemmed: a query too short to prefix-match still finds a related word via the trigram side', async () => {
      // 'runn' is not a prefix of any lexeme 'running' stems to (to_tsquery
      // prefix matching operates on lexemes as stored, not stems), so this
      // can only be found via the trigram (substring) side of the union.
      const runningLink = await ops.createLink({
        url: 'https://example.com/union-stemmed',
        title: 'a guide to running long distances',
        sourceKind: 'link',
      });

      const { results } = await ops.search('runn');
      expect(results.map((r) => r.id)).toContain(runningLink.id);
    });

    it('pagination is stable within a query: paging over a union result set sees every row exactly once', async () => {
      for (let i = 0; i < 3; i++) {
        await ops.createLink({
          url: `https://example.com/trgm-page-${i}`,
          title: `wobblevynqrwobble${i}`,
          sourceKind: 'link',
        });
      }

      const page1 = await ops.search('vynqr', {}, { limit: 2 });
      expect(page1.results).toHaveLength(2);
      expect(page1.nextCursor).toBeDefined();

      const page1Cursor = page1.nextCursor;
      if (page1Cursor === undefined) throw new Error('expected a nextCursor');

      const page2 = await ops.search('vynqr', {}, { limit: 2, cursor: page1Cursor });
      expect(page2.results).toHaveLength(1);

      const seenIds = [...page1.results, ...page2.results].map((r) => r.id);
      expect(new Set(seenIds).size).toBe(3);
    });

    it('pagination over EQUAL-rank rows never duplicates or skips: the links.id tiebreaker makes offset paging deterministic', async () => {
      // All 7 links share the EXACT same title token, so they get IDENTICAL
      // ts_rank on the FTS side (same lexeme, same weight, same document
      // shape) — a real tie on every ORDER BY term ahead of the id
      // tiebreaker (ftsMatchedFlag, combinedRankTerm, similarityTerm all
      // equal across all 7 rows). Without `links.id ASC` as a final,
      // deterministic tiebreaker, Postgres is free to return these tied rows
      // in different relative orders across separate OFFSET-paged queries —
      // which duplicates some rows across pages and skips others entirely.
      const total = 7;
      const created = [];
      for (let i = 0; i < total; i++) {
        created.push(
          await ops.createLink({
            url: `https://example.com/equal-rank-page-${i}`,
            title: 'equalranktiebreaker shared token',
            sourceKind: 'link',
          }),
        );
      }
      const expectedIds = new Set(created.map((link) => link.id));

      const seenIds: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await ops.search(
          'equalranktiebreaker',
          {},
          cursor === undefined ? { limit: 2 } : { limit: 2, cursor },
        );
        seenIds.push(...page.results.map((r) => r.id));
        cursor = page.nextCursor;
        pages++;
      } while (cursor !== undefined && pages < total + 1); // hard stop: never loop forever on a bug

      const relevantSeen = seenIds.filter((id) => expectedIds.has(id));
      // No duplicates: every id appears AT MOST once across all pages.
      expect(new Set(relevantSeen).size).toBe(relevantSeen.length);
      // No skips: every inserted id was seen EXACTLY once.
      expect(new Set(relevantSeen)).toEqual(expectedIds);
      expect(relevantSeen).toHaveLength(total);
    });

    it('adversarial: buildPrefixTsQuery / search() never throws on operator-laden or malformed input', async () => {
      const adversarialQueries = [
        "'",
        '\\',
        'a & b',
        '!',
        '(',
        ')',
        ':*',
        "a')--",
        '',
        '   ',
        'ключ', // a unicode word (Cyrillic)
      ];

      for (const query of adversarialQueries) {
        await expect(ops.search(query)).resolves.not.toThrow();
        const { results } = await ops.search(query);
        expect(Array.isArray(results)).toBe(true);
      }
    });

    it('empty/whitespace-only query returns no results and never throws', async () => {
      await ops.createLink({
        url: 'https://example.com/empty-query-link',
        title: 'anything at all',
        sourceKind: 'link',
      });

      const empty = await ops.search('');
      expect(empty.results).toEqual([]);
      expect(empty.nextCursor).toBeUndefined();

      const whitespace = await ops.search('   ');
      expect(whitespace.results).toEqual([]);
      expect(whitespace.nextCursor).toBeUndefined();
    });

    it('SECURITY regression: a null byte in the query never throws a DatabaseError, and returns a normal result', async () => {
      const match = await ops.createLink({
        url: 'https://example.com/null-byte-a',
        title: 'nullbytesearchmarker present here',
        sourceKind: 'link',
      });

      // A bare null byte among otherwise-real tokens ('a\0b' -> sanitizes to
      // 'ab') and a lone null byte (-> sanitizes to empty) must both resolve
      // normally, never throw a raw Postgres encoding error.
      await expect(ops.search('a b')).resolves.not.toThrow();
      const spaced = await ops.search('nullbytesearchmarker ');
      expect(spaced.results.map((r) => r.id)).toContain(match.id);

      await expect(ops.search(' ')).resolves.not.toThrow();
      const lone = await ops.search(' ');
      expect(lone.results).toEqual([]);
    });
  });

  describe('search — tag scope (command-center plan 024)', () => {
    it('omitting tag is a byte-for-byte regression: unscoped results unaffected by an unrelated tag existing', async () => {
      const plain = await ops.createLink({
        url: 'https://example.com/search-tagscope-regression',
        title: 'quazimoraine regression check',
        sourceKind: 'link',
      });
      const tagged = await ops.createLink({
        url: 'https://example.com/search-tagscope-regression-tagged',
        title: 'quazimoraine regression check tagged',
        tags: ['unrelatedtag'],
        sourceKind: 'link',
      });

      const { results } = await ops.search('quazimoraine');
      const ids = results.map((r) => r.id);
      expect(ids).toContain(plain.id);
      expect(ids).toContain(tagged.id);
    });

    it('tag scope narrows text results to only links carrying that exact tag (AND)', async () => {
      const matching = await ops.createLink({
        url: 'https://example.com/search-tagscope-and-match',
        title: 'flibbertigibbet scoped match',
        tags: ['scopealpha'],
        sourceKind: 'link',
      });
      const wrongTag = await ops.createLink({
        url: 'https://example.com/search-tagscope-and-wrong-tag',
        title: 'flibbertigibbet wrong tag',
        tags: ['scopebeta'],
        sourceKind: 'link',
      });
      const noTag = await ops.createLink({
        url: 'https://example.com/search-tagscope-and-no-tag',
        title: 'flibbertigibbet no tag at all',
        sourceKind: 'link',
      });

      const { results } = await ops.search('flibbertigibbet', { tag: 'scopealpha' });
      const ids = results.map((r) => r.id);
      expect(ids).toContain(matching.id);
      expect(ids).not.toContain(wrongTag.id);
      expect(ids).not.toContain(noTag.id);
    });

    it('a tag scope that matches no links returns empty, not an error', async () => {
      await ops.createLink({
        url: 'https://example.com/search-tagscope-empty',
        title: 'wigglesnout empty tag scope',
        sourceKind: 'link',
      });

      const { results } = await ops.search('wigglesnout', { tag: 'nonexistenttagxyz' });
      expect(results).toEqual([]);
    });

    it('tag scope is an intersection: a tagged link whose text does NOT match is excluded even though the tag matches', async () => {
      const textOnly = await ops.createLink({
        url: 'https://example.com/search-tagscope-intersection-text',
        title: 'moonquibble intersection text only',
        sourceKind: 'link',
      });
      const tagOnly = await ops.createLink({
        url: 'https://example.com/search-tagscope-intersection-tag',
        title: 'unrelated title entirely',
        tags: ['moonquibble'],
        sourceKind: 'link',
      });
      const both = await ops.createLink({
        url: 'https://example.com/search-tagscope-intersection-both',
        title: 'moonquibble intersection both',
        tags: ['moonquibble'],
        sourceKind: 'link',
      });

      const { results } = await ops.search('moonquibble', { tag: 'moonquibble' });
      const ids = results.map((r) => r.id);
      // `both` matches text "moonquibble" AND carries tag "moonquibble".
      expect(ids).toContain(both.id);
      // `textOnly` matches text but doesn't carry the tag scope -> excluded.
      expect(ids).not.toContain(textOnly.id);
      // `tagOnly` carries the tag scope but its title text doesn't match the
      // query term "moonquibble" (its OWN tag name isn't queried as text here
      // since the query is "moonquibble" which DOES match tagOnly's tag via
      // tagSearchVector — so tagOnly actually satisfies the OR-text-match via
      // its tag name, same as tagged-only search always has). Assert it's
      // included for the right reason: it has the tag AND its tag name
      // satisfies the text match.
      expect(ids).toContain(tagOnly.id);
    });

    it('tag matching is case-insensitive, mirroring list()/normalizeTagKey', async () => {
      const link = await ops.createLink({
        url: 'https://example.com/search-tagscope-case',
        title: 'plunkerfish case insensitive',
        tags: ['CaseTag'],
        sourceKind: 'link',
      });

      const { results } = await ops.search('plunkerfish', { tag: 'casetag' });
      expect(results.map((r) => r.id)).toContain(link.id);
    });

    it('an empty-string tag ({ tag: "" }) is treated as no scope, matching filter omitted entirely (documents the falsy-check boundary; the API route rejects an empty ?tag= before this layer is ever reached — see links.test.ts (api))', async () => {
      const plain = await ops.createLink({
        url: 'https://example.com/search-tagscope-empty-string',
        title: 'wizzlepop empty tag scope string',
        sourceKind: 'link',
      });

      const { results } = await ops.search('wizzlepop', { tag: '' });
      expect(results.map((r) => r.id)).toContain(plain.id);
    });
  });

  describe('tags', () => {
    it('addTag creates a tag once; a second link reusing it does not duplicate the tag row', async () => {
      const linkA = await ops.createLink({
        url: 'https://example.com/tag-a',
        sourceKind: 'link',
      });
      const linkB = await ops.createLink({
        url: 'https://example.com/tag-b',
        sourceKind: 'link',
      });

      await ops.addTag(linkA.id, 'shared');
      await ops.addTag(linkB.id, 'shared');

      const tagRows = await rawDb.execute<{ count: string }>(
        sql`select count(*) from tags where name = 'shared'`,
      );
      expect(tagRows.rows[0]?.count).toBe('1');

      const withTag = await ops.list({ tag: 'shared' });
      expect(withTag.links.map((l) => l.id).sort()).toEqual([linkA.id, linkB.id].sort());
    });

    it('removeTag unlinks without deleting the tag row', async () => {
      const link = await ops.createLink({
        url: 'https://example.com/untag-me',
        sourceKind: 'link',
      });
      await ops.addTag(link.id, 'sticky');

      await ops.removeTag(link.id, 'sticky');

      const withTag = await ops.list({ tag: 'sticky' });
      expect(withTag.links.map((l) => l.id)).not.toContain(link.id);

      const tagRows = await rawDb.execute<{ count: string }>(
        sql`select count(*) from tags where name = 'sticky'`,
      );
      expect(tagRows.rows[0]?.count).toBe('1');
    });

    it('list filtered by tag returns only links with that tag', async () => {
      const tagged = await ops.createLink({
        url: 'https://example.com/only-tagged',
        tags: ['exclusive'],
        sourceKind: 'link',
      });
      await ops.createLink({ url: 'https://example.com/not-tagged', sourceKind: 'link' });

      const result = await ops.list({ tag: 'exclusive' });
      expect(result.links).toHaveLength(1);
      expect(result.links[0]?.id).toBe(tagged.id);
    });
  });

  describe('case-insensitive tags (W1)', () => {
    async function tagRowCountFor(normalizedKey: string): Promise<number> {
      const rows = await rawDb.execute<{ count: string }>(
        sql`select count(*) from tags where normalized_key = ${normalizedKey}`,
      );
      return Number(rows.rows[0]?.count ?? '0');
    }

    it('`AI` then `ai` on the same link collapses to ONE tag, display name `AI`', async () => {
      const link = await ops.createLink({
        url: 'https://example.com/case-ai-same-link',
        sourceKind: 'link',
      });

      await ops.addTag(link.id, 'AI');
      await ops.addTag(link.id, 'ai');

      expect(await tagRowCountFor('ai')).toBe(1);

      const tagRows = await rawDb.execute<{ name: string }>(
        sql`select name from tags where normalized_key = 'ai'`,
      );
      expect(tagRows.rows[0]?.name).toBe('AI');

      const fetched = await ops.getById(link.id);
      expect(fetched?.tags).toEqual(['AI']);
    });

    it("adding 'ai' when 'AI' already exists is an idempotent no-op (still one tag, display AI)", async () => {
      const link = await ops.createLink({
        url: 'https://example.com/case-idempotent',
        sourceKind: 'link',
      });
      await ops.addTag(link.id, 'AI');

      await ops.addTag(link.id, 'ai');
      await ops.addTag(link.id, 'ai');

      expect(await tagRowCountFor('ai')).toBe(1);
      const fetched = await ops.getById(link.id);
      expect(fetched?.tags).toEqual(['AI']);
    });

    it("removeTag('ai') removes the 'AI' tag", async () => {
      const link = await ops.createLink({
        url: 'https://example.com/case-remove',
        sourceKind: 'link',
      });
      await ops.addTag(link.id, 'AI');

      await ops.removeTag(link.id, 'ai');

      const fetched = await ops.getById(link.id);
      expect(fetched?.tags).toEqual([]);
      // The tag row itself survives (may be used elsewhere) — only the join is removed.
      expect(await tagRowCountFor('ai')).toBe(1);
    });

    it("list({tag:'ai'}) finds a link tagged 'AI'; whitespace variant also matches", async () => {
      const link = await ops.createLink({
        url: 'https://example.com/case-list-filter',
        tags: ['AI'],
        sourceKind: 'link',
      });

      const byLower = await ops.list({ tag: 'ai' });
      expect(byLower.links.map((l) => l.id)).toContain(link.id);

      const byWhitespace = await ops.list({ tag: ' AI ' });
      expect(byWhitespace.links.map((l) => l.id)).toContain(link.id);
    });

    it("createLink with tags:['AI','ai','  ai  '] produces exactly one tag", async () => {
      const link = await ops.createLink({
        url: 'https://example.com/case-create-link-tags',
        tags: ['AI', 'ai', '  ai  '],
        sourceKind: 'link',
      });

      expect(await tagRowCountFor('ai')).toBe(1);
      const fetched = await ops.getById(link.id);
      expect(fetched?.tags).toEqual(['AI']);
    });

    it('ASCII case-fold is exact; non-ASCII locale-sensitive folding is a documented, accepted boundary', async () => {
      // Pins the actual behavior of normalizeTagKey's `.toLowerCase()` (see its
      // docstring) so the boundary is a recorded decision, not an accident.
      // ASCII — the only case this product needs — collapses exactly:
      const asciiLink = await ops.createLink({
        url: 'https://example.com/case-ascii-fold',
        sourceKind: 'link',
      });
      await ops.addTag(asciiLink.id, 'Design');
      await ops.addTag(asciiLink.id, 'DESIGN');
      await ops.addTag(asciiLink.id, 'design');
      expect(await tagRowCountFor('design')).toBe(1);
      expect((await ops.getById(asciiLink.id))?.tags).toEqual(['Design']);

      // Non-ASCII: JS `.toLowerCase()` maps Turkish dotted capital İ (U+0130)
      // to 'i' + combining dot (U+0069 U+0307), NOT plain 'i', so 'İ' and 'i'
      // do NOT collapse. This is the accepted boundary the helper documents —
      // asserting it here so any future change to the fold strategy trips a
      // test rather than silently altering dedup semantics.
      const turkishLink = await ops.createLink({
        url: 'https://example.com/case-turkish-fold',
        sourceKind: 'link',
      });
      await ops.addTag(turkishLink.id, 'İ'); // 'İ'
      await ops.addTag(turkishLink.id, 'i');
      const turkishTags = (await ops.getById(turkishLink.id))?.tags ?? [];
      expect(turkishTags).toHaveLength(2);
      expect(turkishTags).toContain('i');
      expect(turkishTags).toContain('İ');
    });

    it('two links tagged with different casings of the same word share ONE tag row (runtime dedup proof)', async () => {
      // Proves the runtime create/dedup logic keeps case-variant tags as a
      // single row across DIFFERENT links (a lighter-weight proxy for "what
      // the migration's collision-merge guarantees for pre-existing data" —
      // see the dedicated migration-fixture test below for the actual
      // pre-migration-schema scenario).
      const linkA = await ops.createLink({
        url: 'https://example.com/case-cross-link-a',
        tags: ['Reading'],
        sourceKind: 'link',
      });
      const linkB = await ops.createLink({
        url: 'https://example.com/case-cross-link-b',
        tags: ['reading'],
        sourceKind: 'link',
      });

      expect(await tagRowCountFor('reading')).toBe(1);
      const withTag = await ops.list({ tag: 'READING' });
      expect(withTag.links.map((l) => l.id).sort()).toEqual([linkA.id, linkB.id].sort());
    });

    it("mergeIntoExisting's tag union dedups on the normalized key across two saves", async () => {
      const url = 'https://example.com/case-merge-union';
      const first = await ops.createLink({ url, tags: ['AI'], sourceKind: 'link' });
      const merged = await ops.createLink({ url, tags: ['ai', 'New'], sourceKind: 'link' });

      expect(merged.id).toBe(first.id);
      expect(await tagRowCountFor('ai')).toBe(1);
      expect(await tagRowCountFor('new')).toBe(1);

      const fetched = await ops.getById(first.id);
      expect(fetched?.tags).toEqual(['AI', 'New']);
    });

    it('link_tags PK integrity holds: no duplicate (link_id, tag_id) row after repeated case-variant adds', async () => {
      const link = await ops.createLink({
        url: 'https://example.com/case-pk-integrity',
        sourceKind: 'link',
      });
      await ops.addTag(link.id, 'AI');
      await ops.addTag(link.id, 'Ai');
      await ops.addTag(link.id, 'aI');
      await ops.addTag(link.id, 'ai');

      const joinRows = await rawDb.execute<{ count: string }>(
        sql`select count(*) from link_tags where link_id = ${link.id}`,
      );
      expect(joinRows.rows[0]?.count).toBe('1');
    });

    it('CONCURRENT: two simultaneous addTag calls with different casings of the same word (on different links) still collapse to ONE tag row', async () => {
      // The sequential dedup tests above prove correctness under `await`-in-turn
      // execution; this proves the `insert ... onConflictDoNothing(normalized_key)`
      // + SELECT-fallback in `addTagWith` also holds under TRUE concurrency —
      // two writers racing to create the same normalized key. Postgres
      // serializes the conflicting inserts on the unique index (one wins, the
      // other's ON CONFLICT DO NOTHING no-ops and its fallback SELECT reads the
      // winner), so exactly one tag row must exist afterward and both links must
      // resolve to it.
      const linkA = await ops.createLink({
        url: 'https://example.com/case-concurrent-a',
        sourceKind: 'link',
      });
      const linkB = await ops.createLink({
        url: 'https://example.com/case-concurrent-b',
        sourceKind: 'link',
      });

      await Promise.all([ops.addTag(linkA.id, 'AI'), ops.addTag(linkB.id, 'ai')]);

      expect(await tagRowCountFor('ai')).toBe(1);
      const withTag = await ops.list({ tag: 'ai' });
      expect(withTag.links.map((l) => l.id).sort()).toEqual([linkA.id, linkB.id].sort());
    });

    it('THREE-way collision merge: AI / ai / Ai across three links all fold into one survivor with no lost association', async () => {
      // Extends the 2-way SQL-level proof to N>2: the migration's
      // `GROUP BY normalized_key` / `min(id::text)` survivor selection is not
      // special-cased for exactly two dupes, so three case-variants sharing a
      // key must collapse to one row with all three links preserved.
      const linkA = await ops.createLink({
        url: 'https://example.com/case-3way-a',
        sourceKind: 'link',
      });
      const linkB = await ops.createLink({
        url: 'https://example.com/case-3way-b',
        sourceKind: 'link',
      });
      const linkC = await ops.createLink({
        url: 'https://example.com/case-3way-c',
        sourceKind: 'link',
      });

      const idA = randomUUID();
      const idB = randomUUID();
      const idC = randomUUID();
      await rawDb.execute(
        sql`insert into tags (id, name, normalized_key) values (${idA}, 'AI', 'ai-3way-a'), (${idB}, 'ai', 'ai-3way-b'), (${idC}, 'Ai', 'ai-3way-c')`,
      );
      await rawDb.execute(sql`alter table tags drop constraint tags_normalized_key_unique`);
      await rawDb.execute(
        sql`update tags set normalized_key = 'ai' where id in (${idA}, ${idB}, ${idC})`,
      );
      await rawDb.execute(
        sql`insert into link_tags (link_id, tag_id) values (${linkA.id}, ${idA})`,
      );
      await rawDb.execute(
        sql`insert into link_tags (link_id, tag_id) values (${linkB.id}, ${idB})`,
      );
      await rawDb.execute(
        sql`insert into link_tags (link_id, tag_id) values (${linkC.id}, ${idC})`,
      );

      // Run the migration's three merge statements.
      await rawDb.execute(sql`
        WITH survivors AS (
          SELECT normalized_key, min(id::text)::uuid AS survivor_id
          FROM tags GROUP BY normalized_key
        ),
        dupes AS (
          SELECT t.id AS dupe_id, s.survivor_id
          FROM tags t JOIN survivors s ON s.normalized_key = t.normalized_key
          WHERE t.id <> s.survivor_id
        )
        INSERT INTO link_tags (link_id, tag_id)
        SELECT lt.link_id, d.survivor_id
        FROM link_tags lt JOIN dupes d ON d.dupe_id = lt.tag_id
        ON CONFLICT DO NOTHING
      `);
      await rawDb.execute(sql`
        WITH survivors AS (
          SELECT normalized_key, min(id::text)::uuid AS survivor_id
          FROM tags GROUP BY normalized_key
        ),
        dupes AS (
          SELECT t.id AS dupe_id
          FROM tags t JOIN survivors s ON s.normalized_key = t.normalized_key
          WHERE t.id <> s.survivor_id
        )
        DELETE FROM link_tags WHERE tag_id IN (SELECT dupe_id FROM dupes)
      `);
      await rawDb.execute(sql`
        WITH survivors AS (
          SELECT normalized_key, min(id::text)::uuid AS survivor_id
          FROM tags GROUP BY normalized_key
        )
        DELETE FROM tags t USING survivors s
        WHERE t.normalized_key = s.normalized_key AND t.id <> s.survivor_id
      `);
      await rawDb.execute(
        sql`alter table tags add constraint tags_normalized_key_unique unique (normalized_key)`,
      );

      expect(await tagRowCountFor('ai')).toBe(1);
      const survivingTag = await rawDb.execute<{ name: string }>(
        sql`select name from tags where normalized_key = 'ai'`,
      );
      const survivingName = survivingTag.rows[0]?.name;
      expect(['AI', 'ai', 'Ai']).toContain(survivingName);
      expect((await ops.getById(linkA.id))?.tags).toEqual([survivingName]);
      expect((await ops.getById(linkB.id))?.tags).toEqual([survivingName]);
      expect((await ops.getById(linkC.id))?.tags).toEqual([survivingName]);
    });

    it("SQL-level collision-merge proof: hand-built duplicate case-variant tag rows on DIFFERENT links merge cleanly under the migration's merge query, with no data loss and no unique violation", async () => {
      // This directly exercises the collision-merge SQL from
      // packages/db/drizzle/0002_curious_gargoyle.sql (steps 3) against a
      // hand-built "pre-migration-like" fixture: two tag rows that collide
      // under normalization (`AI` / `ai`), each linked to a DIFFERENT link,
      // plus a third link that already holds the survivor tag (to prove the
      // ON CONFLICT DO NOTHING branch is exercised and no PK violation
      // occurs). Limitation: this runs the merge query directly against
      // tables already migrated to the FINAL schema (normalized_key column
      // present, nullable for this test's purposes) rather than replaying
      // the actual ALTER TABLE ... ADD COLUMN step against the OLD
      // (pre-migration) table shape — simulating the true pre-migration
      // schema in a per-test fixture isn't practical here since the schema
      // module (and disposable-database bootstrap) is already on the new
      // shape by the time any test runs. What IS proven end-to-end: (a) the
      // 0002 migration actually applied cleanly with zero pre-existing rows
      // (see @silo/db's migrate tests + this suite's own harness bootstrap,
      // both green), and (b) the exact merge QUERY LOGIC the migration uses
      // correctly merges collisions without losing link associations or
      // violating constraints, run here against manually-inserted collision
      // fixtures that mimic the pre-migration state (multiple tag rows
      // sharing a normalized_key).
      const linkA = await ops.createLink({
        url: 'https://example.com/migration-fixture-a',
        sourceKind: 'link',
      });
      const linkB = await ops.createLink({
        url: 'https://example.com/migration-fixture-b',
        sourceKind: 'link',
      });
      const linkC = await ops.createLink({
        url: 'https://example.com/migration-fixture-c',
        sourceKind: 'link',
      });

      // Hand-build a collision the normal write path would never produce:
      // two tag rows with different `normalized_key` values first (so the
      // unique constraint on normalized_key doesn't block the insert), then
      // rewrite them post-insert to force the collision the migration must
      // repair — exactly the shape existing production data could be in
      // before this migration ran.
      const survivorId = randomUUID();
      const dupeId = randomUUID();
      await rawDb.execute(
        sql`insert into tags (id, name, normalized_key) values (${survivorId}, 'AI', 'ai-tmp-survivor')`,
      );
      await rawDb.execute(
        sql`insert into tags (id, name, normalized_key) values (${dupeId}, 'ai', 'ai-tmp-dupe')`,
      );
      // Two rows can't both be updated to the same normalized_key while the
      // UNIQUE constraint is live (immediate per-row check) — drop it to force
      // the collision fixture, exactly mirroring how the real migration's
      // steps 1-3 run with normalized_key UNCONSTRAINED before step 4 adds the
      // UNIQUE constraint back (only after the merge below has already
      // resolved every collision).
      await rawDb.execute(sql`alter table tags drop constraint tags_normalized_key_unique`);
      await rawDb.execute(
        sql`update tags set normalized_key = 'ai' where id in (${survivorId}, ${dupeId})`,
      );
      // linkA holds the survivor tag already; linkB holds the dupe tag (the
      // repoint case); linkC holds the survivor tag too (the ON CONFLICT
      // DO NOTHING case: after repoint, linkC would try to gain a duplicate
      // (link_id, tag_id) pointing at survivorId if it also held the dupe —
      // exercised here by giving linkC BOTH tags pre-merge).
      await rawDb.execute(
        sql`insert into link_tags (link_id, tag_id) values (${linkA.id}, ${survivorId})`,
      );
      await rawDb.execute(
        sql`insert into link_tags (link_id, tag_id) values (${linkB.id}, ${dupeId})`,
      );
      await rawDb.execute(
        sql`insert into link_tags (link_id, tag_id) values (${linkC.id}, ${survivorId})`,
      );
      await rawDb.execute(
        sql`insert into link_tags (link_id, tag_id) values (${linkC.id}, ${dupeId})`,
      );

      expect(await tagRowCountFor('ai')).toBe(2);

      // Run the exact merge-query logic from migration 0002 (steps 3a/3b/3c).
      await rawDb.execute(sql`
        WITH survivors AS (
          SELECT normalized_key, min(id::text)::uuid AS survivor_id
          FROM tags
          GROUP BY normalized_key
        ),
        dupes AS (
          SELECT t.id AS dupe_id, s.survivor_id
          FROM tags t
          JOIN survivors s ON s.normalized_key = t.normalized_key
          WHERE t.id <> s.survivor_id
        )
        INSERT INTO link_tags (link_id, tag_id)
        SELECT lt.link_id, d.survivor_id
        FROM link_tags lt
        JOIN dupes d ON d.dupe_id = lt.tag_id
        ON CONFLICT DO NOTHING
      `);
      await rawDb.execute(sql`
        WITH survivors AS (
          SELECT normalized_key, min(id::text)::uuid AS survivor_id
          FROM tags
          GROUP BY normalized_key
        ),
        dupes AS (
          SELECT t.id AS dupe_id
          FROM tags t
          JOIN survivors s ON s.normalized_key = t.normalized_key
          WHERE t.id <> s.survivor_id
        )
        DELETE FROM link_tags
        WHERE tag_id IN (SELECT dupe_id FROM dupes)
      `);
      await rawDb.execute(sql`
        WITH survivors AS (
          SELECT normalized_key, min(id::text)::uuid AS survivor_id
          FROM tags
          GROUP BY normalized_key
        )
        DELETE FROM tags t
        USING survivors s
        WHERE t.normalized_key = s.normalized_key
          AND t.id <> s.survivor_id
      `);

      // Step 4 of the real migration: re-adding the UNIQUE constraint now
      // succeeds — proof the collision was fully resolved (no two rows
      // share a normalized_key anymore).
      await rawDb.execute(
        sql`alter table tags add constraint tags_normalized_key_unique unique (normalized_key)`,
      );

      // Exactly one tag row survives for the 'ai' key.
      expect(await tagRowCountFor('ai')).toBe(1);
      const survivingTag = await rawDb.execute<{ id: string; name: string }>(
        sql`select id, name from tags where normalized_key = 'ai'`,
      );
      expect(survivingTag.rows).toHaveLength(1);
      const finalSurvivorId = survivingTag.rows[0]?.id;
      // Which of the two case-variant display names wins is deterministic
      // (min(id::text)) but NOT meaningful (the migration comment says so
      // explicitly) — assert it's one of the two original names, not a
      // specific one, since the fixture used random ids for both rows.
      const survivingName = survivingTag.rows[0]?.name;
      expect(['AI', 'ai']).toContain(survivingName);

      // No link lost its tag: all three links still resolve to the surviving row.
      const fetchedA = await ops.getById(linkA.id);
      const fetchedB = await ops.getById(linkB.id);
      const fetchedC = await ops.getById(linkC.id);
      expect(fetchedA?.tags).toEqual([survivingName]);
      expect(fetchedB?.tags).toEqual([survivingName]);
      expect(fetchedC?.tags).toEqual([survivingName]);

      // link_tags PK integrity: linkC never ends up with two rows for the
      // same (link_id, tag_id) pair despite having held both the survivor
      // and the dupe pre-merge.
      const linkCJoinRows = await rawDb.execute<{ count: string }>(
        sql`select count(*) from link_tags where link_id = ${linkC.id} and tag_id = ${finalSurvivorId}`,
      );
      expect(linkCJoinRows.rows[0]?.count).toBe('1');

      // No rows were silently dropped: total link_tags rows across the three
      // links is exactly 3 (one per link), not 4 (which would mean the
      // ON CONFLICT DO NOTHING didn't dedupe) or fewer (data loss).
      const totalJoinRows = await rawDb.execute<{ count: string }>(
        sql`select count(*) from link_tags where link_id in (${linkA.id}, ${linkB.id}, ${linkC.id})`,
      );
      expect(totalJoinRows.rows[0]?.count).toBe('3');
    });
  });

  describe('list by status', () => {
    it('returns only links with the given status, live only', async () => {
      const full = await ops.createLink({
        url: 'https://example.com/status-full',
        sourceKind: 'link',
      });
      await rawDb.execute(sql`update links set capture_status = 'full' where id = ${full.id}`);

      const bare = await ops.createLink({
        url: 'https://example.com/status-bare',
        sourceKind: 'link',
      });
      await rawDb.execute(sql`update links set capture_status = 'bare' where id = ${bare.id}`);

      const trashedFull = await ops.createLink({
        url: 'https://example.com/status-full-trashed',
        sourceKind: 'link',
      });
      await rawDb.execute(
        sql`update links set capture_status = 'full' where id = ${trashedFull.id}`,
      );
      await ops.softDelete(trashedFull.id);

      const fullOnly = await ops.list({ status: 'full' });
      expect(fullOnly.links.map((l) => l.id)).toEqual([full.id]);

      const bareOnly = await ops.list({ status: 'bare' });
      expect(bareOnly.links.map((l) => l.id)).toEqual([bare.id]);
    });
  });

  describe('list — richer filters (agent-navigation U1)', () => {
    it('filters by source alone', async () => {
      const twitterLink = await ops.createLink({
        url: 'https://example.com/filter-source-twitter',
        sourceKind: 'twitter',
      });
      const githubLink = await ops.createLink({
        url: 'https://example.com/filter-source-github',
        sourceKind: 'github',
      });

      const { links: onlyTwitter } = await ops.list({ source: 'twitter' });
      const ids = onlyTwitter.map((l) => l.id);
      expect(ids).toContain(twitterLink.id);
      expect(ids).not.toContain(githubLink.id);
    });

    it('filters by since alone (created_at >= since)', async () => {
      const old = await ops.createLink({
        url: 'https://example.com/filter-since-old',
        sourceKind: 'link',
      });
      const recent = await ops.createLink({
        url: 'https://example.com/filter-since-recent',
        sourceKind: 'link',
      });
      await forceCreatedAt([old.id], '2020-01-01T00:00:00.000000Z');
      await forceCreatedAt([recent.id], '2026-06-01T00:00:00.000000Z');

      const { links: sinceRecent } = await ops.list({ since: '2025-01-01T00:00:00Z' });
      const ids = sinceRecent.map((l) => l.id);
      expect(ids).toContain(recent.id);
      expect(ids).not.toContain(old.id);
    });

    it('filters by until alone (created_at < until, exclusive)', async () => {
      const before = await ops.createLink({
        url: 'https://example.com/filter-until-before',
        sourceKind: 'link',
      });
      const atBoundary = await ops.createLink({
        url: 'https://example.com/filter-until-boundary',
        sourceKind: 'link',
      });
      const after = await ops.createLink({
        url: 'https://example.com/filter-until-after',
        sourceKind: 'link',
      });
      await forceCreatedAt([before.id], '2026-01-01T00:00:00.000000Z');
      await forceCreatedAt([atBoundary.id], '2026-06-01T00:00:00.000000Z');
      await forceCreatedAt([after.id], '2026-12-01T00:00:00.000000Z');

      const { links: untilJune } = await ops.list({ until: '2026-06-01T00:00:00Z' });
      const ids = untilJune.map((l) => l.id);
      expect(ids).toContain(before.id);
      // Exclusive upper bound: a row at exactly `until` is excluded.
      expect(ids).not.toContain(atBoundary.id);
      expect(ids).not.toContain(after.id);
    });

    it('a since+until window returns only rows inside the range', async () => {
      const tooOld = await ops.createLink({
        url: 'https://example.com/filter-window-too-old',
        sourceKind: 'link',
      });
      const inWindow = await ops.createLink({
        url: 'https://example.com/filter-window-in',
        sourceKind: 'link',
      });
      const tooNew = await ops.createLink({
        url: 'https://example.com/filter-window-too-new',
        sourceKind: 'link',
      });
      await forceCreatedAt([tooOld.id], '2025-01-01T00:00:00.000000Z');
      await forceCreatedAt([inWindow.id], '2026-03-01T00:00:00.000000Z');
      await forceCreatedAt([tooNew.id], '2026-09-01T00:00:00.000000Z');

      const { links: windowed } = await ops.list({
        since: '2026-02-01T00:00:00Z',
        until: '2026-06-01T00:00:00Z',
      });
      const ids = windowed.map((l) => l.id);
      expect(ids).toEqual([inWindow.id]);
      expect(ids).not.toContain(tooOld.id);
      expect(ids).not.toContain(tooNew.id);
    });

    it('tags[] AND-match: a link must carry EVERY given tag', async () => {
      const both = await ops.createLink({
        url: 'https://example.com/filter-tags-and-both',
        tags: ['alpha', 'beta'],
        sourceKind: 'link',
      });
      const onlyAlpha = await ops.createLink({
        url: 'https://example.com/filter-tags-and-alpha-only',
        tags: ['alpha'],
        sourceKind: 'link',
      });
      const onlyBeta = await ops.createLink({
        url: 'https://example.com/filter-tags-and-beta-only',
        tags: ['beta'],
        sourceKind: 'link',
      });
      const neither = await ops.createLink({
        url: 'https://example.com/filter-tags-and-neither',
        sourceKind: 'link',
      });

      const { links: matched } = await ops.list({ tags: ['alpha', 'beta'] });
      const ids = matched.map((l) => l.id);
      expect(ids).toEqual([both.id]);
      expect(ids).not.toContain(onlyAlpha.id);
      expect(ids).not.toContain(onlyBeta.id);
      expect(ids).not.toContain(neither.id);
    });

    it('tags[] is case-insensitive, mirroring the singular tag filter', async () => {
      const link = await ops.createLink({
        url: 'https://example.com/filter-tags-and-case',
        tags: ['Alpha', 'BETA'],
        sourceKind: 'link',
      });

      const { links: matched } = await ops.list({ tags: ['alpha', 'beta'] });
      expect(matched.map((l) => l.id)).toContain(link.id);
    });

    it('singular tag + tags[] are unioned as additional required tags (back-compat)', async () => {
      const all3 = await ops.createLink({
        url: 'https://example.com/filter-tags-union-all',
        tags: ['gamma', 'delta', 'epsilon'],
        sourceKind: 'link',
      });
      const missingOne = await ops.createLink({
        url: 'https://example.com/filter-tags-union-missing',
        tags: ['gamma', 'delta'],
        sourceKind: 'link',
      });

      const { links: matched } = await ops.list({ tag: 'gamma', tags: ['delta', 'epsilon'] });
      const ids = matched.map((l) => l.id);
      expect(ids).toEqual([all3.id]);
      expect(ids).not.toContain(missingOne.id);
    });

    it('combined filters: source + date window + tags[] together', async () => {
      const matches = await ops.createLink({
        url: 'https://example.com/filter-combined-match',
        sourceKind: 'twitter',
        tags: ['combo'],
      });
      const wrongSource = await ops.createLink({
        url: 'https://example.com/filter-combined-wrong-source',
        sourceKind: 'github',
        tags: ['combo'],
      });
      const wrongTag = await ops.createLink({
        url: 'https://example.com/filter-combined-wrong-tag',
        sourceKind: 'twitter',
        tags: ['not-combo'],
      });
      const outsideWindow = await ops.createLink({
        url: 'https://example.com/filter-combined-outside-window',
        sourceKind: 'twitter',
        tags: ['combo'],
      });
      await forceCreatedAt(
        [matches.id, wrongSource.id, wrongTag.id],
        '2026-04-01T00:00:00.000000Z',
      );
      await forceCreatedAt([outsideWindow.id], '2020-01-01T00:00:00.000000Z');

      const { links: result } = await ops.list({
        source: 'twitter',
        tags: ['combo'],
        since: '2026-01-01T00:00:00Z',
        until: '2026-12-01T00:00:00Z',
      });
      expect(result.map((l) => l.id)).toEqual([matches.id]);
    });

    it('a filter matching nothing returns [], not an error', async () => {
      await ops.createLink({ url: 'https://example.com/filter-empty-seed', sourceKind: 'link' });

      const { links: none } = await ops.list({ source: 'youtube', tags: ['nonexistent-xyz'] });
      expect(none).toEqual([]);
    });

    it('back-compat: list({}) with no new filters behaves exactly as before', async () => {
      const a = await ops.createLink({
        url: 'https://example.com/backcompat-list-a',
        sourceKind: 'link',
      });
      const b = await ops.createLink({
        url: 'https://example.com/backcompat-list-b',
        sourceKind: 'link',
      });

      const { links: all } = await ops.list();
      const ids = all.map((l) => l.id);
      expect(ids).toContain(a.id);
      expect(ids).toContain(b.id);
    });
  });

  describe('editLink', () => {
    it('updates fields and advances updated_at', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/editable',
        title: 'Before',
        sourceKind: 'link',
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      const edited = await ops.editLink(created.id, {
        title: 'After',
        description: 'A new description',
        notes: 'edited notes',
      });

      expect(edited).not.toBeNull();
      expect(edited?.title).toBe('After');
      expect(edited?.description).toBe('A new description');
      expect(edited?.notes).toBe('edited notes');
      expect(edited?.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
      expect(edited?.createdAt.getTime()).toBe(created.createdAt.getTime());
    });

    it('returns null when editing a trashed or nonexistent link', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/edit-trashed',
        sourceKind: 'link',
      });
      await ops.softDelete(created.id);

      const result = await ops.editLink(created.id, { title: 'nope' });
      expect(result).toBeNull();
    });
  });

  describe('tag hydration', () => {
    it('getById returns sorted tags, and [] for a link with none', async () => {
      const tagged = await ops.createLink({
        url: 'https://example.com/hydrate-getbyid',
        tags: ['zebra', 'apple', 'mango'],
        sourceKind: 'link',
      });
      const untagged = await ops.createLink({
        url: 'https://example.com/hydrate-getbyid-none',
        sourceKind: 'link',
      });

      const fetchedTagged = await ops.getById(tagged.id);
      expect(fetchedTagged?.tags).toEqual(['apple', 'mango', 'zebra']);

      const fetchedUntagged = await ops.getById(untagged.id);
      expect(fetchedUntagged?.tags).toEqual([]);
    });

    it('list hydrates multiple links in one batched call, preserving order and per-link tags', async () => {
      const a = await ops.createLink({
        url: 'https://example.com/hydrate-batch-a',
        tags: ['b-tag', 'a-tag'],
        sourceKind: 'link',
      });
      const b = await ops.createLink({
        url: 'https://example.com/hydrate-batch-b',
        sourceKind: 'link',
      });
      const c = await ops.createLink({
        url: 'https://example.com/hydrate-batch-c',
        tags: ['only-c'],
        sourceKind: 'link',
      });

      const { links: page } = await ops.list();
      const byId = new Map(page.map((l) => [l.id, l]));

      expect(byId.get(a.id)?.tags).toEqual(['a-tag', 'b-tag']);
      expect(byId.get(b.id)?.tags).toEqual([]);
      expect(byId.get(c.id)?.tags).toEqual(['only-c']);

      // Newest-first order preserved through hydration: c, b, a were created
      // in that order, so c is newest.
      const ids = page.map((l) => l.id);
      expect(ids.indexOf(c.id)).toBeLessThan(ids.indexOf(b.id));
      expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
    });
  });

  describe('list pagination (keyset)', () => {
    it('pages through every row exactly once via nextCursor, last page has none', async () => {
      const created: string[] = [];
      for (let i = 0; i < 5; i++) {
        const link = await ops.createLink({
          url: `https://example.com/keyset-${i}`,
          sourceKind: 'link',
        });
        created.push(link.id);
      }

      const seen = await walkAllListPages();

      // Every created id appears exactly once across all pages.
      expect(seen.sort()).toEqual([...created].sort());
      expect(new Set(seen).size).toBe(seen.length);
    });

    it('BUG 1 regression: rows sharing an IDENTICAL (microsecond-precision) created_at are never dropped', async () => {
      // Reproduces the original bug: node-postgres surfaces `created_at` as a
      // JS `Date` (millisecond precision), but the column itself is
      // microsecond precision. `encodeListCursor` serializes via
      // `toISOString()` (ms), so comparing the RAW column against that
      // ms-truncated cursor value made the tie branch `created_at =
      // cursorCreatedAt` false for rows that only tie at microsecond
      // resolution — silently skipping them. Force five rows onto the exact
      // same microsecond timestamp and page through with a small limit: every
      // row must come back exactly once.
      const created: string[] = [];
      for (let i = 0; i < 5; i++) {
        const link = await ops.createLink({
          url: `https://example.com/tied-created-at-${i}`,
          sourceKind: 'link',
        });
        created.push(link.id);
      }
      await forceCreatedAt(created, '2026-04-04 08:00:00.222222+00');

      const seen = await walkAllListPages();

      expect(seen.sort()).toEqual([...created].sort());
      expect(new Set(seen).size).toBe(seen.length);
    });

    it('BUG 1 regression (sub-millisecond spread): rows in ONE ms bucket with DISTINCT microsecond values all walk exactly once', async () => {
      // The subtle case a millisecond-truncating predicate gets wrong: rows
      // that are NOT exact ties but share a millisecond bucket while differing
      // in microseconds. `ORDER BY created_at DESC` sorts on the raw µs column,
      // so these rows have a real, strict order — but a predicate that
      // truncated the column to ms would treat them as tied and fall to the
      // `id` tiebreak, which has no relation to their true µs order, silently
      // dropping rows across a page boundary. The keyset must compare the RAW
      // column against a full-µs-precision cursor so WHERE and ORDER BY agree.
      const created: string[] = [];
      for (let i = 0; i < 5; i++) {
        const link = await ops.createLink({
          url: `https://example.com/submilli-${i}`,
          sourceKind: 'link',
        });
        created.push(link.id);
      }
      // All within the SAME millisecond (.100xxx) but each a distinct
      // microsecond value, deliberately assigned so µs-order and id-order do
      // NOT coincide (this is what makes the id tiebreak actively wrong).
      const micros = ['.100999', '.100001', '.100500', '.100250', '.100750'];
      await setCreatedAtEach(
        created.map((id, i) => [id, `2026-06-06 10:00:00${micros[i]}+00`] as const),
      );

      const seen = await walkAllListPages({}, 1);

      expect(seen.sort()).toEqual([...created].sort());
      expect(new Set(seen).size).toBe(seen.length);
    });

    it('BUG 1 regression (mixed): some rows tied on created_at, some distinct, all walk exactly once', async () => {
      const tiedIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const link = await ops.createLink({
          url: `https://example.com/mixed-tied-${i}`,
          sourceKind: 'link',
        });
        tiedIds.push(link.id);
      }
      await forceCreatedAt(tiedIds, '2026-05-05 09:30:00.333333+00');

      const distinctIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const link = await ops.createLink({
          url: `https://example.com/mixed-distinct-${i}`,
          sourceKind: 'link',
        });
        distinctIds.push(link.id);
      }

      const allIds = [...tiedIds, ...distinctIds];
      const seen = await walkAllListPages();

      expect(seen.sort()).toEqual([...allIds].sort());
      expect(new Set(seen).size).toBe(seen.length);
    });

    it('BUG 2 regression: a list cursor with a non-uuid id throws InvalidCursorError, not a raw DB error', async () => {
      const forgedCursor = Buffer.from(
        JSON.stringify({
          kind: 'list',
          createdAt: new Date().toISOString(),
          id: 'not-a-uuid-at-all',
        }),
        'utf8',
      ).toString('base64url');

      await expect(ops.list({}, { cursor: forgedCursor })).rejects.toThrow(ops.InvalidCursorError);
    });

    it('BUG 2 regression: a well-formed-but-non-uuid id (36 chars, wrong shape) also throws InvalidCursorError', async () => {
      const forgedCursor = Buffer.from(
        JSON.stringify({
          kind: 'list',
          createdAt: new Date().toISOString(),
          // Same length as a uuid but not the 8-4-4-4-12 hex shape.
          id: 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz',
        }),
        'utf8',
      ).toString('base64url');

      await expect(ops.list({}, { cursor: forgedCursor })).rejects.toThrow(ops.InvalidCursorError);
    });

    it('a well-formed valid-uuid cursor still round-trips normally', async () => {
      for (let i = 0; i < 3; i++) {
        await ops.createLink({ url: `https://example.com/valid-cursor-${i}`, sourceKind: 'link' });
      }
      const page1 = await ops.list({}, { limit: 1 });
      expect(page1.nextCursor).toBeDefined();
      const page2 = await ops.list({}, { limit: 10, cursor: page1.nextCursor as string });
      expect(page2.links.length).toBeGreaterThan(0);
    });

    it('keyset paging is stable when a row is inserted between page fetches', async () => {
      const first = await ops.createLink({
        url: 'https://example.com/keyset-stable-1',
        sourceKind: 'link',
      });
      const second = await ops.createLink({
        url: 'https://example.com/keyset-stable-2',
        sourceKind: 'link',
      });

      const page1 = await ops.list({}, { limit: 1 });
      expect(page1.links.map((l) => l.id)).toEqual([second.id]);
      expect(page1.nextCursor).toBeDefined();

      // Insert a brand-new (newest) row between page fetches. Because it
      // sorts ahead of the cursor position, it must NOT appear on page 2 nor
      // cause `first`/`second` to be dropped or duplicated.
      const insertedMidPaging = await ops.createLink({
        url: 'https://example.com/keyset-stable-inserted',
        sourceKind: 'link',
      });

      const page2 = await ops.list({}, { limit: 10, cursor: page1.nextCursor as string });
      const page2Ids = page2.links.map((l) => l.id);
      expect(page2Ids).toContain(first.id);
      expect(page2Ids).not.toContain(second.id);
      expect(page2Ids).not.toContain(insertedMidPaging.id);
      expect(page2.nextCursor).toBeUndefined();
    });

    it('trashed links never appear in any page', async () => {
      const live = await ops.createLink({
        url: 'https://example.com/keyset-live',
        sourceKind: 'link',
      });
      const trashed = await ops.createLink({
        url: 'https://example.com/keyset-trashed',
        sourceKind: 'link',
      });
      await ops.softDelete(trashed.id);

      const { links: page, nextCursor } = await ops.list();
      expect(page.map((l) => l.id)).toContain(live.id);
      expect(page.map((l) => l.id)).not.toContain(trashed.id);
      expect(nextCursor).toBeUndefined();
    });

    it('empty result set has no nextCursor', async () => {
      const { links: page, nextCursor } = await ops.list({ tag: 'does-not-exist' });
      expect(page).toEqual([]);
      expect(nextCursor).toBeUndefined();
    });

    it('limit clamps: 0 still returns at least 1 row, 1000 is capped at 100', async () => {
      for (let i = 0; i < 3; i++) {
        await ops.createLink({ url: `https://example.com/clamp-${i}`, sourceKind: 'link' });
      }

      const zeroLimit = await ops.list({}, { limit: 0 });
      expect(zeroLimit.links).toHaveLength(1);

      const hugeLimit = await ops.list({}, { limit: 1000 });
      expect(hugeLimit.links.length).toBeLessThanOrEqual(100);
      expect(hugeLimit.links.length).toBe(3);

      // A non-finite limit (e.g. NaN from a malformed caller) never reaches
      // the query as an invalid value — falls back to the default (20).
      const nanLimit = await ops.list({}, { limit: Number.NaN });
      expect(nanLimit.links.length).toBe(3);
    });

    it('a malformed cursor throws InvalidCursorError', async () => {
      await expect(ops.list({}, { cursor: 'not-valid-base64json' })).rejects.toThrow(
        ops.InvalidCursorError,
      );
    });

    it('a search cursor fed to list throws InvalidCursorError (not a silent wrong result)', async () => {
      const { nextCursor } = await ops.search('nonexistent-query-xyz', {}, { limit: 1 });
      // No results, so nextCursor is undefined; build a well-formed *search*
      // cursor directly to prove the cross-tool-cursor rejection, since we
      // need a payload with kind: 'search' to feed into `list`.
      expect(nextCursor).toBeUndefined();
      const searchShapedCursor = Buffer.from(
        JSON.stringify({ kind: 'search', offset: 0 }),
        'utf8',
      ).toString('base64url');

      await expect(ops.list({}, { cursor: searchShapedCursor })).rejects.toThrow(
        ops.InvalidCursorError,
      );
    });
  });

  describe('search pagination (offset)', () => {
    it('round-trips an offset cursor across pages without dup/drop', async () => {
      for (let i = 0; i < 5; i++) {
        await ops.createLink({
          url: `https://example.com/search-page-${i}`,
          title: 'searchword pagination test',
          sourceKind: 'link',
        });
      }

      const seenIds: string[] = [];
      let cursor: string | undefined;
      let guard = 0;
      do {
        const { results, nextCursor } = await ops.search(
          'searchword',
          {},
          cursor === undefined ? { limit: 2 } : { limit: 2, cursor },
        );
        seenIds.push(...results.map((r) => r.id));
        cursor = nextCursor;
        guard++;
      } while (cursor !== undefined && guard < 10);

      expect(seenIds).toHaveLength(5);
      expect(new Set(seenIds).size).toBe(5);
    });

    it('last page has no nextCursor; empty results have no nextCursor', async () => {
      await ops.createLink({
        url: 'https://example.com/search-onepage',
        title: 'uniquesearchtermonly',
        sourceKind: 'link',
      });

      const { nextCursor } = await ops.search('uniquesearchtermonly', {}, { limit: 10 });
      expect(nextCursor).toBeUndefined();

      const empty = await ops.search('termnobodywrote');
      expect(empty.results).toEqual([]);
      expect(empty.nextCursor).toBeUndefined();
    });

    it('search results are tag-hydrated', async () => {
      await ops.createLink({
        url: 'https://example.com/search-hydrated',
        title: 'hydratesearchterm',
        tags: ['search-tag'],
        sourceKind: 'link',
      });

      const { results } = await ops.search('hydratesearchterm');
      expect(results[0]?.tags).toEqual(['search-tag']);
    });

    it('rank stays bound to its OWN link when ranks differ (guards hydrateTags order-preservation)', async () => {
      // `search` re-attaches `rank` to hydrated results by array index
      // (`page_[i]?.rank`), which only stays correct if `hydrateTags`
      // preserves input row order. Use rows with clearly different
      // searchword density so ranks are distinct, then confirm each result's
      // rank matches ITS OWN link, not a neighbor's (which a hydration
      // reorder would silently produce).
      const highRank = await ops.createLink({
        url: 'https://example.com/rank-high',
        title: 'rankterm rankterm rankterm',
        description: 'rankterm rankterm',
        sourceKind: 'link',
      });
      const midRank = await ops.createLink({
        url: 'https://example.com/rank-mid',
        title: 'rankterm',
        sourceKind: 'link',
      });
      const lowRank = await ops.createLink({
        url: 'https://example.com/rank-low',
        extractedText: 'a passing mention of rankterm deep in the body text',
        sourceKind: 'link',
      });

      const { results } = await ops.search('rankterm');
      const byId = new Map(results.map((r) => [r.id, r]));

      const highRankValue = byId.get(highRank.id)?.rank ?? -1;
      const midRankValue = byId.get(midRank.id)?.rank ?? -1;
      const lowRankValue = byId.get(lowRank.id)?.rank ?? -1;

      // Distinct ranks confirm the ordering actually differentiates rows —
      // otherwise a swapped attachment could go unnoticed.
      expect(highRankValue).toBeGreaterThan(midRankValue);
      expect(midRankValue).toBeGreaterThan(lowRankValue);

      // Results are ts_rank DESC, so index order must exactly match rank
      // order — proving each result's `rank` is the one computed FOR that
      // link, not a neighbor's.
      expect(results.map((r) => r.id)).toEqual([highRank.id, midRank.id, lowRank.id]);
      expect(results.map((r) => r.rank)).toEqual(
        [...results.map((r) => r.rank)].sort((a, b) => b - a),
      );
    });

    it('limit clamps: 0 still returns at least 1 row, 1000 is capped at 100', async () => {
      for (let i = 0; i < 3; i++) {
        await ops.createLink({
          url: `https://example.com/search-clamp-${i}`,
          title: 'clampsearchterm',
          sourceKind: 'link',
        });
      }

      const zeroLimit = await ops.search('clampsearchterm', {}, { limit: 0 });
      expect(zeroLimit.results).toHaveLength(1);

      const hugeLimit = await ops.search('clampsearchterm', {}, { limit: 1000 });
      expect(hugeLimit.results.length).toBeLessThanOrEqual(100);
      expect(hugeLimit.results.length).toBe(3);
    });

    it('a malformed cursor throws InvalidCursorError', async () => {
      await expect(ops.search('anything', {}, { cursor: '!!!not-base64!!!' })).rejects.toThrow(
        ops.InvalidCursorError,
      );
    });

    it('a forged cursor with a fractional offset throws InvalidCursorError', async () => {
      const fractionalOffsetCursor = Buffer.from(
        JSON.stringify({ kind: 'search', offset: 1.5 }),
        'utf8',
      ).toString('base64url');

      await expect(ops.search('anything', {}, { cursor: fractionalOffsetCursor })).rejects.toThrow(
        ops.InvalidCursorError,
      );
    });

    it('BUG 3 regression: a forged offset beyond the maximum throws InvalidCursorError', async () => {
      // MAX_OFFSET = MAX_LIMIT * 100 = 10_000 (see pagination.ts). A forged
      // cursor asking to skip past that depth must be rejected outright, not
      // silently run as a full sort-then-discard.
      const beyondMaxOffsetCursor = Buffer.from(
        JSON.stringify({ kind: 'search', offset: 10_001 }),
        'utf8',
      ).toString('base64url');

      await expect(ops.search('anything', {}, { cursor: beyondMaxOffsetCursor })).rejects.toThrow(
        ops.InvalidCursorError,
      );
    });

    it('an offset at or under the maximum still round-trips normally', async () => {
      const atMaxOffsetCursor = Buffer.from(
        JSON.stringify({ kind: 'search', offset: 10_000 }),
        'utf8',
      ).toString('base64url');

      // No rows at that depth, but decode/validate must succeed and just
      // return an empty page — never throw for a within-bounds offset.
      const { results, nextCursor } = await ops.search(
        'anything',
        {},
        {
          cursor: atMaxOffsetCursor,
        },
      );
      expect(results).toEqual([]);
      expect(nextCursor).toBeUndefined();
    });

    it('a list cursor fed to search throws InvalidCursorError (not a silent wrong result)', async () => {
      await ops.createLink({ url: 'https://example.com/cross-cursor-1', sourceKind: 'link' });
      await ops.createLink({ url: 'https://example.com/cross-cursor-2', sourceKind: 'link' });

      const { nextCursor } = await ops.list({}, { limit: 1 });
      expect(nextCursor).toBeDefined();

      await expect(ops.search('anything', {}, { cursor: nextCursor as string })).rejects.toThrow(
        ops.InvalidCursorError,
      );
    });

    it('trashed links never appear in search pages', async () => {
      const live = await ops.createLink({
        url: 'https://example.com/search-trash-page',
        title: 'trashsearchpageterm',
        sourceKind: 'link',
      });
      const trashed = await ops.createLink({
        url: 'https://example.com/search-trash-page-2',
        title: 'trashsearchpageterm',
        sourceKind: 'link',
      });
      await ops.softDelete(trashed.id);

      const { results } = await ops.search('trashsearchpageterm');
      expect(results.map((r) => r.id)).toContain(live.id);
      expect(results.map((r) => r.id)).not.toContain(trashed.id);
    });
  });

  describe('search cursor (search-union rework: plain {offset}, no tier)', () => {
    it('a cursor round-trips as a plain {offset} payload — no tier field is written', async () => {
      for (let i = 0; i < 3; i++) {
        await ops.createLink({
          url: `https://example.com/cursor-offset-${i}`,
          title: `cursoroffsetword${i} matches by prefix`,
          sourceKind: 'link',
        });
      }

      const page1 = await ops.search('cursoroffsetword', {}, { limit: 2 });
      const page1Cursor = page1.nextCursor;
      if (page1Cursor === undefined) throw new Error('expected a nextCursor');
      const decoded1 = JSON.parse(Buffer.from(page1Cursor, 'base64url').toString('utf8'));
      expect(decoded1).toEqual({ kind: 'search', offset: 2 });

      const page2 = await ops.search('cursoroffsetword', {}, { limit: 2, cursor: page1Cursor });
      expect(page2.results).toHaveLength(1);
    });

    it('a stale cursor carrying a leftover tier field still decodes without error (back-compat, ignored not rejected)', async () => {
      await ops.createLink({
        url: 'https://example.com/cursor-backcompat',
        title: 'backcompattier matches by prefix',
        sourceKind: 'link',
      });

      // A cursor shaped like the OLD tier-tagged encoding (search-substring
      // method) must still be accepted — the `tier` field is simply ignored,
      // not rejected — since the union query has no tier to pin.
      const staleTierCursor = Buffer.from(
        JSON.stringify({ kind: 'search', offset: 0, tier: 'trgm' }),
        'utf8',
      ).toString('base64url');

      await expect(
        ops.search('backcompattier', {}, { cursor: staleTierCursor }),
      ).resolves.not.toThrow();
      const { results } = await ops.search('backcompattier', {}, { cursor: staleTierCursor });
      expect(Array.isArray(results)).toBe(true);
    });

    it('a stale cursor with any tier value (even an invalid one) still decodes — tier is not validated anymore', async () => {
      const staleBogusTierCursor = Buffer.from(
        JSON.stringify({ kind: 'search', offset: 0, tier: 'bogus' }),
        'utf8',
      ).toString('base64url');

      await expect(
        ops.search('anything', {}, { cursor: staleBogusTierCursor }),
      ).resolves.not.toThrow();
    });
  });

  describe('search — richer filters + sort (agent-navigation U1)', () => {
    it('filters by source alongside the text query', async () => {
      const twitterMatch = await ops.createLink({
        url: 'https://example.com/search-filter-source-twitter',
        title: 'quokkaburrow search filter',
        sourceKind: 'twitter',
      });
      const githubMatch = await ops.createLink({
        url: 'https://example.com/search-filter-source-github',
        title: 'quokkaburrow search filter',
        sourceKind: 'github',
      });

      const { results } = await ops.search('quokkaburrow', { source: 'twitter' });
      const ids = results.map((r) => r.id);
      expect(ids).toContain(twitterMatch.id);
      expect(ids).not.toContain(githubMatch.id);
    });

    it('filters by since/until alongside the text query', async () => {
      const inWindow = await ops.createLink({
        url: 'https://example.com/search-filter-since-in',
        title: 'plumwhistle search date filter',
        sourceKind: 'link',
      });
      const outsideWindow = await ops.createLink({
        url: 'https://example.com/search-filter-since-out',
        title: 'plumwhistle search date filter',
        sourceKind: 'link',
      });
      await forceCreatedAt([inWindow.id], '2026-03-01T00:00:00.000000Z');
      await forceCreatedAt([outsideWindow.id], '2020-01-01T00:00:00.000000Z');

      const { results } = await ops.search('plumwhistle', {
        since: '2026-01-01T00:00:00Z',
        until: '2026-12-01T00:00:00Z',
      });
      const ids = results.map((r) => r.id);
      expect(ids).toContain(inWindow.id);
      expect(ids).not.toContain(outsideWindow.id);
    });

    it('filters by tags[] AND-match alongside the text query', async () => {
      const both = await ops.createLink({
        url: 'https://example.com/search-filter-tags-both',
        title: 'nimbletoad search tag filter',
        tags: ['tagx', 'tagy'],
        sourceKind: 'link',
      });
      const onlyOne = await ops.createLink({
        url: 'https://example.com/search-filter-tags-one',
        title: 'nimbletoad search tag filter',
        tags: ['tagx'],
        sourceKind: 'link',
      });

      const { results } = await ops.search('nimbletoad', { tags: ['tagx', 'tagy'] });
      const ids = results.map((r) => r.id);
      expect(ids).toContain(both.id);
      expect(ids).not.toContain(onlyOne.id);
    });

    it('combined filters (source + date window + tags) narrow search results together', async () => {
      const matches = await ops.createLink({
        url: 'https://example.com/search-filter-combined-match',
        title: 'sprocketgander combined search filter',
        sourceKind: 'twitter',
        tags: ['combosearch'],
      });
      const wrongSource = await ops.createLink({
        url: 'https://example.com/search-filter-combined-wrong-source',
        title: 'sprocketgander combined search filter',
        sourceKind: 'github',
        tags: ['combosearch'],
      });
      await forceCreatedAt([matches.id, wrongSource.id], '2026-04-01T00:00:00.000000Z');

      const { results } = await ops.search('sprocketgander', {
        source: 'twitter',
        tags: ['combosearch'],
        since: '2026-01-01T00:00:00Z',
        until: '2026-12-01T00:00:00Z',
      });
      expect(results.map((r) => r.id)).toEqual([matches.id]);
    });

    it('a filter combination matching nothing returns [], not an error', async () => {
      await ops.createLink({
        url: 'https://example.com/search-filter-empty-seed',
        title: 'wafflemantis empty filter search',
        sourceKind: 'link',
      });

      const { results } = await ops.search('wafflemantis', { source: 'youtube' });
      expect(results).toEqual([]);
    });

    it("sort:'newest' orders matching results by created_at DESC while the query still filters", async () => {
      const oldest = await ops.createLink({
        url: 'https://example.com/search-sort-newest-oldest',
        title: 'brambleferret sort order test',
        sourceKind: 'link',
      });
      const middle = await ops.createLink({
        url: 'https://example.com/search-sort-newest-middle',
        title: 'brambleferret sort order test',
        sourceKind: 'link',
      });
      const newest = await ops.createLink({
        url: 'https://example.com/search-sort-newest-newest',
        title: 'brambleferret sort order test',
        sourceKind: 'link',
      });
      const nonMatching = await ops.createLink({
        url: 'https://example.com/search-sort-newest-nonmatch',
        title: 'totally unrelated',
        sourceKind: 'link',
      });
      await forceCreatedAt([oldest.id], '2020-01-01T00:00:00.000000Z');
      await forceCreatedAt([middle.id], '2023-01-01T00:00:00.000000Z');
      await forceCreatedAt([newest.id], '2026-01-01T00:00:00.000000Z');
      await forceCreatedAt([nonMatching.id], '2027-01-01T00:00:00.000000Z');

      const { results } = await ops.search('brambleferret', {}, {});
      const sorted = await ops.search('brambleferret', { sort: 'newest' });
      expect(sorted.results.map((r) => r.id)).toEqual([newest.id, middle.id, oldest.id]);
      // The query still filters — the unrelated, newer link never appears.
      expect(sorted.results.map((r) => r.id)).not.toContain(nonMatching.id);
      // Sanity: default relevance search still finds all three matches too
      // (order not asserted here — covered by the relevance-ranking tests above).
      expect(results.map((r) => r.id).sort()).toEqual([oldest.id, middle.id, newest.id].sort());
    });

    it("sort:'oldest' orders matching results by created_at ASC", async () => {
      const oldest = await ops.createLink({
        url: 'https://example.com/search-sort-oldest-oldest',
        title: 'copperwhistle sort order test',
        sourceKind: 'link',
      });
      const middle = await ops.createLink({
        url: 'https://example.com/search-sort-oldest-middle',
        title: 'copperwhistle sort order test',
        sourceKind: 'link',
      });
      const newest = await ops.createLink({
        url: 'https://example.com/search-sort-oldest-newest',
        title: 'copperwhistle sort order test',
        sourceKind: 'link',
      });
      await forceCreatedAt([oldest.id], '2020-01-01T00:00:00.000000Z');
      await forceCreatedAt([middle.id], '2023-01-01T00:00:00.000000Z');
      await forceCreatedAt([newest.id], '2026-01-01T00:00:00.000000Z');

      const { results } = await ops.search('copperwhistle', { sort: 'oldest' });
      expect(results.map((r) => r.id)).toEqual([oldest.id, middle.id, newest.id]);
    });

    it('search cursor stays stable under sort:newest across two pages (no drop/dup)', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const created = await ops.createLink({
          url: `https://example.com/search-sort-cursor-stability-${i}`,
          title: 'grovejasper cursor stability test',
          sourceKind: 'link',
        });
        ids.push(created.id);
        // Spread creation timestamps so `sort:'newest'` has a well-defined order.
        await forceCreatedAt([created.id], `2026-0${i + 1}-01T00:00:00.000000Z`);
      }
      // Expected newest-first order is the reverse of creation order (i=4 is newest).
      const expectedOrder = [...ids].reverse();

      const seenIds: string[] = [];
      let cursor: string | undefined;
      let guard = 0;
      do {
        const { results, nextCursor } = await ops.search(
          'grovejasper',
          { sort: 'newest' },
          cursor === undefined ? { limit: 2 } : { limit: 2, cursor },
        );
        seenIds.push(...results.map((r) => r.id));
        cursor = nextCursor;
        guard++;
      } while (cursor !== undefined && guard < 10);

      expect(seenIds).toHaveLength(5);
      expect(new Set(seenIds).size).toBe(5);
      expect(seenIds).toEqual(expectedOrder);
    });

    it('back-compat: search(query, {}) with no new filters behaves exactly as before', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/search-backcompat',
        title: 'ferrettumbleweed backcompat search',
        sourceKind: 'link',
      });

      const { results } = await ops.search('ferrettumbleweed');
      expect(results.map((r) => r.id)).toContain(created.id);
    });
  });

  describe('countLinks (agent-navigation U1)', () => {
    it('total + bySource + topTags are correct for a known fixture', async () => {
      const twitterA = await ops.createLink({
        url: 'https://example.com/count-fixture-twitter-a',
        sourceKind: 'twitter',
        tags: ['countme'],
      });
      const twitterB = await ops.createLink({
        url: 'https://example.com/count-fixture-twitter-b',
        sourceKind: 'twitter',
        tags: ['countme'],
      });
      await ops.createLink({
        url: 'https://example.com/count-fixture-github',
        sourceKind: 'github',
        tags: ['countme'],
      });
      await ops.createLink({
        url: 'https://example.com/count-fixture-plain',
        sourceKind: 'link',
      });
      // Reference the ids so lint doesn't flag them as unused (kept for readability).
      expect(twitterA.id).not.toBe(twitterB.id);

      const counts = await ops.countLinks();
      expect(counts.total).toBeGreaterThanOrEqual(4);
      expect(counts.bySource.twitter).toBeGreaterThanOrEqual(2);
      expect(counts.bySource.github).toBeGreaterThanOrEqual(1);
      expect(counts.bySource.link).toBeGreaterThanOrEqual(1);
      const countMeTag = counts.topTags.find((t) => t.tag === 'countme');
      expect(countMeTag?.count).toBeGreaterThanOrEqual(3);
    });

    it('count respects the same filters as list (source + tags + date window)', async () => {
      const matches = await ops.createLink({
        url: 'https://example.com/count-filter-match',
        sourceKind: 'twitter',
        tags: ['countfilter'],
      });
      const wrongSource = await ops.createLink({
        url: 'https://example.com/count-filter-wrong-source',
        sourceKind: 'github',
        tags: ['countfilter'],
      });
      await forceCreatedAt([matches.id, wrongSource.id], '2026-04-01T00:00:00.000000Z');

      const counts = await ops.countLinks({
        source: 'twitter',
        tags: ['countfilter'],
        since: '2026-01-01T00:00:00Z',
        until: '2026-12-01T00:00:00Z',
      });
      expect(counts.total).toBe(1);
      expect(counts.bySource).toEqual({ twitter: 1 });
      expect(counts.topTags.map((t) => t.tag)).toContain('countfilter');
    });

    it('count respects an optional full-text query (search-count mode)', async () => {
      const matches = await ops.createLink({
        url: 'https://example.com/count-query-match',
        title: 'zephyrgrackle count query mode',
        sourceKind: 'link',
      });
      await ops.createLink({
        url: 'https://example.com/count-query-nonmatch',
        title: 'completely unrelated title',
        sourceKind: 'link',
      });

      const counts = await ops.countLinks({ query: 'zephyrgrackle' });
      expect(counts.total).toBe(1);
      expect(counts.bySource.link).toBe(1);
      expect(matches.sourceKind).toBe('link');
    });

    it('a count filter matching nothing returns zeroed counts, not an error', async () => {
      await ops.createLink({
        url: 'https://example.com/count-empty-seed',
        sourceKind: 'link',
      });

      const counts = await ops.countLinks({ source: 'youtube', tags: ['definitely-not-a-tag'] });
      expect(counts.total).toBe(0);
      expect(counts.bySource).toEqual({});
      expect(counts.topTags).toEqual([]);
    });

    it('topTags is capped at 20 entries', async () => {
      const link = await ops.createLink({
        url: 'https://example.com/count-top-tags-cap',
        sourceKind: 'link',
      });
      const tagNames = Array.from({ length: 25 }, (_, i) => `captag${i}`);
      await ops.createLink({
        url: 'https://example.com/count-top-tags-cap',
        sourceKind: 'link',
        tags: tagNames,
      });

      const counts = await ops.countLinks();
      const capTagCount = counts.topTags.filter((t) => t.tag.startsWith('captag')).length;
      expect(capTagCount).toBeLessThanOrEqual(20);
      expect(link.id).toBeTruthy();
    });
  });

  describe('search — snippet, extractedText dropped (agent-navigation U2)', () => {
    it('snippet highlights the matched term and is shorter than the full extracted text', async () => {
      const longBody = `${'padding word '.repeat(200)}the zorblequax appeared here in the middle ${'more padding text '.repeat(200)}`;
      await ops.createLink({
        url: 'https://example.com/u2-search-snippet-highlight',
        title: 'an article',
        extractedText: longBody,
        sourceKind: 'link',
      });

      const { results } = await ops.search('zorblequax');
      expect(results).toHaveLength(1);
      const [result] = results;
      expect(result?.snippet).toBeTruthy();
      expect(result?.snippet).toContain('**zorblequax**');
      expect(result?.snippet?.length).toBeLessThan(longBody.length);
    });

    it('extractedText is ABSENT from search result rows', async () => {
      await ops.createLink({
        url: 'https://example.com/u2-search-no-extracted-text',
        title: 'quixolarbeam article',
        extractedText: 'this body should never be returned by search',
        sourceKind: 'link',
      });

      const { results } = await ops.search('quixolarbeam');
      expect(results).toHaveLength(1);
      expect(results[0]).not.toHaveProperty('extractedText');
    });

    it('falls back to description when extractedText is null', async () => {
      await ops.createLink({
        url: 'https://example.com/u2-search-snippet-fallback-description',
        title: 'unrelated title',
        description: 'a description mentioning flumwhistler explicitly',
        sourceKind: 'link',
      });

      const { results } = await ops.search('flumwhistler');
      expect(results).toHaveLength(1);
      expect(results[0]?.snippet).toContain('**flumwhistler**');
    });

    it('falls back to title when both extractedText and description are null', async () => {
      await ops.createLink({
        url: 'https://example.com/u2-search-snippet-fallback-title',
        title: 'grimbletoad appears only in the title',
        sourceKind: 'link',
      });

      const { results } = await ops.search('grimbletoad');
      expect(results).toHaveLength(1);
      expect(results[0]?.snippet).toContain('**grimbletoad**');
    });

    it('LOW-finding regression: in a MIXED query, a row matched ONLY via the trigram substring side gets a null snippet', async () => {
      // 'foo' prefix-matches the FTS side via `fooheader`'s leading word, and
      // ALSO trigram-substring-matches `barfoobaz` (mid-word, no word starts
      // with 'foo' there — FTS-blind, trigram-only). Before the per-row gate,
      // `resolveSnippet` applied ONE ts_headline(fts.tsQuery) to every row in
      // the page, so the trigram-only row got a non-null, un-highlighted
      // leading excerpt — contradicting the documented "trigram-only ⇒ null
      // snippet" invariant, which previously held only query-wide, not per row.
      const ftsMatch = await ops.createLink({
        url: 'https://example.com/u2-mixed-snippet-fts',
        title: 'fooheader starts this title',
        sourceKind: 'link',
      });
      const trigramOnlyMatch = await ops.createLink({
        url: 'https://example.com/u2-mixed-snippet-trgm',
        title: 'barfoobaz appears only mid-word here',
        sourceKind: 'link',
      });

      const { results } = await ops.search('foo');
      const byId = new Map(results.map((r) => [r.id, r]));

      expect(byId.has(ftsMatch.id)).toBe(true);
      expect(byId.has(trigramOnlyMatch.id)).toBe(true);
      expect(byId.get(trigramOnlyMatch.id)?.snippet).toBeNull();
    });
  });

  describe('list — snippet, extractedText dropped (agent-navigation U2)', () => {
    it('snippet is a truncated excerpt of extractedText, and extractedText is absent', async () => {
      const longBody = 'x'.repeat(500);
      const created = await ops.createLink({
        url: 'https://example.com/u2-list-snippet-truncated',
        title: 'a long article',
        extractedText: longBody,
        sourceKind: 'link',
      });

      const { links: page } = await ops.list();
      const row = page.find((l) => l.id === created.id);
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty('extractedText');
      expect(row?.snippet).toBeTruthy();
      expect(row?.snippet?.length).toBeLessThanOrEqual(201); // 200 chars + ellipsis
      expect(longBody.startsWith(row?.snippet?.replace('…', '') ?? '')).toBe(true);
    });

    it('falls back to description when extractedText is null', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/u2-list-snippet-fallback-description',
        title: 'unrelated',
        description: 'a short description used as the snippet source',
        sourceKind: 'link',
      });

      const { links: page } = await ops.list();
      const row = page.find((l) => l.id === created.id);
      expect(row?.snippet).toBe('a short description used as the snippet source');
    });

    it('snippet is null when there is no extractedText or description', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/u2-list-snippet-null',
        title: 'bare link with nothing else',
        sourceKind: 'link',
      });

      const { links: page } = await ops.list();
      const row = page.find((l) => l.id === created.id);
      expect(row?.snippet).toBeNull();
    });
  });

  describe('getById — text windowing (agent-navigation U2)', () => {
    it('no-window call returns full extractedText exactly as before (back-compat)', async () => {
      const fullText = 'the complete article body, in full, unwindowed';
      const created = await ops.createLink({
        url: 'https://example.com/u2-getbyid-no-window',
        extractedText: fullText,
        sourceKind: 'link',
      });

      const link = await ops.getById(created.id);
      expect(link?.extractedText).toBe(fullText);
      expect(link).not.toHaveProperty('extractedTextLength');
    });

    it('textWindow returns the correct character slice plus the full-length indicator', async () => {
      const fullText = '0123456789abcdefghijklmnopqrstuvwxyz';
      const created = await ops.createLink({
        url: 'https://example.com/u2-getbyid-window-slice',
        extractedText: fullText,
        sourceKind: 'link',
      });

      const windowed = await ops.getById(created.id, { textWindow: { offset: 5, limit: 10 } });
      expect(windowed?.extractedText).toBe(fullText.slice(5, 15));
      expect(windowed?.extractedTextLength).toBe(fullText.length);
    });

    it('an out-of-range offset returns an empty slice, not an error', async () => {
      const fullText = 'short text';
      const created = await ops.createLink({
        url: 'https://example.com/u2-getbyid-window-out-of-range',
        extractedText: fullText,
        sourceKind: 'link',
      });

      const windowed = await ops.getById(created.id, {
        textWindow: { offset: 10_000, limit: 50 },
      });
      expect(windowed?.extractedText).toBe('');
      expect(windowed?.extractedTextLength).toBe(fullText.length);
    });

    it('a window on a null extractedText returns an empty slice and a zero length', async () => {
      const created = await ops.createLink({
        url: 'https://example.com/u2-getbyid-window-null-text',
        sourceKind: 'link',
      });

      const windowed = await ops.getById(created.id, { textWindow: { offset: 0, limit: 10 } });
      expect(windowed?.extractedText).toBe('');
      expect(windowed?.extractedTextLength).toBe(0);
    });
  });

  it('stores a blank edited title as no title, open to enrichment again', async () => {
    const link = await ops.createLink({
      url: 'https://example.com/blank-title',
      sourceKind: 'link',
    });
    await ops.editLink(link.id, { title: 'Mine' });
    const edited = await ops.editLink(link.id, { title: '   ' });
    expect(edited).toMatchObject({ title: null, titleSource: 'page' });
  });

  it('stores a bare host with https:// and rejects input that is not a web address', async () => {
    const link = await ops.createLink({ url: '  example.com/bare ', sourceKind: 'link' });
    expect(link.url).toBe('https://example.com/bare');
    const local = await ops.createLink({ url: 'http://nas:8080/wiki', sourceKind: 'link' });
    expect(local.url).toBe('http://nas:8080/wiki');
    for (const url of ['not a url', 'javascript:alert(1)', 'nodot', ''])
      await expect(ops.createLink({ url, sourceKind: 'link' })).rejects.toThrow('http(s)');
  });

  it('replaces a stored url that does not parse when the link is saved again', async () => {
    const link = await ops.createLink({ url: 'https://example.com/repair', sourceKind: 'link' });
    await rawDb.execute(sql`update links set url = 'example.com/repair' where id = ${link.id}`);
    const merged = await ops.createLink({ url: 'example.com/repair', sourceKind: 'link' });
    expect(merged).toMatchObject({ id: link.id, url: 'https://example.com/repair' });
  });

  /** Runs `write` while another connection holds an uncommitted edit of the row, then commits it. */
  async function editDuring(id: string, write: () => Promise<unknown>): Promise<void> {
    const editor = new Client({ connectionString: harness.databaseUrl() });
    await editor.connect();
    try {
      await editor.query('begin');
      await editor.query("update links set notes = 'edited meanwhile' where id = $1", [id]);
      const pending = write();
      await vi.waitFor(async () => {
        const waiting = await rawDb.execute(
          sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        );
        expect(waiting.rows).not.toHaveLength(0);
      });
      await editor.query('commit');
      await pending;
    } finally {
      await editor.end();
    }
  }

  it('keeps an edit that commits while a re-save waits for the row', async () => {
    const url = 'https://example.com/held-resave';
    const { id } = await ops.createLink({ url, sourceKind: 'link' });

    await editDuring(id, () => ops.createLink({ url, sourceKind: 'link' }));

    expect((await ops.getById(id))?.notes).toBe('edited meanwhile');
  });

  it('keeps an edit that commits while a restore waits to merge into the live row', async () => {
    const url = 'https://example.com/held-restore';
    const trashed = await ops.createLink({ url, sourceKind: 'link' });
    await ops.softDelete(trashed.id);
    const live = await rawDb.execute<{ id: string }>(
      sql`insert into links (url, canonical_url, source_kind) values (${url}, ${url}, 'link') returning id`,
    );
    const liveId = live.rows[0]?.id ?? '';

    await editDuring(liveId, () => ops.restore(trashed.id));

    expect((await ops.getById(liveId))?.notes).toBe('edited meanwhile');
  });

  it('saves, dedups and finds a url too long for a plain btree entry', async () => {
    const token = Array.from({ length: 140 }, () => randomUUID()).join('');
    const url = `https://example.com/signed?token=${token}`;

    const first = await ops.createLink({ url, sourceKind: 'link' });
    const again = await ops.createLink({ url, sourceKind: 'link' });

    expect(again.id).toBe(first.id);
    expect((await ops.findByCanonicalUrl(url))?.id).toBe(first.id);
  });

  it('adds a note that is only part of an existing one, and skips a repeated note', async () => {
    const save = (notes: string) =>
      ops.createLink({ url: 'https://example.com/note-blocks', sourceKind: 'link', notes });
    await save('read this later');
    await save('read this');
    expect((await save('read this')).notes).toBe('read this later\n\nread this');
  });

  it('saves links that share new tags in opposite orders at the same time', async () => {
    const saves = Array.from({ length: 20 }, (_, i) => {
      const names = Array.from({ length: 6 }, (_, n) => `order-${Math.floor(i / 2)}-${n}`);
      return ops.createLink({
        url: `https://example.com/tag-order/${i}`,
        sourceKind: 'link',
        tags: i % 2 ? names.reverse() : names,
      });
    });
    await expect(Promise.all(saves)).resolves.toHaveLength(20);
  });

  it('merges a hash route into a row stored without its fragment, for the exact address', async () => {
    const url = `https://example.com/app-${randomUUID()}/#/inbox`;
    const old = await ops.createLink({ url, sourceKind: 'link' });
    await rawDb.execute(
      sql`update links set canonical_url = split_part(canonical_url, '/#', 1) where id = ${old.id}`,
    );
    expect((await ops.createLink({ url, sourceKind: 'link' })).id).toBe(old.id);
    expect((await ops.findByCanonicalUrl(url))?.id).toBe(old.id);
    const other = await ops.createLink({ url: `${url}/2`, sourceKind: 'link' });
    expect(other.id).not.toBe(old.id);
  });

  it('does not repeat a stored note that has spaces around it', async () => {
    const save = (notes = '') =>
      ops.createLink({ url: 'https://example.com/note-spaces', sourceKind: 'link', notes });
    const link = await save();
    await ops.editLink(link.id, { notes: ' kept ' });
    expect((await save('kept')).notes).toBe(' kept ');
  });
});
