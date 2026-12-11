//! `internal:realm-native` — parent-side Realm operations.
//!
//! Exposes the JS API used by the parent context to create, step, and terminate
//! embedded and process-sandbox child Realms. Reactor-pooled Realms use
//! `internal:scheduler-native`.

use ::libc;
use ::v8;

#[cfg(target_os = "linux")]
use super::thread;
use super::{authority, message, process, transit};
use crate::state::get_state;

pub fn create_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let export_names: Vec<v8::Local<v8::String>> = [
        // Linux sandbox realm
        "createSandboxContext",
        "stepSandboxContext",
        "forceSandboxContext",
        "sandboxPortSend",
        "sandboxPortSendDirect",
        "sandboxPortRecv",
        "sandboxPortRecvDecoded",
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
        "releaseEntryToken",
        "authorizeRealm",
        "getGrantStdioPolicy",
        "releaseRealmGrant",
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
    crate::set_fn!(
        scope,
        module,
        "sandboxPortSendDirect",
        sandbox_port_send_direct
    );
    crate::set_fn!(scope, module, "sandboxPortRecv", sandbox_port_recv);
    crate::set_fn!(
        scope,
        module,
        "sandboxPortRecvDecoded",
        sandbox_port_recv_decoded
    );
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
    crate::set_fn!(scope, module, "mintEntryToken", authority::mint_entry_token);
    crate::set_fn!(
        scope,
        module,
        "releaseEntryToken",
        authority::release_entry_token
    );
    crate::set_fn!(scope, module, "authorizeRealm", authority::authorize_realm);
    crate::set_fn!(
        scope,
        module,
        "getGrantStdioPolicy",
        authority::get_grant_stdio_policy
    );
    crate::set_fn!(
        scope,
        module,
        "releaseRealmGrant",
        authority::release_realm_grant
    );
    crate::set_fn!(scope, module, "importAsUser", authority::import_as_user);

    Some(v8::undefined(scope).into())
}

/// `internal:realm-authority` — child-Realm authorization without process or
/// sandbox Realm creation bindings. Untrusted Realms remap
/// `internal:realm-native` to `internal:denied/realm-native`, which
/// re-exports these functions so scheduled child Realms still work while
/// process and sandbox Realms stay closed.
pub fn create_authority_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let export_names: Vec<v8::Local<v8::String>> = [
        "mintEntryToken",
        "releaseEntryToken",
        "authorizeRealm",
        "getGrantStdioPolicy",
        "releaseRealmGrant",
        "importAsUser",
    ]
    .iter()
    .map(|n| v8::String::new(scope, n).unwrap())
    .collect();

    let module_name = v8::String::new(scope, "internal:realm-authority").unwrap();
    v8::Module::create_synthetic_module(scope, module_name, &export_names, eval_authority_steps)
}

fn eval_authority_steps<'a>(
    context: v8::Local<'a, v8::Context>,
    module: v8::Local<'a, v8::Module>,
) -> Option<v8::Local<'a, v8::Value>> {
    v8::callback_scope!(unsafe let scope, context);

    crate::set_fn!(scope, module, "mintEntryToken", authority::mint_entry_token);
    crate::set_fn!(
        scope,
        module,
        "releaseEntryToken",
        authority::release_entry_token
    );
    crate::set_fn!(scope, module, "authorizeRealm", authority::authorize_realm);
    crate::set_fn!(
        scope,
        module,
        "getGrantStdioPolicy",
        authority::get_grant_stdio_policy
    );
    crate::set_fn!(
        scope,
        module,
        "releaseRealmGrant",
        authority::release_realm_grant
    );
    crate::set_fn!(scope, module, "importAsUser", authority::import_as_user);

    Some(v8::undefined(scope).into())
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

/// Read an optional string argument: `undefined`/`null` → `Ok(None)`. A
/// conversion that throws yields `Err` with the exception left pending.
pub(crate) fn optional_string_arg(
    scope: &mut v8::PinScope,
    arg: v8::Local<v8::Value>,
) -> Result<Option<String>, ()> {
    if arg.is_undefined() || arg.is_null() {
        return Ok(None);
    }
    let text = arg.to_string(scope).ok_or(())?;
    Ok(Some(text.to_rust_string_lossy(scope)))
}

/// Read a required string argument, leaving any conversion exception pending.
pub(crate) fn string_arg(scope: &mut v8::PinScope, arg: v8::Local<v8::Value>) -> Option<String> {
    arg.to_string(scope).map(|s| s.to_rust_string_lossy(scope))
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
        let Some(root) = string_arg(scope, args.get(0)) else {
            return;
        };
        if !root.is_empty() {
            process_env.root = std::path::PathBuf::from(root);
        }
        let Some(entry_path) = string_arg(scope, args.get(1)) else {
            return;
        };
        let Ok(realm_data) = optional_string_arg(scope, args.get(3)) else {
            return;
        };
        let realm_bootstrap_data = match authority::read_optional_json_string(scope, args.get(4)) {
            Ok(value) => value,
            Err(error) => {
                error.throw(scope, "createSandboxContext");
                return;
            }
        };
        let (import_rules, entry_policy) =
            match authority::take_grant(scope, args.get(2), &entry_path) {
                Ok(authorized) => authorized,
                Err(error) => {
                    error.throw(scope, "createSandboxContext");
                    return;
                }
            };
        let package_map_json = resolve_child_package_map(scope, &process_env.root);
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
        args.get(5),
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

fn sandbox_port_send_direct(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let Some(message) = super::serializer::serialize_to_thread_message(
        scope,
        args.get(1),
        args.get(2),
        args.get(3),
        args.get(4),
        true,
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

fn drain_sandbox_messages(
    scope: &mut v8::PinScope,
    handle: usize,
) -> Vec<super::thread::ThreadMessage> {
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
}

fn sandbox_port_recv(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let messages = drain_sandbox_messages(scope, handle);
    rv.set(transit::build_message_array(scope, messages).into());
}

fn sandbox_port_recv_decoded(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = args.get(0).integer_value(scope).unwrap_or(-1) as usize;
    let messages = drain_sandbox_messages(scope, handle);
    rv.set(super::serializer::deserialize_message_array(scope, messages).into());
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

/// JS: `createProcessContext(root, entryPath, grant, watch, data, bootstrap) -> number`
fn create_process_context(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let mut process_env = get_state(scope).borrow().process_env.clone();
    let Some(root_s) = string_arg(scope, args.get(0)) else {
        return;
    };
    if !root_s.is_empty() {
        process_env.root = std::path::PathBuf::from(root_s);
    }

    let Some(entry_path) = string_arg(scope, args.get(1)) else {
        return;
    };
    let watch_mode = args.get(3).boolean_value(scope);
    let Ok(realm_data) = optional_string_arg(scope, args.get(4)) else {
        return;
    };
    let realm_bootstrap_data = match authority::read_optional_json_string(scope, args.get(5)) {
        Ok(value) => value,
        Err(error) => {
            error.throw(scope, "createProcessContext");
            return;
        }
    };

    let (import_rules, entry_policy) = match authority::take_grant(scope, args.get(2), &entry_path)
    {
        Ok(authorized) => authorized,
        Err(error) => {
            error.throw(scope, "createProcessContext");
            return;
        }
    };

    let package_map_json = resolve_child_package_map(scope, &process_env.root);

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
        v8::undefined(scope).into(),
    ) else {
        return;
    };
    // Process realms cannot share SharedArrayBuffer backing stores across OS processes.
    if let Ok(sabs) = v8::Local::<v8::Array>::try_from(args.get(4))
        && sabs.length() > 0
    {
        crate::v8util::throw_type_error(
            scope,
            "processPortSend: SharedArrayBuffer cannot be sent across process boundaries",
        );
        return;
    }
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
