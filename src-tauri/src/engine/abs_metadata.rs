//! Write Audiobookshelf-compatible `metadata.json` sidecar files alongside converted books.
//! Schema matches `advplyr/audiobookshelf` `server/utils/generators/abmetadataGenerator.js`.
use super::Conversion;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::Path;

const METADATA_FILENAME: &str = "metadata.json";

/// Split a delimited metadata string into trimmed, case-insensitively deduplicated values.
fn split_list(raw: &str, delimiters: &[char]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for part in raw.split(|c| delimiters.contains(&c)) {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_ascii_lowercase()) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn clean_list(items: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        for part in item.split([',', ';']) {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            if seen.insert(trimmed.to_ascii_lowercase()) {
                out.push(trimmed.to_owned());
            }
        }
    }
    out
}

fn build_metadata_object(request: &Conversion, existing: Option<Map<String, Value>>) -> Map<String, Value> {
    let mut obj = existing.unwrap_or_default();

    let tags = clean_list(&request.book_tags);
    let authors = split_list(&request.author, &[',', ';']);
    let narrators = split_list(&request.narrator, &[',', ';']);
    let genres = if request.clear_genre {
        Vec::new()
    } else {
        split_list(&request.genre, &[';', '/', ','])
    };
    let series_title = request.series_title.trim();
    let series_part = request.series_part.trim();
    let series: Vec<String> = if series_title.is_empty() {
        Vec::new()
    } else if series_part.is_empty() {
        vec![series_title.to_owned()]
    } else {
        vec![format!("{series_title} #{series_part}")]
    };

    obj.insert("tags".into(), Value::from(tags));
    if !request.title.trim().is_empty() {
        obj.insert("title".into(), Value::from(request.title.trim()));
    }
    obj.insert("authors".into(), Value::from(authors));
    obj.insert("narrators".into(), Value::from(narrators));
    obj.insert("series".into(), Value::from(series));
    obj.insert("genres".into(), Value::from(genres));

    for (key, value) in [
        ("publishedYear", request.year.trim()),
        ("publisher", request.publisher.trim()),
        ("description", request.description.trim()),
        ("isbn", request.isbn.trim()),
        ("asin", request.asin.trim()),
    ] {
        if !value.is_empty() {
            obj.insert(key.into(), Value::from(value));
        } else if !obj.contains_key(key) {
            obj.insert(key.into(), Value::Null);
        }
    }

    obj
}

/// Write or update `metadata.json` in the output book's folder atomically.
pub(crate) fn write_metadata_json(output: &Path, request: &Conversion) -> Result<(), String> {
    let parent = output
        .parent()
        .ok_or("Could not find the output folder for metadata.json.")?;
    let target = parent.join(METADATA_FILENAME);

    let existing = fs::read_to_string(&target)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.as_object().cloned());

    let object = build_metadata_object(request, existing);
    let payload = serde_json::to_string_pretty(&Value::Object(object))
        .map_err(|error| format!("Could not serialize metadata.json: {error}"))?;

    // Avoid a leading dot so SMB/NAS shares with `hide dot files` never mark
    // the staged file hidden before it is renamed to `metadata.json`.
    let mut temp = tempfile::Builder::new()
        .prefix("audioforge-metadata-")
        .suffix(".json")
        .tempfile_in(parent)
        .map_err(|error| format!("Could not stage metadata.json in '{}': {error}", parent.display()))?;
    temp.write_all(payload.as_bytes())
        .and_then(|_| temp.write_all(b"\n"))
        .and_then(|_| temp.flush())
        .map_err(|error| format!("Could not write metadata.json: {error}"))?;
    temp.persist(&target)
        .map_err(|failure| format!("Could not save '{}': {}", target.display(), failure.error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_abs_compatible_metadata_json_with_tags_and_series() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("Dune.m4b");
        let request = Conversion {
            title: "Dune".into(),
            author: "Frank Herbert".into(),
            narrator: "Scott Brick, Orlagh Cassidy".into(),
            genre: "Science Fiction; Classic".into(),
            book_tags: vec!["Space Opera".into(), "space opera".into(), "Desert".into()],
            year: "2007".into(),
            series_title: "Dune Saga".into(),
            series_part: "1".into(),
            publisher: "Macmillan Audio".into(),
            description: "Set on Arrakis.".into(),
            asin: "B002V1OF70".into(),
            isbn: "9781427201430".into(),
            ..Conversion::default()
        };

        write_metadata_json(&output, &request).unwrap();
        let metadata_path = dir.path().join("metadata.json");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
            let attrs = fs::metadata(&metadata_path).unwrap().file_attributes();
            assert_eq!(attrs & FILE_ATTRIBUTE_HIDDEN, 0);
        }
        let text = fs::read_to_string(&metadata_path).unwrap();
        let parsed: Value = serde_json::from_str(&text).unwrap();

        assert_eq!(parsed["title"], "Dune");
        assert_eq!(parsed["authors"], serde_json::json!(["Frank Herbert"]));
        assert_eq!(
            parsed["narrators"],
            serde_json::json!(["Scott Brick", "Orlagh Cassidy"])
        );
        assert_eq!(parsed["series"], serde_json::json!(["Dune Saga #1"]));
        assert_eq!(
            parsed["genres"],
            serde_json::json!(["Science Fiction", "Classic"])
        );
        assert_eq!(
            parsed["tags"],
            serde_json::json!(["Space Opera", "Desert"])
        );
        assert_eq!(parsed["publishedYear"], "2007");
        assert_eq!(parsed["publisher"], "Macmillan Audio");
        assert_eq!(parsed["description"], "Set on Arrakis.");
        assert_eq!(parsed["asin"], "B002V1OF70");
        assert_eq!(parsed["isbn"], "9781427201430");
    }

    #[test]
    fn preserves_unrelated_fields_when_updating_existing_metadata_json() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("Book.m4b");
        fs::write(
            dir.path().join("metadata.json"),
            r#"{"language":"English","explicit":false,"tags":["Old"]}"#,
        )
        .unwrap();

        let request = Conversion {
            title: "Book".into(),
            author: "Author".into(),
            series_title: "Standalone".into(),
            book_tags: vec!["New Tag".into()],
            ..Conversion::default()
        };

        write_metadata_json(&output, &request).unwrap();
        let metadata_path = dir.path().join("metadata.json");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
            let attrs = fs::metadata(&metadata_path).unwrap().file_attributes();
            assert_eq!(attrs & FILE_ATTRIBUTE_HIDDEN, 0);
        }
        let text = fs::read_to_string(&metadata_path).unwrap();
        let parsed: Value = serde_json::from_str(&text).unwrap();

        assert_eq!(parsed["language"], "English");
        assert_eq!(parsed["explicit"], false);
        assert_eq!(parsed["tags"], serde_json::json!(["New Tag"]));
        assert_eq!(parsed["series"], serde_json::json!(["Standalone"]));
    }
}
