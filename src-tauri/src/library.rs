use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::{
    cmp::{Ordering, Reverse},
    collections::{BTreeMap, HashMap},
    fs::{self, File, ReadDir},
    io::{self, BufReader, BufWriter, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};
use tempfile::{Builder, NamedTempFile};

mod extras;
use extras::ScanAssets;
pub use extras::{book_extras, folder_book_extras, is_companion, Extras};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FolderGrouping {
    kind: &'static str,
    #[serde(rename = "splitCount")]
    split_count: usize,
    overridden: bool,
}

#[derive(Debug, Serialize)]
pub struct ScannedBook {
    source: String,
    title: String,
    folder: String,
    #[serde(rename = "folderModifiedAt")]
    folder_modified_at: Option<u64>,
    files: Vec<String>,
    chapter: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    grouping: Option<FolderGrouping>,
    #[serde(rename = "parentFolder", skip_serializing_if = "Option::is_none")]
    parent_folder: Option<String>,
    #[serde(rename = "parentFolderName", skip_serializing_if = "Option::is_none")]
    parent_folder_name: Option<String>,
    #[serde(rename = "parentCount", skip_serializing_if = "Option::is_none")]
    parent_count: Option<usize>,
    #[serde(flatten)]
    extras: Extras,
}

#[tauri::command]
pub async fn scan_library(
    root: String,
    flat: String,
    nested: String,
    overrides: Option<HashMap<String, String>>,
) -> Result<Vec<ScannedBook>, String> {
    let overrides = normalize_overrides(overrides.unwrap_or_default());
    run_blocking(move || scan_with_overrides(Path::new(&root), &flat, &nested, &overrides)).await
}

#[tauri::command]
pub async fn regroup_folder(folder: String, mode: String) -> Result<Vec<ScannedBook>, String> {
    run_blocking(move || scan_single_folder(Path::new(&folder), &mode)).await
}

fn normalize_folder_key(path: &str) -> String {
    path.replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

fn normalize_overrides(raw: HashMap<String, String>) -> HashMap<String, String> {
    raw.into_iter()
        .filter(|(_, value)| value == "one" || value == "separate")
        .map(|(key, value)| (normalize_folder_key(&key), value))
        .collect()
}

// Backfill old saved libraries without enumerating any directory contents.
#[tauri::command]
pub async fn folder_modified_dates(folders: Vec<String>) -> Result<Vec<Option<u64>>, String> {
    run_blocking(move || {
        Ok(folders
            .iter()
            .map(|folder| folder_modified_at(Path::new(folder)))
            .collect())
    })
    .await
}

fn folder_modified_at(folder: &Path) -> Option<u64> {
    fs::metadata(folder)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

pub fn collect_book_files(root: String) -> Result<Vec<String>, String> {
    collect_file_names(&root, is_audio)
}

pub fn list_documents(root: String) -> Result<Vec<String>, String> {
    collect_file_names(&root, is_companion)
}

fn collect_file_names(root: &str, accepts: fn(&Path) -> bool) -> Result<Vec<String>, String> {
    let root = scan_root(Path::new(&root))?;
    let mut files = collect_paths(&root, accepts)?;
    sort_paths(&mut files);
    Ok(files.iter().map(|path| path_text(path)).collect())
}

fn collect_paths(root: &Path, accepts: fn(&Path) -> bool) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    walk_files(root, |path| {
        if accepts(&path) {
            files.push(path);
        }
    })?;
    Ok(files)
}

#[cfg(test)]
fn scan(root: &Path, flat: &str, nested: &str) -> Result<Vec<ScannedBook>, String> {
    scan_with_overrides(root, flat, nested, &HashMap::new())
}

fn scan_with_overrides(
    root: &Path,
    flat: &str,
    nested: &str,
    overrides: &HashMap<String, String>,
) -> Result<Vec<ScannedBook>, String> {
    let root = scan_root(root)?;
    let mut books = Vec::new();
    let mut assets = ScanAssets::default();

    for entry in read_folder(&root)?.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_file() {
            if is_audio(&path) {
                books.push(file_book(path));
            } else {
                assets.record(path);
            }
        } else if kind.is_dir() {
            let mut files = Vec::new();
            let result = walk_files(&path, |file| {
                if is_audio(&file) {
                    files.push(file);
                } else {
                    assets.record(file);
                }
            });
            if result.is_ok() {
                group_folder(path, files, flat, nested, overrides, &mut books);
            }
        }
    }

    finalize_scanned_books(books, assets)
}

fn scan_single_folder(folder: &Path, mode: &str) -> Result<Vec<ScannedBook>, String> {
    if mode != "one" && mode != "separate" {
        return Err("Folder grouping mode must be 'one' or 'separate'.".into());
    }
    let folder = scan_root(folder)?;
    let mut files = Vec::new();
    let mut assets = ScanAssets::default();
    walk_files(&folder, |file| {
        if is_audio(&file) {
            files.push(file);
        } else {
            assets.record(file);
        }
    })?;
    if files.is_empty() {
        return Err("No supported audio files were found in this folder.".into());
    }
    let mut overrides = HashMap::new();
    overrides.insert(normalize_folder_key(&path_text(&folder)), mode.to_owned());
    let mut books = Vec::new();
    group_folder(
        folder,
        files,
        "One book per folder",
        "Detect discs and collections",
        &overrides,
        &mut books,
    );
    finalize_scanned_books(books, assets)
}

fn finalize_scanned_books(
    mut books: Vec<(PathBuf, ScannedBook)>,
    assets: ScanAssets,
) -> Result<Vec<ScannedBook>, String> {
    assets.attach_to(&mut books);
    let mut modified_dates = BTreeMap::new();
    for (_, book) in &mut books {
        book.folder_modified_at = *modified_dates
            .entry(book.folder.clone())
            .or_insert_with(|| folder_modified_at(Path::new(&book.folder)));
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

fn walk_files(root: &Path, mut visit: impl FnMut(PathBuf)) -> Result<(), String> {
    let mut pending = vec![root.to_owned()];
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
            } else if kind.is_file() {
                visit(path);
            }
        }
    }
    Ok(())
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
    overrides: &HashMap<String, String>,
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

    let is_flat = subfolders.is_empty();
    let split_count = if is_flat {
        loose.len()
    } else {
        loose.len() + subfolders.len()
    };
    let folder_key = normalize_folder_key(&path_text(&folder));
    let override_mode = overrides.get(&folder_key).map(String::as_str);

    let merge = match override_mode {
        Some("one") => true,
        Some("separate") => false,
        _ => {
            if is_flat {
                flat != "One book per file"
            } else {
                match nested {
                    "Combine as discs" => true,
                    "Separate books" => false,
                    _ => looks_like_discs(&subfolders, !loose.is_empty()),
                }
            }
        }
    };

    if merge {
        loose.extend(subfolders.into_values().flatten());
        let (path, mut book) = folder_book(folder, loose);
        if split_count > 1 {
            book.grouping = Some(FolderGrouping {
                kind: if is_flat { "flat" } else { "discs" },
                split_count,
                overridden: override_mode.is_some(),
            });
        }
        books.push((path, book));
    } else {
        let parent_folder = path_text(&folder);
        let parent_folder_name = folder
            .file_name()
            .unwrap_or(folder.as_os_str())
            .to_string_lossy()
            .into_owned();
        let attach_parent = |mut entry: (PathBuf, ScannedBook)| {
            if split_count > 1 {
                entry.1.parent_folder = Some(parent_folder.clone());
                entry.1.parent_folder_name = Some(parent_folder_name.clone());
                entry.1.parent_count = Some(split_count);
            }
            entry
        };
        books.extend(loose.into_iter().map(file_book).map(&attach_parent));
        books.extend(
            subfolders
                .into_iter()
                .map(|(child, files)| folder_book(child, files))
                .map(&attach_parent),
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
        folder_modified_at: None,
        files: files.iter().map(|path| path_text(path)).collect(),
        chapter,
        grouping: None,
        parent_folder: None,
        parent_folder_name: None,
        parent_count: None,
        extras: Extras::default(),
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
pub async fn load_audiobookshelf_index(app: AppHandle, id: String) -> Result<Option<Value>, String> {
    run_storage(app, move |store| read_json(&store.audiobookshelf_path(&id)?)).await
}

#[tauri::command]
pub async fn save_audiobookshelf_index(
    app: AppHandle,
    id: String,
    index: Value,
) -> Result<(), String> {
    run_storage(app, move |store| {
        if !store.card_path(&id)?.is_file() {
            return Err("Save the library before saving its Audiobookshelf matches.".into());
        }
        write_json(&store.audiobookshelf_path(&id)?, &index)
    })
    .await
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

    fn audiobookshelf_path(&self, id: &str) -> Result<PathBuf, String> {
        let card = self.card_path(id)?;
        let filename = card.file_name().ok_or("Invalid project path.")?;
        Ok(self.0.join("audiobookshelf").join(filename))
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
        let _ = fs::remove_file(self.audiobookshelf_path(id)?);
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

    fn marker(root: &Path, relative: &str, sources: &[&str], converted_at: &str) {
        write_json(
            &root.join(relative),
            &json!({
                "version": 1,
                "convertedAt": converted_at,
                "outputPath": r"Z:\unavailable\Converted.m4b",
                "sourceFiles": sources,
                "title": "Converted title",
                "author": "Converted author",
                "format": "m4b"
            }),
        )
        .unwrap();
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
        for book in &books {
            assert!(book.folder_modified_at.is_some());
            assert_eq!(
                book.folder_modified_at,
                folder_modified_at(Path::new(&book.folder))
            );
            assert_eq!(
                serde_json::to_value(book).unwrap()["folderModifiedAt"],
                json!(book.folder_modified_at)
            );
        }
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
    fn attaches_matching_markers_and_companions_in_one_scan() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for path in [
            "Loose.m4b",
            "loose.PDF",
            "Other.m4b",
            "Supplement.epub",
            "Unassigned/Not adjacent.pdf",
            "Folder/Book.part.m4b",
            "Folder/Art.jpg",
            "Folder/Documents/Guide.azw3",
        ] {
            touch(root, path);
        }
        let first = "2026-12-06T00:00:00.000Z";
        let newest = "2026-12-07T00:00:00.000Z";
        marker(root, "laab.json", &["Loose.m4b"], first);
        marker(root, "Other.laab.json", &["Loose.m4b"], newest);
        marker(root, "Folder/laab.json", &["Book.part.m4b"], first);
        marker(
            root,
            "Folder/Book.part.laab.json",
            &["Book.part.m4b"],
            newest,
        );

        let books = scan(root, "One book per folder", "Separate books").unwrap();
        let serialized = serde_json::to_value(books).unwrap();
        assert_eq!(serialized[0]["title"], "Folder");
        let folder_companions = serialized[0]["companions"].as_array().unwrap();
        assert_eq!(folder_companions.len(), 1);
        assert_eq!(
            Path::new(folder_companions[0].as_str().unwrap()),
            root.join("Folder/Documents/Guide.azw3")
        );
        assert_eq!(
            serialized[0]["history"],
            json!({
                "convertedAt": newest,
                "outputPath": r"Z:\unavailable\Converted.m4b",
                "title": "Converted title",
                "author": "Converted author",
                "format": "m4b"
            })
        );
        assert_eq!(serialized[1]["title"], "Loose");
        let shared_companions = json!([
            path_text(&root.join("loose.PDF")),
            path_text(&root.join("Supplement.epub"))
        ]);
        assert_eq!(serialized[1]["companions"], shared_companions);
        assert_eq!(serialized[1]["history"]["convertedAt"], first);
        assert_eq!(serialized[2]["title"], "Other");
        assert_eq!(serialized[2]["companions"], shared_companions);
        assert!(serialized[2]["history"].is_null());
    }

    #[test]
    fn verifies_the_full_unordered_source_file_list() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let relative = [
            "Book/CD 1/Track.mp3",
            "Book/CD 2/Track.mp3",
            "Book/Final.mp3",
        ];
        let files: Vec<_> = relative
            .iter()
            .map(|file| {
                touch(root, file);
                path_text(&root.join(file))
            })
            .collect();
        let converted_at = "2026-12-07T00:00:00.000Z";
        for incorrect in [
            vec!["Track.mp3", "Final.mp3"],
            vec!["Track.mp3", "Final.mp3", "Final.mp3"],
            vec!["Track.mp3", "Track.mp3", "Renamed.mp3"],
            vec!["Track.mp3", "Track.mp3", "Final.mp3", "Extra.mp3"],
        ] {
            marker(root, "Book/laab.json", &incorrect, converted_at);
            assert!(book_extras(&files).history.is_none());
        }
        marker(
            root,
            "Book/laab.json",
            &["Track.mp3", "Final.mp3", "Track.mp3"],
            converted_at,
        );
        assert!(book_extras(&files).history.is_some());
    }

    #[test]
    fn loose_files_discover_adjacent_documents_and_folders_discover_recursively() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for path in [
            "Book/Disc 1/Audio.m4b",
            "Book/Disc 1/AUDIO.MOBI",
            "Book/Disc 1/Other.pdf",
            "Book/Notes.epub",
            "Another book/Notes.docx",
        ] {
            touch(root, path);
        }
        let files = vec![path_text(&root.join("Book/Disc 1/Audio.m4b"))];
        let converted_at = "2026-12-07T00:00:00.000Z";
        marker(root, "Book/laab.json", &["Audio.m4b"], converted_at);

        let loose = book_extras(&files);
        assert_eq!(
            loose.companions.iter().map(Path::new).collect::<Vec<_>>(),
            [
                root.join("Book/Disc 1/AUDIO.MOBI"),
                root.join("Book/Disc 1/Other.pdf"),
            ]
        );
        assert!(loose.history.is_none());

        let folder = folder_book_extras(&files, &root.join("Book"));
        assert_eq!(
            folder.companions.iter().map(Path::new).collect::<Vec<_>>(),
            [
                root.join("Book/Disc 1/AUDIO.MOBI"),
                root.join("Book/Disc 1/Other.pdf"),
                root.join("Book/Notes.epub"),
            ]
        );
        assert_eq!(
            list_documents(path_text(&root.join("Book"))).unwrap(),
            folder.companions
        );
        assert!(folder.history.is_some());
        assert!(folder_book_extras(&files, &root.join("Another book"))
            .companions
            .is_empty());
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
        let histories = books
            .iter()
            .filter(|book| book.extras.history.is_some())
            .count();
        let companions = books
            .iter()
            .map(|book| book.extras.companions.len())
            .sum::<usize>();
        println!(
            "Scanned {} books across {files} audio files with {histories} conversion records and {companions} companions.",
            books.len()
        );
        assert!(!books.is_empty());
        assert!(files > 0);
        assert!(books.iter().all(|book| {
            Path::new(&book.folder).is_absolute()
                && book.files.iter().all(|file| Path::new(file).is_absolute())
                && book
                    .extras
                    .companions
                    .iter()
                    .all(|file| Path::new(file).is_absolute())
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

    #[test]
    fn per_folder_overrides_split_and_merge_independently() {
        let temp = tempfile::tempdir().unwrap();
        for path in [
            "Single/Only.m4b",
            "Mysteries/Book A.m4b",
            "Mysteries/Book B.m4b",
            "KeepTogether/Part 1.mp3",
            "KeepTogether/Part 2.mp3",
            "Collection/Alpha/ch1.mp3",
            "Collection/Beta/ch1.mp3",
        ] {
            touch(temp.path(), path);
        }

        let mut overrides = HashMap::new();
        overrides.insert(
            normalize_folder_key(&path_text(&temp.path().join("Mysteries"))),
            "separate".into(),
        );
        overrides.insert(
            normalize_folder_key(&path_text(&temp.path().join("Collection"))),
            "one".into(),
        );

        let books = scan_with_overrides(
            temp.path(),
            "One book per folder",
            "Detect discs and collections",
            &overrides,
        )
        .unwrap();

        let titles: Vec<_> = books.iter().map(|b| b.title.as_str()).collect();
        assert_eq!(
            titles,
            ["Collection", "KeepTogether", "Book A", "Book B", "Single"]
        );

        // Merged collection has discs grouping with overridden = true
        assert_eq!(
            books[0].grouping,
            Some(FolderGrouping {
                kind: "discs",
                split_count: 2,
                overridden: true,
            })
        );
        assert!(books[0].parent_folder.is_none());

        // Non-overridden multi-file flat folder has flat grouping with overridden = false
        assert_eq!(
            books[1].grouping,
            Some(FolderGrouping {
                kind: "flat",
                split_count: 2,
                overridden: false,
            })
        );

        // Split flat folder children carry parent folder metadata
        for child in [&books[2], &books[3]] {
            assert!(child.grouping.is_none());
            assert_eq!(
                child.parent_folder.as_deref(),
                Some(path_text(&temp.path().join("Mysteries")).as_str())
            );
            assert_eq!(child.parent_folder_name.as_deref(), Some("Mysteries"));
            assert_eq!(child.parent_count, Some(2));
        }

        // Single-file folder has no grouping menu
        assert!(books[4].grouping.is_none());
        assert!(books[4].parent_folder.is_none());
    }

    #[test]
    fn scan_single_folder_flips_between_separate_and_one() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("Best Mysteries 2026");
        touch(&folder, "Alex Finlay - The Anniversary.m4b");
        touch(&folder, "Alice Feeney - My Husband's Wife.m4b");
        touch(&folder, "Colson Whitehead - Cool Machine.m4b");

        let split = scan_single_folder(&folder, "separate").unwrap();
        assert_eq!(split.len(), 3);
        assert!(split.iter().all(|b| b.parent_folder_name.as_deref() == Some("Best Mysteries 2026")));
        assert!(split.iter().all(|b| b.parent_count == Some(3)));

        let merged = scan_single_folder(&folder, "one").unwrap();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].title, "Best Mysteries 2026");
        assert_eq!(merged[0].files.len(), 3);
        assert_eq!(
            merged[0].grouping,
            Some(FolderGrouping {
                kind: "flat",
                split_count: 3,
                overridden: true,
            })
        );
        assert!(merged[0].parent_folder.is_none());
        assert!(scan_single_folder(&folder, "invalid").is_err());
    }
}
