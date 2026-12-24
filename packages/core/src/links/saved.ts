import { db, links } from '@silo/db';
import { and, inArray, or } from 'drizzle-orm';
import { canonicalForms, pageForm } from './canonicalize.js';
import { whereCanonicalUrl, whereLibrary } from './live.js';

/** Match at most 50 input URLs to live canonical URLs in one query. */
export async function findSavedUrls(urls: readonly string[]): Promise<string[]> {
  const candidates = urls.slice(0, 50).flatMap((url) => {
    const forms = canonicalForms(url);
    return forms.length > 0 ? [{ url, forms }] : [];
  });
  if (candidates.length === 0) return [];

  const rows = await db
    .select({ url: links.url, canonicalUrl: links.canonicalUrl })
    .from(links)
    .where(
      whereLibrary(
        or(
          whereCanonicalUrl(...new Set(candidates.flatMap((c) => c.forms))),
          // A row stored without its fragment counts for the exact address it was saved from.
          and(
            whereCanonicalUrl(...new Set(candidates.map((c) => pageForm(c.url)))),
            inArray(
              links.url,
              candidates.map((c) => c.url),
            ),
          ),
        ),
      ),
    );
  const saved = new Set(rows.flatMap((row) => [row.canonicalUrl, row.url]));
  return candidates
    .filter(({ url, forms }) => [url, ...forms].some((form) => saved.has(form)))
    .map(({ url }) => url);
}
