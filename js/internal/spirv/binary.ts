/**
 * internal:spirv/binary — validated view over a SPIR-V word stream.
 *
 * Parses and validates the 5-word SPIR-V header once, then exposes instruction
 * iteration, compute-interface reflection, disassembly, formatted diagnostics,
 * and opcode counting over the same validated binary.
 *
 * Specification: [SPIR-V](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html),
 * sections 2.3 and 2.4 (binary layout and physical module layout).
 *
 * @internal
 */
import { MAGIC, OP_NAMES, Op } from './opcodes.ts';
import { decodeLiteralString } from './writer.ts';
import { reflectComputeFromBinary, type SpirvComputeInterface } from './reflect.ts';

/** One decoded instruction in a SPIR-V module. */
export interface DisasmInstruction {
  /** Word offset of the instruction header. */
  offset: number;
  /** Numeric opcode. */
  opcode: number;
  /** Spec name, or `Op<number>` when unrecognised. */
  name: string;
  /** Operand words, excluding the header. */
  operands: number[];
}

/** Opcodes whose trailing operands are a literal string, for readable output. */
const STRING_TAIL: Record<number, number> = {
  [Op.Name]: 1,
  [Op.MemberName]: 2,
  [Op.ExtInstImport]: 1,
  [Op.Extension]: 0,
  [Op.EntryPoint]: 2,
};

/**
 * Validated view over a SPIR-V binary word stream.
 *
 * Checks the 5-word header (`magic`, `version`, `generator`, `bound`, `schema`)
 * once on construction so reflection, disassembly, and opcode counting share
 * one header check and instruction walker.
 */
export class SpirvBinary {
  readonly words: Uint32Array;
  readonly magic: number;
  readonly version: number;
  readonly generator: number;
  readonly bound: number;
  readonly schema: number;

  constructor(words: Uint32Array) {
    if (words.length < 5) throw new Error('SPIR-V binary is shorter than its header');
    if (words[0] !== MAGIC) {
      throw new Error(
        `SPIR-V magic mismatch: got 0x${(words[0] ?? 0).toString(16)}, want 0x${MAGIC.toString(16)}`,
      );
    }
    this.words = words;
    this.magic = words[0]!;
    this.version = words[1]!;
    this.generator = words[2]!;
    this.bound = words[3]!;
    this.schema = words[4]!;
  }

  /**
   * Iterate decoded instructions from word 5 onward. When `stopAtFunction` is
   * set, stops before the first `OpFunction` so header-only reflection skips
   * function bodies.
   */
  *instructions(options: { stopAtFunction?: boolean } = {}): IterableIterator<DisasmInstruction> {
    const words = this.words;
    const stopAtFunction = options.stopAtFunction === true;
    let index = 5;
    while (index < words.length) {
      const header = words[index]!;
      const count = header >>> 16;
      const opcode = header & 0xffff;
      if (count === 0) throw new Error(`zero-length instruction at word ${index}`);
      if (index + count > words.length) {
        throw new Error(`instruction at word ${index} claims ${count} words past end of module`);
      }
      if (stopAtFunction && opcode === Op.Function) return;
      yield {
        offset: index,
        opcode,
        name: OP_NAMES[opcode] ?? `Op<${opcode}>`,
        operands: Array.from(words.subarray(index + 1, index + count)),
      };
      index += count;
    }
  }

  /** Decode every instruction in the module into an array. */
  disassemble(): DisasmInstruction[] {
    return [...this.instructions()];
  }

  /** Render the module as one formatted line per instruction. */
  formatDisassembly(): string {
    const lines: string[] = [];
    for (const inst of this.instructions()) {
      const stringAt = STRING_TAIL[inst.opcode];
      let rendered: string;
      if (stringAt !== undefined && inst.operands.length > stringAt) {
        const head = inst.operands.slice(0, stringAt);
        const { text } = decodeLiteralString(new Uint32Array(inst.operands.slice(stringAt)), 0);
        rendered = [...head.map((w) => `%${w}`), JSON.stringify(text)].join(' ');
      } else {
        rendered = inst.operands.map((w) => `%${w}`).join(' ');
      }
      lines.push(`${String(inst.offset).padStart(5)}: ${inst.name} ${rendered}`.trimEnd());
    }
    return lines.join('\n');
  }

  /** Count how many times `opcode` appears in the module. */
  countOp(opcode: number): number {
    let n = 0;
    for (const inst of this.instructions()) {
      if (inst.opcode === opcode) n++;
    }
    return n;
  }

  /** Reflect the descriptor, workgroup, and push-constant interface of `entry`. */
  reflectCompute(entry: string): SpirvComputeInterface {
    return reflectComputeFromBinary(this, entry);
  }
}
