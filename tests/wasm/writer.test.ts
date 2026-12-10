/**
 * internal:wasm/writer emits modules V8 accepts and runs as written: types,
 * memories, imports, exports, control flow, constants at their encoding
 * edges, core and SIMD memory access, lanes, shuffles, and relaxed SIMD; and
 * it refuses malformed bodies before the engine sees them.
 */
import { describe, it } from 'fino:test/test';
import { PLAIN_INSTRUCTIONS, WasmModule } from 'internal:wasm/writer';

type Fn = (...args: number[]) => number;

function instantiate(module: WasmModule, imports: WebAssembly.Imports = {}): Record<string, Fn> {
  const bytes = module.encode();
  return new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource), imports)
    .exports as unknown as Record<string, Fn>;
}

describe('internal:wasm/writer — modules', () => {
  it('runs arithmetic, locals, and calls', (t) => {
    const module = new WasmModule();
    const square = module.function(null, ['i32'], ['i32'], (c) => c.get(0).get(0).op('i32.mul'));
    module.function('sumSquares', ['i32', 'i32'], ['i32'], (c) => {
      const s = c.local('i32');
      c.get(0).call(square).set(s);
      c.get(s).get(1).call(square).op('i32.add');
    });
    const { sumSquares } = instantiate(module);
    t.equal(sumSquares!(3, 4), 25);
    t.equal(module.type(['i32'], ['i32']), 0, 'types are shared');
  });

  it('encodes constants at their LEB128 and IEEE edges', (t) => {
    const module = new WasmModule();
    const values = [0, -1, 63, 64, -64, -65, 0x7fffffff, -0x80000000];
    values.forEach((v, i) => module.function(`i${i}`, [], ['i32'], (c) => c.i32(v)));
    module.function('wrapped', [], ['i32'], (c) => c.i32(0xffffffff));
    module.function('big', [], ['i64'], (c) => c.i64(-(2n ** 63n)));
    module.function('bigMax', [], ['i64'], (c) => c.i64((1n << 63n) - 1n));
    module.function('bigWrapped', [], ['i64'], (c) => c.i64((1n << 64n) - 1n));
    module.function('f32', [], ['f32'], (c) => c.f32(1.5));
    module.function('f32NegZero', [], ['f32'], (c) => c.f32(-0));
    module.function('f64', [], ['f64'], (c) => c.f64(-0.1));
    module.function('f64Inf', [], ['f64'], (c) => c.f64(-Infinity));
    const e = instantiate(module) as unknown as Record<string, () => number | bigint>;
    values.forEach((v, i) => t.equal(e[`i${i}`]!(), v, `i32.const ${v}`));
    t.equal(e.wrapped!(), -1);
    t.equal(e.big!(), -(2n ** 63n));
    t.equal(e.bigMax!(), (1n << 63n) - 1n);
    t.equal(e.bigWrapped!(), -1n);
    t.equal(e.f32!(), 1.5);
    t.ok(Object.is(e.f32NegZero!(), -0));
    t.equal(e.f64!(), -0.1);
    t.equal(e.f64Inf!(), -Infinity);
  });

  it('loops, branches, and ifs', (t) => {
    const module = new WasmModule();
    module.function('triangle', ['i32'], ['i32'], (c) => {
      const i = c.local('i32');
      const sum = c.local('i32');
      c.for(i, 1, { local: 0 }, 1, () => c.get(sum).get(i).op('i32.add').set(sum));
      c.get(sum);
    });
    module.function('sign', ['i32'], ['i32'], (c) => {
      c.get(0).i32(0).op('i32.lt_s').if('i32').i32(-1).op('else').i32(1).end();
    });
    const { triangle, sign } = instantiate(module);
    t.equal(triangle!(5), 10, '1 + 2 + 3 + 4');
    t.equal(triangle!(0), 0, 'a loop that never runs');
    t.equal(sign!(-3), -1);
    t.equal(sign!(3), 1);
  });

  it('reads and writes an imported shared memory with core and SIMD instructions', (t) => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const module = new WasmModule().importMemory('env', 'memory', {
      initial: 1,
      maximum: 4,
      shared: true,
    });
    // out[0..4] = a[0..4] * b[0..4] + splat(lane 2 of a), all f32x4.
    module.function('madd', ['i32', 'i32', 'i32'], [], (c) => {
      const a = c.local('v128');
      c.get(2);
      c.get(0).mem('v128.load').tee(a);
      c.get(1).mem('v128.load', { align: 0 }).op('f32x4.mul');
      c.get(a).lane('f32x4.extract_lane', 2).op('f32x4.splat').op('f32x4.add');
      c.mem('v128.store');
    });
    module.function('byte', ['i32'], ['i32'], (c) => c.get(0).mem('i32.load8_s', { offset: 3 }));
    const { madd, byte } = instantiate(module, { env: { memory } });
    const f32 = new Float32Array(memory.buffer);
    f32.set([1, 2, 3, 4], 0);
    f32.set([10, 20, 30, 40], 4);
    madd!(0, 16, 32);
    t.deepEqual(Array.from(f32.subarray(8, 12)), [13, 43, 93, 163]);
    new Int8Array(memory.buffer)[103] = -5;
    t.equal(byte!(100), -5);
  });

  it('shuffles, swizzles, and takes relaxed dot products', (t) => {
    const module = new WasmModule().memory({ initial: 1 }, 'memory');
    module.function('reverse', ['i32'], [], (c) => {
      c.get(0).get(0).mem('v128.load').get(0).mem('v128.load');
      c.shuffle([15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]).mem('v128.store');
    });
    // Sum over 16 bytes of signed a times 7-bit b, folded into lane sums.
    module.function('dot', ['i32', 'i32'], ['i32'], (c) => {
      const v = c.local('v128');
      c.get(0).mem('v128.load').get(1).mem('v128.load').v128(new Uint8Array(16));
      c.op('i32x4.relaxed_dot_i8x16_i7x16_add_s').set(v);
      c.get(v).lane('i32x4.extract_lane', 0);
      for (let lane = 1; lane < 4; lane++) c.get(v).lane('i32x4.extract_lane', lane).op('i32.add');
    });
    const e = instantiate(module) as unknown as Record<string, Fn> & { memory: WebAssembly.Memory };
    const bytes = new Int8Array(e.memory.buffer);
    bytes.set(Array.from({ length: 16 }, (_, i) => i));
    e.reverse!(0);
    t.deepEqual(
      Array.from(bytes.subarray(0, 16)),
      Array.from({ length: 16 }, (_, i) => 15 - i),
    );
    bytes.set(
      Array.from({ length: 16 }, (_, i) => i - 8),
      32,
    );
    bytes.set(
      Array.from({ length: 16 }, (_, i) => i),
      48,
    );
    const want = Array.from({ length: 16 }, (_, i) => (i - 8) * i).reduce((a, b) => a + b, 0);
    t.equal(e.dot!(32, 48), want);
  });

  it('knows every listed instruction', (t) => {
    const module = new WasmModule();
    module.function(null, [], [], (c) => {
      for (const name of PLAIN_INSTRUCTIONS) if (name !== 'end' && name !== 'else') c.op(name);
    });
    t.ok(module.encode().length > PLAIN_INSTRUCTIONS.length, 'every name encodes');
  });
});

describe('internal:wasm/writer — refusals', () => {
  it('refuses malformed bodies and modules', (t) => {
    const body = (fn: Parameters<WasmModule['function']>[3]) => () =>
      new WasmModule().function('f', ['i32'], [], fn);
    t.throws(
      body((c) => c.op('i32.frobnicate')),
      /unknown instruction 'i32.frobnicate'/,
    );
    t.throws(
      body((c) => c.get(1)),
      /local 1 is not declared/,
    );
    t.throws(
      body((c) => c.end()),
      /end without a block/,
    );
    t.throws(
      body((c) => c.op('else')),
      /else outside a block/,
    );
    t.throws(
      body((c) => c.br(1)),
      /branch depth 1 is out of range/,
    );
    t.throws(
      body((c) => c.mem('i32.load', { align: 3 })),
      /alignment 2\^3 exceeds its natural 2\^2/,
    );
    t.throws(
      body((c) => c.mem('v128.lode')),
      /unknown memory instruction/,
    );
    t.throws(
      body((c) => c.lane('i32x4.extract_lane', 4)),
      /lane 4 is out of range/,
    );
    t.throws(
      body((c) => c.shuffle([32, ...new Array(15).fill(0)])),
      /lane indices in 0\.\.31/,
    );
    t.throws(
      body((c) => c.v128([1, 2])),
      /16 bytes/,
    );
    t.throws(
      body((c) => c.i32(1.5)),
      /not an integer/,
    );
    t.throws(
      body((c) => c.i32(2 ** 32)),
      /does not fit 32 bits/,
    );
    t.throws(
      body((c) => c.local('i8' as never)),
      /unknown value type/,
    );
    const unclosed = new WasmModule();
    unclosed.function('f', [], [], (c) => c.block());
    t.throws(() => unclosed.encode(), /1 unclosed blocks/);
    const twice = new WasmModule();
    twice.function('f', [], [], () => {});
    t.throws(() => twice.function('f', [], [], () => {}), /'f' is exported twice/);
    t.throws(
      () => new WasmModule().memory({ initial: 1, shared: true }),
      /shared memory needs a maximum/,
    );
    t.throws(() => new WasmModule().memory({ initial: 2, maximum: 1 }), /below its initial/);
    t.throws(
      () => new WasmModule().memory({ initial: 1 }).memory({ initial: 1 }),
      /already has a memory/,
    );
    const late = new WasmModule();
    late.function(null, [], [], () => {});
    t.throws(() => late.importFunction('env', 'f', [], []), /imported before any is defined/);
  });

  it('leaves type errors to the engine validator', (t) => {
    const module = new WasmModule();
    module.function('f', [], ['i32'], (c) => c.f32(1));
    t.throws(
      () => new WebAssembly.Module(module.encode() as BufferSource),
      WebAssembly.CompileError,
    );
  });

  it('imports host functions', (t) => {
    const module = new WasmModule();
    const log = module.importFunction('env', 'twice', ['i32'], ['i32']);
    module.function('run', ['i32'], ['i32'], (c) => c.get(0).call(log).i32(1).op('i32.add'));
    const { run } = instantiate(module, { env: { twice: (x: number) => 2 * x } });
    t.equal(run!(20), 41);
  });
});
