use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::{
    cmp::{Ordering, Reverse},
    collections::BTreeMap,
    fs::{self, File, ReadDir},
    io::{self, BufReader, BufWriter, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};
use tempfile::{Builder, NamedTempFile};

#[derive(Debug, Serialize)]
pub struct ScannedBook {
    source: String,
    title: String,
    folder: String,
    files: Vec<String>,
    chapter: &'static str,
}

#[tauri::command]
pub async fn scan_library(
    root: String,
    flat: String,
    nested: String,
) -> Result<Vec<ScannedBook>, String> {
    run_blocking(move || scan(Path::new(&root), &flat, &nested)).await
}

pub fn collect_book_files(root: String) -> Result<Vec<String>, String> {
    let root = scan_root(Path::new(&root))?;
    let mut files = walk_audio(&root)?;
    sort_paths(&mut files);
    Ok(files.iter().map(|path| path_text(path)).collect())
}

fn scan(root: &Path, flat: &str, nested: &str) -> Result<Vec<ScannedBook>, String> {
    let root = scan_root(root)?;
    let mut books = Vec::new();

    for entry in read_folder(&root)?.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_file() && is_audio(&path) {
            books.push(file_book(path));
        } else if kind.is_dir() {
            if let Ok(files) = walk_audio(&path) {
                group_folder(path, files, flat, nested, &mut books);
            }
        }
    }

    books.sort_unstable_by(|(left, _), (right, _)| compare_paths(left, right));
    Ok(books.into_iter().map(|(_, book)| book).collect())
}

fn scan_root(path: &Path) -> Result<PathBuf, String> {
    if path.as_os_str().is_empty() {
        return Err("Choose a source folder.".into());
    }

    let absolute = std::path::absolute(path).map_err(|error| error.to_string())?;
    let info = fs::symlink_metadata(&absolute)
        .map_err(|error| format!("Could not open {}: {error}", absolute.display()))?;
    if !info.is_dir() || info.file_type().is_symlink() {
        return Err(format!("{} is not a source folder.", absolute.display()));
    }
    Ok(absolute)
}

fn read_folder(folder: &Path) -> Result<ReadDir, String> {
    fs::read_dir(folder).map_err(|error| format!("Could not read {}: {error}", folder.display()))
}

fn walk_audio(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut pending = vec![root.to_owned()];
    let mut files = Vec::new();
    while let Some(folder) = pending.pop() {
        let entries = match read_folder(&folder) {
            Ok(entries) => entries,
            Err(error) if folder == root => return Err(error),
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                pending.push(path);
            } else if kind.is_file() && is_audio(&path) {
                files.push(path);
            }
        }
    }
    Ok(files)
}

fn is_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            [
                "mp3", "m4b", "m4a", "wav", "flac", "aac", "ape", "ogg", "mp4",
            ]
            .iter()
            .any(|supported| extension.eq_ignore_ascii_case(supported))
        })
}

fn group_folder(
    folder: PathBuf,
    files: Vec<PathBuf>,
    flat: &str,
    nested: &str,
    books: &mut Vec<(PathBuf, ScannedBook)>,
) {
    if files.is_empty() {
        return;
    }

    let mut loose = Vec::new();
    let mut subfolders: BTreeMap<PathBuf, Vec<PathBuf>> = BTreeMap::new();
    for file in files {
        if file.parent() == Some(folder.as_path()) {
            loose.push(file);
        } else if let Some(first) = file
            .strip_prefix(&folder)
            .ok()
            .and_then(|relative| relative.components().next())
        {
            subfolders
                .entry(folder.join(first.as_os_str()))
                .or_default()
                .push(file);
        }
    }

    let merge = if subfolders.is_empty() {
        flat != "One book per file"
    } else {
        match nested {
            "Combine as discs" => true,
            "Separate books" => false,
            _ => looks_like_discs(&subfolders, !loose.is_empty()),
        }
    };

    if merge {
        loose.extend(subfolders.into_values().flatten());
        books.push(folder_book(folder, loose));
    } else {
        books.extend(loose.into_iter().map(file_book));
        books.extend(
            subfolders
                .into_iter()
                .map(|(child, files)| folder_book(child, files)),
        );
    }
}

fn looks_like_discs(subfolders: &BTreeMap<PathBuf, Vec<PathBuf>>, has_loose_files: bool) -> bool {
    if subfolders.iter().any(|(folder, files)| {
        files
            .iter()
            .any(|file| file.parent() != Some(folder.as_path()))
    }) {
        return false;
    }

    let names: Vec<_> = subfolders
        .keys()
        .filter_map(|path| path.file_name())
        .map(|name| name.to_string_lossy().to_lowercase())
        .collect();
    let disc_names = names.iter().filter(|name| is_disc_name(name)).count();
    if disc_names == names.len() {
        return true;
    }

    if let Some(stem) = names.first().and_then(|name| numbered_stem(name)) {
        if names.len() > 1
            && !stem.is_empty()
            && names.iter().all(|name| numbered_stem(name) == Some(stem))
        {
            return true;
        }
    }

    let all_single_book_files = subfolders.values().all(|files| {
        files.len() == 1 && (extension_is(&files[0], "m4b") || extension_is(&files[0], "m4a"))
    });
    !all_single_book_files && !has_loose_files && disc_names * 2 >= names.len()
}

fn numbered_stem(name: &str) -> Option<&str> {
    let trimmed = name.trim();
    let stem = trimmed.trim_end_matches(|character: char| character.is_ascii_digit());
    (stem.len() < trimmed.len()).then(|| {
        stem.trim_end_matches(|character: char| {
            character.is_whitespace() || matches!(character, '.' | '-' | '_')
        })
    })
}

fn is_disc_name(name: &str) -> bool {
    numbered_stem(name).is_some_and(|stem| {
        matches!(
            stem,
            "" | "disc" | "disk" | "cd" | "part" | "pt" | "chapter"
        )
    })
}

fn extension_is(path: &Path, extension: &str) -> bool {
    path.extension()
        .is_some_and(|value| value.eq_ignore_ascii_case(extension))
}

fn file_book(file: PathBuf) -> (PathBuf, ScannedBook) {
    let title = file
        .file_stem()
        .unwrap_or(file.as_os_str())
        .to_string_lossy();
    let folder = file.parent().unwrap_or(&file);
    let mut book = make_book(title.into_owned(), folder, vec![file.clone()]);
    book.source = path_text(&file);
    (file, book)
}

fn folder_book(folder: PathBuf, files: Vec<PathBuf>) -> (PathBuf, ScannedBook) {
    let title = folder
        .file_name()
        .unwrap_or(folder.as_os_str())
        .to_string_lossy()
        .into_owned();
    let book = make_book(title, &folder, files);
    (folder, book)
}

fn make_book(title: String, folder: &Path, mut files: Vec<PathBuf>) -> ScannedBook {
    let chapter = if files.len() == 1 && extension_is(&files[0], "m4b") {
        "Embedded"
    } else if files.iter().any(|file| file.parent() != Some(folder)) {
        "Disc folders"
    } else {
        "One per file"
    };

    sort_paths(&mut files);
    ScannedBook {
        title,
        source: path_text(folder),
        folder: path_text(folder),
        files: files.iter().map(|path| path_text(path)).collect(),
        chapter,
    }
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn sort_paths(paths: &mut [PathBuf]) {
    paths.sort_unstable_by(|left, right| compare_paths(left, right));
}

fn compare_paths(left: &Path, right: &Path) -> Ordering {
    let left_key = left.to_string_lossy().to_lowercase();
    let right_key = right.to_string_lossy().to_lowercase();
    natural_order(left_key.as_bytes(), right_key.as_bytes()).then_with(|| left.cmp(right))
}

fn natural_order(mut left: &[u8], mut right: &[u8]) -> Ordering {
    while let (Some(&first_left), Some(&first_right)) = (left.first(), right.first()) {
        if first_left.is_ascii_digit() && first_right.is_ascii_digit() {
            let (left_number, left_remaining) = number_prefix(left);
            let (right_number, right_remaining) = number_prefix(right);
            let order = left_number
                .len()
                .cmp(&right_number.len())
                .then_with(|| left_number.cmp(right_number));
            if order != Ordering::Equal {
                return order;
            }
            (left, right) = (left_remaining, right_remaining);
        } else {
            let order = first_left.cmp(&first_right);
            if order != Ordering::Equal {
                return order;
            }
            (left, right) = (&left[1..], &right[1..]);
        }
    }
    left.len().cmp(&right.len())
}

fn number_prefix(bytes: &[u8]) -> (&[u8], &[u8]) {
    let end = bytes
        .iter()
        .position(|byte| !byte.is_ascii_digit())
        .unwrap_or(bytes.len());
    let significant = bytes[..end]
        .iter()
        .position(|&byte| byte != b'0')
        .unwrap_or(end);
    (&bytes[significant..end], &bytes[end..])
}

// A card is the commit record for its immutable snapshot. Listing reads only
// the small card files, and replacing a card commits the snapshot in one step.
#[derive(Deserialize, Serialize)]
struct ProjectCard {
    card: Value,
    snapshot: String,
}

struct LibraryStore(PathBuf);

static STORAGE_LOCK: Mutex<()> = Mutex::new(());

#[tauri::command]
pub async fn save_project(
    app: AppHandle,
    id: String,
    card: Value,
    project: Value,
) -> Result<(), String> {
    run_storage(app, move |store| store.save_project(&id, card, project)).await
}

#[tauri::command]
pub async fn list_projects(app: AppHandle) -> Result<Vec<Value>, String> {
    run_storage(app, |store| store.list_projects()).await
}

#[tauri::command]
pub async fn load_project(app: AppHandle, id: String) -> Result<Value, String> {
    run_storage(app, move |store| store.load_project(&id)).await
}

#[tauri::command]
pub async fn delete_project(app: AppHandle, id: String) -> Result<(), String> {
    run_storage(app, move |store| store.delete_project(&id)).await
}

#[tauri::command]
pub async fn load_preferences(app: AppHandle) -> Result<Value, String> {
    run_storage(app, |store| {
        Ok(read_json(&store.0.join("preferences.json"))?.unwrap_or(Value::Null))
    })
    .await
}

#[tauri::command]
pub async fn save_preferences(app: AppHandle, preferences: Value) -> Result<(), String> {
    run_storage(app, move |store| {
        write_json(&store.0.join("preferences.json"), &preferences)
    })
    .await
}

async fn run_storage<T, F>(app: AppHandle, task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(LibraryStore) -> Result<T, String> + Send + 'static,
{
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("library");
    run_blocking(move || {
        let _guard = STORAGE_LOCK
            .lock()
            .map_err(|_| "The saved library store is unavailable.".to_owned())?;
        task(LibraryStore(directory))
    })
    .await
}

async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| error.to_string())?
}

impl LibraryStore {
    fn card_path(&self, id: &str) -> Result<PathBuf, String> {
        if id.is_empty()
            || id.len() > 96
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err("Invalid project ID.".into());
        }

        // Encoding keeps distinct IDs distinct on case-insensitive filesystems.
        let mut filename = String::from("card-");
        for byte in id.bytes() {
            use std::fmt::Write as _;
            write!(filename, "{byte:02x}").map_err(|error| error.to_string())?;
        }
        filename.push_str(".json");
        Ok(self.0.join("cards").join(filename))
    }

    fn snapshot_path(&self, filename: &str) -> Result<PathBuf, String> {
        let valid_name = filename
            .strip_prefix("project-")
            .and_then(|suffix| suffix.strip_suffix(".json"))
            .is_some_and(|name| {
                !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric())
            });
        if !valid_name {
            return Err("Invalid saved project snapshot.".into());
        }
        Ok(self.0.join("snapshots").join(filename))
    }

    fn save_project(&self, id: &str, card: Value, project: Value) -> Result<(), String> {
        let card_path = self.card_path(id)?;
        let previous: Option<ProjectCard> = read_json(&card_path)?;
        let snapshots = self.0.join("snapshots");
        fs::create_dir_all(&snapshots).map_err(|error| describe_io(&snapshots, error))?;

        let mut temp = Builder::new()
            .prefix("project-")
            .suffix(".json")
            .tempfile_in(&snapshots)
            .map_err(|error| describe_io(&snapshots, error))?;
        flush_json(temp.as_file_mut(), &project)?;
        let snapshot = temp
            .path()
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| "Could not name the saved project snapshot.".to_owned())?
            .to_owned();
        let (_, snapshot_path) = temp
            .keep()
            .map_err(|error| describe_io(&snapshots, error.error))?;

        if let Err(error) = write_json(&card_path, &ProjectCard { card, snapshot }) {
            let _ = fs::remove_file(snapshot_path);
            return Err(error);
        }
        if let Some(previous) = previous {
            self.remove_snapshot(&previous);
        }
        Ok(())
    }

    fn list_projects(&self) -> Result<Vec<Value>, String> {
        let cards_path = self.0.join("cards");
        let entries = match fs::read_dir(&cards_path) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(describe_io(&cards_path, error)),
        };
        let mut cards = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| describe_io(&cards_path, error))?;
            if !entry.file_type().is_ok_and(|kind| kind.is_file())
                || !entry.file_name().to_string_lossy().starts_with("card-")
                || !extension_is(&entry.path(), "json")
            {
                continue;
            }
            if let Some(project) = read_json::<ProjectCard>(&entry.path())? {
                cards.push(project.card);
            }
        }

        cards.sort_by_key(|card| Reverse(card.get("time").and_then(Value::as_u64).unwrap_or(0)));
        Ok(cards)
    }

    fn load_project(&self, id: &str) -> Result<Value, String> {
        let path = self.card_path(id)?;
        let entry: ProjectCard =
            read_json(&path)?.ok_or_else(|| "This saved project could not be found.".to_owned())?;
        read_json(&self.snapshot_path(&entry.snapshot)?)?
            .ok_or_else(|| "This saved project snapshot could not be found.".to_owned())
    }

    fn delete_project(&self, id: &str) -> Result<(), String> {
        let path = self.card_path(id)?;
        if let Some(entry) = read_json::<ProjectCard>(&path)? {
            match fs::remove_file(&path) {
                Ok(()) => self.remove_snapshot(&entry),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(describe_io(&path, error)),
            }
        }
        Ok(())
    }

    fn remove_snapshot(&self, entry: &ProjectCard) {
        if let Ok(path) = self.snapshot_path(&entry.snapshot) {
            let _ = fs::remove_file(path);
        }
    }
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match File::open(path) {
        Ok(file) => serde_json::from_reader(BufReader::new(file))
            .map(Some)
            .map_err(|error| format!("Could not read {}: {error}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(describe_io(path, error)),
    }
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let directory = path
        .parent()
        .ok_or_else(|| "Could not find the app data folder.".to_owned())?;
    fs::create_dir_all(directory).map_err(|error| describe_io(directory, error))?;
    let mut temp =
        NamedTempFile::new_in(directory).map_err(|error| describe_io(directory, error))?;
    flush_json(temp.as_file_mut(), value)?;
    temp.persist(path)
        .map_err(|error| describe_io(path, error.error))?;
    Ok(())
}

fn flush_json(file: &mut File, value: &impl Serialize) -> Result<(), String> {
    {
        let mut writer = BufWriter::new(&mut *file);
        serde_json::to_writer(&mut writer, value).map_err(|error| error.to_string())?;
        writer.flush().map_err(|error| error.to_string())?;
    }
    file.sync_all().map_err(|error| error.to_string())
}

fn describe_io(path: &Path, error: io::Error) -> String {
    format!("Could not access {}: {error}", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn touch(root: &Path, relative: &str) {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        File::create(path).unwrap();
    }

    #[test]
    fn detects_discs_and_collections_with_natural_file_order() {
        let temp = tempfile::tempdir().unwrap();
        for path in [
            "Loose.m4b",
            "Book 10/Track 1.mp3",
            "Book 2/CD 10/Track 1.mp3",
            "Book 2/CD 2/Track 10.mp3",
            "Book 2/CD 2/Track 2.MP3",
            "Book 2/cover.png",
            "Collection/Book 3/ch1.mp3",
            "Collection/Book 4/Disc 1/ch1.mp3",
            "Collection/Bonus.flac",
        ] {
            touch(temp.path(), path);
        }

        let books = scan(
            temp.path(),
            "One book per folder",
            "Detect discs and collections",
        )
        .unwrap();
        let titles: Vec<_> = books.iter().map(|book| book.title.as_str()).collect();
        assert_eq!(
            titles,
            ["Book 2", "Book 10", "Bonus", "Book 3", "Book 4", "Loose"]
        );
        assert_eq!(books[0].chapter, "Disc folders");
        assert_eq!(
            books[0].files.iter().map(Path::new).collect::<Vec<_>>(),
            [
                temp.path().join("Book 2/CD 2/Track 2.MP3"),
                temp.path().join("Book 2/CD 2/Track 10.mp3"),
                temp.path().join("Book 2/CD 10/Track 1.mp3"),
            ]
        );
        assert_eq!(books[1].chapter, "One per file");
        assert_eq!(books[4].chapter, "Disc folders");
        assert_eq!(books[5].chapter, "Embedded");
        assert_eq!(books[5].folder, path_text(temp.path()));
    }

    #[test]
    fn grouping_preferences_apply_to_flat_and_nested_folders_independently() {
        let temp = tempfile::tempdir().unwrap();
        for path in [
            "Flat/Track 1.mp3",
            "Flat/Track 2.mp3",
            "Nested/First Book/ch1.mp3",
            "Nested/Second Book/ch1.mp3",
        ] {
            touch(temp.path(), path);
        }

        let combined = scan(temp.path(), "One book per file", "Combine as discs").unwrap();
        let split = scan(temp.path(), "One book per folder", "Separate books").unwrap();
        assert_eq!(
            combined
                .iter()
                .map(|book| book.title.as_str())
                .collect::<Vec<_>>(),
            ["Track 1", "Track 2", "Nested"]
        );
        assert_eq!(
            split
                .iter()
                .map(|book| book.title.as_str())
                .collect::<Vec<_>>(),
            ["Flat", "First Book", "Second Book"]
        );
    }

    #[test]
    fn scans_configured_sample_library() {
        let Some(root) = std::env::var_os("AUDIOFORGE_SAMPLE_DIR") else {
            return;
        };
        let books = scan(
            Path::new(&root),
            "One book per folder",
            "Detect discs and collections",
        )
        .unwrap();
        let files = books.iter().map(|book| book.files.len()).sum::<usize>();
        println!(
            "Scanned {} books across {} audio files.",
            books.len(),
            files
        );
        assert!(!books.is_empty());
        assert!(files > 0);
        assert!(books.iter().all(|book| {
            Path::new(&book.folder).is_absolute()
                && book.files.iter().all(|file| Path::new(file).is_absolute())
        }));
    }

    #[test]
    fn projects_keep_small_cards_separate_and_commit_updates() {
        let temp = tempfile::tempdir().unwrap();
        let store = LibraryStore(temp.path().join("library"));
        assert!(store.list_projects().unwrap().is_empty());

        let first = json!({"id": "book", "time": 1});
        let second = json!({"id": "BOOK", "time": 2});
        let data = json!({"books": ["a", "b"]});
        let replacement = json!({"books": ["c"]});
        store
            .save_project("book", first.clone(), data.clone())
            .unwrap();
        store
            .save_project("BOOK", second.clone(), data.clone())
            .unwrap();
        store
            .save_project("book", first.clone(), replacement.clone())
            .unwrap();
        assert_eq!(store.list_projects().unwrap(), vec![second, first.clone()]);
        assert_eq!(store.load_project("book").unwrap(), replacement);
        assert_eq!(store.load_project("BOOK").unwrap(), data);
        assert_eq!(fs::read_dir(store.0.join("snapshots")).unwrap().count(), 2);

        store.delete_project("BOOK").unwrap();
        store.delete_project("BOOK").unwrap();
        assert!(store.load_project("BOOK").is_err());
        assert_eq!(store.list_projects().unwrap(), vec![first]);
        assert_eq!(fs::read_dir(store.0.join("snapshots")).unwrap().count(), 1);
    }

    #[test]
    fn project_ids_and_snapshot_names_cannot_escape_the_store() {
        let store = LibraryStore(PathBuf::from("library"));
        for id in ["", "..", "../another", r"some\project", "C:drive"] {
            assert!(store.card_path(id).is_err());
        }
        for name in ["../file.json", "project-../file.json", "preferences.json"] {
            assert!(store.snapshot_path(name).is_err());
        }
    }
}
