use serde::Serialize;
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const ENDPOINT: &str =
    "https://github.com/s1r0ippp/wavely/releases/latest/download/latest.json";
const MAX_BYTES: usize = 256 * 1024 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    status: &'static str,
    current_version: String,
    version: Option<String>,
    percent: f64,
    error: Option<String>,
}

#[derive(Serialize)]
pub struct Reply {
    ok: bool,
    state: Snapshot,
}

struct Pending {
    update: Update,
    bytes: Option<Vec<u8>>,
}

pub struct Worker {
    state: Mutex<Snapshot>,
    operation: tokio::sync::Mutex<Option<Pending>>,
}

fn public_key() -> Option<&'static str> {
    option_env!("WAVELY_UPDATER_PUBLIC_KEY")
        .or(Some(include_str!("../updater-public.key")))
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

fn disabled_reason(key: Option<&str>, windows: bool, debug: bool, nsis: bool) -> Option<String> {
    if key.map(str::trim).filter(|key| !key.is_empty()).is_none() {
        Some("Обновления отключены: при сборке не задан публичный ключ проверки подписи".into())
    } else if !windows || debug || !nsis {
        Some("Обновления доступны в установленной Windows NSIS-версии. Portable и dev-сборки не поддерживаются; первый установщик нужно запустить вручную".into())
    } else {
        None
    }
}

impl Worker {
    pub fn new(current_version: String) -> Self {
        let error = disabled_reason(
            public_key(),
            cfg!(windows),
            cfg!(debug_assertions),
            matches!(
                tauri::utils::platform::bundle_type(),
                Some(tauri::utils::config::BundleType::Nsis)
            ),
        );
        Self {
            state: Mutex::new(Snapshot {
                status: if error.is_some() { "disabled" } else { "idle" },
                current_version,
                version: None,
                percent: 0.0,
                error,
            }),
            operation: tokio::sync::Mutex::new(None),
        }
    }

    pub fn status(&self) -> Reply {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        Reply {
            ok: !matches!(state.status, "disabled" | "error"),
            state,
        }
    }

    fn publish(
        &self,
        app: &AppHandle,
        status: &'static str,
        version: Option<String>,
        percent: f64,
        error: Option<String>,
    ) -> Reply {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.status = status;
        state.version = version;
        state.percent = percent;
        state.error = error;
        let reply = Reply {
            ok: !matches!(status, "disabled" | "error"),
            state: state.clone(),
        };
        // Only the trusted main UI receives updater metadata and progress.
        let _ = app.emit_to("main", "updater-state", &reply.state);
        reply
    }

    fn failure(&self, app: &AppHandle, error: impl ToString) -> Reply {
        self.publish(app, "error", None, 0.0, Some(error.to_string()))
    }

    fn unavailable(&self) -> Option<Reply> {
        let reply = self.status();
        (reply.state.status == "disabled").then_some(reply)
    }

    pub async fn check(&self, app: &AppHandle) -> Reply {
        if let Some(reply) = self.unavailable() {
            return reply;
        }
        let Ok(mut pending) = self.operation.try_lock() else {
            return Reply {
                ok: false,
                state: self.status().state,
            };
        };
        // Do not discard an explicitly downloaded update on a repeated check.
        if pending.as_ref().is_some_and(|p| p.bytes.is_some()) {
            return self.status();
        }
        *pending = None;
        self.publish(app, "checking", None, 0.0, None);
        let result = async {
            let endpoint = ENDPOINT
                .parse()
                .map_err(|e| format!("Invalid updater endpoint: {e}"))?;
            let updater = app
                .updater_builder()
                .pubkey(public_key().ok_or("Missing build-time updater public key")?)
                .endpoints(vec![endpoint])
                .map_err(|e| e.to_string())?
                .timeout(Duration::from_secs(60))
                .build()
                .map_err(|e| e.to_string())?;
            updater.check().await.map_err(|e| e.to_string())
        }
        .await;
        match result {
            Ok(Some(mut update)) => {
                if update.download_url.scheme() != "https" {
                    return self.failure(app, "Update artifact URL must use HTTPS");
                }
                update.timeout = Some(Duration::from_secs(300));
                let version = update.version.clone();
                *pending = Some(Pending {
                    update,
                    bytes: None,
                });
                self.publish(app, "available", Some(version), 0.0, None)
            }
            Ok(None) => self.publish(app, "not-available", None, 0.0, None),
            Err(error) => self.failure(app, error),
        }
    }

    pub async fn download(&self, app: &AppHandle) -> Reply {
        if let Some(reply) = self.unavailable() {
            return reply;
        }
        let Ok(mut guard) = self.operation.try_lock() else {
            return Reply {
                ok: false,
                state: self.status().state,
            };
        };
        let Some(pending) = guard.as_mut() else {
            return self.failure(app, "Check for an update before downloading");
        };
        if pending.bytes.is_some() {
            return self.status();
        }
        let version = pending.update.version.clone();
        self.publish(app, "downloading", Some(version.clone()), 0.0, None);
        let mut received = 0u64;
        let mut last_percent = 0u64;
        // The plugin owns the streaming buffer. Drop its future as soon as its
        // callback reports an oversized body (including unknown Content-Length).
        let oversized = std::sync::atomic::AtomicBool::new(false);
        let result = {
            let download = pending.update.download(
                |chunk, total| {
                    received = received.saturating_add(chunk as u64);
                    if received > MAX_BYTES as u64 || total.is_some_and(|n| n > MAX_BYTES as u64) {
                        oversized.store(true, std::sync::atomic::Ordering::Relaxed);
                    }
                    let percent = progress(received, total);
                    if percent as u64 > last_percent {
                        last_percent = percent as u64;
                        self.publish(app, "downloading", Some(version.clone()), percent, None);
                    }
                },
                || {},
            );
            let mut download = std::pin::pin!(download);
            std::future::poll_fn(|cx| {
                let result = std::future::Future::poll(download.as_mut(), cx);
                if oversized.load(std::sync::atomic::Ordering::Relaxed) {
                    std::task::Poll::Ready(Err("Update exceeds the 256 MiB limit".to_string()))
                } else {
                    result.map(|result| result.map_err(|e| e.to_string()))
                }
            })
            .await
        };
        // Release the borrow of pending.update before storing the verified bytes.
        match result {
            Ok(bytes) if bytes.len() <= MAX_BYTES => {
                pending.bytes = Some(bytes);
                self.publish(app, "downloaded", Some(version), 100.0, None)
            }
            Ok(_) => self.failure(app, "Update exceeds the 256 MiB cache limit"),
            Err(error) => self.failure(app, error),
        }
    }

    pub async fn install(&self, app: &AppHandle) -> Reply {
        if let Some(reply) = self.unavailable() {
            return reply;
        }
        let Ok(mut guard) = self.operation.try_lock() else {
            return Reply {
                ok: false,
                state: self.status().state,
            };
        };
        let Some(pending) = guard.as_mut() else {
            return self.failure(app, "No pending update; check and download first");
        };
        let Some(bytes) = pending.bytes.take() else {
            return self.failure(app, "Download and verify the update before installing");
        };
        let update = pending.update.clone();
        // The caller must finish saving/flushing before invoking this command.
        // On Windows the plugin launches the native installer and exits itself;
        // do not quit/restart early or depend on a frontend unload handler.
        let result = tauri::async_runtime::spawn_blocking(move || update.install(&bytes)).await;
        *guard = None;
        match result {
            Ok(Ok(())) => self.status(),
            Ok(Err(error)) => self.failure(app, error),
            Err(error) => self.failure(app, error),
        }
    }
}

fn progress(received: u64, total: Option<u64>) -> f64 {
    total
        .filter(|n| *n > 0)
        .map(|n| (received as f64 / n as f64 * 100.0).clamp(0.0, 99.0))
        .unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_key_is_explicitly_disabled() {
        for key in [None, Some(""), Some("  ")] {
            assert!(disabled_reason(key, true, false, true)
                .unwrap()
                .contains("публичный ключ"));
        }
    }

    #[test]
    fn only_release_windows_nsis_can_enable_updates() {
        assert!(disabled_reason(Some("public"), true, false, true).is_none());
        for (windows, debug, nsis) in [
            (false, false, true),
            (true, true, true),
            (true, false, false),
        ] {
            assert!(disabled_reason(Some("public"), windows, debug, nsis).is_some());
        }
    }

    #[test]
    fn snapshot_contract_and_disabled_reply() {
        let reply = Worker::new("1.2.3".into()).status();
        let value = serde_json::to_value(reply).unwrap();
        assert_eq!(value["state"]["currentVersion"], "1.2.3");
        for field in ["status", "version", "percent", "error"] {
            assert!(value["state"].get(field).is_some());
        }
    }

    #[test]
    fn endpoint_is_fixed_https_repository_manifest() {
        assert_eq!(
            ENDPOINT,
            "https://github.com/s1r0ippp/wavely/releases/latest/download/latest.json"
        );
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["bundle"]["active"], false);
        assert_eq!(config["plugins"]["updater"]["endpoints"][0], ENDPOINT);
        assert_eq!(
            config["plugins"]["updater"]["pubkey"],
            include_str!("../updater-public.key").trim()
        );
        assert_eq!(config["plugins"]["updater"]["requireSignedVersion"], true);
    }

    #[test]
    fn progress_waits_for_signature_verification() {
        assert_eq!(progress(42, None), 0.0);
        assert_eq!(progress(42, Some(0)), 0.0);
        assert_eq!(progress(50, Some(100)), 50.0);
        assert_eq!(progress(101, Some(100)), 99.0);
    }
}
