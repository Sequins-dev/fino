//! `internal:encoding-native` — minimal V8 SIMD UTF-8 bridge.
//!
//! Exposes V8's internal UTF-8 string encoding/decoding APIs (`write_utf8_v2`,
//! `utf8_length`, and `new_from_utf8`) to TypeScript builtins. All WHATWG
//! Encoding policy (streaming state machines, BOM tracking, label resolution,
//! UTF-16, legacy encodings, and WebIDL wrappers) remains in `js/`.

use ::v8;

use crate::v8util;

pub fn create_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let export_names: Vec<v8::Local<v8::String>> = ["encodeUtf8", "decodeUtf8", "encodeUtf8Into"]
        .iter()
        .map(|n| v8::String::new(scope, n).unwrap())
        .collect();
    let name = v8::String::new(scope, "internal:encoding-native").unwrap();
    v8::Module::create_synthetic_module(scope, name, &export_names, encoding_eval)
}

fn encoding_eval<'a>(
    context: v8::Local<'a, v8::Context>,
    module: v8::Local<'a, v8::Module>,
) -> Option<v8::Local<'a, v8::Value>> {
    v8::callback_scope!(unsafe let scope, context);

    crate::set_fn!(scope, module, "encodeUtf8", encode_utf8_callback);
    crate::set_fn!(scope, module, "decodeUtf8", decode_utf8_callback);
    crate::set_fn!(scope, module, "encodeUtf8Into", encode_utf8_into_callback);

    Some(v8::undefined(scope).into())
}

/// `encodeUtf8(str, nullTerminate?) -> Uint8Array`
///
/// Encodes a V8 string to UTF-8 in a single exact-sized allocation using V8's
/// `write_utf8_v2` with lone-surrogate replacement (`U+FFFD`). When
/// `nullTerminate` is truthy, appends a trailing `0x00` byte in the same
/// allocation (for NUL-terminated C strings).
fn encode_utf8_callback(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let str_arg = args.get(0);
    let s = if let Ok(s) = v8::Local::<v8::String>::try_from(str_arg) {
        s
    } else if let Some(s) = str_arg.to_string(scope) {
        s
    } else {
        return;
    };

    let null_terminate = args.get(1).boolean_value(scope);
    let byte_len = s.utf8_length(scope);
    let total_len = byte_len + usize::from(null_terminate);

    if total_len == 0 {
        let ab = v8::ArrayBuffer::new(scope, 0);
        if let Some(ta) = v8::Uint8Array::new(scope, ab, 0, 0) {
            rv.set(ta.into());
        }
        return;
    }

    let ab = v8::ArrayBuffer::new(scope, total_len);
    if let Some(ptr) = ab.data() {
        let base = ptr.as_ptr() as *mut u8;
        if byte_len > 0 {
            // SAFETY: `ab` was just allocated with `total_len >= byte_len` bytes.
            let dst = unsafe { std::slice::from_raw_parts_mut(base, byte_len) };
            s.write_utf8_v2(scope, dst, v8::WriteFlags::kReplaceInvalidUtf8, None);
        }
        if null_terminate {
            // SAFETY: `total_len == byte_len + 1`.
            unsafe { *base.add(byte_len) = 0 };
        }
    }

    if let Some(ta) = v8::Uint8Array::new(scope, ab, 0, total_len) {
        rv.set(ta.into());
    }
}

/// `decodeUtf8(bytes, fatal?, skipBom?) -> string`
///
/// Decodes UTF-8 bytes from an `ArrayBufferView`, `ArrayBuffer`, or
/// `SharedArrayBuffer` using V8's SIMD-accelerated `new_from_utf8`. When
/// `skipBom` is true (default), a single leading UTF-8 BOM (`EF BB BF`) is
/// omitted. When `fatal` is true, invalid UTF-8 sequences throw `TypeError`;
/// otherwise malformed sequences are replaced with `U+FFFD`.
fn decode_utf8_callback(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let src_val = args.get(0);
    let (ptr, len): (*const u8, usize) =
        if let Ok(abv) = v8::Local::<v8::ArrayBufferView>::try_from(src_val) {
            (abv.data() as *const u8, abv.byte_length())
        } else if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(src_val) {
            let p = ab
                .data()
                .map(|d| d.as_ptr() as *const u8)
                .unwrap_or(std::ptr::null());
            (p, ab.byte_length())
        } else if let Ok(sab) = v8::Local::<v8::SharedArrayBuffer>::try_from(src_val) {
            let bs = sab.get_backing_store();
            let p = bs
                .data()
                .map(|d| d.as_ptr() as *const u8)
                .unwrap_or(std::ptr::null());
            (p, bs.byte_length())
        } else {
            v8util::throw_type_error(
                scope,
                "decodeUtf8: expected ArrayBuffer, SharedArrayBuffer, or ArrayBufferView",
            );
            return;
        };

    let fatal = args.get(1).boolean_value(scope);
    let skip_bom_arg = args.get(2);
    let skip_bom = if skip_bom_arg.is_undefined() {
        true
    } else {
        skip_bom_arg.boolean_value(scope)
    };

    if len == 0 || ptr.is_null() {
        rv.set(v8::String::empty(scope).into());
        return;
    }

    // SAFETY: `ptr` is non-null and backed by a live V8 buffer of `len` bytes
    // for the duration of this synchronous callback.
    let mut slice = unsafe { std::slice::from_raw_parts(ptr, len) };

    if skip_bom && slice.len() >= 3 && slice[0] == 0xEF && slice[1] == 0xBB && slice[2] == 0xBF {
        slice = &slice[3..];
        if slice.is_empty() {
            rv.set(v8::String::empty(scope).into());
            return;
        }
    }

    if fatal && let Err(err) = std::str::from_utf8(slice) {
        v8util::throw_type_error(
            scope,
            &format!(
                "TextDecoder: invalid UTF-8 byte sequence at index {}",
                err.valid_up_to()
            ),
        );
        return;
    }

    match v8::String::new_from_utf8(scope, slice, v8::NewStringType::Normal) {
        Some(s) => rv.set(s.into()),
        None => {
            v8util::throw_error(scope, "decodeUtf8: decoded string exceeds maximum length");
        }
    }
}

/// `encodeUtf8Into(str, dest, out) -> void`
///
/// Writes as many complete UTF-8 sequences from `str` into `dest` (`Uint8Array`)
/// as fit without writing partial sequences, storing `[read, written]` into
/// `out` (`Uint32Array` of length >= 2).
fn encode_utf8_into_callback(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let str_arg = args.get(0);
    let s = if let Ok(s) = v8::Local::<v8::String>::try_from(str_arg) {
        s
    } else if let Some(s) = str_arg.to_string(scope) {
        s
    } else {
        return;
    };

    let Ok(dest) = v8::Local::<v8::Uint8Array>::try_from(args.get(1)) else {
        v8util::throw_type_error(scope, "encodeUtf8Into: destination must be a Uint8Array");
        return;
    };

    let Ok(out) = v8::Local::<v8::Uint32Array>::try_from(args.get(2)) else {
        v8util::throw_type_error(scope, "encodeUtf8Into: out must be a Uint32Array");
        return;
    };
    if out.byte_length() < 8 {
        v8util::throw_type_error(
            scope,
            "encodeUtf8Into: out Uint32Array must have at least 2 elements",
        );
        return;
    }
    let out_ptr = out.data() as *mut u32;
    if out_ptr.is_null() {
        v8util::throw_type_error(scope, "encodeUtf8Into: out Uint32Array is detached");
        return;
    }

    let dest_len = dest.byte_length();
    let dest_ptr = dest.data() as *mut u8;
    if dest_len == 0 || dest_ptr.is_null() || s.length() == 0 {
        // SAFETY: `out_ptr` is non-null with at least 8 bytes (2 u32s).
        unsafe {
            *out_ptr = 0;
            *out_ptr.add(1) = 0;
        }
        return;
    }

    // SAFETY: `dest_ptr` is non-null with `dest_len` writable bytes.
    let dst = unsafe { std::slice::from_raw_parts_mut(dest_ptr, dest_len) };
    let mut processed_chars: usize = 0;
    let written = s.write_utf8_v2(
        scope,
        dst,
        v8::WriteFlags::kReplaceInvalidUtf8,
        Some(&mut processed_chars),
    );

    // SAFETY: `out_ptr` is non-null with at least 8 bytes (2 u32s).
    unsafe {
        *out_ptr = processed_chars as u32;
        *out_ptr.add(1) = written as u32;
    }
}
