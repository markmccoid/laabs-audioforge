mod chapters;
mod companions;
pub(crate) mod process;

#[cfg(test)]
mod tests;

use serde::Deserialize;
use std::cell::Cell;
use std::fs::{self, File};
use std::io::{self, Seek, SeekFrom};
use std::path::{self, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicBool;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversion {
    pub files: Vec<String>,
    pub output: String,
    pub title: String,
    pub author: String,
    pub genre: String,
    #[serde(default)]
    pub narrator: String,
    #[serde(default)]
    pub year: String,
    pub quality: String,
    #[serde(default)]
    pub chapters: Vec<String>,
    #[serde(default)]
    pub companions: Vec<String>,
    #[serde(default)]
    pub cover_path: Option<String>,
}

#[derive(Deserialize)]
struct ProbeResult {
    #[serde(default)]
    streams: Vec<MediaStream>,
    #[serde(default)]
    chapters: Vec<chapters::EmbeddedChapter>,
    #[serde(default)]
    format: MediaFormat,
}

#[derive(Deserialize)]
struct MediaStream {
    index: u32,
    codec_type: Option<String>,
    codec_name: Option<String>,
    channels: Option<u32>,
    duration: Option<String>,
    #[serde(default)]
    disposition: Disposition,
}

#[derive(Default, Deserialize)]
struct Disposition {
    #[serde(default)]
    attached_pic: u32,
}

#[derive(Default, Deserialize)]
struct MediaFormat {
    duration: Option<String>,
}

struct Probe {
    audio: MediaStream,
    cover: Option<MediaStream>,
    chapters: Vec<chapters::EmbeddedChapter>,
    format: MediaFormat,
}

impl Probe {
    fn estimated_seconds(&self) -> f64 {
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
}

#[derive(Clone, Copy)]
struct AudioSettings {
    channels: u32,
    bitrate: u32,
    sample_rate: u32,
}

impl AudioSettings {
    fn select(quality: &str, sources: &[Probe]) -> Result<Self, String> {
        let stereo = sources
            .iter()
            .any(|source| source.audio.channels != Some(1));
        let (channels, bitrate, sample_rate) = match (quality, stereo) {
            ("Adaptive · Balanced", false) | ("Mono · 64 kbps", _) => (1, 64, 22_050),
            ("Adaptive · Balanced", true) | ("Stereo · 96 kbps", _) => (2, 96, 44_100),
            ("Adaptive · High", false) => (1, 96, 32_000),
            ("Adaptive · High", true) => (2, 128, 44_100),
            ("Adaptive · Smaller", false) => (1, 48, 22_050),
            ("Adaptive · Smaller", true) => (2, 64, 32_000),
            _ => return Err(format!("Unknown quality setting: {quality}")),
        };
        Ok(Self {
            channels,
            bitrate,
            sample_rate,
        })
    }

    fn bytes_per_frame(self) -> u64 {
        u64::from(self.channels) * 2
    }

    fn estimated_bytes(self, seconds: f64) -> u64 {
        let pcm_bytes_per_second = self.bytes_per_frame() * u64::from(self.sample_rate);
        let output_bytes_per_second = u64::from(self.bitrate) * 1_000 / 8;
        (seconds * (pcm_bytes_per_second + output_bytes_per_second) as f64).ceil() as u64
    }
}

#[derive(Clone, Copy)]
enum OutputFormat {
    M4b,
    Mp3,
}

impl OutputFormat {
    fn from_path(path: &Path) -> Result<Self, String> {
        match path
            .extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("m4b") => Ok(Self::M4b),
            Some("mp3") => Ok(Self::Mp3),
            _ => Err("Choose an output file ending in .m4b or .mp3.".into()),
        }
    }
}

struct Cover {
    path: PathBuf,
    embedded_index: Option<u32>,
    copy_codec: bool,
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

    fn add_input(&self, command: &mut std::process::Command) {
        command.args(["-protocol_whitelist", "file,pipe"]);
        if self.embedded_index.is_none() {
            command.args(["-f", "image2", "-pattern_type", "none"]);
        }
        command.arg("-i").arg(&self.path);
    }

    fn map(&self, command: &mut std::process::Command) {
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
    progress: impl Fn(u32),
) -> Result<String, String> {
    process::check_canceled(cancel)?;
    if request.files.is_empty() {
        return Err("Add at least one audio file to convert.".into());
    }
    if !request.chapters.is_empty() && request.chapters.len() != request.files.len() {
        return Err("Enter one chapter name for each audio file.".into());
    }
    let output = absolute_path(&request.output)?;
    let format = OutputFormat::from_path(&output)?;
    let parent = output.parent().ok_or("Choose an output folder.")?;
    ensure_unused_output(&output)?;
    let staging_parent = existing_parent(parent)?;
    let companion_files = companions::plan(&request.companions, parent)?;
    let selected_cover = request
        .cover_path
        .as_deref()
        .map(selected_cover_path)
        .transpose()?;

    let last_progress = Cell::new(0);
    let update_progress = |percent| {
        if percent > last_progress.get() {
            last_progress.set(percent);
            progress(percent);
        }
    };
    progress(0);

    let mut inputs = Vec::with_capacity(request.files.len());
    let mut sources = Vec::with_capacity(request.files.len());
    for (index, file) in request.files.iter().enumerate() {
        let input = absolute_path(file)?;
        if !input.is_file() {
            return Err(format!(
                "The audio file '{}' cannot be opened.",
                input.display()
            ));
        }
        sources.push(probe(&input, cancel).map_err(|error| source_error(&input, error))?);
        inputs.push(input);
        update_progress(((index + 1) as f64 * 10.0 / request.files.len() as f64) as u32);
    }
    let settings = AudioSettings::select(&request.quality, &sources)?;
    let total_seconds = sources.iter().map(Probe::estimated_seconds).sum::<f64>();
    let cover_bytes = selected_cover
        .as_ref()
        .map_or(0, |(_, bytes)| bytes.saturating_mul(2));
    let bytes = settings
        .estimated_bytes(total_seconds)
        .saturating_add(companions::bytes(&companion_files))
        .saturating_add(cover_bytes);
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

    // A single lossless PCM stream avoids codec padding between inputs. Counting
    // the decoded frames gives chapter boundaries on the exact output timeline.
    // Stereo at 44.1 kHz uses about 635 MB of workspace per hour of audio.
    let pcm_path = workspace.path().join("audio.pcm");
    let pcm = File::create(&pcm_path).map_err(workspace_error)?;
    let mut chapters = Vec::new();
    let mut frames = 0;
    let mut seconds_done = 0.0;
    for (index, (input, source)) in inputs.iter().zip(&sources).enumerate() {
        let starting_frames = frames;
        let estimate = source.estimated_seconds();
        decode(input, &pcm, settings, cancel, || {
            if let Ok(metadata) = pcm.metadata() {
                let current_frames = metadata.len() / settings.bytes_per_frame();
                let seconds = current_frames.saturating_sub(starting_frames) as f64
                    / f64::from(settings.sample_rate);
                update_progress(
                    10 + ((seconds_done + seconds.min(estimate)) * 35.0 / total_seconds) as u32,
                );
            }
        })
        .map_err(|error| source_error(input, error))?;
        frames = pcm.metadata().map_err(workspace_error)?.len() / settings.bytes_per_frame();
        if frames <= starting_frames {
            return Err(format!(
                "No audio could be decoded from '{}'.",
                input.display()
            ));
        }
        let filename_title = input.file_stem().unwrap_or_default().to_string_lossy();
        let title = request
            .chapters
            .get(index)
            .map(String::as_str)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(&filename_title);
        let embedded = if request.chapters.is_empty() {
            &source.chapters[..]
        } else {
            &[]
        };
        chapters::append(
            &mut chapters,
            embedded,
            title,
            starting_frames,
            frames,
            settings.sample_rate,
        );
        seconds_done += estimate;
        update_progress(10 + (seconds_done * 35.0 / total_seconds) as u32);
    }
    drop(pcm);
    update_progress(45);
    process::check_canceled(cancel)?;

    let metadata_path = workspace.path().join("chapters.ffmeta");
    fs::write(
        &metadata_path,
        chapters::metadata(&chapters, settings.sample_rate),
    )
    .map_err(workspace_error)?;
    let staged = tempfile::NamedTempFile::new_in(workspace.path()).map_err(workspace_error)?;
    let total_microseconds = frames as f64 * 1_000_000.0 / f64::from(settings.sample_rate);
    let mut encoder = encoder(
        &request,
        format,
        settings,
        &pcm_path,
        &metadata_path,
        cover.as_ref(),
    );
    encoder.arg(staged.path()).stdout(Stdio::piped());
    process::run(&mut encoder, cancel, |elapsed| {
        update_progress(45 + (elapsed as f64 * 54.0 / total_microseconds).min(54.0) as u32);
    })?;
    if fs::metadata(staged.path()).map_err(workspace_error)?.len() == 0 {
        return Err("FFmpeg produced an empty audio file.".into());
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

    companions::publish(staged_companions, cancel, || {
        staged.persist_noclobber(&output).map_err(|failure| {
            if failure.error.kind() == io::ErrorKind::AlreadyExists {
                occupied_output(&output)
            } else {
                format!("Could not save '{}': {}", output.display(), failure.error)
            }
        })?;
        Ok(())
    })?;
    update_progress(100);
    Ok(output.to_string_lossy().into_owned())
}

fn absolute_path(filename: &str) -> Result<PathBuf, String> {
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

fn workspace_error(error: io::Error) -> String {
    format!("Could not use a temporary conversion file: {error}")
}

fn source_error(input: &Path, error: String) -> String {
    if error == process::CANCELED {
        error
    } else {
        format!("Could not process '{}': {error}", input.display())
    }
}

fn probe(input: &Path, cancel: &AtomicBool) -> Result<Probe, String> {
    let mut data = tempfile::tempfile().map_err(workspace_error)?;
    let mut command = process::command("ffprobe");
    command
        .args([
            "-v", "error", "-protocol_whitelist", "file,pipe",
            "-show_entries", "stream=index,codec_type,codec_name,channels,duration:stream_disposition=attached_pic:format=duration:chapter=start_time,end_time:chapter_tags=title",
            "-of", "json", "-i",
        ])
        .arg(input)
        .stdout(Stdio::from(data.try_clone().map_err(workspace_error)?));
    process::run(&mut command, cancel, |_| {})?;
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
        chapters: result.chapters,
        format: result.format,
    })
}

fn decode(
    input: &Path,
    pcm: &File,
    settings: AudioSettings,
    cancel: &AtomicBool,
    mut tick: impl FnMut(),
) -> Result<(), String> {
    let mut command = process::command("ffmpeg");
    command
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
        .stdout(Stdio::from(pcm.try_clone().map_err(workspace_error)?));
    process::run(&mut command, cancel, |_| tick())
}

fn encoder(
    request: &Conversion,
    format: OutputFormat,
    settings: AudioSettings,
    pcm_path: &Path,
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
        ])
        .args(["-f", "s16le", "-ar"])
        .arg(settings.sample_rate.to_string())
        .arg("-ac")
        .arg(settings.channels.to_string())
        .arg("-i")
        .arg(pcm_path)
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
    ]);
    if let Some(cover) = cover {
        cover.map(&mut command);
    }
    let narrator_key = match format {
        OutputFormat::M4b => "composer",
        OutputFormat::Mp3 => "narrator",
    };
    for (key, value) in [
        ("title", &request.title),
        ("artist", &request.author),
        ("album", &request.title),
        ("album_artist", &request.author),
        ("genre", &request.genre),
        (narrator_key, &request.narrator),
        ("date", &request.year),
    ] {
        if !value.is_empty() {
            command.arg("-metadata").arg(format!("{key}={value}"));
        }
    }
    command.arg("-b:a").arg(format!("{}k", settings.bitrate));
    match format {
        OutputFormat::M4b => command.args([
            "-c:a",
            "aac",
            "-metadata",
            "media_type=2",
            "-movflags",
            "+faststart",
            "-f",
            "ipod",
        ]),
        OutputFormat::Mp3 => {
            command.args(["-c:a", "libmp3lame", "-id3v2_version", "3", "-f", "mp3"])
        }
    };
    command
}
