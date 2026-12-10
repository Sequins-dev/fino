//! Process-wide signal delivery to any number of event-loop watchers.
//!
//! Signal masks are per thread, and Fino runs JavaScript on a pool of reactor
//! threads that isolates move between, beside V8 platform and blocking-pool
//! threads. A loop therefore cannot claim a process-directed signal by blocking
//! it on its own thread and reading a `signalfd`: the kernel hands the signal to
//! any thread that has it unblocked, and its default action ends the process.
//!
//! Instead, a watched signal gets one process-wide `sigaction` handler that
//! writes the signal number to every watcher's pipe; each loop polls the read
//! end like any other descriptor. The handler only loads atomics and calls
//! `write(2)`, both async-signal-safe.
//!
//! The disposition a signal had before Fino first installed the handler is
//! saved, and restored once nothing claims the signal any more -- no watcher
//! pipe and no hold. Restoring `SIG_DFL` instead would make a signal the
//! process ignores (`SIGPIPE`, or `SIGINT` inherited as ignored by a
//! background job) fatal after a watch ends. Backends that receive signals
//! another way (kqueue's `EVFILT_SIGNAL`) take a hold so this one record
//! owns every disposition change. Policy -- which signals, what a delivery
//! means -- stays in TypeScript.

#[cfg(unix)]
mod imp {
    use std::collections::HashMap;
    use std::os::fd::RawFd;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicI32, AtomicUsize, Ordering};

    /// Signals are numbered below this on every supported platform.
    const SIGNAL_LIMIT: usize = 65;
    /// Concurrent watchers per signal: one per loop that watches it.
    const SLOTS: usize = 64;

    #[allow(clippy::declare_interior_mutable_const)]
    const EMPTY: AtomicI32 = AtomicI32::new(-1);
    #[allow(clippy::declare_interior_mutable_const)]
    const EMPTY_ROW: [AtomicI32; SLOTS] = [EMPTY; SLOTS];
    #[allow(clippy::declare_interior_mutable_const)]
    const IDLE: AtomicUsize = AtomicUsize::new(0);
    #[allow(clippy::declare_interior_mutable_const)]
    const UNSET: AtomicBool = AtomicBool::new(false);

    /// Write ends of each signal's watcher pipes; -1 marks a free slot.
    static WATCHERS: [[AtomicI32; SLOTS]; SIGNAL_LIMIT] = [EMPTY_ROW; SIGNAL_LIMIT];
    /// Handlers currently running per signal, so a write end is never closed
    /// (and its number reused) while a handler may still write to it.
    static IN_HANDLER: [AtomicUsize; SIGNAL_LIMIT] = [IDLE; SIGNAL_LIMIT];
    /// Whether the handler is installed for a signal.
    static INSTALLED: [AtomicBool; SIGNAL_LIMIT] = [UNSET; SIGNAL_LIMIT];

    struct Watch {
        signo: usize,
        slot: usize,
        write: RawFd,
    }

    struct State {
        /// Read end -> its watch.
        watches: HashMap<RawFd, Watch>,
        /// Holds per signal from backends that do not read a watch pipe.
        holds: [usize; SIGNAL_LIMIT],
        /// The disposition each installed signal had before the handler.
        previous: [Option<libc::sigaction>; SIGNAL_LIMIT],
    }

    // SAFETY: `libc::sigaction` is plain data (handler addresses, a mask and
    // flags); it is only read and written under the registry mutex.
    unsafe impl Send for State {}

    /// Guards every change to the tables above and to dispositions.
    static REGISTRY: Mutex<Option<State>> = Mutex::new(None);

    fn lock() -> Result<std::sync::MutexGuard<'static, Option<State>>, String> {
        REGISTRY
            .lock()
            .map_err(|_| "signal registry poisoned".to_string())
    }

    fn state(guard: &mut Option<State>) -> &mut State {
        guard.get_or_insert_with(|| State {
            watches: HashMap::new(),
            holds: [0; SIGNAL_LIMIT],
            previous: [None; SIGNAL_LIMIT],
        })
    }

    extern "C" fn deliver(signo: libc::c_int) {
        let index = signo as usize;
        if index >= SIGNAL_LIMIT {
            return;
        }
        let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        IN_HANDLER[index].fetch_add(1, Ordering::SeqCst);
        let byte = [signo as u8];
        for slot in &WATCHERS[index] {
            let fd = slot.load(Ordering::SeqCst);
            if fd >= 0 {
                // A full pipe already reads as pending; dropping the byte is fine.
                unsafe { libc::write(fd, byte.as_ptr().cast(), 1) };
            }
        }
        IN_HANDLER[index].fetch_sub(1, Ordering::SeqCst);
        set_errno(errno);
    }

    #[cfg(any(target_os = "linux", target_os = "emscripten", target_os = "hurd"))]
    fn set_errno(value: i32) {
        unsafe { *libc::__errno_location() = value };
    }

    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "tvos",
        target_os = "watchos",
        target_os = "visionos",
        target_os = "freebsd",
        target_os = "dragonfly"
    ))]
    fn set_errno(value: i32) {
        unsafe { *libc::__error() = value };
    }

    #[cfg(any(target_os = "android", target_os = "netbsd", target_os = "openbsd"))]
    fn set_errno(value: i32) {
        unsafe { *libc::__errno() = value };
    }

    #[cfg(any(target_os = "solaris", target_os = "illumos"))]
    fn set_errno(value: i32) {
        unsafe { *libc::___errno() = value };
    }

    // No known errno accessor: `write(2)` only sets errno when it fails (a
    // full pipe), so leaving it is the least harm.
    #[cfg(not(any(
        target_os = "linux",
        target_os = "emscripten",
        target_os = "hurd",
        target_os = "macos",
        target_os = "ios",
        target_os = "tvos",
        target_os = "watchos",
        target_os = "visionos",
        target_os = "freebsd",
        target_os = "dragonfly",
        target_os = "android",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "solaris",
        target_os = "illumos"
    )))]
    fn set_errno(_value: i32) {}

    fn check(signo: i32) -> Result<usize, String> {
        let index = usize::try_from(signo).map_err(|_| format!("invalid signal {signo}"))?;
        if index == 0 || index >= SIGNAL_LIMIT {
            return Err(format!("invalid signal {signo}"));
        }
        if matches!(
            signo,
            libc::SIGKILL
                | libc::SIGSTOP
                | libc::SIGSEGV
                | libc::SIGBUS
                | libc::SIGFPE
                | libc::SIGILL
        ) {
            return Err(format!("signal {signo} cannot be watched"));
        }
        Ok(index)
    }

    /// Install the handler unless it is installed, saving the disposition it
    /// replaces. Called with the registry locked.
    fn install(state: &mut State, signo: usize) -> Result<(), String> {
        if INSTALLED[signo].load(Ordering::SeqCst) {
            return Ok(());
        }
        let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
        action.sa_sigaction = deliver as extern "C" fn(libc::c_int) as usize;
        action.sa_flags = libc::SA_RESTART;
        unsafe { libc::sigemptyset(&mut action.sa_mask) };
        let mut previous: libc::sigaction = unsafe { std::mem::zeroed() };
        if unsafe { libc::sigaction(signo as i32, &action, &mut previous) } != 0 {
            return Err(format!(
                "sigaction({signo}) failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        state.previous[signo] = Some(previous);
        // A thread that blocked the signal would never run the handler; the
        // handler, not the mask, now owns the signal on this thread.
        let mut set: libc::sigset_t = unsafe { std::mem::zeroed() };
        unsafe {
            libc::sigemptyset(&mut set);
            libc::sigaddset(&mut set, signo as i32);
            libc::pthread_sigmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut());
        }
        INSTALLED[signo].store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Put back the saved disposition once no watcher or hold claims the
    /// signal. Called with the registry locked.
    fn restore_if_unclaimed(state: &mut State, signo: usize) -> Result<(), String> {
        if !INSTALLED[signo].load(Ordering::SeqCst) || state.holds[signo] != 0 {
            return Ok(());
        }
        if WATCHERS[signo]
            .iter()
            .any(|slot| slot.load(Ordering::SeqCst) >= 0)
        {
            return Ok(());
        }
        let Some(previous) = state.previous[signo].take() else {
            return Ok(());
        };
        if unsafe { libc::sigaction(signo as i32, &previous, std::ptr::null_mut()) } != 0 {
            state.previous[signo] = Some(previous);
            return Err(format!(
                "sigaction({signo}) failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        INSTALLED[signo].store(false, Ordering::SeqCst);
        Ok(())
    }

    /// Stop `signo`'s current action without watching it: deliveries are
    /// discarded until a watcher arrives, and the saved disposition returns
    /// when the last watcher or hold leaves. Lets a Realm whose watch is
    /// armed asynchronously close the gap in which the signal would end the
    /// process.
    pub fn suppress(signo: i32) -> Result<(), String> {
        let index = check(signo)?;
        let mut guard = lock()?;
        install(state(&mut guard), index)
    }

    /// Claim `signo` for a backend that receives it some other way (kqueue's
    /// `EVFILT_SIGNAL`): its previous action stops until a matching
    /// [`release`] and no watcher remains. Holds are counted.
    pub fn hold(signo: i32) -> Result<(), String> {
        let index = check(signo)?;
        let mut guard = lock()?;
        let state = state(&mut guard);
        install(state, index)?;
        state.holds[index] += 1;
        Ok(())
    }

    /// Drop one [`hold`] on `signo`; the last claim restores its previous
    /// disposition.
    pub fn release(signo: i32) -> Result<(), String> {
        let index = check(signo)?;
        let mut guard = lock()?;
        let state = state(&mut guard);
        state.holds[index] = state.holds[index].saturating_sub(1);
        restore_if_unclaimed(state, index)
    }

    /// Create a pipe whose ends are close-on-exec and non-blocking from the
    /// start, so a concurrent spawn never inherits them.
    #[cfg(any(
        target_os = "linux",
        target_os = "android",
        target_os = "freebsd",
        target_os = "dragonfly",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "illumos",
        target_os = "solaris"
    ))]
    fn signal_pipe() -> Result<(RawFd, RawFd), String> {
        let mut fds = [-1; 2];
        if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } != 0 {
            return Err(format!(
                "pipe2() failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok((fds[0], fds[1]))
    }

    /// Platforms without `pipe2` (macOS) set the flags after creation; their
    /// event loops receive signals through kqueue, not these pipes.
    #[cfg(not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "freebsd",
        target_os = "dragonfly",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "illumos",
        target_os = "solaris"
    )))]
    fn signal_pipe() -> Result<(RawFd, RawFd), String> {
        let (read, write) = crate::fdutil::create_pipe()?;
        for fd in [read, write] {
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
        }
        Ok((read, write))
    }

    /// Watch `signo`, returning the read end of a non-blocking, close-on-exec
    /// pipe that receives one byte per delivery.
    pub fn watch(signo: i32) -> Result<RawFd, String> {
        let index = check(signo)?;
        let mut guard = lock()?;
        let state = state(&mut guard);
        let slot = WATCHERS[index]
            .iter()
            .position(|slot| slot.load(Ordering::SeqCst) < 0)
            .ok_or_else(|| format!("too many watchers for signal {signo}"))?;
        let (read, write) = signal_pipe()?;
        WATCHERS[index][slot].store(write, Ordering::SeqCst);
        if let Err(error) = install(state, index) {
            WATCHERS[index][slot].store(-1, Ordering::SeqCst);
            unsafe {
                libc::close(read);
                libc::close(write);
            }
            return Err(error);
        }
        state.watches.insert(
            read,
            Watch {
                signo: index,
                slot,
                write,
            },
        );
        Ok(read)
    }

    /// Stop the watch whose read end is `read`, closing both ends. The last
    /// claim on a signal restores the disposition it had before Fino.
    pub fn unwatch(read: RawFd) -> Result<(), String> {
        let mut guard = lock()?;
        let state = state(&mut guard);
        let Some(watch) = state.watches.remove(&read) else {
            return Ok(());
        };
        WATCHERS[watch.signo][watch.slot].store(-1, Ordering::SeqCst);
        while IN_HANDLER[watch.signo].load(Ordering::SeqCst) != 0 {
            std::hint::spin_loop();
        }
        unsafe {
            libc::close(watch.write);
            libc::close(read);
        }
        restore_if_unclaimed(state, watch.signo)
    }
}

#[cfg(unix)]
pub use imp::{hold, release, suppress, unwatch, watch};
