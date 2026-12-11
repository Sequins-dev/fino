use std::ffi::c_void;
use std::sync::Arc;

use libffi::middle::Type as FfiType;

/// The set of C types that can cross the FFI boundary.
#[derive(Debug, Clone, PartialEq)]
pub enum NativeType {
    Void,
    Bool,
    U8,
    I8,
    U16,
    I16,
    U32,
    I32,
    U64,
    I64,
    USize,
    ISize,
    /// Pointer-sized unsigned integer marshalled as a JS `BigInt` in both
    /// directions. ABI-identical to `USize`; use when the full 64-bit range
    /// matters and `USize`'s `number` (f64) return would lose precision.
    USizeBig,
    /// Pointer-sized signed integer marshalled as a JS `BigInt`. ABI-identical
    /// to `ISize`; the `BigInt` counterpart of `ISize`.
    ISizeBig,
    F32,
    F64,
    /// Opaque C pointer (`void*`). Represented in JS as a `FinoPointer` object or `null`.
    Pointer,
    /// Callback-only pointer parameter that is intentionally not materialized in JS.
    IgnoredPointer,
    /// A JS `ArrayBuffer` / typed array passed as a `void*` to its backing data.
    Buffer,
    /// A C aggregate passed or returned by value.
    Struct(Arc<StructLayout>),
}

impl NativeType {
    pub fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "void" => Ok(Self::Void),
            "bool" => Ok(Self::Bool),
            "u8" => Ok(Self::U8),
            "i8" => Ok(Self::I8),
            "u16" => Ok(Self::U16),
            "i16" => Ok(Self::I16),
            "u32" => Ok(Self::U32),
            "i32" => Ok(Self::I32),
            "u64" => Ok(Self::U64),
            "i64" => Ok(Self::I64),
            "usize" => Ok(Self::USize),
            "isize" => Ok(Self::ISize),
            "usizeBig" => Ok(Self::USizeBig),
            "isizeBig" => Ok(Self::ISizeBig),
            "f32" => Ok(Self::F32),
            "f64" => Ok(Self::F64),
            "pointer" => Ok(Self::Pointer),
            "ignoredPointer" => Ok(Self::IgnoredPointer),
            "buffer" => Ok(Self::Buffer),
            _ => Err(format!("Unknown FFI type: '{s}'")),
        }
    }

    pub fn to_ffi_type(&self) -> FfiType {
        match self {
            Self::Void => FfiType::void(),
            Self::Bool | Self::U8 => FfiType::u8(),
            Self::I8 => FfiType::i8(),
            Self::U16 => FfiType::u16(),
            Self::I16 => FfiType::i16(),
            Self::U32 => FfiType::u32(),
            Self::I32 => FfiType::i32(),
            Self::U64 => FfiType::u64(),
            Self::I64 => FfiType::i64(),
            Self::USize | Self::USizeBig => FfiType::usize(),
            Self::ISize | Self::ISizeBig => FfiType::isize(),
            Self::F32 => FfiType::f32(),
            Self::F64 => FfiType::f64(),
            // Both pointer and buffer are passed as a C pointer.
            Self::Pointer | Self::IgnoredPointer | Self::Buffer => FfiType::pointer(),
            Self::Struct(layout) => layout.to_ffi_type(),
        }
    }

    /// Exact C ABI byte size of this type.
    pub fn byte_size(&self) -> usize {
        match self {
            Self::Void => 0,
            Self::Bool | Self::U8 | Self::I8 => 1,
            Self::U16 | Self::I16 => 2,
            Self::U32 | Self::I32 | Self::F32 => 4,
            Self::U64 | Self::I64 | Self::F64 => 8,
            Self::USize | Self::ISize | Self::USizeBig | Self::ISizeBig => {
                std::mem::size_of::<usize>()
            }
            Self::Pointer | Self::IgnoredPointer | Self::Buffer => {
                std::mem::size_of::<*mut c_void>()
            }
            Self::Struct(layout) => layout.size,
        }
    }

    /// Whether this type is valid as a function parameter (not void).
    pub fn is_param_type(&self) -> bool {
        !matches!(self, Self::Void)
    }

    /// Whether this type can be used as a V8 Fast API call parameter.
    /// Excludes floats (different register class) and void.
    pub fn is_fast_param(&self) -> bool {
        !matches!(
            self,
            Self::Void | Self::IgnoredPointer | Self::F32 | Self::F64 | Self::Struct(_)
        )
    }

    /// Whether this type can be used as a V8 Fast API call return type.
    /// Excludes floats, buffer, and pointer. Pointer returns an ArrayBuffer
    /// which cannot be expressed as a scalar fast-call return value.
    pub fn is_fast_return(&self) -> bool {
        !matches!(
            self,
            Self::Buffer
                | Self::Pointer
                | Self::IgnoredPointer
                | Self::F32
                | Self::F64
                | Self::Struct(_)
        )
    }

    /// Whether this type can be returned via direct GPR dispatch (bypassing
    /// libffi from the normal HandleScope callback). Unlike V8 Fast API,
    /// direct dispatch runs inside a HandleScope and can materialize an
    /// 8-byte pointer `ArrayBuffer` via `pointer::into_js`.
    pub fn is_direct_return(&self) -> bool {
        self.is_fast_return() || matches!(self, Self::Pointer | Self::IgnoredPointer)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct StructLayout {
    pub fields: Vec<StructField>,
    pub size: usize,
}

/// Upper bound on by-value struct descriptor size to prevent OOM when
/// expanding padding bytes into `ffi_type` elements.
const MAX_STRUCT_LAYOUT_BYTES: usize = 16 * 1024 * 1024;

impl StructLayout {
    /// Validate that every field fits within `self.size` without overflow or
    /// overlap, that value field sizes match their native type sizes, and that
    /// `self.size` is at least the ABI size computed by libffi.
    pub fn validate(&self) -> Result<(), String> {
        if self.size == 0 {
            return Err("struct descriptor size must be greater than 0".to_string());
        }
        if self.size > MAX_STRUCT_LAYOUT_BYTES {
            return Err(format!(
                "struct descriptor size ({}) exceeds maximum ({MAX_STRUCT_LAYOUT_BYTES})",
                self.size
            ));
        }
        let mut prev_end = 0usize;
        for (i, field) in self.fields.iter().enumerate() {
            if field.offset < prev_end {
                return Err(format!(
                    "struct descriptor field {i} overlaps a previous field"
                ));
            }
            let end = field
                .offset
                .checked_add(field.size)
                .ok_or_else(|| format!("struct descriptor field {i} offset + size overflows"))?;
            if end > self.size {
                return Err(format!(
                    "struct descriptor field {i} exceeds declared size ({})",
                    self.size
                ));
            }
            if field.kind == StructFieldKind::Value {
                if matches!(field.ty, NativeType::Void) {
                    return Err("'void' cannot be used as a struct field".to_string());
                }
                let expected_size = field.ty.byte_size();
                if field.size != expected_size {
                    return Err(format!(
                        "struct descriptor field {i} size ({}) does not match type size ({expected_size})",
                        field.size
                    ));
                }
            }
            prev_end = end;
        }
        let ffi_ty = self.to_ffi_type();
        let raw_ty = ffi_ty.as_raw_ptr();
        let status = unsafe {
            libffi::raw::ffi_get_struct_offsets(
                libffi::raw::ffi_abi_FFI_DEFAULT_ABI,
                raw_ty,
                std::ptr::null_mut(),
            )
        };
        if status != libffi::raw::ffi_status_FFI_OK {
            return Err("struct descriptor produced an invalid libffi type".to_string());
        }
        let ffi_size = unsafe { (*raw_ty).size };
        if self.size < ffi_size {
            return Err(format!(
                "struct descriptor size ({}) is smaller than libffi layout size ({ffi_size})",
                self.size
            ));
        }
        Ok(())
    }

    pub fn to_ffi_type(&self) -> FfiType {
        let mut cursor = 0usize;
        let mut ffi_fields = Vec::new();
        for field in &self.fields {
            if field.offset > cursor {
                for _ in 0..(field.offset - cursor) {
                    ffi_fields.push(FfiType::u8());
                }
            }
            if matches!(field.kind, StructFieldKind::Padding) {
                for _ in 0..field.size {
                    ffi_fields.push(FfiType::u8());
                }
            } else {
                ffi_fields.push(field.ty.to_ffi_type());
            }
            cursor = field.offset.saturating_add(field.size);
        }
        if self.size > cursor {
            for _ in 0..(self.size - cursor) {
                ffi_fields.push(FfiType::u8());
            }
        }
        FfiType::structure(ffi_fields)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct StructField {
    pub ty: NativeType,
    pub offset: usize,
    pub size: usize,
    pub kind: StructFieldKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StructFieldKind {
    Value,
    Padding,
}

/// Stack-allocated union that can hold any native FFI value.
/// Fields are accessed unsafely based on the corresponding `NativeType`.
#[repr(C)]
#[derive(Clone, Copy)]
pub union NativeValue {
    pub u8_val: u8,
    pub i8_val: i8,
    pub u16_val: u16,
    pub i16_val: i16,
    pub u32_val: u32,
    pub i32_val: i32,
    pub u64_val: u64,
    pub i64_val: i64,
    pub f32_val: f32,
    pub f64_val: f64,
    pub usize_val: usize,
    pub isize_val: isize,
    pub ptr_val: *mut c_void,
}

impl Default for NativeValue {
    fn default() -> Self {
        // SAFETY: zero-initialising a union of numeric types is valid.
        unsafe { std::mem::zeroed() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn struct_layout_validate_accepts_valid_layout() {
        let layout = StructLayout {
            size: 16,
            fields: vec![
                StructField {
                    ty: NativeType::U64,
                    offset: 0,
                    size: 8,
                    kind: StructFieldKind::Value,
                },
                StructField {
                    ty: NativeType::U8,
                    offset: 8,
                    size: 1,
                    kind: StructFieldKind::Value,
                },
            ],
        };
        assert!(layout.validate().is_ok());
    }

    #[test]
    fn struct_layout_validate_rejects_zero_size() {
        let layout = StructLayout {
            size: 0,
            fields: vec![],
        };
        assert!(layout.validate().is_err());
    }

    #[test]
    fn struct_layout_validate_rejects_field_exceeding_size() {
        let layout = StructLayout {
            size: 4,
            fields: vec![StructField {
                ty: NativeType::U64,
                offset: 0,
                size: 8,
                kind: StructFieldKind::Value,
            }],
        };
        assert!(layout.validate().is_err());
    }

    #[test]
    fn struct_layout_validate_rejects_mismatched_value_field_size() {
        let layout = StructLayout {
            size: 4,
            fields: vec![StructField {
                ty: NativeType::U64,
                offset: 0,
                size: 4,
                kind: StructFieldKind::Value,
            }],
        };
        assert!(layout.validate().is_err());
    }

    #[test]
    fn struct_layout_validate_rejects_overlapping_fields() {
        let layout = StructLayout {
            size: 8,
            fields: vec![
                StructField {
                    ty: NativeType::U32,
                    offset: 0,
                    size: 4,
                    kind: StructFieldKind::Value,
                },
                StructField {
                    ty: NativeType::U32,
                    offset: 2,
                    size: 4,
                    kind: StructFieldKind::Value,
                },
            ],
        };
        assert!(layout.validate().is_err());
    }

    #[test]
    fn struct_layout_validate_rejects_size_smaller_than_libffi_alignment_size() {
        // A struct containing u64 + u8 has 8-byte alignment in C/libffi, so
        // libffi computes size == 16; claiming size == 9 must be rejected.
        let layout = StructLayout {
            size: 9,
            fields: vec![
                StructField {
                    ty: NativeType::U64,
                    offset: 0,
                    size: 8,
                    kind: StructFieldKind::Value,
                },
                StructField {
                    ty: NativeType::U8,
                    offset: 8,
                    size: 1,
                    kind: StructFieldKind::Value,
                },
            ],
        };
        let err = layout.validate().unwrap_err();
        assert!(err.contains("libffi"), "unexpected error: {err}");
    }

    #[test]
    fn struct_layout_validate_rejects_offset_overflow() {
        let layout = StructLayout {
            size: 16,
            fields: vec![StructField {
                ty: NativeType::U8,
                offset: usize::MAX,
                size: 1,
                kind: StructFieldKind::Value,
            }],
        };
        assert!(layout.validate().is_err());
    }
}
