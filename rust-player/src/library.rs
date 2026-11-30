use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use tempfile::NamedTempFile;

const MAX_BYTES: usize = 16 * 1024 * 1024;
const FILE_NAME: &str = "library.json";

/// Load a library without altering it, returning defaults only when it is missing.
pub fn load(dir: &Path) -> Result<Value, String> {
    let path = dir.join(FILE_NAME);
    match File::open(&path) {
        Ok(file) => read_object(file, &path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(json!({
            "history": [],
            "likes": {},
            "bannedArtists": {},
            "playlists": []
        })),
        Err(error) => Err(format!("Cannot open {}: {error}", path.display())),
    }
}

/// Atomically replace the library, preserving all JSON object fields.
pub fn save(dir: &Path, data: Value) -> Result<(), String> {
    let bytes = serialize_object(&data)?;
    write_atomic(dir, &bytes, false)
}

/// Import an existing JSON object without overwriting a library or changing the source.
pub fn import_legacy(dir: &Path, source: &Path) -> Result<Value, String> {
    let destination = dir.join(FILE_NAME);
    match fs::symlink_metadata(&destination) {
        Ok(_) => return Err(format!("Library already exists: {}", destination.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!("Cannot inspect {}: {error}", destination.display()));
        }
    }

    let file =
        File::open(source).map_err(|error| format!("Cannot open {}: {error}", source.display()))?;
    let data = read_object(file, source)?;
    let bytes = serialize_object(&data)?;
    write_atomic(dir, &bytes, true)?;
    Ok(data)
}

fn read_object(file: File, path: &Path) -> Result<Value, String> {
    // Bound the read itself, including files that grow after being opened.
    let mut bytes = Vec::new();
    file.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Cannot read {}: {error}", path.display()))?;
    if bytes.len() > MAX_BYTES {
        return Err(format!("{} exceeds the 16 MiB limit", path.display()));
    }
    let data: Value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid JSON in {}: {error}", path.display()))?;
    require_object(&data)?;
    Ok(data)
}

fn require_object(data: &Value) -> Result<(), String> {
    if data.is_object() {
        Ok(())
    } else {
        Err("Library JSON must be an object".to_owned())
    }
}

fn serialize_object(data: &Value) -> Result<Vec<u8>, String> {
    require_object(data)?;
    let bytes =
        serde_json::to_vec(data).map_err(|error| format!("Cannot serialize library: {error}"))?;
    if bytes.len() > MAX_BYTES {
        return Err("Library exceeds the 16 MiB limit".to_owned());
    }
    Ok(bytes)
}

fn write_atomic(dir: &Path, bytes: &[u8], no_clobber: bool) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|error| format!("Cannot create {}: {error}", dir.display()))?;
    // The temporary file must be on the same filesystem as the destination.
    let mut temporary = NamedTempFile::new_in(dir)
        .map_err(|error| format!("Cannot create library temporary file: {error}"))?;
    temporary
        .write_all(bytes)
        .map_err(|error| format!("Cannot write library temporary file: {error}"))?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| format!("Cannot sync library temporary file: {error}"))?;

    let destination = dir.join(FILE_NAME);
    let file = if no_clobber {
        // Also enforce non-overwrite if another writer wins after the initial check.
        temporary.persist_noclobber(&destination)
    } else {
        temporary.persist(&destination)
    }
    .map_err(|error| format!("Cannot persist {}: {error}", destination.display()))?;
    file.sync_all()
        .map_err(|error| format!("Cannot sync {}: {error}", destination.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn missing_library_returns_defaults_without_creating_files() {
        let root = tempdir().unwrap();
        let dir = root.path().join("missing");
        assert_eq!(
            load(&dir).unwrap(),
            json!({"history": [], "likes": {}, "bannedArtists": {}, "playlists": []})
        );
        assert!(!dir.exists());
    }

    #[test]
    fn roundtrip_preserves_unknown_fields_and_replaces_existing_library() {
        let root = tempdir().unwrap();
        let dir = root.path().join("library");
        save(&dir, json!({"old": true})).unwrap();
        let data = json!({
            "history": [{"id": "song", "extra": [null, true, 42]}],
            "likes": {"song": {"custom": "value"}},
            "unknownElectronField": {"nested": ["音楽", {"future": false}]}
        });
        save(&dir, data.clone()).unwrap();
        assert_eq!(load(&dir).unwrap(), data);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn corrupt_load_preserves_original_bytes() {
        let root = tempdir().unwrap();
        let path = root.path().join(FILE_NAME);
        let bytes = b"{\"history\": [broken JSON";
        fs::write(&path, bytes).unwrap();
        assert!(load(root.path()).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn import_preserves_source_and_refuses_existing_destination() {
        let root = tempdir().unwrap();
        let source = root.path().join("electron.json");
        let bytes = b"{ \"custom\": [1, 2], \"history\": [] }\n";
        fs::write(&source, bytes).unwrap();
        let dir = root.path().join("library");
        let data = import_legacy(&dir, &source).unwrap();
        assert_eq!(data, json!({"custom": [1, 2], "history": []}));
        assert_eq!(load(&dir).unwrap(), data);
        assert_eq!(fs::read(&source).unwrap(), bytes);

        let destination = dir.join(FILE_NAME);
        let original = fs::read(&destination).unwrap();
        assert!(import_legacy(&dir, &source).is_err());
        assert_eq!(fs::read(&destination).unwrap(), original);
        assert_eq!(fs::read(&source).unwrap(), bytes);
    }

    #[test]
    fn invalid_objects_are_rejected_without_modifying_files() {
        let root = tempdir().unwrap();
        let dir = root.path().join("library");
        save(&dir, json!({"keep": true})).unwrap();
        let path = dir.join(FILE_NAME);
        let original = fs::read(&path).unwrap();
        for invalid in [
            Value::Null,
            json!([]),
            json!("text"),
            json!(42),
            json!(true),
        ] {
            assert!(save(&dir, invalid).is_err());
            assert_eq!(fs::read(&path).unwrap(), original);
        }

        let source = root.path().join("invalid.json");
        for bytes in [b"[]".as_slice(), b"null", b"{broken"] {
            fs::write(&source, bytes).unwrap();
            let target = root.path().join("not-created");
            assert!(import_legacy(&target, &source).is_err());
            assert!(!target.exists());
            assert_eq!(fs::read(&source).unwrap(), bytes);
            fs::write(&path, bytes).unwrap();
            assert!(load(&dir).is_err());
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
    }

    #[test]
    fn oversized_save_preserves_destination() {
        let root = tempdir().unwrap();
        save(root.path(), json!({"keep": true})).unwrap();
        let path = root.path().join(FILE_NAME);
        let original = fs::read(&path).unwrap();
        assert!(save(root.path(), json!({"large": "x".repeat(MAX_BYTES)})).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[test]
    fn oversized_source_is_rejected_without_changes() {
        let root = tempdir().unwrap();
        let source = root.path().join(FILE_NAME);
        // Whitespace still counts toward the input size limit.
        let mut bytes = b"{}".to_vec();
        bytes.resize(MAX_BYTES + 1, b' ');
        fs::write(&source, &bytes).unwrap();
        assert!(load(root.path()).is_err());
        let target = root.path().join("not-created");
        assert!(import_legacy(&target, &source).is_err());
        assert!(!target.exists());
        assert_eq!(fs::read(&source).unwrap(), bytes);
    }
}
