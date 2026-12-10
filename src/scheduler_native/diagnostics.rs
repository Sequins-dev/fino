//! Readiness and scheduling diagnostics ring buffer, realm phase ledger, and snapshot builder.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, Once, OnceLock},
};

use super::pool::process_pool;

// The shared ledger is native only because movable isolates cannot share JS
// objects. It retains scalar metadata, never handles or Realm references.
#[derive(Clone, serde::Serialize)]
pub(super) struct ReadinessTraceEvent {
    pub(super) sequence: u64,
    pub(super) elapsed_us: u64,
    pub(super) operation: u64,
    pub(super) owner: u32,
    pub(super) stage: String,
    pub(super) ident: f64,
    pub(super) filter: i32,
    pub(super) token: f64,
}

#[derive(Clone, Default, serde::Serialize)]
pub(super) struct WakeDiagnostic {
    pub(super) operation: u64,
    pub(super) owner: u32,
    pub(super) ident: f64,
    pub(super) ready: u64,
    pub(super) signalled: u64,
    pub(super) absent: u64,
    pub(super) last_ready_us: u64,
    pub(super) last_signalled_us: u64,
}

#[derive(Default)]
pub(super) struct ReadinessTrace {
    pub(super) wake_sources: HashMap<u64, WakeDiagnostic>,
    pub(super) wake_sources_dropped: u64,
    pub(super) sequence: u64,
    pub(super) dropped: u64,
    pub(super) events: VecDeque<ReadinessTraceEvent>,
}

impl ReadinessTrace {
    pub(super) fn push(&mut self, mut event: ReadinessTraceEvent, capacity: usize) {
        self.sequence += 1;
        event.sequence = self.sequence;
        if self.events.len() == capacity {
            self.events.pop_front();
            self.dropped += 1;
        }
        self.events.push_back(event);
    }
}

pub(crate) fn readiness_trace_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var("FINO_TRACE_READINESS").as_deref() == Ok("1"))
}

fn readiness_trace() -> &'static Mutex<ReadinessTrace> {
    static TRACE: OnceLock<Mutex<ReadinessTrace>> = OnceLock::new();
    TRACE.get_or_init(|| Mutex::new(ReadinessTrace::default()))
}

pub(crate) fn readiness_trace_elapsed_us() -> u64 {
    static START: OnceLock<std::time::Instant> = OnceLock::new();
    START
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_micros() as u64
}

pub(super) fn trace_readiness(
    operation: u64,
    owner: u32,
    stage: &str,
    ident: f64,
    filter: i32,
    token: f64,
) {
    if !readiness_trace_enabled() || operation == 0 {
        return;
    }
    let mut trace = readiness_trace().lock().unwrap();
    // A level-triggered pipe can remain readable while its owner is busy.
    // Count each notification without letting that traffic erase operation
    // lifecycles from the bounded history before the owner runs again.
    if matches!(
        stage,
        "wake-ready" | "wake-owner-signalled" | "wake-owner-absent"
    ) {
        if trace.wake_sources.len() == 65_536 && !trace.wake_sources.contains_key(&operation) {
            trace.wake_sources_dropped += 1;
            return;
        }
        let wake = trace
            .wake_sources
            .entry(operation)
            .or_insert_with(|| WakeDiagnostic {
                operation,
                owner,
                ident,
                ..Default::default()
            });
        match stage {
            "wake-ready" => {
                wake.ready += 1;
                wake.last_ready_us = readiness_trace_elapsed_us();
            }
            "wake-owner-signalled" => {
                wake.signalled += 1;
                wake.last_signalled_us = readiness_trace_elapsed_us();
            }
            _ => {
                wake.absent += 1;
            }
        }
        return;
    }
    trace.push(
        ReadinessTraceEvent {
            sequence: 0,
            elapsed_us: readiness_trace_elapsed_us(),
            operation,
            owner,
            stage: stage.to_owned(),
            ident,
            filter,
            token,
        },
        65_536,
    );
}

pub(super) fn readiness_snapshot(owner: Option<u32>) -> serde_json::Value {
    let trace = readiness_trace().lock().unwrap();
    let events: Vec<_> = trace
        .events
        .iter()
        .filter(|event| owner.is_none_or(|owner| event.owner == owner))
        .cloned()
        .collect();
    let sequence = trace.sequence;
    let dropped = trace.dropped;
    let wake_sources: Vec<_> = trace
        .wake_sources
        .values()
        .filter(|source| owner.is_none_or(|owner| source.owner == owner))
        .cloned()
        .collect();
    let wake_sources_dropped = trace.wake_sources_dropped;
    drop(trace);
    let realms = realm_diagnostics().lock().unwrap().clone();
    let pool_state = match process_pool().try_lock() {
        Ok(pool) => match pool.as_ref() {
            Some(pool) => match pool.inner.try_lock() {
                Ok(inner) => serde_json::json!({
                    "parked": inner.parked.keys().copied().collect::<Vec<_>>(),
                    "residents": inner.residents,
                    "pendingSignals": inner.pending_signals,
                    "waiting": inner.waiting,
                    "queuedEvents": inner.events.len(),
                    "readyEntries": inner.ready.len(),
                    "urgentEntries": inner.urgent.len(),
                    "offloaded": inner.offloaded.iter().copied().collect::<Vec<_>>(),
                    "shutdown": inner.shutdown,
                    "attachedWorkers": inner.attached_workers,
                }),
                Err(_) => serde_json::json!({ "unavailable": "pool mutex busy" }),
            },
            None => serde_json::Value::Null,
        },
        Err(_) => serde_json::json!({ "unavailable": "registry mutex busy" }),
    };
    serde_json::json!({ "version": 1, "enabled": readiness_trace_enabled(),
        "pid": std::process::id(), "elapsed_us": readiness_trace_elapsed_us(),
        "capacity": 65_536, "sequence": sequence, "dropped": dropped, "events": events,
        "realms": realms, "pool": pool_state,
        "wakeSources": wake_sources, "wakeSourcesDropped": wake_sources_dropped,
        "nativeWork": crate::async_rt::diagnostics::snapshot(owner) })
}

#[derive(Clone, Default, serde::Serialize)]
pub(super) struct RealmDiagnostic {
    pub(super) phase: String,
    pub(super) updated_us: u64,
    pub(super) parent: Option<u32>,
    pub(super) entry: Option<String>,
    pub(super) observations: HashMap<String, String>,
    pub(super) scheduling: SchedulingDiagnostic,
}

// Scalar accounting stays outside V8 so the recorder can explain a stalled
// worker without entering the isolate. All timestamps share the trace clock.
#[derive(Clone, Default, serde::Serialize)]
pub(super) struct SchedulingDiagnostic {
    pub(super) signals: u64,
    pub(super) dispatches: u64,
    pub(super) ready_since_us: Option<u64>,
    pub(super) queue_total_us: u64,
    pub(super) queue_max_us: u64,
    pub(super) slice_started_us: Option<u64>,
    pub(super) slice_total_us: u64,
    pub(super) slice_max_us: u64,
}

impl SchedulingDiagnostic {
    pub(super) fn signal(&mut self, now: u64) {
        self.signals += 1;
        self.ready_since_us.get_or_insert(now);
    }

    pub(super) fn dispatch(&mut self, now: u64) {
        self.dispatches += 1;
        if let Some(ready) = self.ready_since_us.take() {
            let elapsed = now.saturating_sub(ready);
            self.queue_total_us += elapsed;
            self.queue_max_us = self.queue_max_us.max(elapsed);
        }
        self.slice_started_us = Some(now);
    }

    pub(super) fn finish_slice(&mut self, now: u64) {
        if let Some(started) = self.slice_started_us.take() {
            let elapsed = now.saturating_sub(started);
            self.slice_total_us += elapsed;
            self.slice_max_us = self.slice_max_us.max(elapsed);
        }
    }
}

pub(super) fn realm_scheduling(owner: u32, update: impl FnOnce(&mut SchedulingDiagnostic, u64)) {
    if readiness_trace_enabled() {
        let mut states = realm_diagnostics().lock().unwrap();
        update(
            &mut states.entry(owner).or_default().scheduling,
            readiness_trace_elapsed_us(),
        );
    }
}

pub(super) fn realm_diagnostics() -> &'static Mutex<HashMap<u32, RealmDiagnostic>> {
    static STATES: OnceLock<Mutex<HashMap<u32, RealmDiagnostic>>> = OnceLock::new();
    STATES.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn realm_created(owner: u32, parent: u32, entry: &str) {
    if !readiness_trace_enabled() {
        return;
    }
    let mut states = realm_diagnostics().lock().unwrap();
    states.insert(
        owner,
        RealmDiagnostic {
            parent: Some(parent),
            entry: Some(entry.to_owned()),
            phase: "queued".to_owned(),
            updated_us: readiness_trace_elapsed_us(),
            ..Default::default()
        },
    );
}

pub(super) fn realm_phase(owner: u32, phase: &str) {
    if !readiness_trace_enabled() {
        return;
    }
    let mut states = realm_diagnostics().lock().unwrap();
    if phase == "disposed" {
        states.remove(&owner);
        return;
    }
    let state = states.entry(owner).or_default();
    state.phase = phase.to_owned();
    state.updated_us = readiness_trace_elapsed_us();
}

// A diagnostic reader must survive a blocked main thread, lost reactor wake,
// or isolate disposal deadlock. This thread only copies scalar observations;
// it never enters an isolate, owns its handles, or signals runtime work.
pub(super) fn start_readiness_recorder() {
    static STARTED: Once = Once::new();
    if !readiness_trace_enabled() {
        return;
    }
    let Some(directory) = std::env::var_os("FINO_TRACE_DIRECTORY") else {
        return;
    };
    STARTED.call_once(|| {
        std::thread::spawn(move || {
            let directory = std::path::PathBuf::from(directory);
            if let Err(error) = std::fs::create_dir_all(&directory) {
                eprintln!("readiness recorder: {error}");
                return;
            }
            let path = directory.join(format!("readiness-{}.json", std::process::id()));
            let temporary = path.with_extension("tmp");
            loop {
                let snapshot = readiness_snapshot(None).to_string();
                if let Err(error) = std::fs::write(&temporary, snapshot)
                    .and_then(|()| std::fs::rename(&temporary, &path))
                {
                    eprintln!("readiness recorder: {error}");
                    return;
                }
                std::thread::sleep(std::time::Duration::from_secs(2));
            }
        });
    });
}
