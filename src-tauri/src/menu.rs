//! The native macOS menu bar. File and Help hold the same items as the in-window File and Help menus
//! (web/index.html) and go to the same hash routes; Edit, View and Window are the standard ones a Mac app needs.

use tauri::menu::{Menu, MenuBuilder, MenuEvent, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Manager, Runtime};

/// Menu id `route:<hash>`: the hash route the item opens, as the in-window menus' links do.
const ROUTE: &str = "route:";

fn route<R: Runtime>(
    app: &AppHandle<R>,
    hash: &str,
    label: &str,
    keys: Option<&str>,
) -> tauri::Result<tauri::menu::MenuItem<R>> {
    let mut b = MenuItemBuilder::with_id(format!("{ROUTE}{hash}"), label);
    if let Some(k) = keys {
        b = b.accelerator(k);
    }
    b.build(app)
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let app_menu = SubmenuBuilder::new(app, "FormRec")
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&route(app, "#/record", "New Recording", Some("CmdOrCtrl+N"))?)
        .item(&route(
            app,
            "#/record?mode=screen",
            "New Screen Recording",
            Some("CmdOrCtrl+Shift+N"),
        )?)
        .item(&route(app, "#/record?mode=camera", "New Camera Recording", None)?)
        .item(&route(app, "#/record?mode=audio", "New Audio Recording", None)?)
        .separator()
        .item(&route(app, "#/", "Home", Some("CmdOrCtrl+Shift+H"))?)
        .item(&route(app, "#/library", "Library", Some("CmdOrCtrl+L"))?)
        .separator()
        .close_window()
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(
            &MenuItemBuilder::with_id("app:reload", "Reload")
                .accelerator("CmdOrCtrl+R")
                .build(app)?,
        )
        .fullscreen()
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .bring_all_to_front()
        .build()?;
    let version = MenuItemBuilder::with_id("app:version", format!("FormRec v{}", env!("CARGO_PKG_VERSION")))
        .enabled(false)
        .build(app)?;
    let help = SubmenuBuilder::new(app, "Help")
        .item(&route(app, "#/demo/self-tour", "Demo: A Tour of FormRec", None)?)
        .item(&route(
            app,
            "#/demo/studio-guest",
            "Demo: A Studio Take with a Guest",
            None,
        )?)
        .separator()
        .item(&MenuItemBuilder::with_id("app:browser", "Install the Recorder Browser...").build(app)?)
        .separator()
        .item(&version)
        .build()?;
    #[cfg(target_os = "macos")]
    help.set_as_help_menu_for_nsapp()?;
    #[cfg(target_os = "macos")]
    window.set_as_windows_menu_for_nsapp()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &file, &edit, &view, &window, &help])
        .build()
}

pub fn handle<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let id = event.id().as_ref();
    if id == "app:browser" {
        crate::install_browser(app);
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if let Some(hash) = id.strip_prefix(ROUTE) {
        // The id is one of the fixed routes above; serialised as a JSON string it is a safe script literal.
        let js = format!("window.location.hash = {}", serde_json::Value::String(hash.to_string()));
        let _ = window.eval(js);
        let _ = window.set_focus();
        return;
    }
    if id == "app:reload" {
        let _ = window.eval("location.reload()");
    }
}
