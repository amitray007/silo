import { detectSource, type ReaderContent } from '@silo/core/capture';
import { Defuddle } from 'defuddle/node';
import { JSDOM, VirtualConsole } from 'jsdom';
import { parseHTML } from 'linkedom';
import {
  type DefaultTreeAdapterTypes,
  defaultTreeAdapter,
  html,
  parseFragment,
  serialize,
} from 'parse5';
import { paywallDeclared } from './access.js';
import { prepareBoxSpacing } from './box-spacing.js';
import { isChallengePage } from './challenge-page.js';
import { type EditorCode, prepareCodeEditors, restoreCodeEditors } from './code-editors.js';
import { recoverEmbeddedJson } from './embedded-json.js';
import { FULL_TEXT_THRESHOLD } from './extract-constants.js';
import { sanitizeReaderContent } from './reader-content.js';
import { readerText } from './reader-text.js';
import { enrichRichBlocks, prepareCodeLanguages, prepareGists } from './rich-blocks.js';
import { extractYouTubeWatch } from './youtube-watch.js';

export interface PageContent {
  text?: string;
  reader?: ReaderContent;
  title?: string;
  description?: string;
  videoDescription?: boolean;
  challenge?: boolean;
  access?: 'paywalled' | 'blocked';
}

/** Suppress stylesheet-parser noise while keeping other jsdom errors visible. */
export function buildExtractVirtualConsole(): VirtualConsole {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => {
    if (error.message !== 'Could not parse CSS stylesheet') console.error(error);
  });
  return virtualConsole;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function readerFromText(dom: JSDOM, text: string, url: string): ReaderContent | undefined {
  const paragraph = dom.window.document.createElement('p');
  paragraph.textContent = text;
  return sanitizeReaderContent(paragraph.outerHTML, url, dom);
}

/** Runs only in a terminable thread. No scripts, remote resources, or async extractors. */
export async function extractPageContent(
  html: string,
  url: string,
  description?: string,
): Promise<PageContent> {
  const dom = new JSDOM(html, { url, virtualConsole: buildExtractVirtualConsole() });
  try {
    if (isChallengePage(dom.window.document)) return { challenge: true };
    const youtube = extractYouTubeWatch(html, url, dom);
    if (youtube?.text) {
      return {
        text: youtube.text,
        videoDescription: true,
        ...(youtube.title ? { title: youtube.title } : {}),
        ...(youtube.reader ? { reader: youtube.reader } : {}),
      };
    }
    if (detectSource(url).kind === 'youtube' && description) {
      const reader = readerFromText(dom, description, url);
      return { text: normalizeWhitespace(description), ...(reader ? { reader } : {}) };
    }
    const access = paywallDeclared(dom.window.document) ? { access: 'paywalled' as const } : {};
    return { ...(await extractDocument(dom, url)), ...access };
  } finally {
    dom.window.close();
  }
}

const PLAIN_TAGS = new Set(
  'a abbr address article b blockquote br caption cite code col colgroup dd del details div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li main mark ol p pre q s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul'.split(
    ' ',
  ),
);
// Rich-block markers, custom element options and namespaced attributes stay on jsdom.
const PLAIN_ATTRIBUTES = new Set(
  'alt class colspan datetime decoding dir height href id lang loading reversed rowspan scope src srcset start style title width'.split(
    ' ',
  ),
);

function isPlainArticleNode(node: DefaultTreeAdapterTypes.ChildNode, depth: number): boolean {
  if (defaultTreeAdapter.isTextNode(node)) {
    // The parser has already decoded character references in text.
    return !/\$|\\[[(]/.test(node.value);
  }
  return (
    depth < 64 &&
    defaultTreeAdapter.isElementNode(node) &&
    PLAIN_TAGS.has(node.tagName) &&
    node.childNodes.every((child) => isPlainArticleNode(child, depth + 1))
  );
}

function hasPlainArticleAttributes(
  tag: string,
  attrs: DefaultTreeAdapterTypes.Element['attrs'],
): boolean {
  return attrs.every(
    ({ name, namespace, value }) =>
      !namespace &&
      (PLAIN_ATTRIBUTES.has(name) ||
        (tag === 'ol' && name === 'type') ||
        (tag === 'code' && name === 'data-lang' && value !== 'silo-gist')),
  );
}

function plainArticleHtml(markup: string, quirks: boolean): string | undefined {
  let plain = true;
  const treeAdapter: typeof defaultTreeAdapter = {
    ...defaultTreeAdapter,
    createElement(tag, namespace, attrs) {
      // Check elements as they are created, even if parser repair later removes them.
      const fragmentRoot = tag === 'html' || tag === 'documentmock';
      plain &&=
        namespace === html.NS.HTML &&
        (fragmentRoot || PLAIN_TAGS.has(tag)) &&
        !(quirks && tag === 'table') &&
        hasPlainArticleAttributes(tag, attrs);
      return defaultTreeAdapter.createElement(tag, namespace, attrs);
    },
    adoptAttributes(element, attrs) {
      plain &&= hasPlainArticleAttributes(element.tagName, attrs);
      defaultTreeAdapter.adoptAttributes(element, attrs);
    },
  };
  const context = defaultTreeAdapter.createElement('div', html.NS.HTML, []);
  const options = { scriptingEnabled: false, treeAdapter };
  const fragment = parseFragment(context, markup, options);
  if (!plain || !fragment.childNodes.every((node) => isPlainArticleNode(node, 0))) return undefined;
  // jsdom uses parse5 for inert HTML innerHTML parsing and serialization too.
  return serialize(fragment, options);
}

async function enrichArticleHtml(
  document: Document,
  markup: string,
  codeEditors: Map<string, EditorCode>,
): Promise<string> {
  const rich = document.createElement('div');
  rich.innerHTML = markup;
  restoreCodeEditors(rich, codeEditors);
  restoreCodeEditors(document, codeEditors);
  await enrichRichBlocks(rich);
  return rich.innerHTML;
}

async function extractDocument(dom: JSDOM, url: string): Promise<PageContent> {
  const source = dom.window.document;
  // jsdom repairs malformed HTML (notably the RFC's body/pre nesting). Defuddle's
  // selectors need linkedom; running directly on jsdom hits its selector limit.
  // Static DOMs use explicit visibility hints; jsdom's CSS cascade is too expensive here.
  const codeEditors = prepareCodeEditors(source, true, false);
  prepareBoxSpacing(source);
  prepareGists(source);
  prepareCodeLanguages(source);
  const { document } = parseHTML(dom.serialize());
  Object.defineProperty(document, 'URL', { value: url, configurable: true });
  Object.defineProperty(document, 'styleSheets', { value: [] });
  const view = document.defaultView;
  if (view && !view.getComputedStyle) {
    Object.defineProperty(view, 'getComputedStyle', {
      value: () => ({ display: '' }),
      configurable: true,
    });
  }
  const article = await Defuddle(document, url, {
    useAsync: false,
    fetch: async () => {
      throw new Error('Reader network access is disabled');
    },
  });
  const plainHtml =
    codeEditors.size === 0
      ? plainArticleHtml(article.content, source.compatMode === 'BackCompat')
      : undefined;
  const richHtml = plainHtml ?? (await enrichArticleHtml(source, article.content, codeEditors));
  const reader = sanitizeReaderContent(richHtml, url, dom);
  const result: PageContent = {};
  // Search text follows Defuddle's content, before the stored-HTML byte cap.
  // linkedom's innerHTML uses the same HTML parser, then reparents the entire tree.
  // Its document parser treats the literal '...' as an empty-document shorthand.
  const text = richHtml === '...' ? richHtml : readerText(parseHTML(richHtml).document);
  if (text) result.text = text;
  if (reader) result.reader = reader;
  const defuddleText = result.text;
  applyRecovery(dom, url, result);
  // Embedded article recovery takes precedence over generic page text.
  if (result.text === defuddleText) applyThinTextFallback(source, result);
  return result;
}

function applyRecovery(dom: JSDOM, url: string, result: PageContent): void {
  const text = result.text ?? '';
  if (text.length < FULL_TEXT_THRESHOLD) {
    const recovered = recoverEmbeddedJson(dom);
    if (recovered?.title) result.title = recovered.title;
    if (recovered?.description) result.description = recovered.description;
    if (recovered?.text && recovered.text.length > text.length) {
      result.text = recovered.text;
      const recoveredReader = readerFromText(dom, recovered.text, url);
      if (recoveredReader) result.reader = recoveredReader;
    }
  }
}

/** Recover search text only after severe pruning; never publish a generic body as Reader HTML. */
function applyThinTextFallback(document: Document, result: PageContent): void {
  const length = result.text?.length ?? 0;
  if (length >= 1_000) return;
  // Defuddle works on linkedom, so this original jsdom DOM is still available.
  for (const node of document.querySelectorAll(
    'script, style, nav, header, footer, aside, noscript, template, [hidden], [aria-hidden="true"]',
  ))
    node.remove();
  const main = document.querySelector('main, article') ?? document.body;
  const text = main ? readerText(main) : '';
  if (text.length >= Math.max(FULL_TEXT_THRESHOLD, length * 5)) result.text = text;
}
