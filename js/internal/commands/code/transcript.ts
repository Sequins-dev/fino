/**
 * internal:commands/code/transcript — readable transcripts of stored sessions.
 *
 * A session's record of truth is its conversation history in the store, kept
 * in the shape the model consumes. `transcriptEntries()` folds that history
 * into the timeline a person reads: user and assistant text, tool calls with
 * their complete arguments, tool results, and attached media. The interactive
 * interface replays history from these entries, and `fino code sessions show`
 * renders them as Markdown or JSON, so a transcript is derived on demand from
 * the store rather than mirrored into a second copy that could drift from it.
 *
 * Media parts carry base64 payloads that would swamp a transcript; entries
 * keep their media type and decoded size instead.
 *
 * ```ts no_run
 * import { renderTranscript, transcriptEntries } from 'internal:commands/code/transcript';
 *
 * const markdown = renderTranscript(transcriptEntries(messages));
 * ```
 *
 * @internal
 */
import type { ContentPart, ModelMessage } from 'fino:ai/model';

/** One step of a conversation as a person reads it. */
export type TranscriptEntry =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool_call'; id: string; name: string; args: unknown }
  | { kind: 'tool_result'; id: string; text: string; isError: boolean }
  | {
      kind: 'media';
      role: 'user' | 'assistant';
      type: 'image' | 'audio' | 'document';
      mediaType: string;
      bytes: number;
      name?: string;
    };

/** Plain text of message or tool-result content; media contributes nothing. */
export function contentText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'tool_result') return contentText(part.content);
      return '';
    })
    .filter((text) => text.length > 0)
    .join('\n');
}

/** Decoded size of a base64 payload, without decoding it. */
function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/**
 * Fold stored conversation messages into transcript entries, in order.
 *
 * System messages and blank text are skipped. Tool results and media inside
 * a tool result are reduced to the result's text.
 */
export function transcriptEntries(messages: readonly ModelMessage[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const role = message.role === 'user' ? 'user' : 'assistant';
    const parts: ContentPart[] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content;
    for (const part of parts) {
      switch (part.type) {
        case 'text':
          if (part.text.trim() !== '') entries.push({ kind: role, text: part.text });
          break;
        case 'tool_use':
          entries.push({ kind: 'tool_call', id: part.id, name: part.name, args: part.args });
          break;
        case 'tool_result':
          entries.push({
            kind: 'tool_result',
            id: part.toolCallId,
            text: contentText(part.content),
            isError: part.isError === true,
          });
          break;
        case 'reasoning':
          // Model deliberation is not part of the visible transcript.
          break;
        default:
          entries.push({
            kind: 'media',
            role,
            type: part.type,
            mediaType: part.mediaType,
            bytes: base64Bytes(part.data),
            ...(part.type === 'document' && part.name !== undefined ? { name: part.name } : {}),
          });
      }
    }
  }
  return entries;
}

/** A code fence longer than any backtick run in `text`, so it cannot close early. */
function fenced(text: string, info = ''): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${text.replace(/\n$/, '')}\n${fence}`;
}

function renderEntry(entry: TranscriptEntry): string {
  switch (entry.kind) {
    case 'user':
      return `### User\n\n${entry.text.trim()}`;
    case 'assistant':
      return `### Assistant\n\n${entry.text.trim()}`;
    case 'tool_call':
      return `#### Tool call: ${entry.name} (${entry.id})\n\n${fenced(JSON.stringify(entry.args ?? {}, null, 2), 'json')}`;
    case 'tool_result': {
      const title = entry.isError ? 'Tool error' : 'Tool result';
      const body = entry.text.trim() === '' ? '(no output)' : fenced(entry.text);
      return `#### ${title} (${entry.id})\n\n${body}`;
    }
    case 'media': {
      const name = entry.name === undefined ? '' : ` ${entry.name}`;
      return `_${entry.role} attached ${entry.type}${name} (${entry.mediaType}, ${entry.bytes} bytes)_`;
    }
  }
}

/**
 * Render transcript entries as Markdown: headings per speaker and tool step,
 * tool arguments and results complete in code fences.
 */
export function renderTranscript(entries: readonly TranscriptEntry[]): string {
  return entries.map(renderEntry).join('\n\n');
}
