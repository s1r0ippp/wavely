//! Anonymous remote renderer. Call only from a blocking worker, never the UI thread.
use crate::vk;
use reqwest::Url;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    webview::NewWindowResponse, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

const SNAPSHOT: &str = include_str!("../scripts/vk-snapshot.js");
const LIMIT: Duration = Duration::from_secs(90);
static NEXT: AtomicU64 = AtomicU64::new(1);

struct TemporaryWindow(WebviewWindow);
impl Drop for TemporaryWindow {
    fn drop(&mut self) {
        // Force destruction even if remote content installs beforeunload handlers.
        let _ = self.0.destroy();
    }
}

fn navigation_allowed(url: &Url, key: &str) -> bool {
    matches!(
        url.host_str(),
        Some("vk.ru" | "www.vk.ru" | "vk.com" | "www.vk.com")
    ) && vk::canonical(url.as_str()).is_ok_and(|(_, candidate)| candidate == key)
}

fn decode_snapshot(raw: &str) -> Result<Value, String> {
    if raw.len() > 5 * 1024 * 1024 {
        return Err("VK: снимок превышает лимит 5 МиБ".into());
    }
    let mut value: Value =
        serde_json::from_str(raw).map_err(|_| "VK: некорректный снимок страницы")?;
    // WebView2 returns JSON-encoded evaluation results; other runtimes can return
    // the JSON.stringify result directly. Decode at most one extra string layer.
    if let Some(inner) = value.as_str() {
        value = serde_json::from_str(inner).map_err(|_| "VK: некорректный снимок страницы")?;
    }
    if !value.is_object() || !value["rows"].is_array() || !value["auth"].is_boolean() {
        return Err("VK: снимок страницы недоступен".into());
    }
    if value["auth"] == true {
        return Err(vk::AUTH.into());
    }
    Ok(value)
}

fn progress(main: &WebviewWindow, stage: &str, found: usize, total: usize, log: &str) {
    // Never log remote text, URLs, access keys or evaluation results.
    let _ = main.emit(
        "import:progress",
        json!({"stage":stage,"found":found,"total":total,"log":log}),
    );
}

pub(crate) fn import(main: &WebviewWindow, input: &str) -> Result<Value, String> {
    let result = run(main, input);
    if result.is_err() {
        progress(
            main,
            "error",
            0,
            0,
            "VK: анонимный импорт остановлен; треки не добавлены",
        );
    }
    result
}

fn run(main: &WebviewWindow, input: &str) -> Result<Value, String> {
    let (url, key) = vk::canonical(input)?;
    let started = Instant::now();
    progress(main, "loading", 0, 0, "VK: динамический импорт в изолированном окне без входа; статический сетевой запрос пропущен");
    let blocked = Arc::new(AtomicBool::new(false));
    let auth = Arc::new(AtomicBool::new(false));
    let closed = Arc::new(AtomicBool::new(false));
    let loaded = Arc::new(AtomicBool::new(false));
    let nav_blocked = blocked.clone();
    let nav_auth = auth.clone();
    let popup_blocked = blocked.clone();
    let popup_auth = auth.clone();
    let page_loaded = loaded.clone();
    let expected_key = key.clone();
    let label = format!("vk-import-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    // No initialization script, IPC bridge or capabilities are granted to this
    // label/origin. Existing capabilities explicitly name only local app windows.
    let window =
        WebviewWindowBuilder::new(main.app_handle(), label, WebviewUrl::External(url.clone()))
            .title("VK — public import (no login)")
            .inner_size(900.0, 700.0)
            .visible(false)
            .skip_taskbar(true)
            .focused(false)
            .incognito(true)
            .on_navigation(move |next| {
                if navigation_allowed(next, &expected_key) {
                    return true;
                }
                if vk::auth_url(next) {
                    nav_auth.store(true, Ordering::Release);
                }
                nav_blocked.store(true, Ordering::Release);
                false
            })
            .on_new_window(move |next, _| {
                if vk::auth_url(&next) {
                    popup_auth.store(true, Ordering::Release);
                }
                popup_blocked.store(true, Ordering::Release);
                NewWindowResponse::Deny
            })
            .on_page_load(move |_, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                    page_loaded.store(true, Ordering::Release);
                }
            })
            .build()
            .map_err(|_| "VK: не удалось создать изолированное окно импорта")?;
    let temporary = TemporaryWindow(window);
    let close_flag = closed.clone();
    temporary.0.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
        ) {
            close_flag.store(true, Ordering::Release);
        }
    });
    let check = || -> Result<(), String> {
        if auth.load(Ordering::Acquire) {
            return Err(vk::AUTH.into());
        }
        if blocked.load(Ordering::Acquire) {
            return Err("VK: переход за пределы публичного плейлиста заблокирован".into());
        }
        if closed.load(Ordering::Acquire) {
            return Err("VK: окно импорта закрыто".into());
        }
        Ok(())
    };
    let mut tracks = Vec::new();
    let mut seen = HashSet::new();
    let mut title = String::new();
    let mut cover = String::new();
    let mut total = 0;
    let mut idle = 0;
    let mut scrolls = 0;
    let mut last_snapshot = Instant::now();
    let mut stop_reason = "time-limit";
    let mut visible_fallback = false;
    while started.elapsed() < LIMIT {
        check()?;
        // WebView2/VK may throttle a hidden page. Preserve import reliability
        // by showing the isolated reader once, only when no rows arrive.
        if !visible_fallback && tracks.is_empty() && started.elapsed() >= Duration::from_secs(15) {
            temporary
                .0
                .set_skip_taskbar(false)
                .map_err(|_| "VK: не удалось показать окно чтения")?;
            temporary
                .0
                .show()
                .map_err(|_| "VK: не удалось показать окно чтения")?;
            visible_fallback = true;
            progress(
                main,
                "loading",
                0,
                total,
                "VK: скрытая страница не отдала треки; показываем окно чтения для продолжения",
            );
        }
        thread::sleep(Duration::from_millis(100));
        if !loaded.load(Ordering::Acquire) || last_snapshot.elapsed() < Duration::from_secs(1) {
            continue;
        }
        last_snapshot = Instant::now();
        let remaining = LIMIT.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            break;
        }
        let (send, receive) = mpsc::sync_channel(1);
        temporary
            .0
            .eval_with_callback(SNAPSHOT, move |raw| {
                let _ = send.send(raw);
            })
            .map_err(|_| "VK: не удалось прочитать публичную страницу")?;
        // Callback never waits for the worker. Only this blocking worker waits,
        // at most eight seconds, and never past the overall deadline.
        let raw = receive
            .recv_timeout(Duration::from_secs(8).min(remaining))
            .map_err(|_| "VK: снимок страницы не получен за 8 секунд")?;
        check()?;
        let snapshot = decode_snapshot(&raw)?;
        let (next_title, next_cover) = vk::snapshot_metadata(
            snapshot["title"].as_str().unwrap_or(""),
            snapshot["cover"].as_str().unwrap_or(""),
        );
        if !next_title.is_empty() {
            title = next_title;
        }
        if !next_cover.is_empty() {
            cover = next_cover;
        }
        total = total.max(snapshot["total"].as_u64().unwrap_or(0).min(100_000) as usize);
        let before = tracks.len();
        for row in snapshot["rows"]
            .as_array()
            .expect("validated snapshot")
            .iter()
            .take(2000)
        {
            if let Some(track) = vk::snapshot_row(row) {
                if seen.insert(track["id"].as_str().unwrap_or("").to_owned()) {
                    tracks.push(track);
                }
            }
            if tracks.len() == 500 {
                break;
            }
        }
        idle = if tracks.len() == before && snapshot["expanded"] != true {
            idle + 1
        } else {
            0
        };
        scrolls += 1;
        progress(
            main,
            "reading",
            tracks.len(),
            total,
            "VK: читаем видимые строки и подгружаем публичный плейлист",
        );
        if tracks.len() == 500 {
            stop_reason = "track-limit";
            break;
        }
        if scrolls == 80 {
            stop_reason = "scroll-limit";
            break;
        }
        if started.elapsed() >= Duration::from_secs(10) && idle >= 5 {
            stop_reason = "no-progress";
            break;
        }
    }
    check()?;
    if tracks.is_empty() {
        return Err("VK: публичные треки не найдены за отведённое время. Возможно, плейлист закрыт, недоступен без входа или изменилась разметка.".into());
    }
    if title.is_empty() {
        title = "Публичный плейлист VK".into();
    }
    if cover.is_empty() {
        cover = tracks
            .iter()
            .filter_map(|t| t["cover"].as_str())
            .find(|s| !s.is_empty())
            .unwrap_or("")
            .to_owned();
    }
    for track in &mut tracks {
        if track["cover"] == "" {
            track["cover"] = json!(cover);
        }
    }
    let warning = format!("Импорт публичной страницы VK может быть неполным. Найдено треков: {} (лимит 500; до 80 прокруток и 90 секунд). Сверьте список с оригиналом. Вход не выполнялся. Воспроизведение подбирается по названию и исполнителю на YouTube и может отличаться от оригинала.", tracks.len());
    progress(
        main,
        "done",
        tracks.len(),
        total,
        "VK: динамический импорт завершён; список может быть неполным",
    );
    Ok(
        json!({"ok":true,"source":"public-vk","provider":"public-vk","key":key,"url":url.as_str(),"title":title,"cover":cover,"tracks":tracks,"warning":warning,"stopReason":stop_reason}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    const LINK: &str = "https://vk.ru/music/playlist/459269185_20_1f7bc64371a3d848fa";
    #[test]
    fn navigation_is_anonymous_and_same_playlist_only() {
        let (url, key) = vk::canonical(LINK).unwrap();
        assert_eq!(url.as_str(), LINK);
        assert!(navigation_allowed(&url, &key));
        assert!(navigation_allowed(
            &Url::parse("https://www.vk.com/music/playlist/459269185_20").unwrap(),
            &key
        ));
        for raw in [
            "https://vk.ru/login",
            "https://id.vk.com/authorize",
            "https://vk.ru/music/playlist/459269185_21",
            "https://vk.ru.evil.test/music/playlist/459269185_20",
            "https://m.vk.ru/music/playlist/459269185_20",
            "http://vk.ru/music/playlist/459269185_20",
            "https://vk.ru:443/music/playlist/459269185_20",
            "https://vk.ru/music/playlist/459269185_20?act=login",
        ] {
            // Url normalizes an explicit default port; raw input is rejected by canonical.
            if raw.contains(":443") {
                assert!(vk::canonical(raw).is_err());
                continue;
            }
            assert!(
                !navigation_allowed(&Url::parse(raw).unwrap(), &key),
                "{raw}"
            );
        }
    }
    #[test]
    fn snapshot_callback_encoding_and_fail_closed() {
        let value = json!({"auth":false,"rows":[],"title":"Public"});
        assert_eq!(decode_snapshot(&value.to_string()).unwrap(), value);
        assert_eq!(
            decode_snapshot(&json!(value.to_string()).to_string()).unwrap(),
            value
        );
        assert_eq!(
            decode_snapshot(r#"{"auth":true,"rows":[]}"#).unwrap_err(),
            vk::AUTH
        );
        for raw in ["null", "undefined", "{}", r#"{"auth":false,"rows":null}"#] {
            assert!(decode_snapshot(raw).is_err());
        }
        assert!(decode_snapshot(&"x".repeat(5 * 1024 * 1024 + 1)).is_err());
    }
    #[test]
    fn rows_are_metadata_only_and_have_stable_ids() {
        let a = vk::snapshot_row(
            &json!({"audio":"[12,7,\"secret-stream\",\"Song &amp; sound\",\"Artist\",123]"}),
        )
        .unwrap();
        assert_eq!(a["id"], "public-vk:7_12");
        assert_eq!(a["title"], "Song & sound");
        assert!(!a.to_string().contains("secret"));
        let row = json!({"title":" Modern song ","artist":"Artist","duration":"03:21","cover":"javascript:bad()"});
        let first = vk::snapshot_row(&row).unwrap();
        assert_eq!(first, vk::snapshot_row(&row).unwrap());
        assert!(first["id"]
            .as_str()
            .unwrap()
            .starts_with("public-vk:metadata:"));
        assert_eq!(first["duration"], 201);
        assert_eq!(first["cover"], "");
        assert!(vk::snapshot_row(&json!({"title":"Missing artist"})).is_none());
        let object = vk::snapshot_row(&json!({"audio":{"id":4,"owner_id":-7,"performer":"Name","title":"Tuple","duration":80},"id":"invalid","title":"DOM","duration":"1:02:03"})).unwrap();
        assert_eq!(object["id"], "public-vk:-7_4");
        assert_eq!(object["title"], "DOM");
        assert_eq!(object["duration"], 3723);
    }
}
