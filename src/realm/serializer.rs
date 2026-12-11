//! `internal:serializer` — V8 ValueSerializer / ValueDeserializer bindings.
//!
//! Exports four functions used by cross-thread message passing and
//! `structuredClone`:
//!
//! - `serialize(value: any, transferList?: ArrayBuffer[], sabOut?: SharedArrayBuffer[]) → Uint8Array[]`
//!   Serializes any structured-cloneable JS value to a byte buffer using V8's
//!   native wire format (the same format browsers use for postMessage).
//!   Returns a JS Array where `[0]` is the main bytes and `[1..]` are
//!   `Uint8Array` views over each transferred ArrayBuffer's backing store
//!   (the source buffers are detached).
//!   When `sabOut` is supplied, any `SharedArrayBuffer` backing stores
//!   referenced by `value` are captured into `sabOut` at message-local indices
//!   `0..N`; without `sabOut`, serializing a `SharedArrayBuffer` throws a
//!   DataCloneError.
//!
//! - `deserialize(bytes: Uint8Array, transferStores?: Uint8Array[], sabStores?: SharedArrayBuffer[]) → any`
//!   Deserializes a byte buffer produced by `serialize` back to a JS value.
//!   Must be called in the destination Isolate — the deserialized value is a
//!   fresh JS object in the current context.  If `transferStores` is provided,
//!   each entry is reconstructed as a fresh ArrayBuffer (preserving resizable
//!   `maxByteLength` when backed by a resizable buffer) and wired into the
//!   deserialized value at the corresponding transfer slot.  If `sabStores` is
//!   provided, `SharedArrayBuffer` IDs are resolved exclusively from that
//!   per-message slice (never from a process-global registry).
//!
//! - `clone(value: any, transferList?: ArrayBuffer[]) → any`
//!   Runs `ValueSerializer` and `ValueDeserializer` in one Rust call without
//!   allocating intermediate V8 `Uint8Array`s, moving transferred `ArrayBuffer`
//!   backing stores with zero copies and preserving resizable `maxByteLength`.
//!
//! - `detachArrayBuffer(buffer: ArrayBuffer) → boolean`
//!   Detaches an `ArrayBuffer`.

use std::{cell::RefCell, rc::Rc};

use ::v8;

use super::thread::ThreadMessage;

// ---------------------------------------------------------------------------
// Per-message BackingStore handles
//
// Allows SharedArrayBuffers and transferred ArrayBuffers to cross trusted
// in-process thread-Isolate boundaries without copying or any process-global
// lookup table. All in-process Isolates share the same ArrayBufferAllocator
// (see runtime::shared_allocator()); each message carries its own owned
// capability lists, which drop automatically when the message is consumed or
// discarded.
// ---------------------------------------------------------------------------

/// `Send + Sync` wrapper around a `SharedRef<BackingStore>`.
///
/// Safety:
/// - For `SharedArrayBuffer`: backing stores are designed for cross-thread
///   access and V8 manages their `std::shared_ptr` refcount atomically.
/// - For transferred `ArrayBuffer`: the source `ArrayBuffer` is detached before
///   the handle is sent across threads, so ownership is exclusive to the
///   receiving Isolate.
pub struct SendSyncBs(pub v8::SharedRef<v8::BackingStore>);
unsafe impl Send for SendSyncBs {}
unsafe impl Sync for SendSyncBs {}

impl std::fmt::Debug for SendSyncBs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SendSyncBs")
            .field("byte_length", &self.0.byte_length())
            .finish()
    }
}

/// Backing storage for one transferred `ArrayBuffer` inside a `ThreadMessage`.
///
/// In-process transports share `crate::runtime::shared_allocator()`, so they
/// move the detached `BackingStore` directly across Isolates with zero copies
/// (and preserve resizable `ArrayBuffer` `maxByteLength`). Process and remote
/// transports serialize raw bytes over the wire instead.
#[derive(Debug)]
pub enum TransferStore {
    BackingStore(SendSyncBs),
    Bytes(Vec<u8>),
}

impl TransferStore {
    /// Borrow the transferred bytes for wire serialization (e.g. process IPC).
    pub fn as_slice(&self) -> &[u8] {
        match self {
            Self::Bytes(bytes) => bytes.as_slice(),
            Self::BackingStore(bs) => {
                let len = bs.0.byte_length();
                if len == 0 {
                    return &[];
                }
                match bs.0.data() {
                    // SAFETY: The source ArrayBuffer was detached before placing
                    // this backing store into a ThreadMessage, so no JS Isolate
                    // can mutate it while owned by the message.
                    Some(ptr) => unsafe {
                        std::slice::from_raw_parts(ptr.as_ptr() as *const u8, len)
                    },
                    None => &[],
                }
            }
        }
    }

    pub fn len(&self) -> usize {
        match self {
            Self::Bytes(bytes) => bytes.len(),
            Self::BackingStore(bs) => bs.0.byte_length(),
        }
    }
}

/// Extract an optional JS `Array<SharedArrayBuffer>` argument into owned
/// per-message `SendSyncBs` handles.
///
/// Accepts `undefined` / `null` (returns empty `Vec`) or an `Array` whose own
/// elements are all `SharedArrayBuffer` instances. Throws `TypeError` and
/// returns `Err(())` for any other value.
pub(crate) fn extract_sab_stores(
    scope: &mut v8::PinScope,
    val: v8::Local<v8::Value>,
) -> Result<Vec<SendSyncBs>, ()> {
    if val.is_undefined() || val.is_null() {
        return Ok(Vec::new());
    }
    let Ok(arr) = v8::Local::<v8::Array>::try_from(val) else {
        crate::v8util::throw_type_error(scope, "sabStores must be an Array of SharedArrayBuffer");
        return Err(());
    };
    let count = arr.length();
    let mut stores = Vec::with_capacity(count as usize);
    for i in 0..count {
        let key = v8::String::new(scope, &i.to_string()).unwrap();
        if arr.has_own_property(scope, key.into()) != Some(true) {
            crate::v8util::throw_type_error(
                scope,
                "sabStores entries must be SharedArrayBuffer instances",
            );
            return Err(());
        }
        let Some(elem) = arr.get_index(scope, i) else {
            crate::v8util::throw_type_error(
                scope,
                "sabStores entries must be SharedArrayBuffer instances",
            );
            return Err(());
        };
        let Ok(sab) = v8::Local::<v8::SharedArrayBuffer>::try_from(elem) else {
            crate::v8util::throw_type_error(
                scope,
                "sabStores entries must be SharedArrayBuffer instances",
            );
            return Err(());
        };
        stores.push(SendSyncBs(sab.get_backing_store()));
    }
    Ok(stores)
}

// ---------------------------------------------------------------------------
// Delegate implementations
// ---------------------------------------------------------------------------

struct FinoSerializer {
    /// Per-message captured SAB backing stores, or `None` when the caller did
    /// not opt into SAB capture (disallowing SAB serialization on that path).
    sabs: Option<Rc<RefCell<Vec<SendSyncBs>>>>,
}

impl v8::ValueSerializerImpl for FinoSerializer {
    fn throw_data_clone_error<'s>(
        &self,
        scope: &mut v8::PinScope<'s, '_>,
        message: v8::Local<'s, v8::String>,
    ) {
        let exc = v8::Exception::error(scope, message);
        scope.throw_exception(exc);
    }

    fn get_shared_array_buffer_id<'s>(
        &self,
        scope: &mut v8::PinScope<'s, '_>,
        sab: v8::Local<'s, v8::SharedArrayBuffer>,
    ) -> Option<u32> {
        let Some(sabs_cell) = &self.sabs else {
            let msg = v8::String::new(
                scope,
                "SharedArrayBuffer cannot be serialized on this channel",
            )
            .unwrap();
            self.throw_data_clone_error(scope, msg);
            return None;
        };
        let bs = sab.get_backing_store();
        let ptr = bs.data().map_or(0usize, |p| p.as_ptr() as usize);
        let mut sabs = sabs_cell.borrow_mut();
        if ptr != 0
            && let Some(pos) = sabs.iter().position(|existing| {
                existing.0.data().map_or(0usize, |p| p.as_ptr() as usize) == ptr
            })
        {
            return u32::try_from(pos).ok();
        }
        let id = u32::try_from(sabs.len()).ok()?;
        sabs.push(SendSyncBs(bs));
        Some(id)
    }
}

struct FinoDeserializer {
    /// Per-message SAB backing stores attached by the trusted transport.
    sab_stores: Vec<SendSyncBs>,
}

impl v8::ValueDeserializerImpl for FinoDeserializer {
    fn get_shared_array_buffer_from_id<'s>(
        &self,
        scope: &mut v8::PinScope<'s, '_>,
        id: u32,
    ) -> Option<v8::Local<'s, v8::SharedArrayBuffer>> {
        let bs = &self.sab_stores.get(id as usize)?.0;
        Some(v8::SharedArrayBuffer::with_backing_store(scope, bs))
    }
}

// ---------------------------------------------------------------------------
// Synthetic module
// ---------------------------------------------------------------------------

pub fn create_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let export_names: Vec<v8::Local<v8::String>> =
        ["serialize", "deserialize", "clone", "detachArrayBuffer"]
            .iter()
            .map(|n| v8::String::new(scope, n).unwrap())
            .collect();

    let module_name = v8::String::new(scope, "internal:serializer").unwrap();
    v8::Module::create_synthetic_module(scope, module_name, &export_names, eval_steps)
}

fn eval_steps<'a>(
    context: v8::Local<'a, v8::Context>,
    module: v8::Local<'a, v8::Module>,
) -> Option<v8::Local<'a, v8::Value>> {
    v8::callback_scope!(unsafe let scope, context);

    crate::set_fn!(scope, module, "serialize", native_serialize);
    crate::set_fn!(scope, module, "deserialize", native_deserialize);
    crate::set_fn!(scope, module, "clone", native_clone);
    crate::set_fn!(
        scope,
        module,
        "detachArrayBuffer",
        native_detach_array_buffer
    );

    Some(v8::undefined(scope).into())
}

fn native_detach_array_buffer(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(args.get(0)) else {
        let msg =
            v8::String::new(scope, "detachArrayBuffer: argument must be an ArrayBuffer").unwrap();
        let exc = v8::Exception::type_error(scope, msg);
        scope.throw_exception(exc);
        return;
    };
    rv.set(v8::Boolean::new(scope, ab.detach(None).unwrap_or(false)).into());
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn throw_clone_error(scope: &mut v8::PinScope, message: &str) {
    let msg = v8::String::new(scope, message).unwrap();
    let exc = v8::Exception::error(scope, msg);
    scope.throw_exception(exc);
}

/// Extract an optional JS `Array<ArrayBuffer>` transfer list and verify every
/// entry is non-detached, unique, and (when `reject_non_detachable` is set)
/// detachable.
fn extract_transfer_abs<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    val: v8::Local<v8::Value>,
    reject_non_detachable: bool,
) -> Result<Vec<v8::Local<'s, v8::ArrayBuffer>>, ()> {
    let Ok(arr) = v8::Local::<v8::Array>::try_from(val) else {
        return Ok(Vec::new());
    };
    let count = arr.length();
    let mut abs = Vec::with_capacity(count as usize);
    for i in 0..count {
        if let Some(elem) = arr.get_index(scope, i)
            && let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(elem)
        {
            if ab.was_detached() {
                throw_clone_error(scope, "Cannot transfer a detached ArrayBuffer");
                return Err(());
            }
            if reject_non_detachable && !ab.is_detachable() {
                throw_clone_error(scope, "Cannot transfer a non-detachable ArrayBuffer");
                return Err(());
            }
            if abs.contains(&ab) {
                throw_clone_error(scope, "Duplicate ArrayBuffer in transfer list");
                return Err(());
            }
            abs.push(ab);
        }
    }
    Ok(abs)
}

fn array_buffer_max_byte_length(
    scope: &mut v8::PinScope,
    ab: v8::Local<v8::ArrayBuffer>,
) -> Option<usize> {
    let key = v8::String::new(scope, "maxByteLength")?;
    let val = ab.get(scope, key.into())?;
    let num = val.number_value(scope)?;
    if num.is_finite() && num >= 0.0 {
        Some(num as usize)
    } else {
        None
    }
}

fn new_resizable_array_buffer<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    byte_length: usize,
    max_byte_length: usize,
) -> Option<v8::Local<'s, v8::ArrayBuffer>> {
    let context = scope.get_current_context();
    let global = context.global(scope);
    let ctor_key = v8::String::new(scope, "ArrayBuffer")?;
    let ctor_val = global.get(scope, ctor_key.into())?;
    let ctor = v8::Local::<v8::Function>::try_from(ctor_val).ok()?;
    let opts = v8::Object::new(scope);
    let max_key = v8::String::new(scope, "maxByteLength")?;
    let max_val = v8::Number::new(scope, max_byte_length as f64);
    opts.create_data_property(scope, max_key.into(), max_val.into());
    let len_val = v8::Number::new(scope, byte_length as f64);
    let instance = ctor.new_instance(scope, &[len_val.into(), opts.into()])?;
    v8::Local::<v8::ArrayBuffer>::try_from(v8::Local::<v8::Value>::from(instance)).ok()
}

/// Reconstruct a fresh `ArrayBuffer` copying bytes directly from a `Uint8Array`
/// view without an intermediate `Vec<u8>`, preserving `maxByteLength` when the
/// source buffer is resizable.
fn copy_store_u8a_to_ab<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    store_u8a: v8::Local<v8::Uint8Array>,
) -> v8::Local<'s, v8::ArrayBuffer> {
    let offset = store_u8a.byte_offset();
    let len = store_u8a.byte_length();
    let Some(src_ab) = store_u8a.buffer(scope) else {
        return v8::ArrayBuffer::new(scope, 0);
    };
    let src_bs = src_ab.get_backing_store();
    if src_bs.is_resizable_by_user_javascript()
        && let Some(max_len) = array_buffer_max_byte_length(scope, src_ab)
        && let Some(resizable_ab) = new_resizable_array_buffer(scope, len, max_len.max(len))
    {
        if len > 0
            && let (Some(src_ptr), Some(dst_ptr)) = (src_ab.data(), resizable_ab.data())
        {
            // SAFETY: Both pointers belong to live V8 ArrayBuffers within this
            // scope, and `offset + len <= src_ab.byte_length()` holds for any
            // valid Uint8Array view.
            unsafe {
                std::ptr::copy_nonoverlapping(
                    (src_ptr.as_ptr() as *const u8).add(offset),
                    dst_ptr.as_ptr() as *mut u8,
                    len,
                );
            }
        }
        return resizable_ab;
    }

    let bs = v8::ArrayBuffer::new_backing_store(scope, len);
    if len > 0
        && let Some(src_ptr) = src_ab.data()
    {
        let dst_ptr = bs.data().unwrap().as_ptr() as *mut u8;
        // SAFETY: `bs` is freshly allocated with length `len` and `src_ptr +
        // offset` is valid for `len` bytes inside the live source ArrayBuffer.
        unsafe {
            std::ptr::copy_nonoverlapping(
                (src_ptr.as_ptr() as *const u8).add(offset),
                dst_ptr,
                len,
            );
        }
    }
    v8::ArrayBuffer::with_backing_store(scope, &bs.make_shared())
}

/// Copy a JS `Uint8Array` transfer store into an owned `TransferStore`,
/// preserving resizable `ArrayBuffer` `maxByteLength` via `TransferStore::BackingStore`
/// when backed by a resizable buffer.
pub(crate) fn copy_store_u8a_to_transfer_store(
    scope: &mut v8::PinScope,
    store_u8a: v8::Local<v8::Uint8Array>,
) -> Option<TransferStore> {
    let src_ab = store_u8a.buffer(scope)?;
    if src_ab.get_backing_store().is_resizable_by_user_javascript() {
        let cloned_ab = copy_store_u8a_to_ab(scope, store_u8a);
        return Some(TransferStore::BackingStore(SendSyncBs(
            cloned_ab.get_backing_store(),
        )));
    }
    super::bytes::u8a_slice_to_vec(scope, store_u8a).map(TransferStore::Bytes)
}

// ---------------------------------------------------------------------------
// Direct ThreadMessage serialization / deserialization (zero-copy fast path)
// ---------------------------------------------------------------------------

/// Serialize a JS value directly into a `ThreadMessage` without allocating
/// intermediate V8 `Uint8Array`s.
///
/// When `in_process` is `true`, transferred `ArrayBuffer` backing stores are
/// moved as `TransferStore::BackingStore` (zero copies, preserving resizable
/// `maxByteLength`) and `SharedArrayBuffer`s are captured per-message. When
/// `in_process` is `false`, transferred `ArrayBuffer`s are copied into
/// `TransferStore::Bytes` and `SharedArrayBuffer`s are rejected.
pub(crate) fn serialize_to_thread_message(
    scope: &mut v8::PinScope,
    header_arg: v8::Local<v8::Value>,
    value: v8::Local<v8::Value>,
    transfer_abs_arg: v8::Local<v8::Value>,
    transfer_ports_arg: v8::Local<v8::Value>,
    in_process: bool,
) -> Option<ThreadMessage> {
    let header = super::bytes::u8a_to_vec(scope, header_arg).unwrap_or_default();
    let Ok(transfer_abs) = extract_transfer_abs(scope, transfer_abs_arg, true) else {
        return None;
    };
    let transfer_ports = super::thread::extract_port_infos(scope, transfer_ports_arg);

    let sabs_cell = if in_process {
        Some(Rc::new(RefCell::new(Vec::new())))
    } else {
        None
    };

    let ser = v8::ValueSerializer::new(
        scope,
        Box::new(FinoSerializer {
            sabs: sabs_cell.as_ref().map(Rc::clone),
        }),
    );

    use v8::ValueSerializerHelper;
    ser.write_header();
    for (i, &ab) in transfer_abs.iter().enumerate() {
        ser.transfer_array_buffer(i as u32, ab);
    }

    let context = scope.get_current_context();
    ser.write_value(context, value)?;

    let transfer_stores: Vec<TransferStore> = if in_process {
        transfer_abs
            .iter()
            .map(|ab| TransferStore::BackingStore(SendSyncBs(ab.get_backing_store())))
            .collect()
    } else {
        transfer_abs
            .iter()
            .map(|ab| {
                let bytes = if let Some(ptr) = ab.data() {
                    let len = ab.byte_length();
                    // SAFETY: pointer into live AB whose lifetime covers this frame.
                    unsafe { std::slice::from_raw_parts(ptr.as_ptr() as *const u8, len).to_vec() }
                } else {
                    Vec::new()
                };
                TransferStore::Bytes(bytes)
            })
            .collect()
    };

    let data = ser.release();

    for ab in &transfer_abs {
        let _ = ab.detach(None);
    }

    let sab_stores = sabs_cell
        .map(|cell| std::mem::take(&mut *cell.borrow_mut()))
        .unwrap_or_default();

    Some(ThreadMessage {
        header,
        data,
        transfer_stores,
        transfer_ports,
        sab_stores,
    })
}

/// Deserialize a batch of `ThreadMessage`s directly into JS values without
/// allocating intermediate `Uint8Array`s for `data` or `transfer_stores`.
///
/// Returns an Array of 4-element tuples: `[ok: boolean, valueOrError, ports, header]`.
pub(crate) fn deserialize_message_array<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    messages: Vec<ThreadMessage>,
) -> v8::Local<'s, v8::Array> {
    use v8::ValueDeserializerHelper;

    let mut outer_elems: Vec<v8::Local<v8::Value>> = Vec::with_capacity(messages.len());
    for msg in messages {
        let header: v8::Local<v8::Value> = super::bytes::vec_to_u8a(scope, &msg.header)
            .map(Into::into)
            .unwrap_or_else(|| v8::undefined(scope).into());

        let mut ports_elems: Vec<v8::Local<v8::Value>> =
            Vec::with_capacity(msg.transfer_ports.len());
        for pi in &msg.transfer_ports {
            let h: v8::Local<v8::Value> = v8::Number::new(scope, pi.handle as f64).into();
            let fd: v8::Local<v8::Value> = v8::Number::new(scope, pi.wake_read_fd as f64).into();
            let pair = v8::Array::new_with_elements(scope, &[h, fd]);
            ports_elems.push(pair.into());
        }
        let ports_arr = v8::Array::new_with_elements(scope, &ports_elems);

        let transfer_abs: Vec<v8::Local<v8::ArrayBuffer>> = msg
            .transfer_stores
            .into_iter()
            .map(|store| match store {
                TransferStore::BackingStore(bs) => {
                    v8::ArrayBuffer::with_backing_store(scope, &bs.0)
                }
                TransferStore::Bytes(bytes) => {
                    let len = bytes.len();
                    let bs = v8::ArrayBuffer::new_backing_store(scope, len);
                    if len > 0 {
                        let dst = bs.data().unwrap().as_ptr() as *mut u8;
                        // SAFETY: freshly allocated backing store with length `len`.
                        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, len) };
                    }
                    v8::ArrayBuffer::with_backing_store(scope, &bs.make_shared())
                }
            })
            .collect();

        let (ok, payload): (bool, v8::Local<v8::Value>) = {
            v8::tc_scope!(tc, scope);
            let context = tc.get_current_context();
            let deser = v8::ValueDeserializer::new(
                tc,
                Box::new(FinoDeserializer {
                    sab_stores: msg.sab_stores,
                }),
                &msg.data,
            );
            for (i, ab) in transfer_abs.iter().enumerate() {
                deser.transfer_array_buffer(i as u32, *ab);
            }
            let decoded = deser
                .read_header(context)
                .and_then(|_| deser.read_value(context));
            if let Some(val) = decoded {
                (true, val)
            } else if let Some(exc) = tc.exception() {
                (false, exc)
            } else {
                let err_msg = v8::String::new(tc, "deserialize: failed to read value").unwrap();
                (false, v8::Exception::error(tc, err_msg))
            }
        };

        let ok_val: v8::Local<v8::Value> = v8::Boolean::new(scope, ok).into();
        let tuple =
            v8::Array::new_with_elements(scope, &[ok_val, payload, ports_arr.into(), header]);
        outer_elems.push(tuple.into());
    }
    v8::Array::new_with_elements(scope, &outer_elems)
}

// ---------------------------------------------------------------------------
// serialize(value: any, transferList?: ArrayBuffer[]) → Uint8Array[]
//
// Returns a JS Array where element [0] is the main serialized bytes and
// elements [1..] are Uint8Array views over the moved backing store of each
// transferred ArrayBuffer.  The source buffers are detached after extraction.
// ---------------------------------------------------------------------------

fn native_serialize(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let value = args.get(0);
    let context = scope.get_current_context();

    // Keep `reject_non_detachable = false` for `native_serialize`: callers such
    // as Web Streams `_transferByteStreamBuffer` rely on `structuredClone`
    // leaving a non-detachable `WebAssembly.Memory.buffer` un-detached so they
    // can surface a spec `TypeError`. Non-detachable entries fall back to a
    // byte copy below so their backing store is never aliased.
    let Ok(transfer_abs) = extract_transfer_abs(scope, args.get(1), false) else {
        return;
    };

    let sab_out_arg = args.get(2);
    let sab_out_arr = if sab_out_arg.is_undefined() || sab_out_arg.is_null() {
        None
    } else if let Ok(arr) = v8::Local::<v8::Array>::try_from(sab_out_arg) {
        Some(arr)
    } else {
        crate::v8util::throw_type_error(scope, "serialize: third argument must be an Array");
        return;
    };
    let sabs_cell = sab_out_arr.map(|_| Rc::new(RefCell::new(Vec::new())));

    let ser = v8::ValueSerializer::new(
        scope,
        Box::new(FinoSerializer {
            sabs: sabs_cell.as_ref().map(Rc::clone),
        }),
    );

    use v8::ValueSerializerHelper;
    ser.write_header();

    for (i, &ab) in transfer_abs.iter().enumerate() {
        ser.transfer_array_buffer(i as u32, ab);
    }

    if ser.write_value(context, value).is_none() {
        return;
    }

    // Capture each detachable BackingStore handle BEFORE detaching so we can
    // move it into the returned Uint8Array with zero copies (preserving
    // resizable maxByteLength). Non-detachable buffers fall back to a byte copy
    // so we never alias an active external buffer (e.g. WebAssembly.Memory).
    let transfer_stores: Vec<TransferStore> = transfer_abs
        .iter()
        .map(|ab| {
            if ab.is_detachable() {
                TransferStore::BackingStore(SendSyncBs(ab.get_backing_store()))
            } else {
                let bytes = if let Some(ptr) = ab.data() {
                    let len = ab.byte_length();
                    // SAFETY: pointer into live AB whose lifetime covers this frame.
                    unsafe { std::slice::from_raw_parts(ptr.as_ptr() as *const u8, len).to_vec() }
                } else {
                    Vec::new()
                };
                TransferStore::Bytes(bytes)
            }
        })
        .collect();

    let main_bytes = ser.release();

    // Populate the caller-supplied `sabOut` array with captured SharedArrayBuffers.
    // Use `create_data_property` so `Array.prototype` setters cannot intercept.
    if let (Some(sab_out), Some(sabs_cell)) = (sab_out_arr, sabs_cell) {
        let sabs = sabs_cell.borrow();
        for (i, bs) in sabs.iter().enumerate() {
            let sab = v8::SharedArrayBuffer::with_backing_store(scope, &bs.0);
            let key = v8::String::new(scope, &i.to_string()).unwrap();
            sab_out.create_data_property(scope, key.into(), sab.into());
        }
    }

    // Detach each transferred ArrayBuffer (neuter it per transfer semantics).
    for ab in &transfer_abs {
        let _ = ab.detach(None);
    }

    // Build return Array: [mainBytes, store0, store1, ...].
    // Construct via `new_with_elements` so `Array.prototype[i]` setters cannot
    // intercept or drop serialized buffers.
    let mut elements: Vec<v8::Local<v8::Value>> = Vec::with_capacity(1 + transfer_stores.len());
    elements.push(
        super::bytes::vec_to_u8a(scope, &main_bytes)
            .map(Into::into)
            .unwrap_or_else(|| v8::undefined(scope).into()),
    );
    for store in &transfer_stores {
        match store {
            TransferStore::BackingStore(bs) => {
                let len = bs.0.byte_length();
                let ab = v8::ArrayBuffer::with_backing_store(scope, &bs.0);
                elements.push(
                    v8::Uint8Array::new(scope, ab, 0, len)
                        .map(Into::into)
                        .unwrap_or_else(|| v8::undefined(scope).into()),
                );
            }
            TransferStore::Bytes(bytes) => {
                elements.push(
                    super::bytes::vec_to_u8a(scope, bytes)
                        .map(Into::into)
                        .unwrap_or_else(|| v8::undefined(scope).into()),
                );
            }
        }
    }
    let result = v8::Array::new_with_elements(scope, &elements);

    rv.set(result.into());
}

// ---------------------------------------------------------------------------
// deserialize(bytes: Uint8Array, transferStores?: Uint8Array[]) → any
//
// Reconstructs a value from bytes produced by `serialize`.  If `transferStores`
// is provided, each element is turned into a fresh ArrayBuffer (preserving
// resizable maxByteLength) and registered with the deserializer so transferred
// back-references resolve correctly.
// ---------------------------------------------------------------------------

fn native_deserialize(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let buf_arg = args.get(0);
    let Ok(u8a) = v8::Local::<v8::Uint8Array>::try_from(buf_arg) else {
        let msg = v8::String::new(scope, "deserialize: argument must be a Uint8Array").unwrap();
        let exc = v8::Exception::error(scope, msg);
        scope.throw_exception(exc);
        return;
    };

    // Build the transfer-store ArrayBuffers BEFORE creating the deserializer so
    // we can freely use `scope`. Copies directly from `store_u8a.buffer().data()`
    // without allocating an intermediate `Vec<u8>`.
    let transfer_abs: Vec<v8::Local<v8::ArrayBuffer>> =
        if let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(1)) {
            let count = arr.length();
            let mut abs = Vec::with_capacity(count as usize);
            for i in 0..count {
                if let Some(elem) = arr.get_index(scope, i)
                    && let Ok(store_u8a) = v8::Local::<v8::Uint8Array>::try_from(elem)
                {
                    abs.push(copy_store_u8a_to_ab(scope, store_u8a));
                }
            }
            abs
        } else {
            Vec::new()
        };

    let Ok(sab_stores) = extract_sab_stores(scope, args.get(2)) else {
        return;
    };

    // Access the underlying bytes directly from the backing store.
    let Some(ab) = u8a.buffer(scope) else {
        let msg = v8::String::new(scope, "deserialize: no backing buffer").unwrap();
        let exc = v8::Exception::error(scope, msg);
        scope.throw_exception(exc);
        return;
    };
    let Some(data_ptr) = ab.data() else {
        let msg = v8::String::new(scope, "deserialize: detached ArrayBuffer").unwrap();
        let exc = v8::Exception::error(scope, msg);
        scope.throw_exception(exc);
        return;
    };

    let offset = u8a.byte_offset();
    let len = u8a.byte_length();
    // SAFETY: data_ptr points into a live V8 ArrayBuffer we own for this scope;
    // the slice does not outlive this call frame.
    let bytes =
        unsafe { std::slice::from_raw_parts((data_ptr.as_ptr() as *const u8).add(offset), len) };

    let context = scope.get_current_context();
    let deser = v8::ValueDeserializer::new(scope, Box::new(FinoDeserializer { sab_stores }), bytes);

    use v8::ValueDeserializerHelper;

    for (i, ab) in transfer_abs.iter().enumerate() {
        deser.transfer_array_buffer(i as u32, *ab);
    }

    if deser.read_header(context).is_none() {
        return;
    }

    match deser.read_value(context) {
        Some(val) => rv.set(val),
        None => {
            let msg = v8::String::new(scope, "deserialize: failed to read value").unwrap();
            let exc = v8::Exception::error(scope, msg);
            scope.throw_exception(exc);
        }
    }
}

// ---------------------------------------------------------------------------
// clone(value: any, transferList?: ArrayBuffer[]) → any
//
// Runs ValueSerializer and ValueDeserializer in a single Rust call with zero
// intermediate V8 Uint8Arrays and zero-copy ArrayBuffer backing-store moves.
// ---------------------------------------------------------------------------

fn native_clone(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let value = args.get(0);
    let context = scope.get_current_context();

    let Ok(transfer_abs) = extract_transfer_abs(scope, args.get(1), true) else {
        return;
    };

    let sabs_cell = Rc::new(RefCell::new(Vec::new()));
    let ser = v8::ValueSerializer::new(
        scope,
        Box::new(FinoSerializer {
            sabs: Some(Rc::clone(&sabs_cell)),
        }),
    );

    use v8::ValueSerializerHelper;
    ser.write_header();
    for (i, &ab) in transfer_abs.iter().enumerate() {
        ser.transfer_array_buffer(i as u32, ab);
    }

    if ser.write_value(context, value).is_none() {
        return;
    }

    let transfer_stores: Vec<v8::SharedRef<v8::BackingStore>> = transfer_abs
        .iter()
        .map(|ab| ab.get_backing_store())
        .collect();

    let main_bytes = ser.release();

    for ab in &transfer_abs {
        let _ = ab.detach(None);
    }

    let sab_stores = std::mem::take(&mut *sabs_cell.borrow_mut());
    let deser_abs: Vec<v8::Local<v8::ArrayBuffer>> = transfer_stores
        .iter()
        .map(|bs| v8::ArrayBuffer::with_backing_store(scope, bs))
        .collect();

    let deser = v8::ValueDeserializer::new(
        scope,
        Box::new(FinoDeserializer { sab_stores }),
        &main_bytes,
    );

    use v8::ValueDeserializerHelper;
    for (i, ab) in deser_abs.iter().enumerate() {
        deser.transfer_array_buffer(i as u32, *ab);
    }

    if deser.read_header(context).is_none() {
        return;
    }

    match deser.read_value(context) {
        Some(val) => rv.set(val),
        None => {
            let msg = v8::String::new(scope, "clone: failed to read value").unwrap();
            let exc = v8::Exception::error(scope, msg);
            scope.throw_exception(exc);
        }
    }
}
