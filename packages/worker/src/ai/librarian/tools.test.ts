import { describe, expect, it, vi } from 'vitest';
import { librarianTools, toolApproval } from './tools.js';

describe('Librarian tools', () => {
  it('allows reads, forwards cancellation, caps output, and reports tool errors', async () => {
    const call = vi.fn().mockResolvedValue({ text: 'x'.repeat(25000), isError: false });
    const tools = await librarianTools({
      list: async () =>
        ['get_link', 'hard_delete_link'].map((name) => ({
          name,
          description: name,
          inputSchema: { type: 'object' },
        })),
      call,
    });
    expect(Object.keys(tools)).toEqual(['get_link']);
    const execute = tools.get_link?.execute;
    if (!execute) throw new Error('missing tool');
    const signal = new AbortController().signal;
    const output = await execute(
      { id: 'link' },
      { context: {}, toolCallId: 'test', messages: [], abortSignal: signal },
    );
    expect(output).toContain('Output truncated');
    expect(output).toHaveLength(24000);
    expect(call).toHaveBeenCalledWith('get_link', { id: 'link' }, signal);
    // An emoji sits on the cut at every offset parity.
    for (const lead of ['', 'x']) {
      call.mockResolvedValue({ text: lead + '\u{1F600}'.repeat(13000), isError: false });
      const cut = await execute({ id: 'link' }, { context: {}, toolCallId: 'test', messages: [] });
      expect((cut as string).isWellFormed()).toBe(true);
    }
    call.mockResolvedValue({
      text: 'full text: 32 chars (see structuredContent.extractedText)',
      structured: { extractedText: 'Hard work compounds over decades.' },
      isError: false,
    });
    const withBody = await execute(
      { id: 'link' },
      { context: {}, toolCallId: 'test', messages: [] },
    );
    expect(withBody).toContain('Hard work compounds over decades.');
    call.mockResolvedValue({ text: 'Link missing', isError: true });
    await expect(execute({}, { context: {}, toolCallId: 'test', messages: [] })).rejects.toThrow(
      'Link missing',
    );
  });
});

it('exposes every source tool except export and gates destructive tools on the secret', async () => {
  const names = [
    'get_link',
    'capture_link',
    'subscribe_feed',
    'trash_link',
    'hard_delete_link',
    'delete_tag',
    'delete_highlight',
    'unsubscribe_feed',
    'export_links',
  ];
  const source = {
    list: async () =>
      names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
    call: vi.fn(),
  };
  expect(Object.keys(await librarianTools(source))).toEqual(['get_link']);
  expect(Object.keys(await librarianTools(source, new Uint8Array(32)))).toEqual(names.slice(0, -1));
  expect(source.call).not.toHaveBeenCalled();
});

it('quick actions expose only read-only tools even when approval secrets are available', async () => {
  const source = {
    list: async () =>
      ['get_link', 'search_links', 'find_related', 'capture_link', 'trash_link'].map((name) => ({
        name,
        description: name,
        inputSchema: { type: 'object' },
      })),
    call: vi.fn(),
  };
  expect(Object.keys(await librarianTools(source, new Uint8Array(32), true))).toEqual([
    'get_link',
    'search_links',
    'find_related',
  ]);
});

it.each([
  ['edit_link', { note: '' }],
  ['edit_highlight', { note: null }],
  ['rename_tag', { merge: true }],
] as const)('blocks protected %s calls when the secret is missing', async (name, input) => {
  const call = vi.fn();
  const tools = await librarianTools({
    list: async () => [{ name, description: name, inputSchema: { type: 'object' } }],
    call,
  });
  await expect(
    tools[name]?.execute?.(input, { context: {}, toolCallId: 'c', messages: [] }),
  ).rejects.toThrow('Approval is unavailable');
  expect(call).not.toHaveBeenCalled();
});

it.each([
  ['the typed address', 'capture_link', { url: 'https://example.com/a' }, 'not-applicable'],
  ['a schemeless mention', 'capture_link', { url: 'https://docs.example.org' }, 'not-applicable'],
  ['a Markdown link', 'subscribe_feed', { url: 'https://blog.example/feed' }, 'not-applicable'],
  ['a batch of typed ones', 'capture_link', { urls: ['example.com/a'] }, 'not-applicable'],
  ['another path', 'capture_link', { url: 'https://example.com/a?q=1' }, 'user-approval'],
  ['an added utm', 'capture_link', { url: 'https://example.com/a?utm_id=1' }, 'user-approval'],
  ['an added fragment', 'capture_link', { url: 'https://example.com/a#x' }, 'user-approval'],
  ['added credentials', 'capture_link', { url: 'https://x@example.com/a' }, 'user-approval'],
  [
    'one unknown in a batch',
    'capture_link',
    { urls: ['example.com/a', 'x.test'] },
    'user-approval',
  ],
  ['an answer-only address', 'subscribe_feed', { url: 'https://other.example' }, 'user-approval'],
  ['a non-string address', 'capture_link', { urls: [1] }, 'user-approval'],
])('decides approval for %s', (_label, name, input, expected) => {
  const approval = toolApproval([
    {
      id: 'u',
      role: 'user',
      parts: [
        {
          type: 'text',
          text: 'Save (https://example.com/a), docs.example.org. [feed](https://blog.example/feed)',
        },
      ],
    },
    { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'https://other.example' }] },
  ])[name];
  if (typeof approval !== 'function') throw new Error('missing approval rule');
  expect(approval(input)).toBe(expected);
});
