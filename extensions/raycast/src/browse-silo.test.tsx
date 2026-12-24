import { showToast } from '@raycast/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { daysUntilPurge, loadScopePage, scopeLabel } from './browse-silo.js';

describe('loadScopePage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(showToast).mockClear();
  });

  function reply(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status });
  }

  it.each([
    ['library', 'http://localhost:8787/api/links?cursor=c1'],
    ['tag:a b', 'http://localhost:8787/api/links?tag=a%20b&cursor=c1'],
    ['trash', 'http://localhost:8787/api/trash?cursor=c1'],
  ] as const)('pages the %s scope with the cursor', async (scope, url) => {
    const fetchMock = vi.fn(async (_url: string) => reply({ links: [], nextCursor: 'c2' }));
    vi.stubGlobal('fetch', fetchMock);

    const page = await loadScopePage(scope, 'c1');

    expect(fetchMock.mock.calls.map(([called]) => called)).toContain(url);
    expect(page?.nextCursor).toBe('c2');
  });

  it('shows a failure toast instead of returning an empty page', async () => {
    vi.stubGlobal('fetch', async () => reply({ message: 'database is down' }, 500));

    expect(await loadScopePage('library')).toBeUndefined();
    expect(showToast).toHaveBeenCalledWith({ style: 'failure', title: 'database is down' });
  });
});

describe('daysUntilPurge', () => {
  it('computes days left until purge', () => {
    const deleted = new Date('2026-07-01T00:00:00Z').toISOString();
    const now = new Date('2026-07-08T00:00:00Z');
    expect(daysUntilPurge(deleted, 30, now)).toBe(23);
  });

  it('never returns negative — a link overdue for purge shows 0', () => {
    const deleted = new Date('2026-01-01T00:00:00Z').toISOString();
    const now = new Date('2026-07-08T00:00:00Z');
    expect(daysUntilPurge(deleted, 30, now)).toBe(0);
  });
});

describe('scopeLabel', () => {
  it('labels the built-in scopes', () => {
    expect(scopeLabel('library')).toBe('Library');
    expect(scopeLabel('trash')).toBe('Trash');
  });

  it('labels a tag scope by its name', () => {
    expect(scopeLabel('tag:design')).toBe('design');
  });
});
