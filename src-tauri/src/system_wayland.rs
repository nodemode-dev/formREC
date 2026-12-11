//! Linux AppImage: the window uses the system's Wayland libraries, not the copies the AppImage carries (FormVis #47).
//!
//! The AppImage bundles libwayland-client, -cursor, -egl and -server from the machine it was built on. The system's
//! Mesa EGL driver loads libwayland-client as well, on X11 too, and on a newer system it needs the newer copy: with the
//! bundled one found first, WebKitGTK stops with "Could not create default EGL display: EGL_BAD_PARAMETER". libwayland
//! keeps its ABI, so the system's copy serves a program built against an older one. The loader reads LD_PRELOAD only
//! as a program starts, so the window starts itself once more with the system's copies in LD_PRELOAD, the same thing
//! testers did by hand. The web view's own processes inherit it. FORMREC_BUNDLED_WAYLAND=1 keeps the bundled copies.

use std::ffi::OsString;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};

const LIBRARIES: [&str; 4] = [
    "libwayland-client.so.0",
    "libwayland-cursor.so.0",
    "libwayland-egl.so.1",
    "libwayland-server.so.0",
];

/// The folders the system keeps its libraries in, the multiarch one of this processor first.
fn system_dirs() -> Vec<PathBuf> {
    let triple = match std::env::consts::ARCH {
        "x86_64" => Some("x86_64-linux-gnu"),
        "aarch64" => Some("aarch64-linux-gnu"),
        "riscv64" => Some("riscv64-linux-gnu"),
        _ => None,
    };
    let mut dirs: Vec<PathBuf> = triple
        .into_iter()
        .flat_map(|t| [Path::new("/usr/lib").join(t), Path::new("/lib").join(t)])
        .collect();
    dirs.extend(["/usr/lib64", "/usr/lib", "/lib64", "/lib", "/run/current-system/sw/lib"].map(PathBuf::from));
    dirs
}

/// True when the file is an ELF library for this processor: /usr/lib holds 32-bit copies on some 64-bit systems.
fn fits(path: &Path) -> bool {
    let machine: u16 = match std::env::consts::ARCH {
        "x86_64" => 62,
        "aarch64" => 183,
        "riscv64" => 243,
        _ => return false,
    };
    let mut head = [0u8; 20];
    let read = std::fs::File::open(path).and_then(|mut f| f.read_exact(&mut head));
    read.is_ok()
        && head[..4] == *b"\x7fELF"
        && head[4] == 2
        && head[5] == 1
        && u16::from_le_bytes([head[18], head[19]]) == machine
}

/// True when LD_PRELOAD already names a copy of this library, under any version suffix.
fn preloaded(current: &OsString, name: &str) -> bool {
    let stem = &name[..name.find(".so").map_or(name.len(), |at| at + 3)];
    current
        .as_bytes()
        .split(|b| *b == b':' || *b == b' ')
        .filter_map(|entry| Path::new(std::ffi::OsStr::from_bytes(entry)).file_name())
        .any(|file| file.as_bytes().starts_with(stem.as_bytes()))
}

/// Starts the window again with the system's Wayland libraries preloaded when it runs from an AppImage that carries
/// its own. Returns only when there is nothing to do or the new start failed; the window then goes on as it is.
pub fn use_system_wayland() {
    if std::env::var_os("FORMREC_BUNDLED_WAYLAND").is_some_and(|v| v == "1") {
        return;
    }
    let Some(appdir) = std::env::var_os("APPDIR")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
    else {
        return;
    };
    let bundled = appdir.join("usr").join("lib");
    let current = std::env::var_os("LD_PRELOAD").unwrap_or_default();
    let dirs = system_dirs();
    let add: Vec<PathBuf> = LIBRARIES
        .iter()
        .filter(|name| bundled.join(name).is_file() && !preloaded(&current, name))
        .filter_map(|name| {
            dirs.iter()
                .map(|dir| dir.join(name))
                .find(|path| !path.starts_with(&appdir) && fits(path))
        })
        .collect();
    if add.is_empty() {
        return;
    }
    let mut value = OsString::new();
    for path in &add {
        if !value.is_empty() {
            value.push(":");
        }
        value.push(path);
    }
    if !current.is_empty() {
        value.push(":");
        value.push(&current);
    }
    let Ok(exe) = std::env::current_exe() else { return };
    let mut args = std::env::args_os();
    let arg0 = args.next().unwrap_or_else(|| exe.clone().into_os_string());
    let error = std::process::Command::new(&exe)
        .arg0(arg0)
        .args(args)
        .env("LD_PRELOAD", &value)
        .exec();
    eprintln!("formrec: could not start again with the system's Wayland libraries ({error}); going on with the AppImage's own");
}
