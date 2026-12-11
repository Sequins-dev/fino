use std::{
    collections::VecDeque,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

use crate::fdutil::create_pipe;

use super::{
    diagnostics::{ReadinessTrace, ReadinessTraceEvent, SchedulingDiagnostic},
    mailbox::MailboxInner,
    next_owner,
    pool::{
        Claim, CurrentState, PoolItem, PoolShared, PoolWorkload, owner_pools, take_stopped_pool,
    },
    workload::PendingWorkload,
};

#[test]
fn scheduling_diagnostics_preserve_first_wake_and_account_separate_slices() {
    let mut diagnostic = SchedulingDiagnostic::default();
    diagnostic.signal(10);
    diagnostic.signal(20);
    diagnostic.dispatch(40);
    diagnostic.finish_slice(50);
    diagnostic.signal(60);
    diagnostic.dispatch(65);
    diagnostic.finish_slice(85);
    assert_eq!(diagnostic.signals, 3);
    assert_eq!(diagnostic.dispatches, 2);
    assert_eq!(diagnostic.queue_total_us, 35);
    assert_eq!(diagnostic.queue_max_us, 30);
    assert_eq!(diagnostic.slice_total_us, 30);
    assert_eq!(diagnostic.slice_max_us, 20);
    assert_eq!(diagnostic.ready_since_us, None);
    assert_eq!(diagnostic.slice_started_us, None);
}

#[test]
fn an_older_ready_realm_is_not_starved_by_new_arrivals() {
    let pool = Arc::new(PoolShared::new());
    let (worker, wake) = pool.register_worker();
    let stop = AtomicBool::new(false);
    let submit = |owner| {
        // Admission and claiming do not enter V8. An empty Pending value
        // lets this exercise the actual queue without initializing isolates.
        pool.submit(PoolItem {
            owner,
            workload: PoolWorkload::Pending(PendingWorkload { owner, inner: None }),
        });
    };
    let oldest = next_owner();
    submit(oldest);
    let mut admitted = false;
    for _ in 0..64 {
        submit(next_owner());
        let Claim::Work(item) = pool.claim(worker, &wake, None, &stop, CurrentState::Idle) else {
            panic!("ready queue returned no work");
        };
        admitted |= item.owner == oldest;
        pool.finish(item.owner);
        owner_pools().lock().unwrap().remove(&item.owner);
        if admitted {
            break;
        }
    }
    // Every arrival has the same priority and there is always a free
    // worker. New work must not postpone an already accepted wake forever.
    assert!(
        admitted,
        "64 newer Realms overtook the oldest accepted wake"
    );
}

#[test]
fn a_native_wake_burst_does_not_hide_another_ready_realm() {
    let pool = Arc::new(PoolShared::new());
    let (worker, _) = pool.register_worker();
    let current = next_owner();
    let waiting = next_owner();
    pool.inner.lock().unwrap().residents.insert(current, worker);
    pool.submit(PoolItem {
        owner: waiting,
        workload: PoolWorkload::Pending(PendingWorkload {
            owner: waiting,
            inner: None,
        }),
    });
    for _ in 0..1_000 {
        assert!(pool.signal(current));
    }
    assert!(
        pool.should_yield(current),
        "own wake burst hides waiting Realm"
    );
    assert_eq!(
        pool.inner.lock().unwrap().ready.len(),
        2,
        "one queue entry per owner"
    );
}

#[test]
fn a_ready_realm_entered_elsewhere_does_not_preempt_this_worker() {
    let pool = PoolShared::new();
    let (worker_a, _) = pool.register_worker();
    let (worker_b, _) = pool.register_worker();
    let current = next_owner();
    let other = next_owner();
    {
        let mut inner = pool.inner.lock().unwrap();
        inner.residents.insert(current, worker_a);
        inner.residents.insert(other, worker_b);
    }
    pool.signal(other);
    assert!(!pool.should_yield(current));
    // Once the isolate is released by its worker, it can use ours.
    pool.inner.lock().unwrap().residents.remove(&other);
    pool.sync_claimable();
    assert!(pool.should_yield(current));
}

fn pending_item(owner: u32) -> PoolItem {
    PoolItem {
        owner,
        workload: PoolWorkload::Pending(PendingWorkload { owner, inner: None }),
    }
}

fn claim_order(pool: &PoolShared, worker: usize, wake: &Condvar, count: usize) -> Vec<u32> {
    let stop = AtomicBool::new(false);
    (0..count)
        .map(|_| {
            let Claim::Work(item) = pool.claim(worker, wake, None, &stop, CurrentState::Idle)
            else {
                panic!("ready queue returned no work");
            };
            pool.finish(item.owner);
            item.owner
        })
        .collect()
}

#[test]
fn a_realm_blocking_a_native_thread_is_admitted_before_ordinary_readiness() {
    let pool = Arc::new(PoolShared::new());
    let (worker, wake) = pool.register_worker();
    let [first, second, blocked, later_blocked] = [(); 4].map(|_| next_owner());
    for owner in [first, second, blocked, later_blocked] {
        pool.inner
            .lock()
            .unwrap()
            .parked
            .insert(owner, pending_item(owner));
    }
    pool.signal(first);
    pool.signal(second);
    // Already queued behind `first` and `second`; the blocked native call
    // moves it rather than adding a second entry.
    pool.signal(blocked);
    assert!(pool.signal_urgent(blocked));
    assert!(pool.signal_urgent(later_blocked));
    assert!(pool.signal_urgent(blocked));
    {
        let inner = pool.inner.lock().unwrap();
        assert_eq!(inner.urgent, VecDeque::from([blocked, later_blocked]));
        assert_eq!(inner.ready, VecDeque::from([first, second]));
    }
    assert_eq!(
        claim_order(&pool, worker, &wake, 4),
        [blocked, later_blocked, first, second],
        "urgent owners first, each lane in signal order"
    );
}

#[test]
fn a_realm_blocking_a_native_thread_preempts_at_the_next_step() {
    let pool = PoolShared::new();
    let (worker_a, _) = pool.register_worker();
    let (worker_b, _) = pool.register_worker();
    let current = next_owner();
    let blocked = next_owner();
    {
        let mut inner = pool.inner.lock().unwrap();
        inner.residents.insert(current, worker_a);
        inner.residents.insert(blocked, worker_b);
    }
    assert!(pool.signal_urgent(blocked));
    assert!(
        !pool.should_yield(current),
        "only the worker holding the Realm can run it"
    );
    let mut inner = pool.inner.lock().unwrap();
    inner.residents.remove(&blocked);
    inner.parked.insert(blocked, pending_item(blocked));
    drop(inner);
    pool.sync_claimable();
    assert!(pool.should_yield(current));
}

#[test]
fn an_urgent_realm_held_by_another_worker_keeps_its_place() {
    let pool = PoolShared::new();
    let (worker_a, wake_a) = pool.register_worker();
    let (worker_b, _) = pool.register_worker();
    let held = next_owner();
    let free = next_owner();
    let ordinary = next_owner();
    {
        let mut inner = pool.inner.lock().unwrap();
        inner.residents.insert(held, worker_b);
        inner.parked.insert(free, pending_item(free));
        inner.parked.insert(ordinary, pending_item(ordinary));
    }
    pool.signal(ordinary);
    pool.signal_urgent(held);
    pool.signal_urgent(free);
    assert_eq!(claim_order(&pool, worker_a, &wake_a, 2), [free, ordinary]);
    assert_eq!(
        pool.inner.lock().unwrap().urgent,
        VecDeque::from([held]),
        "left at the front for the worker that holds it"
    );
}

#[test]
fn an_offloaded_realm_keeps_its_wakes_until_it_returns() {
    let pool = Arc::new(PoolShared::new());
    let (worker, wake) = pool.register_worker();
    let away = next_owner();
    let other = next_owner();
    {
        let mut inner = pool.inner.lock().unwrap();
        inner.offloaded.insert(away);
        inner.parked.insert(other, pending_item(other));
    }
    assert!(
        pool.signal_urgent(away),
        "an offloaded realm still records wakes"
    );
    assert!(pool.signal(other));
    {
        let inner = pool.inner.lock().unwrap();
        assert_eq!(inner.wake_target(away), None, "no worker can run it yet");
    }
    assert!(
        !pool.should_yield(other),
        "an offloaded realm cannot take the worker"
    );
    assert_eq!(claim_order(&pool, worker, &wake, 1), [other]);
    assert_eq!(
        pool.inner.lock().unwrap().urgent,
        VecDeque::from([away]),
        "its wake keeps its place"
    );
    pool.return_offloaded(pending_item(away));
    {
        let inner = pool.inner.lock().unwrap();
        assert!(!inner.offloaded.contains(&away));
        assert_eq!(
            inner
                .urgent
                .iter()
                .chain(inner.ready.iter())
                .filter(|o| **o == away)
                .count(),
            1,
            "returning does not queue it twice"
        );
    }
    assert_eq!(claim_order(&pool, worker, &wake, 1), [away]);
}

#[test]
fn a_returning_realm_is_queued_even_without_a_wake() {
    let pool = Arc::new(PoolShared::new());
    let (worker, wake) = pool.register_worker();
    let away = next_owner();
    pool.inner.lock().unwrap().offloaded.insert(away);
    pool.return_offloaded(pending_item(away));
    assert_eq!(
        claim_order(&pool, worker, &wake, 1),
        [away],
        "settled offload promises are work only a worker can run"
    );
}

#[test]
fn pool_shutdown_waits_for_offloaded_realms_to_return() {
    let pool = Arc::new(PoolShared::new());
    let away = next_owner();
    pool.inner.lock().unwrap().offloaded.insert(away);
    let registry = Mutex::new(Some(Arc::clone(&pool)));
    let returning = Arc::clone(&pool);
    let thread = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(50));
        returning.return_offloaded(pending_item(away));
    });
    let stopped = take_stopped_pool(&registry).unwrap();
    thread.join().unwrap();
    let inner = stopped.inner.lock().unwrap();
    assert!(inner.offloaded.is_empty());
    assert!(
        inner.parked.contains_key(&away),
        "the returned realm is parked for disposal"
    );
    assert!(
        !inner.pending_signals.contains_key(&away),
        "a stopped pool queues nothing"
    );
}

#[test]
fn urgent_signals_stop_at_shutdown_and_retirement() {
    let pool = PoolShared::new();
    let owner = next_owner();
    assert!(!pool.signal_urgent(owner), "unknown owners are not queued");
    pool.inner
        .lock()
        .unwrap()
        .parked
        .insert(owner, pending_item(owner));
    pool.inner.lock().unwrap().shutdown = true;
    assert!(!pool.signal_urgent(owner));
    assert!(pool.inner.lock().unwrap().urgent.is_empty());
}

#[test]
fn pool_shutdown_refuses_attached_workers_without_mutation() {
    let pool = Arc::new(PoolShared::new());
    pool.register_worker();
    let registry = Mutex::new(Some(Arc::clone(&pool)));
    assert!(take_stopped_pool(&registry).is_err());
    assert!(registry.lock().unwrap().is_some());
    assert!(!pool.inner.lock().unwrap().shutdown);
    pool.unregister_worker();
    let stopped = take_stopped_pool(&registry).unwrap();
    assert!(stopped.inner.lock().unwrap().shutdown);
}

#[test]
fn pool_shutdown_allows_an_in_flight_native_notification() {
    let pool = Arc::new(PoolShared::new());
    let weak = Arc::downgrade(&pool);
    let registry = Mutex::new(Some(pool));
    // A producer already upgraded its owner route, but has not signalled
    // yet. This is not an attached reactor thread.
    let notification = weak.upgrade().unwrap();
    notification.inner.lock().unwrap().residents.insert(123, 0);
    let stopped =
        take_stopped_pool(&registry).expect("native notification must not prevent shutdown");
    assert!(registry.lock().unwrap().is_none());
    assert!(!notification.signal(123));
    drop(stopped);
    assert!(
        weak.upgrade().is_some(),
        "the producer retains the pool's wake pipe"
    );
    drop(notification);
    assert!(weak.upgrade().is_none());
}

#[test]
fn native_notifications_target_the_owner_and_stop_at_retirement() {
    let pool = Arc::new(PoolShared::new());
    let (worker, _) = pool.register_worker();
    let owner = next_owner();
    let other = next_owner();
    pool.inner.lock().unwrap().residents.insert(owner, worker);
    owner_pools()
        .lock()
        .unwrap()
        .insert(owner, Arc::downgrade(&pool));
    let (read, write) = create_pipe().unwrap();
    let previous = crate::async_rt::swap_state(Some(crate::async_rt::new_state_with_pipe(
        read,
        write,
        Some(owner),
    )));
    let (_, wake) = crate::async_rt::completion_handle().unwrap();
    drop(crate::async_rt::swap_state(previous));
    // No controller exists in this test. All three queue producers share
    // this handle, which outlives the entered isolate state.
    wake.notify();
    assert_eq!(
        pool.inner.lock().unwrap().pending_signals.get(&owner),
        Some(&1)
    );
    let mut byte = 0_u8;
    assert_eq!(
        unsafe { libc::read(read, (&mut byte as *mut u8).cast(), 1) },
        -1
    );
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::EAGAIN)
    );
    pool.finish(owner);
    owner_pools().lock().unwrap().remove(&owner);
    pool.inner.lock().unwrap().residents.insert(other, worker);
    wake.notify();
    assert!(pool.inner.lock().unwrap().pending_signals.is_empty());
}

#[test]
fn readiness_trace_is_bounded_and_reports_eviction() {
    let mut trace = ReadinessTrace::default();
    for operation in 1..=5 {
        trace.push(
            ReadinessTraceEvent {
                sequence: 0,
                elapsed_us: 0,
                operation,
                owner: 7,
                stage: "registered".to_owned(),
                ident: 9.0,
                filter: -1,
                token: 9.0,
            },
            3,
        );
    }
    assert_eq!(trace.sequence, 5);
    assert_eq!(trace.dropped, 2);
    assert_eq!(
        trace
            .events
            .iter()
            .map(|event| event.operation)
            .collect::<Vec<_>>(),
        vec![3, 4, 5]
    );
    assert_eq!(trace.events.front().unwrap().sequence, 3);
}

#[test]
fn readiness_borrow_survives_original_descriptor_reuse() {
    let (read, write) = create_pipe().unwrap();
    let mut mailbox = MailboxInner::default();
    assert!(mailbox.borrow_fd(-1).is_err());
    assert!(mailbox.borrowed_fds.is_empty());
    let borrowed = mailbox.borrow_fd(read).unwrap();
    assert_ne!(borrowed, read);
    unsafe {
        // Replace the original number with the pipe's write endpoint.
        assert_eq!(libc::dup2(write, read), read);
        assert_eq!(libc::write(write, b"x".as_ptr().cast(), 1), 1);
        let mut byte = 0_u8;
        assert_eq!(libc::read(borrowed, (&mut byte as *mut u8).cast(), 1), 1);
        assert_eq!(byte, b'x');
        libc::close(read);
        libc::close(write);
    }
    mailbox.borrowed_fds.remove(&borrowed);
    assert!(mailbox.borrowed_fds.is_empty());
}

#[test]
fn retired_ready_entries_do_not_hide_waiting_work() {
    let pool = PoolShared::new();
    {
        let mut inner = pool.inner.lock().unwrap();
        inner.ready.push_back(1);
        inner.pending_signals.insert(3, 1);
        inner.ready.push_back(3);
    }
    pool.sync_claimable();
    assert!(pool.should_yield(1));
}

#[test]
fn empty_pool_waits_for_work() {
    let pool = Arc::new(PoolShared::new());
    let (worker, wake) = pool.register_worker();
    let stop = Arc::new(AtomicBool::new(false));
    let worker_pool = Arc::clone(&pool);
    let worker_stop = Arc::clone(&stop);
    let worker_wake = Arc::clone(&wake);
    let (result_tx, result_rx) = mpsc::channel();
    let joiner = std::thread::spawn(move || {
        result_tx
            .send(worker_pool.claim(worker, &worker_wake, None, &worker_stop, CurrentState::Idle))
            .unwrap();
    });

    assert!(
        result_rx.recv_timeout(Duration::from_millis(10)).is_err(),
        "an empty pool must not claim an initial workload"
    );
    {
        let _guard = pool.inner.lock().unwrap();
        stop.store(true, Ordering::Release);
    }
    wake.notify_all();
    assert!(matches!(
        result_rx.recv_timeout(Duration::from_secs(1)).unwrap(),
        Claim::Shutdown
    ));
    joiner.join().unwrap();
}

/// A signal must reach only the worker that can act on it: the resident
/// when the realm is entered, otherwise a single waiting worker.
#[test]
fn signals_target_only_the_worker_that_can_act() {
    let pool = PoolShared::new();
    let (worker_a, _wake_a) = pool.register_worker();
    let (worker_b, _wake_b) = pool.register_worker();
    let inner = &mut *pool.inner.lock().unwrap();
    inner.waiting.push_back(worker_a);
    inner.waiting.push_back(worker_b);

    // Entered by B: only B can run it, regardless of who is waiting.
    inner.residents.insert(9, worker_b);
    assert_eq!(inner.wake_target(9), Some(worker_b));

    // Entered nowhere: the longest-waiting worker takes it, and exactly one
    // worker is chosen rather than the whole pool.
    assert_eq!(inner.wake_target(4), Some(worker_a));

    // Nobody waiting: no wake-up is owed, because a running worker always
    // re-examines the queue before parking.
    inner.waiting.clear();
    assert_eq!(inner.wake_target(4), None);
    // A resident is still woken even when it is the only worker left.
    assert_eq!(inner.wake_target(9), Some(worker_b));
}

#[test]
fn drive_slice_does_not_hold_state_borrow_across_scheduler_polling_fn() {
    use super::workload::{Slice, Workload, activate, deactivate, drive_slice, drop_workload};
    crate::runtime::init_v8();
    let params = v8::CreateParams::default()
        .array_buffer_allocator(crate::runtime::shared_allocator().clone());
    let mut isolate = crate::v8_isolate_group::new_isolate(params);
    isolate.set_microtasks_policy(v8::MicrotasksPolicy::Explicit);

    let (context_global, state_rc, module_global) = {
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
        let env = crate::state::ProcessEnv {
            root: std::env::current_dir().unwrap(),
            args: Vec::new(),
            env_vars: std::collections::HashMap::new(),
            exec_path: String::new(),
        };
        let mut state = crate::state::FinoState::new_root(env, None, queue, Vec::new());

        fn step_zero(
            scope: &mut v8::PinScope,
            _args: v8::FunctionCallbackArguments,
            mut rv: v8::ReturnValue,
        ) {
            rv.set(v8::Number::new(scope, 0.0).into());
        }

        fn polling_mutates_state(
            scope: &mut v8::PinScope,
            _args: v8::FunctionCallbackArguments,
            mut rv: v8::ReturnValue,
        ) {
            // Re-entrantly borrowing FinoState mutably would panic if
            // drive_slice held workload.state.borrow() across the call.
            let state_rc = crate::state::get_state(scope);
            let mut st = state_rc.borrow_mut();
            st.bootstrapping = false;
            rv.set(v8::Boolean::new(scope, true).into());
        }

        let step_fn = v8::Function::new(scope, step_zero).unwrap();
        let polling_fn = v8::Function::new(scope, polling_mutates_state).unwrap();
        state.loop_step_fn = Some(v8::Global::new(scope, step_fn));
        state.scheduler_polling_fn = Some(v8::Global::new(scope, polling_fn));
        let state_rc = std::rc::Rc::new(std::cell::RefCell::new(state));
        scope.set_slot(std::rc::Rc::clone(&state_rc));
        let module =
            crate::loader::compile_builtin_module(scope, "export {};", "internal:test-l3", None)
                .unwrap();
        (
            v8::Global::new(scope, context),
            state_rc,
            v8::Global::new(scope, module),
        )
    };

    let shared_isolate = unsafe { isolate.try_into_shared() }.unwrap();
    let owner = next_owner();
    let mut workload = Workload {
        owner,
        context: context_global,
        state: state_rc,
        _module: module_global,
        isolate: shared_isolate,
        async_state: Some(crate::async_rt::new_state()),
        scheduled: None,
        port_fds: None,
    };
    let pool = PoolShared::new();
    let mut active = activate(&mut workload);
    let slice = drive_slice(&mut workload, &mut active, &pool).expect("drive_slice must not panic");
    deactivate(&mut workload, active);
    assert!(matches!(slice, Slice::Quiescent { polling: true }));
    drop_workload(workload);
}

#[test]
fn claimable_atomic_tracks_submit_claim_offload_finish_and_shutdown() {
    let pool = Arc::new(PoolShared::new());
    let (worker, wake) = pool.register_worker();
    let stop = AtomicBool::new(false);
    let a = next_owner();
    let b = next_owner();

    assert_eq!(pool.claimable_hint(), 0);
    assert!(!pool.should_yield(a));

    // Submitting a parked workload makes it claimable.
    pool.submit(pending_item(a));
    assert_eq!(pool.claimable_hint(), 1);
    assert!(pool.should_yield(b));

    // Claiming moves `a` to resident -> claimable drops to 0.
    let Claim::Work(item_a) = pool.claim(worker, &wake, None, &stop, CurrentState::Idle) else {
        panic!("expected to claim a");
    };
    assert_eq!(item_a.owner, a);
    assert_eq!(pool.claimable_hint(), 0);
    assert!(!pool.should_yield(a));

    // Signalling resident `a` itself does not increment claimable.
    assert!(pool.signal(a));
    assert_eq!(pool.claimable_hint(), 0);
    assert!(!pool.should_yield(a));

    // Submitting a second parked workload increments claimable to 1 -> `a` yields.
    pool.submit(pending_item(b));
    assert_eq!(pool.claimable_hint(), 1);
    assert!(pool.should_yield(a));

    // Returning an offloaded realm increments claimable; claiming decrements it.
    let c = next_owner();
    pool.inner.lock().unwrap().offloaded.insert(c);
    assert!(pool.signal(c));
    assert_eq!(
        pool.claimable_hint(),
        1,
        "offloaded owner is not claimable until it returns"
    );
    pool.return_offloaded(pending_item(c));
    assert_eq!(pool.claimable_hint(), 2);

    // Finish remaining owners cleanly and verify shutdown sets claimable > 0.
    assert_eq!(claim_order(&pool, worker, &wake, 2), [b, c]);
    pool.finish(a);
    owner_pools().lock().unwrap().remove(&a);
    owner_pools().lock().unwrap().remove(&b);
    assert_eq!(pool.claimable_hint(), 0);
    assert!(!pool.should_yield(a));

    pool.unregister_worker();
    let registry = Mutex::new(Some(Arc::clone(&pool)));
    let stopped = take_stopped_pool(&registry).unwrap();
    assert!(stopped.claimable_hint() > 0);
    assert!(stopped.should_yield(a));
}

#[test]
fn dup_cloexec_and_track_borrowed_fd_work_outside_mailbox_lock() {
    use super::mailbox::dup_cloexec;
    let (read, write) = create_pipe().unwrap();
    let owned = dup_cloexec(read).expect("dup_cloexec should duplicate readable pipe");
    let mut mailbox = MailboxInner::default();
    let borrowed = mailbox.track_borrowed_fd(owned);
    assert_ne!(borrowed, read);
    let removed = mailbox.borrowed_fds.remove(&borrowed);
    assert!(mailbox.borrowed_fds.is_empty());
    // Dropping outside the lock closes the borrowed fd without affecting `read`.
    drop(removed);
    unsafe {
        assert_eq!(libc::write(write, b"z".as_ptr().cast(), 1), 1);
        let mut byte = 0u8;
        assert_eq!(libc::read(read, (&mut byte as *mut u8).cast(), 1), 1);
        assert_eq!(byte, b'z');
        libc::close(read);
        libc::close(write);
    }
}
