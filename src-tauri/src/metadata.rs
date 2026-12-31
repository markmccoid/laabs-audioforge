use crate::engine::chapters::{self, EmbeddedChapter, SourceChapter};
use crate::engine::process::command;
use base64::{engine::general_purpose::STANDARD, Engine};
use lofty::{config::ParseOptions, file::TaggedFileExt, probe::Probe as LoftyProbe};
use mp4ameta::{Fourcc, FreeformIdent, Tag as Mp4Tag};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookMetadata {
    title: String,
    author: String,
    genre: String,
    narrator: String,
    year: String,
    series_title: String,
    series_part: String,
    description: String,
    publisher: String,
    asin: String,
    isbn: String,
    duration: f64,
    chapter_count: usize,
    audio_files: Vec<AudioFileDetails>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookCover {
    image: String,
    source: &'static str,
    width: Option<u32>,
    height: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverPreview {
    image: String,
    width: Option<u32>,
    height: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioFileDetails {
    file: String,
    duration: Option<f64>,
    size_bytes: Option<u64>,
    codec: Option<String>,
    bitrate_bps: Option<u64>,
    sample_rate_hz: Option<u32>,
    channels: Option<u32>,
    created_at: Option<u64>,
    modified_at: Option<u64>,
    chapters: Vec<SourceChapter>,
}

#[derive(Deserialize)]
struct Probe {
    #[serde(default)]
    format: TagsAndDuration,
    #[serde(default)]
    streams: Vec<Stream>,
    #[serde(default)]
    chapters: Vec<EmbeddedChapter>,
}

#[derive(Default, Deserialize)]
struct TagsAndDuration {
    duration: Option<String>,
    #[serde(default)]
    tags: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct Stream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    bit_rate: Option<String>,
    sample_rate: Option<String>,
    channels: Option<u32>,
    #[serde(flatten)]
    info: TagsAndDuration,
}

#[tauri::command]
pub async fn inspect_book(files: Vec<String>) -> Result<BookMetadata, String> {
    tauri::async_runtime::spawn_blocking(move || inspect(&files))
        .await
        .map_err(|error| error.to_string())?
}

fn inspect(files: &[String]) -> Result<BookMetadata, String> {
    if files.is_empty() {
        return Err("Add at least one audio file to inspect.".into());
    }

    let mut metadata = BookMetadata::default();
    let mut album = String::new();
    for file in files {
        let path =
            std::path::absolute(file).map_err(|error| format!("Could not read {file}: {error}"))?;
        let probe = probe(&path)?;
        let audio = probe
            .streams
            .iter()
            .find(|stream| stream.codec_type.as_deref() == Some("audio"))
            .ok_or_else(|| format!("{} does not contain audio.", path.display()))?;

        let tags = [&probe.format.tags, &audio.info.tags];
        fill_tag(&mut metadata.title, &tags, &["title"]);
        fill_tag(&mut album, &tags, &["album"]);
        fill_tag(
            &mut metadata.author,
            &tags,
            &["author", "album_artist", "albumartist", "artist"],
        );
        fill_tag(&mut metadata.genre, &tags, &["genre"]);
        fill_tag(
            &mut metadata.narrator,
            &tags,
            &[
                "narrator",
                "narrated_by",
                "narrated by",
                "performer",
                "composer",
            ],
        );
        fill_tag(&mut metadata.year, &tags, &["year", "date"]);
        fill_tag(
            &mut metadata.series_title,
            &tags,
            &["series", "show", "grouping", "contentgroup", "tit1"],
        );
        fill_tag(
            &mut metadata.series_part,
            &tags,
            &["series-part", "series_part", "seriespart"],
        );
        fill_tag(
            &mut metadata.description,
            &tags,
            &["synopsis", "ldes", "description", "desc", "comment"],
        );
        fill_tag(&mut metadata.publisher, &tags, &["publisher", "tpub"]);
        fill_tag(
            &mut metadata.asin,
            &tags,
            &["asin", "audible_asin", "com.audible.asin"],
        );
        fill_tag(&mut metadata.isbn, &tags, &["isbn"]);
        fill_mp4_extended_tags(&path, &mut metadata);
        if metadata.asin.is_empty() {
            if let Some(asin) = crate::catalog::extract_asin_from_path(&path) {
                metadata.asin = asin;
            }
        }
        let duration = [
            audio.info.duration.as_deref(),
            probe.format.duration.as_deref(),
        ]
        .into_iter()
        .flatten()
        .filter_map(|duration| duration.parse::<f64>().ok())
        .find(|duration| duration.is_finite() && *duration > 0.0);
        metadata.duration += duration.unwrap_or_default();
        let chapters = chapters::normalize(probe.chapters);
        metadata.chapter_count += chapters.len();
        let stat = fs::metadata(&path).ok();
        metadata.audio_files.push(AudioFileDetails {
            file: file.clone(),
            duration,
            size_bytes: stat.as_ref().map(fs::Metadata::len),
            codec: audio.codec_name.clone(),
            bitrate_bps: audio
                .bit_rate
                .as_deref()
                .and_then(|rate| rate.parse::<u64>().ok())
                .filter(|&rate| rate > 0),
            sample_rate_hz: audio
                .sample_rate
                .as_deref()
                .and_then(|rate| rate.parse::<u32>().ok())
                .filter(|&rate| rate > 0),
            channels: audio.channels.filter(|&count| count > 0),
            created_at: stat.as_ref().and_then(|stat| timestamp_ms(stat.created())),
            modified_at: stat.as_ref().and_then(|stat| timestamp_ms(stat.modified())),
            chapters,
        });
    }

    if files.len() > 1 || metadata.title.is_empty() {
        metadata.title = album;
    }
    if let Some(year) = metadata.year.get(..4) {
        if year.bytes().all(|byte| byte.is_ascii_digit()) {
            metadata.year.truncate(4);
        }
    }
    Ok(metadata)
}

fn timestamp_ms(time: std::io::Result<std::time::SystemTime>) -> Option<u64> {
    time.ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

fn fill_tag(target: &mut String, tags: &[&BTreeMap<String, String>], names: &[&str]) {
    if !target.is_empty() {
        return;
    }
    if let Some(value) = names.iter().find_map(|name| {
        tags.iter().find_map(|tags| {
            tags.iter()
                .filter(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.trim())
                .find(|value| !value.is_empty())
        })
    }) {
        target.push_str(value);
    }
}

fn fill_mp4_extended_tags(path: &Path, metadata: &mut BookMetadata) {
    let is_mp4 = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "m4b" | "m4a" | "mp4"));
    if !is_mp4 {
        return;
    }
    let needs_any = metadata.series_title.is_empty()
        || metadata.series_part.is_empty()
        || metadata.description.is_empty()
        || metadata.publisher.is_empty()
        || metadata.asin.is_empty()
        || metadata.isbn.is_empty();
    if !needs_any {
        return;
    }
    let Ok(tag) = Mp4Tag::read_from_path(path) else {
        return;
    };
    let read_freeform = |idents: &[FreeformIdent<'static>]| -> Option<String> {
        idents.iter().find_map(|ident| {
            tag.strings_of(ident)
                .map(str::trim)
                .find(|value| !value.is_empty())
                .map(ToOwned::to_owned)
        })
    };
    if metadata.series_title.is_empty() {
        if let Some(value) =
            read_freeform(&[FreeformIdent::new("com.apple.iTunes", "series")])
        {
            metadata.series_title = value;
        }
    }
    if metadata.series_part.is_empty() {
        if let Some(value) =
            read_freeform(&[FreeformIdent::new("com.apple.iTunes", "series-part")])
        {
            metadata.series_part = value;
        }
    }
    if metadata.description.is_empty() {
        for ident in [Fourcc(*b"ldes"), Fourcc(*b"desc")] {
            if let Some(value) = tag
                .strings_of(&ident)
                .map(str::trim)
                .find(|value| !value.is_empty())
            {
                metadata.description = value.to_owned();
                break;
            }
        }
    }
    if metadata.publisher.is_empty() {
        if let Some(value) =
            read_freeform(&[FreeformIdent::new("com.apple.iTunes", "publisher")])
        {
            metadata.publisher = value;
        }
    }
    if metadata.asin.is_empty() {
        if let Some(value) = read_freeform(&[
            FreeformIdent::new("com.audible", "asin"),
            FreeformIdent::new("com.apple.iTunes", "ASIN"),
            FreeformIdent::new("com.apple.iTunes", "AUDIBLE_ASIN"),
        ]) {
            metadata.asin = value;
        }
    }
    if metadata.isbn.is_empty() {
        if let Some(value) = read_freeform(&[
            FreeformIdent::new("com.apple.iTunes", "ISBN"),
            FreeformIdent::new("com.apple.iTunes", "isbn"),
        ]) {
            metadata.isbn = value;
        }
    }
}

fn probe(path: &Path) -> Result<Probe, String> {
    let output = command("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,duration,bit_rate,sample_rate,channels:stream_tags:format=duration:format_tags:chapter=start_time,end_time:chapter_tags",
            "-of",
            "json",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
        ])
        .arg(path)
        .output()
        .map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                "Could not find FFprobe. Install FFmpeg and make sure it is on PATH.".into()
            } else {
                format!("Could not start FFprobe: {error}")
            }
        })?;
    if !output.status.success() {
        return Err(format!(
            "Could not read {}: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("Could not read metadata for {}: {error}", path.display()))
}

#[tauri::command]
pub async fn read_book_cover(files: Vec<String>) -> Result<Option<BookCover>, String> {
    tauri::async_runtime::spawn_blocking(move || read_cover(&files))
        .await
        .map_err(|error| error.to_string())
}

fn read_cover(files: &[String]) -> Option<BookCover> {
    for file in files {
        let Ok(path) = std::path::absolute(file) else {
            continue;
        };
        if let Some((image, dims)) = embedded_cover(&path) {
            return Some(BookCover {
                image,
                source: "embedded",
                width: dims.map(|(w, _)| w),
                height: dims.map(|(_, h)| h),
            });
        }
    }
    sidecar_candidates(files).iter().find_map(|path| {
        let image = thumbnail(path, "0:v:0")?;
        let dims = image_dimensions_from_file(path);
        Some(BookCover {
            image,
            source: "folder",
            width: dims.map(|(w, _)| w),
            height: dims.map(|(_, h)| h),
        })
    })
}

fn embedded_cover(path: &Path) -> Option<(String, Option<(u32, u32)>)> {
    // Read only tags. Small JPEG and PNG covers can go straight to the webview.
    let tagged = LoftyProbe::open(path)
        .and_then(|probe| Ok(probe.guess_file_type()?))
        .and_then(|probe| {
            probe
                .options(ParseOptions::new().read_properties(false))
                .read()
        });
    if let Ok(tagged) = &tagged {
        let mut pictures = tagged.tags().iter().flat_map(|tag| tag.pictures());
        let picture = pictures.next()?;
        let bytes = picture.data();
        let dims = image_dimensions(bytes);
        if bytes.len() <= 256 * 1024 {
            let mime = if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
                Some("image/jpeg")
            } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                Some("image/png")
            } else {
                None
            };
            if let Some(mime) = mime {
                return Some((format!("data:{mime};base64,{}", STANDARD.encode(bytes)), dims));
            }
        }
        return ffmpeg_embedded_cover(path).map(|(img, probe_dims)| (img, dims.or(probe_dims)));
    }
    ffmpeg_embedded_cover(path)
}

fn ffmpeg_embedded_cover(path: &Path) -> Option<(String, Option<(u32, u32)>)> {
    #[derive(Deserialize)]
    struct CoverStreams {
        streams: Vec<CoverStream>,
    }

    #[derive(Deserialize)]
    struct CoverStream {
        index: u32,
        width: Option<u32>,
        height: Option<u32>,
        disposition: CoverDisposition,
    }

    #[derive(Deserialize)]
    struct CoverDisposition {
        attached_pic: u8,
    }

    let output = command("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v",
            "-show_entries",
            "stream=index,width,height:stream_disposition=attached_pic",
            "-of",
            "json",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
        ])
        .arg(path)
        .output()
        .ok()?;
    let probe: CoverStreams = serde_json::from_slice(&output.stdout).ok()?;
    probe
        .streams
        .iter()
        .filter(|stream| stream.disposition.attached_pic == 1)
        .find_map(|stream| {
            let image = thumbnail(path, &format!("0:{}", stream.index))?;
            let dims = stream.width.zip(stream.height).filter(|&(w, h)| w > 0 && h > 0);
            Some((image, dims))
        })
}

#[tauri::command]
pub async fn preview_cover(path: String) -> Result<CoverPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let image = Path::new(&path);
        let supported = image.extension().is_some_and(|ext| {
            ["jpg", "jpeg", "png", "webp"]
                .iter()
                .any(|name| ext.eq_ignore_ascii_case(name))
        });
        if !supported || !image.is_absolute() || !image.is_file() {
            return Err("Choose an available JPEG, PNG or WebP cover.".to_owned());
        }
        let dims = image_dimensions_from_file(image);
        let data_uri = thumbnail(image, "0:v:0")
            .ok_or_else(|| "Unable to read this image. Choose a different cover.".to_owned())?;
        Ok(CoverPreview {
            image: data_uri,
            width: dims.map(|(w, _)| w),
            height: dims.map(|(_, h)| h),
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

fn image_dimensions_from_file(path: &Path) -> Option<(u32, u32)> {
    let bytes = fs::read(path).ok()?;
    image_dimensions(&bytes)
}

/// Fast header-only dimension parser for PNG, JPEG, and WebP images.
pub(crate) fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") && &bytes[12..16] == b"IHDR" {
        let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return (w > 0 && h > 0).then_some((w, h));
    }
    if bytes.len() >= 4 && bytes.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2;
        while i + 4 <= bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xFF {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if matches!(marker, 0x01 | 0xD0..=0xD8) {
                continue;
            }
            if i + 2 > bytes.len() {
                break;
            }
            let len = usize::from(u16::from_be_bytes([bytes[i], bytes[i + 1]]));
            if len < 2 || i + len > bytes.len() {
                break;
            }
            if matches!(
                marker,
                0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
            ) && len >= 7
            {
                let h = u32::from(u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]));
                let w = u32::from(u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]));
                return (w > 0 && h > 0).then_some((w, h));
            }
            i += len;
        }
        return None;
    }
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        match &bytes[12..16] {
            b"VP8X" => {
                let w = 1 + (u32::from(bytes[24]) | (u32::from(bytes[25]) << 8) | (u32::from(bytes[26]) << 16));
                let h = 1 + (u32::from(bytes[27]) | (u32::from(bytes[28]) << 8) | (u32::from(bytes[29]) << 16));
                return Some((w, h));
            }
            b"VP8 " if bytes[23..26] == [0x9D, 0x01, 0x2A] => {
                let w = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF);
                let h = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF);
                return (w > 0 && h > 0).then_some((w, h));
            }
            b"VP8L" if bytes[20] == 0x2F => {
                let bits = u32::from_le_bytes(bytes[21..25].try_into().ok()?);
                let w = (bits & 0x3FFF) + 1;
                let h = ((bits >> 14) & 0x3FFF) + 1;
                return Some((w, h));
            }
            _ => return None,
        }
    }
    None
}

pub(crate) fn thumbnail(path: &Path, stream: &str) -> Option<String> {
    let output = command("ffmpeg")
        .args([
            "-v",
            "error",
            "-filter_threads",
            "1",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
        ])
        .arg(path)
        .args([
            "-map",
            stream,
            "-frames:v",
            "1",
            "-vf",
            "scale=384:384:force_original_aspect_ratio=decrease",
            "-c:v",
            "mjpeg",
            "-q:v",
            "4",
            "-f",
            "image2pipe",
            "pipe:1",
        ])
        .output()
        .ok()?;
    if output.status.success() && output.stdout.starts_with(&[0xFF, 0xD8]) {
        Some(format!(
            "data:image/jpeg;base64,{}",
            STANDARD.encode(output.stdout)
        ))
    } else {
        None
    }
}

pub fn sidecar_cover(files: &[String]) -> Option<PathBuf> {
    sidecar_candidates(files).into_iter().next()
}

fn sidecar_candidates(files: &[String]) -> Vec<PathBuf> {
    let mut folders = BTreeMap::<PathBuf, (usize, HashSet<String>)>::new();
    for (index, file) in files.iter().enumerate() {
        let Ok(path) = std::path::absolute(file) else {
            continue;
        };
        if let (Some(folder), Some(stem)) = (path.parent(), path.file_stem()) {
            folders
                .entry(folder.to_owned())
                .or_insert_with(|| (index, HashSet::new()))
                .1
                .insert(stem.to_string_lossy().to_lowercase());
        }
    }

    let common = folders.keys().next().and_then(|first| {
        first
            .ancestors()
            .find(|folder| {
                folder.parent().is_some() && folders.keys().all(|path| path.starts_with(folder))
            })
            .map(Path::to_owned)
    });
    if let Some(folder) = &common {
        folders.entry(folder.clone()).or_default();
    }

    let mut candidates = Vec::new();
    for (folder, (index, stems)) in folders {
        let Ok(entries) = fs::read_dir(&folder) else {
            continue;
        };
        let folder_name = folder
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase());
        for entry in entries.flatten() {
            let path = entry.path();
            let extension = path.extension().and_then(|value| value.to_str());
            if !extension.is_some_and(|extension| {
                ["jpg", "jpeg", "png", "webp"]
                    .iter()
                    .any(|allowed| extension.eq_ignore_ascii_case(allowed))
            }) || !entry.file_type().is_ok_and(|kind| kind.is_file())
            {
                continue;
            }
            let stem = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            let priority = if stems.contains(&stem) {
                0
            } else {
                match stem.as_str() {
                    "cover" => 1,
                    name if Some(name) == folder_name.as_deref() => 2,
                    "folder" => 3,
                    "front" => 4,
                    "artwork" => 5,
                    _ => continue,
                }
            };
            candidates.push((priority, Some(&folder) != common.as_ref(), index, path));
        }
    }
    candidates.sort_unstable();
    candidates.into_iter().map(|(_, _, _, path)| path).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_png_and_jpeg_dimensions() {
        let mut png = Vec::new();
        png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&1400u32.to_be_bytes());
        png.extend_from_slice(&1400u32.to_be_bytes());
        assert_eq!(image_dimensions(&png), Some((1400, 1400)));

        let jpeg = [
            0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x03, 0x20, 0x02, 0x58, 0x03, 0x01, 0x11,
            0x00, 0xFF, 0xD9,
        ];
        assert_eq!(image_dimensions(&jpeg), Some((600, 800)));
        assert_eq!(image_dimensions(b"not an image"), None);
    }

    #[test]
    fn reads_case_insensitive_tags_in_preference_order() {
        let format = BTreeMap::from([
            ("ARTIST".into(), "Performer".into()),
            ("ALBUM_ARTIST".into(), "  ".into()),
        ]);
        let audio = BTreeMap::from([("album_artist".into(), " Author ".into())]);
        let mut author = String::new();
        fill_tag(&mut author, &[&format, &audio], &["album_artist", "artist"]);
        assert_eq!(author, "Author");
    }

    #[test]
    fn matches_sidecar_stems_and_parent_folder_covers() {
        let temp = tempfile::tempdir().unwrap();
        let first = temp.path().join("Disc 1");
        let second = temp.path().join("Disc 2");
        fs::create_dir(&first).unwrap();
        fs::create_dir(&second).unwrap();
        let files = [
            first.join("Chäpter One.mp3"),
            second.join("Chapter Two.mp3"),
        ]
        .map(|path| path.to_string_lossy().into_owned());
        let matching = first.join("CHÄPTER ONE.PNG");
        let cover = temp.path().join("COVER.JpG");
        for path in [
            &matching,
            &cover,
            &second.join("Other Book.jpeg"),
            &first.join("front.webp"),
        ] {
            fs::write(path, []).unwrap();
        }
        assert_eq!(sidecar_cover(&files), Some(matching.clone()));
        fs::remove_file(matching).unwrap();
        assert_eq!(sidecar_cover(&files), Some(cover));
    }

    #[test]
    #[ignore = "requires FFmpeg and FFprobe on PATH"]
    fn inspect_multiple_tracks_and_folder_art() {
        let temp = tempfile::tempdir().unwrap();
        let mut files = Vec::new();
        for name in ["Opening", "Closing"] {
            let path = temp.path().join(format!("{name}.flac"));
            let status = command("ffmpeg")
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=duration=1",
                    "-metadata",
                    "album=Recorded Book",
                    "-metadata",
                    &format!("title={name}"),
                ])
                .arg(&path)
                .status()
                .unwrap();
            assert!(status.success());
            files.push(path.to_string_lossy().into_owned());
        }
        let status = command("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=512x512",
                "-frames:v",
                "1",
                "-threads",
                "1",
                "-update",
                "1",
            ])
            .arg(temp.path().join("Cover.jpg"))
            .status()
            .unwrap();
        assert!(status.success());

        let data = inspect(&files).unwrap();
        assert_eq!(data.title, "Recorded Book");
        assert_eq!(data.chapter_count, 0);
        assert!((data.duration - 2.0).abs() < 0.1);
        for details in &data.audio_files {
            assert_eq!(details.duration, Some(1.0));
            assert!(details.size_bytes.is_some_and(|size| size > 0));
            assert_eq!(details.codec.as_deref(), Some("flac"));
            assert_eq!(details.sample_rate_hz, Some(44_100));
            assert_eq!(details.channels, Some(1));
        }
        let cover = read_cover(&files).unwrap();
        assert_eq!(cover.source, "folder");
        assert!(cover.image.starts_with("data:image/jpeg;base64,/9j/"));
    }

    #[test]
    #[ignore = "requires FFmpeg on PATH"]
    fn reads_small_embedded_covers_without_probing_later_tracks() {
        let temp = tempfile::tempdir().unwrap();
        let cover_path = temp.path().join("cover.png");
        assert!(command("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=64x64",
                "-frames:v",
                "1",
                "-threads",
                "1",
                "-update",
                "1",
            ])
            .arg(&cover_path)
            .status()
            .unwrap()
            .success());
        let cover_data = STANDARD.encode(fs::read(&cover_path).unwrap());
        for ext in ["mp3", "m4b"] {
            let book = temp.path().join(format!("Book.{ext}"));
            assert!(command("ffmpeg")
                .args(["-v", "error", "-f", "lavfi", "-i", "sine=duration=1", "-i"])
                .arg(&cover_path)
                .args([
                    "-map",
                    "0:a",
                    "-map",
                    "1:v",
                    "-c:v",
                    "copy",
                    "-disposition:v",
                    "attached_pic"
                ])
                .arg(&book)
                .status()
                .unwrap()
                .success());
            let files = [
                book.to_string_lossy().into_owned(),
                temp.path()
                    .join("unavailable.mp3")
                    .to_string_lossy()
                    .into_owned(),
            ];
            let artwork = read_cover(&files).unwrap();
            assert_eq!(artwork.source, "embedded");
            assert_eq!(artwork.image, format!("data:image/png;base64,{cover_data}"));
        }
    }

    #[test]
    #[ignore = "requires AUDIOFORGE_SAMPLE_DIR with the sample books and FFmpeg on PATH"]
    fn inspect_real_audiobook() {
        let root = std::env::var("AUDIOFORGE_SAMPLE_DIR").unwrap();
        let book = crate::library::collect_book_files(root)
            .unwrap()
            .into_iter()
            .find(|file| {
                file.ends_with("The Fourth Phase of Water Beyond Solid, Liquid, and Vapor.m4b")
            })
            .expect("The Fourth Phase of Water sample should be present");
        let files = [book];
        let data = serde_json::to_value(inspect(&files).unwrap()).unwrap();
        assert_eq!(
            data["title"],
            "The Fourth Phase of Water: Beyond Solid, Liquid, and Vapor"
        );
        assert_eq!(data["author"], "Gerald H. Pollack");
        assert_eq!(data["narrator"], "Keith Sellon-Wright");
        assert_eq!(data["year"], "2019");
        assert_eq!(data["genre"], "Audiobook");
        assert_eq!(data["chapterCount"], 19);
        assert!((data["duration"].as_f64().unwrap() - 41_286.10).abs() < 1.0);
        let cover = read_cover(&files).unwrap();
        assert_eq!(cover.source, "embedded");
        assert!(cover.image.starts_with("data:image/"));
    }
}
