/**
 * internal:gpu/held — compatibility re-export of `internal:concurrency/held`.
 *
 * `Held<H>` lives in `internal:concurrency/held` so GPU drivers, Vulkan, and
 * local model contexts share the same deferred-release primitive.
 *
 * @internal
 */
export { Held, type Use } from 'internal:concurrency/held';
