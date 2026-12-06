/** Transcripts derived from stored `fino code` conversations. */
import { describe, it } from 'fino:test/test';
import type { ModelMessage } from 'fino:ai/model';
import {
  contentText,
  renderTranscript,
  transcriptEntries,
} from 'internal:commands/code/transcript';

const conversation: ModelMessage[] = [
  { role: 'system', content: 'You are a coding agent.' },
  { role: 'user', content: 'Fix the loader.' },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Reading it first.' },
      { type: 'tool_use', id: 'call-1', name: 'read_file', args: { path: 'src/loader.rs' } },
    ],
  },
  {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'fn main() {}\n' }],
      },
    ],
  },
  {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'call-2', name: 'shell', args: { command: 'false' } }],
  },
  {
    role: 'user',
    content: [{ type: 'tool_result', toolCallId: 'call-2', content: 'exit 1', isError: true }],
  },
  { role: 'assistant', content: '   ' },
  { role: 'assistant', content: 'Done.' },
];

describe('transcriptEntries', () => {
  it('folds a conversation into the readable timeline, in order', (t) => {
    t.deepEqual(transcriptEntries(conversation), [
      { kind: 'user', text: 'Fix the loader.' },
      { kind: 'assistant', text: 'Reading it first.' },
      { kind: 'tool_call', id: 'call-1', name: 'read_file', args: { path: 'src/loader.rs' } },
      { kind: 'tool_result', id: 'call-1', text: 'fn main() {}\n', isError: false },
      { kind: 'tool_call', id: 'call-2', name: 'shell', args: { command: 'false' } },
      { kind: 'tool_result', id: 'call-2', text: 'exit 1', isError: true },
      { kind: 'assistant', text: 'Done.' },
    ]);
  });

  it('keeps media type and decoded size instead of the payload', (t) => {
    const entries = transcriptEntries([
      {
        role: 'user',
        content: [
          { type: 'image', mediaType: 'image/png', data: 'AAAA' },
          { type: 'audio', mediaType: 'audio/wav', data: 'AAE=' },
          { type: 'document', mediaType: 'application/pdf', data: 'AA==', name: 'spec.pdf' },
        ],
      },
    ]);
    t.deepEqual(entries, [
      { kind: 'media', role: 'user', type: 'image', mediaType: 'image/png', bytes: 3 },
      { kind: 'media', role: 'user', type: 'audio', mediaType: 'audio/wav', bytes: 2 },
      {
        kind: 'media',
        role: 'user',
        type: 'document',
        mediaType: 'application/pdf',
        bytes: 1,
        name: 'spec.pdf',
      },
    ]);
  });

  it('returns nothing for an empty or system-only history', (t) => {
    t.deepEqual(transcriptEntries([]), []);
    t.deepEqual(transcriptEntries([{ role: 'system', content: 'x' }]), []);
  });
});

describe('contentText', () => {
  it('joins text and nested tool results, dropping media', (t) => {
    t.equal(contentText('plain'), 'plain');
    t.equal(
      contentText([
        { type: 'text', text: 'a' },
        { type: 'image', mediaType: 'image/png', data: 'AAAA' },
        { type: 'tool_result', toolCallId: 'x', content: [{ type: 'text', text: 'b' }] },
      ]),
      'a\nb',
    );
  });
});

describe('renderTranscript', () => {
  it('renders speakers, complete tool arguments, results and errors as Markdown', (t) => {
    const text = renderTranscript(transcriptEntries(conversation));
    t.equal(
      text,
      [
        '### User\n\nFix the loader.',
        '### Assistant\n\nReading it first.',
        '#### Tool call: read_file (call-1)\n\n```json\n{\n  "path": "src/loader.rs"\n}\n```',
        '#### Tool result (call-1)\n\n```\nfn main() {}\n```',
        '#### Tool call: shell (call-2)\n\n```json\n{\n  "command": "false"\n}\n```',
        '#### Tool error (call-2)\n\n```\nexit 1\n```',
        '### Assistant\n\nDone.',
      ].join('\n\n'),
    );
  });

  it('fences content containing backticks so it cannot close the block', (t) => {
    const text = renderTranscript([
      { kind: 'tool_result', id: 'r', text: 'before\n```\ninside\n```\nafter', isError: false },
    ]);
    t.equal(text, '#### Tool result (r)\n\n````\nbefore\n```\ninside\n```\nafter\n````');
  });

  it('marks empty results and media', (t) => {
    t.equal(
      renderTranscript([
        { kind: 'tool_result', id: 'r', text: '  \n', isError: false },
        { kind: 'media', role: 'user', type: 'image', mediaType: 'image/png', bytes: 3 },
      ]),
      '#### Tool result (r)\n\n(no output)\n\n_user attached image (image/png, 3 bytes)_',
    );
  });
});
