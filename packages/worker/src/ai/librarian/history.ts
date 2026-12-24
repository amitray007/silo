import type { ModelMessage, UIMessage } from 'ai';

const KEEP_RECENT = 2;

function stub(toolName: string): string {
  return `[Earlier ${toolName} result omitted to save space. Call ${toolName} again if you need it.]`;
}

/**
 * Old tool results (whole articles) are the bulk of a long chat. Replace them with a stub but
 * keep the calls, so the model still knows it read its sources instead of doubting its answers.
 */
export function stubOldToolResults(
  messages: ModelMessage[],
  keepRecent = KEEP_RECENT,
): ModelMessage[] {
  const cutoff = messages.length - keepRecent;
  return messages.map((message, index) => {
    if (index >= cutoff || message.role !== 'tool') return message;
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === 'tool-result' && part.output.type !== 'execution-denied'
          ? { ...part, output: { type: 'text' as const, value: stub(part.toolName) } }
          : part,
      ),
    };
  });
}

function settledCall(part: UIMessage['parts'][number]): UIMessage['parts'][number] {
  if (!('toolCallId' in part)) return part;
  if (part.state !== 'approval-responded' && part.state !== 'input-available') return part;
  if (part.state === 'approval-responded' && !part.approval.approved)
    return { ...part, state: 'output-denied' } as UIMessage['parts'][number];
  return {
    ...part,
    state: 'output-error',
    errorText: 'The action did not finish.',
  } as UIMessage['parts'][number];
}

/**
 * A restart can leave a tool call without a result, which the provider rejects on every later
 * turn. Close those in messages before the current one; the last may still be continuing.
 */
export function settleOldToolCalls<M extends UIMessage>(messages: M[]): M[] {
  return messages.map((message, index) =>
    index === messages.length - 1 ? message : { ...message, parts: message.parts.map(settledCall) },
  );
}

/**
 * Answers imported from a quick action were never produced in this chat, so the model must not
 * treat them as its own words. Hand them over as context from the owner instead.
 */
export function frameImportedAnswers<M extends UIMessage>(messages: M[]): M[] {
  return messages.map((message) => {
    if (message.role !== 'assistant') return message;
    if ((message.metadata as { source?: string } | undefined)?.source !== 'quick') return message;
    const text = message.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
    return {
      ...message,
      role: 'user',
      parts: [
        {
          type: 'text',
          text: `Quick answer the owner saw earlier (read-only, not your own words): ${text}`,
        },
      ],
    };
  });
}
