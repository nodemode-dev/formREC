//! The main window's titlebar (CONTRACTS.md C4). Linux and Windows: no system decorations; the page draws its own
//! titlebar with the menu bar, the title and the window buttons (web/src/titlebar.ts). Linux only: the setting "Use the
//! desktop's titlebar", kept in the app's config folder and read when the window is built, so the first frame already
//! has the right frame; with it on, the window has the desktop's decorations and the page's titlebar row is the menu
//! row under them. macOS: the system's own titlebar with the traffic lights and the global menu bar; the page is told
//! so before its first script runs.

use std::path::PathBuf;

use tauri::{AppHandle, Manager, Runtime};

const FILE: &str = "titlebar.json";

fn file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(FILE))
}

/// Whether the person chose the desktop's titlebar. Only Linux offers the choice.
pub fn desktop<R: Runtime>(app: &AppHandle<R>) -> bool {
    if !cfg!(target_os = "linux") {
        return false;
    }
    file(app)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get("desktop").and_then(|on| on.as_bool()))
        .unwrap_or(false)
}

/// What the page draws: "mac" (global menu bar, no menus in the window), "desktop" (the desktop's frame, the menu bar as
/// its own row) or "own" (the page's titlebar with the window buttons).
pub fn kind<R: Runtime>(app: &AppHandle<R>) -> &'static str {
    if cfg!(target_os = "macos") {
        "mac"
    } else if desktop(app) {
        "desktop"
    } else {
        "own"
    }
}

/// Whether the main window is built with the system's decorations.
pub fn decorated<R: Runtime>(app: &AppHandle<R>) -> bool {
    kind(app) != "own"
}

/// Runs before the page's own scripts (web/src/prepaint.ts reads it before the first paint).
pub fn script<R: Runtime>(app: &AppHandle<R>) -> String {
    format!(
        "Object.defineProperty(window, '__FORMREC_TITLEBAR__', {{ value: '{}', writable: false }});",
        kind(app)
    )
}

#[tauri::command]
pub fn titlebar_get<R: Runtime>(app: AppHandle<R>) -> serde_json::Value {
    serde_json::json!({ "kind": kind(&app), "choice": cfg!(target_os = "linux"), "desktop": desktop(&app) })
}

/// Linux: keeps the choice and applies it to the open window at once; the page moves its own row to match.
#[tauri::command]
pub fn titlebar_set<R: Runtime>(app: AppHandle<R>, desktop: bool) -> Result<serde_json::Value, String> {
    if !cfg!(target_os = "linux") {
        return Err("Only the Linux app can use the desktop's titlebar.".into());
    }
    if let Some(path) = file(&app) {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, format!("{{\"desktop\":{desktop}}}")).map_err(|e| e.to_string())?;
    }
    if let Some(window) = app.get_webview_window("main") {
        window.set_decorations(desktop).map_err(|e| e.to_string())?;
    }
    Ok(titlebar_get(app))
}
