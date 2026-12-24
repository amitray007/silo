import type { LibrarianToolSource } from '@silo/core/ai-credential';
import { jsonSchema, type Tool, tool, type UIMessage } from 'ai';

const APPROVAL_TOOLS = [
  'trash_link',
  'hard_delete_link',
  'delete_tag',
  'delete_highlight',
  'unsubscribe_feed',
] as const;
/** Fetch an address, so they run unasked only for one the owner typed. */
const ADDRESS_TOOLS = ['capture_link', 'subscribe_feed'] as const;

function needsApproval(name: string, input: Record<string, unknown>): boolean {
  return (
    APPROVAL_TOOLS.some((tool) => tool === name) ||
    ((name === 'edit_link' || name === 'edit_highlight') && Object.hasOwn(input, 'note')) ||
    (name === 'rename_tag' && input.merge === true)
  );
}
/** The full address a candidate names. Its query, fragment and credentials count as part of it. */
function exactAddress(candidate: string): string | undefined {
  const address = /^[a-z][a-z\d+.-]*:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
  return URL.canParse(address) ? new URL(address).href : undefined;
}

/** Each word with and without the punctuation a sentence or Markdown link puts around it. */
function typedWords(text: string): string[] {
  return text.split(/[\s<>"`]+|\]\(/).flatMap((word) => {
    const opened = word.replace(/^[('[{]+/, '');
    return [opened, opened.replace(/[.,;:!?'\])}]+$/, '')];
  });
}

function ownerAddresses(messages: readonly UIMessage[]): ReadonlySet<string> {
  const words = messages
    .filter((message) => message.role === 'user')
    .flatMap((message) => message.parts)
    .flatMap((part) => (part.type === 'text' ? typedWords(part.text) : []));
  return new Set(words.flatMap((word) => exactAddress(word) ?? []));
}

function allTyped(input: Record<string, unknown>, typed: ReadonlySet<string>): boolean {
  const requested = [input.url, input.urls].flat().filter((address) => address !== undefined);
  return requested.every((address) => {
    if (typeof address !== 'string') return false;
    const exact = exactAddress(address);
    return exact !== undefined && typed.has(exact);
  });
}

export function toolApproval(messages: readonly UIMessage[]) {
  const typed = ownerAddresses(messages);
  const ask = (needed: boolean) =>
    needed ? ('user-approval' as const) : ('not-applicable' as const);
  return {
    ...Object.fromEntries(APPROVAL_TOOLS.map((name) => [name, 'user-approval' as const])),
    ...Object.fromEntries(
      ['edit_link', 'edit_highlight', 'rename_tag'].map((name) => [
        name,
        (input: Record<string, unknown>) => ask(needsApproval(name, input)),
      ]),
    ),
    ...Object.fromEntries(
      ADDRESS_TOOLS.map((name) => [
        name,
        (input: Record<string, unknown>) => ask(!allTyped(input, typed)),
      ]),
    ),
  };
}
const OUTPUT_CAP = 24000;

/** MCP tools put bodies such as an article's full text in structured content, not in the text part. */
function toolText(outcome: { text: string; structured?: unknown }): string {
  if (outcome.structured === undefined) return outcome.text;
  return `${outcome.text}\n\nData (JSON):\n${JSON.stringify(outcome.structured)}`;
}

export async function librarianTools(
  source: LibrarianToolSource | undefined,
  approvalSecret?: Uint8Array,
  readOnly = false,
): Promise<Record<string, Tool<Record<string, unknown>, string>>> {
  const tools: Record<string, Tool<Record<string, unknown>, string>> = {};
  for (const spec of (await source?.list()) ?? []) {
    if (
      !source ||
      (readOnly &&
        !new Set([
          'get_link',
          'search_links',
          'list_links',
          'find_related',
          'list_tags',
          'list_highlights',
          'list_reading_positions',
          'list_feeds',
          'list_feed_posts',
          'search_feed_posts',
          'list_trash',
        ]).has(spec.name)) ||
      spec.name === 'export_links' ||
      (!approvalSecret && [...APPROVAL_TOOLS, ...ADDRESS_TOOLS].some((name) => name === spec.name))
    )
      continue;
    tools[spec.name] = tool({
      description: spec.description,
      inputSchema: jsonSchema<Record<string, unknown>>(spec.inputSchema),
      execute: async (args, { abortSignal }) => {
        if (!approvalSecret && needsApproval(spec.name, args))
          throw new Error('Approval is unavailable');
        const outcome = await source.call(spec.name, args, abortSignal);
        const full = toolText(outcome);
        const notice = `\n[Output truncated at ${OUTPUT_CAP} characters. For a long article, call get_link again with textWindow.]`;
        const text =
          full.length > OUTPUT_CAP
            ? `${full.slice(0, OUTPUT_CAP - notice.length).toWellFormed()}${notice}`
            : full;
        if (outcome.isError) throw new Error(text);
        return text;
      },
    });
  }
  return tools;
}
