import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { runMigrations } from './migrate.js';
import { createDisposableDatabase, postgresReachable } from './test-support/disposable-database.js';

const describeIfPg = postgresReachable() ? describe : describe.skip;

/** A migrations folder that stops before `tag`. */
function migrationsBefore(tag: string): string {
  const journal = JSON.parse(readFileSync('./drizzle/meta/_journal.json', 'utf8')) as {
    entries: { tag: string }[];
  };
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === tag),
  );
  const dir = mkdtempSync(path.join(tmpdir(), 'silo-before-url-repair-'));
  mkdirSync(path.join(dir, 'meta'));
  writeFileSync(path.join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  for (const entry of entries)
    writeFileSync(path.join(dir, `${entry.tag}.sql`), readFileSync(`./drizzle/${entry.tag}.sql`));
  return dir;
}

async function migrate(url: string, folder: string): Promise<void> {
  const pool = new Pool({ connectionString: url });
  await runMigrations(drizzle(pool), pool, folder);
}

describeIfPg('scheme-less url repair migration', () => {
  it('adds https:// only to library rows that look like a host, and keeps every row', async () => {
    const rows = [
      { url: 'example.com/a', expected: 'https://example.com/a' },
      { url: '  sub.example.co.uk/a?b=1#c  ', expected: 'https://sub.example.co.uk/a?b=1#c' },
      { url: 'localhost:3000/x', unsafe: true, expected: 'https://localhost:3000/x' },
      { url: '192.168.1.10/admin', expected: 'https://192.168.1.10/admin' },
      { url: 'https://kept.example.com', expected: 'https://kept.example.com' },
      { url: 'mailto:a@example.com', unsafe: true, expected: 'mailto:a@example.com' },
      { url: 'not a url', expected: 'not a url' },
      { url: 'bad.example.com/x', unsafe: true, expected: 'bad.example.com/x' },
    ];
    const dir = migrationsBefore('0036_schemeless_url_repair');
    const database = createDisposableDatabase('silo_url_repair_migration');
    const check = new Pool({ connectionString: database.url });
    try {
      await migrate(database.url, dir);
      for (const [index, row] of rows.entries())
        await check.query(
          "insert into links (url, canonical_url, source_kind) values ($1, $2, 'link')",
          [row.url, row.unsafe ? `row-${index}#unsafe-x` : `row-${index}`],
        );
      await migrate(database.url, './drizzle');
      const stored = await check.query('select url from links order by canonical_url');
      expect(stored.rows.map((row) => row.url)).toEqual(rows.map((row) => row.expected));
    } finally {
      await check.end();
      database.drop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
