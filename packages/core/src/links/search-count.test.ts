import { postgresReachable } from '@silo/db/test-support/disposable-database';
import { describe, expect, it } from 'vitest';
import { setupPgHarness } from '../test-support/pg-harness.js';

const describeIfPg = postgresReachable() ? describe : describe.skip;

describeIfPg('counts match search (Postgres)', () => {
  const harness = setupPgHarness('silo_search_count', async () => ({
    ...(await import('./links.js')),
    ...(await import('./enrichment.js')),
  }));

  const ids = async (query: string) =>
    (await harness.mod().search(query)).results.map((row) => row.id);

  it('counts what search returns, within a capture status', async () => {
    const core = harness.mod();
    const done = await core.createLink({
      url: 'https://example.com/silhouette',
      sourceKind: 'link',
      title: 'Silhouette drawing',
    });
    await core.createLink({
      url: 'https://example.com/second',
      sourceKind: 'link',
      title: 'Silhouette cutting',
    });
    await core.recordEnrichment(done.id, { status: 'full' });

    expect((await core.countLinks({ query: 'ilhouet' })).total).toBe(2);
    expect((await core.countLinks({ query: 'silhou' })).total).toBe(2);
    expect((await core.countLinks({ query: 'silhouette\u0000drawing' })).total).toBe(1);
    expect(await ids('silhouette\u0000drawing')).toEqual([done.id]);
    expect((await core.countLinks({ status: 'enriching' })).total).toBe(1);
    expect((await core.countLinks({ query: 'silhouette', status: 'enriching' })).total).toBe(1);
  });
});
