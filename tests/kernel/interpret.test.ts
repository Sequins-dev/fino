/**
 * The kernel IR interpreter: defined semantics, refused undefined behaviour,
 * and agreement with a real device on the shared fixtures.
 */
import { describe, it } from 'fino:test/test';
import { env } from 'fino:process';
import { E, KernelBuilder, packParams, vt, type Expr, type ValType } from 'internal:kernel/ir';
import { KernelFault, interpretKernel } from 'internal:kernel/interpret';
import { lowerToMSL } from 'internal:kernel/msl';
import { openDevice } from 'internal:metal';
import { fixtures } from './fixtures.ts';

type Typed = Float32Array | Float16Array | Int32Array | Uint32Array | Uint16Array | Uint8Array;

interface Asserts {
  throws(fn: () => unknown, expected: RegExp, message?: string): void;
}

function storage(type: ValType, length: number): Typed {
  const n = length * type.lanes;
  switch (type.scalar) {
    case 'f32':
      return new Float32Array(n);
    case 'f16':
      return new Float16Array(n);
    case 'bf16':
      return new Uint16Array(n);
    case 'i32':
      return new Int32Array(n);
    case 'u32':
      return new Uint32Array(n);
    default:
      return new Uint8Array(n);
  }
}

/**
 * Evaluate expressions in one thread, storing each at its own output index.
 * `input`, when given, is readable as buffer `x` of type `inType`.
 */
function evaluate(
  out: ValType,
  build: (x: Expr) => Expr[],
  input?: { data: Typed; type: ValType },
): number[] {
  const b = new KernelBuilder('probe', [1, 1, 1]);
  if (input) b.buffer('x', input.type, 'read');
  b.buffer('out', out, 'write');
  const values = build(E.load('x', E.u32(0)));
  values.forEach((value, i) => b.store('out', E.u32(i), value));
  const result = storage(out, values.length);
  const buffers: Record<string, Typed> = { out: result };
  if (input) buffers.x = input.data;
  interpretKernel(b.build(), { groups: [1, 1, 1], buffers });
  return Array.from(result);
}

/** Expect a kernel over a 64-element u32 buffer `out` to fault with `pattern`. */
function faults(
  t: Asserts,
  pattern: RegExp,
  build: (b: KernelBuilder) => void,
  wg: [number, number, number] = [1, 1, 1],
  groups: [number, number, number] = [1, 1, 1],
): void {
  const b = new KernelBuilder('faulty', wg);
  b.buffer('out', u32, 'readwrite');
  build(b);
  const ir = b.build();
  t.throws(() => interpretKernel(ir, { groups, buffers: { out: new Uint32Array(64) } }), pattern);
}

/** Whether two results agree to within a couple of units in the last place. */
function close(a: number, b: number): boolean {
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) && Number.isNaN(b);
  return Math.abs(a - b) <= 2 ** -21 * Math.max(Math.abs(a), Math.abs(b), 1);
}

const f32 = vt('f32');
const i32 = vt('i32');
const u32 = vt('u32');
const u8 = vt('u8');
const bool = vt('bool');

describe('kernel IR interpreter', () => {
  it('rounds every f32 and f16 step to nearest even', (t) => {
    t.deepEqual(
      evaluate(f32, () => [E.add(E.f32(0.1), E.f32(0.2))]),
      [Math.fround(Math.fround(0.1) + Math.fround(0.2))],
    );
    const half = vt('f16');
    t.deepEqual(
      evaluate(half, () => [
        E.add(E.const(half, 2048), E.const(half, 1)),
        E.add(E.const(half, 2048), E.const(half, 3)),
        E.cast(half, E.f32(70000)),
      ]),
      [2048, 2052, Infinity],
      'f16 spacing at 2048 is 2, ties go to even, and overflow is infinite',
    );
  });

  it('wraps i32 and u32 and computes the high product word', (t) => {
    t.deepEqual(
      evaluate(i32, () => [
        E.add(E.i32(2147483647), E.i32(1)),
        E.mul(E.i32(65536), E.i32(65536)),
        E.bin('shr', E.i32(-8), E.i32(1)),
      ]),
      [-2147483648, 0, -4],
    );
    t.deepEqual(
      evaluate(u32, () => [
        E.sub(E.u32(0), E.u32(1)),
        E.bin('mulhi', E.u32(0xffffffff), E.u32(0xffffffff)),
        E.bin('shr', E.u32(0x80000000), E.u32(31)),
      ]),
      [4294967295, 0xfffffffe, 1],
    );
  });

  it('takes the dividend sign for remainders and truncates division', (t) => {
    t.deepEqual(
      evaluate(f32, () => [E.mod(E.f32(-7), E.f32(3)), E.mod(E.f32(7), E.f32(-3))]),
      [-1, 1],
    );
    t.deepEqual(
      evaluate(i32, () => [E.mod(E.i32(-7), E.i32(3)), E.div(E.i32(-7), E.i32(2))]),
      [-1, -3],
    );
  });

  it('rounds halves to even', (t) => {
    const rounded = evaluate(f32, () =>
      [0.5, 1.5, 2.5, -0.5, -2.5, 2.4, -2.6].map((v) => E.call('round', E.f32(v))),
    );
    t.deepEqual(rounded, [0, 2, 2, -0, -2, 2, -3]);
    t.ok(Object.is(rounded[3], -0), 'rounding -0.5 keeps the sign of zero');
  });

  it('treats NaN as unequal to everything, itself included', (t) => {
    const input = { data: new Float32Array([NaN]), type: f32 };
    t.deepEqual(
      evaluate(bool, (x) => [E.ne(x, x), E.eq(x, x), E.lt(x, E.f32(0)), E.cast(bool, x)], input),
      [1, 0, 0, 1],
    );
  });

  it('converts integers by the source signedness and narrows by truncation', (t) => {
    const byte = { data: new Uint8Array([255]), type: u8 };
    t.deepEqual(
      evaluate(i32, (x) => [E.cast(i32, x)], byte),
      [255],
    );
    t.deepEqual(
      evaluate(u8, () => [E.cast(u8, E.u32(0x1ff)), E.cast(u8, E.i32(-1))]),
      [255, 255],
    );
    t.deepEqual(
      evaluate(i32, () => [E.cast(i32, E.f32(-2.9)), E.cast(i32, E.u32(0xffffffff))]),
      [-2, -1],
    );
  });

  it('rounds bf16 conversions to nearest even and stores the high half', (t) => {
    const bf16 = vt('bf16');
    const bits = evaluate(bf16, () => [
      E.cast(bf16, E.f32(1 + 2 ** -8)),
      E.cast(bf16, E.f32(1 + 3 * 2 ** -9)),
      E.cast(bf16, E.f32(-2)),
    ]);
    t.deepEqual(bits, [0x3f80, 0x3f81, 0xc000], 'a tie rounds to the even mantissa');
    const stored = { data: new Uint16Array([0x3f81]), type: bf16 };
    t.deepEqual(
      evaluate(f32, (x) => [E.cast(f32, x)], stored),
      [1.0078125],
    );
  });

  it('broadcasts a scalar operand across a vector and selects lane by lane', (t) => {
    const v4 = vt('f32', 4);
    const input = { data: new Float32Array([1, -2, 3, -4]), type: v4 };
    const zero = E.const(v4, 0);
    t.deepEqual(
      evaluate(v4, (v) => [E.mul(v, E.f32(2)), E.select(E.gt(v, zero), v, zero)], input),
      [2, -4, 6, -8, 1, 0, 3, 0],
    );
    t.deepEqual(
      evaluate(vt('u32', 2), () => [
        E.bitcast(vt('u32', 2), E.vec(vt('f32', 2), [E.f32(1), E.f32(-2)])),
      ]),
      [0x3f800000, 0xc0000000],
    );
  });

  it('evaluates both arms of a select, as SPIR-V does', (t) => {
    const b = new KernelBuilder('both_arms', [1, 1, 1]);
    b.buffer('small', u32, 'read');
    b.buffer('out', u32, 'write');
    b.store('out', E.u32(0), E.select(E.bool(true), E.u32(1), E.load('small', E.u32(5))));
    const ir = b.build();
    t.throws(
      () =>
        interpretKernel(ir, {
          groups: [1, 1, 1],
          buffers: { small: new Uint32Array(1), out: new Uint32Array(1) },
        }),
      /index 5 is outside 'small' \(length 1\)/,
    );
  });

  it('reports builtins for a multi-dimensional dispatch', (t) => {
    const b = new KernelBuilder('ids', [2, 2, 1]);
    b.buffer('out', vt('u32', 4), 'write');
    const flat = E.add(
      E.builtin('globalId', 0),
      E.mul(E.builtin('globalId', 1), E.builtin('globalSize', 0)),
    );
    b.store(
      'out',
      flat,
      E.vec(vt('u32', 4), [
        E.builtin('localId', 0),
        E.builtin('localId', 1),
        E.builtin('groupId', 0),
        E.builtin('numGroups', 1),
      ]),
    );
    const out = new Uint32Array(6 * 4 * 4);
    interpretKernel(b.build(), { groups: [3, 2, 1], buffers: { out } });
    // Global thread (5, 3): local (1, 1), group (2, 1), and two groups along y.
    const at = (3 * 6 + 5) * 4;
    t.deepEqual(Array.from(out.subarray(at, at + 4)), [1, 1, 2, 2]);
  });

  it('runs workgroup reductions through shared memory and barriers', (t) => {
    const b = new KernelBuilder('tree_sum', [8, 1, 1]);
    b.buffer('input', f32, 'read');
    b.buffer('output', f32, 'write');
    b.shared('scratch', 'f32', 8);
    const lid = E.builtin('localId');
    b.shstore('scratch', lid, E.load('input', E.builtin('globalId')));
    b.barrier();
    for (const stride of [4, 2, 1]) {
      b.if(E.lt(lid, E.u32(stride)), () => {
        const other = E.shload('scratch', E.add(lid, E.u32(stride)));
        b.shstore('scratch', lid, E.add(E.shload('scratch', lid), other));
      });
      b.barrier();
    }
    b.if(E.eq(lid, E.u32(0)), () => {
      b.store('output', E.builtin('groupId'), E.shload('scratch', E.u32(0)));
    });
    const input = new Float32Array(Array.from({ length: 24 }, (_, i) => i));
    const output = new Float32Array(3);
    interpretKernel(b.build(), { groups: [3, 1, 1], buffers: { input, output } });
    t.deepEqual(Array.from(output), [28, 92, 156]);
  });

  it('combines the lanes of a subgroup that reach an operation together', (t) => {
    for (const subgroupSize of [4, 8]) {
      const b = new KernelBuilder('lanes', [8, 1, 1]);
      b.require({ subgroups: true });
      b.buffer('out', u32, 'write');
      const lane = E.builtin('laneId');
      b.var('sum', u32, E.subgroup('add', E.add(lane, E.u32(1))));
      // Only the even lanes take part in the second operation.
      b.if(E.eq(E.mod(lane, E.u32(2)), E.u32(0)), () => {
        b.assign('sum', E.add(E.var('sum'), E.mul(E.subgroup('max', lane), E.u32(100))));
      });
      b.store('out', E.builtin('localId'), E.var('sum'));
      const out = new Uint32Array(8);
      interpretKernel(b.build(), { groups: [1, 1, 1], buffers: { out }, subgroupSize });
      const total = (subgroupSize * (subgroupSize + 1)) / 2;
      const expected = Array.from({ length: 8 }, (_, i) =>
        (i % subgroupSize) % 2 === 0 ? total + (subgroupSize - 2) * 100 : total,
      );
      t.deepEqual(Array.from(out), expected, `subgroup size ${subgroupSize}`);
    }
  });

  it('accumulates atomics from every thread', (t) => {
    const atomic = fixtures().find((ir) => ir.name === 'atomic_sum')!;
    const out = new Uint32Array(2);
    interpretKernel(atomic, { groups: [4, 1, 1], buffers: { output: out.subarray(1) } });
    t.deepEqual(Array.from(out), [0, 128], 'the binding may start inside a larger buffer');
  });

  it('packs parameters exactly as a launch does', (t) => {
    const b = new KernelBuilder('params', [1, 1, 1]);
    b.param('scale', 'f32');
    b.buffer('out', f32, 'write');
    b.store('out', E.u32(0), E.param('scale'));
    const out = new Float32Array(1);
    const ir = b.build();
    interpretKernel(ir, { groups: [1, 1, 1], buffers: { out }, params: { scale: 0.1 } });
    t.equal(out[0], Math.fround(0.1));
    t.throws(
      () => interpretKernel(ir, { groups: [1, 1, 1], buffers: { out } }),
      /missing value for kernel parameter 'scale'/,
    );
  });

  it('refuses out-of-bounds access and buffer races', (t) => {
    faults(t, /index 64 is outside 'out' \(length 64\)/, (b) => {
      b.store('out', E.u32(64), E.u32(1));
    });
    faults(
      t,
      /data race on 'out'\[0\]: thread 1 accesses an element also written by thread 0/,
      (b) => b.store('out', E.u32(0), E.u32(1)),
      [2, 1, 1],
    );
    faults(
      t,
      /data race on 'out'\[0\]: thread 1 accesses an element also written by thread 0/,
      (b) => b.store('out', E.u32(0), E.u32(1)),
      [1, 1, 1],
      [2, 1, 1],
    );
    const first = E.eq(E.builtin('globalId'), E.u32(0));
    faults(
      t,
      /data race on 'out'\[3\]: thread 1 accesses an element written by thread 0/,
      (b) =>
        b.if(
          first,
          () => b.store('out', E.u32(3), E.u32(1)),
          () => b.let('seen', u32, E.load('out', E.u32(3))),
        ),
      [2, 1, 1],
    );
    faults(
      t,
      /data race on 'out'\[0\]: thread 1 accesses an element written plainly by another thread/,
      (b) =>
        b.if(
          first,
          () => b.store('out', E.u32(0), E.u32(1)),
          () => b.atomicAdd('out', E.u32(0), E.u32(1)),
        ),
      [2, 1, 1],
    );
  });

  it('refuses shared-memory races, uninitialised reads, and divergent barriers', (t) => {
    faults(
      t,
      /data race on 'sh'\[0\]/,
      (b) => {
        b.shared('sh', 'u32', 4);
        b.shstore('sh', E.builtin('localId'), E.u32(1));
        b.let('neighbour', u32, E.shload('sh', E.u32(0)));
      },
      [2, 1, 1],
    );
    faults(t, /shared array 'sh' is read at 1 before any write/, (b) => {
      b.shared('sh', 'u32', 4);
      b.shstore('sh', E.u32(0), E.u32(1));
      b.let('stale', u32, E.shload('sh', E.u32(1)));
    });
    const one = E.lt(E.builtin('localId'), E.u32(1));
    faults(
      t,
      /a barrier was not reached by every thread of workgroup 0,0,0 at the same place/,
      (b) => b.if(one, () => b.barrier()),
      [2, 1, 1],
    );
    faults(
      t,
      /a barrier was not reached by every thread/,
      (b) =>
        b.if(
          one,
          () => b.barrier(),
          () => b.barrier(),
        ),
      [2, 1, 1],
    );
  });

  it('refuses undefined arithmetic, conversions, and loops', (t) => {
    const store = (value: Expr) => (b: KernelBuilder) => b.store('out', E.u32(0), value);
    const nan = E.div(E.f32(0), E.f32(0));
    faults(t, /integer division by zero/, store(E.div(E.u32(1), E.u32(0))));
    faults(t, /integer remainder by zero/, store(E.mod(E.u32(1), E.u32(0))));
    faults(t, /i32 div overflows/, store(E.cast(u32, E.div(E.i32(-2147483648), E.i32(-1)))));
    faults(t, /shift by 32 is at least the 32-bit width/, store(E.bin('shl', E.u32(1), E.u32(32))));
    faults(
      t,
      /addition leaves the u8 range/,
      store(E.cast(u32, E.add(E.const(u8, 200), E.const(u8, 100)))),
    );
    faults(t, /converting NaN to u32 is undefined/, store(E.cast(u32, nan)));
    faults(t, /converting -1 to u32 is undefined/, store(E.cast(u32, E.f32(-1))));
    faults(t, /converting 4294967296 to u32/, store(E.cast(u32, E.f32(2 ** 32))));
    faults(t, /max of NaN is undefined/, store(E.cast(u32, E.max(nan, E.f32(1)))));
    faults(
      t,
      /clamp of NaN is undefined/,
      store(E.cast(u32, E.call('clamp', nan, E.f32(0), E.f32(1)))),
    );
    faults(t, /pow\(-2, 2\) is undefined/, store(E.cast(u32, E.call('pow', E.f32(-2), E.f32(2)))));
    faults(t, /pow\(0, 0\) is undefined/, store(E.cast(u32, E.call('pow', E.f32(0), E.f32(0)))));
    const call = (fn: 'log' | 'sqrt' | 'rsqrt', x: number) =>
      store(E.cast(u32, E.mul(E.call(fn, E.f32(x)), E.f32(0))));
    faults(t, /log\(0\) is undefined/, call('log', 0));
    faults(t, /log\(-1\) is undefined/, call('log', -1));
    faults(t, /sqrt\(-1\) is undefined/, call('sqrt', -1));
    faults(t, /rsqrt\(0\) is undefined/, call('rsqrt', 0));
    faults(
      t,
      /float remainder by zero is undefined/,
      store(E.cast(u32, E.mod(E.f32(1), E.f32(0)))),
    );
    faults(t, /i32 neg of -2\^31 overflows/, store(E.cast(u32, E.un('neg', E.i32(-2147483648)))));
    faults(t, /loop counter 'k' does not advance/, (b) => {
      b.for('k', E.u32(0), E.u32(4), E.u32(0), () => {});
    });
    faults(t, /loop counter 'k' wraps past 2\^32/, (b) => {
      b.for('k', E.u32(0xfffffff0), E.u32(0xffffffff), E.u32(0x20), () => {});
    });
    const bf16 = vt('bf16');
    t.throws(
      () => evaluate(f32, () => [E.cast(f32, E.add(E.const(bf16, 1), E.const(bf16, 1)))]),
      /bf16 is a storage type; cast to f32 before arithmetic/,
    );
  });

  it('flags the shared fixture that relies on a negative pow base', (t) => {
    const math = fixtures().find((ir) => ir.name === 'scalar_math')!;
    let fault: unknown;
    try {
      interpretKernel(math, { groups: [1, 1, 1], buffers: { output: new Float32Array(3) } });
    } catch (error) {
      fault = error;
    }
    t.ok(fault instanceof KernelFault, 'a KernelFault');
    t.match(String(fault), /kernel 'scalar_math': pow\(-3\.5, 2\) is undefined/);
  });

  it('validates its own options', (t) => {
    const copy = fixtures()[0]!;
    const params = { count: 1 };
    t.throws(
      () =>
        interpretKernel(copy, {
          groups: [1, 1, 1],
          buffers: { input: new Float32Array(1) },
          params,
        }),
      /no memory for buffer 'output'/,
    );
    t.throws(
      () =>
        interpretKernel(copy, {
          groups: [1, 1, 1],
          buffers: { input: new Uint8Array(3), output: new Float32Array(1) },
          params,
        }),
      /buffer 'input' is not a whole number of 4-byte elements/,
    );
    t.throws(
      () =>
        interpretKernel(copy, {
          groups: [1, 1] as unknown as [number, number, number],
          buffers: {},
          params,
        }),
      /groups must be three non-negative integers/,
    );
    t.throws(
      () => interpretKernel(copy, { groups: [1, 1, 1], buffers: {}, params, subgroupSize: 0 }),
      /subgroupSize must be a positive integer/,
    );
  });

  it('agrees with Metal on the shared fixtures it can run', async (t) => {
    using device = openDevice();
    if (!device) {
      t.ok(env.FINO_REQUIRE_METAL_DEVICE !== '1', 'Metal device is required');
      return;
    }
    const kernels = fixtures();
    const cases: {
      name: string;
      groups: [number, number, number];
      sizes: Record<string, number>;
      params?: Record<string, number>;
    }[] = [
      {
        name: 'copy_values',
        groups: [2, 1, 1],
        params: { count: 50 },
        sizes: { input: 50, output: 50 },
      },
      { name: 'shared_sum', groups: [3, 1, 1], sizes: { output: 3 } },
      { name: 'vector_math', groups: [1, 1, 1], sizes: { input: 32, output: 32 } },
      { name: 'vector_values', groups: [1, 1, 1], sizes: { output: 2 } },
      { name: 'conversions', groups: [1, 1, 1], sizes: { bytes: 4, floats: 1, wide: 1, flags: 4 } },
    ];
    using queue = device.createQueue();
    for (const c of cases) {
      const ir = kernels.find((kernel) => kernel.name === c.name)!;
      const host: Record<string, Typed> = {};
      const gpu = ir.buffers.map((binding) => {
        const data = storage(binding.elem, c.sizes[binding.name]!);
        // Small sign-varying values; NaN and a high byte for the conversion probe.
        for (let i = 0; i < data.length; i++) {
          data[i] = binding.name === 'floats' ? NaN : binding.name === 'bytes' ? 255 : (i % 7) - 3;
        }
        host[binding.name] = data;
        const buffer = device.allocate(data.byteLength);
        new Uint8Array(buffer.view()).set(
          new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        );
        return buffer;
      });
      try {
        using pipeline = await device.compile(lowerToMSL(ir), ir.name);
        await queue.submit([
          {
            pipeline,
            buffers: gpu,
            ...(ir.params.length > 0 ? { bytes: packParams(ir.params, c.params ?? {}) } : {}),
            threadgroups: c.groups,
            threadsPerThreadgroup: ir.wg,
          },
        ]);
        interpretKernel(ir, { groups: c.groups, buffers: host, params: c.params ?? {} });
        ir.buffers.forEach((binding, i) => {
          if (binding.access === 'read') return;
          const want = host[binding.name]!;
          const got = storage(binding.elem, c.sizes[binding.name]!);
          new Uint8Array(got.buffer).set(new Uint8Array(gpu[i]!.view()));
          const agree = Array.from(want).every((value, k) => close(value, got[k]!));
          t.ok(agree, `${c.name}: ${binding.name} ${Array.from(got)} vs ${Array.from(want)}`);
        });
      } finally {
        for (const buffer of gpu) buffer.close();
      }
    }
  });
});
