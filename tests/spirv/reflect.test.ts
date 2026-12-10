/**
 * SPIR-V compute interface reflection: the entry point, workgroup size,
 * descriptors, and push-constant extent a host checks a pipeline against.
 */
import { describe, it } from 'fino:test/test';
import { E, KernelBuilder, vt } from 'internal:kernel/ir';
import { lowerToSPIRV } from 'internal:kernel/spirv';
import {
  BuiltIn,
  Decoration,
  ExecutionMode,
  ExecutionModel,
  MAGIC,
  Op,
  SpirvBinary,
  SpirvModule,
  StorageClass,
  reflectCompute,
} from 'internal:spirv';

/** A module with one entry point whose body only returns; `decorate` adds globals. */
function module(
  options: {
    entry?: string;
    model?: number;
    localSize?: [number, number, number] | null;
    decorate?: (m: SpirvModule) => void;
  } = {},
): Uint32Array {
  const m = new SpirvModule();
  const voidT = m.typeVoid();
  options.decorate?.(m);
  const main = m.beginFunction(voidT, m.typeFunction(voidT));
  main.label();
  main.emitVoid(Op.Return);
  main.end();
  m.entryPoint(options.model ?? ExecutionModel.GLCompute, main.id, options.entry ?? 'main', []);
  if (options.localSize !== null) {
    m.executionMode(main.id, ExecutionMode.LocalSize, ...(options.localSize ?? [8, 4, 2]));
  }
  return m.assemble();
}

/** A storage buffer at `set`, `binding`. */
function storageBuffer(m: SpirvModule, set: number | null, binding: number | null) {
  const u32 = m.typeInt(32, false);
  const block = m.typeStruct([m.typeRuntimeArray(u32)]);
  m.decorate(block, Decoration.Block);
  m.memberDecorate(block, 0, Decoration.Offset, 0);
  const variable = m.globalVariable(
    m.typePointer(StorageClass.StorageBuffer, block),
    StorageClass.StorageBuffer,
  );
  if (set !== null) m.decorate(variable, Decoration.DescriptorSet, set);
  if (binding !== null) m.decorate(variable, Decoration.Binding, binding);
}

/** A push-constant block with members at the given offsets, of the given types. */
function pushBlock(m: SpirvModule, members: [number, number][]) {
  const block = m.typeStruct(members.map(([type]) => type));
  m.decorate(block, Decoration.Block);
  members.forEach(([, offset], index) => m.memberDecorate(block, index, Decoration.Offset, offset));
  m.globalVariable(m.typePointer(StorageClass.PushConstant, block), StorageClass.PushConstant);
}

describe('SPIR-V compute reflection', () => {
  it('reads what the kernel lowering declares', (t) => {
    const b = new KernelBuilder('saxpy', [64, 2, 1]);
    b.buffer('x', vt('f32'), 'read');
    b.buffer('y', vt('f32', 4), 'readwrite');
    b.buffer('z', vt('u32'), 'write');
    const n = b.param('n');
    const a = b.param('a', 'f32');
    b.gridStride(n, (i) => b.store('z', i, E.cast(vt('u32'), E.mul(E.load('x', i), a))));
    const shape = reflectCompute(lowerToSPIRV(b.build()), 'saxpy');
    t.equal(shape.entry, 'saxpy');
    t.deepEqual(shape.workgroup, [64, 2, 1]);
    t.deepEqual(
      shape.descriptors.map(({ set, binding, storageClass }) => [set, binding, storageClass]),
      [0, 1, 2].map((binding) => [0, binding, StorageClass.StorageBuffer]),
    );
    t.equal(shape.pushConstantBytes, 8, 'two 4-byte parameters');
    t.ok(Object.isFrozen(shape) && Object.isFrozen(shape.descriptors));
  });

  it('reports no descriptors or push constants for a kernel without them', (t) => {
    const shape = reflectCompute(
      lowerToSPIRV(new KernelBuilder('nothing', [1, 1, 1]).build()),
      'nothing',
    );
    t.deepEqual(shape.descriptors, []);
    t.equal(shape.pushConstantBytes, 0);
    t.deepEqual(shape.workgroup, [1, 1, 1]);
  });

  it('sizes push-constant blocks from member offsets, vectors, and arrays', (t) => {
    const words = module({
      decorate(m) {
        const f32 = m.typeFloat(32);
        const vec3 = m.typeVector(f32, 3);
        const array = m.typeArray(m.typeInt(32, false), m.constU32(5));
        m.decorate(array, Decoration.ArrayStride, 16);
        pushBlock(m, [
          [f32, 0],
          [array, 16],
          [vec3, 96],
        ]);
      },
    });
    // The vec3 at 96 ends at 108, after the 80-byte array that ends at 96.
    t.equal(reflectCompute(words, 'main').pushConstantBytes, 108);
  });

  it('sizes push-constant matrices from their member layout', (t) => {
    /** A block holding a 3-column matrix of 4-float columns, at offset 0. */
    const words = (layout: (m: SpirvModule, block: number) => void) =>
      module({
        decorate(m) {
          const matrix = m.typeMatrix(m.typeVector(m.typeFloat(32), 4), 3);
          const block = m.typeStruct([matrix]);
          m.decorate(block, Decoration.Block);
          m.memberDecorate(block, 0, Decoration.Offset, 0);
          layout(m, block);
          m.globalVariable(
            m.typePointer(StorageClass.PushConstant, block),
            StorageClass.PushConstant,
          );
        },
      });
    const columnMajor = words((m, block) => {
      m.memberDecorate(block, 0, Decoration.ColMajor);
      m.memberDecorate(block, 0, Decoration.MatrixStride, 16);
    });
    // Two whole 16-byte column strides, then a last column of four floats.
    t.equal(reflectCompute(columnMajor, 'main').pushConstantBytes, 48);
    const rowMajor = words((m, block) => {
      m.memberDecorate(block, 0, Decoration.RowMajor);
      m.memberDecorate(block, 0, Decoration.MatrixStride, 16);
    });
    // Four rows of three floats each: three whole strides, then twelve bytes.
    t.equal(reflectCompute(rowMajor, 'main').pushConstantBytes, 60);
    t.throws(
      () =>
        reflectCompute(
          words(() => {}),
          'main',
        ),
      /push-constant matrix %\d+ has no MatrixStride/,
    );
  });

  it('collects descriptors in set and binding order', (t) => {
    const words = module({
      decorate(m) {
        storageBuffer(m, 1, 0);
        storageBuffer(m, 0, 3);
        storageBuffer(m, 0, 1);
      },
    });
    t.deepEqual(
      reflectCompute(words, 'main').descriptors.map(({ set, binding }) => [set, binding]),
      [
        [0, 1],
        [0, 3],
        [1, 0],
      ],
    );
  });

  it('lets a WorkgroupSize constant override LocalSize', (t) => {
    const words = module({
      decorate(m) {
        const u32 = m.typeInt(32, false);
        const size = m.constComposite(m.typeVector(u32, 3), [
          m.constU32(32),
          m.constU32(2),
          m.constU32(1),
        ]);
        m.decorate(size, Decoration.BuiltIn, BuiltIn.WorkgroupSize);
      },
    });
    t.deepEqual(reflectCompute(words, 'main').workgroup, [32, 2, 1]);
  });

  it('reads only the declarations before the first function body', (t) => {
    // A function body it would choke on is never read.
    const words = Uint32Array.of(...module(), (5 << 16) | Op.Nop);
    t.deepEqual(reflectCompute(words, 'main').workgroup, [8, 4, 2]);
  });

  it('refuses modules it cannot describe exactly', (t) => {
    t.throws(() => reflectCompute(module(), 'other'), /no entry point named other/);
    t.throws(
      () => reflectCompute(module({ model: ExecutionModel.Fragment }), 'main'),
      /not a compute shader/,
    );
    t.throws(() => reflectCompute(module({ localSize: null }), 'main'), /no workgroup size/);
    t.throws(
      () => reflectCompute(module({ decorate: (m) => storageBuffer(m, 0, null) }), 'main'),
      /no descriptor set and binding/,
    );
    t.throws(
      () =>
        reflectCompute(
          module({
            decorate(m) {
              const u32 = m.typeInt(32, false);
              const block = m.typeStruct([u32]);
              m.globalVariable(
                m.typePointer(StorageClass.PushConstant, block),
                StorageClass.PushConstant,
              );
            },
          }),
          'main',
        ),
      /has no Offset/,
    );
    t.throws(
      () =>
        reflectCompute(
          module({
            decorate(m) {
              // An array without an ArrayStride has no defined size.
              const array = m.typeArray(m.typeInt(32, false), m.constU32(2));
              pushBlock(m, [[array, 0]]);
            },
          }),
          'main',
        ),
      /no static size/,
    );
    t.throws(() => reflectCompute(Uint32Array.of(0x07230203, 0x10300, 0, 1), 'main'), /header/);
    t.throws(() => reflectCompute(Uint32Array.of(1, 2, 3, 4, 5), 'main'), /magic/);
    const truncated = Uint32Array.of(0x07230203, 0x10300, 0, 10, 0, (5 << 16) | Op.Capability, 1);
    t.throws(() => reflectCompute(truncated, 'main'), /past end/);
  });

  it('SpirvBinary parses header once and supports instructions, reflect, disasm, and countOp', (t) => {
    const words = module({
      entry: 'kernel_main',
      localSize: [8, 2, 1],
      decorate(m) {
        const u32 = m.typeInt(32, false);
        pushBlock(m, [[u32, 0]]);
      },
    });
    const bin = new SpirvBinary(words);
    t.equal(bin.magic, MAGIC);
    t.ok(bin.bound > 0);
    const insts = [...bin.instructions()];
    t.deepEqual(insts, bin.disassemble());
    t.ok(bin.countOp(Op.Return) >= 1);
    t.match(bin.formatDisassembly(), /EntryPoint.*"kernel_main"/);
    const reflected = bin.reflectCompute('kernel_main');
    t.deepEqual(reflected.workgroup, [8, 2, 1]);
    t.equal(reflected.pushConstantBytes, 4);
    t.throws(() => new SpirvBinary(Uint32Array.of(1, 2, 3, 4)), /header/);
    t.throws(() => new SpirvBinary(Uint32Array.of(1, 2, 3, 4, 5)), /magic/);
  });
});
