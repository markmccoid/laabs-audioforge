use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tempfile::NamedTempFile;

const FOLDER_MARKER: &str = "laab.json";
const MAX_MARKER_BYTES: u64 = 1024 * 1024;
static MARKER_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversionMarker<'a> {
    version: u32,
    converted_at: String,
    output_path: &'a str,
    source_files: Vec<String>,
    #[serde(skip_serializing_if = "str::is_empty")]
    title: &'a str,
    #[serde(skip_serializing_if = "str::is_empty")]
    author: &'a str,
    format: &'a str,
}

/// The subset of a marker that proves it belongs to a specific source set. This mirrors the
/// library scanner's v1 validation so cleanup never treats arbitrary JSON as converter history.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExistingConversionMarker {
    version: u32,
    converted_at: String,
    output_path: String,
    source_files: Vec<String>,
}

/// Write a v1 `laab.json` (folder / multi-file book) or `<stem>.laab.json` (single loose file)
/// atomically beside the source audio. Best-effort: returns `Ok(path)` on success, or `Err`
/// if the source directory is read-only/unavailable (callers should log, not fail the job).
pub(crate) fn write_conversion_marker(
    inputs: &[PathBuf],
    source_folder: Option<&Path>,
    output_path: &Path,
    title: &str,
    author: &str,
    format: &str,
) -> Result<PathBuf, String> {
    let target = marker_write_path(inputs, source_folder)
        .ok_or_else(|| "Could not determine conversion marker path.".to_owned())?;
    let parent = target
        .parent()
        .ok_or_else(|| "Conversion marker has no parent directory.".to_owned())?;
    let source_files = source_file_names(inputs)?;
    let payload = ConversionMarker {
        version: 1,
        converted_at: iso_utc_now(),
        output_path: &output_path.to_string_lossy(),
        source_files: source_files.clone(),
        title: title.trim(),
        author: author.trim(),
        format,
    };

    with_marker_lock(&target, || {
        ensure_marker_can_be_replaced(&target, &source_files)?;
        let mut temp = NamedTempFile::new_in(parent).map_err(|error| {
            format!(
                "Could not create temp marker in '{}': {error}",
                parent.display()
            )
        })?;
        {
            let mut writer = BufWriter::new(temp.as_file_mut());
            serde_json::to_writer_pretty(&mut writer, &payload)
                .map_err(|error| format!("Could not serialize conversion marker: {error}"))?;
            writer
                .flush()
                .map_err(|error| format!("Could not flush conversion marker: {error}"))?;
        }
        let _ = temp.as_file().sync_all();
        temp.persist(&target).map_err(|error| {
            format!(
                "Could not save conversion marker '{}': {}",
                target.display(),
                error.error
            )
        })?;
        Ok(())
    })?;
    Ok(target)
}

/// Remove v1 conversion marker files associated with the complete source-file list.
/// Unrelated or malformed JSON is deliberately left in place.
pub fn clear_conversion_marker(files: &[String], folder: Option<&Path>) -> Result<usize, String> {
    let inputs: Option<Vec<PathBuf>> = files
        .iter()
        .map(|file| {
            let path = std::path::absolute(file).ok()?;
            (!path
                .components()
                .any(|part| part == std::path::Component::ParentDir))
            .then_some(path)
        })
        .collect();
    let Some(inputs) = inputs.filter(|inputs| !inputs.is_empty()) else {
        return Ok(0);
    };
    let source_files = source_file_names(&inputs)?;
    let mut candidates = Vec::new();
    let folder = folder
        .and_then(|folder| std::path::absolute(folder).ok())
        .filter(|folder| {
            fs::symlink_metadata(folder)
                .is_ok_and(|info| info.is_dir() && !info.file_type().is_symlink())
                && inputs.iter().all(|input| input.starts_with(folder))
        });
    if let Some(folder) = folder.as_deref() {
        candidates.push(folder.join(FOLDER_MARKER));
    }
    if let Some(common) = common_parent(&inputs) {
        if folder.as_deref() != Some(common.as_path()) {
            candidates.push(common.join(FOLDER_MARKER));
        }
    }
    if let [single] = inputs.as_slice() {
        candidates.push(file_marker_path(single));
    }

    let mut removed = 0usize;
    for candidate in candidates {
        if matches!(fs::symlink_metadata(&candidate), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        {
            continue;
        }
        let was_removed = with_marker_lock(&candidate, || {
            if !marker_matches_sources(&candidate, &source_files) {
                return Ok(false);
            }
            match fs::remove_file(&candidate) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(format!(
                    "Could not remove conversion marker '{}': {error}",
                    candidate.display()
                )),
            }
        })?;
        if was_removed {
            removed += 1;
        }
    }
    Ok(removed)
}

fn source_file_names(inputs: &[PathBuf]) -> Result<Vec<String>, String> {
    inputs
        .iter()
        .map(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .map(str::to_owned)
                .ok_or_else(|| {
                    format!(
                        "Source path '{}' has no valid UTF-8 filename.",
                        path.display()
                    )
                })
        })
        .collect()
}

fn ensure_marker_can_be_replaced(target: &Path, source_files: &[String]) -> Result<(), String> {
    match fs::symlink_metadata(target) {
        Ok(metadata)
            if metadata.file_type().is_file()
                && !metadata.file_type().is_symlink()
                && marker_matches_sources(target, source_files) =>
        {
            Ok(())
        }
        Ok(_) => Err(format!(
            "Refusing to overwrite unrelated conversion marker '{}'.",
            target.display()
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Could not inspect conversion marker '{}': {error}",
            target.display()
        )),
    }
}

fn marker_matches_sources(path: &Path, source_files: &[String]) -> bool {
    if !fs::symlink_metadata(path)
        .is_ok_and(|info| info.file_type().is_file() && !info.file_type().is_symlink())
    {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut contents = Vec::new();
    if Read::by_ref(&mut file)
        .take(MAX_MARKER_BYTES + 1)
        .read_to_end(&mut contents)
        .is_err()
        || contents.len() as u64 > MAX_MARKER_BYTES
    {
        return false;
    }
    let Ok(mut marker) = serde_json::from_slice::<ExistingConversionMarker>(&contents) else {
        return false;
    };
    if marker.version != 1
        || marker.converted_at.trim().is_empty()
        || marker.output_path.trim().is_empty()
    {
        return false;
    }
    let mut expected = source_files.to_vec();
    marker.source_files.sort_unstable();
    expected.sort_unstable();
    marker.source_files == expected
}

fn with_marker_lock<T>(
    path: &Path,
    action: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let key = marker_lock_key(path);
    let lock = {
        let locks = MARKER_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
        let mut locks = locks.lock().map_err(|error| error.to_string())?;
        Arc::clone(locks.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
    };
    let _guard = lock.lock().map_err(|error| error.to_string())?;
    action()
}

fn marker_lock_key(path: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_owned()
    }
}

pub(crate) fn marker_write_path(
    inputs: &[PathBuf],
    source_folder: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(folder) = source_folder {
        if folder.is_dir() {
            return Some(folder.join(FOLDER_MARKER));
        }
    }
    if let [single] = inputs {
        return Some(file_marker_path(single));
    }
    common_parent(inputs).map(|parent| parent.join(FOLDER_MARKER))
}

fn file_marker_path(audio_file: &Path) -> PathBuf {
    let stem = audio_file
        .file_stem()
        .unwrap_or(audio_file.as_os_str())
        .to_string_lossy();
    audio_file.with_file_name(format!("{stem}.laab.json"))
}

fn common_parent(files: &[PathBuf]) -> Option<PathBuf> {
    files
        .first()?
        .parent()?
        .ancestors()
        .find(|folder| files.iter().all(|file| file.starts_with(folder)))
        .map(Path::to_path_buf)
}

/// Format current UTC wall-clock time as `YYYY-MM-DDTHH:MM:SS.mmmZ` (Howard Hinnant's civil-from-days).
fn iso_utc_now() -> String {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = duration.as_secs();
    let millis = duration.subsec_millis();

    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;
    use std::thread;

    #[test]
    fn writes_and_clears_folder_and_file_markers_readable_by_library_scanner() {
        let temp = tempfile::tempdir().unwrap();
        let book_dir = temp.path().join("My Book");
        fs::create_dir(&book_dir).unwrap();
        let file = book_dir.join("Track 1.mp3");
        fs::write(&file, b"audio").unwrap();
        let output = temp.path().join("Out.m4b");

        let written = write_conversion_marker(
            &[file.clone()],
            Some(&book_dir),
            &output,
            "My Book",
            "Author",
            "m4b",
        )
        .unwrap();
        assert_eq!(written, book_dir.join("laab.json"));

        let extras =
            crate::library::folder_book_extras(&[file.to_string_lossy().into_owned()], &book_dir);
        assert!(extras.history.is_some());

        let removed =
            clear_conversion_marker(&[file.to_string_lossy().into_owned()], Some(&book_dir))
                .unwrap();
        assert_eq!(removed, 1);
        assert!(!written.exists());
    }

    #[test]
    fn does_not_replace_or_clear_unrelated_or_malformed_markers() {
        let temp = tempfile::tempdir().unwrap();
        let book_dir = temp.path().join("My Book");
        fs::create_dir(&book_dir).unwrap();
        let file = book_dir.join("Track 1.mp3");
        fs::write(&file, b"audio").unwrap();
        let marker = book_dir.join(FOLDER_MARKER);
        let unrelated = r#"{"version":1,"convertedAt":"2026-01-01T00:00:00.000Z","outputPath":"out.m4b","sourceFiles":["Other.mp3"]}"#;
        fs::write(&marker, unrelated).unwrap();

        assert!(write_conversion_marker(
            &[file.clone()],
            Some(&book_dir),
            &temp.path().join("Out.m4b"),
            "My Book",
            "Author",
            "m4b",
        )
        .is_err());
        assert_eq!(fs::read_to_string(&marker).unwrap(), unrelated);
        assert_eq!(
            clear_conversion_marker(&[file.to_string_lossy().into_owned()], Some(&book_dir))
                .unwrap(),
            0
        );
        assert_eq!(fs::read_to_string(&marker).unwrap(), unrelated);

        fs::write(&marker, "not converter JSON").unwrap();
        assert_eq!(
            clear_conversion_marker(&[file.to_string_lossy().into_owned()], Some(&book_dir))
                .unwrap(),
            0
        );
        assert_eq!(fs::read_to_string(&marker).unwrap(), "not converter JSON");
    }

    #[test]
    fn clearing_a_loose_file_preserves_parent_history_for_other_sources() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("Loose.m4b");
        fs::write(&file, b"audio").unwrap();
        let marker = temp.path().join(FOLDER_MARKER);
        let unrelated = r#"{"version":1,"convertedAt":"2026-01-01T00:00:00.000Z","outputPath":"out.m4b","sourceFiles":["Other.m4b"]}"#;
        fs::write(&marker, unrelated).unwrap();

        assert_eq!(
            clear_conversion_marker(&[file.to_string_lossy().into_owned()], None).unwrap(),
            0
        );
        assert_eq!(fs::read_to_string(&marker).unwrap(), unrelated);
    }

    #[test]
    fn conflicting_marker_writes_are_serialized() {
        let temp = tempfile::tempdir().unwrap();
        let book_dir = temp.path().join("My Book");
        fs::create_dir(&book_dir).unwrap();
        let first = book_dir.join("First.mp3");
        let second = book_dir.join("Second.mp3");
        fs::write(&first, b"audio").unwrap();
        fs::write(&second, b"audio").unwrap();
        let barrier = Arc::new(Barrier::new(2));

        let write = |file: PathBuf, title: &'static str| {
            let folder = book_dir.clone();
            let output = temp.path().join(format!("{title}.m4b"));
            let barrier = Arc::clone(&barrier);
            thread::spawn(move || {
                barrier.wait();
                write_conversion_marker(&[file], Some(&folder), &output, title, "Author", "m4b")
            })
        };
        let first_write = write(first.clone(), "First");
        let second_write = write(second.clone(), "Second");
        let first_result = first_write.join().unwrap();
        let second_result = second_write.join().unwrap();

        assert_eq!(
            first_result.is_ok() as usize + second_result.is_ok() as usize,
            1
        );
        let marker = book_dir.join(FOLDER_MARKER);
        assert!(
            marker_matches_sources(&marker, &["First.mp3".into()])
                || marker_matches_sources(&marker, &["Second.mp3".into()])
        );
    }
}
