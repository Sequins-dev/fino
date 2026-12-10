/**
 * Minimal SPIR-V disassembler for diagnostics.
 *
 * Delegates header validation and instruction decoding to {@link SpirvBinary}.
 *
 * Specification: [SPIR-V](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html),
 * sections 2.3, 2.4, and 2.11 (binary layout, module layout, structured control flow).
 *
 * @internal
 *
 * This module is re-exported through `internal:spirv`; import from there.
 */
import { SpirvBinary, type DisasmInstruction } from './binary.ts';

export type { DisasmInstruction };

/** Decode a SPIR-V binary into instructions. */
export function disassemble(words: Uint32Array): DisasmInstruction[] {
  return new SpirvBinary(words).disassemble();
}

/** Render a decoded module as one line per instruction. */
export function formatDisassembly(words: Uint32Array): string {
  return new SpirvBinary(words).formatDisassembly();
}

/** Count how many times an opcode appears, for structural assertions. */
export function countOp(words: Uint32Array, opcode: number): number {
  return new SpirvBinary(words).countOp(opcode);
}
