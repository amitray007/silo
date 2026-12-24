import { describe, expect, it } from 'vitest';
import { xArticle } from './x-article.js';

const block = (type: string, text: string) => ({ type, text, entityRanges: [] });
const atomic = (key: number) => ({
  type: 'atomic',
  text: ' ',
  entityRanges: [{ key, length: 1, offset: 0 }],
});
const article = (blocks: unknown[], entityMap: unknown[] = []) => ({
  id: '42',
  title: ' On paper kites ',
  content: { blocks, entityMap },
});

describe('xArticle', () => {
  it('joins blocks with blank lines and restarts numbering after another block', () => {
    const result = xArticle(
      article([
        block('header-two', ' Frames '),
        block('unstyled', ''),
        block('unordered-list-item', 'bamboo'),
        block('ordered-list-item', 'cut'),
        block('ordered-list-item', 'tie'),
        block('unstyled', 'Then:'),
        block('ordered-list-item', 'fly'),
      ]),
    );
    expect(result).toEqual({
      title: 'On paper kites',
      text: 'Frames\n\n- bamboo\n\n1. cut\n\n2. tie\n\nThen:\n\n1. fly',
    });
  });

  it('takes markdown from atomic blocks and skips images', () => {
    const result = xArticle(
      article(
        [atomic(0), atomic(1), atomic(9)],
        [
          { key: '0', value: { type: 'MARKDOWN', data: { markdown: '```ts\nfly();\n```' } } },
          { key: '1', value: { type: 'MEDIA', data: {} } },
        ],
      ),
    );
    expect(result?.text).toBe('```ts\nfly();\n```');
  });

  it('drops characters Postgres rejects and skips odd entity keys', () => {
    const result = xArticle(
      article(
        [block('unstyled', 'Wind\0 first\ud83d.'), block('unstyled', 'Kite 🪁'), atomic(0)],
        [{ key: { toString: 1 }, value: {} }],
      ),
    );
    expect(result?.text).toBe('Wind first.\n\nKite 🪁');
  });

  it('caps a very long article', () => {
    expect(xArticle(article([block('unstyled', 'a'.repeat(100_500))]))?.text).toHaveLength(100_000);
  });

  it.each([
    undefined,
    'text',
    {},
    { title: 'A' },
    { title: 'A', content: { blocks: 'no' } },
    { title: 7, content: { blocks: [block('unstyled', 'B')] } },
    { title: ' ', content: { blocks: [block('unstyled', 'B')] } },
    { title: 'A', content: { blocks: [null, 3, { type: 'atomic' }], entityMap: 'no' } },
  ])('leaves out a missing or malformed article %#', (value) => {
    expect(xArticle(value)).toBeUndefined();
  });
});
