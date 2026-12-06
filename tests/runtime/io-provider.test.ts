/** The internal:io family boundary between builtins and host I/O. */
import { describe, it } from 'fino:test/test';
import { Realm, ImportMap } from 'fino:realm';
import { DiskFileSystem } from 'fino:file';

const decoder = new TextDecoder();
const JS_ROOT = new URL('../../js/', import.meta.url).pathname;

// Builtins that may bind the C library outside internal:io, and why. Anything
// else reaching host I/O must go through a family so simulations can close it.
const DIRECT_LIBC_ALLOWED: Record<string, string> = {
  'globals/time.ts': 'monotonic clock; simulations install virtual time',
  'internal/loader.ts': 'module resolution performed by the trusted loader',
  'internal/net/quic/ngtcp2/crypto-gnutls.ts': 'free() for library-owned buffers',
  'internal/runtime/io_uring.ts': 'readiness backend',
  'internal/runtime/kqueue.ts': 'readiness backend',
  'internal/runtime/poll.ts': 'readiness backend',
  'internal/runtime/libc.ts': 'diagnostic output and processor count',
  'internal/runtime/output-capture.ts': 'fino test CLI output capture',
  'test/bench.ts': 'monotonic clock for benchmarks',
  'test/pty.ts': 'test harness terminal driver',
};

async function sources(fs: DiskFileSystem, dir: string, prefix = ''): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await (await fs.dir(dir)).entries()) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      found.push(...(await sources(fs, `${dir}${entry.name}/`, `${relative}/`)));
    } else if (/\.tsx?$/.test(entry.name)) {
      found.push(relative);
    }
  }
  return found;
}

describe('internal:io families', () => {
  it('carry every stream byte transfer, so a replacement observes them all', async (t) => {
    // fstat is answered for a real regular file so the reader reads without
    // waiting for readiness; every byte then comes from this replacement.
    const stream = `
      import { lib as file } from 'internal:io/file';
      const bytes = (b) => (ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
      export const calls = [];
      export const lib = { symbols: {
        fstat(fd, buffer) { calls.push(['fstat', fd]); return file.symbols.fstat(fd, buffer); },
        fcntl(fd) { calls.push(['fcntl', fd]); return 0; },
        read(fd, buffer, length) {
          calls.push(['read', fd, length]);
          bytes(buffer).set([4, 5]);
          return 2;
        },
        write(fd, buffer, length) {
          calls.push(['write', fd, ...bytes(buffer).subarray(0, length)]);
          return length;
        },
      }};
    `;
    const entry = `
      import { FdReader, FdWriter } from 'internal:stream';
      import { calls } from 'internal:io/stream';
      import { lib as file } from 'internal:io/file';
      export default async function (path) {
        const name = new TextEncoder().encode(path + '\\0');
        const fd = file.symbols.open(name.buffer, 0, 0);
        try {
          const reader = new FdReader(fd, () => {});
          const writer = new FdWriter(fd, () => {});
          const buffer = new Uint8Array([9, 9, 9, 9]);
          const read = await reader.readInto(buffer.subarray(1, 3));
          await writer.write(new Uint8Array([7, 8]));
          await writer.flush();
          return { fd, buffer: [...buffer], count: read.value, calls };
        } finally {
          file.symbols.close(fd);
        }
      }
    `;
    using realm = new Realm({
      entry: 'internal:io-probe',
      overrides: ImportMap.inherit([
        {
          pattern: 'internal:io/stream',
          directive: { type: 'source', code: stream, source_map: '' },
        },
        {
          pattern: 'internal:io-probe',
          directive: { type: 'source', code: entry, source_map: '' },
        },
      ]),
    });
    const result = (await realm.call(new URL(import.meta.url).pathname)) as {
      fd: number;
      buffer: number[];
      count: number;
      calls: [string, ...number[]][];
    };
    t.ok(result.fd >= 0, 'the probe opened its descriptor');
    t.deepEqual(result.buffer, [9, 4, 5, 9], 'readInto fills only the caller view');
    t.equal(result.count, 2);
    t.ok(
      result.calls.some(([op, fd]) => op === 'read' && fd === result.fd),
      'reads reach the replacement',
    );
    t.ok(
      result.calls.some((call) => call[0] === 'write' && call[2] === 7 && call[3] === 8),
      'writes reach the replacement',
    );
  });

  it('are the only builtins that bind the C library for host I/O', async (t) => {
    const fs = new DiskFileSystem();
    const unexpected: string[] = [];
    for (const file of await sources(fs, JS_ROOT)) {
      if (file.startsWith('internal/io/') || file in DIRECT_LIBC_ALLOWED) continue;
      const text = decoder.decode(await fs.readFile(`${JS_ROOT}${file}`));
      if (/\bdlopen\(/.test(text) && /libSystem|libc\.so|\bLIBC\b/.test(text)) {
        unexpected.push(file);
      }
    }
    t.deepEqual(unexpected, [], 'bind host libc through an internal:io family');
  });
});
