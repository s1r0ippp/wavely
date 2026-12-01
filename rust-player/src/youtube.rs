//! Full-file preview downloads through external, Python-based yt-dlp (not Node).
//! Some YouTube extraction requires JavaScript: opt in with YTDLP_JS_RUNTIME=deno
//! or deno:<executable path>. Downloads are deduplicated and bounded globally.
//! Benchmark cold prepare, warm prepare, and prefetch-hit prepare separately:
//! cold playback still waits for a full download; concurrency is not a speed guarantee.
//! Completed audio targets 2 GiB, evicting oldest unprotected previews first.
//! Foreground playback may exceed that target when protected audio fills the cache.
//! Two monitored 64 MiB temporary payloads (and two 1 MiB logs) are additional;
//! polling cannot prevent transient subprocess overshoot or physical disk exhaustion.

use serde_json::Value;
use sha1::{Digest, Sha1};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Condvar, Mutex, MutexGuard, OnceLock,
    },
    thread,
    time::{Duration, Instant, SystemTime},
};

const MAX_AUDIO: u64 = 64 * 1024 * 1024;
const MAX_LOG: u64 = 1024 * 1024;
const MAX_CACHE: u64 = 2 * 1024 * 1024 * 1024;
const MAX_QUERY: usize = 1024;
const TIMEOUT: Duration = Duration::from_secs(120);

const MAX_PENDING: usize = 8;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
struct Manager {
    state: Mutex<ManagerState>,
    changed: Condvar,
}

#[derive(Default)]
struct ManagerState {
    jobs: HashMap<PathBuf, Arc<Job>>,
    pending: VecDeque<PathBuf>,
    active: usize,
    background: usize,
}

struct Job {
    foreground: AtomicBool,
    result: Mutex<Option<Result<PathBuf, String>>>,
    done: Condvar,
}

impl Manager {
    fn run(
        &self,
        key: PathBuf,
        foreground: bool,
        download: impl FnOnce() -> Result<PathBuf, String>,
    ) -> Result<PathBuf, String> {
        let mut state = lock(&self.state);
        if let Some(job) = state.jobs.get(&key).cloned() {
            if foreground {
                job.foreground.store(true, Ordering::Relaxed);
                self.changed.notify_all();
            }
            drop(state);
            let mut result = lock(&job.result);
            while result.is_none() {
                result = job.done.wait(result).unwrap_or_else(|e| e.into_inner());
            }
            return result.as_ref().unwrap().clone();
        }
        if state.pending.len() >= MAX_PENDING {
            return Err("Audio download queue is full (maximum 8 pending targets)".into());
        }
        let job = Arc::new(Job {
            foreground: AtomicBool::new(foreground),
            result: Mutex::new(None),
            done: Condvar::new(),
        });
        state.jobs.insert(key.clone(), job.clone());
        state.pending.push_back(key.clone());
        loop {
            let next = state
                .pending
                .iter()
                .find(|key| state.jobs[*key].foreground.load(Ordering::Relaxed))
                .or_else(|| {
                    (state.background == 0)
                        .then(|| state.pending.front())
                        .flatten()
                });
            if state.active < 2 && next == Some(&key) {
                break;
            }
            state = self.changed.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        state.pending.retain(|pending| pending != &key);
        let background = !job.foreground.load(Ordering::Relaxed);
        state.active += 1;
        state.background += usize::from(background);
        let mut permit = Permit {
            manager: self,
            key,
            job,
            background,
            result: None,
        };
        self.changed.notify_all();
        drop(state);
        let result = download();
        permit.result = Some(result.clone());
        // The permit publishes the shared result and releases the slot even on unwind.
        drop(permit);
        result
    }
}

struct Permit<'a> {
    manager: &'a Manager,
    key: PathBuf,
    job: Arc<Job>,
    background: bool,
    result: Option<Result<PathBuf, String>>,
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut state = lock(&self.manager.state);
        *lock(&self.job.result) =
            Some(self.result.take().unwrap_or_else(|| {
                Err("Audio download worker panicked; retry the request".into())
            }));
        state.jobs.remove(&self.key);
        state.active -= 1;
        state.background -= usize::from(self.background);
        self.job.done.notify_all();
        self.manager.changed.notify_all();
    }
}

fn manager() -> &'static Manager {
    static MANAGER: OnceLock<Manager> = OnceLock::new();
    MANAGER.get_or_init(Manager::default)
}

// One lock for lookup/pinning, commit capacity checks + rename, and deletion.
fn cache_guard() -> &'static Mutex<Pins> {
    static CACHE: OnceLock<Mutex<Pins>> = OnceLock::new();
    CACHE.get_or_init(Mutex::default)
}

#[derive(Default)]
struct Pins {
    active: HashSet<PathBuf>,
    preparing: HashMap<PathBuf, (usize, usize)>, // all requests, foreground requests
}

impl Pins {
    fn contains(&self, path: &Path) -> bool {
        self.active.contains(path) || self.preparing.contains_key(path)
    }
}

// Each caller owns a pin, including deduplicated waiters and queued jobs.
// Publication to playback pins happens before the request pin is released.
struct Preparing {
    path: PathBuf,
    foreground: bool,
}

impl Drop for Preparing {
    fn drop(&mut self) {
        let mut pins = lock(cache_guard());
        if let Some(counts) = pins.preparing.get_mut(&self.path) {
            counts.0 -= 1;
            counts.1 -= usize::from(self.foreground);
            if counts.0 == 0 {
                pins.preparing.remove(&self.path);
            }
        }
    }
}

/// Replace playback pins for this data directory with actual occupied audio slots.
/// Call after the selected sources are known; preparations remain independently pinned.
/// Only existing immediate regular M4A children of audio-preview may be retained.
pub fn retain_playback(paths: Vec<PathBuf>, dir: &Path) -> Result<(), String> {
    let cache = cache_directory(dir)?;
    let mut pins = lock(cache_guard());
    let mut retained = HashSet::new();
    for path in paths {
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("Cannot inspect playback preview: {e}"))?;
        if !meta.is_file() || path.extension() != Some(std::ffi::OsStr::new("m4a")) {
            return Err("Playback preview must be a regular M4A file".into());
        }
        let path =
            fs::canonicalize(path).map_err(|e| format!("Cannot resolve playback preview: {e}"))?;
        if path.parent() != Some(cache.as_path()) {
            return Err("Playback preview must be immediately inside audio-preview".into());
        }
        retained.insert(path);
    }
    pins.active
        .retain(|path| path.parent() != Some(cache.as_path()));
    pins.active.extend(retained);
    Ok(())
}

/// Prepare a complete M4A and protect it until the next playback retention update.
/// Spotify/Deezer title/artist search is heuristic, not a verified recording match.
pub fn prepare(track: &Value, data_dir: &Path) -> Result<PathBuf, String> {
    request(track, data_dir, true)
}

/// Blocking background warm-up; callers may dispatch it on a worker thread.
/// Only one background download runs at once, leaving a foreground slot free.
/// Unlike prepare, this does not pin the resulting cache file.
pub fn prefetch(track: &Value, data_dir: &Path) -> Result<PathBuf, String> {
    request(track, data_dir, false)
}

/// Inspect preview availability without downloading, pinning, or touching files.
/// Local paths are handled by the caller, not by the preview cache.
pub fn cache_availability(tracks: &[Value], dir: &Path) -> Result<Value, String> {
    if tracks.len() > 500 {
        return Err("Cache availability accepts at most 500 tracks".into());
    }
    let _pins = lock(cache_guard());
    let cache = dir.join("audio-preview");
    let mut items = Vec::with_capacity(tracks.len());
    for track in tracks {
        let Some(source) = track.get("source").and_then(Value::as_str) else {
            continue;
        };
        let id = match track.get("id") {
            Some(Value::String(id)) if !id.is_empty() => id.clone(),
            Some(Value::Number(id)) => id.to_string(),
            _ => continue,
        };
        let status = match target(track) {
            Ok(target) if source != "local" => {
                // cached() refreshes eviction timestamps; availability must only stat.
                let complete = fs::symlink_metadata(cache_path(&cache, &target))
                    .is_ok_and(|meta| meta.is_file() && meta.len() > 0 && meta.len() <= MAX_AUDIO);
                if complete {
                    "cached"
                } else {
                    "online"
                }
            }
            _ => "unsupported",
        };
        items.push(serde_json::json!({
            "key": format!("{source}:{id}"),
            "status": status,
        }));
    }
    Ok(serde_json::json!({"ok": true, "items": items}))
}

/// Return and pin an existing preview without scheduling a download.
pub fn cached_audio(track: &Value, dir: &Path) -> Result<Option<PathBuf>, String> {
    let target = target(track)?;
    let cache = cache_directory(dir)?;
    let destination = cache_path(&cache, &target);
    let mut pins = lock(cache_guard());
    if !cached(&destination)? {
        return Ok(None);
    }
    pins.active.insert(destination.clone());
    Ok(Some(destination))
}

static ACTIVE_RESOLVERS: AtomicUsize = AtomicUsize::new(0);
const MAX_RESOLVER_JSON: u64 = 2 * 1024 * 1024;
const RESOLVER_TIMEOUT: Duration = Duration::from_secs(90);

struct ResolverPermit;

impl ResolverPermit {
    fn acquire() -> Result<Self, String> {
        let mut count = ACTIVE_RESOLVERS.load(Ordering::Acquire);
        loop {
            if count >= 2 {
                return Err("YouTube stream resolver is busy; retry shortly".into());
            }
            match ACTIVE_RESOLVERS.compare_exchange_weak(
                count,
                count + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Ok(Self),
                Err(actual) => count = actual,
            }
        }
    }
}

impl Drop for ResolverPermit {
    fn drop(&mut self) {
        ACTIVE_RESOLVERS.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Resolve an ephemeral direct stream without downloading or altering cache pins.
pub fn resolve_stream(track: &Value, dir: &Path) -> Result<Value, String> {
    let _activity = crate::resources::ytdlp_use()?;
    let target = target(track)?;
    let _permit = ResolverPermit::acquire()?;
    let cache = cache_directory(dir)?;
    let temp = tempfile::Builder::new()
        .prefix("resolve-")
        .tempdir_in(&cache)
        .map_err(|e| format!("Cannot create temporary resolver directory: {e}"))?;
    let output_path = temp.path().join("stream.json");
    let log_path = temp.path().join("stderr.log");
    let output =
        File::create(&output_path).map_err(|e| format!("Cannot create yt-dlp JSON output: {e}"))?;
    let log = File::create(&log_path).map_err(|e| format!("Cannot create yt-dlp log: {e}"))?;
    let executable = executable();
    let mut command = Command::new(&executable);
    command.args(crate::network::args(dir)?);
    command.args(crate::network::browser_args(dir)?);
    command.args([
        "--ignore-config",
        "--dump-single-json",
        "--skip-download",
        "--no-playlist",
        "--no-progress",
        "--no-warnings",
        "--socket-timeout",
        "15",
        "--retries",
        "1",
        "--extractor-retries",
        "1",
        "--no-js-runtimes",
    ]);
    if let Some(runtime) = js_runtime()? {
        command.arg("--js-runtimes").arg(runtime);
    }
    command
        .args(["-f", "bestaudio[protocol=https][ext=m4a]", "--"])
        .arg(&target)
        .stdin(Stdio::null())
        .stdout(Stdio::from(output))
        .stderr(Stdio::from(log));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let child = command.spawn().map_err(|e| {
        format!(
            "Cannot start yt-dlp at {}. Install external yt-dlp or check YTDLP_PATH: {e}",
            executable.display()
        )
    })?;
    // Drop the child before the temporary directory on every exit path.
    let mut child = ChildGuard(Some(child));
    let status = wait_resolver(&mut child, &output_path, &log_path)?;
    if !status.success() {
        return Err(format!(
            "yt-dlp stream resolver exited with {status}. Update yt-dlp and check network/video availability. If JavaScript is required, install Deno and set YTDLP_JS_RUNTIME=deno.{}",
            log_tail(&log_path)?
        ));
    }
    let mut bytes = Vec::new();
    File::open(&output_path)
        .and_then(|file| file.take(MAX_RESOLVER_JSON + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("Cannot read yt-dlp JSON output: {e}"))?;
    parse_stream(&bytes)
}

fn check_resolver_sizes(output: &Path, log: &Path) -> Result<(), String> {
    for (path, limit, message) in [
        (
            output,
            MAX_RESOLVER_JSON,
            "yt-dlp resolver JSON exceeded 2 MiB",
        ),
        (log, MAX_LOG, "yt-dlp stderr exceeded 1 MiB"),
    ] {
        let meta = fs::symlink_metadata(path)
            .map_err(|e| format!("Cannot monitor yt-dlp resolver output: {e}"))?;
        if !meta.is_file() || meta.len() > limit {
            return Err(message.into());
        }
    }
    Ok(())
}

fn wait_resolver(child: &mut ChildGuard, output: &Path, log: &Path) -> Result<ExitStatus, String> {
    let started = Instant::now();
    loop {
        check_resolver_sizes(output, log)?;
        if started.elapsed() >= RESOLVER_TIMEOUT {
            return Err("yt-dlp stream resolver timed out after 90 seconds and was stopped".into());
        }
        if let Some(status) = child
            .0
            .as_mut()
            .expect("active resolver child")
            .try_wait()
            .map_err(|e| format!("Cannot poll yt-dlp stream resolver: {e}"))?
        {
            child.0.take();
            check_resolver_sizes(output, log)?;
            return Ok(status);
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn parse_stream(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() as u64 > MAX_RESOLVER_JSON {
        return Err("yt-dlp resolver JSON exceeded 2 MiB".into());
    }
    // Never include extractor JSON or signed URLs in diagnostics.
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|_| "yt-dlp returned invalid stream JSON".to_string())?;
    let stream = if let Some(entries) = value.get("entries") {
        entries
            .as_array()
            .filter(|entries| entries.len() == 1)
            .and_then(|entries| entries.first())
            .ok_or("yt-dlp search must return exactly one stream")?
    } else {
        &value
    };
    let url = stream
        .get("url")
        .and_then(Value::as_str)
        .ok_or("yt-dlp returned no direct stream URL")?;
    if url.len() > 8192
        || url.chars().any(|c| c.is_control() || c.is_whitespace())
        || url.contains('\\')
    {
        return Err("yt-dlp returned an invalid stream URL".into());
    }
    let parsed = reqwest::Url::parse(url)
        .map_err(|_| "yt-dlp returned an invalid stream URL".to_string())?;
    // Inspect the raw authority too: URL parsing normalizes an explicit :443 away.
    let authority = url
        .strip_prefix("https://")
        .and_then(|rest| rest.split(['/', '?', '#']).next())
        .ok_or("yt-dlp stream URL must use HTTPS")?;
    let host = parsed.host_str().unwrap_or("");
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
        || authority.contains(['@', ':', '%'])
        || parsed.fragment().is_some()
        || !(host == "googlevideo.com" || host.ends_with(".googlevideo.com"))
    {
        return Err(
            "yt-dlp stream URL must be HTTPS on Googlevideo without credentials or a port".into(),
        );
    }
    let mut user_agent = None;
    if let Some(headers) = stream
        .get("http_headers")
        .filter(|headers| !headers.is_null())
    {
        let headers = headers.as_object().ok_or("Invalid yt-dlp HTTP headers")?;
        for (name, value) in headers {
            if name.eq_ignore_ascii_case("user-agent") {
                let value = value.as_str().ok_or("Invalid yt-dlp User-Agent")?;
                if user_agent.is_some() || value.len() > 1024 || value.chars().any(char::is_control)
                {
                    return Err("Invalid yt-dlp User-Agent".into());
                }
                user_agent = Some(value);
            }
        }
    }
    Ok(serde_json::json!({ "url": url, "userAgent": user_agent }))
}

fn cache_directory(data_dir: &Path) -> Result<PathBuf, String> {
    let cache = data_dir.join("audio-preview");
    fs::create_dir_all(&cache)
        .map_err(|e| format!("Cannot create audio preview directory: {e}"))?;
    fs::canonicalize(cache).map_err(|e| format!("Cannot resolve audio preview directory: {e}"))
}

fn cached(destination: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(destination) {
        Ok(meta) => {
            if meta.is_file() && meta.len() > 0 && meta.len() <= MAX_AUDIO {
                File::options()
                    .write(true)
                    .open(destination)
                    .and_then(|file| file.set_modified(SystemTime::now()))
                    .map_err(|e| format!("Cannot touch cached audio: {e}"))?;
                return Ok(true);
            }
            return Err(format!(
                "Invalid cached preview; remove {} and retry",
                destination.display()
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("Cannot inspect cached audio: {e}")),
    }
    Ok(false)
}

fn request(track: &Value, data_dir: &Path, foreground: bool) -> Result<PathBuf, String> {
    let target = target(track)?;
    let cache = cache_directory(data_dir)?;
    let destination = cache_path(&cache, &target);
    let preparing;
    {
        let mut pins = lock(cache_guard());
        if cached(&destination)? {
            if foreground {
                pins.active.insert(destination.clone());
            }
            return Ok(destination);
        }
        let counts = pins.preparing.entry(destination.clone()).or_default();
        counts.0 += 1;
        counts.1 += usize::from(foreground);
        preparing = Preparing {
            path: destination.clone(),
            foreground,
        };
    }
    let result = manager().run(destination.clone(), foreground, || {
        {
            let pins = lock(cache_guard());
            if cached(&destination)? {
                return Ok(destination.clone());
            }
            make_room(
                &cache,
                MAX_AUDIO,
                &pins,
                foreground_request(&pins, &destination),
                MAX_CACHE,
            )?;
        }
        download(&target, &cache, &destination)
    });
    if result.is_ok() && foreground {
        lock(cache_guard()).active.insert(destination);
    }
    drop(preparing);
    result
}

fn download(target: &str, cache: &Path, destination: &Path) -> Result<PathBuf, String> {
    let _activity = crate::resources::ytdlp_use()?;
    let temp = tempfile::Builder::new()
        .prefix("download-")
        .tempdir_in(cache)
        .map_err(|e| format!("Cannot create temporary download directory: {e}"))?;
    let output = temp.path().join("audio.m4a");
    let log_path = temp.path().join("stderr.log");
    let log = File::create(&log_path).map_err(|e| format!("Cannot create yt-dlp log: {e}"))?;
    let executable = executable();
    let mut command = Command::new(&executable);
    let data_dir = cache.parent().ok_or("Invalid cache directory")?;
    command.args(crate::network::args(data_dir)?);
    command.args(crate::network::browser_args(data_dir)?);
    command.args([
        "--ignore-config",
        "--no-playlist",
        "--no-progress",
        "--no-warnings",
        "--socket-timeout",
        "15",
        "--retries",
        "1",
        "--extractor-retries",
        "1",
        "--max-filesize",
        "64M",
        "--no-js-runtimes",
    ]);
    if let Some(runtime) = js_runtime()? {
        command.arg("--js-runtimes").arg(runtime);
    }
    command
        .args(["-f", "bestaudio[protocol=https][ext=m4a]", "-o"])
        .arg(&output)
        .arg("--")
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let child = command.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("yt-dlp was not found at {}. Install the external Python-based yt-dlp executable or set YTDLP_PATH to it (not Node.js): {e}", executable.display())
        } else {
            format!("Cannot start yt-dlp at {}. Check YTDLP_PATH and executable permissions: {e}", executable.display())
        }
    })?;
    // Declared after the temp directory so the child is killed and reaped before
    // temporary files are removed, including on any early error or unwind.
    let mut child = ChildGuard(Some(child));
    let status = wait(&mut child, temp.path(), &log_path)?;
    let context = if target.starts_with("ytsearch1:") {
        "yt-dlp heuristic Spotify/Deezer title/artist search"
    } else {
        "yt-dlp"
    };
    if !status.success() {
        return Err(format!(
            "{context} exited with {status}. Update yt-dlp and check network/video availability. If JavaScript is required, install Deno and set YTDLP_JS_RUNTIME=deno.{}",
            log_tail(&log_path)?
        ));
    }
    let meta = fs::symlink_metadata(&output).map_err(|e| {
        format!("{context} produced no audio.m4a. The video may have no direct HTTPS M4A audio or exceed 64 MiB: {e}")
    })?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_AUDIO {
        return Err("yt-dlp output is not a nonempty regular M4A file of at most 64 MiB".into());
    }
    let pins = lock(cache_guard());
    make_room(
        cache,
        meta.len(),
        &pins,
        foreground_request(&pins, destination),
        MAX_CACHE,
    )?;
    fs::rename(&output, destination).map_err(|e| {
        format!("Cannot persist prepared audio; free disk space and check cache permissions: {e}")
    })?;
    Ok(destination.to_path_buf())
}

/// Report completed regular M4A files only; temporary downloads are excluded.
pub fn cache_info(data_dir: &Path) -> Result<Value, String> {
    inspect_cache(data_dir, false)
}

/// Delete only unpinned, completed regular M4A files. Active downloads are not
/// cancelled and may commit after this call returns.
pub fn clear_cache(data_dir: &Path) -> Result<Value, String> {
    inspect_cache(data_dir, true)
}

fn inspect_cache(data_dir: &Path, clear: bool) -> Result<Value, String> {
    let cache = cache_directory(data_dir)?;
    let pins = lock(cache_guard());
    let (mut files, mut bytes, mut protected_files, mut protected_bytes) = (0u64, 0u64, 0u64, 0u64);
    let (mut removed_files, mut removed_bytes, mut skipped_entries) = (0u64, 0u64, 0u64);
    for entry in fs::read_dir(&cache).map_err(|e| format!("Cannot inspect preview cache: {e}"))? {
        let entry = entry.map_err(|e| format!("Cannot inspect preview cache entry: {e}"))?;
        let path = entry.path();
        let meta =
            fs::symlink_metadata(&path).map_err(|e| format!("Cannot inspect cached file: {e}"))?;
        if !meta.is_file() || !cache_filename(&path) {
            skipped_entries += 1;
            continue;
        }
        let protected = pins.contains(&path);
        if clear && !protected {
            fs::remove_file(&path).map_err(|e| format!("Cannot remove cached audio: {e}"))?;
            removed_files += 1;
            removed_bytes += meta.len();
        } else {
            files += 1;
            bytes = bytes.saturating_add(meta.len());
            if protected {
                protected_files += 1;
                protected_bytes = protected_bytes.saturating_add(meta.len());
            }
        }
    }
    Ok(serde_json::json!({
        "ok": true,
        "files": files, "bytes": bytes, "limitBytes": MAX_CACHE,
        "reclaimableFiles": files.saturating_sub(protected_files),
        "reclaimableBytes": bytes.saturating_sub(protected_bytes),
        "retainedFiles": files, "retainedBytes": bytes,
        "protectedFiles": protected_files, "protectedBytes": protected_bytes,
        "removedFiles": removed_files, "removedBytes": removed_bytes,
        "skippedEntries": skipped_entries
    }))
}

fn valid_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn target(track: &Value) -> Result<String, String> {
    if let Some(id) = track.get("ytId").filter(|v| !v.is_null()) {
        return id
            .as_str()
            .filter(|id| valid_id(id))
            .map(|id| format!("https://www.youtube.com/watch?v={id}"))
            .ok_or_else(|| {
                "Invalid ytId: expected exactly 11 ASCII letters, digits, _ or -".into()
            });
    }
    let source = track.get("source").and_then(Value::as_str).unwrap_or("");
    match source {
        "youtube" | "youtube_music" | "youtube-music" => {
            let raw = track.get("id").and_then(Value::as_str).unwrap_or("");
            let id = ["youtube:", "youtube_music:", "youtube-music:"]
                .iter().find_map(|prefix| raw.strip_prefix(prefix)).unwrap_or(raw);
            if !valid_id(id) {
                return Err("Invalid YouTube id: expected an 11-character video ID, optionally prefixed with youtube:, youtube_music: or youtube-music: (not a URL)".into());
            }
            Ok(format!("https://www.youtube.com/watch?v={id}"))
        }
        "spotify" | "deezer" | "public-vk" | "vk" => {
            let title = track.get("title").and_then(Value::as_str).unwrap_or("").trim();
            let artist = track.get("artist").and_then(Value::as_str).unwrap_or("").trim();
            if title.len().saturating_add(artist.len()).saturating_add(1) > MAX_QUERY {
                return Err("Heuristic YouTube search query is too long (maximum 1024 UTF-8 bytes)".into());
            }
            if title.is_empty() || title.chars().chain(artist.chars()).any(char::is_control) {
                return Err("Heuristic YouTube search needs a nonempty title and no control characters".into());
            }
            Ok(format!("ytsearch1:{}", format!("{title} {artist}").trim()))
        }
        _ => Err("Unsupported track source: use YouTube, Spotify/Deezer heuristic search, or provide a valid ytId".into()),
    }
}

fn executable() -> PathBuf {
    crate::resources::ytdlp()
}

fn js_runtime() -> Result<Option<String>, String> {
    match std::env::var("YTDLP_JS_RUNTIME") {
        Ok(runtime)
            if runtime == "deno"
                || runtime
                    .strip_prefix("deno:")
                    .is_some_and(|path| !path.is_empty()) =>
        {
            Ok(Some(runtime))
        }
        Ok(_) => Err(
            "YTDLP_JS_RUNTIME must be deno or deno:<executable path>; Node.js is not enabled"
                .into(),
        ),
        Err(std::env::VarError::NotPresent) => Ok(crate::resources::deno()
            .and_then(|path| path.to_str().map(|path| format!("deno:{path}")))),
        Err(_) => Err("YTDLP_JS_RUNTIME must contain valid Unicode".into()),
    }
}

fn cache_path(cache: &Path, target: &str) -> PathBuf {
    cache.join(format!("{:x}.m4a", Sha1::digest(target.as_bytes())))
}

fn cache_filename(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.len() == 44
                && name.ends_with(".m4a")
                && name.as_bytes()[..40].iter().all(u8::is_ascii_hexdigit)
        })
}

fn foreground_request(pins: &Pins, path: &Path) -> bool {
    pins.preparing.get(path).is_some_and(|counts| counts.1 > 0)
}

// Caller holds cache_guard through admission or commit. The injected limit keeps
// capacity tests small. No unrelated files, symlinks, or partial outputs are removed.
fn make_room(
    cache: &Path,
    incoming: u64,
    pins: &Pins,
    foreground: bool,
    limit: u64,
) -> Result<(), String> {
    let (mut used, mut protected) = (0u64, 0u64);
    let mut candidates = Vec::new();
    for entry in fs::read_dir(cache).map_err(|e| format!("Cannot inspect preview cache: {e}"))? {
        let entry = entry.map_err(|e| format!("Cannot inspect preview cache entry: {e}"))?;
        let path = entry.path();
        if !cache_filename(&path) {
            continue;
        }
        let meta =
            fs::symlink_metadata(&path).map_err(|e| format!("Cannot inspect cached file: {e}"))?;
        if !meta.is_file() {
            continue;
        }
        used = used.saturating_add(meta.len());
        if pins.contains(&path) {
            protected = protected.saturating_add(meta.len());
        } else {
            candidates.push((
                meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                path,
                meta.len(),
            ));
        }
    }
    candidates.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    for (_, path, size) in candidates {
        if used.saturating_add(incoming) <= limit {
            break;
        }
        fs::remove_file(&path)
            .map_err(|e| format!("Cannot evict cached audio; check cache permissions: {e}"))?;
        used = used.saturating_sub(size);
    }
    if used.saturating_add(incoming) <= limit
        || (foreground
            && incoming <= MAX_AUDIO
            && used.saturating_add(incoming) <= protected.saturating_add(MAX_AUDIO))
    {
        return Ok(());
    }
    Err(format!("Audio preview cache capacity is occupied by protected playback/preparations (limit {limit} bytes). Background prefetch skipped; retry after playback releases files in {}", cache.display()))
}

struct ChildGuard(Option<Child>);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn wait(child: &mut ChildGuard, directory: &Path, log: &Path) -> Result<ExitStatus, String> {
    let started = Instant::now();
    loop {
        // Check partial output too: yt-dlp normally writes audio.m4a.part before
        // renaming. Never rely solely on --max-filesize or the final filename.
        let mut audio_size = 0u64;
        for entry in fs::read_dir(directory).map_err(|e| format!("Cannot monitor download: {e}"))? {
            let entry = entry.map_err(|e| format!("Cannot monitor download entry: {e}"))?;
            let meta = fs::symlink_metadata(entry.path())
                .map_err(|e| format!("Cannot monitor download size: {e}"))?;
            if !meta.is_file() {
                return Err("yt-dlp created unexpected non-regular output".into());
            }
            if entry.path() == log {
                if meta.len() > MAX_LOG {
                    return Err("yt-dlp stderr exceeded 1 MiB; download stopped. Update yt-dlp and check network settings".into());
                }
            } else {
                audio_size = audio_size.saturating_add(meta.len());
            }
        }
        if audio_size > MAX_AUDIO {
            return Err("yt-dlp download exceeded 64 MiB; choose a shorter track".into());
        }

        if started.elapsed() >= TIMEOUT {
            return Err("yt-dlp timed out after 120 seconds and was stopped. Check your connection, update yt-dlp, and retry".into());
        }
        let status = child
            .0
            .as_mut()
            .expect("active download child")
            .try_wait()
            .map_err(|e| format!("Cannot poll yt-dlp: {e}"))?;
        if let Some(status) = status {
            // Check once more after exit: the final write may have happened
            // between the preceding size check and try_wait.
            child.0.take();
            check_finished_sizes(directory, log)?;
            return Ok(status);
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn check_finished_sizes(directory: &Path, log: &Path) -> Result<(), String> {
    let mut audio_size = 0u64;
    for entry in
        fs::read_dir(directory).map_err(|e| format!("Cannot inspect finished download: {e}"))?
    {
        let entry = entry.map_err(|e| format!("Cannot inspect finished download entry: {e}"))?;
        let meta = fs::symlink_metadata(entry.path())
            .map_err(|e| format!("Cannot inspect finished output: {e}"))?;
        if !meta.is_file() {
            return Err("yt-dlp created unexpected non-regular output".into());
        }
        if entry.path() == log {
            if meta.len() > MAX_LOG {
                return Err("yt-dlp stderr exceeded 1 MiB".into());
            }
        } else {
            audio_size = audio_size.saturating_add(meta.len());
        }
    }
    if audio_size > MAX_AUDIO {
        return Err("yt-dlp download exceeded 64 MiB".into());
    }
    Ok(())
}

fn log_tail(path: &Path) -> Result<String, String> {
    let mut log = File::open(path).map_err(|e| format!("Cannot read yt-dlp error log: {e}"))?;
    let size = log
        .metadata()
        .map_err(|e| format!("Cannot inspect yt-dlp error log: {e}"))?
        .len();
    if size > MAX_LOG {
        return Err("yt-dlp stderr exceeded 1 MiB".into());
    }
    // At most 8000 bytes are needed for the last 2000 Unicode scalar values.
    log.seek(SeekFrom::Start(size.saturating_sub(8000)))
        .map_err(|e| format!("Cannot seek yt-dlp error log: {e}"))?;
    let mut bytes = Vec::new();
    log.take(8000)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Cannot read yt-dlp error log: {e}"))?;
    let text = String::from_utf8_lossy(&bytes);
    let tail: String = text
        .chars()
        .rev()
        .take(2000)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|c| {
            if c.is_control() && c != '\n' && c != '\t' {
                ' '
            } else {
                c
            }
        })
        .collect();
    // Extractor diagnostics can contain authenticated proxy or signed media URLs.
    let tail = tail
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
    Ok(if tail.trim().is_empty() {
        String::new()
    } else {
        format!("\n{tail}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "Ab_cd-Ef012";

    #[test]
    fn cache_availability_validates_each_record_and_preserves_keys() {
        let dir = tempfile::tempdir().unwrap();
        let tracks = vec![
            json!({"source": "youtube", "id": ID}),
            json!({"source": "spotify", "id": 42, "title": "Song"}),
            json!({"source": "youtube", "id": "invalid"}),
            json!({"source": "spotify", "id": "bad", "title": ""}),
            json!({"source": "local", "id": "file", "ytId": ID}),
            json!({"source": "unknown", "id": "other"}),
            json!({"source": "youtube", "ytId": ID}),
            json!({"source": "youtube", "id": null}),
            json!({"source": "youtube", "id": {"bad": true}}),
            json!({"source": "youtube", "id": ""}),
            json!({"id": ID}),
            Value::Null,
        ];
        assert_eq!(
            cache_availability(&tracks, dir.path()).unwrap(),
            json!({
                "ok": true,
                "items": [
                    {"key": format!("youtube:{ID}"), "status": "online"},
                    {"key": "spotify:42", "status": "online"},
                    {"key": "youtube:invalid", "status": "unsupported"},
                    {"key": "spotify:bad", "status": "unsupported"},
                    {"key": "local:file", "status": "unsupported"},
                    {"key": "unknown:other", "status": "unsupported"},
                ]
            })
        );
        assert!(!dir.path().join("audio-preview").exists());
        let absent = dir.path().join("absent");
        assert!(cache_availability(&tracks, &absent).is_ok());
        assert!(!absent.exists());
        assert_eq!(
            cache_availability(&[], &absent).unwrap(),
            json!({"ok": true, "items": []})
        );
        assert!(cache_availability(&vec![tracks[0].clone(); 500], &absent).is_ok());
        assert!(cache_availability(&vec![tracks[0].clone(); 501], &absent).is_err());
        assert!(!absent.exists());
    }

    #[test]
    fn cache_availability_is_read_only_and_does_not_pin() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_directory(dir.path()).unwrap();
        let track = json!({"source": "youtube", "id": ID});
        let path = cache_path(&cache, &target(&track).unwrap());
        fs::write(&path, b"complete audio").unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(60))
            .unwrap();
        let before = cache_info(dir.path()).unwrap();
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let directory_modified = fs::metadata(&cache).unwrap().modified().unwrap();
        for _ in 0..2 {
            assert_eq!(
                cache_availability(&[track.clone()], dir.path()).unwrap(),
                json!({
                    "ok": true, "items": [{"key": format!("youtube:{ID}"), "status": "cached"}]
                })
            );
        }
        assert_eq!(cache_info(dir.path()).unwrap(), before);
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
        assert_eq!(
            fs::metadata(&cache).unwrap().modified().unwrap(),
            directory_modified
        );
        let pins = lock(cache_guard());
        assert!(!pins.active.contains(&path));
        assert!(!pins.preparing.contains_key(&path));
    }

    #[test]
    fn cache_availability_ignores_invalid_and_partial_entries() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_directory(dir.path()).unwrap();
        let track = json!({"source": "youtube", "id": ID});
        let path = cache_path(&cache, &target(&track).unwrap());
        let partial = cache.join("download-active");
        fs::create_dir(&partial).unwrap();
        fs::write(partial.join("audio.m4a"), b"partial").unwrap();
        let online =
            json!({"ok": true, "items": [{"key": format!("youtube:{ID}"), "status": "online"}]});
        assert_eq!(
            cache_availability(&[track.clone()], dir.path()).unwrap(),
            online
        );
        let file = File::create(&path).unwrap();
        assert_eq!(
            cache_availability(&[track.clone()], dir.path()).unwrap(),
            online
        );
        file.set_len(MAX_AUDIO + 1).unwrap();
        assert_eq!(
            cache_availability(&[track.clone()], dir.path()).unwrap(),
            online
        );
        drop(file);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert_eq!(cache_availability(&[track], dir.path()).unwrap(), online);
    }

    #[test]
    fn cached_audio_only_reuses_validated_entries_and_pins_hits() {
        let dir = tempfile::tempdir().unwrap();
        let track = json!({"ytId": ID});
        assert_eq!(cached_audio(&track, dir.path()).unwrap(), None);
        let cache = cache_directory(dir.path()).unwrap();
        let path = cache_path(&cache, &target(&track).unwrap());
        fs::write(&path, b"cached audio").unwrap();
        let old = SystemTime::now() - Duration::from_secs(60);
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old)
            .unwrap();
        assert_eq!(
            cached_audio(&track, dir.path()).unwrap(),
            Some(path.clone())
        );
        assert!(lock(cache_guard()).active.contains(&path));
        assert!(fs::metadata(&path).unwrap().modified().unwrap() > old);
        assert!(cached_audio(&json!({"ytId": "invalid"}), dir.path()).is_err());
        retain_playback(Vec::new(), dir.path()).unwrap();
        fs::write(&path, b"").unwrap();
        assert!(cached_audio(&track, dir.path()).is_err());
    }

    #[test]
    fn resolver_filters_output_and_handles_search_and_missing_headers() {
        let url = "https://rr1---sn-test.googlevideo.com/videoplayback?expire=123&sig=secret";
        let stream = json!({
            "url": url, "filesize": 123, "ext": "m4a",
            "http_headers": {"uSeR-aGeNt": "Test Agent/1", "Cookie": "secret", "Authorization": "secret"},
            "formats": [{"url": "https://untrusted.example/"}]
        });
        assert_eq!(
            parse_stream(&serde_json::to_vec(&stream).unwrap()).unwrap(),
            json!({"url": url, "userAgent": "Test Agent/1"})
        );
        assert_eq!(
            parse_stream(&serde_json::to_vec(&json!({"entries": [stream]})).unwrap()).unwrap(),
            json!({"url": url, "userAgent": "Test Agent/1"})
        );
        assert_eq!(
            parse_stream(&serde_json::to_vec(&json!({"url": url})).unwrap()).unwrap(),
            json!({"url": url, "userAgent": null})
        );
        for value in [
            json!({"entries": []}),
            json!({"entries": [{}, {}]}),
            json!({"url": null}),
        ] {
            assert!(parse_stream(&serde_json::to_vec(&value).unwrap()).is_err());
        }
    }

    #[test]
    fn resolver_rejects_malicious_urls_without_echoing_them() {
        for url in [
            "http://rr1.googlevideo.com/audio",
            "https://googlevideo.com.evil.example/audio",
            "https://evilgooglevideo.com/audio",
            "https://googlevideo.com@evil.example/audio",
            "https://user:secret@rr1.googlevideo.com/audio",
            "https://@rr1.googlevideo.com/audio",
            "https://rr1.googlevideo.com:443/audio",
            "https://rr1.googlevideo.com:8443/audio",
            "https://127.0.0.1/audio",
            "file:///audio",
            "https://rr1.googlevideo.com\\@evil.example/audio",
            "https://rr1.googlevideo.com/audio\r\nInjected: secret",
            "https://rr1.googlevideo.com/audio#secret",
            "https://%72r1.googlevideo.com/audio",
        ] {
            let error =
                parse_stream(&serde_json::to_vec(&json!({"url": url})).unwrap()).unwrap_err();
            assert!(!error.contains(url));
        }
        let long_url = format!("https://rr1.googlevideo.com/{}", "x".repeat(8192));
        assert!(parse_stream(&serde_json::to_vec(&json!({"url": long_url})).unwrap()).is_err());
        assert!(parse_stream(b"{secret invalid JSON").is_err());
        assert!(parse_stream(&vec![b' '; MAX_RESOLVER_JSON as usize + 1]).is_err());
    }

    #[test]
    fn resolver_validates_user_agent_and_output_caps() {
        for headers in [
            json!({"User-Agent": "bad\r\nInjected: secret"}),
            json!({"User-Agent": "bad\u{7f}"}),
            json!({"User-Agent": "x".repeat(1025)}),
            json!({"User-Agent": 123}),
            json!({"User-Agent": "one", "user-agent": "two"}),
            json!([]),
        ] {
            let stream =
                json!({"url": "https://rr1.googlevideo.com/audio", "http_headers": headers});
            assert!(parse_stream(&serde_json::to_vec(&stream).unwrap()).is_err());
        }
        let temp = tempfile::tempdir().unwrap();
        let output = temp.path().join("stream.json");
        let log = temp.path().join("stderr.log");
        let file = File::create(&output).unwrap();
        let stderr = File::create(&log).unwrap();
        file.set_len(MAX_RESOLVER_JSON).unwrap();
        stderr.set_len(MAX_LOG).unwrap();
        assert!(check_resolver_sizes(&output, &log).is_ok());
        file.set_len(MAX_RESOLVER_JSON + 1).unwrap();
        assert!(check_resolver_sizes(&output, &log).is_err());
        file.set_len(0).unwrap();
        stderr.set_len(MAX_LOG + 1).unwrap();
        assert!(check_resolver_sizes(&output, &log).is_err());
    }

    #[test]
    fn resolver_limit_is_immediate_and_releases_permits() {
        let first = ResolverPermit::acquire().unwrap();
        let second = ResolverPermit::acquire().unwrap();
        assert!(ResolverPermit::acquire().is_err());
        drop(first);
        let replacement = ResolverPermit::acquire().unwrap();
        drop(second);
        drop(replacement);
        assert_eq!(ACTIVE_RESOLVERS.load(Ordering::Acquire), 0);
    }

    fn await_state(manager: &Manager, predicate: impl Fn(&ManagerState) -> bool) {
        let start = Instant::now();
        loop {
            if predicate(&lock(&manager.state)) {
                return;
            }
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "manager did not reach expected state"
            );
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn manager_bounds_active_and_pending_and_reserves_foreground_slot() {
        let manager = Arc::new(Manager::default());
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let spawn = |name: &str, foreground| {
            let manager = manager.clone();
            let gate = gate.clone();
            let key = PathBuf::from(name);
            thread::spawn(move || {
                manager.run(key.clone(), foreground, || {
                    let mut open = lock(&gate.0);
                    while !*open {
                        open = gate.1.wait(open).unwrap();
                    }
                    Ok(key)
                })
            })
        };
        let mut workers = vec![spawn("bg1", false)];
        await_state(&manager, |s| s.active == 1);
        workers.push(spawn("bg2", false));
        await_state(&manager, |s| s.pending.len() == 1);
        assert_eq!(lock(&manager.state).active, 1);
        workers.push(spawn("fg", true));
        await_state(&manager, |s| s.active == 2);
        for n in 0..7 {
            workers.push(spawn(&format!("queued{n}"), true));
        }
        await_state(&manager, |s| s.pending.len() == MAX_PENDING);
        assert!(manager
            .run("overflow".into(), true, || unreachable!())
            .unwrap_err()
            .contains("queue is full"));
        *lock(&gate.0) = true;
        gate.1.notify_all();
        for worker in workers {
            worker.join().unwrap().unwrap();
        }
        let state = lock(&manager.state);
        assert_eq!(state.active, 0);
        assert_eq!(state.background, 0);
        assert!(state.jobs.is_empty());
    }

    #[test]
    fn manager_shares_errors_and_recovers_after_error_and_unwind() {
        let manager = Arc::new(Manager::default());
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel();
        let first_manager = manager.clone();
        let first = thread::spawn(move || {
            first_manager.run("same".into(), false, || {
                started_tx.send(()).unwrap();
                finish_rx.recv().unwrap();
                Err("shared failure".into())
            })
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let duplicate_manager = manager.clone();
        let duplicate = thread::spawn(move || {
            duplicate_manager.run("same".into(), true, || panic!("duplicate download"))
        });
        await_state(&manager, |s| {
            s.jobs[Path::new("same")].foreground.load(Ordering::Relaxed)
        });
        finish_tx.send(()).unwrap();
        assert_eq!(first.join().unwrap(), Err("shared failure".into()));
        assert_eq!(duplicate.join().unwrap(), Err("shared failure".into()));
        assert_eq!(
            manager
                .run("same".into(), true, || Ok("recovered".into()))
                .unwrap(),
            PathBuf::from("recovered")
        );
        assert!(std::panic::catch_unwind(
            || manager.run("panic".into(), true, || panic!("injected"))
        )
        .is_err());
        assert!(manager
            .run("panic".into(), true, || Ok("ok".into()))
            .is_ok());
        assert_eq!(lock(&manager.state).active, 0);
    }

    #[test]
    fn manager_shares_success_without_duplicate_output() {
        let manager = Arc::new(Manager::default());
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel();
        let first_manager = manager.clone();
        let first = thread::spawn(move || {
            first_manager.run("same".into(), false, || {
                started_tx.send(()).unwrap();
                finish_rx.recv().unwrap();
                Ok("completed.m4a".into())
            })
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let duplicate_manager = manager.clone();
        let duplicate = thread::spawn(move || {
            duplicate_manager.run("same".into(), true, || panic!("duplicate output"))
        });
        await_state(&manager, |s| {
            s.jobs[Path::new("same")].foreground.load(Ordering::Relaxed)
        });
        finish_tx.send(()).unwrap();
        assert_eq!(
            first.join().unwrap().unwrap(),
            PathBuf::from("completed.m4a")
        );
        assert_eq!(
            duplicate.join().unwrap().unwrap(),
            PathBuf::from("completed.m4a")
        );
    }

    #[test]
    fn clear_retains_prepared_files_but_not_prefetch_and_ignores_partial_output() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_directory(dir.path()).unwrap();
        let track = json!({"source": "youtube", "id": ID});
        let prepared = cache_path(&cache, &target(&track).unwrap());
        fs::write(&prepared, b"pinned").unwrap();
        prepare(&track, dir.path()).unwrap();
        let background_track = json!({"source": "youtube", "id": "Zb_cd-Ef012"});
        let background = cache_path(&cache, &target(&background_track).unwrap());
        fs::write(&background, b"warm").unwrap();
        prefetch(&background_track, dir.path()).unwrap();
        let partial = cache.join("download-active");
        fs::create_dir(&partial).unwrap();
        fs::write(partial.join("audio.m4a"), b"unfinished").unwrap();
        fs::write(cache.join("notes.txt"), b"unrelated").unwrap();
        let info = cache_info(dir.path()).unwrap();
        assert_eq!(info["ok"], true);
        assert_eq!(info["files"], 2);
        assert_eq!(info["protectedFiles"], 1);
        assert_eq!(info["reclaimableFiles"], 1);
        let result = clear_cache(dir.path()).unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["removedFiles"], 1);
        assert_eq!(result["retainedFiles"], 1);
        assert_eq!(result["protectedFiles"], 1);
        assert!(prepared.exists());
        assert!(!background.exists());
        assert!(partial.join("audio.m4a").exists());
        assert!(cache.join("notes.txt").exists());
    }

    #[test]
    fn accepts_youtube_aliases_and_prefixed_ids() {
        for source in ["youtube", "youtube_music", "youtube-music"] {
            for id in [ID.to_owned(), format!("{source}:{ID}")] {
                assert_eq!(
                    target(&json!({"source": source, "id": id})).unwrap(),
                    format!("https://www.youtube.com/watch?v={ID}")
                );
            }
        }
    }

    #[test]
    fn explicit_id_works_for_any_source_but_is_strict() {
        assert!(target(&json!({"source": "unknown", "ytId": ID})).is_ok());
        for id in [
            json!(""),
            json!("short"),
            json!("Ab_cd-Ef01é"),
            json!("Ab_cd-Ef01!"),
            json!(format!("youtube:{ID}")),
            json!(42),
            json!(format!("https://youtu.be/{ID}")),
        ] {
            assert!(target(&json!({"source": "youtube", "id": ID, "ytId": id})).is_err());
        }
        assert!(target(&json!({"source": "youtube", "id": ID, "ytId": null})).is_ok());
    }

    #[test]
    fn rejects_unsupported_sources_and_urls() {
        for source in ["", "local", "soundcloud", "unknown"] {
            assert!(target(&json!({"source": source, "id": ID, "title": "Song"})).is_err());
        }
        for id in [
            format!("https://youtu.be/{ID}"),
            "--exec=bad".into(),
            "youtube:../../bad".into(),
            "éééééa".into(),
        ] {
            assert!(target(&json!({"source": "youtube", "id": id})).is_err());
        }
    }

    #[test]
    fn imported_search_is_bounded_and_cannot_be_a_url_target() {
        for source in ["spotify", "deezer", "public-vk", "vk"] {
            assert_eq!(
                target(&json!({"source": source, "title": " Song ", "artist": " Artist "}))
                    .unwrap(),
                "ytsearch1:Song Artist"
            );
            for title in [
                " ".to_owned(),
                "x".repeat(MAX_QUERY + 1),
                "bad\nquery".to_owned(),
            ] {
                assert!(target(&json!({"source": source, "title": title})).is_err());
            }
            assert_eq!(
                target(&json!({"source": source, "title": "https://evil.invalid"})).unwrap(),
                "ytsearch1:https://evil.invalid"
            );
        }
    }

    #[test]
    fn reuses_valid_cache_without_starting_a_process() {
        let dir = tempfile::tempdir().unwrap();
        let track = json!({"source": "youtube", "id": ID});
        let cache = dir.path().join("audio-preview");
        fs::create_dir(&cache).unwrap();
        let path = cache_path(&cache, &target(&track).unwrap());
        fs::write(&path, b"cached audio").unwrap();
        let path = fs::canonicalize(path).unwrap();
        assert_eq!(prepare(&track, dir.path()).unwrap(), path);
        assert_eq!(
            prepare(&json!({"source": "spotify", "ytId": ID}), dir.path()).unwrap(),
            path
        );
    }

    #[test]
    fn rejects_empty_and_oversized_cache_entries() {
        let dir = tempfile::tempdir().unwrap();
        let track = json!({"source": "youtube", "id": ID});
        let cache = dir.path().join("audio-preview");
        fs::create_dir(&cache).unwrap();
        let path = cache_path(&cache, &target(&track).unwrap());
        let file = File::create(&path).unwrap();
        assert!(prepare(&track, dir.path())
            .unwrap_err()
            .contains("Invalid cached"));
        file.set_len(MAX_AUDIO + 1).unwrap();
        assert!(prepare(&track, dir.path())
            .unwrap_err()
            .contains("Invalid cached"));
    }

    #[test]
    fn capacity_evicts_oldest_only_and_preserves_protected_and_unrelated_files() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_directory(dir.path()).unwrap();
        let old = cache_path(&cache, "old");
        let recent = cache_path(&cache, "recent");
        let active = cache_path(&cache, "active");
        let pending = cache_path(&cache, "pending");
        for path in [&old, &recent, &active, &pending] {
            fs::write(path, b"1234").unwrap();
        }
        File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1))
            .unwrap();
        let unrelated = cache.join("personal.m4a");
        fs::write(&unrelated, b"leave alone").unwrap();
        let partial = cache.join("download-active");
        fs::create_dir(&partial).unwrap();
        fs::write(partial.join("audio.m4a"), b"partial").unwrap();
        let mut pins = Pins::default();
        pins.active.insert(active.clone());
        pins.preparing.insert(pending.clone(), (1, 0));
        make_room(&cache, 4, &pins, false, 16).unwrap();
        assert!(!old.exists());
        assert!(recent.exists());
        assert!(active.exists() && pending.exists());
        assert!(unrelated.exists() && partial.join("audio.m4a").exists());
        make_room(&cache, 4, &pins, false, 12).unwrap();
        assert!(!recent.exists());
        assert!(make_room(&cache, 4, &pins, false, 8)
            .unwrap_err()
            .contains("capacity"));
        make_room(&cache, 4, &pins, true, 8).unwrap();
        make_room(&cache, MAX_AUDIO, &pins, true, 8).unwrap();
        assert!(make_room(&cache, MAX_AUDIO + 1, &pins, true, 8).is_err());
        assert!(active.exists() && pending.exists());
    }

    #[test]
    fn retain_releases_old_slots_but_not_pending_preparations() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_directory(dir.path()).unwrap();
        let old = cache_path(&cache, "old slot");
        let selected = cache_path(&cache, "selected slot");
        let pending = cache_path(&cache, "pending slot");
        for path in [&old, &selected, &pending] {
            fs::write(path, b"audio").unwrap();
        }
        {
            let mut pins = lock(cache_guard());
            pins.active.insert(old.clone());
            pins.active.insert(selected.clone());
            pins.preparing.insert(pending.clone(), (2, 1));
        }
        let first = Preparing {
            path: pending.clone(),
            foreground: true,
        };
        let second = Preparing {
            path: pending.clone(),
            foreground: false,
        };
        retain_playback(vec![selected.clone()], dir.path()).unwrap();
        let info = clear_cache(dir.path()).unwrap();
        assert_eq!(info["protectedFiles"], 2);
        assert!(!old.exists());
        assert!(selected.exists() && pending.exists());
        drop(first);
        retain_playback(vec![], dir.path()).unwrap();
        clear_cache(dir.path()).unwrap();
        assert!(!selected.exists());
        assert!(pending.exists());
        drop(second);
        clear_cache(dir.path()).unwrap();
        assert!(!pending.exists());
        assert!(!lock(cache_guard()).preparing.contains_key(&pending));
    }

    #[test]
    fn retain_validates_scope_atomically_and_is_directory_scoped() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let cache = cache_directory(dir.path()).unwrap();
        let other_cache = cache_directory(other.path()).unwrap();
        let selected = cache_path(&cache, "selected");
        let outside = cache_path(&other_cache, "outside");
        fs::write(&selected, b"audio").unwrap();
        fs::write(&outside, b"audio").unwrap();
        retain_playback(vec![selected.clone()], dir.path()).unwrap();
        retain_playback(vec![outside.clone()], other.path()).unwrap();
        assert!(retain_playback(vec![outside.clone()], dir.path()).is_err());
        assert!(retain_playback(vec![cache.join("missing.m4a")], dir.path()).is_err());
        let nested = cache.join("nested");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join("audio.m4a"), b"audio").unwrap();
        assert!(retain_playback(vec![nested.join("audio.m4a")], dir.path()).is_err());
        assert!(retain_playback(vec![nested], dir.path()).is_err());
        assert!(lock(cache_guard()).active.contains(&selected));
        retain_playback(vec![], dir.path()).unwrap();
        assert!(lock(cache_guard()).active.contains(&outside));
        retain_playback(vec![], other.path()).unwrap();
    }

    #[test]
    fn cache_hit_refreshes_eviction_timestamp() {
        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(dir.path(), "touch");
        fs::write(&path, b"audio").unwrap();
        let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1);
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old)
            .unwrap();
        assert!(cached(&path).unwrap());
        assert!(fs::metadata(path).unwrap().modified().unwrap() > old);
    }

    #[test]
    fn error_tail_is_bounded_and_handles_invalid_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log");
        let mut bytes = "🎵".repeat(3000).into_bytes();
        bytes.extend_from_slice(b"\xff\x1b end");
        fs::write(&path, bytes).unwrap();
        let tail = log_tail(&path).unwrap();
        assert!(tail.trim_start_matches('\n').chars().count() <= 2000);
        assert!(tail.ends_with(" end"));
        assert!(!tail.contains('\x1b'));
        fs::write(
            &path,
            b"proxy failed https://user:password@private.example/path token=secret",
        )
        .unwrap();
        let redacted = log_tail(&path).unwrap();
        assert!(!redacted.contains("password"));
        assert!(!redacted.contains("secret"));
        assert!(redacted.contains("[redacted]"));
        File::create(&path).unwrap().set_len(MAX_LOG + 1).unwrap();
        assert!(log_tail(&path).is_err());
    }

    #[test]
    fn checks_partial_download_and_log_sizes_after_exit() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("stderr.log");
        let audio = dir.path().join("audio.m4a.part");
        File::create(&log).unwrap();
        File::create(&audio)
            .unwrap()
            .set_len(MAX_AUDIO + 1)
            .unwrap();
        assert!(check_finished_sizes(dir.path(), &log)
            .unwrap_err()
            .contains("64 MiB"));
        fs::remove_file(audio).unwrap();
        File::create(&log).unwrap().set_len(MAX_LOG + 1).unwrap();
        assert!(check_finished_sizes(dir.path(), &log)
            .unwrap_err()
            .contains("1 MiB"));
    }
}
