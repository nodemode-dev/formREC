//! The macOS system menu, drawn from the window's own menu list (web/src/menus.ts, sent by web/src/native-menu.ts with
//! `menu_set`), so the system menu and the in-window bar never differ. Only on macOS: Linux and Windows keep the
//! in-window bar (inside the page's own titlebar, src/titlebar.rs) and get no native bar. On macOS no menu bar is ever
//! drawn in the window; until the window sends its list, the bar holds the application, Edit and Window menus a Mac
//! app needs.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Deserialize;
use tauri::menu::{
    CheckMenuItem, CheckMenuItemBuilder, Menu, MenuBuilder, MenuEvent, MenuItem, MenuItemBuilder, PredefinedMenuItem,
    Submenu, SubmenuBuilder,
};
use tauri::{AppHandle, Manager, Runtime, Wry};

/// Menu id `cmd:<id>`: the window's command id, sent back to the window as a `formrec:menu` event.
const CMD: &str = "cmd:";
const QUIT: &str = "app:quit";

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Node {
    Item {
        id: String,
        label: String,
        accel: Option<String>,
        enabled: bool,
        checked: Option<bool>,
    },
    Sep,
    Sub {
        label: String,
        items: Vec<Node>,
    },
}

#[derive(Deserialize)]
pub struct Top {
    label: String,
    items: Vec<Node>,
}

#[derive(Deserialize)]
pub struct ItemState {
    id: String,
    enabled: bool,
    checked: Option<bool>,
}

enum Row {
    Plain(MenuItem<Wry>),
    Check(CheckMenuItem<Wry>),
}

/// The system menu's command items by id (one id may show in two menus), for `menu_state`.
#[derive(Default)]
pub struct Rows(Mutex<HashMap<String, Vec<Row>>>);

fn edit_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()
}

fn window_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .fullscreen()
        .separator()
        .close_window()
        .separator()
        .bring_all_to_front()
        .build()?;
    #[cfg(target_os = "macos")]
    window.set_as_windows_menu_for_nsapp()?;
    Ok(window)
}

/// The system's own Quit ends the app without asking the window, so this one goes through close_guard.
fn quit_item<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<MenuItem<R>> {
    MenuItemBuilder::with_id(QUIT, "Quit FormREC")
        .accelerator("CmdOrCtrl+Q")
        .build(app)
}

/// A shortcut Tauri cannot read is left off its item rather than failing the menu.
fn item(app: &AppHandle, id: &str, label: &str, accel: Option<&str>, enabled: bool) -> tauri::Result<MenuItem<Wry>> {
    let make = |a: Option<&str>| {
        let mut b = MenuItemBuilder::with_id(format!("{CMD}{id}"), label).enabled(enabled);
        if let Some(a) = a {
            b = b.accelerator(a);
        }
        b.build(app)
    };
    make(accel).or_else(|_| make(None))
}

fn check(
    app: &AppHandle,
    id: &str,
    label: &str,
    accel: Option<&str>,
    enabled: bool,
    on: bool,
) -> tauri::Result<CheckMenuItem<Wry>> {
    let make = |a: Option<&str>| {
        let mut b = CheckMenuItemBuilder::with_id(format!("{CMD}{id}"), label)
            .enabled(enabled)
            .checked(on);
        if let Some(a) = a {
            b = b.accelerator(a);
        }
        b.build(app)
    };
    make(accel).or_else(|_| make(None))
}

fn fill(
    app: &AppHandle,
    sub: &Submenu<Wry>,
    nodes: &[Node],
    rows: &mut HashMap<String, Vec<Row>>,
) -> tauri::Result<()> {
    for node in nodes {
        match node {
            Node::Sep => sub.append(&PredefinedMenuItem::separator(app)?)?,
            Node::Sub { label, items } => {
                let inner = Submenu::new(app, label, true)?;
                fill(app, &inner, items, rows)?;
                sub.append(&inner)?;
            }
            Node::Item { id, label, enabled, .. } if id.is_empty() => {
                sub.append(&MenuItemBuilder::new(label).enabled(*enabled).build(app)?)?
            }
            Node::Item {
                id,
                label,
                accel,
                enabled,
                checked: Some(on),
            } => {
                let c = check(app, id, label, accel.as_deref(), *enabled, *on)?;
                sub.append(&c)?;
                rows.entry(id.clone()).or_default().push(Row::Check(c));
            }
            Node::Item {
                id,
                label,
                accel,
                enabled,
                checked: None,
            } => {
                let i = item(app, id, label, accel.as_deref(), *enabled)?;
                sub.append(&i)?;
                rows.entry(id.clone()).or_default().push(Row::Plain(i));
            }
        }
    }
    Ok(())
}

/// The window's first menu becomes the application menu (with the system's Services, Hide and Quit after its rows),
/// Edit follows the second (File), Window comes before the last (Help), which also carries the version.
fn assemble(app: &AppHandle, menus: &[Top], rows: &mut HashMap<String, Vec<Row>>) -> tauri::Result<Menu<Wry>> {
    let bar = Menu::new(app)?;
    let last = menus.len().saturating_sub(1);
    for (i, top) in menus.iter().enumerate() {
        if i == last && i > 1 {
            bar.append(&window_menu(app)?)?;
        }
        let sub = Submenu::new(app, &top.label, true)?;
        fill(app, &sub, &top.items, rows)?;
        if i == 0 {
            sub.append(&PredefinedMenuItem::separator(app)?)?;
            sub.append(&PredefinedMenuItem::services(app, None)?)?;
            sub.append(&PredefinedMenuItem::separator(app)?)?;
            sub.append(&PredefinedMenuItem::hide(app, None)?)?;
            sub.append(&PredefinedMenuItem::hide_others(app, None)?)?;
            sub.append(&PredefinedMenuItem::show_all(app, None)?)?;
            sub.append(&PredefinedMenuItem::separator(app)?)?;
            sub.append(&quit_item(app)?)?;
        } else if i == last {
            sub.append(&PredefinedMenuItem::separator(app)?)?;
            let version = format!("FormREC v{}", env!("CARGO_PKG_VERSION"));
            sub.append(
                &MenuItemBuilder::with_id("app:version", version)
                    .enabled(false)
                    .build(app)?,
            )?;
            #[cfg(target_os = "macos")]
            sub.set_as_help_menu_for_nsapp()?;
        }
        bar.append(&sub)?;
        if i == 1 {
            bar.append(&edit_menu(app)?)?;
        }
    }
    Ok(bar)
}

/// The window's menu list becomes the system menu. Nothing on Linux and Windows, where the in-window bar stays.
#[tauri::command]
pub fn menu_set(app: AppHandle, rows: tauri::State<'_, Rows>, menus: Vec<Top>) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    let mut found = HashMap::new();
    let bar = assemble(&app, &menus, &mut found).map_err(|e| e.to_string())?;
    app.set_menu(bar).map_err(|e| e.to_string())?;
    if let Ok(mut held) = rows.0.lock() {
        *held = found;
    }
    Ok(())
}

/// Enabled and tick states the window sends a moment after they change.
#[tauri::command]
pub fn menu_state(rows: tauri::State<'_, Rows>, states: Vec<ItemState>) {
    let Ok(held) = rows.0.lock() else {
        return;
    };
    for s in states {
        for row in held.get(&s.id).into_iter().flatten() {
            match row {
                Row::Plain(i) => {
                    let _ = i.set_enabled(s.enabled);
                }
                Row::Check(c) => {
                    let _ = c.set_enabled(s.enabled);
                    if let Some(on) = s.checked {
                        let _ = c.set_checked(on);
                    }
                }
            }
        }
    }
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let app_menu = SubmenuBuilder::new(app, "FormREC")
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&quit_item(app)?)
        .build()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu(app)?, &window_menu(app)?])
        .build()
}

pub fn handle<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    if event.id().as_ref() == QUIT {
        crate::close_guard::quit(app);
        return;
    }
    let Some(id) = event.id().as_ref().strip_prefix(CMD) else {
        return;
    };
    if id == "help.browser" {
        crate::install_browser(app);
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // The id came from the window's own list; serialised as a JSON string it is a safe script literal.
    let js = format!(
        "window.dispatchEvent(new CustomEvent('formrec:menu', {{ detail: {} }}))",
        serde_json::Value::String(id.to_string())
    );
    let _ = window.eval(js);
    let _ = window.set_focus();
}
