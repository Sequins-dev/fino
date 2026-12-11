#!/bin/sh
set -eu

# The crates.io package excludes ICU's generated data blob to stay within its
# size limit, but Intl-enabled V8 source builds embed it in the static library.
# Restore the exact blob from the ICU revision pinned by v8 152.2.0 before
# Ninja resolves its input graph.
icu_data="${CARGO_MANIFEST_DIR:-}/third_party/icu/common/icudtl.dat"
if [ ! -f "$icu_data" ]; then
  python3 - "$icu_data" <<'PY'
import base64
import hashlib
import os
import sys
import urllib.request

path = sys.argv[1]
revision = "d578f2e8b7bd5938e21cfb6bf15c079e0aa5b738"
expected = "9f48c7f9c7c94d516a14870707e910ab94d75ae640ff6842c4af53276cd26ebe"
url = (
    "https://chromium.googlesource.com/chromium/deps/icu.git/+/"
    f"{revision}/common/icudtl.dat?format=TEXT"
)

with urllib.request.urlopen(url) as response:
    data = base64.b64decode(response.read())
actual = hashlib.sha256(data).hexdigest()
if actual != expected:
    raise SystemExit(f"unexpected ICU data checksum: {actual}")

os.makedirs(os.path.dirname(path), exist_ok=True)
temporary = f"{path}.fino-{os.getpid()}"
with open(temporary, "wb") as output:
    output.write(data)
os.replace(temporary, path)
PY
fi

# Match rusty_v8 build.rs::build_dir instead of assuming Cargo's OUT_DIR
# depth relative to the profile directory (which differs across Cargo versions).
profile_dir="$(dirname "$(dirname "$(dirname "$OUT_DIR")")")"
real_ninja="$profile_dir/ninja_gn_binaries/ninja/ninja"

build_dir=""
is_ninja_tool=0
previous=""
for argument in "$@"; do
  if [ "$previous" = "-C" ]; then
    build_dir="$argument"
    previous=""
    continue
  fi
  case "$argument" in
    -C )
      previous="-C"
      continue
      ;;
    -C* )
      build_dir="${argument#-C}"
      ;;
    -t | -t* )
      is_ninja_tool=1
      ;;
  esac
  previous="$argument"
done

# Chromium's bundled ld64.lld cannot link against the Xcode 27 SDK's system
# libraries. Chromium supports Apple's linker for native Apple Silicon builds,
# so select it after rusty_v8 generates args.gn and before Ninja regenerates
# the build graph. Keep other hosts on Chromium's default linker.
if [ "$(uname -s)" = "Darwin" ]; then
  args_file="$build_dir/args.gn"
  if [ -n "$build_dir" ] && [ -f "$args_file" ] && \
      ! grep -q '^use_lld = false$' "$args_file"; then
    printf '\nuse_lld = false\n' >> "$args_file"
  fi
fi

# Local shared V8 archive cache (automatic fallback for plain `cargo build`).
# Skipped when explicitly disabled, running in CI, or running Ninja query tools
# such as `-t graph` / `-t deps`.
use_cache=1
if [ "${FINO_V8_CACHE:-1}" = "0" ] \
    || [ "${CI:-}" = "true" ] \
    || [ "${GITHUB_ACTIONS:-}" = "true" ] \
    || [ "$is_ninja_tool" -eq 1 ] \
    || [ -z "$build_dir" ]; then
  use_cache=0
fi

if [ "$use_cache" -eq 1 ]; then
  script_dir="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
  cache_helper="$script_dir/v8-cache.sh"
  if [ -x "$cache_helper" ]; then
    profile="${PROFILE:-}"
    if [ -z "$profile" ]; then
      case "${OUT_DIR:-}" in
        */release/* | */release ) profile="release" ;;
        * ) profile="debug" ;;
      esac
    fi

    cache_dir=""
    if [ "$profile" = "release" ]; then
      cache_dir="$("$cache_helper" dir --release 2>/dev/null || true)"
    elif [ "$profile" = "debug" ]; then
      cache_dir="$("$cache_helper" dir 2>/dev/null || true)"
    else
      cache_dir="$("$cache_helper" dir --profile "$profile" 2>/dev/null || true)"
    fi

    if [ -n "$cache_dir" ]; then
      exec python3 -c '
import fcntl
import os
import shutil
import subprocess
import sys
import time


def is_nonempty_file(path: str) -> bool:
    try:
        return os.path.isfile(path) and os.path.getsize(path) > 0
    except OSError:
        return False


def atomic_copy_file(src: str, dst: str) -> None:
    parent = os.path.dirname(dst)
    os.makedirs(parent, exist_ok=True)
    tmp = f"{dst}.tmp.{os.getpid()}.{time.time_ns()}"
    try:
        copied = False
        if sys.platform == "darwin":
            res = subprocess.run(
                ["cp", "-c", src, tmp],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            copied = res.returncode == 0
        elif sys.platform.startswith("linux"):
            res = subprocess.run(
                ["cp", "--reflink=auto", src, tmp],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            copied = res.returncode == 0
        if not copied:
            shutil.copyfile(src, tmp)
        os.replace(tmp, dst)
    except BaseException:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass
        raise


def ensure_clang_resource_link(profile_dir: str) -> None:
    manifest_dir = os.environ.get("CARGO_MANIFEST_DIR", "")
    if not manifest_dir or not os.path.isdir(manifest_dir):
        return

    candidates = []
    libclang_path = os.environ.get("LIBCLANG_PATH", "")
    if libclang_path:
        candidates.append(os.path.join(os.path.dirname(libclang_path), "bin", "clang"))
        if os.path.isfile(libclang_path):
            candidates.append(
                os.path.join(os.path.dirname(os.path.dirname(libclang_path)), "bin", "clang")
            )
    clang_base = os.environ.get("CLANG_BASE_PATH", "")
    if clang_base:
        candidates.append(os.path.join(clang_base, "bin", "clang"))
    if profile_dir:
        candidates.append(os.path.join(profile_dir, "clang", "bin", "clang"))
    system_clang = shutil.which("clang")
    if system_clang:
        candidates.append(system_clang)

    bindgen_clang = None
    for cand in candidates:
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            bindgen_clang = cand
            break
    if not bindgen_clang:
        return

    res = subprocess.run(
        [bindgen_clang, "-print-resource-dir"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    if res.returncode != 0:
        return
    resource_dir = res.stdout.strip()
    if not resource_dir:
        return

    resource_link = os.path.join(manifest_dir, "fino-clang-resource")
    current = None
    try:
        current = os.readlink(resource_link)
    except OSError:
        current = None
    if current != resource_dir:
        tmp_link = f"{resource_link}.{os.getpid()}.{time.time_ns()}"
        try:
            os.symlink(resource_dir, tmp_link)
            os.replace(tmp_link, resource_link)
        except BaseException:
            try:
                if os.path.lexists(tmp_link):
                    os.unlink(tmp_link)
            except OSError:
                pass
            raise


def run_real_ninja(real_ninja: str, ninja_args) -> int:
    if not (os.path.isfile(real_ninja) and os.access(real_ninja, os.X_OK)):
        sys.stderr.write(f"could not locate rusty_v8\x27s Ninja binary at {real_ninja}\n")
        return 1
    return subprocess.run([real_ninja, *ninja_args]).returncode


def main() -> None:
    cache_dir, build_dir, profile_dir, real_ninja, *ninja_args = sys.argv[1:]
    cached_archive = os.path.join(cache_dir, "librusty_v8.a")
    target_archive = os.path.join(build_dir, "obj", "librusty_v8.a")
    lock_path = f"{cache_dir}.lock"

    try:
        os.makedirs(os.path.dirname(lock_path), exist_ok=True)
        lock_fh = open(lock_path, "a+", encoding="utf-8")
    except OSError as err:
        sys.stderr.write(f"v8-ninja-wrapper: cache unavailable ({err}); running ninja directly\n")
        sys.exit(run_real_ninja(real_ninja, ninja_args))

    try:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        if is_nonempty_file(cached_archive):
            atomic_copy_file(cached_archive, target_archive)
            ensure_clang_resource_link(profile_dir)
            sys.exit(0)

        rc = run_real_ninja(real_ninja, ninja_args)
        if rc != 0:
            sys.exit(rc)

        if is_nonempty_file(target_archive):
            try:
                os.makedirs(cache_dir, exist_ok=True)
                atomic_copy_file(target_archive, cached_archive)
            except OSError as err:
                sys.stderr.write(f"v8-ninja-wrapper: failed to populate V8 cache ({err})\n")
        sys.exit(0)
    finally:
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
        finally:
            lock_fh.close()


main()
' "$cache_dir" "$build_dir" "$profile_dir" "$real_ninja" "$@"
    fi
  fi
fi

if [ ! -x "$real_ninja" ]; then
  echo "could not locate rusty_v8's Ninja binary at $real_ninja" >&2
  exit 1
fi

exec "$real_ninja" "$@"
