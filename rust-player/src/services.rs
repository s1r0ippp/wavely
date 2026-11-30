use crate::local::EXTENSIONS;
use reqwest::blocking::Client;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const MAX_BODY: usize = 2 * 1024 * 1024;
const MAX_REQUESTS: usize = 3;
const TOTAL_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_FILES: usize = 5_000;
const MAX_DEPTH: usize = 6;
// Also bound work in folders containing mostly unsupported files or directories.
const MAX_ENTRIES: usize = 50_000;

struct LyricsClient {
    client: Client,
    started: Instant,
    requests: usize,
}

impl LyricsClient {
    fn new(started: Instant) -> Result<Self, String> {
        let client = Client::builder()
            .user_agent("Wavely/0.1.0 (desktop music player)")
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("LRCLIB client: {e}"))?;
        Ok(Self {
            client,
            started,
            requests: 0,
        })
    }

    fn request(&mut self, endpoint: &str, params: &[(&str, String)]) -> Result<Value, String> {
        let remaining = TOTAL_TIMEOUT
            .checked_sub(self.started.elapsed())
            .filter(|time| !time.is_zero())
            .ok_or("LRCLIB lookup timed out")?;
        if self.requests >= MAX_REQUESTS {
            return Err("LRCLIB request limit reached".into());
        }
        self.requests += 1;
        let response = self
            .client
            .get(format!("https://lrclib.net/api/{endpoint}"))
            .query(params)
            .timeout(remaining.min(Duration::from_secs(15)))
            .send()
            .map_err(|e| format!("LRCLIB request: {e}"))?;
        let status = response.status();
        if status.as_u16() == 404 || status.as_u16() == 400 {
            return Ok(Value::Null);
        }
        if !status.is_success() {
            return Err(format!("LRCLIB: HTTP {status}"));
        }
        if response
            .content_length()
            .is_some_and(|size| size > MAX_BODY as u64)
        {
            return Err("LRCLIB response exceeds 2 MiB".into());
        }
        let mut body = Vec::new();
        response
            .take(MAX_BODY as u64 + 1)
            .read_to_end(&mut body)
            .map_err(|e| format!("LRCLIB response: {e}"))?;
        if body.len() > MAX_BODY {
            return Err("LRCLIB response exceeds 2 MiB".into());
        }
        if self.started.elapsed() >= TOTAL_TIMEOUT {
            return Err("LRCLIB lookup timed out".into());
        }
        serde_json::from_slice(&body).map_err(|e| format!("Invalid LRCLIB JSON: {e}"))
    }
}

fn duration(value: &Value) -> f64 {
    value
        .as_f64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|n| n.is_finite() && *n > 0.0)
        .unwrap_or(0.0)
}

fn synced(record: &Value) -> Option<&str> {
    if record.get("instrumental").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    record
        .get("syncedLyrics")
        .and_then(Value::as_str)
        .filter(|lrc| !lrc.trim().is_empty())
}

fn pick(list: &Value, target_duration: f64) -> Option<&str> {
    let mut best = None;
    let mut best_difference = f64::INFINITY;
    for record in list.as_array()? {
        let Some(lrc) = synced(record) else { continue };
        if target_duration == 0.0 {
            return Some(lrc);
        }
        let candidate_duration = duration(&record["duration"]);
        if candidate_duration == 0.0 {
            continue;
        }
        let difference = (candidate_duration - target_duration).abs();
        if difference <= 8.0 && difference < best_difference {
            best = Some(lrc);
            best_difference = difference;
        }
    }
    best
}

// Mirrors the Electron lookup's bracket and version suffix cleanup.
fn clean(text: &str) -> String {
    let mut cleaned = String::new();
    let mut brackets = 0usize;
    for ch in text.chars() {
        match ch {
            '(' | '[' => brackets += 1,
            ')' | ']' if brackets > 0 => brackets -= 1,
            _ if brackets == 0 => cleaned.push(ch),
            _ => {}
        }
    }
    let lower = cleaned.to_lowercase();
    for (index, _) in lower.match_indices(" - ") {
        let suffix = &lower[index + 3..];
        if [
            "remaster", "live", "version", "edit", "radio", "mono", "stereo",
        ]
        .iter()
        .any(|prefix| suffix.starts_with(prefix))
        {
            // Locate the separator in the original, since Unicode lowercasing can change length.
            let separator = lower[..index].matches(" - ").count();
            if let Some((original_index, _)) = cleaned.match_indices(" - ").nth(separator) {
                return cleaned[..original_index].trim().to_owned();
            }
        }
    }
    cleaned.trim().to_owned()
}

fn cache_key(title: &str, artist: &str, seconds: f64) -> String {
    // JSON framing avoids collisions between fields containing separator characters.
    let identity = json!([title, artist, seconds]).to_string();
    format!("{:x}", Sha1::digest(identity.as_bytes()))
}

fn read_cache(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_BODY as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_BODY as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_BODY {
        return None;
    }
    String::from_utf8(bytes)
        .ok()
        .filter(|lrc| !lrc.trim().is_empty())
}

fn write_cache(path: &Path, lrc: &str) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid lyrics cache path")?;
    fs::create_dir_all(parent).map_err(|e| format!("Lyrics cache directory: {e}"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| format!("Lyrics cache tempfile: {e}"))?;
    file.write_all(lrc.as_bytes())
        .and_then(|_| file.as_file().sync_all())
        .map_err(|e| format!("Lyrics cache write: {e}"))?;
    file.persist(path)
        .map_err(|e| format!("Lyrics cache persist: {e}"))?;
    Ok(())
}

pub fn find_lyrics(track: &Value, data_dir: &Path) -> Result<Value, String> {
    let started = Instant::now();
    let title = track["title"].as_str().unwrap_or("").trim();
    let artist = track["artist"].as_str().unwrap_or("").trim();
    let album = track["album"].as_str().unwrap_or("").trim();
    let seconds = duration(&track["duration"]).round();
    let result =
        |lrc: Option<&str>, source: &str| json!({"ok": true, "lrc": lrc, "source": source});
    if title.is_empty() {
        return Ok(result(None, "lrclib"));
    }
    let cache = data_dir
        .join("lyrics")
        .join(format!("{}.lrc", cache_key(title, artist, seconds)));
    if let Some(lrc) = read_cache(&cache) {
        return Ok(result(Some(&lrc), "cache"));
    }
    let mut client = LyricsClient::new(started)?;
    let mut params = vec![("track_name", title.to_owned())];
    if !artist.is_empty() {
        params.push(("artist_name", artist.to_owned()));
    }
    if !artist.is_empty() {
        let mut exact_params = params.clone();
        if !album.is_empty() {
            exact_params.push(("album_name", album.to_owned()));
        }
        if seconds > 0.0 {
            exact_params.push(("duration", seconds.to_string()));
        }
        let exact = client.request("get", &exact_params)?;
        if exact["instrumental"].as_bool() == Some(true) {
            return Ok(result(None, "lrclib"));
        }
        if let Some(lrc) = synced(&exact) {
            // Cache failure must not discard successfully fetched lyrics.
            let _ = write_cache(&cache, lrc);
            return Ok(result(Some(lrc), "lrclib"));
        }
    }
    let list = client.request("search", &params)?;
    if let Some(lrc) = pick(&list, seconds) {
        let _ = write_cache(&cache, lrc);
        return Ok(result(Some(lrc), "lrclib"));
    }
    let cleaned_title = clean(title);
    let cleaned_artist = clean(artist);
    let fallback = if cleaned_title != title || cleaned_artist != artist {
        let mut params = vec![("track_name", cleaned_title.clone())];
        if !cleaned_artist.is_empty() {
            params.push(("artist_name", cleaned_artist));
        }
        params
    } else {
        vec![("q", format!("{artist} {title}").trim().to_owned())]
    };
    let list = client.request("search", &fallback)?;
    let lrc = pick(&list, seconds);
    if let Some(lrc) = lrc {
        let _ = write_cache(&cache, lrc);
    }
    Ok(result(lrc, "lrclib"))
}

/// A native folder dialog belongs in the caller, before acquiring the LocalFiles lock.
/// Returns at most 5,000 audio paths; the root is depth zero, with six nested levels.
pub fn scan_folder(root: &Path) -> Result<Vec<PathBuf>, String> {
    let metadata = fs::symlink_metadata(root).map_err(|e| format!("Cannot open folder: {e}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("Choose a directory that is not a symlink".into());
    }
    let mut paths = Vec::new();
    let mut entries = 0;
    scan_directory(root, 0, &mut entries, &mut paths)?;
    paths.sort();
    Ok(paths)
}

fn scan_directory(
    root: &Path,
    depth: usize,
    visited: &mut usize,
    paths: &mut Vec<PathBuf>,
) -> Result<(), String> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(root).map_err(|e| format!("Cannot read {}: {e}", root.display()))? {
        if *visited >= MAX_ENTRIES {
            return Err("Folder scan exceeds 50,000 entries".into());
        }
        *visited += 1;
        entries.push(entry.map_err(|e| format!("Cannot read folder entry: {e}"))?);
    }
    entries.sort_by_key(|entry| entry.path());
    for entry in entries {
        if paths.len() >= MAX_FILES {
            break;
        }
        let kind = entry
            .file_type()
            .map_err(|e| format!("Cannot inspect folder entry: {e}"))?;
        if kind.is_symlink() {
            continue;
        }
        let path = entry.path();
        if kind.is_dir() && depth < MAX_DEPTH {
            scan_directory(&path, depth + 1, visited, paths)?;
        } else if kind.is_file() {
            let extension = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if EXTENSIONS.contains(&extension.as_str()) {
                paths.push(path);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_nearest_synced_non_instrumental_within_eight_seconds() {
        let list = json!([
            {"duration": 200, "syncedLyrics": "wrong", "instrumental": true},
            {"duration": 200, "plainLyrics": "not synced"},
            {"duration": 200, "syncedLyrics": "  "},
            {"duration": 208, "syncedLyrics": "[00:00]boundary"},
            {"duration": 201, "syncedLyrics": "[00:00]best"},
            {"duration": 199, "syncedLyrics": "[00:00]tie"}
        ]);
        assert_eq!(pick(&list, 200.0), Some("[00:00]best"));
        assert_eq!(pick(&list, 216.0), Some("[00:00]boundary"));
        assert_eq!(pick(&list, 217.0), None);
        assert_eq!(pick(&list, 0.0), Some("[00:00]boundary"));
        assert_eq!(pick(&Value::Null, 200.0), None);
        assert_eq!(
            pick(&json!([{"syncedLyrics": "unknown duration"}]), 200.0),
            None
        );
    }

    #[test]
    fn cleans_titles_and_normalizes_duration() {
        assert_eq!(clean("Song (feat. X) [Explicit] - Remastered 2011"), "Song");
        assert_eq!(clean("İ Song - Live"), "İ Song");
        assert_eq!(duration(&json!("123.5")), 123.5);
        assert_eq!(duration(&json!("NaN")), 0.0);
        assert_eq!(duration(&json!(-10)), 0.0);
        assert_ne!(cache_key("a", "bc", 1.0), cache_key("ab", "c", 1.0));
    }

    #[test]
    fn positive_cache_is_reused_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let track = json!({"title": "Song", "artist": "Artist", "duration": "200"});
        let path = dir
            .path()
            .join("lyrics")
            .join(format!("{}.lrc", cache_key("Song", "Artist", 200.0)));
        write_cache(&path, "[00:01.00]Actual lyrics").unwrap();
        assert_eq!(
            find_lyrics(&track, dir.path()).unwrap(),
            json!({"ok": true, "lrc": "[00:01.00]Actual lyrics", "source": "cache"})
        );
        write_cache(&path, "[00:02]Replacement").unwrap();
        assert_eq!(read_cache(&path).as_deref(), Some("[00:02]Replacement"));
        fs::write(&path, "  ").unwrap();
        assert!(read_cache(&path).is_none());
        fs::write(&path, vec![b'x'; MAX_BODY + 1]).unwrap();
        assert!(read_cache(&path).is_none());
        assert_eq!(
            find_lyrics(&json!({}), dir.path()).unwrap()["lrc"],
            Value::Null
        );
    }

    #[test]
    fn scan_filters_sorts_and_limits_depth() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("z.MP3"), []).unwrap();
        fs::write(dir.path().join("a.flac"), []).unwrap();
        fs::write(dir.path().join("ignored.txt"), []).unwrap();
        let mut nested = dir.path().to_path_buf();
        for _ in 0..MAX_DEPTH {
            nested = nested.join("nested");
        }
        fs::create_dir_all(nested.join("too-deep")).unwrap();
        fs::write(nested.join("included.ogg"), []).unwrap();
        fs::write(nested.join("too-deep/excluded.mp3"), []).unwrap();
        let paths = scan_folder(dir.path()).unwrap();
        assert_eq!(paths.len(), 3);
        assert!(paths.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(paths.contains(&nested.join("included.ogg")));
        assert!(scan_folder(&dir.path().join("a.flac")).is_err());
    }

    #[test]
    fn scan_caps_audio_files() {
        let dir = tempfile::tempdir().unwrap();
        for index in 0..MAX_FILES + 2 {
            fs::write(dir.path().join(format!("{index:05}.mp3")), []).unwrap();
        }
        let paths = scan_folder(dir.path()).unwrap();
        assert_eq!(paths.len(), MAX_FILES);
        assert_eq!(paths.last().unwrap().file_name().unwrap(), "04999.mp3");
    }

    #[cfg(unix)]
    #[test]
    fn scan_does_not_follow_symlinks() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("song.mp3"), []).unwrap();
        symlink(outside.path(), dir.path().join("linked-folder")).unwrap();
        symlink(
            outside.path().join("song.mp3"),
            dir.path().join("linked.mp3"),
        )
        .unwrap();
        assert!(scan_folder(dir.path()).unwrap().is_empty());
        assert!(scan_folder(&dir.path().join("linked-folder")).is_err());
    }
}
