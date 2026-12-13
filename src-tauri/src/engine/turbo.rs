use super::audio::ResolvedAudioSettings;
use super::chapters::SourceChapter;
use super::probe::{count_audio_packets, probe_file, Probe};
use super::{process, source_error, workspace_error, OutputFormat};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

pub(crate) const LARGE_FILE_THRESHOLD_SECS: f64 = 3_600.0;
pub(crate) const TARGET_SEGMENT_SECS: f64 = 1_800.0;
const MIN_SEGMENT_SECS: f64 = 300.0;
const MAX_AUTO_WORKERS: usize = 6;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkerLimit {
    #[default]
    Auto,
    All,
    Fixed(usize),
}

pub(crate) fn resolve_worker_count(
    available_parallelism: usize,
    worker_limit: WorkerLimit,
    total_tasks: usize,
    has_mp4_tasks: bool,
) -> usize {
    let cores = available_parallelism.max(1);
    let tasks = total_tasks.max(1);

    let requested = match worker_limit {
        WorkerLimit::Auto => {
            let reserved = if cores <= 2 {
                0
            } else if cores <= 4 {
                1
            } else {
                2
            };
            let half = (cores / 2).max(1);
            let headroom = cores.saturating_sub(reserved).max(1);
            MAX_AUTO_WORKERS.min(half).min(headroom).max(1)
        }
        WorkerLimit::All => cores,
        WorkerLimit::Fixed(limit) => limit.clamp(1, cores),
    };

    let mp4_cap = if has_mp4_tasks {
        ((cores + 1) / 2).min(4).max(1)
    } else {
        cores
    };

    requested.min(mp4_cap).min(tasks).max(1)
}

#[derive(Clone, Debug)]
pub(crate) struct TurboTask {
    pub file_index: usize,
    pub input_path: PathBuf,
    pub chunk_path: PathBuf,
    pub start_seconds: Option<f64>,
    pub duration_seconds: Option<f64>,
    pub is_mp4: bool,
}

pub(crate) enum TurboPlan {
    Tasks(Vec<TurboTask>),
    /// Single-file VBR MP3 without reliable seek headers: fall back to Streaming Balanced.
    FallbackToBalanced,
}

pub(crate) fn plan_tasks(
    inputs: &[PathBuf],
    sources: &[Probe],
    format: OutputFormat,
    workspace: &Path,
) -> TurboPlan {
    // Use ADTS (.aac) for intermediate M4B/M4A chunks so stream-copy concat never hits MP4 edit-list DTS overlap.
    let chunk_ext = match format {
        OutputFormat::M4b | OutputFormat::M4a => "aac",
        OutputFormat::Mp3 => "mp3",
    };
    let mut tasks = Vec::new();

    for (file_index, (input, probe)) in inputs.iter().zip(sources).enumerate() {
        let is_mp4 = input
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("mp4"));
        let duration = probe.estimated_seconds();

        if duration > LARGE_FILE_THRESHOLD_SECS {
            if probe.may_have_unreliable_seek(input) {
                return TurboPlan::FallbackToBalanced;
            }
            let cuts = compute_split_points(duration, &probe.chapters);
            for (part, window) in cuts.windows(2).enumerate() {
                let start = window[0];
                let seg_duration = window[1] - start;
                if seg_duration <= 0.0 {
                    continue;
                }
                tasks.push(TurboTask {
                    file_index,
                    input_path: input.clone(),
                    chunk_path: workspace.join(format!("chunk-{file_index}-part{part}.{chunk_ext}")),
                    start_seconds: Some(start),
                    duration_seconds: Some(seg_duration),
                    is_mp4,
                });
            }
        } else {
            tasks.push(TurboTask {
                file_index,
                input_path: input.clone(),
                chunk_path: workspace.join(format!("chunk-{file_index}.{chunk_ext}")),
                start_seconds: None,
                duration_seconds: None,
                is_mp4,
            });
        }
    }

    TurboPlan::Tasks(tasks)
}

/// Compute segment boundaries `[0.0, ..., duration]`. When embedded chapters exist, snap each
/// ~30-minute target cut to the nearest embedded chapter start within safe bounds so no AAC
/// chunk boundary lands mid-sentence or mid-chapter.
fn compute_split_points(duration: f64, chapters: &[SourceChapter]) -> Vec<f64> {
    let mut points = vec![0.0];
    let mut cursor = 0.0;

    while duration - cursor > TARGET_SEGMENT_SECS + MIN_SEGMENT_SECS {
        let target = cursor + TARGET_SEGMENT_SECS;
        let min_cut = cursor + MIN_SEGMENT_SECS;
        let max_cut = duration - MIN_SEGMENT_SECS;

        let snapped = chapters
            .iter()
            .map(|ch| ch.start_seconds)
            .filter(|&start| start >= min_cut && start <= max_cut)
            .min_by(|a, b| (a - target).abs().total_cmp(&(b - target).abs()));

        let cut = snapped.unwrap_or(target);
        points.push(cut);
        cursor = cut;
    }

    points.push(duration);
    points
}

pub(crate) struct TurboEncodeResult {
    pub audio_path: PathBuf,
    /// Cumulative encoded time per input file, including the initial zero.
    pub boundaries: Vec<u64>,
    pub timebase_hz: u32,
    #[allow(dead_code)]
    pub worker_count: usize,
}

pub(crate) fn encode_parallel(
    tasks: &[TurboTask],
    input_count: usize,
    format: OutputFormat,
    settings: ResolvedAudioSettings,
    worker_limit: WorkerLimit,
    workspace: &Path,
    cancel: &AtomicBool,
    update_progress: &(impl Fn(u32) + Sync),
) -> Result<TurboEncodeResult, String> {
    process::check_canceled(cancel)?;
    let total_tasks = tasks.len();
    let has_mp4 = tasks.iter().any(|t| t.is_mp4);
    let cores = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2);
    let worker_count = resolve_worker_count(cores, worker_limit, total_tasks, has_mp4);
    let per_process_threads = (worker_count > 1).then_some(1u32);

    let queue: Mutex<VecDeque<usize>> = Mutex::new((0..total_tasks).collect());
    let chunk_lengths: Mutex<Vec<u64>> = Mutex::new(vec![0; total_tasks]);
    let first_error: Mutex<Option<String>> = Mutex::new(None);
    let abort = AtomicBool::new(false);
    let completed = AtomicUsize::new(0);

    thread::scope(|scope| {
        for _ in 0..worker_count {
            let queue = &queue;
            let chunk_lengths = &chunk_lengths;
            let first_error = &first_error;
            let abort = &abort;
            let completed = &completed;
            scope.spawn(move || loop {
                if abort.load(Ordering::Relaxed) || cancel.load(Ordering::Relaxed) {
                    break;
                }
                let next = queue.lock().ok().and_then(|mut q| q.pop_front());
                let Some(task_index) = next else {
                    break;
                };
                let task = &tasks[task_index];
                let res =
                    encode_one_chunk(task, format, settings, per_process_threads, cancel, abort)
                        .and_then(|()| chunk_length(&task.chunk_path, format, cancel, abort));

                match res {
                    Ok(length) => {
                        if let Ok(mut guard) = chunk_lengths.lock() {
                            guard[task_index] = length;
                        }
                        let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                        let pct = 10 + ((done as f64 / total_tasks as f64) * 34.0) as u32;
                        update_progress(pct);
                    }
                    Err(error) => {
                        abort.store(true, Ordering::Relaxed);
                        if let Ok(mut guard) = first_error.lock() {
                            if guard.is_none() {
                                *guard = Some(source_error(&task.input_path, error));
                            }
                        }
                        break;
                    }
                }
            });
        }
    });

    process::check_canceled(cancel)?;
    if let Some(error) = first_error.into_inner().ok().flatten() {
        return Err(error);
    }

    let lengths = chunk_lengths
        .into_inner()
        .map_err(|_| "Could not collect chunk durations.".to_owned())?;

    let mut per_file_lengths = vec![0u64; input_count];
    for (task, length) in tasks.iter().zip(lengths) {
        per_file_lengths[task.file_index] += length;
    }
    let mut boundaries = Vec::with_capacity(input_count + 1);
    boundaries.push(0);
    let mut position = 0;
    for length in per_file_lengths {
        position += length;
        boundaries.push(position);
    }
    let timebase_hz = match format {
        OutputFormat::M4b | OutputFormat::M4a => settings.sample_rate,
        OutputFormat::Mp3 => 1_000,
    };

    let audio_path = if tasks.len() == 1 {
        tasks[0].chunk_path.clone()
    } else {
        let chunk_ext = match format {
            OutputFormat::M4b | OutputFormat::M4a => "aac",
            OutputFormat::Mp3 => "mp3",
        };
        let list_path = workspace.join("turbo-concat.txt");
        let list_content = build_concat_list(tasks.iter().map(|t| t.chunk_path.as_path()));
        fs::write(&list_path, list_content).map_err(workspace_error)?;
        let joined = workspace.join(format!("turbo-joined.{chunk_ext}"));
        let mut concat = process::command("ffmpeg");
        concat
            .args([
                "-hide_banner",
                "-v",
                "error",
                "-nostdin",
                "-y",
                "-xerror",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
            ])
            .arg(&list_path)
            .args(["-c", "copy"])
            .arg(&joined)
            .stdout(Stdio::null());
        process::run(&mut concat, cancel, |_| {})?;
        joined
    };

    Ok(TurboEncodeResult {
        audio_path,
        boundaries,
        timebase_hz,
        worker_count,
    })
}

fn chunk_length(
    path: &Path,
    format: OutputFormat,
    cancel: &AtomicBool,
    abort: &AtomicBool,
) -> Result<u64, String> {
    match format {
        // FFmpeg's native AAC encoder writes one AAC-LC frame of 1024 samples
        // per ADTS packet. Duration estimates for raw ADTS depend on bitrate.
        OutputFormat::M4b | OutputFormat::M4a => {
            count_audio_packets(path, cancel, abort).map(|packets| packets * 1024)
        }
        OutputFormat::Mp3 => {
            let probe = probe_file(path, cancel)?;
            let milliseconds = (probe.estimated_seconds() * 1_000.0).round() as u64;
            Ok(milliseconds.max(1))
        }
    }
}

fn encode_one_chunk(
    task: &TurboTask,
    format: OutputFormat,
    settings: ResolvedAudioSettings,
    threads: Option<u32>,
    cancel: &AtomicBool,
    abort: &AtomicBool,
) -> Result<(), String> {
    let mut command = process::command("ffmpeg");
    command.args([
        "-hide_banner",
        "-v",
        "error",
        "-nostdin",
        "-y",
        "-xerror",
        "-protocol_whitelist",
        "file,pipe",
    ]);
    if let Some(start) = task.start_seconds {
        command.arg("-ss").arg(format!("{start:.3}"));
    }
    if let Some(duration) = task.duration_seconds {
        command.arg("-t").arg(format!("{duration:.3}"));
    }
    command
        .arg("-i")
        .arg(&task.input_path)
        .args(["-map", "0:a:0", "-map_metadata", "-1", "-vn", "-sn"]);
    if let Some(t) = threads {
        command.arg("-threads").arg(t.to_string());
    }
    command
        .arg("-b:a")
        .arg(format!("{}k", settings.bitrate))
        .arg("-ac")
        .arg(settings.channels.to_string())
        .arg("-ar")
        .arg(settings.sample_rate.to_string());

    match format {
        OutputFormat::M4b | OutputFormat::M4a => {
            command.args(["-c:a", "aac", "-profile:a", "aac_low"]);
            if settings.fast_mode {
                command.args(["-aac_coder", "fast"]);
            }
            command.args(["-f", "adts"]);
        }
        OutputFormat::Mp3 => {
            command.args(["-c:a", "libmp3lame", "-f", "mp3"]);
        }
    }
    command.arg(&task.chunk_path).stdout(Stdio::null());
    process::run_with_abort(&mut command, cancel, abort, |_| {})
}

pub(crate) fn build_concat_list<'a>(paths: impl IntoIterator<Item = &'a Path>) -> String {
    let mut out = String::new();
    for path in paths {
        let escaped = path.to_string_lossy().replace('\'', "'\\''");
        out.push_str("file '");
        out.push_str(&escaped);
        out.push_str("'\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_count_matches_auto_and_mp4_caps() {
        assert_eq!(resolve_worker_count(8, WorkerLimit::Auto, 10, false), 4);
        assert_eq!(resolve_worker_count(16, WorkerLimit::Auto, 10, false), 6);
        assert_eq!(resolve_worker_count(16, WorkerLimit::All, 10, false), 10);
        assert_eq!(resolve_worker_count(16, WorkerLimit::All, 10, true), 4);
        assert_eq!(resolve_worker_count(4, WorkerLimit::Auto, 10, false), 2);
        assert_eq!(resolve_worker_count(2, WorkerLimit::Auto, 10, false), 1);
    }

    #[test]
    fn split_points_snap_to_embedded_chapters() {
        let chapters = vec![
            SourceChapter {
                start_seconds: 0.0,
                end_seconds: 1_720.0,
                title: "Ch 1".into(),
            },
            SourceChapter {
                start_seconds: 1_720.0,
                end_seconds: 3_550.0,
                title: "Ch 2".into(),
            },
            SourceChapter {
                start_seconds: 3_550.0,
                end_seconds: 5_400.0,
                title: "Ch 3".into(),
            },
        ];
        let cuts = compute_split_points(5_400.0, &chapters);
        assert_eq!(cuts, vec![0.0, 1_720.0, 3_550.0, 5_400.0]);
    }
}
