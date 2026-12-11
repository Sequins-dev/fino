//! Isolate/workload lifecycle, state machine, slice driving, and completion tracking.

use std::{
    cell::RefCell,
    collections::HashMap,
    os::fd::RawFd,
    rc::Rc,
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
};

use ::v8;

use crate::{
    loader,
    state::{FinoState, ProcessEnv, get_state},
    v8util,
};

use super::{
    diagnostics::{realm_phase, trace_readiness},
    mailbox::{ReadinessChange, mailbox},
    pool::{PoolShared, owner_pools},
};

pub(super) struct Workload {
    pub(super) owner: u32,
    pub(super) context: v8::Global<v8::Context>,
    pub(super) state: Rc<RefCell<FinoState>>,
    pub(super) _module: v8::Global<v8::Module>,
    pub(super) isolate: v8::SharedIsolate,
    pub(super) async_state: Option<crate::async_rt::IsolateAsyncState>,
    pub(super) scheduled: Option<Arc<ScheduledRealmState>>,
    pub(super) port_fds: Option<(RawFd, RawFd)>,
}

pub(super) struct TransferWorkload(pub(super) Workload);

// SAFETY: Workloads cross a thread boundary only while their isolate is exited.
// The receiving worker acquires V8's Locker before entering it, and exactly one
// worker owns the value at a time.
unsafe impl Send for TransferWorkload {}

/// Process-local inputs captured before a reactor constructs the isolate.
///
/// This is deliberately not a network workload format: channels, file
/// descriptors, and completion state are local runtime attachments. Keeping
/// those attachments isolate-free is enough to let any reactor thread claim
/// and initialize the workload.
pub(super) struct PendingWorkloadInner {
    pub(super) entry: String,
    pub(super) entry_policy: crate::state::EntryPolicy,
    pub(super) process_env: ProcessEnv,
    pub(super) package_map_json: Option<String>,
    pub(super) import_rules: Vec<crate::state::ImportRule>,
    pub(super) channel_rx: Option<mpsc::Receiver<crate::realm::thread::ThreadMessage>>,
    pub(super) channel_tx: Option<mpsc::Sender<crate::realm::thread::ThreadMessage>>,
    pub(super) wake_read_fd: Option<RawFd>,
    pub(super) wake_write_fd: Option<RawFd>,
    pub(super) watch_mode: bool,
    pub(super) repl_mode: bool,
    pub(super) realm_data: Option<String>,
    pub(super) realm_bootstrap_data: Option<String>,
    pub(super) reload_requested_signal: Option<Arc<AtomicBool>>,
    pub(super) scheduled: Option<Arc<ScheduledRealmState>>,
    pub(super) port_fds: Option<(RawFd, RawFd)>,
    /// Created before submission so the main loop can watch `wakeFd` before a
    /// reactor has initialized the isolate.
    pub(super) async_pipe: (RawFd, RawFd),
}

pub(super) struct PendingWorkload {
    pub(super) owner: u32,
    pub(super) inner: Option<Box<PendingWorkloadInner>>,
}

impl PendingWorkload {
    /// Construct the isolate on the claiming reactor. On failure, return the
    /// parent-visible completion state so the allocation can be settled.
    pub(super) fn initialize(
        mut self,
    ) -> Result<Workload, (String, Option<Arc<ScheduledRealmState>>)> {
        let inner = self
            .inner
            .take()
            .expect("pending workload already initialized");
        let scheduled = inner.scheduled.clone();
        setup_workload(*inner, self.owner).map_err(|error| (error, scheduled))
    }
}

impl Drop for PendingWorkload {
    fn drop(&mut self) {
        let Some(inner) = self.inner.take() else {
            return;
        };
        retire_owner(self.owner);
        if let Some((wake_read, partner_write)) = inner.port_fds {
            unsafe {
                libc::close(wake_read);
                libc::close(partner_write);
            }
        }
        unsafe {
            libc::close(inner.async_pipe.0);
            libc::close(inner.async_pipe.1);
        }
    }
}

pub(super) struct ActiveWorkload {
    pub(super) saved_async_state: Option<crate::async_rt::IsolateAsyncState>,
    pub(super) locker: v8::Locker<'static>,
}

#[derive(Clone)]
pub(super) enum ScheduledRealmResult {
    Done,
    Reload,
    Error(String),
}

pub(super) struct ScheduledRealmState {
    pub(super) owner: u32,
    pub(super) result: Mutex<Option<ScheduledRealmResult>>,
    pub(super) parent_wake_write: RawFd,
    /// Cross-thread handle used to interrupt the realm's isolate.
    ///
    /// Cooperative termination asks a realm to stop by posting it a message,
    /// which a realm spinning in synchronous JavaScript never observes — it
    /// holds its reactor thread indefinitely, and enough of them wedge the pool.
    /// This is the escape hatch, and V8 supports calling it from another thread
    /// precisely so a supervisor can use it.
    pub(super) isolate_handle: Mutex<Option<v8::IsolateHandle>>,
    /// Set when termination was forced, so the resulting unwind is reported as
    /// a deliberate stop rather than as a realm error.
    pub(super) force_requested: AtomicBool,
}

impl ScheduledRealmState {
    /// Interrupt the realm's JavaScript execution.
    ///
    /// Returns false when the isolate is already gone.
    pub(super) fn force(&self) -> bool {
        self.force_requested.store(true, Ordering::Release);
        let handle = self.isolate_handle.lock().unwrap().clone();
        let interrupted = match handle {
            Some(handle) => handle.terminate_execution(),
            None => false,
        };
        // V8's interrupt cannot wake a parked reactor worker. The parent port
        // may already be closed after call(), so no control frame can provide
        // that wake either. Queue this owner after publishing the request.
        let pool = owner_pools()
            .lock()
            .unwrap()
            .get(&self.owner)
            .and_then(Weak::upgrade);
        if let Some(pool) = pool {
            pool.signal(self.owner);
        }
        interrupted
    }

    pub(super) fn was_forced(&self) -> bool {
        self.force_requested.load(Ordering::Acquire)
    }

    pub(super) fn complete(&self, result: ScheduledRealmResult) {
        *self.result.lock().unwrap() = Some(result);
        crate::fdutil::wake(self.parent_wake_write);
    }
}

impl Drop for ScheduledRealmState {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.parent_wake_write);
        }
    }
}

pub(super) struct ScheduledRealmHandle {
    pub(super) tx: mpsc::Sender<crate::realm::thread::ThreadMessage>,
    pub(super) rx: mpsc::Receiver<crate::realm::thread::ThreadMessage>,
    pub(super) child_wake_write: RawFd,
    pub(super) parent_wake_read: RawFd,
    pub(super) completion_wake_read: RawFd,
    pub(super) state: Arc<ScheduledRealmState>,
}

impl Drop for ScheduledRealmHandle {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.child_wake_write);
            libc::close(self.parent_wake_read);
            libc::close(self.completion_wake_read);
        }
    }
}

pub(super) fn scheduled_realms() -> &'static Mutex<HashMap<u64, ScheduledRealmHandle>> {
    static REALMS: OnceLock<Mutex<HashMap<u64, ScheduledRealmHandle>>> = OnceLock::new();
    REALMS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn setup_workload(inner: PendingWorkloadInner, owner: u32) -> Result<Workload, String> {
    let PendingWorkloadInner {
        entry,
        entry_policy,
        process_env,
        package_map_json,
        import_rules,
        channel_rx,
        channel_tx,
        wake_read_fd,
        wake_write_fd,
        watch_mode,
        repl_mode,
        realm_data,
        realm_bootstrap_data,
        reload_requested_signal,
        scheduled,
        port_fds,
        async_pipe,
    } = inner;
    crate::runtime::init_v8();
    let params = v8::CreateParams::default()
        .array_buffer_allocator(crate::runtime::shared_allocator().clone());
    let mut isolate = crate::v8_isolate_group::new_isolate(params);
    isolate.set_microtasks_policy(v8::MicrotasksPolicy::Explicit);
    isolate.set_allow_atomics_wait(true);
    isolate.set_host_import_module_dynamically_callback(loader::dynamic_import_callback);
    isolate.set_host_initialize_import_meta_object_callback(loader::init_import_meta_callback);
    if let Some(scheduled) = scheduled.as_ref() {
        let handle = isolate.thread_safe_handle();
        *scheduled.isolate_handle.lock().unwrap() = Some(handle.clone());
        // A forced stop may have been requested while this workload was still
        // waiting in the queue and had no isolate handle. Honor it as soon as
        // the handle exists.
        if scheduled.was_forced() {
            handle.terminate_execution();
        }
    }

    let saved_async_state = crate::async_rt::swap_state(Some(
        crate::async_rt::new_state_with_pipe(async_pipe.0, async_pipe.1, Some(owner)),
    ));
    let initialized = (|| {
        if scheduled
            .as_ref()
            .is_some_and(|scheduled| scheduled.was_forced())
        {
            return Err("scheduled Realm was force-terminated during initialization".to_string());
        }
        v8::scope!(let isolate_scope, &mut isolate);
        let queue = v8::MicrotaskQueue::new(isolate_scope, v8::MicrotasksPolicy::Explicit);
        let context = v8::Context::new(
            isolate_scope,
            v8::ContextOptions {
                microtask_queue: Some((&*queue as *const v8::MicrotaskQueue).cast_mut()),
                ..Default::default()
            },
        );
        let scope = &mut v8::ContextScope::new(isolate_scope, context);
        let mut state = FinoState::new_child(
            process_env,
            package_map_json,
            queue,
            import_rules,
            (!entry.is_empty()).then_some(entry),
            None,
            channel_rx,
            channel_tx,
            wake_read_fd,
            wake_write_fd,
            watch_mode,
            repl_mode,
            realm_data,
            realm_bootstrap_data,
            reload_requested_signal,
        );
        state.entry_policy = entry_policy;
        state.bootstrapping = true;
        state.scheduler_workload_owner = owner;
        state.uses_process_readiness = true;
        scope.set_slot(Rc::new(RefCell::new(state)));
        let initial_frame = v8::Array::new(scope, 0);
        scope.set_continuation_preserved_embedder_data(initial_frame.into());

        let source = "import 'internal:bootstrap';";
        let module = {
            v8::tc_scope!(tc, scope);
            loader::compile_builtin_module(tc, source, "internal:scheduled-realm", None)
                .ok_or_else(|| {
                    crate::realm::child::catch_message(tc)
                        .unwrap_or_else(|| "failed to compile scheduled realm".to_string())
                })?
        };
        loader::register_as_builtin(scope, module, "internal:scheduled-realm");
        {
            v8::tc_scope!(tc, scope);
            module
                .instantiate_module(tc, loader::resolve_module_callback)
                .ok_or_else(|| {
                    crate::realm::child::catch_message(tc)
                        .unwrap_or_else(|| "failed to instantiate scheduled realm".to_string())
                })?;
        }
        {
            v8::tc_scope!(tc, scope);
            module.evaluate(tc).ok_or_else(|| {
                crate::realm::child::catch_message(tc)
                    .unwrap_or_else(|| "failed to evaluate scheduled realm".to_string())
            })?;
        }
        if module.get_status() == v8::ModuleStatus::Errored {
            return Err(v8util::js_string(scope, module.get_exception()));
        }
        // An interrupt requested during bootstrap may be consumed by a module
        // evaluation TryCatch. The atomic remains authoritative until setup is
        // complete, so a pending forced stop cannot turn into live user work.
        if scheduled
            .as_ref()
            .is_some_and(|scheduled| scheduled.was_forced())
        {
            return Err("scheduled Realm was force-terminated during initialization".to_string());
        }
        Ok((
            v8::Global::new(scope, context),
            get_state(scope),
            v8::Global::new(scope, module),
        ))
    })();
    let async_state = crate::async_rt::swap_state(saved_async_state);
    let (context, state, module) = match initialized {
        Ok(values) => values,
        Err(error) => {
            // Initialization failure has the same ownership boundary as normal
            // disposal: retire before closing a pipe that the controller may
            // still be watching. Otherwise EOF repeatedly signals a dead owner.
            retire_owner(owner);
            // Dispose the isolate before dropping async_state so post-dispose
            // cleanups (FFI metadata, native owners) run after V8 finishes.
            drop(isolate);
            // The detached async state's Drop closes the eagerly-created wake
            // pipe. These port descriptors otherwise become owned by Workload.
            drop(async_state);
            if let Some((wake_read, partner_write)) = port_fds {
                unsafe {
                    libc::close(wake_read);
                    libc::close(partner_write);
                }
            }
            return Err(error);
        }
    };
    // SAFETY: all state attached to scheduled-realm isolates is transferred
    // with the workload and only accessed while its Locker is held.
    let isolate = match unsafe { isolate.try_into_shared() } {
        Ok(isolate) => isolate,
        Err(error) => {
            retire_owner(owner);
            drop(async_state);
            if let Some((wake_read, partner_write)) = port_fds {
                unsafe {
                    libc::close(wake_read);
                    libc::close(partner_write);
                }
            }
            return Err(format!("failed to share scheduled realm isolate: {error}"));
        }
    };
    Ok(Workload {
        owner,
        context,
        state,
        _module: module,
        isolate,
        async_state,
        scheduled,
        port_fds,
    })
}

pub(super) fn activate(workload: &mut Workload) -> ActiveWorkload {
    let locker = workload.isolate.lock();
    // SAFETY: Locker owns an Arc to the isolate's stable inner allocation.
    // ActiveWorkload is always dropped before its containing Workload, so
    // extending this outer borrow does not permit the SharedIsolate owner to
    // disappear while the guard is live.
    let locker = unsafe { std::mem::transmute::<v8::Locker<'_>, v8::Locker<'static>>(locker) };
    let saved_async_state = crate::async_rt::swap_state(workload.async_state.take());
    ActiveWorkload {
        saved_async_state,
        locker,
    }
}

pub(super) fn deactivate(workload: &mut Workload, active: ActiveWorkload) {
    let ActiveWorkload {
        saved_async_state,
        locker,
    } = active;
    workload.async_state = crate::async_rt::swap_state(saved_async_state);
    // Locker::drop exits the isolate before releasing V8's Locker. Keep that
    // boundary explicit: once this returns, the workload may cross threads.
    drop(locker);
}

/// Enter `workload` on this thread and run its queued `offload()` calls.
pub(super) fn run_offloaded_calls(workload: &mut Workload) {
    let mut active = activate(workload);
    {
        let context_global = workload.context.clone();
        v8::scope!(let isolate_scope, &mut *active.locker);
        let context = v8::Local::new(isolate_scope, &context_global);
        let scope = &mut v8::ContextScope::new(isolate_scope, context);
        crate::async_rt::service_offloaded_calls(scope, &workload.state);
    }
    deactivate(workload, active);
}

/// How long the main realm waits before re-signalling a realm whose remaining
/// work has no pollable descriptor (V8 background tasks, `Atomics.waitAsync`).
pub(super) const SCHEDULER_POLL_INTERVAL_MS: f64 = 1.0;

/// Why a reactor worker stopped driving the realm it had entered.
pub(super) enum Slice {
    /// The realm ran out of work it could complete immediately. Inflight
    /// operations may still be outstanding; a readiness completion signals the
    /// owner when one of them finishes.
    ///
    /// `polling` is set when the realm holds work with no pollable descriptor
    /// (V8 background tasks, `Atomics.waitAsync`) and must be revisited on a
    /// timer rather than purely on signal.
    Quiescent { polling: bool },
    /// The realm still has work, but another ready Realm can use the thread.
    Preempted,
    /// The realm queued `offload()` calls, which must run off the reactor.
    Offload,
    /// The realm finished.
    Settled,
}

/// Drive one realm until it is quiescent, preempted, or finished.
///
/// The realm is stepped for as long as it reports progress. Leaving early is
/// deliberately rare: exiting an isolate and entering another costs a Locker
/// round trip, so a realm that still has completable work keeps the thread
/// unless another claimable Realm is waiting.
pub(super) fn drive_slice(
    workload: &mut Workload,
    active: &mut ActiveWorkload,
    shared: &PoolShared,
) -> Result<Slice, String> {
    // A previous V8 TryCatch may have consumed the interrupt. The request
    // remains authoritative when this owner is scheduled again.
    if workload
        .scheduled
        .as_ref()
        .is_some_and(|scheduled| scheduled.was_forced())
    {
        return Err("scheduled Realm was force-terminated".to_string());
    }
    let owner = workload.owner;
    realm_phase(owner, "running");
    let context_global = workload.context.clone();
    v8::scope!(let isolate_scope, &mut *active.locker);
    let context = v8::Local::new(isolate_scope, &context_global);
    let scope = &mut v8::ContextScope::new(isolate_scope, context);
    crate::realm::child::pump_and_checkpoint(scope);
    let loop_step_fn = workload.state.borrow().loop_step_fn.clone();
    let Some(loop_step_fn) = loop_step_fn else {
        // Bootstrap has not registered a step yet. There is no descriptor to
        // wait on, so revisit this realm on a timer rather than parking it.
        return Ok(Slice::Quiescent { polling: true });
    };
    let receiver: v8::Local<v8::Value> = v8::undefined(scope).into();
    v8::tc_scope!(tc, scope);
    loop {
        let step = v8::Local::new(tc, &loop_step_fn)
            .call(tc, receiver, &[])
            .ok_or_else(|| {
                crate::realm::child::catch_message(tc)
                    .unwrap_or_else(|| "scheduled realm loop step threw".to_string())
            })?
            .number_value(tc)
            .unwrap_or(-1.0);
        if step < 0.0 {
            break;
        }
        let mut progress = step > 0.0;
        progress |= crate::realm::child::pump_and_checkpoint(tc);
        if crate::async_rt::service_scheduled_sync_call(tc, &workload.state) {
            crate::realm::child::pump_and_checkpoint(tc);
            // The TypeScript step cannot see a sync call until the host
            // services it here, so its pre-service result is stale. Give the
            // resolved Promise another turn to install handles, finish the
            // realm, or queue more host work.
            progress = true;
        }
        if crate::async_rt::has_offloaded_calls(&workload.state) {
            return Ok(Slice::Offload);
        }
        if !progress {
            let polling_fn = workload.state.borrow().scheduler_polling_fn.clone();
            let polling = polling_fn
                .as_ref()
                .and_then(|polling_fn| {
                    v8::Local::new(tc, polling_fn)
                        .call(tc, receiver, &[])
                        .map(|value| value.boolean_value(tc))
                })
                .unwrap_or(false);
            return Ok(Slice::Quiescent { polling });
        }
        if shared.should_yield(owner) {
            return Ok(Slice::Preempted);
        }
    }

    let on_done = workload.state.borrow().on_done_fn.clone();
    if let Some(on_done) = on_done {
        v8::tc_scope!(tc, tc);
        v8::Local::new(tc, &on_done)
            .call(tc, receiver, &[])
            .ok_or_else(|| {
                crate::realm::child::catch_message(tc)
                    .unwrap_or_else(|| "scheduled realm completion hook threw".to_string())
            })?;
        crate::realm::child::pump_and_checkpoint(tc);
    }
    if let Some(error) = workload.state.borrow_mut().entry_error.take() {
        return Err(error);
    }
    Ok(Slice::Settled)
}

pub(super) fn retire_owner(owner: u32) {
    // Make retirement visible before any of this workload's descriptors are
    // closed. A queued kqueue completion can otherwise run after the OS has
    // recycled an async wake fd and re-arm that descriptor for this old owner,
    // replacing the successor owner's filter.
    owner_pools().lock().unwrap().remove(&owner);
    let mut inner = mailbox().inner.lock().unwrap();
    if let Some(events) = inner.events.remove(&owner) {
        for event in events {
            trace_readiness(
                event[7] as u64,
                owner,
                "discarded-owner-retired",
                event[0],
                event[1] as i32,
                event[5],
            );
        }
    }
    let mut change = ReadinessChange::control(0.0, 0.0);
    change.cancel_owner = Some(owner);
    inner.changes.push(change);
    drop(inner);
    mailbox().notify();
}

pub(super) fn drop_workload(mut workload: Workload) {
    let owner = workload.owner;
    realm_phase(owner, "disposing");
    // Clear any pending interrupt before entering the isolate for teardown, so
    // a forced termination cannot unwind the disposal path itself.
    workload
        .isolate
        .thread_safe_handle()
        .cancel_terminate_execution();
    let active = activate(&mut workload);
    retire_owner(workload.owner);
    crate::profiler::finish_realm_profile(&mut workload.state.borrow_mut());
    if let Some(pointer) = workload.state.borrow_mut().cpu_profiler.take() {
        unsafe { crate::profiler::dispose_profiler(pointer) };
    }
    workload.state.borrow_mut().loop_step_fn = None;
    workload.state.borrow_mut().scheduler_polling_fn = None;
    workload.state.borrow_mut().on_done_fn = None;
    workload.state.borrow_mut().sync_call_fn = None;
    workload.state.borrow_mut().sync_call_resolver = None;
    deactivate(&mut workload, active);
    if let Some((wake_read, partner_write)) = workload.port_fds.take() {
        unsafe {
            libc::close(wake_read);
            libc::close(partner_write);
        }
    }
    drop(workload);
    realm_phase(owner, "disposed");
}
