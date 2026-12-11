use std::{
    cell::RefCell,
    collections::HashMap,
    path::PathBuf,
    rc::Rc,
    sync::{Arc, Mutex, atomic::AtomicBool},
};

pub use crate::async_rt::bridge::PendingResolution;

use oxc_sourcemap::{SourceMap, Token};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use v8;

/// Prefix of the base64 JSON `data:` URLs produced by `SourceMap::to_data_url`.
pub const SOURCE_MAP_DATA_URL_PREFIX: &str = "data:application/json;charset=utf-8;base64,";

/// Decode the JSON text of a source map from its base64 `data:` URL.
pub fn source_map_json_from_data_url(url: &str) -> Option<String> {
    let encoded = url.strip_prefix(SOURCE_MAP_DATA_URL_PREFIX)?;
    let bytes = base64_simd::STANDARD
        .decode_to_vec(encoded.as_bytes())
        .ok()?;
    String::from_utf8(bytes).ok()
}

/// Where a registered source map comes from before it is first needed.
enum SourceMapSource {
    /// A map the loader already decoded.
    #[cfg(test)]
    Decoded(SourceMap),
    /// A runtime-produced source map JSON string, parsed lazily on first use.
    Json(String),
    /// A builtin's map embedded at build time as a `data:` URL.
    Embedded(&'static str),
}

/// A decoded source map with its tokens grouped by generated line.
struct IndexedSourceMap {
    map: SourceMap,
    lines: Vec<Vec<Token>>,
}

impl IndexedSourceMap {
    fn new(map: SourceMap) -> Self {
        let mut lines: Vec<Vec<Token>> = Vec::new();
        for token in map.get_tokens() {
            let dst_line = token.get_dst_line() as usize;
            if lines.len() <= dst_line {
                lines.resize_with(dst_line + 1, Vec::new);
            }
            lines[dst_line].push(token);
        }
        Self { map, lines }
    }
}

/// A module's source map, decoded and indexed on first use.
///
/// Every Realm registers a map for each module it compiles, but only modules
/// that appear in a mapped stack trace or coverage report are ever looked up,
/// so decoding is deferred until then. An undecodable map behaves as absent.
pub struct SourceMapCache {
    source: std::cell::RefCell<Option<SourceMapSource>>,
    indexed: std::cell::OnceCell<Option<IndexedSourceMap>>,
}

impl SourceMapCache {
    #[cfg(test)]
    pub fn new(map: SourceMap) -> Self {
        Self::from_source(SourceMapSource::Decoded(map))
    }

    /// Register a raw JSON source map string without parsing it until first use.
    pub fn from_json(json: String) -> Self {
        Self::from_source(SourceMapSource::Json(json))
    }

    /// Register a build-time `data:` URL without decoding it.
    pub fn from_data_url(url: &'static str) -> Self {
        Self::from_source(SourceMapSource::Embedded(url))
    }

    fn from_source(source: SourceMapSource) -> Self {
        Self {
            source: std::cell::RefCell::new(Some(source)),
            indexed: std::cell::OnceCell::new(),
        }
    }

    fn indexed(&self) -> Option<&IndexedSourceMap> {
        self.indexed
            .get_or_init(|| {
                let map = match self.source.borrow_mut().take()? {
                    #[cfg(test)]
                    SourceMapSource::Decoded(map) => map,
                    SourceMapSource::Json(json) => SourceMap::from_json_string(&json).ok()?,
                    SourceMapSource::Embedded(url) => {
                        let json = source_map_json_from_data_url(url)?;
                        SourceMap::from_json_string(&json).ok()?
                    }
                };
                Some(IndexedSourceMap::new(map))
            })
            .as_ref()
    }

    /// The decoded map, or `None` when it could not be decoded.
    pub fn map(&self) -> Option<&SourceMap> {
        self.indexed().map(|indexed| &indexed.map)
    }

    pub fn lookup(&self, line: u32, col: u32) -> Option<(String, u32, u32)> {
        let indexed = self.indexed()?;
        let tokens = indexed.lines.get(line as usize)?;
        let idx = match tokens.binary_search_by_key(&col, |token| token.get_dst_col()) {
            Ok(mut index) => {
                while index > 0 && tokens[index - 1].get_dst_col() == col {
                    index -= 1;
                }
                index
            }
            Err(index) => index.checked_sub(1)?,
        };
        let token = tokens.get(idx)?;
        let source_id = token.get_source_id()?;
        let source = indexed.map.get_source(source_id)?.to_string();
        Some((source, token.get_src_line(), token.get_src_col()))
    }
}

/// Virtualised process-level identity for a Realm.
///
/// Collected once from the real environment in `main.rs` and stored on the
/// root `FinoState`. Child and reactor-pooled realms inherit this by default; it can
/// be overridden at creation time to produce fully isolated sandboxes.
#[derive(Clone)]
pub struct ProcessEnv {
    /// Filesystem root used for module resolution (equivalent to CWD).
    pub root: PathBuf,
    /// Command-line arguments (argv).
    pub args: Vec<String>,
    /// Environment variable map.
    pub env_vars: HashMap<String, String>,
    /// Absolute path to the runtime executable.
    pub exec_path: String,
}

// ---------------------------------------------------------------------------
// Import rule system
// ---------------------------------------------------------------------------

/// A module specifier pattern used in import rules.
///
/// `"*"` → `CatchAll`, `"fino:*"` → `Prefix("fino:")`, anything else → `Exact`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ImportPattern {
    Exact(String),
    /// Stored without the trailing `*`.
    Prefix(String),
    CatchAll,
}

impl ImportPattern {
    /// Parse a pattern, storing local `file://` URLs in path form.
    ///
    /// A filesystem module is named by both its path and its file URL, so the
    /// two spellings must be one pattern: otherwise narrowing, which compares
    /// patterns, could let a child re-grant `/x/*` under a parent block of
    /// `file:///x/*` (or the reverse).
    pub fn parse(s: &str) -> Self {
        if s == "*" {
            Self::CatchAll
        } else if let Some(prefix) = s.strip_suffix('*') {
            Self::Prefix(fs_form(prefix, true).into_owned())
        } else {
            Self::Exact(fs_form(s, false).into_owned())
        }
    }

    /// Whether `target` matches. File URL targets compare in path form.
    pub fn matches(&self, target: &str) -> bool {
        let target = fs_form(target, false);
        match self {
            Self::Exact(s) => fs_form(s, false) == target,
            Self::Prefix(p) => target.starts_with(fs_form(p, true).as_ref()),
            Self::CatchAll => true,
        }
    }

    /// Like `matches`, ignoring case: names on a case-insensitive volume.
    pub fn matches_ignoring_case(&self, target: &str) -> bool {
        let target = fs_form(target, false).to_lowercase();
        match self {
            Self::Exact(s) => fs_form(s, false).to_lowercase() == target,
            Self::Prefix(p) => target.starts_with(&fs_form(p, true).to_lowercase()),
            Self::CatchAll => true,
        }
    }
}

/// The path a local `file://` URL names, or `value` unchanged.
///
/// With `prefix`, `value` is a pattern prefix: `file:`, `file:/` and `file://`
/// mean every file URL, which is every absolute path. Undecodable or non-local
/// URLs are left as written.
pub fn fs_form(value: &str, prefix: bool) -> std::borrow::Cow<'_, str> {
    use std::borrow::Cow;
    // A prefix that stops inside the root spelling (`file://` or
    // `file://localhost/`) covers every path.
    if prefix
        && value.starts_with("file:")
        && ("file:///".starts_with(value) || "file://localhost/".starts_with(value))
    {
        return Cow::Borrowed("/");
    }
    let Some(rest) = value.strip_prefix("file://") else {
        return Cow::Borrowed(value);
    };
    let path = if rest.starts_with('/') {
        rest
    } else if rest.starts_with("localhost/") {
        &rest["localhost".len()..]
    } else {
        return Cow::Borrowed(value);
    };
    match percent_decode(path) {
        Some(decoded) => Cow::Owned(decoded),
        None => Cow::Borrowed(value),
    }
}

fn percent_decode(path: &str) -> Option<String> {
    if !path.contains('%') {
        return Some(path.to_string());
    }
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = path.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

impl<'de> Deserialize<'de> for ImportPattern {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Self::parse(&String::deserialize(d)?))
    }
}

impl Serialize for ImportPattern {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Exact(v) => s.serialize_str(v),
            Self::Prefix(p) => s.serialize_str(&format!("{p}*")),
            Self::CatchAll => s.serialize_str("*"),
        }
    }
}

/// Selects the generated stub template for a `SyntheticSpec`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SyntheticMode {
    /// Same-realm direct binding: `export const X = __direct(spec, "X")`.
    Direct,
    /// Cross-realm RPC proxy: `export const X = (...args) => __rpc(spec, "X", args)`.
    #[default]
    Rpc,
}

/// Import authority of one compiled module.
///
/// Authority belongs to the module record, never to its specifier: a module
/// synthesized from a `Source` rule, a Facade, or `SyntheticModule` may carry
/// any name (including `fino:*` or `internal:*`) and still evaluates its
/// imports under the Realm's rules. Only embedded runtime sources are
/// `Builtin`; generated stubs receive exactly the one runtime module they are
/// built on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportAuthority {
    /// Author-supplied code: every import obeys the Realm's rules.
    User,
    /// Embedded runtime source: may import other builtins past Block rules.
    Builtin,
    /// Generated or custom Facade body: may also import `internal:parent-rpc`.
    FacadeRpc,
    /// Same-realm `SyntheticModule` stub: may also import `internal:synthetic-direct`.
    SyntheticDirect,
}

impl ImportAuthority {
    /// Whether this authority may import `spec` regardless of a Block rule.
    pub fn bypasses_block(self, spec: &str) -> bool {
        match self {
            Self::User => false,
            Self::Builtin => true,
            Self::FacadeRpc => spec == "internal:parent-rpc",
            Self::SyntheticDirect => spec == "internal:synthetic-direct",
        }
    }

    /// Stable code stored in a module's host-defined options.
    pub fn code(self) -> i32 {
        match self {
            Self::User => 0,
            Self::Builtin => 1,
            Self::FacadeRpc => 2,
            Self::SyntheticDirect => 3,
        }
    }

    /// Decode a host-defined-options code; unknown values carry no authority.
    pub fn from_code(code: i64) -> Self {
        match code {
            1 => Self::Builtin,
            2 => Self::FacadeRpc,
            3 => Self::SyntheticDirect,
            _ => Self::User,
        }
    }
}

/// Interface description for a synthetic proxy module.
///
/// `mode == Rpc` is the cross-realm Facade path (original behaviour).
/// `mode == Direct` is the same-realm `SyntheticModule` path (values by identity).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyntheticSpec {
    pub specifier: String,
    /// Scalar exports.
    /// RPC: `export const fn = (...args) => __rpc(...)`.
    /// Direct: `export const X = __direct(spec, "X")`.
    pub exports: Vec<String>,
    /// Read-stream exports (RPC mode only).
    #[serde(default)]
    pub streams: Vec<String>,
    /// Write-stream (sink) exports (RPC mode only).
    #[serde(default)]
    pub sinks: Vec<String>,
    /// Optional custom module body for RPC facades. The loader compiles this
    /// source verbatim, letting a facade expose shapes beyond function stubs.
    #[serde(default)]
    pub source: Option<String>,
    /// Optional registered source builtin used as the facade's module body.
    /// The loader compiles it under `specifier` so `import.meta.url` continues
    /// to identify the facade to parent RPC calls.
    #[serde(default)]
    pub module: Option<String>,
    /// Stub generation mode. Defaults to `Rpc` for backward-compat deserialization.
    #[serde(default)]
    pub mode: SyntheticMode,
}

/// What to do when a module import matches a rule.
///
/// Serialised as a JSON object with a `"type"` discriminator field.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ImportDirective {
    /// Use whatever the parent realm says for this specifier.
    /// In a root realm, this falls through to the static BUILTINS.
    Inherit,
    /// Refuse to resolve — throws ImportError.
    Block,
    /// Resolve as if the import said `target` instead.
    Remap { target: String },
    /// Compile and use this JS source as the module implementation.
    Source { code: String, source_map: String },
    /// Generate a synthetic proxy module (RPC or direct-binding).
    Facade(SyntheticSpec),
    /// The module is already compiled and cached; route resolution to the cache.
    Installed { specifier: String },
}

/// A single rule in a Realm's import rule list.
///
/// Rules are evaluated in declaration order; the **last matching rule wins**.
/// `from` restricts the rule to imports originating from a specific module.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportRule {
    /// Pattern matching the importing module's specifier. Absent = all modules.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<ImportPattern>,
    /// Pattern matching the specifier being imported.
    pub pattern: ImportPattern,
    pub directive: ImportDirective,
}

impl ImportRule {
    /// Whether this rule's `from` restriction applies to `from`.
    ///
    /// An absent `from` or catch-all `*` applies to every importer. Any
    /// specific `from` pattern requires a known importer (`Some`), so
    /// `None` never matches `from: ""`.
    pub fn matches_importer(&self, from: Option<&str>) -> bool {
        match &self.from {
            None | Some(ImportPattern::CatchAll) => true,
            Some(pattern) => from.is_some_and(|f| pattern.matches(f)),
        }
    }
}

/// Who authorized a Realm's entry.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub enum EntryAuthority {
    /// An ordinary Realm: the entry is imported as its creating module would
    /// import it.
    #[default]
    Creator,
    /// The root Realm or the process's main program, named by the host.
    Host,
    /// `fino test`'s worker, from the runtime's test-worker recipe.
    TestWorker,
    /// `simulate()`'s guest, from the runtime's sim-guest recipe.
    SimGuest,
    /// A runtime worker started from a fixed private entry (such as
    /// `internal:wasm/pool-worker`) under its creator's rules.
    Runtime,
}

impl EntryAuthority {
    /// Whether the entry is a fixed runtime module rather than a caller's.
    pub fn is_runtime(self) -> bool {
        !matches!(self, Self::Creator)
    }
}

/// How a Realm's bootstrap may import its entry.
///
/// A creator-authorized entry is resolved as its creator would see it rather
/// than under the child's own (possibly deny-all) rules: the child's
/// definitions of the entry name (`source`, Facade, remap) apply, then only
/// the `inherited_rules` derived from the creating Realm decide, with the
/// creator's module as importer.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct EntryPolicy {
    #[serde(default)]
    pub authority: EntryAuthority,
    /// Number of leading `import_rules` inherited from the creating Realm.
    #[serde(default)]
    pub inherited_rules: usize,
    /// Leading rule-slice lengths inherited from each ancestor Realm, in
    /// ascending order (ending with `inherited_rules` when non-zero).
    /// Evaluating each ancestor layer as an outer conjunction (`parent allows
    /// AND child allows`) prevents a child's `Inherit` rule from shadowing a
    /// parent `Block` under case-insensitive matching.
    #[serde(default)]
    pub inherited_layers: Vec<usize>,
    /// Identity of the module that created this Realm, as an import `from`.
    #[serde(default)]
    pub importer: Option<String>,
    /// Whether this Realm was authorized by a `test-rules` recipe and may
    /// execute rule-supplied `Source` modules during `internal:bootstrap`
    /// (used only by internal I/O provider tests).
    #[serde(default)]
    pub allow_bootstrap_source: bool,
}

impl EntryPolicy {
    /// Effective ancestor rule boundaries (ascending, clamped to `rules_len`).
    pub fn effective_layers(&self, rules_len: usize) -> Vec<usize> {
        let mut layers: Vec<usize> = self
            .inherited_layers
            .iter()
            .copied()
            .filter(|&n| n > 0 && n <= rules_len)
            .collect();
        if self.inherited_rules > 0
            && self.inherited_rules <= rules_len
            && layers.last().copied() != Some(self.inherited_rules)
        {
            layers.push(self.inherited_rules);
        }
        layers.sort_unstable();
        layers.dedup();
        layers
    }
}

/// A fixed shape of runtime-authorized Realm, chosen by a builtin with
/// `mintEntryToken(kind, …)`. Rust builds the entry and leading rules, so no
/// JavaScript-built value carries authority.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EntryRecipe {
    /// `internal:test-worker` with virtual standard output.
    TestWorker,
    /// `internal:wasm/pool-worker` with no runtime rules.
    WasmPoolWorker,
    /// `internal:sim/guest` in a deny-all map admitting the event loop, the
    /// caller's entry (by inheritance), and the fail-closed I/O families.
    SimGuest { entry: String },
    /// Any caller-authorized `entry` behind fail-closed host I/O, broadcast,
    /// process/sandbox Realm, and untrusted-libc remaps.
    DeniedHost { entry: String },
    /// Any entry and leading rules, mintable only inside the test worker,
    /// whose test files already hold builtin authority.
    TestRules {
        entry: String,
        rules: Vec<ImportRule>,
    },
}

/// An authorization to create Realms from one entry with one merged rule
/// list, issued by `authorizeRealm`.
#[derive(Clone, Debug)]
pub struct EntryGrant {
    pub entry: String,
    pub rules: Vec<ImportRule>,
    pub policy: EntryPolicy,
    /// Reusable grants recreate the same Realm on watch reloads; they convey
    /// nothing their creator was not already authorized for.
    pub reusable: bool,
}

/// Evaluate the import rule list and return the directive for `(from, spec)`.
///
/// Last-match-wins: iterates all rules, last matching one takes effect.
/// Returns `None` (fall through to BUILTINS) if no rule matches.
pub fn resolve_directive<'a>(
    rules: &'a [ImportRule],
    from: Option<&str>,
    spec: &str,
) -> Option<&'a ImportDirective> {
    let mut last: Option<&ImportDirective> = None;
    for rule in rules {
        if rule.matches_importer(from) && rule.pattern.matches(spec) {
            last = Some(&rule.directive);
        }
    }
    last
}

/// Evaluate the import rule list while ignoring `Block` directives.
///
/// Used when an importer's [`ImportAuthority`] bypasses `Block` rules: a
/// downstream `Block` (such as a child's `ImportMap.deny` or an explicit block
/// on `internal:io/file` or `fino:file`) must not shadow an earlier `Remap`,
/// `Facade`, `Source`, or `Installed` replacement and let a builtin fall
/// through to the real host module.
pub fn resolve_directive_ignoring_blocks<'a>(
    rules: &'a [ImportRule],
    from: Option<&str>,
    spec: &str,
) -> Option<&'a ImportDirective> {
    rules
        .iter()
        .rev()
        .find(|rule| {
            rule.matches_importer(from)
                && rule.pattern.matches(spec)
                && !matches!(rule.directive, ImportDirective::Block)
        })
        .map(|rule| &rule.directive)
}

/// Default import rules installed in the root Realm.
///
/// `internal:*` is blocked from every importer. Embedded builtins pass that
/// rule through their [`ImportAuthority`], which is recorded per compiled
/// module; no rule grants authority by importer name, because Source, Facade,
/// and synthetic modules can be given any specifier.
pub fn default_import_rules() -> Vec<ImportRule> {
    vec![ImportRule {
        from: None,
        pattern: ImportPattern::Prefix("internal:".to_string()),
        directive: ImportDirective::Block,
    }]
}

/// Temporary rule view active while `resolve_fs_path_with_rules` invokes the JS
/// `resolve_fn` hook on behalf of `load_realm_entry` or
/// `load_unattributed_user`, so `importDirective` evaluates the exact same
/// rules and ancestor layers that Rust's `checked_fs_path` enforces.
pub struct ResolveRulesOverride {
    pub rules: Vec<ImportRule>,
    pub layers: Vec<usize>,
    pub hit_block: bool,
}

/// All per-run state, stored in the V8 context slot so every Rust callback can
/// access it without passing extra arguments.
pub struct FinoState {
    pub process_env: ProcessEnv,
    pub package_map_json: Option<String>,

    // ---------------------------------------------------------------------------
    // Microtask queue
    // ---------------------------------------------------------------------------
    /// The context's single microtask queue.
    pub root_queue: v8::MicrotaskQueueHandle,

    // ---------------------------------------------------------------------------
    // Per-Realm import rule list
    // ---------------------------------------------------------------------------
    /// Ordered import rules for this Realm. Evaluated last-match-wins.
    /// A child Realm's list is the parent's list with the child's overrides
    /// appended, so parent rules are always the baseline and child rules layer
    /// on top. An empty list means all imports fall through to BUILTINS.
    pub import_rules: Vec<ImportRule>,

    // ---------------------------------------------------------------------------
    // Module caches
    // ---------------------------------------------------------------------------
    /// Compiled builtin modules keyed by specifier string.
    /// Uses `String` (not `&'static str`) so dynamic override specifiers can
    /// also be cached alongside static BUILTINS entries.
    pub builtin_cache: HashMap<String, v8::Global<v8::Module>>,
    pub fs_cache: HashMap<PathBuf, v8::Global<v8::Module>>,
    /// Reverse lookup from V8 script id to builtin specifier.
    /// Used for relative-import resolution from builtins (e.g. `./loop.ts`
    /// from `internal:runtime/loop`) and as the `from` specifier for import-rule
    /// matching. Static BUILTINS and dynamic `Source` overrides are both stored.
    pub builtin_specifiers: HashMap<i32, String>,
    /// Import authority by V8 script id. Absent entries are `User`; the same
    /// value travels in each module's host-defined options for dynamic import.
    pub module_authority: HashMap<i32, ImportAuthority>,

    // ---------------------------------------------------------------------------
    // Module path tracking (script_id → filesystem path for source modules)
    // ---------------------------------------------------------------------------
    /// Maps V8 script IDs → filesystem path for compiled-from-disk modules.
    /// Used by `init_import_meta` to populate `import.meta.filename` etc.,
    /// and by the resolve callback to find the referrer's directory.
    pub module_paths: HashMap<i32, PathBuf>,
    pub source_maps: HashMap<String, SourceMapCache>,

    // ---------------------------------------------------------------------------
    // JS callbacks registered by `internal:loader`
    // ---------------------------------------------------------------------------
    pub resolve_fn: Option<v8::Global<v8::Function>>,
    pub init_meta_fn: Option<v8::Global<v8::Function>>,
    pub transpile_fn: Option<v8::Global<v8::Function>>,
    /// Temporary rule view active while `resolve_fs_path_with_rules` runs.
    pub resolve_rules_override: Option<ResolveRulesOverride>,

    // ---------------------------------------------------------------------------
    // V8 event loop callbacks (set by runLoop() from internal/main.ts via internal:async-context)
    // ---------------------------------------------------------------------------
    /// One host-safe loop step callback. Returns true to continue, false to exit.
    pub loop_step_fn: Option<v8::Global<v8::Function>>,
    /// Called by Rust after the event loop exits to run the post-loop error check.
    pub on_done_fn: Option<v8::Global<v8::Function>>,
    /// Process-reactor owner id for this isolate, or zero outside the pool.
    pub scheduler_workload_owner: u32,
    /// Whether readiness registrations are routed through the process loop.
    pub uses_process_readiness: bool,
    /// Reports whether a quiescent scheduled workload still needs polling.
    pub scheduler_polling_fn: Option<v8::Global<v8::Function>>,
    /// Cached per-isolate empty `Float64Array` returned by empty readiness
    /// batch drains (`takeSharedLoopEvents`, `takeSharedReadinessChanges`) to
    /// avoid allocating on idle ticks.
    pub empty_f64_array: Option<v8::Global<v8::Float64Array>>,

    // ---------------------------------------------------------------------------
    // Pending synchronous call (set by JS scheduleSync() from internal:async-context)
    // ---------------------------------------------------------------------------
    /// Function to call from outside the microtask checkpoint (so spin() works).
    pub sync_call_fn: Option<v8::Global<v8::Function>>,
    /// Promise resolver to settle after calling sync_call_fn.
    pub sync_call_resolver: Option<v8::Global<v8::PromiseResolver>>,
    /// Calls queued by JS `offload()` (internal:async-context), in order. The
    /// host runs them with an empty JS stack on a thread outside the reactor
    /// budget and settles each resolver with the call's outcome.
    pub offload_calls:
        std::collections::VecDeque<(v8::Global<v8::Function>, v8::Global<v8::PromiseResolver>)>,

    // ---------------------------------------------------------------------------
    // Pending resolutions from Rust async futures (future_to_promise)
    // ---------------------------------------------------------------------------
    /// Futures spawned via `async_rt::bridge::future_to_promise` push
    /// `PendingResolution` entries here when they complete. Drained by
    /// `async_rt::drain_pending_for` with a live scope during each
    /// `pump_and_checkpoint`. Stored as `Rc<RefCell<…>>` so futures can
    /// capture a clone without needing a V8 scope.
    pub pending_resolutions: Rc<RefCell<Vec<PendingResolution>>>,

    // ---------------------------------------------------------------------------
    // Pending TLA (top-level await) dynamic imports
    // ---------------------------------------------------------------------------
    /// Indexed by a u32 id stored as the data value of the fulfill/reject
    /// callbacks. When TLA module evaluation settles, the callback pops the
    /// entry and resolves/rejects the dynamic-import Promise resolver.
    pub tla_resolvers: Vec<Option<(v8::Global<v8::PromiseResolver>, v8::Global<v8::Value>)>>,

    // ---------------------------------------------------------------------------
    // CPU profiler (fino:profiler)
    // ---------------------------------------------------------------------------
    /// Raw pointer to the V8 CpuProfiler, created lazily on first startProfiling
    /// call. Disposed before isolate teardown.
    pub cpu_profiler: Option<*mut std::ffi::c_void>,
    /// Automatic process-profile registration for this Realm. This owns a
    /// separate V8 profiler so the public `fino:profiler` recordings retain
    /// their existing named-profile semantics.
    pub process_profile: Option<crate::profiler::RealmProfileRegistration>,

    // ---------------------------------------------------------------------------
    // Child Realm management
    // ---------------------------------------------------------------------------
    /// Live process realm handles indexed by the JS handle returned from
    /// `createProcessContext`.
    #[allow(dead_code)]
    pub process_contexts: Vec<Option<crate::realm::process::ProcessRealmHandle>>,

    /// Live Linux sandbox Realm handles indexed by the JS handle returned from
    /// `createSandboxContext`.
    pub sandbox_contexts: Vec<Option<crate::realm::thread::ThreadRealmHandle>>,

    /// Entry module path for child Realms. Set by `createContext` before
    /// evaluating `internal/bootstrap.mjs` in the child context. The child's bootstrap
    /// reads this via `internal:realm-bridge.getEntryPath()`.
    pub entry_path: Option<String>,
    /// How the bootstrap imports `entry_path`; see [`EntryPolicy`].
    pub entry_policy: EntryPolicy,
    /// Unspent entry tokens minted in this Realm, keyed by random id.
    pub entry_tokens: HashMap<String, EntryRecipe>,
    /// Realm-creation grants issued in this Realm, keyed by random id.
    pub entry_grants: HashMap<String, EntryGrant>,

    /// Termination flag for child Realms. The parent sets this to `true` via
    /// `terminateChild()` from `internal:realm-native`. The child's `isDone`
    /// callback checks this via `internal:realm-bridge.isTerminated()`.
    pub terminated: bool,

    /// Set by `internal:realm-bridge.requestReload()` before `terminated` is
    /// set. The parent observes this to distinguish a reload-exit from a clean
    /// exit and respawns the same child configuration.
    pub reload_requested: bool,

    /// `true` when this realm was started with `watch: true`. Exposed to JS
    /// via `internal:realm-bridge.getWatchMode()` so `internal/bootstrap.ts` can
    /// start the file-watch loop.
    pub watch_mode: bool,

    /// `true` when this realm was started with `repl: true`. Exposed to JS
    /// via `internal:realm-bridge.getReplMode()` so `internal/bootstrap.ts` can
    /// activate the REPL message loop instead of importing an entry module.
    pub repl_mode: bool,

    /// JSON-serialized `RealmOptions.data` payload from the parent, exposed to
    /// JS via `internal:realm-bridge.getRealmData()`. `None` for the root Realm
    /// and for children spawned without `data`.
    pub realm_data: Option<String>,

    /// Runtime-owned bootstrap metadata, separate from `RealmOptions.data`.
    pub realm_bootstrap_data: Option<String>,

    /// `true` while a Realm is still executing `internal:bootstrap` (and, for
    /// `SimGuest`, before `internal:sim/guest` hands off to user code via
    /// `importAsUser`). Prevents untrusted `Source` or custom-source `Facade`
    /// modules from executing mid-bootstrap.
    pub bootstrapping: bool,

    /// Whether this isolate is the dedicated thread owned by a Linux sandbox
    /// Realm. Async FFI must reject work from this context because its global
    /// blocking pool is outside the thread-local sandbox.
    pub sandboxed_thread: bool,

    /// Shared with the parent-side thread handle so the bootstrap can report
    /// the threaded cgroup it joined before Landlock makes cgroupfs
    /// inaccessible. The parent removes the empty cgroup after the thread exits.
    pub sandbox_cgroup_path: Option<Arc<Mutex<Option<String>>>>,

    /// Shared atomic for reactor-pooled realms: `requestReload()` writes `true`
    /// here so the scheduler can observe the reload intent without entering
    /// the child's V8 context. `None` for embedded/process.
    pub reload_requested_signal: Option<Arc<AtomicBool>>,

    /// Error recorded by the child's entry module if it threw at top level.
    /// Set via `internal:realm-bridge.setEntryError()`; read by the parent
    /// in `step_context` to reject `Realm.run()` instead of resolving silently.
    pub entry_error: Option<String>,

    /// The child's MessagePort object, passed by the parent at creation time.
    /// Read-only after bootstrap; accessed via `internal:realm-bridge.getPort()`.
    pub port: Option<v8::Global<v8::Value>>,

    /// V8 inspector state for this realm. Created lazily by `internal:inspector`
    /// on first use. Stored as a raw pointer (pointing to a heap-allocated
    /// `InspectorState`) because inspector objects use C++ vtable-based types
    /// that cannot be held behind a trait object or across `RefCell` borrows.
    /// Disposed in realm teardown (same pattern as `cpu_profiler`).
    pub inspector_state: Option<*mut std::ffi::c_void>,

    // ---------------------------------------------------------------------------
    // Cross-isolate Realm channels
    // ---------------------------------------------------------------------------
    // `allow(dead_code)`: used by thread-realm native send/recv functions.
    #[allow(dead_code)]
    /// Receives serialized messages sent from the partner Isolate.
    pub channel_rx: Option<std::sync::mpsc::Receiver<crate::realm::thread::ThreadMessage>>,
    #[allow(dead_code)]
    /// Sends serialized messages to the partner Isolate.
    pub channel_tx: Option<std::sync::mpsc::Sender<crate::realm::thread::ThreadMessage>>,
    #[allow(dead_code)]
    /// Own wake-pipe read end — registered with the event loop; readable when
    /// the partner has deposited a message in `channel_rx`.
    pub wake_read_fd: Option<std::os::unix::io::RawFd>,
    #[allow(dead_code)]
    /// Partner's wake-pipe write end — write 1 byte here after each
    /// `channel_tx.send()` to unblock the partner's event-loop wait.
    pub wake_write_fd: Option<std::os::unix::io::RawFd>,
}

impl FinoState {
    /// Create the root-Realm state (no entry_path, no channels, default import rules).
    pub fn new_root(
        process_env: ProcessEnv,
        package_map_json: Option<String>,
        root_queue: v8::MicrotaskQueueHandle,
        import_rules: Vec<ImportRule>,
    ) -> Self {
        Self {
            process_env,
            package_map_json,
            root_queue,
            import_rules,
            builtin_cache: HashMap::new(),
            fs_cache: HashMap::new(),
            builtin_specifiers: HashMap::new(),
            module_authority: HashMap::new(),
            module_paths: HashMap::new(),
            source_maps: HashMap::new(),
            resolve_fn: None,
            init_meta_fn: None,
            transpile_fn: None,
            resolve_rules_override: None,
            loop_step_fn: None,
            on_done_fn: None,
            scheduler_workload_owner: 0,
            uses_process_readiness: false,
            scheduler_polling_fn: None,
            empty_f64_array: None,
            sync_call_fn: None,
            sync_call_resolver: None,
            offload_calls: std::collections::VecDeque::new(),
            pending_resolutions: Rc::new(RefCell::new(Vec::new())),
            tla_resolvers: Vec::new(),
            cpu_profiler: None,
            process_profile: None,
            entry_path: None,
            entry_policy: EntryPolicy {
                authority: EntryAuthority::Host,
                ..EntryPolicy::default()
            },
            entry_tokens: HashMap::new(),
            entry_grants: HashMap::new(),
            terminated: false,
            reload_requested: false,
            watch_mode: false,
            repl_mode: false,
            realm_data: None,
            realm_bootstrap_data: None,
            bootstrapping: false,
            sandboxed_thread: false,
            sandbox_cgroup_path: None,
            reload_requested_signal: None,
            entry_error: None,
            port: None,
            inspector_state: None,
            channel_rx: None,
            channel_tx: None,
            wake_read_fd: None,
            wake_write_fd: None,
            process_contexts: Vec::new(),
            sandbox_contexts: Vec::new(),
        }
    }

    /// Create a child-Realm state (embedded, reactor-pooled, or process).
    ///
    /// Fields that differ from `new_root` are taken as parameters; all
    /// module-cache and callback fields start empty/None.
    pub fn new_child(
        process_env: ProcessEnv,
        package_map_json: Option<String>,
        root_queue: v8::MicrotaskQueueHandle,
        import_rules: Vec<ImportRule>,
        entry_path: Option<String>,
        port: Option<v8::Global<v8::Value>>,
        channel_rx: Option<std::sync::mpsc::Receiver<crate::realm::thread::ThreadMessage>>,
        channel_tx: Option<std::sync::mpsc::Sender<crate::realm::thread::ThreadMessage>>,
        wake_read_fd: Option<std::os::unix::io::RawFd>,
        wake_write_fd: Option<std::os::unix::io::RawFd>,
        watch_mode: bool,
        repl_mode: bool,
        realm_data: Option<String>,
        realm_bootstrap_data: Option<String>,
        reload_requested_signal: Option<Arc<AtomicBool>>,
    ) -> Self {
        Self {
            process_env,
            package_map_json,
            root_queue,
            import_rules,
            builtin_cache: HashMap::new(),
            fs_cache: HashMap::new(),
            builtin_specifiers: HashMap::new(),
            module_authority: HashMap::new(),
            module_paths: HashMap::new(),
            source_maps: HashMap::new(),
            resolve_fn: None,
            init_meta_fn: None,
            transpile_fn: None,
            resolve_rules_override: None,
            loop_step_fn: None,
            on_done_fn: None,
            scheduler_workload_owner: 0,
            uses_process_readiness: false,
            scheduler_polling_fn: None,
            empty_f64_array: None,
            sync_call_fn: None,
            sync_call_resolver: None,
            offload_calls: std::collections::VecDeque::new(),
            pending_resolutions: Rc::new(RefCell::new(Vec::new())),
            tla_resolvers: Vec::new(),
            cpu_profiler: None,
            process_profile: None,
            entry_path,
            entry_policy: EntryPolicy::default(),
            entry_tokens: HashMap::new(),
            entry_grants: HashMap::new(),
            terminated: false,
            reload_requested: false,
            watch_mode,
            repl_mode,
            realm_data,
            realm_bootstrap_data,
            bootstrapping: false,
            sandboxed_thread: false,
            sandbox_cgroup_path: None,
            reload_requested_signal,
            entry_error: None,
            port,
            inspector_state: None,
            channel_rx,
            channel_tx,
            wake_read_fd,
            wake_write_fd,
            process_contexts: Vec::new(),
            sandbox_contexts: Vec::new(),
        }
    }
}

/// Retrieve the state `Rc` from the current V8 isolate's slot.
///
/// # Panics
/// Panics if called before the isolate's `FinoState` has been initialised.
pub fn get_state(scope: &mut v8::PinScope) -> Rc<RefCell<FinoState>> {
    scope
        .get_slot::<Rc<RefCell<FinoState>>>()
        .expect("FinoState not initialised in isolate slot")
        .clone()
}

/// Get a raw pointer to the root microtask queue.
///
/// # Safety
/// See `loop_queue_ptr`.
pub unsafe fn root_queue_ptr(state_rc: &Rc<RefCell<FinoState>>) -> *const v8::MicrotaskQueue {
    let st = state_rc.borrow();
    &*st.root_queue as *const v8::MicrotaskQueue
}

/// The rules as they bind a Realm created by `importer`: scoped `Block`
/// rules that apply to the creator become unscoped, in place, so the child
/// cannot shed them by naming its modules differently. Other scoped rules stay
/// scoped and keep applying to the child's own importers. An unknown creator
/// is bound by every scoped `Block`.
pub fn creator_view(rules: &[ImportRule], importer: Option<&str>) -> Vec<ImportRule> {
    rules
        .iter()
        .map(|rule| match (&rule.from, &rule.directive) {
            (Some(from), ImportDirective::Block)
                if importer.is_none_or(|importer| from.matches(importer)) =>
            {
                ImportRule {
                    from: None,
                    ..rule.clone()
                }
            }
            _ => rule.clone(),
        })
        .collect()
}

/// The rules as they bind an importer whose identity is unknown: scoped
/// `Block` rules apply to it unconditionally, and other scoped rules (which
/// could only grant) do not apply at all.
pub fn unattributed_rules(rules: &[ImportRule]) -> Vec<ImportRule> {
    unattributed_rules_with_layers(rules, &[]).0
}

/// Like [`unattributed_rules`], also remapping ancestor layer boundary
/// indices to the filtered rule list.
pub fn unattributed_rules_with_layers(
    rules: &[ImportRule],
    layers: &[usize],
) -> (Vec<ImportRule>, Vec<usize>) {
    let mut out = Vec::with_capacity(rules.len());
    let mut mapped_layers = Vec::with_capacity(layers.len());
    let mut layer_idx = 0;
    for (index, rule) in rules.iter().enumerate() {
        while layer_idx < layers.len() && layers[layer_idx] == index {
            if !out.is_empty() && mapped_layers.last().copied() != Some(out.len()) {
                mapped_layers.push(out.len());
            }
            layer_idx += 1;
        }
        match (&rule.from, &rule.directive) {
            (None, _) => out.push(rule.clone()),
            (Some(_), ImportDirective::Block) => out.push(ImportRule {
                from: None,
                ..rule.clone()
            }),
            (Some(_), _) => {}
        }
    }
    while layer_idx < layers.len() {
        if layers[layer_idx] >= rules.len()
            && !out.is_empty()
            && mapped_layers.last().copied() != Some(out.len())
        {
            mapped_layers.push(out.len());
        }
        layer_idx += 1;
    }
    (out, mapped_layers)
}

#[cfg(test)]
mod tests {
    #[test]
    fn unattributed_importers_are_bound_by_every_scoped_block() {
        let scoped = |pattern: &str, directive| ImportRule {
            from: Some(ImportPattern::parse("file:///app/a.ts")),
            pattern: ImportPattern::parse(pattern),
            directive,
        };
        let rules = vec![
            ImportRule {
                from: None,
                pattern: ImportPattern::parse("*"),
                directive: ImportDirective::Block,
            },
            scoped("fino:fs", ImportDirective::Inherit),
            ImportRule {
                from: None,
                pattern: ImportPattern::parse("fino:*"),
                directive: ImportDirective::Inherit,
            },
            scoped("fino:ffi", ImportDirective::Block),
        ];
        let view = unattributed_rules(&rules);
        assert!(matches!(
            resolve_directive(&view, None, "fino:ffi"),
            Some(ImportDirective::Block)
        ));
        assert!(matches!(
            resolve_directive(&view, None, "fino:path"),
            Some(ImportDirective::Inherit)
        ));
        assert_eq!(view.len(), 3, "scoped allows are dropped");
    }

    use super::*;

    // Two generated lines: line 0 maps to a.ts 0:0, line 1 col 2 maps to a.ts 1:0.
    const MAP_JSON: &str = r#"{"version":3,"sources":["a.ts"],"sourcesContent":["let a: number = 1;\nthrow a;\n"],"names":[],"mappings":"AAAA;EACA"}"#;

    fn leak(text: String) -> &'static str {
        Box::leak(text.into_boxed_str())
    }

    #[test]
    fn source_map_data_url_round_trips_json() {
        let map = SourceMap::from_json_string(MAP_JSON).unwrap();
        let url = map.to_data_url();
        assert!(url.starts_with(SOURCE_MAP_DATA_URL_PREFIX));
        assert_eq!(
            source_map_json_from_data_url(&url).as_deref(),
            Some(map.to_json_string().as_str())
        );
        assert_eq!(
            source_map_json_from_data_url("data:text/plain;base64,e30="),
            None
        );
        assert_eq!(
            source_map_json_from_data_url(&format!("{SOURCE_MAP_DATA_URL_PREFIX}%%%")),
            None
        );
    }

    #[test]
    fn embedded_source_map_decodes_lazily_like_a_decoded_one() {
        let decoded = SourceMapCache::new(SourceMap::from_json_string(MAP_JSON).unwrap());
        let url = leak(SourceMap::from_json_string(MAP_JSON).unwrap().to_data_url());
        let embedded = SourceMapCache::from_data_url(url);
        assert!(
            embedded.indexed.get().is_none(),
            "registration must not decode"
        );

        for (line, col) in [(0, 0), (0, 5), (1, 2), (1, 9), (1, 0), (2, 0)] {
            assert_eq!(embedded.lookup(line, col), decoded.lookup(line, col));
        }
        assert_eq!(
            embedded.lookup(1, 4),
            Some(("a.ts".to_string(), 1, 0)),
            "column after a token maps to that token"
        );
        assert_eq!(embedded.lookup(1, 0), None, "column before the first token");
        assert_eq!(
            embedded.map().map(SourceMap::to_json_string),
            decoded.map().map(SourceMap::to_json_string)
        );
    }

    #[test]
    fn lazy_json_source_map_decodes_on_first_use_and_handles_invalid_json() {
        let decoded = SourceMapCache::new(SourceMap::from_json_string(MAP_JSON).unwrap());
        let lazy = SourceMapCache::from_json(MAP_JSON.to_string());
        assert!(
            lazy.indexed.get().is_none(),
            "JSON source map must not be parsed eagerly at registration"
        );
        for (line, col) in [(0, 0), (0, 5), (1, 2), (1, 9), (1, 0), (2, 0)] {
            assert_eq!(lazy.lookup(line, col), decoded.lookup(line, col));
        }
        assert_eq!(
            lazy.map().map(SourceMap::to_json_string),
            decoded.map().map(SourceMap::to_json_string)
        );

        let broken = SourceMapCache::from_json("{\"version\":".to_string());
        assert!(broken.indexed.get().is_none());
        assert_eq!(broken.lookup(0, 0), None);
        assert!(broken.map().is_none());
    }

    #[test]
    fn undecodable_embedded_source_map_behaves_as_absent() {
        for url in [
            "not a data url",
            leak(format!("{SOURCE_MAP_DATA_URL_PREFIX}%%%")),
            leak(format!(
                "{SOURCE_MAP_DATA_URL_PREFIX}{}",
                base64_simd::STANDARD.encode_to_string(b"{\"version\":")
            )),
        ] {
            let cache = SourceMapCache::from_data_url(url);
            assert_eq!(cache.lookup(0, 0), None);
            assert!(cache.map().is_none());
            assert!(cache.map().is_none(), "a failed decode is remembered");
        }
    }

    fn rule(pattern: &str, directive: ImportDirective) -> ImportRule {
        ImportRule {
            from: None,
            pattern: ImportPattern::parse(pattern),
            directive,
        }
    }

    fn rule_from(from: &str, pattern: &str, directive: ImportDirective) -> ImportRule {
        ImportRule {
            from: Some(ImportPattern::parse(from)),
            pattern: ImportPattern::parse(pattern),
            directive,
        }
    }

    // ---------------------------------------------------------------------------
    // ImportPattern::matches
    // ---------------------------------------------------------------------------

    #[test]
    fn pattern_exact_matches_only_that_string() {
        let p = ImportPattern::parse("fino:ffi");
        assert!(p.matches("fino:ffi"));
        assert!(!p.matches("fino:ffi/extra"));
        assert!(!p.matches("fino:"));
    }

    #[test]
    fn pattern_prefix_matches_all_with_prefix() {
        let p = ImportPattern::parse("fino:*");
        assert!(p.matches("fino:ffi"));
        assert!(p.matches("fino:net/socket"));
        assert!(p.matches("fino:"));
        assert!(!p.matches("internal:ffi"));
    }

    #[test]
    fn pattern_catchall_matches_everything() {
        let p = ImportPattern::parse("*");
        assert!(p.matches("fino:ffi"));
        assert!(p.matches("internal:x"));
        assert!(p.matches(""));
    }

    // ---------------------------------------------------------------------------
    // resolve_directive — last-match-wins semantics
    // ---------------------------------------------------------------------------

    #[test]
    fn resolve_returns_none_for_empty_rules() {
        assert!(resolve_directive(&[], None, "fino:ffi").is_none());
    }

    #[test]
    fn resolve_last_match_wins_over_earlier() {
        let rules = vec![
            rule("*", ImportDirective::Block),
            rule("fino:ffi", ImportDirective::Inherit),
        ];
        // Last rule (Exact allow) beats first (wildcard block)
        assert!(matches!(
            resolve_directive(&rules, None, "fino:ffi"),
            Some(ImportDirective::Inherit)
        ));
        // Wildcard applies for unmentioned specifier
        assert!(matches!(
            resolve_directive(&rules, None, "fino:net"),
            Some(ImportDirective::Block)
        ));
    }

    #[test]
    fn resolve_exact_wins_over_prefix_when_later() {
        let rules = vec![
            rule("fino:*", ImportDirective::Inherit),
            rule("fino:ffi", ImportDirective::Block),
        ];
        assert!(matches!(
            resolve_directive(&rules, None, "fino:ffi"),
            Some(ImportDirective::Block)
        ));
        assert!(matches!(
            resolve_directive(&rules, None, "fino:other"),
            Some(ImportDirective::Inherit)
        ));
    }

    #[test]
    fn resolve_from_clause_restricts_to_matching_importer() {
        let rules = vec![
            rule("internal:*", ImportDirective::Block),
            rule_from("fino:*", "internal:*", ImportDirective::Inherit),
        ];
        // fino:* importer — allowed
        assert!(matches!(
            resolve_directive(&rules, Some("fino:realm"), "internal:ffi"),
            Some(ImportDirective::Inherit)
        ));
        // user code importer — still blocked
        assert!(matches!(
            resolve_directive(&rules, Some("/app/main.ts"), "internal:ffi"),
            Some(ImportDirective::Block)
        ));
    }

    #[test]
    fn resolve_from_absent_matches_all_importers() {
        let rules = vec![rule("fino:ffi", ImportDirective::Block)];
        assert!(matches!(
            resolve_directive(&rules, Some("anything"), "fino:ffi"),
            Some(ImportDirective::Block)
        ));
        assert!(matches!(
            resolve_directive(&rules, None, "fino:ffi"),
            Some(ImportDirective::Block)
        ));
    }

    // ---------------------------------------------------------------------------
    // default_import_rules
    // ---------------------------------------------------------------------------

    #[test]
    fn default_rules_block_internal_for_user_code() {
        let rules = default_import_rules();
        assert!(matches!(
            resolve_directive(&rules, Some("/app/main.ts"), "internal:realm-native"),
            Some(ImportDirective::Block)
        ));
    }

    #[test]
    fn default_rules_grant_no_authority_by_importer_name() {
        let rules = default_import_rules();
        // Source, Facade and synthetic modules may carry builtin-looking names.
        for from in [
            "fino:realm",
            "fino:realm/source/1.ts",
            "internal:globals/global",
            "internal/bootstrap.mjs",
            "internal:bootstrap",
        ] {
            assert!(matches!(
                resolve_directive(&rules, Some(from), "internal:io/platform"),
                Some(ImportDirective::Block)
            ));
        }
    }

    #[test]
    fn import_authority_bypasses_only_its_grant() {
        assert!(ImportAuthority::Builtin.bypasses_block("internal:io/platform"));
        assert!(!ImportAuthority::User.bypasses_block("internal:parent-rpc"));
        assert!(ImportAuthority::FacadeRpc.bypasses_block("internal:parent-rpc"));
        assert!(!ImportAuthority::FacadeRpc.bypasses_block("internal:io/platform"));
        assert!(!ImportAuthority::FacadeRpc.bypasses_block("fino:ffi"));
        assert!(ImportAuthority::SyntheticDirect.bypasses_block("internal:synthetic-direct"));
        assert!(!ImportAuthority::SyntheticDirect.bypasses_block("internal:parent-rpc"));
        for authority in [
            ImportAuthority::User,
            ImportAuthority::Builtin,
            ImportAuthority::FacadeRpc,
            ImportAuthority::SyntheticDirect,
        ] {
            assert_eq!(
                ImportAuthority::from_code(authority.code() as i64),
                authority
            );
        }
        assert_eq!(ImportAuthority::from_code(99), ImportAuthority::User);
    }

    #[test]
    fn default_rules_do_not_restrict_fino_specifiers() {
        let rules = default_import_rules();
        // fino:* specifiers are not explicitly covered → fall through to BUILTINS
        assert!(resolve_directive(&rules, Some("/app/main.ts"), "fino:file").is_none());
    }

    #[test]
    fn ignoring_blocks_preserves_prior_remap_and_facade() {
        let mut rules = default_import_rules();
        rules.push(ImportRule {
            from: None,
            pattern: ImportPattern::Exact("internal:io/file".to_string()),
            directive: ImportDirective::Remap {
                target: "internal:guest/io/file".to_string(),
            },
        });
        rules.push(ImportRule {
            from: None,
            pattern: ImportPattern::CatchAll,
            directive: ImportDirective::Block,
        });
        assert!(matches!(
            resolve_directive(&rules, Some("fino:file"), "internal:io/file"),
            Some(ImportDirective::Block)
        ));
        assert!(matches!(
            resolve_directive_ignoring_blocks(&rules, Some("fino:file"), "internal:io/file"),
            Some(ImportDirective::Remap { target }) if target == "internal:guest/io/file"
        ));
        assert!(
            resolve_directive_ignoring_blocks(&rules, Some("fino:file"), "fino:bytes").is_none()
        );
    }
}
