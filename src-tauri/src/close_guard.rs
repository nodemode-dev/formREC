//! Closing the main window (its close button, Alt F4, the window manager, the taskbar) or quitting the app (the tray,
//! the macOS menu) asks the page first, so a take that is recording or not saved yet is never dropped unasked. After
//! FormWav's guard. The page arms it once it can ask (`close_guard` "ready"); a request is then held and the page hears
//! `formrec:close-requested`, asks, and answers "close" or "stay". A page that never armed the guard closes at once, and
//! a second request more than ASK_LIMIT after an unanswered one closes too, so a stuck page can never trap the window.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, Runtime, Window, WindowEvent};

const ASK_LIMIT: Duration = Duration::from_secs(8);
const ASK: &str = "window.dispatchEvent(new CustomEvent('formrec:close-requested'))";

#[derive(Default)]
struct Inner {
    armed: bool,
    allowed: bool,
    quit: bool,
    asked: Option<Instant>,
}

#[derive(Default)]
pub struct CloseGuard(Mutex<Inner>);

/// The page's side: "ready" arms the guard, "ask" brings the window forward for the question, "close" closes the window
/// (or quits, when that was asked) now, "stay" keeps it, "off" disarms the guard.
#[tauri::command]
pub fn close_guard<R: Runtime>(window: tauri::WebviewWindow<R>, action: String) -> Result<(), String> {
    let app = window.app_handle();
    let guard = window.state::<CloseGuard>();
    let mut inner = guard.0.lock().unwrap();
    match action.as_str() {
        "ready" => inner.armed = true,
        "off" => inner.armed = false,
        "ask" => {
            drop(inner);
            crate::focus_main(app);
        }
        "close" => {
            inner.allowed = true;
            inner.asked = None;
            let quit = inner.quit;
            drop(inner);
            if quit {
                app.exit(0);
            } else {
                crate::desktop::close_windows(app);
                window.close().map_err(|e| e.to_string())?;
            }
        }
        "stay" => {
            inner.asked = None;
            inner.quit = false;
        }
        _ => return Err(format!("close_guard: no action {action}")),
    }
    Ok(())
}

/// True when the page was asked and decides; false when the window may go now.
fn held<R: Runtime>(app: &AppHandle<R>, quit: bool) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    let guard = app.state::<CloseGuard>();
    let mut inner = guard.0.lock().unwrap();
    if inner.allowed || !inner.armed || inner.asked.is_some_and(|at| at.elapsed() > ASK_LIMIT) {
        return false;
    }
    inner.quit |= quit;
    let first = inner.asked.is_none();
    if first {
        inner.asked = Some(Instant::now());
    }
    drop(inner);
    if first {
        let _ = window.eval(ASK);
    }
    true
}

/// Called for every window event: holds the main window's close while the page decides.
pub fn on_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    if window.label() == "main" && held(window.app_handle(), false) {
        api.prevent_close();
    }
}

/// Quit FormREC, from the tray or the macOS application menu.
pub fn quit<R: Runtime>(app: &AppHandle<R>) {
    if !held(app, true) {
        app.exit(0);
    }
}
