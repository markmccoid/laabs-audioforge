use super::{absolute_path, process, workspace_error};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use tempfile::NamedTempFile;

const BUFFER_SIZE: usize = 64 * 1024;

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
        if !seen.insert(source.clone()) {
            continue;
        }
        let metadata = fs::symlink_metadata(&source).map_err(|error| copy_error(&source, error))?;
        if !metadata.is_file() {
            return Err(format!("'{}' is not a companion file.", source.display()));
        }
        let target = destination.join(source.file_name().ok_or("Choose a companion file.")?);
        if source == target {
            continue;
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
    let mut buffer = [0; BUFFER_SIZE];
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
            if let Some(destination) = publish_file(&destination, staged, cancel)? {
                saved.push(destination);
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

fn publish_file(
    destination: &Path,
    mut staged: NamedTempFile,
    cancel: &AtomicBool,
) -> Result<Option<PathBuf>, String> {
    let mut candidate = destination.to_owned();
    let mut number = 1;
    loop {
        process::check_canceled(cancel)?;
        match fs::symlink_metadata(&candidate) {
            Ok(existing) => {
                if existing.is_file()
                    && same_contents(staged.as_file_mut(), &candidate, existing.len(), cancel)?
                {
                    return Ok(None);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                match staged.persist_noclobber(&candidate) {
                    Ok(_) => return Ok(Some(candidate)),
                    Err(failure) if failure.error.kind() == io::ErrorKind::AlreadyExists => {
                        // Compare the file that appeared after the destination check.
                        staged = failure.file;
                        continue;
                    }
                    Err(failure) => return Err(copy_error(&candidate, failure.error)),
                }
            }
            Err(error) => return Err(copy_error(&candidate, error)),
        }

        number += 1;
        candidate = numbered_destination(destination, number);
    }
}

fn numbered_destination(destination: &Path, number: usize) -> PathBuf {
    let mut name = destination.file_stem().unwrap_or_default().to_os_string();
    let mut ending = format!(" ({number})");
    if let Some(extension) = destination.extension().and_then(|value| value.to_str()) {
        ending.push('.');
        ending.push_str(extension);
    }

    // Leave room for the suffix on filesystems with a 255-byte filename limit.
    const MAX_FILENAME_BYTES: usize = 255;
    let budget = MAX_FILENAME_BYTES.saturating_sub(ending.len());
    if name.len() > budget {
        let text = name.to_string_lossy();
        let mut end = budget.min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        name = text[..end].into();
    }
    name.push(ending);
    destination.with_file_name(name)
}

fn same_contents(
    staged: &mut File,
    candidate: &Path,
    existing_size: u64,
    cancel: &AtomicBool,
) -> Result<bool, String> {
    if existing_size != staged.metadata().map_err(workspace_error)?.len() {
        return Ok(false);
    }
    let Ok(mut existing) = File::open(candidate) else {
        return Ok(false);
    };
    staged.rewind().map_err(workspace_error)?;

    let mut source_bytes = [0; BUFFER_SIZE];
    let mut target_bytes = [0; BUFFER_SIZE];
    loop {
        process::check_canceled(cancel)?;
        let count = staged.read(&mut source_bytes).map_err(workspace_error)?;
        if count == 0 {
            return Ok(matches!(existing.read(&mut target_bytes[..1]), Ok(0)));
        }
        if existing.read_exact(&mut target_bytes[..count]).is_err()
            || source_bytes[..count] != target_bytes[..count]
        {
            return Ok(false);
        }
    }
}

fn copy_error(path: &Path, error: io::Error) -> String {
    format!(
        "Could not copy the companion file '{}': {error}",
        path.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(root: &Path, relative: &str, contents: &[u8]) -> String {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, contents).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn preserves_different_companions_and_skips_matching_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let output = root.join("output");
        fs::create_dir(&output).unwrap();
        let existing = vec![1; BUFFER_SIZE + 1];
        let second = vec![2; BUFFER_SIZE + 1];
        let mut third = second.clone();
        third[BUFFER_SIZE] = 3;
        let files = [
            input(root, "Disc 1/Guide.pdf", &second),
            input(root, "Disc 2/Guide.pdf", &third),
            input(root, "Disc 3/Guide.pdf", &second),
            input(root, "Disc 4/Guide.pdf", &existing),
        ];
        fs::write(output.join("Guide.pdf"), &existing).unwrap();
        let cancel = AtomicBool::new(false);
        let files = stage(plan(&files, &output).unwrap(), root, &cancel).unwrap();
        publish(files, &cancel, || Ok(())).unwrap();

        assert_eq!(fs::read(output.join("Guide.pdf")).unwrap(), existing);
        assert_eq!(fs::read(output.join("Guide (2).pdf")).unwrap(), second);
        assert_eq!(fs::read(output.join("Guide (3).pdf")).unwrap(), third);
        assert_eq!(fs::read_dir(&output).unwrap().count(), 3);
    }

    #[test]
    fn rolls_back_numbered_companions_when_audio_cannot_be_saved() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let output = root.join("output");
        let files = [input(root, "Guide.pdf", b"new guide")];
        let cancel = AtomicBool::new(false);
        let files = stage(plan(&files, &output).unwrap(), root, &cancel).unwrap();
        fs::create_dir(&output).unwrap();
        fs::write(output.join("Guide.pdf"), b"existing guide").unwrap();
        fs::create_dir(output.join("Guide (2).pdf")).unwrap();

        let numbered = output.join("Guide (3).pdf");
        let error = publish(files, &cancel, || {
            assert_eq!(fs::read(&numbered).unwrap(), b"new guide");
            Err("Audio output appeared during conversion.".into())
        })
        .unwrap_err();

        assert_eq!(error, "Audio output appeared during conversion.");
        assert_eq!(
            fs::read(output.join("Guide.pdf")).unwrap(),
            b"existing guide"
        );
        assert!(output.join("Guide (2).pdf").is_dir());
        assert!(!numbered.exists());
    }

    #[test]
    fn fits_suffixes_into_long_filenames() {
        let original = format!("{}a.pdf", "é".repeat(125));
        let path = numbered_destination(Path::new(&original), 2);
        let name = path.file_name().unwrap().to_str().unwrap();
        assert!(name.len() <= 255);
        assert!(name.ends_with(" (2).pdf"));
    }
}
