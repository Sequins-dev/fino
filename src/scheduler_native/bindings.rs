//! V8 synthetic-module callbacks exposed to `internal:scheduler-native`.

use std::{
    os::fd::RawFd,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
};

use ::v8;

use crate::{fdutil::create_pipe, state::get_state, v8util};

use super::{
    diagnostics::{
        readiness_snapshot, readiness_trace_enabled, realm_created, realm_diagnostics,
        start_readiness_recorder, trace_readiness,
    },
    mailbox::{
        CHANGE_SLOTS, COMPLETION_SLOTS, CONTROL_SCHEDULER_POLL, CONTROL_SCHEDULER_WAKE,
        CONTROLLER_REGISTRATIONS, CONTROLLER_ROUTED, FRAMES_DRAINED, FRAMES_SENT, ReadinessChange,
        ReadinessCompletion, SIGNALS_DROPPED, dup_cloexec, mailbox,
    },
    next_handle, next_owner,
    pool::{
        OFFLOADS, PoolEventKind, PoolItem, PoolShared, PoolWorkload, REACTOR_THREADS,
        ReactorThread, owner_pools, process_pool, run_worker, signal_owner, take_stopped_pool,
    },
    workload::{
        PendingWorkload, PendingWorkloadInner, ScheduledRealmHandle, ScheduledRealmResult,
        ScheduledRealmState, drop_workload, scheduled_realms,
    },
};

/// Read a handle argument. Handles exceed `u32`, so they cross as `f64`.
fn handle_arg(scope: &mut v8::PinScope, value: v8::Local<v8::Value>) -> u64 {
    let raw = value.number_value(scope).unwrap_or(0.0);
    if raw.is_finite() && raw >= 0.0 {
        raw as u64
    } else {
        0
    }
}

fn handle_value<'s>(scope: &mut v8::PinScope<'s, '_>, handle: u64) -> v8::Local<'s, v8::Value> {
    v8::Number::new(scope, handle as f64).into()
}

fn record_readiness_trace(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if !readiness_trace_enabled() {
        return;
    }
    let operation = handle_arg(scope, args.get(0));
    let owner = args.get(1).uint32_value(scope).unwrap_or(0);
    let stage = args.get(2).to_rust_string_lossy(scope);
    let ident = args.get(3).number_value(scope).unwrap_or(0.0);
    let filter = args.get(4).int32_value(scope).unwrap_or(0);
    let token = args.get(5).number_value(scope).unwrap_or(0.0);
    trace_readiness(operation, owner, &stage, ident, filter, token);
}

fn readiness_trace_snapshot(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let owner = (!args.get(0).is_undefined()).then(|| args.get(0).uint32_value(scope).unwrap_or(0));
    let json = readiness_snapshot(owner).to_string();
    rv.set(v8::String::new(scope, &json).unwrap().into());
}

fn record_realm_state(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if !readiness_trace_enabled() {
        return;
    }
    let owner = get_state(scope).borrow().scheduler_workload_owner;
    let name = args.get(0).to_rust_string_lossy(scope);
    let value = args.get(1).to_rust_string_lossy(scope);
    // Diagnostic observations cannot grow without bound within one Realm.
    if name.len() > 64 || value.len() > 16_384 {
        return;
    }
    let mut states = realm_diagnostics().lock().unwrap();
    let state = states.entry(owner).or_default();
    if state.observations.len() < 16 || state.observations.contains_key(&name) {
        state.observations.insert(name, value);
    }
}

fn set_readiness_heartbeat(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let registrations = args.get(0).uint32_value(scope).unwrap_or(0);
    CONTROLLER_REGISTRATIONS.store(registrations as u64, Ordering::Relaxed);
}

fn current_workload_owner(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let owner = get_state(scope).borrow().scheduler_workload_owner;
    rv.set(v8::Integer::new_from_unsigned(scope, owner).into());
}

fn uses_process_readiness(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let enabled = get_state(scope).borrow().uses_process_readiness;
    rv.set(v8::Boolean::new(scope, enabled).into());
}

fn set_scheduler_polling_required(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Ok(function) = v8::Local::<v8::Function>::try_from(args.get(0)) else {
        v8util::throw_error(
            scope,
            "setSchedulerPollingRequired: argument must be a function",
        );
        return;
    };
    get_state(scope).borrow_mut().scheduler_polling_fn = Some(v8::Global::new(scope, function));
}

fn create_workload(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(entry) = crate::realm::native::string_arg(scope, args.get(0)) else {
        return;
    };
    if entry.is_empty() {
        v8util::throw_error(scope, "createWorkload: entry path is required");
        return;
    }
    let parent = get_state(scope);
    let (process_env, package_map_json, import_rules) = {
        let parent = parent.borrow();
        (
            parent.process_env.clone(),
            parent.package_map_json.clone(),
            parent.import_rules.clone(),
        )
    };
    let Some(pool) = process_pool().lock().unwrap().clone() else {
        v8util::throw_error(scope, "createWorkload: process reactor is not running");
        return;
    };
    let owner = next_owner();
    let async_pipe = match create_pipe() {
        Ok(pipe) => pipe,
        Err(error) => {
            v8util::throw_error(scope, &format!("createWorkload: {error}"));
            return;
        }
    };
    let wake_fd = async_pipe.0;
    realm_created(
        owner,
        get_state(scope).borrow().scheduler_workload_owner,
        &entry,
    );
    let pending = PendingWorkload {
        owner,
        inner: Some(Box::new(PendingWorkloadInner {
            entry,
            // The process's main program, named by the host that started it.
            entry_policy: crate::state::EntryPolicy {
                authority: crate::state::EntryAuthority::Host,
                ..Default::default()
            },
            process_env,
            package_map_json,
            import_rules,
            channel_rx: None,
            channel_tx: None,
            wake_read_fd: None,
            wake_write_fd: None,
            watch_mode: false,
            repl_mode: false,
            realm_data: None,
            realm_bootstrap_data: None,
            reload_requested_signal: None,
            scheduled: None,
            port_fds: None,
            async_pipe,
        })),
    };
    pool.submit(PoolItem {
        owner,
        workload: PoolWorkload::Pending(pending),
    });
    let result = v8::Object::new(scope);
    for (name, value) in [
        ("owner", v8::Integer::new_from_unsigned(scope, owner).into()),
        ("wakeFd", v8::Integer::new(scope, wake_fd).into()),
    ] {
        let key = v8::String::new(scope, name).unwrap();
        result.create_data_property(scope, key.into(), value);
    }
    rv.set(result.into());
}

fn create_scheduled_realm(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(pool) = process_pool().lock().unwrap().clone() else {
        v8util::throw_error(
            scope,
            "createScheduledRealm: process reactor is not running",
        );
        return;
    };
    let entry_value = args.get(1);
    let entry = if entry_value.is_null_or_undefined() {
        String::new()
    } else {
        let Some(entry) = entry_value.to_string(scope) else {
            return;
        };
        entry.to_rust_string_lossy(scope)
    };
    let repl_mode = args.get(6).boolean_value(scope);
    if entry.is_empty() && !repl_mode {
        v8util::throw_error(scope, "createScheduledRealm: entry path is required");
        return;
    }
    let mut process_env = get_state(scope).borrow().process_env.clone();
    let Some(root) = crate::realm::native::string_arg(scope, args.get(0)) else {
        return;
    };
    if !root.is_empty() {
        process_env.root = std::path::PathBuf::from(root);
    }
    let watch_mode = args.get(3).boolean_value(scope);
    let realm_data = match crate::realm::authority::read_optional_json_string(scope, args.get(4)) {
        Ok(value) => value,
        Err(error) => {
            error.throw(scope, "createScheduledRealm");
            return;
        }
    };
    let realm_bootstrap_data =
        match crate::realm::authority::read_optional_json_string(scope, args.get(5)) {
            Ok(value) => value,
            Err(error) => {
                error.throw(scope, "createScheduledRealm");
                return;
            }
        };
    let (import_rules, entry_policy) =
        match crate::realm::authority::take_grant(scope, args.get(2), &entry) {
            Ok(authorized) => authorized,
            Err(error) => {
                error.throw(scope, "createScheduledRealm");
                return;
            }
        };
    let package_map_json =
        crate::realm::native::resolve_child_package_map(scope, &process_env.root);
    let (parent_tx, child_rx) = mpsc::channel();
    let (child_tx, parent_rx) = mpsc::channel();
    let (child_wake_read, child_wake_write) = match create_pipe() {
        Ok(pipe) => pipe,
        Err(error) => {
            v8util::throw_error(scope, &format!("createScheduledRealm: {error}"));
            return;
        }
    };
    let (parent_wake_read, parent_wake_write) = match create_pipe() {
        Ok(pipe) => pipe,
        Err(error) => {
            unsafe {
                libc::close(child_wake_read);
                libc::close(child_wake_write);
            }
            v8util::throw_error(scope, &format!("createScheduledRealm: {error}"));
            return;
        }
    };
    let (completion_wake_read, completion_wake_write) = match create_pipe() {
        Ok(pipe) => pipe,
        Err(error) => {
            unsafe {
                libc::close(child_wake_read);
                libc::close(child_wake_write);
                libc::close(parent_wake_read);
                libc::close(parent_wake_write);
            }
            v8util::throw_error(scope, &format!("createScheduledRealm: {error}"));
            return;
        }
    };
    let async_pipe = match create_pipe() {
        Ok(pipe) => pipe,
        Err(error) => {
            unsafe {
                libc::close(child_wake_read);
                libc::close(child_wake_write);
                libc::close(parent_wake_read);
                libc::close(parent_wake_write);
                libc::close(completion_wake_read);
                libc::close(completion_wake_write);
            }
            v8util::throw_error(scope, &format!("createScheduledRealm: {error}"));
            return;
        }
    };
    let reload_requested = Arc::new(AtomicBool::new(false));
    let owner = next_owner();
    let scheduled = Arc::new(ScheduledRealmState {
        owner,
        result: Mutex::new(None),
        parent_wake_write: completion_wake_write,
        isolate_handle: Mutex::new(None),
        force_requested: AtomicBool::new(false),
    });
    let wake_fd = async_pipe.0;
    realm_created(
        owner,
        get_state(scope).borrow().scheduler_workload_owner,
        &entry,
    );
    let pending = PendingWorkload {
        owner,
        inner: Some(Box::new(PendingWorkloadInner {
            entry,
            entry_policy,
            process_env,
            package_map_json,
            import_rules,
            channel_rx: Some(child_rx),
            channel_tx: Some(child_tx),
            wake_read_fd: Some(child_wake_read),
            wake_write_fd: Some(parent_wake_write),
            watch_mode,
            repl_mode,
            realm_data,
            realm_bootstrap_data,
            reload_requested_signal: Some(reload_requested),
            scheduled: Some(Arc::clone(&scheduled)),
            port_fds: Some((child_wake_read, parent_wake_write)),
            async_pipe,
        })),
    };
    let handle = next_handle();
    scheduled_realms().lock().unwrap().insert(
        handle,
        ScheduledRealmHandle {
            tx: parent_tx,
            rx: parent_rx,
            child_wake_write,
            parent_wake_read,
            completion_wake_read,
            state: scheduled,
        },
    );
    pool.submit(PoolItem {
        owner,
        workload: PoolWorkload::Pending(pending),
    });
    let result = v8::Object::new(scope);
    for (name, value) in [
        ("handle", handle_value(scope, handle)),
        ("owner", v8::Integer::new_from_unsigned(scope, owner).into()),
        ("wakeFd", v8::Integer::new(scope, wake_fd).into()),
        (
            "portWakeFd",
            v8::Integer::new(scope, parent_wake_read).into(),
        ),
        (
            "completionFd",
            v8::Integer::new(scope, completion_wake_read).into(),
        ),
    ] {
        let key = v8::String::new(scope, name).unwrap();
        result.create_data_property(scope, key.into(), value);
    }
    rv.set(result.into());
}

fn copy_uint8_array(scope: &mut v8::PinScope, value: v8::Local<v8::Value>) -> Option<Vec<u8>> {
    let array = v8::Local::<v8::Uint8Array>::try_from(value).ok()?;
    let buffer = array.buffer(scope)?;
    let data = buffer.data()?;
    Some(
        unsafe {
            std::slice::from_raw_parts(
                (data.as_ptr() as *const u8).add(array.byte_offset()),
                array.byte_length(),
            )
        }
        .to_vec(),
    )
}

fn scheduled_realm_send(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = handle_arg(scope, args.get(0));
    let header = copy_uint8_array(scope, args.get(1)).unwrap_or_default();
    let Some(data) = copy_uint8_array(scope, args.get(2)) else {
        v8util::throw_error(
            scope,
            "scheduledRealmSend: third argument must be a Uint8Array",
        );
        return;
    };
    let transfer_stores = crate::realm::bytes::copy_transfer_stores(scope, args.get(3));
    let transfer_ports = crate::realm::thread::extract_port_infos(scope, args.get(4));
    let Ok(sab_stores) = crate::realm::serializer::extract_sab_stores(scope, args.get(5)) else {
        return;
    };
    let realms = scheduled_realms().lock().unwrap();
    let Some(realm) = realms.get(&handle) else {
        v8util::throw_error(
            scope,
            &format!("scheduledRealmSend: invalid realm handle {handle}"),
        );
        return;
    };
    FRAMES_SENT.fetch_add(1, Ordering::Relaxed);
    let _ = realm.tx.send(crate::realm::thread::ThreadMessage {
        header,
        data,
        transfer_stores,
        transfer_ports,
        sab_stores,
    });
    crate::fdutil::wake(realm.child_wake_write);
}

fn scheduled_realm_send_direct(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = handle_arg(scope, args.get(0));
    let Some(message) = crate::realm::serializer::serialize_to_thread_message(
        scope,
        args.get(1),
        args.get(2),
        args.get(3),
        args.get(4),
        true,
    ) else {
        return;
    };
    let realms = scheduled_realms().lock().unwrap();
    let Some(realm) = realms.get(&handle) else {
        v8util::throw_error(
            scope,
            &format!("scheduledRealmSendDirect: invalid realm handle {handle}"),
        );
        return;
    };
    FRAMES_SENT.fetch_add(1, Ordering::Relaxed);
    let _ = realm.tx.send(message);
    crate::fdutil::wake(realm.child_wake_write);
}

fn drain_scheduled_realm_messages(
    scope: &mut v8::PinScope,
    handle: u64,
    caller: &str,
) -> Option<Vec<crate::realm::thread::ThreadMessage>> {
    let realms = scheduled_realms().lock().unwrap();
    let Some(realm) = realms.get(&handle) else {
        v8util::throw_error(scope, &format!("{caller}: invalid realm handle {handle}"));
        return None;
    };
    // Clear the signal before draining the queue. A concurrent send after the
    // drain then leaves its wake byte behind instead of having it consumed
    // underneath the newly queued message.
    crate::fdutil::drain(realm.parent_wake_read);
    let mut messages = Vec::new();
    while let Ok(message) = realm.rx.try_recv() {
        messages.push(message);
    }
    Some(messages)
}

fn scheduled_realm_recv(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = handle_arg(scope, args.get(0));
    let Some(messages) = drain_scheduled_realm_messages(scope, handle, "scheduledRealmRecv") else {
        return;
    };
    rv.set(crate::realm::transit::build_message_array(scope, messages).into());
}

fn scheduled_realm_recv_decoded(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = handle_arg(scope, args.get(0));
    let Some(messages) = drain_scheduled_realm_messages(scope, handle, "scheduledRealmRecvDecoded")
    else {
        return;
    };
    rv.set(crate::realm::serializer::deserialize_message_array(scope, messages).into());
}

fn take_scheduled_realm_status(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = handle_arg(scope, args.get(0));
    let realms = scheduled_realms().lock().unwrap();
    let Some(realm) = realms.get(&handle) else {
        v8util::throw_error(
            scope,
            &format!("takeScheduledRealmStatus: invalid realm handle {handle}"),
        );
        return;
    };
    crate::fdutil::drain(realm.completion_wake_read);
    let status = realm.state.result.lock().unwrap().clone();
    let result = v8::Object::new(scope);
    let (kind, error) = match status {
        None => ("pending", None),
        Some(ScheduledRealmResult::Done) => ("done", None),
        Some(ScheduledRealmResult::Reload) => ("reload", None),
        Some(ScheduledRealmResult::Error(error)) => ("error", Some(error)),
    };
    let key = v8::String::new(scope, "kind").unwrap();
    let value = v8::String::new(scope, kind).unwrap();
    result.create_data_property(scope, key.into(), value.into());
    if let Some(error) = error {
        let key = v8::String::new(scope, "error").unwrap();
        let value = v8::String::new(scope, &error).unwrap();
        result.create_data_property(scope, key.into(), value.into());
    }
    rv.set(result.into());
}

/// JS: `forceScheduledRealm(handle) -> boolean`
///
/// Interrupt a reactor-pooled realm's JavaScript execution.
///
/// Cooperative termination cannot reach a realm spinning in synchronous
/// JavaScript, because such a realm never returns to the loop to observe the
/// request. This unwinds it, freeing the reactor thread it was holding.
fn force_scheduled_realm(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let handle = handle_arg(scope, args.get(0));
    let state = scheduled_realms()
        .lock()
        .unwrap()
        .get(&handle)
        .map(|realm| Arc::clone(&realm.state));
    let forced = state.is_some_and(|state| state.force());
    rv.set(v8::Boolean::new(scope, forced).into());
}

fn close_scheduled_realm(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = handle_arg(scope, args.get(0));
    let realm = scheduled_realms().lock().unwrap().remove(&handle);
    if realm.is_none() {
        v8util::throw_error(
            scope,
            &format!("closeScheduledRealm: invalid realm handle {handle}"),
        );
    }
}

/// Start the process-wide reactor pool and return the descriptor its events
/// arrive on.
///
/// There is exactly one pool per process: every realm, wherever it is created,
/// is scheduled on it. Modelling it as a singleton rather than a table of
/// queues removes a generality that never existed — creating a second queue
/// used to silently replace the pool that realms were already submitting to.
fn start_reactor_pool(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    start_readiness_recorder();
    let mut registered = process_pool().lock().unwrap();
    if registered.is_some() {
        v8util::throw_error(
            scope,
            "startReactorPool: process reactor is already running",
        );
        return;
    }
    let shared = Arc::new(PoolShared::new());
    let control_fd = shared.wake.read_fd();
    *registered = Some(shared);
    rv.set(v8::Integer::new(scope, control_fd).into());
}

/// Resolve the process reactor pool, or throw when it is not running.
fn require_pool(scope: &mut v8::PinScope, caller: &str) -> Option<Arc<PoolShared>> {
    let pool = process_pool().lock().unwrap().clone();
    if pool.is_none() {
        v8util::throw_error(scope, &format!("{caller}: process reactor is not running"));
    }
    pool
}

fn create_reactor_thread(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(shared) = require_pool(scope, "createReactorThread") else {
        return;
    };
    let (worker, wake) = shared.register_worker();
    let stop = Arc::new(AtomicBool::new(false));
    let thread_shared = Arc::clone(&shared);
    let thread_stop = Arc::clone(&stop);
    let thread_wake = Arc::clone(&wake);
    let join =
        std::thread::spawn(move || run_worker(worker, thread_shared, thread_stop, thread_wake));
    let reactor = ReactorThread {
        shared,
        stop,
        wake,
        join: Some(join),
    };
    let handle = next_handle();
    REACTOR_THREADS.with(|threads| threads.borrow_mut().insert(handle, reactor));
    rv.set(handle_value(scope, handle));
}

fn close_reactor_thread(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let handle = handle_arg(scope, args.get(0));
    let thread = REACTOR_THREADS.with(|threads| threads.borrow_mut().remove(&handle));
    let Some(mut thread) = thread else {
        v8util::throw_error(
            scope,
            &format!("closeReactorThread: invalid thread {handle}"),
        );
        return;
    };
    thread.shutdown();
}

/// Read-only snapshot of the reactor pool's scheduling state.
///
/// A realm that stops making progress is either parked with nothing queued to
/// wake it, or queued behind work that never drains. Those look identical from
/// TypeScript, which can see neither the parked set nor the ready queue, so this
/// reports both along with the entered realms and the idle worker count.
/// Diagnostic only: it takes the queue lock, copies counters, and mutates
/// nothing.
fn reactor_pool_stats(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let pool = process_pool().lock().unwrap().clone();
    let Some(pool) = pool else {
        rv.set(v8::null(scope).into());
        return;
    };
    let inner = pool.inner.lock().unwrap();
    let object = v8::Object::new(scope);
    crate::set_num_prop!(scope, object, "parked", inner.parked.len());
    crate::set_num_prop!(scope, object, "residents", inner.residents.len());
    crate::set_num_prop!(scope, object, "ready", inner.ready.len());
    crate::set_num_prop!(scope, object, "urgent", inner.urgent.len());
    crate::set_num_prop!(scope, object, "offloaded", inner.offloaded.len());
    crate::set_num_prop!(scope, object, "offloads", OFFLOADS.load(Ordering::Relaxed));
    crate::set_num_prop!(scope, object, "waitingWorkers", inner.waiting.len());
    crate::set_num_prop!(scope, object, "workers", inner.wakes.len());
    crate::set_num_prop!(scope, object, "queuedEvents", inner.events.len());
    crate::set_num_prop!(scope, object, "pendingSignals", inner.pending_signals.len());
    // Which parked realms have nothing in the ready queue: the set that cannot
    // be claimed by any worker no matter how long it waits.
    let queued: std::collections::HashSet<u32> = inner
        .ready
        .iter()
        .chain(inner.urgent.iter())
        .copied()
        .collect();
    let unclaimable = inner
        .parked
        .keys()
        .filter(|owner| !queued.contains(owner))
        .count();
    crate::set_num_prop!(scope, object, "parkedWithNothingQueued", unclaimable);
    drop(inner);
    // The mailbox is the link between a readiness event and the realm it wakes.
    // Undrained changes mean the controller stopped servicing it; undelivered
    // events mean a realm was signalled but never came back to collect them.
    let mail = mailbox().inner.lock().unwrap();
    crate::set_num_prop!(
        scope,
        object,
        "controllerRegistrations",
        CONTROLLER_REGISTRATIONS.load(Ordering::Relaxed)
    );
    crate::set_num_prop!(
        scope,
        object,
        "controllerRouted",
        CONTROLLER_ROUTED.load(Ordering::Relaxed)
    );
    crate::set_num_prop!(
        scope,
        object,
        "signalsDropped",
        SIGNALS_DROPPED.load(Ordering::Relaxed)
    );
    crate::set_num_prop!(
        scope,
        object,
        "framesSent",
        FRAMES_SENT.load(Ordering::Relaxed)
    );
    crate::set_num_prop!(
        scope,
        object,
        "framesDrained",
        FRAMES_DRAINED.load(Ordering::Relaxed)
    );
    crate::set_num_prop!(scope, object, "mailboxChanges", mail.changes.len());
    crate::set_num_prop!(
        scope,
        object,
        "readinessBorrowedFds",
        mail.borrowed_fds.len()
    );
    crate::set_num_prop!(scope, object, "mailboxOwnersWithEvents", mail.events.len());
    crate::set_num_prop!(
        scope,
        object,
        "mailboxEvents",
        mail.events.values().map(Vec::len).sum::<usize>()
    );
    rv.set(object.into());
}

fn signal_reactor_owner(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let owner = args.get(0).uint32_value(scope).unwrap_or(0);
    rv.set(v8::Boolean::new(scope, signal_owner(owner)).into());
}

fn take_reactor_events(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(pool) = require_pool(scope, "takeReactorEvents") else {
        return;
    };
    pool.drain_wake();
    let events = pool
        .inner
        .lock()
        .unwrap()
        .events
        .drain(..)
        .collect::<Vec<_>>();
    let mut result_elems: Vec<v8::Local<v8::Value>> = Vec::with_capacity(events.len());
    for event in events {
        let value = v8::Object::new(scope);
        let kind = match event.kind {
            PoolEventKind::Activated => "activated",
            PoolEventKind::Settled => "settled",
            PoolEventKind::Error => "error",
        };
        for (name, field) in [
            ("kind", v8::String::new(scope, kind).unwrap().into()),
            (
                "worker",
                v8::Integer::new_from_unsigned(scope, event.worker as u32).into(),
            ),
            (
                "owner",
                v8::Integer::new_from_unsigned(scope, event.owner).into(),
            ),
        ] {
            let key = v8::String::new(scope, name).unwrap();
            value.create_data_property(scope, key.into(), field);
        }
        if let Some(error) = event.error {
            let key = v8::String::new(scope, "error").unwrap();
            let error = v8::String::new(scope, &error).unwrap();
            value.create_data_property(scope, key.into(), error.into());
        }
        result_elems.push(value.into());
    }
    let result = v8::Array::new_with_elements(scope, &result_elems);
    rv.set(result.into());
}

/// Tear down the process reactor pool.
///
/// Every reactor thread must already have been stopped. Validation happens
/// before any mutation so a refused close leaves the pool exactly as it was.
fn stop_reactor_pool(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let pool = match take_stopped_pool(process_pool()) {
        Ok(pool) => pool,
        Err(error) => {
            v8util::throw_error(scope, error);
            return;
        }
    };
    let parked = std::mem::take(&mut pool.inner.lock().unwrap().parked);
    // This callback runs while the root isolate is entered. A parked workload
    // owns a different SharedIsolate whose Locker therefore cannot be acquired
    // on this thread; dispose the stopped pool's isolates on a clean thread.
    let disposal = std::thread::spawn(move || {
        for item in parked.into_values() {
            match item.workload {
                PoolWorkload::Live(workload) => drop_workload(workload.0),
                PoolWorkload::Pending(pending) => drop(pending),
            }
        }
    });
    if disposal.join().is_err() {
        v8util::throw_error(scope, "stopReactorPool: parked Realm disposal failed");
    }
}

fn readiness_change_from_args(
    scope: &mut v8::PinScope,
    args: &v8::FunctionCallbackArguments,
) -> ReadinessChange {
    ReadinessChange {
        ident: args.get(0).number_value(scope).unwrap_or(0.0),
        filter: args.get(1).int32_value(scope).unwrap_or(0),
        flags: args.get(2).uint32_value(scope).unwrap_or(0),
        fflags: args.get(3).uint32_value(scope).unwrap_or(0),
        data: args.get(4).number_value(scope).unwrap_or(0.0),
        udata: args.get(5).number_value(scope).unwrap_or(0.0),
        cancel_owner: None,
        scheduler_wake: false,
        scheduler_poll: false,
        borrowed_fd: None,
        trace_id: 0,
    }
}

fn register_process_readiness(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let mut change = readiness_change_from_args(scope, &args);
    if readiness_trace_enabled() {
        change.trace_id = next_handle();
        trace_readiness(
            change.trace_id,
            (change.udata / 4294967296.0) as u32,
            if change.flags & 2 != 0 {
                "cancel-requested"
            } else {
                "registered"
            },
            change.ident,
            change.filter,
            change.udata,
        );
    }
    // Duplicate descriptor BEFORE acquiring the mailbox mutex so fcntl never
    // runs under the global lock.
    let owned_fd = if change.flags & 1 != 0 && matches!(change.filter, -1 | -2 | -4) {
        match dup_cloexec(change.ident as RawFd) {
            Ok(owned) => Some(owned),
            Err(error) => {
                trace_readiness(
                    change.trace_id,
                    (change.udata / 4294967296.0) as u32,
                    "registration-failed",
                    change.ident,
                    change.filter,
                    change.udata,
                );
                v8util::throw_error(
                    scope,
                    &format!("readiness descriptor {}: {error}", change.ident),
                );
                return;
            }
        }
    } else {
        None
    };
    let mut inner = mailbox().inner.lock().unwrap();
    if let Some(owned) = owned_fd {
        change.borrowed_fd = Some(inner.track_borrowed_fd(owned));
    }
    rv.set(v8::Number::new(scope, change.trace_id as f64).into());
    inner.changes.push(change);
    drop(inner);
    mailbox().notify();
}

fn register_reactor_wake(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let owner = args.get(0).uint32_value(scope).unwrap_or(0);
    let fd = args.get(1).int32_value(scope).unwrap_or(-1);
    // Retirement removes the owner before closing its wake pipe. Hold the
    // same lock while borrowing it so fast-finishing Realms cannot race us,
    // while keeping fcntl outside the mailbox mutex.
    let owners = owner_pools().lock().unwrap();
    if !owners.contains_key(&owner) {
        return;
    }
    let mut change = ReadinessChange::control(owner as f64, 0.0);
    change.ident = fd as f64;
    change.scheduler_wake = true;
    if readiness_trace_enabled() {
        change.trace_id = next_handle();
        trace_readiness(
            change.trace_id,
            owner,
            "wake-registered",
            fd as f64,
            -1,
            owner as f64,
        );
    }
    let owned = match dup_cloexec(fd) {
        Ok(owned) => owned,
        Err(error) => {
            drop(owners);
            v8util::throw_error(scope, &format!("reactor wake descriptor {fd}: {error}"));
            return;
        }
    };
    let mut inner = mailbox().inner.lock().unwrap();
    change.borrowed_fd = Some(inner.track_borrowed_fd(owned));
    inner.changes.push(change);
    drop(inner);
    drop(owners);
    mailbox().notify();
}

/// Return a cached per-isolate empty `Float64Array` so idle drains perform zero
/// heap or V8 allocations.
fn empty_f64_array<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Float64Array> {
    let state_rc = get_state(scope);
    if let Some(existing) = state_rc.borrow().empty_f64_array.as_ref() {
        return v8::Local::new(scope, existing);
    }
    let ab = v8::ArrayBuffer::new(scope, 0);
    let array = v8::Float64Array::new(scope, ab, 0, 0).expect("empty Float64Array");
    state_rc.borrow_mut().empty_f64_array = Some(v8::Global::new(scope, array));
    array
}

fn take_readiness_changes(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    mailbox().drain_wake();
    let changes = std::mem::take(&mut mailbox().inner.lock().unwrap().changes);
    if changes.is_empty() {
        rv.set(empty_f64_array(scope).into());
        return;
    }
    let slots = changes.len() * CHANGE_SLOTS;
    let bytes = slots * std::mem::size_of::<f64>();
    let store = v8::ArrayBuffer::new_backing_store(scope, bytes);
    let target = store.data().unwrap().as_ptr() as *mut f64;
    for (index, change) in changes.into_iter().enumerate() {
        trace_readiness(
            change.trace_id,
            (change.udata / 4294967296.0) as u32,
            "controller-received",
            change.ident,
            change.filter,
            change.udata,
        );
        let control_bits = (u32::from(change.scheduler_wake) * CONTROL_SCHEDULER_WAKE)
            | (u32::from(change.scheduler_poll) * CONTROL_SCHEDULER_POLL);
        let row: [f64; CHANGE_SLOTS] = [
            change.ident,
            change.filter as f64,
            change.flags as f64,
            change.fflags as f64,
            change.data,
            change.udata,
            change.cancel_owner.map_or(-1.0, |value| value as f64),
            control_bits as f64,
            change.borrowed_fd.map_or(-1.0, |fd| fd as f64),
            change.trace_id as f64,
        ];
        // SAFETY: `target` owns `slots` f64s and `index < changes.len()`, so
        // each `CHANGE_SLOTS` write stays strictly within the allocation.
        unsafe {
            std::ptr::copy_nonoverlapping(
                row.as_ptr(),
                target.add(index * CHANGE_SLOTS),
                CHANGE_SLOTS,
            );
        }
    }
    let buffer = v8::ArrayBuffer::with_backing_store(scope, &store.make_shared());
    match v8::Float64Array::new(scope, buffer, 0, slots) {
        Some(array) => rv.set(array.into()),
        None => rv.set(empty_f64_array(scope).into()),
    }
}

fn release_readiness_fd(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let fd = args.get(0).int32_value(scope).unwrap_or(-1);
    let owned = mailbox().inner.lock().unwrap().borrowed_fds.remove(&fd);
    // Drop (close(2)) outside the mailbox mutex.
    drop(owned);
}

fn release_readiness_fds(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Ok(i32a) = v8::Local::<v8::Int32Array>::try_from(args.get(0)) else {
        return;
    };
    let Some(ab) = i32a.buffer(scope) else {
        return;
    };
    let total = i32a.length();
    let count = if args.get(1).is_undefined() {
        total
    } else {
        (args.get(1).uint32_value(scope).unwrap_or(0) as usize).min(total)
    };
    if count == 0 {
        return;
    }
    let Some(ptr) = ab.data() else {
        return;
    };
    let offset = i32a.byte_offset();
    // SAFETY: `Int32Array` guarantees 4-byte alignment and valid bounds within
    // the live ArrayBuffer for this scope.
    let fds = unsafe {
        std::slice::from_raw_parts((ptr.as_ptr() as *const u8).add(offset) as *const i32, count)
    };
    let mut removed = Vec::with_capacity(count);
    {
        let mut inner = mailbox().inner.lock().unwrap();
        for &fd in fds {
            if let Some(owned) = inner.borrowed_fds.remove(&fd) {
                removed.push(owned);
            }
        }
    }
    // Drop (close(2)) all released descriptors outside the mailbox mutex.
    drop(removed);
}

fn route_process_readiness(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let owner = args.get(0).uint32_value(scope).unwrap_or(0);
    let mut completion: ReadinessCompletion = [0.0; COMPLETION_SLOTS];
    for (slot, value) in completion[..7].iter_mut().enumerate() {
        *value = args.get(slot as i32 + 1).number_value(scope).unwrap_or(0.0);
    }
    completion[7] = args.get(9).number_value(scope).unwrap_or(0.0);
    trace_readiness(
        completion[7] as u64,
        owner,
        "routed",
        completion[0],
        completion[1] as i32,
        completion[5],
    );
    CONTROLLER_ROUTED.fetch_add(1, Ordering::Relaxed);
    mailbox()
        .inner
        .lock()
        .unwrap()
        .events
        .entry(owner)
        .or_default()
        .push(completion);
    if args.get(8).boolean_value(scope) {
        let pool = process_pool().lock().unwrap().clone();
        if pool.is_some_and(|pool| pool.signal(owner)) {
            trace_readiness(
                completion[7] as u64,
                owner,
                "owner-signalled",
                completion[0],
                completion[1] as i32,
                completion[5],
            );
        } else {
            trace_readiness(
                completion[7] as u64,
                owner,
                "owner-absent-at-route",
                completion[0],
                completion[1] as i32,
                completion[5],
            );
        }
    }
}

/// Hand a realm every readiness completion routed to it, as one flat batch.
///
/// The batch is a single `Float64Array` of `COMPLETION_SLOTS` values per event,
/// so a drain costs one allocation regardless of how many completions it
/// carries, and zero allocations when no events are queued.
fn take_shared_loop_events(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let owner = args.get(0).uint32_value(scope).unwrap_or(0);
    let events = mailbox()
        .inner
        .lock()
        .unwrap()
        .events
        .remove(&owner)
        .unwrap_or_default();
    if events.is_empty() {
        rv.set(empty_f64_array(scope).into());
        return;
    }
    for event in &events {
        trace_readiness(
            event[7] as u64,
            owner,
            "mailbox-drained",
            event[0],
            event[1] as i32,
            event[5],
        );
    }
    let slots = events.len() * COMPLETION_SLOTS;
    let bytes = slots * std::mem::size_of::<f64>();
    let store = v8::ArrayBuffer::new_backing_store(scope, bytes);
    let target = store.data().unwrap().as_ptr() as *mut f64;
    for (index, completion) in events.iter().enumerate() {
        // SAFETY: `target` owns `slots` f64s and `index` stays within
        // `events.len()`, so each write lands inside the allocation.
        unsafe {
            std::ptr::copy_nonoverlapping(
                completion.as_ptr(),
                target.add(index * COMPLETION_SLOTS),
                COMPLETION_SLOTS,
            );
        }
    }
    let buffer = v8::ArrayBuffer::with_backing_store(scope, &store.make_shared());
    match v8::Float64Array::new(scope, buffer, 0, slots) {
        Some(array) => rv.set(array.into()),
        None => rv.set(empty_f64_array(scope).into()),
    }
}

fn process_readiness_control_fd(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    rv.set(v8::Integer::new(scope, mailbox().wake.read_fd()).into());
}

pub fn create_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let names = [
        "currentWorkloadOwner",
        "usesProcessReadiness",
        "setSchedulerPollingRequired",
        "createWorkload",
        "createScheduledRealm",
        "scheduledRealmSend",
        "scheduledRealmSendDirect",
        "scheduledRealmRecv",
        "scheduledRealmRecvDecoded",
        "takeScheduledRealmStatus",
        "closeScheduledRealm",
        "forceScheduledRealm",
        "startReactorPool",
        "createReactorThread",
        "closeReactorThread",
        "signalReactorOwner",
        "reactorPoolStats",
        "setReadinessHeartbeat",
        "takeReactorEvents",
        "stopReactorPool",
        "processReadinessControlFd",
        "registerProcessReadiness",
        "registerReactorWake",
        "takeSharedReadinessChanges",
        "releaseSharedReadinessFd",
        "releaseSharedReadinessFds",
        "routeProcessReadiness",
        "takeSharedLoopEvents",
        "recordReadinessTrace",
        "readinessTraceSnapshot",
        "recordRealmState",
    ];
    let export_names: Vec<v8::Local<v8::String>> = names
        .iter()
        .map(|name| v8::String::new(scope, name).unwrap())
        .collect();
    let module_name = v8::String::new(scope, "internal:scheduler-native").unwrap();
    v8::Module::create_synthetic_module(scope, module_name, &export_names, eval_steps)
}

fn eval_steps<'a>(
    context: v8::Local<'a, v8::Context>,
    module: v8::Local<'a, v8::Module>,
) -> Option<v8::Local<'a, v8::Value>> {
    v8::callback_scope!(unsafe let scope, context);
    crate::set_fn!(scope, module, "recordRealmState", record_realm_state);
    crate::set_fn!(
        scope,
        module,
        "currentWorkloadOwner",
        current_workload_owner
    );
    crate::set_fn!(
        scope,
        module,
        "usesProcessReadiness",
        uses_process_readiness
    );
    crate::set_fn!(
        scope,
        module,
        "setSchedulerPollingRequired",
        set_scheduler_polling_required
    );
    crate::set_fn!(scope, module, "createWorkload", create_workload);
    crate::set_fn!(
        scope,
        module,
        "createScheduledRealm",
        create_scheduled_realm
    );
    crate::set_fn!(scope, module, "scheduledRealmSend", scheduled_realm_send);
    crate::set_fn!(
        scope,
        module,
        "scheduledRealmSendDirect",
        scheduled_realm_send_direct
    );
    crate::set_fn!(scope, module, "scheduledRealmRecv", scheduled_realm_recv);
    crate::set_fn!(
        scope,
        module,
        "scheduledRealmRecvDecoded",
        scheduled_realm_recv_decoded
    );
    crate::set_fn!(
        scope,
        module,
        "takeScheduledRealmStatus",
        take_scheduled_realm_status
    );
    crate::set_fn!(scope, module, "closeScheduledRealm", close_scheduled_realm);
    crate::set_fn!(scope, module, "forceScheduledRealm", force_scheduled_realm);
    crate::set_fn!(scope, module, "startReactorPool", start_reactor_pool);
    crate::set_fn!(scope, module, "createReactorThread", create_reactor_thread);
    crate::set_fn!(scope, module, "closeReactorThread", close_reactor_thread);
    crate::set_fn!(scope, module, "signalReactorOwner", signal_reactor_owner);
    crate::set_fn!(scope, module, "reactorPoolStats", reactor_pool_stats);
    crate::set_fn!(
        scope,
        module,
        "setReadinessHeartbeat",
        set_readiness_heartbeat
    );
    crate::set_fn!(scope, module, "takeReactorEvents", take_reactor_events);
    crate::set_fn!(scope, module, "stopReactorPool", stop_reactor_pool);
    crate::set_fn!(
        scope,
        module,
        "processReadinessControlFd",
        process_readiness_control_fd
    );
    crate::set_fn!(
        scope,
        module,
        "registerProcessReadiness",
        register_process_readiness
    );
    crate::set_fn!(scope, module, "registerReactorWake", register_reactor_wake);
    crate::set_fn!(
        scope,
        module,
        "takeSharedReadinessChanges",
        take_readiness_changes
    );
    crate::set_fn!(
        scope,
        module,
        "releaseSharedReadinessFd",
        release_readiness_fd
    );
    crate::set_fn!(
        scope,
        module,
        "releaseSharedReadinessFds",
        release_readiness_fds
    );
    crate::set_fn!(
        scope,
        module,
        "routeProcessReadiness",
        route_process_readiness
    );
    crate::set_fn!(
        scope,
        module,
        "takeSharedLoopEvents",
        take_shared_loop_events
    );
    crate::set_fn!(
        scope,
        module,
        "recordReadinessTrace",
        record_readiness_trace
    );
    crate::set_fn!(
        scope,
        module,
        "readinessTraceSnapshot",
        readiness_trace_snapshot
    );
    Some(v8::undefined(scope).into())
}
