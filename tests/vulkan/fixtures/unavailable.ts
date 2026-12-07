/** Prints what opening a device reports; run with a FINO_VULKAN_LIBRARY that names no loader. */
import { describe, it } from 'fino:test/test';
import { openDevice, tryOpenDevice } from 'internal:vulkan';

describe('override', () => {
  it('reports', () => {
    console.log(`REASON ${tryOpenDevice().reason}`);
    console.log(`DEVICE ${openDevice()}`);
  });
});
