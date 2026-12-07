/**
 * Device naming and the device registry: which device `'auto'` means, that
 * the synchronous and asynchronous resolutions agree, that each provider is
 * probed once, and that failures are recorded rather than lost.
 */
import { describe, it } from 'fino:test/test';
import { formatDevice, makeDevice, parseDevice, sameDevice } from 'internal:tensor/backend';
import { DeviceRegistry, defaultRegistry } from 'internal:tensor/registry';
import { fakeProvider } from './fake-backend.ts';

/** A registry with no environment override unless one is given. */
function registry(override?: string): DeviceRegistry {
  return new DeviceRegistry({ override: () => override });
}

describe('tensor device names', () => {
  it('parses, formats, and compares devices', (t) => {
    t.deepEqual(parseDevice('cpu'), { type: 'cpu', index: 0 });
    t.deepEqual(parseDevice('metal:2'), { type: 'metal', index: 2 });
    t.equal(formatDevice(parseDevice('cpu')), 'cpu:0');
    t.ok(Object.isFrozen(makeDevice('vulkan', 1)));
    t.ok(sameDevice(parseDevice('cpu'), makeDevice('cpu', 0)));
    t.notOk(sameDevice(parseDevice('cpu:1'), makeDevice('cpu', 0)));
    t.notOk(sameDevice(parseDevice('cpu'), makeDevice('metal', 0)));
    t.throws(() => parseDevice('cpu:-1'), /invalid device 'cpu:-1'/);
    t.throws(() => parseDevice('cpu:x'), /invalid device/);
    t.throws(() => parseDevice('CPU'), /invalid device type "CPU"/);
    t.throws(() => parseDevice(''), /invalid device type ""/);
    t.throws(() => makeDevice('cpu', 1.5), /invalid index 1.5 for device type 'cpu'/);
  });
});

describe('tensor device registry', () => {
  it('resolves auto to the highest-priority provider that has a device', async (t) => {
    const reg = registry();
    reg.register(fakeProvider('cpu', 0, 1));
    reg.register(fakeProvider('vulkan', 10, 0));
    reg.register(fakeProvider('metal', 20, 2));
    t.deepEqual(reg.types(), ['metal', 'vulkan', 'cpu']);
    t.deepEqual(await reg.resolve(), { type: 'metal', index: 0 });
    t.deepEqual(reg.resolveSync('auto'), { type: 'metal', index: 0 });
    t.deepEqual(
      (await reg.list()).map(formatDevice),
      ['metal:0', 'metal:1', 'cpu:0'],
      'a provider with no devices contributes none',
    );
  });

  it('breaks priority ties by registration order', async (t) => {
    const reg = registry();
    reg.register(fakeProvider('first', 5, 1));
    reg.register(fakeProvider('second', 5, 1));
    t.deepEqual(reg.types(), ['first', 'second']);
    t.equal((await reg.resolve()).type, 'first');
  });

  it('resolves auto to the same device synchronously and asynchronously', async (t) => {
    // Every combination of three providers being empty, synchronous, or
    // asynchronous-only, at distinct priorities.
    const kinds = ['empty', 'sync', 'async'] as const;
    const disagreements: string[] = [];
    for (const a of kinds) {
      for (const b of kinds) {
        for (const c of kinds) {
          const setup = [a, b, c];
          const make = () => {
            const reg = registry();
            setup.forEach((kind, i) =>
              reg.register(
                fakeProvider(`p${i}`, 3 - i, kind === 'empty' ? 0 : 1, { sync: kind !== 'async' }),
              ),
            );
            reg.register(fakeProvider('cpu', -1, 1));
            return reg;
          };
          const asyncResult = formatDevice(await make().resolve());
          // Synchronous first, which may refuse; then after an asynchronous
          // resolution, which must make it answerable and equal.
          const fresh = make();
          let syncFirst: string;
          try {
            syncFirst = formatDevice(fresh.resolveSync());
          } catch {
            syncFirst = 'refused';
          }
          if (syncFirst !== 'refused' && syncFirst !== asyncResult) {
            disagreements.push(`${setup}: sync ${syncFirst} async ${asyncResult}`);
          }
          await fresh.resolve();
          const syncAfter = formatDevice(fresh.resolveSync());
          if (syncAfter !== asyncResult) disagreements.push(`${setup}: after ${syncAfter}`);
        }
      }
    }
    t.deepEqual(disagreements, []);
  });

  it('refuses a synchronous resolution that would skip an unprobed asynchronous provider', async (t) => {
    const reg = registry();
    reg.register(fakeProvider('cpu', 0, 1));
    reg.register(fakeProvider('remote', 5, 1, { sync: false }));
    t.throws(
      () => reg.resolveSync(),
      /'remote' is discovered asynchronously; await device resolution once/,
    );
    t.throws(() => reg.resolveSync('remote'), /discovered asynchronously/);
    t.deepEqual(
      reg.resolveSync('cpu'),
      { type: 'cpu', index: 0 },
      'a named synchronous provider is fine',
    );
    t.deepEqual(await reg.resolve(), { type: 'remote', index: 0 });
    t.deepEqual(reg.resolveSync(), { type: 'remote', index: 0 });

    const lower = registry();
    lower.register(fakeProvider('cpu', 0, 1));
    lower.register(fakeProvider('remote', -5, 1, { sync: false }));
    t.deepEqual(
      lower.resolveSync(),
      { type: 'cpu', index: 0 },
      'a lower provider is never reached',
    );
  });

  it('probes each provider once, sharing a probe between concurrent resolutions', async (t) => {
    const reg = registry();
    const remote = fakeProvider('remote', 5, 2, { sync: false });
    const local = fakeProvider('local', 1, 1);
    reg.register(remote);
    reg.register(local);
    const devices = await Promise.all([reg.resolve(), reg.resolve('remote:1'), reg.list()]);
    t.deepEqual(devices[0], { type: 'remote', index: 0 });
    t.deepEqual(devices[1], { type: 'remote', index: 1 });
    await reg.resolve('local');
    reg.resolveSync('local');
    t.equal(remote.probes, 1);
    t.equal(local.probes, 1);
  });

  it('records a failed or malformed probe and moves on', async (t) => {
    const reg = registry();
    const boom = new Error('driver missing');
    reg.register(fakeProvider('cpu', 0, 1));
    reg.register(fakeProvider('broken', 9, 1, { fail: boom }));
    reg.register(fakeProvider('broken-async', 8, 1, { fail: boom, sync: false }));
    const liar = fakeProvider('liar', 7, 0);
    liar.probeSync = () => [fakeProvider('other', 0, 1).devices[0]!];
    reg.register(liar);
    const twice = fakeProvider('twice', 6, 1);
    twice.probeSync = () => [twice.devices[0]!, twice.devices[0]!];
    reg.register(twice);
    const shapeless = fakeProvider('shapeless', 5, 0);
    shapeless.probeSync = () => ({}) as never;
    reg.register(shapeless);

    t.deepEqual(await reg.resolve(), { type: 'cpu', index: 0 });
    const failures = reg
      .failures()
      .map(({ type, error }) => `${type}: ${(error as Error).message}`);
    t.deepEqual(failures, [
      'broken: driver missing',
      'broken-async: driver missing',
      "liar: provider 'liar' returned a device of type 'other'",
      "twice: provider 'twice' returned device index 0 twice",
      "shapeless: provider 'shapeless' probe returned object, not a list of backends",
    ]);
    await reg.resolve();
    t.equal(reg.failures().length, 5, 'a failed provider is not probed again');
    t.throws(() => reg.resolveSync('broken'), /device broken:0 is not available; found none/);
  });

  it('honours an override for auto but not for a named device', async (t) => {
    const make = (override?: string) => {
      const reg = registry(override);
      reg.register(fakeProvider('cpu', 0, 2));
      reg.register(fakeProvider('metal', 10, 1));
      return reg;
    };
    t.deepEqual(await make('cpu:1').resolve(), { type: 'cpu', index: 1 });
    t.deepEqual(make('cpu').resolveSync(), { type: 'cpu', index: 0 });
    t.deepEqual(await make('cpu').resolve('metal'), { type: 'metal', index: 0 });
    t.deepEqual(await make('').resolve(), { type: 'metal', index: 0 });
    t.deepEqual(await make('auto').resolve(), { type: 'metal', index: 0 });
    t.throws(
      () => make('gpu please').resolveSync(),
      /FINO_TENSOR_DEVICE 'gpu please' does not name a device/,
    );
    await t.rejects(() => make('cuda').resolve(), /no tensor backend serves device type 'cuda'/);
  });

  it('names what exists when a named device does not', async (t) => {
    const reg = registry();
    reg.register(fakeProvider('cpu', 0, 2));
    t.deepEqual(await reg.resolve({ type: 'cpu', index: 1 }), { type: 'cpu', index: 1 });
    t.throws(() => reg.resolveSync('cpu:2'), /device cpu:2 is not available; found cpu:0, cpu:1/);
    t.throws(
      () => reg.resolveSync('metal'),
      /no tensor backend serves device type 'metal'; registered: cpu/,
    );
    t.throws(() => registry().resolveSync(), /no tensor device is available from any provider/);
    const empty = registry();
    empty.register(fakeProvider('cpu', 0, 0));
    t.throws(() => empty.resolveSync(), /no tensor device is available from cpu/);
    t.throws(() => registry().resolveSync('cpu'), /registered: none/);
  });

  it('hands out a backend only for a resolved device', (t) => {
    const reg = registry();
    const cpu = fakeProvider('cpu', 0, 1);
    reg.register(cpu);
    t.throws(() => reg.backend(makeDevice('cpu')), /device cpu:0 has not been resolved/);
    const device = reg.resolveSync('cpu');
    t.equal(reg.backend(device), cpu.devices[0]);
    t.throws(() => reg.backend(makeDevice('cpu', 3)), /cpu:3 has not been resolved/);
  });

  it('refuses a dtype the device cannot hold, naming the ones it can', (t) => {
    const reg = registry();
    reg.register(fakeProvider('metal', 0, 1, { caps: { dtypes: ['u8', 'f32', 'f16', 'i32'] } }));
    const device = reg.resolveSync();
    reg.requireDType(device, 'f16');
    t.throws(
      () => reg.requireDType(device, 'f64'),
      /device metal:0 does not support f64; it supports u8, i32, f16, f32/,
    );
  });

  it('replaces a provider by type and ignores a probe it overtook', async (t) => {
    const reg = registry();
    const slow = fakeProvider('gpu', 5, 1, { sync: false });
    reg.register(slow);
    const pending = reg.resolve('gpu');
    const replacement = fakeProvider('gpu', 5, 2);
    reg.register(replacement);
    t.deepEqual(await pending, { type: 'gpu', index: 0 }, 'the probe still answers its own caller');
    t.equal(reg.backend(reg.resolveSync('gpu:1')), replacement.devices[1]);
    t.equal(reg.backend(makeDevice('gpu', 0)), replacement.devices[0]);
    t.deepEqual(reg.types(), ['gpu']);
  });

  it('refuses malformed providers', (t) => {
    const reg = registry();
    t.throws(() => reg.register(fakeProvider('Bad Type', 0, 1)), /invalid device type "Bad Type"/);
    t.throws(
      () => reg.register(fakeProvider('cpu', NaN, 1)),
      /provider 'cpu' has invalid priority NaN/,
    );
  });

  it('gives each Realm a default registry', (t) => {
    t.ok(defaultRegistry instanceof DeviceRegistry);
  });
});
