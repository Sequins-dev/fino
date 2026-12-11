/**
 * The Metal driver: the shared driver suite on the device where there is
 * one, its absence where there is not, and, with a stand-in native layer,
 * the refusal of a pipeline whose workgroup the device cannot run.
 */
import { describe, it } from 'fino:test/test';
import { arch, env, os } from 'fino:process';
import { openMetalDriver } from 'internal:gpu/metal';
import { readCommandBufferFailure } from 'internal:metal/submit';
import { layoutOf, programFor } from 'internal:gpu/cache';
import { driverConformance, neg } from './conformance.ts';

const probe = openMetalDriver();
await probe?.dispose();

if (probe) {
  driverConformance('metal', () => openMetalDriver()!);
}

describe('metal driver', () => {
  it('exists exactly where a Metal device does', (t) => {
    if (probe) {
      t.equal(probe.info.dialect, 'msl');
      t.match(probe.info.name, /^metal: ./);
      t.equal(probe.info.limits.bindingAlignment, 16);
      return;
    }
    t.ok(env.FINO_REQUIRE_METAL_DEVICE !== '1', 'a Metal device is required when requested');
    if (os !== 'darwin' || arch !== 'aarch64') t.equal(probe, null);
    t.equal(openMetalDriver(null), null, 'no native layer, no driver');
  });

  it('refuses a pipeline whose workgroup the device cannot run', async (t) => {
    const handle = () => new ArrayBuffer(8);
    const closed: string[] = [];
    const driver = openMetalDriver({
      createDevice: handle,
      info: () => ({ name: 'stand-in', unifiedMemory: true, maxBufferLength: 1 << 20 }),
      createBuffer: () => null,
      createQueue: handle,
      contents: () => null,
      retain: (h) => h,
      release: () => closed.push('release'),
      submit: () => Promise.resolve(),
      compile: async () => ({
        pointer: handle(),
        threadExecutionWidth: 32,
        maxThreadsPerThreadgroup: 64,
        close: () => closed.push('pipeline'),
      }),
    })!;
    t.equal(driver.info.name, 'metal: stand-in');
    t.equal(driver.info.limits.maxBufferBytes, 1 << 20);
    await t.rejects(
      () => driver.compile(programFor(neg.ir, driver.info), layoutOf(neg.ir)),
      /runs 256 threads per threadgroup; this device allows 64/,
    );
    t.ok(closed.includes('pipeline'), 'the refused pipeline was released');
    t.throws(() => driver.createBuffer(16), /allocation failed/);
    await driver.dispose();
    t.equal(closed.at(-1), 'release', 'the device is released last');
  });

  it('extracts Metal command buffer failure descriptions inside an autorelease pool', (t) => {
    const handle = new ArrayBuffer(8);
    const errHandle = new ArrayBuffer(8);
    const descHandle = new ArrayBuffer(8);
    const utf8Handle = new ArrayBuffer(8);
    const encoded = new TextEncoder().encode('GPU timeout (code 2)');
    let inPool = false;
    let poolEntries = 0;
    let poolExits = 0;
    const calledInPool: string[] = [];

    const withPool = <T>(fn: () => T): T => {
      poolEntries++;
      inPool = true;
      try {
        return fn();
      } finally {
        inPool = false;
        poolExits++;
      }
    };

    const message = readCommandBufferFailure(handle, {
      withPool,
      readError: () => {
        calledInPool.push(`error:${inPool}`);
        return errHandle;
      },
      readDescription: () => {
        calledInPool.push(`description:${inPool}`);
        return descHandle;
      },
      readStatus: () => 5,
      readEncodedLength: () => {
        calledInPool.push(`length:${inPool}`);
        return encoded.byteLength;
      },
      readUtf8: () => {
        calledInPool.push(`utf8:${inPool}`);
        return utf8Handle;
      },
      copyBytes: (_data, length) => {
        calledInPool.push(`copy:${inPool}`);
        return encoded.subarray(0, length);
      },
    });

    t.equal(message, 'GPU timeout (code 2)');
    t.equal(poolEntries, 1);
    t.equal(poolExits, 1);
    t.deepEqual(calledInPool, [
      'error:true',
      'description:true',
      'length:true',
      'utf8:true',
      'copy:true',
    ]);

    const statusFallback = readCommandBufferFailure(handle, {
      withPool,
      readError: () => null,
      readDescription: () => null,
      readStatus: () => 5,
      readEncodedLength: () => 0,
      readUtf8: () => null,
      copyBytes: () => new Uint8Array(),
    });
    t.equal(statusFallback, 'status 5');
    t.equal(poolEntries, 2);
    t.equal(poolExits, 2);
  });
});
