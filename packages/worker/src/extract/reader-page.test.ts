import { readFileSync } from 'node:fs';
import * as defuddle from 'defuddle/node';
import { JSDOM } from 'jsdom';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as readerContent from './reader-content.js';
import { extractPageContent } from './reader-page.js';
import { readerText } from './reader-text.js';
import * as richBlocks from './rich-blocks.js';

describe('static Defuddle extraction', () => {
  it('keeps publisher scripts inert and does not fetch resources or async content', async () => {
    const network = vi.fn(() => {
      throw new Error('unexpected network');
    });
    vi.stubGlobal('fetch', network);
    try {
      const result = await extractPageContent(
        '<script>document.querySelector("p").textContent="executed"; fetch("https://evil.test/")</script><link rel="stylesheet" href="https://evil.test/style.css"><article><p>Original article.</p><img src="https://images.example.org/photo.jpg"></article>',
        'https://journal.example.org/article',
      );
      expect(result.text).toContain('Original article.');
      expect(result.text).not.toContain('executed');
      expect(result.reader?.contentImages).toEqual(['https://images.example.org/photo.jpg']);
      const shell = await extractPageContent(
        '<div id="root"></div>',
        'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      );
      expect(shell.reader?.contentHtml).toBe(
        '<figure data-silo-embed=""><a href="https://www.youtube.com/embed/jNQXAC9IVRw" target="_blank" rel="noopener noreferrer">www.youtube.com</a></figure>',
      );
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('plain static article fast path', () => {
  const url = 'https://journal.example.org/article';
  const original = defuddle.Defuddle;

  function useArticle(content: string) {
    vi.spyOn(defuddle, 'Defuddle').mockImplementation(async (...args) => ({
      ...(await original(...args)),
      content,
    }));
    return vi.spyOn(richBlocks, 'enrichRichBlocks');
  }

  function detachedArticle(content: string, source = '<!doctype html>') {
    const dom = new JSDOM(source, { url });
    try {
      const div = dom.window.document.createElement('div');
      div.innerHTML = content;
      const normalized = div.innerHTML;
      const textContainer = parseHTML('<html></html>').document.createElement('div');
      textContainer.innerHTML = normalized;
      return {
        normalized,
        reader: readerContent.sanitizeReaderContent(normalized, url, dom),
        text: readerText(textContainer),
      };
    } finally {
      dom.window.close();
    }
  }

  afterEach(() => vi.restoreAllMocks());

  it('skips rich enrichment and matches output from the detached jsdom div', async () => {
    const content =
      '<article><h2>Notes &amp; examples</h2><p>Read <a href="/guide">the guide</a>.</p><pre><code data-lang="js">first\nsecond</code></pre><img src="/diagram.png" alt="Diagram"><table><tbody><tr><td>Cell</td></tr></tbody></table></article>';
    const enrich = useArticle(content);
    const result = await extractPageContent('<!doctype html><p>Publisher article.</p>', url);

    expect(enrich).not.toHaveBeenCalled();
    expect(result.reader).toEqual(detachedArticle(content).reader);
    expect(result.reader?.contentImages).toEqual(['https://journal.example.org/diagram.png']);
    expect(result.text).toBe('Notes & examplesRead the guide.\nfirst\nsecond\nCell');
  });

  it.each([
    '<table><tr><td>Cell</td></tr></table>',
    '<p title="a &lt; b">Content</p>',
    '<pre>\n\nIndented\ncode</pre>',
    '<main><details><summary>Notes</summary><p>Examples</details></main>',
    '<address>Author</address><ol type=A><li>First<li>Second</ol>',
    '<p>Visit <a href="/guide?q=1&amp;page=2">the guide</a> <img src="/photo.jpg#example" />',
  ])('normalizes %s without constructing a detached jsdom tree', async (content) => {
    const expected = detachedArticle(content);
    const enrich = useArticle(content);
    const sanitize = vi.spyOn(readerContent, 'sanitizeReaderContent');
    const result = await extractPageContent('<!doctype html><p>Publisher article.</p>', url);

    expect(expected.normalized).not.toBe(content);
    expect(enrich).not.toHaveBeenCalled();
    expect(sanitize.mock.calls[0]?.[0]).toBe(expected.normalized);
    expect(result).toEqual({ reader: expected.reader, text: expected.text });
  });

  it.each([
    '<svg><title>Foreign content</title><foreignObject><p>HTML</p></foreignObject></svg>',
    '<math><mi>x</mi></math>',
    '<p xmlns="https://example.org/namespace">Namespaced attribute</p>',
    '<p is="special-paragraph">Customized tag</p>',
    '<special-paragraph>Custom tag</special-paragraph>',
    '<noscript><p>Fallback</p></noscript>',
    '<template><p>Template text</p></template><pre>\n\nCode</pre>',
    '<details open><summary>Open details</summary><p>Text</p></details>',
    '<form><input value="form control"></form><p>Text</p>',
    '<input value="first&#10;second" type="submit"><p>Text</p>',
  ])('keeps jsdom normalization for %s', async (content) => {
    const expected = detachedArticle(content);
    const enrich = useArticle(content);
    const sanitize = vi.spyOn(readerContent, 'sanitizeReaderContent');
    const result = await extractPageContent('<!doctype html><p>Publisher article.</p>', url);

    expect(enrich).toHaveBeenCalledOnce();
    expect(sanitize.mock.calls[0]?.[0]).toBe(expected.normalized);
    expect(result.reader).toEqual(expected.reader);
    expect(result.text).toBe(expected.text || undefined);
  });

  it('uses jsdom for tables in quirks-mode documents', async () => {
    const source = '<p>Publisher article.</p>';
    const content = '<p>Before<table><tr><td>Cell</td></tr></table>After';
    const enrich = useArticle(content);
    const expected = detachedArticle(content, source);

    const result = await extractPageContent(source, url);

    expect(enrich).toHaveBeenCalledOnce();
    expect(result).toEqual({ reader: expected.reader, text: expected.text });
  });

  it('preserves a leading-newline pre block from a document without a doctype', async () => {
    const source = '<pre>Publisher article.</pre>';
    const content = '<pre>\n\nFirst\n  second</pre>';
    const enrich = useArticle(content);
    const expected = detachedArticle(content, source);

    const result = await extractPageContent(source, url);

    expect(enrich).not.toHaveBeenCalled();
    expect(result).toEqual({ reader: expected.reader, text: expected.text });
  });

  it('keeps literal ellipsis as search text', async () => {
    useArticle('...');
    const result = await extractPageContent('<p>Publisher article.</p>', url);

    expect(result.text).toBe('...');
  });

  it('uses the extracted article when the source also contains a search form', async () => {
    const content = '<p>Plain article after extraction.</p>';
    const enrich = useArticle(content);
    const result = await extractPageContent(
      '<nav><form><input name="q"><button>Search</button></form></nav><p>Publisher article.</p>',
      url,
    );
    expect(enrich).not.toHaveBeenCalled();
    expect(result.reader).toEqual(detachedArticle(content).reader);
  });

  it('restores editor code even when Defuddle drops its marker', async () => {
    const content = '<p>Plain article after extraction.</p>';
    const enrich = useArticle(content);
    const result = await extractPageContent(
      '<article><div class="cm-editor"><div class="cm-content"><div class="cm-line">let x = 1;</div></div></div></article>',
      url,
    );
    expect(enrich).toHaveBeenCalledOnce();
    expect(result.reader).toEqual(detachedArticle(content).reader);
  });

  it.each([
    ['<blockquote data-callout="note">Body</blockquote>', 'data-callout="note"'],
    ['<pre><code data-lang="silo-gist">Invalid Gist URL</code></pre>', 'Invalid Gist URL'],
    ['<p>Math \\(x^2\\).</p>', '<math'],
    ['<p>Math &#36;x^2&#36;.</p>', '<math'],
    ['<p>Math &bsol;&#91;x^2&bsol;&#93;.</p>', '<math'],
  ])('uses rich enrichment for %s', async (content, expected) => {
    const enrich = useArticle(content);
    const result = await extractPageContent('<p>Publisher article.</p>', url);

    expect(enrich).toHaveBeenCalledOnce();
    expect(result.reader?.contentHtml).toContain(expected);
  });
});

it('rescues search text after severe pruning without publishing generic body HTML', async () => {
  const original = defuddle.Defuddle;
  const parse = vi.spyOn(defuddle, 'Defuddle').mockImplementation(async (...args) => ({
    ...(await original(...args)),
    content: '<p>Small captured fragment.</p>',
  }));
  const body = 'The article explains how to build and maintain useful software. '.repeat(30).trim();
  try {
    const result = await extractPageContent(
      `<header>Site menu</header><main><p>${body}</p></main><footer>Footer links</footer>`,
      'https://journal.example.org/article',
    );
    expect(result.text).toBe(body);
    expect(result.text).not.toMatch(/Site menu|Footer links/);
    expect(result.reader?.contentHtml).toBe('<p>Small captured fragment.</p>');
    const short = await extractPageContent(
      `<nav>${body}</nav><main><p>Short original note.</p></main>`,
      'https://journal.example.org/note',
    );
    expect(short.text).toBe('Small captured fragment.');
  } finally {
    parse.mockRestore();
  }
});

it('extracts the fidelity fixture with searchable math, an embed, open details and image sizes', async () => {
  const html = readFileSync(
    new URL('./__fixtures__/reader-fidelity.html', import.meta.url),
    'utf8',
  );
  const result = await extractPageContent(html, 'https://journal.example.org/fidelity');
  expect(result.text).toContain('A useful equation is x = 7.');
  expect(result.reader?.contentImages).toEqual(['https://images.example.org/diagram.png']);
  expect(result.reader?.contentHtml).toBe(
    '<article><p>A useful equation is <math display="inline"><mrow><mi>x</mi> <mo>=</mo> <mn>7</mn></mrow></math>. This article keeps formulas and illustrations together for readers.</p><figure data-silo-embed=""><a href="https://www.youtube.com/embed/jNQXAC9IVRw" target="_blank" rel="noopener noreferrer">www.youtube.com</a></figure> <details open=""><summary>Explanation</summary> <p>This explanation keeps the mathematical reasoning visible to the reader. This explanation keeps the mathematical reasoning visible to the reader. This explanation keeps the mathematical reasoning visible to the reader. This explanation keeps the mathematical reasoning visible to the reader. This explanation keeps the mathematical reasoning visible to the reader. </p></details><img src="https://images.example.org/diagram.png" alt="Diagram" width="320" height="180"> <p>The conclusion keeps the article complete and describes the diagram above.</p></article>',
  );
});
