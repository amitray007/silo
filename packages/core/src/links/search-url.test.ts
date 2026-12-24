import { postgresReachable } from '@silo/db/test-support/disposable-database';
import { describe, expect, it } from 'vitest';
import { setupPgHarness } from '../test-support/pg-harness.js';

const describeIfPg = postgresReachable() ? describe : describe.skip;

describeIfPg('search by URL parts (Postgres)', () => {
  const harness = setupPgHarness('silo_search_url', async () => ({
    ...(await import('./links.js')),
  }));

  const ids = async (query: string) =>
    (await harness.mod().search(query)).results.map((row) => row.id);

  it('finds a saved link by its domain, slug or full address', async () => {
    const core = harness.mod();
    const essay = await core.createLink({
      url: 'https://paulgraham.com/how-to-do-great-work.html',
      sourceKind: 'link',
      title: 'Essay',
    });
    await core.createLink({ url: 'https://example.com/other', sourceKind: 'link', title: 'Other' });

    for (const query of [
      'paulgraham.com',
      'how-to-do-great-work',
      'paulgraham.com/how-to-do',
      'http://www.paulgraham.com/how-to-do-great-work.html?utm_source=x#top',
      'essay paulgraham.com',
    ]) {
      expect(await ids(query), query).toEqual([essay.id]);
    }
  });
});
