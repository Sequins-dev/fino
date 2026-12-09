/** Shared fixtures for `fino code` tests: a scripted OpenAI-compatible server and scratch projects. */
import { DiskFileSystem } from 'fino:file';
import { serveHttp, type HttpRequestHandler } from 'fino:net/http/server';
import { Process, pid } from 'fino:process';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();

/** One streamed chat-completion chunk. */
export type Chunk = Record<string, unknown>;

/** The part of a chat-completion request the tests inspect. */
export interface ChatRequest {
  model?: string;
  messages: Array<{ role: string; content: unknown }>;
}

export function textChunks(text: string): Chunk[] {
  return [
    { choices: [{ index: 0, delta: { content: text } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } },
  ];
}

export function toolChunks(name: string, args: unknown): Chunk[] {
  return [
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: `${name}-1`, function: { name, arguments: JSON.stringify(args) } },
            ],
          },
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
}

/** A scripted response: its chunks, or a promise of them to hold the response back. */
export type Scripted = Chunk[] | (() => Promise<Chunk[]>);

/**
 * Serve scripted chat-completion streams in order, recording each request.
 * `GET /models` lists `opts.models`, or answers 404 (no listing) without it.
 */
export function fakeOpenAI(
  script: Scripted[],
  opts: { models?: string[] } = {},
): {
  url: string;
  requests: ChatRequest[];
  /** Number of `GET /models` calls served. */
  listings: () => number;
  close: () => Promise<void>;
} {
  const requests: ChatRequest[] = [];
  let listings = 0;
  // The global Response and the server's Response are the same class at runtime.
  const handler = async (request: Request): Promise<Response> => {
    if (request.method === 'GET' && new URL(request.url).pathname.endsWith('/models')) {
      listings++;
      if (opts.models === undefined) {
        return new Response('not found', { status: 404, headers: { connection: 'close' } });
      }
      const data = opts.models.map((id) => ({ id, object: 'model', owned_by: 'test' }));
      // An in-process client pools the connection, and close() waits on it.
      return Response.json({ object: 'list', data }, { headers: { connection: 'close' } });
    }
    requests.push((await request.json()) as ChatRequest);
    const next = script.shift();
    const chunks = typeof next === 'function' ? await next() : next;
    if (!chunks) return new Response('script exhausted', { status: 500 });
    const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
    return new Response(`${body}data: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  const server = serveHttp({ port: 0 }, handler as unknown as HttpRequestHandler);
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    listings: () => listings,
    close: async () => {
      await server.close();
    },
  };
}

export async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

export async function project(): Promise<{ root: string; done: () => Promise<void> }> {
  const base = await fs.realpath('/tmp');
  const root = `${base}/fino-cli-code-${pid}-${Math.floor(Math.random() * 1e9)}`;
  await fs.mkdir(root);
  return {
    root,
    done: async () => {
      const rm = new Process('/bin/rm', ['-rf', root]);
      rm.stdin.close();
      await rm.wait();
    },
  };
}

export async function exists(path: string): Promise<boolean> {
  return fs
    .stat(path)
    .then(() => true)
    .catch(() => false);
}

export function transcript(request: ChatRequest): string {
  return JSON.stringify(request.messages);
}
