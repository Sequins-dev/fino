/**
 * Metal compute submission: one command buffer per batch of dispatches.
 *
 * Encoding is synchronous on the Realm thread inside one autorelease pool; the
 * command buffer is retained before the pool drains and the encoder never
 * escapes it. Completion arrives through an Objective-C block on a Metal
 * thread, without occupying a blocking-pool thread. Command buffers created by
 * `commandBuffer` retain every pipeline and buffer they reference until they
 * complete, so closing JavaScript owners during execution is safe.
 *
 * References:
 * - [Command buffers](https://developer.apple.com/documentation/metal/mtlcommandbuffer)
 * - [Retained references](https://developer.apple.com/documentation/metal/mtlcommandqueue/commandbuffer())
 * - [Completion handlers](https://developer.apple.com/documentation/metal/mtlcommandbuffer/addcompletedhandler(_:))
 * - [Threadgroup dispatch](https://developer.apple.com/documentation/metal/mtlcomputecommandencoder/dispatchthreadgroups(_:threadsperthreadgroup:))
 *
 * @internal
 */
import { dlopen, FfiResource, Pointer, structType } from 'fino:ffi';
import { bindMessage, selector, retain, withAutoreleasePool } from 'internal:objc';
import type { ObjectHandle } from 'internal:objc';
import { awaitCompletion } from 'internal:objc/completion';
import type { NativeDispatch } from './memory.ts';

/** `MTLCommandBufferStatusCompleted`; `Error` is 5. */
const STATUS_COMPLETED = 4;

/**
 * Read a Metal command buffer's error description inside an autorelease pool.
 *
 * Accepts injectable Objective-C bindings so unit tests can verify autorelease
 * pool framing and message decoding on every platform.
 *
 * @internal
 */
export function readCommandBufferFailure(
  commandBuffer: ObjectHandle,
  ops: {
    withPool: <T>(fn: () => T) => T;
    readError: (cb: ObjectHandle) => ObjectHandle | null;
    readDescription: (error: ObjectHandle) => ObjectHandle | null;
    readStatus: (cb: ObjectHandle) => number;
    readEncodedLength: (description: ObjectHandle) => number;
    readUtf8: (description: ObjectHandle) => ObjectHandle | null;
    copyBytes: (data: ObjectHandle, length: number) => Uint8Array;
  },
): string {
  return ops.withPool(() => {
    const error = ops.readError(commandBuffer);
    const description = error ? ops.readDescription(error) : null;
    if (!description) return `status ${ops.readStatus(commandBuffer)}`;
    const length = ops.readEncodedLength(description);
    const data = ops.readUtf8(description);
    return data ? new TextDecoder().decode(ops.copyBytes(data, length)) : 'unknown error';
  });
}

/** Create a Realm-local adapter; the runtime and framework must already be loaded. */
export function createSubmitter() {
  const objc = dlopen('/usr/lib/libobjc.A.dylib', {
    objc_release: { parameters: ['pointer'], result: 'void' },
  });
  const MTLSize = structType([
    ['width', 'usize'],
    ['height', 'usize'],
    ['depth', 'usize'],
  ]);
  const ptr = bindMessage({ parameters: [], result: 'pointer' });
  const size = bindMessage({ parameters: [], result: 'usize' });
  const byteLength = bindMessage({ parameters: ['usize'], result: 'usize' });
  const send = bindMessage({ parameters: [], result: 'void' });
  const setPipeline = bindMessage({ parameters: ['pointer'], result: 'void' });
  const setBuffer = bindMessage({ parameters: ['pointer', 'usize', 'usize'], result: 'void' });
  const setBytes = bindMessage({ parameters: ['buffer', 'usize', 'usize'], result: 'void' });
  const dispatch = bindMessage({ parameters: [MTLSize, MTLSize], result: 'void' });
  // Registering a handler and committing may invoke JavaScript; they must not use Fast API.
  const addHandler = bindMessage({ parameters: ['pointer'], result: 'void', fast: false });
  const commit = bindMessage({ parameters: [], result: 'void', fast: false });
  const names = {
    commandBuffer: selector('commandBuffer'),
    encoder: selector('computeCommandEncoder'),
    pipeline: selector('setComputePipelineState:'),
    buffer: selector('setBuffer:offset:atIndex:'),
    bytes: selector('setBytes:length:atIndex:'),
    dispatch: selector('dispatchThreadgroups:threadsPerThreadgroup:'),
    end: selector('endEncoding'),
    handler: selector('addCompletedHandler:'),
    commit: selector('commit'),
    status: selector('status'),
    error: selector('error'),
    description: selector('localizedDescription'),
    encodedLength: selector('lengthOfBytesUsingEncoding:'),
    utf8: selector('UTF8String'),
  };
  const own = (pointer: ObjectHandle) => new FfiResource(pointer, objc.pointers.objc_release);
  const sizeOf = (dims: readonly [number, number, number]) => {
    const value = MTLSize.alloc();
    MTLSize.set(value, 'width', dims[0]);
    MTLSize.set(value, 'height', dims[1]);
    MTLSize.set(value, 'depth', dims[2]);
    return value;
  };
  const failure = (commandBuffer: ObjectHandle): string =>
    readCommandBufferFailure(commandBuffer, {
      withPool: withAutoreleasePool,
      readError: (cb) => ptr(cb, names.error),
      readDescription: (error) => ptr(error, names.description),
      readStatus: (cb) => size(cb, names.status),
      readEncodedLength: (description) => byteLength(description, names.encodedLength, 4),
      readUtf8: (description) => ptr(description, names.utf8),
      copyBytes: (data, length) => Pointer.copyFrom(data, length),
    });

  function encode(commandBuffer: ObjectHandle, dispatches: readonly NativeDispatch[]) {
    const encoder = ptr(commandBuffer, names.encoder);
    if (!encoder) throw new Error('Metal could not create a compute command encoder');
    try {
      for (const entry of dispatches) {
        setPipeline(encoder, names.pipeline, entry.pipeline);
        entry.buffers.forEach(({ buffer, offset }, index) =>
          setBuffer(encoder, names.buffer, buffer, offset, index),
        );
        if (entry.bytes) {
          setBytes(encoder, names.bytes, entry.bytes, entry.bytes.byteLength, entry.buffers.length);
        }
        dispatch(
          encoder,
          names.dispatch,
          sizeOf(entry.threadgroups),
          sizeOf(entry.threadsPerThreadgroup),
        );
      }
    } finally {
      // An encoder must end before its command buffer is committed or released.
      send(encoder, names.end);
    }
  }

  return async (queue: ObjectHandle, dispatches: readonly NativeDispatch[]): Promise<void> => {
    using commandBuffer = withAutoreleasePool(() => {
      const value = ptr(queue, names.commandBuffer);
      if (!value) throw new Error('Metal could not create a command buffer');
      const owned = own(retain(value));
      try {
        encode(owned.pointer, dispatches);
        return owned;
      } catch (error) {
        owned.close();
        throw error;
      }
    });
    await awaitCompletion({
      parameters: ['pointer'],
      // Keep the queue alive with the in-flight work even if its owner closes.
      retain: [queue],
      start: (block) => {
        addHandler(commandBuffer.pointer, names.handler, block);
        commit(commandBuffer.pointer, names.commit);
      },
      settle: () => {
        if (size(commandBuffer.pointer, names.status) !== STATUS_COMPLETED) {
          throw new Error(`Metal command buffer failed: ${failure(commandBuffer.pointer)}`);
        }
      },
    });
  };
}
