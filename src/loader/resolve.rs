//! Specifier normalization, import-rule evaluation, lexical/case-sensitivity
//! authority checks, and host filesystem resolution.

use std::path::{Component, Path, PathBuf};

use crate::state::{ImportDirective, ImportPattern, ImportRule, get_state};

use super::throw_none;

/// The directive of the last rule matching any of `targets` for `from`.
///
/// The targets name one module (for example its path and file URL), so they
/// are evaluated together: an allow for one spelling survives a deny-all
/// baseline, and a later deny of any spelling covers its aliases.
fn last_directive<'a>(
    rules: &'a [ImportRule],
    from: Option<&str>,
    targets: &[&str],
    ignore_case: bool,
) -> Option<&'a ImportDirective> {
    rules
        .iter()
        .rev()
        .find(|rule| {
            rule.matches_importer(from)
                && targets.iter().any(|target| {
                    if ignore_case {
                        rule.pattern.matches_ignoring_case(target)
                    } else {
                        rule.pattern.matches(target)
                    }
                })
        })
        .map(|rule| &rule.directive)
}

/// Whether `rules` block any of `targets` for `from`, ignoring catch-all
/// `Block("*")` rules. Mirrors `narrowing_check`'s exemption for child-defined
/// private `Source`/`Facade` names outside the builtin and file namespaces.
fn blocked_ignoring_catchall(
    rules: &[ImportRule],
    from: Option<&str>,
    targets: &[&str],
    ignore_case: bool,
) -> bool {
    rules
        .iter()
        .rev()
        .find(|rule| {
            !(matches!(rule.pattern, ImportPattern::CatchAll)
                && matches!(rule.directive, ImportDirective::Block))
                && rule.matches_importer(from)
                && targets.iter().any(|target| {
                    if ignore_case {
                        rule.pattern.matches_ignoring_case(target)
                    } else {
                        rule.pattern.matches(target)
                    }
                })
        })
        .is_some_and(|rule| matches!(rule.directive, ImportDirective::Block))
}

/// Evaluate `rules` together with every ancestor layer in `layers` as an outer
/// conjunction (`parent allows AND child allows`).
///
/// If any ancestor layer blocks the target, the effective directive is
/// `Block` — preventing a child's `Inherit` rule (for example in another
/// letter case on a case-insensitive volume) from shadowing a parent `Block`.
/// The sole exception mirrors `narrowing_check`: a child's own `Source`,
/// `Facade`, or `Installed` rule for a private bare name outside builtin and
/// file namespaces is not blocked by an ancestor's catch-all `Block("*")`.
pub(super) fn effective_directive<'a>(
    rules: &'a [ImportRule],
    layers: &[usize],
    from: Option<&str>,
    targets: &[&str],
    ignore_case: bool,
) -> Option<&'a ImportDirective> {
    let full = last_directive(rules, from, targets, ignore_case);
    if matches!(full, Some(ImportDirective::Block)) {
        return full;
    }
    let private_override = matches!(
        full,
        Some(
            ImportDirective::Source { .. }
                | ImportDirective::Facade(..)
                | ImportDirective::Installed { .. }
        )
    ) && targets
        .iter()
        .all(|target| !crate::realm::authority::names_builtin_or_file(target));
    for &split in layers {
        let split = split.min(rules.len());
        let slice = &rules[..split];
        if matches!(
            last_directive(slice, from, targets, ignore_case),
            Some(ImportDirective::Block)
        ) {
            if private_override && !blocked_ignoring_catchall(slice, from, targets, ignore_case) {
                continue;
            }
            return Some(&ImportDirective::Block);
        }
    }
    full
}

/// Whether every path under the directory `dir` (spelled with a trailing `/`)
/// is blocked in `rules` or in any ancestor layer in `layers`.
pub(super) fn subtree_blocked_with_layers(
    rules: &[ImportRule],
    layers: &[usize],
    from: Option<&str>,
    dir: &str,
    ignore_case: bool,
) -> bool {
    if subtree_blocked(rules, from, dir, ignore_case) {
        return true;
    }
    layers.iter().any(|&split| {
        let split = split.min(rules.len());
        subtree_blocked(&rules[..split], from, dir, ignore_case)
    })
}

/// A string extending `prefix` by one character that none of `texts` uses at
/// that position, so it matches every prefix rule matching `prefix` and no
/// longer rule in `texts`. When `ignore_case` is true, also avoids any
/// character whose lowercased form is already in `used`.
fn fresh_extension(prefix: &str, texts: &[String], ignore_case: bool) -> String {
    let used: Vec<char> = texts
        .iter()
        .filter_map(|text| text.strip_prefix(prefix)?.chars().next())
        .collect();
    let next = (1u32..)
        .filter_map(char::from_u32)
        .find(|c| {
            !used.contains(c) && (!ignore_case || !c.to_lowercase().any(|lc| used.contains(&lc)))
        })
        .unwrap_or('\u{10FFFF}');
    format!("{prefix}{next}")
}

/// Whether every path strictly beneath the directory `dir` (spelled with a
/// trailing `/`) is blocked: a `Block` rule covers all of `dir` and every
/// equivalence class of paths beneath `dir` named by later non-`Block` rules
/// is still blocked by the full rule list. A walk may only pass through such a
/// directory's name when this is false.
pub(super) fn subtree_blocked(
    rules: &[ImportRule],
    from: Option<&str>,
    dir: &str,
    ignore_case: bool,
) -> bool {
    let applies = |rule: &ImportRule| rule.matches_importer(from);
    let covers_subtree = |rule: &ImportRule| {
        if matches!(rule.pattern, ImportPattern::Exact(_)) {
            return false;
        }
        if ignore_case {
            rule.pattern.matches_ignoring_case(dir)
        } else {
            rule.pattern.matches(dir)
        }
    };
    let Some(decider) = rules
        .iter()
        .rposition(|rule| applies(rule) && covers_subtree(rule))
    else {
        return false;
    };
    if !matches!(rules[decider].directive, ImportDirective::Block) {
        return false;
    }
    let dir = crate::state::fs_form(dir, false);
    let dir = if ignore_case {
        dir.to_lowercase()
    } else {
        dir.into_owned()
    };

    // Collect every applicable rule after `decider` whose pattern spells a
    // path beneath `dir`. Partitioning those patterns into finite probe points
    // (one per exact/prefix pattern plus a fresh extension of each prefix)
    // detects shadowed intermediate allows that a later Block re-closes.
    let mut tail_texts: Vec<String> = Vec::new();
    let mut has_allow = false;
    let mut candidate_patterns: Vec<(bool, String)> = Vec::new();
    for rule in &rules[decider + 1..] {
        if !applies(rule) {
            continue;
        }
        let (is_prefix, spelled) = match &rule.pattern {
            ImportPattern::Exact(value) => (false, crate::state::fs_form(value, false)),
            ImportPattern::Prefix(value) => (true, crate::state::fs_form(value, true)),
            ImportPattern::CatchAll => continue,
        };
        let norm = if ignore_case {
            spelled.to_lowercase()
        } else {
            spelled.into_owned()
        };
        if !norm.starts_with(&dir) {
            continue;
        }
        if !is_prefix && norm.len() == dir.len() {
            // An exact rule on `dir` itself does not open any path beneath it.
            continue;
        }
        if !matches!(rule.directive, ImportDirective::Block) {
            has_allow = true;
        }
        tail_texts.push(norm.clone());
        candidate_patterns.push((is_prefix, norm));
    }
    if !has_allow {
        return true;
    }
    let mut points: Vec<String> = Vec::with_capacity(candidate_patterns.len() * 2);
    for (is_prefix, norm) in candidate_patterns {
        if is_prefix {
            if norm.len() > dir.len() {
                points.push(norm.clone());
            }
            points.push(fresh_extension(&norm, &tail_texts, ignore_case));
        } else {
            points.push(norm);
        }
    }
    !points.iter().any(|point| {
        !matches!(
            last_directive(rules, from, &[point.as_str()], ignore_case),
            Some(ImportDirective::Block)
        )
    })
}

/// Interpret one `pathconf(_PC_CASE_SENSITIVE)` return value and errno:
/// - `>= 0`: `Some(res != 1)` so only an explicit `1` disables case folding;
/// - `< 0` with `ENOENT` or `ENOTDIR`: `None` (caller should walk up to parent);
/// - `< 0` with any other error (`EACCES`, `EPERM`, `EINVAL`, `ENOTSUP`, ...):
///   `Some(true)` (fail safe: treat as case-insensitive rather than adopting a
///   parent mount's case sensitivity).
#[cfg(any(target_os = "macos", test))]
pub(super) fn pathconf_result_folds_case(res: libc::c_long, errno: Option<i32>) -> Option<bool> {
    if res >= 0 {
        return Some(res != 1);
    }
    if matches!(errno, Some(libc::ENOENT | libc::ENOTDIR)) {
        return None;
    }
    Some(true)
}

/// Per-volume cache of `pathconf(_PC_CASE_SENSITIVE)` results keyed by `st_dev`.
/// Case sensitivity is an immutable property of each mounted volume on macOS.
#[cfg(target_os = "macos")]
fn dev_case_fold_cache() -> &'static std::sync::RwLock<std::collections::HashMap<libc::dev_t, bool>>
{
    static CACHE: std::sync::OnceLock<
        std::sync::RwLock<std::collections::HashMap<libc::dev_t, bool>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::RwLock::new(std::collections::HashMap::new()))
}

/// Whether the volume holding `path` (or its nearest existing ancestor)
/// compares names case-insensitively.
#[cfg(target_os = "macos")]
fn path_folds_case(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let mut probe = path;
    loop {
        let Ok(c_path) = std::ffi::CString::new(probe.as_os_str().as_bytes()) else {
            return true;
        };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        // Use `stat(2)` (following symlinks like `pathconf(2)`) to identify
        // the target volume's `st_dev` and hit the per-device cache.
        if unsafe { libc::stat(c_path.as_ptr(), &mut st) } == 0 {
            let dev = st.st_dev;
            if let Ok(cache) = dev_case_fold_cache().read()
                && let Some(&folds) = cache.get(&dev)
            {
                return folds;
            }
            // Per POSIX/macOS pathconf(2), an indeterminate -1 does not modify
            // errno, so clear thread-local errno before each call to avoid
            // re-reading a stale ENOENT from an earlier iteration or canonicalize.
            unsafe {
                *libc::__error() = 0;
            }
            let res = unsafe { libc::pathconf(c_path.as_ptr(), libc::_PC_CASE_SENSITIVE) };
            let errno = if res < 0 {
                let err = unsafe { *libc::__error() };
                (err != 0).then_some(err)
            } else {
                None
            };
            if let Some(folds) = pathconf_result_folds_case(res, errno) {
                if res >= 0
                    && let Ok(mut cache) = dev_case_fold_cache().write()
                {
                    cache.insert(dev, folds);
                }
                return folds;
            }
        } else {
            let err = unsafe { *libc::__error() };
            if !matches!(err, libc::ENOENT | libc::ENOTDIR) {
                return true;
            }
        }
        match probe.parent() {
            Some(parent) if parent != probe => probe = parent,
            _ => return true,
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn path_folds_case(_path: &Path) -> bool {
    false
}

/// Collapse `.`, `..`, and repeated `/` in an absolute path without touching
/// the filesystem.
fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(segment) => out.push(segment),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from("/")
    } else {
        out
    }
}

/// Normalized pre-symlink lexical candidate paths for `spec`, plus a variant
/// carrying `resolved`'s extension if `spec` omitted it. Checking these in
/// `checked_fs_path` ensures a block naming a symlinked directory (such as
/// `/tmp/*` on macOS or an aliased tree) holds even if the JS resolver is
/// tampered with.
pub(super) fn lexical_fs_candidates(
    spec: &str,
    referrer_dir: Option<&Path>,
    root: &Path,
    has_package_map: bool,
    resolved: &Path,
) -> Vec<PathBuf> {
    let raw = if spec.starts_with("./") || spec.starts_with("../") {
        referrer_dir.unwrap_or(root).join(spec)
    } else if spec.starts_with("file://") {
        match file_url_to_path(spec) {
            Ok(p) => p,
            Err(_) => return Vec::new(),
        }
    } else if spec.starts_with('/') {
        PathBuf::from(spec)
    } else if !has_package_map {
        root.join(spec)
    } else {
        return Vec::new();
    };
    let lexical = normalize_lexical_path(&raw);
    let mut candidates = vec![lexical.clone()];
    if let Some(ext) = resolved.extension().and_then(|e| e.to_str()) {
        let suffix = format!(".{}", ext.to_lowercase());
        if !lexical.to_string_lossy().to_lowercase().ends_with(&suffix) {
            let mut with_ext = lexical.into_os_string();
            with_ext.push(".");
            with_ext.push(ext);
            candidates.push(PathBuf::from(with_ext));
        }
    }
    candidates
}

/// Canonicalize `path` and return it unless `rules` (or any ancestor layer in
/// `layers`) block it under `path`, `canonical`, or any pre-symlink lexical
/// candidate in `lexical_candidates`, so a resolver cannot alias a blocked
/// file through a non-canonical spelling, a symlink, extension probing, or
/// case folding.
pub(super) fn checked_fs_path(
    rules: &[ImportRule],
    layers: &[usize],
    from: Option<&str>,
    path: PathBuf,
    lexical_candidates: &[PathBuf],
) -> Option<PathBuf> {
    let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
    let ignore_case = path_folds_case(&canonical)
        || path_folds_case(&path)
        || lexical_candidates.iter().any(|c| path_folds_case(c));
    if fs_path_blocked(rules, layers, from, &path, ignore_case)
        || fs_path_blocked(rules, layers, from, &canonical, ignore_case)
        || lexical_candidates
            .iter()
            .any(|candidate| fs_path_blocked(rules, layers, from, candidate, ignore_case))
    {
        return None;
    }
    Some(canonical)
}

/// Whether `rules` (or any ancestor layer in `layers`) block `path` (or its
/// file URL) for `from`.
fn fs_path_blocked(
    rules: &[ImportRule],
    layers: &[usize],
    from: Option<&str>,
    path: &Path,
    ignore_case: bool,
) -> bool {
    let url = file_url_from_path(path);
    let path_string = path.to_string_lossy();
    matches!(
        effective_directive(rules, layers, from, &[&path_string, &url], ignore_case),
        Some(ImportDirective::Block)
    )
}

/// Resolve a filesystem specifier to an absolute, canonical `PathBuf`.
///
/// Delegates to the JS `resolve_fn` callback registered by `internal:loader`.
/// Without it, resolution fails closed: there is no unchecked fallback.
/// The resolver runs in the importing Realm and may be tampered with, so its
/// answer is canonicalized and checked here under both spellings, pre-symlink
/// lexical candidates, and all ancestor rule layers.
pub(super) fn resolve_fs_specifier(
    scope: &mut v8::PinScope,
    spec: &str,
    referrer_dir: Option<&Path>,
    from: Option<&str>,
) -> Option<PathBuf> {
    let unattributed = if from.is_none() {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        let layers = st.entry_policy.effective_layers(st.import_rules.len());
        Some(crate::state::unattributed_rules_with_layers(
            &st.import_rules,
            &layers,
        ))
    } else {
        None
    };
    let (path, _) =
        resolve_fs_path_with_rules(scope, spec, referrer_dir, from, unattributed.clone());
    let path = path?;
    let lexical_candidates = {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        lexical_fs_candidates(
            spec,
            referrer_dir,
            &st.process_env.root,
            st.package_map_json.is_some(),
            &path,
        )
    };
    // A path and its file URL name the same target. Evaluate them together so
    // an explicit path allow survives a deny-all baseline, while later target
    // denies still cover relative, package and symlink aliases.
    let checked = if let Some((ref view, ref view_layers)) = unattributed {
        checked_fs_path(view, view_layers, None, path, &lexical_candidates)
    } else {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        let layers = st.entry_policy.effective_layers(st.import_rules.len());
        checked_fs_path(&st.import_rules, &layers, from, path, &lexical_candidates)
    };
    match checked {
        Some(path) => Some(path),
        // Name the specifier as written: the resolved or canonical path could
        // disclose where a blocked file lives.
        None => throw_none(
            scope,
            &format!("Import of '{spec}' is blocked in this Realm"),
        ),
    }
}

/// RAII guard restoring `FinoState::resolve_rules_override` when a scoped
/// resolution call finishes or throws.
struct ResolveRulesGuard {
    state: std::rc::Rc<std::cell::RefCell<crate::state::FinoState>>,
    prev: Option<crate::state::ResolveRulesOverride>,
}

impl ResolveRulesGuard {
    fn hit_block(&self) -> bool {
        self.state
            .borrow()
            .resolve_rules_override
            .as_ref()
            .is_some_and(|active| active.hit_block)
    }
}

impl Drop for ResolveRulesGuard {
    fn drop(&mut self) {
        self.state.borrow_mut().resolve_rules_override = self.prev.take();
    }
}

/// Resolve a filesystem specifier through the JS `resolve_fn` hook registered
/// by `internal:loader`. Fails closed when no resolver hook is installed.
/// When `rules_override` is `Some`, `importDirective` evaluates that rule view
/// for the duration of the call, and the returned bool reports whether
/// `importDirective` observed a `Block` directive during the call.
pub(super) fn resolve_fs_path_with_rules(
    scope: &mut v8::PinScope,
    spec: &str,
    referrer_dir: Option<&Path>,
    from: Option<&str>,
    rules_override: Option<(Vec<ImportRule>, Vec<usize>)>,
) -> (Option<PathBuf>, bool) {
    let state_rc = get_state(scope);
    let (resolve_fn, root) = {
        let st = state_rc.borrow();
        let resolve_fn = st.resolve_fn.as_ref().map(|f| v8::Local::new(scope, f));
        let root = st.process_env.root.clone();
        (resolve_fn, root)
    };

    let Some(func) = resolve_fn else {
        throw_none::<()>(
            scope,
            &format!("Cannot resolve '{spec}': the module resolver is not installed"),
        );
        return (None, false);
    };

    let guard = rules_override.map(|(rules, layers)| {
        let prev = state_rc.borrow_mut().resolve_rules_override.replace(
            crate::state::ResolveRulesOverride {
                rules,
                layers,
                hit_block: false,
            },
        );
        ResolveRulesGuard {
            state: state_rc.clone(),
            prev,
        }
    });

    let Some(root_str) = v8::String::new(scope, &root.to_string_lossy()) else {
        return (None, false);
    };
    let Some(spec_str) = v8::String::new(scope, spec) else {
        return (None, false);
    };
    let spec_val: v8::Local<v8::Value> = spec_str.into();
    let this = v8::undefined(scope).into();
    let dir_val: v8::Local<v8::Value> = referrer_dir
        .and_then(|d| v8::String::new(scope, &d.to_string_lossy()))
        .map(|s| s.into())
        .unwrap_or_else(|| v8::null(scope).into());
    let from_val: v8::Local<v8::Value> = from
        .and_then(|f| v8::String::new(scope, f))
        .map(|s| s.into())
        .unwrap_or_else(|| v8::null(scope).into());
    let result = func
        .call(scope, this, &[spec_val, dir_val, root_str.into(), from_val])
        .and_then(|r| r.to_string(scope))
        .map(|s| PathBuf::from(s.to_rust_string_lossy(scope)));
    let hit_block = guard.as_ref().is_some_and(ResolveRulesGuard::hit_block);
    (result, hit_block)
}

// ---------------------------------------------------------------------------
// Path & identity helpers
// ---------------------------------------------------------------------------

pub(super) fn source_specifier_path(specifier: &str) -> Option<PathBuf> {
    if specifier.starts_with("file://") {
        return file_url_to_path(specifier).ok();
    }
    if specifier.starts_with('/') {
        return Some(PathBuf::from(specifier));
    }
    None
}

/// Identity a module presents as an importer: its builtin or rule-defined
/// specifier, or the file URL it was loaded from.
pub(crate) fn module_identity(st: &crate::state::FinoState, script_id: i32) -> Option<String> {
    st.builtin_specifiers.get(&script_id).cloned().or_else(|| {
        st.module_paths
            .get(&script_id)
            .map(|p| file_url_from_path(p))
    })
}

pub(super) fn file_url_to_path(specifier: &str) -> Result<PathBuf, String> {
    let rest = specifier
        .strip_prefix("file://")
        .ok_or_else(|| "Invalid file URL: missing file:// scheme".to_string())?;
    let path = if rest.starts_with('/') {
        rest
    } else if rest.starts_with("localhost/") {
        &rest["localhost".len()..]
    } else {
        return Err("Invalid file URL: non-local hosts are not supported".to_string());
    };
    Ok(PathBuf::from(percent_decode_file_url_path(path)?))
}

pub(super) fn file_url_from_path(path: &Path) -> String {
    let mut url = String::from("file://");
    for byte in path.to_string_lossy().as_bytes() {
        match *byte {
            b'/' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' | b'-' | b'.' | b'_' | b'~' => {
                url.push(*byte as char);
            }
            _ => {
                url.push('%');
                url.push(hex_digit(byte >> 4));
                url.push(hex_digit(byte & 0x0f));
            }
        }
    }
    url
}

fn percent_decode_file_url_path(path: &str) -> Result<String, String> {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("Invalid file URL: malformed percent escape".to_string());
            }
            let hi = hex_value(bytes[i + 1])
                .ok_or_else(|| "Invalid file URL: malformed percent escape".to_string())?;
            let lo = hex_value(bytes[i + 2])
                .ok_or_else(|| "Invalid file URL: malformed percent escape".to_string())?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "Invalid file URL: decoded path is not UTF-8".to_string())
}

fn hex_digit(value: u8) -> char {
    match value {
        0..=9 => (b'0' + value) as char,
        10..=15 => (b'A' + value - 10) as char,
        _ => unreachable!(),
    }
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}
