//! Process readiness mailbox, borrowed descriptors, wake routing, and liveness counters.

use std::{
    collections::HashMap,
    os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
    sync::{Mutex, OnceLock, atomic::AtomicU64},
};

use crate::fdutil::WakePipe;

pub(super) struct ReadinessChange {
    pub(super) ident: f64,
    pub(super) filter: i32,
    pub(super) flags: u32,
    pub(super) fflags: u32,
    pub(super) data: f64,
    pub(super) udata: f64,
    pub(super) cancel_owner: Option<u32>,
    pub(super) scheduler_wake: bool,
    /// Ask the main realm to re-signal `udata`'s owner after `data` ms.
    ///
    /// V8 background tasks and `Atomics.waitAsync` waiters have no pollable
    /// descriptor, so a realm holding one cannot be woken by readiness alone.
    /// Rather than spinning a reactor thread on a timed condvar wait, the
    /// reactor parks the realm and borrows a timer from the thread that is
    /// already sleeping in kqueue/io_uring.
    pub(super) scheduler_poll: bool,
    pub(super) borrowed_fd: Option<RawFd>,
    pub(super) trace_id: u64,
}

impl ReadinessChange {
    /// A change carrying no kernel filter — only a scheduler-level request.
    pub(super) fn control(udata: f64, data: f64) -> Self {
        Self {
            ident: 0.0,
            filter: 0,
            flags: 0,
            fflags: 0,
            data,
            udata,
            cancel_owner: None,
            scheduler_wake: false,
            scheduler_poll: false,
            borrowed_fd: None,
            trace_id: 0,
        }
    }
}

/// Ask the main realm to re-signal `owner` after `delay_ms`.
///
/// Called from a reactor thread, which has no V8 scope of its own; the mailbox
/// is plain shared state, so the request needs nothing from the isolate it just
/// parked.
pub(super) fn request_scheduler_poll(owner: u32, delay_ms: f64) {
    let mut change = ReadinessChange::control(owner as f64, delay_ms);
    change.scheduler_poll = true;
    mailbox().inner.lock().unwrap().changes.push(change);
    mailbox().notify();
}

/// Number of `f64` slots per readiness change in `takeSharedReadinessChanges`.
///
/// Layout: `ident`, `filter`, `flags`, `fflags`, `data`, `udata`,
/// `cancel_owner` (`-1` if none), `control_bits` (bit 0 = `scheduler_wake`,
/// bit 1 = `scheduler_poll`), `borrowed_fd` (`-1` if none), `trace_id`.
pub(super) const CHANGE_SLOTS: usize = 10;

pub(super) const CONTROL_SCHEDULER_WAKE: u32 = 1;
pub(super) const CONTROL_SCHEDULER_POLL: u32 = 2;

/// Number of `f64` slots per routed readiness completion.
///
/// A completion carries seven readiness scalars and one diagnostic operation ID.
/// It used to cross
/// to its owning realm as a structured clone — a ValueSerializer round trip, a
/// heap allocation, a backing store and a `Uint8Array` per event — to move
/// a few scalars. The fixed layout below removes all of that: the
/// whole batch arrives as one `Float64Array`.
pub(super) const COMPLETION_SLOTS: usize = 8;

/// One routed readiness completion in fixed layout.
///
/// Slots: ident, filter, flags, fflags, data, udata, installed, trace_id.
pub(super) type ReadinessCompletion = [f64; COMPLETION_SLOTS];

#[derive(Default)]
pub(super) struct MailboxInner {
    pub(super) changes: Vec<ReadinessChange>,
    pub(super) borrowed_fds: HashMap<RawFd, OwnedFd>,
    pub(super) events: HashMap<u32, Vec<ReadinessCompletion>>,
}

/// Duplicate a descriptor with `FD_CLOEXEC` outside any mailbox lock so a
/// queued registration names the same open file even if its Realm closes and
/// reuses the original number before the controller runs.
pub(super) fn dup_cloexec(fd: RawFd) -> std::io::Result<OwnedFd> {
    let borrowed = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
    if borrowed < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `fcntl(F_DUPFD_CLOEXEC)` returned a fresh owned descriptor.
    Ok(unsafe { OwnedFd::from_raw_fd(borrowed) })
}

impl MailboxInner {
    /// Record an already-duplicated descriptor in the mailbox table.
    pub(super) fn track_borrowed_fd(&mut self, owned: OwnedFd) -> RawFd {
        let fd = owned.as_raw_fd();
        self.borrowed_fds.insert(fd, owned);
        fd
    }

    /// A queued registration must name the same open file even if its Realm
    /// closes and reuses the original number before the controller runs.
    #[cfg(test)]
    pub(super) fn borrow_fd(&mut self, fd: RawFd) -> std::io::Result<RawFd> {
        let owned = dup_cloexec(fd)?;
        Ok(self.track_borrowed_fd(owned))
    }
}

pub(super) struct Mailbox {
    pub(super) inner: Mutex<MailboxInner>,
    pub(super) wake: WakePipe,
}

impl Mailbox {
    fn new() -> Self {
        Self {
            inner: Mutex::new(MailboxInner::default()),
            wake: WakePipe::new().expect("wake pipe"),
        }
    }

    pub(super) fn notify(&self) {
        self.wake.notify();
    }

    pub(super) fn drain_wake(&self) {
        self.wake.drain();
    }
}

/// Liveness counters published by the readiness controller in the main realm.
///
/// A scheduled realm cannot see the main realm's loop state, and every one of
/// its readiness watches lives there. When reads and timers go silent together
/// the question is whether the controller is still routing at all, so it
/// publishes its registration count and a monotonically increasing routed
/// count here for any realm to read.
pub(super) static CONTROLLER_REGISTRATIONS: AtomicU64 = AtomicU64::new(0);
pub(super) static CONTROLLER_ROUTED: AtomicU64 = AtomicU64::new(0);
/// Wakes discarded because the owner was in neither `parked` nor `residents`.
///
/// Every such signal is a readiness event that reached the pool and vanished.
/// The realm it was meant for stays exactly as idle as if it had never fired.
pub(super) static SIGNALS_DROPPED: AtomicU64 = AtomicU64::new(0);
/// Frames handed to a scheduled realm's queue, and frames its JavaScript has
/// actually taken off that queue. A gap that grows while a realm is supposed to
/// be running means the message never reached its loop, which is a different
/// fault from the realm being woken and then failing to make progress.
pub(super) static FRAMES_SENT: AtomicU64 = AtomicU64::new(0);
pub(crate) static FRAMES_DRAINED: AtomicU64 = AtomicU64::new(0);

pub(super) fn mailbox() -> &'static Mailbox {
    static MAILBOX: OnceLock<Mailbox> = OnceLock::new();
    MAILBOX.get_or_init(Mailbox::new)
}
