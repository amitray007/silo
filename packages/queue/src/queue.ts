/**
 * pg-boss queue: name + job/queue options shared by BOTH the send side (in
 * `@silo/core`'s `createLink` — see `packages/core/src/links/enqueue.ts`) and
 * the work side (`@silo/worker`'s `worker.ts`), plus the shared PgBoss
 * factory used by ANY process that needs to talk to the `enrich-link` queue —
 * whether it only sends (the API, a producer) or both sends and works
 * (the worker, or the `@silo/app` turnkey process that runs both roles
 * in-process).
 *
 * Split rationale (plan U5 note, updated plan 013): `createLink` must enqueue
 * transactionally, but `@silo/core` must never depend on `@silo/worker` or
 * `@silo/api` (architecture.md — the dependency only runs adapter -> core,
 * never core -> adapter, and adapters never depend on each other). Both the
 * worker (which consumes) and the API (which produces, once it registers the
 * enqueuer at startup — see `packages/api/src/main.ts`) need the exact same
 * queue name, job options, and connection factory, so those live here, in a
 * shared library package that both may import.
 *
 * `@silo/queue` is a shared LIBRARY (like `@silo/db` is for data access), not
 * an adapter: it has no HTTP/MCP/CLI surface of its own, and dependency
 * direction stays adapter/worker -> queue -> core, never the reverse.
 *
 * pg-boss owns its own `pgboss` schema and gets its OWN connection/pool,
 * separate from `@silo/db`'s app pool (plan KTD) — its polling/maintenance
 * queries must never contend with the app's query pool.
 */

import {
  ENRICH_LINK_QUEUE as CORE_ENRICH_LINK_QUEUE,
  type FeedPollEnqueuer,
  setEnrichmentEnqueuer,
  setFeedPollEnqueuer,
  setPageEnqueuer,
} from '@silo/core';
import { sql } from 'drizzle-orm';
import { fromDrizzle, PgBoss } from 'pg-boss';

/** The one enrichment queue this slice uses. */
export const ENRICH_LINK_QUEUE = 'enrich-link';
export const READER_FROM_PAGE_QUEUE = 'reader-from-page';
export const CLEANUP_PAGE_SNAPSHOTS_QUEUE = 'cleanup-page-snapshots';
export const ENRICH_SOURCE_RETRY_QUEUE = 'enrich-source-retry';

/** The wait before each source retry; the list length is the retry cap. */
const SOURCE_RETRY_DELAYS_SECONDS = [15 * 60, 60 * 60, 3 * 60 * 60];

/** Where a job lands after exhausting `retryLimit` on the main queue. */
export const ENRICH_LINK_DLQ = 'enrich-link-dlq';

/**
 * Queue-level job options (plan U5): inherited by every job sent to the
 * queue unless overridden per-send. `expireInSeconds` bounds how long a job
 * may sit `active` before pg-boss reclaims it as failed/retried — a stuck
 * worker (crash, hang) can never wedge a job `active` forever.
 */
export const ENRICH_LINK_QUEUE_OPTIONS = {
  // `stately` + singletonKey=linkId is what actually enforces plan R2 ("a
  // re-save never stacks a duplicate job"). A bare singletonKey on the default
  // `standard` policy does NOT dedup — pg-boss v12 only dedups by singletonKey
  // under a policy that constrains per-state counts. `stately` allows at most
  // one job PER STATE (one queued AND one active) per singletonKey, so a
  // re-save while an enrichment is queued-or-running won't add a second.
  policy: 'stately',
  retryLimit: 3,
  retryBackoff: true,
  expireInSeconds: 120,
  deadLetter: ENRICH_LINK_DLQ,
} as const;

/**
 * Each job's group is its link, so a claim passes over the queued repeat of a running link.
 * Without this, pg-boss picks that repeat, hits the one-active-per-key index, and returns
 * nothing until its cached list of busy keys refreshes.
 */
export const ENRICH_LINK_WORK_OPTIONS = { batchSize: 1, groupConcurrency: 1 } as const;

/**
 * Build a PgBoss instance for the `enrich-link` queue. Any process that needs
 * to send and/or work this queue calls this — the standalone `@silo/worker`
 * process (send + work), the `@silo/api` process (send only, the producer),
 * and the `@silo/app` turnkey process (both, in-process). Reads its
 * connection string from `WORKER_DATABASE_URL`, falling back to
 * `DATABASE_URL` so a single-database local/dev setup doesn't need a second
 * env var; production deployments should set `WORKER_DATABASE_URL` to route
 * pg-boss's own pool away from the app pool's connection budget.
 */
export function createBoss(): PgBoss {
  const connectionString = process.env.WORKER_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'createBoss: WORKER_DATABASE_URL (or DATABASE_URL) must be set to connect pg-boss.',
    );
  }
  return new PgBoss({
    connectionString,
    schema: 'pgboss',
    max: 5,
    application_name: 'silo-queue',
  });
}

/**
 * Ensure both the main queue and its dead-letter queue exist. Idempotent —
 * `createQueue` is a no-op if the queue already exists with the same
 * definition. Must run before any `send`/`work` against the queue (pg-boss
 * v12 requires `createQueue` up front; sending to an undeclared queue
 * errors).
 */
export async function ensureEnrichLinkQueue(boss: PgBoss): Promise<void> {
  await ensureReaderFromPageQueue(boss);
  await ensureEnrichSourceRetryQueue(boss);
  await boss.createQueue(ENRICH_LINK_DLQ);
  await boss.createQueue(ENRICH_LINK_QUEUE, ENRICH_LINK_QUEUE_OPTIONS);
}

/**
 * Log how many jobs sit in the dead-letter queue (enrichments that exhausted
 * their retries — each is a link stranded at `enriching`). Without this the DLQ
 * is a black hole: a sustained DB blip could strand many links invisibly. This
 * makes the count observable at startup, and (scheduling-jobs slice) is also
 * the handler the `dlq-alert` scheduled job calls every ~10 minutes for
 * ongoing alerting. Best-effort — a failure to read the count must never
 * stop the caller from starting (or crash the scheduled job).
 */
export async function logDlqDepth(boss: PgBoss): Promise<void> {
  try {
    // getQueueStats returns a snapshot array. With `persistQueueStats` off
    // (this app's config — see createBoss), pg-boss serves a CACHED count
    // from the queue table unless it's stale (default budget: one hour) or
    // `{ force: true }` is passed — it is NOT a fresh reading on every call,
    // despite what an earlier version of this comment claimed. `force: true`
    // is load-bearing here: a periodic alert that can silently serve an
    // hour-old "0" is worse than useless, so every call recomputes (subject
    // to pg-boss's own much tighter force-budget of ~1 minute between forced
    // calls, which is fine at this job's ~10-minute cadence).
    const [stats] = await boss.getQueueStats(ENRICH_LINK_DLQ, { force: true });
    const size = stats?.totalCount ?? 0;
    if (size > 0) {
      console.warn(
        `[silo/queue] ${size} job(s) in ${ENRICH_LINK_DLQ} — links stranded at 'enriching' after exhausting retries. Investigate.`,
      );
    } else {
      console.log(`[silo/queue] ${ENRICH_LINK_DLQ} is empty.`);
    }
  } catch (error) {
    console.error('[silo/queue] could not read DLQ depth:', error);
  }
}

// The core queue name must match the one the worker consumes — assert at
// module load rather than trusting two hand-kept literals to stay in sync.
if (ENRICH_LINK_QUEUE !== CORE_ENRICH_LINK_QUEUE) {
  throw new Error(
    `enrich-link queue name drift: queue="${ENRICH_LINK_QUEUE}" core="${CORE_ENRICH_LINK_QUEUE}"`,
  );
}

/**
 * Register the REAL enrichment enqueuer into `@silo/core` (plan R1/R2, U5;
 * plan 013). `createLink` enqueues through core's injectable seam (a no-op by
 * default); this wires that seam to a `fromDrizzle`-based `send()` on the
 * STARTED `boss`, so the job INSERT rides `createLink`'s own transaction
 * (`options.db`) and commits atomically with the link row. `singletonKey =
 * linkId` dedups re-saves (plan R2). Call once, after `boss.start()` (the
 * boss must be open for `send()`'s queue-metadata lookup).
 *
 * Dependency direction stays correct: the caller (worker OR api) imports
 * core and injects into it (`setEnrichmentEnqueuer`); core never imports
 * either.
 */
export function registerEnqueuer(boss: PgBoss): void {
  setPageEnqueuer(async (tx, linkId) => {
    await boss.send(
      READER_FROM_PAGE_QUEUE,
      { linkId },
      { singletonKey: linkId, db: fromDrizzle(tx, sql) },
    );
  });
  setEnrichmentEnqueuer(async (exec, linkId, data) => {
    await boss.send(
      ENRICH_LINK_QUEUE,
      { linkId, ...data },
      {
        ...ENRICH_LINK_QUEUE_OPTIONS,
        singletonKey: linkId,
        group: { id: linkId },
        db: fromDrizzle(exec, sql),
      },
    );
  });
}

/** Register a producer only. Poll consumption stays in the worker. */
export async function registerFeedPollEnqueuer(boss: PgBoss): Promise<FeedPollEnqueuer> {
  await boss.createQueue('poll-feed', { policy: 'stately' });
  const enqueue: FeedPollEnqueuer = async (tx, feedId) => {
    await boss.send('poll-feed', { feedId }, { singletonKey: feedId, db: fromDrizzle(tx, sql) });
  };
  setFeedPollEnqueuer(enqueue);
  return enqueue;
}

/**
 * Start a PRODUCER-ONLY enqueuer for a process that saves links but does not
 * run the worker: connect pg-boss, ensure the queue, register core's enqueue
 * seam. Without it, core's seam stays a no-op in that process and every
 * capture or re-enrich flips a link to `enriching` with no job behind it,
 * until the stranded-link sweep re-kicks it.
 *
 * Degrades rather than crashes: on failure it logs a loud banner, stops any
 * boss that already started, and returns `undefined` so the caller keeps
 * serving (links still save; they just wait for the sweep). On success it
 * returns the started boss so the caller can stop it on shutdown, AFTER it
 * stops accepting requests (a send on a stopping boss throws).
 */
export async function startEnqueuer(logPrefix: string): Promise<PgBoss | undefined> {
  let boss: PgBoss | undefined;
  try {
    boss = createBoss();
    boss.on('error', (error) => {
      console.error(`${logPrefix} pg-boss error:`, error);
    });
    await boss.start();
    await ensureEnrichLinkQueue(boss);
    registerEnqueuer(boss);
    await registerFeedPollEnqueuer(boss);
    console.error(
      `${logPrefix} enrichment enqueuer registered — captures will enqueue for enrichment.`,
    );
    return boss;
  } catch (error) {
    const banner = '========================================================================';
    console.error(banner);
    console.error(`${logPrefix} FATAL-FOR-ENRICHMENT: failed to start the enrichment enqueuer.`);
    console.error(
      `${logPrefix} This process will keep serving (captures still save), but NEW LINKS ` +
        'WILL NOT ENRICH until the sweep re-kicks them or the process restarts.',
    );
    console.error(`${logPrefix} Underlying error:`, error);
    console.error(banner);
    await boss?.stop({ graceful: false }).catch(() => {});
    return undefined;
  }
}

export async function ensureReaderFromPageQueue(boss: PgBoss): Promise<void> {
  await boss.createQueue(READER_FROM_PAGE_QUEUE, {
    policy: 'stately',
    retryLimit: 3,
    retryBackoff: true,
  });
}

export async function ensureEnrichSourceRetryQueue(boss: PgBoss): Promise<void> {
  // `short` allows one queued job per singletonKey, and lets a running retry queue the next.
  await boss.createQueue(ENRICH_SOURCE_RETRY_QUEUE, { policy: 'short', retryBackoff: true });
}

/** Queue source retry number `attempt` (from 1) for a link; past the cap it does nothing. */
export async function enqueueSourceRetry(
  boss: PgBoss,
  linkId: string,
  attempt: number,
): Promise<void> {
  const startAfter = SOURCE_RETRY_DELAYS_SECONDS[attempt - 1];
  if (startAfter === undefined) return;
  await boss.send(
    ENRICH_SOURCE_RETRY_QUEUE,
    { linkId, attempt },
    { singletonKey: linkId, startAfter },
  );
}
