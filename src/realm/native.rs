//! `internal:realm-native` — parent-side Realm operations.
//!
//! Exposes the JS API used by the parent context to create, step, and terminate
//! embedded and process-sandbox child Realms. Reactor-pooled Realms use
//! `internal:scheduler-native`.

use ::libc;
use ::v8;

#[cfg(target_os = "linux")]
use super::thread;
use super::{message, process, transit};
use crate::state::{ImportRule, get_state, resolve_directive};

pub fn create_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let export_names: Vec<v8::Local<v8::String>> = [
        // Linux sandbox realm
        "createSandboxContext",
        "stepSandboxContext",
        "forceSandboxContext",
        "sandboxPortSend",
        "sandboxPortRecv",
        "getSandboxPortWakeReadFd",
        "getSandboxCompletionFd",
        // Process realm
        "createProcessContext",
        "stepProcessContext",
        "processPortSend",
        "processPortRecv",
        "getProcessSocketFd",
        "getProcessCompletionFd",
        "killProcessContext",
        // Child Realm authorization
        "mintEntryToken",
        "importAsUser",
    ]
    .iter()
    .map(|n| v8::String::new(scope, n).unwrap())
    .collect();

    let module_name = v8::String::new(scope, "internal:realm-native").unwrap();
    v8::Module::create_synthetic_module(scope, module_name, &export_names, eval_steps)
}

fn eval_steps<'a>(
    context: v8::Local<'a, v8::Context>,
    module: v8::Local<'a, v8::Module>,
) -> Option<v8::Local<'a, v8::Value>> {
    v8::callback_scope!(unsafe let scope, context);

    crate::set_fn!(
        scope,
        module,
        "createSandboxContext",
        create_sandbox_context
    );
    crate::set_fn!(scope, module, "stepSandboxContext", step_sandbox_context);
    crate::set_fn!(scope, module, "forceSandboxContext", force_sandbox_context);
    crate::set_fn!(scope, module, "sandboxPortSend", sandbox_port_send);
    crate::set_fn!(scope, module, "sandboxPortRecv", sandbox_port_recv);
    crate::set_fn!(
        scope,
        module,
        "getSandboxPortWakeReadFd",
        get_sandbox_port_wake_read_fd
    );
    crate::set_fn!(
        scope,
        module,
        "getSandboxCompletionFd",
        get_sandbox_completion_fd
    );
    crate::set_fn!(
        scope,
        module,
        "createProcessContext",
        create_process_context
    );
    crate::set_fn!(scope, module, "stepProcessContext", step_process_context);
    crate::set_fn!(scope, module, "processPortSend", process_port_send);
    crate::set_fn!(scope, module, "processPortRecv", process_port_recv);
    crate::set_fn!(scope, module, "getProcessSocketFd", get_process_socket_fd);
    crate::set_fn!(
        scope,
        module,
        "getProcessCompletionFd",
        get_process_completion_fd
    );
    crate::set_fn!(scope, module, "killProcessContext", kill_process_context);
    crate::set_fn!(scope, module, "mintEntryToken", mint_entry_token);
    crate::set_fn!(scope, module, "importAsUser", import_as_user);

    Some(v8::undefined(scope).into())
}

// ---------------------------------------------------------------------------
// Child Realm authorization: rules, entry tokens, and the entry importer
// ---------------------------------------------------------------------------

/// A failure while reading child rules: either a JavaScript exception is
/// already pending on the scope, or a message the caller should throw.
pub(crate) enum ChildRulesError {
    Thrown,
    Message(String),
}

impl From<String> for ChildRulesError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl ChildRulesError {
    /// Throw `prefix: message` unless an exception is already pending.
    pub(crate) fn throw(self, scope: &mut v8::PinScope, prefix: &str) {
        if let Self::Message(message) = self {
            crate::v8util::throw_error(scope, &format!("{prefix}: {message}"));
        }
    }
}

/// Read a child rule array (or the legacy JSON string form) exactly once.
///
/// Rule objects cross the native call directly; serde converts them into the
/// Rust representation that is then checked and used, so no later read of a
/// JavaScript getter or `toJSON` can change what was authorized.
fn parse_child_rules(
    scope: &mut v8::PinScope,
    rules_arg: v8::Local<v8::Value>,
) -> Result<Vec<ImportRule>, ChildRulesError> {
    if rules_arg.is_null_or_undefined() {
        return Ok(Vec::new());
    }
    let json = if rules_arg.is_string() {
        rules_arg.to_string(scope)
    } else {
        v8::json::stringify(scope, rules_arg)
    };
    let Some(json) = json else {
        return Err(ChildRulesError::Thrown);
    };
    let json = json.to_rust_string_lossy(scope);
    if json.is_empty() || json == "null" {
        return Ok(Vec::new());
    }
    serde_json::from_str(&json)
        .map_err(|e| ChildRulesError::Message(format!("invalid import rules JSON: {e}")))
}

/// Intersection of the import map's exact, prefix and catch-all patterns.
fn intersect_pattern(
    a: &crate::state::ImportPattern,
    b: &crate::state::ImportPattern,
) -> Option<crate::state::ImportPattern> {
    use crate::state::ImportPattern::*;
    match (a, b) {
        (CatchAll, _) => Some(b.clone()),
        (_, CatchAll) => Some(a.clone()),
        (Exact(value), _) if b.matches(value) => Some(a.clone()),
        (_, Exact(value)) if a.matches(value) => Some(b.clone()),
        (Prefix(a), Prefix(b)) if a.starts_with(b) => Some(Prefix(a.clone())),
        (Prefix(a), Prefix(b)) if b.starts_with(a) => Some(Prefix(b.clone())),
        _ => None,
    }
}

/// One specifier inside `pattern`, used to probe the parent's effective policy.
fn representative(pattern: &crate::state::ImportPattern) -> &str {
    use crate::state::ImportPattern::*;
    match pattern {
        Exact(value) => value,
        Prefix(prefix) => prefix,
        CatchAll => "x:__narrowing_probe__",
    }
}

/// Inherit selects the parent's effective policy, not the host's native module.
/// Clip the parent rule list to this child rule's scope, preserving ordering and
/// referrer restrictions. This also prevents inherit-all from erasing providers.
fn append_inherited(merged: &mut Vec<ImportRule>, parent: &[ImportRule], child: &ImportRule) {
    use crate::state::ImportPattern;
    if child.from.is_none() && matches!(child.pattern, ImportPattern::CatchAll) {
        // This rule supersedes every preceding child rule. Do not duplicate the
        // full parent map at each generation of an ordinary Realm tree.
        *merged = parent.to_vec();
        return;
    }
    merged.push(child.clone());
    for rule in parent {
        let Some(pattern) = intersect_pattern(&child.pattern, &rule.pattern) else {
            continue;
        };
        let Some(from) = intersect_pattern(
            child.from.as_ref().unwrap_or(&ImportPattern::CatchAll),
            rule.from.as_ref().unwrap_or(&ImportPattern::CatchAll),
        ) else {
            continue;
        };
        merged.push(ImportRule {
            pattern,
            from: if matches!(from, ImportPattern::CatchAll) {
                None
            } else {
                Some(from)
            },
            directive: rule.directive.clone(),
        });
    }
}

/// Specifiers whose modules builtins import. Defining or redirecting one would
/// hand builtin code a module authored by the rule's writer.
fn names_builtin_or_file(spec: &str) -> bool {
    spec.starts_with("fino:")
        || spec.starts_with("internal:")
        || spec.starts_with("internal/")
        || spec.starts_with("file:")
        || spec.starts_with('/')
}

/// Whether `pattern` can match an `internal:*` specifier.
fn covers_internal(pattern: &crate::state::ImportPattern) -> bool {
    use crate::state::ImportPattern::*;
    match pattern {
        Exact(value) => value.starts_with("internal:"),
        Prefix(prefix) => {
            prefix.starts_with("internal:") || "internal:".starts_with(prefix.as_str())
        }
        CatchAll => true,
    }
}

/// Whether a `from` pattern can select a builtin importer (`fino:*`,
/// `internal:*`, or the child bootstrap), as opposed to user modules.
fn from_selects_builtins(pattern: &crate::state::ImportPattern) -> bool {
    use crate::state::ImportPattern::*;
    match pattern {
        Exact(value) => {
            names_builtin_or_file(value) && !value.starts_with("file:") && !value.starts_with('/')
        }
        Prefix(prefix) => ["fino:", "internal:", "internal/"]
            .iter()
            .any(|ns| prefix.starts_with(ns) || ns.starts_with(prefix.as_str())),
        // An unscoped rule; equivalent to omitting `from`.
        CatchAll => false,
    }
}

/// Rules only a builtin may author, through an entry token: they redirect or
/// replace private modules, or target builtin importers specifically.
fn check_unprivileged(rule: &ImportRule) -> Result<(), String> {
    use crate::state::ImportDirective;
    if matches!(
        rule.directive,
        ImportDirective::Block | ImportDirective::Inherit
    ) {
        return Ok(());
    }
    if rule.from.as_ref().is_some_and(from_selects_builtins) {
        return Err(format!(
            "child import rule scoped from builtin importer {:?} requires builtin authority",
            rule.from
        ));
    }
    if covers_internal(&rule.pattern) {
        return Err(format!(
            "child import rule ({:?}) replaces private builtins and requires builtin authority",
            rule.pattern
        ));
    }
    match &rule.directive {
        ImportDirective::Remap { target } if target.starts_with("internal:") => Err(format!(
            "child Remap to private builtin '{target}' requires builtin authority"
        )),
        ImportDirective::Facade(spec) if spec.specifier.starts_with("internal:") => Err(format!(
            "Facade specifier '{}' names a private builtin",
            spec.specifier
        )),
        ImportDirective::Installed { .. } => {
            Err("installed-module rules are created only by SyntheticModule".to_string())
        }
        _ => Ok(()),
    }
}

/// Capability-narrowing check for a single child rule.
///
/// For every parent `Block` rule, probe a specifier in the intersection of its
/// pattern and the child's. If the parent's last-match-wins resolution there is
/// still `Block`, the child is attempting to escalate. A `source` or Facade
/// rule defining one exact name outside the builtin and file namespaces is
/// exempt: its module is authored by the child and runs with the child's
/// authority, so it re-grants nothing the parent denied.
fn narrowing_check(
    parent_rules: &[crate::state::ImportRule],
    child_rule: &crate::state::ImportRule,
) -> Result<(), String> {
    use crate::state::{ImportDirective, ImportPattern};

    let defines_private_name = matches!(
        child_rule.directive,
        ImportDirective::Source { .. } | ImportDirective::Facade(..)
    ) && matches!(&child_rule.pattern, ImportPattern::Exact(name) if !names_builtin_or_file(name));

    if !defines_private_name {
        for parent_rule in parent_rules {
            if !matches!(parent_rule.directive, ImportDirective::Block) {
                continue;
            }
            let Some(overlap) = intersect_pattern(&parent_rule.pattern, &child_rule.pattern) else {
                continue;
            };
            let repr = representative(&overlap);
            let from = match &parent_rule.from {
                Some(ImportPattern::Exact(from)) => Some(from.as_str()),
                _ => None,
            };
            if matches!(
                resolve_directive(parent_rules, from, repr),
                Some(ImportDirective::Block)
            ) {
                return Err(format!(
                    "child import rule ({:?}) escalates past parent block on '{repr}'",
                    child_rule.pattern
                ));
            }
        }
    }

    // A Remap target must not itself resolve to a parent-blocked specifier.
    if let ImportDirective::Remap { target } = &child_rule.directive {
        let target_dir = resolve_directive(parent_rules, None, target);
        if matches!(target_dir, Some(ImportDirective::Block)) {
            return Err(format!(
                "child Remap to '{target}' escalates past parent block on that specifier"
            ));
        }
    }

    Ok(())
}

/// Merge child rules after the parent's so last-match-wins lets the child
/// override any pattern it names. `Inherit` selects the parent's effective
/// policy within its scope. The first `privileged` rules were authorized by a
/// builtin's entry token and skip validation; every later rule must narrow the
/// parent and may not touch private builtins.
pub(crate) fn merge_child_rules(
    parent_rules: &[ImportRule],
    child_rules: Vec<ImportRule>,
    privileged: usize,
) -> Result<Vec<ImportRule>, String> {
    use crate::state::ImportDirective;

    let mut merged = parent_rules.to_vec();
    for (index, rule) in child_rules.into_iter().enumerate() {
        if matches!(rule.directive, ImportDirective::Inherit) {
            append_inherited(&mut merged, parent_rules, &rule);
            continue;
        }
        if index >= privileged {
            check_unprivileged(&rule)?;
            if !matches!(rule.directive, ImportDirective::Block) {
                narrowing_check(parent_rules, &rule)?;
            }
        }
        merged.push(rule);
    }
    Ok(merged)
}

/// Identity of the innermost non-builtin module on the JavaScript stack: the
/// code that asked a builtin to create a Realm. Builtin frames are skipped by
/// their recorded authority, which user code cannot change.
fn creator_identity(scope: &mut v8::PinScope) -> Result<Option<String>, String> {
    const FRAME_LIMIT: usize = 512;
    let Some(trace) = v8::StackTrace::current_stack_trace(scope, FRAME_LIMIT) else {
        return Ok(None);
    };
    let count = trace.get_frame_count();
    let state_rc = get_state(scope);
    for index in 0..count {
        let Some(frame) = trace.get_frame(scope, index) else {
            continue;
        };
        let Ok(id) = i32::try_from(frame.get_script_id()) else {
            continue;
        };
        let st = state_rc.borrow();
        if st.module_authority.get(&id) == Some(&crate::state::ImportAuthority::Builtin) {
            continue;
        }
        return Ok(crate::loader::module_identity(&st, id));
    }
    if count >= FRAME_LIMIT {
        return Err("cannot identify the Realm's creator: the stack is too deep".to_string());
    }
    Ok(None)
}

/// Authorize a child Realm's entry and rules, returning the merged rules and
/// the policy its bootstrap uses to import the entry.
///
/// Without a token the child's rules are fully validated and the entry is
/// imported as the creating module would import it. A token minted by a
/// builtin (`mintEntryToken`) is spent here: the entry must match and the
/// child rules must begin with exactly the rules it authorized.
pub(crate) fn authorize_child(
    scope: &mut v8::PinScope,
    entry: &str,
    rules_arg: v8::Local<v8::Value>,
    token_arg: v8::Local<v8::Value>,
) -> Result<(Vec<ImportRule>, crate::state::EntryPolicy), ChildRulesError> {
    let child_rules = parse_child_rules(scope, rules_arg)?;
    let token = if token_arg.is_null_or_undefined() {
        None
    } else {
        let Some(id) = token_arg.to_string(scope) else {
            return Err(ChildRulesError::Thrown);
        };
        Some(id.to_rust_string_lossy(scope))
    };
    let state_rc = get_state(scope);
    let parent_rules = state_rc.borrow().import_rules.clone();
    let privileged = match token {
        None => None,
        Some(id) => {
            let grant = state_rc
                .borrow_mut()
                .entry_tokens
                .remove(&id)
                .ok_or_else(|| "unknown or spent entry token".to_string())?;
            if grant.entry != entry {
                return Err("entry token was minted for a different entry"
                    .to_string()
                    .into());
            }
            if child_rules.len() < grant.rules.len()
                || child_rules[..grant.rules.len()] != grant.rules[..]
            {
                return Err("entry token was minted for different import rules"
                    .to_string()
                    .into());
            }
            Some(grant.rules.len())
        }
    };
    let merged = merge_child_rules(&parent_rules, child_rules, privileged.unwrap_or(0))?;
    let policy = crate::state::EntryPolicy {
        trusted: privileged.is_some(),
        inherited_rules: parent_rules.len(),
        importer: if privileged.is_some() {
            None
        } else {
            creator_identity(scope)?
        },
    };
    Ok((merged, policy))
}

/// `mintEntryToken(entry, rules)` — grant one Realm creation from `entry` whose
/// child rules begin with exactly `rules`, both checked by the loader rather
/// than by the caller. Only builtins can import this module; the returned id is
/// random, single-use, and valid only in this Realm.
fn mint_entry_token(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(entry) = args.get(0).to_string(scope) else {
        return;
    };
    let entry = entry.to_rust_string_lossy(scope);
    let rules = match parse_child_rules(scope, args.get(1)) {
        Ok(rules) => rules,
        Err(error) => {
            error.throw(scope, "mintEntryToken");
            return;
        }
    };
    let mut bytes = [0u8; 16];
    if unsafe { libc::getentropy(bytes.as_mut_ptr().cast(), bytes.len()) } != 0 {
        crate::v8util::throw_error(scope, "mintEntryToken: no entropy available");
        return;
    }
    let id: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    get_state(scope)
        .borrow_mut()
        .entry_tokens
        .insert(id.clone(), crate::state::EntryToken { entry, rules });
    let Some(value) = v8::String::new(scope, &id) else {
        return;
    };
    rv.set(value.into());
}

/// `importAsUser(specifier)` — dynamically import a caller-named module with
/// user authority and no referrer, so the builtin performing the import lends
/// it none of its own authority.
fn import_as_user(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(spec) = args.get(0).to_string(scope) else {
        return;
    };
    let spec = spec.to_rust_string_lossy(scope);
    if let Some(promise) =
        crate::loader::import_with_authority(scope, &spec, crate::state::ImportAuthority::User)
    {
        rv.set(promise.into());
    }
}

/// Resolve the package map JSON for a child realm.
///
/// If the child's root differs from the parent's, re-read `.fino/package-map.json`
/// from the child's root. Otherwise inherit the parent's already-loaded value.
pub(crate) fn resolve_child_package_map(
    scope: &mut v8::PinScope,
    child_root: &std::path::Path,
) -> Option<String> {
    let parent_root = get_state(scope).borrow().process_env.root.clone();
    if child_root != parent_root {
        let map_path = child_root.join(".fino/package-map.json");
        std::fs::read_to_string(&map_path).ok()
    } else {
        get_state(scope).borrow().package_map_json.clone()
    }
}

// ---------------------------------------------------------------------------
// Same-Isolate child realm callbacks
// ---------------------------------------------------------------------------

/// Read an optional string argument: `undefined`/`null` → `None`.
fn optional_string_arg(scope: &mut v8::PinScope, arg: v8::Local<v8::Value>) -> Option<String> {
    if arg.is_undefined() || arg.is_null() {
        None
    } else {
        arg.to_string(scope).map(|s| s.to_rust_string_lossy(scope))
    }
}

// ---------------------------------------------------------------------------
// Linux sandbox realm callbacks
// ---------------------------------------------------------------------------

/// Spawn a fixed-thread Linux sandbox Realm.
fn create_sandbox_context(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (&args, &mut rv);
        let msg =
            v8::String::new(scope, "createSandboxContext: sandbox Realms require Linux").unwrap();
        let exception = v8::Exception::error(scope, msg);
        scope.throw_exception(exception);
    }

    #[cfg(target_os = "linux")]
    {
        let mut process_env = get_state(scope).borrow().process_env.clone();
        let root = args
            .get(0)
            .to_string(scope)
            .map(|s| s.to_rust_string_lossy(scope))
            .unwrap_or_default();
        if !root.is_empty() {
            process_env.root = std::path::PathBuf::from(root);
        }
        let Some(entry_path) = args.get(1).to_string(scope) else {
            return;
        };
        let entry_path = entry_path.to_rust_string_lossy(scope);
        let (import_rules, entry_policy) =
            match authorize_child(scope, &entry_path, args.get(2), args.get(5)) {
                Ok(authorized) => authorized,
                Err(error) => {
                    error.throw(scope, "createSandboxContext");
                    return;
                }
            };
        let package_map_json = resolve_child_package_map(scope, &process_env.root);
        let realm_data = optional_string_arg(scope, args.get(3));
        let realm_bootstrap_data = optional_string_arg(scope, args.get(4));
        let handle = match thread::spawn_sandbox_realm(thread::SpawnConfig {
            process_env,
            entry_path,
            entry_policy,
            import_rules,
            package_map_json,
            realm_data,
            realm_bootstrap_data,
        }) {
            Ok(handle) => handle,
            Err(error) => {
                let msg =
                    v8::String::new(scope, &format!("createSandboxContext: {error}")).unwrap();
                let exception = v8::Exception::error(scope, msg);
                scope.throw_exception(exception);
                return;
            }
        };
        let idx = {
            let state_rc = get_state(scope);
            let mut state = state_rc.borrow_mut();
            let idx = state.sandbox_contexts.len();
            state.sandbox_contexts.push(Some(handle));
            idx
        };
        rv.set(v8::Integer::new(scope, idx as i32).into());
    }
}

/// Report whether a sandbox Realm thread is still running.
fn step_sandbox_context(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let state_rc = get_state(scope);
    let (running, error) = {
        let state = state_rc.borrow();
        let realm = state
            .sandbox_contexts
            .get(handle)
            .and_then(|slot| slot.as_ref());
        let running = realm
            .map(|realm| !realm.done.load(std::sync::atomic::Ordering::Acquire))
            .unwrap_or(false);
        let error = if running {
            None
        } else {
            realm.and_then(|realm| realm.error.lock().ok()?.clone())
        };
        (running, error)
    };
    if !running {
        if let Some(slot) = state_rc.borrow_mut().sandbox_contexts.get_mut(handle) {
            *slot = None;
        }
        if let Some(error) = error {
            let msg = v8::String::new(scope, &error)
                .unwrap_or_else(|| v8::String::new(scope, "sandbox realm error").unwrap());
            let exception = v8::Exception::error(scope, msg);
            scope.throw_exception(exception);
            return;
        }
    }
    rv.set(v8::Boolean::new(scope, running).into());
}

/// Force V8 to terminate JavaScript running on a sandbox Realm thread.
fn force_sandbox_context(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let isolate_handle = {
        let state_rc = get_state(scope);
        let state = state_rc.borrow();
        let realm = state
            .sandbox_contexts
            .get(handle)
            .and_then(|slot| slot.as_ref());
        if let Some(realm) = realm {
            realm
                .force_requested
                .store(true, std::sync::atomic::Ordering::Release);
        }
        realm.and_then(|realm| realm.isolate_handle.lock().ok()?.clone())
    };
    if let Some(isolate_handle) = isolate_handle {
        isolate_handle.terminate_execution();
    }
}

fn sandbox_port_send(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let Some(message) = message::build_message_from_args(
        scope,
        "sandboxPortSend",
        args.get(1),
        args.get(2),
        args.get(3),
        args.get(4),
    ) else {
        return;
    };
    let transport = {
        let state_rc = get_state(scope);
        let state = state_rc.borrow();
        state
            .sandbox_contexts
            .get(handle)
            .and_then(|slot| slot.as_ref())
            .map(|realm| message::SendTransport {
                tx: realm.tx.clone(),
                wake_write: Some(realm.child_wake_write),
            })
    };
    if let Some(transport) = transport {
        message::send_message(&transport, message);
    }
}

fn sandbox_port_recv(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let messages = {
        let state_rc = get_state(scope);
        let state = state_rc.borrow();
        let transport = state
            .sandbox_contexts
            .get(handle)
            .and_then(|slot| slot.as_ref())
            .map(|realm| message::RecvTransport {
                rx: &realm.rx,
                wake_read: Some(realm.parent_wake_read),
            });
        transport
            .map(|transport| message::recv_messages(&transport))
            .unwrap_or_default()
    };
    rv.set(transit::build_message_array(scope, messages).into());
}

fn get_sandbox_port_wake_read_fd(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let state_rc = get_state(scope);
    let state = state_rc.borrow();
    let fd = state
        .sandbox_contexts
        .get(handle)
        .and_then(|slot| slot.as_ref())
        .map(|realm| realm.parent_wake_read)
        .unwrap_or(-1);
    rv.set(v8::Integer::new(scope, fd).into());
}

// ---------------------------------------------------------------------------
// Process realm callbacks
// ---------------------------------------------------------------------------

/// JS: `createProcessContext(root, entryPath, serializedRules) -> number`
fn create_process_context(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let root_arg = args.get(0);
    let entry_arg = args.get(1);
    let rules_arg = args.get(2);

    let mut process_env = get_state(scope).borrow().process_env.clone();
    let root_s = root_arg
        .to_string(scope)
        .map(|s| s.to_rust_string_lossy(scope))
        .unwrap_or_default();
    if !root_s.is_empty() {
        process_env.root = std::path::PathBuf::from(root_s);
    }

    let Some(entry_path) = entry_arg.to_string(scope) else {
        return;
    };
    let entry_path = entry_path.to_rust_string_lossy(scope);

    let (import_rules, entry_policy) =
        match authorize_child(scope, &entry_path, rules_arg, args.get(6)) {
            Ok(authorized) => authorized,
            Err(error) => {
                error.throw(scope, "createProcessContext");
                return;
            }
        };

    let package_map_json = resolve_child_package_map(scope, &process_env.root);

    // Optional watch flag (4th arg), realm data JSON (5th arg), and bootstrap metadata (6th arg)
    let watch_mode = args.get(3).boolean_value(scope);
    let realm_data = optional_string_arg(scope, args.get(4));
    let realm_bootstrap_data = optional_string_arg(scope, args.get(5));

    let spawn_args = process::SpawnArgs {
        process_env,
        entry_path,
        entry_policy,
        import_rules,
        package_map_json,
        watch_mode,
        realm_data,
        realm_bootstrap_data,
    };
    let handle = match process::spawn_process_realm(spawn_args) {
        Ok(h) => h,
        Err(e) => {
            let msg = v8::String::new(scope, &format!("createProcessContext: {e}")).unwrap();
            let exc = v8::Exception::error(scope, msg);
            scope.throw_exception(exc);
            return;
        }
    };

    let idx = {
        let state_rc = get_state(scope);
        let mut st = state_rc.borrow_mut();
        let i = st.process_contexts.len();
        st.process_contexts.push(Some(handle));
        i
    };
    rv.set(v8::Integer::new(scope, idx as i32).into());
}

/// JS: `stepProcessContext(handle: number) -> boolean`
fn step_process_context(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let state_rc = get_state(scope);

    let (still_running, reload_requested, maybe_err) = {
        let st = state_rc.borrow();
        let h = st.process_contexts.get(handle).and_then(|s| s.as_ref());
        let running = h
            .map(|h| !h.done.load(std::sync::atomic::Ordering::Acquire))
            .unwrap_or(false);
        let reload = if !running {
            h.map(|h| {
                h.reload_requested
                    .load(std::sync::atomic::Ordering::Acquire)
            })
            .unwrap_or(false)
        } else {
            false
        };
        let err = if !running {
            h.and_then(|h| h.error.lock().ok()?.clone())
        } else {
            None
        };
        (running, reload, err)
    };

    if !still_running {
        // Release the handle slot so ProcessRealmHandle is dropped (closes socket, waitpid).
        if let Some(slot) = state_rc.borrow_mut().process_contexts.get_mut(handle) {
            *slot = None;
        }
        if let Some(err_msg) = maybe_err {
            let msg = v8::String::new(scope, &err_msg)
                .unwrap_or_else(|| v8::String::new(scope, "process realm error").unwrap());
            let exc = v8::Exception::error(scope, msg);
            scope.throw_exception(exc);
            return;
        }
        if reload_requested {
            rv.set(v8::null(scope).into());
            return;
        }
    }
    rv.set(v8::Boolean::new(scope, still_running).into());
}

/// JS: `processPortSend(handle, header, bytes, stores?) -> void`
fn process_port_send(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let Some(mut message) = message::build_message_from_args(
        scope,
        "processPortSend",
        args.get(1),
        args.get(2),
        args.get(3),
        v8::undefined(scope).into(),
    ) else {
        return;
    };
    // Process realms do not support port transfer.
    message.transfer_ports = Vec::new();
    let transport = {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        st.process_contexts
            .get(handle)
            .and_then(|s| s.as_ref())
            .map(|h| message::SendTransport {
                tx: h.tx.clone(),
                wake_write: None,
            })
    };
    if let Some(transport) = transport {
        message::send_message(&transport, message);
    }
}

/// JS: `processPortRecv(handle: number) -> [Uint8Array, ...Uint8Array[]][]`
fn process_port_recv(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;

    let messages = {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        let transport = st
            .process_contexts
            .get(handle)
            .and_then(|s| s.as_ref())
            .map(|h| message::RecvTransport {
                rx: &h.rx,
                wake_read: Some(h.parent_wake_read),
            });
        transport
            .map(|transport| message::recv_messages(&transport))
            .unwrap_or_default()
    };

    rv.set(transit::build_message_array(scope, messages).into());
}

/// JS: `getProcessSocketFd(handle: number) -> number`
fn get_process_socket_fd(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let state_rc = get_state(scope);
    let st = state_rc.borrow();
    let fd = st
        .process_contexts
        .get(handle)
        .and_then(|s| s.as_ref())
        .map(|h| h.parent_wake_read)
        .unwrap_or(-1);
    rv.set(v8::Integer::new(scope, fd).into());
}

/// JS: `killProcessContext(handle: number): void`
///
/// Force-kills an isolated process Realm. The reader bridge retains ownership
/// of `waitpid`, so the normal step path observes and releases the reaped
/// handle. Missing or already-exited handles are harmless.
/// JS: `getSandboxCompletionFd(handle) -> number`
///
/// Descriptor that becomes readable once a sandbox Realm's thread has finished,
/// so a parent realm waits for completion instead of polling the done flag.
fn get_sandbox_completion_fd(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let state_rc = get_state(scope);
    let fd = state_rc
        .borrow()
        .sandbox_contexts
        .get(handle)
        .and_then(|slot| slot.as_ref())
        .map(|realm| realm.completion_wake_read)
        .unwrap_or(-1);
    rv.set(v8::Integer::new(scope, fd).into());
}

/// JS: `getProcessCompletionFd(handle) -> number`
///
/// Descriptor that becomes readable once the child process has exited, so a
/// parent realm can wait for completion instead of polling the done flag.
fn get_process_completion_fd(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let state_rc = get_state(scope);
    let fd = state_rc
        .borrow()
        .process_contexts
        .get(handle)
        .and_then(|slot| slot.as_ref())
        .map(|h| h.completion_wake_read)
        .unwrap_or(-1);
    rv.set(v8::Integer::new(scope, fd).into());
}

fn kill_process_context(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let pid = {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        st.process_contexts
            .get(handle)
            .and_then(|slot| slot.as_ref())
            .filter(|process| !process.done.load(std::sync::atomic::Ordering::Acquire))
            .map(|process| process.child_pid)
    };
    if let Some(pid) = pid {
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{ImportDirective, ImportPattern, ImportRule};

    fn rule(pattern: &str, directive: ImportDirective) -> ImportRule {
        ImportRule {
            from: None,
            pattern: ImportPattern::parse(pattern),
            directive,
        }
    }

    fn remap_rule(pattern: &str, target: &str) -> ImportRule {
        rule(
            pattern,
            ImportDirective::Remap {
                target: target.to_string(),
            },
        )
    }

    fn block_rule(pattern: &str) -> ImportRule {
        rule(pattern, ImportDirective::Block)
    }

    #[test]
    fn scoped_inherit_keeps_parent_blocks_and_referrer_policy() {
        let mut allowed = rule("service:safe", ImportDirective::Inherit);
        allowed.from = Some(ImportPattern::parse("app:trusted*"));
        let parent = vec![block_rule("service:*"), allowed];
        let mut merged = parent.clone();
        merged.push(block_rule("*"));
        append_inherited(
            &mut merged,
            &parent,
            &rule("service:*", ImportDirective::Inherit),
        );
        assert!(matches!(
            resolve_directive(&merged, Some("app:trusted/worker"), "service:safe"),
            Some(ImportDirective::Inherit)
        ));
        assert!(matches!(
            resolve_directive(&merged, Some("app:other"), "service:safe"),
            Some(ImportDirective::Block)
        ));
        assert!(matches!(
            resolve_directive(&merged, Some("app:trusted/worker"), "service:unsafe"),
            Some(ImportDirective::Block)
        ));
        assert!(matches!(
            resolve_directive(&merged, None, "outside:scope"),
            Some(ImportDirective::Block)
        ));
        append_inherited(&mut merged, &parent, &rule("*", ImportDirective::Inherit));
        assert_eq!(
            merged.len(),
            parent.len(),
            "inherit-all does not grow maps across generations"
        );
    }

    #[test]
    fn remap_to_blocked_exact_is_rejected() {
        let parent = vec![block_rule("internal:realm-native")];
        let child = remap_rule("fino:my-module", "internal:realm-native");
        assert!(narrowing_check(&parent, &child).is_err());
    }

    #[test]
    fn remap_to_blocked_prefix_target_is_rejected() {
        let parent = vec![block_rule("internal:*")];
        let child = remap_rule("fino:alias", "internal:foo");
        assert!(narrowing_check(&parent, &child).is_err());
    }

    #[test]
    fn remap_to_unblocked_target_is_allowed() {
        let parent = vec![block_rule("internal:realm-native")];
        let child = remap_rule("fino:alias", "fino:ffi");
        assert!(narrowing_check(&parent, &child).is_ok());
    }

    #[test]
    fn catchall_remap_to_blocked_target_is_rejected() {
        let parent = vec![block_rule("internal:*")];
        let child = ImportRule {
            from: None,
            pattern: ImportPattern::CatchAll,
            directive: ImportDirective::Remap {
                target: "internal:anything".to_string(),
            },
        };
        assert!(narrowing_check(&parent, &child).is_err());
    }

    fn source_rule(pattern: &str) -> ImportRule {
        rule(
            pattern,
            ImportDirective::Source {
                code: String::new(),
                source_map: String::new(),
            },
        )
    }

    #[test]
    fn catchall_parent_block_rejects_overlapping_definitions() {
        let parent = vec![block_rule("*"), rule("fino:path", ImportDirective::Inherit)];
        assert!(narrowing_check(&parent, &source_rule("fino:fs")).is_err());
        assert!(narrowing_check(&parent, &source_rule("fino:*")).is_err());
        assert!(narrowing_check(&parent, &remap_rule("x:alias", "fino:fs")).is_err());
        // A private name the child authors re-grants nothing.
        assert!(narrowing_check(&parent, &source_rule("app:module")).is_ok());
        // The parent still admits fino:path, so redefining it is not escalation.
        assert!(narrowing_check(&parent, &source_rule("fino:path")).is_ok());
    }

    #[test]
    fn importer_scoped_parent_block_is_checked() {
        let mut scoped = block_rule("fino:fs");
        scoped.from = Some(ImportPattern::parse("file:///app/a.ts"));
        let parent = vec![scoped];
        assert!(narrowing_check(&parent, &source_rule("fino:fs")).is_err());
        assert!(narrowing_check(&parent, &source_rule("fino:path")).is_ok());
    }

    #[test]
    fn intersection_of_patterns() {
        let p = ImportPattern::parse;
        assert_eq!(intersect_pattern(&p("*"), &p("fino:*")), Some(p("fino:*")));
        assert_eq!(
            intersect_pattern(&p("fino:*"), &p("fino:fs")),
            Some(p("fino:fs"))
        );
        assert_eq!(
            intersect_pattern(&p("fino:*"), &p("fino:fs/*")),
            Some(p("fino:fs/*"))
        );
        assert_eq!(intersect_pattern(&p("fino:*"), &p("internal:*")), None);
        assert_eq!(intersect_pattern(&p("fino:fs"), &p("fino:path")), None);
    }

    #[test]
    fn unprivileged_rules_cannot_touch_private_builtins() {
        let mut scoped = source_rule("fino:fs");
        scoped.from = Some(ImportPattern::parse("internal/bootstrap.mjs"));
        for bad in [
            source_rule("internal:io/platform"),
            source_rule("intern*"),
            source_rule("*"),
            remap_rule("fino:alias", "internal:guest/io/file"),
            remap_rule("internal:io/file", "fino:fs"),
            scoped,
            rule(
                "app:x",
                ImportDirective::Installed {
                    specifier: "app:x".to_string(),
                },
            ),
        ] {
            assert!(check_unprivileged(&bad).is_err(), "{bad:?}");
        }
        for ok in [
            block_rule("internal:*"),
            rule("internal:*", ImportDirective::Inherit),
            source_rule("app:module"),
            remap_rule("app:alias", "fino:path"),
        ] {
            assert!(check_unprivileged(&ok).is_ok(), "{ok:?}");
        }
    }

    #[test]
    fn privileged_prefix_skips_validation_only_for_its_rules() {
        let parent = vec![block_rule("internal:*")];
        let remap = remap_rule("internal:io/file", "internal:guest/io/file");
        assert!(merge_child_rules(&parent, vec![remap.clone()], 1).is_ok());
        assert!(merge_child_rules(&parent, vec![remap.clone()], 0).is_err());
        assert!(
            merge_child_rules(&parent, vec![block_rule("*"), remap], 1).is_err(),
            "rules after the authorized prefix are validated"
        );
    }
}
