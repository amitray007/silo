import { runMigrations } from '@silo/db/migrate';
import {
  createDisposableDatabase,
  postgresReachable,
} from '@silo/db/test-support/disposable-database';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SafeFetchResult } from '../fetch/safe-fetch.js';

const describeIfPg = postgresReachable() ? describe : describe.skip;

const limited: SafeFetchResult = { ok: false, reason: 'http-error', status: 403 };
const repo: SafeFetchResult = {
  ok: true,
  html: JSON.stringify({ stargazers_count: 7, forks_count: 2, open_issues_count: 1 }),
  contentType: 'application/json',
  finalUrl: 'https://api.github.com/repos/o/r',
  status: 200,
};

describeIfPg('source retry (integration)', () => {
  let dropDatabase: () => void;
  let core: typeof import('@silo/core');
  let enrichMod: typeof import('../enrich.js');
  let retryMod: typeof import('./source-retry.js');

  beforeAll(async () => {
    const database = createDisposableDatabase('silo_worker_source_retry_test');
    dropDatabase = database.drop;
    const migratePool = new Pool({ connectionString: database.url });
    await runMigrations(drizzle(migratePool), migratePool, '../db/drizzle');

    process.env.DATABASE_URL = database.url;
    core = await import('@silo/core');
    enrichMod = await import('../enrich.js');
    retryMod = await import('./source-retry.js');
  }, 60_000);

  afterAll(async () => {
    const { pool } = await import('@silo/db');
    await pool.end();
    dropDatabase?.();
  });

  const save = (name: string) =>
    core.createLink({ url: `https://github.com/o/${name}`, sourceKind: 'github' });

  it('records the page and queues one retry when the source is rate limited', async () => {
    const link = await save('capture');
    const retrySource = vi.fn(async () => {});
    await enrichMod.enrichLinkRetryingSource(retrySource)(link.id, {
      safeFetch: async () => ({ ...repo, html: '<p>page</p>', contentType: 'text/html' }),
      extract: async () => ({ status: 'partial', title: 'Page title' }),
      enrichSource: async (_kind, _url, _plugins, onRateLimited) => {
        onRateLimited?.();
        return undefined;
      },
      getPluginsSetting: async () => core.SETTINGS_DEFAULTS.plugins,
    });
    expect(retrySource.mock.calls).toEqual([[link.id]]);
    expect(await core.getById(link.id)).toMatchObject({
      title: 'Page title',
      captureStatus: 'partial',
    });
  });

  it('writes only the source data', async () => {
    const link = await save('retry');
    await core.recordEnrichment(link.id, { status: 'partial', title: 'Kept', text: 'Kept text' });
    const before = await core.getById(link.id);
    const queueNext = vi.fn(async () => {});

    await retryMod.runSourceRetry({ linkId: link.id, attempt: 1 }, queueNext, async () => repo);

    expect(await core.getById(link.id)).toEqual({
      ...before,
      sourceData: { kind: 'github', stars: 7, forks: 2, issues: 1 },
      updatedAt: expect.anything(),
    });
    expect(queueNext).not.toHaveBeenCalled();
  });

  it('writes the text of an X post with its source data', async () => {
    const link = await core.createLink({
      url: 'https://x.com/sample_writer/status/20',
      sourceKind: 'twitter',
    });
    await core.recordEnrichment(link.id, { status: 'partial', title: 'Kept' });
    const tweet = {
      text: 'the post itself',
      author: { screen_name: 'sample_writer', name: 'Sample Writer' },
      likes: 1,
      retweets: 0,
      replies: 0,
      quotes: 0,
      bookmarks: 0,
    };

    await retryMod.runSourceRetry(
      { linkId: link.id, attempt: 1 },
      async () => {},
      async () => ({
        ...repo,
        html: JSON.stringify({ code: 200, message: 'OK', tweet }),
      }),
    );

    expect(await core.getById(link.id)).toMatchObject({
      title: 'Kept',
      extractedText: 'the post itself',
      sourceData: { kind: 'twitter', text: 'the post itself' },
    });
  });

  it('queues the next attempt while still rate limited', async () => {
    const link = await save('still');
    const queueNext = vi.fn(async () => {});
    await retryMod.runSourceRetry({ linkId: link.id, attempt: 2 }, queueNext, async () => limited);
    expect(queueNext.mock.calls).toEqual([[link.id, 3]]);
  });

  it('skips a trashed link', async () => {
    const link = await save('trashed');
    await core.softDelete(link.id);
    const fetchFn = vi.fn(async () => repo);
    await retryMod.runSourceRetry({ linkId: link.id, attempt: 1 }, async () => {}, fetchFn);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('logs a failed enqueue instead of throwing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const boss = { send: () => Promise.reject(new Error('down')) } as unknown as PgBoss;
    await expect(retryMod.queueSourceRetry(boss, 'a', 1)).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});
