/**
 * internal:database/sqlite/vfs — JS-implemented sqlite3_vfs backed by fino:file FileSystem.
 *
 * Builds a `sqlite3_vfs` struct and a shared `sqlite3_io_methods` struct, each
 * filled with `FfiCallback` function pointers. The VFS delegates named file I/O
 * to a `FileSystem` instance from `fino:file`, so sqlite inherits whatever
 * provider the realm has (DiskFileSystem, MemoryFileSystem, S3FileSystem, etc.).
 * Unnamed temporary files use a private MemoryFileSystem and are deleted on
 * close. Their storage is ephemeral and consumes Realm memory, including when
 * SQLite spills a statement journal. Named files retain the supplied provider.
 *
 * [SQLite VFS xOpen and delete-on-close contract](https://www.sqlite.org/c3ref/vfs.html)
 *
 * ## struct layouts (64-bit)
 *
 * sqlite3_vfs:
 *   [0]  iVersion      i32
 *   [4]  szOsFile      i32   (= 16: pMethods ptr + 8-byte file-ID slot)
 *   [8]  mxPathname    i32
 *   [12] _pad          i32
 *   [16] pNext         ptr   (null)
 *   [24] zName         ptr   → name C-string
 *   [32] pAppData      ptr   (null)
 *   [40] xOpen         ptr
 *   [48] xDelete       ptr
 *   [56] xAccess       ptr
 *   [64] xFullPathname ptr
 *   [72] xDlOpen       ptr   (inherited from native VFS)
 *   [80] xDlError      ptr   (inherited from native VFS)
 *   [88] xDlSym        ptr   (inherited from native VFS)
 *   [96] xDlClose      ptr   (inherited from native VFS)
 *   [104] xRandomness  ptr
 *   [112] xSleep       ptr
 *   [120] xCurrentTime ptr
 *   [128] xGetLastError ptr
 *   [136] xCurrentTimeInt64 ptr  (v2)
 *   [144..167] v3 methods  (null)
 *   total: 168 bytes
 *
 * sqlite3_io_methods:
 *   [0]  iVersion      i32
 *   [4]  _pad          i32
 *   [8]  xClose        ptr
 *   [16] xRead         ptr
 *   [24] xWrite        ptr
 *   [32] xTruncate     ptr
 *   [40] xSync         ptr
 *   [48] xFileSize     ptr
 *   [56] xLock         ptr
 *   [64] xUnlock       ptr
 *   [72] xCheckReservedLock ptr
 *   [80] xFileControl  ptr
 *   [88] xSectorSize   ptr
 *   [96] xDeviceCharacteristics ptr
 *   [104..151] shm/fetch (null, v2/v3)
 *   total: 152 bytes
 *
 * sqlite3_file (our szOsFile = 16):
 *   [0]  pMethods      ptr   → shared sqlite3_io_methods struct
 *   [8]  fileId        u64   → key into this VFS's handle table
 *
 * ## Pointer convention
 *
 * FfiCallback `pointer` parameters arrive as 8-byte ArrayBuffers containing
 * the C address as a LE u64. To read/write at the C memory they point to, use
 * Pointer.read* / Pointer.write* (which dereference the address). Never use
 * DataView directly on a pointer arg — that reads/writes the address itself.
 *
 * ## Example
 *
 * ```ts no_run
 * import { FinoVFS } from 'internal:database/sqlite/vfs';
 * import { DiskFileSystem } from 'fino:file';
 *
 * const vfs = new FinoVFS(new DiskFileSystem(), 'fino');
 * vfs.register();
 * try {
 *   // Open sqlite connections with `vfs.name` / `vfs.nameCstrPointer` while the
 *   // callbacks are alive; every file the database touches is routed through the
 *   // provider instead of the platform default VFS.
 * } finally {
 *   vfs.unregister();
 * }
 * ```
 *
 * @internal
 */
import { FfiCallback, FfiResource, Pointer } from 'fino:ffi';
import { MemoryFileSystem } from 'fino:file/memory';
import type { FileSystem, FileHandle } from 'internal:file/provider';
import { File } from 'internal:file/handle';
import {
  SQLITE_OK,
  SQLITE_BUSY,
  SQLITE_IOERR,
  SQLITE_IOERR_READ,
  SQLITE_IOERR_SHORT_READ,
  SQLITE_IOERR_WRITE,
  SQLITE_IOERR_FSYNC,
  SQLITE_IOERR_TRUNCATE,
  SQLITE_IOERR_FSTAT,
  SQLITE_IOERR_CLOSE,
  SQLITE_IOERR_DELETE,
  SQLITE_IOERR_DELETE_NOENT,
  SQLITE_CANTOPEN,
  SQLITE_NOTFOUND,
  SQLITE_LOCK_NONE,
  SQLITE_LOCK_SHARED,
  SQLITE_LOCK_RESERVED,
  SQLITE_IOCAP_POWERSAFE_OVERWRITE,
  SQLITE_FCNTL_BEGIN_ATOMIC_WRITE,
  SQLITE_FCNTL_BLOCK_ON_CONNECT,
  SQLITE_FCNTL_BUSYHANDLER,
  SQLITE_FCNTL_CHUNK_SIZE,
  SQLITE_FCNTL_CKPT_DONE,
  SQLITE_FCNTL_CKPT_START,
  SQLITE_FCNTL_COMMIT_ATOMIC_WRITE,
  SQLITE_FCNTL_COMMIT_PHASETWO,
  SQLITE_FCNTL_CKSM_FILE,
  SQLITE_FCNTL_DATA_VERSION,
  SQLITE_FCNTL_EXTERNAL_READER,
  SQLITE_FCNTL_FILE_POINTER,
  SQLITE_FCNTL_FILESTAT,
  SQLITE_FCNTL_GET_LOCKPROXYFILE,
  SQLITE_FCNTL_HAS_MOVED,
  SQLITE_FCNTL_JOURNAL_POINTER,
  SQLITE_FCNTL_LAST_ERRNO,
  SQLITE_FCNTL_LOCK_TIMEOUT,
  SQLITE_FCNTL_LOCKSTATE,
  SQLITE_FCNTL_MMAP_SIZE,
  SQLITE_FCNTL_NULL_IO,
  SQLITE_FCNTL_OVERWRITE,
  SQLITE_FCNTL_PDB,
  SQLITE_FCNTL_PERSIST_WAL,
  SQLITE_FCNTL_POWERSAFE_OVERWRITE,
  SQLITE_FCNTL_PRAGMA,
  SQLITE_FCNTL_RBU,
  SQLITE_FCNTL_RESERVE_BYTES,
  SQLITE_FCNTL_RESET_CACHE,
  SQLITE_FCNTL_ROLLBACK_ATOMIC_WRITE,
  SQLITE_FCNTL_SET_LOCKPROXYFILE,
  SQLITE_FCNTL_SIZE_HINT,
  SQLITE_FCNTL_SIZE_LIMIT,
  SQLITE_FCNTL_SYNC,
  SQLITE_FCNTL_SYNC_OMITTED,
  SQLITE_FCNTL_TEMPFILENAME,
  SQLITE_FCNTL_TRACE,
  SQLITE_FCNTL_VFSNAME,
  SQLITE_FCNTL_VFS_POINTER,
  SQLITE_FCNTL_WAL_BLOCK,
  SQLITE_FCNTL_WIN32_AV_RETRY,
  SQLITE_FCNTL_WIN32_GET_HANDLE,
  SQLITE_FCNTL_WIN32_SET_HANDLE,
  SQLITE_FCNTL_ZIPVFS,
  SQLITE_OPEN_READONLY,
  SQLITE_OPEN_READWRITE,
  SQLITE_OPEN_CREATE,
  SQLITE_ACCESS_EXISTS,
  SQLITE_ACCESS_READWRITE,
  SQLITE_ACCESS_READ,
  cstr,
  readCStr,
  requireSqlite,
} from './bindings.ts';
const SZ_VFS = 168;
const SZ_IOMETHODS = 152;
const SZ_OS_FILE = 16;
const MX_PATHNAME = 512;
type SyncFileSystem = FileSystem & {
  openSync?: (path: string, mode?: string) => FileHandle;
  unlinkSync?: (path: string) => void;
  statSync?: (path: string) => unknown;
};
type SyncFileHandle = FileHandle & {
  preadSync?: (pos: number | bigint, len: number) => Uint8Array;
  preadIntoPtr?: (pos: number | bigint, ptr: ArrayBuffer, len: number) => number;
  pwriteSync?: (pos: number | bigint, data: Uint8Array) => number;
  pwriteFromPtr?: (pos: number | bigint, ptr: ArrayBuffer, len: number) => number;
  truncateSync?: (len: number | bigint) => void;
  syncSync?: () => void;
  sizeSync?: () => bigint;
  closeSync?: () => void;
  tryLockSync?: (mode: 'shared' | 'exclusive' | 'none') => boolean;
};
const ZERO_PAGE = new Uint8Array(4096);
function zeroFillPtr(pBuf: ArrayBuffer, offset: number, count: number): void {
  let pos = offset;
  let remaining = count;
  while (remaining > 0) {
    const chunk = remaining > ZERO_PAGE.byteLength ? ZERO_PAGE.byteLength : remaining;
    const target = pos === 0 ? pBuf : (Pointer.offset(pBuf, pos) as ArrayBuffer);
    Pointer.copyTo(
      target,
      chunk === ZERO_PAGE.byteLength ? ZERO_PAGE : ZERO_PAGE.subarray(0, chunk),
    );
    pos += chunk;
    remaining -= chunk;
  }
}
type VfsFileState = {
  removeOnClose?: () => void;
  handle: FileHandle;
  directFile: boolean;
  path: string;
  lockLevel: number;
  chunkSize: number;
  persistWal: number;
  powersafeOverwrite: number;
  lockTimeout: number;
  lastErrno: number;
};
// ---------------------------------------------------------------------------
// Struct initialization helpers — operate on local ArrayBuffer (not via ptr)
// ---------------------------------------------------------------------------
const _dv = (buf: ArrayBuffer) => new DataView(buf);
/**
 * Write a function-pointer value into a struct buffer at `offset`.
 * `cb.pointer` is an 8-byte ArrayBuffer whose bytes ARE the address.
 */
function _writeFnPtr(
  struct: ArrayBuffer,
  offset: number,
  cb: {
    pointer: ArrayBuffer;
  } | null,
): void {
  const addr = cb === null ? 0n : _dv(cb.pointer).getBigUint64(0, true);
  _dv(struct).setBigUint64(offset, addr, true);
}
/** Write the backing-store address of `buf` into `struct` at `offset`. */
function _writeBufAddr(struct: ArrayBuffer, offset: number, buf: Uint8Array | null): void {
  const addr = buf === null ? 0n : (Pointer.addr(buf) as bigint);
  _dv(struct).setBigUint64(offset, addr, true);
}
// ---------------------------------------------------------------------------
// Open flags → file mode
// ---------------------------------------------------------------------------
function _openMode(flags: number): string {
  const rw = (flags & SQLITE_OPEN_READWRITE) !== 0;
  const cr8 = (flags & SQLITE_OPEN_CREATE) !== 0;
  if (rw && cr8) return 'c+';
  if (rw) return 'r+';
  return 'r';
}
// ---------------------------------------------------------------------------
// FinoVFS
// ---------------------------------------------------------------------------
/**
 * JavaScript sqlite VFS backed by a Fino `FileSystem`.
 *
 * Constructing a `FinoVFS` eagerly builds the native `sqlite3_vfs` and
 * `sqlite3_io_methods` structs and the `FfiCallback`s they point at. Those
 * objects — and the buffers holding them — must stay reachable for as long as
 * the VFS is registered, so a `FinoVFS` is meant to be held by whatever owns the
 * database connections that use it (see `js/database/sqlite.ts`, which keeps one
 * per connection). Because every file operation is dispatched synchronously from
 * sqlite's C code, the backing `FileSystem`/`FileHandle` must expose the `*Sync`
 * variants (`openSync`, `preadSync`, `pwriteSync`, …); providers that only offer
 * async I/O return `SQLITE_IOERR` for the corresponding operation.
 *
 * Give each VFS a distinct `name`, register it before opening databases that
 * should use it, pass `name`/`nameCstrPointer` as the `zVfs` argument to
 * `sqlite3_open_v2`, and `unregister` once every database using it is closed.
 *
 * ```ts no_run
 * import { FinoVFS } from 'internal:database/sqlite/vfs';
 * import { DiskFileSystem } from 'fino:file';
 *
 * const vfs = new FinoVFS(new DiskFileSystem(), 'fino-disk');
 * vfs.register();
 * // ... open sqlite connections with `zVfs = vfs.name` ...
 * vfs.unregister();
 * ```
 *
 * @internal
 */
/**
 * Every currently registered VFS, pinned so its struct buffers and callback
 * trampolines cannot be garbage-collected while SQLite's global `vfsList`
 * still links the raw struct address. Without this, a leaked registration
 * leaves `vfsList` pointing into freed memory and a later registration can
 * crash while walking it.
 *
 * @internal
 */
const REGISTERED_VFS = new Set<FinoVFS>();
export class FinoVFS {
  #temporaryFs = new MemoryFileSystem({ now: () => 0 });
  /**
   * The provider every VFS file operation is delegated to.
   *
   * Its `*Sync` methods (`openSync`, `unlinkSync`, `statSync`, and the handle's
   * `preadSync`/`pwriteSync`/…) back the sqlite callbacks; the async surface of
   * `FileSystem` is unused here because sqlite drives I/O synchronously.
   *
   * @internal
   */
  readonly #fs: FileSystem;
  /**
   * The VFS name registered with sqlite and exposed through the `name` getter.
   *
   * @internal
   */
  readonly #name: string;
  /**
   * Null-terminated C-string bytes for the VFS name.
   *
   * Held for the lifetime of the instance so the struct's `zName` pointer (and
   * `nameCstrPointer`) keep pointing at live memory.
   *
   * @internal
   */
  readonly #nameBuf: Uint8Array;
  // Persistent struct buffers — must remain alive as long as the VFS is registered.
  /**
   * The 168-byte `sqlite3_vfs` struct buffer passed to `sqlite3_vfs_register`.
   *
   * Must stay alive while the VFS is registered; sqlite retains the raw address.
   *
   * @internal
   */
  readonly #vfsBuf: ArrayBuffer;
  /**
   * The 152-byte `sqlite3_io_methods` struct shared by every open file.
   *
   * Each `sqlite3_file` created by `xOpen` stores this buffer's address in its
   * `pMethods` slot, so it must outlive all open handles.
   *
   * @internal
   */
  readonly #ioMethodsBuf: ArrayBuffer;
  // All FfiCallbacks — held to prevent GC and to close on unregister.
  /**
   * Every `FfiCallback` wired into the two structs.
   *
   * Retained both to keep the trampolines from being garbage-collected while
   * sqlite may still invoke them and to `close()` them all in `unregister`.
   *
   * @internal
   */
  readonly #callbacks: Array<{
    close(): void;
  }> = [];
  /**
   * Native ownership handle that invokes `sqlite3_vfs_unregister` and keeps
   * `#vfsBuf`, `#nameBuf`, and `#ioMethodsBuf` pinned until unregistration
   * completes (including on unexpected Realm teardown).
   *
   * @internal
   */
  #registration: {
    close(): void;
  } | null = null;
  // Map from numeric file ID to the open file state.
  /**
   * Open files keyed by the numeric ID stored at byte 8 of each `sqlite3_file`.
   *
   * `xOpen` inserts an entry, the io-method callbacks look up their file's state
   * by reading that ID back out of the struct, and `xClose` removes it. Using an
   * integer key instead of a raw pointer keeps the map GC-safe.
   *
   * @internal
   */
  readonly #handles: Map<number, VfsFileState> = new Map();
  /**
   * Per-path monotonic counter backing `SQLITE_FCNTL_DATA_VERSION`.
   *
   * Bumped on every write, truncate, or size-hint so sqlite can detect that a
   * file changed underneath a connection; keyed by path (not file ID) so the
   * version survives close/reopen. Wraps back to 1 past the 32-bit signed max.
   */
  readonly #dataVersions: Map<string, number> = new Map();
  /**
   * Monotonic source of file IDs handed out by `xOpen`.
   *
   * @internal
   */
  #nextId = 1;
  /**
   * Create sqlite VFS structs and callbacks for a filesystem provider.
   *
   * Eagerly builds both native structs and every `FfiCallback`, so the instance
   * is fully wired the moment it returns. `name` defaults to `fino` and is copied
   * into a null-terminated C string; give co-existing VFSes distinct names so
   * they do not collide in sqlite's global registry. Construction does not
   * register anything — call `register` before opening databases.
   *
   * ```ts no_run
   * import { FinoVFS } from 'internal:database/sqlite/vfs';
   * import { DiskFileSystem } from 'fino:file';
   *
   * const vfs = new FinoVFS(new DiskFileSystem(), 'memory-backed');
   * ```
   */
  constructor(fs: FileSystem, name = 'fino') {
    this.#fs = fs;
    this.#name = name;
    this.#nameBuf = cstr(name);
    this.#vfsBuf = new ArrayBuffer(SZ_VFS);
    this.#ioMethodsBuf = new ArrayBuffer(SZ_IOMETHODS);
    this.#buildIoMethods();
    this.#buildVfs();
  }
  // ---------------------------------------------------------------------------
  // sqlite3_io_methods
  // ---------------------------------------------------------------------------
  /**
   * Construct the shared `sqlite3_io_methods` struct.
   *
   * Allocates one `FfiCallback` per file operation (`xClose`, `xRead`, `xWrite`,
   * `xTruncate`, `xSync`, `xFileSize`, the locking and `xFileControl` handlers,
   * `xSectorSize`, `xDeviceCharacteristics`), records them in `#callbacks`, and
   * writes their addresses into `#ioMethodsBuf`. Called once from the constructor.
   *
   * @internal
   */
  #buildIoMethods(): void {
    const buf = this.#ioMethodsBuf;
    const handles = this.#handles;
    const dataVersions = this.#dataVersions;
    _dv(buf).setInt32(0, 1, true);
    const stateFor = (pFile: ArrayBuffer): VfsFileState | undefined => {
      const id = Number(Pointer.readU64(pFile, 8) as bigint);
      return handles.get(id);
    };
    const bumpDataVersion = (state: VfsFileState): void => {
      const next = (dataVersions.get(state.path) ?? 1) + 1;
      dataVersions.set(state.path, next > 2147483647 ? 1 : next);
    };
    const xClose = new FfiCallback(
      {
        parameters: ['pointer'],
        result: 'i32',
      },
      (pFile: ArrayBuffer) => {
        // fileId is at pFile[8] in the sqlite3_file struct
        const id = Number(Pointer.readU64(pFile, 8) as bigint);
        const state = handles.get(id);
        handles.delete(id);
        if (!state) return SQLITE_OK;
        try {
          const syncHandle = state.handle as SyncFileHandle;
          if (typeof syncHandle.closeSync !== 'function') return SQLITE_IOERR_CLOSE;
          try {
            syncHandle.closeSync();
          } finally {
            state.removeOnClose?.();
          }
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_CLOSE;
        }
      },
    );
    const xRead = new FfiCallback(
      {
        parameters: ['pointer', 'pointer', 'i32', 'i64'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, pBuf: ArrayBuffer, iAmt: number, iOfst: bigint) => {
        const state = stateFor(pFile);
        const h = state?.handle as SyncFileHandle | undefined;
        if (!h) return SQLITE_IOERR_READ;
        if (iAmt <= 0) return SQLITE_OK;
        try {
          if (state!.directFile && typeof h.preadIntoPtr === 'function') {
            const readBytes = h.preadIntoPtr(iOfst, pBuf, iAmt);
            if (readBytes < iAmt) {
              zeroFillPtr(pBuf, readBytes, iAmt - readBytes);
              return SQLITE_IOERR_SHORT_READ;
            }
            return SQLITE_OK;
          }
          if (typeof h.preadSync !== 'function') return SQLITE_IOERR_READ;
          const data = h.preadSync(iOfst, iAmt);
          if (data.byteLength > 0) Pointer.copyTo(pBuf, data);
          if (data.byteLength < iAmt) {
            zeroFillPtr(pBuf, data.byteLength, iAmt - data.byteLength);
            return SQLITE_IOERR_SHORT_READ;
          }
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_READ;
        }
      },
    );
    const xWrite = new FfiCallback(
      {
        parameters: ['pointer', 'pointer', 'i32', 'i64'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, pBuf: ArrayBuffer, iAmt: number, iOfst: bigint) => {
        const state = stateFor(pFile);
        const h = state?.handle as SyncFileHandle | undefined;
        if (!h) return SQLITE_IOERR_WRITE;
        if (iAmt <= 0) return SQLITE_OK;
        try {
          let written: number;
          if (state!.directFile && typeof h.pwriteFromPtr === 'function') {
            written = h.pwriteFromPtr(iOfst, pBuf, iAmt);
          } else {
            if (typeof h.pwriteSync !== 'function') return SQLITE_IOERR_WRITE;
            const data = Pointer.copyFrom(pBuf, iAmt) as Uint8Array;
            written = h.pwriteSync(iOfst, data);
          }
          if (written !== iAmt) return SQLITE_IOERR_WRITE;
          if (state) bumpDataVersion(state);
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_WRITE;
        }
      },
    );
    const xTruncate = new FfiCallback(
      {
        parameters: ['pointer', 'i64'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, size: bigint) => {
        const state = stateFor(pFile);
        const h = state?.handle as SyncFileHandle | undefined;
        if (!h) return SQLITE_IOERR_TRUNCATE;
        try {
          if (typeof h.truncateSync !== 'function') return SQLITE_IOERR_TRUNCATE;
          h.truncateSync(size);
          if (state) bumpDataVersion(state);
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_TRUNCATE;
        }
      },
    );
    const xSync = new FfiCallback(
      {
        parameters: ['pointer', 'i32'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, _flags: number) => {
        const state = stateFor(pFile);
        const h = state?.handle as SyncFileHandle | undefined;
        if (!h) return SQLITE_IOERR_FSYNC;
        try {
          if (typeof h.syncSync !== 'function') return SQLITE_IOERR_FSYNC;
          h.syncSync();
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_FSYNC;
        }
      },
    );
    const xFileSize = new FfiCallback(
      {
        parameters: ['pointer', 'pointer'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, pSize: ArrayBuffer) => {
        const state = stateFor(pFile);
        const h = state?.handle as SyncFileHandle | undefined;
        if (!h) return SQLITE_IOERR_FSTAT;
        try {
          if (typeof h.sizeSync !== 'function') return SQLITE_IOERR_FSTAT;
          const sz = h.sizeSync();
          Pointer.writeI64(pSize, 0, sz);
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_FSTAT;
        }
      },
    );
    // Locking maps SQLite's five levels onto flock(2) when the handle
    // supports it: SHARED → LOCK_SH, RESERVED/PENDING/EXCLUSIVE → LOCK_EX.
    // Coarser than SQLite's byte-range protocol (writers exclude readers for
    // the whole write transaction) but correct across handles, realms, and
    // processes. Handles without lock support (virtual providers) keep the
    // single-connection assumption and always succeed.
    const xLock = new FfiCallback(
      {
        parameters: ['pointer', 'i32'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, lockType: number) => {
        const state = stateFor(pFile);
        if (!state) return SQLITE_IOERR;
        if (lockType <= state.lockLevel) return SQLITE_OK;
        const h = state.handle as SyncFileHandle;
        if (typeof h.tryLockSync === 'function') {
          try {
            if (lockType === SQLITE_LOCK_SHARED) {
              if (!h.tryLockSync('shared')) return SQLITE_BUSY;
            } else if (state.lockLevel < SQLITE_LOCK_RESERVED) {
              if (!h.tryLockSync('exclusive')) return SQLITE_BUSY;
            }
          } catch {
            return SQLITE_IOERR;
          }
        }
        state.lockLevel = lockType;
        return SQLITE_OK;
      },
    );
    const xUnlock = new FfiCallback(
      {
        parameters: ['pointer', 'i32'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, lockType: number) => {
        const state = stateFor(pFile);
        if (!state) return SQLITE_OK;
        if (lockType >= state.lockLevel) return SQLITE_OK;
        const h = state.handle as SyncFileHandle;
        if (typeof h.tryLockSync === 'function') {
          try {
            if (lockType === SQLITE_LOCK_NONE) {
              h.tryLockSync('none');
            } else if (lockType === SQLITE_LOCK_SHARED && state.lockLevel >= SQLITE_LOCK_RESERVED) {
              // flock downgrades are not atomic; retry once before surfacing an
              // error rather than silently holding the wrong lock level.
              if (!h.tryLockSync('shared') && !h.tryLockSync('shared')) return SQLITE_IOERR;
            }
          } catch {
            return SQLITE_IOERR;
          }
        }
        state.lockLevel = lockType;
        return SQLITE_OK;
      },
    );
    const xCheckReservedLock = new FfiCallback(
      {
        parameters: ['pointer', 'pointer'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, pResOut: ArrayBuffer) => {
        const state = stateFor(pFile);
        if (!state) return SQLITE_IOERR;
        let reserved = state.lockLevel >= SQLITE_LOCK_RESERVED;
        const h = state.handle as SyncFileHandle;
        if (!reserved && typeof h.tryLockSync === 'function') {
          // Probe by attempting an exclusive upgrade: failure means some other
          // handle holds a lock. Conservative (a concurrent reader also reports
          // "reserved"), which only makes hot-journal checks more careful.
          try {
            if (h.tryLockSync('exclusive')) {
              h.tryLockSync(state.lockLevel >= SQLITE_LOCK_SHARED ? 'shared' : 'none');
            } else {
              reserved = true;
            }
          } catch {
            return SQLITE_IOERR;
          }
        }
        Pointer.writeI32(pResOut, 0, reserved ? 1 : 0);
        return SQLITE_OK;
      },
    );
    const xFileControl = new FfiCallback(
      {
        parameters: ['pointer', 'i32', 'pointer'],
        result: 'i32',
      },
      (pFile: ArrayBuffer, op: number, pArg: ArrayBuffer | null) => {
        const state = stateFor(pFile);
        if (!state) return SQLITE_NOTFOUND;
        switch (op) {
          case SQLITE_FCNTL_LOCKSTATE:
            if (pArg) Pointer.writeI32(pArg, 0, state.lockLevel);
            return SQLITE_OK;
          case SQLITE_FCNTL_SYNC_OMITTED:
          case SQLITE_FCNTL_OVERWRITE:
          case SQLITE_FCNTL_BUSYHANDLER:
          case SQLITE_FCNTL_TRACE:
          case SQLITE_FCNTL_SYNC:
          case SQLITE_FCNTL_COMMIT_PHASETWO:
          case SQLITE_FCNTL_WAL_BLOCK:
          case SQLITE_FCNTL_CKPT_START:
          case SQLITE_FCNTL_CKPT_DONE:
          case SQLITE_FCNTL_RESET_CACHE:
          case SQLITE_FCNTL_BLOCK_ON_CONNECT:
            return SQLITE_OK;
          case SQLITE_FCNTL_SIZE_HINT:
            if (pArg) {
              const h = state.handle as SyncFileHandle;
              try {
                if (typeof h.truncateSync !== 'function') return SQLITE_IOERR_TRUNCATE;
                const size = Pointer.readI64(pArg, 0) as bigint;
                if (size >= 0n) h.truncateSync(size);
                bumpDataVersion(state);
              } catch {
                return SQLITE_IOERR_TRUNCATE;
              }
            }
            return SQLITE_OK;
          case SQLITE_FCNTL_CHUNK_SIZE:
            if (pArg) {
              const chunkSize = Pointer.readI32(pArg, 0) as number;
              if (chunkSize > 0) state.chunkSize = chunkSize;
            }
            return SQLITE_OK;
          case SQLITE_FCNTL_FILE_POINTER:
            if (pArg) Pointer.writePointer(pArg, 0, pFile);
            return SQLITE_OK;
          case SQLITE_FCNTL_LAST_ERRNO:
            if (pArg) Pointer.writeI32(pArg, 0, state.lastErrno);
            return SQLITE_OK;
          case SQLITE_FCNTL_PERSIST_WAL:
            if (pArg) {
              const value = Pointer.readI32(pArg, 0) as number;
              if (value >= 0) state.persistWal = value ? 1 : 0;
              Pointer.writeI32(pArg, 0, state.persistWal);
            }
            return SQLITE_OK;
          case SQLITE_FCNTL_POWERSAFE_OVERWRITE:
            if (pArg) {
              const value = Pointer.readI32(pArg, 0) as number;
              if (value >= 0) state.powersafeOverwrite = value ? 1 : 0;
              Pointer.writeI32(pArg, 0, state.powersafeOverwrite);
            }
            return SQLITE_OK;
          case SQLITE_FCNTL_MMAP_SIZE:
            if (pArg) Pointer.writeI64(pArg, 0, 0n);
            return SQLITE_OK;
          case SQLITE_FCNTL_HAS_MOVED:
            if (pArg) Pointer.writeI32(pArg, 0, 0);
            return SQLITE_OK;
          case SQLITE_FCNTL_LOCK_TIMEOUT:
            if (pArg) {
              const previous = state.lockTimeout;
              state.lockTimeout = Pointer.readI32(pArg, 0) as number;
              Pointer.writeI32(pArg, 0, previous);
            }
            return SQLITE_OK;
          case SQLITE_FCNTL_DATA_VERSION:
            if (pArg) Pointer.writeI32(pArg, 0, dataVersions.get(state.path) ?? 1);
            return SQLITE_OK;
          case SQLITE_FCNTL_GET_LOCKPROXYFILE:
          case SQLITE_FCNTL_SET_LOCKPROXYFILE:
          case SQLITE_FCNTL_WIN32_AV_RETRY:
          case SQLITE_FCNTL_VFSNAME:
          case SQLITE_FCNTL_PRAGMA:
          case SQLITE_FCNTL_TEMPFILENAME:
          case SQLITE_FCNTL_WIN32_SET_HANDLE:
          case SQLITE_FCNTL_ZIPVFS:
          case SQLITE_FCNTL_RBU:
          case SQLITE_FCNTL_VFS_POINTER:
          case SQLITE_FCNTL_JOURNAL_POINTER:
          case SQLITE_FCNTL_WIN32_GET_HANDLE:
          case SQLITE_FCNTL_PDB:
          case SQLITE_FCNTL_BEGIN_ATOMIC_WRITE:
          case SQLITE_FCNTL_COMMIT_ATOMIC_WRITE:
          case SQLITE_FCNTL_ROLLBACK_ATOMIC_WRITE:
          case SQLITE_FCNTL_SIZE_LIMIT:
          case SQLITE_FCNTL_RESERVE_BYTES:
          case SQLITE_FCNTL_EXTERNAL_READER:
          case SQLITE_FCNTL_CKSM_FILE:
          case SQLITE_FCNTL_NULL_IO:
          case SQLITE_FCNTL_FILESTAT:
            return SQLITE_NOTFOUND;
          default:
            return SQLITE_NOTFOUND;
        }
      },
    );
    const xSectorSize = new FfiCallback(
      {
        parameters: ['pointer'],
        result: 'i32',
      },
      (_pFile: ArrayBuffer) => 4096,
    );
    const xDeviceCharacteristics = new FfiCallback(
      {
        parameters: ['pointer'],
        result: 'i32',
      },
      (pFile: ArrayBuffer) => {
        const state = stateFor(pFile);
        return state?.powersafeOverwrite ? SQLITE_IOCAP_POWERSAFE_OVERWRITE : 0;
      },
    );
    this.#callbacks.push(
      xClose,
      xRead,
      xWrite,
      xTruncate,
      xSync,
      xFileSize,
      xLock,
      xUnlock,
      xCheckReservedLock,
      xFileControl,
      xSectorSize,
      xDeviceCharacteristics,
    );
    _writeFnPtr(buf, 8, xClose);
    _writeFnPtr(buf, 16, xRead);
    _writeFnPtr(buf, 24, xWrite);
    _writeFnPtr(buf, 32, xTruncate);
    _writeFnPtr(buf, 40, xSync);
    _writeFnPtr(buf, 48, xFileSize);
    _writeFnPtr(buf, 56, xLock);
    _writeFnPtr(buf, 64, xUnlock);
    _writeFnPtr(buf, 72, xCheckReservedLock);
    _writeFnPtr(buf, 80, xFileControl);
    _writeFnPtr(buf, 88, xSectorSize);
    _writeFnPtr(buf, 96, xDeviceCharacteristics);
    // v2/v3 shm/fetch methods at [104..151]: leave zero
  }
  // ---------------------------------------------------------------------------
  // sqlite3_vfs
  // ---------------------------------------------------------------------------
  /**
   * Construct the `sqlite3_vfs` struct.
   *
   * Fills in the version/`szOsFile`/`mxPathname` header, points `zName` at
   * `#nameBuf`, and allocates the VFS-level callbacks (`xOpen`, `xDelete`,
   * `xAccess`, `xFullPathname`, `xRandomness`, `xSleep`, `xCurrentTime`,
   * `xGetLastError`, `xCurrentTimeInt64`) into `#vfsBuf`. `xOpen` binds each new
   * `sqlite3_file` to the shared `#ioMethodsBuf` and registers a `#handles`
   * entry. Called once from the constructor, after `#buildIoMethods`.
   *
   * @internal
   */
  #buildVfs(): void {
    const buf = this.#vfsBuf;
    const fs = this.#fs;
    const ioM = this.#ioMethodsBuf;
    const handles = this.#handles;
    const dataVersions = this.#dataVersions;
    _dv(buf).setInt32(0, 3, true);
    _dv(buf).setInt32(4, SZ_OS_FILE, true);
    _dv(buf).setInt32(8, MX_PATHNAME, true);
    // pNext = null (offset 16)
    _writeBufAddr(buf, 24, this.#nameBuf);
    // pAppData = null (offset 32)
    // Pre-compute the io_methods address once.
    const ioMAddr = Pointer.addr(new Uint8Array(ioM)) as bigint;
    let nextId = 1;
    const temporaryFs = this.#temporaryFs;
    const xOpen = new FfiCallback(
      {
        parameters: ['pointer', 'pointer', 'pointer', 'i32', 'pointer'],
        result: 'i32',
      },
      (
        _pVfs: ArrayBuffer,
        zName: ArrayBuffer | null,
        pFile: ArrayBuffer,
        flags: number,
        pOutFlags: ArrayBuffer | null,
      ) => {
        // xOpen must initialize pMethods even on failure. A null name means
        // a real temporary file, not a successful no-op (SQLite may spill a
        // statement journal here during a large transaction).
        Pointer.writePointer(pFile, 0, null);
        const id = nextId++;
        const provider = zName ? fs : temporaryFs;
        const path = zName ? readCStr(zName) : `/sqlite-temp-${id}`;
        if (!path) return SQLITE_IOERR;
        const mode = _openMode(flags);
        try {
          const openSync = (provider as SyncFileSystem).openSync;
          const unlinkSync = (provider as SyncFileSystem).unlinkSync;
          const deleteOnClose = (flags & 8) !== 0; // SQLITE_OPEN_DELETEONCLOSE
          if (typeof openSync !== 'function') return SQLITE_IOERR;
          if (deleteOnClose && typeof unlinkSync !== 'function') return SQLITE_IOERR;
          const handle = openSync.call(provider, path, mode);
          if (!dataVersions.has(path)) dataVersions.set(path, 1);
          handles.set(id, {
            handle,
            directFile: File._isDirectFile(handle),
            removeOnClose: deleteOnClose
              ? () => {
                  unlinkSync!.call(provider, path);
                  dataVersions.delete(path);
                }
              : undefined,
            path,
            lockLevel: SQLITE_LOCK_NONE,
            chunkSize: 0,
            persistWal: 0,
            powersafeOverwrite: 1,
            lockTimeout: 0,
            lastErrno: 0,
          });
          // pFile[0]: pMethods — write address of io_methods struct
          Pointer.writeU64(pFile, 0, ioMAddr);
          // pFile[8]: fileId
          Pointer.writeU64(pFile, 8, BigInt(id));
          if (pOutFlags) Pointer.writeI32(pOutFlags, 0, flags);
          return SQLITE_OK;
        } catch {
          // The unix VFS reports every failed open(2) as SQLITE_CANTOPEN, which
          // SQLite surfaces as "unable to open database file" rather than as a
          // disk I/O error.
          return SQLITE_CANTOPEN;
        }
      },
    );
    const xDelete = new FfiCallback(
      {
        parameters: ['pointer', 'pointer', 'i32'],
        result: 'i32',
      },
      (_pVfs: ArrayBuffer, zName: ArrayBuffer, _syncDir: number) => {
        try {
          const unlinkSync = (fs as SyncFileSystem).unlinkSync;
          if (typeof unlinkSync !== 'function') return SQLITE_IOERR;
          unlinkSync.call(fs, readCStr(zName));
          return SQLITE_OK;
        } catch (err) {
          // Match the unix VFS so the extended code says whether the file was
          // already gone, for example a journal removed by another process.
          return (err as { code?: unknown } | null)?.code === 'ENOENT'
            ? SQLITE_IOERR_DELETE_NOENT
            : SQLITE_IOERR_DELETE;
        }
      },
    );
    const xAccess = new FfiCallback(
      {
        parameters: ['pointer', 'pointer', 'i32', 'pointer'],
        result: 'i32',
      },
      (_pVfs: ArrayBuffer, zName: ArrayBuffer, _flags: number, pResOut: ArrayBuffer) => {
        let exists = 0;
        try {
          const statSync = (fs as SyncFileSystem).statSync;
          if (typeof statSync === 'function') {
            statSync.call(fs, readCStr(zName));
            exists = 1;
          }
        } catch {}
        Pointer.writeI32(pResOut, 0, exists);
        return SQLITE_OK;
      },
    );
    const xFullPathname = new FfiCallback(
      {
        parameters: ['pointer', 'pointer', 'i32', 'pointer'],
        result: 'i32',
      },
      (_pVfs: ArrayBuffer, zName: ArrayBuffer, nOut: number, zOut: ArrayBuffer | null) => {
        if (nOut <= 0 || zOut === null) return SQLITE_CANTOPEN;
        const enc = new TextEncoder().encode(readCStr(zName));
        const maxBytes = Math.min(nOut, MX_PATHNAME) - 1;
        if (enc.length > maxBytes) {
          const limit = Math.max(0, maxBytes);
          for (let i = 0; i < limit; i++) Pointer.writeU8(zOut, i, enc[i]!);
          Pointer.writeU8(zOut, limit, 0);
          return SQLITE_CANTOPEN;
        }
        for (let i = 0; i < enc.length; i++) Pointer.writeU8(zOut, i, enc[i]!);
        Pointer.writeU8(zOut, enc.length, 0);
        return SQLITE_OK;
      },
    );
    const xRandomness = new FfiCallback(
      {
        parameters: ['pointer', 'i32', 'pointer'],
        result: 'i32',
      },
      (_pVfs: ArrayBuffer, nByte: number, zOut: ArrayBuffer | null) => {
        if (nByte <= 0 || zOut === null) return 0;
        const bytes = new Uint8Array(nByte);
        crypto.getRandomValues(bytes);
        Pointer.copyTo(zOut, bytes);
        return nByte;
      },
    );
    const xSleep = new FfiCallback(
      {
        parameters: ['pointer', 'i32'],
        result: 'i32',
      },
      (_pVfs: ArrayBuffer, _micros: number) => 0,
    );
    const xCurrentTime = new FfiCallback(
      {
        parameters: ['pointer', 'pointer'],
        result: 'i32',
      },
      (_pVfs: ArrayBuffer, pTimeOut: ArrayBuffer) => {
        // Julian Day Number as f64
        Pointer.writeF64(pTimeOut, 0, Date.now() / 864e5 + 2440587.5);
        return SQLITE_OK;
      },
    );
    const xGetLastError = new FfiCallback(
      {
        parameters: ['pointer', 'i32', 'pointer'],
        result: 'i32',
      },
      (_pVfs: ArrayBuffer, _n: number, _zBuf: ArrayBuffer) => 0,
    );
    const xCurrentTimeInt64 = new FfiCallback(
      {
        parameters: ['pointer', 'pointer'],
        result: 'i32',
      },
      (_pVfs: ArrayBuffer, pTimeOut: ArrayBuffer) => {
        // Milliseconds since Julian epoch (2440587.5 days before Unix epoch)
        Pointer.writeI64(pTimeOut, 0, BigInt(Date.now()) + 210866803200000n);
        return SQLITE_OK;
      },
    );
    this.#callbacks.push(
      xOpen,
      xDelete,
      xAccess,
      xFullPathname,
      xRandomness,
      xSleep,
      xCurrentTime,
      xGetLastError,
      xCurrentTimeInt64,
    );
    _writeFnPtr(buf, 40, xOpen);
    _writeFnPtr(buf, 48, xDelete);
    _writeFnPtr(buf, 56, xAccess);
    _writeFnPtr(buf, 64, xFullPathname);
    const nativeVfs = requireSqlite().symbols.sqlite3_vfs_find(null) as ArrayBuffer | null;
    if (nativeVfs) {
      for (const offset of [72, 80, 88, 96]) {
        const pointer = Pointer.readPointer(nativeVfs, offset);
        _dv(buf).setBigUint64(
          offset,
          pointer === null ? 0n : new DataView(pointer).getBigUint64(0, true),
          true,
        );
      }
    }
    _writeFnPtr(buf, 104, xRandomness);
    _writeFnPtr(buf, 112, xSleep);
    _writeFnPtr(buf, 120, xCurrentTime);
    _writeFnPtr(buf, 128, xGetLastError);
    _writeFnPtr(buf, 136, xCurrentTimeInt64);
    // v3 methods at [144..167]: leave zero
  }
  // ---------------------------------------------------------------------------
  // Registration
  // ---------------------------------------------------------------------------
  /**
   * Register this VFS with sqlite via `sqlite3_vfs_register`.
   *
   * Call before opening databases that should use it. With `makeDflt` false
   * (the default) the VFS is available by name — pass `name`/`nameCstrPointer`
   * as the `zVfs` argument to `sqlite3_open_v2`; with `makeDflt` true it also
   * becomes the default VFS for opens that request none.
   *
   * Throws if sqlite is not available (`requireSqlite`) or if registration
   * returns a non-`SQLITE_OK` result.
   *
   * ```ts no_run
   * import { FinoVFS } from 'internal:database/sqlite/vfs';
   * import { DiskFileSystem } from 'fino:file';
   *
   * const vfs = new FinoVFS(new DiskFileSystem());
   * vfs.register(false);
   * // sqlite3_open_v2(path, ppDb, flags, vfs.nameCstrPointer)
   * ```
   */
  register(makeDflt = false): void {
    if (this.#callbacks.length === 0) {
      throw new Error('FinoVFS has already been unregistered');
    }
    const sq = requireSqlite();
    const ptr = Pointer.of(new Uint8Array(this.#vfsBuf));
    const rc = sq.symbols.sqlite3_vfs_register(ptr, makeDflt ? 1 : 0) as number;
    if (rc !== SQLITE_OK) throw new Error(`sqlite3_vfs_register failed: ${rc}`);
    // Bind sqlite3_vfs_unregister to Realm teardown and pin the backing buffers
    // so an exiting or force-terminated Realm unlinks itself from SQLite's
    // global vfsList before #vfsBuf, #nameBuf, or any FfiCallback is released.
    if (this.#registration === null) {
      this.#registration = new FfiResource(ptr, sq.pointers.sqlite3_vfs_unregister, [
        this.#vfsBuf,
        this.#nameBuf,
        this.#ioMethodsBuf,
      ]);
    }
    REGISTERED_VFS.add(this);
  }
  /**
   * Unregister this VFS from sqlite and free all callbacks.
   *
   * Removes the struct from sqlite's registry, then `close()`s every
   * `FfiCallback` and clears the list. Close all sqlite databases that were
   * opened against this VFS first — sqlite must not invoke a callback after it is
   * freed. The instance is single-use once unregistered: its callbacks are gone,
   * so a fresh `FinoVFS` is required to register again.
   *
   * ```ts no_run
   * vfs.unregister();
   * ```
   */
  unregister(): void {
    if (this.#registration !== null) {
      this.#registration.close();
      this.#registration = null;
    }
    for (const cb of this.#callbacks) cb.close();
    this.#callbacks.length = 0;
    REGISTERED_VFS.delete(this);
  }
  /**
   * The registered VFS name, for use as the `zVfs` argument to `sqlite3_open_v2`.
   *
   * This is a JS string; the bindings that take a raw C pointer should use
   * `nameCstrPointer` instead.
   *
   * ```ts no_run
   * const name = vfs.name;
   * ```
   */
  get name(): string {
    return this.#name;
  }
  /**
   * A Fino pointer to the null-terminated VFS name C-string.
   *
   * The returned 8-byte `ArrayBuffer` holds the native address of the name bytes,
   * not the bytes themselves, so it can be passed straight to FFI symbols that
   * expect a `const char *zVfs` (such as `sqlite3_open_v2`). Valid only while this
   * instance is alive, since it points into `#nameBuf`.
   *
   * ```ts no_run
   * const namePtr = vfs.nameCstrPointer;
   * // sqlite3_open_v2(pathPtr, ppDb, flags, namePtr)
   * ```
   */
  get nameCstrPointer(): ArrayBuffer {
    return Pointer.of(this.#nameBuf);
  }
}
