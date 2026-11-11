//! System-wide clicks while a take records (R1-41): where each click landed, in any app, with its time on the take's
//! timeline, written in the click log format the annotate feature imports (src/features/annotate/schema.ts
//! ClickLogSchema): `{ formrec: 1, kind: "clicks", screen: {width, height}, origin: {x, y}, clicks: [{t, x, y, button}] }`
//! in physical pixels of the recorded display, `t` in ms since the take started with paused time left out.
//!
//! How the buttons are read, per platform, without a new dependency:
//! - macOS: `CGEventSourceButtonState` (CoreGraphics), polled. Reading the button state needs no Accessibility or
//!   Input Monitoring permission.
//! - Windows: `GetAsyncKeyState(VK_LBUTTON / VK_RBUTTON / VK_MBUTTON)` (user32), polled.
//! - Linux: not available. X11 would need XQueryPointer through libX11 and Wayland gives no app the global pointer,
//!   so `buttons()` returns None and the Settings page says click highlights come from the studio page only.
//!
//! The cursor position is Tauri's `AppHandle::cursor_position` (physical, virtual desktop). Polling every POLL means a
//! click shorter than that can be missed; real clicks last 60 to 120 ms.

use std::time::Duration;

pub const POLL: Duration = Duration::from_millis(12);
pub const MAX_CLICKS: usize = 5000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Button {
    Left,
    Right,
    Middle,
}

/// Which buttons are down: [left, right, middle].
pub type Buttons = [bool; 3];

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Click {
    pub t: u64,
    pub x: f64,
    pub y: f64,
    pub button: Button,
}

/// The recorded display's area on the virtual desktop, physical pixels.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Turns polled button states into clicks (a click is a button going down), on a timeline that leaves out pauses.
#[derive(Debug)]
pub struct Tracker {
    area: Area,
    last: Buttons,
    paused_ms: u64,
    paused_at: Option<u64>,
    pub clicks: Vec<Click>,
}

impl Tracker {
    pub fn new(area: Area) -> Self {
        Tracker {
            area,
            last: [false; 3],
            paused_ms: 0,
            paused_at: None,
            clicks: Vec::new(),
        }
    }

    pub fn pause(&mut self, now_ms: u64) {
        if self.paused_at.is_none() {
            self.paused_at = Some(now_ms);
        }
    }

    pub fn resume(&mut self, now_ms: u64) {
        if let Some(at) = self.paused_at.take() {
            self.paused_ms += now_ms.saturating_sub(at);
        }
    }

    /// One poll: `now_ms` since the take started, the cursor in virtual desktop pixels, the buttons. Returns the new
    /// click when one happened on the recorded display while not paused.
    pub fn poll(&mut self, now_ms: u64, cursor: (f64, f64), buttons: Buttons) -> Option<Click> {
        let pressed = (0..3).find(|&i| buttons[i] && !self.last[i]);
        self.last = buttons;
        let i = pressed?;
        if self.paused_at.is_some() || self.clicks.len() >= MAX_CLICKS {
            return None;
        }
        let a = self.area;
        let inside = cursor.0 >= a.x as f64
            && cursor.1 >= a.y as f64
            && cursor.0 < a.x as f64 + a.width as f64
            && cursor.1 < a.y as f64 + a.height as f64;
        if !inside {
            return None;
        }
        let click = Click {
            t: now_ms.saturating_sub(self.paused_ms),
            x: cursor.0,
            y: cursor.1,
            button: [Button::Left, Button::Right, Button::Middle][i],
        };
        self.clicks.push(click.clone());
        Some(click)
    }

    /// The click log for the annotate feature.
    pub fn log(&self) -> serde_json::Value {
        serde_json::json!({
            "formrec": 1,
            "kind": "clicks",
            "screen": { "width": self.area.width, "height": self.area.height },
            "origin": { "x": self.area.x, "y": self.area.y },
            "clicks": self.clicks,
        })
    }
}

#[cfg(target_os = "macos")]
pub fn buttons() -> Option<Buttons> {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
    }
    // kCGEventSourceStateCombinedSessionState = 0; buttons 0 left, 1 right, 2 center.
    unsafe {
        Some([
            CGEventSourceButtonState(0, 0),
            CGEventSourceButtonState(0, 1),
            CGEventSourceButtonState(0, 2),
        ])
    }
}

#[cfg(target_os = "windows")]
pub fn buttons() -> Option<Buttons> {
    #[link(name = "user32")]
    extern "system" {
        fn GetAsyncKeyState(key: i32) -> i16;
    }
    let down = |k: i32| unsafe { (GetAsyncKeyState(k) as u16 & 0x8000) != 0 };
    Some([down(0x01), down(0x02), down(0x04)])
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn buttons() -> Option<Buttons> {
    None
}

/// Whether this platform can see clicks in other apps.
pub fn supported() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AREA: Area = Area {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    };

    #[test]
    fn a_click_is_a_button_going_down() {
        let mut t = Tracker::new(AREA);
        assert!(t.poll(10, (5.0, 5.0), [false; 3]).is_none());
        let c = t.poll(20, (100.0, 200.0), [true, false, false]).unwrap();
        assert_eq!((c.t, c.x, c.y, c.button), (20, 100.0, 200.0, Button::Left));
        assert!(
            t.poll(30, (100.0, 200.0), [true, false, false]).is_none(),
            "held is not a second click"
        );
        assert!(t.poll(40, (0.0, 0.0), [false; 3]).is_none());
        assert_eq!(
            t.poll(50, (1.0, 1.0), [false, true, false]).unwrap().button,
            Button::Right
        );
        assert_eq!(t.clicks.len(), 2);
    }

    #[test]
    fn pauses_are_left_out_and_clicks_while_paused_dropped() {
        let mut t = Tracker::new(AREA);
        t.pause(1000);
        assert!(t.poll(1500, (1.0, 1.0), [true, false, false]).is_none());
        t.poll(1600, (1.0, 1.0), [false; 3]);
        t.resume(3000);
        let c = t.poll(3500, (1.0, 1.0), [true, false, false]).unwrap();
        assert_eq!(c.t, 1500);
    }

    #[test]
    fn clicks_on_another_display_are_dropped() {
        let mut t = Tracker::new(Area {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
        });
        assert!(t.poll(1, (100.0, 100.0), [true, false, false]).is_none());
        t.poll(2, (100.0, 100.0), [false; 3]);
        assert!(t.poll(3, (2000.0, 100.0), [true, false, false]).is_some());
        let log = t.log();
        assert_eq!(log["kind"], "clicks");
        assert_eq!(log["origin"]["x"], 1920);
        assert_eq!(log["screen"]["width"], 2560);
        assert_eq!(log["clicks"][0]["button"], "left");
        assert_eq!(log["clicks"][0]["x"], 2000.0);
    }
}
