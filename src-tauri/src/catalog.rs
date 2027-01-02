//! Online audiobook metadata & multi-source cover lookup (Audible, Audnexus, Apple Books, Libro.fm).
//! Uses only public, zero-auth endpoints with SSRF-safe fetching, sliding-window rate limiting,
//! and a 7-day on-disk response cache.
use crate::{metadata, webart};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tauri::{async_runtime::spawn_blocking, AppHandle, Manager};

const CACHE_TTL_SECS: u64 = 7 * 86_400;
const MAX_JSON_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Region {
    Us,
    Ca,
    Uk,
    Au,
    Fr,
    De,
    Jp,
    It,
    In,
    Es,
}

impl Region {
    pub fn from_code(code: &str) -> Self {
        match code.trim().to_ascii_lowercase().as_str() {
            "ca" => Self::Ca,
            "uk" | "gb" => Self::Uk,
            "au" => Self::Au,
            "fr" => Self::Fr,
            "de" => Self::De,
            "jp" => Self::Jp,
            "it" => Self::It,
            "in" => Self::In,
            "es" => Self::Es,
            _ => Self::Us,
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::Us => "us",
            Self::Ca => "ca",
            Self::Uk => "uk",
            Self::Au => "au",
            Self::Fr => "fr",
            Self::De => "de",
            Self::Jp => "jp",
            Self::It => "it",
            Self::In => "in",
            Self::Es => "es",
        }
    }

    pub fn apple_country(self) -> &'static str {
        if self == Self::Uk {
            "gb"
        } else {
            self.code()
        }
    }

    pub fn audible_shop(self) -> &'static str {
        match self {
            Self::Us => "audible.com",
            Self::Ca => "audible.ca",
            Self::Uk => "audible.co.uk",
            Self::Au => "audible.com.au",
            Self::Fr => "audible.fr",
            Self::De => "audible.de",
            Self::Jp => "audible.co.jp",
            Self::It => "audible.it",
            Self::In => "audible.in",
            Self::Es => "audible.es",
        }
    }

    const ALL: [Self; 10] = [
        Self::Us,
        Self::Ca,
        Self::Uk,
        Self::Au,
        Self::Fr,
        Self::De,
        Self::Jp,
        Self::It,
        Self::In,
        Self::Es,
    ];
}

/// Sliding-window per-minute rate limiter shared across requests.
struct RateLimiter {
    limit: usize,
    recent: Mutex<VecDeque<Instant>>,
}

impl RateLimiter {
    fn new(per_minute: usize) -> Self {
        Self {
            limit: per_minute,
            recent: Mutex::new(VecDeque::new()),
        }
    }

    async fn wait(&self) {
        loop {
            let sleep_for = {
                let mut recent = self.recent.lock().unwrap_or_else(|e| e.into_inner());
                let now = Instant::now();
                let window = Duration::from_secs(60);
                while let Some(&oldest) = recent.front() {
                    if now.duration_since(oldest) >= window {
                        recent.pop_front();
                    } else {
                        break;
                    }
                }
                if recent.len() < self.limit {
                    recent.push_back(now);
                    None
                } else {
                    let oldest = *recent.front().unwrap();
                    Some(window.saturating_sub(now.duration_since(oldest)))
                }
            };
            match sleep_for {
                None => return,
                Some(delay) => {
                    let delay = delay.max(Duration::from_millis(50));
                    let _ = spawn_blocking(move || std::thread::sleep(delay)).await;
                }
            }
        }
    }
}

fn audible_limiter() -> &'static RateLimiter {
    static LIMITER: OnceLock<RateLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| RateLimiter::new(100))
}

fn apple_limiter() -> &'static RateLimiter {
    static LIMITER: OnceLock<RateLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| RateLimiter::new(40))
}

/// Find an Audible ASIN token (`B` + 9 alphanumerics with at least one digit) inside text.
pub fn extract_asin_from_text(text: &str) -> Option<String> {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .find(|token| {
            token.len() == 10
                && token.starts_with('B')
                && token
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                && token.bytes().any(|b| b.is_ascii_digit())
        })
        .map(ToOwned::to_owned)
}

/// Check the file stem and its parent folder name for an embedded ASIN like `Title [B002V1OF70]`.
pub fn extract_asin_from_path(path: &Path) -> Option<String> {
    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
        if let Some(asin) = extract_asin_from_text(stem) {
            return Some(asin);
        }
    }
    if let Some(parent) = path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
    {
        if let Some(asin) = extract_asin_from_text(parent) {
            return Some(asin);
        }
    }
    None
}

/// Parse a user-entered ASIN, ISBN-10, or Audible storefront URL (also detecting its region).
pub fn parse_asin_or_url(text: &str) -> Option<(String, Option<Region>)> {
    let trimmed = text.trim();
    if trimmed.len() == 10 {
        let upper = trimmed.to_ascii_uppercase();
        let is_asin = upper.starts_with('B')
            && upper
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            && upper.bytes().any(|b| b.is_ascii_digit());
        let is_isbn10 = upper.as_bytes()[..9].iter().all(|b| b.is_ascii_digit())
            && (upper.as_bytes()[9].is_ascii_digit() || upper.as_bytes()[9] == b'X');
        if is_asin || is_isbn10 {
            return Some((upper, None));
        }
    }
    if !trimmed.to_ascii_lowercase().contains("audible.") {
        return None;
    }
    let normalized = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let url = Url::parse(&normalized).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let region = Region::ALL
        .into_iter()
        .find(|r| host == r.audible_shop() || host.ends_with(&format!(".{}", r.audible_shop())))?;
    let id = url
        .path_segments()?
        .filter(|seg| {
            seg.len() == 10
                && seg
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                && seg.bytes().any(|b| b.is_ascii_digit())
        })
        .last()?;
    Some((id.to_owned(), Some(region)))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OnlineBook {
    pub asin: String,
    pub isbn: String,
    pub title: String,
    pub subtitle: String,
    pub authors: Vec<String>,
    pub narrators: Vec<String>,
    pub publisher: String,
    pub year: String,
    pub language: String,
    pub duration_seconds: Option<f64>,
    pub edition: String,
    pub series_title: String,
    pub series_part: String,
    pub genres: Vec<String>,
    pub tags: Vec<String>,
    pub description: String,
    pub cover_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BetterCoverCandidate {
    pub source: &'static str,
    pub label: &'static str,
    pub status: &'static str,
    pub path: Option<String>,
    pub preview: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub message: Option<String>,
}

#[derive(Deserialize)]
struct AudibleSearchResponse {
    #[serde(default)]
    products: Vec<AudibleProduct>,
}

#[derive(Deserialize)]
struct AudibleProduct {
    asin: String,
    content_type: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AudnexusBook {
    asin: String,
    title: String,
    subtitle: Option<String>,
    authors: Option<Vec<AudnexusPerson>>,
    narrators: Option<Vec<AudnexusPerson>>,
    publisher_name: Option<String>,
    release_date: Option<String>,
    language: Option<String>,
    runtime_length_min: Option<f64>,
    format_type: Option<String>,
    genres: Option<Vec<AudnexusGenre>>,
    series_primary: Option<AudnexusSeries>,
    series_secondary: Option<AudnexusSeries>,
    summary: Option<String>,
    image: Option<String>,
    isbn: Option<String>,
}

#[derive(Deserialize)]
struct AudnexusPerson {
    name: String,
}

#[derive(Deserialize)]
struct AudnexusGenre {
    name: String,
    #[serde(rename = "type")]
    kind: Option<String>,
}

#[derive(Deserialize)]
struct AudnexusSeries {
    name: String,
    position: Option<String>,
}

impl AudnexusBook {
    fn into_online_book(self) -> OnlineBook {
        let raw_authors: Vec<String> = self
            .authors
            .unwrap_or_default()
            .into_iter()
            .map(|p| p.name)
            .collect();
        let authors = only_authors(&raw_authors);
        let narrators: Vec<String> = self
            .narrators
            .unwrap_or_default()
            .into_iter()
            .map(|p| p.name.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect();
        let year = self
            .release_date
            .as_deref()
            .and_then(|d| d.get(..4))
            .filter(|y| y.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or_default()
            .to_owned();
        let duration_seconds = self
            .runtime_length_min
            .filter(|&m| m.is_finite() && m > 0.0)
            .map(|m| m * 60.0);
        let series = self.series_primary.or(self.series_secondary);
        let (series_title, series_part) = match series {
            Some(s) => (
                s.name.trim().to_owned(),
                s.position
                    .as_deref()
                    .map(normalize_series_position)
                    .unwrap_or_default(),
            ),
            None => (String::new(), String::new()),
        };
        let mut genres = Vec::new();
        let mut tags = Vec::new();
        let mut seen_genres = HashSet::new();
        let mut seen_tags = HashSet::new();
        for g in self.genres.unwrap_or_default() {
            let name = g.name.trim();
            if name.is_empty() {
                continue;
            }
            let key = name.to_ascii_lowercase();
            match g.kind.as_deref() {
                Some("genre") => {
                    if seen_genres.insert(key) {
                        genres.push(name.to_owned());
                    }
                }
                Some("tag") => {
                    if seen_tags.insert(key) {
                        tags.push(name.to_owned());
                    }
                }
                _ => {}
            }
        }
        let description = self
            .summary
            .as_deref()
            .map(plain_text_summary)
            .unwrap_or_default();
        let cover_url = self
            .image
            .filter(|url| url.starts_with("https://"))
            .unwrap_or_default();
        OnlineBook {
            asin: self.asin,
            isbn: self.isbn.unwrap_or_default().trim().to_owned(),
            title: self.title.trim().to_owned(),
            subtitle: self.subtitle.unwrap_or_default().trim().to_owned(),
            authors,
            narrators,
            publisher: self.publisher_name.unwrap_or_default().trim().to_owned(),
            year,
            language: self.language.unwrap_or_default().trim().to_owned(),
            duration_seconds,
            edition: self.format_type.unwrap_or_default().trim().to_owned(),
            series_title,
            series_part,
            genres,
            tags,
            description,
            cover_url,
        }
    }
}

/// Audible lists translators/illustrators with a dash (`"Ken Liu - translator"`).
/// Prefer plain authors; fall back to contributors when a collection has only editors.
fn only_authors(names: &[String]) -> Vec<String> {
    let split: Vec<(&str, bool)> = names
        .iter()
        .filter_map(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return None;
            }
            for sep in [" - ", " – ", " — "] {
                if let Some((first, _)) = trimmed.split_once(sep) {
                    return Some((first.trim(), true));
                }
            }
            Some((trimmed, false))
        })
        .collect();
    let plain: Vec<String> = split
        .iter()
        .filter(|(_, has_role)| !*has_role)
        .map(|(name, _)| (*name).to_owned())
        .collect();
    if !plain.is_empty() {
        plain
    } else {
        split.into_iter().map(|(name, _)| name.to_owned()).collect()
    }
}

/// Extract numeric/decimal book number from strings like `"Book 2.5"` or `"3"`.
fn normalize_series_position(raw: &str) -> String {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i + 1 < bytes.len() && bytes[i] == b'.' && bytes[i + 1].is_ascii_digit() {
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
            }
            return trimmed[start..i].to_owned();
        }
        i += 1;
    }
    trimmed.to_owned()
}

/// Convert HTML audiobook summaries into clean plain text.
fn plain_text_summary(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut chars = html.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '<' {
            let mut tag = String::new();
            for tc in chars.by_ref() {
                if tc == '>' {
                    break;
                }
                tag.push(tc);
            }
            let lower = tag.trim().to_ascii_lowercase();
            if lower.starts_with("br")
                || lower == "/p"
                || lower == "/li"
                || lower == "/div"
            {
                out.push('\n');
            }
        } else {
            out.push(c);
        }
    }
    let decoded = out
        .replace("&nbsp;", " ")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    let mut lines = Vec::new();
    let mut blank_run = 0usize;
    for line in decoded.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            blank_run = 0;
            lines.push(trimmed.to_owned());
        }
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

fn cache_file(cache_dir: &Path, url: &Url) -> PathBuf {
    cache_dir.join(format!("{:x}.bin", Sha256::digest(url.as_str().as_bytes())))
}

fn read_cache(cache_dir: &Path, url: &Url) -> Option<Vec<u8>> {
    let path = cache_file(cache_dir, url);
    let meta = fs::metadata(&path).ok()?;
    let modified = meta.modified().ok()?;
    let age = SystemTime::now().duration_since(modified).ok()?;
    if age.as_secs() >= CACHE_TTL_SECS {
        return None;
    }
    fs::read(&path).ok()
}

fn write_cache(cache_dir: &Path, url: &Url, bytes: &[u8]) {
    if fs::create_dir_all(cache_dir).is_ok() {
        let path = cache_file(cache_dir, url);
        let _ = fs::write(path, bytes);
    }
}

async fn cached_fetch(
    cache_dir: &Path,
    limiter: &RateLimiter,
    url: Url,
    limit: usize,
) -> Result<Vec<u8>, String> {
    let dir = cache_dir.to_path_buf();
    let url_clone = url.clone();
    if let Ok(Some(hit)) = spawn_blocking(move || read_cache(&dir, &url_clone)).await {
        return Ok(hit);
    }
    limiter.wait().await;
    let bytes = webart::fetch(url.clone(), limit).await?;
    let dir = cache_dir.to_path_buf();
    let bytes_clone = bytes.clone();
    let _ = spawn_blocking(move || write_cache(&dir, &url, &bytes_clone)).await;
    Ok(bytes)
}

async fn fetch_audnexus_book(
    cache_dir: &Path,
    asin: &str,
    region: Region,
) -> Result<OnlineBook, String> {
    let valid = asin.len() == 10
        && asin
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
    if !valid {
        return Err(format!("Invalid ASIN: {asin}"));
    }
    let url = Url::parse_with_params(
        &format!("https://api.audnex.us/books/{asin}"),
        &[("region", region.code())],
    )
    .map_err(|_| "Invalid Audnexus URL.".to_owned())?;
    let bytes = cached_fetch(cache_dir, audible_limiter(), url, MAX_JSON_BYTES).await?;
    let book: AudnexusBook = serde_json::from_slice(&bytes)
        .map_err(|_| "Could not parse Audnexus book metadata.".to_owned())?;
    Ok(book.into_online_book())
}

async fn search_audible_asins(
    cache_dir: &Path,
    title: &str,
    author: &str,
    region: Region,
) -> Result<Vec<String>, String> {
    let mut params: Vec<(&str, &str)> = vec![
        ("num_results", "30"),
        ("response_groups", "product_attrs"),
        ("products_sort_by", "Relevance"),
    ];
    if !title.is_empty() {
        params.push(("title", title));
    }
    if !author.is_empty() {
        params.push(("author", author));
    }
    let url = Url::parse_with_params(
        &format!("https://api.{}/1.0/catalog/products", region.audible_shop()),
        &params,
    )
    .map_err(|_| "Invalid Audible search URL.".to_owned())?;
    let bytes = cached_fetch(cache_dir, audible_limiter(), url, MAX_JSON_BYTES).await?;
    let response: AudibleSearchResponse = serde_json::from_slice(&bytes)
        .map_err(|_| "Could not parse Audible search results.".to_owned())?;
    Ok(response
        .products
        .into_iter()
        .filter(|p| p.content_type.as_deref() != Some("Podcast"))
        .map(|p| p.asin)
        .take(8)
        .collect())
}

/// Strip subtitle or bracketed notes (`:`, `(`, `[`) for cleaner catalog queries.
fn short_title(title: &str) -> &str {
    let cut = title
        .find([':', '(', '['])
        .map(|idx| title[..idx].trim())
        .unwrap_or(title.trim());
    if cut.is_empty() {
        title.trim()
    } else {
        cut
    }
}

#[tauri::command]
pub async fn search_online_metadata(
    app: AppHandle,
    title: String,
    author: String,
    region: Option<String>,
) -> Result<Vec<OnlineBook>, String> {
    let title = title.trim();
    let author = author.trim();
    if title.is_empty() && author.is_empty() {
        return Err("Enter a title, author, ASIN, or Audible URL to search.".into());
    }
    let mut region = Region::from_code(region.as_deref().unwrap_or("us"));
    let cache_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("cache")
        .join("catalog");

    if let Some((asin, url_region)) = parse_asin_or_url(title) {
        if let Some(r) = url_region {
            region = r;
        }
        return match fetch_audnexus_book(&cache_dir, &asin, region).await {
            Ok(book) => Ok(vec![book]),
            Err(_) => Ok(Vec::new()),
        };
    }

    let clean_title = short_title(title);
    let mut asins = search_audible_asins(&cache_dir, clean_title, author, region).await?;
    if asins.is_empty() && !clean_title.is_empty() && !author.is_empty() {
        // Fallback: retry with title only if author formatting differed.
        asins = search_audible_asins(&cache_dir, clean_title, "", region).await?;
    }

    let mut books = Vec::new();
    let mut seen = HashSet::new();
    for asin in asins {
        if !seen.insert(asin.clone()) {
            continue;
        }
        if let Ok(book) = fetch_audnexus_book(&cache_dir, &asin, region).await {
            books.push(book);
        }
    }
    Ok(books)
}

fn normalized_words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn is_matching_apple_book(
    collection_name: &str,
    artist_name: &str,
    target_title: &str,
    target_author: &str,
) -> bool {
    let left = normalized_words(short_title(&collection_name.replace(" - ", ": ")));
    let right = normalized_words(short_title(&target_title.replace(" - ", ": ")));
    if right.is_empty() || left != right {
        return false;
    }
    let surnames: Vec<String> = target_author
        .split([',', '&', ';'])
        .filter_map(|part| normalized_words(part).pop())
        .collect();
    if surnames.is_empty() {
        return true;
    }
    let artist_words: HashSet<String> = normalized_words(artist_name).into_iter().collect();
    surnames.iter().any(|surname| artist_words.contains(surname))
}

async fn store_and_preview_cover(
    covers_dir: &Path,
    bytes: Vec<u8>,
    source: &'static str,
    label: &'static str,
) -> BetterCoverCandidate {
    let dims = metadata::image_dimensions(&bytes);
    let dir = covers_dir.to_path_buf();
    let stored = spawn_blocking(move || {
        let saved = webart::store(&dir, &bytes)?;
        let preview = metadata::thumbnail(Path::new(&saved), "0:v:0")
            .ok_or_else(|| "Unable to preview cover.".to_owned())?;
        Ok::<(String, String), String>((saved, preview))
    })
    .await;

    match stored {
        Ok(Ok((path, preview))) => BetterCoverCandidate {
            source,
            label,
            status: "found",
            path: Some(path),
            preview: Some(preview),
            width: dims.map(|(w, _)| w),
            height: dims.map(|(_, h)| h),
            message: None,
        },
        Ok(Err(err)) => BetterCoverCandidate {
            source,
            label,
            status: "error",
            path: None,
            preview: None,
            width: None,
            height: None,
            message: Some(err),
        },
        Err(err) => BetterCoverCandidate {
            source,
            label,
            status: "error",
            path: None,
            preview: None,
            width: None,
            height: None,
            message: Some(err.to_string()),
        },
    }
}

fn empty_candidate(
    source: &'static str,
    label: &'static str,
    status: &'static str,
    message: impl Into<String>,
) -> BetterCoverCandidate {
    BetterCoverCandidate {
        source,
        label,
        status,
        path: None,
        preview: None,
        width: None,
        height: None,
        message: Some(message.into()),
    }
}

async fn fetch_audible_cover(
    cache_dir: PathBuf,
    covers_dir: PathBuf,
    asin: String,
    region: Region,
) -> BetterCoverCandidate {
    if asin.is_empty() {
        return empty_candidate("audible", "Audible", "missing", "No ASIN");
    }
    let book = match fetch_audnexus_book(&cache_dir, &asin, region).await {
        Ok(book) => book,
        Err(_) => return empty_candidate("audible", "Audible", "missing", "Not found"),
    };
    let Ok(url) = Url::parse(&book.cover_url) else {
        return empty_candidate("audible", "Audible", "missing", "No cover");
    };
    match cached_fetch(&cache_dir, audible_limiter(), url, webart::MAX_IMAGE).await {
        Ok(bytes) => store_and_preview_cover(&covers_dir, bytes, "audible", "Audible").await,
        Err(err) => empty_candidate("audible", "Audible", "error", err),
    }
}

async fn fetch_apple_cover(
    cache_dir: PathBuf,
    covers_dir: PathBuf,
    title: String,
    author: String,
    region: Region,
) -> BetterCoverCandidate {
    let clean = short_title(&title);
    if clean.is_empty() {
        return empty_candidate("apple", "Apple Books", "missing", "No title");
    }
    let term = if author.is_empty() {
        clean.to_owned()
    } else {
        format!("{clean} {author}")
    };
    let Ok(url) = Url::parse_with_params(
        "https://itunes.apple.com/search",
        &[
            ("term", term.as_str()),
            ("media", "audiobook"),
            ("entity", "audiobook"),
            ("country", region.apple_country()),
            ("limit", "10"),
        ],
    ) else {
        return empty_candidate("apple", "Apple Books", "error", "Invalid query");
    };
    let bytes = match cached_fetch(&cache_dir, apple_limiter(), url, MAX_JSON_BYTES).await {
        Ok(b) => b,
        Err(err) => return empty_candidate("apple", "Apple Books", "error", err),
    };
    let payload: serde_json::Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => return empty_candidate("apple", "Apple Books", "error", "Invalid response"),
    };
    let best_url = payload["results"].as_array().and_then(|rows| {
        rows.iter().find_map(|item| {
            let name = item["collectionName"]
                .as_str()
                .or_else(|| item["trackName"].as_str())?;
            let artist = item["artistName"].as_str().unwrap_or_default();
            if !is_matching_apple_book(name, artist, clean, &author) {
                return None;
            }
            let art = Url::parse(item["artworkUrl100"].as_str()?).ok()?;
            if webart::valid_host(&art).ok()?.ends_with(".mzstatic.com") {
                Url::parse(&art.as_str().replace("100x100bb", "3000x3000bb")).ok()
            } else {
                None
            }
        })
    });
    let Some(art_url) = best_url else {
        return empty_candidate("apple", "Apple Books", "missing", "Not found");
    };
    match cached_fetch(&cache_dir, apple_limiter(), art_url, webart::MAX_IMAGE).await {
        Ok(bytes) => store_and_preview_cover(&covers_dir, bytes, "apple", "Apple Books").await,
        Err(err) => empty_candidate("apple", "Apple Books", "error", err),
    }
}

async fn fetch_libro_cover(
    cache_dir: PathBuf,
    covers_dir: PathBuf,
    isbn: String,
) -> BetterCoverCandidate {
    let digits: String = isbn.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() != 13 {
        return empty_candidate("libro", "Libro.fm", "missing", "Needs ISBN-13");
    }
    let Ok(url) = Url::parse(&format!("https://covers.libro.fm/{digits}_1120.jpg")) else {
        return empty_candidate("libro", "Libro.fm", "error", "Invalid ISBN");
    };
    match cached_fetch(&cache_dir, apple_limiter(), url, webart::MAX_IMAGE).await {
        Ok(bytes) => store_and_preview_cover(&covers_dir, bytes, "libro", "Libro.fm").await,
        Err(err) if err.contains("403") || err.contains("404") => {
            empty_candidate("libro", "Libro.fm", "missing", "Not found")
        }
        Err(err) => empty_candidate("libro", "Libro.fm", "error", err),
    }
}

#[tauri::command]
pub async fn fetch_better_covers(
    app: AppHandle,
    title: String,
    author: String,
    asin: String,
    isbn: String,
    region: Option<String>,
) -> Result<Vec<BetterCoverCandidate>, String> {
    let base = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let cache_dir = base.join("cache").join("catalog");
    let covers_dir = base.join("covers");
    let region = Region::from_code(region.as_deref().unwrap_or("us"));

    let t_audible = tauri::async_runtime::spawn(fetch_audible_cover(
        cache_dir.clone(),
        covers_dir.clone(),
        asin.trim().to_ascii_uppercase(),
        region,
    ));
    let t_apple = tauri::async_runtime::spawn(fetch_apple_cover(
        cache_dir.clone(),
        covers_dir.clone(),
        title.trim().to_owned(),
        author.trim().to_owned(),
        region,
    ));
    let t_libro = tauri::async_runtime::spawn(fetch_libro_cover(
        cache_dir,
        covers_dir,
        isbn.trim().to_owned(),
    ));

    let audible = t_audible
        .await
        .unwrap_or_else(|e| empty_candidate("audible", "Audible", "error", e.to_string()));
    let apple = t_apple
        .await
        .unwrap_or_else(|e| empty_candidate("apple", "Apple Books", "error", e.to_string()));
    let libro = t_libro
        .await
        .unwrap_or_else(|e| empty_candidate("libro", "Libro.fm", "error", e.to_string()));

    Ok(vec![audible, apple, libro])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_asin_from_folder_and_file_names() {
        assert_eq!(
            extract_asin_from_text("Dune [B002V1OF70]"),
            Some("B002V1OF70".into())
        );
        assert_eq!(
            extract_asin_from_text("B00G3L6JMS - The Way of Kings"),
            Some("B00G3L6JMS".into())
        );
        // 10-letter all-alpha word must not be mistaken for an ASIN.
        assert_eq!(extract_asin_from_text("BLACKSMITH"), None);
        assert_eq!(
            extract_asin_from_path(Path::new("C:/Books/Dune [B002V1OF70]/track01.mp3")),
            Some("B002V1OF70".into())
        );
    }

    #[test]
    fn parses_bare_asin_isbn10_and_regional_audible_urls() {
        assert_eq!(
            parse_asin_or_url("b002v1of70"),
            Some(("B002V1OF70".into(), None))
        );
        assert_eq!(
            parse_asin_or_url("0441172717"),
            Some(("0441172717".into(), None))
        );
        assert_eq!(
            parse_asin_or_url("https://www.audible.co.uk/pd/Dune-Audiobook/B002V1OF70?qid=123"),
            Some(("B002V1OF70".into(), Some(Region::Uk)))
        );
        assert_eq!(
            parse_asin_or_url("audible.de/pd/Der-Wuestenplanet/B07TEST123"),
            Some(("B07TEST123".into(), Some(Region::De)))
        );
        assert_eq!(parse_asin_or_url("Dune Frank Herbert"), None);
    }

    #[test]
    fn filters_contributors_and_cleans_series_and_html_summary() {
        assert_eq!(
            only_authors(&[
                "Cixin Liu".into(),
                "Ken Liu - translator".into(),
                "Jane Doe — illustrator".into(),
            ]),
            vec!["Cixin Liu"]
        );
        assert_eq!(
            only_authors(&["John Joseph Adams - editor".into()]),
            vec!["John Joseph Adams"]
        );
        assert_eq!(normalize_series_position("Book 2.5"), "2.5");
        assert_eq!(normalize_series_position("3"), "3");
        assert_eq!(
            plain_text_summary("<p>Hello &amp; <b>world</b>!</p><br/><p>Second &quot;line&quot;.</p>"),
            "Hello & world!\n\nSecond \"line\"."
        );
    }

    #[test]
    fn matches_apple_books_by_short_title_and_author_surname() {
        assert!(is_matching_apple_book(
            "Dune: Dune Chronicles, Book 1 (Unabridged)",
            "Frank Herbert",
            "Dune",
            "Herbert, Frank"
        ));
        assert!(!is_matching_apple_book(
            "Dune Messiah",
            "Frank Herbert",
            "Dune",
            "Frank Herbert"
        ));
        assert!(!is_matching_apple_book(
            "Dune",
            "Someone Else",
            "Dune",
            "Frank Herbert"
        ));
    }

    #[test]
    fn deserializes_audnexus_book_payload() {
        let json = serde_json::json!({
            "asin": "B002V1OF70",
            "title": "Dune",
            "subtitle": "Dune Chronicles, Book 1",
            "authors": [{"name": "Frank Herbert"}, {"name": "Someone - foreword"}],
            "narrators": [{"name": "Scott Brick"}, {"name": "Orlagh Cassidy"}],
            "publisherName": "Macmillan Audio",
            "releaseDate": "2007-04-24T00:00:00.000Z",
            "language": "english",
            "runtimeLengthMin": 1262,
            "formatType": "unabridged",
            "genres": [
                {"name": "Science Fiction", "type": "genre"},
                {"name": "Space Opera", "type": "tag"}
            ],
            "seriesPrimary": {"name": "Dune Saga", "position": "Book 1"},
            "summary": "<p>Set on Arrakis.</p>",
            "image": "https://m.media-amazon.com/images/I/dune.jpg",
            "isbn": "9781427201430"
        });
        let book: AudnexusBook = serde_json::from_value(json).unwrap();
        let online = book.into_online_book();
        assert_eq!(online.asin, "B002V1OF70");
        assert_eq!(online.isbn, "9781427201430");
        assert_eq!(online.authors, vec!["Frank Herbert"]);
        assert_eq!(online.narrators, vec!["Scott Brick", "Orlagh Cassidy"]);
        assert_eq!(online.publisher, "Macmillan Audio");
        assert_eq!(online.year, "2007");
        assert_eq!(online.duration_seconds, Some(1262.0 * 60.0));
        assert_eq!(online.series_title, "Dune Saga");
        assert_eq!(online.series_part, "1");
        assert_eq!(online.genres, vec!["Science Fiction"]);
        assert_eq!(online.tags, vec!["Space Opera"]);
        assert_eq!(online.description, "Set on Arrakis.");
    }
}
