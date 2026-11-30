use serde_json::Value;

pub fn find_track<'a>(library: &'a Value, source: &str, id: &str) -> Result<&'a Value, String> {
    let matches = |track: &&Value| {
        track.get("source").and_then(Value::as_str) == Some(source)
            && track
                .get("id")
                .map(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| v.to_string())
                })
                .as_deref()
                == Some(id)
    };
    if let Some(track) = library
        .get("likes")
        .and_then(Value::as_object)
        .and_then(|likes| likes.values().find(matches))
    {
        return Ok(track);
    }
    if let Some(track) = library
        .get("history")
        .and_then(Value::as_array)
        .and_then(|items| items.iter().find(matches))
    {
        return Ok(track);
    }
    if let Some(playlists) = library.get("playlists").and_then(Value::as_array) {
        for playlist in playlists {
            if let Some(track) = playlist
                .get("tracks")
                .and_then(Value::as_array)
                .and_then(|items| items.iter().find(matches))
            {
                return Ok(track);
            }
        }
    }
    Err("Track is not in the copied library. Reload the library and try again.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn finds_likes_history_and_playlists_without_provider_collision() {
        let lib = json!({"likes":{"x":{"source":"youtube","id":"same"}}, "history":[{"source":"local","id":"same"}], "playlists":[{"tracks":[{"source":"deezer","id":123}]}]});
        assert_eq!(
            find_track(&lib, "local", "same").unwrap()["source"],
            "local"
        );
        assert!(find_track(&lib, "youtube", "same").is_ok());
        assert!(find_track(&lib, "deezer", "123").is_ok());
        assert!(find_track(&lib, "spotify", "same").is_err());
        assert!(find_track(&json!({"likes":null}), "local", "unknown").is_err());
    }
}
