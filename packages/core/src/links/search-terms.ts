import { canonicalize } from './canonicalize.js';

const WEB_ADDRESS = /^(https?:\/\/|www\.)/i;
const URL_PUNCTUATION = /[./:_?=&#%+~@,-]+/;

/**
 * The words of a term such as a domain, slug or web address, as the index stores a URL: split on
 * punctuation. A web address is first normalised the way a saved one is.
 */
export function splitUrlTerm(term: string): string | undefined {
  const isAddress = WEB_ADDRESS.test(term);
  const text = isAddress ? canonicalize(term).canonical.replace(WEB_ADDRESS, '') : term;
  const parts = text.split(URL_PUNCTUATION).filter(Boolean);
  return isAddress || parts.length > 1 ? parts.join(' ') : undefined;
}

/** `query` with every punctuated term replaced by its split words. */
export function splitUrlTerms(query: string): string {
  return query
    .trim()
    .split(/\s+/)
    .map((term) => splitUrlTerm(term) ?? term)
    .join(' ');
}
