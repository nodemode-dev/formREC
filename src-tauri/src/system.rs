//! Tidying the desktop for a take (R1-50) and quieting notifications (R1-51), where the operating system lets an app
//! do it, and saying how to do it by hand where it does not. Each change is undone when the take ends, and only what
//! FormRec changed is put back (a setting that was already on stays on).
//!
//! - macOS: desktop icons through Finder's `CreateDesktop` default (Finder restarts, a second); the menu bar and Dock
//!   auto-hide through System Events' dock preferences (macOS asks once to let FormRec control System Events).
//!   Focus has no public API: FormRec runs the Shortcuts named "FormRec Focus On" and "FormRec Focus Off" when the
//!   person made them (Shortcuts app, one "Set Focus" action each), else it says how.
//! - Linux (GNOME): notifications through `org.gnome.desktop.notifications show-banners`; the top bar and desktop
//!   icons depend on the shell's extensions, so FormRec says how.
//! - Windows: neither has a public API (Focus assist / Do not disturb, desktop icons, taskbar auto-hide), so FormRec
//!   says where each is in Settings.
//!
//! The plans are data (`Probe`, `Step`) so they are unit tested on any platform; `apply` and `undo` run them.

use std::process::Command;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    Mac,
    Windows,
    Linux,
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

/// One setting FormRec can change: how to read it, the value that means "already as wanted", how to set and undo it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    pub what: &'static str,
    pub read: Vec<String>,
    /// The read's trimmed output when the setting is already as the take wants it.
    pub already: &'static str,
    pub set: Vec<Vec<String>>,
    pub undo: Vec<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub steps: Vec<Step>,
    /// What the person can do by hand, for what the plan cannot.
    pub guidance: &'static str,
}

fn v(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|s| s.to_string()).collect()
}

fn osa(script: &str) -> Vec<String> {
    v(&["osascript", "-e", script])
}

pub fn hide_plan(os: Os) -> Plan {
    match os {
        Os::Mac => Plan {
            steps: vec![
                Step {
                    what: "desktop icons",
                    read: v(&["defaults", "read", "com.apple.finder", "CreateDesktop"]),
                    already: "0",
                    set: vec![
                        v(&["defaults", "write", "com.apple.finder", "CreateDesktop", "-bool", "false"]),
                        v(&["killall", "Finder"]),
                    ],
                    undo: vec![
                        v(&["defaults", "delete", "com.apple.finder", "CreateDesktop"]),
                        v(&["killall", "Finder"]),
                    ],
                },
                Step {
                    what: "menu bar",
                    read: osa("tell application \"System Events\" to get autohide menu bar of dock preferences"),
                    already: "true",
                    set: vec![osa(
                        "tell application \"System Events\" to set autohide menu bar of dock preferences to true",
                    )],
                    undo: vec![osa(
                        "tell application \"System Events\" to set autohide menu bar of dock preferences to false",
                    )],
                },
                Step {
                    what: "Dock",
                    read: osa("tell application \"System Events\" to get autohide of dock preferences"),
                    already: "true",
                    set: vec![osa("tell application \"System Events\" to set autohide of dock preferences to true")],
                    undo: vec![osa("tell application \"System Events\" to set autohide of dock preferences to false")],
                },
            ],
            guidance: "Widgets on the desktop: Control-click the desktop, Edit Widgets, and remove them, or turn off Show Widgets in System Settings, Desktop & Dock.",
        },
        Os::Windows => Plan {
            steps: vec![],
            guidance: "Windows has no setting an app may change for this. Desktop icons: right-click the desktop, View, and clear Show desktop icons. Taskbar: Settings, Personalization, Taskbar, Taskbar behaviors, Automatically hide the taskbar.",
        },
        Os::Linux => Plan {
            steps: vec![],
            guidance: "Desktops differ: on GNOME the top bar stays, and desktop icons come from an extension you can turn off in Extensions; on KDE Plasma, right-click the panel to make it auto-hide. Recording one window instead of the whole screen leaves all of it out.",
        },
    }
}

pub fn quiet_plan(os: Os) -> Plan {
    match os {
        Os::Mac => Plan {
            steps: vec![Step {
                what: "Focus",
                read: v(&["shortcuts", "list"]),
                // Never "already": the step only runs when the person made the shortcut (see `runnable`).
                already: "\u{0}",
                set: vec![v(&["shortcuts", "run", "FormRec Focus On"])],
                undo: vec![v(&["shortcuts", "run", "FormRec Focus Off"])],
            }],
            guidance: "macOS gives apps no Focus switch. In the Shortcuts app make two shortcuts, FormRec Focus On and FormRec Focus Off, each with one Set Focus action (Do Not Disturb, on or off); FormRec runs them around a take. Or turn on Do Not Disturb in Control Center.",
        },
        Os::Windows => Plan {
            steps: vec![],
            guidance: "Windows gives apps no Do not disturb switch. Turn it on in Settings, System, Notifications, or from the notification center; Windows 11 can also turn it on by itself when you share or record your screen (Settings, System, Notifications, Turn on do not disturb automatically).",
        },
        Os::Linux => Plan {
            steps: vec![Step {
                what: "notification banners",
                read: v(&["gsettings", "get", "org.gnome.desktop.notifications", "show-banners"]),
                already: "false",
                set: vec![v(&["gsettings", "set", "org.gnome.desktop.notifications", "show-banners", "false"])],
                undo: vec![v(&["gsettings", "set", "org.gnome.desktop.notifications", "show-banners", "true"])],
            }],
            guidance: "On GNOME FormRec turns notification banners off for the take. On other desktops, turn on Do Not Disturb from the notification area.",
        },
    }
}

/// Whether a step should run given what its read printed (None: the read failed, so the setting is not there).
pub fn runnable(step: &Step, read: Option<&str>) -> bool {
    let Some(out) = read else {
        // Finder's CreateDesktop is unset (the read fails) when icons show, the usual case.
        return step.what == "desktop icons";
    };
    if step.what == "Focus" {
        return out.lines().any(|l| l.trim() == "FormRec Focus On");
    }
    out.trim() != step.already
}

fn run(argv: &[String]) -> Option<String> {
    let (program, args) = argv.split_first()?;
    let out = Command::new(program).args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Applies a plan; returns what changed (to undo later) and the names of what changed.
pub fn apply(plan: &Plan) -> (Vec<Step>, Vec<&'static str>) {
    let mut changed = Vec::new();
    for step in &plan.steps {
        let read = run(&step.read);
        if !runnable(step, read.as_deref()) {
            continue;
        }
        if step.set.iter().all(|c| run(c).is_some()) {
            changed.push(step.clone());
        }
    }
    let names = changed.iter().map(|s| s.what).collect();
    (changed, names)
}

pub fn undo(changed: &[Step]) {
    for step in changed.iter().rev() {
        for c in &step.undo {
            let _ = run(c);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_platform_has_guidance_and_mac_and_gnome_have_steps() {
        for os in [Os::Mac, Os::Windows, Os::Linux] {
            assert!(!hide_plan(os).guidance.is_empty());
            assert!(!quiet_plan(os).guidance.is_empty());
        }
        assert_eq!(hide_plan(Os::Mac).steps.len(), 3);
        assert!(hide_plan(Os::Windows).steps.is_empty());
        assert_eq!(quiet_plan(Os::Linux).steps[0].read[0], "gsettings");
    }

    #[test]
    fn a_setting_already_as_wanted_is_left_alone() {
        let plan = hide_plan(Os::Mac);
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
    fn focus_runs_only_when_the_person_made_the_shortcut() {
        let step = &quiet_plan(Os::Mac).steps[0];
        assert!(runnable(step, Some("Other\nFormRec Focus On\nFormRec Focus Off\n")));
        assert!(!runnable(step, Some("Other\n")));
        assert!(!runnable(step, None));
    }
}
