//! Opt-in acceptance test. Only the temporary directory receives output.
use super::engine::{convert, Conversion};
use std::{process::Command, sync::atomic::AtomicBool};

#[test]
#[ignore = "requires AUDIOFORGE_SAMPLE_DIR with an M4B and FFmpeg on PATH"]
fn convert_real_excerpts() {
    let root = std::env::var("AUDIOFORGE_SAMPLE_DIR").unwrap();
    let files = super::library::collect_book_files(root).unwrap();
    let source = files
        .iter()
        .find(|f| f.to_lowercase().ends_with(".m4b"))
        .unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let mut excerpts = Vec::new();
    for (i, ext) in ["wav", "mp3"].iter().enumerate() {
        let clip = scratch.path().join(format!("Part {}.{}", i + 1, ext));
        let status = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-ss",
                if i == 0 { "12" } else { "30" },
                "-i",
                source,
                "-map",
                "0:a:0",
                "-t",
                "4",
                "-ar",
                if i == 0 { "44100" } else { "32000" },
                "-ac",
                if i == 0 { "2" } else { "1" },
            ])
            .arg(&clip)
            .status()
            .unwrap();
        assert!(status.success());
        excerpts.push(clip.to_string_lossy().into_owned());
    }
    for ext in ["m4b", "mp3"] {
        let output = scratch.path().join(format!("Combined.{ext}"));
        let request = Conversion {
            files: excerpts.clone(),
            output: output.to_string_lossy().into_owned(),
            title: "Sample merge".into(),
            author: "Audioforge".into(),
            genre: "Test".into(),
            narrator: "Narrator".into(),
            year: "2026".into(),
            companions: Vec::new(),
            cover_path: None,
            chapters: vec!["Opening".into(), "Closing".into()],
            chapter_plan: None,
            quality: "Adaptive · Balanced".into(),
            ..Conversion::default()
        };
        convert(request, &AtomicBool::new(false), |_| {}).unwrap();
        let probe = Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-show_format",
                "-show_chapters",
                "-show_streams",
                "-of",
                "json",
            ])
            .arg(output)
            .output()
            .unwrap();
        assert!(probe.status.success());
        let info: serde_json::Value = serde_json::from_slice(&probe.stdout).unwrap();
        let duration = info["format"]["duration"]
            .as_str()
            .unwrap()
            .parse::<f64>()
            .unwrap();
        assert!((duration - 8.).abs() < 0.25, "{duration}");
        assert_eq!(info["format"]["tags"]["title"], "Sample merge");
        assert_eq!(
            info["streams"][0]["codec_name"],
            if ext == "m4b" { "aac" } else { "mp3" }
        );
        if ext == "m4b" {
            assert_eq!(info["chapters"].as_array().unwrap().len(), 2);
            assert_eq!(info["chapters"][1]["tags"]["title"], "Closing");
            let boundary = info["chapters"][1]["start_time"]
                .as_str()
                .unwrap()
                .parse::<f64>()
                .unwrap();
            assert!((boundary - 4.).abs() < 0.1);
        }
    }
}
