use serde::Serialize;
use sha1::{Digest, Sha1};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

pub const EXTENSIONS: &[&str] = &[
    "mp3", "flac", "wav", "ogg", "oga", "opus", "m4a", "aac", "weba",
];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub source: &'static str,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover: String,
    pub duration: u32,
    pub file_path: String,
}

#[derive(Default)]
pub struct LocalFiles {
    files: HashMap<String, PathBuf>,
}

impl LocalFiles {
    pub fn register(&mut self, path: &Path) -> Result<Track, String> {
        let path = path
            .canonicalize()
            .map_err(|e| format!("Cannot open file: {e}"))?;
        let extension = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();
        if !path.is_file() || !EXTENSIONS.contains(&extension.as_str()) {
            return Err("Unsupported audio file".into());
        }
        // Match Electron's Windows path IDs, without the extended-length prefix.
        let display_path = path
            .to_string_lossy()
            .trim_start_matches(r"\\?\")
            .to_owned();
        let hash = format!("{:x}", Sha1::digest(display_path.to_lowercase().as_bytes()));
        let id = format!("local:{}", &hash[..16]);
        let (mut artist, mut title) = parse_name(&path);
        let mut album = String::new();
        let mut duration = 0;
        if let Some(tags) = crate::metadata::inspect(&path) {
            if !tags.title.is_empty() {
                title = tags.title;
            }
            if !tags.artist.is_empty() {
                artist = tags.artist;
            }
            album = tags.album;
            duration = tags.duration;
        }
        self.files.insert(id.clone(), path);
        Ok(Track {
            id,
            source: "local",
            title,
            artist,
            album,
            cover: String::new(),
            duration,
            file_path: display_path,
        })
    }

    pub fn paths(&self) -> Vec<PathBuf> {
        let mut paths: Vec<_> = self.files.values().cloned().collect();
        paths.sort();
        paths
    }

    pub fn resolve(&self, id: &str) -> Result<PathBuf, String> {
        self.files
            .get(id)
            .cloned()
            .ok_or_else(|| "Choose this file in the native dialog first".into())
    }
}

fn parse_name(path: &Path) -> (String, String) {
    let stem = path
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .replace('_', " ");
    let trimmed = stem.trim();
    let digits = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
    let name = if (1..=3).contains(&digits) {
        let rest = &trimmed[digits..];
        let stripped =
            rest.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '.' | ')' | '-'));
        if stripped.len() < rest.len() && !stripped.is_empty() {
            stripped
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    for separator in [" - ", " – ", " — "] {
        if let Some((artist, title)) = name.split_once(separator) {
            if !artist.trim().is_empty() && !title.trim().is_empty() {
                return (artist.trim().into(), title.trim().into());
            }
        }
    }
    (String::new(), name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_artist_and_track_number() {
        assert_eq!(
            parse_name(Path::new("01. Artist - Song_Name.flac")),
            ("Artist".into(), "Song Name".into())
        );
        assert_eq!(
            parse_name(Path::new("2026 Song.mp3")),
            ("".into(), "2026 Song".into())
        );
    }
    #[test]
    fn rejects_unselected_and_non_audio_files() {
        let mut files = LocalFiles::default();
        assert!(files.resolve("local:unknown").is_err());
        let file = tempfile::Builder::new().suffix(".txt").tempfile().unwrap();
        assert!(files.register(file.path()).is_err());
    }
    #[test]
    fn invalid_tags_fall_back_to_filename() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("01. Artist - Song_Name.mp3");
        std::fs::write(&path, b"invalid audio tags").unwrap();
        let mut files = LocalFiles::default();
        let track = files.register(&path).unwrap();
        assert_eq!(track.artist, "Artist");
        assert_eq!(track.title, "Song Name");
        assert_eq!(track.album, "");
        assert_eq!(track.duration, 0);
    }

    #[test]
    fn registered_paths_are_sorted_and_unique() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.mp3");
        let z = dir.path().join("z.mp3");
        std::fs::write(&a, b"").unwrap();
        std::fs::write(&z, b"").unwrap();
        let mut files = LocalFiles::default();
        files.register(&z).unwrap();
        files.register(&a).unwrap();
        files.register(&a).unwrap();
        assert_eq!(
            files.paths(),
            vec![a.canonicalize().unwrap(), z.canonicalize().unwrap()]
        );
    }

    #[test]
    fn ids_are_stable_and_registered_paths_are_resolvable() {
        let file = tempfile::Builder::new().suffix(".mp3").tempfile().unwrap();
        let mut files = LocalFiles::default();
        let first = files.register(file.path()).unwrap();
        let second = files.register(file.path()).unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(
            files.resolve(&first.id).unwrap(),
            file.path().canonicalize().unwrap()
        );
    }
}
