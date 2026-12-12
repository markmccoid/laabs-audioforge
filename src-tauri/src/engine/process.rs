use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

pub(super) const CANCELED: &str = "Conversion canceled.";

pub(super) fn check_canceled(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err(CANCELED.into());
    }
    Ok(())
}

pub(super) fn command(program: &str) -> Command {
    let mut command = Command::new(program);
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
    mut tick: impl FnMut(u64),
) -> Result<(), String> {
    check_canceled(cancel)?;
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

    let message = error_tail(&mut stderr);
    if message.is_empty() {
        Err(format!("{program} exited with {status}."))
    } else {
        Err(format!("{program}: {message}"))
    }
}

fn error_tail(file: &mut File) -> String {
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
