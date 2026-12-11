/**
 * internal:tensor/attention-wasm - Wasm SIMD passes for causal attention.
 *
 * Attention runs as three passes over a scratch matrix of scores: `scores`
 * takes the scaled dot product of each query with each key it may see, the
 * host turns each row into softmax weights (Wasm has no `exp`), and `mix`
 * sums the values by those weights. Keys and values are read in place from
 * an `f16` cache or an `f32` tensor, a head and a position apart by any
 * stride, with each position's values contiguous.
 *
 * @internal
 */
import { hsum, widenHalves } from 'internal:tensor/quant-wasm';
import { WasmModule, type WasmCode } from 'internal:wasm/writer';

/**
 * `scores(q, k, scores, heads, n, d, kvHeads, kHead, kRow, scale, offset)`
 * and `mix(scores, v, out, heads, n, dv, kvHeads, vHead, vRow, length, offset)`,
 * one pair per key/value element type. Strides are in bytes; `length` is the
 * number of positions, the row length of `scores`.
 */
export interface AttentionPasses {
  readonly scoresF16: (...args: number[]) => void;
  readonly scoresF32: (...args: number[]) => void;
  readonly mixF16: (...args: number[]) => void;
  readonly mixF32: (...args: number[]) => void;
}

/** Compile the passes over `memory` (shared, at most `maximumPages`), with the binary16 table at `f16Table`. */
export function buildAttentionPasses(
  memory: WebAssembly.Memory,
  maximumPages: number,
  f16Table: number,
): AttentionPasses {
  const module = new WasmModule();
  module.importMemory('env', 'memory', { initial: 1, maximum: maximumPages, shared: true });
  const SCORES = [
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'f32',
    'i32',
    'i32',
  ] as const;
  const MIX = [
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
    'i32',
  ] as const;
  for (const half of [true, false]) {
    module.function(half ? 'scoresF16' : 'scoresF32', [...SCORES], [], (c) =>
      scores(c, half, f16Table),
    );
    module.function(half ? 'mixF16' : 'mixF32', [...MIX], [], (c) => mix(c, half, f16Table));
  }
  const instance = new WebAssembly.Instance(
    new WebAssembly.Module(module.encode() as BufferSource),
    {
      env: { memory },
    },
  );
  return instance.exports as unknown as AttentionPasses;
}

// Four elements of a key or value row at `address` as f32x4.
function load4(c: WasmCode, address: number, half: boolean, t: number): void {
  c.get(address);
  if (half) {
    c.mem('v128.load64_zero', { align: 0 }).op('i32x4.extend_low_i16x8_u');
    widenHalves(c, t);
  } else {
    c.mem('v128.load', { align: 0 });
  }
}

// One scalar element at `address` as f32.
function load1(c: WasmCode, address: number, half: boolean, table: number): void {
  c.get(address);
  if (half)
    c.mem('i32.load16_u', { align: 0 }).i32(2).op('i32.shl').mem('f32.load', { offset: table });
  else c.mem('f32.load', { align: 0 });
}

function scores(c: WasmCode, half: boolean, table: number): void {
  const [Q, K, S, HEADS, N, D, KVH, KHEAD, KROW, SCALE, OFFSET, LENGTH] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
  ];
  const h = c.local('i32');
  const i = c.local('i32');
  const j = c.local('i32');
  const e = c.local('i32');
  const visible = c.local('i32');
  const qrow = c.local('i32');
  const krowPtr = c.local('i32');
  const qp = c.local('i32');
  const kp = c.local('i32');
  const kh = c.local('i32');
  const sp = c.local('i32');
  const main = c.local('i32');
  const acc = c.local('v128');
  const t = c.local('v128');
  const sum = c.local('f32');
  const width = half ? 2 : 4;
  c.get(D).i32(-4).op('i32.and').set(main);
  c.for(h, 0, { local: HEADS }, 1, () => {
    // Key head for query head h: h / (heads / kvHeads).
    c.get(K)
      .get(h)
      .get(HEADS)
      .get(KVH)
      .op('i32.div_u')
      .op('i32.div_u')
      .get(KHEAD)
      .op('i32.mul')
      .op('i32.add')
      .set(kh);
    c.for(i, 0, { local: N }, 1, () => {
      c.get(OFFSET).get(i).op('i32.add').i32(1).op('i32.add').tee(visible);
      c.get(LENGTH).get(visible).get(LENGTH).op('i32.lt_u').op('select').set(visible);
      c.get(S)
        .get(h)
        .get(N)
        .op('i32.mul')
        .get(i)
        .op('i32.add')
        .get(LENGTH)
        .op('i32.mul')
        .i32(2)
        .op('i32.shl')
        .op('i32.add')
        .set(sp);
      c.get(Q)
        .get(h)
        .get(N)
        .op('i32.mul')
        .get(i)
        .op('i32.add')
        .get(D)
        .op('i32.mul')
        .i32(2)
        .op('i32.shl')
        .op('i32.add')
        .set(qrow);
      c.get(kh).set(krowPtr);
      c.for(j, 0, { local: visible }, 1, () => {
        c.get(qrow).set(qp);
        c.get(krowPtr).set(kp);
        c.v128(new Uint8Array(16)).set(acc);
        c.for(e, 0, { local: main }, 4, () => {
          c.get(qp).mem('v128.load', { align: 0 });
          load4(c, kp, half, t);
          c.op('f32x4.mul').get(acc).op('f32x4.add').set(acc);
          c.get(qp).i32(16).op('i32.add').set(qp);
          c.get(kp)
            .i32(4 * width)
            .op('i32.add')
            .set(kp);
        });
        hsum(c, acc);
        c.set(sum);
        c.for(e, { local: main }, { local: D }, 1, () => {
          c.get(sum).get(qp).mem('f32.load', { align: 0 });
          load1(c, kp, half, table);
          c.op('f32.mul').op('f32.add').set(sum);
          c.get(qp).i32(4).op('i32.add').set(qp);
          c.get(kp).i32(width).op('i32.add').set(kp);
        });
        c.get(sp).get(sum).get(SCALE).op('f32.mul').mem('f32.store');
        c.get(sp).i32(4).op('i32.add').set(sp);
        c.get(krowPtr).get(KROW).op('i32.add').set(krowPtr);
      });
    });
  });
}

function mix(c: WasmCode, half: boolean, table: number): void {
  const [S, V, OUT, HEADS, N, DV, KVH, VHEAD, VROW, LENGTH, OFFSET] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
  ];
  const h = c.local('i32');
  const i = c.local('i32');
  const j = c.local('i32');
  const e = c.local('i32');
  const visible = c.local('i32');
  const vh = c.local('i32');
  const srow = c.local('i32');
  const sp = c.local('i32');
  const vrowPtr = c.local('i32');
  const vp = c.local('i32');
  const op = c.local('i32');
  const opPtr = c.local('i32');
  const main = c.local('i32');
  const wVec = c.local('v128');
  const t = c.local('v128');
  const zero = c.local('v128');
  const wScalar = c.local('f32');
  const width = half ? 2 : 4;
  c.get(DV).i32(-4).op('i32.and').set(main);
  c.v128(new Uint8Array(16)).set(zero);
  c.for(h, 0, { local: HEADS }, 1, () => {
    c.get(V)
      .get(h)
      .get(HEADS)
      .get(KVH)
      .op('i32.div_u')
      .op('i32.div_u')
      .get(VHEAD)
      .op('i32.mul')
      .op('i32.add')
      .set(vh);
    c.for(i, 0, { local: N }, 1, () => {
      c.get(OFFSET).get(i).op('i32.add').i32(1).op('i32.add').tee(visible);
      c.get(LENGTH).get(visible).get(LENGTH).op('i32.lt_u').op('select').set(visible);
      c.get(S)
        .get(h)
        .get(N)
        .op('i32.mul')
        .get(i)
        .op('i32.add')
        .get(LENGTH)
        .op('i32.mul')
        .i32(2)
        .op('i32.shl')
        .op('i32.add')
        .set(srow);
      c.get(OUT)
        .get(h)
        .get(N)
        .op('i32.mul')
        .get(i)
        .op('i32.add')
        .get(DV)
        .op('i32.mul')
        .i32(2)
        .op('i32.shl')
        .op('i32.add')
        .set(op);
      // Zero the output row once, then stream each V[j, :] row sequentially
      // with j outer and e inner so the KV cache is scanned once per head.
      c.get(op).set(opPtr);
      c.for(e, 0, { local: main }, 4, () => {
        c.get(opPtr).get(zero).mem('v128.store', { align: 0 });
        c.get(opPtr).i32(16).op('i32.add').set(opPtr);
      });
      c.for(e, { local: main }, { local: DV }, 1, () => {
        c.get(opPtr).f32(0).mem('f32.store', { align: 0 });
        c.get(opPtr).i32(4).op('i32.add').set(opPtr);
      });
      c.get(srow).set(sp);
      c.get(vh).set(vrowPtr);
      c.for(j, 0, { local: visible }, 1, () => {
        c.get(sp).mem('f32.load', { align: 0 }).tee(wScalar).op('f32x4.splat').set(wVec);
        c.get(vrowPtr).set(vp);
        c.get(op).set(opPtr);
        c.for(e, 0, { local: main }, 4, () => {
          c.get(opPtr);
          c.get(wVec);
          load4(c, vp, half, t);
          c.op('f32x4.mul');
          c.get(opPtr).mem('v128.load', { align: 0 });
          c.op('f32x4.add');
          c.mem('v128.store', { align: 0 });
          c.get(vp)
            .i32(4 * width)
            .op('i32.add')
            .set(vp);
          c.get(opPtr).i32(16).op('i32.add').set(opPtr);
        });
        c.for(e, { local: main }, { local: DV }, 1, () => {
          c.get(opPtr);
          c.get(opPtr).mem('f32.load', { align: 0 });
          c.get(wScalar);
          load1(c, vp, half, table);
          c.op('f32.mul').op('f32.add');
          c.mem('f32.store', { align: 0 });
          c.get(vp).i32(width).op('i32.add').set(vp);
          c.get(opPtr).i32(4).op('i32.add').set(opPtr);
        });
        c.get(sp).i32(4).op('i32.add').set(sp);
        c.get(vrowPtr).get(VROW).op('i32.add').set(vrowPtr);
      });
    });
  });
}
