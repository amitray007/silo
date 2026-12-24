import { useCallback } from 'react';
import type { ApiError } from '../../api/client';
import { useFeedPosts } from '../../api/feedHooks';
import { useInfiniteLinks } from '../../api/hooks';
import type { FeedTab, LinkJson } from '../../api/types';

/** Loads the next page and returns every loaded link, the shape the reader steps through. */
export function useFetchMoreLinks(
  fetchNextPage: (options: { cancelRefetch: boolean }) => Promise<{
    data?: { pages: { links: LinkJson[] }[] } | undefined;
  }>,
) {
  return useCallback(async () => {
    const result = await fetchNextPage({ cancelRefetch: false });
    return result.data?.pages.flatMap((page) => page.links) ?? [];
  }, [fetchNextPage]);
}

/**
 * The shared list-view orchestration behind `LibraryView` (`/`) and `TagView`
 * (`/tags/:name`) — plan 011, V3-2. Both screens are the same day-grouped
 * browse feed; the only differences are the optional `tag` scope and each
 * view's title / empty-state / tag-pill chrome (which the route components
 * supply). This hook owns everything else so that orchestration isn't
 * duplicated across the two routes.
 *
 * Search removed (plan 024, command center): the omnibar's inline search
 * mode (and this hook's `results`/`searchEnabled`/`isSearching` fields) is
 * GONE — search now lives entirely in the command palette
 * (`CommandPalette.tsx`, mounted once at the app root), which hits the same
 * `/api/links/search` endpoint directly rather than routing through a list
 * view's state.
 *
 * Capture removed (later user-feedback pass): the header's `<Omnibar/>` is
 * now a static, non-interactive hint box — it no longer carries a `q`/`isUrl`
 * state or an Enter-to-keep handler, so this hook no longer owns any capture
 * plumbing either. Pasting a URL anywhere on the page still captures it via
 * the document-level `usePasteCapture` listener (`AppFrame`), which owns its
 * own independent `useCaptureLink` mutation.
 */
export interface ListViewState {
  /** The browse feed (day-grouped, paginated), scoped to `tag` when given. */
  links: LinkJson[];
  isLoading: boolean;
  isError: boolean;
  /** A page has loaded before, so a later failure keeps the rows on screen. */
  hasData: boolean;
  refetch: () => void;
  error: ApiError | undefined;
  hasNextPage: boolean | undefined;
  isFetchingNextPage: boolean;
  fetchNextPage: () => Promise<LinkJson[]>;
}

export function useListView(tag?: string, feedId?: string, tab: FeedTab = 'inbox'): ListViewState {
  const library = useInfiniteLinks(tag, { enabled: !feedId });
  const feed = useFeedPosts(feedId ?? '', Boolean(feedId), tab);
  const {
    data,
    isLoading,
    isError,
    error,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    refetch,
  } = feedId ? feed : library;

  const links = data?.pages.flatMap((page) => page.links) ?? [];

  const triggerFetchNextPage = useFetchMoreLinks(fetchNextPage);

  return {
    links,
    isLoading,
    isError,
    hasData: data !== undefined,
    refetch,
    error: error as ApiError | undefined,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage: triggerFetchNextPage,
  };
}
