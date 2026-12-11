//! Reactor thread pool, work admission, offload handoff, and worker scheduling loop.

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        Arc, Condvar, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
};

use crate::fdutil::WakePipe;

use super::{
    diagnostics::{SchedulingDiagnostic, realm_phase, realm_scheduling},
    mailbox::{SIGNALS_DROPPED, request_scheduler_poll},
    workload::{
        ActiveWorkload, PendingWorkload, SCHEDULER_POLL_INTERVAL_MS, ScheduledRealmResult, Slice,
        TransferWorkload, Workload, activate, deactivate, drive_slice, drop_workload,
        run_offloaded_calls,
    },
};

thread_local! {
    pub(super) static REACTOR_THREADS: RefCell<HashMap<u64, ReactorThread>> = RefCell::new(HashMap::new());
}

pub(super) fn process_pool() -> &'static Mutex<Option<Arc<PoolShared>>> {
    static POOL: OnceLock<Mutex<Option<Arc<PoolShared>>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(None))
}

pub(super) fn owner_pools() -> &'static Mutex<HashMap<u32, Weak<PoolShared>>> {
    static POOLS: OnceLock<Mutex<HashMap<u32, Weak<PoolShared>>>> = OnceLock::new();
    POOLS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A parked realm in transit to or from a blocking-pool thread.
struct OffloadedItem(PoolItem);

// SAFETY: as for `TransferWorkload`, the isolate is exited whenever the item
// crosses threads, and exactly one thread owns it at a time.
unsafe impl Send for OffloadedItem {}

/// Realms handed to a blocking-pool thread so far, for diagnostics and tests.
pub(super) static OFFLOADS: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy)]
pub(super) enum PoolEventKind {
    Activated,
    Settled,
    Error,
}

pub(super) struct PoolEvent {
    pub(super) kind: PoolEventKind,
    pub(super) worker: usize,
    pub(super) owner: u32,
    pub(super) error: Option<String>,
}

pub(super) enum PoolWorkload {
    /// Submitted but not yet claimed by a reactor; no isolate exists yet.
    Pending(PendingWorkload),
    /// Initialized isolate, movable between threads only while exited.
    Live(Box<TransferWorkload>),
}

pub(super) struct PoolItem {
    pub(super) owner: u32,
    pub(super) workload: PoolWorkload,
}

impl PoolItem {
    fn live_mut(&mut self) -> &mut Workload {
        match &mut self.workload {
            PoolWorkload::Live(workload) => &mut workload.0,
            PoolWorkload::Pending(_) => unreachable!("resident workload has no isolate"),
        }
    }

    fn into_live(self) -> Workload {
        match self.workload {
            PoolWorkload::Live(workload) => workload.0,
            PoolWorkload::Pending(_) => unreachable!("resident workload has no isolate"),
        }
    }
}

struct Resident {
    item: PoolItem,
    active: ActiveWorkload,
}

pub(super) struct PoolSharedInner {
    pub(super) attached_workers: usize,
    pub(super) parked: HashMap<u32, PoolItem>,
    pub(super) events: VecDeque<PoolEvent>,
    // Owners are never reused. Each pending owner appears once, in first-wake
    // order; counts are diagnostic and never change admission order.
    pub(super) ready: VecDeque<u32>,
    /// Owners with a native thread blocked until the Realm runs a callback,
    /// such as SQLite waiting on a JS VFS operation. Admitted before `ready`:
    /// the blocked thread may hold locks or other resources that every other
    /// user of them is waiting on, and the Realm needs only a short turn to
    /// release it. An owner is in at most one of the two lanes.
    pub(super) urgent: VecDeque<u32>,
    pub(super) pending_signals: HashMap<u32, usize>,
    /// Which worker currently has each entered realm. Supersedes a bare set of
    /// active owners: knowing *where* a realm is entered is what lets a signal
    /// wake the one worker that can actually run it.
    pub(super) residents: HashMap<u32, usize>,
    /// Realms running `offload()` calls on a blocking-pool thread. They are
    /// neither parked nor resident: no worker may claim them, and their wakes
    /// keep their place in the lanes until they return.
    pub(super) offloaded: HashSet<u32>,
    /// Workers blocked in `claim`, in the order they parked.
    pub(super) waiting: VecDeque<usize>,
    /// Per-worker wake-ups. All share `inner` as their mutex, so a signal can
    /// name its target instead of waking the whole pool.
    pub(super) wakes: Vec<Arc<Condvar>>,
    pub(super) shutdown: bool,
    /// Number of owners currently in `ready` or `urgent` with a pending signal
    /// that are neither resident nor offloaded. Mirrored to `PoolShared::claimable`
    /// (plus `usize::from(shutdown)`) so `should_yield` short-circuits lock-free.
    claimable_count: usize,
    next_worker: usize,
}

impl PoolSharedInner {
    /// Wake the worker that has `owner` entered, or one arbitrary parked
    /// worker when the realm is not entered anywhere.
    ///
    /// Only the resident worker can run a realm it already holds, so a blanket
    /// wake-up would drag every other worker out of the kernel to discover it
    /// has nothing to do. Measured on an 18-processor host, that cost I/O-bound
    /// realms roughly 2-3x per operation against a single-threaded pool.
    fn wake_for(&mut self, owner: u32) {
        if let Some(worker) = self.wake_target(owner) {
            self.wake_worker(worker);
        }
    }

    /// Which worker, if any, should be woken for `owner` becoming runnable.
    ///
    /// A realm that is entered can only be run by the worker holding it. One
    /// that is not entered can be claimed by whichever worker reaches it first,
    /// so the longest-waiting one is woken. When no worker is waiting, none
    /// needs waking: every worker re-examines the queue before it parks.
    pub(super) fn wake_target(&self, owner: u32) -> Option<usize> {
        if let Some(worker) = self.residents.get(&owner).copied() {
            return Some(worker);
        }
        // An offloaded realm is claimable only once it returns, and returning
        // wakes a worker itself.
        if self.offloaded.contains(&owner) {
            return None;
        }
        self.waiting.front().copied()
    }

    /// Wake one waiting worker, if any is parked.
    ///
    /// A realm nobody has entered can be claimed by whichever worker gets there
    /// first, so a single wake-up suffices. If every worker is busy, none needs
    /// waking: each re-examines the queue before it parks.
    fn wake_any(&mut self) {
        if let Some(worker) = self.waiting.front().copied() {
            self.wake_worker(worker);
        }
    }

    /// Notify one worker, and stop offering it to the next signal.
    ///
    /// A woken worker only takes itself out of `waiting` once it re-acquires
    /// the queue lock inside `claim`. Until then it is still `waiting.front()`,
    /// so a burst of signals would every one of them target the same worker: N
    /// realms become runnable, one worker wakes, it claims one of them, and the
    /// rest sit in the ready queue with every other worker still asleep. Nothing
    /// re-examines the queue until an unrelated signal happens by, which is a
    /// wake-up delayed by however long that takes rather than one that is lost.
    ///
    /// Removing the worker here makes each signal reach a different one.
    /// `claim` already removes itself defensively, so this only moves that
    /// bookkeeping earlier.
    fn wake_worker(&mut self, worker: usize) {
        if let Some(index) = self.waiting.iter().position(|entry| *entry == worker) {
            self.waiting.remove(index);
        }
        if let Some(wake) = self.wakes.get(worker) {
            wake.notify_all();
        }
    }

    fn wake_all(&mut self) {
        for wake in &self.wakes {
            wake.notify_all();
        }
    }
}

pub(super) struct PoolShared {
    pub(super) inner: Mutex<PoolSharedInner>,
    /// Lock-free mirror of `inner.claimable_count + usize::from(inner.shutdown)`
    /// so `should_yield` short-circuits with a single `Relaxed` atomic load when `0`.
    claimable: AtomicUsize,
    pub(super) wake: WakePipe,
    /// Signalled, under `inner`, whenever an offloaded realm returns.
    pub(super) offload_returned: Condvar,
}

impl PoolShared {
    pub(super) fn new() -> Self {
        let inner = PoolSharedInner {
            attached_workers: 0,
            parked: HashMap::new(),
            events: VecDeque::new(),
            ready: VecDeque::new(),
            urgent: VecDeque::new(),
            pending_signals: HashMap::new(),
            residents: HashMap::new(),
            offloaded: HashSet::new(),
            waiting: VecDeque::new(),
            wakes: Vec::new(),
            shutdown: false,
            claimable_count: 0,
            next_worker: 0,
        };
        Self {
            inner: Mutex::new(inner),
            claimable: AtomicUsize::new(0),
            wake: WakePipe::new().expect("wake pipe"),
            offload_returned: Condvar::new(),
        }
    }

    #[inline]
    fn publish_claimable(&self, inner: &PoolSharedInner) {
        self.claimable.store(
            inner.claimable_count + usize::from(inner.shutdown),
            Ordering::Release,
        );
    }

    #[cfg(test)]
    pub(super) fn sync_claimable(&self) {
        let mut inner = self.inner.lock().unwrap();
        let count = inner
            .urgent
            .iter()
            .chain(inner.ready.iter())
            .filter(|owner| {
                inner.pending_signals.contains_key(owner)
                    && !inner.residents.contains_key(owner)
                    && !inner.offloaded.contains(owner)
            })
            .count();
        inner.claimable_count = count;
        self.publish_claimable(&inner);
    }

    #[cfg(test)]
    pub(super) fn claimable_hint(&self) -> usize {
        self.claimable.load(Ordering::Relaxed)
    }

    /// Allocate a worker slot and its wake-up.
    pub(super) fn register_worker(&self) -> (usize, Arc<Condvar>) {
        let mut inner = self.inner.lock().unwrap();
        let worker = inner.next_worker;
        inner.next_worker += 1;
        inner.attached_workers += 1;
        let wake = Arc::new(Condvar::new());
        inner.wakes.push(Arc::clone(&wake));
        (worker, wake)
    }

    pub(super) fn unregister_worker(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.attached_workers -= 1;
    }

    pub(super) fn submit(self: &Arc<Self>, item: PoolItem) -> u32 {
        let owner = item.owner;
        owner_pools()
            .lock()
            .unwrap()
            .insert(owner, Arc::downgrade(self));
        let mut inner = self.inner.lock().unwrap();
        debug_assert!(!inner.shutdown, "cannot submit work to a stopped reactor");
        debug_assert!(
            !inner.parked.contains_key(&owner) && !inner.residents.contains_key(&owner),
            "workload {owner} is already in the reactor"
        );
        inner.parked.insert(owner, item);
        self.signal_inner(&mut inner, owner);
        owner
    }

    fn signal_inner(&self, inner: &mut PoolSharedInner, owner: u32) -> bool {
        if inner.shutdown
            || (!inner.parked.contains_key(&owner)
                && !inner.residents.contains_key(&owner)
                && !inner.offloaded.contains(&owner))
        {
            SIGNALS_DROPPED.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        realm_scheduling(owner, SchedulingDiagnostic::signal);
        let is_claimable =
            !inner.residents.contains_key(&owner) && !inner.offloaded.contains(&owner);
        let signals = inner.pending_signals.entry(owner).or_default();
        let was_zero = *signals == 0;
        *signals = signals.saturating_add(1);
        if was_zero {
            inner.ready.push_back(owner);
            if is_claimable {
                inner.claimable_count += 1;
                self.publish_claimable(inner);
            }
        }
        inner.wake_for(owner);
        true
    }

    pub(super) fn signal(&self, owner: u32) -> bool {
        self.signal_inner(&mut self.inner.lock().unwrap(), owner)
    }

    /// Signal an owner whose native thread is blocked until the Realm runs.
    ///
    /// The owner moves to the urgent lane, ahead of ordinary readiness, and a
    /// Realm running elsewhere yields to it at its next step boundary. Urgent
    /// owners are admitted among themselves in signal order.
    pub(super) fn signal_urgent(&self, owner: u32) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if !self.signal_inner(&mut inner, owner) {
            return false;
        }
        if inner.urgent.contains(&owner) {
            return true;
        }
        if let Some(index) = inner.ready.iter().position(|entry| *entry == owner) {
            inner.ready.remove(index);
        }
        inner.urgent.push_back(owner);
        true
    }

    /// A runnable Realm rejoins the FIFO once. Additional notifications coalesce
    /// without changing admission order: wake volume is not scheduling priority.
    fn mark_runnable(&self, owner: u32) {
        let mut inner = self.inner.lock().unwrap();
        if !inner.parked.contains_key(&owner) && !inner.residents.contains_key(&owner) {
            return;
        }
        let is_claimable =
            !inner.residents.contains_key(&owner) && !inner.offloaded.contains(&owner);
        if let std::collections::hash_map::Entry::Vacant(entry) = inner.pending_signals.entry(owner)
        {
            entry.insert(1);
            inner.ready.push_back(owner);
            if is_claimable {
                inner.claimable_count += 1;
                self.publish_claimable(&inner);
            }
        }
        inner.wake_for(owner);
    }

    /// Yield at a cooperative boundary when another Realm can use this worker.
    /// An entered Realm on a different worker is not claimable here; that worker
    /// receives its own targeted wake. Our own pending wake cannot hide others.
    pub(super) fn should_yield(&self, current: u32) -> bool {
        if self.claimable.load(Ordering::Relaxed) == 0 {
            return false;
        }
        let inner = self.inner.lock().unwrap();
        inner.shutdown
            || inner.urgent.iter().chain(inner.ready.iter()).any(|owner| {
                *owner != current
                    && inner.pending_signals.contains_key(owner)
                    && !inner.residents.contains_key(owner)
                    && !inner.offloaded.contains(owner)
            })
    }

    /// Pop the first owner in one admission lane that this worker may run.
    ///
    /// Owners entered on another worker stay where they are: only that worker
    /// can run them, and moving them to the tail would let unrelated admission
    /// reorder their wakes. Entries whose signal was already consumed are
    /// dropped.
    fn take_claimable(
        inner: &mut PoolSharedInner,
        urgent: bool,
        current: Option<u32>,
    ) -> Option<u32> {
        let mut skipped = Vec::new();
        let candidate = loop {
            let lane = if urgent {
                &mut inner.urgent
            } else {
                &mut inner.ready
            };
            let Some(owner) = lane.pop_front() else {
                break None;
            };
            if !inner.pending_signals.contains_key(&owner) {
                continue;
            }
            if (inner.residents.contains_key(&owner) && Some(owner) != current)
                || inner.offloaded.contains(&owner)
            {
                skipped.push(owner);
                continue;
            }
            break Some(owner);
        };
        let lane = if urgent {
            &mut inner.urgent
        } else {
            &mut inner.ready
        };
        for owner in skipped.into_iter().rev() {
            lane.push_front(owner);
        }
        candidate
    }

    pub(super) fn claim(
        &self,
        worker: usize,
        wake: &Condvar,
        current: Option<u32>,
        stop: &AtomicBool,
        current_state: CurrentState,
    ) -> Claim {
        let mut inner = self.inner.lock().unwrap();
        loop {
            if inner.shutdown || stop.load(Ordering::Acquire) {
                return Claim::Shutdown;
            }
            let candidate = Self::take_claimable(&mut inner, true, current)
                .or_else(|| Self::take_claimable(&mut inner, false, current));

            if let Some(owner) = candidate {
                realm_scheduling(owner, SchedulingDiagnostic::dispatch);
                let was_claimable = Some(owner) != current
                    && !inner.residents.contains_key(&owner)
                    && !inner.offloaded.contains(&owner);
                inner.pending_signals.remove(&owner);
                if was_claimable {
                    inner.claimable_count = inner.claimable_count.saturating_sub(1);
                    self.publish_claimable(&inner);
                }
                if Some(owner) == current {
                    return Claim::Current;
                }
                let Some(item) = inner.parked.remove(&owner) else {
                    continue;
                };
                inner.residents.insert(owner, worker);
                return Claim::Work(item);
            }
            // Nothing is ready. A realm that still has work keeps the thread
            // without blocking; anything else waits to be signalled. Reactor
            // threads never wait on a timeout — every wake-up is a signal.
            if matches!(current_state, CurrentState::Runnable)
                && let Some(owner) = current
            {
                realm_scheduling(owner, SchedulingDiagnostic::dispatch);
                return Claim::Current;
            }
            inner.waiting.push_back(worker);
            inner = wake.wait(inner).unwrap();
            if let Some(index) = inner.waiting.iter().position(|entry| *entry == worker) {
                inner.waiting.remove(index);
            }
        }
    }

    fn park(&self, resident: Resident) {
        let Resident { mut item, active } = resident;
        let owner = item.owner;
        deactivate(item.live_mut(), active);
        let mut inner = self.inner.lock().unwrap();
        inner.residents.remove(&owner);
        inner.parked.insert(owner, item);
        if inner.pending_signals.contains_key(&owner) && !inner.offloaded.contains(&owner) {
            inner.claimable_count += 1;
            self.publish_claimable(&inner);
        }
        // The realm is claimable by anyone now; one worker is enough to take it.
        inner.wake_any();
    }

    /// Hand an entered realm with queued `offload()` calls to a blocking-pool
    /// thread, freeing this reactor worker for other realms.
    fn offload(self: &Arc<Self>, resident: Resident) {
        let Resident { mut item, active } = resident;
        let owner = item.owner;
        deactivate(item.live_mut(), active);
        {
            let mut inner = self.inner.lock().unwrap();
            inner.residents.remove(&owner);
            inner.offloaded.insert(owner);
        }
        OFFLOADS.fetch_add(1, Ordering::Relaxed);
        let shared = Arc::clone(self);
        let item = OffloadedItem(item);
        crate::async_rt::blocking::spawn(move || {
            let OffloadedItem(mut item) = item;
            run_offloaded_calls(item.live_mut());
            shared.return_offloaded(item);
        });
    }

    /// Park a realm whose offloaded calls returned and queue it: settling their
    /// promises left work only a reactor worker can run.
    pub(super) fn return_offloaded(&self, item: PoolItem) {
        let owner = item.owner;
        let mut inner = self.inner.lock().unwrap();
        inner.offloaded.remove(&owner);
        inner.parked.insert(owner, item);
        if !inner.shutdown {
            if let std::collections::hash_map::Entry::Vacant(entry) =
                inner.pending_signals.entry(owner)
            {
                entry.insert(1);
                inner.ready.push_back(owner);
            }
            if !inner.residents.contains_key(&owner) {
                inner.claimable_count += 1;
                self.publish_claimable(&inner);
            }
            inner.wake_any();
        }
        self.offload_returned.notify_all();
    }

    pub(super) fn finish(&self, owner: u32) {
        let mut inner = self.inner.lock().unwrap();
        let was_resident = inner.residents.remove(&owner).is_some();
        let had_signal = inner.pending_signals.remove(&owner).is_some();
        if had_signal && !was_resident && !inner.offloaded.contains(&owner) {
            inner.claimable_count = inner.claimable_count.saturating_sub(1);
            self.publish_claimable(&inner);
        }
    }

    fn notify(&self, event: PoolEvent) {
        self.inner.lock().unwrap().events.push_back(event);
        self.wake.notify();
    }

    pub(super) fn drain_wake(&self) {
        self.wake.drain();
    }
}

pub(super) struct ReactorThread {
    pub(super) shared: Arc<PoolShared>,
    pub(super) stop: Arc<AtomicBool>,
    pub(super) wake: Arc<Condvar>,
    pub(super) join: Option<std::thread::JoinHandle<()>>,
}

impl ReactorThread {
    pub(super) fn shutdown(&mut self) {
        {
            // Publish the stop flag while holding the mutex the worker tests it
            // under. `claim` checks `stop` and then waits without releasing
            // `inner` in between, so setting the flag outside the lock leaves a
            // window where a notification lands after the check but before the
            // wait and is lost — parking the worker forever and deadlocking the
            // join below.
            let _guard = self.shared.inner.lock().unwrap();
            self.stop.store(true, Ordering::Release);
        }
        // Only this worker is stopping, so only this worker needs waking.
        self.wake.notify_all();
        if let Some(join) = self.join.take() {
            let _ = join.join();
            self.shared.unregister_worker();
        }
    }
}

impl Drop for ReactorThread {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub(super) enum Claim {
    Current,
    Work(PoolItem),
    Shutdown,
}

/// What the worker's currently entered realm wants from the next `claim`.
#[derive(Clone, Copy)]
pub(super) enum CurrentState {
    /// Nothing left to do: wait for a readiness signal before running again.
    Idle,
    /// Still has work; rejoin the ready queue behind previously accepted wakes.
    Runnable,
}

pub(super) fn run_worker(
    worker: usize,
    shared: Arc<PoolShared>,
    stop: Arc<AtomicBool>,
    wake: Arc<Condvar>,
) {
    let mut current: Option<Resident> = None;
    let mut current_state = CurrentState::Idle;
    loop {
        let current_owner = current.as_ref().map(|resident| resident.item.owner);
        match shared.claim(worker, &wake, current_owner, &stop, current_state) {
            Claim::Shutdown => break,
            Claim::Current => {}
            Claim::Work(mut item) => {
                if let Some(resident) = current.take() {
                    shared.park(resident);
                }
                let owner = item.owner;
                realm_phase(owner, "initializing");
                // Removing the item from `parked` and recording it as resident
                // happens under the queue lock, so only this worker can perform
                // the Pending -> Live transition.
                if let PoolWorkload::Pending(pending) = item.workload {
                    match pending.initialize() {
                        Ok(workload) => {
                            item.workload =
                                PoolWorkload::Live(Box::new(TransferWorkload(workload)));
                        }
                        Err((error, scheduled)) => {
                            let forced = scheduled
                                .as_ref()
                                .is_some_and(|scheduled| scheduled.was_forced());
                            if let Some(scheduled) = scheduled {
                                scheduled.complete(if forced {
                                    ScheduledRealmResult::Done
                                } else {
                                    ScheduledRealmResult::Error(error.clone())
                                });
                            }
                            realm_phase(owner, "disposed");
                            shared.finish(owner);
                            shared.notify(PoolEvent {
                                kind: if forced {
                                    PoolEventKind::Settled
                                } else {
                                    PoolEventKind::Error
                                },
                                worker,
                                owner,
                                error: (!forced).then_some(error),
                            });
                            current_state = CurrentState::Idle;
                            continue;
                        }
                    }
                }
                let active = activate(item.live_mut());
                current = Some(Resident { item, active });
                shared.notify(PoolEvent {
                    kind: PoolEventKind::Activated,
                    worker,
                    owner,
                    error: None,
                });
            }
        }

        let mut resident = current.take().expect("reactor worker claimed no workload");
        let owner = resident.item.owner;
        let outcome = drive_slice(resident.item.live_mut(), &mut resident.active, &shared);
        realm_scheduling(owner, SchedulingDiagnostic::finish_slice);
        let (result, event) = match outcome {
            Ok(Slice::Preempted) => {
                realm_phase(owner, "preempted");
                // The realm still has work it could complete immediately, so it
                // has to stay queued. Its readiness completions were already
                // consumed, and nothing else will signal a realm whose
                // remaining work is a resolved promise chain — parking it
                // without a ready entry would strand it forever. Re-queue at
                // the tail so it does not overtake whoever it yielded to.
                shared.mark_runnable(owner);
                current_state = CurrentState::Runnable;
                current = Some(resident);
                continue;
            }
            Ok(Slice::Offload) => {
                realm_phase(owner, "offloaded");
                shared.offload(resident);
                current_state = CurrentState::Idle;
                continue;
            }
            Ok(Slice::Quiescent { polling }) => {
                realm_phase(owner, if polling { "polling" } else { "waiting" });
                // A realm whose only remaining work is invisible to the kernel
                // has nothing that can signal it. Borrow a timer from the main
                // realm so it is re-signalled like any other readiness event,
                // instead of holding this thread on a timed wait.
                if polling {
                    request_scheduler_poll(owner, SCHEDULER_POLL_INTERVAL_MS);
                }
                current_state = CurrentState::Idle;
                current = Some(resident);
                continue;
            }
            Ok(Slice::Settled) => {
                realm_phase(owner, "settled");
                let result = if resident.item.live_mut().state.borrow().reload_requested {
                    ScheduledRealmResult::Reload
                } else {
                    ScheduledRealmResult::Done
                };
                (result, PoolEventKind::Settled)
            }
            Err(error) => {
                // A forced stop unwinds through the same path as a thrown
                // error. Report it as a deliberate termination rather than as
                // a realm failure, so `terminate({ force: true })` does not
                // surface the interrupt it asked for as a crash.
                let forced = resident
                    .item
                    .live_mut()
                    .scheduled
                    .as_ref()
                    .is_some_and(|scheduled| scheduled.was_forced());
                if forced {
                    (ScheduledRealmResult::Done, PoolEventKind::Settled)
                } else {
                    (ScheduledRealmResult::Error(error), PoolEventKind::Error)
                }
            }
        };
        let error = match &result {
            ScheduledRealmResult::Error(error) => Some(error.clone()),
            _ => None,
        };
        let scheduled = resident.item.live_mut().scheduled.clone();
        let Resident { item, active } = resident;
        let mut workload = item.into_live();
        deactivate(&mut workload, active);
        drop_workload(workload);
        if let Some(scheduled) = scheduled {
            scheduled.complete(result);
        }
        shared.finish(owner);
        current_state = CurrentState::Idle;
        shared.notify(PoolEvent {
            kind: event,
            worker,
            owner,
            error,
        });
    }
    if let Some(resident) = current {
        shared.park(resident);
    }
}

/// Publish native work to its originating scheduled isolate without routing
/// through the process I/O controller. The queue is populated before this call.
pub(crate) fn signal_owner(owner: u32) -> bool {
    let pool = process_pool().lock().unwrap().clone();
    if let Some(pool) = pool {
        return pool.signal(owner);
    }
    #[cfg(test)]
    {
        let pool = owner_pools()
            .lock()
            .unwrap()
            .get(&owner)
            .and_then(Weak::upgrade);
        pool.is_some_and(|pool| pool.signal(owner))
    }
    #[cfg(not(test))]
    false
}

/// Like [`signal_owner`], for a native thread that blocks until the owner runs
/// the work it just queued. The owner is admitted ahead of ordinary readiness.
pub(crate) fn signal_owner_urgent(owner: u32) -> bool {
    let pool = process_pool().lock().unwrap().clone();
    if let Some(pool) = pool {
        return pool.signal_urgent(owner);
    }
    #[cfg(test)]
    {
        let pool = owner_pools()
            .lock()
            .unwrap()
            .get(&owner)
            .and_then(Weak::upgrade);
        pool.is_some_and(|pool| pool.signal_urgent(owner))
    }
    #[cfg(not(test))]
    false
}

pub(super) fn take_stopped_pool(
    registry: &Mutex<Option<Arc<PoolShared>>>,
) -> Result<Arc<PoolShared>, &'static str> {
    let mut registered = registry.lock().unwrap();
    let pool = registered
        .as_ref()
        .ok_or("stopReactorPool: process reactor is not running")?;
    {
        let mut inner = pool.inner.lock().unwrap();
        if inner.attached_workers != 0 {
            return Err("stopReactorPool: reactor threads are still attached");
        }
        // Notification producers may already have upgraded their weak route.
        // Retire dispatch before unregistering; their Arc keeps the wake pipe
        // alive until they observe shutdown and release their borrow.
        inner.shutdown = true;
        pool.publish_claimable(&inner);
        inner.wake_all();
        // An offloaded realm returns to `parked`, where the caller disposes
        // it. Its calls are finite native work, so waiting here is bounded.
        while !inner.offloaded.is_empty() {
            inner = pool.offload_returned.wait(inner).unwrap();
        }
    }
    Ok(registered.take().unwrap())
}
