use super::{chapters, probe, process, workspace_error, Conversion, OutputFormat};
use lofty::config::{ParseOptions, ParsingMode, WriteOptions};
use lofty::file::AudioFile;
use lofty::id3::v2::{ExtendedTextFrame, Frame, FrameId, Id3v2Tag, TextInformationFrame};
use lofty::mpeg::MpegFile;
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::tag::Accessor;
use lofty::TextEncoding;
use mp4ameta::{Data, Fourcc, FreeformIdent, Img, MediaType, Tag as Mp4Tag};
use std::fs::{self, File};
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::AtomicBool;

const KEYW_IDENT: Fourcc = Fourcc(*b"keyw");
const DESC_IDENT: Fourcc = Fourcc(*b"desc");
const LDES_IDENT: Fourcc = Fourcc(*b"ldes");

// Audiobookshelf reads these iTunes/Audible freeform atoms first (`server/utils/prober.js`).
pub(crate) const SERIES_IDENT: FreeformIdent<'static> =
    FreeformIdent::new("com.apple.iTunes", "series");
pub(crate) const SERIES_PART_IDENT: FreeformIdent<'static> =
    FreeformIdent::new("com.apple.iTunes", "series-part");
pub(crate) const PUBLISHER_IDENT: FreeformIdent<'static> =
    FreeformIdent::new("com.apple.iTunes", "publisher");
pub(crate) const ASIN_IDENT: FreeformIdent<'static> =
    FreeformIdent::new("com.audible", "asin");
pub(crate) const ISBN_IDENT: FreeformIdent<'static> =
    FreeformIdent::new("com.apple.iTunes", "ISBN");

/// Apply extended audiobook tags (series, series-part, description, publisher, ASIN, ISBN)
/// and optional keyword cleanup after FFmpeg produces a converted or pass-through output file.
pub(crate) fn apply_post_conversion_tags(
    path: &Path,
    request: &Conversion,
    format: OutputFormat,
) -> Result<(), String> {
    let has_extended = !request.series_title.is_empty()
        || !request.series_part.is_empty()
        || !request.description.is_empty()
        || !request.publisher.is_empty()
        || !request.asin.is_empty()
        || !request.isbn.is_empty();

    match format {
        OutputFormat::M4b | OutputFormat::M4a => {
            if !has_extended && !request.clear_keyword_tags {
                return Ok(());
            }
            let mut tag = Mp4Tag::read_from_path(path).map_err(|error| {
                format!("Could not read MP4 tags from '{}': {error}", path.display())
            })?;
            apply_mp4_extended_tags(&mut tag, request);
            tag.write_to_path(path).map_err(|error| {
                format!("Could not update MP4 tags on '{}': {error}", path.display())
            })?;
            Ok(())
        }
        OutputFormat::Mp3 => {
            if !has_extended {
                return Ok(());
            }
            apply_mp3_extended_txxx(path, request)
        }
    }
}

fn apply_mp4_extended_tags(tag: &mut Mp4Tag, request: &Conversion) {
    if !request.series_title.is_empty() {
        tag.set_tv_show_name(&request.series_title);
        tag.set_data(SERIES_IDENT, Data::Utf8(request.series_title.clone()));
    }
    if !request.series_part.is_empty() {
        tag.set_data(SERIES_PART_IDENT, Data::Utf8(request.series_part.clone()));
    }
    if !request.description.is_empty() {
        tag.set_comment(&request.description);
        tag.set_data(DESC_IDENT, Data::Utf8(request.description.clone()));
        tag.set_data(LDES_IDENT, Data::Utf8(request.description.clone()));
    }
    if !request.publisher.is_empty() {
        tag.set_data(PUBLISHER_IDENT, Data::Utf8(request.publisher.clone()));
    }
    if !request.asin.is_empty() {
        tag.set_data(ASIN_IDENT, Data::Utf8(request.asin.clone()));
    }
    if !request.isbn.is_empty() {
        tag.set_data(ISBN_IDENT, Data::Utf8(request.isbn.clone()));
    }
    if request.clear_keyword_tags {
        tag.remove_data_of(&KEYW_IDENT);
    }
}

fn set_id3_txxx(tag: &mut Id3v2Tag, description: &str, value: &str) {
    tag.insert(Frame::UserText(ExtendedTextFrame::new(
        TextEncoding::UTF16,
        description.to_owned(),
        value.to_owned(),
    )));
}

fn apply_id3_extended_frames(tag: &mut Id3v2Tag, request: &Conversion) {
    if !request.series_title.is_empty() {
        tag.insert(Frame::Text(TextInformationFrame::new(
            FrameId::Valid(std::borrow::Cow::Borrowed("TIT1")),
            TextEncoding::UTF16,
            request.series_title.clone(),
        )));
        set_id3_txxx(tag, "SERIES", &request.series_title);
    }
    if !request.series_part.is_empty() {
        set_id3_txxx(tag, "SERIES-PART", &request.series_part);
    }
    if !request.publisher.is_empty() {
        tag.insert(Frame::Text(TextInformationFrame::new(
            FrameId::Valid(std::borrow::Cow::Borrowed("TPUB")),
            TextEncoding::UTF16,
            request.publisher.clone(),
        )));
    }
    if !request.asin.is_empty() {
        set_id3_txxx(tag, "ASIN", &request.asin);
    }
    if !request.isbn.is_empty() {
        set_id3_txxx(tag, "ISBN", &request.isbn);
    }
}

fn apply_mp3_extended_txxx(path: &Path, request: &Conversion) -> Result<(), String> {
    let mut file = File::open(path)
        .map_err(|error| format!("Could not open MP3 for tagging: {error}"))?;
    let mut mpeg = MpegFile::read_from(
        &mut file,
        ParseOptions::new()
            .read_properties(false)
            .parsing_mode(ParsingMode::Relaxed),
    )
    .map_err(|error| format!("Could not read MP3 tags: {error}"))?;
    drop(file);
    if mpeg.id3v2().is_none() {
        mpeg.set_id3v2(Id3v2Tag::default());
    }
    let tag = mpeg.id3v2_mut().ok_or("Could not initialize ID3v2 tag.")?;
    apply_id3_extended_frames(tag, request);
    mpeg.save_to_path(path, WriteOptions::new().use_id3v23(true))
        .map_err(|error| format!("Could not write MP3 tags: {error}"))
}

/// Atomically update metadata and optional cover art on a single `.m4b`, `.m4a`, or `.mp3` file
/// without re-encoding audio. Writes to a sibling temp file first and swaps atomically.
pub(crate) fn update_in_place(
    request: &Conversion,
    source: &Path,
    workspace: &Path,
    cancel: &AtomicBool,
) -> Result<(), String> {
    process::check_canceled(cancel)?;
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .ok_or("Update in place supports only M4B, M4A, and MP3 files.")?;
    if !matches!(ext.as_str(), "m4b" | "m4a" | "mp3") {
        return Err("Update in place supports only M4B, M4A, and MP3 files.".into());
    }

    let cover_image = match request.cover_path.as_deref() {
        Some(path) => Some(load_normalized_cover(Path::new(path), workspace, cancel)?),
        None => None,
    };
    let edited_chapters = if request.embedded_titles.is_empty() {
        None
    } else {
        let original = probe::probe_file(source, cancel)?;
        let mut embedded = [original.chapters];
        chapters::apply_embedded_titles(&mut embedded, &request.embedded_titles)?;
        let [chapters] = embedded;
        Some(chapters)
    };

    let parent = source
        .parent()
        .ok_or("Could not determine the source file's folder.")?;
    let mut staged = tempfile::Builder::new()
        .prefix(".audioforge-tag-")
        .suffix(&format!(".{ext}"))
        .tempfile_in(parent)
        .map_err(workspace_error)?;
    {
        let mut input = File::open(source)
            .map_err(|error| format!("Could not open '{}': {error}", source.display()))?;
        io::copy(&mut input, staged.as_file_mut())
            .map_err(|error| format!("Could not stage '{}': {error}", source.display()))?;
    }
    process::check_canceled(cancel)?;

    match ext.as_str() {
        "m4b" | "m4a" => {
            apply_mp4_tags(staged.path(), request, ext == "m4b", cover_image.as_ref())?
        }
        "mp3" => apply_mp3_tags(staged.path(), request, cover_image.as_ref())?,
        _ => unreachable!(),
    }

    if let Some(embedded) = edited_chapters {
        let renamed = tempfile::Builder::new()
            .prefix(".audioforge-chapters-")
            .suffix(&format!(".{ext}"))
            .tempfile_in(parent)
            .map_err(workspace_error)?;
        rewrite_chapter_titles(
            staged.path(),
            renamed.path(),
            &embedded,
            &ext,
            workspace,
            cancel,
        )?;
        staged = renamed;
    }

    process::check_canceled(cancel)?;
    staged.persist(source).map_err(|failure| {
        format!(
            "Could not save updated tags to '{}': {}",
            source.display(),
            failure.error
        )
    })?;
    Ok(())
}

fn rewrite_chapter_titles(
    input: &Path,
    output: &Path,
    embedded: &[chapters::SourceChapter],
    ext: &str,
    workspace: &Path,
    cancel: &AtomicBool,
) -> Result<(), String> {
    const TICKS: u32 = 1_000_000;
    let ticks = |seconds: f64| (seconds * f64::from(TICKS)).round() as u64;
    let timeline: Vec<_> = embedded
        .iter()
        .map(|chapter| chapters::Chapter {
            start: ticks(chapter.start_seconds),
            end: ticks(chapter.end_seconds),
            title: chapter.title.clone(),
        })
        .collect();
    let metadata = workspace.join("renamed-chapters.ffmeta");
    fs::write(&metadata, chapters::metadata(&timeline, TICKS)).map_err(workspace_error)?;
    let mut command = process::command("ffmpeg");
    command
        .args([
            "-v",
            "error",
            "-nostdin",
            "-y",
            "-xerror",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
        ])
        .arg(input)
        .args(["-f", "ffmetadata", "-i"])
        .arg(metadata)
        // FFmpeg regenerates the MP4 chapter data track from the replacement chapters.
        .args([
            "-map",
            "0",
            "-map",
            "-0:d?",
            "-map_metadata",
            "0",
            "-map_chapters",
            "1",
            "-c",
            "copy",
        ]);
    match ext {
        "mp3" => command.args(["-id3v2_version", "3", "-f", "mp3"]),
        "m4b" => command.args([
            "-metadata",
            "media_type=2",
            "-movflags",
            "+faststart",
            "-f",
            "ipod",
        ]),
        _ => command.args(["-movflags", "+faststart", "-f", "mp4"]),
    };
    command.arg(output).stdout(Stdio::null());
    process::run(&mut command, cancel, |_| {})?;
    let written = probe::probe_file(output, cancel)?.chapters;
    if written.len() != embedded.len()
        || written.iter().zip(embedded).any(|(a, b)| {
            a.title != b.title
                || (a.start_seconds - b.start_seconds).abs() > 0.002
                || (a.end_seconds - b.end_seconds).abs() > 0.002
        })
    {
        return Err("The output could not preserve the embedded chapter names and timing.".into());
    }
    Ok(())
}

enum CoverImage {
    Jpeg(Vec<u8>),
    Png(Vec<u8>),
}

/// Validate and normalize cover image to JPEG or PNG bytes (transcoding WebP via FFmpeg if needed).
fn load_normalized_cover(
    source: &Path,
    workspace: &Path,
    cancel: &AtomicBool,
) -> Result<CoverImage, String> {
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp") {
        return Err(format!(
            "Could not read the selected cover '{}'. Choose a JPEG, PNG, or WebP image.",
            source.display()
        ));
    }

    if ext == "webp" {
        let converted = workspace.join("cover-converted.jpg");
        let mut cmd = process::command("ffmpeg");
        cmd.args([
            "-v",
            "error",
            "-nostdin",
            "-y",
            "-xerror",
            "-protocol_whitelist",
            "file,pipe",
            "-f",
            "image2",
            "-pattern_type",
            "none",
            "-i",
        ])
        .arg(source)
        .args(["-frames:v", "1", "-c:v", "mjpeg", "-q:v", "2"])
        .arg(&converted)
        .stdout(Stdio::null());
        process::run(&mut cmd, cancel, |_| {})?;
        let bytes = fs::read(&converted).map_err(workspace_error)?;
        return Ok(CoverImage::Jpeg(bytes));
    }

    // Validate image decodes cleanly before embedding.
    let mut check = process::command("ffmpeg");
    check
        .args([
            "-v",
            "error",
            "-nostdin",
            "-xerror",
            "-abort_on",
            "empty_output",
            "-protocol_whitelist",
            "file,pipe",
            "-f",
            "image2",
            "-pattern_type",
            "none",
            "-i",
        ])
        .arg(source)
        .args(["-map", "0:v:0", "-frames:v", "1", "-f", "null", "-"])
        .stdout(Stdio::null());
    process::run(&mut check, cancel, |_| {}).map_err(|error| {
        format!(
            "Could not read the selected cover '{}'. {error}",
            source.display()
        )
    })?;

    let bytes = fs::read(source).map_err(|error| {
        format!(
            "Could not read the selected cover '{}'. {error}",
            source.display()
        )
    })?;
    if ext == "png" {
        Ok(CoverImage::Png(bytes))
    } else {
        Ok(CoverImage::Jpeg(bytes))
    }
}

fn apply_mp4_tags(
    path: &Path,
    request: &Conversion,
    is_m4b: bool,
    cover: Option<&CoverImage>,
) -> Result<(), String> {
    let mut tag = Mp4Tag::read_from_path(path).unwrap_or_default();

    if !request.title.is_empty() {
        tag.set_title(&request.title);
        tag.set_album(&request.title);
    }
    if !request.author.is_empty() {
        tag.set_artist(&request.author);
        tag.set_album_artist(&request.author);
    }
    if !request.genre.is_empty() {
        tag.set_genre(&request.genre);
    } else if request.clear_genre {
        tag.remove_genres();
    }
    if !request.narrator.is_empty() {
        tag.set_composer(&request.narrator);
    }
    if !request.year.is_empty() {
        tag.set_year(&request.year);
    }
    if is_m4b {
        tag.set_media_type(MediaType::AudioBook);
    }
    apply_mp4_extended_tags(&mut tag, request);
    if let Some(cover) = cover {
        let img = match cover {
            CoverImage::Jpeg(bytes) => Img::jpeg(bytes.clone()),
            CoverImage::Png(bytes) => Img::png(bytes.clone()),
        };
        tag.set_artwork(img);
    }

    tag.write_to_path(path)
        .map_err(|error| format!("Could not write MP4 tags: {error}"))
}

fn apply_mp3_tags(
    path: &Path,
    request: &Conversion,
    cover: Option<&CoverImage>,
) -> Result<(), String> {
    let mut file = File::open(path)
        .map_err(|error| format!("Could not open MP3 for tagging: {error}"))?;
    let mut mpeg = MpegFile::read_from(
        &mut file,
        ParseOptions::new()
            .read_properties(false)
            .parsing_mode(ParsingMode::Relaxed),
    )
    .map_err(|error| format!("Could not read MP3 tags: {error}"))?;
    drop(file);

    if mpeg.id3v2().is_none() {
        mpeg.set_id3v2(Id3v2Tag::default());
    }
    let tag = mpeg
        .id3v2_mut()
        .ok_or("Could not initialize ID3v2 tag.")?;

    if !request.title.is_empty() {
        tag.set_title(request.title.clone());
        tag.set_album(request.title.clone());
    }
    if !request.author.is_empty() {
        tag.set_artist(request.author.clone());
        tag.insert(Frame::Text(TextInformationFrame::new(
            FrameId::Valid(std::borrow::Cow::Borrowed("TPE2")),
            TextEncoding::UTF16,
            request.author.clone(),
        )));
    }
    if !request.genre.is_empty() {
        tag.set_genre(request.genre.clone());
    }
    if !request.narrator.is_empty() {
        tag.insert(Frame::Text(TextInformationFrame::new(
            FrameId::Valid(std::borrow::Cow::Borrowed("TCOM")),
            TextEncoding::UTF16,
            request.narrator.clone(),
        )));
    }
    if !request.description.is_empty() {
        tag.set_comment(request.description.clone());
    }
    if !request.year.is_empty() {
        if let Ok(year) = request.year.trim().parse::<u32>() {
            tag.set_year(year);
        }
    }
    apply_id3_extended_frames(tag, request);
    if let Some(cover) = cover {
        tag.remove_picture_type(PictureType::CoverFront);
        let (mime, bytes) = match cover {
            CoverImage::Jpeg(bytes) => (MimeType::Jpeg, bytes.clone()),
            CoverImage::Png(bytes) => (MimeType::Png, bytes.clone()),
        };
        tag.insert_picture(Picture::new_unchecked(
            PictureType::CoverFront,
            Some(mime),
            None,
            bytes,
        ));
    }

    if request.clear_genre && request.genre.is_empty() {
        if let Some(id3v2) = mpeg.id3v2_mut() {
            id3v2.remove_genre();
        }
        if let Some(id3v1) = mpeg.id3v1_mut() {
            id3v1.remove_genre();
        }
        if let Some(ape) = mpeg.ape_mut() {
            ape.remove_genre();
        }
    }

    mpeg.save_to_path(path, WriteOptions::new().use_id3v23(true))
        .map_err(|error| format!("Could not write MP3 tags: {error}"))
}

#[allow(dead_code)]
pub(crate) fn set_mp4_keyword_for_test(path: &Path, keyword: &str) -> Result<(), String> {
    let mut tag = Mp4Tag::read_from_path(path).unwrap_or_default();
    tag.set_data(KEYW_IDENT, Data::Utf8(keyword.to_owned()));
    tag.write_to_path(path).map_err(|e| e.to_string())
}
