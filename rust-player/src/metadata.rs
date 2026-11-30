use lofty::{
    file::{AudioFile, TaggedFileExt},
    prelude::Accessor,
    probe::Probe,
};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};

use crate::local::EXTENSIONS;

pub struct Tags {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: u32,
}

pub fn inspect(path: &Path) -> Option<Tags> {
    let file = Probe::open(path).ok()?.read().ok()?;
    let tag = file.primary_tag().or_else(|| file.first_tag());
    Some(Tags {
        title: tag
            .and_then(|tag| tag.title())
            .map(|s| s.trim().to_owned())
            .unwrap_or_default(),
        artist: tag
            .and_then(|tag| tag.artist())
            .map(|s| s.trim().to_owned())
            .unwrap_or_default(),
        album: tag
            .and_then(|tag| tag.album())
            .map(|s| s.trim().to_owned())
            .unwrap_or_default(),
        duration: file.properties().duration().as_secs().min(u32::MAX as u64) as u32,
    })
}

const MAX_PATHS: usize = 5_000;
const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;

// Callers must supply only paths from the registered local-file selection.
pub fn duplicates(paths: &[PathBuf]) -> Result<Value, String> {
    if paths.len() > MAX_PATHS {
        return Err(format!(
            "Select at most {MAX_PATHS} files for duplicate analysis"
        ));
    }
    let mut sizes: BTreeMap<u64, Vec<&PathBuf>> = BTreeMap::new();
    let mut seen = HashSet::new();
    let mut scanned = 0usize;
    let mut skipped = 0usize;
    for path in paths {
        let extension = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let metadata = fs::symlink_metadata(path);
        match metadata {
            Ok(metadata)
                if metadata.is_file()
                    && !metadata.file_type().is_symlink()
                    && metadata.len() <= MAX_FILE_BYTES
                    && EXTENSIONS.contains(&extension.as_str())
                    && seen.insert(path) =>
            {
                sizes.entry(metadata.len()).or_default().push(path);
                scanned += 1;
            }
            _ => skipped += 1,
        }
    }

    let mut groups = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    for (bytes, candidates) in sizes {
        if candidates.len() < 2 {
            continue;
        }
        let mut hashes: BTreeMap<String, Vec<&PathBuf>> = BTreeMap::new();
        for path in candidates {
            match hash_file(path, bytes, &mut buffer) {
                Ok(hash) => hashes.entry(hash).or_default().push(path),
                Err(_) => {
                    scanned -= 1;
                    skipped += 1;
                }
            }
        }
        for (hash, mut paths) in hashes {
            if paths.len() > 1 {
                paths.sort();
                groups.push(json!({ "hash": hash, "bytes": bytes, "paths": paths }));
            }
        }
    }
    Ok(json!({ "ok": true, "groups": groups, "scanned": scanned, "skipped": skipped }))
}

fn hash_file(path: &Path, expected_bytes: u64, buffer: &mut [u8]) -> std::io::Result<String> {
    let file = File::open(path)?;
    let mut reader = file.take(MAX_FILE_BYTES + 1);
    let mut hasher = Sha1::new();
    let mut bytes = 0u64;
    loop {
        let count = reader.read(buffer)?;
        if count == 0 {
            break;
        }
        bytes += count as u64;
        hasher.update(&buffer[..count]);
    }
    if bytes != expected_bytes || bytes > MAX_FILE_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "File size changed during analysis",
        ));
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_tags_are_ignored() {
        let file = tempfile::Builder::new().suffix(".mp3").tempfile().unwrap();
        fs::write(file.path(), b"not an audio file").unwrap();
        assert!(inspect(file.path()).is_none());
    }

    #[test]
    fn groups_identical_contents_not_names_or_sizes() {
        let dir = tempfile::tempdir().unwrap();
        let paths: Vec<_> = ["first.mp3", "renamed.flac", "different.mp3", "unique.wav"]
            .iter()
            .map(|name| dir.path().join(name))
            .collect();
        for (path, contents) in paths
            .iter()
            .zip([b"same".as_slice(), b"same", b"else", b"unique"])
        {
            fs::write(path, contents).unwrap();
        }
        let result = duplicates(&paths).unwrap();
        assert_eq!(result["scanned"], 4);
        assert_eq!(result["skipped"], 0);
        let groups = result["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["bytes"], 4);
        assert_eq!(groups[0]["hash"], format!("{:x}", Sha1::digest(b"same")));
        assert_eq!(groups[0]["paths"], json!(&paths[..2]));
    }

    #[test]
    fn skips_invalid_inputs_and_limits_selection() {
        let dir = tempfile::tempdir().unwrap();
        let text = dir.path().join("text.txt");
        fs::write(&text, b"text").unwrap();
        let oversized = dir.path().join("large.mp3");
        File::create(&oversized)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        let result = duplicates(&[text, dir.path().join("missing.mp3"), oversized]).unwrap();
        assert_eq!(result["scanned"], 0);
        assert_eq!(result["skipped"], 3);
        assert_eq!(result["groups"], json!([]));
        assert!(duplicates(&vec![PathBuf::new(); MAX_PATHS + 1]).is_err());
    }
}
