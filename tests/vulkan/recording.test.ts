/**
 * Recorded Vulkan command buffers, against a stand-in loader: recorded once
 * for simultaneous use and replayed as one submission each over the current
 * contents of its buffers, keeping its queue, buffers, and pipelines until
 * closed, refusing what it cannot replay, and released on close, failure,
 * device loss, and dispose.
 */
import { describe, it } from 'fino:test/test';
import { tryOpenDevice, type VulkanDevice } from 'internal:vulkan';
import { FakeVulkan, type FakeOptions } from './fake-vulkan.ts';
import { registerFakeKernels, scaleParams, scaleProgram } from './kernels.ts';

const quick = { waitTimeoutMs: 10_000, waitSliceMs: 5 };

function open(options: FakeOptions = {}): { fake: FakeVulkan; device: VulkanDevice } {
  const fake = new FakeVulkan(options);
  registerFakeKernels(fake);
  const opened = tryOpenDevice({ library: fake.library, ...quick });
  if (!opened.device) throw new Error(opened.reason);
  return { fake, device: opened.device };
}

function clean(t: any, fake: FakeVulkan) {
  t.deepEqual(fake.violations, [], 'no object was misused');
  t.deepEqual(
    fake.live,
    Object.fromEntries(Object.keys(fake.live).map((kind) => [kind, 0])),
    'every native object was destroyed',
  );
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (fake: FakeVulkan, call: string) => fake.calls.filter((c) => c === call).length;
const floats = (bytes: Uint8Array) => [...new Float32Array(bytes.slice().buffer)];

describe('vulkan recordings (stand-in)', () => {
  it('replays one recorded command buffer over the current contents of its buffers', async (t) => {
    const { fake, device } = open();
    const pipeline = await device.compile(scaleProgram());
    const queue = device.createQueue();
    const input = device.allocate(8, { memory: 'host' });
    const output = device.allocate(8, { memory: 'host' });
    const params = scaleParams(2, 3, 1);
    const recording = queue.record([
      { op: 'dispatch', pipeline, bindings: [input, output], params, groups: [1, 1, 1] },
    ]);
    params.fill(0);
    t.equal(count(fake, 'vkQueueSubmit'), 0, 'recording submits nothing');
    t.equal(device.usage().recordings, 1);
    const recorded = count(fake, 'vkBeginCommandBuffer');

    input.write(0, new Uint8Array(Float32Array.of(1, 2).buffer));
    await queue.replay(recording);
    t.deepEqual(floats(output.read(0, 8)), [4, 7]);
    input.write(0, new Uint8Array(Float32Array.of(-1, 0).buffer));
    // Two at once: one command buffer pending twice, as simultaneous use allows.
    await Promise.all([queue.replay(recording), queue.replay(recording)]);
    t.deepEqual(floats(output.read(0, 8)), [-2, 1], 'parameters were copied at record');
    t.equal(count(fake, 'vkBeginCommandBuffer'), recorded, 'nothing was recorded again');
    t.equal(count(fake, 'vkQueueSubmit'), 3, 'one submission per replay');

    const live = fake.live;
    recording.close();
    recording.close();
    t.ok(recording.closed);
    t.equal(device.usage().recordings, 0);
    t.equal(fake.live.commandBuffers, live.commandBuffers - 1, 'its command buffer is freed');
    t.throws(() => queue.replay(recording), /recording is closed/);
    await device.dispose();
    clean(t, fake);
  });

  it('keeps its queue, buffers, and pipeline until it is closed', async (t) => {
    const { fake, device } = open();
    const pipeline = await device.compile(scaleProgram());
    const queue = device.createQueue();
    const input = device.allocate(8);
    const output = device.allocate(8);
    const recording = queue.record([
      { op: 'copy', src: input, dst: output, size: 8 },
      {
        op: 'dispatch',
        pipeline,
        bindings: [input, output],
        params: scaleParams(2, 1, 0),
        groups: [1, 1, 1],
      },
    ]);
    input.close();
    pipeline.close();
    queue.close();
    t.deepEqual(
      [fake.live.buffers, fake.live.pipelines],
      [2, 1],
      'closed handles stay alive for the recording',
    );
    t.throws(() => queue.replay(recording), /queue is closed/);
    recording.close();
    t.deepEqual([fake.live.buffers, fake.live.pipelines], [1, 0], 'and go with it');
    output.close();
    await device.dispose();
    clean(t, fake);
  });

  it('refuses to replay what names a closed buffer, or belongs to another queue', async (t) => {
    const { fake, device } = open();
    const queue = device.createQueue();
    const other = device.createQueue();
    const a = device.allocate(4);
    const b = device.allocate(4);
    const recording = queue.record([{ op: 'copy', src: a, dst: b, size: 4 }]);
    t.throws(() => other.replay(recording), /belongs to another queue/);
    t.throws(() => queue.replay({} as never), /requires a recording/);
    t.throws(() => queue.record('copy' as never), /requires an array/);
    b.close();
    const submitted = count(fake, 'vkQueueSubmit');
    t.throws(() => queue.replay(recording), /names a buffer or pipeline that has been closed/);
    t.equal(count(fake, 'vkQueueSubmit'), submitted, 'nothing was submitted');
    recording.close();
    await device.dispose();
    clean(t, fake);
  });

  it('releases what it took when recording fails', async (t) => {
    const { fake, device } = open({ fail: { vkEndCommandBuffer: -2 } });
    const queue = device.createQueue();
    const a = device.allocate(4);
    const b = device.allocate(4);
    t.throws(() => queue.record([{ op: 'copy', src: a, dst: b, size: 4 }]), /vkEndCommandBuffer/);
    t.equal(device.usage().recordings, 0);
    a.close();
    t.equal(fake.live.buffers, 1, 'the failed recording held nothing');
    await device.dispose();
    clean(t, fake);
  });

  it('rejects a replay the device is lost during, failing the device', async (t) => {
    const { fake, device } = open();
    const queue = device.createQueue();
    const a = device.allocate(4);
    const b = device.allocate(4);
    const recording = queue.record([{ op: 'copy', src: a, dst: b, size: 4 }]);
    fake.hold = true;
    const replay = queue.replay(recording);
    await tick(5);
    fake.lose();
    await t.rejects(() => replay, /VK_ERROR_DEVICE_LOST/);
    t.equal(device.failure?.code, 'VK_ERROR_DEVICE_LOST');
    t.throws(() => queue.replay(recording), /VK_ERROR_DEVICE_LOST/);
    await device.dispose();
    clean(t, fake);
  });

  it('is closed by dispose after the replays in flight complete', async (t) => {
    const { fake, device } = open();
    const queue = device.createQueue();
    const a = device.allocate(4);
    const b = device.allocate(4);
    const recording = queue.record([{ op: 'copy', src: a, dst: b, size: 4 }]);
    fake.hold = true;
    const replay = queue.replay(recording);
    const disposed = device.dispose();
    await tick(5);
    t.equal(fake.live.devices, 1, 'dispose waits for the replay');
    t.throws(() => queue.replay(recording), /disposed/, 'and refuses another');
    fake.complete();
    await replay;
    await disposed;
    t.ok(recording.closed, 'then closes the recording');
    clean(t, fake);
  });
});
