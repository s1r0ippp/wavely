//! Electron mini-player lifecycle, without owning or changing audio playback.
//! All native operations run on blocking workers: WebView2 creation on the UI
//! thread can deadlock on Windows. Never hold STATE across native calls/ready.
use serde_json::{json, Map, Value};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

const LABEL: &str = "mini-player";
const MAX_TIME: f64 = 86400.0;
static OPERATIONS: Mutex<()> = Mutex::new(());
static STATE: Mutex<MiniState> = Mutex::new(MiniState {
    payload: None,
    visible: false,
    ready: false,
    locked: false,
    compact: false,
    position: None,
    drag: None,
    ignore: true,
    generation: 0,
    volume_popup: None,
});
struct MiniState {
    payload: Option<Value>,
    visible: bool,
    ready: bool,
    locked: bool,
    compact: bool,
    position: Option<PhysicalPosition<i32>>,
    drag: Option<(PhysicalPosition<i32>, Instant)>,
    ignore: bool,
    generation: u64,
    volume_popup: Option<[f64; 4]>,
}
fn state() -> std::sync::MutexGuard<'static, MiniState> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}
fn color(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        matches!(s.len(), 7 | 9)
            && s.starts_with('#')
            && s.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
    })
}
fn text(v: &Value) -> String {
    v.as_str()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(240)
        .collect()
}
fn cover(v: &Value) -> String {
    let Some(s) = v
        .as_str()
        .filter(|s| s.len() <= 2048 && !s.chars().any(char::is_control))
    else {
        return String::new();
    };
    if let Ok(url) = tauri::Url::parse(s) {
        if matches!(url.scheme(), "https" | "http") && url.host_str().is_some() {
            return url.to_string();
        }
    }
    if let Some((kind, data)) = s
        .strip_prefix("data:image/")
        .and_then(|s| s.split_once(";base64,"))
    {
        if ["png", "jpeg", "webp", "gif"].contains(&kind)
            && !data.is_empty()
            && data
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
        {
            return s.into();
        }
    }
    String::new()
}
fn number(v: &Value, max: f64) -> Option<f64> {
    v.as_f64()
        .filter(|n| n.is_finite() && (0.0..=max).contains(n))
}
fn validate(value: Value) -> Result<Value, String> {
    let invalid = || "Invalid mini-player state".to_string();
    if !value.is_object() {
        return Err(invalid());
    }
    for (key, max) in [
        ("currentTime", MAX_TIME),
        ("duration", MAX_TIME),
        ("volume", 1.0),
    ] {
        number(&value[key], max).ok_or_else(invalid)?;
    }
    if !matches!(value["repeat"].as_str(), Some("off" | "one" | "all")) {
        return Err(invalid());
    }
    let mut colors = Map::new();
    for key in ["background", "text", "muted", "accent", "border"] {
        if !color(&value["colors"][key]) {
            return Err(invalid());
        }
        colors.insert(key.into(), value["colors"][key].clone());
    }
    colors.insert(
        "onAccent".into(),
        if color(&value["colors"]["onAccent"]) {
            value["colors"]["onAccent"].clone()
        } else {
            json!("#171027")
        },
    );
    let title = text(&value["title"]);
    let mut clean = json!({ "title": if title.is_empty() { "Ничего не играет" } else { &title },
        "artist": text(&value["artist"]), "cover": cover(&value["cover"]),
        "currentTime": value["currentTime"], "duration": value["duration"],
        "volume": value["volume"], "repeat": value["repeat"], "colors": colors });
    for key in ["isPlaying", "isLoading", "hasTrack", "liked", "disliked"] {
        clean[key] = json!(value[key] == true);
    }
    Ok(clean)
}
fn window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window(LABEL)
        .ok_or_else(|| "Mini-player window is missing".into())
}
fn send_state(app: &AppHandle) -> Result<(), String> {
    let payload = {
        let s = state();
        if !s.visible || !s.ready {
            return Ok(());
        }
        s.payload.clone().map(|mut p| {
            p["locked"] = json!(s.locked);
            p["compact"] = json!(s.compact);
            p
        })
    };
    if let Some(payload) = payload {
        window(app)?
            .emit("mini-player:state", payload)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn visibility(app: &AppHandle, visible: bool) -> Result<(), String> {
    if let Some(main) = app.get_webview_window("main") {
        main.emit("mini-player:visibility", visible)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn ignore(win: &WebviewWindow, value: bool) -> Result<(), String> {
    if state().ignore != value {
        win.set_ignore_cursor_events(value)
            .map_err(|e| e.to_string())?;
        state().ignore = value;
    }
    Ok(())
}
// Clamp the card, not the transparent popup margins, to the best work area.
fn clamp(win: &WebviewWindow, pos: PhysicalPosition<i32>) -> Result<PhysicalPosition<i32>, String> {
    let scale = win.scale_factor().map_err(|e| e.to_string())?;
    let compact = state().compact;
    let width = if compact { 410.0 } else { 530.0 } * scale;
    let height = if compact { 64.0 } else { 136.0 } * scale;
    let size = win.inner_size().map_err(|e| e.to_string())?;
    let left = size.width as f64 - (8.0 * scale) - width;
    let top = size.height as f64 - (140.0 * scale) - height;
    let cx = pos.x as f64 + left;
    let cy = pos.y as f64 + top;
    let monitors = win.available_monitors().map_err(|e| e.to_string())?;
    let cursor = win.cursor_position().map_err(|e| e.to_string())?;
    let score = |m: &tauri::Monitor| {
        let a = m.work_area();
        let x = a.position.x as f64;
        let y = a.position.y as f64;
        let w = a.size.width as f64;
        let h = a.size.height as f64;
        let overlap = ((cx + width).min(x + w) - cx.max(x)).max(0.0)
            * ((cy + height).min(y + h) - cy.max(y)).max(0.0);
        let distance = (cursor.x - cursor.x.clamp(x, x + w)).powi(2)
            + (cursor.y - cursor.y.clamp(y, y + h)).powi(2);
        (overlap, -distance)
    };
    let best = monitors.iter().max_by(|a, b| {
        let a = score(a);
        let b = score(b);
        a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1))
    });
    let Some(m) = best else { return Ok(pos) };
    let a = m.work_area();
    let x = a.position.x as f64;
    let y = a.position.y as f64;
    Ok(PhysicalPosition::new(
        (cx.clamp(x, x + (a.size.width as f64 - width).max(0.0)) - left).round() as i32,
        (cy.clamp(y, y + (a.size.height as f64 - height).max(0.0)) - top).round() as i32,
    ))
}
fn position(win: &WebviewWindow, p: PhysicalPosition<i32>) -> Result<(), String> {
    let p = clamp(win, p)?;
    win.set_position(p).map_err(|e| e.to_string())?;
    state().position = Some(p);
    Ok(())
}
fn track_pointer(win: &WebviewWindow) -> Result<(), String> {
    let dragging = {
        let mut s = state();
        if s.drag
            .as_ref()
            .is_some_and(|(_, at)| at.elapsed() > Duration::from_secs(12))
        {
            s.drag = None;
        }
        s.drag.is_some()
    };
    if dragging {
        return ignore(win, false);
    }
    let cursor = win.cursor_position().map_err(|e| e.to_string())?;
    let pos = win.inner_position().map_err(|e| e.to_string())?;
    let scale = win.scale_factor().map_err(|e| e.to_string())?;
    let size = win.inner_size().map_err(|e| e.to_string())?;
    let x = (cursor.x - pos.x as f64) / scale;
    let y = (cursor.y - pos.y as f64) / scale;
    let w = size.width as f64 / scale;
    let h = size.height as f64 / scale;
    let (cw, ch) = if state().compact {
        (410.0, 64.0)
    } else {
        (530.0, 136.0)
    };
    let popup = { state().volume_popup };
    let over_popup = popup.is_some_and(|[left, top, width, height]| {
        x >= left - 4.0 && x <= left + width + 4.0 && y >= top - 4.0 && y <= top + height + 4.0
    });
    if over_popup || (x >= w - 8.0 - cw && x <= w - 8.0 && y >= h - 140.0 - ch && y <= h - 140.0) {
        ignore(win, false)?;
    } else if x < 0.0 || x > w || y < 0.0 || y > h {
        ignore(win, true)?;
    }
    // Within the popup margins the renderer controls hit testing.
    Ok(())
}
fn hide(app: &AppHandle) -> Result<(), String> {
    {
        let mut s = state();
        s.visible = false;
        s.ready = false;
        s.drag = None;
        s.volume_popup = None;
        s.generation = s.generation.wrapping_add(1);
    }
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.emit("mini-player:active", false);
        win.destroy().map_err(|e| e.to_string())?;
    }
    visibility(app, false)
}
fn show(app: &AppHandle) -> Result<(), String> {
    // No STATE guard spans build(), and ready never blocks the UI thread.
    let win =
        WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("mini-player/index.html".into()))
            .title("Wavely Mini Player")
            .inner_size(546.0, 344.0)
            .transparent(true)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focusable(false)
            .focused(false)
            .resizable(false)
            .shadow(false)
            .visible(false)
            .on_navigation(|url| {
                url.path() == "/mini-player/index.html"
                    && matches!(url.scheme(), "tauri" | "http" | "https")
                    && matches!(url.host_str(), Some("localhost" | "tauri.localhost"))
            })
            .build()
            .map_err(|e| e.to_string())?;
    let setup = || -> Result<(), String> {
        win.set_ignore_cursor_events(true)
            .map_err(|e| e.to_string())?;
        state().ignore = true;
        let saved = { state().position };
        let initial = if let Some(p) = saved {
            p
        } else {
            let cursor = win.cursor_position().map_err(|e| e.to_string())?;
            let m = win
                .monitor_from_point(cursor.x, cursor.y)
                .map_err(|e| e.to_string())?
                .or(win.primary_monitor().map_err(|e| e.to_string())?)
                .ok_or("No monitor for mini-player")?;
            let a = m.work_area();
            let scale = m.scale_factor();
            PhysicalPosition::new(
                (a.position.x as f64 + a.size.width as f64 - 566.0 * scale).round() as i32,
                (a.position.y as f64 + a.size.height as f64 - 224.0 * scale).round() as i32,
            )
        };
        position(&win, initial)?;
        state().visible = true;
        track_pointer(&win)?;
        win.show().map_err(|e| e.to_string())?;
        visibility(app, true)?;
        Ok(())
    };
    if let Err(e) = setup() {
        let _ = hide(app);
        return Err(e);
    }
    let generation = { state().generation };
    let app = app.clone();
    // One watcher per visible incarnation, cancelled on hide. Unlike recursive
    // timeout spawning, this cannot accumulate workers or run while hidden.
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(120));
        let Ok(_op) = OPERATIONS.lock() else { return };
        {
            let s = state();
            if !s.visible || s.generation != generation {
                return;
            }
        }
        let Ok(win) = window(&app) else {
            let _ = hide(&app);
            return;
        };
        if let Err(e) = track_pointer(&win) {
            eprintln!("Mini-player pointer tracking: {e}");
            let _ = hide(&app);
            return;
        }
    });
    Ok(())
}

pub fn toggle(app: AppHandle) -> Result<Value, String> {
    let _op = OPERATIONS.lock().map_err(|e| e.to_string())?;
    let visible = { state().visible };
    if visible {
        hide(&app)?;
    } else {
        show(&app)?;
    }
    Ok(json!({"ok": true, "visible": !visible}))
}
pub fn update(app: AppHandle, payload: Value) -> Result<(), String> {
    let payload = validate(payload)?;
    let _op = OPERATIONS.lock().map_err(|e| e.to_string())?;
    state().payload = Some(payload);
    send_state(&app)
}
pub fn ready(app: AppHandle) -> Result<(), String> {
    let _op = OPERATIONS.lock().map_err(|e| e.to_string())?;
    if !state().visible {
        return Ok(());
    }
    state().ready = false;
    window(&app)?
        .emit("mini-player:active", true)
        .map_err(|e| e.to_string())?;
    send_state(&app)
}
pub fn levels(app: AppHandle, levels: Value) -> Result<(), String> {
    let levels = levels
        .as_array()
        .filter(|v| v.len() == 24 && v.iter().all(|n| n.as_u64().is_some_and(|n| n <= 255)))
        .ok_or("Expected 24 byte bands")?;
    let _op = OPERATIONS.lock().map_err(|e| e.to_string())?;
    let active = {
        let s = state();
        s.visible && s.ready
    };
    if active {
        window(&app)?
            .emit("mini-player:levels", levels)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn playback_command(action: &str, value: &Value) -> Result<Value, String> {
    match action {
        "toggle" | "next" | "previous" | "like" | "dislike" => Ok(json!({"action": action})),
        "seek" | "volume"
            if number(value, if action == "seek" { MAX_TIME } else { 1.0 }).is_some() =>
        {
            Ok(json!({"action": action, "value": value}))
        }
        _ => Err("Invalid mini-player command".into()),
    }
}
pub fn command(app: AppHandle, action: String, value: Value) -> Result<(), String> {
    let _op = OPERATIONS.lock().map_err(|e| e.to_string())?;
    if !state().visible {
        return Ok(());
    }
    let win = window(&app)?;
    match action.as_str() {
        "close" => return hide(&app),
        "open-main" => {
            if let Some(main) = app.get_webview_window("main") {
                main.unminimize().map_err(|e| e.to_string())?;
                main.show().map_err(|e| e.to_string())?;
                main.set_focus().map_err(|e| e.to_string())?;
            }
        }
        "lock" => {
            let mut s = state();
            s.locked = !s.locked;
            s.drag = None;
        }
        "compact" => {
            {
                let mut s = state();
                s.compact = !s.compact;
            }
            position(&win, win.outer_position().map_err(|e| e.to_string())?)?;
        }
        "volume-popup" => {
            let bounds = if value.is_null() {
                None
            } else {
                let values = value
                    .as_array()
                    .filter(|v| v.len() == 4)
                    .ok_or("Invalid popup bounds")?;
                let mut bounds = [0.0; 4];
                for (i, item) in values.iter().enumerate() {
                    bounds[i] = item
                        .as_f64()
                        .filter(|n| n.is_finite() && n.abs() <= 4096.0)
                        .ok_or("Invalid popup bounds")?;
                }
                if bounds[2] <= 0.0 || bounds[3] <= 0.0 {
                    return Err("Invalid popup size".into());
                }
                Some(bounds)
            };
            state().volume_popup = bounds;
        }
        "ignore" => {
            let b = value.as_bool().ok_or("Expected mouse-ignore boolean")?;
            ignore(&win, b)?;
        }
        "drag-start" => {
            if !state().locked {
                let pos = win.outer_position().map_err(|e| e.to_string())?;
                state().drag = Some((pos, Instant::now()));
                ignore(&win, false)?;
            }
        }
        "drag-move" => {
            let dx = value["dx"]
                .as_f64()
                .filter(|n| n.is_finite() && n.abs() < 20000.0)
                .ok_or("Invalid drag dx")?;
            let dy = value["dy"]
                .as_f64()
                .filter(|n| n.is_finite() && n.abs() < 20000.0)
                .ok_or("Invalid drag dy")?;
            let origin = {
                let mut s = state();
                if s.locked {
                    None
                } else {
                    s.drag.as_mut().map(|(p, at)| {
                        *at = Instant::now();
                        *p
                    })
                }
            };
            if let Some(p) = origin {
                let scale = win.scale_factor().map_err(|e| e.to_string())?;
                position(
                    &win,
                    PhysicalPosition::new(
                        (p.x as f64 + dx * scale).round() as i32,
                        (p.y as f64 + dy * scale).round() as i32,
                    ),
                )?;
            }
        }
        "drag-end" => {
            state().drag = None;
        }
        _ => {
            let payload = playback_command(&action, &value)?;
            if let Some(main) = app.get_webview_window("main") {
                main.emit("mini-player:command", payload)
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    if matches!(action.as_str(), "lock" | "compact") {
        send_state(&app)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn payload() -> Value {
        json!({"title":"Track", "artist":"Artist", "cover":"https://example.com/a", "currentTime":0, "duration":200, "volume":0.5, "repeat":"off", "colors":{"background":"#123456", "text":"#ffffff", "muted":"#abcdef88", "accent":"#aabbcc", "border":"#000000"}})
    }
    #[test]
    fn rejects_invalid_state() {
        for (key, bad) in [
            ("duration", json!(86401)),
            ("currentTime", json!(-1)),
            ("volume", json!(1.1)),
            ("repeat", json!("once")),
            ("colors", Value::Null),
        ] {
            let mut p = payload();
            p[key] = bad;
            assert!(validate(p).is_err());
        }
        for p in [Value::Null, json!([])] {
            assert!(validate(p).is_err());
        }
    }
    #[test]
    fn sanitizes_and_drops_native_fields() {
        let mut p = payload();
        p["title"] = json!("\u{0000}Track\n");
        p["artist"] = json!("я".repeat(300));
        p["compact"] = json!(true);
        p["locked"] = json!(true);
        p["isPlaying"] = json!(1);
        let p = validate(p).unwrap();
        assert_eq!(p["title"], "Track");
        assert_eq!(p["artist"].as_str().unwrap().chars().count(), 240);
        assert!(p.get("compact").is_none());
        assert!(p.get("locked").is_none());
        assert_eq!(p["isPlaying"], false);
        assert_eq!(p["colors"]["onAccent"], "#171027");
    }
    #[test]
    fn cover_and_colors_are_bounded() {
        for s in [
            "javascript:alert(1)",
            "file:///secret",
            "data:text/html;base64,AA==",
            "https://example.com/\n",
        ] {
            assert_eq!(cover(&json!(s)), "");
        }
        assert_eq!(
            cover(&json!("data:image/png;base64,AA==")),
            "data:image/png;base64,AA=="
        );
        assert_eq!(
            cover(&json!(format!("https://example.com/{}", "a".repeat(2048)))),
            ""
        );
        for c in ["red", "#fff", "#12345g", "#123456;"] {
            let mut p = payload();
            p["colors"]["accent"] = json!(c);
            assert!(validate(p).is_err());
        }
    }
    #[test]
    fn validates_forwarded_commands() {
        for a in ["toggle", "next", "previous", "like", "dislike"] {
            assert_eq!(
                playback_command(a, &Value::Null).unwrap(),
                json!({"action":a})
            );
        }
        for (a, v) in [
            ("seek", json!(86401)),
            ("seek", json!(-1)),
            ("volume", json!(1.1)),
            ("volume", json!("0.5")),
            ("close", Value::Null),
        ] {
            assert!(playback_command(a, &v).is_err());
        }
        assert!(playback_command("seek", &json!(86400)).is_ok());
        assert!(playback_command("volume", &json!(0)).is_ok());
    }
}
