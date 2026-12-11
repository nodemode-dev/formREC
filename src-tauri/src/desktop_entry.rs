//! Linux AppImage: the app adds itself to the applications menu, with its icons, the first time it starts, and keeps the
//! entry pointing at the AppImage when the file moves. The deb and rpm install their own entry, so this does nothing there.
//! The person can remove the entry and turn this off at any time (Settings); the choice is a file in the config folder.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, State};

pub struct Spec {
    pub id: &'static str,
    pub name: &'static str,
    pub comment: &'static str,
    pub categories: &'static str,
}

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    None,
    Added,
    Updated,
    Kept,
    Off,
    Failed,
}

#[derive(Default)]
pub struct DesktopEntry(Mutex<Option<Outcome>>);

#[derive(Serialize)]
pub struct Status {
    outcome: Outcome,
    appimage: bool,
    enabled: bool,
    path: String,
}

const OFF: &str = "desktop-entry-off";

fn data_home() -> Option<PathBuf> {
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("share")))
}

fn entry_file(spec: &Spec) -> Option<PathBuf> {
    data_home().map(|dir| dir.join("applications").join(format!("{}.desktop", spec.id)))
}

fn off_file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(OFF))
}

fn appimage() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
}

fn quoted(path: &Path) -> String {
    let text = path.to_string_lossy();
    format!(
        "\"{}\"",
        text.replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('`', "\\`")
            .replace('$', "\\$")
    )
}

fn contents(spec: &Spec, image: &Path, wm_class: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName={}\nComment={}\nExec={} %U\nTryExec={}\nIcon={}\nCategories={}\nStartupWMClass={}\nTerminal=false\nX-FormAI-AppImage={}\n",
        spec.name, spec.comment, quoted(image), image.to_string_lossy(), spec.id, spec.categories, wm_class, image.to_string_lossy()
    )
}

fn copy_icons(spec: &Spec) {
    let (Some(appdir), Some(data)) = (std::env::var_os("APPDIR").map(PathBuf::from), data_home()) else {
        return;
    };
    let hicolor = appdir.join("usr").join("share").join("icons").join("hicolor");
    let Ok(sizes) = std::fs::read_dir(&hicolor) else { return };
    for size in sizes.flatten() {
        let apps = size.path().join("apps");
        let Ok(files) = std::fs::read_dir(&apps) else { continue };
        let Some(icon) = files
            .flatten()
            .map(|f| f.path())
            .find(|p| p.extension().is_some_and(|e| e == "png"))
        else {
            continue;
        };
        let target = data.join("icons").join("hicolor").join(size.file_name()).join("apps");
        if std::fs::create_dir_all(&target).is_ok() {
            let _ = std::fs::copy(&icon, target.join(format!("{}.png", spec.id)));
        }
    }
}

fn refresh_menus() {
    if let Some(dir) = data_home().map(|d| d.join("applications")) {
        let _ = std::process::Command::new("update-desktop-database")
            .arg(dir)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
}

/// Run once at start, after system_wayland: writes or refreshes the entry and remembers what happened for the window.
pub fn sync<R: Runtime>(app: &AppHandle<R>, spec: &Spec) -> Outcome {
    let outcome = (|| {
        let Some(image) = appimage() else { return Outcome::None };
        if off_file(app).is_some_and(|p| p.exists()) {
            return Outcome::Off;
        }
        let Some(file) = entry_file(spec) else {
            return Outcome::Failed;
        };
        let wm_class = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.file_name().map(|n| n.to_string_lossy().into_owned()))
            .unwrap_or_else(|| spec.id.to_string());
        let want = contents(spec, &image, &wm_class);
        let had = std::fs::read_to_string(&file).ok();
        if had.as_deref() == Some(want.as_str()) {
            return Outcome::Kept;
        }
        let Some(dir) = file.parent() else {
            return Outcome::Failed;
        };
        if std::fs::create_dir_all(dir).is_err() || std::fs::write(&file, want).is_err() {
            return Outcome::Failed;
        }
        copy_icons(spec);
        refresh_menus();
        if had.is_some() {
            Outcome::Updated
        } else {
            Outcome::Added
        }
    })();
    if let Some(state) = app.try_state::<DesktopEntry>() {
        if let Ok(mut kept) = state.0.lock() {
            *kept = Some(outcome);
        }
    }
    outcome
}

fn remove_files(spec: &Spec) {
    if let Some(file) = entry_file(spec) {
        let _ = std::fs::remove_file(file);
    }
    if let Some(icons) = data_home().map(|d| d.join("icons").join("hicolor")) {
        if let Ok(sizes) = std::fs::read_dir(icons) {
            for size in sizes.flatten() {
                let _ = std::fs::remove_file(size.path().join("apps").join(format!("{}.png", spec.id)));
            }
        }
    }
    refresh_menus();
}

pub fn status<R: Runtime>(app: &AppHandle<R>, state: &State<'_, DesktopEntry>, spec: &Spec) -> Status {
    let outcome = state.0.lock().ok().and_then(|kept| *kept).unwrap_or(Outcome::None);
    Status {
        outcome,
        appimage: appimage().is_some(),
        enabled: !off_file(app).is_some_and(|p| p.exists()),
        path: entry_file(spec)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
    }
}

/// Turning it off removes the entry and its icons; turning it on writes them again now.
pub fn set_enabled<R: Runtime>(app: &AppHandle<R>, spec: &Spec, on: bool) -> Result<Outcome, String> {
    let off = off_file(app).ok_or("no config folder")?;
    if on {
        let _ = std::fs::remove_file(&off);
        Ok(sync(app, spec))
    } else {
        if let Some(dir) = off.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&off, b"").map_err(|e| e.to_string())?;
        remove_files(spec);
        Ok(Outcome::Off)
    }
}
