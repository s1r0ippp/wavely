//! Shortcut OSD. The parent supplies the assets, preload bridge and ready command.
//! Public calls validate/queue work; native-operation failures are logged on the UI thread.

use serde_json::{json, Map, Value};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

const LABEL: &str = "shortcut-osd";
const ACTIONS: &[&str] = &[
    "volumeUp",
    "volumeDown",
    "next",
    "previous",
    "repeat",
    "stop",
];
const POSITIONS: &[&str] = &[
    "top-left",
    "top-right",
    "bottom-left",
    "bottom-right",
    "off",
];
const COLORS: &[&str] = &["background", "text", "muted", "accent", "border"];

#[derive(Default)]
struct State {
    pending: Option<Value>,
    ready: bool,
    generation: u64,
    incarnation: u64,
}

// Serialize native operations on worker threads, never on the WebView2 UI thread.
static OPERATIONS: Mutex<()> = Mutex::new(());

static STATE: Mutex<State> = Mutex::new(State {
    pending: None,
    ready: false,
    generation: 0,
    incarnation: 0,
});

fn state() -> std::sync::MutexGuard<'static, State> {
    STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_default()
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(240)
        .collect()
}

fn cover(value: &Value) -> String {
    let Some(value) = value.as_str() else {
        return String::new();
    };
    if value.len() > 2048 || value.chars().any(char::is_control) {
        return String::new();
    }
    match tauri::Url::parse(value) {
        Ok(url) if url.scheme() == "https" && url.host_str().is_some() => url.to_string(),
        _ => String::new(),
    }
}

fn validate_payload(value: Value) -> Result<Value, String> {
    let invalid = || "Invalid OSD payload".to_string();
    let object = value.as_object().ok_or_else(invalid)?;
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let position = object
        .get("position")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let volume = object
        .get("volume")
        .and_then(Value::as_f64)
        .ok_or_else(invalid)?;
    let repeat = object
        .get("repeat")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    if !ACTIONS.contains(&action)
        || !POSITIONS.contains(&position)
        || !volume.is_finite()
        || !(0.0..=100.0).contains(&volume)
        || !["off", "one", "all"].contains(&repeat)
    {
        return Err(invalid());
    }
    let mut colors = Map::new();
    for key in COLORS {
        let color = value["colors"][key].as_str().ok_or_else(invalid)?;
        let bytes = color.as_bytes();
        if !matches!(bytes.len(), 7 | 9)
            || bytes[0] != b'#'
            || !bytes[1..].iter().all(u8::is_ascii_hexdigit)
        {
            return Err(invalid());
        }
        colors.insert((*key).to_string(), Value::String(color.to_string()));
    }
    Ok(json!({
        "action": action, "position": position,
        "title": text(&value["title"]), "artist": text(&value["artist"]),
        "cover": cover(&value["cover"]), "isPlaying": value["isPlaying"] == true,
        "volume": value["volume"], "repeat": repeat, "colors": colors,
        "preview": value["preview"] == true,
    }))
}

fn geometry(
    origin: PhysicalPosition<i32>,
    area: PhysicalSize<u32>,
    scale: f64,
    compact: bool,
    corner: &str,
) -> (PhysicalSize<u32>, PhysicalPosition<i32>) {
    let logical = if compact {
        (220.0, 48.0)
    } else {
        (360.0, 132.0)
    };
    let size = LogicalSize::new(logical.0, logical.1).to_physical::<u32>(scale);
    let margin = (20.0 * scale).round() as i64;
    let offset = |available: u32, length: u32, near: bool| {
        let remaining = (i64::from(available) - i64::from(length)).max(0);
        if near {
            margin.min(remaining)
        } else {
            (remaining - margin).max(0)
        }
    };
    let coordinate = |base: i32, delta: i64| {
        (i64::from(base) + delta).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
    };
    let position = PhysicalPosition::new(
        coordinate(
            origin.x,
            offset(area.width, size.width, corner.ends_with("left")),
        ),
        coordinate(
            origin.y,
            offset(area.height, size.height, corner.starts_with("top")),
        ),
    );
    (size, position)
}

fn hide(app: &AppHandle) -> Result<(), String> {
    {
        let mut state = state();
        state.pending = None;
        state.generation = state.generation.wrapping_add(1);
    }
    if let Some(window) = app.get_webview_window(LABEL) {
        let result = window.hide().map_err(|error| error.to_string());
        let _ = window.emit("osd:hide", ());
        result?;
    }
    Ok(())
}

fn suppressed(app: &AppHandle) -> Result<bool, String> {
    let Some(main) = app.get_webview_window("main") else {
        return Ok(true);
    };
    Ok(main.is_focused().map_err(|e| e.to_string())?
        && main.is_visible().map_err(|e| e.to_string())?
        && !main.is_minimized().map_err(|e| e.to_string())?)
}

fn ensure_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return Ok(window);
    }
    let incarnation = {
        let mut state = state();
        state.ready = false;
        state.incarnation = state.incarnation.wrapping_add(1);
        state.incarnation
    };
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("osd/index.html".into()))
        .inner_size(360.0, 132.0)
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .focusable(false)
        .focused(false)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .shadow(false)
        .build()
        .map_err(|error| error.to_string())?;
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let mut state = state();
            if state.incarnation == incarnation {
                state.ready = false;
                state.pending = None;
                state.generation = state.generation.wrapping_add(1);
            }
        }
    });
    if let Err(error) = window.set_ignore_cursor_events(true) {
        let _ = window.destroy();
        return Err(error.to_string());
    }
    Ok(window)
}

fn deliver(app: &AppHandle) -> Result<(), String> {
    let (payload, generation) = {
        let state = state();
        if !state.ready {
            return Ok(());
        }
        let Some(payload) = state.pending.clone() else {
            return Ok(());
        };
        (payload, state.generation)
    };
    if payload["preview"] != true && suppressed(app)? {
        return hide(app);
    }
    let window = app
        .get_webview_window(LABEL)
        .ok_or("OSD window is missing")?;
    window
        .emit("osd:payload", payload)
        .map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;

    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(2));
        let _operation = OPERATIONS.lock().unwrap_or_else(|e| e.into_inner());
        let current = { state().generation == generation };
        if current {
            report(&app, hide(&app));
        }
    });
    Ok(())
}

fn show_on_ui(app: &AppHandle, payload: Value) -> Result<(), String> {
    if payload["position"] == "off" || (payload["preview"] != true && suppressed(app)?) {
        return hide(app);
    }
    let main = app
        .get_webview_window("main")
        .ok_or("Main window is missing")?;
    let monitor = main
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("Main window has no monitor")?;
    let area = monitor.work_area();
    let compact = matches!(
        payload["action"].as_str(),
        Some("volumeUp" | "volumeDown" | "repeat")
    );
    let (size, position) = geometry(
        area.position,
        area.size,
        monitor.scale_factor(),
        compact,
        payload["position"].as_str().unwrap_or_default(),
    );
    {
        let mut state = state();
        state.generation = state.generation.wrapping_add(1);
        state.pending = Some(payload);
    }
    let window = ensure_window(app)?;
    window.set_size(size).map_err(|e| e.to_string())?;
    window.set_position(position).map_err(|e| e.to_string())?;
    deliver(app)
}

fn report(app: &AppHandle, result: Result<(), String>) {
    if let Err(error) = result {
        eprintln!("Shortcut OSD failed: {error}");
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.emit("osd:error", error);
        }
        let _ = hide(app);
    }
}

pub fn warm(app: &AppHandle) -> Result<(), String> {
    let _operation = OPERATIONS.lock().map_err(|e| e.to_string())?;
    ensure_window(app).map(|_| ())
}

/// Must be called from a worker: building a WebView2 window on the UI thread can deadlock.
pub fn show(app: &AppHandle, payload: Value) -> Result<(), String> {
    let payload = validate_payload(payload)?;
    let _operation = OPERATIONS.lock().map_err(|e| e.to_string())?;
    show_on_ui(app, payload)?;
    let awaiting_ready = {
        let state = state();
        (!state.ready && state.pending.is_some()).then_some(state.incarnation)
    };
    if let Some(incarnation) = awaiting_ready {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(8));
            let timed_out = {
                let state = state();
                state.incarnation == incarnation && !state.ready && state.pending.is_some()
            };
            if timed_out {
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.emit(
                        "osd:error",
                        "Окно OSD создано, но интерфейс не подтвердил готовность за 8 секунд",
                    );
                }
            }
        });
    }
    Ok(())
}

/// Call only after the OSD bridge has installed its event listeners.
pub fn ready(app: AppHandle) -> Result<(), String> {
    let _operation = OPERATIONS.lock().map_err(|e| e.to_string())?;
    if app.get_webview_window(LABEL).is_none() {
        return Err("OSD window is missing during initialization".into());
    }
    state().ready = true;
    deliver(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload() -> Value {
        json!({
            "action": "next", "position": "bottom-right", "volume": 50,
            "repeat": "off", "title": " Track ", "artist": "Artist",
            "cover": "https://example.com/cover.jpg", "isPlaying": true,
            "colors": {"background": "#11223344", "text": "#aAbBcC", "muted": "#123456",
                "accent": "#abcdef", "border": "#000000"}
        })
    }

    #[test]
    fn accepts_only_renderer_actions() {
        for action in ACTIONS {
            let mut value = payload();
            value["action"] = json!(action);
            assert!(validate_payload(value).is_ok());
        }
        for action in ["like", "seekForward", "seekBack", "", "NEXT"] {
            let mut value = payload();
            value["action"] = json!(action);
            assert!(validate_payload(value).is_err());
        }
    }

    #[test]
    fn rejects_invalid_fields_and_colors() {
        for (field, bad) in [
            ("volume", json!(-1)),
            ("volume", json!(101)),
            ("volume", json!("50")),
            ("repeat", json!("once")),
            ("position", json!("center")),
            ("colors", Value::Null),
        ] {
            let mut value = payload();
            value[field] = bad;
            assert!(validate_payload(value).is_err());
        }
        for color in ["#fff", "#1234567", "#12345g", "red", "#123456;", " #123456"] {
            let mut value = payload();
            value["colors"]["accent"] = json!(color);
            assert!(validate_payload(value).is_err());
        }
        assert!(validate_payload(Value::Null).is_err());
        assert!(validate_payload(json!([])).is_err());
        for volume in [0, 100] {
            let mut value = payload();
            value["volume"] = json!(volume);
            assert!(validate_payload(value).is_ok());
        }
        for repeat in ["off", "one", "all"] {
            let mut value = payload();
            value["repeat"] = json!(repeat);
            assert!(validate_payload(value).is_ok());
        }
    }

    #[test]
    fn sanitizes_text_and_drops_untrusted_fields() {
        let mut value = payload();
        value["title"] = json!(" \u{0000}Track\n\u{007f}\u{0085} ");
        value["artist"] = json!("я".repeat(300));
        value["isPlaying"] = json!(1);
        value["extra"] = json!("ignored");
        let clean = validate_payload(value).unwrap();
        assert_eq!(clean["title"], "Track");
        assert_eq!(clean["artist"].as_str().unwrap().chars().count(), 240);
        assert_eq!(clean["isPlaying"], false);
        assert!(clean.get("extra").is_none());
        assert_eq!(text(&Value::Null), "");
    }

    #[test]
    fn cover_is_https_only_and_bounded() {
        for url in [
            "http://example.com/a",
            "data:image/png;base64,AA==",
            "file:///a",
            "javascript:alert(1)",
            "https://",
            "https://example.com/\n",
        ] {
            assert_eq!(cover(&json!(url)), "");
        }
        assert_eq!(
            cover(&json!(format!("https://example.com/{}", "a".repeat(2048)))),
            ""
        );
        assert_eq!(cover(&payload()["cover"]), "https://example.com/cover.jpg");
    }

    #[test]
    fn positions_all_corners_in_physical_work_area() {
        let origin = PhysicalPosition::new(-1920, 40);
        let area = PhysicalSize::new(1920, 1040);
        for (corner, x, y) in [
            ("top-left", -1900, 60),
            ("top-right", -380, 60),
            ("bottom-left", -1900, 928),
            ("bottom-right", -380, 928),
        ] {
            let (size, position) = geometry(origin, area, 1.0, false, corner);
            assert_eq!(size, PhysicalSize::new(360, 132));
            assert_eq!(position, PhysicalPosition::new(x, y));
        }
    }

    #[test]
    fn scales_size_and_margin_for_monitor_dpi() {
        let (size, position) = geometry(
            PhysicalPosition::new(1920, -200),
            PhysicalSize::new(2560, 1400),
            1.5,
            true,
            "bottom-right",
        );
        assert_eq!(size, PhysicalSize::new(330, 72));
        assert_eq!(position, PhysicalPosition::new(4120, 1098));
        let (_, position) = geometry(
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(100, 40),
            1.0,
            false,
            "bottom-right",
        );
        assert_eq!(position, PhysicalPosition::new(0, 0));
    }
}
