use super::probe::probe_file;
use super::turbo::{resolve_worker_count, WorkerLimit};
use super::{convert, Conversion, ConversionMode, Strategy};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::Instant;
use tauri::{AppHandle, Emitter};

const MAX_CONCURRENT_FAST: usize = 2;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedJob {
    pub job_id: String,
    pub request: Conversion,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobUpdate {
    pub job_id: String,
    pub status: &'static str,
    pub percent: u32,
    pub output: Option<String>,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_stats: Option<OutputStats>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputStats {
    size_bytes: Option<u64>,
    bitrate_bps: Option<u64>,
    sample_rate_hz: Option<u32>,
}

impl OutputStats {
    fn read(path: &Path, cancel: &AtomicBool) -> Self {
        let size_bytes = fs::metadata(path).ok().map(|metadata| metadata.len());
        let probe = probe_file(path, cancel).ok();
        Self {
            size_bytes,
            bitrate_bps: probe
                .as_ref()
                .and_then(|probe| probe.effective_bitrate_bps()),
            sample_rate_hz: probe.as_ref().and_then(|probe| probe.sample_rate_hz()),
        }
    }
}

struct ActiveEntry {
    cancel: Arc<AtomicBool>,
    is_fast_lane: bool,
    is_balanced_batch: bool,
    parallel_phase_complete: bool,
}

struct SchedulerState {
    queued: VecDeque<QueuedJob>,
    active: HashMap<String, ActiveEntry>,
    max_concurrent_convert: usize,
    worker_limit: WorkerLimit,
}

impl Default for SchedulerState {
    fn default() -> Self {
        Self {
            queued: VecDeque::new(),
            active: HashMap::new(),
            max_concurrent_convert: 2,
            worker_limit: WorkerLimit::Auto,
        }
    }
}

/// Session-only dual-lane conversion scheduler:
/// - Fast lane (`PassThrough`, `UpdateInPlace`): runs up to two jobs independently of CPU encodes.
/// - Encode lane (`Convert`): applies the Auto-adaptive breakeven rule (`pending_converts >= W`
///   runs up to `W` parallel Streaming Balanced jobs; `< W` runs Turbo with up to `max_concurrent_convert`
///   overlapping I/O finalize tails).
#[derive(Default)]
pub struct Scheduler(Arc<Mutex<SchedulerState>>);

impl Scheduler {
    pub fn has_active_jobs(&self) -> bool {
        self.0
            .lock()
            .is_ok_and(|state| !state.active.is_empty() || !state.queued.is_empty())
    }

    pub fn configure(
        &self,
        max_concurrent_convert: Option<usize>,
        worker_limit: Option<WorkerLimit>,
    ) -> Result<(), String> {
        let mut state = self.0.lock().map_err(|e| e.to_string())?;
        if let Some(max) = max_concurrent_convert {
            state.max_concurrent_convert = max.clamp(1, 4);
        }
        if let Some(limit) = worker_limit {
            state.worker_limit = limit;
        }
        Ok(())
    }

    pub fn enqueue(&self, app: AppHandle, jobs: Vec<QueuedJob>) -> Result<(), String> {
        {
            let mut state = self.0.lock().map_err(|e| e.to_string())?;
            for job in jobs {
                state.queued.push_back(job);
            }
        }
        Self::dispatch(Arc::clone(&self.0), app);
        Ok(())
    }

    pub fn cancel(&self, app: AppHandle, job_id: &str) -> Result<bool, String> {
        let mut removed_queued = false;
        let mut signaled_active = false;
        {
            let mut state = self.0.lock().map_err(|e| e.to_string())?;
            if let Some(pos) = state.queued.iter().position(|j| j.job_id == job_id) {
                state.queued.remove(pos);
                removed_queued = true;
            } else if let Some(entry) = state.active.get(job_id) {
                entry.cancel.store(true, Ordering::SeqCst);
                signaled_active = true;
            }
        }
        if removed_queued {
            let _ = app.emit(
                "conversion-job-update",
                JobUpdate {
                    job_id: job_id.to_owned(),
                    status: "Cancelled",
                    percent: 0,
                    output: None,
                    error: Some("Conversion canceled.".into()),
                    elapsed_ms: None,
                    output_stats: None,
                },
            );
        }
        Ok(removed_queued || signaled_active)
    }

    fn dispatch(shared: Arc<Mutex<SchedulerState>>, app: AppHandle) {
        let to_spawn = {
            let Ok(mut state) = shared.lock() else {
                return;
            };
            let cores = thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(2);
            let worker_budget = resolve_worker_count(cores, state.worker_limit, cores, false);

            let mut launched = Vec::new();
            let mut index = 0usize;
            while index < state.queued.len() {
                let is_fast = matches!(
                    state.queued[index].request.mode,
                    ConversionMode::PassThrough | ConversionMode::UpdateInPlace
                );

                if is_fast {
                    if !fast_lane_has_capacity(&state) {
                        index += 1;
                        continue;
                    }
                    let job = state.queued.remove(index).unwrap();
                    let cancel = Arc::new(AtomicBool::new(false));
                    state.active.insert(
                        job.job_id.clone(),
                        ActiveEntry {
                            cancel: Arc::clone(&cancel),
                            is_fast_lane: true,
                            is_balanced_batch: false,
                            parallel_phase_complete: true,
                        },
                    );
                    launched.push((job, cancel));
                    continue;
                }

                let queued_converts = state
                    .queued
                    .iter()
                    .filter(|j| j.request.mode == ConversionMode::Convert)
                    .count();
                let active_converts = state.active.values().filter(|e| !e.is_fast_lane).count();
                let active_cpu_converts = state
                    .active
                    .values()
                    .filter(|e| !e.is_fast_lane && !e.parallel_phase_complete)
                    .count();
                let active_balanced_batch = state
                    .active
                    .values()
                    .filter(|e| e.is_balanced_batch)
                    .count();

                let total_pending_converts = queued_converts + active_converts;
                let auto_balanced_batch = state.queued[index].request.strategy == Strategy::Auto
                    && total_pending_converts >= worker_budget;

                let can_start = if auto_balanced_batch {
                    active_converts < worker_budget
                } else if active_balanced_batch > 0 {
                    // Don't start a multi-core Turbo job while parallel Balanced batch jobs hold cores.
                    false
                } else {
                    active_converts < state.max_concurrent_convert && active_cpu_converts == 0
                };

                if can_start {
                    let mut job = state.queued.remove(index).unwrap();
                    if auto_balanced_batch {
                        job.request.strategy = Strategy::Balanced;
                    }
                    let cancel = Arc::new(AtomicBool::new(false));
                    state.active.insert(
                        job.job_id.clone(),
                        ActiveEntry {
                            cancel: Arc::clone(&cancel),
                            is_fast_lane: false,
                            is_balanced_batch: auto_balanced_batch,
                            parallel_phase_complete: false,
                        },
                    );
                    launched.push((job, cancel));
                } else {
                    index += 1;
                }
            }
            launched
        };

        for (job, cancel) in to_spawn {
            let shared_clone = Arc::clone(&shared);
            let app_clone = app.clone();
            let job_id = job.job_id.clone();

            let _ = app_clone.emit(
                "conversion-job-update",
                JobUpdate {
                    job_id: job_id.clone(),
                    status: "Converting",
                    percent: 0,
                    output: None,
                    error: None,
                    elapsed_ms: None,
                    output_stats: None,
                },
            );

            tauri::async_runtime::spawn_blocking(move || {
                let progress_app = app_clone.clone();
                let progress_shared = Arc::clone(&shared_clone);
                let progress_id = job_id.clone();
                let tail_dispatched = AtomicBool::new(false);

                let started = Instant::now();
                let result = convert(job.request, &cancel, |percent| {
                    let _ = progress_app.emit(
                        "conversion-job-update",
                        JobUpdate {
                            job_id: progress_id.clone(),
                            status: "Converting",
                            percent,
                            output: None,
                            error: None,
                            elapsed_ms: None,
                            output_stats: None,
                        },
                    );
                    // Once a Turbo job hits 45% (encode phase drained, entering stream-copy finalize),
                    // release the CPU slot so the next queued convert job can overlap immediately.
                    if percent >= 45 && !tail_dispatched.swap(true, Ordering::Relaxed) {
                        let should_dispatch = if let Ok(mut state) = progress_shared.lock() {
                            if let Some(entry) = state.active.get_mut(&progress_id) {
                                if !entry.is_balanced_batch && !entry.parallel_phase_complete {
                                    entry.parallel_phase_complete = true;
                                    true
                                } else {
                                    false
                                }
                            } else {
                                false
                            }
                        } else {
                            false
                        };
                        if should_dispatch {
                            Self::dispatch(Arc::clone(&progress_shared), progress_app.clone());
                        }
                    }
                });

                let elapsed_ms = Some(started.elapsed().as_millis() as u64);
                let update = match result {
                    Ok(output) => JobUpdate {
                        job_id: job_id.clone(),
                        status: "Done",
                        percent: 100,
                        output_stats: Some(OutputStats::read(Path::new(&output), &cancel)),
                        output: Some(output),
                        error: None,
                        elapsed_ms,
                    },
                    Err(error) => {
                        let is_cancel = error.to_ascii_lowercase().contains("cancel");
                        JobUpdate {
                            job_id: job_id.clone(),
                            status: if is_cancel { "Cancelled" } else { "Failed" },
                            percent: 0,
                            output: None,
                            error: Some(error),
                            elapsed_ms,
                            output_stats: None,
                        }
                    }
                };
                if let Ok(mut state) = shared_clone.lock() {
                    state.active.remove(&job_id);
                }
                let _ = app_clone.emit("conversion-job-update", update);
                Self::dispatch(shared_clone, app_clone);
            });
        }
    }
}

fn fast_lane_has_capacity(state: &SchedulerState) -> bool {
    state
        .active
        .values()
        .filter(|entry| entry.is_fast_lane)
        .count()
        < MAX_CONCURRENT_FAST
}

#[cfg(test)]
mod tests {
    use super::*;

    fn active_entry(is_fast_lane: bool) -> ActiveEntry {
        ActiveEntry {
            cancel: Arc::new(AtomicBool::new(false)),
            is_fast_lane,
            is_balanced_batch: false,
            parallel_phase_complete: false,
        }
    }

    #[test]
    fn fast_lane_is_bounded_separately_from_encodes_and_refills() {
        let mut state = SchedulerState::default();
        state.active.insert("encode".into(), active_entry(false));
        state.active.insert("fast-1".into(), active_entry(true));
        assert!(fast_lane_has_capacity(&state));

        state.active.insert("fast-2".into(), active_entry(true));
        assert!(!fast_lane_has_capacity(&state));

        state.active.remove("fast-1");
        assert!(fast_lane_has_capacity(&state));
    }
}
