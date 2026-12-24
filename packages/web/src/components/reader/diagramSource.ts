/** An image, or an address Mermaid or its CSS could request. */
const RESOURCE = /<img|!\[|https?:|\/\/[^\s/\]]|\bdata:\S/i;
const IMAGE_KEY = /\bimg["']?\s*:/i;
/** Node data, directives, front matter and styles decode `\` escapes, which can spell any of those. */
const DECODES_ESCAPES = /@\{|%%\{|^\s*---|\b(style|classDef|linkStyle)\b/;

/** Mermaid requests what a diagram names while it draws, so such a source stays text. */
export function diagramLoadsResources(source: string): boolean {
  if (RESOURCE.test(source)) return true;
  // One search from the first match, not one per match: a page can repeat these without end.
  const nodeData = source.indexOf('@{');
  if (nodeData >= 0 && IMAGE_KEY.test(source.slice(nodeData))) return true;
  const decodes = source.search(DECODES_ESCAPES);
  return decodes >= 0 && source.includes('\\', decodes);
}

export const DIAGRAM_FAILED_NOTE = 'Diagram could not be rendered';
