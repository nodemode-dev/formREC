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
    "phone_ios_devices",
    "phone_ios_start",
    "phone_ios_pause",
    "phone_ios_resume",
    "phone_ios_stop",
    "menu_set",
    "menu_state",
    "ui_scale_get",
    "ui_scale_set",
    "titlebar_get",
    "titlebar_set",
    "close_guard",
    "desktop_entry_status",
    "desktop_entry_set",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS)),
    )
    .expect("failed to run the Tauri build step");
}
