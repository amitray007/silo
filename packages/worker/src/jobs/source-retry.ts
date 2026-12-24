/**
 * The `enrich-source-retry` job: fetch a link's source data again after the
 * source's API was rate limited during capture. It writes only that data,
 * and for an X post the full text, which comes from it.
 */

import { getById, getSetting, recordSourceData, SETTINGS_DEFAULTS } from '@silo/core';
import {
  ENRICH_SOURCE_RETRY_QUEUE,
  enqueueSourceRetry,
  ensureEnrichSourceRetryQueue,
} from '@silo/queue';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { keepStoredSourceFields, storedSource, twitterTextFields } from '../enrich.js';
import { type EnrichSourceDeps, enrichSource } from '../enrich-source/index.js';
import { safeFetch } from '../fetch/safe-fetch.js';

const jobSchema = z.object({ linkId: z.uuid(), attempt: z.int().positive() });

/** A lost retry only leaves the source data missing, so a failed enqueue is logged. */
export async function queueSourceRetry(
  boss: PgBoss,
  linkId: string,
  attempt: number,
): Promise<void> {
  try {
    await enqueueSourceRetry(boss, linkId, attempt);
  } catch (error) {
    console.error('[silo/worker] enrich-source-retry: enqueue failed:', error);
  }
}

export async function runSourceRetry(
  data: unknown,
  queueNext: (linkId: string, attempt: number) => Promise<void>,
  fetchFn: EnrichSourceDeps['fetchFn'] = safeFetch,
): Promise<void> {
  const { linkId, attempt } = jobSchema.parse(data);
  const link = await getById(linkId);
  if (!link || link.deletedAt) return;
  const plugins = await getSetting('plugins').catch(() => SETTINGS_DEFAULTS.plugins);
  let rateLimited = false;
  const onRateLimited = () => {
    rateLimited = true;
  };
  const fresh = await enrichSource(link.sourceKind, link.url, { fetchFn, onRateLimited }, plugins);
  const sourceData = keepStoredSourceFields(storedSource(link), fresh);
  if (sourceData) {
    await recordSourceData(linkId, sourceData, twitterTextFields(sourceData).text);
  }
  if (rateLimited) await queueNext(linkId, attempt + 1);
}

export async function registerSourceRetryJob(boss: PgBoss): Promise<void> {
  await ensureEnrichSourceRetryQueue(boss);
  await boss.work(ENRICH_SOURCE_RETRY_QUEUE, { batchSize: 1 }, async ([job]) => {
    if (job) {
      await runSourceRetry(job.data, (linkId, attempt) => queueSourceRetry(boss, linkId, attempt));
    }
  });
}
