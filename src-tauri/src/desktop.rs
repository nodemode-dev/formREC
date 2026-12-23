//! The desktop recording experience around the studio page (FormRec 0.4.0): the windows that float over every app
//! while a take records, the menu bar / tray icon, system-wide shortcuts, clicks in any app, native notifications,
//! the desktop tidy and quiet, and the links and files the operating system hands the app.
//!
//! The studio still records in the main window (getDisplayMedia, getUserMedia); this module never records. It shows:
//! - `bubble`: the camera in a transparent, always-on-top, draggable window over every app (R1-14), so the screen
//!   recording captures it; a double-click fills the display with it and back (R1-18). Its shape and size come from
//!   the effects feature's layout when the server has one (the page asks; see web/src/desktop-bubble.ts).
//! - `controls`: a small always-on-top toolbar with the timer, pause, stop, restart, cancel and draw (R1-35). It is
//!   content-protected, so macOS and Windows leave it out of screen recordings (Linux has no such flag: there it shows).
//! - `overlay`: a transparent window over the recorded display that lets clicks through (R1-40/41/42): the pen
//!   (clicks land on it only while drawing is on), click highlights from the system-wide click hook, and confetti.
//!
//! The pages are the FormRec server's own (web/desktop-*.html), loaded from the same 127.0.0.1 address and token as the
//! main window. They talk to this module through the commands below, allowed for those windows in capabilities/.
//! The main page reports the take's state (`desktop_state`), and gets controls through
//! `window.formrecDesktop.control(action)` (web/src/features/desktop.ts), which the studio listens to.

use std::collections::{BTreeMap, HashMap};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::menu::{MenuBuilder, MenuItem, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, Runtime, Url, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

use crate::clicks::{self, Area, Tracker};
use crate::{links, packaged, system};

/// What the controls, shortcuts and tray may ask for. Everything but draw and confetti goes to the studio page.
pub const ACTIONS: &[&str] = &[
    "start",
    "stop",
    "start-stop",
    "pause",
    "resume",
    "toggle-pause",
    "restart",
    "cancel",
    "draw",
    "confetti",
];

/// The pages the floating windows load (web/desktop-<page>.html).
pub const PAGES: &[&str] = &["bubble", "controls", "overlay"];

const BUBBLE_DEFAULT: f64 = 200.0;
const CONTROLS: (f64, f64) = (420.0, 56.0);
const MARGIN: f64 = 24.0;
const NOTE_MAX: usize = 400;

/// What the page sets in Settings, Desktop (the server keeps it; web/src/features/desktop.ts sends it here).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// action -> accelerator, for example "start-stop" -> "Alt+Shift+L".
    pub shortcuts: BTreeMap<String, String>,
    pub bubble: bool,
    /// The bubble's side in logical pixels (the effects layout's size when it has one).
    pub bubble_size: Option<f64>,
    pub controls: bool,
    pub highlight_clicks: bool,
    pub log_clicks: bool,
    /// The display the overlay, controls and click log use (a monitor name from desktop_displays); None: primary.
    pub display: Option<String>,
    pub hide_system_ui: bool,
    pub quiet: bool,
}

/// The take's state as the studio page reports it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Take {
    /// idle, recording, paused, stopped or saved.
    pub state: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub elapsed_ms: u64,
}

/// A display as the picker shows it. `id` is stable for as long as the arrangement is (position and size), which a
/// name is not (two identical monitors can report the same name, and some systems report none).
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    pub id: String,
    pub index: usize,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub primary: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    pub links: Vec<String>,
    pub os: &'static str,
    pub clicks: bool,
    pub hide_guidance: &'static str,
    pub quiet_guidance: &'static str,
    pub hide_steps: Vec<&'static str>,
    pub quiet_steps: Vec<&'static str>,
    /// The button that opens the one-time set up for Do not disturb (Shortcuts on macOS, Settings on Windows).
    pub quiet_setup: Option<&'static str>,
    /// Changes a take that never ended had left, put back at this start.
    pub recovered: Vec<String>,
}

#[derive(Default)]
struct Inner {
    base: Option<Url>,
    port: u16,
    ready: bool,
    pending: Vec<String>,
    config: Config,
    take: Option<Take>,
    started: Option<Instant>,
    tracker: Option<Arc<Mutex<Tracker>>>,
    hook_stop: Option<Arc<AtomicBool>>,
    log: Option<serde_json::Value>,
    hidden: system::Session,
    quieted: system::Session,
    /// What `recover` put back at start (a take that never ended), told to the page once.
    recovered: Vec<String>,
    bubble_restore: Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>,
    drawing: bool,
    shortcuts: HashMap<u32, String>,
}

pub struct Desktop<R: Runtime> {
    inner: Mutex<Inner>,
    tray: Mutex<Vec<MenuItem<R>>>,
}

impl<R: Runtime> Default for Desktop<R> {
    fn default() -> Self {
        Desktop {
            inner: Mutex::new(Inner::default()),
            tray: Mutex::new(Vec::new()),
        }
    }
}

/// A floating page's address: the main window's origin and token, the page's file.
pub fn page_url(base: &Url, page: &str) -> Option<Url> {
    if !PAGES.contains(&page) {
        return None;
    }
    let mut url = base.clone();
    url.set_path(&format!("/desktop-{page}.html"));
    url.set_fragment(None);
    Some(url)
}

/// The JSON a floating page's hook takes; `name` is a fixed identifier from this file, never input.
fn call(name: &str, value: &serde_json::Value) -> String {
    format!("window.{name} && window.{name}({value})")
}

fn eval_in<R: Runtime>(app: &AppHandle<R>, label: &str, js: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.eval(js);
    }
}

/// The main window got the server's address; floating windows load pages from it.
pub fn set_base<R: Runtime>(app: &AppHandle<R>, base: Url, port: u16) {
    let state = app.state::<Desktop<R>>();
    let mut inner = state.inner.lock().unwrap();
    inner.base = Some(base);
    inner.port = port;
}

/// A link or file to open: handed to the page now when it is ready, else when it says it is.
pub fn deliver<R: Runtime>(app: &AppHandle<R>, link: String) {
    let state = app.state::<Desktop<R>>();
    let mut inner = state.inner.lock().unwrap();
    if inner.ready {
        drop(inner);
        eval_in(app, "main", &links::link_script(&link));
        crate::focus_main(app);
    } else if inner.pending.len() < 32 {
        inner.pending.push(link);
    }
}

fn monitor<R: Runtime>(app: &AppHandle<R>, name: Option<&str>) -> Option<Monitor> {
    let all = app.available_monitors().ok().unwrap_or_default();
    // The picker stores a display's id (position and size); settings saved before it hold a name.
    let same = |m: &Monitor, n: &str| {
        let (p, s) = (m.position(), m.size());
        m.name().map(String::as_str) == Some(n) || format!("{},{},{}x{}", p.x, p.y, s.width, s.height) == n
    };
    name.and_then(|n| all.iter().find(|m| same(m, n)).cloned())
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| all.into_iter().next())
}

fn area(m: &Monitor) -> Area {
    Area {
        x: m.position().x,
        y: m.position().y,
        width: m.size().width,
        height: m.size().height,
    }
}

/// Opens (or shows) a floating window at a physical position and size.
fn float<R: Runtime>(
    app: &AppHandle<R>,
    page: &str,
    at: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    protect: bool,
    take: &serde_json::Value,
    scale: f64,
) -> Option<tauri::WebviewWindow<R>> {
    if let Some(w) = app.get_webview_window(page) {
        let _ = w.set_position(at);
        let _ = w.set_size(size);
        let _ = w.show();
        let _ = w.eval(call("formrecDesktopState", take));
        return Some(w);
    }
    let (base, port) = {
        let state = app.state::<Desktop<R>>();
        let inner = state.inner.lock().unwrap();
        (inner.base.clone()?, inner.port)
    };
    let url = page_url(&base, page)?;
    let builder = WebviewWindowBuilder::new(app, page, WebviewUrl::External(url))
        .title("FormREC")
        // Size and place at creation: GTK keeps a non-resizable window at the 800x600 default when it is resized
        // before it is mapped (seen on X11 under Openbox: the bubble and the controls opened 800x600), so the
        // set_size and set_position below are only for a window that already exists.
        .inner_size(size.width as f64 / scale, size.height as f64 / scale)
        .min_inner_size(size.width as f64 / scale, size.height as f64 / scale)
        .position(at.x as f64 / scale, at.y as f64 / scale)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false)
        .content_protected(protect);
    // Linux: tao calls gtk_window_set_resizable(false) at the first configure event, and GTK then sizes a
    // non-resizable window to the contents' minimum size request (the web view's, 200 high) instead of the 56 asked.
    // Resizable with the minimum and the maximum both set is the same fixed size, taken from the size hints.
    #[cfg(target_os = "linux")]
    let builder = builder
        .resizable(true)
        .max_inner_size(size.width as f64 / scale, size.height as f64 / scale);
    let w = builder
        // The take as it was when the window opened, read by the page before its first paint.
        .initialization_script(format!("window.formrecInitialTake = {take};"))
        // A floating page never goes anywhere else.
        .on_navigation(move |url| crate::is_local(url, port))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
        .ok()?;
    crate::media::allow(&w, port);
    let _ = w.set_position(at);
    let _ = w.set_size(size);
    let _ = w.show();
    Some(w)
}

fn open_windows<R: Runtime>(app: &AppHandle<R>, config: &Config, mode: &str, take: &serde_json::Value) {
    let Some(m) = monitor(app, config.display.as_deref()) else {
        return;
    };
    let scale = m.scale_factor();
    let (mx, my) = (m.position().x, m.position().y);
    let (mw, mh) = (m.size().width as f64, m.size().height as f64);
    let px = |v: f64| (v * scale).round();
    if mode == "screen" {
        if let Some(o) = float(
            app,
            "overlay",
            PhysicalPosition::new(mx, my),
            PhysicalSize::new(m.size().width, m.size().height),
            false,
            take,
            scale,
        ) {
            let _ = o.set_ignore_cursor_events(true);
        }
        if config.bubble {
            let side = px(config.bubble_size.unwrap_or(BUBBLE_DEFAULT).clamp(96.0, 480.0));
            let at = PhysicalPosition::new(mx + px(MARGIN) as i32, my + (mh - side - px(MARGIN) * 3.0) as i32);
            float(
                app,
                "bubble",
                at,
                PhysicalSize::new(side as u32, side as u32),
                false,
                take,
                scale,
            );
        }
    }
    if config.controls {
        let (w, h) = (px(CONTROLS.0), px(CONTROLS.1));
        let at = PhysicalPosition::new(mx + ((mw - w) / 2.0) as i32, my + (mh - h - px(MARGIN)) as i32);
        float(
            app,
            "controls",
            at,
            PhysicalSize::new(w as u32, h as u32),
            true,
            take,
            scale,
        );
    }
}

pub fn close_windows<R: Runtime>(app: &AppHandle<R>) {
    for page in PAGES {
        if let Some(w) = app.get_webview_window(page) {
            let _ = w.close();
        }
    }
}

fn start_hook<R: Runtime>(app: &AppHandle<R>, inner: &mut Inner) {
    if !clicks::supported() || !(inner.config.log_clicks || inner.config.highlight_clicks) {
        return;
    }
    let Some(m) = monitor(app, inner.config.display.as_deref()) else {
        return;
    };
    let area = area(&m);
    let tracker = Arc::new(Mutex::new(Tracker::new(area)));
    let stop = Arc::new(AtomicBool::new(false));
    inner.tracker = Some(tracker.clone());
    inner.hook_stop = Some(stop.clone());
    let started = *inner.started.get_or_insert_with(Instant::now);
    let highlight = inner.config.highlight_clicks;
    let app = app.clone();
    std::thread::spawn(move || {
        while !stop.load(Ordering::SeqCst) {
            std::thread::sleep(clicks::POLL);
            let Some(buttons) = clicks::buttons() else {
                return;
            };
            let Ok(cursor) = app.cursor_position() else {
                continue;
            };
            let now = started.elapsed().as_millis() as u64;
            let click = tracker.lock().unwrap().poll(now, (cursor.x, cursor.y), buttons);
            if let (Some(c), true) = (click, highlight) {
                let value = serde_json::json!({
                    "x": (c.x - area.x as f64) / area.width as f64,
                    "y": (c.y - area.y as f64) / area.height as f64,
                    "button": c.button,
                });
                eval_in(&app, "overlay", &call("formrecOverlayClick", &value));
            }
        }
    });
}

fn stop_hook(inner: &mut Inner) {
    if let Some(stop) = inner.hook_stop.take() {
        stop.store(true, Ordering::SeqCst);
    }
    if let Some(tracker) = inner.tracker.take() {
        let t = tracker.lock().unwrap();
        if inner.config.log_clicks {
            inner.log = Some(t.log());
        }
    }
}

fn set_tray<R: Runtime>(app: &AppHandle<R>, state: &str) {
    let desktop = app.state::<Desktop<R>>();
    let items = desktop.tray.lock().unwrap();
    let live = matches!(state, "recording" | "paused");
    for item in items.iter() {
        let id = item.id().as_ref().to_string();
        if id.starts_with("tray:ctl:") {
            let _ = item.set_enabled(live);
        }
        if id.starts_with("tray:quick:") {
            let _ = item.set_enabled(!live);
        }
        if id == "tray:ctl:toggle-pause" {
            let _ = item.set_text(if state == "paused" { "Resume" } else { "Pause" });
        }
    }
    if let Some(tray) = app.tray_by_id("formrec") {
        let tip = match state {
            "recording" => "FormREC: recording",
            "paused" => "FormREC: paused",
            _ => "FormREC",
        };
        let _ = tray.set_tooltip(Some(tip));
    }
}

/// Runs one action from the controls, a shortcut or the tray.
pub fn dispatch<R: Runtime>(app: &AppHandle<R>, action: &str) {
    if !ACTIONS.contains(&action) {
        return;
    }
    match action {
        "draw" => {
            let state = app.state::<Desktop<R>>();
            let drawing = {
                let mut inner = state.inner.lock().unwrap();
                inner.drawing = !inner.drawing;
                inner.drawing
            };
            if let Some(o) = app.get_webview_window("overlay") {
                let _ = o.set_ignore_cursor_events(!drawing);
                if drawing {
                    let _ = o.set_focus();
                }
            }
            eval_in(
                app,
                "overlay",
                &call("formrecOverlayDraw", &serde_json::Value::Bool(drawing)),
            );
            eval_in(
                app,
                "controls",
                &call("formrecControlsDraw", &serde_json::Value::Bool(drawing)),
            );
        }
        "confetti" => eval_in(
            app,
            "overlay",
            "window.formrecOverlayConfetti && window.formrecOverlayConfetti()",
        ),
        _ => {
            let js = format!(
                "window.formrecDesktop && window.formrecDesktop.control({})",
                serde_json::Value::String(action.to_string())
            );
            eval_in(app, "main", &js);
        }
    }
}

#[tauri::command]
pub fn desktop_ready<R: Runtime>(app: AppHandle<R>) -> Ready {
    let state = app.state::<Desktop<R>>();
    let mut inner = state.inner.lock().unwrap();
    inner.ready = true;
    let env = system::this_env();
    let hide = system::hide_plan(env);
    let quiet = system::quiet_plan(env);
    Ready {
        links: std::mem::take(&mut inner.pending),
        os: match env.os {
            system::Os::Mac => "macos",
            system::Os::Windows => "windows",
            system::Os::Linux => "linux",
        },
        clicks: clicks::supported(),
        hide_guidance: hide.guidance,
        quiet_guidance: quiet.guidance,
        hide_steps: hide.steps.iter().map(|s| s.what).collect(),
        quiet_steps: quiet.steps.iter().map(|s| s.what).collect(),
        quiet_setup: quiet.setup.as_ref().map(|(label, _)| *label),
        recovered: std::mem::take(&mut inner.recovered),
    }
}

/// Where the tidy state files live: the app's own data folder (never a place another program writes).
fn tidy_dir<R: Runtime>(app: &AppHandle<R>) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("formrec-desktop"))
}

/// At start: undo what a take that never ended (a crash, a power cut) left changed, and remember what it was so the
/// page can say so.
pub fn recover<R: Runtime>(app: &AppHandle<R>) {
    let dir = tidy_dir(app);
    let mut put_back = system::recover(&system::state_path(&dir, "hide"));
    put_back.extend(system::recover(&system::state_path(&dir, "quiet")));
    if !put_back.is_empty() {
        app.state::<Desktop<R>>().inner.lock().unwrap().recovered = put_back;
    }
}

/// At exit: a take that is still running puts the desktop back before the app goes.
pub fn restore_all<R: Runtime>(app: &AppHandle<R>) {
    let dir = tidy_dir(app);
    let state = app.state::<Desktop<R>>();
    let mut inner = state.inner.lock().unwrap();
    system::undo(std::mem::take(&mut inner.hidden), &system::state_path(&dir, "hide"));
    system::undo(std::mem::take(&mut inner.quieted), &system::state_path(&dir, "quiet"));
}

/// Opens the place to set up Do not disturb once (macOS: Shortcuts' new shortcut; Windows: Settings, Notifications).
#[tauri::command(async)]
pub fn desktop_quiet_setup() -> bool {
    let Some((_, argv)) = system::quiet_plan(system::this_env()).setup else {
        return false;
    };
    let Some((program, args)) = argv.split_first() else {
        return false;
    };
    std::process::Command::new(program).args(args).spawn().is_ok()
}

/// Settings changed (or the page started): keep them, and bind the shortcuts. Returns the ones that could not be bound.
#[tauri::command]
pub fn desktop_configure<R: Runtime>(app: AppHandle<R>, config: Config) -> Vec<String> {
    let shortcuts = app.global_shortcut();
    let _ = shortcuts.unregister_all();
    let mut ids = HashMap::new();
    let mut failed = Vec::new();
    for (action, keys) in &config.shortcuts {
        if !ACTIONS.contains(&action.as_str()) || keys.is_empty() {
            continue;
        }
        match Shortcut::from_str(keys) {
            Ok(s) if shortcuts.register(s).is_ok() => {
                ids.insert(s.id(), action.clone());
            }
            _ => failed.push(action.clone()),
        }
    }
    let state = app.state::<Desktop<R>>();
    let mut inner = state.inner.lock().unwrap();
    inner.shortcuts = ids;
    inner.config = config;
    failed
}

pub fn on_shortcut<R: Runtime>(app: &AppHandle<R>, shortcut: &Shortcut, pressed: ShortcutState) {
    if pressed != ShortcutState::Pressed {
        return;
    }
    let action = {
        let state = app.state::<Desktop<R>>();
        let inner = state.inner.lock().unwrap();
        inner.shortcuts.get(&shortcut.id()).cloned()
    };
    if let Some(action) = action {
        dispatch(app, &action);
    }
}

/// The studio page's take state: opens the floating windows when a take starts, closes them when it stops, starts and
/// stops the click hook, tidies and quiets the desktop around the take, and tells the floating pages.
/// Async: it creates windows (which a synchronous command, run on the main thread, must not do on Windows) and it
/// never holds the state's lock while it touches a window.
#[tauri::command(async)]
pub fn desktop_state<R: Runtime>(app: AppHandle<R>, take: Take) {
    let state = app.state::<Desktop<R>>();
    let mut inner = state.inner.lock().unwrap();
    let was = inner.take.as_ref().map(|t| t.state.clone()).unwrap_or_default();
    let now = take.state.as_str();
    let live = |s: &str| matches!(s, "recording" | "paused");
    let mut open: Option<Config> = None;
    let mut close = false;
    if live(now) && !live(&was) {
        inner.started = Some(Instant::now() - std::time::Duration::from_millis(take.elapsed_ms));
        inner.log = None;
        let (env, dir) = (system::this_env(), tidy_dir(&app));
        if inner.config.hide_system_ui {
            inner.hidden = system::apply(&system::hide_plan(env), &system::state_path(&dir, "hide"));
        }
        if inner.config.quiet {
            inner.quieted = system::apply(&system::quiet_plan(env), &system::state_path(&dir, "quiet"));
        }
        open = Some(inner.config.clone());
        start_hook(&app, &mut inner);
    }
    if let Some(t) = inner.tracker.clone() {
        let ms = inner.started.map(|s| s.elapsed().as_millis() as u64).unwrap_or(0);
        if now == "paused" {
            t.lock().unwrap().pause(ms);
        } else if now == "recording" {
            t.lock().unwrap().resume(ms);
        }
    }
    if !live(now) && live(&was) {
        stop_hook(&mut inner);
        inner.started = None;
        inner.drawing = false;
        let dir = tidy_dir(&app);
        system::undo(std::mem::take(&mut inner.hidden), &system::state_path(&dir, "hide"));
        system::undo(std::mem::take(&mut inner.quieted), &system::state_path(&dir, "quiet"));
        close = true;
    }
    inner.take = Some(take.clone());
    // What the desktop is changed by right now, for the studio's Distractions panel.
    let tidy = serde_json::json!({ "hide": inner.hidden.names(), "quiet": inner.quieted.names() });
    drop(inner);
    eval_in(
        &app,
        "main",
        &format!("window.formrecDesktop && window.formrecDesktop.tidy && window.formrecDesktop.tidy({tidy})"),
    );
    let value = serde_json::to_value(&take).unwrap_or_default();
    if let Some(config) = open {
        open_windows(&app, &config, &take.mode, &value);
    }
    if close {
        close_windows(&app);
    }
    for page in PAGES {
        eval_in(&app, page, &call("formrecDesktopState", &value));
    }
    set_tray(&app, now);
}

/// A control from the floating toolbar or bubble.
#[tauri::command(async)]
pub fn desktop_control<R: Runtime>(app: AppHandle<R>, action: String) {
    dispatch(&app, &action);
}

/// The click log of the take that just stopped, once (the page saves it with the recording).
#[tauri::command]
pub fn desktop_take_clicks<R: Runtime>(app: AppHandle<R>) -> Option<serde_json::Value> {
    app.state::<Desktop<R>>().inner.lock().unwrap().log.take()
}

/// A native notification for the page's formrec:notify events. Quiet during a take when Do not disturb is on.
#[tauri::command]
pub fn desktop_notify<R: Runtime>(app: AppHandle<R>, title: String, body: String) -> bool {
    {
        let state = app.state::<Desktop<R>>();
        let inner = state.inner.lock().unwrap();
        let live = inner
            .take
            .as_ref()
            .is_some_and(|t| matches!(t.state.as_str(), "recording" | "paused"));
        if live && inner.config.quiet {
            return false;
        }
    }
    let clip = |s: &str| s.chars().filter(|c| !c.is_control()).take(NOTE_MAX).collect::<String>();
    app.notification()
        .builder()
        .title(clip(&title))
        .body(clip(&body))
        .show()
        .is_ok()
}

#[tauri::command]
pub fn desktop_displays<R: Runtime>(app: AppHandle<R>) -> Vec<Display> {
    let primary = app.primary_monitor().ok().flatten().and_then(|m| m.name().cloned());
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let (p, s) = (m.position(), m.size());
            describe(
                i,
                m.name().map(String::as_str),
                primary.as_deref(),
                (p.x, p.y),
                (s.width, s.height),
                m.scale_factor(),
            )
        })
        .collect()
}

/// A monitor as the picker lists it (pure, so the naming and the ids are tested without a display server).
pub fn describe(
    index: usize,
    name: Option<&str>,
    primary: Option<&str>,
    at: (i32, i32),
    size: (u32, u32),
    scale: f64,
) -> Display {
    let name = name
        .map(str::to_string)
        .unwrap_or_else(|| format!("Display {}", index + 1));
    Display {
        id: format!("{},{},{}x{}", at.0, at.1, size.0, size.1),
        index,
        primary: primary == Some(name.as_str()),
        name,
        x: at.0,
        y: at.1,
        width: size.0,
        height: size.1,
        scale,
    }
}

/// The bubble fills the recorded display, or goes back to where it was (a double-click on the bubble).
#[tauri::command(async)]
pub fn desktop_bubble_fill<R: Runtime>(app: AppHandle<R>, fill: bool) -> bool {
    let Some(w) = app.get_webview_window("bubble") else {
        return false;
    };
    let state = app.state::<Desktop<R>>();
    let mut inner = state.inner.lock().unwrap();
    if fill {
        let Some(m) = monitor(&app, inner.config.display.as_deref()) else {
            return false;
        };
        if inner.bubble_restore.is_none() {
            if let (Ok(p), Ok(s)) = (w.outer_position(), w.outer_size()) {
                inner.bubble_restore = Some((p, s));
            }
        }
        let _ = w.set_position(*m.position());
        let _ = w.set_size(*m.size());
    } else if let Some((p, s)) = inner.bubble_restore.take() {
        let _ = w.set_position(p);
        let _ = w.set_size(s);
    }
    true
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub path: String,
    pub on_path: bool,
}

/// Settings, Desktop, Install the formrec command: a script that runs `formrec-desktop cli "$@"`.
#[tauri::command]
pub fn desktop_install_cli<R: Runtime>(app: AppHandle<R>) -> Result<Installed, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    let (path, on_path) = packaged::install_command(&home)?;
    Ok(Installed {
        path: path.to_string_lossy().into_owned(),
        on_path,
    })
}

/// The menu bar (macOS) or tray (Windows, Linux) icon: Quick Record, the take's controls, open, quit (R1-54).
pub fn tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let item = |id: &str, text: &str, enabled: bool| MenuItemBuilder::with_id(id, text).enabled(enabled).build(app);
    let items = vec![
        item("tray:quick:screen", "Quick Record: Screen and Camera", true)?,
        item("tray:quick:camera", "Quick Record: Camera", true)?,
        item("tray:quick:audio", "Quick Record: Audio", true)?,
        item("tray:ctl:toggle-pause", "Pause", false)?,
        item("tray:ctl:stop", "Stop and Save", false)?,
        item("tray:ctl:restart", "Restart", false)?,
        item("tray:ctl:cancel", "Cancel", false)?,
        item("tray:open", "Open FormREC", true)?,
        item("tray:quit", "Quit FormREC", true)?,
    ];
    let menu = MenuBuilder::new(app)
        .items(&[&items[0], &items[1], &items[2]])
        .separator()
        .items(&[&items[3], &items[4], &items[5], &items[6]])
        .separator()
        .items(&[&items[7], &items[8]])
        .build()?;
    let mut builder = TrayIconBuilder::with_id("formrec")
        .tooltip("FormREC")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| tray_event(app, event.id().as_ref()));
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    *app.state::<Desktop<R>>().tray.lock().unwrap() = items;
    Ok(())
}

fn tray_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if let Some(mode) = id.strip_prefix("tray:quick:") {
        let js = format!(
            "window.formrecDesktop && window.formrecDesktop.quick({})",
            serde_json::Value::String(mode.to_string())
        );
        eval_in(app, "main", &js);
        crate::focus_main(app);
    } else if let Some(action) = id.strip_prefix("tray:ctl:") {
        dispatch(app, action);
    } else if id == "tray:open" {
        crate::focus_main(app);
    } else if id == "tray:quit" {
        crate::close_guard::quit(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn floating_pages_keep_the_origin_and_token() {
        let base: Url = "http://127.0.0.1:8772/?token=abc#/record".parse().unwrap();
        let url = page_url(&base, "bubble").unwrap();
        assert_eq!(url.as_str(), "http://127.0.0.1:8772/desktop-bubble.html?token=abc");
        assert!(page_url(&base, "../index").is_none());
    }

    #[test]
    fn config_reads_the_pages_settings() {
        let c: Config = serde_json::from_str(
            r#"{"shortcuts":{"start-stop":"Alt+Shift+L"},"bubble":true,"bubbleSize":240,"logClicks":true,"display":"DP-1","extra":1}"#,
        )
        .unwrap();
        assert!(c.bubble && c.log_clicks && !c.controls);
        assert_eq!(c.bubble_size, Some(240.0));
        assert_eq!(c.display.as_deref(), Some("DP-1"));
        assert_eq!(c.shortcuts["start-stop"], "Alt+Shift+L");
    }

    #[test]
    fn default_shortcuts_parse() {
        for keys in [
            "Alt+Shift+L",
            "Alt+Shift+P",
            "Alt+Shift+X",
            "Alt+Shift+R",
            "Alt+Shift+D",
            "Alt+Shift+E",
        ] {
            assert!(Shortcut::from_str(keys).is_ok(), "{keys}");
        }
    }

    #[test]
    fn a_display_is_listed_with_a_stable_id_and_a_name_when_the_system_gives_none() {
        let d = describe(1, None, Some("DP-1"), (-1920, 0), (1920, 1080), 1.0);
        assert_eq!(d.name, "Display 2");
        assert_eq!(d.id, "-1920,0,1920x1080");
        assert!(!d.primary);
        let main = describe(0, Some("DP-1"), Some("DP-1"), (0, 0), (3840, 2160), 2.0);
        assert!(main.primary && main.index == 0 && main.scale == 2.0);
        assert_ne!(d.id, main.id);
    }

    #[test]
    fn hooks_are_called_with_json() {
        assert_eq!(
            call("formrecOverlayDraw", &serde_json::Value::Bool(true)),
            "window.formrecOverlayDraw && window.formrecOverlayDraw(true)"
        );
    }
}
