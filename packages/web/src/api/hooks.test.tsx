import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeLink, makeTrashLink } from '../test/fixtures';
import { useRefreshFeed } from './feedHooks';
import {
  queryKeys,
  useAddTag,
  useCaptureLink,
  useCounts,
  useCreateTag,
  useDeleteNow,
  useEditLink,
  useEmptyTrash,
  useInfiniteLinks,
  useLinksByTag,
  useRefreshReader,
  useRemoveTag,
  useRestoreLink,
  useRetryCapture,
  useSearchLinks,
  useSettings,
  useTags,
  useTrashLink,
  useTrashList,
  useUpdateSettings,
} from './hooks';
import type { LinksResponse, TrashResponse } from './types';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe('queryKeys', () => {
  it('builds stable, distinct keys for later invalidation', () => {
    expect(queryKeys.counts()).toEqual(['counts']);
    expect(queryKeys.tags()).toEqual(['tags']);
    expect(queryKeys.links({ tag: 'mcp' })).toEqual(['links', { tag: 'mcp' }]);
    expect(queryKeys.links()).toEqual(['links', {}]);
    expect(queryKeys.link('abc')).toEqual(['link', 'abc']);
  });

  it('omits an explicit undefined filter field rather than hashing it in (cache-key hardening)', () => {
    // TanStack hashes keys structurally and does NOT strip an explicit
    // `undefined` — `{ tag: 'x', status: undefined }` would hash differently
    // from `{ tag: 'x' }` if spread verbatim, silently missing the cache.
    expect(queryKeys.links({ tag: 'x', status: undefined })).toEqual(queryKeys.links({ tag: 'x' }));
    expect(queryKeys.links({ tag: 'x', status: undefined })).toEqual(['links', { tag: 'x' }]);
    expect(queryKeys.links()).toEqual(['links', {}]);
  });
});

describe('useCounts', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('goes from loading to success with the counts payload', async () => {
    const counts = { live: 12, trash: 3, purgeWindowDays: 30 };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(counts));

    const { result } = renderHook(() => useCounts(), { wrapper });

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(counts);
    expect(fetch).toHaveBeenCalledWith('/api/counts', { credentials: 'include' });
  });

  it('surfaces an error state when the request fails', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'internal_error', message: 'Internal server error' }, 500),
    );

    const { result } = renderHook(() => useCounts(), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({ status: 500, error: 'internal_error' });
  });
});

describe('useTags', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('goes from loading to success with the tags payload', async () => {
    const tags = {
      tags: [
        { name: 'mcp', count: 4 },
        { name: 'essays', count: 2 },
      ],
    };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(tags));

    const { result } = renderHook(() => useTags(), { wrapper });

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(tags);
    expect(fetch).toHaveBeenCalledWith('/api/tags', { credentials: 'include' });
  });
});

describe('useInfiniteLinks', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('advances through pages via the opaque cursor and stops when nextCursor is absent', async () => {
    const page1 = { links: [{ id: '1' }], nextCursor: 'cursor-abc' };
    const page2 = { links: [{ id: '2' }] };
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2));

    const { result } = renderHook(() => useInfiniteLinks(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.pages).toEqual([page1]);
    expect(result.current.hasNextPage).toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      '/api/links',
      expect.objectContaining({ credentials: 'include' }),
    );

    await act(async () => {
      await result.current.fetchNextPage();
    });

    await waitFor(() => expect(result.current.data?.pages).toEqual([page1, page2]));
    expect(fetch).toHaveBeenCalledWith(
      '/api/links?cursor=cursor-abc',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(result.current.hasNextPage).toBe(false);
  });

  it('goes from loading to success with the first page', async () => {
    const page1 = { links: [{ id: '1' }] };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(page1));

    const { result } = renderHook(() => useInfiniteLinks(), { wrapper });

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.pages).toEqual([page1]);
  });

  it('does NOT fetch when enabled: false (the command palette gates this per scope)', async () => {
    renderHook(() => useInfiniteLinks(undefined, { enabled: false }), { wrapper });
    // No await/waitFor for a fetch that must never happen — assert the query
    // stays idle and the network was never touched.
    expect(fetch).not.toHaveBeenCalled();
  });

  it('surfaces an error state when the request fails', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'internal_error', message: 'Internal server error' }, 500),
    );

    const { result } = renderHook(() => useInfiniteLinks(), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({ status: 500, error: 'internal_error' });
  });

  it('scopes the request to ?tag= when a tag is passed (plan 011, V3-2 /tags/:name filtering)', async () => {
    const page1 = { links: [{ id: '1' }] };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(page1));

    const { result } = renderHook(() => useInfiniteLinks('mcp'), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetch).toHaveBeenCalledWith(
      '/api/links?tag=mcp',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('combines ?tag= and ?cursor= on a subsequent page', async () => {
    const page1 = { links: [{ id: '1' }], nextCursor: 'cursor-abc' };
    const page2 = { links: [{ id: '2' }] };
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2));

    const { result } = renderHook(() => useInfiniteLinks('mcp'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    await act(async () => {
      await result.current.fetchNextPage();
    });

    expect(fetch).toHaveBeenCalledWith(
      '/api/links?tag=mcp&cursor=cursor-abc',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('a differently-tagged call uses a distinct cache key (fetches independently)', async () => {
    const responseA = { links: [{ id: 'a' }] };
    const responseB = { links: [] as unknown[] };
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(responseA))
      .mockResolvedValueOnce(jsonResponse(responseB));

    const { result: resultA } = renderHook(() => useInfiniteLinks('mcp'), { wrapper });
    const { result: resultB } = renderHook(() => useInfiniteLinks('ai'), { wrapper });

    await waitFor(() => expect(resultA.current.isSuccess).toBe(true));
    await waitFor(() => expect(resultB.current.isSuccess).toBe(true));
    expect(fetch).toHaveBeenCalledWith(
      '/api/links?tag=mcp',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(fetch).toHaveBeenCalledWith(
      '/api/links?tag=ai',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  // Real timers: TanStack's poll scheduling does not advance reliably under fake ones.
  describe('enrichment polling', () => {
    const enriching = (id: string) => makeLink({ id, captureStatus: 'enriching' });
    const urls = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    const listCalls = () => urls().filter((url) => url === '/api/links').length;
    const rowCalls = () => urls().filter((url) => url.startsWith('/api/links/')).length;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    function serve(rows: () => ReturnType<typeof makeLink>[], status: () => 'enriching' | 'full') {
      vi.mocked(fetch).mockImplementation(async (input) =>
        String(input) === '/api/links'
          ? jsonResponse({ links: rows() })
          : jsonResponse({ link: makeLink({ captureStatus: status() }) }),
      );
    }

    it('polls only the enriching row, then refetches the list once when it settles', async () => {
      let status: 'enriching' | 'full' = 'enriching';
      serve(
        () => [makeLink({ id: '1', captureStatus: status })],
        () => status,
      );

      const { result } = renderHook(() => useInfiniteLinks(), { wrapper });

      await waitFor(() => expect(rowCalls()).toBe(2), { timeout: 3000 });
      expect(urls()).toContain('/api/links/1?textOffset=0&textLimit=1');
      expect(listCalls()).toBe(1);
      status = 'full';
      await waitFor(
        () => expect(result.current.data?.pages[0]?.links[0]?.captureStatus).toBe('full'),
        { timeout: 3000 },
      );
      const settledCalls = vi.mocked(fetch).mock.calls.length;
      await wait(1800);
      expect(listCalls()).toBe(2);
      expect(vi.mocked(fetch).mock.calls.length).toBe(settledCalls);
    });

    it('refetches the list and stops when the polled row is gone', async () => {
      let rows = [enriching('1')];
      vi.mocked(fetch).mockImplementation(async (input) => {
        if (String(input) === '/api/links') return jsonResponse({ links: rows });
        rows = [];
        return jsonResponse({ error: 'not_found', message: 'No link' }, 404);
      });

      const { result } = renderHook(() => useInfiniteLinks(), { wrapper });

      await waitFor(() => expect(result.current.data?.pages[0]?.links).toEqual([]), {
        timeout: 3000,
      });
      await wait(1800);
      expect(rowCalls()).toBe(1);
      expect(listCalls()).toBe(2);
    });

    it('stops polling when the session ends and starts again after a refetch', async () => {
      let signedIn = false;
      vi.mocked(fetch).mockImplementation(async (input) => {
        if (String(input) === '/api/links') return jsonResponse({ links: [enriching('1')] });
        return signedIn
          ? jsonResponse({ link: makeLink({ captureStatus: 'enriching' }) })
          : jsonResponse({ error: 'unauthorized', message: 'Log in' }, 401);
      });
      const { result } = renderHook(
        () => ({ list: useInfiniteLinks(), client: useQueryClient() }),
        { wrapper },
      );

      await waitFor(() => expect(rowCalls()).toBe(1));
      await wait(1800);
      expect(rowCalls()).toBe(1);

      signedIn = true;
      await act(() => result.current.client.invalidateQueries());
      await waitFor(() => expect(rowCalls()).toBeGreaterThan(2), { timeout: 3000 });
    });

    it('does not poll each row when more than five are enriching', async () => {
      serve(
        () => ['1', '2', '3', '4', '5', '6'].map(enriching),
        () => 'enriching',
      );

      const { result } = renderHook(() => useInfiniteLinks(), { wrapper });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      await wait(1800);
      expect(rowCalls()).toBe(0);
      expect(listCalls()).toBe(1);
    });

    it('never asks the server about a placeholder row', async () => {
      vi.mocked(fetch).mockImplementation(async (_input, init) =>
        init?.method === 'POST' ? new Promise<Response>(() => {}) : jsonResponse({ links: [] }),
      );
      const { result } = renderHook(
        () => ({ list: useInfiniteLinks(), capture: useCaptureLink() }),
        { wrapper },
      );
      await waitFor(() => expect(result.current.list.isSuccess).toBe(true));

      act(() => result.current.capture.mutate({ url: 'https://example.com' }));

      await waitFor(() => expect(result.current.list.data?.pages[0]?.links).toHaveLength(1));
      await wait(200);
      expect(rowCalls()).toBe(0);
    });
  });
});

describe('useLinksByTag', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is disabled (never fetches) when tag is undefined', () => {
    renderHook(() => useLinksByTag(undefined), { wrapper });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fetches GET /api/links?tag= for a given tag', async () => {
    const response = { links: [{ id: '1' }] };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(response));

    const { result } = renderHook(() => useLinksByTag('frontend'), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetch).toHaveBeenCalledWith(
      '/api/links?tag=frontend',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(result.current.data?.pages).toEqual([response]);
  });

  it('uses a distinct query key from queryKeys.links({ tag }) (regression: cache-shape collision, plan 024 review)', () => {
    // useInfiniteLinks(tag) and useLinksByTag(tag) must NEVER key onto the
    // same cache entry — useInfiniteLinks writes InfiniteData<LinksResponse>
    // ({ pages, pageParams }), useLinksByTag writes a bare LinksResponse
    // ({ links, nextCursor }). Sharing a key means whichever resolves last
    // silently overwrites the other's shape, and a consumer reading
    // `data.pages` off the clobbered entry (e.g. useListView.ts) throws.
    expect(queryKeys.tagOnlyList('frontend')).not.toEqual(queryKeys.links({ tag: 'frontend' }));
  });

  it('mounting useInfiniteLinks(tag) and useLinksByTag(tag) together for the SAME tag does not corrupt either cache entry', async () => {
    // Both hooks hit the identical GET /api/links?tag=frontend URL, so the
    // response body is the same page either way — the regression this test
    // guards is about the CACHE KEY/SHAPE, not the payload content.
    const page: LinksResponse = { links: [makeLink({ id: 'shared-1' })] };
    // A fresh Response per call (not mockResolvedValue reusing one instance)
    // — both hooks fetch the identical URL concurrently, and a Response body
    // can only be consumed once (a shared instance would throw "Body is
    // unusable" on whichever hook reads it second).
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(jsonResponse(page)));

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const sharedWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const infinite = renderHook(() => useInfiniteLinks('frontend'), { wrapper: sharedWrapper });
    const tagOnly = renderHook(() => useLinksByTag('frontend'), { wrapper: sharedWrapper });

    await waitFor(() => expect(infinite.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(tagOnly.result.current.isSuccess).toBe(true));

    // Each hook reads back one page from its own entry.
    for (const key of [queryKeys.links({ tag: 'frontend' }), queryKeys.tagOnlyList('frontend')]) {
      expect(queryClient.getQueryData<InfiniteData<LinksResponse>>(key)?.pages).toEqual([page]);
    }

    // Sanity: the two keys are genuinely distinct entries in the cache, not
    // the same object read twice.
    expect(queryKeys.links({ tag: 'frontend' })).not.toEqual(queryKeys.tagOnlyList('frontend'));
  });
});

describe('useSearchLinks', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches and returns results for a non-empty query', async () => {
    const response = { results: [{ id: '1', rank: 0.5 }] };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(response));

    const { result } = renderHook(() => useSearchLinks('typescript'), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.pages).toEqual([response]);
    expect(fetch).toHaveBeenCalledWith(
      '/api/links/search?q=typescript',
      expect.objectContaining({
        credentials: 'include',
      }),
    );
  });

  it('is disabled (never fetches) for an empty/blank query', () => {
    renderHook(() => useSearchLinks('   '), { wrapper });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('trims the query before both the request and the cache key', async () => {
    const response = { results: [] as unknown[] };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(response));

    const { result } = renderHook(() => useSearchLinks('  hooks  '), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetch).toHaveBeenCalledWith(
      '/api/links/search?q=hooks',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('an empty result set resolves cleanly (the "nothing found" case)', async () => {
    const response = { results: [] as unknown[] };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(response));

    const { result } = renderHook(() => useSearchLinks('nosuchtermxyz'), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.pages[0]?.results).toEqual([]);
  });

  it('re-enables and fetches when the query goes from blank to non-blank', async () => {
    const response = { results: [{ id: '1', rank: 1 }] };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(response));

    const { result, rerender } = renderHook(({ q }) => useSearchLinks(q), {
      wrapper,
      initialProps: { q: '' },
    });
    expect(fetch).not.toHaveBeenCalled();

    rerender({ q: 'typescript' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetch).toHaveBeenCalledWith(
      '/api/links/search?q=typescript',
      expect.objectContaining({
        credentials: 'include',
      }),
    );
  });
});

describe('useCaptureLink', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Like the module-level `wrapper`, but returns the `QueryClient` too so a test can inspect/seed its cache directly. */
  function makeWrapper() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function CaptureWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    return { queryClient, CaptureWrapper };
  }

  it('POSTs to /api/links with the given url/tags', async () => {
    const { CaptureWrapper } = makeWrapper();
    const created = makeLink({ id: 'server-1', url: 'https://example.com' });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: created, deduped: false }, 201));

    const { result } = renderHook(() => useCaptureLink(), { wrapper: CaptureWrapper });

    await act(async () => {
      await result.current.mutateAsync({ url: 'https://example.com', tags: ['mcp'] });
    });

    expect(fetch).toHaveBeenCalledWith('/api/links', {
      method: 'POST',
      headers: { 'X-Silo-CSRF': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com', tags: ['mcp'], source: 'web' }),
      credentials: 'include',
    });
  });

  it("stamps source: 'web' on the request body regardless of what the caller passed", async () => {
    const { CaptureWrapper } = makeWrapper();
    const created = makeLink({ id: 'server-2', url: 'https://example.com/b' });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: created, deduped: false }, 201));

    const { result } = renderHook(() => useCaptureLink(), { wrapper: CaptureWrapper });

    await act(async () => {
      await result.current.mutateAsync({ url: 'https://example.com/b' });
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.source).toBe('web');
  });

  it('optimistically prepends a placeholder row to the untagged links cache before the server responds', async () => {
    const { queryClient, CaptureWrapper } = makeWrapper();
    const existing: LinksResponse = { links: [makeLink({ id: 'existing' })] };
    queryClient.setQueryData(queryKeys.links(), {
      pages: [existing],
      pageParams: [undefined],
    });

    // Never resolves during this assertion window — lets us inspect the optimistic (pre-response) state.
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(() => {}));

    const { result } = renderHook(() => useCaptureLink(), { wrapper: CaptureWrapper });

    act(() => {
      result.current.mutate({ url: 'https://new-example.com' });
    });

    await waitFor(() => {
      const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
      expect(cache?.pages[0]?.links).toHaveLength(2);
    });
    const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
    const optimisticLink = cache?.pages[0]?.links[0];
    expect(optimisticLink?.url).toBe('https://new-example.com');
    expect(optimisticLink?.captureStatus).toBe('enriching');
    // The pre-existing row is still there, just pushed down.
    expect(cache?.pages[0]?.links[1]?.id).toBe('existing');
  });

  it('rolls back the optimistic insert on a failed capture', async () => {
    const { queryClient, CaptureWrapper } = makeWrapper();
    const existing: LinksResponse = { links: [makeLink({ id: 'existing' })] };
    queryClient.setQueryData(queryKeys.links(), {
      pages: [existing],
      pageParams: [undefined],
    });

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'invalid_url', message: 'Not a valid http(s) URL' }, 400),
    );

    const { result } = renderHook(() => useCaptureLink(), { wrapper: CaptureWrapper });

    await act(async () => {
      await result.current.mutateAsync({ url: 'not-a-url' }).catch(() => {});
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
    // Rolled back to exactly the pre-mutation snapshot — no optimistic row left behind.
    expect(cache?.pages).toEqual([existing]);
  });

  it('one capture failing does not roll back a DIFFERENT still-in-flight capture (id-scoped rollback, not snapshot-restore)', async () => {
    const { queryClient, CaptureWrapper } = makeWrapper();
    queryClient.setQueryData(queryKeys.links(), {
      pages: [{ links: [] } satisfies LinksResponse],
      pageParams: [undefined],
    });

    let resolveSecond!: (value: Response) => void;
    vi.mocked(fetch)
      // A fails immediately.
      .mockResolvedValueOnce(
        jsonResponse({ error: 'invalid_url', message: 'Not a valid http(s) URL' }, 400),
      )
      // B stays in flight while A's rollback runs.
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { result } = renderHook(() => useCaptureLink(), { wrapper: CaptureWrapper });

    act(() => {
      result.current.mutate({ url: 'not-a-url' }); // A
    });
    act(() => {
      result.current.mutate({ url: 'https://two.example.com' }); // B
    });

    // A's rollback has run (its placeholder is gone); B's placeholder must still be present.
    await waitFor(() => {
      const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
      const urls = cache?.pages[0]?.links.map((l) => l.url) ?? [];
      expect(urls).toEqual(['https://two.example.com']);
    });

    resolveSecond(jsonResponse({ link: makeLink({ id: 's2' }), deduped: false }, 201));
  });

  it('captures safely with a plain recents cache and invalidates it on settle', async () => {
    const { queryClient, CaptureWrapper } = makeWrapper();
    const recents = { links: [makeLink({ id: 'recent' })] };
    queryClient.setQueryData(queryKeys.recentLinks(), recents);
    const created = makeLink({ id: 'captured', url: 'https://example.com/new' });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: created, deduped: false }, 201));
    const { result } = renderHook(() => useCaptureLink(), { wrapper: CaptureWrapper });
    await act(async () => {
      await result.current.mutateAsync({ url: created.url });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queryClient.getQueryData(queryKeys.recentLinks())).toEqual(recents);
    expect(queryClient.getQueryState(queryKeys.recentLinks())?.isInvalidated).toBe(true);
  });

  it('invalidates links/counts/tags on settle (success), reconciling with the server (dedup-safe) — without a redundant duplicate invalidate on the ["links", {}] subkey', async () => {
    const { queryClient, CaptureWrapper } = makeWrapper();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const created = makeLink({ id: 'server-1', url: 'https://example.com' });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: created, deduped: true }, 201));

    const { result } = renderHook(() => useCaptureLink(), { wrapper: CaptureWrapper });

    await act(async () => {
      await result.current.mutateAsync({ url: 'https://example.com' });
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(queryKeys.counts());
    expect(invalidatedKeys).toContainEqual(queryKeys.tags());
    expect(invalidatedKeys).toContainEqual(['links']);
    // queryKeys.links() (= ['links', {}]) is a subkey the ['links'] prefix
    // invalidate above already covers — a separate call on it would be
    // fully redundant, so onSettled must not fire it.
    const linksInvalidateCalls = invalidateSpy.mock.calls.filter(
      (call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(queryKeys.links()),
    );
    expect(linksInvalidateCalls).toHaveLength(0);
  });

  it('two concurrent captures both land as optimistic rows without stomping each other', async () => {
    const { queryClient, CaptureWrapper } = makeWrapper();
    queryClient.setQueryData(queryKeys.links(), {
      pages: [{ links: [] } satisfies LinksResponse],
      pageParams: [undefined],
    });

    let resolveFirst!: (value: Response) => void;
    let resolveSecond!: (value: Response) => void;
    vi.mocked(fetch)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { result } = renderHook(() => useCaptureLink(), { wrapper: CaptureWrapper });

    act(() => {
      result.current.mutate({ url: 'https://one.example.com' });
    });
    act(() => {
      result.current.mutate({ url: 'https://two.example.com' });
    });

    await waitFor(() => {
      const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
      expect(cache?.pages[0]?.links).toHaveLength(2);
    });

    resolveFirst(jsonResponse({ link: makeLink({ id: 's1' }), deduped: false }, 201));
    resolveSecond(jsonResponse({ link: makeLink({ id: 's2' }), deduped: false }, 201));

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });
});

describe('useEditLink', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('PATCHes only the given fields to /api/links/:id', async () => {
    const updated = makeLink({ id: '1', title: 'New title' });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: updated }, 200));

    const { result } = renderHook(() => useEditLink('1'), { wrapper });

    let response: unknown;
    await act(async () => {
      response = await result.current.mutateAsync({ title: 'New title' });
    });

    expect(fetch).toHaveBeenCalledWith('/api/links/1', {
      method: 'PATCH',
      headers: { 'X-Silo-CSRF': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'New title' }),
      credentials: 'include',
      signal: expect.any(AbortSignal),
    });
    expect(response).toEqual({ link: updated });
  });

  it('invalidates links/link on settle, but NOT counts/tags (an edit never touches tag membership or live/trash counts)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function TestWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: makeLink({ id: '1' }) }, 200));

    const { result } = renderHook(() => useEditLink('1'), { wrapper: TestWrapper });

    await act(async () => {
      await result.current.mutateAsync({ description: 'new desc' });
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(['links']);
    expect(invalidatedKeys).toContainEqual(['link']);
    expect(invalidatedKeys).not.toContainEqual(queryKeys.counts());
    expect(invalidatedKeys).not.toContainEqual(queryKeys.tags());
  });

  it('surfaces an error for a failed edit', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'not_found', message: 'No live link with id 1' }, 404),
    );

    const { result } = renderHook(() => useEditLink('1'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({ title: 'x' }).catch(() => {});
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});

describe('useTrashLink', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeWrapper() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function TrashWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    return { queryClient, TrashWrapper };
  }

  it('POSTs to /api/links/:id/trash', async () => {
    const { TrashWrapper } = makeWrapper();
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ link: makeLink({ id: '1', tags: [] }) }, 200),
    );

    const { result } = renderHook(() => useTrashLink(), { wrapper: TrashWrapper });

    await act(async () => {
      await result.current.mutateAsync('1');
    });

    expect(fetch).toHaveBeenCalledWith('/api/links/1/trash', {
      method: 'POST',
      headers: { 'X-Silo-CSRF': '1', 'content-type': 'application/json' },
      body: JSON.stringify({}),
      credentials: 'include',
    });
  });

  it('optimistically removes the row from every cached links list before the server responds', async () => {
    const { queryClient, TrashWrapper } = makeWrapper();
    const existing: LinksResponse = {
      links: [makeLink({ id: 'target' }), makeLink({ id: 'keep' })],
    };
    queryClient.setQueryData(queryKeys.links(), { pages: [existing], pageParams: [undefined] });

    vi.mocked(fetch).mockImplementationOnce(() => new Promise(() => {}));

    const { result } = renderHook(() => useTrashLink(), { wrapper: TrashWrapper });

    act(() => {
      result.current.mutate('target');
    });

    await waitFor(() => {
      const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
      expect(cache?.pages[0]?.links.map((l) => l.id)).toEqual(['keep']);
    });
  });

  it('restores the row from the pre-mutation snapshot if the trash call fails', async () => {
    const { queryClient, TrashWrapper } = makeWrapper();
    const existing: LinksResponse = { links: [makeLink({ id: 'target' })] };
    queryClient.setQueryData(queryKeys.links(), { pages: [existing], pageParams: [undefined] });

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'not_found', message: 'gone' }, 404),
    );

    const { result } = renderHook(() => useTrashLink(), { wrapper: TrashWrapper });

    await act(async () => {
      await result.current.mutateAsync('target').catch(() => {});
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
    expect(cache?.pages).toEqual([existing]);
  });

  it('a failed trash does not clobber a DIFFERENT row written into the same cache entry while the trash call was in flight (id-scoped restore, not a whole-cache snapshot)', async () => {
    // Regression: an earlier version of useTrashLink snapshotted the WHOLE
    // matching `['links']` cache entry in `onMutate` (via `getQueriesData`)
    // and restored that whole snapshot verbatim in `onError` — which would
    // silently WIPE OUT any row written into the same cache entry after the
    // snapshot was taken but before the failed trash's rollback ran (e.g. a
    // concurrent tag mutation's invalidate-driven refetch landing on the same
    // link, or another capture). This test reproduces exactly that ordering:
    // seed 'target' alone, start trashing it (onMutate snapshots + removes
    // it), then — while the trash POST is still unresolved — write 'other'
    // into the SAME cache entry (standing in for a concurrent mutation's
    // write), then let the trash call fail. A whole-snapshot restore would
    // overwrite the cache back to "[target]" and silently drop 'other'; the
    // id-scoped restore re-inserts only 'target', leaving 'other' intact.
    const { queryClient, TrashWrapper } = makeWrapper();
    const existing: LinksResponse = { links: [makeLink({ id: 'target' })] };
    queryClient.setQueryData(queryKeys.links(), { pages: [existing], pageParams: [undefined] });

    let resolveTrash!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTrash = resolve;
        }),
    );

    const { result } = renderHook(() => useTrashLink(), { wrapper: TrashWrapper });

    act(() => {
      result.current.mutate('target');
    });

    // Wait for the optimistic removal to land (onMutate has run).
    await waitFor(() => {
      const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
      expect(cache?.pages[0]?.links).toHaveLength(0);
    });

    // A concurrent write lands in the SAME cache entry while trash is still in flight.
    act(() => {
      const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
      queryClient.setQueryData(queryKeys.links(), {
        ...cache,
        pages: [{ links: [makeLink({ id: 'other' })] }],
      });
    });

    resolveTrash(jsonResponse({ error: 'not_found', message: 'gone' }, 404));

    await waitFor(() => expect(result.current.isError).toBe(true));
    const cache = queryClient.getQueryData<{ pages: LinksResponse[] }>(queryKeys.links());
    const ids = cache?.pages[0]?.links.map((l) => l.id).sort();
    expect(ids).toEqual(['other', 'target']);
  });

  it("invalidates links/counts/tags on settle (a link moving to trash drops the live count AND its tags' per-tag counts)", async () => {
    const { queryClient, TrashWrapper } = makeWrapper();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ link: makeLink({ id: '1', tags: [] }) }, 200),
    );

    const { result } = renderHook(() => useTrashLink(), { wrapper: TrashWrapper });

    await act(async () => {
      await result.current.mutateAsync('1');
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(['links']);
    expect(invalidatedKeys).toContainEqual(queryKeys.counts());
    expect(invalidatedKeys).toContainEqual(queryKeys.tags());
  });
});

describe('useAddTag / useRemoveTag', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('useAddTag POSTs { tag } to /api/links/:id/tags', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ link: makeLink({ id: '1', tags: ['mcp'] }) }, 200),
    );

    const { result } = renderHook(() => useAddTag('1'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync('mcp');
    });

    expect(fetch).toHaveBeenCalledWith('/api/links/1/tags', {
      method: 'POST',
      headers: { 'X-Silo-CSRF': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ tag: 'mcp' }),
      credentials: 'include',
    });
  });

  it('useRemoveTag DELETEs /api/links/:id/tags/:tag (URL-encoded)', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: makeLink({ id: '1' }) }, 200));

    const { result } = renderHook(() => useRemoveTag('1'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync('a tag');
    });

    expect(fetch).toHaveBeenCalledWith('/api/links/1/tags/a%20tag', {
      method: 'DELETE',
      headers: { 'X-Silo-CSRF': '1' },
      credentials: 'include',
    });
  });

  it('useAddTag invalidates links/tags on settle, but NOT counts (tag membership changes, live/trash counts do not)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function TagsWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: makeLink({ id: '1' }) }, 200));

    const { result } = renderHook(() => useAddTag('1'), { wrapper: TagsWrapper });
    await act(async () => {
      await result.current.mutateAsync('mcp');
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(['links']);
    expect(invalidatedKeys).toContainEqual(queryKeys.tags());
    expect(invalidatedKeys).not.toContainEqual(queryKeys.counts());
  });

  it('useRemoveTag invalidates links/tags on settle, but NOT counts (mirrors useAddTag)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function TagsWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: makeLink({ id: '1' }) }, 200));

    const { result } = renderHook(() => useRemoveTag('1'), { wrapper: TagsWrapper });
    await act(async () => {
      await result.current.mutateAsync('mcp');
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(['links']);
    expect(invalidatedKeys).toContainEqual(queryKeys.tags());
    expect(invalidatedKeys).not.toContainEqual(queryKeys.counts());
  });
});

describe('useCreateTag', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('POSTs { name } to /api/tags and invalidates tags on settle', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function CreateTagWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ name: 'design' }, 201));

    const { result } = renderHook(() => useCreateTag(), { wrapper: CreateTagWrapper });

    await act(async () => {
      await result.current.mutateAsync('design');
    });

    expect(fetch).toHaveBeenCalledWith('/api/tags', {
      method: 'POST',
      headers: { 'X-Silo-CSRF': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'design' }),
      credentials: 'include',
    });
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(queryKeys.tags());
  });

  it('surfaces an error for a blank/invalid tag name', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'validation_error', message: 'Tag name must not be blank' }, 400),
    );

    const { result } = renderHook(() => useCreateTag(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync('   ').catch(() => {});
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});

describe('useTrashList', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('goes from loading to success with the trash payload', async () => {
    const trash = { links: [makeTrashLink({ id: '1' })] };
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(trash));

    const { result } = renderHook(() => useTrashList(), { wrapper });

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.pages).toEqual([trash]);
    expect(fetch).toHaveBeenCalledWith(
      '/api/trash',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('does NOT fetch when enabled: false (the command palette gates this to trash scope)', async () => {
    renderHook(() => useTrashList({ enabled: false }), { wrapper });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('surfaces an error state when the request fails', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'internal_error', message: 'Internal server error' }, 500),
    );

    const { result } = renderHook(() => useTrashList(), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});

describe('useRestoreLink', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeWrapper() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function RestoreWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    return { queryClient, RestoreWrapper };
  }

  it('POSTs to /api/links/:id/restore', async () => {
    const { RestoreWrapper } = makeWrapper();
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ outcome: 'restored', link: makeLink({ id: '1' }) }, 200),
    );

    const { result } = renderHook(() => useRestoreLink(), { wrapper: RestoreWrapper });

    await act(async () => {
      await result.current.mutateAsync('1');
    });

    expect(fetch).toHaveBeenCalledWith('/api/links/1/restore', {
      method: 'POST',
      headers: { 'X-Silo-CSRF': '1', 'content-type': 'application/json' },
      body: JSON.stringify({}),
      credentials: 'include',
    });
  });

  it('optimistically removes the row from the trash cache before the server responds', async () => {
    const { queryClient, RestoreWrapper } = makeWrapper();
    const existing: InfiniteData<TrashResponse> = {
      pages: [{ links: [makeTrashLink({ id: 'target' }), makeTrashLink({ id: 'keep' })] }],
      pageParams: [undefined],
    };
    queryClient.setQueryData(queryKeys.trash(), existing);

    vi.mocked(fetch).mockImplementationOnce(() => new Promise(() => {}));

    const { result } = renderHook(() => useRestoreLink(), { wrapper: RestoreWrapper });

    act(() => {
      result.current.mutate('target');
    });

    await waitFor(() => {
      const cache = queryClient.getQueryData<InfiniteData<TrashResponse>>(queryKeys.trash());
      expect(cache?.pages[0]?.links.map((l) => l.id)).toEqual(['keep']);
    });
  });

  it('re-inserts the row if the restore call fails', async () => {
    const { queryClient, RestoreWrapper } = makeWrapper();
    const existing: InfiniteData<TrashResponse> = {
      pages: [{ links: [makeTrashLink({ id: 'target' })] }],
      pageParams: [undefined],
    };
    queryClient.setQueryData(queryKeys.trash(), existing);

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'not_found', message: 'gone' }, 404),
    );

    const { result } = renderHook(() => useRestoreLink(), { wrapper: RestoreWrapper });

    await act(async () => {
      await result.current.mutateAsync('target').catch(() => {});
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    const cache = queryClient.getQueryData<InfiniteData<TrashResponse>>(queryKeys.trash());
    expect(cache?.pages[0]?.links.map((l) => l.id)).toEqual(['target']);
  });

  it('invalidates trash/links/counts/tags on settle (restoring un-trashes a link)', async () => {
    const { queryClient, RestoreWrapper } = makeWrapper();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ outcome: 'restored', link: makeLink({ id: '1' }) }, 200),
    );

    const { result } = renderHook(() => useRestoreLink(), { wrapper: RestoreWrapper });

    await act(async () => {
      await result.current.mutateAsync('1');
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(queryKeys.trash());
    expect(invalidatedKeys).toContainEqual(queryKeys.counts());
    expect(invalidatedKeys).toContainEqual(['links']);
    expect(invalidatedKeys).toContainEqual(queryKeys.tags());
  });
});

describe('useDeleteNow', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeWrapper() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function DeleteWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    return { queryClient, DeleteWrapper };
  }

  it('DELETEs /api/trash/:id', async () => {
    const { DeleteWrapper } = makeWrapper();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 204 }));

    const { result } = renderHook(() => useDeleteNow(), { wrapper: DeleteWrapper });

    await act(async () => {
      await result.current.mutateAsync('1');
    });

    expect(fetch).toHaveBeenCalledWith('/api/trash/1', {
      method: 'DELETE',
      headers: { 'X-Silo-CSRF': '1' },
      credentials: 'include',
    });
  });

  it('optimistically removes the row from the trash cache before the server responds', async () => {
    const { queryClient, DeleteWrapper } = makeWrapper();
    const existing: InfiniteData<TrashResponse> = {
      pages: [{ links: [makeTrashLink({ id: 'target' })] }],
      pageParams: [undefined],
    };
    queryClient.setQueryData(queryKeys.trash(), existing);

    vi.mocked(fetch).mockImplementationOnce(() => new Promise(() => {}));

    const { result } = renderHook(() => useDeleteNow(), { wrapper: DeleteWrapper });

    act(() => {
      result.current.mutate('target');
    });

    await waitFor(() => {
      const cache = queryClient.getQueryData<InfiniteData<TrashResponse>>(queryKeys.trash());
      expect(cache?.pages[0]?.links).toHaveLength(0);
    });
  });

  it('re-inserts the row if the delete call fails (the delete never actually happened)', async () => {
    const { queryClient, DeleteWrapper } = makeWrapper();
    const existing: InfiniteData<TrashResponse> = {
      pages: [{ links: [makeTrashLink({ id: 'target' })] }],
      pageParams: [undefined],
    };
    queryClient.setQueryData(queryKeys.trash(), existing);

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'not_found', message: 'gone' }, 404),
    );

    const { result } = renderHook(() => useDeleteNow(), { wrapper: DeleteWrapper });

    await act(async () => {
      await result.current.mutateAsync('target').catch(() => {});
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    const cache = queryClient.getQueryData<InfiniteData<TrashResponse>>(queryKeys.trash());
    expect(cache?.pages[0]?.links.map((l) => l.id)).toEqual(['target']);
  });

  it('invalidates trash/counts on settle', async () => {
    const { queryClient, DeleteWrapper } = makeWrapper();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 204 }));

    const { result } = renderHook(() => useDeleteNow(), { wrapper: DeleteWrapper });

    await act(async () => {
      await result.current.mutateAsync('1');
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(queryKeys.trash());
    expect(invalidatedKeys).toContainEqual(queryKeys.counts());
  });
});

describe('useEmptyTrash', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('DELETEs /api/trash and invalidates trash/counts on settle', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function EmptyWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ deleted: 3 }, 200));

    const { result } = renderHook(() => useEmptyTrash(), { wrapper: EmptyWrapper });

    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(fetch).toHaveBeenCalledWith('/api/trash', {
      method: 'DELETE',
      headers: { 'X-Silo-CSRF': '1' },
      credentials: 'include',
    });
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(queryKeys.trash());
    expect(invalidatedKeys).toContainEqual(queryKeys.counts());
  });

  it('surfaces an error if the request fails', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: 'internal_error', message: 'Internal server error' }, 500),
    );

    const { result } = renderHook(() => useEmptyTrash(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync().catch(() => {});
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});

describe('useRetryCapture', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs to /api/links/:id/retry and invalidates links/link on settle, but NOT counts/tags (a retry only resets this link's own captureStatus)", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function RetryWrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ link: makeLink({ id: '1', captureStatus: 'enriching' }) }, 200),
    );

    const { result } = renderHook(() => useRetryCapture('1'), { wrapper: RetryWrapper });

    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(fetch).toHaveBeenCalledWith('/api/links/1/retry', {
      method: 'POST',
      headers: { 'X-Silo-CSRF': '1', 'content-type': 'application/json' },
      body: JSON.stringify({}),
      credentials: 'include',
    });
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(['links']);
    expect(invalidatedKeys).toContainEqual(['link']);
    expect(invalidatedKeys).not.toContainEqual(queryKeys.counts());
    expect(invalidatedKeys).not.toContainEqual(queryKeys.tags());
  });
});

describe('feed refresh feedback', () => {
  it('aborts an in-flight poll and schedules no more work after unmount', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn((_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve(jsonResponse({ id: 'feed' }));
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, unmount } = renderHook(() => useRefreshFeed(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    try {
      act(() => result.current.mutate('feed'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(signal?.aborted).toBe(false);
      unmount();
      expect(signal?.aborted).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });
  it('settles on acceptance and separately refetches until lastPolledAt changes', async () => {
    vi.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.feed('feed'), { feed: { id: 'feed', lastPolledAt: null } });
    let reads = 0;
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) =>
      jsonResponse(
        init?.method === 'POST'
          ? { id: 'feed' }
          : { feed: { id: 'feed', lastPolledAt: ++reads === 2 ? '2026-10-29T12:00:00Z' : null } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useRefreshFeed(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    try {
      act(() => result.current.mutate('feed'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(result.current.isPending).toBe(false);
      expect(result.current.isRefreshing).toBe(true);
      expect(reads).toBe(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(reads).toBe(1);
      expect(result.current.isRefreshing).toBe(true);
      expect(invalidate).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(reads).toBe(2);
      expect(result.current.isRefreshing).toBe(false);
      expect(result.current.isSuccess).toBe(true);
      expect(invalidate).toHaveBeenCalledTimes(2);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.feeds() });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.feedPosts('feed') });
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });
});

describe('feed refresh without a completed poll', () => {
  it.each(['unchanged', 'failed'] as const)(
    'stops after %s polls without invalidating collections',
    async (state) => {
      vi.useFakeTimers();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(queryKeys.feed('feed'), { feed: { id: 'feed', lastPolledAt: null } });
      let reads = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: unknown, init?: RequestInit) => {
          if (init?.method === 'POST') return jsonResponse({ id: 'feed' });
          reads++;
          if (state === 'failed') throw new Error('offline');
          return jsonResponse({ feed: { id: 'feed', lastPolledAt: null } });
        }),
      );
      const invalidate = vi.spyOn(client, 'invalidateQueries');
      const { result, unmount } = renderHook(() => useRefreshFeed(), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
      try {
        act(() => result.current.mutate('feed'));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(12000);
        });
        expect(reads).toBe(state === 'failed' ? 1 : 5);
        expect(result.current.isRefreshing).toBe(false);
        expect(invalidate).not.toHaveBeenCalled();
      } finally {
        unmount();
        client.clear();
        vi.useRealTimers();
      }
    },
  );
});

it('refetches settings when an editor mounts even while row settings are fresh', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fresh = { plugins: { github: { enabled: false } } };
  client.setQueryData(queryKeys.settings(), { plugins: { github: { enabled: true } } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => jsonResponse(fresh)),
  );
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const row = renderHook(() => useSettings({ staleTime: 60_000 }), { wrapper });
  expect(fetch).not.toHaveBeenCalled();
  const editor = renderHook(() => useSettings(), { wrapper });
  await waitFor(() => expect(editor.result.current.data).toEqual(fresh));
  expect(fetch).toHaveBeenCalledTimes(1);
  row.unmount();
  editor.unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it.each([200, 422, 502])(
  'invalidates link detail after Reader refresh settles: %s',
  async (status) => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    client.setQueryData(queryKeys.link('access'), makeLink());
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          status === 200
            ? { contentHtml: '<p>body</p>', contentImages: [], capturedAt: null }
            : { error: 'failed', message: 'failed' },
          status,
        ),
      ),
    );
    const { result } = renderHook(() => useRefreshReader('access'), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await act(async () => {
      await result.current.mutateAsync().catch(() => {});
    });
    expect(client.getQueryState(queryKeys.link('access'))?.isInvalidated).toBe(true);
  },
);
describe('link cleaning settings invalidation', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([true, false])(
    'invalidates link data only for a cleaning patch (%s)',
    async (cleaning) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ theme: 'system' })));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const keys = [
        queryKeys.links(),
        queryKeys.recentLinks(),
        queryKeys.link('a'),
        queryKeys.search('a'),
        queryKeys.tagOnlyList('a'),
        queryKeys.trash(),
        queryKeys.trashSearch('a'),
        queryKeys.feedPosts('a'),
        ['highlights'],
        ['reading-positions'],
        ['link-url', 'a'],
        ['future-link-query'],
      ];
      for (const key of [...keys, queryKeys.counts()]) client.setQueryData(key, { url: 'old' });
      const { result } = renderHook(() => useUpdateSettings(), {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
      await act(async () => {
        await result.current.mutateAsync(
          cleaning
            ? { linkCleaning: { enabled: false, everySite: [], sites: [] } }
            : { theme: 'system' },
        );
      });
      for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(cleaning);
      expect(client.getQueryState(queryKeys.counts())?.isInvalidated).toBe(cleaning);
    },
  );
});
