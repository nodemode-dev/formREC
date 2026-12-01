//! Tidying the desktop for a take (R1-50) and quieting notifications (R1-51), natively, and putting everything back.
//!
//! What is done per system (every command is in `hide_plan` / `quiet_plan`, which are pure data and unit tested on any
//! platform; `apply` and `undo` run them):
//!
//! Hide desktop icons
//! - macOS: `defaults write com.apple.finder CreateDesktop -bool false`, then `killall Finder` (Finder restarts); the
//!   menu bar and Dock auto-hide through System Events (macOS asks once to let FormRec control it).
//! - Windows: the `HideIcons` value (`HKCU\...\Explorer\Advanced`) through `reg.exe`, then Explorer is told through
//!   the shell's change notification, `SHChangeNotify(SHCNE_ASSOCCHANGED)`, from PowerShell.
//! - Linux: GNOME by disabling the desktop-icons extension (`gnome-extensions disable`), XFCE by
//!   `xfconf-query -c xfce4-desktop -p /desktop-icons/style -s 0`; KDE Plasma has no setting an app may change, so
//!   the plan says where it is.
//!
//! Do not disturb
//! - macOS: Focus has no public API. Apple's Shortcuts has a Set Focus action and `shortcuts run <name>` runs a
//!   shortcut from Terminal (macOS 12 and later, so 14 and 15), so FormRec runs the shortcuts "FormRec Focus On" and
//!   "FormRec Focus Off" when the person made them, and opens Shortcuts' new-shortcut editor once
//!   (`shortcuts://create-shortcut`) to make them.
//! - Windows: Windows has no documented call to toggle Do not disturb; Windows 11 stores the Settings, System,
//!   Notifications master switch at `HKCU\...\Notifications\Settings\NOC_GLOBAL_SETTING_TOASTS_ENABLED`, which FormRec
//!   sets to 0 for the take and restores. When that cannot be written, `ms-settings:notifications` is opened.
//! - Linux: GNOME `gsettings set org.gnome.desktop.notifications show-banners false`; KDE Plasma and other desktops
//!   whose notification daemon implements `org.freedesktop.Notifications.Inhibit` (Plasma does; GNOME Shell does not)
//!   get an inhibition held by a helper that keeps one session-bus connection open until the take ends (the
//!   inhibition ends with the connection, so it also ends if FormRec dies); dunst uses `dunstctl set-paused`.
//!
//! Restoring: before anything is changed, the commands that put it back are written to a state file in the app's data
//! folder (`recover` runs them at the next start if a crash or a power cut kept `undo` from running), and only what
//! FormRec changed is put back: a setting that was already as wanted is left alone.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    Mac,
    Windows,
    Linux,
}

/// The Linux desktop environment, from `XDG_CURRENT_DESKTOP` (a colon separated list such as `ubuntu:GNOME`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Desktop {
    Gnome,
    Kde,
    Xfce,
    Other,
}

impl Desktop {
    pub fn from_xdg(value: &str) -> Desktop {
        let lower = value.to_ascii_lowercase();
        let has = |name: &str| lower.split(':').any(|p| p == name);
        if has("kde") {
            Desktop::Kde
        } else if has("xfce") {
            Desktop::Xfce
        } else if has("gnome") || has("unity") || has("ubuntu") || has("pop") {
            Desktop::Gnome
        } else {
            Desktop::Other
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Env {
    pub os: Os,
    pub desktop: Desktop,
}

pub fn this_os() -> Os {
    if cfg!(target_os = "macos") {
        Os::Mac
    } else if cfg!(windows) {
        Os::Windows
    } else {
        Os::Linux
    }
}

pub fn this_env() -> Env {
    let desktop = if this_os() == Os::Linux {
        Desktop::from_xdg(&std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default())
    } else {
        Desktop::Other
    };
    Env { os: this_os(), desktop }
}

/// When a step should run, given what its read printed (None: the read failed, the program or setting is not there).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Wanted {
    /// The read worked and printed something other than this.
    Differs(&'static str),
    /// As `Differs`, and an unset setting (the read fails) counts too: Finder's `CreateDesktop` is unset when icons show.
    DiffersOrUnset(&'static str),
    /// The read printed a line equal to this (a list of enabled extensions, of shortcuts).
    Listed(&'static str),
    /// A registry DWORD that is not this value; an absent value counts.
    RegDword(u32),
    /// A held helper: always, when the helper starts.
    Hold,
}

/// How a step is put back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Undo {
    Fixed(Vec<Vec<String>>),
    /// The registry value as the read found it: set again, or deleted when it was absent.
    Reg {
        key: &'static str,
        name: &'static str,
    },
    /// The xfconf property as the read found it: set again, or reset when it was absent.
    Xfconf {
        channel: &'static str,
        prop: &'static str,
    },
}

/// One setting FormRec can change: how to read it, when to change it, how to change it and put it back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    pub what: &'static str,
    pub read: Vec<String>,
    pub wanted: Wanted,
    pub set: Vec<Vec<String>>,
    pub undo: Undo,
    /// A process that holds the change until it exits or its input closes (`set` is then unused).
    pub hold: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub steps: Vec<Step>,
    /// What the person can do by hand, for what the plan cannot.
    pub guidance: &'static str,
    /// A command that opens the place to set up what the plan needs once (Shortcuts, Settings), with its button label.
    pub setup: Option<(&'static str, Vec<String>)>,
}

fn v(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|s| s.to_string()).collect()
}

fn osa(script: &str) -> Vec<String> {
    v(&["osascript", "-e", script])
}

// ---------- registry and shell commands (Windows) ----------

const ADVANCED: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced";
const NOTIFY_SETTINGS: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings";

pub fn reg_query(key: &str, name: &str) -> Vec<String> {
    v(&["reg", "query", key, "/v", name])
}

pub fn reg_set(key: &str, name: &str, value: u32) -> Vec<String> {
    v(&[
        "reg",
        "add",
        key,
        "/v",
        name,
        "/t",
        "REG_DWORD",
        "/d",
        &value.to_string(),
        "/f",
    ])
}

pub fn reg_delete(key: &str, name: &str) -> Vec<String> {
    v(&["reg", "delete", key, "/v", name, "/f"])
}

/// The DWORD in `reg query` output (`    HideIcons    REG_DWORD    0x1`), None when absent or another type.
pub fn parse_reg_dword(output: &str, name: &str) -> Option<u32> {
    output.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        (words.next()? == name && words.next()? == "REG_DWORD")
            .then(|| words.next())
            .flatten()
            .and_then(|n| u32::from_str_radix(n.trim_start_matches("0x"), 16).ok())
    })
}

/// Tells Explorer the shell's state changed: `SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, NULL, NULL)`, called
/// from PowerShell because the app itself links no Win32 shell code.
pub fn shell_refresh() -> Vec<String> {
    v(&[
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -Namespace FormRec -Name Shell -MemberDefinition '[DllImport(\"shell32.dll\")] public static extern void SHChangeNotify(int e, int f, System.IntPtr a, System.IntPtr b);'; [FormRec.Shell]::SHChangeNotify(0x08000000, 0, [System.IntPtr]::Zero, [System.IntPtr]::Zero)",
    ])
}

/// A session-bus connection that holds `org.freedesktop.Notifications.Inhibit` until its input closes. It prints the
/// cookie when the call worked and exits (printing nothing) when the daemon has no Inhibit or no bus is there.
pub const INHIBIT_SCRIPT: &str = "import sys\nfrom gi.repository import Gio, GLib\nc = Gio.bus_get_sync(Gio.BusType.SESSION, None)\nr = c.call_sync('org.freedesktop.Notifications', '/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'Inhibit', GLib.Variant('(ssa{sv})', ('FormREC', 'Recording a take', {})), GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 2000, None)\nprint(r.unpack()[0], flush=True)\nsys.stdin.read()\n";

/// The same call by hand (what the helper script does), kept to check the script names the documented method.
#[cfg(test)]
pub fn inhibit_call() -> Vec<String> {
    v(&[
        "gdbus",
        "call",
        "--session",
        "--dest",
        "org.freedesktop.Notifications",
        "--object-path",
        "/org/freedesktop/Notifications",
        "--method",
        "org.freedesktop.Notifications.Inhibit",
        "FormREC",
        "Recording a take",
        "{}",
    ])
}

// ---------- the plans ----------

fn gnome_extension(uuid: &'static str) -> Step {
    Step {
        what: "desktop icons",
        read: v(&["gnome-extensions", "list", "--enabled"]),
        wanted: Wanted::Listed(uuid),
        set: vec![v(&["gnome-extensions", "disable", uuid])],
        undo: Undo::Fixed(vec![v(&["gnome-extensions", "enable", uuid])]),
        hold: None,
    }
}

/// The desktop-icons extensions GNOME desktops ship: Ubuntu's Desktop Icons NG (two builds), Pop and older GNOME's.
pub const GNOME_ICON_EXTENSIONS: &[&str] = &[
    "ding@rastersoft.com",
    "gtk4-ding@smedius.gitlab.com",
    "desktop-icons@csoriano",
    "desktop-icons@gnome-shell-extensions.gcampax.github.com",
];

pub fn hide_plan(env: Env) -> Plan {
    match env.os {
        Os::Mac => Plan {
            steps: vec![
                Step {
                    what: "desktop icons",
                    read: v(&["defaults", "read", "com.apple.finder", "CreateDesktop"]),
                    wanted: Wanted::DiffersOrUnset("0"),
                    set: vec![
                        v(&["defaults", "write", "com.apple.finder", "CreateDesktop", "-bool", "false"]),
                        v(&["killall", "Finder"]),
                    ],
                    undo: Undo::Fixed(vec![
                        v(&["defaults", "delete", "com.apple.finder", "CreateDesktop"]),
                        v(&["killall", "Finder"]),
                    ]),
                    hold: None,
                },
                Step {
                    what: "menu bar",
                    read: osa("tell application \"System Events\" to get autohide menu bar of dock preferences"),
                    wanted: Wanted::Differs("true"),
                    set: vec![osa(
                        "tell application \"System Events\" to set autohide menu bar of dock preferences to true",
                    )],
                    undo: Undo::Fixed(vec![osa(
                        "tell application \"System Events\" to set autohide menu bar of dock preferences to false",
                    )]),
                    hold: None,
                },
                Step {
                    what: "Dock",
                    read: osa("tell application \"System Events\" to get autohide of dock preferences"),
                    wanted: Wanted::Differs("true"),
                    set: vec![osa("tell application \"System Events\" to set autohide of dock preferences to true")],
                    undo: Undo::Fixed(vec![osa(
                        "tell application \"System Events\" to set autohide of dock preferences to false",
                    )]),
                    hold: None,
                },
            ],
            guidance: "Widgets on the desktop: Control-click the desktop, Edit Widgets, and remove them, or turn off Show Widgets in System Settings, Desktop & Dock.",
            setup: None,
        },
        Os::Windows => Plan {
            steps: vec![Step {
                what: "desktop icons",
                read: reg_query(ADVANCED, "HideIcons"),
                wanted: Wanted::RegDword(1),
                set: vec![reg_set(ADVANCED, "HideIcons", 1), shell_refresh()],
                undo: Undo::Reg { key: ADVANCED, name: "HideIcons" },
                hold: None,
            }],
            guidance: "Taskbar: Settings, Personalization, Taskbar, Taskbar behaviors, Automatically hide the taskbar. If the icons stay, right-click the desktop, View, and clear Show desktop icons.",
            setup: None,
        },
        Os::Linux => match env.desktop {
            Desktop::Gnome => Plan {
                steps: GNOME_ICON_EXTENSIONS.iter().copied().map(gnome_extension).collect(),
                guidance: "On GNOME the top bar stays; recording one window instead of the whole screen leaves it out. If your desktop has no desktop-icons extension, there are no icons to hide.",
                setup: None,
            },
            Desktop::Xfce => Plan {
                steps: vec![Step {
                    what: "desktop icons",
                    read: v(&["xfconf-query", "-c", "xfce4-desktop", "-p", "/desktop-icons/style"]),
                    wanted: Wanted::DiffersOrUnset("0"),
                    set: vec![v(&[
                        "xfconf-query",
                        "-c",
                        "xfce4-desktop",
                        "-p",
                        "/desktop-icons/style",
                        "-n",
                        "-t",
                        "int",
                        "-s",
                        "0",
                    ])],
                    undo: Undo::Xfconf { channel: "xfce4-desktop", prop: "/desktop-icons/style" },
                    hold: None,
                }],
                guidance: "The XFCE panel can be set to hide itself in Settings, Panel, Display, Automatically show and hide the panel.",
                setup: None,
            },
            Desktop::Kde => Plan {
                steps: vec![],
                guidance: "KDE Plasma gives apps no setting for this: right-click the desktop, Configure Desktop and Wallpaper, Icons, and turn off the icons (or use Show Desktop Icons in the desktop's menu), and right-click the panel, Enter Edit Mode, to make it auto-hide. Recording one window leaves all of it out.",
                setup: None,
            },
            Desktop::Other => Plan {
                steps: vec![],
                guidance: "This desktop has no setting FormREC knows to change: hide its desktop icons and panel by hand, or record one window instead of the whole screen.",
                setup: None,
            },
        },
    }
}

fn hold_inhibit() -> Step {
    Step {
        what: "notifications (held Inhibit)",
        read: v(&["python3", "-c", "import gi"]),
        wanted: Wanted::Hold,
        set: vec![],
        undo: Undo::Fixed(vec![]),
        hold: Some(v(&["python3", "-c", INHIBIT_SCRIPT])),
    }
}

pub fn quiet_plan(env: Env) -> Plan {
    match env.os {
        Os::Mac => Plan {
            steps: vec![Step {
                what: "Focus",
                read: v(&["shortcuts", "list"]),
                wanted: Wanted::Listed("FormRec Focus On"),
                set: vec![v(&["shortcuts", "run", "FormRec Focus On"])],
                undo: Undo::Fixed(vec![v(&["shortcuts", "run", "FormRec Focus Off"])]),
                hold: None,
            }],
            guidance: "macOS gives apps no Focus switch, but Shortcuts can set one. Choose Set up Focus, and in the Shortcuts window make two shortcuts, FormRec Focus On and FormRec Focus Off, each with one Set Focus action (Do Not Disturb, turn on or off); FormREC runs them around a take. Or turn on Do Not Disturb in Control Center.",
            setup: Some(("Set up Focus", v(&["open", "shortcuts://create-shortcut"]))),
        },
        Os::Windows => Plan {
            steps: vec![Step {
                what: "notifications",
                read: reg_query(NOTIFY_SETTINGS, "NOC_GLOBAL_SETTING_TOASTS_ENABLED"),
                wanted: Wanted::RegDword(0),
                set: vec![reg_set(NOTIFY_SETTINGS, "NOC_GLOBAL_SETTING_TOASTS_ENABLED", 0)],
                undo: Undo::Reg { key: NOTIFY_SETTINGS, name: "NOC_GLOBAL_SETTING_TOASTS_ENABLED" },
                hold: None,
            }],
            guidance: "FormREC turns the Notifications switch (Settings, System, Notifications) off for the take and back on after. If it cannot, turn on Do not disturb there, or from the notification center; Windows 11 can also turn it on by itself while you share your screen (Settings, System, Notifications, Turn on do not disturb automatically).",
            setup: Some(("Open notification settings", v(&["cmd", "/C", "start", "", "ms-settings:notifications"]))),
        },
        Os::Linux => match env.desktop {
            Desktop::Gnome => Plan {
                steps: vec![Step {
                    what: "notification banners",
                    read: v(&["gsettings", "get", "org.gnome.desktop.notifications", "show-banners"]),
                    wanted: Wanted::Differs("false"),
                    set: vec![v(&["gsettings", "set", "org.gnome.desktop.notifications", "show-banners", "false"])],
                    undo: Undo::Fixed(vec![v(&[
                        "gsettings",
                        "set",
                        "org.gnome.desktop.notifications",
                        "show-banners",
                        "true",
                    ])]),
                    hold: None,
                }],
                guidance: "FormREC turns notification banners off for the take and back on after (GNOME, Settings, Notifications, Do Not Disturb is the same switch).",
                setup: None,
            },
            _ => Plan {
                steps: vec![
                    hold_inhibit(),
                    Step {
                        what: "dunst",
                        read: v(&["dunstctl", "is-paused"]),
                        wanted: Wanted::Differs("true"),
                        set: vec![v(&["dunstctl", "set-paused", "true"])],
                        undo: Undo::Fixed(vec![v(&["dunstctl", "set-paused", "false"])]),
                        hold: None,
                    },
                ],
                guidance: "FormREC asks the notification daemon to hold notifications (the freedesktop Inhibit call, which KDE Plasma answers) for the take. If yours does not, turn on Do Not Disturb from the notification area.",
                setup: None,
            },
        },
    }
}

/// The step's undo commands, given what its read printed before the change (None: the read failed).
pub fn undo_commands(step: &Step, prior: Option<&str>) -> Vec<Vec<String>> {
    match &step.undo {
        Undo::Fixed(cmds) => cmds.clone(),
        Undo::Reg { key, name } => match prior.and_then(|p| parse_reg_dword(p, name)) {
            Some(n) => vec![reg_set(key, name, n)],
            None => vec![reg_delete(key, name)],
        },
        Undo::Xfconf { channel, prop } => match prior.map(str::trim).and_then(|p| p.parse::<i64>().ok()) {
            Some(n) => vec![v(&["xfconf-query", "-c", channel, "-p", prop, "-s", &n.to_string()])],
            None => vec![v(&["xfconf-query", "-c", channel, "-p", prop, "-r"])],
        },
    }
}

/// Whether a step should run given what its read printed (None: the read failed, so the setting is not there).
pub fn runnable(step: &Step, read: Option<&str>) -> bool {
    match (&step.wanted, read) {
        (Wanted::Hold, _) => read.is_some(),
        (Wanted::DiffersOrUnset(_), None) => true,
        (_, None) => matches!(step.wanted, Wanted::RegDword(_)),
        (Wanted::Differs(a) | Wanted::DiffersOrUnset(a), Some(out)) => out.trim() != *a,
        (Wanted::Listed(item), Some(out)) => out.lines().any(|l| l.trim() == *item),
        (Wanted::RegDword(want), Some(out)) => parse_reg_dword(out, step.read.last().map_or("", |s| s)) != Some(*want),
    }
}

// ---------- running ----------

/// A command for a program of the person's system (gsettings, xfconf-query, dunstctl, python3). Inside an AppImage
/// the launcher points GSETTINGS_SCHEMA_DIR, GIO_MODULE_DIR, GI_TYPELIB_PATH, XDG_DATA_DIRS and others at the bundle's
/// copies; a system program that inherits them reads the bundle's schemas (no GNOME notification schema) and the
/// bundle's GIO modules (no dconf, so a setting is kept in memory and lost), so those are taken out of its environment.
pub fn system_command(program: &str) -> Command {
    let mut command = Command::new(program);
    let Some(appdir) = std::env::var_os("APPDIR").map(|v| v.to_string_lossy().into_owned()) else {
        return command;
    };
    for (name, value) in std::env::vars() {
        let in_bundle = |part: &str| part.starts_with(&appdir);
        if matches!(name.as_str(), "XDG_DATA_DIRS" | "LD_LIBRARY_PATH" | "PATH") {
            let kept: Vec<&str> = value.split(':').filter(|p| !in_bundle(p)).collect();
            command.env(&name, kept.join(":"));
        } else if name != "APPDIR" && name != "PWD" && value.contains(&appdir) {
            // GSETTINGS_SCHEMA_DIR, GIO_MODULE_DIR, GI_TYPELIB_PATH, GTK_*, PYTHONHOME, PYTHONPATH, PERLLIB, QT_PLUGIN_PATH.
            command.env_remove(&name);
        }
    }
    command
}

fn run(argv: &[String]) -> Option<String> {
    let (program, args) = argv.split_first()?;
    let out = system_command(program).args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// What was changed, with the commands that put it back (this is also what the state file holds).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Applied {
    pub what: String,
    pub undo: Vec<Vec<String>>,
}

#[derive(Serialize, Deserialize)]
struct State {
    formrec: u8,
    applied: Vec<Applied>,
}

/// A held helper process; dropping it closes its input, which ends what it holds.
pub struct Hold {
    what: &'static str,
    child: Child,
}

#[derive(Default)]
pub struct Session {
    pub applied: Vec<Applied>,
    holds: Vec<Hold>,
}

impl Session {
    pub fn names(&self) -> Vec<&str> {
        self.applied
            .iter()
            .map(|a| a.what.as_str())
            .chain(self.holds.iter().map(|h| h.what))
            .collect()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.applied.is_empty() && self.holds.is_empty()
    }
}

/// The state file for `kind` ("hide" or "quiet") in the app's data folder.
pub fn state_path(dir: &Path, kind: &str) -> PathBuf {
    dir.join(format!("tidy-{kind}.json"))
}

fn write_state(path: &Path, applied: &[Applied]) -> std::io::Result<()> {
    if applied.is_empty() {
        return forget(path);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    let state = State {
        formrec: 1,
        applied: applied.to_vec(),
    };
    let tmp = path.with_extension("json.tmp");
    let mut file = std::fs::File::create(&tmp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(serde_json::to_string(&state).unwrap_or_default().as_bytes())?;
    file.sync_all()?;
    std::fs::rename(&tmp, path)
}

fn forget(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Starts a helper and waits for the first line it prints (its "I hold it" signal); None when it exits or stays silent.
fn spawn_hold(argv: &[String], wait: Duration) -> Option<Child> {
    let (program, args) = argv.split_first()?;
    let mut child = system_command(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send(line);
    });
    match rx.recv_timeout(wait) {
        Ok(line) if !line.trim().is_empty() => Some(child),
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            None
        }
    }
}

/// Applies a plan. The commands that undo it are saved to `state` first, so a crash cannot leave the change behind.
pub fn apply(plan: &Plan, state: &Path) -> Session {
    let mut pending: Vec<(&Step, Applied)> = Vec::new();
    let mut holds = Vec::new();
    for step in &plan.steps {
        let read = run(&step.read);
        if !runnable(step, read.as_deref()) {
            continue;
        }
        if let Some(argv) = &step.hold {
            if let Some(child) = spawn_hold(argv, Duration::from_millis(2500)) {
                holds.push(Hold { what: step.what, child });
            }
            continue;
        }
        let undo = undo_commands(step, read.as_deref());
        pending.push((
            step,
            Applied {
                what: step.what.to_string(),
                undo,
            },
        ));
    }
    let all: Vec<Applied> = pending.iter().map(|(_, a)| a.clone()).collect();
    if write_state(state, &all).is_err() {
        // Without a record that survives a crash nothing is changed: a failed change is better than a stuck one.
        return Session {
            applied: Vec::new(),
            holds,
        };
    }
    let done: Vec<Applied> = pending
        .into_iter()
        .filter(|(step, _)| step.set.iter().all(|c| run(c).is_some()))
        .map(|(_, a)| a)
        .collect();
    // A step whose change failed halfway is still put back by `undo`; the state keeps every attempted step until then.
    Session {
        applied: if done.len() == all.len() { done } else { all },
        holds,
    }
}

fn run_undo(applied: &[Applied]) {
    for step in applied.iter().rev() {
        for c in &step.undo {
            let _ = run(c);
        }
    }
}

/// Puts everything back and forgets the state.
pub fn undo(session: Session, state: &Path) {
    for mut hold in session.holds {
        drop(hold.child.stdin.take());
        let _ = hold.child.kill();
        let _ = hold.child.wait();
    }
    run_undo(&session.applied);
    let _ = forget(state);
}

/// At start: a state file left by a take that never ended (a crash, a power cut) is undone. Returns what was put back.
pub fn recover(state: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(state) else {
        return Vec::new();
    };
    let found: Option<State> = serde_json::from_str(&text).ok().filter(|s: &State| s.formrec == 1);
    let names = found
        .as_ref()
        .map_or_else(Vec::new, |s| s.applied.iter().map(|a| a.what.clone()).collect());
    if let Some(s) = found {
        run_undo(&s.applied);
    }
    let _ = forget(state);
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAC: Env = Env {
        os: Os::Mac,
        desktop: Desktop::Other,
    };
    const WIN: Env = Env {
        os: Os::Windows,
        desktop: Desktop::Other,
    };
    const GNOME: Env = Env {
        os: Os::Linux,
        desktop: Desktop::Gnome,
    };
    const KDE: Env = Env {
        os: Os::Linux,
        desktop: Desktop::Kde,
    };
    const XFCE: Env = Env {
        os: Os::Linux,
        desktop: Desktop::Xfce,
    };

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("formrec-system-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_desktop_comes_from_the_xdg_list() {
        assert_eq!(Desktop::from_xdg("ubuntu:GNOME"), Desktop::Gnome);
        assert_eq!(Desktop::from_xdg("KDE"), Desktop::Kde);
        assert_eq!(Desktop::from_xdg("XFCE"), Desktop::Xfce);
        assert_eq!(Desktop::from_xdg("sway"), Desktop::Other);
        assert_eq!(Desktop::from_xdg(""), Desktop::Other);
    }

    #[test]
    fn macos_hides_icons_with_finder_defaults_then_restarts_finder() {
        let icons = &hide_plan(MAC).steps[0];
        assert_eq!(
            icons.set[0],
            v(&[
                "defaults",
                "write",
                "com.apple.finder",
                "CreateDesktop",
                "-bool",
                "false"
            ])
        );
        assert_eq!(icons.set[1], v(&["killall", "Finder"]));
        assert_eq!(
            undo_commands(icons, None),
            vec![
                v(&["defaults", "delete", "com.apple.finder", "CreateDesktop"]),
                v(&["killall", "Finder"])
            ]
        );
        assert_eq!(hide_plan(MAC).steps.len(), 3);
    }

    #[test]
    fn a_setting_already_as_wanted_is_left_alone() {
        let plan = hide_plan(MAC);
        let icons = &plan.steps[0];
        assert!(runnable(icons, None), "unset CreateDesktop means icons show");
        assert!(!runnable(icons, Some("0\n")));
        assert!(runnable(icons, Some("1\n")));
        let menu = &plan.steps[1];
        assert!(!runnable(menu, Some("true\n")));
        assert!(runnable(menu, Some("false\n")));
        assert!(!runnable(menu, None), "System Events refused: nothing to undo later");
    }

    #[test]
    fn macos_focus_runs_the_shortcuts_only_when_the_person_made_them_and_offers_to_make_them() {
        let plan = quiet_plan(MAC);
        let step = &plan.steps[0];
        assert_eq!(step.set[0], v(&["shortcuts", "run", "FormRec Focus On"]));
        assert_eq!(
            undo_commands(step, None)[0],
            v(&["shortcuts", "run", "FormRec Focus Off"])
        );
        assert!(runnable(step, Some("Other\nFormRec Focus On\nFormRec Focus Off\n")));
        assert!(!runnable(step, Some("Other\n")));
        assert!(!runnable(step, None));
        assert_eq!(plan.setup.unwrap().1, v(&["open", "shortcuts://create-shortcut"]));
    }

    #[test]
    fn windows_hides_icons_through_the_registry_and_tells_explorer() {
        let step = &hide_plan(WIN).steps[0];
        let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced";
        assert_eq!(step.read, v(&["reg", "query", key, "/v", "HideIcons"]));
        assert_eq!(
            step.set[0],
            v(&["reg", "add", key, "/v", "HideIcons", "/t", "REG_DWORD", "/d", "1", "/f"])
        );
        assert_eq!(step.set[1][0], "powershell");
        assert!(step.set[1].last().unwrap().contains("SHChangeNotify(0x08000000"));
    }

    #[test]
    fn the_registry_value_is_put_back_as_it_was_or_deleted() {
        let step = &hide_plan(WIN).steps[0];
        let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced";
        let was_zero = format!("\r\n{key}\r\n    HideIcons    REG_DWORD    0x0\r\n\r\n");
        assert_eq!(parse_reg_dword(&was_zero, "HideIcons"), Some(0));
        assert!(runnable(step, Some(&was_zero)));
        assert_eq!(
            undo_commands(step, Some(&was_zero)),
            vec![v(&[
                "reg",
                "add",
                key,
                "/v",
                "HideIcons",
                "/t",
                "REG_DWORD",
                "/d",
                "0",
                "/f"
            ])]
        );
        assert!(runnable(step, None), "an absent value is not hidden yet");
        assert_eq!(
            undo_commands(step, None),
            vec![v(&["reg", "delete", key, "/v", "HideIcons", "/f"])]
        );
        let hidden = format!("{key}\n    HideIcons    REG_DWORD    0x1\n");
        assert!(
            !runnable(step, Some(&hidden)),
            "already hidden stays hidden and is not undone"
        );
        assert_eq!(parse_reg_dword("    Other    REG_SZ    1", "Other"), None);
    }

    #[test]
    fn windows_notifications_use_the_settings_master_switch_and_open_settings_as_the_fallback() {
        let plan = quiet_plan(WIN);
        let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings";
        assert_eq!(
            plan.steps[0].set[0],
            v(&[
                "reg",
                "add",
                key,
                "/v",
                "NOC_GLOBAL_SETTING_TOASTS_ENABLED",
                "/t",
                "REG_DWORD",
                "/d",
                "0",
                "/f"
            ])
        );
        let on = format!("{key}\n    NOC_GLOBAL_SETTING_TOASTS_ENABLED    REG_DWORD    0x1\n");
        assert_eq!(
            undo_commands(&plan.steps[0], Some(&on)),
            vec![v(&[
                "reg",
                "add",
                key,
                "/v",
                "NOC_GLOBAL_SETTING_TOASTS_ENABLED",
                "/t",
                "REG_DWORD",
                "/d",
                "1",
                "/f"
            ])]
        );
        assert_eq!(plan.setup.unwrap().1.last().unwrap(), "ms-settings:notifications");
    }

    #[test]
    fn gnome_turns_banners_off_and_disables_the_desktop_icons_extension() {
        let quiet = quiet_plan(GNOME);
        assert_eq!(
            quiet.steps[0].set[0],
            v(&[
                "gsettings",
                "set",
                "org.gnome.desktop.notifications",
                "show-banners",
                "false"
            ])
        );
        assert!(!runnable(&quiet.steps[0], Some("false\n")));
        let hide = hide_plan(GNOME);
        assert_eq!(hide.steps.len(), GNOME_ICON_EXTENSIONS.len());
        let ding = &hide.steps[0];
        assert_eq!(ding.set[0], v(&["gnome-extensions", "disable", "ding@rastersoft.com"]));
        assert_eq!(
            undo_commands(ding, None)[0],
            v(&["gnome-extensions", "enable", "ding@rastersoft.com"])
        );
        assert!(runnable(ding, Some("ding@rastersoft.com\nother@x\n")));
        assert!(!runnable(ding, Some("other@x\n")));
    }

    #[test]
    fn xfce_sets_the_icon_style_to_none_and_restores_the_old_style() {
        let step = &hide_plan(XFCE).steps[0];
        assert!(step.set[0]
            .join(" ")
            .ends_with("xfconf-query -c xfce4-desktop -p /desktop-icons/style -n -t int -s 0"));
        assert_eq!(
            undo_commands(step, Some("2\n")),
            vec![v(&[
                "xfconf-query",
                "-c",
                "xfce4-desktop",
                "-p",
                "/desktop-icons/style",
                "-s",
                "2"
            ])]
        );
        assert_eq!(
            undo_commands(step, None),
            vec![v(&[
                "xfconf-query",
                "-c",
                "xfce4-desktop",
                "-p",
                "/desktop-icons/style",
                "-r"
            ])]
        );
        assert!(!runnable(step, Some("0\n")));
    }

    #[test]
    fn kde_holds_a_freedesktop_inhibition_and_says_where_icons_are() {
        let quiet = quiet_plan(KDE);
        let hold = quiet.steps[0].hold.as_ref().unwrap();
        assert_eq!(hold[0], "python3");
        assert!(hold[2].contains("org.freedesktop.Notifications") && hold[2].contains("'Inhibit'"));
        assert_eq!(inhibit_call()[8], "org.freedesktop.Notifications.Inhibit");
        assert!(hide_plan(KDE).steps.is_empty());
        assert!(hide_plan(KDE).guidance.contains("KDE Plasma"));
    }

    #[test]
    fn every_system_has_guidance() {
        for env in [MAC, WIN, GNOME, KDE, XFCE] {
            assert!(!hide_plan(env).guidance.is_empty());
            assert!(!quiet_plan(env).guidance.is_empty());
        }
    }

    fn sh(script: &str) -> Vec<String> {
        v(&["sh", "-c", script])
    }

    #[test]
    fn the_state_is_written_before_the_change_and_removed_after_the_undo() {
        let dir = temp("state");
        let flag = dir.join("flag");
        let state = state_path(&dir, "hide");
        let plan = Plan {
            steps: vec![Step {
                what: "a flag",
                read: sh("test ! -e flag_missing_marker; echo off"),
                wanted: Wanted::Differs("on"),
                set: vec![sh(&format!(
                    "test -f {0} || {{ cat {1} > /dev/null && echo on > {0}; }}",
                    flag.display(),
                    state.display()
                ))],
                undo: Undo::Fixed(vec![sh(&format!("rm -f {}", flag.display()))]),
                hold: None,
            }],
            guidance: "",
            setup: None,
        };
        let session = apply(&plan, &state);
        assert!(
            flag.exists(),
            "the change ran, and could read the state file, so it was written first"
        );
        assert_eq!(session.names(), vec!["a flag"]);
        let text = std::fs::read_to_string(&state).unwrap();
        assert!(text.contains("rm -f"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&state).unwrap().permissions().mode() & 0o777, 0o600);
        }
        undo(session, &state);
        assert!(!flag.exists());
        assert!(!state.exists());
    }

    #[test]
    fn a_crash_is_recovered_at_the_next_start() {
        let dir = temp("recover");
        let flag = dir.join("left-behind");
        std::fs::write(&flag, "on").unwrap();
        let state = state_path(&dir, "quiet");
        write_state(
            &state,
            &[Applied {
                what: "a flag".into(),
                undo: vec![sh(&format!("rm -f {}", flag.display()))],
            }],
        )
        .unwrap();
        assert_eq!(recover(&state), vec!["a flag".to_string()]);
        assert!(!flag.exists());
        assert!(!state.exists());
        assert!(recover(&state).is_empty(), "nothing to recover twice");
    }

    #[test]
    fn a_damaged_state_file_is_dropped_not_run() {
        let dir = temp("damaged");
        let state = state_path(&dir, "hide");
        std::fs::write(
            &state,
            "{\"formrec\":2,\"applied\":[{\"what\":\"x\",\"undo\":[[\"false\"]]}]}",
        )
        .unwrap();
        assert!(recover(&state).is_empty());
        assert!(!state.exists());
    }

    #[test]
    fn a_step_that_is_not_wanted_changes_nothing_and_writes_nothing() {
        let dir = temp("idle");
        let state = state_path(&dir, "hide");
        let plan = Plan {
            steps: vec![Step {
                what: "already",
                read: sh("echo on"),
                wanted: Wanted::Differs("on"),
                set: vec![sh("exit 1")],
                undo: Undo::Fixed(vec![]),
                hold: None,
            }],
            guidance: "",
            setup: None,
        };
        assert!(apply(&plan, &state).is_empty());
        assert!(!state.exists());
    }

    #[test]
    fn a_hold_lasts_until_it_is_undone_and_a_silent_one_is_not_a_hold() {
        let dir = temp("hold");
        let state = state_path(&dir, "quiet");
        let ok = Plan {
            steps: vec![Step {
                what: "held",
                read: sh("true"),
                wanted: Wanted::Hold,
                set: vec![],
                undo: Undo::Fixed(vec![]),
                hold: Some(sh("echo 7; cat > /dev/null")),
            }],
            guidance: "",
            setup: None,
        };
        let session = apply(&ok, &state);
        assert_eq!(session.names(), vec!["held"]);
        undo(session, &state);
        let silent = Plan {
            steps: vec![Step {
                hold: Some(sh("exit 1")),
                ..ok.steps[0].clone()
            }],
            guidance: "",
            setup: None,
        };
        assert!(apply(&silent, &state).is_empty());
    }

    #[test]
    fn a_system_program_does_not_inherit_the_appimage_environment() {
        std::env::set_var("APPDIR", "/tmp/fr-appdir");
        std::env::set_var("GSETTINGS_SCHEMA_DIR", "/tmp/fr-appdir//usr/share/glib-2.0/schemas");
        std::env::set_var("XDG_DATA_DIRS", "/tmp/fr-appdir/usr/share:/usr/share");
        let out = run(&sh("echo \"[$GSETTINGS_SCHEMA_DIR][$XDG_DATA_DIRS]\"")).unwrap();
        std::env::remove_var("APPDIR");
        assert_eq!(out.trim(), "[][/usr/share]");
    }
}
