#!/bin/sh
set -eu

script_dir="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/.." && pwd)"

exec python3 -c '
import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time


def usage(exit_code: int) -> None:
    msg = (
        "Usage: scripts/v8-cache.sh <subcommand> [options]\n"
        "\n"
        "Subcommands:\n"
        "  key [--release]                 Print deterministic cache key\n"
        "  dir [--release]                 Print cache directory path\n"
        "  status [--release]              Report hit/miss and artifact paths\n"
        "  seed [--release] [gn_out_dir]   Atomically populate cache from gn_out\n"
        "  env [--release]                 Emit shell exports on hit, empty on miss\n"
        "  exec [--release] [--] <cmd...>  Run command with cached V8 env on hit\n"
    )
    stream = sys.stdout if exit_code == 0 else sys.stderr
    stream.write(msg)
    sys.exit(exit_code)


def cache_root() -> str:
    explicit = os.environ.get("FINO_V8_CACHE_DIR", "")
    if explicit:
        return explicit
    xdg = os.environ.get("XDG_CACHE_HOME", "")
    base = xdg if xdg else os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "fino", "rusty-v8")


def read_v8_version(repo_root: str) -> str:
    lock_path = os.path.join(repo_root, "Cargo.lock")
    with open(lock_path, "r", encoding="utf-8") as fh:
        in_v8 = False
        for raw in fh:
            line = raw.strip()
            if line == "[[package]]":
                in_v8 = False
            elif line == "name = \"v8\"":
                in_v8 = True
            elif in_v8 and line.startswith("version = \"") and line.endswith("\""):
                return line[len("version = \""):-1]
    raise SystemExit(f"v8-cache.sh: could not resolve v8 version from {lock_path}")


def read_default_gn_args(config_bytes: bytes) -> str:
    text = config_bytes.decode("utf-8")
    try:
        import tomllib
        data = tomllib.loads(text)
        gn_entry = data.get("env", {}).get("GN_ARGS")
        if isinstance(gn_entry, dict):
            val = gn_entry.get("value", "")
            return val if isinstance(val, str) else ""
        if isinstance(gn_entry, str):
            return gn_entry
        return ""
    except ImportError:
        match = re.search(
            r"^\s*GN_ARGS\s*=\s*(?:\{[^}]*\bvalue\s*=\s*\"([^\"]*)\"|\"([^\"]*)\")",
            text,
            re.MULTILINE,
        )
        if match:
            return match.group(1) if match.group(1) is not None else (match.group(2) or "")
        return ""


def compute_key_inputs(repo_root: str, profile: str):
    uname = os.uname()
    host_os = uname.sysname
    host_arch = uname.machine

    # Cargo sets both HOST and TARGET for build scripts; normalize native builds
    # (TARGET == HOST) to "" so keys match outside-Cargo invocations where TARGET
    # is unset.
    env_target = os.environ.get("TARGET", "")
    env_host = os.environ.get("HOST", "")
    effective_target = "" if (env_target and env_host and env_target == env_host) else env_target

    v8_version = read_v8_version(repo_root)

    tracked_files = [
        ".cargo/config.toml",
        "scripts/v8-compiler-wrapper.sh",
        "scripts/v8-ninja-wrapper.sh",
    ]
    file_hashes = {}
    cargo_config_bytes = b""
    for rel in tracked_files:
        abs_path = os.path.join(repo_root, rel)
        with open(abs_path, "rb") as fh:
            data = fh.read()
        if rel == ".cargo/config.toml":
            cargo_config_bytes = data
        file_hashes[rel] = hashlib.sha256(data).hexdigest()

    # Cargo injects GN_ARGS from .cargo/config.toml into build scripts. Fall back
    # to that same default when GN_ARGS is unset outside Cargo so keys stay
    # identical across both environments while remaining sensitive to overrides.
    default_gn_args = read_default_gn_args(cargo_config_bytes)
    env_gn_args = os.environ.get("GN_ARGS", "")
    effective_gn_args = env_gn_args if env_gn_args else default_gn_args

    inputs = {
        "schema": 1,
        "host_os": host_os,
        "host_arch": host_arch,
        "target": effective_target,
        "profile": profile,
        "v8_version": v8_version,
        "files": file_hashes,
        "env": {
            "GN_ARGS": effective_gn_args,
            "EXTRA_GN_ARGS": os.environ.get("EXTRA_GN_ARGS", ""),
            "V8_FORCE_DEBUG": os.environ.get("V8_FORCE_DEBUG", ""),
            "DISABLE_CLANG": os.environ.get("DISABLE_CLANG", ""),
            "CARGO_ENCODED_RUSTFLAGS": os.environ.get("CARGO_ENCODED_RUSTFLAGS", ""),
        },
    }
    canonical = json.dumps(inputs, sort_keys=True, separators=(",", ":")).encode("utf-8")
    key = hashlib.sha256(canonical).hexdigest()
    return key, inputs


def is_nonempty_file(path: str) -> bool:
    try:
        st = os.stat(path)
        return os.path.isfile(path) and st.st_size > 0
    except OSError:
        return False


def shell_single_quote(value: str) -> str:
    sq = chr(39)
    return sq + value.replace(sq, sq + "\"" + sq + "\"" + sq) + sq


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


def atomic_write_text(dst: str, content: str) -> None:
    parent = os.path.dirname(dst)
    os.makedirs(parent, exist_ok=True)
    tmp = f"{dst}.tmp.{os.getpid()}.{time.time_ns()}"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
        os.replace(tmp, dst)
    except BaseException:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass
        raise


def parse_profile_flags(args):
    profile = "debug"
    rest = []
    idx = 0
    while idx < len(args):
        arg = args[idx]
        if arg == "--":
            rest.extend(args[idx + 1:])
            break
        if arg == "--release":
            profile = "release"
            idx += 1
        elif arg == "--profile":
            if idx + 1 >= len(args):
                raise SystemExit("v8-cache.sh: --profile requires an argument")
            profile = args[idx + 1]
            idx += 2
        elif arg.startswith("--profile="):
            profile = arg.split("=", 1)[1]
            idx += 1
        else:
            rest.extend(args[idx:])
            break
    return profile, rest


def main() -> None:
    if len(sys.argv) < 3:
        usage(2)

    repo_root = sys.argv[1]
    subcommand = sys.argv[2]
    raw_args = sys.argv[3:]

    if subcommand in ("-h", "--help", "help"):
        usage(0)

    profile, rest = parse_profile_flags(raw_args)
    key, inputs = compute_key_inputs(repo_root, profile)
    root = cache_root()
    entry_dir = os.path.join(root, key)
    archive_path = os.path.join(entry_dir, "librusty_v8.a")
    binding_path = os.path.join(entry_dir, "src_binding.rs")
    meta_path = os.path.join(entry_dir, "meta.json")
    disabled = os.environ.get("FINO_V8_CACHE", "1") == "0"

    if subcommand == "key":
        if rest:
            raise SystemExit(f"v8-cache.sh: unexpected arguments for key: {rest}")
        print(key)
        return

    if subcommand == "dir":
        if rest:
            raise SystemExit(f"v8-cache.sh: unexpected arguments for dir: {rest}")
        print(entry_dir)
        return

    if subcommand == "status":
        if rest:
            raise SystemExit(f"v8-cache.sh: unexpected arguments for status: {rest}")
        has_archive = is_nonempty_file(archive_path)
        has_binding = is_nonempty_file(binding_path)
        hit = (not disabled) and has_archive and has_binding
        status_label = "disabled" if disabled else ("hit" if hit else "miss")
        archive_state = "present" if has_archive else "missing"
        binding_state = "present" if has_binding else "missing"
        print(f"status: {status_label}")
        print(f"key: {key}")
        print(f"dir: {entry_dir}")
        print(f"librusty_v8.a: {archive_path} ({archive_state})")
        print(f"src_binding.rs: {binding_path} ({binding_state})")
        return

    if subcommand == "env":
        if rest:
            raise SystemExit(f"v8-cache.sh: unexpected arguments for env: {rest}")
        if (not disabled) and is_nonempty_file(archive_path) and is_nonempty_file(binding_path):
            print("export V8_FROM_SOURCE=0")
            print(f"export RUSTY_V8_ARCHIVE={shell_single_quote(archive_path)}")
            print(f"export RUSTY_V8_SRC_BINDING_PATH={shell_single_quote(binding_path)}")
        return

    if subcommand == "exec":
        if not rest:
            raise SystemExit("v8-cache.sh: exec requires a command")
        if (not disabled) and is_nonempty_file(archive_path) and is_nonempty_file(binding_path):
            os.environ["V8_FROM_SOURCE"] = "0"
            os.environ["RUSTY_V8_ARCHIVE"] = archive_path
            os.environ["RUSTY_V8_SRC_BINDING_PATH"] = binding_path
        os.execvp(rest[0], rest)
        return

    if subcommand == "seed":
        if len(rest) > 1:
            raise SystemExit(f"v8-cache.sh: unexpected arguments for seed: {rest}")
        if len(rest) == 1:
            candidates = [rest[0]]
        else:
            candidates = [
                os.path.join(os.getcwd(), "target", profile, "gn_out"),
                os.path.join(os.getcwd(), "target", profile, "build", "gn_out"),
                os.path.join(repo_root, "target", profile, "gn_out"),
                os.path.join(repo_root, "target", profile, "build", "gn_out"),
            ]

        gn_out = None
        for candidate in candidates:
            cand_archive = os.path.join(candidate, "obj", "librusty_v8.a")
            cand_binding = os.path.join(candidate, "src_binding.rs")
            if is_nonempty_file(cand_archive) and is_nonempty_file(cand_binding):
                gn_out = candidate
                break

        if gn_out is None:
            searched = ", ".join(candidates)
            raise SystemExit(
                f"v8-cache.sh: could not locate obj/librusty_v8.a and src_binding.rs in: {searched}"
            )

        src_archive = os.path.join(gn_out, "obj", "librusty_v8.a")
        src_binding = os.path.join(gn_out, "src_binding.rs")

        os.makedirs(root, exist_ok=True)
        lock_path = f"{entry_dir}.lock"
        with open(lock_path, "a+", encoding="utf-8") as lock_fh:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
            try:
                os.makedirs(entry_dir, exist_ok=True)
                atomic_copy_file(src_archive, archive_path)
                atomic_copy_file(src_binding, binding_path)
                meta = {
                    "schema": 1,
                    "key": key,
                    "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "inputs": inputs,
                    "artifacts": {
                        "librusty_v8.a": {"size": os.path.getsize(archive_path)},
                        "src_binding.rs": {"size": os.path.getsize(binding_path)},
                    },
                }
                atomic_write_text(meta_path, json.dumps(meta, indent=2, sort_keys=True) + "\n")
            finally:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
        print(entry_dir)
        return

    usage(2)


main()
' "$repo_root" "$@"
