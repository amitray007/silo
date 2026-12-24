import { runMigrations } from '@silo/db/migrate';
import {
  createDisposableDatabase,
  postgresReachable,
} from '@silo/db/test-support/disposable-database';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Integration tests for the transactional enqueue (U5, plan R1/R2; moved from
 * `@silo/worker` to `@silo/queue` in plan 013): a job sent via core's
 * registered enqueuer rides `createLink`'s transaction, so the job row and
 * the link row commit atomically. Needs a real Postgres (pg-boss creates its
 * own `pgboss` schema in the disposable test DB).
 */
const describeIfPg = postgresReachable() ? describe : describe.skip;

describeIfPg('transactional enqueue (integration)', () => {
  let dropDatabase: () => void;
  let dbUrl: string;
  let core: typeof import('@silo/core');
  let queueMod: typeof import('./queue.js');
  let boss: import('pg-boss').PgBoss;
  let inspectPool: Pool;

  beforeAll(async () => {
    const database = createDisposableDatabase('silo_queue_test');
    dropDatabase = database.drop;
    dbUrl = database.url;
    const migratePool = new Pool({ connectionString: dbUrl });
    await runMigrations(drizzle(migratePool), migratePool, '../db/drizzle');

    process.env.DATABASE_URL = dbUrl;
    process.env.WORKER_DATABASE_URL = dbUrl;
    core = await import('@silo/core');
    queueMod = await import('./queue.js');

    // The producer-only path the api and mcp processes use: if it failed to
    // register the seam, every enqueue assertion below would see zero jobs.
    const started = await queueMod.startEnqueuer('[queue-test]');
    if (!started) throw new Error('startEnqueuer failed against the test database');
    boss = started;

    inspectPool = new Pool({ connectionString: dbUrl });
  });

  afterAll(async () => {
    core.resetEnrichmentEnqueuer();
    await boss.stop({ graceful: false });
    const { pool: corePool } = await import('@silo/db');
    await corePool.end();
    await inspectPool.end();
    dropDatabase();
  });

  afterEach(async () => {
    await inspectPool.query('truncate link_tags, links, tags restart identity cascade');
  });

  /** Count of pending (created/queued/active, not yet completed) enrich-link jobs for a linkId. */
  async function activeJobCount(linkId: string): Promise<number> {
    const rows = await inspectPool.query(
      `select count(*)::int as n from pgboss.job
       where name = 'enrich-link'
         and data->>'linkId' = $1
         and state in ('created', 'retry', 'active')`,
      [linkId],
    );
    return rows.rows[0]?.n ?? 0;
  }

  it('exports page queue names used by producers and consumers', async () => {
    const names = await import('./index.js');
    const link = await core.createLink({
      sourceKind: 'link',
      url: 'https://example.org/page-queue',
    });
    await core.savePageSnapshot(link.id, {
      url: link.url,
      html: '<p>Page</p>',
      capturedAt: new Date(),
    });
    const jobs = await inspectPool.query(
      "select name from pgboss.job where name = $1 and data->>'linkId' = $2",
      [names.READER_FROM_PAGE_QUEUE, link.id],
    );
    expect(jobs.rows).toHaveLength(1);
    expect(names.CLEANUP_PAGE_SNAPSHOTS_QUEUE).toBe('cleanup-page-snapshots');
  });
  it('a producer alone creates the poll queue and refresh enqueues one transactional job', async () => {
    core.setFeedResolver(async () => ({
      feedUrl: 'https://example.com/producer.rss',
      siteUrl: 'https://example.com',
      title: 'Producer',
      format: 'rss',
      entries: [],
      intervalSeconds: 3600,
    }));
    try {
      const result = await core.subscribeFeed({
        url: 'https://example.com/producer.rss',
        syncRecents: false,
      });
      if ('error' in result) throw new Error(result.error);
      expect(await core.refreshFeed(result.feed.id)).toEqual({ id: result.feed.id });
      expect(await core.refreshFeed(result.feed.id)).toEqual({ id: result.feed.id });
      const jobs = await inspectPool.query(
        "select singleton_key from pgboss.job where name = 'poll-feed'",
      );
      expect(jobs.rows).toEqual([{ singleton_key: result.feed.id }]);
    } finally {
      core.setFeedResolver(undefined);
      await inspectPool.query('delete from feeds');
    }
  });
  it('a queued repeat of a running link does not delay other links', async () => {
    const started: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const save = (path: string) =>
      core.createLink({ url: `https://example.com/${path}`, sourceKind: 'link' });
    await inspectPool.query("delete from pgboss.job where name = 'enrich-link'");
    const slow = await save('slow');
    const workId = await boss.work<{ linkId: string }>(
      queueMod.ENRICH_LINK_QUEUE,
      // Two slots leave one lone poller: overlapping pollers would step past a locked row by chance.
      { ...queueMod.ENRICH_LINK_WORK_OPTIONS, localConcurrency: 2, pollingIntervalSeconds: 0.5 },
      async ([job]) => {
        started.push(job?.data.linkId ?? '');
        if (job?.data.linkId === slow.id) await held;
      },
    );
    try {
      await vi.waitFor(() => expect(started).toEqual([slow.id]), { timeout: 5_000 });
      await save('slow');
      expect(await activeJobCount(slow.id)).toBe(2);
      const other = await save('other');
      await vi.waitFor(() => expect(started).toContain(other.id), { timeout: 2_000 });
      release();
      await vi.waitFor(() => expect(started).toEqual([slow.id, other.id, slow.id]), {
        timeout: 5_000,
      });
    } finally {
      release();
      await boss.offWork(queueMod.ENRICH_LINK_QUEUE, { id: workId });
    }
  });

  it('stores one delayed source retry per link, and none past the cap', async () => {
    const linkId = '00000000-0000-4000-8000-000000000001';
    await queueMod.enqueueSourceRetry(boss, linkId, 1);
    await queueMod.enqueueSourceRetry(boss, linkId, 1);
    await queueMod.enqueueSourceRetry(boss, '00000000-0000-4000-8000-000000000002', 4);
    const jobs = await inspectPool.query(
      `select singleton_key, start_after > now() + interval '14 minutes' as delayed
       from pgboss.job where name = $1`,
      [queueMod.ENRICH_SOURCE_RETRY_QUEUE],
    );
    expect(jobs.rows).toEqual([{ singleton_key: linkId, delayed: true }]);
  });

  it('createLink enqueues exactly one enrich-link job for the new link', async () => {
    const link = await core.createLink({ url: 'https://example.com/enq', sourceKind: 'link' });
    expect(await activeJobCount(link.id)).toBe(1);
  });

  it('the job payload carries the trigger and previous status (capture, then manual)', async () => {
    const link = await core.createLink({ url: 'https://example.com/payload', sourceKind: 'link' });
    const payloadOf = async () =>
      (
        await inspectPool.query(
          `select data from pgboss.job where name = 'enrich-link' and data->>'linkId' = $1`,
          [link.id],
        )
      ).rows[0]?.data;
    expect(await payloadOf()).toEqual({
      linkId: link.id,
      trigger: 'capture',
      previousStatus: 'enriching',
    });
    await inspectPool.query(`delete from pgboss.job where data->>'linkId' = $1`, [link.id]);
    await core.recordEnrichment(link.id, { status: 'full' });
    await core.requestEnrich(link.id);
    expect(await payloadOf()).toEqual({
      linkId: link.id,
      trigger: 'manual',
      previousStatus: 'full',
    });
  });

  it('re-saving the same link does not stack a second active job (singletonKey)', async () => {
    const first = await core.createLink({ url: 'https://example.com/dedup', sourceKind: 'link' });
    // Re-save (tracking-param variant dedups to the same canonical -> same link).
    const second = await core.createLink({
      url: 'https://example.com/dedup?utm_source=x',
      sourceKind: 'link',
    });
    expect(second.id).toBe(first.id);
    expect(await activeJobCount(first.id)).toBe(1);
  });

  it('an always-failing job exhausts retries and lands in the dead-letter queue (R3)', async () => {
    // A separate ad-hoc queue with retryLimit:0 + a handler that always throws,
    // so the job dead-letters on the first failure without waiting out backoff.
    const failQueue = 'enrich-fail-test';
    const failDlq = 'enrich-fail-test-dlq';
    await boss.createQueue(failDlq);
    await boss.createQueue(failQueue, { retryLimit: 0, deadLetter: failDlq });

    let attempts = 0;
    await boss.work(failQueue, { batchSize: 1 }, async () => {
      attempts += 1;
      throw new Error('boom — simulated unexpected enrichment failure');
    });

    await boss.send(failQueue, { linkId: 'x' }, { deadLetter: failDlq });

    // Poll until the DLQ receives the dead-lettered job (bounded).
    let dlqCount = 0;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const rows = await inspectPool.query(
        `select count(*)::int as n from pgboss.job where name = $1`,
        [failDlq],
      );
      dlqCount = rows.rows[0]?.n ?? 0;
      if (dlqCount > 0) break;
    }
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(dlqCount).toBe(1);
  });

  it('startEnqueuer degrades to undefined and keeps the live seam when pg-boss cannot connect', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = process.env.WORKER_DATABASE_URL;
    // Nothing listens on port 1, so boss.start() fails fast.
    process.env.WORKER_DATABASE_URL = 'postgres://silo:silo@127.0.0.1:1/silo';
    try {
      expect(await queueMod.startEnqueuer('[queue-test]')).toBeUndefined();
      expect(
        errors.mock.calls.some(([line]) => String(line).includes('FATAL-FOR-ENRICHMENT')),
      ).toBe(true);
    } finally {
      process.env.WORKER_DATABASE_URL = previous;
      errors.mockRestore();
    }
    // The failed start never registered, so the enqueuer from beforeAll still sends.
    const link = await core.createLink({ url: 'https://example.com/degraded', sourceKind: 'link' });
    expect(await activeJobCount(link.id)).toBe(1);
  });

  it('a rolled-back createLink transaction leaves NO enrich job (job + row are atomic)', async () => {
    // Force createLink's transaction to fail AFTER the insert + enqueue by
    // making an invalid source_data validation... no — validation is pre-txn.
    // Instead: drive the enqueue + a failing statement inside one transaction
    // directly, mirroring createLink's shape, to prove fromDrizzle ties the job
    // to the caller's tx.
    const { db } = await import('@silo/db');
    const { sql } = await import('drizzle-orm');
    const probeId = '11111111-1111-1111-1111-111111111111';
    await expect(
      db.transaction(async (tx) => {
        await core.enqueueEnrichment(tx, probeId);
        // Abort the transaction — the enqueued job must roll back with it.
        await tx.execute(sql`select 1 / 0`);
      }),
    ).rejects.toThrow();
    expect(await activeJobCount(probeId)).toBe(0);
  });
});
