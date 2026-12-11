//! V8 FFI call dispatch — marshals V8 `Local<Value>` arguments to native
//! types, invokes the foreign function via libffi, and converts the return
//! value back to a `Local<Value>`.
//!
//! Buffer arguments pin their backing store for the duration of the call by
//! holding a `SharedRef<BackingStore>` in `_store_pins`.

use std::ffi::c_void;
use std::sync::Arc;

use ::v8;
use libffi::middle::{Arg, Ret, arg};
use libffi::middle::{Cif, CodePtr};
use smallvec::SmallVec;

use crate::v8util;

/// Everything a background thread needs to execute one async FFI call.
/// Declared as a named struct (not a tuple) to prevent the compiler from
/// decomposing it and exposing the non-Send inner types to the `Send` check.
struct AsyncFfiWork {
    cif: Arc<super::library::SharedCif>,
    code_ptr: CodePtr,
    result_type: NativeType,
    owned_args: SmallVec<[OwnedArg; 8]>,
    _store_pins: SmallVec<[v8::SharedRef<v8::BackingStore>; 4]>,
    /// Keeps the `dlopen` library mapped until the background C call returns,
    /// even if JS calls `lib.close()` while this call is in flight.
    _lib_guard: Option<Arc<super::library::DynLib>>,
}
// SAFETY: Cif / CodePtr are immutable read-only ABI metadata used only on the
// background thread during the call. BackingStore references are thread-safe
// handles used only to keep ArrayBuffer storage alive until the C call returns.
unsafe impl Send for AsyncFfiWork {}

impl AsyncFfiWork {
    /// Execute the FFI call on the calling (background) thread.
    /// Consuming `self` via a method keeps the captured variable as
    /// `AsyncFfiWork` (not decomposed into individual non-Send fields).
    fn execute(self) -> Result<crate::async_rt::RawFfiResult, String> {
        call_scalar_sync(
            &self.cif,
            self.code_ptr,
            &self.result_type,
            &self.owned_args,
        )
    }
}

use super::library::FfiSymbol;
use super::pointer;
use super::types::{NativeType, NativeValue};

pub struct CallScratch {
    storage: SmallVec<[NativeValue; 8]>,
    struct_storage: SmallVec<[Vec<u8>; 4]>,
    store_pins: SmallVec<[v8::SharedRef<v8::BackingStore>; 4]>,
}

impl CallScratch {
    pub fn new() -> Self {
        Self {
            storage: SmallVec::new(),
            struct_storage: SmallVec::new(),
            store_pins: SmallVec::new(),
        }
    }

    fn prepare(&mut self, len: usize) {
        self.storage.clear();
        self.storage.resize(len, NativeValue::default());
        self.struct_storage.clear();
        self.store_pins.clear();
    }
}

/// Marshal `js_args` according to `symbol.param_types`, invoke the foreign
/// function, and convert the result back to a JS value.
///
/// # Safety
/// This calls an arbitrary C function pointer.  The caller is responsible for
/// supplying a symbol whose declared types match the actual C signature.
pub fn ffi_call<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    symbol: &FfiSymbol,
    js_args: &[v8::Local<'s, v8::Value>],
    scratch: &mut CallScratch,
) -> Option<v8::Local<'s, v8::Value>> {
    if js_args.len() != symbol.param_types.len() {
        v8util::throw_type_error(
            scope,
            &format!(
                "Expected {} argument(s), got {}",
                symbol.param_types.len(),
                js_args.len()
            ),
        );
        return None;
    }

    scratch.prepare(js_args.len());

    for (i, (val, ty)) in js_args.iter().zip(&symbol.param_types).enumerate() {
        match js_to_native(
            scope,
            *val,
            ty,
            &mut scratch.store_pins,
            &mut scratch.struct_storage,
        ) {
            Some(nv) => scratch.storage[i] = nv,
            None => {
                // js_to_native threw an exception.
                return None;
            }
        }
    }

    if symbol.direct_dispatch {
        return unsafe { direct_dispatch_and_convert(scope, symbol, &scratch.storage) };
    }

    let ffi_args: SmallVec<[Arg<'_>; 8]> = scratch
        .storage
        .iter()
        .zip(&symbol.param_types)
        .map(|(val, ty)| unsafe {
            match ty {
                NativeType::Bool | NativeType::U8 => arg(&val.u8_val),
                NativeType::I8 => arg(&val.i8_val),
                NativeType::U16 => arg(&val.u16_val),
                NativeType::I16 => arg(&val.i16_val),
                NativeType::U32 => arg(&val.u32_val),
                NativeType::I32 => arg(&val.i32_val),
                NativeType::U64 => arg(&val.u64_val),
                NativeType::I64 => arg(&val.i64_val),
                NativeType::F32 => arg(&val.f32_val),
                NativeType::F64 => arg(&val.f64_val),
                NativeType::USize | NativeType::USizeBig => arg(&val.usize_val),
                NativeType::ISize | NativeType::ISizeBig => arg(&val.isize_val),
                NativeType::Pointer | NativeType::IgnoredPointer | NativeType::Buffer => {
                    arg(&val.ptr_val)
                }
                NativeType::Struct(_) => arg_from_ptr(val.ptr_val as *const u8),
                NativeType::Void => unreachable!("void is not a valid param type"),
            }
        })
        .collect();

    unsafe { dispatch_and_convert(scope, symbol, &ffi_args) }
}

fn js_to_native<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    val: v8::Local<'s, v8::Value>,
    ty: &NativeType,
    store_pins: &mut SmallVec<[v8::SharedRef<v8::BackingStore>; 4]>,
    struct_storage: &mut SmallVec<[Vec<u8>; 4]>,
) -> Option<NativeValue> {
    Some(match ty {
        NativeType::Bool => NativeValue {
            u8_val: val.boolean_value(scope) as u8,
        },
        NativeType::U8 => NativeValue {
            u8_val: js_to_i128(scope, val)? as u8,
        },
        NativeType::I8 => NativeValue {
            i8_val: js_to_i128(scope, val)? as i8,
        },
        NativeType::U16 => NativeValue {
            u16_val: js_to_i128(scope, val)? as u16,
        },
        NativeType::I16 => NativeValue {
            i16_val: js_to_i128(scope, val)? as i16,
        },
        NativeType::U32 => NativeValue {
            u32_val: js_to_i128(scope, val)? as u32,
        },
        NativeType::I32 => NativeValue {
            i32_val: js_to_i128(scope, val)? as i32,
        },
        NativeType::U64 => NativeValue {
            u64_val: js_to_i128(scope, val)? as u64,
        },
        NativeType::I64 => NativeValue {
            i64_val: js_to_i128(scope, val)? as i64,
        },
        NativeType::F32 => NativeValue {
            f32_val: val.number_value(scope)? as f32,
        },
        NativeType::F64 => NativeValue {
            f64_val: val.number_value(scope)?,
        },
        NativeType::USize | NativeType::USizeBig => NativeValue {
            usize_val: js_to_i128(scope, val)? as usize,
        },
        NativeType::ISize | NativeType::ISizeBig => NativeValue {
            isize_val: js_to_i128(scope, val)? as isize,
        },
        NativeType::Pointer | NativeType::IgnoredPointer => NativeValue {
            ptr_val: pointer::from_js(scope, val)?,
        },
        NativeType::Buffer => NativeValue {
            ptr_val: js_buffer_ptr(scope, val, store_pins)?,
        },
        NativeType::Struct(layout) => {
            let bytes = js_struct_bytes(scope, val, layout.size)?;
            struct_storage.push(bytes);
            NativeValue {
                ptr_val: struct_storage.last().unwrap().as_ptr() as *mut c_void,
            }
        }
        NativeType::Void => {
            v8util::throw_type_error(scope, "'void' cannot be used as a parameter type");
            return None;
        }
    })
}

// ---------------------------------------------------------------------------
// Async dispatch — offload to the blocking thread pool
// ---------------------------------------------------------------------------

/// Owned scalar argument value (Send + 'static so it can be sent to a thread).
/// Buffer params are kept alive by `AsyncFfiWork::_store_pins`; pointer params
/// are raw addresses copied as integers.
#[derive(Clone)]
pub(crate) enum OwnedArg {
    Scalar { bytes: [u8; 8], ty: NativeType },
    Struct { bytes: Vec<u8>, ty: NativeType },
}

impl OwnedArg {
    fn from_native(val: NativeValue, ty: &NativeType) -> Self {
        debug_assert!(!matches!(ty, NativeType::Struct(_)));
        let mut bytes = [0u8; 8];
        unsafe {
            match ty {
                NativeType::Void => {}
                NativeType::Bool | NativeType::U8 => bytes[0] = val.u8_val,
                NativeType::I8 => bytes[0] = val.i8_val as u8,
                NativeType::U16 => bytes[..2].copy_from_slice(&val.u16_val.to_le_bytes()),
                NativeType::I16 => bytes[..2].copy_from_slice(&val.i16_val.to_le_bytes()),
                NativeType::U32 => bytes[..4].copy_from_slice(&val.u32_val.to_le_bytes()),
                NativeType::I32 => bytes[..4].copy_from_slice(&val.i32_val.to_le_bytes()),
                NativeType::U64 => bytes.copy_from_slice(&val.u64_val.to_le_bytes()),
                NativeType::I64 => bytes.copy_from_slice(&val.i64_val.to_le_bytes()),
                NativeType::USize | NativeType::USizeBig => {
                    bytes.copy_from_slice(&val.usize_val.to_le_bytes())
                }
                NativeType::ISize | NativeType::ISizeBig => {
                    bytes.copy_from_slice(&val.isize_val.to_le_bytes())
                }
                NativeType::F32 => bytes[..4].copy_from_slice(&val.f32_val.to_le_bytes()),
                NativeType::F64 => bytes.copy_from_slice(&val.f64_val.to_le_bytes()),
                NativeType::Pointer | NativeType::IgnoredPointer | NativeType::Buffer => {
                    bytes.copy_from_slice(&(val.ptr_val as usize).to_le_bytes());
                }
                NativeType::Struct(_) => {}
            }
        }
        Self::Scalar {
            bytes,
            ty: ty.clone(),
        }
    }

    fn from_struct(bytes: Vec<u8>, ty: &NativeType) -> Self {
        Self::Struct {
            bytes,
            ty: ty.clone(),
        }
    }

    fn ty(&self) -> &NativeType {
        match self {
            Self::Scalar { ty, .. } | Self::Struct { ty, .. } => ty,
        }
    }

    fn to_native_value(&self) -> NativeValue {
        let Self::Scalar { bytes: b, ty } = self else {
            return NativeValue {
                ptr_val: std::ptr::null_mut(),
            };
        };
        match ty {
            NativeType::Void => NativeValue { u8_val: 0 },
            NativeType::Pointer | NativeType::IgnoredPointer | NativeType::Buffer => NativeValue {
                ptr_val: usize::from_le_bytes(*b) as *mut c_void,
            },
            NativeType::Bool | NativeType::U8 => NativeValue { u8_val: b[0] },
            NativeType::I8 => NativeValue { i8_val: b[0] as i8 },
            NativeType::U16 => NativeValue {
                u16_val: u16::from_le_bytes([b[0], b[1]]),
            },
            NativeType::I16 => NativeValue {
                i16_val: i16::from_le_bytes([b[0], b[1]]),
            },
            NativeType::U32 => NativeValue {
                u32_val: u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
            },
            NativeType::I32 => NativeValue {
                i32_val: i32::from_le_bytes([b[0], b[1], b[2], b[3]]),
            },
            NativeType::U64 => NativeValue {
                u64_val: u64::from_le_bytes(*b),
            },
            NativeType::I64 => NativeValue {
                i64_val: i64::from_le_bytes(*b),
            },
            NativeType::USize | NativeType::USizeBig => NativeValue {
                usize_val: usize::from_le_bytes(*b),
            },
            NativeType::ISize | NativeType::ISizeBig => NativeValue {
                isize_val: isize::from_le_bytes(*b),
            },
            NativeType::F32 => NativeValue {
                f32_val: f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
            },
            NativeType::F64 => NativeValue {
                f64_val: f64::from_le_bytes(*b),
            },
            NativeType::Struct(_) => NativeValue {
                ptr_val: std::ptr::null_mut(),
            },
        }
    }
}

// SAFETY: OwnedScalarArg contains only primitive bytes — no raw pointers.
unsafe impl Send for OwnedArg {}

/// Dispatch an async FFI call. Marshals scalar arguments, submits the call to
/// the blocking thread pool, and returns a JS Promise that resolves when the
/// thread completes.
pub fn ffi_call_async<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    symbol: &FfiSymbol,
    js_args: &[v8::Local<'s, v8::Value>],
    lib_guard: Option<Arc<super::library::DynLib>>,
) -> Option<v8::Local<'s, v8::Promise>> {
    if js_args.len() != symbol.param_types.len() {
        v8util::throw_type_error(
            scope,
            &format!(
                "Expected {} argument(s), got {}",
                symbol.param_types.len(),
                js_args.len()
            ),
        );
        return None;
    }

    // Marshal args to owned scalars (no scope needed after this point).
    let mut owned_args: SmallVec<[OwnedArg; 8]> = SmallVec::with_capacity(js_args.len());
    let mut store_pins: SmallVec<[v8::SharedRef<v8::BackingStore>; 4]> = SmallVec::new();
    let mut struct_storage: SmallVec<[Vec<u8>; 4]> = SmallVec::new();
    for (val, ty) in js_args.iter().zip(&symbol.param_types) {
        if matches!(ty, NativeType::Struct(_)) {
            let NativeType::Struct(layout) = ty else {
                unreachable!()
            };
            let bytes = js_struct_bytes(scope, *val, layout.size)?;
            owned_args.push(OwnedArg::from_struct(bytes, ty));
        } else {
            let nv = js_to_native(scope, *val, ty, &mut store_pins, &mut struct_storage)?;
            owned_args.push(OwnedArg::from_native(nv, ty));
        }
    }
    // Create the JS Promise resolver.
    let resolver = v8::PromiseResolver::new(scope)?;
    let promise = resolver.get_promise(scope);
    let global_resolver = v8::Global::new(scope, resolver);

    // Get the completion queue and wake pipe from the isolate async state.
    let (completions, wake_write) = match crate::async_rt::completion_handle() {
        Some(h) => h,
        None => {
            v8util::throw_error(scope, "async FFI: runtime not initialised");
            return None;
        }
    };

    // Store the resolver in the thread-local table; send only the usize ID.
    let resolver_id = crate::async_rt::push_resolver(global_resolver);

    let work = AsyncFfiWork {
        cif: Arc::clone(&symbol.cif),
        code_ptr: symbol.code_ptr,
        result_type: symbol.result_type.clone(),
        owned_args,
        _store_pins: store_pins,
        _lib_guard: lib_guard,
    };

    // Submit to the shared blocking pool (see src/async_rt/blocking.rs).
    // The closure captures `work: AsyncFfiWork` (not its individual fields) so
    // the closure type is Send despite Cif/CodePtr not being Send.
    let trace_id = crate::async_rt::diagnostics::begin(
        crate::state::get_state(scope)
            .borrow()
            .scheduler_workload_owner,
        "ffi",
        &symbol.diagnostic_label,
    );
    crate::async_rt::blocking::spawn(move || {
        crate::async_rt::diagnostics::stage(trace_id, "running");
        let result = work.execute();
        crate::async_rt::diagnostics::stage(trace_id, "completion-queued");
        completions
            .lock()
            .unwrap()
            .push(crate::async_rt::FfiCompletion {
                trace_id,
                resolver_id,
                result,
            });
        // Wake the main thread's event loop (kqueue/io_uring readable on pipe).
        wake_write.notify();
    });

    Some(promise)
}

/// Execute a synchronous libffi call on the calling (background) thread.
/// Returns the raw result bytes or an error string.
fn call_scalar_sync(
    cif: &Cif,
    code_ptr: CodePtr,
    result_type: &NativeType,
    owned_args: &[OwnedArg],
) -> Result<crate::async_rt::RawFfiResult, String> {
    // Rebuild NativeValues from owned scalars.
    let native_vals: SmallVec<[NativeValue; 16]> =
        owned_args.iter().map(|a| a.to_native_value()).collect();

    // Build libffi args.
    let ffi_args: SmallVec<[Arg<'_>; 16]> = native_vals
        .iter()
        .zip(owned_args.iter())
        .map(|(val, ty)| unsafe {
            match ty.ty() {
                NativeType::Bool | NativeType::U8 => arg(&val.u8_val),
                NativeType::I8 => arg(&val.i8_val),
                NativeType::U16 => arg(&val.u16_val),
                NativeType::I16 => arg(&val.i16_val),
                NativeType::U32 => arg(&val.u32_val),
                NativeType::I32 => arg(&val.i32_val),
                NativeType::U64 => arg(&val.u64_val),
                NativeType::I64 => arg(&val.i64_val),
                NativeType::F32 => arg(&val.f32_val),
                NativeType::F64 => arg(&val.f64_val),
                NativeType::USize | NativeType::USizeBig => arg(&val.usize_val),
                NativeType::ISize | NativeType::ISizeBig => arg(&val.isize_val),
                NativeType::Pointer | NativeType::IgnoredPointer | NativeType::Buffer => {
                    arg(&val.ptr_val)
                }
                NativeType::Struct(_) => match ty {
                    OwnedArg::Struct { bytes, .. } => arg_from_ptr(bytes.as_ptr()),
                    _ => unreachable!("struct args are owned as struct bytes"),
                },
                NativeType::Void => arg(&val.u8_val), // unreachable: void is not a param
            }
        })
        .collect();

    let mut bytes = [0u8; 8];
    unsafe {
        match result_type {
            NativeType::Void => {
                cif.call_return_into(code_ptr, &ffi_args, Ret::void());
            }
            NativeType::Bool | NativeType::U8 => {
                let v: u8 = cif.call(code_ptr, &ffi_args);
                bytes[0] = v;
            }
            NativeType::I8 => {
                let v: i8 = cif.call(code_ptr, &ffi_args);
                bytes[0] = v as u8;
            }
            NativeType::U16 => {
                let v: u16 = cif.call(code_ptr, &ffi_args);
                bytes[..2].copy_from_slice(&v.to_le_bytes());
            }
            NativeType::I16 => {
                let v: i16 = cif.call(code_ptr, &ffi_args);
                bytes[..2].copy_from_slice(&v.to_le_bytes());
            }
            NativeType::U32 => {
                let v: u32 = cif.call(code_ptr, &ffi_args);
                bytes[..4].copy_from_slice(&v.to_le_bytes());
            }
            NativeType::I32 => {
                let v: i32 = cif.call(code_ptr, &ffi_args);
                bytes[..4].copy_from_slice(&v.to_le_bytes());
            }
            NativeType::U64 => {
                let v: u64 = cif.call(code_ptr, &ffi_args);
                bytes.copy_from_slice(&v.to_le_bytes());
            }
            NativeType::I64 => {
                let v: i64 = cif.call(code_ptr, &ffi_args);
                bytes.copy_from_slice(&v.to_le_bytes());
            }
            NativeType::USize | NativeType::USizeBig => {
                let v: usize = cif.call(code_ptr, &ffi_args);
                bytes.copy_from_slice(&v.to_le_bytes());
            }
            NativeType::ISize | NativeType::ISizeBig => {
                let v: isize = cif.call(code_ptr, &ffi_args);
                bytes.copy_from_slice(&v.to_le_bytes());
            }
            NativeType::F32 => {
                let v: f32 = cif.call(code_ptr, &ffi_args);
                bytes[..4].copy_from_slice(&v.to_le_bytes());
            }
            NativeType::F64 => {
                let v: f64 = cif.call(code_ptr, &ffi_args);
                bytes.copy_from_slice(&v.to_le_bytes());
            }
            NativeType::Pointer | NativeType::IgnoredPointer => {
                let v: *mut c_void = cif.call(code_ptr, &ffi_args);
                bytes.copy_from_slice(&(v as usize).to_le_bytes());
            }
            NativeType::Buffer => {
                return Err("'buffer' cannot be used as an async FFI return type".to_string());
            }
            NativeType::Struct(layout) => {
                // libffi requires the return buffer to be at least
                // sizeof(ffi_arg) bytes even for smaller aggregates.
                let alloc_size = layout.size.max(std::mem::size_of::<libffi::raw::ffi_arg>());
                let mut out = vec![0u8; alloc_size];
                if layout.size > 0 {
                    cif.call_return_into(code_ptr, &ffi_args, ret_from_mut_ptr(out.as_mut_ptr()));
                } else {
                    cif.call_return_into(code_ptr, &ffi_args, Ret::void());
                }
                out.truncate(layout.size);
                return Ok(crate::async_rt::RawFfiResult {
                    result_type: result_type.clone(),
                    bytes,
                    aggregate: Some(out),
                });
            }
        }
    }

    Ok(crate::async_rt::RawFfiResult {
        result_type: result_type.clone(),
        bytes,
        aggregate: None,
    })
}

#[cfg(test)]
mod tests {
    use super::CallScratch;

    #[test]
    fn call_scratch_reuses_storage() {
        let mut scratch = CallScratch::new();
        scratch.prepare(4);
        let initial_capacity = scratch.storage.capacity();
        scratch.prepare(2);
        assert_eq!(scratch.storage.len(), 2);
        assert!(scratch.storage.capacity() >= initial_capacity);
    }

    #[test]
    fn call_scratch_clears_pins_between_calls() {
        let mut scratch = CallScratch::new();
        scratch.store_pins.reserve(2);
        scratch.prepare(1);
        assert!(scratch.store_pins.is_empty());
    }
}

unsafe fn arg_from_ptr<'a>(ptr: *const u8) -> Arg<'a> {
    unsafe { arg(&*ptr) }
}

unsafe fn ret_from_mut_ptr<'a>(ptr: *mut u8) -> Ret<'a> {
    unsafe { Ret::new(&mut *ptr) }
}

/// Get a raw pointer to the backing bytes of an `ArrayBuffer` or TypedArray.
/// Null is accepted and maps to a C null pointer.
/// The BackingStore ref is pushed to `pins` to keep it alive during the call.
fn js_buffer_ptr<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    val: v8::Local<'s, v8::Value>,
    pins: &mut SmallVec<[v8::SharedRef<v8::BackingStore>; 4]>,
) -> Option<*mut c_void> {
    if val.is_null() {
        return Some(std::ptr::null_mut());
    }

    // For a TypedArray, track the byte_offset so we can adjust the pointer.
    let (ab, byte_offset): (v8::Local<v8::ArrayBuffer>, usize) =
        if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(val) {
            (ab, 0)
        } else if let Ok(ta) = v8::Local::<v8::TypedArray>::try_from(val) {
            let offset = ta.byte_offset();
            (ta.buffer(scope)?, offset)
        } else {
            v8util::throw_type_error(
                scope,
                "Expected an ArrayBuffer or TypedArray for 'buffer' argument",
            );
            return None;
        };

    let bs: v8::SharedRef<v8::BackingStore> = ab.get_backing_store();
    let base = bs
        .data()
        .map(|p: std::ptr::NonNull<std::ffi::c_void>| p.as_ptr() as *mut u8)
        .unwrap_or(std::ptr::null_mut());
    let ptr = if base.is_null() {
        std::ptr::null_mut()
    } else {
        // SAFETY: byte_offset is within the backing store (V8 guarantees this).
        unsafe { base.add(byte_offset) as *mut c_void }
    };
    pins.push(bs);
    Some(ptr)
}

fn js_struct_bytes<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    val: v8::Local<'s, v8::Value>,
    size: usize,
) -> Option<Vec<u8>> {
    let (base, available): (*const u8, usize) =
        if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(val) {
            let p = ab
                .data()
                .map(|d| d.as_ptr() as *const u8)
                .unwrap_or(std::ptr::null());
            (p, ab.byte_length())
        } else if let Ok(abv) = v8::Local::<v8::ArrayBufferView>::try_from(val) {
            (abv.data() as *const u8, abv.byte_length())
        } else {
            v8util::throw_type_error(
                scope,
                "Expected an ArrayBuffer or TypedArray for struct argument",
            );
            return None;
        };
    if available < size {
        v8util::throw_type_error(
            scope,
            "Struct argument buffer is smaller than the declared struct size",
        );
        return None;
    }
    if size > 0 && base.is_null() {
        v8util::throw_type_error(scope, "Struct argument buffer is detached or null");
        return None;
    }
    let mut out = vec![0u8; size];
    if size > 0 {
        unsafe { std::ptr::copy_nonoverlapping(base, out.as_mut_ptr(), size) };
    }
    Some(out)
}

/// Convert a V8 number or BigInt to i128.
fn js_to_i128(scope: &mut v8::PinScope, val: v8::Local<v8::Value>) -> Option<i128> {
    if let Ok(bi) = v8::Local::<v8::BigInt>::try_from(val) {
        return Some(bi.i64_value().0 as i128);
    }
    Some(val.number_value(scope)? as i128)
}

/// Perform the actual libffi call and convert the return value to a V8 value.
///
/// # Safety
/// `symbol.code_ptr` must point to a valid C function matching `symbol.cif`.
unsafe fn dispatch_and_convert<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    symbol: &FfiSymbol,
    ffi_args: &[Arg<'_>],
) -> Option<v8::Local<'s, v8::Value>> {
    let cp = symbol.code_ptr;

    Some(match &symbol.result_type {
        NativeType::Void => {
            unsafe { symbol.cif.call_return_into(cp, ffi_args, Ret::void()) };
            v8::undefined(scope).into()
        }
        NativeType::Bool => {
            let v: u8 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Boolean::new(scope, v != 0).into()
        }
        NativeType::U8 => {
            let v: u8 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::I8 => {
            let v: i8 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::U16 => {
            let v: u16 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::I16 => {
            let v: i16 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::U32 => {
            let v: u32 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::I32 => {
            let v: i32 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::U64 => {
            let v: u64 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::BigInt::new_from_u64(scope, v).into()
        }
        NativeType::I64 => {
            let v: i64 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::BigInt::new_from_i64(scope, v).into()
        }
        NativeType::USize => {
            let v: usize = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::ISize => {
            let v: isize = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::USizeBig => {
            let v: usize = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::BigInt::new_from_u64(scope, v as u64).into()
        }
        NativeType::ISizeBig => {
            let v: isize = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::BigInt::new_from_i64(scope, v as i64).into()
        }
        NativeType::F32 => {
            let v: f32 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v as f64).into()
        }
        NativeType::F64 => {
            let v: f64 = unsafe { symbol.cif.call(cp, ffi_args) };
            v8::Number::new(scope, v).into()
        }
        NativeType::Pointer | NativeType::IgnoredPointer => {
            let v: *mut c_void = unsafe { symbol.cif.call(cp, ffi_args) };
            pointer::into_js(scope, v)
        }
        NativeType::Struct(layout) => {
            // libffi requires the return buffer to be at least
            // sizeof(ffi_arg) bytes even for smaller aggregates.
            let alloc_size = layout.size.max(std::mem::size_of::<libffi::raw::ffi_arg>());
            let mut out = vec![0u8; alloc_size];
            if layout.size > 0 {
                unsafe {
                    symbol
                        .cif
                        .call_return_into(cp, ffi_args, ret_from_mut_ptr(out.as_mut_ptr()))
                };
            } else {
                unsafe { symbol.cif.call_return_into(cp, ffi_args, Ret::void()) };
            }
            let ab = v8::ArrayBuffer::new(scope, layout.size);
            if let Some(dst) = ab.data() {
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        out.as_ptr(),
                        dst.as_ptr() as *mut u8,
                        layout.size,
                    );
                }
            }
            ab.into()
        }
        NativeType::Buffer => {
            v8util::throw_type_error(
                scope,
                "'buffer' cannot be used as a return type; use 'pointer' instead",
            );
            return None;
        }
    })
}

/// Directly call a fast-eligible symbol from the normal API callback fallback.
///
/// V8 does not always take the Fast API overload for every call site. For the
/// same integer/pointer-only signatures that are safe for fast calls, this
/// avoids rebuilding libffi argument descriptors and `ffi_call_SYSV`.
unsafe fn direct_dispatch_and_convert<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    symbol: &FfiSymbol,
    values: &[NativeValue],
) -> Option<v8::Local<'s, v8::Value>> {
    let raw = unsafe { crate::ffi::fast::dispatch_native_values(symbol, values) };
    Some(match &symbol.result_type {
        NativeType::Void => v8::undefined(scope).into(),
        NativeType::Bool => v8::Boolean::new(scope, (raw as u8) != 0).into(),
        NativeType::U8 => v8::Number::new(scope, raw as u8 as f64).into(),
        NativeType::I8 => v8::Number::new(scope, raw as u8 as i8 as f64).into(),
        NativeType::U16 => v8::Number::new(scope, raw as u16 as f64).into(),
        NativeType::I16 => v8::Number::new(scope, raw as u16 as i16 as f64).into(),
        NativeType::U32 => v8::Number::new(scope, raw as u32 as f64).into(),
        NativeType::I32 => v8::Number::new(scope, raw as u32 as i32 as f64).into(),
        NativeType::U64 => v8::BigInt::new_from_u64(scope, raw).into(),
        NativeType::I64 => v8::BigInt::new_from_i64(scope, raw as i64).into(),
        NativeType::USize => v8::Number::new(scope, raw as usize as f64).into(),
        NativeType::ISize => v8::Number::new(scope, raw as isize as f64).into(),
        NativeType::USizeBig => v8::BigInt::new_from_u64(scope, raw).into(),
        NativeType::ISizeBig => v8::BigInt::new_from_i64(scope, raw as i64).into(),
        NativeType::Pointer | NativeType::IgnoredPointer => {
            pointer::into_js(scope, raw as *mut c_void)
        }
        NativeType::Buffer | NativeType::F32 | NativeType::F64 | NativeType::Struct(_) => {
            unreachable!("direct dispatch is only used for GPR-only signatures")
        }
    })
}
