use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::collections::{hash_map::Entry, HashMap};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AbsLibrary {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub media_type: String,
}

#[derive(Deserialize)]
struct AbsLibrariesResponse {
    #[serde(default)]
    libraries: Vec<AbsLibrary>,
}

fn normalize_server_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Enter your Audiobookshelf server URL.".into());
    }
    let url = Url::parse(trimmed)
        .map_err(|_| "Enter a valid Audiobookshelf URL such as http://192.168.1.10:13378.".to_owned())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Audiobookshelf URL must start with http:// or https://.".into());
    }
    Ok(url)
}

fn validate_api_token(raw: &str) -> Result<&str, String> {
    let token = raw.trim();
    if token.is_empty() {
        return Err("Enter your Audiobookshelf API token.".into());
    }
    if token.chars().any(|c| c.is_control()) {
        return Err("Audiobookshelf API token contains invalid characters.".into());
    }
    Ok(token)
}

fn validate_library_id(raw: &str) -> Result<&str, String> {
    let id = raw.trim();
    if id.is_empty() {
        return Err("Choose an Audiobookshelf library to scan.".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("Invalid Audiobookshelf library ID.".into());
    }
    Ok(id)
}

fn abs_client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("LAABS-Audioforge/0.1")
        .build()
        .map_err(|error| format!("Could not initialize HTTP client: {error}"))
}

fn abs_http_error(status: StatusCode, server: &str) -> String {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            "Audiobookshelf rejected the API token. Check your token and permissions.".into()
        }
        StatusCode::NOT_FOUND => {
            format!("Audiobookshelf endpoint was not found at {server}. Check the server URL and library.")
        }
        _ => format!("Audiobookshelf server returned HTTP {status}."),
    }
}

#[tauri::command]
pub async fn list_audiobookshelf_libraries(
    server_url: String,
    api_token: String,
) -> Result<Vec<AbsLibrary>, String> {
    let base = normalize_server_url(&server_url)?;
    let token = validate_api_token(&api_token)?;
    let endpoint = format!("{}/api/libraries", base.as_str().trim_end_matches('/'));
    let client = abs_client()?;
    let response = client
        .get(&endpoint)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("Could not reach Audiobookshelf at {}: {error}", base.as_str()))?;
    if !response.status().is_success() {
        return Err(abs_http_error(response.status(), base.as_str()));
    }
    let body = response
        .text()
        .await
        .map_err(|error| format!("Could not read Audiobookshelf response: {error}"))?;
    parse_libraries_response(&body)
}

fn parse_libraries_response(body: &str) -> Result<Vec<AbsLibrary>, String> {
    let parsed: AbsLibrariesResponse = serde_json::from_str(body)
        .map_err(|_| "Audiobookshelf returned an unexpected library list.".to_owned())?;
    let books: Vec<AbsLibrary> = parsed
        .libraries
        .iter()
        .filter(|lib| lib.media_type.is_empty() || lib.media_type.eq_ignore_ascii_case("book"))
        .cloned()
        .collect();
    if books.is_empty() {
        Ok(parsed.libraries)
    } else {
        Ok(books)
    }
}

#[tauri::command]
pub async fn scan_audiobookshelf_library(
    server_url: String,
    api_token: String,
    library_id: String,
) -> Result<(), String> {
    let base = normalize_server_url(&server_url)?;
    let token = validate_api_token(&api_token)?;
    let id = validate_library_id(&library_id)?;
    let endpoint = format!(
        "{}/api/libraries/{id}/scan",
        base.as_str().trim_end_matches('/')
    );
    let client = abs_client()?;
    let response = client
        .post(&endpoint)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("Could not reach Audiobookshelf at {}: {error}", base.as_str()))?;
    if !response.status().is_success() {
        return Err(abs_http_error(response.status(), base.as_str()));
    }
    Ok(())
}

#[tauri::command]
pub async fn match_audiobookshelf_folders(
    root: String,
    paths: Vec<String>,
) -> Result<HashMap<String, PathBuf>, String> {
    tauri::async_runtime::spawn_blocking(move || match_folders(Path::new(&root), paths))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn match_audiobookshelf_subfolders(
    root: String,
    paths: Vec<String>,
) -> Result<HashMap<String, Vec<PathBuf>>, String> {
    tauri::async_runtime::spawn_blocking(move || match_subfolders(Path::new(&root), paths))
        .await
        .map_err(|error| error.to_string())?
}

// Only used inside a resolved author folder. Keep subtitles and sequel numbers.
fn title_key(name: &str) -> String {
    let lower = name.to_lowercase();
    let mut title = lower.trim();
    if let Some((year, rest)) = title.split_once(['-', '–', '—']) {
        let year = year.trim();
        if year.len() == 4 && year.bytes().all(|b| b.is_ascii_digit()) {
            title = rest.trim_start();
        }
    }
    loop {
        if let Some((base, tag)) = title.strip_suffix(']').and_then(|s| s.rsplit_once('[')) {
            // A number alone may identify a different volume.
            if !tag.contains(char::is_alphabetic) {
                break;
            }
            title = base.trim_end();
        } else if let Some((base, label)) = title.strip_suffix(')').and_then(|s| s.rsplit_once('('))
        {
            if !matches!(label.trim(), "unabridged" | "abridged") {
                break;
            }
            title = base.trim_end();
        } else {
            break;
        }
    }
    if title.is_empty() {
        return lower;
    }
    title.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn match_subfolders(
    root: &Path,
    paths: Vec<String>,
) -> Result<HashMap<String, Vec<PathBuf>>, String> {
    // Group all requested titles by author so each author's directory tree is
    // walked once, regardless of how many books failed the exact lookup.
    let mut authors: HashMap<String, HashMap<String, Vec<String>>> = HashMap::new();
    for relative in paths {
        let candidate = Path::new(&relative);
        if !candidate
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
        {
            return Err(format!("Invalid relative book folder: {relative}"));
        }
        let author = candidate
            .parent()
            .filter(|path| !path.as_os_str().is_empty());
        let (Some(author), Some(title)) = (author, candidate.file_name()) else {
            return Err(format!("Expected an author and book folder: {relative}"));
        };
        let title = title_key(&title.to_string_lossy());
        authors
            .entry(author.to_string_lossy().to_lowercase())
            .or_default()
            .entry(title)
            .or_default()
            .push(relative);
    }

    let found_authors = match_folders(root, authors.keys().cloned().collect())?;
    let mut matches: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for (author, folder) in found_authors {
        let titles = &authors[&author];
        let mut pending = vec![folder];
        while let Some(parent) = pending.pop() {
            for (key, (name, kind)) in child_folders(&parent)? {
                // Do not follow linked directories during a recursive walk.
                if !kind.is_dir() || kind.is_symlink() {
                    continue;
                }
                let child = parent.join(name);
                if let Some(requests) = titles.get(&title_key(&key)) {
                    for request in requests {
                        matches
                            .entry(request.clone())
                            .or_default()
                            .push(child.clone());
                    }
                }
                pending.push(child);
            }
        }
    }
    Ok(matches)
}

fn match_folders(root: &Path, paths: Vec<String>) -> Result<HashMap<String, PathBuf>, String> {
    if !root.is_absolute() {
        return Err("Choose an absolute Audiobookshelf root folder.".into());
    }
    let mut directories = HashMap::new();
    directories.insert(root.to_owned(), child_folders(root)?);
    let mut matches = HashMap::new();
    'candidate: for relative in paths {
        let candidate = Path::new(&relative);
        if relative.is_empty()
            || !candidate
                .components()
                .all(|c| matches!(c, Component::Normal(_)))
        {
            return Err(format!("Invalid relative book folder: {relative}"));
        }

        let mut folder = root.to_owned();
        for segment in candidate.iter() {
            let children = match directories.entry(folder.clone()) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => entry.insert(child_folders(&folder)?),
            };
            let Some((name, kind)) = children.get(&segment.to_string_lossy().to_lowercase()) else {
                continue 'candidate;
            };
            folder.push(name);
            if kind.is_symlink()
                && !fs::metadata(&folder)
                    .map_err(|e| folder_error(&folder, e))?
                    .is_dir()
            {
                continue 'candidate;
            }
        }
        matches.insert(relative, folder);
    }
    Ok(matches)
}

fn child_folders(
    path: &Path,
) -> Result<HashMap<String, (std::ffi::OsString, fs::FileType)>, String> {
    let entries = fs::read_dir(path).map_err(|error| folder_error(path, error))?;
    let mut folders = HashMap::new();
    for entry in entries {
        let entry = entry.map_err(|error| folder_error(path, error))?;
        let kind = entry
            .file_type()
            .map_err(|error| folder_error(path, error))?;
        if kind.is_dir() || kind.is_symlink() {
            let name = entry.file_name();
            folders.insert(name.to_string_lossy().to_lowercase(), (name, kind));
        }
    }
    Ok(folders)
}

fn folder_error(path: &Path, error: std::io::Error) -> String {
    format!("Could not check {}: {error}", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_empty_book_folders_case_insensitively_and_ignores_files() {
        let root = tempfile::tempdir().unwrap();
        let book_folder = root.path().join("Author").join("Book.Title");
        fs::create_dir_all(&book_folder).unwrap();
        fs::write(root.path().join("Author").join("Other Book"), b"a file").unwrap();

        let found = match_folders(
            root.path(),
            vec![
                "author/book.title".into(),
                "Author/Other Book".into(),
                "Author/Missing".into(),
            ],
        )
        .unwrap();
        assert_eq!(
            found,
            HashMap::from([("author/book.title".into(), book_folder)])
        );
        assert!(match_folders(&root.path().join("Missing"), vec![]).is_err());
        assert!(match_folders(root.path(), vec!["../Outside".into()]).is_err());
    }

    #[test]
    fn matches_decorated_titles_only_within_the_author_folder() {
        let root = tempfile::tempdir().unwrap();
        let book = root.path().join(
            "Anne Rice/Chronicles/2002 - Blackwood Farm (Unabridged)  [The Vampire Chronicles ]",
        );
        fs::create_dir_all(&book).unwrap();
        for other in [
            "Other Author/Blackwood Farm",
            "Anne Rice/Blackwood Farm 2 (Unabridged)",
            "Anne Rice/Blackwood Farm [2]",
            "Anne Rice/Return to Blackwood Farm",
            "Anne Rice/Blackwood Farm (The Sequel)",
        ] {
            fs::create_dir_all(root.path().join(other)).unwrap();
        }
        let request = "Anne Rice/Blackwood Farm".to_owned();
        let paths = vec![request.clone(), "Anne Rice/Blackwood".into()];
        assert!(match_folders(root.path(), paths.clone())
            .unwrap()
            .is_empty());
        assert_eq!(
            match_subfolders(root.path(), paths).unwrap(),
            HashMap::from([(request, vec![book])])
        );
    }

    #[test]
    fn searches_nested_series_for_exact_titles_under_the_correct_author() {
        let root = tempfile::tempdir().unwrap();
        let first = root.path().join("Jane Doe/Series One/Nested/Book Title");
        let second = root.path().join("Jane Doe/Series Two/Book Title");
        for folder in [&first, &second] {
            fs::create_dir_all(folder).unwrap();
        }
        fs::create_dir_all(root.path().join("Other Author/Series/Book Title")).unwrap();
        fs::create_dir_all(root.path().join("Jane Doe/Series/Book Titles")).unwrap();
        fs::write(root.path().join("Jane Doe/Series/Another Book"), b"file").unwrap();
        let mut matches = match_subfolders(
            root.path(),
            vec![
                "jane doe/book title".into(),
                "Jane Doe/Another Book".into(),
                "Missing Author/Book Title".into(),
            ],
        )
        .unwrap();
        let mut titles = matches.remove("jane doe/book title").unwrap();
        titles.sort();
        assert_eq!(titles, vec![first, second]);
        assert!(matches.is_empty());
    }

    #[test]
    fn validates_abs_server_url_token_and_library_id() {
        assert_eq!(
            normalize_server_url(" http://192.168.1.50:13378/ ")
                .unwrap()
                .as_str(),
            "http://192.168.1.50:13378/"
        );
        assert!(normalize_server_url("ftp://example.com").is_err());
        assert!(normalize_server_url("").is_err());

        assert_eq!(validate_api_token("  abs_token_123  ").unwrap(), "abs_token_123");
        assert!(validate_api_token("").is_err());
        assert!(validate_api_token("bad\ntoken").is_err());

        assert_eq!(validate_library_id("lib_abc-123").unwrap(), "lib_abc-123");
        assert!(validate_library_id("../admin").is_err());
        assert!(validate_library_id("lib/123").is_err());
        assert!(validate_library_id("").is_err());
    }

    #[test]
    fn parses_abs_libraries_and_prefers_book_libraries() {
        let body = r#"{
            "libraries": [
                {"id": "lib_books", "name": "Audiobooks", "mediaType": "book"},
                {"id": "lib_pods", "name": "Podcasts", "mediaType": "podcast"}
            ]
        }"#;
        let libs = parse_libraries_response(body).unwrap();
        assert_eq!(
            libs,
            vec![AbsLibrary {
                id: "lib_books".into(),
                name: "Audiobooks".into(),
                media_type: "book".into(),
            }]
        );
    }
}
