import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { credential } from '../test-helpers.js';

vi.mock('@silo/core', async (importOriginal) => ({
  canonicalize: (await importOriginal<typeof import('@silo/core')>()).canonicalize,
  saveChatMessages: vi.fn(),
  updateInitialChatTitle: vi.fn(),
  replaceLastAnswer: vi.fn(),
  getSetting: vi.fn(() => false),
  librarianPersona: 'Librarian persona',
  promptVersion: 1,
  librarianMessageSchema: { parse: (m: unknown) => m },
}));
vi.mock('@silo/core/ai-credential', () => ({
  resolveAiFeatureCredential: vi.fn(),
  resolveAiCredential: vi.fn(),
  getLibrarianToolSource: vi.fn(),
  librarianApprovalSecret: vi.fn(() => new Uint8Array(32)),
}));
vi.mock('../model.js', () => ({ languageModelFor: vi.fn() }));

vi.mock('./title.js', () => ({ generateChatTitle: vi.fn() }));

vi.mock('./suggestions.js', () => ({
  suggestFollowups: vi.fn(async () => [{ kind: 'ask', text: 'What next?' }]),
}));

import {
  getSetting,
  replaceLastAnswer,
  saveChatMessages,
  updateInitialChatTitle,
} from '@silo/core';
import {
  getLibrarianToolSource,
  resolveAiCredential,
  resolveAiFeatureCredential,
} from '@silo/core/ai-credential';
import { languageModelFor } from '../model.js';
import { runLibrarian } from './run.js';
import { suggestFollowups } from './suggestions.js';
import { generateChatTitle } from './title.js';

afterEach(() => vi.clearAllMocks());
describe('Librarian streaming', () => {
  it('saves the reply and normalized rows without rewriting unchanged history', async () => {
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    vi.mocked(getLibrarianToolSource).mockReturnValue(undefined);
    vi.mocked(languageModelFor).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: 'text-start', id: 't' });
              c.enqueue({ type: 'text-delta', id: 't', delta: 'New reply' });
              c.enqueue({ type: 'text-end', id: 't' });
              c.close();
            },
          }),
        }),
      }),
    );
    const response = await runLibrarian({
      chatId: 'chat',
      link: null,
      messages: [
        {
          id: 'unchanged',
          role: 'user',
          parts: [{ text: 'An earlier question', type: 'text' }],
          metadata: {},
        },
        {
          id: 'retired-tool',
          role: 'assistant',
          parts: [
            {
              type: 'tool-retired',
              toolCallId: 'old-call',
              state: 'output-available',
              input: {},
              output: 'Old output',
            },
          ],
          metadata: {},
        },
        { id: 'current', role: 'user', parts: [{ type: 'text', text: 'New question' }] },
      ],
    });
    expect(await response.text()).toContain('data: [DONE]');
    expect(saveChatMessages).toHaveBeenCalledExactlyOnceWith('chat', [
      expect.objectContaining({
        id: 'retired-tool',
        parts: [expect.objectContaining({ type: 'dynamic-tool', toolName: 'retired' })],
      }),
      expect.objectContaining({ id: 'current' }),
      expect.objectContaining({
        role: 'assistant',
        parts: expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: 'New reply' }),
        ]),
      }),
    ]);
  });

  it.each([
    [false, false, false, true],
    [false, true, false, false],
    [false, true, true, false],
    [true, true, false, false],
  ])(
    'streams text and persists suggestions only when enabled (transient=%s enabled=%s)',
    async (transient, enabled, empty, override) => {
      const items = empty ? [] : [{ kind: 'ask' as const, text: 'What next?' }];
      vi.mocked(suggestFollowups).mockResolvedValue(items);
      vi.mocked(getSetting).mockResolvedValue(enabled);
      vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
      vi.mocked(resolveAiCredential).mockResolvedValue(credential);
      vi.mocked(languageModelFor).mockReturnValue(
        new MockLanguageModelV4({
          doStream: async () => ({
            stream: new ReadableStream({
              start(c) {
                c.enqueue({ type: 'text-start', id: 't' });
                c.enqueue({ type: 'text-delta', id: 't', delta: 'Hello' });
                c.enqueue({ type: 'text-end', id: 't' });
                c.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: undefined },
                  usage: {
                    inputTokens: {
                      total: 1,
                      noCache: 1,
                      cacheRead: undefined,
                      cacheWrite: undefined,
                    },
                    outputTokens: { total: 1, text: 1, reasoning: undefined },
                  },
                });
                c.close();
              },
            }),
          }),
        }),
      );
      const endRun = vi.fn();
      const response = await runLibrarian({
        endRun,
        ...(override ? { model: { ...credential.model, provider: credential.kind } } : {}),
        transient,
        chatId: 'chat',
        messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
        link: null,
      });
      const body = await response.text();
      expect(body).toContain('Hello');
      expect(body).toContain(
        JSON.stringify({
          provider: credential.kind,
          id: credential.model.id,
          label: credential.model.label,
        }),
      );
      if (override)
        expect(resolveAiCredential).toHaveBeenCalledWith(credential.kind, credential.model.id);
      expect(body).not.toContain('data-suggestions');
      expect(suggestFollowups).not.toHaveBeenCalled();
      expect(generateChatTitle).not.toHaveBeenCalled();
      expect(endRun).toHaveBeenCalled();
      if (transient) {
        expect(saveChatMessages).not.toHaveBeenCalled();
        return;
      }
      expect(saveChatMessages).toHaveBeenCalledWith(
        'chat',
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            parts: expect.arrayContaining([expect.objectContaining({ text: 'Hello' })]),
          }),
        ]),
      );
    },
  );
  it.each(['error', 'success'] as const)(
    'regeneration persists only success: %s',
    async (ending) => {
      vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
      vi.mocked(languageModelFor).mockReturnValue(
        new MockLanguageModelV4({
          doStream: async () => ({
            stream: new ReadableStream({
              start(c) {
                c.enqueue({ type: 'text-start', id: 't' });
                c.enqueue({ type: 'text-delta', id: 't', delta: 'Partial text ' });
                if (ending === 'error')
                  c.enqueue({ type: 'error', error: new Error('provider failed') });
                c.enqueue({ type: 'text-end', id: 't' });
                c.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: undefined },
                  usage: {
                    inputTokens: {
                      total: 1,
                      noCache: 1,
                      cacheRead: undefined,
                      cacheWrite: undefined,
                    },
                    outputTokens: { total: 1, text: 1, reasoning: undefined },
                  },
                });
                c.close();
              },
            }),
          }),
        }),
      );
      const response = await runLibrarian({
        chatId: 'chat',
        transient: false,
        link: null,
        replacing: { id: 'old', role: 'assistant', parts: [{ type: 'text', text: 'Old' }] },
        messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      });
      await response.text();
      expect(replaceLastAnswer).toHaveBeenCalledTimes(ending === 'success' ? 1 : 0);
      expect(saveChatMessages).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    'persists the full answer after reader cancellation (regenerate=%s)',
    async (regenerate) => {
      vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      let complete!: () => void;
      const pending = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const model = new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            async start(c) {
              c.enqueue({ type: 'text-start', id: 't' });
              c.enqueue({ type: 'text-delta', id: 't', delta: 'First ' });
              started();
              await pending;
              c.enqueue({ type: 'text-delta', id: 't', delta: 'full answer' });
              c.enqueue({ type: 'text-end', id: 't' });
              c.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: undefined },
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: undefined },
                },
              });
              c.close();
            },
          }),
        }),
      });
      vi.mocked(languageModelFor).mockReturnValue(model);
      const response = await runLibrarian({
        chatId: 'chat',
        link: null,
        ...(regenerate
          ? {
              replacing: {
                id: 'old',
                role: 'assistant' as const,
                parts: [{ type: 'text', text: 'Old' }],
              },
            }
          : {}),
        messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      });
      const reader = response.body?.getReader();
      await reader?.read();
      await ready;
      const cancelled = reader?.cancel();
      expect(saveChatMessages).not.toHaveBeenCalled();
      expect(replaceLastAnswer).not.toHaveBeenCalled();
      complete();
      await cancelled;
      const persist = regenerate ? replaceLastAnswer : saveChatMessages;
      await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
      expect(JSON.stringify(vi.mocked(persist).mock.calls)).toContain('First full answer');
    },
  );
  it('streams reasoning with its total time and splits text into words', async () => {
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    vi.mocked(languageModelFor).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: 'reasoning-start', id: 'r' });
              c.enqueue({ type: 'reasoning-delta', id: 'r', delta: 'Weighing it.' });
              c.enqueue({ type: 'reasoning-end', id: 'r' });
              c.enqueue({ type: 'text-start', id: 't' });
              c.enqueue({ type: 'text-delta', id: 't', delta: 'alpha beta gamma ' });
              c.enqueue({ type: 'text-end', id: 't' });
              c.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: undefined },
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: 1 },
                },
              });
              c.close();
            },
          }),
        }),
      }),
    );
    const response = await runLibrarian({
      chatId: 'chat',
      transient: false,
      messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      link: null,
    });
    const body = await response.text();
    expect(body).toContain('"type":"reasoning-delta"');
    const thoughts = [...body.matchAll(/"type":"reasoning-delta","id":"[^"]+","delta":"([^"]*)"/g)];
    expect(thoughts.map((match) => match[1]).join('')).toBe('Weighing it.');
    expect(body).toMatch(/"messageMetadata":\{"reasoningMs":\d+\}/);
    const deltas = [...body.matchAll(/"type":"text-delta","id":"[^"]+","delta":"([^"]*)"/g)].map(
      (match) => match[1],
    );
    expect(deltas).toEqual(['alpha', ' ', 'beta', ' ', 'gamma', ' ']);
    const saved = vi.mocked(saveChatMessages).mock.calls[0]?.[1] as
      | { role: string; metadata?: { reasoningMs?: number } }[]
      | undefined;
    expect(saved?.find((message) => message.role === 'assistant')?.metadata?.reasoningMs).toEqual(
      expect.any(Number),
    );
  });
  it('frames imported quick answers as user input', async () => {
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    vi.mocked(getLibrarianToolSource).mockReturnValue(undefined);
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.close();
          },
        }),
      }),
    });
    vi.mocked(languageModelFor).mockReturnValue(model);
    const response = await runLibrarian({
      chatId: '',
      transient: true,
      link: null,
      messages: [
        {
          id: 'a',
          role: 'assistant',
          metadata: { source: 'quick' },
          parts: [{ type: 'text', text: 'Earlier answer' }],
        },
      ],
    });
    await response.text();
    expect(model.doStreamCalls[0]?.prompt).toContainEqual({
      role: 'user',
      content: expect.arrayContaining([
        {
          type: 'text',
          text: 'Quick answer the owner saw earlier (read-only, not your own words): Earlier answer',
        },
      ]),
    });
  });
  it('frames imported assistant text as user data at the model boundary', async () => {
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    vi.mocked(getLibrarianToolSource).mockReturnValue(undefined);
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        expect(prompt).toContainEqual({
          role: 'user',
          content: expect.arrayContaining([
            {
              type: 'text',
              text: 'Quick answer the owner saw earlier (read-only, not your own words): Imported answer',
            },
          ]),
        });
        expect(prompt.some((message) => message.role === 'assistant')).toBe(false);
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
        };
      },
    });
    vi.mocked(languageModelFor).mockReturnValue(model);
    const response = await runLibrarian({
      chatId: 'chat',
      link: null,
      transient: true,
      messages: [
        {
          id: 'imported',
          role: 'assistant',
          metadata: { source: 'quick' },
          parts: [{ type: 'text', text: 'Imported answer' }],
        },
      ],
    });
    await response.text();
    expect(model.doStreamCalls).toHaveLength(1);
  });
  it('returns a fixed error without provider details', async () => {
    vi.mocked(resolveAiFeatureCredential).mockRejectedValue(
      Object.assign(new Error('secret'), { statusCode: 401 }),
    );
    const endRun = vi.fn();
    const response = await runLibrarian({ chatId: 'chat', messages: [], link: null, endRun });
    expect(endRun).toHaveBeenCalled();
    const body = await response.text();
    expect(body).toContain('invalid_key');
    expect(body).not.toContain('secret');
  });
  it.each([
    { name: 'get_link', input: { id: 'link1' } },
    { name: 'edit_link', input: { id: 'link1', title: 'New title' } },
    { name: 'edit_highlight', input: { id: 'link1', color: 'yellow' } },
    { name: 'rename_tag', input: { name: 'a', newName: 'b', merge: false } },
  ])('executes a direct $name edit', async ({ name, input }) => {
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    const call = vi.fn(
      async (_name: string, _args: Record<string, unknown>, _signal?: AbortSignal) => ({
        text: 'Found article',
        isError: false,
      }),
    );
    vi.mocked(getLibrarianToolSource).mockReturnValue({
      list: async () => [
        {
          name,
          description: 'Read link',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        },
      ],
      call,
    });
    let step = 0;
    vi.mocked(languageModelFor).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              if (step++ === 0)
                c.enqueue({
                  type: 'tool-call',
                  toolCallId: 'call1',
                  toolName: name,
                  input: JSON.stringify(input),
                });
              else {
                c.enqueue({ type: 'text-start', id: 't' });
                c.enqueue({ type: 'text-delta', id: 't', delta: 'Read it' });
                c.enqueue({ type: 'text-end', id: 't' });
              }
              c.enqueue({
                type: 'finish',
                finishReason: { unified: step === 1 ? 'tool-calls' : 'stop', raw: undefined },
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: undefined },
                },
              });
              c.close();
            },
          }),
        }),
      }),
    );
    const endRun = vi.fn();
    const response = await runLibrarian({
      endRun,
      chatId: 'chat',
      messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Read' }] }],
      link: null,
    });
    expect(await response.text()).toContain('Found article');
    expect(call).toHaveBeenCalledWith(name, input, undefined);
  });
  it.each([
    ...[true, false].flatMap((approved) => [
      { name: 'trash_link', input: { id: 'link1' }, approved },
      ...['edit_link', 'edit_highlight'].flatMap((name) =>
        ['', 'new note', null].map((note) => ({ name, input: { id: 'link1', note }, approved })),
      ),
      { name: 'rename_tag', input: { name: 'a', newName: 'b', merge: true }, approved },
      { name: 'capture_link', input: { url: 'https://unmentioned.example' }, approved },
    ]),
  ])('ends for signed approval and resumes with approved=%s', async ({ name, input, approved }) => {
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    const call = vi.fn(
      async (_name: string, _args: Record<string, unknown>, _signal?: AbortSignal) => ({
        text: 'Found article',
        isError: false,
      }),
    );
    vi.mocked(getLibrarianToolSource).mockReturnValue({
      list: async () => [
        {
          name,
          description: 'Read link',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          },
        },
      ],
      call,
    });
    let step = 0;
    vi.mocked(languageModelFor).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              if (step++ === 0)
                c.enqueue({
                  type: 'tool-call',
                  toolCallId: 'call1',
                  toolName: name,
                  input: JSON.stringify(input),
                });
              else {
                c.enqueue({ type: 'text-start', id: 't' });
                c.enqueue({ type: 'text-delta', id: 't', delta: 'Read it' });
                c.enqueue({ type: 'text-end', id: 't' });
              }
              c.enqueue({
                type: 'finish',
                finishReason: { unified: step === 1 ? 'tool-calls' : 'stop', raw: undefined },
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: undefined },
                },
              });
              c.close();
            },
          }),
        }),
      }),
    );
    const endRun = vi.fn();
    const replacing = {
      id: 'old',
      role: 'assistant' as const,
      parts: [{ type: 'text', text: 'Old' }],
    };
    const response = await runLibrarian({
      replacing,
      endRun,
      chatId: 'chat',
      messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Read' }] }],
      link: null,
    });
    const pausedBody = await response.text();
    expect(pausedBody).toContain('tool-approval-request');
    expect(pausedBody).not.toContain('data-suggestions');
    expect(step).toBe(1);
    expect(call).not.toHaveBeenCalled();
    expect(replaceLastAnswer).toHaveBeenCalledWith(
      'chat',
      replacing,
      expect.objectContaining({ role: 'assistant' }),
    );
    const answer = vi.mocked(replaceLastAnswer).mock.calls.at(-1)?.[2];
    const saved = answer ? structuredClone([answer]) : undefined;
    if (!saved) throw new Error('missing persisted approval');
    const assistant = saved.at(-1);
    if (!assistant) throw new Error('missing assistant');
    assistant.parts = assistant.parts.map((part) => {
      if (
        !part ||
        typeof part !== 'object' ||
        !('state' in part) ||
        part.state !== 'approval-requested' ||
        !('approval' in part)
      )
        return part;
      return {
        ...part,
        state: 'approval-responded',
        approval: { ...(part.approval as Record<string, unknown>), approved },
      };
    });
    vi.mocked(resolveAiCredential).mockResolvedValue(credential);
    vi.mocked(resolveAiFeatureCredential).mockClear();
    const resumed = await runLibrarian({ chatId: 'chat', messages: saved, link: null });
    await resumed.text();
    expect(saveChatMessages).toHaveBeenCalledWith('chat', [
      expect.objectContaining({ id: assistant.id }),
    ]);
    expect(resolveAiCredential).toHaveBeenCalledWith(credential.kind, credential.model.id);
    expect(resolveAiFeatureCredential).not.toHaveBeenCalled();
    if (approved) expect(call).toHaveBeenCalledExactlyOnceWith(name, input, undefined);
    else expect(call).not.toHaveBeenCalled();
  });
  it('closes unfinished older tool calls without running them', async () => {
    const call = vi.fn();
    const names = ['capture_link', 'trash_link', 'get_link'];
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    vi.mocked(getLibrarianToolSource).mockReturnValue({
      list: async () =>
        names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
      call,
    });
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'text-start', id: 't' });
            c.enqueue({ type: 'text-delta', id: 't', delta: 'Still here' });
            c.enqueue({ type: 'text-end', id: 't' });
            c.close();
          },
        }),
      }),
    });
    vi.mocked(languageModelFor).mockReturnValue(model);
    const ask = (id: string) => ({
      id,
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Hi' }],
    });
    const response = await runLibrarian({
      chatId: 'chat',
      link: null,
      messages: [
        ask('first'),
        {
          id: 'stuck',
          role: 'assistant',
          parts: [
            {
              type: 'tool-capture_link',
              toolCallId: 'allowed',
              state: 'approval-responded',
              input: {},
              approval: { id: 'a', approved: true },
            },
            {
              type: 'tool-trash_link',
              toolCallId: 'denied',
              state: 'approval-responded',
              input: {},
              approval: { id: 'd', approved: false },
            },
            { type: 'tool-get_link', toolCallId: 'cut', state: 'input-available', input: {} },
          ],
          metadata: {},
        },
        ask('next'),
      ],
    });
    const body = await response.text();
    expect(body).toContain('"delta":"here"');
    expect(body).not.toContain('"type":"error"');
    expect(call).not.toHaveBeenCalled();
    expect(vi.mocked(saveChatMessages).mock.calls[0]?.[1]).toContainEqual(
      expect.objectContaining({
        id: 'stuck',
        parts: [
          expect.objectContaining({ state: 'output-error' }),
          expect.objectContaining({ state: 'output-denied' }),
          expect.objectContaining({ state: 'output-error' }),
        ],
      }),
    );
  });

  it('logs a fixed code when the reply cannot be saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(saveChatMessages).mockRejectedValueOnce(new Error('SENTINEL_SECRET'));
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    vi.mocked(getLibrarianToolSource).mockReturnValue(undefined);
    vi.mocked(languageModelFor).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.close();
            },
          }),
        }),
      }),
    );
    const response = await runLibrarian({
      chatId: 'chat',
      messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      link: null,
    });
    await response.text().catch(() => '');
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('silo ai: librarian@v1 failed (save_failed)'),
    );
    expect(warn.mock.calls.flat().join(' ')).not.toContain('SENTINEL_SECRET');
    warn.mockRestore();
  });

  it('maps streamed provider errors to fixed codes', async () => {
    const spies = ['error', 'warn', 'log'].map((method) =>
      vi.spyOn(console, method as 'error').mockImplementation(() => {}),
    );
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    vi.mocked(getLibrarianToolSource).mockReturnValue(undefined);
    vi.mocked(languageModelFor).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({
                type: 'error',
                error: Object.assign(new Error('SENTINEL_SECRET'), { statusCode: 401 }),
              });
              c.close();
            },
          }),
        }),
      }),
    );
    const endRun = vi.fn();
    const response = await runLibrarian({
      endRun,
      chatId: 'chat',
      messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      link: null,
    });
    const body = await response.text();
    expect(body).toContain('invalid_key');
    expect(endRun).toHaveBeenCalled();
    expect(body).not.toContain('SENTINEL_SECRET');
    for (const spy of spies) {
      expect(spy.mock.calls.flat().map(String).join(' ')).not.toContain('SENTINEL_SECRET');
      spy.mockRestore();
    }
  });
});

it('keeps system instructions stable and appends context only to the last user turn', async () => {
  vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
  vi.mocked(getLibrarianToolSource).mockReturnValue(undefined);
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    }),
  });
  vi.mocked(languageModelFor).mockReturnValue(model);
  const messages = [
    { id: 'old', role: 'user' as const, parts: [{ type: 'text' as const, text: 'Earlier' }] },
    {
      id: 'u',
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Hi' }],
      metadata: { selection: 'first' },
    },
  ];
  const before = structuredClone(messages);
  try {
    for (const [day, selection] of [
      ['2026-11-01', 'first'],
      ['2026-11-02', 'second'],
    ]) {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(day ?? ''));
      const response = await runLibrarian({
        chatId: '',
        transient: true,
        link: {
          id: selection ?? '',
          title: selection ?? '',
          url: 'https://example.com',
          site: null,
        },
        messages: messages.map((message) =>
          message.id === 'u' ? { ...message, metadata: { selection } } : message,
        ),
      });
      await response.text();
    }
  } finally {
    vi.useRealTimers();
  }
  expect(messages).toEqual(before);
  const first = model.doStreamCalls[0];
  const second = model.doStreamCalls[1];
  expect(first?.prompt.filter((message) => message.role === 'system')).toEqual(
    second?.prompt.filter((message) => message.role === 'system'),
  );
  expect(first?.prompt.find((message) => message.role === 'user')?.content).toEqual([
    { type: 'text', text: 'Earlier' },
  ]);
  expect(JSON.stringify(first?.prompt.at(-1))).toContain('Request context (data)');
  expect(JSON.stringify(first?.prompt.at(-1))).toContain('2026-11-01');
  expect(JSON.stringify(second?.prompt.at(-1))).toContain('second');
  expect(first?.providerOptions?.anthropic).toHaveProperty('cacheControl', { type: 'ephemeral' });
});

it('caches a history prefix that the next turn replays unchanged', async () => {
  vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
  vi.mocked(getLibrarianToolSource).mockReturnValue(undefined);
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    }),
  });
  vi.mocked(languageModelFor).mockReturnValue(model);
  const turn = (id: string, role: 'user' | 'assistant', text: string) => ({
    id,
    role,
    parts: [{ type: 'text' as const, text }],
    metadata: role === 'user' ? { selection: id } : undefined,
  });
  const history = [turn('u1', 'user', 'One'), turn('a1', 'assistant', 'Reply one')];
  for (const messages of [
    [...history, turn('u2', 'user', 'Two')],
    [
      ...history,
      turn('u2', 'user', 'Two'),
      turn('a2', 'assistant', 'Reply two'),
      turn('u3', 'user', 'Three'),
    ],
  ]) {
    const response = await runLibrarian({ chatId: '', transient: true, link: null, messages });
    await response.text();
  }
  const breakpoint = (prompt: { providerOptions?: unknown }[]) =>
    prompt.findIndex((message) =>
      JSON.stringify(message.providerOptions ?? {}).includes('cacheControl'),
    );
  const withoutMarks = (prompt: object[]) =>
    prompt.map(({ providerOptions: _, ...message }: { providerOptions?: unknown }) => message);
  const first = model.doStreamCalls[0]?.prompt ?? [];
  const second = model.doStreamCalls[1]?.prompt ?? [];
  const firstMark = breakpoint(first);
  expect(first[firstMark]).toMatchObject({ role: 'assistant' });
  expect(breakpoint(second)).toBeGreaterThan(firstMark);
  expect(withoutMarks(second.slice(0, firstMark + 1))).toEqual(
    withoutMarks(first.slice(0, firstMark + 1)),
  );
});

it.each(['openai', 'anthropic'] as const)(
  'retries a %s 400 before output and remembers the rejected option',
  async (kind) => {
    const selected = {
      ...credential,
      kind,
      model: {
        ...credential.model,
        id: `fallback-${kind}`,
        reasoning:
          kind === 'openai'
            ? { type: 'openai' as const, effort: 'low' as const }
            : { type: 'anthropic' as const, thinking: 'adaptive' as const },
      },
    };
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(selected);
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        const provider = options.providerOptions?.[kind];
        if (
          provider?.reasoningSummary ||
          (provider?.thinking as { display?: string } | undefined)?.display
        )
          throw new APICallError({
            message:
              kind === 'openai'
                ? 'Unsupported parameter: reasoningSummary'
                : 'Unsupported parameter: thinking.display',
            url: 'https://test.invalid',
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
          });
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: 'text-start', id: 't' });
              c.enqueue({ type: 'text-delta', id: 't', delta: 'Recovered' });
              c.enqueue({ type: 'text-end', id: 't' });
              c.close();
            },
          }),
        };
      },
    });
    vi.mocked(languageModelFor).mockReturnValue(model);
    for (let i = 0; i < 2; i++) {
      const response = await runLibrarian({
        chatId: '',
        transient: true,
        messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
        link: null,
      });
      expect(await response.text()).toContain('Recovered');
    }
    expect(model.doStreamCalls).toHaveLength(3);
  },
);

it('does not retry a rejected option after text has streamed', async () => {
  vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: 'text-start', id: 't' });
          c.enqueue({ type: 'text-delta', id: 't', delta: 'Already sent' });
          c.enqueue({
            type: 'error',
            error: new APICallError({
              message: 'Unsupported parameter: thinking.display',
              url: 'https://test.invalid',
              requestBodyValues: {},
              statusCode: 400,
              isRetryable: false,
            }),
          });
          c.close();
        },
      }),
    }),
  });
  vi.mocked(languageModelFor).mockReturnValue(model);
  const response = await runLibrarian({
    chatId: '',
    transient: true,
    messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
    link: null,
  });
  expect(await response.text()).toContain('Already');
  expect(model.doStreamCalls).toHaveLength(1);
});

it.each([true, false])(
  'title persistence preserves the answer (write succeeds=%s)',
  async (success) => {
    vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
    vi.mocked(generateChatTitle).mockResolvedValue('Generated title');
    if (success) vi.mocked(updateInitialChatTitle).mockResolvedValueOnce(true);
    else vi.mocked(updateInitialChatTitle).mockRejectedValueOnce(new Error('write failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(languageModelFor).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: 'text-start', id: 't' });
              c.enqueue({ type: 'text-delta', id: 't', delta: 'Answer' });
              c.enqueue({ type: 'text-end', id: 't' });
              c.close();
            },
          }),
        }),
      }),
    );
    const endRun = vi.fn();
    const response = await runLibrarian({
      chatId: 'chat',
      initialTitle: { messageId: 'u', expectedTitle: 'Hi' },
      endRun,
      messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      link: null,
    });
    const body = await response.text();
    expect(body).toContain('Answer');
    expect(body.includes('data-chat-title')).toBe(success);
    expect(saveChatMessages).toHaveBeenCalled();
    expect(endRun).toHaveBeenCalled();
    vi.restoreAllMocks();
  },
);

it('streams the answer while title generation is pending', async () => {
  vi.mocked(resolveAiFeatureCredential).mockResolvedValue(credential);
  let finishTitle: (value: string | null) => void = () => {};
  vi.mocked(generateChatTitle).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishTitle = resolve;
      }),
  );
  vi.mocked(updateInitialChatTitle).mockResolvedValueOnce(true);
  vi.mocked(languageModelFor).mockReturnValue(
    new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'text-start', id: 't' });
            c.enqueue({ type: 'text-delta', id: 't', delta: 'Answer' });
            c.enqueue({ type: 'text-end', id: 't' });
            c.close();
          },
        }),
      }),
    }),
  );
  const response = await runLibrarian({
    chatId: 'chat',
    initialTitle: { messageId: 'u', expectedTitle: 'Hi' },
    messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
    link: null,
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error('missing stream');
  const decoder = new TextDecoder();
  let body = '';
  while (!body.includes('Answer')) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error('answer missing');
    body += decoder.decode(chunk.value);
  }
  finishTitle('Generated');
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    body += decoder.decode(chunk.value);
  }
  expect(body).toContain('data-chat-title');
});
