use std::path::{Path, PathBuf};
use std::sync::{RwLock, RwLockReadGuard};

pub static YTDLP_ACTIVITY: RwLock<()> = RwLock::new(());

pub fn ytdlp_use() -> Result<RwLockReadGuard<'static, ()>, String> {
    YTDLP_ACTIVITY
        .read()
        .map_err(|_| "yt-dlp activity lock is poisoned".to_owned())
}

pub fn ytdlp() -> PathBuf {
    resolve_candidates(
        std::env::var_os("YTDLP_PATH").map(PathBuf::from),
        std::env::current_exe().ok().as_deref(),
        development_bin().as_deref(),
        "yt-dlp.exe",
        true,
        Path::is_file,
    )
    .unwrap_or_else(|| PathBuf::from("yt-dlp"))
}

pub fn deno() -> Option<PathBuf> {
    resolve_candidates(
        None,
        std::env::current_exe().ok().as_deref(),
        development_bin().as_deref(),
        "deno.exe",
        false,
        Path::is_file,
    )
}

fn development_bin() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("../bin"))
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

fn resolve_candidates(
    explicit: Option<PathBuf>,
    executable: Option<&Path>,
    development_bin: Option<&Path>,
    name: &str,
    allow_colocated: bool,
    is_file: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    if let Some(path) = explicit {
        return Some(path);
    }
    if let Some(parent) = executable.and_then(Path::parent) {
        let bundled = parent.join("bin").join(name);
        if is_file(&bundled) {
            return Some(bundled);
        }
        if allow_colocated {
            let colocated = parent.join(name);
            if is_file(&colocated) {
                return Some(colocated);
            }
        }
    }
    development_bin
        .map(|bin| bin.join(name))
        .filter(|path| is_file(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolve(
        explicit: Option<&str>,
        executable: Option<&str>,
        development: Option<&str>,
        name: &str,
        colocated: bool,
        files: &[&str],
    ) -> Option<PathBuf> {
        resolve_candidates(
            explicit.map(PathBuf::from),
            executable.map(Path::new),
            development.map(Path::new),
            name,
            colocated,
            |path| files.iter().any(|file| path == Path::new(file)),
        )
    }

    #[test]
    fn activity_readers_share_and_prevent_replacement() {
        let first = ytdlp_use().unwrap();
        let second = ytdlp_use().unwrap();
        assert!(YTDLP_ACTIVITY.try_write().is_err());
        drop((first, second));
    }

    #[test]
    fn activity_writer_is_exclusive_and_releases_on_drop() {
        let activity = RwLock::new(());
        let writer = activity.try_write().unwrap();
        assert!(activity.try_read().is_err());
        assert!(activity.try_write().is_err());
        drop(writer);
        let reader = activity.try_read().unwrap();
        assert!(activity.try_write().is_err());
        drop(reader);
        assert!(activity.try_write().is_ok());
    }

    #[test]
    fn explicit_override_wins_even_if_missing_and_is_not_shell_parsed() {
        let explicit = PathBuf::from("custom tools/yt-dlp.exe --flag & ignored");
        assert_eq!(
            resolve_candidates(
                Some(explicit.clone()),
                Some(Path::new("portable/player.exe")),
                Some(Path::new("dev/bin")),
                "yt-dlp.exe",
                true,
                |_| panic!("An explicit override must not probe other paths"),
            ),
            Some(explicit)
        );
    }

    #[test]
    fn adjacent_bin_precedes_colocated_and_development() {
        assert_eq!(
            resolve(
                None,
                Some("portable/player.exe"),
                Some("dev/bin"),
                "yt-dlp.exe",
                true,
                &[
                    "portable/bin/yt-dlp.exe",
                    "portable/yt-dlp.exe",
                    "dev/bin/yt-dlp.exe",
                ],
            ),
            Some(PathBuf::from("portable/bin/yt-dlp.exe"))
        );
    }

    #[test]
    fn colocated_executable_precedes_development() {
        assert_eq!(
            resolve(
                None,
                Some("portable/player.exe"),
                Some("dev/bin"),
                "yt-dlp.exe",
                true,
                &["portable/yt-dlp.exe", "dev/bin/yt-dlp.exe"],
            ),
            Some(PathBuf::from("portable/yt-dlp.exe"))
        );
    }

    #[test]
    fn development_is_used_only_after_portable_candidates() {
        assert_eq!(
            resolve(
                None,
                Some("portable/player.exe"),
                Some("dev/bin"),
                "yt-dlp.exe",
                true,
                &["dev/bin/yt-dlp.exe"],
            ),
            Some(PathBuf::from("dev/bin/yt-dlp.exe"))
        );
    }

    #[test]
    fn missing_candidates_allow_path_fallback() {
        let resolved = resolve(None, None, None, "yt-dlp.exe", true, &[])
            .unwrap_or_else(|| PathBuf::from("yt-dlp"));
        assert_eq!(resolved, PathBuf::from("yt-dlp"));
        assert_eq!(
            resolve(
                None,
                Some("portable/player.exe"),
                Some("dev/bin"),
                "yt-dlp.exe",
                true,
                &[],
            ),
            None
        );
    }

    #[test]
    fn deno_uses_only_resource_bins_and_is_optional() {
        let files = [
            "portable/bin/deno.exe",
            "portable/deno.exe",
            "dev/bin/deno.exe",
        ];
        assert_eq!(
            resolve(
                None,
                Some("portable/player.exe"),
                Some("dev/bin"),
                "deno.exe",
                false,
                &files,
            ),
            Some(PathBuf::from("portable/bin/deno.exe"))
        );
        assert_eq!(
            resolve(
                None,
                Some("portable/player.exe"),
                Some("dev/bin"),
                "deno.exe",
                false,
                &files[1..],
            ),
            Some(PathBuf::from("dev/bin/deno.exe"))
        );
        assert_eq!(
            resolve(
                None,
                Some("portable/player.exe"),
                None,
                "deno.exe",
                false,
                &files[1..],
            ),
            None
        );
    }

    #[test]
    fn development_bin_is_debug_only() {
        #[cfg(debug_assertions)]
        assert_eq!(
            development_bin(),
            Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("../bin"))
        );
        #[cfg(not(debug_assertions))]
        assert_eq!(development_bin(), None);
    }
}
