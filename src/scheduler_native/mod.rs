//! Minimal native substrate for the TypeScript process scheduler.
//!
//! TypeScript owns readiness registration, pool sizing, worker placement,
//! lifecycle, and metrics. Native code is limited to the operations TypeScript
//! cannot perform: moving V8 isolates between OS threads, entering and pumping
//! an isolate, and carrying scalar readiness metadata across isolate boundaries.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

mod bindings;
mod diagnostics;
mod mailbox;
mod pool;
mod workload;

#[cfg(test)]
mod tests;

pub use bindings::create_module;
pub(crate) use diagnostics::{readiness_trace_elapsed_us, readiness_trace_enabled};
pub(crate) use mailbox::FRAMES_DRAINED;
pub(crate) use pool::{signal_owner, signal_owner_urgent};

/// Allocate a handle that is never reused.
///
/// Handles are looked up in maps rather than indexed into slot tables, so a
/// retired handle is simply absent instead of aliasing whatever object took its
/// slot. Slot reuse made a stale `scheduledRealmSend` after `closeScheduledRealm`
/// address an unrelated realm.
pub(super) fn next_handle() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

pub(super) fn next_owner() -> u32 {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    loop {
        let owner = NEXT.fetch_add(1, Ordering::Relaxed);
        if owner != 0 {
            return owner;
        }
    }
}
