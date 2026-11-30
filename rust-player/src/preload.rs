use crate::{track_key, youtube};
use serde_json::{json, Value};
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard, OnceLock,
    },
    thread,
};

const MAX_TRACKS: usize = 500;
const STOPPING: &str = "Остановка после текущей загрузки";

struct State {
    generation: u64,
    cancelled: Arc<AtomicBool>,
    running: bool,
    total: usize,
    results: Vec<Value>,
    queued: Vec<Value>,
    current: Option<Value>,
    tracks: Vec<Value>,
    error: Option<String>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            generation: 0,
            cancelled: Arc::new(AtomicBool::new(false)),
            running: false,
            total: 0,
            results: Vec::new(),
            queued: Vec::new(),
            current: None,
            tracks: Vec::new(),
            error: None,
        }
    }
}

impl State {
    fn snapshot(&self) -> Value {
        let mut job = json!({
            "running": self.running,
            "total": self.total,
            "completed": self.results.len(),
            "results": self.results,
        });
        if !self.queued.is_empty() {
            job["items"] = json!(self.queued);
        }
        if let Some(current) = &self.current {
            job["current"] = current.clone();
        }
        if let Some(error) = &self.error {
            job["error"] = json!(error);
        }
        json!({"ok": true, "job": job})
    }

    fn begin(&mut self, tracks: &[Value]) -> Result<Vec<String>, String> {
        if self.running {
            return Err("A preload job is already running".into());
        }
        if tracks.len() > MAX_TRACKS {
            return Err("A preload job accepts at most 500 tracks".into());
        }
        // Use the same source fallback and numeric ID conversion as the library API.
        let keys = tracks
            .iter()
            .map(|track| track_key(track).map(|(source, id)| format!("{source}:{id}")))
            .collect::<Result<Vec<_>, _>>()?;
        self.generation = self
            .generation
            .checked_add(1)
            .ok_or_else(|| "Preload generation limit reached".to_owned())?;
        self.cancelled = Arc::new(AtomicBool::new(false));
        self.running = true;
        self.total = tracks.len();
        self.results.clear();
        self.queued = tracks
            .iter()
            .zip(&keys)
            .map(|(track, key)| {
                json!({
                    "key": key,
                    "title": track["title"].as_str().unwrap_or_default(),
                    "artist": track["artist"].as_str().unwrap_or_default(),
                    "status": "pending",
                })
            })
            .collect();
        self.current = None;
        self.tracks = tracks.to_vec();
        self.error = None;
        Ok(keys)
    }

    fn cancel(&mut self) {
        if self.running {
            self.cancelled.store(true, Ordering::Release);
            self.error = Some(STOPPING.into());
        }
    }

    fn can_download(&self, generation: u64, cancelled: &AtomicBool) -> bool {
        self.generation == generation && self.running && !cancelled.load(Ordering::Acquire)
    }

    fn record(&mut self, generation: u64, key: String, result: Result<PathBuf, String>) {
        if self.generation != generation || !self.running {
            return;
        }
        let result = match result {
            Ok(_) => json!({"key": key, "status": "ready"}),
            Err(error) => json!({"key": key, "status": "failed", "error": error}),
        };
        if let Some(item) = self.queued.iter_mut().find(|item| {
            item["key"] == key && (item["status"] == "downloading" || item["status"] == "pending")
        }) {
            item["status"] = result["status"].clone();
            if let Some(error) = result.get("error") {
                item["error"] = error.clone();
            }
        }
        self.current = None;
        self.results.push(result);
    }

    fn failed_tracks(&self) -> Result<Vec<Value>, String> {
        if self.running {
            return Err("A preload job is already running".into());
        }
        let tracks: Vec<_> = self
            .tracks
            .iter()
            .zip(&self.queued)
            .filter(|(_, item)| item["status"] == "failed")
            .map(|(track, _)| track.clone())
            .collect();
        if tracks.is_empty() {
            return Err("No failed preload tracks to retry".into());
        }
        Ok(tracks)
    }

    fn finish(&mut self, generation: u64, error: Option<String>) {
        if self.generation == generation && self.running {
            self.running = false;
            self.current = None;
            if self.cancelled.load(Ordering::Acquire) {
                for item in &mut self.queued {
                    if item["status"] == "pending" {
                        item["status"] = json!("cancelled");
                    }
                }
            }
            if let Some(error) = error {
                self.error = Some(error);
            }
        }
    }
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State::default()))
}

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|error| error.into_inner())
}

/// Start a serial background warm-up. Download admission remains owned by YouTube's manager.
pub fn start(tracks: Vec<Value>, dir: PathBuf) -> Result<Value, String> {
    let mut current = lock(state());
    let keys = current.begin(&tracks)?;
    let generation = current.generation;
    let cancelled = Arc::clone(&current.cancelled);
    // Hold the state lock through spawn so the returned snapshot describes admission,
    // and a spawn failure cannot race cancellation or another start.
    let worker = thread::Builder::new()
        .name("audio-preload".into())
        .spawn(move || {
            let outcome = catch_unwind(AssertUnwindSafe(|| {
                run(
                    state(),
                    generation,
                    &cancelled,
                    tracks,
                    keys,
                    &dir,
                    youtube::prefetch,
                );
            }));
            let error = outcome.err().map(|_| "Preload worker panicked".to_owned());
            lock(state()).finish(generation, error);
        });
    if let Err(error) = worker {
        let error = format!("Cannot spawn preload worker: {error}");
        current.finish(generation, Some(error.clone()));
        return Err(error);
    }
    Ok(current.snapshot())
}

/// Retry only failures from the last job in this session, preserving source metadata.
/// Command registration is owned by the caller.
pub fn retry_failed(dir: PathBuf) -> Result<Value, String> {
    let tracks = { lock(state()).failed_tracks()? };
    start(tracks, dir)
}

pub fn status() -> Value {
    lock(state()).snapshot()
}

/// Stop queued tracks, without interrupting the currently admitted prefetch call.
pub fn cancel() -> Value {
    let mut current = lock(state());
    current.cancel();
    current.snapshot()
}

fn run(
    state: &Mutex<State>,
    generation: u64,
    cancelled: &AtomicBool,
    tracks: Vec<Value>,
    keys: Vec<String>,
    dir: &Path,
    mut prefetch: impl FnMut(&Value, &Path) -> Result<PathBuf, String>,
) {
    for (track, key) in tracks.into_iter().zip(keys) {
        // Admission and cancel use the same lock. Once admitted, this one call may
        // finish even if cancellation arrives before the download actually starts.
        {
            let mut state = lock(state);
            if !state.can_download(generation, cancelled) {
                break;
            }
            if let Some(item) = state
                .queued
                .iter_mut()
                .find(|item| item["key"] == key && item["status"] == "pending")
            {
                item["status"] = json!("downloading");
                state.current = Some(json!({
                    "key": item["key"],
                    "title": item["title"],
                    "artist": item["artist"],
                }));
            }
        }
        let result = prefetch(&track, dir);
        lock(state).record(generation, key, result);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: Value) -> Value {
        json!({"source": "deezer", "id": id, "title": "Song"})
    }

    #[test]
    fn default_status_is_idle_and_successful() {
        assert_eq!(
            State::default().snapshot(),
            json!({"ok": true, "job": {
                "running": false, "total": 0, "completed": 0, "results": []
            }})
        );
    }

    #[test]
    fn validation_and_active_rejection_preserve_state() {
        let mut state = State::default();
        assert!(state.begin(&vec![track(json!(1)); MAX_TRACKS + 1]).is_err());
        for invalid in [json!(null), json!({"id": true}), track(json!(" "))] {
            assert!(state.begin(&[invalid]).is_err());
        }
        assert_eq!(state.generation, 0);
        assert_eq!(
            state
                .begin(&vec![track(json!(1)); MAX_TRACKS])
                .unwrap()
                .len(),
            MAX_TRACKS
        );
        let before = state.snapshot();
        assert!(state.begin(&[]).is_err());
        assert_eq!(state.snapshot(), before);
        state.cancel();
        assert!(state.begin(&[]).is_err());
    }

    #[test]
    fn results_use_library_keys_and_count_success_and_failure() {
        let state = Mutex::new(State::default());
        let tracks = vec![track(json!(42)), json!({"id": "abc"})];
        let keys = lock(&state).begin(&tracks).unwrap();
        assert_eq!(keys, vec!["deezer:42", "unknown:abc"]);
        let cancelled = Arc::clone(&lock(&state).cancelled);
        run(
            &state,
            1,
            &cancelled,
            tracks,
            keys,
            Path::new("unused"),
            |track, _| {
                if track["id"] == 42 {
                    Ok(PathBuf::from("cached"))
                } else {
                    Err("unsupported".into())
                }
            },
        );
        lock(&state).finish(1, None);
        assert_eq!(
            lock(&state).snapshot(),
            json!({"ok": true, "job": {
                "running": false, "total": 2, "completed": 2, "results": [
                    {"key": "deezer:42", "status": "ready"},
                    {"key": "unknown:abc", "status": "failed", "error": "unsupported"}
                ], "items": [
                    {"key": "deezer:42", "title": "Song", "artist": "", "status": "ready"},
                    {"key": "unknown:abc", "title": "", "artist": "", "status": "failed", "error": "unsupported"}
                ]
            }})
        );
    }

    #[test]
    fn cancellation_keeps_active_work_running_and_skips_remaining_tracks() {
        let state = Mutex::new(State::default());
        let tracks = vec![track(json!(1)), track(json!(2))];
        let keys = lock(&state).begin(&tracks).unwrap();
        let cancelled = Arc::clone(&lock(&state).cancelled);
        let mut calls = 0;
        run(
            &state,
            1,
            &cancelled,
            tracks,
            keys,
            Path::new("unused"),
            |_, _| {
                calls += 1;
                let mut current = lock(&state);
                current.cancel();
                let snapshot = current.snapshot();
                assert_eq!(snapshot["job"]["running"], true);
                assert_eq!(snapshot["job"]["completed"], 0);
                assert_eq!(snapshot["job"]["error"], STOPPING);
                assert!(current.begin(&[]).is_err());
                Ok(PathBuf::from("cached"))
            },
        );
        assert_eq!(calls, 1);
        assert!(lock(&state).running);
        lock(&state).finish(1, None);
        let snapshot = lock(&state).snapshot();
        assert_eq!(snapshot["job"]["running"], false);
        assert_eq!(snapshot["job"]["completed"], 1);
        assert_eq!(snapshot["job"]["total"], 2);
        assert_eq!(snapshot["job"]["error"], STOPPING);
        assert_eq!(snapshot["job"]["items"][0]["status"], "ready");
        assert_eq!(snapshot["job"]["items"][1]["status"], "cancelled");
        assert!(snapshot["job"].get("current").is_none());
    }

    #[test]
    fn cancellation_before_admission_skips_every_track() {
        let state = Mutex::new(State::default());
        let tracks = vec![track(json!(1))];
        let keys = lock(&state).begin(&tracks).unwrap();
        let cancelled = Arc::clone(&lock(&state).cancelled);
        lock(&state).cancel();
        run(
            &state,
            1,
            &cancelled,
            tracks,
            keys,
            Path::new("unused"),
            |_, _| panic!("Cancelled queued tracks must not be downloaded"),
        );
        lock(&state).finish(1, None);
        assert_eq!(lock(&state).results.len(), 0);
        assert!(!lock(&state).running);
    }

    #[test]
    fn restart_resets_cancellation_and_rejects_stale_updates() {
        let mut state = State::default();
        state.begin(&[track(json!(1))]).unwrap();
        let old_cancelled = Arc::clone(&state.cancelled);
        state.cancel();
        state.finish(1, None);
        state.begin(&[]).unwrap();
        assert!(old_cancelled.load(Ordering::Acquire));
        assert!(!state.cancelled.load(Ordering::Acquire));
        state.record(1, "old:1".into(), Ok(PathBuf::new()));
        state.finish(1, Some("stale".into()));
        assert!(state.running);
        assert!(state.results.is_empty());
        assert!(state.error.is_none());
        state.finish(2, None);
        let before = state.snapshot();
        state.cancel();
        assert_eq!(state.snapshot(), before);
    }

    #[test]
    fn items_expose_metadata_and_current_only_during_download() {
        let state = Mutex::new(State::default());
        let original = json!({
            "source": "deezer", "id": 7, "title": "Song", "artist": "Artist",
            "filePath": "private/audio.flac", "credentials": "secret"
        });
        let tracks = vec![original.clone(), original.clone()];
        let keys = lock(&state).begin(&tracks).unwrap();
        let before = lock(&state).snapshot();
        assert_eq!(before["job"]["total"], 2);
        assert_eq!(
            before["job"]["items"][0],
            json!({
                "key": "deezer:7", "title": "Song", "artist": "Artist", "status": "pending"
            })
        );
        assert!(before["job"].get("current").is_none());
        let cancelled = Arc::clone(&lock(&state).cancelled);
        let mut calls = 0;
        run(
            &state,
            1,
            &cancelled,
            tracks,
            keys,
            Path::new("unused"),
            |_, _| {
                let snapshot = lock(&state).snapshot();
                assert_eq!(
                    snapshot["job"]["current"],
                    json!({
                        "key": "deezer:7", "title": "Song", "artist": "Artist"
                    })
                );
                assert_eq!(snapshot["job"]["items"][calls]["status"], "downloading");
                assert_eq!(
                    snapshot["job"]["items"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter(|item| item["status"] == "downloading")
                        .count(),
                    1
                );
                calls += 1;
                if calls == 1 {
                    Err("unavailable".into())
                } else {
                    Ok(PathBuf::from("private/cached"))
                }
            },
        );
        lock(&state).finish(1, None);
        let snapshot = lock(&state).snapshot();
        assert_eq!(calls, 2);
        assert_eq!(snapshot["job"]["items"][0]["status"], "failed");
        assert_eq!(snapshot["job"]["items"][0]["error"], "unavailable");
        assert_eq!(snapshot["job"]["items"][1]["status"], "ready");
        assert!(snapshot["job"].get("current").is_none());
        assert!(!snapshot.to_string().contains("private"));
        assert!(!snapshot.to_string().contains("secret"));
        assert!(!snapshot.to_string().contains("filePath"));
        assert_eq!(lock(&state).failed_tracks().unwrap(), vec![original]);
    }

    #[test]
    fn retry_selection_excludes_ready_cancelled_and_pending_tracks() {
        let mut state = State::default();
        assert!(state.failed_tracks().is_err());
        let tracks = vec![track(json!(1)), track(json!(2)), track(json!(3))];
        state.begin(&tracks).unwrap();
        state.record(1, "deezer:1".into(), Err("offline".into()));
        state.record(1, "deezer:2".into(), Ok(PathBuf::new()));
        assert!(state.failed_tracks().is_err());
        state.cancel();
        state.finish(1, None);
        assert_eq!(state.queued[2]["status"], "cancelled");
        let retry = state.failed_tracks().unwrap();
        assert_eq!(retry, vec![tracks[0].clone()]);
        state.begin(&retry).unwrap();
        assert_eq!(state.total, 1);
        assert!(state.results.is_empty());
        assert_eq!(state.queued[0]["status"], "pending");
        state.finish(2, None);
        assert!(state.failed_tracks().is_err());
    }

    #[test]
    fn worker_or_spawn_failure_releases_job_for_retry() {
        let mut state = State::default();
        state.begin(&[]).unwrap();
        state.finish(1, Some("Cannot spawn preload worker: test failure".into()));
        assert!(!state.running);
        assert!(state.snapshot()["job"]["error"]
            .as_str()
            .unwrap()
            .contains("test failure"));
        assert!(state.begin(&[]).is_ok());
        assert!(state.error.is_none());
    }
}
