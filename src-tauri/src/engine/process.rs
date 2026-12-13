use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    RwLock,
};
use std::thread;
use std::time::Duration;

static CUSTOM_BIN_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);

pub(super) const CANCELED: &str = "Conversion canceled.";

pub fn set_custom_bin_dir(dir: Option<String>) {
    if let Ok(mut guard) = CUSTOM_BIN_DIR.write() {
        *guard = dir
            .map(|d| d.trim().to_owned())
            .filter(|d| !d.is_empty())
            .map(PathBuf::from);
    }
}

/// Resolve binary path in priority order:
/// 1. Optional user-configured custom folder in Settings
/// 2. Bundled Tauri sidecar adjacent to the executable
/// 3. System `PATH` fallback
pub(crate) fn resolve_binary(program: &str) -> PathBuf {
    let exe_name = if cfg!(windows) {
        format!("{program}.exe")
    } else {
        program.to_owned()
    };

    if let Ok(guard) = CUSTOM_BIN_DIR.read() {
        if let Some(dir) = guard.as_ref() {
            let candidate = dir.join(&exe_name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }

    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(exe_dir) = current_exe.parent() {
            let direct = exe_dir.join(&exe_name);
            if direct.is_file() {
                return direct;
            }
            // Tauri externalBin sidecars may keep target-triple suffix in dev/staging layouts.
            if let Ok(entries) = std::fs::read_dir(exe_dir) {
                let prefix = format!("{program}-");
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_file() {
                        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                            let lower = name.to_ascii_lowercase();
                            if lower.starts_with(&prefix)
                                && (!cfg!(windows) || lower.ends_with(".exe"))
                            {
                                return path;
                            }
                        }
                    }
                }
            }
        }
    }

    PathBuf::from(program)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaToolsStatus {
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    pub ffmpeg_ok: bool,
    pub ffprobe_ok: bool,
    pub has_aac: bool,
    pub has_mp3: bool,
}

pub fn check_media_tools() -> MediaToolsStatus {
    let ffmpeg = resolve_binary("ffmpeg");
    let ffprobe = resolve_binary("ffprobe");

    let encoders_out = command("ffmpeg").args(["-hide_banner", "-encoders"]).output();
    let (ffmpeg_ok, has_aac, has_mp3) = match encoders_out {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            (true, text.contains(" aac "), text.contains(" libmp3lame "))
        }
        _ => (false, false, false),
    };
    let ffprobe_ok = command("ffprobe")
        .arg("-version")
        .output()
        .is_ok_and(|out| out.status.success());

    MediaToolsStatus {
        ffmpeg_path: ffmpeg.to_string_lossy().into_owned(),
        ffprobe_path: ffprobe.to_string_lossy().into_owned(),
        ffmpeg_ok,
        ffprobe_ok,
        has_aac,
        has_mp3,
    }
}

pub(super) fn check_canceled(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err(CANCELED.into());
    }
    Ok(())
}

pub(crate) fn command(program: &str) -> Command {
    let mut command = Command::new(resolve_binary(program));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.stdin(Stdio::null());
    command
}

/// Poll cancellation independently of media processing and drain FFmpeg progress as it arrives.
pub(super) fn run(
    command: &mut Command,
    cancel: &AtomicBool,
    tick: impl FnMut(u64),
) -> Result<(), String> {
    let never_abort = AtomicBool::new(false);
    run_with_abort(command, cancel, &never_abort, tick)
}

pub(super) fn run_with_abort(
    command: &mut Command,
    cancel: &AtomicBool,
    abort: &AtomicBool,
    mut tick: impl FnMut(u64),
) -> Result<(), String> {
    check_canceled(cancel)?;
    if abort.load(Ordering::Relaxed) {
        return Err("Aborted due to another worker error.".into());
    }
    let mut stderr = tempfile::tempfile().map_err(io_error)?;
    command.stderr(Stdio::from(stderr.try_clone().map_err(io_error)?));
    let program = command.get_program().to_string_lossy().into_owned();
    let mut child = command.spawn().map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            format!("Could not find {program}. Install FFmpeg and make sure it is on PATH.")
        } else {
            format!("Could not start {program}: {error}")
        }
    })?;
    let elapsed = AtomicU64::new(0);
    let status = thread::scope(|scope| {
        if let Some(stdout) = child.stdout.take() {
            let elapsed = &elapsed;
            scope.spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Some(value) = line.strip_prefix("out_time_us=") {
                        if let Ok(value) = value.parse::<u64>() {
                            elapsed.store(value, Ordering::Relaxed);
                        }
                    }
                }
            });
        }

        let result = loop {
            if let Err(error) = check_canceled(cancel) {
                break Err(error);
            }
            if abort.load(Ordering::Relaxed) {
                break Err("Aborted due to another worker error.".into());
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => {
                    tick(elapsed.load(Ordering::Relaxed));
                    thread::sleep(Duration::from_millis(50));
                }
                Err(error) => break Err(format!("Could not wait for {program}: {error}")),
            }
        };
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    })?;
    check_canceled(cancel)?;
    if status.success() {
        return Ok(());
    }

    let message = read_error_tail(&mut stderr);
    if message.is_empty() {
        Err(format!("{program} exited with {status}."))
    } else {
        Err(format!("{program}: {message}"))
    }
}

pub(super) fn read_error_tail(file: &mut File) -> String {
    const MAX_BYTES: u64 = 8_192;
    let length = file.metadata().map_or(0, |metadata| metadata.len());
    let mut bytes = Vec::new();
    if file
        .seek(SeekFrom::Start(length.saturating_sub(MAX_BYTES)))
        .is_ok()
    {
        let _ = file.read_to_end(&mut bytes);
    }
    String::from_utf8_lossy(&bytes).trim().to_owned()
}

fn io_error(error: io::Error) -> String {
    format!("Could not open temporary process output: {error}")
}
