/**
 * SPA/JS-wall markers in raw HTML: an empty root/app mount point, or a `<noscript>` asking the
 * reader to enable JavaScript. The page text is untrusted, so every step is one linear pass.
 */

const DIV_START = /^<div\b/i;
const ROOT_ID = /\bid=["'](?:root|app)["']/i;
const ENABLE_JS_PHRASE = /enable\s+javascript/i;

/** The text before each `</tag>`, from the end of the previous one. */
function closedBy(html: string, tag: 'div' | 'noscript'): string[] {
  return html.split(new RegExp(`</${tag}>`, 'i')).slice(0, -1);
}

function endsWithEmptyRoot(segment: string): boolean {
  const open = segment.trimEnd();
  if (!open.endsWith('>')) return false;
  const tag = open.slice(open.lastIndexOf('<'));
  return DIV_START.test(tag) && ROOT_ID.test(tag);
}

function noscriptAsksForJs(segment: string): boolean {
  const start = segment.search(/<noscript\b/i);
  if (start === -1) return false;
  const bodyStart = segment.indexOf('>', start);
  return bodyStart !== -1 && ENABLE_JS_PHRASE.test(segment.slice(bodyStart + 1));
}

export function hasSpaWallMarkers(html: string): boolean {
  return (
    closedBy(html, 'div').some(endsWithEmptyRoot) ||
    closedBy(html, 'noscript').some(noscriptAsksForJs)
  );
}
