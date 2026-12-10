/** Focused tests for `internal:archive/zip` (`ZipCodec`) and `internal:archive/tar` (`TarCodec`). */
import { describe, it } from 'fino:test/test';
import {
  DEFAULT_DIR_MODE,
  DEFAULT_MODE,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  ZipCodec,
  dateToDos,
  dosToDate,
  type LoadedArchiveEntry,
} from 'internal:archive/zip';
import { TarCodec } from 'internal:archive/tar';

describe('internal:archive/zip ZipCodec', () => {
  it('round-trips stored, deflated, directory, and UTF-8 entries', async (t) => {
    const codec = new ZipCodec();
    const mtime = new Date(2025, 4, 15, 10, 20, 30);
    const input: LoadedArchiveEntry[] = [
      {
        name: 'docs',
        kind: 'directory',
        size: 0,
        compressedSize: 0,
        mtime,
        mode: DEFAULT_DIR_MODE,
        method: ZIP_METHOD_STORE,
      },
      {
        name: 'docs/hello.txt',
        kind: 'file',
        size: 11,
        compressedSize: 11,
        mtime,
        mode: DEFAULT_MODE,
        method: ZIP_METHOD_STORE,
        data: new TextEncoder().encode('hello store'),
      },
      {
        name: 'docs/café.txt',
        kind: 'file',
        size: 600,
        compressedSize: 0,
        mtime,
        mode: 0o600,
        method: ZIP_METHOD_DEFLATE,
        data: new TextEncoder().encode('repeat-me '.repeat(60)),
      },
    ];

    const archiveBytes = await codec.serialize(input);
    const parsed = codec.parse(archiveBytes);
    t.equal(parsed.length, 3);
    t.equal(parsed[0]!.name, 'docs');
    t.equal(parsed[0]!.kind, 'directory');

    t.equal(parsed[1]!.name, 'docs/hello.txt');
    t.equal(new TextDecoder().decode(await parsed[1]!.loader!()), 'hello store');

    t.equal(parsed[2]!.name, 'docs/café.txt');
    t.equal(parsed[2]!.mode, 0o600);
    t.ok(parsed[2]!.compressedSize < parsed[2]!.size, 'deflate shrank repeated text');
    t.equal(new TextDecoder().decode(await parsed[2]!.loader!()), 'repeat-me '.repeat(60));
  });

  it('enforces maxDecompressedBytes and detects CRC / EOCD corruption', async (t) => {
    const writer = new ZipCodec();
    const payload = new TextEncoder().encode('x'.repeat(256));
    const zipBytes = await writer.serialize([
      {
        name: 'big.txt',
        kind: 'file',
        size: payload.byteLength,
        compressedSize: 0,
        mtime: null,
        mode: DEFAULT_MODE,
        method: ZIP_METHOD_DEFLATE,
        data: payload,
      },
    ]);

    const strict = new ZipCodec({ maxDecompressedBytes: 64 });
    const entries = strict.parse(zipBytes);
    await t.rejects(() => entries[0]!.loader!(), /exceeding the 64-byte limit/);

    t.throws(() => writer.parse(new Uint8Array([1, 2, 3, 4])), /EOCD not found/);

    // Corrupt a payload byte in a stored entry to trigger CRC mismatch.
    const storedZip = await writer.serialize([
      {
        name: 'check.txt',
        kind: 'file',
        size: 5,
        compressedSize: 5,
        mtime: null,
        mode: DEFAULT_MODE,
        method: ZIP_METHOD_STORE,
        data: new TextEncoder().encode('abcde'),
      },
    ]);
    const corrupted = storedZip.slice();
    // Payload starts right after 30-byte local header + 9-byte filename ('check.txt').
    corrupted[39] = (corrupted[39] ?? 0) ^ 0xff;
    const corruptedEntries = writer.parse(corrupted);
    await t.rejects(() => corruptedEntries[0]!.loader!(), /CRC mismatch/);
  });

  it('converts DOS timestamps symmetrically to 2-second granularity', (t) => {
    const src = new Date(2024, 10, 5, 14, 32, 18);
    const { dosDate, dosTime } = dateToDos(src);
    const back = dosToDate(dosDate, dosTime);
    t.equal(back.getFullYear(), 2024);
    t.equal(back.getMonth(), 10);
    t.equal(back.getDate(), 5);
    t.equal(back.getHours(), 14);
    t.equal(back.getMinutes(), 32);
    t.equal(back.getSeconds(), 18);
  });
});

describe('internal:archive/tar TarCodec', () => {
  it('round-trips standard, ustar-prefix, and PAX long-name entries', async (t) => {
    const codec = new TarCodec();
    const longSegment = 'a'.repeat(120);
    const input: LoadedArchiveEntry[] = [
      {
        name: 'short.txt',
        kind: 'file',
        size: 2,
        compressedSize: 2,
        mtime: new Date(1700000000 * 1000),
        mode: 0o644,
        method: ZIP_METHOD_STORE,
        data: new TextEncoder().encode('ok'),
      },
      {
        name: `nested/${longSegment}.txt`,
        kind: 'file',
        size: 4,
        compressedSize: 4,
        mtime: new Date(1700000000 * 1000),
        mode: 0o644,
        method: ZIP_METHOD_STORE,
        data: new TextEncoder().encode('long'),
      },
    ];

    const tarBytes = await codec.serialize(input);
    const parsed = codec.parse(tarBytes);
    t.equal(parsed.length, 2);
    t.equal(parsed[0]!.name, 'short.txt');
    t.equal(new TextDecoder().decode(parsed[0]!.data), 'ok');
    t.equal(parsed[1]!.name, `nested/${longSegment}.txt`);
    t.equal(new TextDecoder().decode(parsed[1]!.data), 'long');
  });
});
