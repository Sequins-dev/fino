/**
 * Benchmarks for fino:format/safetensors
 *
 * Covers `parseHeader`, `parseSafetensors`, `writeSafetensors`, and `layout`
 * across a 256-tensor model checkpoint header and a 1,000-tensor header.
 *
 * Run with: ./target/release/fino bench benchmarks/format/safetensors.bench.ts
 */
import {
  headerLength,
  layout,
  parseHeader,
  parseSafetensors,
  writeSafetensors,
  type SafetensorsTensorSpec,
} from 'fino:format/safetensors';
import { bench } from 'fino:bench';

function makeSpecs(count: number, elemCount: number): SafetensorsTensorSpec[] {
  const specs: SafetensorsTensorSpec[] = [];
  for (let i = 0; i < count; i++) {
    const layer = Math.floor(i / 8);
    const kind = i % 8;
    const dtype = kind === 0 ? 'F32' : 'F16';
    const byteLen = elemCount * (dtype === 'F32' ? 4 : 2);
    specs.push({
      name: `model.layers.${layer}.proj_${kind}.weight`,
      dtype,
      shape: [elemCount],
      data: new Uint8Array(byteLen).fill(i & 0xff),
    });
  }
  return specs;
}

const SPECS_256 = makeSpecs(256, 32);
const SPECS_1000 = makeSpecs(1000, 8);
const METADATA = { format: 'pt', framework: 'fino-bench', version: '1.0' };

const FILE_256 = writeSafetensors(SPECS_256, METADATA);
const FILE_1000 = writeSafetensors(SPECS_1000, METADATA);

const HEADER_LEN_256 = headerLength(FILE_256.subarray(0, 8), FILE_256.byteLength);
const HEADER_BYTES_256 = FILE_256.subarray(8, 8 + HEADER_LEN_256);

const HEADER_LEN_1000 = headerLength(FILE_1000.subarray(0, 8), FILE_1000.byteLength);
const HEADER_BYTES_1000 = FILE_1000.subarray(8, 8 + HEADER_LEN_1000);

bench('format/safetensors', (b) => {
  b.measure('parseHeader (256 tensors)', () => parseHeader(HEADER_BYTES_256, FILE_256.byteLength));
  b.measure('parseHeader (1000 tensors)', () =>
    parseHeader(HEADER_BYTES_1000, FILE_1000.byteLength),
  );
  b.measure('parseSafetensors (256 tensors)', () => parseSafetensors(FILE_256));
  b.measure('parseSafetensors (1000 tensors)', () => parseSafetensors(FILE_1000));
  b.measure('layout (256 tensors)', () => layout(SPECS_256, METADATA));
  b.measure('writeSafetensors (256 tensors)', () => writeSafetensors(SPECS_256, METADATA));
});
