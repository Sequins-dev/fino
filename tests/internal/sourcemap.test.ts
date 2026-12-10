import { describe, it } from 'fino:test/test';
import {
  SourceMap,
  decodeSourceMapMappings,
  decodeVlq,
  lookupOriginalPosition,
  mapSourceMapPositions,
} from 'internal:sourcemap';

describe('internal:sourcemap', () => {
  it('decodes Base64-VLQ values including multi-byte, negative, and boundary sentinels', (t) => {
    t.deepEqual(decodeVlq('AAAA'), [0, 0, 0, 0]);
    t.deepEqual(decodeVlq('C'), [1]);
    t.deepEqual(decodeVlq('D'), [-1]);
    t.deepEqual(decodeVlq('B'), [-(2 ** 31)], 'negative-zero sentinel decodes to -2^31');
    t.deepEqual(decodeVlq('gB'), [16], 'multi-byte continuation decodes correctly');
    t.deepEqual(decodeVlq('hB'), [-16], 'negative multi-byte continuation decodes correctly');
    t.throws(() => decodeVlq('!'), /invalid source-map base64 digit/);
    t.throws(() => decodeVlq('g'), /unterminated source-map VLQ value/);
    t.throws(() => decodeVlq('gggggggB'), /exceeds 32 bits/);
  });

  it('parses SourceMap v3 mappings with sourceRoot, null sources, and 5-field name segments', (t) => {
    const map = SourceMap.parse({
      version: 3,
      sourceRoot: 'src/',
      sources: ['a.ts', null, 'b.ts'],
      names: ['foo'],
      // Line 0: col 0 -> a.ts:0:0 (name 0), col 4 -> null source, col 8 -> b.ts:2:1
      // Line 1: col 2 -> b.ts:3:0
      mappings: 'AAAAA,ICAA,ICEC;EACC',
    });
    t.deepEqual(map.originalPositionFor({ line: 0, column: 0 }), {
      source: 'src/a.ts',
      line: 0,
      column: 0,
    });
    t.deepEqual(map.originalPositionFor({ line: 0, column: 3 }), {
      source: 'src/a.ts',
      line: 0,
      column: 0,
    });
    t.equal(
      map.originalPositionFor({ line: 0, column: 4 }),
      null,
      'null source entry produces unmapped region',
    );
    t.deepEqual(map.originalPositionFor({ line: 0, column: 10 }), {
      source: 'src/b.ts',
      line: 2,
      column: 1,
    });
    t.equal(
      map.originalPositionFor({ line: 1, column: 1 }),
      null,
      'column before first segment on line returns null',
    );
    t.deepEqual(map.originalPositionFor({ line: 1, column: 2 }), {
      source: 'src/b.ts',
      line: 3,
      column: 2,
    });
    t.equal(map.originalPositionFor({ line: 99, column: 0 }), null, 'missing line returns null');
  });

  it('prefers the first mapping when multiple segments share the same generated column', (t) => {
    const lines = decodeSourceMapMappings({
      version: 3,
      sources: ['first.ts', 'second.ts'],
      mappings: 'AAAA,ACAA',
    });
    t.deepEqual(lookupOriginalPosition(lines, { line: 0, column: 5 }), {
      source: 'first.ts',
      line: 0,
      column: 0,
    });
  });

  it('maps position batches and rejects malformed or unsupported source maps', (t) => {
    const result = mapSourceMapPositions(
      JSON.stringify({ version: 3, sources: ['mod.ts'], mappings: 'AAAA;AACA' }),
      [
        { line: 0, column: 0 },
        { line: 1, column: 4 },
      ],
    );
    t.equal(result.hasMap, true);
    t.deepEqual(result.positions, [
      { source: 'mod.ts', line: 0, column: 0 },
      { source: 'mod.ts', line: 1, column: 0 },
    ]);

    t.throws(
      () => decodeSourceMapMappings('{"version":2,"sources":[],"mappings":""}'),
      /unsupported/,
    );
    t.throws(
      () => decodeSourceMapMappings({ version: 3, sources: ['a.ts'], mappings: 'AA' }),
      /invalid source-map segment field count/,
    );
    t.throws(
      () => decodeSourceMapMappings({ version: 3, sources: ['a.ts'], mappings: 'ACAA' }),
      /missing source/,
    );
    t.throws(
      () => decodeSourceMapMappings({ version: 3, sources: ['a.ts'], mappings: 'AADA' }),
      /original position became negative/,
    );
  });
});
