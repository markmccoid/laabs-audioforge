//! Fetch catalogue matches and keep imported artwork independent of its source.
use crate::engine::process::command;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header::LOCATION, Client, Url};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{fs, io::Write, net::IpAddr, path::Path, time::Duration};
use tauri::{async_runtime::spawn_blocking, AppHandle, Manager};

pub(crate) const MAX_IMAGE: usize = 12 * 1024 * 1024;
const PUBLIC_URL: &str = "Use a public HTTPS image link.";
const BAD_IMAGE: &str = "Choose a JPEG, PNG or WebP image under 12 MB.";
const NETWORK: &str = "Could not reach the website. Check your connection or paste an image.";

#[derive(Serialize, Debug)]
pub struct Cover {
    title: String,
    author: String,
    url: String,
}

#[tauri::command]
pub async fn search_covers(query: String) -> Result<Vec<Cover>, String> {
    let query = query.trim();
    if query.is_empty() || query.len() > 1024 {
        return Err("Enter a book title or author.".into());
    }
    let url = Url::parse_with_params(
        "https://itunes.apple.com/search",
        &[
            ("term", query),
            ("media", "audiobook"),
            ("entity", "audiobook"),
            ("limit", "12"),
        ],
    )
    .map_err(|_| "Invalid search.")?;
    let bytes = fetch(url, 2 * 1024 * 1024).await?;
    let payload = serde_json::from_slice(&bytes).map_err(|_| "Invalid catalogue response.")?;
    matches(&payload)
}

fn matches(payload: &serde_json::Value) -> Result<Vec<Cover>, String> {
    let results = payload["results"]
        .as_array()
        .ok_or("The catalogue is unavailable.")?;
    Ok(results
        .iter()
        .take(12)
        .filter_map(|item| {
            let url = Url::parse(item["artworkUrl100"].as_str()?).ok()?;
            if valid_host(&url).ok()?.ends_with(".mzstatic.com") {
                Some(Cover {
                    title: item["collectionName"]
                        .as_str()
                        .or_else(|| item["trackName"].as_str())?
                        .into(),
                    author: item["artistName"].as_str().unwrap_or_default().into(),
                    url: url.as_str().replace("100x100bb", "3000x3000bb"),
                })
            } else {
                None
            }
        })
        .collect())
}

#[tauri::command]
pub async fn import_cover(app: AppHandle, source: String) -> Result<String, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("covers");
    let bytes = if source.starts_with("data:") {
        data_image(&source)?
    } else {
        fetch(Url::parse(&source).map_err(|_| PUBLIC_URL)?, MAX_IMAGE).await?
    };
    spawn_blocking(move || store(&dir, &bytes))
        .await
        .map_err(|e| e.to_string())?
}

fn data_image(source: &str) -> Result<Vec<u8>, String> {
    let (header, data) = source.split_once(',').ok_or(BAD_IMAGE)?;
    if !header.starts_with("data:image/")
        || !header.ends_with(";base64")
        || data.len() > MAX_IMAGE / 3 * 4
    {
        return Err(BAD_IMAGE.into());
    }
    STANDARD.decode(data).map_err(|_| BAD_IMAGE.into())
}

pub(crate) fn valid_host(url: &Url) -> Result<&str, String> {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 16384
    {
        return Err(PUBLIC_URL.into());
    }
    url.host_str().ok_or_else(|| PUBLIC_URL.into())
}

fn public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            !ip.is_private()
                && !ip.is_link_local()
                && !ip.is_loopback()
                && !ip.is_documentation()
                && !matches!(
                    ip.octets(),
                    [0 | 224.., ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                        | [198, 18..=19, ..]
                )
        }
        // Route only native global unicast. Exclude transition and documentation prefixes.
        IpAddr::V6(ip) => {
            matches!(ip.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    ip.segments(),
                    [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x2002, ..] | [0x3fff, 0..=0xfff, ..]
                )
        }
    }
}

pub(crate) async fn fetch(mut url: Url, limit: usize) -> Result<Vec<u8>, String> {
    for _ in 0..4 {
        let host = valid_host(&url)?;
        // Pin the validated addresses for this request. A redirect gets a fresh check.
        let target = url.clone();
        let addresses = spawn_blocking(move || target.socket_addrs(|| Some(443)))
            .await
            .map_err(|_| NETWORK)?
            .map_err(|_| NETWORK)?;
        if addresses.is_empty() || !addresses.iter().all(|addr| public(addr.ip())) {
            return Err(PUBLIC_URL.into());
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .user_agent("LAABS-Audioforge/0.1")
            .resolve_to_addrs(host, &addresses)
            .build()
            .map_err(|_| NETWORK)?;
        let mut response = client.get(url.clone()).send().await.map_err(|_| NETWORK)?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or(PUBLIC_URL)?;
            url = url.join(location).map_err(|_| PUBLIC_URL)?;
            continue;
        }
        if !response.status().is_success() {
            return Err(format!(
                "Website returned {}. Try again or paste an image.",
                response.status()
            ));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
            if bytes.len() + chunk.len() > limit {
                return Err("The download is too large.".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        return Ok(bytes);
    }
    Err("Too many redirects. Paste the image instead.".into())
}

pub(crate) fn store(dir: &Path, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_IMAGE {
        return Err(BAD_IMAGE.into());
    }
    let (ext, demuxer) = if bytes.starts_with(b"\xff\xd8\xff") {
        ("jpg", "jpeg_pipe")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        ("png", "png_pipe")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ("webp", "webp_pipe")
    } else {
        return Err(BAD_IMAGE.into());
    };
    let path = dir.join(format!("{:x}.{ext}", Sha256::digest(bytes)));
    let saved = path.to_string_lossy().into_owned();
    if path.is_file() {
        return Ok(saved);
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    tmp.write_all(bytes).map_err(|e| e.to_string())?;
    // Require a real still-image frame before publishing any downloaded file.
    let status = command("ffmpeg")
        .args([
            "-v",
            "error",
            "-xerror",
            "-abort_on",
            "empty_output",
            "-f",
            demuxer,
            "-protocol_whitelist",
            "file",
            "-max_pixels",
            "25000000",
            "-i",
        ])
        .arg(tmp.path())
        .args(["-frames:v", "1", "-f", "null", "-"])
        .status()
        .map_err(|e| format!("Cannot validate the cover with FFmpeg: {e}"))?;
    if !status.success() {
        return Err("Unreadable image or larger than 25 megapixels.".into());
    }
    match tmp.persist_noclobber(&path) {
        Ok(_) => Ok(saved),
        Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists && path.is_file() => {
            Ok(saved)
        }
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_returns_only_apple_images() {
        let rows = matches(&serde_json::json!({"results": [
            {"trackName":"One","artistName":"Author","artworkUrl100":"https://is1-ssl.mzstatic.com/x/100x100bb.jpg"},
            {"collectionName":"Two","artworkUrl100":"https://notmzstatic.com/x/100x100bb.jpg"},
            {"trackName":"Three","artworkUrl100":"http://is1-ssl.mzstatic.com/x/100x100bb.jpg"}
        ]})).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "One");
        assert_eq!(rows[0].author, "Author");
        assert!(rows[0].url.ends_with("3000x3000bb.jpg"));
    }

    #[test]
    fn reject_local_and_non_https_targets() {
        for ip in [
            "0.0.0.0",
            "127.0.0.1",
            "169.254.169.254",
            "10.0.0.1",
            "192.168.1.2",
            "172.16.0.1",
            "100.64.0.1",
            "::",
            "::1",
            "fd00::1",
            "::ffff:127.0.0.1",
            "fe80::1",
            "2002:7f00:1::1",
        ] {
            assert!(!public(ip.parse().unwrap()), "{ip}");
        }
        for url in [
            "http://example.com",
            "file:///etc/hosts",
            "https://example.com:8443",
            "https://a@b.com",
        ] {
            assert!(valid_host(&Url::parse(url).unwrap()).is_err());
        }
        assert!(public("1.1.1.1".parse().unwrap()));
        assert!(public("2606:4700:4700::1111".parse().unwrap()));
    }

    #[test]
    fn pasted_image_is_validated_and_saved_once() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        assert!(data_image("data:text/plain;base64,YQ==").is_err());
        assert!(store(dir, b"<html>").is_err());
        assert!(store(dir, b"\xff\xd8\xffinvalid").is_err());
        assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
        let output = command("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=red:s=64x64",
                "-frames:v",
                "1",
                "-c:v",
                "png",
                "-f",
                "image2pipe",
                "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(output.status.success());
        let source = format!("data:image/png;base64,{}", STANDARD.encode(&output.stdout));
        let path = store(dir, &data_image(&source).unwrap()).unwrap();
        assert_eq!(path, store(dir, &output.stdout).unwrap());
        assert_eq!(fs::read(path).unwrap(), output.stdout);
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }

    #[test]
    fn optional_live_catalogue() {
        if std::env::var_os("AUDIOFORGE_TEST_WEB").is_none() {
            return;
        }
        tauri::async_runtime::block_on(async {
            let covers = search_covers("Pride and Prejudice".into()).await.unwrap();
            let bytes = fetch(Url::parse(&covers[0].url).unwrap(), MAX_IMAGE)
                .await
                .unwrap();
            let temp = tempfile::tempdir().unwrap();
            store(temp.path(), &bytes).unwrap();
        });
    }
}
