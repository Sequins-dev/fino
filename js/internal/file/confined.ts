/**
 * internal:file/confined — write beneath a directory without following links.
 *
 * A `ConfinedDirectory` holds an open descriptor for a trusted root directory
 * and resolves every relative path one component at a time from that
 * descriptor with [openat(2)](https://man7.org/linux/man-pages/man2/openat.2.html)
 * and `O_NOFOLLOW`. A symbolic link anywhere below the root, whether it
 * existed before the call or was swapped in during it, can therefore never
 * redirect a directory creation or file write outside the root. Only the root
 * path itself is resolved normally: callers choose and trust it.
 *
 * Relative paths must be slash-separated and must not be absolute or contain
 * `..`; empty and `.` components are ignored. Intermediate symbolic links and
 * non-directories are errors. A symbolic link in the final component of a
 * written file is replaced by a new regular file, never followed. Other
 * existing non-regular files are rejected.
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
} from './bindings.ts';
import { File } from './handle.ts';
import { Stat } from './stat.ts';

const ENOENT = 2;
const EEXIST = 17;
const ENOTDIR = 20;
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

  /** Walk `parts` from the root, creating directories; returns an owned fd. */
  #openDirectory(parts: string[]): number {
    this.#assertOpen();
    let current = this.#fd;
    let walked = '';
    try {
      for (const part of parts) {
        walked = walked === '' ? part : `${walked}/${part}`;
        const next = this.#openChildDirectory(current, part, walked);
        if (current !== this.#fd) lib.symbols.close(current);
        current = next;
      }
      return current;
    } catch (error) {
      if (current !== this.#fd) lib.symbols.close(current);
      throw error;
    }
  }

  #openChildDirectory(parent: number, name: string, walked: string): number {
    const encoded = cstr(name);
    for (let attempt = 0; attempt < 2; attempt++) {
      const fd = lib.symbols.openat(parent, encoded, DIRECTORY_FLAGS, 0) as number;
      if (fd >= 0) return fd;
      const errno = lastErrno();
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
