use super::{
    collect_paths, extension_is, path_text, read_folder, read_json, scan_root, sort_paths,
    ScannedBook,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
};

const FOLDER_MARKER: &str = "laab.json";
const FILE_MARKER_SUFFIX: &str = ".laab.json";

#[derive(Debug, Default, Serialize)]
pub struct Extras {
    pub companions: Vec<String>,
    pub history: Option<ConversionHistory>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversionHistory {
    converted_at: String,
    output_path: String,
    title: Option<String>,
    author: Option<String>,
    format: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversionMarker {
    version: u32,
    source_files: Vec<String>,
    #[serde(flatten)]
    history: ConversionHistory,
}

pub fn is_companion(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        [
            "pdf", "epub", "azw", "azw3", "azw4", "mobi", "txt", "doc", "docx",
        ]
        .iter()
        .any(|supported| extension.eq_ignore_ascii_case(supported))
    })
}

/// Files picked individually only own adjacent documents of the same stem.
pub fn book_extras(files: &[String]) -> Extras {
    let Some(files) = absolute_files(files) else {
        return Extras::default();
    };
    let mut stems_by_directory = HashMap::<&Path, HashSet<String>>::new();
    for file in &files {
        if let Some((folder, stem)) = sibling_key(file) {
            stems_by_directory.entry(folder).or_default().insert(stem);
        }
    }

    let mut companions = Vec::new();
    for (folder, stems) in stems_by_directory {
        let Ok(entries) = read_folder(folder) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if is_companion(&path)
                && entry.file_type().is_ok_and(|kind| kind.is_file())
                && sibling_key(&path).is_some_and(|(_, stem)| stems.contains(&stem))
            {
                companions.push(path);
            }
        }
    }

    let files: Vec<_> = files.iter().map(PathBuf::as_path).collect();
    extras_from_disk(&files, common_parent(&files), companions)
}

/// Explicit folder imports own companions throughout their selected folder.
pub fn folder_book_extras(files: &[String], folder: &Path) -> Extras {
    let Ok(folder) = scan_root(folder) else {
        return Extras::default();
    };
    let Some(files) = absolute_files(files) else {
        return Extras::default();
    };
    if files.is_empty() || files.iter().any(|file| !file.starts_with(&folder)) {
        return Extras::default();
    }

    let companions = collect_paths(&folder, is_companion).unwrap_or_default();
    let files: Vec<_> = files.iter().map(PathBuf::as_path).collect();
    extras_from_disk(&files, Some(&folder), companions)
}

fn absolute_files(files: &[String]) -> Option<Vec<PathBuf>> {
    files
        .iter()
        .map(|file| {
            let path = std::path::absolute(file).ok()?;
            (!path.components().any(|part| part == Component::ParentDir)).then_some(path)
        })
        .collect()
}

fn sibling_key(path: &Path) -> Option<(&Path, String)> {
    Some((path.parent()?, path.file_stem()?.to_str()?.to_lowercase()))
}

fn extras_from_disk(files: &[&Path], folder: Option<&Path>, companions: Vec<PathBuf>) -> Extras {
    let markers = marker_paths(files, folder)
        .iter()
        .filter_map(|path| {
            if fs::symlink_metadata(path).is_ok_and(|info| info.is_file()) {
                read_marker(path)
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    Extras {
        companions: companion_paths(companions),
        history: matching_history(files, &markers),
    }
}

fn common_parent<'a>(files: &[&'a Path]) -> Option<&'a Path> {
    files
        .first()?
        .parent()?
        .ancestors()
        .find(|folder| files.iter().all(|file| file.starts_with(folder)))
}

fn marker_paths(files: &[&Path], folder: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(folder) = folder {
        paths.push(folder.join(FOLDER_MARKER));
    }
    if let Some(parent) = common_parent(files).filter(|parent| Some(*parent) != folder) {
        paths.push(parent.join(FOLDER_MARKER));
    }
    if let [file] = files {
        paths.push(file.with_extension(FOLDER_MARKER));
    }
    paths
}

fn marker_key(path: &Path) -> PathBuf {
    if cfg!(windows) {
        return PathBuf::from(path.to_string_lossy().to_lowercase());
    }
    path.to_owned()
}

fn read_marker(path: &Path) -> Option<ConversionMarker> {
    let mut marker = read_json::<ConversionMarker>(path).ok()??;
    if marker.version != 1
        || marker.history.converted_at.trim().is_empty()
        || marker.history.output_path.trim().is_empty()
    {
        return None;
    }
    marker.source_files.sort_unstable();
    Some(marker)
}

fn matching_history<'a>(
    files: &[&Path],
    markers: impl IntoIterator<Item = &'a ConversionMarker>,
) -> Option<ConversionHistory> {
    let mut names: Vec<_> = files
        .iter()
        .map(|file| file.file_name()?.to_str())
        .collect::<Option<_>>()?;
    if names.is_empty() {
        return None;
    }
    // Converter markers store basenames. Compare the entire list, including repeated names.
    names.sort_unstable();
    markers
        .into_iter()
        .filter(|marker| marker.source_files == names)
        .max_by(|left, right| left.history.converted_at.cmp(&right.history.converted_at))
        .map(|marker| marker.history.clone())
}

fn companion_paths(mut paths: Vec<PathBuf>) -> Vec<String> {
    sort_paths(&mut paths);
    paths.iter().map(|path| path_text(path)).collect()
}

#[derive(Default)]
pub(super) struct ScanAssets {
    companions: Vec<PathBuf>,
    markers: HashMap<PathBuf, ConversionMarker>,
}

impl ScanAssets {
    pub(super) fn record(&mut self, path: PathBuf) {
        if is_companion(&path) {
            self.companions.push(path);
        } else if extension_is(&path, "json")
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    let name = name.to_ascii_lowercase();
                    name == FOLDER_MARKER || name.ends_with(FILE_MARKER_SUFFIX)
                })
        {
            if let Some(marker) = read_marker(&path) {
                self.markers.insert(marker_key(&path), marker);
            }
        }
    }

    pub(super) fn attach_to(self, books: &mut [(PathBuf, ScannedBook)]) {
        let companions = assign_companions(books, self.companions);
        for ((_, book), companions) in books.iter_mut().zip(companions) {
            let files: Vec<_> = book.files.iter().map(Path::new).collect();
            let candidates = marker_paths(&files, Some(Path::new(&book.folder)));
            let markers = candidates
                .iter()
                .filter_map(|path| self.markers.get(&marker_key(path)));
            book.extras = Extras {
                companions: companion_paths(companions),
                history: matching_history(&files, markers),
            };
        }
    }
}

fn assign_companions(
    books: &[(PathBuf, ScannedBook)],
    companions: Vec<PathBuf>,
) -> Vec<Vec<PathBuf>> {
    let mut by_folder = HashMap::new();
    let mut by_stem = HashMap::<_, Vec<usize>>::new();
    for (index, (source, book)) in books.iter().enumerate() {
        if source == Path::new(&book.folder) {
            by_folder.insert(source.as_path(), index);
        } else if let Some(key) = sibling_key(source) {
            by_stem.entry(key).or_default().push(index);
        }
    }

    let mut assigned = vec![Vec::new(); books.len()];
    for companion in companions {
        let folder_owner = companion
            .ancestors()
            .skip(1)
            .find_map(|ancestor| by_folder.get(ancestor));
        if let Some(&index) = folder_owner {
            assigned[index].push(companion);
        } else if let Some(owners) = sibling_key(&companion).and_then(|key| by_stem.get(&key)) {
            for &index in owners {
                assigned[index].push(companion.clone());
            }
        }
    }
    assigned
}
