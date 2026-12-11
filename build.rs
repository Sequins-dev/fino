use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

use oxc_allocator::Allocator;
use oxc_codegen::{Codegen, CodegenOptions};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use oxc_transformer::{JsxOptions, TransformOptions, Transformer, TypeScriptOptions};

fn main() {
    println!("cargo:rerun-if-env-changed=FINO_VERSION");
    let version = env::var("FINO_VERSION").unwrap_or_else(|_| env!("CARGO_PKG_VERSION").into());
    println!("cargo:rustc-env=FINO_VERSION={version}");

    println!("cargo:rerun-if-changed=src/profiler/binding.cc");
    println!("cargo:rerun-if-changed=src/v8_isolate_group/binding.cc");
    println!("cargo:rerun-if-changed=scripts/v8-compiler-wrapper.sh");
    println!("cargo:rerun-if-changed=scripts/v8-ninja-wrapper.sh");
    println!("cargo:rerun-if-env-changed=FINO_PROTOCOL_DEPS_PREFIX");

    link_linux_protocol_dependencies();

    // Compile Fino's C++ V8 shims against the crate's matching headers.
    let v8_include = find_v8_include();
    let v8_src = v8_include.parent().unwrap().parent().unwrap().join("src"); // for support.h
    let mut v8_bindings = cc::Build::new();
    v8_bindings
        .cpp(true)
        .flag("-std=c++20")
        // Keep the public V8 header ABI aligned with the custom rusty_v8
        // build. The shared-cage define is intentionally absent: every realm
        // gets its own pointer-compression cage.
        .define("V8_COMPRESS_POINTERS", None)
        .define("V8_31BIT_SMIS_ON_64BIT_ARCH", None)
        .define("V8_COMPRESS_POINTERS_IN_MULTIPLE_CAGES", None)
        .define("V8_EXTERNAL_CODE_SPACE", None)
        // V8 headers intentionally leave many virtual/interface parameters
        // unnamed by use. Keep profiler shim builds quiet without disabling
        // broader diagnostics for our C++ source.
        .flag_if_supported("-Wno-unused-parameter")
        .flag_if_supported("-Wno-comment")
        .flag_if_supported("-Wno-cast-function-type")
        .include(&v8_include)
        .include(&v8_src)
        .file("src/profiler/binding.cc")
        .file("src/v8_isolate_group/binding.cc")
        .compile("fino_profiler_binding");

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

    publish_v8_src_binding(&manifest_dir, &out_dir);

    let js_src = manifest_dir.join("js");
    let js_out = out_dir.join("js");

    let (js_dirs, js_files) = collect_js_tree(&js_src);
    for dir in &js_dirs {
        let rel = dir
            .strip_prefix(&manifest_dir)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        println!("cargo:rerun-if-changed={rel}");
    }

    process_files(&js_src, &js_files, &js_out);
    write_builtin_sources(&js_src, &out_dir, &js_files);
    write_builtin_assets(&manifest_dir, &out_dir, &version, &js_files);
}

/// Source files under `js/` (extension stripped) that are compiled or
/// registered outside the generated `SOURCE_BUILTINS` table.
const EXCLUDED_BUILTIN_PATHS: &[&str] = &[
    // Compiled inline by `src/runtime.rs` as `"internal:main"`.
    "internal/main",
];

/// Directory prefixes outside `js/internal/` whose modules register as
/// `internal:<path>` unless matched by an explicit override or a public
/// `index` barrel.
const INTERNAL_BUILTIN_DIRS: &[&str] = &[
    "ai/acp/",
    "ai/mcp/",
    "data/arrow/",
    "data/parquet/",
    "globals/",
    "ml/metrics/",
    "ui/components/",
];

/// Explicit primary specifier overrides: `(js_relative_path_without_ext, specifier)`.
const BUILTIN_SPECIFIER_OVERRIDES: &[(&str, &str)] = &[
    ("ai/define-tool", "internal:ai/define-tool"),
    ("ai/model/local-runtime", "internal:ai/model/local-runtime"),
    ("ai/runtime-internal", "internal:ai/runtime"),
    ("ai/shared", "internal:ai/shared"),
    ("ai/telemetry-topics", "internal:ai/telemetry-topics"),
    ("data/arrow/cdata", "fino:data/arrow/cdata"),
    ("file/fs", "fino:file"),
    ("globals/eventsource", "fino:net/http/eventsource"),
    ("internal/kernel/ir/lower/msl", "internal:kernel/msl"),
    ("internal/kernel/ir/lower/spirv", "internal:kernel/spirv"),
    ("internal/metal/memory", "internal:metal"),
    (
        "internal/opentelemetry/instrumentations/index",
        "internal:opentelemetry/instrumentations/index",
    ),
    ("internal/repl/handler", "internal:repl-handler"),
    ("internal/runtime/parent-rpc", "internal:parent-rpc"),
    (
        "internal/runtime/synthetic-direct",
        "internal:synthetic-direct",
    ),
    ("internal/vulkan/device", "internal:vulkan"),
    ("net/http/driver", "internal:net/http/driver"),
    ("net/http/h1", "internal:net/http/h1"),
    ("net/http/h2", "internal:net/http/h2"),
    ("net/http/h3", "internal:net/http/h3"),
    ("net/http/index", "internal:net/http/wire"),
    ("net/http/security", "internal:net/http/security"),
    ("net/http/session", "internal:net/http/session"),
    ("ui/components/html", "fino:ui/components/html"),
    ("ui/components/theme", "fino:ui/components/theme"),
];

/// Additional alias specifiers pointing at the same `js/` source module:
/// `(alias_specifier, js_relative_path_without_ext)`.
const BUILTIN_SPECIFIER_ALIASES: &[(&str, &str)] = &[
    ("fino:bench", "test/bench"),
    ("internal:ai/model/anthropic", "ai/model/anthropic"),
    ("internal:ai/model/local", "ai/model/local"),
    ("internal:ai/model/openai", "ai/model/openai"),
    ("internal:commands/bench", "commands/bench"),
    ("internal:commands/coverage", "commands/coverage"),
    ("internal:commands/doc", "commands/doc"),
    ("internal:commands/fmt", "commands/fmt"),
    ("internal:commands/init", "commands/init"),
    ("internal:commands/install", "commands/install"),
    ("internal:commands/lint", "commands/lint"),
    ("internal:commands/load", "commands/load"),
    ("internal:commands/repl", "commands/repl"),
    ("internal:commands/root", "commands/root"),
    ("internal:commands/run", "commands/run"),
    ("internal:commands/task", "commands/task"),
    ("internal:commands/test", "commands/test"),
];

fn derive_builtin_specifier(rel_path: &str) -> String {
    if let Some((_, specifier)) = BUILTIN_SPECIFIER_OVERRIDES
        .iter()
        .find(|(path, _)| *path == rel_path)
    {
        return (*specifier).to_string();
    }
    if let Some(rest) = rel_path.strip_prefix("internal/") {
        let stripped = rest.strip_suffix("/index").unwrap_or(rest);
        return format!("internal:{stripped}");
    }
    if let Some(dir) = rel_path.strip_suffix("/index") {
        return format!("fino:{dir}");
    }
    if INTERNAL_BUILTIN_DIRS
        .iter()
        .any(|prefix| rel_path.starts_with(prefix))
    {
        return format!("internal:{rel_path}");
    }
    format!("fino:{rel_path}")
}

fn is_declaration_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.ends_with(".d.ts") || name.ends_with(".d.mts"))
}

/// Generate `OUT_DIR/builtin_sources.rs` containing the sorted `source_builtin!`
/// table derived from the TypeScript source files under `js/`.
fn write_builtin_sources(js_src: &Path, out_dir: &Path, js_files: &[PathBuf]) {
    let mut source_paths = BTreeSet::new();
    for path in js_files {
        if is_declaration_file(path) {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(ext, "ts" | "mts" | "tsx") {
            continue;
        }
        let rel = path
            .strip_prefix(js_src)
            .unwrap()
            .with_extension("")
            .to_string_lossy()
            .replace('\\', "/");
        assert!(
            source_paths.insert(rel.clone()),
            "duplicate builtin source stem under js/: {rel}"
        );
    }

    for excluded in EXCLUDED_BUILTIN_PATHS {
        assert!(
            source_paths.contains(*excluded),
            "EXCLUDED_BUILTIN_PATHS entry does not exist under js/: {excluded}"
        );
    }
    for (rel_path, _) in BUILTIN_SPECIFIER_OVERRIDES {
        assert!(
            source_paths.contains(*rel_path),
            "BUILTIN_SPECIFIER_OVERRIDES entry does not exist under js/: {rel_path}"
        );
    }

    let mut registrations: BTreeMap<String, String> = BTreeMap::new();
    for rel_path in &source_paths {
        if EXCLUDED_BUILTIN_PATHS.contains(&rel_path.as_str()) {
            continue;
        }
        let specifier = derive_builtin_specifier(rel_path);
        if let Some(prev) = registrations.insert(specifier.clone(), rel_path.clone()) {
            panic!("duplicate builtin specifier {specifier:?} for {prev:?} and {rel_path:?}");
        }
    }

    for (specifier, rel_path) in BUILTIN_SPECIFIER_ALIASES {
        assert!(
            source_paths.contains(*rel_path),
            "BUILTIN_SPECIFIER_ALIASES entry does not exist under js/: {rel_path}"
        );
        if let Some(prev) = registrations.insert((*specifier).to_string(), (*rel_path).to_string())
        {
            panic!("duplicate builtin alias {specifier:?} for {prev:?} and {rel_path:?}");
        }
    }

    let mut generated =
        String::from("// Generated by build.rs from js/. Do not edit by hand.\n&[\n");
    for (specifier, rel_path) in &registrations {
        generated.push_str(&format!(
            "    source_builtin!({specifier:?}, {rel_path:?}),\n"
        ));
    }
    generated.push_str("]\n");

    let out_path = out_dir.join("builtin_sources.rs");
    fs::write(&out_path, generated)
        .unwrap_or_else(|e| panic!("failed to write {}: {e}", out_path.display()));
}

/// Embed the documentation inputs that are not modules — the Markdown guides
/// under `js/` and `runtime-builtins.d.ts` — and a digest of every embedded
/// source, so caches derived from them are keyed by content rather than by the
/// version string, which does not change between development builds.
fn write_builtin_assets(manifest_dir: &Path, out_dir: &Path, version: &str, js_files: &[PathBuf]) {
    println!("cargo:rerun-if-changed=runtime-builtins.d.ts");
    let mut files = js_files.to_vec();
    files.push(manifest_dir.join("runtime-builtins.d.ts"));
    files.sort();

    let mut digest = Fnv1a64::new();
    digest.write(version.as_bytes());
    let mut entries = String::new();
    for path in &files {
        let rel = path
            .strip_prefix(manifest_dir)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        let asset = ext == "md" || rel == "runtime-builtins.d.ts";
        if !asset && !matches!(ext, "ts" | "mts" | "tsx" | "mjs") {
            continue;
        }
        let bytes =
            fs::read(path).unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
        digest.write(&[0]);
        digest.write(rel.as_bytes());
        digest.write(&[0]);
        digest.write(&bytes);
        if asset {
            entries.push_str(&format!(
                "    ({rel:?}, include_str!({:?})),\n",
                path.to_string_lossy()
            ));
        }
    }
    let generated = format!(
        "/// Non-module documentation inputs embedded at build time: `(path, text)`.\n\
         pub(crate) static BUILTIN_ASSETS: &[(&str, &str)] = &[\n{entries}];\n\
         /// Content digest of every embedded builtin source and asset.\n\
         pub(crate) const BUILTIN_DIGEST: &str = \"{:016x}\";\n",
        digest.finish()
    );
    let out_path = out_dir.join("builtin_assets.rs");
    fs::write(&out_path, generated)
        .unwrap_or_else(|e| panic!("failed to write {}: {e}", out_path.display()));
}

fn collect_js_tree(root: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut dirs = vec![root.to_path_buf()];
    let mut files = Vec::new();
    collect_tree_recursive(root, &mut dirs, &mut files);
    dirs.sort();
    files.sort();
    (dirs, files)
}

fn collect_tree_recursive(dir: &Path, dirs: &mut Vec<PathBuf>, files: &mut Vec<PathBuf>) {
    for entry in
        fs::read_dir(dir).unwrap_or_else(|e| panic!("failed to read {}: {e}", dir.display()))
    {
        let path = entry.expect("failed to read dir entry").path();
        if path.is_dir() {
            dirs.push(path.clone());
            collect_tree_recursive(&path, dirs, files);
        } else {
            files.push(path);
        }
    }
}

/// FNV-1a, 64-bit: stable across toolchains, unlike `DefaultHasher`.
struct Fnv1a64(u64);

impl Fnv1a64 {
    fn new() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }

    fn write(&mut self, bytes: &[u8]) {
        for byte in bytes {
            self.0 ^= u64::from(*byte);
            self.0 = self.0.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }

    fn finish(&self) -> u64 {
        self.0
    }
}

fn link_linux_protocol_dependencies() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux") {
        return;
    }

    let Ok(prefix) = env::var("FINO_PROTOCOL_DEPS_PREFIX") else {
        return;
    };
    let lib_dir = PathBuf::from(prefix).join("lib");
    let libraries = [
        "ngtcp2_crypto_ossl",
        "ngtcp2",
        "nghttp3",
        "nghttp2",
        "ssl",
        "crypto",
    ];

    for library in libraries {
        let archive = lib_dir.join(format!("lib{library}.a"));
        if !archive.is_file() {
            panic!("FINO_PROTOCOL_DEPS_PREFIX is missing {}", archive.display());
        }
    }

    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    for library in libraries {
        println!("cargo:rustc-link-lib=static:+whole-archive={library}");
    }

    // `dlopen(NULL, ...)` can only discover executable symbols that appear in
    // the ELF dynamic symbol table. Export the protocol APIs without exposing
    // every Rust and V8 symbol from the executable.
    for pattern in [
        "BIO_*",
        "BN_*",
        "CRYPTO_*",
        "d2i_*",
        "EC_KEY_*",
        "ECDSA_*",
        "EC_POINT_*",
        "ERR_*",
        "EVP_*",
        "HMAC",
        "i2d_*",
        "nghttp2_*",
        "nghttp3_*",
        "ngtcp2_*",
        "OBJ_*",
        "OSSL_QUIC_*",
        "PEM_*",
        "PKCS5_*",
        "PKCS8_*",
        "RAND_*",
        "RSA_*",
        "SSL_*",
        "TLS_*",
        "X509_*",
    ] {
        println!("cargo:rustc-link-arg=-Wl,--export-dynamic-symbol={pattern}");
    }

    // nghttp2 and nghttp3 both vendor sfparse. Shared builds keep those
    // support symbols private to each DSO, while whole-archive static linking
    // exposes the identical definitions to one link.
    println!("cargo:rustc-link-arg=-Wl,--allow-multiple-definition");
}

/// Process collected files under `js/`: strip TypeScript files and copy `.mjs` files as-is.
fn process_files(src_root: &Path, files: &[PathBuf], out_root: &Path) {
    for path in files {
        if is_declaration_file(path) {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        match ext {
            "ts" | "mts" | "tsx" => process_ts(src_root, path, out_root),
            "mjs" => copy_mjs(src_root, path, out_root),
            _ => {}
        }
    }
}

/// Strip TypeScript types from a file and write the result as a .mjs file in OUT_DIR.
///
/// The source map is written as the base64 `data:` URL that V8 receives as the
/// module's source-map URL. Encoding it here, once per build, keeps every Realm
/// startup from parsing, re-serializing, and base64-encoding each builtin's map;
/// the loader decodes the JSON lazily only when a stack trace or tool needs it.
fn process_ts(src_root: &Path, src_path: &Path, out_root: &Path) {
    let rel = src_path.strip_prefix(src_root).unwrap();
    let out_path = out_root.join(rel).with_extension("mjs");
    let map_path = out_root.join(rel).with_extension("mjs.mapurl");

    fs::create_dir_all(out_path.parent().unwrap()).expect("failed to create output directory");

    let source_text = fs::read_to_string(src_path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", src_path.display()));

    let stripped = strip_types(src_path, &source_text)
        .unwrap_or_else(|e| panic!("TypeScript error in {}: {e}", src_path.display()));

    fs::write(&out_path, stripped.code)
        .unwrap_or_else(|e| panic!("failed to write {}: {e}", out_path.display()));
    fs::write(&map_path, stripped.map.to_data_url())
        .unwrap_or_else(|e| panic!("failed to write {}: {e}", map_path.display()));
}

/// Copy a .mjs file as-is into OUT_DIR (for files not yet converted to .ts).
fn copy_mjs(src_root: &Path, src_path: &Path, out_root: &Path) {
    let rel = src_path.strip_prefix(src_root).unwrap();
    let out_path = out_root.join(rel);

    fs::create_dir_all(out_path.parent().unwrap()).expect("failed to create output directory");

    fs::copy(src_path, &out_path)
        .unwrap_or_else(|e| panic!("failed to copy {}: {e}", src_path.display()));
}

struct TranspiledSource {
    code: String,
    map: oxc_sourcemap::SourceMap,
}

/// Strip TypeScript type annotations from source text, returning plain JS.
fn strip_types(path: &Path, source_text: &str) -> Result<TranspiledSource, String> {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(path).unwrap_or_else(|_| SourceType::ts());

    let ret = Parser::new(&allocator, source_text, source_type).parse();
    if !ret.errors.is_empty() {
        let msgs: Vec<String> = ret.errors.iter().map(|e| e.message.to_string()).collect();
        return Err(msgs.join("\n"));
    }

    let mut program = ret.program;

    let scoping = SemanticBuilder::new()
        .with_excess_capacity(2.0)
        .build(&program)
        .semantic
        .into_scoping();

    let options = TransformOptions {
        typescript: TypeScriptOptions::default(),
        jsx: JsxOptions {
            import_source: Some("fino:ui".to_string()),
            ..JsxOptions::default()
        },
        ..TransformOptions::default()
    };

    let transformer_ret =
        Transformer::new(&allocator, path, &options).build_with_scoping(scoping, &mut program);

    if !transformer_ret.errors.is_empty() {
        let msgs: Vec<String> = transformer_ret
            .errors
            .iter()
            .map(|e| e.message.to_string())
            .collect();
        return Err(msgs.join("\n"));
    }

    let generated = Codegen::new()
        .with_options(CodegenOptions {
            source_map_path: Some(path.to_path_buf()),
            ..CodegenOptions::default()
        })
        .with_source_text(source_text)
        .build(&program);

    Ok(TranspiledSource {
        code: generated.code,
        map: generated.map.expect("source map should be generated"),
    })
}

/// Locate the locked V8 crate's `v8/include/` directory in the Cargo registry.
/// The v8 crate vendors its V8 headers, and we need the exact matching version
/// to compile our C++ shim with the same ABI.
fn find_v8_include() -> PathBuf {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let lockfile = fs::read_to_string(manifest_dir.join("Cargo.lock"))
        .expect("failed to read Cargo.lock while locating V8 headers");
    let mut in_v8_package = false;
    let mut v8_version = None;
    for line in lockfile.lines() {
        if line == "[[package]]" {
            in_v8_package = false;
        } else if line == "name = \"v8\"" {
            in_v8_package = true;
        } else if in_v8_package && line.starts_with("version = \"") {
            v8_version = line
                .strip_prefix("version = \"")
                .and_then(|line| line.strip_suffix('"'));
            break;
        }
    }
    let v8_package = format!(
        "v8-{}",
        v8_version.expect("Cargo.lock does not contain the v8 package")
    );

    let cargo_home = env::var("CARGO_HOME").unwrap_or_else(|_| {
        let home = env::var("HOME").expect("HOME not set");
        format!("{home}/.cargo")
    });
    let registry_src = PathBuf::from(&cargo_home).join("registry/src");

    if let Ok(entries) = fs::read_dir(&registry_src) {
        for index_entry in entries.flatten() {
            if let Ok(pkgs) = fs::read_dir(index_entry.path()) {
                for pkg_entry in pkgs.flatten() {
                    let name = pkg_entry.file_name();
                    let name = name.to_string_lossy();
                    if name == v8_package.as_str() {
                        let include = pkg_entry.path().join("v8/include");
                        if include.exists() {
                            return include;
                        }
                    }
                }
            }
        }
    }
    panic!(
        "Could not find {v8_package} include directory in Cargo registry. Set CARGO_HOME if needed."
    );
}

/// Best-effort publication of `gn_out/src_binding.rs` into the local shared V8
/// cache after `rusty_v8` builds bindings. Never fails a build if the cache is
/// unavailable or unwritable.
fn publish_v8_src_binding(manifest_dir: &Path, out_dir: &Path) {
    if env::var("FINO_V8_CACHE").as_deref() == Ok("0")
        || env::var("CI").as_deref() == Ok("true")
        || env::var("GITHUB_ACTIONS").as_deref() == Ok("true")
    {
        return;
    }

    let profile = env::var("PROFILE").unwrap_or_else(|_| "debug".to_string());
    let mut candidates = Vec::new();
    if let Some(p3) = out_dir
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
    {
        candidates.push(p3.join("gn_out/src_binding.rs"));
        candidates.push(p3.join("build/gn_out/src_binding.rs"));
        if let Some(p4) = p3.parent() {
            candidates.push(p4.join("gn_out/src_binding.rs"));
        }
    }
    let profile_target = manifest_dir.join("target").join(&profile);
    candidates.push(profile_target.join("gn_out/src_binding.rs"));
    candidates.push(profile_target.join("build/gn_out/src_binding.rs"));

    let Some(src_binding) = candidates
        .into_iter()
        .find(|path| fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() > 0))
    else {
        return;
    };

    let cache_script = manifest_dir.join("scripts/v8-cache.sh");
    if !cache_script.is_file() {
        return;
    }

    let mut command = Command::new("sh");
    command.arg(&cache_script).arg("dir");
    if profile == "release" {
        command.arg("--release");
    } else if profile != "debug" {
        command.arg("--profile").arg(&profile);
    }

    let Ok(output) = command.output() else {
        return;
    };
    if !output.status.success() {
        return;
    }
    let cache_dir = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if cache_dir.is_empty() {
        return;
    }

    let cache_dir = PathBuf::from(cache_dir);
    let cached_archive = cache_dir.join("librusty_v8.a");
    let cached_binding = cache_dir.join("src_binding.rs");
    if !fs::metadata(&cached_archive).is_ok_and(|meta| meta.is_file() && meta.len() > 0) {
        return;
    }
    if fs::metadata(&cached_binding).is_ok_and(|meta| meta.is_file() && meta.len() > 0) {
        return;
    }

    let tmp_path = cache_dir.join(format!("src_binding.rs.tmp.{}", std::process::id()));
    let published = fs::copy(&src_binding, &tmp_path)
        .and_then(|_| fs::rename(&tmp_path, &cached_binding))
        .is_ok();
    if !published {
        let _ = fs::remove_file(&tmp_path);
    }
}
