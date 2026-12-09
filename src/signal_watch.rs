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
//! `write(2)`, both async-signal-safe. When the last watcher of a signal
//! leaves, its disposition returns to `SIG_DFL`. Policy -- which signals,
//! what a delivery means -- stays in TypeScript.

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

    /// Read end -> its watch. Guards every change to the tables above.
    static REGISTRY: Mutex<Option<HashMap<RawFd, Watch>>> = Mutex::new(None);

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

    #[cfg(target_os = "linux")]
    fn set_errno(value: i32) {
        unsafe { *libc::__errno_location() = value };
    }

    #[cfg(any(target_os = "macos", target_os = "freebsd"))]
    fn set_errno(value: i32) {
        unsafe { *libc::__error() = value };
    }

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

    fn set_disposition(signo: usize, handled: bool) -> Result<(), String> {
        let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
        action.sa_sigaction = if handled {
            deliver as extern "C" fn(libc::c_int) as usize
        } else {
            libc::SIG_DFL
        };
        action.sa_flags = libc::SA_RESTART;
        unsafe { libc::sigemptyset(&mut action.sa_mask) };
        if unsafe { libc::sigaction(signo as i32, &action, std::ptr::null_mut()) } != 0 {
            return Err(format!(
                "sigaction({signo}) failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        // A thread that blocked the signal would never run the handler; the
        // handler, not the mask, now owns the signal on this thread.
        let mut set: libc::sigset_t = unsafe { std::mem::zeroed() };
        unsafe {
            libc::sigemptyset(&mut set);
            libc::sigaddset(&mut set, signo as i32);
            libc::pthread_sigmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut());
        }
        INSTALLED[signo].store(handled, Ordering::SeqCst);
        Ok(())
    }

    /// Stop `signo`'s default action without watching it: deliveries are
    /// discarded until a watcher arrives. Lets a Realm whose watch is armed
    /// asynchronously close the gap in which the signal would end the process.
    pub fn suppress(signo: i32) -> Result<(), String> {
        let index = check(signo)?;
        let _guard = REGISTRY.lock().map_err(|_| "signal registry poisoned")?;
        if INSTALLED[index].load(Ordering::SeqCst) {
            return Ok(());
        }
        set_disposition(index, true)
    }

    /// Watch `signo`, returning the read end of a non-blocking, close-on-exec
    /// pipe that receives one byte per delivery.
    pub fn watch(signo: i32) -> Result<RawFd, String> {
        let index = check(signo)?;
        let mut registry = REGISTRY.lock().map_err(|_| "signal registry poisoned")?;
        let slot = WATCHERS[index]
            .iter()
            .position(|slot| slot.load(Ordering::SeqCst) < 0)
            .ok_or_else(|| format!("too many watchers for signal {signo}"))?;
        let (read, write) = crate::fdutil::create_pipe()?;
        for fd in [read, write] {
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
        }
        WATCHERS[index][slot].store(write, Ordering::SeqCst);
        if !INSTALLED[index].load(Ordering::SeqCst)
            && let Err(error) = set_disposition(index, true)
        {
            WATCHERS[index][slot].store(-1, Ordering::SeqCst);
            unsafe {
                libc::close(read);
                libc::close(write);
            }
            return Err(error);
        }
        registry.get_or_insert_with(HashMap::new).insert(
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
    /// watcher of a signal restores its default disposition.
    pub fn unwatch(read: RawFd) -> Result<(), String> {
        let mut registry = REGISTRY.lock().map_err(|_| "signal registry poisoned")?;
        let Some(watch) = registry.as_mut().and_then(|map| map.remove(&read)) else {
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
        let idle = WATCHERS[watch.signo]
            .iter()
            .all(|slot| slot.load(Ordering::SeqCst) < 0);
        if idle {
            set_disposition(watch.signo, false)?;
        }
        Ok(())
    }
}

#[cfg(unix)]
pub use imp::{suppress, unwatch, watch};
