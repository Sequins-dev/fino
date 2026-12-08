/**
 * Keeps byte encodings in one place: builtins must use fino:bytes and
 * fino:bytes/checksum instead of re-growing private base64, hex, CRC, or
 * FNV helpers. Each pattern has an explicit allowlist for the few call sites
 * that are not byte-array codecs.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';

const root = new URL('../../js/', import.meta.url).pathname;
const decoder = new TextDecoder();

async function sources(fs: DiskFileSystem, path: string, out: string[]): Promise<string[]> {
  for await (const entry of await fs.dir(path)) {
    const child = entry.path.toString();
    if ((await fs.lstat(child)).isDirectory()) await sources(fs, child, out);
    else if (child.endsWith('.ts')) out.push(child);
  }
  return out;
}

interface Rule {
  readonly name: string;
  readonly pattern: RegExp;
  /** Repository-relative files where the pattern is legitimate. */
  readonly allow: readonly string[];
}

const RULES: readonly Rule[] = [
  {
    name: 'binary-string base64 via btoa/atob (use encodeBase64/decodeBase64)',
    pattern: /\b(?:btoa|atob)\(/,
    allow: ['js/globals/encoding.ts'],
  },
  {
    name: 'hand-written base64 alphabet (use fino:bytes)',
    pattern: /ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/,
    // Source-map VLQ digits share the alphabet but are not a byte codec.
    allow: ['js/internal/coverage/model.ts'],
  },
  {
    name: 'per-byte hex formatting (use encodeHex)',
    pattern: /toString\(16\)\.padStart\(2/,
    allow: [
      // Single values rendered in a larger format, not byte arrays.
      'js/ui/components/pickers.ts',
      'js/internal/opentelemetry/common.ts',
      // Spaced hexdump layout.
      'js/parsing/scanner.ts',
    ],
  },
  {
    name: 'CRC or FNV constants (use fino:bytes/checksum)',
    pattern: /0xedb88320|3988292384|0x82f63b78|16777619|0x01000193|0x100000001b3/i,
    allow: ['js/bytes/checksum.ts'],
  },
];

function isComment(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*');
}

describe('fino:bytes guard', () => {
  it('finds no private byte codecs outside their owning modules', async (t) => {
    const fs = new DiskFileSystem();
    const files = await sources(fs, root, []);
    t.ok(files.length > 100, 'scanned the builtin sources');
    const violations: string[] = [];
    for (const file of files) {
      const relative = `js/${file.slice(root.length)}`;
      const lines = decoder.decode(await fs.readFile(file)).split('\n');
      for (const rule of RULES) {
        if (rule.allow.includes(relative)) continue;
        lines.forEach((line, index) => {
          if (!isComment(line) && rule.pattern.test(line)) {
            violations.push(`${relative}:${index + 1}: ${rule.name}`);
          }
        });
      }
    }
    t.deepEqual(violations, []);
  });

  it('detects each pattern it guards against', (t) => {
    const samples = [
      'const s = btoa(binary);',
      "const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';",
      "bytes.map((b) => b.toString(16).padStart(2, '0'))",
      'let crc = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;',
    ];
    samples.forEach((sample, index) =>
      t.ok(RULES[index]!.pattern.test(sample), RULES[index]!.name),
    );
    t.ok(isComment(' * btoa(x) in a doc example'), 'doc comments are ignored');
  });
});
