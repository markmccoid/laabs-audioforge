use serde::Deserialize;
use std::fmt::Write;

#[derive(Deserialize)]
pub(super) struct EmbeddedChapter {
    start_time: String,
    end_time: String,
    #[serde(default)]
    tags: ChapterTags,
}

#[derive(Default, Deserialize)]
struct ChapterTags {
    #[serde(default, alias = "TITLE")]
    title: String,
}

#[derive(Debug)]
pub(super) struct Chapter {
    start: u64,
    end: u64,
    title: String,
}

pub(super) fn append(
    chapters: &mut Vec<Chapter>,
    embedded: &[EmbeddedChapter],
    title: &str,
    start: u64,
    end: u64,
    sample_rate: u32,
) {
    let first = chapters.len();
    let length = end - start;
    for (index, chapter) in embedded.iter().enumerate() {
        let Some(from) = timestamp_sample(&chapter.start_time, sample_rate) else {
            continue;
        };
        let Some(to) = timestamp_sample(&chapter.end_time, sample_rate) else {
            continue;
        };
        let to = to.min(length);
        if to > from {
            let title = if chapter.tags.title.trim().is_empty() {
                format!("Chapter {}", index + 1)
            } else {
                chapter.tags.title.clone()
            };
            chapters.push(Chapter {
                start: start + from,
                end: start + to,
                title,
            });
        }
    }
    if chapters.len() == first {
        chapters.push(Chapter {
            start,
            end,
            title: title.to_owned(),
        });
    } else {
        chapters[first..].sort_by_key(|chapter| chapter.start);
    }
}

pub(super) fn metadata(chapters: &[Chapter], sample_rate: u32) -> String {
    let mut metadata = String::from(";FFMETADATA1\n");
    for chapter in chapters {
        let title = escaped(&chapter.title);
        writeln!(
            metadata,
            "[CHAPTER]\nTIMEBASE=1/{sample_rate}\nSTART={}\nEND={}\ntitle={title}",
            chapter.start, chapter.end
        )
        .expect("writing to a string is infallible");
    }
    metadata
}

fn timestamp_sample(value: &str, sample_rate: u32) -> Option<u64> {
    let seconds = value.parse::<f64>().ok()?;
    seconds
        .is_finite()
        .then(|| (seconds * f64::from(sample_rate)).round() as u64)
}

fn escaped(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.replace("\r\n", "\n").replace('\r', "\n").chars() {
        if matches!(character, '\\' | '=' | ';' | '#' | '\n') {
            escaped.push('\\');
        }
        if character != '\0' {
            escaped.push(character);
        }
    }
    escaped
}
