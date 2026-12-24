/**
 * A candidate URL may contain commas (Substack, Cloudinary). Only whitespace, or a comma that
 * ends the URL, ends it; after whitespace the next comma ends the descriptor.
 */
const CANDIDATE = /(\S+)((?<!,)\s+[^,]*)?/g;
const EDGE_COMMAS = /^,+|(?<!,),+$/g;

export function srcsetCandidates(srcset: string): { url: string; descriptor: string }[] {
  return Array.from(srcset.matchAll(CANDIDATE), (match) => ({
    url: (match[1] ?? '').replace(EDGE_COMMAS, ''),
    descriptor: match[2]?.trim() ?? '',
  })).filter((candidate) => candidate.url !== '');
}
