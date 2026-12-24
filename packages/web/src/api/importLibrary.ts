import type { QueryClient } from '@tanstack/react-query';
import { apiPost } from './client';
import { invalidateLinkQueries } from './hooks';

const MAX_BATCH_LINKS = 200;
const MAX_BATCH_BYTES = 5 * 1024 * 1024;

/** Web's mirror of `@silo/core`'s `ImportResult`; web cannot import core (docs/rules/web-react.md). */
export type ImportResult = {
  version: number;
  total: number;
  created: number;
  merged: number;
  skipped: { index: number; url?: string; reason: string }[];
  highlightIssues?: { index: number; url: string; skipped: number; reason: string }[];
};

/** What got in, out of `linkCount` links, and the error that stopped the run if one did. */
export type ImportOutcome = { result: ImportResult; linkCount: number; failure?: unknown };

/** Split by count and serialized size. A link over the size cap travels alone. */
function toBatches(links: unknown[]): unknown[][] {
  const encoder = new TextEncoder();
  const batches: unknown[][] = [];
  let batch: unknown[] = [];
  let bytes = 0;
  for (const link of links) {
    const size = encoder.encode(JSON.stringify(link)).length;
    if (batch.length > 0 && (batch.length === MAX_BATCH_LINKS || bytes + size > MAX_BATCH_BYTES)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(link);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** Add one batch's summary, moving its row numbers to their place in the whole file. */
function addBatch(sum: ImportResult, batch: ImportResult, start: number): ImportResult {
  const shift = <T extends { index: number }>(item: T): T => ({
    ...item,
    index: item.index + start,
  });
  return {
    version: batch.version,
    total: sum.total + batch.total,
    created: sum.created + batch.created,
    merged: sum.merged + batch.merged,
    skipped: [...sum.skipped, ...batch.skipped.map(shift)],
    highlightIssues: [...(sum.highlightIssues ?? []), ...(batch.highlightIssues ?? []).map(shift)],
  };
}

/**
 * Post an export file to `/api/import` one batch at a time and stop at the first failure.
 * A payload without links is posted as it is, so the server can say what is wrong with it.
 */
export async function importLibrary(
  payload: unknown,
  onProgress: (done: number, linkCount: number) => void,
): Promise<ImportOutcome> {
  const links = (payload as { links?: unknown } | null)?.links;
  const batches = Array.isArray(links) ? toBatches(links) : [];
  const linkCount = Array.isArray(links) ? links.length : 0;
  const bodies =
    batches.length > 0
      ? batches.map((batch) => ({ ...(payload as object), links: batch }))
      : [payload];
  let result: ImportResult = { version: 1, total: 0, created: 0, merged: 0, skipped: [] };
  let start = 0;
  for (const [i, body] of bodies.entries()) {
    onProgress(start, linkCount);
    try {
      result = addBatch(result, await apiPost<ImportResult>('/api/import', body), start);
    } catch (failure) {
      return { result, linkCount, failure };
    }
    start += batches[i]?.length ?? 0;
  }
  return { result, linkCount };
}

/** Imported links change every list, search result, tag and count. */
export function refreshAfterImport(client: QueryClient): void {
  invalidateLinkQueries(client, { tags: true, counts: true });
  void client.invalidateQueries({ queryKey: ['links-tag-only'] });
  void client.invalidateQueries({ queryKey: ['search'] });
}
