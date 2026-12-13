use super::{chapters, process, source_error, workspace_error};
use serde::Deserialize;
use std::collections::VecDeque;
use std::fs;
use std::io::{Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

#[derive(Deserialize)]
struct ProbeResult {
    #[serde(default)]
    streams: Vec<MediaStream>,
    #[serde(default)]
    chapters: Vec<chapters::EmbeddedChapter>,
    #[serde(default)]
    format: MediaFormat,
}

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct MediaStream {
    pub index: u32,
    pub codec_type: Option<String>,
    pub codec_name: Option<String>,
    pub profile: Option<String>,
    pub codec_tag_string: Option<String>,
    pub channels: Option<u32>,
    pub channel_layout: Option<String>,
    pub sample_rate: Option<String>,
    pub bit_rate: Option<String>,
    pub duration: Option<String>,
    pub nb_read_packets: Option<String>,
    #[serde(default)]
    pub disposition: Disposition,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub(crate) struct Disposition {
    #[serde(default)]
    pub attached_pic: u32,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub(crate) struct MediaFormat {
    pub duration: Option<String>,
    pub bit_rate: Option<String>,
    pub size: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct Probe {
    pub audio: MediaStream,
    pub cover: Option<MediaStream>,
    pub chapters: Vec<chapters::SourceChapter>,
    pub format: MediaFormat,
    pub file_size: u64,
}

impl Probe {
    pub(crate) fn estimated_seconds(&self) -> f64 {
        [
            self.audio.duration.as_deref(),
            self.format.duration.as_deref(),
        ]
        .into_iter()
        .flatten()
        .filter_map(|value| value.parse::<f64>().ok())
        .find(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(1.0)
    }

    pub(crate) fn audio_duration_seconds(&self) -> Option<f64> {
        self.audio
            .duration
            .as_deref()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value > 0.0)
    }

    pub(crate) fn sample_rate_hz(&self) -> Option<u32> {
        self.audio
            .sample_rate
            .as_deref()
            .and_then(|value| value.parse::<u32>().ok())
            .filter(|&rate| rate > 0)
    }

    pub(crate) fn channel_count(&self) -> Option<u32> {
        self.audio.channels.filter(|&count| count > 0)
    }

    /// 3-tier bitrate resolution: audio stream -> container format -> file_size * 8 / duration.
    pub(crate) fn effective_bitrate_bps(&self) -> Option<u64> {
        if let Some(bps) = parse_positive_u64(self.audio.bit_rate.as_deref()) {
            return Some(bps);
        }
        if let Some(bps) = parse_positive_u64(self.format.bit_rate.as_deref()) {
            return Some(bps);
        }
        let duration = [
            self.audio.duration.as_deref(),
            self.format.duration.as_deref(),
        ]
        .into_iter()
        .flatten()
        .filter_map(|value| value.parse::<f64>().ok())
        .find(|value| value.is_finite() && *value > 0.0)?;
        let size = parse_positive_u64(self.format.size.as_deref()).unwrap_or(self.file_size);
        if size == 0 {
            return None;
        }
        let estimated = ((size as f64) * 8.0 / duration).round();
        (estimated.is_finite() && estimated > 0.0).then_some(estimated as u64)
    }

    pub(crate) fn effective_bitrate_kbps(&self) -> Option<f64> {
        self.effective_bitrate_bps()
            .map(|bps| bps as f64 / 1_000.0)
    }

    pub(crate) fn is_aac(&self) -> bool {
        self.audio
            .codec_name
            .as_deref()
            .is_some_and(|codec| codec.eq_ignore_ascii_case("aac"))
    }

    pub(crate) fn is_mp3(&self) -> bool {
        self.audio
            .codec_name
            .as_deref()
            .is_some_and(|codec| codec.eq_ignore_ascii_case("mp3"))
    }

    /// True for MP3 files that lack an explicit stream bitrate (often VBR without Xing/LAME seek headers).
    pub(crate) fn may_have_unreliable_seek(&self, path: &Path) -> bool {
        let is_mp3_ext = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("mp3"));
        if !is_mp3_ext && !self.is_mp3() {
            return false;
        }
        parse_positive_u64(self.audio.bit_rate.as_deref()).is_none()
    }
}

fn parse_positive_u64(value: Option<&str>) -> Option<u64> {
    value
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|&number| number > 0)
}

pub(crate) fn probe_file(input: &Path, cancel: &AtomicBool) -> Result<Probe, String> {
    run_probe(input, cancel, &AtomicBool::new(false), false)
}

pub(crate) fn count_audio_packets(
    input: &Path,
    cancel: &AtomicBool,
    abort: &AtomicBool,
) -> Result<u64, String> {
    let probe = run_probe(input, cancel, abort, true)?;
    parse_positive_u64(probe.audio.nb_read_packets.as_deref())
        .ok_or_else(|| "Could not count encoded audio packets.".into())
}

fn run_probe(
    input: &Path,
    cancel: &AtomicBool,
    abort: &AtomicBool,
    count_packets: bool,
) -> Result<Probe, String> {
    let file_size = fs::metadata(input).map(|meta| meta.len()).unwrap_or(0);
    let mut data = tempfile::tempfile().map_err(workspace_error)?;
    let mut command = process::command("ffprobe");
    if count_packets {
        command.args(["-count_packets", "-select_streams", "a:0"]);
    }
    command
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-show_entries",
            "stream=index,codec_type,codec_name,profile,codec_tag_string,channels,channel_layout,sample_rate,bit_rate,duration,nb_read_packets:stream_disposition=attached_pic:format=duration,bit_rate,size:chapter=start_time,end_time:chapter_tags",
            "-of",
            "json",
            "-i",
        ])
        .arg(input)
        .stdout(Stdio::from(data.try_clone().map_err(workspace_error)?));
    process::run_with_abort(&mut command, cancel, abort, |_| {})?;
    data.seek(SeekFrom::Start(0)).map_err(workspace_error)?;
    let mut result: ProbeResult = serde_json::from_reader(data)
        .map_err(|error| format!("Could not read audio stream information: {error}"))?;
    let audio_index = result
        .streams
        .iter()
        .position(|stream| stream.codec_type.as_deref() == Some("audio"))
        .ok_or("This file does not contain an audio stream.")?;
    Ok(Probe {
        audio: result.streams.remove(audio_index),
        cover: result.streams.into_iter().find(|stream| {
            stream.codec_type.as_deref() == Some("video") && stream.disposition.attached_pic == 1
        }),
        chapters: chapters::normalize(result.chapters),
        format: result.format,
        file_size,
    })
}

/// Probe multiple input files in parallel with bounded concurrency (up to 4 workers),
/// preserving original order and aborting immediately on cancellation or error.
pub(crate) fn probe_all(
    inputs: &[PathBuf],
    cancel: &AtomicBool,
    on_done: impl Fn(usize, usize) + Sync,
) -> Result<Vec<Probe>, String> {
    let total = inputs.len();
    if total == 0 {
        return Ok(Vec::new());
    }
    if total == 1 {
        let probe = probe_file(&inputs[0], cancel).map_err(|err| source_error(&inputs[0], err))?;
        on_done(1, 1);
        return Ok(vec![probe]);
    }

    let cores = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2);
    let workers = cores.min(4).min(total);
    let queue: Mutex<VecDeque<usize>> = Mutex::new((0..total).collect());
    let results: Mutex<Vec<Option<Probe>>> = Mutex::new(vec![None; total]);
    let first_error: Mutex<Option<String>> = Mutex::new(None);
    let stop = AtomicBool::new(false);
    let completed = AtomicUsize::new(0);

    thread::scope(|scope| {
        for _ in 0..workers {
            let queue = &queue;
            let results = &results;
            let first_error = &first_error;
            let stop = &stop;
            let completed = &completed;
            let on_done = &on_done;
            scope.spawn(move || loop {
                if stop.load(Ordering::Relaxed) || cancel.load(Ordering::Relaxed) {
                    break;
                }
                let next = queue.lock().ok().and_then(|mut q| q.pop_front());
                let Some(index) = next else {
                    break;
                };
                let input = &inputs[index];
                match probe_file(input, cancel) {
                    Ok(probe) => {
                        if let Ok(mut guard) = results.lock() {
                            guard[index] = Some(probe);
                        }
                        let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                        on_done(done, total);
                    }
                    Err(error) => {
                        stop.store(true, Ordering::Relaxed);
                        if let Ok(mut guard) = first_error.lock() {
                            if guard.is_none() {
                                *guard = Some(source_error(input, error));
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
    let slots = results
        .into_inner()
        .map_err(|_| "Could not collect probe results.".to_owned())?;
    slots
        .into_iter()
        .map(|slot| slot.ok_or_else(|| "Audio probe did not complete.".to_owned()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stub_probe(
        stream_bps: Option<&str>,
        format_bps: Option<&str>,
        duration: Option<&str>,
        file_size: u64,
    ) -> Probe {
        Probe {
            audio: MediaStream {
                index: 0,
                codec_type: Some("audio".into()),
                codec_name: Some("mp3".into()),
                profile: None,
                codec_tag_string: None,
                channels: Some(2),
                channel_layout: Some("stereo".into()),
                sample_rate: Some("44100".into()),
                bit_rate: stream_bps.map(str::to_owned),
                duration: duration.map(str::to_owned),
                nb_read_packets: None,
                disposition: Disposition::default(),
            },
            cover: None,
            chapters: Vec::new(),
            format: MediaFormat {
                duration: duration.map(str::to_owned),
                bit_rate: format_bps.map(str::to_owned),
                size: None,
            },
            file_size,
        }
    }

    #[test]
    fn bitrate_uses_three_tier_fallback() {
        let from_stream = stub_probe(Some("64000"), Some("128000"), Some("10"), 1_000_000);
        assert_eq!(from_stream.effective_bitrate_bps(), Some(64_000));

        let from_format = stub_probe(None, Some("96000"), Some("10"), 1_000_000);
        assert_eq!(from_format.effective_bitrate_bps(), Some(96_000));

        // 80_000 bytes over 10 seconds = 64_000 bps
        let from_size = stub_probe(None, None, Some("10"), 80_000);
        assert_eq!(from_size.effective_bitrate_bps(), Some(64_000));
    }
}
