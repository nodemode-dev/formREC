const APP_COMMANDS: &[&str] = &[
    "app_ready",
    "desktop_ready",
    "desktop_configure",
    "desktop_state",
    "desktop_control",
    "desktop_take_clicks",
    "desktop_notify",
    "desktop_displays",
    "desktop_quiet_setup",
    "desktop_bubble_fill",
    "desktop_install_cli",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS)),
    )
    .expect("failed to run the Tauri build step");
}
