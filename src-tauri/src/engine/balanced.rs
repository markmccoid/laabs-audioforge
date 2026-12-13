use super::audio::ResolvedAudioSettings;
use super::{process, source_error, workspace_error, OutputFormat};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

const PIPE_BUFFER_SIZE: usize = 64 * 1024;

pub(crate) struct BalancedEncodeResult {
    pub audio_path: PathBuf,
    pub boundaries: Vec<u64>,
    pub total_frames: u64,
}

/// Zero-disk streaming PCM pipeline:
/// Decodes each input sequentially to raw `s16le` PCM on stdout and pumps bytes directly
/// into a single long-lived encoder's stdin pipe. Counts exact PCM frames per input file
/// so chapter boundaries remain 100% sample-accurate with 0 bytes of temp PCM disk I/O.
pub(crate) fn encode_streaming(
    inputs: &[PathBuf],
    format: OutputFormat,
    settings: ResolvedAudioSettings,
    workspace: &Path,
    total_seconds: f64,
    cancel: &AtomicBool,
    update_progress: &(impl Fn(u32) + Sync),
) -> Result<BalancedEncodeResult, String> {
    process::check_canceled(cancel)?;
    let audio_path = workspace.join(format!("staged-audio.{}", format.as_str()));
    let mut encoder_stderr = tempfile::tempfile().map_err(workspace_error)?;

    let mut enc_cmd = process::command("ffmpeg");
    enc_cmd
        .args([
            "-hide_banner",
            "-v",
            "error",
            "-y",
            "-xerror",
            "-progress",
            "pipe:1",
            "-f",
            "s16le",
            "-ar",
        ])
        .arg(settings.sample_rate.to_string())
        .arg("-ac")
        .arg(settings.channels.to_string())
        .args(["-i", "pipe:0", "-b:a"])
        .arg(format!("{}k", settings.bitrate));

    match format {
        OutputFormat::M4b | OutputFormat::M4a => {
            enc_cmd.args(["-c:a", "aac"]);
            if settings.fast_mode {
                enc_cmd.args(["-aac_coder", "fast"]);
            }
            enc_cmd.args(["-f", if format == OutputFormat::M4b { "ipod" } else { "mp4" }]);
        }
        OutputFormat::Mp3 => {
            enc_cmd.args(["-c:a", "libmp3lame", "-f", "mp3"]);
        }
    }

    enc_cmd
        .arg(&audio_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(
            encoder_stderr.try_clone().map_err(workspace_error)?,
        ));

    let mut encoder = enc_cmd.spawn().map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            "Could not find ffmpeg. Install FFmpeg and make sure it is on PATH.".to_owned()
        } else {
            format!("Could not start ffmpeg: {error}")
        }
    })?;

    let mut encoder_stdin = encoder
        .stdin
        .take()
        .ok_or_else(|| "Could not open encoder input pipe.".to_owned())?;
    let encoder_stdout = encoder.stdout.take();

    let encoded_us = AtomicU64::new(0);
    let total_us = (total_seconds.max(0.001) * 1_000_000.0).max(1.0);
    let bytes_per_frame = settings.bytes_per_frame();

    let mut boundaries = Vec::with_capacity(inputs.len() + 1);
    boundaries.push(0);
    let mut total_frames = 0u64;

    let pipe_result: Result<(), String> = thread::scope(|scope| {
        if let Some(stdout) = encoder_stdout {
            let encoded_us = &encoded_us;
            scope.spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Some(value) = line.strip_prefix("out_time_us=") {
                        if let Ok(us) = value.parse::<u64>() {
                            encoded_us.store(us, Ordering::Relaxed);
                        }
                    }
                }
            });
        }

        let mut buffer = vec![0u8; PIPE_BUFFER_SIZE];
        for input in inputs {
            process::check_canceled(cancel)?;
            let mut decoder_stderr = tempfile::tempfile().map_err(workspace_error)?;
            let mut dec_cmd = process::command("ffmpeg");
            dec_cmd
                .args([
                    "-hide_banner",
                    "-v",
                    "error",
                    "-nostdin",
                    "-xerror",
                    "-protocol_whitelist",
                    "file,pipe",
                    "-i",
                ])
                .arg(input)
                .args(["-map", "0:a:0", "-c:a", "pcm_s16le", "-ar"])
                .arg(settings.sample_rate.to_string())
                .arg("-ac")
                .arg(settings.channels.to_string())
                .args(["-f", "s16le", "pipe:1"])
                .stdout(Stdio::piped())
                .stderr(Stdio::from(
                    decoder_stderr.try_clone().map_err(workspace_error)?,
                ));

            let mut decoder = dec_cmd.spawn().map_err(|error| {
                source_error(input, format!("Could not start ffmpeg: {error}"))
            })?;
            let mut dec_stdout = decoder
                .stdout
                .take()
                .ok_or_else(|| source_error(input, "Could not read decoder output pipe.".into()))?;

            let mut bytes_for_file = 0u64;
            let pump_res: Result<(), String> = (|| {
                loop {
                    process::check_canceled(cancel)?;
                    let count = dec_stdout
                        .read(&mut buffer)
                        .map_err(|err| source_error(input, format!("Decode read failed: {err}")))?;
                    if count == 0 {
                        break;
                    }
                    encoder_stdin.write_all(&buffer[..count]).map_err(|err| {
                        format!("Encoder pipe closed unexpectedly: {err}")
                    })?;
                    bytes_for_file = bytes_for_file.saturating_add(count as u64);

                    let current_us = encoded_us.load(Ordering::Relaxed) as f64;
                    let pct = 10 + ((current_us / total_us) * 34.0).min(34.0) as u32;
                    update_progress(pct);
                }
                Ok(())
            })();

            if pump_res.is_err() {
                let _ = decoder.kill();
                let _ = decoder.wait();
                return pump_res;
            }

            let status = decoder
                .wait()
                .map_err(|err| source_error(input, format!("Could not wait for ffmpeg: {err}")))?;
            if !status.success() {
                let msg = process::read_error_tail(&mut decoder_stderr);
                let detail = if msg.is_empty() {
                    format!("ffmpeg exited with {status}.")
                } else {
                    format!("ffmpeg: {msg}")
                };
                return Err(source_error(input, detail));
            }

            let frames_for_file = bytes_for_file / bytes_per_frame;
            if frames_for_file == 0 {
                return Err(format!(
                    "No audio could be decoded from '{}'.",
                    input.display()
                ));
            }
            total_frames = total_frames.saturating_add(frames_for_file);
            boundaries.push(total_frames);
        }

        // Signal EOF to encoder and wait for it to flush and exit.
        let _ = encoder_stdin.flush();
        drop(encoder_stdin);

        let status = loop {
            if let Err(err) = process::check_canceled(cancel) {
                let _ = encoder.kill();
                let _ = encoder.wait();
                return Err(err);
            }
            match encoder.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    let current_us = encoded_us.load(Ordering::Relaxed) as f64;
                    let pct = 10 + ((current_us / total_us) * 34.0).min(34.0) as u32;
                    update_progress(pct);
                    thread::sleep(Duration::from_millis(50));
                }
                Err(err) => {
                    let _ = encoder.kill();
                    let _ = encoder.wait();
                    return Err(format!("Could not wait for ffmpeg: {err}"));
                }
            }
        };

        process::check_canceled(cancel)?;
        if !status.success() {
            let msg = process::read_error_tail(&mut encoder_stderr);
            return Err(if msg.is_empty() {
                format!("ffmpeg exited with {status}.")
            } else {
                format!("ffmpeg: {msg}")
            });
        }
        Ok(())
    });

    if let Err(err) = pipe_result {
        let _ = encoder.kill();
        let _ = encoder.wait();
        return Err(err);
    }

    Ok(BalancedEncodeResult {
        audio_path,
        boundaries,
        total_frames,
    })
}
