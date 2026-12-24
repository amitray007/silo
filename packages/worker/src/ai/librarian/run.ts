import { isDeepStrictEqual } from 'node:util';
import {
  getSetting,
  librarianMessageSchema,
  replaceLastAnswer,
  saveChatMessages,
  updateInitialChatTitle,
} from '@silo/core';
import {
  getLibrarianToolSource,
  type LibrarianRequest,
  librarianApprovalSecret,
  resolveAiCredential,
} from '@silo/core/ai-credential';
import {
  createIdGenerator,
  createUIMessageStream,
  createUIMessageStreamResponse,
  isStepCount,
  type ModelMessage,
  smoothStream,
  streamText,
  toUIMessageStream,
  validateUIMessages,
} from 'ai';
import { aiErrorCode, logAiFailure } from '../errors.js';
import { chatModelSettings, chatStreamingModel } from '../generation.js';
import { languageModelFor } from '../model.js';
import { compactConversation } from './compaction.js';
import { answerCredential } from './credential.js';
import { settleOldToolCalls } from './history.js';
import { persona, promptVersion, requestContext } from './persona.js';
import { reasoningTiming } from './reasoning-time.js';
import { generateChatTitle } from './title.js';
import { librarianTools, toolApproval } from './tools.js';

/**
 * The per-turn context rides on the latest user message only, so next turn's replay differs
 * there. A breakpoint just before it caches the history prefix the next turn sends unchanged.
 */
function withRequestContext(messages: ModelMessage[], context: string): ModelMessage[] {
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  return messages.map((message, index) => {
    if (index === lastUser - 1)
      return {
        ...message,
        providerOptions: {
          ...message.providerOptions,
          anthropic: { ...message.providerOptions?.anthropic, cacheControl: { type: 'ephemeral' } },
        },
      } as ModelMessage;
    if (index !== lastUser || message.role !== 'user') return message;
    const content =
      typeof message.content === 'string'
        ? [{ type: 'text' as const, text: message.content }]
        : message.content;
    return {
      ...message,
      content: [...content, { type: 'text', text: `Request context (data):\n${context}` }],
    };
  });
}

/** Provider-specific chunks (message ids, token usage) stay on the server. */
function withoutProviderChunks<Part extends { type: string }>() {
  return new TransformStream<Part, Part>({
    transform(part, controller) {
      if (part.type !== 'custom') controller.enqueue(part);
    },
  });
}

function failure(error: unknown): string {
  const code = aiErrorCode(error);
  logAiFailure('librarian', promptVersion, code);
  return code;
}
export async function runLibrarian(request: LibrarianRequest): Promise<Response> {
  try {
    const credential = request.model
      ? await resolveAiCredential(request.model.provider, request.model.id)
      : await answerCredential(
          request.messages.at(-1)?.role === 'assistant'
            ? librarianMessageSchema.parse(request.messages.at(-1)).metadata?.model
            : undefined,
        );
    if (!credential) throw new Error('Unavailable');
    const approvalSecret = librarianApprovalSecret();
    const tools = await librarianTools(getLibrarianToolSource(), approvalSecret, request.transient);
    const originalMessages = settleOldToolCalls(
      await validateUIMessages({
        messages: request.messages,
        tools: Object.fromEntries(
          Object.entries(tools).map(([name, tool]) => [name, { inputSchema: tool.inputSchema }]),
        ),
      }),
    );
    const thinking = await getSetting('librarianThinking');
    const model = languageModelFor(credential);
    const titlePromise = request.initialTitle
      ? generateChatTitle(credential, model, request)
          .then(async (title) => {
            if (!title || !request.initialTitle) return false;
            return updateInitialChatTitle(
              request.chatId,
              request.initialTitle.messageId,
              request.initialTitle.expectedTitle,
              title,
            );
          })
          .catch((error: unknown) => {
            logAiFailure('librarian', 1, aiErrorCode(error));
            return false;
          })
      : undefined;
    const input = await compactConversation(request, originalMessages, credential, model, persona);
    const last = originalMessages.at(-1);
    const parsedLast = last?.role === 'assistant' ? librarianMessageSchema.parse(last) : undefined;
    const timing = reasoningTiming(
      typeof parsedLast?.metadata?.reasoningMs === 'number' ? parsedLast.metadata.reasoningMs : 0,
    );
    let failed = false;
    let finished = false;
    const result = streamText({
      model: chatStreamingModel(model, credential, thinking),
      // The UI stream logs the fixed code; the SDK default logs raw provider errors.
      onError: () => {
        failed = true;
      },
      ...input,
      messages: withRequestContext(input.messages, requestContext(request)),
      experimental_transform: [
        timing.transform,
        withoutProviderChunks,
        smoothStream({ chunking: new Intl.Segmenter(undefined, { granularity: 'word' }) }),
      ],
      tools,
      toolApproval: toolApproval(originalMessages),
      ...(approvalSecret ? { experimental_toolApprovalSecret: approvalSecret } : {}),
      stopWhen: isStepCount(8),
      maxRetries: 2,
      telemetry: { isEnabled: false },
      ...chatModelSettings(credential, { promptCache: true, readableReasoning: true, thinking }),
    });
    const metadata = {
      model: { provider: credential.kind, id: credential.model.id, label: credential.model.label },
    };
    const replyStream = toUIMessageStream({
      stream: result.stream,
      originalMessages,
      generateMessageId: createIdGenerator({ prefix: 'msg', size: 16 }),
      messageMetadata: ({ part }) => {
        if (part.type === 'finish') finished = part.finishReason === 'stop';
        return part.type === 'finish'
          ? {
              ...metadata,
              ...timing.messageMetadata({ part }),
              finalAnswer: part.finishReason === 'stop',
            }
          : part.type === 'start'
            ? metadata
            : timing.messageMetadata({ part });
      },
      onError: failure,
    });
    const stream = createUIMessageStream({
      originalMessages,
      execute: async ({ writer }) => {
        writer.merge(replyStream);
        if (await titlePromise)
          writer.write({ type: 'data-chat-title', data: null, transient: true });
      },
      onError: failure,
      onEnd: async ({ messages, isAborted, outcome }) => {
        try {
          if (request.replacing) {
            const answer = messages.at(-1);
            if (
              answer?.role === 'assistant' &&
              (finished ||
                answer.parts.some(
                  (part) => 'state' in part && part.state === 'approval-requested',
                )) &&
              !failed &&
              !isAborted &&
              outcome.status !== 'failed'
            )
              await replaceLastAnswer(
                request.chatId,
                request.replacing,
                librarianMessageSchema.parse(answer),
              );
          } else if (!request.transient)
            await saveChatMessages(
              request.chatId,
              messages
                .map((message) => librarianMessageSchema.parse(message))
                .filter((message, index) => {
                  const previous = request.messages[index];
                  // Keep SDK normalizations and the existing null-to-empty metadata merge.
                  return previous?.metadata == null || !isDeepStrictEqual(previous, message);
                }),
            );
        } catch (error) {
          logAiFailure('librarian', promptVersion, 'save_failed');
          throw error;
        } finally {
          request.endRun?.();
        }
      },
    });
    if (request.transient) return createUIMessageStreamResponse({ stream });
    // Consume the UI stream too: its onEnd persists after the HTTP reader disconnects.
    const [responseStream, persistenceStream] = stream.tee();
    void persistenceStream
      .pipeTo(new WritableStream({ write() {} }))
      .catch(() => {})
      .finally(() => request.endRun?.());
    void result.consumeStream();
    return createUIMessageStreamResponse({ stream: responseStream });
  } catch (error) {
    request.endRun?.();
    const code = failure(error);
    return createUIMessageStreamResponse({
      stream: createUIMessageStream({
        execute: ({ writer }) => {
          writer.write({ type: 'error', errorText: code });
        },
        onError: () => code,
      }),
    });
  }
}
