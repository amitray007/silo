/**
 * `@silo/queue` public entry.
 *
 * Shared pg-boss primitives for the `enrich-link` queue (plan 013): the queue
 * name/DLQ name/job options (the single source of truth), the `createBoss()`
 * connection factory, `ensureEnrichLinkQueue()`, `logDlqDepth()`, and
 * `registerEnqueuer()` — the seam that wires `@silo/core`'s injectable
 * enqueuer to a real, started `PgBoss` instance — and `startEnqueuer()`, the
 * producer-only startup built on them.
 *
 * `@silo/worker` (send + work), `@silo/api` and `@silo/app`'s MCP listener
 * (send only, producers) import this package rather than each other — see
 * `docs/rules/architecture.md` for the boundary this preserves.
 */
export {
  CLEANUP_PAGE_SNAPSHOTS_QUEUE,
  createBoss,
  ENRICH_LINK_DLQ,
  ENRICH_LINK_QUEUE,
  ENRICH_LINK_QUEUE_OPTIONS,
  ENRICH_LINK_WORK_OPTIONS,
  ENRICH_SOURCE_RETRY_QUEUE,
  enqueueSourceRetry,
  ensureEnrichLinkQueue,
  ensureEnrichSourceRetryQueue,
  ensureReaderFromPageQueue,
  logDlqDepth,
  READER_FROM_PAGE_QUEUE,
  registerEnqueuer,
  registerFeedPollEnqueuer,
  startEnqueuer,
} from './queue.js';
