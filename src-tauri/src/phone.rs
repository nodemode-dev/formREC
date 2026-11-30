//! An iPhone or iPad over USB as a studio source (issue #7), macOS only. macOS lists an attached, unlocked and
//! trusted iOS device as a capture device once a process opts in to CoreMediaIO's screen capture devices
//! (`kCMIOHardwarePropertyAllowScreenCaptureDevices`, the switch QuickTime's New Movie Recording uses); the device is
//! then an AVFoundation "muxed" device that carries the phone's screen and its sound. The shell turns the switch on
//! at start (`allow_screen_devices`), lists those devices (`phone_ios_devices`) and records one with an
//! AVCaptureSession and an AVCaptureMovieFileOutput (`phone_ios_start`, `_pause`, `_resume`, `_stop`) at the size
//! and frame rate the phone sends, into `<data>/phone/captures/<capture>/capture.mov`: the capture id comes from the
//! server, the folder from the data folder the server named in its ready line, so the page never names a path. The
//! server then splits the file into the take's picture and phone-sound tracks (src/features/phone/feed.ts).
//!
//! The switch is set inside this process; whether the window's web view (WebKit captures in its own processes) also
//! lists the device as a camera is something the studio's Phone panel reports, not something this file relies on.
//! Every reply is `{ ok, error?, value? }` so the page sees the reason when something fails. Windows and Linux answer
//! that iPhone capture over USB needs a Mac.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime};

#[derive(Serialize)]
pub struct Reply<T: Serialize> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<T>,
}

impl<T: Serialize> Reply<T> {
    fn ok(value: T) -> Self {
        Reply {
            ok: true,
            error: None,
            value: Some(value),
        }
    }
    fn fail(error: impl Into<String>) -> Self {
        Reply {
            ok: false,
            error: Some(error.into()),
            value: None,
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct IosDevice {
    pub id: String,
    pub name: String,
    pub model: String,
}

#[derive(Serialize)]
pub struct DeviceList {
    mac: bool,
    devices: Vec<IosDevice>,
}

#[derive(Default)]
pub struct Phone {
    data: Mutex<Option<PathBuf>>,
    #[cfg(target_os = "macos")]
    capture: Mutex<Option<mac::Capture>>,
}

/// The data folder from the server's ready line (`{"formrec":"desktop",...,"data":"<folder>"}`).
pub fn data_from_ready(line: &str) -> Option<PathBuf> {
    let ready: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if ready.get("formrec")?.as_str()? != "desktop" {
        return None;
    }
    let data = PathBuf::from(ready.get("data")?.as_str()?);
    data.is_absolute().then_some(data)
}

pub fn note_ready<R: Runtime>(handle: &AppHandle<R>, line: &str) {
    if let Some(data) = data_from_ready(line) {
        *handle.state::<Phone>().data.lock().unwrap() = Some(data);
    }
}

/// A capture id the server made: `c` and 24 hex digits.
pub fn valid_capture(id: &str) -> bool {
    id.len() == 25
        && id.starts_with('c')
        && id[1..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Where the shell writes a capture: only inside the data folder's capture area, under the id the server chose.
pub fn capture_path(data: &std::path::Path, capture: &str) -> Option<PathBuf> {
    valid_capture(capture).then(|| data.join("phone").join("captures").join(capture).join("capture.mov"))
}

/// Opt this process in to screen capture devices; true when CoreMediaIO accepted it.
pub fn allow_screen_devices() -> bool {
    #[cfg(target_os = "macos")]
    {
        mac::allow_screen_devices()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(not(target_os = "macos"))]
const NEEDS_MAC: &str = "iPhone and iPad capture over USB needs a Mac.";

#[tauri::command]
pub async fn phone_ios_devices() -> Reply<DeviceList> {
    #[cfg(target_os = "macos")]
    {
        match tauri::async_runtime::spawn_blocking(mac::devices).await {
            Ok(devices) => Reply::ok(DeviceList { mac: true, devices }),
            Err(err) => Reply::fail(format!("listing devices failed: {err}")),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Reply::ok(DeviceList {
            mac: false,
            devices: Vec::new(),
        })
    }
}

#[tauri::command]
pub async fn phone_ios_start<R: Runtime>(app: AppHandle<R>, device: String, capture: String) -> Reply<String> {
    let Some(data) = app.state::<Phone>().data.lock().unwrap().clone() else {
        return Reply::fail("the FormRec server has not said where its data folder is");
    };
    let Some(path) = capture_path(&data, &capture) else {
        return Reply::fail("not a capture id from the FormRec server");
    };
    if device.is_empty() || device.len() > 200 {
        return Reply::fail("not a device id");
    }
    #[cfg(target_os = "macos")]
    {
        if app.state::<Phone>().capture.lock().unwrap().is_some() {
            return Reply::fail("an iPhone is already being recorded");
        }
        if !path.parent().is_some_and(|p| p.is_dir()) {
            return Reply::fail("the capture folder is missing; start the take again");
        }
        let target = path.clone();
        match tauri::async_runtime::spawn_blocking(move || mac::Capture::start(&device, &target)).await {
            Ok(Ok(started)) => {
                *app.state::<Phone>().capture.lock().unwrap() = Some(started);
                Reply::ok(path.to_string_lossy().into_owned())
            }
            Ok(Err(err)) => Reply::fail(err),
            Err(err) => Reply::fail(format!("the recorder stopped: {err}")),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Reply::fail(NEEDS_MAC)
    }
}

#[tauri::command]
pub fn phone_ios_pause<R: Runtime>(app: AppHandle<R>) -> Reply<bool> {
    control(&app, true)
}

#[tauri::command]
pub fn phone_ios_resume<R: Runtime>(app: AppHandle<R>) -> Reply<bool> {
    control(&app, false)
}

fn control<R: Runtime>(app: &AppHandle<R>, pause: bool) -> Reply<bool> {
    #[cfg(target_os = "macos")]
    {
        match app.state::<Phone>().capture.lock().unwrap().as_ref() {
            Some(capture) => match capture.pause(pause) {
                Ok(()) => Reply::ok(true),
                Err(err) => Reply::fail(err),
            },
            None => Reply::fail("no iPhone is being recorded"),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, pause);
        Reply::fail(NEEDS_MAC)
    }
}

#[tauri::command]
pub async fn phone_ios_stop<R: Runtime>(app: AppHandle<R>) -> Reply<bool> {
    #[cfg(target_os = "macos")]
    {
        let Some(capture) = app.state::<Phone>().capture.lock().unwrap().take() else {
            return Reply::fail("no iPhone is being recorded");
        };
        match tauri::async_runtime::spawn_blocking(move || capture.stop()).await {
            Ok(Ok(())) => Reply::ok(true),
            Ok(Err(err)) => Reply::fail(err),
            Err(err) => Reply::fail(format!("the recorder stopped: {err}")),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Reply::fail(NEEDS_MAC)
    }
}

/// The app quits: a recording still running is finished so its file is readable.
pub fn stop_all<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    if let Some(capture) = app.state::<Phone>().capture.lock().unwrap().take() {
        let _ = capture.stop();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
    use std::sync::Mutex;
    use std::thread::JoinHandle;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, NSObject, NSObjectProtocol};
    use objc2::{class, define_class, msg_send, AllocAnyThread, ClassType, DefinedClass};
    use objc2_foundation::{NSArray, NSString, NSURL};

    use super::IosDevice;

    #[repr(C)]
    struct PropertyAddress {
        selector: u32,
        scope: u32,
        element: u32,
    }

    #[link(name = "CoreMediaIO", kind = "framework")]
    extern "C" {
        fn CMIOObjectSetPropertyData(
            object: u32,
            address: *const PropertyAddress,
            qualifier_size: u32,
            qualifier: *const c_void,
            data_size: u32,
            data: *const c_void,
        ) -> i32;
    }

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {
        static AVMediaTypeMuxed: &'static NSString;
        static AVMediaTypeVideo: &'static NSString;
        static AVMediaTypeAudio: &'static NSString;
        static AVCaptureDeviceTypeExternal: &'static NSString;
    }

    const fn fourcc(s: &[u8; 4]) -> u32 {
        ((s[0] as u32) << 24) | ((s[1] as u32) << 16) | ((s[2] as u32) << 8) | s[3] as u32
    }
    /// kCMIOObjectSystemObject
    const SYSTEM_OBJECT: u32 = 1;
    const START_WAIT: Duration = Duration::from_secs(20);
    const STOP_WAIT: Duration = Duration::from_secs(30);

    pub fn allow_screen_devices() -> bool {
        let address = PropertyAddress {
            // kCMIOHardwarePropertyAllowScreenCaptureDevices, kCMIOObjectPropertyScopeGlobal, kCMIOObjectPropertyElementMain
            selector: fourcc(b"yes "),
            scope: fourcc(b"glob"),
            element: 0,
        };
        let allow: u32 = 1;
        // SAFETY: the address and the 4-byte value outlive the call; no qualifier is passed.
        let status = unsafe {
            CMIOObjectSetPropertyData(
                SYSTEM_OBJECT,
                &address,
                0,
                std::ptr::null(),
                4,
                (&allow as *const u32).cast(),
            )
        };
        status == 0
    }

    fn text(object: &AnyObject, selector: &str) -> String {
        // SAFETY: each selector named here is an NSString property of AVCaptureDevice.
        let value: Option<Retained<NSString>> = unsafe {
            match selector {
                "uniqueID" => msg_send![object, uniqueID],
                "localizedName" => msg_send![object, localizedName],
                _ => msg_send![object, modelID],
            }
        };
        value.map(|s| s.to_string()).unwrap_or_default()
    }

    fn array_items(list: &AnyObject) -> Vec<Retained<AnyObject>> {
        // SAFETY: `list` is an NSArray of AVCaptureDevice.
        unsafe {
            let count: usize = msg_send![list, count];
            (0..count).map(|i| msg_send![list, objectAtIndex: i]).collect()
        }
    }

    /// The muxed external devices: iPhones and iPads (and other screen capture devices) that carry picture and sound.
    pub fn devices() -> Vec<IosDevice> {
        autoreleasepool(|_| {
            let mut found: Vec<Retained<AnyObject>> = Vec::new();
            // SAFETY: class methods of AVCaptureDeviceDiscoverySession and AVCaptureDevice with their documented
            // argument types; the statics are AVFoundation's constant strings.
            unsafe {
                let types = NSArray::from_slice(&[AVCaptureDeviceTypeExternal]);
                let session: Option<Retained<AnyObject>> = msg_send![
                    class!(AVCaptureDeviceDiscoverySession),
                    discoverySessionWithDeviceTypes: &*types,
                    mediaType: AVMediaTypeMuxed,
                    position: 0isize
                ];
                if let Some(session) = session {
                    let list: Option<Retained<AnyObject>> = msg_send![&*session, devices];
                    if let Some(list) = list {
                        found.extend(array_items(&list));
                    }
                }
                // The older call lists the same devices on systems where discovery leaves them out.
                let older: Option<Retained<AnyObject>> =
                    msg_send![class!(AVCaptureDevice), devicesWithMediaType: AVMediaTypeMuxed];
                if let Some(list) = older {
                    found.extend(array_items(&list));
                }
            }
            let mut out: Vec<IosDevice> = Vec::new();
            for d in found {
                let device = IosDevice {
                    id: text(&d, "uniqueID"),
                    name: text(&d, "localizedName"),
                    model: text(&d, "modelID"),
                };
                if !device.id.is_empty() && !out.iter().any(|o| o.id == device.id) {
                    out.push(device);
                }
            }
            out
        })
    }

    /// Ask for the camera and microphone the first time (an iPhone's screen counts as a camera, its sound as a microphone).
    fn authorize(media: &NSString) -> Result<(), String> {
        // SAFETY: AVCaptureDevice's authorization class methods with an AVMediaType.
        let status: isize = unsafe { msg_send![class!(AVCaptureDevice), authorizationStatusForMediaType: media] };
        match status {
            3 => Ok(()),
            0 => {
                let (tx, rx) = channel::<bool>();
                let tx = Mutex::new(Some(tx));
                let block = RcBlock::new(move |granted: Bool| {
                    if let Some(tx) = tx.lock().unwrap().take() {
                        let _ = tx.send(granted.as_bool());
                    }
                });
                // SAFETY: the block is retained by AVFoundation for the duration of the request.
                let _: () = unsafe {
                    msg_send![class!(AVCaptureDevice), requestAccessForMediaType: media, completionHandler: &*block]
                };
                match rx.recv_timeout(Duration::from_secs(120)) {
                    Ok(true) => Ok(()),
                    _ => Err(denied(media)),
                }
            }
            _ => Err(denied(media)),
        }
    }

    fn denied(media: &NSString) -> String {
        let what = if media.to_string() == "soun" {
            "Microphone"
        } else {
            "Camera"
        };
        format!(
            "FormRec may not use the {what}: allow it in System Settings, Privacy and Security, {what}, then try again"
        )
    }

    struct Ivars {
        started: Mutex<Option<Sender<()>>>,
        done: Mutex<Option<Sender<Option<String>>>>,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements; the delegate holds only channels.
        #[unsafe(super(NSObject))]
        #[name = "FormRecPhoneRecordingDelegate"]
        #[ivars = Ivars]
        struct Delegate;

        impl Delegate {
            #[unsafe(method(captureOutput:didStartRecordingToOutputFileAtURL:fromConnections:))]
            fn did_start(&self, _output: &AnyObject, _url: &AnyObject, _connections: &AnyObject) {
                if let Some(tx) = self.ivars().started.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }

            #[unsafe(method(captureOutput:didFinishRecordingToOutputFileAtURL:fromConnections:error:))]
            fn did_finish(&self, _output: &AnyObject, _url: &AnyObject, _connections: &AnyObject, error: *mut AnyObject) {
                // SAFETY: a non-null error is an NSError.
                let message = (!error.is_null()).then(|| unsafe {
                    let text: Option<Retained<NSString>> = msg_send![&*error, localizedDescription];
                    text.map(|t| t.to_string()).unwrap_or_else(|| "the recording ended with an error".into())
                });
                if let Some(tx) = self.ivars().done.lock().unwrap().take() {
                    let _ = tx.send(message);
                }
            }
        }

        unsafe impl NSObjectProtocol for Delegate {}
    );

    impl Delegate {
        fn new(started: Sender<()>, done: Sender<Option<String>>) -> Retained<Self> {
            let class = Self::class();
            if let Some(protocol) = AnyProtocol::get(c"AVCaptureFileOutputRecordingDelegate") {
                // SAFETY: adding a protocol AVFoundation declares to a class this file defined; repeating it is a no-op.
                unsafe { objc2::ffi::class_addProtocol(class as *const AnyClass as *mut AnyClass, protocol) };
            }
            let this = Self::alloc().set_ivars(Ivars {
                started: Mutex::new(Some(started)),
                done: Mutex::new(Some(done)),
            });
            // SAFETY: NSObject's init.
            unsafe { msg_send![super(this), init] }
        }
    }

    enum Command {
        Pause(bool, Sender<Result<(), String>>),
        Stop(Sender<Result<(), String>>),
    }

    pub struct Capture {
        tx: Sender<Command>,
        thread: Option<JoinHandle<()>>,
    }

    impl Capture {
        /// Starts recording `device` to `path`; returns once the movie file output says it has started.
        pub fn start(device: &str, path: &Path) -> Result<Capture, String> {
            authorize(unsafe { AVMediaTypeVideo })?;
            authorize(unsafe { AVMediaTypeAudio })?;
            let (ready_tx, ready_rx) = channel::<Result<(), String>>();
            let (tx, rx) = channel::<Command>();
            let id = device.to_string();
            let file = path.to_path_buf();
            let thread = std::thread::Builder::new()
                .name("formrec-iphone".into())
                .spawn(move || record(id, file, ready_tx, rx))
                .map_err(|e| format!("could not start the recorder: {e}"))?;
            match ready_rx.recv_timeout(START_WAIT + Duration::from_secs(2)) {
                Ok(Ok(())) => Ok(Capture {
                    tx,
                    thread: Some(thread),
                }),
                Ok(Err(err)) => Err(err),
                Err(_) => Err("the phone did not start recording; unlock it and check it trusts this Mac".into()),
            }
        }

        pub fn pause(&self, pause: bool) -> Result<(), String> {
            let (tx, rx) = channel();
            self.tx
                .send(Command::Pause(pause, tx))
                .map_err(|_| "the recorder has stopped".to_string())?;
            rx.recv_timeout(Duration::from_secs(5))
                .unwrap_or_else(|_| Err("the recorder did not answer".into()))
        }

        pub fn stop(mut self) -> Result<(), String> {
            let (tx, rx) = channel();
            let sent = self.tx.send(Command::Stop(tx)).is_ok();
            let result = if sent {
                rx.recv_timeout(STOP_WAIT + Duration::from_secs(2))
                    .unwrap_or_else(|_| Err("the recorder did not finish the file".into()))
            } else {
                Err("the recorder had already stopped".into())
            };
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
            result
        }
    }

    /// A running recording: the session, its movie file output, the delegate, and where the delegate says it finished.
    type Running = (
        Retained<AnyObject>,
        Retained<AnyObject>,
        Retained<Delegate>,
        Receiver<Option<String>>,
    );

    fn record(id: String, path: PathBuf, ready: Sender<Result<(), String>>, commands: Receiver<Command>) {
        autoreleasepool(|_| {
            let setup = (|| -> Result<Running, String> {
                // SAFETY: AVFoundation calls with their documented types; every object is checked before use, and an
                // input or output is added only after canAddInput / canAddOutput said yes (adding one that cannot be
                // added raises an Objective-C exception).
                unsafe {
                    let device: Option<Retained<AnyObject>> =
                        msg_send![class!(AVCaptureDevice), deviceWithUniqueID: &*NSString::from_str(&id)];
                    let device = device.ok_or("the phone is no longer connected")?;
                    let mut error: *mut AnyObject = std::ptr::null_mut();
                    let input: Option<Retained<AnyObject>> =
                        msg_send![class!(AVCaptureDeviceInput), deviceInputWithDevice: &*device, error: &mut error];
                    let input = input.ok_or_else(|| {
                        if error.is_null() {
                            "the phone could not be opened".to_string()
                        } else {
                            let text: Option<Retained<NSString>> = msg_send![&*error, localizedDescription];
                            format!(
                                "the phone could not be opened: {}",
                                text.map(|t| t.to_string()).unwrap_or_default()
                            )
                        }
                    })?;
                    let session: Retained<AnyObject> = msg_send![class!(AVCaptureSession), new];
                    let can: Bool = msg_send![&*session, canAddInput: &*input];
                    if !can.as_bool() {
                        return Err("the phone is in use by another app (QuickTime?)".into());
                    }
                    let _: () = msg_send![&*session, addInput: &*input];
                    let output: Retained<AnyObject> = msg_send![class!(AVCaptureMovieFileOutput), new];
                    let can: Bool = msg_send![&*session, canAddOutput: &*output];
                    if !can.as_bool() {
                        return Err("the phone cannot be recorded to a file".into());
                    }
                    let _: () = msg_send![&*session, addOutput: &*output];
                    let _: () = msg_send![&*session, startRunning];
                    let (started_tx, started_rx) = channel();
                    let (done_tx, done_rx) = channel();
                    let delegate = Delegate::new(started_tx, done_tx);
                    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
                    let _: () =
                        msg_send![&*output, startRecordingToOutputFileURL: &*url, recordingDelegate: &*delegate];
                    match started_rx.recv_timeout(START_WAIT) {
                        Ok(()) => Ok((session, output, delegate, done_rx)),
                        Err(_) => {
                            let _: () = msg_send![&*output, stopRecording];
                            let _: () = msg_send![&*session, stopRunning];
                            Err("the phone sent no picture; unlock it and keep the screen on".into())
                        }
                    }
                }
            })();
            let (session, output, _delegate, done) = match setup {
                Ok(parts) => {
                    let _ = ready.send(Ok(()));
                    parts
                }
                Err(err) => {
                    let _ = ready.send(Err(err));
                    return;
                }
            };
            let finish = |reply: Option<Sender<Result<(), String>>>| {
                // SAFETY: the output and session made above.
                unsafe {
                    let _: () = msg_send![&*output, stopRecording];
                }
                let result = match done.recv_timeout(STOP_WAIT) {
                    Ok(error) => {
                        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                        if size > 0 {
                            Ok(())
                        } else {
                            Err(error.unwrap_or_else(|| "the recording is empty".into()))
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => Err("the phone's file was not finished in time".into()),
                    Err(RecvTimeoutError::Disconnected) => Err("the recorder went away".into()),
                };
                // SAFETY: as above.
                unsafe {
                    let _: () = msg_send![&*session, stopRunning];
                }
                if let Some(reply) = reply {
                    let _ = reply.send(result);
                }
            };
            loop {
                match commands.recv() {
                    Ok(Command::Pause(pause, reply)) => {
                        // SAFETY: AVCaptureFileOutput's pause and resume (macOS).
                        unsafe {
                            if pause {
                                let _: () = msg_send![&*output, pauseRecording];
                            } else {
                                let _: () = msg_send![&*output, resumeRecording];
                            }
                        }
                        let _ = reply.send(Ok(()));
                    }
                    Ok(Command::Stop(reply)) => {
                        finish(Some(reply));
                        return;
                    }
                    Err(_) => {
                        finish(None);
                        return;
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_the_data_folder_only_from_the_servers_ready_line() {
        let ok = r#"{"formrec":"desktop","url":"http://127.0.0.1:8772/","port":8772,"data":"/Users/x/formrec"}"#;
        assert_eq!(data_from_ready(ok), Some(PathBuf::from("/Users/x/formrec")));
        assert_eq!(data_from_ready(r#"{"formrec":"desktop","data":"relative/dir"}"#), None);
        assert_eq!(data_from_ready(r#"{"formrec":"other","data":"/x"}"#), None);
        assert_eq!(data_from_ready("not json"), None);
    }

    #[test]
    fn writes_only_under_a_capture_id_the_server_made() {
        let data = std::path::Path::new("/d");
        let id = format!("c{}", "a1".repeat(12));
        assert_eq!(
            capture_path(data, &id),
            Some(PathBuf::from(format!("/d/phone/captures/{id}/capture.mov")))
        );
        assert!(capture_path(data, "../../etc").is_none());
        assert!(capture_path(data, &format!("c{}", "A1".repeat(12))).is_none());
        assert!(capture_path(data, "c123").is_none());
        assert!(!valid_capture(&format!("x{}", "a".repeat(24))));
    }

    #[test]
    fn replies_carry_the_reason() {
        let fail = serde_json::to_string(&Reply::<bool>::fail("no")).unwrap();
        assert_eq!(fail, r#"{"ok":false,"error":"no"}"#);
        assert_eq!(
            serde_json::to_string(&Reply::ok(true)).unwrap(),
            r#"{"ok":true,"value":true}"#
        );
    }

    /// On a Mac: the opt-in is accepted and the device list answers (an iPhone on USB, unlocked and trusted, is listed).
    /// Run by hand with `cargo test -- --ignored --nocapture`; it reads no camera, so it asks for no permission.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn opts_in_and_lists_screen_capture_devices() {
        assert!(allow_screen_devices(), "CoreMediaIO refused the opt-in");
        // Devices appear a moment after the opt-in.
        std::thread::sleep(std::time::Duration::from_secs(3));
        let devices = mac::devices();
        println!("screen capture devices: {devices:?}");
        assert!(devices.iter().all(|d| !d.id.is_empty()));
    }
}
