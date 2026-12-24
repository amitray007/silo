/**
 * The `@silo/worker` long-lived entrypoint (plan R13, U5): starts pg-boss on
 * its own connection/pool, ensures the `enrich-link` (+ dead-letter) queue
 * exists, registers the batch-of-one handler that runs `enrichLink`, and
 * stops gracefully on SIGTERM/SIGINT so an in-flight job is allowed to
 * finish rather than being killed mid-write.
 *
 * pg-boss v12 array-handler footgun (plan Risks): `boss.work()` ALWAYS
 * delivers an array of jobs to the handler, even with `batchSize: 1` — a
 * naive `async (job) => ...` handler would silently receive `[job]` and
 * misprocess it (e.g. `job.data.linkId` would be `undefined`). This handler
 * destructures `([job]) => ...` to make the v12 contract explicit.
 */

import type { FeedPollEnqueuer } from '@silo/core';
import {
  createBoss,
  ENRICH_LINK_QUEUE,
  ENRICH_LINK_WORK_OPTIONS,
  ensureEnrichLinkQueue,
  logDlqDepth,
  registerEnqueuer,
  registerFeedPollEnqueuer,
} from '@silo/queue';
import { prepareAiAtStartup } from './ai/startup.js';
import { closeBrowserReader } from './browser/reader.js';
import { enrichLinkRetryingSource } from './enrich.js';
import { runEnrichJob } from './enrich-job.js';
import { closeReaderPool, prewarmReaderPool } from './extract/reader-worker.js';
import { registerScheduledJobs } from './jobs/index.js';
import { queueSourceRetry } from './jobs/source-retry.js';

/** Local per-node worker slots (plan: "the worker" — not yet horizontally tuned). */
const LOCAL_CONCURRENCY = 5;

/**
 * Idle pickup latency is up to one poll interval (pg-boss default 2 s). 0.5 s is pg-boss's
 * floor; the extra idle polls are one cheap indexed query. LISTEN/NOTIFY stays off: it
 * starved the queue under burst load in benchmarks.
 */
const ENRICH_POLL_SECONDS = 0.5;

/** A running worker instance, returned by `startWorker()`. */
export interface WorkerHandle {
  enqueueFeedPoll: FeedPollEnqueuer;
  /** Stops the worker gracefully, waiting for any in-flight job (bounded by pg-boss's own timeout). */
  stop: () => Promise<void>;
}

/**
 * Start the worker: connect pg-boss, ensure the queue exists, register the
 * `createLink` enqueue seam (in THIS process), and register the
 * `enrich-link` handler. Returns a `stop()` for graceful shutdown.
 *
 * Public entrypoint (plan 005, A1): this is the composable boot sequence a
 * composition-root process (`@silo/app`) calls to run the enrichment worker
 * in-process alongside other adapters, rather than as a separate OS process.
 * It is also what `main()` below calls for the standalone `@silo/worker`
 * process. Importing this module never runs it — only calling `startWorker()`
 * does (see the main-module guard at the bottom of this file).
 */
export async function startWorker(): Promise<WorkerHandle> {
  const boss = createBoss();

  boss.on('error', (error) => {
    // pg-boss's own internal errors (maintenance queries, connection issues)
    // surface here — log rather than let them become an unhandled 'error'
    // event, which would crash the process (EventEmitter default behavior).
    console.error('pg-boss error:', error);
  });

  await boss.start();

  // Fire and forget: AI housekeeping must never delay or fail startup (it never throws).
  void prepareAiAtStartup();

  await ensureEnrichLinkQueue(boss);

  // Surface any dead-lettered enrichments (stranded links) at startup — the DLQ
  // is otherwise a black hole (see logDlqDepth).
  await logDlqDepth(boss);

  // Wire core's createLink enqueue seam to this started boss, so links created
  // in THIS process (or any process that imported and registered) enqueue
  // transactionally. (The API process, when it exists, registers the same way.)
  registerEnqueuer(boss);
  const enqueueFeedPoll = await registerFeedPollEnqueuer(boss);

  // Register the three scheduled maintenance jobs (scheduling-jobs slice):
  // purge-trash (daily), sweep-enriching (~5min), dlq-alert (~10min). Each
  // creates its own queue, schedules its cron (idempotent upsert-by-name —
  // re-running startWorker never stacks a duplicate schedule), and installs
  // its work handler. See packages/worker/src/jobs/ for cadence + handler
  // details; failures inside a job are caught there and never crash this
  // process.
  await registerScheduledJobs(boss);

  const enrich = enrichLinkRetryingSource((linkId) => queueSourceRetry(boss, linkId, 1));
  await boss.work<unknown>(
    ENRICH_LINK_QUEUE,
    {
      ...ENRICH_LINK_WORK_OPTIONS,
      localConcurrency: LOCAL_CONCURRENCY,
      pollingIntervalSeconds: ENRICH_POLL_SECONDS,
    },
    async ([job]) => {
      // pg-boss guarantees at least one job per invocation with batchSize:1;
      // `noUncheckedIndexedAccess` still types `job` as possibly undefined —
      // handled defensively rather than asserted away.
      if (!job) {
        return;
      }
      await runEnrichJob(job.data, enrich);
    },
  );

  // A failed startup has no shutdown handle to release prewarmed threads.
  prewarmReaderPool();
  return {
    enqueueFeedPoll,
    stop: async () => {
      await boss.stop({ graceful: true });
      await closeBrowserReader();
      await closeReaderPool();
    },
  };
}

/**
 * Process entrypoint: run the worker and wire SIGTERM/SIGINT to a graceful
 * stop. Guarded so importing this module (e.g. from a test) never has the
 * side effect of starting a real worker — only running it directly
 * (`node worker.js` / `tsx worker.ts`) does.
 */
async function main(): Promise<void> {
  const { stop } = await startWorker();
  console.log(`silo worker: listening on queue "${ENRICH_LINK_QUEUE}"`);

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    console.log(`silo worker: received ${signal}, stopping gracefully...`);
    stop()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error('silo worker: error during graceful stop:', error);
        process.exit(1);
      });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isMainModule) {
  main().catch((error: unknown) => {
    console.error('silo worker: fatal startup error:', error);
    process.exit(1);
  });
}
