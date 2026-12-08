/** SPIR-V lowering must preserve typed kernel structure and validate externally. */
import { describe, it } from 'fino:test/test';
import { E, KernelBuilder, vt } from 'internal:kernel/ir';
import {
  Capability,
  Decoration,
  ExecutionMode,
  Op,
  countOp,
  disassemble,
  formatDisassembly,
} from 'internal:spirv';
import { fixtures } from './fixtures.ts';
import { env, findValidator, run, withFile } from './tools.ts';
const validator = await findValidator();

describe('kernel SPIR-V lowering', () => {
  it('loads the standalone lowering', async (t) => {
    let loaded = false;
    try {
      loaded = typeof (await import('internal:kernel/spirv')).lowerToSPIRV === 'function';
    } catch {}
    t.ok(loaded, 'SPIR-V lowering is available');
  });
  it('emits deterministic words without mutating the IR', async (t) => {
    const { lowerToSPIRV } = await import('internal:kernel/spirv');
    for (const ir of fixtures()) {
      const before = structuredClone(ir);
      const words = lowerToSPIRV(ir);
      t.equal(words[0], 0x07230203);
      t.deepEqual(words, lowerToSPIRV(ir));
      t.deepEqual(ir, before);
    }
    const words = lowerToSPIRV(fixtures()[1]);
    t.ok(countOp(words, Op.LoopMerge) > 0);
    t.ok(countOp(words, Op.SelectionMerge) > 0);
    t.equal(countOp(words, Op.ControlBarrier), 1);
  });
  it('checks target limits and unsupported capabilities explicitly', async (t) => {
    const { lowerToSPIRV } = await import('internal:kernel/spirv');
    const b = new KernelBuilder('large', [2048, 1, 1]);
    t.throws(() => lowerToSPIRV(b.build()), /workgroup/);
    const p = new KernelBuilder('params');
    for (let i = 0; i < 33; i++) p.param(`p${i}`);
    t.throws(() => lowerToSPIRV(p.build()), /parameter/);
    const h = new KernelBuilder('half');
    h.buffer('input', vt('f16'), 'read');
    t.throws(() => lowerToSPIRV(h.build()), /f16|16-bit/);
    const s = new KernelBuilder('subgroup');
    s.let('sum', vt('f32'), E.subgroup('add', E.f32(1)));
    t.throws(() => lowerToSPIRV(s.build()), /subgroup/);
  });
  it('compares booleans with logical opcodes, not integer ones', async (t) => {
    const { lowerToSPIRV } = await import('internal:kernel/spirv');
    const b = new KernelBuilder('bool_compare', [1, 1, 1]);
    b.buffer('flags', vt('bool'), 'readwrite');
    const first = E.load('flags', E.u32(0));
    const second = E.load('flags', E.u32(1));
    b.store('flags', E.u32(2), E.eq(first, second));
    b.store('flags', E.u32(3), E.ne(first, second));
    const words = lowerToSPIRV(b.build());
    t.equal(countOp(words, Op.LogicalEqual), 1);
    t.equal(countOp(words, Op.LogicalNotEqual), 1);
  });
  it('keeps float arithmetic exact unless fast math is asked for', async (t) => {
    const { lowerToSPIRV } = await import('internal:kernel/spirv');
    /** `out[i] = -(a[i] * b[i] + c[i]) / a[i] - b[i]` over `dtype`. */
    const kernel = (dtype: 'f32' | 'f16') => {
      const b = new KernelBuilder('fma', [64, 1, 1]);
      for (const name of ['a', 'b', 'c']) b.buffer(name, vt(dtype), 'read');
      b.buffer('out', vt(dtype), 'write');
      const n = b.param('n');
      const at = (name: string, i: any) => E.load(name, i);
      b.gridStride(n, (i) =>
        b.store(
          'out',
          i,
          E.sub(
            E.div(E.un('neg', E.add(E.mul(at('a', i), at('b', i)), at('c', i))), at('a', i)),
            at('b', i),
          ),
        ),
      );
      return b.build();
    };
    const floatOps: number[] = [Op.FAdd, Op.FSub, Op.FMul, Op.FDiv, Op.FNegate];
    /** Result ids of float arithmetic, and the ids decorated NoContraction. */
    const shape = (words: Uint32Array) => {
      const code = disassemble(words);
      return {
        arithmetic: code.filter((i) => floatOps.includes(i.opcode)).map((i) => i.operands[1]),
        exact: code
          .filter((i) => i.opcode === Op.Decorate && i.operands[1] === Decoration.NoContraction)
          .map((i) => i.operands[0]),
        preserved: code
          .filter(
            (i) =>
              i.opcode === Op.ExecutionMode &&
              i.operands[1] === ExecutionMode.SignedZeroInfNanPreserve,
          )
          .map((i) => i.operands[2]),
        capability: code.some(
          (i) =>
            i.opcode === Op.Capability && i.operands[0] === Capability.SignedZeroInfNanPreserve,
        ),
        extension: formatDisassembly(words).includes('SPV_KHR_float_controls'),
      };
    };
    const exact = shape(lowerToSPIRV(kernel('f32')));
    t.equal(exact.arithmetic.length, 5, 'one of each float operation');
    t.deepEqual([...exact.exact].sort(), [...exact.arithmetic].sort(), 'each is NoContraction');
    t.deepEqual(exact.preserved, [32], '32-bit floats keep NaN, infinities, and signed zeros');
    t.ok(exact.capability && exact.extension, 'through SPV_KHR_float_controls');

    const half = shape(lowerToSPIRV(kernel('f16'), { caps: { f16: true } }));
    t.deepEqual(half.preserved.sort(), [16, 32], 'and 16-bit floats where the kernel has them');

    const fast = shape(lowerToSPIRV(kernel('f32'), { fastMath: true }));
    t.equal(fast.arithmetic.length, 5);
    t.deepEqual(fast.exact, [], 'fast math may contract');
    t.deepEqual(fast.preserved, []);
    t.ok(!fast.capability && !fast.extension, 'and needs no float controls');

    if (!validator) return;
    for (const [label, words] of [
      ['f16', lowerToSPIRV(kernel('f16'), { caps: { f16: true } })],
      ['fast', lowerToSPIRV(kernel('f32'), { fastMath: true })],
    ] as const) {
      await withFile('spv', new Uint8Array(words.buffer), async (path) => {
        const result = await run(validator!, ['--target-env', 'vulkan1.1', path]);
        t.equal(result.code, 0, `${label}: ${result.output}`);
      });
    }
  });
  it('declares 8-bit storage for byte buffers', async (t) => {
    const { lowerToSPIRV } = await import('internal:kernel/spirv');
    const b = new KernelBuilder('bytes', [1, 1, 1]);
    b.buffer('data', vt('u8'), 'readwrite');
    b.store('data', E.u32(1), E.load('data', E.u32(0)));
    const words = lowerToSPIRV(b.build());
    const capabilities = disassemble(words)
      .filter((i) => i.opcode === Op.Capability)
      .map((i) => i.operands[0]);
    t.ok(capabilities.includes(Capability.StorageBuffer8BitAccess));
    t.ok(formatDisassembly(words).includes('SPV_KHR_8bit_storage'));
  });
  it('has the required Khronos validator', (t) => {
    t.ok(validator !== null || env.FINO_REQUIRE_SPIRV !== '1', 'install spirv-val when required');
  });
  for (const ir of fixtures()) {
    it(
      `validates ${ir.name}`,
      { skip: validator ? false : 'spirv-val is not installed' },
      async (t) => {
        const { lowerToSPIRV } = await import('internal:kernel/spirv');
        const words = lowerToSPIRV(ir, { names: true });
        await withFile('spv', new Uint8Array(words.buffer), async (path) => {
          const result = await run(validator!, ['--target-env', 'vulkan1.1', path]);
          t.equal(result.code, 0, result.output || 'valid SPIR-V');
        });
      },
    );
  }
});
