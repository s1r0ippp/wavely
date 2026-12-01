#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod artwork;
mod audio;
mod catalog;
mod desktop;
mod discovery;
mod dsp;
mod imports;
mod library;
mod listening;
mod local;
mod loudness;
mod metadata;
mod mini;
mod music_artist;
mod network;
mod online;
mod osd;
mod preload;
mod presence;
mod range_reader;
mod resources;
mod services;
mod session;
mod spectrum;
mod streaming;
mod tempo;
mod updater;
mod vk;
mod vk_browser;
mod youtube;
mod ytdlp_update;

use audio::{AudioEngine, PlaybackStatus};
use local::{LocalFiles, Track};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Manager, State, WebviewWindow};

struct Backend {
    data_dir: PathBuf,
    library_lock: Mutex<()>,
    session_lock: Mutex<()>,
    listening: Mutex<listening::Tracker>,

    files: Mutex<LocalFiles>,
    audio: AudioEngine,
    prepared_audio: Mutex<HashSet<PathBuf>>,
    prepared_streams: Mutex<StreamRegistry>,
}

const STREAM_PREFIX: &str = "wavely-stream:";
static STREAM_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
struct StreamRegistry(VecDeque<(String, Value)>);

impl StreamRegistry {
    fn insert(&mut self, resolved: Value) -> String {
        let token = format!(
            "{STREAM_PREFIX}{}",
            STREAM_ID.fetch_add(1, Ordering::Relaxed)
        );
        if self.0.len() >= 64 {
            self.0.pop_front();
        }
        self.0.push_back((token.clone(), resolved));
        token
    }

    fn get(&self, token: &str) -> Result<Value, String> {
        self.0
            .iter()
            .find(|(key, _)| key == token)
            .map(|(_, value)| value.clone())
            .ok_or_else(|| "Stream source was not prepared or has expired".to_owned())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendInfo {
    backend: &'static str,
    data_dir: String,
    legacy_library_available: bool,
}

fn legacy_path() -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA")
            .map(|dir| PathBuf::from(dir).join("my-player").join("library.json"))
            .ok_or_else(|| "APPDATA is unavailable".into())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Automatic Electron library import is currently Windows-only".into())
    }
}

async fn blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn backend_info(state: State<'_, Arc<Backend>>) -> BackendInfo {
    BackendInfo {
        backend: "Rust / Tauri 2 / rodio (no Node.js runtime)",
        data_dir: state.data_dir.display().to_string(),
        legacy_library_available: legacy_path().is_ok_and(|p| p.is_file()),
    }
}

#[tauri::command]
async fn library_load(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    let state = state.inner().clone();
    blocking(move || {
        let _guard = state.library_lock.lock().map_err(|e| e.to_string())?;
        library::load(&state.data_dir)
    })
    .await
}

#[tauri::command]
async fn library_save(state: State<'_, Arc<Backend>>, data: Value) -> Result<(), String> {
    let state = state.inner().clone();
    blocking(move || {
        let _guard = state.library_lock.lock().map_err(|e| e.to_string())?;
        library::save(&state.data_dir, data)
    })
    .await
}

#[tauri::command]
async fn library_import_electron(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    let state = state.inner().clone();
    blocking(move || {
        let _guard = state.library_lock.lock().map_err(|e| e.to_string())?;
        library::import_legacy(&state.data_dir, &legacy_path()?)
    })
    .await
}

fn track_id(track: &Value) -> Result<String, String> {
    match track.get("id") {
        Some(Value::String(id)) if !id.trim().is_empty() => Ok(id.clone()),
        Some(Value::Number(id)) => Ok(id.to_string()),
        _ => Err("Track needs a nonempty string or numeric id".into()),
    }
}

fn track_key(track: &Value) -> Result<(String, String), String> {
    Ok((
        track
            .get("source")
            .and_then(Value::as_str)
            .filter(|source| !source.is_empty())
            .unwrap_or("unknown")
            .to_owned(),
        track_id(track)?,
    ))
}

fn slim_track(track: &Value) -> Option<Value> {
    let (source, id) = track_key(track).ok()?;
    let title = track
        .get("title")?
        .as_str()
        .filter(|title| !title.is_empty())?;
    let mut slim = json!({
        "id": id, "source": source, "title": title,
        "artist": track.get("artist").and_then(Value::as_str).unwrap_or(""),
        "album": track.get("album").and_then(Value::as_str).unwrap_or(""),
        "cover": track.get("cover").and_then(Value::as_str).unwrap_or(""),
        "duration": track.get("duration").and_then(|value| {
            value.as_f64().or_else(|| value.as_str()?.parse::<f64>().ok())
        }).filter(|value| value.is_finite()).unwrap_or(0.0),
    });
    if let Some(id) = track
        .get("ytId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    {
        slim["ytId"] = json!(id);
    }
    if source == "local" {
        if let Some(path) = track.get("filePath").and_then(Value::as_str) {
            slim["filePath"] = json!(path);
        }
    }
    Some(slim)
}

fn merge_import_tracks(
    mut data: Value,
    payload: &Value,
    now: u64,
    playlist_id: &str,
) -> Result<(Value, Value), String> {
    let key = payload
        .get("key")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())
        .ok_or("Playlist key is required")?;
    let empty = Vec::new();
    let tracks = match payload.get("tracks") {
        None => &empty,
        Some(value) => value.as_array().ok_or("Tracks must be an array")?,
    };
    let lib = data
        .as_object_mut()
        .ok_or("Library JSON must be an object")?;
    for (key, default) in [
        ("history", json!([])),
        ("likes", json!({})),
        ("bannedArtists", json!({})),
    ] {
        lib.entry(key).or_insert(default);
    }
    let playlists = lib.entry("playlists").or_insert_with(|| json!([]));
    if !playlists.is_array() {
        *playlists = json!([]);
    }
    let playlists = playlists.as_array_mut().unwrap();
    let cover = payload.get("cover").and_then(Value::as_str).unwrap_or("");
    let index = match playlists
        .iter()
        .position(|playlist| playlist.get("key").and_then(Value::as_str) == Some(key))
    {
        Some(index) => index,
        None => {
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            playlists.insert(
                0,
                json!({
                    "id": playlist_id,
                    "title": if title.is_empty() { "Новый плейлист" } else { title },
                    "provider": payload.get("provider").cloned().unwrap_or(json!("custom")),
                    "key": key, "url": null, "cover": cover, "renamed": false,
                    "createdAt": now, "updatedAt": now, "tracks": [],
                }),
            );
            0
        }
    };
    let playlist = &mut playlists[index];
    let items = playlist
        .get_mut("tracks")
        .and_then(Value::as_array_mut)
        .ok_or("Playlist tracks must be an array")?;
    let mut seen: HashSet<_> = items
        .iter()
        .filter_map(|track| track_key(track).ok())
        .collect();
    let mut added = 0;
    for track in tracks.iter().filter_map(slim_track) {
        if seen.insert(track_key(&track)?) {
            items.push(track);
            added += 1;
        }
    }
    let total = items.len();
    let first_cover = items
        .first()
        .and_then(|track| track.get("cover"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    if added > 0 {
        playlist["updatedAt"] = json!(now);
        if playlist
            .get("cover")
            .and_then(Value::as_str)
            .unwrap_or("")
            .is_empty()
        {
            playlist["cover"] = json!(if cover.is_empty() {
                &first_cover
            } else {
                cover
            });
        }
    }
    let result = json!({"playlist": playlist, "added": added, "total": total});
    Ok((data, result))
}

#[tauri::command]
async fn library_import_tracks(
    state: State<'_, Arc<Backend>>,
    payload: Value,
) -> Result<Value, String> {
    let state = state.inner().clone();
    blocking(move || {
        let _guard = state.library_lock.lock().map_err(|e| e.to_string())?;
        let elapsed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?;
        let (data, result) = merge_import_tracks(
            library::load(&state.data_dir)?,
            &payload,
            elapsed.as_millis() as u64,
            &format!("pl_{:x}", elapsed.as_nanos()),
        )?;
        library::save(&state.data_dir, data)?;
        Ok(result)
    })
    .await
}

fn resolve_local_track(state: &Backend, id: &str) -> Result<PathBuf, String> {
    if let Ok(path) = state.files.lock().map_err(|e| e.to_string())?.resolve(id) {
        return Ok(path);
    }
    // Never read filePath from the command payload: only the saved catalog is trusted.
    let saved = {
        let _guard = state.library_lock.lock().map_err(|e| e.to_string())?;
        let data = library::load(&state.data_dir)?;
        catalog::find_track(&data, "local", id)?.clone()
    };
    let path = saved
        .get("filePath")
        .and_then(Value::as_str)
        .ok_or("Local track has no saved file path")?;
    let mut files = state.files.lock().map_err(|e| e.to_string())?;
    let registered = files.register(Path::new(path))?;
    files.resolve(&registered.id)
}

#[tauri::command]
async fn prepare_stream(
    app: AppHandle,
    state: State<'_, Arc<Backend>>,
    track: Value,
) -> Result<String, String> {
    let state = state.inner().clone();
    blocking(move || {
        let path = if track.get("source").and_then(Value::as_str) == Some("local") {
            resolve_local_track(&state, &track_id(&track)?)?
        } else if let Some(path) = youtube::cached_audio(&track, &state.data_dir)? {
            path
        } else {
            let resolved = youtube::resolve_stream(&track, &state.data_dir)?;
            return Ok(state
                .prepared_streams
                .lock()
                .map_err(|e| e.to_string())?
                .insert(resolved));
        };
        let path = path
            .canonicalize()
            .map_err(|e| format!("Cannot open prepared audio: {e}"))?;
        let result = path
            .to_str()
            .ok_or("Audio path is not valid UTF-8")?
            .to_owned();
        app.asset_protocol_scope()
            .allow_file(&path)
            .map_err(|e| e.to_string())?;
        state
            .prepared_audio
            .lock()
            .map_err(|e| e.to_string())?
            .insert(path);
        Ok(result)
    })
    .await
}

#[tauri::command]
async fn interface_scale(window: WebviewWindow, value: f64) -> Result<(), String> {
    if !value.is_finite() || !(0.64..=0.8).contains(&value) {
        return Err("Native interface scale must be between 0.64 and 0.8".into());
    }
    window.set_zoom(value).map_err(|e| e.to_string())
}

#[tauri::command]
fn prepare_playlist(state: State<'_, Arc<Backend>>, tracks: Vec<Value>) -> Result<Value, String> {
    preload::start(tracks, state.data_dir.clone())
}

#[tauri::command]
fn retry_preload(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    preload::retry_failed(state.data_dir.clone())
}

#[tauri::command]
fn preload_status() -> Value {
    preload::status()
}

#[tauri::command]
fn cancel_preload() -> Value {
    preload::cancel()
}

#[tauri::command]
async fn prefetch_stream(state: State<'_, Arc<Backend>>, track: Value) -> Result<(), String> {
    let dir = state.data_dir.clone();
    blocking(move || youtube::prefetch(&track, &dir).map(|_| ())).await
}

#[tauri::command]
async fn artwork_pixels(state: State<'_, Arc<Backend>>, url: String) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || artwork::pixels(&url, &dir)).await
}

#[tauri::command]
async fn retain_audio_cache(
    state: State<'_, Arc<Backend>>,
    paths: Vec<String>,
) -> Result<(), String> {
    if paths.len() > 2 {
        return Err("At most two playback slots are supported".into());
    }
    let dir = state.data_dir.clone();
    blocking(move || youtube::retain_playback(paths.into_iter().map(PathBuf::from).collect(), &dir))
        .await
}

#[tauri::command]
async fn cache_availability(
    state: State<'_, Arc<Backend>>,
    tracks: Vec<Value>,
) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || youtube::cache_availability(&tracks, &dir)).await
}

#[tauri::command]
async fn audio_cache_info(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || youtube::cache_info(&dir)).await
}

#[tauri::command]
async fn clear_audio_cache(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || youtube::clear_cache(&dir)).await
}

#[tauri::command]
async fn find_lyrics(state: State<'_, Arc<Backend>>, track: Value) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || services::find_lyrics(&track, &dir)).await
}

#[tauri::command]
async fn search_catalog(state: State<'_, Arc<Backend>>, query: String) -> Result<Value, String> {
    let state = state.inner().clone();
    blocking(move || {
        let mut result = online::search(&query, &state.data_dir)?;
        let _guard = state.library_lock.lock().map_err(|e| e.to_string())?;
        let suggestions = discovery::suggest(&query, &library::load(&state.data_dir)?);
        let mut artists = result["artists"].as_array().cloned().unwrap_or_default();
        for artist in suggestions["artists"].as_array().into_iter().flatten() {
            if !artists.iter().any(|existing| {
                existing["name"].as_str().unwrap_or("").to_lowercase()
                    == artist["name"].as_str().unwrap_or("").to_lowercase()
            }) {
                artists.push(artist.clone());
            }
        }
        result["artists"] = json!(artists);
        Ok(result)
    })
    .await
}

#[tauri::command]
async fn import_playlist(
    window: WebviewWindow,
    state: State<'_, Arc<Backend>>,
    input: String,
) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || {
        if vk::handles(&input) {
            vk_browser::import(&window, &input)
        } else if imports::handles(&input) {
            imports::import(&input)
        } else {
            online::import_playlist(&input, &dir)
        }
    })
    .await
}

#[tauri::command]
async fn open_collection(state: State<'_, Arc<Backend>>, card: Value) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || music_artist::collection(&card, &dir)).await
}

#[tauri::command]
async fn discovery_request(
    state: State<'_, Arc<Backend>>,
    action: String,
    payload: Value,
) -> Result<Value, String> {
    let state = state.inner().clone();
    blocking(move || {
        let library = {
            let _guard = state.library_lock.lock().map_err(|e| e.to_string())?;
            library::load(&state.data_dir)?
        };
        match action.as_str() {
            "home" => Ok(discovery::home(&library)),
            "suggest" => Ok(discovery::suggest(payload.as_str().unwrap_or(""), &library)),
            "artist" => discovery::artist(payload.as_str().unwrap_or(""), &state.data_dir),
            "recommend" => {
                let mut payload = payload;
                if !payload.is_object() {
                    return Err("Recommendation payload must be an object".into());
                }
                payload["library"] = library;
                discovery::recommend(&payload, &state.data_dir)
            }
            _ => Err("Unknown discovery action".into()),
        }
    })
    .await
}

#[tauri::command]
async fn network_settings(
    state: State<'_, Arc<Backend>>,
    action: String,
    settings: Option<Value>,
) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || match action.as_str() {
        "get" => network::get(&dir),
        "save" => network::save(&dir, settings.ok_or("Settings are required")?),
        "browserGet" => network::browser_get(&dir),
        "browserSave" => network::browser_save(&dir, settings.ok_or("Settings are required")?),
        _ => Err("Unknown settings action".into()),
    })
    .await
}

#[tauri::command]
async fn local_pick_folder(state: State<'_, Arc<Backend>>) -> Result<Vec<Track>, String> {
    let state = state.inner().clone();
    blocking(move || {
        let Some(root) = rfd::FileDialog::new()
            .set_title("Wavely — audio folder")
            .pick_folder()
        else {
            return Ok(Vec::new());
        };
        let paths = services::scan_folder(&root)?;
        let mut files = state.files.lock().map_err(|e| e.to_string())?;
        paths.iter().map(|path| files.register(path)).collect()
    })
    .await
}

#[tauri::command]
async fn window_action(window: WebviewWindow, action: String) -> Result<(), String> {
    let result = match action.as_str() {
        "minimize" => window.minimize(),
        "toggleMaximize" => {
            if window.is_maximized().map_err(|e| e.to_string())? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "close" => window.close(),
        "drag" => window.start_dragging(),
        _ => return Err("Unknown window action".into()),
    };
    result.map_err(|e| e.to_string())
}

#[tauri::command]
async fn local_pick_files(state: State<'_, Arc<Backend>>) -> Result<Vec<Track>, String> {
    let state = state.inner().clone();
    blocking(move || {
        let selected = rfd::FileDialog::new()
            .set_title("Wavely Rust Preview — select audio")
            .add_filter("Audio", local::EXTENSIONS)
            .pick_files()
            .unwrap_or_default();
        let mut files = state.files.lock().map_err(|e| e.to_string())?;
        selected.iter().map(|path| files.register(path)).collect()
    })
    .await
}

#[tauri::command]
async fn audio_play(state: State<'_, Arc<Backend>>, id: String) -> Result<(), String> {
    let state = state.inner().clone();
    blocking(move || {
        let path = state
            .files
            .lock()
            .map_err(|e| e.to_string())?
            .resolve(&id)?;
        state.audio.play(path)
    })
    .await
}

#[tauri::command]
async fn library_play(
    state: State<'_, Arc<Backend>>,
    source: String,
    id: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    blocking(move || {
        let track = {
            let _guard = state.library_lock.lock().map_err(|e| e.to_string())?;
            let library = library::load(&state.data_dir)?;
            catalog::find_track(&library, &source, &id)?.clone()
        };
        let path = if source == "local" {
            let path = track
                .get("filePath")
                .and_then(Value::as_str)
                .ok_or("Local track has no saved file path")?;
            let mut files = state.files.lock().map_err(|e| e.to_string())?;
            let registered = files.register(std::path::Path::new(path))?;
            files.resolve(&registered.id)?
        } else {
            youtube::prepare(&track, &state.data_dir)?
        };
        state.audio.play(path)
    })
    .await
}

#[tauri::command]
async fn audio_control(
    state: State<'_, Arc<Backend>>,
    action: String,
    value: Option<f64>,
) -> Result<(), String> {
    let state = state.inner().clone();
    blocking(move || match action.as_str() {
        "pause" => state.audio.pause(),
        "resume" => state.audio.resume(),
        "stop" => state.audio.stop(),
        "volume" => state
            .audio
            .volume(value.ok_or("Volume is required")? as f32),
        "seek" => state.audio.seek(value.ok_or("Position is required")?),
        _ => Err("Unknown audio action".into()),
    })
    .await
}

// Keep named IPC fields compatible with the native media bridge.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn native_audio_load(
    app: AppHandle,
    state: State<'_, Arc<Backend>>,
    token: u64,
    path: String,
    volume: f32,
    position: f64,
    autoplay: bool,
    crossfade: Option<f64>,
) -> Result<Value, String> {
    let state = state.inner().clone();
    state.audio.reserve(token)?;
    blocking(move || {
        state.audio.check_token(token)?;
        if path.starts_with(STREAM_PREFIX) {
            let resolved = state
                .prepared_streams
                .lock()
                .map_err(|e| e.to_string())?
                .get(&path)?;
            let url = resolved["url"].as_str().ok_or("Invalid prepared stream")?;
            let (reader, byte_len) = range_reader::HttpRangeReader::new(
                url,
                resolved["userAgent"].as_str(),
                &state.data_dir,
            )?;
            state.audio.check_token(token)?;
            // HTTP probing and decoder initialization must never occupy the audio worker.
            let errors = reader.errors();
            let source = streaming::from_reader(reader, byte_len, "m4a")?.with_read_errors(errors);
            state.audio.check_token(token)?;
            return serde_json::to_value(state.audio.load_stream(
                token,
                source,
                volume,
                position,
                autoplay,
                crossfade.unwrap_or(0.0),
            )?)
            .map_err(|e| e.to_string());
        }
        let path = PathBuf::from(path)
            .canonicalize()
            .map_err(|e| format!("Cannot open prepared audio: {e}"))?;
        // Only successful prepare_stream results are native-load capabilities.
        // Scope alone may also allow artwork or broad configured directories.
        if !path.is_file()
            || !state
                .prepared_audio
                .lock()
                .map_err(|e| e.to_string())?
                .contains(&path)
            || !app.asset_protocol_scope().is_allowed(&path)
        {
            return Err("Audio path was not prepared or is outside the allowed asset scope".into());
        }
        serde_json::to_value(state.audio.load(
            token,
            path,
            volume,
            position,
            autoplay,
            crossfade.unwrap_or(0.0),
        )?)
        .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
async fn native_audio_normalization(
    state: State<'_, Arc<Backend>>,
    token: u64,
    gain: f32,
) -> Result<Value, String> {
    let audio = state.audio.clone();
    blocking(move || {
        serde_json::to_value(audio.normalization(token, gain)?).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
async fn native_audio_loudness(
    app: AppHandle,
    state: State<'_, Arc<Backend>>,
    path: String,
) -> Result<Value, String> {
    let state = state.inner().clone();
    blocking(move || {
        let path = PathBuf::from(path)
            .canonicalize()
            .map_err(|e| format!("Cannot open prepared audio: {e}"))?;
        if !path.is_file()
            || !state
                .prepared_audio
                .lock()
                .map_err(|e| e.to_string())?
                .contains(&path)
            || !app.asset_protocol_scope().is_allowed(&path)
        {
            return Err("Audio path was not prepared or is outside the allowed asset scope".into());
        }
        loudness::analyze(&path)
    })
    .await
}

#[tauri::command]
async fn native_audio_cancel(state: State<'_, Arc<Backend>>, token: u64) -> Result<Value, String> {
    let audio = state.audio.clone();
    audio.reserve(token)?;
    blocking(move || serde_json::to_value(audio.cancel(token)?).map_err(|e| e.to_string())).await
}

#[tauri::command]
async fn native_audio_control(
    state: State<'_, Arc<Backend>>,
    token: u64,
    action: String,
    value: Option<f64>,
) -> Result<Value, String> {
    let audio = state.audio.clone();
    if action == "stop" {
        audio.reserve(token)?;
    }
    blocking(move || {
        serde_json::to_value(audio.control(token, &action, value)?).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
async fn audio_effects(state: State<'_, Arc<Backend>>, settings: Value) -> Result<(), String> {
    let audio = state.audio.clone();
    blocking(move || audio.effects(settings)).await
}

#[tauri::command]
fn audio_spectrum(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    serde_json::to_value(state.audio.spectrum()).map_err(|error| error.to_string())
}

#[tauri::command]
async fn audio_status(state: State<'_, Arc<Backend>>) -> Result<PlaybackStatus, String> {
    let state = state.inner().clone();
    blocking(move || state.audio.status()).await
}

#[tauri::command]
fn configure_shortcuts(app: AppHandle, bindings: Value) -> Result<Value, String> {
    desktop::configure(app, bindings)
}

#[tauri::command]
fn suspend_shortcuts(app: AppHandle, suspended: bool) -> Result<Value, String> {
    desktop::suspend(app, suspended)
}

#[tauri::command]
async fn osd_warm(app: AppHandle) -> Result<(), String> {
    blocking(move || osd::warm(&app)).await
}

#[tauri::command]
async fn show_shortcut_osd(app: AppHandle, payload: Value) -> Result<(), String> {
    blocking(move || osd::show(&app, payload)).await
}

#[tauri::command]
async fn osd_ready(app: AppHandle) -> Result<(), String> {
    blocking(move || osd::ready(app)).await
}

fn mini_sender(window: &WebviewWindow, label: &str) -> Result<(), String> {
    if window.label() == label {
        Ok(())
    } else {
        Err("Mini-player command denied for this window".into())
    }
}

#[tauri::command]
async fn mini_toggle(app: AppHandle, window: WebviewWindow) -> Result<Value, String> {
    mini_sender(&window, "main")?;
    blocking(move || mini::toggle(app)).await
}
#[tauri::command]
async fn mini_update(app: AppHandle, window: WebviewWindow, payload: Value) -> Result<(), String> {
    mini_sender(&window, "main")?;
    blocking(move || mini::update(app, payload)).await
}
#[tauri::command]
async fn mini_levels(app: AppHandle, window: WebviewWindow, levels: Value) -> Result<(), String> {
    mini_sender(&window, "main")?;
    blocking(move || mini::levels(app, levels)).await
}
#[tauri::command]
async fn mini_ready(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    mini_sender(&window, "mini-player")?;
    blocking(move || mini::ready(app)).await
}
#[tauri::command]
async fn mini_command(
    app: AppHandle,
    window: WebviewWindow,
    action: String,
    value: Value,
) -> Result<(), String> {
    mini_sender(&window, "mini-player")?;
    blocking(move || mini::command(app, action, value)).await
}

#[tauri::command]
fn desktop_exit(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
async fn local_duplicates(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    let paths = state.files.lock().map_err(|e| e.to_string())?.paths();
    blocking(move || metadata::duplicates(&paths)).await
}

#[tauri::command]
async fn presence_get(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || presence::get(&dir)).await
}

#[tauri::command]
async fn presence_save(state: State<'_, Arc<Backend>>, settings: Value) -> Result<Value, String> {
    let dir = state.data_dir.clone();
    blocking(move || presence::save(&dir, settings)).await
}

#[tauri::command]
async fn presence_update(state: State<'_, Arc<Backend>>, payload: Value) -> Result<(), String> {
    let dir = state.data_dir.clone();
    blocking(move || {
        presence::initialize(&dir)?;
        presence::update(payload)
    })
    .await
}

#[tauri::command]
fn listening_update(state: State<'_, Arc<Backend>>, payload: Value) -> Result<Value, String> {
    state
        .listening
        .lock()
        .map_err(|e| e.to_string())?
        .observe(&payload, std::time::Instant::now())
}

#[tauri::command]
fn listening_status(state: State<'_, Arc<Backend>>) -> Result<Value, String> {
    Ok(state
        .listening
        .lock()
        .map_err(|e| e.to_string())?
        .snapshot())
}

#[tauri::command]
async fn session_load(state: State<'_, Arc<Backend>>) -> Result<Option<Value>, String> {
    let state = state.inner().clone();
    blocking(move || {
        let _guard = state.session_lock.lock().map_err(|e| e.to_string())?;
        session::load(&state.data_dir)
    })
    .await
}

#[tauri::command]
async fn session_save(state: State<'_, Arc<Backend>>, data: Value) -> Result<(), String> {
    let state = state.inner().clone();
    blocking(move || {
        let _guard = state.session_lock.lock().map_err(|e| e.to_string())?;
        session::save(&state.data_dir, data)
    })
    .await
}

#[tauri::command]
fn updates_status(
    window: WebviewWindow,
    state: State<'_, updater::Worker>,
) -> Result<updater::Reply, String> {
    mini_sender(&window, "main")?;
    Ok(state.status())
}

#[tauri::command]
async fn updates_check(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, updater::Worker>,
) -> Result<updater::Reply, String> {
    mini_sender(&window, "main")?;
    Ok(state.check(&app).await)
}

#[tauri::command]
async fn updates_download(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, updater::Worker>,
) -> Result<updater::Reply, String> {
    mini_sender(&window, "main")?;
    Ok(state.download(&app).await)
}

#[tauri::command]
async fn updates_install(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, updater::Worker>,
) -> Result<updater::Reply, String> {
    mini_sender(&window, "main")?;
    Ok(state.install(&app).await)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            app.manage(updater::Worker::new(app.package_info().version.to_string()));
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            app.manage(Arc::new(Backend {
                data_dir,
                library_lock: Mutex::new(()),
                session_lock: Mutex::new(()),
                listening: Mutex::new(listening::Tracker::default()),

                files: Mutex::new(LocalFiles::default()),
                audio: AudioEngine::new(),
                prepared_audio: Mutex::new(HashSet::new()),
                prepared_streams: Mutex::new(StreamRegistry::default()),
            }));
            desktop::setup(app)?;
            ytdlp_update::start();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            backend_info,
            updates_status,
            updates_check,
            updates_download,
            updates_install,
            session_load,
            session_save,
            listening_update,
            listening_status,
            presence_get,
            presence_save,
            presence_update,
            configure_shortcuts,
            suspend_shortcuts,
            show_shortcut_osd,
            osd_warm,
            osd_ready,
            mini_toggle,
            mini_update,
            mini_levels,
            mini_ready,
            mini_command,
            desktop_exit,
            local_duplicates,
            library_load,
            library_save,
            library_import_electron,
            library_import_tracks,
            prepare_stream,
            prefetch_stream,
            prepare_playlist,
            preload_status,
            retry_preload,
            cancel_preload,
            interface_scale,
            find_lyrics,
            search_catalog,
            discovery_request,
            open_collection,
            network_settings,
            import_playlist,
            local_pick_folder,
            artwork_pixels,
            retain_audio_cache,
            cache_availability,
            audio_cache_info,
            clear_audio_cache,
            window_action,
            local_pick_files,
            audio_play,
            library_play,
            audio_control,
            audio_effects,
            native_audio_load,
            native_audio_normalization,
            native_audio_loudness,
            native_audio_cancel,
            native_audio_control,
            audio_status,
            audio_spectrum
        ])
        .run(tauri::generate_context!())
        .expect("Failed to run Wavely Rust Preview");
}

#[cfg(test)]
mod tests {
    #[test]
    fn stream_registry_is_bounded_and_only_accepts_issued_tokens() {
        let mut registry = super::StreamRegistry::default();
        let first = registry.insert(serde_json::json!({"url": "private"}));
        assert!(first.starts_with(super::STREAM_PREFIX));
        assert!(!first.contains("private"));
        assert!(registry.get("https://untrusted.example").is_err());
        for _ in 0..63 {
            registry.insert(serde_json::json!({"url": "private"}));
        }
        assert!(registry.get(&first).is_ok());
        let last = registry.insert(serde_json::json!({"url": "last"}));
        assert!(registry.get(&first).is_err());
        assert_eq!(registry.get(&last).unwrap()["url"], "last");
        assert_eq!(registry.0.len(), 64);
    }

    use super::*;

    #[test]
    fn import_preserves_fields_and_deduplicates_by_source_and_id() {
        let original = json!({
            "custom": {"nested": [1, true]}, "history": [{"keep": true}],
            "likes": {"keep": 1}, "bannedArtists": {"keep": 2},
            "playlists": [{
                "id": "existing", "key": "mix", "title": "Renamed", "renamed": true,
                "extra": 42, "cover": "old-cover", "updatedAt": 1,
                "tracks": [{"source": "youtube", "id": "7", "title": "Old", "ytId": "saved-id"}]
            }, {"key": "other", "tracks": []}]
        });
        let payload = json!({"key": "mix", "title": "Ignored", "cover": "new-cover", "tracks": [
            {"source": "youtube", "id": 7, "title": "Duplicate", "ytId": "replacement"},
            {"source": "spotify", "id": 7, "title": "New", "duration": "12.5", "url": "expired", "filePath": "untrusted"},
            {"source": "spotify", "id": "7", "title": "Duplicate in batch"},
            null, {"title": "No ID"}, {"id": 1}, {"id": 2, "title": ""}
        ]});
        let (data, result) =
            merge_import_tracks(original.clone(), &payload, 100, "unused").unwrap();
        for field in ["custom", "history", "likes", "bannedArtists"] {
            assert_eq!(data[field], original[field]);
        }
        assert_eq!(data["playlists"][1], original["playlists"][1]);
        let playlist = &result["playlist"];
        assert_eq!(result["added"], 1);
        assert_eq!(result["total"], 2);
        for field in ["id", "title", "renamed", "extra", "cover"] {
            assert_eq!(playlist[field], original["playlists"][0][field]);
        }
        assert_eq!(playlist["updatedAt"], 100);
        assert_eq!(playlist["tracks"][0]["ytId"], "saved-id");
        assert_eq!(playlist["tracks"][1]["id"], "7");
        assert_eq!(playlist["tracks"][1]["duration"], 12.5);
        assert!(playlist["tracks"][1].get("url").is_none());
        assert!(playlist["tracks"][1].get("filePath").is_none());
        let (again, result) = merge_import_tracks(data.clone(), &payload, 200, "unused").unwrap();
        assert_eq!(again, data);
        assert_eq!(result["added"], 0);
    }

    #[test]
    fn import_creates_playlist_and_slims_local_metadata() {
        let payload = json!({"key": "local", "title": "  My files  ", "tracks": [
            {"source": "local", "id": 1, "title": "Song", "filePath": "saved.mp3", "ytId": "video", "streamUrl": "expired", "custom": true},
            {"id": 2, "title": "Unknown source"},
            {"source": "", "id": "2", "title": "Duplicate unknown"}
        ]});
        let (data, result) = merge_import_tracks(
            json!({"playlists": null, "future": 9}),
            &payload,
            50,
            "pl_test",
        )
        .unwrap();
        assert_eq!(data["future"], 9);
        assert_eq!(data["history"], json!([]));
        assert_eq!(data["likes"], json!({}));
        assert_eq!(result["added"], 2);
        assert_eq!(result["playlist"]["id"], "pl_test");
        assert_eq!(result["playlist"]["title"], "My files");
        assert_eq!(result["playlist"]["provider"], "custom");
        let track = &result["playlist"]["tracks"][0];
        assert_eq!(track["filePath"], "saved.mp3");
        assert_eq!(track["ytId"], "video");
        assert!(track.get("streamUrl").is_none());
        assert!(track.get("custom").is_none());
        assert_eq!(result["playlist"]["tracks"][1]["source"], "unknown");
    }

    #[test]
    fn import_sets_cover_only_when_adding_and_rejects_invalid_payloads() {
        let lib = json!({"playlists": [{"key": "mix", "cover": "", "tracks": [], "updatedAt": 1}]});
        let payload =
            json!({"key": "mix", "tracks": [{"id": 1, "title": "Song", "cover": "track-cover"}]});
        let (_, result) = merge_import_tracks(lib.clone(), &payload, 2, "unused").unwrap();
        assert_eq!(result["playlist"]["cover"], "track-cover");
        let (unchanged, _) = merge_import_tracks(
            lib.clone(),
            &json!({"key": "mix", "cover": "unused"}),
            2,
            "unused",
        )
        .unwrap();
        assert_eq!(unchanged["playlists"], lib["playlists"]);
        for payload in [
            json!({}),
            json!({"key": ""}),
            json!({"key": "mix", "tracks": null}),
            json!({"key": "mix", "tracks": {}}),
        ] {
            assert!(merge_import_tracks(lib.clone(), &payload, 2, "unused").is_err());
        }
        assert!(merge_import_tracks(Value::Null, &json!({"key": "mix"}), 2, "unused").is_err());
    }
}
