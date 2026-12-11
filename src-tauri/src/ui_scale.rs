//! UI scale: the window's own page zoom (sharp text, and each monitor's system scaling still applies on top), kept in the
//! app's config folder and applied to every web view as its page loads, so the window never paints at the wrong size first.

use std::path::PathBuf;

use tauri::{AppHandle, Manager, Runtime, Webview};

const FILE: &str = "ui-scale.json";
pub const MIN: f64 = 0.5;
pub const MAX: f64 = 2.0;

fn clamp(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(MIN, MAX)
    } else {
        1.0
    }
}

fn file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(FILE))
}

pub fn saved<R: Runtime>(app: &AppHandle<R>) -> f64 {
    file(app)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get("scale").and_then(|scale| scale.as_f64()))
        .map(clamp)
        .unwrap_or(1.0)
}

/// Called from the builder's `on_page_load`: a reload or a second window gets the saved scale too.
pub fn apply<R: Runtime>(webview: &Webview<R>) {
    let scale = saved(webview.app_handle());
    if (scale - 1.0).abs() > f64::EPSILON {
        let _ = webview.set_zoom(scale);
    }
}

#[tauri::command]
pub fn ui_scale_get<R: Runtime>(app: AppHandle<R>) -> f64 {
    saved(&app)
}

#[tauri::command]
pub fn ui_scale_set<R: Runtime>(app: AppHandle<R>, scale: f64) -> Result<f64, String> {
    let scale = clamp(scale);
    if let Some(path) = file(&app) {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, format!("{{\"scale\":{scale}}}")).map_err(|e| e.to_string())?;
    }
    if let Some(window) = app.get_webview_window("main") {
        window.set_zoom(scale).map_err(|e| e.to_string())?;
    }
    Ok(scale)
}
