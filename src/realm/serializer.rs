//! `internal:serializer` — V8 ValueSerializer / ValueDeserializer bindings.
//!
//! Exports three functions used by cross-thread message passing and
//! `structuredClone`:
//!
//! - `serialize(value: any, transferList?: ArrayBuffer[], sabOut?: SharedArrayBuffer[]) → Uint8Array[]`
//!   Serializes any structured-cloneable JS value to a byte buffer using V8's
//!   native wire format (the same format browsers use for postMessage).
//!   Returns a JS Array where `[0]` is the main bytes and `[1..]` are the raw
//!   data bytes of each transferred ArrayBuffer (which is then detached).
//!   When `sabOut` is supplied, any `SharedArrayBuffer` backing stores
//!   referenced by `value` are captured into `sabOut` at message-local indices
//!   `0..N`; without `sabOut`, serializing a `SharedArrayBuffer` throws a
//!   DataCloneError.
//!
//! - `deserialize(bytes: Uint8Array, transferStores?: Uint8Array[], sabStores?: SharedArrayBuffer[]) → any`
//!   Deserializes a byte buffer produced by `serialize` back to a JS value.
//!   Must be called in the destination Isolate — the deserialized value is a
//!   fresh JS object in the current context.  If `transferStores` is provided,
//!   each entry is reconstructed as a fresh ArrayBuffer and wired into the
//!   deserialized value at the corresponding transfer slot.  If `sabStores` is
//!   provided, `SharedArrayBuffer` IDs are resolved exclusively from that
//!   per-message slice (never from a process-global registry).

use std::{cell::RefCell, rc::Rc};

use ::v8;

// ---------------------------------------------------------------------------
// Per-message SharedArrayBuffer backing store handle
//
// Allows SABs to cross trusted in-process thread-Isolate boundaries without
// any process-global lookup table. Both Isolates share the same
// ArrayBufferAllocator (see runtime::shared_allocator()); each message carries
// its own `Vec<SendSyncBs>` capability list, which drops automatically when
// the message is consumed or discarded.
// ---------------------------------------------------------------------------

/// `Send + Sync` wrapper around a `SharedArrayBuffer`'s `SharedRef<BackingStore>`.
///
/// Safety: `SharedArrayBuffer` backing stores are designed for cross-thread
/// access and V8 manages their `std::shared_ptr` refcount atomically.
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
        ["serialize", "deserialize", "detachArrayBuffer"]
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

// ---------------------------------------------------------------------------
// serialize(value: any, transferList?: ArrayBuffer[]) → Uint8Array[]
//
// Returns a JS Array where element [0] is the main serialized bytes and
// elements [1..] are the raw backing-store bytes of each transferred
// ArrayBuffer.  The transferred buffers are detached after extraction.
// ---------------------------------------------------------------------------

fn native_serialize(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let value = args.get(0);
    let context = scope.get_current_context();

    // Extract optional transfer list (Array of ArrayBuffer) before the serializer
    // is created so we can freely use `scope`.
    let transfer_abs: Vec<v8::Local<v8::ArrayBuffer>> =
        if let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(1)) {
            let count = arr.length();
            let mut abs = Vec::with_capacity(count as usize);
            for i in 0..count {
                let idx = v8::Integer::new(scope, i as i32);
                if let Some(elem) = arr.get(scope, idx.into())
                    && let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(elem)
                {
                    abs.push(ab);
                }
            }
            abs
        } else {
            Vec::new()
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

    // Create serializer.  `new` only borrows `scope` transiently to get the
    // Isolate pointer; the returned `ValueSerializer<'_>` lifetime is tied to
    // the delegate, not to `scope`.
    let ser = v8::ValueSerializer::new(
        scope,
        Box::new(FinoSerializer {
            sabs: sabs_cell.as_ref().map(Rc::clone),
        }),
    );

    use v8::ValueSerializerHelper;
    ser.write_header();

    // Register each ArrayBuffer as a transfer (V8 will write a back-reference).
    for (i, &ab) in transfer_abs.iter().enumerate() {
        ser.transfer_array_buffer(i as u32, ab);
    }

    if ser.write_value(context, value).is_none() {
        // Exception was thrown by the delegate.
        return;
    }

    // Save backing-store data BEFORE detaching so we can ship it with the message.
    let transfer_data: Vec<Vec<u8>> = transfer_abs
        .iter()
        .map(|ab| {
            if let Some(ptr) = ab.data() {
                let len = ab.byte_length();
                // SAFETY: pointer into live AB whose lifetime covers this frame.
                unsafe { std::slice::from_raw_parts(ptr.as_ptr() as *const u8, len).to_vec() }
            } else {
                Vec::new()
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
    let mut elements: Vec<v8::Local<v8::Value>> = Vec::with_capacity(1 + transfer_data.len());
    elements.push(
        super::bytes::vec_to_u8a(scope, &main_bytes)
            .map(Into::into)
            .unwrap_or_else(|| v8::undefined(scope).into()),
    );
    for store_bytes in &transfer_data {
        elements.push(
            super::bytes::vec_to_u8a(scope, store_bytes)
                .map(Into::into)
                .unwrap_or_else(|| v8::undefined(scope).into()),
        );
    }
    let result = v8::Array::new_with_elements(scope, &elements);

    rv.set(result.into());
}

// ---------------------------------------------------------------------------
// deserialize(bytes: Uint8Array, transferStores?: Uint8Array[]) → any
//
// Reconstructs a value from bytes produced by `serialize`.  If `transferStores`
// is provided, each element is turned into a fresh ArrayBuffer and registered
// with the deserializer so transferred back-references resolve correctly.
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
    // we can freely use `scope`.  Each store is a fresh AB containing a copy of
    // the transferred bytes.
    let transfer_abs: Vec<v8::Local<v8::ArrayBuffer>> =
        if let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(1)) {
            let count = arr.length();
            let mut abs = Vec::with_capacity(count as usize);
            for i in 0..count {
                let idx = v8::Integer::new(scope, i as i32);
                if let Some(elem) = arr.get(scope, idx.into())
                    && let Ok(store_u8a) = v8::Local::<v8::Uint8Array>::try_from(elem)
                {
                    let raw = super::bytes::u8a_slice_to_vec(scope, store_u8a).unwrap_or_default();
                    let len = raw.len();
                    let bs = v8::ArrayBuffer::new_backing_store(scope, len);
                    if !raw.is_empty() {
                        let dst = bs.data().unwrap().as_ptr() as *mut u8;
                        // SAFETY: freshly allocated backing store.
                        unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), dst, len) };
                    }
                    let ab = v8::ArrayBuffer::with_backing_store(scope, &bs.make_shared());
                    abs.push(ab);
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

    // Register each reconstructed ArrayBuffer as a transfer slot.
    for (i, ab) in transfer_abs.iter().enumerate() {
        deser.transfer_array_buffer(i as u32, *ab);
    }

    if deser.read_header(context).is_none() {
        // Exception thrown or invalid data — propagate.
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
