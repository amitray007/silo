import type { ReactNode } from 'react';
import type { LinkJson } from '../../api/types';
import { DayGroup } from '../../components/DayGroup';
import { InlineRetry } from '../../components/InlineRetry';
import { Spinner } from '../../components/Spinner';
import { bucketByDay, bucketFeedPosts } from '../../lib/buckets';
import { useIntersectionPrefetch } from '../../lib/useIntersectionPrefetch';
import { ErrorState, LoadingState } from './ListStates';
import type { ListViewState } from './useListView';

/** The foot of a paged list: the prefetch sentinel and the "Load more" button. */
export function LoadMore({
  hasNextPage,
  isFetchingNextPage,
  isError,
  fetchNextPage,
}: {
  hasNextPage: boolean | undefined;
  isFetchingNextPage: boolean;
  isError: boolean;
  fetchNextPage: () => void;
}) {
  // A failed query must not prefetch again on its own, or it repeats without end.
  const canPrefetch = Boolean(hasNextPage) && !isFetchingNextPage && !isError;
  const sentinelRef = useIntersectionPrefetch(fetchNextPage, { enabled: canPrefetch });

  return (
    <>
      {/* Prefetch sentinel — sits just above the foot so the observer fires before the user reaches the button. Renders nothing visible. */}
      <div ref={sentinelRef} aria-hidden="true" style={{ height: 1 }} />

      {hasNextPage && (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '12px 0 4px' }}>
          <button
            type="button"
            onClick={fetchNextPage}
            disabled={isFetchingNextPage}
            style={{
              border: '1px solid var(--line)',
              background: 'var(--bg2)',
              color: 'var(--ink)',
              borderRadius: 6,
              padding: '6px 14px',
              fontSize: 'var(--text-base)',
              fontFamily: 'inherit',
              position: 'relative',
              cursor: isFetchingNextPage ? 'default' : 'pointer',
              opacity: isFetchingNextPage ? 0.6 : 1,
            }}
          >
            <span style={{ visibility: isFetchingNextPage ? 'hidden' : undefined }}>Load more</span>
            {isFetchingNextPage && (
              <span
                style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}
              >
                <Spinner label="Loading more" variant="inline" delay={0} />
              </span>
            )}
          </button>
        </div>
      )}
    </>
  );
}

/**
 * The normal (non-search) list body: day-grouped rows and the "load more"
 * foot — shared by `LibraryView` (no tag
 * filter) and `TagView` (`useInfiniteLinks(tag)`'s feed). `emptyState` is
 * caller-supplied so each view's empty-state copy stays view-specific while
 * the pagination chrome doesn't get duplicated.
 */
function LinkListBody({
  links,
  hasNextPage,
  isFetchingNextPage,
  isError,
  fetchNextPage,
  emptyState,
  plain,
}: {
  links: LinkJson[];
  hasNextPage: boolean | undefined;
  isFetchingNextPage: boolean;
  isError: boolean;
  fetchNextPage: () => void;
  emptyState: ReactNode;
  plain: boolean;
}) {
  if (links.length === 0) return <>{emptyState}</>;

  const groups = plain ? bucketFeedPosts(links) : bucketByDay(links);
  return (
    <div style={{ flex: 1 }}>
      {groups.map((group) => (
        <DayGroup key={group.label} label={group.label} links={group.items} />
      ))}

      <LoadMore
        hasNextPage={hasNextPage}
        isFetchingNextPage={isFetchingNextPage}
        isError={isError}
        fetchNextPage={fetchNextPage}
      />
    </div>
  );
}

/**
 * The full body-branch selection shared by `LibraryView`/`TagView` (plan 011,
 * V3-2; simplified plan 024 — search moved entirely to the command palette,
 * so this is now just loading → error → the day-grouped browse feed). Takes
 * the orchestration state from `useListView` plus the view-specific
 * `emptyState`, so neither route duplicates the branch logic.
 */
export function ListBody(state: ListViewState, emptyState: ReactNode, plain = false): ReactNode {
  if (state.isLoading) return <LoadingState />;
  if (state.isError && state.error && !state.hasData) return <ErrorState error={state.error} />;
  return (
    <>
      {state.isError && <InlineRetry message="Couldn't refresh" onRetry={state.refetch} />}
      <LinkListBody
        links={state.links}
        hasNextPage={state.hasNextPage}
        isFetchingNextPage={state.isFetchingNextPage}
        isError={state.isError}
        fetchNextPage={state.fetchNextPage}
        emptyState={emptyState}
        plain={plain}
      />
    </>
  );
}
