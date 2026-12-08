---
weight: 17
---
# Bytes, Encodings, and Binary Formats

Most binary work in Fino reduces to a few operations: get a `Uint8Array`
view of some data, turn bytes into text and back, walk a buffer reading
integers, and check that nothing was corrupted on the way. `fino:bytes` and
its two submodules provide each of those once, and Fino's own codecs —
Protobuf, Thrift, Parquet, the Postgres wire protocol, HTTP/3, JOSE, and the
simulation journal — are built on them.

| Module | Use it for |
| --- | --- |
| `fino:bytes` | Views and copies, concatenation and collection, comparison, base64, base64url, and hex |
| `fino:bytes/cursor` | Reading and writing binary formats: fixed-width integers, floats, LEB128, zig-zag, QUIC varints, bit packing |
| `fino:bytes/checksum` | CRC-32, CRC-32C, and FNV-1a |
| `fino:bytes/random-access` | Ranged reads from files, memory, HTTP, and object storage without loading the whole object |

## Views and ownership

Every helper says whether it may alias your memory. `asByteView` never
copies, so writes through the result are visible in the original buffer;
`copyBytes` always returns storage you own. `toBytes` is `asByteView` plus
UTF-8 encoding for strings, and every helper that takes `BytesLike` uses it.

```ts no_run
import { asByteView, concatBytes, copyBytes, toBytes } from 'fino:bytes';

const words = new Uint16Array([1, 2]);
const view = asByteView(words); // aliases words.buffer
const owned = copyBytes(words); // independent copy
const frame = concatBytes([toBytes('id:'), owned], { maxBytes: 1024 });
```

`concatBytes` returns its only part unchanged when given one span; call
`copyBytes` on the result when you need ownership. `collectBytes` drains a
stream or iterable with byte limits, an abort signal, and iterator cleanup.

## Text encodings

```ts no_run
import { decodeBase64Url, encodeBase64, encodeBase64Url, encodeHex } from 'fino:bytes';

encodeBase64('hi'); // 'aGk='
encodeBase64Url(new Uint8Array([0xfb, 0xff])); // '-_8'
encodeHex(new Uint8Array([0, 255])); // '00ff'

const claims = decodeBase64Url(segment, { strict: true });
```

The encoders produce RFC 4648 text: standard base64 is padded by default,
base64url is unpadded by default, and hex is lowercase. Each accepts a
`padding` option where it applies.

Decoders are lenient unless you ask otherwise. By default they skip ASCII
whitespace and accept text with or without padding, which suits
human-supplied or line-wrapped input such as data URLs and PEM bodies. Pass
`{ strict: true }` when the text is part of a signature, token, or
content-addressed format: strict decoding accepts only the exact text the
matching encoder would produce, so two different strings can never decode to
the same bytes. Malformed input throws `SyntaxError`.

All of these run on the engine's native `Uint8Array` base64 and hex
primitives, so they are much faster than building a binary string for
`btoa`. Keep `btoa` and `atob` for web compatibility only.

## Binary formats with cursors

`ByteReader` reads forward through a window of a `Uint8Array` and throws
`ByteCursorError` — a `RangeError` with the failing byte `offset` — instead
of returning garbage when input is truncated. `ByteWriter` appends to a
buffer that grows as needed, and its `set*` methods patch bytes you already
wrote, which is how a length prefix gets filled in after its payload.

```ts no_run
import { ByteReader, ByteWriter } from 'fino:bytes/cursor';

const w = new ByteWriter();
const lengthAt = w.length;
w.writeUint32(0);
w.writeVarUint(1_000_000);
w.writeZigZag32(-3);
w.writeFloat64(Math.PI, true);
w.setUint32(lengthAt, w.length - 4);

const r = new ByteReader(w.bytes());
const length = r.readUint32();
const body = new ByteReader(r.buffer, r.position, r.position + length);
body.readVarUint(); // 1_000_000
body.readZigZag32(); // -3
body.readFloat64(true); // Math.PI
```

Fixed-width methods are big-endian unless you pass `true` for
`littleEndian`, exactly like `DataView`, and 64-bit values are `bigint`.
For variable-length integers, pick the method by the range you need:

| Method | Returns | Use when |
| --- | --- | --- |
| `readVarUint32` | low 32 bits | Protobuf and Thrift 32-bit fields, including sign-extended negatives |
| `readVarUint` / `readVarInt` | exact safe integer, or throws | lengths, counts, ids |
| `readBigVarUint` / `readBigVarInt` | 64-bit `bigint` | full 64-bit fields |
| `readZigZag32` / `readBigZigZag` | signed value | zig-zag fields |
| `readQuicVarint` / `readBigQuicVarint` | value up to 2^62 − 1 | QUIC and HTTP/3 |

The number-returning methods never allocate a `bigint`, so prefer them on hot
paths. Every LEB128 decoder rejects encodings longer than ten bytes or wider
than 64 bits.

A format with its own error type subclasses `ByteReader` and overrides the
protected `error(message, offset)` method; the Protobuf and Thrift codecs do
exactly that, so truncation surfaces as a `ProtobufError` or `ThriftError`.

`BitReader` and `BitWriter` sit on top of a reader or writer and pack values
of any width up to 64 bits, least-significant bit first, as Parquet's
RLE/bit-packing hybrid and DEFLATE do.

## Checksums

```ts no_run
import { crc32, crc32c, fnv1a64 } from 'fino:bytes/checksum';

let crc = 0;
for await (const chunk of file) crc = crc32(chunk, crc);
const key = fnv1a64('model:v1');
```

Each function accepts the previous result, so streaming is just chaining.
CRC-32 matches zlib, ZIP, gzip, and PNG; CRC-32C matches iSCSI, ext4, and
Snappy framing. FNV-1a gives cheap deterministic keys. None of them protect
against deliberate tampering — use `crypto.subtle.digest` or HMAC for that.

## Random-access sources

A `RandomAccessSource` is the smallest contract for reading a byte range out
of something too large, or too remote, to load: `size()` plus
`read(offset, length)`, with `close()` and `Symbol.asyncDispose`. A read is
short only at end of input, invalid ranges throw `RangeError` before any I/O,
and every call accepts an `AbortSignal`.

```ts no_run
import { DiskFileSystem } from 'fino:file';
import { httpSource, openFileSource, readRanges } from 'fino:bytes/random-access';
import { ParquetFile } from 'fino:data/parquet';

await using local = await openFileSource(new DiskFileSystem(), 'events.parquet');
await using remote = httpSource('https://example.com/events.parquet');

const [head, tail] = await readRanges(local, [
  { offset: 0, length: 4 },
  { offset: (await local.size()) - 8, length: 8 },
]);

await using file = await ParquetFile.open(remote);
const fares = await file.read({ columns: ['fare'] });
```

Adapters cover in-memory bytes (`bytesSource`), any positional file handle
(`fileHandleSource`, `openFileSource` — including memory and simulated
filesystems), HTTP range requests (`httpSource`), and S3-compatible objects
(`S3Client.openSource` in `fino:storage`). `readRanges` coalesces nearby ranges
into fewer reads, and `trackReads` counts what a reader actually fetched.
`ParquetFile` and `ArrowFile` read the footer first and then only the column
chunks or record batches you ask for.

## What is out of scope

These modules handle bytes, not schemas. Message formats live in their own
modules (`fino:format/protobuf`, `fino:data/parquet`, and so on), cryptographic
hashing lives in `crypto.subtle` and `fino:security`, and alphabets beyond RFC
4648 — base32, base58, and the like — are not provided.
