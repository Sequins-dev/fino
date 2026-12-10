//! Shared close-on-exec, non-blocking pipe, socketpair, and wake helpers.
//!
//! Every cross-thread hand-off in the runtime needs the same primitive: a
//! non-blocking, close-on-exec self-pipe that marks a descriptor readable so a
//! poll-based loop notices, plus wake/drain operations on either end. This
//! module is the single owner of that plumbing; `scheduler_native`, the realm
//! transports, `signal_watch`, and the FFI completion path all consume it.

use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};

/// Enable or disable `FD_CLOEXEC` on a raw file descriptor.
pub fn set_cloexec(fd: RawFd, enabled: bool) -> std::io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let next = if enabled {
        flags | libc::FD_CLOEXEC
    } else {
        flags & !libc::FD_CLOEXEC
    };
    if unsafe { libc::fcntl(fd, libc::F_SETFD, next) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Add `O_NONBLOCK` to a raw file descriptor without clobbering existing status flags.
pub fn set_nonblocking(fd: RawFd) -> std::io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(std::io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Close every non-negative file descriptor in `fds`.
pub fn close_fds(fds: &[RawFd]) {
    for &fd in fds {
        if fd >= 0 {
            unsafe { libc::close(fd) };
        }
    }
}

/// Create a Unix stream socketpair with `FD_CLOEXEC` set on both ends.
pub fn create_cloexec_socketpair() -> std::io::Result<[RawFd; 2]> {
    let mut fds = [-1; 2];
    #[cfg(target_os = "linux")]
    let socket_type = libc::SOCK_STREAM | libc::SOCK_CLOEXEC;
    #[cfg(not(target_os = "linux"))]
    let socket_type = libc::SOCK_STREAM;
    if unsafe { libc::socketpair(libc::AF_UNIX, socket_type, 0, fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    #[cfg(not(target_os = "linux"))]
    for &fd in &fds {
        if let Err(error) = set_cloexec(fd, true) {
            close_fds(&fds);
            return Err(error);
        }
    }
    Ok(fds)
}

/// Create a pipe with `FD_CLOEXEC` set on both ends.
pub fn create_cloexec_pipe() -> std::io::Result<[RawFd; 2]> {
    let mut fds = [-1; 2];
    #[cfg(target_os = "linux")]
    let result = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
    #[cfg(not(target_os = "linux"))]
    let result = unsafe { libc::pipe(fds.as_mut_ptr()) };
    if result != 0 {
        return Err(std::io::Error::last_os_error());
    }
    #[cfg(not(target_os = "linux"))]
    for &fd in &fds {
        if let Err(error) = set_cloexec(fd, true) {
            close_fds(&fds);
            return Err(error);
        }
    }
    Ok(fds)
}

/// Create a non-blocking, close-on-exec pipe, returning `(read, write)`.
///
/// Both ends are set `FD_CLOEXEC` so internal wake pipes are not inherited by
/// child processes, and `O_NONBLOCK` so wake writes never block when the pipe
/// is full and drains never block when it is empty.
pub fn create_pipe() -> Result<(RawFd, RawFd), String> {
    let fds = create_cloexec_pipe().map_err(|error| format!("pipe() failed: {error}"))?;
    for fd in fds {
        if let Err(error) = set_nonblocking(fd) {
            close_fds(&fds);
            return Err(format!("fcntl(O_NONBLOCK) failed: {error}"));
        }
    }
    Ok((fds[0], fds[1]))
}

/// Mark a raw write descriptor readable by writing one wake byte.
///
/// The payload carries no information — the queue behind the pipe does — so a
/// failed write is deliberately ignored: it means either the reader is gone,
/// or the pipe is already full of undrained bytes. In both cases the
/// descriptor is already readable and the reader will wake, so there is
/// nothing to recover.
pub fn wake(write: RawFd) {
    let byte = [1u8];
    unsafe {
        libc::write(write, byte.as_ptr().cast(), byte.len());
    }
}

/// Drain all pending wake bytes from a raw read descriptor a caller owns.
///
/// Non-blocking; `EAGAIN` means no more bytes and is ignored.
pub fn drain(read: RawFd) {
    let mut bytes = [0u8; 64];
    while unsafe { libc::read(read, bytes.as_mut_ptr().cast(), bytes.len()) } > 0 {}
}

/// A non-blocking, close-on-exec self-pipe used to make a descriptor readable
/// on demand.
///
/// Owns both ends and closes them on drop. Use the free functions [`wake`]
/// and [`drain`] when a caller owns only one end of a pipe (e.g. the write
/// end handed to a partner realm).
pub struct WakePipe {
    read: OwnedFd,
    write: OwnedFd,
}

impl WakePipe {
    pub fn new() -> Result<Self, String> {
        let (read, write) = create_pipe()?;
        // SAFETY: create_pipe returned two fresh descriptors owned here.
        Ok(Self::from_owned_fds(
            unsafe { OwnedFd::from_raw_fd(read) },
            unsafe { OwnedFd::from_raw_fd(write) },
        ))
    }

    /// Adopt both ends of an existing non-blocking wake pipe.
    pub fn from_owned_fds(read: OwnedFd, write: OwnedFd) -> Self {
        Self { read, write }
    }

    pub fn read_fd(&self) -> RawFd {
        self.read.as_raw_fd()
    }

    pub fn notify(&self) {
        wake(self.write.as_raw_fd());
    }

    pub fn drain(&self) {
        drain(self.read.as_raw_fd());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fd_flags(fd: RawFd) -> i32 {
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert!(flags >= 0, "F_GETFD failed on {fd}");
        flags
    }

    fn status_flags(fd: RawFd) -> i32 {
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        assert!(flags >= 0, "F_GETFL failed on {fd}");
        flags
    }

    #[test]
    fn create_pipe_sets_cloexec_and_nonblocking() {
        let (read, write) = create_pipe().expect("create_pipe");
        for fd in [read, write] {
            assert_ne!(fd_flags(fd) & libc::FD_CLOEXEC, 0, "FD_CLOEXEC set");
            assert_ne!(status_flags(fd) & libc::O_NONBLOCK, 0, "O_NONBLOCK set");
        }
        close_fds(&[read, write]);
    }

    #[test]
    fn wake_pipe_sets_cloexec_and_nonblocking() {
        let pipe = WakePipe::new().expect("WakePipe::new");
        let read = pipe.read_fd();
        let write = pipe.write.as_raw_fd();
        for fd in [read, write] {
            assert_ne!(fd_flags(fd) & libc::FD_CLOEXEC, 0, "FD_CLOEXEC set");
            assert_ne!(status_flags(fd) & libc::O_NONBLOCK, 0, "O_NONBLOCK set");
        }
        pipe.notify();
        pipe.drain();
    }

    #[test]
    fn create_cloexec_socketpair_sets_cloexec() {
        let fds = create_cloexec_socketpair().expect("create_cloexec_socketpair");
        for fd in fds {
            assert_ne!(fd_flags(fd) & libc::FD_CLOEXEC, 0, "FD_CLOEXEC set");
        }
        set_cloexec(fds[0], false).expect("clear cloexec");
        assert_eq!(fd_flags(fds[0]) & libc::FD_CLOEXEC, 0, "FD_CLOEXEC cleared");
        close_fds(&fds);
    }
}
