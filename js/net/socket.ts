/**
 * fino:socket — POSIX socket API for TCP, UDP, and Unix domain sockets.
 *
 * This module wraps the POSIX socket syscalls via `internal:net/raw-socket`
 * and provides both a low-level procedural API (raw fd integers) and a
 * higher-level `Socket` class with async `connect()` / `listen()` and a
 * `split()` method that divides a connection into independent `Reader` and
 * `Writer` halves (from `fino:stream`).
 *
 *
 * ## Address families and address objects
 *
 * Addresses are plain JS objects rather than classes. The `family` field
 * selects the address type:
 *   { family: 'ipv4', ip: '127.0.0.1', port: 8080 }
 *   { family: 'ipv6', ip: '::1',       port: 8080, scopeId: 0 }
 *   { family: 'unix', path: '/tmp/app.sock' }
 *
 * `encodeAddr()` translates these to C `sockaddr_in` / `sockaddr_in6` /
 * `sockaddr_un` buffers using `inet_pton(3)` for IP parsing.
 * `decodeAddr()` is the reverse, using `inet_ntop(3)` for IP formatting.
 *
 *
 * ## Non-blocking connect
 *
 * `Socket.connect()` uses non-blocking sockets for async connection setup:
 *   1. Create a socket, set O_NONBLOCK.
 *   2. Call `connect()`:
 *      - `0` means the connection completed synchronously.
 *      - `EINPROGRESS` (or POSIX `EINTR`) means completion is asynchronous.
 *      - Any other negative errno is an immediate failure (e.g. `ENETUNREACH`,
 *        `ENOENT`, `EADDRNOTAVAIL`) and closes the fd right away.
 *   3. For asynchronous connects, `await loop.writableOrAbort(fd, signal)` —
 *      suspend until the kernel signals completion (success or failure).
 *   4. `getsockopt(fd, SOL_SOCKET, SO_ERROR)` — check the actual result.
 *      Zero means success; nonzero is an errno value.
 *
 *
 * ## Socket.split() and fd lifecycle
 *
 * `Socket.split()` returns `[Reader, Writer]` that share the underlying fd.
 * During normal half-close operation, the fd is `close()`d only when both
 * halves are done. The `onClose` callbacks implement a reference-count of 2:
 *   - Reader's close: `shutdown(fd, SHUT_RD)` + decrement ref.
 *   - Writer's close: `shutdown(fd, SHUT_WR)` + decrement ref.
 *   - When both have closed (ref reaches 0): `close(fd)` releases the fd.
 *
 * Calling `Socket.close()` instead forcibly closes both directions. It first
 * unregisters pending read and write readiness watches so abandoning an
 * in-flight operation cannot keep the owning Realm alive.
 *
 *
 * ## Server (Socket.listen)
 *
 * `Socket.listen()` returns a plain object (not a class) with:
 *   - `accept()` — async function that awaits the next incoming connection
 *   - `close()` — closes the server socket
 *   - `[Symbol.asyncIterator]` — iterate incoming connections
 *
 * Unix domain sockets: `Socket.listen()` unlinks the path before `bind()` to
 * remove any stale socket file from a previous run.
 *
 * @example
 * ```ts no_run
 * import { Socket } from 'fino:net/socket';
 *
 * const socket = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: 8080 });
 * const [reader, writer] = socket.split();
 * await writer.write(new TextEncoder().encode('ping'));
 * const reply = await reader.read();
 * ```
 */
import * as loop from '../internal/runtime/loop.ts';
import {
  FdReader,
  FdWriter,
  BufferedBytesReader,
  BufferedBytesWriter,
} from '../internal/stream.ts';
import {
  AF_INET,
  AF_INET6,
  AF_UNIX,
  EINPROGRESS,
  EINTR,
  IPPROTO_TCP_LEVEL,
  RawSocket,
  SHUT_RD,
  SHUT_RDWR,
  SHUT_WR,
  SOCK_STREAM,
  SOL_SOCKET,
  SO_ERROR,
  SO_REUSEADDR,
  SO_REUSEPORT,
  TCP_NODELAY,
  accept,
  close,
  isKnownAddress,
  shutdown,
  unlinkSocketPath,
  type Address,
} from '../internal/net/raw-socket.ts';

export {
  AF_INET,
  AF_INET6,
  AF_UNIX,
  SOCK_STREAM,
  SOCK_DGRAM,
  SOCK_NONBLOCK,
  IPPROTO_TCP,
  IPPROTO_IP,
  IPPROTO_IPV6,
  IPPROTO_UDP,
  SOL_SOCKET,
  SO_REUSEADDR,
  SO_REUSEPORT,
  SO_KEEPALIVE,
  SO_RCVBUF,
  SO_SNDBUF,
  SO_ERROR,
  IPPROTO_TCP_LEVEL,
  TCP_NODELAY,
  IP_TTL,
  IP_ADD_MEMBERSHIP,
  IP_DROP_MEMBERSHIP,
  IP_MULTICAST_IF,
  IP_MULTICAST_TTL,
  IP_MULTICAST_LOOP,
  IP_TOS,
  IP_RECVTOS,
  IP_PKTINFO,
  IP_RECVPKTINFO,
  IPV6_V6ONLY,
  IPV6_UNICAST_HOPS,
  IPV6_JOIN_GROUP,
  IPV6_LEAVE_GROUP,
  IPV6_MULTICAST_IF,
  IPV6_MULTICAST_HOPS,
  IPV6_MULTICAST_LOOP,
  IPV6_RECVTCLASS,
  IPV6_TCLASS,
  IPV6_RECVPKTINFO,
  IPV6_PKTINFO,
  SHUT_RD,
  SHUT_WR,
  SHUT_RDWR,
  EAGAIN,
  EINPROGRESS,
  ECONNRESET,
  EPIPE,
  EADDRINUSE,
  ECONNREFUSED,
  encodeAddr,
  decodeAddr,
  socket,
  setNonblocking,
  setsockopt,
  getsockopt,
  joinMulticastGroup,
  leaveMulticastGroup,
  setMulticastOptions,
  networkInterfaces,
  interfaceIndex,
  networkInterfaceIndices,
  getsockname,
  bind,
  listen,
  accept,
  connect,
  send,
  recv,
  sendto,
  sendmsgEcn,
  sendmmsgBatch,
  recvfrom,
  recvmsgEcn,
  recvmsgPacketInfo,
  recvmmsgBatch,
  createDatagramRecvBatch,
  shutdown,
  close,
} from '../internal/net/raw-socket.ts';

export type {
  Address,
  DatagramRecvBatch,
  IPv4Address,
  IPv6Address,
  NetworkInterface,
  RecvmsgBatchPacket,
  RecvmsgBatchRawCallback,
  RecvmsgBatchRawPacket,
  SendmsgBatchPacket,
  UnixAddress,
  UnknownAddress,
} from '../internal/net/raw-socket.ts';

/**
 * Options for high-level TCP connection setup.
 *
 * ```ts no_run
 * const fd = await connectTcp(addr, { noDelay: true });
 * ```
 */
export interface ConnectOptions {
  /** Enable TCP_NODELAY after creating the socket.
   *
   * ```ts no_run
   * await Socket.connect(addr, { noDelay: true });
   * ```
   */
  noDelay?: boolean;
  /**
   * Abandon the connect when this signal aborts: the pending descriptor is
   * closed and the call rejects with the signal's reason.
   *
   * ```ts no_run
   * await Socket.connect(addr, { signal: AbortSignal.timeout(1000) });
   * ```
   */
  signal?: AbortSignal | undefined;
}

/**
 * Options for high-level server socket setup.
 *
 * Defaults are `reuseAddr: true`, `reusePort: false`, and `backlog: 128` in the
 * high-level listener.
 *
 * ```ts no_run
 * const server = Socket.listen({ family: 'ipv4', ip: '0.0.0.0', port: 3000 }, { backlog: 256 });
 * ```
 */
export interface ListenOptions {
  /** Set SO_REUSEADDR before bind.
   *
   * ```ts no_run
   * Socket.listen(addr, { reuseAddr: true });
   * ```
   */
  reuseAddr?: boolean;
  /** Set SO_REUSEPORT before bind where supported.
   *
   * ```ts no_run
   * Socket.listen(addr, { reusePort: true });
   * ```
   */
  reusePort?: boolean;
  /** Listen backlog passed to `listen(2)`.
   *
   * ```ts no_run
   * Socket.listen(addr, { backlog: 512 });
   * ```
   */
  backlog?: number;
}

/**
 * Server object returned by `Socket.listen()`.
 *
 * The server owns a non-blocking listening fd. `accept()` waits for a
 * connection and returns `null` only for a spurious non-blocking wakeup; async
 * iteration skips those nulls.
 *
 * ```ts no_run
 * const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
 * for await (const conn of server) conn.close();
 * ```
 */
export interface Server {
  /** Listening file descriptor.
   *
   * ```ts no_run
   * console.log(server.fd);
   * ```
   */
  fd: number;
  /** Bound address, including the assigned port when port zero was used.
   *
   * ```ts no_run
   * console.log(server.address);
   * ```
   */
  address: Address;
  /** Whether the listening fd has been closed. */
  readonly closed: boolean;
  /** Accept the next connection, or `null` after a spurious wakeup.
   *
   * ```ts no_run
   * const conn = await server.accept();
   * if (conn !== null) conn.close();
   * ```
   */
  accept(): Promise<Socket | null>;
  /** Close the listening fd. In-flight accepted sockets are not closed.
   *
   * ```ts no_run
   * server.close();
   * ```
   */
  close(): void;
  /** Explicit resource-management hook for `using` declarations. */
  [Symbol.dispose](): void;
  /** Equivalent to `close()`, for `await using`. Repeated disposal is harmless. */
  [Symbol.asyncDispose](): Promise<void>;
  /** Iterate accepted sockets until the server is closed or accept throws.
   *
   * ```ts no_run
   * for await (const conn of server) conn.close();
   * ```
   */
  [Symbol.asyncIterator](): AsyncIterator<Socket>;
}

// ---------------------------------------------------------------------------
// connectTcp — shared TCP connection setup
// ---------------------------------------------------------------------------
/**
 * Establish a non-blocking TCP connection and return the raw fd.
 * Used by both Socket.connect() and TlsSocket.connect() (in fino:tls)
 * to avoid duplicating the connect/SO_ERROR dance.
 *
 * Throws if socket creation, connection, or SO_ERROR checking fails. On error,
 * the temporary fd is closed before the error is rethrown.
 *
 * ```ts no_run
 * const fd = await connectTcp({ family: 'ipv4', ip: '127.0.0.1', port: 80 }, { noDelay: true });
 * ```
 */
export async function connectTcp(addr: Address, opts: ConnectOptions = {}): Promise<number> {
  const signal = opts.signal;
  if (signal?.aborted) throw signal.reason;
  const family = addr.family === 'ipv6' ? AF_INET6 : addr.family === 'unix' ? AF_UNIX : AF_INET;
  const raw = RawSocket.open(family, SOCK_STREAM, 0);
  try {
    raw.setNonblocking();
    if (opts.noDelay && family !== AF_UNIX) {
      raw.setsockopt(IPPROTO_TCP_LEVEL, TCP_NODELAY, true);
    }
    const rc = raw.connect(addr);
    if (rc === 0) {
      return raw.intoFd();
    }
    if (rc !== EINPROGRESS && rc !== EINTR) {
      throw new Error('connect() failed: errno=' + -rc);
    }
    // Non-blocking connect is in progress (EINPROGRESS or POSIX EINTR).
    // Wait for writable, then check SO_ERROR for the actual result.
    await loop.writableOrAbort(raw.fd, signal);
    const errBuf = raw.getsockopt(SOL_SOCKET, SO_ERROR);
    const errno = new DataView(errBuf).getInt32(0, true);
    if (errno !== 0) {
      throw new Error('connect() failed: errno=' + errno);
    }
    return raw.intoFd();
  } catch (err) {
    raw.close();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Socket — bidirectional connection that splits into Reader + Writer
// ---------------------------------------------------------------------------
/**
 * A connected socket that can be split into independent Reader and Writer
 * halves. The underlying fd is closed automatically when both halves close.
 *
 * Use the static factories rather than the constructor directly:
 * ```ts no_run
 * const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: 80 });
 * const server = Socket.listen({ family: 'ipv6', ip: '::', port: 8080 });
 * ```
 */
export class Socket {
  #fd: number;
  #remoteAddr: Address | null;
  #localAddr: Address | null;
  #closed: boolean;
  /** Set by `unref()`; cleared by `ref()` and before the descriptor closes. */
  #unreferenced = false;

  /**
   * Wrap an already-open socket fd.
   *
   * The constructor does not set non-blocking mode and does not duplicate the
   * fd. Prefer `Socket.connect()` or `Socket.listen()` unless integrating with
   * a lower-level accept/connect path.
   *
   * ```ts no_run
   * const sock = new Socket(fd, remoteAddr, localAddr);
   * ```
   */
  constructor(fd: number, remoteAddr: Address | null, localAddr: Address | null) {
    this.#fd = fd;
    this.#remoteAddr = remoteAddr;
    this.#localAddr = localAddr;
    this.#closed = false;
  }

  /**
   * Raw file descriptor for advanced use with the low-level API.
   *
   * ```ts no_run
   * console.log(socket.fd);
   * ```
   */
  get fd() {
    return this.#fd;
  }

  /**
   * Remote address object passed to `Socket.connect()`, or the peer address for
   * accepted sockets when known.
   *
   * ```ts no_run
   * console.log(socket.remoteAddress);
   * ```
   */
  get remoteAddress() {
    return this.#remoteAddr;
  }

  /**
   * Local bound address when known.
   *
   * Client sockets created by `Socket.connect()` currently expose `null`;
   * accepted sockets expose the listener address.
   *
   * ```ts no_run
   * console.log(socket.localAddress);
   * ```
   */
  get localAddress() {
    return this.#localAddr;
  }

  /**
   * Stop pending and future reads on this socket from keeping the Realm alive.
   *
   * For connections parked idle in a pool: a background reader that only
   * waits to notice the peer closing should not prevent the process from
   * exiting. Writes and other work are unaffected. Undo it with `ref()`;
   * closing the socket undoes it too. Returns the socket.
   *
   * ```ts no_run
   * socket.unref(); // idle in the pool
   * socket.ref();   // carrying a request again
   * ```
   */
  unref(): this {
    if (!this.#closed && !this.#unreferenced) {
      this.#unreferenced = true;
      loop.unrefReads(this.#fd);
    }
    return this;
  }

  /** Undo `unref()`: reads on this socket keep the Realm alive again. */
  ref(): this {
    if (this.#unreferenced) {
      this.#unreferenced = false;
      loop.refReads(this.#fd);
    }
    return this;
  }

  /**
   * Whether `close()` has been called or both split halves have closed.
   *
   * ```ts no_run
   * if (!socket.closed) socket.close();
   * ```
   */
  get closed() {
    return this.#closed;
  }

  /**
   * Split into a [Reader, Writer] pair. The underlying fd is closed
   * automatically when both halves have been closed.
   *
   * The Reader's close sends SHUT_RD (wakes any in-flight read with EOF).
   * The Writer's close sends SHUT_WR (sends FIN to the peer).
   *
   * ```ts no_run
   * const [reader, writer] = socket.split();
   * await writer.write(new TextEncoder().encode('hello'));
   * await writer.close();
   * await reader.close();
   * ```
   */
  split(): [BufferedBytesReader, BufferedBytesWriter] {
    const fd = this.#fd;
    const self = this;
    let closeCount = 0;
    const onBothClosed = function onBothClosed() {
      if (++closeCount === 2) {
        self.ref();
        self.#closed = true;
        close(fd);
      }
    };
    const onReadClose = function onReadClose() {
      if (self.#closed) return;
      shutdown(fd, SHUT_RD);
      onBothClosed();
    };
    const onWriteClose = function onWriteClose() {
      if (self.#closed) return;
      shutdown(fd, SHUT_WR);
      onBothClosed();
    };
    return [
      new FdReader(fd, onReadClose, { readBeforeReady: true }),
      new FdWriter(fd, onWriteClose),
    ];
  }

  /**
   * Immediately close the socket (both directions). Pending readiness watches
   * are abandoned before calling `shutdown(SHUT_RDWR)` and `close(fd)`, so an
   * in-flight split-half operation does not keep the owning Realm alive.
   * Idempotent.
   *
   * ```ts no_run
   * socket.close();
   * socket.close();
   * ```
   */
  close(): void {
    if (this.#closed) return;
    this.ref();
    this.#closed = true;
    loop.removeRead(this.#fd);
    loop.removeWrite(this.#fd);
    shutdown(this.#fd, SHUT_RDWR);
    close(this.#fd);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /**
   * Dispose asynchronously: equivalent to `close()` (through
   * `[Symbol.dispose]()`), so the value also works with `await using`.
   * Repeated disposal is harmless.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }

  /**
   * Open a non-blocking TCP or Unix-domain client connection.
   *
   * Resolves with a connected `Socket`. Throws on connection errors; temporary
   * fds are closed before the error is rethrown. `opts.signal` abandons a
   * pending connect, closing its descriptor.
   *
   * ```ts no_run
   * const socket = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: 80 }, { noDelay: true });
   * ```
   */
  static async connect(addr: Address, opts: ConnectOptions = {}): Promise<Socket> {
    const fd = await connectTcp(addr, opts);
    return new Socket(fd, addr, null);
  }

  /**
   * Create a listening server. Returns a Server object that is an async
   * iterable of incoming Socket connections.
   *
   * Supports IPv4, IPv6, and Unix domain sockets via `addr.family`.
   *
   * If `addr.port` is zero, the returned server address contains the assigned
   * port. Unix-domain paths are unlinked before binding. Throws if bind/listen
   * fails or if `getsockname()` returns an unsupported address family.
   *
   * ```ts no_run
   * const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
   * const conn = await server.accept();
   * conn?.close();
   * server.close();
   * ```
   */
  static listen(addr: Address, opts: ListenOptions = {}): Server {
    const family = addr.family === 'ipv6' ? AF_INET6 : addr.family === 'unix' ? AF_UNIX : AF_INET;
    const raw = RawSocket.open(family, SOCK_STREAM, 0);
    if (opts.reuseAddr !== false) {
      raw.setsockopt(SOL_SOCKET, SO_REUSEADDR, true);
    }
    if (opts.reusePort) {
      raw.setsockopt(SOL_SOCKET, SO_REUSEPORT, true);
    }
    if (addr.family === 'unix') {
      unlinkSocketPath(addr.path);
    }
    raw.bind(addr);
    raw.listen(opts.backlog || 128);
    raw.setNonblocking();
    const decodedBoundAddr = raw.getsockname();
    if (!isKnownAddress(decodedBoundAddr)) {
      raw.close();
      throw new Error(`getsockname() returned unexpected family ${decodedBoundAddr.family}`);
    }
    const boundAddr: Address = decodedBoundAddr;
    if (boundAddr.family !== addr.family) {
      raw.close();
      throw new Error(`getsockname() returned unexpected family ${boundAddr.family}`);
    }
    const serverFd = raw.intoFd();
    let serverClosed = false;
    async function acceptOne() {
      while (true) {
        if (serverClosed) return null;
        try {
          await loop.readable(serverFd);
        } catch (error) {
          // close() withdraws a pending accept's watch.
          if (serverClosed && error instanceof loop.ReadinessWithdrawnError) return null;
          throw error;
        }
        if (serverClosed) return null;
        const result = accept(serverFd);
        if (result !== null) {
          if (!isKnownAddress(result.addr)) {
            close(result.fd);
            throw new Error(`accept() returned unexpected family ${result.addr.family}`);
          }
          return new Socket(result.fd, result.addr, boundAddr);
        }
      }
    }
    return {
      fd: serverFd,
      address: boundAddr,
      get closed() {
        return serverClosed;
      },
      accept: acceptOne,
      close() {
        if (serverClosed) return;
        serverClosed = true;
        loop.removeRead(serverFd);
        close(serverFd);
      },
      [Symbol.dispose]() {
        this.close();
      },
      async [Symbol.asyncDispose]() {
        this.close();
      },
      [Symbol.asyncIterator]() {
        return {
          async next() {
            const sock = await acceptOne();
            if (sock === null)
              return {
                done: true,
                value: undefined,
              };
            return {
              done: false,
              value: sock,
            };
          },
        };
      },
    };
  }
}
