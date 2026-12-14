use super::{chapters, probe, process, workspace_error, Conversion};
use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe as LoftyProbe;
use lofty::tag::{Accessor, ItemKey, Tag, TagType};
use mp4ameta::{Data, Fourcc, Img, MediaType, Tag as Mp4Tag};
use std::fs::{self, File};
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::AtomicBool;

const KEYW_IDENT: Fourcc = Fourcc(*b"keyw");

/// Remove iTunes/podcast `keyw` atoms from an M4B/M4A file in place using native Rust (`mp4ameta`).
pub(crate) fn clear_mp4_keyword_tags(path: &Path) -> Result<(), String> {
    let mut tag = Mp4Tag::read_from_path(path)
        .map_err(|error| format!("Could not read MP4 tags from '{}': {error}", path.display()))?;
    if tag.data_of(&KEYW_IDENT).next().is_none() {
        return Ok(());
    }
    tag.remove_data_of(&KEYW_IDENT);
    tag.write_to_path(path)
        .map_err(|error| format!("Could not update MP4 tags on '{}': {error}", path.display()))?;
    Ok(())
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
    if !request.series_title.is_empty() {
        tag.set_tv_show_name(&request.series_title);
    }
    if !request.series_part.is_empty() {
        if let Ok(disc) = request.series_part.trim().parse::<u16>() {
            tag.set_disc_number(disc);
        }
    }
    if !request.description.is_empty() {
        tag.set_comment(&request.description);
    }
    if !request.year.is_empty() {
        tag.set_year(&request.year);
    }
    if is_m4b {
        tag.set_media_type(MediaType::AudioBook);
    }
    if request.clear_keyword_tags {
        tag.remove_data_of(&KEYW_IDENT);
    }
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
    let mut tagged = LoftyProbe::open(path)
        .map_err(|error| format!("Could not open MP3 for tagging: {error}"))?
        .guess_file_type()
        .map_err(|error| format!("Could not detect MP3 format: {error}"))?
        .read()
        .map_err(|error| format!("Could not read MP3 tags: {error}"))?;

    if tagged.tag(TagType::Id3v2).is_none() {
        tagged.insert_tag(Tag::new(TagType::Id3v2));
    }
    let tag = tagged
        .tag_mut(TagType::Id3v2)
        .ok_or("Could not initialize ID3v2 tag.")?;

    if !request.title.is_empty() {
        tag.set_title(request.title.clone());
        tag.set_album(request.title.clone());
    }
    if !request.author.is_empty() {
        tag.set_artist(request.author.clone());
        tag.insert_text(ItemKey::AlbumArtist, request.author.clone());
    }
    if !request.genre.is_empty() {
        tag.set_genre(request.genre.clone());
    }
    if !request.narrator.is_empty() {
        tag.insert_text(ItemKey::Composer, request.narrator.clone());
    }
    if !request.series_title.is_empty() {
        tag.insert_text(ItemKey::ContentGroup, request.series_title.clone());
    }
    if !request.series_part.is_empty() {
        if let Ok(disc) = request.series_part.trim().parse::<u32>() {
            tag.set_disk(disc);
        }
    }
    if !request.description.is_empty() {
        tag.set_comment(request.description.clone());
    }
    if !request.year.is_empty() {
        if let Ok(year) = request.year.trim().parse::<u32>() {
            tag.set_year(year);
        }
    }
    if let Some(cover) = cover {
        tag.remove_picture_type(PictureType::CoverFront);
        let (mime, bytes) = match cover {
            CoverImage::Jpeg(bytes) => (MimeType::Jpeg, bytes.clone()),
            CoverImage::Png(bytes) => (MimeType::Png, bytes.clone()),
        };
        tag.push_picture(Picture::new_unchecked(
            PictureType::CoverFront,
            Some(mime),
            None,
            bytes,
        ));
    }

    if request.clear_genre && request.genre.is_empty() {
        for kind in [TagType::Id3v2, TagType::Id3v1, TagType::Ape] {
            if let Some(tag) = tagged.tag_mut(kind) {
                tag.remove_key(&ItemKey::Genre);
            }
        }
    }

    tagged
        .save_to_path(path, WriteOptions::new().use_id3v23(true))
        .map_err(|error| format!("Could not write MP3 tags: {error}"))
}

#[allow(dead_code)]
pub(crate) fn set_mp4_keyword_for_test(path: &Path, keyword: &str) -> Result<(), String> {
    let mut tag = Mp4Tag::read_from_path(path).unwrap_or_default();
    tag.set_data(KEYW_IDENT, Data::Utf8(keyword.to_owned()));
    tag.write_to_path(path).map_err(|e| e.to_string())
}
