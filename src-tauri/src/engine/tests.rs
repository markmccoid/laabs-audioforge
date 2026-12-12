use super::*;
use serde_json::Value;
use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::atomic::Ordering;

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
        quality: "Adaptive · Balanced".into(),
        chapters: chapter_names.iter().map(|title| (*title).into()).collect(),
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

    let updates = RefCell::new(Vec::new());
    let result = convert(
        request(&[&first, &second], &output, &[]),
        &AtomicBool::new(false),
        |percent| updates.borrow_mut().push(percent),
    )
    .unwrap();
    assert_eq!(Path::new(&result), output);
    let progress = updates.into_inner();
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
fn destination_created_during_conversion_is_preserved() {
    let (directory, source) = one_source();
    let output = directory.path().join("Existing.m4b");
    let error = convert(
        request(&[&source], &output, &[]),
        &AtomicBool::new(false),
        |percent| {
            if percent == 45 {
                fs::write(&output, b"leave this alone").unwrap();
            }
        },
    )
    .unwrap_err();
    assert!(error.contains("already exists"), "{error}");
    assert_eq!(fs::read(&output).unwrap(), b"leave this alone");
    assert!(source.is_file());
    assert_no_workspace(directory.path());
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
