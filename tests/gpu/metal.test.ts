/**
 * The Metal driver: the shared driver suite on the device where there is
 * one, its absence where there is not, and, with a stand-in native layer,
 * the refusal of a pipeline whose workgroup the device cannot run.
 */
import { describe, it } from 'fino:test/test';
import { arch, env, os } from 'fino:process';
import { openMetalDriver } from 'internal:gpu/metal';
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
});
