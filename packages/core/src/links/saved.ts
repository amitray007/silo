import { db, links } from '@silo/db';
import { inArray } from 'drizzle-orm';
import { canonicalForms } from './canonicalize.js';
import { whereLibrary } from './live.js';

/** Match at most 50 input URLs to live canonical URLs in one query. */
export async function findSavedUrls(urls: readonly string[]): Promise<string[]> {
  const candidates = urls.slice(0, 50).flatMap((url) => {
    const forms = canonicalForms(url);
    return forms.length > 0 ? [{ url, forms }] : [];
  });
  if (candidates.length === 0) return [];

  const rows = await db
    .select({ canonicalUrl: links.canonicalUrl })
    .from(links)
    .where(
      whereLibrary(inArray(links.canonicalUrl, [...new Set(candidates.flatMap((c) => c.forms))])),
    );
  const saved = new Set(rows.map((row) => row.canonicalUrl));
  return candidates.filter(({ forms }) => forms.some((f) => saved.has(f))).map(({ url }) => url);
}
