/**
 * internal:kernel/interpret — a reference executor for kernel IR.
 *
 * Runs a kernel on the CPU with the semantics both lowerings agree on, so a
 * template's numerics can be checked on any machine, with or without a GPU.
 * It is an oracle and a debugging tool, not a backend: it executes one thread
 * at a time and is slow by design.
 *
 * Where the target dialects leave behaviour undefined, the interpreter refuses
 * rather than picking an answer, because a kernel that depends on undefined
 * behaviour works on the driver it was written against and nowhere else. Each
 * refusal is a {@link KernelFault} naming the kernel and the thread:
 *
 * - out-of-bounds buffer or shared-array access;
 * - a data race: two threads touching one element, at least one writing,
 *   without a barrier between them for shared memory, or at all for buffers
 *   (a dispatch orders nothing between threads' buffer accesses);
 * - mixing atomic and plain access to one element from different threads;
 * - reading a shared-array element no thread of the workgroup has written;
 * - a barrier not reached by every thread of the workgroup, or reached at
 *   different places;
 * - integer division or remainder by zero, and `i32` overflow on `-x`,
 *   `abs`, or `INT_MIN / -1`;
 * - a float remainder by zero;
 * - a shift by at least the operand's bit width;
 * - `u8` arithmetic leaving `0..255`, since one dialect promotes it to 32 bits;
 * - converting NaN, an infinity, or an out-of-range float to an integer;
 * - `min`, `max`, `clamp`, or a subgroup `min`/`max` of NaN, which
 *   `GLSL.std.450` leaves undefined;
 * - `pow` with a negative base, or a zero base and non-positive exponent;
 * - `log` or `rsqrt` of zero or a negative number, and `sqrt` of a
 *   negative number, which `GLSL.std.450` also leaves undefined;
 * - a loop whose step does not advance it, or whose counter would wrap;
 * - arithmetic on `bf16`, which neither dialect computes portably; `bf16` is
 *   a storage type, converted to `f32` before arithmetic.
 *
 * Defined behaviour follows IEEE 754 and the dialects: `f32` and `f16`
 * operations round to nearest even after every step; `i32` and `u32` wrap;
 * float `mod` takes the dividend's sign; `round` rounds half to even; `ne` is
 * unordered, so NaN differs from everything; `select` evaluates both arms, as
 * SPIR-V does, so a fault in the arm not taken still faults; `bf16` conversion
 * rounds to nearest even the way both lowerings do.
 *
 * Threads of a workgroup run in order until each reaches a barrier, a subgroup
 * operation, or its end. A subgroup operation combines the lanes of one
 * subgroup that reached that same operation, in lane order, so the result of a
 * floating-point subgroup sum is deterministic here even though the order on a
 * device is not.
 *
 * @internal
 */
import type {
  BinOp,
  Builtin,
  Expr,
  KernelIR,
  MathFn,
  ScalarDType,
  Stmt,
  ValType,
} from './ir/types.ts';
import { packParams, scalarBytes, validateKernel } from './ir/types.ts';
import { TypeEnv, checkExpr } from './ir/typing.ts';

/** Undefined behaviour the interpreted kernel would have on a device. */
export class KernelFault extends Error {
  override name = 'KernelFault';
}

/** What to run the kernel over. */
export interface InterpretOptions {
  /** Workgroups along each dimension. */
  groups: readonly [number, number, number];
  /**
   * Memory for each buffer binding, by name. Accessed in place: writes land in
   * the caller's memory. Its byte length must be a whole number of elements.
   */
  buffers: Readonly<Record<string, ArrayBuffer | ArrayBufferView>>;
  /** Scalar parameter values, by name, packed exactly as a launch packs them. */
  params?: Readonly<Record<string, number>>;
  /** Threads per subgroup. Defaults to 32. */
  subgroupSize?: number;
}

type Value = number | number[];

const NONE = -1;
const MANY = -2;
const BUILTINS: readonly Builtin[] = [
  'globalId',
  'localId',
  'groupId',
  'numGroups',
  'globalSize',
  'subgroupSize',
  'subgroupId',
  'laneId',
];

/** A thread's place in the dispatch. */
interface Thread {
  /** Global linear index, used to attribute memory accesses. */
  id: number;
  builtins: Record<Builtin, readonly [number, number, number]>;
  lets: Map<string, Value>;
  vars: Map<string, Value>;
  /** Results of subgroup operations, by operation slot, for the current statement. */
  subgroup: Value[];
  /** The shared arrays of this thread's workgroup. */
  shared: Map<string, Memory>;
}

/** Why a thread stopped before finishing. */
type Wait =
  | { kind: 'barrier'; at: number }
  | { kind: 'subgroup'; at: number; op: 'add' | 'min' | 'max'; type: ValType; value: Value };

type Run = (thread: Thread) => Generator<Wait, void, Value>;
type Eval = (thread: Thread) => Value;

/** Tracks which threads touched each element, to find races. */
class AccessLog {
  readonly writer: Int32Array;
  readonly reader: Int32Array;
  readonly atomic: Int32Array;
  constructor(length: number) {
    this.writer = new Int32Array(length).fill(NONE);
    this.reader = new Int32Array(length).fill(NONE);
    this.atomic = new Int32Array(length).fill(NONE);
  }
  reset(): void {
    this.writer.fill(NONE);
    this.reader.fill(NONE);
    this.atomic.fill(NONE);
  }
  /** The conflicting access, or null. */
  read(index: number, thread: number): string | null {
    const writer = this.writer[index]!;
    if (writer !== NONE && writer !== thread) return `written by thread ${writer}`;
    if (other(this.atomic[index]!, thread)) return 'updated atomically by another thread';
    this.reader[index] = merge(this.reader[index]!, thread);
    return null;
  }
  write(index: number, thread: number): string | null {
    const writer = this.writer[index]!;
    if (writer !== NONE && writer !== thread) return `also written by thread ${writer}`;
    if (other(this.reader[index]!, thread)) return 'read by another thread';
    if (other(this.atomic[index]!, thread)) return 'updated atomically by another thread';
    this.writer[index] = thread;
    return null;
  }
  atomicAdd(index: number, thread: number): string | null {
    if (other(this.writer[index]!, thread)) return 'written plainly by another thread';
    if (other(this.reader[index]!, thread)) return 'read plainly by another thread';
    this.atomic[index] = merge(this.atomic[index]!, thread);
    return null;
  }
}

/** Whether a recorded accessor includes a thread other than `thread`. */
function other(recorded: number, thread: number): boolean {
  return recorded !== NONE && recorded !== thread;
}

function merge(recorded: number, thread: number): number {
  return recorded === NONE || recorded === thread ? thread : MANY;
}

/** One buffer binding or shared array: typed storage plus its access log. */
interface Memory {
  name: string;
  /** Scalar type stored, and lanes per element. */
  type: ValType;
  read(index: number): Value;
  write(index: number, value: Value): void;
  length: number;
  log: AccessLog;
}

/** Run `ir` to completion over `options`, mutating its buffers in place. */
export function interpretKernel(ir: KernelIR, options: InterpretOptions): void {
  validateKernel(ir);
  const subgroupSize = options.subgroupSize ?? 32;
  if (!Number.isSafeInteger(subgroupSize) || subgroupSize < 1) {
    throw new RangeError('subgroupSize must be a positive integer');
  }
  const groups = options.groups;
  if (groups.length !== 3 || groups.some((n) => !Number.isSafeInteger(n) || n < 0)) {
    throw new RangeError('groups must be three non-negative integers');
  }
  const params = readParams(ir, options.params ?? {});
  const buffers = new Map(
    ir.buffers.map((binding) => {
      const memory = options.buffers[binding.name];
      if (memory === undefined) throw new Error(`no memory for buffer '${binding.name}'`);
      return [binding.name, bufferMemory(binding.name, binding.elem, memory)];
    }),
  );
  const body = new Compiler(ir, params, buffers).block(ir.body, new TypeEnv(ir));

  const [wx, wy, wz] = ir.wg;
  const size = wx * wy * wz;
  for (let gz = 0; gz < groups[2]; gz++) {
    for (let gy = 0; gy < groups[1]; gy++) {
      for (let gx = 0; gx < groups[0]; gx++) {
        const group = gx + gy * groups[0] + gz * groups[0] * groups[1];
        const shared = new Map(
          ir.shared.map((decl) => [decl.name, sharedMemory(decl.name, decl.elem, decl.length)]),
        );
        const threads: Thread[] = [];
        for (let local = 0; local < size; local++) {
          const lid = [local % wx, Math.floor(local / wx) % wy, Math.floor(local / (wx * wy))];
          const gid = [gx * wx + lid[0]!, gy * wy + lid[1]!, gz * wz + lid[2]!];
          threads.push({
            id: group * size + local,
            builtins: {
              globalId: [gid[0]!, gid[1]!, gid[2]!],
              localId: [lid[0]!, lid[1]!, lid[2]!],
              groupId: [gx, gy, gz],
              numGroups: [groups[0], groups[1], groups[2]],
              globalSize: [groups[0] * wx, groups[1] * wy, groups[2] * wz],
              subgroupSize: [subgroupSize, subgroupSize, subgroupSize],
              subgroupId: repeat(Math.floor(local / subgroupSize)),
              laneId: repeat(local % subgroupSize),
            },
            lets: new Map(),
            vars: new Map(),
            subgroup: [],
            shared,
          });
        }
        runGroup(ir, threads, subgroupSize, shared, body);
      }
    }
  }
}

function repeat(n: number): readonly [number, number, number] {
  return [n, n, n];
}

/** Run one workgroup's threads until all finish. */
function runGroup(
  ir: KernelIR,
  threads: Thread[],
  subgroupSize: number,
  shared: Map<string, Memory>,
  body: Run,
): void {
  const runs = threads.map((thread) => body(thread));
  const waits: (Wait | null)[] = threads.map(() => null);
  const done = threads.map(() => false);
  const resume: (Value | undefined)[] = threads.map(() => undefined);
  for (;;) {
    for (let t = 0; t < threads.length; t++) {
      if (done[t] || waits[t]) continue;
      const step = runs[t]!.next(resume[t] as Value);
      resume[t] = undefined;
      if (step.done) done[t] = true;
      else waits[t] = step.value;
    }
    if (done.every(Boolean)) return;

    // Subgroup operations complete among the lanes waiting at them.
    const pending = new Map<string, number[]>();
    waits.forEach((wait, t) => {
      if (wait?.kind !== 'subgroup') return;
      const key = `${Math.floor(t / subgroupSize)}:${wait.at}`;
      const lanes = pending.get(key);
      if (lanes) lanes.push(t);
      else pending.set(key, [t]);
    });
    if (pending.size > 0) {
      for (const lanes of pending.values()) {
        const first = waits[lanes[0]!] as Extract<Wait, { kind: 'subgroup' }>;
        const values = lanes.map((t) => (waits[t] as typeof first).value);
        const result = reduceLanes(ir, threads[lanes[0]!]!, first.op, first.type, values);
        for (const t of lanes) {
          resume[t] = result;
          waits[t] = null;
        }
      }
      continue;
    }

    // Every unfinished thread is at a barrier: they must all be at the same one.
    const at = new Set<number>();
    waits.forEach((wait) => {
      if (wait) at.add(wait.at);
    });
    const finished = done.filter(Boolean).length;
    if (finished > 0 || at.size > 1) {
      throw new KernelFault(
        `kernel '${ir.name}': a barrier was not reached by every thread of workgroup ` +
          `${threads[0]!.builtins.groupId.join(',')} at the same place`,
      );
    }
    for (const memory of shared.values()) memory.log.reset();
    waits.fill(null);
  }
}

function reduceLanes(
  ir: KernelIR,
  thread: Thread,
  op: 'add' | 'min' | 'max',
  type: ValType,
  values: Value[],
): Value {
  const fault = (message: string) => new KernelFault(`kernel '${ir.name}': ${message}`);
  const combine = (a: number, b: number): number => {
    if (op === 'add') return arith(type.scalar, 'add', a, b, fault);
    if (Number.isNaN(a) || Number.isNaN(b)) {
      throw fault(`subgroup ${op} of NaN in thread ${thread.id} is undefined`);
    }
    return op === 'min' ? Math.min(a, b) : Math.max(a, b);
  };
  if (type.lanes === 1) return (values as number[]).reduce(combine);
  return (values as number[][]).reduce((acc, value) => acc.map((a, i) => combine(a, value[i]!)));
}

/** Range and overflow faults during scalar arithmetic. */
type Fault = (message: string) => KernelFault;

const INT_LIMITS: Partial<Record<ScalarDType, readonly [number, number]>> = {
  i32: [-2147483648, 2147483647],
  u32: [0, 4294967295],
  u8: [0, 255],
};

function isFloat(s: ScalarDType): boolean {
  return s === 'f32' || s === 'f16' || s === 'bf16';
}

/** Round a mathematically exact result to a floating type. */
function roundTo(s: ScalarDType, value: number): number {
  return s === 'f16' ? Math.f16round(value) : Math.fround(value);
}

/** Wrap or check an integer result. */
function integer(s: ScalarDType, value: number, fault: Fault, what: string): number {
  if (s === 'i32') return value | 0;
  if (s === 'u32') return value >>> 0;
  if (value < 0 || value > 255) throw fault(`${what} leaves the u8 range`);
  return value;
}

/** One scalar binary operation, excluding comparisons and logic. */
function arith(s: ScalarDType, op: BinOp, a: number, b: number, fault: Fault): number {
  if (isFloat(s)) {
    switch (op) {
      case 'add':
        return roundTo(s, a + b);
      case 'sub':
        return roundTo(s, a - b);
      case 'mul':
        return roundTo(s, a * b);
      case 'div':
        return roundTo(s, a / b);
      case 'mod':
        if (b === 0) throw fault('float remainder by zero is undefined');
        return roundTo(s, a % b);
      case 'min':
      case 'max':
        if (Number.isNaN(a) || Number.isNaN(b)) throw fault(`${op} of NaN is undefined`);
        return op === 'min' ? Math.min(a, b) : Math.max(a, b);
      default:
        throw fault(`operator '${op}' is not defined on ${s}`);
    }
  }
  switch (op) {
    case 'add':
      return integer(s, a + b, fault, 'addition');
    case 'sub':
      return integer(s, a - b, fault, 'subtraction');
    case 'mul':
      return s === 'u8'
        ? integer(s, a * b, fault, 'multiplication')
        : integer(s, Math.imul(a, b), fault, '');
    case 'div':
    case 'mod': {
      if (b === 0) throw fault(`integer ${op === 'div' ? 'division' : 'remainder'} by zero`);
      if (s === 'i32' && a === -2147483648 && b === -1) throw fault(`i32 ${op} overflows`);
      return op === 'div' ? Math.trunc(a / b) : a % b;
    }
    case 'min':
      return Math.min(a, b);
    case 'max':
      return Math.max(a, b);
    case 'and':
      return integer(s, a & b, fault, '');
    case 'or':
      return integer(s, a | b, fault, '');
    case 'xor':
      return integer(s, a ^ b, fault, '');
    case 'shl':
    case 'shr': {
      const bits = s === 'u8' ? 8 : 32;
      if (b < 0 || b >= bits) throw fault(`shift by ${b} is at least the ${bits}-bit width`);
      if (op === 'shl') return integer(s, s === 'u8' ? a * 2 ** b : a << b, fault, 'shift');
      return s === 'i32' ? a >> b : a >>> b;
    }
    case 'mulhi':
      return Number((BigInt(a) * BigInt(b)) >> 32n);
    default:
      throw fault(`operator '${op}' is not defined on ${s}`);
  }
}

function compare(op: BinOp, a: number, b: number): number {
  switch (op) {
    case 'eq':
      return a === b ? 1 : 0;
    case 'ne':
      return a !== b ? 1 : 0;
    case 'lt':
      return a < b ? 1 : 0;
    case 'le':
      return a <= b ? 1 : 0;
    case 'gt':
      return a > b ? 1 : 0;
    case 'ge':
      return a >= b ? 1 : 0;
    case 'logicalAnd':
      return a && b ? 1 : 0;
    default:
      return a || b ? 1 : 0;
  }
}

const PREDICATES = new Set<BinOp>(['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'logicalAnd', 'logicalOr']);

/** The bf16 value an f32 rounds to, rounding to nearest even like both lowerings. */
function toBf16(value: number): number {
  const bits = f32Bits(Math.fround(value));
  const rounded = ((bits + 0x7fff + ((bits >>> 16) & 1)) >>> 0) >>> 16;
  return bitsF32(rounded << 16);
}

const scratch = new DataView(new ArrayBuffer(4));
/** Separate from {@link scratch}, which the bf16 conversions inside a bitcast use. */
const castScratch = new DataView(new ArrayBuffer(16));

function f32Bits(value: number): number {
  scratch.setFloat32(0, value, true);
  return scratch.getUint32(0, true);
}

function bitsF32(bits: number): number {
  scratch.setUint32(0, bits >>> 0, true);
  return scratch.getFloat32(0, true);
}

/** Convert one scalar between types. */
function convert(from: ScalarDType, to: ScalarDType, value: number, fault: Fault): number {
  if (to === 'bool') return value !== 0 ? 1 : 0;
  if (from === 'bool' || from === to) return to === 'f16' ? Math.f16round(value) : value;
  if (to === 'bf16') return toBf16(value);
  if (isFloat(to)) return roundTo(to, value);
  const limits = INT_LIMITS[to]!;
  if (isFloat(from)) {
    const truncated = Math.trunc(value);
    if (!Number.isFinite(value) || truncated < limits[0] || truncated > limits[1]) {
      throw fault(`converting ${value} to ${to} is undefined`);
    }
    return truncated === 0 ? 0 : truncated;
  }
  // Integer to integer: reinterpret at equal width, truncate when narrowing,
  // and extend by the source's own signedness when widening.
  if (to === 'u8') return value & 0xff;
  return to === 'i32' ? value | 0 : value >>> 0;
}

/** Bytes of one scalar of `s` as stored in memory. */
function writeScalar(view: DataView, offset: number, s: ScalarDType, value: number): void {
  switch (s) {
    case 'f32':
      view.setFloat32(offset, value, true);
      break;
    case 'f16':
      view.setFloat16(offset, value, true);
      break;
    case 'bf16':
      view.setUint16(offset, f32Bits(value) >>> 16, true);
      break;
    case 'i32':
      view.setInt32(offset, value, true);
      break;
    case 'u32':
      view.setUint32(offset, value, true);
      break;
    case 'u8':
    case 'bool':
      view.setUint8(offset, value);
      break;
  }
}

function readScalar(view: DataView, offset: number, s: ScalarDType): number {
  switch (s) {
    case 'f32':
      return view.getFloat32(offset, true);
    case 'f16':
      return view.getFloat16(offset, true);
    case 'bf16':
      return bitsF32(view.getUint16(offset, true) << 16);
    case 'i32':
      return view.getInt32(offset, true);
    case 'u32':
      return view.getUint32(offset, true);
    case 'u8':
      return view.getUint8(offset);
    case 'bool':
      return view.getUint8(offset) !== 0 ? 1 : 0;
  }
}

function asBytes(memory: ArrayBuffer | ArrayBufferView): DataView {
  if (memory instanceof ArrayBuffer) return new DataView(memory);
  return new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
}

function bufferMemory(name: string, type: ValType, memory: ArrayBuffer | ArrayBufferView): Memory {
  const view = asBytes(memory);
  const width = scalarBytes(type.scalar);
  const stride = width * type.lanes;
  if (view.byteLength % stride !== 0) {
    throw new RangeError(`buffer '${name}' is not a whole number of ${stride}-byte elements`);
  }
  const length = view.byteLength / stride;
  return {
    name,
    type,
    length,
    log: new AccessLog(length),
    read(index) {
      if (type.lanes === 1) return readScalar(view, index * stride, type.scalar);
      return Array.from({ length: type.lanes }, (_, lane) =>
        readScalar(view, index * stride + lane * width, type.scalar),
      );
    },
    write(index, value) {
      if (type.lanes === 1) {
        writeScalar(view, index * stride, type.scalar, value as number);
        return;
      }
      (value as number[]).forEach((lane, i) =>
        writeScalar(view, index * stride + i * width, type.scalar, lane),
      );
    },
  };
}

function sharedMemory(name: string, scalar: ScalarDType, length: number): Memory {
  const values = new Float64Array(length);
  const written = new Uint8Array(length);
  return {
    name,
    type: { scalar, lanes: 1 },
    length,
    log: new AccessLog(length),
    read(index) {
      if (!written[index]) {
        throw new KernelFault(`shared array '${name}' is read at ${index} before any write`);
      }
      return values[index]!;
    },
    write(index, value) {
      values[index] = value as number;
      written[index] = 1;
    },
  };
}

function readParams(ir: KernelIR, values: Readonly<Record<string, number>>): Map<string, number> {
  const view = new DataView(packParams(ir.params, values));
  return new Map(
    ir.params.map((param, index) => {
      const offset = index * 4;
      const value =
        param.type === 'f32'
          ? view.getFloat32(offset, true)
          : param.type === 'i32'
            ? view.getInt32(offset, true)
            : view.getUint32(offset, true);
      return [param.name, value];
    }),
  );
}

/** Turns IR into closures once, so threads do not re-walk the tree. */
class Compiler {
  #ir: KernelIR;
  #params: Map<string, number>;
  #buffers: Map<string, Memory>;
  /** Next barrier or subgroup site number. */
  #site = 0;
  /** Subgroup operations met while compiling the current statement. */
  #pending: { slot: number; at: number; op: 'add' | 'min' | 'max'; type: ValType; a: Eval }[] = [];

  constructor(ir: KernelIR, params: Map<string, number>, buffers: Map<string, Memory>) {
    this.#ir = ir;
    this.#params = params;
    this.#buffers = buffers;
  }

  #fault = (message: string): KernelFault =>
    new KernelFault(`kernel '${this.#ir.name}': ${message}`);

  block(stmts: readonly Stmt[], env: TypeEnv): Run {
    const runs = stmts.map((stmt) => this.#statement(stmt, env));
    return function* (thread) {
      for (const run of runs) yield* run(thread);
    };
  }

  /**
   * Compile one statement. Subgroup operations inside its expressions run
   * first, each suspending the thread until its subgroup has arrived.
   */
  #statement(stmt: Stmt, env: TypeEnv): Run {
    // Nested blocks compile their own statements while this one is open.
    const enclosing = this.#pending;
    this.#pending = [];
    const run = this.#statementBody(stmt, env);
    const pending = this.#pending;
    this.#pending = enclosing;
    if (pending.length === 0) return run;
    return function* (thread) {
      for (const site of pending) {
        thread.subgroup[site.slot] = yield {
          kind: 'subgroup',
          at: site.at,
          op: site.op,
          type: site.type,
          value: site.a(thread),
        };
      }
      yield* run(thread);
    };
  }

  #statementBody(stmt: Stmt, env: TypeEnv): Run {
    const fault = this.#fault;
    switch (stmt.k) {
      case 'comment':
        return function* () {};
      case 'let':
      case 'var': {
        const init = this.#expr(stmt.init, env);
        env.bind(stmt.name, stmt.type);
        const name = stmt.name;
        const into = stmt.k;
        return function* (thread) {
          (into === 'let' ? thread.lets : thread.vars).set(name, init(thread));
        };
      }
      case 'assign': {
        const value = this.#expr(stmt.value, env);
        const name = stmt.name;
        return function* (thread) {
          thread.vars.set(name, value(thread));
        };
      }
      case 'store':
      case 'atomicAdd': {
        const memory = this.#buffers.get(stmt.buf)!;
        const index = this.#expr(stmt.index, env);
        const value = this.#expr(stmt.value, env);
        const atomic = stmt.k === 'atomicAdd';
        return function* (thread) {
          const at = checkIndex(memory, index(thread) as number, fault);
          const conflict = atomic
            ? memory.log.atomicAdd(at, thread.id)
            : memory.log.write(at, thread.id);
          if (conflict) throw race(fault, memory, at, thread, conflict);
          const v = value(thread) as number;
          if (!atomic) memory.write(at, v);
          else
            memory.write(at, arith(memory.type.scalar, 'add', memory.read(at) as number, v, fault));
        };
      }
      case 'shstore': {
        const name = stmt.sh;
        const index = this.#expr(stmt.index, env);
        const value = this.#expr(stmt.value, env);
        return function* (thread) {
          const memory = thread.shared.get(name)!;
          const at = checkIndex(memory, index(thread) as number, fault);
          const conflict = memory.log.write(at, thread.id);
          if (conflict) throw race(fault, memory, at, thread, conflict);
          memory.write(at, value(thread));
        };
      }
      case 'barrier': {
        const at = this.#site++;
        return function* () {
          yield { kind: 'barrier', at };
        };
      }
      case 'if': {
        const cond = this.#expr(stmt.cond, env);
        const then = this.block(stmt.then, env.fork());
        const otherwise = stmt.else ? this.block(stmt.else, env.fork()) : null;
        return function* (thread) {
          if (cond(thread)) yield* then(thread);
          else if (otherwise) yield* otherwise(thread);
        };
      }
      case 'for': {
        const child = env.fork();
        child.bind(stmt.v, { scalar: 'u32', lanes: 1 });
        const init = this.#expr(stmt.init, env);
        // The bounds are re-read every iteration, so they cannot wait on a subgroup
        // the way a statement's other expressions do before it runs.
        const before = this.#pending.length;
        const limit = this.#expr(stmt.limit, child);
        const step = this.#expr(stmt.step, child);
        if (this.#pending.length !== before) {
          throw new Error(
            `kernel '${this.#ir.name}': a loop bound uses a subgroup operation; bind it with let first`,
          );
        }
        const body = this.block(stmt.body, child);
        const name = stmt.v;
        return function* (thread) {
          thread.vars.set(name, init(thread));
          for (;;) {
            const v = thread.vars.get(name) as number;
            if (v >= (limit(thread) as number)) return;
            yield* body(thread);
            const next = (thread.vars.get(name) as number) + (step(thread) as number);
            if (next > 0xffffffff) throw fault(`loop counter '${name}' wraps past 2^32`);
            if (next <= (thread.vars.get(name) as number)) {
              throw fault(`loop counter '${name}' does not advance`);
            }
            thread.vars.set(name, next);
          }
        };
      }
    }
  }

  /** Compile an expression; `env` must already hold its bindings. */
  #expr(e: Expr, env: TypeEnv): Eval {
    checkExpr(e, env);
    return this.#node(e, env);
  }

  #node(e: Expr, env: TypeEnv): Eval {
    const fault = this.#fault;
    const type = checkExpr(e, env);
    switch (e.k) {
      case 'const': {
        const scalar = convertConst(type.scalar, e.value);
        const value: Value = type.lanes === 1 ? scalar : new Array(type.lanes).fill(scalar);
        return () => value;
      }
      case 'param': {
        const value = this.#params.get(e.name)!;
        return () => value;
      }
      case 'builtin': {
        if (!BUILTINS.includes(e.which)) throw new Error(`unknown builtin '${e.which}'`);
        const which = e.which;
        const dim = e.dim;
        return (thread) => thread.builtins[which][dim];
      }
      case 'let': {
        const name = e.name;
        return (thread) => thread.lets.get(name)!;
      }
      case 'var': {
        const name = e.name;
        return (thread) => thread.vars.get(name)!;
      }
      case 'load': {
        const memory = this.#buffers.get(e.buf)!;
        const index = this.#node(e.index, env);
        return (thread) => {
          const at = checkIndex(memory, index(thread) as number, fault);
          const conflict = memory.log.read(at, thread.id);
          if (conflict) throw race(fault, memory, at, thread, conflict);
          return memory.read(at);
        };
      }
      case 'shload': {
        const name = e.sh;
        const index = this.#node(e.index, env);
        return (thread) => {
          const memory = thread.shared.get(name)!;
          const at = checkIndex(memory, index(thread) as number, fault);
          const conflict = memory.log.read(at, thread.id);
          if (conflict) throw race(fault, memory, at, thread, conflict);
          return memory.read(at);
        };
      }
      case 'bin': {
        const operand = checkExpr(e.a, env).scalar;
        if (operand === 'bf16') throw this.#bf16();
        const a = this.#node(e.a, env);
        const b = this.#node(e.b, env);
        const op = e.op;
        const scalar = PREDICATES.has(op)
          ? (x: number, y: number) => compare(op, x, y)
          : (x: number, y: number) => arith(operand, op, x, y, fault);
        return lift2(type.lanes, a, b, scalar);
      }
      case 'un': {
        if (type.scalar === 'bf16') throw this.#bf16();
        const a = this.#node(e.a, env);
        const s = type.scalar;
        const op = e.op;
        const scalar = (x: number): number => {
          if (op === 'not') return x ? 0 : 1;
          if (isFloat(s)) return op === 'neg' ? -x : Math.abs(x);
          if (s === 'i32' && x === -2147483648) throw fault(`i32 ${op} of -2^31 overflows`);
          if (op === 'abs') return s === 'i32' ? Math.abs(x) : x;
          if (s === 'u8' && x !== 0) throw fault('negating a nonzero u8 leaves its range');
          return s === 'i32' ? -x | 0 : -x >>> 0;
        };
        return lift1(a, scalar);
      }
      case 'call': {
        if (type.scalar === 'bf16') throw this.#bf16();
        const args = e.args.map((arg) => this.#node(arg, env));
        return liftN(type.lanes, args, (values) => mathCall(e.fn, type.scalar, values, fault));
      }
      case 'select': {
        const cond = this.#node(e.cond, env);
        const a = this.#node(e.a, env);
        const b = this.#node(e.b, env);
        const vectorCond = checkExpr(e.cond, env).lanes > 1;
        return (thread) => {
          const c = cond(thread);
          const x = a(thread);
          const y = b(thread);
          if (!vectorCond) return c ? x : y;
          return (c as number[]).map((lane, i) =>
            lane ? (x as number[])[i]! : (y as number[])[i]!,
          );
        };
      }
      case 'cast': {
        const from = checkExpr(e.a, env).scalar;
        const to = e.to.scalar;
        return lift1(this.#node(e.a, env), (x) => convert(from, to, x, fault));
      }
      case 'bitcast': {
        const from = checkExpr(e.a, env);
        const to = e.to;
        const a = this.#node(e.a, env);
        return (thread) => {
          const value = a(thread);
          const lanes = typeof value === 'number' ? [value] : value;
          const fromWidth = scalarBytes(from.scalar);
          lanes.forEach((lane, i) => writeScalar(castScratch, i * fromWidth, from.scalar, lane));
          const toWidth = scalarBytes(to.scalar);
          const out = Array.from({ length: to.lanes }, (_, i) =>
            readScalar(castScratch, i * toWidth, to.scalar),
          );
          return to.lanes === 1 ? out[0]! : out;
        };
      }
      case 'lane': {
        const a = this.#node(e.a, env);
        const i = e.i;
        return (thread) => (a(thread) as number[])[i]!;
      }
      case 'vec': {
        const lanes = e.lanes.map((lane) => this.#node(lane, env));
        return (thread) => lanes.map((lane) => lane(thread) as number);
      }
      case 'subgroup': {
        const slot = this.#pending.length;
        this.#pending.push({
          slot,
          at: this.#site++,
          op: e.op,
          type,
          a: this.#node(e.a, env),
        });
        return (thread) => thread.subgroup[slot]!;
      }
    }
  }

  #bf16(): Error {
    return new Error(
      `kernel '${this.#ir.name}': bf16 is a storage type; cast to f32 before arithmetic`,
    );
  }
}

function convertConst(s: ScalarDType, value: number): number {
  if (s === 'f32') return Math.fround(value);
  if (s === 'f16') return Math.f16round(value);
  if (s === 'bf16') return toBf16(value);
  return value;
}

function checkIndex(memory: Memory, index: number, fault: Fault): number {
  if (!Number.isInteger(index) || index < 0 || index >= memory.length) {
    throw fault(`index ${index} is outside '${memory.name}' (length ${memory.length})`);
  }
  return index;
}

function race(fault: Fault, memory: Memory, index: number, thread: Thread, conflict: string) {
  return fault(
    `data race on '${memory.name}'[${index}]: thread ${thread.id} accesses an element ${conflict}`,
  );
}

function lift1(a: Eval, scalar: (x: number) => number): Eval {
  return (thread) => {
    const value = a(thread);
    return typeof value === 'number' ? scalar(value) : value.map(scalar);
  };
}

/** Apply a scalar operation lane by lane, broadcasting a scalar operand. */
function lift2(lanes: number, a: Eval, b: Eval, scalar: (x: number, y: number) => number): Eval {
  if (lanes === 1) return (thread) => scalar(a(thread) as number, b(thread) as number);
  return (thread) => {
    const x = a(thread);
    const y = b(thread);
    return Array.from({ length: lanes }, (_, i) =>
      scalar(typeof x === 'number' ? x : x[i]!, typeof y === 'number' ? y : y[i]!),
    );
  };
}

function liftN(lanes: number, args: Eval[], scalar: (values: number[]) => number): Eval {
  return (thread) => {
    const values = args.map((arg) => arg(thread));
    const at = (i: number) =>
      values.map((value) => (typeof value === 'number' ? value : value[i]!));
    if (lanes === 1) return scalar(at(0));
    return Array.from({ length: lanes }, (_, i) => scalar(at(i)));
  };
}

function mathCall(fn: MathFn, s: ScalarDType, args: number[], fault: Fault): number {
  const [x, y, z] = args as [number, number, number];
  switch (fn) {
    case 'exp':
      return roundTo(s, Math.exp(x));
    case 'log':
      if (x <= 0) throw fault(`log(${x}) is undefined`);
      return roundTo(s, Math.log(x));
    case 'sqrt':
      if (x < 0) throw fault(`sqrt(${x}) is undefined`);
      return roundTo(s, Math.sqrt(x));
    case 'rsqrt':
      if (x <= 0) throw fault(`rsqrt(${x}) is undefined`);
      return roundTo(s, 1 / Math.sqrt(x));
    case 'tanh':
      return roundTo(s, Math.tanh(x));
    case 'sin':
      return roundTo(s, Math.sin(x));
    case 'cos':
      return roundTo(s, Math.cos(x));
    case 'pow':
      if (x < 0 || (x === 0 && y <= 0)) {
        throw fault(`pow(${x}, ${y}) is undefined`);
      }
      return roundTo(s, Math.pow(x, y));
    case 'fma':
      return roundTo(s, x * y + z);
    case 'floor':
      return Math.floor(x);
    case 'ceil':
      return Math.ceil(x);
    case 'round':
      // Half to even, as MSL `rint` and GLSL `RoundEven` both do. Halving keeps
      // a tie exact and makes it a quarter, which `Math.round` cannot tie on.
      return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x);
    case 'clamp':
      if ([x, y, z].some(Number.isNaN)) throw fault('clamp of NaN is undefined');
      return Math.min(Math.max(x, y), z);
  }
}
