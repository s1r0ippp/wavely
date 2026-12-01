//! Blocking YouTube metadata queries through an external yt-dlp, without a shell or JS.
//! Call from a worker thread. File limits are polled, so transient disk overshoot is possible.

use reqwest::Url;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::File,
    io::{Read, Seek, SeekFrom},
    panic::{catch_unwind, AssertUnwindSafe},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

const MAX_STDOUT: u64 = 8 * 1024 * 1024;
const MAX_STDERR: u64 = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(90);
const MAX_PLAYLIST: usize = 500;

pub fn search(query: &str, data_dir: &std::path::Path) -> Result<Value, String> {
    let target = search_target(query)?;
    let document = run(&target, 20, data_dir)?;
    Ok(json!({
        "ok": true, "tracks": tracks(&document, 20), "title": "YouTube",
        "artists": artists(&document), "collections": []
    }))
}

fn channel_id(id: &str) -> bool {
    id.starts_with("UC") && id.len() == 24 && valid_id(id, 24)
}

fn artists(document: &Value) -> Vec<Value> {
    let mut seen = HashSet::new();
    document
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(20)
        .filter_map(|entry| {
            let id = text(entry, "channel_id").filter(|id| channel_id(id))?;
            let name = text(entry, "channel")
                .or_else(|| text(entry, "uploader"))
                .or_else(|| text(entry, "artist"))?;
            if !seen.insert(id) {
                return None;
            }
            Some(json!({"id": id, "name": name, "cover": ""}))
        })
        .collect()
}

pub fn import_playlist(input: &str, data_dir: &std::path::Path) -> Result<Value, String> {
    let target = playlist_target(input)?;
    let document = run(&target, MAX_PLAYLIST, data_dir)?;
    let normalized = tracks(&document, MAX_PLAYLIST);
    let count = document
        .get("entries")
        .and_then(Value::as_array)
        .map(Vec::len);
    let capped = count.is_some_and(|n| n >= MAX_PLAYLIST)
        || document
            .get("playlist_count")
            .and_then(Value::as_u64)
            .is_some_and(|n| n > MAX_PLAYLIST as u64);
    let mut response = json!({
        "ok": true, "tracks": normalized,
        "title": text(&document, "title").unwrap_or("YouTube")
    });
    if capped {
        response["warning"] = json!("Only the first 500 playlist entries are imported.");
    }
    Ok(response)
}

fn search_target(query: &str) -> Result<String, String> {
    if query.chars().any(char::is_control) {
        return Err("Search query must not contain control characters".into());
    }
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 512 {
        return Err("Search query must contain 1–512 characters".into());
    }
    Ok(format!("ytsearch20:{query}"))
}

fn valid_id(id: &str, max: usize) -> bool {
    !id.is_empty()
        && id.len() <= max
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn video_id(id: &str) -> bool {
    id.len() == 11 && valid_id(id, 11)
}

fn playlist_target(input: &str) -> Result<String, String> {
    if input.len() > 4096 || input.chars().any(char::is_control) {
        return Err("YouTube URL is too long or contains control characters".into());
    }
    let input = input.trim();
    let url = Url::parse(input).map_err(|_| "Enter a valid HTTPS YouTube URL".to_owned())?;
    // Url normalizes explicit default ports away; reject them in the original authority too.
    let authority = input
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or(""))
        .unwrap_or("");
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || authority.contains(':')
        || authority.contains('@')
        || input.contains('\\')
    {
        return Err("Use HTTPS without credentials, ports, or backslashes".into());
    }
    let host = url.host_str().unwrap_or("");
    if !matches!(
        host,
        "youtube.com" | "www.youtube.com" | "music.youtube.com" | "m.youtube.com" | "youtu.be"
    ) {
        return Err("Only youtube.com and youtu.be URLs are supported".into());
    }
    let mut list = None;
    let mut video = None;
    for (key, value) in url.query_pairs() {
        let slot = match key.as_ref() {
            "list" => &mut list,
            "v" => &mut video,
            _ => continue,
        };
        if slot.replace(value.into_owned()).is_some() {
            return Err("Duplicate YouTube list or video parameter".into());
        }
    }
    if list.as_deref().is_some_and(|id| !valid_id(id, 128))
        || video.as_deref().is_some_and(|id| !video_id(id))
    {
        return Err("Invalid YouTube playlist or video ID".into());
    }
    if host == "youtu.be" {
        let id = url.path().strip_prefix('/').unwrap_or("");
        if !video_id(id) || video.is_some() {
            return Err("Expected a youtu.be URL with an 11-character video ID".into());
        }
        video = Some(id.to_owned());
    } else {
        match url.path() {
            "/playlist" if list.is_some() && video.is_none() => {}
            "/watch" if video.is_some() => {}
            _ => return Err("Expected a YouTube watch or playlist URL".into()),
        }
    }
    if let Some(list) = list {
        Ok(format!("https://www.youtube.com/playlist?list={list}"))
    } else if let Some(video) = video {
        Ok(format!("https://www.youtube.com/watch?v={video}"))
    } else {
        Err("YouTube URL has no playlist or video ID".into())
    }
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn executable() -> PathBuf {
    crate::resources::ytdlp()
}

fn length(file: &File) -> Result<u64, String> {
    file.metadata()
        .map(|m| m.len())
        .map_err(|e| format!("Cannot inspect yt-dlp output: {e}"))
}

fn check_limits(stdout: &File, stderr: &File) -> Result<(), String> {
    if length(stdout)? > MAX_STDOUT {
        return Err("yt-dlp output exceeded 8 MiB".into());
    }
    if length(stderr)? > MAX_STDERR {
        return Err("yt-dlp diagnostic output exceeded 1 MiB".into());
    }
    Ok(())
}

fn diagnostic(file: &mut File) -> String {
    // Never print raw extractor diagnostics: they can contain signed URLs or credentials.
    // Read only the bounded tail and redact URL tokens before returning an error to the caller.
    let result = (|| -> std::io::Result<String> {
        let len = file.metadata()?.len().min(MAX_STDERR);
        file.seek(SeekFrom::Start(len.saturating_sub(1000)))?;
        let mut bytes = Vec::new();
        file.take(1000).read_to_end(&mut bytes)?;
        let lossy = String::from_utf8_lossy(&bytes);
        let safe = lossy
            .split_whitespace()
            .map(|word| {
                if word.contains("://") || word.contains('@') || word.contains('=') {
                    "[redacted]"
                } else {
                    word
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        Ok(safe
            .chars()
            .filter(|c| !c.is_control())
            .take(1000)
            .collect())
    })();
    result.unwrap_or_default()
}

const CACHE_LIMIT: usize = 32;
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const ACTIVE_LIMIT: usize = 2;
const PENDING_LIMIT: usize = 8;
type QueryKey = [u8; 20];
type QueryResult = Result<Value, String>;

#[derive(Default)]
struct MetadataJob {
    result: Mutex<Option<QueryResult>>,
    ready: Condvar,
}

struct CachedMetadata {
    key: QueryKey,
    completed: Instant,
    value: Value,
}

#[derive(Default)]
struct MetadataState {
    cache: VecDeque<CachedMetadata>,
    jobs: HashMap<QueryKey, Arc<MetadataJob>>,
    pending: VecDeque<QueryKey>,
    active: usize,
}

#[derive(Default)]
struct MetadataManager {
    state: Mutex<MetadataState>,
    changed: Condvar,
}

impl MetadataManager {
    fn run(&self, key: QueryKey, work: impl FnOnce() -> QueryResult) -> QueryResult {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .cache
            .retain(|entry| entry.completed.elapsed() < CACHE_TTL);
        if let Some(entry) = state.cache.iter().find(|entry| entry.key == key) {
            return Ok(entry.value.clone());
        }
        if let Some(job) = state.jobs.get(&key).cloned() {
            drop(state);
            let mut result = job.result.lock().unwrap_or_else(|e| e.into_inner());
            while result.is_none() {
                result = job.ready.wait(result).unwrap_or_else(|e| e.into_inner());
            }
            return result.as_ref().unwrap().clone();
        }
        if state.active >= ACTIVE_LIMIT && state.pending.len() >= PENDING_LIMIT {
            return Err("Too many pending metadata queries; try again shortly".into());
        }
        let job = Arc::new(MetadataJob::default());
        state.jobs.insert(key, Arc::clone(&job));
        state.pending.push_back(key);
        while state.active >= ACTIVE_LIMIT || state.pending.front() != Some(&key) {
            state = self.changed.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        state.pending.pop_front();
        state.active += 1;
        self.changed.notify_all();
        drop(state);

        // Never propagate a worker panic past completion: all followers and queue
        // slots must be released, and panic payloads may contain credentials.
        let result = catch_unwind(AssertUnwindSafe(work))
            .unwrap_or_else(|_| Err("Metadata query worker panicked".into()));
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(value) = &result {
            state
                .cache
                .retain(|entry| entry.completed.elapsed() < CACHE_TTL);
            if state.cache.len() >= CACHE_LIMIT {
                state.cache.pop_front();
            }
            state.cache.push_back(CachedMetadata {
                key,
                completed: Instant::now(),
                value: value.clone(),
            });
        }
        *job.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(result.clone());
        state.jobs.remove(&key);
        state.active -= 1;
        job.ready.notify_all();
        self.changed.notify_all();
        result
    }
}

fn query_key(target: &str, maximum: usize, data_dir: &Path, args: &[String]) -> QueryKey {
    let dir = data_dir.canonicalize().unwrap_or_else(|_| {
        std::env::current_dir()
            .map(|cwd| cwd.join(data_dir))
            .unwrap_or_else(|_| data_dir.to_owned())
    });
    let mut hash = Sha1::new();
    // Length framing preserves argument boundaries; no raw credentials or
    // browser profile paths are retained in cache keys.
    for part in std::iter::once(target.as_bytes())
        .chain(std::iter::once(dir.as_os_str().as_encoded_bytes()))
        .chain(args.iter().map(|arg| arg.as_bytes()))
    {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    hash.update((maximum as u64).to_le_bytes());
    hash.finalize().into()
}

fn run(target: &str, maximum: usize, data_dir: &Path) -> QueryResult {
    static MANAGER: OnceLock<MetadataManager> = OnceLock::new();
    let mut args = crate::network::args(data_dir)?;
    args.extend(crate::network::browser_args(data_dir)?);
    let key = query_key(target, maximum, data_dir, &args);
    MANAGER
        .get_or_init(MetadataManager::default)
        .run(key, || run_uncached(target, maximum, &args))
}

fn run_uncached(target: &str, maximum: usize, args: &[String]) -> QueryResult {
    let _activity = crate::resources::ytdlp_use()?;
    let mut stdout =
        tempfile::tempfile().map_err(|e| format!("Cannot create yt-dlp output file: {e}"))?;
    let mut stderr =
        tempfile::tempfile().map_err(|e| format!("Cannot create yt-dlp diagnostic file: {e}"))?;
    let mut command = Command::new(executable());
    command.args(args);
    command
        .args([
            "--ignore-config",
            "--no-js-runtimes",
            "--skip-download",
            "--flat-playlist",
            "--dump-single-json",
            "--no-warnings",
            "--socket-timeout",
            "15",
            "--retries",
            "1",
            "--extractor-retries",
            "1",
            "--playlist-end",
        ])
        .arg(maximum.to_string())
        .arg("--")
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::from(
            stdout
                .try_clone()
                .map_err(|e| format!("Cannot redirect yt-dlp stdout: {e}"))?,
        ))
        .stderr(Stdio::from(
            stderr
                .try_clone()
                .map_err(|e| format!("Cannot redirect yt-dlp stderr: {e}"))?,
        ));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child =
        ChildGuard(command.spawn().map_err(|e| {
            format!("Cannot start yt-dlp; install it in bin or set YTDLP_PATH: {e}")
        })?);
    let start = Instant::now();
    let status = loop {
        check_limits(&stdout, &stderr)?;
        if start.elapsed() >= TIMEOUT {
            return Err("yt-dlp timed out after 90 seconds".into());
        }
        if let Some(status) = child
            .0
            .try_wait()
            .map_err(|e| format!("Cannot wait for yt-dlp: {e}"))?
        {
            break status;
        }
        thread::sleep(Duration::from_millis(50));
    };
    check_limits(&stdout, &stderr)?;
    if !status.success() {
        let detail = diagnostic(&mut stderr);
        return Err(format!(
            "yt-dlp failed ({status}){}",
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        ));
    }
    stdout
        .seek(SeekFrom::Start(0))
        .map_err(|e| format!("Cannot read yt-dlp output: {e}"))?;
    let mut bytes = Vec::new();
    (&mut stdout)
        .take(MAX_STDOUT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Cannot read yt-dlp output: {e}"))?;
    if bytes.len() as u64 > MAX_STDOUT {
        return Err("yt-dlp output exceeded 8 MiB".into());
    }
    let document: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "yt-dlp returned invalid JSON metadata".to_owned())?;
    if !document.is_object() {
        return Err("yt-dlp returned an unexpected metadata format".into());
    }
    Ok(document)
}

fn text<'a>(entry: &'a Value, key: &str) -> Option<&'a str> {
    entry
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn track(entry: &Value) -> Option<Value> {
    if !entry.is_object()
        || entry.get("entries").is_some()
        || matches!(text(entry, "_type"), Some("playlist" | "multi_video"))
    {
        return None;
    }
    let id = text(entry, "id").filter(|id| video_id(id))?;
    let title = text(entry, "title")?;
    let artist = text(entry, "artist")
        .or_else(|| text(entry, "uploader"))
        .or_else(|| text(entry, "channel"))
        .unwrap_or("Unknown artist");
    let duration = entry
        .get("duration")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0 && *n <= u32::MAX as f64)
        .unwrap_or(0.0) as u32;
    let cover = text(entry, "thumbnail")
        .and_then(|s| Url::parse(s).ok())
        .filter(|u| {
            u.scheme() == "https"
                && u.host_str().is_some()
                && u.username().is_empty()
                && u.password().is_none()
        })
        .map(|u| u.to_string())
        .unwrap_or_else(|| format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg"));
    Some(json!({
        "source": "youtube", "id": id, "title": title, "artist": artist,
        "album": "", "duration": duration, "cover": cover
    }))
}

fn tracks(document: &Value, maximum: usize) -> Vec<Value> {
    match document.get("entries").and_then(Value::as_array) {
        Some(entries) => entries
            .iter()
            .take(maximum.min(MAX_PLAYLIST))
            .filter_map(track)
            .collect(),
        None => track(document).into_iter().collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wait_until(mut condition: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(
                Instant::now() < deadline,
                "metadata test synchronization timed out"
            );
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn metadata_cache_expires_and_evicts_at_32_entries() {
        let manager = MetadataManager::default();
        for n in 0..=CACHE_LIMIT {
            assert_eq!(manager.run([n as u8; 20], || Ok(json!(n))), Ok(json!(n)));
        }
        assert_eq!(manager.state.lock().unwrap().cache.len(), CACHE_LIMIT);
        assert_eq!(manager.run([1; 20], || panic!("cache miss")), Ok(json!(1)));
        assert_eq!(
            manager.run([0; 20], || Ok(json!("evicted"))),
            Ok(json!("evicted"))
        );
        {
            let mut state = manager.state.lock().unwrap();
            let entry = state
                .cache
                .iter_mut()
                .find(|entry| entry.key == [0; 20])
                .unwrap();
            entry.completed = Instant::now() - CACHE_TTL;
        }
        assert_eq!(
            manager.run([0; 20], || Ok(json!("expired"))),
            Ok(json!("expired"))
        );
    }

    #[test]
    fn metadata_identity_includes_directory_limit_and_hashed_settings() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let args = vec!["--proxy".into(), "https://user:secret@example.com".into()];
        let key = query_key("target", 20, dir.path(), &args);
        assert_eq!(key, query_key("target", 20, &dir.path().join("."), &args));
        assert_ne!(key, query_key("other", 20, dir.path(), &args));
        assert_ne!(key, query_key("target", 50, dir.path(), &args));
        assert_ne!(key, query_key("target", 20, other.path(), &args));
        assert_ne!(key, query_key("target", 20, dir.path(), &[]));
        let mut browser = args.clone();
        browser.extend([
            "--cookies-from-browser".into(),
            "firefox:private-profile".into(),
        ]);
        assert_ne!(key, query_key("target", 20, dir.path(), &browser));
        assert_ne!(
            query_key("target", 20, dir.path(), &["ab".into(), "c".into()]),
            query_key("target", 20, dir.path(), &["a".into(), "bc".into()])
        );
    }

    #[test]
    fn metadata_concurrent_duplicates_share_success_errors_and_panics() {
        use std::sync::mpsc;
        for outcome in 0..3 {
            let manager = Arc::new(MetadataManager::default());
            let (started_tx, started_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            let owner = Arc::clone(&manager);
            let worker = thread::spawn(move || {
                owner.run([0; 20], || {
                    started_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    match outcome {
                        0 => Ok(json!({"shared": true})),
                        1 => Err("injected failure".into()),
                        _ => panic!("injected worker panic"),
                    }
                })
            });
            started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let follower = Arc::clone(&manager);
            let duplicate =
                thread::spawn(move || follower.run([0; 20], || panic!("duplicate work")));
            wait_until(|| {
                let state = manager.state.lock().unwrap();
                state
                    .jobs
                    .get(&[0; 20])
                    .is_some_and(|job| Arc::strong_count(job) == 3)
            });
            release_tx.send(()).unwrap();
            let result = worker.join().unwrap();
            assert_eq!(duplicate.join().unwrap(), result);
            let state = manager.state.lock().unwrap();
            assert_eq!(state.active, 0);
            assert!(state.jobs.is_empty());
            assert_eq!(state.cache.len(), usize::from(outcome == 0));
            drop(state);
            if outcome != 0 {
                assert!(result.is_err());
                assert_eq!(
                    manager.run([0; 20], || Ok(json!("recovered"))),
                    Ok(json!("recovered"))
                );
            }
        }
    }

    #[test]
    fn metadata_limits_active_and_pending_jobs_but_allows_duplicates() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            mpsc,
        };
        let manager = Arc::new(MetadataManager::default());
        let running = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let (done_tx, done_rx) = mpsc::channel();
        let mut workers = Vec::new();
        for n in 0..ACTIVE_LIMIT + PENDING_LIMIT {
            let manager = Arc::clone(&manager);
            let running = Arc::clone(&running);
            let peak = Arc::clone(&peak);
            let gate = Arc::clone(&gate);
            let done = done_tx.clone();
            workers.push(thread::spawn(move || {
                let result = manager.run([n as u8; 20], || {
                    let active = running.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(active, Ordering::SeqCst);
                    let (lock, ready) = &*gate;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        let (next, timeout) = ready
                            .wait_timeout(released, Duration::from_secs(5))
                            .unwrap();
                        released = next;
                        assert!(!timeout.timed_out(), "metadata test gate timed out");
                    }
                    running.fetch_sub(1, Ordering::SeqCst);
                    Ok(json!(n))
                });
                done.send(()).unwrap();
                result
            }));
        }
        wait_until(|| {
            let state = manager.state.lock().unwrap();
            state.active == ACTIVE_LIMIT && state.pending.len() == PENDING_LIMIT
        });
        assert!(manager
            .run([255; 20], || panic!("queue must reject work"))
            .is_err());
        let follower = Arc::clone(&manager);
        workers.push(thread::spawn(move || {
            follower.run([0; 20], || panic!("duplicate work"))
        }));
        wait_until(|| {
            let state = manager.state.lock().unwrap();
            state
                .jobs
                .get(&[0; 20])
                .is_some_and(|job| Arc::strong_count(job) == 3)
        });
        {
            let (lock, ready) = &*gate;
            *lock.lock().unwrap() = true;
            ready.notify_all();
        }
        for _ in 0..ACTIVE_LIMIT + PENDING_LIMIT {
            done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        }
        for worker in workers {
            assert!(worker.join().unwrap().is_ok());
        }
        assert_eq!(peak.load(Ordering::SeqCst), ACTIVE_LIMIT);
        let state = manager.state.lock().unwrap();
        assert_eq!(state.active, 0);
        assert!(state.pending.is_empty());
        assert!(state.jobs.is_empty());
    }

    #[test]
    fn validates_channel_ids() {
        assert!(channel_id("UCabcdefghijklmnopqrstuv"));
        for id in [
            "UCshort",
            "ucabcdefghijklmnopqrstuv",
            "UCabcdefghijklmnopqrstu/",
            "UCabcdefghijklmnopqrstuvx",
        ] {
            assert!(!channel_id(id), "accepted {id}");
        }
    }

    #[test]
    fn search_artists_require_channel_ids_and_deduplicate_by_identity() {
        let id = "UCabcdefghijklmnopqrstuv";
        let other = "UCzyxwvutsrqponmlkjihgfe";
        let result = artists(&json!({"entries": [
            {"channel_id": id, "channel": "Alpha", "thumbnail": "https://example.com/track.jpg"},
            {"channel_id": id, "uploader": "Alpha"},
            {"channel_id": other, "uploader": "Alpha"},
            {"channel_id": "bad", "artist": "Bad"},
            {"channel_id": id}, null
        ]}));
        assert_eq!(
            result,
            vec![
                json!({"id": id, "name": "Alpha", "cover": ""}),
                json!({"id": other, "name": "Alpha", "cover": ""})
            ]
        );
    }

    #[test]
    fn validates_and_canonicalizes_urls() {
        for host in [
            "youtube.com",
            "www.youtube.com",
            "music.youtube.com",
            "m.youtube.com",
        ] {
            assert_eq!(
                playlist_target(&format!(
                    "https://{host}/watch?v=abcdefgh_-1&list=PL_123-abc&t=3#x"
                ))
                .unwrap(),
                "https://www.youtube.com/playlist?list=PL_123-abc"
            );
        }
        assert_eq!(
            playlist_target(" https://youtu.be/abcdefgh_-1?si=ignored ").unwrap(),
            "https://www.youtube.com/watch?v=abcdefgh_-1"
        );
        assert_eq!(
            playlist_target("https://youtube.com/playlist?list=PLabc").unwrap(),
            "https://www.youtube.com/playlist?list=PLabc"
        );
    }

    #[test]
    fn rejects_unsafe_or_unsupported_urls() {
        for url in [
            "http://youtube.com/playlist?list=abc",
            "https://evil.com/playlist?list=abc",
            "https://youtube.com.evil.com/playlist?list=abc",
            "https://127.0.0.1/watch?v=abcdefgh_-1",
            "https://youtube.com:443/playlist?list=abc",
            "https://youtube.com:8443/playlist?list=abc",
            "https://user:pass@youtube.com/playlist?list=abc",
            "https://@youtube.com/playlist?list=abc",
            "https://youtube.com/redirect?list=abc",
            "https://youtube.com/shorts/abcdefgh_-1",
            "https://youtube.com/playlist?list=",
            "https://youtube.com/playlist?list=a%2Fb",
            "https://youtube.com/playlist?list=a&list=b",
            "https://youtu.be/too-short",
            "https://youtube.com/watch?v=abcdefgh_-1&v=abcdefgh_-1",
            "https://youtube.com/watch?v=short&list=abc",
            "https://youtu.be/abcdefgh_-1/extra",
            "https://youtube.com/playlist?list=abc\n",
            "https://youtube.com./playlist?list=abc",
        ] {
            assert!(playlist_target(url).is_err(), "accepted {url}");
        }
        assert!(playlist_target(&format!(
            "https://youtube.com/playlist?list={}",
            "a".repeat(129)
        ))
        .is_err());
    }

    #[test]
    fn validates_search_without_interpreting_options() {
        assert_eq!(
            search_target("  --exec example  ").unwrap(),
            "ytsearch20:--exec example"
        );
        for query in ["", "  ", "a\nb", "\tquery", "a\0b"] {
            assert!(search_target(query).is_err());
        }
        assert!(search_target(&"я".repeat(512)).is_ok());
        assert!(search_target(&"a".repeat(513)).is_err());
    }

    #[test]
    fn normalizes_tracks_and_falls_back_safely() {
        let entry = json!({"id":"abcdefgh_-1", "title":" Song ", "uploader":" Artist ",
            "duration":12.9, "thumbnail":"http://insecure/image", "url":"untrusted"});
        let normalized = track(&entry).unwrap();
        assert_eq!(normalized["title"], "Song");
        assert_eq!(normalized["artist"], "Artist");
        assert_eq!(normalized["duration"], 12);
        assert_eq!(normalized["source"], "youtube");
        assert_eq!(
            normalized["cover"],
            "https://i.ytimg.com/vi/abcdefgh_-1/hqdefault.jpg"
        );
        assert!(normalized.get("url").is_none());
        let entry = json!({"id":"abcdefgh_-1", "title":"Song", "artist":"Primary",
            "uploader":"Other", "thumbnail":"https://i.ytimg.com/custom.jpg", "duration":-1});
        assert_eq!(track(&entry).unwrap()["artist"], "Primary");
        assert_eq!(track(&entry).unwrap()["duration"], 0);
        assert_eq!(
            track(&entry).unwrap()["cover"],
            "https://i.ytimg.com/custom.jpg"
        );
    }

    #[test]
    fn skips_malformed_entries_and_does_not_recurse() {
        let good = json!({"id":"abcdefgh_-1", "title":"Song", "channel":"Channel"});
        let document = json!({"entries":[null, 1, {}, {"id":"bad", "title":"Bad"},
            {"id":"abcdefgh_-1", "title":" "}, {"_type":"playlist", "entries":[good.clone()]}, good.clone()]});
        let result = tracks(&document, 500);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["artist"], "Channel");
        assert_eq!(tracks(&good, 500).len(), 1);
        assert!(tracks(&json!({"entries":null}), 500).is_empty());
        assert_eq!(tracks(&json!({"entries":vec![good; 501]}), 1000).len(), 500);
    }

    #[test]
    fn file_limits_and_diagnostics_are_bounded() {
        let stdout = tempfile::tempfile().unwrap();
        let mut stderr = tempfile::tempfile().unwrap();
        assert!(check_limits(&stdout, &stderr).is_ok());
        stdout.set_len(MAX_STDOUT + 1).unwrap();
        assert!(check_limits(&stdout, &stderr).is_err());
        stdout.set_len(0).unwrap();
        stderr.set_len(MAX_STDERR + 1).unwrap();
        assert!(check_limits(&stdout, &stderr).is_err());
        stderr.set_len(0).unwrap();
        use std::io::Write;
        stderr
            .write_all(
                b"ERROR https://host/private?token=secret token=secret user@host failure\xff",
            )
            .unwrap();
        let message = diagnostic(&mut stderr);
        assert!(!message.contains("secret"));
        assert!(!message.contains("user@host"));
        assert!(message.contains("failure"));
        assert!(message.chars().count() <= 1000);
    }
}
