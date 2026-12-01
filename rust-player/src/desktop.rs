//! Native desktop integration. The parent installs the global-shortcut plugin before setup.
//! Tray Quit requests a renderer flush; only the parent's `desktop_exit` command exits afterward.

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    error::Error,
    str::FromStr,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const ACTIONS: &[&str] = &[
    "volumeUp",
    "volumeDown",
    "next",
    "previous",
    "repeat",
    "stop",
    "like",
    "seekForward",
    "seekBack",
];

struct ShortcutSettings {
    bindings: Value,
    suspended: bool,
    generation: Arc<AtomicU64>,
}

type ShortcutManager = Mutex<ShortcutSettings>;

pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn Error>> {
    app.manage(ShortcutManager::new(ShortcutSettings {
        bindings: json!({}),
        suspended: false,
        generation: Arc::new(AtomicU64::new(0)),
    }));

    // A failed tray must never leave the user with an invisible, unreachable window.
    if let Err(error) = setup_tray(app) {
        eprintln!("Desktop tray unavailable; closing the window will exit normally: {error}");
        return Ok(());
    }
    if let Some(window) = app.get_webview_window("main") {
        let main = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::Focused(focused) = event {
                // Native focus events also cover opening via mini-player or taskbar.
                let _ = main.emit("window:activity", json!({
                    "visible": main.is_visible().unwrap_or(true) && !main.is_minimized().unwrap_or(false),
                    "focused": focused,
                }));
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                match main.hide() {
                    Ok(()) => {
                        let _ = main.emit(
                            "window:activity",
                            json!({"visible": false, "focused": false}),
                        );
                        api.prevent_close();
                    }
                    Err(error) => eprintln!("Could not hide main window: {error}"),
                }
            }
        });
    }
    Ok(())
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "desktop-open", "Open", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "desktop-quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    TrayIconBuilder::with_id("wavely-desktop")
        .icon(tray_image())
        .tooltip("Wavely")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "desktop-open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let result = window
                        .show()
                        .and_then(|_| window.unminimize())
                        .and_then(|_| window.set_focus());
                    if let Err(error) = result {
                        eprintln!("Could not open main window: {error}");
                    } else {
                        let _ = window
                            .emit("window:activity", json!({"visible": true, "focused": true}));
                    }
                }
            }
            "desktop-quit" => {
                if let Some(window) = app.get_webview_window("main") {
                    // Do not exit on emit failure: unsaved renderer data must not be lost.
                    if let Err(error) = window.emit("desktop:quit-requested", ()) {
                        eprintln!("Could not request renderer save before quitting: {error}");
                    }
                } else {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn tray_image() -> Image<'static> {
    const SIZE: u32 = 32;
    let mut rgba = vec![0; (SIZE * SIZE * 4) as usize];
    for y in 0..SIZE {
        for x in 0..SIZE {
            let dx = x as i32 - 16;
            let dy = y as i32 - 16;
            if dx * dx + dy * dy <= 225 {
                let wave = (7..=24).contains(&x)
                    && x % 4 < 2
                    && dy.abs() <= [5, 10, 7, 12, 5][((x - 7) / 4) as usize];
                let offset = ((y * SIZE + x) * 4) as usize;
                rgba[offset..offset + 4].copy_from_slice(if wave {
                    &[240, 244, 255, 255]
                } else {
                    &[100, 80, 205, 255]
                });
            }
        }
    }
    Image::new_owned(rgba, SIZE, SIZE)
}

/// Replaces the full binding map; missing/empty actions are unbound.
pub fn configure(app: AppHandle, bindings: Value) -> Result<Value, String> {
    if !bindings.is_object() {
        return Err("Shortcut bindings must be an object".into());
    }
    let state = app
        .try_state::<ShortcutManager>()
        .ok_or("Desktop shortcut state is not initialized")?;
    let mut settings = state.lock().map_err(|error| error.to_string())?;
    settings.bindings = bindings;
    register_bindings(&app, &settings)
}

pub fn suspend(app: AppHandle, suspended: bool) -> Result<Value, String> {
    let state = app
        .try_state::<ShortcutManager>()
        .ok_or("Desktop shortcut state is not initialized")?;
    let mut settings = state.lock().map_err(|error| error.to_string())?;
    settings.suspended = suspended;
    register_bindings(&app, &settings)
}

fn disabled(value: &Value) -> bool {
    value.is_null() || value == "" || value == &Value::Bool(false)
}

// Validate before registration so every action involved in a duplicate fails, not just the last.
fn binding_plan(bindings: &Value, suspended: bool) -> (Vec<(String, Shortcut)>, Vec<String>) {
    let mut candidates = Vec::new();
    let mut failed = Vec::new();
    let mut counts = HashMap::new();
    if let Some(bindings) = bindings.as_object() {
        for (action, value) in bindings {
            if !ACTIONS.contains(&action.as_str()) {
                failed.push(action.clone());
                continue;
            }
            if disabled(value) {
                continue;
            }
            if suspended {
                failed.push(action.clone());
                continue;
            }
            match value.as_str().and_then(normalize_shortcut) {
                Some(shortcut) => {
                    *counts.entry(shortcut.id()).or_insert(0) += 1;
                    candidates.push((action.clone(), shortcut));
                }
                None => failed.push(action.clone()),
            }
        }
    }
    candidates.retain(|(action, shortcut)| {
        if counts[&shortcut.id()] > 1 {
            failed.push(action.clone());
            false
        } else {
            true
        }
    });
    failed.sort();
    (candidates, failed)
}

fn register_bindings(app: &AppHandle, settings: &ShortcutSettings) -> Result<Value, String> {
    let revision = settings.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let plugin = app
        .try_state::<tauri_plugin_global_shortcut::GlobalShortcut<tauri::Wry>>()
        .ok_or("Global shortcut plugin is not installed")?;
    plugin.unregister_all().map_err(|error| error.to_string())?;
    let (candidates, mut failed) = binding_plan(&settings.bindings, settings.suspended);
    for (action, shortcut) in candidates {
        let generation = settings.generation.clone();
        let emitted_action = action.clone();
        if app
            .global_shortcut()
            .on_shortcut(shortcut, move |app, _, event| {
                if event.state != ShortcutState::Pressed
                    || generation.load(Ordering::SeqCst) != revision
                {
                    return;
                }
                if let Some(window) = app.get_webview_window("main") {
                    let background = !window.is_visible().unwrap_or(false)
                        || !window.is_focused().unwrap_or(false);
                    if let Err(error) = window.emit(
                        "shortcuts:triggered",
                        json!({
                            "action": emitted_action,
                            "background": background,
                        }),
                    ) {
                        eprintln!("Could not deliver shortcut: {error}");
                    }
                }
            })
            .is_err()
        {
            failed.push(action);
        }
    }
    failed.sort();
    Ok(json!({ "ok": failed.is_empty(), "failed": failed }))
}

fn normalize_shortcut(value: &str) -> Option<Shortcut> {
    if value.len() > 100 || value.trim().is_empty() {
        return None;
    }
    let mut tokens: Vec<_> = value.split('+').map(str::trim).collect();
    if tokens.iter().any(|token| token.is_empty()) {
        return None;
    }
    let key = tokens.pop()?.to_ascii_lowercase();
    let mut modifiers = Vec::new();
    for token in tokens {
        let modifier = match token.to_ascii_lowercase().as_str() {
            "ctrl" | "control" | "cmd" | "command" | "cmdorctrl" | "commandorcontrol" => {
                "CommandOrControl"
            }
            "alt" | "option" => "Alt",
            "shift" => "Shift",
            "super" | "meta" => "Super",
            _ => return None,
        };
        if modifiers.contains(&modifier) {
            return None;
        }
        modifiers.push(modifier);
    }
    let key = match key.as_str() {
        "arrowup" | "up" => "ArrowUp".into(),
        "arrowdown" | "down" => "ArrowDown".into(),
        "arrowleft" | "left" => "ArrowLeft".into(),
        "arrowright" | "right" => "ArrowRight".into(),
        "space" | "spacebar" => "Space".into(),
        "esc" | "escape" => "Escape".into(),
        "enter" | "tab" | "backspace" | "delete" | "home" | "end" | "pageup" | "pagedown"
        | "mediaplaypause" | "mediastop" => key,
        "plus" => "Equal".into(),
        "medianexttrack" => "MediaTrackNext".into(),
        "mediaprevioustrack" => "MediaTrackPrevious".into(),
        _ if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() => key,
        _ if key
            .strip_prefix('f')
            .and_then(|n| n.parse::<u8>().ok())
            .is_some_and(|n| (1..=24).contains(&n)) =>
        {
            key
        }
        _ => return None,
    };
    let mut normalized = modifiers.join("+");
    if !normalized.is_empty() {
        normalized.push('+');
    }
    normalized.push_str(&key);
    Shortcut::from_str(&normalized).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aliases_and_modifier_order_share_an_identity() {
        for (left, right) in [
            ("Ctrl+Up", "CommandOrControl+ArrowUp"),
            ("Control+Shift+P", "shift+cmdorctrl+p"),
            ("Meta+Esc", "Super+Escape"),
            ("Option+Spacebar", "Alt+Space"),
            ("Command+Left", "Ctrl+ArrowLeft"),
        ] {
            assert_eq!(
                normalize_shortcut(left).unwrap().id(),
                normalize_shortcut(right).unwrap().id()
            );
        }
        for key in [
            "Up",
            "F24",
            "7",
            "MediaPlayPause",
            "MediaNextTrack",
            "MediaPreviousTrack",
            "Plus",
        ] {
            assert!(normalize_shortcut(key).is_some(), "{key}");
        }
    }

    #[test]
    fn malformed_accelerators_are_rejected() {
        for value in [
            "",
            " ",
            "Ctrl++Up",
            "Ctrl+",
            "Ctrl+Unknown",
            "Ctrl+Control+R",
            "Shift",
            "Ctrl+Alt",
            "F25",
            "Hyper+R",
        ] {
            assert!(normalize_shortcut(value).is_none(), "{value}");
        }
        assert!(normalize_shortcut(&"a".repeat(101)).is_none());
    }

    #[test]
    fn duplicate_and_invalid_actions_all_fail() {
        let (valid, failed) = binding_plan(
            &json!({
                "next": "Ctrl+Right", "previous": "control+ArrowRight",
                "stop": "Ctrl+Space", "like": 42, "unknown": "Alt+R",
                "repeat": "", "seekBack": null, "volumeDown": false,
            }),
            false,
        );
        assert_eq!(valid.len(), 1);
        assert_eq!(valid[0].0, "stop");
        assert_eq!(failed, ["like", "next", "previous", "unknown"]);
    }

    #[test]
    fn suspension_reports_every_current_binding_and_retains_configuration() {
        let bindings = json!({"next": "Ctrl+Right", "stop": "bad", "like": ""});
        let (valid, failed) = binding_plan(&bindings, true);
        assert!(valid.is_empty());
        assert_eq!(failed, ["next", "stop"]);
        let (valid, failed) = binding_plan(&bindings, false);
        assert_eq!(valid.len(), 1);
        assert_eq!(failed, ["stop"]);
        assert!(binding_plan(&json!({}), false).1.is_empty());
    }

    #[test]
    fn generated_icon_has_rgba_pixels() {
        let image = tray_image();
        assert_eq!(image.rgba().len(), 32 * 32 * 4);
        assert_eq!(image.rgba()[3], 0);
        assert_eq!(image.rgba()[(16 * 32 + 16) * 4 + 3], 255);
    }
}
