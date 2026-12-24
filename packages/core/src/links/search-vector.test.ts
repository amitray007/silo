import { postgresReachable } from '@silo/db/test-support/disposable-database';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { setupPgHarness } from '../test-support/pg-harness.js';
import type * as LinksOps from './links.js';

const describeIfPg = postgresReachable() ? describe : describe.skip;

/** `length` characters of words that never repeat, built from `alphabet`. */
function distinctWords(alphabet: string[], wordLength: number, length: number): string {
  const words: string[] = [];
  for (let n = 0; words.length * (wordLength + 1) < length; n++) {
    let word = '';
    for (let rest = n, i = 0; i < wordLength; i++, rest = Math.floor(rest / alphabet.length)) {
      word += alphabet[rest % alphabet.length];
    }
    words.push(word);
  }
  return words.join(' ').slice(0, length);
}

const characters = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => String.fromCodePoint(from + i));

describeIfPg('search_vector bounds on real Postgres', () => {
  const harness = setupPgHarness('silo_core_search_vector_test', () => import('./links.js'));
  const ops = (): typeof LinksOps => harness.mod();

  it.each([
    ['CJK', characters(0x4e00, 20000), 600],
    ['4-byte CJK', characters(0x20000, 20000), 600],
    ['short Latin', characters(0x61, 26), 4],
  ])(
    'stores a link whose every field is full of distinct %s words',
    async (_name, alphabet, size) => {
      const full = (length: number) => distinctWords(alphabet, size, length);

      const link = await ops().createLink({
        url: `https://example.com/${encodeURIComponent(_name)}`,
        sourceKind: 'link',
        title: full(30_000),
        description: full(100_000),
        extractedText: full(5_000_000),
        notes: full(100_000),
      });

      const rows = await harness
        .rawDb()
        .execute(sql`select 1 from links where id = ${link.id} and length(search_vector) > 0`);
      expect(rows.rows).toHaveLength(1);
    },
  );

  it('indexes an ordinary long article to the per-field limit', async () => {
    const vocabulary = distinctWords(characters(0x61, 26), 6, 14_000);
    const body = `${`${vocabulary} `.repeat(40).slice(0, 599_000)} zanzibar`;
    const { id } = await ops().createLink({
      url: 'https://example.com/long-article',
      sourceKind: 'link',
      extractedText: body,
    });

    const rows = await harness
      .rawDb()
      .execute(
        sql`select 1 from links where id = ${id} and search_vector @@ to_tsquery('english', 'zanzibar')`,
      );
    expect(rows.rows).toHaveLength(1);
  });
});
