import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { runMigrations } from '@silo/db/migrate';
import {
  createDisposableDatabase,
  postgresReachable,
} from '@silo/db/test-support/disposable-database';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const suite = postgresReachable() ? describe : describe.skip;
suite('in-memory Librarian MCP', () => {
  let drop: () => void;
  let handle: Awaited<ReturnType<typeof import('./librarian-tools.js')['registerLibrarianTools']>>;
  let db: typeof import('@silo/db');
  beforeAll(async () => {
    const database = createDisposableDatabase('silo_librarian_tools');
    drop = database.drop;
    const pool = new Pool({ connectionString: database.url });
    await runMigrations(drizzle(pool), pool, '../db/drizzle');
    process.env.DATABASE_URL = database.url;
    db = await import('@silo/db');
    handle = await (await import('./librarian-tools.js')).registerLibrarianTools();
  });
  afterAll(async () => {
    await handle?.close();
    await db?.pool.end();
    drop?.();
  });
  it('retries a failed discovery and shares one successful request between callers', async () => {
    const list = vi
      .spyOn(Client.prototype, 'listTools')
      .mockRejectedValueOnce(new Error('offline'));
    try {
      await expect(handle.source.list()).rejects.toThrow('offline');
      const [first, second] = await Promise.all([handle.source.list(), handle.source.list()]);
      expect(list).toHaveBeenCalledTimes(2);
      expect(first).toEqual(second);
      const spec = first.find((tool) => tool.name === 'get_link');
      if (!spec) throw new Error('missing get_link');
      spec.inputSchema.description = 'modified by caller';
      expect(await handle.source.list()).toEqual(second);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      list.mockRestore();
    }
  });
  it('lists all 35 tools and calls get_link against a seeded database', async () => {
    const tools = await handle.source.list();
    expect(tools).toHaveLength(35);
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['get_link', 'hard_delete_link', 'export_links']),
    );
    const [link] = await db.db
      .insert(db.links)
      .values({
        url: 'https://example.com/librarian',
        canonicalUrl: 'https://example.com/librarian',
        title: 'Librarian source',
        sourceKind: 'web',
        captureStatus: 'full',
        extractedText: 'Hard work compounds over decades.',
      })
      .returning();
    if (!link) throw new Error('missing link');
    const result = await handle.source.call('get_link', { id: link.id });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Librarian source');
    expect(result.structured).toMatchObject({
      extractedText: 'Hard work compounds over decades.',
    });
  });
});
