import { DOMParser, parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { extractPageContent } from './reader-page.js';

const url = 'https://journal.example.org/article';
const prose = `
  This guide explains how to read the examples and check the result yourself.
  Start with the smallest input and write down the expected output before you run it.
  Then change one value at a time and compare the new output with your notes.
  You can use the same method to check each example in this article.
`;

describe('Reader extraction selectors', () => {
  it('keeps code in a comment wrapper and removes prose clutter', async () => {
    const result = await extractPageContent(
      `<!doctype html><html><body><article>
        <p>${prose}<span data-testid="reader-comment">Unrelated reader comment.</span></p>
        <div data-testid="example-comment">
          <pre><code><span data-testid="syntax-comment">// Keep this line</span>
const answer = 42;</code></pre>
        </div>
      </article></body></html>`,
      url,
    );

    const { document } = parseHTML(result.reader?.contentHtml ?? '');
    expect(document.querySelector('pre > code')?.textContent?.trim()).toBe(
      '// Keep this line\nconst answer = 42;',
    );
    expect(result.reader?.contentHtml).not.toContain('Unrelated reader comment.');
  });

  it('extracts MathML from a hidden wrapper and drops ordinary hidden text', async () => {
    const result = await extractPageContent(
      `<!doctype html><html><body><article>
        <p>${prose}</p>
        <p>The equation is
          <span style="display: none">
            <math><mrow><mi>q</mi><mo>=</mo><mn>17</mn></mrow></math>
          </span>.
          <span style="display: none">Hidden publisher text.</span>
        </p>
      </article></body></html>`,
      url,
    );

    const { document } = parseHTML(result.reader?.contentHtml ?? '');
    expect(document.querySelector('math mn')?.textContent).toBe('17');
    expect(result.text).toContain('q = 17');
    expect(result.reader?.contentHtml).not.toContain('Hidden publisher text.');
    expect(result.text).not.toContain('Hidden publisher text.');
  });
});

describe('Linkedom selectors', () => {
  it('queries and matches current attributes and ancestors after DOM mutations', () => {
    const { document } = parseHTML('<main></main>');
    const section = document.createElement('section');
    const entry = document.createElement('p');
    document.documentElement.append(section);
    section.append(entry);
    section.setAttribute('class', 'ready');

    const open = 'p[data-state="open"]';
    expect(document.querySelector(open)).toBeNull();
    expect(entry.matches(open)).toBe(false);

    entry.setAttribute('data-state', 'open');
    expect(document.querySelector(open)).toBe(entry);
    expect(entry.matches(open)).toBe(true);

    const underReady = `.ready ${open}`;
    expect(document.querySelector(underReady)).toBe(entry);
    expect(entry.matches(underReady)).toBe(true);

    section.removeAttribute('class');
    expect(document.querySelector(underReady)).toBeNull();
    expect(entry.matches(underReady)).toBe(false);
    expect(document.querySelector(open)).toBe(entry);
    expect(entry.matches(open)).toBe(true);

    entry.removeAttribute('data-state');
    expect(document.querySelector(open)).toBeNull();
    expect(entry.matches(open)).toBe(false);
  });

  it('uses the calling element as the scope for each query', () => {
    const { document } = parseHTML(`
      <main>
        <section><div><p>Nested</p></div><p>First</p></section>
        <section><p>Second</p></section>
      </main>
    `);
    const [first, second] = document.querySelectorAll('section');
    const selector = ':scope > p';

    expect(first?.querySelector(selector)?.textContent).toBe('First');
    expect(second?.querySelector(selector)?.textContent).toBe('Second');
    expect(first?.querySelector(selector)?.textContent).toBe('First');
  });

  it('preserves HTML and XML tag case rules for the same selector', () => {
    const parser = new DOMParser();
    const html = parser.parseFromString('<main><item>HTML</item></main>', 'text/html');
    const xml = parser.parseFromString('<main><item>XML</item></main>', 'text/xml');
    const selector = 'ITEM';

    expect(html.querySelector(selector)?.textContent).toBe('HTML');
    expect(html.querySelector('item')?.matches(selector)).toBe(true);
    expect(xml.querySelector(selector)).toBeNull();
    const xmlItem = xml.querySelector('item');
    expect(xmlItem?.textContent).toBe('XML');
    expect(xmlItem?.matches(selector)).toBe(false);
  });
});
