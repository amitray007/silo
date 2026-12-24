import { type QueryKey, useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { ApiError, apiGet } from './client';
import type { LinkResponse, LinksResponse } from './types';

const ROW_POLL_MS = 1500;
const LIST_POLL_MS = 15_000;
/** Above this many enriching rows, one slow list refetch is cheaper than a request per row. */
const MAX_POLLED_ROWS = 5;

type Pages = { pages: LinksResponse[] } | undefined;

// Placeholder rows carry an id the server does not know.
const placeholderIds = new Set<string>();

export const markPlaceholder = (id: string) => placeholderIds.add(id);

function enrichingIds(data: Pages): string[] {
  return (data?.pages ?? [])
    .flatMap((page) => page.links)
    .filter((link) => link.captureStatus === 'enriching' && !placeholderIds.has(link.id))
    .map((link) => link.id);
}

/** The list's own refetch interval: only when too many rows enrich to poll one by one. */
export function listPollInterval(state: { data: Pages; error: unknown }): number | false {
  if (needsLogin(state.error)) return false;
  return enrichingIds(state.data).length > MAX_POLLED_ROWS ? LIST_POLL_MS : false;
}

/** The server asks for a login: polling waits, and the refetch after the login starts it again. */
export const needsLogin = (error: unknown) => error instanceof ApiError && error.status === 401;

const isSettled = (status: string | undefined) => status !== undefined && status !== 'enriching';

/** A link that left the list, for example a dead page moved to Trash, has settled too. */
async function fetchStatus(id: string, signal: AbortSignal): Promise<string> {
  const path = `/api/links/${encodeURIComponent(id)}?textOffset=0&textLimit=1`;
  try {
    return (await apiGet<LinkResponse>(path, signal)).link.captureStatus;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return 'gone';
    throw error;
  }
}

/**
 * Watches a few enriching rows with one small request each, and refetches their list when one
 * settles, so a long list is not downloaded again on every tick. Polling stops in a hidden tab.
 */
export function useEnrichingRowPoll(data: Pages, listKey: QueryKey, enabled: boolean) {
  const client = useQueryClient();
  const ids = enabled ? enrichingIds(data) : [];
  const settled = useQueries({
    queries: (ids.length > MAX_POLLED_ROWS ? [] : ids).map((id) => ({
      queryKey: ['link-status', id],
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchStatus(id, signal),
      gcTime: 0,
      retry: false,
      refetchInterval: (query: { state: { data: string | undefined; error: unknown } }) =>
        isSettled(query.state.data) || needsLogin(query.state.error)
          ? (false as const)
          : ROW_POLL_MS,
    })),
    combine: (results) =>
      results.flatMap((result, index) => (isSettled(result.data) ? [ids[index]] : [])).join(),
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is rebuilt on every render; a newly settled row is the only trigger.
  useEffect(() => {
    if (settled) void client.invalidateQueries({ queryKey: listKey, exact: true });
  }, [settled]);
}
