pub(crate) mod abs_metadata;
pub(crate) mod audio;
pub(crate) mod balanced;
pub(crate) mod chapters;
mod companions;
pub(crate) mod markers;
pub(crate) mod passthrough;
pub(crate) mod probe;
pub(crate) mod process;
pub(crate) mod scheduler;
pub(crate) mod tags;
pub(crate) mod turbo;

#[cfg(test)]
mod tests;

use probe::Probe;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io;
use std::path::{self, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicBool;

fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConversionMode {
    #[default]
    Convert,
    PassThrough,
    UpdateInPlace,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Strategy {
    #[default]
    Auto,
    Turbo,
    Balanced,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversion {
    pub files: Vec<String>,
    #[serde(default)]
    pub excluded_files: Vec<String>,
    pub output: String,
    pub title: String,
    pub author: String,
    pub genre: String,
    #[serde(default)]
    pub clear_genre: bool,
    #[serde(default)]
    pub narrator: String,
    #[serde(default)]
    pub year: String,
    #[serde(default)]
    pub series_title: String,
    #[serde(default)]
    pub series_part: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub publisher: String,
    #[serde(default)]
    pub asin: String,
    #[serde(default)]
    pub isbn: String,
    #[serde(default)]
    pub book_tags: Vec<String>,
    #[serde(default)]
    pub write_abs_metadata: bool,
    #[serde(default)]
    pub clear_keyword_tags: bool,
    #[serde(default)]
    pub quality: String,
    #[serde(default)]
    pub audio_profile: Option<audio::AudioProfile>,
    #[serde(default)]
    pub fast_mode: bool,
    #[serde(default)]
    pub mode: ConversionMode,
    #[serde(default)]
    pub strategy: Strategy,
    #[serde(default)]
    pub worker_limit: turbo::WorkerLimit,
    #[serde(default)]
    pub chapters: Vec<String>,
    #[serde(default)]
    pub chapter_plan: Option<Vec<chapters::Group>>,
    #[serde(default)]
    pub embedded_titles: Vec<chapters::EmbeddedTitle>,
    #[serde(default)]
    pub companions: Vec<String>,
    #[serde(default)]
    pub cover_path: Option<String>,
    #[serde(default)]
    pub overwrite_existing: bool,
    #[serde(default)]
    pub source_folder: Option<String>,
    #[serde(default = "default_true")]
    pub write_marker: bool,
}

impl Default for Conversion {
    fn default() -> Self {
        Self {
            files: Vec::new(),
            excluded_files: Vec::new(),
            output: String::new(),
            title: String::new(),
            author: String::new(),
            genre: String::new(),
            clear_genre: false,
            narrator: String::new(),
            year: String::new(),
            series_title: String::new(),
            series_part: String::new(),
            description: String::new(),
            publisher: String::new(),
            asin: String::new(),
            isbn: String::new(),
            book_tags: Vec::new(),
            write_abs_metadata: false,
            clear_keyword_tags: false,
            quality: "Adaptive · Balanced".into(),
            audio_profile: None,
            fast_mode: false,
            mode: ConversionMode::Convert,
            strategy: Strategy::Auto,
            worker_limit: turbo::WorkerLimit::Auto,
            chapters: Vec::new(),
            chapter_plan: None,
            embedded_titles: Vec::new(),
            companions: Vec::new(),
            cover_path: None,
            overwrite_existing: false,
            source_folder: None,
            write_marker: true,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OutputFormat {
    M4b,
    M4a,
    Mp3,
}

impl OutputFormat {
    pub(crate) fn from_path(path: &Path, mode: ConversionMode) -> Result<Self, String> {
        match path
            .extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("m4b") => Ok(Self::M4b),
            Some("m4a") if mode != ConversionMode::Convert => Ok(Self::M4a),
            Some("mp3") => Ok(Self::Mp3),
            _ if mode != ConversionMode::Convert => {
                Err("Choose an output file ending in .m4b, .m4a, or .mp3.".into())
            }
            _ => Err("Choose an output file ending in .m4b or .mp3.".into()),
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::M4b => "m4b",
            Self::M4a => "m4a",
            Self::Mp3 => "mp3",
        }
    }
}

pub(crate) struct Cover {
    path: PathBuf,
    pub(crate) embedded_index: Option<u32>,
    pub(crate) copy_codec: bool,
}

impl Cover {
    fn find(inputs: &[PathBuf], sources: &[Probe], files: &[String]) -> Option<Self> {
        inputs
            .iter()
            .zip(sources)
            .find_map(|(input, source)| {
                let stream = source.cover.as_ref()?;
                Some(Self {
                    path: input.clone(),
                    embedded_index: Some(stream.index),
                    copy_codec: matches!(stream.codec_name.as_deref(), Some("mjpeg" | "png")),
                })
            })
            .or_else(|| {
                let path = crate::metadata::sidecar_cover(files)?;
                Some(Self::from_image(path))
            })
    }

    fn from_image(path: PathBuf) -> Self {
        let copy_codec = path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                ["jpg", "jpeg", "png"]
                    .iter()
                    .any(|format| extension.eq_ignore_ascii_case(format))
            });
        Self {
            path,
            embedded_index: None,
            copy_codec,
        }
    }

    fn stage_selected(
        source: &Path,
        workspace: &Path,
        cancel: &AtomicBool,
    ) -> Result<Self, String> {
        process::check_canceled(cancel)?;
        let staged_path = workspace
            .join("selected-cover")
            .with_extension(source.extension().unwrap_or_default());
        let copied = File::open(source).and_then(|mut input| {
            let mut staged = File::create(&staged_path)?;
            io::copy(&mut input, &mut staged)
        });
        copied.map_err(|error| selected_cover_error(source, &error.to_string()))?;
        let cover = Self::from_image(staged_path);

        // Decode the staged image so a corrupt JPEG or PNG cannot slip through stream copy.
        let mut command = process::command("ffmpeg");
        command.args([
            "-v",
            "error",
            "-nostdin",
            "-xerror",
            "-abort_on",
            "empty_output",
        ]);
        cover.add_input(&mut command);
        command
            .args(["-map", "0:v:0", "-frames:v", "1", "-f", "null", "-"])
            .stdout(Stdio::null());
        process::run(&mut command, cancel, |_| {})
            .map_err(|error| selected_cover_error(source, &error))?;
        Ok(cover)
    }

    pub(crate) fn add_input(&self, command: &mut std::process::Command) {
        command.args(["-protocol_whitelist", "file,pipe"]);
        if self.embedded_index.is_none() {
            command.args(["-f", "image2", "-pattern_type", "none"]);
        }
        command.arg("-i").arg(&self.path);
    }

    pub(crate) fn map(&self, command: &mut std::process::Command) {
        let stream = self
            .embedded_index
            .map_or_else(|| "2:v:0".to_owned(), |index| format!("2:{index}"));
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
        if self.copy_codec {
            command.args(["-c:v", "copy"]);
        } else {
            command.args(["-c:v", "mjpeg", "-q:v", "2"]);
        }
    }
}

pub fn convert(
    request: Conversion,
    cancel: &AtomicBool,
    progress: impl Fn(u32) + Sync,
) -> Result<String, String> {
    process::check_canceled(cancel)?;
    if request.files.is_empty() {
        return Err("Add at least one audio file to convert.".into());
    }

    // Native Rust Update-in-Place fast path: modifies a single source file atomically.
    if request.mode == ConversionMode::UpdateInPlace {
        if request.files.len() != 1 {
            return Err("Update in place requires exactly one input file.".into());
        }
        let source = absolute_path(&request.files[0])?;
        if !source.is_file() {
            return Err(format!(
                "The audio file '{}' cannot be opened.",
                source.display()
            ));
        }
        let format = OutputFormat::from_path(&source, ConversionMode::UpdateInPlace)?;
        let parent = source.parent().ok_or("Could not find source folder.")?;
        progress(0);
        let workspace = tempfile::Builder::new()
            .prefix(".audioforge-")
            .tempdir_in(parent)
            .map_err(|error| {
                format!("Could not create temporary files in the source folder: {error}")
            })?;
        progress(35);
        tags::update_in_place(&request, &source, workspace.path(), cancel)?;
        if request.write_abs_metadata {
            abs_metadata::write_metadata_json(&source, &request)?;
        }
        if request.write_marker {
            let source_folder = request.source_folder.as_deref().map(Path::new);
            let _ = markers::write_conversion_marker(
                &[source.clone()],
                source_folder,
                &source,
                &request.title,
                &request.author,
                format.as_str(),
            );
        }
        progress(100);
        return Ok(source.to_string_lossy().into_owned());
    }

    let output = absolute_path(&request.output)?;
    let excluded = request
        .excluded_files
        .iter()
        .map(|file| absolute_path(file))
        .collect::<Result<Vec<_>, _>>()?;
    if excluded.iter().any(|file| same_path(file, &output)) {
        return Err(
            "The output file cannot overwrite an excluded source file. Choose another output path."
                .into(),
        );
    }
    let format = OutputFormat::from_path(&output, request.mode)?;
    let parent = output.parent().ok_or("Choose an output folder.")?;
    if !request.overwrite_existing {
        ensure_unused_output(&output)?;
    }
    let staging_parent = existing_parent(parent)?;
    let companion_files = companions::plan(&request.companions, parent)?;
    let selected_cover = request
        .cover_path
        .as_deref()
        .map(selected_cover_path)
        .transpose()?;

    let last_progress = std::sync::atomic::AtomicU32::new(0);
    let update_progress = |percent: u32| {
        let mut current = last_progress.load(std::sync::atomic::Ordering::Relaxed);
        while percent > current {
            match last_progress.compare_exchange_weak(
                current,
                percent,
                std::sync::atomic::Ordering::Relaxed,
                std::sync::atomic::Ordering::Relaxed,
            ) {
                Ok(_) => {
                    progress(percent);
                    break;
                }
                Err(actual) => current = actual,
            }
        }
    };
    progress(0);

    let mut inputs = Vec::with_capacity(request.files.len());
    for file in &request.files {
        let input = absolute_path(file)?;
        if !input.is_file() {
            return Err(format!(
                "The audio file '{}' cannot be opened.",
                input.display()
            ));
        }
        if same_path(&input, &output) {
            return Err(
                "The output file cannot overwrite a selected source file. Choose another output path."
                    .into(),
            );
        }
        inputs.push(input);
    }

    let sources = probe::probe_all(&inputs, cancel, |done, total| {
        update_progress((done as f64 * 10.0 / total as f64) as u32);
    })?;
    let plan = chapters::prepare(&request, &inputs, &sources)?;

    let effective_profile = match &request.audio_profile {
        Some(explicit) => explicit.clone(),
        None => audio::profile_from_legacy_quality(&request.quality, request.fast_mode)?,
    };
    let keep_source = request.mode == ConversionMode::Convert
        && audio::should_keep_source_audio(&effective_profile, format, &inputs, &sources);
    let use_passthrough = request.mode == ConversionMode::PassThrough || keep_source;

    if use_passthrough {
        passthrough::validate(&inputs, &sources, format)?;
    }

    let settings = audio::resolve(
        Some(&effective_profile),
        &request.quality,
        request.fast_mode,
        &inputs,
        &sources,
    )?;
    let total_seconds = sources.iter().map(Probe::estimated_seconds).sum::<f64>();
    let cover_bytes = selected_cover
        .as_ref()
        .map_or(0, |(_, bytes)| bytes.saturating_mul(2));
    let bytes = if use_passthrough {
        sources
            .iter()
            .fold(0u64, |acc, s| acc.saturating_add(s.file_size))
            .saturating_mul(2)
            .saturating_add(companions::bytes(&companion_files))
            .saturating_add(cover_bytes)
    } else {
        settings
            .estimated_output_bytes(total_seconds)
            .saturating_mul(2)
            .saturating_add(companions::bytes(&companion_files))
            .saturating_add(cover_bytes)
    };
    check_space(staging_parent, bytes)?;
    process::check_canceled(cancel)?;
    let workspace = tempfile::Builder::new()
        .prefix(".audioforge-")
        .tempdir_in(staging_parent)
        .map_err(|error| {
            format!("Could not create temporary files in the output folder: {error}")
        })?;
    let cover = match selected_cover {
        Some((path, _)) => Some(Cover::stage_selected(&path, workspace.path(), cancel)?),
        None => Cover::find(&inputs, &sources, &request.files),
    };

    let staged = tempfile::NamedTempFile::new_in(workspace.path()).map_err(workspace_error)?;
    let mut expected_audio_seconds = None;
    if use_passthrough {
        passthrough::run(
            &request,
            &inputs,
            &sources,
            plan,
            format,
            cover.as_ref(),
            workspace.path(),
            staged.path(),
            cancel,
            &update_progress,
        )?;
    } else {
        // Single-book `Auto` chooses Turbo when there is meaningful parallel work (5+ minutes across
        // multiple files or a >1h file); short books use Streaming Balanced for sample-exact boundaries.
        let use_turbo = match request.strategy {
            Strategy::Turbo => true,
            Strategy::Balanced => false,
            Strategy::Auto => {
                total_seconds >= 300.0
                    && (inputs.len() > 1
                        || sources
                            .iter()
                            .any(|s| s.estimated_seconds() > turbo::LARGE_FILE_THRESHOLD_SECS))
            }
        };

        let (encoded_audio_path, chapter_list, timebase_hz, total_microseconds) = if use_turbo {
            match turbo::plan_tasks(&inputs, &sources, format, workspace.path()) {
                turbo::TurboPlan::Tasks(tasks) => {
                    let encoded = turbo::encode_parallel(
                        &tasks,
                        inputs.len(),
                        format,
                        settings,
                        request.worker_limit,
                        workspace.path(),
                        cancel,
                        &update_progress,
                    )?;
                    let list = chapters::timeline(plan, &encoded.boundaries, encoded.timebase_hz)?;
                    let total_ticks = encoded.boundaries.last().copied().unwrap_or(0);
                    let seconds = total_ticks as f64 / f64::from(encoded.timebase_hz);
                    if matches!(format, OutputFormat::M4b | OutputFormat::M4a) {
                        expected_audio_seconds = Some(seconds);
                    }
                    (
                        encoded.audio_path,
                        list,
                        encoded.timebase_hz,
                        seconds * 1_000_000.0,
                    )
                }
                turbo::TurboPlan::FallbackToBalanced => {
                    let encoded = balanced::encode_streaming(
                        &inputs,
                        format,
                        settings,
                        workspace.path(),
                        total_seconds,
                        cancel,
                        &update_progress,
                    )?;
                    let list = chapters::timeline(plan, &encoded.boundaries, settings.sample_rate)?;
                    let total_us =
                        encoded.total_frames as f64 * 1_000_000.0 / f64::from(settings.sample_rate);
                    (encoded.audio_path, list, settings.sample_rate, total_us)
                }
            }
        } else {
            let encoded = balanced::encode_streaming(
                &inputs,
                format,
                settings,
                workspace.path(),
                total_seconds,
                cancel,
                &update_progress,
            )?;
            let list = chapters::timeline(plan, &encoded.boundaries, settings.sample_rate)?;
            let total_us =
                encoded.total_frames as f64 * 1_000_000.0 / f64::from(settings.sample_rate);
            (encoded.audio_path, list, settings.sample_rate, total_us)
        };

        update_progress(45);
        process::check_canceled(cancel)?;

        let metadata_path = workspace.path().join("chapters.ffmeta");
        fs::write(
            &metadata_path,
            chapters::metadata(&chapter_list, timebase_hz),
        )
        .map_err(workspace_error)?;
        let mut finalizer = finalize_stream_copy(
            &request,
            format,
            &encoded_audio_path,
            &metadata_path,
            cover.as_ref(),
        );
        finalizer.arg(staged.path()).stdout(Stdio::piped());
        process::run(&mut finalizer, cancel, |elapsed| {
            update_progress(45 + (elapsed as f64 * 54.0 / total_microseconds).min(54.0) as u32);
        })?;
    }

    if fs::metadata(staged.path()).map_err(workspace_error)?.len() == 0 {
        return Err("FFmpeg produced an empty audio file.".into());
    }
    tags::apply_post_conversion_tags(staged.path(), &request, format)?;
    if matches!(format, OutputFormat::M4b | OutputFormat::M4a)
        && (inputs.len() > 1 || expected_audio_seconds.is_some())
    {
        validate_output_timeline(staged.path(), expected_audio_seconds, cancel)?;
    }
    let staged_companions = companions::stage(companion_files, workspace.path(), cancel)?;
    process::check_canceled(cancel)?;
    fs::create_dir_all(parent).map_err(|error| {
        format!(
            "Could not create the output folder '{}': {error}",
            parent.display()
        )
    })?;
    process::check_canceled(cancel)?;

    let overwrite_existing = request.overwrite_existing;
    companions::publish(staged_companions, cancel, || {
        if overwrite_existing {
            staged
                .persist(&output)
                .map_err(|failure| format!("Could not save '{}': {}", output.display(), failure.error))?;
        } else {
            staged.persist_noclobber(&output).map_err(|failure| {
                if failure.error.kind() == io::ErrorKind::AlreadyExists {
                    occupied_output(&output)
                } else {
                    format!("Could not save '{}': {}", output.display(), failure.error)
                }
            })?;
        }
        Ok(())
    })?;

    if request.write_abs_metadata {
        abs_metadata::write_metadata_json(&output, &request)?;
    }

    if request.write_marker {
        let source_folder = request.source_folder.as_deref().map(Path::new);
        inputs.extend(excluded);
        let _ = markers::write_conversion_marker(
            &inputs,
            source_folder,
            &output,
            &request.title,
            &request.author,
            format.as_str(),
        );
    }

    update_progress(100);
    Ok(output.to_string_lossy().into_owned())
}

fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    } else {
        left == right
    }
}

pub(crate) fn absolute_path(filename: &str) -> Result<PathBuf, String> {
    path::absolute(filename).map_err(|error| format!("Invalid file path '{filename}': {error}"))
}

fn selected_cover_path(filename: &str) -> Result<(PathBuf, u64), String> {
    let path = absolute_path(filename)?;
    if !path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            ["jpg", "jpeg", "png", "webp"]
                .iter()
                .any(|format| extension.eq_ignore_ascii_case(format))
        })
    {
        return Err(selected_cover_error(
            &path,
            "Choose a JPEG, PNG, or WebP image.",
        ));
    }
    let metadata =
        fs::metadata(&path).map_err(|error| selected_cover_error(&path, &error.to_string()))?;
    if !metadata.is_file() {
        return Err(selected_cover_error(&path, "Choose an image file."));
    }
    Ok((path, metadata.len()))
}

fn selected_cover_error(path: &Path, error: &str) -> String {
    if error == process::CANCELED {
        error.to_owned()
    } else {
        format!(
            "Could not read the selected cover '{}'. {error}",
            path.display()
        )
    }
}

fn check_space(folder: &Path, estimated_bytes: u64) -> Result<(), String> {
    // Allow room for container overhead, chapter metadata, and artwork.
    const MIB: u64 = 1_048_576;
    let required = estimated_bytes.saturating_add(8 * MIB);
    if let Ok(available) = fs2::available_space(folder) {
        if available < required {
            return Err(format!(
                "There is not enough free space in '{}'. The conversion needs about {:.0} MiB and {:.0} MiB is available.",
                folder.display(),
                required as f64 / MIB as f64,
                available as f64 / MIB as f64,
            ));
        }
    }
    Ok(())
}

fn ensure_unused_output(output: &Path) -> Result<(), String> {
    match fs::symlink_metadata(output) {
        Ok(_) => Err(occupied_output(output)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Could not check '{}': {error}", output.display())),
    }
}

fn existing_parent(parent: &Path) -> Result<&Path, String> {
    for candidate in parent.ancestors() {
        match fs::metadata(candidate) {
            Ok(metadata) if metadata.is_dir() => return Ok(candidate),
            Ok(_) => return Err(format!("'{}' is not a folder.", candidate.display())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("Could not open '{}': {error}", candidate.display())),
        }
    }
    Err("The output drive does not exist.".into())
}

fn occupied_output(output: &Path) -> String {
    format!(
        "An item already exists at '{}'. Choose another output file.",
        output.display()
    )
}

fn validate_output_timeline(
    path: &Path,
    expected_audio_seconds: Option<f64>,
    cancel: &AtomicBool,
) -> Result<(), String> {
    // Allow for codec priming, muxer rounding, and differences in time bases.
    const TIMELINE_TOLERANCE_SECONDS: f64 = 0.25;

    let output = probe::probe_file(path, cancel)?;
    let audio_seconds = output
        .audio_duration_seconds()
        .ok_or("Could not verify the output audio duration.")?;
    if let Some(expected) = expected_audio_seconds {
        if (audio_seconds - expected).abs() > TIMELINE_TOLERANCE_SECONDS {
            return Err(format!(
                "The output contains {audio_seconds:.3} seconds of audio; the encoded segments total {expected:.3} seconds."
            ));
        }
    }
    if let Some(chapter) = output
        .chapters
        .iter()
        .find(|chapter| chapter.end_seconds > audio_seconds + TIMELINE_TOLERANCE_SECONDS)
    {
        return Err(format!(
            "Chapter '{}' ends at {:.3} seconds, past the audio duration of {audio_seconds:.3} seconds.",
            chapter.title, chapter.end_seconds
        ));
    }
    Ok(())
}

pub(crate) fn workspace_error(error: io::Error) -> String {
    format!("Could not use a temporary conversion file: {error}")
}

pub(crate) fn source_error(input: &Path, error: String) -> String {
    if error == process::CANCELED {
        error
    } else {
        format!("Could not process '{}': {error}", input.display())
    }
}

pub(crate) fn apply_metadata_args(
    command: &mut std::process::Command,
    request: &Conversion,
    format: OutputFormat,
) {
    let series_key = match format {
        OutputFormat::M4b | OutputFormat::M4a => "show",
        OutputFormat::Mp3 => "grouping",
    };
    for (key, value) in [
        ("title", &request.title),
        ("artist", &request.author),
        ("album", &request.title),
        ("album_artist", &request.author),
        ("genre", &request.genre),
        ("composer", &request.narrator),
        (series_key, &request.series_title),
        ("comment", &request.description),
        ("publisher", &request.publisher),
        ("date", &request.year),
    ] {
        if !value.is_empty() || (key == "genre" && request.clear_genre) {
            command.arg("-metadata").arg(format!("{key}={value}"));
        }
    }
    if request.clear_keyword_tags {
        command.args(["-metadata", "keywords="]);
    }
}

pub(crate) fn finalize_stream_copy(
    request: &Conversion,
    format: OutputFormat,
    audio_path: &Path,
    metadata_path: &Path,
    cover: Option<&Cover>,
) -> std::process::Command {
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
        .arg(audio_path)
        .args(["-f", "ffmetadata", "-i"])
        .arg(metadata_path);
    if let Some(cover) = cover {
        cover.add_input(&mut command);
    }
    command.args([
        "-map",
        "0:a:0",
        "-map_metadata:g",
        "1:g",
        "-map_chapters",
        "1",
        "-c:a",
        "copy",
    ]);
    if let Some(cover) = cover {
        cover.map(&mut command);
    }
    apply_metadata_args(&mut command, request, format);
    match format {
        OutputFormat::M4b | OutputFormat::M4a => {
            if audio_path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("aac"))
            {
                command.args(["-bsf:a", "aac_adtstoasc"]);
            }
            if format == OutputFormat::M4b {
                command.args([
                    "-metadata",
                    "media_type=2",
                    "-movflags",
                    "+faststart",
                    "-f",
                    "ipod",
                ]);
            } else {
                command.args(["-movflags", "+faststart", "-f", "mp4"]);
            }
        }
        OutputFormat::Mp3 => {
            command.args(["-id3v2_version", "3", "-f", "mp3"]);
        }
    }
    command
}
