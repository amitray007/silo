import { randomUUID } from 'node:crypto';
import { runMigrations } from '@silo/db/migrate';
import {
  createDisposableDatabase,
  postgresReachable,
} from '@silo/db/test-support/disposable-database';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as readerWorker from './extract/reader-worker.js';

/**
 * Integration tests for `startWorker()` (plan 005, A1): proves the public
 * runtime API performs the exact boot sequence the private `runWorker()`
 * used to (connect pg-boss, ensure the queue, register the `createLink`
 * enqueue seam IN THIS PROCESS, run the real `enrichLink` work loop) and that
 * importing `@silo/worker` never has that side effect on its own — only
 * calling `startWorker()` does. Needs a real Postgres (pg-boss owns its own
 * `pgboss` schema; `createLink`/`getById` hit the real `links` table).
 */
const describeIfPg = postgresReachable() ? describe : describe.skip;

describeIfPg('startWorker (integration)', () => {
  let dropDatabase: () => void;
  let dbUrl: string;
  let core: typeof import('@silo/core');
  let inspectPool: Pool;

  beforeAll(async () => {
    const database = createDisposableDatabase('silo_worker_startworker_test');
    dropDatabase = database.drop;
    dbUrl = database.url;
    const migratePool = new Pool({ connectionString: dbUrl });
    await runMigrations(drizzle(migratePool), migratePool, '../db/drizzle');

    process.env.DATABASE_URL = dbUrl;
    process.env.WORKER_DATABASE_URL = dbUrl;

    inspectPool = new Pool({ connectionString: dbUrl });
  });

  afterAll(async () => {
    // Close the `@silo/db` singleton pool that the dynamically-imported
    // `@silo/core` (via `createLink`/`getById` in these tests) runs on, BEFORE
    // dropping the database. Nothing else closes it, so its idle connections
    // stay attached to the disposable DB; `DROP DATABASE ... WITH (FORCE)`
    // then force-terminates them, which fires the pool's `error` handler
    // ("Unexpected error on idle Postgres client: ... terminating connection
    // due to administrator command"). That async error is harmless but, under
    // CI's parallel test load, lands during a later test's window and is
    // mis-attributed to it — the flake this teardown ordering fixes. Mirrors
    // `packages/core`'s `setupPgHarness` afterAll, which already does this.
    const { pool: opsPool } = await import('@silo/db');
    await opsPool.end();
    await inspectPool.end();
    dropDatabase();
  });

  afterEach(async () => {
    await inspectPool.query('truncate link_tags, links, tags restart identity cascade');
  });

  /** Count of enrich-link jobs for a linkId in ANY state, including completed
   * — proves "was enqueued at all" even though the worker's real work loop is
   * running and may have already finished the job by the time we check. */
  async function anyJobCount(linkId: string): Promise<number> {
    const rows = await inspectPool.query(
      `select count(*)::int as n from pgboss.job
       where name = 'enrich-link'
         and data->>'linkId' = $1`,
      [linkId],
    );
    return rows.rows[0]?.n ?? 0;
  }

  /** True if pg-boss's own schema exists — it's created by `boss.start()`, so
   * its absence is itself proof no boss has ever been started in this DB. */
  async function pgBossSchemaExists(): Promise<boolean> {
    const rows = await inspectPool.query(
      `select 1 from information_schema.schemata where schema_name = 'pgboss'`,
    );
    return (rows.rowCount ?? 0) > 0;
  }

  it('importing @silo/worker does not start pg-boss or register the enqueuer (side-effect-free import)', async () => {
    // This is the FIRST test to touch this disposable database (beforeAll
    // only ran app migrations, never pg-boss's). Merely importing
    // `./worker.js` (which imports `./queue.js`, which imports `@silo/core`)
    // must not create pg-boss's own `pgboss` schema — that only happens
    // inside `boss.start()`, which only `startWorker()` calls.
    core = await import('@silo/core');
    const worker = await import('./worker.js');
    expect(typeof worker.startWorker).toBe('function');

    expect(await pgBossSchemaExists()).toBe(false);

    // And core's enqueue seam is still the default no-op — createLink
    // resolves but enqueues nothing, since no worker ever registered — and
    // the pgboss schema still doesn't exist afterward (createLink's no-op
    // enqueuer never touches pg-boss at all).
    const link = await core.createLink({
      url: 'https://example.com/no-worker-yet',
      sourceKind: 'link',
    });
    expect(await pgBossSchemaExists()).toBe(false);
    void link;
    // 60s (not vitest's 5s default): this is the FIRST test to run in the
    // file, so its cold dynamic `import('@silo/core')`/`import('./worker.js')`
    // chain (core -> db -> drizzle -> pg; worker -> queue -> pg-boss) plus the
    // disposable-DB round-trips routinely exceed 5s under CI's parallel
    // disposable-DB load — the flake this timeout removes. Same class + fix as
    // `enrich.test.ts`'s 60_000 hook timeout (commit d8b6ba9).
  }, 60_000);

  it('startWorker() registers the enqueuer live in-process: createLink now enqueues a job (contrast: a no-op-created link enqueues none)', async () => {
    // Baseline while the enqueuer is still the default no-op (no startWorker()
    // call yet in this test): createLink resolves but writes zero pgboss.job
    // rows for that link. Schema doesn't exist yet, so query it once the
    // worker below has created it, using this linkId as the negative control.
    const noopLink = await core.createLink({
      url: 'http://127.0.0.1:1/created-before-startworker',
      sourceKind: 'link',
    });

    const worker = await import('./worker.js');
    const handle = await worker.startWorker();
    try {
      // The no-op-created link must still show zero jobs — startWorker()
      // registering the enqueuer must not retroactively enqueue past creates.
      expect(await anyJobCount(noopLink.id)).toBe(0);

      // A blocked loopback literal — same rationale as the work-loop test
      // below: no real network dependency, so this can't be flaky on
      // latency/availability. The real work loop IS running (this is the
      // whole point of startWorker), so it may finish the job by the time we
      // check — `anyJobCount` (any state, not just pending) proves the
      // enqueue happened without racing that completion.
      const link = await core.createLink({
        url: 'http://127.0.0.1:1/enqueued-by-startworker',
        sourceKind: 'link',
      });
      expect(await anyJobCount(link.id)).toBe(1);
    } finally {
      await handle.stop();
      core.resetEnrichmentEnqueuer();
    }
  }, 60_000);

  it('the work loop actually runs: a link resolves to a terminal status without any network success', async () => {
    const worker = await import('./worker.js');
    const handle = await worker.startWorker();
    try {
      // A loopback/link-local literal: safeFetch's IP-rules check classifies
      // it as blocked-ip WITHOUT any real network round trip (dns.lookup
      // resolves a literal IP to itself instantly), so this resolves fast and
      // deterministically to a terminal 'bare' status — proving the real
      // enrichLink pipeline (safeFetch -> classify -> recordEnrichment) ran
      // end-to-end through the work loop, with no network dependency.
      const link = await core.createLink({
        url: 'http://127.0.0.1:1/unreachable',
        sourceKind: 'link',
      });

      let status: string | undefined;
      for (let i = 0; i < 100; i += 1) {
        const current = await core.getById(link.id);
        status = current?.captureStatus;
        if (status !== undefined && status !== 'enriching') break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(status).toBe('bare');
    } finally {
      await handle.stop();
      core.resetEnrichmentEnqueuer();
    }
  }, 60_000);

  it('leaves the Reader pool cold when the queue cannot start', async () => {
    const worker = await import('./worker.js');
    const start = vi.spyOn(PgBoss.prototype, 'start').mockRejectedValue(new Error('queue offline'));
    const prewarm = vi.spyOn(readerWorker, 'prewarmReaderPool').mockImplementation(() => {});
    try {
      await expect(worker.startWorker()).rejects.toThrow('queue offline');
      expect(prewarm).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      prewarm.mockRestore();
    }
  });

  it('prewarms the Reader thread and polls the enrich queue every 500ms', async () => {
    const prewarm = vi.spyOn(readerWorker, 'prewarmReaderPool').mockImplementation(() => {});
    const work = vi.spyOn(PgBoss.prototype, 'work');
    const worker = await import('./worker.js');
    const handle = await worker.startWorker();
    try {
      expect(prewarm).toHaveBeenCalledTimes(1);
      const enrich = work.mock.calls.find(([queue]) => queue === 'enrich-link');
      expect(enrich?.[1]).toMatchObject({
        batchSize: 1,
        localConcurrency: 5,
        pollingIntervalSeconds: 0.5,
      });
    } finally {
      await handle.stop();
      core.resetEnrichmentEnqueuer();
      prewarm.mockRestore();
      work.mockRestore();
    }
  }, 60_000);

  it('handle.stop() is graceful and idempotent (a second stop() does not throw)', async () => {
    const worker = await import('./worker.js');
    const handle = await worker.startWorker();
    try {
      await expect(handle.stop()).resolves.toBeUndefined();
      await expect(handle.stop()).resolves.toBeUndefined();
    } finally {
      core.resetEnrichmentEnqueuer();
    }
  }, 60_000);
  it('queues manual feed polls transactionally with the feed singleton key', async () => {
    const { startWorker } = await import('./worker.js');
    const { db } = await import('@silo/db');
    const worker = await startWorker();
    const feedId = randomUUID();
    const count = async () => {
      const result = await inspectPool.query(
        "select singleton_key from pgboss.job where name = 'poll-feed' and data->>'feedId' = $1",
        [feedId],
      );
      return result.rows;
    };
    try {
      await expect(
        db.transaction(async (tx) => {
          await worker.enqueueFeedPoll(tx, feedId);
          expect(await count()).toEqual([]);
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      expect(await count()).toEqual([]);
      await db.transaction(async (tx) => {
        await worker.enqueueFeedPoll(tx, feedId);
        await worker.enqueueFeedPoll(tx, feedId);
      });
      expect(await count()).toEqual([{ singleton_key: feedId }]);
    } finally {
      await worker.stop();
      core.resetEnrichmentEnqueuer();
    }
  }, 60_000);
});
