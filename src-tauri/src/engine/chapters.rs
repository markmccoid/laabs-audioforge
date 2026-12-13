use super::{Conversion, Probe};
use serde::{Deserialize, Serialize};
use std::fmt::Write;
use std::path::PathBuf;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub title: String,
    pub file_indices: Vec<usize>,
}

#[derive(Deserialize)]
pub(crate) struct EmbeddedChapter {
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

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceChapter {
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedTitle {
    file_index: usize,
    chapter_index: usize,
    start_seconds: f64,
    end_seconds: f64,
    title: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Chapter {
    pub start: u64,
    pub end: u64,
    pub title: String,
}

pub(crate) enum Plan {
    Embedded {
        fallback_titles: Vec<String>,
        sources: Vec<Vec<SourceChapter>>,
    },
    PerFile {
        titles: Vec<String>,
    },
    Groups {
        groups: Vec<(String, usize, usize)>,
    },
}

pub(crate) fn normalize(embedded: Vec<EmbeddedChapter>) -> Vec<SourceChapter> {
    let mut normalized = Vec::with_capacity(embedded.len());
    for (index, chapter) in embedded.into_iter().enumerate() {
        let Ok(start_seconds) = chapter.start_time.parse::<f64>() else {
            continue;
        };
        let Ok(end_seconds) = chapter.end_time.parse::<f64>() else {
            continue;
        };
        if !start_seconds.is_finite()
            || !end_seconds.is_finite()
            || start_seconds < 0.0
            || end_seconds <= start_seconds
        {
            continue;
        }
        let title = if chapter.tags.title.trim().is_empty() {
            format!("Chapter {}", index + 1)
        } else {
            chapter.tags.title
        };
        normalized.push(SourceChapter {
            start_seconds,
            end_seconds,
            title,
        });
    }
    normalized.sort_by(|left, right| left.start_seconds.total_cmp(&right.start_seconds));
    normalized
}

pub(crate) fn prepare(
    request: &Conversion,
    inputs: &[PathBuf],
    sources: &[Probe],
) -> Result<Plan, String> {
    if !request.embedded_titles.is_empty()
        && (request.chapter_plan.is_some() || !request.chapters.is_empty())
    {
        return Err("Choose either embedded chapters or a file chapter plan.".into());
    }
    if let Some(groups) = &request.chapter_plan {
        return prepare_groups(groups, inputs);
    }

    if !request.chapters.is_empty() {
        if request.chapters.len() != inputs.len() {
            return Err("Enter one chapter name for each audio file.".into());
        }
        let titles = inputs
            .iter()
            .enumerate()
            .map(|(index, input)| {
                let name = request.chapters[index].trim();
                if name.is_empty() {
                    file_stem_title(input, index)
                } else {
                    request.chapters[index].clone()
                }
            })
            .collect();
        return Ok(Plan::PerFile { titles });
    }

    let fallback_titles = inputs
        .iter()
        .enumerate()
        .map(|(index, input)| file_stem_title(input, index))
        .collect();
    let mut source_chapters: Vec<_> = sources
        .iter()
        .map(|source| source.chapters.clone())
        .collect();
    apply_embedded_titles(&mut source_chapters, &request.embedded_titles)?;
    Ok(Plan::Embedded {
        fallback_titles,
        sources: source_chapters,
    })
}

pub(crate) fn apply_embedded_titles(
    sources: &mut [Vec<SourceChapter>],
    titles: &[EmbeddedTitle],
) -> Result<(), String> {
    for edit in titles {
        let chapter = sources
            .get_mut(edit.file_index)
            .and_then(|chapters| chapters.get_mut(edit.chapter_index))
            .filter(|chapter| {
                chapter.start_seconds == edit.start_seconds
                    && chapter.end_seconds == edit.end_seconds
            })
            .ok_or("The embedded chapters changed. Reopen the book to review their names.")?;
        if !edit.title.trim().is_empty() {
            chapter.title.clone_from(&edit.title);
        }
    }
    Ok(())
}

fn prepare_groups(groups: &[Group], inputs: &[PathBuf]) -> Result<Plan, String> {
    if groups.is_empty() {
        return Err("Chapter plan must include at least one chapter.".into());
    }
    let mut expected_index = 0usize;
    let mut spans = Vec::with_capacity(groups.len());
    for (group_index, group) in groups.iter().enumerate() {
        if group.file_indices.is_empty() {
            return Err(format!(
                "Chapter {} must include at least one audio file.",
                group_index + 1
            ));
        }
        let start_file = expected_index;
        for &file_index in &group.file_indices {
            if file_index != expected_index || file_index >= inputs.len() {
                return Err(
                    "Chapter plan must cover every audio file once in contiguous order.".into(),
                );
            }
            expected_index += 1;
        }
        let title = if group.title.trim().is_empty() {
            file_stem_title(&inputs[start_file], start_file)
        } else {
            group.title.clone()
        };
        spans.push((title, start_file, expected_index));
    }
    if expected_index != inputs.len() {
        return Err("Chapter plan must cover every audio file once in contiguous order.".into());
    }
    Ok(Plan::Groups { groups: spans })
}

fn file_stem_title(input: &PathBuf, index: usize) -> String {
    input
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .filter(|stem| !stem.trim().is_empty())
        .unwrap_or_else(|| format!("Chapter {}", index + 1))
}

/// Build sample-accurate chapter markers from decoded PCM frame boundaries (`boundaries.len() == inputs.len() + 1`).
pub(crate) fn timeline(
    plan: Plan,
    boundaries: &[u64],
    timebase_hz: u32,
) -> Result<Vec<Chapter>, String> {
    let mut chapters = Vec::new();
    match plan {
        Plan::Embedded {
            fallback_titles,
            sources,
        } => {
            if boundaries.len() != fallback_titles.len() + 1 {
                return Err("Internal error: chapter boundary count mismatch.".into());
            }
            for (index, (title, embedded)) in fallback_titles.into_iter().zip(sources).enumerate() {
                let start = boundaries[index];
                let end = boundaries[index + 1];
                append_embedded(&mut chapters, &embedded, &title, start, end, timebase_hz);
            }
        }
        Plan::PerFile { titles } => {
            if boundaries.len() != titles.len() + 1 {
                return Err("Internal error: chapter boundary count mismatch.".into());
            }
            for (index, title) in titles.into_iter().enumerate() {
                let start = boundaries[index];
                let end = boundaries[index + 1];
                if end > start {
                    chapters.push(Chapter { start, end, title });
                }
            }
        }
        Plan::Groups { groups } => {
            for (title, start_file, end_file) in groups {
                let start = *boundaries
                    .get(start_file)
                    .ok_or("Internal error: chapter group start out of range.")?;
                let end = *boundaries
                    .get(end_file)
                    .ok_or("Internal error: chapter group end out of range.")?;
                if end > start {
                    chapters.push(Chapter { start, end, title });
                }
            }
        }
    }
    Ok(chapters)
}

fn append_embedded(
    chapters: &mut Vec<Chapter>,
    embedded: &[SourceChapter],
    fallback_title: &str,
    start: u64,
    end: u64,
    timebase_hz: u32,
) {
    let first = chapters.len();
    let length = end.saturating_sub(start);
    for chapter in embedded {
        let from = (chapter.start_seconds * f64::from(timebase_hz)).round() as u64;
        let to = ((chapter.end_seconds * f64::from(timebase_hz)).round() as u64).min(length);
        if to > from {
            chapters.push(Chapter {
                start: start + from,
                end: start + to,
                title: chapter.title.clone(),
            });
        }
    }
    if chapters.len() == first && end > start {
        chapters.push(Chapter {
            start,
            end,
            title: fallback_title.to_owned(),
        });
    } else {
        chapters[first..].sort_by_key(|chapter| chapter.start);
    }
}

pub(crate) fn metadata(chapters: &[Chapter], timebase_hz: u32) -> String {
    let mut metadata = String::from(";FFMETADATA1\n");
    for chapter in chapters {
        let title = escaped(&chapter.title);
        writeln!(
            metadata,
            "[CHAPTER]\nTIMEBASE=1/{timebase_hz}\nSTART={}\nEND={}\ntitle={title}",
            chapter.start, chapter.end
        )
        .expect("writing to a string is infallible");
    }
    metadata
}

pub(crate) fn escaped(value: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_merge_contiguous_files_and_keep_duplicate_adjacent_titles_distinct() {
        let inputs = vec![
            PathBuf::from("01.mp3"),
            PathBuf::from("02.mp3"),
            PathBuf::from("03.mp3"),
        ];
        let groups = vec![
            Group {
                title: "Interlude".into(),
                file_indices: vec![0, 1],
            },
            Group {
                title: "Interlude".into(),
                file_indices: vec![2],
            },
        ];
        let plan = prepare_groups(&groups, &inputs).unwrap();
        let chapters = timeline(plan, &[0, 1000, 2500, 4000], 1000).unwrap();
        assert_eq!(
            chapters,
            vec![
                Chapter {
                    start: 0,
                    end: 2500,
                    title: "Interlude".into(),
                },
                Chapter {
                    start: 2500,
                    end: 4000,
                    title: "Interlude".into(),
                },
            ]
        );
    }

    #[test]
    fn rejects_non_contiguous_or_incomplete_chapter_plan() {
        let inputs = vec![PathBuf::from("01.mp3"), PathBuf::from("02.mp3")];
        let gap = vec![Group {
            title: "One".into(),
            file_indices: vec![0],
        }];
        assert!(prepare_groups(&gap, &inputs).is_err());

        let out_of_order = vec![
            Group {
                title: "One".into(),
                file_indices: vec![1],
            },
            Group {
                title: "Two".into(),
                file_indices: vec![0],
            },
        ];
        assert!(prepare_groups(&out_of_order, &inputs).is_err());
    }
}
