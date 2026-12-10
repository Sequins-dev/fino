/**
 * internal:net/quic/core — compatibility barrel over the split QUIC modules.
 *
 * Re-exports types, option normalizers, event classes, native FFI struct
 * wrappers, and endpoint/routing machinery from their focused submodules.
 *
 * @internal
 */
export * from './types.ts';
export * from './options.ts';
export * from './events.ts';
export * from './native-structs.ts';
export * from './endpoint.ts';
