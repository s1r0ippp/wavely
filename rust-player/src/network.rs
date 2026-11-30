//! Persisted yt-dlp network and opt-in browser-cookie settings.
//!
//! Proxy credentials are stored in PLAINTEXT and returned in full to the settings
//! UI. Never log these settings or the generated arguments (which can contain
//! credentials and private profile paths). Browser discovery only inspects
//! directory metadata; cookie databases are left to yt-dlp after explicit opt-in.

use reqwest::Url;
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

const NETWORK_FILE: &str = "youtube-network-settings.json";
const BROWSER_FILE: &str = "browser-settings.json";
const MAX_TEXT: usize = 4096;
const MAX_FILE: usize = 64 * 1024;
const BROWSERS: &[(&str, &str)] = &[
    ("none", "None"),
    ("firefox", "Firefox"),
    ("chrome", "Chrome"),
    ("edge", "Edge"),
    ("brave", "Brave"),
    ("chromium", "Chromium"),
];

/// Return the full proxy value, including credentials, for the settings UI only.
pub fn get(dir: &Path) -> Result<Value, String> {
    let settings = network_settings(
        read_settings(dir, NETWORK_FILE)?
            .unwrap_or_else(|| json!({ "mode": "direct", "proxyUrl": "" })),
    )?;
    Ok(json!({ "ok": true, "settings": settings }))
}

/// Atomically save settings. Proxy credentials are stored in plaintext.
pub fn save(dir: &Path, settings: Value) -> Result<Value, String> {
    let settings = network_settings(settings)?;
    write_settings(dir, NETWORK_FILE, &settings)?;
    Ok(json!({ "ok": true, "settings": settings }))
}

/// Pass these as separate process arguments, never as a shell command or log text.
/// An explicit empty proxy prevents yt-dlp inheriting HTTP_PROXY / HTTPS_PROXY.
pub fn args(dir: &Path) -> Result<Vec<String>, String> {
    let response = get(dir)?;
    Ok(vec![
        "--proxy".into(),
        response["settings"]["proxyUrl"].as_str().unwrap().into(),
    ])
}

/// Discover profile directories without opening browser files or choosing one.
pub fn browser_get(dir: &Path) -> Result<Value, String> {
    let settings = browser_settings(
        read_settings(dir, BROWSER_FILE)?
            .unwrap_or_else(|| json!({ "browser": "none", "profile": "" })),
        false,
    )?;
    Ok(json!({ "ok": true, "settings": settings, "browsers": detect_browsers() }))
}

pub fn browser_save(dir: &Path, settings: Value) -> Result<Value, String> {
    let settings = browser_settings(settings, true)?;
    write_settings(dir, BROWSER_FILE, &settings)?;
    Ok(json!({ "ok": true, "settings": settings, "browsers": detect_browsers() }))
}

/// Only an explicitly saved selection enables cookie extraction by yt-dlp.
/// A missing selected profile is an error, never a fallback to another profile.
pub fn browser_args(dir: &Path) -> Result<Vec<String>, String> {
    let settings = browser_settings(
        read_settings(dir, BROWSER_FILE)?
            .unwrap_or_else(|| json!({ "browser": "none", "profile": "" })),
        true,
    )?;
    let browser = settings["browser"].as_str().unwrap();
    if browser == "none" {
        return Ok(Vec::new());
    }
    Ok(vec![
        "--cookies-from-browser".into(),
        format!("{browser}:{}", settings["profile"].as_str().unwrap()),
    ])
}

fn network_settings(value: Value) -> Result<Value, String> {
    match value.get("mode").and_then(Value::as_str) {
        Some("direct") => Ok(json!({ "mode": "direct", "proxyUrl": "" })),
        Some("proxy") => {
            let raw = value
                .get("proxyUrl")
                .and_then(Value::as_str)
                .ok_or("Proxy URL must be a string")?;
            validate_proxy(raw)?;
            Ok(json!({ "mode": "proxy", "proxyUrl": raw }))
        }
        _ => Err("Select direct or proxy mode".into()),
    }
}

fn validate_proxy(raw: &str) -> Result<(), String> {
    // Validate before parsing: URL parsers can silently strip controls, repair
    // backslashes or normalize a forbidden path such as /private/.. to /.
    if raw.is_empty()
        || raw.len() > MAX_TEXT
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || raw.contains('\\')
    {
        return Err("Proxy URL must be at most 4096 bytes with no whitespace or controls".into());
    }
    let (scheme, rest) = raw
        .split_once("://")
        .ok_or("Proxy URL requires a scheme and host")?;
    if !["http", "https", "socks5", "socks5h"].contains(&scheme.to_ascii_lowercase().as_str()) {
        return Err("Supported proxy schemes: http, https, socks5, socks5h".into());
    }
    if rest.contains(['?', '#']) || rest.find('/').is_some_and(|i| &rest[i..] != "/") {
        return Err("Proxy URL cannot contain a path, query or fragment".into());
    }
    // Never include parser errors: they may include a credential-bearing URL.
    let url = Url::parse(raw).map_err(|_| "Invalid proxy URL".to_owned())?;
    if url.host_str().is_none_or(str::is_empty) {
        return Err("Proxy URL requires a host".into());
    }
    // For non-special schemes the URL crate permits an empty port; reject it
    // consistently rather than letting yt-dlp interpret it differently.
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    let host_port = authority.rsplit('@').next().unwrap_or("");
    if host_port.ends_with(':') {
        return Err("Proxy port must be a number between 0 and 65535".into());
    }
    Ok(())
}

fn browser_settings(value: Value, require_exists: bool) -> Result<Value, String> {
    let browser = value
        .get("browser")
        .and_then(Value::as_str)
        .filter(|id| BROWSERS.iter().any(|(supported, _)| supported == id))
        .ok_or("Select a supported browser or none")?;
    let profile = value
        .get("profile")
        .and_then(Value::as_str)
        .ok_or("Profile must be an absolute directory path")?;
    if browser == "none" {
        return Ok(json!({ "browser": "none", "profile": "" }));
    }
    if profile.is_empty()
        || profile.len() > MAX_TEXT
        || profile.trim() != profile
        || profile.chars().any(char::is_control)
        || profile.contains("::")
        || !Path::new(profile).is_absolute()
    {
        return Err("Profile must be an absolute directory path without controls or surrounding whitespace (4096 bytes maximum)".into());
    }
    // A Windows drive letter is not a yt-dlp delimiter. Other colons are
    // unnecessary here and can introduce alternate streams or ambiguous syntax.
    if profile.char_indices().any(|(i, c)| {
        c == ':' && !(cfg!(windows) && i == 1 && profile.as_bytes()[0].is_ascii_alphabetic())
    }) {
        return Err("Profile contains an unsupported colon".into());
    }
    if require_exists && !Path::new(profile).is_dir() {
        return Err("Selected browser profile directory does not exist or is inaccessible".into());
    }
    Ok(json!({ "browser": browser, "profile": profile }))
}

fn read_settings(dir: &Path, name: &str) -> Result<Option<Value>, String> {
    let file = match File::open(dir.join(name)) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Cannot open settings file".into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_FILE as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read settings file".to_owned())?;
    if bytes.len() > MAX_FILE {
        return Err("Settings file exceeds 64 KiB".into());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "Invalid settings JSON; save settings to repair the file".into())
}

fn write_settings(dir: &Path, name: &str, settings: &Value) -> Result<(), String> {
    let bytes =
        serde_json::to_vec_pretty(settings).map_err(|_| "Cannot serialize settings".to_owned())?;
    fs::create_dir_all(dir).map_err(|_| "Cannot create settings directory".to_owned())?;
    // Same-directory tempfile + replacement keeps concurrent readers from ever
    // seeing truncated JSON. NamedTempFile uses restrictive permissions on Unix.
    let mut temporary = NamedTempFile::new_in(dir)
        .map_err(|_| "Cannot create settings temporary file".to_owned())?;
    temporary
        .write_all(&bytes)
        .map_err(|_| "Cannot write settings".to_owned())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| "Cannot sync settings".to_owned())?;
    let file = temporary
        .persist(dir.join(name))
        .map_err(|_| "Cannot replace settings file".to_owned())?;
    file.sync_all()
        .map_err(|_| "Cannot sync saved settings".to_owned())
}

fn detect_browsers() -> Vec<Value> {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let roaming = std::env::var_os("APPDATA").map(PathBuf::from);
    discover_profiles(local.as_deref(), roaming.as_deref(), cfg!(windows))
}

fn discover_profiles(local: Option<&Path>, roaming: Option<&Path>, windows: bool) -> Vec<Value> {
    BROWSERS
        .iter()
        .map(|(id, label)| {
            let root = if windows {
                match *id {
                    "firefox" => roaming.map(|p| p.join("Mozilla/Firefox/Profiles")),
                    "chrome" => local.map(|p| p.join("Google/Chrome/User Data")),
                    "edge" => local.map(|p| p.join("Microsoft/Edge/User Data")),
                    "brave" => local.map(|p| p.join("BraveSoftware/Brave-Browser/User Data")),
                    "chromium" => local.map(|p| p.join("Chromium/User Data")),
                    _ => None,
                }
            } else {
                None
            };
            let detected = root.as_ref().is_some_and(|p| p.is_dir());
            let profile = root.as_deref().and_then(|p| first_profile(p, id));
            json!({ "id": id, "label": label, "detected": detected,
            "profile": profile.and_then(|p| p.to_str().map(str::to_owned)).unwrap_or_default() })
        })
        .collect()
}

fn first_profile(root: &Path, browser: &str) -> Option<PathBuf> {
    let mut profiles: Vec<PathBuf> = fs::read_dir(root)
        .ok()?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            browser == "firefox"
                || name == "Default"
                || name
                    .strip_prefix("Profile ")
                    .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        })
        .map(|entry| entry.path())
        .collect();
    profiles.sort_by(|a, b| {
        let rank = |p: &PathBuf| (p.file_name().is_none_or(|n| n != "Default"), p.clone());
        rank(a).cmp(&rank(b))
    });
    profiles.into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn missing_settings_are_direct_and_cookie_free_without_writes() {
        let dir = tempdir().unwrap();
        assert_eq!(
            get(dir.path()).unwrap(),
            json!({"ok": true, "settings": {"mode": "direct", "proxyUrl": ""}})
        );
        assert_eq!(args(dir.path()).unwrap(), ["--proxy", ""]);
        assert!(browser_args(dir.path()).unwrap().is_empty());
        assert_eq!(
            browser_get(dir.path()).unwrap()["settings"],
            json!({"browser": "none", "profile": ""})
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn proxy_credentials_round_trip_without_redaction() {
        let dir = tempdir().unwrap();
        for scheme in ["http", "https", "socks5", "socks5h"] {
            let url = format!("{scheme}://user:private-password@localhost:1080/");
            let saved = save(dir.path(), json!({"mode": "proxy", "proxyUrl": url})).unwrap();
            assert_eq!(get(dir.path()).unwrap(), saved);
            assert_eq!(args(dir.path()).unwrap(), vec!["--proxy".to_owned(), url]);
        }
        for url in [
            "http://localhost",
            "https://[::1]:8443",
            "socks5h://localhost",
        ] {
            assert!(validate_proxy(url).is_ok());
        }
        save(dir.path(), json!({"mode": "direct", "proxyUrl": "unused"})).unwrap();
        assert_eq!(args(dir.path()).unwrap(), ["--proxy", ""]);
    }

    #[test]
    fn reject_bad_proxies_without_exposing_secrets() {
        for url in [
            "",
            "localhost:8080",
            "ftp://localhost",
            "http:///",
            "http://:80",
            "http://localhost/path",
            "http://localhost/a/..",
            "http://localhost?",
            "http://localhost#",
            "http://localhost:\n80",
            "http://localhost:bad",
            "http://localhost:65536",
            "socks5://localhost:",
            " http://localhost",
            "http://local host",
            "http://localhost\\path",
            "http://localhost\0",
            "http://private-password@localhost/forbidden",
        ] {
            let error = validate_proxy(url).unwrap_err();
            assert!(!error.contains("private-password"));
        }
        assert!(validate_proxy(&format!("http://{}", "a".repeat(MAX_TEXT))).is_err());
        assert!(network_settings(json!({"mode": "invalid"})).is_err());
        assert!(network_settings(json!({"mode": "proxy", "proxyUrl": 1})).is_err());
    }

    #[test]
    fn explicit_browser_selection_is_one_argument_and_can_be_disabled() {
        let dir = tempdir().unwrap();
        let profile = dir.path().join("User Data").join("Profile 1");
        fs::create_dir_all(&profile).unwrap();
        for browser in ["firefox", "chrome", "edge", "brave", "chromium"] {
            let saved =
                browser_save(dir.path(), json!({"browser": browser, "profile": profile})).unwrap();
            assert_eq!(
                browser_get(dir.path()).unwrap()["settings"],
                saved["settings"]
            );
            assert_eq!(
                browser_args(dir.path()).unwrap(),
                vec![
                    "--cookies-from-browser".to_owned(),
                    format!("{browser}:{}", profile.display())
                ]
            );
        }
        fs::remove_dir(&profile).unwrap();
        assert!(browser_get(dir.path()).is_ok());
        assert!(browser_args(dir.path()).is_err());
        browser_save(dir.path(), json!({"browser": "none", "profile": ""})).unwrap();
        assert!(browser_args(dir.path()).unwrap().is_empty());
    }

    #[test]
    fn reject_unsupported_browsers_and_ambiguous_profiles() {
        for browser in ["yandex", "helium", "safari", "chrome+keyring", "invalid"] {
            assert!(browser_settings(json!({"browser": browser, "profile": ""}), true).is_err());
        }
        let dir = tempdir().unwrap();
        let base = dir.path().to_str().unwrap();
        for profile in [
            "relative".to_owned(),
            format!(" {base}"),
            format!("{base} "),
            format!("{base}\n"),
            format!("{base}::container"),
            format!("{base}:extra"),
        ] {
            let error = browser_settings(json!({"browser": "chrome", "profile": profile}), true)
                .unwrap_err();
            assert!(!error.contains(base));
        }
        assert!(browser_settings(
            json!({"browser": "chrome", "profile": dir.path().join("missing")}),
            true
        )
        .is_err());
        assert!(browser_settings(
            json!({"browser": "chrome", "profile": dir.path().join("x".repeat(MAX_TEXT))}),
            false
        )
        .is_err());
    }

    #[test]
    fn detection_is_metadata_only_and_does_not_opt_in() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("Google/Chrome/User Data");
        fs::create_dir_all(root.join("Profile 2")).unwrap();
        fs::create_dir_all(root.join("Default")).unwrap();
        fs::create_dir_all(root.join("Not a profile")).unwrap();
        // Deliberately invalid contents: detection must never parse these files.
        fs::write(root.join("Local State"), b"not JSON").unwrap();
        fs::write(root.join("Default/Cookies"), b"not a database").unwrap();
        let browsers = discover_profiles(Some(dir.path()), None, true);
        let chrome = browsers.iter().find(|b| b["id"] == "chrome").unwrap();
        assert_eq!(chrome["detected"], true);
        assert_eq!(chrome["profile"], root.join("Default").to_str().unwrap());
        assert!(browser_args(dir.path()).unwrap().is_empty());
        assert_eq!(
            fs::read(root.join("Default/Cookies")).unwrap(),
            b"not a database"
        );
    }

    #[test]
    fn invalid_saves_preserve_files_and_replacement_leaves_no_tempfiles() {
        let dir = tempdir().unwrap();
        save(dir.path(), json!({"mode": "direct"})).unwrap();
        let before = fs::read(dir.path().join(NETWORK_FILE)).unwrap();
        assert!(save(
            dir.path(),
            json!({"mode": "proxy", "proxyUrl": "bad-secret"})
        )
        .is_err());
        assert_eq!(fs::read(dir.path().join(NETWORK_FILE)).unwrap(), before);
        for _ in 0..10 {
            save(
                dir.path(),
                json!({"mode": "proxy", "proxyUrl": "http://localhost:8080"}),
            )
            .unwrap();
            assert!(get(dir.path()).is_ok());
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        fs::remove_file(dir.path().join(NETWORK_FILE)).unwrap();
        fs::create_dir(dir.path().join(NETWORK_FILE)).unwrap();
        assert!(save(dir.path(), json!({"mode": "direct"})).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn malformed_or_oversized_files_do_not_silently_enable_defaults() {
        let dir = tempdir().unwrap();
        for name in [NETWORK_FILE, BROWSER_FILE] {
            fs::write(dir.path().join(name), b"{private-password").unwrap();
        }
        assert!(!get(dir.path()).unwrap_err().contains("private-password"));
        assert!(args(dir.path()).is_err());
        assert!(browser_get(dir.path()).is_err());
        assert!(browser_args(dir.path()).is_err());
        fs::write(dir.path().join(NETWORK_FILE), vec![b' '; MAX_FILE + 1]).unwrap();
        assert!(get(dir.path()).is_err());
    }
}
