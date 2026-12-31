use super::*;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{atomic::Ordering, Mutex};

fn ffmpeg_sample(path: &Path, sample: &str, options: &[&str]) {
    let output = process::command("ffmpeg")
        .args(["-v", "error", "-y", "-f", "lavfi", "-i", sample])
        .args(options)
        .arg(path)
        .output()
        .expect("FFmpeg must be available on PATH");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn inspect(path: &Path) -> Value {
    let output = process::command("ffprobe")
        .args([
            "-v",
            "error",
            "-of",
            "json",
            "-show_format",
            "-show_chapters",
            "-show_streams",
            "-i",
        ])
        .arg(path)
        .output()
        .expect("ffprobe must be available on PATH");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn request(files: &[&Path], output: &Path, chapter_names: &[&str]) -> Conversion {
    Conversion {
        files: files
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect(),
        output: output.to_string_lossy().into_owned(),
        title: "The Book = #1".into(),
        author: "Ana & Co.".into(),
        genre: "Fiction".into(),
        narrator: String::new(),
        year: String::new(),
        quality: "Adaptive · Balanced".into(),
        chapters: chapter_names.iter().map(|title| (*title).into()).collect(),
        chapter_plan: None,
        companions: Vec::new(),
        cover_path: None,
        ..Conversion::default()
    }
}

fn one_source() -> (tempfile::TempDir, PathBuf) {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("Read me.wav");
    ffmpeg_sample(&source, "sine=duration=1:sample_rate=16000", &[]);
    (directory, source)
}

fn assert_no_workspace(directory: &Path) {
    assert!(fs::read_dir(directory).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".audioforge-")
    }));
}

fn chapter_time(chapter: &Value, key: &str) -> f64 {
    chapter[key].as_str().unwrap().parse().unwrap()
}

#[test]
fn encodes_heterogeneous_audio_with_decoded_boundaries_and_embedded_chapters() {
    let directory = tempfile::tempdir().unwrap();
    let first = directory.path().join("First 'éntry'.wav");
    let second = directory.path().join("Second.m4a");
    let metadata = directory.path().join("embedded.ffmeta");
    let output = directory
        .path()
        .join("Ana & Co")
        .join("The Book")
        .join("Book.m4b");
    ffmpeg_sample(&first, "sine=duration=1.125:sample_rate=16000", &[]);
    fs::write(
        &metadata,
        ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=700\ntitle=One\n\
         [CHAPTER]\nTIMEBASE=1/1000\nSTART=700\nEND=1550\ntitle=Two\n",
    )
    .unwrap();
    ffmpeg_sample(
        &second,
        "sine=frequency=900:duration=1.55:sample_rate=48000",
        &[
            "-f",
            "ffmetadata",
            "-i",
            metadata.to_str().unwrap(),
            "-map",
            "0:a:0",
            "-map_chapters",
            "1",
            "-c:a",
            "aac",
            "-ac",
            "2",
        ],
    );

    let updates = Mutex::new(Vec::new());
    let result = convert(
        request(&[&first, &second], &output, &[]),
        &AtomicBool::new(false),
        |percent| updates.lock().unwrap().push(percent),
    )
    .unwrap();
    assert_eq!(Path::new(&result), output);
    let progress = updates.into_inner().unwrap();
    assert_eq!(progress.first(), Some(&0));
    assert_eq!(progress.last(), Some(&100));
    assert!(progress.windows(2).all(|window| window[0] < window[1]));
    let media = inspect(&output);
    assert_eq!(media["streams"][0]["codec_name"], "aac");
    assert_eq!(media["streams"][0]["channels"], 2);
    assert_eq!(media["format"]["tags"]["title"], "The Book = #1");
    assert_eq!(media["format"]["tags"]["artist"], "Ana & Co.");
    assert_eq!(media["format"]["tags"]["genre"], "Fiction");
    let chapters = media["chapters"].as_array().unwrap();
    assert_eq!(chapters.len(), 3);
    assert_eq!(chapters[0]["tags"]["title"], "First 'éntry'");
    assert_eq!(chapters[1]["tags"]["title"], "One");
    assert_eq!(chapters[2]["tags"]["title"], "Two");
    assert!((chapter_time(&chapters[0], "end_time") - 1.125).abs() <= 0.001);
    assert!((chapter_time(&chapters[1], "start_time") - 1.125).abs() <= 0.001);
    assert!((chapter_time(&chapters[2], "start_time") - 1.825).abs() <= 0.001);
    assert!(first.is_file() && second.is_file());
    assert_no_workspace(directory.path());
}

#[test]
fn writes_mp3_tags_and_custom_chapter_names() {
    let (directory, source) = one_source();
    let output = directory.path().join("Book.mp3");
    let mut job = request(&[&source], &output, &["Part = #1; \\ Begin"]);
    job.quality = "Mono · 64 kbps".into();
    convert(job, &AtomicBool::new(false), |_| {}).unwrap();

    let media = inspect(&output);
    assert_eq!(media["streams"][0]["codec_name"], "mp3");
    assert_eq!(media["streams"][0]["channels"], 1);
    assert_eq!(media["format"]["tags"]["title"], "The Book = #1");
    assert_eq!(media["format"]["tags"]["artist"], "Ana & Co.");
    assert_eq!(media["chapters"][0]["tags"]["title"], "Part = #1; \\ Begin");
    assert_no_workspace(directory.path());
}

#[test]
fn renames_embedded_chapters_in_mp3_and_m4b_without_changing_boundaries() {
    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("source.ffmeta");
    fs::write(
        &metadata,
        ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=600\ntitle=First\n\
         [CHAPTER]\nTIMEBASE=1/1000\nSTART=600\nEND=1500\ntitle=Second\n",
    )
    .unwrap();
    for (ext, codec) in [("mp3", "libmp3lame"), ("m4b", "aac")] {
        let source = directory.path().join(format!("Source.{ext}"));
        ffmpeg_sample(
            &source,
            "sine=duration=1.5:sample_rate=44100",
            &[
                "-f",
                "ffmetadata",
                "-i",
                metadata.to_str().unwrap(),
                "-map",
                "0:a:0",
                "-map_chapters",
                "1",
                "-c:a",
                codec,
            ],
        );
        let details = tauri::async_runtime::block_on(crate::metadata::inspect_book(vec![source
            .to_string_lossy()
            .into_owned()]))
        .unwrap();
        let details = serde_json::to_value(details).unwrap();
        assert_eq!(details["chapterCount"], 2);
        let chapter = &details["audioFiles"][0]["chapters"][1];
        assert_eq!(chapter["title"], "Second");
        let renamed = serde_json::from_value(serde_json::json!([{
            "fileIndex": 0, "chapterIndex": 1,
            "startSeconds": chapter["startSeconds"],
            "endSeconds": chapter["endSeconds"],
            "title": "New name"
        }]))
        .unwrap();
        let original = inspect(&source);
        for (folder, mode) in [
            ("Converted", ConversionMode::Convert),
            ("Copied", ConversionMode::PassThrough),
            ("In place", ConversionMode::UpdateInPlace),
        ] {
            let output = if mode == ConversionMode::UpdateInPlace {
                source.clone()
            } else {
                directory
                    .path()
                    .join(folder)
                    .join("Ana & Co")
                    .join(format!("Ana & Co-The Book.{ext}"))
            };
            let mut job = request(&[&source], &output, &[]);
            job.embedded_titles = Vec::<chapters::EmbeddedTitle>::clone(&renamed);
            job.mode = mode;
            job.write_marker = false;
            convert(job, &AtomicBool::new(false), |_| {}).unwrap();
            let result = inspect(&output);
            assert_eq!(result["chapters"][0]["tags"]["title"], "First");
            assert_eq!(result["chapters"][1]["tags"]["title"], "New name");
            assert_eq!(
                result["chapters"][1]["start_time"],
                original["chapters"][1]["start_time"]
            );
            if mode != ConversionMode::UpdateInPlace {
                assert_eq!(inspect(&source)["chapters"][1]["tags"]["title"], "Second");
            }
        }
    }
}

#[test]
fn grouped_conversion_excludes_removed_audio_and_preserves_book_history() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("Source");
    fs::create_dir(&source).unwrap();
    let first = source.join("01.wav");
    let removed = source.join("02.wav");
    let third = source.join("03.wav");
    for (file, duration) in [(&first, 1), (&removed, 4), (&third, 2)] {
        ffmpeg_sample(file, &format!("sine=duration={duration}"), &[]);
    }
    let output = directory
        .path()
        .join("Exports")
        .join("Author")
        .join("Author-Book.m4b");
    let mut job = request(&[&third, &first], &output, &[]);
    job.excluded_files = vec![removed.to_string_lossy().into_owned()];
    job.source_folder = Some(source.to_string_lossy().into_owned());
    job.chapter_plan = Some(vec![chapters::Group {
        title: "Part One".into(),
        file_indices: vec![0, 1],
    }]);
    convert(job, &AtomicBool::new(false), |_| {}).unwrap();

    let media = inspect(&output);
    let chapters = media["chapters"].as_array().unwrap();
    assert_eq!(chapters.len(), 1);
    assert_eq!(chapters[0]["tags"]["title"], "Part One");
    assert!((chapter_time(&chapters[0], "end_time") - 3.0).abs() < 0.1);
    assert!((chapter_time(&media["format"], "duration") - 3.0).abs() < 0.1);
    assert!(removed.is_file());
    let marker_path = markers::marker_write_path(&[first, removed, third], Some(&source)).unwrap();
    let marker: Value = serde_json::from_slice(&fs::read(marker_path).unwrap()).unwrap();
    assert_eq!(marker["sourceFiles"].as_array().unwrap().len(), 3);
}

fn picture(path: &Path, size: &str) {
    ffmpeg_sample(
        path,
        &format!("color=c=navy:s={size}"),
        &["-frames:v", "1", "-update", "1", "-threads:v", "1"],
    );
}

fn source_with_art(directory: &Path) -> PathBuf {
    let cover = directory.join("embedded picture.png");
    let source = directory.join("With cover.m4b");
    picture(&cover, "40x24");
    picture(&directory.join("Cover.jpg"), "80x48");
    ffmpeg_sample(
        &source,
        "sine=duration=1",
        &[
            "-i",
            cover.to_str().unwrap(),
            "-map",
            "0:a:0",
            "-map",
            "1:v:0",
            "-c:a",
            "aac",
            "-c:v",
            "copy",
            "-disposition:v:0",
            "attached_pic",
            "-f",
            "ipod",
        ],
    );
    source
}

#[test]
fn preserves_embedded_cover_narrator_and_year_in_both_formats() {
    let (directory, first) = one_source();
    let source = source_with_art(directory.path());
    for (extension, narrator_tag) in [("m4b", "composer"), ("mp3", "composer")] {
        let output = directory.path().join(format!("Book.{extension}"));
        let mut job = request(&[&first, &source], &output, &[]);
        job.narrator = "Rae Reader".into();
        job.year = "2025".into();
        convert(job, &AtomicBool::new(false), |_| {}).unwrap();

        let media = inspect(&output);
        let streams = media["streams"].as_array().unwrap();
        let art = streams
            .iter()
            .find(|stream| stream["codec_type"] == "video")
            .unwrap();
        assert_eq!(art["disposition"]["attached_pic"], 1);
        assert_eq!(art["codec_name"], "png");
        assert_eq!(art["width"], 40);
        assert_eq!(art["height"], 24);
        assert_eq!(media["format"]["tags"][narrator_tag], "Rae Reader");
        assert_eq!(media["format"]["tags"]["date"], "2025");
        assert_eq!(media["chapters"].as_array().unwrap().len(), 2);
        assert!(chapter_time(&media["format"], "duration") > 1.9);
    }
    assert_no_workspace(directory.path());
}

#[test]
fn exports_the_selected_cover_instead_of_source_artwork() {
    let directory = tempfile::tempdir().unwrap();
    let source = source_with_art(directory.path());
    for (format, image, codec) in [
        ("m4b", "jpeg", "mjpeg"),
        ("mp3", "webp", "mjpeg"),
        ("mp3", "png", "png"),
    ] {
        let replacement = directory.path().join(format!("Replacement.{image}"));
        picture(&replacement, "64x32");
        let output = directory.path().join(format!("Book-{image}.{format}"));
        let mut job = request(&[&source], &output, &[]);
        job.cover_path = Some(replacement.to_string_lossy().into_owned());
        convert(job, &AtomicBool::new(false), |_| {}).unwrap();

        let media = inspect(&output);
        let mut pictures = media["streams"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|stream| stream["codec_type"] == "video");
        let art = pictures.next().unwrap();
        assert!(pictures.next().is_none());
        assert_eq!(art["disposition"]["attached_pic"], 1);
        assert_eq!(art["codec_name"], codec);
        assert_eq!(art["width"], 64);
        assert_eq!(art["height"], 32);
        assert!(chapter_time(&media["format"], "duration") > 0.9);
    }
    assert_no_workspace(directory.path());
}

#[test]
fn rejects_missing_or_bad_selected_covers_without_falling_back() {
    let directory = tempfile::tempdir().unwrap();
    let source = source_with_art(directory.path());
    let corrupt = directory.path().join("Corrupt.png");
    fs::write(&corrupt, b"not an image").unwrap();
    let unsupported = directory.path().join("Cover.gif");
    for invalid in [directory.path().join("Missing.png"), corrupt, unsupported] {
        let folder = directory.path().join("Exports");
        let output = folder.join("Book.m4b");
        let mut job = request(&[&source], &output, &[]);
        job.cover_path = Some(invalid.to_string_lossy().into_owned());
        let error = convert(job, &AtomicBool::new(false), |_| {}).unwrap_err();
        assert!(error.contains("selected cover"), "{error}");
        assert!(
            error.contains(&*invalid.file_name().unwrap().to_string_lossy()),
            "{error}"
        );
        assert!(!folder.exists());
    }
    assert_no_workspace(directory.path());
}

#[test]
fn embeds_sidecar_art_and_keeps_existing_companions() {
    let (directory, source) = one_source();
    let sidecar = directory.path().join("Cover.webp");
    picture(&sidecar, "36x24");
    let supplement = directory.path().join("Supplement.pdf");
    let guide = directory.path().join("Guide.pdf");
    fs::write(&supplement, b"supplement").unwrap();
    fs::write(&guide, b"source guide").unwrap();
    let destination = directory.path().join("Exports");
    fs::create_dir(&destination).unwrap();
    let output = destination.join("Book.m4b");
    let mut job = request(&[&source], &output, &[]);
    job.companions = [&supplement, &guide, &supplement]
        .iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    let existing = destination.join("Guide.pdf");
    convert(job, &AtomicBool::new(false), |percent| {
        if percent == 45 {
            fs::write(&existing, b"existing guide").unwrap();
        }
    })
    .unwrap();

    let media = inspect(&output);
    let streams = media["streams"].as_array().unwrap();
    let art = streams
        .iter()
        .find(|stream| stream["codec_type"] == "video")
        .unwrap();
    assert_eq!(art["disposition"]["attached_pic"], 1);
    assert_eq!(art["codec_name"], "mjpeg");
    assert_eq!(art["width"], 36);
    assert_eq!(
        fs::read(destination.join("Supplement.pdf")).unwrap(),
        b"supplement"
    );
    assert_eq!(fs::read(existing).unwrap(), b"existing guide");
    assert_eq!(
        fs::read(destination.join("Guide (2).pdf")).unwrap(),
        b"source guide"
    );
    assert_eq!(fs::read(guide).unwrap(), b"source guide");
    assert!(sidecar.is_file());
    assert_no_workspace(&destination);
}

#[test]
fn destination_created_during_conversion_is_preserved() {
    let (directory, source) = one_source();
    let destination = directory.path().join("Exports");
    fs::create_dir(&destination).unwrap();
    let output = destination.join("Existing.m4b");
    let companion = directory.path().join("Guide.pdf");
    fs::write(&companion, b"include this").unwrap();
    let mut job = request(&[&source], &output, &[]);
    job.companions
        .push(companion.to_string_lossy().into_owned());
    let error = convert(job, &AtomicBool::new(false), |percent| {
        if percent == 45 {
            fs::write(&output, b"leave this alone").unwrap();
        }
    })
    .unwrap_err();
    assert!(error.contains("already exists"), "{error}");
    assert_eq!(fs::read(&output).unwrap(), b"leave this alone");
    assert!(source.is_file());
    assert!(companion.is_file());
    assert!(!destination.join("Guide.pdf").exists());
    assert_no_workspace(&destination);
}

#[test]
fn invalid_input_keeps_nested_output_folders_uncreated() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("Invalid.wav");
    fs::write(&source, b"invalid audio").unwrap();
    let destination = directory.path().join("New Author");
    let output = destination.join("New Book").join("Book.m4b");
    let error = convert(
        request(&[&source], &output, &[]),
        &AtomicBool::new(false),
        |_| {},
    )
    .unwrap_err();
    assert!(error.contains("Invalid.wav"), "{error}");
    assert!(!destination.exists());
    assert_eq!(fs::read(&source).unwrap(), b"invalid audio");
    assert_no_workspace(directory.path());
}

#[test]
fn cancellation_removes_staging_and_stops_a_child_process() {
    let (directory, source) = one_source();
    let output = directory.path().join("Canceled.m4b");
    let cancel = AtomicBool::new(false);
    let error = convert(request(&[&source], &output, &[]), &cancel, |percent| {
        if percent == 45 {
            cancel.store(true, Ordering::Relaxed);
        }
    })
    .unwrap_err();
    assert_eq!(error, process::CANCELED);
    assert!(!output.exists());
    assert!(source.is_file());
    assert_no_workspace(directory.path());

    cancel.store(false, Ordering::Relaxed);
    let mut ffmpeg = process::command("ffmpeg");
    ffmpeg
        .args([
            "-v",
            "error",
            "-re",
            "-f",
            "lavfi",
            "-i",
            "sine=duration=10",
            "-f",
            "null",
            "-",
        ])
        .stdout(Stdio::null());
    let started = std::time::Instant::now();
    let error = process::run(&mut ffmpeg, &cancel, |_| {
        cancel.store(true, Ordering::Relaxed)
    })
    .unwrap_err();
    assert_eq!(error, process::CANCELED);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}

#[test]
fn writes_series_description_fast_mode_and_marker() {
    let (directory, source) = one_source();
    let exports = directory.path().join("Exports");
    fs::create_dir(&exports).unwrap();

    for (ext, series_tag) in [("m4b", "show"), ("mp3", "TIT1")] {
        let output = exports.join(format!("Series.{ext}"));
        let mut job = request(&[&source], &output, &[]);
        job.narrator = "Narrator Name".into();
        job.series_title = "The Saga".into();
        job.series_part = "2.5".into();
        job.description = "A thrilling second volume.".into();
        job.publisher = "Fieldguide Audio".into();
        job.asin = "B00TEST123".into();
        job.isbn = "9780123456789".into();
        job.fast_mode = true;
        convert(job, &AtomicBool::new(false), |_| {}).unwrap();

        let media = inspect(&output);
        let tags = &media["format"]["tags"];
        assert_eq!(tags["composer"], "Narrator Name");
        assert_eq!(tags["comment"], "A thrilling second volume.");
        assert!(
            tags[series_tag] == "The Saga" || tags["grouping"] == "The Saga",
            "expected series tag in {tags}"
        );
        assert!(tags["disc"].is_null(), "disc should not be set for series_part: {tags}");

        if ext == "m4b" {
            let mp4 = mp4ameta::Tag::read_from_path(&output).unwrap();
            assert_eq!(mp4.strings_of(&tags::SERIES_IDENT).next(), Some("The Saga"));
            assert_eq!(mp4.strings_of(&tags::SERIES_PART_IDENT).next(), Some("2.5"));
            assert_eq!(mp4.strings_of(&tags::PUBLISHER_IDENT).next(), Some("Fieldguide Audio"));
            assert_eq!(mp4.strings_of(&tags::ASIN_IDENT).next(), Some("B00TEST123"));
            assert_eq!(mp4.strings_of(&tags::ISBN_IDENT).next(), Some("9780123456789"));
            assert_eq!(
                mp4.strings_of(&mp4ameta::Fourcc(*b"desc")).next(),
                Some("A thrilling second volume.")
            );
            assert_eq!(
                mp4.strings_of(&mp4ameta::Fourcc(*b"ldes")).next(),
                Some("A thrilling second volume.")
            );
        } else {
            assert_eq!(tags["SERIES"], "The Saga");
            assert_eq!(tags["SERIES-PART"], "2.5");
            assert_eq!(tags["publisher"], "Fieldguide Audio");
            assert_eq!(tags["ASIN"], "B00TEST123");
            assert_eq!(tags["ISBN"], "9780123456789");
        }

        let probed = tauri::async_runtime::block_on(crate::metadata::inspect_book(vec![
            output.to_string_lossy().into_owned(),
        ]))
        .unwrap();
        let json = serde_json::to_value(probed).unwrap();
        assert_eq!(json["seriesTitle"], "The Saga");
        assert_eq!(json["seriesPart"], "2.5");
        assert_eq!(json["description"], "A thrilling second volume.");
        assert_eq!(json["publisher"], "Fieldguide Audio");
        assert_eq!(json["asin"], "B00TEST123");
        assert_eq!(json["isbn"], "9780123456789");
    }

    // Single loose file writes <stem>.laab.json beside the source.
    assert!(directory.path().join("Read me.laab.json").is_file());
}

#[test]
fn opt_in_overwrite_replaces_existing_output_but_never_source() {
    let (directory, source) = one_source();
    let output = directory.path().join("Existing.m4b");
    fs::write(&output, b"old output").unwrap();

    // Default overwrite_existing = false refuses to overwrite.
    let err = convert(request(&[&source], &output, &[]), &AtomicBool::new(false), |_| {})
        .unwrap_err();
    assert!(err.contains("already exists"), "{err}");

    // Opt-in overwrite_existing = true atomically replaces non-source output.
    let mut job = request(&[&source], &output, &[]);
    job.overwrite_existing = true;
    convert(job, &AtomicBool::new(false), |_| {}).unwrap();
    let media = inspect(&output);
    assert_eq!(media["streams"][0]["codec_name"], "aac");

    // Even with overwrite_existing = true, overwriting a source file is forbidden.
    let source_m4b = source_with_art(directory.path());
    let mut self_overwrite = request(&[&source_m4b], &source_m4b, &[]);
    self_overwrite.overwrite_existing = true;
    let err = convert(self_overwrite, &AtomicBool::new(false), |_| {}).unwrap_err();
    assert!(err.contains("source file"), "{err}");
}

#[test]
fn turbo_and_streaming_balanced_both_produce_accurate_multi_file_m4b_and_mp3() {
    let directory = tempfile::tempdir().unwrap();
    let first = directory.path().join("Part 1.wav");
    let second = directory.path().join("Part 2.wav");
    ffmpeg_sample(&first, "sine=frequency=440:duration=1.2:sample_rate=22050", &[]);
    ffmpeg_sample(&second, "sine=frequency=880:duration=1.3:sample_rate=44100", &[]);

    for strategy in [Strategy::Balanced, Strategy::Turbo] {
        for ext in ["m4b", "mp3"] {
            let output = directory.path().join(format!("{strategy:?}.{ext}"));
            let mut job = request(&[&first, &second], &output, &["Opening", "Closing"]);
            job.strategy = strategy;
            job.write_marker = false;
            convert(job, &AtomicBool::new(false), |_| {}).unwrap();

            let media = inspect(&output);
            let duration = chapter_time(&media["format"], "duration");
            assert!(
                (duration - 2.5).abs() < 0.25,
                "{strategy:?} {ext} duration={duration}"
            );
            let chapters = media["chapters"].as_array().unwrap();
            assert_eq!(chapters.len(), 2);
            assert_eq!(chapters[0]["tags"]["title"], "Opening");
            assert_eq!(chapters[1]["tags"]["title"], "Closing");
            let boundary = chapter_time(&chapters[1], "start_time");
            assert!(
                (boundary - 1.2).abs() < 0.15,
                "{strategy:?} {ext} chapter 2 start={boundary}"
            );
        }
    }
    assert_no_workspace(directory.path());
}

#[test]
fn turbo_places_chapters_using_aac_frames_with_variable_packet_sizes() {
    let directory = tempfile::tempdir().unwrap();
    let first = directory.path().join("Quiet opening.wav");
    let second = directory.path().join("Closing.wav");
    ffmpeg_sample(
        &first,
        r"aevalsrc=if(lt(t\,12)\,0\,0.8*sin(2*PI*440*t)):d=24:s=22050",
        &[],
    );
    ffmpeg_sample(
        &second,
        "sine=frequency=880:duration=3:sample_rate=22050",
        &[],
    );

    let output = directory.path().join("Book.m4b");
    let mut job = request(&[&first, &second], &output, &["Opening", "Closing"]);
    job.strategy = Strategy::Turbo;
    job.write_marker = false;
    convert(job, &AtomicBool::new(false), |_| {}).unwrap();

    let media = inspect(&output);
    let audio_seconds = chapter_time(&media["streams"][0], "duration");
    let chapters = media["chapters"].as_array().unwrap();
    assert_eq!(chapters.len(), 2);
    let second_start = chapter_time(&chapters[1], "start_time");
    assert!((second_start - 24.0).abs() < 0.1, "{second_start}");
    let last_end = chapter_time(&chapters[1], "end_time");
    assert!(
        (last_end - audio_seconds).abs() <= 0.001,
        "{last_end} vs {audio_seconds}"
    );
    assert!((audio_seconds - 27.0).abs() < 0.2, "{audio_seconds}");
}

#[test]
fn pass_through_remuxes_single_and_multi_file_m4b_and_rejects_mismatched_rates() {
    let directory = tempfile::tempdir().unwrap();
    let a = directory.path().join("Part A.m4b");
    let b = directory.path().join("Part B.m4b");
    let c_mismatch = directory.path().join("Part C.m4b");
    ffmpeg_sample(
        &a,
        "sine=frequency=440:duration=1:sample_rate=44100",
        &["-c:a", "aac", "-b:a", "64k", "-ac", "1", "-f", "ipod"],
    );
    ffmpeg_sample(
        &b,
        "sine=frequency=660:duration=1:sample_rate=44100",
        &["-c:a", "aac", "-b:a", "64k", "-ac", "1", "-f", "ipod"],
    );
    ffmpeg_sample(
        &c_mismatch,
        "sine=frequency=660:duration=1:sample_rate=22050",
        &["-c:a", "aac", "-b:a", "64k", "-ac", "1", "-f", "ipod"],
    );

    let out_single = directory.path().join("SinglePT.m4b");
    let mut single_job = request(&[&a], &out_single, &[]);
    single_job.mode = ConversionMode::PassThrough;
    single_job.title = "PassThrough Single".into();
    single_job.write_marker = false;
    convert(single_job, &AtomicBool::new(false), |_| {}).unwrap();
    let media = inspect(&out_single);
    assert_eq!(media["format"]["tags"]["title"], "PassThrough Single");
    assert_eq!(media["streams"][0]["codec_name"], "aac");

    let out_multi = directory.path().join("MultiPT.m4b");
    let mut multi_job = request(&[&a, &b], &out_multi, &["Chapter A", "Chapter B"]);
    multi_job.mode = ConversionMode::PassThrough;
    multi_job.write_marker = false;
    convert(multi_job, &AtomicBool::new(false), |_| {}).unwrap();
    let multi = inspect(&out_multi);
    assert_eq!(multi["chapters"].as_array().unwrap().len(), 2);
    assert_eq!(multi["chapters"][0]["tags"]["title"], "Chapter A");
    assert_eq!(multi["chapters"][1]["tags"]["title"], "Chapter B");

    let out_bad = directory.path().join("BadPT.m4b");
    let mut bad_job = request(&[&a, &c_mismatch], &out_bad, &[]);
    bad_job.mode = ConversionMode::PassThrough;
    let err = convert(bad_job, &AtomicBool::new(false), |_| {}).unwrap_err();
    assert!(err.contains("sample rates"), "{err}");
    assert_no_workspace(directory.path());
}

#[test]
fn native_update_in_place_updates_m4b_and_mp3_and_clears_keywords() {
    let directory = tempfile::tempdir().unwrap();
    let m4b = source_with_art(directory.path());
    tags::set_mp4_keyword_for_test(&m4b, "unwanted-tag").unwrap();
    let mut m4b_tags = mp4ameta::Tag::read_from_path(&m4b).unwrap();
    m4b_tags.set_genre("Fiction");
    m4b_tags.write_to_path(&m4b).unwrap();
    let new_cover = directory.path().join("NewCover.png");
    picture(&new_cover, "48x48");

    let mut m4b_job = request(&[&m4b], &m4b, &[]);
    m4b_job.mode = ConversionMode::UpdateInPlace;
    m4b_job.title = "Updated M4B Title".into();
    m4b_job.author = "Updated Author".into();
    m4b_job.narrator = "Voice Actor".into();
    m4b_job.series_title = "Chronicles".into();
    m4b_job.series_part = "3.5".into();
    m4b_job.description = "Updated blurb".into();
    m4b_job.publisher = "Test Press".into();
    m4b_job.asin = "B00UPD1234".into();
    m4b_job.isbn = "9781111111111".into();
    m4b_job.genre.clear();
    m4b_job.clear_genre = true;
    m4b_job.clear_keyword_tags = true;
    m4b_job.cover_path = Some(new_cover.to_string_lossy().into_owned());
    convert(m4b_job, &AtomicBool::new(false), |_| {}).unwrap();

    let media = inspect(&m4b);
    let tags_json = &media["format"]["tags"];
    assert_eq!(tags_json["title"], "Updated M4B Title");
    assert_eq!(tags_json["artist"], "Updated Author");
    assert_eq!(tags_json["composer"], "Voice Actor");
    assert_eq!(tags_json["show"], "Chronicles");
    assert_eq!(tags_json["comment"], "Updated blurb");
    assert!(tags_json["disc"].is_null());
    assert!(tags_json["keywords"].is_null());
    assert!(tags_json["genre"].is_null());
    let mp4 = mp4ameta::Tag::read_from_path(&m4b).unwrap();
    assert_eq!(mp4.strings_of(&tags::SERIES_IDENT).next(), Some("Chronicles"));
    assert_eq!(mp4.strings_of(&tags::SERIES_PART_IDENT).next(), Some("3.5"));
    assert_eq!(mp4.strings_of(&tags::PUBLISHER_IDENT).next(), Some("Test Press"));
    assert_eq!(mp4.strings_of(&tags::ASIN_IDENT).next(), Some("B00UPD1234"));
    assert_eq!(mp4.strings_of(&tags::ISBN_IDENT).next(), Some("9781111111111"));
    assert!(directory.path().join("With cover.laab.json").is_file());

    // Also test single-file MP3 update-in-place via lofty.
    let mp3 = directory.path().join("Voice.mp3");
    ffmpeg_sample(
        &mp3,
        "sine=duration=1:sample_rate=44100",
        &["-c:a", "libmp3lame", "-b:a", "64k", "-metadata", "genre=Fiction"],
    );
    let mut mp3_job = request(&[&mp3], &mp3, &[]);
    mp3_job.mode = ConversionMode::UpdateInPlace;
    mp3_job.title = "Updated MP3".into();
    mp3_job.narrator = "MP3 Reader".into();
    mp3_job.series_title = "MP3 Series".into();
    mp3_job.genre.clear();
    mp3_job.clear_genre = true;
    mp3_job.cover_path = Some(new_cover.to_string_lossy().into_owned());
    convert(mp3_job, &AtomicBool::new(false), |_| {}).unwrap();

    let mp3_media = inspect(&mp3);
    assert_eq!(mp3_media["format"]["tags"]["title"], "Updated MP3");
    assert_eq!(mp3_media["format"]["tags"]["composer"], "MP3 Reader");
    assert!(mp3_media["format"]["tags"]["genre"].is_null());
    assert!(directory.path().join("Voice.laab.json").is_file());
    assert_no_workspace(directory.path());
}


#[test]
fn balanced_and_turbo_recover_from_corrupt_mp3_frame() {
    let directory = tempfile::tempdir().unwrap();
    let damaged = directory.path().join("Damaged.mp3");
    ffmpeg_sample(
        &damaged,
        "sine=frequency=440:duration=2:sample_rate=44100",
        &["-c:a", "libmp3lame", "-b:a", "64k", "-ac", "1"],
    );

    // Overwrite a single frame in the middle of the MP3 so mp3float hits "Header missing".
    let mut bytes = fs::read(&damaged).unwrap();
    let mid = bytes.len() / 2;
    let frame_start = bytes[mid..]
        .windows(2)
        .position(|w| w[0] == 0xFF && (w[1] & 0xE0) == 0xE0)
        .map(|offset| mid + offset)
        .expect("expected an MP3 frame sync word");
    for byte in &mut bytes[frame_start..frame_start + 32] {
        *byte = 0x00;
    }
    fs::write(&damaged, &bytes).unwrap();

    // Confirm the fixture reproduces the strict -xerror decoder failure.
    let strict_status = process::command("ffmpeg")
        .args(["-v", "error", "-xerror", "-i"])
        .arg(&damaged)
        .args(["-f", "null", "-"])
        .status()
        .unwrap();
    assert!(
        !strict_status.success(),
        "fixture should trigger an mp3float decoder error under -xerror"
    );

    for strategy in [Strategy::Balanced, Strategy::Turbo] {
        let output = directory.path().join(format!("Recovered-{strategy:?}.m4b"));
        let mut job = request(&[&damaged], &output, &[]);
        job.strategy = strategy;
        job.write_marker = false;
        convert(job, &AtomicBool::new(false), |_| {}).unwrap();

        let media = inspect(&output);
        let duration = chapter_time(&media["format"], "duration");
        assert!(
            (duration - 2.0).abs() < 0.25,
            "{strategy:?} recovered duration={duration}"
        );
    }
    assert_no_workspace(directory.path());
}
