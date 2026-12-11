//! V8 Fast API trampolines for generic FFI dispatch.
//!
//! Registers a fast-call overload for eligible FFI symbols so that TurboFan
//! can call the native function without HandleScope creation or JS→Rust
//! argument marshaling.
//!
//! # Design
//!
//! A small set of pre-compiled trampoline functions (one per arity, 0–16)
//! handle all fast-eligible signatures.  At `dlopen` time a `CFunctionInfo`
//! is built dynamically with the exact V8 types for each symbol, paired with
//! the appropriate arity trampoline.
//!
//! Inside each trampoline:
//!  1. The `SymbolData` pointer is retrieved from `FastApiCallbackOptions.data`.
//!  2. Each `u64` argument is reinterpreted according to the `NativeType`
//!     metadata and placed into a `NativeValue` union.
//!  3. The call goes through libffi's `cif.call()` — correct ABI handling for
//!     all types, including floats and structs.
//!  4. The result is returned as `u64`; V8 narrows it per the declared return
//!     type in `CFunctionInfo`.
//!
//! # Fast-eligibility
//!
//! Eligible when:
//!  - All params are integer/pointer/buffer types (no f32/f64 — different
//!    register class incompatible with the `u64` trampolines).
//!  - Return type is integer/pointer/void (no buffer/f32/f64).
//!  - Arity ≤ 16.
//!
//! Ineligible symbols fall back to the normal slow callback unchanged.

use std::ffi::c_void;

use ::v8;
use v8::fast_api::{
    CFunction, CFunctionInfo, CTypeInfo, FastApiCallbackOptions, Flags, Int64Representation, Type,
};

use super::SymbolData;
use super::library::FfiSymbol;
use super::types::{NativeType, NativeValue};
use crate::v8util;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FastCallKind {
    None,
    Scalar,
    Pointer,
}

/// Owned heap allocations backing a V8 Fast API overload table.
///
/// V8 retains raw pointers into `overloads`, `cfi`, and `arg_infos` for the
/// lifetime of the owning Isolate. Reclaimed via `Drop` only after V8 Isolate
/// disposal completes.
pub struct FastCallMetadata {
    overloads: *mut [CFunction; 1],
    cfi: *mut CFunctionInfo,
    arg_infos: *mut [CTypeInfo],
}

// SAFETY: Exclusively owned and dropped only after the owning V8 Isolate is
// disposed, so no V8 thread can access these pointers concurrently.
unsafe impl Send for FastCallMetadata {}

impl FastCallMetadata {
    /// Return a slice reference valid for the lifetime of the owning Isolate.
    ///
    /// # Safety
    /// The `FastCallMetadata` must not be dropped until after the V8 Isolate
    /// referencing these overloads has been disposed.
    pub unsafe fn overloads(&self) -> &'static [CFunction] {
        unsafe { &*self.overloads }
    }
}

impl Drop for FastCallMetadata {
    fn drop(&mut self) {
        // SAFETY: Drop in reverse dependency order (`overloads` -> `cfi` ->
        // `arg_infos`). All three came from `Box::into_raw` in
        // `build_fast_cfunction`.
        unsafe {
            drop(Box::from_raw(self.overloads));
            drop(Box::from_raw(self.cfi));
            drop(Box::from_raw(self.arg_infos));
        }
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Build owned Fast API metadata (`CFunction`, `CFunctionInfo`, `[CTypeInfo]`)
/// for `sym` if it is fast-eligible.
pub fn build_fast_cfunction(sym: &FfiSymbol) -> Option<FastCallMetadata> {
    let arity = sym.param_types.len();
    if matches!(sym.fast_call_kind, FastCallKind::None) || arity > 16 {
        return None;
    }

    let is_void = sym.result_type == NativeType::Void;
    let trampoline = select_trampoline(arity, is_void)?;

    // Build CTypeInfo slice: [V8Value(recv), ...params..., CallbackOptions]
    let mut arg_infos: Vec<CTypeInfo> = Vec::with_capacity(arity + 2);
    arg_infos.push(Type::V8Value.as_info()); // receiver (always first)
    for ty in &sym.param_types {
        arg_infos.push(native_to_ctype(ty));
    }
    arg_infos.push(Type::CallbackOptions.as_info());

    let arg_infos_ptr: *mut [CTypeInfo] = Box::into_raw(arg_infos.into_boxed_slice());
    let ret_info = native_to_ctype(&sym.result_type);
    // SAFETY: `arg_infos_ptr` stays valid until `FastCallMetadata::drop` runs
    // after V8 Isolate disposal, after `cfi_ptr` is dropped.
    let cfi_ptr: *mut CFunctionInfo = Box::into_raw(Box::new(CFunctionInfo::new(
        ret_info,
        unsafe { &*arg_infos_ptr },
        int64_representation(&sym.result_type),
    )));
    // SAFETY: `cfi_ptr` stays valid until `FastCallMetadata::drop` runs after
    // V8 Isolate disposal, after `overloads_ptr` is dropped.
    let overloads_ptr: *mut [CFunction; 1] =
        Box::into_raw(Box::new([CFunction::new(trampoline, unsafe { &*cfi_ptr })]));

    Some(FastCallMetadata {
        overloads: overloads_ptr,
        cfi: cfi_ptr,
        arg_infos: arg_infos_ptr,
    })
}

/// How V8 represents 64-bit integers crossing this fast call.
///
/// The representation applies to the result as well as the parameters, and
/// the result is what callers observe: `usize` and `isize` results are
/// numbers on the slow path, so their fast calls must return numbers too, or a
/// result would change type once V8 optimizes the call site. A 64-bit
/// parameter given the other representation only falls back to the slow path.
fn int64_representation(result_type: &NativeType) -> Int64Representation {
    match result_type {
        NativeType::USize | NativeType::ISize => Int64Representation::Number,
        _ => Int64Representation::BigInt,
    }
}

pub fn classify_fast_call(param_types: &[NativeType], result_type: &NativeType) -> FastCallKind {
    if param_types.len() > 16 || !result_type.is_fast_return() {
        return FastCallKind::None;
    }

    let mut kind = FastCallKind::Scalar;
    for ty in param_types {
        if !ty.is_fast_param() {
            return FastCallKind::None;
        }
        if matches!(ty, NativeType::Pointer | NativeType::Buffer) {
            kind = FastCallKind::Pointer;
        }
    }

    kind
}

// ---------------------------------------------------------------------------
// NativeType → V8 CTypeInfo mapping
// ---------------------------------------------------------------------------

fn native_to_ctype(ty: &NativeType) -> CTypeInfo {
    let t = match ty {
        NativeType::Void => Type::Void,
        NativeType::Bool => Type::Bool,
        // Small ints → Int32 (accepted as JS Number by V8)
        NativeType::U8 | NativeType::I8 | NativeType::U16 | NativeType::I16 | NativeType::I32 => {
            Type::Int32
        }
        NativeType::U32 => Type::Uint32,
        // 64-bit int types → Uint64/Int64 (BigInt in JS)
        NativeType::U64 | NativeType::USize | NativeType::USizeBig => Type::Uint64,
        NativeType::I64 | NativeType::ISize | NativeType::ISizeBig => Type::Int64,
        // Buffer and Pointer → V8Value (raw Local<Value> pointer passed in-register).
        // For Buffer: V8 passes a TypedArray/ArrayBuffer; we extract the backing store ptr.
        // For Pointer: V8 passes an 8-byte ArrayBuffer; we read its contents as a u64 address.
        NativeType::Buffer | NativeType::Pointer | NativeType::IgnoredPointer => Type::V8Value,
        // Floats and structs are not fast-eligible — should not reach here.
        NativeType::F32 | NativeType::F64 | NativeType::Struct(_) => Type::Void,
    };
    CTypeInfo::new(t, Flags::empty())
}

// ---------------------------------------------------------------------------
// Trampoline selection
// ---------------------------------------------------------------------------

fn select_trampoline(arity: usize, is_void: bool) -> Option<*const c_void> {
    Some(if is_void {
        match arity {
            0 => trampoline_void_0 as _,
            1 => trampoline_void_1 as _,
            2 => trampoline_void_2 as _,
            3 => trampoline_void_3 as _,
            4 => trampoline_void_4 as _,
            5 => trampoline_void_5 as _,
            6 => trampoline_void_6 as _,
            7 => trampoline_void_7 as _,
            8 => trampoline_void_8 as _,
            9 => trampoline_void_9 as _,
            10 => trampoline_void_10 as _,
            11 => trampoline_void_11 as _,
            12 => trampoline_void_12 as _,
            13 => trampoline_void_13 as _,
            14 => trampoline_void_14 as _,
            15 => trampoline_void_15 as _,
            16 => trampoline_void_16 as _,
            _ => return None,
        }
    } else {
        match arity {
            0 => trampoline_0 as _,
            1 => trampoline_1 as _,
            2 => trampoline_2 as _,
            3 => trampoline_3 as _,
            4 => trampoline_4 as _,
            5 => trampoline_5 as _,
            6 => trampoline_6 as _,
            7 => trampoline_7 as _,
            8 => trampoline_8 as _,
            9 => trampoline_9 as _,
            10 => trampoline_10 as _,
            11 => trampoline_11 as _,
            12 => trampoline_12 as _,
            13 => trampoline_13 as _,
            14 => trampoline_14 as _,
            15 => trampoline_15 as _,
            16 => trampoline_16 as _,
            _ => return None,
        }
    })
}

// ---------------------------------------------------------------------------
// Core dispatch
// ---------------------------------------------------------------------------

/// Retrieve `SymbolData` from `FastApiCallbackOptions.data`.
///
/// # Safety
/// The data must be a `v8::External` wrapping a valid `*const SymbolData`.
#[inline(always)]
unsafe fn get_symbol_data(opts: *mut FastApiCallbackOptions) -> &'static SymbolData {
    let data = unsafe { (*opts).data };
    // SAFETY: we set this external up in dlopen_callback; it's valid for
    // the process lifetime (leaked via Box::into_raw).
    let ext = unsafe { v8::Local::<v8::External>::cast_unchecked(data) };
    unsafe { &*(ext.value() as *const SymbolData) }
}

#[cold]
unsafe fn throw_fast_type_error(opts: *mut FastApiCallbackOptions, msg: &str) {
    v8::callback_scope!(unsafe let scope, unsafe { &*opts });
    v8util::throw_type_error(scope, msg);
}

#[cold]
unsafe fn throw_fast_error(opts: *mut FastApiCallbackOptions, msg: &str) {
    v8::callback_scope!(unsafe let scope, unsafe { &*opts });
    v8util::throw_error(scope, msg);
}

/// Extract a C pointer from a raw `u64` that V8 passed as `Type::V8Value`.
///
/// Used for `NativeType::Buffer` params: extracts the address of the
/// ArrayBuffer/TypedArray's backing store (the data pointer itself).
/// `ArrayBufferView::data()` correctly applies the view's `byteOffset`.
///
/// # Safety
/// `raw` must be a valid `v8::Local<v8::Value>` as passed by V8's JIT.
#[inline(always)]
unsafe fn v8value_to_ptr(raw: u64) -> Result<*mut c_void, &'static str> {
    // SAFETY: V8 guarantees `raw` is a valid in-heap Local<Value> pointer
    // for the duration of this call.
    let local: v8::Local<v8::Value> = unsafe { std::mem::transmute(raw) };
    if local.is_null_or_undefined() {
        return Ok(std::ptr::null_mut());
    }
    // Check ArrayBufferView first: the common case is a TypedArray (e.g. Uint8Array),
    // so checking ArrayBuffer first would always fail, wasting an out-of-line V8 call.
    // ArrayBufferView::data() includes byteOffset — no scope required.
    if let Ok(abv) = v8::Local::<v8::ArrayBufferView>::try_from(local) {
        return Ok(abv.data());
    }
    if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(local) {
        return Ok(ab
            .data()
            .map(|p| p.as_ptr())
            .unwrap_or(std::ptr::null_mut()));
    }
    Err("Expected an ArrayBuffer or TypedArray for 'buffer' argument")
}

/// Read the *contents* of an 8-byte pointer buffer passed as `Type::V8Value`.
///
/// Used for `NativeType::Pointer` params: the JS value is an 8-byte
/// `ArrayBuffer` whose bytes are the target address (little-endian u64),
/// or JS `null` (→ C null pointer).
///
/// # Safety
/// `raw` must be a valid `v8::Local<v8::Value>` as passed by V8's JIT.
#[inline(always)]
unsafe fn v8value_to_ptr_contents(raw: u64) -> Result<*mut c_void, &'static str> {
    let local: v8::Local<v8::Value> = unsafe { std::mem::transmute(raw) };
    if local.is_null_or_undefined() {
        return Ok(std::ptr::null_mut());
    }
    // ArrayBuffer: verify at least 8 bytes are readable before reading u64.
    if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(local) {
        if ab.byte_length() < 8 {
            return Err("Pointer buffer must be at least 8 bytes");
        }
        if let Some(data) = ab.data() {
            return Ok(unsafe { std::ptr::read_unaligned(data.as_ptr() as *const *mut c_void) });
        }
        return Err("Pointer buffer must be at least 8 bytes");
    }
    // ArrayBufferView: verify at least 8 bytes are readable before reading u64.
    if let Ok(abv) = v8::Local::<v8::ArrayBufferView>::try_from(local) {
        if abv.byte_length() < 8 {
            return Err("Pointer buffer must be at least 8 bytes");
        }
        let p = abv.data();
        if !p.is_null() {
            return Ok(unsafe { std::ptr::read_unaligned(p as *const *mut c_void) });
        }
        return Err("Pointer buffer must be at least 8 bytes");
    }
    Err("Expected a pointer buffer (ArrayBuffer) or null")
}

/// Dispatch through the symbol's native code pointer without libffi.
///
/// On ARM64 (AAPCS64) and x86-64 (SysV AMD64), all integer/pointer-class
/// arguments map 1-to-1 to general-purpose argument registers and then stack
/// slots. Calling a C function that expects fewer
/// or differently-sized integer args is safe: the callee reads only the low
/// bits it declared; unused registers/stack slots are harmless. Fast-eligible
/// symbols never have float params, so the GPR-only calling convention holds.
///
/// # Safety
/// `sym_data` must be a valid, live `SymbolData` with a correct `code_ptr`.
#[inline(always)]
unsafe fn fast_dispatch(
    sym_data: &SymbolData,
    args: &[u64],
    opts: *mut FastApiCallbackOptions,
) -> u64 {
    let _lib_guard = match sym_data.lib_owner.acquire() {
        Ok(guard) => guard,
        Err(msg) => {
            unsafe { throw_fast_error(opts, msg) };
            return 0;
        }
    };
    let sym = &sym_data.symbol;
    let r = match sym.fast_call_kind {
        FastCallKind::Scalar => unsafe { fast_dispatch_scalar(sym, args) },
        FastCallKind::Pointer => match unsafe { fast_dispatch_pointer(sym, args) } {
            Ok(v) => v,
            Err(msg) => {
                unsafe { throw_fast_type_error(opts, msg) };
                return 0;
            }
        },
        FastCallKind::None => 0,
    };

    match &sym.result_type {
        NativeType::Void => 0,
        NativeType::Bool | NativeType::U8 => r as u8 as u64,
        NativeType::I8 => r as u8 as i8 as i64 as u64,
        NativeType::U16 => r as u16 as u64,
        NativeType::I16 => r as u16 as i16 as i64 as u64,
        NativeType::U32 => r as u32 as u64,
        NativeType::I32 => r as u32 as i32 as i64 as u64,
        NativeType::U64 | NativeType::USize | NativeType::USizeBig => r,
        NativeType::I64 | NativeType::ISize | NativeType::ISizeBig => r,
        NativeType::Pointer
        | NativeType::IgnoredPointer
        | NativeType::Buffer
        | NativeType::F32
        | NativeType::F64
        | NativeType::Struct(_) => 0,
    }
}

#[inline(always)]
unsafe fn fast_dispatch_scalar(sym: &FfiSymbol, args: &[u64]) -> u64 {
    unsafe { call_direct(sym.code_ptr.0, args) }
}

#[inline(always)]
unsafe fn fast_dispatch_pointer(sym: &FfiSymbol, args: &[u64]) -> Result<u64, &'static str> {
    let n = args.len();
    let mut raw = [0u64; 16];
    for i in 0..n {
        raw[i] = match sym.param_types[i] {
            NativeType::Buffer => (unsafe { v8value_to_ptr(args[i])? }) as u64,
            NativeType::Pointer | NativeType::IgnoredPointer => {
                (unsafe { v8value_to_ptr_contents(args[i])? }) as u64
            }
            _ => args[i],
        };
    }

    Ok(unsafe { call_direct(sym.code_ptr.0, &raw[..n]) })
}

#[inline(always)]
pub(crate) unsafe fn dispatch_native_values(sym: &FfiSymbol, values: &[NativeValue]) -> u64 {
    let n = values.len();
    let mut raw = [0u64; 16];
    for i in 0..n {
        raw[i] = unsafe { native_value_to_u64(values[i], &sym.param_types[i]) };
    }
    unsafe { call_direct(sym.code_ptr.0, &raw[..n]) }
}

#[inline(always)]
unsafe fn native_value_to_u64(value: NativeValue, ty: &NativeType) -> u64 {
    match ty {
        NativeType::Bool | NativeType::U8 => unsafe { value.u8_val as u64 },
        NativeType::I8 => unsafe { value.i8_val as i64 as u64 },
        NativeType::U16 => unsafe { value.u16_val as u64 },
        NativeType::I16 => unsafe { value.i16_val as i64 as u64 },
        NativeType::U32 => unsafe { value.u32_val as u64 },
        NativeType::I32 => unsafe { value.i32_val as i64 as u64 },
        NativeType::U64 => unsafe { value.u64_val },
        NativeType::I64 => unsafe { value.i64_val as u64 },
        NativeType::USize | NativeType::USizeBig => unsafe { value.usize_val as u64 },
        NativeType::ISize | NativeType::ISizeBig => unsafe { value.isize_val as i64 as u64 },
        NativeType::Pointer | NativeType::IgnoredPointer | NativeType::Buffer => unsafe {
            value.ptr_val as u64
        },
        NativeType::Void | NativeType::F32 | NativeType::F64 | NativeType::Struct(_) => 0,
    }
}

#[inline(always)]
unsafe fn call_direct(code_ptr: *mut c_void, args: &[u64]) -> u64 {
    match args.len() {
        0 => {
            let f: unsafe extern "C" fn() -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe { f() }
        }
        1 => {
            let f: unsafe extern "C" fn(u64) -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe { f(args[0]) }
        }
        2 => {
            let f: unsafe extern "C" fn(u64, u64) -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe { f(args[0], args[1]) }
        }
        3 => {
            let f: unsafe extern "C" fn(u64, u64, u64) -> u64 =
                unsafe { std::mem::transmute(code_ptr) };
            unsafe { f(args[0], args[1], args[2]) }
        }
        4 => {
            let f: unsafe extern "C" fn(u64, u64, u64, u64) -> u64 =
                unsafe { std::mem::transmute(code_ptr) };
            unsafe { f(args[0], args[1], args[2], args[3]) }
        }
        5 => {
            let f: unsafe extern "C" fn(u64, u64, u64, u64, u64) -> u64 =
                unsafe { std::mem::transmute(code_ptr) };
            unsafe { f(args[0], args[1], args[2], args[3], args[4]) }
        }
        6 => {
            let f: unsafe extern "C" fn(u64, u64, u64, u64, u64, u64) -> u64 =
                unsafe { std::mem::transmute(code_ptr) };
            unsafe { f(args[0], args[1], args[2], args[3], args[4], args[5]) }
        }
        7 => {
            let f: unsafe extern "C" fn(u64, u64, u64, u64, u64, u64, u64) -> u64 =
                unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6],
                )
            }
        }
        8 => {
            let f: unsafe extern "C" fn(u64, u64, u64, u64, u64, u64, u64, u64) -> u64 =
                unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7],
                )
            }
        }
        9 => {
            let f: unsafe extern "C" fn(u64, u64, u64, u64, u64, u64, u64, u64, u64) -> u64 =
                unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7], args[8],
                )
            }
        }
        10 => {
            let f: unsafe extern "C" fn(u64, u64, u64, u64, u64, u64, u64, u64, u64, u64) -> u64 =
                unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7],
                    args[8], args[9],
                )
            }
        }
        11 => {
            let f: unsafe extern "C" fn(
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
            ) -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7],
                    args[8], args[9], args[10],
                )
            }
        }
        12 => {
            let f: unsafe extern "C" fn(
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
            ) -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7],
                    args[8], args[9], args[10], args[11],
                )
            }
        }
        13 => {
            let f: unsafe extern "C" fn(
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
            ) -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7],
                    args[8], args[9], args[10], args[11], args[12],
                )
            }
        }
        14 => {
            let f: unsafe extern "C" fn(
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
            ) -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7],
                    args[8], args[9], args[10], args[11], args[12], args[13],
                )
            }
        }
        15 => {
            let f: unsafe extern "C" fn(
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
            ) -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7],
                    args[8], args[9], args[10], args[11], args[12], args[13], args[14],
                )
            }
        }
        16 => {
            let f: unsafe extern "C" fn(
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
                u64,
            ) -> u64 = unsafe { std::mem::transmute(code_ptr) };
            unsafe {
                f(
                    args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7],
                    args[8], args[9], args[10], args[11], args[12], args[13], args[14], args[15],
                )
            }
        }
        _ => 0,
    }
}

// ---------------------------------------------------------------------------
// Per-arity trampolines — non-void return (u64)
// ---------------------------------------------------------------------------

macro_rules! trampoline {
    ($name:ident, $($param:ident),*) => {
        unsafe extern "C" fn $name(
            _recv: v8::Local<v8::Object>,
            $($param: u64,)*
            opts: *mut FastApiCallbackOptions,
        ) -> u64 {
            let sym_data = unsafe { get_symbol_data(opts) };
            unsafe { fast_dispatch(sym_data, &[$($param,)*], opts) }
        }
    };
}

trampoline!(trampoline_0,);
trampoline!(trampoline_1, a0);
trampoline!(trampoline_2, a0, a1);
trampoline!(trampoline_3, a0, a1, a2);
trampoline!(trampoline_4, a0, a1, a2, a3);
trampoline!(trampoline_5, a0, a1, a2, a3, a4);
trampoline!(trampoline_6, a0, a1, a2, a3, a4, a5);
trampoline!(trampoline_7, a0, a1, a2, a3, a4, a5, a6);
trampoline!(trampoline_8, a0, a1, a2, a3, a4, a5, a6, a7);
trampoline!(trampoline_9, a0, a1, a2, a3, a4, a5, a6, a7, a8);
trampoline!(trampoline_10, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9);
trampoline!(trampoline_11, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10);
trampoline!(
    trampoline_12,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11
);
trampoline!(
    trampoline_13,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11,
    a12
);
trampoline!(
    trampoline_14,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11,
    a12,
    a13
);
trampoline!(
    trampoline_15,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11,
    a12,
    a13,
    a14
);
trampoline!(
    trampoline_16,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11,
    a12,
    a13,
    a14,
    a15
);

// ---------------------------------------------------------------------------
// Per-arity trampolines — void return
// ---------------------------------------------------------------------------

macro_rules! trampoline_void {
    ($name:ident, $($param:ident),*) => {
        unsafe extern "C" fn $name(
            _recv: v8::Local<v8::Object>,
            $($param: u64,)*
            opts: *mut FastApiCallbackOptions,
        ) {
            let sym_data = unsafe { get_symbol_data(opts) };
            unsafe { fast_dispatch(sym_data, &[$($param,)*], opts); }
        }
    };
}

trampoline_void!(trampoline_void_0,);
trampoline_void!(trampoline_void_1, a0);
trampoline_void!(trampoline_void_2, a0, a1);
trampoline_void!(trampoline_void_3, a0, a1, a2);
trampoline_void!(trampoline_void_4, a0, a1, a2, a3);
trampoline_void!(trampoline_void_5, a0, a1, a2, a3, a4);
trampoline_void!(trampoline_void_6, a0, a1, a2, a3, a4, a5);
trampoline_void!(trampoline_void_7, a0, a1, a2, a3, a4, a5, a6);
trampoline_void!(trampoline_void_8, a0, a1, a2, a3, a4, a5, a6, a7);
trampoline_void!(trampoline_void_9, a0, a1, a2, a3, a4, a5, a6, a7, a8);
trampoline_void!(trampoline_void_10, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9);
trampoline_void!(
    trampoline_void_11,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10
);
trampoline_void!(
    trampoline_void_12,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11
);
trampoline_void!(
    trampoline_void_13,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11,
    a12
);
trampoline_void!(
    trampoline_void_14,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11,
    a12,
    a13
);
trampoline_void!(
    trampoline_void_15,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11,
    a12,
    a13,
    a14
);
trampoline_void!(
    trampoline_void_16,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
    a8,
    a9,
    a10,
    a11,
    a12,
    a13,
    a14,
    a15
);

#[cfg(test)]
mod tests {
    use super::*;
    use libffi::middle::CodePtr;

    #[test]
    fn fast_call_metadata_builds_and_drops_cleanly() {
        let sym = FfiSymbol::new(
            CodePtr::from_ptr(std::ptr::null()),
            vec![NativeType::I32, NativeType::Pointer],
            NativeType::USize,
            false,
            true,
            None,
        )
        .unwrap();
        let meta = build_fast_cfunction(&sym).expect("fast-eligible symbol should build metadata");
        assert_eq!(unsafe { meta.overloads() }.len(), 1);
        drop(meta);
    }
}
