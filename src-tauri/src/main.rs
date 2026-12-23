#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! FormRec's desktop shell: one window around `formrec serve --desktop`, which the bundled Node runtime (the
//! formrec-node sidecar) runs from the app's resources. The server prints one JSON line with the window's loopback
//! address and its token; the window opens that address and nothing else (every other address opens in the
//! person's browser). The guest listener is the server's own business: it binds the local network on its own port
//! when guests are turned on, as it does under the CLI.

mod browser_menu;
mod clicks;
mod close_guard;
mod desktop;
#[cfg(target_os = "linux")]
mod desktop_entry;
mod links;
mod media;
mod menu;
mod packaged;
mod phone;
mod reveal;
mod system;
#[cfg(target_os = "linux")]
mod system_wayland;
mod titlebar;
mod traffic_lights;
mod ui_scale;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, RunEvent, Runtime, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

/// The app's usual loopback port, so the page keeps its origin (and the settings it saves) between launches. The CLI
/// uses 8770 and the guest listener 8771; when 8772 is taken the server picks any free port.
const DESKTOP_PORT: &str = "8772";
const FALLBACK_LOGICAL: (f64, f64) = (1280.0, 840.0);
const MIN_LOGICAL: (f64, f64) = (980.0, 640.0);
const SCREEN_FRACTION: f64 = 0.9;
const STOP_WAIT: Duration = Duration::from_secs(8);

struct Server {
    child: Mutex<Option<CommandChild>>,
    stopped: Arc<AtomicBool>,
    quitting: AtomicBool,
}

#[cfg(target_os = "linux")]
const DESKTOP_ENTRY: desktop_entry::Spec = desktop_entry::Spec {
    id: "ai.nodemode.formrec",
    name: "FormREC",
    comment: "Recording for walkthroughs, podcasts and messages",
    categories: "AudioVideo;Video;Recorder;",
};

#[cfg(target_os = "linux")]
#[tauri::command]
fn desktop_entry_status(app: AppHandle, state: tauri::State<'_, desktop_entry::DesktopEntry>) -> desktop_entry::Status {
    desktop_entry::status(&app, &state, &DESKTOP_ENTRY)
}

#[cfg(target_os = "linux")]
#[tauri::command]
fn desktop_entry_set(app: AppHandle, on: bool) -> Result<desktop_entry::Outcome, String> {
    desktop_entry::set_enabled(&app, &DESKTOP_ENTRY, on)
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn desktop_entry_status() -> serde_json::Value {
    serde_json::json!({ "outcome": "none", "appimage": false, "enabled": false, "path": "" })
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn desktop_entry_set(on: bool) -> serde_json::Value {
    let _ = on;
    serde_json::json!({ "outcome": "none", "appimage": false, "enabled": false, "path": "" })
}

/// The JavaScript side of the app, laid out by setup/build_release: app/dist, app/node_modules, app/package.json.
fn app_dir<R: Runtime>(handle: &AppHandle<R>) -> tauri::Result<PathBuf> {
    let dir = handle.path().resource_dir()?.join("app");
    // Node does not take Windows' verbatim prefix in a script path.
    let text = dir.to_string_lossy();
    Ok(match text.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => dir,
    })
}

fn is_local(url: &Url, port: u16) -> bool {
    matches!(url.scheme(), "http" | "ws") && url.host_str() == Some("127.0.0.1") && url.port() == Some(port)
}

fn open_outside<R: Runtime>(handle: &AppHandle<R>, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = handle.opener().open_url(url.as_str(), None::<&str>);
    }
}

fn file_name(url: &Url) -> String {
    url.path_segments()
        .and_then(|mut s| s.next_back().map(|v| v.to_string()))
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "download".to_string())
}

fn free_name(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (2..1000)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

fn focus_main<R: Runtime>(handle: &AppHandle<R>) {
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// The address the server printed, accepted only when it is this computer's loopback server on the port it named.
fn window_url(line: &str) -> Option<(Url, u16)> {
    let ready: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if ready.get("formrec")?.as_str()? != "desktop" {
        return None;
    }
    let port = u16::try_from(ready.get("port")?.as_u64()?).ok()?;
    let url: Url = ready.get("url")?.as_str()?.parse().ok()?;
    is_local(&url, port).then_some((url, port))
}

fn open_main(handle: &AppHandle, url: Url, port: u16) -> tauri::Result<()> {
    let (width, height) = handle
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let size = m.size();
            let scale = m.scale_factor();
            (
                (size.width as f64 / scale * SCREEN_FRACTION).clamp(MIN_LOGICAL.0, 1600.0),
                (size.height as f64 / scale * SCREEN_FRACTION).clamp(MIN_LOGICAL.1, 1100.0),
            )
        })
        .unwrap_or(FALLBACK_LOGICAL);
    desktop::set_base(handle, url.clone(), port);
    let nav = handle.clone();
    let popup = handle.clone();
    let downloads = handle
        .path()
        .download_dir()
        .or_else(|_| handle.path().home_dir())
        .unwrap_or_else(|_| PathBuf::from("."));
    let finished = handle.clone();
    let builder = WebviewWindowBuilder::new(handle, "main", WebviewUrl::External(url));
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(titlebar::decorated(handle));
    let window = builder
        .on_page_load(|page, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                ui_scale::apply(page.as_ref());
            }
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                traffic_lights::follow(&page.as_ref().window());
            }
        })
        .title("FormREC")
        .inner_size(width, height)
        .min_inner_size(MIN_LOGICAL.0, MIN_LOGICAL.1)
        .center()
        .visible(reveal::BUILD_VISIBLE)
        .background_color(reveal::background(handle))
        .initialization_script(titlebar::script(handle))
        .initialization_script(reveal::READY_SCRIPT)
        .initialization_script_for_all_frames(browser_menu::FRAMES)
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            if is_local(url, port) || matches!(url.scheme(), "about" | "blob" | "data") {
                return true;
            }
            open_outside(&nav, url);
            false
        })
        .on_new_window(move |url, _features| {
            open_outside(&popup, &url);
            NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| match event {
            DownloadEvent::Requested { url, destination } => {
                let name = destination
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| file_name(&url));
                let _ = std::fs::create_dir_all(&downloads);
                *destination = free_name(&downloads, &name);
                true
            }
            DownloadEvent::Finished { path, success, .. } => {
                if success {
                    if let Some(path) = path {
                        let _ = finished.opener().reveal_item_in_dir(path);
                    }
                }
                true
            }
            _ => true,
        })
        .build()?;
    media::allow(&window, port);
    reveal::conceal(&window);
    traffic_lights::place(&window.as_ref().window());
    Ok(())
}

fn fail(handle: &AppHandle, text: &str) {
    reveal::close_splash(handle);
    let quit = handle.clone();
    handle
        .dialog()
        .message(text)
        .title("FormREC")
        .show(move |_| quit.exit(1));
}

fn start(handle: AppHandle) {
    let dir = match app_dir(&handle) {
        Ok(dir) => dir,
        Err(err) => {
            fail(&handle, &format!("FormREC could not find its files: {err}"));
            return;
        }
    };
    let cli = dir.join("dist").join("src").join("cli.js");
    let port = std::env::var("FORMREC_PORT").unwrap_or_else(|_| DESKTOP_PORT.to_string());
    let spawned = handle.shell().sidecar("formrec-node").map(|cmd| {
        cmd.args([cli.as_os_str(), "serve".as_ref(), "--desktop".as_ref()])
            .current_dir(&dir)
            .env("FORMREC_PORT", port)
            .spawn()
    });
    let (mut rx, child) = match spawned {
        Ok(Ok(pair)) => pair,
        Ok(Err(err)) | Err(err) => {
            fail(&handle, &format!("The FormREC server could not start: {err}"));
            return;
        }
    };
    let server = handle.state::<Server>();
    server.child.lock().unwrap().replace(child);
    let stopped = server.stopped.clone();
    tauri::async_runtime::spawn(async move {
        let mut opened = false;
        let mut errors: Vec<String> = Vec::new();
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) if !opened => {
                    let line = String::from_utf8_lossy(&bytes);
                    phone::note_ready(&handle, &line);
                    if let Some((url, port)) = window_url(&line) {
                        opened = true;
                        if let Err(err) = open_main(&handle, url, port) {
                            fail(&handle, &format!("FormREC could not open its window: {err}"));
                            return;
                        }
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    let line = String::from_utf8_lossy(&bytes).trim().to_string();
                    if !line.is_empty() {
                        errors.push(line);
                        if errors.len() > 20 {
                            errors.remove(0);
                        }
                    }
                }
                CommandEvent::Terminated(_) => {
                    stopped.store(true, Ordering::SeqCst);
                    if handle.state::<Server>().quitting.load(Ordering::SeqCst) {
                        return;
                    }
                    let detail = errors.last().cloned().unwrap_or_default();
                    let text = if opened {
                        "The FormREC server stopped unexpectedly. Open FormREC again to continue; saved recordings are kept.".to_string()
                    } else {
                        format!("The FormREC server stopped before it was ready.\n\n{detail}")
                    };
                    fail(&handle, text.trim());
                    return;
                }
                _ => {}
            }
        }
    });
}

/// Help > Install the Recorder Browser: Playwright's Chromium (the headless shell, and the full browser that headed
/// recordings and `formrec login` need), which `formrec record` (and the MCP
/// `formrec_record` tool) drive. It is not in the app, to keep the download small; this fetches it into Playwright's
/// usual cache folder with the bundled Playwright, after asking.
pub fn install_browser<R: Runtime>(handle: &AppHandle<R>) {
    let handle = handle.clone();
    let ask = handle.clone();
    ask.dialog()
        .message("Agent-made walkthroughs are recorded in Chromium, which FormREC downloads once from Playwright's servers: the headless shell and the FFmpeg it records video with (about 110 MB), and the full Chromium for headed recordings and formrec login (about 170 MB more). Recording yourself in the studio does not need it.")
        .title("Install the Recorder Browser")
        .buttons(MessageDialogButtons::OkCancelCustom("Download".into(), "Cancel".into()))
        .show(move |yes| {
            if !yes {
                return;
            }
            let script = match app_dir(&handle) {
                Ok(dir) => dir.join("node_modules").join("playwright").join("cli.js"),
                Err(err) => {
                    handle.dialog().message(format!("FormREC could not find its files: {err}")).show(|_| {});
                    return;
                }
            };
            let spawned = handle.shell().sidecar("formrec-node").map(|cmd| {
                cmd.args([
                    script.as_os_str(),
                    "install".as_ref(),
                    "chromium".as_ref(),
                    "chromium-headless-shell".as_ref(),
                    "ffmpeg".as_ref(),
                ])
                    .spawn()
            });
            let (mut rx, _child) = match spawned {
                Ok(Ok(pair)) => pair,
                Ok(Err(err)) | Err(err) => {
                    handle.dialog().message(format!("The download could not start: {err}")).show(|_| {});
                    return;
                }
            };
            tauri::async_runtime::spawn(async move {
                let mut last = String::new();
                while let Some(event) = rx.recv().await {
                    match event {
                        CommandEvent::Stdout(bytes) | CommandEvent::Stderr(bytes) => {
                            let line = String::from_utf8_lossy(&bytes).trim().to_string();
                            if !line.is_empty() {
                                last = line;
                            }
                        }
                        CommandEvent::Terminated(payload) => {
                            let text = if payload.code == Some(0) {
                                "The recorder browser is installed.".to_string()
                            } else {
                                format!("The recorder browser could not be installed.\n\n{last}")
                            };
                            handle.dialog().message(text).title("FormREC").show(|_| {});
                            return;
                        }
                        _ => {}
                    }
                }
            });
        });
}

/// Closing the server's standard input is how it is asked to stop (serve --desktop); it is killed if it has not
/// stopped within STOP_WAIT.
fn stop_server(handle: &AppHandle) {
    let server = handle.state::<Server>();
    server.quitting.store(true, Ordering::SeqCst);
    let Some(child) = server.child.lock().unwrap().take() else {
        return;
    };
    let pid = child.pid();
    drop(child);
    let started = Instant::now();
    while !server.stopped.load(Ordering::SeqCst) && started.elapsed() < STOP_WAIT {
        std::thread::sleep(Duration::from_millis(50));
    }
    if !server.stopped.load(Ordering::SeqCst) {
        #[cfg(unix)]
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .status();
        #[cfg(windows)]
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F"])
            .status();
    }
}

/// Files a second launch was given (Windows and Linux "Open With"); its formrec:// links reach the deep-link plugin.
fn second_launch(app: &AppHandle, argv: Vec<String>, cwd: String) {
    focus_main(app);
    let files: Vec<String> = argv.into_iter().filter(|a| !a.starts_with("formrec:")).collect();
    for link in links::from_args(&files, Path::new(&cwd)) {
        desktop::deliver(app, link);
    }
}

fn deep_links(app: &AppHandle) {
    use tauri_plugin_deep_link::DeepLinkExt;
    // An AppImage or a portable copy is not registered by an installer; registering at start is the plugin's way.
    #[cfg(any(target_os = "linux", windows))]
    let _ = app.deep_link().register_all();
    let first = app.deep_link().get_current().ok().flatten().unwrap_or_default();
    for url in first {
        if let Some(link) = links::accept_link(url.as_str()) {
            desktop::deliver(app, link);
        }
    }
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            if let Some(link) = links::accept_link(url.as_str()) {
                desktop::deliver(&handle, link);
            }
        }
    });
    // Files the app was launched with (Windows and Linux; macOS sends RunEvent::Opened).
    let args: Vec<String> = std::env::args().filter(|a| !a.starts_with("formrec:")).collect();
    let cwd = std::env::current_dir().unwrap_or_default();
    for link in links::from_args(&args, &cwd) {
        desktop::deliver(app, link);
    }
}

fn main() {
    if let Some(code) = packaged::command_line() {
        std::process::exit(code);
    }
    #[cfg(target_os = "linux")]
    system_wayland::use_system_wayland();
    reveal::mark_launch();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(second_launch))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| desktop::on_shortcut(app, shortcut, event.state))
                .build(),
        )
        .manage(Server {
            child: Mutex::new(None),
            stopped: Arc::new(AtomicBool::new(false)),
            quitting: AtomicBool::new(false),
        })
        .manage(desktop::Desktop::<tauri::Wry>::default())
        .manage(phone::Phone::default())
        .manage(menu::Rows::default())
        .manage(close_guard::CloseGuard::default());
    #[cfg(target_os = "linux")]
    let app = app.manage(desktop_entry::DesktopEntry::default());
    let app = app
        .on_menu_event(menu::handle)
        .on_window_event(|window, event| {
            close_guard::on_event(window, event);
            if matches!(
                event,
                tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::Focused(_)
                    | tauri::WindowEvent::ThemeChanged(_)
                    | tauri::WindowEvent::ScaleFactorChanged { .. }
            ) {
                traffic_lights::follow(window);
            }
        })
        .invoke_handler(tauri::generate_handler![
            reveal::app_ready,
            desktop::desktop_ready,
            desktop::desktop_configure,
            desktop::desktop_state,
            desktop::desktop_control,
            desktop::desktop_take_clicks,
            desktop::desktop_notify,
            desktop::desktop_displays,
            desktop::desktop_quiet_setup,
            desktop::desktop_bubble_fill,
            desktop::desktop_install_cli,
            phone::phone_ios_devices,
            phone::phone_ios_start,
            phone::phone_ios_pause,
            phone::phone_ios_resume,
            phone::phone_ios_stop,
            menu::menu_set,
            menu::menu_state,
            ui_scale::ui_scale_get,
            ui_scale::ui_scale_set,
            titlebar::titlebar_get,
            titlebar::titlebar_set,
            close_guard::close_guard,
            desktop_entry_status,
            desktop_entry_set,
        ])
        .setup(|app| {
            // An iPhone or iPad on USB is listed as a capture device only after this opt-in (src/phone.rs).
            if cfg!(target_os = "macos") && !phone::allow_screen_devices() {
                eprintln!("formrec-desktop: iPhone capture over USB is not available (CoreMediaIO refused the opt-in)");
            }
            reveal::round_splash(app.handle());
            if cfg!(target_os = "macos") {
                let bar = menu::build(app.handle())?;
                app.set_menu(bar)?;
            }
            // A missing tray (a Linux desktop without the AppIndicator library) leaves the app working without it.
            if let Err(err) = desktop::tray(app.handle()) {
                eprintln!("formrec-desktop: no tray icon: {err}");
            }
            desktop::recover(app.handle());
            #[cfg(target_os = "linux")]
            desktop_entry::sync(app.handle(), &DESKTOP_ENTRY);
            deep_links(app.handle());
            start(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the FormREC desktop app failed to build");

    app.run(|handle, event| match event {
        RunEvent::Exit => {
            phone::stop_all(handle);
            desktop::restore_all(handle);
            stop_server(handle);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            for url in urls.iter().filter(|u| u.scheme() == "file") {
                if let Some(link) = url.to_file_path().ok().and_then(|p| links::file_link(&p)) {
                    desktop::deliver(handle, link);
                }
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::window_url;

    #[test]
    fn takes_only_the_loopback_address_it_names() {
        let ok = r#"{"formrec":"desktop","url":"http://127.0.0.1:8772/?token=abc","port":8772}"#;
        assert_eq!(window_url(ok).map(|(_, p)| p), Some(8772));
        assert!(window_url(r#"{"formrec":"desktop","url":"http://evil.example:8772/","port":8772}"#).is_none());
        assert!(window_url(r#"{"formrec":"desktop","url":"http://127.0.0.1:9000/","port":8772}"#).is_none());
        assert!(window_url("formrec ready http://127.0.0.1:8772/").is_none());
    }
}
