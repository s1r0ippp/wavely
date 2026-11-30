use serde_json::{json, Map, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use tempfile::NamedTempFile;

const FILE_NAME: &str = "session.json";
const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_TRACKS: usize = 500;
const MAX_POSITION: f64 = 604_800.0;

/// Read and sanitize a version-one session without changing the stored file.
pub fn load(dir: &Path) -> Result<Option<Value>, String> {
    let path = dir.join(FILE_NAME);
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Cannot open {}: {error}", path.display())),
    };
    let mut bytes = Vec::new();
    // Bound the read even if the file grows after it is opened.
    file.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Cannot read {}: {error}", path.display()))?;
    if bytes.len() > MAX_BYTES {
        return Err("Session exceeds the 2 MiB limit".into());
    }
    let data =
        serde_json::from_slice(&bytes).map_err(|error| format!("Invalid session JSON: {error}"))?;
    sanitize(data).map(Some)
}

/// Validate before touching the filesystem, then atomically replace the session.
pub fn save(dir: &Path, data: Value) -> Result<(), String> {
    let data = sanitize(data)?;
    let bytes =
        serde_json::to_vec(&data).map_err(|error| format!("Cannot serialize session: {error}"))?;
    if bytes.len() > MAX_BYTES {
        return Err("Session exceeds the 2 MiB limit".into());
    }
    fs::create_dir_all(dir).map_err(|error| format!("Cannot create {}: {error}", dir.display()))?;
    // Persist on the same filesystem; dropping a failed temporary removes it.
    let mut temporary = NamedTempFile::new_in(dir)
        .map_err(|error| format!("Cannot create session temporary file: {error}"))?;
    temporary
        .write_all(&bytes)
        .map_err(|error| format!("Cannot write session temporary file: {error}"))?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| format!("Cannot sync session temporary file: {error}"))?;
    temporary
        .persist(dir.join(FILE_NAME))
        .map_err(|error| format!("Cannot replace session: {error}"))?;
    Ok(())
}

fn sanitize(data: Value) -> Result<Value, String> {
    let object = data.as_object().ok_or("Session must be an object")?;
    if object.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("Session version must be 1".into());
    }
    let queue = object
        .get("queue")
        .and_then(Value::as_array)
        .ok_or("Session queue must be an array")?;
    if queue.len() > MAX_TRACKS {
        return Err("Session queue exceeds 500 tracks".into());
    }
    let index = object
        .get("index")
        .and_then(Value::as_u64)
        .ok_or("Session index must be a nonnegative integer")?;
    if (queue.is_empty() && index != 0) || (!queue.is_empty() && index >= queue.len() as u64) {
        return Err("Session index is outside the queue".into());
    }
    let position = object
        .get("position")
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite() && (0.0..=MAX_POSITION).contains(number))
        .ok_or("Session position must be finite and between 0 and 604800 seconds")?;
    let wave = object
        .get("wave")
        .and_then(Value::as_bool)
        .ok_or("Session wave must be a boolean")?;
    let queue = queue
        .iter()
        .enumerate()
        .map(|(index, track)| slim_track(track).map_err(|error| format!("Track {index}: {error}")))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({
        "version": 1,
        "queue": queue,
        "index": index,
        "position": position,
        "wave": wave
    }))
}

fn slim_track(track: &Value) -> Result<Value, String> {
    let object = track.as_object().ok_or("must be an object")?;
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .ok_or("id must be a nonempty string")?;
    let title = object
        .get("title")
        .and_then(Value::as_str)
        .ok_or("title must be a string")?;
    let source = object
        .get("source")
        .and_then(Value::as_str)
        .filter(|source| {
            matches!(
                *source,
                "youtube" | "spotify" | "deezer" | "public-vk" | "vk" | "unknown" | "local"
            )
        })
        .ok_or("source is missing or unsupported")?;
    let mut slim = Map::new();
    slim.insert("id".into(), Value::String(id.into()));
    slim.insert("source".into(), Value::String(source.into()));
    slim.insert("title".into(), Value::String(title.into()));
    for key in ["artist", "album", "cover", "ytId", "filePath"] {
        match object.get(key) {
            Some(Value::String(value)) => {
                slim.insert(key.into(), Value::String(value.clone()));
            }
            None | Some(Value::Null) => {}
            Some(_) => return Err(format!("{key} must be a string")),
        }
    }
    if let Some(duration) = object.get("duration").filter(|value| !value.is_null()) {
        if !duration
            .as_f64()
            .is_some_and(|number| number.is_finite() && number >= 0.0)
        {
            return Err("duration must be a finite nonnegative number".into());
        }
        slim.insert("duration".into(), duration.clone());
    }
    Ok(Value::Object(slim))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn session() -> Value {
        json!({
            "version": 1,
            "queue": [{
                "id": "local:one", "source": "local", "title": "音楽",
                "artist": "Artist", "album": "Album", "cover": "cover.jpg",
                "duration": 123.5, "filePath": "C:\\Music\\one.flac"
            }],
            "index": 0, "position": 42.5, "wave": false
        })
    }

    #[test]
    fn missing_returns_none_without_creating_directory() {
        let root = tempdir().unwrap();
        let dir = root.path().join("missing");
        assert_eq!(load(&dir).unwrap(), None);
        assert!(!dir.exists());
    }

    #[test]
    fn local_queue_roundtrips_and_overwrites_atomically() {
        let root = tempdir().unwrap();
        let dir = root.path().join("session");
        save(&dir, session()).unwrap();
        assert_eq!(load(&dir).unwrap(), Some(session()));
        let mut replacement = session();
        replacement["queue"].as_array_mut().unwrap().push(json!({
            "id": "youtube:two", "source": "youtube", "title": "Two", "ytId": "two"
        }));
        replacement["index"] = json!(1);
        replacement["position"] = json!(604800.0);
        replacement["wave"] = json!(true);
        save(&dir, replacement.clone()).unwrap();
        assert_eq!(load(&dir).unwrap(), Some(replacement));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn unknown_fields_and_stream_urls_are_stripped_on_save_and_load() {
        let root = tempdir().unwrap();
        let mut data = session();
        data["extra"] = json!({"secret": true});
        data["queue"][0]["streamUrl"] = json!("https://example.test/signed?token=secret");
        data["queue"][0]["url"] = json!("https://example.test/audio");
        data["queue"][0]["extra"] = json!({"streamUrl": "nested"});
        save(root.path(), data.clone()).unwrap();
        let stored = fs::read(root.path().join(FILE_NAME)).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&stored).unwrap(), session());
        fs::write(
            root.path().join(FILE_NAME),
            serde_json::to_vec(&data).unwrap(),
        )
        .unwrap();
        let original = fs::read(root.path().join(FILE_NAME)).unwrap();
        assert_eq!(load(root.path()).unwrap(), Some(session()));
        assert_eq!(fs::read(root.path().join(FILE_NAME)).unwrap(), original);
    }

    #[test]
    fn accepts_all_sources_and_empty_queue() {
        let root = tempdir().unwrap();
        for source in [
            "youtube",
            "spotify",
            "deezer",
            "public-vk",
            "vk",
            "unknown",
            "local",
        ] {
            let mut data = session();
            data["queue"][0]["source"] = json!(source);
            save(root.path(), data.clone()).unwrap();
            assert_eq!(load(root.path()).unwrap(), Some(data));
        }
        let empty = json!({"version": 1, "queue": [], "index": 0, "position": 0.0, "wave": true});
        save(root.path(), empty.clone()).unwrap();
        assert_eq!(load(root.path()).unwrap(), Some(empty));
    }

    #[test]
    fn invalid_saves_preserve_existing_bytes_and_leave_no_temporary_files() {
        let root = tempdir().unwrap();
        save(root.path(), session()).unwrap();
        let path = root.path().join(FILE_NAME);
        let original = fs::read(&path).unwrap();
        let mut invalid = vec![Value::Null, json!([])];
        for (key, value) in [
            ("version", json!(2)),
            ("queue", json!({})),
            ("index", json!(-1)),
            ("index", json!(1)),
            ("index", json!(0.5)),
            ("position", json!(-0.1)),
            ("position", json!(604800.1)),
            ("position", Value::Null),
            ("wave", json!(1)),
            (
                "queue",
                json!(vec![session()["queue"][0].clone(); MAX_TRACKS + 1]),
            ),
        ] {
            let mut data = session();
            data[key] = value;
            invalid.push(data);
        }
        for (key, value) in [
            ("id", json!(" ")),
            ("id", json!(7)),
            ("title", Value::Null),
            ("source", json!("unsupported")),
            ("artist", json!([])),
            ("duration", json!(-1)),
            ("filePath", json!(true)),
            ("title", json!("x".repeat(MAX_BYTES))),
        ] {
            let mut data = session();
            data["queue"][0][key] = value;
            invalid.push(data);
        }
        for data in invalid {
            assert!(save(root.path(), data).is_err());
            assert_eq!(fs::read(&path).unwrap(), original);
            assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        }
    }

    #[test]
    fn corrupt_and_oversized_loads_preserve_bytes() {
        let root = tempdir().unwrap();
        let path = root.path().join(FILE_NAME);
        for bytes in [
            b"{broken JSON".to_vec(),
            b"null".to_vec(),
            br#"{"version":2,"queue":[],"index":0,"position":0,"wave":false}"#.to_vec(),
            vec![b' '; MAX_BYTES + 1],
        ] {
            fs::write(&path, &bytes).unwrap();
            assert!(load(root.path()).is_err());
            assert_eq!(fs::read(&path).unwrap(), bytes);
            assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        }
    }
}
