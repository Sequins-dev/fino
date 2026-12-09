/**
 * Tests for fino:archive — zip, tar, tar.gz create/read/mutate/extract.
 */
import { describe, it, before, after } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import {
  Archive,
  createArchive,
  extractArchive,
  listArchive,
  openArchive,
  readArchiveStream,
  writeArchiveStream,
  type ArchiveFormat,
  type ArchiveStreamEntryInput,
} from 'fino:archive';
import { MemoryFileSystem } from 'fino:file/memory';
import { compress } from 'fino:compress';
const encodeUtf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const decodeUtf8 = (b: Uint8Array): string => new TextDecoder().decode(b);
const TEST_DIR = '/tmp/fino-archive-test-' + Math.floor(Math.random() * 1e6);
async function exists(fs: DiskFileSystem, path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (_) {
    return false;
  }
}
async function removeTree(fs: DiskFileSystem, path: string): Promise<void> {
  if (!(await exists(fs, path))) return;
  const entry = await fs.entry(path);
  if (entry.isDirectory()) {
    const dir = await fs.dir(path);
    for (const child of await dir.entries()) {
      await removeTree(fs, child.path.toString());
    }
    await fs.rmdir(path);
    return;
  }
  await fs.unlink(path);
}
async function readBytes(fs: DiskFileSystem, path: string): Promise<Uint8Array> {
  const file = await fs.open(path, 'r');
  try {
    return await file.bytes();
  } finally {
    await file.close();
  }
}
async function readText(fs: DiskFileSystem, path: string): Promise<string> {
  return decodeUtf8(await fs.readFile(path));
}
function findSignature(bytes: Uint8Array, signature: number): number {
  for (let i = 0; i + 4 <= bytes.byteLength; i++) {
    if (
      bytes[i] === (signature & 255) &&
      bytes[i + 1] === ((signature >>> 8) & 255) &&
      bytes[i + 2] === ((signature >>> 16) & 255) &&
      bytes[i + 3] === ((signature >>> 24) & 255)
    )
      return i;
  }
  return -1;
}
function makeTarHeader(name: string, size: number, typeflag: number = 48): Uint8Array {
  const hdr = new Uint8Array(512);
  hdr.set(encodeUtf8(name.slice(0, 99)), 0);
  hdr.set(encodeUtf8('0000644\0'), 100);
  hdr.set(encodeUtf8(size.toString(8).padStart(11, '0') + '\0'), 124);
  hdr.set(encodeUtf8('00000000000\0'), 136);
  hdr[156] = typeflag;
  hdr.fill(32, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i]!;
  hdr.set(encodeUtf8(sum.toString(8).padStart(6, '0') + '\0 '), 148);
  return hdr;
}
function refreshTarChecksum(header: Uint8Array): void {
  header.fill(32, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  header.set(encodeUtf8(sum.toString(8).padStart(6, '0') + '\0 '), 148);
}
function crc32(bytes: Uint8Array): number {
  let crc = 4294967295;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 3988292384 : 0);
    }
  }
  return (crc ^ 4294967295) >>> 0;
}
function pushU16(out: number[], value: number): void {
  out.push(value & 255, (value >>> 8) & 255);
}
function pushU32(out: number[], value: number): void {
  out.push(value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255);
}
function pushBytes(out: number[], bytes: Uint8Array): void {
  for (const byte of bytes) out.push(byte);
}
function makeStoredZip(
  entries: Array<{
    name: string;
    data?: Uint8Array;
    directory?: boolean;
    mode?: number;
  }>,
): Uint8Array {
  const out: number[] = [];
  const central: number[] = [];
  for (const entry of entries) {
    const name = entry.directory && !entry.name.endsWith('/') ? entry.name + '/' : entry.name;
    const nameBytes = encodeUtf8(name);
    const data = entry.directory ? new Uint8Array() : (entry.data ?? new Uint8Array());
    const crc = crc32(data);
    const offset = out.length;
    const mode = entry.mode ?? (entry.directory ? 493 : 420);
    const externalAttrs = ((entry.directory ? 16384 : 32768) | mode) << 16;
    pushU32(out, 67324752);
    pushU16(out, 20);
    pushU16(out, 0);
    pushU16(out, 0);
    pushU16(out, 0);
    pushU16(out, 0);
    pushU32(out, crc);
    pushU32(out, data.byteLength);
    pushU32(out, data.byteLength);
    pushU16(out, nameBytes.byteLength);
    pushU16(out, 0);
    pushBytes(out, nameBytes);
    pushBytes(out, data);
    pushU32(central, 33639248);
    pushU16(central, 798);
    pushU16(central, 20);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU32(central, crc);
    pushU32(central, data.byteLength);
    pushU32(central, data.byteLength);
    pushU16(central, nameBytes.byteLength);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU32(central, externalAttrs);
    pushU32(central, offset);
    pushBytes(central, nameBytes);
  }
  const centralOffset = out.length;
  pushBytes(out, Uint8Array.from(central));
  pushU32(out, 101010256);
  pushU16(out, 0);
  pushU16(out, 0);
  pushU16(out, entries.length);
  pushU16(out, entries.length);
  pushU32(out, central.length);
  pushU32(out, centralOffset);
  pushU16(out, 0);
  return Uint8Array.from(out);
}
describe('fino:archive', () => {
  let fs: DiskFileSystem;
  before(async () => {
    fs = new DiskFileSystem();
    await fs.mkdir(TEST_DIR);
  });
  after(async () => {
    await removeTree(fs, TEST_DIR);
  });
  it('creates, lists, reads, and extracts zip archives', async (t) => {
    const archivePath = TEST_DIR + '/sample.zip';
    const outputDir = TEST_DIR + '/zip-out';
    const archive = await createArchive(archivePath);
    await archive.write('hello.txt', 'hello zip');
    await archive.write('nested/data.bin', new Uint8Array([1, 2, 3, 4]));
    await archive.save();
    await archive.close();
    const entries = await listArchive(archivePath);
    t.equal(entries.length, 2, 'lists two entries');
    t.equal(entries[0]?.name, 'hello.txt', 'first entry name');
    t.equal(entries[1]?.name, 'nested/data.bin', 'second entry name');
    const opened = await openArchive(archivePath);
    t.equal(await opened.readText('hello.txt'), 'hello zip', 'reads text entry');
    const bytes = await opened.read('nested/data.bin');
    t.equal(bytes.byteLength, 4, 'reads binary entry');
    t.equal(bytes[3], 4, 'binary content preserved');
    await opened.close();
    await extractArchive(archivePath, outputDir);
    t.equal(await readText(fs, outputDir + '/hello.txt'), 'hello zip', 'extracts text file');
    const nested = await fs.open(outputDir + '/nested/data.bin', 'r');
    const nestedBytes = await nested.bytes();
    await nested.close();
    t.equal(nestedBytes[0], 1, 'extracts binary file');
    t.equal(nestedBytes[3], 4, 'extracts full binary payload');
  });
  it('buffers zip mutations until save and persists on close', async (t) => {
    const archivePath = TEST_DIR + '/mutate.zip';
    const created = await createArchive(archivePath);
    await created.write('alpha.txt', 'alpha');
    await created.close();
    const archive = await openArchive(archivePath);
    await archive.write('alpha.txt', 'beta');
    await archive.write('new.txt', 'new value');
    await archive.remove('missing.txt');
    const beforeSave = await openArchive(archivePath);
    t.equal(await beforeSave.readText('alpha.txt'), 'alpha', 'disk content unchanged before save');
    await beforeSave.close();
    await archive.save();
    await archive.close();
    const reopened = await openArchive(archivePath);
    t.equal(await reopened.readText('alpha.txt'), 'beta', 'save persists overwrite');
    t.equal(await reopened.readText('new.txt'), 'new value', 'save persists new entry');
    await reopened.remove('new.txt');
    await reopened.close();
    const afterClose = await openArchive(archivePath);
    const names = (await afterClose.entries()).map((entry) => entry.name);
    t.equal(names.length, 1, 'dirty close persisted removal');
    t.equal(names[0], 'alpha.txt', 'remaining entry after dirty close');
    await afterClose.close();
  });
  it('creates, reads, and extracts tar archives', async (t) => {
    const archivePath = TEST_DIR + '/sample.tar';
    const outputDir = TEST_DIR + '/tar-out';
    const archive = await createArchive(archivePath);
    await archive.write('docs/readme.txt', 'hello tar');
    await archive.close();
    const entries = await listArchive(archivePath);
    t.equal(entries.length, 1, 'tar lists one entry');
    t.equal(entries[0]?.name, 'docs/readme.txt', 'tar entry name');
    const opened = await openArchive(archivePath);
    t.equal(await opened.readText('docs/readme.txt'), 'hello tar', 'tar readText');
    await opened.close();
    await extractArchive(archivePath, outputDir);
    t.equal(await readText(fs, outputDir + '/docs/readme.txt'), 'hello tar', 'tar extract');
  });
  it('creates, reads, mutates, and extracts tar.gz archives', async (t) => {
    const archivePath = TEST_DIR + '/sample.tgz';
    const outputDir = TEST_DIR + '/tgz-out';
    const archive = await createArchive(archivePath);
    await archive.write('a.txt', 'one');
    await archive.write('b/c.txt', 'two');
    await archive.close();
    const opened = await openArchive(archivePath);
    t.equal(await opened.readText('a.txt'), 'one', 'tar.gz reads entry');
    await opened.rename('a.txt', 'renamed.txt');
    await opened.remove('b/c.txt');
    await opened.write('added.txt', encodeUtf8('three'));
    await opened.close();
    const reopened = await openArchive(archivePath);
    const names = (await reopened.entries()).map((entry) => entry.name);
    t.equal(names.length, 2, 'tar.gz has two entries after mutation');
    t.equal(names[0], 'added.txt', 'first mutated tar.gz entry');
    t.equal(names[1], 'renamed.txt', 'second mutated tar.gz entry');
    t.equal(await reopened.readText('renamed.txt'), 'one', 'renamed entry preserved');
    await reopened.close();
    await extractArchive(archivePath, outputDir);
    t.equal(await readText(fs, outputDir + '/renamed.txt'), 'one', 'tar.gz extract renamed file');
    t.equal(await readText(fs, outputDir + '/added.txt'), 'three', 'tar.gz extract added file');
  });
  // ---------------------------------------------------------------------------
  // Security regression tests (A1, A2, A3 fixes)
  // ---------------------------------------------------------------------------
  it('A1: tar extraction silently skips symlink/hardlink entries (typeflag 1 and 2)', async (t) => {
    // Craft a raw tar archive with a symlink entry (typeflag=50='2') followed by
    // a normal file entry. The symlink entry must be skipped; the file must extract.
    const enc = new TextEncoder();
    function tarHeader(name: string, size: number, typeflag: number): Uint8Array {
      const hdr = new Uint8Array(512);
      const nameBytes = enc.encode(name.slice(0, 99));
      hdr.set(nameBytes, 0);
      // mode
      const modeStr = '0000644\0';
      hdr.set(enc.encode(modeStr), 100);
      // size (octal)
      const sizeOctal = size.toString(8).padStart(11, '0') + '\0';
      hdr.set(enc.encode(sizeOctal), 124);
      // mtime
      const mtimeOctal = '00000000000\0';
      hdr.set(enc.encode(mtimeOctal), 136);
      // typeflag
      hdr[156] = typeflag;
      // checksum placeholder
      hdr.fill(32, 148, 156);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += hdr[i]!;
      const chk = sum.toString(8).padStart(6, '0') + '\0 ';
      hdr.set(enc.encode(chk), 148);
      return hdr;
    }
    const fileContent = enc.encode('safe file content');
    const fileSize = fileContent.length;
    const filePadded = Math.ceil(fileSize / 512) * 512;
    // Entry 1: symlink (typeflag=50='2'), size 0
    const symlinkHdr = tarHeader('link-target.txt', 0, 50);
    // Entry 2: hardlink (typeflag=49='1'), size 0
    const hardlinkHdr = tarHeader('hardlink-target.txt', 0, 49);
    // Entry 3: regular file (typeflag=48='0')
    const fileHdr = tarHeader('safe.txt', fileSize, 48);
    const filePaddedBytes = new Uint8Array(filePadded);
    filePaddedBytes.set(fileContent);
    // Terminal: two zero blocks
    const terminal = new Uint8Array(1024);
    const totalLen = 512 + 512 + 512 + filePadded + 1024;
    const tarBytes = new Uint8Array(totalLen);
    let off = 0;
    tarBytes.set(symlinkHdr, off);
    off += 512;
    tarBytes.set(hardlinkHdr, off);
    off += 512;
    tarBytes.set(fileHdr, off);
    off += 512;
    tarBytes.set(filePaddedBytes, off);
    off += filePadded;
    tarBytes.set(terminal, off);
    const archivePath = TEST_DIR + '/symlink-tar.tar';
    const outputDir = TEST_DIR + '/symlink-tar-out';
    await fs.mkdir(outputDir);
    await fs.writeFile(archivePath, tarBytes);
    await extractArchive(archivePath, outputDir);
    // The safe file should be extracted
    t.equal(
      await readText(fs, outputDir + '/safe.txt'),
      'safe file content',
      'regular file extracted',
    );
    // The symlink entry must NOT have created a file
    let symlinkFileExists = false;
    try {
      await fs.stat(outputDir + '/link-target.txt');
      symlinkFileExists = true;
    } catch (_) {}
    t.ok(!symlinkFileExists, 'symlink entry was skipped — no file created');
    let hardlinkFileExists = false;
    try {
      await fs.stat(outputDir + '/hardlink-target.txt');
      hardlinkFileExists = true;
    } catch (_) {}
    t.ok(!hardlinkFileExists, 'hardlink entry was skipped — no file created');
  });
  it('A2: tar extraction throws when an entry exceeds MAX_DECOMPRESSED_BYTES', async (t) => {
    // Craft a tar header claiming a file of 600 MiB (> 512 MiB limit).
    // parseTar checks size before slicing so this throws without OOM.
    const enc = new TextEncoder();
    const hdr = new Uint8Array(512);
    const nameBytes = enc.encode('huge.bin');
    hdr.set(nameBytes, 0);
    hdr.set(enc.encode('0000644\0'), 100);
    // 600 MiB in octal
    const hugeSizeOctal = (600 * 1024 * 1024).toString(8).padStart(11, '0') + '\0';
    hdr.set(enc.encode(hugeSizeOctal), 124);
    hdr.set(enc.encode('00000000000\0'), 136);
    hdr[156] = 48;
    hdr.fill(32, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    hdr.set(enc.encode(sum.toString(8).padStart(6, '0') + '\0 '), 148);
    // The archive consists of just this header (the data block would be huge,
    // but parseTar checks size before reading data, so we can omit the data blocks
    // and just add the terminal blocks).
    const terminal = new Uint8Array(1024);
    const tarBytes = new Uint8Array(512 + 1024);
    tarBytes.set(hdr, 0);
    tarBytes.set(terminal, 512);
    const archivePath = TEST_DIR + '/huge-tar.tar';
    const outputDir = TEST_DIR + '/huge-tar-out';
    await fs.mkdir(outputDir);
    await fs.writeFile(archivePath, tarBytes);
    await t.rejects(
      () => extractArchive(archivePath, outputDir),
      /limit|exceeding|512|bytes/i,
      'extract throws for entries exceeding the decompressed-size limit',
    );
  });
  it('A3: extract() unlinks pre-placed symlinks before writing', async (t) => {
    const archivePath = TEST_DIR + '/overwrite.zip';
    const outputDir = TEST_DIR + '/overwrite-out';
    await fs.mkdir(outputDir);
    // Archive contains a single file 'data.txt' with known content.
    const archive = await createArchive(archivePath);
    await archive.write('data.txt', 'real content from archive');
    await archive.close();
    // Place a symlink at the expected output path pointing to a different file.
    const victim = TEST_DIR + '/victim.txt';
    await fs.writeFile(victim, encodeUtf8('original victim'));
    await fs.symlink(victim, outputDir + '/data.txt');
    await extractArchive(archivePath, outputDir);
    // The symlink should have been replaced with the real file.
    const content = await readText(fs, outputDir + '/data.txt');
    t.equal(content, 'real content from archive', 'archive content written to output path');
    // Victim file must not have been overwritten.
    const victimContent = await readText(fs, victim);
    t.equal(
      victimContent,
      'original victim',
      'victim file was NOT modified (symlink was unlinked)',
    );
  });
  it('refuses to write through a symlinked directory inside the destination', async (t) => {
    const archivePath = TEST_DIR + '/dir-link.zip';
    const outputDir = TEST_DIR + '/dir-link-out';
    const outside = TEST_DIR + '/dir-link-outside';
    await fs.mkdir(outputDir);
    await fs.mkdir(outside);
    const archive = await createArchive(archivePath);
    await archive.write('sub/escaped.txt', 'written through a link');
    await archive.close();
    await fs.symlink(outside, outputDir + '/sub');
    await t.rejects(
      () => extractArchive(archivePath, outputDir),
      /symbolic link or not a directory/,
      'a symlinked parent directory is rejected',
    );
    t.equal(await exists(fs, outside + '/escaped.txt'), false, 'nothing was written outside');
  });
  it('refuses symlinks at any depth and for directory entries', async (t) => {
    const archivePath = TEST_DIR + '/deep-link.tar';
    const outputDir = TEST_DIR + '/deep-link-out';
    const outside = TEST_DIR + '/deep-link-outside';
    await fs.mkdir(outputDir);
    await fs.mkdir(outputDir + '/a');
    await fs.mkdir(outside);
    const archive = await createArchive(archivePath);
    await archive.write('a/b/c/', new Uint8Array(), { kind: 'directory' });
    await archive.close();
    await fs.symlink(outside, outputDir + '/a/b');
    await t.rejects(
      () => extractArchive(archivePath, outputDir),
      /symbolic link or not a directory/,
      'a nested symlinked directory is rejected for directory entries',
    );
    t.equal(await exists(fs, outside + '/c'), false, 'no directory was created outside');
  });
  it('rejects an output path whose parent is a regular file', async (t) => {
    const archivePath = TEST_DIR + '/file-parent.zip';
    const outputDir = TEST_DIR + '/file-parent-out';
    await fs.mkdir(outputDir);
    await fs.writeFile(outputDir + '/plain', encodeUtf8('not a directory'));
    const archive = await createArchive(archivePath);
    await archive.write('plain/child.txt', 'x');
    await archive.close();
    await t.rejects(
      () => extractArchive(archivePath, outputDir),
      /symbolic link or not a directory/,
      'a regular file cannot be used as a directory',
    );
  });
  it('rejects traversal entries during extract', async (t) => {
    const archivePath = TEST_DIR + '/unsafe.zip';
    const outputDir = TEST_DIR + '/unsafe-out';
    // Writers refuse '..', so build the hostile archive byte by byte.
    await fs.writeFile(
      archivePath,
      makeStoredZip([{ name: '../escape.txt', data: encodeUtf8('nope') }]),
    );
    await t.rejects(
      () => extractArchive(archivePath, outputDir),
      /unsafe archive path|traversal|absolute/i,
      'extract blocks traversal paths',
    );
  });
  it('rejects malformed zip central/local records and unsupported markers', async (t) => {
    const archivePath = TEST_DIR + '/corpus.zip';
    const archive = await createArchive(archivePath);
    await archive.write('file.txt', 'zip corpus', { compression: 'store' });
    await archive.close();
    const original = await readBytes(fs, archivePath);
    const central = findSignature(original, 33639248);
    const eocd = findSignature(original, 101010256);
    t.ok(central >= 0 && eocd >= 0, 'fixture zip contains central directory and EOCD');
    const truncatedCentral = original.slice(0, central + 12);
    await fs.writeFile(TEST_DIR + '/truncated-central.zip', truncatedCentral);
    await t.rejects(
      () => listArchive(TEST_DIR + '/truncated-central.zip'),
      /Invalid zip archive|truncated/i,
      'truncated central record is rejected',
    );
    const badCentralOffset = original.slice();
    new DataView(badCentralOffset.buffer).setUint32(eocd + 16, original.byteLength + 100, true);
    await fs.writeFile(TEST_DIR + '/bad-central-offset.zip', badCentralOffset);
    await t.rejects(
      () => listArchive(TEST_DIR + '/bad-central-offset.zip'),
      /Invalid zip archive|central/i,
      'bad central directory offset is rejected',
    );
    const badLocalOffset = original.slice();
    new DataView(badLocalOffset.buffer).setUint32(central + 42, original.byteLength + 100, true);
    await fs.writeFile(TEST_DIR + '/bad-local-offset.zip', badLocalOffset);
    await t.rejects(
      () => listArchive(TEST_DIR + '/bad-local-offset.zip'),
      /Invalid zip archive|local/i,
      'bad local header offset is rejected',
    );
    const dataDescriptor = original.slice();
    new DataView(dataDescriptor.buffer).setUint16(central + 8, 8, true);
    await fs.writeFile(TEST_DIR + '/data-descriptor.zip', dataDescriptor);
    await t.rejects(
      () => listArchive(TEST_DIR + '/data-descriptor.zip'),
      /local header mismatch/i,
      'a data-descriptor flag only in the central directory is inconsistent',
    );
    const zip64Marker = original.slice();
    new DataView(zip64Marker.buffer).setUint32(central + 24, 4294967295, true);
    await fs.writeFile(TEST_DIR + '/zip64-marker.zip', zip64Marker);
    await t.rejects(
      () => listArchive(TEST_DIR + '/zip64-marker.zip'),
      /ZIP64/i,
      'ZIP64 size marker is rejected',
    );
  });
  it('rejects zip local headers that disagree with the central directory', async (t) => {
    const original = makeStoredZip([
      {
        name: 'file.txt',
        data: encodeUtf8('zip local header'),
      },
    ]);
    const local = findSignature(original, 67324752);
    t.ok(local >= 0, 'fixture zip contains a local file header');
    async function rejectMutatedLocal(
      name: string,
      mutate: (bytes: Uint8Array, view: DataView) => void,
    ): Promise<void> {
      const bytes = original.slice();
      mutate(bytes, new DataView(bytes.buffer));
      const archivePath = `${TEST_DIR}/${name}.zip`;
      await fs.writeFile(archivePath, bytes);
      await t.rejects(
        () => listArchive(archivePath),
        /Invalid zip archive|data descriptor/i,
        `${name} mismatch is rejected`,
      );
    }
    await rejectMutatedLocal('local-flags', (_bytes, view) => view.setUint16(local + 6, 8, true));
    await rejectMutatedLocal('local-method', (_bytes, view) => view.setUint16(local + 8, 8, true));
    await rejectMutatedLocal('local-crc', (_bytes, view) =>
      view.setUint32(local + 14, 305419896, true),
    );
    await rejectMutatedLocal('local-compressed-size', (_bytes, view) =>
      view.setUint32(local + 18, 1, true),
    );
    await rejectMutatedLocal('local-uncompressed-size', (_bytes, view) =>
      view.setUint32(local + 22, 1, true),
    );
    await rejectMutatedLocal('local-filename', (bytes) => {
      bytes[local + 30] = 'x'.charCodeAt(0);
    });
  });
  it('rejects unsafe stored zip entry sizes while reading', async (t) => {
    const payload = encodeUtf8('tiny');
    const original = makeStoredZip([
      {
        name: 'file.txt',
        data: payload,
      },
    ]);
    const local = findSignature(original, 67324752);
    const central = findSignature(original, 33639248);
    t.ok(local >= 0 && central >= 0, 'fixture zip contains local and central records');
    const hugeSize = 600 * 1024 * 1024;
    const huge = original.slice();
    let view = new DataView(huge.buffer);
    view.setUint32(local + 22, hugeSize, true);
    view.setUint32(central + 24, hugeSize, true);
    await fs.writeFile(TEST_DIR + '/stored-huge-size.zip', huge);
    const hugeArchive = await openArchive(TEST_DIR + '/stored-huge-size.zip');
    await t.rejects(
      () => hugeArchive.read('file.txt'),
      /limit|exceeding|512|bytes/i,
      'stored entries reject declared sizes above the decompressed-size limit',
    );
    await hugeArchive.close();
    const mismatched = original.slice();
    view = new DataView(mismatched.buffer);
    view.setUint32(local + 22, payload.byteLength + 1, true);
    view.setUint32(central + 24, payload.byteLength + 1, true);
    await fs.writeFile(TEST_DIR + '/stored-size-mismatch.zip', mismatched);
    const mismatchedArchive = await openArchive(TEST_DIR + '/stored-size-mismatch.zip');
    await t.rejects(
      () => mismatchedArchive.read('file.txt'),
      /size mismatch|Invalid zip archive/i,
      'stored entries require compressed and uncompressed sizes to match',
    );
    await mismatchedArchive.close();
  });
  it('bounds deflated zip entries by their declared and maximum decoded sizes', async (t) => {
    const archivePath = TEST_DIR + '/deflated-limits.zip';
    const archive = await createArchive(archivePath);
    await archive.write('file.txt', 'compressible '.repeat(100));
    await archive.close();
    const original = await readBytes(fs, archivePath);
    const local = findSignature(original, 67324752);
    const central = findSignature(original, 33639248);
    t.ok(local >= 0 && central >= 0, 'fixture zip contains local and central records');
    const originalSize = new DataView(original.buffer).getUint32(local + 22, true);
    const huge = original.slice();
    let view = new DataView(huge.buffer);
    const hugeSize = 600 * 1024 * 1024;
    view.setUint32(local + 22, hugeSize, true);
    view.setUint32(central + 24, hugeSize, true);
    await fs.writeFile(TEST_DIR + '/deflated-huge-size.zip', huge);
    const hugeArchive = await openArchive(TEST_DIR + '/deflated-huge-size.zip');
    await t.rejects(
      () => hugeArchive.read('file.txt'),
      /limit|exceeding|512|bytes/i,
      'declared size over the cap is rejected before decompression',
    );
    await hugeArchive.close();
    const mismatched = original.slice();
    view = new DataView(mismatched.buffer);
    view.setUint32(local + 22, originalSize - 1, true);
    view.setUint32(central + 24, originalSize - 1, true);
    await fs.writeFile(TEST_DIR + '/deflated-size-mismatch.zip', mismatched);
    const mismatchedArchive = await openArchive(TEST_DIR + '/deflated-size-mismatch.zip');
    await t.rejects(
      () => mismatchedArchive.read('file.txt'),
      /size mismatch|Invalid zip archive/i,
      "deflate output cannot grow past the entry's declared size",
    );
    await mismatchedArchive.close();
  });
  it('validates zip CRC while reading and extracting', async (t) => {
    const archivePath = TEST_DIR + '/crc.zip';
    const archive = await createArchive(archivePath);
    await archive.write('file.txt', 'crc corpus', { compression: 'store' });
    await archive.close();
    const corrupted = await readBytes(fs, archivePath);
    const local = findSignature(corrupted, 67324752);
    const view = new DataView(corrupted.buffer);
    const localNameLength = view.getUint16(local + 26, true);
    const localExtraLength = view.getUint16(local + 28, true);
    corrupted[local + 30 + localNameLength + localExtraLength] ^= 255;
    await fs.writeFile(TEST_DIR + '/crc-bad.zip', corrupted);
    const opened = await openArchive(TEST_DIR + '/crc-bad.zip');
    await t.rejects(() => opened.read('file.txt'), /CRC mismatch/i, 'read rejects CRC mismatch');
    await opened.close();
    await t.rejects(
      () => extractArchive(TEST_DIR + '/crc-bad.zip', TEST_DIR + '/crc-out'),
      /CRC mismatch/i,
      'extract rejects CRC mismatch',
    );
  });
  it('rejects bad tar checksums, truncation, and sparse entries', async (t) => {
    const payload = encodeUtf8('hello');
    const padded = new Uint8Array(512);
    padded.set(payload);
    const valid = new Uint8Array(512 + 512 + 1024);
    valid.set(makeTarHeader('ok.txt', payload.byteLength), 0);
    valid.set(padded, 512);
    await fs.writeFile(TEST_DIR + '/valid-corpus.tar', valid);
    t.equal(
      (await listArchive(TEST_DIR + '/valid-corpus.tar'))[0]?.name,
      'ok.txt',
      'valid tar fixture parses',
    );
    const badChecksum = valid.slice();
    badChecksum[0] = 'X'.charCodeAt(0);
    await fs.writeFile(TEST_DIR + '/bad-checksum.tar', badChecksum);
    await t.rejects(
      () => listArchive(TEST_DIR + '/bad-checksum.tar'),
      /checksum/i,
      'bad tar checksum is rejected',
    );
    const truncated = new Uint8Array(512);
    truncated.set(makeTarHeader('truncated.txt', 64), 0);
    await fs.writeFile(TEST_DIR + '/truncated-data.tar', truncated);
    await t.rejects(
      () => listArchive(TEST_DIR + '/truncated-data.tar'),
      /truncated/i,
      'truncated tar payload is rejected',
    );
    const sparse = new Uint8Array(512 + 1024);
    sparse.set(makeTarHeader('sparse.bin', 0, 83), 0);
    await fs.writeFile(`${TEST_DIR}/sparse.tar`, sparse);
    await t.rejects(
      () => listArchive(`${TEST_DIR}/sparse.tar`),
      /Unsupported tar archive: sparse entry 'sparse.bin'/,
      'GNU sparse entries are rejected',
    );
  });
  it('rejects tar numeric fields containing non-octal characters', async (t) => {
    const payload = encodeUtf8('x');
    const padded = new Uint8Array(512);
    padded.set(payload);
    for (const [field, offset, value] of [
      ['mode', 100, '0000648\0'],
      ['size', 124, '0000000001x'],
      ['mtime', 136, '0000000001z'],
    ] as Array<[string, number, string]>) {
      const archive = new Uint8Array(512 + 512 + 1024);
      const header = makeTarHeader(`${field}.txt`, payload.byteLength);
      header.set(encodeUtf8(value), offset);
      refreshTarChecksum(header);
      archive.set(header, 0);
      archive.set(padded, 512);
      const archivePath = `${TEST_DIR}/invalid-tar-${field}.tar`;
      await fs.writeFile(archivePath, archive);
      await t.rejects(
        () => listArchive(archivePath),
        /octal/i,
        `${field} field with non-octal characters is rejected`,
      );
    }
  });
  it('enforces explicit extraction entry and total-byte limits', async (t) => {
    const archivePath = TEST_DIR + '/limits.zip';
    const archive = await createArchive(archivePath);
    await archive.write('a.txt', 'aa', { compression: 'store' });
    await archive.write('b.txt', 'bb', { compression: 'store' });
    await archive.close();
    await t.rejects(
      () => extractArchive(archivePath, TEST_DIR + '/limit-entries', { maxEntries: 1 }),
      /entry limit/i,
      'maxEntries rejects low explicit limit',
    );
    await t.rejects(
      () => extractArchive(archivePath, TEST_DIR + '/limit-bytes', { maxTotalBytes: 3 }),
      /byte limit/i,
      'maxTotalBytes rejects low explicit limit',
    );
    const result = await extractArchive(archivePath, TEST_DIR + '/limits-ok', {
      maxEntries: 2,
      maxTotalBytes: 4,
    });
    t.equal(result.entries, 2, 'limits allow exact-size extraction');
    t.equal(
      await readText(fs, TEST_DIR + '/limits-ok/a.txt'),
      'aa',
      'first limited file extracted',
    );
    t.equal(
      await readText(fs, TEST_DIR + '/limits-ok/b.txt'),
      'bb',
      'second limited file extracted',
    );
  });
  it('reads compatibility-style ZIP and TAR fixtures with directory entries and metadata', async (t) => {
    const zipPath = TEST_DIR + '/compat.zip';
    const zipOut = TEST_DIR + '/compat-zip-out';
    await fs.writeFile(
      zipPath,
      makeStoredZip([
        {
          name: 'docs/',
          directory: true,
          mode: 493,
        },
        {
          name: 'docs/readme.txt',
          data: encodeUtf8('zip compat\n'),
          mode: 420,
        },
      ]),
    );
    const zipEntries = await listArchive(zipPath);
    t.equal(zipEntries.length, 2, 'zip fixture lists directory and file entries');
    t.equal(zipEntries[0]?.name, 'docs', 'zip directory entry is preserved');
    t.equal(zipEntries[0]?.kind, 'directory', 'zip directory kind is detected');
    t.equal(zipEntries[1]?.name, 'docs/readme.txt', 'zip file entry is preserved');
    await extractArchive(zipPath, zipOut);
    t.equal(
      await readText(fs, zipOut + '/docs/readme.txt'),
      'zip compat\n',
      'zip fixture extracts file under directory',
    );
    const tarPath = TEST_DIR + '/compat.tar';
    const payload = encodeUtf8('tar compat\n');
    const padded = new Uint8Array(Math.ceil(payload.byteLength / 512) * 512);
    padded.set(payload);
    const tarBytes = new Uint8Array(512 + 512 + padded.byteLength + 1024);
    tarBytes.set(makeTarHeader('docs/', 0, 53), 0);
    tarBytes.set(makeTarHeader('docs/readme.txt', payload.byteLength, 48), 512);
    tarBytes.set(padded, 1024);
    await fs.writeFile(tarPath, tarBytes);
    const tarEntries = await listArchive(tarPath);
    t.equal(tarEntries.length, 2, 'tar fixture lists directory and file entries');
    t.equal(tarEntries[0]?.kind, 'directory', 'tar directory kind is detected');
    t.equal(tarEntries[1]?.name, 'docs/readme.txt', 'tar file entry is preserved');
    await extractArchive(tarPath, TEST_DIR + '/compat-tar-out');
    t.equal(
      await readText(fs, TEST_DIR + '/compat-tar-out/docs/readme.txt'),
      'tar compat\n',
      'tar fixture extracts file under directory',
    );
  });
});

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    parts.push(chunk.slice());
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function* split(bytes: Uint8Array, size: number): Generator<Uint8Array> {
  for (let i = 0; i < bytes.byteLength; i += size) yield bytes.subarray(i, i + size);
}

const FORMATS: ArchiveFormat[] = ['zip', 'tar', 'tar.gz'];
const MTIME = new Date('2024-05-06T07:08:10Z');

function sampleEntries(): ArchiveStreamEntryInput[] {
  const big = new Uint8Array(70_000);
  for (let i = 0; i < big.byteLength; i++) big[i] = (i * 31) & 255;
  return [
    { name: 'docs', kind: 'directory', mtime: MTIME },
    { name: 'docs/readme.md', data: '# hello\n', mtime: MTIME, mode: 0o600 },
    { name: 'data/big.bin', data: split(big, 4096), size: big.byteLength, mtime: MTIME },
    { name: 'empty.txt', data: new Uint8Array(0), mtime: MTIME },
  ];
}

describe('fino:archive injectable filesystem', () => {
  it('creates, opens, and extracts archives entirely inside a MemoryFileSystem', async (t) => {
    const memory = new MemoryFileSystem();
    const disk = new DiskFileSystem();
    const path = `/fino-archive-memory-${Math.floor(Math.random() * 1e9)}.tar.gz`;
    const archive = await Archive.create(path, { fs: memory });
    await archive.write('a/b.txt', 'memory only');
    await archive.close();
    t.ok((await memory.lstat(path)).isFile(), 'archive written to the injected fs');
    t.equal(await exists(disk, path), false, 'nothing written to the host disk');

    const opened = await Archive.open(path, { fs: memory, readOnly: true });
    t.equal(decodeUtf8(await opened.read('a/b.txt')), 'memory only', 'reads back from memory');
    const result = await opened.extract('/out');
    await opened.close();
    t.equal(result.entries, 1, 'one file extracted');
    t.equal(decodeUtf8(await memory.readFile('/out/a/b.txt')), 'memory only', 'extracted file');
    t.equal(await exists(disk, '/out/a/b.txt'), false, 'extraction stayed in memory');
  });

  it('extracts a disk archive into a different filesystem via extract({ fs })', async (t) => {
    const disk = new DiskFileSystem();
    await disk.mkdir(TEST_DIR).catch(() => {});
    const path = `${TEST_DIR}-cross.zip`;
    const archive = await createArchive(path);
    await archive.write('x/y.txt', 'cross');
    await archive.close();
    try {
      const memory = new MemoryFileSystem();
      const opened = await openArchive(path, { readOnly: true });
      await opened.extract('/dest', { fs: memory });
      await opened.close();
      t.equal(decodeUtf8(await memory.readFile('/dest/x/y.txt')), 'cross', 'written to memory');
    } finally {
      await disk.unlink(path);
    }
  });

  it('refuses to follow symlinks in an injected filesystem while extracting', async (t) => {
    const memory = new MemoryFileSystem();
    await memory.mkdir('/outside');
    await memory.writeFile('/outside/secret.txt', encodeUtf8('untouched'));
    const archive = await Archive.create('/links.zip', { fs: memory });
    await archive.write('dir/file.txt', 'payload');
    await archive.write('leaf.txt', 'replaced');
    await archive.close();

    await memory.mkdir('/dest-dir');
    await memory.symlink('/outside', '/dest-dir/dir');
    const first = await Archive.open('/links.zip', { fs: memory, readOnly: true });
    await t.rejects(
      () => first.extract('/dest-dir'),
      /symbolic link|symlink|not a directory/i,
      'a symlink in a directory position is rejected',
    );
    await first.close();
    t.equal(await exists(memory as never, '/outside/file.txt'), false, 'nothing escaped');

    await memory.mkdir('/dest-leaf');
    await memory.symlink('/outside/secret.txt', '/dest-leaf/leaf.txt');
    const second = await Archive.open('/links.zip', { fs: memory, readOnly: true });
    await second.extract('/dest-leaf');
    await second.close();
    t.equal(
      decodeUtf8(await memory.readFile('/outside/secret.txt')),
      'untouched',
      'the link target is not written through',
    );
    t.ok(
      (await memory.lstat('/dest-leaf/leaf.txt')).isFile(),
      'the leaf symlink is replaced by a regular file',
    );
    t.equal(decodeUtf8(await memory.readFile('/dest-leaf/leaf.txt')), 'replaced', 'leaf content');
  });
});

describe('fino:archive tar headers', () => {
  it('keeps full 11-digit octal mtimes instead of truncating them', async (t) => {
    const memory = new MemoryFileSystem();
    const archive = await Archive.create('/stamp.tar', { fs: memory });
    await archive.write('a.txt', 'a', { mtime: MTIME });
    await archive.close();
    const opened = await Archive.open('/stamp.tar', { fs: memory, readOnly: true });
    const [entry] = await opened.entries();
    await opened.close();
    t.equal(entry?.mtime?.getTime(), MTIME.getTime(), 'mtime survives a tar round trip');
  });
});

describe('fino:archive streaming', () => {
  for (const format of FORMATS) {
    it(`round-trips ${format} through writeArchiveStream and readArchiveStream`, async (t) => {
      const written = await collect(writeArchiveStream(sampleEntries(), { format }));
      const seen: Array<[string, string, number, number]> = [];
      for await (const entry of readArchiveStream(split(written, 777), { format })) {
        const bytes = await entry.bytes();
        seen.push([entry.name, entry.kind, entry.size, bytes.byteLength]);
        if (entry.name === 'docs/readme.md') {
          t.equal(decodeUtf8(bytes), '# hello\n', 'small file content');
          t.equal(entry.mtime?.getTime(), MTIME.getTime(), 'mtime preserved');
          t.equal(entry.mode, format === 'zip' ? null : 0o600, 'mode from tar headers only');
        }
        if (entry.name === 'data/big.bin') {
          t.ok(
            bytes.every((byte, i) => byte === ((i * 31) & 255)),
            'large chunked file content intact',
          );
        }
      }
      t.deepEqual(
        seen,
        [
          ['docs', 'directory', 0, 0],
          ['docs/readme.md', 'file', 8, 8],
          ['data/big.bin', 'file', 70_000, 70_000],
          ['empty.txt', 'file', 0, 0],
        ],
        'entries in write order',
      );
    });

    it(`interoperates with Archive for ${format}`, async (t) => {
      const memory = new MemoryFileSystem();
      const streamed = await collect(writeArchiveStream(sampleEntries(), { format }));
      await memory.writeFile(`/streamed.${format}`, streamed);
      const opened = await Archive.open(`/streamed.${format}`, { fs: memory, readOnly: true });
      t.deepEqual(
        (await opened.entries()).map((e) => e.name),
        ['data/big.bin', 'docs', 'docs/readme.md', 'empty.txt'],
        'Archive.open lists streamed entries',
      );
      t.equal(decodeUtf8(await opened.read('docs/readme.md')), '# hello\n', 'Archive reads');
      await opened.close();

      const created = await Archive.create(`/created.${format}`, { fs: memory });
      await created.write('one.txt', 'first');
      await created.write('two/three.txt', 'second');
      await created.close();
      const names: string[] = [];
      for await (const entry of readArchiveStream(await memory.readFile(`/created.${format}`), {
        format,
      })) {
        names.push(`${entry.name}=${entry.kind === 'file' ? await entry.text() : '/'}`);
      }
      t.deepEqual(names, ['one.txt=first', 'two/three.txt=second'], 'stream reads Archive bytes');
    });

    it(`skips unread and partially read ${format} bodies`, async (t) => {
      const written = await collect(writeArchiveStream(sampleEntries(), { format }));
      const names: string[] = [];
      let readme = '';
      for await (const entry of readArchiveStream(split(written, 1000), { format })) {
        names.push(entry.name);
        if (entry.name === 'data/big.bin') {
          for await (const chunk of entry.body()) {
            t.ok(chunk.byteLength > 0, 'got a first chunk');
            break;
          }
        }
        if (entry.name === 'docs/readme.md') readme = await entry.text();
      }
      t.deepEqual(names, ['docs', 'docs/readme.md', 'data/big.bin', 'empty.txt'], 'all entries');
      t.equal(readme, '# hello\n', 'later entry still parsed after a skipped body');
    });
  }

  it('reads entries lazily and closes the source when iteration stops early', async (t) => {
    const written = await collect(writeArchiveStream(sampleEntries(), { format: 'tar' }));
    let pulled = 0;
    let closed = false;
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        for (const chunk of split(written, 512)) {
          pulled++;
          yield chunk;
        }
      } finally {
        closed = true;
      }
    }
    const total = Math.ceil(written.byteLength / 512);
    for await (const entry of readArchiveStream(source(), { format: 'tar' })) {
      t.equal(entry.name, 'docs', 'first entry');
      t.ok(pulled < total, `pulled ${pulled} of ${total} chunks before the first entry`);
      break;
    }
    t.ok(closed, 'source iterator returned on early exit');
  });

  it('makes entry bodies single-use and invalid after the reader advances', async (t) => {
    const written = await collect(
      writeArchiveStream(
        [
          { name: 'a.txt', data: 'a' },
          { name: 'b.txt', data: 'b' },
        ],
        { format: 'zip' },
      ),
    );
    const entries = readArchiveStream(written, { format: 'zip' });
    const first = (await entries.next()).value!;
    t.equal(await first.text(), 'a', 'first body');
    await t.rejects(() => first.text(), /already read/, 'a body reads once');
    const second = (await entries.next()).value!;
    await t.rejects(() => first.bytes(), /no longer readable|already read/, 'stale entry');
    t.equal(await second.text(), 'b', 'second body');
    t.equal((await entries.next()).done, true, 'ends at the central directory');
  });

  it('enforces maxEntrySize before reading content', async (t) => {
    for (const format of FORMATS) {
      const written = await collect(
        writeArchiveStream([{ name: 'big.bin', data: new Uint8Array(4096) }], { format }),
      );
      await t.rejects(
        async () => {
          for await (const _ of readArchiveStream(written, { format, maxEntrySize: 4095 }));
        },
        /4096 bytes, exceeding the 4095-byte limit/,
        `${format} entry over the limit`,
      );
    }
  });

  it('detects zip CRC corruption, data descriptors, and truncated tar data', async (t) => {
    const stored = await collect(
      writeArchiveStream([{ name: 'a.txt', data: 'abcdef' }], {
        format: 'zip',
        compression: 'store',
      }),
    );
    const corrupt = stored.slice();
    corrupt[35] = corrupt[35]! ^ 1;
    await t.rejects(
      async () => {
        for await (const entry of readArchiveStream(corrupt, { format: 'zip' }))
          await entry.bytes();
      },
      /CRC mismatch for 'a.txt'/,
      'CRC verified once the body is consumed',
    );

    const descriptor = stored.slice();
    descriptor[6] = descriptor[6]! | 8;
    await t.rejects(
      async () => {
        for await (const _ of readArchiveStream(descriptor, { format: 'zip' }));
      },
      /data descriptor/,
      'data-descriptor entries cannot be streamed',
    );

    const tar = await collect(
      writeArchiveStream([{ name: 'a.txt', data: 'abcdef' }], { format: 'tar' }),
    );
    await t.rejects(
      async () => {
        for await (const entry of readArchiveStream(tar.subarray(0, 515), { format: 'tar' })) {
          await entry.bytes();
        }
      },
      /truncated tar data for 'a.txt'/,
      'truncated tar content',
    );
  });

  it('streams declared-size tar content without buffering and checks the size', async (t) => {
    const events: string[] = [];
    async function* body(): AsyncGenerator<Uint8Array> {
      events.push('chunk1');
      yield new Uint8Array(600);
      events.push('chunk2');
      yield new Uint8Array(400);
    }
    const output = writeArchiveStream([{ name: 'f.bin', data: body(), size: 1000 }], {
      format: 'tar',
    });
    const header = await output.next();
    events.push('header');
    t.equal(header.value?.byteLength, 512, 'header first');
    const rest = await collect({ [Symbol.asyncIterator]: () => output });
    t.deepEqual(events, ['header', 'chunk1', 'chunk2'], 'header emitted before content is pulled');
    t.equal(rest.byteLength, 1000 + 24 + 1024, 'content, padding, and end blocks');

    await t.rejects(
      () =>
        collect(
          writeArchiveStream([{ name: 'f.bin', data: [new Uint8Array(3)], size: 5 }], {
            format: 'tar',
          }),
        ),
      /declared 5 bytes/,
      'short tar content',
    );
    await t.rejects(
      () =>
        collect(
          writeArchiveStream([{ name: 'f.bin', data: [new Uint8Array(3)], size: 2 }], {
            format: 'zip',
          }),
        ),
      /declared 2 bytes but had 3/,
      'zip size mismatch',
    );
  });

  it('rejects unsupported formats and invalid entries', async (t) => {
    await t.rejects(
      () => collect(writeArchiveStream([], { format: 'rar' as never })),
      /Unsupported archive format/,
      'writer format',
    );
    await t.rejects(
      async () => {
        for await (const _ of readArchiveStream(new Uint8Array(0), { format: '7z' as never }));
      },
      /Unsupported archive format/,
      'reader format',
    );
    await t.rejects(
      () => collect(writeArchiveStream([{ name: './' }], { format: 'tar' })),
      /Invalid archive entry name/,
      'empty normalized name',
    );
  });
});

// One tar member: header plus padded data.
function tarMember(name: string, data: Uint8Array, typeflag: number): Uint8Array {
  const out = new Uint8Array(512 + Math.ceil(data.byteLength / 512) * 512);
  out.set(makeTarHeader(name, data.byteLength, typeflag), 0);
  out.set(data, 512);
  return out;
}
function paxRecords(fields: Record<string, string>): Uint8Array {
  let text = '';
  for (const [key, value] of Object.entries(fields)) {
    const body = ` ${key}=${value}\n`;
    let length = body.length + 1;
    while (String(length).length + body.length !== length)
      length = String(length).length + body.length;
    text += `${length}${body}`;
  }
  return encodeUtf8(text);
}
function tarOf(...members: Uint8Array[]): Uint8Array {
  const total = members.reduce((sum, m) => sum + m.byteLength, 0) + 1024;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const member of members) {
    out.set(member, offset);
    offset += member.byteLength;
  }
  return out;
}
async function openBytes(bytes: Uint8Array, format: ArchiveFormat): Promise<Archive> {
  const memory = new MemoryFileSystem();
  await memory.writeFile('/a.bin', bytes);
  return Archive.open('/a.bin', { fs: memory, format, readOnly: true });
}
async function streamNames(
  bytes: Uint8Array,
  format: ArchiveFormat,
  options: { allowUnsafePaths?: boolean } = {},
): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  for await (const entry of readArchiveStream(split(bytes, 100), { format, ...options }))
    out.push([entry.name, entry.kind === 'file' ? await entry.text() : '']);
  return out;
}
// A zip whose entry uses a data descriptor: zeroed local CRC and sizes, real
// values in the trailing descriptor and the central directory.
function dataDescriptorZip(name: string, data: Uint8Array, compressed: Uint8Array): Uint8Array {
  const out: number[] = [];
  const central: number[] = [];
  const nameBytes = encodeUtf8(name);
  const crc = crc32(data);
  pushU32(out, 67324752);
  pushU16(out, 20);
  pushU16(out, 8);
  pushU16(out, 8);
  pushU16(out, 0);
  pushU16(out, 0);
  pushU32(out, 0);
  pushU32(out, 0);
  pushU32(out, 0);
  pushU16(out, nameBytes.byteLength);
  pushU16(out, 0);
  pushBytes(out, nameBytes);
  pushBytes(out, compressed);
  pushU32(out, 134695760);
  pushU32(out, crc);
  pushU32(out, compressed.byteLength);
  pushU32(out, data.byteLength);
  pushU32(central, 33639248);
  pushU16(central, 798);
  pushU16(central, 20);
  pushU16(central, 8);
  pushU16(central, 8);
  pushU16(central, 0);
  pushU16(central, 0);
  pushU32(central, crc);
  pushU32(central, compressed.byteLength);
  pushU32(central, data.byteLength);
  pushU16(central, nameBytes.byteLength);
  pushU16(central, 0);
  pushU16(central, 0);
  pushU16(central, 0);
  pushU16(central, 0);
  pushU32(central, (32768 | 420) << 16);
  pushU32(central, 0);
  pushBytes(central, nameBytes);
  const centralOffset = out.length;
  pushBytes(out, Uint8Array.from(central));
  pushU32(out, 101010256);
  pushU16(out, 0);
  pushU16(out, 0);
  pushU16(out, 1);
  pushU16(out, 1);
  pushU32(out, central.length);
  pushU32(out, centralOffset);
  pushU16(out, 0);
  return Uint8Array.from(out);
}

describe('fino:archive format coverage', () => {
  it('Archive.open reads zip entries that use data descriptors', async (t) => {
    const data = encodeUtf8('described '.repeat(50));
    const zip = dataDescriptorZip('d.txt', data, compress(data, { format: 'deflate-raw' }));
    const archive = await openBytes(zip, 'zip');
    t.equal(decodeUtf8(await archive.read('d.txt')), decodeUtf8(data));
    await archive.close();
  });

  it('rejects encrypted zip entries explicitly', async (t) => {
    const zip = makeStoredZip([{ name: 'secret.txt', data: encodeUtf8('x') }]);
    const view = new DataView(zip.buffer);
    view.setUint16(6, 1, true);
    view.setUint16(findSignature(zip, 33639248) + 8, 1, true);
    await t.rejects(() => openBytes(zip, 'zip'), /encrypted entry 'secret.txt'/);
    await t.rejects(() => streamNames(zip, 'zip'), /encrypted entry 'secret.txt'/);
  });

  it('readArchiveStream rejects unsafe entry paths unless allowed', async (t) => {
    for (const name of ['../evil.txt', 'a/../../evil.txt', '/etc/passwd']) {
      const tar = tarOf(tarMember(name, encodeUtf8('x'), 48));
      await t.rejects(() => streamNames(tar, 'tar'), /Unsafe archive entry path/, `tar ${name}`);
      const zip = makeStoredZip([{ name, data: encodeUtf8('x') }]);
      await t.rejects(() => streamNames(zip, 'zip'), /Unsafe archive entry path/, `zip ${name}`);
    }
    const tar = tarOf(tarMember('../evil.txt', encodeUtf8('x'), 48));
    t.deepEqual(await streamNames(tar, 'tar', { allowUnsafePaths: true }), [['../evil.txt', 'x']]);
  });

  it('writers reject parent-directory components', async (t) => {
    for (const format of FORMATS)
      await t.rejects(
        () => collect(writeArchiveStream([{ name: 'a/../../x', data: 'x' }], { format })),
        /'\.\.'/,
        format,
      );
    const archive = await Archive.create('/w.zip', { fs: new MemoryFileSystem() });
    await t.rejects(() => archive.write('../x', 'x'), /'\.\.'/);
  });

  it('marks UTF-8 names and a Unix creator in written zips', async (t) => {
    const zip = await collect(
      writeArchiveStream(
        [
          { name: 'café.txt', data: 'é' },
          { name: 'plain.txt', data: 'a' },
        ],
        { format: 'zip' },
      ),
    );
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    t.equal(view.getUint16(6, true) & 0x800, 0x800, 'local header UTF-8 flag');
    const central = findSignature(zip, 33639248);
    t.equal(view.getUint16(central + 4, true) >> 8, 3, 'version made by: Unix');
    t.equal(view.getUint16(central + 8, true) & 0x800, 0x800, 'central UTF-8 flag');
    const second = findSignature(zip.subarray(central + 4), 33639248) + central + 4;
    t.equal(view.getUint16(second + 8, true) & 0x800, 0, 'ASCII names leave the flag clear');
    const archive = await openBytes(zip, 'zip');
    t.equal(decodeUtf8(await archive.read('café.txt')), 'é');
    await archive.close();
  });

  it('reads GNU long names and PAX paths, sizes, and times in both readers', async (t) => {
    const long = `${'deep/'.repeat(30)}file.txt`;
    const gnu = tarOf(
      tarMember('././@LongLink', encodeUtf8(`${long}\0`), 76),
      tarMember(long.slice(0, 99), encodeUtf8('gnu'), 48),
    );
    const pax = tarOf(
      tarMember('PaxHeaders/x', paxRecords({ path: `pax/${long}`, mtime: '1700000000.5' }), 120),
      tarMember('truncated-name', encodeUtf8('pax'), 48),
      tarMember('after.txt', encodeUtf8('plain'), 48),
    );
    const global = tarOf(
      tarMember('GlobalHead', paxRecords({ comment: 'ignored' }), 103),
      tarMember('g.txt', encodeUtf8('g'), 48),
    );
    t.deepEqual(await streamNames(gnu, 'tar'), [[long, 'gnu']]);
    t.deepEqual(await streamNames(pax, 'tar'), [
      [`pax/${long}`, 'pax'],
      ['after.txt', 'plain'],
    ]);
    t.deepEqual(await streamNames(global, 'tar'), [['g.txt', 'g']]);
    const archive = await openBytes(pax, 'tar');
    const entries = await archive.entries();
    t.deepEqual(entries.map((entry) => entry.name).sort(), ['after.txt', `pax/${long}`]);
    const paxEntry = entries.find((entry) => entry.name.startsWith('pax/'));
    t.equal(paxEntry?.mtime?.getTime(), 1_700_000_000_500);
    t.equal(decodeUtf8(await archive.read(`pax/${long}`)), 'pax');
    await archive.close();
    const gnuArchive = await openBytes(gnu, 'tar');
    t.equal(decodeUtf8(await gnuArchive.read(long)), 'gnu');
    await gnuArchive.close();
  });

  it('writes names longer than 100 bytes through ustar prefixes or PAX', async (t) => {
    const prefixed = `${'dir/'.repeat(30)}name.txt`;
    const unsplittable = `${'x'.repeat(180)}.txt`;
    const tar = await collect(
      writeArchiveStream(
        [
          { name: prefixed, data: 'p' },
          { name: unsplittable, data: 'u' },
        ],
        { format: 'tar' },
      ),
    );
    t.deepEqual(await streamNames(tar, 'tar'), [
      [prefixed, 'p'],
      [unsplittable, 'u'],
    ]);
    const memory = new MemoryFileSystem();
    const archive = await Archive.create('/long.tar', { fs: memory });
    await archive.write(unsplittable, 'u');
    await archive.close();
    const reopened = await Archive.open('/long.tar', { fs: memory, readOnly: true });
    t.equal(decodeUtf8(await reopened.read(unsplittable)), 'u');
    await reopened.close();
  });

  it('rejects PAX sparse files', async (t) => {
    const tar = tarOf(
      tarMember('PaxHeaders/s', paxRecords({ 'GNU.sparse.major': '1', path: 's.bin' }), 120),
      tarMember('GNUSparseFile.0/s.bin', encodeUtf8('x'), 48),
    );
    await t.rejects(() => streamNames(tar, 'tar'), /sparse entry 's.bin'/);
    await t.rejects(() => openBytes(tar, 'tar'), /sparse entry 's.bin'/);
  });
});
