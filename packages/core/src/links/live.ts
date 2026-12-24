import { links } from '@silo/db';
import { and, eq, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import { pageForm } from './canonicalize.js';

/**
 * Rows stored under one of `canonicals`. The indexes are on the hash, because a
 * long url does not fit a btree entry; a lookup without `md5()` cannot use them.
 */
export function whereCanonicalUrl(...canonicals: string[]): SQL {
  const hashes = canonicals.map((canonical) => sql`md5(${canonical})`);
  return sql`(${inArray(sql`md5(${links.canonicalUrl})`, hashes)} and ${inArray(links.canonicalUrl, canonicals)})`;
}

/**
 * Rows that are a saved copy of `url`. A row stored under the page without its
 * fragment counts only when it was saved from this exact address.
 */
export function whereSavedAs(url: string, forms: string[]): SQL {
  return sql`(${whereCanonicalUrl(...forms)} or (${whereCanonicalUrl(pageForm(url))} and ${links.url} = ${url}))`;
}

/** Home, tags, search, and other library collections exclude feed posts. */
export function whereLibrary(...conditions: ReadonlyArray<SQL | undefined>): SQL {
  const predicate = and(isNull(links.deletedAt), isNull(links.feedId), ...conditions);
  if (!predicate) throw new Error('whereLibrary: missing predicate');
  return predicate;
}

/** Live posts belonging to exactly one feed. */
export function whereFeed(feedId: string, ...conditions: ReadonlyArray<SQL | undefined>): SQL {
  const predicate = and(isNull(links.deletedAt), eq(links.feedId, feedId), ...conditions);
  if (!predicate) throw new Error('whereFeed: missing predicate');
  return predicate;
}

/** Trashed library links exclude feed posts. */
export function whereTrashedLibrary(...conditions: ReadonlyArray<SQL | undefined>): SQL {
  const predicate = and(isNotNull(links.deletedAt), isNull(links.feedId), ...conditions);
  if (!predicate) throw new Error('whereTrashedLibrary: missing predicate');
  return predicate;
}

/** by-id lookups span library and feed posts */
export function whereLiveAnywhere(...conditions: ReadonlyArray<SQL | undefined>): SQL {
  const predicate = and(isNull(links.deletedAt), ...conditions);
  if (!predicate) throw new Error('whereLiveAnywhere: missing predicate');
  return predicate;
}
