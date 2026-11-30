//! Local discovery and a bounded artist-search fallback, not personalized YouTube radio.
//! `recommend` accepts the wave-feed's seeds/exclude arrays. ID-only seeds need
//! metadata supplied as `seedTracks` or `library`; `seedArtists` may supply names.
//! `artist` uses a name as its ID (as returned by `suggest`), not a YouTube browse ID.
//! Online functions block and must be called on a worker thread.

use crate::online;
use serde_json::{json, Value};
use std::collections::HashSet;

const HOME_LIMIT: usize = 12;
const SEARCH_LIMIT: usize = 20;
const APPROXIMATION: &str =
    "Approximate recommendations from artist search, not personalized YouTube radio.";

fn text<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value
        .get(field)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn scalar_id(value: &Value) -> Option<String> {
    match value {
        Value::String(id) if !id.trim().is_empty() => Some(id.clone()),
        Value::Number(id) => Some(id.to_string()),
        _ => None,
    }
}

fn track_key(track: &Value) -> Option<String> {
    Some(format!(
        "{}:{}",
        text(track, "source").unwrap_or("unknown"),
        scalar_id(track.get("id")?)?
    ))
}

fn valid_track(track: &Value) -> bool {
    track.is_object() && track_key(track).is_some() && text(track, "title").is_some()
}

fn video_id(track: &Value) -> Option<String> {
    if text(track, "source") == Some("youtube") {
        track.get("id").and_then(scalar_id)
    } else {
        text(track, "ytId").map(str::to_owned)
    }
}

fn normalized(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn array<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value
        .get(field)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn values<'a>(value: &'a Value, field: &str) -> Vec<&'a Value> {
    value
        .get(field)
        .and_then(Value::as_object)
        .map(|items| items.values().collect())
        .unwrap_or_default()
}

fn saved_tracks(library: &Value) -> Vec<&Value> {
    let mut tracks = values(library, "likes");
    tracks.extend(array(library, "history"));
    for playlist in array(library, "playlists") {
        tracks.extend(array(playlist, "tracks"));
    }
    tracks
}

#[derive(Default)]
struct Filters {
    keys: HashSet<String>,
    videos: HashSet<String>,
    artists: HashSet<String>,
}

impl Filters {
    fn exclude_track(&mut self, track: &Value) {
        self.keys.extend(track_key(track));
        self.videos.extend(video_id(track));
    }

    fn preferences(&mut self, preferences: &Value) {
        if let Some(dislikes) = preferences.get("dislikes").and_then(Value::as_object) {
            for (key, track) in dislikes {
                self.keys.insert(key.clone());
                self.exclude_track(track);
                // Match the frontend's whole-credit dislike rule, never substrings.
                if let Some(artist) = text(track, "artist") {
                    self.artists.insert(normalized(artist));
                }
            }
        }
        if let Some(banned) = preferences.get("bannedArtists").and_then(Value::as_object) {
            for (key, artist) in banned {
                self.artists.insert(normalized(key));
                if let Some(name) = text(artist, "name") {
                    self.artists.insert(normalized(name));
                }
            }
        }
    }

    fn allows(&self, track: &Value) -> bool {
        valid_track(track)
            && !track_key(track).is_some_and(|key| self.keys.contains(&key))
            && !video_id(track).is_some_and(|id| self.videos.contains(&id))
            && !text(track, "artist").is_some_and(|name| self.artists.contains(&normalized(name)))
    }
}

/// Shelves contain only actual saved tracks. History is already newest-first.
pub fn home(library: &Value) -> Value {
    let mut filters = Filters::default();
    filters.preferences(library);
    let mut likes = values(library, "likes");
    likes.sort_by(|a, b| {
        let timestamp = |t: &Value| t.get("likedAt").and_then(Value::as_f64).unwrap_or(0.0);
        timestamp(b).total_cmp(&timestamp(a))
    });
    let mut sections = Vec::new();
    for (id, title, tracks) in [
        (
            "history",
            "Недавно слушали",
            array(library, "history").iter().collect::<Vec<_>>(),
        ),
        ("likes", "Любимые треки", likes),
    ] {
        let mut seen = HashSet::new();
        let items: Vec<Value> = tracks
            .into_iter()
            .filter(|track| filters.allows(track))
            .filter(|track| seen.insert(track_key(track).unwrap()))
            .take(HOME_LIMIT)
            .map(|track| {
                json!({
                    "kind": "track", "id": track_key(track).unwrap(),
                    "cover": text(track, "cover").unwrap_or(""),
                    "title": text(track, "title").unwrap(),
                    "subtitle": text(track, "artist").unwrap_or(""), "track": track
                })
            })
            .collect();
        if !items.is_empty() {
            sections.push(json!({"id": id, "title": title, "items": items}));
        }
    }
    json!({"ok": true, "sections": sections})
}

fn seed_artists(payload: &Value, filters: &Filters) -> Vec<String> {
    let library = &payload["library"];
    let metadata: Vec<&Value> = array(payload, "seedTracks")
        .iter()
        .chain(saved_tracks(library))
        .collect();
    let seeds = array(payload, "seeds");
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |name: &str| {
        let key = normalized(name);
        if !key.is_empty()
            && !name.chars().any(char::is_control)
            && name.chars().count() <= 200
            && !filters.artists.contains(&key)
            && seen.insert(key)
            && names.len() < 2
        {
            names.push(name.trim().to_owned());
        }
    };
    for seed in seeds {
        if seed.is_object() {
            if let Some(name) = text(seed, "artist") {
                add(name);
            }
        } else if let Some(id) = scalar_id(seed) {
            for track in &metadata {
                if video_id(track).as_deref() == Some(&id)
                    || track_key(track).as_deref() == Some(&id)
                {
                    if let Some(name) = text(track, "artist") {
                        add(name);
                    }
                }
            }
        }
    }
    for artist in array(payload, "seedArtists") {
        if let Some(name) = artist.as_str().or_else(|| text(artist, "name")) {
            add(name);
        }
    }
    names
}

fn recommendation_filters(payload: &Value) -> Filters {
    let mut filters = Filters::default();
    filters.preferences(&payload["library"]);
    filters.preferences(payload);
    for seed in array(payload, "seeds")
        .iter()
        .chain(array(payload, "exclude"))
    {
        if seed.is_object() {
            filters.exclude_track(seed);
        } else if let Some(id) = scalar_id(seed) {
            // Frontend exclusions are video IDs; also accept source:id keys.
            filters.keys.insert(id.clone());
            filters.videos.insert(id);
        }
    }
    for track in array(payload, "seedTracks") {
        filters.exclude_track(track);
    }
    // Resolve imported seeds to both their provider key and matched YouTube ID.
    for track in saved_tracks(&payload["library"]) {
        if track_key(track).is_some_and(|key| filters.keys.contains(&key))
            || video_id(track).is_some_and(|id| filters.videos.contains(&id))
        {
            filters.exclude_track(track);
        }
    }
    filters
}

fn select_tracks(result: &Value, filters: &Filters) -> Vec<Value> {
    let mut keys = HashSet::new();
    let mut videos = HashSet::new();
    array(result, "tracks")
        .iter()
        .filter(|track| filters.allows(track))
        .filter(|track| {
            keys.insert(track_key(track).unwrap())
                && video_id(track).is_none_or(|id| videos.insert(id))
        })
        .take(SEARCH_LIMIT)
        .cloned()
        .collect()
}

fn recommend_with<F>(payload: &Value, search: F) -> Result<Value, String>
where
    F: FnOnce(&str) -> Result<Value, String>,
{
    let filters = recommendation_filters(payload);
    let artists = seed_artists(payload, &filters);
    if artists.is_empty() {
        return Ok(json!({"ok": true, "tracks": [], "approximate": true,
            "warning": "Artist metadata is required for artist-search recommendations; video IDs alone are not enough."}));
    }
    // Exactly one online::search (itself capped at 20), never per-seed requests.
    let query = format!("{} mix", artists.join(" "));
    let result = search(&query)?;
    Ok(
        json!({"ok": true, "tracks": select_tracks(&result, &filters),
        "approximate": true, "warning": APPROXIMATION}),
    )
}

pub fn recommend(payload: &Value, dir: &std::path::Path) -> Result<Value, String> {
    recommend_with(payload, |query| online::search(query, dir))
}

/// Use the Music artist catalog, never a channel's general video uploads.
pub fn artist(id: &str, dir: &std::path::Path) -> Result<Value, String> {
    crate::music_artist::artist(id, dir)
}

/// Offline suggestions from following, likes, history and saved playlist metadata.
pub fn suggest(query: &str, library: &Value) -> Value {
    let query = normalized(query);
    let mut artists = Vec::new();
    if !(2..=100).contains(&query.chars().count())
        || query.starts_with("http")
        || query.chars().any(char::is_control)
    {
        return json!({"ok": true, "artists": artists});
    }
    let mut filters = Filters::default();
    filters.preferences(library);
    let mut seen = HashSet::new();
    let mut add = |name: &str, cover: &str| {
        let key = normalized(name);
        if key.contains(&query)
            && !filters.artists.contains(&key)
            && seen.insert(key)
            && artists.len() < 8
        {
            // Name IDs round-trip through artist() without claiming an online identity.
            artists.push(json!({"id": name, "name": name, "cover": cover}));
        }
    };
    for entry in values(library, "following") {
        if let Some(name) = text(entry, "name") {
            add(name, text(entry, "cover").unwrap_or(""));
        }
    }
    for track in saved_tracks(library) {
        if valid_track(track) {
            if let Some(name) = text(track, "artist") {
                add(name, text(track, "cover").unwrap_or(""));
            }
        }
    }
    json!({"ok": true, "artists": artists})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(source: &str, id: Value, artist: &str) -> Value {
        json!({"source": source, "id": id, "title": "Song", "artist": artist, "cover": "saved-cover"})
    }

    #[test]
    fn home_uses_real_tracks_filters_and_provider_identity() {
        let a = track("youtube", json!("same"), "Allowed");
        let b = track("local", json!("same"), "Allowed");
        let blocked = track("youtube", json!("blocked"), "  BAD   Artist ");
        let disliked = track("deezer", json!(42), "Disliked");
        let library = json!({"history": [null, {}, {"id": "no-title"}, a, a, b, blocked, disliked],
            "likes": {"a": a, "b": b}, "bannedArtists": {"bad artist": {"name": "Bad Artist"}},
            "dislikes": {"deezer:42": disliked}});
        let result = home(&library);
        let items = result["sections"][0]["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], "youtube:same");
        assert_eq!(items[1]["id"], "local:same");
        assert_eq!(items[0]["track"], a);
        assert_eq!(items[0]["kind"], "track");
        assert_eq!(result["sections"][1]["items"].as_array().unwrap().len(), 2);
        assert_eq!(home(&Value::Null), json!({"ok": true, "sections": []}));
        assert_eq!(
            home(&json!({"history": {}, "likes": []})),
            home(&Value::Null)
        );
    }

    #[test]
    fn shelves_are_capped_and_likes_are_newest_first() {
        let tracks: Vec<Value> = (0..20)
            .map(|id| {
                let mut t = track("deezer", json!(id), "Artist");
                t["likedAt"] = json!(id);
                t
            })
            .collect();
        let likes: serde_json::Map<String, Value> = tracks
            .iter()
            .enumerate()
            .map(|(i, t)| (i.to_string(), t.clone()))
            .collect();
        let result = home(&json!({"history": tracks, "likes": likes}));
        for section in result["sections"].as_array().unwrap() {
            assert_eq!(section["items"].as_array().unwrap().len(), HOME_LIMIT);
        }
        assert_eq!(result["sections"][1]["items"][0]["track"]["id"], 19);
    }

    #[test]
    fn recommendations_resolve_ids_and_make_one_bounded_artist_search() {
        let seed = track("spotify", json!("seed"), "Alpha");
        let mut matched = seed.clone();
        matched["ytId"] = json!("seed-video");
        let payload = json!({"seeds": ["seed-video"], "exclude": ["seen-video", "youtube:key"],
            "seedArtists": ["Alpha", "Beta", "Gamma"],
            "library": {"history": [matched]},
            "dislikes": {"youtube:disliked": true, "other": {"source":"spotify", "id":"x", "ytId":"mapped", "artist":"Disliked Artist"}},
            "bannedArtists": {"banned": {"name":"Banned"}}});
        let candidates = json!({"tracks": [
            track("youtube", json!("seed-video"), "Alpha"), seed,
            track("youtube", json!("seen-video"), "Alpha"),
            track("youtube", json!("key"), "Alpha"),
            track("youtube", json!("disliked"), "Alpha"),
            track("youtube", json!("mapped"), "Alpha"),
            track("youtube", json!("bad-artist"), "  Disliked   Artist "),
            track("youtube", json!("banned"), "BANNED"), null, {},
            track("youtube", json!("fresh"), "Alpha"),
            track("youtube", json!("fresh"), "Alpha"),
            track("youtube", json!("collab"), "Banned & Friend")
        ]});
        let result = recommend_with(&payload, |query| {
            assert_eq!(query, "Alpha Beta mix");
            Ok(candidates)
        })
        .unwrap();
        assert_eq!(result["tracks"].as_array().unwrap().len(), 2);
        assert_eq!(result["tracks"][0]["id"], "fresh");
        assert_eq!(result["approximate"], true);
    }

    #[test]
    fn no_metadata_never_invents_artists_or_calls_online() {
        for payload in [
            Value::Null,
            json!({"seeds":["abcdefghijk"]}),
            json!({"seeds":{}, "seedArtists":42}),
        ] {
            let result = recommend_with(&payload, |_| panic!("must remain offline")).unwrap();
            assert_eq!(result["tracks"], json!([]));
        }
        assert_eq!(
            recommend_with(&json!({"seedArtists":["Alpha"]}), |_| Err("offline".into())),
            Err("offline".into())
        );
    }

    #[test]
    fn selection_caps_results_and_deduplicates_matched_videos() {
        let mut tracks: Vec<Value> = (0..40)
            .map(|id| track("youtube", json!(id.to_string()), "A"))
            .collect();
        let mut imported = track("spotify", json!("imported"), "A");
        imported["ytId"] = json!("0");
        tracks.insert(1, imported);
        let selected = select_tracks(&json!({"tracks":tracks}), &Filters::default());
        assert_eq!(selected.len(), SEARCH_LIMIT);
        assert_eq!(selected[1]["id"], "1");
    }

    #[test]
    fn suggestions_are_local_unique_filtered_and_name_addressable() {
        let library = json!({"following":{"opaque-id":{"id":"opaque-id", "name":"Alpha", "cover":"portrait"}},
            "history":[track("local", json!("a"), "ALPHA"), track("local", json!("b"), "Alpine")],
            "playlists":[{"tracks":[track("deezer", json!(1), "Alone")]}],
            "bannedArtists":{"alpine":{"name":"Alpine"}}});
        let result = suggest("al", &library);
        assert_eq!(result["artists"].as_array().unwrap().len(), 2);
        assert_eq!(
            result["artists"][0],
            json!({"id":"Alpha", "name":"Alpha", "cover":"portrait"})
        );
        assert_eq!(result["artists"][0]["id"].as_str().unwrap(), "Alpha");
        assert_eq!(suggest("a", &library)["artists"], json!([]));
        assert_eq!(suggest("al", &Value::Null)["artists"], json!([]));
        assert!(artist(
            "https://youtube.com/channel/example",
            std::path::Path::new(".")
        )
        .is_err());
        assert!(artist("\nAlpha", std::path::Path::new(".")).is_err());
    }
}
