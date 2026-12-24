import { expect, it, vi } from 'vitest';
import {
  describeMcpTool,
  expectNoLeakedFields,
  seedLink,
} from './test-support/mcp-server-harness.js';

describeMcpTool('silo_clean_shape_test', 'clean link shape', (getContext) => {
  it('skips cleaning settings on count, empty page, ids-only, and missing-link paths', async () => {
    const { core, client } = getContext();
    const cleaner = vi.spyOn(core, 'loadUrlCleaner');
    const missing = '00000000-0000-4000-8000-000000000001';
    try {
      for (const [name, args] of [
        ['list_links', { count_only: true }],
        ['search_links', { query: 'no match', count_only: true }],
        ['list_links', { tag: 'absent-cleaning-test-tag' }],
        ['search_links', { query: 'absentcleaningtestterm' }],
        ['add_link_tag', { ids: [missing], tag: 'test' }],
        ['remove_link_tag', { ids: [missing], tag: 'test' }],
        ['retry_capture', { ids: [missing] }],
        ['restore_link', { ids: [missing] }],
        ['add_link_tag', { id: missing, tag: 'test' }],
        ['remove_link_tag', { id: missing, tag: 'test' }],
        ['retry_capture', { id: missing }],
        ['restore_link', { id: missing }],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBeFalsy();
      }
      expect(cleaner).not.toHaveBeenCalled();
    } finally {
      cleaner.mockRestore();
    }
  });

  it('skips cleaning settings for queryless URLs in list and search pages', async () => {
    const { core, client } = getContext();
    const url = 'https://example.com/queryless-test#section';
    const tag = 'querylesstestterm';
    const id = await seedLink(getContext, url, { title: tag, tags: [tag] });
    const cleaner = vi.spyOn(core, 'loadUrlCleaner');
    try {
      for (const [name, args, key] of [
        ['list_links', { tag }, 'links'],
        ['search_links', { query: tag }, 'results'],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ [key]: [{ id, url, originalUrl: url }] });
      }
      expect(cleaner).not.toHaveBeenCalled();
    } finally {
      cleaner.mockRestore();
    }
  });

  it('uses each newly committed cleaning rule for pages with a mix of URLs', async () => {
    const { client, pool } = getContext();
    const tag = 'mixed-cleaning-test';
    const plain = 'https://example.com/mixed-cleaning-plain';
    const originalUrl = 'https://example.com/mixed-cleaning?ref=remove&x=keep#anchor';
    const plainId = await seedLink(getContext, plain, { tags: [tag] });
    const trackedId = await seedLink(getContext, originalUrl, { tags: [tag] });
    try {
      for (const enabled of [true, false]) {
        // Use a separate connection so the write does not update core's in-process epoch.
        await pool.query(
          'insert into settings (key, value) values ($1, $2) ' +
            'on conflict (key) do update set value = excluded.value',
          ['linkCleaning', JSON.stringify({ enabled, everySite: ['ref'], sites: [] })],
        );
        const result = await client.callTool({ name: 'list_links', arguments: { tag } });
        const url = enabled ? 'https://example.com/mixed-cleaning?x=keep#anchor' : originalUrl;
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          count: 2,
          links: expect.arrayContaining([
            expect.objectContaining({ id: plainId, url: plain, originalUrl: plain }),
            expect.objectContaining({ id: trackedId, url, originalUrl }),
          ]),
        });
        expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining(url) }]);
      }
    } finally {
      await pool.query('delete from settings where key = $1', ['linkCleaning']);
    }
  });

  it('leaves an X article out of detail and discovery shapes', async () => {
    const { core } = getContext();
    const { id } = await core.createLink({
      url: 'https://x.com/sample_writer/status/301',
      sourceKind: 'twitter',
      sourceData: {
        kind: 'twitter',
        text: 'A sample post.',
        authorHandle: 'sample_writer',
        authorName: 'Sample Writer',
        likes: 0,
        reposts: 0,
        replies: 0,
        quotes: 0,
        bookmarks: 0,
        article: { title: 'On paper kites', text: 'Wind first.' },
      },
    });
    const link = await core.getById(id);
    if (!link) throw new Error('missing fixture');
    const { toBaseLinkContent, toSnippetLinkContent } = await import('./link-shape.js');
    for (const result of [
      toBaseLinkContent(link, (url) => url),
      toSnippetLinkContent({ ...link, snippet: null }, (url) => url),
    ]) {
      expect(result.sourceData).toMatchObject({ kind: 'twitter' });
      expect(result.sourceData).not.toHaveProperty('article');
    }
  });

  it('shapes detail and discovery with clean and original URLs', async () => {
    const { core } = getContext();
    const raw = 'https://m.youtube.com/watch?v=1&si=tracking';
    const { id } = await core.createLink({ url: raw, sourceKind: 'link' });
    const link = await core.getById(id);
    if (!link) throw new Error('missing fixture');
    const { toBaseLinkContent, toSnippetLinkContent } = await import('./link-shape.js');
    const cleaner = await core.loadUrlCleaner();
    for (const result of [
      toBaseLinkContent(link, cleaner),
      toSnippetLinkContent({ ...link, snippet: null }, cleaner),
    ]) {
      expect(result.url).toBe('https://m.youtube.com/watch?v=1');
      expect(result.originalUrl).toBe(raw);
      expectNoLeakedFields(result);
    }
  });
});
