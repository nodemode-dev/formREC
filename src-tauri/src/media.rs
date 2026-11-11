//! The microphone and the camera in the Linux webview. WebKitGTK ships with media stream off (so
//! `navigator.mediaDevices.enumerateDevices()` lists nothing and `getUserMedia` fails) and wry never turns it on; on
//! Windows (WebView2) and macOS (WKWebView) the system web view needs no such step. `allow` runs on Linux for the
//! main window and for each floating window: it turns media stream and WebRTC on, and answers the web view's
//! permission request for the microphone and the camera when the page is the app's own loopback page. Every other
//! request (a screen share, location, notifications, a page from anywhere else) is left to WebKit's default, which
//! denies it. FORMREC_DESKTOP_MOCK_CAPTURE=1 (a test variable, not a setting) adds WebKit's mock capture devices so a
//! machine with no microphone or camera still lists one.
//!
//! On other systems `allow` does nothing; `may_capture` stays so the origin rule is tested everywhere.

use tauri::{Runtime, Url, WebviewWindow};

/// Whether a page at `uri` may be given the microphone and the camera: only the app's own loopback address and port.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn may_capture(uri: &str, port: u16) -> bool {
    uri.parse::<Url>()
        .map(|url| crate::is_local(&url, port))
        .unwrap_or(false)
}

/// Turns media capture on for the window's web view and answers its microphone and camera requests for the app's page.
#[cfg(target_os = "linux")]
pub fn allow<R: Runtime>(window: &WebviewWindow<R>, port: u16) {
    use webkit2gtk::glib::Cast;
    use webkit2gtk::{
        PermissionRequestExt, SettingsExt, UserMediaPermissionRequest, UserMediaPermissionRequestExt, WebViewExt,
    };

    let mock = std::env::var("FORMREC_DESKTOP_MOCK_CAPTURE").is_ok_and(|v| v == "1");
    let _ = window.with_webview(move |webview| {
        let view = webview.inner();
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_media_stream(true);
            settings.set_enable_webrtc(true);
            if mock {
                settings.set_enable_mock_capture_devices(true);
            }
        }
        view.connect_permission_request(move |view, request| {
            let Some(media) = request.downcast_ref::<UserMediaPermissionRequest>() else {
                return false;
            };
            // A request for neither a microphone nor a camera is a screen share: the app captures the display natively.
            if !(media.is_for_audio_device() || media.is_for_video_device()) {
                return false;
            }
            if view.uri().is_some_and(|uri| may_capture(&uri, port)) {
                request.allow();
            } else {
                request.deny();
            }
            true
        });
    });
}

#[cfg(not(target_os = "linux"))]
pub fn allow<R: Runtime>(_window: &WebviewWindow<R>, _port: u16) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_apps_own_loopback_page_gets_the_microphone() {
        assert!(may_capture("http://127.0.0.1:8772/", 8772));
        assert!(may_capture("http://127.0.0.1:8772/studio?token=abc", 8772));
        assert!(!may_capture("http://127.0.0.1:8773/", 8772));
        assert!(!may_capture("http://localhost:8772/", 8772));
        assert!(!may_capture("https://example.com/", 8772));
        assert!(!may_capture("http://127.0.0.1.example.com:8772/", 8772));
        assert!(!may_capture("about:blank", 8772));
        assert!(!may_capture("", 8772));
    }
}
