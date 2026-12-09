/**
 * internal:file/confined — file operations beneath a directory that never
 * follow links.
 *
 * A `ConfinedDirectory` holds an open descriptor for a trusted root directory
 * and resolves every relative path one component at a time from that
 * descriptor with [openat(2)](https://man7.org/linux/man-pages/man2/openat.2.html)
 * and `O_NOFOLLOW`. A symbolic link anywhere below the root, whether it
 * existed before the call or was swapped in during it, can therefore never
 * redirect an operation outside the root. Only the root path itself is
 * resolved normally: callers choose and trust it.
 *
 * Relative paths must be slash-separated and must not be absolute or contain
 * `..` or NUL bytes; empty and `.` components are ignored. Intermediate
 * symbolic links and non-directories are errors. `writeFile()` and
 * `ensureDirectory()` create missing parents and replace a symbolic link in
 * the final component of a written file with a new regular file. The other
 * operations act on existing parents only and report a final symbolic link
 * where they would follow it as `ELOOP`; `lstat`, `readlink`, `unlink`,
 * `rename`, and `symlink` act on the link itself. Hard links are ordinary
 * directory entries and are followed like any file.
 *
 * ```ts no_run
 * import { ConfinedDirectory } from 'internal:file/confined';
 *
 * const root = ConfinedDirectory.open('/tmp/unpacked');
 * try {
 *   root.ensureDirectory('docs/api');
 *   await root.writeFile('docs/api/index.html', new TextEncoder().encode('<p>hi</p>'));
 * } finally {
 *   root.close();
 * }
 * ```
 *
 * @internal
 */
import {
  cstr,
  isDarwin,
  lastErrno,
  lib,
  throwErrno,
  throwErrnoCode,
  O_CLOEXEC,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_NOFOLLOW,
  O_NONBLOCK,
  O_RDONLY,
  O_TRUNC,
  O_WRONLY,
  AT_REMOVEDIR,
  AT_SYMLINK_NOFOLLOW,
  modeToFlags,
  readDirents,
} from './bindings.ts';
import { File } from './handle.ts';
import { Stat } from './stat.ts';

const ENOENT = 2;
const EISDIR = 21;
const EEXIST = 17;
const ENOTDIR = 20;
const EINVAL = 22;
const ELOOP = isDarwin ? 62 : 40;

/** Directories are created with the same requested mode as `mkdir()`. */
const DIRECTORY_MODE = 0o777;
/** Matches `DiskFileSystem.writeFile()`, which sets new files to 0644. */
const FILE_MODE = 0o644;
const DIRECTORY_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
const WRITE_FLAGS = O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK;

function components(relative: string): string[] {
  const text = String(relative);
  if (text.startsWith('/')) throw new Error(`Confined path '${text}' must be relative`);
  const parts: string[] = [];
  for (const part of text.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new Error(`Confined path '${text}' must not contain '..'`);
    if (part.includes('\0')) throw new Error(`Confined path '${text}' contains a NUL byte`);
    parts.push(part);
  }
  return parts;
}

/**
 * An open root directory that confines relative directory creation and file
 * writes beneath it.
 *
 * @internal
 */
export class ConfinedDirectory {
  #fd: number;
  #path: string;

  private constructor(fd: number, path: string) {
    this.#fd = fd;
    this.#path = path;
  }

  /**
   * Open an existing directory as the confinement root.
   *
   * The root path is resolved normally, including symbolic links; everything
   * beneath it is resolved without following links.
   */
  static open(path: string): ConfinedDirectory {
    const fd = lib.symbols.open(cstr(path), O_RDONLY | O_DIRECTORY | O_CLOEXEC, 0) as number;
    if (fd < 0) throwErrno('open', path);
    return new ConfinedDirectory(fd, path);
  }

  /**
   * Open the existing absolute directory `path` without following a link at
   * any component, so a root replaced by a link fails (`ELOOP`, or
   * `ENOTDIR` on Darwin) instead of being followed.
   */
  static openExact(path: string): ConfinedDirectory {
    let fd = lib.symbols.open(cstr('/'), DIRECTORY_FLAGS, 0) as number;
    if (fd < 0) throwErrno('open', '/');
    for (const part of path.split('/').filter((piece) => piece !== '')) {
      const next = lib.symbols.openat(fd, cstr(part), DIRECTORY_FLAGS, 0) as number;
      const errno = lastErrno();
      lib.symbols.close(fd);
      if (next < 0) throwErrnoCode('openat', path, errno);
      fd = next;
    }
    return new ConfinedDirectory(fd, path);
  }

  /** Device and inode of the root directory, to detect a replaced root. */
  identity(): { dev: number; ino: number } {
    this.#assertOpen();
    const stat = this.#fstat(this.#fd, '.');
    return { dev: stat.dev, ino: stat.ino };
  }

  /** Create each missing directory along `relative`, refusing symbolic links. */
  ensureDirectory(relative: string): void {
    const parts = components(relative);
    if (parts.length === 0) return;
    lib.symbols.close(this.#openDirectory(parts));
  }

  /**
   * Create or truncate the regular file at `relative` and write `data` to it.
   *
   * Missing parent directories are created. A symbolic link at the final
   * component is removed and replaced instead of followed.
   */
  async writeFile(relative: string, data: Uint8Array): Promise<void> {
    this.#assertOpen();
    const parts = components(relative);
    const leaf = parts.pop();
    if (leaf === undefined) throw new Error(`Confined path '${relative}' names no file`);
    const parent = parts.length === 0 ? this.#fd : this.#openDirectory(parts);
    let fd: number;
    try {
      fd = this.#openFile(parent, leaf, relative);
    } finally {
      if (parent !== this.#fd) lib.symbols.close(parent);
    }
    const file = new File(fd, this, `${this.#path}/${relative}`, 'w');
    try {
      lib.symbols.fchmod(fd, FILE_MODE);
      const writer = file.writer();
      await writer.write(data);
      await writer.close();
    } finally {
      await file.close();
    }
  }

  /**
   * Open the existing file, or create the file for a creating `mode`, at
   * `relative` with `fino:file` mode semantics. Refuses directories,
   * non-regular files, and a final symbolic link (`ELOOP`). `owner` is
   * recorded on the returned handle as its filesystem.
   */
  open(relative: string, mode: string, owner: object): File {
    const flags = modeToFlags(mode);
    const { parent, leaf } = this.#parent(relative);
    if (leaf === undefined) {
      if (parent !== this.#fd) lib.symbols.close(parent);
      throwErrnoCode('open', this.#display(relative), EISDIR);
    }
    let fd: number;
    try {
      fd = lib.symbols.openat(
        parent,
        cstr(leaf),
        flags | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK,
        FILE_MODE,
      ) as number;
      if (fd < 0) throwErrno('openat', this.#display(relative));
    } finally {
      if (parent !== this.#fd) lib.symbols.close(parent);
    }
    const stat = this.#fstat(fd, relative);
    if (!stat.isFile()) {
      lib.symbols.close(fd);
      if (stat.isDirectory()) throwErrnoCode('open', this.#display(relative), EISDIR);
      throw new Error(`Confined path '${relative}' under '${this.#path}' is not a regular file`);
    }
    if (flags & O_CREAT) lib.symbols.fchmod(fd, FILE_MODE);
    return new File(fd, owner, `${this.#path}/${relative}`, mode);
  }

  /** Stat `relative` itself. A symbolic link is described, not followed. */
  lstat(relative: string): Stat {
    const { parent, leaf } = this.#parent(relative);
    if (leaf === undefined) return this.#fstat(parent, relative);
    try {
      const statBuf = new ArrayBuffer(256);
      if ((lib.symbols.fstatat(parent, cstr(leaf), statBuf, AT_SYMLINK_NOFOLLOW) as number) !== 0) {
        throwErrno('fstatat', this.#display(relative));
      }
      return Stat.parse(statBuf);
    } finally {
      if (parent !== this.#fd) lib.symbols.close(parent);
    }
  }

  /** Stat `relative`, refusing a final symbolic link with `ELOOP`. */
  stat(relative: string): Stat {
    const stat = this.lstat(relative);
    if (stat.isSymlink()) throwErrnoCode('stat', this.#display(relative), ELOOP);
    return stat;
  }

  /** Read the target text of the symbolic link at `relative`. */
  readlink(relative: string): string {
    const { parent, leaf } = this.#parent(relative);
    try {
      if (leaf === undefined) throwErrnoCode('readlink', this.#display(relative), EINVAL);
      const buffer = new Uint8Array(4096);
      const length = Number(lib.symbols.readlinkat(parent, cstr(leaf), buffer, buffer.length));
      if (length < 0) throwErrno('readlinkat', this.#display(relative));
      return new TextDecoder().decode(buffer.subarray(0, length));
    } finally {
      if (parent !== this.#fd) lib.symbols.close(parent);
    }
  }

  /** List the directory at `relative` (the root itself when empty). */
  list(relative: string): Array<{ name: string; dtype: number }> {
    const parts = components(relative);
    const fd = parts.length === 0 ? this.#dupRoot() : this.#openDirectory(parts, false);
    const dirPtr = lib.symbols.fdopendir(fd);
    if (dirPtr === null) {
      const errno = lastErrno();
      lib.symbols.close(fd);
      throwErrnoCode('fdopendir', this.#display(relative), errno);
    }
    try {
      return readDirents(dirPtr);
    } finally {
      lib.symbols.closedir(dirPtr);
    }
  }

  /** Create one directory at `relative`; its parent must exist. */
  mkdir(relative: string, mode: number): void {
    this.#leafCall(relative, 'mkdirat', (parent, leaf) => lib.symbols.mkdirat(parent, leaf, mode));
  }

  /** Remove the empty directory at `relative`. */
  rmdir(relative: string): void {
    this.#leafCall(relative, 'unlinkat', (parent, leaf) =>
      lib.symbols.unlinkat(parent, leaf, AT_REMOVEDIR),
    );
  }

  /** Remove the file or link at `relative`, never its target. */
  unlink(relative: string): void {
    this.#leafCall(relative, 'unlinkat', (parent, leaf) => lib.symbols.unlinkat(parent, leaf, 0));
  }

  /** Create a symbolic link at `relative` whose stored text is `target`. */
  symlink(target: string, relative: string): void {
    if (target.includes('\0')) throw new Error('Symbolic link target contains a NUL byte');
    this.#leafCall(relative, 'symlinkat', (parent, leaf) =>
      lib.symbols.symlinkat(cstr(target), parent, leaf),
    );
  }

  /**
   * Rename `relative` to `targetRelative` beneath `target` (this directory
   * or another open `ConfinedDirectory`). Neither end follows a final link.
   */
  rename(relative: string, target: ConfinedDirectory, targetRelative: string): void {
    target.#assertOpen();
    const from = this.#parent(relative);
    try {
      if (from.leaf === undefined) throwErrnoCode('rename', this.#display(relative), EINVAL);
      const to = target.#parent(targetRelative);
      try {
        if (to.leaf === undefined) {
          throwErrnoCode('rename', target.#display(targetRelative), EINVAL);
        }
        const rc = lib.symbols.renameat(
          from.parent,
          cstr(from.leaf),
          to.parent,
          cstr(to.leaf),
        ) as number;
        if (rc !== 0) throwErrno('renameat', this.#display(relative));
      } finally {
        if (to.parent !== target.#fd) lib.symbols.close(to.parent);
      }
    } finally {
      if (from.parent !== this.#fd) lib.symbols.close(from.parent);
    }
  }

  /** Release the root descriptor. Idempotent. */
  close(): void {
    if (this.#fd < 0) return;
    lib.symbols.close(this.#fd);
    this.#fd = -1;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #assertOpen(): void {
    if (this.#fd < 0) throw new Error(`Confined directory '${this.#path}' is closed`);
  }

  /**
   * Resolve `relative` to its existing parent directory and final name.
   * `parent` is the root descriptor or an owned one the caller closes; `leaf`
   * is undefined when `relative` names the root itself.
   */
  #parent(relative: string): { parent: number; leaf: string | undefined } {
    this.#assertOpen();
    const parts = components(relative);
    const leaf = parts.pop();
    return { parent: parts.length === 0 ? this.#fd : this.#openDirectory(parts, false), leaf };
  }

  #leafCall(
    relative: string,
    syscall: string,
    call: (parent: number, leaf: ArrayBufferView) => unknown,
  ): void {
    const { parent, leaf } = this.#parent(relative);
    try {
      if (leaf === undefined) throwErrnoCode(syscall, this.#display(relative), EINVAL);
      if ((call(parent, cstr(leaf)) as number) !== 0) throwErrno(syscall, this.#display(relative));
    } finally {
      if (parent !== this.#fd) lib.symbols.close(parent);
    }
  }

  #fstat(fd: number, relative: string): Stat {
    const statBuf = new ArrayBuffer(256);
    if ((lib.symbols.fstat(fd, statBuf) as number) !== 0) {
      const errno = lastErrno();
      if (fd !== this.#fd) lib.symbols.close(fd);
      throwErrnoCode('fstat', this.#display(relative), errno);
    }
    return Stat.parse(statBuf);
  }

  /** A second descriptor for the root, for calls that take ownership of one. */
  #dupRoot(): number {
    this.#assertOpen();
    const fd = lib.symbols.openat(this.#fd, cstr('.'), DIRECTORY_FLAGS, 0) as number;
    if (fd < 0) throwErrno('openat', this.#path);
    return fd;
  }

  /**
   * Walk `parts` from the root, creating missing directories when `create`;
   * returns an owned fd.
   */
  #openDirectory(parts: string[], create = true): number {
    this.#assertOpen();
    let current = this.#fd;
    let walked = '';
    try {
      for (const part of parts) {
        walked = walked === '' ? part : `${walked}/${part}`;
        const next = this.#openChildDirectory(current, part, walked, create);
        if (current !== this.#fd) lib.symbols.close(current);
        current = next;
      }
      return current;
    } catch (error) {
      if (current !== this.#fd) lib.symbols.close(current);
      throw error;
    }
  }

  #openChildDirectory(parent: number, name: string, walked: string, create: boolean): number {
    const encoded = cstr(name);
    for (let attempt = 0; attempt < 2; attempt++) {
      const fd = lib.symbols.openat(parent, encoded, DIRECTORY_FLAGS, 0) as number;
      if (fd >= 0) return fd;
      const errno = lastErrno();
      if (!create) throwErrnoCode('openat', this.#display(walked), errno);
      if (errno === ELOOP || errno === ENOTDIR) {
        throw new Error(
          `Confined path '${walked}' under '${this.#path}' is a symbolic link or not a directory`,
        );
      }
      if (errno !== ENOENT || attempt > 0) throwErrnoCode('openat', this.#display(walked), errno);
      if ((lib.symbols.mkdirat(parent, encoded, DIRECTORY_MODE) as number) !== 0) {
        const mkdirErrno = lastErrno();
        // A concurrent creator won the race; open what it made on the next pass.
        if (mkdirErrno !== EEXIST) throwErrnoCode('mkdirat', this.#display(walked), mkdirErrno);
      }
    }
    throwErrnoCode('openat', this.#display(walked), ENOENT);
  }

  #openFile(parent: number, leaf: string, relative: string): number {
    const encoded = cstr(leaf);
    let fd = lib.symbols.openat(parent, encoded, WRITE_FLAGS | O_TRUNC, FILE_MODE) as number;
    if (fd < 0) {
      const errno = lastErrno();
      if (errno !== ELOOP) throwErrnoCode('openat', this.#display(relative), errno);
      // The final component is a symbolic link. Replace it, and insist on
      // creating the new file so a link raced back in is never followed.
      if ((lib.symbols.unlinkat(parent, encoded, 0) as number) !== 0) {
        throwErrno('unlinkat', this.#display(relative));
      }
      fd = lib.symbols.openat(parent, encoded, WRITE_FLAGS | O_EXCL, FILE_MODE) as number;
      if (fd < 0) throwErrno('openat', this.#display(relative));
    }
    const statBuf = new ArrayBuffer(256);
    if ((lib.symbols.fstat(fd, statBuf) as number) !== 0) {
      const errno = lastErrno();
      lib.symbols.close(fd);
      throwErrnoCode('fstat', this.#display(relative), errno);
    }
    if (!Stat.parse(statBuf).isFile()) {
      lib.symbols.close(fd);
      throw new Error(`Confined path '${relative}' under '${this.#path}' is not a regular file`);
    }
    return fd;
  }

  #display(relative: string): string {
    return `${this.#path}/${relative}`;
  }
}
