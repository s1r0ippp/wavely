//! Optional Discord IPC presence. No HTTP requests or cover URLs are sent.
//! The parent calls `initialize` once and forwards frontend get/save/update commands.
use discord_rich_presence::{activity, DiscordIpc, DiscordIpcClient};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const SETTINGS_FILE: &str = "presence.json";
const RETRY: Duration = Duration::from_secs(15);
const LASTFM_ERROR: &str = "Last.fm is not supported by the Rust presence subsystem";

const DEFAULT_DISCORD_ID: &str = "1572693488120627401";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiscordSettings {
    enabled: bool,
    client_id: String,
}

impl Default for DiscordSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            client_id: DEFAULT_DISCORD_ID.into(),
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    discord: DiscordSettings,
}

fn validate(settings: &DiscordSettings) -> Result<(), String> {
    let id = settings.client_id.as_bytes();
    if (!id.is_empty() || settings.enabled)
        && (!(17..=20).contains(&id.len()) || !id.iter().all(u8::is_ascii_digit))
    {
        return Err("Discord Application ID must contain 17–20 ASCII digits".into());
    }
    Ok(())
}

fn patched(current: &DiscordSettings, payload: Value) -> Result<DiscordSettings, String> {
    let object = payload
        .as_object()
        .ok_or("Presence settings must be an object")?;
    if object.contains_key("lastfm") {
        return Err(LASTFM_ERROR.into());
    }
    if object.keys().any(|key| key != "discord") {
        return Err("Unknown presence setting".into());
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Patch {
        enabled: Option<bool>,
        client_id: Option<String>,
    }
    let patch: Patch = serde_json::from_value(
        object
            .get("discord")
            .cloned()
            .ok_or("Missing Discord settings")?,
    )
    .map_err(|_| "Invalid Discord settings".to_string())?;
    let settings = DiscordSettings {
        enabled: patch.enabled.unwrap_or(current.enabled),
        client_id: patch.client_id.unwrap_or_else(|| current.client_id.clone()),
    };
    validate(&settings)?;
    Ok(settings)
}

fn load(dir: &Path) -> Result<DiscordSettings, String> {
    let bytes = match fs::read(dir.join(SETTINGS_FILE)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DiscordSettings::default())
        }
        Err(_) => return Err("Cannot read presence settings".into()),
    };
    let settings: Settings =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid presence settings file".to_string())?;
    validate(&settings.discord)?;
    Ok(settings.discord)
}

fn persist(dir: &Path, discord: &DiscordSettings) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|_| "Cannot create presence settings directory")?;
    let bytes = serde_json::to_vec_pretty(&Settings {
        discord: discord.clone(),
    })
    .map_err(|_| "Cannot encode presence settings")?;
    // Same-directory replacement is atomic, including when the destination exists on Windows.
    let mut file = tempfile::NamedTempFile::new_in(dir)
        .map_err(|_| "Cannot create presence settings temporary file")?;
    file.write_all(&bytes)
        .map_err(|_| "Cannot write presence settings")?;
    file.as_file()
        .sync_all()
        .map_err(|_| "Cannot flush presence settings")?;
    file.persist(dir.join(SETTINGS_FILE))
        .map_err(|_| "Cannot replace presence settings")?;
    Ok(())
}

#[derive(Clone, Debug)]
struct Playback {
    title: String,
    artist: String,
    cover: String,
    playing: bool,
    duration: f64,
    position: f64,
    received: Instant,
}

fn text(value: Option<&Value>) -> String {
    let mut result = String::new();
    for ch in value.and_then(Value::as_str).unwrap_or("").trim().chars() {
        if ch.is_control() {
            continue;
        }
        if result.len() + ch.len_utf8() > 128 {
            break;
        }
        result.push(ch);
    }
    result
}

fn discord_cover(value: Option<&Value>) -> String {
    let Some(raw) = value.and_then(Value::as_str) else {
        return String::new();
    };
    if raw.len() > 256 || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return String::new();
    }
    match reqwest::Url::parse(raw) {
        Ok(url)
            if url.scheme() == "https"
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none() =>
        {
            url.to_string()
        }
        _ => String::new(),
    }
}

impl Playback {
    fn parse(payload: Value) -> Result<Self, String> {
        let object = payload
            .as_object()
            .ok_or("Presence update must be an object")?;
        let playing = object
            .get("isPlaying")
            .and_then(Value::as_bool)
            .ok_or("Presence update requires boolean isPlaying")?;
        let seconds = |key: &str| -> Result<f64, String> {
            match object.get(key) {
                None => Ok(0.0),
                Some(value) => value
                    .as_f64()
                    .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 31_536_000.0)
                    .ok_or_else(|| format!("Invalid presence {key}")),
            }
        };
        Ok(Self {
            title: text(object.get("title")),
            artist: text(object.get("artist")),
            cover: discord_cover(object.get("cover")),
            playing,
            duration: seconds("duration")?,
            position: seconds("position")?,
            received: Instant::now(),
        })
    }

    fn activity(&self, now: Instant, epoch_ms: i64) -> Option<activity::Activity<'_>> {
        if !self.playing || self.title.is_empty() {
            return None;
        }
        // Discord requires at least two characters for details/state.
        let title = if self.title.chars().count() < 2 {
            "Unknown track"
        } else {
            &self.title
        };
        let mut result = activity::Activity::new()
            .activity_type(activity::ActivityType::Listening)
            .details(title);
        if self.artist.chars().count() >= 2 {
            result = result.state(&self.artist);
        }
        if !self.cover.is_empty() {
            result = result.assets(
                activity::Assets::new()
                    .large_image(&self.cover)
                    .large_text(title),
            );
        }
        let elapsed = now.saturating_duration_since(self.received).as_secs_f64();
        let position = if self.duration > 0.0 {
            (self.position + elapsed).min(self.duration)
        } else {
            self.position + elapsed
        };
        // Discord RPC timestamps are Unix milliseconds, not seconds.
        let start = epoch_ms.saturating_sub((position * 1000.0) as i64);
        let mut timestamps = activity::Timestamps::new().start(start);
        if self.duration > position {
            timestamps = timestamps.end(start.saturating_add((self.duration * 1000.0) as i64));
        }
        result = result.timestamps(timestamps);
        Some(result)
    }
}

#[derive(Clone, Debug)]
struct Status {
    name: &'static str,
    error: Option<&'static str>,
}
impl Status {
    fn new(name: &'static str) -> Self {
        Self { name, error: None }
    }
    fn error(message: &'static str) -> Self {
        Self {
            name: "error",
            error: Some(message),
        }
    }
}

struct Shared {
    settings: DiscordSettings,
    playback: Option<Playback>,
    revision: u64,
    status: Status,
}
impl Shared {
    fn view(&self) -> Value {
        json!({
            "discord": {
                "enabled": self.settings.enabled, "clientId": self.settings.client_id,
                "status": self.status.name, "error": self.status.error,
            },
            "lastfm": { "enabled": false, "apiKey": "", "hasSecret": false,
                "connected": false, "username": "" },
            "capabilities": { "discord": true, "lastfm": false },
        })
    }
}

struct Runtime {
    dir: PathBuf,
    shared: Arc<Mutex<Shared>>,
    wake: mpsc::SyncSender<()>,
}
static RUNTIME: OnceLock<Mutex<Option<Runtime>>> = OnceLock::new();

fn runtime() -> &'static Mutex<Option<Runtime>> {
    RUNTIME.get_or_init(|| Mutex::new(None))
}

/// Load settings once and start a single dedicated IPC worker. Repeated calls are idempotent.
pub fn initialize(dir: &Path) -> Result<(), String> {
    let mut runtime = runtime()
        .lock()
        .map_err(|_| "Presence initialization lock unavailable")?;
    if let Some(existing) = runtime.as_ref() {
        if existing.dir != dir {
            return Err("Presence already initialized with another directory".into());
        }
        return Ok(());
    }
    let settings = load(dir)?;
    let status = Status::new(if settings.enabled {
        "connecting"
    } else {
        "disabled"
    });
    let shared = Arc::new(Mutex::new(Shared {
        settings,
        playback: None,
        revision: 0,
        status,
    }));
    let (wake, receiver) = mpsc::sync_channel(1);
    let worker_shared = Arc::clone(&shared);
    thread::Builder::new()
        .name("discord-presence".into())
        .spawn(move || worker(worker_shared, receiver))
        .map_err(|_| "Cannot start Discord presence worker")?;
    *runtime = Some(Runtime {
        dir: dir.to_owned(),
        shared,
        wake,
    });
    Ok(())
}

pub fn get(dir: &Path) -> Result<Value, String> {
    initialize(dir)?;
    let runtime = runtime()
        .lock()
        .map_err(|_| "Presence initialization lock unavailable")?;
    let runtime = runtime.as_ref().ok_or("Presence is not initialized")?;
    let shared = runtime
        .shared
        .lock()
        .map_err(|_| "Presence state unavailable")?;
    Ok(shared.view())
}

pub fn save(dir: &Path, payload: Value) -> Result<Value, String> {
    initialize(dir)?;
    let runtime = runtime()
        .lock()
        .map_err(|_| "Presence initialization lock unavailable")?;
    let runtime = runtime.as_ref().ok_or("Presence is not initialized")?;
    let mut shared = runtime
        .shared
        .lock()
        .map_err(|_| "Presence state unavailable")?;
    let settings = patched(&shared.settings, payload)?;
    persist(dir, &settings)?;
    if settings != shared.settings {
        shared.status = Status::new(if settings.enabled {
            "connecting"
        } else {
            "disabled"
        });
    }
    shared.settings = settings;
    shared.revision = shared.revision.wrapping_add(1);
    let view = shared.view();
    drop(shared);
    notify(&runtime.wake)?;
    Ok(view)
}

/// Latest-value mailbox: never waits for Discord or for channel capacity.
pub fn update(payload: Value) -> Result<(), String> {
    let playback = Playback::parse(payload)?;
    let runtime = runtime()
        .lock()
        .map_err(|_| "Presence initialization lock unavailable")?;
    let runtime = runtime.as_ref().ok_or("Presence is not initialized")?;
    let mut shared = runtime
        .shared
        .lock()
        .map_err(|_| "Presence state unavailable")?;
    shared.playback = Some(playback);
    shared.revision = shared.revision.wrapping_add(1);
    drop(shared);
    notify(&runtime.wake)
}

fn notify(sender: &mpsc::SyncSender<()>) -> Result<(), String> {
    match sender.try_send(()) {
        Ok(()) | Err(mpsc::TrySendError::Full(())) => Ok(()),
        Err(mpsc::TrySendError::Disconnected(())) => {
            Err("Discord presence worker unavailable".into())
        }
    }
}

// The worker owns the client; this small interface permits tests without Discord.
trait Ipc {
    fn connect(&mut self, id: &str) -> bool;
    fn apply(&mut self, activity: Option<activity::Activity<'_>>) -> bool;
    fn close(&mut self);
}
#[derive(Default)]
struct LocalIpc(Option<DiscordIpcClient>);
impl Ipc for LocalIpc {
    fn connect(&mut self, id: &str) -> bool {
        let Ok(mut client) = DiscordIpcClient::new(id) else {
            return false;
        };
        let handshake = client.connect_ipc().and_then(|_| {
            client.send(json!({"v": 1, "client_id": id}), 0)?;
            let (_, reply) = client.recv()?;
            if reply["evt"] != "READY" {
                return Err("Discord rejected the IPC handshake / Application ID".into());
            }
            Ok(())
        });
        if handshake.is_err() {
            let _ = client.close();
            return false;
        }
        self.0 = Some(client);
        true
    }
    fn apply(&mut self, activity: Option<activity::Activity<'_>>) -> bool {
        let Some(client) = self.0.as_mut() else {
            return false;
        };
        let sent = match activity {
            Some(activity) => client.set_activity(activity),
            None => client.clear_activity(),
        };
        if sent.is_err() {
            return false;
        }
        // set_activity only writes the request; Discord can reject it afterward.
        match client.recv() {
            Ok((1, reply)) => reply["cmd"] == "SET_ACTIVITY" && reply["evt"] != "ERROR",
            _ => false,
        }
    }
    fn close(&mut self) {
        if let Some(mut client) = self.0.take() {
            let _ = client.clear_activity();
            let _ = client.close();
        }
    }
}

struct Session<C: Ipc> {
    ipc: C,
    settings: DiscordSettings,
    connected: bool,
    next_attempt: Instant,
    applied: Option<u64>,
    status: Status,
}
impl<C: Ipc> Session<C> {
    fn new(ipc: C, now: Instant) -> Self {
        Self {
            ipc,
            settings: DiscordSettings::default(),
            connected: false,
            next_attempt: now,
            applied: None,
            status: Status::new("disabled"),
        }
    }
    fn step(
        &mut self,
        settings: &DiscordSettings,
        playback: Option<&Playback>,
        revision: u64,
        now: Instant,
        epoch_ms: i64,
    ) -> Status {
        if self.settings != *settings {
            self.ipc.close();
            self.connected = false;
            self.applied = None;
            self.next_attempt = now;
            self.settings = settings.clone();
        }
        if !settings.enabled {
            self.status = Status::new("disabled");
            return self.status.clone();
        }
        if !self.connected && now >= self.next_attempt {
            self.connected = self.ipc.connect(&settings.client_id);
            self.next_attempt = now + RETRY;
            self.status = if self.connected {
                Status::new("connected")
            } else {
                Status::error("Discord IPC unavailable; open Discord. Retrying in 15 seconds.")
            };
            self.applied = None;
        }
        if self.connected && self.applied != Some(revision) {
            let activity = playback.and_then(|p| p.activity(now, epoch_ms));
            if self.ipc.apply(activity) {
                self.applied = Some(revision);
                self.status = Status::new(
                    if playback.is_some_and(|p| p.playing && !p.title.is_empty()) {
                        "active"
                    } else {
                        "idle"
                    },
                );
            } else {
                self.ipc.close();
                self.connected = false;
                self.next_attempt = now + RETRY;
                self.status = Status::error("Discord did not confirm the activity. Check Application ID and Discord Activity Privacy. Retrying in 15 seconds.");
            }
        }
        self.status.clone()
    }
}

fn worker(shared: Arc<Mutex<Shared>>, receiver: mpsc::Receiver<()>) {
    let mut session = Session::new(LocalIpc::default(), Instant::now());
    loop {
        let (settings, playback, revision) = {
            let Ok(state) = shared.lock() else {
                break;
            };
            (
                state.settings.clone(),
                state.playback.clone(),
                state.revision,
            )
        };
        let epoch_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(i64::MAX as u128) as i64;
        let status = session.step(
            &settings,
            playback.as_ref(),
            revision,
            Instant::now(),
            epoch_ms,
        );
        if let Ok(mut state) = shared.lock() {
            if state.settings == settings {
                state.status = status;
            }
        } else {
            break;
        }
        // A periodic resend also detects Discord exiting while playback is paused/unchanged.
        let wait = if settings.enabled {
            RETRY
        } else {
            Duration::from_secs(3600)
        };
        match receiver.recv_timeout(wait) {
            Ok(()) => (),
            Err(mpsc::RecvTimeoutError::Timeout) => session.applied = None,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    session.ipc.close();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enabled() -> DiscordSettings {
        DiscordSettings {
            enabled: true,
            client_id: "123456789012345678".into(),
        }
    }
    fn playing() -> Playback {
        Playback::parse(json!({"isPlaying":true, "title":"Song", "artist":"Artist",
            "position":20, "duration":100}))
        .unwrap()
    }

    #[test]
    fn built_in_app_is_available_but_presence_stays_opt_in() {
        let settings = DiscordSettings::default();
        assert_eq!(settings.client_id, "1572693488120627401");
        assert!(!settings.enabled);
    }

    #[test]
    fn activity_includes_only_public_https_cover_urls() {
        let p = Playback::parse(json!({"isPlaying":true,"title":"Song","cover":"https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg"})).unwrap();
        let activity =
            serde_json::to_value(p.activity(p.received, 1_700_000_000_000).unwrap()).unwrap();
        assert_eq!(
            activity["assets"]["large_image"],
            "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg"
        );
        for url in [
            "file:///C:/cover.png",
            "data:image/png;base64,AA==",
            "http://example.com/x",
            "https://user:password@example.com/x",
        ] {
            assert!(discord_cover(Some(&json!(url))).is_empty());
        }
    }

    #[test]
    fn validates_ids_and_rejects_lastfm_and_secrets() {
        assert!(validate(&DiscordSettings::default()).is_ok());
        assert!(validate(&enabled()).is_ok());
        for id in [
            "",
            "123",
            "１２３４５６７８９０１２３４５６７８",
            "12345678901234567x",
            "123456789012345678901",
        ] {
            assert!(validate(&DiscordSettings {
                enabled: true,
                client_id: id.into()
            })
            .is_err());
        }
        assert_eq!(
            patched(&enabled(), json!({"lastfm":{"enabled":false}})).unwrap_err(),
            LASTFM_ERROR
        );
        assert!(patched(&enabled(), json!({"discord":{"secret":"private"}})).is_err());
        assert!(patched(&enabled(), json!({"discord":{"enabled":"yes"}})).is_err());
        assert!(
            !patched(&enabled(), json!({"discord":{"enabled":false}}))
                .unwrap()
                .enabled
        );
    }

    #[test]
    fn settings_replace_atomically_and_contain_only_discord() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()).unwrap(), DiscordSettings::default());
        persist(dir.path(), &enabled()).unwrap();
        let disabled = DiscordSettings {
            enabled: false,
            ..enabled()
        };
        persist(dir.path(), &disabled).unwrap();
        assert_eq!(load(dir.path()).unwrap(), disabled);
        let value: Value =
            serde_json::from_slice(&fs::read(dir.path().join(SETTINGS_FILE)).unwrap()).unwrap();
        assert_eq!(
            value,
            json!({"discord":{"enabled":false,"clientId":"123456789012345678"}})
        );
        fs::write(dir.path().join(SETTINGS_FILE), b"bad json").unwrap();
        assert!(load(dir.path()).is_err());
    }

    #[test]
    fn activity_is_listening_with_millisecond_timestamps_and_no_cover() {
        let p = playing();
        let activity = p
            .activity(p.received + Duration::from_secs(5), 1_700_000_000_000)
            .unwrap();
        let value = serde_json::to_value(activity).unwrap();
        assert_eq!(value["type"], 2);
        assert_eq!(value["details"], "Song");
        assert_eq!(value["state"], "Artist");
        assert_eq!(value["timestamps"]["start"], 1_699_999_975_000i64);
        assert_eq!(value["timestamps"]["end"], 1_700_000_075_000i64);
        assert!(value.get("assets").is_none());
        let paused = Playback::parse(json!({"isPlaying":false})).unwrap();
        assert!(paused.activity(Instant::now(), 0).is_none());
        assert!(Playback::parse(json!({"isPlaying":true}))
            .unwrap()
            .activity(Instant::now(), 0)
            .is_none());
        assert!(Playback::parse(json!({"isPlaying":true,"duration":-1})).is_err());
        assert!(Playback::parse(json!({"isPlaying":true,"position":"bad"})).is_err());
    }

    #[test]
    fn unicode_is_bounded_and_controls_removed() {
        let p =
            Playback::parse(json!({"isPlaying":true,"title":"🎵".repeat(100),"artist":"a\n\tb"}))
                .unwrap();
        assert_eq!(p.title.len(), 128);
        assert_eq!(p.artist, "ab");
    }

    #[derive(Default)]
    struct Fake {
        available: bool,
        fail_write: bool,
        connects: usize,
        closes: usize,
        applied: Vec<bool>,
    }
    impl Ipc for Fake {
        fn connect(&mut self, _: &str) -> bool {
            self.connects += 1;
            self.available
        }
        fn apply(&mut self, activity: Option<activity::Activity<'_>>) -> bool {
            self.applied.push(activity.is_some());
            !self.fail_write
        }
        fn close(&mut self) {
            self.closes += 1;
        }
    }

    #[test]
    fn retries_after_fifteen_seconds_and_applies_latest_without_new_update() {
        let now = Instant::now();
        let mut session = Session::new(Fake::default(), now);
        let p = playing();
        assert_eq!(session.step(&enabled(), Some(&p), 1, now, 0).name, "error");
        session.ipc.available = true;
        session.step(&enabled(), Some(&p), 2, now + Duration::from_secs(14), 0);
        assert_eq!(session.ipc.connects, 1);
        assert_eq!(
            session.step(&enabled(), Some(&p), 2, now + RETRY, 0).name,
            "active"
        );
        assert_eq!(session.ipc.applied, vec![true]);
    }

    #[test]
    fn enabling_applies_retained_track_pause_clears_disable_closes() {
        let now = Instant::now();
        let mut session = Session::new(
            Fake {
                available: true,
                ..Fake::default()
            },
            now,
        );
        let p = playing();
        session.step(&DiscordSettings::default(), Some(&p), 1, now, 0);
        assert_eq!(session.ipc.connects, 0);
        session.step(&enabled(), Some(&p), 2, now, 0);
        let paused = Playback::parse(json!({"isPlaying":false})).unwrap();
        session.step(&enabled(), Some(&paused), 3, now, 0);
        assert_eq!(session.ipc.applied, vec![true, false]);
        let closes = session.ipc.closes;
        let disabled = DiscordSettings {
            enabled: false,
            ..enabled()
        };
        assert_eq!(
            session.step(&disabled, Some(&p), 4, now, 0).name,
            "disabled"
        );
        assert_eq!(session.ipc.closes, closes + 1);
    }

    #[test]
    fn write_failure_is_sanitized_and_reconnects_with_new_id() {
        let now = Instant::now();
        let mut session = Session::new(
            Fake {
                available: true,
                fail_write: true,
                ..Fake::default()
            },
            now,
        );
        assert_eq!(
            session.step(&enabled(), Some(&playing()), 1, now, 0).name,
            "error"
        );
        assert!(!session.connected);
        let changed = DiscordSettings {
            client_id: "987654321098765432".into(),
            ..enabled()
        };
        session.ipc.fail_write = false;
        assert_eq!(
            session.step(&changed, Some(&playing()), 2, now, 0).name,
            "active"
        );
        assert_eq!(session.ipc.connects, 2);
    }

    #[test]
    fn bounded_mailbox_coalesces_without_waiting() {
        let (sender, receiver) = mpsc::sync_channel(1);
        for _ in 0..10_000 {
            notify(&sender).unwrap();
        }
        assert_eq!(receiver.try_iter().count(), 1);
        drop(receiver);
        assert!(notify(&sender).is_err());
    }

    #[test]
    fn frontend_view_has_explicit_capabilities_and_no_lastfm_credentials() {
        let state = Shared {
            settings: DiscordSettings::default(),
            playback: None,
            revision: 0,
            status: Status::new("disabled"),
        };
        let value = state.view();
        assert_eq!(
            value["capabilities"],
            json!({"discord":true,"lastfm":false})
        );
        assert_eq!(value["discord"]["status"], "disabled");
        assert_eq!(
            value["lastfm"],
            json!({"enabled":false,"apiKey":"","hasSecret":false,"connected":false,"username":""})
        );
    }
}
