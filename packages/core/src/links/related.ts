import { db, links, linkTags, tags } from '@silo/db';
import { inArray, type SQL, sql } from 'drizzle-orm';
import { buildSnippetHeadline, getById, type SearchResultRow, tagSearchVector } from './links.js';
import { whereLibrary } from './live.js';
import { hydrateTags, listColumns } from './pagination.js';
import { anyWordPrefix } from './search-candidates.js';
import { buildPrefixTsQuery, sanitizeQuery } from './search-query.js';

/**
 * "Find related links": other live library links that share tags or title words with a seed link.
 * No AI. Each term matches by full text and tag names only, with no substring side, so a short word
 * such as "the" cannot match `weather`, and a stopword matches nothing.
 */

/** Default/cap for `findRelated`'s result count — mirrors `effectiveLimit`'s
 * clamp-don't-throw style elsewhere in this package for caller-supplied paging
 * numbers, but expressed locally since `findRelated` isn't itself paginated
 * (it always returns a single bounded page, no cursor). */
const DEFAULT_RELATED_LIMIT = 10;
const MAX_RELATED_LIMIT = 50;
const MIN_RELATED_LIMIT = 1;

/** Clamp `limit` into `[1, 50]`, defaulting to 10 — same clamp-don't-throw posture as `effectiveLimit`. */
function effectiveRelatedLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_RELATED_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), MIN_RELATED_LIMIT), MAX_RELATED_LIMIT);
}

const MAX_TERMS_PER_KIND = 8;

/** The title's distinct words longer than two characters, longest first. */
function significantTitleWords(title: string | null): string[] {
  const words = (title ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 2);
  return [...new Set(words)].sort((a, b) => b.length - a.length);
}

/** Up to eight tag names, then up to eight title words that repeat none of them. */
function relatedTerms(seedTags: ReadonlyArray<string>, title: string | null): string[] {
  const tagTerms = seedTags.slice(0, MAX_TERMS_PER_KIND);
  const used = new Set(tagTerms.map((tag) => tag.toLowerCase()));
  const words = significantTitleWords(title).filter((word) => !used.has(word));
  return [...tagTerms, ...words.slice(0, MAX_TERMS_PER_KIND)];
}

type RankedId = { id: string; rank: number };

/**
 * The best `limit` links by the number of terms they match, then summed rank, then id. Each term
 * counts only its best `window` links. `rank` is that of the first matching term.
 */
async function rankRelated(
  seedId: string,
  terms: ReadonlyArray<string>,
  queries: ReadonlyArray<string>,
  anyQuery: SQL,
  limit: number,
): Promise<RankedId[]> {
  const window = Math.min(limit * 5, 100);
  const termRows = sql.join(
    queries.map((query, i) => sql`(${i}::int, to_tsquery('english', ${query}))`),
    sql`, `,
  );
  // The GIN index and tag names pick the candidates. The concatenation detoasts each candidate's
  // vector once, and `offset 0` keeps the planner from repeating it per term.
  const { rows } = await db.execute<RankedId>(sql`
    with terms(i, q) as (values ${termRows}),
    candidates as (
      select ${links.id} from ${links} where ${whereLibrary(sql`${links.searchVector} @@ ${anyQuery}`)}
      union
      select ${linkTags.linkId} from ${linkTags}
      inner join ${tags} on ${tags.id} = ${linkTags.tagId}
      where to_tsvector('english', ${tags.name}) @@ ${anyWordPrefix(terms.join(' '))}
    ),
    vectors as (
      select ${links.id} as id, ${links.searchVector} || ''::tsvector as body,
        ${tagSearchVector} as tag_names
      from ${links}
      where ${whereLibrary(sql`${links.id} in (select * from candidates)`)}
      offset 0
    ),
    hits as (
      select terms.i, v.id, ts_rank(v.body, terms.q) + ts_rank(v.tag_names, terms.q) as rank
      from vectors v
      inner join terms on v.body @@ terms.q or v.tag_names @@ terms.q
    ),
    windowed as (
      select i, id, rank, row_number() over (partition by i order by rank desc, id) as place
      from hits
    )
    select id, (array_agg(rank order by i))[1] as rank
    from windowed
    where place <= ${window} and id <> ${seedId}
    group by id
    order by count(*) desc, sum(rank::float8) desc, id
    limit ${limit}
  `);
  return rows;
}

/**
 * Up to `limit` (1 to 50, default 10) live library links related to `id`, best first. A missing or
 * trashed seed, or one with no tags and no usable title words, has no related links.
 */
export async function findRelated(id: string, limit?: number): Promise<SearchResultRow[]> {
  const seed = await getById(id);
  if (!seed) return [];

  const terms = relatedTerms(seed.tags, seed.title);
  const queries = terms
    .map((term) => buildPrefixTsQuery(sanitizeQuery(term)))
    .filter((query) => query !== undefined);
  if (queries.length === 0) return [];

  const anyQuery = sql`to_tsquery('english', ${queries.map((query) => `(${query})`).join(' | ')})`;
  const ranked = await rankRelated(seed.id, terms, queries, anyQuery, effectiveRelatedLimit(limit));
  if (ranked.length === 0) return [];

  const { extractedText: _extractedText, ...columns } = listColumns;
  const rows = await db
    .select({ link: columns, snippet: buildSnippetHeadline(anyQuery) })
    .from(links)
    .where(
      whereLibrary(
        inArray(
          links.id,
          ranked.map((row) => row.id),
        ),
      ),
    );
  const hydrated = await hydrateTags(
    db,
    rows.map((row) => row.link),
  );
  const found = new Map(
    hydrated.map((link, i) => [link.id, { ...link, snippet: rows[i]?.snippet }]),
  );
  return ranked.flatMap(({ id, rank }) => {
    const row = found.get(id);
    return row ? [{ ...row, snippet: row.snippet ?? null, rank }] : [];
  });
}
