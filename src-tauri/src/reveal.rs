//! The family's concealed-until-ready reveal (formcut, form.md). The splash stays up until the main window has drawn
//! its first real content and at least SPLASH_MIN has passed since launch; then its bar completes and the window
//! appears whole, in one step. Until then the main window exists but cannot be seen: on macOS it is on screen at
//! alpha 0 and lets clicks through, since a hidden window's web view stops its animation frames and the page renders
//! through them; elsewhere it is created visible behind the splash. The main window carries the page's ground for the system theme,
//! so no frame of the wrong colour shows.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::{Manager, Runtime, WebviewWindow};

pub const SPLASH_MIN: Duration = Duration::from_millis(2600);
/// web/app.css --bg-primary, the shell's ground, in its dark and light (prefers-color-scheme: light) forms. On Windows
/// and Linux the main window is on screen before the page paints, so its ground follows the system theme as the page does.
const GROUND_DARK: tauri::window::Color = tauri::window::Color(17, 17, 17, 255);
const GROUND_LIGHT: tauri::window::Color = tauri::window::Color(245, 245, 247, 255);

pub fn background<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::window::Color {
    let theme = app
        .get_webview_window("splash")
        .and_then(|w| w.theme().ok())
        .unwrap_or(tauri::Theme::Dark);
    match theme {
        tauri::Theme::Light => GROUND_LIGHT,
        _ => GROUND_DARK,
    }
}
const BAR_FINISH: Duration = Duration::from_millis(220);
const FALLBACK: Duration = Duration::from_secs(20);

/// Sent by the start-up script the shell adds to the main window: the page has loaded and drawn twice, so the static
/// family shell in web/index.html is on screen. Remote pages reach the command through capabilities/main.json.
pub const READY_SCRIPT: &str = r#"(function () {
  if (window.top !== window) return;
  var send = function () {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        var ipc = window.__TAURI_INTERNALS__;
        if (ipc && ipc.invoke) ipc.invoke('app_ready').catch(function () {});
      });
    });
  };
  if (document.readyState === 'complete') send();
  else window.addEventListener('load', send, { once: true });
})();"#;

static LAUNCH: OnceLock<Instant> = OnceLock::new();
static REVEALED: AtomicBool = AtomicBool::new(false);

pub fn mark_launch() {
    let _ = LAUNCH.set(Instant::now());
}

pub const BUILD_VISIBLE: bool = !cfg!(target_os = "macos");

pub fn conceal<R: Runtime>(window: &WebviewWindow<R>) {
    if !BUILD_VISIBLE {
        set_seen(window, false);
        let _ = window.show();
    }
    let handle = window.app_handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(FALLBACK);
        show_main(&handle);
    });
}

#[tauri::command(async)]
pub fn app_ready<R: Runtime>(app: tauri::AppHandle<R>) {
    show_main(&app);
}

pub fn close_splash<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

fn show_main<R: Runtime>(app: &tauri::AppHandle<R>) {
    if REVEALED.swap(true, Ordering::SeqCst) {
        return;
    }
    let started = *LAUNCH.get_or_init(Instant::now);
    if let Some(wait) = SPLASH_MIN.checked_sub(started.elapsed()) {
        std::thread::sleep(wait);
    }
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.eval("window.formrecSplashDone && window.formrecSplashDone()");
        std::thread::sleep(BAR_FINISH);
    }
    if let Some(main) = app.get_webview_window("main") {
        set_seen(&main, true);
        let _ = main.show();
        let _ = main.set_focus();
    }
    close_splash(app);
}

#[cfg(target_os = "macos")]
fn set_seen<R: Runtime>(window: &WebviewWindow<R>, seen: bool) {
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    let address = ns_window as usize;
    let _ = window.run_on_main_thread(move || unsafe {
        if let Some(window) = (address as *const objc2_app_kit::NSWindow).as_ref() {
            window.setAlphaValue(if seen { 1.0 } else { 0.0 });
            window.setIgnoresMouseEvents(!seen);
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn set_seen<R: Runtime>(_window: &WebviewWindow<R>, _seen: bool) {}

/// The splash card's corners: on macOS the window and web view would paint a square behind the page's rounded card,
/// so the window is made non-opaque with a clear ground and its content layer is masked to the card's radius.
#[cfg(target_os = "macos")]
pub fn round_splash<R: Runtime>(app: &tauri::AppHandle<R>) {
    const RADIUS: f64 = 16.0;
    let Some(splash) = app.get_webview_window("splash") else {
        return;
    };
    let Ok(ns_window) = splash.ns_window() else {
        return;
    };
    let address = ns_window as usize;
    let _ = splash.run_on_main_thread(move || unsafe {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        let Some(window) = (address as *const objc2_app_kit::NSWindow).as_ref() else {
            return;
        };
        window.setOpaque(false);
        window.setBackgroundColor(Some(&objc2_app_kit::NSColor::clearColor()));
        let Some(content) = window.contentView() else {
            return;
        };
        content.setWantsLayer(true);
        let layer: *mut AnyObject = msg_send![&*content, layer];
        if let Some(layer) = layer.as_ref() {
            let _: () = msg_send![layer, setCornerRadius: RADIUS];
            let _: () = msg_send![layer, setMasksToBounds: true];
        }
        window.invalidateShadow();
    });
    let _ = splash.show();
}

#[cfg(not(target_os = "macos"))]
pub fn round_splash<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.show();
    }
}
