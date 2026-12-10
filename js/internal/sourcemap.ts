/**
 * internal:sourcemap — ECMA-426 Source Map v3 VLQ decoding and position lookup.
 *
 * Implements standalone Base64-VLQ decoding, Source Map v3 validation and
 * line-table decoding, and greatest-lower-bound generated-to-original position
 * projection according to [ECMA-426](https://tc39.es/ecma426/).
 *
 * All line and column coordinates are zero-based UTF-16 code-unit offsets.
 * Consumers such as `internal:coverage/model` compose this module rather than
 * maintaining private VLQ or mapping tables.
 *
 * @internal
 */

/** Zero-based generated source coordinate. */
export interface GeneratedPosition {
  line: number;
  column: number;
}

/** Zero-based original source coordinate resolved from a source map. */
export interface OriginalPosition extends GeneratedPosition {
  source: string;
}

/** Result of mapping a batch of generated positions through an optional source map. */
export interface PositionMap {
  hasMap: boolean;
  positions: Array<OriginalPosition | null>;
}

/** Parsed Source Map v3 JSON payload. */
export interface SourceMapData {
  version: number;
  sources: Array<string | null>;
  sourceRoot?: string;
  names?: string[];
  mappings: string;
}

/** Single decoded mapping segment on a generated line. */
export interface DecodedMapping {
  column: number;
  source?: string;
  line?: number;
  sourceColumn?: number;
}

const BASE64_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function rootedSource(sourceRoot: string | undefined, source: string): string {
  if (!sourceRoot) return source;
  return `${sourceRoot}${sourceRoot.endsWith('/') ? '' : '/'}${source}`;
}

function parseSourceMapData(input: string | SourceMapData): SourceMapData {
  const map = typeof input === 'string' ? (JSON.parse(input) as SourceMapData) : input;
  if (
    map === null ||
    typeof map !== 'object' ||
    map.version !== 3 ||
    !Array.isArray(map.sources) ||
    typeof map.mappings !== 'string'
  ) {
    throw new Error('unsupported source map');
  }
  return map;
}

/**
 * Decode a single Base64-VLQ segment into signed 32-bit integers per ECMA-426.
 *
 * Throws on invalid Base64 characters, values exceeding 32 bits, magnitudes
 * exceeding 31 bits, or unterminated continuation sequences. The signed
 * negative-zero sentinel (`1` in VLQ, i.e. `'B'`) decodes to `-(2 ** 31)`.
 */
export function decodeVlq(segment: string): number[] {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const character of segment) {
    const digit = BASE64_DIGITS.indexOf(character);
    if (digit < 0) throw new Error(`invalid source-map base64 digit ${JSON.stringify(character)}`);
    value += (digit & 31) * 2 ** shift;
    if ((digit & 32) !== 0) {
      shift += 5;
      continue;
    }
    if (value >= 2 ** 32) throw new Error('source-map VLQ value exceeds 32 bits');
    const magnitude = Math.floor(value / 2);
    if (magnitude >= 2 ** 31) throw new Error('source-map VLQ magnitude exceeds 31 bits');
    values.push((value & 1) === 0 ? magnitude : magnitude === 0 ? -(2 ** 31) : -magnitude);
    value = 0;
    shift = 0;
  }
  if (shift !== 0) throw new Error('unterminated source-map VLQ value');
  return values;
}

/** Decode ECMA-426 Source Map v3 segments into per-generated-line lookup tables. */
export function decodeSourceMapMappings(sourceMap: string | SourceMapData): DecodedMapping[][] {
  const map = parseSourceMapData(sourceMap);
  const lines: DecodedMapping[][] = [];
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;
  for (const encodedLine of map.mappings.split(';')) {
    let generatedColumn = 0;
    const line: DecodedMapping[] = [];
    for (const encodedSegment of encodedLine.split(',')) {
      if (encodedSegment.length === 0) continue;
      const fields = decodeVlq(encodedSegment);
      if (fields.length !== 1 && fields.length !== 4 && fields.length !== 5) {
        throw new Error('invalid source-map segment field count');
      }
      generatedColumn += fields[0]!;
      if (generatedColumn < 0) throw new Error('source-map generated column became negative');
      const mapping: DecodedMapping = { column: generatedColumn };
      if (fields.length >= 4) {
        sourceIndex += fields[1]!;
        originalLine += fields[2]!;
        originalColumn += fields[3]!;
        if (sourceIndex < 0 || originalLine < 0 || originalColumn < 0) {
          throw new Error('source-map original position became negative');
        }
        const source = map.sources[sourceIndex];
        if (source === undefined) throw new Error('source-map segment references a missing source');
        if (source !== null) {
          mapping.source = rootedSource(map.sourceRoot, source);
          mapping.line = originalLine;
          mapping.sourceColumn = originalColumn;
        }
      }
      if (fields.length === 5) nameIndex += fields[4]!;
      line.push(mapping);
    }
    lines.push(line);
  }
  void nameIndex;
  return lines;
}

/**
 * Look up the original source position for a zero-based generated position
 * using greatest-lower-bound column matching on the same generated line.
 *
 * When multiple segments share the matched column, the first segment at that
 * column wins, matching ECMA-426 lookup semantics. Explicitly unmapped
 * (one-field or null-source) segments return `null`.
 */
export function lookupOriginalPosition(
  lines: readonly (readonly DecodedMapping[])[],
  position: GeneratedPosition,
): OriginalPosition | null {
  const mappings = lines[position.line];
  if (mappings === undefined || mappings.length === 0) return null;
  let matched: DecodedMapping | undefined;
  for (let index = mappings.length - 1; index >= 0; index--) {
    const candidate = mappings[index]!;
    if (candidate.column <= position.column) {
      matched = mappings.find((mapping) => mapping.column === candidate.column);
      break;
    }
  }
  if (
    matched?.source === undefined ||
    matched.line === undefined ||
    matched.sourceColumn === undefined
  ) {
    return null;
  }
  return { source: matched.source, line: matched.line, column: matched.sourceColumn };
}

/** Decoded Source Map v3 index supporting repeated position lookups. */
export class SourceMap {
  readonly lines: readonly (readonly DecodedMapping[])[];

  constructor(sourceMap: string | SourceMapData) {
    this.lines = decodeSourceMapMappings(sourceMap);
  }

  /** Parse and decode a Source Map v3 JSON string or object. */
  static parse(sourceMap: string | SourceMapData): SourceMap {
    return new SourceMap(sourceMap);
  }

  /** Map a single zero-based generated position to its original position, or `null`. */
  originalPositionFor(position: GeneratedPosition): OriginalPosition | null {
    return lookupOriginalPosition(this.lines, position);
  }

  /** Map a batch of generated positions to their original positions. */
  mapPositions(positions: readonly GeneratedPosition[]): Array<OriginalPosition | null> {
    return positions.map((position) => lookupOriginalPosition(this.lines, position));
  }
}

/** Map zero-based generated positions through a Source Map v3 JSON string or object. */
export function mapSourceMapPositions(
  sourceMap: string | SourceMapData,
  positions: readonly GeneratedPosition[],
): PositionMap {
  const parsed = new SourceMap(sourceMap);
  return {
    hasMap: true,
    positions: parsed.mapPositions(positions),
  };
}
