import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultActions } from '../../../lib/librarianActions';
import { ChatMessage } from './ChatMessage';
import { DockChat } from './DockChat';
import { requestDock } from './selectionStore';
import { forgetChat } from './useLibrarianChat';

const summary = {
  id: 'chat-1',
  title: 'Saved title',
  linkId: 'article-1',
  createdAt: '',
  updatedAt: '',
};
const json = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
let linkSequence = 0;
function setup(resume = false) {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/messages')) {
      const chunks = [
        { type: 'start', messageId: 'answer-1' },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'A streamed answer.' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish' },
      ];
      return new Response(
        `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' } },
      );
    }
    if (init?.method === 'POST') return json(summary);
    if (url.includes('?')) return json({ chats: resume ? [summary] : [], nextCursor: null });
    return json({
      chat: summary,
      messages: [
        { id: 'saved-1', role: 'user', parts: [{ type: 'text', text: 'Stored question' }] },
      ],
    });
  });
  vi.stubGlobal('fetch', fetcher);
  const fold = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const linkId = `article-${++linkSequence}`;
  const content = (active: boolean) => (
    <QueryClientProvider client={client}>
      <DockChat linkId={linkId} onFold={fold} active={active} />
    </QueryClientProvider>
  );
  const view = render(content(true));
  return { fetcher, fold, setActive: (active: boolean) => view.rerender(content(active)) };
}

afterEach(() => {
  cleanup();
  forgetChat('chat-1');
  forgetChat('attached-chat');
  vi.unstubAllGlobals();
});
it('focuses the composer, posts only the quick action message and renders the stream', async () => {
  const { fetcher } = setup();
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask the Librarian' })),
  );
  const summarize = screen.getByRole('button', { name: 'Summarize' });
  await waitFor(() => expect(summarize.hasAttribute('disabled')).toBe(false));
  fireEvent.click(summarize);
  await screen.findByText('A streamed answer.');
  const sent = fetcher.mock.calls.find(([url]) => String(url).endsWith('/messages'));
  expect(sent?.[0]).toBe('/api/librarian/chats/chat-1/messages');
  const body = JSON.parse(String(sent?.[1]?.body));
  expect(Object.keys(body)).toEqual(['message']);
  expect(body.message.metadata).toEqual({ action: 'summary' });
  expect(body.message.parts).toEqual([{ type: 'text', text: 'Summarize' }]);
  expect(new Headers(sent?.[1]?.headers).get('X-Silo-CSRF')).toBe('1');
});
it('resumes stored messages and folds with minus, grid and Escape', async () => {
  const { fold, fetcher } = setup(true);
  await screen.findByText('Stored question');
  expect(screen.getByText('Saved title')).toBeTruthy();
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Fold chat' }));
  fireEvent.click(screen.getByRole('button', { name: 'Back to tools' }));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(fold).toHaveBeenCalledTimes(3);
});
it('lists article and search steps from tool results', () => {
  render(
    <ChatMessage
      message={{
        id: 'a',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'get_link',
            toolCallId: 'read',
            state: 'output-available',
            input: {},
            output: {},
          },
          {
            type: 'dynamic-tool',
            toolName: 'search_links',
            toolCallId: 'search',
            state: 'output-available',
            input: {},
            output: { links: [{ id: '1' }, { id: '2' }] },
          },
        ],
      }}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Used 2 tools' }));
  expect(screen.getByText('Read the article')).toBeTruthy();
  expect(screen.getByText('Searched your library')).toBeTruthy();
  expect(screen.getByText('2 links')).toBeTruthy();
});
it('shows a fixed error without provider details', async () => {
  setup();
  vi.mocked(fetch).mockRejectedValue(new Error('secret provider detail'));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Summarize' }).hasAttribute('disabled')).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Summarize' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('secret provider detail')).toBeNull();
});

it('keeps a delayed answer alive across fold and reopen', async () => {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/messages'))
        return new Response(
          new ReadableStream({
            start(c) {
              controller = c;
            },
          }),
          {
            headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
          },
        );
      return json({ chats: [summary], nextCursor: null, chat: summary, messages: [] });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (open: boolean) => (
    <QueryClientProvider client={client}>
      {open && <DockChat linkId="delayed-link" onFold={() => {}} />}
    </QueryClientProvider>
  );
  const rendered = render(view(true));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Summarize' }).hasAttribute('disabled')).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Summarize' }));
  await waitFor(() => expect(controller!).toBeTruthy());
  rendered.rerender(view(false));
  rendered.rerender(view(true));
  const chunks = [
    { type: 'start', messageId: 'delayed' },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'Survived folding' },
    { type: 'text-end', id: 't' },
    { type: 'finish' },
  ];
  controller!.enqueue(
    encoder.encode(
      `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
    ),
  );
  controller!.close();
  await screen.findByText('Survived folding');
});

it.each(['trash_link'])('resumes $name and refreshes its queries', async (name) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const fetcher = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/messages')) {
      const chunks = [
        { type: 'start', messageId: 'approval-last' },
        { type: 'tool-output-available', toolCallId: 'trash-call', output: 'Moved' },
        { type: 'finish' },
      ];
      return new Response(
        `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
        {
          headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
        },
      );
    }
    if (url.startsWith('/api/links/'))
      return json({ link: { title: 'Target title', highlights: [] } });
    if (url.includes('?')) return json({ chats: [summary], nextCursor: null });
    return json({
      chat: summary,
      messages: [
        {
          id: 'approval-last',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: name,
              toolCallId: 'trash-call',
              state: 'approval-requested',
              input: { id: 'link' },
              approval: { id: 'approval-id', signature: 'signed' },
            },
          ],
        },
      ],
    });
  });
  vi.stubGlobal('fetch', fetcher);
  render(
    <QueryClientProvider client={client}>
      <DockChat linkId={`approval-integration-${name}`} onFold={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByRole('button', { name: 'Allow' });
  fireEvent.change(screen.getByRole('textbox', { name: 'Ask the Librarian' }), {
    target: { value: 'Another question' },
  });
  expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('Allow or deny first.')).toBeTruthy();
  const { act } = await import('@testing-library/react');
  const { requestDock } = await import('./selectionStore');
  act(() =>
    requestDock(`approval-integration-${name}`, {
      passage: { quote: 'A selected passage', paragraph: 2 },
      question: 'Why this passage?',
    }),
  );
  await screen.findByText('A selected passage');
  expect(
    (screen.getByRole('textbox', { name: 'Ask the Librarian' }) as HTMLTextAreaElement).value,
  ).toBe('Why this passage?');
  for (const label of ['Explain', 'Simplify', 'Counterpoint'])
    expect(screen.getByRole('button', { name: label }).hasAttribute('disabled')).toBe(true);
  fireEvent.submit(screen.getByRole('button', { name: 'Send' }).closest('form')!);
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/messages'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['tags'] }));
  if (name === 'refresh_reader')
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['live-reader', 'link'] });
  else expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['live-reader', 'link'] });
  const request = fetcher.mock.calls.find(([url]) => String(url).endsWith('/messages'));
  const body = JSON.parse(String(request?.[1]?.body));
  expect(Object.keys(body)).toEqual(['message']);
  expect(body.message.role).toBe('assistant');
  expect(body.message.parts[0].approval).toEqual({
    id: 'approval-id',
    signature: 'signed',
    approved: true,
  });
  for (const key of ['links', 'link', 'counts'])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: [key] });
});

it('attaches a passage and carries it in the next sent message', async () => {
  const { act } = await import('@testing-library/react');
  const { requestDock } = await import('./selectionStore');
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/messages'))
      return new Response('data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
      });
    if (url.includes('?')) return json({ chats: [{ ...summary, id: 'attached-chat' }] });
    return json({ chat: { ...summary, id: 'attached-chat' }, messages: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <DockChat linkId="attach-test" onFold={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByText('Ask about this article or your library.');
  act(() => requestDock('attach-test', { passage: { quote: 'Chosen passage', paragraph: 3 } }));
  await screen.findByText('Chosen passage');
  fireEvent.change(screen.getByRole('textbox', { name: 'Ask the Librarian' }), {
    target: { value: 'Why?' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() =>
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/messages'))).toBe(true),
  );
  const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/messages'));
  expect(JSON.parse(String(request?.[1]?.body)).message.metadata).toEqual({
    quote: 'Chosen passage',
    paragraph: 3,
  });
  // The attachment chip clears; the sent turn keeps the passage as its quote.
  expect(document.querySelector('.silo-chat-passage')).toBeNull();
  expect(document.querySelector('.silo-chat-user .silo-chat-quote')?.textContent).toBe(
    'Chosen passage',
  );
});

it('expires approvals in older assistant messages', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('?')) return json({ chats: [summary], nextCursor: null });
      return json({
        chat: summary,
        messages: [
          {
            id: 'old',
            role: 'assistant',
            parts: [
              {
                type: 'dynamic-tool',
                toolName: 'delete_tag',
                toolCallId: 'old-call',
                input: { name: 'old tag' },
                state: 'approval-requested',
                approval: { id: 'old-approval' },
              },
            ],
          },
          { id: 'latest', role: 'assistant', parts: [{ type: 'text', text: 'Latest answer' }] },
        ],
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DockChat linkId="expired-chat" onFold={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByText('Expired. Ask again.');
  expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'Ask the Librarian' }), {
    target: { value: 'Ask again' },
  });
  expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(false);
});

it('invalidates the refreshed link live Reader after a direct refresh finishes', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/messages')) {
        const chunks = [
          { type: 'start', messageId: 'refreshed' },
          {
            type: 'tool-input-available',
            toolCallId: 'refresh',
            toolName: 'refresh_reader',
            input: { id: 'refreshed-link' },
            dynamic: true,
          },
          {
            type: 'tool-output-available',
            toolCallId: 'refresh',
            output: 'Refreshed',
            dynamic: true,
          },
          { type: 'finish' },
        ];
        return new Response(
          `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
          {
            headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
          },
        );
      }
      if (init?.method === 'POST') return json(summary);
      if (url.includes('?')) return json({ chats: [], nextCursor: null });
      return json({ chat: summary, messages: [] });
    }),
  );
  render(
    <QueryClientProvider client={client}>
      <DockChat linkId="refresh-direct-chat" onFold={() => {}} />
    </QueryClientProvider>,
  );
  const action = screen.getByRole('button', { name: 'Summarize' });
  await waitFor(() => expect(action.hasAttribute('disabled')).toBe(false));
  fireEvent.click(action);
  await waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['live-reader', 'refreshed-link'] }),
  );
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['live-reader', 'refresh-direct-chat'] });
});

it('focuses an open dock when a passage arrives', async () => {
  setup();
  await screen.findByRole('textbox');
  screen.getByRole('button', { name: 'Back to tools' }).focus();
  requestDock(`article-${linkSequence}`, { passage: { quote: 'Attached passage', paragraph: 2 } });
  await screen.findByText('Attached passage');
  expect(document.activeElement).toBe(screen.getByRole('textbox'));
});

it('leaves focus and Escape alone while folded and restores the composer on reopen', async () => {
  const { fold, setActive } = setup();
  setActive(false);
  const outside = document.createElement('button');
  document.body.append(outside);
  outside.focus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(fold).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(outside);
  setActive(true);
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask the Librarian' })),
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(fold).toHaveBeenCalledTimes(1);
  outside.remove();
});

it.each(['new', 'empty', 'history'])(
  'recovers removed actions in a %s chat without losing the composer',
  async (kind) => {
    const linkId = `removed-${kind}`;
    const id = `removed-chat-${kind}`;
    const passage = { quote: 'A selected passage', paragraph: 2 };
    const old = { id: 'old', role: 'user', parts: [{ type: 'text', text: 'Earlier question' }] };
    const custom = {
      id: 'custom:11111111-1111-4111-8111-111111111111',
      label: 'Plain words',
      prompt: 'p',
    };
    let exists = kind !== 'new';
    const storedMessages = kind === 'history' ? [old] : [];
    let settingsReads = 0;
    const ownerActions = defaultActions();
    ownerActions.article.push(custom);
    ownerActions.passage.push(custom);
    const readActions = () => (++settingsReads === 1 ? ownerActions : defaultActions());
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method;
      if (url.endsWith('/api/settings')) {
        return json({ librarianActions: readActions() });
      }
      if (method === 'DELETE') {
        exists = false;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/messages'))
        return new Response(JSON.stringify({ error: 'unknown_action' }), { status: 400 });
      if (method === 'POST') {
        exists = true;
        return json({ ...summary, id, linkId });
      }
      if (url.includes('?'))
        return json({ chats: exists ? [{ ...summary, id, linkId }] : [], nextCursor: null });
      return json({ chat: { ...summary, id, linkId }, messages: storedMessages });
    });
    vi.stubGlobal('fetch', fetcher);
    if (kind === 'history') requestDock(linkId, { passage });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DockChat linkId={linkId} onFold={() => {}} />
      </QueryClientProvider>,
    );
    const chip = await screen.findByRole('button', { name: 'Plain words' });
    await waitFor(() => expect(chip.hasAttribute('disabled')).toBe(false));
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask the Librarian' }), {
      target: { value: 'My unfinished question' },
    });
    fireEvent.click(chip);
    expect(await screen.findByText('This action was removed. Pick another.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Plain words' })).toBeNull());
    const replacement = kind === 'history' ? 'Simplify' : 'Summarize';
    await waitFor(() =>
      expect(screen.getByRole('button', { name: replacement }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
    expect(
      (screen.getByRole('textbox', { name: 'Ask the Librarian' }) as HTMLTextAreaElement).value,
    ).toBe('My unfinished question');
    await waitFor(() => expect(screen.getByRole('log').textContent).not.toContain('Plain words'));
    if (kind === 'history') {
      expect(screen.getByText('Earlier question')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Remove passage' })).toBeTruthy();
    }
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(
      kind === 'new' ? 1 : 0,
    );
    expect(exists).toBe(kind !== 'new');
    forgetChat(id);
  },
);

it('keeps the keyboard down when opening or reopening stored messages', async () => {
  const { setActive } = setup(true);
  await screen.findByText('Stored question');
  const field = screen.getByRole('textbox', { name: 'Ask the Librarian' });
  expect(document.activeElement).not.toBe(field);
  setActive(false);
  setActive(true);
  expect(document.activeElement).not.toBe(field);
  fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  expect(document.activeElement).toBe(field);
});

const stored = (id: string, role: 'user' | 'assistant', text: string) => ({
  id,
  role,
  parts: [{ type: 'text', text }],
});

/** A dock on one stored chat whose posts never arrive. */
function offlineDock(linkId: string, messages: () => unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/messages')) throw new TypeError('offline');
      if (url.startsWith('/api/links/')) return json({ link: { title: 'Target', highlights: [] } });
      if (url.includes('?')) return json({ chats: [summary], nextCursor: null });
      return json({ chat: summary, messages: messages() });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DockChat linkId={linkId} onFold={() => {}} />
    </QueryClientProvider>,
  );
  return client;
}

it('keeps the typed question when Send did not post, then takes newer stored messages', async () => {
  let messages = [stored('q1', 'user', 'First question')];
  const client = offlineDock('article-offline', () => messages);
  await screen.findByText('First question');
  const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Ask the Librarian' });
  fireEvent.change(field, { target: { value: 'Second question' } });
  fireEvent.submit(screen.getByRole('button', { name: 'Send' }).closest('form')!);
  await screen.findByRole('alert');
  await waitFor(() => expect(field.value).toBe('Second question'));
  await waitFor(() => expect(screen.getByRole('log').textContent).not.toContain('Second question'));
  messages = [...messages, stored('a1', 'assistant', 'The stored answer')];
  await client.invalidateQueries({ queryKey: ['librarian'] });
  await screen.findByText('The stored answer');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('brings Allow and Deny back when the decision did not get through', async () => {
  offlineDock('article-approval-offline', () => [
    {
      id: 'waiting',
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'trash_link',
          toolCallId: 'call',
          state: 'approval-requested',
          input: { id: 'link' },
          approval: { id: 'approval', signature: 'signed' },
        },
      ],
    },
  ]);
  fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy();
});
