use super::{absolute_path, process, workspace_error};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use tempfile::NamedTempFile;

pub(super) struct Companion {
    source: PathBuf,
    destination: PathBuf,
    bytes: u64,
}

pub(super) fn plan(paths: &[String], destination: &Path) -> Result<Vec<Companion>, String> {
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    for path in paths {
        let source = absolute_path(path)?;
        if !crate::library::is_companion(&source) {
            return Err(format!(
                "'{}' is not a supported companion file.",
                source.display()
            ));
        }
        let target = destination.join(source.file_name().ok_or("Choose a companion file.")?);
        if !seen.insert(target.clone()) {
            continue;
        }
        match fs::symlink_metadata(&target) {
            Ok(_) => continue,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(copy_error(&target, error)),
        }
        let metadata = fs::symlink_metadata(&source).map_err(|error| copy_error(&source, error))?;
        if !metadata.is_file() {
            return Err(format!("'{}' is not a companion file.", source.display()));
        }
        files.push(Companion {
            source,
            destination: target,
            bytes: metadata.len(),
        });
    }
    Ok(files)
}

pub(super) fn bytes(companions: &[Companion]) -> u64 {
    companions
        .iter()
        .fold(0, |total, companion| total.saturating_add(companion.bytes))
}

pub(super) fn stage(
    companions: Vec<Companion>,
    workspace: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<(PathBuf, NamedTempFile)>, String> {
    let mut files = Vec::with_capacity(companions.len());
    let mut buffer = [0; 64 * 1024];
    for companion in companions {
        process::check_canceled(cancel)?;
        let mut input =
            File::open(&companion.source).map_err(|error| copy_error(&companion.source, error))?;
        let mut staged = NamedTempFile::new_in(workspace).map_err(workspace_error)?;
        loop {
            process::check_canceled(cancel)?;
            let count = input
                .read(&mut buffer)
                .map_err(|error| copy_error(&companion.source, error))?;
            if count == 0 {
                break;
            }
            staged
                .write_all(&buffer[..count])
                .map_err(workspace_error)?;
        }
        files.push((companion.destination, staged));
    }
    Ok(files)
}

pub(super) fn publish(
    companions: Vec<(PathBuf, NamedTempFile)>,
    cancel: &AtomicBool,
    save_audio: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let mut saved = Vec::with_capacity(companions.len());
    let result = (|| {
        for (destination, staged) in companions {
            process::check_canceled(cancel)?;
            match staged.persist_noclobber(&destination) {
                Ok(_) => saved.push(destination),
                Err(failure) if failure.error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(failure) => return Err(copy_error(&destination, failure.error)),
            }
        }
        process::check_canceled(cancel)?;
        save_audio()
    })();
    if result.is_err() {
        for destination in saved {
            let _ = fs::remove_file(destination);
        }
    }
    result
}

fn copy_error(path: &Path, error: io::Error) -> String {
    format!(
        "Could not copy the companion file '{}': {error}",
        path.display()
    )
}
