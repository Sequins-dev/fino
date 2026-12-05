/**
 * Await one Objective-C completion block as a Promise.
 *
 * Apple asynchronous APIs report completion by invoking a block, often on a
 * framework thread. The block wraps an `FfiCallback`, whose cross-thread calls
 * are delivered to this Realm's event loop while the native thread waits for
 * the handler to return. Arguments are therefore valid for the duration of
 * `settle`, which runs inside its own autorelease pool and must retain anything
 * it keeps.
 *
 * Each object in `retain` gets one reference owned by the block itself, so it
 * lives until the framework releases its last block copy, even if this Realm
 * has already settled or shut down. Only the first invocation settles; native
 * work cannot be cancelled through this helper.
 *
 * References:
 * - [Block ownership](https://clang.llvm.org/docs/Block-ABI-Apple.html)
 *
 * @internal
 */
import { dlopen, FfiCallback } from 'fino:ffi';
import type { NativeTypeDescriptor } from 'fino:ffi';
import { retain, withAutoreleasePool } from './index.ts';
import type { ObjectHandle } from './index.ts';

/** One completion-block registration. */
export interface CompletionOptions<T> {
  /** Block parameter types, excluding the implicit block literal argument. */
  readonly parameters: readonly NativeTypeDescriptor[];
  /** Objects the block keeps alive until its last native copy is released. */
  readonly retain?: readonly ObjectHandle[];
  /** Hand the block to the native API; runs synchronously in an autorelease pool. */
  start(block: ObjectHandle): void;
  /** Map the block's arguments to a result; throwing rejects the returned promise. */
  settle(...args: any[]): T;
}

function openRuntime() {
  return dlopen('/usr/lib/libobjc.A.dylib', {
    objc_release: { parameters: ['pointer'], result: 'void' },
  });
}
// Keep the library handle alive while blocks may still reference its destructor.
let runtime: ReturnType<typeof openRuntime> | undefined;
function releaseFunction(): ArrayBuffer {
  runtime ??= openRuntime();
  return runtime.pointers.objc_release;
}

/** Start native work and resolve with `settle`'s result when its block is first invoked. */
export async function awaitCompletion<T>(options: CompletionOptions<T>): Promise<T> {
  let callback: InstanceType<typeof FfiCallback> | undefined;
  let block: ReturnType<InstanceType<typeof FfiCallback>['block']> | undefined;
  // A callback registration alone is not an event-loop liveness reference.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      callback = new FfiCallback(
        { parameters: [...options.parameters], result: 'void' },
        (...args: unknown[]) => {
          if (settled) return;
          settled = true;
          try {
            resolve(withAutoreleasePool(() => options.settle(...args)));
          } catch (error) {
            reject(error);
          }
        },
      );
      const destructor = releaseFunction();
      block = callback.block(
        (options.retain ?? []).map((pointer) => ({
          pointer: retain(pointer),
          release: destructor,
        })),
      );
      withAutoreleasePool(() => options.start(block!.pointer));
    });
  } finally {
    clearInterval(keepAlive);
    callback?.close();
    block?.close();
  }
}
