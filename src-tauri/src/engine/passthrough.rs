use super::chapters;
use super::probe::Probe;
use super::turbo::build_concat_list;
use super::{
    apply_metadata_args, finalize_stream_copy, process, workspace_error, Conversion, Cover,
    OutputFormat,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicBool;

/// Validate that all inputs are eligible for lossless Pass-Through into `format`.
pub(crate) fn validate(
    inputs: &[PathBuf],
    sources: &[Probe],
    format: OutputFormat,
) -> Result<(), String> {
    if inputs.is_empty() || inputs.len() != sources.len() {
        return Err("Pass-through mode requires at least one input file.".into());
    }

    match format {
        OutputFormat::M4b | OutputFormat::M4a => {
            for (path, probe) in inputs.iter().zip(sources) {
                let ext = extension_lower(path);
                if !matches!(ext.as_str(), "m4b" | "m4a" | "mp4") {
                    return Err(format!(
                        "Pass-through to .{} supports M4B, M4A, and MP4 (AAC) sources; '{}' is unsupported.",
                        format.as_str(),
                        path.display()
                    ));
                }
                if !probe.is_aac() {
                    return Err(format!(
                        "Pass-through requires AAC audio; '{}' uses {}.",
                        path.display(),
                        probe.audio.codec_name.as_deref().unwrap_or("unknown")
                    ));
                }
            }
        }
        OutputFormat::Mp3 => {
            for (path, probe) in inputs.iter().zip(sources) {
                let ext = extension_lower(path);
                if ext != "mp3" || !probe.is_mp3() {
                    return Err(format!(
                        "Pass-through to .mp3 supports MP3 sources only; '{}' is unsupported.",
                        path.display()
                    ));
                }
            }
        }
    }

    if inputs.len() > 1 {
        let first = &sources[0];
        let first_rate = first
            .sample_rate_hz()
            .ok_or("Could not determine sample rate for pass-through.")?;
        let first_channels = first
            .channel_count()
            .ok_or("Could not determine channel count for pass-through.")?;

        for (path, probe) in inputs.iter().zip(sources).skip(1) {
            if probe.sample_rate_hz() != Some(first_rate) {
                return Err(format!(
                    "Pass-through requires matching sample rates; '{}' differs from the first file.",
                    path.display()
                ));
            }
            if probe.channel_count() != Some(first_channels) {
                return Err(format!(
                    "Pass-through requires matching channel counts; '{}' differs from the first file.",
                    path.display()
                ));
            }
            if let (Some(a), Some(b)) = (
                first.audio.profile.as_deref(),
                probe.audio.profile.as_deref(),
            ) {
                if !a.eq_ignore_ascii_case(b) {
                    return Err(format!(
                        "Pass-through requires matching codec profiles; '{}' reports {b} vs {a}.",
                        path.display()
                    ));
                }
            }
            if let (Some(a), Some(b)) = (
                first.audio.codec_tag_string.as_deref(),
                probe.audio.codec_tag_string.as_deref(),
            ) {
                if !a.eq_ignore_ascii_case(b) {
                    return Err(format!(
                        "Pass-through requires matching codec tags; '{}' reports {b} vs {a}.",
                        path.display()
                    ));
                }
            }
            if let (Some(a), Some(b)) = (
                first.audio.channel_layout.as_deref(),
                probe.audio.channel_layout.as_deref(),
            ) {
                if !a.eq_ignore_ascii_case(b) {
                    return Err(format!(
                        "Pass-through requires matching channel layouts; '{}' reports {b} vs {a}.",
                        path.display()
                    ));
                }
            }
            if format == OutputFormat::Mp3 {
                let a = first.audio.bit_rate.as_deref();
                let b = probe.audio.bit_rate.as_deref();
                if a.is_none() || a != b {
                    return Err(
                        "Multi-file MP3 pass-through requires matching constant bitrates across all files."
                            .into(),
                    );
                }
            }
        }
    }

    Ok(())
}

/// Execute lossless stream-copy remux (single-file) or concat + finalize (multi-file).
pub(crate) fn run(
    request: &Conversion,
    inputs: &[PathBuf],
    sources: &[Probe],
    plan: chapters::Plan,
    format: OutputFormat,
    cover: Option<&Cover>,
    workspace: &Path,
    staged_output: &Path,
    cancel: &AtomicBool,
    update_progress: &(impl Fn(u32) + Sync),
) -> Result<(), String> {
    process::check_canceled(cancel)?;
    let total_seconds: f64 = sources.iter().map(Probe::estimated_seconds).sum();
    let total_us = (total_seconds.max(0.001) * 1_000_000.0).max(1.0);

    if inputs.len() == 1
        && request.chapters.is_empty()
        && request.chapter_plan.is_none()
        && request.embedded_titles.is_empty()
    {
        // Single-file fast path: preserve existing embedded chapters directly (-map_chapters 0).
        let source = &sources[0];
        let mut command = process::command("ffmpeg");
        command
            .args([
                "-hide_banner",
                "-v",
                "error",
                "-nostdin",
                "-y",
                "-xerror",
                "-progress",
                "pipe:1",
                "-protocol_whitelist",
                "file,pipe",
                "-i",
            ])
            .arg(&inputs[0]);
        if let Some(cover) = cover {
            cover.add_input(&mut command);
        }
        command
            .arg("-map")
            .arg(format!("0:{}", source.audio.index))
            .args(["-map_chapters", "0", "-c:a", "copy"]);

        if let Some(cover) = cover {
            let stream = cover
                .embedded_index
                .map_or_else(|| "1:v:0".to_owned(), |index| format!("1:{index}"));
            command
                .arg("-map")
                .arg(stream)
                .args(["-disposition:v:0", "attached_pic"])
                .args([
                    "-metadata:s:v:0",
                    "title=Cover",
                    "-metadata:s:v:0",
                    "comment=Cover (front)",
                ]);
            if cover.copy_codec {
                command.args(["-c:v", "copy"]);
            } else {
                command.args(["-c:v", "mjpeg", "-q:v", "2"]);
            }
        }
        apply_metadata_args(&mut command, request, format);
        apply_container_flags(&mut command, format);
        command.arg(staged_output).stdout(Stdio::piped());

        update_progress(45);
        process::run(&mut command, cancel, |elapsed| {
            update_progress(45 + (elapsed as f64 * 54.0 / total_us).min(54.0) as u32);
        })?;
        return Ok(());
    }

    // Multi-file (or single-file with rebuilt chapters): concat if needed, then finalize with ffmetadata.
    let audio_input = if inputs.len() == 1 {
        inputs[0].clone()
    } else if matches!(format, OutputFormat::M4b | OutputFormat::M4a) {
        // Losslessly unwrap each MP4/M4B/M4A AAC stream to ADTS (.aac) before concat so
        // MP4 priming-sample edit lists never trigger Non-monotonic DTS errors.
        let mut adts_paths = Vec::with_capacity(inputs.len());
        for (index, input) in inputs.iter().enumerate() {
            process::check_canceled(cancel)?;
            let adts = workspace.join(format!("pt-{index}.aac"));
            let mut unwrap = process::command("ffmpeg");
            unwrap
                .args([
                    "-hide_banner",
                    "-v",
                    "error",
                    "-nostdin",
                    "-y",
                    "-xerror",
                    "-protocol_whitelist",
                    "file,pipe",
                    "-i",
                ])
                .arg(input)
                .args(["-map", "0:a:0", "-c:a", "copy", "-vn", "-sn", "-f", "adts"])
                .arg(&adts)
                .stdout(Stdio::null());
            process::run(&mut unwrap, cancel, |_| {})?;
            adts_paths.push(adts);
        }
        let list_path = workspace.join("passthrough-concat.txt");
        let list_content = build_concat_list(adts_paths.iter().map(PathBuf::as_path));
        fs::write(&list_path, list_content).map_err(workspace_error)?;
        let joined = workspace.join("passthrough-joined.aac");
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
    } else {
        let list_path = workspace.join("passthrough-concat.txt");
        let list_content = build_concat_list(inputs.iter().map(PathBuf::as_path));
        fs::write(&list_path, list_content).map_err(workspace_error)?;
        let joined = workspace.join(format!("passthrough-joined.{}", format.as_str()));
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
            .args(["-map", "0:a:0", "-c:a", "copy", "-vn", "-sn"]);
        apply_container_flags(&mut concat, format);
        concat.arg(&joined).stdout(Stdio::null());
        process::run(&mut concat, cancel, |_| {})?;
        joined
    };

    update_progress(45);
    process::check_canceled(cancel)?;

    let mut boundaries_ms = Vec::with_capacity(inputs.len() + 1);
    boundaries_ms.push(0);
    let mut cursor_ms = 0u64;
    for source in sources {
        let ms = (source.estimated_seconds() * 1_000.0).round() as u64;
        cursor_ms = cursor_ms.saturating_add(ms.max(1));
        boundaries_ms.push(cursor_ms);
    }

    let chapter_list = chapters::timeline(plan, &boundaries_ms, 1_000)?;
    let metadata_path = workspace.join("chapters.ffmeta");
    fs::write(&metadata_path, chapters::metadata(&chapter_list, 1_000))
        .map_err(workspace_error)?;

    let mut finalizer = finalize_stream_copy(request, format, &audio_input, &metadata_path, cover);
    finalizer.arg(staged_output).stdout(Stdio::piped());
    process::run(&mut finalizer, cancel, |elapsed| {
        update_progress(45 + (elapsed as f64 * 54.0 / total_us).min(54.0) as u32);
    })?;
    Ok(())
}

fn apply_container_flags(command: &mut std::process::Command, format: OutputFormat) {
    match format {
        OutputFormat::M4b => {
            command.args([
                "-metadata",
                "media_type=2",
                "-movflags",
                "+faststart",
                "-f",
                "ipod",
            ]);
        }
        OutputFormat::M4a => {
            command.args(["-movflags", "+faststart", "-f", "mp4"]);
        }
        OutputFormat::Mp3 => {
            command.args(["-id3v2_version", "3", "-f", "mp3"]);
        }
    }
}

fn extension_lower(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default()
}
