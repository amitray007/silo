/** An image, or an address Mermaid or its CSS could request. */
const RESOURCE = /<img|!\[|https?:|\/\/[^\s/\]]|\bdata:\S|@\{[\s\S]*\bimg["']?\s*:/i;
/** Node data, directives, front matter and styles decode `\` escapes, which can spell any of those. */
const ESCAPED = /(@\{|%%\{|^\s*---|\b(style|classDef|linkStyle)\b)[\s\S]*\\/;

/** Mermaid requests what a diagram names while it draws, so such a source stays text. */
export function diagramLoadsResources(source: string): boolean {
  return RESOURCE.test(source) || ESCAPED.test(source);
}

export const DIAGRAM_FAILED_NOTE = 'Diagram could not be rendered';
