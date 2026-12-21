//! The installed app as a command line (P-13), after form.ext's packaged.rs: `formrec-desktop mcp [args]` and
//! `formrec-desktop cli <args>` run the bundled Node (`formrec-node`) on the bundled `app/dist/src/cli.js` with the
//! arguments, standard input and output inherited, before any window exists. So an MCP client can launch the app
//! binary itself (`formrec-desktop mcp`, like `formcut-engine --mcp`), and a `formrec` command installed from
//! Settings is a two-line script that calls `formrec-desktop cli "$@"`.
//!
//! The decisions are pure functions over paths (`plan`, `launcher_script`) so they are unit tested on any platform;
//! only `command_line` and `install_command` touch the process and the disk.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const NODE: &str = if cfg!(windows) {
    "formrec-node.exe"
} else {
    "formrec-node"
};

/// What to run: the program, its arguments, and the folder to run it in (the app folder, so Node finds node_modules).
#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub dir: PathBuf,
}

/// The app's JavaScript folder for an executable at `exe`: macOS `Contents/MacOS/x` -> `Contents/Resources/app`;
/// Windows and Linux installs keep `app/` beside the executable; a Linux .deb puts resources in
/// `/usr/lib/<product>/app`. `exists` is the file test (injected for tests).
pub fn app_folder(exe: &Path, exists: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    let dir = exe.parent()?;
    let mut candidates = vec![dir.join("../Resources/app"), dir.join("app"), dir.join("resources/app")];
    if let Some(prefix) = dir.parent() {
        candidates.push(prefix.join("lib/FormREC/app"));
        candidates.push(prefix.join("lib/formrec-desktop/app"));
    }
    candidates
        .into_iter()
        .find(|c| exists(&c.join("dist").join("src").join("cli.js")))
}

/// The plan for `formrec-desktop <first> <rest...>`, or None when the first words are not `run mcp`, `mcp`, `--mcp` or
/// `cli` (then the window starts as usual). `cli` with no further argument runs `cli.js --help`.
pub fn plan(args: &[OsString], exe: &Path, exists: &dyn Fn(&Path) -> bool) -> Option<Result<Plan, String>> {
    let first = args.first()?.to_str()?;
    let run_mcp = first == "run" && args.get(1).is_some_and(|a| a == "mcp");
    let rest: Vec<OsString> = match first {
        "mcp" | "--mcp" | "run" if first != "run" || run_mcp => std::iter::once(OsString::from("mcp"))
            .chain(args[if run_mcp { 2 } else { 1 }..].iter().cloned())
            .collect(),
        "cli" if args.len() > 1 => args[1..].to_vec(),
        "cli" => vec![OsString::from("--help")],
        _ => return None,
    };
    let Some(app) = app_folder(exe, exists) else {
        return Some(Err(format!(
            "formrec-desktop: the app's files (app/dist/src/cli.js) are not beside {}",
            exe.display()
        )));
    };
    let node = exe.with_file_name(NODE);
    if !exists(&node) {
        return Some(Err(format!(
            "formrec-desktop: the bundled Node ({}) is missing",
            node.display()
        )));
    }
    let cli = app.join("dist").join("src").join("cli.js");
    let mut all = vec![cli.into_os_string()];
    all.extend(rest);
    Some(Ok(Plan {
        program: node,
        args: all,
        dir: app,
    }))
}

/// What a person or client should call: the AppImage itself when running from one, else this executable.
pub fn launcher() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok())
}

/// Runs the plan when the arguments ask for it; returns the exit code, or None to start the window.
pub fn command_line() -> Option<i32> {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let exe = std::env::current_exe().ok()?;
    let exists = |p: &Path| p.is_file();
    match plan(&args, &exe, &exists)? {
        Err(text) => {
            eprintln!("{text}");
            Some(1)
        }
        Ok(plan) => {
            let mut command = Command::new(&plan.program);
            command.args(&plan.args).current_dir(&plan.dir);
            if let Some(path) = launcher() {
                command.env("FORMREC_LAUNCHER", path);
            }
            Some(run(command))
        }
    }
}

#[cfg(unix)]
fn run(mut command: Command) -> i32 {
    use std::os::unix::process::CommandExt;
    let err = command.exec();
    eprintln!("formrec-desktop: the bundled Node could not start: {err}");
    1
}

#[cfg(not(unix))]
fn run(mut command: Command) -> i32 {
    match command.status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(err) => {
            eprintln!("formrec-desktop: the bundled Node could not start: {err}");
            1
        }
    }
}

/// The `formrec` command's file name and text for this platform: a POSIX shell script, or a Windows .cmd.
pub fn launcher_script(launcher: &Path, windows: bool) -> (&'static str, String) {
    let path = launcher.to_string_lossy();
    if windows {
        ("formrec.cmd", format!("@echo off\r\n\"{path}\" cli %*\r\n"))
    } else {
        let quoted = path.replace('\'', r"'\''");
        (
            "formrec",
            format!("#!/bin/sh\n# Installed by FormREC (Settings, Desktop).\nexec '{quoted}' cli \"$@\"\n"),
        )
    }
}

/// Where the command goes: ~/.local/bin on macOS and Linux (made if missing), %LOCALAPPDATA%\FormRec\bin on Windows.
pub fn command_folder(home: &Path, local_app_data: Option<&Path>, windows: bool) -> PathBuf {
    if windows {
        local_app_data
            .map(Path::to_path_buf)
            .unwrap_or_else(|| home.join("AppData").join("Local"))
            .join("FormRec")
            .join("bin")
    } else {
        home.join(".local").join("bin")
    }
}

/// Writes the `formrec` command (asked for in Settings). Returns the path written and whether its folder is on PATH.
pub fn install_command(home: &Path) -> Result<(PathBuf, bool), String> {
    let launcher = launcher().ok_or("FormREC cannot tell where it is installed")?;
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let folder = command_folder(home, local.as_deref(), cfg!(windows));
    std::fs::create_dir_all(&folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    let (name, text) = launcher_script(&launcher, cfg!(windows));
    let file = folder.join(name);
    std::fs::write(&file, text).map_err(|e| format!("{}: {e}", file.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("{}: {e}", file.display()))?;
    }
    let on_path = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).any(|d| d == folder))
        .unwrap_or(false);
    Ok((file, on_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(v: &[&str]) -> Vec<OsString> {
        v.iter().map(OsString::from).collect()
    }

    #[test]
    fn mcp_runs_the_bundled_node_on_cli_js_with_the_args() {
        let exe = Path::new("/Applications/FormREC.app/Contents/MacOS/formrec-desktop");
        let exists = |p: &Path| {
            let s = p.to_string_lossy();
            s.ends_with("Resources/app/dist/src/cli.js") || s.ends_with("MacOS/formrec-node")
        };
        let plan = plan(&os(&["mcp", "--codebase", "/x"]), exe, &exists).unwrap().unwrap();
        assert_eq!(
            plan.program,
            Path::new("/Applications/FormREC.app/Contents/MacOS").join(NODE)
        );
        assert!(plan.args[0]
            .to_string_lossy()
            .ends_with("Resources/app/dist/src/cli.js"));
        assert_eq!(&plan.args[1..], &os(&["mcp", "--codebase", "/x"])[..]);
        assert!(plan.dir.ends_with("Resources/app"));
    }

    #[test]
    fn cli_passes_the_rest_and_defaults_to_help() {
        let exe = Path::new("/opt/formrec/formrec-desktop");
        let exists = |p: &Path| p.starts_with("/opt/formrec");
        let plan1 = plan(&os(&["cli", "list", "--json"]), exe, &exists).unwrap().unwrap();
        assert_eq!(&plan1.args[1..], &os(&["list", "--json"])[..]);
        assert_eq!(plan1.dir, Path::new("/opt/formrec/../Resources/app"));
        let plan2 = plan(&os(&["cli"]), exe, &exists).unwrap().unwrap();
        assert_eq!(&plan2.args[1..], &os(&["--help"])[..]);
    }

    #[test]
    fn other_arguments_start_the_window() {
        let exe = Path::new("/x/formrec-desktop");
        let yes = |_: &Path| true;
        assert!(plan(&[], exe, &yes).is_none());
        assert!(plan(&os(&["formrec://record"]), exe, &yes).is_none());
        assert!(plan(&os(&["/home/a/take.frec"]), exe, &yes).is_none());
    }

    #[test]
    fn missing_files_are_reported_not_run() {
        let exe = Path::new("/x/formrec-desktop");
        let no = |_: &Path| false;
        assert!(plan(&os(&["mcp"]), exe, &no).unwrap().is_err());
        let only_app = |p: &Path| p.to_string_lossy().ends_with("cli.js");
        let err = plan(&os(&["mcp"]), exe, &only_app).unwrap().unwrap_err();
        assert!(err.contains("Node"));
    }

    #[test]
    fn the_formrec_command_calls_the_app_with_cli() {
        let (name, text) = launcher_script(Path::new("/Apps/Form Rec's/formrec-desktop"), false);
        assert_eq!(name, "formrec");
        assert!(text.starts_with("#!/bin/sh\n"));
        assert!(text.contains(r"exec '/Apps/Form Rec'\''s/formrec-desktop' cli "));
        let (name, text) = launcher_script(Path::new(r"C:\Users\a\FormREC\formrec-desktop.exe"), true);
        assert_eq!(name, "formrec.cmd");
        assert!(text.contains(r#""C:\Users\a\FormREC\formrec-desktop.exe" cli %*"#));
        assert_eq!(
            command_folder(Path::new("/home/a"), None, false),
            Path::new("/home/a/.local/bin")
        );
        assert_eq!(
            command_folder(Path::new("/h"), Some(Path::new("/L")), true),
            Path::new("/L/FormRec/bin")
        );
    }
}
