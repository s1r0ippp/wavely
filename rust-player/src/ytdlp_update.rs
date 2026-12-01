use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

static STARTED: AtomicBool = AtomicBool::new(false);
const MAX_LOG: u64 = 1024 * 1024;
const MAX_VERSION: u64 = 200;

type UpdateResult<T> = Result<T, &'static str>;

pub fn start() {
    if STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    if thread::Builder::new()
        .name("ytdlp-update".into())
        .spawn(|| match update() {
            Ok(status) => eprintln!("[yt-dlp update] {status}"),
            Err(status) => eprintln!("[yt-dlp update] skipped: {status}"),
        })
        .is_err()
    {
        eprintln!("[yt-dlp update] skipped: cannot start worker");
    }
}

fn managed_source(path: &Path, overridden: bool) -> Option<PathBuf> {
    if overridden
        || !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        || !fs::symlink_metadata(path).ok()?.is_file()
    {
        return None;
    }
    // Resolve development paths containing '..' before staging beside the source.
    fs::canonicalize(path).ok()
}

fn update() -> UpdateResult<&'static str> {
    let source = managed_source(
        &crate::resources::ytdlp(),
        std::env::var_os("YTDLP_PATH").is_some(),
    )
    .ok_or("not an app-managed executable")?;
    let parent = source.parent().ok_or("missing executable directory")?;
    // Do not use app data: both staging and atomic replacement must stay on the
    // source filesystem, and a read-only installation should simply skip.
    let staging = tempfile::Builder::new()
        .prefix(".ytdlp-update-")
        .tempdir_in(parent)
        .map_err(|_| "executable directory is not writable")?;
    let candidate = staging.path().join("yt-dlp.exe");
    fs::copy(&source, &candidate).map_err(|_| "cannot stage executable")?;
    let mut command = Command::new(&candidate);
    command.args([
        "--ignore-config",
        "--update-to",
        "stable",
        "--no-progress",
        "--socket-timeout",
        "10",
        "--retries",
        "1",
    ]);
    if !run_process(&mut command, Duration::from_secs(60), MAX_LOG, MAX_LOG)?
        .0
        .success()
    {
        return Err("self-update failed");
    }
    let mut command = Command::new(&candidate);
    command.args(["--ignore-config", "--version"]);
    let (status, mut output) =
        run_process(&mut command, Duration::from_secs(5), MAX_VERSION, MAX_LOG)?;
    let mut version = Vec::new();
    output
        .seek(SeekFrom::Start(0))
        .and_then(|_| output.take(MAX_VERSION + 1).read_to_end(&mut version))
        .map_err(|_| "cannot read candidate version")?;
    if !status.success() || !valid_version(&version) {
        return Err("candidate version validation failed");
    }

    let mut replacement = tempfile::Builder::new()
        .prefix(".ytdlp-replace-")
        .suffix(".exe")
        .tempfile_in(parent)
        .map_err(|_| "cannot stage replacement")?;
    let mut candidate = File::open(&candidate).map_err(|_| "cannot open candidate")?;
    std::io::copy(&mut candidate, replacement.as_file_mut())
        .map_err(|_| "cannot write replacement")?;
    replacement
        .as_file()
        .sync_all()
        .map_err(|_| "cannot sync replacement")?;

    // Never queue a writer behind playback/search. Other app instances are not
    // covered by this lock; Windows replacement failures leave the original intact.
    let _exclusive = crate::resources::YTDLP_ACTIVITY
        .try_write()
        .map_err(|_| "yt-dlp is busy or activity lock is poisoned")?;
    replacement
        .persist(&source)
        .map_err(|_| "atomic replacement failed; original retained")?;
    Ok("stable self-update completed")
}

fn valid_version(bytes: &[u8]) -> bool {
    if bytes.len() as u64 > MAX_VERSION {
        return false;
    }
    let Ok(version) = std::str::from_utf8(bytes) else {
        return false;
    };
    let parts: Vec<_> = version.trim().split('.').collect();
    parts.len() >= 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn check_output(stdout: &File, stderr: &File, out_cap: u64, err_cap: u64) -> UpdateResult<()> {
    let out = stdout.metadata().map_err(|_| "cannot inspect output")?;
    let err = stderr
        .metadata()
        .map_err(|_| "cannot inspect diagnostics")?;
    if out.len() > out_cap || err.len() > err_cap {
        return Err("process output limit exceeded");
    }
    Ok(())
}

fn run_process(
    command: &mut Command,
    timeout: Duration,
    out_cap: u64,
    err_cap: u64,
) -> UpdateResult<(ExitStatus, File)> {
    let stdout = tempfile::tempfile().map_err(|_| "cannot create output file")?;
    let stderr = tempfile::tempfile().map_err(|_| "cannot create diagnostic file")?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::from(
            stdout.try_clone().map_err(|_| "cannot redirect output")?,
        ))
        .stderr(Stdio::from(
            stderr
                .try_clone()
                .map_err(|_| "cannot redirect diagnostics")?,
        ));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = ChildGuard(command.spawn().map_err(|_| "cannot start process")?);
    let started = Instant::now();
    loop {
        check_output(&stdout, &stderr, out_cap, err_cap)?;
        if started.elapsed() >= timeout {
            return Err("process timed out");
        }
        if let Some(status) = child.0.try_wait().map_err(|_| "cannot wait for process")? {
            check_output(&stdout, &stderr, out_cap, err_cap)?;
            return Ok((status, stdout));
        }
        thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_existing_absolute_managed_executables_are_admitted() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("yt-dlp.exe");
        fs::write(&exe, b"not executed").unwrap();
        assert_eq!(
            managed_source(&exe, false),
            Some(fs::canonicalize(&exe).unwrap())
        );
        assert!(managed_source(&exe, true).is_none());
        assert!(managed_source(Path::new("yt-dlp"), false).is_none());
        assert!(managed_source(Path::new("yt-dlp.exe"), false).is_none());
        assert!(managed_source(&dir.path().join("missing.exe"), false).is_none());
        let script = dir.path().join("yt-dlp.py");
        fs::write(&script, b"not executed").unwrap();
        assert!(managed_source(&script, false).is_none());
        let directory = dir.path().join("directory.exe");
        fs::create_dir(&directory).unwrap();
        assert!(managed_source(&directory, false).is_none());
    }

    #[test]
    fn versions_are_bounded_numeric_dot_components() {
        for version in ["2026.11.30\r\n", "2026.01.01.123"] {
            assert!(valid_version(version.as_bytes()));
        }
        for version in [
            "",
            "2026.11",
            "2026..30",
            "2026.11.30-beta",
            "a.b.c",
            "2026.11.30\nother",
        ] {
            assert!(!valid_version(version.as_bytes()));
        }
        assert!(!valid_version(&[b'1'; 201]));
        assert!(!valid_version(&[255]));
    }

    #[test]
    fn output_caps_are_checked_even_after_process_exit() {
        let out = tempfile::tempfile().unwrap();
        let err = tempfile::tempfile().unwrap();
        out.set_len(MAX_VERSION).unwrap();
        err.set_len(MAX_LOG).unwrap();
        assert!(check_output(&out, &err, MAX_VERSION, MAX_LOG).is_ok());
        out.set_len(MAX_VERSION + 1).unwrap();
        assert!(check_output(&out, &err, MAX_VERSION, MAX_LOG).is_err());
        out.set_len(0).unwrap();
        err.set_len(MAX_LOG + 1).unwrap();
        assert!(check_output(&out, &err, MAX_VERSION, MAX_LOG).is_err());
    }

    #[test]
    fn process_timeout_terminates_without_network() {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args([
            "--exact",
            "ytdlp_update::tests::sleeping_fake_process",
            "--ignored",
        ]);
        command.env("WAVELY_UPDATE_TEST_CHILD", "1");
        let started = Instant::now();
        assert_eq!(
            run_process(&mut command, Duration::from_millis(100), MAX_LOG, MAX_LOG).unwrap_err(),
            "process timed out"
        );
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    #[ignore = "fake child used only by the process timeout test"]
    fn sleeping_fake_process() {
        if std::env::var_os("WAVELY_UPDATE_TEST_CHILD").is_some() {
            thread::sleep(Duration::from_secs(30));
        }
    }
}
