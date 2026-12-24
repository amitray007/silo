import type { AiLiveModel, AiProviderKind } from '@silo/core';
import { generateText, NoOutputGeneratedError, Output } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { chatModelSettings, chatStreamingModel, withModelSettings } from './generation.js';
import { languageModelFor } from './model.js';
import { runAiFeature } from './run.js';
import { apiError, credential, okResult } from './test-helpers.js';

const cases: {
  kind: AiProviderKind;
  id: string;
  reasoning: AiLiveModel['reasoning'];
  body: Record<string, unknown>;
}[] = [
  {
    kind: 'anthropic',
    id: 'claude-haiku-5-5',
    reasoning: { type: 'anthropic', thinking: 'disabled', effort: 'low' },
    body: {
      thinking: { type: 'disabled' },
      output_config: { effort: 'low', format: { type: 'json_schema' } },
    },
  },
  {
    kind: 'anthropic',
    id: 'claude-sonnet-5-5',
    reasoning: { type: 'anthropic', thinking: 'between_tools', effort: 'low' },
    body: {
      thinking: { type: 'between_tools' },
      output_config: { effort: 'low', format: { type: 'json_schema' } },
    },
  },
  {
    kind: 'anthropic',
    id: 'claude-opus-5-5',
    reasoning: { type: 'anthropic', thinking: 'adaptive', effort: 'low' },
    body: {
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low', format: { type: 'json_schema' } },
    },
  },
  {
    kind: 'openai',
    id: 'gpt-6-astra',
    reasoning: { type: 'openai', effort: 'low' },
    body: { reasoning: { effort: 'low' } },
  },
  {
    kind: 'openai',
    id: 'gpt-6-luna',
    reasoning: { type: 'openai', effort: 'none' },
    body: { reasoning: { effort: 'none' } },
  },
  {
    kind: 'openai',
    id: 'gpt-5-mini',
    reasoning: { type: 'openai', effort: 'minimal' },
    body: { reasoning: { effort: 'minimal' } },
  },
  {
    kind: 'gateway',
    id: 'anthropic/claude-opus-5.5',
    reasoning: { type: 'gateway', effort: 'low' },
    body: { reasoning: 'low' },
  },
  {
    kind: 'gateway',
    id: 'alibaba/qwen3-max-thinking',
    reasoning: { type: 'gateway', budgetTokens: 1 },
    body: { reasoning: { max_tokens: 1 } },
  },
];
describe('generation wire settings', () => {
  it.each(cases)(
    '$kind $id sends its minimum settings and 1024 output tokens',
    async ({ kind, id, reasoning, body }) => {
      const sent: Record<string, unknown>[] = [];
      const urls: string[] = [];
      const fetch: typeof globalThis.fetch = async (url, init) => {
        urls.push(String(url));
        sent.push(JSON.parse(String(init?.body)));
        return Response.json({ error: { message: 'test failure' } }, { status: 500 });
      };
      const selected = {
        kind,
        apiKey: 'fake-wire-key',
        model: { id, label: id, structuredOutput: 'native' as const, reasoning },
      };
      await withModelSettings(selected, 5000, ({ structuredOutput: _format, ...settings }) =>
        generateText({
          model: languageModelFor(selected, fetch),
          prompt: 'Write a title',
          output: Output.object({ schema: z.object({ title: z.string() }) }),
          maxRetries: 0,
          ...settings,
        }),
      ).catch(() => {});
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject(body);
      if (kind === 'openai') expect(urls[0]).toBe('https://api.openai.com/v1/responses');
      if (
        kind === 'gateway' &&
        reasoning.type === 'gateway' &&
        reasoning.budgetTokens !== undefined
      )
        expect(urls[0]).toBe('https://ai-gateway.vercel.sh/v1/chat/completions');
      expect(
        sent[0]?.max_tokens ??
          sent[0]?.max_output_tokens ??
          sent[0]?.maxOutputTokens ??
          sent[0]?.max_completion_tokens,
      ).toBe(1024);
    },
  );
});

const definition = {
  id: 'test_feature' as never,
  promptVersion: 1,
  instructions: 'Write JSON with a title.',
  buildPrompt: () => 'A short post',
  schema: z.object({ title: z.string() }),
  postProcess: (raw: { title: string }) => raw.title,
  timeoutMs: 5000,
};
function run(
  model: MockLanguageModelV4,
  id: string,
  reasoning: AiLiveModel['reasoning'] = { type: 'anthropic', thinking: 'adaptive', effort: 'low' },
) {
  return runAiFeature(definition, undefined, {
    isFeatureOn: async () => true,
    credential: async () => ({ ...credential, model: { ...credential.model, id, reasoning } }),
    model: () => model,
  });
}

describe('bounded fallbacks', () => {
  it.each([
    'reasoning service is temporarily unavailable',
    'thinking request failed due to quota',
    'reasoning_effort rejected',
    'reasoning failed: invalid schema',
    'invalid request while processing reasoning',
  ])('does not retry or remember a nonspecific 400: %s', async (message) => {
    const chosen = {
      ...credential,
      kind: 'fireworks' as const,
      model: { ...credential.model, id: message },
    };
    const generate = vi.fn(async () => {
      throw apiError(400, message);
    });
    await expect(withModelSettings(chosen, 5000, generate)).rejects.toThrow();
    expect(generate).toHaveBeenCalledTimes(1);
    await withModelSettings(chosen, 5000, async (settings) => {
      expect(settings.providerOptions?.fireworks).toEqual({ reasoningEffort: 'low' });
    });
  });

  it.each([
    'Unsupported reasoning_effort',
    'reasoning_effort is not supported',
    'Invalid reasoning_effort value',
    'Unknown reasoning_effort',
    'Unrecognized reasoning_effort',
    "disabling thinking (reasoning_effort='none') is not supported",
  ])('removes Fireworks reasoning only after explicit evidence: %s', async (message) => {
    const chosen = {
      ...credential,
      kind: 'fireworks' as const,
      model: { ...credential.model, id: message },
    };
    let calls = 0;
    await withModelSettings(chosen, 5000, async (settings) => {
      if (++calls === 1) {
        expect(settings.providerOptions?.fireworks).toEqual({ reasoningEffort: 'low' });
        throw apiError(400, message);
      }
      expect(settings.providerOptions?.fireworks).toBeUndefined();
    });
    expect(calls).toBe(2);
    await withModelSettings(chosen, 5000, async (settings) => {
      expect(settings.providerOptions?.fireworks).toBeUndefined();
    });
  });

  it('does not remember an option fallback when only a later budget retry succeeds', async () => {
    const chosen = {
      ...credential,
      model: {
        ...credential.model,
        id: 'non-immediate-success',
        reasoning: { type: 'anthropic' as const, thinking: 'adaptive' as const },
      },
    };
    let calls = 0;
    await withModelSettings(chosen, 5000, async () => {
      if (++calls === 1) throw apiError(400, 'Unsupported thinking');
      if (calls === 2)
        throw new NoOutputGeneratedError({
          cause: Object.assign(new Error('no JSON'), { finishReason: 'length' }),
        });
      return 'ok';
    });
    expect(calls).toBe(3);
    await withModelSettings(chosen, 5000, async (settings) => {
      expect(settings.providerOptions?.anthropic).toHaveProperty('thinking');
    });
  });

  it('expires successful fallbacks after seven days and keeps at most 200 entries', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const chosen = (id: string) => ({
      ...credential,
      kind: 'fireworks' as const,
      model: { ...credential.model, id },
    });
    const remember = async (id: string) => {
      let calls = 0;
      await withModelSettings(chosen(id), 5000, async () => {
        if (++calls === 1) throw apiError(400, 'Unsupported reasoning_effort');
      });
    };
    const check = async (id: string, omitted: boolean) =>
      withModelSettings(chosen(id), 5000, async (settings) => {
        expect(settings.providerOptions?.fireworks?.reasoningEffort).toBe(
          omitted ? undefined : 'low',
        );
      });
    try {
      await remember('expires');
      now += 7 * 24 * 60 * 60_000 - 1;
      await check('expires', true);
      now += 1;
      await check('expires', false);
      for (let i = 0; i <= 200; i += 1) await remember(`bounded-${i}`);
      await check('bounded-0', false);
      await check('bounded-1', true);
      await check('bounded-200', true);
    } finally {
      clock.mockRestore();
    }
  });
  it.each(['thinking', 'effort', 'reasoning', 'response_format'])(
    'removes only the rejected %s setting and remembers success',
    async (option) => {
      let attempt = 0;
      const model = new MockLanguageModelV4({
        doGenerate: async () => {
          if (++attempt === 1) throw apiError(400, `Unsupported ${option}`);
          return okResult('{"title":"Recovered"}');
        },
      });
      expect(await run(model, `remember-${option}`)).toEqual({ ok: true, value: 'Recovered' });
      expect(model.doGenerateCalls).toHaveLength(2);
      const first = model.doGenerateCalls[0];
      const second = model.doGenerateCalls[1];
      expect(first?.providerOptions?.anthropic).toMatchObject({
        thinking: { type: 'adaptive' },
        effort: 'low',
      });
      if (option === 'response_format') {
        expect(first?.responseFormat?.type).toBe('json');
        expect(second?.responseFormat?.type).toBe('text');
      } else if (option === 'reasoning')
        expect(second?.providerOptions?.anthropic).toEqual({
          structuredOutputMode: 'outputFormat',
        });
      else expect(second?.providerOptions?.anthropic).not.toHaveProperty(option);
      expect(await run(model, `remember-${option}`)).toEqual({ ok: true, value: 'Recovered' });
      expect(model.doGenerateCalls[2]?.providerOptions).toEqual(second?.providerOptions);
      expect(model.doGenerateCalls[2]?.responseFormat).toEqual(second?.responseFormat);
    },
  );
  it('keeps separate working settings for each provider/model and never remembers a failed retry', async () => {
    const bad = new MockLanguageModelV4({
      doGenerate: async () => {
        throw apiError(400, 'Unsupported thinking');
      },
    });
    expect((await run(bad, 'failed-settings')).ok).toBe(false);
    expect(bad.doGenerateCalls).toHaveLength(2);
    const good = new MockLanguageModelV4({ doGenerate: async () => okResult('{"title":"Fine"}') });
    await run(good, 'failed-settings');
    await run(good, 'different-model');
    for (const call of good.doGenerateCalls)
      expect(call.providerOptions?.anthropic).toHaveProperty('thinking');
  });
  it.each([401, 403])(
    'never retries auth HTTP %s even when it mentions options',
    async (status) => {
      const model = new MockLanguageModelV4({
        doGenerate: async () => {
          throw apiError(status, 'Unsupported thinking and response_format');
        },
      });
      expect((await run(model, `auth-${status}`)).ok).toBe(false);
      expect(model.doGenerateCalls).toHaveLength(1);
    },
  );
  it('retries a length-truncated JSON response with 4096 tokens', async () => {
    let attempt = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () =>
        ++attempt === 1
          ? { ...okResult(''), content: [], finishReason: { unified: 'length', raw: 'max_tokens' } }
          : okResult('{"title":"More room"}'),
    });
    expect(await run(model, 'length-json')).toEqual({ ok: true, value: 'More room' });
    expect(model.doGenerateCalls.map((c) => c.maxOutputTokens)).toEqual([1024, 4096]);
  });
  it('handles NoOutputGeneratedError with length, but never loops on length failures', async () => {
    let attempts = 0;
    const chosen = { ...credential, model: { ...credential.model, id: 'no-output-length' } };
    await expect(
      withModelSettings(chosen, 5000, async ({ maxOutputTokens }) => {
        attempts += 1;
        expect(maxOutputTokens).toBe(attempts === 1 ? 1024 : 4096);
        throw new NoOutputGeneratedError({
          cause: Object.assign(new Error('no JSON'), { finishReason: 'length' }),
        });
      }),
    ).rejects.toThrow();
    expect(attempts).toBe(2);
  });
  it('gives a length retry only the time left in the original deadline', async () => {
    let now = 0;
    let attempt = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const chosen = { ...credential, model: { ...credential.model, id: 'length-deadline' } };
    try {
      const result = await withModelSettings(chosen, 5000, async (settings) => {
        expect(settings.timeout).toEqual({ totalMs: attempt === 0 ? 5000 : 1000 });
        if (++attempt === 1) {
          now = 4000;
          throw new NoOutputGeneratedError({
            cause: Object.assign(new Error('length'), { finishReason: 'length' }),
          });
        }
        return 'ok';
      });
      expect(result).toBe('ok');
      expect(attempt).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });
  it('retries a Gateway-wrapped unsupported option from its HTTP error cause', async () => {
    let attempt = 0;
    const chosen = {
      ...credential,
      kind: 'gateway' as const,
      model: {
        ...credential.model,
        id: 'wrapped-gateway',
        reasoning: { type: 'gateway' as const, effort: 'low' as const },
      },
    };
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (++attempt === 1)
          throw Object.assign(new Error('Invalid request'), {
            name: 'GatewayInvalidRequestError',
            statusCode: 400,
            cause: apiError(400, 'Unsupported reasoning'),
          });
        return okResult('ok');
      },
    });
    await withModelSettings(chosen, 5000, ({ structuredOutput: _format, ...settings }) =>
      generateText({ model, prompt: 'hi', maxRetries: 0, ...settings }),
    );
    expect(model.doGenerateCalls.map((c) => c.reasoning)).toEqual(['low', undefined]);
  });
});

describe('chat prompt caching', () => {
  it('opts in for Anthropic while preserving reasoning and omitting format', () => {
    expect(chatModelSettings(credential, { promptCache: true }).providerOptions).toEqual({
      anthropic: {
        thinking: { type: 'disabled' },
        effort: 'low',
        cacheControl: { type: 'ephemeral' },
      },
    });
    expect(chatModelSettings(credential).providerOptions?.anthropic).not.toHaveProperty(
      'cacheControl',
    );
  });
  it('creates Anthropic options when there are no reasoning settings', () => {
    expect(
      chatModelSettings(
        {
          ...credential,
          model: { ...credential.model, reasoning: { type: 'openai' } },
        },
        { promptCache: true },
      ).providerOptions,
    ).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral' } },
    });
  });
  it('asks for summarized reasoning on adaptive Anthropic thinking, in the chat only', () => {
    const adaptive = {
      ...credential,
      model: {
        ...credential.model,
        reasoning: { type: 'anthropic' as const, thinking: 'adaptive' as const },
      },
    };
    expect(chatModelSettings(adaptive).providerOptions?.anthropic?.thinking).toEqual({
      type: 'adaptive',
    });
    expect(
      chatModelSettings(adaptive, { readableReasoning: true }).providerOptions?.anthropic?.thinking,
    ).toEqual({
      type: 'adaptive',
      display: 'summarized',
    });
    expect(chatModelSettings(credential).providerOptions?.anthropic?.thinking).toEqual({
      type: 'disabled',
    });
  });
  it('asks OpenAI for reasoning summaries only when the model reasons', () => {
    const openai = (reasoning: AiLiveModel['reasoning']) => ({
      ...credential,
      kind: 'openai' as const,
      model: { ...credential.model, reasoning },
    });
    expect(
      chatModelSettings(openai({ type: 'openai', effort: 'low' }), { readableReasoning: true })
        .providerOptions?.openai,
    ).toEqual({ reasoningEffort: 'low', reasoningSummary: 'auto' });
    expect(chatModelSettings(openai({ type: 'openai' })).providerOptions).toBeUndefined();
  });
  it('opts in for Gateway while preserving the reasoning budget', () => {
    const gateway = {
      ...credential,
      kind: 'gateway' as const,
      model: { ...credential.model, reasoning: { type: 'gateway' as const, budgetTokens: 1024 } },
    };
    expect(chatModelSettings(gateway, { promptCache: true }).providerOptions).toEqual({
      gateway: { reasoningBudget: 1024, caching: 'auto' },
    });
    expect(chatModelSettings(gateway).providerOptions?.gateway).not.toHaveProperty('caching');
  });
});

it('forwards Gateway caching on the budget model Chat Completions body', async () => {
  const sent: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ error: { message: 'test failure' } }, { status: 500 });
  };
  const gateway = {
    kind: 'gateway' as const,
    apiKey: 'fake-wire-key',
    model: {
      id: 'alibaba/qwen3-max-thinking',
      label: 'Qwen',
      structuredOutput: 'native' as const,
      reasoning: { type: 'gateway' as const, budgetTokens: 1 },
    },
  };
  for (const promptCache of [true, false])
    await generateText({
      model: languageModelFor(gateway, fetch),
      prompt: 'hi',
      maxRetries: 0,
      ...chatModelSettings(gateway, { promptCache }),
    }).catch(() => {});
  expect(sent[0]).toMatchObject({
    reasoning: { max_tokens: 1 },
    providerOptions: { gateway: { caching: 'auto' } },
  });
  expect(sent[1]).toMatchObject({ reasoning: { max_tokens: 1 } });
  expect(sent[1]).not.toHaveProperty('providerOptions');
});

describe('chat thinking', () => {
  function selected(kind: AiProviderKind, reasoning: AiLiveModel['reasoning']) {
    return {
      ...credential,
      kind,
      model: { ...credential.model, id: `thinking-${kind}`, reasoning },
    };
  }
  it.each(['none', 'minimal', 'low'] as const)(
    'keeps OpenAI minimum %s only when off',
    (effort) => {
      const model = selected('openai', { type: 'openai', effort });
      expect(
        chatModelSettings(model, { thinking: 'off' }).providerOptions?.openai?.reasoningEffort,
      ).toBe(effort);
      expect(
        chatModelSettings(model, { thinking: 'high' }).providerOptions?.openai?.reasoningEffort,
      ).toBe('high');
    },
  );
  it('leaves non-reasoning OpenAI models alone', () => {
    expect(
      chatModelSettings(selected('openai', { type: 'openai' }), { thinking: 'high' })
        .providerOptions,
    ).toBeUndefined();
  });
  it('clamps Gateway effort to the advertised options', () => {
    const model = selected('gateway', {
      type: 'gateway',
      effort: 'none',
      efforts: ['none', 'medium'],
    });
    expect(chatModelSettings(model, { thinking: 'high' }).reasoning).toBe('medium');
    expect(chatModelSettings(model, { thinking: 'off' }).reasoning).toBe('none');
  });
  it('keeps Gateway toggle and budget settings unchanged for every Thinking value', () => {
    const toggle = selected('gateway', { type: 'gateway', effort: 'none' });
    const budget = selected('gateway', { type: 'gateway', budgetTokens: 64 });
    for (const thinking of ['off', 'low', 'medium', 'high'] as const) {
      expect(chatModelSettings(toggle, { thinking })).toEqual(chatModelSettings(toggle));
      expect(chatModelSettings(toggle, { thinking }).reasoning).toBe('none');
      expect(chatModelSettings(budget, { thinking })).toEqual(chatModelSettings(budget));
      expect(chatModelSettings(budget, { thinking }).providerOptions).toEqual({
        gateway: { reasoningBudget: 64 },
      });
    }
  });
  it.each(['low', 'medium', 'high'] as const)('clamps Anthropic effort: %s', (thinking) => {
    const model = selected('anthropic', {
      type: 'anthropic',
      thinking: 'adaptive',
      thinkingModes: ['adaptive'],
      efforts: ['medium', 'high'],
    });
    expect(chatModelSettings(model, { thinking }).providerOptions?.anthropic).toMatchObject({
      thinking: { type: 'adaptive' },
      effort: thinking === 'low' ? 'medium' : thinking,
    });
  });
  it('enables adaptive thinking and permits off only when advertised', () => {
    const model = selected('anthropic', {
      type: 'anthropic',
      thinking: 'disabled',
      thinkingModes: ['disabled', 'adaptive'],
      efforts: ['low', 'high'],
    });
    expect(chatModelSettings(model, { thinking: 'high' }).providerOptions?.anthropic).toMatchObject(
      { thinking: { type: 'adaptive' }, effort: 'high' },
    );
    expect(
      chatModelSettings(model, { thinking: 'off' }).providerOptions?.anthropic?.thinking,
    ).toEqual({ type: 'disabled' });
    model.model.reasoning = {
      type: 'anthropic',
      thinking: 'adaptive',
      thinkingModes: ['adaptive'],
      efforts: ['medium', 'high'],
    };
    expect(chatModelSettings(model, { thinking: 'off' }).providerOptions?.anthropic).toMatchObject({
      thinking: { type: 'adaptive' },
      effort: 'medium',
    });
  });
  it('maps Fireworks and leaves background generation unchanged', async () => {
    const model = selected('fireworks', { type: 'fireworks' });
    expect(
      chatModelSettings(model, { thinking: 'high' }).providerOptions?.fireworks?.reasoningEffort,
    ).toBe('high');
    expect(
      chatModelSettings(model, { thinking: 'off' }).providerOptions?.fireworks?.reasoningEffort,
    ).toBe('none');
    await withModelSettings(model, 1000, async (settings) => {
      expect(settings.providerOptions?.fireworks?.reasoningEffort).toBe('low');
    });
  });
});

it('removes a rejected Gateway chat effort before retrying the stream', async () => {
  const doStream = vi
    .fn<MockLanguageModelV4['doStream']>()
    .mockRejectedValueOnce(apiError(400, 'reasoning is not supported'))
    .mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    });
  const model = new MockLanguageModelV4({ doStream });
  const selected = {
    ...credential,
    kind: 'gateway' as const,
    model: {
      ...credential.model,
      id: 'gateway-chat-retry',
      reasoning: {
        type: 'gateway' as const,
        effort: 'low' as const,
        efforts: ['low', 'high'] as const,
      },
    },
  };
  const wrapped = chatStreamingModel(
    model,
    {
      ...selected,
      model: {
        ...selected.model,
        reasoning: { ...selected.model.reasoning, efforts: [...selected.model.reasoning.efforts] },
      },
    },
    'high',
  );
  await wrapped.doStream({ prompt: [], reasoning: 'high' });
  expect(doStream).toHaveBeenCalledTimes(2);
  expect(doStream.mock.calls[0]?.[0].reasoning).toBe('high');
  expect(doStream.mock.calls[1]?.[0].reasoning).toBeUndefined();
});

describe('a refused `none` effort', () => {
  const refusal = () =>
    apiError(400, "disabling thinking (reasoning_effort='none') is not supported");
  const done = () => ({
    stream: new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
  });
  const fireworks = (id: string) => ({
    ...credential,
    kind: 'fireworks' as const,
    model: { ...credential.model, id, reasoning: { type: 'fireworks' as const } },
  });
  /** Refuses the first calls in turn, and records the effort each call was sent with. */
  function provider(...refusals: Error[]) {
    const sent: unknown[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (params) => {
        sent.push(params.providerOptions?.fireworks?.reasoningEffort);
        const error = refusals.shift();
        if (error) throw error;
        return done();
      },
    });
    return { model, sent };
  }

  it('uses low for Off and keeps the chosen effort for later turns', async () => {
    const chosen = fireworks('refuses-none');
    const { model, sent } = provider(refusal());
    const wrapped = chatStreamingModel(model, chosen, 'off');
    await wrapped.doStream({ prompt: [] });
    // A later step of the same turn goes straight to the accepted effort.
    await wrapped.doStream({ prompt: [] });
    expect(sent).toEqual(['none', 'low', 'low']);
    expect(
      chatModelSettings(chosen, { thinking: 'high' }).providerOptions?.fireworks?.reasoningEffort,
    ).toBe('high');
  });

  it('sends no setting when the lowest effort is refused too', async () => {
    const { model, sent } = provider(refusal(), apiError(400, 'reasoning_effort is not supported'));
    await chatStreamingModel(model, fireworks('refuses-all'), 'off').doStream({ prompt: [] });
    expect(sent).toEqual(['none', 'low', undefined]);
  });

  it('moves background work to the lowest supported effort', async () => {
    const chosen = {
      ...credential,
      kind: 'gateway' as const,
      model: {
        ...credential.model,
        id: 'gateway-refuses-none',
        reasoning: {
          type: 'gateway' as const,
          effort: 'none' as const,
          efforts: ['high' as const, 'none' as const, 'medium' as const],
        },
      },
    };
    const sent: unknown[] = [];
    await withModelSettings(chosen, 5000, async (settings) => {
      sent.push(settings.reasoning);
      if (sent.length === 1) throw apiError(400, 'Unsupported reasoning');
    });
    expect(sent).toEqual(['none', 'medium']);
  });
});
